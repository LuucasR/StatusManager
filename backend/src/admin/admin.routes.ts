import { Router } from "express";
import PDFDocument from "pdfkit";
import prisma from "../prisma/client";
import { requireAdmin, requireAuth, requireStaff } from "../auth/auth.middleware";
import { renderActivityReport } from "../reports/activity-report";
import { loadWorkCalendar } from "../workday/work-calendar";
import {
  cancelConfirmation,
  disconnectEmployee,
  emitAccountsChanged,
  emitStatusChanged,
  emitMapsChanged,
  emitTaskChanged,
  sendConfirmationRequest,
} from "../realtime";
import { syncTaskConversationMembers } from "../chat/chat.service";
import { recordTaskEvents } from "../tasks/task-history";
import { accountStatus } from "./accounts";
import { changeStatusSchema } from "../activities/activity-validation";
import { hashPassword } from "../auth/auth.password";
import { approvePasswordReset } from "../auth/auth.service";
import { overlappingWhere, visibleHistoryWhere } from "../activities/activity-status";
import {
  OPEN_SEGMENT_SELECT,
  SEGMENT_ITEMS_SELECT,
  WorkingTaskError,
  checklistItemsCreate,
  openSegmentFields,
  resolveWorkingTask,
} from "../activities/activity-task";
import { z } from "zod";
import { Prisma, Role, WorkMode } from "@prisma/client";
import { LOCALE } from "../locale";
import {
  WORKDAY_SETTINGS_ID,
  getWorkdayConfig,
  isCalendarDay,
  isValidTimeOfDay,
  isValidTimeZone,
  parseTimeOfDay,
  zonedNow,
} from "../scheduler/workday";
import { addDays, zonedMidnight } from "../patch-notes/patch-week";
import { currentMonth, syncLateWarningsForMonth } from "../warnings/late-warning";


const createEmployeeSchema = z.object({
  name: z.string().trim().min(2).max(80),
  email: z.string().trim().email(),
  password: z.string().min(8).max(72),
  role: z.nativeEnum(Role),
  workMode: z.nativeEnum(WorkMode).optional().default(WorkMode.FIXED),
});

const changeRoleSchema = z.object({
  role: z.nativeEnum(Role),
});

const changeWorkModeSchema = z.object({
  workMode: z.nativeEnum(WorkMode),
});


const router = Router();

/**
 * requireAuth is global, but the level is decided PER ROUTE: a supervisor sees
 * the team and its reports, and the admin is the only one who touches accounts,
 * roles and other people's statuses. The whole router used to be requireAdmin.
 */
router.use(requireAuth);



router.get("/employees", requireStaff, async (_req, res) => {
  const employees = await prisma.employee.findMany({
    select: {
      id: true,
      employeeNumber: true,
      name: true,
      email: true,
      role: true,
      workMode: true,
      currentStatus: true,
      statusSince: true,
      active: true,
      deactivatedAt: true,
      createdAt: true,

      activities: {
        where: {
          endedAt: null,
        },
        take: 1,
        select: OPEN_SEGMENT_SELECT,
      },
    },
    orderBy: {
      name: "asc",
    },
  });

  res.json(
    employees.map((employee) => {
      const open = employee.activities[0];
      return {
        id: employee.id,
        employeeNumber: employee.employeeNumber,
        name: employee.name,
        email: employee.email,
        role: employee.role,
        workMode: employee.workMode,
        currentStatus: employee.currentStatus,
        statusSince: employee.statusSince,
        active: employee.active,
        accountStatus: accountStatus(employee),
        deactivatedAt: employee.deactivatedAt,
        createdAt: employee.createdAt,
        ...openSegmentFields(open),
      };
    })
  );
});

router.get("/password-change-requests", requireAdmin, async (_req, res) => {
  const requests = await prisma.passwordChangeRequest.findMany({
    where: { status: "PENDING" },
    select: {
      id: true,
      createdAt: true,
      employee: {
        select: {
          id: true,
          employeeNumber: true,
          name: true,
          email: true,
        },
      },
    },
    orderBy: { createdAt: "asc" },
  });

  res.json(requests);
});

router.patch("/password-change-requests/:id", requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  const decision = req.body?.decision;

  if (
    !Number.isInteger(id) ||
    (decision !== "APPROVED" && decision !== "REJECTED")
  ) {
    return res.status(400).json({ code: "INVALID_REQUEST_DECISION", message: "Invalid request or decision" });
  }

  const request = await prisma.passwordChangeRequest.findUnique({
    where: { id },
  });

  if (!request || request.status !== "PENDING") {
    return res.status(404).json({
      code: "REQUEST_ALREADY_RESOLVED", message: "That request does not exist or was already resolved",
    });
  }

  if (decision === "REJECTED") {
    await prisma.passwordChangeRequest.update({
      where: { id },
      data: { status: "REJECTED", resolvedAt: new Date() },
    });
    emitAccountsChanged();
    return res.json({ code: "REQUEST_REJECTED", message: "Request rejected" });
  }

  // Minted here, never stored in cleartext and never written to a log. It goes
  // out in this one response for the admin to read to the employee, who is then
  // forced to replace it on next login (mustChangePassword).
  //
  // The old flow instead saved the password the EMPLOYEE picked, unhashed, and
  // showed it on this same screen.
  const temporaryPassword = await approvePasswordReset(request.employeeId);

  await prisma.passwordChangeRequest.update({
    where: { id },
    data: { status: "APPROVED", resolvedAt: new Date() },
  });
  emitAccountsChanged();

  res.json({
    temporaryPassword,
    code: "TEMPORARY_PASSWORD_ISSUED",
    message:
      "Temporary password generated. Read it out to the employee: it will not be shown again.",
  });
});



router.get("/history", requireStaff, async (req, res) => {
  const employeeId = req.query.employeeId
    ? Number(req.query.employeeId)
    : undefined;

  const rows = await prisma.activityHistory.findMany({
    where: {
      ...visibleHistoryWhere,
      ...(Number.isFinite(employeeId) ? { employeeId } : {}),
    },
    include: {
      employee: {
        select: {
          employeeNumber: true,
          name: true,
        },
      },
      checklistItems: SEGMENT_ITEMS_SELECT,
    },
    orderBy: {
      startedAt: "desc",
    },
    take: 1000,
  });

  res.json(rows);
});

/**
 * Account created by an admin. Unlike POST /auth/register, the account is born
 * ACTIVE (there is nothing to approve: an admin made it) and with whichever
 * role they pick. The employee number is automatic, the next one free.
 */
router.post("/employees", requireAdmin, async (req, res) => {
  const parsed = createEmployeeSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      code: "INVALID_INPUT",
      message: parsed.error.issues[0]?.message ?? "Check the details you entered",
    });
  }

  const email = parsed.data.email.toLowerCase();
  const taken = await prisma.employee.findUnique({ where: { email }, select: { id: true } });
  if (taken) {
    return res.status(409).json({ code: "EMAIL_TAKEN", message: "That email is already registered" });
  }

  try {
    const employee = await prisma.$transaction(async (tx) => {
      const last = await tx.employee.findFirst({
        orderBy: { employeeNumber: "desc" },
        select: { employeeNumber: true },
      });
      return tx.employee.create({
        data: {
          employeeNumber: (last?.employeeNumber ?? 999) + 1,
          name: parsed.data.name,
          email,
          password: await hashPassword(parsed.data.password),
          role: parsed.data.role,
          workMode: parsed.data.workMode,
          active: true,
        },
        select: {
          id: true,
          employeeNumber: true,
          name: true,
          email: true,
          role: true,
          workMode: true,
          active: true,
        },
      });
    });

    emitAccountsChanged();
    res.status(201).json(employee);
  } catch {
    // Race with another simultaneous sign-up on the same email or number.
    res.status(409).json({ code: "ACCOUNT_DUPLICATE", message: "Could not create the account: duplicate details" });
  }
});

/** Role change on an existing account. */
router.patch("/employees/:id/role", requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    return res.status(400).json({ code: "INVALID_EMPLOYEE", message: "Invalid employee" });
  }

  const parsed = changeRoleSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ code: "INVALID_ROLE", message: "Invalid role" });
  }

  // Changing your own role is the fastest way to lock yourself out, and since
  // requireAuth now reads the role from the database it takes effect on the very
  // next request rather than at the next login.
  if (id === req.auth!.employeeId) {
    return res.status(400).json({ code: "CANNOT_CHANGE_OWN_ROLE", message: "You cannot change your own role" });
  }

  const employee = await prisma.employee.findUnique({
    where: { id },
    select: { id: true, role: true },
  });
  if (!employee) {
    return res.status(404).json({ code: "EMPLOYEE_NOT_FOUND", message: "Employee not found" });
  }

  // Nobody may leave the system without administrators: with no admin there is
  // no way to create one again from inside the app.
  if (employee.role === Role.ADMIN && parsed.data.role !== Role.ADMIN) {
    const admins = await prisma.employee.count({ where: { role: Role.ADMIN, active: true } });
    if (admins <= 1) {
      return res
        .status(400)
        .json({ code: "LAST_ADMIN_ROLE", message: "You cannot remove the last active administrator" });
    }
  }

  const updated = await prisma.employee.update({
    where: { id },
    data: { role: parsed.data.role },
    select: { id: true, employeeNumber: true, name: true, email: true, role: true, active: true },
  });

  emitAccountsChanged();
  res.json(updated);
});

/**
 * Fixed hours or freelance. Independent of the role: it changes which checks
 * apply (the out-of-hours check, attendance) and how hours are counted, not
 * what the person may do.
 *
 * The activity check starts over from now, whichever way it goes: a question
 * still open belonged to the other mode, and a fixed employee who is Working
 * out of hours is asked one interval from now rather than on the next tick.
 */
router.patch("/employees/:id/work-mode", requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    return res.status(400).json({ code: "INVALID_EMPLOYEE", message: "Invalid employee" });
  }

  const parsed = changeWorkModeSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ code: "INVALID_WORK_MODE", message: "Invalid work mode" });
  }

  const exists = await prisma.employee.findUnique({ where: { id }, select: { id: true } });
  if (!exists) {
    return res.status(404).json({ code: "EMPLOYEE_NOT_FOUND", message: "Employee not found" });
  }

  const now = new Date();
  const updated = await prisma.employee.update({
    where: { id },
    data: {
      workMode: parsed.data.workMode,
      sessionEndsAt: null,
      missedChecks: 0,
      lastPromptedAt: now,
      lastConfirmedAt: now,
    },
    select: { id: true, employeeNumber: true, name: true, workMode: true, currentStatus: true, statusSince: true },
  });

  cancelConfirmation(id);
  emitAccountsChanged();
  emitStatusChanged(updated);
  res.json(updated);
});

/** Loads an account for the lifecycle routes below, or answers 400/404. */
async function findAccount(req: { params: { id?: string } }, res: import("express").Response) {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    res.status(400).json({ code: "INVALID_EMPLOYEE", message: "Invalid employee" });
    return null;
  }
  const employee = await prisma.employee.findUnique({
    where: { id },
    select: { id: true, role: true, active: true, deactivatedAt: true },
  });
  if (!employee) {
    res.status(404).json({ code: "EMPLOYEE_NOT_FOUND", message: "Employee not found" });
    return null;
  }
  return employee;
}

router.patch("/employees/:id/approve", requireAdmin, async (req, res) => {
  const account = await findAccount(req, res);
  if (!account) return;

  if (accountStatus(account) !== "PENDING") {
    return res.status(409).json({ code: "NOT_PENDING", message: "That account is not waiting for approval" });
  }

  const employee = await prisma.employee.update({
    where: { id: account.id },
    data: { active: true },
    select: { id: true, employeeNumber: true, name: true, email: true, active: true },
  });

  emitAccountsChanged();
  res.json(employee);
});

/**
 * Turns down a sign-up. The account never logged in and owns nothing, so it is
 * deleted rather than kept around as a deactivated member.
 */
router.post("/employees/:id/reject", requireAdmin, async (req, res) => {
  const account = await findAccount(req, res);
  if (!account) return;

  if (accountStatus(account) !== "PENDING") {
    return res.status(409).json({ code: "NOT_PENDING", message: "That account is not waiting for approval" });
  }

  await prisma.employee.delete({ where: { id: account.id } });

  emitAccountsChanged();
  res.json({ success: true });
});

/**
 * The reversible "baja": the person can no longer sign in, but their history
 * and warnings stay, and an admin can bring the account back. They do leave
 * their tasks, the items they were in charge of and the tasks' chats: being
 * reactivated does not put them back, they have to be assigned again.
 */
router.post("/employees/:id/deactivate", requireAdmin, async (req, res) => {
  const account = await findAccount(req, res);
  if (!account) return;

  if (account.id === req.auth!.employeeId) {
    return res.status(400).json({ code: "SELF_DEACTIVATE", message: "You cannot deactivate your own account" });
  }
  if (accountStatus(account) !== "ACTIVE") {
    return res.status(409).json({ code: "NOT_ACTIVE", message: "That account is not active" });
  }

  // Same reason as the role change and the delete.
  if (account.role === Role.ADMIN) {
    const admins = await prisma.employee.count({ where: { role: Role.ADMIN, active: true } });
    if (admins <= 1) {
      return res
        .status(400)
        .json({ code: "LAST_ADMIN_DEACTIVATE", message: "You cannot deactivate the last active administrator" });
    }
  }

  const now = new Date();
  let leftTaskIds: number[] = [];
  let leftMapSectors = 0;
  const employee = await prisma.$transaction(async (tx) => {
    // Whatever they were doing ends now, or it would keep counting time.
    await tx.activityHistory.updateMany({
      where: { employeeId: account.id, endedAt: null },
      data: { endedAt: now },
    });
    await tx.passwordChangeRequest.updateMany({
      where: { employeeId: account.id, status: "PENDING" },
      data: { status: "REJECTED", resolvedAt: now },
    });
    // Out of every task, same as being removed by hand in PATCH /tasks/:id.
    const links = await tx.taskParticipant.findMany({
      where: { employeeId: account.id },
      select: { taskId: true },
    });
    await tx.taskChecklistAssignee.deleteMany({ where: { employeeId: account.id } });
    await tx.taskParticipant.deleteMany({ where: { employeeId: account.id } });
    for (const { taskId } of links) {
      await syncTaskConversationMembers(tx, taskId, [], [account.id]);
      await recordTaskEvents(tx, taskId, req.auth!.employeeId, [
        { type: "PARTICIPANT_REMOVED", targetId: account.id, detail: "DEACTIVATED" },
      ]);
    }
    leftTaskIds = links.map((link) => link.taskId);
    // And off the map sectors they were working.
    leftMapSectors = (await tx.mapRegionAssignee.deleteMany({ where: { employeeId: account.id } })).count;

    return tx.employee.update({
      where: { id: account.id },
      data: { active: false, deactivatedAt: now, currentStatus: "OFFLINE", statusSince: now },
      select: { id: true, employeeNumber: true, name: true, currentStatus: true, statusSince: true },
    });
  });

  cancelConfirmation(account.id);
  disconnectEmployee(account.id);
  emitStatusChanged(employee);
  emitAccountsChanged();
  for (const taskId of leftTaskIds) emitTaskChanged({ type: "updated", taskId });
  if (leftMapSectors) emitMapsChanged({ mapId: 0 });
  res.json({ success: true });
});

router.post("/employees/:id/reactivate", requireAdmin, async (req, res) => {
  const account = await findAccount(req, res);
  if (!account) return;

  if (accountStatus(account) !== "DEACTIVATED") {
    return res.status(409).json({ code: "NOT_DEACTIVATED", message: "That account is not deactivated" });
  }

  await prisma.employee.update({
    where: { id: account.id },
    data: { active: true, deactivatedAt: null },
  });

  emitAccountsChanged();
  res.json({ success: true });
});

router.post("/employees/:id/request-confirmation", requireStaff, async (req, res) => {

  const employeeId = Number(req.params.id);

  if (!Number.isInteger(employeeId)) {
    return res.status(400).json({
      code: "INVALID_EMPLOYEE", message: "Invalid employee"
    });
  }

  const employee = await prisma.employee.findUnique({
    where: {
      id: employeeId
    },
    select: {
      id: true,
      name: true
    }
  });

  if (!employee) {
    return res.status(404).json({
      code: "EMPLOYEE_NOT_FOUND", message: "Employee not found"
    });
  }

  // The configured window, not the hardcoded default: the database backstop and
  // GET /activities/pending-confirmation both judge the answer by that setting,
  // so a different in-process timer would disagree with them.
  const { confirmationTimeoutSeconds } = await getWorkdayConfig();
  const sent = sendConfirmationRequest(employeeId, confirmationTimeoutSeconds * 1000, "admin");

  if (!sent) {
    return res.status(400).json({
      code: "EMPLOYEE_OFFLINE", message: "That employee is not connected."
    });
  }

  // Stamped for the same reason the recurring check stamps it: this IS a
  // prompt, so it starts an answer window the check must not talk over with a
  // second one, and the timeout stays resolvable from the database if the
  // in-process timer is lost to a restart.
  await prisma.employee.update({
    where: { id: employeeId },
    data: { lastPromptedAt: new Date() }
  });

  res.json({
    success: true
  });

});

router.post("/employees/:id/status", requireAdmin, async (req, res) => {
  const employeeId = Number(req.params.id);

  if (!Number.isInteger(employeeId)) {
    return res.status(400).json({
      code: "INVALID_EMPLOYEE", message: "Invalid employee",
    });
  }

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

  // The schema is shared with /activities/status, so this route also receives
  // taskId. It is validated against the TARGET employee: without that an admin
  // could book anyone's time against a task they do not take part in, and would
  // also store the taskId without its title snapshot.
  // `enforce: false`: fixing someone else's status must not be blocked by that
  // person's pending tasks.
  let task;
  try {
    task = await resolveWorkingTask({
      employeeId,
      status: parsed.data.status,
      detail: parsed.data.detail,
      taskId: parsed.data.taskId,
      checklistItemIds: parsed.data.checklistItemIds,
      enforce: false,
      now,
    });
  } catch (error) {
    if (error instanceof WorkingTaskError) {
      return res.status(400).json({ code: error.code, message: error.message });
    }
    throw error;
  }

  const employee = await prisma.$transaction(async (tx) => {
    await tx.activityHistory.updateMany({
      where: { employeeId, endedAt: null },
      data: { endedAt: now },
    });

    await tx.activityHistory.create({
      data: {
        employeeId,
        status: parsed.data.status,
        detail: parsed.data.detail,
        startedAt: now,
        taskId: task.taskId,
        taskTitle: task.taskTitle,
        checklistItems: checklistItemsCreate(task),
      },
    });

    return tx.employee.update({
      where: { id: employeeId },
      // Same fresh activity check as POST /activities/status: without it a
      // stale unanswered question disconnects the person on the next tick.
      // An admin sets no session length: a freelancer put to Working here is
      // open-ended, and any other status ends their session.
      data: {
        currentStatus: parsed.data.status,
        statusSince: now,
        missedChecks: 0,
        lastPromptedAt: now,
        lastConfirmedAt: now,
        sessionEndsAt: null,
      },
      select: {
        id: true,
        employeeNumber: true,
        name: true,
        currentStatus: true,
        statusSince: true,
      },
    });
  });

  cancelConfirmation(employeeId);
  emitStatusChanged(employee);
  res.json({ success: true, employee });
});


router.delete("/employees/:id", requireAdmin, async (req, res) => {
  const id = Number(req.params.id);

  if (!Number.isInteger(id)) {
    return res.status(400).json({
      code: "INVALID_EMPLOYEE", message: "Invalid employee",
    });
  }

  if (id === req.auth!.employeeId) {
    return res.status(400).json({
      code: "CANNOT_DELETE_SELF", message: "You cannot delete your own administrator account",
    });
  }

  const employee = await prisma.employee.findUnique({
    where: { id },
    select: { id: true, role: true },
  });

  if (!employee) {
    return res.status(404).json({
      code: "EMPLOYEE_NOT_FOUND", message: "Employee not found",
    });
  }

  // Same reason as the role change: with no admins there is no way to recover
  // administration from inside the app.
  if (employee.role === Role.ADMIN) {
    const admins = await prisma.employee.count({ where: { role: Role.ADMIN, active: true } });
    if (admins <= 1) {
      return res
        .status(400)
        .json({ code: "LAST_ADMIN_DELETE", message: "You cannot delete the last active administrator" });
    }
  }

  await prisma.$transaction(async (tx) => {
    await tx.activityHistory.deleteMany({
      where: { employeeId: id },
    });
    await tx.employee.delete({
      where: { id },
    });
  });

  disconnectEmployee(id);
  emitAccountsChanged();

  res.json({
    success: true,
  });
});

router.get("/report.pdf", requireStaff, async (req, res) => {
  const employeeId = req.query.employeeId;

  const period = req.query.period as string | undefined;
  const fromDay = req.query.from as string | undefined;
  const toDay = req.query.to as string | undefined;

  // Day boundaries are local midnights in the team's timezone, not the
  // server's (Render runs in UTC). `to` is exclusive.
  const config = await getWorkdayConfig();
  const today = zonedNow(config.timezone).day;
  let from: Date | undefined;
  let to: Date | undefined;
  if (period === "today") from = zonedMidnight(today, config.timezone);
  if (period === "last7") from = zonedMidnight(addDays(today, -6), config.timezone);
  if (fromDay && toDay) {
    if (!isCalendarDay(fromDay) || !isCalendarDay(toDay)) {
      return res.status(400).json({ code: "INVALID_DATE_RANGE", message: "Invalid date range" });
    }
    from = zonedMidnight(fromDay, config.timezone);
    to = zonedMidnight(addDays(toDay, 1), config.timezone);
  }

  // Segments that OVERLAP the range: one left open from before it still
  // counts its share (clipped in the report).
  const where: Prisma.ActivityHistoryWhereInput = {
    ...visibleHistoryWhere,
    ...overlappingWhere(from, to),
  };
  if (employeeId && employeeId !== "all") {
    where.employeeId = Number(employeeId);
  }

  const rows = await prisma.activityHistory.findMany({
    where,
    include: {
      employee: {
        select: {
          employeeNumber: true,
          name: true,
          workMode: true,
        },
      },
      checklistItems: SEGMENT_ITEMS_SELECT,
    },
    orderBy: {
      startedAt: "desc",
    },
  });

  res.setHeader("Content-Type", "application/pdf");

  res.setHeader(
    "Content-Disposition",
    `inline; filename="activity-report-${new Date()
      .toISOString()
      .slice(0, 10)}.pdf"`
  );

  const doc = new PDFDocument({
    margin: 0,
    size: "A4",
  });

  doc.pipe(res);

  let periodLabel = "Full history";
  if (period === "today") periodLabel = "Today";
  if (period === "last7") periodLabel = "Last 7 days";
  if (fromDay && toDay) {
    const label = (day: string) => new Date(`${day}T12:00:00Z`).toLocaleDateString(LOCALE, { timeZone: "UTC" });
    periodLabel = `${label(fromDay)} to ${label(toDay)}`;
  }

  // The employee is looked up separately rather than from rows[0]: if during the
  // period they only had hidden records (Disconnected), rows is empty and the
  // subtitle would fall back to "Team overview" even though one employee is
  // filtered.
  const selectedEmployee = employeeId && employeeId !== "all"
    ? await prisma.employee.findUnique({
        where: { id: Number(employeeId) },
        select: { employeeNumber: true, name: true },
      })
    : undefined;

  renderActivityReport(doc, {
    title: "Activity report",
    subtitle: selectedEmployee
      ? `Employee #${selectedEmployee.employeeNumber} - ${selectedEmployee.name}`
      : "Team overview",
    periodLabel,
    from,
    to,
    timeZone: config.timezone,
    calendar: await loadWorkCalendar(),
    rows,
  });
});

/**
 * Working-day automation settings. Admin-only, and the only supported way to
 * change when the activity check and the task pause/resume run.
 *
 * Validated here rather than trusted from the row: the scheduler reads these
 * every minute, and a malformed time would otherwise silently disable a job.
 */
const workdaySettingsSchema = z
  .object({
    startTime: z
      .string()
      .refine(isValidTimeOfDay, "Start time must be HH:MM in 24-hour format"),
    endTime: z
      .string()
      .refine(isValidTimeOfDay, "End time must be HH:MM in 24-hour format"),
    // Per-weekday hours keyed "0".."6". A weekday left out uses the global
    // start and end. Each day has to start before it ends: the scheduler
    // fires the start and close jobs in that order within one local day.
    weekdaySchedule: z
      .record(
        z.string().regex(/^[0-6]$/, "Weekday keys go from 0 to 6"),
        z
          .object({
            start: z
              .string()
              .refine(isValidTimeOfDay, "Start time must be HH:MM in 24-hour format"),
            end: z
              .string()
              .refine(isValidTimeOfDay, "End time must be HH:MM in 24-hour format"),
          })
          .refine(
            (hours) => parseTimeOfDay(hours.start)! < parseTimeOfDay(hours.end)!,
            "Each day has to start before it ends"
          )
      ),
    timezone: z
      .string()
      .refine(isValidTimeZone, "That timezone is not recognised"),
    // 0 = Sunday .. 6 = Saturday. Deduplicated and sorted on the way in so the
    // stored array has one shape, and an empty one is rejected: a week with no
    // working days would silently switch the whole automation off, which is
    // what `enabled` is for.
    workingWeekdays: z
      .array(z.number().int().min(0).max(6))
      .min(1, "At least one weekday has to be a working day")
      .transform((days) => [...new Set(days)].sort((a, b) => a - b)),
    // Grace period between the end of the day and the check.
    confirmationDelayMinutes: z.number().int().min(0).max(240),
    // Floor of 30s so nobody can set a window too short to notice, ceiling of
    // an hour because the timer is in-process and would not survive longer.
    confirmationTimeoutSeconds: z.number().int().min(30).max(3600),
    // How often the check comes back while someone stays WORKING out of hours.
    // Floor of one minute because that is the scheduler's own resolution -
    // anything smaller would just round up to it; ceiling of 12 hours, past
    // which the check would not come round again before the next working day.
    recheckIntervalMinutes: z.number().int().min(1).max(720),
    enabled: z.boolean(),
    // Late-arrival allowance per half of the month, in total minutes.
    lateToleranceFirstHalfMinutes: z.number().int().min(0).max(600),
    lateToleranceSecondHalfMinutes: z.number().int().min(0).max(600),
  })
  .partial()
  .refine((value) => Object.keys(value).length > 0, {
    message: "There are no changes to apply",
  });

router.get("/workday-settings", requireAdmin, async (_req, res) => {
  const settings = await prisma.workdaySettings.upsert({
    where: { id: WORKDAY_SETTINGS_ID },
    create: { id: WORKDAY_SETTINGS_ID },
    update: {},
  });
  res.json(settings);
});

router.patch("/workday-settings", requireAdmin, async (req, res) => {
  const parsed = workdaySettingsSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      code: "VALIDATION_ERROR",
      message:
        parsed.error.issues[0]?.message ??
        "The working-day settings could not be validated",
    });
  }

  const settings = await prisma.workdaySettings.upsert({
    where: { id: WORKDAY_SETTINGS_ID },
    create: { id: WORKDAY_SETTINGS_ID, ...parsed.data },
    update: parsed.data,
  });

  // A new allowance re-judges the current month's halves, so warnings follow
  // it both ways. Earlier months keep the warnings they were given.
  if (
    parsed.data.lateToleranceFirstHalfMinutes !== undefined ||
    parsed.data.lateToleranceSecondHalfMinutes !== undefined
  ) {
    await syncLateWarningsForMonth(await currentMonth(), req.auth!.employeeId);
  }

  // No restart needed: the scheduler re-reads this row on every tick.
  res.json(settings);
});

/**
 * The calendar of dated deviations.
 *
 * Dates are "YYYY-MM-DD" strings read in the configured timezone, never
 * timestamps: a holiday is a local calendar date, and a Date would shift it a
 * day either way depending on the offset.
 */

const workdayExceptionSchema = z
  .object({
    working: z.boolean(),
    startTime: z
      .string()
      .refine(isValidTimeOfDay, "Start time must be HH:MM in 24-hour format")
      .nullable()
      .optional(),
    endTime: z
      .string()
      .refine(isValidTimeOfDay, "End time must be HH:MM in 24-hour format")
      .nullable()
      .optional(),
    label: z.string().trim().max(80).nullable().optional(),
  })
  .refine(
    (value) =>
      !value.startTime ||
      !value.endTime ||
      parseTimeOfDay(value.startTime)! < parseTimeOfDay(value.endTime)!,
    { message: "The end time must be after the start time" }
  );

/**
 * A month at a time, which is what the calendar renders. Plain string
 * comparison works because the format is zero-padded and fixed width.
 */
router.get("/workday-exceptions", requireAdmin, async (req, res) => {
  const from = String(req.query.from ?? "");
  const to = String(req.query.to ?? "");

  if (!isCalendarDay(from) || !isCalendarDay(to)) {
    return res.status(400).json({
      code: "INVALID_DATE_RANGE",
      message: "Invalid date range",
    });
  }

  const rows = await prisma.workdayException.findMany({
    where: { date: { gte: from, lte: to } },
    orderBy: { date: "asc" },
  });

  res.json(rows);
});

/** Upsert, so setting the same day twice is not an error. */
router.put("/workday-exceptions/:date", requireAdmin, async (req, res) => {
  const date = String(req.params.date);
  if (!isCalendarDay(date)) {
    return res.status(400).json({
      code: "INVALID_DATE",
      message: "The date must be a real YYYY-MM-DD day",
    });
  }

  const parsed = workdayExceptionSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      code: "VALIDATION_ERROR",
      message:
        parsed.error.issues[0]?.message ??
        "The calendar entry could not be validated",
    });
  }

  const data = {
    working: parsed.data.working,
    startTime: parsed.data.startTime ?? null,
    endTime: parsed.data.endTime ?? null,
    label: parsed.data.label ?? null,
  };

  const row = await prisma.workdayException.upsert({
    where: { date },
    create: { date, ...data },
    update: data,
  });

  res.json(row);
});

/** Clearing a day returns it to the weekly pattern. */
router.delete("/workday-exceptions/:date", requireAdmin, async (req, res) => {
  const date = String(req.params.date);
  if (!isCalendarDay(date)) {
    return res.status(400).json({
      code: "INVALID_DATE",
      message: "The date must be a real YYYY-MM-DD day",
    });
  }

  // deleteMany, not delete: clearing a day that had no entry is a no-op, not
  // a 404. The client only knows the day, not whether a row existed.
  await prisma.workdayException.deleteMany({ where: { date } });
  res.json({ success: true });
});

export default router;
