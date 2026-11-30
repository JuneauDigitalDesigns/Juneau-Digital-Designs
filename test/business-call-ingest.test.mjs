/**
 * JDD's own AI receptionist → a lead (`/api/lead/business-call`, `business-call-ingest.ts`).
 *
 * Two layers, tested apart. The MAPPING (`businessCallToLead`) is pure, so a recorded-shape
 * `call_analyzed` payload is fed straight through it and the resulting QueuedLead is checked
 * field by field — no KV, no signature. The ROUTE is tested whole against an in-memory Upstash
 * (real SET NX, so the dedupe is exercised for real) and Retell's own signer, which is the only
 * way the signature gate passes: a valid signature from the wrong agent, or the wrong event, is a
 * 200 that writes nothing; a replay of the same call never doubles the lead.
 */

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { fakeUpstash } from "./fake-upstash.mjs";

register("./server-only-hook.mjs", import.meta.url);
register("./next-server-hook.mjs", import.meta.url);

const KV_URL = "https://kv.test.invalid";
const API_KEY = "retell-test-key";
const BUSINESS_AGENT_ID = "agent_b374dc48746ac792070459e99b";
const OTHER_AGENT_ID = "agent_some_client_agent";

Object.assign(process.env, {
    KV_REST_API_URL: KV_URL,
    KV_REST_API_TOKEN: "test-token",
    UPSTASH_REDIS_REST_URL: KV_URL,
    UPSTASH_REDIS_REST_TOKEN: "test-token",
    RETELL_API_KEY: API_KEY,
    RETELL_AGENT_ID: BUSINESS_AGENT_ID,
});

const { businessCallToLead, mapPlanInterest, NAMELESS_LEAD_BUSINESS } = await import(
    "../app/lib/business-call-ingest.ts"
);
const { POST } = await import("../app/api/lead/business-call/route.ts");
const { sign } = await import("retell-sdk");

/* ── the mapping ────────────────────────────────────────────────────────────── */

/** A full, well-behaved call the way Retell analyses it; `over` patches the analysis fields. */
const recordedCall = (over = {}) => ({
    call_id: "call_abc123",
    agent_id: BUSINESS_AGENT_ID,
    from_number: "+14075551212",
    call_analysis: {
        custom_analysis_data: {
            caller_name: "Dana Reyes",
            business_name: "Reyes HVAC",
            callback_number: "4075559090",
            caller_email: "dana@reyeshvac.com",
            plan_interest: "both",
            qualified: "yes",
            qualifying_notes:
                "No website yet. Misses calls during jobs. Keeps customers in a notebook.",
            sms_consent: "granted",
            ...over,
        },
    },
});

test("a recorded call_analyzed payload maps to the expected lead", () => {
    const lead = businessCallToLead(recordedCall(), 1_700_000_000_000);
    assert.equal(lead.name, "Dana Reyes");
    assert.equal(lead.businessName, "Reyes HVAC");
    assert.equal(lead.phone, "4075559090", "callback_number is preferred over from_number");
    assert.equal(lead.email, "dana@reyeshvac.com");
    assert.equal(lead.planInterest, "starter", "'both' starts at Starter");
    assert.equal(lead.source, "call");
    assert.equal(lead.stage, "new");
    assert.equal(lead.callId, "call_abc123");
    assert.equal(lead.receivedAt, 1_700_000_000_000);
    assert.deepEqual(lead.activity, [
        { at: 1_700_000_000_000, kind: "created", text: "Caught by AI receptionist" },
    ]);
    assert.ok(typeof lead.id === "string" && lead.id.length > 0);

    // Notes are rich HTML the console's editor can store (it starts with a block tag), carrying the
    // qualifying answers plus the plan/qualified/consent lines.
    assert.match(lead.notes, /^<p>/, "notes start with a block tag so the console reads them as HTML");
    assert.match(lead.notes, /No website yet\./);
    assert.match(lead.notes, /<strong>Plan interest:<\/strong> Website \+ AI receptionist/);
    assert.match(lead.notes, /<strong>Qualified:<\/strong> Yes/);
    assert.match(lead.notes, /<strong>Can text:<\/strong> Yes/);
});

test("phone falls back to from_number when no callback number was spoken", () => {
    const lead = businessCallToLead(recordedCall({ callback_number: "" }));
    assert.equal(lead.phone, "+14075551212");
});

test("a nameless caller still lands, with the placeholder business name and no name", () => {
    const lead = businessCallToLead(recordedCall({ caller_name: "", business_name: "" }));
    assert.equal(lead.name, "");
    assert.equal(lead.businessName, NAMELESS_LEAD_BUSINESS);
    assert.equal(lead.businessName, "New lead");
});

test("plan_interest maps each choice onto a schedule plan (or null)", () => {
    assert.equal(mapPlanInterest("website"), "website");
    assert.equal(mapPlanInterest("receptionist"), "starter");
    assert.equal(mapPlanInterest("both"), "starter");
    assert.equal(mapPlanInterest("unsure"), null);
    assert.equal(mapPlanInterest(""), null);
    assert.equal(mapPlanInterest(undefined), null);
    assert.equal(mapPlanInterest("something else"), null);
});

test("caller text in the notes is HTML-escaped, never injected as markup", () => {
    const lead = businessCallToLead(
        recordedCall({ qualifying_notes: "Said <script>alert(1)</script> & more" }),
    );
    assert.match(lead.notes, /&lt;script&gt;alert\(1\)&lt;\/script&gt; &amp; more/);
    assert.doesNotMatch(lead.notes, /<script>/);
});

test("a call with no usable id can't be keyed, so it maps to null", () => {
    assert.equal(businessCallToLead({ call_id: "" }), null);
    assert.equal(businessCallToLead({}), null);
});

/* ── the route ──────────────────────────────────────────────────────────────── */

const redis = fakeUpstash({ url: KV_URL });
const { kv } = redis;
const realFetch = globalThis.fetch;

beforeEach(() => {
    redis.reset();
    globalThis.fetch = async (input, init = {}) => {
        if (!redis.owns(input)) throw new Error(`unexpected fetch: ${input}`);
        return redis.handle(input, init);
    };
});

afterEach(() => {
    globalThis.fetch = realFetch;
});

const leadItemKeys = () => [...kv.keys()].filter((k) => k.startsWith("jdd:lead:item:"));

/** POST a webhook body, signed the way Retell signs it (unless `badSig`). */
const send = async (body, { badSig = false, noSig = false } = {}) => {
    const raw = JSON.stringify(body);
    const headers = { "content-type": "application/json" };
    if (!noSig) headers["x-retell-signature"] = badSig ? "v=1,d=deadbeef" : await sign(raw, API_KEY);
    return POST(new Request(`${"https://www.juneaudigitaldesigns.com"}/api/lead/business-call`, { method: "POST", headers, body: raw }));
};

const analyzed = (call) => ({ event: "call_analyzed", call });

test("a signed call_analyzed from the business agent becomes one lead", async () => {
    const res = await send(analyzed(recordedCall()));
    assert.equal(res.status, 200);

    const items = leadItemKeys();
    assert.equal(items.length, 1, "exactly one lead was written");
    assert.ok(kv.get(`jdd:lead:by-call:call_abc123`), "the call is claimed in the reverse index");

    // The stored lead, as it travelled to KV (Upstash JSON-encodes the value).
    const setCmd = redis.commands.find((c) => c[0] === "set" && c[1] === items[0]);
    const stored = JSON.parse(setCmd[2]);
    assert.equal(stored.name, "Dana Reyes");
    assert.equal(stored.phone, "4075559090");
    assert.equal(stored.source, "call");
    assert.equal(stored.callId, "call_abc123");
});

test("a Retell retry of the same call never doubles the lead", async () => {
    assert.equal((await send(analyzed(recordedCall()))).status, 200);
    assert.equal((await send(analyzed(recordedCall()))).status, 200, "the retry is accepted");
    assert.equal(leadItemKeys().length, 1, "but no second lead is written");
});

test("a valid signature from another agent is ignored (200, nothing written)", async () => {
    const call = recordedCall();
    call.agent_id = OTHER_AGENT_ID;
    const res = await send(analyzed(call));
    assert.equal(res.status, 200);
    assert.equal(leadItemKeys().length, 0);
});

test("a non-analyzed event from our agent is ignored (200, nothing written)", async () => {
    const res = await send({ event: "call_ended", call: recordedCall() });
    assert.equal(res.status, 200);
    assert.equal(leadItemKeys().length, 0);
});

test("a bad or missing signature is refused (401, nothing written)", async () => {
    assert.equal((await send(analyzed(recordedCall()), { badSig: true })).status, 401);
    assert.equal((await send(analyzed(recordedCall()), { noSig: true })).status, 401);
    assert.equal(leadItemKeys().length, 0);
});
