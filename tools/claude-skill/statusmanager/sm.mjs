#!/usr/bin/env node
// StatusManager command line for the /statusmanager Claude Code skill.
// No dependencies: Node 18+ (global fetch).
//
//   node sm.mjs login            read "STATUSMANAGER <server> <token>" from the clipboard and save it
//   node sm.mjs logout           forget the saved access
//   node sm.mjs whoami           who the saved access belongs to
//   node sm.mjs board [project]  compact list of tasks (all projects, or one by id)
//   node sm.mjs add-items TASK [JSON | -]
//                                append checklist items to a task, keeping the ones it has
//   node sm.mjs api METHOD PATH [JSON | -]
//                                call the API as the user; "-" reads the JSON body from stdin
//
// The access is stored in ~/.statusmanager/config.json, readable only by the
// user where the OS allows it. It is never printed.

import { execSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";

const DIR = join(homedir(), ".statusmanager");
const FILE = join(DIR, "config.json");

function fail(message, code = 1) {
  console.error(message);
  process.exit(code);
}

function readClipboard() {
  const commands =
    platform() === "win32"
      ? ["powershell -NoProfile -Command Get-Clipboard"]
      : platform() === "darwin"
        ? ["pbpaste"]
        : ["wl-paste --no-newline", "xclip -selection clipboard -o", "xsel --clipboard --output"];
  for (const command of commands) {
    try {
      return execSync(command, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      // Try the next one.
    }
  }
  return "";
}

function loadConfig() {
  if (!existsSync(FILE)) {
    fail(
      "NOT_LOGGED_IN: no saved access. In the StatusManager app open the Claude Code button (top bar), press \"Copy access for Claude\", then run: ! node \"$HOME/.claude/skills/statusmanager/sm.mjs\" login",
      2
    );
  }
  return JSON.parse(readFileSync(FILE, "utf8"));
}

/** Seconds-since-epoch `exp` of a JWT, read without verifying it. */
function tokenExpiry(token) {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
    return payload.exp ? new Date(payload.exp * 1000) : null;
  } catch {
    return null;
  }
}

async function request(method, path, body) {
  const { server, token } = loadConfig();
  const response = await fetch(`${server.replace(/\/$/, "")}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (response.status === 401) {
    fail("SESSION_EXPIRED: the saved access expired or was cancelled. Copy a new one from the app and run login again.", 2);
  }
  if (!response.ok) {
    fail(`HTTP ${response.status} ${data?.code ?? ""}: ${data?.message ?? text}`, 3);
  }
  return data;
}

function readStdin() {
  return readFileSync(0, "utf8");
}

/** The JSON body: inline, "-" for stdin, or none. */
function readBody(raw) {
  const text = raw === "-" ? readStdin() : raw;
  if (!text?.trim()) return undefined;
  try {
    return JSON.parse(text);
  } catch (error) {
    fail(`INVALID_JSON: ${error.message}`);
  }
}

/**
 * Git Bash on Windows rewrites an argument that looks like a POSIX path before
 * node sees it: "/tasks/47" arrives as "C:/Program Files/Git/tasks/47", and the
 * server answers 404 for a route that exists. Undo that rewrite.
 */
function apiPath(path) {
  if (!path) return path;
  const mangled = /^[A-Za-z]:[\\/](?:.*?[\\/])?Git[\\/](?:usr[\\/])?(.*)$/i.exec(path);
  return mangled ? `/${mangled[1].replace(/\\/g, "/")}` : path;
}

const [command, ...args] = process.argv.slice(2);

switch (command) {
  case "login": {
    const line = readClipboard().trim();
    const match = /^STATUSMANAGER\s+(\S+)\s+(\S+)$/.exec(line);
    if (!match) {
      fail("The clipboard does not hold a StatusManager access. In the app press \"Copy access for Claude\" first, then run login again.");
    }
    const [, server, token] = match;
    mkdirSync(DIR, { recursive: true });
    writeFileSync(FILE, JSON.stringify({ server, token }, null, 2));
    try {
      chmodSync(FILE, 0o600);
    } catch {
      // Windows: the file sits in the user's own profile.
    }
    const me = await request("GET", "/activities/me");
    const expires = tokenExpiry(token);
    console.log(
      `Saved. Signed in as ${me.name} (#${me.employeeNumber}, ${me.role}) on ${server}` +
        (expires ? `, valid until ${expires.toISOString().slice(0, 10)}.` : ".")
    );
    console.log("You can clear the clipboard now.");
    break;
  }
  case "logout": {
    rmSync(FILE, { force: true });
    console.log("Access removed from this computer.");
    break;
  }
  case "whoami": {
    const me = await request("GET", "/activities/me");
    const expires = tokenExpiry(loadConfig().token);
    console.log(JSON.stringify({ ...me, accessExpires: expires?.toISOString() ?? null }, null, 2));
    break;
  }
  case "board": {
    const projectId = args[0];
    const [projects, tasks] = await Promise.all([
      request("GET", "/projects"),
      request("GET", projectId ? `/tasks?projectId=${projectId}` : "/tasks"),
    ]);
    const names = new Map(projects.map((project) => [project.id, project.name]));
    for (const task of tasks) {
      const done = task.checklist?.filter((item) => item.done).length ?? 0;
      const total = task.checklist?.length ?? 0;
      console.log(
        [
          `#${task.id}`,
          `[${task.state}]`,
          task.approval && task.approval !== "APPROVED" ? `(${task.approval})` : "",
          task.title,
          `| project: ${names.get(task.projectId) ?? task.projectId}`,
          `| group: ${task.groupName ?? "-"}`,
          `| ${String(task.startsAt).slice(0, 10)} → ${String(task.endsAt).slice(0, 10)}`,
          total ? `| checklist ${done}/${total}` : "",
          task.pinned ? "| pinned" : "",
          `| people: ${task.participants.map((p) => `${p.id}:${p.name}`).join(", ") || "-"}`,
        ]
          .filter(Boolean)
          .join(" ")
      );
    }
    break;
  }
  case "add-items": {
    // POST /tasks/:id/checklist appends: the items the task already has are not
    // part of the request, so nothing can be deleted or unticked by mistake.
    const taskId = Number(args[0]);
    const items = readBody(args[1]);
    if (!Number.isInteger(taskId) || taskId <= 0 || !Array.isArray(items) || items.length === 0) {
      fail(`Usage: sm.mjs add-items TASK_ID '[{"text": "...", "assigneeIds": [8]}]'  (or "-" and the JSON on stdin; plain strings work too)`);
    }
    const fresh = items.map((item) => (typeof item === "string" ? { text: item } : item));
    const before = await request("GET", `/tasks/${taskId}`);
    const known = new Set(before.checklist.map((item) => item.id));
    const saved = await request("POST", `/tasks/${taskId}/checklist`, { items: fresh });
    const added = saved.checklist.filter((item) => !known.has(item.id));
    console.log(
      `#${taskId} ${saved.title}: added ${added.length} item(s), checklist now ${saved.checklist.length}.\n` +
        added.map((item) => `  [${item.id}] ${item.text}`).join("\n")
    );
    break;
  }
  case "api": {
    const [method, rawPath, raw] = args;
    const path = apiPath(rawPath);
    if (!method || !path?.startsWith("/")) fail("Usage: sm.mjs api METHOD /path [JSON | -]");
    const data = await request(method.toUpperCase(), path, readBody(raw));
    console.log(JSON.stringify(data, null, 2));
    break;
  }
  default:
    fail("Commands: login | logout | whoami | board [projectId] | add-items TASK_ID [JSON | -] | api METHOD /path [JSON | -]");
}
