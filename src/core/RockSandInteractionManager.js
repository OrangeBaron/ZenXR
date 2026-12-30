/**
 * Responsabilità unica (SRP): rilevare il contatto dei sassi del giardino con
 * la sabbia asciutta per imprimere l'impronta d'appoggio e permettere di
 * disegnare sulla sabbia trascinando un sasso (stile "pennarello" che abbassa
 * dolcemente la sabbia toccata tramite `SandSurfaceManager.drawImprints`).
 */
import * as THREE from 'three';
import { GARDEN_WIDTH, GARDEN_DEPTH } from '../utils/GardenLayout.js';
import { isInsidePond } from '../entities/PondGenerator.js';

export class RockSandInteractionManager {
  /**
   * @param {Object} options
   * @param {import('../entities/GardenBase.js').GardenBase} options.garden
   * @param {import('./SandSurfaceManager.js').SandSurfaceManager} options.sandSurfaceManager
   * @param {import('./StateManager.js').StateManager} options.stateManager
   * @param {import('./AudioManager.js').AudioManager} [options.audioManager]
   */
  constructor({ garden, sandSurfaceManager, stateManager, audioManager = null }) {
    this.garden = garden;
    this.sandSurfaceManager = sandSurfaceManager;
    this.stateManager = stateManager;
    this.audioManager = audioManager;

    // Stato per-roccia (ultima posizione/dimensione impressa) per evitare
    // scritture inutili sull'FBO quando i sassi sono fermi.
    this._rockStates = new Map();
    this._imprints = [];
    this._audioWorldPos = new THREE.Vector3();
    this._lastUpdateMs = 0;
  }

  /**
   * Calcola e memorizza una volta sola i semi-assi locali della bounding box
   * della roccia per stimare in modo esatto e veloce (zero allocazioni) il
   * punto inferiore e l'impronta proiettata al variare dell'orientamento 3D.
   */
  _getHalfExtents(rock) {
    let ext = rock.userData._sandHalfExtents;
    if (!ext) {
      rock.geometry.computeBoundingBox();
      const bb = rock.geometry.boundingBox;
      ext = {
        x: (bb.max.x - bb.min.x) * 0.5,
        y: (bb.max.y - bb.min.y) * 0.5,
        z: (bb.max.z - bb.min.z) * 0.5,
      };
      rock.userData._sandHalfExtents = ext;
    }
    return ext;
  }

  /**
   * Da chiamare ad ogni frame nell'animation loop.
   */
  update() {
    if (!this.garden?.rocks?.length || !this.garden.group.visible) return;

    const halfW = GARDEN_WIDTH * 0.5;
    const halfD = GARDEN_DEPTH * 0.5;
    const sandTopY = this.garden.sandTopY;
    const pond = this.garden.pond;

    const nowMs = performance.now();
    const dt = this._lastUpdateMs > 0
      ? THREE.MathUtils.clamp((nowMs - this._lastUpdateMs) / 1000, 1 / 120, 1 / 20)
      : 1 / 60;
    this._lastUpdateMs = nowMs;

    this._imprints.length = 0;
    let maxRockSlideDist = 0;
    let slideX = 0;
    let slideZ = 0;

    for (let i = 0; i < this.garden.rocks.length; i++) {
      const rock = this.garden.rocks[i];
      if (!rock.parent) continue;

      const ext = this._getHalfExtents(rock);
      rock.updateMatrix();
      const e = rock.matrix.elements;

      // Semi-estensioni proiettate nello spazio locale del giardino (ellissoide ruotato)
      const hx = Math.hypot(e[0] * ext.x, e[4] * ext.y, e[8] * ext.z);
      const hy = Math.hypot(e[1] * ext.x, e[5] * ext.y, e[9] * ext.z);
      const hz = Math.hypot(e[2] * ext.x, e[6] * ext.y, e[10] * ext.z);

      const x = rock.position.x;
      const y = rock.position.y;
      const z = rock.position.z;

      const bottomY = y - hy;
      const penetration = sandTopY - bottomY;

      const insideDryBounds = Math.abs(x) <= halfW && Math.abs(z) <= halfD;
      const inPond = pond ? isInsidePond(pond, x, z, 0.008) : false;
      const isTouchingDrySand =
        insideDryBounds &&
        !inPond &&
        penetration > 0.0006 &&
        bottomY > sandTopY - 0.032;

      let state = this._rockStates.get(rock);
      if (!state) {
        state = { wasTouching: false, lastX: x, lastZ: z, lastDiamX: 0, lastDiamZ: 0 };
        this._rockStates.set(rock, state);
      }

      if (!isTouchingDrySand) {
        state.wasTouching = false;
        continue;
      }

      // Dimensione dell'impronta proporzionale alla sezione del sasso immersa nella sabbia:
      // sfiorare la sabbia traccia un segno sottile, appoggiare il sasso imprime tutta la base.
      const contactFactor = THREE.MathUtils.clamp(
        Math.sqrt(penetration / Math.max(0.0045, hy * 0.45)),
        0.35,
        1.05
      );
      const diamX = Math.max(0.014, hx * 2 * contactFactor);
      const diamZ = Math.max(0.014, hz * 2 * contactFactor);

      if (!state.wasTouching) {
        this._imprints.push({ x, z, diameterX: diamX, diameterZ: diamZ });
        state.wasTouching = true;
        state.lastX = x;
        state.lastZ = z;
        state.lastDiamX = diamX;
        state.lastDiamZ = diamZ;
      } else {
        const dx = x - state.lastX;
        const dz = z - state.lastZ;
        const dist = Math.hypot(dx, dz);
        const sizeDelta = Math.abs(diamX - state.lastDiamX) + Math.abs(diamZ - state.lastDiamZ);

        if (dist > 0.002) {
          // Interpolazione fluida tra i frame per un tratto continuo quando si disegna col sasso
          const step = Math.max(0.003, Math.min(diamX, diamZ) * 0.22);
          const steps = Math.min(28, Math.max(1, Math.ceil(dist / step)));
          for (let s = 1; s <= steps; s++) {
            const t = s / steps;
            this._imprints.push({
              x: state.lastX + dx * t,
              z: state.lastZ + dz * t,
              diameterX: THREE.MathUtils.lerp(state.lastDiamX, diamX, t),
              diameterZ: THREE.MathUtils.lerp(state.lastDiamZ, diamZ, t),
            });
          }
          if (dist > maxRockSlideDist) {
            maxRockSlideDist = dist;
            slideX = x;
            slideZ = z;
          }
          state.lastX = x;
          state.lastZ = z;
          state.lastDiamX = diamX;
          state.lastDiamZ = diamZ;
        } else if (sizeDelta > 0.0045) {
          this._imprints.push({ x, z, diameterX: diamX, diameterZ: diamZ });
          state.lastDiamX = diamX;
          state.lastDiamZ = diamZ;
        }
      }
    }

    if (maxRockSlideDist > 0 && this.audioManager) {
      const speedMps = maxRockSlideDist / dt;
      const normSpeed = THREE.MathUtils.clamp((speedMps - 0.016) / 0.40, 0, 1);
      if (normSpeed > 0.01) {
        this._audioWorldPos.set(slideX, sandTopY, slideZ);
        this.garden.group.localToWorld(this._audioWorldPos);
        this.audioManager.reportSandMotion(normSpeed, this._audioWorldPos, 'rock');
      }
    }

    if (this._imprints.length > 0) {
      this.sandSurfaceManager.drawImprints(this._imprints);

      const tex = this.sandSurfaceManager.getTexture();
      this.garden.sand.material.displacementMap = tex;
      this.garden.sand.material.bumpMap = tex;
      this.garden.sand.material.aoMap = tex;

      this.stateManager?.notifyChange({ action: 'sand_drawn' });
    }
  }
}
