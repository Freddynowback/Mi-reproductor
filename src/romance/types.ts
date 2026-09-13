import type {Song} from '../types';

export type RomanceIdentityId = 'freddy' | 'pareja';

export type RomanceIdentity = {
  id: RomanceIdentityId;
  remoteId: RomanceIdentityId;
  localLabel: string;
  remoteLabel: string;
};

export type MusicProfile = {
  id: string;
  display_name: string;
  partner_id: string | null;
};

export type SharedTrack = {
  id: string;
  uploader_id: string;
  original_name: string;
  title: string;
  artist: string;
  album: string | null;
  duration_seconds: number | null;
  mime_type: string;
  byte_size: number;
  checksum: string;
  storage_path: string;
  artwork_storage_path: string | null;
  artwork_url?: string;
};

export type RecommendationStatus = 'sent' | 'received' | 'opened' | 'added';

export type Recommendation = {
  id: string;
  sender_id: string;
  recipient_id: string;
  note: string | null;
  status: RecommendationStatus;
  created_at: string;
  received_at: string | null;
  opened_at: string | null;
  added_at: string | null;
  track: SharedTrack;
  senderName: string;
};

export type PendingShare = {
  id: string;
  clientRequestId: string;
  type: 'share';
  note: string;
  song: Pick<Song, 'id' | 'title' | 'artist' | 'album' | 'duration' | 'mimeType' | 'originalName' | 'artworkUri'>;
  prepared: {
    filePath: string;
    checksum: string;
    byteSize: number;
    artworkPath?: string;
    artworkMimeType?: string;
  };
  createdAt: number;
};

export type NotificationTarget =
  | {type: 'RECOMMENDATION'; recommendationId: string}
  | {type: 'THINKING_OF_YOU'; thinkingEventId: string; trackId?: string};
