import { Router } from "express";
import { z } from "zod";
import { Prisma, TaskState } from "@prisma/client";
import PDFDocument from "pdfkit";
import prisma from "../prisma/client";
import { renderTaskReport } from "../reports/task-report";
import { loadWorkCalendar } from "../workday/work-calendar";
import { requireAdmin, requireAuth, requireTaskManagement } from "../auth/auth.middleware";
import { canManageTasks, isAdmin, isStaff } from "../auth/roles";
import type { AuthPayload } from "../auth/auth.token";
import { emitStatusChanged, emitTaskChanged, emitToEmployees } from "../realtime";
import { TASK_DETAIL_INCLUDE, TASK_INCLUDE, toTaskDto } from "./task.dto";
import {
  addChecklistItemsSchema,
  archivedTasksQuerySchema,
  changeTaskColorSchema,
  changeTaskPinSchema,
  changeTaskStateSchema,
  createCommentSchema,
  createTaskSchema,
  reorderChecklistSchema,
  reorderTasksSchema,
  restoreTaskSchema,
  setChecklistItemSchema,
  updateTaskSchema,
} from "./task-validation";
import {
  TASK_STATE_META,
  archivedTasksWhere,
  restoredArchiveAt,
  visibleTasksWhere,
} from "./task-state";
import { applyChecklistAutoComplete, diffChecklist } from "./task-checklist";
import { syncTaskProgress } from "./task-timing";
import { recordTaskEvents, taskEditEvents, type TaskEventInput } from "./task-history";
import {
  ensureTaskConversation,
  postMessage,
  syncTaskConversationMembers,
  syncTaskConversationState,
  syncTaskConversationTitle,
} from "../chat/chat.service";
import { notify } from "../notifications/notification.service";
import { LOCALE } from "../locale";

const router = Router();
router.use(requireAuth);

function parseId(value: unknown) {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

async function isParticipant(employeeId: number, taskId: number) {
  const link = await prisma.taskParticipant.findUnique({
    where: { taskId_employeeId: { taskId, employeeId } },
    select: { taskId: true },
  });
  return Boolean(link);
}

/**
 * Move and pin: whoever manages the board, or whoever takes part in the task.
 * Cannot be handled by router-level middleware because the rule depends on the
 * row.
 */
async function canMoveTask(auth: AuthPayload, taskId: number) {
  if (canManageTasks(auth.role)) return true;
  return isParticipant(auth.employeeId, taskId);
}

/**
 * Writing in the thread. Deliberately does NOT use canManageTasks: the read ACL
 * (chat/chat.access.ts) denies the thread to a TASK_MANAGER who is not a
 * participant, and letting them write into something they cannot read would be
 * incoherent - postMessage would not even echo their own message back over the
 * socket, since they are not a ConversationMember. Writing follows the chat
 * rule, not the board rule.
 */
async function canCommentOnTask(auth: AuthPayload, taskId: number) {
  if (isStaff(auth.role)) return true;
  return isParticipant(auth.employeeId, taskId);
}

/**
 * Same code and same wording from both routes that can be handed an item id that
 * is stale or belongs to another task. Shared rather than written twice: the
 * client translates on the code, and one code answering with two different
 * sentences is exactly what frontend/scripts/check-error-codes.cjs rejects.
 */
const CHECKLIST_ITEM_NOT_FOUND = {
  code: "CHECKLIST_ITEM_NOT_FOUND",
  message: "That checklist item no longer exists",
};

/**
 * Only somebody who takes part in the task can be put in charge of one of its
 * items: they would otherwise be handed work on a task whose thread they cannot
 * even read. No database constraint can say "exists in TaskParticipant for THIS
 * task", so both write routes check it.
 */
const INVALID_ASSIGNEE = {
  code: "INVALID_ASSIGNEE",
  message: "Whoever is in charge of an item has to take part in the task",
};

/**
 * A task created by anyone but an ADMIN waits for an admin's approval. Until
 * then it is off the board: only admins and its creator see it, and nobody can
 * move, pin, tick, edit or comment on it.
 */
const TASK_NOT_APPROVED = {
  code: "TASK_NOT_APPROVED",
  message: "This task is waiting for an admin's approval",
};

/**
 * A draft is an admin's task not published yet: off the board like a pending
 * one, but only admins see it - to everybody else it does not exist, hence the
 * 404 rather than a 403 - and nobody is told anything until it is activated.
 */
const DRAFT_NOT_ALLOWED = {
  code: "DRAFT_NOT_ALLOWED",
  message: "Only an admin can save a task as a draft",
};
const TASK_NOT_DRAFT = { code: "TASK_NOT_DRAFT", message: "This task is not a draft" };
const TASK_NOT_FOUND = { code: "TASK_NOT_FOUND", message: "Task not found" };

/**
 * When a task leaves the board is an admin's call, like its colour flag: the
 * people working it would otherwise be able to keep it on the board forever.
 */
const ARCHIVE_DATE_NOT_ALLOWED = {
  code: "ARCHIVE_DATE_NOT_ALLOWED",
  message: "Only an admin can set the archive date",
};

/**
 * Who sees tasks that are not approved: admins, and the creator their own
 * pending or rejected ones. Drafts are admins only, whoever created them: an
 * admin who lost the role does not keep seeing theirs.
 */
function approvalVisibleWhere(auth: AuthPayload): Prisma.TaskWhereInput {
  if (isAdmin(auth.role)) return {};
  return {
    OR: [{ approval: "APPROVED" }, { createdById: auth.employeeId, approval: { not: "DRAFT" } }],
  };
}

/** Same rule as approvalVisibleWhere, for one task already loaded. */
function canSeeTask(auth: AuthPayload, task: { approval: string; createdById: number | null }) {
  if (task.approval === "APPROVED" || isAdmin(auth.role)) return true;
  return task.approval !== "DRAFT" && task.createdById === auth.employeeId;
}

async function isApproved(taskId: number) {
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: { approval: true },
  });
  return task?.approval === "APPROVED";
}

/** Active admins, the ones asked to approve. */
async function adminIds() {
  const admins = await prisma.employee.findMany({
    where: { role: "ADMIN", active: true },
    select: { id: true },
  });
  return admins.map((admin) => admin.id);
}

/** Stops a non-existent id reaching Prisma and surfacing as a 500 (P2003). */
async function assertParticipantsExist(ids: number[]) {
  const unique = [...new Set(ids)];
  const found = await prisma.employee.count({
    where: { id: { in: unique }, active: true },
  });
  return found === unique.length;
}

router.get("/", async (req, res) => {
  const state = req.query.state ? String(req.query.state) : undefined;
  const participantId = parseId(req.query.participantId);
  // The board of one project; without it, every project (the dashboard's and
  // the maps' task pickers).
  const projectId = parseId(req.query.projectId);

  const tasks = await prisma.task.findMany({
    // CAREFUL: visibleTasksWhere and approvalVisibleWhere each contribute an
    // `OR`, which is why they sit in separate entries of `AND: [...]`: spread
    // into one object, one would silently overwrite the other.
    where: {
      AND: [
        {
          ...(state && state in TaskState ? { state: state as TaskState } : {}),
          ...(participantId ? { participants: { some: { employeeId: participantId } } } : {}),
          ...(projectId ? { projectId } : {}),
        },
        // Tasks awaiting a decision never archive out of sight.
        { OR: [...visibleTasksWhere().OR, { approval: { not: "APPROVED" } }] },
        approvalVisibleWhere(req.auth!),
      ],
    },
    include: TASK_INCLUDE,
    // Pinned first, then the order somebody dragged the cards into, then - for
    // cards never placed by hand - the old startsAt order. The frontend's
    // compareBoardOrder mirrors this; change both together.
    orderBy: [
      { pinned: "desc" },
      { boardPosition: { sort: "asc", nulls: "last" } },
      { startsAt: "asc" },
      { id: "asc" },
    ],
    take: 500,
  });

  const calendar = await loadWorkCalendar();
  res.json(tasks.map((task) => toTaskDto(task, calendar)));
});

/**
 * Drag to reorder cards inside one column. Board managers only: the order is
 * shared by everybody looking at the board, unlike moving a task, which is the
 * call of whoever works it.
 *
 * IMPORTANT: registered BEFORE "/:id" for the same reason as /report.pdf.
 */
router.patch("/order", requireTaskManagement, async (req, res) => {
  const parsed = reorderTasksSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ code: "INVALID_VALUE", message: "Invalid value" });
  }

  const { state, taskIds } = parsed.data;

  // updateMany filtered by state: a card somebody moved to another column
  // while this drag was in flight is skipped rather than handed a position in
  // a column it no longer belongs to.
  await prisma.$transaction(
    taskIds.map((id, index) =>
      prisma.task.updateMany({
        where: { id, state, approval: "APPROVED" },
        data: { boardPosition: index },
      })
    )
  );

  emitTaskChanged({ type: "reordered", state });
  res.json({ success: true });
});

/**
 * IMPORTANT: this route goes BEFORE "/:id". Express matches in registration
 * order and "/:id" would capture "report.pdf" -> parseId -> null -> 400.
 *
 * No requireAdmin: GET /tasks already returns every task to any authenticated
 * user, so the PDF is the same data with a different Content-Type.
 */
router.get("/report.pdf", async (req, res) => {
  const participantId = parseId(req.query.participantId);
  const projectId = parseId(req.query.projectId);
  const stateParam = req.query.state ? String(req.query.state) : undefined;
  const state = stateParam && stateParam in TaskState ? (stateParam as TaskState) : undefined;

  const period = req.query.period ? String(req.query.period) : "all";
  const from = req.query.from ? String(req.query.from) : undefined;
  const to = req.query.to ? String(req.query.to) : undefined;

  // visibleTasksWhere() is deliberately NOT spread in: the report includes
  // archived tasks on purpose, it is the only place they can be seen. If someone
  // added it by mistake, the ARCHIVED KPI would read 0 and give it away.
  const where: Prisma.TaskWhereInput = {
    // Not approved yet means not part of the team's work.
    approval: "APPROVED",
    ...(state ? { state } : {}),
    ...(participantId ? { participants: { some: { employeeId: participantId } } } : {}),
    ...(projectId ? { projectId } : {}),
  };

  if (period === "last30" || period === "last90") {
    const start = new Date();
    start.setDate(start.getDate() - (period === "last30" ? 30 : 90));
    where.startsAt = { gte: start };
  }
  if (period === "custom" && from && to) {
    const start = new Date(from);
    start.setHours(0, 0, 0, 0);
    const end = new Date(to);
    end.setHours(23, 59, 59, 999);
    where.startsAt = { gte: start, lte: end };
  }

  const tasks = await prisma.task.findMany({
    where,
    include: TASK_INCLUDE,
    orderBy: [{ startsAt: "asc" }, { id: "asc" }],
    take: 1000,
  });

  let periodLabel = "Historial completo";
  if (period === "last30") periodLabel = "Ultimos 30 dias";
  if (period === "last90") periodLabel = "Ultimos 90 dias";
  if (period === "custom" && from && to) {
    periodLabel = `${new Date(from).toLocaleDateString(LOCALE)} to ${new Date(to).toLocaleDateString(LOCALE)}`;
  }

  // Looked up separately rather than from tasks[0]: if the filter matches
  // nothing the list is empty and the subtitle would lie (same reason as in
  // admin.routes.ts).
  const participant = participantId
    ? await prisma.employee.findUnique({
        where: { id: participantId },
        select: { employeeNumber: true, name: true },
      })
    : null;

  let subtitle = participant
    ? `Participante #${participant.employeeNumber} - ${participant.name}`
    : "All team tasks";
  if (state) subtitle += ` - ${TASK_STATE_META[state].label}`;

  res.setHeader("Content-Type", "application/pdf");
  res.setHeader(
    "Content-Disposition",
    `inline; filename="task-report-${new Date().toISOString().slice(0, 10)}.pdf"`
  );

  const calendar = await loadWorkCalendar();
  const doc = new PDFDocument({ margin: 0, size: "A4" });
  doc.pipe(res);

  renderTaskReport(doc, {
    title: "Task report",
    subtitle,
    periodLabel,
    rows: tasks.map((task) => toTaskDto(task, calendar)),
  });
});

/**
 * The admin's archive: approved tasks that fell off the board, with the filters
 * of the archive dialog. Each filter is its own entry of `AND: [...]` because
 * archivedTasksWhere and the text search both contribute an `OR`.
 *
 * IMPORTANT: registered BEFORE "/:id", same reason as /report.pdf.
 */
router.get("/archived", requireAdmin, async (req, res) => {
  const parsed = archivedTasksQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({ code: "INVALID_VALUE", message: "Invalid value" });
  }
  const { projectId, q, state, participantId, from, to } = parsed.data;

  const filters: Prisma.TaskWhereInput[] = [{ approval: "APPROVED" }, archivedTasksWhere()];
  if (projectId) filters.push({ projectId });
  if (q) {
    // "#123" or "123" also matches by id, which is how the report names tasks.
    const id = parseId(q.replace(/^#/, ""));
    filters.push({
      OR: [
        { title: { contains: q, mode: "insensitive" } },
        { description: { contains: q, mode: "insensitive" } },
        { groupName: { contains: q, mode: "insensitive" } },
        ...(id ? [{ id }] : []),
      ],
    });
  }
  if (state) filters.push({ state });
  if (participantId) filters.push({ participants: { some: { employeeId: participantId } } });
  // Local midnight to local end of day, like the custom period of /report.pdf.
  if (from) filters.push({ endsAt: { gte: new Date(`${from}T00:00:00`) } });
  if (to) filters.push({ endsAt: { lte: new Date(`${to}T23:59:59.999`) } });

  const tasks = await prisma.task.findMany({
    where: { AND: filters },
    include: TASK_INCLUDE,
    orderBy: [{ endsAt: "desc" }, { id: "desc" }],
    take: 500,
  });

  const calendar = await loadWorkCalendar();
  res.json(tasks.map((task) => toTaskDto(task, calendar)));
});

// No archive filter on purpose: this is the recovery path. The report gives you
// the #id of an archived task, which you then open with /tasks?task=id.
router.get("/:id", async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ code: "INVALID_ID", message: "Invalid identifier" });

  const task = await prisma.task.findUnique({
    where: { id },
    include: TASK_DETAIL_INCLUDE,
  });
  if (!task) return res.status(404).json({ code: "TASK_NOT_FOUND", message: "Task not found" });
  if (!canSeeTask(req.auth!, task)) return res.status(404).json(TASK_NOT_FOUND);

  res.json(toTaskDto(task, await loadWorkCalendar()));
});

/**
 * Anyone can create a task. An ADMIN's goes straight to the board; anybody
 * else's waits PENDING for an admin, and only on approval does it start its
 * clock, open its chat and tell its participants.
 */
/**
 * Who did it, for the text of a notification. Read at write time, like every
 * other name a notification carries: the row is a snapshot and has to stay
 * readable once the account is renamed or deleted.
 */
async function actorName(employeeId: number) {
  const actor = await prisma.employee.findUnique({ where: { id: employeeId }, select: { name: true } });
  return actor?.name ?? "Someone";
}

/**
 * The TASK_STATE text, signed: the people on a task want to know WHO moved it,
 * not only that it moved. `byChecklist` = it reached Done because the actor
 * ticked its last checklist item rather than by dragging it.
 */
async function movedBody(actorId: number, title: string, state: TaskState, byChecklist = false) {
  const name = await actorName(actorId);
  const label = TASK_STATE_META[state].label;
  return byChecklist
    ? `${name} ticked the last item of "${title}" and it moved to ${label}`
    : `${name} moved "${title}" to ${label}`;
}

router.post("/", async (req, res) => {
  const parsed = createTaskSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      code: "INVALID_TASK",
      message: parsed.error.issues[0]?.message ?? "The task could not be validated",
    });
  }

  if (!(await assertParticipantsExist(parsed.data.participantIds))) {
    return res
      .status(400)
      .json({ code: "INVALID_PARTICIPANT", message: "One of the participants does not exist or is inactive" });
  }

  const project = await prisma.project.findUnique({
    where: { id: parsed.data.projectId },
    select: { id: true },
  });
  if (!project) return res.status(404).json({ code: "PROJECT_NOT_FOUND", message: "Project not found" });

  const participantIds = [...new Set(parsed.data.participantIds)];

  if (
    parsed.data.checklist.some((item) =>
      item.assigneeIds.some((employeeId) => !participantIds.includes(employeeId))
    )
  ) {
    return res.status(400).json(INVALID_ASSIGNEE);
  }

  const needsApproval = !isAdmin(req.auth!.role);
  if (parsed.data.archiveAt && needsApproval) return res.status(403).json(ARCHIVE_DATE_NOT_ALLOWED);
  if (parsed.data.draft && needsApproval) return res.status(403).json(DRAFT_NOT_ALLOWED);
  const draft = parsed.data.draft;
  const approval = draft ? "DRAFT" : needsApproval ? "PENDING" : "APPROVED";

  // A transaction because the conversation needs the task id for its key.
  const task = await prisma.$transaction(async (tx) => {
    const created = await tx.task.create({
      data: {
        projectId: project.id,
        title: parsed.data.title,
        description: parsed.data.description,
        groupName: parsed.data.groupName ?? null,
        state: parsed.data.state,
        startsAt: parsed.data.startsAt,
        endsAt: parsed.data.endsAt,
        createdById: req.auth!.employeeId,
        approval,
        autoCompleteOnChecklist: parsed.data.autoCompleteOnChecklist,
        archiveAt: parsed.data.archiveAt ?? null,
        participants: {
          create: participantIds.map((employeeId) => ({ employeeId })),
        },
        // The array's index is the position: the order the author typed is the
        // order the list is read back in.
        checklist: {
          create: parsed.data.checklist.map((item, index) => ({
            text: item.text,
            position: index,
            priority: item.priority ?? null,
            label: item.label ?? null,
            description: item.description ?? null,
            assignees: {
              create: item.assigneeIds.map((employeeId) => ({ employeeId })),
            },
          })),
        },
      },
      select: { id: true, title: true, state: true },
    });
    await recordTaskEvents(tx, created.id, req.auth!.employeeId, [
      { type: "CREATED" },
      ...participantIds.map((targetId): TaskEventInput => ({ type: "PARTICIPANT_ADDED", targetId })),
      ...parsed.data.checklist.flatMap((item): TaskEventInput[] => [
        { type: "ITEM_CREATED", itemText: item.text },
        ...(item.priority
          ? [{ type: "ITEM_PRIORITY", itemText: item.text, detail: item.priority } as TaskEventInput]
          : []),
        ...(item.label
          ? [{ type: "ITEM_LABEL", itemText: item.text, detail: item.label } as TaskEventInput]
          : []),
        ...(item.description
          ? [{ type: "ITEM_DESCRIPTION", itemText: item.text, detail: "set" } as TaskEventInput]
          : []),
        ...item.assigneeIds.map((targetId): TaskEventInput => ({
          type: "ITEM_ASSIGNED",
          itemText: item.text,
          targetId,
        })),
      ]),
    ]);
    // A pending task or a draft gets its clock and chat when it goes live.
    if (approval === "APPROVED") {
      // Created straight into IN_PROGRESS: the clock starts now.
      await syncTaskProgress(tx, created.id, null, created.state);
      await ensureTaskConversation(tx, created, participantIds);
    }

    return tx.task.findUniqueOrThrow({ where: { id: created.id }, include: TASK_INCLUDE });
  });

  emitTaskChanged({ type: "created", taskId: task.id });
  if (draft) {
    // Nobody is told about a draft: the participants hear of it on activation.
  } else if (needsApproval) {
    await notify({
      recipientIds: await adminIds(),
      actorId: req.auth!.employeeId,
      type: "TASK_APPROVAL_REQUEST",
      title: task.title,
      body: `${task.createdBy?.name ?? "Someone"} created "${task.title}" and it needs your approval`,
      taskId: task.id,
    });
  } else {
    await notify({
      recipientIds: participantIds,
      actorId: req.auth!.employeeId,
      type: "TASK_ADDED",
      title: task.title,
      body: `You were added to task "${task.title}"`,
      taskId: task.id,
    });
  }

  res.status(201).json(toTaskDto(task, await loadWorkCalendar()));
});

/**
 * Puts a draft on the board. Does what creating it live would have done:
 * starts the clock if it is in progress, opens its chat and tells the
 * participants - the first they hear of it.
 */
router.post("/:id/activate", requireAdmin, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ code: "INVALID_ID", message: "Invalid identifier" });

  const current = await prisma.task.findUnique({
    where: { id },
    select: {
      id: true,
      title: true,
      state: true,
      approval: true,
      participants: { select: { employeeId: true } },
    },
  });
  if (!current) return res.status(404).json(TASK_NOT_FOUND);
  if (current.approval !== "DRAFT") return res.status(409).json(TASK_NOT_DRAFT);

  const participantIds = current.participants.map((link) => link.employeeId);
  const task = await prisma.$transaction(async (tx) => {
    // Conditional on still being a draft: two admins activating at once must
    // not open two clocks.
    const { count } = await tx.task.updateMany({
      where: { id, approval: "DRAFT" },
      data: { approval: "APPROVED", boardPosition: null },
    });
    if (count === 0) return null;
    await recordTaskEvents(tx, id, req.auth!.employeeId, [{ type: "ACTIVATED" }]);
    await syncTaskProgress(tx, id, null, current.state);
    await ensureTaskConversation(tx, current, participantIds);
    return tx.task.findUniqueOrThrow({ where: { id }, include: TASK_INCLUDE });
  });
  if (!task) return res.status(409).json(TASK_NOT_DRAFT);

  emitTaskChanged({ type: "updated", taskId: id });
  await notify({
    recipientIds: participantIds,
    actorId: req.auth!.employeeId,
    type: "TASK_ADDED",
    title: task.title,
    body: `You were added to task "${task.title}"`,
    taskId: id,
  });

  res.json(toTaskDto(task, await loadWorkCalendar()));
});

const rejectTaskSchema = z.object({
  reason: z.string().trim().max(500).optional(),
});

/**
 * An admin's decision on a pending task. Approving does now what creating
 * would have done for an admin: starts the clock if it was created in
 * progress, opens its chat and tells the participants.
 */
router.post("/:id/approve", requireAdmin, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ code: "INVALID_ID", message: "Invalid identifier" });

  const current = await prisma.task.findUnique({
    where: { id },
    select: {
      id: true,
      title: true,
      state: true,
      approval: true,
      createdById: true,
      participants: { select: { employeeId: true } },
    },
  });
  if (!current) return res.status(404).json({ code: "TASK_NOT_FOUND", message: "Task not found" });
  if (current.approval === "APPROVED") {
    return res
      .status(409)
      .json({ code: "TASK_ALREADY_REVIEWED", message: "This task was already reviewed" });
  }
  // A draft goes live through /activate: it was never sent for review.
  if (current.approval === "DRAFT") {
    return res.status(409).json({ code: "TASK_IS_DRAFT", message: "This task is a draft: activate it instead" });
  }

  const participantIds = current.participants.map((link) => link.employeeId);
  const task = await prisma.$transaction(async (tx) => {
    await tx.task.update({
      where: { id },
      data: {
        approval: "APPROVED",
        reviewedById: req.auth!.employeeId,
        reviewedAt: new Date(),
        rejectReason: null,
      },
    });
    await recordTaskEvents(tx, id, req.auth!.employeeId, [{ type: "APPROVED" }]);
    await syncTaskProgress(tx, id, null, current.state);
    await ensureTaskConversation(tx, current, participantIds);
    return tx.task.findUniqueOrThrow({ where: { id }, include: TASK_INCLUDE });
  });

  emitTaskChanged({ type: "updated", taskId: id });
  await notify({
    recipientIds: participantIds,
    actorId: req.auth!.employeeId,
    type: "TASK_ADDED",
    title: task.title,
    body: `You were added to task "${task.title}"`,
    taskId: id,
  });
  if (current.createdById) {
    await notify({
      recipientIds: [current.createdById],
      actorId: req.auth!.employeeId,
      type: "TASK_APPROVED",
      title: task.title,
      body: `Your task "${task.title}" was approved`,
      taskId: id,
    });
  }

  res.json(toTaskDto(task, await loadWorkCalendar()));
});

router.post("/:id/reject", requireAdmin, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ code: "INVALID_ID", message: "Invalid identifier" });

  const parsed = rejectTaskSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({ code: "INVALID_VALUE", message: "Invalid value" });
  }

  const current = await prisma.task.findUnique({
    where: { id },
    select: { approval: true, createdById: true },
  });
  if (!current) return res.status(404).json({ code: "TASK_NOT_FOUND", message: "Task not found" });
  if (current.approval !== "PENDING") {
    return res
      .status(409)
      .json({ code: "TASK_ALREADY_REVIEWED", message: "This task was already reviewed" });
  }

  const reason = parsed.data.reason || null;
  const task = await prisma.$transaction(async (tx) => {
    const updated = await tx.task.update({
      where: { id },
      data: {
        approval: "REJECTED",
        reviewedById: req.auth!.employeeId,
        reviewedAt: new Date(),
        rejectReason: reason,
      },
      include: TASK_INCLUDE,
    });
    await recordTaskEvents(tx, id, req.auth!.employeeId, [{ type: "REJECTED", detail: reason }]);
    return updated;
  });

  emitTaskChanged({ type: "updated", taskId: id });
  if (current.createdById) {
    await notify({
      recipientIds: [current.createdById],
      actorId: req.auth!.employeeId,
      type: "TASK_REJECTED",
      title: task.title,
      body: `Your task "${task.title}" was rejected${reason ? `: ${reason.slice(0, 200)}` : ""}`,
      taskId: id,
    });
  }

  res.json(toTaskDto(task, await loadWorkCalendar()));
});

router.patch("/:id", requireTaskManagement, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ code: "INVALID_ID", message: "Invalid identifier" });

  const parsed = updateTaskSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      code: "INVALID_TASK",
      message: parsed.error.issues[0]?.message ?? "The task could not be validated",
    });
  }

  const current = await prisma.task.findUnique({
    where: { id },
    select: {
      title: true,
      description: true,
      groupName: true,
      state: true,
      startsAt: true,
      endsAt: true,
      archiveAt: true,
      // The previous set, so additions and removals can be computed instead of
      // blindly replacing.
      participants: { select: { employeeId: true } },
      autoCompleteOnChecklist: true,
      // Same reason as the participants above, and with more at stake: the
      // previous items are what lets `done` survive an edit of the title.
      checklist: {
        select: {
          id: true,
          text: true,
          position: true,
          priority: true,
          label: true,
          description: true,
          assignees: { select: { employeeId: true } },
        },
      },
      approval: true,
    },
  });
  if (!current) return res.status(404).json({ code: "TASK_NOT_FOUND", message: "Task not found" });
  // A draft is edited freely by admins - that is what it is for - and does not
  // exist for anybody else.
  const isDraft = current.approval === "DRAFT";
  if (isDraft && !isAdmin(req.auth!.role)) return res.status(404).json(TASK_NOT_FOUND);
  if (!isDraft && current.approval !== "APPROVED") return res.status(409).json(TASK_NOT_APPROVED);

  const startsAt = parsed.data.startsAt ?? current.startsAt;
  const endsAt = parsed.data.endsAt ?? current.endsAt;
  if (endsAt <= startsAt) {
    return res
      .status(400)
      .json({ code: "INVALID_DATE_ORDER", message: "The end date must be after the start date" });
  }

  if (parsed.data.archiveAt !== undefined && !isAdmin(req.auth!.role)) {
    return res.status(403).json(ARCHIVE_DATE_NOT_ALLOWED);
  }
  if (parsed.data.archiveAt && parsed.data.archiveAt <= endsAt) {
    return res
      .status(400)
      .json({ code: "INVALID_ARCHIVE_DATE", message: "The archive date must be after the end date" });
  }
  // Moving the end past a date that was not touched in this request (typically
  // the one a restore set) would archive the task before it is over: it goes
  // back to the default, 14 days after the new end, instead.
  const archiveAt =
    parsed.data.archiveAt !== undefined
      ? parsed.data.archiveAt
      : current.archiveAt && current.archiveAt <= endsAt
        ? null
        : undefined;

  if (
    parsed.data.participantIds &&
    !(await assertParticipantsExist(parsed.data.participantIds))
  ) {
    return res
      .status(400)
      .json({ code: "INVALID_PARTICIPANT", message: "One of the participants does not exist or is inactive" });
  }

  // Participant diff. Besides allowing only the changed people to be notified,
  // it fixes a visible bug: the blind deleteMany+createMany rewrote everyone's
  // addedAt, and TASK_INCLUDE orders by addedAt, so the avatars on the card
  // reshuffled themselves every time an admin edited the title.
  const previous = new Set(current.participants.map((p) => p.employeeId));
  const next = parsed.data.participantIds
    ? new Set([...new Set(parsed.data.participantIds)])
    : null;
  const added = next ? [...next].filter((employeeId) => !previous.has(employeeId)) : [];
  const removed = next ? [...previous].filter((employeeId) => !next.has(employeeId)) : [];
  const stateChanged = Boolean(parsed.data.state && parsed.data.state !== current.state);
  const currentAssignees = new Map(
    current.checklist.map((item) => [item.id, item.assignees.map((link) => link.employeeId)])
  );

  // Checklist diff, keyed by item id and for the same reason as the participant
  // one above - except a blind rewrite here would not merely reshuffle an order,
  // it would UNTICK every box each time somebody fixed a typo in the title. The
  // arithmetic itself lives in diffChecklist, where it is unit tested.
  const nextChecklist = parsed.data.checklist ?? null;
  const checklistDiff = nextChecklist ? diffChecklist(current.checklist, nextChecklist) : null;

  // Checked against the participants the task will have AFTER this request and
  // not the ones it has now: one save can add somebody and put them in charge of
  // an item at the same time.
  const finalParticipants = next ?? previous;
  if (checklistDiff?.assigneeIds.some((employeeId) => !finalParticipants.has(employeeId))) {
    return res.status(400).json(INVALID_ASSIGNEE);
  }

  if (checklistDiff?.unknownIds.length) {
    // An id from another task, or one deleted by somebody else while this form
    // was open. Refused rather than silently created as a new item: the caller
    // asked to edit a specific row and that row is not there.
    return res.status(400).json(CHECKLIST_ITEM_NOT_FOUND);
  }

  const history = taskEditEvents({
    current,
    next: parsed.data,
    added,
    removed,
    checklistDiff,
  });

  const { task, autoCompleted } = await prisma.$transaction(async (tx) => {
    await recordTaskEvents(tx, id, req.auth!.employeeId, history);
    await tx.task.update({
      where: { id },
      data: {
        title: parsed.data.title,
        description: parsed.data.description,
        groupName: parsed.data.groupName,
        state: parsed.data.state,
        startsAt: parsed.data.startsAt,
        endsAt: parsed.data.endsAt,
        autoCompleteOnChecklist: parsed.data.autoCompleteOnChecklist,
        archiveAt,
        // A new column: the old manual position meant nothing there.
        ...(stateChanged ? { boardPosition: null } : {}),
      },
    });
    // A draft has no clock yet: activating it starts one in whatever state it is.
    if (stateChanged && !isDraft) await syncTaskProgress(tx, id, current.state, parsed.data.state!);

    if (removed.length) {
      await tx.taskParticipant.deleteMany({
        where: { taskId: id, employeeId: { in: removed } },
      });
    }
    if (added.length) {
      await tx.taskParticipant.createMany({
        data: added.map((employeeId) => ({ taskId: id, employeeId })),
        skipDuplicates: true,
      });
    }
    // Somebody dropped from the task cannot stay in charge of its items. Runs on
    // every request that removes a participant, not only the ones that happen to
    // send a checklist too - otherwise editing only the participants would leave
    // an item assigned to somebody who is no longer on the task.
    if (removed.length) {
      await tx.taskChecklistAssignee.deleteMany({
        where: { employeeId: { in: removed }, item: { taskId: id } },
      });
    }

    await syncTaskConversationMembers(tx, id, added, removed);

    // The title is snapshotted before the task can be deleted.
    if (parsed.data.title && parsed.data.title !== current.title) {
      await syncTaskConversationTitle(tx, id, parsed.data.title);
    }
    // This route can change the state too, not only PATCH /:id/state.
    if (parsed.data.state) {
      await syncTaskConversationState(tx, id, parsed.data.state);
    }

    if (checklistDiff) {
      if (checklistDiff.deletedIds.length) {
        await tx.taskChecklistItem.deleteMany({
          where: { id: { in: checklistDiff.deletedIds } },
        });
      }
      // Sequential rather than a Promise.all: these run on the transaction's
      // single connection, and firing them in parallel only queues them anyway.
      // `done` is deliberately never in an update: that is the whole point.
      for (const item of checklistDiff.updates) {
        await tx.taskChecklistItem.update({
          where: { id: item.id },
          // priority/label/description undefined = the client did not send one:
          // Prisma leaves it.
          data: {
            text: item.text,
            position: item.position,
            priority: item.priority,
            label: item.label,
            description: item.description,
          },
        });

        // The assignee set is only touched when it actually changed, so the
        // ones that stay keep their addedAt - which is the order they are shown
        // in, same lesson as the participants above.
        const before = currentAssignees.get(item.id) ?? [];
        const dropped = before.filter((employeeId) => !item.assigneeIds.includes(employeeId));
        const joined = item.assigneeIds.filter((employeeId) => !before.includes(employeeId));
        if (dropped.length) {
          await tx.taskChecklistAssignee.deleteMany({
            where: { itemId: item.id, employeeId: { in: dropped } },
          });
        }
        if (joined.length) {
          await tx.taskChecklistAssignee.createMany({
            data: joined.map((employeeId) => ({ itemId: item.id, employeeId })),
            skipDuplicates: true,
          });
        }
      }
      for (const item of checklistDiff.creates) {
        await tx.taskChecklistItem.create({
          data: {
            taskId: id,
            text: item.text,
            position: item.position,
            priority: item.priority,
            label: item.label,
            description: item.description,
            assignees: {
              create: item.assigneeIds.map((employeeId) => ({ employeeId })),
            },
          },
        });
      }
    }

    // Editing the list can complete it too: deleting the only item that was
    // still open, or turning the switch on over one that was already ticked.
    //
    // Skipped entirely when the same request also set a state by hand. A manager
    // who drags a fully-ticked task back to In progress in the edit dialog means
    // it, and having the rule pull it straight back to Done would make that
    // control look broken.
    const autoCompleted =
      !isDraft &&
      !parsed.data.state &&
      (nextChecklist || parsed.data.autoCompleteOnChecklist !== undefined)
        ? await applyChecklistAutoComplete(tx, id)
        : false;
    if (autoCompleted) await recordTaskEvents(tx, id, null, [{ type: "AUTO_COMPLETED" }]);

    // Re-read AFTER all of it: the DTO would otherwise return the stale state.
    return {
      task: await tx.task.findUniqueOrThrow({ where: { id }, include: TASK_INCLUDE }),
      autoCompleted,
    };
  });

  emitTaskChanged({ type: "updated", taskId: id });

  // Editing a draft tells nobody anything: activation is the moment they hear.
  if (isDraft) return res.json(toTaskDto(task, await loadWorkCalendar()));

  const actorId = req.auth!.employeeId;
  await notify({
    recipientIds: added,
    actorId,
    type: "TASK_ADDED",
    title: task.title,
    body: `You were added to task "${task.title}"`,
    taskId: id,
  });
  await notify({
    recipientIds: removed,
    actorId,
    type: "TASK_REMOVED",
    title: task.title,
    body: `You were removed from task "${task.title}"`,
    taskId: id,
  });
  if (stateChanged || autoCompleted) {
    await notify({
      recipientIds: task.participants.map((link) => link.employee.id),
      actorId,
      type: "TASK_STATE",
      title: task.title,
      body: await movedBody(actorId, task.title, task.state, autoCompleted && !stateChanged),
      taskId: id,
    });
  }

  res.json(toTaskDto(task, await loadWorkCalendar()));
});

router.patch("/:id/state", async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ code: "INVALID_ID", message: "Invalid identifier" });

  const parsed = changeTaskStateSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      code: "INVALID_STATE",
      message: parsed.error.issues[0]?.message ?? "Invalid state",
    });
  }

  const exists = await prisma.task.findUnique({
    where: { id },
    select: { id: true, state: true, approval: true },
  });
  if (!exists) return res.status(404).json({ code: "TASK_NOT_FOUND", message: "Task not found" });
  if (exists.approval !== "APPROVED") return res.status(409).json(TASK_NOT_APPROVED);

  if (!(await canMoveTask(req.auth!, id))) {
    return res
      .status(403)
      .json({ code: "MOVE_NOT_ALLOWED", message: "Only participants can move this task" });
  }

  const task = await prisma.$transaction(async (tx) => {
    await tx.task.update({
      where: { id },
      data: {
        state: parsed.data.state,
        // Lands at the bottom of its new column; a manager's drop at a specific
        // spot follows up with PATCH /order.
        ...(parsed.data.state !== exists.state ? { boardPosition: null } : {}),
      },
    });
    if (parsed.data.state !== exists.state) {
      await recordTaskEvents(tx, id, req.auth!.employeeId, [
        { type: "STATE_CHANGED", detail: parsed.data.state },
      ]);
    }
    // Real time taken: counted only while the task sits in IN_PROGRESS.
    await syncTaskProgress(tx, id, exists.state, parsed.data.state);
    // The task chat closes on DONE and reopens when moved back.
    await syncTaskConversationState(tx, id, parsed.data.state);
    // Re-read AFTER the sync: otherwise the DTO returns the stale chatClosed.
    return tx.task.findUniqueOrThrow({ where: { id }, include: TASK_INCLUDE });
  });

  emitTaskChanged({ type: "moved", taskId: id, state: task.state });
  await notify({
    recipientIds: task.participants.map((link) => link.employee.id),
    actorId: req.auth!.employeeId,
    type: "TASK_STATE",
    title: task.title,
    body: await movedBody(req.auth!.employeeId, task.title, task.state),
    taskId: id,
  });

  res.json(toTaskDto(task, await loadWorkCalendar()));
});

/**
 * Brings an archived task back to the board, in the column the admin picked,
 * for another 14 days. Moves it the way PATCH /:id/state does, so the clock
 * and the task chat follow the new state.
 */
router.post("/:id/restore", requireAdmin, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ code: "INVALID_ID", message: "Invalid identifier" });

  const parsed = restoreTaskSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ code: "INVALID_STATE", message: "Invalid state" });
  }

  const exists = await prisma.task.findUnique({
    where: { id },
    select: { id: true, state: true, approval: true },
  });
  if (!exists) return res.status(404).json({ code: "TASK_NOT_FOUND", message: "Task not found" });
  if (exists.approval !== "APPROVED") return res.status(409).json(TASK_NOT_APPROVED);

  const archived = await prisma.task.count({ where: { id, ...archivedTasksWhere() } });
  if (!archived) {
    return res
      .status(409)
      .json({ code: "TASK_NOT_ARCHIVED", message: "This task is already on the board" });
  }

  const { state } = parsed.data;
  const task = await prisma.$transaction(async (tx) => {
    await tx.task.update({
      where: { id },
      data: {
        state,
        archiveAt: restoredArchiveAt(),
        // Its old manual position is long stale: bottom of the column.
        boardPosition: null,
      },
    });
    await recordTaskEvents(tx, id, req.auth!.employeeId, [{ type: "RESTORED", detail: state }]);
    await syncTaskProgress(tx, id, exists.state, state);
    await syncTaskConversationState(tx, id, state);
    return tx.task.findUniqueOrThrow({ where: { id }, include: TASK_INCLUDE });
  });

  emitTaskChanged({ type: "restored", taskId: id, state: task.state });
  await notify({
    recipientIds: task.participants.map((link) => link.employee.id),
    actorId: req.auth!.employeeId,
    type: "TASK_STATE",
    title: task.title,
    body: `${await actorName(req.auth!.employeeId)} brought "${task.title}" back to the board in ${TASK_STATE_META[task.state].label}`,
    taskId: id,
  });

  res.json(toTaskDto(task, await loadWorkCalendar()));
});

/**
 * Pinning a task exempts it from the 14-day archiving and sends it to the top
 * of its column. Same permission as moving (canMoveTask): it is a decision for
 * whoever works the task, and it avoids inventing a third permission rule.
 */
router.patch("/:id/pin", async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ code: "INVALID_ID", message: "Invalid identifier" });

  const parsed = changeTaskPinSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ code: "INVALID_VALUE", message: "Invalid value" });
  }

  const exists = await prisma.task.findUnique({
    where: { id },
    select: { id: true, pinned: true },
  });
  if (!exists) return res.status(404).json({ code: "TASK_NOT_FOUND", message: "Task not found" });

  if (!(await isApproved(id))) return res.status(409).json(TASK_NOT_APPROVED);

  if (!(await canMoveTask(req.auth!, id))) {
    return res
      .status(403)
      .json({ code: "PIN_NOT_ALLOWED", message: "Only participants can pin this task" });
  }

  const task = await prisma.$transaction(async (tx) => {
    if (parsed.data.pinned !== exists.pinned) {
      await recordTaskEvents(tx, id, req.auth!.employeeId, [
        { type: parsed.data.pinned ? "PINNED" : "UNPINNED" },
      ]);
    }
    return tx.task.update({
      where: { id },
      data: { pinned: parsed.data.pinned },
      include: TASK_INCLUDE,
    });
  });

  emitTaskChanged({ type: "pinned", taskId: id, pinned: task.pinned });
  res.json(toTaskDto(task, await loadWorkCalendar()));
});

/**
 * The colour flag (RED = critical, GREEN = all good...). ADMIN only, a tighter
 * rule than editing the task: the flag is a judgement on how the work is going,
 * made by whoever answers for it, not by the people doing it.
 */
router.patch("/:id/color", requireAdmin, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ code: "INVALID_ID", message: "Invalid identifier" });

  const parsed = changeTaskColorSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ code: "INVALID_VALUE", message: "Invalid value" });
  }

  const exists = await prisma.task.findUnique({
    where: { id },
    select: { id: true, color: true },
  });
  if (!exists) return res.status(404).json({ code: "TASK_NOT_FOUND", message: "Task not found" });

  const task = await prisma.$transaction(async (tx) => {
    if (parsed.data.color !== exists.color) {
      await recordTaskEvents(tx, id, req.auth!.employeeId, [
        { type: "COLOR_CHANGED", detail: parsed.data.color },
      ]);
    }
    return tx.task.update({
      where: { id },
      data: { color: parsed.data.color },
      include: TASK_INCLUDE,
    });
  });

  emitTaskChanged({ type: "updated", taskId: id });
  res.json(toTaskDto(task, await loadWorkCalendar()));
});

/**
 * Drag to reorder the checklist from the detail view, without opening the edit
 * form. Board managers only, like every other change to the list itself.
 */
router.put("/:id/checklist/order", requireTaskManagement, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ code: "INVALID_ID", message: "Invalid identifier" });

  const parsed = reorderChecklistSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ code: "INVALID_VALUE", message: "Invalid value" });
  }

  const owner = await prisma.task.findUnique({
    where: { id },
    select: { checklist: { select: { id: true } } },
  });
  if (!owner) return res.status(404).json({ code: "TASK_NOT_FOUND", message: "Task not found" });
  const current = owner.checklist;

  // Exactly the task's items, each once: an item somebody added or deleted
  // while this view was open would otherwise end up with no position, or a
  // duplicated one.
  const currentIds = new Set(current.map((item) => item.id));
  const { itemIds } = parsed.data;
  if (
    itemIds.length !== currentIds.size ||
    new Set(itemIds).size !== itemIds.length ||
    itemIds.some((itemId) => !currentIds.has(itemId))
  ) {
    return res.status(409).json(CHECKLIST_ITEM_NOT_FOUND);
  }

  await prisma.$transaction(
    itemIds.map((itemId, position) =>
      prisma.taskChecklistItem.update({ where: { id: itemId }, data: { position } })
    )
  );

  const task = await prisma.task.findUniqueOrThrow({ where: { id }, include: TASK_INCLUDE });

  emitTaskChanged({ type: "checklist", taskId: id });
  res.json(toTaskDto(task, await loadWorkCalendar()));
});

/**
 * Appending items to a task's checklist. PATCH /:id edits the list by taking it
 * whole, which suits the edit dialog; a client that only wants to add something
 * (the Claude Code skill, a quick-add box) would otherwise have to read the task
 * and send every item back, and an item somebody added in between would be
 * deleted. Same permission as editing the list: board managers.
 */
router.post("/:id/checklist", requireTaskManagement, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ code: "INVALID_ID", message: "Invalid identifier" });

  const parsed = addChecklistItemsSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      code: "INVALID_CHECKLIST",
      message: parsed.error.issues[0]?.message ?? "Invalid checklist items",
    });
  }
  const { items } = parsed.data;

  const owner = await prisma.task.findUnique({
    where: { id },
    select: { participants: { select: { employeeId: true } } },
  });
  if (!owner) return res.status(404).json({ code: "TASK_NOT_FOUND", message: "Task not found" });

  const participants = new Set(owner.participants.map((link) => link.employeeId));
  if (items.some((item) => item.assigneeIds.some((employeeId) => !participants.has(employeeId)))) {
    return res.status(400).json(INVALID_ASSIGNEE);
  }

  const task = await prisma.$transaction(async (tx) => {
    // Read inside the transaction so two quick adds do not both take the same
    // position; positions are not unique, but the order should still be the
    // order the items arrived in.
    const last = await tx.taskChecklistItem.aggregate({ where: { taskId: id }, _max: { position: true } });
    const start = (last._max.position ?? -1) + 1;
    for (const [index, item] of items.entries()) {
      await tx.taskChecklistItem.create({
        data: {
          taskId: id,
          text: item.text,
          position: start + index,
          priority: item.priority ?? null,
          label: item.label ?? null,
          description: item.description ?? null,
          assignees: { create: item.assigneeIds.map((employeeId) => ({ employeeId })) },
        },
      });
    }
    await recordTaskEvents(
      tx,
      id,
      req.auth!.employeeId,
      items.flatMap((item): TaskEventInput[] => [
        { type: "ITEM_CREATED", itemText: item.text },
        ...(item.priority ? [{ type: "ITEM_PRIORITY", itemText: item.text, detail: item.priority } as TaskEventInput] : []),
        ...(item.label ? [{ type: "ITEM_LABEL", itemText: item.text, detail: item.label } as TaskEventInput] : []),
        ...(item.description ? [{ type: "ITEM_DESCRIPTION", itemText: item.text, detail: "set" } as TaskEventInput] : []),
        ...item.assigneeIds.map((targetId): TaskEventInput => ({ type: "ITEM_ASSIGNED", itemText: item.text, targetId })),
      ])
    );
    return tx.task.findUniqueOrThrow({ where: { id }, include: TASK_INCLUDE });
  });

  emitTaskChanged({ type: "checklist", taskId: id });
  res.status(201).json(toTaskDto(task, await loadWorkCalendar()));
});

/**
 * Ticking one checklist item off. The only write on a task an ordinary employee
 * can make besides moving it, and it deliberately shares that permission
 * (canMoveTask): whoever is allowed to drag a task across the board is the same
 * person who is allowed to say which part of it is finished. Editing the LIST
 * itself stays with the board managers, on PATCH /:id.
 */
router.patch("/:id/checklist/:itemId", async (req, res) => {
  const id = parseId(req.params.id);
  const itemId = parseId(req.params.itemId);
  if (!id || !itemId) {
    return res.status(400).json({ code: "INVALID_ID", message: "Invalid identifier" });
  }

  const parsed = setChecklistItemSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ code: "INVALID_VALUE", message: "Invalid value" });
  }

  // Fetched with its taskId rather than by id alone: an item that exists but
  // belongs to another task must not be tickable through this task's URL, which
  // is the only place the permission was checked.
  const item = await prisma.taskChecklistItem.findUnique({
    where: { id: itemId },
    select: { id: true, taskId: true, text: true, done: true },
  });
  if (!item || item.taskId !== id) {
    return res.status(404).json(CHECKLIST_ITEM_NOT_FOUND);
  }

  if (!(await isApproved(id))) return res.status(409).json(TASK_NOT_APPROVED);

  if (!(await canMoveTask(req.auth!, id))) {
    return res
      .status(403)
      .json({ code: "CHECKLIST_NOT_ALLOWED", message: "Only participants can tick off this task's items" });
  }

  // Read for the name snapshot, which is what keeps "done by" readable once the
  // account is deleted (doneById is SetNull). Same pattern as a message author.
  const actor = await prisma.employee.findUniqueOrThrow({
    where: { id: req.auth!.employeeId },
    select: { id: true, name: true },
  });

  const { task, autoCompleted } = await prisma.$transaction(async (tx) => {
    await tx.taskChecklistItem.update({
      where: { id: itemId },
      // Unticking clears the whole record, not just the flag: the item is not
      // done any more, so there is nobody who finished it and no time it
      // happened. Leaving a stale name behind would read as a contradiction.
      data: parsed.data.done
        ? { done: true, doneAt: new Date(), doneById: actor.id, doneByName: actor.name }
        : { done: false, doneAt: null, doneById: null, doneByName: null },
    });
    if (parsed.data.done !== item.done) {
      await recordTaskEvents(tx, id, actor.id, [
        { type: parsed.data.done ? "ITEM_DONE" : "ITEM_UNDONE", itemText: item.text },
      ]);
    }

    const autoCompleted = await applyChecklistAutoComplete(tx, id);
    if (autoCompleted) await recordTaskEvents(tx, id, null, [{ type: "AUTO_COMPLETED" }]);

    // Re-read AFTER the rule has run, or the DTO would answer with the state and
    // the chatClosed the task had a moment ago.
    return {
      task: await tx.task.findUniqueOrThrow({ where: { id }, include: TASK_INCLUDE }),
      autoCompleted,
    };
  });

  emitTaskChanged({ type: "checklist", taskId: id });

  // Whoever is Working on this very item: their card has to show it finished,
  // and they are asked which item they move on to. Their segment is NOT closed
  // here - same rule as a task moving to Done, the time is theirs to end.
  if (parsed.data.done !== item.done) {
    const working = await prisma.activityHistory.findMany({
      where: { checklistItems: { some: { checklistItemId: itemId } }, endedAt: null, status: "WORKING" },
      select: { employeeId: true },
    });
    if (working.length > 0) {
      emitStatusChanged({ type: "checklist-item", itemId });
      if (parsed.data.done) {
        emitToEmployees(
          working.map((row) => row.employeeId),
          "activity:item-done",
          { taskId: id, itemId, itemText: item.text }
        );
      }
    }
  }

  if (autoCompleted) {
    // The same notification every other route into DONE sends: from the reader's
    // side nothing distinguishes a task somebody dragged there from one its own
    // last checkbox moved.
    await notify({
      recipientIds: task.participants.map((link) => link.employee.id),
      actorId: req.auth!.employeeId,
      type: "TASK_STATE",
      title: task.title,
      body: await movedBody(req.auth!.employeeId, task.title, task.state, true),
      taskId: id,
    });
  }

  res.json(toTaskDto(task, await loadWorkCalendar()));
});

/**
 * Board managers delete any task. The creator of a task that never made it to
 * the board (pending or rejected) can withdraw it too.
 */
router.delete("/:id", async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ code: "INVALID_ID", message: "Invalid identifier" });

  const exists = await prisma.task.findUnique({
    where: { id },
    select: { id: true, approval: true, createdById: true },
  });
  if (!exists) return res.status(404).json({ code: "TASK_NOT_FOUND", message: "Task not found" });
  if (!canSeeTask(req.auth!, exists)) return res.status(404).json(TASK_NOT_FOUND);

  const ownUnapproved =
    exists.approval !== "APPROVED" && exists.createdById === req.auth!.employeeId;
  if (!canManageTasks(req.auth!.role) && !ownUnapproved) {
    return res
      .status(403)
      .json({ code: "DELETE_NOT_ALLOWED", message: "You cannot delete this task" });
  }

  await prisma.$transaction(async (tx) => {
    // Close the conversation BEFORE deleting: the FK's SetNull handles taskId
    // but not closed, and an orphaned writable conversation would be a hole.
    // The title is already snapshotted.
    await tx.conversation.updateMany({ where: { taskId: id }, data: { closed: true } });
    await tx.task.delete({ where: { id } });
  });

  emitTaskChanged({ type: "deleted", taskId: id });
  res.json({ success: true });
});

/**
 * Historical alias: the task's comment thread IS the task's chat. The route and
 * the response shape ({id, body, createdAt, author}) are kept so the current
 * frontend keeps working unchanged while the chat window is built. Writes to
 * Message, exactly like POST /chat/.../messages.
 */
router.post("/:id/comments", async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ code: "INVALID_ID", message: "Invalid identifier" });

  const parsed = createCommentSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      code: "INVALID_COMMENT",
      message: parsed.error.issues[0]?.message ?? "The comment could not be validated",
    });
  }

  const task = await prisma.task.findUnique({
    where: { id },
    select: {
      id: true,
      title: true,
      state: true,
      conversation: { select: { id: true, closed: true } },
      participants: { select: { employeeId: true } },
    },
  });
  if (!task) return res.status(404).json({ code: "TASK_NOT_FOUND", message: "Task not found" });

  if (!(await isApproved(id))) return res.status(409).json(TASK_NOT_APPROVED);

  if (!(await canCommentOnTask(req.auth!, id))) {
    return res
      .status(403)
      .json({ code: "COMMENT_NOT_ALLOWED", message: "Only participants can comment on this task" });
  }

  // Tasks created before the migration or by older code: idempotent.
  const conversation =
    task.conversation ??
    (await prisma.$transaction((tx) =>
      ensureTaskConversation(
        tx,
        task,
        task.participants.map((p) => p.employeeId)
      )
    ));

  if ("closed" in conversation && conversation.closed) {
    return res
      .status(409)
      .json({ code: "CHAT_CLOSED_DONE", message: "The chat is closed because the task is done" });
  }

  const author = await prisma.employee.findUniqueOrThrow({
    where: { id: req.auth!.employeeId },
    select: { id: true, employeeNumber: true, name: true },
  });

  const message = await postMessage({
    conversationId: conversation.id,
    authorId: author.id,
    authorName: author.name,
    body: parsed.data.body,
  });

  emitTaskChanged({ type: "commented", taskId: id });
  res.status(201).json({
    id: message.id,
    body: message.body,
    createdAt: message.createdAt,
    author,
  });
});

router.delete("/:id/comments/:commentId", async (req, res) => {
  const id = parseId(req.params.id);
  const commentId = parseId(req.params.commentId);
  if (!id || !commentId) {
    return res.status(400).json({ code: "INVALID_ID", message: "Invalid identifier" });
  }

  const message = await prisma.message.findUnique({
    where: { id: commentId },
    select: { id: true, authorId: true, conversation: { select: { id: true, taskId: true } } },
  });
  if (!message || message.conversation.taskId !== id) {
    return res.status(404).json({ code: "COMMENT_NOT_FOUND", message: "Comment not found" });
  }

  const isAuthor = message.authorId === req.auth!.employeeId;
  if (!isAuthor && !isStaff(req.auth!.role)) {
    return res
      .status(403)
      .json({ code: "COMMENT_DELETE_NOT_ALLOWED", message: "Only the author or an administrator can delete the comment" });
  }

  await prisma.message.delete({ where: { id: commentId } });

  emitTaskChanged({ type: "commented", taskId: id });
  res.json({ success: true });
});

export default router;
