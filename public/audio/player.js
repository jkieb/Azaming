/* Audio output for the wall display. The app supplies the playback and status callbacks. */

/**
 * The keep-alive tone: 60 Hz at roughly -60 dBFS. Browsers count a stream
 * quieter than about -72 dBFS as silence, so this is above the line that
 * decides whether the tab is "playing audio", and far below anything a person
 * in the room can hear - at 60 Hz most of all, where the ear is least
 * sensitive. One second holds exactly 60 cycles, so the buffer loops seamlessly.
 */
const KEEPALIVE_HZ = 60;
const KEEPALIVE_LEVEL = 0.001;

/**
 * Ticks of a frozen audio clock before the output is treated as dead. Several
 * ticks can share one timestamp when a tab is woken and fires them back to
 * back, so this is deliberately a good ten seconds rather than one reading.
 */
const STALL_TICKS = 10;

/**
 * iOS is its own case throughout: it suspends an AudioContext the moment the
 * screen locks or the browser backgrounds, and it grants no unattended
 * playback the way engagement-based policies elsewhere do. iPadOS reports
 * itself as a Mac, so touch points are what tell them apart.
 */
const isIOS =
  /iP(hone|ad|od)/.test(navigator.platform ?? '') ||
  (/Mac/.test(navigator.platform ?? '') && navigator.maxTouchPoints > 1);

const AUDIO_FILES = { normal: 'audio/adhan.mp3', fajr: 'audio/adhan-fajr.mp3' };

export function createAudioPlayer({ onStatusChange, onPlayed }) {
  return {
    ctx: null,
    /** Which recordings exist on the server, decided without downloading them. */
    available: { normal: false, fajr: false },
    buffers: { normal: null, fajr: null },
    element: new Audio(),
    elementArmed: false,
    armingElement: false,
    silentUrl: null,
    keepAlive: null,
    keepAliveEl: null,
    playback: null,

    get previewing() {
      return this.playback?.preview === true;
    },

    get prayerPlaying() {
      return this.playback?.preview === false;
    },

    /** Last audio-clock reading and how many ticks it has failed to advance. */
    clock: -1,
    stalls: 0,

    /** Opens a context and starts holding it open. Also used to replace a dead one. */
    open() {
      const Ctx = window.AudioContext ?? window.webkitAudioContext;
      if (!Ctx) return;
      this.ctx = new Ctx();
      this.ctx.addEventListener('statechange', onStatusChange);
      this.clock = -1;
      this.stalls = 0;
      this.startKeepAlive();
    },

    /**
     * A tone nobody can hear, running for as long as the app does. It keeps the
     * tab counted as playing audio - which keeps its timers at one a second
     * instead of one a minute, and keeps the browser from freezing it - and it
     * keeps the output device open instead of letting it be torn down and
     * re-acquired around every prayer.
     */
    startKeepAlive() {
      const rate = this.ctx.sampleRate;
      const buffer = this.ctx.createBuffer(1, rate, rate);
      const data = buffer.getChannelData(0);
      for (let i = 0; i < data.length; i += 1) {
        data[i] = Math.sin((2 * Math.PI * KEEPALIVE_HZ * i) / rate) * KEEPALIVE_LEVEL;
      }
      const source = this.ctx.createBufferSource();
      source.buffer = buffer;
      source.loop = true;
      source.connect(this.ctx.destination);
      source.start();
      this.keepAlive = source;
    },

    /**
     * The same idea for iOS, where the Web Audio tone above buys nothing: what
     * iOS keeps alive is a *media session*, so the keep-alive has to be a media
     * element. While one is playing the page keeps its audio session and its
     * claim on the output, instead of being torn down at the first lock screen.
     * The clip is generated rather than shipped, so there is no second asset to
     * keep in step with the recording.
     */
    startElementKeepAlive() {
      if (this.keepAliveEl) return;
      const el = new Audio(quietWavUrl());
      el.loop = true;
      el.volume = 1; // The clip itself is near-silence; see quietWavUrl().
      this.keepAliveEl = el;
    },

    /**
     * Brings sound up - from a gesture, or unprompted on a display that has been
     * through the gate before. The unprompted attempt is worth making where a
     * page that plays sound daily earns the right to do it unasked, or where the
     * display runs as an installed app. iOS grants neither, so there the banner
     * is the plan: it asks for one touch instead of failing silently.
     */
    arm() {
      if (!this.ctx || this.ctx.state === 'closed') this.open();
      this.resume();
      if (isIOS) {
        this.startElementKeepAlive();
        this.keepAliveEl.play().catch(() => {});
      }
      this.armElement();
    },

    /**
     * Safari grants playback per media element. Prime the same element used
     * for both recordings with a WAV containing only zero samples, even on
     * devices where setting the element's volume has no effect.
     */
    async armElement() {
      if (this.elementArmed || this.armingElement || this.playback) return;
      this.armingElement = true;
      this.silentUrl ??= quietWavUrl(0);
      this.element.src = this.silentUrl;
      try {
        await this.element.play();
        // A prayer or preview may have replaced the silent source meanwhile.
        if (this.element.src === this.silentUrl) {
          this.element.pause();
          this.elementArmed = true;
        }
      } catch {
        // Still locked. The banner asks for a gesture.
      } finally {
        this.armingElement = false;
        onStatusChange();
      }
    },

    /**
     * Finds out which recordings exist without downloading them. Nothing is
     * decoded here: the element path needs no decode at all, and the Web Audio
     * fallback decodes only if it is ever actually reached.
     */
    async preload() {
      await Promise.all(
        Object.entries(AUDIO_FILES).map(async ([key, url]) => {
          try {
            const res = await fetch(url, { method: 'HEAD' });
            this.available[key] = res.ok;
          } catch {
            // Offline, or no such recording. Covered by the fallbacks below and
            // reported in the status bar.
          }
        }),
      );
    },

    /**
     * Decodes on demand, for the Web Audio fallback only. The cost of holding
     * the result is the reason the element path goes first, so it is paid at the
     * point it buys something and not before.
     */
    async ensureBuffer(kind) {
      if (this.buffers[kind]) return this.buffers[kind];
      const key = this.available[kind] ? kind : 'normal';
      if (!this.available[key] || !this.ctx) return null;
      try {
        const res = await fetch(AUDIO_FILES[key], { cache: 'force-cache' });
        if (!res.ok) throw new Error(String(res.status));
        this.buffers[kind] = await this.ctx.decodeAudioData(await res.arrayBuffer());
      } catch {
        // Undecodable or gone: the chime below still announces the prayer.
      }
      return this.buffers[kind];
    },

    /**
     * Would a prayer starting right now be heard? Not "did we call start()" -
     * a suspended context accepts sources and plays nothing, and a context left
     * behind by a system sleep does the same while still calling itself running.
     */
    live() {
      if (!this.ctx) return this.elementArmed;
      return this.ctx.state === 'running' && this.stalls < STALL_TICKS;
    },

    /**
     * Run on every tick, before anything can be due. The audio clock is the
     * honest signal: while the keep-alive tone renders it advances, and if it
     * stops while the context still claims to be running then the device is gone
     * and everything started from here on would be silent. That failure used to
     * stay invisible until a prayer passed without a sound, so it is repaired
     * here instead of being discovered there.
     */
    check() {
      if (!this.ctx || this.ctx.state === 'closed') this.open();
      if (isIOS && this.keepAliveEl?.paused) this.keepAliveEl.play().catch(() => {});
      if (!this.ctx) return;

      if (this.ctx.state !== 'running') {
        this.clock = -1;
        this.stalls = 0;
        this.resume();
        return;
      }

      const now = this.ctx.currentTime;
      this.stalls = now > this.clock ? 0 : this.stalls + 1;
      this.clock = now;
      if (this.stalls >= STALL_TICKS) this.recycle();
    },

    resume() {
      try {
        this.ctx?.resume()?.catch?.(() => {});
      } catch {
        // Needs a gesture - the sound banner asks for one.
      }
    },

    /**
     * Replaces a context that is running on paper and dead in fact. Anything
     * already decoded outlives it - an AudioBuffer belongs to no context in
     * particular - so nothing has to be fetched again.
     */
    recycle() {
      const dead = this.ctx;
      this.open();
      try {
        dead.close()?.catch?.(() => {});
      } catch {
        // Already gone; nothing to release.
      }
      if (this.ctx !== dead) this.resume();
    },

    /**
     * Resolves to true only once sound is actually on its way out, through
     * whichever path still works. The element goes first; Web Audio is what
     * catches the case where the element is refused.
     */
    async play(kind, volume, { preview = false, onEnd } = {}) {
      // When a prayer becomes due it takes priority over an ongoing preview.
      if (preview && this.prayerPlaying) return false;
      this.stop();
      const playback = { preview, onEnd, source: null };
      this.playback = playback;
      let started = false;
      try {
        started = await this.playElement(kind, volume, playback);
        if (!started && this.playback === playback) {
          started = await this.playBuffer(kind, volume, playback);
        }
        if (this.playback !== playback) return false;
        if (started) onPlayed();
        return started;
      } catch {
        return false;
      } finally {
        if (!started) this.finish(playback);
      }
    },

    async playElement(kind, volume, playback) {
      const key = this.available[kind] ? kind : 'normal';
      if (!this.available[key]) return false;
      const el = this.element;
      const url = AUDIO_FILES[key];
      try {
        if (el.getAttribute('src') !== url) el.src = url;
        else el.currentTime = 0;
        el.muted = volume === 0;
        el.volume = volume;
        playback.source = el;
        await el.play();
        if (this.playback !== playback) return false;
        this.elementArmed = true;
        el.onended = () => this.finish(playback);
        return true;
      } catch (error) {
        if (this.playback === playback && error.name === 'NotAllowedError') this.elementArmed = false;
        return false;
      }
    },

    async playBuffer(kind, volume, playback) {
      // A blocked resume() can stay pending until the next gesture. The
      // scheduler retries on the next tick within the prayer's catch-up window.
      if (!this.ctx || !this.live()) return false;

      const buffer = await this.ensureBuffer(kind);
      if (this.playback !== playback || !this.live()) return false;
      const gain = this.ctx.createGain();
      gain.gain.value = volume;
      gain.connect(this.ctx.destination);

      if (buffer) {
        const source = this.ctx.createBufferSource();
        source.buffer = buffer;
        source.connect(gain);
        source.start();
        playback.source = source;
      } else {
        playback.source = this.chime(gain);
      }
      playback.source.onended = () => this.finish(playback);
      return true;
    },

    /**
     * Audible stand-in while no recording is installed - so a display that is
     * set up before the audio file exists still announces the prayer instead of
     * failing silently.
     */
    chime(gain) {
      const now = this.ctx.currentTime;
      const osc = this.ctx.createOscillator();
      const env = this.ctx.createGain();
      osc.type = 'sine';
      osc.connect(env);
      env.connect(gain);

      [0, 0.55, 1.1].forEach((offset, i) => {
        osc.frequency.setValueAtTime(i === 1 ? 587.33 : 440, now + offset);
        env.gain.setValueAtTime(0.0001, now + offset);
        env.gain.exponentialRampToValueAtTime(0.5, now + offset + 0.04);
        env.gain.exponentialRampToValueAtTime(0.0001, now + offset + 0.5);
      });

      osc.start(now);
      osc.stop(now + 1.8);
      return osc;
    },

    finish(playback) {
      if (this.playback !== playback) return;
      this.playback = null;
      if (playback.source) playback.source.onended = null;
      playback.onEnd?.();
    },

    stopPreview() {
      if (this.previewing) this.stop();
    },

    stop() {
      const playback = this.playback;
      if (!playback) return;
      const { source } = playback;
      this.finish(playback);
      try {
        if (source === this.element) source.pause();
        else source?.stop();
      } catch {
        // Already finished - nothing to stop.
      }
    },
  };
}

/**
 * One second of PCM as a blob URL. The keep-alive uses a low-level tone,
 * while the audio permission check uses zero samples.
 */
function quietWavUrl(level = KEEPALIVE_LEVEL) {
  const rate = 8000;
  const samples = rate;
  const bytes = new ArrayBuffer(44 + samples * 2);
  const view = new DataView(bytes);
  const ascii = (offset, text) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };

  ascii(0, 'RIFF');
  view.setUint32(4, 36 + samples * 2, true);
  ascii(8, 'WAVEfmt ');
  view.setUint32(16, 16, true); // PCM header length
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true); // bytes per second
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  ascii(36, 'data');
  view.setUint32(40, samples * 2, true);

  const peak = Math.round(32767 * level);
  for (let i = 0; i < samples; i += 1) {
    view.setInt16(44 + i * 2, Math.round(Math.sin((2 * Math.PI * KEEPALIVE_HZ * i) / rate) * peak), true);
  }
  return URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }));
}
