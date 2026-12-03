import { NextResponse } from "next/server";
import { siteFeature } from "@jdd/schema";
import { resolvePortalRequest } from "@/app/lib/portal-account";
import { accountScope } from "@/app/lib/portal-kv";
import { parseBookingHours } from "@/app/lib/booking-hours";
import { getBookingHours, setBookingHours } from "@/app/lib/portal-booking-hours";

export const runtime = "nodejs";

/**
 * The Calendar tab's work-hours editor. Growth and Enterprise only, behind the same `calendar`
 * gate as `/api/portal/appointments` — these are the structured hours `openSlots` enforces for
 * the AI receptionist, so only an account that can see the calendar may change them.
 */

async function context(request: Request) {
    const ctx = await resolvePortalRequest(request);
    if (!ctx.ok) return { ok: false as const, response: ctx.response };
    if (siteFeature(ctx.site, "calendar").state !== "ready") {
        return {
            ok: false as const,
            response: NextResponse.json({ error: "Not available on this site." }, { status: 403 }),
        };
    }
    return { ok: true as const, acct: accountScope(ctx.account.email), slug: ctx.site.slug, email: ctx.account.email };
}

export async function GET(request: Request) {
    const c = await context(request);
    if (!c.ok) return c.response;
    return NextResponse.json({ hours: await getBookingHours(c.acct, c.slug) });
}

export async function PUT(request: Request) {
    const c = await context(request);
    if (!c.ok) return c.response;
    let b: unknown;
    try {
        b = await request.json();
    } catch {
        return NextResponse.json({ error: "Invalid body" }, { status: 400 });
    }
    const parsed = parseBookingHours(b);
    if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
    const saved = await setBookingHours(c.acct, c.slug, parsed.value, c.email);
    return NextResponse.json({ hours: saved });
}
