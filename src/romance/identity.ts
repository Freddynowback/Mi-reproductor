import {NativeModules} from 'react-native';

import type {RomanceIdentity, RomanceIdentityId} from './types';

type IdentityNativeModule = {
  getRomanceIdentity(): Promise<string>;
};

let cachedIdentity: RomanceIdentity | null = null;

function fromId(id: RomanceIdentityId): RomanceIdentity {
  return id === 'pareja'
    ? {id, remoteId: 'freddy', localLabel: 'Pareja', remoteLabel: 'Freddy'}
    : {id: 'freddy', remoteId: 'pareja', localLabel: 'Freddy', remoteLabel: 'Tu amor'};
}

/**
 * Identity is a single native BuildConfig value, not a collection of user IDs
 * in JavaScript. The authenticated Supabase profile is still the authority for
 * access control and the actual recipient.
 */
export async function getRomanceIdentity(): Promise<RomanceIdentity> {
  if (cachedIdentity) return cachedIdentity;
  const nativeModule = NativeModules.BuildIdentity as IdentityNativeModule | undefined;
  const raw = await nativeModule?.getRomanceIdentity().catch(() => undefined);
  if (raw !== 'freddy' && raw !== 'pareja') {
    // Jest and the Metro preview have no Android BuildConfig. Release builds
    // always provide it; the fallback keeps non-native tests deterministic.
    cachedIdentity = fromId('freddy');
    return cachedIdentity;
  }
  cachedIdentity = fromId(raw);
  return cachedIdentity;
}
