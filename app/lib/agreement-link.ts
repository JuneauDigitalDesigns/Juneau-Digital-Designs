import "server-only";
import { Redis } from "@upstash/redis";
import type { OperatorOrder } from "@jdd/schema";
import { getAccount } from "./account-store";
import { getAddendumForPlan, getSchedule, getTermsForPlan } from "./legal";
import type { Section } from "./legal/types";
import { accountFacts } from "./operator-order-input";
import { getOrder, transitionOrder } from "./operator-orders";
import { isTrialTerms, recordClickwrapOrderAcceptance, termsHashForOrder } from "./verbal-agreement";
import { agreementLinkState, newAgreeCode, orderDocFingerprint } from "./agreement-link.mjs";
import { hashConsentText, savePendingConsent } from "./sms-consent";
import type { SmsConsentCopy } from "./sms-consent-text";

/**
 * The private link an order's client uses to read and agree to the full agreement themselves,
 * instead of having a summary read to them on the call.
 *
 * The link lives beside the order, not on it: the order's shape belongs to `@jdd/schema`, whose
 * parser drops fields it doesn't know, and this state is the agency's alone.
 *
 * Agreeing records the same `AgreementRecord` a verbal acceptance does, through the same code, so
 * fulfilment attaches it to the account and site with no idea which path produced it.
 */

let _redis: Redis | null = null;
function getRedis(): Redis {
    if (!_redis) _redis = Redis.fromEnv();
    return _redis;
}

const LINK_TTL_SECONDS = 60 * 60 * 24;
/** Kept a week once used, so the client reloading the page still sees it was recorded. */
const ACCEPTED_TTL_SECONDS = 60 * 60 * 24 * 7;
const TERMS_LOCK_SECONDS = 60;

const linkKey = (code: string) => `jdd:agree:${code}`;
const orderLinkKey = (orderId: string) => `jdd:order-agree:${orderId}`;
const termsLockKey = (orderId: string) => `jdd:order-terms-lock:${orderId}`;

export interface AgreementLink {
    orderId: string;
    fingerprint: string;
    createdAt: number;
    expiresAt: number;
    acceptedAt?: number;
}

/**
 * Only one acceptance at a time per order. Read aloud and the client's own page can land together,
 * and each would otherwise find the order still in draft and write its own agreement.
 */
export async function withTermsLock<T>(orderId: string, fn: () => Promise<T>): Promise<T | null> {
    const held = await getRedis().set(termsLockKey(orderId), Date.now(), { nx: true, ex: TERMS_LOCK_SECONDS });
    if (held === null) return null;
    try {
        return await fn();
    } finally {
        await getRedis().del(termsLockKey(orderId)).catch(() => {});
    }
}

async function fingerprintFor(order: OperatorOrder): Promise<{ fingerprint: string; kind: "master" | "addendum"; termsHash: string; parentAgreementId?: string }> {
    const facts = accountFacts(await getAccount(order.client.email), order);
    const termsHash = termsHashForOrder(order, facts.agreementKind);
    return {
        fingerprint: orderDocFingerprint(order, termsHash),
        kind: facts.agreementKind,
        termsHash,
        ...(facts.parentAgreementId ? { parentAgreementId: facts.parentAgreementId } : {}),
    };
}

async function readLink(code: string): Promise<AgreementLink | null> {
    return getRedis().get<AgreementLink>(linkKey(code));
}

/**
 * The order's link. Reuses a live one unless `fresh` asks for a replacement (which kills the old
 * one) or the order has changed since it was made.
 */
export async function createAgreementLink(order: OperatorOrder, opts: { fresh?: boolean } = {}): Promise<{ code: string; expiresAt: number }> {
    const { fingerprint } = await fingerprintFor(order);
    const redis = getRedis();
    const currentCode = await redis.get<string>(orderLinkKey(order.id));
    if (currentCode) {
        const current = await readLink(currentCode);
        if (!opts.fresh && current && agreementLinkState({ link: current, order, fingerprint, nowMs: Date.now() }) === "active") {
            return { code: currentCode, expiresAt: current.expiresAt };
        }
        await redis.del(linkKey(currentCode));
    }
    const code = newAgreeCode();
    const createdAt = Date.now();
    const expiresAt = createdAt + LINK_TTL_SECONDS * 1000;
    const link: AgreementLink = { orderId: order.id, fingerprint, createdAt, expiresAt };
    await Promise.all([
        redis.set(linkKey(code), link, { ex: LINK_TTL_SECONDS }),
        redis.set(orderLinkKey(order.id), code, { ex: LINK_TTL_SECONDS }),
    ]);
    return { code, expiresAt };
}

/** Everything the client's page needs, or just the state when there's nothing to show. */
export async function resolveAgreementLink(code: string): Promise<
    /** `unknown`: no such code was ever issued (or it has expired away), what a guess finds. */
    | { state: "inactive"; unknown?: true }
    | { state: "accepted"; order: OperatorOrder }
    | { state: "active"; order: OperatorOrder; sections: Section[]; termsHash: string; version: string }
> {
    const link = await readLink(code);
    if (!link) return { state: "inactive", unknown: true };
    const order = await getOrder(link.orderId);
    if (!order) return { state: "inactive" };
    const { fingerprint, kind, termsHash } = await fingerprintFor(order);
    const state = agreementLinkState({ link, order, fingerprint, nowMs: Date.now() });
    if (state === "inactive") return { state };
    if (state === "accepted") return { state, order };
    const doc =
        kind === "addendum"
            ? getAddendumForPlan(getSchedule(order.plan))
            : getTermsForPlan(order.plan, {
                  webOnly: order.plan === "starter" && order.receptionistMode === "declined",
                  // The page shows the words the hash names: the trial terms on a trial order.
                  trial: isTrialTerms(order, kind),
              });
    return { state, order, sections: doc.sections, termsHash, version: doc.version };
}

export class AgreementLinkError extends Error {
    constructor(message: string, readonly code: string, readonly status = 409) {
        super(message);
    }
}

/**
 * The client ticked the box. Re-checks everything under the lock, records the agreement the same
 * way a verbal one is recorded, moves the order on, and marks the link used.
 *
 * `smsConsent` is the optional owner SMS opt-in, ticked beside the mobile number on the same page
 * (Xander, 2026-11-11). It is held exactly as `/api/agreement` holds one: a pending consent keyed
 * by the new agreement's id, carrying the acceptance's own time, IP and user agent and the
 * version and hash of the words shown. Fulfilment promotes it into the account's consent
 * (`sms:consent:*`) once the payment clears, so nobody is texted for a purchase that never
 * happened, which is the flow the campaign registers.
 */
export async function acceptAgreementLink(
    code: string,
    input: { pageOpenedAt: string; scrollCompletedAt: string; ip: string; userAgent: string; path: string },
    smsConsent?: { phone: string; copy: SmsConsentCopy },
) {
    const link = await readLink(code);
    if (!link) throw new AgreementLinkError("This link is no longer active.", "inactive", 410);

    const outcome = await withTermsLock(link.orderId, async () => {
        const order = await getOrder(link.orderId);
        if (!order) throw new AgreementLinkError("This link is no longer active.", "inactive", 410);
        const { fingerprint, kind, parentAgreementId } = await fingerprintFor(order);
        const fresh = await readLink(code);
        const state = agreementLinkState({ link: fresh, order, fingerprint, nowMs: Date.now() });
        if (state === "accepted") return { order, result: null };
        if (state !== "active") throw new AgreementLinkError("This link is no longer active.", "inactive", 410);

        const result = await recordClickwrapOrderAcceptance(order, {
            kind,
            ...(parentAgreementId ? { parentAgreementId } : {}),
            ...input,
        });
        const saved = await transitionOrder(
            order,
            "terms-accepted",
            { kind: "terms-accepted", text: `Terms ${result.record.agreementVersion} accepted online` },
            { agreementId: result.record.id, agreementKind: kind },
        );
        await getRedis().set(linkKey(code), { ...link, acceptedAt: Date.now() }, { ex: ACCEPTED_TTL_SECONDS });

        // After the agreement and the order are safely written, and never allowed to fail the
        // acceptance: losing a signature over a secondary write is far worse than an owner
        // turning texts on later. Same rule as /api/agreement.
        if (smsConsent) {
            try {
                await savePendingConsent({
                    agreementId: result.record.id,
                    phone: smsConsent.phone,
                    // The acceptance's own facts, so the consent and the agreement can never
                    // disagree about when, or who was at the keyboard.
                    capturedAt: result.record.audit.signedAt,
                    ip: result.record.audit.ip,
                    userAgent: result.record.audit.userAgent,
                    consentTextHash: hashConsentText(smsConsent.copy.text),
                    consentTextVersion: smsConsent.copy.version,
                    signerEmail: order.client.email,
                });
            } catch (e) {
                console.error(`[agree] ${result.record.id} SMS consent write failed, alerts will stay off`, e);
            }
        }
        return { order: saved, result };
    });
    if (!outcome) throw new AgreementLinkError("Your acceptance is being recorded. Reload the page in a moment.", "in-progress");
    return outcome;
}
