import { NextResponse } from "next/server";
import { resolveIngestToken } from "@/app/lib/portal-leads";
import { getPortalRatelimit } from "@/app/lib/portal-kv";
import { recordFeedback } from "@/app/lib/review-feedback";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Private feedback ingest from a client site's review funnel.
 *
 * The client's `/review` page sends 4–5★ customers to Google and routes 1–3★ customers to a
 * private feedback form. That form posts here (server-side, via the client site's own route, for
 * the reasons `ingest/lead/route.ts` lays out) so an unhappy customer's complaint lands in the
 * owner's portal instead of on a public profile.
 *
 * ── Auth, the same model as lead ingest ─────────────────────────────────────────────────────
 * The bearer is the client's existing per-site `LEAD_INGEST_TOKEN`, and **the account and slug
 * come from the token, never from the body** (`resolveIngestToken`). A site that could name its
 * own slug could post feedback into another client's portal. The `host` the body carries is
 * informational only — it is never trusted to decide where the record is written.
 */

const MAX_BODY_BYTES = 8 * 1024;
const CAP = { message: 2000, name: 200, contact: 320 } as const;

const str = (v: unknown, max: number): string | null => {
    if (typeof v !== "string") return null;
    const t = v.trim();
    return t ? t.slice(0, max) : null;
};

/**
 * Read the body with a hard byte cap, so a valid-token holder can't stream an oversize payload
 * into memory past the content-length pre-check (which is absent or lies on a chunked request).
 * Returns the text, or null the moment the stream exceeds `max`.
 */
async function readCappedBody(request: Request, max: number): Promise<string | null> {
    const stream = request.body;
    if (!stream) return await request.text(); // No stream to meter (e.g. empty body).
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value) continue;
            total += value.byteLength;
            if (total > max) {
                await reader.cancel();
                return null;
            }
            chunks.push(value);
        }
    } finally {
        reader.releaseLock();
    }
    return new TextDecoder().decode(Buffer.concat(chunks));
}

export async function POST(request: Request) {
    // Length-check before parsing: a 50 MB body should cost a header read, not a JSON parse.
    const declared = Number(request.headers.get("content-length") ?? 0);
    if (declared > MAX_BODY_BYTES) {
        return NextResponse.json({ error: "Payload too large" }, { status: 413 });
    }

    const auth = request.headers.get("authorization") ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : null;

    let owner;
    try {
        owner = await resolveIngestToken(token);
    } catch {
        // KV is down. This is ours, not the caller's — 503 so the client site surfaces a
        // retryable failure rather than telling us the token is bad.
        return NextResponse.json({ error: "Feedback store unavailable" }, { status: 503 });
    }
    if (!owner) {
        console.warn("[ingest/review-feedback] rejected: unknown or missing token");
        return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    // Rate limit per token, after auth so an unauthenticated flood cannot consume a client's
    // budget. A public form is a spam vector. Its own bucket, separate from lead ingest.
    const { success } = await getPortalRatelimit().limit(`review-feedback:${owner.slug}`);
    if (!success) {
        return NextResponse.json({ error: "Too many requests" }, { status: 429 });
    }

    const raw = await readCappedBody(request, MAX_BODY_BYTES);
    if (raw === null) {
        return NextResponse.json({ error: "Payload too large" }, { status: 413 });
    }

    let body: Record<string, unknown>;
    try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
        body = parsed as Record<string, unknown>;
    } catch {
        return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
    }

    // Honeypot: a bot filling a hidden field gets a 200 and no write. Returning an error would
    // tell it which field gave it away.
    if (str(body.jdd_hp, 10)) {
        return NextResponse.json({ ok: true, feedbackId: null });
    }

    // Stars is the whole point of the funnel, and 1–3 by construction: 4–5★ goes to Google and
    // never reaches this form. Reject anything else rather than store a rating we can't trust.
    const stars = body.stars;
    if (typeof stars !== "number" || !Number.isInteger(stars) || stars < 1 || stars > 3) {
        return NextResponse.json({ error: "A star rating of 1 to 3 is required" }, { status: 400 });
    }

    // The complaint. A low rating on its own is still signal, so an empty message is allowed; a
    // non-string one is not.
    if (body.message !== undefined && typeof body.message !== "string") {
        return NextResponse.json({ error: "Invalid message" }, { status: 400 });
    }
    const message = str(body.message, CAP.message) ?? "";

    let feedback;
    try {
        feedback = await recordFeedback({
            acctScope: owner.acctScope,
            slug: owner.slug,
            stars,
            message,
            name: str(body.name, CAP.name),
            contact: str(body.contact, CAP.contact),
        });
    } catch (e) {
        console.error(`[ingest/review-feedback] write failed for ${owner.slug}`, e);
        return NextResponse.json({ error: "Could not record the feedback" }, { status: 502 });
    }

    return NextResponse.json({ ok: true, feedbackId: feedback.feedbackId });
}
