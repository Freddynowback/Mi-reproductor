import {Image, NativeModules} from 'react-native';

import type {Song} from '../types';

type PreparedSong = {
  filePath: string;
  checksum: string;
  byteSize: number;
  artworkPath?: string;
  artworkMimeType?: string;
};

type ImportedSong = {
  id: string;
  uri: string;
  title: string;
  artist: string;
  album?: string;
  duration?: number;
  mimeType?: string;
  addedAt: number;
};

type MusicLibraryNativeModule = {
  stageSongForSharing(uri: string, artworkUri?: string): Promise<PreparedSong>;
  importDownloadedAudio(
    filePath: string,
    displayName: string,
    title: string,
    artist: string,
    album: string | undefined,
    duration: number,
    mimeType: string,
  ): Promise<ImportedSong>;
};

function nativeModule(): MusicLibraryNativeModule {
  const module = NativeModules.MusicLibrary as MusicLibraryNativeModule | undefined;
  if (!module) throw new Error('El módulo de biblioteca musical no está disponible.');
  return module;
}

function sourceUri(song: Song): string {
  if (typeof song.url === 'string') return song.url;
  const asset = Image.resolveAssetSource(song.url as number);
  if (!asset?.uri) throw new Error('No se pudo localizar el archivo de esta canción.');
  return asset.uri;
}

export function stageSongForSharing(song: Song): Promise<PreparedSong> {
  return nativeModule().stageSongForSharing(sourceUri(song), song.artworkUri);
}

export function importDownloadedAudio(
  filePath: string,
  metadata: Pick<Song, 'title' | 'artist' | 'album' | 'duration' | 'mimeType' | 'originalName'>,
): Promise<ImportedSong> {
  const extension = metadata.originalName?.match(/\.[a-z0-9]{1,8}$/i)?.[0] || '.audio';
  const displayName = `${metadata.title.replace(/[\\/:*?"<>|]/g, '_')}${extension}`;
  return nativeModule().importDownloadedAudio(
    filePath,
    displayName,
    metadata.title,
    metadata.artist,
    metadata.album,
    metadata.duration || 0,
    metadata.mimeType || 'audio/mpeg',
  );
}
