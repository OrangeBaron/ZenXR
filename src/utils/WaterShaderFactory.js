/**
 * Responsabilità unica (SRP): fornire lo shader GLSL leggero a singolo passaggio
 * per la superficie dell'acqua del laghetto zen, la texture procedurale seamless
 * condivisa (onde normali + web di caustiche Voronoi + rumore schiuma) e
 * l'estensione leggera `applyUnderwaterCaustics` per proiettare caustiche
 * animate sul fondale e sui sassi sommersi senza passaggi FBO aggiuntivi.
 *
 * Progettato per Quest 3 standalone (90 FPS stereo):
 * - 1 solo render pass (nessuna reflection/refraction camera di Water/Water2).
 * - 1 sola texture 256×256 RGBA singleton (256 KB VRAM, zero leak ai reset).
 * - Profondità fisica reale passata via attributo per-vertice `aWaterDepth`.
 */
import * as THREE from 'three';

export const MAX_WATER_RIPPLES = 6;

// ============================================================================
// TEXTURE PROCEDURALE SEAMLESS (R,G = PENDENZE ONDE | B = CAUSTICHE | A = ALTEZZA)
// ============================================================================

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
 * Genera una sola volta una texture 256×256 perfettamente ripetibile (periodica
 * sul toro [0,1)²) che racchiude in 4 canali:
 * - R, G: derivate analitiche (dH/du, dH/dv) di un campo d'onde armoniche periodiche
 * - B:    reticolo di caustiche Voronoi cellulari senza cuciture
 * - A:    altezza normalizzata dell'onda (usata per la schiuma/menisco di riva)
 */
function createSeamlessWaterDataTexture(size = 128) {
  const prng = createPRNG(0x7e9a31c5);
  const twoPi = Math.PI * 2;

  // 10 componenti d'onda con vettori d'onda interi (garantisce periodicità esatta)
  const waveSpecs = [
    [1, 2], [-2, 1], [3, -1], [-1, -3], [2, 3],
    [-3, 2], [4, 1], [-2, -4], [5, -2], [-4, 3],
  ].map(([kx, ky]) => {
    const kLen = Math.hypot(kx, ky);
    return {
      kx,
      ky,
      amp: 1.0 / Math.pow(kLen, 1.38),
      phase: prng() * twoPi,
    };
  });

  // 18 celle Voronoi sul toro per un reticolo di caustiche nitido e ad alto contrasto
  const cellCount = 18;
  const cells = [];
  for (let c = 0; c < cellCount; c++) {
    cells.push({ x: prng(), y: prng() });
  }

  const data = new Uint8Array(size * size * 4);

  // Calcolo preventivo del picco massimo di pendenza per normalizzazione pulita
  let maxSlope = 0;
  let maxHeight = 0;
  const slopesX = new Float32Array(size * size);
  const slopesY = new Float32Array(size * size);
  const heights = new Float32Array(size * size);

  for (let iy = 0; iy < size; iy++) {
    const v = iy / size;
    for (let ix = 0; ix < size; ix++) {
      const u = ix / size;
      let h = 0;
      let dhdu = 0;
      let dhdv = 0;

      for (let w = 0; w < waveSpecs.length; w++) {
        const ws = waveSpecs[w];
        const arg = twoPi * (ws.kx * u + ws.ky * v) + ws.phase;
        const s = Math.sin(arg);
        const c = Math.cos(arg);
        h += ws.amp * s;
        dhdu += ws.amp * ws.kx * c;
        dhdv += ws.amp * ws.ky * c;
      }

      const idx = iy * size + ix;
      heights[idx] = h;
      slopesX[idx] = dhdu;
      slopesY[idx] = dhdv;

      const absH = Math.abs(h);
      const absSx = Math.abs(dhdu);
      const absSy = Math.abs(dhdv);
      if (absH > maxHeight) maxHeight = absH;
      if (absSx > maxSlope) maxSlope = absSx;
      if (absSy > maxSlope) maxSlope = absSy;
    }
  }

  const invSlope = maxSlope > 1e-6 ? 1.0 / maxSlope : 1.0;
  const invHeight = maxHeight > 1e-6 ? 1.0 / maxHeight : 1.0;

  for (let iy = 0; iy < size; iy++) {
    const v = iy / size;
    for (let ix = 0; ix < size; ix++) {
      const u = ix / size;
      const idx = iy * size + ix;
      const p4 = idx * 4;

      // R, G: normali/pendenze delle onde codificate in [0, 255]
      const nx = THREE.MathUtils.clamp(0.5 + 0.5 * slopesX[idx] * invSlope, 0, 1);
      const ny = THREE.MathUtils.clamp(0.5 + 0.5 * slopesY[idx] * invSlope, 0, 1);
      const hh = THREE.MathUtils.clamp(0.5 + 0.5 * heights[idx] * invHeight, 0, 1);

      // B: caustiche Voronoi periodiche sul toro (d2 - d1 minimo lungo i filamenti luminosi)
      let d1Sq = 10.0;
      let d2Sq = 10.0;
      for (let c = 0; c < cellCount; c++) {
        let dx = Math.abs(u - cells[c].x);
        if (dx > 0.5) dx = 1.0 - dx;
        let dy = Math.abs(v - cells[c].y);
        if (dy > 0.5) dy = 1.0 - dy;
        const distSq = dx * dx + dy * dy;
        if (distSq < d1Sq) {
          d2Sq = d1Sq;
          d1Sq = distSq;
        } else if (distSq < d2Sq) {
          d2Sq = distSq;
        }
      }
      const edge = Math.sqrt(d2Sq) - Math.sqrt(d1Sq);
      const filament = Math.max(0, 1.0 - edge / 0.034);
      const caustic = filament * filament * filament;

      data[p4] = Math.round(nx * 255);
      data[p4 + 1] = Math.round(ny * 255);
      data[p4 + 2] = Math.round(THREE.MathUtils.clamp(caustic, 0, 1) * 255);
      data[p4 + 3] = Math.round(hh * 255);
    }
  }

  const texture = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = true;
  texture.colorSpace = THREE.NoColorSpace;
  texture.needsUpdate = true;
  return texture;
}

// Singleton condiviso (64 KB VRAM, mai liberato da DisposeUtils)
export const waterDataTexture = createSeamlessWaterDataTexture(128);

// ============================================================================
// SHADER SUPERFICIE ACQUA (SINGLE-PASS: 2-LAYER NORMALS + RIPPLES + FRESNEL + PROFONDITÀ)
// ============================================================================

const WATER_VERTEX_SHADER = /* glsl */ `
attribute float aWaterDepth;
attribute float aShoreFactor;
attribute float aIsSkirt;

uniform float uTime;

varying vec3 vWorldPos;
varying vec3 vLocalPos;
varying vec3 vWorldNormal;
varying vec3 vWorldTangentX;
varying vec3 vWorldTangentZ;
varying vec3 vWorldUp;
varying float vDepth;
varying float vShoreFactor;
varying float vIsSkirt;

void main() {
  vec3 pos = position;

  // Lievissimo respiro verticale della superficie (azzerato lungo riva e bordi per zero fessure)
  float waveMask = (1.0 - aIsSkirt) * smoothstep(0.0, 0.045, aWaterDepth);
  float swell =
    sin(pos.x * 18.0 + uTime * 1.15) * cos(pos.z * 16.0 - uTime * 0.92) * 0.00055 +
    sin((pos.x - pos.z) * 28.0 + uTime * 1.75) * 0.00028;
  pos.y += swell * waveMask;

  vec4 worldPos = modelMatrix * vec4(pos, 1.0);
  mat3 worldRot = mat3(modelMatrix);

  vWorldPos = worldPos.xyz;
  vLocalPos = pos;
  vWorldNormal = normalize(worldRot * normal);
  vWorldTangentX = normalize(worldRot * vec3(1.0, 0.0, 0.0));
  vWorldTangentZ = normalize(worldRot * vec3(0.0, 0.0, 1.0));
  vWorldUp = normalize(worldRot * vec3(0.0, 1.0, 0.0));
  vDepth = aWaterDepth;
  vShoreFactor = aShoreFactor;
  vIsSkirt = aIsSkirt;

  gl_Position = projectionMatrix * viewMatrix * worldPos;
}
`;

const WATER_FRAGMENT_SHADER = /* glsl */ `
uniform float uTime;
uniform float uOpacity;
uniform sampler2D uWaterMap;
uniform vec3 uLightDir;
uniform vec3 uLightColor;
uniform vec3 uSkyColor;
uniform vec3 uGroundColor;
uniform vec3 uShallowColor;
uniform vec3 uMidColor;
uniform vec3 uDeepColor;
uniform vec3 uFoamColor;
uniform vec4 uRipples[${MAX_WATER_RIPPLES}];

varying vec3 vWorldPos;
varying vec3 vLocalPos;
varying vec3 vWorldNormal;
varying vec3 vWorldTangentX;
varying vec3 vWorldTangentZ;
varying vec3 vWorldUp;
varying float vDepth;
varying float vShoreFactor;
varying float vIsSkirt;

void main() {
  // 1. Due strati di normali/ripple animati a scale, direzioni e velocità differenti
  vec2 p = vLocalPos.xz;
  vec2 uv1 = p * 3.6 + vec2(uTime * 0.028, uTime * 0.019);

  // Secondo strato leggermente ruotato (~37°) in contro-deriva per movimento organico non ripetitivo
  vec2 pRot = vec2(p.x * 0.80 - p.y * 0.60, p.x * 0.60 + p.y * 0.80);
  vec2 uv2 = pRot * 6.8 + vec2(-uTime * 0.022, uTime * 0.033);

  vec4 sample1 = texture2D(uWaterMap, uv1);
  vec4 sample2 = texture2D(uWaterMap, uv2);

  vec2 slope1 = sample1.rg * 2.0 - 1.0;
  vec2 slope2Raw = sample2.rg * 2.0 - 1.0;
  // Riporta la pendenza del secondo strato dal frame ruotato allo spazio locale XZ
  vec2 slope2 = vec2(slope2Raw.x * 0.80 + slope2Raw.y * 0.60, -slope2Raw.x * 0.60 + slope2Raw.y * 0.80);

  // Intensità d'onda attenuata dolcemente a riva
  float calmShore = smoothstep(0.0, 0.022, vDepth);
  vec2 totalSlope = (slope1 * 0.068 + slope2 * 0.044) * mix(0.45, 1.0, calmShore);

  // 2. Increspature radiali espansive (tocco dita, caduta sassi, goccia zen ambientale)
  float rippleFoam = 0.0;
  if (vIsSkirt < 0.5) {
    for (int i = 0; i < ${MAX_WATER_RIPPLES}; i++) {
      vec4 rp = uRipples[i];
      if (rp.w > 0.001) {
        float age = uTime - rp.z;
        if (age > 0.0 && age < 2.6) {
          vec2 dVec = p - rp.xy;
          float dist = length(dVec);
          float radius = age * 0.145;
          float dRing = (dist - radius) / 0.026;
          float band = exp(-(dRing * dRing));
          float fade = exp(-age * 1.45) * smoothstep(0.0, 0.07, age) * rp.w;
          float wave = cos((dist - radius) * 92.0);
          vec2 rDir = dist > 0.0005 ? (dVec / dist) : vec2(0.0);
          totalSlope += rDir * (wave * band * fade * 0.24);
          rippleFoam += max(0.0, wave) * band * fade * 0.35;
        }
      }
    }
  }

  // Normale perturbata in world space (coerente con rotazione arbitraria del giardino in AR)
  vec3 N;
  if (vIsSkirt > 0.5) {
    N = normalize(vWorldNormal + vWorldUp * (slope1.y * 0.05));
  } else {
    N = normalize(vWorldUp + vWorldTangentX * totalSlope.x + vWorldTangentZ * totalSlope.y);
  }

  // Vettore vista in world space (cameraPosition è per-occhio in stereo WebXR!)
  vec3 V = normalize(cameraPosition - vWorldPos);
  vec3 L = normalize(uLightDir);
  float NdotV = clamp(dot(N, V), 0.0, 1.0);

  // 3. Fresnel di Schlick realistico (trasparente dall'alto, riflettente di taglio)
  float fresnel = 0.045 + 0.955 * pow(max(1.0 - NdotV, 0.0001), 4.2);

  // 4. Riflesso ambientale procedurale leggero (sincronizzato con hemiLight/dirLight della scena)
  vec3 R = reflect(-V, N);
  float skyT = smoothstep(-0.08, 0.65, R.y);
  vec3 bounceCol = mix(vec3(0.20, 0.31, 0.30), uGroundColor * 0.72, 0.5);
  vec3 horizonCol = mix(vec3(0.84, 0.91, 0.93), uSkyColor * 0.95, 0.45);
  vec3 zenithCol = mix(vec3(0.42, 0.66, 0.84), uSkyColor * vec3(0.55, 0.78, 0.94), 0.5);
  vec3 envColor = mix(horizonCol, zenithCol, skyT);
  envColor = mix(bounceCol, envColor, smoothstep(-0.25, 0.06, R.y));
  // Leggero alone solare nel riflesso del cielo
  float sunHalo = pow(max(dot(R, L), 0.0001), 10.0) * 0.28;
  envColor += uLightColor * sunHalo;

  // 5. Tinta e assorbimento legati alla profondità fisica del bacino (0 -> 18 cm)
  float opticalDepth = 1.0 - exp(-max(vDepth, 0.0) * 14.5);
  vec3 waterBody = mix(uShallowColor, uMidColor, smoothstep(0.0, 0.55, opticalDepth));
  waterBody = mix(waterBody, uDeepColor, smoothstep(0.38, 1.0, opticalDepth));

  // Piccolo accenno di luce diffusa sub-superficiale sulle creste poco profonde
  float shallowGlow = (1.0 - opticalDepth) * max(dot(N, L), 0.0) * 0.14;
  waterBody += vec3(0.22, 0.40, 0.38) * shallowGlow;

  // 6. Specular glint direzionale nitido (scintillio sulle increspature)
  vec3 H = normalize(L + V);
  float NdotH = clamp(dot(N, H), 0.0001, 1.0);
  float specSharp = pow(NdotH, 160.0) * 1.15;
  float specSoft = pow(NdotH, 28.0) * 0.16;
  vec3 specular = uLightColor * (specSharp + specSoft);

  // 7. Sottile menisco/schiuma organica solo lungo la riva naturale (non sui bordi dritti tagliati)
  float shoreFoam = 0.0;
  if (vIsSkirt < 0.5 && vShoreFactor > 0.01) {
    float waveNoise = sample1.a * 0.6 + sample2.a * 0.4;
    float edgeBand = 1.0 - smoothstep(0.002, 0.024, vDepth);
    float pulse = 0.5 + 0.5 * sin(uTime * 1.55 - vDepth * 240.0 + waveNoise * 4.5);
    float lacy = smoothstep(0.34, 0.78, waveNoise * 0.72 + pulse * 0.36);
    shoreFoam = edgeBand * vShoreFactor * lacy * 0.58;
  }

  float totalFoam = clamp(shoreFoam + rippleFoam * 0.42, 0.0, 0.75);

  // Composizione finale: corpo d'acqua + riflesso Fresnel + specular + menisco di riva
  vec3 color = mix(waterBody, envColor, clamp(fresnel * 0.88, 0.0, 0.88));
  color += specular;
  color = mix(color, uFoamColor, totalFoam);

  // Trasparenza fisica: limpidissima dall'alto sui bordi, più densa sul fondo e di taglio
  float baseAlpha = vIsSkirt > 0.5
    ? mix(0.32, 0.56, opticalDepth)
    : mix(0.18, 0.56, opticalDepth);
  float alpha = clamp(baseAlpha + fresnel * 0.54 + totalFoam * 0.45 + specSharp * 0.45, 0.12, 0.94);

  // Sfuma dolcemente il bordo estremo sulla sabbia bagnata per evitare linee poligonali rigide
  if (vIsSkirt < 0.5 && vShoreFactor > 0.01) {
    alpha *= smoothstep(0.0, 0.006, vDepth);
  }

  gl_FragColor = vec4(color, alpha * uOpacity);
  #include <colorspace_fragment>
}
`;

/**
 * Crea il set condiviso di uniform per un singolo laghetto (condiviso tra
 * superficie dell'acqua e caustiche sul fondale/ciottoli sommersi).
 */
export function createSharedWaterUniforms({
  shallowColor = 0x52a6a0,
  midColor = 0x1f6e78,
  deepColor = 0x0e3746,
  foamColor = 0xdff2ef,
} = {}) {
  const ripples = [];
  for (let i = 0; i < MAX_WATER_RIPPLES; i++) {
    ripples.push(new THREE.Vector4(0, 0, -10.0, 0.0));
  }

  return {
    uTime: { value: 0 },
    uOpacity: { value: 1.0 },
    uWaterMap: { value: waterDataTexture },
    uLightDir: { value: new THREE.Vector3(2, 4, 2).normalize() },
    uLightColor: { value: new THREE.Color(0xfff4e0) },
    uSkyColor: { value: new THREE.Color(0xdcebf2) },
    uGroundColor: { value: new THREE.Color(0x445544) },
    uShallowColor: { value: new THREE.Color(shallowColor) },
    uMidColor: { value: new THREE.Color(midColor) },
    uDeepColor: { value: new THREE.Color(deepColor) },
    uFoamColor: { value: new THREE.Color(foamColor) },
    uRipples: { value: ripples },
  };
}

/**
 * Crea lo ShaderMaterial leggero a singolo passaggio per la superficie del laghetto.
 * Mantiene `material.opacity` sincronizzato tramite `uOpacity` per la piena
 * compatibilità con i fade-in/fade-out di `GardenLifecycleManager` e `GongInteractionManager`.
 */
export function createZenWaterMaterial(sharedUniforms) {
  const material = new THREE.ShaderMaterial({
    uniforms: sharedUniforms,
    vertexShader: WATER_VERTEX_SHADER,
    fragmentShader: WATER_FRAGMENT_SHADER,
    transparent: true,
    depthWrite: false,
    side: THREE.FrontSide,
  });

  material.opacity = 1.0;
  material.userData.targetOpacity = 1.0;
  return material;
}

// ============================================================================
// CAUSTICHE ANIMATE LEGGERE SUL FONDALE E SUI SASSI SOMMERSI (SINGLE-PASS)
// ============================================================================

/**
 * Estende un `MeshStandardMaterial` esistente (fondale o ciottoli sommersi)
 * con caustiche animate leggere via `onBeforeCompile`:
 * - Solo 2 letture dalla stessa texture singleton `waterDataTexture` (.b).
 * - Nessun render pass extra, nessun FBO, pieno supporto ombre/vertexColors/instancing.
 * - Program cache key stabile per zero ricompilazioni al reset del giardino.
 */
export function applyUnderwaterCaustics(material, sharedUniforms, { isInstanced = false, intensity = 0.44 } = {}) {
  const cacheKey = isInstanced ? 'zenxr-underwater-caustics-instanced-v1' : 'zenxr-underwater-caustics-bed-v1';
  material.customProgramCacheKey = () => cacheKey;

  material.onBeforeCompile = (shader) => {
    shader.uniforms.uCausticTime = sharedUniforms.uTime;
    shader.uniforms.uCausticMap = sharedUniforms.uWaterMap;
    shader.uniforms.uCausticIntensity = { value: intensity };

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
varying vec3 vCausticPos;`
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
#ifdef USE_INSTANCING
  vCausticPos = (instanceMatrix * vec4(transformed, 1.0)).xyz;
#else
  vCausticPos = transformed;
#endif`
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
uniform float uCausticTime;
uniform sampler2D uCausticMap;
uniform float uCausticIntensity;
varying vec3 vCausticPos;`
      )
      .replace(
        '#include <opaque_fragment>',
        `{
  // Caustiche visibili solo sotto il pelo dell'acqua (WATER_Y = -0.004)
  float underDepth = max(0.0, -0.004 - vCausticPos.y);
  if (underDepth > 0.001) {
    float submergeMask = smoothstep(0.001, 0.022, underDepth);
    // Leggero shift parallattico in funzione della profondità per effetto rifrazione
    vec2 cPos = vCausticPos.xz + vec2(underDepth * 0.24, underDepth * 0.16);
    vec2 cuv1 = cPos * 4.4 + vec2(uCausticTime * 0.036, uCausticTime * 0.024);
    vec2 cuv2 = cPos * 6.3 + vec2(-uCausticTime * 0.028, uCausticTime * 0.041);

    float c1 = texture2D(uCausticMap, cuv1).b;
    float c2 = texture2D(uCausticMap, cuv2).b;
    // Intersezione di due reticoli Voronoi: filamenti danzanti luminosi senza banding
    float causticNet = pow(max(min(c1, c2) * 1.45, 0.0001), 1.4) + c1 * c2 * 0.55;
    float depthFade = mix(1.0, 0.52, clamp(underDepth / 0.185, 0.0, 1.0));

    outgoingLight += vec3(0.42, 0.72, 0.68) * (causticNet * submergeMask * depthFade * uCausticIntensity);
  }
}
#include <opaque_fragment>`
      );
  };
}
