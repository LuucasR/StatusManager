import { randomBytes } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { env } from "../env";
import prisma from "../prisma/client";

/**
 * The assistant's tools. Every one of them goes through the app's own HTTP API
 * with the caller's own token, never through Prisma: that way the assistant can
 * do exactly what the person could do by hand - same role checks, same
 * validation, and the same history lines and signed notifications.
 *
 * READ tools run as soon as the model asks for them. WRITE tools never run on
 * the model's say-so: the route stops, shows them to the person, and only runs
 * them after a click on Confirm (assistant.routes.ts).
 */

/** Lets the assistant's loopback calls skip the per-IP rate limit (app.ts). */
export const INTERNAL_CALL_SECRET = randomBytes(24).toString("hex");

const TASK_STATES = ["PENDING", "IN_PROGRESS", "DONE"] as const;
const TASK_COLORS = ["RED", "ORANGE", "YELLOW", "GREEN", "BLUE", "PURPLE"] as const;
const STATUSES = ["AVAILABLE", "WORKING", "BREAK", "LUNCH", "MEETING", "OFFLINE"] as const;

const id = z.number().int().positive();
/** Every write explains itself in the person's language; the panel shows it. */
const summary = z
  .string()
  .min(3)
  .max(200)
  .describe("One short sentence, in the user's language, saying what this change does. Shown to the user before they confirm.");
const isoDate = z.string().describe("ISO 8601 date-time, e.g. 2026-12-10T09:00:00-03:00");

type Call = (method: string, path: string, body?: unknown) => Promise<unknown>;

type ToolDef = {
  description: string;
  schema: z.ZodObject;
  write: boolean;
  run: (input: never, call: Call) => Promise<unknown>;
};

/** Board-sized summary of a task: the full DTO would spend tokens on nothing. */
function compactTask(task: Record<string, unknown>) {
  const people = (task.participants as { id: number; name: string }[] | undefined) ?? [];
  const checklist = (task.checklist as { done: boolean }[] | undefined) ?? [];
  return {
    id: task.id,
    projectId: task.projectId,
    title: task.title,
    state: task.state,
    group: task.groupName ?? null,
    startsAt: task.startsAt,
    endsAt: task.endsAt,
    pinned: task.pinned,
    color: task.color,
    approval: task.approval,
    participants: people.map((person) => `${person.id}:${person.name}`),
    checklist: checklist.length ? `${checklist.filter((item) => item.done).length}/${checklist.length}` : null,
  };
}

const def = <S extends z.ZodObject>(
  tool: Omit<ToolDef, "schema" | "run"> & { schema: S; run: (input: z.infer<S>, call: Call) => Promise<unknown> }
) => tool as unknown as ToolDef;

export const TOOLS: Record<string, ToolDef> = {
  // --- Read -------------------------------------------------------------
  whoami: def({
    description: "The signed-in user: id, number, name, role, current status.",
    schema: z.object({}),
    write: false,
    run: (_input, call) => call("GET", "/activities/me"),
  }),
  list_projects: def({
    description: "Every project (id and name).",
    schema: z.object({}),
    write: false,
    run: (_input, call) => call("GET", "/projects"),
  }),
  list_tasks: def({
    description:
      "Tasks on the board of a project (or of every project), compact: id, title, state, group, dates, participants as 'id:name', checklist progress. Drafts and tasks awaiting approval are included with their `approval` value.",
    schema: z.object({ projectId: id.optional() }),
    write: false,
    run: async ({ projectId }, call) => {
      const tasks = (await call("GET", projectId ? `/tasks?projectId=${projectId}` : "/tasks")) as Record<string, unknown>[];
      return tasks.map(compactTask);
    },
  }),
  get_task: def({
    description: "One task in full: description, checklist items with their ids, participants, comments.",
    schema: z.object({ taskId: id }),
    write: false,
    run: async ({ taskId }, call) => {
      const task = (await call("GET", `/tasks/${taskId}`)) as Record<string, unknown>;
      // The history is long and the assistant rarely needs it.
      const { history: _history, ...rest } = task;
      return rest;
    },
  }),
  list_team: def({
    description: "Active team members with their id, number, name, role and current status (the dashboard).",
    schema: z.object({}),
    write: false,
    run: (_input, call) => call("GET", "/activities/team"),
  }),

  // --- Write (always confirmed by the user first) ------------------------
  move_task: def({
    description: "Move a task to another state (column).",
    schema: z.object({ summary, taskId: id, state: z.enum(TASK_STATES) }),
    write: true,
    run: ({ taskId, state }, call) => call("PATCH", `/tasks/${taskId}/state`, { state }),
  }),
  update_task: def({
    description:
      "Edit a task's fields. Send only the fields that change. groupName null removes the task from its group. participantIds replaces the whole list. Board managers only.",
    schema: z.object({
      summary,
      taskId: id,
      title: z.string().min(3).max(120).optional(),
      description: z.string().min(1).max(2000).optional(),
      groupName: z.string().max(60).nullable().optional(),
      startsAt: isoDate.optional(),
      endsAt: isoDate.optional(),
      participantIds: z.array(id).min(1).max(50).optional(),
    }),
    write: true,
    run: ({ summary: _s, taskId, ...fields }, call) => call("PATCH", `/tasks/${taskId}`, fields),
  }),
  create_task: def({
    description:
      "Create a task. A non-admin's task waits for an admin's approval. checklist is a list of item texts, in order.",
    schema: z.object({
      summary,
      projectId: id,
      title: z.string().min(3).max(120),
      description: z.string().min(1).max(2000),
      startsAt: isoDate,
      endsAt: isoDate,
      participantIds: z.array(id).min(1).max(50),
      groupName: z.string().max(60).nullable().optional(),
      checklist: z.array(z.string().min(1).max(200)).max(100).optional(),
    }),
    write: true,
    run: ({ summary: _s, checklist, ...fields }, call) =>
      call("POST", "/tasks", {
        ...fields,
        checklist: (checklist ?? []).map((text) => ({ text, assigneeIds: [] })),
      }),
  }),
  delete_task: def({
    description: "Delete a task for good. Board managers only.",
    schema: z.object({ summary, taskId: id }),
    write: true,
    run: ({ taskId }, call) => call("DELETE", `/tasks/${taskId}`),
  }),
  pin_task: def({
    description: "Pin (never archived, top of its column) or unpin a task.",
    schema: z.object({ summary, taskId: id, pinned: z.boolean() }),
    write: true,
    run: ({ taskId, pinned }, call) => call("PATCH", `/tasks/${taskId}/pin`, { pinned }),
  }),
  set_task_color: def({
    description: "Put a colour flag on a task, or remove it with null. Admins only.",
    schema: z.object({ summary, taskId: id, color: z.enum(TASK_COLORS).nullable() }),
    write: true,
    run: ({ taskId, color }, call) => call("PATCH", `/tasks/${taskId}/color`, { color }),
  }),
  check_item: def({
    description: "Tick or untick one checklist item (ids from get_task).",
    schema: z.object({ summary, taskId: id, itemId: id, done: z.boolean() }),
    write: true,
    run: ({ taskId, itemId, done }, call) => call("PATCH", `/tasks/${taskId}/checklist/${itemId}`, { done }),
  }),
  comment_task: def({
    description: "Post a message in a task's thread, as the user.",
    schema: z.object({ summary, taskId: id, body: z.string().min(1).max(1000) }),
    write: true,
    run: ({ taskId, body }, call) => call("POST", `/tasks/${taskId}/comments`, { body }),
  }),
  set_my_status: def({
    description:
      "Change the user's own status on the dashboard. OFFLINE needs a detail of at least 3 characters. taskId (and up to 3 checklistItemIds of that task) only with WORKING.",
    schema: z.object({
      summary,
      status: z.enum(STATUSES),
      detail: z.string().max(500).optional(),
      taskId: id.nullable().optional(),
      checklistItemIds: z.array(id).max(3).optional(),
    }),
    write: true,
    run: ({ summary: _s, ...body }, call) => call("POST", "/activities/status", body),
  }),
  set_employee_status: def({
    description: "Change someone else's status on the dashboard. Admins only.",
    schema: z.object({
      summary,
      employeeId: id,
      status: z.enum(STATUSES),
      detail: z.string().max(500).optional(),
    }),
    write: true,
    run: ({ summary: _s, employeeId, ...body }, call) => call("POST", `/admin/employees/${employeeId}/status`, body),
  }),
};

/** The tool list sent to the API. Built once: a stable list keeps the prompt cache warm. */
export const TOOL_PARAMS: Anthropic.Beta.BetaTool[] = Object.entries(TOOLS).map(([name, tool]) => {
  const { $schema: _schema, ...schema } = z.toJSONSchema(tool.schema) as Record<string, unknown>;
  return {
    name,
    description: tool.write ? `${tool.description} The app asks the user to confirm before it runs.` : tool.description,
    input_schema: schema as Anthropic.Beta.BetaTool.InputSchema,
  };
});

export const isWriteTool = (name: string) => TOOLS[name]?.write === true;

/** A failure the model should read and recover from, rather than a crash. */
export class ToolError extends Error {}

/**
 * Calls this same server over loopback with the user's token, so every route
 * guard, validation and side effect applies exactly as from the web app.
 */
export function makeCaller(authorization: string): Call {
  return async (method, path, body) => {
    const response = await fetch(`http://127.0.0.1:${env.PORT}${path}`, {
      method,
      headers: {
        Authorization: authorization,
        "x-internal-call": INTERNAL_CALL_SECRET,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    const data = text ? JSON.parse(text) : null;
    if (!response.ok) {
      throw new ToolError(`${response.status} ${data?.code ?? ""}: ${data?.message ?? "request failed"}`);
    }
    return data;
  };
}

/** Runs one tool. Validation failures and API refusals come back as an error result. */
export async function runTool(name: string, input: unknown, call: Call) {
  const tool = TOOLS[name];
  if (!tool) return { ok: false as const, content: `Unknown tool ${name}` };
  const parsed = tool.schema.safeParse(input);
  if (!parsed.success) {
    return { ok: false as const, content: `Invalid input: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}` };
  }
  try {
    const result = await tool.run(parsed.data as never, call);
    return { ok: true as const, content: JSON.stringify(result ?? { ok: true }) };
  } catch (error) {
    if (error instanceof ToolError) return { ok: false as const, content: error.message };
    throw error;
  }
}

/**
 * What the confirm card shows for one pending write: the model's sentence plus
 * the facts it rests on, the task's real title read from the database, so a
 * wrong id cannot hide behind a well-written summary.
 */
export async function describeAction(name: string, input: Record<string, unknown>) {
  const { summary: text, ...rest } = input;
  const taskId = typeof rest.taskId === "number" ? rest.taskId : null;
  const task = taskId
    ? await prisma.task.findUnique({ where: { id: taskId }, select: { title: true } })
    : null;
  const employeeId = typeof rest.employeeId === "number" ? rest.employeeId : null;
  const employee = employeeId
    ? await prisma.employee.findUnique({ where: { id: employeeId }, select: { name: true } })
    : null;
  const facts = Object.entries(rest)
    .filter(([key]) => key !== "taskId" && key !== "employeeId")
    .map(([key, value]) => `${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
  return {
    tool: name,
    summary: typeof text === "string" ? text : name,
    target: taskId
      ? `#${taskId} ${task?.title ?? "(?)"}`
      : employeeId
        ? `${employee?.name ?? "(?)"} (#${employeeId})`
        : null,
    details: facts.join(" · "),
  };
}
