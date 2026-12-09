import express from "express";
import cors from "cors";
import helmet from "helmet";
import compression from "compression";
import rateLimit from "express-rate-limit";

// Imported first: it validates the environment and throws on a bad deploy
// before any of the modules below read process.env. Nothing here reads a value
// off it any more - http/cors.ts owns the only one this file used - but the
// ordering guarantee is still the point, so the side effect is imported alone.
import "./env";
import { httpLogger } from "./logger";
import { allowedOrigins } from "./http/cors";
import { errorHandler, notFoundHandler } from "./http/error-handler";
import prisma from "./prisma/client";

import authRoutes from "./auth/auth.routes";
import activitiesRoutes from "./activities/activities.routes";
import adminRoutes from "./admin/admin.routes";
import freelanceRoutes from "./admin/freelance.routes";
import tasksRoutes from "./tasks/tasks.routes";
import chatRoutes from "./chat/chat.routes";
import notificationsRoutes from "./notifications/notifications.routes";
import workdayRoutes from "./workday/workday.routes";
import attendanceRoutes from "./attendance/attendance.routes";
import patchNotesRoutes from "./patch-notes/patch-notes.routes";
import downloadsRoutes from "./downloads/downloads.routes";
import warningsRoutes from "./warnings/warnings.routes";
import announcementsRoutes from "./announcements/announcements.routes";
import mapsRoutes from "./maps/maps.routes";
import projectsRoutes from "./projects/projects.routes";
import docsRoutes from "./docs/docs.routes";
import notesRoutes from "./docs/notes.routes";
import assistantRoutes from "./assistant/assistant.routes";
import { INTERNAL_CALL_SECRET } from "./assistant/assistant.tools";

const app = express();
app.set("trust proxy", 1);

// Before everything else so that even a rejected CORS preflight is logged.
app.use(httpLogger);

app.use(
  cors({
    origin: allowedOrigins,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
  })
);

app.use(helmet());
app.use(compression());

/**
 * Rate limits apply in every environment. They used to sit behind a
 * NODE_ENV === "production" check, which left staging unprotected and meant the
 * limits were never exercised before they met real traffic.
 *
 * Caveat: the default MemoryStore is per-process and resets on restart, so
 * these limits do not hold across a redeploy or a second instance. A shared
 * store is required before scaling out.
 */

// /auth stays at 100: here the limit IS the defense (login brute force), not a
// usage quota.
app.use(
  ["/auth"],
  rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 100,
    standardHeaders: true,
  })
);

// Everything else shares a roomy bucket. 100 req / 15 min was enough when the
// dashboard loaded once, but today every `status:changed` from ANY member
// triggers a full load(), plus the task selector, the summary and the filtered
// history: with 10 active people it drained in minutes. Same for chat, which
// spends a request per message, per read receipt and per page.
app.use(
  ["/activities", "/admin", "/tasks", "/chat", "/notifications", "/workday", "/attendance", "/patch-notes", "/downloads", "/warnings", "/maps", "/projects", "/docs", "/notes"],
  rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 900,
    standardHeaders: true,
    // The assistant's own loopback calls (assistant.tools.ts) all come from
    // 127.0.0.1: counted here they would drain one shared bucket for the whole
    // team. They are already capped per person on /assistant.
    skip: (req) => req.get("x-internal-call") === INTERNAL_CALL_SECRET,
  })
);

// Before the global parser: a conversation travels whole on every request and
// outgrows 100kb. Rate-limited per person inside the router.
app.use("/assistant", express.json({ limit: "2mb" }), assistantRoutes);

app.use(express.json({ limit: "100kb" }));

app.use("/auth", authRoutes);
app.use("/activities", activitiesRoutes);
app.use("/admin", adminRoutes);
app.use("/freelance", freelanceRoutes);
app.use("/tasks", tasksRoutes);
app.use("/chat", chatRoutes);
app.use("/notifications", notificationsRoutes);
// Read-only for the whole team; the admin writes stay under /admin.
app.use("/workday", workdayRoutes);
// Admin-only, enforced inside the router.
app.use("/attendance", attendanceRoutes);
// Everyone reads and writes their own entries; staff routes are guarded inside.
app.use("/patch-notes", patchNotesRoutes);
// Everyone lists the company tools; admin writes are guarded inside.
app.use("/downloads", downloadsRoutes);
// Everyone reads their own; the team view and the writes are admin, inside.
app.use("/warnings", warningsRoutes);
// Everyone reads and marks read; staff publishes, guarded inside.
app.use("/announcements", announcementsRoutes);
// Everyone lists the projects (sidebar tabs); admins manage them, inside.
app.use("/projects", projectsRoutes);
// A project's GDD tab: everyone reads and writes, deletes are guarded inside.
app.use("/docs", docsRoutes);
app.use("/notes", notesRoutes);
// A project's Maps tab, on trial. Everyone looks; board managers upload and
// draw, guarded inside.
app.use("/maps", mapsRoutes);

/**
 * Touches the database on purpose. The previous version returned a static OK,
 * so it stayed green while Postgres was unreachable and the platform never
 * noticed a half-dead instance.
 */
app.get("/health", async (_req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.json({ status: "OK", database: "up" });
  } catch {
    res.status(503).json({ status: "ERROR", database: "down" });
  }
});

app.use(notFoundHandler);

// Last: Express 5 routes rejected promises from any handler above into this.
app.use(errorHandler);

export default app;