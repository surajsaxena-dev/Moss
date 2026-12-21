# The Moss guide

Every part of Moss 1.1, one section each. New to Moss? Start with the [README](../README.md): what Moss is, how to install it and what is new.

Moss is one Mac app with four IDEs. Its engine, Enigma, is written in Rust and runs inside Moss.app.

- **Soul**: code in any language. Files, search, changes and a panel are one key away.
- **Atman**: run a line and see the result. The values, the plots and the help stand next to the code.
- **Zeal**: code, notes and charts on one page. Each cell keeps its output.
- **Gusto**: from a fresh clone to a running app. Its launch path reads, prepares, builds, tests, runs
  and ships the project; its code view shows the shape of a large codebase and what a change reaches.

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

## Contents

- [Use the app](#use-the-app) and [updates](#updates)
- [The window](#the-window)
- [Settings](#settings)
- [Panes](#panes)
- [The side view: your pins](#the-side-view-your-pins)
- [Gusto: the launch path](#gusto-the-launch-path)
- [Extensions](#extensions)
- [Languages](#languages)
- [Git](#git)
- [Files: Blueprint, Orbit and file actions](#files-blueprint-orbit-and-file-actions)
- [Pulse: web requests in the repo](#pulse-web-requests-in-the-repo)
- [The assistant panels](#the-assistant-panels)
- [The mark of Moss](#the-mark-of-moss)

## Use the app

- To open a project, choose File › Open Folder… (⌘O) or File › Open Recent, use the start screen,
  or drop a folder on the Moss icon in the Dock. A folder dropped on the window does not open.
- Each project starts read-only. "Allow changes" lets Moss write its files, and "Allow terminals"
  lets terminals, tasks, debuggers, kernels and git hooks run. Moss asks in its own sheet, then
  macOS asks in a dialog.
- Close Window keeps Moss running. Click the Dock icon to show the window again.
- Quit stops Enigma. The next start keeps your projects.
- The data of Moss is in `~/Library/Application Support/dev.moss.ide`. Help › Show the Data Folder of
  Moss and Help › Show the Logs in Finder show its folders.

### Updates

Moss › Check for Updates… looks for a newer Moss, and Moss › Check for Updates Automatically (on at
first) looks once a day. An update installs only when you click Install and Restart. Then Moss:

1. Reads the update file only if both of its signatures (Ed25519 and ML-DSA-65) hold with the
   publisher keys inside the Moss that you have.
2. Downloads the new app over https and checks its size and SHA-256 against the signed file.
3. Unpacks it beside the app, and checks its tamper-lock seal with the same keys, its identifier and
   its version.
4. Swaps the two apps with two renames, so any failure leaves your Moss as it was, and starts again.
   Your projects, settings and drafts stay.

Moss needs to be able to write in the folder that holds it (Applications, for an admin user).
Otherwise it says so, and you install the new version by hand.

The address of the updates is set when a release is built (`MOSS_UPDATE_FEED`, an https address
of `moss-update.json`). A build without it looks for nothing, and says so. Moss 1.1.0 is built
without it, so you install each new version by hand:

1. Quit Moss (⌘Q).
2. Download the new disk image from the Releases page of Moss on GitHub, open it and drag Moss to
   Applications. Choose Replace.
3. Open Moss. macOS asks for the first start again, as for the first install, and once to let Moss
   read its key in your login Keychain: click Always Allow.

Your projects, settings and drafts stay, because they live in the data folder, not in the app. To
check a download, compare `shasum -a 256` of the file with the SHA-256 that GitHub lists for it on
the release page.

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
run, a test run or a terminal command goes on; with Reduce motion a line fades in and out), and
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
- With Reduce motion, the window does not draw back and the berths and sheets only fade. The loaders
  keep turning, as the progress wheel of macOS does. With Reduce transparency, the berths and the sheets are solid.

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

## Gusto: the launch path

Gusto opens to its launch path: six steps from a fresh clone to a running app. The Launch/Code switch
in its head goes to the code view of Gusto (Blueprint, Reach, the run configurations, the test lanes,
the debugger, Find Anything, Gauge and the IntelliJ keys). The bottom bar, the palette and opening a
file go there too.

| Step | What Moss does |
| --- | --- |
| 1 · Read | Reads the repo: its languages, how it builds, where it starts and what it talks to. It runs nothing. |
| 2 · Prepare | Checks the tools on this Mac against what the repo asks for, and the settings that it needs to start. |
| 3 · Build | Builds the app without the tests, with the build tool of the repo. |
| 4 · Test | Runs every test of the repo and shows each one in the lanes of the last runs. |
| 5 · Run locally | Starts the app on this Mac, with copies of the cloud services that it talks to. |
| 6 · Ship | Rehearses the deploy on the local cloud: builds the image, pushes it to the local registry and starts it. Nothing leaves your Mac. |

- **The steps** sit in a grid that fits the window. Each step has a ring for its state, a button that
  runs or stops it, the next thing to do, and Ask. Its links show what passed. "Run all" runs the
  steps in order.
- **The console** under the steps has five tabs: Plan, Output, Logs, Docker and Preview. Drag its
  border to change its size, or fold it; Moss keeps its size.
- **Preview.** Run locally shows the app that it started in a sandboxed frame, at the port that the
  app reported. The frame opens only `localhost` and `127.0.0.1`, and Moss never shows itself in it.
- **The status bar** at the foot shows the last run, the failures, the app that is up, the local
  cloud and what the assistant spent.
- **The assistant beside the work.** Explain, Fix and Ask on a step or on the local cloud open the
  assistant pane. The step comes along as context: it shows above the input, and you can take it
  away. The thread shows your own words, and "What was sent" shows the whole question. Changes come
  only when you ask for them, as files to review.
- **Ship never deploys to a real cloud.** It runs a command only when the command aims at the local
  cloud. For a real cloud, Moss writes the script (`scripts/deploy.sh`) and you run it with your own
  sign-in.
- Moss keeps the runs of each project in its storage, after it takes the values that look like
  secrets out of the output.

### The local cloud

The local cloud runs copies of the cloud services that your code calls, in Docker on this Mac: AWS,
Azure, Google Cloud and Oracle Cloud. Your code sends its requests to them and not to the cloud, and
you need no account.

- Open it from its icon in the bottom bar (⌃⌘L), or from Run locally. One click deploys it. Each
  service has a plain name, its port and its state.
- Setting it up has five steps: Read the code (the cloud services that your code calls), Write the
  files, Check Docker, Start and Ready (it answers on its port).
- The copies are the Floci emulators, and their ports listen on 127.0.0.1 only. The AWS and Azure
  copies have a web console ("Open its console").
- Moss talks to Docker through your Docker context (the one that Docker Desktop, Colima or OrbStack
  sets). The containers that you start keep running when Moss quits: they are yours. Stop them from
  Gusto.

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

A card says **Works in Moss** when we tried the extension in Moss with a real project: 45 of the most used ones
now, such as Prettier, ESLint, GitLens, Python, Ruff, Tailwind CSS, Rust Analyzer, YAML, Code Spell Checker,
Error Lens, Todo Tree, REST Book and Vim. Other extensions with code can be installed too; their page says that we did not try
them. **Coming soon** stands on what Moss can't run yet, such as extensions that need the TypeScript
extension of VS Code.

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

**Notebooks.** The notebooks of extensions open in Zeal, as `.ipynb` files do: a `.restbook` of REST Book, for
example.

- The extension runs the cells, and draws its own kinds of output in the cell.
- The bottom bar names the kernel. Click it to choose another one: an extension can run an `.ipynb` too, beside
  the kernels of Jupyter.
- Jupyter Notebook Renderers draws the charts of Plotly in your `.ipynb` files.
- The start page of Zeal has a button for a new notebook of each kind.
- A file that Moss opens as text, such as `.md`, stays a text. Use File: Open … as a Notebook in the palette to
  open it the other way, and File: Open … as Text to go back.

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

**Rooms.** The extensions of a project share one room: a Node.js process behind a sandbox of macOS, which
keeps them from your keys, your Keychain and the data of Moss. One extension has a room of its own: Claude
Code, and only its signed build from Open VSX. It keeps your sign-in, so its fence also opens your login
Keychain and its own sign-in file; everything else stays closed, and no other extension shares its process.
The screens still see one set of commands, views, status items and pages. [SECURITY.md](../SECURITY.md)
says what each fence opens.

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
- The sheet has one row for each language of the repo. A row says if its server runs, if Moss found
  one on this computer, or if Moss can get one. A thread runs from the language to its server.
- "Get it" gets the server. A dialog of your Mac shows the name, the size, the host and the licence.
  The thread fills while the file comes. Moss checks the SHA-256 before it unpacks the file.
- The Java server needs Java 21. When this computer has no Java 21, the row offers "Get Java 21".
  The Java that Moss gets is only for the language servers.
- A server that Moss got shows "Remove". A server that Moss found on the computer stays where it is.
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
files first, then moves the file.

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
  Each file uploads with its progress. Moss refuses files over 50 MB and paths outside the repo. The new file flashes in the tree, and its node flies into Orbit with its links.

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
  repo, or one that it found in the code) and its secrets: Moss keeps each one in its vault, and the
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
  Scripts run in QuickJS, with a fresh context for each run: no network, no files, no secrets,
  64 MB and one second.
- **Scripts copied from other API tools.** The global `pm` gives their common words:
  `pm.environment`, `pm.variables` and `pm.collectionVariables` (`get`, `set`, `unset`, `has`, on
  the values of `pulse.values`), `pm.request`, `pm.response` (`code`, `status`, `json()`, `text()`,
  `responseTime`, `headers.get`, `to.have.status`), `pm.test` and `pm.expect`. Any other word, such
  as `pm.sendRequest` or `pm.require`, stops the script with a plain error that lists the words
  Pulse knows.
- **Places found in the code.** The Places page lists the web addresses of the API that Moss finds in
  the repo (configs, deploy files, .env files, the API description, the docs), each with its file
  and line. Accept writes one `<env>.values` file.
- **Assist.** A switch asks Claude about the request and its answer: checks, an explanation, a fix,
  a script or a name. Moss masks each secret first. Claude only proposes. When Claude Code is not
  signed in (or not on this Mac), the card says so and signs you in right there, in a small
  terminal; then your question goes on by itself.
- **Files of your Mac.** A body can be a file: a body of one line `< ./path` sends that file, and a
  part of a form is `name < ./path`. "Send a file…" and "Upload as a form…" in the Body card, and
  "+ Add a file…" in the sheet of a cURL, choose one in Finder. A pasted cURL keeps its files:
  `-d @file`, `--data-binary @file`, `--json @file`, `-F name=@file` and `-T file`. A file of the
  project goes as it is. A file outside the project goes only after a dialog of your Mac names it,
  and only for this project; the list of hosts shows those files too, each with End. A file
  is 100 MB at most, and a link is never followed.
- **Untracked.** The rail lists the requests that git does not track yet, under Untracked. Its "+"
  makes a new request to try, in an `untracked` folder that stays out of the sets. "Keep in git"
  moves a request out of that folder and stages it; Delete removes it.
- **Delete and close.** A request, a set and a collection each have Delete (the trash of the
  project, with Undo). ✕ closes the page of a request, and Esc does too when no card is open. ✕ at
  the top of the rail closes Pulse and goes back to your IDE.

### The plan of a set

Before a set runs, Pulse shows its plan and sends nothing.
The plan shows each request in order, with its method and its host (the address after the values).
For each secret that a request names, the plan shows where the secret goes: a header, the query, the path or the body.
"Send N requests" (↩) runs the set. Cancel (Esc) closes the plan.

- The place of a set stays the same from its start to its end. The switch of the places rests while the set runs.
- The set stops at the first "no" in a dialog of your Mac, and at the first failure of a request that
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
  `name < ./path` for a file. A body that is one line `< ./path` sends the whole file. A path is from
  the folder of the request; `~/…` and `/…` are files of your Mac outside the project.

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
- `{{secret:<name>}}` stays as it is in what the screens send. Enigma adds the value from its vault, only
  for a host that you allowed with that secret, and masks it in the answer. Moss never sees a secret
  value. A check cannot read a secret.

### Hosts and answers

- Enigma sends each request only to a host that you allowed for Moss in this repo.
  A consent is for one repo: a host that you allowed for one repo does not open another.
- The first send to a new host asks you in a dialog of your Mac. The dialog names the repo.
- The hosts of the repo show under each request page, in the sheet, in the room and in the popover of the repo chip.
  Each host has End. Moss asks first, and End stops the consent of this repo only.
- Enigma adds the values of secrets and masks them in the answers. The host gets the values.
- The answers stay on this computer, never in git. Moss keeps the last five answers of each request
  and place in the storage of the app. With them, it shows what changed since the last run (new, changed, gone).
- Moss never keeps a cookie that a host sets, and it forgets an answer after 30 days.
  Moss does not compare two answers larger than 512 KB (or 20,000 values) part by part.
  An image larger than 8 MB does not show.
- The history of a request (History in the status line) shows its versions in git.
  It also shows the lines that each version changed, and the change that is not in a commit yet.

## The assistant panels

Moss has a panel for three assistants that you install yourself: Claude (Claude Code), ChatGPT
(Codex) and Antigravity (the Antigravity CLI of Google). Moss bundles none of them. An assistant
that is not signed in says so first, and "Sign in" runs its sign-in in a small terminal in the
panel; a question that you asked meanwhile waits and goes when you are signed in.
⌃⌘A opens or closes the panel; it is a pane, so it docks like the others.

- Each assistant needs its own consent for each repo. The dialog says where the code goes.
- A session works in one of four modes, and each new session starts in Ask. The assistant never
  writes a file itself: Moss writes a change, or keeps it waiting, by the mode.
  - **Plan** reads the code and writes a plan. It changes nothing and runs nothing.
  - **Ask** shows each change as a card that you keep or skip. Each command asks you first.
  - **Keep** writes each change as it comes, and you undo any of them in Changes. Commands still
    ask. It needs "Allow changes" for the repo.
  - **Auto** writes changes too, and runs `git status`, `git diff`, `ls` and `grep` without asking,
    with checked arguments and only inside the repo. Each other command asks. It needs "Allow
    changes" and "Allow terminals". Each step goes to an audit log on your Mac,
    `~/Library/Application Support/dev.moss.ide/enigma/assist/auto.log`, which is not masked.
- Only a repo with the consent "shell" can have a command. "Allow this command for this chat" lets
  that exact command run again in the session without asking, until the consent "shell" ends: then
  it asks again. A command runs in your shell, as you.
- Antigravity reads only the repo and never a secret file: Enigma checks each of its tool calls. It
  does not start in a repo that has its own settings for the CLI (`.agents` and the like).
- **Sessions** keep each conversation. **Relay** plans, writes and reviews with up to three assistants;
  **Duet** asks two at once. **Proof runs** start the app and a browser to check a change.
- **Accounts** keeps a profile for each sign-in, and a budget for each session and each day.
  "By model today" shows the usage of each model.
- Skills and MCP servers stay off until you turn one on for a session, and each use asks first.
- Select code and ask: "Ask about the selection", "Explain", "Fix" and "Write a test". A failed
  test, a conflict, a Pulse error and a failed command each have "Ask" too. So does each step of
  Gusto's launch path, which comes along as context that you can take away.
- **Stop** ends a turn at once. Sessions are kept and grouped, and answers show as Markdown.
- **Fewer tokens.** Before a question goes out, Moss takes out what a model reads as noise: terminal
  colors, spaces at line ends, a line that repeats, the middle of a long log, a file attached twice.
  Nothing of its meaning goes. The turn shows the old cost struck through next to the new one, and
  the amount that you saved.
- "What was sent" under a turn shows the whole question. "What leaves your Mac" lists what each
  assistant sent.

### What Moss does not check

Moss starts each assistant program as you, with a clean environment and without the macOS sandbox
that extensions get. Moss checks what the program asks of it: a read, a change, a command. What the
program does by itself is outside those checks.

- **Its provider.** The program talks to Anthropic, OpenAI or Google over its own connection, with
  its own sign-in and its own files of credentials.
- **Codex reads with its own commands.** It works in its own read-only sandbox with no network, and
  it can read other files of your user, secret files such as `.env` too. Only a command that leaves
  its sandbox asks Moss. Its reads show as steps of the turn, not in "What leaves your Mac".
- **Not all of a question is masked.** Moss masks the values of your vault in your words, in the
  lines that you select and in the text files that you drop. The files that an assistant reads and
  the output of its commands go to the provider as they are, and so does a dropped image or other
  binary file. The name of the repo and its path on your Mac are in the instructions of each turn.
- **MCP servers that you turn on.** A server with a program runs it on your Mac, with your rights,
  so it needs the consent "shell". A server with an address sends its requests there.

### Your own assistants

The **+** after the assistants in the panel adds one of your own; Settings › Assistants › Your own
lists them, where you change or remove each one. Each gets its own bead, chat, sessions and consent
for each repo.

- **A program** that speaks the [Agent Client Protocol](https://agentclientprotocol.com): its name
  on the PATH or its full path, and its arguments. A dialog shows the command before Moss adds it,
  and again when you change it; a change of what runs also ends its consents. Moss starts it for
  each turn in the folder of the repo. What it asks of Moss goes through the same checks as Claude:
  reading a file (never a secret file, never outside the repo), a change (a card that you keep or
  skip), a command (it waits for you, and needs the consent "shell"). **What the program does by
  itself does not go through Moss: it runs as you, with your rights.** Add only a program that you
  trust. It signs in its own way.
- **A model** behind an address with the chat API of OpenAI: the address, the name of the model, and
  a key if it needs one. The address is `https://`, or `http://` on this Mac only (Ollama, LM
  Studio). Moss runs the turn itself, with tools that read, search and propose changes through the
  same checks. The key stays in the vault and goes to that address only.
- Relay and Duet use Moss's three assistants only.

### The security check

The security check of the panel looks at the packages of the repo with OSV.dev, at the updates of
the assistant tools, and at the assistant extensions of the room. A dialog shows what goes to
OSV.dev first: only the names and versions of the packages. The check never changes the repo; it
shows the command of each fix.

## The mark of Moss

The mark of Moss is a block of glass that holds the two leaves of Moss. It shows on the start
screen, while Moss opens, in the Moss menu, in the Dock, and as the icon of Moss.app.
