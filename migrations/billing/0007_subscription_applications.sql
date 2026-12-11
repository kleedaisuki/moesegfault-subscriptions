CREATE TABLE subscription_applications (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES billing_accounts(id),
  product_id TEXT NOT NULL,
  plan_id TEXT NOT NULL,
  plan_label TEXT NOT NULL,
  duration_days INTEGER NOT NULL CHECK (duration_days BETWEEN 1 AND 3650),
  entitlements_json TEXT NOT NULL,
  terms_digest TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','declined','withdrawn')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  decided_by_issuer TEXT,
  decided_by_subject TEXT,
  reason TEXT,
  CHECK (updated_at >= created_at),
  CHECK ((status IN ('approved','declined')) = (decided_by_issuer IS NOT NULL AND decided_by_subject IS NOT NULL)),
  CHECK ((status = 'declined') = (reason IS NOT NULL))
);

CREATE UNIQUE INDEX subscription_applications_pending
  ON subscription_applications(account_id, product_id) WHERE status = 'pending';
CREATE INDEX subscription_applications_owner ON subscription_applications(account_id, created_at DESC, id);
CREATE INDEX subscription_applications_queue ON subscription_applications(status, created_at, id);

CREATE TABLE subscription_application_intents (
  account_id TEXT NOT NULL REFERENCES billing_accounts(id),
  key_hash TEXT NOT NULL,
  application_id TEXT NOT NULL REFERENCES subscription_applications(id),
  PRIMARY KEY (account_id, key_hash)
);

CREATE TABLE application_notification_outbox (
  application_id TEXT PRIMARY KEY REFERENCES subscription_applications(id),
  plan_label TEXT NOT NULL,
  duration_days INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','sending','accepted','failed')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  lease_token TEXT,
  lease_until INTEGER,
  payload TEXT,
  message_id TEXT,
  last_error_code TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX application_notification_ready ON application_notification_outbox(next_attempt_at) WHERE state = 'queued';
CREATE INDEX application_notification_expired_lease ON application_notification_outbox(lease_until) WHERE state = 'sending';

CREATE TRIGGER subscription_application_notify AFTER INSERT ON subscription_applications BEGIN
  INSERT INTO application_notification_outbox(application_id,plan_label,duration_days,next_attempt_at,created_at,updated_at)
  VALUES(NEW.id,NEW.plan_label,NEW.duration_days,NEW.created_at,NEW.created_at,NEW.created_at);
END;

-- The internal key is outside the legacy code digest alphabet. The existing grant trigger owns renewal semantics.
CREATE TRIGGER subscription_application_grant AFTER UPDATE OF status ON subscription_applications
WHEN OLD.status = 'pending' AND NEW.status = 'approved' BEGIN
  INSERT INTO activation_codes(code_hash,plan_id,product_id,duration_seconds,entitlements_json,created_at,expires_at)
  VALUES('ops:v1:' || NEW.id,NEW.plan_id,NEW.product_id,NEW.duration_days * 86400,NEW.entitlements_json,NEW.updated_at,NEW.updated_at + 1);
  INSERT INTO activation_redemptions(code_hash,account_id,idempotency_key_hash,request_hash,redeemed_at,subscription_id)
  VALUES('ops:v1:' || NEW.id,NEW.account_id,'ops:v1:' || NEW.id,NEW.terms_digest,NEW.updated_at,NEW.id);
END;

CREATE VIEW subscription_application_review AS
SELECT a.id, s.plan_id AS current_plan_id,
       s.current_period_start, s.current_period_end,
       COALESCE(s.current_period_end > unixepoch(), 0) AS current_active,
       MAX(COALESCE(s.current_period_end, 0), unixepoch()) + a.duration_days * 86400 AS proposed_period_end,
       json_array(s.id, s.plan_id, s.current_period_start, s.current_period_end,
         COALESCE(s.current_period_end > unixepoch(), 0)) AS expected_version
FROM subscription_applications a
LEFT JOIN subscriptions s ON s.account_id = a.account_id AND s.product_id = a.product_id;
