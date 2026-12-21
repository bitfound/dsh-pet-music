import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  clampVolume,
  contentTypeOf,
  findTrackByQuery,
  parseRange,
  parseTrackName,
  scanDirs,
} from '../music-core.js';

test('parseTrackName splits "Artist - Title" and falls back to the stem', () => {
  assert.deepEqual(parseTrackName('周杰伦 - 晴天.mp3'), { artist: '周杰伦', title: '晴天' });
  assert.deepEqual(parseTrackName('ただの歌.wav'), { artist: '', title: 'ただの歌' });
  assert.deepEqual(parseTrackName('A - B - C.flac'), { artist: 'A', title: 'B - C' });
});

test('parseRange accepts normal, open-ended and suffix ranges and rejects invalid ones', () => {
  assert.deepEqual(parseRange('bytes=0-1', 10), { ok: true, start: 0, end: 1 });
  assert.deepEqual(parseRange('bytes=5-', 10), { ok: true, start: 5, end: 9 });
  assert.deepEqual(parseRange('bytes=-3', 10), { ok: true, start: 7, end: 9 });
  assert.deepEqual(parseRange('bytes=0-100', 10), { ok: true, start: 0, end: 9 });
  assert.equal(parseRange('bytes=10-', 10).ok, false);
  assert.equal(parseRange('bytes=9-3', 10).ok, false);
  assert.equal(parseRange('items=0-1', 10).ok, false);
  assert.equal(parseRange('', 10).ok, false);
});

test('contentTypeOf knows common audio extensions', () => {
  assert.equal(contentTypeOf('x.mp3'), 'audio/mpeg');
  assert.equal(contentTypeOf('X.FLAC'), 'audio/flac');
  assert.equal(contentTypeOf('x.txt'), 'application/octet-stream');
});

test('findTrackByQuery prefers title matches over artist and file name', () => {
  const tracks = [
    { title: '晴天', artist: '周杰伦', fileName: '周杰伦 - 晴天.mp3' },
    { title: '七里香', artist: '周杰伦', fileName: '周杰伦 - 七里香.mp3' },
    { title: '晴天 (Live)', artist: '别人', fileName: '别人 - 晴天 (Live).mp3' },
  ];
  assert.equal(findTrackByQuery(tracks, '晴天')?.title, '晴天');
  assert.equal(findTrackByQuery(tracks, '七里香')?.title, '七里香');
  assert.equal(findTrackByQuery(tracks, '周杰伦')?.title !== undefined, true);
  assert.equal(findTrackByQuery(tracks, '不存在'), null);
});

test('clampVolume clamps and falls back on bad values', () => {
  assert.equal(clampVolume(0.5), 0.5);
  assert.equal(clampVolume(-1), 0);
  assert.equal(clampVolume(9), 1);
  assert.equal(clampVolume('nope', 0.7), 0.7);
});

test('scanDirs finds supported audio recursively and skips hidden/empty/other files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-pet-music-test-'));
  await writeFile(join(root, 'Artist - Song.mp3'), 'not a real mp3');
  await writeFile(join(root, 'plain.wav'), 'not a real wav');
  await writeFile(join(root, '.hidden.mp3'), 'skip');
  await writeFile(join(root, 'notes.txt'), 'skip');
  await writeFile(join(root, 'empty.mp3'), '');
  await mkdir(join(root, 'sub', 'deeper'), { recursive: true });
  await writeFile(join(root, 'sub', 'deeper', 'Other.m4a'), 'x');

  const tracks = await scanDirs([root, join(root, 'missing-dir')]);
  assert.equal(tracks.length, 3);
  const byTitle = new Map(tracks.map((track) => [track.title, track]));
  assert.equal(byTitle.get('Song')?.artist, 'Artist');
  assert.equal(byTitle.get('plain')?.artist, '');
  assert.equal(byTitle.get('Other')?.fileName, 'Other.m4a');
  assert.equal(tracks.every((track) => /^[0-9a-f]{16}$/.test(track.id)), true);
  assert.equal(tracks[0].absPath.startsWith(root), true);
});

test('scanDirs respects maxTracks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-pet-music-test-'));
  for (let i = 0; i < 5; i += 1) await writeFile(join(root, `t${i}.mp3`), 'x');
  const tracks = await scanDirs([root], { maxTracks: 2 });
  assert.equal(tracks.length, 2);
});
