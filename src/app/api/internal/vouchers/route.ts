import { timingSafeEqual } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { processVoucherQueue } from '@/lib/keepsakes/fulfilment';
import { createServiceClient } from '@/lib/supabase/server';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
function authorised(request: NextRequest) {
  const secret = process.env.VOUCHER_RETRY_SECRET;
  if (!secret || secret.length < 32) return false;
  const provided = Buffer.from(request.headers.get('authorization') ?? '');
  const expected = Buffer.from(`Bearer ${secret}`);
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}
export async function POST(request: NextRequest) {
  if (!authorised(request)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  try {
    const result = await processVoucherQueue();
    const { error } = await createServiceClient().from('keepsake_voucher_worker').upsert({ id: 1, last_success_at: new Date().toISOString() });
    if (error) throw new Error('Worker heartbeat failed');
    return NextResponse.json(result);
  }
  catch { return NextResponse.json({ error: 'Voucher retry failed' }, { status: 503 }); }
}
export async function GET(request: NextRequest) {
  if (!authorised(request)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  try {
    const db = createServiceClient();
    const [heartbeat, health] = await Promise.all([
      db.from('keepsake_voucher_worker').select('last_success_at').eq('id', 1).maybeSingle(),
      db.rpc('keepsake_voucher_health').single(),
    ]);
    const counts = health.data as { attention: number; overdue: number; undelivered: number } | null;
    const lastRun = Date.parse(heartbeat.data?.last_success_at ?? '');
    if (heartbeat.error || health.error || !counts) throw new Error('Health unavailable');
    const workerFresh = Number.isFinite(lastRun) && Date.now() - lastRun <= 15 * 60_000 && lastRun <= Date.now() + 60_000;
    const healthy = workerFresh && counts.attention === 0 && counts.overdue === 0 && counts.undelivered === 0;
    return NextResponse.json({ healthy, workerFresh, ...counts }, { status: healthy ? 200 : 503 });
  } catch { return NextResponse.json({ healthy: false }, { status: 503 }); }
}
