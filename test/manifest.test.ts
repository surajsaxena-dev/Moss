/**
 * The manifest template of Moss (rumi.app.json) follows the rules of the
 * kernel of Rumi (kernel/src/apps/manifest.ts, rumi.app/1). The packer adds
 * the publisher key and the files; Rumi checks the whole manifest again at
 * the install.
 */
import { readFileSync } from 'node:fs';
import { APP_ICONS } from '@rumi/design';
import { describe, expect, it } from 'vitest';

const manifest = JSON.parse(readFileSync(new URL('../rumi.app.json', import.meta.url), 'utf8'));
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const HEX = /^#[0-9A-Fa-f]{6}$/;
const SHAPE_KEYS = new Set(['kind', 'd', 'v', 'paint', 'opacity', 'stroke', 'round', 'rotate']);

describe('the manifest template', () => {
  it('names the app, its version and its publisher', () => {
    expect(manifest.spec).toBe('rumi.app/1');
    expect(manifest.id).toMatch(/^[a-z][a-z0-9-]{1,30}[a-z0-9]$/);
    expect(manifest.version).toBe(pkg.version);
    expect(manifest.version).toMatch(/^\d{1,4}\.\d{1,4}\.\d{1,6}(-[0-9A-Za-z.]{1,24})?$/);
    expect(manifest.name.length).toBeLessThanOrEqual(40);
    expect(manifest.description.length).toBeLessThanOrEqual(200);
    expect(manifest.publisher).toEqual({ name: 'Suraj Saxena' });
    expect(manifest.license).toBe(pkg.license);
    expect(manifest.kind).toBe('web');
    expect(manifest.entry).toBe('index.html');
    // The packer adds the files and the key.
    expect(manifest.files).toBeUndefined();
  });

  it('has the icon of Moss from @rumi/design, as data', () => {
    const icon = APP_ICONS.moss;
    expect(manifest.icon.colors).toEqual([...icon.colors]);
    expect(manifest.icon.accent).toBe(icon.accent);
    for (const c of [...manifest.icon.colors, manifest.icon.accent]) expect(c).toMatch(HEX);
    expect(manifest.icon.shapes).toHaveLength(icon.shapes.length);
    for (const [i, shape] of (manifest.icon.shapes as Array<Record<string, unknown>>).entries()) {
      for (const key of Object.keys(shape)) expect(SHAPE_KEYS.has(key), key).toBe(true);
      expect(shape).toEqual(
        Object.fromEntries(Object.entries(icon.shapes[i] ?? {}).filter(([k]) => SHAPE_KEYS.has(k))),
      );
      if (typeof shape.d === 'string') expect(shape.d).toMatch(/^[MLHVCSQTAZmlhvcsqtaz0-9 .,-]+$/);
    }
  });

  it('asks for the groups that Moss uses, and opens the files that it edits', () => {
    // "projects": the start screen opens, gets and makes projects (Rumi asks each time).
    // "net": Pulse sends web requests through Rumi, only to the hosts that you allow.
    // "assist": Pulse asks Claude small things about a request (each repo asks first).
    // "panels": the assistant panels (Claude, ChatGPT, Antigravity), proof runs and the security check.
    expect(manifest.capabilities).toEqual([
      'read',
      'write',
      'run',
      'code',
      'consent',
      'projects',
      'net',
      'assist',
      'panels',
    ]);
    expect(manifest.window).toEqual({ title: 'Moss', w: 1280, h: 800, frame: 'unified' });
    expect(new Set(manifest.opens).size).toBe(manifest.opens.length);
    expect(manifest.opens.length).toBeLessThanOrEqual(200);
    for (const end of manifest.opens) expect(end).toMatch(/^\.[a-z0-9][a-z0-9.+-]{0,15}$/);
    for (const end of ['.ts', '.py', '.ipynb', '.java', '.md', '.http'])
      expect(manifest.opens).toContain(end);
  });
});
