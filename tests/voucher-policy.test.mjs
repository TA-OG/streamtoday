import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isVoucherKey, voucherSalesEnabled, voucherModeMatches, validateVoucherPayment, emailKey, escapeHtml } from '../src/lib/keepsakes/voucher-policy.ts';
const env = { KEEPSAKE_VOUCHERS_ENABLED: 'true', KEEPSAKE_VOUCHER_MODE: 'test', KEEPSAKE_VOUCHER_CUTOVER_AT: '2026-01-01T00:00:00Z', RESEND_VOUCHER_WEBHOOK_SECRET: 'synthetic', RESEND_API_KEY: 'synthetic', VOUCHER_RETRY_SECRET: 'x'.repeat(32), STRIPE_WEBHOOK_SECRET: 'synthetic', STRIPE_STREAMTODAY_KEY: 'sk_test_synthetic', NEXT_PUBLIC_SUPABASE_URL: 'https://example.invalid', SUPABASE_SERVICE_ROLE_KEY: 'synthetic' };
const base = { eventCreated: 1798300000, id: 'cs_test_synthetic', mode: 'payment', status: 'complete', payment_status: 'paid', currency: 'gbp', amount_total: 15000, metadata: { type: 'gift_voucher', priceKey: 'voucher_family_circle' }, payment_intent: 'pi_test_synthetic', email: 'buyer@example.invalid', priceId: 'price_test_synthetic', quantity: 1, expectedPrice: 'price_test_synthetic', lineCount: 1 };
test('default closed and missing configuration fails closed', () => {
  assert.equal(voucherSalesEnabled({}), false);
  assert.equal(voucherSalesEnabled(env), true);
  for (const key of Object.keys(env)) assert.equal(voucherSalesEnabled({...env,[key]:undefined}),false,key);
  assert.equal(voucherSalesEnabled({...env,VOUCHER_RETRY_SECRET:'short'}),false);
});
test('test and live modes cannot mix', () => {
  assert(voucherModeMatches(env,false)); assert(!voucherModeMatches(env,true));
  assert(!voucherSalesEnabled({...env,KEEPSAKE_VOUCHER_MODE:'live'}));
  assert(voucherSalesEnabled({...env,KEEPSAKE_VOUCHER_MODE:'live',STRIPE_STREAMTODAY_KEY:'rk_live_synthetic'}));
});
test('only two voucher products, reject inherited object properties', () => {
  for(const key of ['voucher_family_circle','voucher_extended_family']) assert(isVoucherKey(key));
  for(const key of ['family_circle','constructor','__proto__','toString',null,{},'']) assert(!isVoucherKey(key));
});
test('valid paid package maps to immutable ledger record', () => {
  assert.deepEqual(validateVoucherPayment(base),{stripe_session_id:base.id,stripe_payment_intent_id:base.payment_intent,package_key:'voucher_family_circle',amount_pence:15000,buyer_email:base.email,purchased_at:new Date(base.eventCreated*1000).toISOString()});
  assert.equal(validateVoucherPayment({...base,amount_total:22500,metadata:{type:'gift_voucher',priceKey:'voucher_extended_family'}}).amount_pence,22500);
});
for (const [name,patch] of Object.entries({unpaid:{payment_status:'unpaid'},noPayment:{payment_status:'no_payment_required'},differentPrice:{priceId:'wrong'},missingExpected:{expectedPrice:undefined},wrongAmount:{amount_total:14999},wrongCurrency:{currency:'usd'},multiQuantity:{quantity:2},extraLines:{lineCount:2},wrongMode:{mode:'subscription'},wrongStatus:{status:'open'},wrongType:{metadata:{...base.metadata,type:'session_booking'}},unknownPackage:{metadata:{...base.metadata,priceKey:'__proto__'}},missingIntent:{payment_intent:null},badEmail:{email:'foo'},badTimestamp:{eventCreated:0},missingEmail:{email:null}})) test(`rejects ${name}`,()=>assert.throws(()=>validateVoucherPayment({...base,...patch})));
test('stable provider key per session, separate across sessions',()=>{assert.equal(emailKey(base.id),emailKey(base.id));assert.notEqual(emailKey(base.id),emailKey('cs_test_other'));});
test('HTML escaping protects printable voucher output',()=>assert.equal(escapeHtml("<a href=\"x\">&'</a>"),'&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;'));
