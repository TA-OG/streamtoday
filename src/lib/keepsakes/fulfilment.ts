import { Resend } from 'resend';
import type Stripe from 'stripe';
import { getStripe } from '@/lib/stripe/server';
import { STRIPE_PRICES } from '@/lib/stripe/config';
import { createServiceClient } from '@/lib/supabase/server';
import { VOUCHER_PACKAGES, emailKey, escapeHtml, isVoucherKey, validateVoucherPayment, voucherModeMatches, type PaidVoucher } from './voucher-policy';

type VoucherRow = PaidVoucher & { code: string; expires_at: string; claim_token: string; attempt_count: number };

function expiry(purchased: string): string {
  const date = new Date(purchased);
  const day = date.getUTCDate();
  date.setUTCDate(1); date.setUTCFullYear(date.getUTCFullYear() + 1);
  const last = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
  date.setUTCDate(Math.min(day, last));
  return date.toISOString();
}

export async function enqueueVoucher(session: Stripe.Checkout.Session, eventCreated: number): Promise<void> {
  const lines = await getStripe().checkout.sessions.listLineItems(session.id, { limit: 2 });
  const key = session.metadata?.priceKey;
  const payment = validateVoucherPayment({ eventCreated, id: session.id, mode: session.mode,
    status: session.status, payment_status: session.payment_status, currency: session.currency,
    amount_total: session.amount_total, metadata: session.metadata,
    payment_intent: typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id ?? null,
    email: session.customer_details?.email ?? session.customer_email ?? null,
    priceId: lines.data[0]?.price?.id ?? null, quantity: lines.data[0]?.quantity ?? null,
    expectedPrice: isVoucherKey(key) ? STRIPE_PRICES[key] : undefined,
    lineCount: lines.has_more ? 2 : lines.data.length });
  const db = createServiceClient();
  const { error } = await db.from('keepsake_vouchers').upsert({ ...payment, expires_at: expiry(payment.purchased_at) }, {
    onConflict: 'stripe_session_id', ignoreDuplicates: true,
  });
  if (error) throw new Error('Voucher ledger insert failed');
  const { data: recorded, error: readError } = await db.from('keepsake_vouchers')
    .select('stripe_payment_intent_id,package_key,amount_pence,buyer_email').eq('stripe_session_id', payment.stripe_session_id).single();
  if (readError || !recorded || recorded.stripe_payment_intent_id !== payment.stripe_payment_intent_id ||
      recorded.package_key !== payment.package_key || recorded.amount_pence !== payment.amount_pence || recorded.buyer_email !== payment.buyer_email) {
    throw new Error('Voucher ledger consistency check failed');
  }
}

async function settle(row: VoucherRow, patch: Record<string, unknown>) {
  const db = createServiceClient();
  const { data, error } = await db.from('keepsake_vouchers').update(patch)
    .eq('stripe_session_id', row.stripe_session_id).eq('claim_token', row.claim_token)
    .eq('state', 'sending').select('stripe_session_id');
  if (error || data?.length !== 1) throw new Error('Voucher claim settlement failed');
}

export async function processVoucherQueue(sessionId?: string): Promise<{ accepted: number; pending: number; attention: number }> {
  const db = createServiceClient();
  const { data, error } = await db.rpc('claim_keepsake_vouchers', { p_session_id: sessionId ?? null, p_limit: 1 });
  if (error) throw new Error('Voucher queue unavailable');
  const summary = { accepted: 0, pending: 0, attention: 0 };
  for (const row of (data ?? []) as VoucherRow[]) {
    try {
      // Recheck actual Stripe payment before any delivery, including a retry.
      const intent = await getStripe().paymentIntents.retrieve(row.stripe_payment_intent_id, { expand: ['latest_charge'] });
      const charge = intent.latest_charge;
      if (!voucherModeMatches(process.env, intent.livemode) || intent.status !== 'succeeded' || intent.currency !== 'gbp' || intent.amount_received !== row.amount_pence ||
          !charge || typeof charge === 'string' || charge.refunded || charge.amount_refunded > 0 || charge.disputed) {
        await settle(row, { state: 'needs_attention', claim_token: null, last_error: 'Payment requires verification before delivery' });
        summary.attention++; continue;
      }
      if (!process.env.RESEND_API_KEY) throw new Error('Email configuration unavailable');
      const pkg = VOUCHER_PACKAGES[row.package_key];
      const expiration = new Intl.DateTimeFormat('en-GB', { dateStyle: 'long', timeZone: 'UTC' }).format(new Date(row.expires_at));
      const reference = row.code.toUpperCase();
      const subject = `Your StreamTODAY ${pkg.name}`;
      const plain = `${pkg.name}\nTwo-hour family keepsake recording, up to ${pkg.people} people.\nVoucher: ${reference}\nValid until ${expiration}. Transferable; redeem once. Contact hello@streamtoday.co.uk or +44 7763 741309 to arrange your session.\n20 Fletcher Gate, Nottingham NG1 2FZ. Please keep the reference private. This email is your printable gift card.`;
      const html = `<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;border:2px solid #252525;padding:32px"><p style="font-weight:bold;color:#bf2929">STREAMTODAY STUDIOS</p><h1>${escapeHtml(pkg.name)}</h1><p>Two-hour family keepsake recording • up to ${pkg.people} people</p><p>Gift voucher reference</p><p style="font-size:17px;word-break:break-all;font-family:monospace">${escapeHtml(reference)}</p><p>Valid until ${escapeHtml(expiration)}. Transferable; redeem once.</p><p>Contact <a href="mailto:hello@streamtoday.co.uk">hello@streamtoday.co.uk</a> or +44 7763 741309 to arrange the session. 20 Fletcher Gate, Nottingham NG1 2FZ.</p><p>Print this card or forward it to the recipient. Please keep the reference private.</p></div>`;
      // The reference and email content are immutable per purchased session. Provider dedupes retries for 24h.
      const result = await new Resend(process.env.RESEND_API_KEY).emails.send({
        from: 'StreamTODAY Studios <hello@streamtoday.co.uk>', to: row.buyer_email, subject, html, text: plain,
        tags: [{ name: 'product', value: 'streamtoday_keepsake_voucher' }, { name: 'checkout_session', value: row.stripe_session_id }],
      }, { idempotencyKey: emailKey(row.stripe_session_id) });
      if (result.error || !result.data?.id) throw new Error('Email provider did not accept delivery');
      await settle(row, { state: 'accepted', claim_token: null, provider_email_id: result.data.id, accepted_at: new Date().toISOString(), last_error: null });
      summary.accepted++;
    } catch {
      // If provider accepted but settlement failed, same key and immutable payload make retry safe within the window.
      // Never log buyer email, code or raw provider error.
      await settle(row, { state: 'pending', claim_token: null, last_error: 'Delivery attempt failed or outcome uncertain',
        next_attempt_at: new Date(Date.now() + Math.min(60, 2 ** row.attempt_count) * 60_000).toISOString() });
      summary.pending++;
    }
  }
  return summary;
}
