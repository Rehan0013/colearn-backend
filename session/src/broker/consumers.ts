import { z } from "zod";
import mongoose from "mongoose";
import { getChannel } from "./rabbit.js";
import { startSession, endSession } from "../utils/session.util.js";
import UserStats from "../models/userStats.model.js";

const sessionStartedSchema = z.object({
    userId: z.string().refine((val) => mongoose.Types.ObjectId.isValid(val), {
        message: "Invalid user ID",
    }),
    roomId: z.string().refine((val) => mongoose.Types.ObjectId.isValid(val), {
        message: "Invalid room ID",
    }),
    subject: z.string().optional(),
    userEmail: z.string().email(),
    userFullName: z.object({
        firstName: z.string(),
        lastName: z.string(),
    }),
});

const sessionEndedSchema = z.object({
    userId: z.string().refine((val) => mongoose.Types.ObjectId.isValid(val), {
        message: "Invalid user ID",
    }),
    roomId: z.string().refine((val) => mongoose.Types.ObjectId.isValid(val), {
        message: "Invalid room ID",
    }),
});

const userProfileSchema = z.object({
    userId: z.string().refine((val) => mongoose.Types.ObjectId.isValid(val), {
        message: "Invalid user ID",
    }),
    username: z.string().min(1),
    fullName: z.object({
        firstName: z.string(),
        lastName: z.string(),
    }),
    avatar: z.string(),
});

const usernameUpdateTaskSchema = z.object({
    taskId: z.string().uuid(),
    taskType: z.literal("username.updated"),
    userId: z.string().refine((val) => mongoose.Types.ObjectId.isValid(val), {
        message: "Invalid user ID",
    }),
    username: z.string().min(1).max(30),
    createdAt: z.string().datetime(),
});

export const startConsumers = async (): Promise<void> => {
    const channel = getChannel();
    if (!channel) {
        console.error("Session service: Cannot start consumers, no RabbitMQ channel available");
        return;
    }

    try {
        // ── session.started ────────────────────────────────────────────────────
        // Published by realtime-service on presence:join
        await channel.assertQueue("session.started", { durable: true });
        channel.consume("session.started", async (msg: any) => {
            if (!msg) return;
            try {
                const rawData = JSON.parse(msg.content.toString());
                const parsed = sessionStartedSchema.parse(rawData);
                const { userId, roomId, subject, userEmail, userFullName } = parsed;
                
                await startSession({ userId, roomId, subject, userEmail, userFullName });
                console.log(`Session started — user: ${userId}, room: ${roomId}`);
                channel.ack(msg);
            } catch (error: any) {
                console.error("session.started consumer error:", error.message);
                channel.nack(msg, false, false);
            }
        });

        // ── session.ended ──────────────────────────────────────────────────────
        // Published by realtime-service on disconnect OR manual end
        await channel.assertQueue("session.ended", { durable: true });
        channel.consume("session.ended", async (msg: any) => {
            if (!msg) return;
            try {
                const rawData = JSON.parse(msg.content.toString());
                const parsed = sessionEndedSchema.parse(rawData);
                const { userId, roomId } = parsed;

                await endSession({ userId, roomId });
                console.log(`Session ended — user: ${userId}, room: ${roomId}`);
                channel.ack(msg);
            } catch (error: any) {
                console.error("session.ended consumer error:", error.message);
                channel.nack(msg, false, false);
            }
        });

        // ── user.profile.sync ──────────────────────────────────────────────────
        // Published by auth-service when a user's profile is created or changed.
        await channel.assertQueue("user.profile.sync", { durable: true });
        channel.consume("user.profile.sync", async (msg: any) => {
            if (!msg) return;
            try {
                const rawData = JSON.parse(msg.content.toString());
                if (rawData.taskType === "username.updated") {
                    const task = usernameUpdateTaskSchema.parse(rawData);
                    await UserStats.findOneAndUpdate(
                        { userId: task.userId },
                        { $set: { username: task.username.toLowerCase() } },
                        { upsert: true, new: true, setDefaultsOnInsert: true }
                    );
                    console.log(`Applied username update task ${task.taskId} for user ${task.userId}`);
                } else {
                    const profile = userProfileSchema.parse(rawData);
                    await UserStats.findOneAndUpdate(
                        { userId: profile.userId },
                        {
                            $set: {
                                username: profile.username.toLowerCase(),
                                fullName: profile.fullName,
                                avatar: profile.avatar,
                            },
                        },
                        { upsert: true, new: true, setDefaultsOnInsert: true }
                    );
                }
                channel.ack(msg);
            } catch (error: any) {
                console.error("user.profile.sync consumer error:", error.message);
                channel.nack(msg, false, false);
            }
        });

        console.log("Session service: consumers registered successfully");
    } catch (error: any) {
        console.error("Session service: consumer registration failed:", error.message);
    }
};
