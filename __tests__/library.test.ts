jest.mock('@react-native-documents/picker', () => ({pick: jest.fn(), types: {}}));

import {uniqueSongs} from '../src/library';
import type {Song} from '../src/types';

const song = (id: string, title: string): Song => ({
  id, title, url: `content://${id}`, artist: 'x', addedAt: 0, source: 'device',
});

test('quita duplicados y ordena sin distinguir acentos ni mayúsculas', () => {
  const result = uniqueSongs([
    song('1', 'zapato'), song('2', 'Árbol'), song('3', 'beso'),
    song('4', 'arena'), song('1', 'Zapato'),
  ]);
  expect(result.map(item => item.title)).toEqual(['Árbol', 'arena', 'beso', 'Zapato']);
});
