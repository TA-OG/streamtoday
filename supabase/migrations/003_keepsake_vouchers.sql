-- Separate durable voucher ledger/outbox; do not mutate the unverified legacy payments schema.
BEGIN;
CREATE TABLE public.keepsake_vouchers (
  stripe_session_id text PRIMARY KEY CHECK (stripe_session_id LIKE 'cs\_%' ESCAPE '\'),
  stripe_payment_intent_id text UNIQUE NOT NULL,
  package_key text NOT NULL CHECK (package_key IN ('voucher_family_circle', 'voucher_extended_family')),
  amount_pence integer NOT NULL CHECK ((package_key = 'voucher_family_circle' AND amount_pence = 15000) OR (package_key = 'voucher_extended_family' AND amount_pence = 22500)),
  buyer_email text NOT NULL,
  purchased_at timestamptz NOT NULL,
  -- 128-bit unguessable reference; unique constraint makes issuance durable across retries.
  code uuid UNIQUE NOT NULL DEFAULT gen_random_uuid(),
  expires_at timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'sending', 'accepted', 'needs_attention')),
  first_attempt_at timestamptz,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  attempt_count int NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  claim_token uuid,
  provider_email_id text UNIQUE,
  accepted_at timestamptz,
  delivery_reviewed_at timestamptz,
  last_error text,
  redeemed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (expires_at > purchased_at)
);
CREATE INDEX keepsake_vouchers_due_idx ON public.keepsake_vouchers (next_attempt_at) WHERE state IN ('pending','sending');
ALTER TABLE public.keepsake_vouchers ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.keepsake_vouchers FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.keepsake_vouchers TO service_role;

-- Do not use a stale retry key beyond Resend's documented 24h window.
CREATE FUNCTION public.claim_keepsake_vouchers(p_session_id text DEFAULT NULL, p_limit integer DEFAULT 1)
RETURNS SETOF public.keepsake_vouchers LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  UPDATE public.keepsake_vouchers SET state = 'needs_attention', claim_token = NULL,
    last_error = 'Automatic retry window exhausted; reconcile provider history before resend'
  WHERE state IN ('pending','sending') AND next_attempt_at <= now()
    AND (attempt_count >= 10 OR first_attempt_at <= now() - interval '23 hours');
  RETURN QUERY
    WITH candidates AS (
      SELECT v.stripe_session_id FROM public.keepsake_vouchers v
      WHERE v.state IN ('pending','sending') AND v.next_attempt_at <= now()
        AND (p_session_id IS NULL OR v.stripe_session_id = p_session_id)
        AND (v.first_attempt_at IS NULL OR v.first_attempt_at > now() - interval '23 hours')
        AND v.attempt_count < 10
      ORDER BY v.next_attempt_at, v.stripe_session_id
      FOR UPDATE SKIP LOCKED LIMIT greatest(1, least(p_limit, 10))
    )
    UPDATE public.keepsake_vouchers v SET state = 'sending', claim_token = gen_random_uuid(),
      attempt_count = v.attempt_count + 1, first_attempt_at = coalesce(v.first_attempt_at, now()),
      next_attempt_at = now() + interval '5 minutes'
    FROM candidates c WHERE v.stripe_session_id = c.stripe_session_id RETURNING v.*;
END $$;
REVOKE ALL ON FUNCTION public.claim_keepsake_vouchers(text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_keepsake_vouchers(text, integer) TO service_role;
-- A recent successful retry-worker run is required before accepting new voucher purchases.
CREATE TABLE public.keepsake_voucher_worker (
  id integer PRIMARY KEY CHECK (id = 1),
  last_success_at timestamptz NOT NULL
);
ALTER TABLE public.keepsake_voucher_worker ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.keepsake_voucher_worker FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.keepsake_voucher_worker TO service_role;

-- Signed provider events may arrive before the send call's response is saved.
-- Store only correlation/status, no recipient or message content.
CREATE TABLE public.keepsake_voucher_delivery_events (
  event_id text PRIMARY KEY,
  stripe_session_id text NOT NULL REFERENCES public.keepsake_vouchers(stripe_session_id),
  provider_email_id text NOT NULL,
  event_type text NOT NULL CHECK (event_type IN ('email.delivered','email.bounced','email.failed','email.suppressed','email.complained','email.delivery_delayed')),
  event_at timestamptz NOT NULL
);
CREATE INDEX keepsake_voucher_delivery_idx ON public.keepsake_voucher_delivery_events(stripe_session_id, provider_email_id);
ALTER TABLE public.keepsake_voucher_delivery_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.keepsake_voucher_delivery_events FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON public.keepsake_voucher_delivery_events TO service_role;
CREATE FUNCTION public.keepsake_voucher_health() RETURNS TABLE (attention bigint, overdue bigint, undelivered bigint)
LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  SELECT count(*) FILTER (WHERE v.state = 'needs_attention' OR EXISTS (
      SELECT 1 FROM public.keepsake_voucher_delivery_events e
      WHERE e.stripe_session_id = v.stripe_session_id AND e.provider_email_id = v.provider_email_id
        AND e.event_type IN ('email.bounced','email.failed','email.suppressed','email.complained')
        AND (v.delivery_reviewed_at IS NULL OR e.event_at > v.delivery_reviewed_at))),
    count(*) FILTER (WHERE v.state IN ('pending','sending') AND v.created_at <= now() - interval '15 minutes'),
    count(*) FILTER (WHERE v.state = 'accepted' AND v.accepted_at <= now() - interval '15 minutes'
      AND (v.delivery_reviewed_at IS NULL OR v.delivery_reviewed_at < v.accepted_at) AND NOT EXISTS (
        SELECT 1 FROM public.keepsake_voucher_delivery_events e
        WHERE e.stripe_session_id = v.stripe_session_id AND e.provider_email_id = v.provider_email_id AND e.event_type = 'email.delivered'))
  FROM public.keepsake_vouchers v;
$$;
REVOKE ALL ON FUNCTION public.keepsake_voucher_health() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.keepsake_voucher_health() TO service_role;

-- Server-only, single-use redemption; operator verifies payment/refund and booking availability first.
CREATE FUNCTION public.redeem_keepsake_voucher(p_code uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  UPDATE public.keepsake_vouchers SET redeemed_at = now()
    WHERE code = p_code AND state = 'accepted' AND expires_at > now() AND redeemed_at IS NULL;
  RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION public.redeem_keepsake_voucher(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.redeem_keepsake_voucher(uuid) TO service_role;
COMMIT;
