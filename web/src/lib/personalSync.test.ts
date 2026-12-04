import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import {
  disablePersonalCloudSync,
  setPersonalNoteSyncPaused,
  syncPersonalNow,
  type PersonalSyncStatus,
} from "@/lib/personalSync";
import { createPersonalNote, PERSONAL_DB, PERSONAL_SYNC_USER_KEY } from "@/stores/personalDb";

const userId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const remoteId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const originalFetch = globalThis.fetch;
const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
const values = new Map<string, string>();
let statuses: PersonalSyncStatus[] = [];

beforeEach(async () => {
  values.clear();
  statuses = [];
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    },
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      localStorage: globalThis.localStorage,
      dispatchEvent: (event: Event) => {
        if (event.type === "notes-md:personal-sync-status") {
          statuses.push((event as CustomEvent<PersonalSyncStatus>).detail);
        }
        return true;
      },
    },
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { onLine: true },
  });
  PERSONAL_DB.close();
  await PERSONAL_DB.delete();
  await PERSONAL_DB.open();
});

afterEach(() => {
  disablePersonalCloudSync();
  PERSONAL_DB.close();
  globalThis.fetch = originalFetch;
  for (const [key, descriptor] of [
    ["navigator", originalNavigator],
    ["window", originalWindow],
    ["localStorage", originalLocalStorage],
  ] as const) {
    if (descriptor) {
      Object.defineProperty(globalThis, key, descriptor);
    } else {
      Reflect.deleteProperty(globalThis, key);
    }
  }
});

test("sync pulls remote notes and uploads only the opted-in local changes", async () => {
  const local = await createPersonalNote("Local note");
  const now = new Date().toISOString();
  const remote = {
    id: remoteId,
    userId,
    data: {
      note: {
        id: remoteId,
        title: "Remote note",
        content: "From another device",
        folderId: null,
        favorite: false,
        archived: false,
        trashed: false,
        tags: [],
        createdAt: now,
        updatedAt: now,
      },
      folder: null,
    },
    version: 1,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  };
  values.set(PERSONAL_SYNC_USER_KEY, userId);

  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url === "/api/auth/session") {
      return Response.json({ user: { id: userId } });
    }
    if (url.startsWith("/api/personal/sync") && !init?.method) {
      return Response.json({ notes: [remote], serverTime: now });
    }
    assert.equal(url, "/api/personal/sync");
    const body = JSON.parse(String(init?.body)) as {
      changes: Array<{ id: string; note: unknown; type: string }>;
    };
    assert.deepEqual(body.changes.map((change) => change.id), [local.id]);
    return Response.json({
      synced: [
        {
          ...remote,
          id: local.id,
          data: body.changes[0].note,
        },
      ],
      deleted: [],
      conflicts: [],
    });
  };

  await syncPersonalNow(userId);

  assert.equal((await PERSONAL_DB.notes.get(remoteId))?.content, "From another device");
  assert.equal((await PERSONAL_DB.notes.get(local.id))?.title, "Local note");
  assert.equal(await PERSONAL_DB.syncQueue.count(), 0);
  assert.equal(statuses.at(-1)?.state, "synced");
});

test("failed downloads schedule retries even when there are no pending edits", async () => {
  values.set(PERSONAL_SYNC_USER_KEY, userId);
  globalThis.fetch = async (input) => {
    if (String(input) === "/api/auth/session") {
      return Response.json({ user: { id: userId } });
    }
    return Response.json({ error: "Unavailable" }, { status: 503 });
  };

  await syncPersonalNow(userId);

  const retry = await PERSONAL_DB.syncState.get(`retry:${userId}`);
  assert.ok(retry);
  assert.equal(statuses.at(-1)?.state, "failed");
  assert.equal(statuses.at(-1)?.pendingCount, 0);
});

test("concurrent Personal edits preserve both copies instead of overwriting either", async () => {
  const created = await createPersonalNote("Local version");
  const local = {
    ...created,
    id: remoteId,
    content: "Local content",
  };
  await PERSONAL_DB.notes.delete(created.id);
  await PERSONAL_DB.notes.put(local);
  const now = new Date().toISOString();
  const remote = {
    id: remoteId,
    userId,
    data: {
      note: {
        ...local,
        title: "Cloud version",
        content: "Cloud content",
      },
      folder: null,
    },
    version: 1,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  };
  values.set(PERSONAL_SYNC_USER_KEY, userId);

  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url === "/api/auth/session") {
      return Response.json({ user: { id: userId } });
    }
    if (url.startsWith("/api/personal/sync") && !init?.method) {
      return Response.json({ notes: [remote], serverTime: now });
    }
    return Response.json({
      synced: [],
      deleted: [],
      conflicts: [{ id: remoteId, reason: "id_already_exists", remote }],
    });
  };

  await syncPersonalNow(userId);

  assert.equal((await PERSONAL_DB.notes.get(remoteId))?.content, "Cloud content");
  const localCopy = await PERSONAL_DB.notes
    .filter((note) => note.id !== remoteId)
    .first();
  assert.equal(localCopy?.content, "Local content");
  assert.match(localCopy?.title ?? "", /\(conflict copy\)$/);
  assert.equal(await PERSONAL_DB.syncQueue.where("userId").equals(userId).count(), 1);
});

test("Personal cloud requests stay paused during an active editing debounce", async () => {
  values.set(PERSONAL_SYNC_USER_KEY, userId);
  let requestCount = 0;
  globalThis.fetch = async () => {
    requestCount += 1;
    return Response.json({ user: { id: userId } });
  };
  setPersonalNoteSyncPaused(remoteId, true);

  const synced = await syncPersonalNow(userId, true);

  assert.equal(synced, false);
  assert.equal(requestCount, 0);
  setPersonalNoteSyncPaused(remoteId, false);
});
