"use client";

import { useEffect, useRef, useState } from "react";
import type { FoundLine } from "@/app/data/home-find-out";

/**
 * The clock behind the searches and the spoken questions (SearchesBand, AskedBand). Each slot keeps
 * its own clock (the holds differ, so they never change together). A slot the layout hides, as a
 * phone hides the last two searches, sits out. With reduced motion nothing changes: the first lines
 * simply stay.
 *
 * Lifted out of the homepage's "What your customers are trying to find out." when its two halves
 * moved to /website-design and /ai-receptionist (Xander, 5 Dec 2026).
 */

const FADE_MS = 540;

export type Slot = { line: FoundLine; out: boolean; lit: number };

export function useRotation(first: FoundLine[], next: FoundLine[], holds: number[], startMs: number, gapMs: number) {
    const [slots, setSlots] = useState<Slot[]>(() => first.map((line) => ({ line, out: false, lit: 0 })));
    const refs = useRef<(HTMLElement | null)[]>([]);

    useEffect(() => {
        if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
        let cursor = 0;
        const timers: number[] = [];
        const set = (i: number, patch: (s: Slot) => Slot) =>
            setSlots((all) => all.map((s, k) => (k === i ? patch(s) : s)));

        first.forEach((_, i) => {
            const tick = () => {
                const el = refs.current[i];
                if (el && el.offsetParent !== null) {
                    set(i, (s) => ({ ...s, out: true }));
                    timers.push(
                        window.setTimeout(() => {
                            const line = next[cursor % next.length];
                            cursor++;
                            set(i, (s) => ({ line, out: false, lit: s.lit + 1 }));
                        }, FADE_MS),
                    );
                }
                timers.push(window.setTimeout(tick, holds[i % holds.length]));
            };
            timers.push(window.setTimeout(tick, startMs + i * gapMs));
        });
        return () => timers.forEach(clearTimeout);
    }, [first, next, holds, startMs, gapMs]);

    return { slots, refs };
}
