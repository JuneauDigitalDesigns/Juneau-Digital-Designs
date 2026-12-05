import Link from "next/link";
import HomeIcon from "./HomeIcon";
import TeaserSearch from "./TeaserSearch";
import TeaserCall from "./TeaserCall";
import { TEXT_PREVIEW } from "./LeadLands";
import { TRADE_SAMPLES } from "@/app/data/trade-samples";
import { DEMO_TEL, DEMO_TEL_DISPLAY } from "@/app/data/demo-line";

/**
 * 3 · The three services, each said just well enough to send people to its page. Approved by
 * Xander from the wireframe on 5 Dec 2026 (https://claude.ai/artifact/Pu7ux3CrQFkTcNA4LMPWsC), with
 * the five flow decisions that followed it. They replace the sections that explained the whole
 * system on the homepage; those moved to /website-design, /ai-receptionist, /crm and /faq.
 *
 * How they hang together:
 *  - Each is a step of the loop just above it, named with the loop's own words, so the loop reads as
 *    the contents and these as its chapters. The portal is steps 3 and 4: winning the customer, then
 *    the review (review requests live in the portal, on Growth).
 *  - The headings keep the homepage's approved chain: the phone rings, then someone picks up, and
 *    nothing slips.
 *  - Each visual is the customer's side, one piece of what the service page shows in full: one real
 *    search, one call, one lead landing.
 *
 * Later on 5 Dec 2026 (Xander): the visuals lost their cards and sit on the page, and the pills went.
 * The website's search bar changes from search to search (TeaserSearch); the receptionist plays one
 * call at a time, caller first and then the answer, the speaking side lit (TeaserCall); the lead and
 * the text each get an arrow saying where it lands.
 *
 * The receptionist's lines are its real script's and the callers' are examples, as on
 * /ai-receptionist. The searches are sourced ones (home-find-out.ts). No region is named. Styles are `.hp-tz*` in globals.css.
 */

const LEAD = TRADE_SAMPLES.other.lead;

/** Points at the thing it labels: left at it on a wide screen, down at it on a phone. */
function Arrow() {
    return (
        <svg className="hp-tz-arrow" viewBox="0 0 40 12" width="28" height="10" aria-hidden="true">
            <path d="M39 6H2M7 1 2 6l5 5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
    );
}

export default function ServiceTeasers() {
    return (
        <section className="hp-tz-sec" aria-label="What we do">
            <div className="hp-wrap hp-tz-list">
                <article className="hp-tz">
                    <div className="hp-tz-copy">
                        <p className="hp-tz-step">
                            <b>1</b> We build your website
                        </p>
                        <h2 className="home-display">
                            A website that makes the <span className="home-em">phone ring.</span>
                        </h2>
                        <p className="hp-tz-lede">You answer a few questions. I write it, build it and host it.</p>
                        <p className="hp-tz-acts">
                            <Link href="/website-design" className="hp-tz-go">
                                See how your website works &rarr;
                            </Link>
                        </p>
                    </div>
                    <TeaserSearch />
                </article>

                <article className="hp-tz hp-tz-flip">
                    <div className="hp-tz-copy">
                        <p className="hp-tz-step">
                            <b>2</b> Our AI receptionist answers
                        </p>
                        <h2 className="home-display">
                            Then someone <span className="home-em">picks up.</span>
                        </h2>
                        <p className="hp-tz-lede">
                            When you can&apos;t get to the phone, it answers, 24/7. It asks the questions you&apos;d ask, then puts the lead in your portal.
                        </p>
                        <p className="hp-tz-acts">
                            <Link href="/ai-receptionist" className="hp-tz-go">
                                See how it handles a call &rarr;
                            </Link>
                            <a href={DEMO_TEL} className="hp-tz-demo">
                                Or call the demo: {DEMO_TEL_DISPLAY}
                            </a>
                        </p>
                    </div>
                    <TeaserCall />
                </article>

                <article className="hp-tz">
                    <div className="hp-tz-copy">
                        <p className="hp-tz-step">
                            <b>3</b> You win more customers <b>4</b> More customers, more reviews
                        </p>
                        <h2 className="home-display">
                            And <span className="home-em">nothing slips.</span>
                        </h2>
                        <p className="hp-tz-lede">Every call and web inquiry lands in your portal, and you get a text the moment a new one arrives.</p>
                        <p className="hp-tz-acts">
                            <Link href="/crm" className="hp-tz-go">
                                See your portal &rarr;
                            </Link>
                        </p>
                    </div>
                    <div className="hp-tz-art hp-tz-land" role="img" aria-label="Example: a new lead lands in your portal, and a text lands on your phone">
                        <div className="hp-tz-lands">
                            <div className="hp-inbox hp-tz-inbox">
                                <div className="hp-irow unread">
                                    <span className="hp-dot" />
                                    <div>
                                        <div className="hp-r1">
                                            <strong>{LEAD.name}</strong>
                                            <span className="hp-st cb">Wants a callback</span>
                                            <time>2:13 AM</time>
                                        </div>
                                        <p className="hp-pv">{LEAD.preview}</p>
                                    </div>
                                </div>
                            </div>
                            <p className="hp-tz-where">
                                <Arrow />
                                Lands in your portal
                            </p>
                        </div>
                        <div className="hp-tz-lands">
                            <div className="hp-sms hp-tz-sms">
                                <span className="hp-sms-app">
                                    <HomeIcon name="msg" />
                                </span>
                                <p className="hp-sms-l1">
                                    <span>Messages</span>
                                    <span>now</span>
                                </p>
                                <p className="hp-sms-l2">
                                    <b>{TEXT_PREVIEW.title}</b>
                                    {TEXT_PREVIEW.line}…
                                </p>
                            </div>
                            <p className="hp-tz-where">
                                <Arrow />
                                Lands on your phone
                            </p>
                        </div>
                        <p className="hp-eg">Example lead. Example text.</p>
                    </div>
                </article>
            </div>
        </section>
    );
}
