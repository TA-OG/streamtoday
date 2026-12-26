import { NextRequest, NextResponse } from "next/server";
import { getStripe } from "@/lib/stripe/server";
import { STRIPE_PRICES, type PriceKey } from "@/lib/stripe/config";
import { isVoucherKey, voucherSalesEnabled } from "@/lib/keepsakes/voucher-policy";
import { createServiceClient } from "@/lib/supabase/server";

export async function POST(request: NextRequest) {
  let voucherRequest = false;
  try {
    const body = await request.json();
    const { priceKey, email, name } = body;

    if (typeof priceKey !== "string" || !Object.prototype.hasOwnProperty.call(STRIPE_PRICES, priceKey)) {
      return NextResponse.json(
        { error: "Invalid price key" },
        { status: 400 }
      );
    }

    const priceId = STRIPE_PRICES[priceKey as PriceKey];
    const isVoucher = isVoucherKey(priceKey);
    voucherRequest = isVoucher;
    if (isVoucher) {
      const unavailable = () => NextResponse.json({ error: "Voucher checkout temporarily unavailable", code: "VOUCHER_UNAVAILABLE" }, { status: 503 });
      if (!voucherSalesEnabled(process.env)) return unavailable();
      const db = createServiceClient();
      const [heartbeat, health] = await Promise.all([
        db.from("keepsake_voucher_worker").select("last_success_at").eq("id", 1).maybeSingle(),
        db.rpc("keepsake_voucher_health").single(),
      ]);
      const lastRun = Date.parse(heartbeat.data?.last_success_at ?? "");
      const counts = health.data as { attention: number; overdue: number; undelivered: number } | null;
      if (heartbeat.error || health.error || !counts || counts.attention !== 0 || counts.overdue !== 0 || counts.undelivered !== 0 || !Number.isFinite(lastRun) ||
          Date.now() - lastRun > 15 * 60_000 || lastRun > Date.now() + 60_000) return unavailable();
    }

    const session = await getStripe().checkout.sessions.create({
      line_items: [
        {
          price: priceId,
          quantity: 1,
        },
      ],
      mode: "payment",
      success_url: `${process.env.NEXT_PUBLIC_SITE_URL || "https://streamtoday.co.uk"}${isVoucher ? "/keepsakes/voucher/success" : "/keepsakes/success"}?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${process.env.NEXT_PUBLIC_SITE_URL || "https://streamtoday.co.uk"}/keepsakes/cancel`,
      customer_email: email || undefined,
      metadata: {
        priceKey,
        customerName: name || "",
        type: isVoucher ? "gift_voucher" : "session_booking",
      },
      ...(isVoucher && {
        custom_fields: [
          {
            key: "recipient_name",
            label: { type: "custom", custom: "Recipient name (optional)" },
            type: "text",
            optional: true,
          },
          {
            key: "gift_message",
            label: { type: "custom", custom: "Gift message (optional)" },
            type: "text",
            optional: true,
          },
        ],
      }),
    });

    return NextResponse.json({ url: session.url }, { status: 200 });
  } catch (error) {
    if (voucherRequest) {
      console.error("Voucher checkout unavailable");
      return NextResponse.json({ error: "Voucher checkout temporarily unavailable", code: "VOUCHER_UNAVAILABLE" }, { status: 503 });
    }
    console.error("Checkout error:", error);
    const stripeError = error as { type?: string; param?: string; statusCode?: number };
    const code = !process.env.STRIPE_STREAMTODAY_KEY
      ? "STRIPE_NOT_CONFIGURED"
      : stripeError.type === "StripeInvalidRequestError"
        ? `STRIPE_INVALID_${stripeError.param || "REQUEST"}`
        : stripeError.type === "StripeAuthenticationError"
          ? "STRIPE_AUTH_FAILED"
          : "CHECKOUT_UNAVAILABLE";
    return NextResponse.json(
      { error: "Failed to create checkout session", code },
      { status: 500 }
    );
  }
}
