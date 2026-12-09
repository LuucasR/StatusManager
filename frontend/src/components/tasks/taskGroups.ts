import { labelKey } from "./checklistLabels";
import type { Task } from "./types";

/**
 * Task groups ("Day two"): an optional free-text name per task. Tasks sharing
 * one are drawn in the same lane of the board.
 *
 * Same comparison as checklist labels: "Day two" and "day two" are one group,
 * so a difference in case or accents never splits a lane in two. The lane shows
 * the spelling of its earliest task.
 */
export const groupKey = (name: string | null | undefined) => labelKey(name);

/** Lane key of the tasks with no group. Not a valid folded name: it has a NUL. */
export const NO_GROUP = "\u0000none";

export type TaskLane = {
  key: string;
  /** null = the "No group" lane. */
  name: string | null;
  tasks: Task[];
};

/**
 * The board's lanes, in reading order: groups by their earliest start (so
 * "Day one" comes before "Day two" without anybody numbering them), then the
 * tasks without a group at the bottom. `tasks` keep the order they came in.
 */
export function buildLanes(tasks: Task[]): TaskLane[] {
  const lanes = new Map<string, TaskLane & { first: number }>();
  for (const task of tasks) {
    const key = groupKey(task.groupName) ?? NO_GROUP;
    const start = new Date(task.startsAt).getTime();
    const lane = lanes.get(key);
    if (lane) {
      lane.tasks.push(task);
      if (start < lane.first) {
        lane.first = start;
        if (lane.name !== null) lane.name = task.groupName!.trim();
      }
    } else {
      lanes.set(key, {
        key,
        name: key === NO_GROUP ? null : task.groupName!.trim(),
        tasks: [task],
        first: start,
      });
    }
  }
  return [...lanes.values()]
    .sort((a, b) => {
      if (a.key === NO_GROUP) return 1;
      if (b.key === NO_GROUP) return -1;
      return a.first - b.first || a.name!.localeCompare(b.name!);
    })
    .map(({ first: _first, ...lane }) => lane);
}

/** Every group of these tasks, once each, for the form's suggestions. */
export function groupNames(tasks: Task[]) {
  return buildLanes(tasks)
    .filter((lane) => lane.name !== null)
    .map((lane) => lane.name!);
}
