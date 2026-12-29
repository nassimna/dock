import { randomInt, scryptSync, timingSafeEqual } from "node:crypto";
import { Buffer } from "node:buffer";
import { betterAuth } from "better-auth";
import { hashPassword, verifyPassword } from "better-auth/crypto";
import { bearer } from "better-auth/plugins/bearer";
import { deleteAccountSchema, emailCodeSchema, recoveryEmailSchema, recoveryInputSchema, syncFeatureCommandSchema } from "../../../packages/contracts/src/sync-features.ts";
import { syncLoginSchema, syncTokenSchema } from "../../../packages/contracts/src/index.ts";
import { countFailure } from "./operations.ts";

export interface Statement {
  bind(...values: (string | number | null)[]): Statement;
  first<T>(): Promise<T | null>;
  all<T>(): Promise<{ results: T[]; meta: { changes: number; last_row_id: number; size_after?: number } }>;
}
export interface SyncEnvironment {
  EMAIL?: { send(message: { from: string; to: string; subject: string; text: string }): Promise<unknown> };
  EMAIL_FROM?: string;
  ALERT_EMAIL?: string;
  PASSWORD_PEPPER: string;
  BETTER_AUTH_SECRET: string;
  AUTH_LIMITER: { limit(options: { key: string }): Promise<{ success: boolean }> };
  DB: {
    prepare(sql: string): Statement;
    batch<T>(statements: Statement[]): Promise<{ results: T[] }[]>;
    exec(sql: string): Promise<unknown>;
  };
}

function hex(bytes: ArrayBuffer): string { return Buffer.from(bytes).toString("hex"); }
export function randomSecret(): string { return hex(crypto.getRandomValues(new Uint8Array(32)).buffer); }
export async function sha256(value: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}
async function hmac(value: string, secret: string): Promise<ArrayBuffer> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", key, encoder.encode(value));
}
function equal(left: string, right: string): boolean {
  return left.length === right.length && timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"));
}
async function verifyCredential(hash: string, password: string, pepper: string): Promise<boolean> {
  if (!hash.startsWith("rivnote-v1:")) return verifyPassword({ hash, password });
  const [, salt, expected] = hash.split(":");
  if (!salt || !expected || !/^[0-9a-f]{64}$/.test(salt) || !/^[0-9a-f]{64}$/.test(expected)) return false;
  const material = await hmac(password, pepper);
  return equal(scryptSync(Buffer.from(material), salt, 32, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 }).toString("hex"), expected);
}
// Internal Better Auth tokens never leave the Worker. Only a keyed derivative is
// usable by native clients, so a database dump cannot provide bearer credentials.
async function clientToken(env: SyncEnvironment, userId: string, token: string): Promise<string> {
  return `${userId}.${hex(await hmac(`rivnote-session:${userId}:${token}`, env.BETTER_AUTH_SECRET))}`;
}
export function createAuth(env: SyncEnvironment, origin: string, deviceName = "Rivnote device") {
  if (!env.BETTER_AUTH_SECRET || !env.PASSWORD_PEPPER) throw new Error("Authentication secrets are required.");
  let createdUserId: string | undefined;
  const auth = betterAuth({
    appName: "Rivnote",
    baseURL: origin,
    secret: env.BETTER_AUTH_SECRET,
    // The adapter's default error logger includes query filters such as account IDs.
    logger: { level: "error", log: () => console.error({ event: "rivnote.auth_error" }) },
    database: env.DB,
    user: { modelName: "auth_user" },
    account: { modelName: "auth_account" },
    verification: { modelName: "auth_verification" },
    session: {
      modelName: "auth_session", expiresIn: 30 * 86400, disableSessionRefresh: true,
      additionalFields: {
        deviceName: { type: "string", required: true, input: false },
        tokenHash: { type: "string", required: true, input: false, returned: false },
      },
    },
    emailAndPassword: {
      enabled: true, minPasswordLength: 12, maxPasswordLength: 128,
      password: { hash: hashPassword, verify: ({ hash, password }) => verifyCredential(hash, password, env.PASSWORD_PEPPER) },
    },
    advanced: { database: { generateId: () => crypto.randomUUID() } },
    rateLimit: { enabled: false }, // Public requests use the Worker AUTH_LIMITER binding.
    plugins: [bearer()],
    databaseHooks: {
      user: { create: { after: async user => { createdUserId = user.id; } } },
      session: { create: { before: async session => ({ data: {
        ...session,
        deviceName,
        tokenHash: await sha256(await clientToken(env, session.userId, session.token)),
      } }) } },
    },
  });
  return Object.assign(auth, { createdUserId: () => createdUserId });
}
export type Auth = ReturnType<typeof createAuth>;
export interface Identity { id: string; email: string; emailVerified: boolean; tokenHash: string; internalToken: string | null }
const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { "Cache-Control": "no-store" } });

export async function authenticateRequest(auth: Auth, env: SyncEnvironment, request: Request): Promise<Identity | null> {
  const parsed = syncTokenSchema.safeParse(request.headers.get("Authorization")?.replace(/^Bearer /, ""));
  if (!parsed.success) return null;
  const userId = parsed.data.split(".")[0]!;
  const tokenHash = await sha256(parsed.data);
  const modern = await env.DB.prepare("SELECT token FROM auth_session WHERE userId = ? AND tokenHash = ?").bind(userId, tokenHash).first<{ token: string }>();
  if (modern) {
    const session = await auth.api.getSession({ headers: new Headers({ Authorization: `Bearer ${modern.token}` }) });
    return session?.user.id === userId ? { id: userId, email: session.user.email, emailVerified: session.user.emailVerified, tokenHash, internalToken: modern.token } : null;
  }
  const legacy = await env.DB.prepare(`SELECT a.id, a.email, u.emailVerified FROM sessions s JOIN accounts a ON a.id = s.account_id
    JOIN auth_user u ON u.id = a.id AND u.email = a.email
    WHERE s.account_id = ? AND s.token_hash = ? AND s.expires_at > ?`)
    .bind(userId, tokenHash, new Date().toISOString()).first<{ id: string; email: string; emailVerified: number }>();
  return legacy ? { ...legacy, emailVerified: Boolean(legacy.emailVerified), tokenHash, internalToken: null } : null;
}
export async function deletedAccount(env: SyncEnvironment, request: Request) {
  const parsed = syncTokenSchema.safeParse(request.headers.get("Authorization")?.replace(/^Bearer /, ""));
  if (!parsed.success) return undefined;
  const receipt = await env.DB.prepare("SELECT 1 FROM deletion_receipts WHERE fingerprint = ? AND expires_at > ?")
    .bind(await sha256(parsed.data), new Date().toISOString()).first();
  return receipt ? parsed.data.split(".")[0] : undefined;
}

async function limited(env: SyncEnvironment, request: Request, purpose: string, email?: string) {
  const key = email ? `rivnote:${purpose}:email:${email}` : `rivnote:${purpose}:ip:${request.headers.get("CF-Connecting-IP") ?? "local"}`;
  return !(await env.AUTH_LIMITER.limit({ key })).success;
}
async function credentials(auth: Auth, env: SyncEnvironment, token: string) {
  const session = await auth.api.getSession({ headers: new Headers({ Authorization: `Bearer ${token}` }) });
  if (!session) throw new Error("The new session could not be opened.");
  return { accountId: session.user.id, email: session.user.email,
    token: await clientToken(env, session.user.id, token), expiresAt: session.session.expiresAt.toISOString() };
}
export async function signIn(env: SyncEnvironment, request: Request, body: unknown): Promise<Response> {
  if (await limited(env, request, "auth")) return json({ error: "Too many sign-in attempts. Try again in a minute." }, 429);
  const parsed = syncLoginSchema.safeParse(body);
  if (!parsed.success) return json({ error: "Enter a valid email and a password of 12–128 characters." }, 400);
  if (await limited(env, request, "auth", parsed.data.email)) return json({ error: "Too many sign-in attempts. Try again in a minute." }, 429);
  const name = (body as { deviceName?: unknown }).deviceName;
  const deviceName = typeof name === "string" ? name.trim().slice(0, 100) || undefined : undefined;
  const auth = createAuth(env, new URL(request.url).origin, deviceName);
  const signup = new URL(request.url).pathname === "/auth/signup";
  // D1 cannot roll back Better Auth's multi-step signup. Compensate only for a
  // user created by this request whose credential insert did not complete.
  const removeIncompleteSignup = async () => {
    const id = auth.createdUserId();
    if (!id) return;
    await env.DB.batch([
      env.DB.prepare(`DELETE FROM accounts WHERE id = ? AND NOT EXISTS (SELECT 1 FROM auth_account WHERE userId = ?)`).bind(id, id),
      env.DB.prepare(`DELETE FROM auth_user WHERE id = ? AND NOT EXISTS (SELECT 1 FROM auth_account WHERE userId = ?)`).bind(id, id),
    ]);
  };
  let response: Response;
  try {
    response = signup
      ? await auth.api.signUpEmail({ body: { ...parsed.data, name: parsed.data.email }, asResponse: true })
      : await auth.api.signInEmail({ body: parsed.data, asResponse: true });
  } catch (cause) {
    if (signup) await removeIncompleteSignup();
    throw cause;
  }
  if (!response.ok) {
    if (signup) await removeIncompleteSignup();
    if (response.status === 401) return json({ error: "Email or password is incorrect." }, 401);
    if (signup && response.status === 422) return json({ error: "Unable to create this account. Try signing in." }, 409);
    return json({ error: "The account service could not complete this request. Try again." }, response.status);
  }
  const result = await response.json() as { token: string };
  const session = await credentials(auth, env, result.token);
  if (!signup) return json(session);
  const recoveryCode = randomSecret();
  await env.DB.batch([env.DB.prepare("UPDATE accounts SET recovery_hash = ? WHERE id = ? AND recovery_hash IS NULL").bind(await sha256(recoveryCode), session.accountId)]);
  return json({ ...session, recoveryCode });
}

type Background = { waitUntil(promise: Promise<unknown>): void };

async function recoveryMail(env: SyncEnvironment, ctx: Background | undefined, send: () => Promise<void>) {
  const delivery = send().catch(() => countFailure(env, "/auth/recover/email", 503, 0));
  if (ctx) ctx.waitUntil(delivery);
  else await delivery;
}

async function emailDigest(env: SyncEnvironment, email: string, code: string) {
  return hex(await hmac(`rivnote:password-reset:${email}:${code}`, env.BETTER_AUTH_SECRET));
}

export async function requestRecoveryEmail(env: SyncEnvironment, request: Request, body: unknown, ctx?: Background) {
  const parsed = recoveryEmailSchema.safeParse(body);
  if (!parsed.success) return json({ error: "Enter a valid email address." }, 400);
  const { email, expectedAccountId } = parsed.data;
  if (await limited(env, request, "recovery-mail") || await limited(env, request, "recovery-mail", email))
    return json({ error: "Too many requests. Try again in a minute." }, 429);
  if (!env.EMAIL || !env.EMAIL_FROM) return json({ error: "Recovery email is unavailable." }, 503);
  const mail = env.EMAIL, from = env.EMAIL_FROM;
  // Keep the response independent of account existence, eligibility and delivery time.
  await recoveryMail(env, ctx, async () => {
    const code = randomSecret(), digest = await emailDigest(env, email, code);
    const now = Date.now();
    const target = await env.DB.prepare(`INSERT INTO recovery_emails(account_id, email, digest, expires_at)
      SELECT a.id, a.email, ?, ? FROM accounts a JOIN auth_user u ON u.id = a.id AND u.email = a.email
      LEFT JOIN recovery_emails r ON r.account_id = a.id AND r.email = a.email
      WHERE a.email = ? AND (? IS NULL OR a.id = ?)
        AND (u.emailVerified = 1 OR (a.id = ? AND r.approved_until > ?))
        AND EXISTS (SELECT 1 FROM auth_account WHERE userId = a.id AND providerId = 'credential')
      ON CONFLICT(account_id) DO UPDATE SET digest = excluded.digest, expires_at = excluded.expires_at
        WHERE recovery_emails.email = excluded.email AND recovery_emails.expires_at <= ?
      RETURNING account_id, email`)
      .bind(digest, now + 600_000, email, expectedAccountId ?? null, expectedAccountId ?? null, expectedAccountId ?? null, now, now)
      .first<{ account_id: string; email: string }>();
    if (!target) return;
    try {
      await mail.send({
        from, to: target.email, subject: "Reset your Rivnote password",
        text: `Your one-time Rivnote recovery code is:\n\n${code}\n\nIn Rivnote, choose Forgot password?, enter a new password and paste this code within 10 minutes. A successful reset signs out other devices. Never share this code. If you did not request it, ignore this message. Your password has not changed.`,
      });
    } catch (error) {
      await env.DB.prepare("UPDATE recovery_emails SET digest = NULL, expires_at = 0 WHERE account_id = ? AND digest = ?")
        .bind(target.account_id, digest).all();
      throw error;
    }
  });
  return json({ accepted: true }, 202);
}

// Check the approval again in the atomic claim. An address alone never proves ownership of an old, unverified library.
const validRecoveryEmail = `EXISTS (
  SELECT 1 FROM recovery_emails r JOIN auth_user u ON u.id = r.account_id AND u.email = r.email
  WHERE r.account_id = accounts.id AND r.email = accounts.email AND r.digest = ?
    AND r.expires_at > unixepoch() * 1000
    AND (u.emailVerified = 1 OR (r.account_id = ? AND r.approved_until > unixepoch() * 1000)))`;

export async function recoverAccount(auth: Auth, env: SyncEnvironment, request: Request, body: unknown, ctx?: Background): Promise<Response> {
  if (await limited(env, request, "recovery")) return json({ error: "Too many recovery attempts. Try again in a minute." }, 429);
  const parsed = recoveryInputSchema.safeParse(body);
  if (!parsed.success) return json({ error: "Enter your email, recovery code, and a password of 12–128 characters." }, 400);
  const { email, password, recoveryCode, expectedAccountId } = parsed.data;
  if (await limited(env, request, "recovery", email)) return json({ error: "Too many recovery attempts. Try again in a minute." }, 429);
  const proof = [await emailDigest(env, email, recoveryCode.toLowerCase()), expectedAccountId ?? null];
  const user = await env.DB.prepare(`SELECT id, recovery_hash, ${validRecoveryEmail} AS mailed FROM accounts WHERE email = ?`)
    .bind(...proof, email).first<{ id: string; recovery_hash: string | null; mailed: number }>();
  const suppliedHash = await sha256(recoveryCode.toLowerCase());
  if (!user || expectedAccountId && expectedAccountId !== user.id ||
      (!user.mailed && (!user.recovery_hash || !equal(suppliedHash, user.recovery_hash))))
    return json({ error: "Email or recovery code is incorrect." }, 401);
  const context = await auth.$context;
  const passwordHash = await context.password.hash(password);
  const replacement = randomSecret(), replacementHash = await sha256(replacement);
  const internalToken = randomSecret(), token = await clientToken(env, user.id, internalToken), tokenHash = await sha256(token);
  const now = new Date().toISOString(), expiresAt = new Date(Date.now() + 30 * 86400_000).toISOString();
  // D1 batches are atomic; Better Auth's interactive transactions are unsupported
  // here. Claim the recovery code, change credentials and revoke both session
  // generations together so concurrent recovery cannot partially reset an account.
  const result = await env.DB.batch([
    env.DB.prepare(`UPDATE accounts SET recovery_hash = ? WHERE id = ? AND email = ?
      AND ${user.mailed ? validRecoveryEmail : "recovery_hash = ?"}
      AND EXISTS (SELECT 1 FROM auth_account WHERE userId = ? AND providerId = 'credential')`)
      .bind(replacementHash, user.id, email, ...(user.mailed ? proof : [suppliedHash]), user.id),
    env.DB.prepare(`UPDATE auth_account SET password = ?, updatedAt = ? WHERE userId = ? AND providerId = 'credential'
      AND EXISTS (SELECT 1 FROM accounts WHERE id = ? AND recovery_hash = ?)`).bind(passwordHash, now, user.id, user.id, replacementHash),
    env.DB.prepare("DELETE FROM sessions WHERE account_id = ? AND EXISTS (SELECT 1 FROM accounts WHERE id = ? AND recovery_hash = ?)").bind(user.id, user.id, replacementHash),
    env.DB.prepare("DELETE FROM auth_session WHERE userId = ? AND EXISTS (SELECT 1 FROM accounts WHERE id = ? AND recovery_hash = ?)").bind(user.id, user.id, replacementHash),
    env.DB.prepare("DELETE FROM email_challenges WHERE account_id = ? AND EXISTS (SELECT 1 FROM accounts WHERE id = ? AND recovery_hash = ?)").bind(user.id, user.id, replacementHash),
    env.DB.prepare(`INSERT INTO auth_session(id, userId, token, expiresAt, createdAt, updatedAt, deviceName, tokenHash)
      SELECT ?, id, ?, ?, ?, ?, 'Recovered Rivnote device', ? FROM accounts WHERE id = ? AND recovery_hash = ?`)
      .bind(crypto.randomUUID(), internalToken, expiresAt, now, now, tokenHash, user.id, replacementHash),
    env.DB.prepare("SELECT id FROM auth_session WHERE tokenHash = ?").bind(tokenHash),
  ]);
  if (!result.at(-1)?.results.length) return json({ error: "The recovery code was already used. Try your latest code." }, 401);
  if (user.mailed) await recoveryMail(env, ctx, async () => {
    if (!env.EMAIL || !env.EMAIL_FROM) throw new Error("Recovery email is unavailable.");
    await env.EMAIL.send({
      from: env.EMAIL_FROM, to: email, subject: "Your Rivnote password changed",
      text: "Your password was reset and other devices were signed out. Save the replacement recovery code somewhere private. If this was unexpected, secure your mailbox and contact the Rivnote operator.",
    });
  });
  return json({ ...await credentials(auth, env, internalToken), recoveryCode: replacement });
}

export async function manageAccount(auth: Auth, env: SyncEnvironment, request: Request, identity: Identity, readBody: () => Promise<unknown>): Promise<Response | null> {
  const { id, tokenHash, internalToken } = identity;
  const url = new URL(request.url);
  if (url.pathname === "/account" && request.method === "GET") return json({ accountId: id, email: identity.email, emailVerified: identity.emailVerified });
  if (request.method === "POST" && (url.pathname === "/account/verification" || url.pathname === "/account/verify")) {
    if (identity.emailVerified) return json({ emailVerified: true });
    const send = url.pathname === "/account/verification";
    if (await limited(env, request, send ? "mail" : "verify") || await limited(env, request, send ? "mail" : "verify", identity.email))
      return json({ error: "Too many attempts. Try again in a minute." }, 429);
    const digest = async (code: string) =>
      hex(await hmac(`rivnote-email:${id}:${identity.email}:${code}`, env.BETTER_AUTH_SECRET));
    const now = Date.now();
    if (send) {
      if (!env.EMAIL || !env.EMAIL_FROM) return json({ error: "Email delivery is unavailable. Private sync still works." }, 503);
      const code = String(randomInt(1_000_000)).padStart(6, "0");
      const hash = await digest(code);
      const reserved = await env.DB.prepare(`INSERT INTO email_challenges(account_id, digest, sent_at, expires_at)
        VALUES(?, ?, ?, ?) ON CONFLICT(account_id) DO UPDATE SET digest = excluded.digest, sent_at = excluded.sent_at,
        expires_at = excluded.expires_at, attempts = 0 WHERE email_challenges.sent_at <= ? RETURNING account_id`)
        .bind(id, hash, now, now + 600_000, now - 60_000).first();
      if (!reserved) return json({ error: "Wait one minute before requesting another code." }, 429);
      try {
        await env.EMAIL.send({
          from: env.EMAIL_FROM, to: identity.email, subject: "Verify your email for Rivnote",
          text: `Your Rivnote verification code is ${code}.\n\nEnter it in Rivnote within 10 minutes to use shared projects. Never share this code. If you didn't request it, ignore this email.`,
        });
      } catch {
        await env.DB.prepare("DELETE FROM email_challenges WHERE account_id = ? AND digest = ?").bind(id, hash).all();
        return json({ error: "Could not send the verification email. Try again later. Private sync still works." }, 503);
      }
      return json({ sent: true });
    }
    const parsed = emailCodeSchema.safeParse((await readBody() as { code?: unknown } | null)?.code);
    if (!parsed.success) return json({ error: "Enter the six digits in your verification email." }, 400);
    const result = await env.DB.batch([
      env.DB.prepare(`UPDATE auth_user SET emailVerified = 1, updatedAt = ? WHERE id = ? AND email = ? AND emailVerified = 0
        AND EXISTS (SELECT 1 FROM email_challenges WHERE account_id = ? AND digest = ? AND expires_at > ? AND attempts < 5)
        RETURNING id`).bind(new Date(now).toISOString(), id, identity.email, id, await digest(parsed.data), now),
      env.DB.prepare("UPDATE email_challenges SET attempts = attempts + 1 WHERE account_id = ? AND attempts < 5").bind(id),
      env.DB.prepare(`DELETE FROM email_challenges WHERE account_id = ? AND
        (expires_at <= ? OR EXISTS (SELECT 1 FROM verified_accounts WHERE id = ?))`).bind(id, now, id),
    ]);
    if (!result[0]?.results.length) return json({ error: "The code is incorrect or expired. Request a new code if needed." }, 400);
    return json({ emailVerified: true });
  }
  if (url.pathname === "/account/delete" && request.method === "POST") {
    if (await limited(env, request, "delete", identity.email) || await limited(env, request, "delete"))
      return json({ error: "Too many attempts. Try again in a minute." }, 429);
    const parsed = deleteAccountSchema.safeParse(await readBody());
    if (!parsed.success || parsed.data.email !== identity.email)
      return json({ error: "Confirm your signed-in email and password." }, 400);
    const credential = await env.DB.prepare("SELECT password FROM auth_account WHERE userId = ? AND providerId = 'credential'")
      .bind(id).first<{ password: string }>();
    if (!credential?.password || !await verifyCredential(credential.password, parsed.data.password, env.PASSWORD_PEPPER))
      return json({ error: "Your password is incorrect. The account is unchanged." }, 403);
    const now = new Date().toISOString();
    const removed = await env.DB.prepare(`DELETE FROM accounts WHERE id = ? AND email = ?
      AND EXISTS (SELECT 1 FROM auth_account WHERE userId = accounts.id AND providerId = 'credential' AND password = ?)
      AND (EXISTS (SELECT 1 FROM auth_session WHERE userId = accounts.id AND tokenHash = ? AND expiresAt > ?)
        OR EXISTS (SELECT 1 FROM sessions WHERE account_id = accounts.id AND token_hash = ? AND expires_at > ?))
      RETURNING id`).bind(id, identity.email, credential.password, tokenHash, now, tokenHash, now).first<{ id: string }>();
    if (!removed) return json({ error: "The account changed. Sign in again before deleting it." }, 401);
    return json({ deleted: true, accountId: id });
  }
  if (url.pathname === "/auth/logout" && request.method === "POST") {
    if (internalToken) await auth.api.signOut({ headers: new Headers({ Authorization: `Bearer ${internalToken}` }) });
    else await env.DB.batch([env.DB.prepare("DELETE FROM sessions WHERE token_hash = ? AND account_id = ?").bind(tokenHash, id)]);
    return json({ ok: true });
  }
  if (url.pathname === "/auth/recovery" && request.method === "POST") {
    const recoveryCode = randomSecret();
    await env.DB.batch([env.DB.prepare("UPDATE accounts SET recovery_hash = ? WHERE id = ?").bind(await sha256(recoveryCode), id)]);
    return json({ recoveryCode });
  }
  if (url.pathname === "/auth/devices" && request.method === "GET") {
    const modern = await env.DB.prepare("SELECT tokenHash, deviceName, expiresAt FROM auth_session WHERE userId = ? AND expiresAt > ? ORDER BY expiresAt DESC").bind(id, new Date().toISOString()).all<{ tokenHash: string; deviceName: string; expiresAt: string }>();
    const legacy = await env.DB.prepare("SELECT token_hash, device_name, expires_at FROM sessions WHERE account_id = ? AND expires_at > ? ORDER BY expires_at DESC").bind(id, new Date().toISOString()).all<{ token_hash: string; device_name: string; expires_at: string }>();
    return json({ devices: [
      ...modern.results.map(s => ({ id: s.tokenHash, name: s.deviceName, expiresAt: new Date(s.expiresAt).toISOString(), current: s.tokenHash === tokenHash })),
      ...legacy.results.map(s => ({ id: s.token_hash, name: s.device_name, expiresAt: s.expires_at, current: s.token_hash === tokenHash })),
    ] });
  }
  if (url.pathname === "/auth/revoke" && request.method === "POST") {
    const parsed = syncFeatureCommandSchema.safeParse({ ...await readBody() as object, type: "sync.device.revoke" });
    if (!parsed.success || parsed.data.type !== "sync.device.revoke") return json({ error: "Invalid device." }, 400);
    if (parsed.data.id === tokenHash) return json({ error: "Use Disconnect to sign out this device." }, 400);
    // The public identifier is a hash, never Better Auth's internal session token.
    const device = await env.DB.prepare("SELECT token FROM auth_session WHERE userId = ? AND tokenHash = ?").bind(id, parsed.data.id).first<{ token: string }>();
    if (device) await (await auth.$context).internalAdapter.deleteSession(device.token);
    await env.DB.batch([env.DB.prepare("DELETE FROM sessions WHERE account_id = ? AND token_hash = ?").bind(id, parsed.data.id)]);
    return json({ ok: true });
  }
  return null;
}
