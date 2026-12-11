-- Disable the superseded passkey-only review client; billing customers use their existing client.
INSERT INTO security_audit_events(audit_event_id,event_name,occurred_at,observed_at,client_id,outcome,correlation_id,policy_revision,context_json)
SELECT 'ba628a5f-d4a2-41ad-b7fc-a1c92694ec5e','identity.oauth_client.disabled',unixepoch(),unixepoch(),client_id,'success','ba628a5f-d4a2-41ad-b7fc-a1c92694ec5e',1,json_object('reason','subscription_review_moved_to_decisions')
FROM oauth_clients WHERE client_id='subscribe-ops-staging' AND sector_identifier='subscribe-ops-staging.moesegfault.dev' AND state='enabled';
INSERT INTO audit_archive_outbox(audit_event_id,r2_object_key,next_attempt_at)
SELECT audit_event_id,printf('security-audit/unix-day-%d/%s.json',CAST(unixepoch()/86400 AS INTEGER),audit_event_id),unixepoch()
FROM security_audit_events WHERE audit_event_id='ba628a5f-d4a2-41ad-b7fc-a1c92694ec5e';
UPDATE oauth_clients SET state='disabled',updated_at=unixepoch()
WHERE client_id=(SELECT client_id FROM security_audit_events WHERE audit_event_id='ba628a5f-d4a2-41ad-b7fc-a1c92694ec5e');
