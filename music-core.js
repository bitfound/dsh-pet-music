/**
 * Pure-ish helpers for the dsh-pet-music plugin: filename parsing, recursive music
 * scanning, Range parsing and query matching. No Cordis or DSH imports so the same
 * module can be unit-tested with plain Node.
 */
import { createHash } from 'node:crypto';
import { readdir, realpath, stat } from 'node:fs/promises';
import { extname, join } from 'node:path';

/** Audio extensions Chromium can play, mapped to Content-Type values. */
export const AUDIO_MIME = new Map([
  ['.mp3', 'audio/mpeg'],
  ['.m4a', 'audio/mp4'],
  ['.aac', 'audio/aac'],
  ['.flac', 'audio/flac'],
  ['.ogg', 'audio/ogg'],
  ['.oga', 'audio/ogg'],
  ['.opus', 'audio/ogg'],
  ['.wav', 'audio/wav'],
  ['.weba', 'audio/webm'],
  ['.webm', 'audio/webm'],
]);

export const MAX_TRACKS = 500;
export const MAX_DEPTH = 4;

/** Content-Type for a filename; unknown extensions fall back to octet-stream. */
export function contentTypeOf(fileName) {
  return AUDIO_MIME.get(extname(String(fileName)).toLowerCase()) ?? 'application/octet-stream';
}

/**
 * Split "Artist - Title.mp3" into artist and title. Files without a separator use
 * the stem as the title.
 */
export function parseTrackName(fileName) {
  const ext = extname(fileName);
  const stem = fileName.slice(0, fileName.length - ext.length).trim() || fileName;
  const dashes = [' - ', ' – ', ' — ', '－', ' -'];
  for (const sep of dashes) {
    const index = stem.indexOf(sep);
    if (index > 0) {
      const artist = stem.slice(0, index).trim();
      const title = stem.slice(index + sep.length).trim();
      if (artist !== '' && title !== '') return { artist, title };
    }
  }
  return { artist: '', title: stem };
}

/** Stable id derived from the absolute path; the client never needs the path. */
export function trackIdOf(absPath) {
  return createHash('sha1').update(String(absPath)).digest('hex').slice(0, 16);
}

/**
 * Recursively scan the given directories. Missing/unreadable directories are
 * skipped silently; hidden entries and symlinks are not followed.
 * @returns {{ id: string, title: string, artist: string, fileName: string, size: number, absPath: string }[]}
 */
export async function scanDirs(dirs, options = {}) {
  const maxTracks = Number.isInteger(options.maxTracks) ? options.maxTracks : MAX_TRACKS;
  const maxDepth = Number.isInteger(options.maxDepth) ? options.maxDepth : MAX_DEPTH;
  const found = new Map();

  async function walk(dir, depth) {
    if (depth > maxDepth || found.size >= maxTracks) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (found.size >= maxTracks) return;
      if (entry.name.startsWith('.')) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = extname(entry.name).toLowerCase();
      if (!AUDIO_MIME.has(ext)) continue;
      let info;
      try {
        info = await stat(full);
      } catch {
        continue;
      }
      if (!info.isFile() || info.size === 0) continue;
      const id = trackIdOf(full);
      if (found.has(id)) continue;
      const { artist, title } = parseTrackName(entry.name);
      found.set(id, { id, title, artist, fileName: entry.name, size: info.size, absPath: full });
    }
  }

  for (const rawDir of Array.isArray(dirs) ? dirs : []) {
    let root;
    try {
      root = await realpath(rawDir);
      const info = await stat(root);
      if (!info.isDirectory()) continue;
    } catch {
      continue;
    }
    await walk(root, 0);
  }

  return [...found.values()].sort((a, b) => {
    const t = a.title.localeCompare(b.title);
    return t !== 0 ? t : a.fileName.localeCompare(b.fileName);
  });
}

/**
 * Parse a single-range "Range: bytes=..." header.
 * @returns {{ ok: true, start: number, end: number } | { ok: false }}
 */
export function parseRange(header, size) {
  if (typeof header !== 'string') return { ok: false };
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return { ok: false };
  const [, left, right] = match;
  if (left === '' && right === '') return { ok: false };
  if (left === '') {
    const suffix = Number(right);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { ok: false };
    return { ok: true, start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(left);
  if (!Number.isSafeInteger(start) || start < 0 || start >= size) return { ok: false };
  let end = right === '' ? size - 1 : Number(right);
  if (!Number.isSafeInteger(end)) return { ok: false };
  if (end < start) return { ok: false };
  end = Math.min(end, size - 1);
  return { ok: true, start, end };
}

/** Fuzzy track search: exact > prefix > substring in title/artist/file name. */
export function findTrackByQuery(tracks, rawQuery) {
  const query = String(rawQuery ?? '').trim().toLowerCase();
  if (query === '') return null;
  let best = null;
  let bestScore = 0;
  for (const track of tracks) {
    const title = String(track.title ?? '').toLowerCase();
    const artist = String(track.artist ?? '').toLowerCase();
    const file = String(track.fileName ?? '').toLowerCase();
    let score = 0;
    if (title === query) score = 100;
    else if (title.startsWith(query)) score = 85;
    else if (title.includes(query)) score = 70;
    else if (artist === query) score = 65;
    else if (artist.includes(query)) score = 55;
    else if (file.includes(query)) score = 40;
    if (score > bestScore) {
      bestScore = score;
      best = track;
    }
  }
  return best;
}

/** Clamp a volume value to 0..1, falling back when the input is not finite. */
export function clampVolume(value, fallback = 0.8) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(1, Math.max(0, n));
}
