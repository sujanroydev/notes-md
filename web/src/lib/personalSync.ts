import { v4 as uuid } from "uuid";
import {
  PERSONAL_DB,
  PERSONAL_SYNC_EVENT,
  PERSONAL_SYNC_USER_KEY,
  queueAllPersonalNotes,
  queuePersonalNoteForSync,
  type PersonalFolder,
  type PersonalNote,
  type PersonalSyncQueueItem,
} from "@/stores/personalDb";

const SYNC_LOCK_NAME = "notes-md-personal-sync";
const MAX_RETRY_DELAY = 5 * 60 * 1000;
const BATCH_SIZE = 100;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type PersonalSyncStatus = {
  state: "disabled" | "syncing" | "synced" | "offline" | "failed";
  lastSyncedAt: string | null;
  pendingCount: number;
  error?: string;
};

interface PersonalCloudData {
  note: PersonalNote;
  folder: PersonalFolder | null;
}

interface RemotePersonalNote {
  id: string;
  userId: string;
  data: PersonalCloudData;
  version: number;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

interface SyncResponse {
  synced: RemotePersonalNote[];
  deleted: string[];
  conflicts: Array<{
    id: string;
    reason: string;
    remote: RemotePersonalNote | null;
  }>;
}

interface PersonalSyncChange {
  id: string;
  type: "upsert" | "delete";
  note: PersonalCloudData | null;
  base_version: number;
}

let syncing = false;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let syncDebounceTimer: ReturnType<typeof setTimeout> | null = null;
const pausedNoteSync = new Set<string>();

function isEnabledFor(userId: string): boolean {
  return localStorage.getItem(PERSONAL_SYNC_USER_KEY) === userId;
}

function stateKey(userId: string, key: string): string {
  return `${key}:${userId}`;
}

function noteStateKey(userId: string, noteId: string): string {
  return `note:${userId}:${noteId}`;
}

function retryStateKey(userId: string): string {
  return stateKey(userId, "retry");
}

function emitStatus(status: PersonalSyncStatus): void {
  window.dispatchEvent(
    new CustomEvent("notes-md:personal-sync-status", { detail: status }),
  );
}

function emitSyncNeeded(): void {
  window.dispatchEvent(new Event(PERSONAL_SYNC_EVENT));
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : "The sync request failed.";
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "";
}

function isPersonalNote(value: unknown): value is PersonalNote {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const note = value as Record<string, unknown>;
  return (
    typeof note.id === "string" &&
    UUID_PATTERN.test(note.id) &&
    typeof note.title === "string" &&
    note.title.trim().length > 0 &&
    note.title.length <= 120 &&
    typeof note.content === "string" &&
    note.content.length <= 10 * 1024 * 1024 &&
    (note.folderId === null ||
      (typeof note.folderId === "string" &&
        UUID_PATTERN.test(note.folderId))) &&
    typeof note.favorite === "boolean" &&
    typeof note.archived === "boolean" &&
    typeof note.trashed === "boolean" &&
    Array.isArray(note.tags) &&
    note.tags.every((tag) =>
      typeof tag === "object" &&
      tag !== null &&
      typeof tag.id === "string" &&
      UUID_PATTERN.test(tag.id) &&
      typeof tag.label === "string" &&
      tag.label.trim().length > 0 &&
      tag.label.length <= 120,
    ) &&
    typeof note.createdAt === "string" &&
    Number.isFinite(Date.parse(note.createdAt)) &&
    typeof note.updatedAt === "string" &&
    Number.isFinite(Date.parse(note.updatedAt))
  );
}

function isValidRemote(
  value: unknown,
  userId: string,
): value is RemotePersonalNote {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const remote = value as Record<string, unknown>;
  if (
    typeof remote.id !== "string" ||
    !UUID_PATTERN.test(remote.id) ||
    remote.userId !== userId ||
    typeof remote.version !== "number" ||
    !Number.isSafeInteger(remote.version) ||
    remote.version < 1 ||
    typeof remote.createdAt !== "string" ||
    !Number.isFinite(Date.parse(remote.createdAt)) ||
    typeof remote.updatedAt !== "string" ||
    !Number.isFinite(Date.parse(remote.updatedAt)) ||
    (remote.deletedAt !== null &&
      (typeof remote.deletedAt !== "string" ||
        !Number.isFinite(Date.parse(remote.deletedAt))))
  ) {
    return false;
  }
  const data = remote.data;
  if (typeof data !== "object" || data === null) {
    return false;
  }
  const payload = data as Record<string, unknown>;
  if (
    !isPersonalNote(payload.note) ||
    payload.note.id !== remote.id
  ) {
    return false;
  }
  const folder = payload.folder;
  if (folder === null) {
    return payload.note.folderId === null;
  }
  if (typeof folder !== "object") {
    return false;
  }
  const folderRecord = folder as Record<string, unknown>;
  return (
    typeof folderRecord.id === "string" &&
    UUID_PATTERN.test(folderRecord.id) &&
    payload.note.folderId === folderRecord.id &&
    typeof folderRecord.label === "string" &&
    folderRecord.label.trim().length > 0 &&
    folderRecord.label.length <= 120 &&
    typeof folderRecord.icon === "string" &&
    folderRecord.icon.length <= 64
  );
}

async function getPersonalNoteData(note: PersonalNote): Promise<PersonalCloudData> {
  const folder = note.folderId
    ? await PERSONAL_DB.folders.get(note.folderId)
    : undefined;
  if (note.folderId && !folder) {
    throw new Error(`The folder for "${note.title}" is missing locally.`);
  }
  return { note, folder: folder ?? null };
}

async function readJson<T>(response: Response, label: string): Promise<T> {
  let value: unknown;
  try {
    value = await response.json();
  } catch {
    throw new Error(`${label}: the server returned invalid JSON.`);
  }
  if (!response.ok) {
    const message =
      typeof value === "object" && value !== null &&
      typeof (value as Record<string, unknown>).error === "string"
        ? String((value as Record<string, unknown>).error)
        : `${label} (HTTP ${response.status})`;
    throw new Error(message);
  }
  return value as T;
}

async function requestSession(userId: string): Promise<boolean> {
  const response = await fetch("/api/auth/session", { cache: "no-store" });
  if (response.status === 401) {
    disablePersonalCloudSync();
    return false;
  }
  const result = await readJson<{ user?: { id?: string } }>(
    response,
    "Could not verify the account",
  );
  if (result.user?.id !== userId) {
    disablePersonalCloudSync();
    return false;
  }
  return true;
}

async function applyRemoteNote(
  userId: string,
  remote: RemotePersonalNote,
): Promise<void> {
  const key = noteStateKey(userId, remote.id);
  await PERSONAL_DB.transaction(
    "rw",
    PERSONAL_DB.notes,
    PERSONAL_DB.folders,
    PERSONAL_DB.tags,
    PERSONAL_DB.syncState,
    async () => {
      if (remote.deletedAt) {
        await PERSONAL_DB.notes.delete(remote.id);
      } else {
        const note = remote.data.note;
        if (remote.data.folder) {
          await PERSONAL_DB.folders.put(remote.data.folder);
        }
        for (const tag of note.tags ?? []) {
          await PERSONAL_DB.tags.put(tag);
        }
        await PERSONAL_DB.notes.put(note);
      }
      await PERSONAL_DB.syncState.put({
        key,
        value: JSON.stringify({
          version: remote.version,
          localUpdatedAt: remote.deletedAt ? null : remote.data.note.updatedAt,
        }),
      });
    },
  );
}

async function applyConflict(
  userId: string,
  operation: PersonalSyncQueueItem,
  conflict: SyncResponse["conflicts"][number],
): Promise<void> {
  const latest = await PERSONAL_DB.syncQueue.get(operation.id);
  if (!latest) {
    return;
  }
  operation = latest;
  const local = operation.note;
  const remote = conflict.remote;
  if (remote && !isValidRemote(remote, userId)) {
    throw new Error("The server returned an invalid Personal note conflict.");
  }

  if (operation.type === "delete") {
    if (remote && !remote.deletedAt) {
      await applyRemoteNote(userId, remote);
    } else if (remote) {
      await applyRemoteNote(userId, remote);
    } else {
      await PERSONAL_DB.notes.delete(operation.noteId);
    }
    await PERSONAL_DB.syncQueue.delete(operation.id);
    return;
  }

  if (!local) {
    throw new Error("A queued Personal note update has no local note.");
  }

  if (conflict.reason === "note_not_found") {
    await PERSONAL_DB.syncQueue.update(operation.id, {
      baseVersion: 0,
      retryCount: 0,
      nextAttemptAt: null,
      lastError: null,
    });
    return;
  }

  const copyId = uuid();
  const now = new Date().toISOString();
  const titleSuffix = " (conflict copy)";
  const copy: PersonalNote = {
    ...local,
    id: copyId,
    title: `${local.title.slice(0, Math.max(1, 120 - titleSuffix.length))}${titleSuffix}`,
    createdAt: now,
    updatedAt: now,
  };

  if (remote) {
    const remoteData = await getPersonalNoteData(local);
    if (stableJson(remote.data) === stableJson(remoteData)) {
      await applyRemoteNote(userId, remote);
      await PERSONAL_DB.syncQueue.delete(operation.id);
      return;
    }
    await applyRemoteNote(userId, remote);
    if (remote.deletedAt) {
      await PERSONAL_DB.notes.delete(local.id);
    }
  } else {
    await PERSONAL_DB.notes.delete(local.id);
  }
  await PERSONAL_DB.notes.put(copy);
  await PERSONAL_DB.syncQueue.delete(operation.id);
  await queuePersonalNoteForSync(userId, copy, copy.id);
  await PERSONAL_DB.syncQueue.update(`${userId}:${copy.id}`, {
    nextAttemptAt: new Date(Date.now() + 250).toISOString(),
  });
}

async function confirmSynced(
  userId: string,
  operation: PersonalSyncQueueItem,
  remote: RemotePersonalNote,
): Promise<void> {
  if (!isValidRemote(remote, userId)) {
    throw new Error("The server returned an invalid synchronized note.");
  }
  const current = await PERSONAL_DB.syncQueue.get(operation.id);
  if (!current) {
    return;
  }

  const unchanged =
    current.type === operation.type &&
    stableJson(current.note) === stableJson(operation.note);
  if (unchanged) {
    await applyRemoteNote(userId, remote);
    await PERSONAL_DB.syncQueue.delete(operation.id);
    return;
  }

  await PERSONAL_DB.syncState.put({
    key: noteStateKey(userId, remote.id),
    value: JSON.stringify({
      version: remote.version,
      localUpdatedAt: null,
    }),
  });
  await PERSONAL_DB.syncQueue.update(operation.id, {
    baseVersion: remote.version,
    retryCount: 0,
    nextAttemptAt: new Date(Date.now() + 250).toISOString(),
    lastError: null,
  });
}

async function markFailure(
  operation: PersonalSyncQueueItem,
  error: unknown,
): Promise<void> {
  const current = await PERSONAL_DB.syncQueue.get(operation.id);
  if (!current) {
    return;
  }
  const retryCount = current.retryCount + 1;
  const delay = Math.min(MAX_RETRY_DELAY, 1000 * 2 ** Math.min(retryCount, 8));
  await PERSONAL_DB.syncQueue.put({
    ...current,
    retryCount,
    nextAttemptAt: new Date(Date.now() + delay).toISOString(),
    lastError: errorText(error),
  });
}

async function mergeRemoteNotes(
  userId: string,
  remoteNotes: RemotePersonalNote[],
): Promise<void> {
  for (const remote of remoteNotes) {
    if (!isValidRemote(remote, userId)) {
      throw new Error("The server returned invalid Personal notes.");
    }
    if (await PERSONAL_DB.syncQueue.get(`${userId}:${remote.id}`)) {
      continue;
    }
    await applyRemoteNote(userId, remote);
  }
}

async function syncQueue(userId: string, force: boolean): Promise<void> {
  const now = Date.now();
  const queued = (await PERSONAL_DB.syncQueue.where("userId").equals(userId).toArray())
    .filter((item) =>
      force ||
      !item.nextAttemptAt ||
      Date.parse(item.nextAttemptAt) <= now,
    )
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  for (let offset = 0; offset < queued.length; offset += BATCH_SIZE) {
    if (!isEnabledFor(userId)) {
      return;
    }
    const batch = queued.slice(offset, offset + BATCH_SIZE);
    const changes: PersonalSyncChange[] = await Promise.all(
      batch.map(async (item) => ({
        id: item.noteId,
        type: item.type,
        note: item.note ? await getPersonalNoteData(item.note) : null,
        base_version: item.baseVersion,
      })),
    );
    let result: SyncResponse;
    try {
      const response = await fetch("/api/personal/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ changes }),
      });
      result = await readJson<SyncResponse>(
        response,
        "Could not sync Personal notes",
      );
    } catch (error) {
      await Promise.all(batch.map((item) => markFailure(item, error)));
      return;
    }
    if (!isEnabledFor(userId)) {
      return;
    }
    if (
      !Array.isArray(result.synced) ||
      !Array.isArray(result.deleted) ||
      !Array.isArray(result.conflicts)
    ) {
      throw new Error("The server returned an invalid Personal sync response.");
    }

    for (const note of result.synced) {
      const operation = batch.find((item) => item.noteId === note.id);
      if (operation) {
        await confirmSynced(userId, operation, note);
      }
    }
    for (const id of result.deleted) {
      const operation = batch.find((item) => item.noteId === id);
      if (operation) {
        await PERSONAL_DB.syncQueue.delete(operation.id);
        await PERSONAL_DB.syncState.put({
          key: noteStateKey(userId, id),
          value: JSON.stringify({ version: 0, localUpdatedAt: null }),
        });
      }
    }
    for (const conflict of result.conflicts) {
      const operation = batch.find((item) => item.noteId === conflict.id);
      if (operation) {
        await applyConflict(userId, operation, conflict);
      }
    }

    const handledIds = new Set([
      ...result.synced.map((note) => note.id),
      ...result.deleted,
      ...result.conflicts.map((item) => item.id),
    ]);
    for (const operation of batch) {
      if (!handledIds.has(operation.noteId)) {
        await markFailure(
          operation,
          new Error("The server did not confirm this Personal note."),
        );
      }
    }
  }
}

async function synchronize(userId: string, force: boolean): Promise<boolean> {
  if (!isEnabledFor(userId) || syncing || pausedNoteSync.size > 0) {
    return false;
  }
  if (!navigator.onLine) {
    emitStatus({
      state: "offline",
      lastSyncedAt: await getLastSyncedAt(userId),
      pendingCount: await getPendingCount(userId),
    });
    return false;
  }

  syncing = true;
  let succeeded = false;
  emitStatus({
    state: "syncing",
    lastSyncedAt: await getLastSyncedAt(userId),
    pendingCount: await getPendingCount(userId),
  });
  try {
    if (!(await requestSession(userId))) {
      emitStatus({ state: "disabled", lastSyncedAt: null, pendingCount: 0 });
      return false;
    }
    await queueAllPersonalNotes(userId);

    const cursorKey = stateKey(userId, "cursor");
    const cursor = await PERSONAL_DB.syncState.get(cursorKey);
    const search = cursor
      ? `?since=${encodeURIComponent(cursor.value)}`
      : "";
    const pullResponse = await fetch(`/api/personal/sync${search}`, {
      cache: "no-store",
    });
    const pulled = await readJson<{
      notes: RemotePersonalNote[];
      serverTime: string;
    }>(pullResponse, "Could not download Personal notes");
    if (
      !Array.isArray(pulled.notes) ||
      !Number.isFinite(Date.parse(pulled.serverTime))
    ) {
      throw new Error("The server returned invalid Personal sync data.");
    }
    if (!isEnabledFor(userId) || pausedNoteSync.size > 0) {
      return false;
    }
    await mergeRemoteNotes(userId, pulled.notes);
    await PERSONAL_DB.syncState.put({ key: cursorKey, value: pulled.serverTime });
    await syncQueue(userId, force);

    if (!isEnabledFor(userId)) {
      return false;
    }
    await PERSONAL_DB.syncState.delete(retryStateKey(userId));
    const pendingCount = await getPendingCount(userId);
    const lastSyncedAt = new Date().toISOString();
    await PERSONAL_DB.syncState.put({
      key: stateKey(userId, "lastSyncedAt"),
      value: lastSyncedAt,
    });
    emitStatus({
      state: pendingCount ? "failed" : "synced",
      lastSyncedAt,
      pendingCount,
      ...(pendingCount ? { error: "Some changes will be retried automatically." } : {}),
    });
    succeeded = pendingCount === 0;
  } catch (error) {
    if (isEnabledFor(userId)) {
      const retryKey = retryStateKey(userId);
      const previous = await PERSONAL_DB.syncState.get(retryKey);
      let retryCount = 0;
      if (previous) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(previous.value);
        } catch {
          emitStatus({
            state: "failed",
            lastSyncedAt: await getLastSyncedAt(userId),
            pendingCount: await getPendingCount(userId),
            error: "Personal sync retry metadata is invalid.",
          });
          return false;
        }
        retryCount =
          typeof parsed === "object" &&
          parsed !== null &&
          "retryCount" in parsed &&
          typeof parsed.retryCount === "number"
            ? parsed.retryCount
            : Number.NaN;
      }
      if (!Number.isSafeInteger(retryCount) || retryCount < 0) {
        emitStatus({
          state: "failed",
          lastSyncedAt: await getLastSyncedAt(userId),
          pendingCount: await getPendingCount(userId),
          error: "Personal sync retry metadata is invalid.",
        });
        return false;
      }
      const nextAttemptAt = new Date(
        Date.now() +
          Math.min(MAX_RETRY_DELAY, 1000 * 2 ** Math.min(retryCount + 1, 8)),
      ).toISOString();
      await PERSONAL_DB.syncState.put({
        key: retryKey,
        value: JSON.stringify({ retryCount: retryCount + 1, nextAttemptAt }),
      });
      const queued = await PERSONAL_DB.syncQueue
        .where("userId")
        .equals(userId)
        .toArray();
      await Promise.all(
        queued
          .filter((item) =>
            !item.nextAttemptAt ||
            Date.parse(item.nextAttemptAt) <= Date.now(),
          )
          .map((item) => markFailure(item, error)),
      );
    }
    if (isEnabledFor(userId)) {
      const lastSyncedAt = await getLastSyncedAt(userId);
      emitStatus({
        state: "failed",
        lastSyncedAt,
        pendingCount: await getPendingCount(userId),
        error: errorText(error),
      });
    }
  } finally {
    syncing = false;
    scheduleRetry(userId);
  }
  return succeeded;
}

function scheduleRetry(userId: string): void {
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  if (!navigator.onLine) {
    return;
  }
  void Promise.all([
    PERSONAL_DB.syncQueue.where("userId").equals(userId).toArray(),
    PERSONAL_DB.syncState.get(retryStateKey(userId)),
  ])
    .then(([items, retryState]) => {
      if (!isEnabledFor(userId)) {
        return;
      }
      const queueAttempts = items
        .map((item) =>
          item.nextAttemptAt ? Date.parse(item.nextAttemptAt) : Date.now(),
        )
        .filter(Number.isFinite);
      const syncRetry = retryState
        ? (JSON.parse(retryState.value) as { nextAttemptAt?: unknown }).nextAttemptAt
        : undefined;
      if (
        syncRetry !== undefined &&
        (typeof syncRetry !== "string" || !Number.isFinite(Date.parse(syncRetry)))
      ) {
        throw new Error("Personal sync retry timestamp is invalid.");
      }
      if (typeof syncRetry === "string") {
        queueAttempts.push(Date.parse(syncRetry));
      }
      const next = queueAttempts.sort((left, right) => left - right)[0];
      if (next !== undefined) {
        retryTimer = setTimeout(
          () => void syncPersonalNow(userId),
          Math.max(0, next - Date.now()),
        );
      }
    })
    .catch((error: unknown) => {
      console.error("Could not schedule Personal note sync retry:", error);
    });
}

export async function getLastSyncedAt(userId: string): Promise<string | null> {
  return (
    (await PERSONAL_DB.syncState.get(stateKey(userId, "lastSyncedAt")))?.value ??
    null
  );
}

export async function getPendingCount(userId: string): Promise<number> {
  return PERSONAL_DB.syncQueue.where("userId").equals(userId).count();
}

export function getPersonalCloudSyncUser(): string | null {
  return localStorage.getItem(PERSONAL_SYNC_USER_KEY);
}

export function setPersonalCloudSyncEnabled(userId: string): void {
  localStorage.setItem(PERSONAL_SYNC_USER_KEY, userId);
  emitSyncNeeded();
}

export function disablePersonalCloudSync(): void {
  localStorage.removeItem(PERSONAL_SYNC_USER_KEY);
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  if (syncDebounceTimer) {
    clearTimeout(syncDebounceTimer);
    syncDebounceTimer = null;
  }
  pausedNoteSync.clear();
  emitStatus({ state: "disabled", lastSyncedAt: null, pendingCount: 0 });
}

export function setPersonalNoteSyncPaused(noteId: string, paused: boolean): void {
  if (paused) {
    pausedNoteSync.add(noteId);
    if (syncDebounceTimer) {
      clearTimeout(syncDebounceTimer);
      syncDebounceTimer = null;
    }
    return;
  }
  pausedNoteSync.delete(noteId);
}

export function isPersonalCloudSyncEnabledFor(userId: string): boolean {
  return isEnabledFor(userId);
}

export async function syncPersonalNow(
  userId: string,
  force = false,
): Promise<boolean> {
  if (!isEnabledFor(userId)) {
    return false;
  }
  if (force) {
    const queued = await PERSONAL_DB.syncQueue.where("userId").equals(userId).toArray();
    await Promise.all(
      queued.map((item) =>
        PERSONAL_DB.syncQueue.update(item.id, { nextAttemptAt: null }),
      ),
    );
    await PERSONAL_DB.syncState.delete(retryStateKey(userId));
  }

  if (navigator.locks) {
    let synced = false;
    await navigator.locks.request(
      SYNC_LOCK_NAME,
      { ifAvailable: true },
      async (lock) => {
        if (lock) {
          synced = await synchronize(userId, force);
        }
      },
    );
    return synced;
  }
  return synchronize(userId, force);
}

export function startPersonalSync(userId: string): () => void {
  const run = () => {
    if (syncDebounceTimer) {
      clearTimeout(syncDebounceTimer);
    }
    syncDebounceTimer = setTimeout(() => {
      syncDebounceTimer = null;
      if (isEnabledFor(userId)) {
        void syncPersonalNow(userId);
      }
    }, 1000);
  };
  window.addEventListener(PERSONAL_SYNC_EVENT, run);
  window.addEventListener("online", run);
  return () => {
    window.removeEventListener(PERSONAL_SYNC_EVENT, run);
    window.removeEventListener("online", run);
    if (syncDebounceTimer) {
      clearTimeout(syncDebounceTimer);
      syncDebounceTimer = null;
    }
  };
}
