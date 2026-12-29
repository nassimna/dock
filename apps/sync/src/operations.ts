import { trashRetentionMs } from "../../../packages/contracts/src/index.ts";
import type { SyncEnvironment } from "./auth.ts";

export async function expireTrash(env: SyncEnvironment, now = Date.now()) {
  return env.DB.prepare(`UPDATE records AS r SET payload = (
      SELECT marker FROM record_tombstones t WHERE t.account_id = r.account_id AND t.item_id = r.item_id
    ), version = version + 1, mutation_id = lower(hex(randomblob(16)))
    WHERE rowid IN (SELECT rowid FROM records WHERE json_extract(payload, '$.deletedAt') > '1970-01-01T00:00:00.000Z'
      AND json_extract(payload, '$.deletedAt') < ? ORDER BY json_extract(payload, '$.deletedAt') LIMIT 100)
    RETURNING item_id`).bind(new Date(now - trashRetentionMs).toISOString()).all();
}

type Counters = { errors: number; slow: number; delivery: number; last_check: number; last_alert: number };

async function readHealth(env: SyncEnvironment) {
  if (!env.PASSWORD_PEPPER || !env.BETTER_AUTH_SECRET || !env.EMAIL || !env.EMAIL_FROM || !env.ALERT_EMAIL)
    throw new Error("Missing service configuration.");
  const result = await env.DB.prepare(`SELECT * FROM service_health WHERE id = 1 AND
    (SELECT count(*) FROM sqlite_schema WHERE name IN
      ('records_created','records_updated','erase_sync_account','record_tombstones','verified_memberships','email_challenges','retire_shared_project',
       'recovery_emails','expire_recovery_email')) = 9`)
    .all<Counters>();
  const counters = result.results[0];
  if (!counters) throw new Error("Incomplete sync schema.");
  return { ...counters, bytes: result.meta.size_after ?? 0 };
}

export async function ready(env: SyncEnvironment) {
  try {
    const state = await readHealth(env);
    return Date.now() - state.last_check < 15 * 60_000;
  } catch { return false; }
}

export async function countFailure(env: SyncEnvironment, path: string, status: number, ms: number) {
  const delivery = (path === "/account/verification" || path === "/auth/recover/email") && status >= 500;
  const area = delivery ? "email" : path.startsWith("/auth/") ? "auth" : path === "/health" ? "health" : "sync";
  console.warn({ event: "rivnote.request", area, status, ms });
  try {
    await env.DB.prepare("UPDATE service_health SET errors = errors + ?, slow = slow + ?, delivery = delivery + ? WHERE id = 1")
      .bind(Number(status >= 500), Number(ms >= 2000), Number(delivery)).all();
  } catch {
    console.error({ event: "rivnote.counters_unavailable" });
  }
}

async function alert(env: SyncEnvironment, message: string) {
  if (!env.EMAIL || !env.EMAIL_FROM || !env.ALERT_EMAIL) throw new Error("Service alerts are not configured.");
  await env.EMAIL.send({
    from: env.EMAIL_FROM, to: env.ALERT_EMAIL, subject: "Rivnote sync needs attention",
    text: `${message}\n\nCheck the Worker’s /health response, recent Rivnote request logs and D1 metrics in Cloudflare. Pause rollout if checks fail. Do not restore production without reconciling newer edits and deletions.`,
  });
}

export async function maintain(env: SyncEnvironment, now = Date.now()) {
  const iso = new Date(now).toISOString();
  let state;
  let expired;
  try {
    state = await readHealth(env);
    expired = (await expireTrash(env, now)).results.length;
    await env.DB.batch([
      env.DB.prepare("DELETE FROM email_challenges WHERE rowid IN (SELECT rowid FROM email_challenges WHERE expires_at <= ? LIMIT 500)").bind(now),
      env.DB.prepare("DELETE FROM recovery_emails WHERE rowid IN (SELECT rowid FROM recovery_emails WHERE expires_at <= ? AND approved_until <= ? LIMIT 500)").bind(now, now),
      env.DB.prepare("DELETE FROM deletion_receipts WHERE rowid IN (SELECT rowid FROM deletion_receipts WHERE expires_at <= ? LIMIT 500)").bind(iso),
      env.DB.prepare("DELETE FROM sessions WHERE rowid IN (SELECT rowid FROM sessions WHERE expires_at <= ? LIMIT 500)").bind(iso),
      env.DB.prepare("DELETE FROM auth_session WHERE rowid IN (SELECT rowid FROM auth_session WHERE expiresAt <= ? LIMIT 500)").bind(iso),
    ]);
  } catch {
    console.error({ event: "rivnote.maintenance_failed" });
    // Independent of D1, even when reading the alert cooldown is impossible.
    if (new Date(now).getUTCMinutes() % 30 < 5) await alert(env, "Rivnote could not reach its database or finish scheduled maintenance.");
    throw new Error("Rivnote maintenance failed.");
  }
  const warnings: string[] = [];
  if (state.errors >= 3) warnings.push(`${state.errors} server errors since the previous check.`);
  if (state.slow >= 3) warnings.push(`${state.slow} requests took at least two seconds.`);
  if (state.delivery) warnings.push("A verification email or password reset message could not be sent. Check Email Service delivery logs.");
  if (state.bytes >= 400_000_000) warnings.push("D1 storage has reached 400 MB. Check plan capacity before adding users.");
  if (expired === 100) warnings.push("The full trash cleanup batch was used. Check for a retention backlog.");
  if (now - state.last_check >= 15 * 60_000) warnings.push("More than 15 minutes elapsed between successful service checks.");
  const notify = warnings.length > 0 && now - state.last_alert >= 60 * 60_000;
  if (notify) {
    try { await alert(env, warnings.join("\n")); }
    catch {
      console.error({ event: "rivnote.alert_delivery_failed" });
      throw new Error("Rivnote alert delivery failed.");
    }
  }
  // Preserve events that arrived during the sweep or while sending mail.
  await env.DB.prepare(`UPDATE service_health SET last_check = ?, last_alert = max(last_alert, ?),
    errors = max(0, errors - ?), slow = max(0, slow - ?), delivery = max(0, delivery - ?) WHERE id = 1`)
    .bind(now, notify ? now : 0, state.errors, state.slow, state.delivery).all();
  console.info({ event: "rivnote.maintenance", expired, errors: state.errors, slow: state.slow, delivery: state.delivery,
    bytes: state.bytes, notified: notify });
}
