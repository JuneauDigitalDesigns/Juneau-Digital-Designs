"use client";

import HomeIcon from "./HomeIcon";
import { useRotation } from "./useRotation";
import { SEARCHES_FIRST, SEARCHES_NEXT, SEARCH_HOLDS } from "@/app/data/home-find-out";

/**
 * "What they're searching for": searches from every trade scatter across the width and fade out
 * and back in with the next one. No monthly counts (Xander, 19 Nov 2026).
 *
 * It was the first half of the homepage's "What your customers are trying to find out." (approved
 * 19 Nov 2026). On 5 Dec 2026 Xander moved it to /website-design, where it opens "Built to be
 * found." (https://claude.ai/artifact/Pu7ux3CrQFkTcNA4LMPWsC). Its words came over unchanged.
 */
export default function SearchesBand() {
    const searches = useRotation(SEARCHES_FIRST, SEARCHES_NEXT, SEARCH_HOLDS, 1800, 760);

    return (
        <div className="hp-band hp-band-open">
            <h3 className="hp-group-h">
                <HomeIcon name="search" />
                What they&apos;re searching for
            </h3>
            <ul className="hp-sky" aria-label="Examples of what customers search for, changing every few seconds">
                {searches.slots.map((s, i) => (
                    <li key={i}>
                        <div
                            ref={(el) => {
                                searches.refs.current[i] = el;
                            }}
                            className={`hp-slot${s.out ? " out" : ""}`}
                        >
                            <p className="hp-q">
                                <HomeIcon name="search" />
                                <span>{s.line.text}</span>
                            </p>
                            <span className="hp-tag">{s.line.trade}</span>
                        </div>
                    </li>
                ))}
            </ul>
            <div className="hp-beat">
                <p className="hp-beat-lead">Your site is built to be found for searches like these.</p>
                <p className="hp-m-cut">
                    Your services and your towns get their own pages, and your customers&apos; questions get straight
                    answers, all written from what you tell us.
                </p>
            </div>
        </div>
    );
}
