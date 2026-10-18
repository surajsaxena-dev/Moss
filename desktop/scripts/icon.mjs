/**
 * The icon of Moss Desktop, from the icon data of Moss (rumi.app.json).
 *
 * - `src/moss-icon.svg`: the icon as Rumi draws it (a superellipse mask, the
 *   two colors, the shapes and a soft shine). The start screen shows it.
 * - `dist/build/icon.icns`: the icon of the app for the Finder and the Dock.
 *   On the grid of macOS icons, the body is 824 of 1024 points, with a soft
 *   shadow. Electron draws each size from the SVG, so each size is sharp.
 *
 * Use: node scripts/icon.mjs
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DESKTOP = dirname(dirname(fileURLToPath(import.meta.url)));
const MOSS = dirname(DESKTOP);

/** The continuous-corner mask of an app icon of Rumi: a superellipse with the exponent 5. */
export function maskPath(size = 1024, points = 160) {
  const n = 5;
  const a = size / 2;
  const parts = [];
  for (let i = 0; i < points; i++) {
    const t = (i / points) * 2 * Math.PI;
    const ct = Math.cos(t);
    const st = Math.sin(t);
    const x = a + a * Math.sign(ct) * Math.abs(ct) ** (2 / n);
    const y = a + a * Math.sign(st) * Math.abs(st) ** (2 / n);
    parts.push(`${Math.round(x * 10) / 10} ${Math.round(y * 10) / 10}`);
  }
  return `M${parts.join('L')}Z`;
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

function shapeSvg(shape, fill) {
  const paint = shape.stroke
    ? `fill="none" stroke="${fill}" stroke-width="${shape.stroke}" stroke-linecap="round" stroke-linejoin="round"`
    : shape.round
      ? `fill="${fill}" stroke="${fill}" stroke-width="${shape.round}" stroke-linejoin="round"`
      : `fill="${fill}"`;
  const op = shape.opacity < 1 ? ` opacity="${shape.opacity}"` : '';
  const rot = shape.rotate ? ` transform="rotate(${shape.rotate} 512 512)"` : '';
  const v = shape.v ?? [];
  switch (shape.kind) {
    case 'path':
      return `<path d="${esc(shape.d)}" ${paint}${op}${rot}/>`;
    case 'circle':
      return `<circle cx="${v[0]}" cy="${v[1]}" r="${v[2]}" ${paint}${op}${rot}/>`;
    case 'ellipse':
      return `<ellipse cx="${v[0]}" cy="${v[1]}" rx="${v[2]}" ry="${v[3]}" ${paint}${op}${rot}/>`;
    case 'rect':
      return `<rect x="${v[0]}" y="${v[1]}" width="${v[2]}" height="${v[3]}" rx="${v[4] ?? 0}" ${paint}${op}${rot}/>`;
    default:
      throw new Error(`The icon has a shape of an unknown kind: ${shape.kind}`);
  }
}

/** The SVG of an app icon from its data in rumi.app.json. */
export function iconSvg(icon, label) {
  const shapes = icon.shapes
    .map((s) => shapeSvg(s, s.paint === 'ink' ? '#FFFFFF' : icon.accent))
    .join('');
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024" role="img" aria-label="${esc(label)}">`,
    '<defs>',
    `<linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${icon.colors[0]}"/><stop offset="1" stop-color="${icon.colors[1]}"/></linearGradient>`,
    '<linearGradient id="shine" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#FFFFFF" stop-opacity="0.22"/><stop offset="0.5" stop-color="#FFFFFF" stop-opacity="0"/></linearGradient>',
    `<clipPath id="mask"><path d="${maskPath()}"/></clipPath>`,
    '</defs>',
    '<g clip-path="url(#mask)">',
    '<rect width="1024" height="1024" fill="url(#bg)"/>',
    shapes,
    '<rect width="1024" height="1024" fill="url(#shine)"/>',
    '</g>',
    '</svg>',
  ].join('');
}

/** The sizes of an .iconset: the name of each file and its size in pixels. */
export const ICONSET = [
  ['icon_16x16.png', 16],
  ['icon_16x16@2x.png', 32],
  ['icon_32x32.png', 32],
  ['icon_32x32@2x.png', 64],
  ['icon_128x128.png', 128],
  ['icon_128x128@2x.png', 256],
  ['icon_256x256.png', 256],
  ['icon_256x256@2x.png', 512],
  ['icon_512x512.png', 512],
  ['icon_512x512@2x.png', 1024],
];

export function makeIcon() {
  const manifest = JSON.parse(readFileSync(join(MOSS, 'rumi.app.json'), 'utf8'));
  const svg = iconSvg(manifest.icon, manifest.name);
  writeFileSync(join(DESKTOP, 'src', 'moss-icon.svg'), `${svg}\n`);

  const build = join(DESKTOP, 'dist', 'build');
  const pngs = join(build, 'icon-png');
  const iconset = join(build, 'icon.iconset');
  rmSync(pngs, { recursive: true, force: true });
  rmSync(iconset, { recursive: true, force: true });
  mkdirSync(pngs, { recursive: true });
  mkdirSync(iconset, { recursive: true });
  const sizes = [...new Set(ICONSET.map(([, size]) => size))];
  const electron = join(DESKTOP, 'node_modules', '.bin', 'electron');
  // Electron must start as an app: a terminal of an editor can set ELECTRON_RUN_AS_NODE.
  const { ELECTRON_RUN_AS_NODE: _node, ...env } = process.env;
  execFileSync(
    electron,
    [
      join(DESKTOP, 'scripts', 'render-icon.cjs'),
      join(DESKTOP, 'src', 'moss-icon.svg'),
      pngs,
      ...sizes.map(String),
    ],
    { stdio: ['ignore', 'inherit', 'inherit'], env },
  );
  for (const [name, size] of ICONSET) {
    writeFileSync(join(iconset, name), readFileSync(join(pngs, `${size}.png`)));
  }
  execFileSync('/usr/bin/iconutil', ['-c', 'icns', iconset, '-o', join(build, 'icon.icns')]);
  return join(build, 'icon.icns');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  console.log(`icon: ${makeIcon()}`);
}
