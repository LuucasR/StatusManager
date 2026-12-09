import { Prisma } from "@prisma/client";
import { taskArchivesAt } from "./task-state";
import { PROGRESS_SEGMENTS_SELECT, inProgressSince, workedProgress } from "./task-timing";
import type { WorkCalendar } from "../workday/work-calendar";

const EMPLOYEE_SUMMARY = {
  select: { id: true, employeeNumber: true, name: true },
} satisfies Prisma.EmployeeDefaultArgs;

/**
 * Shape returned by the board listing. The task thread has lived in
 * Conversation/Message since the merge with chat, but the DTO still exposes
 * `commentsCount` and `comments` in their previous shape so the frontend does
 * not break.
 */
export const TASK_INCLUDE = {
  createdBy: EMPLOYEE_SUMMARY,
  participants: {
    select: { employee: EMPLOYEE_SUMMARY },
    orderBy: { addedAt: "asc" },
  },
  // In the LIST include and not only in the detail one: the board card shows the
  // progress, so leaving it out would cost one GET /tasks/:id per card.
  checklist: {
    select: {
      id: true,
      text: true,
      done: true,
      doneAt: true,
      doneByName: true,
      doneBy: EMPLOYEE_SUMMARY,
      priority: true,
      label: true,
      description: true,
      assignees: {
        select: { employee: EMPLOYEE_SUMMARY },
        orderBy: { addedAt: "asc" },
      },
    },
    orderBy: { position: "asc" },
  },
  conversation: {
    select: { id: true, closed: true, _count: { select: { messages: true } } },
  },
  progressSegments: PROGRESS_SEGMENTS_SELECT,
} satisfies Prisma.TaskInclude;

/** Detail shape: adds the message thread. */
export const TASK_DETAIL_INCLUDE = {
  ...TASK_INCLUDE,
  conversation: {
    select: {
      id: true,
      closed: true,
      _count: { select: { messages: true } },
      messages: {
        // Capped at 100: anything older is paged from the chat window, and
        // commentsCount still shows the real total.
        take: 100,
        orderBy: { id: "desc" },
        select: {
          id: true,
          body: true,
          createdAt: true,
          authorName: true,
          author: EMPLOYEE_SUMMARY,
        },
      },
    },
  },
  // Newest first; capped like the thread, a task with more than this many lines
  // has its oldest ones cut rather than a dialog that never ends.
  events: {
    take: 300,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: {
      id: true,
      type: true,
      actorId: true,
      actorName: true,
      targetId: true,
      targetName: true,
      itemText: true,
      detail: true,
      createdAt: true,
    },
  },
} satisfies Prisma.TaskInclude;

type TaskWithInclude = Prisma.TaskGetPayload<{ include: typeof TASK_INCLUDE }>;
type TaskWithDetail = Prisma.TaskGetPayload<{ include: typeof TASK_DETAIL_INCLUDE }>;

/** Flattens participants so the frontend does not have to walk `p.employee.name`. */
export function toTaskDto(task: TaskWithInclude | TaskWithDetail, calendar: WorkCalendar) {
  return {
    id: task.id,
    projectId: task.projectId,
    title: task.title,
    description: task.description,
    // Tasks sharing a group are drawn in one lane of the board. null = none.
    groupName: task.groupName,
    state: task.state,
    startsAt: task.startsAt,
    endsAt: task.endsAt,
    pinned: task.pinned,
    // Lets the board tell a task the end-of-day job paused from one nobody ever
    // started: both sit in PENDING and would otherwise look identical.
    autoPausedAt: task.autoPausedAt,
    // Manual order inside the column (null = never placed by hand) and the
    // admin's colour flag.
    boardPosition: task.boardPosition,
    color: task.color,
    // Tasks created by a non-admin wait for an admin before reaching the board.
    approval: task.approval,
    rejectReason: task.rejectReason,
    reviewedAt: task.reviewedAt,
    checklist: task.checklist.map((item) => ({
      id: item.id,
      text: item.text,
      done: item.done,
      doneAt: item.doneAt,
      priority: item.priority,
      label: item.label,
      description: item.description,
      assignees: item.assignees.map((link) => link.employee),
      // LEGACY: the first assignee, for clients built before an item could have
      // several people (the Android app ships its bundle).
      assignee: item.assignees[0]?.employee ?? null,
      // The account may have been deleted (doneById is SetNull); the name comes
      // from the snapshot, exactly like a message's author.
      doneBy:
        item.doneBy ??
        (item.doneByName
          ? { id: 0, employeeNumber: 0, name: item.doneByName }
          : null),
    })),
    autoCompleteOnChecklist: task.autoCompleteOnChecklist,
    // Real time spent in IN_PROGRESS (startsAt/endsAt are only the deadline),
    // counting the working hours only (task-timing.ts). workedMs covers the
    // CLOSED stretches; openWorkedMs the open one up to measuredAt, and the
    // client ticks on from there only while clockRunning. Clients built before
    // this (the Android app ships its bundle) still add now - inProgressSince.
    ...workedProgress(task.progressSegments, calendar),
    inProgressSince: inProgressSince(task.progressSegments),
    // Always computed, even when pinned: the frontend needs it to tell
    // "pinned and current" from "pinned and already past the cutoff", and it
    // keeps the 14-day constant living in one place.
    archiveAt: task.archiveAt,
    archivesAt: taskArchivesAt(task),
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    createdBy: task.createdBy,
    participants: task.participants.map((link) => link.employee),
    conversationId: task.conversation?.id ?? null,
    chatClosed: task.conversation?.closed ?? false,
    commentsCount: task.conversation?._count.messages ?? 0,
    comments:
      task.conversation && "messages" in task.conversation
        ? [...task.conversation.messages].reverse().map((message) => ({
            id: message.id,
            body: message.body,
            createdAt: message.createdAt,
            // The author may have been deleted (authorId is SetNull); the name
            // comes from the snapshot so the history stays readable.
            author: message.author ?? {
              id: 0,
              employeeNumber: 0,
              name: message.authorName,
            },
          }))
        : undefined,
    // Detail only: the history box of the task dialog.
    history: "events" in task ? task.events : undefined,
  };
}
