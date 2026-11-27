import { fold } from "../tasks/checklistFilter";
import { departmentLabel } from "./noteTags";
import type { NoteDepartment, NoteTag, ProjectNote } from "./notesApi";

export type NoteFilters = {
  query: string;
  /** Who wrote the note: any of them. [] = no filter. */
  authors: number[];
  /** [] = every tag. */
  tags: NoteTag[];
  /** Any of these departments; "NONE" = notes with no department. [] = no filter. */
  departments: (NoteDepartment | "NONE")[];
  status: "all" | "open" | "done";
};

export const EMPTY_NOTE_FILTERS: NoteFilters = {
  query: "",
  authors: [],
  tags: [],
  departments: [],
  status: "all",
};

export const hasNoteFilters = (filters: NoteFilters) =>
  filters.query.trim() !== "" ||
  filters.authors.length > 0 ||
  filters.tags.length > 0 ||
  filters.departments.length > 0 ||
  filters.status !== "all";

/** The text matches the note itself, its department, its author or whoever ticked it off. */
export function filterNotes(notes: ProjectNote[], filters: NoteFilters) {
  const query = fold(filters.query.trim());
  return notes.filter((note) => {
    if (filters.status === "open" && note.doneAt) return false;
    if (filters.status === "done" && !note.doneAt) return false;
    if (filters.tags.length > 0 && !filters.tags.includes(note.tag)) return false;
    if (filters.departments.length > 0 && !filters.departments.includes(note.department ?? "NONE")) return false;
    if (filters.authors.length > 0 && (note.createdById === null || !filters.authors.includes(note.createdById))) {
      return false;
    }
    if (!query) return true;
    return (
      fold(note.text).includes(query) ||
      (note.department !== null && fold(departmentLabel(note.department)).includes(query)) ||
      fold(note.createdByName).includes(query) ||
      fold(note.doneByName ?? "").includes(query)
    );
  });
}

/** Open ones first, newest first; done ones after, most recently ticked first. */
export function sortNotes(notes: ProjectNote[]) {
  return [...notes].sort((a, b) => {
    if (Boolean(a.doneAt) !== Boolean(b.doneAt)) return a.doneAt ? 1 : -1;
    const key = (note: ProjectNote) => note.doneAt ?? note.createdAt;
    return key(b).localeCompare(key(a));
  });
}

/** Everybody who wrote at least one note, by name: the options of the author filter. */
export function noteAuthors(notes: ProjectNote[]) {
  const byId = new Map<number, string>();
  for (const note of notes) if (note.createdById !== null) byId.set(note.createdById, note.createdByName);
  return [...byId].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name));
}
