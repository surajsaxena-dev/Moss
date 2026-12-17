/**
 * A pretend Open VSX for the tests: signed extensions as files, and the answers of the gallery.
 *
 * Enigma asks the gallery for fixed addresses, and the dev server has a file for each one (the hook
 * `ext.download`). An address with no file fails, so a test sees every question that Moss asks.
 * The key of the signatures is a new one for each gallery: Enigma gets its public half.
 */
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import type { TestHooks } from './harness.ts';

const API = 'https://open-vsx.org/api';
const KEY_ID = 'test-key';

export interface Extension {
  id: string;
  name: string;
  description: string;
  version?: string;
  downloads?: number;
  verified?: boolean;
  /** The color of its picture, or no picture. */
  color?: readonly [number, number, number];
  categories?: string[];
  /** The `contributes` of its manifest, and the other parts of it (main, activationEvents). */
  contributes?: Record<string, unknown>;
  more?: Record<string, unknown>;
  files?: Record<string, string>;
  readme?: string;
}

/** A question of the store, as Enigma writes it in the address. */
export interface Asked {
  query?: string;
  category?: string;
  sort?: 'relevance' | 'downloadCount' | 'averageRating' | 'timestamp';
  offset?: number;
}

/** A PNG of one color. */
function png([r, g, b]: readonly [number, number, number], size = 64): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(size, 0);
  head.writeUInt32BE(size, 4);
  head.set([8, 2], 8);
  const row = Buffer.from([0, ...Array.from({ length: size }, () => [r, g, b]).flat()]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', head),
    chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: size }, () => row)))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

export class PretendGallery {
  private readonly keys = generateKeyPairSync('ed25519');
  private readonly files: Record<string, string> = {};
  private readonly cards = new Map<string, Record<string, unknown>>();
  private next = 0;
  private readonly dir: string;

  constructor(base: string) {
    this.dir = join(base, 'gallery');
    mkdirSync(this.dir, { recursive: true });
  }

  /** The hook of the dev server. Call it after the last extension and the last answer. */
  hooks(): NonNullable<TestHooks['ext']> {
    const der = this.keys.publicKey.export({ type: 'spki', format: 'der' });
    return {
      download: { files: this.files, steps: 2, stepMs: 20 },
      keyId: KEY_ID,
      key: der.subarray(der.length - 32).toString('hex'),
    };
  }

  /** Put a file at an address. */
  put(url: string, content: string | Buffer): void {
    const path = join(this.dir, `f${this.next++}`);
    writeFileSync(path, content);
    this.files[url] = path;
  }

  /** The VSIX of an extension: a path on the disk. */
  vsix(e: Extension): string {
    const dir = join(this.dir, `${e.id}.d`);
    rmSync(dir, { recursive: true, force: true });
    const all: Record<string, string> = {
      'extension.vsixmanifest': '<x/>',
      'extension/package.json': this.manifest(e),
      ...Object.fromEntries(
        Object.entries(e.files ?? {}).map(([path, text]) => [`extension/${path}`, text]),
      ),
    };
    for (const [path, text] of Object.entries(all)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    return this.zip(dir, `${e.id}.vsix`);
  }

  vsixBytes(e: Extension): Buffer {
    return readFileSync(this.vsix(e));
  }

  /** Put an extension in the gallery. `spoiled`: its signature is of another file. */
  publish(e: Extension, spoiled = false): void {
    this.offer(e, readFileSync(this.vsix(e)), this.manifest(e), spoiled);
  }

  /** Put the file of a real extension in the gallery. The gallery signs it with its own key. */
  publishFile(id: string, vsix: string): void {
    const manifest = execFileSync('/usr/bin/unzip', ['-p', vsix, 'extension/package.json'], {
      maxBuffer: 64e6,
    }).toString();
    const { version } = JSON.parse(manifest.replace(/^\uFEFF/, ''));
    this.offer({ id, name: id, description: id, version }, readFileSync(vsix), manifest);
  }

  private offer(e: Extension, bytes: Buffer, manifest: string, spoiled = false): void {
    const [ns, name] = e.id.split('.') as [string, string];
    const version = e.version ?? '1.0.0';
    const base = `${API}/${ns}/${name}`;
    const at = (file: string) => `${base}/${version}/file/${file}`;
    const signature = join(this.dir, `${e.id}.s`);
    mkdirSync(signature, { recursive: true });
    writeFileSync(
      join(signature, '.signature.sig'),
      sign(null, spoiled ? Buffer.from('another file') : bytes, this.keys.privateKey),
    );
    const card = {
      namespace: ns,
      namespaceDisplayName: ns.charAt(0).toUpperCase() + ns.slice(1),
      name,
      version,
      displayName: e.name,
      description: e.description,
      downloadCount: e.downloads ?? 1200,
      averageRating: 4.8,
      reviewCount: 12,
      verified: e.verified ?? true,
      timestamp: '2026-11-02T09:00:00Z',
      files: {
        download: at('a.vsix'),
        sha256: at('a.sha256'),
        signature: at('a.sigzip'),
        publicKey: `${API}/-/public-key/${KEY_ID}`,
        manifest: at('package.json'),
        readme: at('readme.md'),
        ...(e.color ? { icon: at('icon.png') } : {}),
      },
    };
    this.cards.set(e.id, card);
    this.put(
      base,
      JSON.stringify({
        ...card,
        targetPlatform: 'universal',
        downloads: { universal: at('a.vsix') },
        downloadSizes: { universal: bytes.length },
        license: 'MIT',
        repository: `https://github.com/${ns}/${name}`,
        categories: e.categories ?? ['Themes'],
      }),
    );
    this.put(at('a.vsix'), bytes);
    this.put(at('a.sha256'), createHash('sha256').update(bytes).digest('hex'));
    this.put(at('a.sigzip'), readFileSync(this.zip(signature, `${e.id}.sigzip`)));
    this.put(at('package.json'), manifest);
    this.put(at('readme.md'), e.readme ?? `# ${e.name}\n\n${e.description}\n`);
    if (e.color) this.put(at('icon.png'), png(e.color));
  }

  /** The answer to a search: these extensions, in this order. */
  answer(asked: Asked, ids: readonly string[], total = ids.length): void {
    const word = (s: string) =>
      encodeURIComponent(s).replace(
        /[!'()*]/g,
        (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
      );
    const url =
      `${API}/-/search?size=30&offset=${asked.offset ?? 0}` +
      `&sortBy=${asked.sort ?? 'relevance'}&sortOrder=desc` +
      (asked.query ? `&query=${word(asked.query)}` : '') +
      (asked.category ? `&category=${word(asked.category)}` : '');
    this.put(
      url,
      JSON.stringify({ totalSize: total, extensions: ids.map((id) => this.cards.get(id)) }),
    );
  }

  private manifest(e: Extension): string {
    const [publisher, name] = e.id.split('.');
    return JSON.stringify({
      publisher,
      name,
      version: e.version ?? '1.0.0',
      displayName: e.name,
      description: e.description,
      engines: { vscode: '^1.80.0' },
      contributes: e.contributes ?? {},
      ...e.more,
    });
  }

  private zip(dir: string, name: string): string {
    const out = join(this.dir, name);
    rmSync(out, { force: true });
    execFileSync('/usr/bin/zip', ['-qr', out, '.'], { cwd: dir });
    return out;
  }
}
