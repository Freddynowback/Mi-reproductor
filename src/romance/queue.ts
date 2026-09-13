import AsyncStorage from '@react-native-async-storage/async-storage';

import type {PendingShare} from './types';

const key = '@nuestras-canciones/romance-pending-v1';

async function read(): Promise<PendingShare[]> {
  try {
    const raw = await AsyncStorage.getItem(key);
    return raw ? (JSON.parse(raw) as PendingShare[]) : [];
  } catch {
    return [];
  }
}

export const romanceQueue = {
  read,
  async enqueue(item: PendingShare): Promise<void> {
    const pending = await read();
    if (pending.some(candidate => candidate.id === item.id)) return;
    await AsyncStorage.setItem(key, JSON.stringify([...pending, item]));
  },
  async remove(id: string): Promise<void> {
    const pending = await read();
    await AsyncStorage.setItem(key, JSON.stringify(pending.filter(item => item.id !== id)));
  },
};
