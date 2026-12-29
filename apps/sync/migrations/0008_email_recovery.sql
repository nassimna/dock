-- Operators can approve a single existing account and address for a limited time.
-- The public Worker can issue a challenge but cannot issue an approval.
CREATE TABLE recovery_emails (
  account_id TEXT PRIMARY KEY REFERENCES auth_user(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  approved_until INTEGER NOT NULL DEFAULT 0,
  digest TEXT,
  expires_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX recovery_emails_expiry ON recovery_emails(expires_at);

-- A credential change or replacement of the offline code cancels outstanding mail.
CREATE TRIGGER expire_recovery_email AFTER UPDATE OF recovery_hash, email ON accounts
BEGIN
  DELETE FROM recovery_emails WHERE account_id = NEW.id;
END;
