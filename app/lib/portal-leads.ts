import "server-only";
import { Redis } from "@upstash/redis";
import { randomUUID } from "node:crypto";
import { zWebLead, type WebLead } from "@jdd/schema";
import { normalizeE164 } from "./phone";

/**
 * Web-form leads captured into the portal.
 *
 * Replaces Resend email delivery. A lead used to exist only as an HTML email, so it was gone the
 * moment the owner deleted it — no record in the portal, none in Airtable, nowhere to act on it.
 *
 * This is **state, not cache**: a miss changes what renders rather than making a read slow, so
 * nothing here is served from a short TTL and writes happen on mutation. It keeps its own Redis
 * handle for the same reason `portal-crm.ts` and `sms-consent.ts` do — the data is ours, unlike
 * the read-only Airtable call log these leads sit beside in the Inbox.
 *
 * **Contact identity is `normalizeE164(phone)`**, the same id the CRM groups calls by, so a form
 * submission and a later phone call from the same person collapse onto one customer. `buildInbox`
 * relies on that to pair an inquiry with the callback that followed it.
 *
 * Every key carries `acctScope` (`accountScope(account.email)`) — the invariant the rest of the
 * portal namespaces hold, because these records are caller PII and a key must never be reachable
 * from another account's scope. The one exception is the ingest-token index, which is keyed by the
 * token itself; see `resolveIngestToken`.
 */

let _redis: Redis | null = null;
function getRedis(): Redis {
    if (!_redis) {
        if (!process.env.KV_REST_API_URL && !process.env.UPSTASH_REDIS_REST_URL) {
            throw new Error(
                "Vercel KV not configured — set KV_REST_API_URL and KV_REST_API_TOKEN",
            );
        }
        _redis = Redis.fromEnv();
    }
    return _redis;
}

/**
 * Long backstop expiry rather than none, mirroring `portal-crm.ts`: a dormant account eventually
 * stops occupying keys, but within any realistic active window a lead is permanent. Refreshed on
 * every write to the record.
 */
const LEAD_TTL = 60 * 60 * 24 * 400; // ~400 days

const leadKey = (acct: string, slug: string, leadId: string) =>
    `portal:lead:v1:${acct}:${slug}:${leadId}`;
/** Sorted set scored by `createdAt` epoch ms, so the Inbox can read newest-first without a SCAN. */
const leadIndexKey = (acct: string, slug: string) => `portal:lead:index:v1:${acct}:${slug}`;
/** token → { acctScope, slug }. Keyed by the secret itself, so possession is the authorisation. */
const leadTokenKey = (token: string) => `portal:lead:token:v1:${token}`;

export interface IngestTokenOwner {
    acctScope: string;
    slug: string;
}

/* ── ingest tokens ────────────────────────────────────────────────────────── */

/**
 * Mint a token value. Callers persist it to the client's `.env.local` *and* register it here.
 *
 * 32 bytes of hex. Deliberately not a UUID: this is a bearer credential, so it wants full entropy
 * rather than a format with version bits carved out of it.
 */
export function newIngestToken(): string {
    return (randomUUID() + randomUUID()).replace(/-/g, "");
}

/**
 * Point a token at an account + site. Called by provisioning, never by a request path.
 *
 * No TTL: the token lives as long as the client does. Revocation is an explicit delete, because a
 * token that silently expires takes the client's lead capture down with it and the failure would
 * surface as "the form stopped working" weeks later.
 */
export async function registerIngestToken(
    token: string,
    owner: IngestTokenOwner,
): Promise<void> {
    await getRedis().set(leadTokenKey(token), owner);
}

/**
 * Resolve a bearer token to the account + site it may write to, or null.
 *
 * **This is the whole authorisation model for ingest.** The account and slug come from here and
 * never from the request body: a client site that could name its own slug could post leads into
 * another client's account. Rotating a client's token is a delete plus a register.
 */
export async function resolveIngestToken(
    token: string | null | undefined,
): Promise<IngestTokenOwner | null> {
    if (!token || typeof token !== "string" || token.length < 32) return null;
    try {
        return (await getRedis().get<IngestTokenOwner>(leadTokenKey(token))) ?? null;
    } catch (e) {
        // A KV outage must not look like a bad token to the caller — the route turns null into
        // 401, and a client site retrying a 401 forever would be the wrong answer to an outage.
        console.error("[portal-leads] token resolve failed", e);
        throw e;
    }
}

export async function revokeIngestToken(token: string): Promise<void> {
    await getRedis().del(leadTokenKey(token));
}

/* ── leads ────────────────────────────────────────────────────────────────── */

export interface RecordLeadInput {
    acctScope: string;
    slug: string;
    name?: string | null;
    phoneRaw?: string | null;
    email?: string | null;
    message?: string | null;
    /** Everything else the form posted, already stringified and length-capped by the caller. */
    fields?: Record<string, string>;
    callbackPlaced?: boolean;
}

/**
 * Persist one lead and index it.
 *
 * `leadId` is random rather than derived from the content. Ordering comes from the index's score,
 * not the id, so it does not need to be sortable — which is why this uses the built-in
 * `randomUUID()` instead of adding a ULID dependency.
 *
 * The web-form ingest uses `recordLeadOnce`, which joins a repeat from the same person onto the
 * earlier lead. This always writes a new one.
 */
export async function recordLead(input: RecordLeadInput): Promise<WebLead> {
    return writeLead(input, randomUUID());
}

/* ── one person, one lead ────────────────────────────────────────────────── */

/**
 * How long a submission from the same phone or email joins the earlier lead instead of making a
 * new one (operator decision, 2026-11-09: 24 h). Long enough to absorb a double-click, a refresh
 * and resubmit, and the hero form plus the CTA form on one page; short enough that the same
 * customer asking about something else next week is a new lead.
 */
const MERGE_WINDOW_SECONDS = 60 * 60 * 24;
/** How long after a submission its follow-up message box may post, and only once. */
export const FOLLOW_UP_WINDOW_SECONDS = 30 * 60;

const recentContactKey = (acct: string, slug: string, contact: string) =>
    `portal:lead:recent:v1:${acct}:${slug}:${contact}`;
const timesSentKey = (acct: string, slug: string, leadId: string) =>
    `portal:lead:times-sent:v1:${acct}:${slug}:${leadId}`;
const followUpOpenKey = (acct: string, slug: string, leadId: string) =>
    `portal:lead:followup-open:v1:${acct}:${slug}:${leadId}`;

/** Phone first: it is the CRM's contact identity, and the one a callback is placed to. */
function contactKeys(phone: string | null, email: string | null): string[] {
    const keys: string[] = [];
    if (phone) keys.push(`p:${phone}`);
    if (email) keys.push(`e:${email.trim().toLowerCase()}`);
    return keys;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Record a lead, or add this submission to the lead the same person sent in the last 24 hours.
 *
 * `merged: true` means no new lead exists, so the caller must not text the owner again: one
 * inquiry, one text. The visitor is answered exactly as for a new lead.
 *
 * A burst of identical submissions races on one SET NX for the contact: the winner writes the
 * lead, every loser joins it. A loser can arrive before the winner's write lands, so it waits
 * briefly for the record; if the winner never wrote one, the loser records the lead itself.
 */
export async function recordLeadOnce(input: RecordLeadInput): Promise<{ lead: WebLead; merged: boolean }> {
    const redis = getRedis();
    const phoneRaw = input.phoneRaw?.trim() || null;
    const contacts = contactKeys(phoneRaw ? normalizeE164(phoneRaw) : null, input.email?.trim() || null);
    const keys = contacts.map((c) => recentContactKey(input.acctScope, input.slug, c));

    let holder: string | null = null;
    /** Lost the claim to a submission still being written, rather than found an earlier lead. */
    let raced = false;
    const leadId = randomUUID();
    if (keys.length > 0) {
        for (const key of keys) {
            holder = await redis.get<string>(key);
            if (holder) break;
        }
        if (!holder) {
            const won = await redis.set(keys[0], leadId, { nx: true, ex: MERGE_WINDOW_SECONDS });
            if (won !== "OK") {
                holder = await redis.get<string>(keys[0]);
                raced = true;
            }
        }
    }

    if (holder) {
        // Only a race waits. An earlier lead that is gone (the owner deleted it) is replaced at once.
        for (let i = 0; i < (raced ? 10 : 1); i++) {
            if (i > 0) await sleep(100);
            const existing = await getLead(input.acctScope, input.slug, holder);
            if (!existing) continue;

            // Same contact but a DIFFERENT message → new lead, not a merge.
            const newMsg = input.message?.trim() || null;
            const oldMsg = existing.message?.trim() || null;
            if (newMsg && oldMsg && newMsg !== oldMsg && !oldMsg.includes(newMsg)) {
                holder = null;
                break;
            }

            const merged = await mergeIntoLead(input, holder, existing);
            if (merged) {
                await openFollowUp(input.acctScope, input.slug, merged.leadId);
                return { lead: merged, merged: true };
            }
        }
        // The lead the key names never appeared: its writer failed. This submission takes over.
    }

    const lead = await writeLead(input, holder ? randomUUID() : leadId);
    for (const key of keys) await redis.set(key, lead.leadId, { ex: MERGE_WINDOW_SECONDS });
    await openFollowUp(input.acctScope, input.slug, lead.leadId);
    return { lead, merged: false };
}

/**
 * Join a repeat submission onto the earlier lead: its message added if it says something new,
 * anything it adds that the lead lacks filled in, the count of sends raised, and back to unread
 * so the owner sees they asked again. Null when that lead doesn't exist.
 */
async function mergeIntoLead(input: RecordLeadInput, leadId: string, existing?: WebLead | null): Promise<WebLead | null> {
    if (existing === undefined) existing = await getLead(input.acctScope, input.slug, leadId);
    if (!existing) return null;
    const message = input.message?.trim() || null;
    const said = existing.message ?? "";
    // Counted apart from the record: a burst merges concurrently, and a read-modify-write count
    // would lose most of the increments. 1 is the original submission.
    const sent = await getRedis().incr(timesSentKey(input.acctScope, input.slug, leadId));
    await getRedis().expire(timesSentKey(input.acctScope, input.slug, leadId), MERGE_WINDOW_SECONDS);
    const next: WebLead = {
        ...existing,
        name: existing.name ?? (input.name?.trim() || null),
        email: existing.email ?? (input.email?.trim() || null),
        message:
            message && !said.includes(message)
                ? [existing.message, message].filter(Boolean).join("\n\n").slice(0, MAX_MESSAGE_CHARS)
                : existing.message,
        fields: {
            ...(input.fields ?? {}),
            ...existing.fields,
            timesSent: String(sent + 1),
        },
        readAt: null,
    };
    await getRedis().set(leadKey(input.acctScope, input.slug, leadId), next, { ex: LEAD_TTL });
    return next;
}

async function openFollowUp(acctScope: string, slug: string, leadId: string): Promise<void> {
    await getRedis()
        .set(followUpOpenKey(acctScope, slug, leadId), 1, { ex: FOLLOW_UP_WINDOW_SECONDS })
        .catch((e) => console.error("[portal-leads] could not open the follow-up window", e));
}

/**
 * Use up the one follow-up message a submission allows. True once per submission, within
 * `FOLLOW_UP_WINDOW_SECONDS`; false after that, or for a lead nobody just submitted.
 *
 * The lead id is the capability: only the visitor who submitted was given it. So the message
 * box needs no second human check (operator decision, 2026-11-09).
 */
export async function takeFollowUp(acctScope: string, slug: string, leadId: string): Promise<boolean> {
    const v = await getRedis().getdel(followUpOpenKey(acctScope, slug, leadId));
    return v !== null && v !== undefined;
}

async function writeLead(input: RecordLeadInput, leadId: string): Promise<WebLead> {
    const now = new Date();
    const phoneRaw = input.phoneRaw?.trim() || null;

    const lead: WebLead = {
        leadId,
        slug: input.slug,
        name: input.name?.trim() || null,
        phone: phoneRaw ? normalizeE164(phoneRaw) : null,
        phoneRaw,
        email: input.email?.trim() || null,
        message: input.message?.trim() || null,
        fields: input.fields ?? {},
        createdAt: now.toISOString(),
        readAt: null,
        source: "web-form",
        callbackPlaced: input.callbackPlaced ?? false,
    };

    const redis = getRedis();
    const key = leadKey(input.acctScope, input.slug, lead.leadId);
    const index = leadIndexKey(input.acctScope, input.slug);

    await redis.set(key, lead, { ex: LEAD_TTL });
    await redis.zadd(index, { score: now.getTime(), member: lead.leadId });
    await redis.expire(index, LEAD_TTL);

    return lead;
}

/**
 * Every stored lead for one site, newest first.
 *
 * Corrupt records are skipped rather than thrown on. A single bad write should not take down the
 * whole Inbox — and `zWebLead` is the released contract, so anything failing it did not come from
 * this module and we have no idea what it is.
 */
export async function listLeads(
    acctScope: string,
    slug: string,
    limit = 500,
): Promise<WebLead[]> {
    const redis = getRedis();
    const ids = await redis.zrange<string[]>(leadIndexKey(acctScope, slug), 0, limit - 1, {
        rev: true,
    });
    if (!ids || ids.length === 0) return [];

    const records = (await redis.mget<unknown[]>(
        ...ids.map((id) => leadKey(acctScope, slug, id)),
    )) as unknown[];

    const out: WebLead[] = [];
    for (const raw of records) {
        if (!raw) continue;
        const parsed = zWebLead.safeParse(raw);
        if (parsed.success) out.push(parsed.data);
        else console.error("[portal-leads] skipping malformed lead record");
    }
    return out;
}

/** One lead by id, or null. Validated on the way out for the same reason as `listLeads`. */
export async function getLead(
    acctScope: string,
    slug: string,
    leadId: string,
): Promise<WebLead | null> {
    const raw = await getRedis().get<unknown>(leadKey(acctScope, slug, leadId));
    if (!raw) return null;
    const parsed = zWebLead.safeParse(raw);
    return parsed.success ? parsed.data : null;
}

/**
 * Stamp `readAt`. Idempotent — a second call does not move the timestamp, because "when did the
 * owner first see this" is the question it answers.
 */
export async function markLeadRead(
    acctScope: string,
    slug: string,
    leadId: string,
): Promise<WebLead | null> {
    const existing = await getLead(acctScope, slug, leadId);
    if (!existing) return null;
    if (existing.readAt) return existing;

    const next: WebLead = { ...existing, readAt: new Date().toISOString() };
    await getRedis().set(leadKey(acctScope, slug, leadId), next, { ex: LEAD_TTL });
    return next;
}

/**
 * Set one `fields` entry on a stored lead: what happened to a text-back, so the inbox can say it.
 * Never touches the visitor's own words or the read state.
 */
export async function setLeadField(
    acctScope: string,
    slug: string,
    leadId: string,
    key: string,
    value: string,
): Promise<void> {
    const existing = await getLead(acctScope, slug, leadId);
    if (!existing) return;
    const next: WebLead = { ...existing, fields: { ...(existing.fields ?? {}), [key]: value.slice(0, 500) } };
    await getRedis().set(leadKey(acctScope, slug, leadId), next, { ex: LEAD_TTL });
}

const MAX_MESSAGE_CHARS = 2000;

/**
 * Add a visitor's follow-up to their lead, after an AI callback that couldn't be placed.
 *
 * Updates the lead rather than recording another, so the owner has one inquiry and one text. It
 * goes back to unread, or a message arriving after the owner opened the lead would go unseen.
 * Capped in total, so repeating the request can't grow a record without limit.
 */
export async function appendLeadMessage(
    acctScope: string,
    slug: string,
    leadId: string,
    message: string,
): Promise<WebLead | null> {
    const existing = await getLead(acctScope, slug, leadId);
    if (!existing) return null;

    const next: WebLead = {
        ...existing,
        message: [existing.message, message.trim()]
            .filter(Boolean)
            .join("\n\n")
            .slice(0, MAX_MESSAGE_CHARS),
        readAt: null,
    };
    await getRedis().set(leadKey(acctScope, slug, leadId), next, { ex: LEAD_TTL });
    return next;
}

/**
 * Delete one lead, for good.
 *
 * The only destructive action the Inbox offers, and only for a web inquiry: a call is a row in
 * the client's own Airtable log with a recording hanging off it, which this portal reads and
 * has no business deleting.
 *
 * Takes the record and the index entry together. Leaving the id in the index would keep it in
 * the archived count and in `listLeads`, pointing at a key that no longer resolves.
 *
 * Touches nothing in `sms-consent.ts`. Those records are keyed by phone number, append-only and
 * deliberately without a TTL, because they answer "prove this person asked for these texts"
 * years after the inquiry itself stopped mattering. A lead is not their system of record, and
 * no inbox action may make it one.
 */
export async function deleteLead(
    acctScope: string,
    slug: string,
    leadId: string,
): Promise<boolean> {
    const redis = getRedis();
    const existed = (await redis.del(leadKey(acctScope, slug, leadId))) > 0;
    await redis.zrem(leadIndexKey(acctScope, slug), leadId);
    return existed;
}

/**
 * Delete every lead and the index for one site. For teardown.
 *
 * Takes the ingest token so the token index goes with it — a token that outlives the client is a
 * live credential pointing at an account that no longer exists.
 */
export async function purgeLeads(
    acctScope: string,
    slug: string,
    token?: string | null,
): Promise<number> {
    const redis = getRedis();
    const index = leadIndexKey(acctScope, slug);
    const ids = (await redis.zrange<string[]>(index, 0, -1)) ?? [];
    if (ids.length > 0) {
        await redis.del(...ids.map((id) => leadKey(acctScope, slug, id)));
    }
    await redis.del(index);
    if (token) await revokeIngestToken(token);
    return ids.length;
}
