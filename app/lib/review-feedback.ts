import "server-only";
import { Redis } from "@upstash/redis";
import { randomUUID } from "node:crypto";
import { z } from "zod";

/**
 * Private feedback from the customer review funnel.
 *
 * Every client site gets a public star-rating page at `/review`. A happy customer (4–5★) is sent
 * on to the business's Google review link; an unhappy one (1–3★) is routed to a private feedback
 * form whose submission lands here, in the portal's new Reviews tab, instead of on a public
 * profile. So this is the complaint the owner gets to answer before it becomes a one-star review.
 *
 * Modelled on `portal-leads.ts`, and for the same reasons:
 *
 * - **State, not cache.** A miss changes what the Reviews tab renders rather than making a read
 *   slow, so nothing here carries a short TTL; writes happen on mutation. The long backstop TTL
 *   only reclaims keys from an account that has gone dormant.
 * - **Account-scoped keys.** Every key carries `acctScope` (`accountScope(account.email)`): these
 *   records are customer-submitted PII (a name, a way to reach them, their complaint) and a key
 *   must never be reachable from another account's scope. The ingest route resolves `acct`/`slug`
 *   from the per-client bearer token alone, never from the request body — see `resolveIngestToken`.
 * - **Its own Redis handle**, like `portal-crm.ts`, `sms-consent.ts` and `portal-leads.ts`: the
 *   data is ours, written on mutation, not read through the portal's generic cache helpers.
 */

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

/** Same ~400-day backstop as a lead: within any realistic active window, feedback is permanent. */
const FEEDBACK_TTL = 60 * 60 * 24 * 400;

const feedbackKey = (acct: string, slug: string, id: string) =>
    `portal:feedback:v1:${acct}:${slug}:${id}`;
/** Sorted set scored by `createdAt` epoch ms, so the tab reads newest-first without a SCAN. */
const feedbackIndexKey = (acct: string, slug: string) =>
    `portal:feedback:index:v1:${acct}:${slug}`;

/**
 * One piece of private feedback, as the producer (the client site's `/review` form → the ingest
 * route) and the consumer (the portal Reviews tab) both see it.
 *
 * `stars` is 1–3 by construction: 4–5★ never reaches the feedback form, it goes to Google. The
 * guard enforces that, so a record claiming 5 stars could not have come from this path.
 */
export const zReviewFeedback = z.object({
    feedbackId: z.string(),
    slug: z.string(),
    stars: z.number().int().min(1).max(3),
    message: z.string(),
    name: z.string().optional(),
    contact: z.string().optional(),
    createdAt: z.string(),
    readAt: z.string().nullable().optional(),
});

export type ReviewFeedback = z.infer<typeof zReviewFeedback>;

export interface RecordFeedbackInput {
    acctScope: string;
    slug: string;
    stars: number;
    message: string;
    name?: string | null;
    contact?: string | null;
}

/**
 * Persist one piece of feedback and index it.
 *
 * `feedbackId` is random rather than content-derived: ordering comes from the index's score, so
 * the id does not need to sort, and the built-in `randomUUID()` avoids a ULID dependency — the
 * same choice `recordLead` makes.
 *
 * Unlike a lead, feedback is never merged: a customer who comes back a second time unhappy has a
 * second thing to say, and collapsing the two would hide that the problem was not resolved.
 */
export async function recordFeedback(input: RecordFeedbackInput): Promise<ReviewFeedback> {
    const now = new Date();
    const feedback: ReviewFeedback = {
        feedbackId: randomUUID(),
        slug: input.slug,
        stars: input.stars,
        message: input.message.trim(),
        name: input.name?.trim() || undefined,
        contact: input.contact?.trim() || undefined,
        createdAt: now.toISOString(),
        readAt: null,
    };

    const redis = getRedis();
    const key = feedbackKey(input.acctScope, input.slug, feedback.feedbackId);
    const index = feedbackIndexKey(input.acctScope, input.slug);

    await redis.set(key, feedback, { ex: FEEDBACK_TTL });
    await redis.zadd(index, { score: now.getTime(), member: feedback.feedbackId });
    await redis.expire(index, FEEDBACK_TTL);

    return feedback;
}

/**
 * Every stored piece of feedback for one site, newest first.
 *
 * Corrupt records are skipped rather than thrown on: a single bad write must not take down the
 * whole Reviews tab, and anything failing `zReviewFeedback` did not come from this module.
 */
export async function listFeedback(
    acctScope: string,
    slug: string,
    limit = 500,
): Promise<ReviewFeedback[]> {
    const redis = getRedis();
    const ids = await redis.zrange<string[]>(feedbackIndexKey(acctScope, slug), 0, limit - 1, {
        rev: true,
    });
    if (!ids || ids.length === 0) return [];

    const records = (await redis.mget<unknown[]>(
        ...ids.map((id) => feedbackKey(acctScope, slug, id)),
    )) as unknown[];

    const out: ReviewFeedback[] = [];
    for (const raw of records) {
        if (!raw) continue;
        const parsed = zReviewFeedback.safeParse(raw);
        if (parsed.success) out.push(parsed.data);
        else console.error("[review-feedback] skipping malformed feedback record");
    }
    return out;
}

/** One piece of feedback by id, or null. Validated on the way out, as `listFeedback` is. */
export async function getFeedback(
    acctScope: string,
    slug: string,
    feedbackId: string,
): Promise<ReviewFeedback | null> {
    const raw = await getRedis().get<unknown>(feedbackKey(acctScope, slug, feedbackId));
    if (!raw) return null;
    const parsed = zReviewFeedback.safeParse(raw);
    return parsed.success ? parsed.data : null;
}

/**
 * Stamp `readAt`. Idempotent — a second call does not move the timestamp, because "when did the
 * owner first see this" is the question it answers, the same contract `markLeadRead` holds.
 */
export async function markFeedbackRead(
    acctScope: string,
    slug: string,
    feedbackId: string,
): Promise<ReviewFeedback | null> {
    const existing = await getFeedback(acctScope, slug, feedbackId);
    if (!existing) return null;
    if (existing.readAt) return existing;

    const next: ReviewFeedback = { ...existing, readAt: new Date().toISOString() };
    await getRedis().set(feedbackKey(acctScope, slug, feedbackId), next, { ex: FEEDBACK_TTL });
    return next;
}
