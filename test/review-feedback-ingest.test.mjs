/**
 * The review-funnel feedback ingest, through the real route and store (`PLAN review-funnel`).
 *
 * The client site's `/review` page sends happy customers to Google and routes 1–3★ customers to a
 * private feedback form that posts here. What this pins:
 *
 *  - the account and slug come from the bearer token, never the body — a site cannot post into
 *    another client's portal by naming its slug or spoofing `host`;
 *  - only a 1–3★ integer rating is accepted (4–5★ never reaches this form by design);
 *  - the honeypot takes a bot silently;
 *  - a down store reads as 503 (ours), not 401 (the caller's), so the site retries.
 *
 * The routes and the store are real; only the network is a double — the same in-memory Upstash
 * the lead tests race on.
 */

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { fakeUpstash } from "./fake-upstash.mjs";

register("./server-only-hook.mjs", import.meta.url);
register("./next-server-hook.mjs", import.meta.url);

const KV_URL = "https://kv.test.invalid";
const OWNER_EMAIL = "arthur@arthursplumbing.com";
Object.assign(process.env, {
    KV_REST_API_URL: KV_URL,
    KV_REST_API_TOKEN: "test-token",
    UPSTASH_REDIS_REST_URL: KV_URL,
    UPSTASH_REDIS_REST_TOKEN: "test-token",
});

const { POST: feedbackPOST } = await import("../app/api/ingest/review-feedback/route.ts");
const { listFeedback, getFeedback, markFeedbackRead } = await import("../app/lib/review-feedback.ts");
const { accountScope } = await import("../app/lib/portal-kv.ts");

const ACCT = accountScope(OWNER_EMAIL);
const SLUG = "arthurs-plumbing";
const TOKEN = "t".repeat(64);
const OTHER_TOKEN = "o".repeat(64);

const redis = fakeUpstash({
    url: KV_URL,
    resolve: (key) => {
        if (key === `portal:lead:token:v1:${TOKEN}`) return { acctScope: ACCT, slug: SLUG };
        if (key === `portal:lead:token:v1:${OTHER_TOKEN}`) return { acctScope: "acct_other", slug: "other-site" };
        return undefined;
    },
});

const realFetch = globalThis.fetch;

beforeEach(() => {
    redis.reset();
    globalThis.fetch = async (input, init = {}) => {
        if (redis.owns(input)) return await redis.handle(input, init);
        throw new Error(`unexpected fetch: ${input}`);
    };
});

afterEach(() => {
    globalThis.fetch = realFetch;
});

const post = (body, token = TOKEN) =>
    feedbackPOST(
        new Request("https://www.juneaudigitaldesigns.com/api/ingest/review-feedback", {
            method: "POST",
            headers: token
                ? { authorization: `Bearer ${token}`, "content-type": "application/json" }
                : { "content-type": "application/json" },
            body: JSON.stringify(body),
        }),
    );

/* ── the happy (well, unhappy) path ─────────────────────────────────────────── */

test("a valid submission is stored and returns its id", async () => {
    const res = await post({ stars: 2, message: "The job ran late and no one called.", name: "Maria Lopez", contact: "maria@example.com", host: "arthursplumbing.com" });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.ok(body.feedbackId, "an id comes back");

    const all = await listFeedback(ACCT, SLUG);
    assert.equal(all.length, 1);
    assert.equal(all[0].stars, 2);
    assert.equal(all[0].message, "The job ran late and no one called.");
    assert.equal(all[0].name, "Maria Lopez");
    assert.equal(all[0].contact, "maria@example.com");
    assert.equal(all[0].readAt, null, "a fresh record is unread");
});

test("every star rating 1 through 3 is accepted", async () => {
    for (const stars of [1, 2, 3]) assert.equal((await post({ stars, message: "x" })).status, 200);
    assert.equal((await listFeedback(ACCT, SLUG)).length, 3);
});

test("a rating off the funnel's 1–3 range is rejected", async () => {
    for (const stars of [0, 4, 5, -1, 2.5, "3"]) {
        assert.equal((await post({ stars, message: "x" })).status, 400, `stars=${stars}`);
    }
    assert.equal((await listFeedback(ACCT, SLUG)).length, 0, "nothing invalid was stored");
});

test("a low rating with no message is still captured", async () => {
    const res = await post({ stars: 1 });
    assert.equal(res.status, 200);
    const all = await listFeedback(ACCT, SLUG);
    assert.equal(all.length, 1);
    assert.equal(all[0].message, "");
});

test("name and contact are optional", async () => {
    await post({ stars: 2, message: "No frills." });
    const all = await listFeedback(ACCT, SLUG);
    assert.equal(all[0].name, undefined);
    assert.equal(all[0].contact, undefined);
});

/* ── auth: the token is the only authority ──────────────────────────────────── */

test("a missing or unknown token is rejected and writes nothing", async () => {
    assert.equal((await post({ stars: 2, message: "x" }, null)).status, 401);
    assert.equal((await post({ stars: 2, message: "x" }, "z".repeat(64))).status, 401);
    assert.equal((await listFeedback(ACCT, SLUG)).length, 0);
});

test("the slug comes from the token, not the body: a spoofed slug/host can't cross tenants", async () => {
    await post({ stars: 2, message: "x", slug: "other-site", acctScope: "acct_other", host: "other-site.com" });
    assert.equal((await listFeedback(ACCT, SLUG)).length, 1, "stored under the token's own site");
    assert.equal((await listFeedback("acct_other", "other-site")).length, 0, "not the named one");
});

test("one site's feedback never lands in another's list", async () => {
    await post({ stars: 2, message: "mine" });
    await post({ stars: 3, message: "theirs" }, OTHER_TOKEN);
    assert.equal((await listFeedback(ACCT, SLUG)).length, 1);
    assert.equal((await listFeedback("acct_other", "other-site")).length, 1);
});

/* ── the honeypot ───────────────────────────────────────────────────────────── */

test("a filled honeypot gets a 200 and writes nothing", async () => {
    const res = await post({ stars: 1, message: "spam", jdd_hp: "i am a bot" });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).feedbackId, null);
    assert.equal((await listFeedback(ACCT, SLUG)).length, 0);
});

/* ── body size cap ──────────────────────────────────────────────────────────── */

// A chunked body carries no content-length, so the header pre-check can't catch it; the route
// meters the stream itself and must stop reading once it passes the cap.
const chunkedPost = (text, token = TOKEN) =>
    feedbackPOST(
        new Request("https://www.juneaudigitaldesigns.com/api/ingest/review-feedback", {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: new ReadableStream({
                start(controller) {
                    controller.enqueue(new TextEncoder().encode(text));
                    controller.close();
                },
            }),
            duplex: "half",
        }),
    );

test("an oversize body with no content-length is capped and refused with 413", async () => {
    const huge = JSON.stringify({ stars: 2, message: "x".repeat(20 * 1024) });
    assert.equal((await chunkedPost(huge)).status, 413);
    assert.equal((await listFeedback(ACCT, SLUG)).length, 0, "nothing oversized was stored");
});

test("a valid body with no content-length is still read and stored", async () => {
    const res = await chunkedPost(JSON.stringify({ stars: 3, message: "streamed fine" }));
    assert.equal(res.status, 200);
    const all = await listFeedback(ACCT, SLUG);
    assert.equal(all.length, 1);
    assert.equal(all[0].message, "streamed fine");
});

/* ── the store being down ───────────────────────────────────────────────────── */

test("a down store reads as 503 (ours), not 401 (the caller's)", async () => {
    globalThis.fetch = async (input) => {
        if (redis.owns(input)) return new Response("down", { status: 503 });
        throw new Error("unexpected");
    };
    assert.equal((await post({ stars: 2, message: "x" })).status, 503);
});

/* ── read state ─────────────────────────────────────────────────────────────── */

test("marking read is idempotent and keeps the first-seen time", async () => {
    const { feedbackId } = await (await post({ stars: 2, message: "x" })).json();
    const first = await markFeedbackRead(ACCT, SLUG, feedbackId);
    assert.ok(first.readAt);
    const second = await markFeedbackRead(ACCT, SLUG, feedbackId);
    assert.equal(second.readAt, first.readAt, "the timestamp does not move");
    assert.equal(await markFeedbackRead(ACCT, SLUG, "no-such-id"), null);
});

test("the list comes back newest first", async () => {
    await post({ stars: 1, message: "first" });
    redis.advance(1000);
    await post({ stars: 2, message: "second" });
    const all = await listFeedback(ACCT, SLUG);
    assert.deepEqual(all.map((f) => f.message), ["second", "first"]);
});
