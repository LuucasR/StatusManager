import { useDroppable } from "@dnd-kit/core";
import { Box } from "@mui/material";
import type { ReactNode } from "react";
import { STATE_META, stateVars, type TaskState } from "./types";
import { t, tf } from "../../i18n";

/** Droppable id of one cell: a lane crossed with a state. */
const cellId = (lane: string, state: TaskState) => `cell|${lane}|${state}`;

type Props = {
  lane: string;
  state: TaskState;
  count: number;
  /** true while dragging a card of this lane that comes from another state. */
  dropHint: boolean;
  /** Only one state shown: the cards flow in a grid instead of a single file. */
  wide: boolean;
  children: ReactNode;
};

/**
 * One cell of the board: the cards of one group in one state. Droppable on its
 * own so a card can land in a cell with no cards to drop onto.
 */
export default function TaskColumn({ lane, state, count, dropHint, wide, children }: Props) {
  const { setNodeRef, isOver } = useDroppable({
    id: cellId(lane, state),
    data: { state, lane },
  });
  const meta = STATE_META[state];

  return (
    <Box
      ref={setNodeRef}
      style={stateVars(state)}
      className={["task-cell", wide ? "wide" : "", isOver && dropHint ? "over" : "", dropHint ? "hint" : ""]
        .filter(Boolean)
        .join(" ")}
      // The state header is out of sight on a long board; this keeps the cell
      // named for a screen reader.
      role="group"
      aria-label={meta.label}
    >
      {count === 0 && !(isOver && dropHint) ? (
        <Box className="task-cell-empty">{dropHint ? tf("board.dropInto", { state: meta.label }) : t("board.cellEmpty")}</Box>
      ) : (
        children
      )}
    </Box>
  );
}
