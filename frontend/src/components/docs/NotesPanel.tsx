import { CheckRounded, CloseRounded, DeleteOutlineRounded, EditRounded } from "@mui/icons-material";
import {
  Alert,
  Box,
  Button,
  Checkbox,
  Chip,
  CircularProgress,
  FormControlLabel,
  IconButton,
  Paper,
  Stack,
  Switch,
  TextField,
  Tooltip,
  Typography,
} from "@mui/material";
import { useCallback, useEffect, useMemo, useState, type ComponentProps } from "react";
import { useOutletContext } from "react-router-dom";
import type { AppOutletContext } from "../../layouts/AppLayout";
import { t, tf, type TranslationKey } from "../../i18n";
import { useOnReconnect, useSocketEvent } from "../../realtime/useSocketEvent";
import { canManageTasks } from "../roles";
import { formatCommentDate } from "../tasks/datetime";
import { similarNotes } from "./noteSimilarity";
import { createNote, deleteNote, listNotes, NOTE_TAGS, updateNote, type NoteTag, type ProjectNote } from "./notesApi";

const TAG_COLOR: Record<NoteTag, "error" | "info" | "success" | "warning"> = {
  BUG: "error",
  SUGGESTION: "info",
  IDEA: "success",
  QUESTION: "warning",
};

const tagLabel = (tag: NoteTag) => t(`notes.tag.${tag}` as TranslationKey);

/** A tag as a coloured chip; `label` overrides the plain tag name. */
function TagChip({ tag, ...rest }: { tag: NoteTag } & Omit<ComponentProps<typeof Chip>, "color">) {
  return <Chip size="small" label={tagLabel(tag)} color={TAG_COLOR[tag]} {...rest} />;
}

/**
 * A project's shared notes, the pinned page of the GDD: bugs seen while
 * playing, suggestions, ideas, questions. Anyone adds and ticks off; the author
 * or a board manager edits or deletes. While somebody types a new note, the
 * ones that look the same show up under it, so the list does not fill with
 * repeats.
 */
export default function NotesPanel({ projectId }: { projectId: number }) {
  const { me } = useOutletContext<AppOutletContext>();
  const [notes, setNotes] = useState<ProjectNote[] | null>(null);
  const [error, setError] = useState("");

  const [text, setText] = useState("");
  const [tag, setTag] = useState<NoteTag>("BUG");
  const [adding, setAdding] = useState(false);

  const [filter, setFilter] = useState<NoteTag | null>(null);
  const [showDone, setShowDone] = useState(true);

  const [editing, setEditing] = useState<{ id: number; text: string; tag: NoteTag } | null>(null);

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

  const visible = useMemo(() => {
    const list = (notes ?? []).filter((note) => (!filter || note.tag === filter) && (showDone || !note.doneAt));
    // Open ones first, newest first; done ones after, most recently ticked first.
    return list.sort((a, b) => {
      if (Boolean(a.doneAt) !== Boolean(b.doneAt)) return a.doneAt ? 1 : -1;
      const key = (note: ProjectNote) => note.doneAt ?? note.createdAt;
      return key(b).localeCompare(key(a));
    });
  }, [notes, filter, showDone]);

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
      const saved = await createNote(projectId, { text: text.trim(), tag });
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
      replace(await updateNote(editing.id, { text: editing.text.trim(), tag: editing.tag }));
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

  if (!notes) {
    return error ? <Alert severity="error">{error}</Alert> : <CircularProgress />;
  }

  const canChange = (note: ProjectNote) => Boolean(me && (note.createdById === me.id || canManageTasks(me.role)));
  const doneCount = notes.filter((note) => note.doneAt).length;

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

      {/* Filters */}
      <Stack direction="row" spacing={1} sx={{ alignItems: "center", flexWrap: "wrap", rowGap: 1, mb: 1 }}>
        <Chip
          size="small"
          label={tf("notes.all", { count: notes.length - doneCount })}
          variant={filter === null ? "filled" : "outlined"}
          onClick={() => setFilter(null)}
        />
        {NOTE_TAGS.map((item) => (
          <TagChip
            key={item}
            tag={item}
            label={`${tagLabel(item)} · ${openCount[item]}`}
            variant={filter === item ? "filled" : "outlined"}
            onClick={() => setFilter(filter === item ? null : item)}
          />
        ))}
        <Box sx={{ flex: 1 }} />
        <FormControlLabel
          control={<Switch size="small" checked={showDone} onChange={(_, value) => setShowDone(value)} />}
          label={tf("notes.showDone", { count: doneCount })}
          slotProps={{ typography: { variant: "body2" } }}
        />
      </Stack>

      {/* List */}
      {visible.length === 0 ? (
        <Typography color="text.secondary" sx={{ py: 2 }}>
          {notes.length === 0 ? t("notes.empty") : t("notes.emptyFiltered")}
        </Typography>
      ) : (
        <Stack divider={<Box sx={{ borderTop: 1, borderColor: "divider" }} />}>
          {visible.map((note) =>
            editing?.id === note.id ? (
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
            ) : (
              <Stack key={note.id} direction="row" spacing={1} sx={{ alignItems: "flex-start", py: 0.75 }}>
                <Tooltip title={note.doneAt ? t("notes.markOpen") : t("notes.markDone")}>
                  <Checkbox
                    size="small"
                    checked={Boolean(note.doneAt)}
                    onChange={() => void toggle(note)}
                    sx={{ mt: -0.5 }}
                  />
                </Tooltip>
                <Box sx={{ flex: 1, minWidth: 0 }}>
                  <Stack direction="row" spacing={1} sx={{ alignItems: "flex-start" }}>
                    <TagChip tag={note.tag} variant={note.doneAt ? "outlined" : "filled"} sx={{ flexShrink: 0 }} />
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
                  </Stack>
                  <Typography variant="caption" color="text.secondary" sx={{ display: "block", mt: 0.25 }}>
                    {tf("notes.byline", { name: note.createdByName, date: formatCommentDate(note.createdAt) })}
                    {note.doneAt &&
                      ` · ${tf("notes.doneBy", { name: note.doneByName ?? "—", date: formatCommentDate(note.doneAt) })}`}
                  </Typography>
                </Box>
                {canChange(note) && (
                  <Stack direction="row" sx={{ flexShrink: 0 }}>
                    <IconButton
                      size="small"
                      onClick={() => setEditing({ id: note.id, text: note.text, tag: note.tag })}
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
            )
          )}
        </Stack>
      )}
    </Box>
  );
}
