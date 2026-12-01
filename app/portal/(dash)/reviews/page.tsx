import ReviewsSection, { type ReviewFeedbackView } from "@/app/components/portal/ReviewsSection";
import PortalNoAccess from "@/app/components/portal/PortalNoAccess";
import { currentSiteContext } from "@/app/lib/portal-dashboard";
import { accountScope } from "@/app/lib/portal-kv";
import { listFeedback } from "@/app/lib/review-feedback";

export const dynamic = "force-dynamic";

/**
 * The Reviews tab: private feedback from the client's review funnel.
 *
 * Ungated — every tier gets the public `/review` page, so every client can receive feedback. The
 * site is resolved the way the Inbox resolves it; the account scope and slug come from the server
 * context (never the URL beyond the validated `?site=`), and the records are read here so the
 * list component stays a thin renderer.
 */
export default async function ReviewsPage({
    searchParams,
}: {
    searchParams: Promise<{ site?: string }>;
}) {
    // See calls/page.tsx: a resolution failure is not a missing URL, so this is the no-access
    // page rather than a 404.
    const ctx = await currentSiteContext(searchParams);
    if (!ctx) return <PortalNoAccess />;

    const acct = accountScope(ctx.account.email);
    const feedback = await listFeedback(acct, ctx.props.slug).catch((e) => {
        console.error(`[portal/reviews] feedback read failed for ${ctx.props.slug}`, e);
        return [];
    });

    const items: ReviewFeedbackView[] = feedback.map((f) => ({
        feedbackId: f.feedbackId,
        stars: f.stars,
        message: f.message,
        name: f.name,
        contact: f.contact,
        createdAt: f.createdAt,
        readAt: f.readAt ?? null,
    }));

    return <ReviewsSection key={ctx.props.slug} items={items} slug={ctx.props.slug} />;
}
