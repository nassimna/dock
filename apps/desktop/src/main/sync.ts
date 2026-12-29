import { hostname } from "node:os";
import { RivnoteSync as CoreRivnoteSync } from "@rivnote/core/sync";
import type { RivnoteDatabase } from "./database.ts";

export type { SyncAuthCommand } from "@rivnote/core/sync";

export class RivnoteSync extends CoreRivnoteSync {
  constructor(database: RivnoteDatabase, changed: () => void, onAccountDeleted?: () => void) {
    super(database, changed, hostname(), fetch, onAccountDeleted);
  }
}
