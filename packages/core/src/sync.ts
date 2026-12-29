import {
  syncFeaturesSchema,
  sharedProjectsResponseSchema,
  deviceSchema,
  privateProjectsSchema,
  privateProjectsResultSchema,
  type SyncFeatures,
  type SyncFeatureCommand,
  syncEndpointSchema,
  syncCredentialsSchema,
  syncSessionSchema,
  syncPullResultSchema,
  syncPushResultSchema,
  syncRecordSchema,
  type SyncCredentials,
  type Command,
  type SyncStatus,
} from "@rivnote/contracts";
import type { RivnoteDatabase } from "./database.ts";

export type SyncAuthCommand = Extract<
  Command,
  { type: "sync.login" | "sync.signup" }
>;

export type SyncFetch = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    redirect: "error";
    signal: AbortSignal;
  },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

class SyncRequestError extends Error {}
class SessionExpiredError extends SyncRequestError {}
class ProjectUnavailableError extends SyncRequestError {}

export class RivnoteSync {
  private credentials: SyncCredentials | null = null;
  private features: SyncFeatures = syncFeaturesSchema.parse({});
  private phase: SyncStatus["phase"] = "disconnected";
  private error = "";
  private lastSyncedAt: string | null = null;
  private running: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;
  private deleting = false;

  private readonly database: RivnoteDatabase;
  private readonly changed: () => void;
  private readonly deviceName: string;
  private readonly fetchRequest: SyncFetch;
  private readonly onAccountDeleted?: () => void | Promise<void>;

  constructor(
    database: RivnoteDatabase,
    changed: () => void,
    deviceName: string,
    fetchRequest: SyncFetch = fetch,
    onAccountDeleted?: () => void | Promise<void>,
  ) {
    this.database = database;
    this.changed = changed;
    this.deviceName = deviceName;
    this.fetchRequest = fetchRequest;
    this.onAccountDeleted = onAccountDeleted;
  }

  statusFeatures(): SyncFeatures {
    return this.features;
  }

  status(): SyncStatus {
    return {
      connected: this.credentials !== null,
      accountDeleted: this.database.syncAccount()?.deleted,
      endpoint:
        this.credentials?.endpoint ??
        this.database.syncAccount()?.endpoint ??
        "",
      email: this.credentials?.email ?? "",
      phase: this.phase,
      ...this.database.syncCounts(),
      lastSyncedAt: this.lastSyncedAt,
      error: this.error,
    };
  }

  restore(credentials: SyncCredentials): void {
    credentials = syncCredentialsSchema.parse(credentials);
    this.database.bindSyncAccount(credentials.endpoint, credentials.accountId);
    this.credentials = credentials;
    this.error = "";
    this.features.error = "";
    this.phase = "pending";
    this.schedule(0);
  }

  restoreFailed(): void {
    this.phase = "error";
    this.error =
      "Your saved session could not be opened. Sign in again; local changes are safe.";
  }

  async authenticate(command: SyncAuthCommand): Promise<SyncCredentials> {
    if (this.running) await this.running;
    const endpoint = syncEndpointSchema.parse(command.endpoint);
    const bound = this.database.syncAccount();
    if (bound && bound.endpoint !== endpoint)
      throw new Error("Use a separate Rivnote profile for another sync server.");
    if (bound && command.type === "sync.signup")
      throw new Error("Sign in with the existing account for this workspace.");
    const response = await this.request(
      endpoint,
      command.type === "sync.signup" ? "/auth/signup" : "/auth/login",
      null,
      {
        email: command.email,
        password: command.password,
        deviceName: this.deviceName,
      },
    );
    const session = syncSessionSchema.parse(response);
    try {
      this.database.bindSyncAccount(endpoint, session.accountId);
    } catch (error) {
      await this.logout({ ...session, endpoint });
      throw error;
    }
    const recoveryCode = (response as { recoveryCode?: unknown }).recoveryCode;
    if (typeof recoveryCode === "string" && /^[0-9a-f]{64}$/.test(recoveryCode))
      this.features.recoveryCode = recoveryCode;
    return { ...session, endpoint };
  }

  async feature(command: SyncFeatureCommand): Promise<SyncCredentials | null> {
    if (this.running) await this.running;
    if (this.deleting) throw new Error("Account deletion is in progress.");
    this.features.error = "";
    const credentials = this.credentials;
    try {
      if (command.type === "sync.recover" || command.type === "sync.recovery.email") {
        const endpoint = syncEndpointSchema.parse(command.endpoint);
        const bound = this.database.syncAccount();
        if (bound && bound.endpoint !== endpoint)
          throw new Error(
            "Use the sync server already connected to this workspace.",
          );
        if (command.type === "sync.recovery.email") {
          const result = await this.request(endpoint, "/auth/recover/email", null, {
            email: command.email,
            expectedAccountId: bound?.accountId,
          }) as { accepted?: boolean };
          if (!result.accepted) throw new Error("Recovery email is unavailable.");
          return null;
        }
        const response = await this.request(endpoint, "/auth/recover", null, {
          ...command,
          expectedAccountId: bound?.accountId,
        });
        const session = syncSessionSchema.parse(response);
        this.database.bindSyncAccount(endpoint, session.accountId);
        const code = (response as { recoveryCode?: unknown }).recoveryCode;
        this.features.recoveryCode = typeof code === "string" ? code : "";
        return { ...session, endpoint };
      }
      if (!credentials)
        throw new Error(
          "Connect Rivnote Sync before managing your account or shared projects.",
        );
      if (command.type === "sync.email.send" || command.type === "sync.email.verify") {
        const verify = command.type === "sync.email.verify";
        const result = await this.request(credentials.endpoint, verify ? "/account/verify" : "/account/verification",
          credentials.token, verify ? { code: command.code } : {}) as { sent?: boolean; emailVerified?: boolean };
        if (result.emailVerified === true) {
          this.features.emailVerified = true;
          this.localChanged();
        } else if (verify || result.sent !== true) throw new Error("Email verification is unavailable on this server.");
      } else if (command.type === "sync.account.delete") {
        this.deleting = true;
        clearTimeout(this.timer);
        try {
          await this.refreshProjects(credentials);
          let result;
          try {
            result = await this.request(credentials.endpoint, "/account/delete", credentials.token, {
              email: command.email, password: command.password,
            }) as { deleted?: boolean; accountId?: string };
          } catch (cause) {
            if (cause instanceof SyncRequestError) throw cause;
            // A lost response may follow a committed deletion. Never replay a destructive request.
            try {
              await this.request(credentials.endpoint, "/account", credentials.token);
            } catch (statusError) {
              if (statusError instanceof SyncRequestError) throw statusError;
              throw new SyncRequestError("Couldn’t confirm deletion. Rivnote will check again when you’re online.");
            }
            throw new SyncRequestError("The account is still active. Try deleting it again when you’re online.");
          }
          if (result.deleted !== true || result.accountId !== credentials.accountId)
            throw new SyncRequestError("The server did not confirm account deletion.");
          await this.finishDeletion(credentials);
          return null;
        } finally {
          this.deleting = false;
          if (this.credentials === credentials) this.schedule(15_000);
        }
      } else if (command.type === "sync.recovery.create") {
        const response = await this.request(
          credentials.endpoint,
          "/auth/recovery",
          credentials.token,
          {},
        );
        const code = (response as { recoveryCode?: unknown }).recoveryCode;
        if (typeof code !== "string" || !/^[0-9a-f]{64}$/.test(code))
          throw new Error("The sync server returned an invalid recovery code.");
        this.features.recoveryCode = code;
      } else if (command.type === "sync.devices") {
        await this.refreshDevices(credentials);
      } else if (command.type === "sync.device.revoke") {
        await this.request(
          credentials.endpoint,
          "/auth/revoke",
          credentials.token,
          { id: command.id },
        );
        await this.refreshDevices(credentials);
      } else {
        const path =
          command.type === "sync.project.share"
            ? "/projects"
            : command.type === "sync.project.invite"
              ? "/projects/invite"
              : "/projects/remove";
        await this.request(
          credentials.endpoint,
          path,
          credentials.token,
          command,
        );
        await this.refreshProjects(credentials);
        this.localChanged();
      }
      this.changed();
      return null;
    } catch (error) {
      if (this.credentials !== credentials) return null;
      if (error instanceof SessionExpiredError) {
        this.phase = "expired";
        this.error = error.message;
      }
      this.features.error =
        error instanceof Error ? error.message : "The sync request failed.";
      this.changed();
      throw error;
    }
  }

  private async refreshDevices(credentials: SyncCredentials): Promise<void> {
    const response = (await this.request(
      credentials.endpoint,
      "/auth/devices",
      credentials.token,
    )) as { devices?: unknown };
    this.features.devices = deviceSchema.array().parse(response.devices);
  }

  private async refreshProjects(credentials: SyncCredentials): Promise<void> {
    // Keep the URL below the Worker request limit even with hundreds of shared projects.
    const known = this.features.projects.slice(0, 350).map(project => project.id).join(",");
    let after = 0;
    for (;;) {
      const response = sharedProjectsResponseSchema.parse(
        await this.request(credentials.endpoint, `/projects?known=${encodeURIComponent(known)}&after=${after}`, credentials.token),
      );
      this.database.applySharedProjects(
        response.projects,
        response.projects.map(project => project.id),
        response.projects.filter(project => project.ownerEmail === credentials.email).map(project => project.id),
      );
      this.database.applySync(response.records.map(record => syncRecordSchema.parse(record)));
      if (response.next === undefined) {
        this.features.projects = response.projects;
        this.features.emailVerified = response.emailVerified;
        return;
      }
      if (response.next <= after) throw new SyncRequestError("The server returned a repeated project page.");
      after = response.next;
    }
  }

  private async refreshPrivateProjects(
    credentials: SyncCredentials,
  ): Promise<void> {
    const remote = privateProjectsSchema.parse(
      await this.request(credentials.endpoint, "/workspace", credentials.token),
    );
    this.database.applyPrivateProjects(remote.projects, remote.version);
    const local = this.database.projectSyncState();
    if (!local.dirty) return;
    const result = privateProjectsResultSchema.parse(
      await this.request(
        credentials.endpoint,
        "/workspace",
        credentials.token,
        {
          projects: local.projects,
          baseVersion: local.version,
          mutationId: local.mutationId,
        },
      ),
    );
    if (result.accepted)
      this.database.acknowledgeProjects(local.mutationId, result.version);
    this.database.applyPrivateProjects(result.projects, result.version);
  }

  localChanged(notify = true): void {
    if (!this.credentials) return;
    if (this.phase !== "syncing" && this.phase !== "expired") this.phase = "pending";
    if (notify) this.changed();
    this.schedule(500);
  }

  private schedule(delay: number): void {
    clearTimeout(this.timer);
    if (this.stopped || !this.credentials || this.phase === "expired") return;
    this.timer = setTimeout(() => void this.sync(), delay);
  }

  sync(): Promise<void> {
    if (this.running) return this.running;
    if (!this.credentials || this.stopped || this.deleting || this.phase === "expired") return Promise.resolve();
    const credentials = this.credentials;
    this.running = this.exchange(credentials).finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async exchange(credentials: SyncCredentials): Promise<void> {
    this.phase = "syncing";
    this.error = "";
    this.changed();
    let hasMore = false;
    try {
      await this.refreshProjects(credentials);
      await this.refreshPrivateProjects(credentials);
      const pull = syncPullResultSchema.parse(
        await this.request(
          credentials.endpoint,
          `/sync?cursor=${this.database.syncCursor()}`,
          credentials.token,
        ),
      );
      this.database.applySync(pull.changes, pull.cursor);
      hasMore = pull.hasMore;
      if (!hasMore) {
        const revoked = new Set<string>();
        for (const mutation of this.database.pendingChanges()) {
          const projectId = mutation.item.task.projectId;
          if (projectId && revoked.has(projectId)) continue;
          let push;
          try {
            push = syncPushResultSchema.parse(
              await this.request(credentials.endpoint, "/sync", credentials.token, mutation),
            );
          } catch (error) {
            if (!(error instanceof ProjectUnavailableError) || !projectId ||
                !this.features.projects.some(project => project.id === projectId)) throw error;
            await this.refreshProjects(credentials);
            if (this.features.projects.some(project => project.id === projectId)) throw error;
            revoked.add(projectId);
            continue;
          }
          if (push.current.item.id !== mutation.item.id)
            throw new Error("The sync server returned the wrong item.");
          if (push.accepted)
            this.database.acknowledgeSync(mutation, push.version);
          this.database.applySync([push.current]);
        }
      }
      this.features.error = "";
      this.lastSyncedAt = new Date().toISOString();
      this.phase =
        this.database.syncCounts().pending ||
        this.database.projectSyncState().dirty ||
        hasMore
          ? "pending"
          : "synced";
    } catch (error) {
      if (this.credentials !== credentials) return;
      const offline =
        error instanceof Error &&
        ["TypeError", "TimeoutError", "AbortError"].includes(error.name);
      this.phase = error instanceof SessionExpiredError ? "expired" : offline ? "offline" : "error";
      this.error =
        error instanceof SyncRequestError
          ? error.message
          : error instanceof Error && error.name === "ZodError"
            ? "The sync server returned an incompatible response. Your local changes are safe."
            : offline
              ? "Could not reach the sync server. Changes are saved locally and will retry automatically."
              : "Sync needs attention. Your local changes are safe; try again or reconnect.";
    } finally {
      if (!this.stopped) {
        this.changed();
        this.schedule(this.phase === "pending" ? 100 : 15_000);
      }
    }
  }

  private async request(
    endpoint: string,
    path: string,
    token: string | null,
    body?: unknown,
  ): Promise<unknown> {
    const session = this.credentials;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10_000);
    try {
      const response = await this.fetchRequest(`${endpoint}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: "error",
        signal: controller.signal,
      });
      if (!response.ok) {
        const detail = (await response.json().catch(() => null)) as {
          error?: unknown;
          deletedAccountId?: unknown;
          code?: unknown;
        } | null;
        if (response.status === 401 && session && this.credentials === session && token === session.token &&
            detail?.deletedAccountId === session.accountId) await this.finishDeletion(session);
        if (token && response.status === 401)
          throw new SessionExpiredError("Sign in again to resume syncing. Your changes are saved on this device.");
        if (response.status === 403 && detail?.code === "project_unavailable")
          throw new ProjectUnavailableError("You no longer have access to this shared project.");
        if (typeof detail?.error === "string" && detail.error.length <= 500)
          throw new SyncRequestError(detail.error);
        const messages: Record<number, string> = {
          401: "Email or password is incorrect.",
          403: "This account does not have access to this sync server.",
          409: "Unable to create this account. Try signing in.",
          429: "Too many sign-in attempts. Try again in a minute.",
        };
        throw new SyncRequestError(
          messages[response.status] ??
            "The sync server could not complete this request. Local changes are safe.",
        );
      }
      const data = await response.json();
      if (token && session !== this.credentials)
        throw new SyncRequestError("The sync session changed.");
      return data;
    } catch (cause) {
      if (controller.signal.aborted) {
        const error = new Error("The sync server took too long to respond. Try again.");
        error.name = "TimeoutError";
        throw error;
      }
      if (cause instanceof Error && cause.name === "TypeError")
        throw new TypeError("Could not reach the sync server. Check your connection and try again.");
      throw cause;
    } finally {
      clearTimeout(timeout);
    }
  }

  private async finishDeletion(credentials: SyncCredentials): Promise<void> {
    try {
      this.database.retireSyncAccount(credentials.accountId);
      await this.onAccountDeleted?.();
    } catch {
      throw new SyncRequestError("The account was deleted. Local sign-out needs attention. Free up space, then restart Rivnote.");
    }
    this.clearSession();
    this.changed();
  }

  async disconnect(): Promise<void> {
    if (this.deleting) throw new Error("Account deletion is in progress.");
    clearTimeout(this.timer);
    if (this.running) await this.running;
    clearTimeout(this.timer);
    const credentials = this.credentials;
    this.clearSession();
    this.changed();
    if (credentials) await this.logout(credentials);
  }

  private clearSession(): void {
    clearTimeout(this.timer);
    this.credentials = null;
    this.features = syncFeaturesSchema.parse({});
    this.phase = "disconnected";
    this.lastSyncedAt = null;
    this.error = "";
  }

  private async logout(credentials: SyncCredentials): Promise<void> {
    try {
      await this.request(credentials.endpoint, "/auth/logout", credentials.token, {});
    } catch {
      // Offline sessions expire on the server after 30 days.
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    if (this.running) await this.running;
  }
}
