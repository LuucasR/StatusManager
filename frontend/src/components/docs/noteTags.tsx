import { Chip, MenuItem, TextField } from "@mui/material";
import type { ComponentProps } from "react";
import { t, type TranslationKey } from "../../i18n";
import { NOTE_DEPARTMENTS, type NoteDepartment, type NoteTag } from "./notesApi";

/** Each tag's palette colour: its chips, its box on the GDD page, its tick boxes. */
export const NOTE_TAG_COLOR: Record<NoteTag, "error" | "info" | "success" | "warning"> = {
  BUG: "error",
  SUGGESTION: "info",
  IDEA: "success",
  QUESTION: "warning",
};

export const tagLabel = (tag: NoteTag) => t(`notes.tag.${tag}` as TranslationKey);

export const departmentLabel = (department: NoteDepartment) =>
  t(`notes.department.${department}` as TranslationKey);

/** A tag as a coloured chip; `label` overrides the plain tag name. */
export function TagChip({ tag, ...rest }: { tag: NoteTag } & Omit<ComponentProps<typeof Chip>, "color">) {
  return <Chip size="small" label={tagLabel(tag)} color={NOTE_TAG_COLOR[tag]} {...rest} />;
}

/** Picks a note's department, or none. */
export function DepartmentSelect({
  value,
  onChange,
}: {
  value: NoteDepartment | null;
  onChange: (next: NoteDepartment | null) => void;
}) {
  return (
    <TextField
      select
      size="small"
      label={t("notes.department")}
      value={value ?? ""}
      onChange={(event) => onChange((event.target.value || null) as NoteDepartment | null)}
      sx={{ minWidth: 180 }}
      slotProps={{ select: { displayEmpty: true }, inputLabel: { shrink: true } }}
    >
      <MenuItem value="">
        <em>{t("notes.noDepartment")}</em>
      </MenuItem>
      {NOTE_DEPARTMENTS.map((item) => (
        <MenuItem key={item} value={item}>
          {departmentLabel(item)}
        </MenuItem>
      ))}
    </TextField>
  );
}
