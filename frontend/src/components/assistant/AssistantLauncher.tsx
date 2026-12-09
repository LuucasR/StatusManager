import {
  AddCommentRounded,
  AutoAwesomeRounded,
  CheckCircleRounded,
  CloseRounded,
  ErrorRounded,
  SendRounded,
} from "@mui/icons-material";
import {
  Box,
  Button,
  CircularProgress,
  Fab,
  IconButton,
  MenuItem,
  Paper,
  Stack,
  TextField,
  Tooltip,
  Typography,
} from "@mui/material";
import { useEffect, useRef, useState } from "react";
import { api } from "../../api";
import { useChat } from "../chat/ChatProvider";
import { t } from "../../i18n";

type Config = { enabled: boolean; models: { id: string; label: string }[]; defaultModel: string };
type Pending = { tool: string; summary: string; target: string | null; details: string };
type Executed = { summary: string; target: string | null; ok: boolean; error?: string };
type ChatResponse = { messages: unknown[]; texts: string[]; executed: Executed[]; pending: Pending[] | null };

/** What the panel shows; the API conversation travels separately and opaque. */
type Line =
  | { kind: "user" | "assistant" | "error"; text: string }
  | { kind: "done"; items: Executed[] }
  | { kind: "cancelled" };

const MODEL_KEY = "assistant.model";
// Per tab, not per device: a conversation is a working session, and it must not
// outlive the sign-in of whoever had it.
const STATE_KEY = "assistant.conversation";

type Saved = { messages: unknown[]; lines: Line[]; pending: Pending[] | null };

function loadSaved(): Saved {
  try {
    const raw = sessionStorage.getItem(STATE_KEY);
    if (raw) return JSON.parse(raw) as Saved;
  } catch {
    // Unreadable: start over.
  }
  return { messages: [], lines: [], pending: null };
}

/**
 * The assistant's floating button and panel. Hidden unless the server has the
 * assistant configured. Every change it proposes waits for Confirm.
 */
export default function AssistantLauncher() {
  const chat = useChat();
  const [config, setConfig] = useState<Config | null>(null);
  const [open, setOpen] = useState(false);
  const [model, setModel] = useState(() => localStorage.getItem(MODEL_KEY) ?? "");
  const [state, setState] = useState<Saved>(loadSaved);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);

  useEffect(() => {
    api<Config>("/assistant/config")
      .then(setConfig)
      .catch(() => setConfig(null));
  }, []);

  useEffect(() => {
    sessionStorage.setItem(STATE_KEY, JSON.stringify(state));
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight });
  }, [state]);

  if (!config?.enabled) return null;
  const chosen = config.models.some((option) => option.id === model) ? model : config.defaultModel;

  async function send(body: { messages: unknown[]; decision?: "confirm" | "cancel" }, lines: Line[]) {
    setBusy(true);
    setState((current) => ({ ...current, lines, pending: null }));
    try {
      const result = await api<ChatResponse>("/assistant/chat", {
        method: "POST",
        body: JSON.stringify({ model: chosen, ...body }),
      });
      const next: Line[] = [...lines];
      if (result.executed.length) next.push({ kind: "done", items: result.executed });
      for (const text of result.texts) next.push({ kind: "assistant", text });
      setState({ messages: result.messages, lines: next, pending: result.pending });
    } catch (error) {
      // The conversation is left as it was before this request, so a retry is clean.
      setState((current) => ({ ...current, lines: [...lines, { kind: "error", text: (error as Error).message }] }));
    } finally {
      setBusy(false);
    }
  }

  function submit() {
    const text = input.trim();
    if (!text || busy || state.pending) return;
    setInput("");
    void send(
      { messages: [...state.messages, { role: "user", content: text }] },
      [...state.lines, { kind: "user", text }]
    );
  }

  function decide(decision: "confirm" | "cancel") {
    void send(
      { messages: state.messages, decision },
      decision === "cancel" ? [...state.lines, { kind: "cancelled" }] : state.lines
    );
  }

  function reset() {
    setState({ messages: [], lines: [], pending: null });
  }

  if (!open) {
    return (
      <Tooltip title={t("assistant.open")} placement="left">
        <Fab
          className="assistant-launcher"
          color="secondary"
          size="medium"
          aria-label={t("assistant.open")}
          onClick={() => {
            chat.setOpen(false);
            setOpen(true);
          }}
        >
          <AutoAwesomeRounded />
        </Fab>
      </Tooltip>
    );
  }

  return (
    <Paper className="chat-window assistant-window" elevation={0} role="dialog" aria-label={t("assistant.title")}>
      <Stack direction="row" className="chat-head" spacing={1}>
        <AutoAwesomeRounded sx={{ color: "var(--accent)" }} />
        <Typography sx={{ fontWeight: 800, flex: 1 }}>{t("assistant.title")}</Typography>
        <TextField
          select
          size="small"
          value={chosen}
          onChange={(event) => {
            setModel(event.target.value);
            localStorage.setItem(MODEL_KEY, event.target.value);
          }}
          aria-label={t("assistant.model")}
          sx={{ minWidth: 150, "& .MuiInputBase-input": { py: 0.5, fontSize: 13 } }}
        >
          {config.models.map((option) => (
            <MenuItem key={option.id} value={option.id}>
              {option.label}
            </MenuItem>
          ))}
        </TextField>
        <Tooltip title={t("assistant.newChat")}>
          <span>
            <IconButton size="small" onClick={reset} disabled={busy} aria-label={t("assistant.newChat")}>
              <AddCommentRounded fontSize="small" />
            </IconButton>
          </span>
        </Tooltip>
        <IconButton size="small" onClick={() => setOpen(false)} aria-label={t("common.close")}>
          <CloseRounded fontSize="small" />
        </IconButton>
      </Stack>

      <Box ref={scroller} className="chat-scroller assistant-body" aria-live="polite">
        {state.lines.length === 0 && (
          <Typography variant="body2" color="text.secondary" sx={{ p: 1 }}>
            {t("assistant.intro")}
          </Typography>
        )}

        {state.lines.map((line, index) => {
          if (line.kind === "user") {
            return (
              <Box key={index} className="assistant-line mine">
                {line.text}
              </Box>
            );
          }
          if (line.kind === "assistant" || line.kind === "error") {
            return (
              <Box key={index} className={`assistant-line ${line.kind}`}>
                {line.text}
              </Box>
            );
          }
          if (line.kind === "cancelled") {
            return (
              <Typography key={index} variant="caption" color="text.secondary" sx={{ display: "block", my: 1 }}>
                {t("assistant.cancelled")}
              </Typography>
            );
          }
          if (line.kind !== "done") return null;
          return (
            <Box key={index} className="assistant-done">
              {line.items.map((item, i) => (
                <Stack key={i} direction="row" spacing={0.75} sx={{ alignItems: "flex-start" }}>
                  {item.ok ? (
                    <CheckCircleRounded sx={{ fontSize: 16, color: "var(--success)", mt: "2px" }} />
                  ) : (
                    <ErrorRounded sx={{ fontSize: 16, color: "var(--danger)", mt: "2px" }} />
                  )}
                  <Typography variant="body2">
                    {item.summary}
                    {item.error && (
                      <Typography component="span" variant="caption" color="error" sx={{ display: "block" }}>
                        {item.error}
                      </Typography>
                    )}
                  </Typography>
                </Stack>
              ))}
            </Box>
          );
        })}

        {state.pending && (
          <Box className="assistant-confirm">
            <Typography variant="subtitle2" sx={{ fontWeight: 800, mb: 1 }}>
              {t("assistant.confirmTitle")}
            </Typography>
            <Stack spacing={1}>
              {state.pending.map((action, index) => (
                <Box key={index} className="assistant-action">
                  <Typography variant="body2" sx={{ fontWeight: 700 }}>
                    {action.summary}
                  </Typography>
                  {action.target && (
                    <Typography variant="caption" sx={{ display: "block" }}>
                      {action.target}
                    </Typography>
                  )}
                  {action.details && (
                    <Typography variant="caption" color="text.secondary" sx={{ display: "block", fontFamily: "monospace" }}>
                      {action.details}
                    </Typography>
                  )}
                </Box>
              ))}
            </Stack>
            <Stack direction="row" spacing={1} sx={{ mt: 1.5, justifyContent: "flex-end" }}>
              <Button onClick={() => decide("cancel")} disabled={busy}>
                {t("common.cancel")}
              </Button>
              <Button variant="contained" onClick={() => decide("confirm")} disabled={busy}>
                {state.pending.length > 1
                  ? `${t("assistant.confirm")} (${state.pending.length})`
                  : t("assistant.confirm")}
              </Button>
            </Stack>
          </Box>
        )}

        {busy && (
          <Stack direction="row" spacing={1} sx={{ alignItems: "center", my: 1 }}>
            <CircularProgress size={16} />
            <Typography variant="caption" color="text.secondary">
              {t("assistant.thinking")}
            </Typography>
          </Stack>
        )}
      </Box>

      <Stack direction="row" spacing={1} className="chat-composer" sx={{ alignItems: "flex-end" }}>
        <TextField
          fullWidth
          size="small"
          multiline
          maxRows={4}
          placeholder={state.pending ? t("assistant.answerFirst") : t("assistant.placeholder")}
          value={input}
          disabled={busy || Boolean(state.pending)}
          onChange={(event) => setInput(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              submit();
            }
          }}
        />
        <IconButton
          color="primary"
          onClick={submit}
          disabled={busy || Boolean(state.pending) || !input.trim()}
          aria-label={t("assistant.send")}
        >
          <SendRounded />
        </IconButton>
      </Stack>
    </Paper>
  );
}
