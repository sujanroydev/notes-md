"use client";

import { useCallback, useEffect, useRef, useState } from "react";

export type NotePersistenceStatus =
  | "saved"
  | "unsaved"
  | "saving"
  | "saved-locally"
  | "syncing"
  | "synced"
  | "sync-failed"
  | "save-failed";

const IDLE_DELAY_MS = 1000;
const pendingFlushers = new Set<() => Promise<boolean>>();

export async function flushPendingNoteSaves(): Promise<boolean> {
  const results = await Promise.all(
    [...pendingFlushers].map((flush) => flush()),
  );
  return results.every(Boolean);
}

export function useDebouncedNotePersistence({
  save,
  sync,
  setSyncPaused,
}: {
  save: () => Promise<boolean>;
  sync: () => Promise<void | boolean>;
  setSyncPaused: (paused: boolean) => void;
}) {
  const [status, setStatus] = useState<NotePersistenceStatus>("saved");
  const saveRef = useRef(save);
  const syncRef = useRef(sync);
  const pauseRef = useRef(setSyncPaused);
  const revisionRef = useRef(0);
  const dirtyRef = useRef(false);
  const pendingSyncRef = useRef(false);
  const savingRef = useRef<Promise<boolean> | null>(null);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const syncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const flushRef = useRef<() => Promise<boolean>>(async () => true);

  saveRef.current = save;
  syncRef.current = sync;
  pauseRef.current = setSyncPaused;

  const updateStatus = useCallback((next: NotePersistenceStatus) => {
    if (mountedRef.current) {
      setStatus(next);
    }
  }, []);

  const clearTimers = useCallback(() => {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    if (syncTimerRef.current) {
      clearTimeout(syncTimerRef.current);
      syncTimerRef.current = null;
    }
  }, []);

  const scheduleCloudSync = useCallback(
    (revision: number) => {
      if (syncTimerRef.current) {
        clearTimeout(syncTimerRef.current);
      }
      syncTimerRef.current = setTimeout(async () => {
        syncTimerRef.current = null;
        if (revision !== revisionRef.current || dirtyRef.current) {
          return;
        }
        pendingSyncRef.current = false;
        pauseRef.current(false);
        updateStatus("syncing");
        try {
          const synced = await syncRef.current();
          if (revision === revisionRef.current) {
            updateStatus(synced === false ? "saved-locally" : "synced");
          }
        } catch {
          if (revision === revisionRef.current) {
            updateStatus("sync-failed");
          }
        }
      }, IDLE_DELAY_MS);
    },
    [updateStatus],
  );

  const saveRevision = useCallback(
    async (revision: number): Promise<boolean> => {
      if (revision !== revisionRef.current || !dirtyRef.current) {
        return true;
      }
      const inFlight = savingRef.current;
      if (inFlight) {
        if (!(await inFlight)) {
          return false;
        }
        if (revision !== revisionRef.current || !dirtyRef.current) {
          return true;
        }
      }
      updateStatus("saving");
      const currentSave = saveRef.current();
      savingRef.current = currentSave;
      const succeeded = await currentSave;
      if (savingRef.current === currentSave) {
        savingRef.current = null;
      }
      if (!succeeded) {
        updateStatus("save-failed");
        return false;
      }
      if (revision !== revisionRef.current || dirtyRef.current) {
        return true;
      }
      dirtyRef.current = false;
      pendingSyncRef.current = true;
      updateStatus("saved-locally");
      scheduleCloudSync(revision);
      return true;
    },
    [scheduleCloudSync, updateStatus],
  );

  const flush = useCallback(async (): Promise<boolean> => {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    let revision = revisionRef.current;
    while (dirtyRef.current) {
      const inFlight = savingRef.current;
      if (inFlight) {
        if (!(await inFlight)) {
          return false;
        }
        if (!dirtyRef.current) {
          break;
        }
        revision = revisionRef.current;
      }
      if (!(await saveRevision(revision))) {
        return false;
      }
      if (dirtyRef.current && revision === revisionRef.current) {
        return false;
      }
      revision = revisionRef.current;
    }
    if (!dirtyRef.current && pendingSyncRef.current) {
      scheduleCloudSync(revisionRef.current);
    }
    return true;
  }, [saveRevision, scheduleCloudSync]);

  flushRef.current = flush;

  const schedule = useCallback(() => {
    revisionRef.current += 1;
    dirtyRef.current = true;
    pauseRef.current(true);
    updateStatus("unsaved");
    if (syncTimerRef.current) {
      clearTimeout(syncTimerRef.current);
      syncTimerRef.current = null;
    }
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
    }
    const revision = revisionRef.current;
    saveTimerRef.current = setTimeout(() => {
      saveTimerRef.current = null;
      void saveRevision(revision);
    }, IDLE_DELAY_MS);
  }, [saveRevision, updateStatus]);

  useEffect(() => {
    mountedRef.current = true;
    const flushPending = () => flushRef.current();
    pendingFlushers.add(flushPending);
    return () => {
      mountedRef.current = false;
      pendingFlushers.delete(flushPending);
      clearTimers();
      void flushRef.current()
        .then((saved) => {
          if (!saved) {
            pauseRef.current(false);
          }
        })
        .catch((error: unknown) => {
          console.error("Could not flush a pending note save:", error);
          pauseRef.current(false);
        });
    };
  }, [clearTimers]);

  return { schedule, flush, status };
}
