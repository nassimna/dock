import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { useEffect, useRef, useState } from "react";
import { ArrowLeft, Check, Cloud, Eye, EyeOff, ShieldCheck, Monitor } from "lucide-react";
import type { SyncFeatures } from "../../../../../packages/contracts/src/sync-features";
import { appBrand, commandSchema, verificationDigits, type Command, type SyncStatus } from "@rivnote/contracts";
import { errorMessage, type Dispatch } from "./state";
import brandMark from "../../../resources/brand.svg";

export function SyncSettings({ sync, features, dispatch, onReviewConflicts, onClose, initialPage }: {
  initialPage: "overview" | "verify";
  sync: SyncStatus; features: SyncFeatures; dispatch: Dispatch; onReviewConflicts: () => void; onClose: () => void;
}) {
  const [endpoint, setEndpoint] = useState(sync.endpoint || appBrand.syncEndpoint);
  const [email, setEmail] = useState(sync.email);
  const [password, setPassword] = useState("");
  const [mode, setMode] = useState<"login" | "signup" | "recover">("login");
  const [recoveryCode, setRecoveryCode] = useState("");
  const [recoveryMail, setRecoveryMail] = useState<"idle" | "sending" | "requested">("idle");
  const expired = sync.phase === "expired";
  const [signingIn, setSigningIn] = useState(expired);
  const [reveal, setReveal] = useState(false);
  const [page, setPage] = useState<"overview" | "security" | "devices" | "verify" | "delete">(initialPage);
  const [code, setCode] = useState("");
  const [sent, setSent] = useState(false);
  const [wait, setWait] = useState(0);
  const [understood, setUnderstood] = useState(false);
  const codeInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!wait) return;
    const timer = setTimeout(() => setWait(wait - 1), 1000);
    return () => clearTimeout(timer);
  }, [wait]);
  const [confirmSignOut, setConfirmSignOut] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [error, setError] = useState("");
  const errorAlert = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (error) errorAlert.current?.scrollIntoView({ block: "nearest" });
  }, [error]);
  const authenticating = !sync.connected || signingIn;
  const recovering = authenticating && mode === "recover";
  function changeMode(next: typeof mode) {
    setMode(next); setError(""); setPassword(""); setReveal(false); setRecoveryCode(""); setRecoveryMail("idle");
  }
  async function run(command: Command) {
    if (pending.current) return false;
    pending.current = true; setBusy(true); setError("");
    try { await dispatch(command); return true; }
    catch (cause) { setError(errorMessage(cause)); return false; }
    finally { pending.current = false; setBusy(false); }
  }
  async function sendCode() {
    if (await run({ type: "sync.email.send" })) {
      setSent(true); setWait(60); setCode("");
      requestAnimationFrame(() => codeInput.current?.focus());
    }
  }
  async function emailRecoveryCode() {
    const parsed = commandSchema.safeParse({ type: "sync.recovery.email", endpoint, email });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.path[0] === "email" ? "Enter a valid email address." : "Enter a valid HTTPS sync server address.");
      return;
    }
    setRecoveryMail("sending");
    setRecoveryMail(await run(parsed.data) ? "requested" : "idle");
  }
  async function removeAccount() {
    if (!understood || password.length < 12) return;
    await run({ type: "sync.account.delete", email: sync.email, password });
    setPassword("");
  }
  async function signOut() {
    setSigningOut(true);
    if (await run({ type: "sync.disconnect" })) onClose();
    else setSigningOut(false);
  }
  async function signIn() {
    const parsed = commandSchema.safeParse({ type: mode === "recover" ? "sync.recover" : mode === "signup" ? "sync.signup" : "sync.login", endpoint, email, password, recoveryCode: recoveryCode.trim() });
    if (!parsed.success) {
      const field = parsed.error.issues[0]?.path[0];
      setError(field === "email" ? "Enter a valid email address." : field === "password" ? "Use a password of 12–128 characters." : field === "recoveryCode" ? "Enter your 64-character recovery code." : "Enter a valid HTTPS sync server address.");
      return;
    }
    if (await run(parsed.data)) {
      setPassword(""); setReveal(false); setRecoveryCode(""); setSigningIn(false);
      setPage(mode === "signup" || mode === "recover" ? "security" : "overview"); setMode("login");
    }
  }
  const sessionMessage = sync.pending
    ? `${sync.pending} ${sync.pending === 1 ? "change is" : "changes are"} saved on this device. Sign in with the same account to resume syncing.`
    : "Your session ended. Sign in with the same account to resume syncing.";
  const pageTitles = {
    overview: "Your account", security: "Account recovery", devices: "Signed-in devices",
    verify: features.emailVerified ? "Email verified" : "Verify your email", delete: "Delete sync account?",
  };
  const signInTitles = { login: expired ? "Sign in again" : "Welcome back", signup: "Create your account", recover: "Reset your password" };
  const title = sync.accountDeleted ? "Local library" : signingOut ? "Signing out…" : authenticating ? signInTitles[mode] : pageTitles[page];
  return <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
    <DialogContent className="account-dialog" onEscapeKeyDown={event => { if (busy) event.preventDefault(); }} onPointerDownOutside={event => { if (busy) event.preventDefault(); }}>
      <div className="account-brand"><img src={brandMark} alt="" /><span>Rivnote</span>
        {recovering && <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => changeMode("login")}><ArrowLeft size={14} /> Back to sign in</Button>}
      </div>
      {!recovering && !sync.accountDeleted && (signingIn || !authenticating && page !== "overview") && <Button variant="ghost" className="account-back" disabled={busy} onClick={() => { setSigningIn(false); setPage("overview"); setError(""); setPassword(""); setUnderstood(false); setCode(""); }}><ArrowLeft size={16} /> Back to account</Button>}
      <DialogTitle>{title}</DialogTitle>
      <DialogDescription className="account-description">{sync.accountDeleted ? "Your Rivnote sync account has been deleted." : signingOut ? "Your notes and tasks will stay on this device." : authenticating ? mode === "recover" ? "Use your saved recovery code or request one by email. Resetting signs out your other devices." : expired ? sessionMessage : "Your notes and tasks, together on every device." : sync.email}</DialogDescription>
      {sync.accountDeleted ? <div className="account-panel">
        <p>Your notes and tasks stay on this device. This library can’t sync with another account. You can export your work from Preferences.</p>
        <Button onClick={onClose}>Done</Button>
      </div> : signingOut ? null : authenticating ? <form className="account-form" onSubmit={event => { event.preventDefault(); void signIn(); }}>
        <div className="field"><div className="account-field-heading"><Label htmlFor="account-email">Email address</Label>
          {recovering && <Button type="button" variant="link" disabled={busy} onClick={() => void emailRecoveryCode()}>{recoveryMail === "sending" ? "Sending…" : "Email me a code"}</Button>}</div>
          <Input id="account-email" type="email" required autoFocus={!expired} autoComplete="username" value={email} disabled={busy} onChange={event => { setEmail(event.target.value); setRecoveryMail("idle"); }} placeholder="you@example.com" />
          {recovering && recoveryMail === "requested" && <p role="status" className="account-footnote">Check your inbox for a code valid for 10 minutes. Unverified addresses need approval from your sync provider.</p>}
        </div>
        {recovering && <div className="field"><Label htmlFor="account-recovery">Recovery code</Label><Input id="account-recovery" type="password" required value={recoveryCode} disabled={busy} placeholder="Paste the 64-character code" autoComplete="one-time-code" onChange={event => setRecoveryCode(event.target.value)} /></div>}
        <div className="field"><div className="account-field-heading"><Label htmlFor="account-password">{mode === "recover" ? "New password" : "Password"}</Label>
          {recovering && <small className="account-footnote">At least 12 characters</small>}
          {mode === "login" && <Button type="button" variant="link" disabled={busy} onClick={() => changeMode("recover")}>Forgot password?</Button>}</div>
          <div className="account-password"><Input id="account-password" autoFocus={expired} type={reveal ? "text" : "password"} required maxLength={128} autoComplete={mode === "login" ? "current-password" : "new-password"} value={password} disabled={busy} onChange={event => setPassword(event.target.value)} />
            <Button type="button" variant="ghost" size="icon" disabled={busy} aria-label={reveal ? "Hide password" : "Show password"} aria-pressed={reveal} onClick={() => setReveal(!reveal)}>{reveal ? <EyeOff size={18} /> : <Eye size={18} />}</Button></div>
          {mode === "signup" && <small className="muted">At least 12 characters. Use a unique password.</small>}
        </div>
        {error && <p ref={errorAlert} className="account-error" role="alert">{error}</p>}
        <Button type="submit" disabled={busy}>{busy && recoveryMail !== "sending" ? "Connecting…" : mode === "signup" ? "Create account" : recovering ? "Reset password & sign in" : "Sign in"}</Button>
        {!sync.endpoint && !recovering && <div className="account-switch"><span>{mode === "login" ? "New to Rivnote?" : "Already have an account?"}</span><Button type="button" variant="link" disabled={busy} onClick={() => changeMode(mode === "login" ? "signup" : "login")}>{mode === "login" ? "Create an account" : "Sign in"}</Button></div>}
        {(!recovering || !sync.endpoint) && <details className="account-advanced"><summary>Custom sync server</summary><Label className="field">Server address<Input type="url" value={endpoint} disabled={busy || Boolean(sync.endpoint)} onChange={event => { setEndpoint(event.target.value); setRecoveryMail("idle"); }} /></Label></details>}
        {!recovering && <p className="account-footnote">Tasks, notes and projects sync. Attachments and preferences stay on this device.</p>}
      </form> : <div className="account-panel">
        {page === "overview" && <>

          {!expired && features.emailVerified === undefined && sync.phase === "synced" &&
            <p className="muted">This server needs an update to support verified sharing and account deletion.</p>}
          {!expired && features.emailVerified !== undefined && (features.emailVerified ? <span className="account-verified"><Check size={16} />Email verified</span> :
            <div className="account-verify-row"><span>Share projects with others</span><Button variant="link" size="sm" disabled={busy}
              onClick={() => { setError(""); setPage("verify"); }}>Verify email</Button></div>)}
          <div className="account-sync-card"><Cloud size={22} /><div><strong>{sync.phase === "synced" ? "Everything is up to date" : sync.phase === "syncing" ? "Syncing your work…" : sync.phase === "offline" ? "Offline · Saved on this device" : expired ? "Session ended" : sync.phase === "error" ? "Sync needs attention" : "Ready to sync"}</strong>
            <small>{sync.pending ? `${sync.pending} ${sync.pending === 1 ? "change" : "changes"} waiting to sync` : "Tasks, notes and projects"}</small>{sync.lastSyncedAt && <small>Last synced {new Date(sync.lastSyncedAt).toLocaleString()}</small>}</div>
            {expired ? <Button disabled={busy} onClick={() => { setSigningIn(true); changeMode("login"); }}>Sign in again</Button> :
              <Button variant="outline" disabled={busy || sync.phase === "syncing"} onClick={() => void run({ type: "sync.now" })}>Sync now</Button>}</div>
          {!!sync.error && <p className="account-error" role="alert">{sync.error}</p>}
          {(sync.phase === "error" || sync.phase === "offline") && <Button variant="outline" disabled={busy} onClick={() => { setSigningIn(true); changeMode("login"); }}>Sign in again</Button>}
          {sync.conflicts > 0 && <Button variant="outline" onClick={onReviewConflicts}>Review conflicting edits ({sync.conflicts})</Button>}
          <Button className="account-menu-row" variant="outline" disabled={busy} onClick={() => setPage("security")}><ShieldCheck size={19} /> Account recovery <span>Keep access to your account</span></Button>
          <Button className="account-menu-row" variant="outline" disabled={busy} onClick={() => { setPage("devices"); void run({ type: "sync.devices" }); }}><Monitor size={19} /> Signed-in devices <span>Manage device access</span></Button>
          <div className="account-signout"><p>Your local work stays on this device when you sign out. Sign back in with the same account to resume syncing.</p>
            {confirmSignOut ? <><p>Sign out on this device?</p><div className="sync-actions"><Button variant="destructive" disabled={busy} onClick={() => void signOut()}>Sign out</Button><Button variant="ghost" disabled={busy} onClick={() => setConfirmSignOut(false)}>Stay signed in</Button></div></> : <div className="account-footer">
              <Button variant="ghost" disabled={busy} onClick={() => setConfirmSignOut(true)}>Sign out</Button>
              {!expired && features.emailVerified !== undefined && <Button variant="ghost" className="danger" disabled={busy} onClick={() => { setPage("delete"); setPassword(""); setError(""); }}>Delete account</Button>}
            </div>}
          </div>
        </>}
        {page === "verify" && (features.emailVerified ? <>
          <p role="status">You can now invite people to projects and open projects shared with you.</p>
          <Button onClick={onClose}>Done</Button>
        </> : <form className="account-form" onSubmit={event => {
          event.preventDefault();
          if (code.length === 6) void run({ type: "sync.email.verify", code });
        }}>
          <p>Verify your address to share projects. You can keep syncing your own notes and tasks without verifying.</p>
          <Button type="button" variant={sent ? "outline" : "default"} disabled={busy || wait > 0} onClick={() => void sendCode()}>
            {wait > 0 ? `Resend in ${wait}s` : sent ? "Send another code" : "Send verification code"}
          </Button>
          <div className="field">
            <Label htmlFor="account-otp">Six-digit code</Label>
            <Input ref={codeInput} id="account-otp" className="account-otp" dir="ltr" inputMode="numeric" autoComplete="one-time-code"
              aria-describedby="code-hint" value={code} disabled={busy} placeholder="000000" onChange={event => {
                setCode(verificationDigits(event.target.value)); setError("");
              }} />
            <small id="code-hint" role="status">{sent ? "Check your inbox and spam folder. The code expires in 10 minutes." : "Already have a code? Enter it here."}</small>
          </div>
          <Button type="submit" variant={sent || code ? "default" : "outline"} disabled={busy || code.length !== 6}>Verify email</Button>
        </form>)}
        {page === "delete" && <form className="account-form" onSubmit={event => { event.preventDefault(); void removeAccount(); }}>
          <p>Rivnote will permanently delete your account, synced notes, tasks and projects you own. Members lose access and all devices are signed out.</p>
          <p className="muted">This library will stay on this device and can’t connect to another account. Copies on other devices and local backups remain. Cloud recovery copies may last up to 30 days.</p>
          <div className="field">
            <Label htmlFor="delete-password">Confirm your password</Label>
            <Input id="delete-password" type="password" autoComplete="current-password" disabled={busy} required maxLength={128}
              value={password} onChange={event => { setPassword(event.target.value); setError(""); }} />
          </div>
          <Label className="checkbox-label"><Checkbox disabled={busy} checked={understood} onCheckedChange={v => setUnderstood(v === true)} />I understand this can’t be undone.</Label>
          <Button variant="destructive" type="submit" disabled={busy || !understood || password.length < 12}>{busy ? "Deleting…" : "Permanently delete account"}</Button>
        </form>}
        {page === "security" && <>
          <p>Save your recovery code somewhere private, outside Rivnote. It lets you reset your password if you forget it.</p>
          {features.recoveryCode && <div className="account-recovery"><strong>Save this code now</strong><Input aria-label="Your recovery code" readOnly value={features.recoveryCode} onFocus={event => event.target.select()} /><small>It is only shown during this session.</small></div>}
          <p className="muted">Generating a code replaces your previous code. Recovery resets your password and signs out other devices.</p>
          <Button variant="outline" disabled={busy} onClick={() => void run({ type: "sync.recovery.create" })}>{busy ? "Generating…" : "Generate new recovery code"}</Button>
        </>}
        {page === "devices" && <>
          <p>Remove access for a device you no longer use.</p>
          <Button variant="outline" disabled={busy} onClick={() => void run({ type: "sync.devices" })}>{busy ? "Loading…" : "Refresh devices"}</Button>
          {features.devices.map(device => <div className="sync-device" key={device.id}><div><strong>{device.name}</strong><small>{device.current ? "This device · " : ""}Expires {new Date(device.expiresAt).toLocaleDateString()}</small></div>{!device.current && <Button variant="outline" disabled={busy} onClick={() => void run({ type: "sync.device.revoke", id: device.id })}>Remove access</Button>}</div>)}
          {!busy && !error && !features.devices.length && <p className="muted">No signed-in devices to show.</p>}
        </>}
        {error && <p ref={errorAlert} className="account-error" role="alert">{error}</p>}
      </div>}
    </DialogContent>
  </Dialog>;
}
