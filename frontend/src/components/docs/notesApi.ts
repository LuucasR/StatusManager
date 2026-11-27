import { api } from "../../api";

export const NOTE_TAGS = ["BUG", "SUGGESTION", "IDEA", "QUESTION"] as const;
export type NoteTag = (typeof NOTE_TAGS)[number];

export type ProjectNote = {
  id: number;
  projectId: number;
  text: string;
  tag: NoteTag;
  createdById: number | null;
  createdByName: string;
  /** Null while the note is still open. */
  doneAt: string | null;
  doneByName: string | null;
  createdAt: string;
  updatedAt: string;
};

export const listNotes = (projectId: number) => api<ProjectNote[]>(`/notes?projectId=${projectId}`);

export const createNote = (projectId: number, input: { text: string; tag: NoteTag }) =>
  api<ProjectNote>("/notes", { method: "POST", body: JSON.stringify({ projectId, ...input }) });

export const updateNote = (id: number, input: { text?: string; tag?: NoteTag; done?: boolean }) =>
  api<ProjectNote>(`/notes/${id}`, { method: "PATCH", body: JSON.stringify(input) });

export const deleteNote = (id: number) => api(`/notes/${id}`, { method: "DELETE" });
