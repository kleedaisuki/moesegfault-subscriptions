ALTER TABLE application_notification_outbox ADD COLUMN decision_id TEXT;
ALTER TABLE application_notification_outbox ADD COLUMN decision_expires_at INTEGER
  CHECK ((decision_id IS NULL AND decision_expires_at IS NULL)
      OR (decision_id IS NOT NULL AND decision_expires_at IS NOT NULL AND decision_expires_at>0));
CREATE UNIQUE INDEX application_notification_decision ON application_notification_outbox(decision_id);

-- Unresolved requests issued through the retired review UI receive one Decisions invitation.
UPDATE application_notification_outbox
SET state='queued', attempt_count=0, next_attempt_at=unixepoch(), lease_token=NULL,
    lease_until=NULL, payload=NULL, last_error_code=NULL, created_at=unixepoch(), updated_at=unixepoch()
WHERE EXISTS (SELECT 1 FROM subscription_applications a WHERE a.id=application_id AND a.status='pending');

CREATE TABLE application_decision_events (
  event_id TEXT PRIMARY KEY,
  decision_id TEXT NOT NULL UNIQUE,
  application_id TEXT NOT NULL REFERENCES subscription_applications(id),
  choice TEXT NOT NULL CHECK (choice IN ('approve','deny')),
  note TEXT,
  current_terms_digest TEXT,
  submitted_at INTEGER NOT NULL,
  received_at INTEGER NOT NULL DEFAULT (unixepoch()),
  payload_hash TEXT NOT NULL,
  outcome TEXT CHECK (outcome IN ('approved','declined','withdrawn'))
);

-- The decision, entitlement write, and terminal outcome commit or roll back together.
CREATE TRIGGER application_decision_apply AFTER INSERT ON application_decision_events BEGIN
  UPDATE subscription_applications
  SET status='approved', updated_at=unixepoch(),
      decided_by_issuer='urn:moesegfault:billing:decisions', decided_by_subject=NEW.decision_id
  WHERE id=NEW.application_id AND status='pending' AND NEW.choice='approve'
    AND terms_digest=NEW.current_terms_digest
    AND NOT EXISTS (SELECT 1 FROM subscriptions s
                    WHERE s.account_id=subscription_applications.account_id
                      AND s.product_id=subscription_applications.product_id
                      AND s.current_period_end>unixepoch()
                      AND s.plan_id<>subscription_applications.plan_id);
  UPDATE subscription_applications
  SET status='declined', updated_at=unixepoch(),
      decided_by_issuer='urn:moesegfault:billing:decisions', decided_by_subject=NEW.decision_id,
      reason=CASE
        WHEN NEW.choice='deny' THEN COALESCE(NEW.note,'The subscription application was declined.')
        WHEN NEW.current_terms_digest IS NULL THEN 'This plan is no longer available. Choose an available plan and apply again.'
        WHEN terms_digest<>NEW.current_terms_digest THEN 'The plan terms changed. Review the current terms and apply again.'
        ELSE 'A different plan is active. Apply again after it expires.'
      END
  WHERE id=NEW.application_id AND status='pending';
  UPDATE application_decision_events
  SET outcome=(SELECT status FROM subscription_applications a WHERE a.id=NEW.application_id)
  WHERE event_id=NEW.event_id;
END;
