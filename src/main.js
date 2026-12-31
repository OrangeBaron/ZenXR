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
import { AudioManager } from './core/AudioManager.js';
import { MusicManager, MUSIC_PRESET_LABELS } from './core/MusicManager.js';

function removeBootOverlay() {
  document.getElementById('boot')?.remove();
}

function createDebugGUI(
  sceneManager,
  placementPreview,
  lifecycleManager,
  stateManager,
  sandSurfaceManager,
  audioManager,
  musicManager,
  onResetMemory
) {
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
          audioManager.unlock();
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

  const audioFolder = gui.addFolder('Audio');
  const audioControls = {
    volume: audioManager.params.masterVolume,
    sfx: audioManager.params.sfxVolume,
    riverbero: audioManager.params.reverbMix,
    muto: audioManager.isMuted,
  };
  audioFolder
    .add(audioControls, 'volume', 0, 1, 0.01)
    .name('Master')
    .onChange((v) => audioManager.setMasterVolume(v));
  audioFolder
    .add(audioControls, 'sfx', 0, 1, 0.01)
    .name('Effetti (SFX)')
    .onChange((v) => audioManager.setSfxVolume(v));
  audioFolder
    .add(audioControls, 'riverbero', 0, 0.6, 0.01)
    .name('Riverbero SFX')
    .onChange((v) => audioManager.setReverbMix(v));
  audioFolder
    .add(audioControls, 'muto')
    .name('Muto')
    .onChange((m) => audioManager.setMute(m));

  const musicFolder = gui.addFolder('Musica');
  const musicControls = {
    attiva: musicManager.enabled,
    preset: musicManager.currentPreset,
    volume: musicManager.params.musicVolume,
    padVol: musicManager.params.padVol,
    bellVol: musicManager.params.bellVol,
    binauralVol: musicManager.params.binauralVol,
    bellDensity: musicManager.params.bellDensity,
  };
  musicFolder
    .add(musicControls, 'attiva')
    .name('Attiva')
    .onChange((enabled) => {
      audioManager.unlock();
      musicManager.setEnabled(enabled);
    });
  const presetCtrl = musicFolder
    .add(musicControls, 'preset', MUSIC_PRESET_LABELS)
    .name('Preset');
  musicFolder
    .add(musicControls, 'volume', 0, 1, 0.01)
    .name('Volume Musica')
    .onChange((v) => musicManager.setMusicVolume(v));
  const padVolCtrl = musicFolder
    .add(musicControls, 'padVol', 0, 1, 0.01)
    .name('Volume Pad')
    .onChange((v) => musicManager.setPadVolume(v));
  const bellVolCtrl = musicFolder
    .add(musicControls, 'bellVol', 0, 1, 0.01)
    .name('Volume Campane')
    .onChange((v) => musicManager.setBellVolume(v));
  const binauralVolCtrl = musicFolder
    .add(musicControls, 'binauralVol', 0, 0.3, 0.01)
    .name('Volume Binaurale')
    .onChange((v) => musicManager.setBinauralVolume(v));
  const bellDensityCtrl = musicFolder
    .add(musicControls, 'bellDensity', 0.3, 3.0, 0.1)
    .name('Densità Campane')
    .onChange((v) => musicManager.setBellDensity(v));

  presetCtrl.onChange((presetKey) => {
    audioManager.unlock();
    musicManager.applyPreset(presetKey);
    musicControls.padVol = musicManager.params.padVol;
    musicControls.bellVol = musicManager.params.bellVol;
    musicControls.binauralVol = musicManager.params.binauralVol;
    musicControls.bellDensity = musicManager.params.bellDensity;
    padVolCtrl.updateDisplay();
    bellVolCtrl.updateDisplay();
    binauralVolCtrl.updateDisplay();
    bellDensityCtrl.updateDisplay();
  });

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

  let audioManager = null;

  const xrInteractionManager = new XRInteractionManager({
    renderer: sceneManager.renderer,
    placementPreview,
    targetGroup: new THREE.Group(),
    onPlace: () => {
      console.log('[ZenXR] Giardino posizionato sulla superficie reale.');
      audioManager?.unlock();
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

  audioManager = new AudioManager({
    sceneManager,
    garden,
  });

  const musicManager = new MusicManager({
    audioManager,
  });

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
      onReset: () => lifecycleManager.resetGarden(),
      audioManager,
    });
    
    // Colleghiamo le callback di impatto fisico a gong e audio rocce
    physicsManager.onGongHitCallback = (strength) => gongManager.handleHit(strength);
    physicsManager.onRockImpactCallback = (impact) => audioManager.playRockImpact(impact);
  };

  const stateManager = new StateManager();

  const autoSaveManager = new AutoSaveManager({
    stateManager,
    lifecycleManager,
    sandSurfaceManager
  });

  const gui = createDebugGUI(
    sceneManager,
    placementPreview,
    lifecycleManager,
    stateManager,
    sandSurfaceManager,
    audioManager,
    musicManager,
    () => {
      clearGardenState();
      window.location.reload();
    }
  );

  const xrManager = new XRManager({
    renderer: sceneManager.renderer,
    onSessionStart: () => {
      gui.domElement.style.display = 'none';
      audioManager.onXRSessionStart();
    },
    onSessionEnd: () => {
      gui.domElement.style.display = '';
      audioManager.onXRSessionEnd();
    },
  });
  audioManager.bindUnlockElement(xrManager.button);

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
    stateManager,
    audioManager,
  });

  const rockSandManager = new RockSandInteractionManager({
    garden,
    sandSurfaceManager,
    stateManager,
    audioManager,
  });

  const handSandEraseManager = new HandSandEraseManager({
    garden,
    handTrackingManager,
    sandSurfaceManager,
    stateManager,
    audioManager,
  });

  const waterSurfaceManager = new WaterSurfaceManager({
    garden,
    sceneManager,
    handTrackingManager,
    audioManager,
  });

  const koiBoidsManager = new KoiBoidsManager({
    garden,
    handTrackingManager,
    waterSurfaceManager,
    sceneManager,
    audioManager,
  });

  const matchManager = new MatchInteractionManager({
    scene: sceneManager.scene,
    garden: garden,
    stateManager: stateManager,
    audioManager,
  });

  const incenseManager = new IncenseManager({
    scene: sceneManager.scene,
    garden: garden,
    stateManager: stateManager,
    audioManager,
  });

  // --- EVENT ROUTER ---
  const audioEventPos = new THREE.Vector3();
  stateManager.onChange((event) => {
    const detail = event.detail;
    if (!detail) return;

    if (detail.action === 'interactable_grabbed') {
      audioManager.unlock();
      if (detail.kind === 'matchbox') {
        stateManager.notifyChange({ action: 'spawn_match', hand: detail.hand, anchor: detail.anchor });
      } else if (detail.kind === 'incense') {
        stateManager.notifyChange({ action: 'reset_incense' });
      } else if (detail.kind === 'leaf' && detail.object) {
        detail.object.getWorldPosition(audioEventPos);
        audioManager.playLeafPluck(audioEventPos);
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
    audioManager,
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
    audioManager.update();
    musicManager.update();
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => bootstrap(), { once: true });
} else {
  bootstrap();
}