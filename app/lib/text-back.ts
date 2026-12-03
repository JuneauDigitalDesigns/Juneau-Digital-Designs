import "server-only";
import { createHash, randomUUID } from "node:crypto";
import { Redis } from "@upstash/redis";
import { siteFeature } from "@jdd/schema";
import { findAccountEmailByScope, getAccount } from "./account-store";
import { CALL_CONSENT_TTL_SECONDS } from "./call-consent";
import { issueTextConsentToken } from "./customer-text-consent-token";
import type { Admission } from "./lead-admit";
import { normalizeE164 } from "./phone";
import { appendMessage, createCustomer, getReviewSend, setNumberOwner, setOwnerEmail } from "./portal-crm";
import { readSpokenConsent } from "./spoken-consent-check";
import { sendSms } from "./twilio";

/**
 * The "Text me back" tab on a Growth or Enterprise client's lead form (Xander, 2026-12-03).
 *
 * The visitor picks the tab, ticks a box agreeing to be texted, and the client's OWN number sends
 * them one text at once, on the client's own `CUSTOMER_CARE` campaign. The submission is recorded
 * as a normal lead either way; this module only decides whether the text goes, and sends it.
 *
 * The client site never sends and never holds Twilio credentials. It checks the box's hash and
 * passes the proof here with the lead, and everything is checked again here, at send time:
 *
 *  1. The admission (`lead-admit.ts`) claimed a text-back: the human check PASSED on the host the
 *     form was posted to, and the number is inside every text-back limit (`claimTextBack`).
 *  2. The proof names an approved wording and its hash covers the words.
 *  3. The site's `messaging` feature is ready: Growth/Enterprise, live, its campaign verified.
 *  4. The sender is the client's own service and number, never JDD's (also refused in `sendSms`).
 *  5. The number hasn't opted out of this business's texts, or said no on a call.
 *  6. The proof is saved before anything is sent.
 *
 * Any "no" holds the text and keeps the lead. A text that went out also puts the visitor on the
 * Customers board, so their reply threads instead of being dropped (`webhooks/twilio-sms` keeps
 * replies only from customers).
 */

let _redis: Redis | null = null;
function getRedis(): Redis {
    if (!_redis) _redis = Redis.fromEnv();
    return _redis;
}

/**
 * The box's words, by version. A standalone copy of `@jdd/ui`'s LEAD_TEXT_CONSENT_TEMPLATE (the
 * agency has no `@jdd/ui` dependency), and of jdd-ops `contact.route.ts`'s TEXT_CONSENT_WORDING.
 * Approved by Xander with the plan on 2026-12-03. A new wording adds a row; never edit one.
 */
export const TEXT_CONSENT_WORDING: Record<string, string> = {
    "lead-text-consent-v1":
        "I agree that {business} may text me at the number I entered, about this request. The first text is sent automatically. Message and data rates may apply. Message frequency varies. Reply STOP to opt out, HELP for help. I don't have to agree in order to buy anything.",
};

/** The first text, approved with the plan on 2026-12-03. No visitor-typed words go in it. */
export function textBackMessage(businessName: string): string {
    return `Hi, this is ${businessName}. Thanks for your request on our website. Reply here with what you need and where, and we'll get back to you. Reply STOP to opt out.`;
}

const canonical = (text: string) => text.replace(/\s+/g, " ").trim();
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * The business name as it may appear in a text from the client's number: letters, digits and the
 * punctuation real names use, nothing that reads as a link. Null when the name isn't already that,
 * because the name came from the client site and must be one the visitor actually saw.
 */
export function textableBusinessName(raw: unknown): string | null {
    if (typeof raw !== "string") return null;
    const name = canonical(raw);
    if (!name || name.length > 80) return null;
    if (!/^[\p{L}\p{M}\p{N} &'’.,()-]+$/u.test(name)) return null;
    if (/(?:https?|www)/i.test(name) || /\.[a-z]{2,}(?:\s|$)/i.test(name)) return null;
    return name;
}

export interface TextBackProof {
    textVersion: string;
    textHash: string;
    text: string;
    businessName: string;
    capturedAt: string | null;
    pageUrl: string | null;
    ip: string;
    userAgent: string;
}

const str = (v: unknown, max: number): string | null =>
    typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null;

/** The site's proof of the tick, or null if it isn't one an approved wording backs. */
export function verifiedTextBackRequest(raw: unknown): TextBackProof | null {
    if (!raw || typeof raw !== "object") return null;
    const r = raw as Record<string, unknown>;
    const textVersion = str(r.textVersion, 64);
    const businessName = textableBusinessName(r.businessName);
    if (!textVersion || !businessName || !Object.hasOwn(TEXT_CONSENT_WORDING, textVersion)) return null;
    const text = canonical(TEXT_CONSENT_WORDING[textVersion].replace("{business}", () => businessName));
    if (str(r.text, 1000) !== text || r.textHash !== sha256(text)) return null;
    return {
        textVersion,
        textHash: sha256(text),
        text,
        businessName,
        capturedAt: str(r.capturedAt, 40),
        pageUrl: str(r.pageUrl, 500),
        ip: str(r.ip, 64) ?? "unknown",
        userAgent: str(r.userAgent, 500) ?? "unknown",
    };
}

/* ── the proof log ───────────────────────────────────────────────────────── */

const logKey = (slug: string, phone: string) => `text:consent:log:${slug}:${phone}`;

/**
 * Append-only, never read by the portal, kept like the callback consent (`call-consent.ts`): five
 * years from the latest agreement for that number on that site.
 */
export async function recordTextConsent(
    input: TextBackProof & { slug: string; acctScope: string; phone: string; name: string | null; leadId: string },
): Promise<void> {
    const event = { ...input, id: randomUUID(), recordedAt: new Date().toISOString() };
    const key = logKey(input.slug, input.phone);
    await getRedis().multi().rpush(key, event).expire(key, CALL_CONSENT_TTL_SECONDS).exec();
}

export async function getTextConsentLog(slug: string, phone: string): Promise<unknown[]> {
    return getRedis().lrange(logKey(slug, phone), 0, -1);
}

/* ── the send ────────────────────────────────────────────────────────────── */

export type TextBackHold =
    | "no-claim"
    | "bad-consent"
    | "not-ready"
    | "wrong-sender"
    | "opted-out"
    | "declined"
    | "unavailable"
    | "proof-not-saved"
    | "failed";

export type TextBackOutcome = { sent: true; sid: string | null } | { sent: false; reason: TextBackHold };

export async function sendTextBack(input: {
    owner: { acctScope: string; slug: string };
    admission: Admission | null;
    request: unknown;
    leadId: string;
    name: string | null;
    email: string | null;
}): Promise<TextBackOutcome> {
    const { owner, admission, leadId } = input;
    const phone = normalizeE164(admission?.phone ?? "");
    if (!admission?.textBack || admission.verification !== "passed" || !phone) {
        return { sent: false, reason: "no-claim" };
    }
    const proof = verifiedTextBackRequest(input.request);
    if (!proof) return { sent: false, reason: "bad-consent" };

    const acct = owner.acctScope;
    let account;
    try {
        const email = await findAccountEmailByScope(acct);
        account = email ? await getAccount(email) : null;
    } catch (e) {
        console.error(`[text-back] ${owner.slug}: account unreadable`, e);
        return { sent: false, reason: "unavailable" };
    }
    const site = account?.sites.find((s) => s.slug === owner.slug);
    if (!account || !site || siteFeature(site, "messaging").state !== "ready") {
        return { sent: false, reason: "not-ready" };
    }

    const from = site.twilioNumber?.trim() ?? "";
    const service = site.messagingServiceSid?.trim() ?? "";
    if (
        !from ||
        !/^MG[0-9A-Za-z]{32}$/.test(service) ||
        service === process.env.TWILIO_MESSAGING_SERVICE_SID?.trim() ||
        from === process.env.TWILIO_NOTIFICATION_NUMBER?.trim()
    ) {
        console.error(`[text-back] ${owner.slug}: not sending from a service or number that isn't the client's own`);
        return { sent: false, reason: "wrong-sender" };
    }

    // A STOP to this business, or a no on a call, outranks a ticked box. A call log that can't be
    // read might hold a no, so it holds the text too. An unanswered ask on an earlier call does
    // not: the visitor has just answered it, in writing.
    try {
        if ((await getReviewSend(acct, phone))?.optedOut) return { sent: false, reason: "opted-out" };
        const spoken = await readSpokenConsent({ account, site }, phone);
        if (spoken === "unavailable") return { sent: false, reason: "unavailable" };
        if (spoken === "declined") return { sent: false, reason: "declined" };
    } catch (e) {
        console.error(`[text-back] ${owner.slug}: consent unreadable`, e);
        return { sent: false, reason: "unavailable" };
    }

    try {
        await recordTextConsent({ ...proof, slug: owner.slug, acctScope: acct, phone, name: input.name, leadId });
    } catch (e) {
        console.error(`[text-back] ${owner.slug}: proof not saved, not texting`, e);
        return { sent: false, reason: "proof-not-saved" };
    }

    const body = textBackMessage(proof.businessName);
    let sid: string | null;
    try {
        ({ sid } = await sendSms({
            to: phone,
            body,
            lane: "customer",
            messagingServiceSid: service,
            from,
            consent: issueTextConsentToken(phone, "web-form-text"),
            statusCallback: process.env.TWILIO_STATUS_CALLBACK_URL || undefined,
        }));
    } catch (e) {
        console.error(`[text-back] ${owner.slug}: send failed`, e);
        return { sent: false, reason: "failed" };
    }

    // The text is out. What follows makes the reply land somewhere; a failure here is logged, and
    // the visitor is still told the truth (it was sent).
    try {
        const now = new Date().toISOString();
        const { customer } = await createCustomer(
            acct,
            owner.slug,
            { name: input.name, phone, email: input.email, source: "web-form", sourceRef: `lead:${leadId}`, firstContactAt: now },
            "text-back",
        );
        await appendMessage(acct, owner.slug, customer.customerId, {
            direction: "out",
            body,
            at: now,
            messageSid: sid,
            status: sid ? "queued" : "sent",
            sentBy: "text-back",
        });
        await setNumberOwner(from, { acctScope: acct, slug: owner.slug });
        await setOwnerEmail(acct, account.email);
    } catch (e) {
        console.error(`[text-back] ${owner.slug}: sent, but the customer thread wasn't written`, e);
    }
    return { sent: true, sid };
}
