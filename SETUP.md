# Set-up

Most mods work as soon as they are installed. Two need something of your own, which this repository does not include.

## reflect-mod: your notes folder (optional)

`reflect-mod` can file a rule into a notes folder, such as an Obsidian vault inbox. No folder path is built in. Until you set one, the **Save to Obsidian vault** button does not show; the other buttons work as usual.

| Setting | What to put | Example |
|---|---|---|
| `vaultInbox` | Full path of a folder that already exists | `C:/Users/you/Documents/My Vault/raw` |
| `vaultCommand` | Optional command placed in the message box after a note is saved | `/my-filing-command` |

Claude Code asks for both when you install the mod. To set or change them later, in a session:

```
/plugin configure reflect-mod@eliot-mods
```

Restart Claude Code afterwards. Your values are stored in your own settings (`pluginConfigs` in `~/.claude/settings.json`), never in the mod's files.

## ultimate-prompt-mod: your prompt skill (required)

This mod rewrites a long prompt by following a skill of yours named `ultimate-prompt`, which is not included. Put your own instructions for rewriting prompts in:

```
~/.claude/skills/ultimate-prompt/SKILL.md
```

Without that file the mod rewrites nothing and sends nothing on your behalf.
