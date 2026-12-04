"use client";

import { useCallback, useEffect, useState } from "react";
import { Cloud, Loader2, RotateCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  disablePersonalCloudSync,
  getLastSyncedAt,
  getPendingCount,
  getPersonalCloudSyncUser,
  setPersonalCloudSyncEnabled,
  startPersonalSync,
  syncPersonalNow,
  type PersonalSyncStatus,
} from "@/lib/personalSync";

interface SessionResult {
  user?: { id: string };
}

const DISABLED_STATUS: PersonalSyncStatus = {
  state: "disabled",
  lastSyncedAt: null,
  pendingCount: 0,
};

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : "Could not check your account.";
}

export function PersonalCloudSyncControl() {
  const [open, setOpen] = useState(false);
  const [signInPrompt, setSignInPrompt] = useState(false);
  const [userId, setUserId] = useState<string | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [checking, setChecking] = useState(true);
  const [online, setOnline] = useState(true);
  const [status, setStatus] = useState<PersonalSyncStatus>(DISABLED_STATUS);
  const [sessionError, setSessionError] = useState<string | null>(null);

  const loadSession = useCallback(async (): Promise<string | null | false> => {
    setChecking(true);
    try {
      const response = await fetch("/api/auth/session", { cache: "no-store" });
      if (response.status === 401) {
        disablePersonalCloudSync();
        setUserId(null);
        setEnabled(false);
        setStatus(DISABLED_STATUS);
        setSessionError(null);
        return null;
      }
      if (!response.ok) {
        throw new Error("Could not check your signed-in account.");
      }
      const session = (await response.json()) as SessionResult;
      if (!session.user?.id) {
        throw new Error("The session response did not include an account.");
      }
      setUserId(session.user.id);
      const optedIn = getPersonalCloudSyncUser() === session.user.id;
      setEnabled(optedIn);
      if (!optedIn) {
        setStatus(DISABLED_STATUS);
      } else {
        setStatus({
          state: navigator.onLine ? "syncing" : "offline",
          lastSyncedAt: await getLastSyncedAt(session.user.id),
          pendingCount: await getPendingCount(session.user.id),
        });
      }
      setSessionError(null);
      return session.user.id;
    } catch (error) {
      setSessionError(errorText(error));
      return false;
    } finally {
      setChecking(false);
    }
  }, []);

  useEffect(() => {
    void loadSession();
  }, [loadSession]);

  useEffect(() => {
    const updateOnline = () => setOnline(navigator.onLine);
    updateOnline();
    window.addEventListener("online", updateOnline);
    window.addEventListener("offline", updateOnline);
    return () => {
      window.removeEventListener("online", updateOnline);
      window.removeEventListener("offline", updateOnline);
    };
  }, []);

  useEffect(() => {
    const onStatus = (event: Event) => {
      const detail = (event as CustomEvent<PersonalSyncStatus>).detail;
      setStatus(detail);
      if (detail.state === "disabled") {
        setEnabled(false);
      }
    };
    const onStorage = () => {
      const optedIn = userId !== null && getPersonalCloudSyncUser() === userId;
      setEnabled(optedIn);
      if (!optedIn) {
        setStatus(DISABLED_STATUS);
      }
    };
    window.addEventListener("notes-md:personal-sync-status", onStatus);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener("notes-md:personal-sync-status", onStatus);
      window.removeEventListener("storage", onStorage);
    };
  }, [userId]);

  useEffect(() => {
    if (!enabled || !userId) {
      return;
    }
    const stop = startPersonalSync(userId);
    void syncPersonalNow(userId);
    return stop;
  }, [enabled, userId]);

  const toggleSync = async () => {
    if (enabled) {
      disablePersonalCloudSync();
      setEnabled(false);
      setStatus(DISABLED_STATUS);
      return;
    }

    setChecking(true);
    const authenticatedUserId = await loadSession();
    if (authenticatedUserId === null) {
      setSignInPrompt(true);
      return;
    }
    if (authenticatedUserId === false) {
      return;
    }
    setPersonalCloudSyncEnabled(authenticatedUserId);
    setEnabled(true);
    setStatus({
      state: "syncing",
      lastSyncedAt: await getLastSyncedAt(authenticatedUserId),
      pendingCount: await getPendingCount(authenticatedUserId),
    });
  };

  const statusLabel = !online && enabled
    ? "Offline"
    : {
        disabled: "Disabled",
        syncing: "Syncing",
        synced: "Synced",
        offline: "Offline",
        failed: "Sync failed",
      }[status.state];

  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => setOpen(true)}
        aria-label={`Personal cloud sync: ${enabled ? `enabled, ${statusLabel.toLowerCase()}` : "disabled"}`}
      >
        <Cloud className="h-4 w-4" />
        <span className="hidden sm:inline">
          Cloud sync: {enabled ? `On · ${statusLabel}` : "Off"}
        </span>
      </Button>

      <Dialog
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) {
            setSignInPrompt(false);
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Personal notes cloud sync</DialogTitle>
            <DialogDescription>
              Notes are always saved to this browser first. When cloud sync is off,
              your Personal notes remain local and are not uploaded or downloaded.
            </DialogDescription>
          </DialogHeader>

          {signInPrompt ? (
            <div className="space-y-3">
              <p className="text-sm text-muted-foreground">
                Sign in to your NOTES.md account to enable optional Personal note
                cloud sync. You can still create and manage notes without signing in.
              </p>
              <a
                className="inline-flex h-9 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90"
                href="/api/auth/google/login?next=%2Fpersonal"
              >
                Continue with Google
              </a>
            </div>
          ) : (
            <div className="space-y-4">
              <div className="flex items-center justify-between gap-4 rounded-md border border-border p-3">
                <div>
                  <p className="text-sm font-medium">
                    Cloud sync is {enabled ? "enabled" : "disabled"}
                  </p>
                  <p className="mt-1 text-xs text-muted-foreground" role="status">
                    {statusLabel}
                    {status.lastSyncedAt
                      ? ` · Last synced ${new Date(status.lastSyncedAt).toLocaleString()}`
                      : ""}
                  </p>
                </div>
                <Button
                  type="button"
                  variant={enabled ? "default" : "outline"}
                  size="sm"
                  aria-pressed={enabled}
                  disabled={checking}
                  onClick={() => void toggleSync()}
                >
                  {checking ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                  {enabled ? "Turn off" : "Turn on"}
                </Button>
              </div>
              {status.pendingCount > 0 && (
                <p className="text-xs text-muted-foreground">
                  {status.pendingCount} change(s) waiting to sync.
                </p>
              )}
              {status.error && (
                <p role="alert" className="text-sm text-destructive">
                  {status.error}
                </p>
              )}
              {sessionError && (
                <p role="alert" className="text-sm text-destructive">
                  {sessionError}
                </p>
              )}
              {enabled && (
                <p className="text-xs text-muted-foreground">
                  Disabling sync stops uploads and downloads. It does not delete
                  notes from this browser or from your account.
                </p>
              )}
            </div>
          )}

          <DialogFooter>
            {enabled && !signInPrompt && (
              <Button
                type="button"
                variant="outline"
                disabled={status.state === "syncing" || !online}
                onClick={() => userId && void syncPersonalNow(userId, true)}
              >
                <RotateCw className="h-4 w-4" /> Sync now
              </Button>
            )}
            <Button type="button" variant="ghost" onClick={() => setOpen(false)}>
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
