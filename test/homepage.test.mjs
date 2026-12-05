/**
 * The homepage, as Xander approved it from three rounds of a mockup on 19 Nov 2026
 * (https://claude.ai/artifact/TuaQSED4zBHvbTof2RLM6T): "What we see here in the mockup is exactly
 * what should be on the homepage in the end." Every sentence is pinned, so a change of wording
 * fails here and goes back to him first.
 *
 * On 5 Dec 2026 the sections that explained the whole system moved to the service pages and /faq,
 * and three short teasers took their place (https://claude.ai/artifact/Pu7ux3CrQFkTcNA4LMPWsC).
 * `test/service-pages.test.mjs` now holds the moved sections where they landed.
 *
 * Also held here: the teaser's search is a sourced one; every Get Started on the site goes to
 * /contact; and the hero form sends to the thank-you page that counts the lead.
 *
 * Source-level, as there is no browser in this suite. Run: `npm test`
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

register("./server-only-hook.mjs", import.meta.url);

Object.assign(process.env, {
    KV_REST_API_URL: "https://kv.test.invalid",
    KV_REST_API_TOKEN: "test-token",
    UPSTASH_REDIS_REST_URL: "https://kv.test.invalid",
    UPSTASH_REDIS_REST_TOKEN: "test-token",
});

const { callBriefBodyV2 } = await import("../app/lib/call-brief.ts");
const { SEARCHES_FIRST, SEARCHES_NEXT } = await import("../app/data/home-find-out.ts");
const { RECEPTIONIST_CALLS } = await import("../app/data/receptionist-calls.ts");
const { TRADE_SEARCHES } = await import("../app/data/trade-searches.ts");
const { HVAC_SEARCHES } = await import("../app/data/hvac-searches.ts");

const read = (p) => readFileSync(fileURLToPath(new URL(`../${p}`, import.meta.url)), "utf8");
const home = read("app/components/home/homepageclient.tsx");
const teasers = read("app/components/home/ServiceTeasers.tsx");
const teaserSearch = read("app/components/home/TeaserSearch.tsx");
const teaserCall = read("app/components/home/TeaserCall.tsx");
const calc = read("app/components/home/YearCalculator.tsx");
const hero = read("app/components/home/HeroForm.tsx");
const loop = read("app/components/home/TheLoop.tsx");
const css = read("app/globals.css");

/** Source text with JSX escapes resolved and whitespace collapsed, so a sentence matches as written. */
const prose = (src) =>
    src
        .replace(/&apos;/g, "'")
        .replace(/&ldquo;|&rdquo;/g, '"')
        .replace(/&rarr;/g, "→")
        .replace(/&larr;/g, "←")
        .replace(/’/g, "'")
        .replace(/\{" "\}/g, " ")
        .replace(/\s+/g, " ");

function says(src, sentences, where) {
    const text = prose(src);
    for (const s of sentences) assert.ok(text.includes(s), `${where} no longer says: ${s}`);
}

/** Every <h2>/<h3> heading in a file, tags stripped. */
function headings(src) {
    return [...src.matchAll(/<h([23])\b[^>]*>([\s\S]*?)<\/h\1>/g)].map((m) => prose(m[2].replace(/<[^>]+>/g, "")).trim());
}

test("the page runs in the approved order", () => {
    const order = ["<Hero />", "<TheLoop />", "<ServiceTeasers />", "<YearCalculator />", "<FeaturedSites", "<ClosingSection />"];
    const at = order.map((tag) => home.indexOf(tag, home.indexOf("export default function HomePageClient")));
    for (const [i, n] of at.entries()) assert.ok(n > 0, `${order[i]} is missing`);
    assert.deepEqual([...at].sort((a, b) => a - b), at, "sections out of order");
});

test("every section heading keeps its exact words and its coral close", () => {
    const all = [...headings(home), ...headings(loop), ...headings(teasers), ...headings(calc)];
    for (const h of [
        "A website that makes the phone ring.",
        "Then someone picks up.",
        "And nothing slips.",
        "Every plan starts here.",
        "Every piece feeds the next.",
        "How much are your missed calls worth?",
    ])
        assert.ok(all.includes(h), `heading missing: ${h}`);
    for (const [src, em] of [
        [teasers, "phone ring."],
        [teasers, "picks up."],
        [teasers, "nothing slips."],
        [home, "starts here."],
        [home, "Run like a team."],
        [loop, "feeds the next."],
        [calc, "missed calls"],
    ])
        assert.ok(src.includes(`<span className="home-em">${em}</span>`), `coral close missing: ${em}`);
});

test("1 · the hero: the live words, and the form on the page", () => {
    says(
        home,
        [
            '<span>Get found.</span> <span>Get called.</span> <span className="home-em">Run like a team.</span>',
            'Website design and AI receptionist for <span className="hp-h1-em">local service businesses.</span>',
            'Built for <Link href="/hvac" className="home-trade-link">HVAC</Link>, <Link href="/plumbing" className="home-trade-link">plumbing</Link>, <Link href="/roofing" className="home-trade-link">roofing</Link>, <Link href="/lawn-care" className="home-trade-link">lawn care</Link>, <Link href="/pressure-washing" className="home-trade-link">pressure washing</Link> and <Link href="/auto-detailing" className="home-trade-link">auto detailing</Link> businesses.',
            "<HeroForm />",
        ],
        "the hero",
    );
    // Xander, 26 Nov 2026: the paragraph leaves the hero, so the headline and the trades line fit on a
    // phone. Its job is now the loop, straight after.
    assert.doesNotMatch(home, /replace your voicemail with a 24\/7 receptionist/, "the paragraph is out of the hero");
    assert.doesNotMatch(css, /\.hp-hero-p\b/);
    says(
        hero,
        [
            "Tell us about you",
            "Let's talk.",
            "A few details and we'll come back to you with what this would look like for your business. No obligation, no pressure.",
            "Five quick questions. About 30 seconds.",
            'look="slip"',
        ],
        "the hero form",
    );
    // Xander: the homepage form sends people to /contact/thank-you, so the lead is counted.
    assert.match(hero, /markLeadSent\(business\)/);
    assert.match(hero, /router\.push\("\/contact\/thank-you"\)/);
    assert.doesNotMatch(hero, /autoFocus/, "a form on a page must not steal the cursor");
});

test("2 · the loop: the flyer's four steps and the way back, approved word for word (Xander, 26 Nov 2026)", () => {
    says(
        loop,
        [
            'Every piece <span className="home-em">feeds the next.</span>',
            "We build your website",
            "Look the part. Easy to call.",
            "Our AI receptionist answers",
            "Picks up the calls you miss.",
            "You win more customers",
            "From calls you used to lose.",
            "More customers, more reviews",
            // Review requests are Growth and Enterprise only, so the step says so (approved).
            "On Growth, ask every happy customer for one in a tap.",
            "More people find you",
            "Keep scrolling to find out exactly how we make this happen.",
        ],
        "the loop",
    );
    // In this order: website, receptionist, customers, reviews.
    const at = ["We build your website", "Our AI receptionist answers", "You win more customers", "More customers, more reviews"].map((h) => loop.indexOf(h));
    assert.deepEqual([...at].sort((a, b) => a - b), at, "the steps are out of order");
    // The site speaks as "we"; the flyer's "I" and "My" never come over.
    assert.doesNotMatch(loop, /"I build|"My AI/);
    // Xander: on a row, the way back is a line BROKEN by its words, never a line drawn behind them,
    // so nothing paints a background behind the words and the line is two pieces either side.
    assert.match(loop, /hp-loop-seg-l[\s\S]*hp-loop-back-words[\s\S]*hp-loop-seg-r/);
    assert.doesNotMatch(css, /\.hp-loop-back-words \{[^}]*background/);
    // A phone gets the flyer's square loop ("the square loop is perfect").
    assert.match(css, /@media \(max-width: 980px\) \{[^@]*\.hp-loop-step3 \{ grid-row: 3; grid-column: 3; \}[^@]*\.hp-loop-step4 \{ grid-row: 3; grid-column: 1; \}/);
});

test("1 · a phone's hero breathes (Xander, 26 Nov 2026): clear of the navbar, room between the blocks", () => {
    assert.match(css, /@media \(max-width: 980px\) \{[^@]*\.hp-hero-wrap \{ padding-top: 56px; \}[^@]*\.hp-hero \{ row-gap: 56px; \}[^@]*\.hp-beats \{ margin-bottom: 32px;/);
});

test("1 · the whole hero form fits a laptop's first screen (Xander, 28 Nov 2026: \"the bottom of the lead form is cut off\")", () => {
    // Measured before the fix: the slip was 894px tall and started 51px under a 69px navbar, so its
    // bottom fell 294px below a 1280x720 window, and below every laptop height up to 1536x864. These
    // are the levers that bring it to ~610px; a browser measures the rest (see the PR).
    const form = read("app/components/lead/LeadForm.tsx");
    // The space above the hero shrinks with the window's height, never below 12px.
    assert.match(css, /\.hp-hero-wrap \{ padding-block: clamp\(12px, calc\(100svh - \d+px\), 64px\)/);
    // Your name and Business name share a row on the slip; they stack again on a phone.
    assert.match(form, /const pairClass = slip \? "hp-field hp-pair"/);
    assert.equal((form.match(/<div className=\{pairClass\}>/g) || []).length, 2, "two fields share the row");
    assert.ok(
        form.indexOf("<div className={pairClass}>") < form.indexOf('label("Your name")') &&
            form.indexOf('label("Business name")') < form.indexOf('label("Best number'),
        "the pair is Your name and Business name",
    );
    assert.match(css, /\.hp-form > \.hp-pair \{ grid-column: auto; \}/);
    assert.match(css, /@media \(max-width: 560px\) \{\s*\.hp-form \{ grid-template-columns: minmax\(0, 1fr\); \}/);
    // The hidden human check cancels exactly one gap of the slip's grid, or a blank strip opens
    // above Send whenever Cloudflare shows nothing (which is nearly always).
    const gap = Number(css.match(/\.hp-form \{[^}]*\bgap: (\d+)px/)[1]);
    const cancel = Number(form.match(/widgetShown \? 0 : slip \? -(\d+)/)[1]);
    assert.equal(cancel, gap, "the human check's negative margin matches the slip's gap");
});

test("1 · the h1 names the service, and is the page's only one (Xander, 24 Nov 2026, option C)", () => {
    const h1s = [...home.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/g)].map((m) => prose(m[1].replace(/<[^>]+>/g, "")).trim());
    assert.deepEqual(h1s, ["Website design and AI receptionist for local service businesses."]);
    for (const f of [loop, teasers, calc, hero]) assert.doesNotMatch(f, /<h1\b/, "the homepage has exactly one h1");
    // The three beats are the h1's eyebrow now, set above it, not a heading of their own.
    assert.ok(home.indexOf('className="hp-beats"') < home.indexOf('className="hp-h1"'), "the beats sit above the h1");
});

test("3 · the three teasers: each a step of the loop, each sending people to its page (Xander, 5 Dec 2026)", () => {
    says(
        teasers,
        [
            "<b>1</b> We build your website",
            'A website that makes the <span className="home-em">phone ring.</span>',
            "You answer a few questions. I write it, build it and host it.",
            "See how your website works →",
            "<b>2</b> Our AI receptionist answers",
            'Then someone <span className="home-em">picks up.</span>',
            "When you can't get to the phone, it answers, 24/7. It asks the questions you'd ask, then puts the lead in your portal.",
            "See how it handles a call →",
            "Or call the demo: {DEMO_TEL_DISPLAY}",
            "<b>3</b> You win more customers <b>4</b> More customers, more reviews",
            'And <span className="home-em">nothing slips.</span>',
            "Every call and web inquiry lands in your portal, and you get a text the moment a new one arrives.",
            "Lands in your portal",
            "Lands on your phone",
            "Example lead. Example text.",
            "See your portal →",
        ],
        "the teasers",
    );
    // Each sends people to its own page, in the loop's order.
    const at = ['href="/website-design"', 'href="/ai-receptionist"', 'href="/crm"'].map((h) => teasers.indexOf(h));
    for (const n of at) assert.ok(n > 0, "a teaser lost its link");
    assert.deepEqual([...at].sort((a, b) => a - b), at, "the teasers are out of the loop's order");
    // The step names are the loop's own words, so the loop reads as their contents.
    for (const step of ["We build your website", "Our AI receptionist answers", "You win more customers", "More customers, more reviews"])
        assert.ok(loop.includes(step) && teasers.includes(step), step);
    // The text in the teaser (and on /crm's phone) is the first two lines of the real post-call
    // text, so it can never read nicer than the real one.
    assert.match(teasers, /TEXT_PREVIEW\.title[\s\S]*TEXT_PREVIEW\.line/);
    const lands = read("app/components/home/LeadLands.tsx");
    const real = callBriefBodyV2({ callerName: "Dave Kowalski", priority: "emergency" }, null).split("\n");
    assert.equal(real[0], "New call lead in your portal");
    assert.match(lands, /title: "New call lead in your portal", line: `Name: \$\{DEMO_LEAD\.name\}`/);
    assert.equal(real[1], "Name: Dave Kowalski");
    // The search is a sourced one.
    const sourced = new Set([
        ...HVAC_SEARCHES.map((s) => s.search),
        ...Object.values(TRADE_SEARCHES).flatMap((t) => t.searches.map((s) => s.search)),
    ]);
    for (const s of [...SEARCHES_FIRST, ...SEARCHES_NEXT]) assert.ok(sourced.has(s.text), s.text);
});

test("3 · the teasers' visuals: no cards, no pills, and each one moves (Xander, 5 Dec 2026)", () => {
    // The pills came off all three.
    assert.doesNotMatch(teasers, /hp-tz-tags|<Tags\b/);
    assert.doesNotMatch(css, /\.hp-tz-tags/);
    // No card behind a visual.
    const art = css.match(/\.hp-tz-art \{[^}]*\}/)[0];
    assert.doesNotMatch(art, /border|background/);
    // Website: one search bar, changing through the sourced searches.
    assert.ok(teasers.includes("<TeaserSearch />"));
    says(teaserSearch, ["What they're searching for"], "TeaserSearch");
    assert.match(teaserSearch, /const ALL = \[\.\.\.SEARCHES_FIRST, \.\.\.SEARCHES_NEXT\]/);
    // Receptionist: /ai-receptionist's own calls, the caller first, then the answer.
    assert.ok(teasers.includes("<TeaserCall />"));
    says(teaserCall, ["Caller asks", "Receptionist answers"], "TeaserCall");
    assert.match(teaserCall, /RECEPTIONIST_CALLS/);
    assert.match(read("app/ai-receptionist/page.tsx"), /RECEPTIONIST_CALLS/);
    const run = teaserCall.slice(teaserCall.indexOf("const run"));
    assert.ok(run.indexOf('setPhase("ask")') < run.indexOf('setPhase("answer")'), "the caller speaks first");
    for (const c of RECEPTIONIST_CALLS) assert.doesNotMatch(c.caller + c.receptionist, /roof|lawn|HVAC|plumb|detailing|attic/i);
    // Nothing slips: each piece says where it lands, portal first.
    assert.ok(teasers.indexOf("Lands in your portal") < teasers.indexOf("Lands on your phone"));
});

test("the sections that explained the whole system are off the homepage (Xander, 5 Dec 2026)", () => {
    for (const gone of ["<FindOut", "<WebsiteSection", "<ReceptionistSection", "<LeadLands", "What it will never do", "Swipe · six in all"])
        assert.ok(!home.includes(gone), `still on the homepage: ${gone}`);
    assert.ok(!existsSync(fileURLToPath(new URL("../app/components/home/FindOut.tsx", import.meta.url))), "FindOut came back");
});

test("7 · the calculator is 'the year', with today's sum and words", () => {
    says(
        calc,
        [
            "I miss <b>{missedPerWeek}</b> calls a week",
            "My average job is worth <b>{avgJobValueFormatted}</b>",
            "I win back <b>{currentRecovery}%</b> of those leads",
            "Calculate",
            "← Recalculate",
            "Every month adds another {formatDollars(revenueOnTable / 12)}.",
            "Lost to Missed Calls",
            "Won Back With a Receptionist",
            "per year",
            "of that comes back when every call gets answered. You don't work any harder, you just stop missing them.",
            "Nothing on the table at 100%. Almost nobody is at 100%.",
            'Link href="/contact">Get started →</Link>',
            "How we calculate this",
            "← Back to results",
            "Illustrative estimates only. Actual results vary by market, business model, and execution.",
        ],
        "the calculator",
    );
    for (const m of ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]) assert.ok(calc.includes(`"${m}"`), m);
});

test("9 · the close: four plans, on cream, with Get Started going to /contact", () => {
    // The three points are /pricing's (app/data/every-plan.ts, row F9), and none promises the phone:
    // the $97 Starter has no receptionist and no lead texts.
    assert.match(home, /import \{ EVERY_PLAN \} from "@\/app\/data\/every-plan"/);
    assert.match(home, /EVERY_PLAN\.map/);
    assert.doesNotMatch(home, /It rings you first|One inbox for every lead/);
    says(
        home,
        [
            "One system. One monthly bill.",
            // F10–F12 of the website-plan copy batch (Xander, 24 Nov 2026).
            "Your website, written, built and hosted for you, with every web inquiry in your portal. <strong>Starter catches every web lead.</strong>",
            "Pro",
            "Everything in Starter, plus the AI receptionist. When you can't pick up, it answers, 24/7, and puts the lead in your portal, where you track it from Lead to Won. <strong>Pro answers every missed call.</strong>",
            "Everything in Pro, then it goes to work. Web leads get a call back within about a minute, your calendar keeps every job booked, and you text customers and ask for reviews from your business number. <strong>Growth works them like a team would.</strong>",
            "Two or three sites, each with its own receptionist and phone number, all feeding one portal. One monthly bill.",
            "Get started.",
            "Contact us now.",
            "Need to hear it first?",
            "Call the demo.",
            '<Link href="/contact" className="btn primary lg"> Get Started </Link>',
            "View plans + pricing",
        ],
        "the close",
    );
    // Prices come from Schedule A, never typed in.
    assert.match(home, /WEBSITE_PLAN\.monthlyPrice/);
    assert.match(home, /SCHEDULES\.starter\.monthlyPrice/);
    assert.match(home, /SCHEDULES\.growth\.monthlyPrice/);
    assert.match(home, /SCHEDULES\.enterprise\.monthlyPrice/);
});

test("every Get Started on the site goes to /contact, and the drawer is gone", () => {
    assert.ok(!existsSync(fileURLToPath(new URL("../app/components/home/LeadPanel.tsx", import.meta.url))), "the drawer is back");
    const files = (dir) =>
        readdirSync(fileURLToPath(new URL(`../${dir}`, import.meta.url)), { withFileTypes: true }).flatMap((e) =>
            e.isDirectory() ? files(`${dir}/${e.name}`) : /\.tsx?$/.test(e.name) ? [`${dir}/${e.name}`] : [],
        );
    for (const f of files("app")) assert.doesNotMatch(read(f), /LeadPanel|onOpenForm/, f);
    assert.match(read("app/components/home/ClosingAsk.tsx"), /<Link href="\/contact"[^>]*>\s*Get Started\s*<\/Link>/);
    assert.match(read("app/components/hvac/HvacStart.tsx"), /<Link href="\/contact"[^>]*>\s*Get started\s*<\/Link>/);
});

test("no state is named on the homepage (Xander, 19 Nov 2026)", () => {
    for (const src of [home, loop, teasers, calc, hero, read("app/data/home-find-out.ts")])
        assert.doesNotMatch(src, /Florida|Georgia|Alabama/);
});

test("the homepage styles: centred heads, coral closes, and what a phone leaves out", () => {
    assert.match(css, /\.home-em \{[^}]*color: var\(--accent-2\);[^}]*white-space: nowrap;/);
    assert.match(css, /\.home-head \{[^}]*text-align: center;/);
    assert.match(css, /@media \(max-width: 800px\) \{[\s\S]*?\.hp-m-cut \{ display: none; \}/);
    // Everything that moves is behind reduced motion.
    for (const anim of ["hp-speak", "hp-lamp", "hp-buzz", "hp-ring", "hp-pulse", "hp-arrive", "hp-loop-lit", "hp-loop-bob"])
        assert.match(css, new RegExp(`prefers-reduced-motion: no-preference\\) \\{[^@]*animation: ${anim}`), anim);
});
