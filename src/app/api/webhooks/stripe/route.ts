import { NextRequest, NextResponse } from "next/server";
import { getStripe } from "@/lib/stripe/server";
import { createServiceClient } from "@/lib/supabase/server";
import Stripe from "stripe";
import { isVoucherKey, voucherModeMatches, validCutover } from "@/lib/keepsakes/voucher-policy";
import { enqueueVoucher, processVoucherQueue } from "@/lib/keepsakes/fulfilment";

const endpointSecret = process.env.STRIPE_WEBHOOK_SECRET || "";

export async function POST(request: NextRequest) {
  if (!endpointSecret) return NextResponse.json({ error: "Webhook unavailable" }, { status: 503 });
  const payload = await request.text();
  const sig = request.headers.get("stripe-signature") || "";

  let event: Stripe.Event;

  try {
    event = getStripe().webhooks.constructEvent(payload, sig, endpointSecret);
  } catch {
    console.error("Stripe webhook signature verification failed");
    return NextResponse.json({ error: "Invalid signature" }, { status: 400 });
  }

  if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") {
    const session = event.data.object as Stripe.Checkout.Session;
    if (session.metadata?.type === "gift_voucher" || isVoucherKey(session.metadata?.priceKey)) {
      if (event.livemode !== session.livemode || !voucherModeMatches(process.env, session.livemode)) return NextResponse.json({ error: "Voucher environment mismatch" }, { status: 503 });
      const cutover = validCutover(process.env);
      if (cutover === null || session.created * 1000 < cutover) {
        // Never automatically issue vouchers for historical sessions, which could have been fulfilled manually.
        console.error("Historical voucher payment requires reconciliation");
        return NextResponse.json({ error: "Historical voucher requires reconciliation" }, { status: 503 });
      }
      if (session.payment_status !== "paid") return NextResponse.json({ received: true });
      try {
        await enqueueVoucher(session, event.created);
      } catch {
        console.error("Voucher intake failed; Stripe retry required");
        return NextResponse.json({ error: "Voucher intake failed" }, { status: 503 });
      }
      // Once durably queued, transient delivery failures are recovered by the authenticated worker.
      // Return retryable error if queue itself is unavailable; never report email delivery here.
      try { await processVoucherQueue(session.id); }
      catch { return NextResponse.json({ error: "Voucher delivery queue unavailable" }, { status: 503 }); }
      return NextResponse.json({ received: true });
    }
    // Preserve legacy standard-session handling; delayed-payment handling is voucher-only in this slice.
    if (event.type !== "checkout.session.completed") return NextResponse.json({ received: true });

    const supabase = createServiceClient();

    // Store the payment in Supabase
    const { error } = await supabase.from("payments").insert({
      stripe_session_id: session.id,
      stripe_payment_intent_id: session.payment_intent as string,
      amount_total: session.amount_total,
      currency: session.currency,
      customer_email: session.customer_email,
      customer_name: session.metadata?.customerName || null,
      metadata: session.metadata,
      status: "completed",
    });

    if (error) {
      console.error("Supabase insert error:", error);
      return NextResponse.json({ error: "Database error" }, { status: 500 });
    }

  }

  return NextResponse.json({ received: true }, { status: 200 });
}
