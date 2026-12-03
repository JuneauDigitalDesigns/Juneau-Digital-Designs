import { NextResponse } from "next/server";
import { authorizeOps } from "@/app/lib/ops-auth";
import { getOrder } from "@/app/lib/operator-orders";
import { startTrialForOrder, TrialBillingError } from "@/app/lib/trial-billing";

export const runtime = "nodejs";

/**
 * "Start trial billing" (14-day free trial, 2026-12-03): create a trial site's subscription when
 * it couldn't be created as the client submitted their onboarding form. The trial starts at that
 * recorded submission, never at the retry. Idempotent: a trial already started is returned as is.
 */
export async function POST(request: Request, ctx: { params: Promise<{ id: string }> }) {
    const gate = authorizeOps(request, "OPS_ORDERS_SECRET", "ops/orders");
    if (gate) return gate;

    const { id } = await ctx.params;
    const order = await getOrder(id);
    if (!order) return NextResponse.json({ error: "No such order." }, { status: 404 });
    try {
        return NextResponse.json({ ok: true, order, trial: await startTrialForOrder(order) });
    } catch (e) {
        if (e instanceof TrialBillingError) return NextResponse.json({ error: e.message, code: e.code, order }, { status: 409 });
        console.error("[ops/orders] start trial failed", id, e);
        return NextResponse.json({ error: "Couldn't reach Stripe. Try again: it won't start the trial twice." }, { status: 502 });
    }
}
