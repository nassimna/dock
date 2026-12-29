import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { existsSync, renameSync } from "node:fs";
import { join } from "node:path";
import { appBrand, desktopDraftSchema, type DesktopDraft, type WindowRole } from "@rivnote/contracts";
import { RivnoteDatabase as CoreRivnoteDatabase } from "@rivnote/core/database";

export class RivnoteDatabase extends CoreRivnoteDatabase {
  private readonly connection: DatabaseSync;

  constructor(filename: string) {
    const connection = new DatabaseSync(filename);
    super(connection, {
      randomUUID,
      sha256: value => createHash("sha256").update(value).digest(),
    });
    this.connection = connection;
    connection.exec(`
      CREATE TABLE IF NOT EXISTS desktop_drafts (
        owner TEXT NOT NULL, slot TEXT NOT NULL, token TEXT NOT NULL,
        item_id TEXT, payload TEXT NOT NULL, PRIMARY KEY(owner, slot)
      );
      CREATE TRIGGER IF NOT EXISTS purge_desktop_drafts AFTER UPDATE OF deleted_at ON items
      WHEN NEW.deleted_at = '1970-01-01T00:00:00.000Z'
      BEGIN DELETE FROM desktop_drafts WHERE item_id = NEW.id; END;
    `);
  }

  writeDraft(owner: WindowRole, input: DesktopDraft) {
    const draft = desktopDraftSchema.parse(input);
    const id = draft.kind === "capture" ? null : draft.itemId;
    if (id && this.getItem(id)?.kind !== draft.kind) throw new Error("This item is no longer available.");
    const slot = id ?? draft.kind;
    this.connection.prepare(`INSERT INTO desktop_drafts (owner, slot, token, item_id, payload) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(owner, slot) DO UPDATE SET token = excluded.token, payload = excluded.payload`)
      .run(owner, slot, draft.token, id, JSON.stringify(draft));
  }

  readDrafts(owner: WindowRole): DesktopDraft[] {
    const rows = this.connection.prepare("SELECT item_id, payload FROM desktop_drafts WHERE owner = ? ORDER BY rowid DESC").all(owner);
    return rows.filter(row => !row.item_id || this.getItem(String(row.item_id)))
      .map(row => desktopDraftSchema.parse(JSON.parse(String(row.payload))));
  }

  discardDraft(owner: WindowRole, token: string) {
    this.connection.prepare("DELETE FROM desktop_drafts WHERE owner = ? AND token = ?").run(owner, token);
  }
}

export function profileDirectory(appData: string): string {
  const current = join(appData, appBrand.name);
  const previous = join(appData, "Dock");
  // Keep an existing profile together with its session, attachments and backups.
  if (!existsSync(join(current, appBrand.databaseFilename)) &&
      [appBrand.databaseFilename, "dock.sqlite"].some(name => existsSync(join(previous, name))))
    return previous;
  return current;
}

export function openLocalDatabase(directory: string): RivnoteDatabase {
  const filename = join(directory, appBrand.databaseFilename);
  const previous = join(directory, "dock.sqlite");
  if (!existsSync(filename) && existsSync(previous)) {
    const legacy = new DatabaseSync(previous);
    try {
      // Fold crash-recovered WAL writes into the main file before moving it.
      const checkpoint = legacy.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
      if (checkpoint?.busy !== 0)
        throw new Error("The local database is busy. Restart Rivnote to finish updating it.");
    } finally {
      legacy.close();
    }
    renameSync(previous, filename);
  }
  return new RivnoteDatabase(filename);
}
