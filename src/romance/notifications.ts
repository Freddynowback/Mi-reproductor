import {PermissionsAndroid, Platform} from 'react-native';
import {
  getInitialNotification,
  getMessaging,
  getToken,
  onMessage,
  onNotificationOpenedApp,
  onTokenRefresh,
  registerDeviceForRemoteMessages,
  requestPermission,
} from '@react-native-firebase/messaging';

import {registerDeviceToken} from './service';
import type {NotificationTarget} from './types';

function targetFromData(data?: Record<string, string | object>): NotificationTarget | null {
  if (data?.type === 'RECOMMENDATION' && typeof data.recommendation_id === 'string') {
    return {type: 'RECOMMENDATION', recommendationId: data.recommendation_id};
  }
  if (data?.type === 'THINKING_OF_YOU' && typeof data.thinking_event_id === 'string') {
    return {
      type: 'THINKING_OF_YOU',
      thinkingEventId: data.thinking_event_id,
      trackId: typeof data.track_id === 'string' ? data.track_id : undefined,
    };
  }
  return null;
}

async function allowNotifications(): Promise<boolean> {
  const messaging = getMessaging();
  if (Platform.OS === 'ios') {
    await registerDeviceForRemoteMessages(messaging);
    await requestPermission(messaging);
    return true;
  }
  if (Number(Platform.Version) < 33) return true;
  const result = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS, {
    title: 'Una canción puede ser un abrazo',
    message: 'Permite notificaciones para recibir recomendaciones y momentos especiales.',
    buttonPositive: 'Permitir',
    buttonNegative: 'Ahora no',
  });
  return result === PermissionsAndroid.RESULTS.GRANTED;
}

/** Called after authentication and whenever FCM rotates its per-installation token. */
export async function registerCurrentPushDevice(): Promise<boolean> {
  if (!(await allowNotifications())) return false;
  const token = await getToken(getMessaging());
  await registerDeviceToken(token);
  return true;
}

export function configureRomanceNotifications(
  onOpen: (target: NotificationTarget) => void,
  onForeground: (target: NotificationTarget) => void,
): () => void {
  const messaging = getMessaging();
  const openFromMessage = (message: {data?: Record<string, string | object>}) => {
    const target = targetFromData(message.data);
    if (target) onOpen(target);
  };
  const foreground = onMessage(messaging, message => {
    const target = targetFromData(message.data);
    if (target) onForeground(target);
  });
  const opened = onNotificationOpenedApp(messaging, openFromMessage);
  const refreshed = onTokenRefresh(messaging, token => {
    void registerDeviceToken(token).catch(error => console.warn('No se pudo renovar el token FCM:', error.message));
  });
  void getInitialNotification(messaging).then(message => {
    if (message) openFromMessage(message);
  }).catch(error => console.warn('No se pudo leer la notificación inicial:', error.message));
  return () => { foreground(); opened(); refreshed(); };
}
