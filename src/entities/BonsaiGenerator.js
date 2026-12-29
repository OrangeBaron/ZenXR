/**
 * Genera proceduralmente un bonsai scultoreo con tronco spesso, nodoso e
 * intrecciato (multi-fusto avvolto e fuso attorno a una spina dorsale a S),
 * nebari marcato con radici superficiali che stringono il terriccio,
 * rilievo/scanalature organiche della corteccia e chioma a nuvole stratificate.
 * Espone inoltre la serializzazione/deserializzazione per la persistenza dello
 * stato e gestisce il ciclo di vita dei materiali per-istanza (mantenendo le
 * texture matcap/diffuse come singleton condivisi, compatibili con DisposeUtils).
 */
import * as THREE from 'three';
import { createMatcapTexture } from '../utils/MatcapTextureFactory.js';
import { geometryFromPositions } from '../utils/GeometrySerializer.js';
import { barkBaseTexture, leafBaseTexture } from '../utils/ProceduralTextureFactory.js';
import { disposeGraph } from '../utils/DisposeUtils.js';

// Texture matcap condivise (singleton di modulo: non vanno mai liberate per singola istanza).
const BARK_MATCAP = createMatcapTexture(0x6c4c36);
const LEAF_MATCAP = createMatcapTexture(0xe4e4e0);

const UP_AXIS = new THREE.Vector3(0, 1, 0);
const X_AXIS = new THREE.Vector3(1, 0, 0);
const Z_AXIS = new THREE.Vector3(0, 0, 1);

const DEFAULT_TRUNK_HEIGHT = 0.34;
const DEFAULT_TRUNK_RADIUS = 0.048;
const DEFAULT_BRANCH_DEPTH = 3;

function randRange(min, max) {
  return min + Math.random() * (max - min);
}

/**
 * Crea un materiale corteccia dedicato a una singola istanza di bonsai.
 * Usa le texture singleton condivise così che `disposeGraph()` possa liberare
 * il materiale al reset del giardino senza corrompere le istanze successive.
 */
function createBarkMaterial({ vertexColors = true } = {}) {
  return new THREE.MeshMatcapMaterial({
    matcap: BARK_MATCAP,
    map: barkBaseTexture,
    bumpMap: barkBaseTexture,
    bumpScale: 0.022,
    flatShading: true,
    vertexColors,
  });
}

function createGreenFoliageMaterial() {
  return new THREE.MeshMatcapMaterial({
    matcap: LEAF_MATCAP,
    map: leafBaseTexture,
    bumpMap: leafBaseTexture,
    bumpScale: 0.0035,
    flatShading: false,
    vertexColors: true,
    side: THREE.DoubleSide,
  });
}

function createDryLeafMaterial(color) {
  return new THREE.MeshMatcapMaterial({
    matcap: LEAF_MATCAP,
    map: leafBaseTexture,
    bumpMap: leafBaseTexture,
    bumpScale: 0.0045,
    flatShading: false,
    vertexColors: true,
    side: THREE.DoubleSide,
    color,
  });
}

/**
 * Costruisce la geometria botanica scolpita di una fogliolina di bonsai:
 * profilo ovato-lanceolato con piccolo picciolo, curvatura longitudinale
 * organica, nervatura centrale a V (coppa morbida), punta affusolata e
 * normali lisce. Se `curled` è true, genera una foglia secca arricciata
 * centrata sul baricentro per la presa pinch e la caduta in LeafFallManager.
 */
function createBotanicalLeafGeometry({ curled = false } = {}) {
  const length = curled ? 0.028 : 0.033;
  const maxHalfW = curled ? 0.0072 : 0.0082;
  const zOffset = curled ? -length * 0.42 : 0;

  // Stazioni longitudinali t in (0, 1) e relativa semi-larghezza ovata del lembo
  const rings = [
    { t: 0.09, w: 0.24 },
    { t: 0.24, w: 0.72 },
    { t: 0.44, w: 1.00 },
    { t: 0.65, w: 0.84 },
    { t: 0.82, w: 0.48 },
    { t: 0.93, w: 0.19 },
  ];
  const uStations = [-1.0, -0.5, 0.0, 0.5, 1.0];

  const positions = [];
  const uvs = [];
  const colors = [];
  const indices = [];

  function samplePoint(t, u, halfW) {
    const absU = Math.abs(u);
    const bladeEnv = Math.sin(t * Math.PI);

    // Arco longitudinale morbido + coppa trasversale attorno alla nervatura centrale
    const archY = curled
      ? 0.0022 * bladeEnv - 0.0062 * Math.pow(t, 2.0)
      : 0.0034 * Math.sin(t * Math.PI * 0.85) - 0.0044 * Math.pow(t, 2.1);

    const cupY = curled
      ? 0.0046 * absU * absU * (0.35 + 0.65 * bladeEnv)
      : 0.0017 * Math.pow(absU, 1.35) * bladeEnv;

    const curlShrinkX = curled ? 1.0 - 0.24 * absU * bladeEnv : 1.0;

    let x = u * halfW * curlShrinkX;
    let y = archY + cupY;
    const z = t * length + zOffset;

    // Leggera torsione organica sulle foglie secche arricciate
    if (curled) {
      const twist = 0.42 * (t - 0.4);
      const ct = Math.cos(twist);
      const st = Math.sin(twist);
      const rx = x * ct - y * st;
      const ry = x * st + y * ct;
      x = rx;
      y = ry;
    }

    // Gradiente cromatico naturale: base/nervatura più profonda -> lamina luminosa -> punta calda
    const veinShade = 0.84 + 0.16 * absU;
    const lengthShade = 0.84 + 0.28 * Math.pow(t, 0.85);
    const shade = THREE.MathUtils.clamp(veinShade * lengthShade, 0.72, 1.14);

    return {
      x,
      y,
      z,
      uCoord: 0.5 + u * 0.48,
      vCoord: t,
      r: shade * (curled ? 1.04 : 0.97),
      g: shade * (curled ? 0.98 : 1.03),
      b: shade * (curled ? 0.90 : 0.94),
    };
  }

  // Vertice 0: base del picciolo (t = 0)
  const basePt = samplePoint(0, 0, 0);
  positions.push(basePt.x, basePt.y, basePt.z);
  uvs.push(0.5, 0.0);
  colors.push(basePt.r * 0.88, basePt.g * 0.88, basePt.b * 0.88);

  // Anelli intermedi (5 colonne per anello)
  for (let r = 0; r < rings.length; r++) {
    const ring = rings[r];
    const hw = maxHalfW * ring.w;
    for (let c = 0; c < uStations.length; c++) {
      const p = samplePoint(ring.t, uStations[c], hw);
      positions.push(p.x, p.y, p.z);
      uvs.push(p.uCoord, p.vCoord);
      colors.push(p.r, p.g, p.b);
    }
  }

  // Vertice finale: punta affusolata della foglia (t = 1)
  const tipIdx = positions.length / 3;
  const tipPt = samplePoint(1, 0, 0);
  positions.push(tipPt.x, tipPt.y, tipPt.z);
  uvs.push(0.5, 1.0);
  colors.push(tipPt.r, tipPt.g, tipPt.b);

  const cols = uStations.length;

  // Ventaglio alla base (normale superiore garantita verso +Y)
  for (let c = 0; c < cols - 1; c++) {
    indices.push(0, 1 + c, 1 + c + 1);
  }

  // Quad del lembo tra anelli consecutivi (normale superiore garantita verso +Y)
  for (let r = 0; r < rings.length - 1; r++) {
    const row0 = 1 + r * cols;
    const row1 = 1 + (r + 1) * cols;
    for (let c = 0; c < cols - 1; c++) {
      const a = row0 + c;
      const b = row0 + c + 1;
      const d = row1 + c;
      const e = row1 + c + 1;
      indices.push(a, d, b);
      indices.push(b, d, e);
    }
  }

  // Ventaglio alla punta (normale superiore garantita verso +Y)
  const lastRow = 1 + (rings.length - 1) * cols;
  for (let c = 0; c < cols - 1; c++) {
    indices.push(lastRow + c, tipIdx, lastRow + c + 1);
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

// ============================================================================
// GEOMETRIA TUBOLARE SCOLPITA (PARALLEL TRANSPORT + CORTECCIA + NORMALI PULITE)
// ============================================================================

/**
 * Rimuove eventuali punti consecutivi quasi coincidenti per garantire curve
 * Catmull-Rom regolari senza tangenti degeneri.
 */
function sanitizeControlPoints(rawPoints) {
  const cleaned = [];
  for (let i = 0; i < rawPoints.length; i++) {
    const pt = rawPoints[i];
    if (cleaned.length === 0 || cleaned[cleaned.length - 1].distanceToSquared(pt) > 1e-8) {
      cleaned.push(pt.clone());
    }
  }
  if (cleaned.length < 2) {
    const base = cleaned[0] ? cleaned[0].clone() : new THREE.Vector3();
    cleaned.push(base.clone().add(new THREE.Vector3(0, 0.01, 0)));
  }
  return cleaned;
}

/**
 * Calcola frame ortonormali a rotazione minima (Parallel Transport / Bishop)
 * lungo una curva parametrica per lunghezza d'arco: evita i ribaltamenti di 180°
 * tipici dei Frenet frame nei punti di flesso delle curve a S.
 * Convenzione destrorsa: B = T × N, quindi B × T = +N e N × B = +T.
 */
function computeParallelTransportFrames(curve, segments, initialUpHint = null) {
  const points = new Array(segments + 1);
  const tangents = new Array(segments + 1);
  const normals = new Array(segments + 1);
  const binormals = new Array(segments + 1);
  const arcLengths = new Array(segments + 1);

  for (let i = 0; i <= segments; i++) {
    const u = i / segments;
    points[i] = curve.getPointAt(u);

    const tan = curve.getTangentAt(u);
    if (tan.lengthSq() < 1e-10) {
      tan.copy(i > 0 ? tangents[i - 1] : UP_AXIS);
    } else {
      tan.normalize();
    }
    tangents[i] = tan;

    arcLengths[i] = i === 0 ? 0 : arcLengths[i - 1] + points[i].distanceTo(points[i - 1]);
  }

  // Frame iniziale stabile (opzionalmente allineato a un vettore "up" esplicito, es. per radici)
  const t0 = tangents[0];
  let n0 = new THREE.Vector3();

  if (initialUpHint) {
    n0.copy(initialUpHint).addScaledVector(t0, -initialUpHint.dot(t0));
  }
  if (n0.lengthSq() < 1e-6) {
    const ref = Math.abs(t0.y) < 0.9 ? UP_AXIS : X_AXIS;
    n0.crossVectors(ref, t0);
    if (n0.lengthSq() < 1e-6) {
      n0.crossVectors(Z_AXIS, t0);
    }
  }
  n0.normalize();
  const b0 = new THREE.Vector3().crossVectors(t0, n0).normalize();

  normals[0] = n0;
  binormals[0] = b0;

  const rotQ = new THREE.Quaternion();
  for (let i = 1; i <= segments; i++) {
    const prevT = tangents[i - 1];
    const currT = tangents[i];
    const dot = THREE.MathUtils.clamp(prevT.dot(currT), -1, 1);

    let n;
    if (dot > 0.999999) {
      n = normals[i - 1].clone();
    } else if (dot < -0.999999) {
      rotQ.setFromAxisAngle(binormals[i - 1], Math.PI);
      n = normals[i - 1].clone().applyQuaternion(rotQ);
    } else {
      rotQ.setFromUnitVectors(prevT, currT);
      n = normals[i - 1].clone().applyQuaternion(rotQ);
    }

    // Ri-ortogonalizzazione per eliminare drift numerico
    n.addScaledVector(currT, -n.dot(currT));
    if (n.lengthSq() < 1e-10) {
      n.copy(normals[i - 1]);
    } else {
      n.normalize();
    }

    normals[i] = n;
    binormals[i] = new THREE.Vector3().crossVectors(currT, n).normalize();
  }

  return {
    points,
    tangents,
    normals,
    binormals,
    arcLengths,
    totalLength: arcLengths[segments],
  };
}

/**
 * Genera una funzione di profilo radiale organico per la corteccia:
 * - sezione leggermente ellittica/irregolare (mai tubo cilindrico uniforme)
 * - costolature principali e fessure profonde a V che si avvitano lungo il fusto
 * - contrafforti basali per il nebari
 * - nodi/burls localizzati lungo il legno
 */
function createBarkProfileFn({
  fluteCount = 4,
  fissureCount = 7,
  fluteAmp = 0.13,
  fissureAmp = 0.12,
  eccentricity = 0.10,
  barkTwistRadians = Math.PI * 1.4,
  baseFlareButtress = 0.0,
  rootFlattening = 0.0,
  knots = [],
  phase1 = Math.random() * Math.PI * 2,
  phase2 = Math.random() * Math.PI * 2,
  phaseEcc = Math.random() * Math.PI * 2,
} = {}) {
  return (t, theta) => {
    const spiralTheta = theta + t * barkTwistRadians;

    // Sezione eccentrica non circolare
    const oval = Math.cos(2 * spiralTheta + phaseEcc) * eccentricity;

    // Costolature principali della corteccia
    const lobes = Math.sin(fluteCount * spiralTheta + phase1) * fluteAmp;

    // Scanalature profonde a V tra placche di corteccia più ampie
    const absWave = Math.abs(Math.sin(fissureCount * 0.5 * spiralTheta + phase2));
    const fissures = (Math.pow(absWave, 0.62) - 0.64) * fissureAmp;

    // Ondulazione assiale della fibra legnosa
    const axialGrain = Math.sin(t * 15.0 + spiralTheta * 2.0 + phase1) * 0.04;

    // Contrafforti lobati alla base del tronco (nebari flare)
    let buttress = 0;
    if (baseFlareButtress > 0) {
      const baseWeight = Math.pow(Math.max(0, 1 - t * 2.8), 2.0);
      buttress = baseFlareButtress * baseWeight * (0.45 + 0.55 * Math.cos(fluteCount * theta + phase1));
    }

    // Sagomatura tipica delle radici superficiali: più alte/a contrafforte vicino al tronco,
    // leggermente appiattite mentre strisciano sul terriccio (quando initialUpHint = UP_AXIS, cos(theta)=+1 è in alto).
    let rootShape = 0;
    if (rootFlattening > 0) {
      const tallNearBase = (1 - t) * rootFlattening * Math.cos(2 * theta);
      const ridgeOnTop = (1 - t * 0.6) * rootFlattening * 0.45 * Math.max(0, Math.cos(theta));
      rootShape = tallNearBase + ridgeOnTop;
    }

    // Nodi e rigonfiamenti legnosi localizzati
    let knotBoost = 0;
    for (let k = 0; k < knots.length; k++) {
      const kn = knots[k];
      const dt = (t - kn.t) / kn.tWidth;
      if (Math.abs(dt) > 3.0) continue;
      let dTheta = theta - kn.theta;
      dTheta = Math.atan2(Math.sin(dTheta), Math.cos(dTheta));
      const da = dTheta / kn.thetaWidth;
      knotBoost += kn.amp * Math.exp(-(dt * dt + da * da));
    }

    return 1.0 + oval + lobes + fissures + axialGrain + buttress + rootShape + knotBoost;
  };
}

/**
 * Genera una funzione di colore per vertice che aggiunge profondità scultorea
 * al matcap: scurisce le scanalature della corteccia, le gole tra i tronchi
 * intrecciati e la zona umida a contatto col terriccio, schiarendo leggermente
 * le creste esposte.
 */
function createWoodColorFn({
  spineLookup = null,
  soilDarkening = 0.22,
  fissureContrast = 0.36,
  innerOcclusion = 0.24,
  warmShift = 0.04,
} = {}) {
  const toSpine = new THREE.Vector3();

  return (t, _theta, pos, outwardDir, profileVal) => {
    const reliefFactor = THREE.MathUtils.clamp(
      1.0 + (profileVal - 1.0) * fissureContrast * 2.1,
      0.70,
      1.12
    );

    const soilT = THREE.MathUtils.clamp((pos.y + 0.008) / 0.06, 0, 1);
    const soilFactor = THREE.MathUtils.lerp(1.0 - soilDarkening, 1.0, Math.sqrt(soilT));

    let braidFactor = 1.0;
    if (spineLookup) {
      const center = spineLookup(t);
      if (center) {
        toSpine.subVectors(center, pos);
        const dist = toSpine.length();
        if (dist > 0.001) {
          toSpine.divideScalar(dist);
          const inward = Math.max(0, outwardDir.dot(toSpine));
          braidFactor = 1.0 - inward * innerOcclusion;
        }
      }
    }

    const shade = THREE.MathUtils.clamp(reliefFactor * soilFactor * braidFactor, 0.56, 1.12);
    const r = Math.min(1.14, shade * (1.0 + warmShift * (shade - 0.85)));
    const g = Math.min(1.12, shade);
    const b = Math.min(1.08, shade * (1.0 - warmShift * 0.8 * (shade - 0.85)));
    return [r, g, b];
  };
}

/**
 * Costruisce una BufferGeometry indicizzata scolpita lungo una curva 3D con:
 * - winding costantemente antiorario verso l'esterno (normali esterne garantite)
 * - saldatura delle normali lungo la cucitura UV (u=0 / u=1)
 * - tappi di chiusura con vertici dedicati per non contaminare le normali laterali
 */
function createSculptedTubeGeometry({
  curve,
  tubularSegments = 18,
  radialSegments = 10,
  radiusFn,
  profileFn = null,
  colorFn = null,
  uvVScale = 1.5,
  uvTwist = 0.0,
  initialUpHint = null,
  capStart = true,
  capEnd = true,
}) {
  const { points, tangents, normals, binormals, arcLengths } = computeParallelTransportFrames(
    curve,
    tubularSegments,
    initialUpHint
  );

  const ringStride = radialSegments + 1;
  const positions = [];
  const uvs = [];
  const colors = [];
  const indices = [];

  const outwardDir = new THREE.Vector3();
  const vertexPos = new THREE.Vector3();

  // 1. Parete laterale scolpita
  for (let i = 0; i <= tubularSegments; i++) {
    const t = i / tubularSegments;
    const center = points[i];
    const N = normals[i];
    const B = binormals[i];
    const baseR = Math.max(0.0009, radiusFn(t));
    const vCoord = arcLengths[i] * uvVScale;

    for (let j = 0; j <= radialSegments; j++) {
      // Per j === radialSegments usiamo theta=0 esatto così la cucitura combacia al bit
      const theta = j === radialSegments ? 0 : (j / radialSegments) * Math.PI * 2;
      const cosT = Math.cos(theta);
      const sinT = Math.sin(theta);

      outwardDir.set(
        N.x * cosT + B.x * sinT,
        N.y * cosT + B.y * sinT,
        N.z * cosT + B.z * sinT
      );

      const prof = THREE.MathUtils.clamp(profileFn ? profileFn(t, theta) : 1.0, 0.54, 1.58);
      const r = Math.max(0.0007, baseR * prof);

      vertexPos.set(
        center.x + outwardDir.x * r,
        center.y + outwardDir.y * r,
        center.z + outwardDir.z * r
      );

      positions.push(vertexPos.x, vertexPos.y, vertexPos.z);
      uvs.push(j / radialSegments + t * uvTwist, vCoord);

      const col = colorFn ? colorFn(t, theta, vertexPos, outwardDir, prof) : [1, 1, 1];
      colors.push(col[0], col[1], col[2]);
    }
  }

  // Quad laterali: (d - a) × (b - a) ≈ B × T = +N (verso l'esterno)
  for (let i = 0; i < tubularSegments; i++) {
    for (let j = 0; j < radialSegments; j++) {
      const a = i * ringStride + j;
      const b = (i + 1) * ringStride + j;
      const c = (i + 1) * ringStride + (j + 1);
      const d = i * ringStride + (j + 1);

      indices.push(a, d, b);
      indices.push(d, c, b);
    }
  }

  // 2. Tappo iniziale (normale esterna = -T[0]) con vertici dedicati
  if (capStart) {
    const center = points[0];
    const startCapNormal = tangents[0].clone().negate();
    const centerIdx = positions.length / 3;
    const centerColor = colorFn ? colorFn(0, 0, center, startCapNormal, 0.88) : [0.85, 0.85, 0.85];

    positions.push(center.x, center.y, center.z);
    uvs.push(0.5, 0.5);
    colors.push(centerColor[0], centerColor[1], centerColor[2]);

    const ringStart = positions.length / 3;
    for (let j = 0; j < radialSegments; j++) {
      const srcIdx = j * 3;
      const theta = (j / radialSegments) * Math.PI * 2;
      positions.push(positions[srcIdx], positions[srcIdx + 1], positions[srcIdx + 2]);
      uvs.push(0.5 + 0.5 * Math.cos(theta), 0.5 + 0.5 * Math.sin(theta));
      colors.push(colors[srcIdx], colors[srcIdx + 1], colors[srcIdx + 2]);
    }

    for (let j = 0; j < radialSegments; j++) {
      const next = (j + 1) % radialSegments;
      indices.push(centerIdx, ringStart + next, ringStart + j);
    }
  }

  // 3. Tappo finale (normale esterna = +T[N]) con vertici dedicati
  if (capEnd) {
    const lastRingOffset = tubularSegments * ringStride;
    const center = points[tubularSegments];
    const endCapNormal = tangents[tubularSegments];
    const centerIdx = positions.length / 3;
    const centerColor = colorFn ? colorFn(1, 0, center, endCapNormal, 0.96) : [0.95, 0.95, 0.95];

    positions.push(center.x, center.y, center.z);
    uvs.push(0.5, 0.5);
    colors.push(centerColor[0], centerColor[1], centerColor[2]);

    const ringStart = positions.length / 3;
    for (let j = 0; j < radialSegments; j++) {
      const srcIdx = (lastRingOffset + j) * 3;
      const theta = (j / radialSegments) * Math.PI * 2;
      positions.push(positions[srcIdx], positions[srcIdx + 1], positions[srcIdx + 2]);
      uvs.push(0.5 + 0.5 * Math.cos(theta), 0.5 + 0.5 * Math.sin(theta));
      colors.push(colors[srcIdx], colors[srcIdx + 1], colors[srcIdx + 2]);
    }

    for (let j = 0; j < radialSegments; j++) {
      const next = (j + 1) % radialSegments;
      indices.push(centerIdx, ringStart + j, ringStart + next);
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();

  // 4. Saldatura delle normali lungo la cucitura (j=0 e j=radialSegments)
  const normalAttr = geometry.attributes.normal;
  for (let i = 0; i <= tubularSegments; i++) {
    const idx0 = i * ringStride;
    const idx1 = i * ringStride + radialSegments;

    let nx = normalAttr.getX(idx0) + normalAttr.getX(idx1);
    let ny = normalAttr.getY(idx0) + normalAttr.getY(idx1);
    let nz = normalAttr.getZ(idx0) + normalAttr.getZ(idx1);
    const len = Math.hypot(nx, ny, nz);

    if (len > 1e-6) {
      nx /= len;
      ny /= len;
      nz /= len;
    } else {
      nx = normals[i].x;
      ny = normals[i].y;
      nz = normals[i].z;
    }

    normalAttr.setXYZ(idx0, nx, ny, nz);
    normalAttr.setXYZ(idx1, nx, ny, nz);
  }
  normalAttr.needsUpdate = true;

  return geometry;
}

/**
 * Avvolge una geometria lignea in una Mesh pronta per rendering e fisica Rapier.
 */
function createWoodMesh(geometry, barkMaterial, part = 'branch') {
  const mesh = new THREE.Mesh(geometry, barkMaterial);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  mesh.userData = {
    kind: 'branch',
    part,
    physics: {
      type: 'kinematicPositionBased',
      shape: 'convexHull',
    },
  };
  return mesh;
}

// ============================================================================
// SPINA DORSALE A "S" E TRONCHI INTRECCIATI / FUSI
// ============================================================================

/**
 * Genera la curva guida 3D del bonsai in stile Moyogi (curva a S scultorea
 * con torsione tridimensionale) e il suo riferimento di Parallel Transport.
 */
function createMasterSpine(trunkHeight) {
  const baseYaw = Math.random() * Math.PI * 2;
  const twistDir = Math.random() < 0.5 ? 1 : -1;

  const fwd = new THREE.Vector3(Math.cos(baseYaw), 0, Math.sin(baseYaw));
  const side = new THREE.Vector3(-Math.sin(baseYaw), 0, Math.cos(baseYaw));

  const sweep1 = trunkHeight * randRange(0.22, 0.28);
  const sweep2 = trunkHeight * randRange(0.15, 0.21);
  const depthSwing = trunkHeight * randRange(0.12, 0.19) * twistDir;

  const controlPoints = [
    new THREE.Vector3(0, -0.014, 0),
    new THREE.Vector3(0, trunkHeight * 0.14, 0)
      .addScaledVector(fwd, trunkHeight * randRange(0.05, 0.08))
      .addScaledVector(side, depthSwing * 0.15),
    new THREE.Vector3(0, trunkHeight * 0.36, 0)
      .addScaledVector(fwd, sweep1)
      .addScaledVector(side, depthSwing * 0.55),
    new THREE.Vector3(0, trunkHeight * 0.59, 0)
      .addScaledVector(fwd, sweep1 * randRange(0.22, 0.40))
      .addScaledVector(side, depthSwing),
    new THREE.Vector3(0, trunkHeight * 0.80, 0)
      .addScaledVector(fwd, -sweep2)
      .addScaledVector(side, depthSwing * randRange(0.25, 0.55)),
    new THREE.Vector3(0, trunkHeight, 0)
      .addScaledVector(fwd, randRange(-0.04, 0.05) * trunkHeight)
      .addScaledVector(side, depthSwing * randRange(-0.18, 0.15)),
  ];

  const curve = new THREE.CatmullRomCurve3(sanitizeControlPoints(controlPoints), false, 'centripetal', 0.5);
  const frames = computeParallelTransportFrames(curve, 64, fwd);

  function sampleFrame(t) {
    const clamped = THREE.MathUtils.clamp(t, 0, 1);
    const fIdx = clamped * 64;
    const i0 = Math.min(63, Math.floor(fIdx));
    const i1 = i0 + 1;
    const alpha = fIdx - i0;

    const point = frames.points[i0].clone().lerp(frames.points[i1], alpha);
    const tangent = frames.tangents[i0].clone().lerp(frames.tangents[i1], alpha).normalize();
    const normal = frames.normals[i0].clone().lerp(frames.normals[i1], alpha);
    normal.addScaledVector(tangent, -normal.dot(tangent)).normalize();
    const binormal = new THREE.Vector3().crossVectors(tangent, normal).normalize();

    return { point, tangent, normal, binormal };
  }

  return { curve, frames, sampleFrame, fwd, side, baseYaw, twistDir };
}

/**
 * Converte una direzione orizzontale desiderata (es. lato esterno della curva a S)
 * nell'angolo locale del frame (N, B) lungo la spina dorsale, così che un fusto
 * intrecciato si separi naturalmente verso l'esterno senza attraversare gli altri.
 */
function directionToFrameAngle(frame, worldDir) {
  const projN = worldDir.dot(frame.normal);
  const projB = worldDir.dot(frame.binormal);
  return Math.atan2(projB, projN);
}

/**
 * Genera nodi/rigonfiamenti casuali ma naturali lungo un fusto.
 */
function generateRandomKnots(count, tMin = 0.14, tMax = 0.85) {
  const knots = [];
  for (let i = 0; i < count; i++) {
    knots.push({
      t: randRange(tMin, tMax),
      theta: Math.random() * Math.PI * 2,
      tWidth: randRange(0.055, 0.095),
      thetaWidth: randRange(0.55, 0.95),
      amp: randRange(0.10, 0.20),
    });
  }
  return knots;
}

/**
 * Costruisce il cuore basale fuso del tronco (tachiagari): riempie saldamente
 * l'interno dell'intreccio nella parte inferiore ed esprime contrafforti massicci
 * che si fondono nel terriccio, evitando spazi vuoti o fusti esili alla base.
 */
function buildBasalCoreMesh(master, trunkRadius, barkMaterial) {
  const sampleCount = 8;
  const maxT = 0.44;
  const pts = [];

  for (let i = 0; i <= sampleCount; i++) {
    const u = (i / sampleCount) * maxT;
    pts.push(master.sampleFrame(u).point);
  }

  const curve = new THREE.CatmullRomCurve3(sanitizeControlPoints(pts), false, 'centripetal', 0.5);
  const knots = generateRandomKnots(2, 0.25, 0.72);

  const radiusFn = (t) => {
    const flare = 1.0 + 0.48 * Math.pow(1 - t, 2.7);
    const taper = THREE.MathUtils.lerp(0.68, 0.22, Math.pow(t, 0.85));
    return trunkRadius * taper * flare;
  };

  const profileFn = createBarkProfileFn({
    fluteCount: 5,
    fissureCount: 8,
    fluteAmp: 0.14,
    fissureAmp: 0.12,
    eccentricity: 0.08,
    barkTwistRadians: master.twistDir * Math.PI * 0.9,
    baseFlareButtress: 0.34,
    knots,
  });

  const colorFn = createWoodColorFn({
    soilDarkening: 0.28,
    fissureContrast: 0.38,
    innerOcclusion: 0.0,
  });

  const geometry = createSculptedTubeGeometry({
    curve,
    tubularSegments: 12,
    radialSegments: 10,
    radiusFn,
    profileFn,
    colorFn,
    uvVScale: 1.6,
    uvTwist: master.twistDir * 0.25,
    capStart: true,
    capEnd: true,
  });

  return createWoodMesh(geometry, barkMaterial, 'trunk');
}

/**
 * Costruisce un fusto intrecciato attorno alla spina dorsale a S, con possibilità
 * di proseguire senza soluzione di continuità in un ramo primario scultoreo oppure
 * di rifondersi organicamente all'interno del tronco (vena avvolta).
 */
function buildIntertwinedStrand({
  master,
  trunkRadius,
  trunkHeight,
  barkMaterial,
  phaseAtBase,
  tEnd = 1.0,
  twistTurns = 1.0,
  baseRadiusRatio = 0.55,
  midRadiusRatio = 0.32,
  tipRadiusRatio = 0.16,
  baseFlare = 0.52,
  orbitRatio = 0.32,
  orbitEndScale = 0.55,
  fuseIntoCoreAtEnd = false,
  boughConfig = null,
  tubularSegments = 24,
  radialSegments = 10,
}) {
  const coilSteps = 10;
  const wobblePhase = Math.random() * Math.PI * 2;
  const wobbleAmp = randRange(0.14, 0.28);

  // Se il fusto sfocia in un ramo primario, regoliamo leggermente la torsione totale
  // affinché al punto di distacco (tEnd) il fusto si trovi già sul lato esterno giusto.
  let effectiveTwistRad = master.twistDir * twistTurns * Math.PI * 2;
  if (boughConfig) {
    const splitFrame = master.sampleFrame(tEnd);
    const targetAngle = directionToFrameAngle(splitFrame, boughConfig.direction);
    const rawEndAngle = phaseAtBase + effectiveTwistRad;
    let delta = targetAngle - rawEndAngle;
    delta = Math.atan2(Math.sin(delta), Math.cos(delta));
    effectiveTwistRad += delta;
  }

  const controlPoints = [];
  const coilEndIndex = coilSteps;

  for (let i = 0; i <= coilSteps; i++) {
    const frac = i / coilSteps;
    const tMaster = frac * tEnd;
    const frame = master.sampleFrame(tMaster);

    // Progressione non lineare della spirale: più serrata in basso, più distesa in alto
    const twistProgress = 0.72 * frac + 0.28 * Math.pow(frac, 0.68);
    const angle =
      phaseAtBase +
      effectiveTwistRad * twistProgress +
      wobbleAmp * Math.sin(frac * Math.PI * 2.4 + wobblePhase);

    // Raggio orbitale "respirante": largo nel collarino basale, compatto nell'intreccio,
    // poi si apre delicatamente se esce in un ramo oppure rientra nel cuore se si rifonde.
    let orbit = trunkRadius * orbitRatio * THREE.MathUtils.lerp(1.18, orbitEndScale, frac);
    orbit *= 1.0 + 0.16 * Math.sin(frac * Math.PI * 2.8 + phaseAtBase);

    if (fuseIntoCoreAtEnd && frac > 0.74) {
      const mergeT = (frac - 0.74) / 0.26;
      orbit *= 1.0 - mergeT * mergeT;
    } else if (boughConfig && frac > 0.80) {
      const peelT = (frac - 0.80) / 0.20;
      orbit += trunkRadius * 0.26 * peelT * peelT;
    }

    const pt = frame.point
      .clone()
      .addScaledVector(frame.normal, Math.cos(angle) * orbit)
      .addScaledVector(frame.binormal, Math.sin(angle) * orbit);

    controlPoints.push(pt);
  }

  // Se presente boughConfig, estendiamo la stessa curva con un ramo primario fluente
  let boughSplitT = 1.0;
  let boughDirection = null;
  if (boughConfig) {
    const splitPt = controlPoints[coilEndIndex].clone();
    const outDir = boughConfig.direction.clone().setY(0).normalize();
    const lateral = new THREE.Vector3(-outDir.z, 0, outDir.x);
    const sweepSign = Math.random() < 0.5 ? 1 : -1;
    const len = boughConfig.length;
    const lift = boughConfig.lift;
    boughDirection = outDir;

    controlPoints.push(
      splitPt
        .clone()
        .addScaledVector(outDir, len * 0.30)
        .addScaledVector(lateral, len * 0.08 * sweepSign)
        .addScaledVector(UP_AXIS, lift * 0.52 + trunkHeight * 0.025),
      splitPt
        .clone()
        .addScaledVector(outDir, len * 0.64)
        .addScaledVector(lateral, len * 0.13 * sweepSign)
        .addScaledVector(UP_AXIS, lift * 0.42 - trunkHeight * 0.01),
      splitPt
        .clone()
        .addScaledVector(outDir, len * 0.88)
        .addScaledVector(lateral, len * 0.04 * sweepSign)
        .addScaledVector(UP_AXIS, lift * 0.82),
      splitPt
        .clone()
        .addScaledVector(outDir, len)
        .addScaledVector(lateral, -len * 0.04 * sweepSign)
        .addScaledVector(UP_AXIS, lift)
    );
  }

  const curve = new THREE.CatmullRomCurve3(sanitizeControlPoints(controlPoints), false, 'centripetal', 0.5);

  // Calcoliamo il parametro arc-length approssimato del punto di distacco del ramo
  if (boughConfig) {
    const totalPts = controlPoints.length - 1;
    boughSplitT = coilEndIndex / totalPts;
  }

  const knots = generateRandomKnots(boughConfig ? 4 : 3, 0.12, 0.84);
  if (boughConfig) {
    // Collare nodoso naturale al gomito dove il tronco si trasforma in ramo primario
    knots.push({
      t: boughSplitT,
      theta: Math.random() * Math.PI * 2,
      tWidth: 0.07,
      thetaWidth: 1.4,
      amp: 0.18,
    });
  }

  const radiusFn = (t) => {
    const flare = 1.0 + baseFlare * Math.pow(Math.max(0, 1 - t * 3.4), 2.6);

    if (boughConfig) {
      if (t <= boughSplitT) {
        const localT = t / boughSplitT;
        const base = THREE.MathUtils.lerp(baseRadiusRatio, midRadiusRatio, Math.pow(localT, 0.85));
        return trunkRadius * base * flare;
      }
      const boughT = (t - boughSplitT) / Math.max(1e-4, 1 - boughSplitT);
      const boughR = THREE.MathUtils.lerp(midRadiusRatio, tipRadiusRatio, Math.pow(boughT, 0.82));
      return trunkRadius * boughR;
    }

    const rRatio = THREE.MathUtils.lerp(baseRadiusRatio, tipRadiusRatio, Math.pow(t, 0.86));
    const endMergePinch = fuseIntoCoreAtEnd && t > 0.84 ? 1.0 - 0.35 * ((t - 0.84) / 0.16) : 1.0;
    return trunkRadius * rRatio * flare * endMergePinch;
  };

  const profileFn = createBarkProfileFn({
    fluteCount: Math.random() < 0.5 ? 4 : 5,
    fissureCount: 7,
    fluteAmp: 0.13,
    fissureAmp: 0.13,
    eccentricity: 0.11,
    barkTwistRadians: master.twistDir * Math.PI * randRange(1.4, 2.2),
    baseFlareButtress: 0.28,
    knots,
  });

  const colorFn = createWoodColorFn({
    spineLookup: (t) => {
      if (boughConfig && t > boughSplitT) return null;
      const frac = boughConfig ? t / boughSplitT : t;
      return master.sampleFrame(frac * tEnd).point;
    },
    soilDarkening: 0.25,
    fissureContrast: 0.36,
    innerOcclusion: 0.25,
  });

  const geometry = createSculptedTubeGeometry({
    curve,
    tubularSegments,
    radialSegments,
    radiusFn,
    profileFn,
    colorFn,
    uvVScale: 1.5,
    uvTwist: master.twistDir * 0.45,
    capStart: true,
    capEnd: true,
  });

  const mesh = createWoodMesh(geometry, barkMaterial, 'trunk');
  return {
    mesh,
    curve,
    radiusFn,
    boughSplitT,
    boughDirection,
    basePoint: controlPoints[0],
  };
}

// ============================================================================
// NEBARI (RADICI SUPERFICIALI ALLARGATE CHE STRINGONO IL TERRICCIO)
// ============================================================================

/**
 * Costruisce una singola radice superficiale del nebari (e un'eventuale biforcazione
 * ad artiglio) che nasce alta nel colletto del tronco, si inarca scultoreamente
 * fuori dalla base, serpeggia sul terriccio e affonda saldamente sotto la sabbia.
 */
function buildNebariRoot({
  angle,
  trunkRadius,
  reachScale,
  shoulderHeight,
  thicknessScale,
  allowFork,
  barkMaterial,
}) {
  const meshes = [];
  const dir = new THREE.Vector3(Math.cos(angle), 0, Math.sin(angle));
  const perp = new THREE.Vector3(-Math.sin(angle), 0, Math.cos(angle));
  const snakeSign = Math.random() < 0.5 ? 1 : -1;

  const reach = trunkRadius * reachScale;
  const startR = trunkRadius * randRange(0.26, 0.42);
  const kneeR = reach * randRange(0.50, 0.60);
  const gripR = reach * randRange(0.80, 0.88);

  const rootPoints = [
    new THREE.Vector3(dir.x * startR, shoulderHeight, dir.z * startR),
    new THREE.Vector3(
      dir.x * (trunkRadius * randRange(0.76, 0.94)) + perp.x * (trunkRadius * 0.08 * snakeSign),
      shoulderHeight * randRange(0.46, 0.58),
      dir.z * (trunkRadius * randRange(0.76, 0.94)) + perp.z * (trunkRadius * 0.08 * snakeSign)
    ),
    new THREE.Vector3(
      dir.x * kneeR + perp.x * (reach * randRange(0.08, 0.16) * snakeSign),
      randRange(0.010, 0.020),
      dir.z * kneeR + perp.z * (reach * randRange(0.08, 0.16) * snakeSign)
    ),
    new THREE.Vector3(
      dir.x * gripR - perp.x * (reach * randRange(0.04, 0.12) * snakeSign),
      randRange(0.002, 0.007),
      dir.z * gripR - perp.z * (reach * randRange(0.04, 0.12) * snakeSign)
    ),
    // Punta immersa sotto il piano della sabbia (displacementBias = -0.006) per non galleggiare mai
    new THREE.Vector3(
      dir.x * reach - perp.x * (reach * 0.03 * snakeSign),
      randRange(-0.015, -0.011),
      dir.z * reach - perp.z * (reach * 0.03 * snakeSign)
    ),
  ];

  const rootCurve = new THREE.CatmullRomCurve3(sanitizeControlPoints(rootPoints), false, 'centripetal', 0.5);
  const baseR = trunkRadius * thicknessScale;
  const tipR = Math.max(0.0025, trunkRadius * 0.065);

  const rootRadiusFn = (t) => {
    const buttressSwell = 1.0 + 0.35 * Math.pow(1 - t, 2.4);
    const knuckle = 1.0 + 0.12 * Math.exp(-Math.pow((t - 0.48) / 0.14, 2));
    return THREE.MathUtils.lerp(baseR, tipR, Math.pow(t, 0.78)) * buttressSwell * knuckle;
  };

  const rootProfileFn = createBarkProfileFn({
    fluteCount: 3,
    fissureCount: 5,
    fluteAmp: 0.10,
    fissureAmp: 0.10,
    eccentricity: 0.06,
    barkTwistRadians: snakeSign * Math.PI * 0.45,
    rootFlattening: 0.24,
    knots: generateRandomKnots(1, 0.30, 0.65),
  });

  const rootColorFn = createWoodColorFn({
    soilDarkening: 0.28,
    fissureContrast: 0.34,
    innerOcclusion: 0.0,
  });

  const rootGeometry = createSculptedTubeGeometry({
    curve: rootCurve,
    tubularSegments: 11,
    radialSegments: 8,
    radiusFn: rootRadiusFn,
    profileFn: rootProfileFn,
    colorFn: rootColorFn,
    uvVScale: 1.9,
    initialUpHint: UP_AXIS,
    capStart: true,
    capEnd: true,
  });
  meshes.push(createWoodMesh(rootGeometry, barkMaterial, 'root'));

  // Radichetta secondaria biforcata (artiglio che abbraccia il terreno)
  if (allowFork) {
    const forkT = randRange(0.46, 0.58);
    const forkOrigin = rootCurve.getPointAt(forkT);
    const forkAngle = angle + (Math.random() < 0.5 ? 1 : -1) * randRange(0.45, 0.72);
    const forkDir = new THREE.Vector3(Math.cos(forkAngle), 0, Math.sin(forkAngle));
    const forkLen = reach * randRange(0.38, 0.50);

    // Clamp radiale per non superare il margine della vasca
    const maxFootprint = trunkRadius * 1.95;
    const endPoint = forkOrigin.clone().addScaledVector(forkDir, forkLen);
    const endRadial = Math.hypot(endPoint.x, endPoint.z);
    if (endRadial > maxFootprint) {
      const scale = maxFootprint / endRadial;
      endPoint.x *= scale;
      endPoint.z *= scale;
    }

    const midPoint = forkOrigin.clone().lerp(endPoint, 0.52);
    midPoint.y = Math.max(0.003, forkOrigin.y * 0.55);
    endPoint.y = randRange(-0.014, -0.011);

    // Leggero rientro nel genitore per giunzione continua senza fessure
    const embeddedStart = forkOrigin.clone().addScaledVector(forkDir, -baseR * 0.35);

    const forkCurve = new THREE.CatmullRomCurve3(
      sanitizeControlPoints([embeddedStart, forkOrigin, midPoint, endPoint]),
      false,
      'centripetal',
      0.5
    );

    const forkBaseR = rootRadiusFn(forkT) * 0.72;
    const forkTipR = Math.max(0.002, forkBaseR * 0.25);
    const forkGeometry = createSculptedTubeGeometry({
      curve: forkCurve,
      tubularSegments: 7,
      radialSegments: 6,
      radiusFn: (t) => THREE.MathUtils.lerp(forkBaseR, forkTipR, Math.pow(t, 0.85)),
      profileFn: createBarkProfileFn({
        fluteCount: 3,
        fissureCount: 4,
        fluteAmp: 0.08,
        fissureAmp: 0.08,
        eccentricity: 0.05,
        barkTwistRadians: 0.3,
        rootFlattening: 0.18,
      }),
      colorFn: rootColorFn,
      uvVScale: 2.0,
      initialUpHint: UP_AXIS,
      capStart: true,
      capEnd: true,
    });
    meshes.push(createWoodMesh(forkGeometry, barkMaterial, 'root'));
  }

  return meshes;
}

/**
 * Costruisce l'intero apparato radicale superficiale (nebari) combinando
 * radici principali allineate ai fusti intrecciati e radici intermedie di
 * contrafforte distribuite organicamente sui 360°.
 */
function buildNebariSystem(trunkGroup, strandBaseAngles, trunkRadius, barkMaterial) {
  // 1. Radici maestre che proseguono la linea dei 4 fusti intrecciati
  strandBaseAngles.forEach((angle, idx) => {
    const rootMeshes = buildNebariRoot({
      angle: angle + randRange(-0.14, 0.14),
      trunkRadius,
      reachScale: randRange(1.72, 1.96),
      shoulderHeight: trunkRadius * randRange(1.15, 1.55),
      thicknessScale: idx < 2 ? randRange(0.35, 0.43) : randRange(0.28, 0.36),
      allowFork: idx < 3 || Math.random() < 0.6,
      barkMaterial,
    });
    rootMeshes.forEach((m) => trunkGroup.add(m));
  });

  // 2. Radici di contrafforte secondarie negli spazi angolari residui
  const sorted = [...strandBaseAngles].map((a) => ((a % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2)).sort((a, b) => a - b);
  for (let i = 0; i < sorted.length; i++) {
    const a0 = sorted[i];
    const a1 = i === sorted.length - 1 ? sorted[0] + Math.PI * 2 : sorted[i + 1];
    const gap = a1 - a0;
    if (gap < 0.55) continue;

    const midAngle = a0 + gap * randRange(0.38, 0.62);
    const rootMeshes = buildNebariRoot({
      angle: midAngle,
      trunkRadius,
      reachScale: randRange(1.42, 1.78),
      shoulderHeight: trunkRadius * randRange(0.75, 1.15),
      thicknessScale: randRange(0.22, 0.30),
      allowFork: gap > 1.55 && Math.random() < 0.65,
      barkMaterial,
    });
    rootMeshes.forEach((m) => trunkGroup.add(m));
  }
}

// ============================================================================
// RAMI SCULTOREI CURVI E CHIOMA A NUVOLE (FOLIAGE PADS)
// ============================================================================

/**
 * Popola un palco fogliare a "nuvola" bonsai (rosette di foglioline botaniche
 * scolpite che si aprono a ventaglio dalla punta del rametto):
 * - Le foglie verdi vengono accumulate in `greenLeaves` per essere renderizzate
 *   in un UNICO `InstancedMesh` (1 draw call per tutta la chioma verde).
 * - Le poche foglie secche arricciate (~11%) restano Mesh indipendenti con
 *   geometria/materiale propri così che HandTrackingManager e LeafFallManager
 *   possano potarle, animarle e smaltirle una per una in sicurezza.
 */
function addFoliageCluster(parent, tipPosition, branchLength, greenLeaves) {
  const leafCount = 10 + Math.floor(Math.random() * 4);
  const spreadXZ = Math.max(0.036, branchLength * 0.62);
  const spreadY = Math.max(0.018, branchLength * 0.28);

  for (let i = 0; i < leafCount; i++) {
    const isDry = Math.random() < 0.11;
    const isInner = i < leafCount * 0.35;

    const angle = (i / leafCount) * Math.PI * 2 + randRange(-0.38, 0.38);
    const radial = (isInner ? randRange(0.08, 0.45) : randRange(0.35, 1.0)) * spreadXZ;
    const px = tipPosition.x + Math.cos(angle) * radial;
    const py = tipPosition.y + (isInner ? randRange(0.25, 1.0) : randRange(-0.18, 0.65)) * spreadY;
    const pz = tipPosition.z + Math.sin(angle) * radial;

    // La lamina si apre naturalmente verso l'esterno rispetto al centro del palco
    const yaw = Math.atan2(Math.cos(angle), Math.sin(angle)) + randRange(-0.45, 0.45);
    const pitch = isInner ? randRange(-0.55, -0.05) : randRange(-0.15, 0.42);
    const roll = randRange(-0.45, 0.45);

    if (isDry) {
      const dryScale = randRange(0.75, 1.15);
      const color = new THREE.Color().setHSL(
        0.07 + Math.random() * 0.06,
        0.56 + Math.random() * 0.16,
        0.34 + Math.random() * 0.14
      );

      // Ogni foglia secca possiede geometria e materiale propri: LeafFallManager
      // chiama disposeGraph(leaf) quando termina la caduta della singola foglia.
      const leafGeometry = createBotanicalLeafGeometry({ curled: true });
      const leafMaterial = createDryLeafMaterial(color);
      const leaf = new THREE.Mesh(leafGeometry, leafMaterial);

      leaf.position.set(px, py, pz);
      leaf.rotation.order = 'YXZ';
      leaf.rotation.set(pitch + randRange(-0.25, 0.25), yaw, roll);
      leaf.scale.setScalar(dryScale);
      leaf.castShadow = true;

      leaf.userData = {
        kind: 'leaf',
        isDry: true,
        interactable: true,
        interactionRadius: 0.035,
        attachToHand: true,
        physicalGrab: false,
      };

      parent.add(leaf);
    } else {
      const scaleLen = (isInner ? randRange(0.68, 0.96) : randRange(0.84, 1.24));
      const scaleWid = scaleLen * randRange(0.86, 1.14);
      const color = new THREE.Color().setHSL(
        0.26 + Math.random() * 0.08,
        0.44 + Math.random() * 0.20,
        (isInner ? 0.31 : 0.24) + Math.random() * 0.14
      );

      greenLeaves.push({
        x: px,
        y: py,
        z: pz,
        pitch,
        yaw,
        roll,
        sx: scaleWid,
        sy: scaleLen,
        sz: scaleLen,
        color,
      });
    }
  }
}

/**
 * Costruisce l'InstancedMesh unico per tutta la chioma verde del bonsai.
 */
function buildInstancedGreenFoliage(greenLeaves) {
  const leafGeometry = createBotanicalLeafGeometry({ curled: false });
  const leafMaterial = createGreenFoliageMaterial();
  const instanced = new THREE.InstancedMesh(leafGeometry, leafMaterial, greenLeaves.length);
  instanced.castShadow = true;
  instanced.receiveShadow = true;
  instanced.userData = { kind: 'foliage_instanced' };

  const dummy = new THREE.Object3D();
  dummy.rotation.order = 'YXZ';

  for (let i = 0; i < greenLeaves.length; i++) {
    const lf = greenLeaves[i];
    dummy.position.set(lf.x, lf.y, lf.z);
    dummy.rotation.set(lf.pitch, lf.yaw, lf.roll);
    dummy.scale.set(lf.sx, lf.sy, lf.sz);
    dummy.updateMatrix();
    instanced.setMatrixAt(i, dummy.matrix);
    instanced.setColorAt(i, lf.color);
  }

  instanced.instanceMatrix.needsUpdate = true;
  if (instanced.instanceColor) instanced.instanceColor.needsUpdate = true;
  return instanced;
}

/**
 * Costruisce un ramo curvo scolpito (e i suoi sotto-rami ricorsivi fino a `depth`)
 * con innesto leggermente affondato nel ramo genitore per giunzioni solide e pulite.
 */
function addSculptedBranch({
  parent,
  origin,
  direction,
  length,
  baseRadius,
  depth,
  barkMaterial,
  barkColorFn,
  greenLeaves,
  isPrimary = false,
}) {
  const dir = direction.clone().normalize();
  const horiz = new THREE.Vector3(dir.x, 0, dir.z);
  if (horiz.lengthSq() < 1e-4) horiz.set(1, 0, 0);
  horiz.normalize();
  const lateral = new THREE.Vector3(-horiz.z, 0, horiz.x);
  const sweepSign = Math.random() < 0.5 ? 1 : -1;

  // Innesto interno al genitore per evitare stacchi visivi
  const embeddedStart = origin.clone().addScaledVector(dir, -baseRadius * 0.65);

  const mid1 = origin
    .clone()
    .addScaledVector(dir, length * 0.38)
    .addScaledVector(lateral, length * randRange(0.08, 0.16) * sweepSign)
    .addScaledVector(UP_AXIS, length * (isPrimary ? randRange(-0.02, 0.06) : randRange(0.02, 0.10)));

  const mid2 = origin
    .clone()
    .addScaledVector(dir, length * 0.74)
    .addScaledVector(lateral, length * randRange(0.02, 0.10) * sweepSign)
    .addScaledVector(UP_AXIS, length * randRange(0.04, 0.14));

  const tip = origin
    .clone()
    .addScaledVector(dir, length)
    .addScaledVector(lateral, -length * randRange(0.02, 0.08) * sweepSign)
    .addScaledVector(UP_AXIS, length * randRange(0.10, 0.22));

  const curve = new THREE.CatmullRomCurve3(
    sanitizeControlPoints([embeddedStart, origin, mid1, mid2, tip]),
    false,
    'centripetal',
    0.5
  );

  const tipRadius = Math.max(0.0022, baseRadius * (isPrimary ? 0.48 : 0.52));
  const radiusFn = (t) => {
    const collarSwell = 1.0 + (isPrimary ? 0.25 : 0.16) * Math.pow(Math.max(0, 1 - t * 4.0), 2.0);
    return THREE.MathUtils.lerp(baseRadius, tipRadius, Math.pow(t, 0.85)) * collarSwell;
  };

  const geometry = createSculptedTubeGeometry({
    curve,
    tubularSegments: isPrimary ? 11 : depth > 1 ? 7 : 5,
    radialSegments: isPrimary ? 8 : 6,
    radiusFn,
    profileFn: createBarkProfileFn({
      fluteCount: isPrimary ? 4 : 3,
      fissureCount: isPrimary ? 6 : 4,
      fluteAmp: isPrimary ? 0.10 : 0.07,
      fissureAmp: isPrimary ? 0.09 : 0.06,
      eccentricity: isPrimary ? 0.08 : 0.05,
      barkTwistRadians: sweepSign * Math.PI * (isPrimary ? 0.8 : 0.45),
      knots: isPrimary ? generateRandomKnots(2, 0.22, 0.78) : [],
    }),
    colorFn: barkColorFn,
    uvVScale: 1.7,
    capStart: true,
    capEnd: true,
  });

  parent.add(createWoodMesh(geometry, barkMaterial, 'branch'));

  if (depth <= 1) {
    addFoliageCluster(parent, tip, length, greenLeaves);
    return;
  }

  // Ramificazione a ventaglio orizzontale tipica dei palchi del bonsai
  const childCount = isPrimary ? 3 : 2;
  const endTangent = curve.getTangentAt(1).normalize();
  const baseHoriz = new THREE.Vector3(endTangent.x, 0, endTangent.z);
  if (baseHoriz.lengthSq() < 1e-4) baseHoriz.copy(horiz);
  baseHoriz.normalize();
  const baseYaw = Math.atan2(baseHoriz.z, baseHoriz.x);

  for (let i = 0; i < childCount; i++) {
    const attachT = isPrimary
      ? THREE.MathUtils.lerp(0.62, 0.96, i / Math.max(1, childCount - 1))
      : i === 0
        ? randRange(0.70, 0.84)
        : 0.96;

    const attachPos = curve.getPointAt(attachT);
    const parentR = radiusFn(attachT);
    const spreadSign = i % 2 === 0 ? 1 : -1;
    const yawOffset =
      i === childCount - 1
        ? randRange(-0.35, 0.35)
        : spreadSign * randRange(0.50, 0.92);

    const childYaw = baseYaw + yawOffset;
    const pitch = randRange(0.18, 0.46);
    const childDir = new THREE.Vector3(
      Math.cos(childYaw) * Math.cos(pitch),
      Math.sin(pitch),
      Math.sin(childYaw) * Math.cos(pitch)
    );

    addSculptedBranch({
      parent,
      origin: attachPos,
      direction: childDir,
      length: length * randRange(0.56, 0.72),
      baseRadius: Math.max(0.0028, parentR * randRange(0.66, 0.80)),
      depth: depth - 1,
      barkMaterial,
      barkColorFn,
      greenLeaves,
      isPrimary: false,
    });
  }
}

/**
 * Popola con rami secondari/terziari e palchi fogliari la porzione distale di
 * un ramo primario nato direttamente dal prolungamento di un fusto intrecciato.
 */
function populateStrandBough(parent, strand, boughLength, branchDepth, barkMaterial, barkColorFn, greenLeaves) {
  const startT = THREE.MathUtils.lerp(strand.boughSplitT, 1.0, 0.42);
  const boughDir = strand.boughDirection;
  const baseYaw = Math.atan2(boughDir.z, boughDir.x);

  const slots = [
    { t: startT, yawOffset: randRange(0.55, 0.88), lenFactor: 0.56 },
    { t: THREE.MathUtils.lerp(strand.boughSplitT, 1.0, 0.72), yawOffset: -randRange(0.55, 0.88), lenFactor: 0.52 },
    { t: 0.97, yawOffset: randRange(-0.28, 0.28), lenFactor: 0.48 },
  ];

  const subDepth = Math.max(1, branchDepth - 1);

  for (const slot of slots) {
    const attachPos = strand.curve.getPointAt(slot.t);
    const parentR = strand.radiusFn(slot.t);
    const childYaw = baseYaw + slot.yawOffset;
    const pitch = randRange(0.16, 0.40);
    const childDir = new THREE.Vector3(
      Math.cos(childYaw) * Math.cos(pitch),
      Math.sin(pitch),
      Math.sin(childYaw) * Math.cos(pitch)
    );

    if (branchDepth <= 1) {
      addFoliageCluster(parent, attachPos, boughLength * 0.55, greenLeaves);
    } else {
      addSculptedBranch({
        parent,
        origin: attachPos,
        direction: childDir,
        length: boughLength * slot.lenFactor,
        baseRadius: Math.max(0.0032, parentR * randRange(0.70, 0.84)),
        depth: subDepth,
        barkMaterial,
        barkColorFn,
        greenLeaves,
        isPrimary: false,
      });
    }
  }
}

// ============================================================================
// API PUBBLICA: CREAZIONE, SERIALIZZAZIONE, DESERIALIZZAZIONE, DISPOSAL
// ============================================================================

/**
 * Genera un bonsai procedurale completo con tronco scultoreo spesso, nodoso e
 * intrecciato, nebari superficiale marcato e chioma stratificata.
 *
 * @param {Object} [options]
 * @param {number} [options.trunkHeight=0.34] Altezza del tronco principale in metri.
 * @param {number} [options.trunkRadius=0.048] Raggio effettivo della base del tronco sopra il nebari.
 * @param {number} [options.branchDepth=3] Profondità ricorsiva dei rami secondari/terziari.
 * @returns {THREE.Group}
 */
export function createBonsai({
  trunkHeight = DEFAULT_TRUNK_HEIGHT,
  trunkRadius = DEFAULT_TRUNK_RADIUS,
  branchDepth = DEFAULT_BRANCH_DEPTH,
} = {}) {
  const bonsaiGroup = new THREE.Group();
  const barkMaterial = createBarkMaterial({ vertexColors: true });
  const greenLeaves = [];
  const branchColorFn = createWoodColorFn({
    soilDarkening: 0.14,
    fissureContrast: 0.30,
    innerOcclusion: 0.0,
  });

  // 1. Spina dorsale 3D a S (Moyogi)
  const master = createMasterSpine(trunkHeight);

  // 2. Cuore basale massiccio con contrafforti (fonde l'intreccio al piede)
  bonsaiGroup.add(buildBasalCoreMesh(master, trunkRadius, barkMaterial));

  // 3. Quattro fusti/vene legnose spesse che si avvolgono, si fondono e si aprono nei rami primari
  const basePhase0 = randRange(-0.25, 0.25);
  const phase1 = basePhase0 + (Math.PI * 2) / 3 + randRange(-0.22, 0.22);
  const phase2 = basePhase0 + (Math.PI * 4) / 3 + randRange(-0.22, 0.22);
  const phase3 = basePhase0 + Math.PI + randRange(-0.28, 0.28);

  // Fusto 0: tronco maestro fino all'apice
  const leaderStrand = buildIntertwinedStrand({
    master,
    trunkRadius,
    trunkHeight,
    barkMaterial,
    phaseAtBase: basePhase0,
    tEnd: 1.0,
    twistTurns: randRange(0.95, 1.25),
    baseRadiusRatio: 0.58,
    tipRadiusRatio: 0.24,
    baseFlare: 0.55,
    orbitRatio: 0.26,
    orbitEndScale: 0.42,
    tubularSegments: 26,
    radialSegments: 12,
  });
  bonsaiGroup.add(leaderStrand.mesh);

  // Fusto 1: co-dominante intrecciato -> sfocia nel ramo primario medio-alto (ninoeda)
  const bough2Dir = master.fwd
    .clone()
    .negate()
    .addScaledVector(master.side, randRange(-0.35, 0.45))
    .normalize();
  const bough2Length = trunkHeight * randRange(0.46, 0.58);
  const upperBoughStrand = buildIntertwinedStrand({
    master,
    trunkRadius,
    trunkHeight,
    barkMaterial,
    phaseAtBase: phase1,
    tEnd: randRange(0.66, 0.76),
    twistTurns: randRange(0.90, 1.20),
    baseRadiusRatio: 0.50,
    midRadiusRatio: 0.28,
    tipRadiusRatio: 0.13,
    baseFlare: 0.52,
    orbitRatio: 0.34,
    orbitEndScale: 0.65,
    boughConfig: {
      direction: bough2Dir,
      length: bough2Length,
      lift: trunkHeight * randRange(0.06, 0.13),
    },
    tubularSegments: 24,
    radialSegments: 10,
  });
  bonsaiGroup.add(upperBoughStrand.mesh);

  // Fusto 2: avvolto inferiore -> sfocia nel ramo primario basso (ichinoeda) sul lato opposto
  const bough1Dir = master.fwd
    .clone()
    .addScaledVector(master.side, randRange(-0.45, 0.35))
    .normalize();
  const bough1Length = trunkHeight * randRange(0.50, 0.64);
  const lowerBoughStrand = buildIntertwinedStrand({
    master,
    trunkRadius,
    trunkHeight,
    barkMaterial,
    phaseAtBase: phase2,
    tEnd: randRange(0.44, 0.55),
    twistTurns: randRange(0.78, 1.05),
    baseRadiusRatio: 0.44,
    midRadiusRatio: 0.27,
    tipRadiusRatio: 0.12,
    baseFlare: 0.54,
    orbitRatio: 0.35,
    orbitEndScale: 0.72,
    boughConfig: {
      direction: bough1Dir,
      length: bough1Length,
      lift: trunkHeight * randRange(0.03, 0.10),
    },
    tubularSegments: 22,
    radialSegments: 10,
  });
  bonsaiGroup.add(lowerBoughStrand.mesh);

  // Fusto 3: vena scultorea avvolta a spirale più rapida che si rifonde nel tronco
  const wrappingVein = buildIntertwinedStrand({
    master,
    trunkRadius,
    trunkHeight,
    barkMaterial,
    phaseAtBase: phase3,
    tEnd: randRange(0.58, 0.74),
    twistTurns: randRange(1.20, 1.50),
    baseRadiusRatio: 0.34,
    tipRadiusRatio: 0.13,
    baseFlare: 0.58,
    orbitRatio: 0.43,
    orbitEndScale: 0.58,
    fuseIntoCoreAtEnd: true,
    tubularSegments: 18,
    radialSegments: 8,
  });
  bonsaiGroup.add(wrappingVein.mesh);

  // 4. Nebari marcato: radici superficiali allineate ai 4 fusti + contrafforti secondari
  const baseFrame0 = master.sampleFrame(0);
  const strandWorldAngles = [basePhase0, phase1, phase2, phase3].map((localAngle) => {
    const radial = baseFrame0.normal
      .clone()
      .multiplyScalar(Math.cos(localAngle))
      .addScaledVector(baseFrame0.binormal, Math.sin(localAngle));
    return Math.atan2(radial.z, radial.x);
  });
  buildNebariSystem(bonsaiGroup, strandWorldAngles, trunkRadius, barkMaterial);

  // 5. Popolamento dei due rami primari nati dai fusti intrecciati
  populateStrandBough(bonsaiGroup, lowerBoughStrand, bough1Length, branchDepth, barkMaterial, branchColorFn, greenLeaves);
  populateStrandBough(bonsaiGroup, upperBoughStrand, bough2Length, branchDepth, barkMaterial, branchColorFn, greenLeaves);

  // 6. Ramo di profondità posteriore (ushiroeda) per pienezza a 360°
  const backT = randRange(0.52, 0.64);
  const backOrigin = leaderStrand.curve.getPointAt(backT);
  const backDir = master.side
    .clone()
    .multiplyScalar(-master.twistDir)
    .addScaledVector(master.fwd, randRange(-0.3, 0.3))
    .addScaledVector(UP_AXIS, randRange(0.20, 0.36))
    .normalize();
  addSculptedBranch({
    parent: bonsaiGroup,
    origin: backOrigin,
    direction: backDir,
    length: trunkHeight * randRange(0.40, 0.50),
    baseRadius: Math.max(0.005, leaderStrand.radiusFn(backT) * 0.62),
    depth: Math.max(1, branchDepth - 1),
    barkMaterial,
    barkColorFn: branchColorFn,
    greenLeaves,
    isPrimary: true,
  });

  // 7. Palchi apicali / corona (jushin) che bilanciano il baricentro sopra il nebari
  const crownSubBranches = 3;
  for (let i = 0; i < crownSubBranches; i++) {
    const attachT = i === 0 ? randRange(0.84, 0.90) : randRange(0.95, 0.995);
    const crownOrigin = leaderStrand.curve.getPointAt(attachT);
    const crownYaw = master.baseYaw + (i * Math.PI * 2) / crownSubBranches + randRange(-0.35, 0.35);
    const pitch = i === 0 ? randRange(0.28, 0.45) : randRange(0.42, 0.72);
    const crownDir = new THREE.Vector3(
      Math.cos(crownYaw) * Math.cos(pitch),
      Math.sin(pitch),
      Math.sin(crownYaw) * Math.cos(pitch)
    );

    addSculptedBranch({
      parent: bonsaiGroup,
      origin: crownOrigin,
      direction: crownDir,
      length: trunkHeight * (i === 0 ? randRange(0.36, 0.44) : randRange(0.26, 0.36)),
      baseRadius: Math.max(0.0045, leaderStrand.radiusFn(attachT) * (i === 0 ? 0.66 : 0.72)),
      depth: Math.max(1, branchDepth - 1),
      barkMaterial,
      barkColorFn: branchColorFn,
      greenLeaves,
      isPrimary: i === 0,
    });
  }

  // 8. Unico InstancedMesh per tutta la chioma verde (1 draw call, ~150x meno oggetti in memoria)
  if (greenLeaves.length > 0) {
    bonsaiGroup.add(buildInstancedGreenFoliage(greenLeaves));
  }

  return bonsaiGroup;
}

/**
 * Libera in modo pulito geometrie e materiali di un bonsai (mantenendo intatte
 * le texture singleton condivise).
 */
export function disposeBonsai(bonsai) {
  disposeGraph(bonsai);
}

export function serializeBonsai(bonsai) {
  return serializeNode(bonsai);
}

function serializeNode(object) {
  const node = {
    position: object.position.toArray(),
    quaternion: object.quaternion.toArray(),
    children: object.children.map(serializeNode),
  };

  if (object.isMesh) {
    node.kind = object.userData.kind;
    if (object.userData.part) {
      node.part = object.userData.part;
    }

    if (node.kind === 'foliage_instanced' && object.isInstancedMesh) {
      node.count = object.count;
      node.matrices = Array.from(object.instanceMatrix.array);
      if (object.instanceColor) {
        node.instanceColors = Array.from(object.instanceColor.array);
      }
      return node;
    }

    if (node.kind === 'leaf') {
      node.color = object.material.color.getHex();
      node.isDry = !!object.userData.isDry;
      node.scale = object.scale.toArray();
      node.proceduralLeaf = true;
      return node;
    }

    const geom = object.geometry;
    node.positions = Array.from(geom.attributes.position.array);

    if (geom.index) {
      node.index = Array.from(geom.index.array);
      if (geom.attributes.normal) {
        node.normals = Array.from(geom.attributes.normal.array);
      }
    }

    if (geom.attributes.uv) {
      node.uvs = Array.from(geom.attributes.uv.array);
    }

    if (geom.attributes.color) {
      node.colors = Array.from(geom.attributes.color.array);
    }
  }

  return node;
}

export function deserializeBonsai(data) {
  // Materiali corteccia per-istanza (creati pigramente per evitare materiali inutilizzati)
  const barkMaterials = { plain: null, colored: null };
  const getBarkMaterial = (hasColors) => {
    const key = hasColors ? 'colored' : 'plain';
    if (!barkMaterials[key]) {
      barkMaterials[key] = createBarkMaterial({ vertexColors: hasColors });
    }
    return barkMaterials[key];
  };

  return deserializeNode(data, getBarkMaterial);
}

function deserializeNode(data, getBarkMaterial) {
  const object = data.kind ? createNodeMesh(data, getBarkMaterial) : new THREE.Group();

  object.position.fromArray(data.position);
  object.quaternion.fromArray(data.quaternion);
  if (Array.isArray(data.scale)) {
    object.scale.fromArray(data.scale);
  }
  data.children.forEach((childData) => object.add(deserializeNode(childData, getBarkMaterial)));

  return object;
}

function createNodeMesh(data, getBarkMaterial) {
  // 1. Chioma verde istanziata (1 draw call)
  if (data.kind === 'foliage_instanced') {
    const count = data.count || Math.floor((data.matrices?.length || 0) / 16);
    const leafGeometry = createBotanicalLeafGeometry({ curled: false });
    const leafMaterial = createGreenFoliageMaterial();
    const instanced = new THREE.InstancedMesh(leafGeometry, leafMaterial, count);
    instanced.castShadow = true;
    instanced.receiveShadow = true;
    instanced.userData = { kind: 'foliage_instanced' };

    if (data.matrices?.length) {
      instanced.instanceMatrix.array.set(data.matrices);
      instanced.instanceMatrix.needsUpdate = true;
    }
    if (data.instanceColors?.length) {
      const col = new THREE.Color();
      for (let i = 0; i < count; i++) {
        col.setRGB(
          data.instanceColors[i * 3],
          data.instanceColors[i * 3 + 1],
          data.instanceColors[i * 3 + 2]
        );
        instanced.setColorAt(i, col);
      }
      if (instanced.instanceColor) instanced.instanceColor.needsUpdate = true;
    }
    return instanced;
  }

  // 2. Foglia singola (nuova foglia secca arricciata oppure aggiornamento di vecchi salvataggi)
  if (data.kind === 'leaf') {
    const isDry = !!data.isDry;
    const geometry = createBotanicalLeafGeometry({ curled: isDry });

    const material = createDryLeafMaterial(data.color ?? (isDry ? 0x8b5a2b : 0x4b7832));
    const mesh = new THREE.Mesh(geometry, material);
    mesh.castShadow = true;
    mesh.userData = {
      kind: 'leaf',
      isDry,
      interactable: isDry,
      interactionRadius: 0.035,
      attachToHand: true,
      physicalGrab: false,
    };
    return mesh;
  }

  // 3. Geometrie lignee (tronco, nebari, rami)
  let geometry;

  if (data.index) {
    geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(data.positions, 3));
    geometry.setIndex(data.index);
    if (data.normals) {
      geometry.setAttribute('normal', new THREE.Float32BufferAttribute(data.normals, 3));
    } else {
      geometry.computeVertexNormals();
    }
  } else {
    geometry = geometryFromPositions(data.positions);
  }

  if (data.uvs) {
    geometry.setAttribute('uv', new THREE.Float32BufferAttribute(data.uvs, 2));
  } else {
    const uvs = [];
    for (let i = 0; i < data.positions.length; i += 3) {
      uvs.push(data.positions[i] * 5, data.positions[i + 1] * 5);
    }
    geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  }

  const hasVertexColors = Array.isArray(data.colors) && data.colors.length === data.positions.length;
  if (hasVertexColors) {
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(data.colors, 3));
  }

  const material = getBarkMaterial(hasVertexColors);
  const mesh = new THREE.Mesh(geometry, material);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  mesh.userData.kind = data.kind;
  if (data.part) {
    mesh.userData.part = data.part;
  }

  if (data.kind === 'branch') {
    mesh.userData.physics = {
      type: 'kinematicPositionBased',
      shape: 'convexHull',
    };
  }

  return mesh;
}
