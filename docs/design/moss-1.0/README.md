# Moss 1.0: the approved designs

The boards the user approved, as their source files (Design Component pages).
Their published copies:
- Boards 38–43 (calm window, bottom bar, Gusto's launch path, local cloud, Moss sheets, motion):
  https://claude.ai/artifact/VJo5WyMqbyaCrGNUQo24uM
- Assistant board v4 (boards 32–37: modes, thinking per model, models, accounts, sign-in in Moss, the plan card):
  https://claude.ai/artifact/HALniWH4itzn1AwvjkD1mo

| File | Board |
|---|---|
| `Main.dc.html` | 38 · the calm window (interactive) |
| `BottomBar.dc.html` | 39 · the bottom bar, every feature |
| `GustoLaunch.dc.html` | 40 · Gusto, the launch path (interactive) |
| `LocalCloud.dc.html` | 41 · Gusto, local cloud (interactive) |
| `Sheets.dc.html` | 42 · Moss sheets in place of the Rumi screens |
| `Motion.dc.html` | 43 · motion from libraries.dev, used everywhere (the user's choice) |
| `assistant-v4/Assistant4.dc.html` with its CSS | 32–37 · the assistant board v4 |

The boards fix the structure, the words and the behaviour. In the app, the colors and shapes come from Moss's own themes and looks (`src/moss/themes.ts`, `src/moss/looks.ts`, the `--moss-*` properties).
