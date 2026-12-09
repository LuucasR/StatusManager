import { api } from "../../api";
import type { ChecklistPriority, Task, TaskColor, TaskComment, TaskState } from "./types";

export type TaskPayload = {
  /** Create only: the project the task belongs to. */
  projectId?: number;
  title: string;
  description: string;
  /** The task's group; null = none. */
  groupName: string | null;
  startsAt: string;
  endsAt: string;
  participantIds: number[];
  /**
   * The whole list, in order: the array index becomes the item's position. An
   * entry carrying an `id` is one that already exists and keeps its tick; one
   * without is new.
   */
  checklist: {
    id?: number;
    text: string;
    assigneeIds: number[];
    priority: ChecklistPriority | null;
    label: string | null;
    description: string | null;
  }[];
  autoCompleteOnChecklist: boolean;
  /** Admin only, left out otherwise. null = 14 days after the end. */
  archiveAt?: string | null;
  /** Create only, admin only: save it as a draft instead of publishing it. */
  draft?: boolean;
};

/** One project's board, or every project's tasks (the task pickers) without it. */
export const listTasks = (projectId?: number) =>
  api<Task[]>(projectId ? `/tasks?projectId=${projectId}` : "/tasks");

export const getTask = (id: number) => api<Task>(`/tasks/${id}`);

export const createTask = (payload: TaskPayload) =>
  api<Task>("/tasks", { method: "POST", body: JSON.stringify(payload) });

export const updateTask = (id: number, payload: Partial<TaskPayload>) =>
  api<Task>(`/tasks/${id}`, { method: "PATCH", body: JSON.stringify(payload) });

export const moveTask = (id: number, state: TaskState) =>
  api<Task>(`/tasks/${id}/state`, { method: "PATCH", body: JSON.stringify({ state }) });

export const pinTask = (id: number, pinned: boolean) =>
  api<Task>(`/tasks/${id}/pin`, { method: "PATCH", body: JSON.stringify({ pinned }) });

/**
 * Ticking one item. Its own call and not part of updateTask because it is a
 * different permission: any participant may tick, only a manager may edit the
 * list itself.
 */
export const setChecklistItem = (taskId: number, itemId: number, done: boolean) =>
  api<Task>(`/tasks/${taskId}/checklist/${itemId}`, {
    method: "PATCH",
    body: JSON.stringify({ done }),
  });

/** Checklist order from the detail view: the item ids, in their new order. */
export const reorderChecklist = (taskId: number, itemIds: number[]) =>
  api<Task>(`/tasks/${taskId}/checklist/order`, {
    method: "PUT",
    body: JSON.stringify({ itemIds }),
  });

/** Card order inside one column: that column's task ids, in their new order. */
export const reorderTasks = (state: TaskState, taskIds: number[]) =>
  api<{ success: boolean }>("/tasks/order", {
    method: "PATCH",
    body: JSON.stringify({ state, taskIds }),
  });

/** Admin only. null removes the flag. */
export const setTaskColor = (id: number, color: TaskColor | null) =>
  api<Task>(`/tasks/${id}/color`, { method: "PATCH", body: JSON.stringify({ color }) });

/** Admin only: puts a pending task on the board. */
export const approveTask = (id: number) =>
  api<Task>(`/tasks/${id}/approve`, { method: "POST" });

/** Admin only. The reason is optional and shown to whoever created it. */
/** Puts a draft on the board: clock, chat and the participants' notification. */
export const activateTask = (id: number) => api<Task>(`/tasks/${id}/activate`, { method: "POST" });

export const rejectTask = (id: number, reason: string) =>
  api<Task>(`/tasks/${id}/reject`, {
    method: "POST",
    body: JSON.stringify(reason ? { reason } : {}),
  });

export const deleteTask =(id: number) =>
  api<{ success: boolean }>(`/tasks/${id}`, { method: "DELETE" });

export const addComment = (id: number, body: string) =>
  api<TaskComment>(`/tasks/${id}/comments`, {
    method: "POST",
    body: JSON.stringify({ body }),
  });

/** Filters of the admin's archive. Empty values are left out of the query. */
export type ArchiveFilters = {
  q?: string;
  state?: TaskState;
  participantId?: number;
  projectId?: number;
  /** yyyy-mm-dd, on the end date, both inclusive. */
  from?: string;
  to?: string;
};

/** Admin only: approved tasks that have left the board. */
export const listArchivedTasks = (filters: ArchiveFilters = {}) => {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value !== undefined && value !== "") params.set(key, String(value));
  }
  const query = params.toString();
  return api<Task[]>(`/tasks/archived${query ? `?${query}` : ""}`);
};

/** Admin only: back to the board in `state`, for another 14 days. */
export const restoreTask = (id: number, state: TaskState) =>
  api<Task>(`/tasks/${id}/restore`, { method: "POST", body: JSON.stringify({ state }) });
