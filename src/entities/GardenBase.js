/**
 * Costruisce proceduralmente la base fisica del giardino zen — vasca, zona
 * sabbiosa, recinto di bambù stilizzato e laghetto — e la compone con il
 * bonsai (BonsaiGenerator.js), un primo set di rocce (RockGenerator.js) e il
 * laghetto (PondGenerator.js), tutti disposti in posizione casuale ma sempre
 * coerenti con la topologia a due zone: laghetto e bonsai/rocce non si
 * sovrappongono mai, quindi nessun elemento "solido" finisce in acqua.
 *
 * Tutti gli elementi sono figli di `this.group`, così l'intero giardino può
 * essere spostato in blocco quando viene posizionato sulla superficie reale
 * (vedi XRInteractionManager.js). Il gruppo nasce nascosto: diventa visibile
 * solo dopo il primo posizionamento.
 *
 * Non gestisce input, fisica o hit-testing.
 */
import * as THREE from 'three';
import { createRock, serializeRock, deserializeRock } from './RockGenerator.js';
import { createBonsai, serializeBonsai, deserializeBonsai } from './BonsaiGenerator.js';
import {
  createPond,
  serializePond,
  deserializePond,
  isInsidePond,
  getPondBedY,
  getPondSwimMetrics,
  POND_SURFACE_LIFT,
  generatePondPebbles,
} from './PondGenerator.js';
import {
  DEFAULT_KOI_COUNT,
  createKoiCarp,
  createRandomKoiConfigs,
  serializeKoi,
  deserializeKoi,
} from './KoiGenerator.js';
import { createRake } from './RakeGenerator.js';
import { createGong } from './GongGenerator.js';
import { createMatchbox, createIncense } from './IncenseGenerator.js';
import { sandBaseTexture } from '../utils/ProceduralTextureFactory.js';
import {
  GARDEN_WIDTH,
  GARDEN_DEPTH,
  GARDEN_WALL_THICKNESS,
  GARDEN_TRAY_HEIGHT,
  POND_AREA_RATIO,
} from '../utils/GardenLayout.js';

// Distanza extra (metri) da tenere dalla riva del laghetto quando si
// scelgono punti "asciutti" per bonsai e rocce: lascia libero il bordo di
// sabbia bagnata con ciottoli ed erba da stagno.
const POND_SHORE_MARGIN = 0.065;
const SAND_HEIGHT = 0.015;

// Palette naturale di pietre di fiume zen per lo Stone Balancing
const ROCK_PALETTE = [0x7a7b78, 0x6d747a, 0x8f877b, 0x626461, 0x818379, 0x757068];

/**
 * Base fisica del giardino zen: gestisce costruzione, disposizione casuale
 * degli elementi e persistenza dello stato tramite `getState()`.
 */
export class GardenBase {
  /**
   * Costruisce la vasca con tutti i suoi elementi, generandoli casualmente
   * oppure ripristinandoli da uno stato salvato.
   * @param {Object} [options]
   * @param {number} [options.width=GARDEN_WIDTH] Larghezza della vasca in metri.
   * @param {number} [options.depth=GARDEN_DEPTH] Profondità della vasca in metri.
   * @param {number} [options.rockCount=8] Numero di rocce da disporre inizialmente (ignorato se `savedState` è presente).
   * @param {Object|null} [options.savedState=null] Stato prodotto da `getState()` e riletto da `SaveSystem`:
   * se presente, rocce e albero vengono ripristinati esattamente invece di essere rigenerati casualmente.
   * @param {THREE.Texture|null} [options.sandTexture=null] La mappa di bump dinamica fornita da SandSurfaceManager.
   */
  constructor({ width = GARDEN_WIDTH, depth = GARDEN_DEPTH, rockCount = 8, savedState = null, sandTexture = null } = {}) {
    this.width = width;
    this.depth = depth;
    this.rocks = [];
    this.koi = [];

    this.group = new THREE.Group();
    this.group.visible = false;

    // Quota finale della superficie della sabbia asciutta: calcolata subito così
    // il laghetto può essere generato prima e guidare lo scavo di vasca e sabbia.
    this.sandTopY = GARDEN_TRAY_HEIGHT + SAND_HEIGHT;

    if (savedState?.pond) {
      this.pond = deserializePond(savedState.pond);
      this.pond.position.y = this.sandTopY + POND_SURFACE_LIFT;
    } else {
      this.pond = this._createPondLayout();
    }

    this._buildTray();
    this._buildSand(sandTexture);
    this._buildBambooFence();

    this.group.add(this.pond);
    this._addKoi(savedState?.koi ?? null);

    const pebbles = generatePondPebbles(this.pond, this.sandTopY);
    if (pebbles) this.group.add(pebbles);

    if (savedState?.bonsai) {
      this.bonsai = deserializeBonsai(savedState.bonsai);
      // Mantiene il bonsai sempre ancorato alla quota corrente della sabbia (anche dopo cambi di altezza vasca)
      this.bonsai.position.y = this.sandTopY;
      this.bonsaiPosition = { x: this.bonsai.position.x, z: this.bonsai.position.z };
      this.group.add(this.bonsai);
    } else {
      this._addBonsai();
    }

    if (savedState?.rocks?.length) {
      const savedTrayHeight = typeof savedState.trayHeight === 'number' ? savedState.trayHeight : 0.04;
      const yOffset = GARDEN_TRAY_HEIGHT - savedTrayHeight;
      this._restoreRocks(savedState.rocks, yOffset);
    } else {
      this._scatterRocks(rockCount);
    }

    this._addRake();
    this._addGong();
    this._addMatchbox();
    this._addIncense();
  }

  /**
   * Cattura lo stato corrente di laghetto, rocce e albero (forma, colore,
   * posizione e rotazione) in un oggetto JSON-serializzabile pronto per
   * `SaveSystem`.
   * @returns {Object}
   */
  getState() {
    return {
      version: 2,
      trayHeight: GARDEN_TRAY_HEIGHT,
      pond: serializePond(this.pond),
      koi: this.koi.map(serializeKoi),
      rocks: this.rocks.map(serializeRock),
      bonsai: serializeBonsai(this.bonsai),
    };
  }

  _buildTray() {
    const trayHeight = GARDEN_TRAY_HEIGHT;
    const wallThickness = GARDEN_WALL_THICKNESS;

    const trayMaterial = new THREE.MeshStandardMaterial({
      color: 0x6b533b,
      roughness: 0.84,
      metalness: 0.02,
      flatShading: true,
    });

    const totalW = this.width + wallThickness * 2;
    const totalD = this.depth + wallThickness * 2;
    // Passo da 2 cm: i bordi interni della cornice (±width/2, ±depth/2) cadono comunque
    // esattamente sulle linee di griglia, risparmiando ~75% di triangoli sulla vasca
    const segX = Math.max(16, Math.round(totalW / 0.02));
    const segZ = Math.max(16, Math.round(totalD / 0.02));

    const trayGeometry = new THREE.BoxGeometry(totalW, trayHeight, totalD, segX, 1, segZ);

    // Apriamo la faccia superiore della base in legno SOLO all'interno dell'impronta
    // del laghetto (mantenendo intatti la cornice esterna di 2 cm, il fondo, i fianchi
    // e il bounding box completo usato da PhysicsManager per il pavimento fisico).
    if (this.pond && trayGeometry.index) {
      const pos = trayGeometry.attributes.position;
      const norm = trayGeometry.attributes.normal;
      const oldIdx = trayGeometry.index.array;
      const kept = [];
      const innerHalfW = this.width / 2;
      const innerHalfD = this.depth / 2;

      for (let i = 0; i < oldIdx.length; i += 3) {
        const a = oldIdx[i];
        const b = oldIdx[i + 1];
        const c = oldIdx[i + 2];

        const isTopFace = norm.getY(a) > 0.5 && norm.getY(b) > 0.5 && norm.getY(c) > 0.5;
        if (isTopFace) {
          const cx = (pos.getX(a) + pos.getX(b) + pos.getX(c)) / 3;
          const cz = (pos.getZ(a) + pos.getZ(b) + pos.getZ(c)) / 3;
          if (Math.abs(cx) < innerHalfW && Math.abs(cz) < innerHalfD && isInsidePond(this.pond, cx, cz, 0.014)) {
            continue;
          }
        }
        kept.push(a, b, c);
      }

      trayGeometry.setIndex(kept);
      trayGeometry.computeBoundingBox();
    }

    const tray = new THREE.Mesh(trayGeometry, trayMaterial);
    tray.position.y = trayHeight / 2;
    tray.castShadow = true;
    tray.receiveShadow = true;
    tray.userData.kind = 'sand_tray';
    tray.userData.physics = {
      type: 'kinematicPositionBased',
      shape: 'tray',
      hasCustomFloor: true,
      // Piano piatto ad attrito 0 dedicato solo al rastrello (7 mm sotto la sabbia:
      // impedisce ai denti di sprofondare nella vasca lasciandoli scorrere fluidissimi)
      rakeFloorY: this.sandTopY - 0.007,
      wallHeight: 1.15,
      wallThickness: 0.05,
      wallGroups: 0x00020001
    };
    this.group.add(tray);

    this._buildPondDepthCloak(totalW, totalD);
  }

  /**
   * Maschera di occlusione nello Z-buffer (colorWrite: false, FrontSide) posta
   * sotto la vasca da 4 cm (da y = +0.002 m fino a y = -0.22 m, con lato
   * superiore APERTO): vista dall'esterno o di fianco nasconde completamente la
   * porzione immersa del fondale del laghetto e i sassi affondati (lasciando
   * visibile il tavolo reale in passthrough), mentre guardando dall'alto
   * attraverso lo specchio d'acqua le facce interne vengono scartate dal
   * backface culling rivelando l'intera profondità del laghetto.
   */
  _buildPondDepthCloak(totalW, totalD) {
    const cloakH = 0.222;
    const cloakTopY = 0.002;
    const hw = totalW / 2 - 0.001;
    const hd = totalD / 2 - 0.001;
    const yTop = cloakTopY;
    const yBot = cloakTopY - cloakH;

    // 4 pareti esterne (FrontSide verso l'esterno) + fondo inferiore (FrontSide verso -Y);
    // faccia superiore intenzionalmente ASSENTE (portale aperto verso il laghetto).
    const positions = [
      // +Z (fronte)
      -hw, yBot,  hd,   hw, yBot,  hd,   hw, yTop,  hd,  -hw, yTop,  hd,
      // -Z (retro)
       hw, yBot, -hd,  -hw, yBot, -hd,  -hw, yTop, -hd,   hw, yTop, -hd,
      // +X (destra)
       hw, yBot,  hd,   hw, yBot, -hd,   hw, yTop, -hd,   hw, yTop,  hd,
      // -X (sinistra)
      -hw, yBot, -hd,  -hw, yBot,  hd,  -hw, yTop,  hd,  -hw, yTop, -hd,
      // -Y (fondo verso il basso)
      -hw, yBot, -hd,   hw, yBot, -hd,   hw, yBot,  hd,  -hw, yBot,  hd,
    ];
    const indices = [
       0,  1,  2,   0,  2,  3,
       4,  5,  6,   4,  6,  7,
       8,  9, 10,   8, 10, 11,
      12, 13, 14,  12, 14, 15,
      16, 17, 18,  16, 18, 19,
    ];

    const cloakGeo = new THREE.BufferGeometry();
    cloakGeo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    cloakGeo.setIndex(indices);
    cloakGeo.computeVertexNormals();

    const cloakMat = new THREE.MeshBasicMaterial({
      colorWrite: false,
      depthWrite: true,
      side: THREE.FrontSide,
    });

    const cloakMesh = new THREE.Mesh(cloakGeo, cloakMat);
    cloakMesh.renderOrder = -1;
    cloakMesh.userData.kind = 'pond_occlusion_cloak';
    this.group.add(cloakMesh);
  }

  /**
   * Costruisce il blocco di sabbia, ritaglia l'apertura organica del laghetto
   * sotto la fascia di sabbia bagnata e applica la texture di bump dinamica.
   * @param {THREE.Texture|null} sandTexture
   */
  _buildSand(sandTexture) {
    const sandHeight = SAND_HEIGHT;
    
    const matProperties = {
      map: sandBaseTexture, // Usiamo la texture granulosa condivisa
      color: 0xffffff,      
      roughness: 1.0,       
      metalness: 0.0,
    };

    if (sandTexture) {
      // 1. DISPLACEMENT
      matProperties.displacementMap = sandTexture;
      matProperties.displacementScale = 0.006; 
      matProperties.displacementBias = -0.006; 

      // 2. BUMP
      matProperties.bumpMap = sandTexture;
      matProperties.bumpScale = 0.004; 
      
      // 3. AMBIENT OCCLUSION
      matProperties.aoMap = sandTexture;
      matProperties.aoMapIntensity = 0.6;
    }

    const sandMaterial = new THREE.MeshStandardMaterial(matProperties);

    // Griglia isotropa ~5.5 mm x 5.5 mm (180x126 invece di 200x200) e rimozione
    // della faccia inferiore completamente nascosta sotto la sabbia: ~5x meno triangoli su Quest 3
    const sandGeometry = new THREE.BoxGeometry(this.width, sandHeight, this.depth, 180, 1, 126);

    // Ritagliamo la faccia inferiore (invisibile) e i triangoli della sabbia asciutta
    // che ricadono nel bacino del laghetto (+0.011 m, sotto la cresta della sabbia bagnata).
    if (sandGeometry.index) {
      const pos = sandGeometry.attributes.position;
      const norm = sandGeometry.attributes.normal;
      const oldIdx = sandGeometry.index.array;
      const kept = [];

      for (let i = 0; i < oldIdx.length; i += 3) {
        const a = oldIdx[i];
        const b = oldIdx[i + 1];
        const c = oldIdx[i + 2];

        // Scarta la faccia inferiore della sabbia (poggia chiusa sulla vasca in legno)
        if (norm.getY(a) < -0.5 && norm.getY(b) < -0.5 && norm.getY(c) < -0.5) {
          continue;
        }

        if (this.pond) {
          const cx = (pos.getX(a) + pos.getX(b) + pos.getX(c)) / 3;
          const cz = (pos.getZ(a) + pos.getZ(b) + pos.getZ(c)) / 3;
          if (isInsidePond(this.pond, cx, cz, 0.011)) {
            continue;
          }
        }

        kept.push(a, b, c);
      }

      sandGeometry.setIndex(kept);
    }
    
    // TRUCCO OBBLIGATORIO PER THREE.JS: Copiamo le UV nel canale uv2 per far funzionare l'aoMap
    sandGeometry.setAttribute('uv2', new THREE.BufferAttribute(sandGeometry.attributes.uv.array, 2));
    
    this.sand = new THREE.Mesh(sandGeometry, sandMaterial);
    this.sand.position.y = GARDEN_TRAY_HEIGHT + sandHeight / 2;
    this.sand.receiveShadow = true;
    this.sand.castShadow = true; 
    this.group.add(this.sand);

    this._buildSandPhysicsFloor();
  }

  /**
   * Costruisce un piano fisico leggero (trimesh invisibile) posto 3.5 mm sotto
   * la superficie visiva della sabbia asciutta e aperto esattamente in
   * corrispondenza del laghetto: così i sassi affondano solo leggermente nella
   * sabbia (lasciando un'impronta realistica) e possono invece affondare
   * liberamente nell'acqua fino al fondale scolpito.
   */
  _buildSandPhysicsFloor() {
    const segX = 50;
    const segZ = 35;
    const floorGeo = new THREE.PlaneGeometry(this.width, this.depth, segX, segZ);
    floorGeo.rotateX(-Math.PI / 2);

    if (this.pond && floorGeo.index) {
      const pos = floorGeo.attributes.position;
      const oldIdx = floorGeo.index.array;
      const kept = [];

      for (let i = 0; i < oldIdx.length; i += 3) {
        const a = oldIdx[i];
        const b = oldIdx[i + 1];
        const c = oldIdx[i + 2];
        const cx = (pos.getX(a) + pos.getX(b) + pos.getX(c)) / 3;
        const cz = (pos.getZ(a) + pos.getZ(b) + pos.getZ(c)) / 3;

        // Apertura leggermente più ampia (+0.015 m): coperta con ampio margine dal
        // collider trimesh della fascia di sabbia bagnata (che arriva fino a ~+0.043 m).
        if (!isInsidePond(this.pond, cx, cz, 0.015)) {
          kept.push(a, b, c);
        }
      }
      floorGeo.setIndex(kept);
    }

    const floorMat = new THREE.MeshBasicMaterial({ visible: false });
    const floorMesh = new THREE.Mesh(floorGeo, floorMat);
    floorMesh.visible = false;
    floorMesh.position.y = this.sandTopY - 0.0035;
    floorMesh.userData = {
      kind: 'sand_physics_floor',
      physics: {
        type: 'kinematicPositionBased',
        shape: 'trimesh',
        friction: 0.85,
        restitution: 0.05,
        // Esclude il gruppo 0x0004 (rastrello) così i denti scorrono fluidi nella sabbia
        // senza incastrarsi sugli spigoli del trimesh, mantenendo piene collisioni con i sassi.
        collisionGroups: 0x0001FFFB,
      },
    };
    this.group.add(floorMesh);
  }

  _buildBambooFence() {
    const poleRadius = 0.008;
    const poleHeight = 0.12;
    const poleMaterial = new THREE.MeshStandardMaterial({
      color: 0xc8b886,
      roughness: 0.76,
      metalness: 0.02,
      flatShading: true,
    });
    const poleGeometry = new THREE.CylinderGeometry(poleRadius, poleRadius, poleHeight, 6);

    const desiredSpacing = 0.08;
    const poleCount = Math.max(3, Math.round(this.width / desiredSpacing) + 1);
    const spacing = this.width / (poleCount - 1);

    for (let i = 0; i < poleCount; i++) {
      const pole = new THREE.Mesh(poleGeometry, poleMaterial);
      pole.position.set(
        -this.width / 2 + i * spacing,
        this.sandTopY + poleHeight / 2 - 0.01,
        this.depth / 2 + 0.015
      );
      pole.castShadow = true;
      pole.receiveShadow = true;
      this.group.add(pole);
    }
  }

  _createPondLayout() {
    const cornerX = Math.random() < 0.5 ? -1 : 1;
    const cornerZ = Math.random() < 0.5 ? -1 : 1;

    const k = Math.sqrt((4 * POND_AREA_RATIO) / Math.PI);
    const radiusX = this.width * k;
    const radiusZ = this.depth * k;

    const pond = createPond({ cornerX, cornerZ, radiusX, radiusZ });
    pond.position.set(
      cornerX * (this.width / 2),
      this.sandTopY + POND_SURFACE_LIFT,
      cornerZ * (this.depth / 2)
    );
    return pond;
  }

  /**
   * Popola il laghetto con 3 carpe Koi scelte a caso tra le 4 varietà
   * (oppure ripristinate dallo stato salvato), posizionate in coordinate
   * locali del laghetto ben al di sotto del pelo dell'acqua.
   */
  _addKoi(savedKoi = null) {
    const koiGroup = new THREE.Group();
    koiGroup.name = 'PondKoiSchool';
    koiGroup.userData.kind = 'koi_school';

    const metrics = getPondSwimMetrics(this.pond);
    const koiList =
      Array.isArray(savedKoi) && savedKoi.length === DEFAULT_KOI_COUNT
        ? savedKoi.map(deserializeKoi)
        : createRandomKoiConfigs(DEFAULT_KOI_COUNT).map(createKoiCarp);

    const spreadRadius = Math.min(0.085, metrics.avgRadius * 0.18);
    const baseAngle = Math.random() * Math.PI * 2;

    koiList.forEach((koi, index) => {
      const ang = baseAngle + (index / koiList.length) * Math.PI * 2;
      const lx = metrics.centerLocalX + Math.cos(ang) * spreadRadius;
      const lz = metrics.centerLocalZ + Math.sin(ang) * spreadRadius;
      const bedY = getPondBedY(this.pond, lx, lz);
      const maxY = metrics.waterY - 0.024;
      const minY = Math.min(maxY - 0.008, bedY + 0.028);
      const depthFrac = 0.25 + (index / Math.max(1, koiList.length - 1)) * 0.45;
      const ly = THREE.MathUtils.lerp(maxY, minY, depthFrac);

      koi.position.set(lx, ly, lz);
      koi.rotation.y = ang + Math.PI * 0.5;
      koiGroup.add(koi);
      this.koi.push(koi);
    });

    this.koiGroup = koiGroup;
    this.pond.add(koiGroup);
  }

  _randomDryPoint({ wallMargin = 0.05, avoidPoint = null, avoidRadius = 0 } = {}) {
    const halfWidth = this.width / 2 - wallMargin;
    const halfDepth = this.depth / 2 - wallMargin;

    let point = { x: 0, z: 0 };
    for (let attempt = 0; attempt < 200; attempt++) {
      const x = (Math.random() * 2 - 1) * halfWidth;
      const z = (Math.random() * 2 - 1) * halfDepth;
      point = { x, z };

      if (isInsidePond(this.pond, x, z, POND_SHORE_MARGIN)) continue;
      if (avoidPoint && Math.hypot(x - avoidPoint.x, z - avoidPoint.z) < avoidRadius) continue;

      return point;
    }
    return point;
  }

  _addBonsai() {
    this.bonsaiPosition = this._randomDryPoint({ wallMargin: 0.1 });
    this.bonsai = createBonsai();
    this.bonsai.position.set(this.bonsaiPosition.x, this.sandTopY, this.bonsaiPosition.z);
    this.group.add(this.bonsai);
  }

  _scatterRocks(count) {
    const margin = 0.05;
    const centerExclusionRadius = 0.16;

    for (let i = 0; i < count; i++) {
      const { x, z } = this._randomDryPoint({
        wallMargin: margin,
        avoidPoint: this.bonsaiPosition,
        avoidRadius: centerExclusionRadius,
      });

      const radius = 0.022 + Math.random() * 0.024;
      const rockColor = ROCK_PALETTE[Math.floor(Math.random() * ROCK_PALETTE.length)];
      const rock = createRock({
        radius,
        detail: 3,
        color: rockColor,
      });

      rock.position.set(x, this.sandTopY + radius * 1.1, z);
      rock.rotation.set(
        Math.random() * Math.PI,
        Math.random() * Math.PI,
        Math.random() * Math.PI
      );
      rock.castShadow = true;

      this.group.add(rock);
      this.rocks.push(rock);
    }
  }

  _restoreRocks(rocksState, yOffset = 0) {
    for (const rockState of rocksState) {
      const rock = deserializeRock(rockState);
      if (yOffset !== 0) {
        rock.position.y += yOffset;
      }
      const inPond = this.pond && isInsidePond(this.pond, rock.position.x, rock.position.z, 0.01);
      if (!inPond && rock.position.y < this.sandTopY - 0.015) {
        rock.position.y = this.sandTopY + (rock.userData.radius || 0.03);
      } else if (inPond && rock.position.y < this.sandTopY - 0.22) {
        rock.position.y = this.sandTopY - 0.12;
      }
      this.group.add(rock);
      this.rocks.push(rock);
    }
  }

  _addRake() {
    this.rake = createRake();
    
    const offsetX = -(this.width / 2 + 0.2); 
    const offsetZ = -0.25; 
    const liftY = this.sandTopY;
    
    this.rake.position.set(offsetX, liftY, offsetZ);
    
    this.rake.rotation.set(0, Math.PI, 0); 
    
    this.group.add(this.rake);
  }

  _addGong() {
    this.gong = createGong();
    
    const offsetX = -(this.width / 2 + 0.25); 
    const offsetZ = 0.15; 
    const liftY = 0;
    
    this.gong.position.set(offsetX, liftY, offsetZ);
    
    this.gong.rotation.set(0, Math.PI - Math.PI / 6, 0); 
    
    this.group.add(this.gong);
  }

  _addMatchbox() {
    this.matchbox = createMatchbox();
    
    const offsetX = (this.width / 2 + 0.2); 
    const offsetZ = -0.15; 
    const liftY = 0;
    
    this.matchbox.position.set(offsetX, liftY, offsetZ);
    this.matchbox.rotation.set(0, Math.PI, 0);
    
    this.group.add(this.matchbox);
  }

  _addIncense() {
    this.incense = createIncense();
    
    const offsetX = (this.width / 2 + 0.25); 
    const offsetZ = 0.15; 
    const liftY = 0;
    
    this.incense.position.set(offsetX, liftY, offsetZ);
    
    this.incense.rotation.set(0, Math.PI / 5, 0); 
    
    this.group.add(this.incense);
  }
}