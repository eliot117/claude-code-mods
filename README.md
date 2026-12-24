# claude-code-mods

The Claude Code mods I use, in one marketplace (`eliot-mods`). Some are mine, many are other people's work that I installed or changed; see **Author** and **Licence** below.

## Install

Add the marketplace, then install the mods you want:

```
/plugin marketplace add eliot117/claude-code-mods
/plugin install helper-desk@eliot-mods
```

Replace `helper-desk` with any name from the table. Run `/reload-plugins` or start a new chat afterwards.

Some mods need a setting of your own: see [SETUP.md](SETUP.md).

`pilot-mode` and `live-inventory` are git submodules of their own repositories. Claude Code fetches them for you; if you clone by hand, use:

```
git clone --recurse-submodules https://github.com/eliot117/claude-code-mods.git
```

## Mods

Listed from most useful and token-saving to least. This is my own judgement, not a measurement.

| Mod | What it does | Author | Licence |
|---|---|---|---|
| [pilot-mode](https://github.com/eliot117/pilot-mode) | Sets effort and picks subagent models | Alex Ivy, changed by eliot117 | MIT |
| [live-inventory](https://github.com/eliot117/live-inventory) | Side pane of what the chat used and is doing | eliot117, based on Ben AI's Chat Inventory | MIT |
| [helper-desk](plugins/helper-desk) | Task progress bar and subagent cards | Ben AI, changed | None published |
| [input-router](plugins/input-router) | Big files and connector results are read by Haiku first | Ben AI, changed | None published |
| [cache-clock](plugins/cache-clock) | Countdown until the prompt cache goes cold, with Keep warm | Ben AI, changed | None published |
| [ultimate-prompt-mod](plugins/ultimate-prompt-mod) | Offers to improve long or spoken-style prompts | eliot117 | None yet |
| [browser-boost](plugins/browser-boost) | Faster, cheaper browser use | [Rukono](https://github.com/Rukono/browser-boost), changed | [MIT](plugins/browser-boost/LICENSE) |
| [compact-mod](plugins/compact-mod) | Offers `/compact` above the prompt when context fills up | eliot117 | None yet |
| [reflect-mod](plugins/reflect-mod) | Saves your corrections to CLAUDE.md | [Bayram Annakov](https://github.com/bayramannakov/claude-reflect), changed | [MIT](plugins/reflect-mod/LICENSE) |
| [handoff](plugins/handoff) | Moves a very long chat's work to a fresh one (`/handoff-mod`) | Ben AI, changed | None published |
| [loop-mod](plugins/loop-mod) | Side pane that draws a running `/loop` | eliot117 | None yet |
| [replay-theater](plugins/replay-theater) | Step through the last turn's file edits | Anthropic, via Ben AI's copy | [Apache 2.0](plugins/replay-theater/LICENSE) |
| [mods](plugins/mods) | `/mods` switchboard to turn each mod on or off | Ben AI, changed | None published |

## Things to know

- These mods reflect my own habits. Read one before you install it.
- No personal paths or keys are included. `reflect-mod` and `ultimate-prompt-mod` need your own values, described in [SETUP.md](SETUP.md).

## Tests

```
claude plugin test plugins/<mod>
```

On Claude Code 2.1.352 on Windows, every mod that has tests passes except `pilot-mode` (599 pass, 7 fail, with tests running past the 5 second limit). `replay-theater` has no tests.
