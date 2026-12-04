import Dexie, { type Table } from "dexie";
import { v4 as uuid } from "uuid";

export interface PersonalNote {
  id: string;
  title: string;
  content: string;
  folderId: string | null;
  favorite: boolean;
  archived: boolean;
  trashed: boolean;
  tags: { id: string; label: string }[];
  createdAt: string;
  updatedAt: string;
}

export interface PersonalFolder {
  id: string;
  label: string;
  icon: string;
}

export interface PersonalTag {
  id: string;
  label: string;
}

export interface PersonalSyncQueueItem {
  id: string;
  userId: string;
  noteId: string;
  type: "upsert" | "delete";
  note: PersonalNote | null;
  baseVersion: number;
  createdAt: string;
  retryCount: number;
  nextAttemptAt: string | null;
  lastError: string | null;
}

interface PersonalSyncState {
  key: string;
  value: string;
}

/**
 * Dexie IndexedDB schema for local-first Personal note storage.
 */
export class PersonalDb extends Dexie {
  notes!: Table<PersonalNote>;
  folders!: Table<PersonalFolder>;
  tags!: Table<PersonalTag>;
  syncQueue!: Table<PersonalSyncQueueItem>;
  syncState!: Table<PersonalSyncState>;

  constructor() {
    super("notes-md-personal");
    this.version(1).stores({
      "notes": "&id, title, favorite, archived, trashed, updatedAt",
      "folders": "&id, label",
      "tags": "&id, label",
    });
    this.version(2).stores({
      "notes": "&id, title, folderId, updatedAt",
      "folders": "&id, label",
      "tags": "&id, label",
    });
    this.version(3).stores({
      "notes": "&id, title, folderId, updatedAt",
      "folders": "&id, label",
      "tags": "&id, label",
      "syncQueue": "&id, userId, noteId, createdAt, nextAttemptAt",
      "syncState": "&key",
    });
  }
}

export const PERSONAL_DB = new PersonalDb();

type NoteFields = Pick<
  PersonalNote,
  "title" | "content" | "folderId" | "favorite" | "archived" | "trashed" | "tags"
>;
export type PersonalNoteUpdate = Partial<NoteFields>;

export const PERSONAL_SYNC_USER_KEY = "notes-md.personal-sync-user";
export const PERSONAL_SYNC_EVENT = "notes-md:personal-sync-needed";

function optedInUserId(): string | null {
  return typeof window === "undefined"
    ? null
    : window.localStorage.getItem(PERSONAL_SYNC_USER_KEY);
}

function syncStateKey(userId: string, noteId: string): string {
  return `note:${userId}:${noteId}`;
}

function storedVersion(value: string | undefined): number {
  if (!value) {
    return 0;
  }
  const parsed: unknown = JSON.parse(value);
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("version" in parsed) ||
    typeof parsed.version !== "number" ||
    !Number.isSafeInteger(parsed.version) ||
    parsed.version < 0
  ) {
    throw new Error("Personal sync metadata is invalid.");
  }
  return parsed.version;
}

async function queueNoteChange(
  userId: string,
  note: PersonalNote | null,
  noteId: string,
): Promise<void> {
  const id = `${userId}:${noteId}`;
  const existing = await PERSONAL_DB.syncQueue.get(id);
  const metadata = await PERSONAL_DB.syncState.get(syncStateKey(userId, noteId));
  const version = storedVersion(metadata?.value);
  const now = new Date().toISOString();
  await PERSONAL_DB.syncQueue.put({
    id,
    userId,
    noteId,
    type: note ? "upsert" : "delete",
    note,
    baseVersion: existing?.baseVersion ?? version,
    createdAt: existing?.createdAt ?? now,
    retryCount: 0,
    nextAttemptAt: null,
    lastError: null,
  });
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(PERSONAL_SYNC_EVENT));
  }
}

async function queueCurrentNoteChange(note: PersonalNote): Promise<void> {
  const userId = optedInUserId();
  if (userId) {
    await queueNoteChange(userId, note, note.id);
  }
}

async function queueKnownCloudDeletion(noteId: string): Promise<void> {
  const states = await PERSONAL_DB.syncState.toArray();
  for (const state of states) {
    const [kind, userId, storedNoteId] = state.key.split(":");
    if (
      kind === "note" &&
      userId &&
      storedNoteId === noteId &&
      storedVersion(state.value) > 0
    ) {
      await queueNoteChange(userId, null, noteId);
    }
  }
}

export async function queuePersonalNoteForSync(
  userId: string,
  note: PersonalNote | null,
  noteId: string,
): Promise<void> {
  await PERSONAL_DB.transaction(
    "rw",
    PERSONAL_DB.syncQueue,
    PERSONAL_DB.syncState,
    async () => queueNoteChange(userId, note, noteId),
  );
}

export async function queueAllPersonalNotes(userId: string): Promise<void> {
  await PERSONAL_DB.transaction(
    "rw",
    PERSONAL_DB.notes,
    PERSONAL_DB.syncQueue,
    PERSONAL_DB.syncState,
    async () => {
      const notes = await PERSONAL_DB.notes.toArray();
      const localById = new Map(notes.map((note) => [note.id, note]));
      const pending = await PERSONAL_DB.syncQueue.where("userId").equals(userId).toArray();
      for (const queued of pending) {
        const note = localById.get(queued.noteId);
        if (!note && queued.type !== "delete") {
          await queueNoteChange(userId, null, queued.noteId);
        } else if (
          note &&
          (queued.type !== "upsert" ||
            queued.note?.updatedAt !== note.updatedAt ||
            queued.note?.title !== note.title ||
            queued.note?.content !== note.content ||
            queued.note?.folderId !== note.folderId ||
            queued.note?.favorite !== note.favorite ||
            queued.note?.archived !== note.archived ||
            queued.note?.trashed !== note.trashed ||
            JSON.stringify(queued.note?.tags) !== JSON.stringify(note.tags))
        ) {
          await queueNoteChange(userId, note, note.id);
        }
      }

      for (const note of notes) {
        const queueId = `${userId}:${note.id}`;
        if (await PERSONAL_DB.syncQueue.get(queueId)) {
          continue;
        }
        const state = await PERSONAL_DB.syncState.get(syncStateKey(userId, note.id));
        if (state) {
          const parsed: unknown = JSON.parse(state.value);
          if (
            typeof parsed !== "object" ||
            parsed === null ||
            !("localUpdatedAt" in parsed) ||
            (parsed.localUpdatedAt !== null &&
              typeof parsed.localUpdatedAt !== "string")
          ) {
            throw new Error("Personal sync metadata is invalid.");
          }
          if (parsed.localUpdatedAt === note.updatedAt) {
            continue;
          }
        }
        await queueNoteChange(userId, note, note.id);
      }
    },
  );
}

function normalizedLabel(label: string): string {
  return label.trim().toLocaleLowerCase();
}

function requireLabel(label: string, kind: string): string {
  const normalized = label.trim();
  if (!normalized) {
    throw new Error(`${kind} name cannot be empty.`);
  }
  if (normalized.length > 120) {
    throw new Error(`${kind} name cannot exceed 120 characters.`);
  }
  return normalized;
}

function nextUpdatedAt(previous: string): string {
  const previousTime = Date.parse(previous);
  return new Date(Math.max(Date.now(), Number.isFinite(previousTime) ? previousTime + 1 : 0))
    .toISOString();
}

export async function createPersonalNote(title: string): Promise<PersonalNote> {
  const now = new Date().toISOString();
  const note: PersonalNote = {
    id: uuid(),
    title: requireLabel(title, "Note"),
    content: "",
    folderId: null,
    favorite: false,
    archived: false,
    trashed: false,
    tags: [],
    createdAt: now,
    updatedAt: now,
  };
  await PERSONAL_DB.transaction(
    "rw",
    PERSONAL_DB.notes,
    PERSONAL_DB.syncQueue,
    PERSONAL_DB.syncState,
    async () => {
      await PERSONAL_DB.notes.add(note);
      await queueCurrentNoteChange(note);
    },
  );
  return note;
}

export async function updatePersonalNote(
  id: string,
  changes: PersonalNoteUpdate,
): Promise<PersonalNote> {
  return PERSONAL_DB.transaction(
    "rw",
    PERSONAL_DB.notes,
    PERSONAL_DB.folders,
    PERSONAL_DB.tags,
    PERSONAL_DB.syncQueue,
    PERSONAL_DB.syncState,
    async () => {
      const current = await PERSONAL_DB.notes.get(id);
      if (!current) {
        throw new Error("This note no longer exists.");
      }

      const title =
        changes.title === undefined
          ? current.title
          : requireLabel(changes.title, "Note");
      const folderId =
        changes.folderId === undefined ? current.folderId : changes.folderId;
      if (folderId && !(await PERSONAL_DB.folders.get(folderId))) {
        throw new Error("The selected folder no longer exists.");
      }
      const requestedTags = changes.tags ?? current.tags ?? [];
      const currentTagIds = new Set((current.tags ?? []).map((tag) => tag.id));
      const tags = (
        await Promise.all(
          requestedTags.map(async (tag) => {
            const storedTag = await PERSONAL_DB.tags.get(tag.id);
            if (storedTag) {
              return { id: storedTag.id, label: storedTag.label };
            }
            return currentTagIds.has(tag.id) ? tag : undefined;
          }),
        )
      ).filter((tag): tag is { id: string; label: string } => tag !== undefined);

      const updated: PersonalNote = {
        ...current,
        ...changes,
        title,
        folderId,
        tags,
        updatedAt: nextUpdatedAt(current.updatedAt),
      };
      await PERSONAL_DB.notes.put(updated);
      await queueCurrentNoteChange(updated);
      return updated;
    },
  );
}

export async function movePersonalNoteToTrash(id: string): Promise<void> {
  await updatePersonalNote(id, { trashed: true });
}

export async function restorePersonalNote(id: string): Promise<void> {
  await updatePersonalNote(id, { trashed: false });
}

export async function permanentlyDeletePersonalNote(id: string): Promise<void> {
  await PERSONAL_DB.transaction(
    "rw",
    PERSONAL_DB.notes,
    PERSONAL_DB.syncQueue,
    PERSONAL_DB.syncState,
    async () => {
      const current = await PERSONAL_DB.notes.get(id);
      if (!current) {
        return;
      }
      const userId = optedInUserId();
      if (userId) {
        await queueNoteChange(userId, null, id);
      } else {
        await queueKnownCloudDeletion(id);
      }
      await PERSONAL_DB.notes.delete(id);
    },
  );
}

export async function emptyPersonalTrash(): Promise<void> {
  await PERSONAL_DB.transaction(
    "rw",
    PERSONAL_DB.notes,
    PERSONAL_DB.syncQueue,
    PERSONAL_DB.syncState,
    async () => {
      const trashed = await PERSONAL_DB.notes.filter((note) => note.trashed).toArray();
      const userId = optedInUserId();
      if (userId) {
        for (const note of trashed) {
          await queueNoteChange(userId, null, note.id);
        }
      } else {
        for (const note of trashed) {
          await queueKnownCloudDeletion(note.id);
        }
      }
      await PERSONAL_DB.notes.bulkDelete(trashed.map((note) => note.id));
    },
  );
}

export async function createPersonalFolder(
  label: string,
  icon = "📁",
): Promise<PersonalFolder> {
  const folderLabel = requireLabel(label, "Folder");
  return PERSONAL_DB.transaction("rw", PERSONAL_DB.folders, async () => {
    const folders = await PERSONAL_DB.folders.toArray();
    if (
      folders.some(
        (folder) => normalizedLabel(folder.label) === normalizedLabel(folderLabel),
      )
    ) {
      throw new Error("A folder with this name already exists.");
    }

    const folder = { id: uuid(), label: folderLabel, icon };
    await PERSONAL_DB.folders.add(folder);
    return folder;
  });
}

export async function renamePersonalFolder(
  id: string,
  label: string,
): Promise<PersonalFolder> {
  const folderLabel = requireLabel(label, "Folder");
  return PERSONAL_DB.transaction(
    "rw",
    PERSONAL_DB.folders,
    PERSONAL_DB.notes,
    PERSONAL_DB.syncQueue,
    PERSONAL_DB.syncState,
    async () => {
      const [current, folders] = await Promise.all([
        PERSONAL_DB.folders.get(id),
        PERSONAL_DB.folders.toArray(),
      ]);
      if (!current) {
        throw new Error("This folder no longer exists.");
      }
      if (
        folders.some(
          (folder) =>
            folder.id !== id &&
            normalizedLabel(folder.label) === normalizedLabel(folderLabel),
        )
      ) {
        throw new Error("A folder with this name already exists.");
      }
      const updated = { ...current, label: folderLabel };
      await PERSONAL_DB.folders.put(updated);
      const notes = await PERSONAL_DB.notes.where("folderId").equals(id).toArray();
      for (const note of notes) {
        const changed = { ...note, updatedAt: nextUpdatedAt(note.updatedAt) };
        await PERSONAL_DB.notes.put(changed);
        await queueCurrentNoteChange(changed);
      }
      return updated;
    },
  );
}

export async function deletePersonalFolder(id: string): Promise<void> {
  await PERSONAL_DB.transaction(
    "rw",
    PERSONAL_DB.folders,
    PERSONAL_DB.notes,
    PERSONAL_DB.syncQueue,
    PERSONAL_DB.syncState,
    async () => {
      const notes = await PERSONAL_DB.notes.where("folderId").equals(id).toArray();
      await PERSONAL_DB.folders.delete(id);
      for (const note of notes) {
        const changed = {
          ...note,
          folderId: null,
          updatedAt: nextUpdatedAt(note.updatedAt),
        };
        await PERSONAL_DB.notes.put(changed);
        await queueCurrentNoteChange(changed);
      }
    },
  );
}

export async function createPersonalTag(label: string): Promise<PersonalTag> {
  const tagLabel = requireLabel(label, "Tag");
  return PERSONAL_DB.transaction("rw", PERSONAL_DB.tags, async () => {
    const tags = await PERSONAL_DB.tags.toArray();
    if (
      tags.some((tag) => normalizedLabel(tag.label) === normalizedLabel(tagLabel))
    ) {
      throw new Error("A tag with this name already exists.");
    }
    const tag = { id: uuid(), label: tagLabel };
    await PERSONAL_DB.tags.add(tag);
    return tag;
  });
}

export async function renamePersonalTag(
  id: string,
  label: string,
): Promise<PersonalTag> {
  const tagLabel = requireLabel(label, "Tag");
  return PERSONAL_DB.transaction(
    "rw",
    PERSONAL_DB.tags,
    PERSONAL_DB.notes,
    PERSONAL_DB.syncQueue,
    PERSONAL_DB.syncState,
    async () => {
      const [current, tags] = await Promise.all([
        PERSONAL_DB.tags.get(id),
        PERSONAL_DB.tags.toArray(),
      ]);
      if (!current) {
        throw new Error("This tag no longer exists.");
      }
      if (
        tags.some(
          (tag) =>
            tag.id !== id &&
            normalizedLabel(tag.label) === normalizedLabel(tagLabel),
        )
      ) {
        throw new Error("A tag with this name already exists.");
      }

      const updated = { ...current, label: tagLabel };
      await PERSONAL_DB.tags.put(updated);
      await PERSONAL_DB.notes.toCollection().modify((note) => {
        const noteTags = note.tags ?? [];
        if (!noteTags.some((tag) => tag.id === id)) {
          return;
        }
        note.tags = noteTags.map((tag) =>
          tag.id === id ? { ...tag, label: tagLabel } : tag,
        );
        note.updatedAt = nextUpdatedAt(note.updatedAt);
      });
      const changed = await PERSONAL_DB.notes.toArray();
      for (const note of changed) {
        if ((note.tags ?? []).some((tag) => tag.id === id)) {
          await queueCurrentNoteChange(note);
        }
      }
      return updated;
    },
  );
}

export async function deletePersonalTag(id: string): Promise<void> {
  await PERSONAL_DB.transaction(
    "rw",
    PERSONAL_DB.tags,
    PERSONAL_DB.notes,
    PERSONAL_DB.syncQueue,
    PERSONAL_DB.syncState,
    async () => {
      const affected = await PERSONAL_DB.notes
        .toCollection()
        .filter((note) => (note.tags ?? []).some((tag) => tag.id === id))
        .toArray();
      await PERSONAL_DB.tags.delete(id);
      for (const note of affected) {
        const changed = {
          ...note,
          tags: (note.tags ?? []).filter((tag) => tag.id !== id),
          updatedAt: nextUpdatedAt(note.updatedAt),
        };
        await PERSONAL_DB.notes.put(changed);
        await queueCurrentNoteChange(changed);
      }
    },
  );
}
