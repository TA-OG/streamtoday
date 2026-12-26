import { NextRequest, NextResponse } from 'next/server';
import { Resend, type WebhookEventPayload } from 'resend';
import { createServiceClient } from '@/lib/supabase/server';
export const runtime = 'nodejs';
const acceptedTypes = ['email.delivered','email.bounced','email.failed','email.suppressed','email.complained','email.delivery_delayed'] as const;
export async function POST(request: NextRequest) {
  const key = process.env.RESEND_API_KEY;
  const secret = process.env.RESEND_VOUCHER_WEBHOOK_SECRET;
  if (!key || !secret) return NextResponse.json({ error: 'Webhook unavailable' }, { status: 503 });
  const id = request.headers.get('svix-id') ?? '';
  let event: WebhookEventPayload;
  try {
    event = new Resend(key).webhooks.verify({ payload: await request.text(), headers: {
      id, timestamp: request.headers.get('svix-timestamp') ?? '', signature: request.headers.get('svix-signature') ?? '',
    }, webhookSecret: secret });
  } catch { return NextResponse.json({ error: 'Invalid signature' }, { status: 400 }); }
  if (!(acceptedTypes as readonly string[]).includes(event.type) || !('tags' in event.data) ||
      event.data.tags?.product !== 'streamtoday_keepsake_voucher' || !('email_id' in event.data)) return NextResponse.json({ received: true });
  const sessionId = event.data.tags.checkout_session;
  if (!sessionId || !id || !event.data.email_id || !Number.isFinite(Date.parse(event.created_at))) return NextResponse.json({ error: 'Invalid voucher event' }, { status: 400 });
  try {
    const db = createServiceClient();
    const { data: row, error: lookupError } = await db.from('keepsake_vouchers').select('provider_email_id,buyer_email').eq('stripe_session_id', sessionId).maybeSingle();
    if (lookupError || !row) throw new Error('Voucher ledger unavailable');
    if (!('to' in event.data) || !event.data.to.some(email => email.toLowerCase() === row.buyer_email.toLowerCase()) ||
        (row.provider_email_id && row.provider_email_id !== event.data.email_id)) {
      console.error('Voucher delivery correlation requires review');
      return NextResponse.json({ error: 'Voucher event mismatch' }, { status: 503 });
    }
    const { error } = await db.from('keepsake_voucher_delivery_events').upsert({ event_id: id,
      stripe_session_id: sessionId, provider_email_id: event.data.email_id,
      event_type: event.type, event_at: event.created_at }, { onConflict: 'event_id', ignoreDuplicates: true });
    if (error) throw new Error('Voucher delivery event persistence failed');
    return NextResponse.json({ received: true });
  } catch { return NextResponse.json({ error: 'Voucher delivery event persistence failed' }, { status: 503 }); }
}
