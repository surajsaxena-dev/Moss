// The pages of extensions (web views). The host serves them on 127.0.0.1 under a secret address, and Moss
// shows them in a frame with an origin of its own. An outer page of Moss carries the messages, so the
// page of the extension needs no network.
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { EventEmitter, Uri } = require('./base.cjs');
const { icon } = require('./window.cjs');

/** The ports that the page of Moss may show in a frame. The first ones are for your own VS Code. */
const PORTS = [7349, 7348, 7347, 7346, 7345, 7344, 7343, 7342, 7341, 7340];
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.map': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.wasm': 'application/wasm', '.pdf': 'application/pdf', '.mp4': 'video/mp4', '.txt': 'text/plain' };

/** Its scheme is the one of the frames around it and in it: else the browser paints a ground behind them. */
const outer = (id, kind) => `<!doctype html><html style="color-scheme:${kind}"><meta charset="utf-8"><title>Extension</title><style>html,body,iframe{margin:0;width:100%;height:100%;border:0;display:block;overflow:hidden;background:transparent}</style><iframe id="f" sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-downloads allow-modals"></iframe><script>
const f=document.getElementById('f');let n=0,ready=false,wait=[];
const load=()=>{ready=false;f.src='../html/${id}?'+(++n)};
addEventListener('message',(e)=>{if(e.source!==f.contentWindow||!e.data||!e.data.moss)return;if(e.data.moss==='size'){parent.postMessage({mossSize:e.data.data},'*');return}if(e.data.moss==='ready'){ready=true;for(const m of wait.splice(0))f.contentWindow.postMessage({mossData:m},'*');return}fetch('../post/${id}',{method:'POST',body:JSON.stringify(e.data)})});
const s=new EventSource('../events/${id}');
s.onmessage=(e)=>{const m=JSON.parse(e.data);if(m.load)load();else if(m.look){document.documentElement.style.colorScheme=m.look.kind;f.contentWindow.postMessage({mossLook:m.look},'*')}else if(ready)f.contentWindow.postMessage({mossData:m.data},'*');else wait.push(m.data)};
load();</script>`;

/** Runs first in the page of an extension, before its own policy counts. */
const inner = (state, look) => `<script>(()=>{let s=${JSON.stringify(state ?? null).replace(/</g, '\\u003c')};let once=false;
const send=(m)=>parent.postMessage(m,'*');const api=Object.freeze({postMessage:(m)=>send({moss:'message',data:m}),getState:()=>s,setState:(x)=>{s=x;send({moss:'state',data:x});return x}});
window.acquireVsCodeApi=()=>{if(once)throw new Error('An instance of the VS Code API has already been acquired');once=true;return api};
const look=(l)=>{const r=document.documentElement;r.style.colorScheme=l.kind;for(const[k,v]of Object.entries(l.colors||{}))r.style.setProperty('--vscode-'+k,v);const go=()=>{if(!document.body)return;document.body.classList.remove('vscode-dark','vscode-light');document.body.classList.add('vscode-'+l.kind);document.body.dataset.vscodeThemeKind='vscode-'+l.kind};document.body?go():addEventListener('DOMContentLoaded',go)};look(${JSON.stringify(look).replace(/</g, '\\u003c')});
addEventListener('message',(e)=>{if(e.source!==parent||!e.data)return;if(e.data.mossLook){e.stopImmediatePropagation();look(e.data.mossLook)}else if('mossData'in e.data){e.stopImmediatePropagation();window.dispatchEvent(new MessageEvent('message',{data:e.data.mossData,origin:location.origin}))}},true);
addEventListener('click',(e)=>{const a=e.target.closest&&e.target.closest('a[href]');if(!a)return;const h=a.getAttribute('href');if(h.startsWith('#'))return;e.preventDefault();send({moss:'link',data:a.href})});
addEventListener('DOMContentLoaded',()=>send({moss:'ready'}))})();</script><style>:root{--vscode-font-family:-apple-system,BlinkMacSystemFont,sans-serif;--vscode-font-size:13px;--vscode-font-weight:normal;--vscode-editor-font-family:ui-monospace,Menlo,monospace;--vscode-editor-font-size:13px;--vscode-editor-font-weight:normal}html{background:transparent}body{margin:0;padding:0 20px;color:var(--vscode-foreground);font-family:var(--vscode-font-family);font-size:var(--vscode-font-size);background:var(--vscode-editor-background)}a{color:var(--vscode-textLink-foreground)}code{font-family:var(--vscode-editor-font-family)}</style>`;

class Webs {
  constructor(host) {
    this.host = host;
    this.token = crypto.randomBytes(24).toString('hex');
    this.all = new Map();
    this.views = new Map();
    this.customs = new Map();
    this.serializers = new Map();
    this.look = { kind: host.theme === 'light' ? 'light' : 'dark', colors: host.colors ?? {} };
  }
  /** The server starts with the first page. */
  start() {
    this.server ??= (async () => {
      const server = http.createServer((q, s) => this.serve(q, s).catch(() => s.destroy()));
      for (const port of [...PORTS, 0]) {
        const ok = await new Promise((resolve) => {
          server.once('error', () => resolve(false));
          server.listen(port, '127.0.0.1', () => resolve(true));
        });
        if (ok) break;
      }
      this.port = server.address().port;
      this.http = server;
      server.unref();
    })();
    return this.server;
  }
  async serve(q, s) {
    const url = new URL(q.url, 'http://127.0.0.1');
    const [, token, kind, ...rest] = url.pathname.split('/');
    const own = q.headers.host === `127.0.0.1:${this.port}` || q.headers.host === `localhost:${this.port}`;
    if (!own || token !== this.token) {
      s.writeHead(404).end();
      return;
    }
    const headers = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', 'Access-Control-Allow-Origin': `http://127.0.0.1:${this.port}` };
    if (kind === 'file') {
      const file = path.resolve(`/${rest.map(decodeURIComponent).join('/')}`);
      const real = await fs.promises.realpath(file).catch(() => null);
      const roots = [...this.all.values()].flatMap((w) => w.roots).concat(...this.host.places());
      if (!real || !roots.some((r) => real === r || real.startsWith(`${r}${path.sep}`))) return void s.writeHead(404, headers).end();
      s.writeHead(200, { ...headers, 'Content-Type': TYPES[path.extname(real).toLowerCase()] ?? 'application/octet-stream' });
      return void fs.createReadStream(real).on('error', () => s.destroy()).pipe(s);
    }
    const w = this.all.get(rest[0]);
    if (!w) return void s.writeHead(404, headers).end();
    if (kind === 'view') return void s.writeHead(200, { ...headers, 'Content-Type': 'text/html' }).end(outer(w.id, this.look.kind));
    if (kind === 'html') {
      const html = w.html || '<!doctype html>';
      const add = inner(w.state, this.look);
      const at = /<head[^>]*>/i.exec(html) ?? /<html[^>]*>/i.exec(html) ?? /<!doctype[^>]*>/i.exec(html);
      const cut = at ? at.index + at[0].length : 0;
      return void s.writeHead(200, { ...headers, 'Content-Type': 'text/html; charset=utf-8' }).end(`${cut ? '' : '<!doctype html>'}${html.slice(0, cut)}${add}${html.slice(cut)}`);
    }
    if (kind === 'events') {
      s.writeHead(200, { ...headers, 'Content-Type': 'text/event-stream' });
      s.write(':ok\n\n');
      w.lines.add(s);
      for (const m of w.waiting.splice(0)) s.write(`data: ${JSON.stringify(m)}\n\n`);
      q.on('close', () => w.lines.delete(s));
      return;
    }
    if (kind === 'post' && q.method === 'POST') {
      let body = '';
      for await (const c of q) body += c;
      s.writeHead(204, headers).end();
      const m = JSON.parse(body);
      if (m.moss === 'message') w.heard.fire(m.data);
      else if (m.moss === 'state') w.state = m.data;
      else if (m.moss === 'link') this.follow(w, String(m.data));
      return;
    }
    s.writeHead(404, headers).end();
  }
  follow(w, link) {
    if (link.startsWith('command:')) {
      const [, id, query] = /^command:([^?]+)(?:\?(.*))?$/s.exec(link) ?? [];
      const allowed = w.options.enableCommandUris;
      if (!id || !(allowed === true || (Array.isArray(allowed) && allowed.includes(id)))) return;
      let args = [];
      try {
        args = [].concat(query ? JSON.parse(decodeURIComponent(query)) : []);
      } catch {}
      this.host.execute(id, args).catch((e) => this.host.failed(w.ext, e, id));
    } else if (/^https?:|^mailto:/.test(link) && !link.startsWith(`http://127.0.0.1:${this.port}/`)) this.host.ask('external', { url: link, ext: w.ext?.name });
  }
  tell(w, message) {
    if (w.lines.size) for (const s of w.lines) s.write(`data: ${JSON.stringify(message)}\n\n`);
    else if ('data' in message) w.waiting.push(message);
  }
  make(ext, options) {
    const w = { id: crypto.randomBytes(6).toString('hex'), ext, html: '', options: options ?? {}, roots: [], state: undefined, lines: new Set(), waiting: [], heard: new EventEmitter() };
    const webs = this;
    const place = () => {
      w.roots = (w.options.localResourceRoots ?? []).map((u) => u.fsPath).filter((f) => f && f !== '/').map((f) => {
        try {
          return fs.realpathSync(f);
        } catch {
          return f;
        }
      });
    };
    place();
    this.all.set(w.id, w);
    w.webview = {
      get html() {
        return w.html;
      },
      set html(v) {
        w.html = String(v);
        webs.tell(w, { load: true });
      },
      get options() {
        return w.options;
      },
      set options(v) {
        w.options = v ?? {};
        place();
      },
      onDidReceiveMessage: w.heard.event,
      postMessage: async (m) => {
        webs.tell(w, { data: m });
        return true;
      },
      asWebviewUri: (u) => Uri.parse(`http://127.0.0.1:${webs.port}/${webs.token}/file${u.toString().replace(/^[a-z-]+:\/\/[^/]*/, '')}`),
      get cspSource() {
        return `http://127.0.0.1:${webs.port}`;
      },
    };
    return w;
  }
  drop(w) {
    this.all.delete(w.id);
    for (const s of w.lines) s.end();
    w.gone?.();
  }
  address(w) {
    return `http://127.0.0.1:${this.port}/${this.token}/view/${w.id}`;
  }
  panel(viewType, title, show, options, ext, uri) {
    const w = this.make(ext, options);
    const on = { gone: new EventEmitter(), state: new EventEmitter() };
    const webs = this;
    const d = { title, icon: undefined, active: true, visible: true, gone: false };
    const tell = (x) => this.host.send('moss/web', { id: w.id, ext: ext?.name, title: d.title, icon: icon(d.icon, ext), ...x });
    w.panel = {
      viewType, webview: w.webview, options: options ?? {}, onDidDispose: on.gone.event, onDidChangeViewState: on.state.event,
      get title() {
        return d.title;
      },
      set title(v) {
        d.title = v;
        tell({});
      },
      get iconPath() {
        return d.icon;
      },
      set iconPath(v) {
        d.icon = v;
        tell({});
      },
      get viewColumn() {
        return 1;
      },
      get active() {
        return d.active;
      },
      get visible() {
        return d.visible;
      },
      reveal: (_, keep) => tell({ url: this.address(w), reveal: true, keepFocus: Boolean(keep) }),
      dispose() {
        if (d.gone) return;
        d.gone = true;
        webs.drop(w);
        tell({ gone: true });
        on.gone.fire();
      },
    };
    w.shown = (visible) => {
      if (d.visible === visible && d.active === visible) return;
      d.visible = d.active = visible;
      on.state.fire({ webviewPanel: w.panel });
    };
    const keep = typeof show === 'object' && show?.preserveFocus;
    tell({ url: this.address(w), keepFocus: Boolean(keep), uri: uri?.toString() });
    return w.panel;
  }
  /** A view of the side that is a page. Moss asks for it when you open it. */
  async view(id) {
    const p = this.views.get(id);
    if (!p) return null;
    if (p.w && this.all.has(p.w.id)) return { id: p.w.id, url: this.address(p.w), title: p.view.title };
    const w = this.make(p.ext, {});
    p.w = w;
    const on = { gone: new EventEmitter(), visible: new EventEmitter() };
    w.shown = (visible) => {
      p.view.visible = visible;
      on.visible.fire();
    };
    p.view = { viewType: id, webview: w.webview, title: undefined, description: undefined, badge: undefined, visible: true, show() {}, onDidDispose: on.gone.event, onDidChangeVisibility: on.visible.event };
    await p.provider.resolveWebviewView(p.view, { state: undefined }, { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) });
    return { id: w.id, url: this.address(w), title: p.view.title };
  }
  /** An editor of an extension for a kind of file. */
  async custom(viewType, doc) {
    const c = this.customs.get(viewType);
    if (!c) return null;
    const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };
    const panel = this.panel(viewType, path.basename(doc.uri.path), {}, c.options?.webviewOptions, c.ext, doc.uri);
    if (c.provider.resolveCustomTextEditor) await c.provider.resolveCustomTextEditor(doc, panel, token);
    else await c.provider.resolveCustomEditor(await c.provider.openCustomDocument(doc.uri, {}, token), panel, token);
    return true;
  }
  paint(look) {
    this.look = { kind: look.theme === 'light' ? 'light' : 'dark', colors: look.colors ?? this.look.colors };
    for (const w of this.all.values()) this.tell(w, { look: this.look });
  }
  heard({ id, event, visible }) {
    const w = this.all.get(id);
    if (event === 'closed' && w) w.panel ? w.panel.dispose() : this.drop(w);
    else if (event === 'shown') w?.shown?.(visible);
  }
  close() {
    this.http?.closeAllConnections?.();
    this.http?.close();
  }
}

module.exports = { Webs };
