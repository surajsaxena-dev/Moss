/**
 * The starts of a new project: Empty, or a small starter by the kind of
 * work, each with the IDE that fits it. Each starter is real and runs: at
 * most 12 files, with a README that says how to run it. The names in the
 * files come from the name of the project.
 *
 * Rumi makes the folder, starts git on the branch "main" and writes the
 * files (repo.create). The text that a person sees on the start screen
 * names no other product; the files themselves use the usual tools.
 */
import type { IdeId } from '../ides.ts';

export type StartId = 'empty' | 'web' | 'data' | 'model' | 'cli' | 'backend';

export interface StartDef {
  id: StartId;
  /** "A web service". */
  name: string;
  /** "TypeScript", or "" for Empty. */
  lang: string;
  /** What is in it, in a few words. */
  what: string;
  /** The IDE that it opens in. */
  ide: IdeId;
}

export const STARTS: readonly StartDef[] = [
  { id: 'empty', name: 'Empty', lang: '', what: 'A folder with git, nothing else', ide: 'soul' },
  {
    id: 'web',
    name: 'A web service',
    lang: 'TypeScript',
    what: 'One route, one test, a dev server',
    ide: 'soul',
  },
  {
    id: 'data',
    name: 'Data and notebooks',
    lang: 'Python',
    what: 'A notebook, a data folder, a first chart',
    ide: 'zeal',
  },
  {
    id: 'model',
    name: 'A model to train',
    lang: 'Python',
    what: 'A train script you run line by line',
    ide: 'atman',
  },
  {
    id: 'cli',
    name: 'A command-line tool',
    lang: 'Go',
    what: 'One command with flags, one test',
    ide: 'soul',
  },
  {
    id: 'backend',
    name: 'A large backend',
    lang: 'Java',
    what: 'Two modules, a build, and tests',
    ide: 'gusto',
  },
];

export function startDef(id: string): StartDef {
  return STARTS.find((s) => s.id === id) ?? (STARTS[1] as StartDef);
}

/** The words of a start in the sentence of a new project: "a web service in TypeScript". */
export function startWords(s: StartDef): string {
  if (s.id === 'empty') return 'nothing: an empty folder';
  return `${s.name.charAt(0).toLowerCase()}${s.name.slice(1)} in ${s.lang}`;
}

export interface StarterFile {
  path: string;
  text: string;
}

/** A name for a package: small letters, digits and "-". */
export function packageName(name: string): string {
  const s = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return s || 'project';
}

/** A name for a Java package: small letters and digits, never a digit first. */
export function javaPackage(name: string): string {
  const s = name.toLowerCase().replace(/[^a-z0-9]/g, '');
  return /^[a-z]/.test(s) ? s : `app${s}`;
}

const lines = (...l: string[]) => `${l.join('\n')}\n`;

function webFiles(name: string): StarterFile[] {
  const pkg = packageName(name);
  return [
    {
      path: 'package.json',
      text: `${JSON.stringify(
        {
          name: pkg,
          version: '0.1.0',
          private: true,
          type: 'module',
          engines: { node: '>=22.18' },
          scripts: {
            dev: 'node --watch src/server.ts',
            start: 'node src/server.ts',
            test: 'node --test test/*.test.ts',
          },
          devDependencies: { '@types/node': '^22.15.0', typescript: '^5.8.0' },
        },
        null,
        2,
      )}\n`,
    },
    {
      path: 'tsconfig.json',
      text: `${JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2023',
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            allowImportingTsExtensions: true,
            verbatimModuleSyntax: true,
            erasableSyntaxOnly: true,
            noEmit: true,
            strict: true,
            types: ['node'],
          },
          include: ['src', 'test'],
        },
        null,
        2,
      )}\n`,
    },
    {
      path: 'src/app.ts',
      text: lines(
        '/** The answer of the service to a request. */',
        'export interface Reply {',
        '  status: number;',
        '  body: unknown;',
        '}',
        '',
        '/** The one route of the service: GET /hello. */',
        'export function route(method: string, path: string): Reply {',
        "  if (method === 'GET' && path === '/hello') {",
        `    return { status: 200, body: { message: 'Hello from ${pkg}' } };`,
        '  }',
        "  return { status: 404, body: { error: 'Not found' } };",
        '}',
      ),
    },
    {
      path: 'src/server.ts',
      text: lines(
        "import { createServer } from 'node:http';",
        "import { route } from './app.ts';",
        '',
        'const port = Number(process.env.PORT ?? 3000);',
        '',
        'createServer((req, res) => {',
        "  const url = new URL(req.url ?? '/', 'http://localhost');",
        "  const reply = route(req.method ?? 'GET', url.pathname);",
        "  res.writeHead(reply.status, { 'content-type': 'application/json' });",
        '  res.end(JSON.stringify(reply.body));',
        '}).listen(port, () => {',
        `  console.log(\`${pkg} runs on http://localhost:\${port}/hello\`);`,
        '});',
      ),
    },
    {
      path: 'test/app.test.ts',
      text: lines(
        "import assert from 'node:assert/strict';",
        "import { test } from 'node:test';",
        "import { route } from '../src/app.ts';",
        '',
        "test('GET /hello says hello', () => {",
        "  const reply = route('GET', '/hello');",
        '  assert.equal(reply.status, 200);',
        `  assert.deepEqual(reply.body, { message: 'Hello from ${pkg}' });`,
        '});',
      ),
    },
    { path: '.gitignore', text: lines('node_modules/') },
    {
      path: 'README.md',
      text: lines(
        `# ${name}`,
        '',
        'A small web service in TypeScript, with one route and one test.',
        'Node runs the TypeScript files as they are (Node 22.18 or later).',
        '',
        '- `npm run dev`: the dev server on http://localhost:3000/hello. It starts again after each change.',
        '- `npm test`: the test.',
        '- `npm install`: the types for the editor (optional).',
      ),
    },
  ];
}

/** A notebook of nbformat 4.5: each cell with its id, no outputs yet. */
function notebook(name: string): string {
  const md = (id: string, text: string) => ({
    cell_type: 'markdown',
    id,
    metadata: {},
    source: text.split(/(?<=\n)/),
  });
  const code = (id: string, text: string) => ({
    cell_type: 'code',
    execution_count: null,
    id,
    metadata: {},
    outputs: [],
    source: text.split(/(?<=\n)/),
  });
  return `${JSON.stringify(
    {
      cells: [
        md(
          'title',
          `# ${name}\nA first look at the data in \`data/\`. Run the cells from the top.`,
        ),
        code(
          'load',
          "import pandas as pd\n\nweather = pd.read_csv('data/sample.csv', parse_dates=['day'])\nweather.head()",
        ),
        md('chart-title', '## A first chart'),
        code(
          'chart',
          "ax = weather.plot(x='day', y='rain_mm', kind='bar', legend=False, title='Rain each day')\nax.set_xlabel('')\nax.set_ylabel('mm')",
        ),
      ],
      metadata: {
        kernelspec: { display_name: 'Python 3', language: 'python', name: 'python3' },
        language_info: { name: 'python' },
      },
      nbformat: 4,
      nbformat_minor: 5,
    },
    null,
    1,
  )}\n`;
}

function dataFiles(name: string): StarterFile[] {
  return [
    { path: 'first-look.ipynb', text: notebook(name) },
    {
      path: 'data/sample.csv',
      text: lines(
        'day,rain_mm,temp_c',
        '2026-01-05,0.0,4.1',
        '2026-01-06,2.4,3.8',
        '2026-01-07,7.9,5.2',
        '2026-01-08,1.1,6.0',
        '2026-01-09,0.0,2.7',
        '2026-01-10,0.3,1.9',
        '2026-01-11,4.6,3.3',
      ),
    },
    { path: 'requirements.txt', text: lines('pandas', 'matplotlib', 'ipykernel') },
    { path: '.gitignore', text: lines('.ipynb_checkpoints/', '__pycache__/', '.venv/') },
    {
      path: 'README.md',
      text: lines(
        `# ${name}`,
        '',
        'Data and notebooks in Python.',
        '',
        '- `first-look.ipynb`: reads `data/sample.csv` and draws a first chart.',
        '- `data/`: the data. `sample.csv` is a small sample: put your own files next to it.',
        '- `pip install -r requirements.txt`: pandas, matplotlib and a kernel.',
      ),
    },
  ];
}

function modelFiles(name: string): StarterFile[] {
  return [
    {
      path: 'train.py',
      text: lines(
        `"""${name}: train a small model, one cell at a time ("# %%" starts a cell)."""`,
        '',
        '# %% The data: points around a line. The script makes them, so it needs no download.',
        'import numpy as np',
        '',
        'rng = np.random.default_rng(seed=7)',
        'x = rng.uniform(0, 10, size=200)',
        'y = 3.0 * x + 2.0 + rng.normal(0, 1.5, size=200)',
        '',
        '# %% The model: y = w * x + b, from zero',
        'w, b = 0.0, 0.0',
        'learning_rate = 0.01',
        '',
        '# %% Train: each step moves w and b against the error',
        'for step in range(2000):',
        '    error = w * x + b - y',
        '    w -= learning_rate * 2 * np.mean(error * x)',
        '    b -= learning_rate * 2 * np.mean(error)',
        '    if step % 400 == 0:',
        '        print(f"step {step}: loss {np.mean(error ** 2):.3f}")',
        '',
        '# %% Check: the model found a line close to y = 3x + 2',
        'print(f"w = {w:.2f}, b = {b:.2f}")',
        '',
        '# %% See it',
        'import matplotlib.pyplot as plt',
        '',
        'plt.scatter(x, y, s=8, alpha=0.5)',
        'line = np.linspace(0, 10, 50)',
        'plt.plot(line, w * line + b, color="tab:red")',
        'plt.title("The data and the line")',
        'plt.show()',
      ),
    },
    { path: 'requirements.txt', text: lines('numpy', 'matplotlib') },
    { path: '.gitignore', text: lines('__pycache__/', '.venv/') },
    {
      path: 'README.md',
      text: lines(
        `# ${name}`,
        '',
        'A model to train in Python: `train.py` makes data, trains a line and checks it.',
        'Each "# %%" starts a cell: run the cells one by one and look at the values between them.',
        '',
        '- `pip install -r requirements.txt`: numpy and matplotlib.',
        '- `python train.py`: the whole script at once.',
      ),
    },
  ];
}

function cliFiles(name: string): StarterFile[] {
  const mod = packageName(name);
  return [
    { path: 'go.mod', text: lines(`module ${mod}`, '', 'go 1.22') },
    {
      path: 'main.go',
      text: lines(
        `// Command ${mod} counts the lines and the words of a file, or of its input.`,
        'package main',
        '',
        'import (',
        '\t"bufio"',
        '\t"flag"',
        '\t"fmt"',
        '\t"io"',
        '\t"os"',
        '\t"strings"',
        ')',
        '',
        '// count reads text and returns the number of its lines and its words.',
        'func count(r io.Reader) (lines, words int, err error) {',
        '\ts := bufio.NewScanner(r)',
        '\tfor s.Scan() {',
        '\t\tlines++',
        '\t\twords += len(strings.Fields(s.Text()))',
        '\t}',
        '\treturn lines, words, s.Err()',
        '}',
        '',
        'func main() {',
        '\tonlyLines := flag.Bool("lines", false, "print only the number of lines")',
        '\tflag.Usage = func() {',
        `\t\tfmt.Fprintln(flag.CommandLine.Output(), "Usage: ${mod} [-lines] [file]")`,
        '\t\tflag.PrintDefaults()',
        '\t}',
        '\tflag.Parse()',
        '\tvar in io.Reader = os.Stdin',
        '\tif flag.NArg() > 0 {',
        '\t\tf, err := os.Open(flag.Arg(0))',
        '\t\tif err != nil {',
        '\t\t\tfmt.Fprintln(os.Stderr, err)',
        '\t\t\tos.Exit(1)',
        '\t\t}',
        '\t\tdefer f.Close()',
        '\t\tin = f',
        '\t}',
        '\tlines, words, err := count(in)',
        '\tif err != nil {',
        '\t\tfmt.Fprintln(os.Stderr, err)',
        '\t\tos.Exit(1)',
        '\t}',
        '\tif *onlyLines {',
        '\t\tfmt.Println(lines)',
        '\t\treturn',
        '\t}',
        '\tfmt.Printf("%d lines, %d words\\n", lines, words)',
        '}',
      ),
    },
    {
      path: 'main_test.go',
      text: lines(
        'package main',
        '',
        'import (',
        '\t"strings"',
        '\t"testing"',
        ')',
        '',
        'func TestCount(t *testing.T) {',
        '\tlines, words, err := count(strings.NewReader("one two\\nthree\\n"))',
        '\tif err != nil {',
        '\t\tt.Fatal(err)',
        '\t}',
        '\tif lines != 2 || words != 3 {',
        '\t\tt.Fatalf("got %d lines and %d words, want 2 and 3", lines, words)',
        '\t}',
        '}',
      ),
    },
    { path: '.gitignore', text: lines(`/${mod}`) },
    {
      path: 'README.md',
      text: lines(
        `# ${name}`,
        '',
        'A command-line tool in Go: it counts the lines and the words of a file, or of its input.',
        '',
        `- \`go run . README.md\`, or \`go run . -lines README.md\`.`,
        '- `go test ./...`: the test.',
        `- \`go build\`: the program \`${mod}\`.`,
      ),
    },
  ];
}

function backendFiles(name: string): StarterFile[] {
  const pkg = javaPackage(name);
  const dir = (module: string, kind: 'main' | 'test') =>
    `${module}/src/${kind}/java/${pkg}/${module}`;
  return [
    {
      path: 'settings.gradle',
      text: lines(`rootProject.name = '${packageName(name)}'`, '', "include 'core', 'api'"),
    },
    {
      path: 'build.gradle',
      text: lines(
        '// The build of the two modules: core (the rules) and api (what uses them).',
        'subprojects {',
        "    apply plugin: 'java'",
        '',
        '    repositories {',
        '        mavenCentral()',
        '    }',
        '',
        '    java {',
        '        toolchain {',
        '            languageVersion = JavaLanguageVersion.of(21)',
        '        }',
        '    }',
        '',
        '    dependencies {',
        "        testImplementation platform('org.junit:junit-bom:5.11.4')",
        "        testImplementation 'org.junit.jupiter:junit-jupiter'",
        "        testRuntimeOnly 'org.junit.platform:junit-platform-launcher'",
        '    }',
        '',
        '    test {',
        '        useJUnitPlatform()',
        '    }',
        '}',
      ),
    },
    {
      path: 'api/build.gradle',
      text: lines(
        'plugins {',
        "    id 'application'",
        '}',
        '',
        'dependencies {',
        "    implementation project(':core')",
        '}',
        '',
        'application {',
        `    mainClass = '${pkg}.api.Main'`,
        '}',
      ),
    },
    {
      path: `${dir('core', 'main')}/Ledger.java`,
      text: lines(
        `package ${pkg}.core;`,
        '',
        'import java.util.ArrayList;',
        'import java.util.List;',
        '',
        '/** A ledger of amounts in cents. */',
        'public final class Ledger {',
        '    private final List<Long> entries = new ArrayList<>();',
        '',
        '    /** Adds an amount. A negative amount is a refund. */',
        '    public void add(long cents) {',
        '        entries.add(cents);',
        '    }',
        '',
        '    /** The sum of all amounts. */',
        '    public long total() {',
        '        return entries.stream().mapToLong(Long::longValue).sum();',
        '    }',
        '}',
      ),
    },
    {
      path: `${dir('core', 'test')}/LedgerTest.java`,
      text: lines(
        `package ${pkg}.core;`,
        '',
        'import static org.junit.jupiter.api.Assertions.assertEquals;',
        '',
        'import org.junit.jupiter.api.Test;',
        '',
        'class LedgerTest {',
        '    @Test',
        '    void addsTheAmountsAndTheRefunds() {',
        '        Ledger ledger = new Ledger();',
        '        ledger.add(1200);',
        '        ledger.add(-200);',
        '        assertEquals(1000, ledger.total());',
        '    }',
        '}',
      ),
    },
    {
      path: `${dir('api', 'main')}/Main.java`,
      text: lines(
        `package ${pkg}.api;`,
        '',
        `import ${pkg}.core.Ledger;`,
        '',
        '/** The entry point: it uses the rules of the core module. */',
        'public final class Main {',
        '    /** The text of a total in cents, for example "12.50". */',
        '    static String money(long cents) {',
        '        return String.format("%d.%02d", cents / 100, Math.abs(cents % 100));',
        '    }',
        '',
        '    public static void main(String[] args) {',
        '        Ledger ledger = new Ledger();',
        '        ledger.add(1250);',
        '        System.out.println("Total: " + money(ledger.total()));',
        '    }',
        '}',
      ),
    },
    {
      path: `${dir('api', 'test')}/MainTest.java`,
      text: lines(
        `package ${pkg}.api;`,
        '',
        'import static org.junit.jupiter.api.Assertions.assertEquals;',
        '',
        'import org.junit.jupiter.api.Test;',
        '',
        'class MainTest {',
        '    @Test',
        '    void writesCentsAsMoney() {',
        '        assertEquals("12.50", Main.money(1250));',
        '        assertEquals("0.05", Main.money(5));',
        '    }',
        '}',
      ),
    },
    { path: '.gitignore', text: lines('build/', '.gradle/') },
    {
      path: 'README.md',
      text: lines(
        `# ${name}`,
        '',
        'A backend in Java with two modules and a Gradle build:',
        '',
        '- `core`: the rules (a ledger of amounts), with a test.',
        '- `api`: the entry point that uses the core, with a test.',
        '',
        'Run `gradle test` for the tests and `gradle :api:run` for the program (Java 21).',
      ),
    },
  ];
}

/** The starter files of a start, for a project with this name. Empty has none. */
export function starterFiles(id: StartId, name: string): StarterFile[] {
  switch (id) {
    case 'web':
      return webFiles(name);
    case 'data':
      return dataFiles(name);
    case 'model':
      return modelFiles(name);
    case 'cli':
      return cliFiles(name);
    case 'backend':
      return backendFiles(name);
    default:
      return [];
  }
}
