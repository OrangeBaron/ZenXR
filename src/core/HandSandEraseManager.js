/**
 * Responsabilità unica (SRP): rilevare quando le mani o le dita dell'utente in
 * WebXR sfiorano la sabbia asciutta per spianare e cancellare i disegni tracciati
 * dal rastrello o dai sassi tramite `SandSurfaceManager.eraseImprints`.
 *
 * Se una mano sta attualmente afferrando un oggetto (es. un sasso per disegnare
 * o il rastrello), quella mano viene temporaneamente esclusa dalla cancellazione
 * per evitare di cancellare i segni che l'utente sta tracciando.
 */
import * as THREE from 'three';
import { GARDEN_WIDTH, GARDEN_DEPTH } from '../utils/GardenLayout.js';
import { isInsidePond } from '../entities/PondGenerator.js';

// Giunti WebXR attivi per la cancellazione: polpastrelli (dettaglio) + falangi e palmo (spianata ampia)
const ERASER_JOINTS = [
  { name: 'thumb-tip', diameter: 0.036 },
  { name: 'index-finger-tip', diameter: 0.034 },
  { name: 'middle-finger-tip', diameter: 0.036 },
  { name: 'ring-finger-tip', diameter: 0.034 },
  { name: 'pinky-finger-tip', diameter: 0.030 },
  { name: 'index-finger-phalanx-proximal', diameter: 0.044 },
  { name: 'middle-finger-phalanx-proximal', diameter: 0.048 },
  { name: 'ring-finger-phalanx-proximal', diameter: 0.044 },
  { name: 'middle-finger-metacarpal', diameter: 0.074 },
];

export class HandSandEraseManager {
  /**
   * @param {Object} options
   * @param {import('../entities/GardenBase.js').GardenBase} options.garden
   * @param {import('./HandTrackingManager.js').HandTrackingManager} options.handTrackingManager
   * @param {import('./SandSurfaceManager.js').SandSurfaceManager} options.sandSurfaceManager
   * @param {import('./StateManager.js').StateManager} options.stateManager
   * @param {import('./AudioManager.js').AudioManager} [options.audioManager]
   */
  constructor({ garden, handTrackingManager, sandSurfaceManager, stateManager, audioManager = null }) {
    this.garden = garden;
    this.handTrackingManager = handTrackingManager;
    this.sandSurfaceManager = sandSurfaceManager;
    this.stateManager = stateManager;
    this.audioManager = audioManager;

    this._trackedGardenGroup = null;
    // Stato per ogni coppia (handIndex, jointIndex) senza allocazioni nel loop
    this._jointStates = new Map();
    this._stamps = [];
    this._tempPos = new THREE.Vector3();
    this._audioWorldPos = new THREE.Vector3();
    this._lastUpdateMs = 0;
  }

  _resetHandStates(handIndex) {
    for (let j = 0; j < ERASER_JOINTS.length; j++) {
      const state = this._jointStates.get(handIndex * 32 + j);
      if (state) state.wasTouching = false;
    }
  }

  /**
   * Da chiamare ad ogni frame nell'animation loop.
   */
  update() {
    if (!this.garden?.group?.visible || !this.handTrackingManager?.hands?.length) return;

    if (this._trackedGardenGroup !== this.garden.group) {
      this._trackedGardenGroup = this.garden.group;
      this._jointStates.clear();
    }

    const hands = this.handTrackingManager.hands;
    const heldObjects = this.handTrackingManager._heldObjects;
    const halfW = GARDEN_WIDTH * 0.5;
    const halfD = GARDEN_DEPTH * 0.5;
    const sandTopY = this.garden.sandTopY;
    const pond = this.garden.pond;

    const nowMs = performance.now();
    const dt = this._lastUpdateMs > 0
      ? THREE.MathUtils.clamp((nowMs - this._lastUpdateMs) / 1000, 1 / 120, 1 / 20)
      : 1 / 60;
    this._lastUpdateMs = nowMs;

    this._stamps.length = 0;
    let maxMoveDist = 0;
    let moveSumX = 0;
    let moveSumZ = 0;
    let moveCount = 0;

    for (let h = 0; h < hands.length; h++) {
      const hand = hands[h];
      // Se la mano sta tenendo un sasso, il rastrello, una foglia o un fiammifero,
      // non deve cancellare la sabbia mentre interagisce con l'oggetto.
      if (heldObjects?.has(hand)) {
        this._resetHandStates(h);
        continue;
      }

      const joints = hand.joints;
      if (!joints) continue;

      for (let j = 0; j < ERASER_JOINTS.length; j++) {
        const spec = ERASER_JOINTS[j];
        const joint = joints[spec.name];
        const key = h * 32 + j;

        let state = this._jointStates.get(key);
        if (!state) {
          state = { wasTouching: false, lastX: 0, lastZ: 0, lastDiam: 0 };
          this._jointStates.set(key, state);
        }

        if (!joint || !joint.visible) {
          state.wasTouching = false;
          continue;
        }

        joint.getWorldPosition(this._tempPos);
        this.garden.group.worldToLocal(this._tempPos);

        const x = this._tempPos.x;
        const y = this._tempPos.y;
        const z = this._tempPos.z;

        // Il centro osseo del giunto dista ~8–12 mm dalla pelle: soglia +0.018 m sopra sandTopY
        const touchingHeight = y <= sandTopY + 0.018 && y >= sandTopY - 0.035;
        const insideDrySand =
          touchingHeight &&
          Math.abs(x) <= halfW &&
          Math.abs(z) <= halfD &&
          (!pond || !isInsidePond(pond, x, z, 0.008));

        if (!insideDrySand) {
          state.wasTouching = false;
          continue;
        }

        // Diametro progressivo: sfiorando appena la sabbia cancella più fine, premendo la mano spiana più largo
        const pressT = THREE.MathUtils.clamp((sandTopY + 0.018 - y) / 0.018, 0, 1);
        const diameter = spec.diameter * THREE.MathUtils.lerp(0.68, 1.05, pressT);

        if (!state.wasTouching) {
          this._stamps.push({ x, z, diameterX: diameter, diameterZ: diameter });
          state.wasTouching = true;
          state.lastX = x;
          state.lastZ = z;
          state.lastDiam = diameter;
        } else {
          const dx = x - state.lastX;
          const dz = z - state.lastZ;
          const dist = Math.hypot(dx, dz);

          if (dist > 0.0025) {
            const step = Math.max(0.004, diameter * 0.28);
            const steps = Math.min(14, Math.max(1, Math.ceil(dist / step)));
            for (let s = 1; s <= steps; s++) {
              const t = s / steps;
              const d = THREE.MathUtils.lerp(state.lastDiam, diameter, t);
              this._stamps.push({
                x: state.lastX + dx * t,
                z: state.lastZ + dz * t,
                diameterX: d,
                diameterZ: d,
              });
            }
            if (dist > maxMoveDist) maxMoveDist = dist;
            moveSumX += x;
            moveSumZ += z;
            moveCount++;

            state.lastX = x;
            state.lastZ = z;
            state.lastDiam = diameter;
          }
        }
      }
    }

    if (moveCount > 0 && this.audioManager) {
      const speedMps = maxMoveDist / dt;
      const normSpeed = THREE.MathUtils.clamp((speedMps - 0.018) / 0.45, 0, 1);
      if (normSpeed > 0.01) {
        this._audioWorldPos.set(moveSumX / moveCount, sandTopY, moveSumZ / moveCount);
        this.garden.group.localToWorld(this._audioWorldPos);
        this.audioManager.reportSandMotion(normSpeed, this._audioWorldPos, 'hand');
      }
    }

    if (this._stamps.length > 0) {
      this.sandSurfaceManager.eraseImprints(this._stamps);

      const tex = this.sandSurfaceManager.getTexture();
      this.garden.sand.material.displacementMap = tex;
      this.garden.sand.material.bumpMap = tex;
      this.garden.sand.material.aoMap = tex;

      this.stateManager?.notifyChange({ action: 'sand_drawn' });
    }
  }
}
