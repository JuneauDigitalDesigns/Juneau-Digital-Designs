/**
 * The two Retell custom functions behind the AI receptionist's booking (A3):
 * `check_availability` (`/api/ingest/booking/availability`) and `book_job`
 * (`/api/ingest/booking/create`).
 *
 * The real routes and stores, against an in-memory Upstash on `fetch`. Only the session lookup
 * (there is none here — these are token-authed like `/api/ingest/call`) needs no stub at all; the
 * account/site resolution (`findAccountEmailByScope` → `getAccount`) runs for real too.
 */

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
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
});

const { POST: availabilityPOST } = await import("../app/api/ingest/booking/availability/route.ts");
const { POST: createPOST } = await import("../app/api/ingest/booking/create/route.ts");
const { registerIngestToken, newIngestToken } = await import("../app/lib/portal-leads.ts");
const { saveAccount } = await import("../app/lib/account-store.ts");
const { accountScope } = await import("../app/lib/portal-kv.ts");
const { setBookingHours } = await import("../app/lib/portal-booking-hours.ts");
const { listAppointments } = await import("../app/lib/portal-calendar.ts");
const { listCustomers } = await import("../app/lib/portal-crm.ts");
const { listSiteJobs } = await import("../app/lib/portal-jobs.ts");

const redis = fakeUpstash({ url: KV_URL });
const realFetch = globalThis.fetch;
beforeEach(() => {
    redis.reset();
    globalThis.fetch = (input, init) => (redis.owns(input) ? redis.handle(input, init) : realFetch(input, init));
});
afterEach(() => {
    globalThis.fetch = realFetch;
});

/* ── fixtures ─────────────────────────────────────────────────────────────── */

const OWNER_EMAIL = "arthur@arthursplumbing.com";
const SLUG = "arthurs-plumbing";
const ACCT = accountScope(OWNER_EMAIL);
const CALL_A = "call_b3de924319b77a74deb3456cd1d";
const CALL_B = "call_6444328c8c82adc4e719df1b2e2";

/** Mon–Fri 9–5, one-hour jobs. */
const WEEK_HOURS = {
    days: { 0: [], 1: [{ start: 540, end: 1020 }], 2: [{ start: 540, end: 1020 }], 3: [{ start: 540, end: 1020 }], 4: [{ start: 540, end: 1020 }], 5: [{ start: 540, end: 1020 }], 6: [] },
    defaultJobMinutes: 60,
    serviceMinutes: {},
};

async function seed({ plan = "growth", hours = WEEK_HOURS } = {}) {
    await saveAccount({ email: OWNER_EMAIL, sites: [{ slug: SLUG, plan, status: "live", addedAt: 0 }], createdAt: 0, updatedAt: 0 });
    const token = newIngestToken();
    await registerIngestToken(token, { acctScope: ACCT, slug: SLUG });
    if (hours) await setBookingHours(ACCT, SLUG, hours, "onboarding");
    return token;
}

const send = (route, token, body) =>
    route(
        new Request("https://www.juneaudigitaldesigns.com/api/ingest/booking", {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: JSON.stringify(body),
        }),
    );

/* ── availability ─────────────────────────────────────────────────────────── */

test("a booking-tier site returns its real open slots for the day", async () => {
    const token = await seed();
    // 2026-11-12 is a Thursday, inside the Mon-Fri window.
    const res = await send(availabilityPOST, token, { args: { day: "2026-11-12", service: "Drain cleaning" } });
    const json = await res.json();
    assert.equal(json.day, "2026-11-12");
    assert.equal(json.jobMinutes, 60);
    assert.ok(json.slots.includes("9:00a"));
    assert.ok(json.starts.includes(540));
});

test("a closed weekday returns no slots, never an error", async () => {
    const token = await seed();
    const res = await send(availabilityPOST, token, { args: { day: "2026-11-15" } }); // Sunday
    const json = await res.json();
    assert.deepEqual(json.slots, []);
    assert.equal(res.status, 200);
});

test("Pro (no calendar feature) gets an empty, friendly answer, never a 403", async () => {
    const token = await seed({ plan: "starter" });
    const res = await send(availabilityPOST, token, { args: { day: "2026-11-12" } });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.deepEqual(json.slots, []);
    assert.match(json.message, /isn't available/);
});

test("an unknown token is unauthorized", async () => {
    const res = await send(availabilityPOST, "not-a-real-token-at-all-not-a-real-token", { args: { day: "2026-11-12" } });
    assert.equal(res.status, 401);
});

test("a malformed day is never an error, just no slots", async () => {
    const token = await seed();
    const res = await send(availabilityPOST, token, { args: { day: "next thursday" } });
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).slots, []);
});

/* ── booking creates a customer + job + appointment, never a lead ──────────── */

const bookArgs = (over = {}) => ({
    args: { name: "Dana Reyes", phone: "4075559090", service: "Furnace repair", day: "2026-11-12", startMinutes: 540, ...over },
    call: { call_id: CALL_A },
});

test("booking a slot creates a customer, a booked job and a scheduled appointment — never a lead", async () => {
    const token = await seed();
    const res = await send(createPOST, token, bookArgs());
    const json = await res.json();
    assert.equal(json.ok, true);
    assert.equal(json.confirmedLabel, "9:00a to 10:00a");
    assert.equal(json.day, "2026-11-12");

    const customers = await listCustomers(ACCT, SLUG);
    assert.equal(customers.length, 1);
    assert.equal(customers[0].stage, "scheduled");
    assert.equal(customers[0].source, "call");
    assert.equal(customers[0].phone, "+14075559090");

    const jobs = await listSiteJobs(ACCT, SLUG);
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].status, "booked");
    assert.equal(jobs[0].service, "Furnace repair");

    const appts = await listAppointments(ACCT, SLUG);
    assert.equal(appts.length, 1);
    assert.equal(appts[0].status, "scheduled");
    assert.equal(appts[0].kind, "visit");
    assert.equal(appts[0].startMinutes, 540);
    assert.equal(appts[0].customerId, customers[0].customerId);
    assert.equal(appts[0].jobId, jobs[0].jobId);
});

test("a retry of the same call_id does not double-book", async () => {
    const token = await seed();
    const first = await send(createPOST, token, bookArgs());
    assert.equal((await first.json()).ok, true);

    const second = await send(createPOST, token, bookArgs());
    const json = await second.json();
    assert.equal(json.ok, true);
    assert.equal(json.alreadyBooked, true);

    assert.equal((await listCustomers(ACCT, SLUG)).length, 1);
    assert.equal((await listSiteJobs(ACCT, SLUG)).length, 1);
    assert.equal((await listAppointments(ACCT, SLUG)).length, 1);
});

test("a different call for the same already-booked slot is refused, not double-booked", async () => {
    const token = await seed();
    await send(createPOST, token, bookArgs());
    // Same startMinutes, a genuinely different call — the create route re-validates against the
    // calendar, not just the idempotency marker, so this must be refused rather than booked twice.
    const retried = await send(createPOST, token, { args: bookArgs().args, call: { call_id: CALL_B } });
    const json = await retried.json();
    assert.equal(json.ok, false);
    assert.equal(json.reason, "slot-taken");
    assert.equal((await listAppointments(ACCT, SLUG)).length, 1, "the second attempt never booked");
});

test("booking two different customers back to back books two separate jobs", async () => {
    const token = await seed();
    await send(createPOST, token, bookArgs());
    await send(createPOST, token, {
        args: { name: "Carol Ostrander", phone: "4075551234", service: "AC repair", day: "2026-11-12", startMinutes: 600 },
        call: { call_id: CALL_B },
    });
    assert.equal((await listCustomers(ACCT, SLUG)).length, 2);
    assert.equal((await listAppointments(ACCT, SLUG)).length, 2);
});

test("a missing or invalid field is refused before anything is created", async () => {
    const token = await seed();
    const res = await send(createPOST, token, { args: { name: "Dana", service: "Repair", day: "2026-11-12" }, call: { call_id: CALL_A } });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).ok, false);
    assert.equal((await listCustomers(ACCT, SLUG)).length, 0);
});

test("web-only (no calendar feature) refuses the booking without creating anything", async () => {
    const token = await seed({ plan: "website", hours: null });
    const res = await send(createPOST, token, bookArgs());
    const json = await res.json();
    assert.equal(json.ok, false);
    assert.equal(json.reason, "not-available");
    assert.equal((await listCustomers(ACCT, SLUG)).length, 0);
});

test("no hours set up yet refuses cleanly and releases the claim for a later retry", async () => {
    const token = await seed({ hours: null });
    const res = await send(createPOST, token, bookArgs());
    assert.equal((await res.json()).reason, "not-available");

    await setBookingHours(ACCT, SLUG, WEEK_HOURS, "onboarding");
    const retried = await send(createPOST, token, bookArgs());
    assert.equal((await retried.json()).ok, true, "the claim was released, so the same call_id can book once hours exist");
});
