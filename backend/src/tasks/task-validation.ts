import { ChecklistPriority, TaskState } from "@prisma/client";
import { z } from "zod";

/**
 * z.coerce.date() and not z.string().datetime(): the frontend sends what
 * <input type="datetime-local"> produces run through toISOString(), but
 * coercing also tolerates the offset-less variants without breaking.
 */
const dateInput = z.coerce.date();

/**
 * The task's group ("Day two"). Blank clears it, like null; absent on update =
 * leave it as it is, so clients built before groups (the Android app ships its
 * bundle) do not wipe it when they save.
 */
const groupName = z
  .string()
  .trim()
  .max(60)
  .nullable()
  .optional()
  .transform((value) => (value === undefined ? undefined : value || null));

const participantIds = z
  .array(z.number().int().positive())
  .min(1, "The task needs at least one participant")
  .max(50);

/**
 * The whole checklist, sent as an ordered array: the index IS the position.
 *
 * An item carrying an `id` is one that already exists and whose `done` has to
 * survive the edit; one without is new. That distinction is what lets the update
 * route diff instead of replacing, the same lesson TaskParticipant already
 * learned - except here a blind rewrite would not just reshuffle the order, it
 * would untick every box each time somebody fixed a typo in the title.
 */
const checklist = z
  .array(
    z.object({
      id: z.number().int().positive().optional(),
      text: z.string().trim().min(1).max(200),
      // Everybody in charge of the item; [] = nobody.
      assigneeIds: z.array(z.number().int().positive()).max(50).optional(),
      // null = no priority. Absent = leave it as it is, unlike assigneeIds:
      // clients built before priorities existed (the Android app ships its
      // bundle) never send it, and saving from them must not wipe it.
      priority: z.nativeEnum(ChecklistPriority).nullable().optional(),
      // Optional group of the item. Same absent-means-keep rule as the
      // priority; "" or blank clears it, like null.
      label: z
        .string()
        .trim()
        .max(40)
        .nullable()
        .optional()
        .transform((value) => (value === undefined ? undefined : value || null)),
      // Longer explanation, shown in a popup. Same absent-means-keep rule.
      description: z
        .string()
        .trim()
        .max(2000)
        .nullable()
        .optional()
        .transform((value) => (value === undefined ? undefined : value || null)),
      // LEGACY single assignee, still accepted from clients built before an item
      // could have several people (the Android app ships its bundle). Only read
      // when assigneeIds is absent.
      assigneeId: z.number().int().positive().nullable().optional(),
    })
  )
  .max(100)
  .transform((items) =>
    items.map(({ assigneeId, assigneeIds, ...item }) => ({
      ...item,
      assigneeIds: [...new Set(assigneeIds ?? (assigneeId ? [assigneeId] : []))],
    }))
  );

export const createTaskSchema = z
  .object({
    // Every task lives in a project; the route checks that it exists.
    projectId: z.number().int().positive(),
    title: z.string().trim().min(3).max(120),
    description: z.string().trim().min(1).max(2000),
    groupName,
    startsAt: dateInput,
    endsAt: dateInput,
    state: z.nativeEnum(TaskState).optional().default(TaskState.PENDING),
    participantIds,
    checklist: checklist.optional().default([]),
    autoCompleteOnChecklist: z.boolean().optional().default(false),
    // ADMIN only, enforced in the route. null/absent = 14 days after endsAt.
    archiveAt: dateInput.nullable().optional(),
    // ADMIN only, enforced in the route: save it as a draft, off the board and
    // seen by admins only, until an admin activates it.
    draft: z.boolean().optional().default(false),
  })
  .superRefine((value, context) => {
    if (value.endsAt <= value.startsAt) {
      context.addIssue({
        code: "custom",
        path: ["endsAt"],
        message: "The end date must be after the start date",
      });
    }
    if (value.archiveAt && value.archiveAt <= value.endsAt) {
      context.addIssue({
        code: "custom",
        path: ["archiveAt"],
        message: "The archive date must be after the end date",
      });
    }
  });

/**
 * Every field is optional, so the endsAt > startsAt comparison cannot live here
 * (the body may carry only one of the two). It is validated in the handler
 * against the already-persisted values.
 */
export const updateTaskSchema = z
  .object({
    title: z.string().trim().min(3).max(120).optional(),
    description: z.string().trim().min(1).max(2000).optional(),
    groupName,
    startsAt: dateInput.optional(),
    endsAt: dateInput.optional(),
    state: z.nativeEnum(TaskState).optional(),
    participantIds: participantIds.optional(),
    checklist: checklist.optional(),
    autoCompleteOnChecklist: z.boolean().optional(),
    // ADMIN only, enforced in the route. null goes back to the default.
    archiveAt: dateInput.nullable().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: "There are no changes to apply",
  });

export const changeTaskStateSchema = z.object({
  state: z.nativeEnum(TaskState),
});

/** Bringing an archived task back: the column it lands in. */
export const restoreTaskSchema = z.object({
  state: z.nativeEnum(TaskState),
});

/** Filters of the admin's archive (GET /tasks/archived), all optional. */
export const archivedTasksQuerySchema = z.object({
  projectId: z.coerce.number().int().positive().optional(),
  q: z.string().trim().max(120).optional(),
  state: z.nativeEnum(TaskState).optional(),
  participantId: z.coerce.number().int().positive().optional(),
  // yyyy-mm-dd, on endsAt, both ends inclusive.
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

/**
 * An explicit boolean and not a toggle that flips: with socket broadcast and an
 * optimistic UI, two clicks or two clients would leave the state undetermined.
 */
export const changeTaskPinSchema = z.object({
  pinned: z.boolean(),
});

/**
 * Ticking one checklist item. An explicit boolean rather than a toggle, for the
 * same reason as changeTaskPinSchema: with a socket broadcast and an optimistic
 * UI, two clicks would leave the state undetermined.
 */
export const setChecklistItemSchema = z.object({
  done: z.boolean(),
});

/**
 * Appending items to an existing task's checklist, without sending the whole
 * list back: the existing items are not part of the request, so nothing can be
 * deleted or unticked by a caller that read the task a moment too early.
 */
export const addChecklistItemsSchema = z.object({
  items: checklist.refine((items) => items.length > 0, "Add at least one item").refine(
    (items) => items.every((item) => item.id === undefined),
    "New items cannot carry an id"
  ),
});

/**
 * Drag to reorder inside a task's checklist: the item ids in their new order.
 * Must be exactly the task's current items, checked in the route.
 */
export const reorderChecklistSchema = z.object({
  itemIds: z.array(z.number().int().positive()).max(100),
});

/**
 * Drag to reorder cards inside one board column: the task ids of that column in
 * their new order. The state travels too so a card that was moved to another
 * column in the meantime is skipped rather than given a position there.
 */
export const reorderTasksSchema = z.object({
  state: z.nativeEnum(TaskState),
  taskIds: z.array(z.number().int().positive()).max(500),
});

/** The fixed palette an admin can flag a task with. Mirrored in the frontend. */
export const TASK_COLORS = ["RED", "ORANGE", "YELLOW", "GREEN", "BLUE", "PURPLE"] as const;

/** null removes the flag. */
export const changeTaskColorSchema = z.object({
  color: z.enum(TASK_COLORS).nullable(),
});

export const createCommentSchema = z.object({
  body: z.string().trim().min(1, "The comment cannot be empty").max(1000),
});
