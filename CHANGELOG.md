# Changes

## 0.4.1

- **Moss Desktop starts again.** The 0.4.0 app left out a part that its kernel needs, so the
  kernel did not start. The build now loads the whole kernel before it packs the app, so a missing
  part stops the build and never reaches your Mac.
- **A fixed runtime.** Moss Desktop builds its kernel from one fixed release (runtime.lock.json),
  never from the newest code, so a change elsewhere cannot break Moss.
- **The opening screen.** The mark of Moss opens the app: the leaves unfurl, then sway while Moss
  starts, over the name and "Opening Moss". When the start fails, the mark rests and the reason
  shows under it. Reduce motion keeps the leaves still.
- **Moss speaks for itself.** The text of Moss names Moss and its kernel, in its own window and
  in each host.

## 0.4.0

Moss 0.4.0 needs Rumi 0.4.0 or later: the assistant panels use the group of calls "panels".

- **Panes.** Each pane (the side view, the tools, the panel and the assistant) docks at the left,
  the right or the foot. Drag its grip, use its ⋯ menu, or press ⌃⌥ and an arrow. Two panes at one
  place share it as tabs. You change the size of each place with a drag of its border.
- **Layouts.** Focus, Balanced and Wide, and layouts of your own: Save, Reset, the cards of the
  status bar, the palette and Settings. Each IDE keeps its places and sizes in each look.
- **Narrow windows.** A side folds and its chip shows it again. A pane with no room opens as a
  sheet. The status bars drop their low items whole, and the top bar of Gusto keeps Run and Debug.
- **Languages.** Language servers for more languages, a server for Java and for Kotlin, and a
  "Get it" for each server that Moss can install. Rumi checks the SHA-256 of each download.
- **Git sheet.** The Git sheet opens from the bottom bar: stage, commit, push, pull (merge or
  rebase, with your changes kept), branches, a merge preview, and three looks of the graph.
- **Files.** Blueprint and Orbit for each file, and file actions: new file, new folder, rename,
  duplicate, move and delete. Drop files from Finder into the tree.
- **Pulse.** Collections with versions and snapshots, paste a cURL, scripts in a sealed context,
  signatures, places found in the code, and the agent of Rumi in Pulse. Results wait in "Changes to write"
  until you save them.
- **Assistant panels.** The agent of Rumi, ChatGPT (Codex) and Antigravity, each with its own consent for each
  repo. Each change comes as a card that you keep or skip; each command asks first. Sessions,
  Relay, Duet, proof runs, profiles, budgets and the usage of each model.
- **Security check.** The packages of the repo (with OSV.dev), the updates of the assistant tools
  and the assistant extensions of the room, with the command of each fix.
- **The new mark.** A block of glass with the two leaves of Moss, in the app, in Rumi and as the
  icon of Moss Desktop.
- **Look and access.** A glint on the buttons, "Follow the system" follows the Mac, deeper pastel
  colours, and checks of Reduce motion, Reduce transparency and the keys in each new part.
- **Updates.** DOMPurify 3.4.17, Vite 8.3.5 and Electron 44.9.3, for the advisories of the
  security check.
