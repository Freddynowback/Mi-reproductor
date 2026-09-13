import React, {useCallback, useEffect, useMemo, useState} from 'react';
import {
  ActivityIndicator,
  FlatList,
  Image,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import type {Song} from '../types';
import {getRomanceIdentity} from './identity';
import {registerCurrentPushDevice} from './notifications';
import {
  addRecommendationToLibrary,
  flushPendingShares,
  loadMusicProfile,
  loadReceivedRecommendations,
  markRecommendationStatus,
  previewRecommendation,
  retryPendingRomanceNotifications,
  shareRecommendation,
  signIn,
  signOut,
  signUp,
  subscribeToRomanceUpdates,
} from './service';
import {supabase} from './supabase';
import type {MusicProfile, NotificationTarget, Recommendation, RomanceIdentity} from './types';

type Props = {
  songs: Song[];
  onPlay: (song: Song) => void;
  onAddSong: (song: Song) => void;
  notificationTarget: NotificationTarget | null;
  onNotificationHandled: () => void;
};

export function RomanceCenter({songs, onPlay, onAddSong, notificationTarget, onNotificationHandled}: Props): React.JSX.Element {
  const [identity, setIdentity] = useState<RomanceIdentity | null>(null);
  const [userId, setUserId] = useState<string | null>(null);
  const [profile, setProfile] = useState<MusicProfile | null>(null);
  const [recommendations, setRecommendations] = useState<Recommendation[]>([]);
  const [mode, setMode] = useState<'send' | 'received'>('send');
  const [selectedSong, setSelectedSong] = useState<Song | null>(null);
  const [note, setNote] = useState('');
  const [showPicker, setShowPicker] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [focusedRecommendation, setFocusedRecommendation] = useState<string | null>(null);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');

  const refreshRecommendations = useCallback(async () => {
    if (!userId) return;
    const rows = (await loadReceivedRecommendations()).filter(row => row.recipient_id === userId);
    setRecommendations(rows);
    const unseen = rows.filter(row => row.status === 'sent');
    if (unseen.length) {
      await Promise.all(unseen.map(row => markRecommendationStatus(row.id, 'received').catch(() => undefined)));
      setRecommendations(current => current.map(row => unseen.some(item => item.id === row.id) ? {...row, status: 'received'} : row));
    }
  }, [userId]);

  useEffect(() => { void getRomanceIdentity().then(setIdentity); }, []);
  useEffect(() => {
    let active = true;
    void supabase.auth.getSession().then(({data}) => {
      if (active) setUserId(data.session?.user.id || null);
    });
    const {data: listener} = supabase.auth.onAuthStateChange((_event, session) => {
      if (active) setUserId(session?.user.id || null);
    });
    return () => { active = false; listener.subscription.unsubscribe(); };
  }, []);
  useEffect(() => {
    if (!userId) {
      setProfile(null);
      setRecommendations([]);
      return;
    }
    let active = true;
    void (async () => {
      try {
        const nextProfile = await loadMusicProfile();
        if (!active) return;
        setProfile(nextProfile);
        await Promise.all([registerCurrentPushDevice(), flushPendingShares(), retryPendingRomanceNotifications(), refreshRecommendations()]);
      } catch (error) {
        if (active) setMessage(error instanceof Error ? error.message : 'No se pudo sincronizar lo compartido.');
      }
    })();
    const unsubscribe = subscribeToRomanceUpdates(userId, () => { void refreshRecommendations(); });
    return () => { active = false; unsubscribe(); };
  }, [refreshRecommendations, userId]);
  useEffect(() => {
    if (!notificationTarget) return;
    setMode('received');
    if (notificationTarget.type === 'RECOMMENDATION') {
      setFocusedRecommendation(notificationTarget.recommendationId);
      void markRecommendationStatus(notificationTarget.recommendationId, 'opened').then(refreshRecommendations).catch(() => undefined);
    } else {
      setMessage('Tu amor está pensando en ti ❤️');
    }
    onNotificationHandled();
  }, [notificationTarget, onNotificationHandled, refreshRecommendations]);

  const canSend = Boolean(profile?.partner_id && selectedSong && !busy);
  const receivedCount = recommendations.filter(item => item.status !== 'added').length;

  async function send(): Promise<void> {
    if (!selectedSong) return;
    setBusy(true); setMessage(null);
    try {
      const result = await shareRecommendation(selectedSong, note);
      setSelectedSong(null); setNote('');
      setMessage(result.queued ? 'La recomendación quedó guardada y se enviará al volver la conexión.' : 'Tu recomendación ya va en camino ❤️');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'No se pudo enviar la recomendación.');
    } finally { setBusy(false); }
  }

  async function addRecommendation(recommendation: Recommendation): Promise<void> {
    setBusy(true); setMessage(null);
    try {
      const result = await addRecommendationToLibrary(recommendation, songs);
      if (!result.alreadyPresent) onAddSong(result.song);
      await refreshRecommendations();
      setMessage(result.alreadyPresent ? 'Esta canción ya estaba en tu música.' : 'Ya quedó guardada para escuchar sin internet.');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'No se pudo guardar la canción.');
    } finally { setBusy(false); }
  }

  async function preview(recommendation: Recommendation): Promise<void> {
    setBusy(true);
    try { onPlay(await previewRecommendation(recommendation)); }
    catch (error) { setMessage(error instanceof Error ? error.message : 'No se pudo iniciar la vista previa.'); }
    finally { setBusy(false); }
  }

  async function authenticate(action: 'sign-in' | 'sign-up'): Promise<void> {
    setBusy(true); setMessage(null);
    try {
      if (action === 'sign-in') await signIn(email, password);
      else {
        const signedIn = await signUp(email, password, displayName || identity?.localLabel || 'Mi amor');
        setMessage(signedIn ? 'Cuenta creada. Ya puedes continuar.' : 'Revisa tu correo para confirmar la cuenta y después inicia sesión.');
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'No se pudo autenticar la cuenta.');
    } finally { setBusy(false); }
  }

  if (!userId) return <AuthCard identity={identity} email={email} password={password} displayName={displayName} busy={busy} message={message} onEmail={setEmail} onPassword={setPassword} onDisplayName={setDisplayName} onSubmit={authenticate} />;

  return <View style={styles.fill}>
    <View style={styles.heading}><View><Text style={styles.eyebrow}>ENTRE NOSOTROS</Text><Text style={styles.title}>Música con cariño</Text></View><Pressable onPress={() => void signOut()}><Text style={styles.signOut}>Salir</Text></Pressable></View>
    {!profile?.partner_id ? <View style={styles.warning}><Text style={styles.warningTitle}>Falta vincular las cuentas</Text><Text style={styles.warningText}>Tu sesión y tus datos ya están protegidos. La vinculación inicial de las dos cuentas se hace una sola vez por el administrador para que nadie pueda hacerse pasar por ustedes.</Text></View> : null}
    <View style={styles.tabs}><Pressable onPress={() => setMode('send')} style={[styles.tab, mode === 'send' && styles.tabOn]}><Text style={[styles.tabText, mode === 'send' && styles.tabTextOn]}>Recomendar</Text></Pressable><Pressable onPress={() => setMode('received')} style={[styles.tab, mode === 'received' && styles.tabOn]}><Text style={[styles.tabText, mode === 'received' && styles.tabTextOn]}>Recibidas {receivedCount ? `(${receivedCount})` : ''}</Text></Pressable></View>
    {message ? <Pressable onPress={() => setMessage(null)} style={styles.message}><Text style={styles.messageText}>{message}</Text></Pressable> : null}
    {mode === 'send'
      ? <Composer selectedSong={selectedSong} note={note} canSend={canSend} busy={busy} onPick={() => setShowPicker(true)} onNote={setNote} onSend={() => void send()} />
      : <ReceivedList recommendations={recommendations} focusedId={focusedRecommendation} busy={busy} onPreview={preview} onAdd={addRecommendation} onOpen={recommendation => { setFocusedRecommendation(recommendation.id); if (recommendation.status !== 'added') void markRecommendationStatus(recommendation.id, 'opened').then(refreshRecommendations).catch(() => undefined); }} />}
    <Modal visible={showPicker} animationType="slide" onRequestClose={() => setShowPicker(false)}><View style={styles.picker}><View style={styles.pickerHead}><Text style={styles.title}>Elige una canción</Text><Pressable onPress={() => setShowPicker(false)}><Text style={styles.close}>Cerrar</Text></Pressable></View><FlatList data={songs} keyExtractor={song => song.id} renderItem={({item}) => <Pressable style={styles.songOption} onPress={() => { setSelectedSong(item); setShowPicker(false); }}><TrackArt song={item} /><View style={styles.songInfo}><Text style={styles.songTitle}>{item.title}</Text><Text style={styles.songMeta}>{item.artist}{item.album ? ` · ${item.album}` : ''}</Text></View></Pressable>} ListEmptyComponent={<Text style={styles.empty}>Añade o actualiza tu biblioteca antes de recomendar una canción.</Text>} /></View></Modal>
  </View>;
}

function AuthCard({identity, email, password, displayName, busy, message, onEmail, onPassword, onDisplayName, onSubmit}: {identity: RomanceIdentity | null; email: string; password: string; displayName: string; busy: boolean; message: string | null; onEmail: (value: string) => void; onPassword: (value: string) => void; onDisplayName: (value: string) => void; onSubmit: (action: 'sign-in' | 'sign-up') => void}): React.JSX.Element {
  return <View style={styles.auth}><Text style={styles.eyebrow}>ENTRE NOSOTROS</Text><Text style={styles.title}>Conecten sus canciones</Text><Text style={styles.copy}>Esta compilación es para {identity?.localLabel || 'ti'}. Inicia sesión para que Supabase pueda proteger y sincronizar sólo lo que comparten como pareja.</Text><TextInput style={styles.input} autoCapitalize="none" autoComplete="email" keyboardType="email-address" placeholder="Correo" placeholderTextColor="#9f8ba8" value={email} onChangeText={onEmail} /><TextInput style={styles.input} secureTextEntry autoComplete="password" placeholder="Contraseña" placeholderTextColor="#9f8ba8" value={password} onChangeText={onPassword} /><TextInput style={styles.input} placeholder="Tu nombre (para crear cuenta)" placeholderTextColor="#9f8ba8" value={displayName} onChangeText={onDisplayName} /><View style={styles.authActions}><Pressable disabled={busy || !email || !password} style={styles.secondary} onPress={() => onSubmit('sign-in')}><Text style={styles.secondaryText}>Entrar</Text></Pressable><Pressable disabled={busy || !email || !password} style={styles.primary} onPress={() => onSubmit('sign-up')}><Text style={styles.primaryText}>{busy ? '...' : 'Crear cuenta'}</Text></Pressable></View>{message ? <Text style={styles.messageText}>{message}</Text> : null}</View>;
}

function Composer({selectedSong, note, canSend, busy, onPick, onNote, onSend}: {selectedSong: Song | null; note: string; canSend: boolean; busy: boolean; onPick: () => void; onNote: (value: string) => void; onSend: () => void}): React.JSX.Element {
  return <View style={styles.composer}><Text style={styles.copy}>Una canción también puede decir “estoy contigo”.</Text><Pressable style={styles.selected} onPress={onPick}>{selectedSong ? <><TrackArt song={selectedSong} /><View style={styles.songInfo}><Text style={styles.songTitle}>{selectedSong.title}</Text><Text style={styles.songMeta}>{selectedSong.artist}{selectedSong.album ? ` · ${selectedSong.album}` : ''}</Text></View><Text style={styles.change}>Cambiar</Text></> : <><Text style={styles.heart}>♥</Text><Text style={styles.selectText}>Elegir una canción de tu biblioteca</Text></>}</Pressable><TextInput multiline maxLength={1000} value={note} onChangeText={onNote} placeholder="Te recomiendo esto mi amor ❤️" placeholderTextColor="#9f8ba8" style={[styles.input, styles.note]} /><Pressable disabled={!canSend} style={[styles.send, !canSend && styles.disabled]} onPress={onSend}>{busy ? <ActivityIndicator color="#170d20" /> : <Text style={styles.sendText}>Enviar con cariño ♥</Text>}</Pressable></View>;
}

function ReceivedList({recommendations, focusedId, busy, onPreview, onAdd, onOpen}: {recommendations: Recommendation[]; focusedId: string | null; busy: boolean; onPreview: (recommendation: Recommendation) => void; onAdd: (recommendation: Recommendation) => void; onOpen: (recommendation: Recommendation) => void}): React.JSX.Element {
  const sorted = useMemo(() => recommendations, [recommendations]);
  return <FlatList data={sorted} style={styles.list} contentContainerStyle={styles.listContent} keyExtractor={item => item.id} renderItem={({item}) => <Pressable onPress={() => onOpen(item)} style={[styles.recommendation, focusedId === item.id && styles.focused]}><TrackArt track={item.track} /><View style={styles.recommendationInfo}><Text style={styles.from}>{item.senderName} te compartió</Text><Text style={styles.songTitle}>{item.track.title}</Text><Text style={styles.songMeta}>{item.track.artist}{item.track.album ? ` · ${item.track.album}` : ''}</Text>{item.note ? <Text style={styles.noteText}>“{item.note}”</Text> : null}<Text style={styles.status}>{statusLabel(item.status)} · {new Date(item.created_at).toLocaleString('es-MX', {dateStyle: 'short', timeStyle: 'short'})}</Text><View style={styles.rowActions}><Pressable disabled={busy} style={styles.miniButton} onPress={() => onPreview(item)}><Text style={styles.miniButtonText}>▶ Escuchar</Text></Pressable><Pressable disabled={busy || item.status === 'added'} style={[styles.miniButton, styles.addButton, item.status === 'added' && styles.disabled]} onPress={() => onAdd(item)}><Text style={styles.addText}>{item.status === 'added' ? 'Guardada' : 'Añadir a mi música'}</Text></Pressable></View></View></Pressable>} ListEmptyComponent={<View style={styles.emptyBox}><Text style={styles.heart}>♡</Text><Text style={styles.empty}>Aquí aparecerán las canciones que te recomiende tu amor.</Text></View>} />;
}

function TrackArt({song, track}: {song?: Song; track?: Recommendation['track']}): React.JSX.Element {
  const artwork = track?.artwork_url || song?.artworkUri;
  if (artwork) return <Image source={{uri: artwork}} style={styles.art} />;
  const letter = (track?.title || song?.title || '♥').slice(0, 1).toUpperCase();
  return <View style={styles.art}><Text style={styles.artLetter}>{letter}</Text></View>;
}

function statusLabel(status: Recommendation['status']): string {
  return {sent: 'Enviada', received: 'Recibida', opened: 'Vista', added: 'Añadida'}[status];
}

const styles = StyleSheet.create({
  fill: {flex: 1, minHeight: 0}, auth: {flex: 1, justifyContent: 'center', paddingHorizontal: 10}, heading: {flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingTop: 8, paddingBottom: 14}, eyebrow: {color: '#ffb6cf', fontSize: 10, fontWeight: '900', letterSpacing: 1.5}, title: {color: '#fff8fc', fontSize: 25, fontWeight: '900', marginTop: 3}, signOut: {color: '#c7b2cc', fontWeight: '700', padding: 10}, copy: {color: '#c7b2cc', fontSize: 14, lineHeight: 21, marginVertical: 14}, warning: {backgroundColor: 'rgba(255,190,116,0.13)', borderColor: 'rgba(255,190,116,0.38)', borderWidth: 1, borderRadius: 17, padding: 13, marginBottom: 12}, warningTitle: {color: '#ffd59e', fontWeight: '900'}, warningText: {color: '#ead2b4', fontSize: 12, lineHeight: 17, marginTop: 5}, tabs: {flexDirection: 'row', gap: 8, marginBottom: 12}, tab: {flex: 1, borderRadius: 14, paddingVertical: 10, alignItems: 'center', borderColor: 'rgba(255,255,255,0.16)', borderWidth: 1}, tabOn: {backgroundColor: '#ffadcF', borderColor: '#ffadcF'}, tabText: {color: '#c7b2cc', fontWeight: '800', fontSize: 12}, tabTextOn: {color: '#190d20'}, message: {backgroundColor: 'rgba(185,156,255,0.17)', borderRadius: 13, padding: 11, marginBottom: 10}, messageText: {color: '#eadff0', fontSize: 12, lineHeight: 18}, composer: {flex: 1}, selected: {minHeight: 92, borderRadius: 20, padding: 12, flexDirection: 'row', alignItems: 'center', backgroundColor: 'rgba(255,255,255,0.09)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.18)'}, selectText: {color: '#fff8fc', fontWeight: '800', marginLeft: 12, flex: 1}, heart: {color: '#ffadcF', fontSize: 34, fontWeight: '900'}, change: {color: '#ffadcF', fontSize: 12, fontWeight: '800'}, art: {width: 56, height: 56, borderRadius: 17, backgroundColor: '#7253a5', alignItems: 'center', justifyContent: 'center'}, artLetter: {color: '#fff8fc', fontSize: 24, fontWeight: '900'}, songInfo: {flex: 1, minWidth: 0, marginHorizontal: 11}, songTitle: {color: '#fff8fc', fontWeight: '800', fontSize: 15}, songMeta: {color: '#c7b2cc', fontSize: 12, marginTop: 3}, input: {color: '#fff8fc', backgroundColor: 'rgba(0,0,0,0.22)', borderColor: 'rgba(255,255,255,0.15)', borderWidth: 1, borderRadius: 15, paddingHorizontal: 14, paddingVertical: 12, fontSize: 14, marginTop: 10}, note: {height: 105, textAlignVertical: 'top'}, send: {marginTop: 13, borderRadius: 16, minHeight: 48, backgroundColor: '#ffadcF', alignItems: 'center', justifyContent: 'center'}, sendText: {color: '#190d20', fontWeight: '900'}, disabled: {opacity: 0.45}, list: {flex: 1}, listContent: {paddingBottom: 14}, recommendation: {padding: 11, borderRadius: 20, marginBottom: 10, flexDirection: 'row', backgroundColor: 'rgba(255,255,255,0.08)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.14)'}, focused: {borderColor: '#ffadcF', backgroundColor: 'rgba(255,173,207,0.14)'}, recommendationInfo: {flex: 1, minWidth: 0, marginLeft: 11}, from: {color: '#ffadcF', fontWeight: '800', fontSize: 11, marginBottom: 4}, noteText: {color: '#eadff0', fontSize: 12, lineHeight: 17, marginTop: 7}, status: {color: '#9f8ba8', fontSize: 10, marginTop: 7}, rowActions: {flexDirection: 'row', gap: 8, marginTop: 10}, miniButton: {borderColor: 'rgba(255,255,255,0.18)', borderWidth: 1, borderRadius: 11, paddingHorizontal: 9, paddingVertical: 7}, miniButtonText: {color: '#fff8fc', fontSize: 11, fontWeight: '800'}, addButton: {backgroundColor: 'rgba(255,173,207,0.2)', borderColor: 'rgba(255,173,207,0.4)'}, addText: {color: '#ffcadc', fontSize: 11, fontWeight: '900'}, picker: {flex: 1, backgroundColor: '#1b1023', padding: 20, paddingTop: 42}, pickerHead: {flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 15}, close: {color: '#ffadcF', fontWeight: '800'}, songOption: {paddingVertical: 10, flexDirection: 'row', alignItems: 'center', borderBottomColor: 'rgba(255,255,255,0.1)', borderBottomWidth: StyleSheet.hairlineWidth}, emptyBox: {alignItems: 'center', paddingHorizontal: 34, paddingTop: 70}, empty: {color: '#c7b2cc', textAlign: 'center', lineHeight: 21, marginTop: 8}, authActions: {flexDirection: 'row', gap: 9, marginTop: 12}, primary: {flex: 1, borderRadius: 14, paddingVertical: 12, backgroundColor: '#ffadcF', alignItems: 'center'}, primaryText: {color: '#190d20', fontWeight: '900'}, secondary: {flex: 1, borderRadius: 14, paddingVertical: 12, borderWidth: 1, borderColor: 'rgba(255,255,255,0.2)', alignItems: 'center'}, secondaryText: {color: '#fff8fc', fontWeight: '800'},
});
