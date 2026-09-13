-- Policy helpers must be executable by authenticated queries, but do not need
-- to be RPC endpoints. Move them to a non-exposed schema.

create schema if not exists music_private;
revoke all on schema music_private from public, anon;

alter function public.music_partner_id() set schema music_private;
alter function public.music_is_participant(uuid, uuid) set schema music_private;
alter function public.music_can_access_track(uuid) set schema music_private;
alter function public.music_can_access_storage_object(text) set schema music_private;
alter function public.music_can_upload_storage_object(text) set schema music_private;

create or replace function music_private.music_can_access_track(track_owner uuid)
returns boolean
language sql stable security definer set search_path = public, music_private as $$
  select track_owner = auth.uid() or track_owner = music_private.music_partner_id()
$$;

create or replace function music_private.music_can_access_storage_object(object_name text)
returns boolean
language sql stable security definer set search_path = public, storage, music_private as $$
  select exists (
    select 1 from public.music_tracks track
    where (track.storage_path = object_name or track.artwork_storage_path = object_name)
      and object_name like ('users/' || track.uploader_id::text || '/%')
      and music_private.music_can_access_track(track.uploader_id)
  )
$$;

create or replace function public.create_music_recommendation(
  p_track_id uuid,
  p_note text default null,
  p_client_request_id uuid default null
)
returns uuid
language plpgsql security definer set search_path = public, music_private as $$
declare
  sender uuid := auth.uid();
  recipient uuid;
  recommendation_id uuid;
begin
  if sender is null then raise exception 'Inicia sesión para recomendar música.' using errcode = '28000'; end if;
  recipient := music_private.music_partner_id();
  if recipient is null then raise exception 'Tu cuenta aún no está vinculada a tu pareja.' using errcode = '42501'; end if;
  if not exists (
    select 1 from public.music_tracks
    where id = p_track_id and music_private.music_can_access_track(uploader_id)
  ) then raise exception 'No tienes acceso a esta canción.' using errcode = '42501'; end if;
  if p_client_request_id is not null then
    select id into recommendation_id from public.music_recommendations
    where sender_id = sender and client_request_id = p_client_request_id;
    if recommendation_id is not null then return recommendation_id; end if;
  end if;
  insert into public.music_recommendations (sender_id, recipient_id, track_id, note, client_request_id)
  values (sender, recipient, p_track_id, nullif(trim(p_note), ''), p_client_request_id)
  on conflict (sender_id, client_request_id) where client_request_id is not null
  do update set client_request_id = excluded.client_request_id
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
language plpgsql security definer set search_path = public, music_private as $$
declare
  sender uuid := auth.uid();
  recipient uuid;
  event_id uuid;
begin
  if sender is null then raise exception 'Inicia sesión para compartir este momento.' using errcode = '28000'; end if;
  recipient := music_private.music_partner_id();
  if recipient is null then return null; end if;
  if p_track_id is not null and not exists (
    select 1 from public.music_tracks
    where id = p_track_id and music_private.music_can_access_track(uploader_id)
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

drop function if exists public.create_music_recommendation(uuid, text);

drop policy if exists "music profiles are visible to a pair" on public.music_profiles;
create policy "music profiles are visible to a pair" on public.music_profiles for select to authenticated
  using (id = auth.uid() or id = music_private.music_partner_id());
drop policy if exists "music tracks are visible to the paired users" on public.music_tracks;
create policy "music tracks are visible to the paired users" on public.music_tracks for select to authenticated
  using (music_private.music_can_access_track(uploader_id));
drop policy if exists "music tracks are created by their uploader" on public.music_tracks;
create policy "music tracks are created by their uploader" on public.music_tracks for insert to authenticated
  with check (
    uploader_id = auth.uid()
    and music_private.music_can_upload_storage_object(storage_path)
    and (artwork_storage_path is null or music_private.music_can_upload_storage_object(artwork_storage_path))
    and music_private.music_can_access_track(uploader_id)
  );
drop policy if exists "music recommendations are visible to participants" on public.music_recommendations;
create policy "music recommendations are visible to participants" on public.music_recommendations for select to authenticated
  using (music_private.music_is_participant(sender_id, recipient_id));
drop policy if exists "music thinking events are visible to participants" on public.music_thinking_events;
create policy "music thinking events are visible to participants" on public.music_thinking_events for select to authenticated
  using (music_private.music_is_participant(sender_id, recipient_id));
drop policy if exists "music shares can be read by paired users" on storage.objects;
create policy "music shares can be read by paired users" on storage.objects for select to authenticated
  using (bucket_id = 'music-shares' and music_private.music_can_access_storage_object(name));
drop policy if exists "music shares can be uploaded by the owner" on storage.objects;
create policy "music shares can be uploaded by the owner" on storage.objects for insert to authenticated
  with check (bucket_id = 'music-shares' and music_private.music_can_upload_storage_object(name));
drop policy if exists "music shares can be removed by the owner" on storage.objects;
create policy "music shares can be removed by the owner" on storage.objects for delete to authenticated
  using (bucket_id = 'music-shares' and music_private.music_can_upload_storage_object(name));

grant usage on schema music_private to authenticated;
grant execute on function music_private.music_partner_id() to authenticated;
grant execute on function music_private.music_is_participant(uuid, uuid) to authenticated;
grant execute on function music_private.music_can_access_track(uuid) to authenticated;
grant execute on function music_private.music_can_access_storage_object(text) to authenticated;
grant execute on function music_private.music_can_upload_storage_object(text) to authenticated;
revoke all on function music_private.music_partner_id() from public, anon;
revoke all on function music_private.music_is_participant(uuid, uuid) from public, anon;
revoke all on function music_private.music_can_access_track(uuid) from public, anon;
revoke all on function music_private.music_can_access_storage_object(text) from public, anon;
revoke all on function music_private.music_can_upload_storage_object(text) from public, anon;
