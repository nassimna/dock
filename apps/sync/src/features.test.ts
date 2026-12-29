import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { commandSchema, itemInputSchema, purgedAt, syncItemSchema, syncSessionSchema, trashRetentionMs } from "../../../packages/contracts/src/index.ts";
import { countFailure, expireTrash, maintain } from "./operations.ts";
import { startSyncFixture } from "./server.fixture.ts";
import { RivnoteDatabase } from "../../desktop/src/main/database.ts";
import { RivnoteSync } from "../../desktop/src/main/sync.ts";
import { RivnoteSync as CoreSync } from "../../../packages/core/src/sync.ts";

async function fixture() {
  assert.ok(process.env.RIVNOTE_TEST_ROOT, "Use task-owned disk-backed test storage.");
  const directory = mkdtempSync(join(process.env.RIVNOTE_TEST_ROOT, "sync-features-"));
  const server = await startSyncFixture(directory);
  const request = (path: string, body?: unknown, token?: string) => fetch(server.endpoint + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const signup = async (email: string) => {
    const response = await request("/auth/signup", { email, password: "long-test-password-2026", deviceName: "Test Mac" });
    assert.equal(response.status, 200);
    return response.json() as Promise<{ accountId: string; email: string; token: string; expiresAt: string; recoveryCode: string }>;
  };
  const verify = async (user: { email: string; token: string }) => {
    const response = await request("/account/verification", {}, user.token);
    assert.equal(response.status, 200);
    const message = server.mail.at(-1)!;
    assert.equal(message.to, user.email);
    const code = message.text.match(/\b[0-9]{6}\b/)![0];
    assert.equal((await request("/account/verify", { code }, user.token)).status, 200);
  };
  return { server, request, signup, verify, async close() { await server.close(); rmSync(directory, { recursive: true }); } };
}

test("recovery codes rotate, reset revokes old sessions, and device revocation is account-scoped", async () => {
  const f = await fixture();
  try {
    const a = await f.signup("recovery@example.com");
    const b = await f.signup("other@example.com");
    assert.match(a.recoveryCode, /^[0-9a-f]{64}$/);
    assert.notEqual(f.server.database.prepare("SELECT recovery_hash FROM accounts WHERE id = ?").get(a.accountId)!.recovery_hash, a.recoveryCode);
    const second = syncSessionSchema.parse(await (await f.request("/auth/login", { email: a.email, password: "long-test-password-2026", deviceName: "Second Mac" })).json());
    const devices = await (await f.request("/auth/devices", undefined, a.token)).json() as { devices: { id: string; name: string; current: boolean }[] };
    assert.equal(devices.devices.length, 2);
    const otherDevice = devices.devices.find(device => !device.current)!;
    assert.equal(otherDevice.name, "Second Mac");
    assert.equal((await f.request("/auth/revoke", { id: otherDevice.id }, b.token)).status, 200);
    assert.equal((await f.request("/account", undefined, second.token)).status, 200);
    assert.equal((await f.request("/auth/revoke", { id: otherDevice.id }, a.token)).status, 200);
    assert.equal((await f.request("/account", undefined, second.token)).status, 401);
    assert.equal((await f.request("/auth/recover", { email: a.email, password: "new-test-password-2026", recoveryCode: "0".repeat(64) })).status, 401);
    const recoveredResponse = await f.request("/auth/recover", { email: a.email, password: "new-test-password-2026", recoveryCode: a.recoveryCode });
    assert.equal(recoveredResponse.status, 200);
    const recovered = await recoveredResponse.json() as { token: string; recoveryCode: string };
    assert.notEqual(recovered.recoveryCode, a.recoveryCode);
    assert.equal((await f.request("/account", undefined, a.token)).status, 401);
    assert.equal((await f.request("/account", undefined, recovered.token)).status, 200);
    assert.equal((await f.request("/auth/recover", { email: a.email, password: "next-test-password-2026", recoveryCode: a.recoveryCode })).status, 401);
    assert.equal((await f.request("/auth/login", { email: a.email, password: "new-test-password-2026" })).status, 200);
  } finally { await f.close(); }
});

test("email recovery on a verified account is private, single-use and separate from the saved code", async () => {
  const f = await fixture();
  const { database, mail, env } = f.server;
  try {
    const a = await f.signup("verified-recovery@example.com");
    const b = await f.signup("another-recovery@example.com");
    await f.verify(a);
    mail.length = 0;
    const send = async (email: string) => {
      const response = await f.request("/auth/recover/email", { email });
      assert.equal(response.status, 202);
      assert.deepEqual(await response.json(), { accepted: true });
    };
    await send("absent@example.com"); await send(b.email);
    assert.equal(mail.length, 0);
    const saved = database.prepare("SELECT recovery_hash FROM accounts WHERE id = ?").get(a.accountId);
    await Promise.all([send(a.email), send(a.email.toUpperCase())]);
    assert.equal(mail.length, 1);
    const code = mail[0]!.text.match(/\b[a-f0-9]{64}\b/)![0];
    assert.equal(mail[0]!.to, a.email);
    assert.deepEqual(database.prepare("SELECT recovery_hash FROM accounts WHERE id = ?").get(a.accountId), saved);
    const challenge = database.prepare("SELECT * FROM recovery_emails WHERE account_id = ?").get(a.accountId)!;
    assert.ok(!JSON.stringify(challenge).includes(code));
    assert.ok(Number(challenge.expires_at) > Date.now() + 590_000 && Number(challenge.expires_at) <= Date.now() + 600_000);
    const reset = { email: a.email, recoveryCode: code, password: "new-verified-test-password" };
    assert.equal((await f.request("/auth/recover", { ...reset, email: b.email })).status, 401);
    assert.equal((await f.request("/auth/recover", { ...reset, expectedAccountId: b.accountId })).status, 401);
    database.exec("UPDATE recovery_emails SET expires_at = 0");
    assert.equal((await f.request("/auth/recover", reset)).status, 401);
    await maintain(env);
    assert.equal(database.prepare("SELECT COUNT(*) n FROM recovery_emails").get()!.n, 0);
    await send(a.email);
    reset.recoveryCode = mail.at(-1)!.text.match(/\b[a-f0-9]{64}\b/)![0];
    assert.notEqual(reset.recoveryCode, code);
    database.exec("CREATE TRIGGER reject_reset BEFORE INSERT ON auth_session BEGIN SELECT RAISE(ABORT, 'test failure'); END");
    assert.equal((await f.request("/auth/recover", reset)).status, 503);
    assert.equal((await f.request("/account", undefined, a.token)).status, 200);
    assert.equal(database.prepare("SELECT COUNT(*) n FROM recovery_emails").get()!.n, 1);
    database.exec("DROP TRIGGER reject_reset");
    const results = await Promise.all([f.request("/auth/recover", reset), f.request("/auth/recover", reset)]);
    assert.deepEqual(results.map(r => r.status).sort(), [200, 401]);
    const session = await results.find(r => r.ok)!.json() as { recoveryCode: string; token: string };
    assert.equal((await f.request("/account", undefined, session.token)).status, 200);
    assert.equal((await f.request("/account", undefined, a.token)).status, 401);
    assert.equal((await f.request("/account", undefined, b.token)).status, 200);
    assert.equal((await f.request("/auth/recover", { ...reset, recoveryCode: a.recoveryCode })).status, 401);
    assert.equal((await f.request("/auth/recover", reset)).status, 401);
    assert.equal((await f.request("/auth/login", { email: a.email, password: reset.password })).status, 200);
    assert.equal(database.prepare("SELECT COUNT(*) n FROM recovery_emails").get()!.n, 0);
    assert.equal(mail.length, 3);
    assert.match(mail.at(-1)!.subject, /password changed/);
    for (const value of [reset.password, code, reset.recoveryCode, session.recoveryCode]) assert.ok(!mail.at(-1)!.text.includes(value));
  } finally { await f.close(); }
});

test("unverified email recovery requires an operator grant for the bound account through redemption", async () => {
  const f = await fixture();
  const { database, mail } = f.server;
  try {
    const a = await f.signup("approved@example.com");
    const b = await f.signup("different@example.com");
    const send = (email: string, expectedAccountId?: string) => f.request("/auth/recover/email", { email, expectedAccountId });
    const grant = database.prepare("INSERT INTO recovery_emails(account_id, email, approved_until) VALUES(?, ?, ?)");
    await send(a.email, a.accountId);
    grant.run(a.accountId, a.email, Date.now() + 1_200_000);
    await send(a.email);
    await send(a.email, b.accountId);
    await send(b.email, b.accountId);
    assert.equal(mail.length, 0);
    await send(a.email, a.accountId);
    assert.equal(mail.length, 1);
    assert.equal(mail[0]!.to, a.email);
    const reset = { email: a.email, expectedAccountId: a.accountId, password: "changed-test-password",
      recoveryCode: mail[0]!.text.match(/\b[a-f0-9]{64}\b/)![0] };
    assert.equal((await f.request("/auth/recover", { ...reset, expectedAccountId: undefined })).status, 401);
    database.exec("UPDATE recovery_emails SET approved_until = 0");
    assert.equal((await f.request("/auth/recover", reset)).status, 401);
    assert.equal((await f.request("/account", undefined, a.token)).status, 200);
    assert.equal((await f.request("/auth/recovery", {}, a.token)).status, 200);
    assert.equal(database.prepare("SELECT COUNT(*) n FROM recovery_emails").get()!.n, 0);
    grant.run(a.accountId, a.email, Date.now() + 1_200_000);
    await send(a.email, a.accountId);
    assert.equal((await f.request("/auth/recover", reset)).status, 401);
    reset.recoveryCode = mail.at(-1)!.text.match(/\b[a-f0-9]{64}\b/)![0];
    assert.equal((await f.request("/auth/recover", reset)).status, 200);
    assert.equal(database.prepare("SELECT emailVerified FROM auth_user WHERE id = ?").get(a.accountId)!.emailVerified, 0);
    assert.equal(database.prepare("SELECT COUNT(*) n FROM recovery_emails").get()!.n, 0);
    assert.equal((await f.request("/account", undefined, b.token)).status, 200);
    await send(a.email, a.accountId);
    assert.equal(mail.length, 3);
  } finally { await f.close(); }
});

test("the bound client keeps queued work while requesting a recovery email and uploads it once after reset", async () => {
  const f = await fixture();
  const local = new RivnoteDatabase(":memory:");
  const { database, endpoint, mail } = f.server;
  const user = await f.signup("bound-recovery@example.com");
  const client = new CoreSync(local, () => {}, "Recovery desktop", async (url, init) => {
    if (url.endsWith("/auth/recover/email")) {
      assert.deepEqual(JSON.parse(init.body!), { email: user.email, expectedAccountId: user.accountId });
      assert.equal(init.headers.Authorization, undefined);
    }
    return fetch(url, init);
  });
  try {
    local.bindSyncAccount(endpoint, user.accountId);
    local.execute({ type: "item.save", item: itemInputSchema.parse({ kind: "note", title: "مسودة محفوظة" }) });
    const queued = local.pendingChanges();
    database.prepare("INSERT INTO recovery_emails(account_id, email, approved_until) VALUES(?, ?, ?)")
      .run(user.accountId, user.email, Date.now() + 1_200_000);
    const request = { type: "sync.recovery.email", email: user.email, endpoint } as const;
    await assert.rejects(client.feature({ ...request, endpoint: "https://different.invalid" }), /server already connected/);
    assert.equal(await client.feature(request), null);
    assert.deepEqual(local.pendingChanges(), queued);
    assert.equal(client.status().connected, false);
    const session = await client.feature({ type: "sync.recover", endpoint, email: user.email,
      password: "bound-recovery-password", recoveryCode: mail[0]!.text.match(/\b[a-f0-9]{64}\b/)![0] });
    assert.equal(session?.accountId, user.accountId);
    client.restore(session!);
    await client.sync();
    await client.sync();
    assert.deepEqual(local.syncCounts(), { pending: 0, conflicts: 0 });
    assert.equal(local.getItem(queued[0]!.item.id)?.title, "مسودة محفوظة");
    assert.equal(database.prepare("SELECT count(*) AS n FROM mutations WHERE account_id = ? AND mutation_id = ?")
      .get(user.accountId, queued[0]!.mutationId)?.n, 1);
  } finally { await client.stop(); local.close(); await f.close(); }
});

test("email recovery delivery failures allow retry without exposing the account or changing its password", async () => {
  const f = await fixture();
  const { database, env, mail } = f.server;
  try {
    const a = await f.signup("mail-error@example.com");
    await f.verify(a);
    const transport = env.EMAIL;
    env.EMAIL = { send: async () => { throw new Error("Unavailable"); } };
    assert.equal((await f.request("/auth/recover/email", { email: a.email })).status, 202);
    assert.equal(database.prepare("SELECT digest FROM recovery_emails").get()!.digest, null);
    assert.equal(database.prepare("SELECT delivery FROM service_health").get()!.delivery, 1);
    env.EMAIL = transport;
    assert.equal((await f.request("/auth/recover/email", { email: a.email })).status, 202);
    assert.equal(mail.length, 2);
    assert.equal((await f.request("/auth/recover", { email: a.email, recoveryCode: a.recoveryCode, password: "offline-code-reset" })).status, 200);
    assert.equal(database.prepare("SELECT COUNT(*) n FROM recovery_emails").get()!.n, 0);
    env.AUTH_LIMITER = { limit: async () => ({ success: false }) };
    assert.equal((await f.request("/auth/recover/email", { email: a.email })).status, 429);
    assert.equal(mail.length, 2);
  } finally { await f.close(); }
});

test("project members share versioned tasks; outsiders and revoked members cannot read or change them", async () => {
  const f = await fixture();
  try {
    const owner = await f.signup("owner@example.com");
    const member = await f.signup("member@example.com");
    const outsider = await f.signup("outsider@example.com");
    await f.verify(owner); await f.verify(member);
    const project = { id: randomUUID(), name: "Launch", parentId: null, color: "#a78bfa", favorite: true, sections: [{ id: randomUUID(), name: "In progress" }] };
    assert.equal((await f.request("/projects", { project }, owner.token)).status, 200);
    assert.equal((await f.request("/projects/invite", { projectId: project.id, email: member.email }, owner.token)).status, 200);
    assert.equal((await f.request("/projects/invite", { projectId: project.id, email: outsider.email }, member.token)).status, 403);
    const item = syncItemSchema.parse({ id: randomUUID(), kind: "task", title: "Shared work", body: "", space: "Work", priority: true, done: false, scheduledAt: null, recurrence: "none", linkedNoteId: null,
      recurrenceSourceId: null, deletedAt: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), task: { projectId: project.id, sectionId: project.sections[0]!.id, assignee: member.email } });
    const privateItem = { ...item, id: randomUUID(), title: "Owner private work", task: { ...item.task, projectId: null, sectionId: null, assignee: "" } };
    assert.equal((await f.request("/sync", { item: privateItem, mutationId: randomBytes(16).toString("hex"), baseVersion: 0 }, owner.token)).status, 200);
    const dependentProject = { ...project, id: randomUUID(), name: "Private recurrence project" };
    const dependent = { ...privateItem, id: randomUUID(), recurrenceSourceId: privateItem.id, task: { ...privateItem.task, projectId: dependentProject.id } };
    assert.equal((await f.request("/sync", { item: dependent, mutationId: randomBytes(16).toString("hex"), baseVersion: 0 }, owner.token)).status, 200);
    assert.equal((await f.request("/projects", { project: dependentProject }, owner.token)).status, 400);
    const forged = { ...privateItem, title: "Stolen", task: { ...privateItem.task, projectId: project.id } };
    assert.equal((await f.request("/sync", { item: forged, mutationId: randomBytes(16).toString("hex"), baseVersion: 1 }, member.token)).status, 403);
    const mutation = { item, mutationId: randomBytes(16).toString("hex"), baseVersion: 0 };
    const created = await f.request("/sync", mutation, member.token);
    assert.equal(created.status, 200);
    assert.equal((await created.json()).version, 1);
    const owned = f.server.database.prepare("SELECT account_id FROM records WHERE item_id = ?").get(item.id)!;
    assert.equal(owned.account_id, owner.accountId);
    const shared = await (await f.request("/projects", undefined, member.token)).json();
    assert.equal(shared.projects[0].members.length, 2);
    assert.equal(shared.records[0].item.id, item.id);
    assert.equal((await (await f.request("/sync?cursor=0", undefined, owner.token)).json()).changes.some((change: { item: { id: string } }) => change.item.id === item.id), true);
    assert.equal((await (await f.request("/sync?cursor=0", undefined, outsider.token)).json()).changes.length, 0);
    assert.equal((await f.request("/sync", { ...mutation, mutationId: randomBytes(16).toString("hex"), baseVersion: 1 }, outsider.token)).status, 403);
    const changed = { ...mutation, mutationId: randomBytes(16).toString("hex"), baseVersion: 1, item: { ...item, title: "Finished draft" } };
    assert.equal((await f.request("/sync", changed, owner.token)).status, 200);
    assert.equal((await f.request("/sync", { ...changed, mutationId: randomBytes(16).toString("hex"), baseVersion: 2, item: { ...changed.item, task: { ...item.task, assignee: outsider.email } } }, member.token)).status, 400);
    assert.equal((await f.request("/projects/remove", { projectId: project.id, email: member.email }, owner.token)).status, 200);
    assert.equal((await (await f.request("/projects", undefined, member.token)).json()).records.length, 0);
    assert.equal((await (await f.request("/sync?cursor=0", undefined, member.token)).json()).changes.length, 0);
    assert.equal((await f.request("/sync", { ...changed, mutationId: randomBytes(16).toString("hex"), baseVersion: 2 }, member.token)).status, 403);
  } finally { await f.close(); }
});

test("two account clients bootstrap shared metadata and hide revoked offline edits without uploading them", async () => {
  const f = await fixture();
  const clientDirectory = mkdtempSync(join(process.env.RIVNOTE_TEST_ROOT!, "shared-clients-"));
  const a = new RivnoteDatabase(join(clientDirectory, "a.sqlite"));
  const b = new RivnoteDatabase(join(clientDirectory, "b.sqlite"));
  const syncA = new RivnoteSync(a, () => {});
  const syncB = new RivnoteSync(b, () => {});
  try {
    const owner = await f.signup("client-owner@example.com");
    const member = await f.signup("client-member@example.com");
    await f.verify(owner); await f.verify(member);
    syncA.restore({ ...owner, endpoint: f.server.endpoint });
    syncB.restore({ ...member, endpoint: f.server.endpoint });
    const project = { id: randomUUID(), name: "Client project", parentId: null, color: "#b49bdf", favorite: false, sections: [] };
    a.execute({ type: "workspace.save", workspace: { ...a.snapshot().workspace, projects: [project] } });
    a.execute(commandSchema.parse({ type: "item.save", item: { kind: "task", title: "Shared client task", task: { projectId: project.id } } }) as Extract<ReturnType<typeof commandSchema.parse>, { type: "item.save" }>);
    await syncA.feature({ type: "sync.project.share", project });
    await syncA.feature({ type: "sync.project.invite", projectId: project.id, email: member.email });
    await syncA.sync(); await syncB.sync();
    assert.equal(b.snapshot().workspace.projects[0]!.id, project.id);
    const shared = b.snapshot().items.find(item => item.title === "Shared client task")!;
    assert.ok(shared);
    b.execute(commandSchema.parse({ type: "item.save", item: { ...shared, expectedRevision: shared.revision, title: "Member edit" } }) as Extract<ReturnType<typeof commandSchema.parse>, { type: "item.save" }>);
    await syncB.sync(); await syncA.sync();
    assert.equal(a.snapshot().items.find(item => item.id === shared.id)!.title, "Member edit");
    const edited = b.snapshot().items.find(item => item.id === shared.id)!;
    b.execute(commandSchema.parse({ type: "item.save", item: { ...edited, expectedRevision: edited.revision, title: "Revoked edit" } }) as Extract<ReturnType<typeof commandSchema.parse>, { type: "item.save" }>);
    await syncA.feature({ type: "sync.project.remove", projectId: project.id, email: member.email });
    await syncB.sync(); await syncA.sync();
    assert.equal(b.snapshot().items.some(item => item.id === shared.id), false);
    assert.equal(b.snapshot().workspace.projects.length, 0);
    assert.equal(syncB.status().pending, 0);
    assert.equal(a.snapshot().items.find(item => item.id === shared.id)!.title, "Member edit");
  } finally {
    await syncA.stop(); await syncB.stop(); a.close(); b.close(); await f.close(); rmSync(clientDirectory, { recursive: true });
  }
});

test("private nested project metadata follows account tasks and concurrent additions merge without sharing", async () => {
  const f = await fixture();
  const directory = mkdtempSync(join(process.env.RIVNOTE_TEST_ROOT!, "private-projects-"));
  const a = new RivnoteDatabase(join(directory, "a.sqlite"));
  const b = new RivnoteDatabase(join(directory, "b.sqlite"));
  const syncA = new RivnoteSync(a, () => {});
  const syncB = new RivnoteSync(b, () => {});
  try {
    const account = await f.signup("private-projects@example.com");
    const outsider = await f.signup("no-access@example.com");
    syncA.restore({ ...account, endpoint: f.server.endpoint });
    const second = await syncB.authenticate({ type: "sync.login", endpoint: f.server.endpoint, email: account.email, password: "long-test-password-2026" });
    syncB.restore(second);
    const parent = { id: randomUUID(), name: "Work", parentId: null, color: "#b49bdf", favorite: true, sections: [] };
    const child = { ...parent, id: randomUUID(), name: "Launch", parentId: parent.id, sections: [{ id: randomUUID(), name: "Design" }] };
    a.execute({ type: "workspace.save", workspace: { ...a.snapshot().workspace, projects: [parent, child] } });
    const command = commandSchema.parse({ type: "item.save", item: { kind: "task", title: "Private design", task: { projectId: child.id, sectionId: child.sections[0]!.id } } });
    if (command.type !== "item.save") throw new Error("Expected task save.");
    a.execute(command);
    await syncA.sync(); await syncB.sync();
    assert.equal(b.snapshot().workspace.projects.find(project => project.id === child.id)!.parentId, parent.id);
    const item = b.snapshot().items.find(item => item.title === "Private design")!;
    assert.ok(item);
    const edit = commandSchema.parse({ type: "item.save", item: { ...item, expectedRevision: item.revision, title: "Edited on second Mac" } });
    if (edit.type !== "item.save") throw new Error("Expected task save.");
    b.execute(edit);
    const alpha = { ...parent, id: randomUUID(), name: "Alpha" };
    const beta = { ...parent, id: randomUUID(), name: "Beta" };
    a.execute({ type: "workspace.save", workspace: { ...a.snapshot().workspace, projects: [...a.snapshot().workspace.projects, alpha] } });
    b.execute({ type: "workspace.save", workspace: { ...b.snapshot().workspace, projects: [...b.snapshot().workspace.projects, beta] } });
    await syncA.sync(); await syncB.sync(); await syncA.sync();
    assert.deepEqual(a.snapshot().workspace.projects.map(project => project.name).sort(), ["Alpha", "Beta", "Launch", "Work"]);
    assert.equal(a.snapshot().items.find(task => task.id === item.id)!.title, "Edited on second Mac");
    assert.equal((await (await f.request("/workspace", undefined, outsider.token)).json()).projects.length, 0);
    assert.equal((await (await f.request("/projects", undefined, account.token)).json()).projects.length, 0);
  } finally {
    await syncA.stop(); await syncB.stop(); a.close(); b.close(); await f.close(); rmSync(directory, { recursive: true });
  }
});

test("permanent deletion removes every prior payload, preserves cursors and rejects stale restoration", async () => {
  const f = await fixture();
  const db = f.server.database;
  try {
    const user = await f.signup("erase@example.com");
    const now = new Date().toISOString();
    const item = syncItemSchema.parse({
      id: randomUUID(), kind: "note", title: "Private title", body: "ملاحظات خاصة", tags: ["Private"],
      task: { assignee: "private@example.com" }, space: "Inbox", priority: false, done: false, scheduledAt: null,
      recurrence: "none", linkedNoteId: null, recurrenceSourceId: null, deletedAt: null, createdAt: now, updatedAt: now,
    });
    const push = async (baseVersion: number, deletedAt: string | null) => {
      const response = await f.request("/sync", { item: { ...item, deletedAt }, baseVersion, mutationId: randomBytes(16).toString("hex") }, user.token);
      assert.equal(response.status, 200);
      return response.json();
    };
    await push(0, null);
    for (let version = 1; version <= 6; version++) await push(version, null);
    const before = await (await f.request("/sync?cursor=0", undefined, user.token)).json();
    assert.equal(before.changes.length, 2);
    assert.equal(before.changes.at(-1).version, 7);
    await push(7, now);
    assert.equal((await push(8, purgedAt)).accepted, true);
    const retry = await push(9, null);
    assert.equal(retry.accepted, false);
    assert.equal(retry.current.item.deletedAt, purgedAt);
    const after = await (await f.request("/sync?cursor=" + before.cursor, undefined, user.token)).json();
    assert.equal(after.changes.length, 1);
    assert.equal(after.changes[0].version, 9);
    for (const table of ["changes", "records"]) {
      const rows = db.prepare(`SELECT payload FROM ${table} WHERE item_id = ?`).all(item.id);
      assert.ok(rows.length);
      for (const row of rows) {
        assert.doesNotMatch(String(row.payload), /Private|ملاحظات خاصة|private@example/);
        assert.equal(syncItemSchema.parse(JSON.parse(String(row.payload))).deletedAt, purgedAt);
      }
    }
  } finally { await f.close(); }
});

test("local and scheduled trash expiry respect the full 30 days, including restore and offline edits", async () => {
  const f = await fixture();
  const a = new RivnoteDatabase(":memory:"), b = new RivnoteDatabase(":memory:");
  const client = new RivnoteSync(a, () => {});
  const peer = new RivnoteSync(b, () => {});
  try {
    const user = await f.signup("expiry@example.com");
    for (const sync of [client, peer]) sync.restore({ ...user, endpoint: f.server.endpoint });
    const note = a.execute({ type: "item.save", item: itemInputSchema.parse({ title: "Erase at expiry", kind: "note" }) }).items[0]!;
    const backup = a.backup();
    await client.sync();
    await peer.sync();
    b.execute({ type: "item.save", item: { ...note, body: "Preserve separate offline work", expectedRevision: note.revision } });
    const deleted = new Date();
    a.execute({ type: "item.delete", id: note.id }, deleted);
    await client.sync();
    const cutoff = deleted.getTime() + trashRetentionMs;
    a.purgeExpired(new Date(cutoff));
    assert.equal((await expireTrash(f.server.env, cutoff)).results.length, 0);
    assert.equal(a.snapshot().deletedItems.length, 1);
    a.purgeExpired(new Date(cutoff + 1));
    assert.equal(a.pendingChanges()[0]?.item.deletedAt, purgedAt);
    assert.throws(() => a.execute({ type: "item.restore", id: note.id }), /no longer available/);
    assert.equal(a.restoreBackup(backup), 0);
    assert.equal((await expireTrash(f.server.env, cutoff + 1)).results.length, 1);
    assert.equal((await expireTrash(f.server.env, cutoff + 2)).results.length, 0);
    await peer.sync();
    assert.equal(b.syncConflicts()[0]?.copy.body, "Preserve separate offline work");
    assert.equal(b.pendingChanges().length, 0);
    await client.sync();
    assert.equal(client.status().pending, 0);
    assert.equal(a.getItem(note.id), undefined);
    const raw = JSON.stringify(f.server.database.prepare("SELECT payload FROM changes UNION ALL SELECT payload FROM records").all());
    assert.doesNotMatch(raw, /Erase at expiry|Preserve separate offline work/);
  } finally {
    await client.stop(); await peer.stop(); a.close(); b.close(); await f.close();
  }
});

test("deleting an account requires current credentials, rolls back atomically and preserves another account and local work", async () => {
  const f = await fixture();
  const db = f.server.database;
  const local = new RivnoteDatabase(":memory:");
  const client = new RivnoteSync(local, () => {});
  try {
    const owner = await f.signup("remove@example.com");
    const other = await f.signup("keep@example.com");
    const password = "long-test-password-2026";
    const second = await (await f.request("/auth/login", { email: owner.email, password })).json();
    client.restore({ ...owner, endpoint: f.server.endpoint });
    const privateProject = { id: randomUUID(), name: "Only mine", parentId: null, favorite: false, sections: [], color: "#997755" };
    local.execute({ type: "workspace.save", workspace: { ...local.workspace(), projects: [privateProject] } });
    local.execute({ type: "item.save", item: itemInputSchema.parse({ title: "Local library", kind: "note" }) });
    await client.sync();
    assert.equal(client.status().phase, "synced");
    assert.equal((await f.request("/account/delete", { email: other.email, password }, owner.token)).status, 400);
    const remove = { type: "sync.account.delete", email: owner.email, password } as const;
    await assert.rejects(client.feature({ ...remove, password: "wrong-password" }), /password is incorrect/);
    db.exec("CREATE TRIGGER interrupt_deletion BEFORE DELETE ON auth_user BEGIN SELECT RAISE(ABORT, 'test rollback'); END;");
    await assert.rejects(client.feature(remove), /temporarily unavailable/);
    assert.equal((await f.request("/account", undefined, second.token)).status, 200);
    assert.equal(db.prepare("SELECT count(*) AS n FROM records WHERE account_id = ?").get(owner.accountId)?.n, 1);
    db.exec("DROP TRIGGER interrupt_deletion");
    await client.feature(remove);
    assert.equal(client.status().connected, false);
    assert.equal(client.status().accountDeleted, true);
    assert.equal(local.snapshot().items[0]?.title, "Local library");
    assert.equal(local.snapshot().workspace.projects[0]?.name, privateProject.name);
    assert.throws(() => client.restore({ ...other, endpoint: f.server.endpoint }), /deleted account/);
    assert.equal((await f.request("/account", undefined, other.token)).status, 200);
    for (const token of [owner.token, second.token]) assert.equal((await f.request("/account", undefined, token)).status, 401);
    for (const [table, column] of Object.entries({ accounts: "id", sessions: "account_id", records: "account_id", mutations: "account_id",
      changes: "account_id", account_workspaces: "account_id", workspace_mutations: "account_id", auth_user: "id",
      auth_session: "userId", auth_account: "userId", project_members: "account_id", shared_projects: "owner_id" })) {
      assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${column} = ?`).get(owner.accountId)?.n, 0, table);
    }
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally { await client.stop(); local.close(); await f.close(); }
});

test("email proofs are account-scoped, expire, throttle resend and stop accepting codes after five mistakes", async () => {
  const f = await fixture();
  const { database, mail, env } = f.server;
  const local = new RivnoteDatabase(":memory:");
  const native = new RivnoteSync(local, () => {});
  try {
    const account = await f.signup("mailbox@example.com");
    const other = await f.signup("different@example.com");
    native.restore({ ...account, endpoint: f.server.endpoint });
    await native.sync();
    assert.equal(native.statusFeatures().emailVerified, false);
    const send = { type: "sync.email.send" } as const;
    const code = () => mail.at(-1)!.text.match(/\b\d{6}\b/)![0];
    const verify = (value: string) => native.feature({ type: "sync.email.verify", code: value });
    const resetCooldown = () => database.prepare("UPDATE email_challenges SET sent_at = 0 WHERE account_id = ?").run(account.accountId);
    await native.feature(send);
    const first = code();
    assert.equal(mail[0]!.to, account.email);
    assert.notEqual(database.prepare("SELECT digest FROM email_challenges").get()?.digest, first);
    await assert.rejects(native.feature(send), /one minute/);
    assert.equal(mail.length, 1);
    assert.equal((await f.request("/account/verify", { code: first }, other.token)).status, 400);
    const wrong = first === "000000" ? "000001" : "000000";
    for (let i = 0; i < 5; i++) await assert.rejects(verify(wrong), /incorrect or expired/);
    await assert.rejects(verify(first), /incorrect or expired/);
    resetCooldown();
    await native.feature(send);
    database.exec("UPDATE email_challenges SET expires_at = 0");
    await assert.rejects(verify(code()), /expired/);
    const delivery = env.EMAIL;
    env.EMAIL = { async send() { throw new Error("Deliberate failure"); } };
    await assert.rejects(native.feature(send), /Could not send/);
    assert.equal(database.prepare("SELECT COUNT(*) n FROM email_challenges").get()?.n, 0);
    await native.sync();
    assert.equal(native.status().phase, "synced");
    env.EMAIL = delivery;
    await native.feature(send);
    await verify(code());
    assert.equal(native.statusFeatures().emailVerified, true);
    assert.equal(database.prepare("SELECT COUNT(*) n FROM email_challenges").get()?.n, 0);
    assert.equal((await (await f.request("/account", undefined, account.token)).json()).emailVerified, true);
    assert.equal((await (await f.request("/account", undefined, other.token)).json()).emailVerified, false);
  } finally { await native.stop(); local.close(); await f.close(); }
});

test("legacy invitations stay inactive until both parties verify and account deletion clears assignments and owned shares", async () => {
  const f = await fixture();
  const db = f.server.database;
  try {
    const a = await f.signup("owner-check@example.com");
    const b = await f.signup("member-check@example.com");
    const project = { id: randomUUID(), name: "Private until verified", parentId: null, sections: [], favorite: false, color: "#998877" };
    const invite = { projectId: project.id, email: b.email };
    assert.equal((await f.request("/projects", { project }, a.token)).status, 403);
    db.prepare("INSERT INTO shared_projects (id, owner_id, payload) VALUES (?, ?, ?)").run(project.id, a.accountId, JSON.stringify(project));
    db.prepare("INSERT INTO project_members VALUES (?, ?)").run(project.id, b.accountId);
    const item = syncItemSchema.parse({ id: randomUUID(), kind: "task", title: "Team brief", body: "", space: "Work", priority: false, done: false,
      scheduledAt: null, recurrence: "none", linkedNoteId: null, recurrenceSourceId: null, deletedAt: null, createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(), task: { projectId: project.id } });
    const push = (token: string, baseVersion: number, assignee = "") => f.request("/sync", {
      item: { ...item, task: { ...item.task, assignee } }, mutationId: randomBytes(16).toString("hex"), baseVersion,
    }, token);
    const checkPrivate = async () => {
      const body = await (await f.request("/projects", undefined, b.token)).json();
      assert.deepEqual(body.records, []);
      assert.deepEqual(body.projects, []);
      assert.deepEqual((await (await f.request("/sync?cursor=0", undefined, b.token)).json()).changes, []);
      assert.equal((await push(b.token, 1)).status, 403);
    };
    assert.equal((await push(a.token, 0)).status, 200);
    await checkPrivate();
    await f.verify(a);
    assert.equal((await f.request("/projects/invite", invite, a.token)).status, 404);
    assert.equal((await push(a.token, 1, b.email)).status, 400);
    await checkPrivate();
    await f.verify(b);
    db.prepare("UPDATE auth_user SET emailVerified = 0 WHERE id = ?").run(a.accountId);
    await checkPrivate();
    await f.verify(a);
    assert.equal((await f.request("/projects/invite", invite, a.token)).status, 200);
    assert.equal((await push(b.token, 1, b.email)).status, 200);
    const memberProject = { ...project, id: randomUUID(), name: "Member owned" };
    assert.equal((await f.request("/projects", { project: memberProject }, b.token)).status, 200);
    assert.equal((await f.request("/projects/invite", { projectId: memberProject.id, email: a.email }, b.token)).status, 200);
    const removed = await f.request("/account/delete", { email: b.email, password: "long-test-password-2026" }, b.token);
    assert.equal(removed.status, 200);
    const mine = await (await f.request("/projects", undefined, a.token)).json();
    assert.deepEqual(mine.projects.map((p: { id: string }) => p.id), [project.id]);
    assert.equal(mine.projects[0].members.length, 1);
    assert.equal(mine.records[0].item.task.assignee, "");
    assert.equal(mine.records[0].item.title, item.title);
    assert.ok(!JSON.stringify(db.prepare("SELECT payload FROM changes").all()).includes(b.email));
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally { await f.close(); }
});

test("an explicit offline purge survives a newer edit and restart, automatic expiry yields to a restore", async () => {
  const f = await fixture();
  const directory = mkdtempSync(join(process.env.RIVNOTE_TEST_ROOT!, "purge-clients-"));
  const filename = join(directory, "a.sqlite");
  let a = new RivnoteDatabase(filename);
  let client = new RivnoteSync(a, () => {});
  const b = new RivnoteDatabase(":memory:");
  const peer = new RivnoteSync(b, () => {});
  try {
    const credentials = { ...await f.signup("race@example.com"), endpoint: f.server.endpoint };
    client.restore(credentials); peer.restore(credentials);
    for (const mode of ["edit", "restore", "expiry"]) {
      const original = a.execute({ type: "item.save", item: itemInputSchema.parse({ kind: "note", title: "Deletion race " + mode }) }).items[0]!;
      await client.sync(); await peer.sync();
      a.execute({ type: "item.delete", id: original.id });
      if (mode === "edit") {
        const remote = b.getItem(original.id)!;
        b.execute({ type: "item.save", item: { ...remote, expectedRevision: remote.revision, body: "Edited before purge" } });
      } else {
        await client.sync(); await peer.sync();
        b.execute({ type: "item.restore", id: original.id });
      }
      if (mode === "expiry") a.purgeExpired(new Date(Date.now() + trashRetentionMs + 1000));
      else a.execute({ type: "item.purge", id: original.id });
      await client.stop(); a.close();
      await peer.sync();
      a = new RivnoteDatabase(filename);
      client = new RivnoteSync(a, () => {});
      client.restore(credentials); await client.sync(); await peer.sync();
      assert.equal(client.status().phase, "synced");
      assert.equal(peer.status().phase, "synced");
      for (const db of [a, b]) assert.equal(!!db.getItem(original.id), mode === "expiry", mode);
      const history = f.server.database.prepare("SELECT payload FROM changes WHERE item_id = ?").all(original.id);
      assert.equal(history.some(r => String(r.payload).includes(original.title)), mode === "expiry");
    }
  } finally {
    await client.stop(); await peer.stop(); a.close(); b.close(); await f.close(); rmSync(directory, { recursive: true });
  }
});

test("removing a member with queued assigned edits does not block the owner's private uploads", async () => {
  const f = await fixture();
  const local = new RivnoteDatabase(":memory:");
  const client = new RivnoteSync(local, () => {});
  try {
    const owner = await f.signup("owner-edits@example.com"), member = await f.signup("member-edits@example.com");
    await f.verify(owner); await f.verify(member);
    client.restore({ ...owner, endpoint: f.server.endpoint });
    const project = { id: randomUUID(), name: "Launch", parentId: null, color: "#bb6677", favorite: false, sections: [] };
    local.execute({ type: "workspace.save", workspace: { ...local.workspace(), projects: [project] } });
    await client.feature({ type: "sync.project.share", project });
    await client.feature({ type: "sync.project.invite", projectId: project.id, email: member.email });
    const task = local.execute({ type: "item.save", item: itemInputSchema.parse({ kind: "task", title: "Original",
      task: { projectId: project.id, assignee: member.email } }) }).items[0]!;
    await client.sync();
    local.execute({ type: "item.save", item: { ...task, title: "Offline edit", expectedRevision: task.revision } });
    local.execute({ type: "item.save", item: itemInputSchema.parse({ kind: "note", title: "Unrelated upload" }) });
    assert.equal((await f.request("/account/delete", { email: member.email, password: "long-test-password-2026" }, member.token)).status, 200);
    await client.sync();
    assert.equal(client.status().phase, "synced");
    assert.equal(client.status().pending, 0);
    const rows = JSON.stringify(f.server.database.prepare("SELECT payload FROM records").all());
    assert.match(rows, /Unrelated upload/);
    assert.match(rows, /Offline edit/);
    assert.ok(!rows.includes(member.email));
  } finally { await client.stop(); local.close(); await f.close(); }
});

test("a lost deletion response retires active clients without treating a normal sign-out as deletion", async () => {
  const f = await fixture();
  const local = new RivnoteDatabase(":memory:"), peer = new RivnoteDatabase(":memory:");
  let signOuts = 0;
  const client = new RivnoteSync(local, () => {}, () => { signOuts++; });
  const other = new RivnoteSync(peer, () => {});
  try {
    const a = await f.signup("lost-reply@example.com");
    const password = "long-test-password-2026";
    const b = await (await f.request("/auth/login", { email: a.email, password })).json();
    client.restore({ ...a, endpoint: f.server.endpoint });
    other.restore({ ...b, endpoint: f.server.endpoint });
    await client.sync(); await other.sync();
    f.server.dropNextDeletionResponse();
    await client.feature({ type: "sync.account.delete", email: a.email, password });
    assert.equal(signOuts, 1);
    assert.equal(client.status().accountDeleted, true);
    assert.equal(client.status().connected, false);
    await other.sync();
    assert.equal(other.status().accountDeleted, true);
    assert.equal(other.status().connected, false);
    const db = f.server.database;
    assert.equal(db.prepare("SELECT count(*) n FROM deletion_receipts").get()?.n, 2);
    db.exec("UPDATE deletion_receipts SET expires_at = '2000-01-01T00:00:00.000Z'");
    await maintain(f.server.env);
    assert.equal(db.prepare("SELECT count(*) n FROM deletion_receipts").get()?.n, 0);
    assert.equal((await (await f.request("/account", undefined, a.token)).json()).deletedAccountId, undefined);
  } finally { await client.stop(); await other.stop(); local.close(); peer.close(); await f.close(); }
});

test("sync reads retry temporary D1 overload with fresh access checks, without replaying writes", async () => {
  const f = await fixture();
  const { env, database } = f.server;
  try {
    const user = await f.signup("overload@example.com");
    const prepare = env.DB.prepare.bind(env.DB);
    let attempts = 0;
    let busy = 3;
    let revoke = false;
    env.DB.prepare = sql => {
      if (sql.startsWith("SELECT token FROM auth_session") && ++attempts <= busy) {
        if (revoke) {
          database.prepare("DELETE FROM auth_session WHERE userId = ?").run(user.accountId);
          throw new Error("D1_ERROR: D1 DB is overloaded. Too many requests queued.");
        }
        throw new Error("D1_ERROR", { cause: new Error("Too many resources consumed within a 10 second window") });
      }
      return prepare(sql);
    };
    const read = await f.request("/sync?cursor=0", undefined, user.token);
    assert.equal(read.status, 200);
    assert.equal(attempts, 4);
    assert.deepEqual((await read.json()).changes, []);

    attempts = 0;
    assert.equal((await f.request("/sync", {}, user.token)).status, 503);
    assert.equal(attempts, 1);

    revoke = true;
    busy = 1;
    attempts = 0;
    assert.equal((await f.request("/workspace", undefined, user.token)).status, 401);
    assert.equal(attempts, 2);
  } finally { await f.close(); }
});

test("sync reads share schema validation but reload each identity after a wrapped session lookup error", async t => {
  const f = await fixture();
  try {
    const first = await f.signup("read-first@example.com");
    const second = await f.signup("read-second@example.com");
    await f.verify(first);
    const errors = t.mock.method(console, "error", () => {});
    const { DB } = f.server.env;
    const prepare = DB.prepare.bind(DB);
    let schemaReads = 0;
    let identities = 0;
    DB.prepare = sql => {
      if (sql.includes("pragma_table_info")) schemaReads++;
      if (sql.includes('from "auth_user" where') && ++identities === 2)
        throw new Error("D1_ERROR", { cause: new Error("Too many resources consumed within a 10 second window") });
      return prepare(sql);
    };
    assert.equal((await (await f.request("/projects", undefined, first.token)).json()).emailVerified, true);
    const initial = schemaReads;
    assert.ok(initial > 0);
    const read = await f.request("/projects", undefined, second.token);
    assert.equal(read.status, 200);
    assert.equal((await read.json()).emailVerified, false);
    assert.equal(identities, 3);
    assert.equal(schemaReads, initial);
    const diagnostics = JSON.stringify(errors.mock.calls.map(call => call.arguments));
    for (const value of [second.accountId, second.email, second.token])
      assert.ok(!diagnostics.includes(value));
  } finally { await f.close(); }
});

test("health reflects service state, cleanup removes expired rows, and operational alerts are bounded and retryable", async () => {
  const f = await fixture();
  const { database, env, mail } = f.server;
  try {
    const user = await f.signup("sensitive-name@example.com");
    assert.equal((await f.request("/account/verification", {}, user.token)).status, 200);
    const [message] = mail.splice(0);
    const code = message!.text.match(/\b\d{6}\b/)![0];
    const now = Date.now();
    const health = () => f.request("/health");
    assert.equal((await health()).status, 200);
    database.exec("UPDATE service_health SET last_check = 0");
    const stale = await health();
    assert.equal(stale.status, 503);
    assert.deepEqual(await stale.json(), { ok: false });
    database.exec("UPDATE auth_session SET expiresAt = '2000-01-01T00:00:00.000Z'; UPDATE email_challenges SET expires_at = 0");
    await maintain(env, now);
    assert.equal(database.prepare("SELECT COUNT(*) n FROM email_challenges").get()?.n, 0);
    assert.equal(database.prepare("SELECT COUNT(*) n FROM auth_session").get()?.n, 0);
    assert.equal((await health()).status, 200);
    assert.equal(mail.length, 1);
    const record = () => countFailure(env, "/account/verification", 503, 2010);
    await record();
    await maintain(env, now + 300_000);
    assert.equal(mail.length, 1);
    await record();
    const workingEmail = env.EMAIL;
    env.EMAIL = { async send() { throw new Error("Delivery unavailable"); } };
    await assert.rejects(maintain(env, now + 3_600_000), /alert delivery failed/);
    assert.ok(database.prepare("SELECT delivery FROM service_health").get()?.delivery);
    env.EMAIL = workingEmail;
    await maintain(env, now + 3_900_000);
    assert.equal(mail.length, 2);
    assert.match(mail[1]!.text, /verification email/);
    assert.ok(mail.every(notification => notification.to === env.ALERT_EMAIL));
    for (const privateValue of [code, user.email, user.token, user.accountId])
      assert.ok(!JSON.stringify(mail).includes(privateValue));
    database.exec("DROP TRIGGER records_updated");
    assert.equal((await health()).status, 503);
    const halfHour = Math.ceil(now / 1_800_000) * 1_800_000;
    await assert.rejects(maintain(env, halfHour), /maintenance failed/);
    assert.match(mail.at(-1)!.text, /database/);
  } finally { await f.close(); }
});

test("large shared projects page by bytes and item count without losing references or mixing private data", async () => {
  const f = await fixture();
  const { database } = f.server;
  const local = new RivnoteDatabase(":memory:");
  const client = new RivnoteSync(local, () => {});
  try {
    const owner = await f.signup("pages@example.com");
    const member = await f.signup("reader@example.com");
    await f.verify(owner); await f.verify(member);
    const project = { id: randomUUID(), name: "Large project", parentId: null, color: "#55bb77", favorite: false, sections: [] };
    assert.equal((await f.request("/projects", { project }, owner.token)).status, 200);
    assert.equal((await f.request("/projects/invite", { projectId: project.id, email: member.email }, owner.token)).status, 200);
    const insert = database.prepare("INSERT INTO records (account_id, item_id, version, payload, mutation_id) VALUES(?, ?, 1, ?, ?)");
    const now = new Date().toISOString();
    const original = randomUUID();
    for (let i = 0; i <= 130; i++) {
      const item = syncItemSchema.parse({ id: i === 0 ? original : randomUUID(), kind: "task", title: "Row " + i,
        body: i < 15 ? "ر".repeat(180_000) : "", space: "Inbox", priority: false, done: false, scheduledAt: null,
        recurrence: "none", linkedNoteId: null, recurrenceSourceId: i === 128 ? original : null, deletedAt: null,
        createdAt: now, updatedAt: now, task: { projectId: i === 130 ? null : project.id } });
      insert.run(owner.accountId, item.id, JSON.stringify(item), randomBytes(16).toString("hex"));
    }
    database.prepare("UPDATE records SET version = 2, payload = json_set(payload, '$.title', 'New title') WHERE item_id = ?").run(original);
    for (const route of ["/projects?after=0", "/sync?cursor=0"]) {
      const result = await f.request(route, undefined, member.token);
      assert.equal(result.status, 200);
      const first = await result.text();
      assert.ok(Buffer.byteLength(first) < 4_100_000);
      const page = JSON.parse(first);
      assert.ok(page.hasMore || page.next > 0);
      assert.ok((page.records ?? page.changes).length < 15);
    }
    assert.equal((await f.request("/projects?after=-1", undefined, member.token)).status, 400);
    assert.equal((await f.request("/projects", undefined, member.token)).status, 426);
    client.restore({ ...member, endpoint: f.server.endpoint });
    await client.sync();
    assert.equal(local.snapshot().items.length, 130);
    assert.equal(local.getItem(original)!.title, "New title");
    for (let i = 0; i < 4 && client.status().phase === "pending"; i++) await client.sync();
    assert.equal(client.status().phase, "synced");
    assert.equal(local.snapshot().items.length, 130);
    assert.equal(local.snapshot().items.some(item => item.title === "Row 130"), false);
    const known = await (await f.request("/projects?after=0&known=" + project.id, undefined, member.token)).json();
    assert.deepEqual(known.records, []);
  } finally { await client.stop(); local.close(); await f.close(); }
});

test("project retirement between pull and push hides a queued shared task and continues private sync", async () => {
  const f = await fixture();
  const local = new RivnoteDatabase(":memory:");
  const owner = await f.signup("retiring-owner@example.com");
  let retire = false;
  const client = new CoreSync(local, () => {}, "Member", async (url, init) => {
    const response = await fetch(url, init);
    if (retire && init.method === "GET" && url.includes("/sync?")) {
      retire = false;
      assert.equal((await f.request("/account/delete", { email: owner.email, password: "long-test-password-2026" }, owner.token)).status, 200);
    }
    return response;
  });
  try {
    const member = await f.signup("retained@example.com"), unrelated = await f.signup("imported@example.com");
    await f.verify(owner); await f.verify(member);
    const project = { id: randomUUID(), name: "Shared until retired", parentId: null, sections: [], color: "#cc1177", favorite: false };
    const assignment = { projectId: project.id, assignee: member.email };
    const now = new Date().toISOString();
    const task = syncItemSchema.parse({ id: randomUUID(), kind: "task", title: "Private import", task: assignment, body: "", space: "Work",
      priority: false, done: false, scheduledAt: null, recurrence: "none", linkedNoteId: null, recurrenceSourceId: null, deletedAt: null,
      createdAt: now, updatedAt: now });
    const independent = (baseVersion: number) => f.request("/sync", { baseVersion, mutationId: randomBytes(16).toString("hex"), item: task }, unrelated.token);
    assert.equal((await independent(0)).status, 200);
    assert.equal((await f.request("/projects", { project }, owner.token)).status, 200);
    assert.equal((await independent(1)).status, 200);
    assert.equal((await f.request("/projects/invite", { projectId: project.id, email: member.email }, owner.token)).status, 200);
    client.restore({ ...member, endpoint: f.server.endpoint });
    await client.sync();
    local.execute({ type: "item.save", item: itemInputSchema.parse({ kind: "task", task: assignment, title: "Queued for the team" }) });
    local.execute({ type: "item.save", item: itemInputSchema.parse({ kind: "note", title: "Keep private work" }) });
    retire = true;
    await client.sync();
    assert.equal(retire, false);
    assert.equal(client.status().phase, "synced");
    assert.deepEqual(local.snapshot().items.map(item => item.title), ["Keep private work"]);
    const pulled = await (await f.request("/sync", undefined, member.token)).json();
    assert.deepEqual(pulled.changes.map((x: { item: { title: string } }) => x.item.title), ["Keep private work"]);
    assert.equal((await f.request("/projects", { project }, member.token)).status, 403);
    const stillPrivate = await (await independent(2)).json();
    assert.equal(stillPrivate.accepted, true);
    assert.equal(stillPrivate.current.item.task.assignee, member.email);
  } finally { await client.stop(); local.close(); await f.close(); }
});

test("deleting a previously synced conflict after its original is gone erases both remote payloads", async () => {
  const f = await fixture();
  const a = new RivnoteDatabase(":memory:"), b = new RivnoteDatabase(":memory:");
  const first = new RivnoteSync(a, () => {}), second = new RivnoteSync(b, () => {});
  try {
    const user = { ...await f.signup("erase-copy@example.com"), endpoint: f.server.endpoint };
    first.restore(user); second.restore(user);
    const note = a.execute({ type: "item.save", item: itemInputSchema.parse({ kind: "note", title: "Sensitive work" }) }).items[0]!;
    await first.sync(); await second.sync();
    for (const db of [a, b]) {
      const local = db.getItem(note.id)!;
      db.execute({ type: "item.save", item: { ...local, body: db === a ? "Version A" : "Version B", expectedRevision: local.revision } });
    }
    await first.sync(); await second.sync(); await first.sync();
    const copy = a.syncConflicts()[0]!.copy;
    a.execute({ type: "item.delete", id: note.id });
    a.execute({ type: "item.purge", id: note.id });
    await first.sync(); await second.sync();
    b.execute({ type: "item.delete", id: copy.id });
    await second.sync();
    assert.equal(second.status().phase, "synced");
    b.execute({ type: "item.purge", id: copy.id });
    await second.sync(); await first.sync();
    assert.equal(a.snapshot().items.length + a.snapshot().deletedItems.length, 0);
    assert.equal(b.syncCounts().pending, 0);
    assert.doesNotMatch(JSON.stringify(f.server.database.prepare("SELECT payload FROM records UNION ALL SELECT payload FROM changes").all()), /Sensitive work|Version [AB]/);
  } finally { await first.stop(); await second.stop(); a.close(); b.close(); await f.close(); }
});
