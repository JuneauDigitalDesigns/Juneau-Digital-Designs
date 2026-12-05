"use client";

import { useEffect, useState } from "react";
import { Wave } from "./HomeIcon";
import { RECEPTIONIST_CALLS } from "@/app/data/receptionist-calls";

/**
 * The receptionist teaser's visual: one call at a time (Xander, 5 Dec 2026). The caller speaks first
 * and is lit; then the caller goes grey, the receptionist's answer appears and is lit; then the next
 * call. Lit is what is happening now, grey is what just happened. The calls are
 * `receptionist-calls.ts`, the ones /ai-receptionist shows. With reduced motion the first call
 * shows whole, the answer lit.
 */
const ASK_MS = 2600;
const ANSWER_MS = 5200;
const FADE_MS = 480;

type Phase = "ask" | "answer" | "out";

export default function TeaserCall() {
    const [i, setI] = useState(0);
    const [phase, setPhase] = useState<Phase>("ask");

    useEffect(() => {
        if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
            setPhase("answer");
            return;
        }
        const timers: number[] = [];
        const run = () => {
            setPhase("ask");
            timers.push(window.setTimeout(() => setPhase("answer"), ASK_MS));
            timers.push(window.setTimeout(() => setPhase("out"), ASK_MS + ANSWER_MS));
            timers.push(
                window.setTimeout(() => {
                    setI((n) => (n + 1) % RECEPTIONIST_CALLS.length);
                    run();
                }, ASK_MS + ANSWER_MS + FADE_MS),
            );
        };
        run();
        return () => timers.forEach(clearTimeout);
    }, []);

    const c = RECEPTIONIST_CALLS[i];
    return (
        <div className={`hp-tz-art hp-tz-call is-${phase}`}>
            <p className="hp-eg">{c.of}</p>
            {/* Drawn as voices, never as chat bubbles: it talks, it doesn't text. */}
            <figure className="hp-tz-said hp-tz-c">
                <figcaption className="hp-voice">
                    <Wave bars={c.bars} live={phase === "ask"} />
                    <span className="hp-who">Caller asks</span>
                </figcaption>
                <blockquote>&ldquo;{c.caller}&rdquo;</blockquote>
            </figure>
            <figure className="hp-tz-said hp-tz-r" aria-hidden={phase === "ask" ? true : undefined}>
                <figcaption className="hp-voice">
                    <Wave bars={7} live={phase === "answer"} />
                    <span className="hp-who">Receptionist answers</span>
                </figcaption>
                <blockquote>&ldquo;{c.receptionist}&rdquo;</blockquote>
            </figure>
        </div>
    );
}
