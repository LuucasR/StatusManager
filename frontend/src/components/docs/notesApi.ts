import { api } from "../../api";
import { getApiUrl } from "../../serverConfig";

export const NOTE_TAGS = ["BUG", "SUGGESTION", "IDEA", "QUESTION"] as const;
export type NoteTag = (typeof NOTE_TAGS)[number];

/** A note's sub-category: the studio department it concerns. */
export const NOTE_DEPARTMENTS = [
  "PROGRAMMING",
  "GAME_DESIGN",
  "LEVEL_DESIGN",
  "ART",
  "MODELING",
  "ANIMATION",
  "VFX",
  "UI_UX",
  "AUDIO",
  "NARRATIVE",
  "QA",
  "PRODUCTION",
  "MARKETING",
] as const;
export type NoteDepartment = (typeof NOTE_DEPARTMENTS)[number];

export type ProjectNote = {
  id: number;
  projectId: number;
  text: string;
  tag: NoteTag;
  /** Null when nobody said which department it is for. */
  department: NoteDepartment | null;
  createdById: number | null;
  createdByName: string;
  /** Null while the note is still open. */
  doneAt: string | null;
  doneByName: string | null;
  createdAt: string;
  updatedAt: string;
};

export const listNotes = (projectId: number) => api<ProjectNote[]>(`/notes?projectId=${projectId}`);

export const createNote = (projectId: number, input: { text: string; tag: NoteTag; department: NoteDepartment | null }) =>
  api<ProjectNote>("/notes", { method: "POST", body: JSON.stringify({ projectId, ...input }) });

export const updateNote = (id: number, input: { text?: string; tag?: NoteTag; department?: NoteDepartment | null; done?: boolean }) =>
  api<ProjectNote>(`/notes/${id}`, { method: "PATCH", body: JSON.stringify(input) });

export const deleteNote = (id: number) => api(`/notes/${id}`, { method: "DELETE" });

/** Fed to usePdfPreview, which adds the token: the ids are the list as shown. */
export function notesReportRequest(
  projectId: number,
  ids: number[],
  filters: {
    query: string;
    authorIds: number[];
    tags: NoteTag[];
    departments: (NoteDepartment | "NONE")[];
    status: "all" | "open" | "done";
  }
): [string, RequestInit] {
  return [
    `${getApiUrl()}/notes/report.pdf`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectId, ids, filters }),
    },
  ];
}
