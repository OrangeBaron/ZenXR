/**
 * Responsabilità unica (SRP): gestire l'intero paesaggio sonoro spaziale e
 * procedurale di ZenXR tramite Web Audio API nativa (zero asset esterni),
 * ottimizzato per Meta Quest 3 (WebXR).
 *
 * Architettura audio:
 * - Listener sincronizzato ad ogni frame con la camera attiva (headset XR o desktop).
 * - Bus spazializzati con PannerNode (HRTF binaurale per eventi puntuali/localizzati).
 * - Riverbero ambientale procedurale leggero (ConvolverNode stereo 1.4s) + soft limiter.
 * - Budget Quest 3: voice cap, cooldown anti-spam, auto-disconnect dei nodi continui
 *   dopo 500 ms di inattività e cleanup sistematico `.onended` per zero memory leak.
 * - Gestione automatica autoplay (unlock al primo gesto / avvio AR) e `visibilitychange`.
 */
import * as THREE from 'three';

const IDLE_DISCONNECT_MS = 500;
const SAND_HOLD_MS = 95;
const WAKE_HOLD_MS = 110;

export class AudioManager {
  /**
   * @param {Object} options
   * @param {import('./SceneManager.js').SceneManager} options.sceneManager
   * @param {import('../entities/GardenBase.js').GardenBase} options.garden
   */
  constructor({ sceneManager, garden }) {
    this.sceneManager = sceneManager;
    this.garden = garden;

    this.ctx = null;
    this.isMuted = false;
    this._hiddenSuspended = false;
    this._listenerInitialized = false;
    this._trackedGardenGroup = null;

    // Master bus
    this.masterGain = null;
    this.sfxGain = null;
    this.dryGain = null;
    this.wetGain = null;
    this.convolver = null;
    this.compressor = null;

    // Buffer procedurali condivisi (generati una sola volta all'inizializzazione)
    this.whiteNoise = null;
    this.pinkNoise = null;
    this.waterLoopBuffer = null;

    // Bus spaziali
    this.buses = {};
    this._rockBusCursor = 0;

    // Parametri calibrati da misc/audiolab.html (preset Quest 3)
    this.params = {
      masterVolume: 0.82,
      sfxVolume: 1.0,
      reverbMix: 0.22,
      rock: {
        freqBase: 1500,
        decayMs: 50,
        clack: 0.75,
        body: 0.35,
      },
      gong: {
        fund: 130,
        decay: 6.0,
        brightness: 0.80,
        shimmer: 0.40,
      },
      rake: {
        grain: 0.50,
        pressure: 0.65,
      },
      incense: {
        crackleIntensity: 0.55,
      },
      pond: {
        clarity: 0.55,
      },
    };

    // Voice cap & cooldown Quest 3
    this._rockVoiceCount = 0;
    this._rockMaxVoices = 5;
    this._rockCooldownMs = 40;
    this._lastRockTime = 0;

    this._activeGongVoices = [];
    this._gongMaxVoices = 2;

    this._pondVoiceCount = 0;
    this._pondMaxVoices = 8;
    this._lastKoiSwimTime = 0;
    this._lastWakeBubbleTime = 0;

    // Nodi continui con gestione idle/cleanup
    this._sandNode = null;
    this._sandIdleTimer = null;
    this._sandFrameSpeed = 0;
    this._sandFrameMode = 'rake';
    this._sandLastActiveMs = 0;
    this._sandActivePos = new THREE.Vector3();
    this._hasSandPos = false;

    this._pondWakeNode = null;
    this._pondWakeIdleTimer = null;
    this._wakeFrameSpeed = 0;
    this._wakeLastActiveMs = 0;
    this._wakeActivePos = new THREE.Vector3();
    this._hasWakePos = false;

    this._incenseNode = null;
    this._incenseShouldBurn = false;
    this._incenseWorldPos = new THREE.Vector3();
    this._hasIncensePos = false;

    // Scratch pre-allocati per zero GC nel loop XR
    this._listenerPos = new THREE.Vector3();
    this._listenerQuat = new THREE.Quaternion();
    this._listenerScale = new THREE.Vector3();
    this._listenerForward = new THREE.Vector3();
    this._listenerUp = new THREE.Vector3();
    this._tempPos = new THREE.Vector3();

    this._bindUnlockAndVisibility();
  }

  /* =========================================================================
     CICLO DI VITA, UNLOCK AUTOPLAY E VISIBILITÀ (QUEST 3)
     ========================================================================= */

  _bindUnlockAndVisibility() {
    this._onUserGesture = () => {
      this.unlock();
    };

    window.addEventListener('pointerdown', this._onUserGesture, { passive: true, capture: true });
    window.addEventListener('touchstart', this._onUserGesture, { passive: true, capture: true });
    window.addEventListener('keydown', this._onUserGesture, { passive: true, capture: true });

    this._onVisibilityChange = () => {
      if (!this.ctx) return;
      if (document.hidden) {
        if (this.ctx.state === 'running') {
          this._hiddenSuspended = true;
          this.ctx.suspend().catch(() => {});
        }
      } else if (this._hiddenSuspended) {
        this._hiddenSuspended = false;
        this.ctx.resume().catch(() => {});
      }
    };
    document.addEventListener('visibilitychange', this._onVisibilityChange);
  }

  /**
   * Collega un elemento DOM interattivo (es. il bottone ARButton) per sbloccare
   * l'AudioContext in modo sincrono esattamente al tap di ingresso in AR.
   * @param {HTMLElement|null} element
   */
  bindUnlockElement(element) {
    if (!element) return;
    element.addEventListener('click', this._onUserGesture, { passive: true, capture: true });
    element.addEventListener('pointerdown', this._onUserGesture, { passive: true, capture: true });
  }

  /**
   * Crea (al primo richiamo) e sblocca l'AudioContext in modo sincrono
   * all'interno di un gesto utente o evento WebXR.
   */
  unlock() {
    if (!this.ctx) {
      this._initAudioGraph();
    }
    if (this.ctx && this.ctx.state === 'suspended' && !document.hidden) {
      this.ctx.resume().catch(() => {});
    }
  }

  /**
   * Restituisce true solo se l'AudioContext esiste ed è pronto a suonare.
   */
  isReady() {
    return !!(this.ctx && this.ctx.state === 'running');
  }

  /** Restituisce l'AudioContext condiviso (o null se non ancora sbloccato). */
  getContext() {
    return this.ctx;
  }

  /** Nodo di ingresso sul bus master condiviso per la musica (bypassa il riverbero SFX). */
  getMusicDestination() {
    return this.masterGain;
  }

  /** Posizione corrente dell'ascoltatore (camera XR o desktop) senza allocazioni. */
  getListenerPosition() {
    return this._listenerPos;
  }

  onXRSessionStart() {
    this.unlock();
  }

  onXRSessionEnd() {
    this._stopSandNode(true);
    this._stopPondWakeNode(true);
    this._stopIncenseNode();
  }

  _initAudioGraph() {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;

    this.ctx = new AudioCtx();

    this.masterGain = this.ctx.createGain();
    this.masterGain.gain.value = this.isMuted ? 0 : this.params.masterVolume;

    this.sfxGain = this.ctx.createGain();
    this.sfxGain.gain.value = this.params.sfxVolume;

    this.dryGain = this.ctx.createGain();
    this.dryGain.gain.value = 1 - this.params.reverbMix * 0.4;

    this.wetGain = this.ctx.createGain();
    this.wetGain.gain.value = this.params.reverbMix;

    // Riverbero stereo procedurale da 1.4s (leggero per FFT su Quest 3)
    this.convolver = this.ctx.createConvolver();
    this.convolver.buffer = this._createReverbIR(1.4, 2.4);

    // Soft limiter leggero per evitare clipping digitale se più suoni si sommano
    this.compressor = this.ctx.createDynamicsCompressor();
    this.compressor.threshold.value = -5;
    this.compressor.knee.value = 12;
    this.compressor.ratio.value = 4;
    this.compressor.attack.value = 0.004;
    this.compressor.release.value = 0.14;

    this.dryGain.connect(this.sfxGain);
    this.convolver.connect(this.wetGain).connect(this.sfxGain);
    this.sfxGain.connect(this.masterGain);
    this.masterGain.connect(this.compressor);
    this.compressor.connect(this.ctx.destination);

    this._generateNoiseBuffers();
    this._buildSpatialBuses();
    this._syncListenerPose(true);
  }

  _createReverbIR(durationSec, decay) {
    const rate = this.ctx.sampleRate;
    const length = Math.floor(rate * durationSec);
    const ir = this.ctx.createBuffer(2, length, rate);

    for (let ch = 0; ch < 2; ch++) {
      const data = ir.getChannelData(ch);
      let lp = 0;
      for (let i = 0; i < length; i++) {
        const env = Math.pow(1 - i / length, decay);
        const white = Math.random() * 2 - 1;
        lp = lp * 0.65 + white * 0.35;
        data[i] = lp * env * 0.55;
      }
    }
    return ir;
  }

  _generateNoiseBuffers() {
    const rate = this.ctx.sampleRate;
    const len = rate * 2;

    // Rumore bianco (2s)
    this.whiteNoise = this.ctx.createBuffer(1, len, rate);
    const w = this.whiteNoise.getChannelData(0);
    for (let i = 0; i < len; i++) {
      w[i] = Math.random() * 2 - 1;
    }

    // Rumore rosa (filtro Paul Kellet, 2s)
    this.pinkNoise = this.ctx.createBuffer(1, len, rate);
    const p = this.pinkNoise.getChannelData(0);
    let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
    for (let i = 0; i < len; i++) {
      const white = Math.random() * 2 - 1;
      b0 = 0.99886 * b0 + white * 0.0555179;
      b1 = 0.99332 * b1 + white * 0.0750759;
      b2 = 0.96900 * b2 + white * 0.1538520;
      b3 = 0.86650 * b3 + white * 0.3104856;
      b4 = 0.55000 * b4 + white * 0.5329522;
      b5 = -0.7616 * b5 - white * 0.0168980;
      p[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.11;
      b6 = white * 0.115926;
    }

    // Buffer seamless loopable da 4s per scia liquida e movimenti koi
    const waterLen = rate * 4;
    this.waterLoopBuffer = this.ctx.createBuffer(1, waterLen, rate);
    const wl = this.waterLoopBuffer.getChannelData(0);
    let lastOut = 0;
    for (let i = 0; i < waterLen; i++) {
      const white = Math.random() * 2 - 1;
      lastOut = (lastOut + 0.045 * white) / 1.045;
      const phase = (i / waterLen) * Math.PI * 2;
      const waveEnv = 0.72 + 0.18 * Math.sin(phase) + 0.10 * Math.sin(phase * 2 + 1.1);
      wl[i] = lastOut * 2.4 * waveEnv;
    }
    const fadeSamples = Math.floor(rate * 0.08);
    for (let i = 0; i < fadeSamples; i++) {
      const t = i / fadeSamples;
      wl[waterLen - fadeSamples + i] = wl[waterLen - fadeSamples + i] * (1 - t) + wl[i] * t;
    }
  }

  _createSpatialBus({ panningModel = 'HRTF', refDistance = 0.75, rolloffFactor = 1.0, maxDistance = 12.0 } = {}) {
    const gain = this.ctx.createGain();
    gain.gain.value = 1.0;

    const panner = this.ctx.createPanner();
    panner.panningModel = panningModel;
    panner.distanceModel = 'inverse';
    panner.refDistance = refDistance;
    panner.maxDistance = maxDistance;
    panner.rolloffFactor = rolloffFactor;

    gain.connect(panner);
    panner.connect(this.dryGain);
    panner.connect(this.convolver);

    return { gain, panner };
  }

  _buildSpatialBuses() {
    // 2 bus round-robin per le rocce così due urti ravvicinati in punti diversi non spostano il pan del primo
    this.buses.rockA = this._createSpatialBus({ panningModel: 'HRTF', refDistance: 0.75, rolloffFactor: 1.0 });
    this.buses.rockB = this._createSpatialBus({ panningModel: 'HRTF', refDistance: 0.75, rolloffFactor: 1.0 });
    this.buses.gong = this._createSpatialBus({ panningModel: 'HRTF', refDistance: 0.85, rolloffFactor: 0.9 });
    this.buses.sand = this._createSpatialBus({ panningModel: 'HRTF', refDistance: 0.65, rolloffFactor: 1.05 });
    this.buses.incense = this._createSpatialBus({ panningModel: 'HRTF', refDistance: 0.50, rolloffFactor: 1.2 });
    this.buses.match = this._createSpatialBus({ panningModel: 'HRTF', refDistance: 0.60, rolloffFactor: 1.05 });
    this.buses.pond = this._createSpatialBus({ panningModel: 'HRTF', refDistance: 0.70, rolloffFactor: 1.0 });
    this.buses.leaf = this._createSpatialBus({ panningModel: 'HRTF', refDistance: 0.55, rolloffFactor: 1.1 });
  }

  _setPannerPosition(panner, worldPos, immediate = false) {
    if (!panner || !worldPos || !this.ctx) return;
    const { x, y, z } = worldPos;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return;

    const t = this.ctx.currentTime;
    if (panner.positionX) {
      if (immediate) {
        panner.positionX.setValueAtTime(x, t);
        panner.positionY.setValueAtTime(y, t);
        panner.positionZ.setValueAtTime(z, t);
      } else {
        panner.positionX.setTargetAtTime(x, t, 0.02);
        panner.positionY.setTargetAtTime(y, t, 0.02);
        panner.positionZ.setTargetAtTime(z, t, 0.02);
      }
    } else if (panner.setPosition) {
      panner.setPosition(x, y, z);
    }
  }

  _syncListenerPose(immediate = false) {
    if (!this.ctx || !this.sceneManager) return;

    const renderer = this.sceneManager.renderer;
    const isXR = !!renderer.xr?.isPresenting;
    const activeCam = isXR ? renderer.xr.getCamera() : this.sceneManager.camera;
    if (!activeCam) return;

    if (!isXR) {
      activeCam.updateMatrixWorld();
    }

    activeCam.matrixWorld.decompose(this._listenerPos, this._listenerQuat, this._listenerScale);
    this._listenerForward.set(0, 0, -1).applyQuaternion(this._listenerQuat).normalize();
    this._listenerUp.set(0, 1, 0).applyQuaternion(this._listenerQuat).normalize();

    const px = this._listenerPos.x;
    const py = this._listenerPos.y;
    const pz = this._listenerPos.z;
    const fx = this._listenerForward.x;
    const fy = this._listenerForward.y;
    const fz = this._listenerForward.z;
    const ux = this._listenerUp.x;
    const uy = this._listenerUp.y;
    const uz = this._listenerUp.z;

    if (
      !Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pz) ||
      !Number.isFinite(fx) || !Number.isFinite(fy) || !Number.isFinite(fz) ||
      !Number.isFinite(ux) || !Number.isFinite(uy) || !Number.isFinite(uz)
    ) {
      return;
    }

    const listener = this.ctx.listener;
    const t = this.ctx.currentTime;
    const snap = immediate || !this._listenerInitialized;
    this._listenerInitialized = true;

    if (listener.positionX) {
      if (snap) {
        listener.positionX.setValueAtTime(px, t);
        listener.positionY.setValueAtTime(py, t);
        listener.positionZ.setValueAtTime(pz, t);
      } else {
        listener.positionX.setTargetAtTime(px, t, 0.015);
        listener.positionY.setTargetAtTime(py, t, 0.015);
        listener.positionZ.setTargetAtTime(pz, t, 0.015);
      }
    } else if (listener.setPosition) {
      listener.setPosition(px, py, pz);
    }

    if (listener.forwardX) {
      if (snap) {
        listener.forwardX.setValueAtTime(fx, t);
        listener.forwardY.setValueAtTime(fy, t);
        listener.forwardZ.setValueAtTime(fz, t);
        listener.upX.setValueAtTime(ux, t);
        listener.upY.setValueAtTime(uy, t);
        listener.upZ.setValueAtTime(uz, t);
      } else {
        listener.forwardX.setTargetAtTime(fx, t, 0.015);
        listener.forwardY.setTargetAtTime(fy, t, 0.015);
        listener.forwardZ.setTargetAtTime(fz, t, 0.015);
        listener.upX.setTargetAtTime(ux, t, 0.015);
        listener.upY.setTargetAtTime(uy, t, 0.015);
        listener.upZ.setTargetAtTime(uz, t, 0.015);
      }
    } else if (listener.setOrientation) {
      listener.setOrientation(fx, fy, fz, ux, uy, uz);
    }
  }

  /* =========================================================================
     CONTROLLI MASTER (USABILI ANCHE DA LIL-GUI)
     ========================================================================= */

  setMasterVolume(val) {
    this.params.masterVolume = THREE.MathUtils.clamp(val, 0, 1);
    if (this.masterGain && !this.isMuted) {
      this.masterGain.gain.setTargetAtTime(this.params.masterVolume, this.ctx.currentTime, 0.03);
    }
  }

  setSfxVolume(val) {
    this.params.sfxVolume = THREE.MathUtils.clamp(val, 0, 1);
    if (this.sfxGain && this.ctx) {
      this.sfxGain.gain.setTargetAtTime(this.params.sfxVolume, this.ctx.currentTime, 0.03);
    }
  }

  setMute(muted) {
    this.isMuted = !!muted;
    if (this.masterGain) {
      this.masterGain.gain.setTargetAtTime(
        this.isMuted ? 0 : this.params.masterVolume,
        this.ctx.currentTime,
        0.02
      );
    }
  }

  setReverbMix(val) {
    this.params.reverbMix = THREE.MathUtils.clamp(val, 0, 0.8);
    if (this.wetGain && this.dryGain) {
      const t = this.ctx.currentTime;
      this.wetGain.gain.setTargetAtTime(this.params.reverbMix, t, 0.04);
      this.dryGain.gain.setTargetAtTime(1 - this.params.reverbMix * 0.4, t, 0.04);
    }
  }

  /* =========================================================================
     MODULO 1 — 🪨 URTI DELLE ROCCE (IBRIDO OTTIMIZZATO QUEST 3)
     ========================================================================= */

  /**
   * Riproduce un impatto roccioso spazializzato, adattato al tipo di superficie
   * colpita ('rock' | 'wood' | 'sand' | 'pond_bed') e al raggio del sasso.
   */
  playRockImpact({ intensity = 0.7, worldPos = null, surface = 'rock', rockRadius = 0.032 } = {}) {
    if (intensity < 0.08 || !this.isReady()) return;

    const perfNow = performance.now();
    if (perfNow - this._lastRockTime < this._rockCooldownMs) return;
    if (this._rockVoiceCount >= this._rockMaxVoices) return;
    this._lastRockTime = perfNow;

    const bus = this._rockBusCursor++ % 2 === 0 ? this.buses.rockA : this.buses.rockB;
    if (worldPos) {
      this._setPannerPosition(bus.panner, worldPos, true);
    }

    this._rockVoiceCount++;
    const ctx = this.ctx;
    const t = ctx.currentTime;
    const out = bus.gain;
    const p = this.params.rock;

    const v = THREE.MathUtils.clamp(intensity, 0.12, 1.0);
    // Pietre più piccole suonano leggermente più acute, grandi più profonde
    const sizeScale = THREE.MathUtils.clamp(0.034 / Math.max(0.015, rockRadius), 0.78, 1.26);

    let freqMult = 1.0;
    let decayMult = 1.0;
    let clackMult = 1.0;
    let bodyMult = 1.0;
    let gainScale = 1.0;

    if (surface === 'wood') {
      freqMult = 0.72;
      decayMult = 1.15;
      clackMult = 0.45;
      bodyMult = 1.15;
      gainScale = 0.85;
    } else if (surface === 'sand') {
      freqMult = 0.52;
      decayMult = 1.45;
      clackMult = 0.06;
      bodyMult = 0.85;
      gainScale = 0.56;
    } else if (surface === 'pond_bed') {
      freqMult = 0.36;
      decayMult = 1.35;
      clackMult = 0.04;
      bodyMult = 1.0;
      gainScale = 0.52;
    }

    const rFreq = p.freqBase * sizeScale * freqMult * (0.85 + Math.random() * 0.3);
    const rDecay = (p.decayMs / 1000) * decayMult * (0.82 + Math.random() * 0.36) * (0.7 + v * 0.45);
    const effClack = p.clack * clackMult;
    const effBody = p.body * bodyMult;

    let voiceReleased = false;
    const releaseVoice = () => {
      if (voiceReleased) return;
      voiceReleased = true;
      this._rockVoiceCount = Math.max(0, this._rockVoiceCount - 1);
    };

    // 1. Mineral Burst (o soffio sabbioso smorzato se sulla sabbia)
    const noiseSrc = ctx.createBufferSource();
    noiseSrc.buffer = surface === 'sand' ? this.pinkNoise : this.whiteNoise;
    const noiseFilter = ctx.createBiquadFilter();
    noiseFilter.type = 'bandpass';
    noiseFilter.frequency.setValueAtTime(surface === 'sand' ? rFreq * 1.45 : rFreq, t);
    noiseFilter.Q.value = surface === 'sand' ? 1.1 : 1.5;

    const noiseGain = ctx.createGain();
    noiseGain.gain.setValueAtTime(0.0001, t);
    noiseGain.gain.linearRampToValueAtTime(0.72 * v * gainScale, t + 0.004);
    noiseGain.gain.exponentialRampToValueAtTime(0.0008, t + rDecay);

    noiseSrc.connect(noiseFilter).connect(noiseGain).connect(out);
    noiseSrc.onended = () => {
      try { noiseSrc.disconnect(); noiseFilter.disconnect(); noiseGain.disconnect(); } catch (_) {}
      if (effBody <= 0.01) releaseVoice();
    };
    noiseSrc.start(t, Math.random() * 1.4, rDecay + 0.02);

    // 2. Clack Transiente (triangle pitch-drop rapido per pietra su pietra/legno)
    if (effClack > 0.01) {
      const osc = ctx.createOscillator();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(rFreq * 2.0, t);
      osc.frequency.exponentialRampToValueAtTime(Math.max(80, rFreq * 0.33), t + 0.015);

      const oscGain = ctx.createGain();
      oscGain.gain.setValueAtTime(0.0001, t);
      oscGain.gain.linearRampToValueAtTime(0.48 * v * effClack * gainScale, t + 0.002);
      oscGain.gain.exponentialRampToValueAtTime(0.0008, t + 0.018);

      osc.connect(oscGain).connect(out);
      osc.onended = () => {
        try { osc.disconnect(); oscGain.disconnect(); } catch (_) {}
      };
      osc.start(t);
      osc.stop(t + 0.025);
    }

    // 3. Corpo / Massa Pietra (risonanza bassa)
    if (effBody > 0.01) {
      const bodyFreq = Math.max(85, rFreq * 0.22);
      const bodyOsc = ctx.createOscillator();
      bodyOsc.type = 'sine';
      bodyOsc.frequency.setValueAtTime(bodyFreq * 1.25, t);
      bodyOsc.frequency.exponentialRampToValueAtTime(bodyFreq * 0.78, t + rDecay * 1.15);

      const bodyGain = ctx.createGain();
      bodyGain.gain.setValueAtTime(0.0001, t);
      bodyGain.gain.linearRampToValueAtTime(0.44 * v * effBody * gainScale, t + 0.004);
      bodyGain.gain.exponentialRampToValueAtTime(0.0008, t + rDecay * 1.3);

      bodyOsc.connect(bodyGain).connect(out);
      bodyOsc.onended = () => {
        try { bodyOsc.disconnect(); bodyGain.disconnect(); } catch (_) {}
        releaseVoice();
      };
      bodyOsc.start(t);
      bodyOsc.stop(t + rDecay * 1.35 + 0.02);
    }
  }

  /* =========================================================================
     MODULO 2 — ⛩️ GONG & RESET (IBRIDO BRILLANTE E RISONANTE — QUEST 3)
     ========================================================================= */

  playGong(worldPos = null, strength = 0.85, edgeRatio = 0.35) {
    this.unlock();
    if (!this.isReady()) return;

    if (worldPos) {
      this._setPannerPosition(this.buses.gong.panner, worldPos, true);
    }

    const ctx = this.ctx;
    const t = ctx.currentTime;
    const out = this.buses.gong.gain;
    const p = this.params.gong;
    const s = THREE.MathUtils.clamp(strength, 0.25, 1.0);
    const er = THREE.MathUtils.clamp(edgeRatio, 0, 1);

    // Voice Stealing morbido: max 2 gong sovrapposti
    while (this._activeGongVoices.length >= this._gongMaxVoices) {
      const oldest = this._activeGongVoices.shift();
      oldest.steal(t);
    }

    const master = ctx.createGain();
    master.gain.setValueAtTime(0.0001, t);
    master.gain.linearRampToValueAtTime(0.68 * s, t + 0.018);
    master.gain.exponentialRampToValueAtTime(0.0008, t + p.decay);
    master.connect(out);

    const oscNodes = [];
    const voice = {
      cleaned: false,
      timer: null,
      cleanup: () => {
        if (voice.cleaned) return;
        voice.cleaned = true;
        clearTimeout(voice.timer);
        const idx = this._activeGongVoices.indexOf(voice);
        if (idx !== -1) this._activeGongVoices.splice(idx, 1);
        oscNodes.forEach(({ osc, gain }) => {
          try { osc.disconnect(); gain.disconnect(); } catch (_) {}
        });
        try { master.disconnect(); } catch (_) {}
      },
      steal: (now) => {
        clearTimeout(voice.timer);
        try {
          master.gain.cancelScheduledValues(now);
          master.gain.setValueAtTime(Math.max(0.0001, master.gain.value), now);
          master.gain.exponentialRampToValueAtTime(0.0008, now + 0.15);
          oscNodes.forEach(({ osc }) => {
            try { osc.stop(now + 0.16); } catch (_) {}
          });
        } catch (_) {}
        voice.timer = setTimeout(() => voice.cleanup(), 180);
      },
    };

    this._activeGongVoices.push(voice);

    const ratios = [1, 1.414, 2.04, 2.73, 3.14, 4.1, 5.2];
    const edgeBoost = 0.45 + er * 0.75;

    ratios.forEach((ratio, i) => {
      const baseFreq = p.fund * ratio;
      const isHigh = i >= 2;
      const harmonicWeight = isHigh ? (p.brightness * edgeBoost) : (1.15 - er * 0.3);
      const amp = (1 / ratios.length) * Math.max(0.15, harmonicWeight);
      const decayMod = Math.max(0.6, p.decay / (1 + i * (0.48 - p.brightness * 0.18)));

      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(baseFreq, t);

      const oscGain = ctx.createGain();
      oscGain.gain.setValueAtTime(amp, t);
      oscGain.gain.exponentialRampToValueAtTime(0.0008, t + decayMod);

      osc.connect(oscGain).connect(master);
      osc.onended = () => {
        try { osc.disconnect(); oscGain.disconnect(); } catch (_) {}
      };
      osc.start(t);
      osc.stop(t + p.decay + 0.05);
      oscNodes.push({ osc, gain: oscGain });

      // Battimento / Shimmer sui 2 parziali chiave (i=1, 2) per risparmio CPU
      if (p.shimmer > 0.03 && (i === 1 || i === 2)) {
        const osc2 = ctx.createOscillator();
        osc2.type = 'sine';
        const detuneHz = (0.7 + i * 0.45) * (0.4 + p.shimmer * 1.1);
        osc2.frequency.setValueAtTime(baseFreq + detuneHz, t);

        const osc2Gain = ctx.createGain();
        osc2Gain.gain.setValueAtTime(amp * 0.65 * p.shimmer, t);
        osc2Gain.gain.exponentialRampToValueAtTime(0.0008, t + decayMod * 0.92);

        osc2.connect(osc2Gain).connect(master);
        osc2.onended = () => {
          try { osc2.disconnect(); osc2Gain.disconnect(); } catch (_) {}
        };
        osc2.start(t);
        osc2.stop(t + p.decay + 0.05);
        oscNodes.push({ osc: osc2, gain: osc2Gain });
      }
    });

    voice.timer = setTimeout(() => voice.cleanup(), (p.decay + 0.12) * 1000);

    // Transiente morbido del batacchio
    const hitSrc = ctx.createBufferSource();
    hitSrc.buffer = this.pinkNoise;
    const hitBp = ctx.createBiquadFilter();
    hitBp.type = 'bandpass';
    hitBp.frequency.value = 600 + er * 1800;
    hitBp.Q.value = 1.8;

    const hitGain = ctx.createGain();
    hitGain.gain.setValueAtTime(0.0001, t);
    hitGain.gain.linearRampToValueAtTime(0.28 * s, t + 0.004);
    hitGain.gain.exponentialRampToValueAtTime(0.0008, t + 0.045);

    hitSrc.connect(hitBp).connect(hitGain).connect(out);
    hitSrc.onended = () => {
      try { hitSrc.disconnect(); hitBp.disconnect(); hitGain.disconnect(); } catch (_) {}
    };
    hitSrc.start(t, Math.random(), 0.06);
  }

  playGongResetShimmer(worldPos = null, delaySec = 0.16) {
    if (!this.isReady()) return;

    if (worldPos) {
      this._setPannerPosition(this.buses.gong.panner, worldPos, false);
    }

    const ctx = this.ctx;
    const baseTime = ctx.currentTime + delaySec;
    const out = this.buses.gong.gain;
    const notes = [523.25, 587.33, 659.25, 783.99, 1046.5];

    notes.forEach((freq, idx) => {
      const t = baseTime + idx * 0.11;
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, t);

      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.linearRampToValueAtTime(0.16, t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0008, t + 1.6);

      osc.connect(g).connect(out);
      osc.onended = () => {
        try { osc.disconnect(); g.disconnect(); } catch (_) {}
      };
      osc.start(t);
      osc.stop(t + 1.65);
    });
  }

  /* =========================================================================
     MODULO 3 — 🧹 SABBIA (RASTRELLO, MANO CHE SPIANA, SASSO TRASCINATO)
     ========================================================================= */

  /**
   * Segnala movimento attivo sulla sabbia asciutta nel frame corrente.
   * Viene aggregato in `update()`, mantenendo la sorgente più intensa.
   * @param {number} normSpeed Velocità normalizzata [0..1].
   * @param {THREE.Vector3} worldPos Posizione di contatto in coordinate mondo.
   * @param {'rake'|'hand'|'rock'} [mode='rake']
   */
  reportSandMotion(normSpeed, worldPos, mode = 'rake') {
    const v = THREE.MathUtils.clamp(normSpeed, 0, 1);
    if (v <= 0.01) return;

    if (v >= this._sandFrameSpeed) {
      this._sandFrameSpeed = v;
      this._sandFrameMode = mode;
      if (worldPos) {
        this._sandActivePos.copy(worldPos);
        this._hasSandPos = true;
      }
      this._sandLastActiveMs = performance.now();
    }
  }

  _ensureSandNode() {
    if (this._sandNode) return this._sandNode;
    if (!this.isReady()) return null;

    const ctx = this.ctx;
    const src = ctx.createBufferSource();
    src.buffer = this.pinkNoise;
    src.loop = true;

    const bpLow = ctx.createBiquadFilter();
    bpLow.type = 'bandpass';
    bpLow.frequency.value = 900;
    bpLow.Q.value = 1.4;

    const bpHigh = ctx.createBiquadFilter();
    bpHigh.type = 'bandpass';
    bpHigh.frequency.value = 2800;
    bpHigh.Q.value = 2.0;

    const gLow = ctx.createGain();
    gLow.gain.value = 0.6;
    const gHigh = ctx.createGain();
    gHigh.gain.value = 0.45;

    const master = ctx.createGain();
    master.gain.value = 0.0001;

    src.connect(bpLow).connect(gLow).connect(master);
    src.connect(bpHigh).connect(gHigh).connect(master);
    master.connect(this.buses.sand.gain);

    src.start();
    this._sandNode = { src, bpLow, bpHigh, gLow, gHigh, master };
    return this._sandNode;
  }

  _stopSandNode(immediate = false) {
    clearTimeout(this._sandIdleTimer);
    this._sandIdleTimer = null;
    if (!this._sandNode) return;

    const old = this._sandNode;
    this._sandNode = null;

    if (immediate || !this.ctx) {
      try {
        old.src.stop();
        old.src.disconnect();
        old.bpLow.disconnect();
        old.bpHigh.disconnect();
        old.gLow.disconnect();
        old.gHigh.disconnect();
        old.master.disconnect();
      } catch (_) {}
      return;
    }

    try {
      old.master.gain.setTargetAtTime(0.0001, this.ctx.currentTime, 0.04);
    } catch (_) {}

    setTimeout(() => {
      try {
        old.src.stop();
        old.src.disconnect();
        old.bpLow.disconnect();
        old.bpHigh.disconnect();
        old.gLow.disconnect();
        old.gHigh.disconnect();
        old.master.disconnect();
      } catch (_) {}
    }, 180);
  }

  _updateSandAudio(nowMs) {
    const speed = this._sandFrameSpeed;
    const mode = this._sandFrameMode;
    this._sandFrameSpeed = 0;

    if (speed > 0.01 && this.isReady()) {
      clearTimeout(this._sandIdleTimer);
      this._sandIdleTimer = null;

      const node = this._ensureSandNode();
      if (!node) return;

      if (this._hasSandPos) {
        this._setPannerPosition(this.buses.sand.panner, this._sandActivePos, false);
      }

      let grain = this.params.rake.grain;
      let pressure = this.params.rake.pressure;
      if (mode === 'hand') {
        grain = 0.35;
        pressure = 0.42;
      } else if (mode === 'rock') {
        grain = 0.72;
        pressure = 0.48;
      }

      const now = this.ctx.currentTime;
      const grainShift = 1.25 - grain * 0.55;
      node.bpLow.frequency.setTargetAtTime((750 + speed * 480) * grainShift, now, 0.04);
      node.bpHigh.frequency.setTargetAtTime((2300 + speed * 1700) * grainShift, now, 0.04);

      const targetGain = (0.06 + speed * 0.40) * pressure;
      node.master.gain.setTargetAtTime(targetGain, now, 0.05);
    } else if (this._sandNode && nowMs - this._sandLastActiveMs > SAND_HOLD_MS) {
      this._sandNode.master.gain.setTargetAtTime(0.0001, this.ctx.currentTime, 0.05);
      if (!this._sandIdleTimer) {
        this._sandIdleTimer = setTimeout(() => this._stopSandNode(true), IDLE_DISCONNECT_MS);
      }
    }
  }

  /* =========================================================================
     MODULO 4 — 🔥 FIAMMIFERO & INCENSO
     ========================================================================= */

  playMatchStrike(worldPos = null) {
    this.unlock();
    if (!this.isReady()) return;

    if (worldPos) {
      this._setPannerPosition(this.buses.match.panner, worldPos, true);
    }

    const ctx = this.ctx;
    const t = ctx.currentTime;
    const out = this.buses.match.gain;

    const src = ctx.createBufferSource();
    src.buffer = this.whiteNoise;

    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.setValueAtTime(1900, t);

    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.setValueAtTime(2800, t);
    bp.frequency.exponentialRampToValueAtTime(4800, t + 0.11);
    bp.Q.value = 2.4;

    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(0.55, t + 0.025);
    g.gain.exponentialRampToValueAtTime(0.0008, t + 0.14);

    src.connect(hp).connect(bp).connect(g).connect(out);
    src.onended = () => {
      try { src.disconnect(); hp.disconnect(); bp.disconnect(); g.disconnect(); } catch (_) {}
    };
    src.start(t, Math.random() * 1.2, 0.16);
  }

  playMatchIgnite(worldPos = null) {
    if (!this.isReady()) return;

    if (worldPos) {
      this._setPannerPosition(this.buses.match.panner, worldPos, true);
    }

    const ctx = this.ctx;
    const t = ctx.currentTime;
    const out = this.buses.match.gain;

    const src = ctx.createBufferSource();
    src.buffer = this.pinkNoise;

    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(2400, t);
    lp.frequency.exponentialRampToValueAtTime(280, t + 0.36);
    lp.Q.value = 1.6;

    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(0.72, t + 0.03);
    g.gain.exponentialRampToValueAtTime(0.0008, t + 0.42);

    src.connect(lp).connect(g).connect(out);
    src.onended = () => {
      try { src.disconnect(); lp.disconnect(); g.disconnect(); } catch (_) {}
    };
    src.start(t, Math.random() * 1.0, 0.45);

    const popSrc = ctx.createBufferSource();
    popSrc.buffer = this.whiteNoise;
    const popBp = ctx.createBiquadFilter();
    popBp.type = 'bandpass';
    popBp.frequency.value = 3400;
    popBp.Q.value = 3.0;

    const popG = ctx.createGain();
    popG.gain.setValueAtTime(0.0001, t + 0.04);
    popG.gain.linearRampToValueAtTime(0.28, t + 0.05);
    popG.gain.exponentialRampToValueAtTime(0.0008, t + 0.12);

    popSrc.connect(popBp).connect(popG).connect(out);
    popSrc.onended = () => {
      try { popSrc.disconnect(); popBp.disconnect(); popG.disconnect(); } catch (_) {}
    };
    popSrc.start(t + 0.04, Math.random(), 0.1);
  }

  /**
   * Leggero soffio d'aria quando il fiammifero viene spento agitando la mano.
   */
  playMatchExtinguish(worldPos = null) {
    if (!this.isReady()) return;

    if (worldPos) {
      this._setPannerPosition(this.buses.match.panner, worldPos, true);
    }

    const ctx = this.ctx;
    const t = ctx.currentTime;
    const out = this.buses.match.gain;

    const src = ctx.createBufferSource();
    src.buffer = this.pinkNoise;

    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.setValueAtTime(1400, t);
    bp.frequency.exponentialRampToValueAtTime(340, t + 0.14);
    bp.Q.value = 1.4;

    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(0.24, t + 0.015);
    g.gain.exponentialRampToValueAtTime(0.0008, t + 0.16);

    src.connect(bp).connect(g).connect(out);
    src.onended = () => {
      try { src.disconnect(); bp.disconnect(); g.disconnect(); } catch (_) {}
    };
    src.start(t, Math.random() * 1.4, 0.18);
  }

  /**
   * Breve sfrigolio di innesco quando la fiamma del fiammifero accende la punta dell'incenso.
   */
  playIncenseIgnite(worldPos = null) {
    if (!this.isReady()) return;

    if (worldPos) {
      this._setPannerPosition(this.buses.incense.panner, worldPos, true);
    }

    const ctx = this.ctx;
    const t = ctx.currentTime;
    const out = this.buses.incense.gain;

    const src = ctx.createBufferSource();
    src.buffer = this.whiteNoise;
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.setValueAtTime(3200, t);
    bp.frequency.exponentialRampToValueAtTime(1400, t + 0.18);
    bp.Q.value = 2.6;

    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(0.22, t + 0.015);
    g.gain.exponentialRampToValueAtTime(0.0008, t + 0.22);

    src.connect(bp).connect(g).connect(out);
    src.onended = () => {
      try { src.disconnect(); bp.disconnect(); g.disconnect(); } catch (_) {}
    };
    src.start(t, Math.random() * 1.3, 0.24);
  }

  setIncenseBurning(active, worldPos = null) {
    this._incenseShouldBurn = !!active;
    if (worldPos) {
      this._incenseWorldPos.copy(worldPos);
      this._hasIncensePos = true;
    }

    if (!active) {
      this._stopIncenseNode();
    } else if (this.isReady()) {
      this._startIncenseNode();
    }
  }

  updateIncensePosition(worldPos) {
    if (!worldPos) return;
    this._incenseWorldPos.copy(worldPos);
    this._hasIncensePos = true;
    if (this.buses.incense && this.isReady()) {
      this._setPannerPosition(this.buses.incense.panner, this._incenseWorldPos, false);
    }
  }

  _startIncenseNode() {
    if (this._incenseNode || !this.isReady()) return;

    if (this._hasIncensePos) {
      this._setPannerPosition(this.buses.incense.panner, this._incenseWorldPos, true);
    }

    const ctx = this.ctx;
    const now = ctx.currentTime;
    const out = this.buses.incense.gain;

    const bedSrc = ctx.createBufferSource();
    bedSrc.buffer = this.pinkNoise;
    bedSrc.loop = true;

    const bedBp = ctx.createBiquadFilter();
    bedBp.type = 'bandpass';
    bedBp.frequency.value = 3800;
    bedBp.Q.value = 1.8;

    const bedGain = ctx.createGain();
    bedGain.gain.setValueAtTime(0.0001, now);
    bedGain.gain.setTargetAtTime(0.025 * this.params.incense.crackleIntensity, now, 0.25);

    bedSrc.connect(bedBp).connect(bedGain).connect(out);
    bedSrc.start(now);

    const state = { bedSrc, bedBp, bedGain, timer: null };
    this._incenseNode = state;

    const scheduleCrackle = () => {
      if (this._incenseNode !== state) return;
      const intensity = this.params.incense.crackleIntensity;
      const delayMs = 160 + Math.random() * (680 - intensity * 380);

      if (this.isReady()) {
        const t = this.ctx.currentTime;
        const cSrc = this.ctx.createBufferSource();
        cSrc.buffer = this.whiteNoise;
        const bp = this.ctx.createBiquadFilter();
        bp.type = 'bandpass';
        bp.frequency.value = 2600 + Math.random() * 3400;
        bp.Q.value = 3.5;

        const g = this.ctx.createGain();
        g.gain.setValueAtTime(0.0001, t);
        g.gain.linearRampToValueAtTime((0.055 + Math.random() * 0.13) * intensity, t + 0.002);
        g.gain.exponentialRampToValueAtTime(0.0008, t + 0.014 + Math.random() * 0.016);

        cSrc.connect(bp).connect(g).connect(out);
        cSrc.onended = () => {
          try { cSrc.disconnect(); bp.disconnect(); g.disconnect(); } catch (_) {}
        };
        cSrc.start(t, Math.random() * 1.6, 0.04);
      }
      state.timer = setTimeout(scheduleCrackle, delayMs);
    };
    scheduleCrackle();
  }

  _stopIncenseNode() {
    if (!this._incenseNode) return;
    const old = this._incenseNode;
    this._incenseNode = null;
    clearTimeout(old.timer);

    if (this.ctx) {
      try {
        old.bedGain.gain.setTargetAtTime(0.0001, this.ctx.currentTime, 0.12);
      } catch (_) {}
    }

    setTimeout(() => {
      try {
        old.bedSrc.stop();
        old.bedSrc.disconnect();
        old.bedBp.disconnect();
        old.bedGain.disconnect();
      } catch (_) {}
    }, 300);
  }

  /* =========================================================================
     MODULO 5 — 💧 ACQUA & KOI (NATIVE WEB AUDIO ULTRA-LEGGERO QUEST 3)
     ========================================================================= */

  _tryAcquirePondVoice() {
    if (this._pondVoiceCount >= this._pondMaxVoices) return false;
    this._pondVoiceCount++;
    return true;
  }

  _releasePondVoice() {
    this._pondVoiceCount = Math.max(0, this._pondVoiceCount - 1);
  }

  _spawnMinnaertBubble(f0, ratio, durSec, amp, delaySec = 0) {
    if (!this.isReady() || !this._tryAcquirePondVoice()) return;

    const ctx = this.ctx;
    const t = ctx.currentTime + delaySec;
    const out = this.buses.pond.gain;
    const clarityScale = 0.78 + this.params.pond.clarity * 0.44;
    const startF = Math.max(80, f0 * clarityScale);

    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(startF, t);
    osc.frequency.exponentialRampToValueAtTime(startF * ratio, t + durSec);

    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(amp, t + Math.min(0.006, durSec * 0.2));
    g.gain.exponentialRampToValueAtTime(0.0008, t + durSec);

    osc.connect(g).connect(out);
    osc.onended = () => {
      try { osc.disconnect(); g.disconnect(); } catch (_) {}
      this._releasePondVoice();
    };
    osc.start(t);
    osc.stop(t + durSec + 0.015);
  }

  _spawnWaterSplash(freqHz, q, durSec, amp, delaySec = 0) {
    if (!this.isReady() || !this._tryAcquirePondVoice()) return;

    const ctx = this.ctx;
    const t = ctx.currentTime + delaySec;
    const out = this.buses.pond.gain;
    const clarityScale = 0.75 + this.params.pond.clarity * 0.5;

    const src = ctx.createBufferSource();
    src.buffer = this.whiteNoise;
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.setValueAtTime(freqHz * clarityScale, t);
    bp.Q.value = q;

    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(amp, t + 0.004);
    g.gain.exponentialRampToValueAtTime(0.0008, t + durSec);

    src.connect(bp).connect(g).connect(out);
    src.onended = () => {
      try { src.disconnect(); bp.disconnect(); g.disconnect(); } catch (_) {}
      this._releasePondVoice();
    };
    src.start(t, Math.random() * 1.8, durSec + 0.015);
  }

  reportPondWake(normSpeed, worldPos) {
    const v = THREE.MathUtils.clamp(normSpeed, 0, 1);
    if (v <= 0.02) return;

    if (v >= this._wakeFrameSpeed) {
      this._wakeFrameSpeed = v;
      if (worldPos) {
        this._wakeActivePos.copy(worldPos);
        this._hasWakePos = true;
      }
      this._wakeLastActiveMs = performance.now();
    }
  }

  _ensurePondWakeNode() {
    if (this._pondWakeNode) return this._pondWakeNode;
    if (!this.isReady()) return null;

    const ctx = this.ctx;
    const src = ctx.createBufferSource();
    src.buffer = this.waterLoopBuffer;
    src.loop = true;

    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 500;
    bp.Q.value = 1.6;

    const gain = ctx.createGain();
    gain.gain.value = 0.0001;

    src.connect(bp).connect(gain).connect(this.buses.pond.gain);
    src.start();
    this._pondWakeNode = { src, bp, gain };
    return this._pondWakeNode;
  }

  _stopPondWakeNode(immediate = false) {
    clearTimeout(this._pondWakeIdleTimer);
    this._pondWakeIdleTimer = null;
    if (!this._pondWakeNode) return;

    const old = this._pondWakeNode;
    this._pondWakeNode = null;

    if (immediate || !this.ctx) {
      try {
        old.src.stop();
        old.src.disconnect();
        old.bp.disconnect();
        old.gain.disconnect();
      } catch (_) {}
      return;
    }

    try {
      old.gain.gain.setTargetAtTime(0.0001, this.ctx.currentTime, 0.05);
    } catch (_) {}

    setTimeout(() => {
      try {
        old.src.stop();
        old.src.disconnect();
        old.bp.disconnect();
        old.gain.disconnect();
      } catch (_) {}
    }, 180);
  }

  _updatePondWakeAudio(nowMs) {
    const v = this._wakeFrameSpeed;
    this._wakeFrameSpeed = 0;

    if (v > 0.02 && this.isReady()) {
      clearTimeout(this._pondWakeIdleTimer);
      this._pondWakeIdleTimer = null;

      const node = this._ensurePondWakeNode();
      if (!node) return;

      if (this._hasWakePos) {
        this._setPannerPosition(this.buses.pond.panner, this._wakeActivePos, false);
      }

      const now = this.ctx.currentTime;
      const clarityScale = 0.8 + this.params.pond.clarity * 0.45;
      node.bp.frequency.setTargetAtTime((350 + v * 1150) * clarityScale, now, 0.04);
      node.gain.gain.setTargetAtTime(v * 0.34, now, 0.05);

      if (v > 0.08 && nowMs - this._lastWakeBubbleTime >= 65) {
        this._lastWakeBubbleTime = nowMs;
        const f0 = 380 + v * 720 + Math.random() * 260;
        const dur = 0.03 + (1 - v) * 0.025;
        this._spawnMinnaertBubble(f0, 1.85, dur, 0.09 + v * 0.14, 0);
      }
    } else if (this._pondWakeNode && nowMs - this._wakeLastActiveMs > WAKE_HOLD_MS) {
      this._pondWakeNode.gain.gain.setTargetAtTime(0.0001, this.ctx.currentTime, 0.05);
      if (!this._pondWakeIdleTimer) {
        this._pondWakeIdleTimer = setTimeout(() => this._stopPondWakeNode(true), IDLE_DISCONNECT_MS);
      }
    }
  }

  playWaterTouch(worldPos = null, strength = 0.82) {
    if (!this.isReady()) return;

    if (worldPos) {
      this._setPannerPosition(this.buses.pond.panner, worldPos, true);
    }

    const s = THREE.MathUtils.clamp(strength, 0.2, 1.0);
    const f0 = 460 + Math.random() * 90;
    this._spawnMinnaertBubble(f0, 1.92, 0.045, 0.28 * s, 0);
    this._spawnWaterSplash(3000, 2.2, 0.016, 0.16 * s, 0);
    const reboundDelay = 0.035 + Math.random() * 0.03;
    this._spawnMinnaertBubble(f0 * 1.58, 1.75, 0.034, 0.14 * s, reboundDelay);
  }

  playWaterAmbientDrop(worldPos = null) {
    if (!this.isReady()) return;

    if (worldPos) {
      this._setPannerPosition(this.buses.pond.panner, worldPos, true);
    }

    const f0 = 620 + Math.random() * 480;
    const dur = 0.032 + Math.random() * 0.022;
    this._spawnMinnaertBubble(f0, 1.8, dur, 0.065, 0);
  }

  playWaterPlunk(worldPos = null, strength = 0.88) {
    if (!this.isReady()) return;

    if (worldPos) {
      this._setPannerPosition(this.buses.pond.panner, worldPos, true);
    }

    const s = THREE.MathUtils.clamp(strength, 0.35, 1.15);
    this._spawnMinnaertBubble(115, 2.0, 0.075, 0.34 * s, 0);
    this._spawnMinnaertBubble(340, 2.52, 0.068, 0.26 * s, 0.014);
    this._spawnWaterSplash(2400, 1.5, 0.035, 0.19 * s, 0.01);
    this._spawnMinnaertBubble(820 + Math.random() * 160, 1.8, 0.032, 0.12 * s, 0.032);
    this._spawnWaterSplash(3400, 2.6, 0.022, 0.11 * s, 0.058);
    this._spawnMinnaertBubble(1180 + Math.random() * 220, 1.7, 0.028, 0.09 * s, 0.088);
  }

  playKoiSwim(worldPos = null, intensity = 0.8) {
    if (!this.isReady()) return;

    const perfNow = performance.now();
    if (perfNow - this._lastKoiSwimTime < 220) return;
    this._lastKoiSwimTime = perfNow;

    if (worldPos) {
      this._setPannerPosition(this.buses.pond.panner, worldPos, true);
    }

    const s = THREE.MathUtils.clamp(intensity, 0.35, 1.0);
    if (this._tryAcquirePondVoice()) {
      const ctx = this.ctx;
      const t = ctx.currentTime;
      const src = ctx.createBufferSource();
      src.buffer = this.waterLoopBuffer;

      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.setValueAtTime(150, t);
      lp.frequency.exponentialRampToValueAtTime(420, t + 0.11);
      lp.frequency.exponentialRampToValueAtTime(140, t + 0.24);
      lp.Q.value = 1.8;

      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.linearRampToValueAtTime(0.38 * s, t + 0.06);
      g.gain.exponentialRampToValueAtTime(0.0008, t + 0.26);

      src.connect(lp).connect(g).connect(this.buses.pond.gain);
      src.onended = () => {
        try { src.disconnect(); lp.disconnect(); g.disconnect(); } catch (_) {}
        this._releasePondVoice();
      };
      src.start(t, Math.random() * 2.5, 0.28);
    }

    const count = Math.random() > 0.45 ? 3 : 2;
    for (let i = 0; i < count; i++) {
      const d = 0.04 + i * 0.055 + Math.random() * 0.02;
      this._spawnMinnaertBubble(215 + Math.random() * 65, 2.15, 0.055, 0.14 * s, d);
    }
  }

  playKoiSurface(worldPos = null) {
    if (!this.isReady()) return;

    if (worldPos) {
      this._setPannerPosition(this.buses.pond.panner, worldPos, true);
    }

    this._spawnMinnaertBubble(260 + Math.random() * 30, 2.6, 0.075, 0.24, 0);
    this._spawnWaterSplash(2600, 1.9, 0.028, 0.11, 0.02);
    this._spawnMinnaertBubble(760 + Math.random() * 140, 1.7, 0.032, 0.10, 0.055);
    this._spawnMinnaertBubble(1020 + Math.random() * 180, 1.65, 0.028, 0.07, 0.105);
  }

  /* =========================================================================
     MODULO EXTRA LEGGERO — 🍃 POTATURA FOGLIE SECCHE BONSAI
     ========================================================================= */

  playLeafPluck(worldPos = null) {
    if (!this.isReady()) return;

    if (worldPos) {
      this._setPannerPosition(this.buses.leaf.panner, worldPos, true);
    }

    const ctx = this.ctx;
    const t = ctx.currentTime;
    const out = this.buses.leaf.gain;

    const src = ctx.createBufferSource();
    src.buffer = this.whiteNoise;

    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.setValueAtTime(3600 + Math.random() * 1100, t);
    bp.Q.value = 2.5;

    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(0.16, t + 0.004);
    g.gain.exponentialRampToValueAtTime(0.0008, t + 0.042);

    src.connect(bp).connect(g).connect(out);
    src.onended = () => {
      try { src.disconnect(); bp.disconnect(); g.disconnect(); } catch (_) {}
    };
    src.start(t, Math.random() * 1.5, 0.05);
  }

  /* =========================================================================
     AGGIORNAMENTO FRAME-BY-FRAME (DA CHIAMARE DOPO sceneManager.render())
     ========================================================================= */

  _syncGardenSpatialAnchors() {
    const garden = this.garden;
    if (!garden?.group?.visible) return;

    // Aggiorna posizione gong (per la coda risonante se il giardino/ancora si muove)
    if (garden.gong?.userData?.plateGroup) {
      this._tempPos.set(0, -0.07, 0);
      garden.gong.userData.plateGroup.localToWorld(this._tempPos);
      this._setPannerPosition(this.buses.gong.panner, this._tempPos, false);
    }
  }

  update() {
    const gardenGroup = this.garden?.group ?? null;

    // Reset automatico dei nodi di attrito/incenso quando il giardino viene rigenerato dal gong
    // (lasciando risuonare la coda del gong e lo shimmer di reset senza tagli bruschi)
    if (gardenGroup && this._trackedGardenGroup && this._trackedGardenGroup !== gardenGroup) {
      this._stopSandNode(true);
      this._stopPondWakeNode(true);
      this._stopIncenseNode();
      this._incenseShouldBurn = false;
    }
    if (gardenGroup) {
      this._trackedGardenGroup = gardenGroup;
    }

    if (!this.ctx) return;

    this._syncListenerPose(false);

    const gardenVisible = !!gardenGroup?.visible;

    if (!this.isReady()) return;

    if (gardenVisible) {
      this._syncGardenSpatialAnchors();
      if (this._incenseShouldBurn && !this._incenseNode) {
        this._startIncenseNode();
      }
    } else if (this._incenseNode) {
      this._stopIncenseNode();
    }

    const nowMs = performance.now();
    this._updateSandAudio(nowMs);
    this._updatePondWakeAudio(nowMs);
  }
}
