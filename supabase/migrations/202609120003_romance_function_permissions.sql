-- PostgreSQL grants EXECUTE to PUBLIC by default. Keep SECURITY DEFINER
-- functions out of the anonymous RPC surface and give trigger-only functions
-- no direct RPC permission at all.

create or replace function public.music_set_updated_at()
returns trigger language plpgsql set search_path = public as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

create or replace function public.music_prevent_profile_partner_change()
returns trigger language plpgsql set search_path = public as $$
begin
  if auth.uid() is not null and new.partner_id is distinct from old.partner_id then
    raise exception 'Las parejas se administran fuera del cliente.' using errcode = '42501';
  end if;
  return new;
end;
$$;

create or replace function public.music_validate_recommendation_update()
returns trigger language plpgsql set search_path = public as $$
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

revoke all on function public.create_music_recommendation(uuid, text) from public, anon, authenticated;
revoke all on function public.create_music_recommendation(uuid, text, uuid) from public, anon;
revoke all on function public.create_music_thinking_event(uuid, text, text, text, text) from public, anon;
revoke all on function public.register_music_device(text, text, text, text) from public, anon;
revoke all on function public.music_partner_id() from public, anon;
revoke all on function public.music_is_participant(uuid, uuid) from public, anon;
revoke all on function public.music_can_access_track(uuid) from public, anon;
revoke all on function public.music_can_access_storage_object(text) from public, anon;
revoke all on function public.music_can_upload_storage_object(text) from public, anon;
revoke all on function public.music_create_profile_for_auth_user() from public, anon, authenticated;
revoke all on function public.music_set_updated_at() from public, anon, authenticated;
revoke all on function public.music_prevent_profile_partner_change() from public, anon, authenticated;
revoke all on function public.music_validate_recommendation_update() from public, anon, authenticated;

grant execute on function public.create_music_recommendation(uuid, text, uuid) to authenticated;
grant execute on function public.create_music_thinking_event(uuid, text, text, text, text) to authenticated;
grant execute on function public.register_music_device(text, text, text, text) to authenticated;
-- These are evaluated by RLS and Storage policies for authenticated requests.
grant execute on function public.music_partner_id() to authenticated;
grant execute on function public.music_is_participant(uuid, uuid) to authenticated;
grant execute on function public.music_can_access_track(uuid) to authenticated;
grant execute on function public.music_can_access_storage_object(text) to authenticated;
grant execute on function public.music_can_upload_storage_object(text) to authenticated;
