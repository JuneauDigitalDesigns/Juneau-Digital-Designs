import { NextResponse } from "next/server";
import { verify as verifyRetellSignature } from "retell-sdk";
import { businessCallToLead } from "@/app/lib/business-call-ingest";
import { claimLeadForCall, enqueueLead, releaseLeadForCall } from "@/app/lib/lead-queue";

/**
 * Retell post-call webhook for JDD's OWN AI receptionist → a lead on the console /leads board.
 *
 * The sibling of /api/lead/call (the demo line). A caller dials JDD's business number; /api/voice
 * rings the owner's cell first and, on no-answer, hands the call to JDD's business agent
 * (jdd-ops lib/agency-agent). After the call Retell posts `call_analyzed` here, and this turns it
 * into a `source: "call"` lead. Gated in the same layers as the demo route, each stopping a
 * different thing:
 *
 *   1. signature      — someone who isn't Retell
 *   2. agent allowlist — Retell, but a CLIENT agent (or the demo), not JDD's business agent
 *   3. event filter    — our agent, but an event with no analysis on it yet
 *   4. idempotency     — the same real call delivered twice (SET NX on the reverse index)
 *   5. field sanitising— a real call where the caller said something absurd (see the ingest lib)
 *   6. quiet failures  — anyone probing to learn how the above works
 *
 * A valid signature alone is NOT authorization: every agent in our Retell account signs with the
 * same account key, so without step 2 a client's call — or the demo's — could manufacture a JDD
 * business lead. The agent id is pinned to RETELL_AGENT_ID, JDD's business agent.
 */

export const runtime = "nodejs";

/**
 * Verify the `x-retell-signature` header using Retell's OWN implementation (retell-sdk), exactly
 * as /api/lead/call does — same reasoning: a signature check is the wrong place to re-derive the
 * scheme, since it fails closed and silent. The body must be the exact bytes received.
 */
async function signatureValid(raw: string, header: string | null, apiKey: string): Promise<boolean> {
  if (!header) return false;
  try {
    return await verifyRetellSignature(raw, apiKey, header);
  } catch {
    // A malformed header makes the verifier throw; that's a rejection, not a 500.
    return false;
  }
}

export async function POST(req: Request) {
  const apiKey = process.env.RETELL_API_KEY;
  const businessAgentId = process.env.RETELL_AGENT_ID;

  if (!apiKey || !businessAgentId) {
    // Misconfiguration, not an attack. Loud in the log, blank to the caller.
    console.error("[/api/lead/business-call] RETELL_API_KEY or RETELL_AGENT_ID not set");
    return new NextResponse(null, { status: 500 });
  }

  const raw = await req.text();

  // ── 1. Authenticity ───────────────────────────────────────────────────────
  if (!(await signatureValid(raw, req.headers.get("x-retell-signature"), apiKey))) {
    console.warn("[/api/lead/business-call] rejected: bad or missing signature");
    return new NextResponse(null, { status: 401 });
  }

  let payload: { event?: string; call?: Record<string, unknown> };
  try {
    payload = JSON.parse(raw);
  } catch {
    return new NextResponse(null, { status: 400 });
  }

  const call = (payload.call ?? {}) as Record<string, unknown>;
  const agentId = typeof call.agent_id === "string" ? call.agent_id : null;

  // ── 2. Authorization ──────────────────────────────────────────────────────
  // 200, not 403: this IS a legitimate delivery from our own Retell account, just from a client's
  // agent (or the demo) rather than JDD's business agent. A non-2xx would make Retell retry forever.
  if (agentId !== businessAgentId) {
    return new NextResponse(null, { status: 200 });
  }

  // ── 3. Event filter ───────────────────────────────────────────────────────
  // Only call_analyzed carries custom_analysis_data. Acting on call_ended would create a lead with
  // every extracted field empty.
  if (payload.event !== "call_analyzed") {
    return new NextResponse(null, { status: 200 });
  }

  // ── 5. Build + sanitise (the ingest lib owns the field mapping) ───────────
  const lead = businessCallToLead(call);
  if (!lead) {
    // No usable call_id — nothing can be keyed on it.
    return new NextResponse(null, { status: 400 });
  }

  // ── 4. Idempotency ────────────────────────────────────────────────────────
  // SET NX on jdd:lead:by-call:{callId}: the first delivery wins and may enqueue; a Retell retry
  // finds the key set and is ignored (200, so it stops retrying). enqueueLead re-sets the same key
  // to the same id — a harmless idempotent write.
  if (!(await claimLeadForCall(lead.callId!, lead.id))) {
    return new NextResponse(null, { status: 200 });
  }

  try {
    await enqueueLead(lead);
  } catch (e) {
    // ── 6. Fail closed, stay quiet ────────────────────────────────────────
    // Release the claim so Retell's retry isn't mistaken for a duplicate, then 500 so it retries.
    await releaseLeadForCall(lead.callId!).catch(() => {});
    console.error("[/api/lead/business-call] write failed", e);
    return new NextResponse(null, { status: 500 });
  }

  return new NextResponse(null, { status: 200 });
}
