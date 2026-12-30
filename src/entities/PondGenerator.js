/**
 * Genera proceduralmente il laghetto zen ancorato a un angolo della vasca:
 * - Fondale concavo profondo (~18 cm sotto il pelo dell'acqua nella vasca da
 *   25 cm) con sponde naturali, ondulazioni organiche e sassi di fiume sommersi.
 * - Pannello d'acqua azzurrino semitrasparente (placeholder pulito in attesa
 *   dello shader d'acqua avanzato della Fase 9).
 * - Sottile striscia organica di sabbia bagnata allineata al millimetro con il
 *   contorno reale del laghetto e con il ritaglio della sabbia asciutta.
 * - Ciottoli levigati di fiume e ciuffi di erba da stagno (carici / giunchi)
 *   che crescono sulla sabbia bagnata negli interstizi tra i sassolini.
 *
 * Il contorno è parametrizzato per angolo polare esatto (con raggio ellittico
 * esatto in coordinate polari) e `boundaryRadiusAtAngle` esegue l'intersezione
 * raggio-segmento esatta sui lati del contorno: questo garantisce allineamento
 * perfetto tra specchio d'acqua, fondale, sabbia bagnata, ciottoli, erba e
 * ritaglio di sabbia/vasca su tutti e 4 gli angoli e anche per salvataggi legacy.
 */
import * as THREE from 'three';
import { sandBaseTexture, rockBaseTexture } from '../utils/ProceduralTextureFactory.js';
import {
  createSharedWaterUniforms,
  createZenWaterMaterial,
  applyUnderwaterCaustics,
} from '../utils/WaterShaderFactory.js';

const POND_WATER_COLOR = 0x52a6a0;

// Il gruppo del laghetto è ancorato direttamente alla quota `sandTopY` della
// sabbia asciutta: tutte le quote interne (fondale, sabbia bagnata, pannello
// d'acqua) sono espresse relativamente a `y = 0` (= `sandTopY`).
const SURFACE_LIFT = 0;

const WATER_Y = -0.004;        // Pelo dell'acqua incassato 4 mm sotto la sabbia asciutta
const TRAY_TOP_Y = -0.015;     // Quota superiore della cornice in legno rispetto a sandTopY
const BED_SHORE_Y = -0.008;    // Bordo del fondale sotto la sabbia bagnata (sopra TRAY_TOP_Y)
const BED_MAX_DEPTH = -0.185;  // Fondale profondo (~18 cm d'acqua nella vasca da 25 cm)

const WET_STRIP_BASE_WIDTH = 0.040;

// PRNG deterministico (Mulberry32) per dettagli coerenti tra salvataggi
function createPRNG(seed) {
  let state = seed >>> 0;
  return function () {
    let t = (state += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Determina l'intervallo angolare `[angleStart, angleEnd]` rivolto verso
 * l'interno della vasca a partire dall'angolo scelto (`cornerX`, `cornerZ`).
 */
function interiorAngleRange(cornerX, cornerZ) {
  if (cornerX > 0 && cornerZ > 0) return [Math.PI, 1.5 * Math.PI];
  if (cornerX > 0 && cornerZ < 0) return [0.5 * Math.PI, Math.PI];
  if (cornerX < 0 && cornerZ > 0) return [1.5 * Math.PI, 2 * Math.PI];
  return [0, 0.5 * Math.PI];
}

/**
 * Calcola gli angoli polari reali (in [angleStart, angleEnd]) di ciascun punto
 * del contorno così che `boundaryRadiusAtAngle` non dipenda mai dall'ipotesi
 * di spaziatura angolare uniforme.
 */
function computeContourPolarAngles(contour, angleStart, angleEnd) {
  const twoPi = Math.PI * 2;
  return contour.map((pt, i) => {
    if (i === 0) return angleStart;
    if (i === contour.length - 1) return angleEnd;
    let a = ((Math.atan2(pt.z, pt.x) % twoPi) + twoPi) % twoPi;
    if (angleEnd >= twoPi - 1e-5 && a < 1e-5) a = twoPi;
    return THREE.MathUtils.clamp(a, angleStart, angleEnd);
  });
}

/**
 * Genera il contorno organico e fluido del laghetto (32 punti) usando il raggio
 * ellittico esatto a ogni angolo polare `angle`, così che `atan2(z, x) === angle`
 * per costruzione e i due estremi giacciano esattamente sulle pareti della vasca.
 */
function generateContour(angleStart, angleEnd, radiusX, radiusZ, irregularity, segments, prng) {
  const rawNoise = [];
  for (let i = 0; i < segments; i++) {
    rawNoise.push(1 + (prng() - 0.5) * 2 * irregularity);
  }

  // Triplo filtro passa-basso per curve sinuose e naturali prive di spigoli
  let smoothed = rawNoise;
  for (let pass = 0; pass < 3; pass++) {
    smoothed = smoothed.map((value, i) => {
      const prev = smoothed[Math.max(0, i - 1)];
      const next = smoothed[Math.min(segments - 1, i + 1)];
      return (prev + value * 2 + next) / 4;
    });
  }

  const points = [];
  for (let i = 0; i < segments; i++) {
    const angle = THREE.MathUtils.lerp(angleStart, angleEnd, i / (segments - 1));
    const cosA = Math.cos(angle);
    const sinA = Math.sin(angle);
    // Raggio polare esatto dell'ellisse (x/radiusX)^2 + (z/radiusZ)^2 = 1
    const ellipseR = (radiusX * radiusZ) / Math.hypot(radiusZ * cosA, radiusX * sinA);
    const r = ellipseR * smoothed[i];
    points.push({
      x: cosA * r,
      z: sinA * r,
    });
  }
  return points;
}

/**
 * Ricampiona un contorno legacy (es. vecchi salvataggi a 12 punti) in una curva
 * morbida 2D preservando fedelmente la forma originale e i due punti sulle pareti.
 */
function ensureSmoothContour(contour, targetSegments = 32) {
  if (contour.length >= targetSegments) return contour;

  const ctrl = contour.map((p) => new THREE.Vector3(p.x, 0, p.z));
  const curve = new THREE.CatmullRomCurve3(ctrl, false, 'centripetal', 0.5);
  const resampled = [];

  for (let i = 0; i < targetSegments; i++) {
    if (i === 0) {
      resampled.push({ x: contour[0].x, z: contour[0].z });
    } else if (i === targetSegments - 1) {
      const last = contour[contour.length - 1];
      resampled.push({ x: last.x, z: last.z });
    } else {
      const pt = curve.getPoint(i / (targetSegments - 1));
      resampled.push({ x: pt.x, z: pt.z });
    }
  }
  return resampled;
}

/**
 * Calcola la quota locale del fondale del laghetto in funzione della frazione
 * radiale `u` (0 = angolo profondo, 1 = contorno riva) e delle coordinate `(x, z)`.
 * - Vicino alla riva (`u = 1.0 -> 0.88`) resta dolce e poco profondo per poi
 *   scendere fluidamente nella conca profonda fino a ~18.5 cm.
 */
function evaluateBedHeight(u, x, z, seedPhase) {
  const clampedU = THREE.MathUtils.clamp(u, 0, 1);
  // Discesa progressiva: gradino naturale lungo la riva + conca ampia e profonda
  const depthFactor = Math.pow(1.0 - Math.pow(clampedU, 2.35), 1.25);
  const baseDepth = THREE.MathUtils.lerp(BED_SHORE_Y, BED_MAX_DEPTH, depthFactor);

  // Ondulazioni organiche del fondale sabbioso/limoso (azzerate vicino alla riva)
  const undulationMask = Math.pow(Math.max(0, 1 - clampedU), 1.4);
  const ripple =
    (Math.sin(x * 24 + z * 18 + seedPhase) * 0.0045 +
      Math.cos(x * 39 - z * 31 + seedPhase * 1.7) * 0.0025) *
    undulationMask;

  return baseDepth + ripple;
}

/**
 * Calcola la larghezza locale della sottile striscia di sabbia bagnata lungo
 * la riva (sempre compresa in ~3.2–4.8 cm, così da non assottigliarsi mai troppo).
 */
function evaluateWetStripWidth(angFrac, seedPhase) {
  return (
    WET_STRIP_BASE_WIDTH +
    0.0055 * Math.sin(angFrac * Math.PI * 5.0 + seedPhase) +
    0.0028 * Math.cos(angFrac * Math.PI * 9.0 + seedPhase * 1.9)
  );
}

/**
 * Calcola la quota della superficie della striscia di sabbia bagnata a distanza
 * radiale `s` dal contorno (`s < 0` in acqua, `s > 0` verso la sabbia asciutta).
 * Garantisce che già a `s = +0.007 m` (prima del ritaglio della sabbia asciutta
 * a `s = +0.011 m`) la sabbia bagnata sia leggermente sopra `y = 0`.
 */
function evaluateWetBankHeight(s, stripWidth, angFrac, seedPhase) {
  const microWave =
    0.0005 * Math.sin(angFrac * Math.PI * 11 + seedPhase * 1.3) +
    0.0003 * Math.cos(angFrac * Math.PI * 19 - seedPhase);

  if (s <= -0.002) {
    const t = THREE.MathUtils.clamp((s + 0.024) / 0.022, 0, 1);
    return THREE.MathUtils.lerp(-0.024, -0.0048, t);
  }
  if (s <= 0.007) {
    const t = (s + 0.002) / 0.009;
    const smooth = t * t * (3 - 2 * t);
    return THREE.MathUtils.lerp(-0.0048, 0.0013, smooth) + microWave * smooth;
  }
  const crownS = stripWidth * 0.52;
  if (s <= crownS) {
    const t = (s - 0.007) / Math.max(1e-4, crownS - 0.007);
    return THREE.MathUtils.lerp(0.0013, 0.0016, t) + microWave;
  }
  const outerS = stripWidth * 0.88;
  if (s <= outerS) {
    const t = (s - crownS) / Math.max(1e-4, outerS - crownS);
    return THREE.MathUtils.lerp(0.0016, 0.0007, t) + microWave * (1 - t);
  }
  const tuckT = THREE.MathUtils.clamp((s - outerS) / Math.max(1e-4, stripWidth * 0.20), 0, 1);
  return THREE.MathUtils.lerp(0.0007, -0.0070, tuckT);
}

/**
 * Crea una geometria levigata di ciottolo di fiume (sfera geodetica saldata a
 * dettaglio 2 deformata dolcemente) per sassolini di riva e pietre sommerse.
 */
function createSmoothPebbleGeometry(baseRadius = 0.014) {
  const raw = new THREE.IcosahedronGeometry(baseRadius, 2);
  const rawPos = raw.attributes.position;

  const vertexMap = new Map();
  const positions = [];
  const uvs = [];
  const indices = [];

  for (let i = 0; i < rawPos.count; i++) {
    const x = rawPos.getX(i);
    const y = rawPos.getY(i);
    const z = rawPos.getZ(i);
    const key = `${Math.round(x * 100000)}|${Math.round(y * 100000)}|${Math.round(z * 100000)}`;

    let idx = vertexMap.get(key);
    if (idx === undefined) {
      idx = positions.length / 3;
      vertexMap.set(key, idx);

      const len = Math.hypot(x, y, z) || 1;
      const dx = x / len;
      const dy = y / len;
      const dz = z / len;

      const wobble =
        1.0 +
        0.10 * Math.sin(dx * 3.1 + dz * 2.4) +
        0.07 * Math.cos(dy * 3.7 - dx * 2.8) +
        0.04 * Math.sin((dx + dy + dz) * 4.5);

      const px = dx * baseRadius * wobble * 1.14;
      const py = dy * baseRadius * wobble * 0.62;
      const pz = dz * baseRadius * wobble * 0.94;

      positions.push(px, py, pz);
      uvs.push(
        0.5 + Math.atan2(dz, dx) / (Math.PI * 2),
        0.5 - Math.asin(THREE.MathUtils.clamp(dy, -1, 1)) / Math.PI
      );
    }
    indices.push(idx);
  }

  raw.dispose();

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

/**
 * Costruisce il fondale 3D concavo e profondo del laghetto insieme alle due
 * pareti interne di contenimento lungo l'angolo della vasca (dal fondo fino al
 * bordo superiore in legno a `TRAY_TOP_Y`).
 */
function buildPondBedMesh(contour, seedPhase, waterUniforms) {
  const radialRings = 18;
  const angCount = contour.length;
  const positions = [];
  const uvs = [];
  const colors = [];
  const indices = [];

  const shallowCol = new THREE.Color(0x6e5d44);
  const midCol = new THREE.Color(0x414e3d);
  const deepCol = new THREE.Color(0x1f3134);
  const tmpCol = new THREE.Color();

  // Estendiamo l'anello esterno di +0.012 m oltre il contorno per rincalzarlo sotto la sabbia bagnata
  for (let r = 0; r <= radialRings; r++) {
    const rawU = r / radialRings;
    const isOuterLip = r === radialRings;

    for (let j = 0; j < angCount; j++) {
      const pt = contour[j];
      let x = pt.x * rawU;
      let z = pt.z * rawU;
      if (isOuterLip) {
        const len = Math.hypot(pt.x, pt.z) || 1;
        x = pt.x + (pt.x / len) * 0.012;
        z = pt.z + (pt.z / len) * 0.012;
      }

      const y = evaluateBedHeight(rawU, x, z, seedPhase);
      positions.push(x, y, z);
      uvs.push(x * 3.5, z * 3.5);

      // Gradiente cromatico di profondità: sabbia umida -> limo muschioso -> abisso ardesia
      const depthT = THREE.MathUtils.clamp((y - BED_SHORE_Y) / (BED_MAX_DEPTH - BED_SHORE_Y), 0, 1);
      if (depthT < 0.45) {
        tmpCol.copy(shallowCol).lerp(midCol, depthT / 0.45);
      } else {
        tmpCol.copy(midCol).lerp(deepCol, (depthT - 0.45) / 0.55);
      }
      const mottle =
        0.88 + 0.24 * (0.5 + 0.5 * Math.sin(x * 37 + z * 29 + seedPhase) * Math.cos(x * 19 - z * 43));
      colors.push(tmpCol.r * mottle, tmpCol.g * mottle, tmpCol.b * mottle);
    }
  }

  // Griglia polare con normale garantita verso +Y
  for (let r = 0; r < radialRings; r++) {
    for (let j = 0; j < angCount - 1; j++) {
      const v00 = r * angCount + j;
      const v10 = (r + 1) * angCount + j;
      const v01 = r * angCount + (j + 1);
      const v11 = (r + 1) * angCount + (j + 1);

      indices.push(v00, v01, v10);
      indices.push(v01, v11, v10);
    }
  }

  // Pareti interne stagne lungo i due lati dritti dell'angolo (dal fondale profondo fino a TRAY_TOP_Y)
  function addInnerRetainingWall(contourIdx, flipWinding) {
    const wallPt = contour[contourIdx];
    const baseOffset = positions.length / 3;
    const wallColDeep = new THREE.Color(0x28231d);
    const wallColTop = new THREE.Color(0x524232);

    for (let r = 0; r <= radialRings; r++) {
      const u = r / radialRings;
      const x = wallPt.x * u;
      const z = wallPt.z * u;
      const yBottom = evaluateBedHeight(u, x, z, seedPhase);
      const yTop = Math.max(yBottom, TRAY_TOP_Y + 0.001);

      positions.push(x, yBottom, z);
      uvs.push(u * 2.5, 0);
      colors.push(wallColDeep.r, wallColDeep.g, wallColDeep.b);

      positions.push(x, yTop, z);
      uvs.push(u * 2.5, 0.8);
      colors.push(wallColTop.r, wallColTop.g, wallColTop.b);
    }

    for (let r = 0; r < radialRings; r++) {
      const a = baseOffset + r * 2;
      const d = baseOffset + r * 2 + 1;
      const b = baseOffset + (r + 1) * 2;
      const c = baseOffset + (r + 1) * 2 + 1;

      if (!flipWinding) {
        indices.push(a, b, d);
        indices.push(b, c, d);
      } else {
        indices.push(a, d, b);
        indices.push(d, c, b);
      }
    }
  }

  addInnerRetainingWall(0, false);
  addInnerRetainingWall(angCount - 1, true);

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();

  const material = new THREE.MeshStandardMaterial({
    map: rockBaseTexture,
    bumpMap: rockBaseTexture,
    bumpScale: 0.005,
    roughness: 0.88,
    metalness: 0.02,
    vertexColors: true,
    side: THREE.FrontSide,
  });

  if (waterUniforms) {
    applyUnderwaterCaustics(material, waterUniforms, { isInstanced: false, intensity: 0.46 });
  }

  const mesh = new THREE.Mesh(geometry, material);
  mesh.receiveShadow = true;
  mesh.userData = {
    kind: 'pond_bed',
    physics: {
      type: 'kinematicPositionBased',
      shape: 'trimesh',
      friction: 0.78,
      restitution: 0.05,
    },
  };
  return mesh;
}

/**
 * Costruisce la sottile striscia organica di sabbia bagnata a 6 anelli lungo
 * il contorno esatto del laghetto: scende sotto l'acqua fino alla sponda del
 * fondale, copre saldamente il bordo del ritaglio della sabbia asciutta e
 * sfuma dolcemente verso la sabbia secca con un labbro ribassato anti-fessura.
 */
function buildWetSandStripMesh(contour, polarAngles, angleStart, angleEnd, seedPhase) {
  const angCount = contour.length;
  const ringCount = 6;
  const positions = [];
  const uvs = [];
  const colors = [];
  const indices = [];

  const ringColors = [
    new THREE.Color(0x473a2a), // k=0: bordo sommerso sul fondale
    new THREE.Color(0x5b4a35), // k=1: battigia satura a pelo d'acqua
    new THREE.Color(0x6c583e), // k=2: margine umido rialzato sopra il ritaglio sabbia
    new THREE.Color(0x7d6749), // k=3: fascia centrale bagnata (ciottoli + erba)
    new THREE.Color(0xb8a380), // k=4: sfumatura umida verso sabbia asciutta
    new THREE.Color(0xd2c19c), // k=5: labbro esterno incassato sotto la sabbia asciutta
  ];

  const ringGrid = [];
  const angleSpan = Math.max(1e-5, angleEnd - angleStart);

  for (let k = 0; k < ringCount; k++) {
    const row = [];
    for (let j = 0; j < angCount; j++) {
      const angFrac = (polarAngles[j] - angleStart) / angleSpan;
      const pt = contour[j];
      const baseR = Math.hypot(pt.x, pt.z) || 1;
      const dirX = pt.x / baseR;
      const dirZ = pt.z / baseR;
      const stripW = evaluateWetStripWidth(angFrac, seedPhase);

      let offsetS;
      if (k === 0) offsetS = -0.024;
      else if (k === 1) offsetS = -0.002;
      else if (k === 2) offsetS = 0.007;
      else if (k === 3) offsetS = stripW * 0.52;
      else if (k === 4) offsetS = stripW * 0.88;
      else offsetS = stripW * 1.08;

      const x = pt.x + dirX * offsetS;
      const z = pt.z + dirZ * offsetS;
      const y = evaluateWetBankHeight(offsetS, stripW, angFrac, seedPhase);

      positions.push(x, y, z);
      uvs.push(x * 2.2, z * 2.2);

      const baseCol = ringColors[k];
      const dampMottle = 0.92 + 0.16 * (0.5 + 0.5 * Math.sin(angFrac * 23 + k * 1.7 + seedPhase));
      colors.push(
        Math.min(1, baseCol.r * dampMottle),
        Math.min(1, baseCol.g * dampMottle),
        Math.min(1, baseCol.b * dampMottle)
      );

      row.push({ x, y, z, col: baseCol });
    }
    ringGrid.push(row);
  }

  for (let k = 0; k < ringCount - 1; k++) {
    for (let j = 0; j < angCount - 1; j++) {
      const v00 = k * angCount + j;
      const v10 = (k + 1) * angCount + j;
      const v01 = k * angCount + (j + 1);
      const v11 = (k + 1) * angCount + (j + 1);

      indices.push(v00, v01, v10);
      indices.push(v01, v11, v10);
    }
  }

  // Chiusure laterali sui due bordi esterni della vasca (j=0 e j=angCount-1)
  function addOuterEndCap(jIdx, flipWinding) {
    const startVert = positions.length / 3;
    const capRings = [1, 2, 3];
    // Piccolo scostamento (0.3 mm) verso l'esterno per evitare z-fighting col bordo della sabbia asciutta
    const edgePt = contour[jIdx];
    const isXWall = Math.abs(edgePt.z) < 1e-4;
    const epsX = isXWall ? 0 : Math.sign(edgePt.x || 1) * 0.0003;
    const epsZ = isXWall ? Math.sign(edgePt.z || 1) * 0.0003 : 0;
    // Direzione esterna ortogonale al muro dell'angolo
    const outBiasX = isXWall ? 0 : -Math.sign(contour[angCount - 1 - jIdx].x) * 0.0003;
    const outBiasZ = isXWall ? -Math.sign(contour[angCount - 1 - jIdx].z) * 0.0003 : 0;
    const ox = outBiasX || epsX;
    const oz = outBiasZ || epsZ;

    for (let idx = 0; idx < capRings.length; idx++) {
      const p = ringGrid[capRings[idx]][jIdx];
      positions.push(p.x + ox, TRAY_TOP_Y, p.z + oz);
      uvs.push(idx * 0.2, 0);
      colors.push(p.col.r * 0.85, p.col.g * 0.85, p.col.b * 0.85);

      positions.push(p.x + ox, p.y, p.z + oz);
      uvs.push(idx * 0.2, 0.2);
      colors.push(p.col.r, p.col.g, p.col.b);
    }

    for (let s = 0; s < capRings.length - 1; s++) {
      const a = startVert + s * 2;
      const d = startVert + s * 2 + 1;
      const b = startVert + (s + 1) * 2;
      const c = startVert + (s + 1) * 2 + 1;

      if (!flipWinding) {
        indices.push(a, d, b);
        indices.push(d, c, b);
      } else {
        indices.push(a, b, d);
        indices.push(b, c, d);
      }
    }
  }

  addOuterEndCap(0, false);
  addOuterEndCap(angCount - 1, true);

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();

  const material = new THREE.MeshStandardMaterial({
    map: sandBaseTexture,
    bumpMap: sandBaseTexture,
    bumpScale: 0.005,
    roughness: 0.38,
    metalness: 0.03,
    vertexColors: true,
    side: THREE.FrontSide,
  });

  const mesh = new THREE.Mesh(geometry, material);
  mesh.receiveShadow = true;
  mesh.userData = {
    kind: 'pond_wet_sand',
    physics: {
      type: 'kinematicPositionBased',
      shape: 'trimesh',
      friction: 0.85,
      restitution: 0.05,
      // Esclude il rastrello (gruppo 0x0004) per evitare attrito/impuntamenti vicino alla riva
      collisionGroups: 0x0001FFFB,
    },
  };
  return mesh;
}

/**
 * Costruisce la superficie d'acqua ad alta resa con shader GLSL a singolo passaggio:
 * - Griglia polare leggera (14 anelli infittiti verso la riva) con attributo
 *   `aWaterDepth` pre-calcolato dalla profondità reale del bacino (zero depth-pass).
 * - `aShoreFactor` separa la riva organica (menisco/schiuma sottile) dal centro e
 *   dai due sottili tagli traslucidi laterali sopra la cornice in legno.
 */
function buildWaterPanelMesh(contour, polarAngles, angleStart, angleEnd, seedPhase, waterUniforms) {
  const angCount = contour.length;
  const radialRings = 14;
  const angleSpan = Math.max(1e-5, angleEnd - angleStart);

  const positions = [];
  const uvs = [];
  const depths = [];
  const shoreFactors = [];
  const isSkirts = [];
  const indices = [];

  for (let r = 0; r <= radialRings; r++) {
    // Spaziatura radiale non lineare: più fitta vicino alla battigia per transizioni di profondità e schiuma morbide
    const rawU = r === 0 ? 0 : Math.pow(r / radialRings, 0.72);
    const isOuterEdge = r === radialRings;
    const shoreFactor = THREE.MathUtils.smoothstep(rawU, 0.65, 0.96);

    for (let j = 0; j < angCount; j++) {
      const pt = contour[j];
      const ptR = Math.hypot(pt.x, pt.z) || 1;
      let x = pt.x * rawU;
      let z = pt.z * rawU;

      let depth;
      if (isOuterEdge) {
        // Estensione radiale minima (+0.004 m) che si innesta sfumata a profondità 0 dentro la sabbia bagnata
        x = pt.x + (pt.x / ptR) * 0.004;
        z = pt.z + (pt.z / ptR) * 0.004;
        depth = 0.0;
      } else {
        const bedY = evaluateBedHeight(rawU, x, z, seedPhase);
        // Lungo gli ultimi ~2.4 cm verso riva teniamo conto della risalita della fascia di sabbia bagnata
        const sFromShore = (rawU - 1.0) * ptR;
        let effectiveFloorY = bedY;
        if (sFromShore > -0.024) {
          const angFrac = (polarAngles[j] - angleStart) / angleSpan;
          const stripW = evaluateWetStripWidth(angFrac, seedPhase);
          const wetY = evaluateWetBankHeight(sFromShore, stripW, angFrac, seedPhase);
          if (wetY > effectiveFloorY) effectiveFloorY = wetY;
        }
        depth = Math.max(0.0, WATER_Y - effectiveFloorY);
      }

      positions.push(x, WATER_Y, z);
      uvs.push(x * 2, z * 2);
      depths.push(depth);
      shoreFactors.push(shoreFactor);
      isSkirts.push(0.0);
    }
  }

  // Griglia polare con normale superiore garantita verso +Y
  for (let r = 0; r < radialRings; r++) {
    for (let j = 0; j < angCount - 1; j++) {
      const v00 = r * angCount + j;
      const v10 = (r + 1) * angCount + j;
      const v01 = r * angCount + (j + 1);
      const v11 = (r + 1) * angCount + (j + 1);

      indices.push(v00, v01, v10);
      indices.push(v01, v11, v10);
    }
  }

  // Sottili bordi traslucidi dell'acqua lungo le due pareti dell'angolo (tra cornice legno e pelo d'acqua)
  function addOuterWaterSkirt(contourIdx, flipWinding) {
    const pt = contour[contourIdx];
    const steps = 16;
    const base = positions.length / 3;

    for (let r = 0; r <= steps; r++) {
      const u = r / steps;
      const x = pt.x * u;
      const z = pt.z * u;
      const bedY = evaluateBedHeight(u, x, z, seedPhase);
      const yBottom = Math.min(WATER_Y, Math.max(TRAY_TOP_Y, bedY));
      const colDepth = Math.max(0.01, WATER_Y - bedY);

      positions.push(x, yBottom, z);
      uvs.push(u, 0);
      depths.push(colDepth);
      shoreFactors.push(0.0);
      isSkirts.push(1.0);

      positions.push(x, WATER_Y, z);
      uvs.push(u, 0.2);
      depths.push(colDepth * 0.75);
      shoreFactors.push(0.0);
      isSkirts.push(1.0);
    }

    for (let r = 0; r < steps; r++) {
      const a = base + r * 2;
      const d = base + r * 2 + 1;
      const b = base + (r + 1) * 2;
      const c = base + (r + 1) * 2 + 1;

      if (!flipWinding) {
        indices.push(a, d, b);
        indices.push(d, c, b);
      } else {
        indices.push(a, b, d);
        indices.push(b, c, d);
      }
    }
  }

  addOuterWaterSkirt(0, false);
  addOuterWaterSkirt(angCount - 1, true);

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setAttribute('aWaterDepth', new THREE.Float32BufferAttribute(depths, 1));
  geometry.setAttribute('aShoreFactor', new THREE.Float32BufferAttribute(shoreFactors, 1));
  geometry.setAttribute('aIsSkirt', new THREE.Float32BufferAttribute(isSkirts, 1));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();

  const material = createZenWaterMaterial(waterUniforms);

  const mesh = new THREE.Mesh(geometry, material);
  mesh.renderOrder = 2;
  mesh.userData.kind = 'pond_water';
  // Sincronizza material.opacity con uOpacity così fade-out/fade-in del gong funzionano nativamente
  mesh.onBeforeRender = () => {
    material.uniforms.uOpacity.value = material.opacity;
  };
  return mesh;
}

/**
 * Distribuisce sassi e ciottoli levigati sommersi sul fondale 3D profondo
 * del laghetto, con caustiche animate condivise col fondale.
 */
function buildSubmergedPebblesMesh(contour, seedPhase, prng, waterUniforms) {
  const count = 52;
  const pebbleGeo = createSmoothPebbleGeometry(0.015);
  const pebbleMat = new THREE.MeshStandardMaterial({
    map: rockBaseTexture,
    bumpMap: rockBaseTexture,
    bumpScale: 0.0035,
    roughness: 0.55,
    metalness: 0.02,
  });

  if (waterUniforms) {
    applyUnderwaterCaustics(pebbleMat, waterUniforms, { isInstanced: true, intensity: 0.40 });
  }

  const instanced = new THREE.InstancedMesh(pebbleGeo, pebbleMat, count);
  instanced.receiveShadow = true;

  const palette = [0x4c5450, 0x5d5a51, 0x3e4746, 0x6f685a, 0x4b5244, 0x364244];
  const dummy = new THREE.Object3D();
  const color = new THREE.Color();
  const lastIdx = contour.length - 1;

  for (let i = 0; i < count; i++) {
    const angFrac = 0.06 + prng() * 0.88;
    const fIdx = angFrac * lastIdx;
    const i0 = Math.min(lastIdx - 1, Math.floor(fIdx));
    const t = fIdx - i0;
    const bx = THREE.MathUtils.lerp(contour[i0].x, contour[i0 + 1].x, t);
    const bz = THREE.MathUtils.lerp(contour[i0].z, contour[i0 + 1].z, t);

    const u = 0.12 + Math.sqrt(prng()) * 0.80;
    const x = bx * u;
    const z = bz * u;
    const bedY = evaluateBedHeight(u, x, z, seedPhase);

    // Qualche masso piatto più grande sul fondo per dare scala alla profondità di 18 cm
    const isBoulder = i < 7;
    const scale = isBoulder ? 1.65 + prng() * 1.15 : 0.45 + Math.pow(prng(), 1.35) * 1.25;
    const flatY = isBoulder ? 0.48 + prng() * 0.25 : 0.36 + prng() * 0.28;

    dummy.position.set(x, bedY + 0.0022 * scale, z);
    dummy.rotation.set((prng() - 0.5) * 0.45, prng() * Math.PI * 2, (prng() - 0.5) * 0.45);
    dummy.scale.set(scale * (0.85 + prng() * 0.38), scale * flatY, scale * (0.85 + prng() * 0.38));
    dummy.updateMatrix();
    instanced.setMatrixAt(i, dummy.matrix);

    color.setHex(palette[Math.floor(prng() * palette.length)]);
    color.multiplyScalar(0.78 + prng() * 0.30);
    instanced.setColorAt(i, color);
  }

  instanced.instanceMatrix.needsUpdate = true;
  if (instanced.instanceColor) instanced.instanceColor.needsUpdate = true;
  return instanced;
}

/**
 * Costruisce il gruppo completo del laghetto a partire dal contorno e dal seed.
 */
function assemblePondGroup({ contour, angleStart, angleEnd, color, seed }) {
  const smoothContour = ensureSmoothContour(contour, 32);
  const polarAngles = computeContourPolarAngles(smoothContour, angleStart, angleEnd);
  const prng = createPRNG(seed);
  const seedPhase = prng() * Math.PI * 2;
  const waterUniforms = createSharedWaterUniforms();

  const group = new THREE.Group();
  group.add(buildPondBedMesh(smoothContour, seedPhase, waterUniforms));
  group.add(buildSubmergedPebblesMesh(smoothContour, seedPhase, prng, waterUniforms));
  group.add(buildWetSandStripMesh(smoothContour, polarAngles, angleStart, angleEnd, seedPhase));
  group.add(buildWaterPanelMesh(smoothContour, polarAngles, angleStart, angleEnd, seedPhase, waterUniforms));

  group.userData = {
    kind: 'pond',
    color,
    seed,
    seedPhase,
    contour: smoothContour,
    polarAngles,
    angleStart,
    angleEnd,
    waterY: WATER_Y,
    waterUniforms,
  };

  return group;
}

/**
 * Crea il laghetto procedurale completo ancorato a un angolo della vasca.
 */
export function createPond({
  cornerX = 1,
  cornerZ = 1,
  radiusX = 0.3,
  radiusZ = 0.25,
  irregularity = 0.26,
  segments = 32,
  color = POND_WATER_COLOR,
  seed = Math.floor(Math.random() * 0xffffffff),
} = {}) {
  const prng = createPRNG(seed);
  const [angleStart, angleEnd] = interiorAngleRange(cornerX, cornerZ);
  const contour = generateContour(angleStart, angleEnd, radiusX, radiusZ, irregularity, segments, prng);

  return assemblePondGroup({ contour, angleStart, angleEnd, color, seed });
}

/**
 * Calcola il raggio ESATTO del bordo del laghetto all'angolo polare dato
 * tramite intersezione raggio-segmento sui lati reali del contorno:
 * elimina qualsiasi distorsione ellittica tra angolo parametrico e polare.
 */
function boundaryRadiusAtAngle(pond, angle) {
  const { contour, angleStart, angleEnd } = pond.userData;
  let polarAngles = pond.userData.polarAngles;
  if (!polarAngles || polarAngles.length !== contour.length) {
    polarAngles = computeContourPolarAngles(contour, angleStart, angleEnd);
    pond.userData.polarAngles = polarAngles;
  }

  const twoPi = Math.PI * 2;
  let normalizedAngle = ((angle % twoPi) + twoPi) % twoPi;

  // Gestisce il wrap-around 0 ≡ 2π (critico per il quadrante (-1, +1) con [1.5π, 2π])
  const eps = 1e-5;
  if (angleEnd >= twoPi - eps && normalizedAngle < eps) {
    normalizedAngle = twoPi;
  }

  if (normalizedAngle < angleStart - eps || normalizedAngle > angleEnd + eps) return 0;

  const clamped = THREE.MathUtils.clamp(normalizedAngle, angleStart, angleEnd);

  // Ricerca binaria del segmento [i0, i0+1] contenente l'angolo polare esatto
  let lo = 0;
  let hi = polarAngles.length - 2;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (polarAngles[mid] <= clamped) lo = mid;
    else hi = mid - 1;
  }

  const a = contour[lo];
  const b = contour[lo + 1];
  const dx = Math.cos(clamped);
  const dz = Math.sin(clamped);

  // Intersezione esatta raggio (r*dx, r*dz) con il segmento A -> B
  const ex = b.x - a.x;
  const ez = b.z - a.z;
  const denom = dx * ez - dz * ex;

  if (Math.abs(denom) > 1e-9) {
    const r = (a.x * b.z - a.z * b.x) / denom;
    if (Number.isFinite(r) && r > 0) return r;
  }

  // Fallback lineare in caso di segmento radiale degenere
  const span = Math.max(1e-7, polarAngles[lo + 1] - polarAngles[lo]);
  const t = THREE.MathUtils.clamp((clamped - polarAngles[lo]) / span, 0, 1);
  return THREE.MathUtils.lerp(Math.hypot(a.x, a.z), Math.hypot(b.x, b.z), t);
}

/**
 * Verifica se il punto `(x, z)` (spazio locale del giardino) cade dentro il laghetto.
 */
export function isInsidePond(pond, x, z, margin = 0) {
  const localX = x - pond.position.x;
  const localZ = z - pond.position.z;
  const radius = Math.hypot(localX, localZ);
  if (radius < 1e-6) return true;
  const boundary = boundaryRadiusAtAngle(pond, Math.atan2(localZ, localX));
  return radius < boundary + margin;
}

/**
 * Restituisce il raggio esatto del bordo del laghetto all'angolo polare dato
 * (in coordinate locali del laghetto). Restituisce 0 fuori dal settore interno.
 */
export function getPondBoundaryRadius(pond, angle) {
  return boundaryRadiusAtAngle(pond, angle);
}

/**
 * Calcola la quota Y del fondale del laghetto nel punto `(localX, localZ)`
 * espresso in coordinate locali del gruppo `pond`.
 */
export function getPondBedY(pond, localX, localZ) {
  const seedPhase = pond.userData.seedPhase ?? 0;
  const r = Math.hypot(localX, localZ);
  if (r < 1e-5) {
    return evaluateBedHeight(0, 0, 0, seedPhase);
  }
  const boundR = boundaryRadiusAtAngle(pond, Math.atan2(localZ, localX));
  if (boundR <= 1e-5) {
    return BED_SHORE_Y;
  }
  const u = THREE.MathUtils.clamp(r / boundR, 0, 1);
  return evaluateBedHeight(u, localX, localZ, seedPhase);
}

/**
 * Restituisce i metadati geometrici del volume navigabile del laghetto
 * (in coordinate locali di `pond`), utili per spawn e navigazione delle carpe Koi.
 */
export function getPondSwimMetrics(pond) {
  const { angleStart, angleEnd, contour } = pond.userData;
  const midAngle = (angleStart + angleEnd) * 0.5;
  const inwardSignX = Math.cos(midAngle) >= 0 ? 1 : -1;
  const inwardSignZ = Math.sin(midAngle) >= 0 ? 1 : -1;

  // Raggio medio del contorno per stimare centro navigabile e ampiezza del bacino
  let sumR = 0;
  if (contour?.length) {
    for (let i = 0; i < contour.length; i++) {
      sumR += Math.hypot(contour[i].x, contour[i].z);
    }
    sumR /= contour.length;
  } else {
    sumR = 0.45;
  }

  const midBoundR = boundaryRadiusAtAngle(pond, midAngle) || sumR;
  const centerR = midBoundR * 0.46;

  return {
    waterY: pond.userData.waterY ?? WATER_Y,
    bedShoreY: BED_SHORE_Y,
    bedMaxDepth: BED_MAX_DEPTH,
    angleStart,
    angleEnd,
    inwardSignX,
    inwardSignZ,
    avgRadius: sumR,
    centerLocalX: Math.cos(midAngle) * centerR,
    centerLocalZ: Math.sin(midAngle) * centerR,
  };
}

/**
 * Cattura forma, contorno, seed, colore e posizione del laghetto in un oggetto
 * compatto e JSON-serializzabile pronto per `SaveSystem`.
 */
export function serializePond(pond) {
  return {
    contour: pond.userData.contour.map((point) => [point.x, point.z]),
    angleStart: pond.userData.angleStart,
    angleEnd: pond.userData.angleEnd,
    position: pond.position.toArray(),
    color: pond.userData.color,
    seed: pond.userData.seed ?? 1337,
  };
}

/**
 * Ricostruisce il laghetto completo dallo stato salvato, mantenendo la piena
 * compatibilità con i salvataggi precedenti.
 */
export function deserializePond(data) {
  const contour = data.contour.map(([x, z]) => ({ x, z }));
  const seed = typeof data.seed === 'number' ? data.seed : 1337;
  const color = data.color === 0x3f6d7a || !data.color ? POND_WATER_COLOR : data.color;

  const group = assemblePondGroup({
    contour,
    angleStart: data.angleStart,
    angleEnd: data.angleEnd,
    color,
    seed,
  });

  group.position.fromArray(data.position);
  return group;
}

// ============================================================================
// DETTAGLI DI RIVA: CIOTTOLI LEVIGATI + ERBA DA STAGNO SULLA SABBIA BAGNATA
// ============================================================================

/**
 * Crea la geometria 3D di un singolo filo d'erba da stagno (carice / giunco):
 * sezione a V nervata per catturare la luce, curvatura parabolica elegante
 * verso l'esterno, punta affusolata e gradiente cromatico radice->punta.
 */
function createPondGrassBladeGeometry() {
  const verticalSegments = 5;
  const baseHalfWidth = 0.0017;
  const keelDepth = 0.012;

  const positions = [];
  const colors = [];
  const indices = [];

  const rootCol = new THREE.Color(0x284018);
  const midCol = new THREE.Color(0x4c792a);
  const tipCol = new THREE.Color(0x82ab42);
  const tmpCol = new THREE.Color();

  for (let i = 0; i < verticalSegments; i++) {
    const t = i / verticalSegments;
    const widthFactor = Math.pow(1 - t, 0.72);
    const hw = baseHalfWidth * widthFactor;
    const y = t;
    const archZ = 0.30 * Math.pow(t, 2.05);

    if (t < 0.55) {
      tmpCol.copy(rootCol).lerp(midCol, t / 0.55);
    } else {
      tmpCol.copy(midCol).lerp(tipCol, (t - 0.55) / 0.45);
    }

    positions.push(-hw, y, archZ);
    colors.push(tmpCol.r * 0.94, tmpCol.g * 0.94, tmpCol.b * 0.94);

    positions.push(0, y, archZ - keelDepth * widthFactor);
    colors.push(tmpCol.r * 1.05, tmpCol.g * 1.05, tmpCol.b * 1.05);

    positions.push(hw, y, archZ);
    colors.push(tmpCol.r * 0.94, tmpCol.g * 0.94, tmpCol.b * 0.94);
  }

  const tipIndex = positions.length / 3;
  positions.push(0, 1.0, 0.30);
  colors.push(tipCol.r, tipCol.g, tipCol.b);

  for (let i = 0; i < verticalSegments - 1; i++) {
    const row0 = i * 3;
    const row1 = (i + 1) * 3;

    indices.push(row0, row0 + 1, row1);
    indices.push(row0 + 1, row1 + 1, row1);

    indices.push(row0 + 1, row0 + 2, row1 + 1);
    indices.push(row0 + 2, row1 + 2, row1 + 1);
  }

  const lastRow = (verticalSegments - 1) * 3;
  indices.push(lastRow, lastRow + 1, tipIndex);
  indices.push(lastRow + 1, lastRow + 2, tipIndex);

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

/**
 * Parametrizza il contorno per lunghezza d'arco restituendo posizione esatta
 * sul contorno, direzione radiale esterna e frazione angolare reale coerente
 * con `buildWetSandStripMesh`.
 */
function buildContourArcSampler(contour, polarAngles, angleStart, angleEnd) {
  let totalLength = 0;
  const cumulative = [0];
  for (let i = 0; i < contour.length - 1; i++) {
    totalLength += Math.hypot(contour[i + 1].x - contour[i].x, contour[i + 1].z - contour[i].z);
    cumulative.push(totalLength);
  }
  const angleSpan = Math.max(1e-5, angleEnd - angleStart);

  function sampleAtArcFraction(frac) {
    const clamped = THREE.MathUtils.clamp(frac, 0, 1);
    const targetDist = clamped * totalLength;

    let seg = 0;
    while (seg < cumulative.length - 2 && cumulative[seg + 1] < targetDist) {
      seg++;
    }
    const segLen = cumulative[seg + 1] - cumulative[seg];
    const localT = segLen > 1e-6 ? (targetDist - cumulative[seg]) / segLen : 0;

    const ptA = contour[seg];
    const ptB = contour[seg + 1];
    const x = THREE.MathUtils.lerp(ptA.x, ptB.x, localT);
    const z = THREE.MathUtils.lerp(ptA.z, ptB.z, localT);

    const r = Math.hypot(x, z) || 1;
    const outX = x / r;
    const outZ = z / r;

    const interpAngle = THREE.MathUtils.lerp(polarAngles[seg], polarAngles[seg + 1], localT);
    const angFrac = THREE.MathUtils.clamp((interpAngle - angleStart) / angleSpan, 0, 1);

    return { x, z, outX, outZ, angFrac };
  }

  return { totalLength, sampleAtArcFraction };
}

/**
 * Genera i dettagli organici sulla striscia di sabbia bagnata lungo la riva:
 * - Ciottoli levigati di fiume raggruppati in modo naturale sulla fascia bagnata.
 * - Ciuffi di erba da stagno che crescono negli interstizi tra i sassolini.
 *
 * @param {THREE.Object3D} pond Il laghetto generato da `createPond` o `deserializePond`.
 * @param {number} sandTopY La quota Y della superficie della sabbia asciutta.
 * @returns {THREE.Group|null}
 */
export function generatePondPebbles(pond, sandTopY) {
  const contour = pond.userData?.contour;
  if (!contour || contour.length < 2) return null;

  const { angleStart, angleEnd } = pond.userData;
  const polarAngles =
    pond.userData.polarAngles?.length === contour.length
      ? pond.userData.polarAngles
      : computeContourPolarAngles(contour, angleStart, angleEnd);

  const seed = (pond.userData.seed ?? 1337) ^ 0x51a7c3;
  const seedPhase = pond.userData.seedPhase ?? 0;
  const prng = createPRNG(seed);

  const { totalLength, sampleAtArcFraction } = buildContourArcSampler(
    contour,
    polarAngles,
    angleStart,
    angleEnd
  );

  const shoreGroup = new THREE.Group();
  shoreGroup.userData.kind = 'pond_shore_details';

  // --- 1. CIOTTOLI DI RIVA LEVIGATI ---
  const pebblePlacements = [];
  const majorStones = [];

  const mainCount = Math.max(24, Math.floor(totalLength / 0.022));
  for (let i = 0; i < mainCount; i++) {
    const baseFrac = (i + 0.5) / mainCount;
    const jitter = (prng() - 0.5) * (0.95 / mainCount);
    const arcFrac = THREE.MathUtils.clamp(baseFrac + jitter, 0.025, 0.975);

    if (Math.sin(arcFrac * Math.PI * 5 + seedPhase * 1.4) > 0.78 && prng() < 0.55) {
      continue;
    }

    const pt = sampleAtArcFraction(arcFrac);
    const stripW = evaluateWetStripWidth(pt.angFrac, seedPhase);

    const isAnchor = prng() < 0.24;
    const offsetS = isAnchor
      ? THREE.MathUtils.lerp(-0.004, stripW * 0.42, prng())
      : THREE.MathUtils.lerp(0.001, stripW * 0.72, prng());

    const lx = pt.x + pt.outX * offsetS;
    const lz = pt.z + pt.outZ * offsetS;
    const bankY = evaluateWetBankHeight(offsetS, stripW, pt.angFrac, seedPhase);

    const scale = isAnchor ? 1.15 + prng() * 0.72 : 0.52 + prng() * 0.68;
    const flatY = isAnchor ? 0.52 + prng() * 0.32 : 0.44 + prng() * 0.36;
    const approxR = 0.014 * scale;

    pebblePlacements.push({
      x: pond.position.x + lx,
      y: sandTopY + bankY + approxR * flatY * 0.28,
      z: pond.position.z + lz,
      rx: (prng() - 0.5) * 0.45,
      ry: prng() * Math.PI * 2,
      rz: (prng() - 0.5) * 0.45,
      sx: scale * (0.85 + prng() * 0.34),
      sy: scale * flatY,
      sz: scale * (0.85 + prng() * 0.34),
      isWet: offsetS < stripW * 0.32,
    });

    if (scale > 0.85) {
      majorStones.push({ x: lx, z: lz, r: approxR * 1.1 });
    }

    // Ghiaietta fine attorno ai ciottoli principali
    const gravelCount = isAnchor ? 2 + Math.floor(prng() * 2) : prng() < 0.55 ? 1 : 0;
    for (let g = 0; g < gravelCount; g++) {
      const gFrac = THREE.MathUtils.clamp(arcFrac + (prng() - 0.5) * 0.045, 0.02, 0.98);
      const gpt = sampleAtArcFraction(gFrac);
      const gStripW = evaluateWetStripWidth(gpt.angFrac, seedPhase);
      const gOffsetS = THREE.MathUtils.clamp(offsetS + (prng() - 0.4) * 0.018, -0.002, gStripW * 0.82);
      const glx = gpt.x + gpt.outX * gOffsetS;
      const glz = gpt.z + gpt.outZ * gOffsetS;
      const gBankY = evaluateWetBankHeight(gOffsetS, gStripW, gpt.angFrac, seedPhase);
      const gScale = 0.24 + prng() * 0.32;

      pebblePlacements.push({
        x: pond.position.x + glx,
        y: sandTopY + gBankY + 0.0016 * gScale,
        z: pond.position.z + glz,
        rx: (prng() - 0.5) * 0.6,
        ry: prng() * Math.PI * 2,
        rz: (prng() - 0.5) * 0.6,
        sx: gScale * (0.85 + prng() * 0.35),
        sy: gScale * (0.45 + prng() * 0.35),
        sz: gScale * (0.85 + prng() * 0.35),
        isWet: gOffsetS < gStripW * 0.35,
      });
    }
  }

  const pebbleGeo = createSmoothPebbleGeometry(0.014);
  const pebbleMat = new THREE.MeshStandardMaterial({
    map: rockBaseTexture,
    bumpMap: rockBaseTexture,
    bumpScale: 0.0035,
    roughness: 0.46,
    metalness: 0.03,
  });

  const instancedPebbles = new THREE.InstancedMesh(pebbleGeo, pebbleMat, pebblePlacements.length);
  instancedPebbles.receiveShadow = true;
  instancedPebbles.castShadow = true;

  const stonePalette = [0x505355, 0x6c6961, 0x5c6454, 0x7f7567, 0x454649, 0x645b50];
  const dummy = new THREE.Object3D();
  const col = new THREE.Color();

  for (let i = 0; i < pebblePlacements.length; i++) {
    const p = pebblePlacements[i];
    dummy.position.set(p.x, p.y, p.z);
    dummy.rotation.set(p.rx, p.ry, p.rz);
    dummy.scale.set(p.sx, p.sy, p.sz);
    dummy.updateMatrix();
    instancedPebbles.setMatrixAt(i, dummy.matrix);

    col.setHex(stonePalette[Math.floor(prng() * stonePalette.length)]);
    const wetness = p.isWet ? 0.72 + prng() * 0.16 : 0.88 + prng() * 0.22;
    col.multiplyScalar(wetness);
    instancedPebbles.setColorAt(i, col);
  }
  instancedPebbles.instanceMatrix.needsUpdate = true;
  if (instancedPebbles.instanceColor) instancedPebbles.instanceColor.needsUpdate = true;
  shoreGroup.add(instancedPebbles);

  // --- 2. ERBA DA STAGNO SULLA SABBIA BAGNATA (TRA I SASSOLINI) ---
  const bladeTransforms = [];
  const tuftTargetCount = Math.max(20, Math.floor(totalLength / 0.027));

  for (let t = 0; t < tuftTargetCount; t++) {
    let chosen = null;
    for (let attempt = 0; attempt < 8; attempt++) {
      const baseFrac = (t + 0.5) / tuftTargetCount;
      const arcFrac = THREE.MathUtils.clamp(baseFrac + (prng() - 0.5) * (1.25 / tuftTargetCount), 0.04, 0.96);

      if (attempt === 0 && Math.cos(arcFrac * Math.PI * 4.2 + seedPhase) > 0.76 && prng() < 0.65) {
        chosen = null;
        break;
      }

      const pt = sampleAtArcFraction(arcFrac);
      const stripW = evaluateWetStripWidth(pt.angFrac, seedPhase);
      const offsetS = THREE.MathUtils.lerp(stripW * 0.12, stripW * 0.72, prng());
      const lx = pt.x + pt.outX * offsetS;
      const lz = pt.z + pt.outZ * offsetS;

      let blocked = false;
      for (let s = 0; s < majorStones.length; s++) {
        const st = majorStones[s];
        if (Math.hypot(lx - st.x, lz - st.z) < st.r * 0.78) {
          blocked = true;
          break;
        }
      }
      if (!blocked) {
        const bankY = evaluateWetBankHeight(offsetS, stripW, pt.angFrac, seedPhase);
        chosen = { lx, lz, bankY };
        break;
      }
    }

    if (!chosen) continue;

    const isLushTuft = prng() < 0.35;
    const bladesInTuft = isLushTuft ? 12 + Math.floor(prng() * 5) : 7 + Math.floor(prng() * 5);
    const tuftScale = isLushTuft ? 1.15 + prng() * 0.35 : 0.72 + prng() * 0.38;

    for (let b = 0; b < bladesInTuft; b++) {
      const isInner = b < bladesInTuft * 0.38;
      const azimuth = (b / bladesInTuft) * Math.PI * 2 + (prng() - 0.5) * 0.65;
      const rootSpread = (isInner ? 0.002 : 0.0055) * Math.sqrt(prng());

      const bx = pond.position.x + chosen.lx + Math.cos(azimuth) * rootSpread;
      const bz = pond.position.z + chosen.lz + Math.sin(azimuth) * rootSpread;
      const by = sandTopY + chosen.bankY - 0.0025;

      const height = (isInner ? 0.044 + prng() * 0.032 : 0.024 + prng() * 0.024) * tuftScale;
      const widthScale = (isInner ? 0.85 : 1.05) * (0.75 + prng() * 0.5);
      const tilt = isInner ? 0.08 + prng() * 0.22 : 0.28 + prng() * 0.44;

      bladeTransforms.push({
        x: bx,
        y: by,
        z: bz,
        yaw: azimuth,
        tilt,
        height,
        widthScale,
        archScale: 0.75 + prng() * 0.55,
        toneRoll: prng(),
      });
    }
  }

  if (bladeTransforms.length > 0) {
    const bladeGeo = createPondGrassBladeGeometry();
    const bladeMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.62,
      metalness: 0.0,
      side: THREE.DoubleSide,
    });

    const instancedGrass = new THREE.InstancedMesh(bladeGeo, bladeMat, bladeTransforms.length);
    instancedGrass.castShadow = true;
    instancedGrass.receiveShadow = true;

    for (let i = 0; i < bladeTransforms.length; i++) {
      const bl = bladeTransforms[i];
      dummy.position.set(bl.x, bl.y, bl.z);
      dummy.rotation.order = 'YXZ';
      dummy.rotation.set(bl.tilt, bl.yaw, 0);
      dummy.scale.set(bl.widthScale, bl.height, bl.archScale * bl.height);
      dummy.updateMatrix();
      instancedGrass.setMatrixAt(i, dummy.matrix);

      if (bl.toneRoll < 0.12) {
        col.setRGB(1.06, 0.96, 0.68);
      } else {
        const lum = 0.84 + bl.toneRoll * 0.28;
        col.setRGB(lum * 0.96, lum * 1.04, lum * 0.92);
      }
      instancedGrass.setColorAt(i, col);
    }

    instancedGrass.instanceMatrix.needsUpdate = true;
    if (instancedGrass.instanceColor) instancedGrass.instanceColor.needsUpdate = true;
    shoreGroup.add(instancedGrass);
  }

  return shoreGroup;
}

export { SURFACE_LIFT as POND_SURFACE_LIFT };
