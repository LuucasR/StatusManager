---
name: statusmanager
description: Act on the user's StatusManager app (the studio's task board and team dashboard) on their behalf - list, create, move, group, pin, edit or delete tasks, tick checklist items, comment, and change their status on the dashboard. Use when the user invokes /statusmanager or asks to do something in StatusManager.
---

# StatusManager

You act on StatusManager **as the user**, through its HTTP API with their own access. Their role decides what they may do; the server enforces it. Everything goes through the helper next to this file:

```
node "$HOME/.claude/skills/statusmanager/sm.mjs" <command>
```

(If this skill was installed somewhere else, use the `sm.mjs` that sits next to this `SKILL.md`.)

## First: check the access

Run `node "$HOME/.claude/skills/statusmanager/sm.mjs" whoami`.

- **Exit code 2 / `NOT_LOGGED_IN` or `SESSION_EXPIRED`:** tell the user, in their language, to open the StatusManager app, press the **Connect Claude Code** button (terminal icon in the top bar), press **Copy access for Claude**, and then run, themselves, at the Claude Code prompt:
  `! node "$HOME/.claude/skills/statusmanager/sm.mjs" login`
  Then stop and wait. Never ask them to paste the access line into the chat, and never read the clipboard or `~/.statusmanager/config.json` yourself.
- Otherwise note their name and role, and go on.

## Rules

1. **Answer in the user's language.** Be brief.
2. **Look before you act.** Never guess an id. Use `board` or `api GET` to find tasks, people and projects. If a name matches several, ask which.
3. **Confirm every change.** Reading is free. Before ANY write (POST, PATCH, PUT, DELETE), show the exact list of changes - task id, title, what changes from what to what - and wait for an explicit yes. A yes covers that list only.
4. **One call per task.** Do not batch around the API: every call records history and sends the signed notifications the team relies on.
5. **Respect refusals.** HTTP 403 means their role cannot do it: say so; do not try another endpoint to get around it. HTTP 409 / 400: read the `code` and message and explain.
6. **Never** read, reset or reveal passwords, touch accounts, or print the access token. Passwords are hashed and cannot be recovered; a lost password goes through the app's own reset request.
7. After writing, report what changed and anything that failed.

## Commands

- `whoami` - the signed-in user and when the access expires.
- `board [projectId]` - one line per task: `#id [STATE] title | project | group | dates | checklist | people id:name`.
- `api METHOD /path [JSON]` - any API call. For a body with quotes or accents, pass `-` and send the JSON on stdin:
  ```
  node "$HOME/.claude/skills/statusmanager/sm.mjs" api PATCH /tasks/47 - <<'EOF'
  {"groupName": "Day two"}
  EOF
  ```
- `add-items TASK_ID [JSON | -]` - **the way to add checklist items** to an existing task (`POST /tasks/:id/checklist`). It only appends; the items already there are untouched.
  ```
  node "$HOME/.claude/skills/statusmanager/sm.mjs" add-items 47 - <<'EOF'
  [{"text": "Fix the door collision", "assigneeIds": [8]}, {"text": "Review lighting"}]
  EOF
  ```

## API reference

States: `PENDING`, `IN_PROGRESS`, `DONE`. Dashboard statuses: `AVAILABLE`, `WORKING`, `BREAK`, `LUNCH`, `MEETING`, `OFFLINE`. Colours: `RED ORANGE YELLOW GREEN BLUE PURPLE`. Roles: `EMPLOYEE`, `TASK_MANAGER`, `SUPERVISOR`, `ADMIN` ("board managers" = the last three).

### Read
| Call | What |
|---|---|
| `GET /activities/me` | The user, their status and current task. |
| `GET /activities/team` | Active people with id, name, role, current status (the dashboard). |
| `GET /projects` | Projects (id, name). |
| `GET /tasks?projectId=N` | Tasks of a project (omit for all). |
| `GET /tasks/:id` | One task in full: checklist item ids, comments, history. |
| `GET /notifications` | The user's notifications. |

### Tasks
| Call | Body | Who |
|---|---|---|
| `PATCH /tasks/:id/state` | `{"state": "DONE"}` | Participants and board managers |
| `PATCH /tasks/:id` | any of `title`, `description`, `groupName` (string, or `null` to remove), `startsAt`, `endsAt` (ISO dates), `participantIds` (replaces the list), `checklist` (see below) | Board managers |
| `POST /tasks` | `projectId`, `title` (≥3), `description`, `startsAt`, `endsAt`, `participantIds` (≥1), optional `groupName`, `checklist: [{"text": "...", "assigneeIds": []}]` | Anyone; a non-admin's task waits for approval |
| `DELETE /tasks/:id` | - | Board managers |
| `POST /tasks/:id/checklist` | `{"items": [{"text": "...", "assigneeIds": [8]}]}`: appends items (an assignee must be a participant); optional `priority`, `label`, `description` | Board managers |
| `PATCH /tasks/:id/pin` | `{"pinned": true}` | Participants and board managers |
| `PATCH /tasks/:id/color` | `{"color": "RED"}` or `{"color": null}` | Admins |
| `PATCH /tasks/:id/checklist/:itemId` | `{"done": true}` | Participants and board managers |
| `POST /tasks/:id/comments` | `{"body": "..."}` | Participants (the server decides) |
| `POST /tasks/:id/approve`, `POST /tasks/:id/reject` (`{"reason": "..."}`), `POST /tasks/:id/activate` | - | Admins |

**Checklist edits.** `checklist` in `PATCH /tasks/:id` is the WHOLE list, in order: `[{"id": 12, "text": "...", "assigneeIds": [8]}, {"text": "new item"}]`. An item with its `id` keeps its tick; one without `id` is new; **an existing item left out is deleted**. To add items use `add-items` (or `POST /tasks/:id/checklist`), never this. To rename, reassign, reorder or delete, first `GET /tasks/:id`, send back every item you keep with its `id`, and show the user which items would be deleted before you send it. To tick one item use `PATCH /tasks/:id/checklist/:itemId`.

Groups: tasks sharing a `groupName` ("Day two") are drawn together on the board. Compare names without case; reuse the spelling already in use.

### Dashboard
| Call | Body | Who |
|---|---|---|
| `POST /activities/status` | `{"status": "BREAK"}`; `OFFLINE` needs `"detail"` (≥3 chars); `WORKING` may add `"taskId"` and up to 3 `"checklistItemIds"` | The user, for themselves |
| `POST /admin/employees/:id/status` | same body | Admins, for someone else |
