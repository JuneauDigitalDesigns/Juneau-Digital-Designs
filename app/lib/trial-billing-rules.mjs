/**
 * The 14-day free trial's Stripe rules, kept pure so the tests run exactly what the routes send.
 * Approved by Xander on 2026-12-03.
 *
 * How a trial is billed, and why each piece is shaped the way it is:
 *
 *   1. At close, the card is SAVED, never charged. The payment link is a Checkout Session in
 *      `setup` mode (no subscription, no invoice, no amount), and the card path saves the typed
 *      card with a SetupIntent and stops there.
 *   2. Nothing exists in Stripe that can charge until the client submits their onboarding form.
 *      Then the subscription is created with `trial_end` exactly fourteen days after that
 *      submission, on the saved card. Stripe's trial invoice at creation is $0.
 *   3. The one-time onboarding fee is a PENDING INVOICE ITEM tied to that subscription, so it
 *      lands on the first real invoice, the one at trial end, beside the first month.
 *
 *      It is never `add_invoice_items` on the subscription: Stripe bills those on the invoice made
 *      at creation, even during a trial ("The customer pays the one-time amount upfront", Stripe's
 *      free-trial docs). That would charge the fee on the day the form is submitted.
 *
 * Proven against Stripe test mode with a test clock on 2026-12-03: day 13, no charge; day 14, one
 * invoice of the plan price plus the fee, paid automatically.
 *
 * This account's API version names an invoice item's price `pricing.price`; a bare `price` is
 * refused ("Received unknown parameter: price").
 */

export const TRIAL_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Metadata value that marks a trial on Checkout Sessions, SetupIntents and subscriptions. */
export const TRIAL_MARK = String(TRIAL_DAYS);

/**
 * The fulfilment key for a trial whose card was saved on the card path. There is no Checkout
 * Session and no subscription yet, so the order id keys it: one trial per order.
 *
 * @param {string} orderId
 */
export function trialRef(orderId) {
  return `trial:${orderId}`;
}

/**
 * Stripe's `trial_end` for a trial that started at `startedAtMs`: fourteen days on, in whole
 * seconds. Floored, so the charge never comes later than the fourteen days promised.
 *
 * @param {number} startedAtMs
 */
export function trialEndSeconds(startedAtMs) {
  return Math.floor((startedAtMs + TRIAL_DAYS * DAY_MS) / 1000);
}

/** "$494.00" */
function cents(n) {
  return `$${(n / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/**
 * The line above the button on Stripe's save-card page. Word for word as Xander approved it on
 * 2026-12-03, with the plan's amounts.
 *
 * @param {{ monthlyCents: number, onboardingCents: number }} amounts
 */
export function trialCheckoutMessage({ monthlyCents, onboardingCents }) {
  return `Nothing is charged today. Your 14-day free trial starts when you submit your onboarding form. When it ends, this card is charged ${cents(monthlyCents + onboardingCents)}, then ${cents(monthlyCents)} each month until you cancel.`;
}

/**
 * The payment link for a trial order: a Checkout Session that saves the card and charges nothing.
 *
 * No `line_items`, no `subscription_data`, no `allow_promotion_codes`: setup mode has nothing to
 * price, and a code has nothing to discount. No `consent_collection` either: the terms were
 * already accepted on the call or on the private agreement link, and whether Stripe takes the
 * ToS tick in setup mode isn't documented, so it isn't relied on.
 *
 * @param {{ customerId: string, metadata: Record<string, string>, successUrl: string, cancelUrl: string, expiresAt: number, message: string }} input
 */
export function trialCheckoutParams({ customerId, metadata, successUrl, cancelUrl, expiresAt, message }) {
  const meta = { ...metadata, trial: TRIAL_MARK };
  return {
    mode: "setup",
    customer: customerId,
    payment_method_types: ["card"],
    success_url: successUrl,
    cancel_url: cancelUrl,
    metadata: meta,
    setup_intent_data: { metadata: meta },
    custom_text: { submit: { message } },
    expires_at: expiresAt,
  };
}

/**
 * Is this a completed trial Checkout Session (card saved, nothing charged)?
 *
 * @param {{ mode?: string | null, status?: string | null, metadata?: Record<string, string> | null }} session
 */
export function isTrialSetupSession(session) {
  return session.mode === "setup" && session.status === "complete" && session.metadata?.trial === TRIAL_MARK;
}

/**
 * The trialing subscription, created when the onboarding form is submitted.
 *
 * `trial_settings.end_behavior.missing_payment_method: "cancel"`: if the saved card is removed
 * before the trial ends, the subscription cancels instead of producing an invoice nobody can pay.
 *
 * @param {{ customerId: string, recurringPriceId: string, paymentMethodId: string, startedAtMs: number, metadata: Record<string, string> }} input
 */
export function trialSubscriptionParams({ customerId, recurringPriceId, paymentMethodId, startedAtMs, metadata }) {
  return {
    customer: customerId,
    items: [{ price: recurringPriceId }],
    default_payment_method: paymentMethodId,
    trial_end: trialEndSeconds(startedAtMs),
    trial_settings: { end_behavior: { missing_payment_method: "cancel" } },
    metadata: { ...metadata, trial: TRIAL_MARK, trial_started_at: String(startedAtMs) },
  };
}

/**
 * The onboarding fee, held for the trial-end invoice: a pending invoice item on the subscription.
 *
 * @param {{ customerId: string, subscriptionId: string, onboardingPriceId: string, orderId: string }} input
 */
export function trialFeeItemParams({ customerId, subscriptionId, onboardingPriceId, orderId }) {
  return {
    customer: customerId,
    subscription: subscriptionId,
    pricing: { price: onboardingPriceId },
    metadata: { order_id: orderId, purpose: TRIAL_FEE_PURPOSE },
  };
}

export const TRIAL_FEE_PURPOSE = "trial-onboarding-fee";

/**
 * Stripe idempotency keys for starting one order's trial. A double submission, or a retry after a
 * timeout, gets Stripe's first answer back instead of a second subscription or a second fee.
 *
 * @param {string} orderId
 */
export function trialIdempotencyKeys(orderId) {
  return { subscription: `jdd-trial-sub:${orderId}`, feeItem: `jdd-trial-fee:${orderId}` };
}

/**
 * The pending fee items a cancelled trial must delete, so a later invoice for this customer can
 * never pick up a fee for a trial that ended without a charge.
 *
 * @param {{ id: string, subscription?: string | null, invoice?: string | null, metadata?: Record<string, string> | null, parent?: { subscription_details?: { subscription?: string } } | null }[]} items
 * @param {string} subscriptionId
 */
export function trialFeeItemsToDelete(items, subscriptionId) {
  return items
    .filter((i) => !i.invoice)
    .filter((i) => (i.subscription ?? i.parent?.subscription_details?.subscription) === subscriptionId)
    .filter((i) => i.metadata?.purpose === TRIAL_FEE_PURPOSE)
    .map((i) => i.id);
}
