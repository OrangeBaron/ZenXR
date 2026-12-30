/**
 * Punto di ingresso dell'applicazione ZenXR. Responsabilità unica: orchestrare
 * il bootstrap e l'animation loop, inizializzando in ordine i moduli core
 * e collegandoli tra loro tramite callback ed eventi.
 */
import * as THREE from 'three';
import GUI from 'lil-gui';
import * as TWEEN from '@tweenjs/tween.js';

import { SceneManager } from './core/SceneManager.js';
import { XRManager } from './core/XRManager.js';
import { XRInteractionManager } from './core/XRInteractionManager.js';
import { HandTrackingManager } from './core/HandTrackingManager.js';
import { HandOcclusionManager } from './core/HandOcclusionManager.js';
import { StateManager } from './core/StateManager.js';
import { PhysicsManager } from './core/PhysicsManager.js';
import { LeafFallManager } from './core/LeafFallManager.js';
import { SandSurfaceManager } from './core/SandSurfaceManager.js';
import { PlacementPreview } from './entities/PlacementPreview.js';
import { clearGardenState } from './utils/SaveSystem.js';
import { GongInteractionManager } from './core/GongInteractionManager.js';
import { RakeInteractionManager } from './core/RakeInteractionManager.js';
import { RockSandInteractionManager } from './core/RockSandInteractionManager.js';
import { HandSandEraseManager } from './core/HandSandEraseManager.js';
import { WaterSurfaceManager } from './core/WaterSurfaceManager.js';
import { KoiBoidsManager } from './core/KoiBoidsManager.js';
import { GardenLifecycleManager } from './core/GardenLifecycleManager.js';
import { MatchInteractionManager } from './core/MatchInteractionManager.js';
import { IncenseManager } from './core/IncenseManager.js';
import { AutoSaveManager } from './core/AutoSaveManager.js';

function removeBootOverlay() {
  document.getElementById('boot')?.remove();
}

function createDebugGUI(sceneManager, placementPreview, lifecycleManager, stateManager, sandSurfaceManager, onResetMemory) {
  const gui = new GUI({ title: 'ZenXR - Debug' });

  const lightsFolder = gui.addFolder('Illuminazione (provvisoria)');
  lightsFolder.add(sceneManager.hemiLight, 'intensity', 0, 3, 0.01).name('Hemisphere');
  lightsFolder.add(sceneManager.dirLight, 'intensity', 0, 3, 0.01).name('Direzionale');

  const previewFolder = gui.addFolder('Anteprima posizionamento');
  const previewParams = { colore: '#9fd8b8' };
  previewFolder
    .addColor(previewParams, 'colore')
    .onChange((hex) => placementPreview.mesh.material.color.set(hex));
  previewFolder.add(placementPreview.mesh.material, 'opacity', 0, 1, 0.01).name('Opacità');

  const gardenFolder = gui.addFolder('Giardino (debug desktop)');
  gardenFolder
    .add(
      {
        mostra: () => {
          const garden = lifecycleManager.garden;
          if (garden) {
            garden.group.position.set(0, 0, -1);
            garden.group.rotation.set(0, Math.PI, 0);
            garden.group.visible = true;
          }
          startGardenPhysics();
        },
      },
      'mostra'
    )
    .name('Mostra al centro');

  gardenFolder
    .add({ pulisciSabbia: () => {
      sandSurfaceManager.clear();
      stateManager.notifyChange();
    } }, 'pulisciSabbia')
    .name('Pulisci Sabbia (Debug)');

  const memoryFolder = gui.addFolder('Memoria');
  memoryFolder
    .add({ reset: onResetMemory }, 'reset')
    .name('Reset memoria giardino');
  memoryFolder
    .add({ simula: () => stateManager.notifyChange() }, 'simula')
    .name('Simula modifica e salva');

  return gui;
}

let startGardenPhysics = () => {};

async function bootstrap() {
  console.log('%c🌿 ZenXR — Core 3D / WebXR / Giardino procedurale', 'font-weight:bold;color:#8fbf9f');

  const sceneManager = new SceneManager();
  const physicsManager = new PhysicsManager();
  await physicsManager.init();

  const sandSurfaceManager = new SandSurfaceManager(sceneManager.renderer);

  const placementPreview = new PlacementPreview();
  sceneManager.scene.add(placementPreview.mesh);

  const xrInteractionManager = new XRInteractionManager({
    renderer: sceneManager.renderer,
    placementPreview,
    targetGroup: new THREE.Group(),
    onPlace: () => {
      console.log('[ZenXR] Giardino posizionato sulla superficie reale.');
      startGardenPhysics();
    }
  });

  const lifecycleManager = new GardenLifecycleManager({
    sceneManager,
    physicsManager,
    sandSurfaceManager,
    xrInteractionManager
  });

  const garden = await lifecycleManager.initGarden();
  xrInteractionManager.targetGroup = garden.group;

  let physicsReady = false;
  startGardenPhysics = () => {
    if (physicsReady) return;
    physicsReady = true;
    const activeGarden = lifecycleManager.garden;
    
    // Invece di chiamare singoli metodi uno ad uno, deleghiamo al PhysicsManager
    physicsManager.addGardenElements(activeGarden.group);

    const gongManager = new GongInteractionManager({
      gong: activeGarden.gong,
      gardenGroup: activeGarden.group,
      onReset: () => lifecycleManager.resetGarden()
    });
    
    // Assegnamo la callback di impatto al gong
    physicsManager.onGongHitCallback = () => gongManager.handleHit();
  };

  const stateManager = new StateManager();

  const autoSaveManager = new AutoSaveManager({
    stateManager,
    lifecycleManager,
    sandSurfaceManager
  });

  const gui = createDebugGUI(sceneManager, placementPreview, lifecycleManager, stateManager, sandSurfaceManager, () => {
    clearGardenState();
    window.location.reload();
  });

  const xrManager = new XRManager({
    renderer: sceneManager.renderer,
    onSessionStart: () => {
      gui.domElement.style.display = 'none';
    },
    onSessionEnd: () => {
      gui.domElement.style.display = '';
    },
  });

  const leafFallManager = new LeafFallManager({
    scene: sceneManager.scene,
    garden: garden
  });

  const handTrackingManager = new HandTrackingManager({
    renderer: sceneManager.renderer,
    scene: sceneManager.scene,
    bonsai: garden.bonsai,
    garden: garden,
    stateManager,
    leafFallManager,
    physicsManager: physicsManager
  });

  const handOcclusionManager = new HandOcclusionManager({
    renderer: sceneManager.renderer,
    scene: sceneManager.scene,
  });

  const rakeManager = new RakeInteractionManager({
    garden,
    sandSurfaceManager,
    stateManager
  });

  const rockSandManager = new RockSandInteractionManager({
    garden,
    sandSurfaceManager,
    stateManager
  });

  const handSandEraseManager = new HandSandEraseManager({
    garden,
    handTrackingManager,
    sandSurfaceManager,
    stateManager
  });

  const waterSurfaceManager = new WaterSurfaceManager({
    garden,
    sceneManager,
    handTrackingManager
  });

  const koiBoidsManager = new KoiBoidsManager({
    garden,
    handTrackingManager,
    waterSurfaceManager,
    sceneManager
  });

  const matchManager = new MatchInteractionManager({
    scene: sceneManager.scene,
    garden: garden,
    stateManager: stateManager
  });

  const incenseManager = new IncenseManager({
    scene: sceneManager.scene,
    garden: garden,
    stateManager: stateManager
  });

  // --- EVENT ROUTER ---
  stateManager.onChange((event) => {
    const detail = event.detail;
    if (!detail) return;

    if (detail.action === 'interactable_grabbed') {
      if (detail.kind === 'matchbox') {
        stateManager.notifyChange({ action: 'spawn_match', hand: detail.hand, anchor: detail.anchor });
      } else if (detail.kind === 'incense') {
        stateManager.notifyChange({ action: 'reset_incense' });
      }
    } 
    else if (detail.action === 'interactable_released') {
      if (detail.kind === 'leaf') {
        leafFallManager.addFallingLeaf(detail.object);
        stateManager.notifyChange({ action: 'leaf_pruned' });
      } else if (detail.kind === 'rock') {
        stateManager.notifyChange({ action: 'rock_moved' });
      }
    }
  });

  lifecycleManager.initManagers({
    handTrackingManager,
    leafFallManager,
    rakeManager,
    rockSandManager,
    handSandEraseManager,
    waterSurfaceManager,
    koiBoidsManager,
    matchManager,
    incenseManager,
    onPhysicsRestart: () => {
      physicsReady = false;
      startGardenPhysics();
    }
  });

  removeBootOverlay();

  sceneManager.renderer.setAnimationLoop((_timestamp, frame) => {
    let pose = null;
    if (frame) {
      pose = xrManager.getHitPose(frame);
      placementPreview.update(pose);
      xrInteractionManager.update(frame, pose);
      handTrackingManager.update();
      handOcclusionManager.update();
    }

    physicsManager.update();
    leafFallManager.update(pose);
    rakeManager.update();
    rockSandManager.update();
    handSandEraseManager.update();
    waterSurfaceManager.update();
    koiBoidsManager.update();
    matchManager.update(pose);
    incenseManager.update();

    sceneManager.render();
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => bootstrap(), { once: true });
} else {
  bootstrap();
}