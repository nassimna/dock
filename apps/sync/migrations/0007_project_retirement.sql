-- A disconnected member can submit a new task after the owner erases their
-- account. Remember the random project ID without retaining its name or owner.
CREATE TABLE retired_projects (id TEXT PRIMARY KEY);
CREATE TRIGGER retire_shared_project AFTER DELETE ON shared_projects BEGIN
  INSERT OR IGNORE INTO retired_projects(id) VALUES(OLD.id);
END;
