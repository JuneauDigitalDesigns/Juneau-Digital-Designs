"use client";

import { useEffect, useState } from "react";
import { Plus, Trash, CaretDown, CaretUp } from "@phosphor-icons/react";
import { TIME_STEP, formatTime } from "@/app/lib/crm-calendar";
import {
    defaultBookingHours,
    type BookingHours,
    type OpenWindow,
    type Weekday,
} from "@/app/lib/booking-hours";
import { fetchBookingHours, writeBookingHours } from "./api";

/**
 * The AI receptionist's real work hours (A2): per-weekday windows, a default job length, and
 * optional per-service lengths. This is the only place that edits what `openSlots` enforces —
 * the calendar's own appointments stay advisory, this is authoritative.
 */

const DAY_LABEL: Record<Weekday, string> = {
    0: "Sunday",
    1: "Monday",
    2: "Tuesday",
    3: "Wednesday",
    4: "Thursday",
    5: "Friday",
    6: "Saturday",
};
const WEEKDAYS: Weekday[] = [1, 2, 3, 4, 5, 6, 0];

const TIME_OPTIONS = Array.from({ length: (24 * 60) / TIME_STEP }, (_, i) => i * TIME_STEP);

type Editable = Omit<BookingHours, "updatedAt" | "updatedBy">;

const field = "rounded-lg border px-2 text-[13.5px] outline-none";
const fieldStyle = { minHeight: 36, background: "var(--bg)", borderColor: "var(--rule-strong)", color: "var(--fg)" };
const lab = "block text-[11.5px] mb-1";
const labStyle = { color: "var(--fg-2)" };

export default function BookingHoursPanel({ siteSlug }: { siteSlug: string }) {
    const [open, setOpen] = useState(false);
    const [hours, setHours] = useState<Editable | null>(null);
    const [loaded, setLoaded] = useState(false);
    const [busy, setBusy] = useState(false);
    const [warning, setWarning] = useState<string | null>(null);

    useEffect(() => {
        if (!open || loaded) return;
        fetchBookingHours(siteSlug).then((h) => {
            setHours(h ?? defaultBookingHours());
            setLoaded(true);
        });
    }, [open, loaded, siteSlug]);

    if (!open) {
        return (
            <button
                type="button"
                onClick={() => setOpen(true)}
                className="flex items-center gap-1.5 rounded-lg border px-3 text-[13px] font-medium cursor-pointer"
                style={{ minHeight: 36, borderColor: "var(--rule-strong)", color: "var(--fg)", background: "var(--elev-1)" }}
            >
                Availability / work hours <CaretDown size={12} />
            </button>
        );
    }

    if (!hours) {
        return (
            <div className="rounded-2xl border p-4" style={{ borderColor: "var(--rule)", background: "var(--elev-1)" }}>
                Loading…
            </div>
        );
    }

    const set = (next: Editable) => setHours(next);

    const addWindow = (day: Weekday) => {
        const windows = hours.days[day] ?? [];
        const last = windows[windows.length - 1];
        const start = last ? Math.min(last.end + TIME_STEP, 1440 - TIME_STEP) : 9 * 60;
        const end = Math.min(start + 4 * 60, 1440);
        set({ ...hours, days: { ...hours.days, [day]: [...windows, { start, end }] } });
    };

    const removeWindow = (day: Weekday, i: number) => {
        const windows = hours.days[day].filter((_, idx) => idx !== i);
        set({ ...hours, days: { ...hours.days, [day]: windows } });
    };

    const patchWindow = (day: Weekday, i: number, patch: Partial<OpenWindow>) => {
        const windows = hours.days[day].map((w, idx) => (idx === i ? { ...w, ...patch } : w));
        set({ ...hours, days: { ...hours.days, [day]: windows } });
    };

    const services = Object.entries(hours.serviceMinutes);

    const save = async () => {
        setBusy(true);
        setWarning(null);
        const saved = await writeBookingHours(siteSlug, hours);
        setBusy(false);
        if (!saved) {
            setWarning("That change didn't save. Please try again.");
            return;
        }
        const { updatedAt, updatedBy, ...rest } = saved;
        void updatedAt;
        void updatedBy;
        set(rest);
    };

    return (
        <div className="rounded-2xl border p-4 space-y-4" style={{ borderColor: "var(--rule)", background: "var(--elev-1)" }}>
            <div className="flex items-center justify-between">
                <h3 className="m-0 text-[15px] font-semibold" style={{ color: "var(--fg)" }}>
                    Availability / work hours
                </h3>
                <button
                    type="button"
                    onClick={() => setOpen(false)}
                    aria-label="Collapse"
                    className="portal-hit w-8 h-8 rounded-lg flex items-center justify-center cursor-pointer"
                    style={{ color: "var(--fg-2)" }}
                >
                    <CaretUp size={14} />
                </button>
            </div>
            <p className="m-0 text-[13px]" style={{ color: "var(--fg-2)" }}>
                When your AI receptionist may book a job. It only ever offers a time inside these windows.
            </p>

            <div className="space-y-2">
                {WEEKDAYS.map((day) => (
                    <div key={day} className="flex flex-wrap items-start gap-2">
                        <span className="w-24 pt-2 text-[13px]" style={{ color: "var(--fg)" }}>
                            {DAY_LABEL[day]}
                        </span>
                        <div className="flex-1 flex flex-col gap-2 min-w-[220px]">
                            {hours.days[day].length === 0 && (
                                <span className="text-[12.5px] pt-2" style={{ color: "var(--fg-2)" }}>
                                    Closed
                                </span>
                            )}
                            {hours.days[day].map((w, i) => (
                                <div key={i} className="flex items-center gap-2">
                                    <select
                                        value={w.start}
                                        onChange={(e) => patchWindow(day, i, { start: Number(e.target.value) })}
                                        className={field}
                                        style={fieldStyle}
                                    >
                                        {TIME_OPTIONS.map((m) => (
                                            <option key={m} value={m}>
                                                {formatTime(m)}
                                            </option>
                                        ))}
                                    </select>
                                    <span style={{ color: "var(--fg-2)" }}>to</span>
                                    <select
                                        value={w.end}
                                        onChange={(e) => patchWindow(day, i, { end: Number(e.target.value) })}
                                        className={field}
                                        style={fieldStyle}
                                    >
                                        {[...TIME_OPTIONS, 1440].map((m) => (
                                            <option key={m} value={m}>
                                                {m === 1440 ? "12:00a (midnight)" : formatTime(m)}
                                            </option>
                                        ))}
                                    </select>
                                    <button
                                        type="button"
                                        aria-label="Remove window"
                                        onClick={() => removeWindow(day, i)}
                                        className="portal-hit w-8 h-8 rounded-lg flex items-center justify-center cursor-pointer"
                                        style={{ color: "var(--fg-2)" }}
                                    >
                                        <Trash size={14} />
                                    </button>
                                </div>
                            ))}
                        </div>
                        <button
                            type="button"
                            onClick={() => addWindow(day)}
                            className="flex items-center gap-1 rounded-lg border px-2.5 text-[12.5px] cursor-pointer"
                            style={{ minHeight: 32, borderColor: "var(--rule-strong)", color: "var(--fg)", background: "var(--bg)" }}
                        >
                            <Plus size={11} weight="bold" /> Window
                        </button>
                    </div>
                ))}
            </div>

            <div>
                <label htmlFor="hours-default-length" className={lab} style={labStyle}>
                    Default job length
                </label>
                <select
                    id="hours-default-length"
                    value={hours.defaultJobMinutes}
                    onChange={(e) => set({ ...hours, defaultJobMinutes: Number(e.target.value) })}
                    className={field}
                    style={fieldStyle}
                >
                    {[15, 30, 45, 60, 90, 120, 180, 240, 300, 360, 420, 480].map((m) => (
                        <option key={m} value={m}>
                            {m < 60 ? `${m} min` : `${m / 60} hr${m > 60 ? "s" : ""}`}
                        </option>
                    ))}
                </select>
            </div>

            <div>
                <p className={lab} style={labStyle}>
                    Per-service lengths (optional)
                </p>
                <div className="space-y-2">
                    {services.map(([name, minutes]) => (
                        <div key={name} className="flex items-center gap-2">
                            <input
                                value={name}
                                onChange={(e) => {
                                    const next = { ...hours.serviceMinutes };
                                    delete next[name];
                                    next[e.target.value.trim().toLowerCase()] = minutes;
                                    set({ ...hours, serviceMinutes: next });
                                }}
                                className={`${field} flex-1`}
                                style={fieldStyle}
                                placeholder="Service name"
                            />
                            <select
                                value={minutes}
                                onChange={(e) => set({ ...hours, serviceMinutes: { ...hours.serviceMinutes, [name]: Number(e.target.value) } })}
                                className={field}
                                style={fieldStyle}
                            >
                                {[15, 30, 45, 60, 90, 120, 180, 240, 300, 360, 420, 480].map((m) => (
                                    <option key={m} value={m}>
                                        {m < 60 ? `${m} min` : `${m / 60} hr${m > 60 ? "s" : ""}`}
                                    </option>
                                ))}
                            </select>
                            <button
                                type="button"
                                aria-label="Remove service"
                                onClick={() => {
                                    const next = { ...hours.serviceMinutes };
                                    delete next[name];
                                    set({ ...hours, serviceMinutes: next });
                                }}
                                className="portal-hit w-8 h-8 rounded-lg flex items-center justify-center cursor-pointer"
                                style={{ color: "var(--fg-2)" }}
                            >
                                <Trash size={14} />
                            </button>
                        </div>
                    ))}
                    <button
                        type="button"
                        onClick={() => set({ ...hours, serviceMinutes: { ...hours.serviceMinutes, "": hours.defaultJobMinutes } })}
                        className="flex items-center gap-1 rounded-lg border px-2.5 text-[12.5px] cursor-pointer"
                        style={{ minHeight: 32, borderColor: "var(--rule-strong)", color: "var(--fg)", background: "var(--bg)" }}
                    >
                        <Plus size={11} weight="bold" /> Service
                    </button>
                </div>
            </div>

            {warning && (
                <p role="alert" className="m-0 text-[13px]" style={{ color: "var(--chart-warn)" }}>
                    {warning}
                </p>
            )}

            <div className="flex justify-end">
                <button
                    type="button"
                    disabled={busy}
                    onClick={() => void save()}
                    className="rounded-lg px-4 text-[13.5px] font-semibold cursor-pointer disabled:opacity-50"
                    style={{ minHeight: 40, background: "var(--accent)", color: "var(--on-accent)" }}
                >
                    Save hours
                </button>
            </div>
        </div>
    );
}
