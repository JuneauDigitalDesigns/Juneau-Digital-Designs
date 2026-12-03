import { NextResponse } from "next/server";
import { siteFeature, type PortalSite } from "@jdd/schema";
import { resolveIngestToken } from "@/app/lib/portal-leads";
import { findAccountEmailByScope, getAccount } from "@/app/lib/account-store";
import { getPortalRatelimit } from "@/app/lib/portal-kv";
import { isDay, todayDay } from "@/app/lib/crm-calendar";
import { listAppointments } from "@/app/lib/portal-calendar";
import { jobMinutesFor, openSlots } from "@/app/lib/booking-hours";
import { getBookingHours } from "@/app/lib/portal-booking-hours";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * `check_availability`, the Retell custom function the AI receptionist calls before offering any
 * time. Token-authed exactly like `/api/ingest/call`: the account and slug come from the site's
 * own `LEAD_INGEST_TOKEN`, never from the body.
 *
 * **Never a 4xx mid-call.** Retell's custom-function contract expects a JSON result the agent can
 * read back, not an HTTP error it has to improvise around — so anything short of a malformed
 * token or body returns `{ slots: [], message }` with 200. The only hard failures are "no token"
 * (401) and "KV unavailable" (503), the same two the rest of ingest treats specially.
 *
 * Retell wraps a custom function's arguments under `args`; the top-level body is also accepted so
 * this can be curled directly.
 */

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

    const { success } = await getPortalRatelimit().limit(`booking-avail:${owner.slug}`);
    if (!success) {
        return NextResponse.json({ error: "Too many requests" }, { status: 429 });
    }

    let body: Record<string, unknown>;
    try {
        const parsed = await request.json();
        body = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    } catch {
        body = {};
    }
    const args = (body.args && typeof body.args === "object" ? body.args : body) as Record<string, unknown>;

    const day = str(args.day, 10);
    if (!day || !isDay(day)) {
        return NextResponse.json({ slots: [], starts: [], message: "That isn't a day I can check." });
    }
    const service = str(args.service, 120);

    const site = await resolveSite(owner.acctScope, owner.slug);
    if (!site || siteFeature(site, "calendar").state !== "ready") {
        return NextResponse.json({ slots: [], starts: [], message: "Booking isn't available on this line." });
    }

    const hours = await getBookingHours(owner.acctScope, owner.slug);
    if (!hours) {
        return NextResponse.json({ day, slots: [], starts: [], message: "No work hours are set up yet." });
    }

    const jobMinutes = jobMinutesFor(hours, service);
    const existing = (await listAppointments(owner.acctScope, owner.slug)).filter((a) => a.day === day);
    const now = new Date();
    const nowMinutes = day === todayDay(now) ? now.getHours() * 60 + now.getMinutes() : -1;
    const slots = openSlots(hours, day, jobMinutes, existing, nowMinutes);

    return NextResponse.json({
        day,
        jobMinutes,
        slots: slots.map((s) => s.label),
        starts: slots.map((s) => s.start),
    });
}
