import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  ChatBubbleOutlineRounded,
  CheckRounded,
  ChecklistRounded,
  FlagRounded,
  Inventory2Rounded,
  BedtimeRounded,
  MoreVertRounded,
  PersonOffRounded,
  PushPinRounded,
  ScheduleRounded,
} from "@mui/icons-material";
import {
  Avatar,
  AvatarGroup,
  Box,
  Divider,
  IconButton,
  ListItemIcon,
  ListItemText,
  Menu,
  MenuItem,
  Paper,
  Tooltip,
  Typography,
} from "@mui/material";
import { useState } from "react";
import { formatMsDuration, formatRange, useTaskWorkedMs } from "./datetime";
import {
  ARCHIVE_WARNING_DAYS,
  STATE_META,
  STATE_ORDER,
  TASK_COLORS,
  TASK_COLOR_HEX,
  checklistProgress,
  daysUntilArchive,
  participantColor,
  stateVars,
  taskColorLabel,
  type Task,
  type TaskColor,
  type TaskState,
} from "./types";
import { t, tf } from "../../i18n";

type Props = {
  task: Task;
  canMove: boolean;
  canEdit: boolean;
  /** Admin only: the colour flag entries in the menu. */
  canColor?: boolean;
  /** Copy drawn inside the DragOverlay: no drag, no menu. */
  overlay?: boolean;
  /** The board lane (group) it sits in; a drop only lands in its own. */
  lane?: string;
  onOpen?: (task: Task) => void;
  onMove?: (taskId: number, state: TaskState) => void;
  onPin?: (task: Task, pinned: boolean) => void;
  onEdit?: (task: Task) => void;
  onDelete?: (task: Task) => void;
  onColor?: (task: Task, color: TaskColor | null) => void;
};

function initials(name: string) {
  return name
    .split(" ")
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase())
    .join("");
}

function archiveLabel(days: number) {
  if (days <= 0) return t("board.archivesToday");
  if (days === 1) return t("board.archivesTomorrow");
  return tf("board.archivesInDays", { days });
}

export default function TaskCard({
  task,
  canMove,
  canEdit,
  canColor = false,
  overlay = false,
  lane,
  onOpen,
  onMove,
  onPin,
  onEdit,
  onDelete,
  onColor,
}: Props) {
  const [menuAnchor, setMenuAnchor] = useState<null | HTMLElement>(null);
  const workedMs = useTaskWorkedMs(task);
  const meta = STATE_META[task.state];

  // Sortable rather than merely draggable: the same drag both moves a card to
  // another column and places it among the cards of its own. The overlay mounts
  // a second TaskCard with the same task.id; without the prefix there would be
  // two draggables sharing an id and the drag breaks.
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: overlay ? `overlay-${task.id}` : task.id,
    disabled: !canMove || overlay,
    data: { state: task.state, lane },
  });

  const daysLeft = daysUntilArchive(task);
  const showArchiveWarning = !task.pinned && daysLeft <= ARCHIVE_WARNING_DAYS;
  const progress = checklistProgress(task);

  const dragProps = overlay ? {} : { ref: setNodeRef, ...attributes, ...listeners };
  const flag = task.color ? TASK_COLOR_HEX[task.color] : undefined;

  return (
    // The Paper is only the draggable anchor: dnd-kit writes `transform` onto it,
    // so it has to stay free of one of its own. The visible card is .task-tile.
    <Paper
      {...dragProps}
      elevation={0}
      style={{
        ...stateVars(task.state),
        "--task-flag": flag,
        ...(overlay ? {} : { transform: CSS.Translate.toString(transform), transition }),
      }}
      className={[
        "task-card",
        task.pinned ? "pinned" : "",
        flag ? "flagged" : "",
        task.state === "DONE" ? "is-done" : "",
        isDragging && !overlay ? "dragging" : "",
        overlay ? "task-card-overlay" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      sx={{
        cursor: overlay ? "grabbing" : canMove ? "grab" : "default",
        "&:active": { cursor: canMove ? "grabbing" : "default" },
      }}
    >
      <Box className="task-tile">
        {/* Colour cannot be the only carrier of the state. */}
        <span className="sr-only">{tf("board.statusLabel", { state: meta.label })}</span>
        {task.color && (
          <span className="sr-only">
            {tf("board.flaggedLabel", { color: taskColorLabel(task.color) })}
          </span>
        )}

        <Box className="task-tile-top">
          {task.color && (
            <Tooltip title={taskColorLabel(task.color)}>
              <FlagRounded className="task-tile-icon" sx={{ color: flag }} aria-hidden />
            </Tooltip>
          )}
          {task.pinned && (
            <Tooltip title={t("board.pinnedTooltip")}>
              <PushPinRounded className="task-tile-icon pin" aria-label={t("board.pinnedLabel")} />
            </Tooltip>
          )}
          <Typography component="span" className="task-card-title" onClick={() => onOpen?.(task)}>
            {task.title}
          </Typography>

          {!overlay && (
            <IconButton
              size="small"
              className="task-tile-menu"
              aria-label={tf("board.cardActions", { title: task.title })}
              onClick={(event) => {
                event.stopPropagation();
                setMenuAnchor(event.currentTarget);
              }}
              // dnd-kit's sensors swallow the event unless we stop it here.
              onPointerDown={(event) => event.stopPropagation()}
              onMouseDown={(event) => event.stopPropagation()}
              onTouchStart={(event) => event.stopPropagation()}
            >
              <MoreVertRounded fontSize="small" />
            </IconButton>
          )}
        </Box>

        {task.description && (
          <Typography component="p" className="task-card-desc">
            {task.description}
          </Typography>
        )}

        {progress.total > 0 && (
          <Box
            className="task-tile-bar"
            role="img"
            // The bare bar means nothing read out on its own.
            aria-label={tf("board.checklistProgress", progress)}
          >
            <span style={{ width: `${(progress.done / progress.total) * 100}%` }} />
          </Box>
        )}

        <Box className="task-tile-meta">
          <span className="task-tile-fact">
            <ScheduleRounded aria-hidden />
            {formatRange(task.startsAt, task.endsAt)}
          </span>
          {progress.total > 0 && (
            <span className="task-tile-fact" aria-hidden>
              <ChecklistRounded />
              {progress.done}/{progress.total}
            </span>
          )}
          {task.commentsCount > 0 && (
            <span
              className="task-tile-fact"
              aria-label={tf("board.commentCount", { count: task.commentsCount })}
            >
              <ChatBubbleOutlineRounded aria-hidden />
              {task.commentsCount}
            </span>
          )}
          {/* Real time spent In progress; the range is only the deadline. */}
          {(workedMs > 0 || task.inProgressSince) && (
            <span className="task-tile-fact">
              {tf("task.realTimeChip", { time: formatMsDuration(workedMs) })}
            </span>
          )}
          {task.autoPausedAt && (
            <Tooltip title={t("board.pausedOvernight")}>
              <span className="task-tile-fact" aria-label={t("board.pausedOvernight")}>
                <BedtimeRounded aria-hidden />
              </span>
            </Tooltip>
          )}
          {showArchiveWarning && (
            <span className="task-tile-fact warn">
              <Inventory2Rounded aria-hidden />
              {archiveLabel(daysLeft)}
            </span>
          )}

          <Box className="task-tile-people">
            {task.participants.length === 0 ? (
              <Tooltip title={t("board.noParticipants")}>
                <span className="task-tile-fact warn" aria-label={t("board.noParticipants")}>
                  <PersonOffRounded aria-hidden />
                </span>
              </Tooltip>
            ) : (
              <AvatarGroup
                max={4}
                sx={{
                  "& .MuiAvatar-root": {
                    width: 22,
                    height: 22,
                    fontSize: 10,
                    fontWeight: 700,
                    borderWidth: 1.5,
                    borderColor: "var(--surface)",
                  },
                }}
              >
                {task.participants.map((participant) => (
                  <Tooltip
                    key={participant.id}
                    title={`#${participant.employeeNumber} ${participant.name}`}
                  >
                    <Avatar sx={{ bgcolor: participantColor(participant.id), color: "#fff" }}>
                      {initials(participant.name)}
                    </Avatar>
                  </Tooltip>
                ))}
              </AvatarGroup>
            )}
          </Box>
        </Box>
      </Box>

      <Menu anchorEl={menuAnchor} open={Boolean(menuAnchor)} onClose={() => setMenuAnchor(null)}>
        <MenuItem
          onClick={() => {
            setMenuAnchor(null);
            onOpen?.(task);
          }}
        >
          {t("common.viewDetail")}
        </MenuItem>

        <MenuItem
          disabled={!canMove}
          onClick={() => {
            setMenuAnchor(null);
            onPin?.(task, !task.pinned);
          }}
        >
          {task.pinned ? t("board.unpin") : t("board.pin")}
        </MenuItem>

        {/* Accessible alternative to drag and drop: keyboard and touch guaranteed. */}
        {STATE_ORDER.map((state) => (
          <MenuItem
            key={state}
            disabled={!canMove || state === task.state}
            onClick={() => {
              setMenuAnchor(null);
              onMove?.(task.id, state);
            }}
          >
            {tf("board.moveTo", { state: STATE_META[state].label })}
          </MenuItem>
        ))}

        {!canMove && (
          <MenuItem disabled sx={{ whiteSpace: "normal", maxWidth: 240 }}>
            {/* Same sentence the API answers with, so the rule reads identically
                whether you are stopped by the UI or by the server. */}
            <Typography variant="caption">{t("error.MOVE_NOT_ALLOWED")}</Typography>
          </MenuItem>
        )}

        {canColor && [
          <Divider key="color-divider" />,
          <MenuItem key="color-heading" disabled sx={{ opacity: "1 !important" }}>
            <Typography variant="overline" color="text.secondary">
              {t("board.colorFlag")}
            </Typography>
          </MenuItem>,
          ...TASK_COLORS.map((color) => (
            <MenuItem
              key={color}
              dense
              selected={task.color === color}
              onClick={() => {
                setMenuAnchor(null);
                onColor?.(task, color);
              }}
            >
              <ListItemIcon>
                <FlagRounded fontSize="small" sx={{ color: TASK_COLOR_HEX[color] }} />
              </ListItemIcon>
              <ListItemText primary={taskColorLabel(color)} />
              {task.color === color && <CheckRounded fontSize="small" sx={{ ml: 1 }} />}
            </MenuItem>
          )),
          <MenuItem
            key="color-none"
            dense
            disabled={!task.color}
            onClick={() => {
              setMenuAnchor(null);
              onColor?.(task, null);
            }}
          >
            <ListItemIcon />
            <ListItemText primary={t("taskColor.none")} />
          </MenuItem>,
          <Divider key="color-divider-end" />,
        ]}

        {canEdit && [
          <MenuItem
            key="edit"
            onClick={() => {
              setMenuAnchor(null);
              onEdit?.(task);
            }}
          >
            {t("common.edit")}
          </MenuItem>,
          <MenuItem
            key="delete"
            sx={{ color: "error.main" }}
            onClick={() => {
              setMenuAnchor(null);
              onDelete?.(task);
            }}
          >
            {t("common.delete")}
          </MenuItem>,
        ]}
      </Menu>
    </Paper>
  );
}
