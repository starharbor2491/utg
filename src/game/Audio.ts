/**
 * Procedural Web Audio synthesizer (zero external audio files).
 * Safely degrades to a no-op when Web Audio is unavailable or blocked.
 */
const STORAGE_MUTED = 'utg-audio-muted';
const STORAGE_VOLUME = 'utg-audio-volume';

export class SoundEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private noiseBuffer: AudioBuffer | null = null;
  private _muted = false;
  private _volume = 0.65;
  private unlocked = false;

  // Per-event rate limiters (seconds in ctx.currentTime) to keep salvos/MG bursts clean
  private lastMgAt = -1;
  private lastCannonAt = -1;
  private lastRocketAt = -1;
  private lastExplosionAt = -1;
  private lastHitAt = -1;
  private lastSeekerAt = -1;
  private lastRwrAt = -1;
  private rwrToggle = false;

  constructor() {
    try {
      const m = localStorage.getItem(STORAGE_MUTED);
      if (m === '1' || m === 'true') this._muted = true;
      const v = Number(localStorage.getItem(STORAGE_VOLUME));
      if (Number.isFinite(v) && v >= 0 && v <= 1) this._volume = v;
    } catch {
      /* localStorage may be unavailable */
    }
  }

  public get muted(): boolean {
    return this._muted;
  }

  public get volume(): number {
    return this._volume;
  }

  public setMuted(muted: boolean): void {
    this._muted = Boolean(muted);
    this._syncMasterGain();
    try {
      localStorage.setItem(STORAGE_MUTED, this._muted ? '1' : '0');
    } catch {
      /* ignore */
    }
  }

  public setVolume(vol: number): void {
    this._volume = Math.max(0, Math.min(1, Number.isFinite(vol) ? vol : 0.65));
    this._syncMasterGain();
    try {
      localStorage.setItem(STORAGE_VOLUME, this._volume.toFixed(2));
    } catch {
      /* ignore */
    }
  }

  /** Must be called from a user gesture (click / keydown) to unlock browser AudioContext. */
  public unlock(): void {
    if (this.unlocked && this.ctx && this.ctx.state === 'running') return;
    try {
      if (!this.ctx) {
        const AudioCtx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (!AudioCtx) return;
        this.ctx = new AudioCtx();
        this.masterGain = this.ctx.createGain();
        this.masterGain.connect(this.ctx.destination);
        this._syncMasterGain();
        this._buildNoiseBuffer();
      }
      if (this.ctx.state === 'suspended') {
        void this.ctx.resume().catch(() => {});
      }
      this.unlocked = true;
    } catch {
      this.ctx = null;
      this.masterGain = null;
    }
  }

  private _syncMasterGain(): void {
    if (!this.ctx || !this.masterGain) return;
    const g = this._muted ? 0 : this._volume * 0.55;
    this.masterGain.gain.setTargetAtTime(g, this.ctx.currentTime, 0.015);
  }

  private _buildNoiseBuffer(): void {
    if (!this.ctx) return;
    const len = Math.floor(this.ctx.sampleRate * 1.5);
    const buf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
    const ch = buf.getChannelData(0);
    let seed = 0x9e3779b9;
    for (let i = 0; i < len; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      ch[i] = (seed / 2147483648) - 1;
    }
    this.noiseBuffer = buf;
  }

  private _ready(): AudioContext | null {
    if (this._muted || this._volume <= 0.001 || !this.ctx || !this.masterGain) return null;
    if (this.ctx.state !== 'running') return null;
    return this.ctx;
  }

  private _distGain(distMeters: number, refDist: number, maxDist: number): number {
    if (distMeters >= maxDist) return 0;
    if (distMeters <= refDist) return 1;
    const t = (distMeters - refDist) / Math.max(1, maxDist - refDist);
    return Math.max(0, (1 - t) * (1 - t));
  }

  /** Main cannon boom + breech thump. */
  public playCannon(heavy = false, distMeters = 0): void {
    const ctx = this._ready();
    if (!ctx || !this.masterGain) return;
    const now = ctx.currentTime;
    if (now - this.lastCannonAt < 0.045) return;
    const atten = this._distGain(distMeters, 18, 520);
    if (atten <= 0.02) return;
    this.lastCannonAt = now;

    // 1. Sub-bass boom pitch drop
    const osc = ctx.createOscillator();
    const oscGain = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(heavy ? 105 : 132, now);
    osc.frequency.exponentialRampToValueAtTime(heavy ? 24 : 30, now + (heavy ? 0.38 : 0.28));
    oscGain.gain.setValueAtTime(0.58 * atten, now);
    oscGain.gain.exponentialRampToValueAtTime(0.001, now + (heavy ? 0.42 : 0.32));
    osc.connect(oscGain).connect(this.masterGain);
    osc.start(now);
    osc.stop(now + (heavy ? 0.44 : 0.34));

    // 2. Breech mechanical thump
    const breech = ctx.createOscillator();
    const bGain = ctx.createGain();
    breech.type = 'sine';
    breech.frequency.setValueAtTime(heavy ? 190 : 240, now + 0.015);
    breech.frequency.exponentialRampToValueAtTime(58, now + 0.14);
    bGain.gain.setValueAtTime(0.32 * atten, now + 0.015);
    bGain.gain.exponentialRampToValueAtTime(0.001, now + 0.16);
    breech.connect(bGain).connect(this.masterGain);
    breech.start(now + 0.015);
    breech.stop(now + 0.17);

    // 3. Filtered blast crack noise
    if (this.noiseBuffer) {
      const noise = ctx.createBufferSource();
      noise.buffer = this.noiseBuffer;
      const filter = ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.setValueAtTime(heavy ? 1350 : 1750, now);
      filter.frequency.exponentialRampToValueAtTime(160, now + (heavy ? 0.45 : 0.34));
      const nGain = ctx.createGain();
      nGain.gain.setValueAtTime(0.52 * atten, now);
      nGain.gain.exponentialRampToValueAtTime(0.001, now + (heavy ? 0.48 : 0.36));
      noise.connect(filter).connect(nGain).connect(this.masterGain);
      noise.start(now, Math.random() * 0.5, heavy ? 0.5 : 0.38);
    }
  }

  /** Autocannon / MG pitch-jittered percussion. */
  public playMG(caliber: 'light' | 'auto' | 'vulcan' = 'light', distMeters = 0): void {
    const ctx = this._ready();
    if (!ctx || !this.masterGain) return;
    const now = ctx.currentTime;
    const minGap = caliber === 'vulcan' ? 0.036 : caliber === 'auto' ? 0.055 : 0.048;
    if (now - this.lastMgAt < minGap) return;
    const atten = this._distGain(distMeters, 14, 340);
    if (atten <= 0.02) return;
    this.lastMgAt = now;

    const jitter = 0.92 + Math.random() * 0.16;
    const baseFreq = caliber === 'auto' ? 185 : caliber === 'vulcan' ? 320 : 250;
    const dur = caliber === 'auto' ? 0.095 : 0.058;

    const osc = ctx.createOscillator();
    const oGain = ctx.createGain();
    osc.type = caliber === 'vulcan' ? 'sawtooth' : 'square';
    osc.frequency.setValueAtTime(baseFreq * jitter, now);
    osc.frequency.exponentialRampToValueAtTime(52 * jitter, now + dur);
    oGain.gain.setValueAtTime((caliber === 'auto' ? 0.24 : 0.14) * atten, now);
    oGain.gain.exponentialRampToValueAtTime(0.001, now + dur);
    osc.connect(oGain).connect(this.masterGain);
    osc.start(now);
    osc.stop(now + dur + 0.01);

    if (this.noiseBuffer) {
      const noise = ctx.createBufferSource();
      noise.buffer = this.noiseBuffer;
      const filter = ctx.createBiquadFilter();
      filter.type = 'bandpass';
      filter.frequency.setValueAtTime((caliber === 'auto' ? 1100 : 1850) * jitter, now);
      filter.Q.value = 1.2;
      const nGain = ctx.createGain();
      nGain.gain.setValueAtTime((caliber === 'auto' ? 0.28 : 0.16) * atten, now);
      nGain.gain.exponentialRampToValueAtTime(0.001, now + dur);
      noise.connect(filter).connect(nGain).connect(this.masterGain);
      noise.start(now, Math.random() * 0.9, dur + 0.01);
    }
  }

  /** Rocket / guided missile ignition whoosh. */
  public playRocket(distMeters = 0): void {
    const ctx = this._ready();
    if (!ctx || !this.masterGain || !this.noiseBuffer) return;
    const now = ctx.currentTime;
    if (now - this.lastRocketAt < 0.06) return;
    const atten = this._distGain(distMeters, 20, 480);
    if (atten <= 0.02) return;
    this.lastRocketAt = now;

    const noise = ctx.createBufferSource();
    noise.buffer = this.noiseBuffer;
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 1.4;
    bp.frequency.setValueAtTime(420, now);
    bp.frequency.exponentialRampToValueAtTime(1650, now + 0.08);
    bp.frequency.exponentialRampToValueAtTime(340, now + 0.42);
    const nGain = ctx.createGain();
    nGain.gain.setValueAtTime(0.02, now);
    nGain.gain.linearRampToValueAtTime(0.42 * atten, now + 0.045);
    nGain.gain.exponentialRampToValueAtTime(0.001, now + 0.44);
    noise.connect(bp).connect(nGain).connect(this.masterGain);
    noise.start(now, Math.random() * 0.7, 0.46);

    const osc = ctx.createOscillator();
    const oGain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(140, now);
    osc.frequency.exponentialRampToValueAtTime(52, now + 0.25);
    oGain.gain.setValueAtTime(0.22 * atten, now);
    oGain.gain.exponentialRampToValueAtTime(0.001, now + 0.26);
    osc.connect(oGain).connect(this.masterGain);
    osc.start(now);
    osc.stop(now + 0.28);
  }

  /** Metallic ricochet ping. */
  public playRicochet(): void {
    const ctx = this._ready();
    if (!ctx || !this.masterGain) return;
    const now = ctx.currentTime;
    if (now - this.lastHitAt < 0.05) return;
    this.lastHitAt = now;

    const jitter = 0.9 + Math.random() * 0.22;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(1750 * jitter, now);
    osc.frequency.exponentialRampToValueAtTime(2850 * jitter, now + 0.04);
    osc.frequency.exponentialRampToValueAtTime(1080 * jitter, now + 0.26);
    gain.gain.setValueAtTime(0.26, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.28);
    osc.connect(gain).connect(this.masterGain);
    osc.start(now);
    osc.stop(now + 0.29);
  }

  /** Armor penetration crunch (or blunt non-pen clang). */
  public playPenetration(killed = false): void {
    const ctx = this._ready();
    if (!ctx || !this.masterGain) return;
    const now = ctx.currentTime;
    if (now - this.lastHitAt < 0.04) return;
    this.lastHitAt = now;

    // Punchy metallic crunch
    const osc = ctx.createOscillator();
    const oGain = ctx.createGain();
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(killed ? 420 : 340, now);
    osc.frequency.exponentialRampToValueAtTime(68, now + 0.16);
    oGain.gain.setValueAtTime(killed ? 0.34 : 0.24, now);
    oGain.gain.exponentialRampToValueAtTime(0.001, now + 0.18);
    osc.connect(oGain).connect(this.masterGain);
    osc.start(now);
    osc.stop(now + 0.19);

    if (this.noiseBuffer) {
      const noise = ctx.createBufferSource();
      noise.buffer = this.noiseBuffer;
      const hp = ctx.createBiquadFilter();
      hp.type = 'bandpass';
      hp.frequency.setValueAtTime(1500, now);
      hp.Q.value = 1.8;
      const nGain = ctx.createGain();
      nGain.gain.setValueAtTime(0.28, now);
      nGain.gain.exponentialRampToValueAtTime(0.001, now + 0.14);
      noise.connect(hp).connect(nGain).connect(this.masterGain);
      noise.start(now, Math.random() * 0.8, 0.16);
    }

    if (killed) {
      // Crisp kill confirmation chime
      const chime = ctx.createOscillator();
      const cGain = ctx.createGain();
      chime.type = 'sine';
      chime.frequency.setValueAtTime(660, now + 0.04);
      chime.frequency.setValueAtTime(990, now + 0.11);
      cGain.gain.setValueAtTime(0.18, now + 0.04);
      cGain.gain.exponentialRampToValueAtTime(0.001, now + 0.28);
      chime.connect(cGain).connect(this.masterGain);
      chime.start(now + 0.04);
      chime.stop(now + 0.3);
    }
  }

  /** Distance-attenuated explosion boom. */
  public playExplosion(scale = 1, distMeters = 0): void {
    const ctx = this._ready();
    if (!ctx || !this.masterGain) return;
    const now = ctx.currentTime;
    if (now - this.lastExplosionAt < 0.07) return;
    const atten = this._distGain(distMeters, 28, 680) * Math.min(1.25, Math.max(0.45, scale));
    if (atten <= 0.025) return;
    this.lastExplosionAt = now;

    const dur = Math.min(0.85, 0.42 + scale * 0.22);
    const osc = ctx.createOscillator();
    const oGain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(84, now);
    osc.frequency.exponentialRampToValueAtTime(20, now + dur);
    oGain.gain.setValueAtTime(0.55 * atten, now);
    oGain.gain.exponentialRampToValueAtTime(0.001, now + dur);
    osc.connect(oGain).connect(this.masterGain);
    osc.start(now);
    osc.stop(now + dur + 0.02);

    if (this.noiseBuffer) {
      const noise = ctx.createBufferSource();
      noise.buffer = this.noiseBuffer;
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.setValueAtTime(950, now);
      lp.frequency.exponentialRampToValueAtTime(110, now + dur);
      const nGain = ctx.createGain();
      nGain.gain.setValueAtTime(0.48 * atten, now);
      nGain.gain.exponentialRampToValueAtTime(0.001, now + dur);
      noise.connect(lp).connect(nGain).connect(this.masterGain);
      noise.start(now, Math.random() * 0.4, dur + 0.02);
    }
  }

  /** Countermeasure flare pop + hiss. */
  public playFlare(): void {
    const ctx = this._ready();
    if (!ctx || !this.masterGain) return;
    const now = ctx.currentTime;

    const pop = ctx.createOscillator();
    const pGain = ctx.createGain();
    pop.type = 'triangle';
    pop.frequency.setValueAtTime(520, now);
    pop.frequency.exponentialRampToValueAtTime(140, now + 0.05);
    pGain.gain.setValueAtTime(0.28, now);
    pGain.gain.exponentialRampToValueAtTime(0.001, now + 0.06);
    pop.connect(pGain).connect(this.masterGain);
    pop.start(now);
    pop.stop(now + 0.07);

    if (this.noiseBuffer) {
      const noise = ctx.createBufferSource();
      noise.buffer = this.noiseBuffer;
      const hp = ctx.createBiquadFilter();
      hp.type = 'highpass';
      hp.frequency.setValueAtTime(2600, now);
      const nGain = ctx.createGain();
      nGain.gain.setValueAtTime(0.18, now + 0.02);
      nGain.gain.exponentialRampToValueAtTime(0.001, now + 0.42);
      noise.connect(hp).connect(nGain).connect(this.masterGain);
      noise.start(now + 0.02, Math.random() * 0.6, 0.42);
    }
  }

  /** Seeker lock acquisition beep / solid lock tone (internally cadence-throttled). */
  public updateSeekerTone(active: boolean, locked: boolean, progress: number): void {
    if (!active || progress <= 0.03) return;
    const ctx = this._ready();
    if (!ctx || !this.masterGain) return;
    const now = ctx.currentTime;
    const interval = locked ? 0.14 : Math.max(0.14, 0.34 - progress * 0.18);
    if (now - this.lastSeekerAt < interval) return;
    this.lastSeekerAt = now;

    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    const freq = locked ? 1480 : 780 + progress * 280;
    const len = locked ? 0.12 : 0.065;
    osc.frequency.setValueAtTime(freq, now);
    gain.gain.setValueAtTime(locked ? 0.11 : 0.075, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + len);
    osc.connect(gain).connect(this.masterGain);
    osc.start(now);
    osc.stop(now + len + 0.01);
  }

  /** RWR incoming guided missile warning tone (cadence-throttled). */
  public updateRwrWarning(active: boolean): void {
    if (!active) return;
    const ctx = this._ready();
    if (!ctx || !this.masterGain) return;
    const now = ctx.currentTime;
    if (now - this.lastRwrAt < 0.24) return;
    this.lastRwrAt = now;
    this.rwrToggle = !this.rwrToggle;

    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'square';
    osc.frequency.setValueAtTime(this.rwrToggle ? 1120 : 1460, now);
    gain.gain.setValueAtTime(0.085, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.14);
    osc.connect(gain).connect(this.masterGain);
    osc.start(now);
    osc.stop(now + 0.15);
  }

  /** Subtle UI button click. */
  public playUiClick(): void {
    const ctx = this._ready();
    if (!ctx || !this.masterGain) return;
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(1250, now);
    osc.frequency.exponentialRampToValueAtTime(520, now + 0.02);
    gain.gain.setValueAtTime(0.07, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.024);
    osc.connect(gain).connect(this.masterGain);
    osc.start(now);
    osc.stop(now + 0.026);
  }
}
