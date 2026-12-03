/**
 * Prove the 14-day free trial against Stripe TEST mode with test clocks.
 *
 *   node --env-file=.env.local scripts/trial-test-clock.mjs
 *
 * Refuses anything but an `sk_test_` key. Sends exactly what the app sends, through the same rules
 * module (`app/lib/trial-billing-rules.mjs`): the trialing subscription keyed to a submission time,
 * and the onboarding fee as a pending item on it. Then moves simulated time and reads back what
 * Stripe actually charged. Three cases:
 *
 *   A. Card works:   day 13, nothing charged; day 14, ONE invoice of plan + fee, paid; active.
 *   B. Cancelled on day 5 (the app's `cancelTrialNow`): nothing is ever charged, even past day 14.
 *   C. Card declined on day 14: nothing collected, the subscription is past_due (the portal shows
 *      "Payment overdue" and /manage flags it).
 *
 * Creates a throwaway product with two prices, and one test clock per case; deletes the clocks
 * (and the customers on them) and archives the product at the end, pass or fail.
 */
import Stripe from "stripe";
import {
    trialEndSeconds,
    trialFeeItemParams,
    trialFeeItemsToDelete,
    trialSubscriptionParams,
} from "../app/lib/trial-billing-rules.mjs";

const key = process.env.STRIPE_SECRET_KEY ?? "";
if (!key.startsWith("sk_test_")) {
    console.error("Refusing: STRIPE_SECRET_KEY is not a test key.");
    process.exit(1);
}
const stripe = new Stripe(key);
const DAY = 86_400;
const MONTHLY = 19_700;
const FEE = 29_700;
const clocks = [];
let failed = false;

function check(label, ok, detail = "") {
    console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
    if (!ok) failed = true;
}

async function advance(clockId, to) {
    await stripe.testHelpers.testClocks.advance(clockId, { frozen_time: to });
    for (let i = 0; i < 60; i++) {
        const c = await stripe.testHelpers.testClocks.retrieve(clockId);
        if (c.status === "ready") return;
        await new Promise((r) => setTimeout(r, 2000));
    }
    throw new Error(`clock ${clockId} never became ready`);
}

async function charges(customer) {
    const list = await stripe.charges.list({ customer, limit: 20 });
    return list.data.filter((c) => c.status === "succeeded");
}

async function startTrial(name, card, prices) {
    const now = Math.floor(Date.now() / 1000);
    const clock = await stripe.testHelpers.testClocks.create({ frozen_time: now, name: `jdd-trial-${name}` });
    clocks.push(clock.id);
    const customer = await stripe.customers.create({ test_clock: clock.id, payment_method: card, invoice_settings: { default_payment_method: card } });
    const pm = (await stripe.customers.listPaymentMethods(customer.id, { type: "card" })).data[0].id;
    // The onboarding form was submitted "now" on this clock.
    const submittedMs = now * 1000;
    const sub = await stripe.subscriptions.create(
        trialSubscriptionParams({ customerId: customer.id, recurringPriceId: prices.monthly, paymentMethodId: pm, startedAtMs: submittedMs, metadata: { order_id: `test-${name}` } }),
    );
    await stripe.invoiceItems.create(trialFeeItemParams({ customerId: customer.id, subscriptionId: sub.id, onboardingPriceId: prices.fee, orderId: `test-${name}` }));
    check(`${name}: trial_end is 14 days after the submission`, sub.trial_end === trialEndSeconds(submittedMs), `${sub.trial_end}`);
    return { clock: clock.id, customer: customer.id, sub: sub.id, start: now };
}

let product;
try {
    product = await stripe.products.create({ name: "jdd-trial-test-clock (temporary)" });
    const prices = {
        monthly: (await stripe.prices.create({ product: product.id, unit_amount: MONTHLY, currency: "usd", recurring: { interval: "month" } })).id,
        fee: (await stripe.prices.create({ product: product.id, unit_amount: FEE, currency: "usd" })).id,
    };

    // A. Card works.
    const a = await startTrial("A-card-works", "pm_card_visa", prices);
    check("A: nothing charged at the start", (await charges(a.customer)).length === 0);
    await advance(a.clock, a.start + 13 * DAY);
    check("A: nothing charged on day 13", (await charges(a.customer)).length === 0);
    check("A: still trialing on day 13", (await stripe.subscriptions.retrieve(a.sub)).status === "trialing");
    await advance(a.clock, a.start + 14 * DAY + 2 * 3600);
    const aCharges = await charges(a.customer);
    check("A: one charge on day 14", aCharges.length === 1, `${aCharges.length}`);
    check("A: it is the plan plus the onboarding fee", aCharges[0]?.amount === MONTHLY + FEE, `${aCharges[0]?.amount}`);
    const aInv = (await stripe.invoices.list({ subscription: a.sub, limit: 10 })).data.filter((i) => i.amount_paid > 0);
    check("A: on one invoice", aInv.length === 1 && aInv[0].amount_paid === MONTHLY + FEE, aInv.map((i) => `${i.billing_reason}:${i.amount_paid}`).join(","));
    check("A: subscription active", (await stripe.subscriptions.retrieve(a.sub)).status === "active");

    // B. Cancelled on day 5, as the portal's cancel does it.
    const b = await startTrial("B-cancelled", "pm_card_visa", prices);
    await advance(b.clock, b.start + 5 * DAY);
    const pending = await stripe.invoiceItems.list({ customer: b.customer, pending: true });
    const ids = trialFeeItemsToDelete(
        pending.data.map((i) => ({ id: i.id, invoice: typeof i.invoice === "string" ? i.invoice : null, subscription: i.subscription ?? i.parent?.subscription_details?.subscription, metadata: i.metadata })),
        b.sub,
    );
    check("B: the held fee is found", ids.length === 1, `${ids.length}`);
    for (const id of ids) await stripe.invoiceItems.del(id);
    await stripe.subscriptions.cancel(b.sub, { invoice_now: false, prorate: false });
    await advance(b.clock, b.start + 20 * DAY);
    check("B: nothing ever charged", (await charges(b.customer)).length === 0);
    check("B: no fee left pending", (await stripe.invoiceItems.list({ customer: b.customer, pending: true })).data.length === 0);

    // C. Card declined when the trial ends.
    const c = await startTrial("C-declined", "pm_card_chargeCustomerFail", prices);
    await advance(c.clock, c.start + 14 * DAY + 2 * 3600);
    check("C: nothing collected", (await charges(c.customer)).length === 0);
    const cStatus = (await stripe.subscriptions.retrieve(c.sub)).status;
    check("C: subscription past_due (portal: Payment overdue)", cStatus === "past_due", cStatus);
} catch (e) {
    failed = true;
    console.error("ERROR", e?.message ?? e);
} finally {
    for (const id of clocks) await stripe.testHelpers.testClocks.del(id).catch(() => {});
    if (product) await stripe.products.update(product.id, { active: false }).catch(() => {});
    console.log(failed ? "\nFAILED" : "\nALL PASSED", `(${clocks.length} test clocks deleted)`);
    process.exit(failed ? 1 : 0);
}
