import { Router } from "express";
import rateLimit from "express-rate-limit";
import {
  changePasswordController,
  forgotPasswordController,
  loginController,
  registerController,
} from "./auth.controller";
import { requireAuth, requireAuthForPasswordChange } from "./auth.middleware";
import { generateToken } from "./auth.token";

const router = Router();

/**
 * Both endpoints create rows on behalf of an anonymous caller, so the limit is
 * the only thing standing between the public internet and unbounded inserts.
 * `/register` was previously unthrottled: anyone could spam pending sign-ups and
 * push `employeeNumber` up indefinitely, since it is allocated as max+1.
 */
const anonymousWriteLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    code: "RATE_LIMITED", message: "Too many attempts. Try again in a few minutes.",
  },
});

router.post("/login", loginController);
router.post("/register", anonymousWriteLimiter, registerController);
router.post("/forgot-password", anonymousWriteLimiter, forgotPasswordController);

/**
 * A longer-lived token for the /statusmanager skill of Claude Code, copied from
 * the app's settings. 30 days rather than the session's one so the skill does
 * not need re-pasting every morning. It is an ordinary token for the same
 * person and role, so it can do exactly what they can in the app - and like any
 * other it dies when they change their password or their account is
 * deactivated (auth.middleware.ts).
 */
router.post("/claude-token", requireAuth, (req, res) => {
  const token = generateToken({ employeeId: req.auth!.employeeId, role: req.auth!.role }, "30d");
  res.json({ token, expiresAt: new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString() });
});

// Uses the permissive guard on purpose: this is the only route that has to stay
// reachable while mustChangePassword is set, or the forced change deadlocks.
router.post(
  "/change-password",
  requireAuthForPasswordChange,
  changePasswordController
);

export default router;
