import { CheckRounded, CloseRounded, DeleteOutlineRounded, EditRounded } from "@mui/icons-material";
import {
  Alert,
  Box,
  Button,
  Checkbox,
  Chip,
  CircularProgress,
  IconButton,
  Paper,
  Stack,
  TextField,
  Tooltip,
  Typography,
} from "@mui/material";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useOutletContext } from "react-router-dom";
import type { AppOutletContext } from "../../layouts/AppLayout";
import { t, tf } from "../../i18n";
import { useOnReconnect, useSocketEvent } from "../../realtime/useSocketEvent";
import { canManageTasks } from "../roles";
import { formatCommentDate } from "../tasks/datetime";
import PdfPreviewDialog from "../pdf/PdfPreviewDialog";
import { usePdfPreview } from "../pdf/usePdfPreview";
import NoteFilterBar from "./NoteFilterBar";
import { DepartmentSelect, departmentLabel, NOTE_TAG_COLOR, TagChip, tagLabel } from "./noteTags";
import { EMPTY_NOTE_FILTERS, filterNotes, noteAuthors, sortNotes, type NoteFilters } from "./noteFilter";
import { similarNotes } from "./noteSimilarity";
import {
  createNote,
  deleteNote,
  listNotes,
  NOTE_TAGS,
  notesReportRequest,
  updateNote,
  type NoteDepartment,
  type NoteTag,
  type ProjectNote,
} from "./notesApi";

/**
 * A project's shared notes, the pinned page of the GDD: bugs seen while
 * playing, suggestions, ideas, questions. Anyone adds and ticks off; the author
 * or a board manager edits or deletes. While somebody types a new note, the
 * ones that look the same show up under it, so the list does not fill with
 * repeats. The list is filtered like the task board and laid out as one box
 * per tag; the PDF is that same filtered list.
 */
export default function NotesPanel({ projectId }: { projectId: number }) {
  const { me } = useOutletContext<AppOutletContext>();
  const [notes, setNotes] = useState<ProjectNote[] | null>(null);
  const [error, setError] = useState("");

  const [text, setText] = useState("");
  const [tag, setTag] = useState<NoteTag>("BUG");
  // Kept after adding, like the tag: somebody going through a level writes
  // several notes for the same department in a row.
  const [department, setDepartment] = useState<NoteDepartment | null>(null);
  const [adding, setAdding] = useState(false);

  const [filters, setFilters] = useState<NoteFilters>(EMPTY_NOTE_FILTERS);
  const pdf = usePdfPreview();

  const [editing, setEditing] = useState<{
    id: number;
    text: string;
    tag: NoteTag;
    department: NoteDepartment | null;
  } | null>(null);

  const load = useCallback(async () => {
    try {
      setNotes(await listNotes(projectId));
    } catch (err) {
      setError((err as Error).message);
    }
  }, [projectId]);

  useEffect(() => {
    void load();
  }, [load]);
  useSocketEvent<{ projectId: number }>("notes:changed", (payload) => {
    if (payload.projectId === projectId) void load();
  });
  useOnReconnect(() => void load());

  const similar = useMemo(() => similarNotes(text, notes ?? []), [text, notes]);

  const visible = useMemo(() => sortNotes(filterNotes(notes ?? [], filters)), [notes, filters]);
  const authors = useMemo(() => noteAuthors(notes ?? []), [notes]);
  /** The boxes on screen: the picked tags, or all of them. */
  const groups = filters.tags.length ? NOTE_TAGS.filter((item) => filters.tags.includes(item)) : NOTE_TAGS;

  const openCount = useMemo(() => {
    const counts = Object.fromEntries(NOTE_TAGS.map((item) => [item, 0])) as Record<NoteTag, number>;
    for (const note of notes ?? []) if (!note.doneAt) counts[note.tag]++;
    return counts;
  }, [notes]);

  /** Swap in the server's copy of one note, so a tick shows at once. */
  function replace(saved: ProjectNote) {
    setNotes((list) => list && list.map((note) => (note.id === saved.id ? saved : note)));
  }

  async function add() {
    if (!text.trim()) return;
    setAdding(true);
    setError("");
    try {
      const saved = await createNote(projectId, { text: text.trim(), tag, department });
      setNotes((list) => [saved, ...(list ?? []).filter((note) => note.id !== saved.id)]);
      setText("");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setAdding(false);
    }
  }

  async function toggle(note: ProjectNote) {
    try {
      replace(await updateNote(note.id, { done: !note.doneAt }));
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function saveEdit() {
    if (!editing || !editing.text.trim()) return;
    try {
      replace(await updateNote(editing.id, {
          text: editing.text.trim(),
          tag: editing.tag,
          department: editing.department,
        }));
      setEditing(null);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function remove(note: ProjectNote) {
    if (!window.confirm(tf("notes.confirmDelete", { text: note.text.slice(0, 80) }))) return;
    try {
      await deleteNote(note.id);
      setNotes((list) => list && list.filter((item) => item.id !== note.id));
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function openPdf() {
    // In box order, so the PDF reads like the page.
    const ids = groups.flatMap((group) => visible.filter((note) => note.tag === group).map((note) => note.id));
    const [url, init] = notesReportRequest(projectId, ids, {
      query: filters.query,
      authorIds: filters.authors,
      tags: filters.tags,
      departments: filters.departments,
      status: filters.status,
    });
    try {
      await pdf.open(url, t("notes.pdfFilename"), init);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  if (!notes) {
    return error ? <Alert severity="error">{error}</Alert> : <CircularProgress />;
  }

  const canChange = (note: ProjectNote) => Boolean(me && (note.createdById === me.id || canManageTasks(me.role)));

  function renderNote(note: ProjectNote) {
    if (editing?.id === note.id) {
      return (
        <Stack key={note.id} spacing={1} sx={{ py: 1 }}>
          <TextField
            value={editing.text}
            onChange={(event) => setEditing({ ...editing, text: event.target.value })}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                void saveEdit();
              } else if (event.key === "Escape") setEditing(null);
            }}
            multiline
            maxRows={6}
            size="small"
            autoFocus
            slotProps={{ htmlInput: { maxLength: 1000 } }}
          />
          <Stack direction="row" spacing={1} sx={{ alignItems: "center", flexWrap: "wrap", rowGap: 1 }}>
            {NOTE_TAGS.map((item) => (
              <TagChip
                key={item}
                tag={item}
                variant={editing.tag === item ? "filled" : "outlined"}
                onClick={() => setEditing({ ...editing, tag: item })}
              />
            ))}
            <DepartmentSelect value={editing.department} onChange={(next) => setEditing({ ...editing, department: next })} />
            <Box sx={{ flex: 1 }} />
            <IconButton size="small" onClick={() => setEditing(null)} aria-label={t("common.cancel")}>
              <CloseRounded fontSize="small" />
            </IconButton>
            <IconButton
              size="small"
              color="primary"
              onClick={() => void saveEdit()}
              disabled={!editing.text.trim()}
              aria-label={t("maps.save")}
            >
              <CheckRounded fontSize="small" />
            </IconButton>
          </Stack>
        </Stack>
      );
    }

    return (
      <Stack key={note.id} direction="row" spacing={1} sx={{ alignItems: "flex-start", py: 0.75 }}>
        <Tooltip title={note.doneAt ? t("notes.markOpen") : t("notes.markDone")}>
          <Checkbox
            size="small"
            color={NOTE_TAG_COLOR[note.tag]}
            checked={Boolean(note.doneAt)}
            onChange={() => void toggle(note)}
            sx={{ mt: -0.5 }}
          />
        </Tooltip>
        <Box sx={{ flex: 1, minWidth: 0 }}>
          <Typography
            sx={{
              overflowWrap: "anywhere",
              whiteSpace: "pre-wrap",
              textDecoration: note.doneAt ? "line-through" : "none",
              color: note.doneAt ? "text.secondary" : "text.primary",
            }}
          >
            {note.text}
          </Typography>
          <Typography variant="caption" color="text.secondary" sx={{ display: "block", mt: 0.25 }}>
            {note.department && (
              <Chip
                size="small"
                variant="outlined"
                color={NOTE_TAG_COLOR[note.tag]}
                label={departmentLabel(note.department)}
                sx={{ height: 18, fontSize: 11, fontWeight: 700, mr: 0.75, verticalAlign: "middle" }}
              />
            )}
            {tf("notes.byline", { name: note.createdByName, date: formatCommentDate(note.createdAt) })}
            {note.doneAt &&
              ` · ${tf("notes.doneBy", { name: note.doneByName ?? "—", date: formatCommentDate(note.doneAt) })}`}
          </Typography>
        </Box>
        {canChange(note) && (
          <Stack direction="row" sx={{ flexShrink: 0 }}>
            <IconButton
              size="small"
              onClick={() => setEditing({ id: note.id, text: note.text, tag: note.tag, department: note.department })}
              aria-label={t("common.edit")}
            >
              <EditRounded fontSize="small" />
            </IconButton>
            <IconButton size="small" onClick={() => void remove(note)} aria-label={t("common.delete")}>
              <DeleteOutlineRounded fontSize="small" />
            </IconButton>
          </Stack>
        )}
      </Stack>
    );
  }

  return (
    <Box>
      <Typography variant="h5" sx={{ fontWeight: 800 }}>
        {t("notes.title")}
      </Typography>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
        {t("notes.subtitle")}
      </Typography>

      {error && (
        <Alert severity="error" sx={{ mb: 2 }} onClose={() => setError("")}>
          {error}
        </Alert>
      )}

      {/* New note */}
      <Paper variant="outlined" sx={{ p: 1.5, mb: 2, borderRadius: "12px" }}>
        <Stack spacing={1.25}>
          <TextField
            placeholder={t("notes.placeholder")}
            value={text}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                void add();
              }
            }}
            multiline
            maxRows={6}
            size="small"
            fullWidth
            slotProps={{ htmlInput: { maxLength: 1000 } }}
          />
          <Stack direction="row" spacing={1} sx={{ alignItems: "center", flexWrap: "wrap", rowGap: 1 }}>
            {NOTE_TAGS.map((item) => (
              <TagChip
                key={item}
                tag={item}
                variant={tag === item ? "filled" : "outlined"}
                onClick={() => setTag(item)}
              />
            ))}
            <DepartmentSelect value={department} onChange={setDepartment} />
            <Box sx={{ flex: 1 }} />
            <Button variant="contained" onClick={() => void add()} disabled={adding || !text.trim()}>
              {adding ? t("common.saving") : t("notes.add")}
            </Button>
          </Stack>

          {similar.length > 0 && (
            <Alert severity="warning" variant="outlined" sx={{ "& .MuiAlert-message": { width: "100%" } }}>
              <Typography variant="body2" sx={{ fontWeight: 700, mb: 0.5 }}>
                {t("notes.similarTitle")}
              </Typography>
              <Stack spacing={0.5}>
                {similar.map((note) => (
                  <Stack key={note.id} direction="row" spacing={1} sx={{ alignItems: "center" }}>
                    <TagChip tag={note.tag} variant="outlined" />
                    <Typography
                      variant="body2"
                      sx={{
                        flex: 1,
                        minWidth: 0,
                        overflowWrap: "anywhere",
                        textDecoration: note.doneAt ? "line-through" : "none",
                        color: note.doneAt ? "text.secondary" : "text.primary",
                      }}
                    >
                      {note.text}
                    </Typography>
                    {note.doneAt && (
                      <Typography variant="caption" color="text.secondary">
                        {t("notes.doneShort")}
                      </Typography>
                    )}
                  </Stack>
                ))}
              </Stack>
              <Typography variant="caption" color="text.secondary" sx={{ display: "block", mt: 0.5 }}>
                {t("notes.similarHint")}
              </Typography>
            </Alert>
          )}
        </Stack>
      </Paper>

      <NoteFilterBar
        value={filters}
        onChange={setFilters}
        authors={authors}
        openCount={openCount}
        shown={visible.length}
        total={notes.length}
        pdfLoading={pdf.loading}
        onPdf={() => void openPdf()}
      />

      {notes.length === 0 ? (
        <Typography color="text.secondary" sx={{ py: 2 }}>
          {t("notes.empty")}
        </Typography>
      ) : (
        <Box
          sx={{
            display: "grid",
            gap: 2,
            gridTemplateColumns: { xs: "minmax(0, 1fr)", lg: "repeat(2, minmax(0, 1fr))" },
            alignItems: "start",
          }}
        >
          {groups.map((group) => {
            const items = visible.filter((note) => note.tag === group);
            const done = items.filter((note) => note.doneAt).length;
            const color = `${NOTE_TAG_COLOR[group]}.main`;
            return (
              <Paper
                key={group}
                variant="outlined"
                sx={{ borderRadius: "12px", borderTop: 4, borderTopColor: color, overflow: "hidden" }}
              >
                <Stack
                  direction="row"
                  spacing={1}
                  sx={{ alignItems: "center", px: 1.5, py: 1, borderBottom: 1, borderColor: "divider" }}
                >
                  <Typography sx={{ fontWeight: 800, color }}>{tagLabel(group)}</Typography>
                  <Box sx={{ flex: 1 }} />
                  <Typography variant="caption" color="text.secondary">
                    {tf("notes.groupCount", { open: items.length - done, done })}
                  </Typography>
                </Stack>
                {items.length === 0 ? (
                  <Typography variant="body2" color="text.secondary" sx={{ px: 1.5, py: 2 }}>
                    {t("notes.emptyFiltered")}
                  </Typography>
                ) : (
                  <Stack
                    divider={<Box sx={{ borderTop: 1, borderColor: "divider" }} />}
                    sx={{ px: 1, maxHeight: "60vh", overflowY: "auto" }}
                  >
                    {items.map(renderNote)}
                  </Stack>
                )}
              </Paper>
            );
          })}
        </Box>
      )}

      <PdfPreviewDialog url={pdf.url} title={t("notes.title")} onClose={pdf.close} onDownload={pdf.download} />
    </Box>
  );
}
