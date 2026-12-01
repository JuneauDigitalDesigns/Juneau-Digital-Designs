import { NextResponse } from "next/server";
import { resolvePortalRequest } from "@/app/lib/portal-account";
import { accountScope } from "@/app/lib/portal-kv";
import { markFeedbackRead } from "@/app/lib/review-feedback";

export const runtime = "nodejs";

/**
 * Mark one piece of review feedback read (the owner opening it).
 *
 * Ungated, like the Reviews tab itself: every tier has the review funnel, so every tier has
 * feedback and therefore read state. The site comes from `?site=` and is validated against the
 * account's own sites by `resolvePortalRequest`; the feedback is addressed by id within that
 * site's account-scoped namespace, so one account can never stamp another's record.
 */
export async function POST(request: Request) {
    const ctx = await resolvePortalRequest(request);
    if (!ctx.ok) return ctx.response;

    let body: unknown;
    try {
        body = await request.json();
    } catch {
        return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
    }

    const feedbackId = (body as { feedbackId?: unknown })?.feedbackId;
    if (typeof feedbackId !== "string" || !feedbackId) {
        return NextResponse.json({ error: "feedbackId is required" }, { status: 400 });
    }

    const updated = await markFeedbackRead(accountScope(ctx.account.email), ctx.site.slug, feedbackId);
    if (!updated) return NextResponse.json({ error: "Not found" }, { status: 404 });

    return NextResponse.json({ ok: true, readAt: updated.readAt });
}
