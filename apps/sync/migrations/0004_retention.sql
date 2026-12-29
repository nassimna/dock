-- A new client can receive a task before a later revision of its linked note.
-- Preserve the first sequence for dependency ordering and the latest for catch-up.
CREATE INDEX changes_by_item ON changes(account_id, item_id, sequence);
CREATE INDEX records_by_item ON records(item_id);
CREATE INDEX records_by_project ON records(account_id, json_extract(payload, '$.task.projectId'));
CREATE INDEX records_by_deletion ON records(json_extract(payload, '$.deletedAt'))
  WHERE json_extract(payload, '$.deletedAt') > '1970-01-01T00:00:00.000Z';
CREATE INDEX projects_by_owner ON shared_projects(owner_id);

DROP TRIGGER records_updated;
DELETE FROM changes AS c WHERE version > 1 AND EXISTS (
  SELECT 1 FROM changes newer WHERE newer.account_id = c.account_id
  AND newer.item_id = c.item_id AND newer.sequence > c.sequence
);
CREATE TRIGGER records_updated AFTER UPDATE ON records BEGIN
  DELETE FROM changes WHERE account_id = NEW.account_id AND item_id = NEW.item_id AND version > 1;
  UPDATE changes SET payload = NEW.payload, version = NEW.version
    WHERE account_id = NEW.account_id AND item_id = NEW.item_id
    AND json_extract(NEW.payload, '$.deletedAt') = '1970-01-01T00:00:00.000Z';
  INSERT INTO changes(account_id, item_id, version, payload)
    VALUES(NEW.account_id, NEW.item_id, NEW.version, NEW.payload);
END;

-- Retain identity, ordering, and project routing only. Incoming pre-upgrade
-- tombstones may still contain reminders, assignees and attachment paths.
CREATE VIEW record_tombstones AS
  SELECT account_id, item_id, json_object(
    'id', item_id, 'kind', json_extract(payload, '$.kind'),
    'title', 'Deleted item', 'body', '', 'space', 'Inbox',
    'priority', json('false'), 'done', json('false'), 'scheduledAt', NULL,
    'recurrence', 'none', 'linkedNoteId', NULL, 'recurrenceSourceId', NULL,
    'conflictOf', NULL, 'task', json_object('projectId', json_extract(payload, '$.task.projectId')),
    'createdAt', json_extract(payload, '$.createdAt'), 'updatedAt', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    'deletedAt', '1970-01-01T00:00:00.000Z'
  ) AS marker FROM records;
UPDATE records AS r SET payload = (
    SELECT marker FROM record_tombstones t WHERE t.account_id = r.account_id AND t.item_id = r.item_id
  ), version = version + 1, mutation_id = lower(hex(randomblob(16)))
  WHERE json_extract(payload, '$.deletedAt') = '1970-01-01T00:00:00.000Z';

-- A lost response must not strand devices at the sign-in screen. No account
-- identifier, address, password, usable token or library data is retained here.
CREATE TABLE deletion_receipts (
  fingerprint TEXT PRIMARY KEY,
  expires_at TEXT NOT NULL
);
CREATE INDEX deletion_receipts_by_expiry ON deletion_receipts(expires_at);

-- Account erasure is one conditional DELETE. Related writes and both generations
-- of session revocation must commit or roll back with it.
CREATE TRIGGER erase_sync_account BEFORE DELETE ON accounts BEGIN
  INSERT INTO deletion_receipts(fingerprint, expires_at)
    SELECT tokenHash, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+7 days') FROM auth_session
      WHERE userId = OLD.id AND expiresAt > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    UNION SELECT token_hash, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+7 days') FROM sessions
      WHERE account_id = OLD.id AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now');
  UPDATE records SET payload = json_set(payload, '$.task.assignee', '', '$.updatedAt', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    version = version + 1, mutation_id = lower(hex(randomblob(16)))
    WHERE (account_id, json_extract(payload, '$.task.projectId')) IN
      (SELECT p.owner_id, m.project_id FROM project_members m JOIN shared_projects p ON p.id = m.project_id WHERE m.account_id = OLD.id)
    AND json_extract(payload, '$.task.assignee') = OLD.email;
  UPDATE changes SET payload = json_set(payload, '$.task.assignee', '')
    WHERE (account_id, json_extract(payload, '$.task.projectId')) IN
      (SELECT p.owner_id, m.project_id FROM project_members m JOIN shared_projects p ON p.id = m.project_id WHERE m.account_id = OLD.id)
    AND json_extract(payload, '$.task.assignee') = OLD.email;
  DELETE FROM project_members WHERE account_id = OLD.id OR project_id IN (SELECT id FROM shared_projects WHERE owner_id = OLD.id);
  DELETE FROM shared_projects WHERE owner_id = OLD.id;
  DELETE FROM changes WHERE account_id = OLD.id;
  DELETE FROM mutations WHERE account_id = OLD.id;
  DELETE FROM records WHERE account_id = OLD.id;
  DELETE FROM workspace_mutations WHERE account_id = OLD.id;
  DELETE FROM account_workspaces WHERE account_id = OLD.id;
  DELETE FROM sessions WHERE account_id = OLD.id;
  DELETE FROM auth_user WHERE id = OLD.id;
END;
