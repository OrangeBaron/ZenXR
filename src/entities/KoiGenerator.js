/**
 * Responsabilità unica (SRP): generare proceduralmente le carpe Koi low-poly
 * (adattate fedelmente dal prototipo in `misc/test-carpe.html`), scegliere
 * casualmente le varietà tra le 4 palette disponibili, serializzarle per
 * `SaveSystem` e aggiornare l'animazione articolata di corpo e pinne.
 *
 * Modello orientato lungo +Z (muso verso +Z, coda verso -Z, dorso verso +Y)
 * con 8 segmenti articolati gerarchicamente e pinne pettorali indipendenti.
 */
import * as THREE from 'three';

export const DEFAULT_KOI_COUNT = 3;

// Scala compatta (~6.5–7.7 cm totali sul modello grezzo da ~3.03 unità)
// per nuotare con ampia agilità e grazia nel laghetto zen (~65×45 cm).
export const KOI_MIN_SCALE = 0.0215;
export const KOI_MAX_SCALE = 0.0255;

// ============================================================================
// PALETTE DELLE 4 VARIETÀ KOI (da misc/test-carpe.html)
// ============================================================================
export const KOI_PALETTES = {
  kohaku: {
    name: 'Kohaku',
    base: 0xf8f9fa,
    primary: 0xe63946,
    secondary: 0xe63946,
    fin: 0xfdfdfd,
    barbel: 0xf4a261,
    // Pattern per ciascun segmento del corpo (0 = testa -> 7 = base coda)
    segments: ['primary', 'base', 'primary', 'primary', 'base', 'primary', 'base', 'base'],
  },
  ogon: {
    name: 'Ogon',
    base: 0xffd166,
    primary: 0xf4a261,
    secondary: 0xfbbf24,
    fin: 0xffe599,
    barbel: 0xe9c46a,
    segments: ['base', 'primary', 'base', 'secondary', 'base', 'primary', 'base', 'secondary'],
  },
  sanke: {
    name: 'Sanke',
    base: 0xf8f9fa,
    primary: 0xd62828,
    secondary: 0x1d232a,
    fin: 0xf1f5f9,
    barbel: 0xd62828,
    segments: ['primary', 'base', 'secondary', 'primary', 'base', 'secondary', 'primary', 'base'],
  },
  showa: {
    name: 'Showa',
    base: 0x1f2933,
    primary: 0xd62828,
    secondary: 0xf8f9fa,
    fin: 0x2f3640,
    barbel: 0xd62828,
    segments: ['base', 'primary', 'base', 'secondary', 'primary', 'base', 'secondary', 'base'],
  },
};

export const KOI_VARIANT_KEYS = Object.keys(KOI_PALETTES);

// Profilo anatomico della Koi (raggio X larghezza, Y altezza, lunghezza segmento)
const BODY_PROFILE = [
  { rX: 0.24, rY: 0.26, len: 0.36 }, // 0: Testa / Muso
  { rX: 0.34, rY: 0.36, len: 0.40 }, // 1: Spalle / Branchie
  { rX: 0.38, rY: 0.40, len: 0.44 }, // 2: Torace (più ampio)
  { rX: 0.34, rY: 0.36, len: 0.42 }, // 3: Addome
  { rX: 0.26, rY: 0.29, len: 0.38 }, // 4: Corpo posteriore
  { rX: 0.18, rY: 0.22, len: 0.34 }, // 5: Peduncolo caudale A
  { rX: 0.11, rY: 0.16, len: 0.30 }, // 6: Peduncolo caudale B
  { rX: 0.07, rY: 0.12, len: 0.24 }, // 7: Attacco coda
];

/**
 * Estrae `count` configurazioni casuali scegliendo indipendentemente tra le 4
 * varietà (duplicati ammessi) con leggere variazioni naturali di taglia.
 * @param {number} [count=DEFAULT_KOI_COUNT]
 * @returns {Array<{ variant: string, scale: number }>}
 */
export function createRandomKoiConfigs(count = DEFAULT_KOI_COUNT) {
  const configs = [];
  for (let i = 0; i < count; i++) {
    const variant = KOI_VARIANT_KEYS[Math.floor(Math.random() * KOI_VARIANT_KEYS.length)];
    const scale = THREE.MathUtils.lerp(KOI_MIN_SCALE, KOI_MAX_SCALE, Math.random());
    configs.push({ variant, scale });
  }
  return configs;
}

/**
 * Costruisce una singola carpa Koi low-poly articolata a 8 segmenti.
 * I materiali identici vengono deduplicati all'interno del pesce per ridurre
 * allocazioni GPU pur restando pienamente compatibili con `DisposeUtils`.
 *
 * @param {Object} [options]
 * @param {string} [options.variant='kohaku'] Chiave in `KOI_PALETTES`.
 * @param {number} [options.scale=0.0235] Scala metrica del modello.
 * @returns {THREE.Group}
 */
export function createKoiCarp({ variant = 'kohaku', scale = 0.0235 } = {}) {
  const variantKey = KOI_PALETTES[variant] ? variant : 'kohaku';
  const palette = KOI_PALETTES[variantKey];

  const koiRoot = new THREE.Group();
  koiRoot.name = `Koi_${palette.name}`;
  koiRoot.scale.setScalar(scale);

  const materialCache = new Map();
  const materials = [];
  const segments = [];

  const makeMat = (color, opts = {}) => {
    const roughness = opts.roughness ?? 0.45;
    const metalness = opts.metalness ?? 0.06;
    const side = opts.side ?? THREE.FrontSide;
    const key = `${color}|${roughness}|${metalness}|${side}`;

    let mat = materialCache.get(key);
    if (!mat) {
      mat = new THREE.MeshStandardMaterial({
        color,
        flatShading: true,
        roughness,
        metalness,
        side,
      });
      materialCache.set(key, mat);
      materials.push(mat);
    }
    return mat;
  };

  let parentGroup = koiRoot;

  BODY_PROFILE.forEach((p, i) => {
    const segGroup = new THREE.Group();
    segGroup.name = `Segment_${i}`;
    if (i === 0) {
      segGroup.position.set(0, 0, 0.9); // Porta il baricentro verso il torace
    } else {
      segGroup.position.set(0, 0, -BODY_PROFILE[i - 1].len * 0.85);
    }

    const colorRole = palette.segments[i];
    const segColor = palette[colorRole] ?? palette.base;
    // Ogon dorata con metalness calibrata per restare luminosa anche senza envMap sotto l'acqua
    const mat = makeMat(segColor, {
      roughness: variantKey === 'ogon' ? 0.30 : 0.42,
      metalness: variantKey === 'ogon' ? 0.16 : 0.06,
    });

    // Geometria prismatica low-poly (8 lati) orientata lungo Z (+Z muso, -Z coda)
    const next = BODY_PROFILE[i + 1] || { rX: p.rX * 0.7, rY: p.rY * 0.75 };
    const geom = new THREE.CylinderGeometry(
      next.rX,
      i === 0 ? p.rX * 0.55 : p.rX,
      p.len,
      8,
      1
    );
    geom.rotateX(-Math.PI / 2);
    geom.scale(1, p.rY / p.rX, 1);

    const mesh = new THREE.Mesh(geom, mat);
    mesh.position.set(0, 0, -p.len * 0.45);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    segGroup.add(mesh);

    // Segmento 0: occhi low-poly con anello dorato + barbigli
    if (i === 0) {
      const eyeGeo = new THREE.DodecahedronGeometry(0.055, 0);
      const eyeMat = makeMat(0x111827, { roughness: 0.18, metalness: 0.2 });
      const eyeRingGeo = new THREE.DodecahedronGeometry(0.068, 0);
      const eyeRingMat = makeMat(0xfde68a, { roughness: 0.4 });

      [-1, 1].forEach((side) => {
        const ring = new THREE.Mesh(eyeRingGeo, eyeRingMat);
        ring.position.set(side * 0.175, 0.09, -0.14);
        ring.receiveShadow = true;
        segGroup.add(ring);

        const eye = new THREE.Mesh(eyeGeo, eyeMat);
        eye.position.set(side * 0.19, 0.095, -0.13);
        eye.receiveShadow = true;
        segGroup.add(eye);
      });

      const barbelGeo = new THREE.ConeGeometry(0.018, 0.18, 5);
      barbelGeo.rotateX(Math.PI * 0.65);
      const barbelMat = makeMat(palette.barbel, { roughness: 0.5 });

      [-1, 1].forEach((side) => {
        const barbel = new THREE.Mesh(barbelGeo, barbelMat);
        barbel.position.set(side * 0.10, -0.09, 0.03);
        barbel.rotation.z = side * 0.45;
        barbel.rotation.y = side * -0.25;
        barbel.receiveShadow = true;
        segGroup.add(barbel);
      });
    }

    // Segmento 1: pinne pettorali mobili
    if (i === 1) {
      const pecShape = new THREE.Shape();
      pecShape.moveTo(0, 0);
      pecShape.lineTo(0.48, -0.08);
      pecShape.lineTo(0.56, -0.28);
      pecShape.lineTo(0.28, -0.36);
      pecShape.lineTo(0, -0.22);
      pecShape.closePath();

      const pecGeo = new THREE.ExtrudeGeometry(pecShape, {
        depth: 0.018,
        bevelEnabled: false,
      });
      const finMat = makeMat(palette.fin, { side: THREE.DoubleSide, roughness: 0.48 });

      const leftFinPivot = new THREE.Group();
      leftFinPivot.position.set(0.30, -0.14, -0.15);
      const leftFin = new THREE.Mesh(pecGeo, finMat);
      leftFin.rotation.x = Math.PI / 2;
      leftFin.castShadow = true;
      leftFin.receiveShadow = true;
      leftFinPivot.add(leftFin);
      leftFinPivot.userData.isFin = 'pectoralLeft';
      segGroup.add(leftFinPivot);

      const rightFinPivot = new THREE.Group();
      rightFinPivot.position.set(-0.30, -0.14, -0.15);
      const rightFin = new THREE.Mesh(pecGeo, finMat);
      rightFin.rotation.x = Math.PI / 2;
      rightFin.scale.x = -1;
      rightFin.castShadow = true;
      rightFin.receiveShadow = true;
      rightFinPivot.add(rightFin);
      rightFinPivot.userData.isFin = 'pectoralRight';
      segGroup.add(rightFinPivot);

      koiRoot.userData.leftPectoral = leftFinPivot;
      koiRoot.userData.rightPectoral = rightFinPivot;
    }

    // Segmento 2: pinna dorsale
    if (i === 2) {
      const dorsalShape = new THREE.Shape();
      dorsalShape.moveTo(0, 0);
      dorsalShape.lineTo(-0.20, 0.34);
      dorsalShape.lineTo(-0.62, 0.28);
      dorsalShape.lineTo(-0.92, 0.16);
      dorsalShape.lineTo(-0.82, 0);
      dorsalShape.closePath();

      const dorsalGeo = new THREE.ExtrudeGeometry(dorsalShape, {
        depth: 0.016,
        bevelEnabled: false,
      });
      dorsalGeo.rotateY(-Math.PI / 2);
      const dorsalMat = makeMat(palette.fin, { side: THREE.DoubleSide, roughness: 0.48 });
      const dorsalMesh = new THREE.Mesh(dorsalGeo, dorsalMat);
      dorsalMesh.position.set(0.008, 0.33, -0.05);
      dorsalMesh.castShadow = true;
      dorsalMesh.receiveShadow = true;
      segGroup.add(dorsalMesh);
    }

    // Segmento 3: pinne pelviche
    if (i === 3) {
      const pelvShape = new THREE.Shape();
      pelvShape.moveTo(0, 0);
      pelvShape.lineTo(0.24, -0.10);
      pelvShape.lineTo(0.18, -0.25);
      pelvShape.lineTo(0, -0.16);
      pelvShape.closePath();

      const pelvGeo = new THREE.ExtrudeGeometry(pelvShape, {
        depth: 0.012,
        bevelEnabled: false,
      });
      const pelvMat = makeMat(palette.fin, { side: THREE.DoubleSide, roughness: 0.48 });

      [-1, 1].forEach((side) => {
        const fin = new THREE.Mesh(pelvGeo, pelvMat);
        fin.position.set(side * 0.16, -0.29, -0.12);
        fin.rotation.x = Math.PI / 2.2;
        fin.scale.x = side;
        fin.rotation.y = side * -0.3;
        fin.receiveShadow = true;
        segGroup.add(fin);
      });
    }

    // Segmento 7: pinna caudale a ventaglio
    if (i === BODY_PROFILE.length - 1) {
      const tailShape = new THREE.Shape();
      tailShape.moveTo(0, 0.09);
      tailShape.lineTo(-0.58, 0.44);
      tailShape.lineTo(-0.46, 0.10);
      tailShape.lineTo(-0.34, 0.0);
      tailShape.lineTo(-0.46, -0.10);
      tailShape.lineTo(-0.58, -0.44);
      tailShape.lineTo(0, -0.09);
      tailShape.closePath();

      const tailGeo = new THREE.ExtrudeGeometry(tailShape, {
        depth: 0.016,
        bevelEnabled: false,
      });
      tailGeo.rotateY(-Math.PI / 2);
      const tailMat = makeMat(palette.fin, { side: THREE.DoubleSide, roughness: 0.45 });
      const tailMesh = new THREE.Mesh(tailGeo, tailMat);
      tailMesh.position.set(0.008, 0, -p.len * 0.72);
      tailMesh.castShadow = true;
      tailMesh.receiveShadow = true;
      segGroup.add(tailMesh);
    }

    parentGroup.add(segGroup);
    segments.push(segGroup);
    parentGroup = segGroup;
  });

  koiRoot.rotation.order = 'YXZ';
  koiRoot.userData.kind = 'koi';
  koiRoot.userData.variant = variantKey;
  koiRoot.userData.baseScale = scale;
  koiRoot.userData.segments = segments;
  koiRoot.userData.materials = materials;

  return koiRoot;
}

/**
 * Aggiorna la postura articolata di una Koi: onda sinusoidale progressiva
 * dalla testa alla coda (come in `misc/test-carpe.html`), curvatura organica
 * e leggera della spina in virata e remata sincronizzata delle pinne pettorali.
 *
 * I pesi di curvatura sono calibrati perché le rotazioni dei segmenti figli si
 * sommano lungo la catena gerarchica (8 segmenti): così la coda resta sempre
 * fluida e sinuosa senza mai ripiegarsi o andare a scatti.
 *
 * @param {THREE.Group} koi
 * @param {number} swimPhase Fase accumulata dell'onda di nuoto (rad).
 * @param {number} [amplitudeScale=1] Moltiplicatore morbido di ampiezza [0.85..1.28].
 * @param {number} [turnCurvature=0] Curvatura filtrata di virata [-0.85..0.85].
 * @param {number} [brakeFactor=0] [0..1] Apertura frenante delle pinne quando rallenta curiosa.
 */
export function animateKoiPose(
  koi,
  swimPhase,
  amplitudeScale = 1.0,
  turnCurvature = 0.0,
  brakeFactor = 0.0
) {
  const segments = koi.userData.segments;
  if (!segments) return;

  const safeAmp = THREE.MathUtils.clamp(amplitudeScale, 0.75, 1.32);
  const safeTurn = THREE.MathUtils.clamp(turnCurvature, -0.85, 0.85);

  for (let i = 0; i < segments.length; i++) {
    const baseAmp = i === 0 ? 0.036 : 0.044 + i * 0.021;
    const wave = Math.sin(swimPhase - i * 0.58) * baseAmp * safeAmp;
    // Curvatura cumulativa contenuta (~25° max su tutta la lunghezza) per evitare pieghe rigide
    const bendWeight = i === 0 ? 0.02 : i <= 4 ? 0.082 : 0.052;
    const bend = -safeTurn * bendWeight;
    segments[i].rotation.y = THREE.MathUtils.clamp(wave + bend, -0.42, 0.42);
  }

  const leftPec = koi.userData.leftPectoral;
  const rightPec = koi.userData.rightPectoral;
  if (leftPec && rightPec) {
    const finWave = Math.sin(swimPhase * 0.85) * (0.24 + brakeFactor * 0.08);
    leftPec.rotation.z = -0.15 + finWave;
    rightPec.rotation.z = 0.15 - finWave;
    const flare = brakeFactor * 0.24;
    leftPec.rotation.y = flare;
    rightPec.rotation.y = -flare;
  }
}

/**
 * Serializza una carpa Koi per `SaveSystem`.
 */
export function serializeKoi(koi) {
  return {
    variant: koi.userData.variant,
    scale: koi.userData.baseScale,
  };
}

/**
 * Ripristina una carpa Koi da stato salvato.
 */
export function deserializeKoi(data) {
  return createKoiCarp({
    variant: data?.variant,
    scale: typeof data?.scale === 'number' ? data.scale : undefined,
  });
}
