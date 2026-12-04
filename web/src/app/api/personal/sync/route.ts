import { withAuth } from "@/lib/auth";
import { PersonalSyncRequestSchema } from "@/lib/validation";
import { supabase } from "@/lib/supabase";
import { databaseError, parseJson, privateJson } from "@/lib/work-api";

export const dynamic = "force-dynamic";

interface PersonalNoteRecord {
  id: string;
  user_id: string;
  data: unknown;
  version: number | string;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

function mapPersonalNote(record: PersonalNoteRecord) {
  const version = Number(record.version);
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new Error(`Invalid Personal note version for ${record.id}`);
  }
  return {
    id: record.id,
    userId: record.user_id,
    data: record.data,
    version,
    createdAt: record.created_at,
    updatedAt: record.updated_at,
    deletedAt: record.deleted_at,
  };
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

async function getOwnedNote(noteId: string, userId: string) {
  return supabase
    .from("personal_notes")
    .select("*")
    .eq("id", noteId)
    .eq("user_id", userId)
    .maybeSingle();
}

export const GET = withAuth(async (request, session) => {
  const { searchParams } = new URL(request.url);
  const since = searchParams.get("since");
  if (since !== null && !Number.isFinite(Date.parse(since))) {
    return privateJson({ error: "Invalid sync cursor" }, 400);
  }

  const serverTime = new Date().toISOString();
  const notes: PersonalNoteRecord[] = [];
  for (let offset = 0; ; offset += 1000) {
    let query = supabase
      .from("personal_notes")
      .select("*")
      .eq("user_id", session.user.id)
      .lte("updated_at", serverTime)
      .order("updated_at", { ascending: true })
      .order("id", { ascending: true })
      .range(offset, offset + 999);

    if (since) {
      query = query.gt(
        "updated_at",
        new Date(Math.max(0, Date.parse(since) - 2000)).toISOString(),
      );
    }

    const { data, error } = await query;
    if (error) {
      return databaseError(error, "Failed to fetch Personal sync notes");
    }
    notes.push(...(data as PersonalNoteRecord[]));
    if (data.length < 1000) {
      break;
    }
  }
  return privateJson({
    notes: notes.map((record) => mapPersonalNote(record)),
    serverTime,
  });
});

export const POST = withAuth(async (request, session) => {
  const parsed = await parseJson(request, PersonalSyncRequestSchema);
  if (!parsed.ok) {
    return parsed.response;
  }

  const synced: ReturnType<typeof mapPersonalNote>[] = [];
  const deleted: string[] = [];
  const conflicts: Array<{
    id: string;
    reason: string;
    remote: ReturnType<typeof mapPersonalNote> | null;
  }> = [];

  for (const change of parsed.value.changes) {
    const { data: current, error: readError } = await getOwnedNote(
      change.id,
      session.user.id,
    );
    if (readError) {
      return databaseError(readError, "Failed to read Personal sync note");
    }

    if (change.base_version === 0) {
      if (change.type === "delete") {
        if (current) {
          conflicts.push({
            id: change.id,
            reason: "id_already_exists",
            remote: mapPersonalNote(current as PersonalNoteRecord),
          });
        } else {
          deleted.push(change.id);
        }
        continue;
      }

      if (current) {
        if (
          current.deleted_at === null &&
          stableJson(current.data) === stableJson(change.note)
        ) {
          synced.push(mapPersonalNote(current as PersonalNoteRecord));
        } else {
          conflicts.push({
            id: change.id,
            reason: "id_already_exists",
            remote: mapPersonalNote(current as PersonalNoteRecord),
          });
        }
        continue;
      }

      const { data, error } = await supabase
        .from("personal_notes")
        .insert({
          id: change.id,
          user_id: session.user.id,
          data: change.note,
          version: 1,
        })
        .select("*")
        .maybeSingle();

      if (error?.code === "23505") {
        const { data: existing, error: existingError } = await getOwnedNote(
          change.id,
          session.user.id,
        );
        if (existingError) {
          return databaseError(existingError, "Failed to resolve Personal note create conflict");
        }
        if (
          existing &&
          existing.deleted_at === null &&
          stableJson(existing.data) === stableJson(change.note)
        ) {
          synced.push(mapPersonalNote(existing as PersonalNoteRecord));
        } else {
          conflicts.push({
            id: change.id,
            reason: existing ? "id_already_exists" : "id_owned_by_another_user",
            remote: existing ? mapPersonalNote(existing as PersonalNoteRecord) : null,
          });
        }
        continue;
      }
      if (error) {
        return databaseError(error, "Failed to create Personal sync note");
      }
      if (!data) {
        return privateJson({ error: "Could not create Personal sync note" }, 500);
      }
      synced.push(mapPersonalNote(data as PersonalNoteRecord));
      continue;
    }

    if (!current) {
      conflicts.push({ id: change.id, reason: "note_not_found", remote: null });
      continue;
    }

    const currentVersion = Number(current.version);
    if (!Number.isSafeInteger(currentVersion) || currentVersion < 1) {
      return privateJson({ error: "Stored Personal note version is invalid" }, 500);
    }
    if (change.type === "delete" && current.deleted_at !== null) {
      synced.push(mapPersonalNote(current as PersonalNoteRecord));
      continue;
    }
    if (current.deleted_at !== null || currentVersion !== change.base_version) {
      conflicts.push({
        id: change.id,
        reason: current.deleted_at !== null ? "remote_deleted" : "version_conflict",
        remote: mapPersonalNote(current as PersonalNoteRecord),
      });
      continue;
    }

    const now = new Date().toISOString();
    const { data, error } = await supabase
      .from("personal_notes")
      .update({
        ...(change.type === "upsert" ? { data: change.note } : {}),
        version: currentVersion + 1,
        updated_at: now,
        deleted_at: change.type === "delete" ? now : null,
      })
      .eq("id", change.id)
      .eq("user_id", session.user.id)
      .eq("version", currentVersion)
      .select("*")
      .maybeSingle();

    if (error) {
      return databaseError(error, "Failed to update Personal sync note");
    }
    if (!data) {
      const { data: latest, error: latestError } = await getOwnedNote(
        change.id,
        session.user.id,
      );
      if (latestError) {
        return databaseError(latestError, "Failed to resolve Personal sync conflict");
      }
      conflicts.push({
        id: change.id,
        reason: "version_conflict",
        remote: latest ? mapPersonalNote(latest as PersonalNoteRecord) : null,
      });
      continue;
    }
    synced.push(mapPersonalNote(data as PersonalNoteRecord));
  }

  return privateJson({ synced, deleted, conflicts });
});
