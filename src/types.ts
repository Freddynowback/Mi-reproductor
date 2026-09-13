import type {MediaUrl} from '@rntp/player';

export type SongSource = 'gift' | 'device' | 'picked' | 'remote';

export type Song = {
  id: string;
  url: MediaUrl;
  title: string;
  artist: string;
  album?: string;
  duration?: number;
  mimeType?: string;
  artworkUri?: string;
  /** Supabase track ID when this song arrived through a recommendation. */
  remoteTrackId?: string;
  /** SHA-256 of a downloaded shared audio file, used to avoid duplicate imports. */
  checksum?: string;
  originalName?: string;
  addedAt: number;
  source: SongSource;
};

export type Playlist = {
  id: string;
  name: string;
  songIds: string[];
  createdAt: number;
  updatedAt: number;
};

export type RepeatSetting = 'off' | 'one' | 'all';

export type PlayerPreferences = {
  repeat: RepeatSetting;
  shuffle: boolean;
};

export type AppScreen = 'home' | 'library' | 'player' | 'playlists' | 'queue' | 'romance';
