-- Optional Personal note cloud sync. Writes are made by the service-role
-- backend, which validates the application session's user_id on every query.
create table public.personal_notes (
  id uuid primary key,
  user_id uuid not null references public.users(id) on delete cascade,
  data jsonb not null,
  version bigint not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);

create index personal_notes_user_updated_idx
  on public.personal_notes(user_id, updated_at);

alter table public.personal_notes enable row level security;

create policy personal_notes_own_row on public.personal_notes
  for all using (auth.uid() = user_id);

grant select, insert, update, delete
  on table public.personal_notes to service_role;
