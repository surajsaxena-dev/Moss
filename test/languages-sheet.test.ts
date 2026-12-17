/**
 * The Languages sheet (moss/languages/model.ts) and the table of languages
 * (moss/langtable.ts).
 *
 * - The table tells the language of a file by its name and by its extension,
 *   and counts the files of each language.
 * - Each language of a repo has one row: its state in plain words, how far an
 *   install is, and the buttons. A row never names another product.
 * - The chip in the status bar tells the same state in a few words.
 */
import { describe, expect, it } from 'vitest';
import {
  countLanguages,
  LANGUAGE_ROWS,
  languageIdOf,
  languageInfoOf,
  languageLabel,
} from '../src/moss/langtable.ts';
import {
  chipOf,
  FIRST_ROWS,
  othersOf,
  pctOf,
  rowOf,
  serverWords,
  sheetOf,
  tileOf,
} from '../src/moss/languages/model.ts';
import type { InstallOffer, InstallProgress, LanguageStatus } from '../src/moss/lsp.ts';

const offer = (over: Partial<InstallOffer> = {}): InstallOffer => ({
  id: 'jdtls',
  label: 'Eclipse JDT Language Server',
  version: '1.62.0',
  license: 'EPL-2.0',
  homepage: 'https://example.com',
  sizeMB: 50,
  via: 'download',
  installing: false,
  ...over,
});

function status(over: Partial<LanguageStatus> = {}): LanguageStatus {
  return {
    language: 'java',
    languageLabel: 'Java',
    server: null,
    label: null,
    runsRepoCode: false,
    needs: null,
    state: 'off',
    message: null,
    found: null,
    install: null,
    runtime: null,
    hint: null,
    ...over,
  };
}

const progress = (over: Partial<InstallProgress> = {}): InstallProgress => ({
  id: 'jdtls',
  label: 'Eclipse JDT Language Server',
  phase: 'download',
  bytes: 0,
  total: 100,
  version: '1.62.0',
  message: null,
  ...over,
});

describe('the table of languages', () => {
  it('tells the language of a file by its extension, in any case', () => {
    expect(languageIdOf('src/Main.java')).toBe('java');
    expect(languageIdOf('a/b/App.TSX')).toBe('typescript');
    expect(languageIdOf('x.mjs')).toBe('typescript');
    expect(languageInfoOf('x.tsx')).toEqual({
      language: 'typescript',
      languageId: 'typescriptreact',
    });
    expect(languageInfoOf('lib/util.hpp')).toEqual({ language: 'cpp', languageId: 'cpp' });
    expect(languageInfoOf('notes.txt')).toBeNull();
    expect(languageInfoOf('Makefile')).toBeNull();
    expect(languageInfoOf('archive.tar.gz')).toBeNull();
  });

  it('tells the language of a file by its name', () => {
    expect(languageIdOf('Dockerfile')).toBe('dockerfile');
    expect(languageIdOf('deploy/Dockerfile.dev')).toBe('dockerfile');
    expect(languageIdOf('Containerfile')).toBe('dockerfile');
    expect(languageIdOf('Gemfile')).toBe('ruby');
    expect(languageIdOf('ios/Podfile')).toBe('ruby');
    expect(languageIdOf('.zshrc')).toBe('shell');
    // A name that only starts like a Dockerfile is not one.
    expect(languageIdOf('Dockerfiles.md')).toBe('markdown');
  });

  it('counts the files of each language', () => {
    const counts = countLanguages([
      'A.java',
      'B.java',
      'x.ts',
      'README.md',
      'notes.txt',
      'Dockerfile',
    ]);
    expect([...counts.entries()].sort()).toEqual([
      ['dockerfile', 1],
      ['java', 2],
      ['markdown', 1],
      ['typescript', 1],
    ]);
  });

  it('has a name for people for each language, and no id twice', () => {
    const ids = LANGUAGE_ROWS.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const row of LANGUAGE_ROWS) {
      expect(languageLabel(row.id)).toBe(row.label);
      expect(Object.keys(row.files).length + Object.keys(row.names ?? {}).length).toBeGreaterThan(
        0,
      );
      for (const ext of Object.keys(row.files)) expect(ext).toMatch(/^\.[a-z0-9+]+$/);
    }
    expect(languageLabel('nothing')).toBe('nothing');
    // The first languages are the old ones, in their old order.
    expect(ids.slice(0, 7)).toEqual(['typescript', 'python', 'swift', 'go', 'rust', 'java', 'r']);
  });

  it('gives each extension to one language only', () => {
    const seen = new Map<string, string>();
    for (const row of LANGUAGE_ROWS) {
      for (const ext of Object.keys(row.files)) {
        expect(seen.get(ext), `${ext} in ${row.id} and ${seen.get(ext)}`).toBeUndefined();
        seen.set(ext, row.id);
      }
    }
  });
});

describe('a row of the sheet', () => {
  it('is ready for a server that runs, with where it came from', () => {
    const r = rowOf(
      status({
        server: 'jdtls',
        label: 'Eclipse JDT Language Server',
        state: 'ready',
        found: { source: 'installed', from: 'Rumi', version: '1.62.0', recipe: 'jdtls' },
      }),
      142,
      {},
    );
    expect(r).toMatchObject({ state: 'ready', status: 'Running', files: 142, tile: 'J' });
    expect(r.detail).toBe('Java language server · Moss · 1.62.0');
    // A server that Rumi installed can be removed while it runs: the kernel stops it first.
    expect(r.remove).toEqual({ id: 'jdtls' });
  });

  it('is ready for a server that Rumi installed and that is not running, with a Remove', () => {
    const r = rowOf(
      status({
        server: 'jdtls',
        label: 'Eclipse JDT Language Server',
        found: { source: 'installed', from: 'Rumi', version: '1.62.0', recipe: 'jdtls' },
      }),
      3,
      {},
    );
    expect(r).toMatchObject({ state: 'ready', status: 'Ready', remove: { id: 'jdtls' } });
    expect(r.detail).toBe('Installed by Moss · 1.62.0');
  });

  it('takes the recipe to remove from the kernel: the servers of one npm package share it', () => {
    const r = rowOf(
      status({
        language: 'css',
        languageLabel: 'CSS',
        server: 'vscode-css-language-server',
        label: 'CSS Language Server',
        found: {
          source: 'installed',
          from: 'Rumi',
          version: '4.10.0',
          recipe: 'vscode-langservers-extracted',
        },
      }),
      4,
      {},
    );
    expect(r.remove).toEqual({ id: 'vscode-langservers-extracted' });
  });

  it.each(['built into Moss', 'built into Rumi'])(
    'is ready, with no Remove, for the server that is "%s"',
    (from) => {
      const r = rowOf(
        status({
          language: 'typescript',
          languageLabel: 'TypeScript and JavaScript',
          server: 'typescript',
          label: 'TypeScript',
          found: { source: 'path', from, version: null, recipe: null },
        }),
        38,
        {},
      );
      expect(r).toMatchObject({ state: 'ready', status: 'Ready', remove: null });
      expect(r.detail).toBe('TypeScript · built in');
    },
  );

  it('is found for a server on this computer, and says what it waits for', () => {
    const base = status({
      language: 'python',
      languageLabel: 'Python',
      server: 'pylsp',
      label: 'Python LSP Server',
      runsRepoCode: true,
      found: { source: 'path', from: 'Python', version: null, recipe: null },
    });
    expect(rowOf({ ...base, needs: 'shell' }, 17, {})).toMatchObject({
      state: 'found',
      status: 'Found on this computer',
      detail: 'Python LSP Server · Python · starts when you allow terminals',
    });
    expect(rowOf({ ...base, needs: 'write' }, 17, {}).detail).toMatch(
      /starts when you allow changes/,
    );
    expect(rowOf(base, 17, {}).remove).toBeNull();
    // The button gives the consent that the server waits for.
    expect(rowOf({ ...base, needs: 'shell' }, 17, {}).primary).toEqual({
      kind: 'allow',
      scope: 'shell',
      label: 'Allow terminals',
    });
    expect(rowOf({ ...base, needs: 'write' }, 17, {}).primary).toEqual({
      kind: 'allow',
      scope: 'write',
      label: 'Allow changes',
    });
    expect(rowOf(base, 17, {}).primary).toBeNull();
  });

  it('shows a server that is starting and one that did not start', () => {
    const f = { source: 'installed' as const, from: 'Rumi', version: '1', recipe: 'jdtls' };
    expect(
      rowOf(
        status({
          server: 'jdtls',
          label: 'Eclipse JDT Language Server',
          found: f,
          state: 'starting',
        }),
        1,
        {},
      ).status,
    ).toBe('Starting');
    expect(
      rowOf(
        status({ server: 'jdtls', found: f, state: 'failed', message: 'It stopped (1).' }),
        1,
        {},
      ),
    ).toMatchObject({
      state: 'failed',
      status: 'Did not start',
      detail: 'It stopped (1).',
      remove: { id: 'jdtls' },
    });
  });

  it('offers to get a server that is not here, with its size and licence', () => {
    const r = rowOf(status({ install: offer() }), 142, {});
    expect(r).toMatchObject({
      state: 'missing',
      status: 'Not on this computer',
      detail: 'Java language server · 50 MB · EPL-2.0',
      primary: { kind: 'get', id: 'jdtls', label: 'Get it' },
    });
  });

  it('draws how far the download is, then the checks, in the same row', () => {
    const base = status({ install: offer() });
    const d = rowOf(base, 1, { jdtls: progress({ bytes: 38, total: 100 }) });
    expect(d).toMatchObject({ state: 'busy', status: 'Downloading 38%', pct: 38, primary: null });
    expect(rowOf(base, 1, { jdtls: progress({ phase: 'check', bytes: 100 }) })).toMatchObject({
      status: 'Checking the SHA-256',
      pct: 100,
    });
    expect(rowOf(base, 1, { jdtls: progress({ phase: 'unpack' }) }).status).toBe('Unpacking');
    // The size is not known: no number, and no pct.
    const unknown = rowOf(base, 1, { jdtls: progress({ total: null }) });
    expect(unknown.status).toBe('Downloading');
    expect(unknown.pct).toBeNull();
  });

  it('keeps the reason when an install failed, and offers to try again', () => {
    const r = rowOf(status({ install: offer() }), 1, {
      jdtls: progress({
        phase: 'failed',
        message: 'The SHA-256 of the file did not match. Nothing was installed.',
      }),
    });
    expect(r).toMatchObject({
      state: 'failed',
      status: 'Did not install',
      primary: { kind: 'get', id: 'jdtls', label: 'Try again' },
    });
    expect(r.detail).toMatch(/SHA-256/);
  });

  it('says that the server needs a newer Java, and offers a Java', () => {
    const runtime = {
      min: 21,
      have: '17.0.14',
      offer: offer({ id: 'temurin-jre21', label: 'Eclipse Temurin 21', sizeMB: 49 }),
    };
    const r = rowOf(
      status({ server: 'jdtls', label: 'Eclipse JDT Language Server', runtime }),
      142,
      {},
    );
    expect(r).toMatchObject({
      state: 'warn',
      status: 'Needs Java 21 or later',
      detail: 'This computer has Java 17.0.14. Java 21 is 49 MB.',
      primary: { kind: 'get', id: 'temurin-jre21', label: 'Get Java 21' },
    });
    const none = rowOf(status({ server: 'jdtls', runtime: { ...runtime, have: null } }), 1, {});
    expect(none.detail).toBe('No Java is on this computer. Java 21 is 49 MB.');
    // While the Java comes, the row is busy with the Java.
    const busy = rowOf(status({ server: 'jdtls', runtime }), 1, {
      'temurin-jre21': progress({ id: 'temurin-jre21', bytes: 32 }),
    });
    expect(busy).toMatchObject({ state: 'busy', status: 'Java 21: downloading 32%' });
    const failed = rowOf(status({ server: 'jdtls', runtime }), 1, {
      'temurin-jre21': progress({ id: 'temurin-jre21', phase: 'failed', message: 'No.' }),
    });
    expect(failed).toMatchObject({
      state: 'failed',
      status: 'Java 21 did not install',
      primary: { id: 'temurin-jre21', label: 'Try again' },
    });
  });

  it('names the Java that Rumi gets: a server that needs 17 gets the Java 21 of Rumi', () => {
    const runtime = {
      min: 17,
      have: '11.0.2',
      offer: offer({
        id: 'temurin-jre21',
        label: 'Eclipse Temurin 21 runtime',
        version: '21.0.12.1+1',
        sizeMB: 46,
      }),
    };
    const r = rowOf(
      status({ language: 'kotlin', server: 'kotlin-language-server', runtime }),
      4,
      {},
    );
    expect(r).toMatchObject({
      state: 'warn',
      status: 'Needs Java 17 or later',
      detail: 'This computer has Java 11.0.2. Java 21 is 46 MB.',
      primary: { kind: 'get', id: 'temurin-jre21', label: 'Get Java 21' },
    });
  });

  it('gives the command for a server that Rumi cannot get', () => {
    const r = rowOf(
      status({
        language: 'go',
        languageLabel: 'Go',
        hint: 'go install golang.org/x/tools/gopls@latest',
      }),
      9,
      {},
    );
    expect(r).toMatchObject({
      state: 'hint',
      detail: 'Install it with: go install golang.org/x/tools/gopls@latest',
      primary: {
        kind: 'copy',
        text: 'go install golang.org/x/tools/gopls@latest',
        label: 'Copy the command',
      },
    });
  });

  it('says that a language has colors only, when no server is known', () => {
    expect(rowOf(status({ language: 'sql', languageLabel: 'SQL' }), 9, {})).toMatchObject({
      state: 'none',
      status: 'Colors only',
      detail: 'No language server for SQL yet.',
      primary: null,
    });
  });

  it('never names another product in a row', () => {
    const words = [
      rowOf(status({ install: offer() }), 1, {}),
      rowOf(
        status({
          server: 'jdtls',
          label: 'Eclipse JDT Language Server',
          found: {
            source: 'editor',
            from: 'an editor on this computer',
            version: '1.50.0',
            recipe: null,
          },
        }),
        1,
        {},
      ),
      rowOf(
        status({
          server: 'jdtls',
          runtime: { min: 21, have: '17', offer: offer({ id: 'temurin-jre21' }) },
        }),
        1,
        {},
      ),
    ].map((r) => `${r.name} ${r.status} ${r.detail}`);
    for (const w of words)
      expect(w).not.toMatch(/VS Code|Spyder|Jupyter|IntelliJ|PyCharm|JetBrains|Eclipse/);
    expect(serverWords('Eclipse JDT Language Server')).toBe('Java language server');
    expect(serverWords(null)).toBe('The language server');
  });

  it('has a tile for each language', () => {
    expect(tileOf('java')).toBe('J');
    expect(tileOf('typescript')).toBe('TS');
    expect(tileOf('unknown-thing')).toBe('U');
  });

  it('counts the download of a progress', () => {
    expect(pctOf(progress({ bytes: 25, total: 100 }))).toBe(25);
    expect(pctOf(progress({ bytes: 500, total: 100 }))).toBe(100);
    expect(pctOf(progress({ bytes: 1, total: 0 }))).toBeNull();
    expect(pctOf(progress({ phase: 'unpack' }))).toBe(100);
  });
});

describe('the sheet of a repo', () => {
  const statuses = [
    status({ language: 'java', languageLabel: 'Java', install: offer() }),
    status({
      language: 'typescript',
      languageLabel: 'TypeScript and JavaScript',
      server: 'typescript',
      label: 'TypeScript',
      found: { source: 'path', from: 'built into Rumi', version: null, recipe: null },
    }),
    status({ language: 'sql', languageLabel: 'SQL' }),
    status({
      language: 'kotlin',
      languageLabel: 'Kotlin',
      install: offer({ id: 'kotlin-language-server' }),
    }),
    status({ language: 'go', languageLabel: 'Go' }),
  ];
  const counts = new Map([
    ['java', 142],
    ['typescript', 38],
    ['sql', 9],
  ]);

  it('names a language in the chip with a short name when its name in the table is long', () => {
    const ts = statuses[1] as LanguageStatus;
    expect(chipOf({ ...ts, state: 'ready' }, true, {}).text).toBe('TypeScript · ready');
    expect(chipOf(status({ language: 'cpp', languageLabel: 'C and C++' }), false, {}).text).toBe(
      'C++ · colors only',
    );
  });

  it('has the languages of the repo, the one with most files first', () => {
    const s = sheetOf(statuses, counts, {});
    expect(s.rows.map((r) => r.language)).toEqual(['java', 'typescript', 'sql']);
    expect(s.total).toBe(2);
    expect(s.ready).toBe(1);
    expect(s.beads).toEqual(['off', 'on']);
    expect(s.headline).toBe('Java needs a language server.');
  });

  it('tells when all the languages are ready, and when none has a server', () => {
    const ok = sheetOf([statuses[1] as LanguageStatus], new Map([['typescript', 3]]), {});
    expect(ok.headline).toBe('All the languages of this repo are ready.');
    const none = sheetOf([statuses[2] as LanguageStatus], new Map([['sql', 3]]), {});
    expect(none.headline).toBe('No language server for this repo yet.');
    expect(none.total).toBe(0);
  });

  it('counts the ready languages when the first one is ready', () => {
    const two = [
      { ...(statuses[1] as LanguageStatus) },
      status({
        language: 'yaml',
        languageLabel: 'YAML',
        install: offer({ id: 'yaml-language-server' }),
      }),
    ];
    const s = sheetOf(
      two,
      new Map([
        ['typescript', 30],
        ['yaml', 4],
      ]),
      {},
    );
    expect(s.headline).toBe('1 of 2 languages are ready.');
  });

  it('lists the other languages, with what they have', () => {
    const others = othersOf(statuses, counts);
    expect(others.map((o) => o.name)).toEqual(['Kotlin', 'Go']);
    expect(others[0]?.state).toBe('can get');
    expect(FIRST_ROWS).toBeGreaterThan(3);
  });
});

describe('the chip in the status bar', () => {
  it('tells each state in a few words', () => {
    const f = { source: 'installed' as const, from: 'Rumi', version: '1', recipe: 'jdtls' };
    expect(chipOf(status({ server: 'jdtls', found: f, state: 'ready' }), true, {})).toEqual({
      text: 'Java · ready',
      tone: 'ok',
      opens: false,
    });
    expect(chipOf(status({ server: 'jdtls', found: f, state: 'starting' }), true, {}).tone).toBe(
      'busy',
    );
    expect(chipOf(status({ server: 'jdtls', found: f, state: 'failed' }), true, {})).toMatchObject({
      text: 'Java · failed',
      tone: 'error',
      opens: true,
    });
    expect(chipOf(status({ server: 'jdtls', found: f, needs: 'shell' }), false, {})).toMatchObject({
      text: 'Java · needs terminals allowed',
      tone: 'warn',
    });
    expect(chipOf(status({ install: offer() }), false, {})).toEqual({
      text: 'Java · needs a server',
      tone: 'warn',
      opens: true,
    });
    expect(
      chipOf(status({ server: 'jdtls', runtime: { min: 21, have: null, offer: null } }), false, {}),
    ).toMatchObject({ text: 'Java · needs Java 21', opens: true });
    expect(chipOf(status({ hint: 'x' }), false, {})).toMatchObject({
      text: 'Java · no server here',
      opens: true,
    });
    expect(chipOf(status(), false, {})).toMatchObject({ text: 'Java · colors only', opens: false });
    expect(chipOf(undefined, false, {})).toMatchObject({
      text: 'No language server',
      tone: 'muted',
    });
  });

  it('shows the install that runs', () => {
    expect(chipOf(status({ install: offer() }), false, { jdtls: progress() })).toMatchObject({
      text: 'Java · getting the server',
      tone: 'busy',
      opens: true,
    });
  });
});
