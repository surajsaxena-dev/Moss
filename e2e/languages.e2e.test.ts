/**
 * End to end: the Languages sheet, in a window of a real Rumi.
 *
 * - The table of languages of Moss is the table of the kernel.
 * - A repo with Java files: the chip of the language server says that the
 *   server is missing, and opens the sheet. "Get it" downloads the server (a
 *   fake archive that the test serves, with the SHA-256 of the catalog),
 *   shows how far it is, and ends in the state "Needs Java 21" because this
 *   user has only Java 17. "Get Java 21" does the same for the Java. Then
 *   the server starts when the repo allows changes, and "Remove" takes it
 *   away again.
 * - The dialog of the kernel shows for each install (the test confirms it).
 */
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LANGUAGE_ROWS } from '../src/moss/langtable.ts';
import {
  type LspTestDeps,
  makeShopRepo,
  noProblems,
  openDesktop,
  openMoss,
  RUMI,
  type Rumi,
  rumiModule,
  shot,
  startRumi,
} from './harness.ts';

const FAKE_LSP = join(RUMI, 'kernel', 'test', 'fixtures', 'fake-lsp.mjs');
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

const tar = await rumiModule<{ makeTarGz(entries: unknown[]): Buffer }>(
  'kernel/test/fixtures/tar-writer.ts',
);
const kernelLanguages = await rumiModule<{
  LANGUAGES: Array<{
    id: string;
    label: string;
    files: Record<string, string>;
    names?: Record<string, string>;
  }>;
}>('kernel/src/lsp/languages.ts');

const JDTLS_URL = 'https://download.eclipse.org/jdtls/milestones/9.9.9/jdt-language-server.tar.gz';
const JRE_URL = 'https://github.com/adoptium/temurin21-binaries/releases/download/jre.tar.gz';

const jdtlsArchive: Buffer = tar.makeTarGz([
  { name: 'plugins/org.eclipse.equinox.launcher_1.8.0.jar', data: 'jar' },
  { name: 'config_mac/config.ini', data: 'x' },
  { name: 'config_mac_arm/config.ini', data: 'x' },
]);
const jreArchive: Buffer = tar.makeTarGz([
  { name: 'jre-21/Contents/Home/release', data: 'JAVA_VERSION="21.0.1"\n' },
  {
    name: 'jre-21/Contents/Home/bin/java',
    data: `#!/bin/sh\nexec '${process.execPath}' '${FAKE_LSP}'\n`,
    mode: 0o755,
  },
]);

let rumi: Rumi;
let root: string;
let repoId: string;

beforeAll(async () => {
  rumi = await startRumi({
    name: 'languages',
    lsp: async ({ home, user }): Promise<LspTestDeps> => {
      // A user with Java 17 only.
      const jdk = join(user, '.jdks', 'fake-17');
      mkdirSync(join(jdk, 'bin'), { recursive: true });
      writeFileSync(join(jdk, 'release'), 'JAVA_VERSION="17.0.14"\n');
      writeFileSync(join(jdk, 'bin', 'java'), '#!/bin/sh\n');
      chmodSync(join(jdk, 'bin', 'java'), 0o755);
      const { Locator } = await rumiModule<{ Locator: new (o: unknown) => unknown }>(
        'kernel/src/lsp/discover.ts',
      );
      const archives = new Map([
        [JDTLS_URL, jdtlsArchive],
        [JRE_URL, jreArchive],
      ]);
      return {
        locator: new Locator({
          userHome: user,
          home,
          env: {},
          javaDirs: [join(user, '.jdks')],
          brewPrefixes: [],
          applications: [],
          platform: 'darwin',
          arch: 'arm64',
        }),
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
        download: async (
          url: string,
          dest: string,
          opts: { onProgress(bytes: number, total: number | null): void },
        ) => {
          const bytes = archives.get(url);
          if (!bytes) throw new Error(`no fake file for ${url}`);
          for (let i = 1; i <= 4; i++) {
            await new Promise((r) => setTimeout(r, 400));
            opts.onProgress(Math.floor((bytes.length * i) / 4), bytes.length);
          }
          writeFileSync(dest, bytes);
          return { sha256: sha(bytes), bytes: bytes.length };
        },
      };
    },
  });
  root = (await makeShopRepo(rumi.base)).root;
  writeFileSync(
    join(root, 'Main.java'),
    'public class Main {\n  public static void main(String[] a) {}\n}\n',
  );
  writeFileSync(join(root, 'Helper.java'), 'class Helper {}\n');
  repoId = (await rumi.cli.call<{ repo: { id: string } }>('repo.mount', { path: root })).repo.id;
});

afterAll(async () => {
  await rumi?.stop();
});

describe('the table of languages', () => {
  it('is the same in Moss and in the kernel', () => {
    const moss = LANGUAGE_ROWS.map((r) => ({
      id: r.id,
      label: r.label,
      files: r.files,
      names: r.names ?? {},
    }));
    const kernel = kernelLanguages.LANGUAGES.map((r) => ({
      id: r.id,
      label: r.label,
      files: r.files,
      names: r.names ?? {},
    }));
    expect(moss).toEqual(kernel);
  });
});

describe('the Languages sheet in Soul', () => {
  it('gets the server and its Java, starts it, and removes it', async () => {
    const context = await rumi.browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const problems = await openDesktop(rumi, page, 'midnight', {
      'rumi.moss.look.soul': 'constellation',
    });
    const moss = await openMoss(page, 'soul');
    await moss.getByTestId('code-file-Main.java').click();
    await moss.getByTestId('code-editor').locator('.cm-content').waitFor();

    // The chip says that the server is missing, and it opens the sheet.
    const chip = moss.getByTestId('code-lsp');
    await expect.poll(() => chip.textContent()).toBe('Java · needs a server');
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

    // "Get it": the kernel asks (the test says yes), and the thread fills as the file comes.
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
    expect(await java.textContent()).toContain('Installed by Rumi');
    // The repo does not allow changes yet: the row has the button for the consent.
    expect(await moss.getByTestId('language-java-action').textContent()).toBe('Allow changes');

    // Jdtls can run code of the repo (Maven, Gradle), so it needs two consents: changes, then terminals.
    // The dialogs of the kernel say yes in this test.
    await moss.getByTestId('language-java-action').click();
    await expect
      .poll(async () => moss.getByTestId('language-java-action').textContent())
      .toBe('Allow terminals');
    expect(await java.textContent()).toContain('starts when you allow terminals');

    // The kernel shows at most three dialogs in a minute, and this was the fourth: the sheet says so in plain words.
    await moss.getByTestId('language-java-action').click();
    await expect
      .poll(async () => moss.getByTestId('toasts').textContent(), { timeout: 5_000 })
      .toContain('at most three dialogs');
    expect(await moss.getByTestId('language-java-status').textContent()).toBe('Ready');
    // The terminals of the repo are allowed from outside (the command line has no dialog), and the server starts.
    await rumi.cli.call('repo.allow', { repoId, scope: 'shell' });
    await expect
      .poll(async () => moss.getByTestId('language-java-status').textContent(), { timeout: 30_000 })
      .toBe('Running');
    await shot(page, 'languages-running');

    // Esc puts the sheet away. The chip says that the server is ready.
    await page.keyboard.press('Escape');
    await sheet.waitFor({ state: 'detached' });
    await expect.poll(() => chip.textContent(), { timeout: 15_000 }).toBe('Java · ready');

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
    await expect.poll(() => chip.textContent()).toBe('Java · needs a server');
    await noProblems(page, problems);
    await context.close();
  });
});
