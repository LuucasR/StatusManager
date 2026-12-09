import Anthropic from "@anthropic-ai/sdk";
import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { requireAuth } from "../auth/auth.middleware";
import { env } from "../env";
import { logger } from "../logger";
import prisma from "../prisma/client";
import { TOOL_PARAMS, describeAction, isWriteTool, makeCaller, runTool } from "./assistant.tools";

/**
 * The in-app assistant: a chat panel that reads the board and the dashboard
 * and, after the person confirms, changes them - as that person.
 *
 * The conversation lives in the client and comes back whole on every request,
 * so the server keeps no state and any instance can answer. That is safe
 * because nothing in it grants anything: every tool runs over the app's own API
 * with the caller's own token (assistant.tools.ts), so a doctored history can
 * do no more than the person could do by hand.
 *
 * Writes are never run on the model's say-so. When the model asks for one the
 * loop stops and hands the pending calls to the panel; the next request carries
 * the person's decision, and only "confirm" runs them.
 */

export const ASSISTANT_MODELS = [
  { id: "claude-haiku-5-5", label: "Claude Haiku 5.5" },
  { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
  { id: "claude-opus-5-5", label: "Claude Opus 5.5" },
] as const;
/**
 * Haiku by default: most requests are direct ("set me on lunch", "move #47 to
 * Done") and it costs a small fraction of Opus. Anybody can pick a bigger model
 * in the panel for a complex request; the choice is remembered per device.
 */
const DEFAULT_MODEL = "claude-haiku-5-5";
const MODEL_IDS = ASSISTANT_MODELS.map((model) => model.id) as [string, ...string[]];
/** Server-side refusal fallback exists for these; Haiku 5.5 has none. */
const WITH_FALLBACK = new Set(["claude-opus-5-5", "claude-sonnet-5-5"]);

/** Model calls per request: enough for read, read, propose; a loop is a bug. */
const MAX_STEPS = 10;

const router = Router();
router.use(requireAuth);

const client = env.ANTHROPIC_API_KEY ? new Anthropic({ apiKey: env.ANTHROPIC_API_KEY }) : null;

router.get("/config", (_req, res) => {
  res.json({ enabled: Boolean(client), models: ASSISTANT_MODELS, defaultModel: DEFAULT_MODEL });
});

// Per person, not per IP: everybody behind one office router would share it.
// It is the spending cap as much as an abuse guard - every request is billed.
router.use(
  rateLimit({
    windowMs: 10 * 60 * 1000,
    max: 40,
    keyGenerator: (req) => `assistant:${req.auth!.employeeId}`,
    standardHeaders: true,
    message: { code: "ASSISTANT_RATE_LIMITED", message: "Too many assistant requests. Wait a few minutes." },
  })
);

const chatSchema = z.object({
  model: z.enum(MODEL_IDS),
  // Opaque to the server: the API validates the shape. Capped so one chat
  // cannot grow without bound; the panel offers a new chat before this.
  messages: z.array(z.object({ role: z.enum(["user", "assistant"]), content: z.any() })).min(1).max(120),
  /** Answer to the pending writes at the end of `messages`. */
  decision: z.enum(["confirm", "cancel"]).optional(),
});

const SYSTEM_PROMPT = `You are the assistant built into StatusManager, a studio's internal app. It has a task board per project (tasks with a state PENDING / IN_PROGRESS / DONE, an optional group, participants, a checklist, pins and colour flags) and a team dashboard where everybody sets their status (AVAILABLE, WORKING, BREAK, LUNCH, MEETING, OFFLINE).

You act as the signed-in user, through tools that call the app's API with their session. Their role limits what they can do; a tool error like 403 means their role cannot do it - say so plainly, do not look for a way around it.

How to work:
- Answer in the language the user writes in. Keep replies short.
- Look things up before acting: never guess an id; read list_tasks / get_task / list_team first. If a name matches several tasks or people, ask which one.
- When the user asks for changes, call the write tools directly. Do not ask "shall I?" in text: the app shows every write to the user with a Confirm button and runs nothing until they press it. Put every write of one request in the same turn, so they confirm once.
- If the user cancels, accept it and do not retry the same change unless they ask again.
- After writes run, report briefly what changed and anything that failed.
- Dates: the user's timezone is America/Argentina/Buenos_Aires unless they say otherwise.
- You cannot read, reset or reveal passwords, and you do not manage accounts.`;

type Msg = Anthropic.Beta.BetaMessageParam;
type Block = Anthropic.Beta.BetaContentBlock;

router.post("/chat", async (req, res) => {
  if (!client) {
    return res.status(503).json({ code: "ASSISTANT_DISABLED", message: "The assistant is not configured on this server" });
  }
  const parsed = chatSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ code: "INVALID_ASSISTANT_REQUEST", message: parsed.error.issues[0]?.message });
  }

  const { model, decision } = parsed.data;
  const messages = parsed.data.messages as Msg[];
  const call = makeCaller(req.headers.authorization!);
  // What happened in this request, for the panel to show.
  const executed: { summary: string; target: string | null; ok: boolean; error?: string }[] = [];
  const texts: string[] = [];

  const me = await prisma.employee.findUnique({
    where: { id: req.auth!.employeeId },
    select: { id: true, employeeNumber: true, name: true, role: true },
  });

  // The pending turn: run its calls now - reads always, writes only if confirmed.
  const last = messages.at(-1);
  if (decision && last?.role === "assistant" && Array.isArray(last.content)) {
    const uses = (last.content as Block[]).filter((block): block is Anthropic.Beta.BetaToolUseBlock => block.type === "tool_use");
    const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
    for (const use of uses) {
      const write = isWriteTool(use.name);
      if (write && decision === "cancel") {
        results.push({ type: "tool_result", tool_use_id: use.id, content: "The user cancelled this change.", is_error: true });
        continue;
      }
      const result = await runTool(use.name, use.input, call);
      results.push({ type: "tool_result", tool_use_id: use.id, content: result.content, is_error: !result.ok });
      if (write) {
        const action = await describeAction(use.name, use.input as Record<string, unknown>);
        executed.push({ summary: action.summary, target: action.target, ok: result.ok, error: result.ok ? undefined : result.content });
      }
    }
    messages.push({ role: "user", content: results });
  } else if (last?.role !== "user") {
    return res.status(400).json({ code: "INVALID_ASSISTANT_REQUEST", message: "Nothing to answer" });
  }

  try {
    for (let step = 0; step < MAX_STEPS; step++) {
      const response = await client.beta.messages.create({
        model,
        max_tokens: 16000,
        output_config: { effort: "medium" },
        // Auto-caching: the frozen system prompt and tool list are the prefix.
        cache_control: { type: "ephemeral" },
        system: [
          { type: "text", text: SYSTEM_PROMPT },
          // Volatile, so after the stable block.
          {
            type: "text",
            text: `Signed-in user: ${me?.name} (#${me?.employeeNumber}, id ${me?.id}, role ${me?.role}). Now: ${new Date().toISOString()}.`,
          },
        ],
        tools: TOOL_PARAMS,
        messages,
        ...(WITH_FALLBACK.has(model)
          ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const }
          : {}),
      });

      // Whole content back, thinking and fallback blocks included: the API
      // needs them on the next turn.
      messages.push({ role: "assistant", content: response.content });
      for (const block of response.content) if (block.type === "text" && block.text.trim()) texts.push(block.text);

      if (response.stop_reason === "refusal") {
        texts.push("(The model declined this request.)");
        return res.json({ messages, texts, executed, pending: null });
      }
      if (response.stop_reason === "pause_turn") continue;
      if (response.stop_reason !== "tool_use") {
        if (response.stop_reason === "max_tokens") texts.push("(The answer was cut off.)");
        return res.json({ messages, texts, executed, pending: null });
      }

      const uses = response.content.filter((block): block is Anthropic.Beta.BetaToolUseBlock => block.type === "tool_use");
      if (uses.some((use) => isWriteTool(use.name))) {
        // Stop here. The reads of this same turn run with the decision.
        const pending = await Promise.all(
          uses.filter((use) => isWriteTool(use.name)).map((use) => describeAction(use.name, use.input as Record<string, unknown>))
        );
        return res.json({ messages, texts, executed, pending });
      }

      const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
      for (const use of uses) {
        const result = await runTool(use.name, use.input, call);
        results.push({ type: "tool_result", tool_use_id: use.id, content: result.content, is_error: !result.ok });
      }
      // All results of one turn in a single user message.
      messages.push({ role: "user", content: results });
    }
    texts.push("(Stopped: too many steps for one request.)");
    return res.json({ messages, texts, executed, pending: null });
  } catch (error) {
    if (error instanceof Anthropic.RateLimitError) {
      return res.status(429).json({ code: "ASSISTANT_BUSY", message: "The assistant is busy. Try again in a moment." });
    }
    if (error instanceof Anthropic.APIError) {
      logger.error({ status: error.status, message: error.message }, "assistant API error");
      return res.status(502).json({ code: "ASSISTANT_FAILED", message: "The assistant could not answer. Try again." });
    }
    throw error;
  }
});

export default router;
