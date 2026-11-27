import { Chip } from "@mui/material";
import type { ComponentProps } from "react";
import { t, type TranslationKey } from "../../i18n";
import type { NoteTag } from "./notesApi";

/** Each tag's palette colour: its chips, its box on the GDD page, its tick boxes. */
export const NOTE_TAG_COLOR: Record<NoteTag, "error" | "info" | "success" | "warning"> = {
  BUG: "error",
  SUGGESTION: "info",
  IDEA: "success",
  QUESTION: "warning",
};

export const tagLabel = (tag: NoteTag) => t(`notes.tag.${tag}` as TranslationKey);

/** A tag as a coloured chip; `label` overrides the plain tag name. */
export function TagChip({ tag, ...rest }: { tag: NoteTag } & Omit<ComponentProps<typeof Chip>, "color">) {
  return <Chip size="small" label={tagLabel(tag)} color={NOTE_TAG_COLOR[tag]} {...rest} />;
}
