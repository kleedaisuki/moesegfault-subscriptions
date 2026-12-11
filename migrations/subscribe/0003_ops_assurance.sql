-- Operator sessions hold separately verified assurance for the Billing review API.
ALTER TABLE subscribe_sessions ADD COLUMN ops_id_token TEXT;
