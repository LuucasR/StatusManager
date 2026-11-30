import {
  ManageAccountsRounded,
  UpdateRounded,
  VisibilityRounded,
} from "@mui/icons-material";
import { t, tf } from "../i18n";

import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Container,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControl,
  FormHelperText,
  InputLabel,
  MenuItem,
  Paper,
  Select,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  TextField,
  Typography,
} from "@mui/material";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { getApiUrl } from "../serverConfig";
import PdfPreviewDialog from "../components/pdf/PdfPreviewDialog";
import { usePdfPreview } from "../components/pdf/usePdfPreview";
import ProjectsAdminCard from "../components/projects/ProjectsAdminCard";
import { useOnReconnect, useSocketEvent } from "../realtime/useSocketEvent";
import {
  FREELANCE_CHIP,
  isAdminRole,
  isFreelance,
  isStaff,
  roleMeta,
  type Role,
  type WorkMode,
} from "../components/roles";
import {
  OPEN_SESSION,
  SESSION_MINUTES,
  formatSessionLength,
} from "../components/activities/sessionLength";
import PeriodFilter from "../components/PeriodFilter";
import WorkingTaskSelect, {
  WorkingItemSelect,
  type AssignableTask,
} from "../components/activities/WorkingTaskSelect";
import { pendingItemIds, type WorkingItem } from "../components/activities/working-items";
import TaskFacts from "../components/tasks/TaskFacts";
import { STATE_META, type Task, type TaskState } from "../components/tasks/types";
import { paperVars } from "../components/notePaper";
import {
  STATUS_LABELS as labels,
  STATUS_CHIP_COLORS as colors,
  STATUS_COLORS,
  SELECTABLE_STATUSES,
  allowsTask,
  requiresDetail,
  type Status,
} from "../components/activities/statuses";
import { LOCALE } from "../locale";
import { Link as RouterLink, useSearchParams } from "react-router-dom";


type Employee = {
  id: number;
  employeeNumber: number;
  name: string;
  email?: string;
  role?: Role;
  workMode?: WorkMode;
  /** Only on /activities/me: when a freelancer's session was declared to end. */
  sessionEndsAt?: string | null;
  currentStatus: Status;
  statusSince: string;
  detail: string;
  /** Task declared with the open segment. Was already sent and thrown away. */
  taskTitle: string | null;
  taskId?: number | null;
  /** Checklist items of that task being worked on (up to 3), if declared. */
  checklistItems?: WorkingItem[];
  active?: boolean;
};

type History = {
  id: number;
  status: Status;
  detail: string;
  startedAt: string;
  endedAt: string | null;
  /** null if the task was deleted; taskTitle survives regardless. */
  task: { id: number; title: string; state: TaskState } | null;
  taskTitle: string | null;
  /** Item snapshots declared with the task, in the order picked. */
  checklistItems?: { text: string }[];
};

type HistoryResponse = { rows: History[]; truncated: boolean };

/**
 * The detail the server writes when a freelancer's session closes. Stored in
 * English like every server text, and shown in the reader's language.
 */
const SESSION_ENDED_DETAIL = "Work session ended";

function detailLabel(detail: string) {
  return detail === SESSION_ENDED_DETAIL ? t("freelance.sessionEndedDetail") : detail;
}

function elapsed(since: string, now: number) {
  const seconds = Math.max(
    0,
    Math.floor((now - new Date(since).getTime()) / 1000)
  );

  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;

  return `${String(h).padStart(2, "0")}:${String(m).padStart(
    2,
    "0"
  )}:${String(s).padStart(2, "0")}`;
}

async function requestConfirmation(id: number) {
  await api(`/admin/employees/${id}/request-confirmation`, {
    method: "POST",
  });
}

export default function DashboardPage() {
  const [me, setMe] = useState<Employee | null>(null);
  const [history, setHistory] = useState<History[]>([]);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [now, setNow] = useState(Date.now());

  const [dialog, setDialog] = useState(false);
  const [status, setStatus] = useState<Status>("WORKING");
  const [detail, setDetail] = useState("");
  const [taskId, setTaskId] = useState<number | null>(null);
  const [checklistItemIds, setChecklistItemIds] = useState<number[]>([]);
  /** A freelancer's planned session: minutes as a string, or OPEN_SESSION. */
  const [plannedMinutes, setPlannedMinutes] = useState<string>(OPEN_SESSION);
  // Read by the dialog's loading effect, which must not re-run on every pick.
  const taskIdRef = useRef(taskId);
  taskIdRef.current = taskId;
  const checklistItemIdsRef = useRef(checklistItemIds);
  checklistItemIdsRef.current = checklistItemIds;
  const [assignableTasks, setAssignableTasks] = useState<AssignableTask[]>([]);
  const [assignableLoading, setAssignableLoading] = useState(false);

  // The period filter lives in a ref as well as in state: `load()` is registered
  // once with the socket listeners and needs to read the current range.
  const [historyParams, setHistoryParams] = useState(() => new URLSearchParams());
  const historyParamsRef = useRef(historyParams);
  historyParamsRef.current = historyParams;
  const [historyTruncated, setHistoryTruncated] = useState(false);

  const [factsTask, setFactsTask] = useState<Task | null>(null);
  const [factsOpen, setFactsOpen] = useState(false);
  const [factsLoading, setFactsLoading] = useState(false);

  const [error, setError] = useState("");
  const [searchParams, setSearchParams] = useSearchParams();
const [selectedEmployee, setSelectedEmployee] = useState<Employee | null>(null);

const [reportDialog, setReportDialog] = useState(false);

const [reportEmployee, setReportEmployee] = useState("all");

const [reportPeriod, setReportPeriod] = useState<
  "all" | "today" | "last7" | "custom"
>("all");

const [reportFrom, setReportFrom] = useState("");

const [reportTo, setReportTo] = useState("");
const pdf = usePdfPreview();

  // Two levels: staff (admin or supervisor) sees the team and its reports; admin
  // is the only one who touches accounts, roles and other people's statuses.
  const staff = isStaff(me?.role);
  const admin = isAdminRole(me?.role);

  const loadHistory = useCallback(async (params: URLSearchParams) => {
    const query = params.toString();
    const response = await api<HistoryResponse>(
      `/activities/history${query ? `?${query}` : ""}`
    );
    setHistory(response.rows);
    setHistoryTruncated(response.truncated);
  }, []);

  const load = useCallback(async () => {
    const current = await api<Employee>("/activities/me");

    setMe(current);

    await loadHistory(historyParamsRef.current);

    setEmployees(
      await api<Employee[]>(
        isStaff(current.role)
          ? "/admin/employees"
          : "/activities/team"
      )
    );
  }, [loadHistory]);

  const handlePeriodChange = useCallback(
    (params: URLSearchParams) => {
      setHistoryParams(params);
      loadHistory(params).catch((e) => setError((e as Error).message));
    },
    [loadHistory]
  );

  // Assignable tasks are fetched when the dialog opens, not on page mount: the
  // most common case is never touching the picker all day. It does not apply
  // when an admin changes someone else's status, because the endpoint returns
  // the CALLER's tasks and the backend validates against the target employee.
  const meRef = useRef(me);
  meRef.current = me;
  useEffect(() => {
    if (!dialog || selectedEmployee) return;
    let cancelled = false;
    // Already Working on something: start from it, so moving on to the next
    // item of the same task is a single pick. Finished items are not kept.
    const current = meRef.current;
    const preferTask = current?.currentStatus === "WORKING" ? current.taskId ?? null : null;
    const preferItems = preferTask ? pendingItemIds(current?.checklistItems) : [];
    if (preferTask) {
      setStatus("WORKING");
      setTaskId(preferTask);
      setChecklistItemIds(preferItems);
    }
    setAssignableLoading(true);
    api<AssignableTask[]>("/activities/assignable-tasks")
      .then((tasks) => {
        if (cancelled) return;
        setAssignableTasks(tasks);
        // The task picked last time may have been finished or archived: without
        // this the Select would show a value no longer among the options, and the
        // backend would reject it on save. Same for an item ticked off since.
        const wantedTask = preferTask ?? taskIdRef.current;
        const wantedItems = preferTask ? preferItems : checklistItemIdsRef.current;
        const task = tasks.find((candidate) => candidate.id === wantedTask);
        setTaskId(task ? task.id : null);
        const stillPending = task
          ? wantedItems.filter((id) => task.items.some((item) => item.id === id))
          : [];
        setChecklistItemIds(
          stillPending.length > 0
            ? stillPending
            : task?.items.length === 1
              ? [task.items[0]!.id]
              : []
        );
      })
      .catch((e) => {
        if (!cancelled) setError((e as Error).message);
      })
      .finally(() => {
        if (!cancelled) setAssignableLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [dialog, selectedEmployee]);

  async function openTaskFacts(id: number) {
    setFactsOpen(true);
    setFactsLoading(true);
    setFactsTask(null);
    try {
      // GET /tasks/:id does not filter by archiving, so old tasks from the
      // history stay viewable.
      setFactsTask(await api<Task>(`/tasks/${id}`));
    } catch (e) {
      setError((e as Error).message);
      setFactsOpen(false);
    } finally {
      setFactsLoading(false);
    }
  }

  useEffect(() => {
    load().catch((e) => setError(e.message));

    const timer = setInterval(() => {
      setNow(Date.now());
    }, 1000);

    return () => clearInterval(timer);
  }, [load]);

// Shared socket from the layout: this page used to open its own and the
// listeners died on navigating to /tasks.
useSocketEvent("status:changed", () => load());

// The check's dialog itself lives in the layout (ActivityConfirmationDialog), so
// it can be answered from any page. The dashboard only refreshes on its outcome.
useSocketEvent("confirmation:confirmed", () => void load());
useSocketEvent("confirmation:timeout", () => void load());

// "Change activity" in that dialog lands here with ?changeStatus=1. The param
// is dropped straight away so a reload or a back navigation does not reopen it.
useEffect(() => {
  if (searchParams.get("changeStatus") !== "1") return;
  setSelectedEmployee(null);
  setDialog(true);
  const next = new URLSearchParams(searchParams);
  next.delete("changeStatus");
  setSearchParams(next, { replace: true });
}, [searchParams, setSearchParams]);

useOnReconnect(() => load());

  const duration = useMemo(
    () => (me ? elapsed(me.statusSince, now) : "00:00:00"),
    [me, now]
  );

  // The picker is for self-service only: the endpoint returns MY tasks, and an
  // admin fixing someone else's status should not book their own against it.
  const showTaskSelect = allowsTask.has(status) && !selectedEmployee;

  /** Only a freelancer setting their own Working status declares how long it lasts. */
  const showSessionLength = status === "WORKING" && !selectedEmployee && isFreelance(me?.workMode);

  /**
   * Mirrors resolveWorkingTask in the backend: the comment becomes mandatory
   * again for "Working" only when choosing not to declare a task WHILE having
   * tasks to pick from. With none assigned nothing is required, or somebody with
   * an empty board could not even mark themselves as working.
   */
  const detailRequired =
    requiresDetail.has(status) ||
    (showTaskSelect && taskId === null && assignableTasks.length > 0);

  /** Mirrors the backend too: a task with pending items needs one of them picked. */
  const selectedTask = showTaskSelect ? assignableTasks.find((task) => task.id === taskId) : undefined;

  /** Declared items ticked off while still being worked on: time to pick what is next. */
  const finishedItems = (me?.checklistItems ?? []).filter((item) => item.done).map((item) => item.text);
  const itemRequired = !!selectedTask && selectedTask.items.length > 0;
  const validItemIds = selectedTask
    ? checklistItemIds.filter((id) => selectedTask.items.some((item) => item.id === id))
    : [];
  const itemMissing = itemRequired && validItemIds.length === 0;

  function pickTask(id: number | null) {
    setTaskId(id);
    const task = assignableTasks.find((candidate) => candidate.id === id);
    // A single pending item leaves nothing to choose.
    setChecklistItemIds(task?.items.length === 1 ? [task.items[0]!.id] : []);
  }

  async function changeStatus() {
    try {
      await api(
  selectedEmployee
    ? `/admin/employees/${selectedEmployee.id}/status`
    : "/activities/status",
  {
        method: "POST",
        body: JSON.stringify({
          status,
          detail,
          // Only sent for WORKING: the backend rejects taskId in any other
          // status, so sending the leftover from the select would be a 400.
          taskId: allowsTask.has(status) && !selectedEmployee ? taskId : null,
          checklistItemIds:
            allowsTask.has(status) && !selectedEmployee && itemRequired ? validItemIds : [],
          plannedMinutes:
            showSessionLength && plannedMinutes !== OPEN_SESSION ? Number(plannedMinutes) : null,
        }),
      });

      setSelectedEmployee(null);
      setDialog(false);
      setDetail("");
      setTaskId(null);
      setChecklistItemIds([]);
      setPlannedMinutes(OPEN_SESSION);

      await load();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  function buildReportParams() {
    const params = new URLSearchParams();
    params.set("employeeId", reportEmployee);

    if (reportPeriod === "all") params.set("period", "all");
    if (reportPeriod === "today") params.set("period", "today");
    if (reportPeriod === "last7") params.set("period", "last7");
    if (reportPeriod === "custom") {
      params.set("from", reportFrom);
      params.set("to", reportTo);
    }

    return params;
  }

  /**
   * Wraps the shared hook with what this page adds on top of it: the hook
   * rethrows so its caller decides, and here that means surfacing the message
   * and closing the configuration dialog behind the preview.
   */
  async function openPdfPreview(url: string, filename: string) {
    try {
      await pdf.open(url, filename);
      setReportDialog(false);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function previewReport() {
    await openPdfPreview(
      `${getApiUrl()}/admin/report.pdf?${buildReportParams().toString()}`,
      t("dashboard.reportFilename")
    );
  }

  async function previewPersonalReport() {
    await openPdfPreview(
      `${getApiUrl()}/activities/report.pdf`,
      t("dashboard.personalReportFilename")
    );
  }

  return (
  <Box>
    <Container maxWidth="xl" sx={{ py: 4 }}>
      {error && (
        <Alert
          severity="error"
          sx={{ mb: 3 }}
          onClose={() => setError("")}
        >
          {error}
        </Alert>
      )}

      <Box className="page-heading">
        <Box>
          <Typography className="eyebrow">
            {t("dashboard.eyebrow")}
          </Typography>

          <Typography variant="h3">
            {tf("dashboard.greeting", { name: me?.name?.split(" ")[0] ?? "" })}
          </Typography>

          <Typography color="text.secondary">
            {t("dashboard.tagline")}
          </Typography>
        </Box>

        <Button
          variant="contained"
          size="large"
          startIcon={<UpdateRounded />}
          onClick={() => setDialog(true)}
        >
          {t("dashboard.changeStatus")}
        </Button>
      </Box>

      {me?.currentStatus === "WORKING" && finishedItems.length > 0 && (
        <Alert
          severity="warning"
          sx={{ mb: 3 }}
          action={
            <Button color="inherit" size="small" onClick={() => setDialog(true)}>
              {t("dashboard.pickNextItem")}
            </Button>
          }
        >
          {tf("dashboard.itemDoneAlert", { item: finishedItems.join(", ") })}
        </Alert>
      )}

      <Box className="status-grid">
        <Paper className="status-card" elevation={0}>
          <Typography color="text.secondary">
            {t("dashboard.currentStatus")}
          </Typography>

          <Stack
            direction="row"
            spacing={1.5}
            sx={{ alignItems: "center", mt: 2 }}
          >
            <span className={`status-dot ${me?.currentStatus.toLowerCase()}`} />

            <Typography variant="h4">
              {me ? labels[me.currentStatus] : "—"}
            </Typography>
          </Stack>

          {me?.taskTitle && (
            <Typography variant="body2" sx={{ mt: 1.5, fontWeight: 600 }}>
              {tf("dashboard.workingOn", { task: me.taskTitle })}
            </Typography>
          )}
          {me?.checklistItems?.map((item, index) => (
            <Typography key={index} variant="body2" color="text.secondary">
              {tf("dashboard.workingOnItem", { item: item.text })}
              {item.done && ` (${t("dashboard.itemFinished")})`}
            </Typography>
          ))}
          {me?.currentStatus === "WORKING" && isFreelance(me.workMode) && (
            <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>
              {me.sessionEndsAt
                ? tf("freelance.sessionUntil", {
                    time: new Date(me.sessionEndsAt).toLocaleTimeString(LOCALE, {
                      hour: "2-digit",
                      minute: "2-digit",
                    }),
                  })
                : t("freelance.openSession")}
            </Typography>
          )}
        </Paper>

        <Paper className="status-card accent" elevation={0}>
          <Typography color="text.secondary">
            Tiempo transcurrido
          </Typography>

          <Typography className="timer">
            {duration}
          </Typography>

          <Typography variant="caption" color="text.secondary">
            desde{" "}
            {me
              ? new Date(me.statusSince).toLocaleTimeString(LOCALE, {
                  hour: "2-digit",
                  minute: "2-digit",
                })
              : "—"}
          </Typography>
        </Paper>
      </Box>

      <>
          <Box className="section-title">
            <Box>
              <Typography className="eyebrow">
                {admin
                  ? t("dashboard.adminPanel")
                  : staff
                    ? t("dashboard.supervisorPanel")
                    : t("dashboard.teamPanel")}
              </Typography>

              <Typography variant="h4">
                {t("dashboard.liveTeam")}
              </Typography>
            </Box>

            <Stack direction="row" spacing={1.5} sx={{ alignItems: "center" }}>
              {staff && (
                <Button
                  startIcon={<VisibilityRounded />}
                  onClick={() => setReportDialog(true)}
                >
                  {t("dashboard.viewPdfReport")}
                </Button>
              )}
              {admin && (
                <Button
                  component={RouterLink}
                  to="/accounts"
                  variant="outlined"
                  startIcon={<ManageAccountsRounded />}
                >
                  {t("dashboard.manageAccounts")}
                </Button>
              )}
            </Stack>
          </Box>

          <Box className="employee-grid">
            {employees.filter((employee) => employee.active !== false).map((employee) => (
              <Paper
                key={employee.id}
                className="employee-card emp-note"
                elevation={0}
                style={{
                  ...paperVars(employee.id),
                  // The pin carries the status. Paper tone is decorative.
                  "--accent": STATUS_COLORS[employee.currentStatus],
                }}
              >
                <Box className="task-note-pin" aria-hidden />
     <Stack
  direction="row"
  sx={{
    justifyContent: "space-between",
    alignItems: "center",
  }}
>
                  <Box>
                   <Typography sx={{ fontWeight: 700 }}>
  {employee.name}
</Typography>

                    <Stack direction="row" spacing={0.75} sx={{ alignItems: "center" }}>
                      <Typography variant="caption" color="text.secondary">
                        #{employee.employeeNumber}
                      </Typography>
                      {employee.role && employee.role !== "EMPLOYEE" && (
                        <Chip
                          size="small"
                          label={roleMeta(employee.role).label}
                          sx={{
                            height: 18,
                            fontSize: 10,
                            fontWeight: 700,
                            bgcolor: roleMeta(employee.role).soft,
                            color: roleMeta(employee.role).color,
                          }}
                        />
                      )}
                      {isFreelance(employee.workMode) && (
                        <Chip
                          size="small"
                          label={t("workMode.FREELANCE")}
                          sx={{
                            height: 18,
                            fontSize: 10,
                            fontWeight: 700,
                            bgcolor: FREELANCE_CHIP.soft,
                            color: FREELANCE_CHIP.color,
                          }}
                        />
                      )}
                    </Stack>
                  </Box>

                  <Chip
                    size="small"
                    color={colors[employee.currentStatus]}
                    label={labels[employee.currentStatus]}
                  />
                </Stack>

<>
    <Typography
      variant="body2"
      color="text.secondary"
      sx={{
        mt: 2,
        minHeight: 42,
        whiteSpace: "pre-wrap",
      }}
    >
      {detailLabel(employee.detail) || t("dashboard.noDetail")}
    </Typography>

    {employee.taskTitle && (
      <Typography variant="body2" className="emp-note-task">
        {tf("dashboard.workingOn", { task: employee.taskTitle })}
      </Typography>
    )}

    {employee.checklistItems?.map((item, index) => (
      <Typography key={index} variant="body2" className="emp-note-task" sx={{ opacity: 0.85 }}>
        {tf("dashboard.workingOnItem", { item: item.text })}
        {item.done && ` (${t("dashboard.itemFinished")})`}
      </Typography>
    ))}

    <Typography className="mini-timer">
      {elapsed(employee.statusSince, now)}
    </Typography>

    {staff && (
      <Button
        sx={{ mt: 2 }}
        fullWidth
        variant="outlined"
        onClick={() => requestConfirmation(employee.id)}
      >
        {t("dashboard.requestConfirmation")}
      </Button>
    )}
    {admin && (
      <>
    <Button
  sx={{ mt: 1 }}
  fullWidth
  variant="contained"
  onClick={() => {
    setSelectedEmployee(employee);
    setDialog(true);
  }}
>
  {t("dashboard.changeStatus")}
</Button>
      </>
    )}
  </>
              </Paper>
            ))}
          </Box>
        </>

      {/* Admins add the company's projects here; each one becomes a sidebar tab. */}
      {admin && <ProjectsAdminCard />}

      <Box className="section-title">
        <Box>
          <Typography className="eyebrow">
            {t("dashboard.recentActivity")}
          </Typography>

          <Typography variant="h4">
            {t("dashboard.yourHistory")}
          </Typography>
        </Box>

        <Button
          startIcon={<VisibilityRounded />}
          onClick={previewPersonalReport}
        >
          {t("dashboard.previewPdf")}
        </Button>
      </Box>

      <Box sx={{ mb: 2 }}>
        <PeriodFilter onChange={handlePeriodChange} />
      </Box>

      {historyTruncated && (
        <Alert severity="info" sx={{ mb: 2 }}>
          {t("dashboard.historyTruncated")}
        </Alert>
      )}

      <Paper className="table-card" elevation={0}>
        <Table>
          <TableHead>
            <TableRow>
              <TableCell>{t("common.status")}</TableCell>
              <TableCell>{t("common.task")}</TableCell>
              <TableCell>{t("dashboard.detail")}</TableCell>
              <TableCell>{t("dashboard.start")}</TableCell>
              <TableCell>{t("common.duration")}</TableCell>
            </TableRow>
          </TableHead>

          <TableBody>
            {history.length === 0 && (
              <TableRow>
                <TableCell colSpan={5}>
                  <Typography color="text.secondary" sx={{ py: 2 }}>
                    {t("summary.empty")}
                  </Typography>
                </TableCell>
              </TableRow>
            )}

            {history.map((item) => (
              <TableRow key={item.id}>
                <TableCell>
                  <Chip
                    size="small"
                    color={colors[item.status]}
                    label={labels[item.status]}
                  />
                </TableCell>

                <TableCell>
                  {item.task ? (
                    <Chip
                      size="small"
                      clickable
                      onClick={() => void openTaskFacts(item.task!.id)}
                      label={item.task.title}
                      sx={{
                        maxWidth: 220,
                        fontWeight: 600,
                        bgcolor: STATE_META[item.task.state].soft,
                        color: STATE_META[item.task.state].ink,
                      }}
                    />
                  ) : item.taskTitle ? (
                    // The task was deleted: the FK went null and only the title
                    // snapshot survives.
                    <Typography
                      variant="body2"
                      color="text.disabled"
                      sx={{ fontStyle: "italic" }}
                    >
                      {tf("dashboard.taskDeletedSuffix", { title: item.taskTitle })}
                    </Typography>
                  ) : (
                    <Typography variant="body2" color="text.disabled">
                      —
                    </Typography>
                  )}
                  {item.checklistItems?.map((declared, index) => (
                    <Typography
                      key={index}
                      variant="caption"
                      color="text.secondary"
                      sx={{ display: "block", mt: 0.5, maxWidth: 220 }}
                    >
                      {tf("dashboard.workingOnItem", { item: declared.text })}
                    </Typography>
                  ))}
                </TableCell>

                <TableCell>{detailLabel(item.detail) || t("dashboard.noComment")}</TableCell>

                <TableCell>
                  {new Date(item.startedAt).toLocaleString(LOCALE)}
                </TableCell>

                <TableCell>
                  {elapsed(
                    item.startedAt,
                    item.endedAt
                      ? new Date(item.endedAt).getTime()
                      : now
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Paper>
    </Container>

    <Dialog
      open={dialog}
      onClose={() => {
  setDialog(false);
  setSelectedEmployee(null);
}}
      fullWidth
      maxWidth="sm"
    >
 <DialogTitle>
  {selectedEmployee
    ? tf("dashboard.updateStatusOf", { name: selectedEmployee.name })
    : t("dashboard.updateStatus")}
</DialogTitle>

      <DialogContent>
        <Stack spacing={2.5} sx={{ mt: 1 }}>
          <FormControl fullWidth>
            <InputLabel>
              {t("dashboard.newStatus")}
            </InputLabel>

            <Select
              value={status}
              label={t("dashboard.newStatus")}
              onChange={(e) => setStatus(e.target.value as Status)}
            >
              {SELECTABLE_STATUSES.map((value) => (
                <MenuItem
                  key={value}
                  value={value}
                >
                  {labels[value]}
                </MenuItem>
              ))}
            </Select>
          </FormControl>

          {showTaskSelect && (
            <WorkingTaskSelect
              tasks={assignableTasks}
              loading={assignableLoading}
              value={taskId}
              onChange={pickTask}
            />
          )}

          {selectedTask && selectedTask.items.length > 0 && (
            <WorkingItemSelect
              items={selectedTask.items}
              value={checklistItemIds}
              onChange={setChecklistItemIds}
            />
          )}

          {showSessionLength && (
            <FormControl fullWidth>
              <InputLabel>{t("freelance.plannedLabel")}</InputLabel>
              <Select
                value={plannedMinutes}
                label={t("freelance.plannedLabel")}
                onChange={(e) => setPlannedMinutes(e.target.value)}
              >
                <MenuItem value={OPEN_SESSION}>{t("freelance.plannedOpen")}</MenuItem>
                {SESSION_MINUTES.map((minutes) => (
                  <MenuItem key={minutes} value={String(minutes)}>
                    {formatSessionLength(minutes)}
                  </MenuItem>
                ))}
              </Select>
              <FormHelperText>{t("freelance.plannedHelp")}</FormHelperText>
            </FormControl>
          )}

          <TextField
            label={
              detailRequired
                ? t("dashboard.commentRequired")
                : t("dashboard.commentOptional")
            }
            placeholder={
              detailRequired
                ? t("dashboard.detailRequired")
                : t("dashboard.detailOptional")
            }
            helperText={
              detailRequired && showTaskSelect
                ? t("dashboard.noTaskChosen")
                : undefined
            }
            value={detail}
            onChange={(e) => setDetail(e.target.value)}
            multiline
            minRows={3}
          />
        </Stack>
      </DialogContent>

      <DialogActions>
        <Button
          onClick={() => {
            setDialog(false);
            setSelectedEmployee(null);
          }}
        >
          {t("common.cancel")}
        </Button>

        <Button
          variant="contained"
          disabled={(detailRequired && detail.trim().length < 3) || itemMissing}
          onClick={changeStatus}
        >
          {t("common.saveChange")}
        </Button>
      </DialogActions>
    </Dialog>

    {/* Task details for a history segment: participants, duration and state.
        Reuses TaskFacts, the same block the board detail shows, without
        dragging in the chat thread (which has its own ACL). */}
    <Dialog
      open={factsOpen}
      onClose={() => setFactsOpen(false)}
      fullWidth
      maxWidth="sm"
    >
      <DialogTitle>{factsTask?.title ?? t("common.task")}</DialogTitle>
      <DialogContent dividers>
        {factsLoading || !factsTask ? (
          <Stack sx={{ alignItems: "center", py: 4 }}>
            <CircularProgress />
          </Stack>
        ) : (
          <TaskFacts task={factsTask} showState />
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={() => setFactsOpen(false)}>{t("common.close")}</Button>
      </DialogActions>
    </Dialog>

    <Dialog
  open={reportDialog}
  onClose={() => setReportDialog(false)}
  fullWidth
  maxWidth="sm"
>
  <DialogTitle>
    {t("dashboard.configureReport")}
  </DialogTitle>

  <DialogContent>
    <Stack spacing={3} sx={{ mt: 1 }}>

      <FormControl fullWidth>
        <InputLabel>
          {t("common.employee")}
        </InputLabel>

        <Select
          value={reportEmployee}
          label={t("common.employee")}
          onChange={(e) => setReportEmployee(e.target.value)}
        >
          <MenuItem value="all">
            {t("common.all")}
          </MenuItem>

          {employees.map((employee) => (
            <MenuItem
              key={employee.id}
              value={String(employee.id)}
            >
              #{employee.employeeNumber} - {employee.name}
            </MenuItem>
          ))}
        </Select>
      </FormControl>

      <FormControl fullWidth>
        <InputLabel>
          {t("period.label")}
        </InputLabel>

        <Select
          value={reportPeriod}
          label={t("period.label")}
          onChange={(e) =>
            setReportPeriod(e.target.value as typeof reportPeriod)
          }
        >
          <MenuItem value="all">
            {t("period.all")}
          </MenuItem>

          <MenuItem value="today">
            {t("period.today")}
          </MenuItem>

          <MenuItem value="last7">
            {t("period.last7")}
          </MenuItem>

          <MenuItem value="custom">
            {t("period.custom")}
          </MenuItem>
        </Select>
      </FormControl>

      {reportPeriod === "custom" && (
        <Stack direction="row" spacing={2}>
          <TextField
            label={t("period.from")}
            type="date"
            value={reportFrom}
            onChange={(e) => setReportFrom(e.target.value)}
           slotProps={{
  inputLabel: {
    shrink: true,
  },
}}
            fullWidth
          />

          <TextField
            label={t("period.to")}
            type="date"
            value={reportTo}
            onChange={(e) => setReportTo(e.target.value)}
            slotProps={{
  inputLabel: {
    shrink: true,
  },
}}
            fullWidth
          />
        </Stack>
      )}
    </Stack>
  </DialogContent>

  <DialogActions>
    <Button onClick={() => setReportDialog(false)}>
      {t("common.cancel")}
    </Button>

    <Button
      variant="contained"
      startIcon={
        pdf.loading
          ? <CircularProgress size={18} color="inherit" />
          : <VisibilityRounded />
      }
      disabled={
        pdf.loading ||
        (reportPeriod === "custom" && (!reportFrom || !reportTo))
      }
      onClick={previewReport}
    >
      {t("taskReport.preview")}
    </Button>
  </DialogActions>
</Dialog>

<PdfPreviewDialog
  url={pdf.url}
  title={t("dashboard.reportPreviewTitle")}
  onClose={pdf.close}
  onDownload={pdf.download}
/>

  </Box>
);
}
