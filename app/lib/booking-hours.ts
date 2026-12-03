import { type Appointment, firstConflict, formatTime, parseDay, TIME_STEP } from "./crm-calendar";

/**
 * A site's bookable work hours: the shape, the vocabulary and the slot maths. Client-safe (no
 * Redis, no `server-only`), so the Calendar tab's editor and the API share one source — the same
 * split as `crm-calendar.ts` / `portal-calendar.ts`. The I/O is `portal-booking-hours.ts`.
 *
 * This is the only thing that says when the AI receptionist may book, and the gate the booking
 * endpoints enforce (the calendar's own appointments stay advisory). State, not cache, on the I/O
 * side: written on edit, 400-day backstop like the rest of CRM v2. Seeded at onboarding.
 */
export type Weekday = 0 | 1 | 2 | 3 | 4 | 5 | 6; // 0 = Sunday
export interface OpenWindow { start: number; end: number } // minutes from midnight, start < end
export interface BookingHours {
    days: Record<Weekday, OpenWindow[]>;     // [] = closed that weekday
    defaultJobMinutes: number;               // appointment length when a service has no override
    serviceMinutes: Record<string, number>;  // lowercased service name -> minutes; optional
    updatedAt: string;
    updatedBy: string;
}

/** The weekday (0=Sun) of a 'YYYY-MM-DD', wall-clock. */
export function weekdayOf(day: string): Weekday {
    const { y, m, d } = parseDay(day);
    return new Date(y, m, d).getDay() as Weekday;
}

/** Minutes for a given service, falling back to the default. Case-insensitive match. */
export function jobMinutesFor(hours: BookingHours, service: string | null | undefined): number {
    const key = (service ?? "").trim().toLowerCase();
    return (key && hours.serviceMinutes[key]) || hours.defaultJobMinutes;
}

/**
 * The free start times (minutes from midnight) on `day` for a job of `jobMinutes`, respecting the
 * weekday's windows and the existing non-cancelled appointments. `nowMinutes` drops past times when
 * `day` is today (pass -1 to keep all). Returns {start,label} on a TIME_STEP grid.
 */
export function openSlots(
    hours: BookingHours,
    day: string,
    jobMinutes: number,
    existing: Appointment[],
    nowMinutes = -1,
): { start: number; label: string }[] {
    const windows = hours.days[weekdayOf(day)] ?? [];
    const out: { start: number; label: string }[] = [];
    for (const w of windows) {
        for (let start = w.start; start + jobMinutes <= w.end; start += TIME_STEP) {
            if (nowMinutes >= 0 && start <= nowMinutes) continue;
            const candidate = { day, startMinutes: start, durationMinutes: jobMinutes };
            if (firstConflict(candidate as Appointment, existing)) continue;
            out.push({ start, label: formatTime(start) });
        }
    }
    return out;
}

/** Whether a specific start is bookable (used by the create endpoint to re-validate). */
export function slotIsOpen(
    hours: BookingHours,
    day: string,
    start: number,
    jobMinutes: number,
    existing: Appointment[],
): boolean {
    return openSlots(hours, day, jobMinutes, existing).some((s) => s.start === start);
}

/* ── validation (client-safe) ─────────────────────────────────────────────── */

const MAX_WINDOWS_PER_DAY = 6;
const MIN_JOB_MINUTES = 15;
const MAX_JOB_MINUTES = 480;
const WEEKDAYS: Weekday[] = [0, 1, 2, 3, 4, 5, 6];

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

function isWindow(v: unknown): v is OpenWindow {
    if (!v || typeof v !== "object") return false;
    const w = v as Record<string, unknown>;
    return (
        typeof w.start === "number" &&
        typeof w.end === "number" &&
        Number.isInteger(w.start) &&
        Number.isInteger(w.end) &&
        w.start >= 0 &&
        w.end <= 1440 &&
        w.start < w.end
    );
}

function isJobMinutes(v: unknown): v is number {
    return typeof v === "number" && Number.isInteger(v) && v >= MIN_JOB_MINUTES && v <= MAX_JOB_MINUTES;
}

/** Validates a PUT body into the shape `setBookingHours` can store. */
export function parseBookingHours(b: unknown): Parsed<Omit<BookingHours, "updatedAt" | "updatedBy">> {
    if (!b || typeof b !== "object") return { ok: false, error: "Invalid body" };
    const body = b as Record<string, unknown>;

    const rawDays = body.days;
    if (!rawDays || typeof rawDays !== "object") return { ok: false, error: "Missing days" };
    const days = {} as Record<Weekday, OpenWindow[]>;
    for (const wd of WEEKDAYS) {
        const windows = (rawDays as Record<string, unknown>)[String(wd)] ?? [];
        if (!Array.isArray(windows)) return { ok: false, error: `Bad windows for day ${wd}` };
        if (windows.length > MAX_WINDOWS_PER_DAY) return { ok: false, error: `Too many windows for day ${wd}` };
        if (!windows.every(isWindow)) return { ok: false, error: `Bad window on day ${wd}` };
        days[wd] = windows as OpenWindow[];
    }

    if (!isJobMinutes(body.defaultJobMinutes)) return { ok: false, error: "Bad defaultJobMinutes" };

    const rawServiceMinutes = body.serviceMinutes ?? {};
    if (!rawServiceMinutes || typeof rawServiceMinutes !== "object") {
        return { ok: false, error: "Bad serviceMinutes" };
    }
    const serviceMinutes: Record<string, number> = {};
    for (const [k, v] of Object.entries(rawServiceMinutes as Record<string, unknown>)) {
        if (!isJobMinutes(v)) return { ok: false, error: `Bad minutes for service ${k}` };
        serviceMinutes[k.trim().toLowerCase()] = v;
    }

    return { ok: true, value: { days, defaultJobMinutes: body.defaultJobMinutes, serviceMinutes } };
}

/** Mon–Fri 9:00–17:00, one hour jobs — pre-filled when a booking-tier site has no hours yet. */
export function defaultBookingHours(): Omit<BookingHours, "updatedAt" | "updatedBy"> {
    const workday: OpenWindow[] = [{ start: 9 * 60, end: 17 * 60 }];
    return {
        days: { 0: [], 1: workday, 2: workday, 3: workday, 4: workday, 5: workday, 6: [] },
        defaultJobMinutes: 60,
        serviceMinutes: {},
    };
}
