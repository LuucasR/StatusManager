import { Router } from "express";
import PDFDocument from "pdfkit";
import { z } from "zod";
import { ActivityStatus, WorkMode } from "@prisma/client";
import prisma from "../prisma/client";
import { requireAuth, requireStaff } from "../auth/auth.middleware";
import { overlappingWhere, visibleHistoryWhere } from "../activities/activity-status";
import { SEGMENT_ITEMS_SELECT } from "../activities/activity-task";
import { segmentMs, workedByDay, workedByTask, workedMs } from "../activities/activity-summary";
import { renderActivityReport } from "../reports/activity-report";
import { getWorkdayConfig } from "../scheduler/workday";
import { loadWorkCalendar } from "../workday/work-calendar";
import { LOCALE } from "../locale";

/**
 * Hours worked by the freelancers, for whoever pays them.
 *
 * Staff only, like the team report. Freelancers have no working hours, so
 * nothing here is clipped to the calendar: every Working minute counts. That
 * also means a session somebody forgot to close counts until it is closed,
 * which is why each person carries the sessions long enough to look like one.
 *
 * The range travels as full ISO instants, the same way /activities/summary
 * takes it from the PeriodFilter (`to` exclusive).
 */
const router = Router();
router.use(requireAuth, requireStaff);

/** A single Working stretch longer than this is flagged for a second look. */
export const LONG_SESSION_MS = 12 * 60 * 60 * 1000;

const rangeSchema = z.object({
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  employeeId: z.coerce.number().int().positive().optional(),
});

async function loadFreelanceRows(from?: Date, to?: Date, employeeId?: number) {
  return prisma.activityHistory.findMany({
    where: {
      ...visibleHistoryWhere,
      ...overlappingWhere(from, to),
      employee: { workMode: WorkMode.FREELANCE },
      ...(employeeId !== undefined ? { employeeId } : {}),
    },
    include: {
      employee: { select: { id: true, employeeNumber: true, name: true, workMode: true } },
      checklistItems: SEGMENT_ITEMS_SELECT,
    },
    orderBy: { startedAt: "desc" },
  });
}

router.get("/hours", async (req, res) => {
  const parsed = rangeSchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({ code: "INVALID_DATE_RANGE", message: "Invalid date range" });
  }
  const { from, to } = parsed.data;

  const [config, freelancers, rows] = await Promise.all([
    getWorkdayConfig(),
    prisma.employee.findMany({
      where: { workMode: WorkMode.FREELANCE, active: true },
      select: {
        id: true,
        employeeNumber: true,
        name: true,
        currentStatus: true,
        statusSince: true,
        sessionEndsAt: true,
      },
      orderBy: { name: "asc" },
    }),
    loadFreelanceRows(from, to),
  ]);

  const now = new Date();
  const byEmployee = new Map<number, typeof rows>();
  for (const row of rows) {
    const list = byEmployee.get(row.employeeId) ?? [];
    list.push(row);
    byEmployee.set(row.employeeId, list);
  }

  res.json({
    from: from ?? null,
    to: to ?? null,
    rows: freelancers.map((person) => {
      const own = byEmployee.get(person.id) ?? [];
      const working = own.filter((row) => row.status === ActivityStatus.WORKING);
      return {
        employee: { id: person.id, employeeNumber: person.employeeNumber, name: person.name },
        currentStatus: person.currentStatus,
        statusSince: person.statusSince,
        sessionEndsAt: person.sessionEndsAt,
        workedMs: workedMs(own, from, to, now),
        sessions: working.filter((row) => segmentMs(row, from, to, now) > 0).length,
        // Whole-segment length, not the clipped share: a forgotten session is
        // just as forgotten when the range only catches its tail.
        longSessions: working
          .filter((row) => (row.endedAt ?? now).getTime() - row.startedAt.getTime() > LONG_SESSION_MS)
          .map((row) => ({
            startedAt: row.startedAt,
            endedAt: row.endedAt,
            ms: (row.endedAt ?? now).getTime() - row.startedAt.getTime(),
          })),
        byDay: workedByDay(own, from, to, config.timezone, now),
        byTask: workedByTask(own, from, to, now),
      };
    }),
  });
});

router.get("/report.pdf", async (req, res) => {
  const parsed = rangeSchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({ code: "INVALID_DATE_RANGE", message: "Invalid date range" });
  }
  const { from, to, employeeId } = parsed.data;

  const [config, calendar, rows, person] = await Promise.all([
    getWorkdayConfig(),
    loadWorkCalendar(),
    loadFreelanceRows(from, to, employeeId),
    employeeId !== undefined
      ? prisma.employee.findUnique({ where: { id: employeeId }, select: { employeeNumber: true, name: true } })
      : null,
  ]);

  res.setHeader("Content-Type", "application/pdf");
  res.setHeader(
    "Content-Disposition",
    `inline; filename="freelance-hours-${new Date().toISOString().slice(0, 10)}.pdf"`
  );
  const doc = new PDFDocument({ margin: 0, size: "A4" });
  doc.pipe(res);

  // `to` is exclusive (next midnight), so the label shows the day before it.
  const label = (date: Date) => date.toLocaleDateString(LOCALE, { timeZone: config.timezone });
  const periodLabel =
    from || to
      ? `${from ? label(from) : "Start"} to ${to ? label(new Date(to.getTime() - 1)) : "now"}`
      : "Full history";

  renderActivityReport(doc, {
    title: "Freelance hours",
    subtitle: person ? `Freelancer #${person.employeeNumber} - ${person.name}` : "All freelancers",
    periodLabel,
    from,
    to,
    timeZone: config.timezone,
    // Not applied to these rows (they are all FREELANCE), kept for the shape.
    calendar,
    rows,
  });
});

export default router;
