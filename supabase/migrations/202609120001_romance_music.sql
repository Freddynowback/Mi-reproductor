-- Nuestras Canciones: private, paired music sharing.
-- This migration intentionally creates a separate, RLS-protected namespace of
-- tables and does not alter the legacy tables used by the other applications.

create extension if not exists pgcrypto;

do $$ begin
  create type public.music_recommendation_status as enum ('sent', 'received', 'opened', 'added');
exception when duplicate_object then null;
end $$;

create table if not exists public.music_profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  display_name text not null default 'Mi amor' check (char_length(display_name) between 1 and 80),
  partner_id uuid unique,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint music_profiles_no_self_partner check (partner_id is null or partner_id <> id)
);

do $$ begin
  alter table public.music_profiles
    add constraint music_profiles_partner_fkey
    foreign key (partner_id) references public.music_profiles(id)
    on delete set null deferrable initially deferred;
exception when duplicate_object then null;
end $$;

create table if not exists public.music_devices (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.music_profiles(id) on delete cascade,
  fcm_token text not null unique check (char_length(fcm_token) > 20),
  platform text not null check (platform in ('android', 'ios')),
  app_identity text not null check (app_identity in ('freddy', 'pareja')),
  device_name text,
  invalidated_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.music_tracks (
  id uuid primary key default gen_random_uuid(),
  uploader_id uuid not null references public.music_profiles(id) on delete restrict,
  original_name text not null check (char_length(original_name) between 1 and 255),
  title text not null check (char_length(title) between 1 and 300),
  artist text not null check (char_length(artist) between 1 and 300),
  album text,
  duration_seconds numeric(10, 3),
  mime_type text not null check (mime_type like 'audio/%'),
  byte_size bigint not null check (byte_size > 0 and byte_size <= 52428800),
  checksum text not null check (checksum ~ '^[a-f0-9]{64}$'),
  storage_path text not null unique,
  artwork_storage_path text,
  created_at timestamptz not null default now(),
  unique (uploader_id, checksum)
);

create table if not exists public.music_recommendations (
  id uuid primary key default gen_random_uuid(),
  sender_id uuid not null references public.music_profiles(id) on delete restrict,
  recipient_id uuid not null references public.music_profiles(id) on delete restrict,
  track_id uuid not null references public.music_tracks(id) on delete restrict,
  note text check (note is null or char_length(note) <= 1000),
  status public.music_recommendation_status not null default 'sent',
  created_at timestamptz not null default now(),
  received_at timestamptz,
  opened_at timestamptz,
  added_at timestamptz,
  constraint music_recommendations_distinct_people check (sender_id <> recipient_id)
);

create table if not exists public.music_thinking_events (
  id uuid primary key default gen_random_uuid(),
  sender_id uuid not null references public.music_profiles(id) on delete restrict,
  recipient_id uuid not null references public.music_profiles(id) on delete restrict,
  track_id uuid references public.music_tracks(id) on delete set null,
  track_key text not null check (char_length(track_key) between 1 and 500),
  title text not null check (char_length(title) between 1 and 300),
  artist text not null check (char_length(artist) between 1 and 300),
  album text,
  created_at timestamptz not null default now(),
  constraint music_thinking_events_distinct_people check (sender_id <> recipient_id)
);

create index if not exists music_devices_user_active_idx
  on public.music_devices (user_id, updated_at desc) where invalidated_at is null;
create index if not exists music_tracks_checksum_idx on public.music_tracks (checksum);
create index if not exists music_recommendations_recipient_created_idx
  on public.music_recommendations (recipient_id, created_at desc);
create index if not exists music_recommendations_sender_created_idx
  on public.music_recommendations (sender_id, created_at desc);
create index if not exists music_thinking_events_recipient_created_idx
  on public.music_thinking_events (recipient_id, created_at desc);
create index if not exists music_thinking_events_sender_track_created_idx
  on public.music_thinking_events (sender_id, track_key, created_at desc);

create or replace function public.music_set_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

create or replace function public.music_create_profile_for_auth_user()
returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.music_profiles (id, display_name)
  values (
    new.id,
    coalesce(nullif(trim(new.raw_user_meta_data ->> 'display_name'), ''), 'Mi amor')
  ) on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created_music_profile on auth.users;
create trigger on_auth_user_created_music_profile
  after insert on auth.users
  for each row execute function public.music_create_profile_for_auth_user();

create or replace function public.music_partner_id()
returns uuid
language sql stable security definer set search_path = public as $$
  select partner_id from public.music_profiles where id = auth.uid()
$$;

create or replace function public.music_is_participant(first_user uuid, second_user uuid)
returns boolean
language sql stable security definer set search_path = public as $$
  select first_user = auth.uid() or second_user = auth.uid()
$$;

create or replace function public.music_can_access_track(track_owner uuid)
returns boolean
language sql stable security definer set search_path = public as $$
  select track_owner = auth.uid() or track_owner = public.music_partner_id()
$$;

create or replace function public.music_can_access_storage_object(object_name text)
returns boolean
language sql stable security definer set search_path = public, storage as $$
  select exists (
    select 1 from public.music_tracks track
    where (track.storage_path = object_name or track.artwork_storage_path = object_name)
      and public.music_can_access_track(track.uploader_id)
  )
$$;

create or replace function public.music_can_upload_storage_object(object_name text)
returns boolean
language sql stable security definer set search_path = public, storage as $$
  select (storage.foldername(object_name))[1] = 'users'
    and (storage.foldername(object_name))[2] = auth.uid()::text
$$;

create or replace function public.music_prevent_profile_partner_change()
returns trigger language plpgsql as $$
begin
  if auth.uid() is not null and new.partner_id is distinct from old.partner_id then
    raise exception 'Las parejas se administran fuera del cliente.' using errcode = '42501';
  end if;
  return new;
end;
$$;

create or replace function public.music_validate_recommendation_update()
returns trigger language plpgsql as $$
begin
  if new.sender_id <> old.sender_id
    or new.recipient_id <> old.recipient_id
    or new.track_id <> old.track_id
    or new.note is distinct from old.note
    or new.created_at <> old.created_at then
    raise exception 'Una recomendación no puede cambiar su contenido.' using errcode = '42501';
  end if;

  if old.status = new.status then return new; end if;
  if (old.status = 'sent' and new.status not in ('received', 'opened', 'added'))
    or (old.status = 'received' and new.status not in ('opened', 'added'))
    or (old.status = 'opened' and new.status <> 'added')
    or old.status = 'added' then
    raise exception 'Transición de estado inválida.' using errcode = '22023';
  end if;

  if new.status = 'received' then new.received_at = coalesce(old.received_at, now()); end if;
  if new.status = 'opened' then
    new.received_at = coalesce(old.received_at, now());
    new.opened_at = coalesce(old.opened_at, now());
  end if;
  if new.status = 'added' then
    new.received_at = coalesce(old.received_at, now());
    new.opened_at = coalesce(old.opened_at, now());
    new.added_at = coalesce(old.added_at, now());
  end if;
  return new;
end;
$$;

create or replace function public.create_music_recommendation(p_track_id uuid, p_note text default null)
returns uuid
language plpgsql security definer set search_path = public as $$
declare
  sender uuid := auth.uid();
  recipient uuid;
  recommendation_id uuid;
begin
  if sender is null then raise exception 'Inicia sesión para recomendar música.' using errcode = '28000'; end if;
  recipient := public.music_partner_id();
  if recipient is null then raise exception 'Tu cuenta aún no está vinculada a tu pareja.' using errcode = '42501'; end if;
  if not exists (
    select 1 from public.music_tracks
    where id = p_track_id and public.music_can_access_track(uploader_id)
  ) then raise exception 'No tienes acceso a esta canción.' using errcode = '42501'; end if;

  insert into public.music_recommendations (sender_id, recipient_id, track_id, note)
  values (sender, recipient, p_track_id, nullif(trim(p_note), ''))
  returning id into recommendation_id;
  return recommendation_id;
end;
$$;

create or replace function public.create_music_thinking_event(
  p_track_id uuid,
  p_track_key text,
  p_title text,
  p_artist text,
  p_album text default null
)
returns uuid
language plpgsql security definer set search_path = public as $$
declare
  sender uuid := auth.uid();
  recipient uuid;
  event_id uuid;
begin
  if sender is null then raise exception 'Inicia sesión para compartir este momento.' using errcode = '28000'; end if;
  recipient := public.music_partner_id();
  if recipient is null then return null; end if;
  if p_track_id is not null and not exists (
    select 1 from public.music_tracks
    where id = p_track_id and public.music_can_access_track(uploader_id)
  ) then raise exception 'No tienes acceso a esta canción.' using errcode = '42501'; end if;
  if exists (
    select 1 from public.music_thinking_events
    where sender_id = sender and track_key = p_track_key and created_at > now() - interval '90 seconds'
  ) then return null; end if;
  insert into public.music_thinking_events (sender_id, recipient_id, track_id, track_key, title, artist, album)
  values (sender, recipient, p_track_id, p_track_key, p_title, p_artist, nullif(trim(p_album), ''))
  returning id into event_id;
  return event_id;
end;
$$;

create or replace function public.register_music_device(
  p_fcm_token text,
  p_platform text,
  p_app_identity text,
  p_device_name text default null
)
returns uuid
language plpgsql security definer set search_path = public as $$
declare
  caller uuid := auth.uid();
  device_id uuid;
begin
  if caller is null then raise exception 'Inicia sesión antes de registrar el dispositivo.' using errcode = '28000'; end if;
  if p_platform not in ('android', 'ios') or p_app_identity not in ('freddy', 'pareja') then
    raise exception 'Dispositivo inválido.' using errcode = '22023';
  end if;
  if exists (select 1 from public.music_devices where fcm_token = p_fcm_token and user_id <> caller) then
    raise exception 'Este token ya pertenece a otra cuenta.' using errcode = '42501';
  end if;
  insert into public.music_devices (user_id, fcm_token, platform, app_identity, device_name, invalidated_at)
  values (caller, p_fcm_token, p_platform, p_app_identity, nullif(trim(p_device_name), ''), null)
  on conflict (fcm_token) do update set
    platform = excluded.platform,
    app_identity = excluded.app_identity,
    device_name = excluded.device_name,
    invalidated_at = null,
    updated_at = now()
  returning id into device_id;
  return device_id;
end;
$$;

drop trigger if exists music_profiles_updated_at on public.music_profiles;
create trigger music_profiles_updated_at before update on public.music_profiles
  for each row execute function public.music_set_updated_at();
drop trigger if exists music_devices_updated_at on public.music_devices;
create trigger music_devices_updated_at before update on public.music_devices
  for each row execute function public.music_set_updated_at();
drop trigger if exists music_profiles_restrict_partner_change on public.music_profiles;
create trigger music_profiles_restrict_partner_change before update on public.music_profiles
  for each row execute function public.music_prevent_profile_partner_change();
drop trigger if exists music_recommendations_validate_update on public.music_recommendations;
create trigger music_recommendations_validate_update before update on public.music_recommendations
  for each row execute function public.music_validate_recommendation_update();

alter table public.music_profiles enable row level security;
alter table public.music_devices enable row level security;
alter table public.music_tracks enable row level security;
alter table public.music_recommendations enable row level security;
alter table public.music_thinking_events enable row level security;

revoke all on public.music_profiles, public.music_devices, public.music_tracks,
  public.music_recommendations, public.music_thinking_events from anon;
grant select, update on public.music_profiles to authenticated;
grant select on public.music_devices to authenticated;
grant select, insert on public.music_tracks to authenticated;
grant select, update on public.music_recommendations to authenticated;
grant select on public.music_thinking_events to authenticated;
grant execute on function public.create_music_recommendation(uuid, text) to authenticated;
grant execute on function public.create_music_thinking_event(uuid, text, text, text, text) to authenticated;
grant execute on function public.register_music_device(text, text, text, text) to authenticated;

create policy "music profiles are visible to a pair" on public.music_profiles for select to authenticated
  using (id = auth.uid() or id = public.music_partner_id());
create policy "music profiles only update their own presentation" on public.music_profiles for update to authenticated
  using (id = auth.uid()) with check (id = auth.uid());
create policy "music devices are visible only to their owner" on public.music_devices for select to authenticated
  using (user_id = auth.uid());
create policy "music tracks are visible to the paired users" on public.music_tracks for select to authenticated
  using (public.music_can_access_track(uploader_id));
create policy "music tracks are created by their uploader" on public.music_tracks for insert to authenticated
  with check (uploader_id = auth.uid() and public.music_can_access_track(uploader_id));
create policy "music recommendations are visible to participants" on public.music_recommendations for select to authenticated
  using (public.music_is_participant(sender_id, recipient_id));
create policy "music recipients advance recommendation status" on public.music_recommendations for update to authenticated
  using (recipient_id = auth.uid()) with check (recipient_id = auth.uid());
create policy "music thinking events are visible to participants" on public.music_thinking_events for select to authenticated
  using (public.music_is_participant(sender_id, recipient_id));

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'music-shares', 'music-shares', false, 52428800,
  array['audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/ogg', 'audio/wav', 'audio/flac', 'image/jpeg', 'image/png']
)
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "music shares can be read by paired users" on storage.objects;
create policy "music shares can be read by paired users" on storage.objects for select to authenticated
  using (bucket_id = 'music-shares' and public.music_can_access_storage_object(name));
drop policy if exists "music shares can be uploaded by the owner" on storage.objects;
create policy "music shares can be uploaded by the owner" on storage.objects for insert to authenticated
  with check (bucket_id = 'music-shares' and public.music_can_upload_storage_object(name));
drop policy if exists "music shares can be removed by the owner" on storage.objects;
create policy "music shares can be removed by the owner" on storage.objects for delete to authenticated
  using (bucket_id = 'music-shares' and public.music_can_upload_storage_object(name));

do $$ begin
  alter publication supabase_realtime add table public.music_recommendations;
exception when duplicate_object then null;
end $$;

do $$ begin
  alter publication supabase_realtime add table public.music_thinking_events;
exception when duplicate_object then null;
end $$;
