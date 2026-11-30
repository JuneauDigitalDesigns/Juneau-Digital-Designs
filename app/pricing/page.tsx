import type { Metadata } from "next";
import PricingPageClient from "../components/pricing/pricingpageclient";
import JsonLd from "../components/JsonLd";
import { PRICING_DESCRIPTION, pageMetadata, plansJsonLd } from "@/app/lib/site-seo";
import { ownerLeadAlertsEnabled } from "@/app/lib/owner-text-campaign";
import { getPlan, monthlyPriceIdFor } from "@/app/lib/plans";

export const metadata: Metadata = pageMetadata("/pricing", "Pricing | Juneau Digital Designs", PRICING_DESCRIPTION);

/**
 * Does the $97 website Starter have a Stripe monthly price to sell against?
 *
 * F14: its button is the inactive "Coming soon" until the checkout exists, then the live
 * "Get started". "Exists" means `/api/checkout` would actually open a Session — it reads the same
 * `getPlan`/`monthlyPriceIdFor` and refuses with a 400 when the price env is unset. Reading it
 * here keeps the two in step: the button goes live exactly when, and only when, the sale can
 * complete. The website plan is new-signings only, so nothing else turns this on.
 */
function websiteCheckoutReady(): boolean {
    const cfg = getPlan("website");
    return Boolean(cfg && monthlyPriceIdFor(cfg));
}

export default function PricingPage() {
    /* The new-lead text is promised only while the campaign that sends it is live
       (OWNER_TEXT_CAMPAIGN=v2). The page is static, so it reads the switch at build time:
       flipping the campaign takes a redeploy to reach this card, as it does for the Terms. The
       website Starter's checkout readiness is read the same way, from the Stripe price env. */
    return (
        <>
            <JsonLd data={plansJsonLd()} />
            <PricingPageClient leadTextsLive={ownerLeadAlertsEnabled()} websiteCheckoutReady={websiteCheckoutReady()} />
        </>
    );
}
