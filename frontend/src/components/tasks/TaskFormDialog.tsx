import {
  Alert,
  Autocomplete,
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControlLabel,
  FormHelperText,
  Stack,
  Switch,
  Typography,
  TextField,
} from "@mui/material";
import { useEffect, useState } from "react";
import { regroupByLabel } from "./checklistLabels";
import ChecklistEditor, { type ChecklistDraft } from "./ChecklistEditor";
import ParticipantSelect from "./ParticipantSelect";
import { fromLocalInputValue, toLocalInputValue } from "./datetime";
import type { ChecklistPriority, Task, TaskParticipant } from "./types";
import type { TaskPayload } from "./tasksApi";
import { t, tf } from "../../i18n";
import { groupKey } from "./taskGroups";

/** Matches the backend's limit (task-validation.ts). */
const MAX_GROUP = 60;

type Props = {
  open: boolean;
  task: Task | null;
  employees: TaskParticipant[];
  onClose: () => void;
  onSubmit: (payload: TaskPayload, taskId?: number) => Promise<void>;
  /** A new task from a non-admin waits for an admin before reaching the board. */
  needsApproval?: boolean;
  /** Admins only: when the task leaves the board. */
  canSetArchiveDate?: boolean;
  /** Admins only: save a new task as a draft. */
  canDraft?: boolean;
  /** The project's existing groups, offered as suggestions. */
  groups?: string[];
};

/**
 * Seeds the editor in edit mode. An existing item keys on its own id, which is
 * what tells the backend to keep its tick instead of recreating the row.
 */
function toDrafts(
  items: {
    id: number;
    text: string;
    priority?: ChecklistPriority | null;
    label?: string | null;
    description?: string | null;
    assignees: { id: number }[];
  }[]
): ChecklistDraft[] {
  // Shown grouped by label from the start, the same order the detail shows.
  return regroupByLabel(items).map((item) => ({
    key: item.id,
    id: item.id,
    text: item.text,
    assigneeIds: item.assignees.map((assignee) => assignee.id),
    priority: item.priority ?? null,
    label: item.label ?? null,
    description: item.description ?? null,
  }));
}

/** Defaults to tomorrow 09:00-13:00 so nobody has to type it all out. */
function defaultRange() {
  const start = new Date();
  start.setDate(start.getDate() + 1);
  start.setHours(9, 0, 0, 0);
  const end = new Date(start);
  end.setHours(13, 0, 0, 0);
  return {
    startsAt: toLocalInputValue(start.toISOString()),
    endsAt: toLocalInputValue(end.toISOString()),
  };
}

export default function TaskFormDialog({
  open,
  task,
  employees,
  onClose,
  onSubmit,
  needsApproval = false,
  canSetArchiveDate = false,
  canDraft = false,
  groups = [],
}: Props) {
  const [title, setTitle] = useState("");
  // "" = no group.
  const [group, setGroup] = useState("");
  const [description, setDescription] = useState("");
  const [startsAt, setStartsAt] = useState("");
  const [endsAt, setEndsAt] = useState("");
  // "" = the default, 14 days after the end.
  const [archiveAt, setArchiveAt] = useState("");
  const [participants, setParticipants] = useState<TaskParticipant[]>([]);
  const [checklist, setChecklist] = useState<ChecklistDraft[]>([]);
  const [autoComplete, setAutoComplete] = useState(false);
  // New tasks only: an existing draft is activated from the drafts panel.
  const [draft, setDraft] = useState(false);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  // Blank rows do not count: the switch has to be live only when there is
  // something for it to complete.
  const hasItems = checklist.some((draft) => draft.text.trim());

  /**
   * Removing somebody from the task also takes them off the items they were in
   * charge of; the other people on those items stay.
   *
   * Done here rather than left to the save, because the dropdown they were
   * chosen from no longer offers them: the row would still carry an id nobody
   * can see, and the backend would then refuse the whole save with
   * INVALID_ASSIGNEE over something the form appeared to have cleared.
   */
  function changeParticipants(next: TaskParticipant[]) {
    setParticipants(next);
    const stillThere = new Set(next.map((participant) => participant.id));
    setChecklist((current) =>
      current.map((draft) =>
        draft.assigneeIds.every((id) => stillThere.has(id))
          ? draft
          : { ...draft, assigneeIds: draft.assigneeIds.filter((id) => stillThere.has(id)) }
      )
    );
  }

  useEffect(() => {
    if (!open) return;
    setError("");
    setSaving(false);

    if (task) {
      setTitle(task.title);
      setGroup(task.groupName ?? "");
      setDescription(task.description);
      setStartsAt(toLocalInputValue(task.startsAt));
      setEndsAt(toLocalInputValue(task.endsAt));
      setArchiveAt(task.archiveAt ? toLocalInputValue(task.archiveAt) : "");
      // Rebuilt against `employees` so isOptionEqualToValue sees the same object
      // references as the Autocomplete's options. Somebody missing from it has
      // been deactivated: they are dropped, or saving would be refused.
      const kept = employees.length
        ? task.participants.flatMap((participant) => employees.filter((e) => e.id === participant.id))
        : task.participants;
      const keptIds = new Set(kept.map((participant) => participant.id));
      setParticipants(kept);
      setChecklist(
        toDrafts(task.checklist).map((draft) => ({
          ...draft,
          assigneeIds: draft.assigneeIds.filter((id) => keptIds.has(id)),
        }))
      );
      setAutoComplete(task.autoCompleteOnChecklist);
    } else {
      const range = defaultRange();
      setTitle("");
      setGroup("");
      setDescription("");
      setStartsAt(range.startsAt);
      setEndsAt(range.endsAt);
      setArchiveAt("");
      setParticipants([]);
      setChecklist([]);
      setAutoComplete(false);
    }
    setDraft(false);
  }, [open, task, employees]);

  /**
   * The spelling already in use when the typed name is the same group written
   * differently ("day two" for "Day two"), so the lane keeps one name.
   */
  function canonicalGroup(value: string) {
    const key = groupKey(value);
    if (!key) return null;
    return groups.find((name) => groupKey(name) === key) ?? value.trim();
  }

  async function submit() {
    setError("");

    if (title.trim().length < 3) return setError(t("taskForm.titleTooShort"));
    if (!description.trim()) return setError(t("taskForm.descriptionRequired"));
    if (!startsAt || !endsAt) return setError(t("taskForm.datesRequired"));
    // Mirrors the backend validation, so the form does not depend on the round-trip.
    if (new Date(endsAt) <= new Date(startsAt)) {
      return setError(t("error.INVALID_DATE_ORDER"));
    }
    if (canSetArchiveDate && archiveAt && new Date(archiveAt) <= new Date(endsAt)) {
      return setError(t("error.INVALID_ARCHIVE_DATE"));
    }
    if (participants.length === 0) return setError(t("taskForm.participantsRequired"));

    // A row that was added and never filled in is not an error, it is one row
    // too many. The backend would reject the empty string, so it is dropped here.
    // Saved grouped: the items of a label are contiguous, so every client -
    // including ones that do not know labels - reads them together.
    const items = regroupByLabel(checklist)
      .filter((draft) => draft.text.trim())
      .map((draft) => ({
        id: draft.id,
        text: draft.text.trim(),
        assigneeIds: draft.assigneeIds,
        priority: draft.priority,
        label: draft.label,
        description: draft.description,
      }));

    setSaving(true);
    try {
      await onSubmit(
        {
          title: title.trim(),
          description: description.trim(),
          groupName: canonicalGroup(group),
          startsAt: fromLocalInputValue(startsAt),
          endsAt: fromLocalInputValue(endsAt),
          participantIds: participants.map((participant) => participant.id),
          checklist: items,
          // A switch with no items would promise something that cannot happen:
          // an empty list never completes. See applyChecklistAutoComplete.
          autoCompleteOnChecklist: autoComplete && items.length > 0,
          // Left out for everyone else: the backend refuses it from a non-admin.
          ...(canSetArchiveDate
            ? { archiveAt: archiveAt ? fromLocalInputValue(archiveAt) : null }
            : {}),
          // Create only: the backend refuses it from a non-admin.
          ...(canDraft && !task ? { draft } : {}),
        },
        task?.id
      );
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      fullWidth
      // Wide: the checklist rows carry the text, priority, label, description
      // and people, and at 600px the text field was squeezed to a few words.
      maxWidth="lg"
      slotProps={{ paper: { sx: { width: "95vw", maxHeight: "92vh" } } }}
    >
      <DialogTitle>{task ? t("taskForm.edit") : t("taskForm.create")}</DialogTitle>

      <DialogContent>
        <Stack spacing={2.5} sx={{ mt: 1 }}>
          {error && <Alert severity="error">{error}</Alert>}
          {needsApproval && !task && <Alert severity="info">{t("approval.formHint")}</Alert>}
          {task?.approval === "DRAFT" && <Alert severity="info">{t("draft.editHint")}</Alert>}
          {canDraft && !task && (
            <Box>
              <FormControlLabel
                control={<Switch checked={draft} onChange={(event) => setDraft(event.target.checked)} />}
                label={t("draft.switch")}
              />
              <Typography variant="caption" color="text.secondary" sx={{ display: "block" }}>
                {t("draft.switchHint")}
              </Typography>
            </Box>
          )}

          <TextField
            label={t("taskForm.title")}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            autoFocus
          />

          <Autocomplete
            freeSolo
            options={groups}
            inputValue={group}
            onInputChange={(_event, value) => setGroup(value.slice(0, MAX_GROUP))}
            filterOptions={(options, state) => {
              const key = groupKey(state.inputValue);
              const matches = key
                ? options.filter((name) => groupKey(name)!.includes(key))
                : options;
              return matches;
            }}
            renderInput={(params) => (
              <TextField
                {...params}
                label={t("taskForm.group")}
                helperText={
                  group.trim() && !groups.some((name) => groupKey(name) === groupKey(group))
                    ? tf("taskForm.groupNew", { name: group.trim() })
                    : t("taskForm.groupHint")
                }
              />
            )}
          />

          <TextField
            label={t("taskForm.description")}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            multiline
            minRows={3}
          />

          <ParticipantSelect
            options={employees}
            value={participants}
            onChange={changeParticipants}
          />

          <ChecklistEditor
            value={checklist}
            onChange={setChecklist}
            participants={participants}
          />

          <Box>
            <FormControlLabel
              control={
                <Switch
                  checked={autoComplete}
                  disabled={!hasItems}
                  onChange={(event) => setAutoComplete(event.target.checked)}
                />
              }
              label={t("taskForm.autoComplete")}
            />
            <FormHelperText>{t("taskForm.autoCompleteHint")}</FormHelperText>
          </Box>

          <Stack direction={{ xs: "column", sm: "row" }} spacing={2}>
            <TextField
              label={t("common.start")}
              type="datetime-local"
              value={startsAt}
              onChange={(e) => setStartsAt(e.target.value)}
              slotProps={{ inputLabel: { shrink: true } }}
            />
            <TextField
              label="Fin"
              type="datetime-local"
              value={endsAt}
              onChange={(e) => setEndsAt(e.target.value)}
              slotProps={{ inputLabel: { shrink: true }, htmlInput: { min: startsAt } }}
            />
          </Stack>

          {canSetArchiveDate && (
            <TextField
              label={t("taskForm.archiveAt")}
              type="datetime-local"
              value={archiveAt}
              onChange={(e) => setArchiveAt(e.target.value)}
              helperText={t("taskForm.archiveAtHint")}
              slotProps={{ inputLabel: { shrink: true }, htmlInput: { min: endsAt } }}
            />
          )}
        </Stack>
      </DialogContent>

      <DialogActions>
        <Button onClick={onClose}>{t("common.cancel")}</Button>
        <Button variant="contained" onClick={submit} disabled={saving}>
          {saving ? t("common.saving") : task ? t("taskForm.save") : t("taskForm.submit")}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
