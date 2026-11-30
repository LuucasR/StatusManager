import {
  Alert,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControl,
  InputLabel,
  MenuItem,
  Select,
  Snackbar,
  Typography,
} from "@mui/material";
import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { api } from "../../api";
import { t, tf } from "../../i18n";
import { useOnReconnect, useSocketEvent } from "../../realtime/useSocketEvent";
import {
  flashTitle,
  playChime,
  showDesktopNotification,
  stopTitleFlash,
} from "../../alerts/attention";
import { OPEN_SESSION, SESSION_MINUTES, formatSessionLength } from "./sessionLength";

/** How often the chime repeats while the check is unanswered. */
const REPEAT_CHIME_MS = 15_000;

/** "sessionEnd": a freelancer's declared session ran out. See the backend's ConfirmationReason. */
type Reason = "offHours" | "admin" | "sessionEnd";

function titleFor(why: Reason) {
  return why === "sessionEnd" ? t("freelance.sessionEndTitle") : t("dashboard.confirmationTitle");
}

function bodyFor(why: Reason) {
  if (why === "admin") return t("dashboard.confirmationBody");
  if (why === "sessionEnd") return t("freelance.sessionEndBody");
  return t("activityCheck.offHoursBody");
}

type RequestPayload = { timeoutSeconds?: number; reason?: Reason } | undefined;

type PendingResponse =
  | { pending: false }
  | { pending: true; secondsLeft: number; reason: Reason };

/**
 * How often the open check is also asked for over HTTP, on top of the socket.
 * The socket alone was not enough: a background tab Chrome froze keeps looking
 * connected to the server, the prompt goes into the void, and the person only
 * saw it on the page they happened to reload.
 */
const POLL_MS = 60_000;

/** Only used against a server that predates the payload on the event. */
const FALLBACK_SECONDS = 120;

/**
 * The "are you still working?" check, on every page.
 *
 * Lives in the layout and not in the dashboard. It used to be rendered by
 * DashboardPage alone while the socket belongs to the layout, so on /tasks or
 * the calendar the server saw a connected socket, sent the prompt, nothing drew
 * it, and the timer auto-disconnected somebody who was never asked.
 *
 * On mount and on every reconnect it also asks the server whether a check is
 * already open: a reload or a phone waking up inside the window misses the
 * socket event, and would otherwise lose the question the same way.
 */
export default function ActivityConfirmationDialog({ me }: { me: { id: number } | null }) {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [open, setOpen] = useState(false);
  // Read by syncPending, which must not re-ring for a check already on screen.
  const openRef = useRef(false);
  openRef.current = open;
  const [reason, setReason] = useState<Reason>("offHours");
  const [countdown, setCountdown] = useState(0);
  const [confirming, setConfirming] = useState(false);
  const [message, setMessage] = useState("");
  const [notice, setNotice] = useState("");
  /** How much longer a freelancer keeps on: minutes as a string, or OPEN_SESSION. */
  const [extend, setExtend] = useState<string>("60");
  const toast = useRef<Notification | null>(null);

  /**
   * Everything that gets attention from another tab or app: the chime, a toast
   * that stays until answered and a blinking title. Missing this check logs
   * the person out, so it is louder than an ordinary notification.
   */
  const alert = useCallback((why: Reason) => {
    playChime("urgent");
    flashTitle(titleFor(why));
    toast.current?.close();
    toast.current = showDesktopNotification(titleFor(why), bodyFor(why), {
      tag: "activity-check",
      urgent: true,
    });
  }, []);

  const show = useCallback((seconds: number, why: Reason) => {
    setReason(why);
    setCountdown(seconds);
    // A fresh prompt has to clear the previous one's in-flight flag, or a
    // failed attempt would leave the new dialog's button permanently disabled.
    setConfirming(false);
    setExtend("60");
    setOpen(true);
  }, []);

  const syncPending = useCallback(async () => {
    try {
      const pending = await api<PendingResponse>("/activities/pending-confirmation");
      if (pending.pending) {
        if (openRef.current) {
          // Already asking: only correct the countdown, no second chime.
          setCountdown(pending.secondsLeft);
        } else {
          show(pending.secondsLeft, pending.reason);
          alert(pending.reason);
        }
      }
      // Nothing open any more (answered in another tab, expired while offline):
      // a dialog left up would only lead to a 400 on click.
      else setOpen(false);
    } catch {
      // Best effort: the live event is still the primary path.
    }
  }, [show, alert]);

  // On every page change too: whatever tab the person is on asks the server,
  // not only the one they loaded first.
  useEffect(() => {
    void syncPending();
  }, [syncPending, pathname]);

  useOnReconnect(() => void syncPending());

  // Coming back to the window, and every minute: the fallback for a prompt the
  // socket never delivered.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") void syncPending();
    };
    const timer = setInterval(() => void syncPending(), POLL_MS);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [syncPending]);

  useSocketEvent<RequestPayload>("confirmation:request", (payload) => {
    const why = payload?.reason ?? "admin";
    show(payload?.timeoutSeconds ?? FALLBACK_SECONDS, why);
    alert(why);
  });

  // Both of these are broadcast to EVERY client, so the payload has to be
  // checked: without it, one person's check closing would close the dialog of
  // anyone else who happened to have one open.
  useSocketEvent<{ employeeId: number }>("confirmation:confirmed", (payload) => {
    if (payload?.employeeId === me?.id) setOpen(false);
  });

  // The server drops the pending check when its timer fires. Closing the dialog
  // here is what stops the button outliving the thing it acts on.
  useSocketEvent<{ employeeId: number }>("confirmation:timeout", (payload) => {
    if (payload?.employeeId !== me?.id) return;
    setOpen(false);
    setConfirming(false);
    setMessage(t("dashboard.confirmationExpired"));
  });

  // Keeps ringing while unanswered, and clears the toast and title once closed.
  useEffect(() => {
    if (!open) return;
    const timer = setInterval(() => playChime("urgent"), REPEAT_CHIME_MS);
    return () => {
      clearInterval(timer);
      stopTitleFlash();
      toast.current?.close();
      toast.current = null;
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const timer = setInterval(() => {
      setCountdown((value) => (value <= 1 ? 0 : value - 1));
    }, 1000);
    return () => clearInterval(timer);
  }, [open]);

  /**
   * The failure path matters as much as the success one: the check may already
   * be gone (timer fired, second click), and the call then answers 400. Whatever
   * the reason there is nothing left to confirm, so the dialog closes either way
   * and the message is surfaced instead of swallowed.
   */
  async function confirmActivity() {
    if (confirming) return;
    setConfirming(true);
    try {
      await api("/activities/confirm-activity", {
        method: "POST",
        body: JSON.stringify(
          reason === "sessionEnd"
            ? { extendMinutes: extend === OPEN_SESSION ? null : Number(extend) }
            : {}
        ),
      });
    } catch (err) {
      setMessage((err as Error).message);
    } finally {
      setConfirming(false);
      setOpen(false);
    }
  }

  /** A freelancer stopping here: Working closes, nothing to type. */
  async function endSession() {
    if (confirming) return;
    setConfirming(true);
    try {
      await api("/activities/end-session", { method: "POST" });
      setNotice(t("freelance.sessionEnded"));
    } catch (err) {
      setMessage((err as Error).message);
    } finally {
      setConfirming(false);
      setOpen(false);
    }
  }

  const sessionEnd = reason === "sessionEnd";

  return (
    <>
      <Dialog open={open}>
        <DialogTitle>{titleFor(reason)}</DialogTitle>

        <DialogContent>
          <Typography>{bodyFor(reason)}</Typography>

          {sessionEnd && (
            <FormControl fullWidth sx={{ mt: 2.5 }}>
              <InputLabel>{t("freelance.keepOnFor")}</InputLabel>
              <Select
                value={extend}
                label={t("freelance.keepOnFor")}
                onChange={(e) => setExtend(e.target.value)}
              >
                {SESSION_MINUTES.map((minutes) => (
                  <MenuItem key={minutes} value={String(minutes)}>
                    {formatSessionLength(minutes)}
                  </MenuItem>
                ))}
                <MenuItem value={OPEN_SESSION}>{t("freelance.plannedOpen")}</MenuItem>
              </Select>
            </FormControl>
          )}

          <Typography sx={{ mt: 2 }}>
            {tf("dashboard.confirmationCountdown", { seconds: countdown })}
          </Typography>

          {sessionEnd && (
            <Typography variant="caption" color="text.secondary" sx={{ display: "block", mt: 1 }}>
              {t("freelance.sessionEndHint")}
            </Typography>
          )}
        </DialogContent>

        <DialogActions>
          {sessionEnd ? (
            <Button color="inherit" disabled={confirming} onClick={() => void endSession()}>
              {t("freelance.endSession")}
            </Button>
          ) : (
            <>
          {/* Changing the status is itself an answer: the server buries the
              open check the moment the new status is saved. */}
          <Button
            onClick={() => {
              setOpen(false);
              navigate("/dashboard?changeStatus=1");
            }}
          >
            {t("dashboard.changeActivity")}
          </Button>
            </>
          )}

          <Button
            variant="contained"
            disabled={confirming}
            onClick={() => void confirmActivity()}
          >
            {sessionEnd ? t("freelance.keepOn") : t("dashboard.stillOnIt")}
          </Button>
        </DialogActions>
      </Dialog>

      <Snackbar
        open={Boolean(notice)}
        autoHideDuration={5000}
        onClose={() => setNotice("")}
        anchorOrigin={{ vertical: "bottom", horizontal: "center" }}
      >
        <Alert severity="success" onClose={() => setNotice("")} sx={{ width: "100%" }}>
          {notice}
        </Alert>
      </Snackbar>

      <Snackbar
        open={Boolean(message)}
        autoHideDuration={8000}
        onClose={() => setMessage("")}
        anchorOrigin={{ vertical: "bottom", horizontal: "center" }}
      >
        <Alert severity="warning" onClose={() => setMessage("")} sx={{ width: "100%" }}>
          {message}
        </Alert>
      </Snackbar>
    </>
  );
}
