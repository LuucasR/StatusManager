import { Router } from "express";
import PDFDocument from "pdfkit";
import { z } from "zod";
import prisma from "../prisma/client";
import { requireAuth } from "../auth/auth.middleware";
import {
  emitStatusChanged,
  confirmActivity,
  cancelConfirmation,
  getPendingConfirmation,
} from "../realtime";
import { checkExpired, confirmationSecondsLeft, getWorkdayConfig } from "../scheduler/workday";
import { endFreelanceSession } from "./activity-confirmation";
import { renderActivityReport } from "../reports/activity-report";
import { changeStatusSchema, sessionMinutesSchema } from "./activity-validation";
import { overlappingWhere, visibleHistoryWhere } from "./activity-status";
import {
  OPEN_SEGMENT_SELECT,
  SEGMENT_ITEMS_SELECT,
  WorkingTaskError,
  checklistItemsCreate,
  listAssignableTasks,
  openSegmentFields,
  resolveWorkingTask,
} from "./activity-task";
import { summarize } from "./activity-summary";
import { LOCALE } from "../locale";
import { calendarFor, loadWorkCalendar } from "../workday/work-calendar";

const router = Router();
router.use(requireAuth);

/** Cap on the on-screen history. The client is told when it gets trimmed. */
const HISTORY_TAKE = 500;

/**
 * `new Date("2026-08-01")` is midnight UTC, not local: in Argentina the range
 * started the previous day at 21:00. The frontend sends full ISO strings with
 * an offset; here it is only validated, so that `?from=garbage` is a 400 and
 * not a Prisma 500 over an `Invalid Date`.
 */
const rangeSchema = z.object({
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
});

function parseRange(query: unknown) {
  return rangeSchema.safeParse(query);
}

/** Task fields that travel alongside a history segment. */
const HISTORY_TASK_INCLUDE = {
  select: { id: true, title: true, state: true },
} as const;

router.get("/me", async (req, res) => {
  const employee = await prisma.employee.findUnique({
    where: { id: req.auth!.employeeId },
    select: {
      id: true,
      employeeNumber: true,
      name: true,
      email: true,
      role: true,
      workMode: true,
      sessionEndsAt: true,
      currentStatus: true,
      statusSince: true,
      activities: { where: { endedAt: null }, take: 1, select: OPEN_SEGMENT_SELECT },
    },
  });
  if (!employee) return res.json(employee);
  const { activities, ...rest } = employee;
  // What the open segment declared, so the status dialog can start from it and
  // switching to the next item is one pick instead of three.
  res.json({ ...rest, ...openSegmentFields(activities[0]) });
});

router.get("/team", async (_req, res) => {
  const employees = await prisma.employee.findMany({
    where: { active: true },
    select: {
      id: true,
      employeeNumber: true,
      name: true,
      role: true,
      workMode: true,
      currentStatus: true,
      statusSince: true,
      activities: {
        where: { endedAt: null },
        take: 1,
        select: OPEN_SEGMENT_SELECT,
      },
    },
    orderBy: { name: "asc" },
  });

  res.json(
    employees.map((employee) => {
      const open = employee.activities[0];
      return {
        id: employee.id,
        employeeNumber: employee.employeeNumber,
        name: employee.name,
        role: employee.role,
        workMode: employee.workMode,
        currentStatus: employee.currentStatus,
        statusSince: employee.statusSince,
        active: true,
        ...openSegmentFields(open),
      };
    })
  );
});

/** Tasks the employee can declare when switching to Working. */
router.get("/assignable-tasks", async (req, res) => {
  res.json(await listAssignableTasks(req.auth!.employeeId));
});

router.get("/history", async (req, res) => {
  const range = parseRange(req.query);
  if (!range.success) {
    return res.status(400).json({ code: "INVALID_DATE_RANGE", message: "Invalid date range" });
  }
  const { from, to } = range.data;

  const rows = await prisma.activityHistory.findMany({
    where: {
      employeeId: req.auth!.employeeId,
      ...visibleHistoryWhere,
      ...overlappingWhere(from, to),
    },
    include: { task: HISTORY_TASK_INCLUDE, checklistItems: SEGMENT_ITEMS_SELECT },
    orderBy: { startedAt: "desc" },
    take: HISTORY_TAKE + 1,
  });

  // One extra row is fetched so the client can be TOLD it was trimmed: with a
  // silent cap, the table and the summary showed different totals for the same
  // range with no way to notice.
  const truncated = rows.length > HISTORY_TAKE;
  res.json({ rows: truncated ? rows.slice(0, HISTORY_TAKE) : rows, truncated });
});

/**
 * Aggregated summary for the period. Always the authenticated employee's: it
 * does NOT accept `employeeId`. There is no team summary, and adding the
 * parameter without a requireStaff would be a leak.
 */
router.get("/summary", async (req, res) => {
  const range = parseRange(req.query);
  if (!range.success) {
    return res.status(400).json({ code: "INVALID_DATE_RANGE", message: "Invalid date range" });
  }
  const { from, to } = range.data;

  const me = await prisma.employee.findUnique({
    where: { id: req.auth!.employeeId },
    select: { workMode: true },
  });
  const rows = await prisma.activityHistory.findMany({
    where: {
      employeeId: req.auth!.employeeId,
      ...visibleHistoryWhere,
      ...overlappingWhere(from, to),
    },
    include: {
      checklistItems: SEGMENT_ITEMS_SELECT,
      // No archive filter on purpose: the summary is history, not the board. If
      // it filtered by visibleTasksWhere, anything older than 14 days past the
      // task's end would show up with no participants and no state.
      task: {
        select: {
          id: true,
          title: true,
          state: true,
          startsAt: true,
          endsAt: true,
          description: true,
          createdBy: { select: { id: true, employeeNumber: true, name: true } },
          participants: {
            select: { employee: { select: { id: true, employeeNumber: true, name: true } } },
            orderBy: { addedAt: "asc" },
          },
        },
      },
    },
    orderBy: { startedAt: "desc" },
  });

  res.json({
    from: from ?? null,
    to: to ?? null,
    ...summarize(rows, from, to, new Date(), calendarFor(me?.workMode, await loadWorkCalendar())),
  });
});

router.get("/report.pdf", async (req, res) => {
  const range = parseRange(req.query);
  if (!range.success) {
    return res.status(400).json({ code: "INVALID_DATE_RANGE", message: "Invalid date range" });
  }
  const { from, to } = range.data;

  const employee = await prisma.employee.findUniqueOrThrow({ where: { id: req.auth!.employeeId } });
  const rows = await prisma.activityHistory.findMany({
    where: {
      employeeId: req.auth!.employeeId,
      ...visibleHistoryWhere,
      ...overlappingWhere(from, to),
    },
    include: { checklistItems: SEGMENT_ITEMS_SELECT },
    orderBy: { startedAt: "desc" },
  });

  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", 'inline; filename="my-activity.pdf"');
  const doc = new PDFDocument({ margin: 0, size: "A4" });
  doc.pipe(res);
  const periodLabel = from || to
    ? `${from ? from.toLocaleDateString(LOCALE) : "Start"} to ${to ? to.toLocaleDateString(LOCALE) : "now"}`
    : "Full history";

  const [config, calendar] = await Promise.all([getWorkdayConfig(), loadWorkCalendar()]);
  renderActivityReport(doc, {
    calendar,
    title: "My activity log",
    subtitle: `Employee #${employee.employeeNumber} - ${employee.name}`,
    periodLabel,
    from,
    to,
    timeZone: config.timezone,
    rows: rows.map((row) => ({
      ...row,
      employee: {
        employeeNumber: employee.employeeNumber,
        name: employee.name,
        workMode: employee.workMode,
      },
    })),
  });
});


/**
 * Whether a check is waiting for the caller's answer, and for how much longer.
 *
 * The prompt is a socket event, so a client that was not listening at that
 * instant - reloading, or a phone waking up - never saw it, and the check then
 * disconnected somebody who was never asked. The dialog calls this on mount and
 * on every reconnect to put the question back on screen.
 */
router.get("/pending-confirmation", async (req, res) => {
  const employeeId = req.auth!.employeeId;

  const live = getPendingConfirmation(employeeId);
  if (live) {
    const secondsLeft = Math.ceil((live.deadline - Date.now()) / 1000);
    if (secondsLeft > 0) {
      return res.json({ pending: true, secondsLeft, reason: live.reason });
    }
  }

  // No live timer (a restart dropped it): the database still knows. Only the
  // scheduler survives a restart with its deadline, hence "offHours".
  const [employee, config] = await Promise.all([
    prisma.employee.findUnique({
      where: { id: employeeId },
      select: { lastPromptedAt: true, lastConfirmedAt: true, workMode: true },
    }),
    getWorkdayConfig(),
  ]);
  const secondsLeft = employee
    ? confirmationSecondsLeft(
        employee.lastPromptedAt,
        employee.lastConfirmedAt,
        config.confirmationTimeoutSeconds
      )
    : null;

  if (secondsLeft === null) return res.json({ pending: false });
  // A freelancer is only ever asked by the scheduler about the end of a session.
  res.json({
    pending: true,
    secondsLeft,
    reason: employee?.workMode === "FREELANCE" ? "sessionEnd" : "offHours",
  });
});

/**
 * `extendMinutes` is a freelancer's "keep on for another hour": the next end
 * of session, from now. A freelancer answering without it, once their declared
 * end has passed, keeps on with no end at all - the session is never asked
 * about again. An answer to an admin's question in the middle of a session
 * leaves the declared end where it was.
 */
const confirmSchema = z.object({ extendMinutes: sessionMinutesSchema.nullable().optional() });

router.post("/confirm-activity", async (req, res) => {
  const employeeId = req.auth!.employeeId;
  const body = confirmSchema.safeParse(req.body ?? {});
  if (!body.success) {
    return res.status(400).json({ code: "INVALID_SESSION_LENGTH", message: "Invalid session length" });
  }
  let confirmed = confirmActivity(employeeId);

  // The in-process timer is gone - a restart, or the host waking from sleep -
  // but the question can still be open in the database. Refusing here used to
  // leave a real answer recorded as silence, and the check then disconnected
  // the person who had just said they were still working.
  if (!confirmed) {
    const [employee, config] = await Promise.all([
      prisma.employee.findUnique({
        where: { id: employeeId },
        select: { lastPromptedAt: true, lastConfirmedAt: true },
      }),
      getWorkdayConfig(),
    ]);
    confirmed =
      !!employee?.lastPromptedAt &&
      (!employee.lastConfirmedAt || employee.lastConfirmedAt < employee.lastPromptedAt) &&
      !checkExpired(
        employee.lastPromptedAt,
        employee.lastConfirmedAt,
        config.confirmationTimeoutSeconds
      );
  }

  if (!confirmed) {
    return res.status(400).json({
      code: "NO_PENDING_CONFIRMATION", message: "There is no pending confirmation."
    });
  }

  // Stamped in the database as well as cleared in memory. The closing job reads
  // this, not the in-memory map, so an answer survives a restart between the
  // prompt and the close - and it is what keeps this person's tasks off the
  // pause list.
  const now = new Date();
  const person = await prisma.employee.findUnique({
    where: { id: employeeId },
    select: { workMode: true, sessionEndsAt: true },
  });
  const extend = body.data.extendMinutes;
  let sessionEndsAt = person?.sessionEndsAt ?? null;
  if (person?.workMode === "FREELANCE") {
    if (extend != null) sessionEndsAt = new Date(now.getTime() + extend * 60_000);
    else if (sessionEndsAt && sessionEndsAt <= now) sessionEndsAt = null;
  }

  await prisma.employee.update({
    where: { id: employeeId },
    data: { lastConfirmedAt: now, missedChecks: 0, sessionEndsAt },
  });

  res.json({ success: true, sessionEndsAt });
});

/**
 * A freelancer stopping for the day: Working closes and Away opens, with no
 * comment to type. Answers an open end-of-session question too.
 */
router.post("/end-session", async (req, res) => {
  const employeeId = req.auth!.employeeId;
  const ended = await endFreelanceSession(employeeId);
  if (!ended) {
    return res.status(400).json({ code: "NOT_WORKING", message: "You are not working right now" });
  }
  cancelConfirmation(employeeId);
  res.json({ success: true, employee: ended });
});


router.post("/status", async (req, res) => {
  const parsed = changeStatusSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      code: "INVALID_STATUS_CHANGE",
      message:
        parsed.error.issues[0]?.message ??
        "The status change could not be validated",
    });
  }

  const now = new Date();

  // Only a freelancer's session has a declared end; for anyone else, and for
  // any status but Working, there is none.
  const me = await prisma.employee.findUnique({
    where: { id: req.auth!.employeeId },
    select: { workMode: true },
  });
  const planned = me?.workMode === "FREELANCE" ? parsed.data.plannedMinutes ?? null : null;
  const sessionEndsAt = planned ? new Date(now.getTime() + planned * 60_000) : null;

  // Outside the transaction: these are reads, and if it rejects there is
  // nothing to undo. `enforce` only here - an admin is not bound by someone
  // else's task list.
  let task;
  try {
    task = await resolveWorkingTask({
      employeeId: req.auth!.employeeId,
      status: parsed.data.status,
      detail: parsed.data.detail,
      taskId: parsed.data.taskId,
      checklistItemIds: parsed.data.checklistItemIds,
      enforce: true,
      now,
    });
  } catch (error) {
    if (error instanceof WorkingTaskError) {
      return res.status(400).json({ code: error.code, message: error.message });
    }
    throw error;
  }

  const result = await prisma.$transaction(async (tx) => {
    await tx.activityHistory.updateMany({
      where: { employeeId: req.auth!.employeeId, endedAt: null },
      data: { endedAt: now },
    });
    const activity = await tx.activityHistory.create({
      data: {
        employeeId: req.auth!.employeeId,
        status: parsed.data.status,
        detail: parsed.data.detail,
        startedAt: now,
        taskId: task.taskId,
        taskTitle: task.taskTitle,
        checklistItems: checklistItemsCreate(task),
      },
    });
    const employee = await tx.employee.update({
      where: { id: req.auth!.employeeId },
      // A status change starts a fresh activity check. Acting on their own
      // status is proof they are present, so it counts as asked AND answered
      // right now: the next question lands one recheck interval from here.
      // Without the stamps, a question left unanswered in an earlier stretch
      // read as expired the moment they were WORKING again, and the scheduler
      // disconnected them on its next tick - every minute, without asking.
      data: {
        currentStatus: parsed.data.status,
        statusSince: now,
        missedChecks: 0,
        lastPromptedAt: now,
        lastConfirmedAt: now,
        sessionEndsAt,
      },
      select: { id: true, employeeNumber: true, name: true, currentStatus: true, statusSince: true },
    });
    return { activity, employee };
  });
  // The pending question was about the status they just left.
  cancelConfirmation(req.auth!.employeeId);
  emitStatusChanged(result.employee);
  res.status(201).json(result);
});

export default router;
