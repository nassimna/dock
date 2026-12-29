import { useState } from "react";
import { Users } from "lucide-react";
import type { Project, Snapshot } from "@rivnote/contracts";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { errorMessage, type Dispatch } from "./state";

export function SharedProjectSettings({ project, snapshot, dispatch, onAccount }: { project: Project; snapshot: Snapshot; dispatch: Dispatch; onAccount: () => void }) {
  const shared = snapshot.syncFeatures.projects.find(item => item.id === project.id);
  const owner = !shared || shared.ownerEmail === snapshot.sync.email;
  const [open, setOpen] = useState(false);
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function share(invite = false) {
    setBusy(true); setError("");
    try {
      await dispatch({ type: "sync.project.share", project });
      if (invite) {
        await dispatch({ type: "sync.project.invite", projectId: project.id, email });
        setEmail("");
      }
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  }
  return <Popover open={open} onOpenChange={setOpen}><PopoverTrigger asChild><Button variant="outline" size="xs"><Users size="0.8125rem" />{shared ? "Members" : "Share"}</Button></PopoverTrigger>
    <PopoverContent className="shared-project-settings" align="end">
      <strong>{shared ? "Shared project" : "Share this project"}</strong>
      {snapshot.sync.accountDeleted ? <p>This library is only on this device. Sharing is unavailable.</p> :
        snapshot.sync.connected && snapshot.sync.phase !== "expired" && snapshot.syncFeatures.emailVerified === undefined ?
          <p>{snapshot.sync.phase === "synced" ? "This server needs an update before you can share projects." : "Connect to sync to check sharing access."}</p> :
        !snapshot.sync.connected || snapshot.sync.phase === "expired" || !snapshot.syncFeatures.emailVerified ? <>
        <p>Both people need a verified email to share tasks. Your private notes stay private.</p>
        <Button className="mt-2" size="sm" onClick={() => { setOpen(false); onAccount(); }}>
          {!snapshot.sync.connected || snapshot.sync.phase === "expired" ? "Sign in" : "Verify email"}
        </Button>
      </> : <>
        <p>Members can view, edit and assign tasks. Invite someone with a verified Rivnote account. Files stay on the device where they were attached.</p>
        {shared?.members.map(member => <div className="sync-device" key={member.email}>
          <span>{member.email} · {member.role}</span>
          {owner && member.role !== "owner" && <Button type="button" size="sm" variant="ghost" onClick={() => void dispatch({ type: "sync.project.remove", projectId: project.id, email: member.email }).catch(cause => setError(errorMessage(cause)))}>Remove</Button>}
        </div>)}
        {owner && <form onSubmit={event => { event.preventDefault(); void share(true); }}>
          <Label className="field">Member email<Input type="email" required value={email} onChange={event => setEmail(event.target.value)} /></Label>
          <div className="sync-actions"><Button size="sm" disabled={busy || !email}>Invite member</Button><Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void share()}>{shared ? "Update shared project" : "Enable sharing"}</Button></div>
        </form>}
      </>}
      {error && <p role="alert" className="note-error">{error}</p>}
    </PopoverContent>
  </Popover>;
}
