import { Request, Response, NextFunction } from "express";
import mongoose from "mongoose";
import Session from "../models/session.model.js";
import UserStats from "../models/userStats.model.js";
import redis from "../db/redis.js";
import { endSession, validateStreak } from "../utils/session.util.js";
import { publishToQueue } from "../broker/rabbit.js";

// ── Manual end session ─────────────────────────────────────────────────────────

export const endSessionController = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
        const { roomId } = req.body;
        const userId = req.user!.id;

        await endSession({ userId, roomId });

        // Also publish to RabbitMQ so realtime-service can clean up presence
        publishToQueue("session.ended", { userId, roomId }).catch(() => { });

        res.status(200).json({ message: "Session ended successfully" });
    } catch (error) {
        next(error);
    }
};

// ── Get user stats ─────────────────────────────────────────────────────────────

export const getStatsController = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
        const userId = req.user!.id;
        const cacheKey = `stats:${userId}`;

        const cached = await redis.get(cacheKey);
        if (cached) {
            res.status(200).json(JSON.parse(cached));
            return;
        }

        const stats = await UserStats.findOne({ userId });

        if (stats) {
            // Lazy streak reset if user missed a day
            await validateStreak(stats, req.user!.email, req.user!.fullName);
        }

        // Calculate today's study minutes from sessions
        const todayStart = new Date();
        todayStart.setHours(0, 0, 0, 0);

        const todaySessions = await Session.find({
            userId,
            joinedAt: { $gte: todayStart },
            isActive: false,
        });

        const todayMinutes = todaySessions.reduce(
            (sum, s) => sum + (s.durationMinutes || 0),
            0
        );

        const response = {
            message: "Stats fetched successfully",
            stats: {
                totalStudyMinutes: stats?.totalStudyMinutes ?? 0,
                streak: stats?.streak ?? 0,
                longestStreak: stats?.longestStreak ?? 0,
                lastStudyDate: stats?.lastStudyDate ?? null,
                todayMinutes,
            },
        };

        // Cache for 2 minutes — stats change after sessions end
        await redis.set(cacheKey, JSON.stringify(response), "EX", 120);

        res.status(200).json(response);
    } catch (error) {
        next(error);
    }
};

// ── Get another user's profile and study stats ─────────────────────────────────

export const getUserProfileController = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
        const profile = await UserStats.findOne({ username: req.params.username.toLowerCase() });
        if (!profile?.fullName || !profile.avatar) {
            res.status(404).json({ message: "User profile not found" });
            return;
        }

        await validateStreak(profile, "", profile.fullName);

        const todayStart = new Date();
        todayStart.setHours(0, 0, 0, 0);
        const todaySessions = await Session.find({
            userId: profile.userId,
            joinedAt: { $gte: todayStart },
            isActive: false,
        });
        const todayMinutes = todaySessions.reduce((sum, session) => sum + (session.durationMinutes || 0), 0);

        res.status(200).json({
            message: "User profile fetched successfully",
            user: {
                _id: profile.userId,
                username: profile.username,
                fullName: profile.fullName,
                avatar: profile.avatar,
                totalStudyMinutes: profile.totalStudyMinutes,
                streak: profile.streak,
                longestStreak: profile.longestStreak,
                lastStudyDate: profile.lastStudyDate,
                todayMinutes,
            },
        });
    } catch (error) {
        next(error);
    }
};

export const getUserProfileHistoryController = async (
    req: Request,
    res: Response,
    next: NextFunction
): Promise<void> => {
    try {
        const profile = await UserStats.findOne({ username: req.params.username.toLowerCase() }).select("userId username");
        if (!profile) {
            res.status(404).json({ message: "User profile not found" });
            return;
        }

        const page = Number(req.query.page || 1);
        const limit = Number(req.query.limit || 20);
        const filter = { userId: profile.userId, isActive: false };
        const [sessions, total] = await Promise.all([
            Session.find(filter)
                .select("subject joinedAt leftAt durationMinutes")
                .sort({ joinedAt: -1 })
                .skip((page - 1) * limit)
                .limit(limit)
                .lean(),
            Session.countDocuments(filter),
        ]);

        res.status(200).json({
            message: "User session history fetched successfully",
            username: profile.username,
            sessions,
            pagination: {
                total,
                page,
                pages: Math.ceil(total / limit),
            },
        });
    } catch (error) {
        next(error);
    }
};

// ── Get session history ────────────────────────────────────────────────────────

export const getHistoryController = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
        const userId = req.user!.id;
        const page = Number(req.query.page || 1);
        const limit = Number(req.query.limit || 20);

        const sessions = await Session.find({ userId, isActive: false })
            .sort({ joinedAt: -1 })
            .skip((page - 1) * limit)
            .limit(limit)
            .lean();

        const total = await Session.countDocuments({ userId, isActive: false });

        res.status(200).json({
            message: "History fetched successfully",
            sessions,
            pagination: {
                total,
                page,
                pages: Math.ceil(total / limit),
            },
        });
    } catch (error) {
        next(error);
    }
};

// ── Get chart data ─────────────────────────────────────────────────────────────

export const getChartDataController = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
        const userId = req.user!.id;
        const range = (req.query.range as string) || "week"; // "week" | "month"
        const cacheKey = `charts:${userId}:${range}`;

        const cached = await redis.get(cacheKey);
        if (cached) {
            res.status(200).json(JSON.parse(cached));
            return;
        }

        const days = range === "month" ? 30 : 7;
        const startDate = new Date();
        startDate.setDate(startDate.getDate() - (days - 1));
        startDate.setHours(0, 0, 0, 0);

        // Aggregate minutes per day using MongoDB pipeline
        const dailyData = await Session.aggregate([
            {
                $match: {
                    userId: new mongoose.Types.ObjectId(userId),
                    isActive: false,
                    joinedAt: { $gte: startDate },
                },
            },
            {
                $group: {
                    _id: {
                        $dateToString: { format: "%Y-%m-%d", date: "$joinedAt" },
                    },
                    minutes: { $sum: "$durationMinutes" },
                    sessions: { $sum: 1 },
                },
            },
            { $sort: { _id: 1 } },
        ]);

        // Build full date range — fill in zeros for days with no sessions
        const chartData = buildDateRange(days, dailyData);

        const response = {
            message: "Chart data fetched successfully",
            range,
            data: chartData,
            // Summary for chart header
            summary: {
                totalMinutes: chartData.reduce((sum, d) => sum + d.minutes, 0),
                totalSessions: chartData.reduce((sum, d) => sum + d.sessions, 0),
                activeDays: chartData.filter((d) => d.minutes > 0).length,
            },
        };

        // Cache for 5 minutes
        await redis.set(cacheKey, JSON.stringify(response), "EX", 300);

        res.status(200).json(response);
    } catch (error) {
        next(error);
    }
};

// ── Active session check ───────────────────────────────────────────────────────

export const getActiveSessionController = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
        const userId = req.user!.id;

        const active = await Session.findOne({ userId, isActive: true })
            .sort({ joinedAt: -1 })
            .lean();

        res.status(200).json({
            message: "Active session fetched",
            session: active ?? null,
        });
    } catch (error) {
        next(error);
    }
};

// ── Helpers ───────────────────────────────────────────────────────────────────

interface ChartDataEntry {
    date: string;
    minutes: number;
    sessions: number;
}

/**
 * Builds a full array of { date, minutes, sessions } for every day in range.
 * Days with no sessions get minutes: 0, sessions: 0.
 * This ensures Recharts always gets a complete dataset with no gaps.
 */
const buildDateRange = (days: number, dbData: any[]): ChartDataEntry[] => {
    const map = new Map<string, { minutes: number; sessions: number }>(
        dbData.map((d) => [d._id, d])
    );
    const result: ChartDataEntry[] = [];

    for (let i = days - 1; i >= 0; i--) {
        const d = new Date();
        d.setDate(d.getDate() - i);
        const dateStr = d.toISOString().split("T")[0];
        const entry = map.get(dateStr);
        result.push({
            date: dateStr,
            minutes: entry?.minutes ?? 0,
            sessions: entry?.sessions ?? 0,
        });
    }

    return result;
};
