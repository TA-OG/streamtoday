-- Run only on a disposable test database after applying the migration.
BEGIN;
INSERT INTO public.keepsake_vouchers (stripe_session_id,stripe_payment_intent_id,package_key,amount_pence,buyer_email,purchased_at,expires_at)
VALUES ('cs_test_a','pi_test_a','voucher_family_circle',15000,'test@example.invalid',now(),now()+interval '1 year');
INSERT INTO public.keepsake_vouchers (stripe_session_id,stripe_payment_intent_id,package_key,amount_pence,buyer_email,purchased_at,expires_at)
VALUES ('cs_test_a','pi_test_a','voucher_family_circle',15000,'test@example.invalid',now(),now()+interval '1 year') ON CONFLICT (stripe_session_id) DO NOTHING;
DO $$ DECLARE v public.keepsake_vouchers; n int; c uuid; h record; BEGIN
  SELECT count(*) INTO n FROM public.keepsake_vouchers WHERE stripe_session_id='cs_test_a'; IF n<>1 THEN RAISE EXCEPTION 'duplicate session accepted'; END IF;
  SELECT * INTO v FROM public.claim_keepsake_vouchers('cs_test_a',1); IF v.state <> 'sending' OR v.claim_token IS NULL OR v.attempt_count <> 1 THEN RAISE EXCEPTION 'claim failed'; END IF;
  SELECT count(*) INTO n FROM public.claim_keepsake_vouchers('cs_test_a',1); IF n<>0 THEN RAISE EXCEPTION 'parallel claim accepted'; END IF;
  c := v.code;
  UPDATE public.keepsake_vouchers SET state='pending',claim_token=NULL,next_attempt_at=now() WHERE stripe_session_id='cs_test_a';
  SELECT * INTO v FROM public.claim_keepsake_vouchers('cs_test_a',1); IF v.code<>c OR v.attempt_count<>2 THEN RAISE EXCEPTION 'retry changed voucher'; END IF;
  UPDATE public.keepsake_vouchers SET state='accepted',claim_token=NULL,provider_email_id='provider-a',accepted_at=now()-interval '16 minutes' WHERE stripe_session_id='cs_test_a';
  SELECT count(*) INTO n FROM public.claim_keepsake_vouchers('cs_test_a',1); IF n<>0 THEN RAISE EXCEPTION 'accepted email reclaimed'; END IF;
  SELECT * INTO h FROM public.keepsake_voucher_health(); IF h.undelivered<>1 THEN RAISE EXCEPTION 'missing delivery not flagged'; END IF;
  INSERT INTO public.keepsake_voucher_delivery_events VALUES ('event-a','cs_test_a','provider-a','email.delivered',now());
  INSERT INTO public.keepsake_voucher_delivery_events VALUES ('event-a','cs_test_a','provider-a','email.delivered',now()) ON CONFLICT(event_id) DO NOTHING;
  SELECT * INTO h FROM public.keepsake_voucher_health(); IF h.undelivered<>0 THEN RAISE EXCEPTION 'delivery not recorded'; END IF;
  INSERT INTO public.keepsake_voucher_delivery_events VALUES ('event-b','cs_test_a','provider-a','email.bounced',now());
  SELECT * INTO h FROM public.keepsake_voucher_health(); IF h.attention<>1 THEN RAISE EXCEPTION 'bounce not flagged'; END IF;
  IF NOT public.redeem_keepsake_voucher(c) OR public.redeem_keepsake_voucher(c) THEN RAISE EXCEPTION 'redemption not single use'; END IF;
  IF has_table_privilege('anon','public.keepsake_vouchers','SELECT') OR has_function_privilege('authenticated','public.claim_keepsake_vouchers(text,integer)','EXECUTE') THEN RAISE EXCEPTION 'public access'; END IF;
END $$;
INSERT INTO public.keepsake_vouchers (stripe_session_id,stripe_payment_intent_id,package_key,amount_pence,buyer_email,purchased_at,expires_at,first_attempt_at,next_attempt_at)
VALUES ('cs_test_b','pi_test_b','voucher_extended_family',22500,'test@example.invalid',now()-interval '2 days',now()+interval '1 year',now()-interval '23 hours',now());
DO $$ DECLARE n int; s text; BEGIN
  SELECT count(*) INTO n FROM public.claim_keepsake_vouchers('cs_test_b',1); IF n<>0 THEN RAISE EXCEPTION 'expired retry window reclaimed'; END IF;
  SELECT state INTO s FROM public.keepsake_vouchers WHERE stripe_session_id='cs_test_b'; IF s<>'needs_attention' THEN RAISE EXCEPTION 'exhaustion not escalated'; END IF;
END $$;
ROLLBACK;
