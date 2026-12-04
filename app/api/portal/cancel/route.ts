import { NextResponse } from "next/server";
import { isWebOnly, PLAN_LABELS, upsertSite, type PortalSite } from "@jdd/schema";
import { cancelTrialNow, trialCancelMode } from "@/app/lib/trial-billing";
import { sendOpsNotice } from "@/app/lib/ops-notice";
import { Resend } from "resend";
import { stripe } from "@/app/lib/stripe";
import { resolvePortalRequest } from "@/app/lib/portal-account";
import { saveAccount } from "@/app/lib/account-store";
import { writeCancelSignal, writeSubToSlug } from "@/app/lib/cancel-kv";
import { releaseScheduledChange, subscriptionPeriod } from "@/app/lib/plan-billing";
import { getPlanChange, isPendingPlanChange, savePlanChange } from "@/app/lib/plan-change";
import { dropBillingCache } from "@/app/lib/portal-kv";
import { CANCEL_EMAIL_NOTICE, cancelEmailAccess, cancelEmailFooter, cancelOpsEmail, cancellationCardText } from "@/app/lib/plan-change-copy";
import { quoteFirstMonthRefund, refundFirstMonthAndEnd, type RefundQuote } from "@/app/lib/first-month-refund";
import { brandedEmailHtml } from "@/app/lib/email-template";
import { EMAIL, EMAIL_FONT } from "@/app/lib/email-tokens";
import { SCHEDULES } from "@/app/lib/legal/schedules";
import type { PortalPlan } from "@jdd/schema";

export const runtime = "nodejs";

/** Seconds in one day. */
const DAY_S = 86_400;

/**
 * The first billing period boundary at or after `target` (unix seconds).
 * Steps forward from `current_period_end` by one period at a time.
 */
function firstBoundaryAtOrAfter(
    currentPeriodStart: number,
    currentPeriodEnd: number,
    target: number,
): number {
    const periodDuration = currentPeriodEnd - currentPeriodStart;
    let boundary = currentPeriodEnd;
    while (boundary < target) {
        boundary += periodDuration;
    }
    return boundary;
}

/** Names and emails come from the account record; never put them in HTML raw. */
function escapeHtml(s: string): string {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function formatDate(unixMs: number): string {
    return new Date(unixMs).toLocaleDateString("en-US", {
        year: "numeric",
        month: "long",
        day: "numeric",
        timeZone: "UTC",
    });
}

/** Does this site's plan carry call minutes? Not the website plan, nor a legacy website-only Starter. */
function siteHasMinutes(site: PortalSite): boolean {
    return SCHEDULES[site.plan as PortalPlan]?.callMinutes != null && !isWebOnly(site);
}

/** The subscription behind a site, falling back to its checkout session for older records. */
async function resolveSubscription(site: PortalSite): Promise<{ subscriptionId?: string; customerId?: string }> {
    let subscriptionId = site.stripeSubscriptionId;
    let customerId = site.stripeCustomerId;
    if (!subscriptionId && site.sessionId) {
        // First cancellation for a pre-feature record — resolve via the checkout session.
        try {
            const session = await stripe.checkout.sessions.retrieve(site.sessionId, {
                expand: ["subscription"],
            });
            const sub = session.subscription;
            if (sub && typeof sub === "object" && "id" in sub) {
                subscriptionId = sub.id;
                customerId = typeof session.customer === "string"
                    ? session.customer
                    : (session.customer as { id: string } | null)?.id;
            }
        } catch (e) {
            console.error("[portal/cancel] failed to resolve subscription from session", site.sessionId, e);
        }
    }
    return { subscriptionId, customerId };
}

type CancelMode = "refund" | "period-end" | "trial";

/**
 * The cancel card's data (the contract with the portal UI, 2026-11-24):
 *
 *   { mode, periodEnd, periodEndText, hasMinutes, refund, reason? }
 *
 * `mode: "refund"` means this cancellation takes the first-month refund (Terms v7 §2.2): the
 * plan's first monthly fee back to the card, and the service ending today. `refund` is then
 * `{ amountCents, amountText, windowEndsAt }`, the amount being the first plan-fee line actually
 * paid. Otherwise `refund` is null and `reason` says why. Read live from Stripe every time. The
 * card's words come from `cancellationCardText` with these fields.
 */
export async function GET(request: Request) {
    const ctx = await resolvePortalRequest(request);
    if (!ctx.ok) return ctx.response;
    if (ctx.site.cancelRequestedAt) {
        return NextResponse.json(
            { error: "Cancellation already requested", effectiveAt: ctx.site.cancelEffectiveAt },
            { status: 409 },
        );
    }
    // A free trial not yet charged ends today with nothing charged (Terms, "Free trial").
    try {
        if (await trialCancelMode(ctx.site)) {
            return NextResponse.json({ mode: "trial", periodEnd: null, periodEndText: null, hasMinutes: siteHasMinutes(ctx.site), refund: null });
        }
    } catch (e) {
        console.error("[portal/cancel] trial check failed", ctx.site.slug, e);
        return NextResponse.json({ error: "Could not read your billing. Please contact support." }, { status: 500 });
    }
    const { subscriptionId } = await resolveSubscription(ctx.site);
    if (!subscriptionId) {
        return NextResponse.json({ error: "Could not find a subscription to cancel. Please contact support." }, { status: 400 });
    }
    try {
        const sub = await stripe.subscriptions.retrieve(subscriptionId);
        const period = subscriptionPeriod(sub);
        const quote = await quoteFirstMonthRefund(ctx.account, ctx.site, sub);
        const mode: CancelMode = quote.eligible ? "refund" : "period-end";
        return NextResponse.json({
            mode,
            periodEnd: period ? new Date(period.end * 1000).toISOString() : null,
            periodEndText: period ? formatDate(period.end * 1000) : null,
            hasMinutes: siteHasMinutes(ctx.site),
            refund: quote.eligible
                ? { amountCents: quote.amountCents, amountText: quote.amountText, windowEndsAt: quote.windowEndsAt }
                : null,
            ...(quote.eligible ? {} : { reason: quote.reason }),
        });
    } catch (e) {
        console.error("[portal/cancel] quote failed", subscriptionId, e);
        return NextResponse.json({ error: "Could not read your billing. Please contact support." }, { status: 500 });
    }
}

export async function POST(request: Request) {
    const ctx = await resolvePortalRequest(request);
    if (!ctx.ok) return ctx.response;

    // Any site with a subscription can be cancelled, live or not (Q5, 2026-11-16). A client pays
    // monthly from checkout, so one whose site is still being built is paying too, and this used
    // to refuse every site that wasn't live, leaving email as the only way out. A site with no
    // subscription is refused below, when none resolves.

    // Reject if already cancelled.
    if (ctx.site.cancelRequestedAt) {
        return NextResponse.json(
            {
                error: "Cancellation already requested",
                effectiveAt: ctx.site.cancelEffectiveAt,
            },
            { status: 409 },
        );
    }

    let body: unknown;
    try {
        body = await request.json();
    } catch {
        return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
    }

    if (typeof body !== "object" || body === null) {
        return NextResponse.json({ error: "Bad request" }, { status: 400 });
    }

    const { confirm, expect } = body as Record<string, unknown>;
    const siteName = ctx.site.name ?? ctx.site.slug;

    // The confirm field must match the site's business name (case-insensitive).
    if (typeof confirm !== "string" || confirm.trim().toLowerCase() !== siteName.toLowerCase()) {
        return NextResponse.json({ error: "Business name does not match, so cancellation is blocked" }, { status: 422 });
    }

    // ── A free trial: ends today, nothing charged (2026-12-03) ─────────────────

    let trialMode: Awaited<ReturnType<typeof trialCancelMode>>;
    try {
        trialMode = await trialCancelMode(ctx.site);
    } catch (e) {
        console.error("[portal/cancel] trial check failed", ctx.site.slug, e);
        return NextResponse.json({ error: "Could not read your billing. Please contact support." }, { status: 500 });
    }
    if (trialMode) return cancelTrialSite(ctx, trialMode, expect, siteName);

    // ── Resolve the Stripe subscription ──────────────────────────────────────

    const { subscriptionId, customerId } = await resolveSubscription(ctx.site);

    if (!subscriptionId) {
        return NextResponse.json(
            { error: "Could not find a subscription to cancel. Please contact support." },
            { status: 400 },
        );
    }

    // ── Compute the cancel_at boundary ───────────────────────────────────────

    const plan = ctx.site.plan as PortalPlan;
    /**
     * Zero on every plan since 2026-10-12: month to month, no minimum term.
     *
     * The arithmetic below degenerates correctly rather than needing to change. At 0 the
     * target is now, so `firstBoundaryAtOrAfter` returns the end of the period the client has
     * already paid for, which is exactly the contracted behaviour.
     *
     * The fallback is 0, not 30. A `?? 30` would reintroduce a 30-day notice period for any
     * plan slug this lookup failed to resolve, which is the one direction the mistake is
     * expensive: it would bill a cancelling client for a month the agreement does not entitle
     * us to.
     */
    const noticeDays = SCHEDULES[plan]?.cancellationNoticeDays ?? 0;

    let sub: Awaited<ReturnType<typeof stripe.subscriptions.retrieve>>;
    try {
        sub = await stripe.subscriptions.retrieve(subscriptionId);
    } catch (e) {
        console.error("[portal/cancel] failed to retrieve subscription", subscriptionId, e);
        return NextResponse.json({ error: "Could not retrieve subscription. Please contact support." }, { status: 500 });
    }

    // Refuse rather than guess. This previously read the period through a cast, and once
    // Stripe moved those fields onto the subscription item it silently became `NaN`, which
    // would schedule a cancellation at an unknown date. A notice period is a contract term,
    // so an unresolvable period is an error, not something to default through.
    const period = subscriptionPeriod(sub);
    if (!period) {
        console.error("[portal/cancel] no billing period on subscription", subscriptionId);
        return NextResponse.json(
            { error: "Could not determine your billing period. Please contact support." },
            { status: 500 },
        );
    }

    // ── Which cancellation: the first-month refund, or the period end? ───────
    //
    // Decided here, from Stripe, and checked against what the card showed (`expect`), so the
    // client never gets a different outcome from the one they read: a card that promised a
    // refund, opened on day 29 and sent on day 31, is answered 409 with the mode that applies
    // now, and the card re-reads.
    let quote: RefundQuote;
    try {
        quote = await quoteFirstMonthRefund(ctx.account, ctx.site, sub);
    } catch (e) {
        console.error("[portal/cancel] refund quote failed", subscriptionId, e);
        return NextResponse.json({ error: "Could not read your billing. Please contact support." }, { status: 500 });
    }
    const mode: CancelMode = quote.eligible ? "refund" : "period-end";
    if ((expect === "refund" || expect === "period-end") && expect !== mode) {
        return NextResponse.json(
            { error: "Your cancellation terms have changed since this page loaded. Please review them again.", mode },
            { status: 409 },
        );
    }

    const nowS = Math.floor(Date.now() / 1000);
    const target = nowS + noticeDays * DAY_S;
    let cancelAtS = firstBoundaryAtOrAfter(period.start, period.end, target);
    let refunded: { amountText: string; refundId: string } | null = null;
    let refundedCents = 0;

    // ── Refund the first monthly fee and end today (Terms v7 §2.2, §1.2) ─────

    if (quote.eligible) {
        const result = await refundFirstMonthAndEnd({ account: ctx.account, site: ctx.site, subscription: sub, quote });
        if (!result.ok) {
            return NextResponse.json(
                { error: result.message, code: result.code },
                { status: result.code === "claimed" ? 409 : 502 },
            );
        }
        cancelAtS = Math.floor(result.endedAt / 1000);
        refunded = { amountText: result.amountText, refundId: result.refundId };
        refundedCents = result.amountCents;
        // A downgrade that was waiting for the period end is moot: the subscription has ended.
        // `refundFirstMonthAndEnd` released its Stripe schedule; the request is marked withdrawn.
        const pending = await getPlanChange(ctx.account.email, ctx.site.slug).catch(() => null);
        if (isPendingPlanChange(pending)) await savePlanChange({ ...pending, status: "cancelled" }).catch(() => {});
    } else try {
        // ── Schedule cancellation in Stripe (after the 30 days) ──────────────
        //
        // A downgrade scheduled for the period end is superseded: the subscription now ends
        // then instead. A subscription still attached to a schedule is managed by it, so it is
        // released first, and the pending change is marked withdrawn.
        if (sub.schedule) {
            await releaseScheduledChange(subscriptionId);
            const pending = await getPlanChange(ctx.account.email, ctx.site.slug);
            if (isPendingPlanChange(pending)) await savePlanChange({ ...pending, status: "cancelled" });
        }
        // Q1: Stripe stops billing by itself at the end of the month already paid for. With no
        // notice period (every plan) that boundary IS the period end, so it is set with Stripe's
        // own `cancel_at_period_end`: it can't drift from the real period end by a computed
        // second, and it never prorates. The exit accepts it as well as `cancel_at`. A notice
        // period, if a plan ever had one again, needs a later boundary, which only `cancel_at`
        // can express; that path never prorates either.
        await stripe.subscriptions.update(
            subscriptionId,
            cancelAtS === period.end
                ? { cancel_at_period_end: true }
                : { cancel_at: cancelAtS, proration_behavior: "none" },
        );
    } catch (e) {
        console.error("[portal/cancel] stripe update failed", subscriptionId, e);
        return NextResponse.json({ error: "Failed to schedule cancellation. Please contact support." }, { status: 500 });
    }

    // ── Persist to the account record ────────────────────────────────────────

    const now = Date.now();
    const effectiveAtMs = cancelAtS * 1000;

    /**
     * Every site the subscription pays for ends on that date, not just the one the client
     * cancelled from. On Enterprise one subscription covers every site in the bundle (the card
     * says so), and marking only one left the rest reading live, with no billing behind them and
     * no teardown signal. Starter and Growth have one site per subscription, so this is just
     * that site.
     */
    const ending = ctx.account.sites.filter(
        (s) =>
            s.slug === ctx.site.slug ||
            (ctx.site.plan === "enterprise" && s.plan === "enterprise" && s.stripeSubscriptionId === subscriptionId),
    );

    let accountWithSub = ctx.account;
    for (const s of ending) {
        accountWithSub = upsertSite(accountWithSub, {
            slug: s.slug,
            stripeSubscriptionId: subscriptionId,
            ...(customerId ? { stripeCustomerId: customerId } : {}),
            cancelRequestedAt: now,
            cancelEffectiveAt: effectiveAtMs,
        }, now);
    }
    await saveAccount(accountWithSub);

    // ── Write cancel signal + reverse index ──────────────────────────────────

    for (const s of ending) {
        await writeCancelSignal({
            slug: s.slug,
            siteName: s.name ?? s.slug,
            plan: s.plan,
            accountEmail: ctx.account.email,
            requestedAt: now,
            effectiveAt: effectiveAtMs,
            stripeSubscriptionId: subscriptionId,
        }).catch(() => {});
        await dropBillingCache(ctx.account.email, s.slug);
    }

    await writeSubToSlug(subscriptionId, ctx.site.slug).catch(() => {});

    // ── Notify Xander ────────────────────────────────────────────────────────

    const effectiveDateStr = formatDate(effectiveAtMs);

    const resendKey = process.env.RESEND_API_KEY;
    const toEmail = process.env.QUOTE_TO_EMAIL;
    const fromEmail = process.env.QUOTE_FROM_EMAIL || "onboarding@resend.dev";

    if (resendKey && toEmail) {
        const resend = new Resend(resendKey);

        // §5.8: every site the subscription pays for, and the day Stripe stops billing.
        const ops = cancelOpsEmail({
            business: siteName,
            accountEmail: ctx.account.email,
            sites: ending.map((s) => s.name ?? s.slug),
            plan,
            subscriptionId,
            termEnds: effectiveDateStr,
            requested: formatDate(now),
            ...(refunded ? { refund: `${refunded.amountText} (${refunded.refundId})` } : {}),
        });
        const rowHtml = ops.rows
            .map(
                ([label, value]) => `
                        <tr>
                            <td style="padding:4px 12px 4px 0;color:${EMAIL.fg3};font-size:13px;white-space:nowrap;">${escapeHtml(label)}</td>
                            <td style="padding:4px 0;font-size:13px;color:${EMAIL.ink};">${escapeHtml(value)}</td>
                        </tr>`,
            )
            .join("");
        const opsHtml = brandedEmailHtml({
            title: "Cancellation Request",
            subtitle: `${siteName}, ${PLAN_LABELS[plan]?.name ?? plan} plan`,
            body: `
                <div style="background:${EMAIL.panelInset};border-radius:8px;padding:14px 16px;margin-bottom:16px;">
                    <table cellpadding="0" cellspacing="0" style="width:100%">${rowHtml}
                    </table>
                </div>
                <p style="color:${EMAIL.fg3};font-size:13px;margin:0;">
                    ${escapeHtml(ops.footer)}
                </p>
            `,
        });

        await resend.emails.send({
            from: fromEmail,
            to: [toEmail],
            subject: ops.subject,
            html: opsHtml,
        }).catch((e: unknown) => {
            console.error("[portal/cancel] ops notification failed", e);
        });

        // Client receipt — this is the written notice the MSA requires.
        const clientHtml = brandedEmailHtml({
            title: "Cancellation Confirmed",
            subtitle: siteName,
            body: `
                <p style="margin:0 0 16px;color:${EMAIL.ink};">
                    We have received your cancellation request for <strong>${siteName}</strong>.
                </p>
                <div style="background:${EMAIL.panelInset};border-radius:8px;padding:14px 16px;margin-bottom:16px;">
                    <p style="margin:0 0 8px;font-family:${EMAIL_FONT.display};font-size:15px;font-weight:600;color:${EMAIL.ink};">
                        Your service ends on
                    </p>
                    <p style="margin:0;font-size:24px;font-weight:700;color:${EMAIL.accent2};">
                        ${effectiveDateStr}
                    </p>
                </div>
                <p style="color:${EMAIL.ink};font-size:14px;margin:0 0 12px;">
                    ${cancelEmailAccess({ refund: refunded ? { amount: refunded.amountText } : null, hasMinutes: siteHasMinutes(ctx.site) })}
                </p>
                <p style="color:${EMAIL.fg3};font-size:13px;margin:0;">
                    ${CANCEL_EMAIL_NOTICE}
                </p>
            `,
            // No section number and no notice period: v5.3 has none, and Term is §14 on Starter
            // and Growth but §15 on Enterprise. Wording approved by Xander 2026-11-04.
            footerNote: cancelEmailFooter(new Date().toISOString().slice(0, 10)),
        });

        await resend.emails.send({
            from: fromEmail,
            to: [ctx.account.email],
            subject: `Your cancellation request: ${siteName}`,
            html: clientHtml,
        }).catch((e: unknown) => {
            console.error("[portal/cancel] client receipt failed", e);
        });
    }

    return NextResponse.json({
        ok: true,
        mode,
        effectiveAt: effectiveAtMs,
        effectiveDate: effectiveDateStr,
        // `refunded` / `amountCents` are the shape the portal card reads (agreed with S5).
        refunded: Boolean(refunded),
        ...(refunded ? { refundedAmountText: refunded.amountText, amountCents: refundedCents } : {}),
    });
}

/**
 * Cancel a free trial that hasn't charged (Terms, "Free trial": "If you cancel before your free
 * trial ends, nothing is charged and the Service ends on the day you cancel"). The held onboarding
 * fee is deleted and the subscription cancelled at once; before the onboarding form there is no
 * subscription, only the saved card, so there is nothing in Stripe to stop. The site then carries
 * the same cancellation record and teardown signal as any other cancellation, effective now.
 */
async function cancelTrialSite(
    ctx: Extract<Awaited<ReturnType<typeof resolvePortalRequest>>, { ok: true }>,
    trialMode: "not-started" | "trialing",
    expect: unknown,
    siteName: string,
): Promise<NextResponse> {
    // The card promised a paid cancellation (the trial converted, or the page is stale): re-read.
    if (expect === "refund" || expect === "period-end") {
        return NextResponse.json(
            { error: "Your cancellation terms have changed since this page loaded. Please review them again.", mode: "trial" },
            { status: 409 },
        );
    }
    const subscriptionId = ctx.site.stripeSubscriptionId;
    const customerId = ctx.site.stripeCustomerId ?? ctx.account.stripeCustomerId;
    if (trialMode === "trialing" && subscriptionId) {
        if (!customerId) {
            return NextResponse.json({ error: "Could not find your billing account. Please contact support." }, { status: 500 });
        }
        try {
            await cancelTrialNow(subscriptionId, customerId);
        } catch (e) {
            console.error("[portal/cancel] trial cancel failed", subscriptionId, e);
            return NextResponse.json({ error: "Failed to cancel your trial. Please contact support." }, { status: 500 });
        }
    }

    const now = Date.now();
    await saveAccount(upsertSite(ctx.account, { slug: ctx.site.slug, cancelRequestedAt: now, cancelEffectiveAt: now }, now));
    await writeCancelSignal({
        slug: ctx.site.slug,
        siteName,
        plan: ctx.site.plan,
        accountEmail: ctx.account.email,
        requestedAt: now,
        effectiveAt: now,
        stripeSubscriptionId: subscriptionId ?? "",
    }).catch(() => {});
    if (subscriptionId) await writeSubToSlug(subscriptionId, ctx.site.slug).catch(() => {});
    await dropBillingCache(ctx.account.email, ctx.site.slug);

    const today = formatDate(now);
    await sendOpsNotice(`[JDD] Free trial cancelled: ${siteName}`, [
        `<strong>${escapeHtml(siteName)}</strong> (${escapeHtml(ctx.account.email)}) cancelled their free trial on ${today}. Nothing was charged.`,
        trialMode === "trialing"
            ? `The trial subscription ${escapeHtml(subscriptionId ?? "")} was cancelled and its held onboarding fee deleted.`
            : `They hadn't submitted their onboarding form, so no subscription existed.`,
        `Run the teardown in /manage to release anything provisioned.`,
    ]).catch((e) => console.error("[portal/cancel] trial ops notice failed", e));

    const resendKey = process.env.RESEND_API_KEY;
    if (resendKey) {
        const clientHtml = brandedEmailHtml({
            title: "Cancellation Confirmed",
            subtitle: siteName,
            body: `
                <p style="margin:0 0 16px;color:${EMAIL.ink};">
                    We have received your cancellation request for <strong>${escapeHtml(siteName)}</strong>.
                </p>
                <div style="background:${EMAIL.panelInset};border-radius:8px;padding:14px 16px;margin-bottom:16px;">
                    <p style="margin:0 0 8px;font-family:${EMAIL_FONT.display};font-size:15px;font-weight:600;color:${EMAIL.ink};">
                        Your service ends on
                    </p>
                    <p style="margin:0;font-size:24px;font-weight:700;color:${EMAIL.accent2};">
                        ${today}
                    </p>
                </div>
                <p style="color:${EMAIL.ink};font-size:14px;margin:0 0 12px;">
                    ${cancellationCardText({ periodEnd: today, trial: true })}
                </p>
                <p style="color:${EMAIL.fg3};font-size:13px;margin:0;">
                    ${CANCEL_EMAIL_NOTICE}
                </p>
            `,
            footerNote: cancelEmailFooter(new Date().toISOString().slice(0, 10)),
        });
        await new Resend(resendKey)
            .emails.send({
                from: process.env.QUOTE_FROM_EMAIL || "onboarding@resend.dev",
                to: [ctx.account.email],
                subject: `Your cancellation request: ${siteName}`,
                html: clientHtml,
            })
            .catch((e: unknown) => console.error("[portal/cancel] trial client receipt failed", e));
    }

    return NextResponse.json({ ok: true, mode: "trial", effectiveAt: now, effectiveDate: today, refunded: false });
}
