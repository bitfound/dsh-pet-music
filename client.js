/**
 * dsh-pet-music — browser half.
 *
 * Owns the single <audio> element for this page, polls the Host's desired playback
 * state, mirrors it into the audio element, and renders a compact player in the
 * composer dock. Registers three items in dsh-pet's third-party menu ("更多") so the
 * desktop pet can be used to start / skip / pause songs, and makes the pet react
 * with a bubble and a dance when a new song starts.
 */
window.__ModuleLoader__.load({
  id: 'dsh-pet-music',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useCallback, useEffect, useRef, useState, useSyncExternalStore } = React;

    const PREFIX = '/dsh-pet-music';
    const PET_PREFIX = '/dsh-pet-7340';
    const MENU_OWNER = 'dsh-pet-music';
    const CLIENT_ID = Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
    const POLL_MS = 900;
    const REPORT_THROTTLE_MS = 700;

    const DICT = {
      zh: {
        title: '桌宠音乐',
        empty: '桌宠音乐 · 还没在播放',
        noTracks: '还没有歌曲',
        play: '播放',
        pause: '暂停',
        next: '下一首',
        prev: '上一首',
        playlist: '歌单',
        dirs: '音乐目录',
        refresh: '刷新',
        rescan: '重新扫描',
        save: '保存',
        cancel: '取消',
        count: '{n} 首',
        dirsHint: '每行一个目录（绝对路径或 ~ 开头）。保存后会自动扫描，文件加进目录后点「重新扫描」。',
        defaultDir: '默认目录：{dir}',
        noTracksHint: '把 mp3 / flac / m4a / ogg / wav 放进下面的目录，或点「音乐目录」换一个文件夹。',
        autoplayBlocked: '浏览器拦截了自动播放，点播放键开始',
        errorPrefix: '播放出错：',
        playingNow: '正在播放',
        menuPlay: '点歌',
        menuNext: '下一首',
        menuToggle: '暂停/继续',
        petLine1: '来啦～给你放一首《{title}》',
        petLine2: '《{title}》来咯，一起听吧～',
        petLine3: '点歌成功！《{title}》送给你～',
      },
      en: {
        title: 'Pet music',
        empty: 'Pet music · nothing playing',
        noTracks: 'No songs yet',
        play: 'Play',
        pause: 'Pause',
        next: 'Next',
        prev: 'Previous',
        playlist: 'Playlist',
        dirs: 'Music folders',
        refresh: 'Refresh',
        rescan: 'Rescan',
        save: 'Save',
        cancel: 'Cancel',
        count: '{n} tracks',
        dirsHint: 'One folder per line (absolute or starting with ~). Saving rescans automatically; use Rescan after adding files.',
        defaultDir: 'Default folder: {dir}',
        noTracksHint: 'Put mp3 / flac / m4a / ogg / wav files in a folder below, or use Music folders to pick another one.',
        autoplayBlocked: 'Autoplay was blocked — press play to start',
        errorPrefix: 'Playback error: ',
        playingNow: 'Now playing',
        menuPlay: 'Play music',
        menuNext: 'Next track',
        menuToggle: 'Pause / resume',
        petLine1: 'Here you go — playing “{title}”',
        petLine2: '“{title}” is on, let us listen together~',
        petLine3: 'Song request granted: “{title}” for you~',
      },
    };

    /** @type {{ getLocale?: () => { active?: string }, getSnapshot?: () => { active?: string } } | null} */
    let localeService = null;

    function currentLang() {
      try {
        const snapshot = localeService?.getLocale?.() ?? localeService?.getSnapshot?.();
        const active = String(snapshot?.active ?? '');
        if (active !== '') return active.toLowerCase().startsWith('zh') ? 'zh' : 'en';
      } catch {
        /* fall through to browser language */
      }
      return String(navigator.language ?? '').toLowerCase().startsWith('zh') ? 'zh' : 'en';
    }

    function t(key, vars) {
      const dict = DICT[currentLang()] ?? DICT.zh;
      let text = dict[key] ?? DICT.zh[key] ?? key;
      if (vars) {
        for (const [name, value] of Object.entries(vars)) text = text.split('{' + name + '}').join(String(value));
      }
      return text;
    }

    function mountPrefixOf(baseURI) {
      if (!baseURI) return '';
      try {
        const url = new URL(baseURI);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
        return url.pathname.replace(/\/+$/, '');
      } catch {
        return '';
      }
    }

    const MOUNT = mountPrefixOf(typeof document !== 'undefined' ? document.baseURI : '');
    const API = MOUNT + PREFIX;
    const PET_API = MOUNT + PET_PREFIX;

    /**
     * 音频流 base：宿主若已监听独立 loopback 端口（snapshot.streamPort > 0），
     * 媒体请求改走 http://127.0.0.1:<port>/stream —— 该路径为裸 node:http，
     * 不经过 DSH 聚合层（gzip 包装/认证探测），Range/206 交互与本地复刻实验
     * 一致，seek 实测可靠。0 表示宿主端口未就绪，回退 DSH 路由。
     */
    function streamBase(state) {
      const port = Number(state?.streamPort);
      return Number.isFinite(port) && port > 0 ? 'http://127.0.0.1:' + port + '/stream' : API + '/stream';
    }

    function sleep(ms) {
      return new Promise((resolve) => setTimeout(resolve, ms));
    }

    async function apiGet(path) {
      const response = await fetch(API + path, { cache: 'no-store', credentials: 'same-origin' });
      const type = response.headers.get('content-type') ?? '';
      if (!type.includes('json')) throw new Error('HTTP ' + response.status);
      const body = await response.json();
      if (!response.ok) throw new Error(body?.message ?? 'HTTP ' + response.status);
      return body;
    }

    async function apiPost(path, payload) {
      const response = await fetch(API + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store',
        body: JSON.stringify(payload ?? {}),
      });
      const type = response.headers.get('content-type') ?? '';
      if (!type.includes('json')) throw new Error('HTTP ' + response.status);
      const body = await response.json();
      if (!response.ok) throw new Error(body?.message ?? 'HTTP ' + response.status);
      return body;
    }

    function formatTime(seconds) {
      const n = Number(seconds);
      if (!Number.isFinite(n) || n < 0) return '0:00';
      const total = Math.floor(n);
      return Math.floor(total / 60) + ':' + String(total % 60).padStart(2, '0');
    }

    const player = {
      audio: null,
      snapshot: {
        track: null,
        playing: false,
        position: 0,
        duration: 0,
        error: null,
        volume: 0.8,
        listRevision: 0,
        clientReady: false,
      },
      listeners: new Set(),
      revisionSeen: -1,
      listRevisionSeen: -1,
      reactedSeq: -1,
      currentTrackId: null,
      running: false,
      abort: null,
      lastReportAt: 0,
      volumeTimer: null,
      /** 最近一次用户 seek 的目标秒数；用于抵挡媒体元素在重新缓冲时上报的瞬时 0。 */
      seekTarget: null,
      /** 该时刻之前，timeupdate 报出的与目标相差过大的位置一律忽略。 */
      seekGuardUntil: 0,
      /** seek 落到开头时只补救一次，避免死循环。 */
      seekRetried: 0,
      /** 用户正按着进度条拖动：期间快照位置不回写进度条，避免受控滑块被拽回。 */
      seeking: false,
      /** 松手后仍忽略旧位置的时间窗（时间戳），等 seeked 或超时解除。 */
      seekReleaseUntil: 0,
      /** media-fragment 重载的时间戳：重载后首个 seeked 不再当作普通 seek 失败处理。 */
      fragmentReloadAt: 0,
      /** 独立音频端口就绪后只迁移一次 audio.src。 */
      streamBaseMigrated: false,
      /** loopback base 一旦失败就不再尝试（回退 DSH 路由）。 */
      loopbackFailed: false,
      /** seek 诊断日志（最近 12 条），仅内部保留，不再展示。 */
      seekLog: [],

      subscribe(listener) {
        this.listeners.add(listener);
        return () => {
          this.listeners.delete(listener);
        };
      },
      getSnapshot() {
        return this.snapshot;
      },
      emit() {
        for (const listener of [...this.listeners]) {
          try {
            listener(this.snapshot);
          } catch {
            /* a broken subscriber must not break playback */
          }
        }
      },
      set(patch) {
        this.snapshot = { ...this.snapshot, ...patch };
        this.emit();
      },

      ensureAudio() {
        if (this.audio) return this.audio;
        const audio = new Audio();
        audio.preload = 'auto';
        audio.volume = this.snapshot.volume;
        this.audio = audio;
        audio.addEventListener('play', () => {
          this.set({ playing: true, error: null });
          this.report(true);
        });
        audio.addEventListener('pause', () => {
          this.set({ playing: false });
          this.report(true);
        });
        audio.addEventListener('ended', () => {
          void this.onEnded();
        });
        audio.addEventListener('timeupdate', () => {
          const now = Date.now();
          const current = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
          let position = current;
          // Seek 之后媒体元素在重新拉取 Range 期间会短暂报出旧位置（常见是 0），
          // 直接用它会把这个数写回受控进度条，滑块被拽回起点。守卫期内以目标位置为准。
          if (now < this.seekGuardUntil && this.seekTarget !== null) {
            if (Math.abs(current - this.seekTarget) > 1.5) position = this.seekTarget;
            else this.seekGuardUntil = 0;
          }
          // 用户按着进度条拖动、或刚松手还在等新数据：这段时间的快照位置不作为进度条来源，
          // 否则受控 input 的 value 会被回写覆盖，滑块跳回原处。显示改由界面上的草稿位置接管。
          // 只保护 position：duration 仍需正常更新，否则进度条最大值会冻住。
          if (this.seeking || now < this.seekReleaseUntil) {
            this.set({ duration: Number.isFinite(audio.duration) ? audio.duration : this.snapshot.duration });
            return;
          }
          this.set({
            position,
            duration: Number.isFinite(audio.duration) ? audio.duration : this.snapshot.duration,
          });
        });
        audio.addEventListener('seeked', () => {
          const current = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
          const target = this.seekTarget;
          this.logSeek('seeked');
          // fragment 重载落位：直接采纳当前时间，不再进入普通 seek 的补救分支。
          if (this.fragmentReloadAt && Date.now() - this.fragmentReloadAt < 5000) {
            this.fragmentReloadAt = 0;
            this.seekRetried = 0;
            this.seekGuardUntil = 0;
            this.seekTarget = current;
            this.seekReleaseUntil = 0;
            this.set({ position: Number.isFinite(audio.currentTime) ? audio.currentTime : 0 });
            return;
          }
          // seek 落到开头（目标明显偏离）时补救：不采纳 0，重设回目标位置。
          // retry 计数上限 3，防止个别解码器始终拒绝 seek 导致死循环。
          if (target !== null && target > 2 && Math.abs(current - target) > 2) {
            if (this.seekRetried < 3) {
              this.seekRetried += 1;
              window.setTimeout(() => {
                if (this.seekTarget !== target) return;
                try {
                  audio.currentTime = target;
                  this.logSeek('seek-retry', target);
                } catch {
                  /* ignore */
                }
              }, 120);
              return;
            }
            // 普通重试全部失败：媒体元素始终把落点弹回开头。改用 media fragment
            // 重新加载整个流，让浏览器直接从目标时间点开始解码 —— 等效且可靠。
            this.seekRetried = 0;
            this.seekGuardUntil = 0;
            this.seekTarget = target;
            this.logSeek('seek-frag', target);
            const wasPlaying = !audio.paused;
            this.fragmentReloadAt = Date.now();
            audio.src = audio.src.split('#')[0] + '#t=' + target;
            try {
              audio.load();
            } catch {
              /* ignore */
            }
            if (wasPlaying) {
              audio.addEventListener(
                'playing',
                () => {
                  this.seekReleaseUntil = 0;
                  this.report(true);
                },
                { once: true },
              );
              void audio.play().catch(() => {});
            }
            this.seekReleaseUntil = Date.now() + 3000;
            this.set({ position: target });
            return;
          } else {
            this.seekRetried = 0;
            this.seekGuardUntil = 0;
            this.seekTarget = current;
          }
          // seek 已落位：解除松手后的保护窗口，把落位值写回界面。
          this.seekReleaseUntil = 0;
          this.set({ position: Number.isFinite(audio.currentTime) ? audio.currentTime : 0 });
        });
        audio.addEventListener('durationchange', () => {
          this.set({ duration: Number.isFinite(audio.duration) ? audio.duration : 0 });
        });
        audio.addEventListener('error', () => {
          const code = audio.error?.code;
          const error = code ? 'media-error-' + code : 'media-error';
          // 独立端口不可用（CSP 拦截 / 端口失效等）时回退 DSH 路由重载一次。
          if (this.streamBaseMigrated && audio.src.startsWith('http://127.0.0.1:') && !this.loopbackFailed) {
            this.loopbackFailed = true;
            this.streamBaseMigrated = true;
            this.set({ playing: false, error });
            const trackId = this.currentTrackId;
            if (trackId) {
              const fallback = streamBase({ streamPort: 0 }) + '?id=' + encodeURIComponent(trackId);
              audio.src = fallback;
              try {
                audio.load();
              } catch {
                /* ignore */
              }
              void audio.play().catch(() => {});
            }
            return;
          }
          this.set({ playing: false, error });
          this.report(true);
        });
        return audio;
      },

      report(force = false) {
        const audio = this.audio;
        if (!audio) return;
        const now = Date.now();
        if (!force && now - this.lastReportAt < REPORT_THROTTLE_MS) return;
        this.lastReportAt = now;
        const payload = {
          clientId: CLIENT_ID,
          trackId: this.currentTrackId ?? null,
          playing: Boolean(audio.src) && !audio.paused && !audio.ended,
          position: Number.isFinite(audio.currentTime) ? audio.currentTime : 0,
          duration: Number.isFinite(audio.duration) ? audio.duration : 0,
          error: this.snapshot.error ?? null,
        };
        fetch(API + '/report', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          credentials: 'same-origin',
          keepalive: true,
          body: JSON.stringify(payload),
        }).catch(() => {});
      },

      logSeek(event, detail) {
        const audio = this.audio;
        const line =
          Date.now().toString().slice(-6) +
          ' ' +
          event +
          (detail !== undefined ? ' v=' + detail : '') +
          ' target=' +
          (this.seekTarget === null ? 'null' : Math.round(this.seekTarget * 10) / 10) +
          ' cur=' +
          (audio && Number.isFinite(audio.currentTime) ? Math.round(audio.currentTime * 10) / 10 : '?') +
          ' dur=' +
          (audio && Number.isFinite(audio.duration) ? Math.round(audio.duration * 10) / 10 : '?') +
          ' rdy=' +
          (audio ? audio.readyState : '?') +
          ' src=' +
          (audio && audio.src ? audio.src.slice(-24) : 'null') +
          ' err=' +
          (audio && audio.error ? audio.error.code : '0');
        this.seekLog = [...this.seekLog.slice(-11), line];
      },

      async applyDesired(state) {
        const audio = this.ensureAudio();
        const desired = state.desired && typeof state.desired === 'object' ? state.desired : { action: 'idle' };
        const volume = typeof state.volume === 'number' ? state.volume : this.snapshot.volume;
        if (Number.isFinite(volume)) {
          audio.volume = volume;
          if (this.snapshot.volume !== volume) this.set({ volume });
        }
        const track = state.track && typeof state.track === 'object' ? state.track : null;

        if (desired.action === 'play' && track) {
          const trackChanged =
            this.currentTrackId !== track.id ||
            !audio.src ||
            !this.snapshot.track ||
            this.snapshot.track.id !== track.id;
          if (trackChanged) {
            this.currentTrackId = track.id;
            this.seekTarget = null;
            this.seekGuardUntil = 0;
            this.seekRetried = 0;
            this.seeking = false;
            this.seekReleaseUntil = 0;
            this.set({ track, position: 0, duration: 0, error: null });
            audio.src = streamBase(state) + '?id=' + encodeURIComponent(track.id);
            try {
              audio.load();
            } catch {
              /* ignore */
            }
            // 插件重载 / 页面刷新后回到同一首：从宿主记住的位置接着播，而不是从头开始。
            const remembered = Number(state.resumePosition);
            const resumeAt =
              state.resumeTrackId === track.id && Number.isFinite(remembered) ? Math.max(0, remembered) : 0;
            if (resumeAt > 1) {
              const applyResume = () => {
                try {
                  audio.currentTime = resumeAt;
                } catch {
                  /* ignore */
                }
                this.seekTarget = resumeAt;
                this.seekGuardUntil = Date.now() + 2000;
                this.set({ position: resumeAt });
              };
              if (audio.readyState >= 1) applyResume();
              else audio.addEventListener('loadedmetadata', applyResume, { once: true });
            }
          } else if (!this.snapshot.track) {
            this.set({ track });
          }
          // 独立音频端口就绪后的一次性迁移：把仍在 DSH 路由上的播放切换到
          // loopback base，保持当前位置与播放状态。只在未拖动/未 seek 时执行。
          const wantBase = streamBase(state);
          if (
            streamBase({ streamPort: 0 }) !== wantBase &&
            this.audio &&
            this.audio.src &&
            !this.audio.src.startsWith(wantBase) &&
            !this.streamBaseMigrated &&
            !this.seeking &&
            this.seekTarget === null
          ) {
            this.streamBaseMigrated = true;
            const wasPlaying = !this.audio.paused;
            const at = Number.isFinite(this.audio.currentTime) ? this.audio.currentTime : 0;
            this.seekTarget = at;
            this.seekGuardUntil = Date.now() + 2000;
            this.audio.src = wantBase + '?id=' + encodeURIComponent(track.id);
            try {
              this.audio.load();
            } catch {
              /* ignore */
            }
            const resumeMigrated = () => {
              try {
                this.audio.currentTime = at;
              } catch {
                /* ignore */
              }
              this.seekTarget = null;
              this.seekGuardUntil = 0;
            };
            this.audio.addEventListener('loadedmetadata', resumeMigrated, { once: true });
            if (wasPlaying) void this.audio.play().catch(() => {});
          }
          try {
            await audio.play();
            this.set({ playing: true, error: null });
          } catch (error) {
            const name = error && typeof error === 'object' ? error.name : '';
            const message = error && typeof error === 'object' && error.message ? error.message : String(error);
            this.set({
              playing: false,
              error: name === 'NotAllowedError' ? 'autoplay-blocked' : message,
            });
          }
          if (desired.seq !== this.reactedSeq) {
            this.reactedSeq = desired.seq;
            void this.reactToMusic(track, state.petId);
          }
        } else if (desired.action === 'pause') {
          audio.pause();
        } else if (desired.action === 'stop') {
          audio.pause();
          try {
            audio.currentTime = 0;
          } catch {
            /* ignore */
          }
          this.currentTrackId = null;
          this.seekTarget = null;
          this.seekGuardUntil = 0;
          this.seekRetried = 0;
          this.seeking = false;
          this.seekReleaseUntil = 0;
          this.set({ track: null, playing: false, position: 0, duration: 0 });
        }
        this.report(true);
      },

      async pollOnce() {
        const state = await apiGet('/state');
        if (Number.isInteger(state.listRevision) && state.listRevision !== this.listRevisionSeen) {
          this.listRevisionSeen = state.listRevision;
          this.set({ listRevision: state.listRevision });
        }
        if (Number.isInteger(state.revision) && state.revision !== this.revisionSeen) {
          this.revisionSeen = state.revision;
          await this.applyDesired(state);
        }
        if (this.audio && !this.audio.paused) this.report();
      },

      async syncNow() {
        try {
          await this.pollOnce();
        } catch {
          /* host route not ready yet */
        }
      },

      async sendControl(action, extra = {}) {
        const result = await apiPost('/control', { action, source: 'ui', ...extra });
        if (!result || result.ok === false) {
          throw new Error(result && result.message ? result.message : '操作失败');
        }
        if (result && result.ok) {
          if (Number.isInteger(result.revision)) this.revisionSeen = result.revision;
          if (Number.isInteger(result.listRevision)) this.listRevisionSeen = result.listRevision;
          await this.applyDesired(result);
        }
        return result;
      },

      setVolume(value) {
        const audio = this.ensureAudio();
        audio.volume = Math.min(1, Math.max(0, Number(value) || 0));
        this.set({ volume: audio.volume });
        window.clearTimeout(this.volumeTimer);
        this.volumeTimer = window.setTimeout(() => {
          void apiPost('/control', { action: 'volume', source: 'ui', volume: audio.volume }).catch(() => {});
        }, 250);
      },

      seek(seconds) {
        const audio = this.audio;
        if (!audio) return;
        const duration =
          Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : this.snapshot.duration;
        if (duration <= 0) return;
        const target = Math.min(duration, Math.max(0, Number(seconds) || 0));
        this.seekTarget = target;
        this.seekGuardUntil = Date.now() + 2000;
        this.seekRetried = 0;
        // 落位前保持界面显示用户选定的位置（草稿由 UI 持有），这里只负责音频。
        this.seekReleaseUntil = Date.now() + 2000;
        try {
          audio.currentTime = target;
          this.logSeek('seek->', target);
        } catch (error) {
          this.logSeek('seek-ERR', String(error));
        }
        // 立刻把目标位置写进快照：进度条与时间标签不等 timeupdate，避免先跳回旧值。
        this.set({ position: target });
        this.report(true);
      },

      /** 进度条按下：进入拖动状态，之后直到松手都不接受快照位置回写。 */
      beginSeek() {
        this.seeking = true;
      },

      /** 进度条松手：media fragment 重载 —— 从目标时间点重新加载流并继续播放。
       * 直接赋 currentTime 在 DSH 页面里出现"seeked 落位成功但声音没跟上"，
       * fragment 重载是实证能真正跳到目标位置的路径，本机流重载代价 <300ms。 */
      endSeek(seconds) {
        this.seeking = false;
        const audio = this.audio;
        if (!audio || !audio.src) return;
        const duration =
          Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : this.snapshot.duration;
        if (duration <= 0) return;
        const target = Math.min(duration, Math.max(0, Number(seconds) || 0));
        // 目标与当前位置几乎一致时不折腾播放器。
        const current = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
        if (Math.abs(current - target) < 1.5) {
          this.set({ position: target });
          return;
        }
        this.seekTarget = target;
        this.seekGuardUntil = Date.now() + 3000;
        this.seekRetried = 0;
        this.seekReleaseUntil = Date.now() + 3000;
        this.fragmentReloadAt = Date.now();
        const wasPlaying = !audio.paused;
        audio.src = audio.src.split('#')[0] + '#t=' + target;
        try {
          audio.load();
        } catch {
          /* ignore */
        }
        if (wasPlaying) {
          audio.addEventListener(
            'playing',
            () => {
              this.seekReleaseUntil = 0;
              this.seekTarget = null;
              this.report(true);
            },
            { once: true },
          );
          void audio.play().catch(() => {});
        }
        this.set({ position: target });
        this.report(true);
      },

      async onEnded() {
        this.set({ playing: false });
        this.report(true);
        try {
          const result = await apiPost('/control', { action: 'next', source: 'auto' });
          if (result && result.ok) {
            if (Number.isInteger(result.revision)) this.revisionSeen = result.revision;
            await this.applyDesired(result);
          }
        } catch {
          /* play next later if the host is briefly unreachable */
        }
      },

      async reactToMusic(track, petId) {
        if (!track) return;
        let target = typeof petId === 'string' && petId.trim() !== '' ? petId.trim() : 'main';
        let anim = 'none';
        let animReason = '';
        let broadcast = 'skipped';
        let broadcastReason = '';
        try {
          try {
            const petState = await fetch(PET_API + '/state', { cache: 'no-store' }).then((r) => r.json());
            const pets = petState && petState.pets && typeof petState.pets === 'object' ? Object.keys(petState.pets) : [];
            if (!pets.includes(target) && pets.length > 0) target = pets[0];
          } catch {
            /* fall back to the configured id */
          }

          const names = ['轻快摇摆舞', '可爱宅舞', '悠闲哼歌'];
          for (const name of names) {
            const response = await fetch(
              PET_API + '/anim?pet=' + encodeURIComponent(target) + '&surface=any',
              {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ name }),
              },
            );
            const body = await response.json().catch(() => null);
            if (body && body.ok) {
              anim = 'ok';
              break;
            }
            animReason = body && body.reason ? body.reason : 'http-' + response.status;
            // sleeping / locked / pet-not-displayed: do not add a bubble either
            if (body && body.reason && body.reason !== 'unknown-animation') break;
          }

          if (anim === 'ok') {
            const lines = [t('petLine1', { title: track.title }), t('petLine2', { title: track.title }), t('petLine3', { title: track.title })];
            const text = lines[Math.floor(Math.random() * lines.length)];
            const response = await fetch(PET_API + '/broadcast?pet=' + encodeURIComponent(target) + '&surface=any', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ text, duration: 9000, anim: false }),
            });
            const body = await response.json().catch(() => null);
            if (body && body.ok) broadcast = 'ok';
            else broadcastReason = body && body.reason ? body.reason : 'http-' + response.status;
          }
        } catch {
          /* dsh-pet may not be installed: playback still works */
        }
        try {
          await apiPost('/reaction', {
            trackId: track.id,
            pet: target,
            anim,
            animReason,
            broadcast,
            broadcastReason,
          });
        } catch {
          /* diagnostics are optional */
        }
      },

      async registerMenu() {
        try {
          const labels = [t('menuPlay'), t('menuNext'), t('menuToggle')];
          const response = await fetch(PET_API + '/menu/item', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ owner: MENU_OWNER, labels, target: 'both' }),
          });
          const body = await response.json().catch(() => null);
          return Boolean(body && body.ok);
        } catch {
          return false;
        }
      },

      async menuLoop() {
        let registered = false;
        let nextRegisterAt = 0;
        while (this.running) {
          if (!registered) {
            if (Date.now() >= nextRegisterAt) {
              registered = await this.registerMenu();
              nextRegisterAt = Date.now() + 10_000;
            }
            if (!registered) {
              await sleep(1000);
              continue;
            }
          }
          try {
            const response = await fetch(PET_API + '/menu/events?owner=' + encodeURIComponent(MENU_OWNER) + '&wait=7000', {
              cache: 'no-store',
              signal: this.abort?.signal,
            });
            const body = await response.json().catch(() => null);
            if (body && body.ok) {
              const labels = [t('menuPlay'), t('menuNext'), t('menuToggle')];
              for (const [label, clickedPet] of Object.entries(body.events ?? {})) {
                if (!clickedPet) continue;
                const action = label === labels[0] ? 'play' : label === labels[1] ? 'next' : label === labels[2] ? 'toggle' : null;
                if (!action) continue;
                try {
                  const result = await apiPost('/control', { action, source: 'menu', petId: clickedPet });
                  if (result && result.ok) {
                    if (Number.isInteger(result.revision)) this.revisionSeen = result.revision;
                    await this.applyDesired(result);
                  }
                } catch {
                  /* ignore a failed menu action */
                }
              }
              await sleep(150);
            } else if (body && body.reason === 'unknown-owner') {
              registered = false;
              await sleep(200);
            } else {
              await sleep(2500);
            }
          } catch {
            await sleep(2000);
          }
        }
      },

      start() {
        if (this.running) return () => {};
        this.running = true;
        this.abort = new AbortController();
        this.ensureAudio();
        this.set({ clientReady: true });
        const loop = async () => {
          while (this.running) {
            try {
              await this.pollOnce();
            } catch {
              /* host route may not be mounted yet */
            }
            await sleep(POLL_MS);
          }
        };
        void loop();
        void this.menuLoop();
        return () => {
          this.running = false;
          try {
            this.abort?.abort();
          } catch {
            /* ignore */
          }
          try {
            this.audio?.pause();
          } catch {
            /* ignore */
          }
          fetch(PET_API + '/menu/item?owner=' + encodeURIComponent(MENU_OWNER), { method: 'DELETE' }).catch(() => {});
        };
      },
    };

    const CSS = `
.dpm-bar { position: relative; display: flex; align-items: center; gap: 8px; box-sizing: border-box; width: 100%; max-width: 860px; margin: 4px auto 0; padding: 6px 10px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font-size: 12px; line-height: 18px; }
.dpm-tip { position: absolute; left: 10px; bottom: calc(100% + 6px); max-width: min(560px, 80vw); padding: 5px 8px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; background: var(--dsw-alias-bg-overlay); color: var(--dsw-alias-label-primary); font-size: 12px; line-height: 18px; white-space: normal; word-break: break-all; box-shadow: 0 4px 14px rgba(0, 0, 0, .18); pointer-events: none; z-index: 40; }
.dpm-tip[hidden] { display: none; }
.dpm-play { flex: 0 0 auto; width: 30px; height: 30px; border-radius: 50%; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-brand-primary); cursor: pointer; font-size: 15px; line-height: 1; }
.dpm-play:hover { border-color: var(--dsw-alias-brand-primary); }
.dpm-meta { flex: 1 1 160px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dpm-meta .dpm-title { font-weight: 600; color: var(--dsw-alias-label-primary); }
.dpm-meta .dpm-artist { color: var(--dsw-alias-label-secondary); margin-left: 6px; }
.dpm-btn { flex: 0 0 auto; border: 1px solid var(--dsw-alias-border-l1); background: transparent; color: var(--dsw-alias-label-secondary); border-radius: 8px; padding: 3px 7px; font-size: 12px; cursor: pointer; }
.dpm-btn:hover { color: var(--dsw-alias-label-primary); border-color: var(--dsw-alias-border-l2); }
.dpm-btn[disabled] { opacity: .45; cursor: default; }
.dpm-btn[data-open="true"] { color: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); background: var(--dsw-alias-bg-layer-2); }
.dpm-progress { flex: 2 1 140px; min-width: 80px; height: 18px; accent-color: var(--dsw-alias-brand-primary); }
.dpm-time { flex: 0 0 auto; color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }
.dpm-vol { flex: 0 0 auto; width: 72px; height: 18px; accent-color: var(--dsw-alias-brand-primary); }
.dpm-error { flex: 0 1 auto; color: var(--dsw-alias-state-warn-primary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 320px; }
.dpm-panel { box-sizing: border-box; width: 100%; max-width: 860px; min-width: 0; overflow: hidden; margin: 2px auto 0; padding: 8px 10px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); font-size: 12px; }
.dpm-panel-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; color: var(--dsw-alias-label-secondary); margin-bottom: 6px; }
.dpm-track { display: flex; align-items: center; justify-content: space-between; gap: 8px; width: 100%; text-align: left; padding: 4px 6px; border: 0; border-radius: 6px; background: transparent; color: var(--dsw-alias-label-primary); cursor: pointer; font-size: 12px; }
.dpm-track:hover { background: var(--dsw-alias-bg-layer-1); }
.dpm-track[data-active="true"] { color: var(--dsw-alias-brand-primary); font-weight: 600; }
.dpm-track-list { max-height: 220px; overflow: auto; }
.dpm-hint { color: var(--dsw-alias-label-secondary); margin: 4px 0 0; word-break: break-all; }
.dpm-textarea { box-sizing: border-box; width: 100%; min-height: 66px; resize: vertical; margin-top: 4px; padding: 6px 8px; border-radius: 8px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font-size: 12px; font-family: ui-monospace, monospace; }
.dpm-actions { display: flex; align-items: center; gap: 8px; margin-top: 6px; }
.dpm-msg { color: var(--dsw-alias-label-secondary); margin: 4px 0 0; }
.dpm-msg[data-error="true"] { color: var(--dsw-alias-state-error-primary); }
.dpm-root { display: block; }
`;

    function PetMusicBar() {
      const snap = useSyncExternalStore(
        (listener) => player.subscribe(listener),
        () => player.getSnapshot(),
      );
      const [tracks, setTracks] = useState([]);
      const [count, setCount] = useState(0);
      const [dirs, setDirs] = useState([]);
      const [defaultDir, setDefaultDir] = useState('');
      const [showList, setShowList] = useState(false);
      const [showDirs, setShowDirs] = useState(false);
      const [dirsDraft, setDirsDraft] = useState('');
      const [message, setMessage] = useState('');
      const [messageIsError, setMessageIsError] = useState(false);
      const [busy, setBusy] = useState(false);
      /** 拖动进度条期间显示的草稿位置；松手才真正 seek。 */
      const [seekDraft, setSeekDraft] = useState(null);
      const seekDragging = useRef(false);
      /** 与 seekDraft 同步的 ref：兜底 release 在 effect 闭包里，读不到最新 state。 */
      const seekDraftRef = useRef(null);
      /** 悬浮在标题上时显示全名：原生 title 被截断时不出现，这里自己画一个。 */
      const [hoverText, setHoverText] = useState('');
      const seenListRevision = useRef(-1);
      const barRef = useRef(null);
      /** 消息面板自动消失计时器：成功提示 5 秒后自动清除，错误提示保留。 */
      const msgTimerRef = useRef(null);
      const showMessage = useCallback((text, isError) => {
        setMessage(text ?? '');
        setMessageIsError(Boolean(isError));
        if (msgTimerRef.current) clearTimeout(msgTimerRef.current);
        msgTimerRef.current = null;
        if (text && !isError) {
          msgTimerRef.current = setTimeout(() => {
            setMessage('');
            setMessageIsError(false);
            msgTimerRef.current = null;
          }, 5000);
        }
      }, []);
      useEffect(() => () => {
        if (msgTimerRef.current) clearTimeout(msgTimerRef.current);
      }, []);

      // 点面板/播放条以外的区域时自动收起展开的面板；在面板内点歌、改目录不受影响。
      useEffect(() => {
        if (!showList && !showDirs) return undefined;
        const onPointerDown = (event) => {
          if (barRef.current && event.target instanceof Node && barRef.current.contains(event.target)) return;
          setShowList(false);
          setShowDirs(false);
        };
        const onKeyDown = (event) => {
          if (event.key === 'Escape') {
            setShowList(false);
            setShowDirs(false);
          }
        };
        document.addEventListener('pointerdown', onPointerDown, true);
        document.addEventListener('keydown', onKeyDown);
        return () => {
          document.removeEventListener('pointerdown', onPointerDown, true);
          document.removeEventListener('keydown', onKeyDown);
        };
      }, [showList, showDirs]);

      const refreshList = useCallback(async (force = false) => {
        try {
          const data = await apiGet('/list' + (force ? '?force=1' : ''));
          setTracks(Array.isArray(data.tracks) ? data.tracks : []);
          setCount(Number(data.count) || 0);
          setDirs(Array.isArray(data.dirs) ? data.dirs : []);
          setDefaultDir(typeof data.defaultMusicDir === 'string' ? data.defaultMusicDir : '');
        } catch (error) {
          showMessage(t('errorPrefix') + (error instanceof Error ? error.message : String(error)), true);
        }
      }, []);

      useEffect(() => {
        void refreshList();
      }, [refreshList]);

      useEffect(() => {
        if (snap.listRevision !== seenListRevision.current) {
          const first = seenListRevision.current === -1;
          seenListRevision.current = snap.listRevision;
          if (!first) void refreshList();
        }
      }, [snap.listRevision, refreshList]);

      const togglePlay = useCallback(async () => {
        showMessage('', false);
        // Autoplay was blocked: the click itself is a user gesture, so calling play() directly helps.
        if (snap.error === 'autoplay-blocked' && player.audio?.src && player.audio.paused) {
          try {
            await player.audio.play();
            player.set({ playing: true, error: null });
            player.report(true);
            return;
          } catch {
            /* fall through to the normal control path */
          }
        }
        const action = snap.playing ? 'pause' : snap.track ? 'resume' : 'play';
        try {
          await player.sendControl(action);
        } catch (error) {
          showMessage(String(error instanceof Error ? error.message : error), true);
        }
      }, [snap.playing, snap.track, snap.error]);

      const skip = useCallback(async (action) => {
        try {
          await player.sendControl(action);
        } catch (error) {
          showMessage(String(error instanceof Error ? error.message : error), true);
        }
      }, []);

      const playTrack = useCallback(async (trackId) => {
        try {
          await player.sendControl('play', { trackId });
        } catch (error) {
          showMessage(String(error instanceof Error ? error.message : error), true);
        }
      }, []);

      const rescan = useCallback(async () => {
        setBusy(true);
        showMessage('', false);
        try {
          const result = await apiPost('/rescan', {});
          showMessage(result.message ?? '', result.ok === false);
          await refreshList(true);
        } catch (error) {
          showMessage(String(error instanceof Error ? error.message : error), true);
        } finally {
          setBusy(false);
        }
      }, [refreshList]);

      const saveDirs = useCallback(async () => {
        setBusy(true);
        showMessage('', false);
        try {
          const list = dirsDraft
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter((line) => line !== '');
          const result = await apiPost('/settings', { dirs: list });
          if (result.ok === false) {
            showMessage(result.message ?? '保存失败', true);
            return;
          }
          showMessage(result.message ?? '', false);
          if (Array.isArray(result.dirs)) {
            setDirs(result.dirs);
            setDirsDraft(result.dirs.join('\n'));
          }
          seenListRevision.current = -1;
          await refreshList(true);
        } catch (error) {
          showMessage(String(error instanceof Error ? error.message : error), true);
        } finally {
          setBusy(false);
        }
      }, [dirsDraft, refreshList]);

      const track = snap.track;
      const title = track ? track.title : '';
      const artist = track && track.artist ? track.artist : '';
      const duration = Number.isFinite(snap.duration) && snap.duration > 0 ? snap.duration : 0;
      const position = Number.isFinite(snap.position) ? Math.min(snap.position, duration || snap.position) : 0;
      const displayPosition = seekDraft !== null ? seekDraft : position;
      const countText = t('count', { n: count });
      const fullTitle = track ? (artist ? title + ' — ' + artist : title) : '';

      const beginSeek = useCallback(() => {
        seekDragging.current = true;
        setSeekDraft((current) => {
          const next = current === null ? player.getSnapshot().position : current;
          seekDraftRef.current = next;
          return next;
        });
        // 同时告诉播放器：现在开始拖动，快照位置不要回写进度条。
        player.beginSeek();
      }, []);

      const showTip = useCallback((text) => {
        if (text) setHoverText(text);
      }, []);

      const hideTip = useCallback(() => setHoverText(''), []);

      const endSeek = useCallback((value) => {
        seekDragging.current = false;
        seekDraftRef.current = null;
        setSeekDraft(null);
        player.endSeek(Number(value));
      }, []);

      // 兜底：指针在组件外释放且滑块没拿到 capture 时，input 自己的 onPointerUp 不会触发，
      // 这里必须执行真正的 seek（用拖动草稿位置），而不是把显示回退到旧位置。
      useEffect(() => {
        const release = () => {
          if (!seekDragging.current) return;
          seekDragging.current = false;
          const draft = seekDraftRef.current;
          seekDraftRef.current = null;
          setSeekDraft(null);
          if (draft !== null) {
            player.endSeek(Number(draft));
          } else {
            player.seeking = false;
            player.seekReleaseUntil = Date.now() + 1200;
            const audio = player.audio;
            if (audio && Number.isFinite(audio.currentTime)) player.set({ position: audio.currentTime });
          }
        };
        window.addEventListener('pointerup', release);
        window.addEventListener('pointercancel', release);
        window.addEventListener('blur', release);
        return () => {
          window.removeEventListener('pointerup', release);
          window.removeEventListener('pointercancel', release);
          window.removeEventListener('blur', release);
        };
      }, []);

      const barChildren = [
        h(
          'button',
          {
            key: 'play',
            type: 'button',
            className: 'dpm-play',
            'aria-label': snap.playing ? t('pause') : t('play'),
            title: snap.playing ? t('pause') : t('play'),
            onClick: togglePlay,
          },
          snap.playing ? '⏸' : '▶',
        ),
        h(
          'div',
          {
            key: 'meta',
            className: 'dpm-meta',
            title: fullTitle || t('empty'),
            onMouseEnter: () => showTip(fullTitle || t('empty')),
            onMouseLeave: hideTip,
            onFocus: () => showTip(fullTitle || t('empty')),
            onBlur: hideTip,
            tabIndex: track ? 0 : -1,
          },
          track
            ? [
                h('span', { key: 't', className: 'dpm-title' }, title),
                artist ? h('span', { key: 'a', className: 'dpm-artist' }, '— ' + artist) : null,
              ]
            : h('span', { className: 'dpm-artist' }, t('empty')),
        ),
        h(
          'button',
          { key: 'prev', type: 'button', className: 'dpm-btn', 'aria-label': t('prev'), title: t('prev'), onClick: () => void skip('prev') },
          '⏮',
        ),
        h(
          'button',
          { key: 'next', type: 'button', className: 'dpm-btn', 'aria-label': t('next'), title: t('next'), onClick: () => void skip('next') },
          '⏭',
        ),
        h('input', {
          key: 'seek',
          type: 'range',
          className: 'dpm-progress',
          'aria-label': title || t('title'),
          min: 0,
          max: duration > 0 ? duration : 1,
          step: 0.1,
          value: Math.min(displayPosition, duration > 0 ? duration : 1),
          disabled: duration <= 0,
          // 指针捕获：拖到控件外松手时 pointerup 仍派发给滑块，保证 endSeek 真正执行 seek。
          onPointerDown: (event) => {
            beginSeek();
            try {
              event.currentTarget.setPointerCapture(event.pointerId);
            } catch {
              /* 兜底 release 会接住 */
            }
          },
          onPointerUp: (event) => endSeek(event.currentTarget.value),
          onPointerCancel: (event) => endSeek(event.currentTarget.value),
          onKeyDown: (event) => {
            if (event.key.startsWith('Arrow') || event.key === 'Home' || event.key === 'End') beginSeek();
          },
          onKeyUp: (event) => {
            if (event.key.startsWith('Arrow') || event.key === 'Home' || event.key === 'End') {
              endSeek(event.currentTarget.value);
            }
          },
          onBlur: () => {
            if (seekDragging.current) {
              seekDragging.current = false;
              const draft = seekDraftRef.current;
              seekDraftRef.current = null;
              setSeekDraft(null);
              // 焦点丢失（如弹窗抢焦点）且指针路径没走到 endSeek 时也要真正落位。
              if (draft !== null) player.endSeek(Number(draft));
              else player.seeking = false;
            }
          },
          onChange: (event) => {
            const value = Number(event.target.value);
            if (seekDragging.current) {
              seekDraftRef.current = value;
              setSeekDraft(value);
            } else player.seek(value);
          },
        }),
        h('span', { key: 'time', className: 'dpm-time' }, formatTime(displayPosition) + ' / ' + formatTime(duration)),
        h('input', {
          key: 'vol',
          type: 'range',
          className: 'dpm-vol',
          'aria-label': '音量',
          min: 0,
          max: 1,
          step: 0.01,
          value: snap.volume,
          onChange: (event) => player.setVolume(Number(event.target.value)),
        }),
        h(
          'button',
          {
            key: 'list',
            type: 'button',
            className: 'dpm-btn',
            'data-open': showList ? 'true' : 'false',
            'aria-expanded': showList ? 'true' : 'false',
            title: t('playlist'),
            onClick: () => {
              setShowList(!showList);
              setShowDirs(false);
            },
          },
          t('playlist') + (count > 0 ? ' · ' + count : ''),
        ),
        h(
          'button',
          {
            key: 'dirs',
            type: 'button',
            className: 'dpm-btn',
            'data-open': showDirs ? 'true' : 'false',
            'aria-expanded': showDirs ? 'true' : 'false',
            title: t('dirs'),
            onClick: () => {
              setDirsDraft(dirs.join('\n'));
              setShowDirs(!showDirs);
              setShowList(false);
            },
          },
          t('dirs'),
        ),
      ];

      if (snap.error === 'autoplay-blocked') {
        barChildren.push(h('span', { key: 'err', className: 'dpm-error' }, t('autoplayBlocked')));
      } else if (snap.error) {
        barChildren.push(h('span', { key: 'err', className: 'dpm-error', title: snap.error }, t('errorPrefix') + snap.error));
      }

      const panels = [];
      if (showList) {
        panels.push(
          h(
            'div',
            { key: 'list-panel', className: 'dpm-panel' },
            h(
              'div',
              { className: 'dpm-panel-head' },
              h('span', null, t('playlist') + ' · ' + countText),
              h(
                'button',
                { type: 'button', className: 'dpm-btn', disabled: busy, onClick: () => void rescan() },
                t('rescan'),
              ),
            ),
            tracks.length === 0
              ? h(
                  'div',
                  null,
                  h('div', null, t('noTracks')),
                  h('p', { className: 'dpm-hint' }, t('noTracksHint')),
                  defaultDir ? h('p', { className: 'dpm-hint' }, t('defaultDir', { dir: defaultDir })) : null,
                )
              : h(
                  'div',
                  { className: 'dpm-track-list' },
                  tracks.map((item) =>
                    h(
                      'button',
                      {
                        key: item.id,
                        type: 'button',
                        className: 'dpm-track',
                        'data-active': track && track.id === item.id ? 'true' : 'false',
                        title: item.title + (item.artist ? ' — ' + item.artist : ''),
                        onClick: () => void playTrack(item.id),
                      },
                      h('span', null, item.title + (item.artist ? ' — ' + item.artist : '')),
                    ),
                  ),
                ),
          ),
        );
      }
      if (showDirs) {
        panels.push(
          h(
            'div',
            { key: 'dirs-panel', className: 'dpm-panel' },
            h('div', { className: 'dpm-panel-head' }, h('span', null, t('dirs'))),
            h('p', { className: 'dpm-hint' }, t('dirsHint')),
            defaultDir ? h('p', { className: 'dpm-hint' }, t('defaultDir', { dir: defaultDir })) : null,
            h('textarea', {
              className: 'dpm-textarea',
              value: dirsDraft,
              spellCheck: false,
              onChange: (event) => setDirsDraft(event.target.value),
            }),
            h(
              'div',
              { className: 'dpm-actions' },
              h(
                'button',
                { type: 'button', className: 'dpm-btn', disabled: busy, onClick: () => void saveDirs() },
                t('save'),
              ),
              h(
                'button',
                { type: 'button', className: 'dpm-btn', disabled: busy, onClick: () => setShowDirs(false) },
                t('cancel'),
              ),
              h(
                'button',
                { type: 'button', className: 'dpm-btn', disabled: busy, onClick: () => void refreshList(true) },
                t('refresh'),
              ),
            ),
          ),
        );
      }
      if (message) {
        panels.push(h('div', { key: 'msg', className: 'dpm-panel' }, h('p', { className: 'dpm-msg', 'data-error': messageIsError ? 'true' : 'false' }, message)));
      }
      return h(
        React.Fragment,
        null,
        h('style', { key: 'style' }, CSS),
        h(
          'div',
          { className: 'dpm-root', ref: barRef },
          h(
            'div',
            { className: 'dpm-bar' },
            h('div', { className: 'dpm-tip', role: 'tooltip', hidden: hoverText === '' }, hoverText),
            barChildren,
          ),
          panels,
        ),
      );
    }

    function apply(ctx) {
      localeService = ctx.get('locale') ?? null;
      ctx.effect(() => player.start());
      ctx.slots.inject('conversation.composer.dock', () =>
        ctx.slots.register(
          {
            name: 'conversation.composer.dock',
            id: 'dsh-pet-music',
            order: 30,
            label: () => t('title'),
          },
          PetMusicBar,
        ),
      );
    }

    return { apply, inject: ['slots'] };
  },
});
