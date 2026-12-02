import { normalizeUsPhone } from "./phone.mjs";
import { ALERT_PHONE_UNTICKED_ERROR, alertPhoneProblem } from "./agreement-phone.mjs";
import { consentNamesLeadTexts, textAlertsChoiceError } from "./text-alerts-choice.mjs";
import { isPlanSlug } from "./plan-ids.mjs";

/**
 * The rules a self-serve agreement submission must pass before anything is stored.
 *
 * Plain ESM, out of `/api/agreement/route.ts`, so the test suite (Node 22.0, no TypeScript
 * loader) runs the real rules rather than a copy. The route calls this and nothing else decides
 * whether a submission is acceptable.
 *
 * **Acceptance is a ticked box, not a drawn signature** (Xander, 2026-11-03: "most businesses just
 * use a checkbox saying they've read and agree to the terms of service"). `termsAccepted: true` is
 * required. A drawn signature from a page loaded before this shipped is still accepted, so a
 * client mid-signing across the deploy isn't turned away, and every stored signed agreement
 * stays exactly as valid as it was.
 *
 * The optional SMS opt-in is unchanged and stays separate from acceptance: never required, never
 * implied by the terms box, and refused only when it would record consent pointing at nothing.
 */

const VALID_RECEPTIONIST_MODES = ["forwarded", "published", "declined"];

/** @param {unknown} s @returns {s is string} */
function nonEmpty(s) {
  return typeof s === "string" && s.trim().length > 0;
}

/** @param {unknown} s */
function validEmail(s) {
  return typeof s === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
}

/** @param {unknown} s */
function validTimestamp(s) {
  return typeof s === "string" && !Number.isNaN(Date.parse(s));
}

/** A drawn signature as the pre-clickwrap page sent it. @param {unknown} s */
export function hasDrawnSignature(s) {
  return typeof s === "string" && s.startsWith("data:image/png;base64,");
}

/**
 * Which way this submission accepted the terms, or null if it didn't.
 *
 * @param {{ termsAccepted?: unknown; signatureDataUrl?: unknown }} body
 * @returns {"clickwrap-self" | "drawn-signature" | null}
 */
export function acceptanceMethod(body) {
  if (body.termsAccepted === true) return "clickwrap-self";
  if (hasDrawnSignature(body.signatureDataUrl)) return "drawn-signature";
  return null;
}

/**
 * Returns an error message for the client, or null when the submission may be stored.
 *
 * @param {Record<string, any>} body
 * @returns {string | null}
 */
export function validateAgreementSubmission(body) {
  if (!isPlanSlug(body.plan)) return "Invalid plan";
  if (body.kind && body.kind !== "master" && body.kind !== "addendum") {
    return "Invalid document kind";
  }
  // An addendum with no master to adopt is not an addendum. `/start` always supplies this;
  // its absence means the client reached the signing form some other way.
  if (body.kind === "addendum" && !nonEmpty(body.parentAgreementId)) {
    return "Missing the earlier acceptance this one depends on";
  }
  if (!nonEmpty(body.clientLegalName)) return "Missing client legal name";
  if (!nonEmpty(body.clientEntityType)) return "Missing entity type";
  if (!nonEmpty(body.clientAddress)) return "Missing client address";
  if (!nonEmpty(body.signerName)) return "Missing your name";
  if (!nonEmpty(body.signerTitle)) return "Missing your title";
  if (!validEmail(body.signerEmail)) return "Invalid email";
  if (!acceptanceMethod(body)) {
    return "Please tick the box to agree to the Terms of Service";
  }
  // The scroll gate is enforced in the UI, but a submission that never reached
  // the end of the terms must not be accepted just because it skipped the UI.
  if (!validTimestamp(body.pageOpenedAt)) return "Missing page open timestamp";
  if (!validTimestamp(body.scrollCompletedAt)) {
    return "The terms were not read to the end";
  }
  // Only on a master. The Enterprise master is where the client commits to the site list, so
  // it has to be named there. An addendum adding a site to an existing Enterprise bundle
  // derives its sites from `account.sites` instead — the account record is the truth about
  // what they own by then, and asking them to retype it invites the two to disagree.
  if (body.plan === "enterprise" && body.kind !== "addendum") {
    const sites = (body.additionalSites || []).filter(nonEmpty);
    if (sites.length < 2) return "Enterprise requires at least 2 site names";
  }
  // Phone handling. Captured at signing for a new Starter/Growth purchase, so the welcome
  // email can speak to the client's actual choice and the onboarding form opens prefilled.
  // Skipped for upgrades (the client already has a phone setup) and for Enterprise (the
  // per-site choice is deferred to the onboarding form). The UI enforces this too; the server
  // must not trust it to.
  // A downgrade keeps the phone setup the client already has, so it is skipped there too.
  const needsPhoneChoice =
    !body.upgradeSlug && !body.downgradeSlug && (body.plan === "starter" || body.plan === "growth");
  // Optional: the cover states the period when it is known. Every plan is month to month.
  if (body.billingPeriod && body.billingPeriod !== "monthly") {
    return "Invalid billing period";
  }
  if (body.receptionistMode && !VALID_RECEPTIONIST_MODES.includes(body.receptionistMode)) {
    return "Invalid phone option";
  }
  if (needsPhoneChoice && !body.receptionistMode) {
    return "Please choose how your phone should be handled";
  }
  // The website plan has no phone to set up (D4): no number is bought and nothing is
  // forwarded, so a phone choice on it is a page that offered the wrong form.
  if (body.plan === "website" && body.receptionistMode && body.receptionistMode !== "declined") {
    return "The Starter plan doesn't include a phone setup";
  }
  // Website-only is its own plan since v1.45.0 (D14). A new signing can't choose it as a
  // variant of a receptionist plan; records already made that way are still read.
  if (body.receptionistMode === "declined" && body.plan !== "website") {
    return "Website only is the Starter plan, so please choose Starter instead";
  }
  // Switching the receptionist on is, by definition, not choosing website-only again.
  if (body.receptionistSlug && body.receptionistMode === "declined") {
    return "Please choose how your phone should be handled";
  }
  // Forwarding needs a number to forward from. A choice of "forward" with nothing to forward
  // is not a usable instruction.
  // A complete US number: "555", or a foreign number, can't be forwarded to (2026-11-15).
  if (body.receptionistMode === "forwarded" && !normalizeUsPhone(body.forwardingNumber)) {
    return "A valid number to forward is required";
  }

  // A website-only site produces no calls, so there is nothing to text a summary about.
  // Replaces the old Starter-wide block: since the 2026-10-12 reprice every plan includes the
  // receptionist, and the one case with no calls is the website-only choice, not the tier.
  // Its one text is the new-lead text, which every plan gets since D9's reversal (2026-12-02), so
  // it may consent under wording that names it (v2+). Under v1 there is still nothing to text it.
  const noTexts =
    (body.plan === "website" || body.receptionistMode === "declined") &&
    !consentNamesLeadTexts(body.smsConsentVersion);
  if ((body.smsConsent || body.smsChoice === "yes") && noTexts) {
    return "Text alerts require a receptionist";
  }
  // The two-card choice (`text-alerts-choice.mjs`): Yes needs a complete US number and the
  // registered box ticked; No carries neither. A page loaded before the cards shipped sends no
  // choice, and falls through to the box-and-number rules below, as it was checked before (#137).
  if (body.smsChoice !== undefined && !noTexts) {
    const choiceProblem = textAlertsChoiceError({ choice: body.smsChoice, smsConsent: body.smsConsent, alertPhone: body.alertPhone });
    if (choiceProblem) return choiceProblem;
  }
  // Consent without a reachable number is not consent to anything. Checked in the UI too,
  // but a record claiming permission to text an unparseable string is worse than no record.
  // And a number in the box, ticked or not, is a complete US number: an agreement was accepted
  // with "555" there in Xander's 2026-11-15 test (`agreement-phone.mjs`).
  // `Boolean()`: the route stores consent for any truthy `smsConsent`, so this checks the same.
  const phoneProblem = alertPhoneProblem(Boolean(body.smsConsent), body.alertPhone);
  if (phoneProblem === "consent-needs-number") return "A valid mobile number is required to enable text alerts";
  if (phoneProblem === "invalid-unticked") return ALERT_PHONE_UNTICKED_ERROR;
  return null;
}
