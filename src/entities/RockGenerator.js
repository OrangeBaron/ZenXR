/**
 * Genera proceduralmente rocce di fiume zen levigate e scolpite per lo Stone
 * Balancing, deformando in modo deterministico (via SEED) una sfera geodetica
 * saldata con rumore 3D fBm multi-ottava, stratificazioni naturali, lievi piani
 * di appoggio e colonie organiche di muschio giapponese vellutato (koke).
 *
 * La serializzazione resta ultraleggera (solo seed + parametri + trasformazione)
 * e le texture matcap sono memorizzate in cache condivisa per evitare leak VRAM.
 */
import * as THREE from 'three';
import { createMatcapTexture } from '../utils/MatcapTextureFactory.js';
import { rockBaseTexture, mossBaseTexture } from '../utils/ProceduralTextureFactory.js';

// Cache singleton delle texture matcap (mai liberate da DisposeUtils)
const matcapCache = new Map();
function getCachedMatcap(colorHex) {
  let tex = matcapCache.get(colorHex);
  if (!tex) {
    tex = createMatcapTexture(colorHex);
    matcapCache.set(colorHex, tex);
  }
  return tex;
}

const MOSS_MATCAP = createMatcapTexture(0xd8e0c4);

// PRNG deterministico (Mulberry32)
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
 * Crea un generatore di rumore 3D morbido (value noise trilineare + fBm)
 * deterministico a partire da un seme intero.
 */
function createNoise3D(seed) {
  const s = seed >>> 0;

  function hash3(ix, iy, iz) {
    let h = Math.imul(ix, 374761393) ^ Math.imul(iy, 668265263) ^ Math.imul(iz, 2147483647) ^ s;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
  }

  function smoothstep(t) {
    return t * t * (3 - 2 * t);
  }

  function valueNoise(x, y, z) {
    const ix = Math.floor(x);
    const iy = Math.floor(y);
    const iz = Math.floor(z);
    const fx = smoothstep(x - ix);
    const fy = smoothstep(y - iy);
    const fz = smoothstep(z - iz);

    const n000 = hash3(ix, iy, iz);
    const n100 = hash3(ix + 1, iy, iz);
    const n010 = hash3(ix, iy + 1, iz);
    const n110 = hash3(ix + 1, iy + 1, iz);
    const n001 = hash3(ix, iy, iz + 1);
    const n101 = hash3(ix + 1, iy, iz + 1);
    const n011 = hash3(ix, iy + 1, iz + 1);
    const n111 = hash3(ix + 1, iy + 1, iz + 1);

    const nx00 = n000 + (n100 - n000) * fx;
    const nx10 = n010 + (n110 - n010) * fx;
    const nx01 = n001 + (n101 - n001) * fx;
    const nx11 = n011 + (n111 - n011) * fx;

    const nxy0 = nx00 + (nx10 - nx00) * fy;
    const nxy1 = nx01 + (nx11 - nx01) * fy;

    return (nxy0 + (nxy1 - nxy0) * fz) * 2 - 1; // [-1, 1]
  }

  return function fbm(x, y, z, octaves = 3) {
    let total = 0;
    let amp = 0.55;
    let freq = 1.0;
    let norm = 0;
    for (let o = 0; o < octaves; o++) {
      total += valueNoise(x * freq, y * freq, z * freq) * amp;
      norm += amp;
      amp *= 0.48;
      freq *= 2.08;
    }
    return total / norm;
  };
}

/**
 * Converte un IcosahedronGeometry non indicizzato in una BufferGeometry
 * indicizzata con vertici saldati, così da avere normali lisce e continue e
 * zero cuciture tra triangoli adiacenti.
 */
function buildWeldedGeodesicSphere(radius, detail) {
  const raw = new THREE.IcosahedronGeometry(radius, detail);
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
      positions.push(x, y, z);

      // Mappatura UV sferica morbida per il bumpMap della roccia
      const len = Math.hypot(x, y, z) || 1;
      const u = 0.5 + Math.atan2(z, x) / (Math.PI * 2);
      const v = 0.5 - Math.asin(THREE.MathUtils.clamp(y / len, -1, 1)) / Math.PI;
      uvs.push(u * 2.0, v * 2.0);
    }
    indices.push(idx);
  }

  raw.dispose();

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setIndex(indices);
  return geometry;
}

/**
 * Genera la geometria del tappeto di muschio vellutato conformato esattamente
 * sulla superficie della roccia: spessore 0 sul perimetro (transizione fusa
 * senza bordi rialzati) e cuscinetto soffice al centro della colonia.
 */
function buildConformalMossMesh(rockGeometry, mossWeights, fbm, radius, prng) {
  const srcPos = rockGeometry.attributes.position;
  const srcNorm = rockGeometry.attributes.normal;
  const srcIdx = rockGeometry.index;

  const vertRemap = new Map();
  const positions = [];
  const uvs = [];
  const colors = [];
  const indices = [];

  const maxThickness = THREE.MathUtils.clamp(radius * 0.048, 0.0011, 0.0022);
  const sampleSites = [];

  function addMossVertex(origIdx) {
    let mapped = vertRemap.get(origIdx);
    if (mapped !== undefined) return mapped;

    const w = mossWeights[origIdx];
    const px = srcPos.getX(origIdx);
    const py = srcPos.getY(origIdx);
    const pz = srcPos.getZ(origIdx);
    const nx = srcNorm.getX(origIdx);
    const ny = srcNorm.getY(origIdx);
    const nz = srcNorm.getZ(origIdx);

    // Profilo a cuscinetto soffice: nullo ai margini (w=0), gonfio e vellutato nel nucleo
    const smoothW = w * w * (3 - 2 * w);
    const microPuff = 0.78 + 0.42 * (0.5 + 0.5 * fbm(px * 95 + 11.3, py * 95 - 4.1, pz * 95 + 7.7, 2));
    // Piccolo offset positivo anche sul bordo minimo per evitare z-fighting, ma incassato se w=0
    const height = w > 0.001 ? smoothW * maxThickness * microPuff + 0.00018 : -0.00035;

    const ox = px + nx * height;
    const oy = py + ny * height;
    const oz = pz + nz * height;

    mapped = positions.length / 3;
    vertRemap.set(origIdx, mapped);
    positions.push(ox, oy, oz);

    // UV planari/triplanari leggere per la texture porosa del muschio
    uvs.push((ox + oz) * 28, (oy + ox * 0.5) * 28);

    // Gradiente botanico del koke giapponese: bordo umido scuro -> verde muschio ricco -> punte calde
    const patchTone = 0.5 + 0.5 * fbm(px * 65 - 3.2, py * 65 + 8.4, pz * 65 - 5.1, 2);
    const r = THREE.MathUtils.lerp(0.18, 0.46, smoothW * (0.65 + 0.35 * patchTone));
    const g = THREE.MathUtils.lerp(0.28, 0.62, smoothW * (0.70 + 0.30 * patchTone));
    const b = THREE.MathUtils.lerp(0.11, 0.22, smoothW * (0.60 + 0.40 * patchTone));
    colors.push(r, g, b);

    if (w > 0.46) {
      sampleSites.push({ ox, oy, oz, nx, ny, nz, w: smoothW });
    }

    return mapped;
  }

  for (let t = 0; t < srcIdx.count; t += 3) {
    const a = srcIdx.getX(t);
    const b = srcIdx.getX(t + 1);
    const c = srcIdx.getX(t + 2);

    // Includiamo solo triangoli toccati dalla colonia di muschio
    if (mossWeights[a] <= 0.01 && mossWeights[b] <= 0.01 && mossWeights[c] <= 0.01) {
      continue;
    }

    indices.push(addMossVertex(a), addMossVertex(b), addMossVertex(c));
  }

  if (indices.length === 0) return null;

  const mossGeometry = new THREE.BufferGeometry();
  mossGeometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  mossGeometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  mossGeometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  mossGeometry.setIndex(indices);
  mossGeometry.computeVertexNormals();

  const mossMaterial = new THREE.MeshMatcapMaterial({
    matcap: MOSS_MATCAP,
    map: mossBaseTexture,
    bumpMap: mossBaseTexture,
    bumpScale: 0.0045,
    vertexColors: true,
    flatShading: false,
  });

  const mossGroup = new THREE.Group();
  const blanketMesh = new THREE.Mesh(mossGeometry, mossMaterial);
  blanketMesh.castShadow = false;
  blanketMesh.receiveShadow = true;
  mossGroup.add(blanketMesh);

  // Strato B: micro-ciuffi vellutati finissimi concentrati SOLO nel cuore del cuscinetto
  const tuftCount = Math.min(sampleSites.length, Math.max(8, Math.floor(sampleSites.length * 0.65)));
  if (tuftCount > 0) {
    const tuftGeo = new THREE.IcosahedronGeometry(0.0011, 1);
    tuftGeo.scale(1.25, 0.55, 1.25);

    const tuftMat = new THREE.MeshMatcapMaterial({
      matcap: MOSS_MATCAP,
      map: mossBaseTexture,
      flatShading: false,
    });

    const instancedTufts = new THREE.InstancedMesh(tuftGeo, tuftMat, tuftCount);
    instancedTufts.receiveShadow = true;
    instancedTufts.castShadow = false;

    const dummy = new THREE.Object3D();
    const pos = new THREE.Vector3();
    const norm = new THREE.Vector3();
    const up = new THREE.Vector3(0, 1, 0);
    const quat = new THREE.Quaternion();
    const tint = new THREE.Color();

    for (let i = 0; i < tuftCount; i++) {
      const site = sampleSites[Math.floor(prng() * sampleSites.length)];
      pos.set(site.ox, site.oy, site.oz);
      norm.set(site.nx, site.ny, site.nz).normalize();

      // Leggero jitter tangenziale per evitare allineamento ai vertici della griglia
      dummy.position.copy(pos).addScaledVector(norm, -0.00025);
      quat.setFromUnitVectors(up, norm);
      dummy.quaternion.copy(quat);
      dummy.rotateY(prng() * Math.PI * 2);

      const scaleXY = (0.75 + prng() * 0.85) * (0.65 + 0.5 * site.w) * (radius / 0.032);
      const scaleY = (0.65 + prng() * 0.75) * (0.6 + 0.6 * site.w);
      dummy.scale.set(
        THREE.MathUtils.clamp(scaleXY, 0.55, 1.65),
        THREE.MathUtils.clamp(scaleY, 0.45, 1.35),
        THREE.MathUtils.clamp(scaleXY, 0.55, 1.65)
      );
      dummy.updateMatrix();
      instancedTufts.setMatrixAt(i, dummy.matrix);

      // Variazione naturale verde muschio / oliva vellutato
      tint.setHSL(
        0.21 + prng() * 0.06,
        0.38 + prng() * 0.16,
        0.30 + prng() * 0.16 + site.w * 0.06
      );
      instancedTufts.setColorAt(i, tint);
    }

    instancedTufts.instanceMatrix.needsUpdate = true;
    if (instancedTufts.instanceColor) instancedTufts.instanceColor.needsUpdate = true;
    mossGroup.add(instancedTufts);
  }

  return mossGroup;
}

/**
 * Crea una roccia di fiume zen procedurale levigata, organica e adatta allo
 * Stone Balancing, con eventuali colonie naturali di muschio vellutato.
 */
export function createRock({
  radius = 0.05,
  detail = 3,
  noiseStrength = 0.32,
  color = 0x8d8d86,
  seed = Math.floor(Math.random() * 0xffffffff),
} = {}) {
  const prng = createPRNG(seed);
  const fbm = createNoise3D(seed ^ 0x9e3779b9);

  // Almeno dettaglio 3 (642 vertici saldati, 1280 triangoli) per curve levigate mai squadrate
  const effectiveDetail = Math.max(3, detail);
  const geometry = buildWeldedGeodesicSphere(radius, effectiveDetail);

  // Archetipo naturale della pietra da bilanciamento:
  // 0 = ciottolo piatto da equilibrio (hiragata), 1 = sasso di fiume arrotondato (maru-ishi), 2 = pietra stratificata
  const archRoll = prng();
  const archetype = archRoll < 0.50 ? 0 : archRoll < 0.80 ? 1 : 2;

  let sx, sy, sz;
  if (archetype === 0) {
    // Ciottolo piatto ideale per impilare torri zen
    sx = 1.05 + prng() * 0.34;
    sy = 0.44 + prng() * 0.22;
    sz = 0.90 + prng() * 0.32;
  } else if (archetype === 1) {
    // Sasso di fiume pieno e levigato
    sx = 0.95 + prng() * 0.32;
    sy = 0.64 + prng() * 0.22;
    sz = 0.88 + prng() * 0.30;
  } else {
    // Roccia fluviale leggermente sfaccettata con piani di clivaggio smussati
    sx = 0.92 + prng() * 0.36;
    sy = 0.58 + prng() * 0.28;
    sz = 0.82 + prng() * 0.34;
  }

  // Direzione degli strati minerali sedimentari
  const strataAxis = new THREE.Vector3(prng() - 0.5, 0.7 + prng() * 0.6, prng() - 0.5).normalize();
  const strataPhase = prng() * Math.PI * 2;
  const strataFreq = 5.5 + prng() * 4.5;

  // Eventuali piani naturali smussati per l'archetipo stratificato (mai spigoli vivi da cubo)
  const planes = [];
  if (archetype === 2) {
    const planeCount = 3 + Math.floor(prng() * 2);
    for (let p = 0; p < planeCount; p++) {
      const n = new THREE.Vector3(prng() - 0.5, (prng() - 0.5) * 1.2, prng() - 0.5).normalize();
      planes.push({ normal: n, dist: 0.78 + prng() * 0.18 });
    }
  }

  // Direzione "alto" locale su cui crescono le colonie naturali di muschio
  const mossUp = new THREE.Vector3((prng() - 0.5) * 0.5, 1.0, (prng() - 0.5) * 0.5).normalize();
  const hasMoss = prng() > 0.18;
  const patchCount = hasMoss ? 1 + (prng() > 0.48 ? 1 : 0) : 0;
  const mossPatches = [];
  for (let p = 0; p < patchCount; p++) {
    const center = mossUp
      .clone()
      .add(new THREE.Vector3((prng() - 0.5) * 0.95, (prng() - 0.35) * 0.45, (prng() - 0.5) * 0.95))
      .normalize();
    mossPatches.push({
      center,
      // Raggio angolare della colonia (coseno minimo)
      minDot: 0.54 + prng() * 0.24,
      strength: 0.75 + prng() * 0.35,
    });
  }

  const posAttr = geometry.attributes.position;
  const colors = new Float32Array(posAttr.count * 3);
  const mossWeights = new Float32Array(posAttr.count);

  const dir = new THREE.Vector3();
  const effNoise = THREE.MathUtils.clamp(noiseStrength, 0.16, 0.45);
  const seedOffX = prng() * 17.0;
  const seedOffY = prng() * 17.0;
  const seedOffZ = prng() * 17.0;
  const maxFlatY = radius * sy * (archetype === 0 ? 0.84 : 0.91);

  // Funzione condivisa di deformazione (usata sia per la mesh visiva dettagliata
  // sia per il convexHull fisico semplificato a 42 vertici a facce d'appoggio stabili)
  function deformDir(d) {
    const macro = fbm(d.x * 1.45 + seedOffX, d.y * 1.45 + seedOffY, d.z * 1.45 + seedOffZ, 3);
    const meso = fbm(d.x * 3.2 - seedOffZ, d.y * 3.2 + seedOffX, d.z * 3.2 - seedOffY, 2);
    const strataVal = Math.sin(d.dot(strataAxis) * strataFreq + strataPhase + macro * 1.6);

    let rScale = 1.0 + macro * (effNoise * 0.56) + meso * (effNoise * 0.20) + strataVal * 0.018;

    for (let p = 0; p < planes.length; p++) {
      const proj = d.dot(planes[p].normal);
      if (proj > planes[p].dist) {
        const excess = proj - planes[p].dist;
        rScale -= excess * excess * 0.42;
      }
    }

    rScale = THREE.MathUtils.clamp(rScale, 0.72, 1.30);

    const x = d.x * radius * rScale * sx;
    let y = d.y * radius * rScale * sy;
    const z = d.z * radius * rScale * sz;

    // Morbido appiattimento delle facce d'appoggio (top/bottom) sui ciottoli da bilanciamento
    if (Math.abs(y) > maxFlatY) {
      const sign = Math.sign(y);
      const excess = Math.abs(y) - maxFlatY;
      y = sign * (maxFlatY + excess * 0.36);
    }

    return { x, y, z, macro, meso, strataVal };
  }

  for (let i = 0; i < posAttr.count; i++) {
    dir.fromBufferAttribute(posAttr, i).divideScalar(radius);

    const { x, y, z, macro, meso, strataVal } = deformDir(dir);
    posAttr.setXYZ(i, x, y, z);

    // 4. Calcolo colonia organica di muschio (koke) guidata da rumore 3D coerente
    let mossW = 0;
    if (mossPatches.length > 0) {
      const edgeNoise = fbm(dir.x * 4.4 + seedOffY, dir.y * 4.4 - seedOffX, dir.z * 4.4 + seedOffZ, 3);
      for (let p = 0; p < mossPatches.length; p++) {
        const patch = mossPatches[p];
        const align = dir.dot(patch.center) + edgeNoise * 0.22;
        if (align > patch.minDot) {
          const w = THREE.MathUtils.clamp((align - patch.minDot) / (1.0 - patch.minDot), 0, 1);
          mossW = Math.max(mossW, w * patch.strength);
        }
      }
    }
    mossWeights[i] = THREE.MathUtils.clamp(mossW, 0, 1);

    // 5. Colorazione minerale naturale per vertice: venature sedimentarie + ombre nei solchi + Alone umido sotto il muschio
    const grain = fbm(dir.x * 8.5 + seedOffZ, dir.y * 8.5 + seedOffY, dir.z * 8.5 - seedOffX, 2);
    const reliefShade = THREE.MathUtils.clamp(0.95 + macro * 0.12 + meso * 0.08 + strataVal * 0.06 + grain * 0.05, 0.76, 1.12);

    // Alone leggermente umido e muschioso lungo il bordo della colonia così il muschio si fonde nella pietra
    const stain = THREE.MathUtils.clamp(mossWeights[i] * 1.6, 0, 1);
    const baseR = reliefShade * (1.0 - stain * 0.26);
    const baseG = reliefShade * (1.0 - stain * 0.12);
    const baseB = reliefShade * (1.0 - stain * 0.30);

    colors[i * 3] = baseR;
    colors[i * 3 + 1] = baseG;
    colors[i * 3 + 2] = baseB;
  }

  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geometry.computeVertexNormals();

  // Collider convexHull semplificato a 42 vertici (stessa forma + facce d'appoggio
  // più ampie: elimina il tremolio da micro-faccette e velocizza Rapier ~15x)
  const hullGeo = buildWeldedGeodesicSphere(1.0, 1);
  const hullPos = hullGeo.attributes.position;
  const hullPoints = new Float32Array(hullPos.count * 3);
  for (let i = 0; i < hullPos.count; i++) {
    dir.fromBufferAttribute(hullPos, i).normalize();
    const p = deformDir(dir);
    hullPoints[i * 3] = p.x;
    hullPoints[i * 3 + 1] = p.y;
    hullPoints[i * 3 + 2] = p.z;
  }
  hullGeo.dispose();

  const material = new THREE.MeshMatcapMaterial({
    matcap: getCachedMatcap(color),
    map: rockBaseTexture,
    bumpMap: rockBaseTexture,
    bumpScale: 0.0055,
    vertexColors: true,
    flatShading: false,
  });

  const mesh = new THREE.Mesh(geometry, material);
  mesh.receiveShadow = true;
  mesh.castShadow = true;

  // Parametri costruttivi e contratti di interazione/fisica
  mesh.userData = {
    kind: 'rock',
    seed,
    radius,
    detail,
    noiseStrength,
    color,
    interactable: true,
    interactionRadius: 0.08,
    attachToHand: false,
    physicalGrab: true,
    physics: {
      type: 'dynamic',
      shape: 'convexHull',
      hullPoints,
      density: 3000.0,
      friction: 0.85,
      restitution: 0.0,
      linearDamping: 0.6,
      angularDamping: 0.65,
      ccdEnabled: true,
      // Membro bit 0 (0x0001), collide con tutto tranne bit 3 (0x0008 = piano stop solo-rastrello)
      collisionGroups: 0x0001FFF7,
    },
  };

  // Muschio vellutato conformato + micro-ciuffi soffici
  const mossGroup = buildConformalMossMesh(geometry, mossWeights, fbm, radius, prng);
  if (mossGroup) {
    mesh.add(mossGroup);
  }

  return mesh;
}

/**
 * Salva lo stato della roccia in modo ultraleggero.
 */
export function serializeRock(rock) {
  return {
    seed: rock.userData.seed,
    radius: rock.userData.radius,
    detail: rock.userData.detail,
    noiseStrength: rock.userData.noiseStrength,
    color: rock.userData.color,
    position: rock.position.toArray(),
    rotation: rock.rotation.toArray().slice(0, 3),
  };
}

/**
 * Ripristina una roccia ricreandola esattamente uguale grazie al seed.
 */
export function deserializeRock(data) {
  const mesh = createRock({
    seed: data.seed,
    radius: data.radius,
    detail: data.detail,
    noiseStrength: data.noiseStrength,
    color: data.color,
  });

  mesh.position.fromArray(data.position);
  mesh.rotation.set(data.rotation[0], data.rotation[1], data.rotation[2]);

  return mesh;
}
