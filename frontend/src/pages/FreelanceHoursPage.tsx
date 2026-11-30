import { ExpandMoreRounded, VisibilityRounded } from "@mui/icons-material";
import {
  Accordion,
  AccordionDetails,
  AccordionSummary,
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Container,
  Stack,
  Typography,
} from "@mui/material";
import { useCallback, useState } from "react";
import { api } from "../api";
import PeriodFilter from "../components/PeriodFilter";
import PdfPreviewDialog from "../components/pdf/PdfPreviewDialog";
import { usePdfPreview } from "../components/pdf/usePdfPreview";
import { STATUS_LABELS, type Status } from "../components/activities/statuses";
import { useOnReconnect, useSocketEvent } from "../realtime/useSocketEvent";
import { getApiUrl } from "../serverConfig";
import { LOCALE } from "../locale";
import { t, tf } from "../i18n";

type WorkedTask = {
  key: string;
  taskId: number | null;
  title: string | null;
  ms: number;
  items: { key: string; itemId: number | null; text: string | null; ms: number }[];
};

type FreelancerHours = {
  employee: { id: number; employeeNumber: number; name: string };
  currentStatus: Status;
  statusSince: string;
  sessionEndsAt: string | null;
  workedMs: number;
  sessions: number;
  longSessions: { startedAt: string; endedAt: string | null; ms: number }[];
  byDay: { day: string; ms: number }[];
  byTask: WorkedTask[];
};

type HoursResponse = { from: string | null; to: string | null; rows: FreelancerHours[] };

/** "3 h 07 min" / "45 min", like the summary and the PDF. */
function formatMs(ms: number) {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) return `${rest} min`;
  if (rest === 0) return `${hours} h`;
  return `${hours} h ${String(rest).padStart(2, "0")} min`;
}

/** "lun 30/11" for a "YYYY-MM-DD" day; read at noon UTC so no offset moves it. */
function formatDay(day: string) {
  return new Date(`${day}T12:00:00Z`).toLocaleDateString(LOCALE, {
    weekday: "short",
    day: "2-digit",
    month: "2-digit",
    timeZone: "UTC",
  });
}

function Line({ label, ms, sub = false }: { label: string; ms: number; sub?: boolean }) {
  return (
    <Stack direction="row" sx={{ justifyContent: "space-between", py: 0.4, pl: sub ? 2 : 0 }}>
      <Typography variant="body2" color={sub ? "text.secondary" : "text.primary"} noWrap sx={{ pr: 2 }}>
        {label}
      </Typography>
      <Typography variant="body2" sx={{ fontWeight: sub ? 400 : 700, whiteSpace: "nowrap" }}>
        {formatMs(ms)}
      </Typography>
    </Stack>
  );
}

/**
 * Hours worked by each freelancer in a period, for the staff.
 *
 * Every minute in Working counts, at any hour: freelancers have no working
 * hours to clip to. Sessions over 12 h are pointed out, because with no
 * automatic close a forgotten "Working" keeps counting.
 */
export default function FreelanceHoursPage() {
  const [data, setData] = useState<HoursResponse | null>(null);
  const [params, setParams] = useState(() => new URLSearchParams());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const pdf = usePdfPreview();

  const load = useCallback(async (query: URLSearchParams) => {
    setLoading(true);
    try {
      const search = query.toString();
      setData(await api<HoursResponse>(`/freelance/hours${search ? `?${search}` : ""}`));
      setError("");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  const handlePeriodChange = useCallback(
    (next: URLSearchParams) => {
      setParams(next);
      void load(next);
    },
    [load]
  );

  useSocketEvent("status:changed", () => void load(params));
  useOnReconnect(() => void load(params));

  async function openPdf(employeeId?: number) {
    const query = new URLSearchParams(params);
    if (employeeId !== undefined) query.set("employeeId", String(employeeId));
    try {
      await pdf.open(`${getApiUrl()}/freelance/report.pdf?${query.toString()}`, t("freelanceHours.pdfFilename"));
    } catch (err) {
      setError((err as Error).message);
    }
  }

  const rows = data?.rows ?? [];

  return (
    <Container maxWidth="lg" sx={{ py: 4 }}>
      {error && (
        <Alert severity="error" sx={{ mb: 3 }} onClose={() => setError("")}>
          {error}
        </Alert>
      )}

      <Box className="page-heading">
        <Box>
          <Typography className="eyebrow">{t("freelanceHours.eyebrow")}</Typography>
          <Typography variant="h4" sx={{ fontWeight: 800 }}>
            {t("freelanceHours.title")}
          </Typography>
          <Typography color="text.secondary">{t("freelanceHours.tagline")}</Typography>
        </Box>
        {rows.length > 0 && (
          <Button
            startIcon={<VisibilityRounded />}
            disabled={pdf.loading}
            onClick={() => void openPdf()}
          >
            {t("freelanceHours.viewAllPdf")}
          </Button>
        )}
      </Box>

      <Box sx={{ mb: 3 }}>
        <PeriodFilter onChange={handlePeriodChange} initialPeriod="last30" />
      </Box>

      {loading && !data && (
        <Stack sx={{ alignItems: "center", py: 6 }}>
          <CircularProgress />
        </Stack>
      )}

      {data && rows.length === 0 && <Alert severity="info">{t("freelanceHours.empty")}</Alert>}

      <Stack spacing={1.5}>
        {rows.map((row) => (
          <Accordion key={row.employee.id} disableGutters elevation={0} sx={{ border: 1, borderColor: "divider" }}>
            <AccordionSummary expandIcon={<ExpandMoreRounded />}>
              <Stack
                direction={{ xs: "column", sm: "row" }}
                spacing={1.5}
                sx={{ width: "100%", justifyContent: "space-between", alignItems: { sm: "center" }, pr: 1 }}
              >
                <Box>
                  <Typography sx={{ fontWeight: 700 }}>{row.employee.name}</Typography>
                  <Stack direction="row" spacing={1} sx={{ alignItems: "center", flexWrap: "wrap" }}>
                    <Typography variant="caption" color="text.secondary">
                      #{row.employee.employeeNumber} · {t("freelanceHours.sessions")}: {row.sessions}
                    </Typography>
                    {row.currentStatus === "WORKING" ? (
                      <Chip size="small" color="primary" label={t("freelanceHours.workingNow")} />
                    ) : (
                      <Chip size="small" variant="outlined" label={STATUS_LABELS[row.currentStatus]} />
                    )}
                  </Stack>
                </Box>
                <Box sx={{ textAlign: { sm: "right" } }}>
                  <Typography variant="caption" color="text.secondary">
                    {t("freelanceHours.worked")}
                  </Typography>
                  <Typography variant="h5" sx={{ fontWeight: 800 }}>
                    {formatMs(row.workedMs)}
                  </Typography>
                </Box>
              </Stack>
            </AccordionSummary>

            <AccordionDetails>
              {row.longSessions.length > 0 && (
                <Alert severity="warning" sx={{ mb: 2 }}>
                  {tf("freelanceHours.longSessions", { count: row.longSessions.length })}{" "}
                  {row.longSessions
                    .map((session) =>
                      `${new Date(session.startedAt).toLocaleString(LOCALE, {
                        day: "2-digit",
                        month: "2-digit",
                        hour: "2-digit",
                        minute: "2-digit",
                      })} (${formatMs(session.ms)})`
                    )
                    .join(", ")}
                </Alert>
              )}

              {row.workedMs === 0 ? (
                <Typography color="text.secondary">{t("freelanceHours.noHours")}</Typography>
              ) : (
                <Box
                  sx={{
                    display: "grid",
                    gap: 3,
                    gridTemplateColumns: { xs: "1fr", md: "1fr 2fr" },
                  }}
                >
                  <Box>
                    <Typography className="eyebrow" sx={{ mb: 1 }}>
                      {t("freelanceHours.byDay")}
                    </Typography>
                    {row.byDay.map((day) => (
                      <Line key={day.day} label={formatDay(day.day)} ms={day.ms} />
                    ))}
                  </Box>
                  <Box>
                    <Typography className="eyebrow" sx={{ mb: 1 }}>
                      {t("freelanceHours.byTask")}
                    </Typography>
                    {row.byTask.map((task) => (
                      <Box key={task.key} sx={{ mb: 0.5 }}>
                        <Line
                          label={
                            task.title
                              ? `${task.taskId != null ? `#${task.taskId} ` : ""}${task.title}${
                                  task.taskId == null ? ` ${t("freelanceHours.deletedTask")}` : ""
                                }`
                              : t("freelanceHours.noTask")
                          }
                          ms={task.ms}
                        />
                        {task.items.some((item) => item.text) &&
                          task.items.map((item) => (
                            <Line key={item.key} label={item.text ?? "—"} ms={item.ms} sub />
                          ))}
                      </Box>
                    ))}
                  </Box>
                </Box>
              )}

              <Stack direction="row" sx={{ justifyContent: "flex-end", mt: 2 }}>
                <Button
                  size="small"
                  startIcon={<VisibilityRounded />}
                  disabled={pdf.loading}
                  onClick={() => void openPdf(row.employee.id)}
                >
                  {t("freelanceHours.viewPdf")}
                </Button>
              </Stack>
            </AccordionDetails>
          </Accordion>
        ))}
      </Stack>

      <PdfPreviewDialog
        url={pdf.url}
        title={t("freelanceHours.title")}
        onClose={pdf.close}
        onDownload={pdf.download}
      />
    </Container>
  );
}
