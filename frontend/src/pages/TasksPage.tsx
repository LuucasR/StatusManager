import { AddRounded, Inventory2Rounded, PictureAsPdfRounded } from "@mui/icons-material";
import {
  Alert,
  Box,
  Button,
  CircularProgress,
  Stack,
  Typography,
} from "@mui/material";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useOutletContext, useSearchParams } from "react-router-dom";
import { api } from "../api";
import { getApiUrl } from "../serverConfig";
import { useOnReconnect, useSocketEvent } from "../realtime/useSocketEvent";
import PdfPreviewDialog from "../components/pdf/PdfPreviewDialog";
import { usePdfPreview } from "../components/pdf/usePdfPreview";
import TaskBoard from "../components/tasks/TaskBoard";
import TaskDetailDialog from "../components/tasks/TaskDetailDialog";
import TaskFormDialog from "../components/tasks/TaskFormDialog";
import TaskReportDialog from "../components/tasks/TaskReportDialog";
import DraftTasks from "../components/tasks/DraftTasks";
import PendingApprovals from "../components/tasks/PendingApprovals";
import ArchivedTasksDialog from "../components/tasks/ArchivedTasksDialog";
import TaskFilterBar from "../components/tasks/TaskFilterBar";
import MemberItemsPanel from "../components/tasks/MemberItemsPanel";
import {
  EMPTY_TASK_FILTERS,
  filterTasks,
  hasTaskFilters,
} from "../components/tasks/taskFilter";
import {
  activateTask,
  approveTask,
  createTask,
  deleteTask,
  getTask,
  listTasks,
  moveTask,
  pinTask,
  rejectTask,
  reorderChecklist,
  reorderTasks,
  setChecklistItem,
  setTaskColor,
  updateTask,
  type TaskPayload,
} from "../components/tasks/tasksApi";
import {
  canMoveTask,
  daysUntilArchive,
  isApprovedTask,
  isDraftTask,
  type Task,
  type TaskChecklistItem,
  type TaskColor,
  type TaskParticipant,
  type TaskState,
} from "../components/tasks/types";
import type { AppOutletContext } from "../layouts/AppLayout";
import { canManageTasks, isAdminRole, isStaff } from "../components/roles";
import { t, tf } from "../i18n";
import { groupNames } from "../components/tasks/taskGroups";

/** A project's task board: the Tasks tab of /projects/:projectId. */
export default function TasksPage({ projectId }: { projectId: number }) {
  const { me } = useOutletContext<AppOutletContext>();
  // Board management: admin, supervisor or task manager.
  const canManage = canManageTasks(me?.role);
  const isAdmin = isAdminRole(me?.role);
  const [searchParams, setSearchParams] = useSearchParams();

  const [tasks, setTasks] = useState<Task[]>([]);
  const [filters, setFilters] = useState(EMPTY_TASK_FILTERS);
  const visibleTasks = useMemo(() => filterTasks(tasks, filters), [tasks, filters]);
  const filtering = hasTaskFilters(filters);
  const [employees, setEmployees] = useState<TaskParticipant[]>([]);
  // Everybody taking part in some task, the options of the people filter.
  // Only active accounts (the team list): a deactivated one is never offered.
  const taskMembers = useMemo(() => {
    const active = new Set(employees.map((employee) => employee.id));
    return [
      ...new Map(
        tasks
          .flatMap((task) => task.participants)
          .filter((person) => active.has(person.id))
          .map((person) => [person.id, person])
      ).values(),
    ].sort((a, b) => a.name.localeCompare(b.name));
  }, [tasks, employees]);
  // The project's groups, suggested by the task form.
  const groups = useMemo(() => groupNames(tasks), [tasks]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<Task | null>(null);

  const [detail, setDetail] = useState<Task | null>(null);
  const [detailId, setDetailId] = useState<number | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  const [reportOpen, setReportOpen] = useState(false);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const pdf = usePdfPreview();

  // The socket handler is registered once; it needs to read the current id.
  const detailIdRef = useRef<number | null>(null);
  detailIdRef.current = detailId;

  // 401 is handled centrally by api(); here the error is only displayed.
  const handleError = useCallback((err: unknown) => {
    setError((err as Error).message);
  }, []);

  const load = useCallback(async () => {
    try {
      const [taskList, team] = await Promise.all([
        listTasks(projectId),
        api<TaskParticipant[]>("/activities/team"),
      ]);
      setTasks(taskList);
      setEmployees(team.map((e) => ({ id: e.id, employeeNumber: e.employeeNumber, name: e.name })));
      setError("");
    } catch (err) {
      handleError(err);
    } finally {
      setLoading(false);
    }
  }, [handleError, projectId]);

  const reloadDetail = useCallback(
    async (id: number) => {
      try {
        setDetail(await getTask(id));
      } catch (err) {
        handleError(err);
      }
    },
    [handleError]
  );

  const openDetailById = useCallback(
    async (id: number) => {
      setDetailId(id);
      setDetailLoading(true);
      setDetail(null);
      try {
        setDetail(await getTask(id));
      } catch (err) {
        handleError(err);
        setDetailId(null);
      } finally {
        setDetailLoading(false);
      }
    },
    [handleError]
  );

  useEffect(() => {
    void load();
  }, [load]);

  useSocketEvent<{ taskId?: number }>("task:changed", (payload) => {
    void load();
    if (payload?.taskId && detailIdRef.current === payload.taskId) {
      void reloadDetail(payload.taskId);
    }
  });

  // The socket does not buffer what was emitted while it was down: re-sync on return.
  useOnReconnect(() => {
    void load();
    if (detailIdRef.current) void reloadDetail(detailIdRef.current);
  });

  /**
   * Deep link from the report: an archived task is no longer on the board, but
   * GET /tasks/:id still returns it, so it can be opened and pinned.
   */
  useEffect(() => {
    const id = Number(searchParams.get("task"));
    if (!Number.isInteger(id) || id <= 0) return;
    void openDetailById(id);
    searchParams.delete("task");
    setSearchParams(searchParams, { replace: true });
  }, [searchParams, setSearchParams, openDetailById]);

  /**
   * Optimistic: waiting for the round-trip makes the card "jump back". If the
   * backend refuses (403 for a non-participant), it is reverted and surfaced.
   */
  async function handleMove(taskId: number, state: TaskState) {
    const previous = tasks;
    // boardPosition cleared like the backend does: it lands at the bottom of the
    // cards nobody has placed by hand in its new column.
    setTasks((current) =>
      current.map((task) =>
        task.id === taskId && task.state !== state ? { ...task, state, boardPosition: null } : task
      )
    );
    setError("");
    try {
      await moveTask(taskId, state);
    } catch (err) {
      setTasks(previous);
      handleError(err);
    }
  }

  /**
   * The lane menu's "move the whole group": every task of the lane the user may
   * move, one PATCH each so every move is recorded and notified, signed, the
   * same as a drag. Optimistic like handleMove; reloaded on any failure, since
   * part of the batch may have gone through.
   */
  async function handleMoveGroup(taskIds: number[], state: TaskState) {
    const ids = new Set(taskIds);
    const previous = tasks;
    setTasks((current) =>
      current.map((task) =>
        ids.has(task.id) && task.state !== state ? { ...task, state, boardPosition: null } : task
      )
    );
    setError("");
    try {
      for (const id of taskIds) {
        if (previous.find((task) => task.id === id)?.state !== state) await moveTask(id, state);
      }
    } catch (err) {
      handleError(err);
      void load();
    }
  }

  /**
   * A manager's drop: the target column's ids in their new order, plus the move
   * when the card came from another column. Optimistic like handleMove; the move
   * goes first because it resets the card's position, which the reorder then
   * sets.
   */
  async function handleReorder(
    state: TaskState,
    taskIds: number[],
    moved?: { taskId: number; from: TaskState }
  ) {
    const previous = tasks;
    const positions = new Map(taskIds.map((id, index) => [id, index]));
    setTasks((current) =>
      current.map((task) =>
        positions.has(task.id)
          ? { ...task, state, boardPosition: positions.get(task.id)! }
          : task
      )
    );
    setError("");
    try {
      if (moved) await moveTask(moved.taskId, state);
      await reorderTasks(state, taskIds);
    } catch (err) {
      setTasks(previous);
      handleError(err);
      void load();
    }
  }

  async function handleColor(task: Task, color: TaskColor | null) {
    const patch = (current: Task) => (current.id === task.id ? { ...current, color } : current);
    const previousTasks = tasks;
    setTasks((current) => current.map(patch));
    setDetail((current) => (current ? patch(current) : current));
    setError("");
    try {
      await setTaskColor(task.id, color);
    } catch (err) {
      setTasks(previousTasks);
      handleError(err);
    }
  }

  /** Drag in the detail view. Both copies are patched, same as a tick. */
  async function handleReorderChecklist(task: Task, itemIds: number[]) {
    const order = new Map(itemIds.map((id, index) => [id, index]));
    const patch = (current: Task) =>
      current.id !== task.id
        ? current
        : {
            ...current,
            checklist: [...current.checklist].sort(
              (a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0)
            ),
          };

    const previousTasks = tasks;
    const previousDetail = detail;
    setTasks((current) => current.map(patch));
    setDetail((current) => (current ? patch(current) : current));
    setError("");
    try {
      await reorderChecklist(task.id, itemIds);
    } catch (err) {
      setTasks(previousTasks);
      setDetail(previousDetail);
      handleError(err);
      // Most likely somebody added or removed an item meanwhile: show the list
      // as it really is now.
      if (detailIdRef.current === task.id) void reloadDetail(task.id);
    }
  }

  async function handlePin(task: Task, pinned: boolean) {
    // Unpinning something already past the cutoff makes it vanish from the board.
    if (!pinned && daysUntilArchive(task) <= 0) {
      const ok = window.confirm(
        t("tasksPage.unpinWarning")
      );
      if (!ok) return;
    }

    const previous = tasks;
    setTasks((current) => current.map((t) => (t.id === task.id ? { ...t, pinned } : t)));
    setError("");
    try {
      await pinTask(task.id, pinned);
      await load();
      if (detailIdRef.current === task.id) await reloadDetail(task.id);
    } catch (err) {
      setTasks(previous);
      handleError(err);
    }
  }

  /**
   * Optimistic like handleMove, but it has to patch BOTH copies of the state:
   * the card's chip reads from `tasks` and the checkbox from `detail`, and
   * updating only one of them makes the tick appear to bounce back in whichever
   * of the two the user happens to be looking at.
   */
  async function handleToggleChecklistItem(
    task: Task,
    item: TaskChecklistItem,
    done: boolean
  ) {
    // The optimistic row names its own author: the server would send the same
    // thing back a moment later, and without it the "ticked off by" line appears
    // a beat after the tick, which reads as the app correcting itself.
    const doneBy =
      done && me ? { id: me.id, employeeNumber: me.employeeNumber, name: me.name } : null;

    const patch = (current: Task) =>
      current.id !== task.id
        ? current
        : {
            ...current,
            checklist: current.checklist.map((entry) =>
              entry.id === item.id
                ? { ...entry, done, doneBy, doneAt: done ? new Date().toISOString() : null }
                : entry
            ),
          };

    const previousTasks = tasks;
    const previousDetail = detail;
    setTasks((current) => current.map(patch));
    setDetail((current) => (current ? patch(current) : current));
    setError("");

    try {
      await setChecklistItem(task.id, item.id, done);
      // Not just cosmetic: with autoCompleteOnChecklist on, the last tick also
      // moved the task to Done, and only a reload shows that.
      await load();
      if (detailIdRef.current === task.id) await reloadDetail(task.id);
    } catch (err) {
      setTasks(previousTasks);
      setDetail(previousDetail);
      handleError(err);
    }
  }

  async function handleSubmit(payload: TaskPayload, taskId?: number) {
    if (taskId) await updateTask(taskId, payload);
    else {
      const created = await createTask({ ...payload, projectId });
      if (isDraftTask(created)) setNotice(t("draft.savedNotice"));
      else if (!isApprovedTask(created)) setNotice(t("approval.sentNotice"));
    }
    await load();
  }

  async function handleApprove(task: Task) {
    try {
      await approveTask(task.id);
      await load();
    } catch (err) {
      handleError(err);
    }
  }

  async function handleActivate(task: Task) {
    try {
      await activateTask(task.id);
      setNotice(tf("draft.activatedNotice", { title: task.title }));
      await load();
    } catch (err) {
      handleError(err);
    }
  }

  async function handleReject(task: Task, reason: string) {
    try {
      await rejectTask(task.id, reason);
      await load();
    } catch (err) {
      handleError(err);
    }
  }

  async function handleDelete(task: Task) {
    if (!window.confirm(tf("board.confirmDelete", { title: task.title }))) return;
    try {
      await deleteTask(task.id);
      if (detailId === task.id) setDetailId(null);
      await load();
    } catch (err) {
      handleError(err);
    }
  }

  async function handlePreviewReport(params: URLSearchParams) {
    params.set("projectId", String(projectId));
    try {
      await pdf.open(`${getApiUrl()}/tasks/report.pdf?${params.toString()}`, t("taskReport.filename"));
      setReportOpen(false);
    } catch (err) {
      handleError(err);
    }
  }

  // Pinning and ticking a checklist item are the same rule: whoever may drag the
  // task across the board decides both.
  // A task waiting for approval is read-only for everybody.
  const detailApproved = Boolean(detail && isApprovedTask(detail));
  const canMoveDetail = Boolean(
    detail && detailApproved && canMoveTask(detail, me?.id, me?.role)
  );
  // Reading and writing the thread follow the CHAT rule, not the board's: a task
  // manager who is not a participant administers the card but not its
  // conversation. Mirrors canCommentOnTask and chat.access.ts in the backend.
  const isParticipant = Boolean(
    detail?.participants.some((participant) => participant.id === me?.id)
  );
  const canReadChat = detailApproved && (isStaff(me?.role) || isParticipant);
  const canComment = canReadChat;

  return (
    <Box>
      {error && (
        <Alert severity="error" sx={{ mb: 3 }} onClose={() => setError("")}>
          {error}
        </Alert>
      )}
      {notice && (
        <Alert severity="info" sx={{ mb: 3 }} onClose={() => setNotice("")}>
          {notice}
        </Alert>
      )}

      <Box className="page-heading">
        <Typography color="text.secondary">{t("tasksPage.subtitle")}</Typography>

        <Stack direction="row" spacing={1.5} sx={{ alignItems: "center", flexWrap: "wrap" }}>
          <Button
            variant="outlined"
            size="large"
            startIcon={<PictureAsPdfRounded />}
            onClick={() => setReportOpen(true)}
          >
            {t("tasksPage.pdfReport")}
          </Button>

          {isAdmin && (
            <Button
              variant="outlined"
              size="large"
              startIcon={<Inventory2Rounded />}
              onClick={() => setArchiveOpen(true)}
            >
              {t("archive.open")}
            </Button>
          )}

          {/* Anyone can propose a task; only an admin's skips the approval. */}
          {me && (
            <Button
              variant="contained"
              size="large"
              startIcon={<AddRounded />}
              onClick={() => {
                setEditing(null);
                setFormOpen(true);
              }}
            >
              {t("board.newTask")}
            </Button>
          )}
        </Stack>
      </Box>

      {loading ? (
        <Stack sx={{ alignItems: "center", py: 8 }}>
          <CircularProgress />
        </Stack>
      ) : (
        <>
          <TaskFilterBar
            value={filters}
            onChange={setFilters}
            members={taskMembers}
            shown={visibleTasks.length}
            total={tasks.length}
          />
          {filtering && visibleTasks.length === 0 && (
            <Typography color="text.secondary" sx={{ mt: 2 }}>
              {t("taskFilter.empty")}
            </Typography>
          )}
          {/* The backend only ever sends drafts to admins. */}
          <DraftTasks
            tasks={visibleTasks.filter(isDraftTask)}
            onOpen={(task) => void openDetailById(task.id)}
            onEdit={(task) => {
              setEditing(task);
              setFormOpen(true);
            }}
            onActivate={handleActivate}
            onDelete={handleDelete}
          />
          <PendingApprovals
            tasks={visibleTasks.filter((task) => !isApprovedTask(task) && !isDraftTask(task))}
            isAdmin={isAdmin}
            meId={me?.id}
            onOpen={(task) => void openDetailById(task.id)}
            onApprove={handleApprove}
            onReject={handleReject}
            onWithdraw={handleDelete}
          />
          <Box className={filters.members.length > 0 ? "task-board-layout" : undefined}>
        <TaskBoard
          tasks={visibleTasks.filter(isApprovedTask)}
          status={filters.status}
          filtering={filtering}
          meId={me?.id}
          role={me?.role}
          onOpen={(task) => void openDetailById(task.id)}
          onMove={handleMove}
          onMoveGroup={handleMoveGroup}
          projectId={projectId}
          onReorder={handleReorder}
          onColor={handleColor}
          onPin={handlePin}
          onEdit={(task) => {
            setEditing(task);
            setFormOpen(true);
          }}
          onDelete={handleDelete}
        />
          {filters.members.length > 0 && (
            <MemberItemsPanel
              tasks={visibleTasks}
              filters={filters}
              members={taskMembers}
              onOpen={(task) => void openDetailById(task.id)}
            />
          )}
          </Box>
        </>
      )}

      <TaskFormDialog
        open={formOpen}
        task={editing}
        employees={employees}
        needsApproval={!isAdmin}
        canSetArchiveDate={isAdmin}
        canDraft={isAdmin}
        groups={groups}
        onClose={() => setFormOpen(false)}
        onSubmit={handleSubmit}
      />

      {/* Before the detail dialog, so a task opened from the archive stacks on top. */}
      {isAdmin && (
        <ArchivedTasksDialog
          projectId={projectId}
          open={archiveOpen}
          employees={employees}
          onClose={() => setArchiveOpen(false)}
          onOpenTask={(task) => void openDetailById(task.id)}
          onChanged={() => void load()}
        />
      )}

      <TaskDetailDialog
        open={detailId !== null}
        task={detail}
        loading={detailLoading}
        canReadChat={canReadChat}
        canComment={canComment}
        canPin={canMoveDetail}
        canCheck={canMoveDetail}
        canReorder={canManage && detailApproved}
        me={me ? { id: me.id, name: me.name } : null}
        onClose={() => {
          setDetailId(null);
          setDetail(null);
        }}
        onPin={handlePin}
        onToggleChecklistItem={handleToggleChecklistItem}
        onReorderChecklist={handleReorderChecklist}
      />

      <TaskReportDialog
        open={reportOpen}
        employees={employees}
        loading={pdf.loading}
        onClose={() => setReportOpen(false)}
        onPreview={handlePreviewReport}
      />

      <PdfPreviewDialog
        url={pdf.url}
        title={t("taskReport.title")}
        onClose={pdf.close}
        onDownload={pdf.download}
      />
    </Box>
  );
}
