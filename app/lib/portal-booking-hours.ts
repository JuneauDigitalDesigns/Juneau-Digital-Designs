import "server-only";
import { Redis } from "@upstash/redis";
import type { BookingHours } from "./booking-hours";

/**
 * A site's bookable work hours: the I/O half. The shape and the slot maths are `booking-hours.ts`.
 *
 * Same split as `crm-calendar.ts` / `portal-calendar.ts`: this file is Redis-only so it can never
 * be pulled into a client bundle, which is exactly what happened when the two lived together —
 * `BookingHoursPanel.tsx` imports the pure parts, and `import "server-only"` on the same module
 * broke the client build.
 */

const STATE_TTL = 60 * 60 * 24 * 400;
const hoursKey = (a: string, s: string) => `portal:crm:v2:hours:${a}:${s}`;

let _redis: Redis | null = null;
function getRedis(): Redis {
    if (!_redis) {
        if (!process.env.KV_REST_API_URL && !process.env.UPSTASH_REDIS_REST_URL) {
            throw new Error("Vercel KV not configured — set KV_REST_API_URL and KV_REST_API_TOKEN");
        }
        _redis = Redis.fromEnv();
    }
    return _redis;
}

export async function getBookingHours(acct: string, slug: string): Promise<BookingHours | null> {
    return getRedis().get<BookingHours>(hoursKey(acct, slug));
}

export async function setBookingHours(
    acct: string,
    slug: string,
    hours: Omit<BookingHours, "updatedAt" | "updatedBy">,
    byUser: string,
): Promise<BookingHours> {
    const next: BookingHours = { ...hours, updatedAt: new Date().toISOString(), updatedBy: byUser };
    await getRedis().set(hoursKey(acct, slug), next, { ex: STATE_TTL });
    return next;
}
