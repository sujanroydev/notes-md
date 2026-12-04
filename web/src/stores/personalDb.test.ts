import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import {
  createPersonalNote,
  emptyPersonalTrash,
  movePersonalNoteToTrash,
  permanentlyDeletePersonalNote,
  PERSONAL_DB,
  PERSONAL_SYNC_USER_KEY,
  queueAllPersonalNotes,
  updatePersonalNote,
} from "@/stores/personalDb";

const userId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
const values = new Map<string, string>();

beforeEach(async () => {
  values.clear();
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      localStorage: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
        removeItem: (key: string) => values.delete(key),
      },
      dispatchEvent: () => true,
    },
  });
  PERSONAL_DB.close();
  await PERSONAL_DB.delete();
  await PERSONAL_DB.open();
});

afterEach(() => {
  PERSONAL_DB.close();
  if (originalWindow) {
    Object.defineProperty(globalThis, "window", originalWindow);
  } else {
    Reflect.deleteProperty(globalThis, "window");
  }
});

test("Personal notes remain local and unqueued unless cloud sync is opted in", async () => {
  const note = await createPersonalNote("Local only");
  await updatePersonalNote(note.id, { content: "Still local" });

  assert.equal((await PERSONAL_DB.notes.get(note.id))?.content, "Still local");
  assert.equal(await PERSONAL_DB.syncQueue.count(), 0);
});

test("opted-in note updates coalesce while retaining their original base version", async () => {
  const note = await createPersonalNote("Queued");
  await PERSONAL_DB.syncState.put({
    key: `note:${userId}:${note.id}`,
    value: JSON.stringify({ version: 4, localUpdatedAt: note.updatedAt }),
  });
  values.set(PERSONAL_SYNC_USER_KEY, userId);
  const firstEdit = await updatePersonalNote(note.id, { content: "First edit" });
  const queueId = `${userId}:${note.id}`;
  const created = await PERSONAL_DB.syncQueue.get(queueId);
  const latestEdit = await updatePersonalNote(note.id, { title: "Latest title" });

  const queued = await PERSONAL_DB.syncQueue.get(queueId);
  assert.ok(latestEdit.updatedAt > firstEdit.updatedAt);
  assert.equal(queued?.type, "upsert");
  assert.equal(queued?.baseVersion, 4);
  assert.equal(queued?.note?.title, "Latest title");
  assert.equal(queued?.note?.content, "First edit");
  assert.equal(created?.createdAt, queued?.createdAt);
});

test("permanent deletion queues a tombstone without removing remote history", async () => {
  const note = await createPersonalNote("Delete me");
  await PERSONAL_DB.syncState.put({
    key: `note:${userId}:${note.id}`,
    value: JSON.stringify({ version: 3, localUpdatedAt: note.updatedAt }),
  });
  values.set(PERSONAL_SYNC_USER_KEY, userId);
  await movePersonalNoteToTrash(note.id);
  await permanentlyDeletePersonalNote(note.id);

  const queued = await PERSONAL_DB.syncQueue.get(`${userId}:${note.id}`);
  assert.equal(await PERSONAL_DB.notes.get(note.id), undefined);
  assert.equal(queued?.type, "delete");
  assert.equal(queued?.note, null);
  assert.equal(queued?.baseVersion, 3);
});

test("emptying trash keeps local deletion operations when cloud sync is enabled", async () => {
  values.set(PERSONAL_SYNC_USER_KEY, userId);
  const note = await createPersonalNote("Trashed");
  await movePersonalNoteToTrash(note.id);
  await emptyPersonalTrash();

  assert.equal(await PERSONAL_DB.notes.get(note.id), undefined);
  assert.equal(
    (await PERSONAL_DB.syncQueue.get(`${userId}:${note.id}`))?.type,
    "delete",
  );
});

test("re-enabling sync refreshes pending data changed while cloud sync was off", async () => {
  values.set(PERSONAL_SYNC_USER_KEY, userId);
  const note = await createPersonalNote("Before disabling");
  values.delete(PERSONAL_SYNC_USER_KEY);
  await updatePersonalNote(note.id, { content: "Changed while disabled" });

  await queueAllPersonalNotes(userId);

  const queued = await PERSONAL_DB.syncQueue.get(`${userId}:${note.id}`);
  assert.equal(queued?.note?.content, "Changed while disabled");
});

test("deleting a previously synced note while disabled retains a deferred tombstone", async () => {
  const note = await createPersonalNote("Synced before");
  await PERSONAL_DB.syncState.put({
    key: `note:${userId}:${note.id}`,
    value: JSON.stringify({ version: 2, localUpdatedAt: note.updatedAt }),
  });
  values.set(PERSONAL_SYNC_USER_KEY, userId);
  values.delete(PERSONAL_SYNC_USER_KEY);

  await permanentlyDeletePersonalNote(note.id);

  const queued = await PERSONAL_DB.syncQueue.get(`${userId}:${note.id}`);
  assert.equal(queued?.type, "delete");
  assert.equal(queued?.baseVersion, 2);
});
