import {
  AutorenewRounded,
  CheckCircleRounded,
  RadioButtonUncheckedRounded,
} from "@mui/icons-material";
import type { SvgIconComponent } from "@mui/icons-material";
import type { CSSProperties } from "react";
import { canManageTasks } from "../roles";
import { paperVars } from "../notePaper";
import { t, type TranslationKey } from "../../i18n";

// React.CSSProperties does not accept --* keys, and a direct cast fails.
declare module "react" {
  interface CSSProperties {
    [key: `--${string}`]: string | number | undefined;
  }
}

export type TaskState = "PENDING" | "IN_PROGRESS" | "DONE";

export type TaskParticipant = {
  id: number;
  employeeNumber: number;
  name: string;
};

export type TaskComment = {
  id: number;
  body: string;
  createdAt: string;
  author: TaskParticipant;
};

export type TaskChecklistItem = {
  id: number;
  text: string;
  done: boolean;
  doneAt: string | null;
  /** null = none. Optional: a backend older than priorities does not send it. */
  priority?: ChecklistPriority | null;
  /** Free-text group ("Cinematic"); items sharing one are boxed together. null = none. */
  label?: string | null;
  /** Longer explanation, shown in a popup when the item is clicked. null = none. */
  description?: string | null;
  /** Who is in charge; several people or nobody ([]). Always task participants. */
  assignees: TaskParticipant[];
  /**
   * Who ticked it, null while it is open. May be a snapshot of a deleted
   * account, in which case its id and employeeNumber are 0 - same shape as a
   * message author, and for the same reason.
   */
  doneBy: TaskParticipant | null;
};

/** DRAFT: an admin's task saved without publishing it; admins only see it. */
export type TaskApproval = "APPROVED" | "PENDING" | "REJECTED" | "DRAFT";

/** On the board: approved, or sent by a backend that predates approvals. */
export const isApprovedTask = (task: Task) => (task.approval ?? "APPROVED") === "APPROVED";

/** An admin's unpublished task: off the board, nobody notified, admins only. */
export const isDraftTask = (task: Task) => task.approval === "DRAFT";

export type Task = {
  id: number;
  projectId: number;
  title: string;
  description: string;
  /**
   * The group it belongs to ("Day two"); tasks sharing one share a lane of the
   * board. null = none. Optional: older backends do not send it.
   */
  groupName?: string | null;
  state: TaskState;
  startsAt: string;
  endsAt: string;
  pinned: boolean;
  /** Manual order inside its column. null = never placed by hand. */
  boardPosition: number | null;
  /** Colour flag an admin put on the card, or none. */
  color: TaskColor | null;
  /**
   * Tasks created by anyone but an admin wait for one. Optional: older
   * backends do not send it, and everything they send is on the board.
   */
  approval?: TaskApproval;
  /** Why an admin rejected it, if they said. */
  rejectReason?: string | null;
  reviewedAt?: string | null;
  /** Set while the task is one the end-of-day job paused, cleared when resumed. */
  autoPausedAt: string | null;
  /** Archive date an admin set, or the one a restore gave it. null = the default. */
  archiveAt?: string | null;
  /** When it leaves the board: archiveAt, or endsAt + 14 days. The backend owns the constant. */
  archivesAt: string;
  /**
   * Real time the task spent In progress, CLOSED stretches only, counting the
   * working hours. startsAt/endsAt are just the deadline. Optional: older
   * backends do not send it.
   */
  workedMs?: number;
  /** The open stretch, working hours only, up to measuredAt. Absent on older backends. */
  openWorkedMs?: number;
  /** Whether the open stretch is accruing right now (in progress AND inside working hours). */
  clockRunning?: boolean;
  /** When the backend measured openWorkedMs. */
  measuredAt?: string;
  /** Start of the current In progress stretch, or null when it is not in progress. */
  inProgressSince?: string | null;
  /** The task broken into steps, in the order the author wrote them. */
  checklist: TaskChecklistItem[];
  /** Move the task to Done on its own once every item is ticked. */
  autoCompleteOnChecklist: boolean;
  /** Task chat: the comment thread and the widget thread are the same one. */
  conversationId: number | null;
  /** true when the task is Done or was deleted: read only. */
  chatClosed: boolean;
  createdAt: string;
  updatedAt: string;
  createdBy: TaskParticipant | null;
  participants: TaskParticipant[];
  commentsCount: number;
  /** Only present in the detail response (GET /tasks/:id). */
  comments?: TaskComment[];
  /** Detail only, newest first: everything that happened to the task. */
  history?: TaskEvent[];
};

/**
 * One line of a task's history. Names are snapshots, so a deleted account still
 * reads; actorName null is the system (or a backfilled line with no author).
 * `type` mirrors TASK_EVENT_TYPES in the backend's task-history.ts.
 */
export type TaskEvent = {
  id: number;
  type: string;
  actorId: number | null;
  actorName: string | null;
  targetId: number | null;
  targetName: string | null;
  itemText: string | null;
  detail: string | null;
  createdAt: string;
};

export const STATE_ORDER: TaskState[] = ["PENDING", "IN_PROGRESS", "DONE"];

/**
 * The palette an admin can flag a task with. Mirrors TASK_COLORS in the
 * backend's task-validation.ts; change both together.
 */
export const TASK_COLORS = ["RED", "ORANGE", "YELLOW", "GREEN", "BLUE", "PURPLE"] as const;
export type TaskColor = (typeof TASK_COLORS)[number];

export const TASK_COLOR_HEX: Record<TaskColor, string> = {
  RED: "#e5484d",
  ORANGE: "#f76b15",
  YELLOW: "#e2b100",
  GREEN: "#2eae70",
  BLUE: "#3e7bfa",
  PURPLE: "#8e4ec6",
};

export const taskColorLabel = (color: TaskColor) => t(`taskColor.${color}` as TranslationKey);

/**
 * How urgent a checklist item is, most urgent first. Mirrors the
 * ChecklistPriority enum in the backend's schema.prisma.
 */
export const CHECKLIST_PRIORITIES = ["HIGH", "MEDIUM", "LOW"] as const;
export type ChecklistPriority = (typeof CHECKLIST_PRIORITIES)[number];

/** The theme's semantic tokens, so they hold in every palette and both modes. */
export const CHECKLIST_PRIORITY_COLOR: Record<ChecklistPriority, string> = {
  HIGH: "var(--danger)",
  MEDIUM: "var(--warning)",
  LOW: "var(--success)",
};

export const checklistPriorityLabel = (priority: ChecklistPriority) =>
  t(`checklistPriority.${priority}` as TranslationKey);

/**
 * The board's order: pinned first, then the order somebody dragged the cards
 * into, then - for cards never placed by hand - by start. Mirrors the orderBy
 * of GET /tasks; change both together.
 */
export function compareBoardOrder(a: Task, b: Task) {
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
  if (a.boardPosition !== b.boardPosition) {
    if (a.boardPosition === null) return 1;
    if (b.boardPosition === null) return -1;
    return a.boardPosition - b.boardPosition;
  }
  const byStart = new Date(a.startsAt).getTime() - new Date(b.startsAt).getTime();
  return byStart || a.id - b.id;
}

export type StateMeta = {
  label: string;
  /** Card side bar, column header dot, drop border. */
  accent: string;
  /** Column header background and state pill background. */
  soft: string;
  /** Card hover, and column background when it is the drop target. */
  tint: string;
  /** Text on soft/tint. Contrast verified >= 4.5:1. */
  ink: string;
  Icon: SvgIconComponent;
  empty: string;
};

/**
 * The accents are the same ones used by .status-dot.offline/.working/.available
 * in index.css, so the board and the dashboard read as a single app.
 */
/**
 * Only the accent is a fixed hue; soft/tint/ink are DERIVED from it against
 * the theme surface at paint time.
 *
 * They used to be hardcoded pale hexes, which meant the board stayed white
 * under a dark theme. color-mix() against var(--surface)/var(--text) - both
 * published on :root by ThemeModeProvider - makes them follow light and dark
 * with no extra JS and without touching the call sites that read .soft/.ink
 * as inline style values.
 */
const STATE_ACCENTS: Record<TaskState, { accent: string; Icon: SvgIconComponent }> = {
  PENDING: { accent: "#8a8da0", Icon: RadioButtonUncheckedRounded },
  // The palette's own accent, under the name stateVars does not overwrite.
  IN_PROGRESS: { accent: "var(--accent-base)", Icon: AutorenewRounded },
  DONE: { accent: "#2eae70", Icon: CheckCircleRounded },
};

/** Header and pill background: a light wash of the accent over the surface. */
export const softOf = (accent: string) =>
  `color-mix(in srgb, ${accent} 16%, var(--surface))`;
/** Hover / drop-target background: a fainter wash still. */
export const tintOf = (accent: string) =>
  `color-mix(in srgb, ${accent} 8%, var(--surface))`;
/** Text sitting on soft/tint: the accent pulled towards the body text colour. */
export const inkOf = (accent: string) =>
  `color-mix(in srgb, ${accent} 72%, var(--text))`;

/** `label` and `empty` follow the active language; the styling does not. */
export const STATE_META = STATE_ORDER.reduce((all, state) => {
  const { accent, Icon } = STATE_ACCENTS[state];
  all[state] = {
    accent,
    Icon,
    soft: softOf(accent),
    tint: tintOf(accent),
    ink: inkOf(accent),
    get label() {
      return t(`taskState.${state}` as TranslationKey);
    },
    get empty() {
      return t(`taskState.${state}.empty` as TranslationKey);
    },
  };
  return all;
}, {} as Record<TaskState, StateMeta>);

/**
 * Custom properties so the static CSS can paint according to the state.
 *
 * --soft/--tint/--ink are color-mix() expressions referencing var(--surface)
 * and var(--text), so they re-resolve on their own when the theme flips.
 */
export function stateVars(state: TaskState): CSSProperties {
  const meta = STATE_META[state];
  return {
    "--accent": meta.accent,
    "--soft": meta.soft,
    "--tint": meta.tint,
    "--ink": meta.ink,
  };
}

/**
 * A task note: the state colours (which the pin uses) plus the shared paper.
 */
export function noteVars(task: Task): CSSProperties {
  return { ...stateVars(task.state), ...paperVars(task.id) };
}

/**
 * Hues without the yellow-lime band (40-110), ordered so consecutive ids land
 * far apart. At S 55% / L 32% with white text the worst case (cyan 168) gives
 * 4.7:1 -> AA. Do not raise the lightness: at 36% it drops to 3.8:1.
 */
const AVATAR_HUES = [231, 350, 168, 292, 24, 200, 322, 145, 262, 12];

export function participantColor(id: number) {
  return `hsl(${AVATAR_HUES[Math.abs(id) % AVATAR_HUES.length]} 55% 32%)`;
}

/** Board managers move and pin any task; everyone else only their own. */
export function canMoveTask(task: Task, meId?: number, role?: string) {
  if (canManageTasks(role)) return true;
  if (!meId) return false;
  return task.participants.some((participant) => participant.id === meId);
}

/** Ticked over total. `total: 0` is what every "has a checklist?" check reads. */
export function checklistProgress(task: Task) {
  return {
    done: task.checklist.filter((item) => item.done).length,
    total: task.checklist.length,
  };
}

/** Days before the cutoff at which the card starts warning. */
export const ARCHIVE_WARNING_DAYS = 3;

/** Whole days left before it is archived. Negative = past the cutoff. */
export function daysUntilArchive(task: Task, now = Date.now()) {
  return Math.ceil((new Date(task.archivesAt).getTime() - now) / 86_400_000);
}
