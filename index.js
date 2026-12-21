/**
 * dsh-pet-music — 桌宠本地音乐播放器（Host 半侧）。
 *
 * 扫描用户配置的音乐目录，提供带 Range 的音频流与一个内存里的「期望播放状态」；
 * 浏览器半侧（client.js）持有真正的 <audio>，轮询这里的状态并同步播放，让同页的其他
 * 插件（包括本插件的 pet_music 工具）也能通过对话点歌。另把「下一首 / 暂停继续 / 点歌」
 * 注册进 dsh-pet 的第三方右键菜单，并在曲目切换时投喂气泡 + 动作。
 *
 * 音频流经两条路径：默认走 DSH Web 路由（PREFIX）；同时另起一个只绑 127.0.0.1 的
 * 独立 HTTP 端口提供相同的 /stream —— 聚合层某些中间件（gzip 包装、认证探测）与
 * 媒体元素的 Range/206 交互存在难以观测的兼容问题，独立端口按裸 node:http 提供
 * 与本地复刻实验完全一致的响应头，seek 实测可靠。控制面（list/state/control/...）
 * 仍走 DSH 路由以保留认证。
 * @module dsh-pet-music
 */
import { createServer as createHttpServer } from 'node:http';
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import {
  clampVolume,
  contentTypeOf,
  findTrackByQuery,
  parseRange,
  scanDirs,
} from './music-core.js';

const PREFIX = '/dsh-pet-music';
const DSH_HOME = (process.env.DSH_HOME || '').trim() || join(homedir(), '.dsh');
const DATA_ROOT = join(DSH_HOME, 'dsh-pet-music');
const SETTINGS_FILE = join(DATA_ROOT, 'settings.json');
const DEFAULT_MUSIC_DIR = join(DATA_ROOT, 'music');
const SYSTEM_MUSIC_DIR = join(homedir(), 'Music');
const README_FILE = join(DEFAULT_MUSIC_DIR, '把歌曲放这里.txt');
const MAX_BODY = 64 * 1024;
const CLIENT_WAIT_MS = 2200;

/** @type {{ dirs: string[] | null, volume: number, petId: string }} */
let settings = { dirs: null, volume: 0.8, petId: 'main' };
/** Row config from cordis.patch.yml (deployment-level extra music dirs). */
let pluginConfig = {};

/** @type {{ tracks: any[], byId: Map<string, any>, at: number, dirty: boolean }} */
let cache = { tracks: [], byId: new Map(), at: 0, dirty: true };
let scanning = null;

const state = {
  revision: 1,
  listRevision: 1,
  seq: 0,
  desired: { action: 'idle', trackId: null, seq: 0 },
  track: null,
  volume: 0.8,
  source: null,
  updatedAt: Date.now(),
  petId: 'main',
  status: null,
  lastReaction: null,
  /** 最近一次上报的播放位置与所属曲目：resume / 重载后从这里接着播。 */
  position: 0,
  positionTrackId: null,
  /** 独立音频流端口的实际监听端口（0 = 未启动）。 */
  streamPort: 0,
};

function loadSettings() {
  try {
    const raw = JSON.parse(readFileSync(SETTINGS_FILE, 'utf8'));
    if (raw && typeof raw === 'object') {
      const dirs =
        Array.isArray(raw.dirs) && raw.dirs.every((item) => typeof item === 'string') ? raw.dirs : null;
      return {
        dirs,
        volume: clampVolume(raw.volume, 0.8),
        petId:
          typeof raw.petId === 'string' && raw.petId.trim() !== '' ? raw.petId.trim() : 'main',
      };
    }
  } catch {
    /* first run or broken file: defaults */
  }
  return { dirs: null, volume: 0.8, petId: 'main' };
}

function saveSettings() {
  mkdirSync(DATA_ROOT, { recursive: true });
  const payload = { volume: settings.volume, petId: settings.petId };
  if (Array.isArray(settings.dirs)) payload.dirs = settings.dirs;
  writeFileSync(SETTINGS_FILE, JSON.stringify(payload, null, 2), 'utf8');
}

function ensureDataRoot() {
  try {
    mkdirSync(DEFAULT_MUSIC_DIR, { recursive: true });
    if (!existsSync(README_FILE)) {
      writeFileSync(
        README_FILE,
        '把 mp3 / flac / m4a / ogg / wav 歌曲放进这个文件夹（子文件夹也会扫描，最多 4 层）。\n' +
          '然后在 DSH 的「桌宠音乐」播放器里点「刷新」，或右键桌宠 → 更多 → 点歌。\n',
        'utf8',
      );
    }
  } catch {
    /* data dir not writable: scanning simply finds nothing */
  }
}

function expandDir(input) {
  let value = String(input ?? '').trim();
  if (value === '') return '';
  if (value === '~') value = homedir();
  else if (value.startsWith('~/') || value.startsWith('~\\')) value = join(homedir(), value.slice(2));
  return isAbsolute(value) ? resolve(value) : resolve(homedir(), value);
}

function configuredDirs() {
  const base = Array.isArray(settings.dirs) ? settings.dirs : [DEFAULT_MUSIC_DIR, SYSTEM_MUSIC_DIR];
  const extra = Array.isArray(pluginConfig.dirs) ? pluginConfig.dirs : [];
  const out = [];
  for (const dir of [...base, ...extra]) {
    if (typeof dir !== 'string' || dir.trim() === '') continue;
    const normalized = expandDir(dir);
    if (normalized !== '' && !out.includes(normalized)) out.push(normalized);
  }
  return out;
}

function publicTrack(track, index) {
  if (!track) return null;
  const out = { id: track.id, title: track.title };
  if (typeof track.artist === 'string' && track.artist !== '') out.artist = track.artist;
  if (Number.isInteger(index)) out.index = index;
  return out;
}

async function listTracks(force = false) {
  if (!force && !cache.dirty && Date.now() - cache.at < 5000) return cache;
  if (scanning) return scanning;
  scanning = (async () => {
    const tracks = await scanDirs(configuredDirs());
    cache = {
      tracks,
      byId: new Map(tracks.map((track) => [track.id, track])),
      at: Date.now(),
      dirty: false,
    };
    return cache;
  })();
  try {
    return await scanning;
  } finally {
    scanning = null;
  }
}

function bumpRevision() {
  state.revision += 1;
  state.updatedAt = Date.now();
}

function snapshot() {
  return {
    revision: state.revision,
    listRevision: state.listRevision,
    /** 独立音频端口：0 表示尚未监听成功。client 据此选择音频流 base。 */
    streamPort: state.streamPort || 0,
    desired: { ...state.desired },
    track: state.track,
    volume: state.volume,
    source: state.source,
    updatedAt: state.updatedAt,
    petId: state.petId,
    status: state.status ? { ...state.status } : null,
    lastReaction: state.lastReaction ? { ...state.lastReaction } : null,
    resumePosition:
      state.positionTrackId && state.desired.trackId === state.positionTrackId ? state.position : 0,
    resumeTrackId: state.positionTrackId,
  };
}

function routeOk(extra) {
  return { ok: true, ...extra, ...snapshot() };
}

function routeFail(reason, message) {
  return { ok: false, reason, message };
}

function pickRandom(tracks) {
  if (tracks.length === 0) return null;
  return tracks[Math.floor(Math.random() * tracks.length)];
}

function beginPlay(track, source) {
  state.desired = { action: 'play', trackId: track.id, seq: ++state.seq };
  state.track = publicTrack(track);
  state.source = source;
  bumpRevision();
  return routeOk({ message: `正在播放《${track.title}》` });
}

/**
 * Apply one control command to the shared desired state.
 * Returns a route-shaped object (also used by the tool).
 */
async function control(raw, source = 'ui') {
  const input = raw && typeof raw === 'object' ? raw : {};
  const action = typeof input.action === 'string' ? input.action.trim().toLowerCase() : '';
  const spec = source || (typeof input.source === 'string' ? input.source : 'ui');

  if (typeof input.petId === 'string' && input.petId.trim() !== '') {
    state.petId = input.petId.trim();
  }

  if (action === 'volume') {
    const value = Number(input.volume);
    if (!Number.isFinite(value)) return routeFail('bad-request', 'volume 必须是 0–1 的数字');
    state.volume = clampVolume(value, state.volume);
    settings.volume = state.volume;
    saveSettings();
    bumpRevision();
    return routeOk({ message: `音量已调到 ${Math.round(state.volume * 100)}%` });
  }

  const cacheNow = await listTracks();
  const tracks = cacheNow.tracks;

  if (['play', 'sing', 'resume', 'toggle', 'next', 'prev'].includes(action) && tracks.length === 0) {
    return routeFail(
      'empty',
      `音乐目录里还没有歌曲。把 mp3 / flac / wav 放进 ${DEFAULT_MUSIC_DIR}（或到播放器里改音乐目录）后再试。`,
    );
  }

  switch (action) {
    case 'play':
    case 'sing': {
      let target = null;
      if (typeof input.trackId === 'string' && input.trackId !== '') {
        target = cacheNow.byId.get(input.trackId) ?? null;
      } else if (Number.isInteger(input.index)) {
        target = tracks[input.index] ?? null;
      } else if (typeof input.query === 'string' && input.query.trim() !== '') {
        target = findTrackByQuery(tracks, input.query);
        if (!target) {
          return routeFail('not-found', `歌单里没有找到和「${input.query.trim()}」匹配的歌曲`);
        }
      } else {
        target =
          (state.desired.trackId ? cacheNow.byId.get(state.desired.trackId) : null) ??
          pickRandom(tracks);
      }
      if (!target) return routeFail('empty', '没有可播放的歌曲');
      return beginPlay(target, spec);
    }
    case 'resume': {
      const target =
        (state.desired.trackId ? cacheNow.byId.get(state.desired.trackId) : null) ??
        pickRandom(tracks);
      if (!target) return routeFail('empty', '没有可播放的歌曲');
      return beginPlay(target, spec);
    }
    case 'pause': {
      if (state.desired.action === 'pause') {
        return routeOk({ message: '音乐已经暂停' });
      }
      if (!state.desired.trackId) return routeOk({ message: '当前没有在播放的歌曲' });
      state.desired = { action: 'pause', trackId: state.desired.trackId, seq: ++state.seq };
      state.source = spec;
      bumpRevision();
      return routeOk({ message: '已暂停' });
    }
    case 'toggle': {
      if (state.status && state.status.playing === true && state.desired.action === 'play') {
        return control({ action: 'pause', petId: input.petId }, spec);
      }
      return control({ action: 'resume', petId: input.petId }, spec);
    }
    case 'next':
    case 'prev': {
      const currentIndex = state.desired.trackId
        ? tracks.findIndex((track) => track.id === state.desired.trackId)
        : -1;
      // Auto-advance after the last track stops instead of looping forever; a manual
      // "next" click still wraps around.
      if (
        action === 'next' &&
        spec === 'auto' &&
        currentIndex === tracks.length - 1
      ) {
        state.desired = {
          action: 'stop',
          trackId: state.desired.trackId,
          seq: ++state.seq,
        };
        state.source = spec;
        bumpRevision();
        return routeOk({ message: '播放列表已播完' });
      }
      let nextIndex;
      if (currentIndex < 0) nextIndex = action === 'next' ? 0 : tracks.length - 1;
      else {
        const delta = action === 'next' ? 1 : -1;
        nextIndex = (currentIndex + delta + tracks.length) % tracks.length;
      }
      return beginPlay(tracks[nextIndex], spec);
    }
    case 'stop': {
      state.desired = {
        action: 'stop',
        trackId: state.desired.trackId,
        seq: ++state.seq,
      };
      state.source = spec;
      bumpRevision();
      return routeOk({ message: '已停止播放' });
    }
    default:
      return routeFail('bad-request', `未知的 action：${action || '(空)'}`);
  }
}

function applyReport(raw) {
  const input = raw && typeof raw === 'object' ? raw : {};
  state.status = {
    clientId: typeof input.clientId === 'string' ? input.clientId.slice(0, 64) : '',
    trackId: typeof input.trackId === 'string' ? input.trackId : null,
    playing: input.playing === true,
    position: Number.isFinite(Number(input.position)) ? Math.max(0, Number(input.position)) : 0,
    duration: Number.isFinite(Number(input.duration)) ? Math.max(0, Number(input.duration)) : 0,
    error: typeof input.error === 'string' && input.error !== '' ? input.error.slice(0, 200) : null,
    updatedAt: Date.now(),
  };
  // 只接受与当前曲目一致的位置：切歌途中旧曲目的上报不能污染新曲目的续播点。
  const trackId = typeof input.trackId === 'string' ? input.trackId : null;
  if (trackId && trackId === state.desired.trackId && Number.isFinite(Number(input.position))) {
    state.positionTrackId = trackId;
    state.position = Math.max(0, Number(input.position));
  }
}

function applyReaction(raw) {
  const input = raw && typeof raw === 'object' ? raw : {};
  state.lastReaction = {
    trackId: typeof input.trackId === 'string' ? input.trackId : null,
    pet: typeof input.pet === 'string' ? input.pet : null,
    anim: typeof input.anim === 'string' ? input.anim.slice(0, 200) : 'none',
    animReason: typeof input.animReason === 'string' ? input.animReason.slice(0, 200) : '',
    broadcast: typeof input.broadcast === 'string' ? input.broadcast.slice(0, 200) : 'none',
    broadcastReason: typeof input.broadcastReason === 'string' ? input.broadcastReason.slice(0, 200) : '',
    updatedAt: Date.now(),
  };
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

/** Wait for the browser side to acknowledge an action via /report. */
async function waitForClient(action, startedAt) {
  const deadline = Date.now() + CLIENT_WAIT_MS;
  while (Date.now() < deadline) {
    const st = state.status;
    if (st && st.updatedAt >= startedAt) {
      const wantId = state.desired.trackId;
      if (st.error) return { status: st, confirmed: false };
      if (['play', 'sing', 'resume', 'next', 'prev'].includes(action)) {
        if (state.desired.action === 'play' && st.playing === true && st.trackId === wantId) {
          return { status: st, confirmed: true };
        }
      } else if (action === 'pause') {
        if (st.playing === false) return { status: st, confirmed: true };
      } else if (action === 'stop') {
        if (st.playing === false) return { status: st, confirmed: true };
      } else if (action === 'toggle') {
        if (st.playing === (state.desired.action === 'play')) return { status: st, confirmed: true };
      }
    }
    await sleep(80);
  }
  return { status: state.status, confirmed: false };
}

async function saveDirs(rawDirs) {
  if (!Array.isArray(rawDirs)) return routeFail('bad-request', 'dirs 必须是字符串数组');
  const next = [];
  for (const item of rawDirs) {
    if (typeof item !== 'string') return routeFail('bad-request', 'dirs 必须是字符串数组');
    if (item.trim() === '') continue;
    const normalized = expandDir(item);
    if (!existsSync(normalized)) {
      return routeFail('bad-dir', `目录不存在：${normalized}`);
    }
    let info;
    try {
      info = statSync(normalized);
    } catch {
      return routeFail('bad-dir', `无法读取目录：${normalized}`);
    }
    if (!info.isDirectory()) return routeFail('bad-dir', `不是目录：${normalized}`);
    if (!next.includes(normalized)) next.push(normalized);
  }
  settings.dirs = next;
  saveSettings();
  cache.dirty = true;
  const refreshed = await listTracks(true);
  state.listRevision += 1;
  return { ok: true, dirs: configuredDirs(), count: refreshed.tracks.length, message: `已保存音乐目录，共 ${refreshed.tracks.length} 首` };
}

function readBody(req) {
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > MAX_BODY) {
        done = true;
        chunks.length = 0;
        reject(Object.assign(new Error('payload too large'), { code: 'too-large' }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!done) resolveBody(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (error) => {
      if (!done) reject(error);
    });
  });
}

function sendJson(res, status, obj) {
  if (res.writableEnded) return;
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.length),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function streamTrack(req, res, url) {
  const id = url.searchParams.get('id') ?? '';
  const cacheNow = await listTracks();
  const track = cacheNow.byId.get(id);
  if (!track) {
    sendJson(res, 404, { ok: false, reason: 'not-found', message: 'unknown track' });
    return;
  }
  let size;
  try {
    size = statSync(track.absPath).size;
  } catch {
    sendJson(res, 404, { ok: false, reason: 'not-found', message: 'track file missing' });
    return;
  }
  const baseHeaders = {
    'Content-Type': contentTypeOf(track.fileName),
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
    'Content-Disposition': 'inline',
  };
  const rangeHeader = req.headers.range;
  if (typeof rangeHeader === 'string' && rangeHeader !== '') {
    const range = parseRange(rangeHeader, size);
    if (!range.ok) {
      res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${size}` });
      res.end();
      return;
    }
    const { start, end } = range;
    res.writeHead(206, {
      ...baseHeaders,
      'Content-Range': `bytes ${start}-${end}/${size}`,
      'Content-Length': String(end - start + 1),
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = createReadStream(track.absPath, { start, end });
    stream.on('error', () => res.destroy());
    stream.pipe(res);
    return;
  }
  res.writeHead(200, { ...baseHeaders, 'Content-Length': String(size) });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  const stream = createReadStream(track.absPath);
  stream.on('error', () => res.destroy());
  stream.pipe(res);
}

async function handleHttp(req, res) {
  const url = new URL(req.url ?? '/', 'http://dsh.local');
  const rest = url.pathname.startsWith(PREFIX) ? url.pathname.slice(PREFIX.length) : url.pathname;
  const method = req.method ?? 'GET';

  if (rest === '/list') {
    if (method !== 'GET') return sendJson(res, 405, routeFail('method-not-allowed', 'method not allowed'));
    const cacheNow = await listTracks(url.searchParams.get('force') === '1');
    return sendJson(res, 200, {
      ok: true,
      tracks: cacheNow.tracks.map((track, index) => publicTrack(track, index)),
      dirs: configuredDirs(),
      count: cacheNow.tracks.length,
      dataRoot: DATA_ROOT,
      defaultMusicDir: DEFAULT_MUSIC_DIR,
      updatedAt: cacheNow.at,
    });
  }

  if (rest === '/stream') {
    if (method !== 'GET' && method !== 'HEAD') {
      return sendJson(res, 405, routeFail('method-not-allowed', 'method not allowed'));
    }
    await streamTrack(req, res, url);
    return;
  }

  if (rest === '/state') {
    if (method !== 'GET') return sendJson(res, 405, routeFail('method-not-allowed', 'method not allowed'));
    return sendJson(res, 200, routeOk({}));
  }

  if (rest === '/control') {
    if (method !== 'POST') return sendJson(res, 405, routeFail('method-not-allowed', 'method not allowed'));
    let parsed;
    try {
      parsed = JSON.parse(await readBody(req));
    } catch (error) {
      if (error && error.code === 'too-large') {
        return sendJson(res, 413, routeFail('payload-too-large', '请求体过大'));
      }
      return sendJson(res, 400, routeFail('invalid-json', 'invalid JSON body'));
    }
    const result = await control(parsed, typeof parsed?.source === 'string' ? parsed.source : 'ui');
    return sendJson(res, 200, result);
  }

  if (rest === '/report') {
    if (method !== 'POST') return sendJson(res, 405, routeFail('method-not-allowed', 'method not allowed'));
    try {
      applyReport(JSON.parse(await readBody(req)));
    } catch {
      return sendJson(res, 400, routeFail('invalid-json', 'invalid JSON body'));
    }
    return sendJson(res, 200, { ok: true });
  }

  if (rest === '/reaction') {
    if (method !== 'POST') return sendJson(res, 405, routeFail('method-not-allowed', 'method not allowed'));
    try {
      applyReaction(JSON.parse(await readBody(req)));
    } catch {
      return sendJson(res, 400, routeFail('invalid-json', 'invalid JSON body'));
    }
    return sendJson(res, 200, { ok: true });
  }

  if (rest === '/settings') {
    if (method === 'GET') {
      return sendJson(res, 200, {
        ok: true,
        dirs: configuredDirs(),
        defaultMusicDir: DEFAULT_MUSIC_DIR,
        volume: state.volume,
        petId: state.petId,
      });
    }
    if (method !== 'POST') return sendJson(res, 405, routeFail('method-not-allowed', 'method not allowed'));
    let parsed;
    try {
      parsed = JSON.parse(await readBody(req));
    } catch {
      return sendJson(res, 400, routeFail('invalid-json', 'invalid JSON body'));
    }
    const input = parsed && typeof parsed === 'object' ? parsed : {};
    if (input.dirs !== undefined) {
      const saved = await saveDirs(input.dirs);
      if (!saved.ok) return sendJson(res, 200, saved);
      settings.volume = state.volume;
      return sendJson(res, 200, saved);
    }
    if (input.volume !== undefined) {
      state.volume = clampVolume(input.volume, state.volume);
      settings.volume = state.volume;
    }
    if (typeof input.petId === 'string' && input.petId.trim() !== '') {
      settings.petId = input.petId.trim();
      state.petId = settings.petId;
    }
    saveSettings();
    bumpRevision();
    const cacheNow = await listTracks();
    return sendJson(res, 200, {
      ok: true,
      message: '设置已保存',
      dirs: configuredDirs(),
      count: cacheNow.tracks.length,
      volume: state.volume,
      petId: state.petId,
    });
  }

  if (rest === '/rescan') {
    if (method !== 'POST') return sendJson(res, 405, routeFail('method-not-allowed', 'method not allowed'));
    const cacheNow = await listTracks(true);
    state.listRevision += 1;
    return sendJson(res, 200, {
      ok: true,
      message: `重新扫描完成，共 ${cacheNow.tracks.length} 首`,
      count: cacheNow.tracks.length,
      tracks: cacheNow.tracks.map((track, index) => publicTrack(track, index)),
      dirs: configuredDirs(),
    });
  }

  return sendJson(res, 404, routeFail('not-found', 'not found'));
}

function describeTrack(track) {
  if (!track) return '';
  return track.artist ? `《${track.title}》— ${track.artist}` : `《${track.title}》`;
}

function toolValue(action, message, extra = {}) {
  const value = { ok: true, action, message };
  if (extra.ok === false) value.ok = false;
  if (extra.track) value.track = extra.track;
  if (extra.tracks) value.tracks = extra.tracks;
  if (Number.isInteger(extra.count)) value.count = extra.count;
  if (typeof extra.playing === 'boolean') value.playing = extra.playing;
  if (typeof extra.position === 'number') value.position = Math.round(extra.position * 10) / 10;
  if (Array.isArray(extra.dirs)) value.dirs = extra.dirs;
  if (typeof extra.clientConfirmed === 'boolean') value.clientConfirmed = extra.clientConfirmed;
  if (typeof extra.status === 'string') value.status = extra.status;
  return value;
}

function renderToolResult(value) {
  if (!value || value.ok === false) return value?.message ?? '操作失败';
  const lines = [value.message ?? ''];
  if (Array.isArray(value.tracks) && value.tracks.length > 0) {
    value.tracks.forEach((track, index) => {
      const label = track.artist ? `${track.title} — ${track.artist}` : track.title;
      lines.push(`${index + 1}. ${label}`);
    });
  }
  if (Array.isArray(value.dirs) && value.dirs.length > 0) lines.push('音乐目录：' + value.dirs.join('；'));
  return lines.filter(Boolean).join('\n');
}

const TRACK_SCHEMA = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    title: { type: 'string' },
    artist: { type: 'string' },
    index: { type: 'integer' },
  },
  required: ['id', 'title'],
};

const musicTool = {
  name: 'pet_music',
  description:
    '控制桌宠鲸鱼娘的本地音乐播放：点歌、暂停/继续、下一首/上一首、停止、查看曲库与状态、设置音乐目录、重新扫描。' +
    '用户说“给鲸鱼娘唱首歌/放首歌/来点音乐/换一首/停一下”时调用；播放的是用户音乐目录里的本地歌曲，' +
    '真正的 AI 人声演唱需要另接音乐生成服务。先用 action=list 查看曲库，再用 query 点歌。',
  parameters: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['play', 'sing', 'pause', 'resume', 'toggle', 'next', 'prev', 'stop', 'status', 'list', 'rescan', 'set_dirs'],
        description: '要执行的动作。sing 等同 play（用户点名要听歌/唱首歌时用）。',
      },
      query: { type: 'string', description: 'play/sing 可选：按歌名、歌手或文件名模糊匹配。' },
      trackId: { type: 'string', description: 'play 可选：已知曲目 id（来自 list）。' },
      index: { type: 'integer', minimum: 0, description: 'play 可选：曲目序号（来自 list，从 0 开始）。' },
      dirs: {
        type: 'array',
        items: { type: 'string' },
        description: 'set_dirs：新的音乐目录列表（绝对路径或 ~ 开头），替换用户配置的目录。',
      },
    },
    required: ['action'],
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        action: { type: 'string' },
        message: { type: 'string' },
        track: TRACK_SCHEMA,
        tracks: { type: 'array', items: TRACK_SCHEMA },
        count: { type: 'integer' },
        playing: { type: 'boolean' },
        position: { type: 'number' },
        dirs: { type: 'array', items: { type: 'string' } },
        clientConfirmed: { type: 'boolean' },
        status: { type: 'string' },
      },
      required: ['ok', 'action', 'message'],
    },
    render: (_args, value) => [{ type: 'text', text: renderToolResult(value) }],
  },
  isConcurrencySafe: () => false,
  async execute(args) {
    const actionRaw = typeof args?.action === 'string' ? args.action.trim().toLowerCase() : 'play';
    const action = actionRaw === 'sing' ? 'play' : actionRaw;

    try {
      if (action === 'list') {
        const cacheNow = await listTracks();
        if (cacheNow.tracks.length === 0) {
          const message =
            `音乐库还是空的。把 mp3 / flac / wav 放进 ${DEFAULT_MUSIC_DIR}，` +
            `或用 action=set_dirs 指定一个已有目录，然后 action=rescan。`;
          return toolValue('list', message, { count: 0, tracks: [], dirs: configuredDirs() });
        }
        const limit = 60;
        const tracks = cacheNow.tracks.slice(0, limit).map((track, index) => publicTrack(track, index));
        const message =
          `共 ${cacheNow.tracks.length} 首` +
          (cacheNow.tracks.length > limit ? `（只列出前 ${limit} 首）` : '') +
          '；用 action=play + query/index 点歌。';
        return toolValue('list', message, { count: cacheNow.tracks.length, tracks, dirs: configuredDirs() });
      }

      if (action === 'status') {
        const cacheNow = await listTracks();
        const st = state.status;
        const fresh = st && Date.now() - st.updatedAt < 10_000;
        const playing = Boolean(fresh && st.playing);
        const track = state.track ?? undefined;
        let message = track
          ? `${playing ? '正在播放' : '当前曲目'}${describeTrack(track)}` +
            (fresh && st.position > 0 ? `，已播到 ${Math.round(st.position)} 秒` : '') +
            (fresh ? '' : '（播放器页面未确认状态）')
          : '当前没有播放中的歌曲。';
        const rx = state.lastReaction;
        if (rx && Date.now() - rx.updatedAt < 30 * 60_000) {
          const ok = rx.anim === 'ok' && rx.broadcast === 'ok';
          message += ok
            ? '；桌宠本轮联动：气泡 + 动作已投递'
            : `；桌宠本轮联动：anim=${rx.anim}${rx.animReason ? '(' + rx.animReason + ')' : ''} ` +
              `broadcast=${rx.broadcast}${rx.broadcastReason ? '(' + rx.broadcastReason + ')' : ''}`;
        }
        return toolValue('status', message, {
          track,
          playing,
          position: fresh ? st.position : 0,
          count: cacheNow.tracks.length,
          dirs: configuredDirs(),
          clientConfirmed: Boolean(fresh),
          status: fresh ? 'live' : 'no-client',
        });
      }

      if (action === 'set_dirs') {
        const saved = await saveDirs(args?.dirs);
        if (!saved.ok) return { ok: false, action: 'set_dirs', message: saved.message };
        return toolValue('set_dirs', saved.message, { count: saved.count, dirs: saved.dirs });
      }

      if (action === 'rescan') {
        const cacheNow = await listTracks(true);
        state.listRevision += 1;
        return toolValue('rescan', `重新扫描完成，共 ${cacheNow.tracks.length} 首`, {
          count: cacheNow.tracks.length,
          dirs: configuredDirs(),
        });
      }

      if (!['play', 'pause', 'resume', 'toggle', 'next', 'prev', 'stop'].includes(action)) {
        return { ok: false, action, message: `未知的 action：${actionRaw || '(空)'}` };
      }

      const startedAt = Date.now();
      const result = await control(
        {
          action: actionRaw,
          query: args?.query,
          trackId: args?.trackId,
          index: args?.index,
          source: 'tool',
        },
        'tool',
      );

      if (!result.ok) return { ok: false, action, message: result.message };

      const expected = actionRaw === 'sing' ? 'play' : actionRaw;
      const waited = await waitForClient(expected, startedAt);
      const st = waited.status;
      const stError = st?.error ?? null;

      let message = '';
      let playing = false;

      if (action === 'play') {
        const track = state.track;
        const confirmed = waited.confirmed;
        playing = confirmed;
        message = `已开始播放${describeTrack(track)}。`;
        if (!confirmed) {
          if (stError === 'autoplay-blocked') {
            message +=
              ' 浏览器拦截了自动播放：请在 DSH 页面上的「桌宠音乐」播放器条里点一下播放。';
          } else if (stError) {
            message += ` 播放器报错：${stError}`;
          } else {
            message += ' 播放器客户端暂未确认（DSH 页面可能没有打开）。';
          }
        }
        return toolValue(actionRaw === 'sing' ? 'sing' : 'play', message, {
          track: state.track,
          playing,
          position: confirmed ? st.position : 0,
          clientConfirmed: confirmed,
          count: (await listTracks()).tracks.length,
          dirs: configuredDirs(),
        });
      }

      if (action === 'pause') {
        playing = false;
        message = waited.confirmed ? '已暂停播放。' : '已发送暂停指令（播放器客户端暂未确认）。';
        return toolValue('pause', message, {
          track: state.track ?? undefined,
          playing,
          clientConfirmed: waited.confirmed,
        });
      }

      if (action === 'resume' || action === 'next' || action === 'prev') {
        const confirmed = waited.confirmed;
        playing = confirmed;
        message =
          (action === 'resume'
            ? `继续播放${describeTrack(state.track)}。`
            : action === 'next'
              ? `下一首：${describeTrack(state.track)}。`
              : `上一首：${describeTrack(state.track)}。`) ||
          '';
        if (!confirmed) message += ' 播放器客户端暂未确认。';
        return toolValue(action, message, {
          track: state.track,
          playing,
          position: confirmed ? st.position : 0,
          clientConfirmed: confirmed,
        });
      }

      if (action === 'toggle') {
        const confirmed = waited.confirmed;
        playing = Boolean(confirmed && state.desired.action === 'play');
        message = playing ? `继续播放${describeTrack(state.track)}。` : '已暂停播放。';
        if (!confirmed) message += ' 播放器客户端暂未确认。';
        return toolValue('toggle', message, {
          track: state.track ?? undefined,
          playing,
          clientConfirmed: confirmed,
        });
      }

      // stop
      message = waited.confirmed ? '已停止播放。' : '已发送停止指令（播放器客户端暂未确认）。';
      return toolValue('stop', message, {
        track: state.track ?? undefined,
        playing: false,
        clientConfirmed: waited.confirmed,
      });
    } catch (error) {
      return {
        ok: false,
        action,
        message: '音乐操作失败：' + (error instanceof Error ? error.message : String(error)),
      };
    }
  },
};

export const inject = ['webServer', 'tools'];

export function apply(ctx, config) {
  pluginConfig = config && typeof config === 'object' ? config : {};
  settings = loadSettings();
  state.volume = settings.volume;
  state.petId = settings.petId;
  ensureDataRoot();

  // 独立音频端口：只绑 loopback，仅提供 /stream（+ HEAD）。绑定失败不致命 ——
  // client 检测 streamPort===0 时回退 DSH 路由的 /stream。
  const audioServer = createHttpServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== '/stream' || (req.method !== 'GET' && req.method !== 'HEAD')) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, reason: 'not-found', message: 'audio stream only' }));
      return;
    }
    void streamTrack(req, res, url).catch(() => {
      if (!res.writableEnded) res.destroy();
    });
  });
  audioServer.on('error', () => {
    state.streamPort = 0;
  });
  ctx.effect(async () => {
    await new Promise((resolveListen) => {
      audioServer.once('error', resolveListen);
      audioServer.listen(0, '127.0.0.1', () => {
        audioServer.off('error', resolveListen);
        state.streamPort = audioServer.address()?.port ?? 0;
        resolveListen();
      });
    });
    return () => {
      state.streamPort = 0;
      try {
        audioServer.close();
      } catch {
        /* ignore */
      }
    };
  });

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'prefix',
      path: PREFIX,
      handler: (req, res) => {
        void handleHttp(req, res).catch(() => {
          if (!res.writableEnded) {
            try {
              sendJson(res, 500, { ok: false, reason: 'internal-error', message: 'dsh-pet-music internal error' });
            } catch {
              /* ignore */
            }
          }
        });
      },
    }),
  );

  ctx.effect(() => ctx.tools.register(musicTool));

  // Warm the library once so the first list/status call is fast; failures are benign.
  void listTracks().catch(() => {});
}
