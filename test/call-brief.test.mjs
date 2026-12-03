/**
 * The owner's end-of-call brief, sent from the agency instead of a Make Twilio module.
 *
 * **The bug this encodes.** Each client's Make clone decided at onboarding whether to text the
 * owner and to which number, and never re-read it. Owner opt-in moved to the portal, so on
 * 2026-11-03 a Growth owner who had opted in got nothing at the end of a completed callback: the
 * fixture's clone had no Twilio module at all. Consent must be read at SEND time, by the one
 * implementation every owner text uses.
 *
 * Everything here is the real implementation. The network is the only double, exactly as in
 * owner-lead-alert.test.mjs: one stub on `globalThis.fetch` serves an in-memory Upstash and a
 * recording Twilio.
 *
 * Run: `npm test`
 */

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { readFileSync } from "node:fs";

register("./server-only-hook.mjs", import.meta.url);

const KV_URL = "https://kv.test.invalid";
const MASTER_SERVICE = `MG${"m".repeat(32)}`;
const NOTIFICATION_NUMBER = "+16893292464";
const OWNER_EMAIL = "arthur@arthursplumbing.com";
const OWNER_PHONE = "+14075550123";
const CALL = "call_b3de924319b77a74deb3456cd1d";

Object.assign(process.env, {
    KV_REST_API_URL: KV_URL,
    KV_REST_API_TOKEN: "test-token",
    UPSTASH_REDIS_REST_URL: KV_URL,
    UPSTASH_REDIS_REST_TOKEN: "test-token",
    TWILIO_ACCOUNT_SID: `AC${"a".repeat(32)}`,
    TWILIO_AUTH_TOKEN: "test-auth",
    TWILIO_MESSAGING_SERVICE_SID: MASTER_SERVICE,
});

const { notifyOwnerOfCall, callBriefBody, callBriefName, bookingBriefBodyV2 } = await import("../app/lib/call-brief.ts");
const { notifyOwnerOfLead } = await import("../app/lib/lead-alert.ts");
const { accountScope } = await import("../app/lib/portal-kv.ts");

const ACCT = accountScope(OWNER_EMAIL);

/* ── network doubles ──────────────────────────────────────────────────────── */

const kv = new Map();
let twilioCalls = [];
let twilioFails = false;
const b64 = (s) => Buffer.from(s, "utf8").toString("base64");

function upstash(command) {
    const [op, ...args] = command;
    switch (op.toLowerCase()) {
        case "get": {
            const v = kv.get(args[0]);
            return v === undefined ? null : b64(v);
        }
        case "set": {
            // SET key value [NX] [EX n] — NX is what makes the brief once-per-call.
            const nx = args.slice(2).some((a) => String(a).toLowerCase() === "nx");
            if (nx && kv.has(args[0])) return null;
            kv.set(args[0], args[1]);
            return "OK";
        }
        case "del":
            return kv.delete(args[0]) ? 1 : 0;
        case "keys": {
            const re = new RegExp(`^${args[0].replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);
            return [...kv.keys()].filter((k) => re.test(k)).map(b64);
        }
        default:
            throw new Error(`fake upstash: unhandled ${op}`);
    }
}

const realFetch = globalThis.fetch;

beforeEach(() => {
    kv.clear();
    twilioCalls = [];
    twilioFails = false;
    process.env.TWILIO_NOTIFICATION_NUMBER = NOTIFICATION_NUMBER;
    globalThis.fetch = async (input, init = {}) => {
        const url = String(input);
        if (url.startsWith(KV_URL)) {
            const body = JSON.parse(init.body);
            return url.endsWith("/pipeline")
                ? Response.json(body.map((cmd) => ({ result: upstash(cmd) })))
                : Response.json({ result: upstash(body) });
        }
        if (url.startsWith("https://api.twilio.com/")) {
            twilioCalls.push(Object.fromEntries(new URLSearchParams(String(init.body))));
            return twilioFails
                ? new Response('{"code":30003}', { status: 500 })
                : Response.json({ sid: `SM${"s".repeat(32)}` });
        }
        throw new Error(`unexpected fetch: ${url}`);
    };
});

afterEach(() => {
    globalThis.fetch = realFetch;
});

function seedAccount(email = OWNER_EMAIL) {
    kv.set(`jdd:account:${email}`, JSON.stringify({ email }));
}

function seedConsent(status, email = OWNER_EMAIL, phone = OWNER_PHONE) {
    kv.set(`sms:consent:account:${email}`, phone);
    kv.set(
        `sms:consent:state:${phone}`,
        JSON.stringify({ phone, status, updatedAt: "2026-11-01T12:00:00.000Z", accountEmail: email }),
    );
}

const call = (over = {}) => ({
    acctScope: ACCT,
    slug: "arthurs-plumbing",
    callId: CALL,
    callerName: "Santa Juno",
    priority: "callback",
    callerNumber: "+12073181838",
    ...over,
});

/* ── consent is read at send time ─────────────────────────────────────────── */

test("an owner who opted in through the portal gets the brief, on the account lane, from the notification number", async () => {
    seedAccount();
    seedConsent("granted");

    const result = await notifyOwnerOfCall(call());

    assert.equal(result.sent, true);
    assert.equal(twilioCalls.length, 1);
    assert.deepEqual(
        {
            To: twilioCalls[0].To,
            From: twilioCalls[0].From,
            MessagingServiceSid: twilioCalls[0].MessagingServiceSid,
            Body: twilioCalls[0].Body,
        },
        {
            To: OWNER_PHONE,
            From: NOTIFICATION_NUMBER,
            MessagingServiceSid: MASTER_SERVICE,
            // v1, the approved campaign's format. No About: this account has no agent on record,
            // so no summary is read (owner-text-campaign.test.mjs covers the Retell path).
            Body: "Juneau Digital Designs call alert\nName: Santa Juno\nStatus: Callback\nPhone: (207) 318-1838\nReply STOP to opt out, HELP for help",
        },
    );
});

for (const status of ["revoked", "pending"]) {
    test(`an owner whose consent is ${status} gets nothing`, async () => {
        seedAccount();
        seedConsent(status);
        const result = await notifyOwnerOfCall(call());
        assert.deepEqual(result, { sent: false, reason: "no-consent" });
        assert.equal(twilioCalls.length, 0);
    });
}

test("an owner with no consent record at all gets nothing", async () => {
    seedAccount();
    const result = await notifyOwnerOfCall(call());
    assert.deepEqual(result, { sent: false, reason: "no-consent" });
    assert.equal(twilioCalls.length, 0);
});

/* ── once per call ────────────────────────────────────────────────────────── */

test("Make redelivering the same call texts the owner once", async () => {
    seedAccount();
    seedConsent("granted");

    const first = await notifyOwnerOfCall(call());
    const second = await notifyOwnerOfCall(call());

    assert.equal(first.sent, true);
    assert.deepEqual(second, { sent: false, reason: "duplicate" });
    assert.equal(twilioCalls.length, 1);
});

test("a different call for the same owner is its own brief", async () => {
    seedAccount();
    seedConsent("granted");
    await notifyOwnerOfCall(call());
    await notifyOwnerOfCall(call({ callId: "call_6444328c8c82adc4e719df1b2e2" }));
    assert.equal(twilioCalls.length, 2);
});

test("a Twilio failure never throws, and releases the claim so a redelivery can still send", async () => {
    seedAccount();
    seedConsent("granted");
    twilioFails = true;

    const failed = await notifyOwnerOfCall(call());
    assert.deepEqual(failed, { sent: false, reason: "failed" });

    twilioFails = false;
    const retried = await notifyOwnerOfCall(call());
    assert.equal(retried.sent, true);
    assert.equal(twilioCalls.length, 2);
});

/* ── nothing a stranger controls goes out under JDD's name ────────────────── */

test("a caller's name cannot carry a link or a number into the owner's text", () => {
    const body = callBriefBody({
        callerName: "Visit evil.example/x or call 407-555-0199",
        priority: "callback",
    });
    const nameLine = body.split("\n")[1];
    assert.doesNotMatch(nameLine, /evil\.example|\/|\d/);
    assert.match(nameLine, /^Name: Visit evil example x or call\b/);
});

test("the About line carries the summary only once it is cleaned, and is left out when nothing is left", () => {
    const base = { callerName: "Dana", priority: "callback", callerNumber: "+12073181838" };
    assert.doesNotMatch(callBriefBody({ ...base, summary: null }), /About:/);
    assert.doesNotMatch(callBriefBody({ ...base, summary: "call 407-555-0199 or see evil.example/x" }), /About: .*(\d{3}|evil)/);
    assert.match(callBriefBody({ ...base, summary: "Water heater leaking" }), /\nAbout: Water heater leaking\nReply STOP/);
});

test("blank or unexpected analysis values degrade to safe text, never to a stranger's string", () => {
    const body = callBriefBody({ callerName: "", priority: "", callerNumber: "", summary: "" });
    assert.equal(body, "Juneau Digital Designs call alert\nName: Not given\nStatus: Callback\nPhone: Not available\nReply STOP to opt out, HELP for help");
    assert.equal(callBriefName("4075550199"), "Not given");
    assert.match(callBriefBody({ callerName: "Dana", priority: "emergency" }), /Status: Urgent/);
    assert.match(callBriefBody({ callerName: "Dana", priority: "URGENT click here" }), /Status: Callback/);
});

/* The approved campaign's registered format (Xander, 2026-11-10). */
test("the brief opens with the registered header and carries no link", () => {
    const body = callBriefBody({ callerName: "Santa Juno", priority: "emergency", callerNumber: "+12073181838", summary: "Burst pipe in the kitchen" });
    assert.equal(
        body,
        "Juneau Digital Designs call alert\nName: Santa Juno\nStatus: Urgent\nPhone: (207) 318-1838\nAbout: Burst pipe in the kitchen\nReply STOP to opt out, HELP for help",
    );
    assert.doesNotMatch(body, /http|www\./);
});

test("the brief is plain GSM-7, so a normal one without a summary is a single segment", () => {
    const body = callBriefBody({ callerName: "Santa Juno", priority: "emergency", callerNumber: "+12073181838" });
    assert.match(body, /^[\x20-\x7E\n]+$/);
    assert.ok(body.length <= 160, `${body.length} chars`);
});

/* ── one consent implementation, two alerts ───────────────────────────────── */

test("the lead alert sends through the same shared path (under v2, the only campaign that describes it)", async () => {
    process.env.OWNER_TEXT_CAMPAIGN = "v2";
    try {
        seedAccount();
        seedConsent("granted");
        const result = await notifyOwnerOfLead({ acctScope: ACCT, slug: "arthurs-plumbing", name: "Maria Lopez" });
        assert.equal(result.sent, true);
        assert.equal(twilioCalls[0].Body, "New lead in your portal\nFrom: Maria Lopez\nJuneau Digital Designs: Reply STOP to opt out, HELP for help");
    } finally {
        delete process.env.OWNER_TEXT_CAMPAIGN;
    }
});

/* ── A4: the AI receptionist booked a job on this call ────────────────────── */

test("a booked call gets \"New job booked in your portal\" instead of today's lead brief, under v2", async () => {
    process.env.OWNER_TEXT_CAMPAIGN = "v2";
    try {
        seedAccount();
        seedConsent("granted");
        kv.set(
            `portal:crm:v2:booked:${ACCT}:arthurs-plumbing:${CALL}`,
            JSON.stringify({ customerId: "abc123", customerName: "Dana Reyes" }),
        );
        const result = await notifyOwnerOfCall(call());
        assert.equal(result.sent, true);
        assert.equal(
            twilioCalls[0].Body,
            "New job booked in your portal\nFor: Dana Reyes\nJuneau Digital Designs: Reply STOP to opt out, HELP for help",
        );
    } finally {
        delete process.env.OWNER_TEXT_CAMPAIGN;
    }
});

test("a call with no booked marker still gets today's v2 lead brief, not the booking wording", async () => {
    process.env.OWNER_TEXT_CAMPAIGN = "v2";
    try {
        seedAccount();
        seedConsent("granted");
        const result = await notifyOwnerOfCall(call());
        assert.equal(result.sent, true);
        assert.doesNotMatch(twilioCalls[0].Body, /New job booked/);
        assert.match(twilioCalls[0].Body, /^New call lead in your portal/);
    } finally {
        delete process.env.OWNER_TEXT_CAMPAIGN;
    }
});

test("a booking call under v1 falls through to the registered v1 brief, not the booking wording", async () => {
    seedAccount();
    seedConsent("granted");
    kv.set(
        `portal:crm:v2:booked:${ACCT}:arthurs-plumbing:${CALL}`,
        JSON.stringify({ customerId: "abc123", customerName: "Dana Reyes" }),
    );
    const result = await notifyOwnerOfCall(call());
    assert.equal(result.sent, true);
    assert.doesNotMatch(twilioCalls[0].Body, /New job booked/);
    assert.match(twilioCalls[0].Body, /^Juneau Digital Designs call alert/);
});

test("a caller's spoken name cannot carry a link or a number into the booking brief either", () => {
    const body = bookingBriefBodyV2("Visit evil.example/x or call 407-555-0199", null);
    assert.match(body, /^New job booked in your portal\nFor: Visit evil example x or call\b/);
    assert.doesNotMatch(body, /evil\.example|\d{3}/);
});

test("call-brief.ts sends only through textAccountOwner — no second consent check", () => {
    const src = readFileSync(new URL("../app/lib/call-brief.ts", import.meta.url), "utf8");
    assert.match(src, /textAccountOwner\(/);
    assert.doesNotMatch(src, /sendSms|getConsentStateForAccount|isDeliverable/);
});

/* ── the route ────────────────────────────────────────────────────────────── */

test("the route sends after the response, and has no 5xx except the KV outage", () => {
    const src = readFileSync(new URL("../app/api/ingest/call/route.ts", import.meta.url), "utf8");
    assert.match(src, /after\(\(\) => notifyOwnerOfCall\(/, "the text must not be on the response path");
    const fives = [...src.matchAll(/status:\s*(5\d\d)/g)].map((m) => m[1]);
    assert.deepEqual(fives, ["503"], "a Twilio problem must never become a 5xx Make retries");
    assert.match(src, /resolveIngestToken\(token\)/);
});
