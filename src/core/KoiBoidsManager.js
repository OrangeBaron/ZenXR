/**
 * Responsabilità unica (SRP): simulare il nuoto Boids delle 3 carpe Koi nel
 * laghetto zen, garantendo:
 * - Contenimento fluido ed esatto entro sponde curve, pareti d'angolo, fondale
 *   inclinato, pelo dell'acqua ed eventuali rocce sommerse (nessun incastro
 *   con la testa contro i bordi grazie a normale reale della riva, flusso
 *   tangenziale verso acque aperte e isteresi anti-deadlock a 180°).
 * - Separazione anticipata + cuscinetto collisionale 3D a capsule tra i corpi
 *   delle carpe (evita compenetrazioni anche quando si radunano sul dito).
 * - Animazione continua e filtrata di spina dorsale, coda e pinne (zero scatti).
 * - Interazione con dita immerse in acqua (WebXR hand-tracking + preview mouse):
 *   dito fermo/lento -> curiosità e avvicinamento; movimento rapido -> fuga
 *   dispersa in ventaglio con increspature sull'acqua.
 *
 * Nessuna allocazione heap nel loop frame-by-frame (ottimizzato Quest 3).
 */
import * as THREE from 'three';
import {
  isInsidePond,
  getPondBoundaryRadius,
  getPondBedY,
  getPondSwimMetrics,
} from '../entities/PondGenerator.js';
import { animateKoiPose } from '../entities/KoiGenerator.js';

// Giunti WebXR monitorati per l'immersione in acqua: solo indice e medio
// (le dita più esposte e stabili: evita falsi spaventi dal rumore XR delle dita piegate/occluse)
const FINGER_JOINTS = [
  'index-finger-tip',
  'middle-finger-tip',
];

const HAND_SLOTS = 2;
const POINTER_SLOT_INDEX = HAND_SLOTS * FINGER_JOINTS.length;
const TOTAL_TRACKER_SLOTS = POINTER_SLOT_INDEX + 1;

// Margini geometrici sicuri (metri) per carpe piccole (~7 cm totali)
// Ampi a sufficienza perché muso (+2.2 cm) e coda (-4.9 cm) non tocchino pareti o sassi di riva,
// lasciando ampio spazio navigabile anche vicino alla riva frontale del laghetto
const WALL_HARD_MARGIN = 0.044;
const WALL_SOFT_MARGIN = 0.092;
const SHORE_HARD_MARGIN = 0.052;
const SHORE_SOFT_MARGIN = 0.104;
const MAX_SHORE_U = 0.87;
const TOP_CLEARANCE = 0.020;
const BED_CLEARANCE = 0.022;

// Capsula fisica del corpo della carpa (lungo il proprio asse +Z/-Z)
const BODY_FRONT_OFFSET = 0.018;
const BODY_REAR_OFFSET = -0.038;
const SEPARATION_CAP_DIST = 0.11;
const CURIOUS_SEPARATION_CAP_DIST = 0.064;
const MIN_CAPSULE_DIST = 0.042;

// Parametri Boids calibrati per 3 carpe nel laghetto zen
const ALIGNMENT_RADIUS = 0.28;
const COHESION_RADIUS = 0.34;

// Velocità di nuoto (m/s)
const CALM_MIN_SPEED = 0.062;
const CALM_MAX_SPEED = 0.086;
const CURIOUS_APPROACH_SPEED = 0.135;
const CURIOUS_HOVER_SPEED = 0.030;
const FLEE_PEAK_SPEED = 0.29;

// Soglie velocità dito in acqua (m/s, filtrate per assorbire il micro-jitter XR)
const CALM_FINGER_MAX_SPEED = 0.16;
const SCARE_FINGER_SPEED = 0.26;
const PLUNGE_SCARE_SPEED = 0.72; // Solo un vero schiaffo/tuffo violento spaventa all'ingresso, non abbassare il dito
const SCARE_RADIUS = 0.48;

// Angoli di dispersione individuali (rad) così le 3 carpe fuggono in ventaglio
const SCATTER_FAN_ANGLES = [-0.72, 0.06, 0.76];

function wrapAngle(angle) {
  let a = angle;
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

export class KoiBoidsManager {
  /**
   * @param {Object} options
   * @param {import('../entities/GardenBase.js').GardenBase} options.garden
   * @param {import('./HandTrackingManager.js').HandTrackingManager} [options.handTrackingManager]
   * @param {import('./WaterSurfaceManager.js').WaterSurfaceManager} [options.waterSurfaceManager]
   * @param {import('./SceneManager.js').SceneManager} [options.sceneManager]
   * @param {import('./AudioManager.js').AudioManager} [options.audioManager]
   */
  constructor({
    garden,
    handTrackingManager = null,
    waterSurfaceManager = null,
    sceneManager = null,
    audioManager = null,
  }) {
    this.garden = garden;
    this.handTrackingManager = handTrackingManager;
    this.waterSurfaceManager = waterSurfaceManager;
    this.sceneManager = sceneManager;
    this.audioManager = audioManager;

    this.clock = new THREE.Clock();
    this.elapsed = 0;

    this._trackedPond = null;
    this._metrics = null;
    this._boids = [];

    // Pool fisso di tracker per i polpastrelli WebXR + 1 slot desktop preview
    this._fingerTrackers = [];
    for (let i = 0; i < TOTAL_TRACKER_SLOTS; i++) {
      this._fingerTrackers.push({
        active: false,
        wasTracked: false,
        isIndex: i === POINTER_SLOT_INDEX || i % FINGER_JOINTS.length === 0,
        prevRawPos: new THREE.Vector3(),
        smoothPos: new THREE.Vector3(),
        smoothSpeed: 0,
        calmTime: 0,
        justPlungedFast: false,
        lastFastRippleAt: -10,
      });
    }

    // Stato puntatore desktop (attivo SOLO fuori da WebXR per testare l'interazione)
    this._desktopPointerDown = false;
    this._desktopWasInPond = false;
    this._desktopPointerNdc = new THREE.Vector2();
    this._desktopLastRippleAt = -10;
    this._raycaster = new THREE.Raycaster();
    this._waterPlane = new THREE.Plane();
    this._planeNormal = new THREE.Vector3();
    this._planePoint = new THREE.Vector3();
    this._rayHit = new THREE.Vector3();

    // Scratch pre-allocati per zero GC nel loop XR
    this._tempPos = new THREE.Vector3();
    this._prevSmooth = new THREE.Vector3();
    this._tempTarget = new THREE.Vector3();
    this._attractPos = new THREE.Vector3();
    this._scarePos = new THREE.Vector3();
    this._hasAttract = false;
    this._hasScare = false;
    this._scareSpeed = 0;

    // Scratch pre-allocati per query bordo e collisione capsule 3D
    this._boundaryInfo = { minClear: 1, nx: 0, nz: 0 };
    this._capOut = { dist: 0, nx: 0, ny: 0, nz: 0 };
    this._audioWorldPos = new THREE.Vector3();

    this._bindDesktopPreviewPointer();
  }

  /**
   * In modalità desktop (non-XR), premere e tenere il tasto sinistro sul
   * laghetto simula un dito immerso: tenerlo fermo attira le carpe curiose,
   * trascinarlo rapidamente le fa disperdere spaventate.
   */
  _bindDesktopPreviewPointer() {
    const domElement = this.sceneManager?.renderer?.domElement;
    if (!domElement) return;

    const updateNdc = (event) => {
      const rect = domElement.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      this._desktopPointerNdc.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
      this._desktopPointerNdc.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
    };

    this._onPointerDown = (event) => {
      if (event.button !== 0) return;
      if (this.sceneManager?.renderer?.xr?.isPresenting) return;
      if (!this.garden?.group?.visible) return;
      this._desktopPointerDown = true;
      updateNdc(event);
    };

    this._onPointerMove = (event) => {
      if (!this._desktopPointerDown) return;
      updateNdc(event);
    };

    this._onPointerUp = () => {
      this._desktopPointerDown = false;
    };

    domElement.addEventListener('pointerdown', this._onPointerDown);
    window.addEventListener('pointermove', this._onPointerMove);
    window.addEventListener('pointerup', this._onPointerUp);
    window.addEventListener('pointercancel', this._onPointerUp);
  }

  /**
   * Inizializza gli stati Boids per il laghetto corrente (anche dopo un reset dal gong).
   */
  _syncWithPond(pond) {
    this._trackedPond = pond;
    this._metrics = getPondSwimMetrics(pond);
    this._boids.length = 0;

    for (let i = 0; i < this._fingerTrackers.length; i++) {
      const tr = this._fingerTrackers[i];
      tr.active = false;
      tr.wasTracked = false;
      tr.smoothSpeed = 0;
      tr.calmTime = 0;
      tr.justPlungedFast = false;
    }

    const koiList = this.garden?.koi;
    if (!koiList?.length) return;

    const count = koiList.length;
    for (let i = 0; i < count; i++) {
      const koi = koiList[i];
      const yaw = koi.rotation.y || Math.random() * Math.PI * 2;
      const baseSpeed = THREE.MathUtils.lerp(CALM_MIN_SPEED, CALM_MAX_SPEED, Math.random());

      // Profondità di crociera sfalsate su piani armoniosi
      const preferredDepth =
        0.036 + (i / Math.max(1, count - 1)) * 0.044 + (Math.random() - 0.5) * 0.008;

      const pos = koi.position.clone();
      this._clampBoidPosition(pond, pos);
      koi.position.copy(pos);

      this._boids.push({
        koi,
        index: i,
        pos,
        yaw,
        pitch: 0,
        roll: 0,
        turnRate: 0,
        smoothCurvature: 0,
        turnLockSign: 0, // Isteresi anti-deadlock quando il target è dietro (~180°)
        preferredTurnSign: i % 2 === 0 ? 1 : -1,
        speed: baseSpeed,
        baseSpeed,
        velY: 0,
        waveRate: 2.4 + baseSpeed * 34.0,
        animEffort: 0.92,
        brakeSmooth: 0,
        swimPhase: Math.random() * Math.PI * 2,
        wanderAngle: Math.random() * Math.PI * 2,
        wanderRate: (Math.random() - 0.5) * 0.6,
        preferredDepth,
        depthPhase: Math.random() * Math.PI * 2,
        curiosity: 0,
        curiosityOrbitAngle: (i / count) * Math.PI * 2 + (Math.random() - 0.5) * 0.4,
        curiosityOrbitDir: i % 2 === 0 ? 1 : -1,
        fleeTimer: 0,
        fleeDuration: 2.2,
        fleeIntensity: 0,
        scatterX: Math.sin(yaw),
        scatterZ: Math.cos(yaw),
        lastRippleAt: -10,
        lastAudioSwimAt: -10,
        lastSurfaceAudioAt: -10,
      });
    }
  }

  /**
   * Calcola quanto spazio navigabile libero esiste nel punto locale `(lx, lz)`:
   * > 0 dentro l'area sicura del laghetto, <= 0 al margine o fuori.
   */
  _evaluateSafeClearance(pond, lx, lz) {
    const m = this._metrics;
    const distWallX = lx * m.inwardSignX;
    const distWallZ = lz * m.inwardSignZ;
    if (distWallX <= 0 || distWallZ <= 0) {
      return Math.min(distWallX, distWallZ) - WALL_HARD_MARGIN;
    }

    const r = Math.hypot(lx, lz);
    const boundR = r > 1e-5 ? getPondBoundaryRadius(pond, Math.atan2(lz, lx)) : m.avgRadius;
    if (boundR <= 1e-4) return -0.1;

    const safeMaxR = Math.max(0.06, Math.min(boundR - SHORE_HARD_MARGIN, boundR * MAX_SHORE_U));
    const marginWallX = distWallX - WALL_HARD_MARGIN;
    const marginWallZ = distWallZ - WALL_HARD_MARGIN;
    const marginShore = safeMaxR - r;

    return Math.min(marginWallX, marginWallZ, marginShore);
  }

  /**
   * Calcola la normale interna reale del bordo più vicino (parete X, parete Z o
   * tangente reale della riva curva) e la relativa distanza di sicurezza.
   * Popola `this._boundaryInfo` senza allocazioni.
   */
  _sampleBoundaryInfo(pond, lx, lz) {
    const m = this._metrics;
    const out = this._boundaryInfo;

    const cX = lx * m.inwardSignX - WALL_HARD_MARGIN;
    const cZ = lz * m.inwardSignZ - WALL_HARD_MARGIN;

    const r = Math.hypot(lx, lz);
    const twoPi = Math.PI * 2;
    let theta =
      r > 1e-5
        ? ((Math.atan2(lz, lx) % twoPi) + twoPi) % twoPi
        : (m.angleStart + m.angleEnd) * 0.5;
    if (m.angleEnd >= twoPi - 1e-5 && theta < 1e-5) theta = twoPi;
    theta = THREE.MathUtils.clamp(theta, m.angleStart, m.angleEnd);
    const boundR = r > 1e-5 ? getPondBoundaryRadius(pond, theta) : m.avgRadius;
    const safeMaxR = Math.max(0.06, Math.min(boundR - SHORE_HARD_MARGIN, boundR * MAX_SHORE_U));
    const cS = safeMaxR - r;

    // Normale reale della riva curva tramite differenza finita sul contorno polare
    let shoreNX = r > 1e-5 ? -lx / r : m.inwardSignX * 0.707;
    let shoreNZ = r > 1e-5 ? -lz / r : m.inwardSignZ * 0.707;
    const epsA = 0.07;
    const a0 = THREE.MathUtils.clamp(theta - epsA, m.angleStart, m.angleEnd);
    const a1 = THREE.MathUtils.clamp(theta + epsA, m.angleStart, m.angleEnd);
    if (a1 - a0 > 1e-3 && r > 0.03) {
      const r0 = getPondBoundaryRadius(pond, a0);
      const r1 = getPondBoundaryRadius(pond, a1);
      if (r0 > 1e-3 && r1 > 1e-3) {
        const tx = Math.cos(a1) * r1 - Math.cos(a0) * r0;
        const tz = Math.sin(a1) * r1 - Math.sin(a0) * r0;
        const tLen = Math.hypot(tx, tz);
        if (tLen > 1e-5) {
          let nx = -tz / tLen;
          let nz = tx / tLen;
          // Garantisce verso l'interno del bacino
          if (nx * -lx + nz * -lz < 0) {
            nx = -nx;
            nz = -nz;
          }
          shoreNX = nx;
          shoreNZ = nz;
        }
      }
    }

    // Combina con pesi morbidi le normali dei bordi vicini (gestisce perfettamente anche l'angolo a 90°)
    const softSpanWall = WALL_SOFT_MARGIN - WALL_HARD_MARGIN;
    const softSpanShore = SHORE_SOFT_MARGIN - SHORE_HARD_MARGIN;
    const wX = Math.pow(THREE.MathUtils.clamp(1 - cX / softSpanWall, 0, 1.4), 2);
    const wZ = Math.pow(THREE.MathUtils.clamp(1 - cZ / softSpanWall, 0, 1.4), 2);
    const wS = Math.pow(THREE.MathUtils.clamp(1 - cS / softSpanShore, 0, 1.4), 2);

    let nx = m.inwardSignX * wX + shoreNX * wS;
    let nz = m.inwardSignZ * wZ + shoreNZ * wS;
    const nLen = Math.hypot(nx, nz);

    if (nLen > 1e-5) {
      out.nx = nx / nLen;
      out.nz = nz / nLen;
    } else if (cX <= cZ && cX <= cS) {
      out.nx = m.inwardSignX;
      out.nz = 0;
    } else if (cZ <= cS) {
      out.nx = 0;
      out.nz = m.inwardSignZ;
    } else {
      out.nx = shoreNX;
      out.nz = shoreNZ;
    }

    out.minClear = Math.min(cX, cZ, cS);
    return out;
  }

  /**
   * Distanza minima 3D tra le due capsule assiali di due carpe (dal muso al
   * peduncolo caudale). Popola `this._capOut` con distanza e normale da B verso A.
   */
  _closestBetweenKoiCapsules(a, b) {
    const out = this._capOut;

    const aFx = Math.sin(a.yaw);
    const aFz = Math.cos(a.yaw);
    const bFx = Math.sin(b.yaw);
    const bFz = Math.cos(b.yaw);

    // Segmento A: p1 (coda) -> q1 (muso)
    const p1x = a.pos.x + aFx * BODY_REAR_OFFSET;
    const p1y = a.pos.y;
    const p1z = a.pos.z + aFz * BODY_REAR_OFFSET;
    const d1x = aFx * (BODY_FRONT_OFFSET - BODY_REAR_OFFSET);
    const d1y = 0;
    const d1z = aFz * (BODY_FRONT_OFFSET - BODY_REAR_OFFSET);

    // Segmento B: p2 (coda) -> q2 (muso)
    const p2x = b.pos.x + bFx * BODY_REAR_OFFSET;
    const p2y = b.pos.y;
    const p2z = b.pos.z + bFz * BODY_REAR_OFFSET;
    const d2x = bFx * (BODY_FRONT_OFFSET - BODY_REAR_OFFSET);
    const d2y = 0;
    const d2z = bFz * (BODY_FRONT_OFFSET - BODY_REAR_OFFSET);

    const rx = p1x - p2x;
    const ry = p1y - p2y;
    const rz = p1z - p2z;

    const aa = d1x * d1x + d1y * d1y + d1z * d1z;
    const ee = d2x * d2x + d2y * d2y + d2z * d2z;
    const ff = d2x * rx + d2y * ry + d2z * rz;
    const cc = d1x * rx + d1y * ry + d1z * rz;
    const bb = d1x * d2x + d1y * d2y + d1z * d2z;
    const denom = aa * ee - bb * bb;

    let s = denom > 1e-10 ? THREE.MathUtils.clamp((bb * ff - cc * ee) / denom, 0, 1) : 0;
    let t = (bb * s + ff) / Math.max(1e-10, ee);

    if (t < 0) {
      t = 0;
      s = THREE.MathUtils.clamp(-cc / Math.max(1e-10, aa), 0, 1);
    } else if (t > 1) {
      t = 1;
      s = THREE.MathUtils.clamp((bb - cc) / Math.max(1e-10, aa), 0, 1);
    }

    const dx = p1x + d1x * s - (p2x + d2x * t);
    const dy = p1y + d1y * s - (p2y + d2y * t);
    const dz = p1z + d1z * s - (p2z + d2z * t);

    // Pesa lievemente di più la separazione verticale (i pesci sono più snelli in altezza)
    const dist = Math.hypot(dx, dy * 1.15, dz);
    out.dist = dist;

    if (dist > 1e-5) {
      const realLen = Math.hypot(dx, dy, dz) || 1;
      out.nx = dx / realLen;
      out.ny = dy / realLen;
      out.nz = dz / realLen;
    } else {
      const fallbackAngle = (a.index - b.index) * 2.1;
      out.nx = Math.cos(fallbackAngle);
      out.ny = a.index < b.index ? 0.25 : -0.25;
      out.nz = Math.sin(fallbackAngle);
    }
    return out;
  }

  /**
   * Applica il clamp geometrico rigoroso al volume sicuro del laghetto.
   * Restituisce `true` se il punto ha toccato un bordo orizzontale.
   */
  _clampBoidPosition(pond, pos) {
    const m = this._metrics;
    let hitWall = false;

    if (pos.x * m.inwardSignX < WALL_HARD_MARGIN) {
      pos.x = m.inwardSignX * WALL_HARD_MARGIN;
      hitWall = true;
    }
    if (pos.z * m.inwardSignZ < WALL_HARD_MARGIN) {
      pos.z = m.inwardSignZ * WALL_HARD_MARGIN;
      hitWall = true;
    }

    const r = Math.hypot(pos.x, pos.z);
    if (r > 1e-5) {
      const boundR = getPondBoundaryRadius(pond, Math.atan2(pos.z, pos.x));
      if (boundR > 1e-4) {
        const maxR = Math.max(0.06, Math.min(boundR - SHORE_HARD_MARGIN, boundR * MAX_SHORE_U));
        if (r > maxR) {
          const s = maxR / r;
          pos.x *= s;
          pos.z *= s;
          hitWall = true;
        }
      }
    }

    const bedY = getPondBedY(pond, pos.x, pos.z);
    const maxY = m.waterY - TOP_CLEARANCE;
    const minY = Math.min(maxY - 0.004, bedY + BED_CLEARANCE);
    pos.y = THREE.MathUtils.clamp(pos.y, minY, maxY);
    return hitWall;
  }

  /**
   * Aggiorna un singolo tracker di polpastrello con filtro anti-jitter
   * (tempo caratteristico ~45 ms) e rilevamento tuffo rapido.
   */
  _updateTracker(tracker, pond, visible, rawPos, dt) {
    tracker.justPlungedFast = false;

    if (!visible) {
      tracker.active = false;
      tracker.wasTracked = false;
      tracker.smoothSpeed = 0;
      tracker.calmTime = 0;
      return;
    }

    const m = this._metrics;
    const gardenX = rawPos.x + pond.position.x;
    const gardenZ = rawPos.z + pond.position.z;
    // Margine superiore di +3.2 cm: copre sia il dito ben immerso sia il polpastrello che sfiora il pelo d'acqua
    const immersed =
      rawPos.y <= m.waterY + 0.032 &&
      rawPos.y >= m.bedMaxDepth - 0.08 &&
      isInsidePond(pond, gardenX, gardenZ, 0.035);

    const rawStepDist = tracker.wasTracked ? rawPos.distanceTo(tracker.prevRawPos) : 0;
    const isTeleport = !tracker.wasTracked || rawStepDist > 0.28;

    let instSpeed = 0;
    let instHorizSpeed = 0;
    if (isTeleport) {
      tracker.smoothPos.copy(rawPos);
      tracker.smoothSpeed = 0;
    } else {
      this._prevSmooth.copy(tracker.smoothPos);
      const posAlpha = 1 - Math.exp(-dt / 0.06);
      tracker.smoothPos.lerp(rawPos, posAlpha);
      const safeDt = Math.max(0.004, dt);
      instSpeed = tracker.smoothPos.distanceTo(this._prevSmooth) / safeDt;
      instHorizSpeed =
        Math.hypot(
          tracker.smoothPos.x - this._prevSmooth.x,
          tracker.smoothPos.z - this._prevSmooth.z
        ) / safeDt;

      // In acqua pesa di più il movimento orizzontale (così abbassare lentamente il dito non sembra uno scatto)
      const effectiveInstSpeed = immersed
        ? Math.max(instHorizSpeed, instSpeed * 0.72)
        : instSpeed * 0.65;
      const spdTau = effectiveInstSpeed > tracker.smoothSpeed ? 0.055 : 0.14;
      const spdAlpha = 1 - Math.exp(-dt / spdTau);
      tracker.smoothSpeed += (effectiveInstSpeed - tracker.smoothSpeed) * spdAlpha;
    }

    if (!tracker.active && immersed && !isTeleport) {
      const entrySpeed = rawStepDist / Math.max(0.004, dt);
      if (entrySpeed >= PLUNGE_SCARE_SPEED) {
        tracker.justPlungedFast = true;
        tracker.smoothSpeed = Math.max(tracker.smoothSpeed, entrySpeed * 0.75);
      } else {
        // Ingresso normale/delicato: azzera la velocità residua di avvicinamento così parte subito la curiosità
        tracker.smoothSpeed = Math.min(tracker.smoothSpeed, CALM_FINGER_MAX_SPEED * 0.65);
      }
    }

    if (immersed) {
      if (tracker.justPlungedFast || tracker.smoothSpeed >= SCARE_FINGER_SPEED) {
        tracker.calmTime = 0;
      } else if (tracker.smoothSpeed < CALM_FINGER_MAX_SPEED) {
        tracker.calmTime = Math.min(6.0, tracker.calmTime + dt);
      } else {
        tracker.calmTime = Math.max(0, tracker.calmTime - dt * 1.4);
      }
    } else {
      tracker.calmTime = 0;
    }

    tracker.prevRawPos.copy(rawPos);
    tracker.wasTracked = true;
    tracker.active = immersed;
  }

  /**
   * Legge le dita immerse dalle mani WebXR (e opzionalmente dal puntatore
   * desktop in modalità preview) e determina lo stimolo attivo (fuga o curiosità).
   */
  _updateFingerStimuli(pond, dt) {
    const hands = this.handTrackingManager?.hands;

    for (let h = 0; h < HAND_SLOTS; h++) {
      const hand = hands?.[h];
      const joints = hand?.joints;

      for (let j = 0; j < FINGER_JOINTS.length; j++) {
        const slotIdx = h * FINGER_JOINTS.length + j;
        const tracker = this._fingerTrackers[slotIdx];
        const joint = joints?.[FINGER_JOINTS[j]];

        if (joint && joint.visible) {
          joint.getWorldPosition(this._tempPos);
          pond.worldToLocal(this._tempPos);
          this._updateTracker(tracker, pond, true, this._tempPos, dt);
        } else {
          this._updateTracker(tracker, pond, false, this._tempPos, dt);
        }
      }
    }

    // Puntatore desktop (solo fuori da sessione XR)
    const pointerTracker = this._fingerTrackers[POINTER_SLOT_INDEX];
    const isXR = !!this.sceneManager?.renderer?.xr?.isPresenting;
    let pointerVisible = false;

    if (!isXR && this._desktopPointerDown && this.sceneManager?.camera) {
      pond.updateMatrixWorld(false);
      this._planePoint.set(0, this._metrics.waterY, 0).applyMatrix4(pond.matrixWorld);
      this._planeNormal.set(0, 1, 0).transformDirection(pond.matrixWorld).normalize();
      this._waterPlane.setFromNormalAndCoplanarPoint(this._planeNormal, this._planePoint);

      this._raycaster.setFromCamera(this._desktopPointerNdc, this.sceneManager.camera);
      if (this._raycaster.ray.intersectPlane(this._waterPlane, this._rayHit)) {
        this._tempPos.copy(this._rayHit);
        pond.worldToLocal(this._tempPos);
        this._tempPos.y = this._metrics.waterY - 0.016;
        pointerVisible = true;

        const inPond = isInsidePond(
          pond,
          this._tempPos.x + pond.position.x,
          this._tempPos.z + pond.position.z,
          0.0
        );
        if (inPond && this.waterSurfaceManager) {
          if (!this._desktopWasInPond && this.elapsed - this._desktopLastRippleAt > 0.24) {
            this.waterSurfaceManager.spawnRipple(this._tempPos.x, this._tempPos.z, 0.48);
            if (this.audioManager) {
              this._audioWorldPos.copy(this._tempPos);
              pond.localToWorld(this._audioWorldPos);
              this.audioManager.playWaterTouch(this._audioWorldPos, 0.72);
            }
            this._desktopLastRippleAt = this.elapsed;
          } else if (pointerTracker.smoothSpeed >= 0.085) {
            if (this.audioManager) {
              const wakeNorm = THREE.MathUtils.clamp((pointerTracker.smoothSpeed - 0.085) / 0.52, 0.06, 1.0);
              this._audioWorldPos.copy(this._tempPos);
              pond.localToWorld(this._audioWorldPos);
              this.audioManager.reportPondWake(wakeNorm, this._audioWorldPos);
            }
            if (this.elapsed - this._desktopLastRippleAt > 0.18) {
              this.waterSurfaceManager.spawnRipple(
                this._tempPos.x,
                this._tempPos.z,
                THREE.MathUtils.clamp(0.32 + pointerTracker.smoothSpeed * 1.0, 0.35, 0.9)
              );
              this._desktopLastRippleAt = this.elapsed;
            }
          }
        }
        this._desktopWasInPond = inPond;
      } else {
        this._desktopWasInPond = false;
      }
    } else {
      this._desktopWasInPond = false;
    }
    this._updateTracker(pointerTracker, pond, pointerVisible, this._tempPos, dt);

    // Sintetizza stimoli: spavento ha priorità assoluta sulla curiosità
    this._hasScare = false;
    this._scareSpeed = 0;
    this._hasAttract = false;

    let bestScareSpeed = 0;
    let attractCount = 0;
    let indexAttractFound = false;
    this._attractPos.set(0, 0, 0);

    for (let i = 0; i < this._fingerTrackers.length; i++) {
      const tr = this._fingerTrackers[i];
      if (!tr.active) continue;

      if (tr.justPlungedFast || tr.smoothSpeed >= SCARE_FINGER_SPEED) {
        if (tr.smoothSpeed >= bestScareSpeed) {
          bestScareSpeed = Math.max(tr.smoothSpeed, SCARE_FINGER_SPEED);
          this._scarePos.copy(tr.smoothPos);
          this._scareSpeed = bestScareSpeed;
          this._hasScare = true;
        }
      } else if (tr.calmTime > 0.10 && tr.smoothSpeed < CALM_FINGER_MAX_SPEED) {
        if (tr.isIndex && !indexAttractFound) {
          this._attractPos.copy(tr.smoothPos);
          attractCount = 1;
          indexAttractFound = true;
        } else if (!indexAttractFound) {
          this._attractPos.add(tr.smoothPos);
          attractCount++;
        }
      }
    }

    if (!this._hasScare && attractCount > 0) {
      this._attractPos.divideScalar(attractCount);
      this._hasAttract = true;
      this._clampPointToSafeSwimVolume(pond, this._attractPos);
    }
  }

  /**
   * Porta un punto bersaglio (es. dito immerso vicino riva) dentro il cuore
   * sicuro del volume di nuoto, lasciando spazio sufficiente per orbitarvi.
   */
  _clampPointToSafeSwimVolume(pond, vec) {
    const m = this._metrics;
    const minWall = WALL_HARD_MARGIN + 0.008;
    if (vec.x * m.inwardSignX < minWall) vec.x = m.inwardSignX * minWall;
    if (vec.z * m.inwardSignZ < minWall) vec.z = m.inwardSignZ * minWall;

    const r = Math.hypot(vec.x, vec.z);
    if (r > 1e-5) {
      const boundR = getPondBoundaryRadius(pond, Math.atan2(vec.z, vec.x));
      if (boundR > 1e-4) {
        const safeMaxR = Math.max(
          0.06,
          Math.min(boundR - SHORE_HARD_MARGIN - 0.006, boundR * MAX_SHORE_U)
        );
        if (r > safeMaxR) {
          const s = safeMaxR / r;
          vec.x *= s;
          vec.z *= s;
        }
      }
    }

    const bedY = getPondBedY(pond, vec.x, vec.z);
    const maxY = m.waterY - TOP_CLEARANCE - 0.002;
    const minY = Math.min(maxY - 0.004, bedY + BED_CLEARANCE);
    vec.y = THREE.MathUtils.clamp(vec.y, minY, maxY);
  }

  /**
   * Innesca la fuga dispersa su una singola carpa con rotta in ventaglio
   * verificata contro le pareti del laghetto (senza salti istantanei di velocità).
   */
  _triggerBoidScare(boid, pond) {
    const dx = boid.pos.x - this._scarePos.x;
    const dz = boid.pos.z - this._scarePos.z;
    const dist = Math.hypot(dx, dz);
    if (dist > SCARE_RADIUS) return;

    if (boid.fleeTimer > 1.25 && dist > 0.16) return;

    const baseAwayAngle =
      dist > 0.008
        ? Math.atan2(dx, dz)
        : Math.atan2(this._metrics.centerLocalX - boid.pos.x, this._metrics.centerLocalZ - boid.pos.z);

    const fanOffset =
      SCATTER_FAN_ANGLES[boid.index % SCATTER_FAN_ANGLES.length] + (Math.random() - 0.5) * 0.25;

    const candidates = [
      baseAwayAngle + fanOffset,
      baseAwayAngle - fanOffset,
      baseAwayAngle,
      Math.atan2(this._metrics.centerLocalX - boid.pos.x, this._metrics.centerLocalZ - boid.pos.z),
    ];

    let chosenAngle = candidates[0];
    let bestScore = -Infinity;
    for (let c = 0; c < candidates.length; c++) {
      const ang = candidates[c];
      const c1 = this._evaluateSafeClearance(
        pond,
        boid.pos.x + Math.sin(ang) * 0.10,
        boid.pos.z + Math.cos(ang) * 0.10
      );
      const c2 = this._evaluateSafeClearance(
        pond,
        boid.pos.x + Math.sin(ang) * 0.18,
        boid.pos.z + Math.cos(ang) * 0.18
      );
      // Preferisce la direzione di ventaglio naturale se ha abbastanza spazio davanti
      const prefBonus = c === 0 ? 0.035 : 0;
      const score = Math.min(c1, c2) + prefBonus;
      if (score > bestScore) {
        bestScore = score;
        chosenAngle = ang;
      }
    }

    boid.scatterX = Math.sin(chosenAngle);
    boid.scatterZ = Math.cos(chosenAngle);
    boid.curiosity = 0;

    const proximityFactor = 1 - THREE.MathUtils.clamp(dist / SCARE_RADIUS, 0, 1);
    const speedFactor = THREE.MathUtils.clamp((this._scareSpeed - SCARE_FINGER_SPEED) / 0.45, 0.25, 1.0);
    const intensity = THREE.MathUtils.clamp(0.55 + proximityFactor * 0.35 + speedFactor * 0.2, 0.55, 1.0);

    boid.fleeDuration = 1.45 + Math.random() * 0.65;
    boid.fleeTimer = Math.max(boid.fleeTimer, boid.fleeDuration * (0.75 + 0.25 * intensity));
    boid.fleeIntensity = Math.max(boid.fleeIntensity, intensity);

    const depthBelowSurface = this._metrics.waterY - boid.pos.y;
    if (
      this.waterSurfaceManager &&
      depthBelowSurface < 0.075 &&
      this.elapsed - boid.lastRippleAt > 0.55
    ) {
      this.waterSurfaceManager.spawnRipple(boid.pos.x, boid.pos.z, 0.34);
      boid.lastRippleAt = this.elapsed;
    }

    if (this.audioManager && this.elapsed - boid.lastAudioSwimAt > 0.75) {
      this._audioWorldPos.copy(boid.pos);
      pond.localToWorld(this._audioWorldPos);
      this.audioManager.playKoiSwim(this._audioWorldPos, intensity);
      boid.lastAudioSwimAt = this.elapsed;
    }
  }

  /**
   * Risolve eventuali contatti ravvicinati tra coppie di carpe tramite
   * cuscinetto 3D a capsule (2 passaggi sulle 3 coppie), impedendo ogni
   * compenetrazione visiva senza scatti.
   */
  _resolveKoiCollisions(pond) {
    const boids = this._boids;
    const count = boids.length;
    if (count < 2) return;

    for (let pass = 0; pass < 2; pass++) {
      for (let i = 0; i < count; i++) {
        for (let j = i + 1; j < count; j++) {
          const a = boids[i];
          const b = boids[j];
          const cap = this._closestBetweenKoiCapsules(a, b);

          if (cap.dist < MIN_CAPSULE_DIST) {
            const overlap = MIN_CAPSULE_DIST - cap.dist;
            const halfPush = overlap * 0.52;

            // Separazione morbida principalmente orizzontale con leggero scavalcamento verticale
            const pushX = cap.nx * halfPush;
            const pushZ = cap.nz * halfPush;
            const vertHint =
              Math.abs(cap.ny) > 0.15 ? cap.ny : i % 2 === 0 ? 0.3 : -0.3;
            const pushY = vertHint * halfPush * 0.45;

            a.pos.x += pushX;
            a.pos.y += pushY;
            a.pos.z += pushZ;

            b.pos.x -= pushX;
            b.pos.y -= pushY;
            b.pos.z -= pushZ;

            this._clampBoidPosition(pond, a.pos);
            this._clampBoidPosition(pond, b.pos);
          }
        }
      }
    }
  }

  /**
   * Calcola e applica l'aggiornamento di un frame Boids per tutte le carpe.
   */
  _stepBoids(pond, dt) {
    const boids = this._boids;
    const count = boids.length;
    const m = this._metrics;
    const rocks = this.garden?.rocks;

    // 1. Innesca eventuale fuga immediata
    if (this._hasScare) {
      for (let i = 0; i < count; i++) {
        this._triggerBoidScare(boids[i], pond);
      }
    }

    // 2. Calcola forze e integra la cinematica di ciascuna carpa
    for (let i = 0; i < count; i++) {
      const b = boids[i];
      const fwdX = Math.sin(b.yaw);
      const fwdZ = Math.cos(b.yaw);

      // Stato emotivo continuo: fuga vs curiosità vs crociera zen
      if (b.fleeTimer > 0) {
        // Se la mano è tornata immobile in acqua, le carpe si calmano leggermente prima
        const calmRecovery = this._hasAttract ? 1.45 : 1.0;
        b.fleeTimer = Math.max(0, b.fleeTimer - dt * calmRecovery);
        b.fleeIntensity = b.fleeDuration > 0 ? b.fleeTimer / b.fleeDuration : 0;
        b.curiosity = Math.max(0, b.curiosity - dt * 4.5);
      } else {
        b.fleeIntensity = 0;
        if (this._hasAttract) {
          b.curiosity = Math.min(1, b.curiosity + dt * 2.2);
        } else {
          b.curiosity = Math.max(0, b.curiosity - dt * 0.9);
        }
      }

      const isFleeing = b.fleeIntensity > 0.01;
      const curiosity = b.curiosity;
      const distToFingerNow = this._hasAttract
        ? Math.hypot(this._attractPos.x - b.pos.x, this._attractPos.z - b.pos.z)
        : Infinity;
      const closeCurious =
        curiosity * (1 - THREE.MathUtils.smoothstep(distToFingerNow, 0.08, 0.17));

      // --- A. PROSSIMITÀ BORDI (Normale reale della riva/parete + muso + lookahead calibrato sul laghetto) ---
      const bnd = this._sampleBoundaryInfo(pond, b.pos.x, b.pos.z);
      const bndNX = bnd.nx;
      const bndNZ = bnd.nz;

      const snoutClear = this._evaluateSafeClearance(
        pond,
        b.pos.x + fwdX * 0.024,
        b.pos.z + fwdZ * 0.024
      );
      let lookDist = 0.044 + b.speed * 0.15;
      // Quando è attratta verso il dito, il baffo non deve oltrepassare il dito fino al muro dietro!
      if (this._hasAttract && curiosity > 0.25 && distToFingerNow < lookDist + 0.015) {
        lookDist = Math.max(0.026, Math.min(lookDist, distToFingerNow - 0.006));
      }
      const lookClear = this._evaluateSafeClearance(
        pond,
        b.pos.x + fwdX * lookDist,
        b.pos.z + fwdZ * lookDist
      );

      const posUrgency = THREE.MathUtils.clamp((0.046 - bnd.minClear) / 0.046, 0, 1);
      const snoutUrgency = THREE.MathUtils.clamp((0.028 - snoutClear) / 0.028, 0, 1);
      const lookUrgency = THREE.MathUtils.clamp((0.016 - lookClear) / 0.044, 0, 1);
      const actualBorderUrgency = Math.max(posUrgency, snoutUrgency);
      const boundaryUrgency = Math.max(actualBorderUrgency, lookUrgency * 0.85);

      // Vicino ai bordi attenuamo progressivamente le forze libere così nulla spinge la carpa nel muro
      const interiorAuthority = Math.pow(1 - boundaryUrgency, 1.5);

      // --- B. REGOLE BOIDS CON SEPARAZIONE A CAPSULE 3D ---
      let sepX = 0;
      let sepZ = 0;
      let sepY = 0;
      let minNeighborCapDist = Infinity;
      let alignX = 0;
      let alignZ = 0;
      let alignCount = 0;
      let cohX = 0;
      let cohZ = 0;
      let cohCount = 0;

      // Vicino al dito fermo riduciamo dolcemente il raggio di separazione morbida (restando
      // protetti dal cuscinetto rigido a 4.4 cm) così tutte e 3 possono radunarsi vicine al dito!
      const effectiveSepDist = THREE.MathUtils.lerp(
        SEPARATION_CAP_DIST,
        CURIOUS_SEPARATION_CAP_DIST,
        closeCurious
      );

      for (let j = 0; j < count; j++) {
        if (i === j) continue;
        const other = boids[j];
        const cap = this._closestBetweenKoiCapsules(b, other);
        if (cap.dist < minNeighborCapDist) minNeighborCapDist = cap.dist;

        if (cap.dist < effectiveSepDist) {
          const t = 1 - cap.dist / effectiveSepDist;
          // Curva lineare + quadratica: inizia a deviare dolcemente presto e respinge con decisione da vicino
          const push = t + 2.8 * t * t;
          sepX += cap.nx * push;
          sepZ += cap.nz * push;

          // Schivata tangenziale morbida negli incroci frontali (si sorpassano di fianco come carpe vere)
          const headOn = Math.max(0, -(fwdX * cap.nx + fwdZ * cap.nz));
          if (headOn > 0.25) {
            const dodge = headOn * push * 0.65;
            sepX += -cap.nz * dodge;
            sepZ += cap.nx * dodge;
          }

          // Scavalcamento verticale naturale (una passa leggermente sopra, l'altra sotto)
          const dy = b.pos.y - other.pos.y;
          const vertSign = Math.abs(dy) > 0.008 ? Math.sign(dy) : i < j ? 1 : -1;
          sepY += vertSign * push * 0.55;
        }

        const horizDist = Math.hypot(b.pos.x - other.pos.x, b.pos.z - other.pos.z);
        if (horizDist < ALIGNMENT_RADIUS) {
          alignX += Math.sin(other.yaw);
          alignZ += Math.cos(other.yaw);
          alignCount++;
        }

        if (horizDist < COHESION_RADIUS && cap.dist > effectiveSepDist * 0.95) {
          cohX += other.pos.x;
          cohZ += other.pos.z;
          cohCount++;
        }
      }

      let steerX = 0;
      let steerZ = 0;

      // Separazione sempre ad alta priorità (più compatta mentre curiosano insieme attorno al dito)
      const sepWeight = isFleeing ? 3.5 : THREE.MathUtils.lerp(2.75, 1.9, closeCurious);
      steerX += sepX * sepWeight;
      steerZ += sepZ * sepWeight;

      // Allineamento e coesione ridotti a 0 durante la fuga, la curiosità intensa e vicino ai bordi
      const schoolScale = (1 - b.fleeIntensity) * (1 - curiosity * 0.92) * interiorAuthority;
      if (alignCount > 0 && schoolScale > 0.02) {
        const aLen = Math.hypot(alignX, alignZ) || 1;
        steerX += (alignX / aLen) * 0.58 * schoolScale;
        steerZ += (alignZ / aLen) * 0.58 * schoolScale;
      }

      if (cohCount > 0 && schoolScale > 0.02) {
        const cx = cohX / cohCount - b.pos.x;
        const cz = cohZ / cohCount - b.pos.z;
        const cLen = Math.hypot(cx, cz) || 1;
        steerX += (cx / cLen) * 0.38 * schoolScale;
        steerZ += (cz / cLen) * 0.38 * schoolScale;
      }

      // --- C. WANDER FLUIDO (attenuato al minimo quando sono incuriosite dal dito) ---
      b.wanderRate += ((Math.random() - 0.5) * 1.4 - b.wanderRate * 0.9) * dt;
      b.wanderAngle += (b.wanderRate + Math.sin(this.elapsed * 0.32 + b.index * 2.1) * 0.38) * dt;
      const wanderWeight =
        (isFleeing ? 0.1 : THREE.MathUtils.lerp(0.45, 0.04, curiosity)) * interiorAuthority;
      const wanderYaw = b.yaw + Math.sin(b.wanderAngle) * 0.78;
      steerX += Math.sin(wanderYaw) * wanderWeight;
      steerZ += Math.cos(wanderYaw) * wanderWeight;

      // Inerzia direzionale dolce (azzerata quando punta contro un bordo o sterza verso il dito!)
      const headingIntoBoundary = Math.max(0, -(fwdX * bndNX + fwdZ * bndNZ));
      const inertiaScale = interiorAuthority * (1 - headingIntoBoundary * boundaryUrgency) * (1 - curiosity * 0.6);
      steerX += fwdX * (isFleeing ? 0.2 : 0.42) * inertiaScale;
      steerZ += fwdZ * (isFleeing ? 0.2 : 0.42) * inertiaScale;

      // --- D. COMPORTAMENTO DI FUGA DISPERSA ---
      if (isFleeing) {
        const fleeDrive = (1.5 + b.fleeIntensity * 2.1) * (0.25 + 0.75 * interiorAuthority);
        steerX += b.scatterX * fleeDrive;
        steerZ += b.scatterZ * fleeDrive;

        if (this._hasScare) {
          const awayX = b.pos.x - this._scarePos.x;
          const awayZ = b.pos.z - this._scarePos.z;
          const awayDist = Math.hypot(awayX, awayZ);
          if (awayDist < 0.22 && awayDist > 1e-4) {
            const extra = (1 - awayDist / 0.22) * 2.4;
            steerX += (awayX / awayDist) * extra;
            steerZ += (awayZ / awayDist) * extra;
          }
        }
      }

      // --- E. COMPORTAMENTO CURIOSO VERSO IL DITO IMMERSO ---
      let rawBrakeFactor = 0;
      let targetY =
        m.waterY - b.preferredDepth + Math.sin(this.elapsed * 0.46 + b.depthPhase) * 0.012;

      if (curiosity > 0.02 && this._hasAttract) {
        b.curiosityOrbitAngle += dt * 0.58 * b.curiosityOrbitDir;

        const toFingerX = this._attractPos.x - b.pos.x;
        const toFingerZ = this._attractPos.z - b.pos.z;
        const distToFinger = Math.hypot(toFingerX, toFingerZ);

        // Da lontano puntano quasi dritte al dito; arrivate vicino (~7 cm) si dispongono
        // attorno al polpastrello (~3.6-5.2 cm dal baricentro = muso a ~1.5-3 cm dal dito!)
        const orbitBlend = 1 - THREE.MathUtils.smoothstep(distToFinger, 0.055, 0.12);
        const peekWave = 0.5 + 0.5 * Math.sin(this.elapsed * 1.1 + b.index * 2.1);
        const inspectRadius = THREE.MathUtils.lerp(0.038, 0.052, peekWave) * orbitBlend;

        let targetX = this._attractPos.x + Math.cos(b.curiosityOrbitAngle) * inspectRadius;
        let targetZ = this._attractPos.z + Math.sin(b.curiosityOrbitAngle) * inspectRadius;

        if (orbitBlend > 0.2 && this._evaluateSafeClearance(pond, targetX, targetZ) < 0.004) {
          b.curiosityOrbitDir *= -1;
          this._tempTarget.set(targetX, this._attractPos.y, targetZ);
          this._clampPointToSafeSwimVolume(pond, this._tempTarget);
          targetX = this._tempTarget.x;
          targetZ = this._tempTarget.z;
        }

        const toTargetX = targetX - b.pos.x;
        const toTargetZ = targetZ - b.pos.z;
        const distToTarget = Math.hypot(toTargetX, toTargetZ);

        // La curiosità cede SOLO se la carpa è fisicamente sul bordo rigido (non per il lookahead!)
        const curiousBoundaryMask = 1 - THREE.MathUtils.smoothstep(actualBorderUrgency, 0.65, 1.0);
        const crowdYield = THREE.MathUtils.smoothstep(minNeighborCapDist, 0.042, 0.062);

        if (distToTarget > 0.003) {
          const farBoost = THREE.MathUtils.smoothstep(distToFinger, 0.05, 0.15) * 1.8;
          const pull =
            (3.0 + farBoost) * curiosity * curiousBoundaryMask * (0.55 + 0.45 * crowdYield);
          steerX += (toTargetX / distToTarget) * pull;
          steerZ += (toTargetZ / distToTarget) * pull;
        }

        // Bolla minima sul polpastrello (~3.2 cm dal baricentro = ~1 cm dal muso)
        if (distToFinger < 0.032 && distToFinger > 1e-4) {
          const pushOut = ((0.032 - distToFinger) / 0.032) * 3.0 * curiosity;
          steerX -= (toFingerX / distToFinger) * pushOut;
          steerZ -= (toFingerZ / distToFinger) * pushOut;
        }

        rawBrakeFactor = THREE.MathUtils.clamp((0.095 - distToFinger) / 0.052, 0, 1) * curiosity;
        // Risalgono bene verso il dito appena sotto il pelo d'acqua, su 3 piani sfalsati di 1.2 cm
        const desiredCuriousY = Math.min(
          m.waterY - TOP_CLEARANCE - 0.002,
          this._attractPos.y - 0.004 - 0.012 * b.index
        );
        targetY = THREE.MathUtils.lerp(targetY, desiredCuriousY, curiosity * 0.94);

        // Quando la carpa curiosa affiora molto vicino al dito fermo, emette un dolce bloop di superficie
        if (
          this.audioManager &&
          curiosity > 0.68 &&
          distToFinger < 0.075 &&
          m.waterY - b.pos.y < 0.032 &&
          this.elapsed - b.lastSurfaceAudioAt > 4.5
        ) {
          this._audioWorldPos.copy(b.pos);
          pond.localToWorld(this._audioWorldPos);
          this.audioManager.playKoiSurface(this._audioWorldPos);
          b.lastSurfaceAudioAt = this.elapsed;
        }
      } else if (isFleeing) {
        const diveDepth = Math.min(0.115, b.preferredDepth + 0.038);
        targetY = THREE.MathUtils.lerp(targetY, m.waterY - diveDepth, b.fleeIntensity * 0.85);
      }

      // --- F. EVITAMENTO ROCCE SOMMERSE ---
      if (rocks?.length) {
        for (let rIdx = 0; rIdx < rocks.length; rIdx++) {
          const rock = rocks[rIdx];
          if (!rock.parent) continue;
          const rx = rock.position.x - pond.position.x;
          const ry = rock.position.y - pond.position.y;
          const rz = rock.position.z - pond.position.z;
          const rad = rock.userData?.radius || 0.03;

          if (ry > m.waterY + rad) continue;
          const dx = b.pos.x - rx;
          const dz = b.pos.z - rz;
          const dy = b.pos.y - ry;
          const avoidR = rad + 0.052;
          const dHoriz = Math.hypot(dx, dz);

          if (dHoriz < avoidR && Math.abs(dy) < rad + 0.038 && dHoriz > 1e-4) {
            const push = Math.pow(1 - dHoriz / avoidR, 1.4) * 3.4;
            steerX += (dx / dHoriz) * push;
            steerZ += (dz / dHoriz) * push;
            targetY = Math.max(targetY, ry + rad + 0.022);
          }
        }
      }

      // --- G. FLUSSO TANGENZIALE E RIENTRO MORBIDO DAI BORDI (ZERO INCASTRI) ---
      if (boundaryUrgency > 0.001) {
        // Due tangenti lungo il bordo (parete dritta o riva curva reale)
        const t1x = -bndNZ;
        const t1z = bndNX;
        const t2x = bndNZ;
        const t2z = -bndNX;

        // Sceglie la tangente che conduce verso più acqua aperta (con lieve continuità di direzione)
        const probe = 0.12;
        const open1 = this._evaluateSafeClearance(pond, b.pos.x + t1x * probe, b.pos.z + t1z * probe);
        const open2 = this._evaluateSafeClearance(pond, b.pos.x + t2x * probe, b.pos.z + t2z * probe);
        const score1 = open1 * 4.2 + (fwdX * t1x + fwdZ * t1z) * 0.55 + b.preferredTurnSign * 0.08;
        const score2 = open2 * 4.2 + (fwdX * t2x + fwdZ * t2z) * 0.55 - b.preferredTurnSign * 0.08;

        const bestTX = score1 >= score2 ? t1x : t2x;
        const bestTZ = score1 >= score2 ? t1z : t2z;

        // Vettore verso il cuore aperto e profondo del laghetto (ancora di sicurezza assoluta)
        const toCX = m.centerLocalX - b.pos.x;
        const toCZ = m.centerLocalZ - b.pos.z;
        const toCLen = Math.hypot(toCX, toCZ) || 1;
        const centerDirX = toCX / toCLen;
        const centerDirZ = toCZ / toCLen;

        // A distanza media scorre parallela al bordo; vicino al margine rientra decisa verso l'interno
        const tangentBlend = THREE.MathUtils.lerp(0.82, 0.25, boundaryUrgency);
        const inwardBlend = THREE.MathUtils.lerp(0.65, 1.35, boundaryUrgency);
        const centerBlend = THREE.MathUtils.smoothstep(boundaryUrgency, 0.50, 1.0) * 0.55;

        // Se sta puntando un dito immerso ma non è ancora a ridosso fisico del bordo, ammorbidiamo il bordo soft
        const curiousSoftDamp =
          curiosity > 0.2 && this._hasAttract
            ? THREE.MathUtils.lerp(0.45, 1.0, actualBorderUrgency)
            : 1.0;
        const bndForce = THREE.MathUtils.smoothstep(boundaryUrgency, 0.0, 1.0) * 4.8 * curiousSoftDamp;
        steerX += (bestTX * tangentBlend + bndNX * inwardBlend + centerDirX * centerBlend) * bndForce;
        steerZ += (bestTZ * tangentBlend + bndNZ * inwardBlend + centerDirZ * centerBlend) * bndForce;
      }

      // --- H. STERZO CONTINUO CON ISTERESI ANTI-DEADLOCK A 180° ---
      const steerLen = Math.hypot(steerX, steerZ);
      let effectiveDYaw = 0;

      if (steerLen > 1e-5) {
        const desX = steerX / steerLen;
        const desZ = steerZ / steerLen;

        const dot = THREE.MathUtils.clamp(fwdX * desX + fwdZ * desZ, -1, 1);
        const cross = desX * fwdZ - desZ * fwdX;
        const rawDYaw = Math.atan2(cross, dot);

        // Quando il target è quasi dietro (> ~98°), blocca il verso di svolta sul lato
        // più aperto del laghetto finché non ha completato la virata (zero oscillazioni ±π!)
        if (dot < -0.15) {
          if (b.turnLockSign === 0) {
            const leftOpen = this._evaluateSafeClearance(
              pond,
              b.pos.x + Math.sin(b.yaw + 1.05) * 0.13,
              b.pos.z + Math.cos(b.yaw + 1.05) * 0.13
            );
            const rightOpen = this._evaluateSafeClearance(
              pond,
              b.pos.x + Math.sin(b.yaw - 1.05) * 0.13,
              b.pos.z + Math.cos(b.yaw - 1.05) * 0.13
            );
            const diff = leftOpen - rightOpen;
            if (Math.abs(diff) > 0.008) {
              b.turnLockSign = diff > 0 ? 1 : -1;
            } else if (Math.abs(cross) > 0.15) {
              b.turnLockSign = cross > 0 ? 1 : -1;
            } else {
              b.turnLockSign = b.preferredTurnSign;
            }
          }
          effectiveDYaw = b.turnLockSign * Math.max(Math.abs(rawDYaw), 1.4);
        } else {
          if (b.turnLockSign !== 0 && dot > 0.25) {
            b.turnLockSign = 0;
          }
          effectiveDYaw =
            b.turnLockSign !== 0
              ? b.turnLockSign * Math.abs(rawDYaw)
              : rawDYaw;
        }
      } else {
        b.turnLockSign = 0;
      }

      // Velocità angolare massima 100% continua (zero salti a gradino!)
      const urgentTurn = THREE.MathUtils.smoothstep(boundaryUrgency, 0.2, 0.95);
      const fleeTurn = THREE.MathUtils.smoothstep(b.fleeIntensity, 0.0, 0.35);
      const calmTurn = THREE.MathUtils.lerp(2.05, 3.3, curiosity);
      const maxTurnRate = Math.max(
        calmTurn,
        THREE.MathUtils.lerp(calmTurn, 4.4, urgentTurn),
        THREE.MathUtils.lerp(calmTurn, 4.9, fleeTurn)
      );

      // Risposta proporzionale morbida: smorza l'arrivo sull'angolo target senza overshoot
      const desiredTurnRate = THREE.MathUtils.clamp(effectiveDYaw * 4.2, -maxTurnRate, maxTurnRate);
      const turnTau = isFleeing || boundaryUrgency > 0.6 ? 0.09 : 0.14;
      const turnAlpha = 1 - Math.exp(-dt / turnTau);
      b.turnRate += (desiredTurnRate - b.turnRate) * turnAlpha;
      b.yaw = wrapAngle(b.yaw + b.turnRate * dt);

      // --- I. VELOCITÀ FLUIDA E RALLENTAMENTO IN VIRATA STRETTA SUL BORDO ---
      let targetSpeed = b.baseSpeed * (0.93 + 0.14 * Math.sin(this.elapsed * 0.55 + b.index * 1.7));
      if (isFleeing) {
        const burst = Math.pow(b.fleeIntensity, 1.35);
        targetSpeed = THREE.MathUtils.lerp(b.baseSpeed, FLEE_PEAK_SPEED, burst);
      } else if (curiosity > 0.02 && this._hasAttract) {
        const curiousSpeed = THREE.MathUtils.lerp(
          CURIOUS_APPROACH_SPEED,
          CURIOUS_HOVER_SPEED,
          rawBrakeFactor
        );
        targetSpeed = THREE.MathUtils.lerp(targetSpeed, curiousSpeed, curiosity);
      }

      // Se sta ancora girando via da un bordo vicino, rallenta l'avanzamento così compie una curva stretta e pulita
      const wallHeadOnBrake = headingIntoBoundary * THREE.MathUtils.smoothstep(boundaryUrgency, 0.35, 1.0);
      targetSpeed *= 1 - wallHeadOnBrake * 0.62;

      if (!isFleeing) {
        targetSpeed *= 1 - THREE.MathUtils.clamp(Math.abs(b.turnRate) * 0.075, 0, 0.28);
      }
      targetSpeed = Math.max(0.022, targetSpeed);

      const accelTau = targetSpeed > b.speed ? (isFleeing ? 0.12 : 0.36) : 0.42;
      const spdAlpha = 1 - Math.exp(-dt / accelTau);
      b.speed += (targetSpeed - b.speed) * spdAlpha;

      // Avanzamento orizzontale
      b.pos.x += Math.sin(b.yaw) * b.speed * dt;
      b.pos.z += Math.cos(b.yaw) * b.speed * dt;

      // Avanzamento verticale con separazione verticale dolce
      const bedYHere = getPondBedY(pond, b.pos.x, b.pos.z);
      const maxY = m.waterY - TOP_CLEARANCE;
      const minY = Math.min(maxY - 0.004, bedYHere + BED_CLEARANCE);
      const clampedTargetY = THREE.MathUtils.clamp(targetY + sepY * 0.022, minY, maxY);

      const desiredVelY = THREE.MathUtils.clamp(
        (clampedTargetY - b.pos.y) * (isFleeing ? 2.4 : 1.5),
        -0.055,
        0.055
      );
      const vyAlpha = 1 - Math.exp(-dt / 0.18);
      b.velY += (desiredVelY - b.velY) * vyAlpha;
      b.pos.y += b.velY * dt;

      // Clamp rigoroso di sicurezza sui confini del laghetto
      const hitWall = this._clampBoidPosition(pond, b.pos);
      if (hitWall && isFleeing) {
        const toCenterX = m.centerLocalX - b.pos.x;
        const toCenterZ = m.centerLocalZ - b.pos.z;
        const cLen = Math.hypot(toCenterX, toCenterZ) || 1;
        b.scatterX = toCenterX / cLen;
        b.scatterZ = toCenterZ / cLen;
      }

      if (b.pos.y >= maxY && b.velY > 0) b.velY = 0;
      if (b.pos.y <= minY && b.velY < 0) b.velY = 0;

      // Smooth freno pinne
      const brakeAlpha = 1 - Math.exp(-dt / 0.18);
      b.brakeSmooth += (rawBrakeFactor - b.brakeSmooth) * brakeAlpha;
    }

    // 3. Cuscinetto collisionale 3D a capsule tra le 3 carpe (zero compenetrazioni!)
    this._resolveKoiCollisions(pond);

    // 4. Applica trasformazioni e animazione articolata ultra-fluida
    for (let i = 0; i < count; i++) {
      const b = boids[i];

      const targetPitch = -Math.asin(
        THREE.MathUtils.clamp(b.velY / Math.max(0.045, b.speed), -0.32, 0.32)
      );
      const targetRoll =
        THREE.MathUtils.clamp(b.turnRate * 0.065, -0.18, 0.18) +
        Math.sin(b.swimPhase * 0.25) * 0.022;

      const attAlpha = 1 - Math.exp(-dt / 0.15);
      b.pitch += (targetPitch - b.pitch) * attAlpha;
      b.roll += (targetRoll - b.roll) * attAlpha;

      b.koi.position.copy(b.pos);
      b.koi.rotation.set(b.pitch, b.yaw, b.roll);

      // Frequenza, ampiezza e curvatura della coda filtrate dolcemente (zero scatti/glitch!)
      const targetWaveRate = 2.4 + b.speed * 34.0 + b.fleeIntensity * 3.6;
      const waveAlpha = 1 - Math.exp(-dt / 0.18);
      b.waveRate += (targetWaveRate - b.waveRate) * waveAlpha;
      b.swimPhase += dt * b.waveRate;

      const targetEffort = THREE.MathUtils.clamp(
        0.86 + b.speed * 1.15 + b.fleeIntensity * 0.26,
        0.84,
        1.28
      );
      b.animEffort += (targetEffort - b.animEffort) * waveAlpha;

      const targetCurv = THREE.MathUtils.clamp(b.turnRate * 0.24, -0.82, 0.82);
      const curvAlpha = 1 - Math.exp(-dt / 0.22);
      b.smoothCurvature += (targetCurv - b.smoothCurvature) * curvAlpha;

      animateKoiPose(b.koi, b.swimPhase, b.animEffort, b.smoothCurvature, b.brakeSmooth);
    }
  }

  /**
   * Da chiamare ad ogni frame nell'animation loop.
   */
  update() {
    const pond = this.garden?.pond;
    if (!pond) return;

    // Reset automatico dei riferimenti quando il giardino viene rigenerato dal gong
    if (this._trackedPond !== pond) {
      this._syncWithPond(pond);
    }

    // Clamp conservativo del dt per proteggere da micro-hiccup di frame rate in WebXR
    const rawDt = this.clock.getDelta();
    const dt = rawDt > 0 ? THREE.MathUtils.clamp(rawDt, 1 / 120, 1 / 30) : 1 / 60;
    this.elapsed += dt;

    if (!this.garden.group.visible || this._boids.length === 0) return;

    this._updateFingerStimuli(pond, dt);
    this._stepBoids(pond, dt);
  }
}
