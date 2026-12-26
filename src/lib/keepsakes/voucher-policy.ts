export const VOUCHER_PACKAGES = {
  voucher_family_circle: { amount: 15000, name: 'Family Circle Voucher', people: 4 },
  voucher_extended_family: { amount: 22500, name: 'Extended Family Voucher', people: 6 },
} as const;
export type VoucherKey = keyof typeof VOUCHER_PACKAGES;

export function isVoucherKey(value: unknown): value is VoucherKey {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(VOUCHER_PACKAGES, value);
}

export function voucherModeMatches(env: Record<string, string | undefined>, live: boolean): boolean {
  const mode = live ? 'live' : 'test';
  const key = env.STRIPE_STREAMTODAY_KEY ?? '';
  return env.KEEPSAKE_VOUCHER_MODE === mode && (key.startsWith(`sk_${mode}_`) || key.startsWith(`rk_${mode}_`));
}

export function validCutover(env: Record<string, string | undefined>): number | null {
  const ms = Date.parse(env.KEEPSAKE_VOUCHER_CUTOVER_AT ?? '');
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

export function voucherSalesEnabled(env: Record<string, string | undefined>): boolean {
  // Deliberately disabled until an operator has verified the complete staging flow.
  return env.KEEPSAKE_VOUCHERS_ENABLED === 'true' &&
    voucherModeMatches(env, env.KEEPSAKE_VOUCHER_MODE === 'live') && validCutover(env) !== null && validCutover(env)! <= Date.now() && Boolean(env.RESEND_API_KEY && env.RESEND_VOUCHER_WEBHOOK_SECRET &&
    (env.VOUCHER_RETRY_SECRET?.length ?? 0) >= 32 && env.STRIPE_WEBHOOK_SECRET && env.STRIPE_STREAMTODAY_KEY &&
    env.NEXT_PUBLIC_SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY);
}

export type PaidVoucher = {
  stripe_session_id: string;
  stripe_payment_intent_id: string;
  package_key: VoucherKey;
  amount_pence: number;
  buyer_email: string;
  purchased_at: string;
};

export function validateVoucherPayment(input: {
  eventCreated: number; id: string; mode: string | null; status: string | null;
  payment_status: string; currency: string | null; amount_total: number | null;
  metadata?: Record<string, string> | null; payment_intent: string | null;
  email: string | null; priceId: string | null; quantity: number | null;
  expectedPrice: string | undefined; lineCount: number;
}): PaidVoucher {
  const key = input.metadata?.priceKey;
  if (!isVoucherKey(key) || input.metadata?.type !== 'gift_voucher' ||
      input.mode !== 'payment' || input.status !== 'complete' || input.payment_status !== 'paid' ||
      input.currency !== 'gbp' || input.amount_total !== VOUCHER_PACKAGES[key].amount ||
      !input.expectedPrice || input.priceId !== input.expectedPrice || input.quantity !== 1 || input.lineCount !== 1 ||
      !input.id.startsWith('cs_') || !input.payment_intent?.startsWith('pi_') ||
      !input.email || input.email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.email) ||
      !Number.isSafeInteger(input.eventCreated) || input.eventCreated <= 0) {
    throw new Error('Voucher payment requires reconciliation');
  }
  return { stripe_session_id: input.id, stripe_payment_intent_id: input.payment_intent,
    package_key: key, amount_pence: input.amount_total, buyer_email: input.email,
    purchased_at: new Date(input.eventCreated * 1000).toISOString() };
}

export function emailKey(sessionId: string): string { return `keepsake-voucher/${sessionId}`; }
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!);
}
