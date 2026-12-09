import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  MouseSensor,
  TouchSensor,
  closestCorners,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  rectSortingStrategy,
  sortableKeyboardCoordinates,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import {
  ExpandMoreRounded,
  MoreVertRounded,
  UnfoldLessRounded,
  UnfoldMoreRounded,
} from "@mui/icons-material";
import {
  Box,
  Button,
  IconButton,
  Menu,
  MenuItem,
  Tab,
  Tabs,
  Typography,
  useMediaQuery,
} from "@mui/material";
import { useEffect, useMemo, useState } from "react";
import TaskCard from "./TaskCard";
import TaskColumn from "./TaskColumn";
import { labelColor } from "./checklistLabels";
import { NO_GROUP, buildLanes, groupKey, type TaskLane } from "./taskGroups";
import { canManageTasks, isAdminRole } from "../roles";
import {
  STATE_META,
  STATE_ORDER,
  canMoveTask,
  compareBoardOrder,
  stateVars,
  type Task,
  type TaskColor,
  type TaskState,
} from "./types";
import { t, tf } from "../../i18n";

type Props = {
  tasks: Task[];
  meId?: number;
  role?: string;
  /** Keys the lanes' open/closed memory, which is per project. */
  projectId?: number;
  onOpen: (task: Task) => void;
  onMove: (taskId: number, state: TaskState) => void;
  /** The lane menu: move every task of a group the user may move. */
  onMoveGroup?: (taskIds: number[], state: TaskState) => void;
  /** A column's task ids in their new order. Managers only. */
  onReorder: (state: TaskState, taskIds: number[], moved?: { taskId: number; from: TaskState }) => void;
  onPin: (task: Task, pinned: boolean) => void;
  onEdit: (task: Task) => void;
  onDelete: (task: Task) => void;
  onColor: (task: Task, color: TaskColor | null) => void;
  /** Only this column is drawn; "all" draws the three. */
  status?: "all" | TaskState;
  /**
   * The tasks are a filtered subset: a column's ids are not the whole column,
   * so a manager's drag only moves between columns and never reorders.
   */
  filtering?: boolean;
};

const laneOf = (task: Task) => groupKey(task.groupName) ?? NO_GROUP;

/** Lanes the user opened or closed by hand, per project; the rest use the default. */
function useLaneMemory(projectId?: number) {
  const storageKey = `taskBoard.lanes.${projectId ?? "all"}`;
  const [open, setOpen] = useState<Record<string, boolean>>({});
  useEffect(() => {
    try {
      setOpen(JSON.parse(localStorage.getItem(storageKey) ?? "{}"));
    } catch {
      setOpen({});
    }
  }, [storageKey]);
  function save(next: Record<string, boolean>) {
    setOpen(next);
    try {
      localStorage.setItem(storageKey, JSON.stringify(next));
    } catch {
      // Blocked storage: the choice simply lasts until the page reloads.
    }
  }
  return [open, save] as const;
}

/** A group whose every task is Done starts closed: it is history, not work. */
const defaultOpen = (lane: TaskLane) => lane.tasks.some((task) => task.state !== "DONE");

export default function TaskBoard({
  tasks,
  meId,
  role,
  projectId,
  onOpen,
  onMove,
  onMoveGroup,
  onReorder,
  onPin,
  onEdit,
  onDelete,
  onColor,
  status = "all",
  filtering = false,
}: Props) {
  const [activeTask, setActiveTask] = useState<Task | null>(null);
  const canManage = canManageTasks(role);
  // Phones get one state at a time behind tabs; three columns side by side
  // left each card a few words wide, and stacking them made the page endless.
  const narrow = useMediaQuery("(max-width: 800px)");
  const [tab, setTab] = useState<TaskState>("IN_PROGRESS");
  const [openLanes, setOpenLanes] = useLaneMemory(projectId);
  const [laneMenu, setLaneMenu] = useState<{ anchor: HTMLElement; lane: TaskLane } | null>(null);

  const states: TaskState[] =
    status !== "all" ? [status] : narrow ? [tab] : STATE_ORDER;
  const wide = states.length === 1;

  const sensors = useSensors(
    // A small threshold stops a click on the card being read as a drag.
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    // Touch waits for a press-and-hold, so a swipe over the cards still scrolls
    // the page: an instant drag made the board impossible to scroll on a phone.
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  );

  // Sorted here too, not only by the backend: an optimistic reorder or move has
  // to land in the right spot before the reload confirms it.
  const sorted = useMemo(() => [...tasks].sort(compareBoardOrder), [tasks]);
  const columns = useMemo(
    () =>
      Object.fromEntries(
        STATE_ORDER.map((state) => [state, sorted.filter((task) => task.state === state)])
      ) as Record<TaskState, Task[]>,
    [sorted]
  );
  const lanes = useMemo(() => buildLanes(sorted), [sorted]);
  // No group anywhere: one lane with no header, the board as it always was.
  const grouped = lanes.some((lane) => lane.name !== null);
  const isOpen = (lane: TaskLane) => !grouped || (openLanes[lane.key] ?? defaultOpen(lane));

  function toggleLane(lane: TaskLane) {
    setOpenLanes({ ...openLanes, [lane.key]: !isOpen(lane) });
  }
  function setAllLanes(value: boolean) {
    setOpenLanes(Object.fromEntries(lanes.map((lane) => [lane.key, value])));
  }

  // A card only drops inside its own group: the group is edited in the form,
  // and moving it across lanes by accident would silently regroup it.
  const collisionDetection: CollisionDetection = (args) => {
    const lane = args.active.data.current?.lane;
    return closestCorners({
      ...args,
      droppableContainers: args.droppableContainers.filter(
        (container) => container.data.current?.lane === lane
      ),
    });
  };

  function handleDragStart(event: DragStartEvent) {
    setActiveTask(tasks.find((task) => task.id === Number(event.active.id)) ?? null);
  }

  function handleDragEnd(event: DragEndEvent) {
    setActiveTask(null);
    const { active, over } = event;
    if (!over || over.id === active.id) return;

    const taskId = Number(active.id);
    const origin = active.data.current?.state as TaskState | undefined;
    const lane = active.data.current?.lane as string | undefined;
    const target = over.data.current?.state as TaskState | undefined;
    if (!origin || !target || over.data.current?.lane !== lane) return;

    // Only board managers decide the order everybody sees; a participant's drag
    // is a move between columns. So is anybody's while the board is filtered.
    if (!canManage || filtering) {
      if (target !== origin) onMove(taskId, target);
      return;
    }

    // The order is one per column across every lane, so the drop is placed in
    // the WHOLE column: before the card it landed on, or after the last card of
    // its own group when it landed on the cell's empty space.
    const column = columns[target];
    const ids = column.map((task) => task.id).filter((id) => id !== taskId);
    const overCard = typeof over.id === "number" ? over.id : Number.NaN;
    let insertAt: number;
    if (ids.includes(overCard)) {
      insertAt = ids.indexOf(overCard);
      // Within the same column, dragging downwards has to land AFTER the card
      // it was dropped on, or moving one place down would be a no-op.
      if (target === origin) {
        const from = column.findIndex((task) => task.id === taskId);
        const to = column.findIndex((task) => task.id === overCard);
        if (from < to) insertAt += 1;
      }
    } else {
      const lastOfLane = column
        .filter((task) => task.id !== taskId && laneOf(task) === lane)
        .at(-1);
      insertAt = lastOfLane ? ids.indexOf(lastOfLane.id) + 1 : ids.length;
    }
    ids.splice(insertAt, 0, taskId);

    if (target === origin) {
      if (column.every((task, index) => task.id === ids[index])) return;
      onReorder(target, ids);
    } else {
      onReorder(target, ids, { taskId, from: origin });
    }
  }

  const menuLane = laneMenu?.lane;
  const movable = menuLane ? menuLane.tasks.filter((task) => canMoveTask(task, meId, role)) : [];

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={collisionDetection}
      onDragStart={handleDragStart}
      onDragCancel={() => setActiveTask(null)}
      onDragEnd={handleDragEnd}
    >
      <Box className="task-board" style={{ "--board-cols": states.length }}>
        {status === "all" && narrow ? (
          <Tabs
            className="task-board-tabs"
            value={tab}
            onChange={(_event, value: TaskState) => setTab(value)}
            variant="fullWidth"
          >
            {STATE_ORDER.map((state) => (
              <Tab
                key={state}
                value={state}
                style={stateVars(state)}
                label={
                  <Box className="task-tab-label">
                    <Box component="span" className="task-column-dot" />
                    {STATE_META[state].label}
                    <Box component="span" className="task-column-count">
                      {columns[state].length}
                    </Box>
                  </Box>
                }
              />
            ))}
          </Tabs>
        ) : (
          <Box className="task-board-head">
            {states.map((state) => (
              <Box key={state} className="task-board-head-cell" style={stateVars(state)}>
                <Box className="task-column-dot" />
                <Box component="span" className="task-column-title">
                  {STATE_META[state].label.toUpperCase()}
                </Box>
                <Box component="span" className="task-column-count">
                  {columns[state].length}
                </Box>
              </Box>
            ))}
          </Box>
        )}

        {grouped && lanes.length > 1 && (
          <Box className="task-board-tools">
            <Button size="small" startIcon={<UnfoldMoreRounded />} onClick={() => setAllLanes(true)}>
              {t("board.expandAll")}
            </Button>
            <Button size="small" startIcon={<UnfoldLessRounded />} onClick={() => setAllLanes(false)}>
              {t("board.collapseAll")}
            </Button>
          </Box>
        )}

        {lanes.map((lane) => {
          const open = isOpen(lane);
          const done = lane.tasks.filter((task) => task.state === "DONE").length;
          const name = lane.name ?? t("board.noGroup");
          const color = lane.name ? labelColor(lane.name) : "var(--faint)";
          return (
            <Box
              key={lane.key}
              className={["task-lane", grouped ? "" : "bare", open ? "" : "closed"].filter(Boolean).join(" ")}
              style={{ "--lane": color }}
            >
              {grouped && (
                <Box className="task-lane-head">
                  <button
                    type="button"
                    className="task-lane-toggle"
                    aria-expanded={open}
                    aria-label={tf(open ? "board.collapseGroup" : "board.expandGroup", { group: name })}
                    onClick={() => toggleLane(lane)}
                  >
                    <ExpandMoreRounded className="task-lane-chevron" />
                    <Typography component="span" className="task-lane-name" noWrap>
                      {name}
                    </Typography>
                    <span className="task-lane-count">{lane.tasks.length}</span>
                    <span className="task-lane-progress" aria-hidden>
                      <span style={{ width: `${(done / lane.tasks.length) * 100}%` }} />
                    </span>
                    <Typography component="span" variant="caption" className="task-lane-done">
                      {tf("board.groupDone", { done, total: lane.tasks.length })}
                    </Typography>
                    {/* Collapsed, the lane still says where its work is. */}
                    {!open && (
                      <span className="task-lane-states">
                        {STATE_ORDER.map((state) => {
                          const count = lane.tasks.filter((task) => task.state === state).length;
                          return count ? (
                            <span key={state} style={stateVars(state)} title={STATE_META[state].label}>
                              {count}
                            </span>
                          ) : null;
                        })}
                      </span>
                    )}
                  </button>
                  {lane.name && onMoveGroup && (
                    <IconButton
                      size="small"
                      aria-label={tf("board.groupActions", { group: name })}
                      onClick={(event) => setLaneMenu({ anchor: event.currentTarget, lane })}
                    >
                      <MoreVertRounded fontSize="small" />
                    </IconButton>
                  )}
                </Box>
              )}

              {open && (
                <Box className="task-lane-body">
                  {states.map((state) => {
                    const cellTasks = lane.tasks.filter((task) => task.state === state);
                    return (
                      <TaskColumn
                        key={state}
                        lane={lane.key}
                        state={state}
                        count={cellTasks.length}
                        wide={wide}
                        // Only the cells a drop can land in: same group, another state.
                        dropHint={
                          Boolean(activeTask) &&
                          activeTask!.state !== state &&
                          laneOf(activeTask!) === lane.key
                        }
                      >
                        <SortableContext
                          items={cellTasks.map((task) => task.id)}
                          strategy={wide ? rectSortingStrategy : verticalListSortingStrategy}
                        >
                          {cellTasks.map((task) => (
                            <TaskCard
                              key={task.id}
                              task={task}
                              lane={lane.key}
                              canMove={canMoveTask(task, meId, role)}
                              canEdit={canManage}
                              canColor={isAdminRole(role)}
                              onOpen={onOpen}
                              onMove={onMove}
                              onPin={onPin}
                              onEdit={onEdit}
                              onDelete={onDelete}
                              onColor={onColor}
                            />
                          ))}
                        </SortableContext>
                      </TaskColumn>
                    );
                  })}
                </Box>
              )}
            </Box>
          );
        })}
      </Box>

      <Menu anchorEl={laneMenu?.anchor} open={Boolean(laneMenu)} onClose={() => setLaneMenu(null)}>
        {STATE_ORDER.map((state) => (
          <MenuItem
            key={state}
            disabled={!movable.some((task) => task.state !== state)}
            onClick={() => {
              setLaneMenu(null);
              onMoveGroup?.(
                movable.filter((task) => task.state !== state).map((task) => task.id),
                state
              );
            }}
          >
            {tf("board.moveGroupTo", { state: STATE_META[state].label })}
          </MenuItem>
        ))}
        {menuLane && movable.length === 0 && (
          <MenuItem disabled sx={{ whiteSpace: "normal", maxWidth: 260 }}>
            <Typography variant="caption">{t("board.groupMoveNone")}</Typography>
          </MenuItem>
        )}
      </Menu>

      <DragOverlay dropAnimation={{ duration: 180, easing: "cubic-bezier(.2,0,0,1)" }}>
        {activeTask ? <TaskCard task={activeTask} canMove canEdit={false} overlay /> : null}
      </DragOverlay>
    </DndContext>
  );
}
