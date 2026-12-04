import "server-only";
import type Stripe from "stripe";
import { isTrialOrder, TRIAL_DAYS, trialEndFor, upsertSite, type OperatorOrder, type PortalPlan, type PortalSite } from "@jdd/schema";
import { getAccount, saveAccount } from "./account-store";
import { stripe } from "./stripe";
import { getPlan, monthlyPriceIdFor } from "./plans";
import { sendOpsNotice } from "./ops-notice";
import {
    TRIAL_FEE_PURPOSE,
    TRIAL_MARK,
    trialFeeItemParams,
    trialFeeItemsToDelete,
    trialIdempotencyKeys,
    trialSubscriptionParams,
} from "./trial-billing-rules.mjs";

/**
 * The 14-day free trial's Stripe calls (approved 2026-12-03). The rules, and why each one is
 * shaped as it is, are in `trial-billing-rules.mjs`; this file only does the I/O.
 */

export class TrialBillingError extends Error {
    constructor(message: string, readonly code: string) {
        super(message);
    }
}

/** The card a completed setup-mode Checkout Session saved, or null. */
export async function savedCardOfSetupSession(session: Stripe.Checkout.Session): Promise<string | null> {
    const ref = session.setup_intent;
    if (!ref) return null;
    const si = typeof ref === "string" ? await stripe.setupIntents.retrieve(ref) : ref;
    if (si.status !== "succeeded") return null;
    const pm = si.payment_method;
    return typeof pm === "string" ? pm : (pm?.id ?? null);
}

export interface TrialStart {
    subscriptionId: string;
    startedAt: number;
    endsAt: number;
}

/**
 * Start a trial site's billing: the trialing subscription (trial ends fourteen days after
 * `startedAtMs`, the onboarding submission) on the saved card, and the onboarding fee held for the
 * trial-end invoice.
 *
 * Safe to run twice for one order, which is what makes a retry safe: an existing trial
 * subscription for the order is reused, the create carries an idempotency key, and the fee item is
 * only created when the subscription has none. Throws `TrialBillingError` when it can't start,
 * having charged nothing.
 */
export async function startTrialBilling(input: {
    site: Pick<PortalSite, "trial" | "stripeCustomerId" | "slug">;
    orderId: string;
    plan: PortalPlan;
    accountEmail: string;
    agreementId?: string;
    startedAtMs: number;
}): Promise<TrialStart> {
    const { site, orderId, plan, startedAtMs } = input;
    const paymentMethodId = site.trial?.paymentMethodId;
    if (!paymentMethodId) throw new TrialBillingError("No card was saved for this trial.", "no-card");
    const customerId = site.stripeCustomerId;
    if (!customerId) throw new TrialBillingError("This site has no Stripe customer.", "no-customer");

    const cfg = getPlan(plan);
    const recurring = cfg ? monthlyPriceIdFor(cfg) : null;
    const onboarding = cfg?.onboardingPriceId;
    // Refused rather than started without the fee: a trial that ends charging only the month
    // would give the onboarding away silently.
    if (!recurring || !onboarding) throw new TrialBillingError("That plan isn't configured for billing.", "no-price");

    const keys = trialIdempotencyKeys(orderId);
    const existing = await stripe.subscriptions.list({ customer: customerId, status: "all", limit: 20 });
    let sub = existing.data.find(
        (s) => s.metadata?.order_id === orderId && s.metadata?.trial === TRIAL_MARK && s.status !== "canceled" && s.status !== "incomplete_expired",
    );
    if (!sub) {
        sub = await stripe.subscriptions.create(
            trialSubscriptionParams({
                customerId,
                recurringPriceId: recurring,
                paymentMethodId,
                startedAtMs,
                metadata: {
                    order_id: orderId,
                    plan,
                    site_slug: site.slug,
                    account_email: input.accountEmail,
                    ...(input.agreementId ? { agreement_id: input.agreementId } : {}),
                },
            }) as Stripe.SubscriptionCreateParams,
            { idempotencyKey: keys.subscription },
        );
    }

    const pending = await stripe.invoiceItems.list({ customer: customerId, pending: true, limit: 100 });
    const hasFee = pending.data.some(
        (i) => i.metadata?.purpose === TRIAL_FEE_PURPOSE && subscriptionOfItem(i) === sub.id,
    );
    if (!hasFee) {
        await stripe.invoiceItems.create(
            trialFeeItemParams({ customerId, subscriptionId: sub.id, onboardingPriceId: onboarding, orderId }) as Stripe.InvoiceItemCreateParams,
            { idempotencyKey: keys.feeItem },
        );
    }

    // The trial's dates as Stripe holds them, so the portal and Stripe can't disagree.
    const startedAt = Number(sub.metadata?.trial_started_at) || startedAtMs;
    return { subscriptionId: sub.id, startedAt, endsAt: trialEndFor(startedAt) };
}

/**
 * The onboarding form was submitted: start the trial's clock (2026-12-03, "the 14 days start when
 * they submit their onboarding form"). Returns the site fields to write in the same update that
 * records the submission, or null when the site is not an unstarted trial.
 *
 * Never throws. If Stripe can't be reached the submission still goes through (the client did
 * nothing wrong), the site keeps `trial` with no `startedAt`, and JDD is told. The console's
 * "Start trial billing" retries it later with the SAME start, the recorded submission time, so a
 * late retry never gives the client extra days.
 */
export async function startTrialAtSubmission(input: {
    site: PortalSite;
    accountEmail: string;
    submittedAtMs: number;
}): Promise<Pick<PortalSite, "stripeSubscriptionId" | "trial"> | null> {
    const { site } = input;
    if (!site.trial || site.trial.startedAt) return null;
    try {
        if (!site.orderId) throw new TrialBillingError("This trial site has no order.", "no-order");
        const t = await startTrialBilling({
            site,
            orderId: site.orderId,
            plan: site.plan,
            accountEmail: input.accountEmail,
            ...(site.agreementId ? { agreementId: site.agreementId } : {}),
            startedAtMs: input.submittedAtMs,
        });
        return { stripeSubscriptionId: t.subscriptionId, trial: { ...site.trial, startedAt: t.startedAt, endsAt: t.endsAt } };
    } catch (e) {
        console.error("[trial] could not start trial billing at onboarding", site.slug, e);
        await sendOpsNotice("[JDD] Free trial billing didn't start", [
            `<strong>${escapeHtml(site.slug)}</strong> submitted their onboarding form, but their free trial's subscription couldn't be created in Stripe.`,
            `Nothing has been charged. Use Start trial billing in the console before provisioning; it keeps the submission time as the trial's start.`,
            `Stripe said: ${escapeHtml(e instanceof Error ? e.message : String(e))}`,
        ]).catch((err) => console.error("[trial] ops notice failed", site.slug, err));
        return null;
    }
}

/**
 * What the console shows about an order's trial: whether its clock has started, when it ends, and
 * whether it needs "Start trial billing" (submitted, but no subscription). Null on a paid order.
 */
export interface OrderTrialView {
    days: number;
    onboardingSubmittedAt: number | null;
    startedAt: number | null;
    endsAt: number | null;
    subscriptionId: string | null;
    /** The form was submitted but the subscription wasn't created. Provisioning waits for it. */
    needsStart: boolean;
}

export async function orderTrialView(order: OperatorOrder): Promise<OrderTrialView | null> {
    if (!isTrialOrder(order)) return null;
    const account = await getAccount(order.client.email);
    const site = account?.sites.find((s) => s.slug === order.siteSlug);
    const submitted = site?.onboardingCompletedAt ?? null;
    return {
        days: TRIAL_DAYS,
        onboardingSubmittedAt: submitted,
        startedAt: site?.trial?.startedAt ?? null,
        endsAt: site?.trial?.endsAt ?? null,
        subscriptionId: site?.trial?.startedAt ? (site.stripeSubscriptionId ?? null) : null,
        needsStart: Boolean(submitted && site?.trial && !site.trial.startedAt),
    };
}

/**
 * "Start trial billing": the retry when the subscription couldn't be created at submission. The
 * trial starts at the recorded submission time, never now, so a late retry gives no extra days.
 */
export async function startTrialForOrder(order: OperatorOrder): Promise<OrderTrialView | null> {
    if (!isTrialOrder(order)) throw new TrialBillingError("This order isn't a free trial.", "not-trial");
    const account = await getAccount(order.client.email);
    const site = account?.sites.find((s) => s.slug === order.siteSlug);
    if (!account || !site) throw new TrialBillingError("No portal site for this order yet.", "no-site");
    if (!site.onboardingCompletedAt) throw new TrialBillingError("The onboarding form hasn't been submitted, so the trial hasn't started.", "not-submitted");
    if (!site.trial) throw new TrialBillingError("This site has no saved trial card.", "no-card");
    if (!site.trial.startedAt) {
        const t = await startTrialBilling({
            site,
            orderId: order.id,
            plan: site.plan,
            accountEmail: account.email,
            ...(site.agreementId ? { agreementId: site.agreementId } : {}),
            startedAtMs: site.onboardingCompletedAt,
        });
        await saveAccount(
            upsertSite(account, { slug: site.slug, stripeSubscriptionId: t.subscriptionId, trial: { ...site.trial, startedAt: t.startedAt, endsAt: t.endsAt } }, Date.now()),
        );
    }
    return orderTrialView(order);
}

/**
 * Is this site's cancellation a free-trial cancellation (ends today, nothing charged)?
 * - "not-started": the card is saved, but the onboarding form hasn't been submitted, so no
 *   subscription exists yet;
 * - "trialing": the trial is running and hasn't charged;
 * - null: not a trial, or the trial already converted (its first charge went through, or failed
 *   and is being retried), which is an ordinary cancellation.
 */
export async function trialCancelMode(site: Pick<PortalSite, "trial" | "stripeSubscriptionId">): Promise<"not-started" | "trialing" | null> {
    if (!site.trial) return null;
    if (!site.trial.startedAt || !site.stripeSubscriptionId) return "not-started";
    const sub = await stripe.subscriptions.retrieve(site.stripeSubscriptionId);
    return sub.status === "trialing" ? "trialing" : null;
}

function escapeHtml(s: string): string {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** The subscription a (pending) invoice item belongs to, in both API shapes. */
function subscriptionOfItem(i: Stripe.InvoiceItem): string | null {
    const legacy = (i as unknown as { subscription?: string | null }).subscription;
    const parent = (i as unknown as { parent?: { subscription_details?: { subscription?: string } } | null }).parent;
    return legacy ?? parent?.subscription_details?.subscription ?? null;
}

/**
 * End a trial before it charges: delete the held onboarding fee, then cancel the subscription at
 * once. Nothing is invoiced, so nothing is charged (Terms: "If you cancel before your free trial
 * ends, nothing is charged and the Service ends on the day you cancel").
 */
export async function cancelTrialNow(subscriptionId: string, customerId: string): Promise<void> {
    const pending = await stripe.invoiceItems.list({ customer: customerId, pending: true, limit: 100 });
    const ids = trialFeeItemsToDelete(
        pending.data.map((i) => ({ id: i.id, invoice: typeof i.invoice === "string" ? i.invoice : (i.invoice?.id ?? null), subscription: subscriptionOfItem(i), metadata: i.metadata })),
        subscriptionId,
    );
    for (const id of ids) await stripe.invoiceItems.del(id);
    await stripe.subscriptions.cancel(subscriptionId, { invoice_now: false, prorate: false });
}
