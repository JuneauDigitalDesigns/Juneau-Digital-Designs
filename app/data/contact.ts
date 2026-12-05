/**
 * How to reach Juneau Digital Designs, as the footer's Contact section shows it (Xander,
 * 2026-11-12).
 *
 * The footer was the only place it appeared until 19 Nov 2026, when Xander asked for it in the
 * nav bar too, as a button that dials. Both read it from here, so the number exists once.
 *
 * Not to be confused with `DEMO_TEL` in ./demo-line.ts, which is a different number doing a
 * different job: that one rings the demo AI receptionist so a prospect can hear it. The page
 * asks use the demo line; the nav and the footer use this one.
 *
 * Since the agency receptionist went live (agency-receptionist, Nov 2026) this is JDD's own
 * business line (Twilio +16893887761): it rings Xander's cell first and, on no-answer, hands
 * the caller to JDD's own AI receptionist. The cell it forwards to is CLIENT_FORWARD_PHONE in
 * env, the same number this slot used to advertise directly.
 *
 * Typed clean. The number as first pasted carried an invisible U+202C character, which can
 * break a `tel:` link and rides along when a visitor copies the number. `test/footer-contact`
 * refuses any invisible character here.
 */
export const CONTACT = {
    phoneDisplay: "(689) 388-7761",
    phoneHref: "tel:+16893887761",
    email: "support@juneaudigitaldesigns.com",
    emailHref: "mailto:support@juneaudigitaldesigns.com",
};

/**
 * The agency's own business profiles, shown as icons in the footer and listed as the
 * Organization's `sameAs` (Xander, 25 Nov 2026). Google first, as on the client templates.
 * The logos are the ones Xander supplied, resized to 96px for a 28px icon.
 */
export const PROFILES = [
    { kind: "google", name: "Google", href: "https://share.google/ZvdenHpUf72HhHG74", icon: "/profiles/google.webp", width: 94, height: 96 },
    { kind: "facebook", name: "Facebook", href: "https://www.facebook.com/profile.php?id=61597061243520", icon: "/profiles/facebook.webp", width: 96, height: 96 },
    { kind: "instagram", name: "Instagram", href: "https://www.instagram.com/juneaudigitaldesigns/", icon: "/profiles/instagram.png", width: 96, height: 96 },
] as const;
