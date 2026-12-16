/**
 * One terminal on the page: xterm.js with the WebGL renderer.
 *
 * - The page attaches to the terminal in the kernel and gets the kept output
 *   first. Output chunks have numbers, so a chunk that is in the kept output
 *   does not show twice.
 * - Keys go to the kernel in small batches (4 ms). The page confirms the
 *   output that it showed (flow control), so a fast command cannot flood it.
 * - After a lock, the page attaches again and shows the output that came
 *   while it was locked.
 * - A file path in the output is a link: it opens the file in Moss.
 */
import { kernel } from '@engine';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { WebglAddon } from '@xterm/addon-webgl';
import { type ITheme, Terminal as XTerm } from '@xterm/xterm';
import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef } from 'react';
import { fonts, type ThemeName, themes } from '../design/index.ts';
import { openMoss } from '../nav.ts';
import { useThemeName } from '../theme.ts';
import { toast } from '../ui/toast.ts';
import { findPaths, resolvePath } from './links.ts';
import { termCall } from './send.ts';
import { putTerm, type TermRow, useTerms } from './store.ts';
import { dropSheets, withInertStyles } from './styles.ts';

/** The colors of a terminal in each theme. */
export function xtermTheme(name: ThemeName): ITheme {
  const t = themes[name];
  if (t.scheme === 'dark') {
    return {
      background: '#100E17',
      foreground: t.ink,
      cursor: t.focus,
      cursorAccent: '#100E17',
      selectionBackground: 'rgba(155, 123, 255, 0.38)',
      scrollbarSliderBackground: 'rgba(244, 242, 250, 0.16)',
      scrollbarSliderHoverBackground: 'rgba(244, 242, 250, 0.28)',
      scrollbarSliderActiveBackground: 'rgba(244, 242, 250, 0.36)',
      black: '#24212F',
      red: '#FB5C8C',
      green: '#2EE6A8',
      yellow: '#FFC845',
      blue: '#7C93FF',
      magenta: '#B79BFF',
      cyan: '#38BDF8',
      white: '#D9D6E6',
      brightBlack: '#6B6680',
      brightRed: '#FF85A8',
      brightGreen: '#74F0C6',
      brightYellow: '#FFD976',
      brightBlue: '#A3B4FF',
      brightMagenta: '#CDB9FF',
      brightCyan: '#7AD3FB',
      brightWhite: '#FFFFFF',
    };
  }
  return {
    background: '#FFFFFF',
    foreground: t.ink,
    cursor: t.focus,
    cursorAccent: '#FFFFFF',
    selectionBackground: 'rgba(106, 85, 224, 0.24)',
    scrollbarSliderBackground: 'rgba(29, 26, 43, 0.16)',
    scrollbarSliderHoverBackground: 'rgba(29, 26, 43, 0.28)',
    scrollbarSliderActiveBackground: 'rgba(29, 26, 43, 0.36)',
    black: '#1D1A2B',
    red: '#C93A6C',
    green: '#1E8A69',
    yellow: '#8A5F00',
    blue: '#2A5BD6',
    magenta: '#6A55E0',
    cyan: '#2A78C4',
    white: '#8C86A0',
    brightBlack: '#57516B',
    brightRed: '#D9487A',
    brightGreen: '#23A07A',
    brightYellow: '#A87400',
    brightBlue: '#3F6FE6',
    brightMagenta: '#7F6BF0',
    brightCyan: '#3A8BD6',
    brightWhite: '#1D1A2B',
  };
}

const ACK_CHARS = 128 * 1024;

export interface XtermHandle {
  focus(): void;
  find(text: string, back: boolean): boolean;
  clear(): void;
}

export const XtermView = forwardRef<
  XtermHandle,
  {
    repoId: string;
    id: string;
    /** Colors of its own, for example of an IDE of Moss. Without them, the theme of the desktop. */
    colors?: ITheme;
  }
>(function XtermView({ repoId, id, colors }, ref) {
  const box = useRef<HTMLDivElement | null>(null);
  const term = useRef<XTerm | null>(null);
  const search = useRef<SearchAddon | null>(null);
  const desktop = useThemeName();
  const theme = useMemo(() => colors ?? xtermTheme(desktop), [colors, desktop]);
  const themeRef = useRef(theme);
  themeRef.current = theme;

  useImperativeHandle(ref, () => ({
    focus: () => term.current?.focus(),
    find: (text, back) =>
      text
        ? back
          ? (search.current?.findPrevious(text) ?? false)
          : (search.current?.findNext(text) ?? false)
        : false,
    clear: () => term.current?.clear(),
  }));

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    let live = true;
    const t = new XTerm({
      fontFamily: fonts.mono,
      fontSize: 13,
      lineHeight: 1.25,
      cursorBlink: true,
      allowProposedApi: true,
      scrollback: 10_000,
      macOptionIsMeta: true,
      theme: themeRef.current,
    });
    term.current = t;
    const fit = new FitAddon();
    const find = new SearchAddon();
    search.current = find;
    const unicode = new Unicode11Addon();
    t.loadAddon(fit);
    t.loadAddon(find);
    t.loadAddon(unicode);
    t.unicode.activeVersion = '11';
    withInertStyles(() => t.open(el));
    try {
      const gl = new WebglAddon();
      gl.onContextLoss(() => withInertStyles(() => gl.dispose()));
      withInertStyles(() => t.loadAddon(gl));
    } catch {
      // No WebGL: the DOM renderer draws the terminal.
    }

    // Paths in the output open in Moss.
    const links = t.registerLinkProvider({
      provideLinks(y, done) {
        const line = t.buffer.active.getLine(y - 1)?.translateToString(true) ?? '';
        const cwd = useTerms.getState().terms[id]?.cwd ?? '';
        const hits = findPaths(line).flatMap((h) => {
          const path = resolvePath(cwd, h.path);
          return path ? [{ h, path }] : [];
        });
        done(
          hits.map(({ h, path }) => ({
            range: { start: { x: h.start + 1, y }, end: { x: h.end, y } },
            text: h.text,
            decorations: { underline: true, pointerCursor: true },
            activate: () =>
              openMoss({
                repoId,
                path,
                ...(h.line ? { line: String(h.line) } : {}),
              }),
          })),
        );
      },
    });

    // Keys: a small batch every 4 ms.
    let pending = '';
    let inputTimer = 0;
    const flush = () => {
      inputTimer = 0;
      const data = pending;
      pending = '';
      if (!data) return;
      termCall('term.input', repoId, id, { data }).catch((error: Error) => {
        if (live) toast(error.message, { tone: 'error' });
      });
    };
    const send = (d: string) => {
      pending += d;
      if (pending.length > 32 * 1024) flush();
      else if (!inputTimer) inputTimer = window.setTimeout(flush, 4);
    };
    const onData = t.onData(send);
    const onBinary = t.onBinary(send);

    // Output, with flow control.
    let attaching = true;
    let lastSeq = 0;
    const queue: Array<{ seq: number; data: string }> = [];
    let unacked = 0;
    const write = (seq: number, data: string) => {
      if (seq <= lastSeq) return;
      lastSeq = seq;
      t.write(data, () => {
        unacked += data.length;
        if (unacked >= ACK_CHARS) {
          const chars = unacked;
          unacked = 0;
          kernel.call('term.ack', { repoId, id, chars }).catch(() => {});
        }
      });
    };
    const offEvents = kernel.onEvent((e) => {
      const d = e.data as { id?: string; seq?: number; data?: string; exitCode?: number | null };
      if (d.id !== id) return;
      if (e.event === 'term.data' && typeof d.data === 'string') {
        const seq = d.seq ?? e.seq;
        if (attaching) queue.push({ seq, data: d.data });
        else write(seq, d.data);
      } else if (e.event === 'term.stopped') {
        const code = d.exitCode;
        t.write(
          `\r\n\u001b[2m[The shell stopped${typeof code === 'number' ? ` with exit code ${code}` : ''}.]\u001b[0m\r\n`,
        );
      }
    });

    const resize = () => {
      if (el.clientWidth < 20 || el.clientHeight < 20) return;
      try {
        fit.fit();
      } catch {
        // The terminal is not ready yet.
      }
    };
    let resizeTimer = 0;
    const onResize = t.onResize(({ cols, rows }) => {
      window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        termCall('term.resize', repoId, id, { cols, rows }).catch(() => {});
      }, 80);
    });
    const observer = new ResizeObserver(() => resize());
    observer.observe(el);

    const attach = async () => {
      attaching = true;
      queue.length = 0;
      try {
        const r = await kernel.call<{ terminal: TermRow; scrollback: string; seq: number }>(
          'term.attach',
          { repoId, id },
        );
        if (!live) return;
        t.reset();
        lastSeq = 0;
        write(r.seq, r.scrollback);
        lastSeq = r.seq;
        putTerm(r.terminal);
        for (const q of queue) write(q.seq, q.data);
      } catch (error) {
        if (live)
          t.write(`\r\n[Moss could not show this terminal: ${(error as Error).message}]\r\n`);
      } finally {
        attaching = false;
        queue.length = 0;
        resize();
        const { cols, rows } = t;
        termCall('term.resize', repoId, id, { cols, rows }).catch(() => {});
      }
    };
    void document.fonts.load(`13px ${fonts.mono}`).finally(() => {
      if (!live) return;
      resize();
      void attach();
    });
    // After the link comes back, the page attaches again: the output of the time away shows.
    const offState = kernel.onState((s) => {
      if (s === 'online' && live) void attach();
    });

    return () => {
      live = false;
      window.clearTimeout(inputTimer);
      window.clearTimeout(resizeTimer);
      flush();
      offEvents();
      offState();
      observer.disconnect();
      links.dispose();
      onData.dispose();
      onBinary.dispose();
      onResize.dispose();
      term.current = null;
      search.current = null;
      t.dispose();
      dropSheets(el);
      if (kernel.state === 'online') kernel.call('term.detach', { repoId, id }).catch(() => {});
    };
  }, [repoId, id]);

  useEffect(() => {
    if (term.current) term.current.options.theme = theme;
  }, [theme]);

  return <div ref={box} className="rumi-xterm" data-testid={`xterm-${id}`} />;
});
