-- Harden private object ownership and make client retries idempotent.

alter table public.music_recommendations
  add column if not exists client_request_id uuid,
  add column if not exists notification_attempted_at timestamptz,
  add column if not exists notification_sent_at timestamptz,
  add column if not exists notification_attempts integer not null default 0
    check (notification_attempts >= 0);

alter table public.music_thinking_events
  add column if not exists notification_attempted_at timestamptz,
  add column if not exists notification_sent_at timestamptz,
  add column if not exists notification_attempts integer not null default 0
    check (notification_attempts >= 0);

create unique index if not exists music_recommendations_sender_request_idx
  on public.music_recommendations (sender_id, client_request_id)
  where client_request_id is not null;

-- A row cannot make an arbitrary Storage object readable. Both the declared
-- track path and the object being requested must remain in the uploader folder.
create or replace function public.music_can_access_storage_object(object_name text)
returns boolean
language sql stable security definer set search_path = public, storage as $$
  select exists (
    select 1 from public.music_tracks track
    where (track.storage_path = object_name or track.artwork_storage_path = object_name)
      and object_name like ('users/' || track.uploader_id::text || '/%')
      and public.music_can_access_track(track.uploader_id)
  )
$$;

drop policy if exists "music tracks are created by their uploader" on public.music_tracks;
create policy "music tracks are created by their uploader" on public.music_tracks for insert to authenticated
  with check (
    uploader_id = auth.uid()
    and public.music_can_upload_storage_object(storage_path)
    and (artwork_storage_path is null or public.music_can_upload_storage_object(artwork_storage_path))
    and public.music_can_access_track(uploader_id)
  );

create or replace function public.create_music_recommendation(
  p_track_id uuid,
  p_note text default null,
  p_client_request_id uuid default null
)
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

  if p_client_request_id is not null then
    select id into recommendation_id
    from public.music_recommendations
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

grant execute on function public.create_music_recommendation(uuid, text, uuid) to authenticated;
