/**
 * A small writer of tar archives for the tests: it makes the archives that
 * the unpack must accept, and the ones that it must refuse.
 */
import { gzipSync } from 'node:zlib';

export interface TarEntry {
  name: string;
  type?: 'file' | 'dir' | 'symlink' | 'hardlink' | 'fifo';
  data?: Buffer | string;
  mode?: number;
  link?: string;
  /** How a name of more than 100 bytes goes in: a pax header, or a GNU long name. */
  long?: 'pax' | 'gnu';
}

const TYPE = { file: '0', dir: '5', symlink: '2', hardlink: '1', fifo: '6' } as const;

function field(text: string, length: number): Buffer {
  const b = Buffer.alloc(length);
  b.write(text.slice(0, length), 'utf8');
  return b;
}

function octal(n: number, length: number): Buffer {
  return field(`${n.toString(8).padStart(length - 1, '0')}\0`, length);
}

function header(
  name: string,
  type: string,
  size: number,
  mode: number,
  link = '',
  magic: 'posix' | 'gnu' = 'posix',
): Buffer {
  const h = Buffer.alloc(512);
  field(name, 100).copy(h, 0);
  octal(mode, 8).copy(h, 100);
  octal(0, 8).copy(h, 108);
  octal(0, 8).copy(h, 116);
  octal(size, 12).copy(h, 124);
  octal(0, 12).copy(h, 136);
  h.fill(0x20, 148, 156);
  h.write(type, 156, 'latin1');
  field(link, 100).copy(h, 157);
  if (magic === 'posix') {
    h.write('ustar\0', 257, 'latin1');
    h.write('00', 263, 'latin1');
  } else {
    // The old GNU form: "ustar", two spaces and a null byte.
    h.write('ustar  \0', 257, 'latin1');
  }
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
  return h;
}

function pad(data: Buffer): Buffer {
  const rest = data.length % 512;
  return rest === 0 ? data : Buffer.concat([data, Buffer.alloc(512 - rest)]);
}

export function makeTar(entries: TarEntry[]): Buffer {
  const parts: Buffer[] = [];
  for (const e of entries) {
    const type = TYPE[e.type ?? 'file'];
    const data = Buffer.from(e.data ?? '');
    const size = type === '0' ? data.length : 0;
    const mode = e.mode ?? (type === '5' ? 0o755 : 0o644);
    let name = e.name;
    if (Buffer.byteLength(name) > 100) {
      if (e.long === 'gnu') {
        const body = Buffer.from(`${name}\0`);
        parts.push(header('././@LongLink', 'L', body.length, 0, '', 'gnu'), pad(body));
      } else {
        const record = ` path=${name}\n`;
        let len = record.length + String(record.length).length;
        if (String(len).length !== String(record.length).length) len++;
        const body = Buffer.from(`${len}${record}`);
        parts.push(header('PaxHeader/x', 'x', body.length, 0), pad(body));
      }
      name = name.slice(0, 99);
    }
    parts.push(header(name, type, size, mode, e.link ?? ''));
    if (size > 0) parts.push(pad(data));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

export function makeTarGz(entries: TarEntry[]): Buffer {
  return gzipSync(makeTar(entries));
}
