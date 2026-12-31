/**
 * Responsabilità unica (SRP): generare la colonna sonora ambientale procedurale
 * di ZenXR in sottofondo (accordatura 432 Hz), ispirata a `misc/music.html` e
 * ottimizzata per Meta Quest 3:
 * - Pre-rendering offline (`OfflineAudioContext`) una tantum della campana
 *   tibetana (mono 12 s) e della voce Pad stereo loopabile seamless (8 s).
 * - Progressioni di accordi a 4 voci con crossfade morbido (3.5 s / 4.5 s),
 *   filtro lowpass condiviso con LFO respirante e stereo feedback delay leggero.
 * - Campane tibetane generative (catena di Markov) su 3 panner orbitali
 *   `equalpower` centrati sull'ascoltatore (basso costo CPU su Quest 3).
 * - Drone binaurale L/R dosabile e 4 preset pronti all'uso.
 *
 * Condivide l'`AudioContext`, il master gain (volume/mute) e il soft limiter
 * di `AudioManager`, senza interferire con gli effetti sonori interattivi.
 */
import * as THREE from 'three';

// Accordatura 432 Hz unificata tra Pad, Campane e Binaurale
const NOTES_432 = {
  A2: 108.00,
  C3: 128.43,
  D3: 144.16,
  E3: 161.82,
  F3: 171.44,
  G3: 192.43,
  A3: 216.00,
  B3: 242.45,
  C4: 256.87,
  D4: 288.33,
  E4: 323.63,
  F4: 342.88,
  G4: 384.87,
  A4: 432.00,
  B4: 484.90,
};

const PROGRESSIONS = {
  giardino: {
    name: 'Giardino Zen',
    chords: [
      { name: 'Cmaj9', freqs: [NOTES_432.C3, NOTES_432.G3, NOTES_432.B3, NOTES_432.D4] },
      { name: 'Am9',   freqs: [NOTES_432.A2, NOTES_432.E3, NOTES_432.G3, NOTES_432.B3] },
      { name: 'Fmaj7', freqs: [NOTES_432.F3, NOTES_432.A3, NOTES_432.C4, NOTES_432.E4] },
      { name: 'G6',    freqs: [NOTES_432.D3, NOTES_432.G3, NOTES_432.B3, NOTES_432.E4] },
    ],
  },
  alba: {
    name: 'Alba Lidia',
    chords: [
      { name: 'Cmaj7', freqs: [NOTES_432.C3, NOTES_432.G3, NOTES_432.B3, NOTES_432.E4] },
      { name: 'D6/C',  freqs: [NOTES_432.C3, NOTES_432.F3 * 1.05946, NOTES_432.A3, NOTES_432.D4] },
      { name: 'Em9',   freqs: [NOTES_432.E3, NOTES_432.G3, NOTES_432.B3, NOTES_432.D4] },
      { name: 'Gsus4', freqs: [NOTES_432.D3, NOTES_432.G3, NOTES_432.C4, NOTES_432.D4] },
    ],
  },
  notte: {
    name: 'Notte & Lanterne',
    chords: [
      { name: 'Am9',      freqs: [NOTES_432.A2, NOTES_432.E3, NOTES_432.B3, NOTES_432.C4] },
      { name: 'Fmaj7#11', freqs: [NOTES_432.F3, NOTES_432.A3, NOTES_432.B3, NOTES_432.E4] },
      { name: 'Dm9',      freqs: [NOTES_432.D3, NOTES_432.F3, NOTES_432.A3, NOTES_432.E4] },
      { name: 'Em7',      freqs: [NOTES_432.E3, NOTES_432.G3, NOTES_432.B3, NOTES_432.D4] },
    ],
  },
};

export const MUSIC_PRESET_LABELS = {
  'Giardino Mattutino': 'mattino',
  'Meditazione Theta': 'theta',
  'Sera & Lanterne': 'sera',
  'Solo Pad + Campane': 'soloPadBells',
};

export const MUSIC_PRESETS = {
  mattino: {
    progression: 'giardino',
    chordDuration: 12,
    padCutoff: 1050,
    padSpace: 0.35,
    padVol: 0.45,
    bellDensity: 1.1,
    bellVol: 0.65,
    carrier: 128.4,
    binauralDiff: 8.5,
    binauralVol: 0.03,
  },
  theta: {
    progression: 'notte',
    chordDuration: 16,
    padCutoff: 780,
    padSpace: 0.45,
    padVol: 0.42,
    bellDensity: 1.8,
    bellVol: 0.55,
    carrier: 136.1,
    binauralDiff: 4.5,
    binauralVol: 0.06,
  },
  sera: {
    progression: 'notte',
    chordDuration: 15,
    padCutoff: 680,
    padSpace: 0.50,
    padVol: 0.48,
    bellDensity: 1.5,
    bellVol: 0.60,
    carrier: 128.4,
    binauralDiff: 3.2,
    binauralVol: 0.04,
  },
  soloPadBells: {
    progression: 'alba',
    chordDuration: 14,
    padCutoff: 1200,
    padSpace: 0.40,
    padVol: 0.50,
    bellDensity: 1.0,
    bellVol: 0.70,
    carrier: 128.4,
    binauralDiff: 4.5,
    binauralVol: 0.00,
  },
};

const BELL_PHASES = [11.0, 13.0, 17.0];
const MAX_ACTIVE_BELLS = 6;

class ZenMarkovChain {
  constructor() {
    this.scale = [256.87, 288.33, 323.63, 384.87, 432.0];
    this.matrix = [
      [0.1, 0.25, 0.4, 0.8, 1.0],
      [0.2, 0.3,  0.5, 0.8, 1.0],
      [0.2, 0.3,  0.4, 0.7, 1.0],
      [0.4, 0.55, 0.7, 0.8, 1.0],
      [0.3, 0.5,  0.8, 0.9, 1.0],
    ];
    this.state = 0;
  }

  getNextFreq() {
    const r = Math.random();
    const probs = this.matrix[this.state];
    for (let i = 0; i < probs.length; i++) {
      if (r < probs[i]) {
        this.state = i;
        break;
      }
    }
    // Bias verso ottave calde (0.5x e 1x) per resa morbida su Quest 3
    const oRand = Math.random();
    let octaveShift = 1.0;
    if (oRand < 0.40) octaveShift = 0.5;
    else if (oRand >= 0.85) octaveShift = 2.0;

    return this.scale[this.state] * octaveShift;
  }
}

/**
 * Pre-renderizza una campana tibetana mono da 12s (base 250 Hz).
 */
async function bakeTibetanBowl(sampleRate) {
  const duration = 12.0;
  const baseFreq = 250;
  const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const offlineCtx = new OfflineCtx(1, Math.floor(sampleRate * duration), sampleRate);

  const ratios = [1.0, 2.71, 4.98, 7.51];
  const decays = [12.0, 8.0, 5.0, 3.0];
  const gains  = [0.35, 0.15, 0.08, 0.02];
  const beatHz = [1.5, 2.8, 4.2, 5.5];

  ratios.forEach((ratio, i) => {
    const freq = baseFreq * ratio;
    const oscA = offlineCtx.createOscillator();
    const oscB = offlineCtx.createOscillator();
    const env = offlineCtx.createGain();

    oscA.type = 'sine';
    oscB.type = 'sine';
    oscA.frequency.value = freq;
    oscB.frequency.value = freq + beatHz[i];

    env.gain.setValueAtTime(0, 0);
    const attackDuration = 0.03 + 0.02 * i;
    env.gain.linearRampToValueAtTime(gains[i], attackDuration);
    env.gain.setTargetAtTime(0.0001, attackDuration, decays[i] / 3);

    oscA.connect(env);
    oscB.connect(env);
    env.connect(offlineCtx.destination);

    oscA.start(0);
    oscB.start(0);
    oscA.stop(duration);
    oscB.stop(duration);
  });

  return offlineCtx.startRendering();
}

/**
 * Pre-renderizza una voce di Pad stereo da 8.0s loopabile senza click (C4 = 256.87 Hz)
 * tramite equal-power crossfade sugli ultimi 2.0s.
 */
async function bakePadVoice(sampleRate) {
  const loopDuration = 8.0;
  const xfadeDuration = 2.0;
  const renderDuration = loopDuration + xfadeDuration;
  const baseFreq = NOTES_432.C4;

  const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const offlineCtx = new OfflineCtx(2, Math.floor(sampleRate * renderDuration), sampleRate);

  const warmFilter = offlineCtx.createBiquadFilter();
  warmFilter.type = 'lowpass';
  warmFilter.frequency.value = 1100;
  warmFilter.Q.value = 0.7;
  warmFilter.connect(offlineCtx.destination);

  function addLayer(type, freq, gainVal, panVal) {
    const osc = offlineCtx.createOscillator();
    const g = offlineCtx.createGain();
    const pan = offlineCtx.createStereoPanner();
    osc.type = type;
    osc.frequency.value = freq;
    g.gain.value = gainVal;
    pan.pan.value = panVal;
    osc.connect(g).connect(pan).connect(warmFilter);
    osc.start(0);
    osc.stop(renderDuration);
  }

  addLayer('sine', baseFreq, 0.28, 0);
  addLayer('sine', baseFreq * 0.5, 0.14, 0);
  addLayer('sine', baseFreq + 0.7, 0.16, -0.75);
  addLayer('sine', baseFreq - 0.7, 0.16,  0.75);
  addLayer('triangle', baseFreq + 0.45, 0.06, -0.55);
  addLayer('triangle', baseFreq - 0.45, 0.06,  0.55);
  addLayer('sine', baseFreq * 2.0, 0.045, -0.3);
  addLayer('sine', baseFreq * 3.0, 0.018,  0.3);

  const rendered = await offlineCtx.startRendering();

  const loopFrames = Math.floor(sampleRate * loopDuration);
  const xfadeFrames = Math.floor(sampleRate * xfadeDuration);
  const seamlessBuffer = offlineCtx.createBuffer(2, loopFrames, sampleRate);

  for (let ch = 0; ch < 2; ch++) {
    const src = rendered.getChannelData(ch);
    const dst = seamlessBuffer.getChannelData(ch);

    for (let i = 0; i < loopFrames; i++) {
      if (i < xfadeFrames) {
        const t = i / xfadeFrames;
        const fadeIn = Math.sin(t * Math.PI * 0.5);
        const fadeOut = Math.cos(t * Math.PI * 0.5);
        dst[i] = src[i] * fadeIn + src[loopFrames + i] * fadeOut;
      } else {
        dst[i] = src[i];
      }
    }
  }

  return seamlessBuffer;
}

export class MusicManager {
  /**
   * @param {Object} options
   * @param {import('./AudioManager.js').AudioManager} options.audioManager
   * @param {string} [options.initialPreset='mattino']
   * @param {number} [options.initialVolume=0.58]
   */
  constructor({ audioManager, initialPreset = 'mattino', initialVolume = 0.58 }) {
    this.audioManager = audioManager;

    this.enabled = true;
    this.currentPreset = MUSIC_PRESETS[initialPreset] ? initialPreset : 'mattino';
    this.params = {
      musicVolume: initialVolume,
      ...MUSIC_PRESETS[this.currentPreset],
    };

    // Buffer pre-renderizzati (conservati in cache per riavvii istantanei)
    this._bellBuffer = null;
    this._padBuffer = null;
    this._bakedSampleRate = 0;
    this._baking = false;

    // Stato runtime della sessione musicale
    this._isPlaying = false;
    this._sessionId = 0;
    this._schedulerId = null;

    // Nodi audio correnti
    this._musicMasterGain = null;
    this._padMasterGain = null;
    this._padFilter = null;
    this._padLfo = null;
    this._padLfoDepth = null;
    this._delayWetGain = null;
    this._delayNodes = [];
    this._bellMasterGain = null;
    this._panners = [];
    this._binaural = null;
    this._activePadVoices = [];
    this._activeBellCount = 0;

    this._markov = new ZenMarkovChain();
    this._currentChordIndex = 0;
    this._chordStartTime = 0;
    this._nextChordTime = 0;
    this._bellNextTimes = [];
  }

  /* =========================================================================
     API CONTROLLI (PRESET, VOLUMI, ABILITAZIONE)
     ========================================================================= */

  applyPreset(presetKey) {
    const preset = MUSIC_PRESETS[presetKey];
    if (!preset) return;

    const prevProgression = this.params.progression;
    this.currentPreset = presetKey;
    Object.assign(this.params, preset);

    const ctx = this.audioManager.getContext();
    if (!this._isPlaying || !ctx) return;

    const now = ctx.currentTime;
    if (this._padFilter) {
      this._padFilter.frequency.setTargetAtTime(this.params.padCutoff, now, 0.2);
    }
    if (this._delayWetGain) {
      this._delayWetGain.gain.setTargetAtTime(this.params.padSpace, now, 0.15);
    }
    if (this._padMasterGain) {
      this._padMasterGain.gain.setTargetAtTime(this.params.padVol, now, 0.15);
    }
    if (this._bellMasterGain) {
      this._bellMasterGain.gain.setTargetAtTime(this.params.bellVol, now, 0.15);
    }
    if (this._binaural) {
      this._binaural.oscL.frequency.setTargetAtTime(this.params.carrier, now, 0.15);
      this._binaural.oscR.frequency.setTargetAtTime(
        this.params.carrier + this.params.binauralDiff,
        now,
        0.15
      );
      this._binaural.gain.gain.setTargetAtTime(this.params.binauralVol, now, 0.2);
    }

    this._nextChordTime = this._chordStartTime + this.params.chordDuration;
    if (this.params.progression !== prevProgression) {
      this._currentChordIndex = 0;
      this._advanceChord(true);
    }
  }

  setEnabled(enabled) {
    const next = !!enabled;
    if (this.enabled === next) return;
    this.enabled = next;

    if (!next) {
      this._stop();
    } else if (this.audioManager.isReady()) {
      this._start();
    }
  }

  setMusicVolume(val) {
    this.params.musicVolume = THREE.MathUtils.clamp(val, 0, 1);
    const ctx = this.audioManager.getContext();
    if (this._isPlaying && this._musicMasterGain && ctx) {
      this._musicMasterGain.gain.setTargetAtTime(this.params.musicVolume, ctx.currentTime, 0.08);
    }
  }

  setPadVolume(val) {
    this.params.padVol = THREE.MathUtils.clamp(val, 0, 1);
    const ctx = this.audioManager.getContext();
    if (this._isPlaying && this._padMasterGain && ctx) {
      this._padMasterGain.gain.setTargetAtTime(this.params.padVol, ctx.currentTime, 0.08);
    }
  }

  setBellVolume(val) {
    this.params.bellVol = THREE.MathUtils.clamp(val, 0, 1);
    const ctx = this.audioManager.getContext();
    if (this._isPlaying && this._bellMasterGain && ctx) {
      this._bellMasterGain.gain.setTargetAtTime(this.params.bellVol, ctx.currentTime, 0.08);
    }
  }

  setBinauralVolume(val) {
    this.params.binauralVol = THREE.MathUtils.clamp(val, 0, 0.30);
    const ctx = this.audioManager.getContext();
    if (this._isPlaying && this._binaural && ctx) {
      this._binaural.gain.gain.setTargetAtTime(this.params.binauralVol, ctx.currentTime, 0.08);
    }
  }

  setBellDensity(val) {
    this.params.bellDensity = THREE.MathUtils.clamp(val, 0.3, 3.0);
  }

  /* =========================================================================
     AVVIO, BAKING OFFLINE E ARRESTO PULITO
     ========================================================================= */

  async _start() {
    if (this._isPlaying || this._baking || !this.enabled) return;

    const ctx = this.audioManager.getContext();
    const dest = this.audioManager.getMusicDestination();
    if (!ctx || !dest || !this.audioManager.isReady()) return;

    const sessionId = ++this._sessionId;

    // Baking una tantum al sample rate nativo del dispositivo (es. 48 kHz su Quest 3)
    if (!this._bellBuffer || !this._padBuffer || this._bakedSampleRate !== ctx.sampleRate) {
      this._baking = true;
      try {
        const sr = ctx.sampleRate || 48000;
        const [bellBuf, padBuf] = await Promise.all([
          bakeTibetanBowl(sr),
          bakePadVoice(sr),
        ]);
        this._bellBuffer = bellBuf;
        this._padBuffer = padBuf;
        this._bakedSampleRate = sr;
      } catch (err) {
        console.warn('[ZenXR] Errore baking offline musica:', err);
        this._baking = false;
        return;
      }
      this._baking = false;
    }

    // Verifica che nel frattempo non sia stata spenta la musica o avviata una nuova sessione
    if (!this.enabled || sessionId !== this._sessionId || !this.audioManager.isReady()) {
      return;
    }

    this._isPlaying = true;
    const now = ctx.currentTime;

    // Bus master della musica con fade-in dolce (connesso al masterGain condiviso, fuori dal convolver SFX)
    this._musicMasterGain = ctx.createGain();
    this._musicMasterGain.gain.setValueAtTime(0.0001, now);
    this._musicMasterGain.gain.linearRampToValueAtTime(this.params.musicVolume, now + 2.0);
    this._musicMasterGain.connect(dest);

    this._setupPadBus(ctx);
    this._setupBellsBus(ctx);
    this._setupBinaural(ctx);

    this._markov = new ZenMarkovChain();
    this._currentChordIndex = 0;
    this._bellNextTimes = BELL_PHASES.map((_, i) => now + i * 2.5 + 1.8);

    this._advanceChord(true);
    this._startScheduler();
  }

  _stop() {
    this._sessionId++;
    if (!this._isPlaying) return;
    this._isPlaying = false;

    if (this._schedulerId) {
      clearInterval(this._schedulerId);
      this._schedulerId = null;
    }

    const ctx = this.audioManager.getContext();
    const fadeGain = this._musicMasterGain;
    const oldLfo = this._padLfo;
    const oldLfoDepth = this._padLfoDepth;
    const oldPadFilter = this._padFilter;
    const oldPadMaster = this._padMasterGain;
    const oldDelayWet = this._delayWetGain;
    const oldDelayNodes = this._delayNodes;
    const oldBellMaster = this._bellMasterGain;
    const oldPanners = this._panners;
    const oldBinaural = this._binaural;
    const oldVoices = this._activePadVoices;

    this._musicMasterGain = null;
    this._padLfo = null;
    this._padLfoDepth = null;
    this._padFilter = null;
    this._padMasterGain = null;
    this._delayWetGain = null;
    this._delayNodes = [];
    this._bellMasterGain = null;
    this._panners = [];
    this._binaural = null;
    this._activePadVoices = [];
    this._activeBellCount = 0;

    if (fadeGain && ctx) {
      try {
        fadeGain.gain.cancelScheduledValues(ctx.currentTime);
        fadeGain.gain.setValueAtTime(Math.max(0.0001, fadeGain.gain.value), ctx.currentTime);
        fadeGain.gain.setTargetAtTime(0.0001, ctx.currentTime, 0.25);
      } catch (_) {}
    }

    const teardown = () => {
      try { oldLfo?.stop(); } catch (_) {}
      try { oldBinaural?.oscL.stop(); oldBinaural?.oscR.stop(); } catch (_) {}
      oldVoices.forEach(({ src, gain }) => {
        try { src.stop(); src.disconnect(); gain.disconnect(); } catch (_) {}
      });
      try { oldLfo?.disconnect(); oldLfoDepth?.disconnect(); } catch (_) {}
      try { oldPadFilter?.disconnect(); oldPadMaster?.disconnect(); oldDelayWet?.disconnect(); } catch (_) {}
      oldDelayNodes.forEach((n) => { try { n.disconnect(); } catch (_) {} });
      oldPanners.forEach((p) => { try { p.disconnect(); } catch (_) {} });
      try { oldBellMaster?.disconnect(); } catch (_) {}
      try {
        oldBinaural?.oscL.disconnect();
        oldBinaural?.oscR.disconnect();
        oldBinaural?.panL.disconnect();
        oldBinaural?.panR.disconnect();
        oldBinaural?.gain.disconnect();
      } catch (_) {}
      try { fadeGain?.disconnect(); } catch (_) {}
    };

    // Esegue sempre il teardown solo sui nodi locali `old*` della sessione chiusa
    setTimeout(teardown, 900);
  }

  /* =========================================================================
     COSTRUZIONE BUS INTERNI (PAD, CAMPANE ORBITALI, BINAURALE)
     ========================================================================= */

  _setupPadBus(ctx) {
    this._padMasterGain = ctx.createGain();
    this._padMasterGain.gain.value = this.params.padVol;

    this._padFilter = ctx.createBiquadFilter();
    this._padFilter.type = 'lowpass';
    this._padFilter.frequency.value = this.params.padCutoff;
    this._padFilter.Q.value = 0.6;

    // LFO lentissimo di respiro (0.07 Hz, ±180 Hz)
    this._padLfo = ctx.createOscillator();
    this._padLfo.type = 'sine';
    this._padLfo.frequency.value = 0.07;
    this._padLfoDepth = ctx.createGain();
    this._padLfoDepth.gain.value = 180;
    this._padLfo.connect(this._padLfoDepth).connect(this._padFilter.frequency);
    this._padLfo.start();

    // Percorso Dry
    this._padFilter.connect(this._padMasterGain);

    // Percorso Wet: Stereo Feedback Delay ultraleggero (niente ConvolverNode aggiuntivo)
    const delayL = ctx.createDelay(1.0);
    const delayR = ctx.createDelay(1.0);
    delayL.delayTime.value = 0.42;
    delayR.delayTime.value = 0.61;

    const fbFilterL = ctx.createBiquadFilter();
    const fbFilterR = ctx.createBiquadFilter();
    fbFilterL.type = 'lowpass';
    fbFilterL.frequency.value = 1400;
    fbFilterR.type = 'lowpass';
    fbFilterR.frequency.value = 1400;

    const fbGainL = ctx.createGain();
    const fbGainR = ctx.createGain();
    fbGainL.gain.value = 0.35;
    fbGainR.gain.value = 0.35;

    const panL = ctx.createStereoPanner();
    const panR = ctx.createStereoPanner();
    panL.pan.value = -0.8;
    panR.pan.value = 0.8;

    this._delayWetGain = ctx.createGain();
    this._delayWetGain.gain.value = this.params.padSpace;

    this._padFilter.connect(delayL);
    delayL.connect(fbFilterL).connect(fbGainL).connect(delayL);
    fbFilterL.connect(panL).connect(this._delayWetGain);

    this._padFilter.connect(delayR);
    delayR.connect(fbFilterR).connect(fbGainR).connect(delayR);
    fbFilterR.connect(panR).connect(this._delayWetGain);

    this._delayWetGain.connect(this._padMasterGain);
    this._padMasterGain.connect(this._musicMasterGain);

    this._delayNodes = [delayL, delayR, fbFilterL, fbFilterR, fbGainL, fbGainR, panL, panR];
  }

  _setupBellsBus(ctx) {
    this._bellMasterGain = ctx.createGain();
    this._bellMasterGain.gain.value = this.params.bellVol;
    this._bellMasterGain.connect(this._musicMasterGain);

    const listenerPos = this.audioManager.getListenerPosition();
    const now = ctx.currentTime;
    const radius = 6.0;

    this._panners = BELL_PHASES.map((_, i) => {
      const panner = ctx.createPanner();
      panner.panningModel = 'equalpower';
      panner.distanceModel = 'exponential';
      panner.refDistance = 2.0;
      panner.maxDistance = 100.0;
      panner.connect(this._bellMasterGain);

      // Posizione orbitale iniziale centrata attorno all'ascoltatore
      const t = now + i * 100;
      const x = listenerPos.x + Math.sin(t * 0.025) * radius;
      const y = listenerPos.y + Math.sin(t * 0.01) * 2.0;
      const z = listenerPos.z + Math.cos(t * 0.025) * radius;
      if (panner.positionX) {
        panner.positionX.setValueAtTime(x, now);
        panner.positionY.setValueAtTime(y, now);
        panner.positionZ.setValueAtTime(z, now);
      } else if (panner.setPosition) {
        panner.setPosition(x, y, z);
      }
      return panner;
    });
  }

  _setupBinaural(ctx) {
    const now = ctx.currentTime;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0, now);
    gain.gain.linearRampToValueAtTime(this.params.binauralVol, now + 2.5);
    gain.connect(this._musicMasterGain);

    const oscL = ctx.createOscillator();
    const oscR = ctx.createOscillator();
    const panL = ctx.createStereoPanner();
    const panR = ctx.createStereoPanner();
    panL.pan.value = -1;
    panR.pan.value = 1;

    oscL.type = 'sine';
    oscR.type = 'sine';
    oscL.frequency.value = this.params.carrier;
    oscR.frequency.value = this.params.carrier + this.params.binauralDiff;

    oscL.connect(panL).connect(gain);
    oscR.connect(panR).connect(gain);

    oscL.start(now);
    oscR.start(now);

    this._binaural = { oscL, oscR, panL, panR, gain };
  }

  /* =========================================================================
     SCHEDULING ACCORDI & CAMPANE (UNICO INTERVAL THROTTLED A 150ms)
     ========================================================================= */

  _triggerChord(chordObj, startTime) {
    const ctx = this.audioManager.getContext();
    if (!this._isPlaying || !ctx || !this._padBuffer || !this._padFilter) return;

    const fadeInSec = 3.5;
    const fadeOutSec = 4.5;

    if (this._activePadVoices.length > 0) {
      const oldVoices = this._activePadVoices;
      this._activePadVoices = [];

      oldVoices.forEach(({ src, gain }) => {
        try {
          gain.gain.cancelScheduledValues(startTime);
          gain.gain.setValueAtTime(Math.max(0.0001, gain.gain.value), startTime);
          gain.gain.linearRampToValueAtTime(0.0001, startTime + fadeOutSec);
          src.stop(startTime + fadeOutSec + 0.15);
          src.onended = () => {
            try { src.disconnect(); gain.disconnect(); } catch (_) {}
          };
        } catch (_) {}
      });
    }

    const voiceGainTarget = 0.24;
    chordObj.freqs.forEach((freq) => {
      const src = ctx.createBufferSource();
      src.buffer = this._padBuffer;
      src.loop = true;
      src.playbackRate.value = freq / NOTES_432.C4;

      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.0001, startTime);
      gain.gain.linearRampToValueAtTime(voiceGainTarget, startTime + fadeInSec);

      src.connect(gain).connect(this._padFilter);
      src.start(startTime);

      this._activePadVoices.push({ src, gain });
    });

    this._chordStartTime = startTime;
    this._nextChordTime = startTime + this.params.chordDuration;
  }

  _advanceChord(forceNow = false) {
    const ctx = this.audioManager.getContext();
    if (!this._isPlaying || !ctx) return;

    const prog = PROGRESSIONS[this.params.progression] || PROGRESSIONS.giardino;
    const chord = prog.chords[this._currentChordIndex % prog.chords.length];
    this._currentChordIndex = (this._currentChordIndex + 1) % prog.chords.length;

    const targetTime = forceNow ? ctx.currentTime : Math.max(ctx.currentTime, this._nextChordTime);
    this._triggerChord(chord, targetTime);
  }

  _playBell(freq, time, panner) {
    const ctx = this.audioManager.getContext();
    if (!this._isPlaying || !ctx || !this._bellBuffer || !panner) return;
    if (this._activeBellCount >= MAX_ACTIVE_BELLS) return;

    const src = ctx.createBufferSource();
    src.buffer = this._bellBuffer;
    src.playbackRate.value = freq / 250;
    src.connect(panner);

    this._activeBellCount++;
    src.onended = () => {
      this._activeBellCount = Math.max(0, this._activeBellCount - 1);
      try { src.disconnect(); } catch (_) {}
    };
    src.start(time);
  }

  _startScheduler() {
    if (this._schedulerId) clearInterval(this._schedulerId);

    const orbitalSpeed = 0.025;
    const radius = 6.0;

    this._schedulerId = setInterval(() => {
      if (!this._isPlaying || !this.audioManager.isReady()) return;

      const ctx = this.audioManager.getContext();
      if (!ctx) return;

      const now = ctx.currentTime;
      const density = this.params.bellDensity;
      const listenerPos = this.audioManager.getListenerPosition();

      // 1. Scheduling campane tibetane + orbita centrata attorno alla testa dell'utente
      for (let i = 0; i < BELL_PHASES.length; i++) {
        // Protezione contro accumuli se il contesto ha avuto lunghe sospensioni
        if (this._bellNextTimes[i] < now - 1.0) {
          this._bellNextTimes[i] = now + 0.8 + i * 2.0;
        }

        while (this._bellNextTimes[i] < now + 0.35) {
          const freq = this._markov.getNextFreq();
          this._playBell(freq, this._bellNextTimes[i], this._panners[i]);
          const step = BELL_PHASES[i] * density;
          this._bellNextTimes[i] += step * (1 + (Math.random() * 0.06 - 0.03));
        }

        const t = now + i * 100;
        const x = listenerPos.x + Math.sin(t * orbitalSpeed) * radius;
        const y = listenerPos.y + Math.sin(t * orbitalSpeed * 0.4) * 2.0;
        const z = listenerPos.z + Math.cos(t * orbitalSpeed) * radius;
        const p = this._panners[i];
        if (p && p.positionX && Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
          p.positionX.setTargetAtTime(x, now, 0.15);
          p.positionY.setTargetAtTime(y, now, 0.15);
          p.positionZ.setTargetAtTime(z, now, 0.15);
        }
      }

      // 2. Avanzamento accordi Pad
      if (now >= this._nextChordTime - 0.25) {
        this._advanceChord(false);
      }
    }, 150);
  }

  /**
   * Da chiamare nell'animation loop: avvia la musica non appena l'AudioContext
   * viene sbloccato (una sola volta, costo trascurabile per frame).
   */
  update() {
    if (!this.enabled || this._isPlaying || this._baking) return;
    if (this.audioManager.isReady()) {
      this._start();
    }
  }
}
