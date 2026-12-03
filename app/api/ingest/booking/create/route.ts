import { NextResponse } from "next/server";
import { Redis } from "@upstash/redis";
import { siteFeature, type PortalSite } from "@jdd/schema";
import { resolveIngestToken } from "@/app/lib/portal-leads";
import { findAccountEmailByScope, getAccount } from "@/app/lib/account-store";
import { getPortalRatelimit } from "@/app/lib/portal-kv";
import { isDay, formatSpan } from "@/app/lib/crm-calendar";
import { listAppointments, createAppointment } from "@/app/lib/portal-calendar";
import { jobMinutesFor, slotIsOpen } from "@/app/lib/booking-hours";
import { getBookingHours } from "@/app/lib/portal-booking-hours";
import { createCustomer, appendActivity } from "@/app/lib/portal-crm";
import { createJob, syncCustomerValue } from "@/app/lib/portal-jobs";
import { CALL_ID } from "@/app/lib/call-brief";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * `book_job`, the Retell custom function that turns a chosen `check_availability` slot into a
 * real booking: a customer, a job and a scheduled appointment — never an inbox lead. No owner
 * text is sent here; `notifyOwnerOfCall` reads the booked marker this writes and sends the one
 * end-of-call brief (`call-brief.ts`).
 *
 * Token-authed exactly like `/api/ingest/call`. Idempotent on the Retell `call_id`: a retry of
 * the same call must never create a second appointment.
 */

const BOOKED_TTL_SECONDS = 60 * 60 * 24 * 14;
/** Claimed before the slot is even validated, so two requests for the same call race safely. */
const CLAIM_TTL_SECONDS = 60 * 15;

const bookedKey = (acct: string, slug: string, callId: string) => `portal:crm:v2:booked:${acct}:${slug}:${callId}`;

interface BookedMarker {
    customerId: string;
    customerName: string | null;
    day: string;
    startMinutes: number;
    durationMinutes: number;
    label: string;
}

function isBookedMarker(v: unknown): v is BookedMarker {
    return Boolean(v) && typeof v === "object" && typeof (v as BookedMarker).customerId === "string";
}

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

function str(v: unknown, max: number): string | null {
    if (typeof v !== "string") return null;
    const t = v.trim();
    return t ? t.slice(0, max) : null;
}

async function resolveSite(acctScope: string, slug: string): Promise<PortalSite | null> {
    const email = await findAccountEmailByScope(acctScope);
    if (!email) return null;
    const account = await getAccount(email);
    return account?.sites.find((s) => s.slug === slug) ?? null;
}

export async function POST(request: Request) {
    const auth = request.headers.get("authorization") ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : null;

    let owner;
    try {
        owner = await resolveIngestToken(token);
    } catch {
        return NextResponse.json({ error: "Lead store unavailable" }, { status: 503 });
    }
    if (!owner) {
        return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { success } = await getPortalRatelimit().limit(`booking-create:${owner.slug}`);
    if (!success) {
        return NextResponse.json({ error: "Too many requests" }, { status: 429 });
    }

    let body: Record<string, unknown>;
    try {
        const parsed = await request.json();
        body = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    } catch {
        return NextResponse.json({ ok: false, reason: "invalid-input" }, { status: 400 });
    }
    const args = (body.args && typeof body.args === "object" ? body.args : body) as Record<string, unknown>;
    const callRaw = (body.call && typeof body.call === "object" ? body.call : null) as Record<string, unknown> | null;

    const callId = str(callRaw?.call_id, 128);
    if (!callId || !CALL_ID.test(callId)) {
        return NextResponse.json({ ok: false, reason: "invalid-input" }, { status: 400 });
    }

    const site = await resolveSite(owner.acctScope, owner.slug);
    if (!site || siteFeature(site, "calendar").state !== "ready") {
        return NextResponse.json({ ok: false, reason: "not-available" });
    }

    const name = str(args.name, 200);
    const phone = str(args.phone, 40);
    const service = str(args.service, 120);
    const day = str(args.day, 10);
    const startMinutes = typeof args.startMinutes === "number" ? args.startMinutes : Number(args.startMinutes);
    const email = str(args.email, 200);
    const address = str(args.address, 300);

    if (!name || !phone || !service || !day || !isDay(day) || !Number.isInteger(startMinutes) || startMinutes < 0 || startMinutes > 1439) {
        return NextResponse.json({ ok: false, reason: "invalid-input" }, { status: 400 });
    }

    const redis = getRedis();
    const key = bookedKey(owner.acctScope, owner.slug, callId);
    const claimed = await redis.set(key, { pending: true }, { nx: true, ex: CLAIM_TTL_SECONDS });
    if (claimed !== "OK") {
        const existing = await redis.get<unknown>(key);
        if (isBookedMarker(existing)) {
            return NextResponse.json({
                ok: true,
                confirmedLabel: formatSpan({ startMinutes: existing.startMinutes, durationMinutes: existing.durationMinutes }),
                day: existing.day,
                alreadyBooked: true,
            });
        }
        // Still pending (a concurrent retry) rather than released — nothing to offer back yet.
        return NextResponse.json({ ok: false, reason: "in-progress" });
    }

    const hours = await getBookingHours(owner.acctScope, owner.slug);
    if (!hours) {
        await redis.del(key);
        return NextResponse.json({ ok: false, reason: "not-available" });
    }

    const jobMinutes = jobMinutesFor(hours, service);
    const existingAppts = await listAppointments(owner.acctScope, owner.slug);
    if (!slotIsOpen(hours, day, startMinutes, jobMinutes, existingAppts)) {
        await redis.del(key);
        return NextResponse.json({ ok: false, reason: "slot-taken" });
    }

    const { customer } = await createCustomer(
        owner.acctScope,
        owner.slug,
        { name, phone, email, address, stage: "scheduled", source: "call" },
        "ai-receptionist",
    );

    const job = await createJob(owner.acctScope, owner.slug, customer.customerId, {
        service,
        status: "booked",
        amount: null,
        address: address ?? null,
        notes: null,
    });
    if (!job) {
        await redis.del(key);
        return NextResponse.json({ ok: false, reason: "failed" });
    }

    await syncCustomerValue(owner.acctScope, owner.slug, customer.customerId, "ai-receptionist");

    await createAppointment(owner.acctScope, owner.slug, {
        customerId: customer.customerId,
        jobId: job.jobId,
        day,
        startMinutes,
        durationMinutes: jobMinutes,
        kind: "visit",
        status: "scheduled",
        address: address ?? customer.address ?? null,
        notes: null,
    });

    const label = formatSpan({ startMinutes, durationMinutes: jobMinutes });
    const marker: BookedMarker = {
        customerId: customer.customerId,
        customerName: customer.name,
        day,
        startMinutes,
        durationMinutes: jobMinutes,
        label,
    };
    await redis.set(key, marker, { ex: BOOKED_TTL_SECONDS });

    await appendActivity(owner.acctScope, owner.slug, customer.customerId, {
        kind: "call",
        summary: "Booked by AI receptionist",
        actor: "system",
    });

    return NextResponse.json({ ok: true, confirmedLabel: label, day });
}
