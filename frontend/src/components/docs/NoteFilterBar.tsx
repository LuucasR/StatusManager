import { FilterAltOffRounded, PictureAsPdfRounded, SearchRounded } from "@mui/icons-material";
import {
  Button,
  Checkbox,
  Chip,
  CircularProgress,
  FormControl,
  InputAdornment,
  InputLabel,
  ListItemText,
  MenuItem,
  Select,
  Stack,
  TextField,
  Typography,
} from "@mui/material";
import { t, tf, type TranslationKey } from "../../i18n";
import { EMPTY_NOTE_FILTERS, hasNoteFilters, type NoteFilters } from "./noteFilter";
import { NOTE_DEPARTMENTS, NOTE_TAGS, type NoteDepartment, type NoteTag } from "./notesApi";
import { departmentLabel, TagChip, tagLabel } from "./noteTags";

type Props = {
  value: NoteFilters;
  onChange: (next: NoteFilters) => void;
  authors: { id: number; name: string }[];
  /** Open notes per tag, across the whole list. */
  openCount: Record<NoteTag, number>;
  shown: number;
  total: number;
  pdfLoading: boolean;
  onPdf: () => void;
};

/** Search and filters above the shared notes, same shape as the task board's. */
export default function NoteFilterBar({ value, onChange, authors, openCount, shown, total, pdfLoading, onPdf }: Props) {
  const set = (patch: Partial<NoteFilters>) => onChange({ ...value, ...patch });
  const toggleTag = (tag: NoteTag) =>
    set({ tags: value.tags.includes(tag) ? value.tags.filter((item) => item !== tag) : [...value.tags, tag] });

  return (
    <Stack spacing={1.5} sx={{ mb: 2 }}>
      <Stack direction={{ xs: "column", sm: "row" }} spacing={1.5}>
        <TextField
          size="small"
          fullWidth
          placeholder={t("notes.filter.search")}
          value={value.query}
          onChange={(event) => set({ query: event.target.value })}
          slotProps={{
            input: {
              startAdornment: (
                <InputAdornment position="start">
                  <SearchRounded fontSize="small" />
                </InputAdornment>
              ),
            },
          }}
        />
        <FormControl size="small" sx={{ minWidth: { sm: 220 }, maxWidth: { sm: 320 } }}>
          <InputLabel>{t("notes.filter.department")}</InputLabel>
          <Select<string[]>
            multiple
            value={value.departments}
            label={t("notes.filter.department")}
            onChange={(event) => {
              const raw = event.target.value;
              const next = typeof raw === "string" ? raw.split(",") : raw;
              set({ departments: next as NoteFilters["departments"] });
            }}
            renderValue={(keys) =>
              keys
                .map((key) => (key === "NONE" ? t("notes.noDepartment") : departmentLabel(key as NoteDepartment)))
                .join(", ")
            }
          >
            <MenuItem value="NONE">
              <Checkbox size="small" checked={value.departments.includes("NONE")} />
              <ListItemText primary={t("notes.noDepartment")} />
            </MenuItem>
            {NOTE_DEPARTMENTS.map((item) => (
              <MenuItem key={item} value={item}>
                <Checkbox size="small" checked={value.departments.includes(item)} />
                <ListItemText primary={departmentLabel(item)} />
              </MenuItem>
            ))}
          </Select>
        </FormControl>
        <FormControl size="small" sx={{ minWidth: { sm: 220 }, maxWidth: { sm: 320 } }}>
          <InputLabel>{t("notes.filter.author")}</InputLabel>
          <Select<string[]>
            multiple
            value={value.authors.map(String)}
            label={t("notes.filter.author")}
            onChange={(event) => {
              const raw = event.target.value;
              const next = typeof raw === "string" ? raw.split(",") : raw;
              set({ authors: next.map(Number) });
            }}
            renderValue={(keys) =>
              keys.map((key) => authors.find((author) => String(author.id) === key)?.name ?? key).join(", ")
            }
          >
            {authors.map((author) => (
              <MenuItem key={author.id} value={String(author.id)}>
                <Checkbox size="small" checked={value.authors.includes(author.id)} />
                <ListItemText primary={author.name} />
              </MenuItem>
            ))}
          </Select>
        </FormControl>
      </Stack>

      <Stack direction="row" spacing={1} useFlexGap sx={{ alignItems: "center", flexWrap: "wrap" }}>
        {NOTE_TAGS.map((item) => (
          <TagChip
            key={item}
            tag={item}
            label={`${tagLabel(item)} · ${openCount[item]}`}
            variant={value.tags.includes(item) ? "filled" : "outlined"}
            onClick={() => toggleTag(item)}
          />
        ))}
        <Typography color="text.disabled" sx={{ mx: 0.5 }}>
          |
        </Typography>
        {(["all", "open", "done"] as const).map((status) => (
          <Chip
            key={status}
            size="small"
            label={status === "all" ? t("common.all") : t(`notes.filter.${status}` as TranslationKey)}
            color={value.status === status ? "primary" : "default"}
            variant={value.status === status ? "filled" : "outlined"}
            onClick={() => set({ status })}
          />
        ))}

        <Typography variant="body2" color="text.secondary" sx={{ ml: "auto" }}>
          {tf("notes.filter.count", { shown, total })}
        </Typography>
        <Button
          size="small"
          startIcon={<FilterAltOffRounded />}
          disabled={!hasNoteFilters(value)}
          onClick={() => onChange(EMPTY_NOTE_FILTERS)}
        >
          {t("taskFilter.clear")}
        </Button>
        <Button
          size="small"
          variant="outlined"
          startIcon={pdfLoading ? <CircularProgress size={16} color="inherit" /> : <PictureAsPdfRounded />}
          disabled={pdfLoading}
          onClick={onPdf}
        >
          {t("notes.pdf")}
        </Button>
      </Stack>
    </Stack>
  );
}
