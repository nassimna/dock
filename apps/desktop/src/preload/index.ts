import { contextBridge, ipcRenderer } from "electron";
import {
  parseCommand,
  snapshotSchema,
  type DesktopBridge,
} from "@rivnote/contracts";

const beforeUpdate = new Map<() => Promise<void>, boolean>();
const bridge: DesktopBridge = {
  readDrafts() { return ipcRenderer.invoke("rivnote:drafts"); },
  writeDraft(draft) { return ipcRenderer.invoke("rivnote:draft-write", draft); },
  discardDraft(token) { return ipcRenderer.invoke("rivnote:draft-discard", token); },
  async setCaptureVisible(visible) {
    await ipcRenderer.invoke("rivnote:capture-visibility", visible);
  },
  moveFloating(x, y) {
    ipcRenderer.send("rivnote:move-floating", Math.round(x), Math.round(y));
  },
  onBeforeUpdate(listener, flushOnQuit = false) {
    beforeUpdate.set(listener, flushOnQuit);
    return () => { beforeUpdate.delete(listener); };
  },
  async prepareUpdate(quitting = false) {
    await Promise.all([...beforeUpdate].filter(([, flushOnQuit]) => !quitting || flushOnQuit).map(([listener]) => listener()));
  },
  async dispatch(command, draftToken) {
    return snapshotSchema.parse(
      await ipcRenderer.invoke("rivnote:command", parseCommand(command), draftToken),
    );
  },
  onChanged(listener) {
    const handler = (_event: Electron.IpcRendererEvent, state: unknown) =>
      listener(snapshotSchema.parse(state));
    ipcRenderer.on("rivnote:changed", handler);
    return () => {
      ipcRenderer.removeListener("rivnote:changed", handler);
    };
  },
  onNavigate(listener) {
    const handler = (_event: Electron.IpcRendererEvent, view: unknown) => {
      if (view === "today" || view === "all" || view === "starred" || view === "settings") listener(view);
    };
    ipcRenderer.on("rivnote:navigate", handler);
    return () => { ipcRenderer.removeListener("rivnote:navigate", handler); };
  },
  onOpenTask(listener) {
    const handler = (_event: Electron.IpcRendererEvent, id: unknown) => { if (typeof id === "string") listener(id); };
    ipcRenderer.on("rivnote:open-task", handler);
    return () => { ipcRenderer.removeListener("rivnote:open-task", handler); };
  },
  onCapture(listener) {
    const handler = () => listener();
    ipcRenderer.on("rivnote:capture", handler);
    return () => {
      ipcRenderer.removeListener("rivnote:capture", handler);
    };
  },
};
contextBridge.exposeInMainWorld("rivnote", bridge);
