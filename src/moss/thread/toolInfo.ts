/**
 * What each tool of Moss does and how to use it: the text of its info card
 * (the ⓘ next to the tool, thread/Info.tsx). Each tool of TOOLS (art.tsx)
 * has one entry. The text is plain: what it does, where it is, how to use it
 * in two or three steps, and its keys.
 */

export interface ToolInfo {
  /** What the tool does, in one or two sentences. */
  what: string;
  /** Where the tool is: the IDE and the part of its window. */
  where: string;
  /** How to use it, step by step. */
  how: readonly string[];
  /** Its keys: [keys, what they do]. */
  keys: ReadonlyArray<readonly [string, string]>;
  /** The format of its files, as an example with a few notes (Pulse). */
  format?: { example: readonly string[]; notes: readonly string[] };
}

export const TOOL_INFO: Readonly<Record<string, ToolInfo>> = {
  orbit: {
    what: 'A map of the links of the file in front: the files that it uses, and the files that use it. Moss reads the import lines; no code runs.',
    where: 'Soul: under the files. The ring button of the rail shows or hides it.',
    how: [
      'Open a file in Soul.',
      'Look at Orbit under the files: a full dot is an open file, a ring is a closed file.',
      'Click a dot to open that file.',
    ],
    keys: [['⌘B', 'Show or hide the side view']],
  },
  reach: {
    what: 'What a change of a function reaches: the places that call it, the files that depend on them, and their tests, in order.',
    where: 'Soul and Gusto: the panel on the right.',
    how: [
      'Put the caret in a function, or click the small pill at the end of its line.',
      'Reach lists the places 1, 2, 3, with a bar for the number of calls.',
      'Click a place to open it.',
    ],
    keys: [['⌘7', 'Show or hide the panel (Gusto)']],
  },
  river: {
    what: 'The runs of the console on a line of time: one dot for each run, in the color of its cell. A larger dot ran longer; a red dot is an error.',
    where: 'Atman: the head of the console.',
    how: [
      'Run a cell, a line or the file.',
      'Click a dot: the values show as they were after that run.',
      'Option-click a second dot to compare two runs. Click the dot again to go back to now.',
    ],
    keys: [
      ['⌘↩', 'Run the cell'],
      ['⇧↩', 'Run the cell, go to the next'],
      ['F9', 'Run the line'],
    ],
  },
  'made-from': {
    what: 'Where a value comes from: the values and the files that made it, read from the code of your runs. Nothing runs to draw it.',
    where: 'Atman: under the variables.',
    how: [
      'Run your code.',
      'Pick a value in Variables.',
      'Made from shows its sources under the list.',
    ],
    keys: [
      ['↑ ↓', 'Move between the values'],
      ['↩', 'Open the value'],
    ],
  },
  loom: {
    what: 'The values that each cell of a notebook makes, and the cells that use them. A thread links them; a dashed thread goes to an old value.',
    where: 'Zeal: the panel on the right.',
    how: [
      'Run the cells of a notebook.',
      '"→ 2" tells how many cells use a value. "old" means: run its cell again.',
      'Click a value to go to its cell.',
    ],
    keys: [
      ['⇧↩', 'Run the cell, go to the next'],
      ['⌃⇧↩', 'Run all the cells'],
    ],
  },
  blueprint: {
    what: 'The members of the class or the file at the caret, each with a bar for its uses and the lanes of its tests.',
    where: 'Gusto: the panel on the right. Soul: under Reach.',
    how: [
      'Put the caret in a class or a file of code.',
      'Read the members: a longer bar has more uses.',
      'Click a member to go to it.',
    ],
    keys: [['⌘7', 'Show or hide the panel (Gusto)']],
  },
  lanes: {
    what: 'Each test as a lane of dots over its last runs: green passed, red failed, a ring did not run. A test that fails now and then shows at once.',
    where: 'Soul and Gusto: the panel under the code. Atman: the Tests pane of the console.',
    how: [
      'Open the panel on its Tests view.',
      'Run all the tests, or only the tests that failed.',
      'Click a lane to see its runs.',
    ],
    keys: [
      ['⌘J', 'Show or hide the panel (Soul)'],
      ['⌘4', 'Show the lanes (Gusto)'],
      ['⌃⇧R', 'Run all the tests (Gusto)'],
    ],
  },
  pulse: {
    what: 'Send web requests that are plain-text files of the repo (.http), so git keeps their versions. Paste a cURL, keep its versions and tries, test the answer with scripts; Rumi keeps each secret and asks once for each host.',
    where:
      'Each IDE: open a .http file. Also its room on the rail (collections, versions, the cURL sheet, the studio of scripts), and the sheet (⌃⌘R) over any room.',
    how: [
      'Paste a cURL in the room, or write a request in a .http file; the values of each place go in a file such as local.values.',
      'Send it with ⌘↩; the first time, Rumi asks you for its host. A change to a live place shows its plan first.',
      'Read the answer as a tree, a table, a chart or its stats; a check that you pick waits in Changes to write.',
    ],
    keys: [
      ['⌘↩', 'Send'],
      ['⇧⌘↩', 'Run the set'],
      ['⌃⌘R', 'The sheet (paste a cURL there too)'],
      ['⌃⌘5', 'The room'],
    ],
    format: {
      example: [
        '# Get one order',
        'GET {{base}}/orders/{{id}}',
        'Authorization: Bearer {{secret:shop.token}}',
        '',
        '> status == 200',
        '> body.id == {{id}}',
        '> time < 500 ms',
      ],
      notes: [
        'The # line is the title. Then the method and the address, the headers, an empty line and the body.',
        '{{name}} comes from the place: name = value in <place>.values. {{secret:name}} comes from the Rumi vault.',
        'Checks: status == 200, status in 200..299, body.path == value, body.path exists, body.items[*].id is number, body.name contains "tea", header.name == value, time < 500 ms.',
        'Scripts: < {% … %} before the request line, > {% … %} after the body. Settings: # @timeout 10 s, # @redirects 5, # @cookies off, # @retry 1.',
      ],
    },
  },
  gauge: {
    what: 'What the repo needs now and at scale: its processes now, the load of your users, the risks of the code, the data and the deploy files.',
    where: 'Soul, Atman and Gusto: the gauge button of the rail.',
    how: [
      'Open Gauge with its button.',
      'Choose a view: Load, Now, Code, Data or Deploy.',
      'Each number tells where it comes from: measured, from the code, from you, or assumed.',
    ],
    keys: [['⇧⌘P', 'Commands: type "Gauge" (Soul)']],
  },
};

/** The info of a tool, or null for an unknown tool. */
export function toolInfo(id: string): ToolInfo | null {
  return TOOL_INFO[id] ?? null;
}
