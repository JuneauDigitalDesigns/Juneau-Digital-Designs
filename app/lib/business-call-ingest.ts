import { type PlanInterest, type QueuedLead } from "@/app/lib/lead-queue";

/**
 * Turn one Retell `call` object from JDD's OWN receptionist into a QueuedLead.
 *
 * The sibling of demo-call-ingest.ts, but for the agency business line rather than the demo.
 * A caller dials JDD's number, /api/voice rings the owner's cell first, and on no-answer hands
 * the call to JDD's business agent (lib/agency-agent in jdd-ops). After the call Retell posts
 * `call_analyzed` to /api/lead/business-call, which verifies the signature and the agent id and
 * then calls this to build the lead the console /leads board shows.
 *
 * The analysis field names + meanings are the agent's post_call_analysis_data, defined in
 * jdd-ops/lib/agency-agent/index.js (buildAgencyAnalysisData); keep them in step:
 *   caller_name → name, business_name → businessName, callback_number → phone (fallback
 *   from_number), caller_email → email, plan_interest → planInterest, qualifying_notes (+
 *   qualified, sms_consent) → notes.
 *
 * Pure and KV-free on purpose: the route owns authenticity, the agent allowlist, the event
 * filter and the SET NX idempotency; this owns only the mapping, so it can be unit-tested
 * against a recorded-shape payload. See test/business-call-ingest.test.mjs.
 */

/** Long enough for a real answer, short enough that a card always renders it. */
const MAX_FIELD = 120;
/** The qualifying answers can run longer than a one-line field, but still bounded. */
const MAX_NOTES_TEXT = 2000;

export function clean(v: unknown, max = MAX_FIELD): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  if (!t || t.toLowerCase() === "null" || t.toLowerCase() === "n/a") return null;
  return t.slice(0, max);
}

/**
 * The name a business-call lead gets when the caller never gave one — the same placeholder a
 * hand-made card is born with on the console (NEW_LEAD_NAME in jdd-ops console/src/lib/leadFacts.ts).
 * Copied, not imported: the console is a separate app this site has no dependency on.
 */
export const NAMELESS_LEAD_BUSINESS = "New lead";

/**
 * The agent's `plan_interest` enum → QueuedLead.planInterest (the schema's plan ids).
 * "website" → the website plan; "receptionist" and "both" both start at Starter (the entry plan
 * with the AI receptionist); "unsure", empty or anything unexpected → null.
 */
export function mapPlanInterest(v: unknown): PlanInterest | null {
  switch (clean(v)?.toLowerCase()) {
    case "website":
      return "website";
    case "receptionist":
    case "both":
      return "starter";
    default:
      return null;
  }
}

const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** How the caller's stated interest reads in the notes (the raw agent enum, not the mapped plan). */
const PLAN_INTEREST_LABEL: Record<string, string> = {
  website: "Website",
  receptionist: "AI receptionist",
  both: "Website + AI receptionist",
  unsure: "Not sure yet",
};

const QUALIFIED_LABEL: Record<string, string> = {
  yes: "Yes",
  no: "No",
  unsure: "Unsure",
};

const SMS_CONSENT_LABEL: Record<string, string> = {
  granted: "Yes — may be texted about this",
  declined: "No",
  unknown: "Not asked / unclear",
};

/**
 * The lead's notes as sanitized rich HTML (the format the console's notes editor stores and
 * re-sanitizes on the way out, lib/notesSanitize.ts). Only the allowlisted tags <p> and <strong>
 * are emitted, and every piece of caller-supplied text is HTML-escaped first, so nothing the
 * caller said can become markup. Returns undefined when there is nothing worth recording.
 */
function buildNotesHtml(custom: Record<string, unknown>): string | undefined {
  const blocks: string[] = [];

  const qualifyingNotes = clean(custom.qualifying_notes, MAX_NOTES_TEXT);
  if (qualifyingNotes) {
    // Keep the caller's own line breaks as separate paragraphs; escape every line.
    for (const line of qualifyingNotes.split(/\r\n?|\n/)) {
      const t = line.trim();
      if (t) blocks.push(`<p>${escapeHtml(t)}</p>`);
    }
  }

  const planRaw = clean(custom.plan_interest)?.toLowerCase();
  if (planRaw) {
    blocks.push(`<p><strong>Plan interest:</strong> ${escapeHtml(PLAN_INTEREST_LABEL[planRaw] ?? planRaw)}</p>`);
  }

  const qualifiedRaw = clean(custom.qualified)?.toLowerCase();
  if (qualifiedRaw) {
    blocks.push(`<p><strong>Qualified:</strong> ${escapeHtml(QUALIFIED_LABEL[qualifiedRaw] ?? qualifiedRaw)}</p>`);
  }

  const smsRaw = clean(custom.sms_consent)?.toLowerCase();
  if (smsRaw) {
    blocks.push(`<p><strong>Can text:</strong> ${escapeHtml(SMS_CONSENT_LABEL[smsRaw] ?? smsRaw)}</p>`);
  }

  return blocks.length ? blocks.join("") : undefined;
}

/**
 * Build the QueuedLead for one business receptionist call, or null when the call has no usable
 * id (nothing can be keyed on it, so it can't be deduped).
 */
export function businessCallToLead(
  call: Record<string, unknown>,
  now: number = Date.now(),
): QueuedLead | null {
  const callId = clean(call.call_id, 200);
  if (!callId) return null;

  const analysis = (call.call_analysis ?? {}) as Record<string, unknown>;
  const custom = (analysis.custom_analysis_data ?? {}) as Record<string, unknown>;

  const name = clean(custom.caller_name) ?? "";
  const businessName = clean(custom.business_name) ?? NAMELESS_LEAD_BUSINESS;
  const phone = clean(custom.callback_number, 40) ?? clean(call.from_number, 40) ?? "";
  const email = clean(custom.caller_email);
  const planInterest = mapPlanInterest(custom.plan_interest);
  const notes = buildNotesHtml(custom);

  return {
    id: crypto.randomUUID(),
    receivedAt: now,
    source: "call",
    stage: "new",
    name,
    businessName,
    phone,
    ...(email ? { email } : {}),
    planInterest,
    ...(notes ? { notes } : {}),
    callId,
    activity: [{ at: now, kind: "created", text: "Caught by AI receptionist" }],
  };
}
