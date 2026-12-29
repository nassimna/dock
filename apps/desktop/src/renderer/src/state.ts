import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Command, DesktopDraft, Snapshot } from "@rivnote/contracts";

export function errorMessage(cause: unknown): string {
  const message = cause instanceof Error
    ? cause.message.replace(
        /^Error invoking remote method '[^']+': Error: /,
        "",
      )
    : "The command failed.";
  return ({
    conflictChanged: "A version changed or this conflict was already resolved. Review the updated versions before choosing again.",
    conflictOriginalMissing: "The original is unavailable. Keep this copy as a separate item; no original will be changed.",
    conflictLinkedWork: "This copy has linked tasks or notes. Keep both, or move the linked work before choosing one version.",
  } as Record<string, string>)[message] ?? message;
}

export function useRivnote() {
  const [drafts, setDrafts] = useState<DesktopDraft[] | null>(null);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [error, setError] = useState("");
  const dispatch = useCallback(async (command: Command, draftToken?: string) => {
    try {
      const result = await window.rivnote.dispatch(command, draftToken);
      setSnapshot(result);
      setError("");
      return result;
    } catch (cause) {
      if (!["sync.login", "sync.signup", "sync.recover", "sync.recovery.email", "sync.account.delete", "sync.email.send", "sync.email.verify", "sync.disconnect", "sync.now", "sync.devices", "sync.device.revoke", "sync.recovery.create"].includes(command.type)) setError(errorMessage(cause));
      throw cause;
    }
  }, []);
  useEffect(() => {
    const unsubscribe = window.rivnote.onChanged(setSnapshot);
    void Promise.all([window.rivnote.readDrafts(), dispatch({ type: "snapshot" })])
      .then(([local]) => setDrafts(local), cause => setError(errorMessage(cause)));
    return unsubscribe;
  }, [dispatch]);
  const act = useCallback(
    (command: Command) => {
      if (command.type === "window" && (command.action === "capture" ||
          command.action === "hide" && new URLSearchParams(location.search).get("window") === "capture")) {
        void window.rivnote.setCaptureVisible(command.action === "capture")
          .then(() => setError(""), cause => setError(errorMessage(cause)));
        return;
      }
      void dispatch(command).catch(() => {});
    },
    [dispatch],
  );
  return { snapshot: drafts ? snapshot : null, drafts: drafts ?? [], dispatch, act, error, clearError: () => setError("") };
}

export type Dispatch = ReturnType<typeof useRivnote>["dispatch"];
export type Act = ReturnType<typeof useRivnote>["act"];

export type DraftOf<K extends DesktopDraft["kind"]> = Extract<DesktopDraft, { kind: K }>;

export function useLocalDraft(content: Omit<DraftOf<"capture">, "token"> | Omit<DraftOf<"task">, "token"> | null, restoredToken?: string) {
  const token = useRef(restoredToken);
  const pending = useRef<Promise<void> | undefined>(undefined);
  const [error, setError] = useState("");
  const data = JSON.stringify(content);
  useLayoutEffect(() => {
    const previous = token.current;
    if (!content && !previous) return;
    const current = content ? crypto.randomUUID() : undefined;
    token.current = current;
    const write = content && current
      ? window.rivnote.writeDraft({ ...content, token: current })
      : window.rivnote.discardDraft(previous!);
    pending.current = write;
    write.then(() => {
      if (write === pending.current) setError("");
    }, () => {
      if (write === pending.current) setError("Couldn’t keep a recovery copy. Save your changes before quitting.");
    });
  }, [data]);
  useLayoutEffect(() => window.rivnote.onBeforeUpdate(async () => {
    await pending.current;
  }, true), []);
  return { token, error };
}
