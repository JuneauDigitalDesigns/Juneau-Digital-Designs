"use client";

import { useEffect, useState } from "react";
import HomeIcon from "./HomeIcon";
import { SEARCHES_FIRST, SEARCHES_NEXT } from "@/app/data/home-find-out";

/**
 * The website teaser's visual: one search bar, no card behind it, changing from one real search to
 * the next (Xander, 5 Dec 2026). The searches are the sourced ones /website-design shows.
 * With reduced motion the first search simply stays.
 */
const ALL = [...SEARCHES_FIRST, ...SEARCHES_NEXT];
const HOLD_MS = 2600;
const FADE_MS = 420;

export default function TeaserSearch() {
    const [i, setI] = useState(0);
    const [out, setOut] = useState(false);

    useEffect(() => {
        if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
        let fade = 0;
        const tick = window.setInterval(() => {
            setOut(true);
            fade = window.setTimeout(() => {
                setI((n) => (n + 1) % ALL.length);
                setOut(false);
            }, FADE_MS);
        }, HOLD_MS + FADE_MS);
        return () => {
            clearInterval(tick);
            clearTimeout(fade);
        };
    }, []);

    const line = ALL[i];
    return (
        <div className="hp-tz-art hp-tz-find">
            <p className="hp-eg">What they&apos;re searching for</p>
            <div className={`hp-tz-q${out ? " out" : ""}`} aria-live="off">
                <p className="hp-q">
                    <HomeIcon name="search" />
                    <span>{line.text}</span>
                </p>
                <span className="hp-tag">{line.trade}</span>
            </div>
        </div>
    );
}
