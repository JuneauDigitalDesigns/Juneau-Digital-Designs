"use client";

import { Wave } from "./HomeIcon";
import { useRotation } from "./useRotation";
import { ASKED_FIRST, ASKED_HOLDS, ASKED_NEXT } from "@/app/data/home-find-out";

/**
 * "What they're asking on calls": the spoken questions from every trade, their coral bar flashing as
 * each one arrives.
 *
 * It was the second half of the homepage's "What your customers are trying to find out." (approved
 * 19 Nov 2026). On 5 Dec 2026 Xander moved it to /ai-receptionist, where it opens "It asks what
 * you'd ask." (https://claude.ai/artifact/Pu7ux3CrQFkTcNA4LMPWsC). Its words came over unchanged.
 */
export default function AskedBand() {
    const asked = useRotation(ASKED_FIRST, ASKED_NEXT, ASKED_HOLDS, 2600, 1500);

    return (
        <div className="hp-band hp-band-open">
            <h3 className="hp-group-h">
                <Wave live />
                What they&apos;re asking on calls
            </h3>
            <ul className="hp-said" aria-label="Examples of what customers ask on calls, changing every few seconds">
                {asked.slots.map((s, i) => (
                    <li key={i}>
                        <div
                            ref={(el) => {
                                asked.refs.current[i] = el;
                            }}
                            className={`hp-slot${s.out ? " out" : ""}${s.lit > 0 ? " lit" : ""}`}
                        >
                            {/* Keyed by how many lines this slot has shown, so the bar's flash
                                replays on each new one while the slot itself fades back in. */}
                            <p key={s.lit} className="hp-sq">
                                &ldquo;{s.line.text}&rdquo;
                            </p>
                            <span className="hp-tag">{s.line.trade}</span>
                        </div>
                    </li>
                ))}
            </ul>
            <div className="hp-beat">
                <p className="hp-beat-lead">Your receptionist is built to answer the questions you&apos;d normally answer yourself.</p>
                <p className="hp-m-cut">Then it takes their details and leaves the money and the job to you.</p>
            </div>
        </div>
    );
}
