import { privateProjectsMutationSchema, syncFeatureCommandSchema } from "../../../packages/contracts/src/sync-features.ts";
import { purgedAt, syncItemSchema, syncMutationSchema, trashRetentionMs } from "../../../packages/contracts/src/index.ts";
import { authenticateRequest, createAuth, deletedAccount, manageAccount, recoverAccount, requestRecoveryEmail, signIn, type SyncEnvironment } from "./auth.ts";
import { maintain, countFailure, ready } from "./operations.ts";
export type { Statement, SyncEnvironment } from "./auth.ts";
type RecordRow = { payload: string; version: number };

// Better Auth checks the database schema once per adapter. Share only the initialized
// read adapter for this environment and origin, never the caller's session.
const readers = new WeakMap<SyncEnvironment, { origin: string; auth: ReturnType<typeof createAuth> }>();

// Bound the bytes returned by D1 before decoding JSON in the Worker. A page of
// 100 large notes can otherwise exceed the isolate's memory limit.
async function readPage(env: SyncEnvironment, table: "records" | "changes", candidates: string,
  values: (number | string)[], limit = 100) {
  const { results } = await env.DB.prepare(`WITH candidates AS MATERIALIZED (${candidates} LIMIT ?),
    sized AS (SELECT c.position, c.pk,
      sum(octet_length(t.payload)) OVER (ORDER BY c.position) AS bytes
      FROM candidates c JOIN ${table} t ON t.rowid = c.pk)
    SELECT s.position, t.version, CASE WHEN s.bytes <= 4000000 THEN t.payload END AS payload
      FROM sized s JOIN ${table} t ON t.rowid = s.pk ORDER BY s.position`)
    .bind(...values, limit + 1).all<{ position: number; version: number; payload: string | null }>();
  const records = results.slice(0, limit).flatMap(row => row.payload ?
    [{ sequence: row.position, version: row.version, item: JSON.parse(row.payload) }] : []);
  const next = records.length < results.length ? records.at(-1)?.sequence : undefined;
  return { records, next };
}

async function readJSON(request: Request): Promise<unknown> {
  const reader = request.body?.getReader();
  if (!reader) throw new SyntaxError("A request body is required.");
  let size = 0;
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 1_000_000) { await reader.cancel(); throw new RangeError("Request too large."); }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
  return JSON.parse(new TextDecoder().decode(body));
}

export default {
  async scheduled(controller: { scheduledTime: number }, env: SyncEnvironment) {
    await maintain(env, controller.scheduledTime);
  },
  async fetch(request: Request, env: SyncEnvironment, ctx?: { waitUntil(promise: Promise<unknown>): void }) {
    const start = Date.now();
    const response = await handle(request, env, ctx);
    const ms = Date.now() - start;
    if (response.status >= 500 || ms >= 2000) {
      const report = countFailure(env, new URL(request.url).pathname, response.status, ms);
      if (ctx) ctx.waitUntil(report);
      else await report;
    }
    return response;
  },
};

async function handle(request: Request, env: SyncEnvironment, ctx?: { waitUntil(promise: Promise<unknown>): void }, attempt = 0): Promise<Response> {
  const url = new URL(request.url);
  const syncRead = request.method === "GET" && ["/projects", "/workspace", "/sync"].includes(url.pathname);
  const headers = { "Cache-Control": "no-store" };
  const json = (value: unknown, status = 200) => Response.json(value, { status, headers });
  if (url.pathname === "/health" && request.method === "GET") {
    const ok = await ready(env);
    return json({ ok }, ok ? 200 : 503);
  }
  if (!["/auth/signup", "/auth/login", "/auth/recover", "/auth/recover/email", "/auth/recovery", "/auth/devices", "/auth/revoke", "/auth/logout", "/account", "/account/delete", "/account/verification", "/account/verify", "/projects", "/projects/invite", "/projects/remove", "/workspace", "/sync"].includes(url.pathname)) return json({ error: "Unknown endpoint." }, 404);
  try {
    if (request.headers.has("Origin")) return json({ error: "Use the Rivnote app to access this service." }, 403);
    if (url.pathname === "/auth/signup" || url.pathname === "/auth/login") {
      if (request.method !== "POST") return json({ error: "Method not allowed." }, 405);
      return await signIn(env, request, await readJSON(request));
    }
    if (url.pathname === "/auth/recover/email") {
      if (request.method !== "POST") return json({ error: "Method not allowed." }, 405);
      return await requestRecoveryEmail(env, request, await readJSON(request), ctx);
    }
    const reader = syncRead ? readers.get(env) : undefined;
    const auth = reader?.origin === url.origin ? reader.auth : createAuth(env, url.origin);
    if (url.pathname === "/auth/recover" && request.method === "POST") return await recoverAccount(auth, env, request, await readJSON(request), ctx);
    const account = await authenticateRequest(auth, env, request);
    if (!account) {
      const deletedAccountId = await deletedAccount(env, request);
      if (deletedAccountId) return json({ deletedAccountId, error: "This sync account was deleted. Your local library is safe." }, 401);
      return json({ error: "Your session expired or was revoked. Sign in again. Your local changes are safe." }, 401);
    }
    if (syncRead && reader?.auth !== auth) readers.set(env, { origin: url.origin, auth });
    const accountId = account.id;
    const managed = await manageAccount(auth, env, request, account, () => readJSON(request));
    if (managed) return managed;
    if (url.pathname === "/workspace" && request.method === "GET") {
      const row = await env.DB.prepare(`SELECT payload, version,
        (SELECT json_group_array(id) FROM shared_projects WHERE owner_id = w.account_id) AS shared
        FROM account_workspaces w WHERE account_id = ?`).bind(accountId).first<RecordRow & { shared: string }>();
      if (!row) return json({ version: 0, projects: [] });
      const sharedIds = new Set<string>(JSON.parse(row.shared));
      return json({ version: row.version, projects: JSON.parse(row.payload).filter((project: { id: string }) => !sharedIds.has(project.id)) });
    }
    if (url.pathname === "/workspace" && request.method === "POST") {
      const parsed = privateProjectsMutationSchema.safeParse(await readJSON(request));
      if (!parsed.success) return json({ error: "Invalid project metadata." }, 400);
      const shared = await env.DB.prepare("SELECT id FROM shared_projects WHERE owner_id = ?").bind(accountId).all<{ id: string }>();
      const sharedIds = new Set(shared.results.map(project => project.id));
      const { baseVersion, mutationId } = parsed.data;
      const projects = parsed.data.projects.filter(project => !sharedIds.has(project.id));
      const payload = JSON.stringify(projects);
      const results = await env.DB.batch<{ payload?: string; version: number }>([
        env.DB.prepare(`INSERT INTO account_workspaces(account_id, version, payload, mutation_id)
          SELECT ?, 1, ?, ? WHERE ? = 0 AND NOT EXISTS (SELECT 1 FROM workspace_mutations WHERE account_id = ? AND mutation_id = ?)
          ON CONFLICT(account_id) DO NOTHING`).bind(accountId, payload, mutationId, baseVersion, accountId, mutationId),
        env.DB.prepare(`UPDATE account_workspaces SET version = version + 1, payload = ?, mutation_id = ?
          WHERE account_id = ? AND version = ? AND NOT EXISTS
          (SELECT 1 FROM workspace_mutations WHERE account_id = ? AND mutation_id = ?)`)
          .bind(payload, mutationId, accountId, baseVersion, accountId, mutationId),
        env.DB.prepare(`INSERT INTO workspace_mutations(account_id, mutation_id, version)
          SELECT account_id, mutation_id, version FROM account_workspaces WHERE account_id = ? AND mutation_id = ? AND version = ?
          ON CONFLICT(account_id, mutation_id) DO NOTHING`).bind(accountId, mutationId, baseVersion + 1),
        env.DB.prepare("SELECT version FROM workspace_mutations WHERE account_id = ? AND mutation_id = ?").bind(accountId, mutationId),
        env.DB.prepare("SELECT payload, version FROM account_workspaces WHERE account_id = ?").bind(accountId),
      ]);
      const canonical = results[4]?.results[0];
      return json({ accepted: Boolean(results[3]?.results.length), version: canonical?.version ?? 0,
        projects: (canonical?.payload ? JSON.parse(canonical.payload) : []).filter((project: { id: string }) => !sharedIds.has(project.id)) });
    }
    if (url.pathname === "/projects" && request.method === "GET") {
      const known = (url.searchParams.get("known") ?? "").split(",").filter(Boolean);
      if (known.length > 500 || known.some(id => id.length > 36)) return json({ error: "Invalid known project IDs." }, 400);
      const { results } = await env.DB.prepare(`SELECT p.id, p.payload, a.email AS owner_email,
        (SELECT json_group_array(m.email) FROM verified_memberships m WHERE m.project_id = p.id) AS emails
        FROM shared_projects p JOIN accounts a ON a.id = p.owner_id WHERE p.owner_id = ? OR p.id IN
        (SELECT project_id FROM verified_memberships WHERE account_id = ?)`)
        .bind(accountId, accountId).all<{ id: string; payload: string; owner_email: string; emails: string }>();
      const projects = results.map(row => ({ ...JSON.parse(row.payload), ownerEmail: row.owner_email,
        members: [{ email: row.owner_email, role: "owner" },
          ...(JSON.parse(row.emails) as string[]).sort().map(email => ({ email, role: "member" }))] }));
      const after = url.searchParams.get("after");
      if (after !== null && (!/^\d+$/.test(after) || !Number.isSafeInteger(Number(after))))
        return json({ error: "Invalid project cursor." }, 400);
      const missing = results.filter(row => !known.includes(row.id)).map(row => row.id);
      if (!missing.length) return json({ emailVerified: account.emailVerified, projects, records: [] });
      // The first sequence keeps linked records in creation order. Recheck
      // access in the same statement that reads the content.
      const page = await readPage(env, "records", `SELECT (SELECT min(sequence) FROM changes c
        WHERE c.account_id = r.account_id AND c.item_id = r.item_id) AS position, r.rowid AS pk
        FROM shared_projects p CROSS JOIN records r INDEXED BY records_by_project
        WHERE p.id IN (SELECT value FROM json_each(?)) AND r.account_id = p.owner_id
        AND json_extract(r.payload, '$.task.projectId') = +p.id
        AND (p.owner_id = ? OR EXISTS (SELECT 1 FROM verified_memberships m WHERE m.project_id = p.id AND m.account_id = ?))
        AND position > ? ORDER BY position`, [JSON.stringify(missing), accountId, accountId, Number(after)], after === null ? 1000 : 100);
      if (after === null && page.next)
        return json({ error: "Update Rivnote to load this large shared project. Your local work is safe." }, 426);
      return json({ emailVerified: account.emailVerified, projects, ...page });
    }
    if (["/projects", "/projects/invite", "/projects/remove"].includes(url.pathname) && request.method === "POST") {
      const type = url.pathname === "/projects" ? "sync.project.share" : url.pathname === "/projects/invite" ? "sync.project.invite" : "sync.project.remove";
      const parsed = syncFeatureCommandSchema.safeParse({ ...(await readJSON(request) as object), type });
      if (!parsed.success || !["sync.project.share", "sync.project.invite", "sync.project.remove"].includes(parsed.data.type))
        return json({ error: "Invalid project request." }, 400);
      const input = parsed.data;
      if (input.type !== "sync.project.remove" && !account.emailVerified)
        return json({ error: "Verify your email in Your account before sharing a project." }, 403);
      if (input.type === "sync.project.share") {
        const existing = await env.DB.prepare("SELECT owner_id FROM shared_projects WHERE id = ?").bind(input.project.id).first<{ owner_id: string }>();
        if (existing && existing.owner_id !== accountId) return json({ error: "Only the owner can update a shared project." }, 403);
        if (input.project.parentId) return json({ error: "Share a top-level project. Move a sub-project to the top level first." }, 400);
        const linked = await env.DB.prepare("SELECT item_id FROM records WHERE account_id = ? AND json_extract(payload, '$.task.projectId') = ? AND json_extract(payload, '$.linkedNoteId') IS NOT NULL")
          .bind(accountId, input.project.id).first();
        if (linked) return json({ error: "Remove private note links from this project's tasks before sharing." }, 400);
        const outsideDependency = await env.DB.prepare(`SELECT r.item_id FROM records r WHERE r.account_id = ?
          AND json_extract(r.payload, '$.task.projectId') = ? AND EXISTS
          (SELECT 1 FROM json_each(json_array(json_extract(r.payload, '$.recurrenceSourceId'), json_extract(r.payload, '$.task.parentId'))) ref
            WHERE ref.value IS NOT NULL AND NOT EXISTS (SELECT 1 FROM records dep WHERE dep.account_id = r.account_id
              AND dep.item_id = ref.value AND json_extract(dep.payload, '$.task.projectId') = ?))`)
          .bind(accountId, input.project.id, input.project.id).first();
        if (outsideDependency) return json({ error: "Move this project's parent tasks and recurrence history into the same project before sharing." }, 400);
        const saved = await env.DB.prepare(`INSERT INTO shared_projects(id, owner_id, payload)
          SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM retired_projects WHERE id = ?)
          ON CONFLICT(id) DO UPDATE SET payload = excluded.payload WHERE owner_id = ? RETURNING id`)
          .bind(input.project.id, accountId, JSON.stringify(input.project), input.project.id, accountId).first();
        if (!saved) return json({ error: "This project is no longer available." }, 403);
        return json({ ok: true });
      }
      if (input.type !== "sync.project.invite" && input.type !== "sync.project.remove") return json({ error: "Invalid project request." }, 400);
      const project = await env.DB.prepare("SELECT owner_id FROM shared_projects WHERE id = ?").bind(input.projectId).first<{ owner_id: string }>();
      if (!project || project.owner_id !== accountId) return json({ error: "Only the project owner can manage members." }, 403);
      if (input.email === account.email) return json({ error: "The owner already has access." }, 400);
      if (input.type === "sync.project.invite") {
        const granted = await env.DB.prepare(`INSERT INTO project_members(project_id, account_id)
          SELECT p.id, member.id FROM shared_projects p JOIN verified_accounts owner ON owner.id = p.owner_id
            JOIN verified_accounts member ON member.email = ? WHERE p.id = ? AND p.owner_id = ?
            AND NOT EXISTS (SELECT 1 FROM records r WHERE r.account_id = member.id
              AND json_extract(r.payload, '$.task.projectId') = +p.id)
            AND NOT EXISTS (SELECT 1 FROM account_workspaces w, json_each(w.payload) candidate WHERE w.account_id = member.id
              AND json_extract(candidate.value, '$.id') = p.id)
          ON CONFLICT(project_id, account_id) DO UPDATE SET account_id = excluded.account_id RETURNING account_id`)
          .bind(input.email, input.projectId, accountId).first();
        if (!granted) return json({ error: "Ask this person to create an account and verify their email before you invite them." }, 404);
      } else {
        await env.DB.batch([
          env.DB.prepare(`UPDATE records SET payload = json_set(payload, '$.task.assignee', '', '$.updatedAt', ?),
            version = version + 1, mutation_id = lower(hex(randomblob(16))) WHERE account_id = ?
            AND json_extract(payload, '$.task.projectId') = ? AND json_extract(payload, '$.task.assignee') = ?`)
            .bind(new Date().toISOString(), accountId, input.projectId, input.email),
          env.DB.prepare(`UPDATE changes SET payload = json_set(payload, '$.task.assignee', '')
            WHERE account_id = ? AND json_extract(payload, '$.task.projectId') = ? AND json_extract(payload, '$.task.assignee') = ?`)
            .bind(accountId, input.projectId, input.email),
          env.DB.prepare(`DELETE FROM project_members WHERE project_id = ? AND account_id = (SELECT id FROM accounts WHERE email = ?)
            AND EXISTS (SELECT 1 FROM shared_projects WHERE id = ? AND owner_id = ?)`)
            .bind(input.projectId, input.email, input.projectId, accountId),
        ]);
      }
      return json({ ok: true });
    }
    if (url.pathname !== "/sync") return json({ error: "Method not allowed." }, 405);
    if (request.method === "GET") {
      const rawCursor = url.searchParams.get("cursor") ?? "0";
      const cursor = Number(rawCursor);
      if (!/^\d+$/.test(rawCursor) || !Number.isSafeInteger(cursor)) return json({ error: "Invalid sync cursor." }, 400);
      const { records: changes, next } = await readPage(env, "changes",
        `SELECT sequence AS position, sequence AS pk FROM changes WHERE account_id = ? AND sequence > ?
          UNION ALL
          SELECT c.sequence, c.sequence FROM verified_memberships m CROSS JOIN changes c INDEXED BY changes_by_project
            WHERE c.account_id = m.owner_id AND json_extract(c.payload, '$.task.projectId') = +m.project_id
            AND m.account_id = ? AND c.sequence > ?
          ORDER BY position`, [accountId, cursor, accountId, cursor]);
      return json({ changes, cursor: changes.at(-1)?.sequence ?? cursor, hasMore: next !== undefined });
    }
    if (request.method !== "POST") return json({ error: "Method not allowed." }, 405);
    const input = await readJSON(request);
    const parsed = syncMutationSchema.safeParse(input);
    if (!parsed.success) return json({ error: "Invalid sync change." }, 400);
    const { item: source, mutationId, baseVersion } = parsed.data;
    const item = source.deletedAt && (source.deletedAt === purgedAt || Date.parse(source.deletedAt) < Date.now() - trashRetentionMs)
      ? syncItemSchema.parse({
        id: source.id, kind: source.kind, title: "Deleted item", body: "", space: "Inbox", priority: false, done: false,
        scheduledAt: null, recurrence: "none", linkedNoteId: null, recurrenceSourceId: null, conflictOf: null,
        task: { projectId: source.task.projectId }, createdAt: source.createdAt, updatedAt: source.updatedAt, deletedAt: purgedAt,
      }) : source;
    let storageAccountId = accountId;
    let isSharedProject = false;
    let existingPrivateProject = false;
    const projectId = item.task.projectId;
    if (projectId) {
      const shared = await env.DB.prepare(`SELECT p.owner_id, p.payload FROM shared_projects p WHERE p.id = ? AND
        (p.owner_id = ? OR EXISTS (SELECT 1 FROM verified_memberships m WHERE m.project_id = p.id AND m.account_id = ?))`)
        .bind(projectId, accountId, accountId).first<{ owner_id: string; payload: string }>();
      if (!shared && await env.DB.prepare("SELECT id FROM shared_projects WHERE id = ? UNION ALL SELECT id FROM retired_projects WHERE id = ?")
        .bind(projectId, projectId).first()) {
        // Imported private projects can share a UUID with another account's project.
        existingPrivateProject = Boolean(await env.DB.prepare(`SELECT 1 FROM records
          WHERE account_id = ? AND json_extract(payload, '$.task.projectId') = ?
          UNION ALL SELECT 1 FROM account_workspaces w, json_each(w.payload) p
          WHERE w.account_id = ? AND json_extract(p.value, '$.id') = ? LIMIT 1`)
          .bind(accountId, projectId, accountId, projectId).first());
        if (!existingPrivateProject)
          return json({ code: "project_unavailable", error: "You no longer have access to this shared project." }, 403);
      }
      if (shared) {
        storageAccountId = shared.owner_id;
        isSharedProject = true;
        const sections = JSON.parse(shared.payload).sections as { id: string }[];
        if (item.task.sectionId && !sections.some(section => section.id === item.task.sectionId))
          return json({ error: "Choose a section that belongs to this project." }, 400);
        if (item.linkedNoteId) return json({ error: "Private note links cannot be attached to shared tasks." }, 400);
        if (item.task.assignee && item.task.assignee !== account.email) {
          const assignee = await env.DB.prepare(`SELECT a.id FROM accounts a WHERE a.email = ? AND
            (a.id = ? OR EXISTS (SELECT 1 FROM verified_memberships m WHERE m.project_id = ? AND m.account_id = a.id))`)
            .bind(item.task.assignee, shared.owner_id, projectId).first();
          if (!assignee) return json({ error: "Choose an assignee who belongs to this project." }, 400);
        }
      }
    }
    const ownership = await env.DB.prepare("SELECT account_id, payload FROM records WHERE item_id = ?").bind(item.id)
      .first<{ account_id: string; payload: string }>();
    if (ownership && ownership.account_id !== storageAccountId) return json({ error: "This item belongs to another workspace." }, 409);
    if (ownership) {
      const previousProject = JSON.parse(ownership.payload).task?.projectId;
      if (isSharedProject && previousProject !== projectId && storageAccountId !== accountId)
        return json({ error: "Only the owner can move a private task into a shared project." }, 403);
      if (previousProject && previousProject !== projectId && await env.DB.prepare("SELECT id FROM shared_projects WHERE id = ? AND owner_id = ?").bind(previousProject, storageAccountId).first())
        return json({ error: "Shared tasks must stay in their shared project." }, 400);
    }
    for (const [reference, kind] of [[item.linkedNoteId, "note"], [item.recurrenceSourceId, "task"], [item.task.parentId, "task"], [item.conflictOf, item.kind]] as const) {
      if (!reference) continue;
      const dependency = await env.DB.prepare("SELECT payload FROM records WHERE account_id = ? AND item_id = ? AND json_extract(payload, '$.kind') = ?")
        .bind(storageAccountId, reference, kind).first<{ payload: string }>();
      if (!dependency) return json({ error: "Sync the linked item first." }, 409);
      const linked = JSON.parse(dependency.payload);
      if (!ownership && reference === item.conflictOf && linked.deletedAt === purgedAt)
        return json({ error: "This edit is only on this device because the original was permanently deleted. Review conflicts and keep the edit as a separate item to sync it." }, 409);
      if (isSharedProject && linked.task?.projectId !== projectId)
        return json({ error: "Shared task dependencies must belong to the same project." }, 400);
    }
    if (ownership && JSON.parse(ownership.payload).kind !== item.kind) return json({ error: "An item cannot change kind." }, 400);
    const payload = JSON.stringify(item);
    const receipt = env.DB.prepare("SELECT item_id, version FROM mutations WHERE account_id = ? AND mutation_id = ?").bind(storageAccountId, mutationId);
    const result = await env.DB.batch<{ version: number; item_id?: string; payload?: string }>([
      env.DB.prepare(`INSERT INTO records(account_id, item_id, version, payload, mutation_id)
        SELECT ?, ?, 1, ?, ? WHERE ? = 0 AND NOT EXISTS
          (SELECT 1 FROM mutations WHERE account_id = ? AND mutation_id = ?) AND NOT EXISTS
          (SELECT 1 FROM records WHERE item_id = ? AND account_id <> ?) AND
          (? = 1 OR (NOT EXISTS (SELECT 1 FROM retired_projects WHERE id = ?) AND NOT EXISTS
            (SELECT 1 FROM shared_projects WHERE id = ? AND owner_id <> ?))) AND
          (? = ? OR EXISTS (SELECT 1 FROM verified_memberships WHERE project_id = ? AND account_id = ?))
        ON CONFLICT(account_id, item_id) DO NOTHING`).bind(storageAccountId, item.id, payload, mutationId, baseVersion,
          storageAccountId, mutationId, item.id, storageAccountId, Number(existingPrivateProject), projectId, projectId, storageAccountId,
          storageAccountId, accountId, projectId, accountId),
      env.DB.prepare(`UPDATE records SET version = version + 1, payload = ?, mutation_id = ?
        WHERE account_id = ? AND item_id = ? AND version = ? AND version > 0 AND json_extract(payload, '$.kind') = ?
        AND json_extract(payload, '$.deletedAt') IS NOT ?
        AND NOT EXISTS (SELECT 1 FROM mutations WHERE account_id = ? AND mutation_id = ?)
        AND (? = ? OR EXISTS (SELECT 1 FROM verified_memberships WHERE project_id = ? AND account_id = ?))`)
        .bind(payload, mutationId, storageAccountId, item.id, baseVersion, item.kind, purgedAt, storageAccountId, mutationId, storageAccountId, accountId, projectId, accountId),
      env.DB.prepare(`INSERT INTO mutations(account_id, mutation_id, item_id, version)
        SELECT account_id, mutation_id, item_id, version FROM records
        WHERE account_id = ? AND item_id = ? AND mutation_id = ? AND version = ?
        ON CONFLICT(account_id, mutation_id) DO NOTHING`).bind(storageAccountId, item.id, mutationId, baseVersion + 1),
      receipt,
      env.DB.prepare(`SELECT payload, version FROM records WHERE account_id = ? AND item_id = ?
        AND (? = ? OR EXISTS (SELECT 1 FROM verified_memberships WHERE project_id = ? AND account_id = ?))`)
        .bind(storageAccountId, item.id, storageAccountId, accountId, projectId, accountId),
    ]);
    const accepted = result[3]!.results[0];
    const current = result[4]!.results[0];
    if (!current?.payload && projectId && (isSharedProject ||
        await env.DB.prepare("SELECT 1 FROM retired_projects WHERE id = ?").bind(projectId).first()))
      return json({ code: "project_unavailable", error: "You no longer have access to this shared project." }, 403);
    if (!current?.payload) return json({ error: "The item has not been synced yet. Reconnect using the original account." }, 409);
    if (accepted && accepted.item_id !== item.id) return json({ error: "Mutation ID was already used for another item." }, 409);
    return json({ accepted: Boolean(accepted), version: accepted?.version ?? current.version,
      current: { item: JSON.parse(current.payload), version: current.version } });
  } catch (error) {
    if (error instanceof SyntaxError) return json({ error: "Invalid JSON." }, 400);
    if (error instanceof RangeError) return json({ error: "Request is too large." }, 413);
    // Recheck the session and project access after backoff. A revocation can land while a read is waiting.
    if (syncRead && attempt < 3) {
      // Better Auth can wrap a D1 error that itself wraps the overload message.
      let cause: unknown = error;
      for (let depth = 0; depth < 3 && cause instanceof Error; depth++) {
        if (/D1 DB is overloaded|too many resources consumed/i.test(cause.message)) {
          await new Promise(resolve => setTimeout(resolve, (600 + Math.random() * 300) * 2 ** attempt));
          return handle(request, env, ctx, attempt + 1);
        }
        cause = cause.cause;
      }
    }
    return json({ error: "Sync service is temporarily unavailable. Your local changes are safe." }, 503);
  }
}
