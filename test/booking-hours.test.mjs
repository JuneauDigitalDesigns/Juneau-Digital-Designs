/**
 * Structured work hours and slot maths for the AI receptionist's booking (A1/A2).
 *
 * `openSlots`/`slotIsOpen` are the authoritative gate `/api/ingest/booking/*` enforces — the
 * calendar's own appointments stay advisory (`firstConflict`), but a slot the receptionist may
 * offer must respect both the weekday's windows and anything already on the calendar. The route
 * is exercised the same way `appointments/route.ts` is in `crm-calendar.test.mjs`: the real
 * handler, signed in as whoever `globalThis.__portalCrm` names, against an in-memory Upstash.
 */

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { fakeUpstash } from "./fake-upstash.mjs";

register("./server-only-hook.mjs", import.meta.url);
register("./portal-crm-hook.mjs", import.meta.url);

const KV_URL = "https://kv.test.invalid";
Object.assign(process.env, {
    KV_REST_API_URL: KV_URL,
    KV_REST_API_TOKEN: "test-token",
    UPSTASH_REDIS_REST_URL: KV_URL,
    UPSTASH_REDIS_REST_TOKEN: "test-token",
});

const redis = fakeUpstash({ url: KV_URL });
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => (redis.owns(input) ? redis.handle(input, init) : realFetch(input, init));

const GROWTH = { slug: "your-hvac", name: "Your HVAC Co.", plan: "growth", status: "live" };
const as = (email, site = GROWTH) => {
    globalThis.__portalCrm = { email, site };
};

const bh = await import("../app/lib/booking-hours.ts");
const { accountScope } = await import("../app/lib/portal-kv.ts");
const hoursRoute = await import("../app/api/portal/booking-hours/route.ts");

const OWNER = "owner@yourhvac.test";
const STRANGER = "someone@else.test";

/** Mon–Fri 9–12, 1–5; weekends closed. A split morning/afternoon window on purpose. */
function weekHours(over = {}) {
    const split = [{ start: 9 * 60, end: 12 * 60 }, { start: 13 * 60, end: 17 * 60 }];
    return {
        days: { 0: [], 1: split, 2: split, 3: split, 4: split, 5: split, 6: [] },
        defaultJobMinutes: 60,
        serviceMinutes: {},
        ...over,
    };
}

/* ── openSlots / slotIsOpen ───────────────────────────────────────────────── */

test("a closed weekday has no slots at all", () => {
    // 2026-11-15 is a Sunday.
    const slots = bh.openSlots(weekHours(), "2026-11-15", 60, []);
    assert.deepEqual(slots, []);
});

test("split windows each produce their own slots, with none in the lunch gap", () => {
    // 2026-11-12 is a Thursday.
    const slots = bh.openSlots(weekHours(), "2026-11-12", 60, []);
    assert.ok(slots.some((s) => s.start === 9 * 60));
    assert.ok(slots.some((s) => s.start === 11 * 60), "last slot that still fits before noon");
    assert.ok(!slots.some((s) => s.start === 12 * 60), "noon to 1 is outside both windows");
    assert.ok(slots.some((s) => s.start === 13 * 60));
    assert.ok(slots.some((s) => s.start === 16 * 60), "last hour-long slot before 5");
    assert.ok(!slots.some((s) => s.start === 16 * 60 + 15), "a 75-minute-early start would run past 5");
});

test("a slot already on the calendar is not offered again, and nothing after it", () => {
    const existing = [{ id: "a", day: "2026-11-12", startMinutes: 9 * 60, durationMinutes: 60, status: "scheduled", createdAt: "1" }];
    const slots = bh.openSlots(weekHours(), "2026-11-12", 60, existing);
    assert.ok(!slots.some((s) => s.start === 9 * 60), "taken");
    assert.ok(slots.some((s) => s.start === 10 * 60), "still open");
    assert.equal(bh.slotIsOpen(weekHours(), "2026-11-12", 9 * 60, 60, existing), false);
    assert.equal(bh.slotIsOpen(weekHours(), "2026-11-12", 10 * 60, 60, existing), true);
});

test("a cancelled appointment holds no time", () => {
    const existing = [{ id: "a", day: "2026-11-12", startMinutes: 9 * 60, durationMinutes: 60, status: "cancelled", createdAt: "1" }];
    assert.equal(bh.slotIsOpen(weekHours(), "2026-11-12", 9 * 60, 60, existing), true);
});

test("a job too long for what's left of a window is never offered", () => {
    // Only a 3-hour morning window; a 4-hour job never fits, however early it starts.
    const hours = weekHours({ days: { ...weekHours().days, 4: [{ start: 9 * 60, end: 12 * 60 }] } });
    const slots = bh.openSlots(hours, "2026-11-12", 240, []);
    assert.deepEqual(slots, []);
});

test("a past time today is dropped, but the same time tomorrow is not", () => {
    const hours = weekHours();
    // 10:30am has passed; 11:00 has not.
    const slots = bh.openSlots(hours, "2026-11-12", 60, [], 10 * 60 + 30);
    assert.ok(!slots.some((s) => s.start === 10 * 60));
    assert.ok(slots.some((s) => s.start === 11 * 60));
    const untouched = bh.openSlots(hours, "2026-11-12", 60, [], -1);
    assert.ok(untouched.some((s) => s.start === 9 * 60), "nowMinutes -1 keeps every slot");
});

test("jobMinutesFor falls back to the default, case-insensitively matching a service override", () => {
    const hours = weekHours({ serviceMinutes: { "furnace repair": 120 } });
    assert.equal(bh.jobMinutesFor(hours, "Furnace Repair"), 120);
    assert.equal(bh.jobMinutesFor(hours, "drain cleaning"), 60);
    assert.equal(bh.jobMinutesFor(hours, null), 60);
});

/* ── validation ───────────────────────────────────────────────────────────── */

test("parseBookingHours rejects what the editor must not be able to save", () => {
    assert.equal(bh.parseBookingHours(null).ok, false);
    assert.equal(bh.parseBookingHours({ days: {}, defaultJobMinutes: 60 }).ok, true, "missing weekdays default to closed");
    assert.equal(bh.parseBookingHours({ days: { 1: [{ start: 600, end: 500 }] }, defaultJobMinutes: 60 }).ok, false, "end before start");
    assert.equal(bh.parseBookingHours({ days: { 1: [{ start: 600, end: 700 }] }, defaultJobMinutes: 10 }).ok, false, "job length too short");
    assert.equal(bh.parseBookingHours({ days: { 1: [{ start: 600, end: 700 }] }, defaultJobMinutes: 60, serviceMinutes: { "Drain Cleaning": 90 } }).ok, true);
    const ok = bh.parseBookingHours({ days: { 1: [{ start: 600, end: 700 }] }, defaultJobMinutes: 60, serviceMinutes: { "Drain Cleaning": 90 } });
    assert.equal(ok.value.serviceMinutes["drain cleaning"], 90, "service names are lowercased");
});

/* ── the Clerk route ──────────────────────────────────────────────────────── */

const req = (method, body) =>
    new Request("https://portal.test/api?site=your-hvac", {
        method,
        headers: { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
const call = async (method, body) => {
    const res = await hoursRoute[method](req(method, body));
    return { status: res.status, json: await res.json() };
};

beforeEach(() => {
    redis.reset();
    as(OWNER);
});

test("a site with no hours yet reads null, and a saved PUT round-trips", async () => {
    assert.deepEqual((await call("GET")).json, { hours: null });

    const saved = await call("PUT", weekHours());
    assert.equal(saved.status, 200);
    assert.equal(saved.json.hours.updatedBy, OWNER);
    assert.equal(saved.json.hours.defaultJobMinutes, 60);

    const read = (await call("GET")).json.hours;
    assert.deepEqual(read.days[4], weekHours().days[4]);
});

test("a bad PUT body is refused with the real reason, and nothing is saved", async () => {
    const bad = await call("PUT", { days: { 1: [{ start: 700, end: 600 }] }, defaultJobMinutes: 60 });
    assert.equal(bad.status, 400);
    assert.deepEqual((await call("GET")).json, { hours: null });
});

test("Pro is refused, and another account sees nothing", async () => {
    as(OWNER, { ...GROWTH, plan: "starter" });
    assert.equal((await call("GET")).status, 403);
    as(STRANGER);
    assert.deepEqual((await call("GET")).json, { hours: null });
    await (async () => {
        as(OWNER);
        await call("PUT", weekHours());
    })();
    as(STRANGER);
    assert.deepEqual((await call("GET")).json, { hours: null }, "a stranger reads nothing of the owner's");
});
