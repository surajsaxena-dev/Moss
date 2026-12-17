/**
 * End to end: the Languages sheet, on the dev server of Enigma.
 *
 * - The table of languages of Moss is the table of the engine.
 * - A repo with Java files: the chip of the language server says that the
 *   server is missing, and opens the sheet. "Get it" downloads the server (a
 *   fake archive that the test serves, with the SHA-256 of the catalog),
 *   shows how far it is, and ends in the state "Needs Java 21" because this
 *   user has only Java 17. "Get Java 21" does the same for the Java. Then
 *   the server starts when the repo allows changes, and "Remove" takes it
 *   away again.
 * - The dialog of the engine shows for each install (the dev server says yes).
 *
 * The dev server gets its test hooks in a file (`--test-hooks`, e2e/harness.ts): a recipe for each
 * download, the files that the fake download gives, and a finder of Java that sees this user only.
 */
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LANGUAGE_ROWS } from '../src/moss/langtable.ts';
import { makeTarGz } from './fixtures/tar-writer.ts';
import {
  type Env,
  FIXTURES,
  lspChipText,
  MOSS,
  makeShopRepo,
  noProblems,
  openMoss,
  openPage,
  shot,
  startEnv,
} from './harness.ts';

const FAKE_LSP = join(FIXTURES, 'fake-lsp.mjs');
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/** The table of languages that Enigma compiles in (enigma-lsp/src/languages.rs reads this file with include_str!). */
const ENGINE_LANGUAGES = join(MOSS, 'enigma/crates/enigma-lsp/data/languages.json');

const JDTLS_URL = 'https://download.eclipse.org/jdtls/milestones/9.9.9/jdt-language-server.tar.gz';
const JRE_URL = 'https://github.com/adoptium/temurin21-binaries/releases/download/jre.tar.gz';

const jdtlsArchive: Buffer = makeTarGz([
  { name: 'plugins/org.eclipse.equinox.launcher_1.8.0.jar', data: 'jar' },
  { name: 'config_mac/config.ini', data: 'x' },
  { name: 'config_mac_arm/config.ini', data: 'x' },
]);
const jreArchive: Buffer = makeTarGz([
  { name: 'jre-21/Contents/Home/release', data: 'JAVA_VERSION="21.0.1"\n' },
  {
    name: 'jre-21/Contents/Home/bin/java',
    data: `#!/bin/sh\nexec '${process.execPath}' '${FAKE_LSP}'\n`,
    mode: 0o755,
  },
]);

let env: Env;
let root: string;
let repoId: string;

beforeAll(async () => {
  env = await startEnv({
    name: 'languages',
    hooks: ({ base, user, dataDir }) => {
      // A user with Java 17 only.
      const jdk = join(user, '.jdks', 'fake-17');
      mkdirSync(join(jdk, 'bin'), { recursive: true });
      writeFileSync(join(jdk, 'release'), 'JAVA_VERSION="17.0.14"\n');
      writeFileSync(join(jdk, 'bin', 'java'), '#!/bin/sh\n');
      chmodSync(join(jdk, 'bin', 'java'), 0o755);
      // The files that the fake download gives (no network): the dev server reads them from the disk.
      const downloads = join(base, 'fake-downloads');
      mkdirSync(downloads, { recursive: true });
      writeFileSync(join(downloads, 'jdtls.tar.gz'), jdtlsArchive);
      writeFileSync(join(downloads, 'jre.tar.gz'), jreArchive);
      return {
        lsp: {
          locator: {
            userHome: user,
            home: dataDir,
            env: {},
            javaDirs: [join(user, '.jdks')],
            brewPrefixes: [],
            applications: [],
            toolsDirs: [],
            platform: 'darwin',
            arch: 'arm64',
          },
          recipes: [
            {
              id: 'jdtls',
              label: 'Eclipse JDT Language Server',
              version: '9.9.9',
              license: 'EPL-2.0',
              homepage: 'https://example.com',
              needs: 'java21',
              source: 'archive',
              artifacts: {
                any: {
                  url: JDTLS_URL,
                  sha256: sha(jdtlsArchive),
                  size: jdtlsArchive.length,
                  format: 'tar.gz',
                },
              },
              entry: 'plugins',
            },
            {
              id: 'temurin-jre21',
              label: 'Eclipse Temurin 21 runtime',
              version: '21.0.1',
              license: 'GPL-2.0-only WITH Classpath-exception-2.0',
              homepage: 'https://adoptium.net',
              source: 'archive',
              runtime: true,
              artifacts: {
                any: {
                  url: JRE_URL,
                  sha256: sha(jreArchive),
                  size: jreArchive.length,
                  format: 'tar.gz',
                  strip: 1,
                },
              },
              entry: 'Contents/Home/bin/java',
            },
          ],
          // The download comes in four steps, so the sheet has time to show them.
          download: {
            files: {
              [JDTLS_URL]: join(downloads, 'jdtls.tar.gz'),
              [JRE_URL]: join(downloads, 'jre.tar.gz'),
            },
            steps: 4,
            stepMs: 400,
          },
        },
      };
    },
  });
  root = makeShopRepo(env.base).root;
  writeFileSync(
    join(root, 'Main.java'),
    'public class Main {\n  public static void main(String[] a) {}\n}\n',
  );
  writeFileSync(join(root, 'Helper.java'), 'class Helper {}\n');
  repoId = (await env.engine.mount(root)).repo.id;
});

afterAll(async () => {
  await env?.stop();
});

describe('the table of languages', () => {
  it('is the same in Moss and in the engine', () => {
    const moss = LANGUAGE_ROWS.map((r) => ({
      id: r.id,
      label: r.label,
      files: r.files,
      names: r.names ?? {},
    }));
    const engine = (
      JSON.parse(readFileSync(ENGINE_LANGUAGES, 'utf8')) as Array<{
        id: string;
        label: string;
        files: Record<string, string>;
        names?: Record<string, string>;
      }>
    ).map((r) => ({ id: r.id, label: r.label, files: r.files, names: r.names ?? {} }));
    expect(moss).toEqual(engine);
  });
});

describe('the Languages sheet in Soul', () => {
  it('gets the server and its Java, starts it, and removes it', async () => {
    const context = await env.browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const problems = await openPage(env, page, 'midnight', {
      'rumi.moss.look.soul': 'constellation',
    });
    const moss = await openMoss(page, 'soul');
    await moss.getByTestId('code-file-Main.java').click();
    await moss.getByTestId('code-editor').locator('.cm-content').waitFor();

    // The chip (in the status popover of the bottom bar) says that the server is missing, and it opens the sheet.
    const chip = moss.getByTestId('code-lsp');
    await expect.poll(() => lspChipText(moss), { timeout: 10_000 }).toBe('Java · needs a server');
    await chip.click();
    const sheet = moss.getByTestId('languages');
    await sheet.waitFor();
    const java = moss.getByTestId('language-java');
    await expect.poll(() => java.getAttribute('data-state')).toBe('missing');
    expect(await moss.getByTestId('language-java-status').textContent()).toBe(
      'Not on this computer',
    );
    expect(await java.textContent()).toContain('2 files');
    expect(await java.textContent()).toContain('EPL-2.0');
    await shot(page, 'languages-missing');

    // "Get it": the engine asks (the dev server says yes), and the thread fills as the file comes.
    await moss.getByTestId('language-java-action').click();
    await expect.poll(() => java.getAttribute('data-state')).toBe('busy');
    await expect
      .poll(async () =>
        Number(
          await moss
            .locator('[data-testid="language-java"] [role="progressbar"]')
            .getAttribute('aria-valuenow'),
        ),
      )
      .toBeGreaterThan(0);
    await shot(page, 'languages-busy');

    // The server is here, and it needs a newer Java: this user has 17.
    await expect.poll(() => java.getAttribute('data-state'), { timeout: 30_000 }).toBe('warn');
    expect(await moss.getByTestId('language-java-status').textContent()).toBe(
      'Needs Java 21 or later',
    );
    expect(await java.textContent()).toContain('This computer has Java 17.0.14');
    expect(await moss.getByTestId('language-java-action').textContent()).toBe('Get Java 21');
    await shot(page, 'languages-needs-java');

    // "Get Java 21": the same flow for the Java of the server.
    await moss.getByTestId('language-java-action').click();
    await expect.poll(() => java.getAttribute('data-state')).toBe('busy');
    expect(await moss.getByTestId('language-java-status').textContent()).toMatch(/^Java 21: /);
    await expect.poll(() => java.getAttribute('data-state'), { timeout: 30_000 }).toBe('ready');
    expect(await java.textContent()).toContain('Installed by Moss');
    // The repo does not allow changes yet: the row has the button for the consent.
    expect(await moss.getByTestId('language-java-action').textContent()).toBe('Allow changes');

    // Jdtls can run code of the repo (Maven, Gradle), so it needs two consents: changes, then terminals.
    // Moss asks first, in its question sheet; then Enigma asks in its dialog, and the dev server says yes
    // (it runs with --allow).
    await moss.getByTestId('language-java-action').click();
    await moss.getByTestId('ask-allow-write').click();
    await expect
      .poll(async () => moss.getByTestId('language-java-action').textContent())
      .toBe('Allow terminals');
    expect(await java.textContent()).toContain('starts when you allow terminals');

    // Enigma shows at most three dialogs in a minute, and this was the fourth: the sheet says so in plain words.
    await moss.getByTestId('language-java-action').click();
    await moss.getByTestId('ask-allow-shell').click();
    await expect
      .poll(async () => moss.getByTestId('toasts').textContent(), { timeout: 5_000 })
      .toContain('at most three dialogs');
    expect(await moss.getByTestId('language-java-status').textContent()).toBe('Ready');
    // The terminals of the repo are allowed from outside (the command line has no dialog), and the server starts.
    await env.engine.grant(repoId, 'shell');
    await expect
      .poll(async () => moss.getByTestId('language-java-status').textContent(), { timeout: 30_000 })
      .toBe('Running');
    await shot(page, 'languages-running');

    // Esc puts the sheet away. The chip says that the server is ready.
    await page.keyboard.press('Escape');
    await sheet.waitFor({ state: 'detached' });
    await expect.poll(() => lspChipText(moss), { timeout: 15_000 }).toBe('Java · ready');

    // Find Action (the Java IDE has its own keys) opens the sheet again. "Remove" takes the server away, and the sheet offers it again.
    await moss.getByTestId('moss-app').press('Meta+Shift+a');
    await moss.getByTestId('code-palette-input').fill('Languages: Show');
    await moss
      .getByTestId('code-palette')
      .getByText('Languages: Show the Language Servers of This Repo')
      .first()
      .waitFor();
    await moss.getByTestId('code-palette-input').press('Enter');
    await sheet.waitFor();
    await expect.poll(() => java.getAttribute('data-state')).toBe('ready');
    await moss.getByTestId('language-java-remove').click();
    await expect.poll(() => java.getAttribute('data-state'), { timeout: 15_000 }).toBe('missing');
    expect(await moss.getByTestId('language-java-action').textContent()).toBe('Get it');
    await shot(page, 'languages-removed');
    // The sheet goes away, and the chip in the status popover says that the server is missing again.
    await page.keyboard.press('Escape');
    await sheet.waitFor({ state: 'detached' });
    await expect.poll(() => lspChipText(moss), { timeout: 10_000 }).toBe('Java · needs a server');
    await noProblems(page, problems);
    await context.close();
  });
});
