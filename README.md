# Moss

Moss is one app with four IDEs. It installs into Rumi as a web app.

- **Soul**: code in any language. Files, search, changes and a panel are one key away.
- **Atman**: run a line and see the result. The values, the plots and the help stand next to the code.
- **Zeal**: code, notes and charts on one page. Each cell keeps its output.
- **Gusto**: the shape of a large codebase. See what a change reaches and how its tests run.

Moss Home shows one IDE for the whole project, with its reason in plain words.
A repo with more than one language gets parts. Each part names its folders, its language and its IDE.
Home also shows the facts and the folders of the repo.
You choose its layout: Stage, Stage + woven activity, Weave or Margin.

Each IDE keeps its own open files, its own look and its own hue.
The first look is Threadwork: numbered picks and thin threads link the parts that belong together.
Each IDE follows the desktop: Dark or Pastel. You can also choose a theme for each IDE.
When you go to an IDE, a soft light comes from a corner of the window.
You choose the light (Bevel, Lamp or Corners) and its colors in Settings.

Moss opens a file in the IDE that fits it. A setting stops this.
Choose the IDE with the pill at the top, or hold ⌃⌘ and press M. The file in front comes with you.
The switcher has three styles: Bead pull (the first), Shuttle and Rail breath.

All IDEs share a debugger, test lanes, Gauge and the language servers of your computer.
Moss can also open the VS Code that you installed, in a frame.

## The window

Moss has two bars, the same in every IDE and every look (Threadwork, Tide, Strata, Constellation, Folio,
Loom and Lens), in Dark and in Pastel, and over Moss Home, Pulse and your VS Code.

**The top bar** has only these:

- room for the window buttons of your Mac (an empty part of the bar moves the window);
- the mark of Moss, which opens Moss Home;
- the repo: its name, and next to it a quiet chip for its branch and the number of changes. The chip
  opens the Git sheet (⌃⌘G does too). The name opens a popover: "Open Git", the other repos, "Open
  another project…", the two consents of the repo (changes, terminals) as switches, and the hosts that
  you allowed for Pulse;
- the IDE pill with a chevron. It opens a menu of the IDEs, Moss Home and your VS Code, and the
  switcher (⌃⌘M);
- Search (⌘P; double Shift in Gusto): Go to File and the commands of the palette.

While a run is in front, the debug capsule (continue, step, stop) shows next to the pill.

**The bottom bar** has every feature as an icon, in four groups, in the same place in every IDE:

| Group | Icons |
|---|---|
| Explore | Files, Search in files, Blueprint, Orbit |
| Make | Run, Debug, Tests, Terminal, then the icons of the IDE in its hue |
| Check | Problems and Git (each with a count), Gauge, Security check |
| Connect | Pulse, Local cloud, Languages, Extensions |

The IDEs add at most two icons at the end of Make: Atman has Variables and Plots, Zeal has Cells (the
outline of the notebook), Gusto has Launch path and Run settings (the run configurations). A feature
that an IDE has no view for (Zeal has no terminal, debugger or Gauge) keeps its icon, quiet, and its
tooltip says so.

Point at an icon: its name and its key show after half a second ("Tests · ⌃⇧T"). An icon opens or
focuses the view of its feature at its dock place; a second click closes it. It has five states:
rest, pointer over, open (the fill of the hue of the IDE), working (a thin thread runs under it while a
run, a test run or a terminal command goes on, also with Reduce motion, then standing still), and
needs you (a count in a bead: problems, changed files, failed tests). The bar is one toolbar for the
keyboard: Tab enters it, the arrows, Home and End move along it.

The keys are the keys of board 39 where no command uses them already. An IDE keeps the key that it
has for a feature: Files is ⇧⌘E in Soul and ⌘1 in Gusto, Debug is ⇧⌘D in Soul and ⌃D in Gusto, Run is
⌃R in Gusto and F5 in Atman, Git is ⌃⇧G in Soul (the Source Control view) and ⌘9 in Gusto, and Orbit has
no key in Gusto, where ⇧⌘O is Find Anything. The bar adds ⌘7 (Blueprint), ⇧⌘O (Orbit), ⌃R (Run, in
Soul), ⌃⇧T (Tests), ⇧⌘M (Problems), ⌃⌘P (Gauge), ⌃⌘S (Security check), ⌃⌘L (Local cloud), ⌃⌘J
(Languages) and ⇧⌘X (Extensions). Pulse is ⌃⌘R: its icon opens the quick sheet, and the sheet has a button to the room (⌃⌘5).

At the right end of the bar: the kernel (Atman and Zeal: its name and state, Interrupt and Restart),
one status chip, Layouts, Settings and the Assistant (⌃⌘A). The chip shows the language and the caret;
a click opens a popover with the save, the language server, spaces, encoding, line ends, format on
save and Format. Blame, History and Save are in the menu of the editor (the ⋯ button of the file) and in
the palette, with the same keys. "Reconnected" shows next to the chip for two seconds when the link to
the engine comes back.

**A narrow window.** From 1200 px the bar shows all four groups. Below 1200 px, Connect folds into one
More button; below 900 px, Check folds into it too. Explore, Make, the status chip and the Assistant
always stay, and nothing wraps to a second line. Below 1000 px the chip shows only the caret; below
760 px the icons are narrower and the Assistant shows only its icon.

**The question sheet.** A feature that needs a consent of the repo asks once, in a sheet that drops from
the top bar ("Let Moss run commands in shop?"), with "Not now" and "Allow for this repo". "Allow" goes on
to the dialog of your Mac, which still asks. Esc and "Not now" close the sheet. The focus stays in it
while it shows. You take a consent back in the popover of the repo chip, or in Settings › This repo.

## Settings

Settings shows every choice of Moss on one sheet.
It has what Moss shows when it opens, the start screen and the layout of Home.
It also has the switcher, the light, its colors, Pulse in the bottom bar, the IDE that fits and the look of the Git graph.
Then it has the finish (Dark, Pastel, or as the system is), and the look and the colors of each IDE.

Each option shows as a small picture.
Point at an option: a larger picture shows in the margin.
A click applies the option at once. While Settings shows, ⌘Z takes the change back.
A click on an IDE shows all its looks and colors, a sample of code in the colors, and the settings of its look.
"Back to the defaults" sets all the choices to their first values.

To open Settings, use the Settings icon of the bottom bar, ⌘, or the palette ("Moss: Settings").
Esc, or the icon again, goes back to the room before. "This repo" has the two consents of the repo.

## Panes

Each IDE has four panes that you can move: the side view, the tools, the panel and the assistant.
Each pane docks at a place: the left, the right or the foot. Two panes at one place share it as tabs.

At the first start, the editor has the window: only the side view shows beside it.

- **Show or hide a pane.** Click its icon in the bottom bar, for example Blueprint, Variables or Plots. A
  second click, or the × of the pane, hides it. What you leave open is open again the next time.
- In Atman, a run shows the console, and a new plot shows the plots. A pane that you hid yourself stays
  hidden until you open it. Variables and Plots are two panes: you can show one without the other.
- **Move a pane.** Drag its grip (its colour and its name). Three berths rise at the left, the
  right and the foot; let go on one. The ⋯ menu of the place does the same ("Move to Left", "Move
  to Right", "Move to Foot"), and so does ⌃⌥ with an arrow on a grip.
- **Change the size.** Drag the border of a place. A place keeps its size when you switch its tabs.
  Drag it below its fold size and let go: the pane in front closes, and "Open" brings it back.
  Double-click a border, or press Home on it, to give the first size back. The arrow keys move a
  border by 8 px, or 32 px with Shift.
- **Layouts.** The Layouts icon of the bottom bar (the same in every IDE, Zeal too) opens the cards: Focus,
  Balanced, Wide and your own. Each card draws its layout. Save keeps the layout of now under a
  name; Reset gives every pane its first place and size. The palette has "Layout: …" for each, and
  the sheet of each IDE in Settings has the same cards.
- Moss keeps the places, the sizes and your layouts for each IDE and each look.
- **A narrow window** folds a side: the right first, or the side where you did not open a pane
  last. A chip next to Layouts shows a folded pane, in the place of the other side or as a sheet
  over the editor. Below 640 px, the assistant opens over the whole width. Esc closes a sheet.
- The bottom bar folds its groups into More when the window is narrow (see "The window").
- In the Pulse room, a window narrower than 760 px folds the collections rail into a sheet.
- With Reduce motion, the window does not draw back and the berths and sheets only fade. With
  Reduce transparency, the berths and the sheets are solid.

## The side view: your pins

The side view has your pinned views, one under the other: Files, Open files, Changes and Timeline in a
new Moss. The pins are the same in every IDE and every look, and Moss keeps them when you close it.

- **Fold.** Click a title. A folded row keeps one fact, for example the number of changed files.
- **Move.** Drag a title up or down, or press ⌥↑ and ⌥↓ on it.
- **Change the height.** Drag the border between two open rows. A double-click gives the first heights back.
  Until you drag one, a short list takes only the room that it needs, and Files gets the rest.
- **Pin.** The pin in a title keeps the view or takes it off. "Views" at the foot lists every view by its
  name, with its key and its pin.
- A view that you open without a pin (Search, for example) shows under the pins, and the next one takes
  its place. The pinned views stay.
- An icon of the bottom bar goes to its view. A second click on the same icon puts the view away.
- Zeal adds one row of its own: the contents of the notebook, or the threads in Loom.

## Extensions

The extension store opens over any room of Moss: click the Extensions icon of the bottom bar, or press
⇧⌘X. It shows Open VSX, the open gallery of extensions for VS Code.

**What works today.** An extension gives Moss what it has:

- **Color themes** color the whole IDE: the editor, the panes and the terminal.
- **File icons** show in the file tree and in the tabs.
- **Snippets** show in the completions of the editor.
- **Code colors** come for languages that Moss has none for, such as CSV and Prisma. A language that Moss knows
  keeps its own.
- **Code** runs too. A formatter formats, a linter shows its problems, and an extension for a language helps
  while you type. Its commands are in the palette (⇧⌘P), its views are under Views and can stand among your
  pins, and its pages open beside the editor. Its status items are in the status popover at the bottom
  right, and its log is in Output.

A card says **Works in Moss** when we tried the extension in Moss with a real project: 43 of the most used ones
now, such as Prettier, ESLint, GitLens, Python, Ruff, Tailwind CSS, Rust Analyzer, YAML, Code Spell Checker,
Error Lens, Todo Tree and Vim. Other extensions with code can be installed too; their page says that we did not try
them. **Coming soon** stands on what Moss has no place for yet: notebooks, and extensions that need the
TypeScript extension of VS Code.

**Debuggers.** Moss debugs Node, Python, Go and Java itself. For another language, get its debugger from the kind
Debuggers of the store:

1. Open Run and Debug. "Set up …" makes the file `.vscode/launch.json` with what the extension proposes. When
   the project has the file already, its configurations stand in Program, and a line says why one of them can't
   start.
2. Set breakpoints beside the line numbers, and press Start Debugging. In a file of that language, the key of
   the debugger starts its configuration too.
3. The first time, a dialog of macOS shows the exact command and every other part of the configuration, with the
   tasks that run before it. Say yes, and the same configuration starts at once from then on. Moss asks again
   when something of it changes.

The pauses, the values, the watch and the steps are the same as for the languages of Moss. Watch and Profile are
Moss's own, so they are not there for these. The debugger often needs a tool on your Mac too: its page says which.

**The keys of Vim.** Get the Vim extension, and your files have its keys. Moss has the keys itself, so the code
of the extension doesn't run and needs no consent. The status at the bottom right says the mode. `:w`, `:q`,
`:wq` and `:x` save and close the file, `gd` goes to a definition, `gt` and `gT` go to the next and the last
file, and `za`, `zc`, `zo`, `zM` and `zR` fold. The keys with ⌘ stay the ones of Moss. Not there: the keys in
the cells of a notebook, the settings of the extension, and your `.vimrc`.

Some extensions search with ripgrep, which is a part of VS Code. When your Mac has none, Moss offers to get it.

An extension cannot take room from the editor by itself. A page that you did not ask for comes as a small
note, and opens when you press it.

**Find one.** There are three ways, all from the one field at the top:

- Search. The answers come while you type. The rail at the left has the kinds, and Discover has shelves.
- Paste an address: a page of Open VSX or of the VS Code marketplace, or a .vsix file on the web. An
  extension of the marketplace comes from Open VSX; one that is only in the marketplace is not there.
- Say what you need, and press ⌘↩ (Ask assistant). Your assistant proposes extensions, each with a reason.
  Moss looks each one up in Open VSX and leaves out a name that is not there. The assistant gets your words
  and the names of your extensions, and nothing of your projects. Nothing installs until you press Get.

"From a file…" in the rail installs a .vsix file from your Mac.

**Use one.** The page of an extension has a chip for each theme and each set of file icons. Click a chip to
use it in the IDE in front, and click it again to go back. A theme is in the list of themes of Settings and
of the palette too.

**An extension with code** needs your yes in a dialog of your Mac, and two consents of the project: changes
and terminals. Without them it does nothing in that project. Its page shows whether it runs, with its
settings, its log and a button to start it again. Moss also reads the `.vscode/settings.json` of a project,
and never changes it. The code runs in Node.js: Moss uses the one of your Mac when it is 22.15 or newer, or
offers to get one for itself.

**What you have** is under Installed. The switch turns an extension off: the IDE has its own colors, and your
choice comes back when you turn it on. Remove takes its files off your Mac.

**Checks.** Moss checks the SHA-256 and the signature of Open VSX before it opens a file. A file that does not
fit is deleted. An extension with code, or with no signature, needs your yes in a dialog of your Mac.

## Languages

Moss knows 30 languages. For each one it has colors, and for most it can use a language server.
A server gives errors, hints, Go to Definition and rename while you type.

- Click the Languages icon of the bottom bar (⌃⌘J), or the language server in the popover of the
  status chip (for example "Java · needs a server"), or use the command "Languages: Show the Language
  Servers of This Repo". The Languages sheet opens.
- The sheet has one row for each language of the repo. A row says if its server runs, if Rumi found
  one on this computer, or if Rumi can get one. A thread runs from the language to its server.
- "Get it" asks Rumi to get the server. Rumi shows a dialog with the name, the size, the host and the
  licence. The thread fills while the file comes. Rumi checks the SHA-256 before it unpacks the file.
- The Java server needs Java 21. When this computer has no Java 21, the row offers "Get Java 21".
  The Java of Rumi is only for the language servers.
- A server that Rumi got shows "Remove". A server that Rumi found on the computer stays where it is.
- A server starts when the repo allows changes. A server that can run code of the repo needs
  terminals too. The row has the button for the consent that is missing.

In the editor, the language server also gives these actions.

| Action | Soul and the other IDEs | Gusto |
| --- | --- | --- |
| Rename a symbol, with a preview | F2 | ⇧F6 |
| Go to Definition | F12 or ⌘-click | F12 or ⌘-click |
| Go to Implementation | ⌘F12 | ⌥⌘B |
| Go to Type Definition | The palette | ⌃⇧B |
| Callers and callees | ⇧⌥H | ⌃⌥H |
| The signature of a call | ⇧⌘Space, or type "(" | ⌘P, or type "(" |

A rename shows the change before it applies. It lists the lines of the file in front and the number
of lines in each other file. A rename of a Java class also renames its file: Moss saves the changed
files first, then Rumi moves the file.

## Git

The chip next to the repo name in the top bar shows the branch, the commits to send (↑) and to bring
in (↓), and the number of changed files. A click on the chip opens the Git sheet. So does ⌃⌘G, and the
command "Git: Show the Git Sheet". The chip grows into the header of the sheet. In Soul and Gusto, the Git icon of the
bottom bar shows the Source Control view of the side; in Atman and Zeal it opens the sheet.

- The header has the branch, Fetch, Pull and Push with their counts, and one line that tells what
  happens. A branch with no copy on the remote shows "Publish" in place of "Push".
- The left column has the changes. Each file has a bead: a filled bead is staged. "Stage all" stages
  every file that has no conflict. A click on a file shows its changes in the sheet.
- The box under the files has the message. ⌘↩ commits. ⇧⌘↩ commits and pushes. "Amend last commit"
  replaces the last commit. A secret in a staged file stops the commit (the commit guard).
- The right column has the history. It has three looks that show the same commits: Braid (strands that
  weave), Tideline (marks of time) and Pleats (a straight run of plain commits folds into one strip).
  Choose a look on the sheet or in Settings ("Git graph").
- A click on a commit shows its message and its files. "Make a branch here" starts a branch at it.
- The name of the branch opens the branch menu: search, switch, "New branch…", and a grip to drag a
  branch.
- Terminals are off for the repo: Fetch, Pull and Push wait, and the question sheet offers the consent.
  A repo that is read only waits for the consent for changes.

To merge, drag a branch chip onto another branch, or onto the name of the current branch in the header.
A card says what comes in: the commits, the files, and the files that would conflict. Nothing changes
until you press the button.

- "Merge" brings the branch in. "Move forward" shows when no merge commit is needed.
- "Rebase onto …" puts the branch on top of the other one.
- The keys do the same: Enter on a chip opens a menu, and the command "Git: Merge a Branch into the
  Current One…" picks the branch. ⌘↩ presses the first button. Esc cancels.
- A merge or a move that stops for a conflict opens the conflicts view. Each file has a bead. For each
  block, choose "Keep mine", "Keep theirs" or "Keep both"; the result shows under the block when the
  pointer is on a button. Nothing is written until you press "Finish". "Stop" puts everything back.
  In a rebase, "mine" is the commit that you move.
- A commit, a pull, a merge and a move show a note with "Undo" for a few seconds.

All the commands start with "Git:". The graph look has a command for each look.

## Files: Blueprint, Orbit and file actions

Blueprint and Orbit work for every file, not only for code that has a language server.

- **Blueprint** outlines a JSON, YAML, TOML, Markdown, SQL, CSS, Dockerfile, `.http`, CSV, TSV and
  notebook file, a picture and a PDF. A JSON file shows its keys with types and counts. A Markdown
  file shows headings, links (a broken link has a mark) and code blocks. A SQL file shows tables with
  their keys, views and indexes. A picture shows its size and type. Code with no language server shows
  its functions and types, read by a pattern. A chip says whether Blueprint read the format or guessed
  by pattern. "Used by" lists the files that import the file, and the files that only name it.
- **Orbit** shows a file with no imports by the files that name it (dashed). Dockerfile `COPY`, compose
  files, paths in YAML, JSON and TOML values, and HTML and CSS `url()` give links too.
- **Several files.** ⌘-click adds a file to the selection in the tree, in Orbit and in the "used by"
  lists. ⇧-click takes a range in the tree. Blueprint then shows the files that they share, and a
  section for each file. Orbit puts the selection in the middle, in a dashed ring. A file that all of
  them use has a filled mark, a file that some use has a ring, and pips show which ones.
- **File actions** are the same in the tree, in Blueprint and in Orbit: right-click, or the "⋯" button
  of a row. New file and new folder, rename in place (F2), duplicate (⌘D), move (the menu, or drag a
  row onto a folder) and delete (⌘⌫). A delete goes to the trash of the repo. A toast offers Undo.
  The palette has the same commands, all starting with "Files:".
- **Drop from Finder.** Drop files on the tree, on Blueprint or on Orbit. The frame shows the target
  folder before you let go: on the tree it is the folder under the pointer, and on Blueprint and Orbit
  it is the folder of the file in front. A file with a name that exists asks "Keep both" or "Replace".
  Each file uploads with its progress. Rumi refuses secret file names, files over 50 MB, and paths
  outside the repo. The new file flashes in the tree, and its node flies into Orbit with its links.

## Pulse: web requests in the repo

Pulse sends web requests that are plain-text files of the repo.
So git keeps their versions, and a change is an easy diff.
There are three ways in:

- **The request page.** Open a `.http` file in any IDE. The file stays the editor, with its line
  numbers. The answer opens between the request and its checks. Moss never writes it to the file.
- **The sheet.** The Pulse icon of the bottom bar, or ⌃⌘R, brings a sheet down over any room. Type a
  few words of the title of a request. Then ⌘↩ sends it. The sheet has a button for the room.
- **The room.** ⌃⌘5 (or the Room button of the sheet) shows the collections of the repo with their
  versions, the page of each set and of each request, and "Where the values come from". While the room
  shows, the Pulse icon is open, and a click on it goes back to your IDE. A setting hides the icon from
  the bottom bar. ⌃⌘R, ⌃⌘5 and the palette still open Pulse.

⌘↩ sends the request in front, and ⇧⌘↩ runs its set.
The palette has these commands of Pulse: "Send", "Run the set", "Open the sheet" and "New request".
It also has "Forget the answers of this repo" and "Show in the bottom bar" (or "Hide from the bottom bar").

### The room

- **Collections and versions.** A folder with a `collection.pulse` file is a collection. Each
  subfolder with a `version.pulse` file is a version (v1, v2 …), with its base path. The "+" of the
  rail makes a collection; from a loose set, its requests and scripts move into v1. The "+" pill
  makes the next version as a copy of the last one. A request uses `{{baseUrl}}{{basePath}}`: the place gives
  the base address, the version gives the base path.
- **Snapshots.** "Save snapshot" keeps the requests, the scripts and version.pulse of a version in
  one file of the repo (`_snapshots/*.pulsesnap`). Compare shows each file that differs from now.
  Restore saves a snapshot of now first, checks each file before it writes, and keeps newer files.
- **The method and the address** change in place, in each layout: click the address, type, and Return
  sends it. The file keeps its own line until you press Save; "Put it back" takes your change away.
- **Paste a cURL.** Pulse reads a request that you copied as cURL. It finds its place (a place of the
  repo, or one that it found in the code) and its secrets: Rumi keeps each one in its vault, and the
  file names it. The same method and path as a saved request goes as a try of that request. You can
  change every part before and after a send: the method, the address, each header, the body, and the
  value of a secret (the old value never shows).
- **Tries.** Each send is a try, kept on this computer for 30 days (200 at most). The first one stays
  pinned as the original. "Use this one" puts the changes of a try in Changes to write.
- **Layouts.** Settings has three layouts for the page of a request (Capsule, Dialogue, Sentence),
  two for the tries and two for the page of a set (Relay, List).
- **Views of an answer.** JSON, Table, Chart, Preview (pictures and HTML pages), Raw, Shape, Similar,
  Diff (with the last answer, or the same GET on another place) and Stats (the times of the last
  sends, and Repeat). The kind of the answer picks the first view: a picture shows as a picture, and
  CSV as a table. The button at the end of the bar shows any view large, in front of the room.
- **Charts.** Bars, a line, an area, a pie and a scatter, each one only when the data suits it. The
  pointer or ← → reads each value.
- **Similar** shows the same data as other charts side by side, the other requests of the project and
  the earlier answers with the same fields, and the pictures of the answer. It compares the answers
  that Pulse keeps on this computer, by the names and the types of their fields.
- **The web.** Click a value of an answer to search the web for it, or for pictures like a picture.
  An error has "Search the web" too, with words that you can change first. Your normal browser opens
  Google, only when you press the button. What looks like a secret has no search: a masked value, a
  field such as `access_token`, a long key, and an address that holds a key or that only your network
  can open.
- **Changes to write.** Pulse never changes a file from an answer, a script or Assist by itself. A
  check that you pick in an answer, a value that a script saves and an idea of Assist wait in
  Changes to write, each with its file and its lines. A card of a part writes only on Save.
- **Scripts.** The studio has two sides. A pre-request script sets the request up (values,
  headers, a signature with `pulse.sign`). A post-response script tests the answer
  (`pulse.test`, `pulse.expect`), draws it (`pulse.visualize`) and keeps values (`pulse.values.set`).
  Rumi runs scripts in a sealed worker: no network, no files, no secrets, one second. Each app and
  repo gets its own worker.
- **Scripts copied from other API tools.** The global `pm` gives their common words:
  `pm.environment`, `pm.variables` and `pm.collectionVariables` (`get`, `set`, `unset`, `has`, on
  the values of `pulse.values`), `pm.request`, `pm.response` (`code`, `status`, `json()`, `text()`,
  `responseTime`, `headers.get`, `to.have.status`), `pm.test` and `pm.expect`. Any other word, such
  as `pm.sendRequest` or `pm.require`, stops the script with a plain error that lists the words
  Pulse knows.
- **Places found in the code.** The Places page lists the web addresses of the API that Rumi finds in
  the repo (configs, deploy files, .env files, the API description, the docs), each with its file
  and line. Accept writes one `<env>.values` file.
- **Assist.** A switch asks the agent of Rumi about the request and its answer: checks, an explanation, a fix,
  a script or a name. Rumi masks each secret first. The agent only proposes.

### The plan of a set

Before a set runs, Pulse shows its plan and sends nothing.
The plan shows each request in order, with its method and its host (the address after the values).
For each secret that a request names, the plan shows where the secret goes: a header, the query, the path or the body.
"Send N requests" (↩) runs the set. Cancel (Esc) closes the plan.

- The place of a set stays the same from its start to its end. The switch of the places rests while the set runs.
- The set stops at the first "no" in a dialog of Rumi, and at the first failure of a request that
  names a secret. The requests after it send nothing.
- A request that changed after the plan (another host, other secrets) sends nothing.

### The format of a request

A request is one file that ends with `.http`. A folder of request files is a set. A set runs in the
order of the names of its files.

```
# Get one order
GET {{base}}/orders/{{id}}
Accept: application/json
Authorization: Bearer {{secret:shop.token}}

{"optional": "body after one empty line"}

> status == 200
> body.id == {{id}}
> time < 500 ms
```

- The first line that starts with `#` is the title.
- Then the method and the address, then the headers (`Name: value`), then an empty line and the
  body. A request with no body has no body lines.
- Each line that starts with `>` is a check. Pulse knows these checks, and only these:
  `status == 200`, `status in 200..299`, `body.<path> == <value>`, `body.<path> exists`,
  `body.<path> is number` (or string, boolean, array, object, null), `body.<path> contains "text"`,
  `header.<name> == <value>`, `header.<name> contains <text>` and `time < 500 ms`. A path is a key
  or an index, for example `body.items[0].sku`; `[*]` checks each item of a list, and
  `body.items.length` is the number of items. A value is a number, a "text", `true`, `false`,
  `null`, or `{{name}}`.
- Settings are `# @name value` lines above the request line: `@timeout 10 s`, `@redirects 5`
  (or off), `@cookies off`, `@retry 1` and `@token ./login.http body.access_token` (a token from a
  login request, sent again after a 401).
- A script block `< {% … %}` above the request line runs before it; `> {% … %}` after the body runs
  after the answer. `< ./sign.pre.js` names a script file instead.
- A body with `Content-Type: multipart/form-data` has one part per line: `name = value`, or
  `name < ./path` for a file of the repo.

### Places and secrets

- A place is a file `<place>.values` with `name = value` lines and `#` comments, for example
  `requests/local.values` and `requests/staging.values`. The switch of the places chooses the file.
  Moss keeps the choice for each repo. With no `local` place, Pulse picks no place: you pick one.
- Pulse reads the file of the place in the folder of the request and in each folder above it.
  A value in a nearer file wins.
- `{{name}}` takes its value from the place. A send with no value for a name stops with a clear
  line, for example "No value for id in local.values". A value cannot hold `{{ … }}`: write
  `{{secret:name}}` in the request itself.
- An address has no user part (put the user in an Authorization header) and no hidden characters
  (controls, zero-width or bidi marks). The page shows the host of each address as its own part.
- `{{secret:<name>}}` stays as it is in what Moss sends. Rumi adds the value from its vault, only
  for a host that you allowed with that secret, and masks it in the answer. Moss never sees a secret
  value. A check cannot read a secret.

### Hosts and answers

- Rumi sends each request only to a host that you allowed for Moss in this repo.
  A consent is for one repo: a host that you allowed for one repo does not open another.
- The first send to a new host asks you in a dialog of Rumi. The dialog names the repo.
- The hosts of the repo show under each request page, in the sheet, in the room and in the popover of the repo chip.
  Each host has End. Rumi asks first, and End stops the consent of this repo only.
- Rumi adds the values of secrets and masks them in the answers. The host gets the values.
- The answers stay on this computer, never in git. Moss keeps the last five answers of each request
  and place in the storage of the app. With them, it shows what changed since the last run (new, changed, gone).
- Moss never keeps a cookie that a host sets, and it forgets an answer after 30 days.
  Moss does not compare two answers larger than 512 KB (or 20,000 values) part by part.
  An image larger than 8 MB does not show.
- The history of a request (History in the status line) shows its versions in git.
  It also shows the lines that each version changed, and the change that is not in a commit yet.

## The assistant panels

Moss has a panel for three assistants that you install yourself: the agent of Rumi, ChatGPT
(Codex) and Antigravity (the Antigravity CLI of Google). Moss bundles none of them.
⌃⌘A opens or closes the panel; it is a pane, so it docks like the others.

- Each assistant needs its own consent for each repo. The dialog says where the code goes.
- An assistant never writes a file. Each change comes as a card; you keep it or skip it.
- A command waits for your answer, and only a repo with the consent "shell" can have one.
- Antigravity reads only the repo and never a secret file: Rumi checks each of its tool calls. It
  does not start in a repo that has its own settings for the CLI (`.agents` and the like).
- **Sessions** keep each conversation. **Relay** plans, writes and reviews with up to three assistants;
  **Duet** asks two at once. **Proof runs** start the app and a browser to check a change.
- **Accounts** keeps a profile for each sign-in, and a budget for each session and each day.
  "By model today" shows the usage of each model.
- Skills and MCP servers stay off until you turn one on for a session, and each use asks first.
- Select code and ask: "Ask about the selection", "Explain", "Fix" and "Write a test". A failed
  test, a conflict, a Pulse error and a failed command each have "Ask" too.
- "What leaves your Mac" lists what each assistant sent.

### The security check

The security check of the panel looks at the packages of the repo with OSV.dev, at the updates of
the assistant tools, and at the assistant extensions of the room. A dialog shows what goes to
OSV.dev first: only the names and versions of the packages. The check never changes the repo; it
shows the command of each fix.

## The mark of Moss

The mark of Moss is a block of glass that holds the two leaves of Moss. It shows on the start
screen, while Moss opens, in the Moss menu, in the Dock and the Store of Rumi, and as the icon of
Moss Desktop.

## Install Moss into Rumi

1. Install the packages. The command uses only the local package store:

   ```sh
   pnpm install --offline
   ```

2. Make your publisher key. Do this one time only:

   ```sh
   pnpm key
   ```

   The keys go to `~/.config/moss/publisher.key`, outside the project: an
   ed25519 key and an ML-DSA-65 key, which is quantum-safe. Keep this file
   safe. An update of Moss must have the same keys. A key file of an older
   SDK gets its ML-DSA key with `pnpm key:quantum`.

3. Make the installer:

   ```sh
   pnpm pack:app
   ```

   The installer is `release/Moss-0.3.0.rumiapp`.

4. Install it in Rumi. Use one of these two ways:

   - Open `release/Moss-0.3.0.rumiapp` in the Files app of Rumi.
   - Run `rumi app install release/Moss-0.3.0.rumiapp`.

Rumi shows the publisher, the fingerprint of the key and the capabilities.
You approve the install. Then Moss opens from the Dock of Rumi.

## Moss Desktop for the Mac

Moss Desktop is Moss in its own Mac app.
It has its own Rumi kernel inside, so it does not need your Rumi.
Moss fills the window, and the window buttons of your Mac sit at the start of its top bar (the bar leaves room for them and moves the window).

### Build the app

You need these things:

- A Mac with Apple silicon.
- Node 24.7 or later, npm and pnpm 11.
- A checkout of Rumi at `../Rumi`, with its packages (`pnpm install` in it). Set `RUMI_DIR` to use another checkout.
- The installer of Moss in `release/` (`pnpm pack:app`).

Run these commands:

```sh
cd desktop
npm install
npm run build:mac
```

The build gets the official Node.js from nodejs.org and checks it against `SHASUMS256.txt`.
Then it builds the Rumi desktop of the checkout and copies the Rumi runtime into the app.
The app has no Developer ID signature, and Apple did not notarize it.
The disk image is `release/desktop/Moss-0.3.0-arm64.dmg`.

### Build the protected app

The protected build makes the app hard to change and hard to read:

- The app checks each of its files at each start. The publisher keys of Moss sign the list of the files, with Ed25519 and with ML-DSA-65. A changed file stops the app.
- AES-256-GCM encrypts the code of Rumi in the app. The kernel opens it in memory only.
- The main code of the app is V8 bytecode. Electron cannot run it as Node.js or with a debugger.
- The Node.js of the app has a new signature with the hardened runtime. A debugger cannot attach to it, and it takes no DYLD variables.
- At each start, the app makes a new secret for this start. The kernel gets it from the app, not from a file. The servers of the kernel answer only the requests with this secret, and only the app adds it. Another program of your Mac gets the answer 403.
- The disk image has a password.

These things stay open:

- The check runs inside the app. The ad-hoc signature has no Developer ID, so a person who changes the app can sign it again and remove the check.
- The check covers all of `Contents`, also the files of Electron in `Contents/MacOS` and `Contents/Frameworks`. But these files run before the check, and the library check of macOS stays off until the app has a Developer ID.
- The key of the code is in the bytecode of the app. A person with much time can read bytecode.
- The kernel, its terminals and your shells run as you. A program with your rights can read the files that the kernel writes in its home, and it can stop the app.
- The bootstrap files stay readable: the import hook of Rumi, the loader of the bytecode, and the preload of the window. They hold no key.
- Some servers of the kernel have no secret: the local ports of the Jupyter kernels and of the debuggers. The Unix socket of the rumi command needs the secret of the launch, and only your user can use it.

The password of the disk image comes from your Keychain.
Make its Keychain item one time:

```sh
security add-generic-password -a "$USER" -s moss.dmg.password -w
```

The command asks for the password two times. Then run these commands:

```sh
cd desktop
npm run build:mac:protected
```

The build never shows the password.
It reads the publisher keys of Moss from `~/.config/moss/publisher.key` to sign the list of the files.
The app itself does not use your Keychain. Only its Rumi kernel keeps its keys there, in an item of its own.

### Install it and start it the first time

1. Open the disk image.
2. Drag Moss to Applications.
3. In Applications, Control-click Moss.
4. Choose Open.
5. Click Open in the dialog.

On macOS 15 and later, the dialog can have no Open button.
Then open System Settings › Privacy & Security.
Click Open Anyway for Moss.
You do this one time only.

At the first start, Moss starts its kernel and installs Moss into it.
The data of Moss is in `~/Library/Application Support/Moss`. The kernel uses the `rumi` folder in it.
Moss never uses your own Rumi in `~/.rumi`, and it uses its own ports: 7437, 7457 and 7477.

### Use the app

- To open a repo, choose File › Open Folder… (⌘O), or drop a folder on the window or on the Dock icon.
- File › Open Recent shows the folders that you opened last.
- Each repo starts read-only. For each change of a consent, Moss shows a dialog of your Mac.
- Close Window keeps Moss open. Click the Dock icon to show the window again.
- Quit stops the kernel. The next start keeps your repos.
- Help › Show the Logs in Finder shows the logs of the app.

### Work on the app

| Command | What it does |
| --- | --- |
| `npm run stage` | Puts Node.js, the Rumi runtime and Moss into `desktop/dist/stage`. |
| `npm start` | Starts the app from its source, with the runtime in `desktop/dist/stage`. |
| `npm test` | Runs the unit tests of the app. |
| `npm run build:mac` | Builds the app and the disk image. |
| `npm run build:mac:protected` | Builds the protected app and the disk image with a password. |

`desktop/` has its own `package.json` and its own lockfile.

## Development

You need Node 22.18 or later and pnpm 11.

| Command | What it does |
| --- | --- |
| `pnpm dev` | Starts the dev server on `http://127.0.0.1:7378`. |
| `pnpm build` | Builds the app into `dist/`. |
| `pnpm typecheck` | Checks the types. |
| `pnpm lint` | Checks the code style with Biome. |
| `pnpm test` | Runs the unit tests with Vitest. |
| `pnpm e2e` | Runs the end to end tests: Moss in a window of a real Rumi. |
| `pnpm key` | Makes the publisher key. |
| `pnpm pack:app` | Builds the app and makes the signed installer. |
| `pnpm vendor` | Packs `@rumi/app-sdk` and `@rumi/design` again from a Rumi checkout. |

The dev server shows the page only. Moss gets its data only inside a window of Rumi.

The Rumi packages come from `vendor/` as tarballs.
To update them, run `pnpm vendor`.
The script reads the Rumi checkout at `../Rumi`.
Set `RUMI_DIR` to use another checkout.

The Rumi packages ship TypeScript.
Node does not strip types under `node_modules`.
`scripts/strip-types.ts` strips the types of the Rumi packages for the tools.

### End to end tests

The end to end tests run Moss in a window of a real Rumi, in Google Chrome.
They need these things:

- A checkout of Rumi at `../Rumi`. Set `RUMI_DIR` to use another checkout.
- The packages of that checkout (`pnpm install` in it).
- Google Chrome in `/Applications`.

`pnpm e2e` builds Moss and signs an installer with a new key for the run.
Each test file starts a Rumi kernel in its own temporary home.
Then it installs Moss and opens the desktop of the checkout.
The tests use the mock driver of Rumi, not your own account.

| Variable | What it does |
| --- | --- |
| `RUMI_DIR` | The checkout of Rumi to use. |
| `MOSS_E2E_BUILD=0` | Uses the build in `dist/` as it is. |
| `MOSS_E2E_SHOTS` | A folder for the screenshots of the tests. |
| `MOSS_E2E_LOOK` | Runs the tests in other settings: a list of `pastel`, `reduce-motion`, `reduce-transparency` and `w<width>`, for example `pastel,reduce-motion,w900`. |
| `MOSS_E2E_AUDIT=1` | With `MOSS_E2E_SHOTS`, each screenshot also writes `<name>.json`: text with low contrast, text that is cut, text out of the window, a sideways scroll, glass, and each motion. |

For example, to check the Pulse room in the pastel theme at 640 px:

```sh
MOSS_E2E_LOOK=pastel,reduce-motion,reduce-transparency,w640 MOSS_E2E_AUDIT=1 \
  MOSS_E2E_SHOTS=/tmp/moss-shots pnpm exec vitest run --config vitest.e2e.config.ts e2e/pulse.e2e.test.ts
```

### Layout

- `src/moss/` holds the IDEs. It is the Moss app of the Rumi shell.
- `src/moss/pulse/` holds Pulse, the runner of web requests (its files, its runs, its page, sheet and room).
- `src/moss/languages/` holds the Languages sheet. `src/moss/layout/` holds the panes you resize.
- `src/moss/git/` holds the Git sheet: its data, its actions, its graph, the merge card and the conflicts view.
- `src/moss/files/` holds the file actions, the drop from Finder and the selection. `src/moss/blueprint/` holds the outline of each kind of file.
- `src/ui/`, `src/kernel/`, `src/terminal/` and `src/viewers/` hold the parts of the shell that Moss uses.
- `src/styles/` holds the stylesheets.
- `src/main.tsx` starts the link to Rumi. `src/App.tsx` shows the IDEs or a calm state.
- `rumi.app.json` is the manifest. The packer adds the files and the key.
- `test/` holds the unit tests. `e2e/` holds the end to end tests and their harness.

## Security model

- **Own origin.** Rumi serves Moss at `http://moss.localhost:<port>`. No other app can read its storage.
- **Strict CSP.** Scripts and styles come only from the origin of Moss. Moss has no inline script and no inline style.
- **Trusted Types.** Only the policies `app` and `dompurify` exist. DOMPurify cleans all outside HTML.
- **Ticket.** The desktop gets a ticket from the kernel. It gives the ticket only to the origin of Moss.
- **One use.** A ticket works one time, for 60 seconds. Moss asks for a new ticket after a drop.
- **Capabilities.** Moss asks for the groups `read`, `write`, `run`, `code`, `consent`, `projects` and `net`. It gets nothing more.
- **Web requests.** Pulse sends a request only when you send it, or when you run a set after its plan. Rumi sends it, and only to a host that you allowed for the repo. Secrets stay in the vault of Rumi; the host gets their values. The answers stay on this computer for 30 days.
- **Consents.** Each repo still asks you first. "Write" allows changes. "Shell" allows terminals, kernels, debug and test runs.
- **Dialogs.** Rumi shows its own dialog for each consent. Moss cannot answer the dialog.
- **Lock.** When Rumi locks, the kernel stops the calls of Moss, and the desktop removes its window. When Moss sees the lock first, it starts its page again. No file text, output or value stays in its memory.
- **Drafts.** Moss keeps each unsaved change in the kernel of Rumi, encrypted, 2 seconds after the last key. After the unlock, Moss opens the files again with their changes. A save removes the draft.
- **Messages.** Moss sends its messages only to the origin of the desktop. The desktop names Moss on its notes and tasks.
- **Files.** Moss reads files only through the kernel. It has no `/files` address of the desktop. A file from the Finder goes in through `fs.upload` (50 MB at most, never a secret file name, never a path out of the repo).
- **Language servers.** "Get it" needs a dialog of Rumi. Rumi downloads only from a fixed list of hosts and checks the size and the SHA-256 that come with Rumi before it unpacks the file. An npm server installs from its lock file with no script.
- **Merge preview.** The merge card asks `git.merge.preview`, which changes no file, no index and no branch.
- **Scripts of Pulse.** A script runs in a sealed worker of Rumi for each app and repo. It never gets a secret value or the network, and its stacks name no file of Rumi.
- **Signatures.** Two publisher keys sign the manifest: ed25519, and ML-DSA-65, which is quantum-safe. Rumi installs Moss only with both. The manifest holds the SHA-256 of each file.

## License

Proprietary. All rights reserved. See [LICENSE](LICENSE). The open-source packages in Moss keep their own licenses: the build lists them in `THIRD-PARTY-NOTICES.txt` in the bundle.
