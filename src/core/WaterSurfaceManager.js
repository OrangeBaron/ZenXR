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

export class WaterSurfaceManager {
  /**
   * @param {Object} options
   * @param {import('../entities/GardenBase.js').GardenBase} options.garden
   * @param {import('./SceneManager.js').SceneManager} options.sceneManager
   * @param {import('./HandTrackingManager.js').HandTrackingManager} [options.handTrackingManager]
   */
  constructor({ garden, sceneManager, handTrackingManager = null }) {
    this.garden = garden;
    this.sceneManager = sceneManager;
    this.handTrackingManager = handTrackingManager;

    this.clock = new THREE.Clock();
    this.elapsed = 0;

    this._trackedPond = null;
    this._rippleCursor = 0;
    this._lastRippleTime = 0;
    this._nextAmbientTime = 2.8;

    this._rockWaterStates = new Map();
    this._handLastRipple = [0, 0];
    this._rakeLastRipple = 0;

    // Variabili pre-allocate per zero garbage collection nel loop XR
    this._tempPos = new THREE.Vector3();
    this._tempLightDir = new THREE.Vector3();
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

      // 1. Ingresso in acqua (tuffo del sasso): increspatura netta
      if (isBelowSurface && !state.wasBelow && this.elapsed - state.lastRippleAt > 0.20) {
        const strength = THREE.MathUtils.clamp(0.65 + radius * 10.0, 0.75, 1.15);
        this._spawnRipple(uniforms, rx - pond.position.x, rz - pond.position.z, strength);
        state.lastRippleAt = this.elapsed;
        state.lastX = rx;
        state.lastZ = rz;
      } else if (isTouchingWater && this.elapsed - state.lastRippleAt > 0.24) {
        // 2. Movimento del sasso a pelo d'acqua: lievi scie concentriche
        const moved = Math.hypot(rx - state.lastX, rz - state.lastZ);
        if (moved > 0.014) {
          this._spawnRipple(uniforms, rx - pond.position.x, rz - pond.position.z, 0.52);
          state.lastRippleAt = this.elapsed;
          state.lastX = rx;
          state.lastZ = rz;
        }
      }

      state.wasBelow = isBelowSurface;
    }
  }

  _checkHandRipples(pond, uniforms, waterSurfaceY) {
    const hands = this.handTrackingManager?.hands;
    if (!hands?.length) return;

    for (let i = 0; i < hands.length; i++) {
      const tip = hands[i].joints?.['index-finger-tip'];
      if (!tip || !tip.visible) continue;
      if (this.elapsed - this._handLastRipple[i] < 0.22) continue;

      tip.getWorldPosition(this._tempPos);
      this.garden.group.worldToLocal(this._tempPos);

      if (Math.abs(this._tempPos.y - waterSurfaceY) <= 0.025) {
        if (isInsidePond(pond, this._tempPos.x, this._tempPos.z, -0.008)) {
          this._spawnRipple(
            uniforms,
            this._tempPos.x - pond.position.x,
            this._tempPos.z - pond.position.z,
            0.65
          );
          this._handLastRipple[i] = this.elapsed;
        }
      }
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
    }

    const dt = Math.min(0.05, this.clock.getDelta() || 1 / 60);
    this.elapsed += dt;
    uniforms.uTime.value = this.elapsed;

    this._syncLighting(uniforms);

    if (!this.garden.group.visible) return;

    const waterSurfaceY = this.garden.sandTopY + (pond.userData.waterY ?? -0.004);
    this._checkRockRipples(pond, uniforms, waterSurfaceY);
    this._checkHandRipples(pond, uniforms, waterSurfaceY);
    this._checkRakeRipple(pond, uniforms, waterSurfaceY);
    this._maybeSpawnAmbientRipple(pond, uniforms);
  }
}
