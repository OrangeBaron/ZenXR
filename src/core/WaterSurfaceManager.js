/**
 * Responsabilità unica (SRP): animare lo shader dell'acqua del laghetto (tempo,
 * sincronizzazione con l'illuminazione della scena) e generare increspature
 * radiali reattive quando sassi, dita in hand-tracking o il rastrello toccano
 * lo specchio d'acqua, più lievi onde meditative ambientali.
 *
 * Non alloca oggetti nel loop di rendering e si adatta automaticamente al
 * reset del giardino tramite il riferimento dinamico `this.garden`.
 */
import * as THREE from 'three';
import { isInsidePond } from '../entities/PondGenerator.js';
import { MAX_WATER_RIPPLES } from '../utils/WaterShaderFactory.js';

const HAND_RIPPLE_MIN_SPEED = 0.085; // m/s: sotto questa soglia il dito fermo non genera onde continue
const HAND_RIPPLE_MIN_MOVE = 0.018;  // m: spostamento minimo dall'ultima onda generata

export class WaterSurfaceManager {
  /**
   * @param {Object} options
   * @param {import('../entities/GardenBase.js').GardenBase} options.garden
   * @param {import('./SceneManager.js').SceneManager} options.sceneManager
   * @param {import('./HandTrackingManager.js').HandTrackingManager} [options.handTrackingManager]
   * @param {import('./AudioManager.js').AudioManager} [options.audioManager]
   */
  constructor({ garden, sceneManager, handTrackingManager = null, audioManager = null }) {
    this.garden = garden;
    this.sceneManager = sceneManager;
    this.handTrackingManager = handTrackingManager;
    this.audioManager = audioManager;

    this.clock = new THREE.Clock();
    this.elapsed = 0;

    this._trackedPond = null;
    this._rippleCursor = 0;
    this._lastRippleTime = 0;
    this._nextAmbientTime = 2.8;

    this._rockWaterStates = new Map();
    this._handStates = [
      this._createHandState(),
      this._createHandState(),
    ];
    this._rakeLastRipple = 0;

    // Variabili pre-allocate per zero garbage collection nel loop XR
    this._tempPos = new THREE.Vector3();
    this._prevSmoothPos = new THREE.Vector3();
    this._tempLightDir = new THREE.Vector3();
    this._audioWorldPos = new THREE.Vector3();
  }

  _createHandState() {
    return {
      initialized: false,
      wasInWater: false,
      smoothPos: new THREE.Vector3(),
      lastRipplePos: new THREE.Vector3(),
      smoothSpeed: 0,
      lastRippleAt: -10,
    };
  }

  /**
   * Inserisce una nuova increspatura radiale nello slot circolare dello shader
   * (coordinate locali rispetto a `pond`).
   */
  _spawnRipple(uniforms, localX, localZ, strength = 0.7) {
    const slot = uniforms.uRipples.value[this._rippleCursor];
    slot.set(localX, localZ, this.elapsed, strength);
    this._rippleCursor = (this._rippleCursor + 1) % MAX_WATER_RIPPLES;
    this._lastRippleTime = this.elapsed;
  }

  /**
   * API pubblica per generare un'increspatura esterna (es. guizzo delle carpe Koi
   * o tocco virtuale) espressa in coordinate locali del laghetto.
   */
  spawnRipple(localX, localZ, strength = 0.45) {
    const uniforms = this.garden?.pond?.userData?.waterUniforms;
    if (!uniforms) return;
    this._spawnRipple(uniforms, localX, localZ, strength);
  }

  _syncLighting(uniforms) {
    if (!this.sceneManager) return;

    const dirLight = this.sceneManager.dirLight;
    if (dirLight) {
      this._tempLightDir.copy(dirLight.position);
      if (this._tempLightDir.lengthSq() > 1e-6) {
        this._tempLightDir.normalize();
        uniforms.uLightDir.value.copy(this._tempLightDir);
      }
      const boost = THREE.MathUtils.clamp(dirLight.intensity / 1.5, 0.3, 1.8);
      uniforms.uLightColor.value.copy(dirLight.color).multiplyScalar(boost);
    }

    const hemiLight = this.sceneManager.hemiLight;
    if (hemiLight) {
      const hBoost = THREE.MathUtils.clamp(hemiLight.intensity / 1.2, 0.35, 1.6);
      uniforms.uSkyColor.value.copy(hemiLight.color).multiplyScalar(hBoost);
      uniforms.uGroundColor.value.copy(hemiLight.groundColor).multiplyScalar(hBoost);
    }
  }

  _checkRockRipples(pond, uniforms, waterSurfaceY) {
    const rocks = this.garden.rocks;
    if (!rocks?.length) return;

    for (let i = 0; i < rocks.length; i++) {
      const rock = rocks[i];
      if (!rock.parent) continue;

      const rx = rock.position.x;
      const ry = rock.position.y;
      const rz = rock.position.z;
      const radius = rock.userData?.radius || 0.03;

      const inPond = isInsidePond(pond, rx, rz, -0.005);
      const isTouchingWater = inPond && ry - radius <= waterSurfaceY && ry + radius >= waterSurfaceY - 0.035;
      const isBelowSurface = inPond && ry < waterSurfaceY;

      let state = this._rockWaterStates.get(rock);
      if (!state) {
        state = { wasBelow: isBelowSurface, lastX: rx, lastZ: rz, lastRippleAt: -10 };
        this._rockWaterStates.set(rock, state);
      }

      // 1. Ingresso in acqua (tuffo del sasso): increspatura netta + suono plunk spazializzato
      if (isBelowSurface && !state.wasBelow && this.elapsed - state.lastRippleAt > 0.20) {
        const strength = THREE.MathUtils.clamp(0.65 + radius * 10.0, 0.75, 1.15);
        this._spawnRipple(uniforms, rx - pond.position.x, rz - pond.position.z, strength);
        if (this.audioManager) {
          this._audioWorldPos.set(rx, waterSurfaceY, rz);
          this.garden.group.localToWorld(this._audioWorldPos);
          this.audioManager.playWaterPlunk(this._audioWorldPos, strength);
        }
        state.lastRippleAt = this.elapsed;
        state.lastX = rx;
        state.lastZ = rz;
      } else if (isTouchingWater && this.elapsed - state.lastRippleAt > 0.24) {
        // 2. Movimento del sasso a pelo d'acqua: lievi scie concentriche
        const moved = Math.hypot(rx - state.lastX, rz - state.lastZ);
        if (moved > 0.014) {
          this._spawnRipple(uniforms, rx - pond.position.x, rz - pond.position.z, 0.52);
          if (this.audioManager) {
            this._audioWorldPos.set(rx, waterSurfaceY, rz);
            this.garden.group.localToWorld(this._audioWorldPos);
            this.audioManager.playWaterTouch(this._audioWorldPos, 0.45);
          }
          state.lastRippleAt = this.elapsed;
          state.lastX = rx;
          state.lastZ = rz;
        }
      }

      state.wasBelow = isBelowSurface;
    }
  }

  _checkHandRipples(pond, uniforms, waterSurfaceY, dt) {
    const hands = this.handTrackingManager?.hands;
    if (!hands?.length) return;

    for (let i = 0; i < hands.length; i++) {
      let state = this._handStates[i];
      if (!state) {
        state = this._createHandState();
        this._handStates[i] = state;
      }

      const tip = hands[i].joints?.['index-finger-tip'];
      if (!tip || !tip.visible) {
        state.initialized = false;
        state.wasInWater = false;
        state.smoothSpeed = 0;
        continue;
      }

      tip.getWorldPosition(this._tempPos);
      this.garden.group.worldToLocal(this._tempPos);

      // Filtro anti-jitter sul polpastrello: evita che il tremolio XR del dito fermo generi onde
      if (!state.initialized || state.smoothPos.distanceTo(this._tempPos) > 0.28) {
        state.smoothPos.copy(this._tempPos);
        state.smoothSpeed = 0;
        state.initialized = true;
      } else {
        this._prevSmoothPos.copy(state.smoothPos);
        const posAlpha = 1 - Math.exp(-dt / 0.05);
        state.smoothPos.lerp(this._tempPos, posAlpha);
        const instSpeed = state.smoothPos.distanceTo(this._prevSmoothPos) / Math.max(0.004, dt);
        const spdAlpha = 1 - Math.exp(-dt / 0.06);
        state.smoothSpeed += (instSpeed - state.smoothSpeed) * spdAlpha;
      }

      const x = state.smoothPos.x;
      const y = state.smoothPos.y;
      const z = state.smoothPos.z;

      const inWater =
        y <= waterSurfaceY + 0.025 &&
        y >= waterSurfaceY - 0.18 &&
        isInsidePond(pond, x, z, -0.004);

      if (inWater) {
        const localX = x - pond.position.x;
        const localZ = z - pond.position.z;

        if (!state.wasInWater) {
          // 1. Ingresso iniziale in acqua: una singola onda concentrica + suono tocco acqua
          if (this.elapsed - state.lastRippleAt > 0.25) {
            const entryStrength = THREE.MathUtils.clamp(0.38 + state.smoothSpeed * 0.75, 0.4, 0.88);
            this._spawnRipple(uniforms, localX, localZ, entryStrength);
            if (this.audioManager) {
              this._audioWorldPos.set(x, waterSurfaceY, z);
              this.garden.group.localToWorld(this._audioWorldPos);
              this.audioManager.playWaterTouch(this._audioWorldPos, entryStrength);
            }
            state.lastRipplePos.copy(state.smoothPos);
            state.lastRippleAt = this.elapsed;
          }
        } else if (state.smoothSpeed >= HAND_RIPPLE_MIN_SPEED) {
          // Scia sonora liquida continua proporzionale alla velocità del dito in acqua
          if (this.audioManager) {
            const wakeNorm = THREE.MathUtils.clamp(
              (state.smoothSpeed - HAND_RIPPLE_MIN_SPEED) / 0.52,
              0.05,
              1.0
            );
            this._audioWorldPos.set(x, waterSurfaceY, z);
            this.garden.group.localToWorld(this._audioWorldPos);
            this.audioManager.reportPondWake(wakeNorm, this._audioWorldPos);
          }

          // 2. Dito già immerso: genera onde visive SOLO se si muove oltre la soglia di velocità
          if (this.elapsed - state.lastRippleAt > 0.18) {
            const moved = Math.hypot(x - state.lastRipplePos.x, z - state.lastRipplePos.z);
            if (moved >= HAND_RIPPLE_MIN_MOVE) {
              const moveStrength = THREE.MathUtils.clamp(0.32 + state.smoothSpeed * 1.05, 0.35, 0.92);
              this._spawnRipple(uniforms, localX, localZ, moveStrength);
              state.lastRipplePos.copy(state.smoothPos);
              state.lastRippleAt = this.elapsed;
            }
          }
        }
      }

      state.wasInWater = inWater;
    }
  }

  _checkRakeRipple(pond, uniforms, waterSurfaceY) {
    const rake = this.garden.rake;
    if (!rake || this.elapsed - this._rakeLastRipple < 0.28) return;

    // Controlla il dente centrale del rastrello
    const centerTooth = rake.children[4];
    if (!centerTooth) return;

    this._tempPos.set(0, -0.025, 0);
    centerTooth.localToWorld(this._tempPos);
    this.garden.group.worldToLocal(this._tempPos);

    if (Math.abs(this._tempPos.y - waterSurfaceY) <= 0.022) {
      if (isInsidePond(pond, this._tempPos.x, this._tempPos.z, -0.008)) {
        this._spawnRipple(
          uniforms,
          this._tempPos.x - pond.position.x,
          this._tempPos.z - pond.position.z,
          0.48
        );
        if (this.audioManager) {
          this._audioWorldPos.set(this._tempPos.x, waterSurfaceY, this._tempPos.z);
          this.garden.group.localToWorld(this._audioWorldPos);
          this.audioManager.playWaterTouch(this._audioWorldPos, 0.52);
        }
        this._rakeLastRipple = this.elapsed;
      }
    }
  }

  _maybeSpawnAmbientRipple(pond, uniforms) {
    if (this.elapsed < this._nextAmbientTime) return;
    if (this.elapsed - this._lastRippleTime < 3.6) {
      this._nextAmbientTime = this.elapsed + 2.5;
      return;
    }

    const contour = pond.userData.contour;
    if (!contour || contour.length < 2) return;

    const idx = Math.floor((0.2 + Math.random() * 0.6) * (contour.length - 1));
    const pt = contour[idx];
    const u = 0.28 + Math.random() * 0.42;

    this._spawnRipple(uniforms, pt.x * u, pt.z * u, 0.24);
    if (this.audioManager) {
      this._audioWorldPos.set(pt.x * u, pond.userData.waterY ?? -0.004, pt.z * u);
      pond.localToWorld(this._audioWorldPos);
      this.audioManager.playWaterAmbientDrop(this._audioWorldPos);
    }
    this._nextAmbientTime = this.elapsed + 4.4 + Math.random() * 3.2;
  }

  /**
   * Da chiamare ad ogni frame nell'animation loop.
   */
  update() {
    const pond = this.garden?.pond;
    const uniforms = pond?.userData?.waterUniforms;
    if (!uniforms) return;

    // Reset automatico dei riferimenti quando il giardino viene rigenerato dal gong
    if (this._trackedPond !== pond) {
      this._trackedPond = pond;
      this._rockWaterStates.clear();
      this._rippleCursor = 0;
      for (let i = 0; i < this._handStates.length; i++) {
        this._handStates[i].initialized = false;
        this._handStates[i].wasInWater = false;
        this._handStates[i].smoothSpeed = 0;
      }
    }

    const dt = Math.min(0.05, this.clock.getDelta() || 1 / 60);
    this.elapsed += dt;
    uniforms.uTime.value = this.elapsed;

    this._syncLighting(uniforms);

    if (!this.garden.group.visible) return;

    const waterSurfaceY = this.garden.sandTopY + (pond.userData.waterY ?? -0.004);
    this._checkRockRipples(pond, uniforms, waterSurfaceY);
    this._checkHandRipples(pond, uniforms, waterSurfaceY, dt);
    this._checkRakeRipple(pond, uniforms, waterSurfaceY);
    this._maybeSpawnAmbientRipple(pond, uniforms);
  }
}
