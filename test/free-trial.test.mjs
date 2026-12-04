/**
 * The 14-day free trial (approved by Xander on 2026-12-03).
 *
 * What these pin down are the three risks Xander's rules hang on:
 *
 *   1. Nothing is charged before day 14. At close the trial's payment link is a setup-mode
 *      Checkout Session (no price, no subscription), and the card path saves the card without
 *      creating a subscription. Nothing that can charge exists until the onboarding form.
 *   2. Both fees are charged on day 14. The onboarding fee is a pending invoice item tied to the
 *      subscription, never `add_invoice_items`, which Stripe bills on the invoice made at
 *      creation, even in a trial. (Proven against Stripe test mode with a test clock on
 *      2026-12-03: day 13, no charge; day 14, one invoice of plan + fee, paid. The script is
 *      `scripts/trial-test-clock.mjs`.)
 *   3. The trial starts at the onboarding submission: `trial_end` is fourteen days after the
 *      submission time, including on a retry made later.
 *
 * Plus what the contract says: the trial terms, plan summary and call script carry the approved
 * words and only on a trial order, and the first-month refund counts from the first real charge.
 *
 * The network is the only double: an in-memory Upstash, and Stripe's HTTP API answered from
 * `globalThis.fetch` (the real SDK through its fetch transport, `stripe-fetch-hook.mjs`).
 *
 * Run: `npm test`
 */

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { fakeUpstash } from "./fake-upstash.mjs";
import {
    TRIAL_DAYS,
    trialCheckoutMessage,
    trialCheckoutParams,
    trialEndSeconds,
    trialFeeItemParams,
    trialFeeItemsToDelete,
    trialSubscriptionParams,
    isTrialSetupSession,
} from "../app/lib/trial-billing-rules.mjs";

register("./server-only-hook.mjs", import.meta.url);
register("./stripe-fetch-hook.mjs", import.meta.url);
register("./clerk-unreachable-hook.mjs", import.meta.url);

const KV_URL = "https://kv.test.invalid";
Object.assign(process.env, {
    KV_REST_API_URL: KV_URL,
    KV_REST_API_TOKEN: "test-token",
    UPSTASH_REDIS_REST_URL: KV_URL,
    UPSTASH_REDIS_REST_TOKEN: "test-token",
    STRIPE_SECRET_KEY: "sk_test_trial",
    STRIPE_PRICE_STARTER_MONTHLY: "price_pro_m",
    STRIPE_PRICE_STARTER_ONBOARDING: "price_pro_onb",
});
delete process.env.RESEND_API_KEY;

const { startTrialBilling, startTrialAtSubmission, cancelTrialNow } = await import("../app/lib/trial-billing.ts");
const { openOrderCheckout } = await import("../app/lib/order-checkout.ts");
const { saveAccount } = await import("../app/lib/account-store.ts");
const { getTermsForPlan } = await import("../app/lib/legal/index.ts");
const { hashTermsForPlan } = await import("../app/lib/legal/hash.ts");
const { buildCallScript } = await import("../app/lib/legal/call-script.ts");
const { parseOrderFields, termsView, trialRefusal } = await import("../app/lib/operator-order-input.ts");

const DAY_MS = 24 * 60 * 60 * 1000;
const SUBMITTED = Date.parse("2026-12-10T16:20:00Z");

/* ── the rules, pure ──────────────────────────────────────────────────────── */

test("the trial ends exactly fourteen days after it starts, never later", () => {
    assert.equal(TRIAL_DAYS, 14);
    assert.equal(trialEndSeconds(SUBMITTED), (SUBMITTED + 14 * DAY_MS) / 1000);
    // Floored: a start mid-second can't push the first charge past fourteen days.
    assert.equal(trialEndSeconds(SUBMITTED + 999), (SUBMITTED + 14 * DAY_MS) / 1000);
});

test("the trial subscription carries no one-time item: the fee would be billed at creation", () => {
    const p = trialSubscriptionParams({
        customerId: "cus_1",
        recurringPriceId: "price_pro_m",
        paymentMethodId: "pm_1",
        startedAtMs: SUBMITTED,
        metadata: { order_id: "ord_1" },
    });
    assert.equal(p.add_invoice_items, undefined);
    assert.deepEqual(p.items, [{ price: "price_pro_m" }]);
    assert.equal(p.default_payment_method, "pm_1");
    assert.equal(p.trial_end, trialEndSeconds(SUBMITTED));
    assert.equal(p.trial_period_days, undefined, "the end is a date keyed to the submission, not a count from now");
    assert.equal(p.trial_settings.end_behavior.missing_payment_method, "cancel");
    assert.equal(p.metadata.trial_started_at, String(SUBMITTED));
});

test("the onboarding fee is a pending item on the subscription, priced the way this API version takes it", () => {
    assert.deepEqual(trialFeeItemParams({ customerId: "cus_1", subscriptionId: "sub_1", onboardingPriceId: "price_pro_onb", orderId: "ord_1" }), {
        customer: "cus_1",
        subscription: "sub_1",
        pricing: { price: "price_pro_onb" },
        metadata: { order_id: "ord_1", purpose: "trial-onboarding-fee" },
    });
});

test("the trial's payment link saves a card and prices nothing", () => {
    const p = trialCheckoutParams({ customerId: "cus_1", metadata: { order_id: "ord_1" }, successUrl: "s", cancelUrl: "c", expiresAt: 1, message: "m" });
    assert.equal(p.mode, "setup");
    for (const k of ["line_items", "subscription_data", "allow_promotion_codes"]) assert.equal(p[k], undefined, k);
    assert.equal(p.metadata.trial, "14");
    assert.equal(p.setup_intent_data.metadata.order_id, "ord_1");
    assert.equal(isTrialSetupSession({ mode: "setup", status: "complete", metadata: p.metadata }), true);
    assert.equal(isTrialSetupSession({ mode: "setup", status: "open", metadata: p.metadata }), false);
    assert.equal(isTrialSetupSession({ mode: "subscription", status: "complete", metadata: p.metadata }), false);
});

test("Stripe's save-card page says what Xander approved, with the plan's amounts", () => {
    assert.equal(
        trialCheckoutMessage({ monthlyCents: 19700, onboardingCents: 29700 }),
        "Nothing is charged today. Your 14-day free trial starts when you submit your onboarding form. When it ends, this card is charged $494.00, then $197.00 each month until you cancel.",
    );
});

test("a cancelled trial deletes only its own held fee", () => {
    const items = [
        { id: "ii_fee", subscription: "sub_1", invoice: null, metadata: { purpose: "trial-onboarding-fee" } },
        { id: "ii_other_sub", subscription: "sub_2", invoice: null, metadata: { purpose: "trial-onboarding-fee" } },
        { id: "ii_invoiced", subscription: "sub_1", invoice: "in_1", metadata: { purpose: "trial-onboarding-fee" } },
        { id: "ii_overage", subscription: "sub_1", invoice: null, metadata: { purpose: "overage" } },
    ];
    assert.deepEqual(trialFeeItemsToDelete(items, "sub_1"), ["ii_fee"]);
});

/* ── against network doubles ──────────────────────────────────────────────── */

const redis = fakeUpstash({ url: KV_URL });
const realFetch = globalThis.fetch;
let stripeCalls = [];
let subscriptions = [];
let pendingItems = [];
let failSubscriptionCreate = false;

const list = (data) => ({ object: "list", data, has_more: false, url: "/" });
const form = (body) => new URLSearchParams(body);

async function stripeFetch(url, init) {
    const u = new URL(url);
    const body = String(init.body ?? "");
    stripeCalls.push({ method: init.method, path: u.pathname, search: u.search, body, idempotencyKey: new Headers(init.headers).get("idempotency-key") });
    const json = (status, b) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json", "request-id": "req_test" } });
    const f = form(body);
    if (u.pathname === "/v1/subscriptions" && init.method === "GET") return json(200, list(subscriptions));
    if (u.pathname === "/v1/subscriptions" && init.method === "POST") {
        if (failSubscriptionCreate) return json(500, { error: { type: "api_error", message: "Stripe is down" } });
        const sub = {
            id: `sub_${subscriptions.length + 1}`,
            object: "subscription",
            status: "trialing",
            customer: f.get("customer"),
            trial_end: Number(f.get("trial_end")),
            metadata: Object.fromEntries([...f].filter(([k]) => k.startsWith("metadata[")).map(([k, v]) => [k.slice(9, -1), v])),
        };
        subscriptions.push(sub);
        return json(200, sub);
    }
    if (u.pathname === "/v1/invoiceitems" && init.method === "GET") return json(200, list(pendingItems));
    if (u.pathname === "/v1/invoiceitems" && init.method === "POST") {
        const item = { id: `ii_${pendingItems.length + 1}`, object: "invoiceitem", invoice: null, subscription: f.get("subscription"), metadata: { purpose: f.get("metadata[purpose]") } };
        pendingItems.push(item);
        return json(200, item);
    }
    if (u.pathname.startsWith("/v1/invoiceitems/") && init.method === "DELETE") {
        pendingItems = pendingItems.filter((i) => i.id !== u.pathname.split("/").pop());
        return json(200, { deleted: true });
    }
    if (u.pathname.startsWith("/v1/subscriptions/") && init.method === "DELETE") {
        return json(200, { id: u.pathname.split("/").pop(), object: "subscription", status: "canceled" });
    }
    if (u.pathname === "/v1/checkout/sessions" && init.method === "POST") {
        return json(200, { id: "cs_test_trial", object: "checkout.session", url: "https://checkout.stripe.com/c/pay/cs_test_trial", mode: f.get("mode") });
    }
    throw new Error(`fake stripe: unhandled ${init.method} ${u.pathname}`);
}

/** Every request that could move money. A trial must make none of them before day 14. */
const chargingCalls = () =>
    stripeCalls.filter(
        (c) =>
            c.method === "POST" &&
            (c.path.startsWith("/v1/payment_intents") || c.path.startsWith("/v1/charges") || /\/v1\/invoices(\/|$)/.test(c.path)),
    );

beforeEach(() => {
    redis.reset();
    stripeCalls = [];
    subscriptions = [];
    pendingItems = [];
    failSubscriptionCreate = false;
    globalThis.fetch = async (input, init = {}) => {
        const url = String(input instanceof Request ? input.url : input);
        if (redis.owns(url)) return redis.handle(input, init);
        if (url.startsWith("https://api.stripe.com/")) return stripeFetch(url, init);
        throw new Error(`unexpected fetch: ${url}`);
    };
});
afterEach(() => {
    globalThis.fetch = realFetch;
});

const site = (o = {}) => ({
    slug: "trial-plumbing",
    plan: "starter",
    status: "pending-onboarding",
    addedAt: SUBMITTED - 3 * DAY_MS,
    orderId: "ord_trial",
    stripeCustomerId: "cus_trial",
    trial: { days: 14, paymentMethodId: "pm_saved" },
    ...o,
});

test("submitting the onboarding form starts a trial that ends 14 days later, charging nothing now", async () => {
    const patch = await startTrialAtSubmission({ site: site(), accountEmail: "pat@trial.example", submittedAtMs: SUBMITTED });
    assert.equal(patch.trial.startedAt, SUBMITTED);
    assert.equal(patch.trial.endsAt, SUBMITTED + 14 * DAY_MS);
    assert.equal(patch.trial.paymentMethodId, "pm_saved");
    assert.equal(patch.stripeSubscriptionId, "sub_1");

    const create = stripeCalls.find((c) => c.method === "POST" && c.path === "/v1/subscriptions");
    const f = form(create.body);
    assert.equal(Number(f.get("trial_end")), trialEndSeconds(SUBMITTED), "trial_end is keyed to the submission");
    assert.equal(f.get("default_payment_method"), "pm_saved");
    assert.equal(f.get("items[0][price]"), "price_pro_m");
    assert.equal([...f.keys()].some((k) => k.startsWith("add_invoice_items")), false, "no one-time item on the subscription");
    assert.equal(create.idempotencyKey, "jdd-trial-sub:ord_trial");

    // Both fees are on Stripe for day 14: the plan on the subscription, the fee held for its next invoice.
    const fee = stripeCalls.find((c) => c.method === "POST" && c.path === "/v1/invoiceitems");
    assert.equal(form(fee.body).get("subscription"), "sub_1");
    assert.equal(form(fee.body).get("pricing[price]"), "price_pro_onb");
    assert.deepEqual(chargingCalls(), [], "nothing that charges was called");
});

test("submitting twice starts one trial with one fee", async () => {
    await startTrialBilling({ site: site(), orderId: "ord_trial", plan: "starter", accountEmail: "pat@trial.example", startedAtMs: SUBMITTED });
    await startTrialBilling({ site: site(), orderId: "ord_trial", plan: "starter", accountEmail: "pat@trial.example", startedAtMs: SUBMITTED });
    assert.equal(stripeCalls.filter((c) => c.method === "POST" && c.path === "/v1/subscriptions").length, 1);
    assert.equal(stripeCalls.filter((c) => c.method === "POST" && c.path === "/v1/invoiceitems").length, 1);
});

test("a late retry keeps the submission as the start: no extra days", async () => {
    const late = SUBMITTED + 3 * DAY_MS;
    // `startTrialForOrder` passes the recorded submission time; this is the call it makes.
    const t = await startTrialBilling({ site: site(), orderId: "ord_trial", plan: "starter", accountEmail: "pat@trial.example", startedAtMs: SUBMITTED });
    assert.equal(t.endsAt, SUBMITTED + 14 * DAY_MS);
    assert.ok(t.endsAt < late + 14 * DAY_MS);
    const src = readFileSync(new URL("../app/lib/trial-billing.ts", import.meta.url), "utf8");
    assert.match(src, /startedAtMs: site\.onboardingCompletedAt/, "Start trial billing uses the recorded submission");
});

test("Stripe down at submission: nothing charged, the submission still goes through, the trial waits", async () => {
    failSubscriptionCreate = true;
    const patch = await startTrialAtSubmission({ site: site(), accountEmail: "pat@trial.example", submittedAtMs: SUBMITTED });
    assert.equal(patch, null);
    assert.deepEqual(chargingCalls(), []);
    assert.equal(stripeCalls.some((c) => c.method === "POST" && c.path === "/v1/invoiceitems"), false, "no fee without a subscription");
});

test("only an unstarted trial starts at submission; a paid site is left alone", async () => {
    assert.equal(await startTrialAtSubmission({ site: site({ trial: undefined }), accountEmail: "a@b.c", submittedAtMs: SUBMITTED }), null);
    assert.equal(
        await startTrialAtSubmission({ site: site({ trial: { days: 14, paymentMethodId: "pm", startedAt: 1, endsAt: 2 } }), accountEmail: "a@b.c", submittedAtMs: SUBMITTED }),
        null,
    );
    assert.equal(stripeCalls.length, 0);
});

test("the onboarding route starts the trial with the same timestamp it records as the submission", () => {
    const route = readFileSync(new URL("../app/api/portal/onboarding/route.ts", import.meta.url), "utf8");
    assert.match(route, /startTrialAtSubmission\(\{ site, accountEmail: account\.email, submittedAtMs: submittedAt \}\)/);
    assert.match(route, /onboardingCompletedAt: submittedAt,/);
});

test("cancelling during the trial deletes the held fee and cancels, invoicing nothing", async () => {
    await startTrialBilling({ site: site(), orderId: "ord_trial", plan: "starter", accountEmail: "pat@trial.example", startedAtMs: SUBMITTED });
    stripeCalls = [];
    await cancelTrialNow("sub_1", "cus_trial");
    assert.deepEqual(pendingItems, []);
    const del = stripeCalls.find((c) => c.method === "DELETE" && c.path === "/v1/subscriptions/sub_1");
    assert.ok(del, "the subscription is cancelled");
    assert.match(del.search + del.body, /invoice_now=false/);
    assert.deepEqual(chargingCalls(), []);
});

test("a trial order's payment link is a save-card session: nothing to pay at close", async () => {
    await saveAccount({ email: "pat@trial.example", stripeCustomerId: "cus_trial", sites: [], createdAt: SUBMITTED, updatedAt: SUBMITTED });
    const order = {
        id: "ord_trial",
        version: 1,
        source: "operator-call",
        status: "terms-accepted",
        leadId: "lead_t",
        siteSlug: "trial-plumbing",
        plan: "starter",
        period: "monthly",
        pricing: { kind: "trial", days: 14 },
        client: { legalName: "Trial Plumbing LLC", entityType: "LLC", address: "1 Example Ave", contactName: "Pat", contactTitle: "Owner", email: "pat@trial.example", phone: "+14075550100" },
        vertical: "plumbing",
        receptionistMode: "forwarded",
        forwardingNumber: "+14075550101",
        operator: "xander",
        agreementId: "agr_t",
        agreementKind: "master",
        events: [],
        createdAt: SUBMITTED,
        updatedAt: SUBMITTED,
    };
    await openOrderCheckout(order);
    const create = stripeCalls.find((c) => c.path === "/v1/checkout/sessions");
    const f = form(create.body);
    assert.equal(f.get("mode"), "setup");
    assert.equal([...f.keys()].some((k) => k.startsWith("line_items")), false);
    assert.equal([...f.keys()].some((k) => k.startsWith("subscription_data")), false);
    assert.equal(f.get("metadata[trial]"), "14");
    assert.match(f.get("custom_text[submit][message]"), /Nothing is charged today\..*\$494\.00, then \$197\.00 each month/);
    assert.deepEqual(chargingCalls(), []);

    // The standard order still charges both fees at close, as before.
    stripeCalls = [];
    await openOrderCheckout({ ...order, pricing: { kind: "standard" } });
    const std = form(stripeCalls.find((c) => c.path === "/v1/checkout/sessions").body);
    assert.equal(std.get("mode"), "subscription");
    assert.equal(std.get("line_items[1][price]"), "price_pro_onb");
});

test("fulfilment settles a trial with a saved card only, and never as paid", () => {
    const src = readFileSync(new URL("../app/lib/checkout-fulfillment.ts", import.meta.url), "utf8");
    // A trial needs a card and a paid order must not have one: a mismatch is refused before any write.
    assert.match(src, /if \(trial !== Boolean\(payment\.trialCard\)\)/);
    // A setup-mode session without an order never creates a site.
    assert.match(src, /session\.mode === "setup"\) \{\s*console\.warn\("\[fulfillment\] setup-mode session with no order/);
    // The card path's trial never creates a subscription.
    const moto = readFileSync(new URL("../app/lib/moto-payment.ts", import.meta.url), "utf8");
    const saveTrial = moto.slice(moto.indexOf("async function saveTrialCard"), moto.indexOf("export async function chargeMotoOrder"));
    assert.ok(saveTrial.length > 100);
    assert.doesNotMatch(saveTrial, /subscriptions\.create/);
});

/* ── the contract ─────────────────────────────────────────────────────────── */

const flat = (terms) => terms.sections.flatMap((s) => [...s.intro, ...s.subsections.flatMap((x) => x.blocks)]).map((b) => b.text ?? (b.items ?? b.rows?.flat() ?? []).join(" ")).join("\n");

test("the trial terms say what Xander approved; the standard terms are untouched", () => {
    const trial = getTermsForPlan("starter", { trial: true, campaign: "v1" });
    const std = getTermsForPlan("starter", { campaign: "v1" });
    const fees = trial.sections.find((s) => s.heading === "FEES, BILLING AND REFUNDS");
    const last = fees.subsections.at(-1);
    assert.equal(last.heading, "Free trial");
    assert.equal(
        last.blocks[0].text,
        "If you start with a free trial, nothing is charged at checkout. Your free trial lasts fourteen (14) days from the day you submit your onboarding form. When it ends, we charge the first month's fee and the one-time onboarding fee to the payment method you gave us, and each later monthly fee on the same day of the month. If you cancel before your free trial ends, nothing is charged and the Service ends on the day you cancel. The licence in Section 6.4 starts once the onboarding fee is paid.",
    );
    // Appended last, so no clause number moved.
    assert.deepEqual(
        fees.subsections.slice(0, -1).map((s) => s.num),
        std.sections.find((s) => s.heading === "FEES, BILLING AND REFUNDS").subsections.map((s) => s.num),
    );
    assert.match(flat(trial), /charged at checkout, or when your free trial ends if you start with one\./);
    assert.match(flat(trial), /Plan: Pro\. \$197 per month, plus a one-time onboarding fee of \$297\. Both are charged when your 14-day free trial ends\./);
    assert.doesNotMatch(flat(std), /free trial/i);
    assert.notEqual(hashTermsForPlan("starter", { trial: true }), hashTermsForPlan("starter"));
});

test("the read-aloud script's trial lines are word for word, and only on a trial", () => {
    const s = buildCallScript("starter", "monthly", { trial: true });
    assert.deepEqual(s.lines.slice(1, 4), [
        "You start with a 14-day free trial, and nothing is charged today. The trial starts when you submit your onboarding form and ends 14 days later.",
        "When it ends, we charge your card $494: $197 for your first month plus the one-time onboarding fee of $297. After that, you are charged $197 on that date each month until you cancel.",
        "You can cancel any time before the trial ends, and nothing is charged.",
    ]);
    assert.match(s.version, /-starter-trial-monthly-/);
    const std = buildCallScript("starter", "monthly");
    assert.doesNotMatch(std.lines.join(" "), /free trial/);
    assert.notEqual(s.hash, std.hash);
});

test("a trial order: $0 today, only on Starter, Pro and Growth, only on a new client's first site", () => {
    const base = {
        leadId: "lead_t",
        siteSlug: "trial-plumbing",
        vertical: "plumbing",
        receptionistMode: "forwarded",
        forwardingNumber: "+14075550101",
        client: { legalName: "T LLC", entityType: "LLC", address: "1 A", contactName: "P", contactTitle: "O", email: "p@t.example", phone: "+14075550100" },
    };
    const ok = parseOrderFields({ ...base, plan: "starter", trial: true });
    assert.deepEqual(ok.fields.pricing, { kind: "trial", days: 14 });
    assert.deepEqual(parseOrderFields({ ...base, plan: "starter" }).fields.pricing, { kind: "standard" });
    assert.equal(parseOrderFields({ ...base, plan: "starter", trial: "yes" }).fields.pricing.kind, "standard", "only `true` turns it on");
    assert.match(trialRefusal({ pricing: { kind: "trial", days: 14 } }, "addendum"), /new client's first site/);
    assert.equal(trialRefusal({ pricing: { kind: "trial", days: 14 } }, "master"), null);

    const order = { ...ok.fields, id: "ord_t", version: 1, source: "operator-call", status: "draft", operator: "xander", events: [], createdAt: 1, updatedAt: 1 };
    const view = termsView(order, "master");
    assert.equal(view.totals.today, 0);
    assert.equal(view.totals.nextPaymentAt, null);
    assert.deepEqual(view.totals.trial, { days: 14, firstCharge: 494 });
    assert.equal(termsView({ ...order, pricing: { kind: "standard" } }, "master").totals.today, 494);
});

test("the first-month refund counts from the first charge, not the trial's $0 invoice", () => {
    const src = readFileSync(new URL("../app/lib/first-month-refund.ts", import.meta.url), "utf8");
    assert.match(src, /i\.status_transitions\?\.paid_at && i\.amount_paid > 0/);
});

test("the welcome email and the fee row say what Xander approved for a trial (2026-12-03)", async () => {
    const { WELCOME_TRIAL_OPENING, renderWelcomeEmail } = await import("../app/lib/welcome-email.ts");
    assert.equal(
        WELCOME_TRIAL_OPENING,
        "Thanks for joining Juneau Digital Designs. You've accepted our Terms of Service and your card is saved for your 14-day free trial, which starts when you submit your onboarding form. Before we start building, here's what we need from you.",
    );
    const base = { signerEmail: "pat@trial.example", signerName: "Pat", clientLegalName: "Trial Plumbing LLC", plan: "starter", receptionistMode: "forwarded", siteSlug: "trial-plumbing" };
    const trial = renderWelcomeEmail({ ...base, trial: true }).html;
    assert.ok(trial.includes(WELCOME_TRIAL_OPENING));
    assert.doesNotMatch(trial, /we've got your first payment/);
    assert.match(renderWelcomeEmail(base).html, /we've got your first payment/, "a paid client's email is unchanged");

    const rows = getTermsForPlan("starter", { trial: true, campaign: "v1" }).sections.at(-1).subsections.flatMap((s) => s.blocks).filter((b) => b.kind === "table").flatMap((b) => b.rows);
    assert.ok(rows.some(([label]) => label === "One-time onboarding fee (charged once, when your free trial ends)"));
    assert.ok(!rows.some(([label]) => label.includes("at checkout")));
});
