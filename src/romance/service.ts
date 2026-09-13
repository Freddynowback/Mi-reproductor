import {Platform} from 'react-native';
import RNFS from 'react-native-fs';
import {decode} from 'base64-arraybuffer';

import type {Song} from '../types';
import {importDownloadedAudio, stageSongForSharing} from './musicNative';
import {romanceQueue} from './queue';
import {getRomanceIdentity} from './identity';
import {supabase} from './supabase';
import type {
  MusicProfile,
  PendingShare,
  Recommendation,
  RecommendationStatus,
  SharedTrack,
} from './types';

type TrackRow = SharedTrack;
type RecommendationRow = Omit<Recommendation, 'track' | 'senderName'> & {
  track: TrackRow | TrackRow[] | null;
  sender: {display_name: string} | Array<{display_name: string}> | null;
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function clientRequestId(): string {
  // This is an idempotency key, never an authorization secret. It remains with
  // the queued item so a timeout after a successful RPC cannot create a second
  // recommendation when the app reconnects.
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, character => {
    const random = Math.floor(Math.random() * 16);
    return (character === 'x' ? random : 8 + (random % 4)).toString(16);
  });
}

async function userId(): Promise<string> {
  const {data, error} = await supabase.auth.getUser();
  if (error || !data.user) throw new Error('Inicia sesión para usar las funciones compartidas.');
  return data.user.id;
}

async function uploadFile(path: string, localPath: string, contentType: string): Promise<void> {
  const encoded = await RNFS.readFile(localPath, 'base64');
  const {error} = await supabase.storage.from('music-shares').upload(path, decode(encoded), {
    contentType,
    upsert: false,
  });
  // A prior interrupted upload can have created the same immutable checksum path.
  if (error && !/already exists|duplicate/i.test(error.message)) throw error;
}

function first<T>(value: T | T[] | null): T | null {
  return Array.isArray(value) ? value[0] || null : value;
}

async function publishPreparedShare(
  song: PendingShare['song'],
  note: string,
  prepared: PendingShare['prepared'],
  requestId: string,
): Promise<string> {
  const uploaderId = await userId();
  const {data: knownTrack, error: lookupError} = await supabase
    .from('music_tracks')
    .select('*')
    .eq('checksum', prepared.checksum)
    .limit(1)
    .maybeSingle<TrackRow>();
  if (lookupError) throw lookupError;

  let track = knownTrack;
  if (!track) {
    const storagePath = `users/${uploaderId}/${prepared.checksum}.audio`;
    let artworkStoragePath: string | null = null;
    await uploadFile(storagePath, prepared.filePath, song.mimeType || 'audio/mpeg');
    if (prepared.artworkPath) {
      artworkStoragePath = `users/${uploaderId}/${prepared.checksum}.cover`;
      await uploadFile(artworkStoragePath, prepared.artworkPath, prepared.artworkMimeType || 'image/jpeg');
    }
    const {data: inserted, error: insertError} = await supabase
      .from('music_tracks')
      .insert({
        uploader_id: uploaderId,
        original_name: song.originalName || `${song.title}.audio`,
        title: song.title,
        artist: song.artist,
        album: song.album || null,
        duration_seconds: song.duration || null,
        mime_type: song.mimeType || 'audio/mpeg',
        byte_size: prepared.byteSize,
        checksum: prepared.checksum,
        storage_path: storagePath,
        artwork_storage_path: artworkStoragePath,
      })
      .select('*')
      .single<TrackRow>();
    if (insertError) throw insertError;
    track = inserted;
  }

  const {data: recommendationId, error: recommendationError} = await supabase.rpc(
    'create_music_recommendation',
    {p_track_id: track.id, p_note: note.trim() || null, p_client_request_id: requestId},
  );
  if (recommendationError) throw recommendationError;
  const {error: notificationError} = await supabase.functions.invoke('notify-romance', {
    body: {kind: 'recommendation', id: recommendationId},
  });
  // The persisted recommendation remains the source of truth even if FCM has a transient failure.
  if (notificationError) console.warn('La recomendación se guardó, pero FCM se reintentará al sincronizar:', notificationError.message);
  return recommendationId as string;
}

export async function shareRecommendation(song: Song, note: string): Promise<{queued: boolean; recommendationId?: string}> {
  const prepared = await stageSongForSharing(song);
  const requestId = clientRequestId();
  const pending: PendingShare = {
    id: requestId,
    clientRequestId: requestId,
    type: 'share',
    note,
    song: {
      id: song.id,
      title: song.title,
      artist: song.artist,
      album: song.album,
      duration: song.duration,
      mimeType: song.mimeType,
      originalName: song.originalName,
      artworkUri: song.artworkUri,
    },
    prepared,
    createdAt: Date.now(),
  };
  try {
    return {queued: false, recommendationId: await publishPreparedShare(pending.song, note, prepared, requestId)};
  } catch (error) {
    const message = errorMessage(error);
    // Validation errors require user action; network/upload errors are safe to retry.
    if (/vinculad|inicia sesi|no tienes acceso|invalid|violat/i.test(message)) throw error;
    await romanceQueue.enqueue(pending);
    return {queued: true};
  }
}

export async function flushPendingShares(): Promise<number> {
  const pending = await romanceQueue.read();
  let sent = 0;
  for (const item of pending) {
    try {
      // Queues written by the first version did not include a request key.
      await publishPreparedShare(item.song, item.note, item.prepared, item.clientRequestId || clientRequestId());
      await romanceQueue.remove(item.id);
      sent += 1;
    } catch (error) {
      console.warn('Una recomendación pendiente sigue esperando conexión:', errorMessage(error));
    }
  }
  return sent;
}

type PendingNotification = {id: string; notification_attempted_at: string | null};

/** Retries only persistent events that FCM has not accepted yet. */
export async function retryPendingRomanceNotifications(): Promise<number> {
  const senderId = await userId();
  const minimumCreatedAt = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const [recommendations, thinkingEvents] = await Promise.all([
    supabase.from('music_recommendations')
      .select('id,notification_attempted_at')
      .eq('sender_id', senderId)
      .is('notification_sent_at', null)
      .gte('created_at', minimumCreatedAt)
      .limit(20),
    supabase.from('music_thinking_events')
      .select('id,notification_attempted_at')
      .eq('sender_id', senderId)
      .is('notification_sent_at', null)
      .gte('created_at', minimumCreatedAt)
      .limit(20),
  ]);
  if (recommendations.error) throw recommendations.error;
  if (thinkingEvents.error) throw thinkingEvents.error;
  const retryAfter = Date.now() - 60_000;
  const candidates = [
    ...((recommendations.data || []) as PendingNotification[]).map(item => ({kind: 'recommendation' as const, ...item})),
    ...((thinkingEvents.data || []) as PendingNotification[]).map(item => ({kind: 'thinking' as const, ...item})),
  ].filter(item => !item.notification_attempted_at || new Date(item.notification_attempted_at).getTime() < retryAfter);
  const results = await Promise.all(candidates.map(async item => {
    const {error} = await supabase.functions.invoke('notify-romance', {body: {kind: item.kind, id: item.id}});
    if (error) throw error;
  }));
  return results.length;
}

export async function loadMusicProfile(): Promise<MusicProfile | null> {
  const id = await userId();
  const {data, error} = await supabase
    .from('music_profiles')
    .select('id,display_name,partner_id')
    .eq('id', id)
    .maybeSingle<MusicProfile>();
  if (error) throw error;
  return data;
}

export async function signIn(email: string, password: string): Promise<void> {
  const {error} = await supabase.auth.signInWithPassword({email: email.trim(), password});
  if (error) throw error;
}

export async function signUp(email: string, password: string, displayName: string): Promise<boolean> {
  const {data, error} = await supabase.auth.signUp({
    email: email.trim(),
    password,
    options: {data: {display_name: displayName.trim()}},
  });
  if (error) throw error;
  return Boolean(data.session);
}

export async function signOut(): Promise<void> {
  const {error} = await supabase.auth.signOut();
  if (error) throw error;
}

export async function registerDeviceToken(token: string): Promise<void> {
  const identity = await getRomanceIdentity();
  const {error} = await supabase.rpc('register_music_device', {
    p_fcm_token: token,
    p_platform: Platform.OS === 'ios' ? 'ios' : 'android',
    p_app_identity: identity.id,
    p_device_name: Platform.OS,
  });
  if (error) throw error;
}

export async function loadReceivedRecommendations(): Promise<Recommendation[]> {
  const {data, error} = await supabase
    .from('music_recommendations')
    .select('id,sender_id,recipient_id,note,status,created_at,received_at,opened_at,added_at,track:music_tracks(*),sender:music_profiles!music_recommendations_sender_id_fkey(display_name)')
    .order('created_at', {ascending: false});
  if (error) throw error;

  const parsed = await Promise.all(((data || []) as RecommendationRow[]).map(async row => {
    const track = first(row.track);
    if (!track) return null;
    let artworkUrl: string | undefined;
    if (track.artwork_storage_path) {
      const {data: signed} = await supabase.storage.from('music-shares').createSignedUrl(track.artwork_storage_path, 3600);
      artworkUrl = signed?.signedUrl;
    }
    const sender = first(row.sender);
    return {
      ...row,
      track: {...track, artwork_url: artworkUrl},
      senderName: sender?.display_name || 'Tu amor',
    } as Recommendation;
  }));
  return parsed.filter((row): row is Recommendation => Boolean(row));
}

export async function markRecommendationStatus(id: string, status: RecommendationStatus): Promise<void> {
  const {error} = await supabase.from('music_recommendations').update({status}).eq('id', id);
  if (error) throw error;
}

export async function addRecommendationToLibrary(
  recommendation: Recommendation,
  localSongs: Song[],
): Promise<{song: Song; alreadyPresent: boolean}> {
  const existing = localSongs.find(song => song.checksum === recommendation.track.checksum);
  if (existing) {
    await markRecommendationStatus(recommendation.id, 'added');
    return {song: existing, alreadyPresent: true};
  }
  const {data: signed, error: signedError} = await supabase.storage
    .from('music-shares')
    .createSignedUrl(recommendation.track.storage_path, 300);
  if (signedError || !signed?.signedUrl) throw signedError || new Error('No se pudo preparar la descarga privada.');
  const localPath = `${RNFS.CachesDirectoryPath}/recommendation-${recommendation.track.checksum}.audio`;
  const download = await RNFS.downloadFile({fromUrl: signed.signedUrl, toFile: localPath}).promise;
  if (download.statusCode < 200 || download.statusCode >= 300) throw new Error('No se pudo descargar la canción.');
  const imported = await importDownloadedAudio(localPath, {
    title: recommendation.track.title,
    artist: recommendation.track.artist,
    album: recommendation.track.album || undefined,
    duration: recommendation.track.duration_seconds || undefined,
    mimeType: recommendation.track.mime_type,
    originalName: recommendation.track.original_name,
  });
  const song: Song = {
    id: imported.id,
    url: imported.uri,
    title: imported.title,
    artist: imported.artist,
    album: imported.album,
    duration: imported.duration,
    mimeType: imported.mimeType,
    addedAt: imported.addedAt,
    source: 'remote',
    remoteTrackId: recommendation.track.id,
    checksum: recommendation.track.checksum,
    originalName: recommendation.track.original_name,
  };
  await markRecommendationStatus(recommendation.id, 'added');
  return {song, alreadyPresent: false};
}

export async function previewRecommendation(recommendation: Recommendation): Promise<Song> {
  const {data: signed, error} = await supabase.storage
    .from('music-shares')
    .createSignedUrl(recommendation.track.storage_path, 300);
  if (error || !signed?.signedUrl) throw error || new Error('No se pudo preparar la vista previa.');
  return {
    id: `preview:${recommendation.track.id}`,
    url: signed.signedUrl,
    title: recommendation.track.title,
    artist: recommendation.track.artist,
    album: recommendation.track.album || undefined,
    duration: recommendation.track.duration_seconds || undefined,
    mimeType: recommendation.track.mime_type,
    addedAt: Date.now(),
    source: 'remote',
    remoteTrackId: recommendation.track.id,
    checksum: recommendation.track.checksum,
    originalName: recommendation.track.original_name,
  };
}

export async function createThinkingEvent(song: Song): Promise<boolean> {
  const {data: eventId, error} = await supabase.rpc('create_music_thinking_event', {
    p_track_id: song.remoteTrackId || null,
    p_track_key: song.id,
    p_title: song.title,
    p_artist: song.artist,
    p_album: song.album || null,
  });
  if (error) throw error;
  if (!eventId) return false;
  const {error: notificationError} = await supabase.functions.invoke('notify-romance', {
    body: {kind: 'thinking', id: eventId},
  });
  if (notificationError) console.warn('El momento se registró, pero FCM falló:', notificationError.message);
  return true;
}

export function subscribeToRomanceUpdates(userIdValue: string, onChange: () => void): () => void {
  const channel = supabase
    .channel(`music-recommendations-${userIdValue}`)
    .on('postgres_changes', {event: '*', schema: 'public', table: 'music_recommendations', filter: `recipient_id=eq.${userIdValue}`}, onChange)
    .subscribe();
  return () => { void supabase.removeChannel(channel); };
}
