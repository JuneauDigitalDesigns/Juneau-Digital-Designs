/**
 * The lead form's "Text me back" tab, end to end through the real routes: `/api/ingest/admit`
 * claims the text-back, `/api/ingest/lead` records the lead and sends the first text from the
 * client's OWN number (`text-back.ts`).
 *
 * **What this guards (Xander, 2026-12-03):** "I don't want unverified users getting access to my
 * client's business text/messaging system." A public form that can make a business number text an
 * arbitrary phone is an abuse magnet, so every way a submission could reach the send without a
 * person, a verified campaign, the client's own sender and a ticked box is a test here.
 *
 * Real routes and stores. The doubles: an in-memory Upstash, a Cloudflare siteverify that behaves
 * like the real one (a token is good once, for one hostname), and Twilio's Messages API.
 */

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { register } from "node:module";
import { fakeUpstash } from "./fake-upstash.mjs";

register("./server-only-hook.mjs", import.meta.url);
register("./next-server-hook.mjs", import.meta.url);

const KV_URL = "https://kv.test.invalid";
Object.assign(process.env, {
    KV_REST_API_URL: KV_URL,
    KV_REST_API_TOKEN: "test-token",
    UPSTASH_REDIS_REST_URL: KV_URL,
    UPSTASH_REDIS_REST_TOKEN: "test-token",
    TWILIO_ACCOUNT_SID: `AC${"1".repeat(32)}`,
    TWILIO_AUTH_TOKEN: "test-auth",
});

const { POST: admitPOST } = await import("../app/api/ingest/admit/route.ts");
const { POST: leadPOST } = await import("../app/api/ingest/lead/route.ts");
const { listLeads } = await import("../app/lib/portal-leads.ts");
const { accountScope } = await import("../app/lib/portal-kv.ts");
const { findCustomerByPhone, listMessages, markReviewOptOut, recordReviewSend } = await import(
    "../app/lib/portal-crm.ts"
);
const { getTextConsentLog, textBackMessage, TEXT_CONSENT_WORDING } = await import("../app/lib/text-back.ts");
const { claimCallback } = await import("../app/lib/lead-gate.ts");

const OWNER = "owner@arthursplumbing.test";
const ACCT = accountScope(OWNER);
const SLUG = "arthurs-plumbing";
const TOKEN = "t".repeat(64);
const HOST = "arthursplumbing.vercel.app";
const SECRET = "live-secret-for-tests";
const BUSINESS = "Arthur's Plumbing";
const CELL = "+12073181838";

const CLIENT_NUMBER = "+14075550100";
const CLIENT_SERVICE = `MG${"c".repeat(32)}`;
const MASTER_SERVICE = `MG${"a".repeat(32)}`;
const NOTIFICATION_NUMBER = "+14075550999";

const TEXT = TEXT_CONSENT_WORDING["lead-text-consent-v1"].replace("{business}", BUSINESS);
const HASH = createHash("sha256").update(TEXT).digest("hex");

const redis = fakeUpstash({
    url: KV_URL,
    resolve: (key) => (key === `portal:lead:token:v1:${TOKEN}` ? { acctScope: ACCT, slug: SLUG } : undefined),
});

/** Growth, live, campaign verified, its own service and number. No call log. */
function seedSite(over = {}) {
    const site = {
        slug: SLUG,
        status: "live",
        plan: "growth",
        receptionistMode: "forwarded",
        addedAt: 1,
        a2pStatus: "verified",
        twilioNumber: CLIENT_NUMBER,
        messagingServiceSid: CLIENT_SERVICE,
        ...over,
    };
    redis.kv.set(`jdd:account:${OWNER}`, {
        value: JSON.stringify({ email: OWNER, clerkUserId: null, sites: [site], createdAt: 1, updatedAt: 1 }),
        exp: null,
    });
}

const spent = new Set();
let tokenSeq = 0;
const solved = (host = HOST) => `pass:${host}:lead:${++tokenSeq}`;
function siteverify(form) {
    if (form.get("secret") !== SECRET) return Response.json({ success: false, "error-codes": ["invalid-input-secret"] });
    const token = form.get("response") ?? "";
    if (spent.has(token)) return Response.json({ success: false, "error-codes": ["timeout-or-duplicate"] });
    spent.add(token);
    const [kind, host, action = "lead"] = token.split(":");
    if (kind !== "pass") return Response.json({ success: false, "error-codes": ["invalid-input-response"] });
    return Response.json({ success: true, hostname: host, action });
}

const realFetch = globalThis.fetch;
let texts = [];

beforeEach(() => {
    redis.reset();
    spent.clear();
    texts = [];
    process.env.LEAD_FORM_TURNSTILE_SECRET_KEY = SECRET;
    process.env.TWILIO_MESSAGING_SERVICE_SID = MASTER_SERVICE;
    process.env.TWILIO_NOTIFICATION_NUMBER = NOTIFICATION_NUMBER;
    process.env.RESEND_API_KEY = "re_test";
    for (const k of Object.keys(process.env)) if (k.startsWith("GATE_")) delete process.env[k];
    seedSite();
    globalThis.fetch = async (input, init = {}) => {
        const url = String(input instanceof Request ? input.url : input);
        if (redis.owns(url)) return redis.handle(input, init);
        if (url === "https://challenges.cloudflare.com/turnstile/v0/siteverify") {
            return siteverify(new URLSearchParams(String(init.body)));
        }
        if (url.startsWith("https://api.twilio.com/")) {
            texts.push(Object.fromEntries(new URLSearchParams(String(init.body))));
            return Response.json({ sid: `SM${"s".repeat(32)}` });
        }
        if (url === "https://api.resend.com/emails") return Response.json({ id: "email_1" });
        throw new Error(`unexpected fetch: ${url}`);
    };
});

afterEach(() => {
    globalThis.fetch = realFetch;
});

const post = async (handler, path, body) => {
    const res = await handler(
        new Request(`https://www.juneaudigitaldesigns.com${path}`, {
            method: "POST",
            headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
            body: JSON.stringify(body),
        }),
    );
    return { status: res.status, body: await res.json() };
};

const proof = (over = {}) => ({
    textVersion: "lead-text-consent-v1",
    textHash: HASH,
    text: TEXT,
    businessName: BUSINESS,
    capturedAt: new Date().toISOString(),
    pageUrl: `https://${HOST}/`,
    ip: "203.0.113.9",
    userAgent: "test",
    ...over,
});

/** Exactly what the client site's `/api/contact` does for the Text tab. */
async function submitText({ admit = {}, request = proof(), phone = CELL, ip = "203.0.113.9" } = {}) {
    const a = await post(admitPOST, "/api/ingest/admit", {
        turnstileToken: solved(),
        ip,
        phone,
        wantsCallback: false,
        wantsTextBack: true,
        host: HOST,
        deployment: "production",
        humanCheck: "on",
        ...admit,
    });
    if (a.status !== 200) return { refused: a.body.error, admit: a };
    const l = await post(leadPOST, "/api/ingest/lead", {
        name: "Maria",
        phone,
        contactMethod: "text",
        admissionId: a.body.admissionId,
        ...(request ? { textBackRequest: request } : {}),
    });
    return { admit: a.body, lead: l };
}

const clientTexts = () => texts.filter((t) => t.From === CLIENT_NUMBER);

/* ── the happy path ───────────────────────────────────────────────────────── */

test("a person who ticks the box gets one text from the client's own number, and one lead", async () => {
    const out = await submitText();
    assert.equal(out.admit.textBack, "allowed");
    assert.deepEqual([out.lead.status, out.lead.body.textBack], [200, "sent"]);
    assert.equal(texts.length, 1);
    assert.deepEqual(texts[0], {
        To: CELL,
        Body: textBackMessage(BUSINESS),
        MessagingServiceSid: CLIENT_SERVICE,
        From: CLIENT_NUMBER,
    });

    const leads = await listLeads(ACCT, SLUG);
    assert.equal(leads.length, 1, "recorded like any lead");
    assert.equal(leads[0].fields?.textBack, "sent");
    assert.equal(leads[0].fields?.textBackRequest, undefined, "the proof (IP, browser) is not on the lead");

    const log = await getTextConsentLog(SLUG, CELL);
    assert.equal(log.length, 1, "the proof is kept");
    assert.equal(log[0].textHash, HASH);

    const customer = await findCustomerByPhone(ACCT, SLUG, CELL);
    assert.ok(customer, "on the Customers board, so the reply threads");
    assert.equal(customer.sourceRef, `lead:${leads[0].leadId}`);
    assert.equal((await listMessages(ACCT, SLUG, customer.customerId)).length, 1);
});

test("the first text carries no visitor-typed words", async () => {
    await submitText();
    assert.ok(!texts[0].Body.includes("Maria"));
});

/* ── no admission, no text ────────────────────────────────────────────────── */

test("no admission: the lead is refused and nothing is texted", async () => {
    await post(admitPOST, "/api/ingest/admit", {
        turnstileToken: solved(),
        ip: "203.0.113.9",
        phone: CELL,
        wantsTextBack: true,
        host: HOST,
        deployment: "production",
    });
    const l = await post(leadPOST, "/api/ingest/lead", { name: "Maria", phone: CELL, textBackRequest: proof() });
    assert.equal(l.status, 403);
    assert.equal(texts.length, 0);
});

test("a failed or replayed human check: refused, never texted", async () => {
    for (const turnstileToken of ["", "garbage"]) {
        const out = await submitText({ admit: { turnstileToken } });
        assert.equal(out.refused, "not-verified");
    }
    const t = solved();
    await submitText({ admit: { turnstileToken: t } });
    const replay = await submitText({ admit: { turnstileToken: t }, phone: "+14075550001" });
    assert.equal(replay.refused, "not-verified");
    assert.equal(texts.length, 1, "only the first, genuine one");
});

test('a self-declared "widget-error" or "off" keeps the lead and never texts', async () => {
    for (const humanCheck of ["widget-error", "off"]) {
        redis.reset();
        seedSite();
        const out = await submitText({ admit: { turnstileToken: "", humanCheck } });
        assert.equal(out.admit.textBack, "held");
        assert.deepEqual([out.lead.status, out.lead.body.textBack], [200, "held"]);
        assert.equal((await listLeads(ACCT, SLUG)).length, 1, "the lead is kept");
    }
    assert.equal(texts.length, 0);
});

test("a token solved on another host, or no host at all, never texts", async () => {
    const other = await submitText({ admit: { turnstileToken: solved("someone-else.vercel.app") } });
    assert.equal(other.refused, "not-verified");
    const noHost = await submitText({ admit: { host: null } });
    assert.equal(noHost.admit.textBack, "held", "siteverify skips the hostname rule without a host; text-back doesn't");
    assert.equal(texts.length, 0);
});

/* ── the client's campaign and sender ─────────────────────────────────────── */

for (const [label, over] of [
    ["campaign not verified", { a2pStatus: "campaign-pending" }],
    ["campaign failed", { a2pStatus: "failed" }],
    ["the Pro plan", { plan: "starter" }],
    ["the website plan", { plan: "website", receptionistMode: undefined, twilioNumber: null }],
    ["a site not live", { status: "provisioning" }],
]) {
    test(`${label}: lead recorded, no text`, async () => {
        seedSite(over);
        const out = await submitText();
        assert.deepEqual([out.lead.status, out.lead.body.textBack], [200, "held"]);
        assert.equal((await listLeads(ACCT, SLUG))[0].fields?.textBack, "held: not-ready");
        assert.equal(texts.length, 0);
    });
}

for (const [label, over] of [
    ["JDD's master Messaging Service", { messagingServiceSid: MASTER_SERVICE }],
    ["JDD's notification number", { twilioNumber: NOTIFICATION_NUMBER }],
    ["no Messaging Service recorded", { messagingServiceSid: null }],
]) {
    test(`never sends from ${label}`, async () => {
        seedSite(over);
        const out = await submitText();
        assert.equal(out.lead.body.textBack, "held");
        assert.equal(texts.length, 0);
    });
}

/* ── consent ──────────────────────────────────────────────────────────────── */

for (const [label, request] of [
    ["no proof (box not ticked)", undefined],
    ["a hash of other words", proof({ textHash: "0".repeat(64) })],
    ["words that don't match the version", proof({ text: TEXT.replace("automatically", "eventually") })],
    ["an unknown version", proof({ textVersion: "lead-text-consent-v9" })],
    ["a business name with a link in it", proof({ businessName: "Cheap stuff at evil.example" })],
]) {
    test(`${label}: no text`, async () => {
        const out = await submitText({ request: request ?? null });
        if (request === undefined) {
            assert.equal(out.lead.body.textBack, undefined, "no Text tab request, no text-back at all");
        } else {
            assert.equal(out.lead.body.textBack, "held");
        }
        assert.equal(texts.length, 0);
    });
}

test("a number that replied STOP to this business is never texted, ticked box or not", async () => {
    await recordReviewSend({ acctScope: ACCT, e164: CELL, sentBy: "owner", siteSlug: SLUG, messageSid: null });
    await markReviewOptOut(ACCT, CELL);
    const out = await submitText();
    assert.equal(out.lead.body.textBack, "held");
    assert.equal((await listLeads(ACCT, SLUG))[0].fields?.textBack, "held: opted-out");
    assert.equal(texts.length, 0);
});

/* ── limits ───────────────────────────────────────────────────────────────── */

test("20 submissions for one number from 20 visitors: one text", async () => {
    const out = await Promise.all(
        Array.from({ length: 20 }, (_, i) => submitText({ ip: `198.51.100.${i}` })),
    );
    assert.equal(clientTexts().length, 1);
    assert.equal(out.filter((o) => o.refused).length, 0, "nobody refused: their leads are kept");
});

test("a number called back today is not also texted (one AI contact per number per site)", async () => {
    assert.equal((await claimCallback(ACCT, SLUG, CELL)).ok, true);
    const out = await submitText();
    assert.equal(out.admit.textBack, "held");
    assert.equal(texts.length, 0);
});

test("and a number texted today is not also called", async () => {
    await submitText();
    assert.equal((await claimCallback(ACCT, SLUG, CELL)).ok, false);
});

test("a site's daily cap holds the text, not the lead", async () => {
    process.env.GATE_TEXTBACK_SITE_DAILY = "2";
    for (let i = 0; i < 4; i++) await submitText({ phone: `+1407555020${i}`, ip: `198.51.100.${i}` });
    assert.equal(clientTexts().length, 2);
    assert.equal((await listLeads(ACCT, SLUG)).length, 4);
});

test("a Call-tab submission is never texted", async () => {
    const a = await post(admitPOST, "/api/ingest/admit", {
        turnstileToken: solved(),
        ip: "203.0.113.9",
        phone: CELL,
        wantsCallback: true,
        host: HOST,
        deployment: "production",
    });
    assert.equal(a.body.textBack, "held");
    const l = await post(leadPOST, "/api/ingest/lead", { name: "Maria", phone: CELL, admissionId: a.body.admissionId });
    assert.equal(l.body.textBack, undefined);
    assert.equal(texts.length, 0);
});

test("sendSms itself refuses JDD's master service and notification number on the customer lane", async () => {
    const { sendSms } = await import("../app/lib/twilio.ts");
    const { issueTextConsentToken } = await import("../app/lib/customer-text-consent-token.ts");
    for (const [messagingServiceSid, from] of [
        [MASTER_SERVICE, CLIENT_NUMBER],
        [CLIENT_SERVICE, NOTIFICATION_NUMBER],
        ["not-a-service", CLIENT_NUMBER],
    ]) {
        await assert.rejects(
            sendSms({
                to: CELL,
                body: "hi",
                lane: "customer",
                messagingServiceSid,
                from,
                consent: issueTextConsentToken(CELL, "web-form-text"),
            }),
            /Customer-lane SMS refused/,
        );
    }
    assert.equal(texts.length, 0);
});
