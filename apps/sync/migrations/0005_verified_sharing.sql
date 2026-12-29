CREATE TABLE email_challenges (
  account_id TEXT PRIMARY KEY REFERENCES auth_user(id) ON DELETE CASCADE,
  digest TEXT NOT NULL,
  sent_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX challenges_by_expiry ON email_challenges(expires_at);

-- Existing grants remain dormant until both current addresses are verified.
CREATE VIEW verified_accounts AS
  SELECT a.id, a.email FROM accounts a JOIN auth_user u ON u.id = a.id AND u.email = a.email
  WHERE u.emailVerified = 1;
CREATE VIEW verified_memberships AS
  SELECT m.project_id, m.account_id, p.owner_id, member.email
  FROM project_members m JOIN shared_projects p ON p.id = m.project_id
    JOIN verified_accounts owner ON owner.id = p.owner_id
    JOIN verified_accounts member ON member.id = m.account_id;

CREATE INDEX changes_by_project ON changes(account_id, json_extract(payload, '$.task.projectId'), sequence);
CREATE INDEX auth_session_by_expiry ON auth_session(expiresAt);
CREATE INDEX sessions_by_expiry ON sessions(expires_at);
