import "server-only";
import { createHash } from "node:crypto";
import type { PlanSlug } from "../agreement-types";
import type { BillingPeriod } from "../plans";
import { getSchedule, TERMS_VERSION, WEB_ONLY_SCHEDULE } from "./index";

/**
 * The lines an operator reads aloud on a sales call before ticking "Client verbally agreed".
 *
 * Built from Schedule A at runtime — prices, onboarding fee, included minutes — never typed
 * here, so it cannot quote a price the contract has moved past. The terms text itself is owned
 * elsewhere and is not touched by this file: when it changes, `TERMS_VERSION` and the schedule
 * change with it, and this script simply becomes a new version with a new hash.
 *
 * The hash is stored on the agreement as the record of exactly which words were read. The
 * console sends back the hash it displayed, and acceptance is refused if it no longer matches,
 * so a price change between showing the script and accepting it cannot slip through.
 *
 * No em-dashes in any line: these are spoken (house rule for copy a client hears).
 */
export interface CallScript {
  version: string;
  hash: string;
  /** Spoken before the recording starts. */
  recordingNotice: string;
  /** The first thing said once it is running, so the consent is on the recording itself. */
  recordingOpener: string;
  lines: string[];
}

// Approved word for word by Xander, 2026-11-09. Part of the hash below: an acceptance has to
// prove the client was told, not only that the terms were read.
const RECORDING_NOTICE = "This part of our call is recorded to keep a record of these terms. Is that okay with you?";
const RECORDING_OPENER = "We're now recording. You're okay with that?";

/**
 * Bump whenever the fixed wording changes, including the lines above. The version is how a stored
 * acceptance names the words that were read, so the same version must never mean two scripts.
 * Versions with no revision are the first script, which had no recording lines.
 */
// r3 (Terms of Service v6.0, 2026-11-16): monthly only, "there are no refunds", and "the full
// Terms of Service" (call-script items R1 and R2, approved by Xander).
// r4 (Terms of Service v7.0, 2026-11-24): the first-month refund in line 4, as Xander approved.
const SCRIPT_REVISION = "r4";

export function buildCallScript(
  plan: PlanSlug,
  period: BillingPeriod,
  opts: { webOnly?: boolean; trial?: boolean } = {},
): CallScript {
  const s = opts.webOnly ? WEB_ONLY_SCHEDULE : getSchedule(plan);
  const money = (n: number) => `$${n.toLocaleString("en-US")}`;
  const today = s.monthlyPrice + s.onboardingFee;

  // The 14-day free trial's lines replace the three "today" lines, word for word as Xander
  // approved them on 2026-12-03. Everything before and after is the same script.
  const billing = opts.trial
    ? [
        "You start with a 14-day free trial, and nothing is charged today. The trial starts when you submit your onboarding form and ends 14 days later.",
        `When it ends, we charge your card ${money(today)}: ${money(s.monthlyPrice)} for your first month plus the one-time onboarding fee of ${money(s.onboardingFee)}. After that, you are charged ${money(s.monthlyPrice)} on that date each month until you cancel.`,
        "You can cancel any time before the trial ends, and nothing is charged.",
      ]
    : [
        `There is a one-time onboarding fee of ${money(s.onboardingFee)}, charged today with your first month. That makes ${money(today)} today.`,
        `It renews automatically every month, and you are charged ${money(s.monthlyPrice)} on this date each month until you cancel. There is no minimum term.`,
        "You can cancel any time from your portal or by emailing us. If you cancel within 30 days of today, we refund this first month's fee, but not the onboarding fee. After that, it stops at the end of the period you have already paid for, and there are no refunds.",
      ];

  const lines = [
    `You are signing up for ${s.name}, billed monthly at ${money(s.monthlyPrice)} a month.`,
    ...billing,
    ...(s.callMinutes != null
      ? [
          `Your plan includes ${s.callMinutes.toLocaleString("en-US")} call-minutes a month. Extra minutes are $${(s.overagePerMinute ?? 0).toFixed(2)} each.`,
        ]
      : []),
    "Disputes are handled individually through arbitration, not in court, and the terms limit our liability.",
    "By saying yes, you accept these terms and the full Terms of Service we'll email you. Do you agree?",
  ];

  // A trial script names itself in the version, so a stored acceptance says which words were read.
  const version = `${TERMS_VERSION}-${opts.webOnly ? "web-only" : plan}${opts.trial ? "-trial" : ""}-${period}-${SCRIPT_REVISION}`;
  const hash = createHash("sha256")
    .update([version, RECORDING_NOTICE, RECORDING_OPENER, ...lines].join("\n"), "utf8")
    .digest("hex");
  return { version, hash, recordingNotice: RECORDING_NOTICE, recordingOpener: RECORDING_OPENER, lines };
}
