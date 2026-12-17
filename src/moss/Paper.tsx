/**
 * The file icon of Moss: a small tile in the tint of its kind, with the mark
 * of the kind: "TS", "PY", "{}". A kind that Moss does not know is a tile
 * with two lines of text. The file icons of an extension, when you use them,
 * take the place of the tiles.
 */
import type { CSSProperties } from 'react';
import { usePicture } from './extensions/fileicons.ts';
import { isIde } from './ides.ts';
import { themeOf, useMoss } from './moss.ts';
import { themeDef } from './themes.ts';

const TINT: Record<string, string> = {
  ts: '#5AA9FF',
  mts: '#5AA9FF',
  cts: '#5AA9FF',
  tsx: '#9B7BFF',
  jsx: '#9B7BFF',
  js: '#F5C451',
  mjs: '#F5C451',
  cjs: '#F5C451',
  py: '#4FD1A0',
  pyi: '#4FD1A0',
  ipynb: '#FF9E6B',
  go: '#38BDF8',
  rs: '#FF8A5C',
  swift: '#FF7A59',
  java: '#E8A15A',
  kt: '#B48CFF',
  r: '#5AA9FF',
  rb: '#FB5C8C',
  php: '#9B7BFF',
  c: '#8FA8D8',
  h: '#8FA8D8',
  cpp: '#8FA8D8',
  cs: '#9B7BFF',
  sql: '#FB7FA5',
  css: '#38BDF8',
  scss: '#FB7FA5',
  html: '#FF8A5C',
  md: '#B9A4FF',
  mdx: '#B9A4FF',
  txt: '#A7A3B8',
  json: '#FF9E6B',
  yaml: '#FFC845',
  yml: '#FFC845',
  toml: '#FFC845',
  csv: '#7FE0B5',
  tsv: '#7FE0B5',
  svg: '#2EE6A8',
  png: '#FFC845',
  jpg: '#FFC845',
  sh: '#2EE6A8',
  lock: '#8D88A2',
  // Pulse: a request, in the sky of its room.
  http: '#6CC9E6',
};

/** The mark of a kind, one or two letters or signs. */
const MARK: Record<string, string> = {
  ts: 'TS',
  mts: 'TS',
  cts: 'TS',
  tsx: 'TX',
  jsx: 'JX',
  js: 'JS',
  mjs: 'JS',
  cjs: 'JS',
  py: 'PY',
  pyi: 'PY',
  ipynb: 'NB',
  go: 'GO',
  rs: 'RS',
  swift: 'SW',
  java: 'JA',
  kt: 'KT',
  r: 'R',
  rb: 'RB',
  php: 'PH',
  c: 'C',
  h: 'H',
  cpp: 'C+',
  cs: 'C#',
  sql: 'DB',
  css: '#',
  scss: '#',
  html: '<>',
  vue: 'V',
  md: 'M',
  mdx: 'M',
  json: '{}',
  yaml: 'Y',
  yml: 'Y',
  toml: 'T',
  xml: '<>',
  gradle: 'GR',
  csv: '▦',
  tsv: '▦',
  sh: '$',
};

const extOf = (name: string): string => {
  const base = name.split('/').pop() ?? name;
  return base.includes('.') && !base.startsWith('.')
    ? (base.split('.').pop() ?? '').toLowerCase()
    : '';
};

/** The tint of a file name. */
export function tintOf(name: string): string {
  if ((name.split('/').pop() ?? name).startsWith('.')) return '#8D88A2';
  return TINT[extOf(name)] ?? '#A7A3B8';
}

/** True when the room in front has a light theme. */
const useLight = () =>
  useMoss((s) => (isIde(s.room) ? !themeDef(themeOf(s.room, s)).dark : s.desktop === 'pastel'));

/** The icon of a folder: the mark of Moss, or the picture of the file icons that you use. */
export function FolderPaper({ name, open }: { name: string; open: boolean }) {
  const picture = usePicture(name, open ? 'open' : 'folder', useLight());
  if (picture)
    return <img className="rumi-paper-pic" src={picture} width={14} height={14} alt="" />;
  return <span className="rumi-ftree-folder" aria-hidden />;
}

/** The icon of a file. */
export function Paper({ name, size = 14 }: { name: string; size?: number }) {
  const picture = usePicture(name, 'file', useLight());
  if (picture)
    return <img className="rumi-paper-pic" src={picture} width={size} height={size} alt="" />;
  return <Tile name={name} size={size} />;
}

/** The tile of Moss. Its tint is --paper-tint (the colors are in moss-parts.css). */
function Tile({ name, size }: { name: string; size: number }) {
  const tint = tintOf(name);
  // Pulse: a request is a thread that goes out and comes back.
  if (/\.http$/i.test(name))
    return (
      <svg
        className="rumi-paper-icon pl-paper"
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        style={{ '--paper-tint': tint } as CSSProperties}
        aria-hidden
      >
        <circle cx="3.3" cy="4.8" r="1.6" />
        <path d="M4.9 4.8h6.3a3.2 3.2 0 0 1 0 6.4H4.6" />
        <circle cx="3.4" cy="11.2" r="1.6" fill="currentColor" stroke="none" />
      </svg>
    );
  const mark = MARK[extOf(name)];
  return (
    <svg
      className="rumi-paper-icon"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      style={{ '--paper-tint': tint } as CSSProperties}
      aria-hidden
    >
      <rect x="0.5" y="0.5" width="15" height="15" rx="4" />
      {mark ? (
        <text x="8" y="11.4" textAnchor="middle" fontSize={mark.length > 1 ? 8.4 : 10}>
          {mark}
        </text>
      ) : (
        <path className="rumi-paper-lines" d="M4.5 6h7M4.5 10h4.5" />
      )}
    </svg>
  );
}
