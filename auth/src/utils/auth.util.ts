import bcrypt from "bcryptjs";
import { createHash, randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";
import { Response } from "express";
import redis from "../db/redis.js";
import config from "../config/_config.js";
import userModel, { IUser, IUserDocument } from "../models/user.model.js";
import { generateOTP } from "./otp.js";
import { publishToQueue } from "../broker/rabbit.js";
import { uploadImage } from "../services/storage.service.js";
import { RegisterInput } from "../middlewares/validator.middleware.js";
import { AppError } from "./appError.js";

// ─── Token helpers ─────────────────────────────────────────────────────────────

interface TokenPayload {
    id: any;
    email: string;
    fullName: {
        firstName: string;
        lastName: string;
    };
}

/**
 * Generate a short-lived access token (15 min)
 */
export const generateAccessToken = (user: IUserDocument): string => {
    return jwt.sign(
        {
            id: user._id,
            email: user.email,
            fullName: user.fullName
        } as TokenPayload,
        config.jwt_secret,
        { expiresIn: "15m" }
    );
};

/**
 * Generate a long-lived refresh token (7 days) and store its hash in Redis
 */
export const generateRefreshToken = async (userId: any): Promise<string> => {
    const refreshToken = jwt.sign({ id: userId }, config.jwt_refresh_secret, { expiresIn: "7d" });
    // Hash the token before storing in Redis
    const hashedToken = await bcrypt.hash(refreshToken, 12);
    // Store hash in Redis — key: refresh_{userId}, TTL: 7 days
    await redis.set(`refresh_${userId}`, hashedToken, "EX", 60 * 60 * 24 * 7);
    return refreshToken;
};

/**
 * Set access + refresh tokens as httpOnly cookies
 */
export const setTokenCookies = (res: Response, accessToken: string, refreshToken: string): void => {
    const isProduction = config.node_env === "production";

    res.cookie("token", accessToken, {
        httpOnly: true,
        secure: isProduction,
        sameSite: isProduction ? "none" : "lax",
        maxAge: 15 * 60 * 1000, // 15 minutes
        path: "/",
    });

    res.cookie("refreshToken", refreshToken, {
        httpOnly: true,
        secure: isProduction,
        sameSite: isProduction ? "none" : "lax",
        maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
        path: "/",
    });
};

// ─── Registration ──────────────────────────────────────────────────────────────

export const REGISTRATION_OTP_MAX_VERIFY_ATTEMPTS = 3;
export const REGISTRATION_OTP_COOLDOWN_SECONDS = 10 * 60;

export const createUserWithUniqueUsername = async (
    userData: Pick<IUser, "email" | "fullName"> & Partial<IUser>
) => {
    const baseUsername = `${userData.fullName.firstName}${userData.fullName.lastName}`.toLowerCase();
    let collisionCount = 0;

    while (true) {
        const timestampSeed = Date.now() + collisionCount;
        const uniqueString = createHash("sha256").update(String(timestampSeed)).digest("hex").slice(0, 12);
        const username = `${baseUsername}${uniqueString}`;
        collisionCount += 1;

        try {
            return await userModel.create({ ...userData, username });
        } catch (error) {
            if (!isUsernameDuplicateError(error)) {
                throw error;
            }
        }
    }
};

export const publishUserProfile = async (user: IUserDocument): Promise<void> => {
    await publishToQueue("user.profile.sync", {
        userId: user._id.toString(),
        username: user.username,
        fullName: user.fullName,
        avatar: user.avatar,
    });
};

export const publishUsernameUpdateTask = async (userId: string, username: string): Promise<void> => {
    await publishToQueue("user.profile.sync", {
        taskId: randomUUID(),
        taskType: "username.updated",
        userId,
        username,
        createdAt: new Date().toISOString(),
    });
};

const isUsernameDuplicateError = (error: unknown): boolean => {
    if (typeof error !== "object" || error === null) {
        return false;
    }

    const duplicateError = error as {
        code?: number;
        keyPattern?: Record<string, unknown>;
        keyValue?: Record<string, unknown>;
    };

    return duplicateError.code === 11000
        && (duplicateError.keyPattern?.username !== undefined || duplicateError.keyValue?.username !== undefined);
};

interface HandleRegistrationOptions extends RegisterInput {
    avatar?: Express.Multer.File;
}

/**
 * Handles registration: checks duplicate, hashes password,
 * uploads avatar, stores in Redis, publishes OTP event.
 */
export const handleRegistration = async ({ email, password, firstName, lastName, avatar }: HandleRegistrationOptions): Promise<void> => {
    // Check user already exists
    const isUserExist = await userModel.findOne({ email });
    if (isUserExist) {
        throw new AppError("An account with this email already exists", 409);
    }

    const verifyCooldownKey = `reg_otp_cooldown:${email}`;
    if (await redis.exists(verifyCooldownKey)) {
        throw new AppError("Too many incorrect OTP attempts. Please wait 10 minutes before requesting a new OTP.", 429);
    }

    // ─── OTP Send Limit Check ───
    const cooldownKey = `otp_cooldown:${email}`;
    const countKey = `otp_count:${email}`;

    // 1. Cooldown check (60 seconds)
    const hasCooldown = await redis.exists(cooldownKey);
    if (hasCooldown) {
        throw new AppError("Please wait 1 minute before requesting another OTP.", 429);
    }

    // 2. Max attempts check (3 attempts per 10 minutes)
    const currentCount = await redis.get(countKey);
    if (currentCount && parseInt(currentCount, 10) >= 3) {
        throw new AppError("Maximum OTP limit reached. Please try again in 10 minutes.", 429);
    }

    // Hash password before storing in Redis
    const hashedPassword = await bcrypt.hash(password, 12); // 12 rounds is safer than 10

    // Upload avatar only if provided
    let avatarUrl = "https://cdn-icons-png.flaticon.com/512/149/149071.png";
    if (avatar) {
        const uploaded = await uploadImage(avatar.buffer, avatar.originalname);
        avatarUrl = uploaded.url;
    }

    // Generate OTP
    const otp = generateOTP();

    // Store in Redis — expires in 10 minutes
    const userData = { email, password: hashedPassword, firstName, lastName, avatar: avatarUrl };
    await redis.del(`reg_otp_attempts:${email}`);
    await redis.set(`reg_${email}`, JSON.stringify({ userData, otp }), "EX", 60 * 10);

    // ─── Apply OTP Send Limits ───
    const newCount = await redis.incr(countKey);
    if (newCount === 1) {
        await redis.expire(countKey, 600); // 10 minutes
    }
    await redis.set(cooldownKey, "1", "EX", 60); // 1 minute cooldown

    // Publish OTP email event to RabbitMQ
    await publishToQueue("send_otp", {
        email,
        otp,
        fullName: { firstName, lastName },
        type: "registration",
    });
};

// ─── Google OAuth ──────────────────────────────────────────────────────────────

/**
 * Handles Google OAuth callback: find or create user, issue tokens, redirect.
 */
export const handleGoogleCallback = async (res: Response, googleUser: any): Promise<void> => {
    const email = googleUser.emails[0].value;
    const googleId = googleUser.id;

    // Find existing user by googleId or email
    let user = await userModel.findOne({ $or: [{ email }, { googleId }] });

    if (!user) {
        // New user via Google — create and publish event
        user = await createUserWithUniqueUsername({
            email,
            googleId,
            fullName: {
                firstName: googleUser.name.givenName,
                lastName: googleUser.name.familyName,
            },
            avatar: googleUser.photos[0].value,
            isVerified: true, // Google users are pre-verified
        });

        await publishToQueue("user_created", {
            id: user._id,
            email: user.email,
            fullName: user.fullName,
        });

        // Welcome notification
        await publishToQueue("user.welcome", {
            email: user.email,
            fullName: user.fullName,
        });
    } else if (!user.googleId) {
        // Existing email/password user — link their Google account
        user.googleId = googleId;
        user.isVerified = true;
        await user.save();
    }

    // Update last login
    user.lastLogin = new Date();
    await user.save();
    await publishUserProfile(user);

    // Issue tokens
    const accessToken = generateAccessToken(user);
    const refreshToken = await generateRefreshToken(user._id);
    setTokenCookies(res, accessToken, refreshToken);

    res.redirect(config.client_url);
};
