import express from "express";
import passport from "passport";
import multer from "multer";

import {
  registerController,
  loginController,
  googleAuthCallbackController,
  logoutController,
  logoutAllController,
  refreshTokenController,
  verifyRegistrationController,
  forgotPasswordController,
  resetPasswordController,
  getCurrentUserController,
  updateProfileController,
  checkEmailController,
  getUserStatsbyIdController,
  getUserStatsbyUsernameController,
  updateUsernameController,
  checkUsernameController
} from "../controllers/auth.controller.js";

import {
  registerValidation,
  loginValidation,
  verifyRegistrationValidation,
  forgotPasswordValidation,
  resetPasswordValidation,
  updateProfileValidation,
  updateUsernameValidation,
  checkUsernameValidation,
} from "../middlewares/validator.middleware.js";

import { authMiddleware } from "../middlewares/auth.middleware.js";
import { rateLimiter } from "../middlewares/rateLimiter.middleware.js";

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024, // 5 MB
  },
});
const router = express.Router();

const authLimiter = rateLimiter({
  windowSeconds: 900, // 15 minutes
  maxRequests: 15,    // Max 15 attempts
  keyPrefix: "auth_sensitive"
});

// ─── Email / Password Auth ─────────────────────────────────────────────────────
router.post("/register", authLimiter, upload.single("avatar"), registerValidation, registerController);
router.post("/verify-registration", verifyRegistrationValidation, verifyRegistrationController);
router.post("/login", authLimiter, loginValidation, loginController);
router.get("/logout", logoutController);
router.post("/logout-all", authMiddleware, logoutAllController);

// ─── Token Management ──────────────────────────────────────────────────────────
router.post("/refresh-token", refreshTokenController);

// ─── Password Reset ────────────────────────────────────────────────────────────
router.post("/forgot-password", authLimiter, forgotPasswordValidation, forgotPasswordController);
router.post("/reset-password", authLimiter, resetPasswordValidation, resetPasswordController);

// ─── User ──────────────────────────────────────────────────────────────────────
router.get("/current-user", authMiddleware, getCurrentUserController);
router.patch("/update-profile", authMiddleware, upload.single("avatar"), updateProfileValidation, updateProfileController);
router.patch("/update-username", authMiddleware, updateUsernameValidation, updateUsernameController);
router.get("/check-username", authMiddleware, checkUsernameValidation, checkUsernameController);
router.get("/check-email", checkEmailController);

// ─── User Stats ───────────────────────────────────────────────────────────────
router.get("/userid-stats/:id", authLimiter, getUserStatsbyIdController);
router.get("/username-stats/:username", authLimiter, getUserStatsbyUsernameController);

// ─── Google OAuth ──────────────────────────────────────────────────────────────
router.get("/google", passport.authenticate("google", { scope: ["profile", "email"] }));
router.get("/google/callback",
  passport.authenticate("google", { session: false, failureRedirect: `${process.env.CLIENT_URL}/login?error=google_failed` }),
  googleAuthCallbackController
);

export default router;
