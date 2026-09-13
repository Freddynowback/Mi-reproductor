// Sends FCM only after resolving a persisted, authorized music event.
// Firebase service-account material stays in Supabase Edge Function secrets.

type Json = Record<string, unknown>;
type Device = {id: string; fcm_token: string};

const jsonHeaders = {'Content-Type': 'application/json'};
const corsHeaders = {
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

let cachedAccessToken: {value: string; expiresAt: number} | null = null;

function env(name: string): string {
  const value = Deno.env.get(name);
  if (!value) throw new Error(`Missing required secret: ${name}`);
  return value;
}

function response(body: Json, status = 200): Response {
  return new Response(JSON.stringify(body), {status, headers: {...jsonHeaders, ...corsHeaders}});
}

function base64Url(value: unknown): string {
  return btoa(JSON.stringify(value))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

async function firebaseAccessToken(): Promise<string> {
  if (cachedAccessToken && cachedAccessToken.expiresAt > Date.now() + 60_000) {
    return cachedAccessToken.value;
  }

  const clientEmail = env('FIREBASE_CLIENT_EMAIL');
  const privateKey = env('FIREBASE_PRIVATE_KEY').replace(/\\n/g, '\n');
  const now = Math.floor(Date.now() / 1000);
  const signingInput = `${base64Url({alg: 'RS256', typ: 'JWT'})}.${base64Url({
    iss: clientEmail,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  })}`;
  const der = Uint8Array.from(
    atob(privateKey.replace(/-----[^-]+-----/g, '')),
    character => character.charCodeAt(0),
  );
  const key = await crypto.subtle.importKey(
    'pkcs8', der, {name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256'}, false, ['sign'],
  );
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(signingInput),
  );
  const encodedSignature = btoa(String.fromCharCode(...new Uint8Array(signature)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: {'Content-Type': 'application/x-www-form-urlencoded'},
    body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${signingInput}.${encodedSignature}`,
  });
  if (!tokenResponse.ok) throw new Error(`Firebase OAuth failed (${tokenResponse.status}).`);
  const token = await tokenResponse.json() as {access_token: string; expires_in: number};
  cachedAccessToken = {value: token.access_token, expiresAt: Date.now() + token.expires_in * 1000};
  return token.access_token;
}

function serviceHeaders(): HeadersInit {
  const serviceRole = env('SUPABASE_SERVICE_ROLE_KEY');
  return {apikey: serviceRole, Authorization: `Bearer ${serviceRole}`, ...jsonHeaders};
}

async function rest<T>(path: string, init?: RequestInit): Promise<T> {
  const result = await fetch(`${env('SUPABASE_URL')}/rest/v1/${path}`, {
    ...init,
    headers: {...serviceHeaders(), ...(init?.headers || {})},
  });
  const body = await result.text();
  if (!result.ok) throw new Error(`Supabase REST ${path} failed (${result.status}): ${body}`);
  return body ? JSON.parse(body) as T : undefined as T;
}

async function callerId(request: Request): Promise<string | null> {
  const authorization = request.headers.get('authorization');
  if (!authorization) return null;
  const result = await fetch(`${env('SUPABASE_URL')}/auth/v1/user`, {
    headers: {apikey: env('SUPABASE_ANON_KEY'), Authorization: authorization},
  });
  if (!result.ok) return null;
  return (await result.json() as {id?: string}).id || null;
}

async function invalidateDevice(deviceId: string): Promise<void> {
  await rest(`music_devices?id=eq.${encodeURIComponent(deviceId)}`, {
    method: 'PATCH', body: JSON.stringify({invalidated_at: new Date().toISOString()}),
  });
}

function short(value: string | null | undefined, max = 140): string {
  const text = value?.trim() || '';
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

async function sendToDevice(device: Device, message: Json): Promise<'sent' | 'invalid' | 'failed'> {
  const result = await fetch(
    `https://fcm.googleapis.com/v1/projects/${env('FIREBASE_PROJECT_ID')}/messages:send`,
    {
      method: 'POST',
      headers: {Authorization: `Bearer ${await firebaseAccessToken()}`, ...jsonHeaders},
      body: JSON.stringify({message: {...message, token: device.fcm_token}}),
    },
  );
  if (result.ok) return 'sent';
  const details = await result.json().catch(() => ({})) as {error?: {status?: string; details?: Array<{errorCode?: string}>}};
  const code = details.error?.details?.find(detail => detail.errorCode)?.errorCode || details.error?.status;
  console.error('FCM delivery failed', {deviceId: device.id, code});
  if (code === 'UNREGISTERED' || code === 'INVALID_ARGUMENT') {
    await invalidateDevice(device.id);
    return 'invalid';
  }
  return 'failed';
}

Deno.serve(async request => {
  if (request.method === 'OPTIONS') return new Response('ok', {headers: corsHeaders});
  if (request.method !== 'POST') return response({error: 'Method not allowed.'}, 405);

  try {
    const senderId = await callerId(request);
    if (!senderId) return response({error: 'Unauthorized.'}, 401);
    const payload = await request.json() as {kind?: 'recommendation' | 'thinking'; id?: string};
    if (!payload.id || (payload.kind !== 'recommendation' && payload.kind !== 'thinking')) {
      return response({error: 'Invalid notification event.'}, 400);
    }

    let recipientId: string;
    let notification: {title: string; body: string};
    let data: Record<string, string>;
    let delivery: {table: 'music_recommendations' | 'music_thinking_events'; attempts: number; sentAt: string | null};

    if (payload.kind === 'recommendation') {
      const recommendations = await rest<Array<{id: string; sender_id: string; recipient_id: string; note: string | null; track_id: string; notification_attempts: number; notification_sent_at: string | null}>>(
        `music_recommendations?id=eq.${encodeURIComponent(payload.id)}&select=id,sender_id,recipient_id,note,track_id,notification_attempts,notification_sent_at`,
      );
      const recommendation = recommendations[0];
      if (!recommendation || recommendation.sender_id !== senderId) return response({error: 'Forbidden.'}, 403);
      const [tracks, profiles] = await Promise.all([
        rest<Array<{id: string; title: string; artist: string}>>(`music_tracks?id=eq.${recommendation.track_id}&select=id,title,artist`),
        rest<Array<{display_name: string}>>(`music_profiles?id=eq.${senderId}&select=display_name`),
      ]);
      const track = tracks[0];
      if (!track) return response({error: 'Track not found.'}, 404);
      const senderName = short(profiles[0]?.display_name, 50) || 'Tu amor';
      const note = short(recommendation.note, 90);
      recipientId = recommendation.recipient_id;
      notification = {
        title: `${senderName} te recomendó una canción ❤️`,
        body: note ? `${track.title} — ${note}` : `${track.title} · ${track.artist}`,
      };
      data = {type: 'RECOMMENDATION', recommendation_id: recommendation.id, track_id: track.id};
      delivery = {table: 'music_recommendations', attempts: recommendation.notification_attempts, sentAt: recommendation.notification_sent_at};
    } else {
      const events = await rest<Array<{id: string; sender_id: string; recipient_id: string; track_id: string | null; title: string; artist: string; notification_attempts: number; notification_sent_at: string | null}>>(
        `music_thinking_events?id=eq.${encodeURIComponent(payload.id)}&select=id,sender_id,recipient_id,track_id,title,artist,notification_attempts,notification_sent_at`,
      );
      const event = events[0];
      if (!event || event.sender_id !== senderId) return response({error: 'Forbidden.'}, 403);
      const profiles = await rest<Array<{display_name: string}>>(`music_profiles?id=eq.${senderId}&select=display_name`);
      const senderName = short(profiles[0]?.display_name, 50) || 'Tu amor';
      recipientId = event.recipient_id;
      notification = {title: `${senderName} está pensando en ti ❤️`, body: `Con: ${event.title} · ${event.artist}`};
      data = {type: 'THINKING_OF_YOU', thinking_event_id: event.id, track_id: event.track_id || ''};
      delivery = {table: 'music_thinking_events', attempts: event.notification_attempts, sentAt: event.notification_sent_at};
    }

    if (delivery.sentAt) return response({ok: true, skipped: 'already-delivered'});

    const devices = await rest<Device[]>(
      `music_devices?user_id=eq.${recipientId}&invalidated_at=is.null&select=id,fcm_token`,
    );
    const message = {
      notification,
      data,
      android: {
        priority: 'HIGH',
        collapse_key: `romance-${payload.kind}-${payload.id}`,
        notification: {channel_id: 'romance', sound: 'default', notification_priority: 'PRIORITY_HIGH'},
      },
      apns: {headers: {'apns-collapse-id': `romance-${payload.kind}-${payload.id}`}, payload: {aps: {sound: 'default'}}},
    };
    const delivered = await Promise.all(devices.map(device => sendToDevice(device, message)));
    const deliveredCount = delivered.filter(item => item === 'sent').length;
    const allDeliveriesSettled = delivered.length > 0 && delivered.every(item => item !== 'failed');
    const update: Record<string, string | number> = {
      notification_attempted_at: new Date().toISOString(),
      notification_attempts: delivery.attempts + 1,
    };
    // A transient failure keeps the event pending. FCM collapse IDs prevent
    // retrying it from producing a stack of identical Android/iOS alerts.
    if (deliveredCount > 0 && allDeliveriesSettled) update.notification_sent_at = new Date().toISOString();
    await rest<unknown>(`${delivery.table}?id=eq.${encodeURIComponent(payload.id)}`, {
      method: 'PATCH', body: JSON.stringify(update),
    });
    console.log('romance notification', {kind: payload.kind, id: payload.id, recipientId, delivered});
    return response({ok: true, attempted: devices.length, delivered: deliveredCount});
  } catch (error) {
    console.error('notify-romance failed', error instanceof Error ? error.message : error);
    return response({error: 'No se pudo entregar la notificación.'}, 502);
  }
});
