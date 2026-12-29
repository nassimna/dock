import type { DataCommand } from "@rivnote/contracts";
import { getDatabase, notifyChanged } from "./database";
import { localChanged } from "./sync";

export function execute(command: DataCommand) {
  const result = getDatabase().execute(command);
  localChanged();
  notifyChanged();
  return result;
}
