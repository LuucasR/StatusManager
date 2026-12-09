# /statusmanager skill for Claude Code

Lets anybody on the team ask Claude Code to act on StatusManager for them:
move or group tasks, tick checklist items, change their status, and so on.
It acts with the person's own account, so it can do only what their role
allows, and every change is signed and recorded as if made in the app.

## Install (once per computer)

The easy way: the app's **Downloads** tab has a "Download skill" button and the
same steps. By hand, copy the `statusmanager` folder into your Claude Code skills folder:

- Windows (PowerShell):
  `Copy-Item -Recurse statusmanager "$HOME\.claude\skills\statusmanager"`
- macOS / Linux:
  `mkdir -p ~/.claude/skills && cp -r statusmanager ~/.claude/skills/`

Needs Node.js 18 or newer.

## Connect your account (every 30 days)

1. In the StatusManager app, press the terminal icon in the top bar
   (**Connect Claude Code**) and then **Copy access for Claude**.
2. In Claude Code, run: `! node "$HOME/.claude/skills/statusmanager/sm.mjs" login`

The access is saved in `~/.statusmanager/config.json` on your computer only.
Do not share it. Changing your password cancels it; `sm.mjs logout` deletes it.

## Use

In Claude Code: `/statusmanager move every task of the Day two group to In progress`.
Claude shows the exact changes and waits for your yes before touching anything.
