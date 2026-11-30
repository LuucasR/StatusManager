import type { Server as HttpServer } from "node:http";
import { Server } from "socket.io";
import prisma from "./prisma/client";
import { allowedOrigins } from "./http/cors";
import { verifyToken } from "./auth/auth.token";
import { logger } from "./logger";

/**
 * Every socket joins the room `emp:<employeeId>` on connect. A room is used
 * rather than a Map<employeeId, socketId> because a room holds N sockets per
 * employee (several tabs) and Socket.IO cleans it up itself on `disconnect`.
 *
 * The previous version stored ONE socket per employee and on `disconnect` did a
 * `delete` without comparing socket.id: with two tabs the second overwrote the
 * first, and closing either left the employee with no registered socket.
 */
const employeeRoom = (employeeId: number) => `emp:${employeeId}`;

/**
 * Why they are being asked. The dialog words the question differently: the
 * scheduler's comes out of hours on its own, an admin's is somebody asking, and
 * "sessionEnd" is a freelancer's declared session running out (the dialog then
 * offers to keep on for a while, or to stop).
 */
export type ConfirmationReason = "offHours" | "admin" | "sessionEnd";

type PendingConfirmation = {
  employeeId: number;
  timeout: NodeJS.Timeout;
  reason: ConfirmationReason;
  /** Epoch ms the timer fires at, so a client that missed the event can resume the countdown. */
  deadline: number;
};

const pendingConfirmations = new Map<number, PendingConfirmation>();

export const DEFAULT_CONFIRMATION_TIMEOUT_MS = 120_000;

type ConfirmationTimeoutHandler = (employeeId: number) => void | Promise<void>;

/**
 * What to do when a check goes unanswered, injected at boot rather than
 * imported.
 *
 * The consequence (close the segment, set AUTO_DISCONNECTED, tell the admins)
 * needs notification.service, which already imports this module for
 * emitToEmployees. Importing it back would close a cycle, so the dependency is
 * registered instead. See activities/activity-confirmation.ts.
 */
let onConfirmationTimeout: ConfirmationTimeoutHandler | null = null;

export function setConfirmationTimeoutHandler(handler: ConfirmationTimeoutHandler) {
  onConfirmationTimeout = handler;
}

let io: Server;

export function initializeRealtime(server: HttpServer) {
  io = new Server(server, { cors: { origin: allowedOrigins } });

  /**
   * Same rule as requireAuth: the signature proves who is connecting, the
   * database decides whether they still may. A socket outlives a single
   * request, so accepting a stale token here would keep a deactivated employee
   * receiving live team activity until they closed the tab.
   */
  io.use(async (socket, next) => {
    try {
      const payload = verifyToken(String(socket.handshake.auth.token ?? ""));

      const employee = await prisma.employee.findUnique({
        where: { id: payload.employeeId },
        select: { id: true, role: true, active: true, passwordChangedAt: true },
      });

      if (!employee || !employee.active) return next(new Error("unauthorized"));

      if (
        employee.passwordChangedAt &&
        payload.iat < Math.floor(employee.passwordChangedAt.getTime() / 1000)
      ) {
        return next(new Error("unauthorized"));
      }

      socket.data.employeeId = employee.id;
      socket.data.role = employee.role;

      next();
    } catch {
      next(new Error("unauthorized"));
    }
  });

  io.on("connection", (socket) => {
    socket.join(employeeRoom(socket.data.employeeId));
  });

  return io;
}

export function emitStatusChanged(payload: unknown) {
  io?.emit("status:changed", payload);
}

/**
 * A single channel for the whole board. The payload carries `type` (created,
 * updated, moved, deleted, commented) and the frontend decides whether to
 * refresh the board, the open detail, or both.
 */
export function emitTaskChanged(payload: unknown) {
  io?.emit("task:changed", payload);
}

/**
 * Patch notes changed for a week. Everyone can read every week, so it is a
 * broadcast like task:changed; the payload carries the `weekStart`.
 */
export function emitPatchNotesChanged(payload: { projectId: number; weekStart: string }) {
  io?.emit("patchnotes:changed", payload);
}

/** Announcements are for everyone, so a broadcast; read counts ride on it too. */
export function emitAnnouncementsChanged(payload: { id: number }) {
  io?.emit("announcements:changed", payload);
}

export function emitDownloadsChanged() {
  io?.emit("downloads:changed", {});
}

/** A project was created, renamed or deleted: the sidebar lists them all. */
export function emitProjectsChanged() {
  io?.emit("projects:changed", {});
}

/** A project's GDD document was created, saved or deleted. */
export function emitDocsChanged(payload: { projectId: number; docId: number }) {
  io?.emit("docs:changed", payload);
}

/** A project's shared GDD notes changed: one added, ticked, edited or deleted. */
export function emitNotesChanged(payload: { projectId: number }) {
  io?.emit("notes:changed", payload);
}

/** A map or one of its sectors changed. Everyone can see every map. */
export function emitMapsChanged(payload: { mapId: number }) {
  io?.emit("maps:changed", payload);
}

/**
 * Pending sign-ups, reset requests or the account list changed. No payload, so
 * a broadcast leaks nothing; only the admins' Accounts tab listens.
 */
export function emitAccountsChanged() {
  io?.emit("accounts:changed", {});
}

/**
 * Drops every open socket of an account that was just deactivated. HTTP is
 * already locked out by requireAuth re-reading `active`, but the socket
 * middleware only checks at connect time.
 */
export function disconnectEmployee(employeeId: number) {
  io?.in(employeeRoom(employeeId)).disconnectSockets(true);
}

/**
 * Emits only to the given employees, across all their open tabs. It emits to
 * per-employee rooms rather than per-conversation rooms so that join/leave does
 * not have to be kept in sync with every participant added and removed:
 * membership is read from the database at emit time, which is the only source
 * of truth.
 */
export function emitToEmployees(employeeIds: number[], event: string, payload: unknown) {
  const rooms = [...new Set(employeeIds)].map(employeeRoom);
  if (rooms.length === 0) return;
  io?.to(rooms).emit(event, payload);
}

/** true if the employee has at least one tab connected. */
export function isEmployeeOnline(employeeId: number) {
  return (io?.sockets.adapter.rooms.get(employeeRoom(employeeId))?.size ?? 0) > 0;
}

/**
 * Asks one employee to confirm they are still working, and starts the clock.
 *
 * Returns false when they have no tab open: there is nobody to show the prompt
 * to, so the caller decides what that means (the end-of-day job treats it as an
 * immediate miss rather than waiting out a timer nobody can beat).
 *
 * NOTE: the timer is an in-process setTimeout, so a restart inside the window
 * drops it and that person is never resolved. Surviving a restart would mean
 * persisting the pending check; it is a known gap, not an oversight.
 */
export function sendConfirmationRequest(
  employeeId: number,
  timeoutMs: number = DEFAULT_CONFIRMATION_TIMEOUT_MS,
  reason: ConfirmationReason = "admin"
) {
  if (!isEmployeeOnline(employeeId)) {
    return false;
  }

  const old = pendingConfirmations.get(employeeId);

  if (old) {
    clearTimeout(old.timeout);
  }

  // The window travels with the prompt: the client used to read it from the
  // settings, which non-admins can no longer see, and an admin's ad-hoc request
  // does not use the configured window anyway.
  io.to(employeeRoom(employeeId)).emit("confirmation:request", {
    timeoutSeconds: Math.round(timeoutMs / 1000),
    reason,
  });

  const timeout = setTimeout(() => {
    // Dropped from the map FIRST: the handler below is async, and leaving the
    // entry in place would let a late confirmActivity() think the check is
    // still open after the employee has already been disconnected.
    pendingConfirmations.delete(employeeId);

    io.emit("confirmation:timeout", {
      employeeId,
    });

    void Promise.resolve()
      .then(() => onConfirmationTimeout?.(employeeId))
      .catch((error) => {
        logger.error(
          { err: error, employeeId },
          "could not resolve a missed activity confirmation"
        );
      });
  }, timeoutMs);

  pendingConfirmations.set(employeeId, {
    employeeId,
    timeout,
    reason,
    deadline: Date.now() + timeoutMs,
  });

  return true;
}

/**
 * The check still ticking in this process, if any, for a client that has to
 * put the dialog back on screen after missing the event.
 */
export function getPendingConfirmation(employeeId: number) {
  const pending = pendingConfirmations.get(employeeId);
  if (!pending) return null;
  return { reason: pending.reason, deadline: pending.deadline };
}

/**
 * Whether a check is still ticking in this process for that employee.
 *
 * The recurring check asks before falling back to its own database deadline: an
 * entry here means the setTimeout above is still going to resolve this person,
 * and both firing would disconnect them twice - two AUTO_DISCONNECTED segments
 * and two notifications for one missed check. A missing entry is precisely the
 * case the backstop exists for, since a restart drops the map.
 */
export function hasPendingConfirmation(employeeId: number) {
  return pendingConfirmations.has(employeeId);
}

/**
 * Drops a pending check without resolving it either way.
 *
 * Called when the employee's status changes: the question was about the status
 * they just left, so neither answering nor timing out still means anything, and
 * a timer left running would disconnect someone who already picked a new
 * activity. The `confirmed` event is what closes a dialog still on screen.
 */
export function cancelConfirmation(employeeId: number) {
  const pending = pendingConfirmations.get(employeeId);
  if (!pending) return;

  clearTimeout(pending.timeout);
  pendingConfirmations.delete(employeeId);

  io.emit("confirmation:confirmed", { employeeId });
}

export function confirmActivity(employeeId: number) {
  const pending = pendingConfirmations.get(employeeId);

  if (!pending) {
    return false;
  }

  clearTimeout(pending.timeout);

  pendingConfirmations.delete(employeeId);

  io.emit("confirmation:confirmed", {
    employeeId,
  });

  return true;
}
