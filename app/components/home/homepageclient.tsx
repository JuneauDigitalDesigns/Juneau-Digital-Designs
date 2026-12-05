"use client";

import Link from "next/link";
import FeaturedSites from "./FeaturedSites";
import HeroForm from "./HeroForm";
import HomeIcon, { RingArcs, type HomeIconName } from "./HomeIcon";
import ServiceTeasers from "./ServiceTeasers";
import TheLoop from "./TheLoop";
import YearCalculator from "./YearCalculator";
import { SCHEDULES } from "@/app/lib/legal/schedules";
import { EVERY_PLAN } from "@/app/data/every-plan";
import { WEBSITE_PLAN } from "@/app/data/website-plan";
import { DEMO_TEL, DEMO_TEL_DISPLAY } from "@/app/data/demo-line";

/**
 * The homepage, redesigned in the /hvac page's voice and approved by Xander from three rounds of
 * a mockup on 19 Nov 2026: https://claude.ai/artifact/TuaQSED4zBHvbTof2RLM6T. Built to the mockup
 * exactly ("What we see here in the mockup is exactly what should be on the homepage"), so nothing
 * here may be reworded, reordered or restyled without a fresh approval. `test/homepage.test.mjs`
 * pins the sentences.
 *
 * Order is the argument. The claim, with the form beside it. The short version, as a loop (added
 * 26 Nov 2026: website, receptionist, customers, reviews, and back round). Then the three services,
 * each said just well enough to send people to its own page (Xander, 5 Dec 2026, from the wireframe
 * https://claude.ai/artifact/Pu7ux3CrQFkTcNA4LMPWsC: "I want the homepage to be more of like a quick, what we do").
 * What missed calls cost. Client sites. What every plan gets, and the ask.
 *
 * Gone in the redesign: the Get Started drawer (every Get Started now goes to /contact), the
 * scrolling laptop, the receptionist film and the portal demo (Xander: show the portal's outcome,
 * not a walkthrough). Gone on 5 Dec 2026, to the pages that explain them: what customers are trying
 * to find out (its searches to /website-design, its questions to /ai-receptionist), the website's
 * six points (already /website-design's "What every site carries"), the example calls (already on
 * /ai-receptionist), what it will never do (an /faq answer that links to /ai-receptionist's table),
 * and where the lead lands (its moving inbox to /crm).
 *
 * Sections carry their own devices, as /hvac's do, but drawn differently so the homepage does not
 * look like a trade page. No region is named anywhere (Xander, 19 Nov 2026). Styles are `.hp-*`
 * at the end of globals.css; `.hp-m-cut` is what a phone leaves out.
 */

/* Prices come from Schedule A, never typed in by hand: a number written into marketing copy is a
   number that can eventually contradict the signed agreement. */
const WEBSITE_PRICE = WEBSITE_PLAN.monthlyPrice;
const STARTER_PRICE = SCHEDULES.starter.monthlyPrice;
const GROWTH_PRICE = SCHEDULES.growth.monthlyPrice;
const ENTERPRISE_PRICE = SCHEDULES.enterprise.monthlyPrice;

/* ── 1 · Hero: the claim on the left, the form itself on the right ─────────── */
function Hero() {
    return (
        <div className="hp-wrap hp-hero-wrap">
            <div className="hp-hero">
                <div>
                    {/* The page's one h1 names what we sell, in the words people search (Xander, 24 Nov
                        2026, option C of the header mockup: https://claude.ai/artifact/HYDzyGNo9rYfy8HgAg4MAz).
                        The three beats that used to be the headline sit above it as its eyebrow, with the
                        third still the spine of the page: what the whole system adds up to. */}
                    <p className="hp-beats">
                        <span>Get found.</span> <span>Get called.</span> <span className="home-em">Run like a team.</span>
                    </p>
                    <h1 className="hp-h1">
                        Website design and AI receptionist for <span className="hp-h1-em">local service businesses.</span>
                    </h1>
                    {/* The paragraph that sat here (19 Nov 2026, draft A) left the hero on 26 Nov 2026: its
                        job is now `TheLoop`, straight after. The trades line is the one line under the
                        headline, a size up (Xander, round 3 of https://claude.ai/artifact/Hviy8YQTmrbpbZ4o5XsKTu). */}
                    {/* Each trade becomes a link once its own page is live (HVAC, then plumbing, 19 Nov 2026;
                        lawn care, 20 Nov 2026; auto detailing, pressure washing and roofing, 25 Nov 2026). Every
                        trade on the line now has its page. "pressure washing" and "auto detailing" are Xander's exact
                        wording (19 Nov 2026). */}
                    <p className="hp-hero-trades">
                        Built for <Link href="/hvac" className="home-trade-link">HVAC</Link>, <Link href="/plumbing" className="home-trade-link">plumbing</Link>, <Link href="/roofing" className="home-trade-link">roofing</Link>, <Link href="/lawn-care" className="home-trade-link">lawn care</Link>, <Link href="/pressure-washing" className="home-trade-link">pressure washing</Link> and <Link href="/auto-detailing" className="home-trade-link">auto detailing</Link> businesses.
                    </p>
                </div>
                <HeroForm />
            </div>
        </div>
    );
}

/* ── 9 · Every plan starts here, the plans, the ask ────────────────────────── */
/* The three points are /pricing's "On every plan" (app/data/every-plan.ts, row F9 of the
   website-plan copy batch): the receptionist and the lead texts aren't on the $97 Starter, so
   they moved onto the plan rows below. Icons follow the list's order.

   The bolded lines in the plans panel are the tier lines, and /pricing carries the same ones on
   its cards (rows F10–F12). Change one, change both. */
const EVERY_PLAN_ICONS: HomeIconName[] = ["browser", "shield", "calendar"];

function ClosingSection() {
    return (
        <section className="hp-wash">
            <div className="hp-wrap">
                <div className="home-head">
                    <h2 className="home-display">
                        Every plan <span className="home-em">starts here.</span>
                    </h2>
                </div>
                <div className="hp-closing">
                    <div>
                        {EVERY_PLAN.map((b, i) => (
                            <div key={b.label} className="hp-base-item">
                                <HomeIcon name={EVERY_PLAN_ICONS[i] ?? "check"} className="hp-base-ic" />
                                <div>
                                    <p className="kicker">{b.label}</p>
                                    <h3>{b.title}</h3>
                                    <p>{b.detail}</p>
                                </div>
                            </div>
                        ))}
                        <p className="hp-bill">One system. One monthly bill.</p>
                    </div>

                    <div className="hp-plans-panel">
                        {/* F10: the website plan. No receptionist next to its price (D11). */}
                        <div className="hp-cplan">
                            <p className="kicker">Starter</p>
                            <p className="hp-price">
                                ${WEBSITE_PRICE}
                                <span>/mo</span>
                            </p>
                            <p>
                                Your website, written, built and hosted for you, with every web inquiry in your portal. <strong>Starter catches every web lead.</strong>
                            </p>
                        </div>
                        {/* F11: today's Starter, renamed. */}
                        <div className="hp-cplan">
                            <p className="kicker">Pro</p>
                            <p className="hp-price">
                                ${STARTER_PRICE}
                                <span>/mo</span>
                            </p>
                            <p>
                                Everything in Starter, plus the AI receptionist. When you can&apos;t pick up, it answers, 24/7, and puts the lead in your portal, where you track it from Lead to Won. <strong>Pro answers every missed call.</strong>
                            </p>
                        </div>
                        {/* "Within about a minute", matching /pricing and the contract's "typically within
                            sixty (60) seconds". */}
                        <div className="hp-cplan feat">
                            <p className="kicker">
                                <span className="hp-live-dot" aria-hidden="true" />
                                Growth
                            </p>
                            <p className="hp-price">
                                ${GROWTH_PRICE}
                                <span>/mo</span>
                            </p>
                            <p>
                                Everything in Pro, then it goes to work. Web leads get a call back within about a minute, your calendar keeps every job booked, and you text customers and ask for reviews from your business number. <strong>Growth works them like a team would.</strong>
                            </p>
                        </div>
                        {/* "Two or three", not "up to three": Enterprise starts at two sites. */}
                        <div className="hp-cplan muted">
                            <p className="kicker">Enterprise</p>
                            <p className="hp-price">
                                ${ENTERPRISE_PRICE.toLocaleString("en-US")}
                                <span>/mo</span>
                            </p>
                            <p>
                                Two or three sites, each with its own receptionist and phone number, all feeding one portal. One monthly bill. <Link href="/pricing">See what&apos;s included &rarr;</Link>
                            </p>
                        </div>
                    </div>
                </div>

                {/* The two asks, set as headlines. Get Started goes to /contact, as on every page
                    (Xander, 19 Nov 2026). The demo number is the number itself, beside a phone that
                    rings every few seconds; the whole of it is the tap target. */}
                <div className="hp-ask">
                    <div className="hp-ask-half">
                        <p className="hp-ask-h">Get started.</p>
                        <p className="hp-ask-s">Contact us now.</p>
                        <div className="hp-ask-pair">
                            <Link href="/contact" className="btn primary lg">
                                Get Started
                            </Link>
                            <Link href="/pricing" className="btn ghost">
                                View plans + pricing
                            </Link>
                        </div>
                    </div>
                    <div className="hp-ask-vr" aria-hidden="true" />
                    <div className="hp-ask-half">
                        <p className="hp-ask-h">Need to hear it first?</p>
                        <p className="hp-ask-s">Call the demo.</p>
                        <a href={DEMO_TEL} className="hp-dial">
                            <span className="hp-ringer" aria-hidden="true">
                                <HomeIcon name="cell" />
                                <RingArcs className="hp-ringer-arcs" />
                            </span>
                            <span className="hp-dial-n">{DEMO_TEL_DISPLAY}</span>
                        </a>
                    </div>
                </div>
            </div>
        </section>
    );
}

/* ── Page (final section order) ─────────────────────────────────────────────── */
export default function HomePageClient({ featuredSites = [] }: { featuredSites?: import("@/app/page").PublishedFeaturedSite[] }) {
    return (
        <div className="hp-page">
            <Hero />
            <TheLoop />
            <ServiceTeasers />
            <YearCalculator />
            <FeaturedSites sites={featuredSites} />
            <ClosingSection />
        </div>
    );
}
