/**
 * Responsabilità unica (SRP): Gestire l'interazione logica e visiva con il gong.
 * Tiene traccia dei colpi, anima il pendolo tramite TWEEN e innesca la sequenza
 * di dissolvenza/reset del giardino al raggiungimento del terzo colpo.
 */
import * as THREE from 'three';
import * as TWEEN from '@tweenjs/tween.js';

export class GongInteractionManager {
  /**
   * @param {Object} options
   * @param {THREE.Group} options.gong Il gruppo 3D del gong.
   * @param {THREE.Group} options.gardenGroup Il gruppo radice del giardino (per la dissolvenza).
   * @param {() => void} options.onReset Callback invocata al termine della dissolvenza per resettare il gioco.
   * @param {import('./AudioManager.js').AudioManager} [options.audioManager]
   */
  constructor({ gong, gardenGroup, onReset, audioManager = null }) {
    this.gong = gong;
    this.gardenGroup = gardenGroup;
    this.onReset = onReset;
    this.audioManager = audioManager;

    this.gongHits = 0;
    this.gongHitTimestamps = [];
    this.lastGongHitTime = 0;
    this.GONG_COOLDOWN_MS = 300;
    this.RESET_WINDOW_MS = 6000;
    this._gongWorldPos = new THREE.Vector3();
  }

  /**
   * Da invocare quando il motore fisico rileva una collisione valida sul piatto del gong.
   * Il reset scatta solo con 3 colpi ravvicinati entro `RESET_WINDOW_MS` (6 secondi).
   * @param {number} [strength=0.85] Intensità normalizzata dell'impatto [0.45..1.0].
   */
  handleHit(strength = 0.85) {
    const now = performance.now();
    if (now - this.lastGongHitTime < this.GONG_COOLDOWN_MS) return;
    this.lastGongHitTime = now;

    // Scarta eventuali colpi più vecchi di 6 secondi così un colpo isolato non accumula reset
    this.gongHitTimestamps = this.gongHitTimestamps.filter(
      (ts) => now - ts <= this.RESET_WINDOW_MS
    );
    this.gongHitTimestamps.push(now);
    this.gongHits = this.gongHitTimestamps.length;

    console.log(
      `%c⛩️ [ZenXR] Gong colpito! Impatto: ${this.gongHits}/3 (entro ${this.RESET_WINDOW_MS / 1000}s)`,
      'color:#bd9b58; font-weight:bold;'
    );

    this._playPendulumAnimation();
    this._playGongAudio(strength, this.gongHits >= 3);

    if (this.gongHits >= 3) {
      this._triggerResetSequence();
    }
  }

  _playGongAudio(strength, isResetHit) {
    if (!this.audioManager) return;

    const plateGroup = this.gong?.userData?.plateGroup;
    if (plateGroup) {
      this._gongWorldPos.set(0, -0.07, 0);
      plateGroup.localToWorld(this._gongWorldPos);
    } else if (this.gong) {
      this.gong.getWorldPosition(this._gongWorldPos);
    }

    const edgeRatio = isResetHit ? 0.22 : 0.25 + Math.random() * 0.35;
    const finalStrength = isResetHit ? Math.max(0.88, strength) : strength;
    this.audioManager.playGong(this._gongWorldPos, finalStrength, edgeRatio);

    if (isResetHit) {
      this.audioManager.playGongResetShimmer(this._gongWorldPos, 0.18);
    }
  }

  _playPendulumAnimation() {
    const plateGroup = this.gong.userData.plateGroup;
    if (!plateGroup) return;

    // Se c'erano tween precedenti, li fermiamo
    if (plateGroup.userData.tweens) {
      plateGroup.userData.tweens.forEach(t => t.stop());
    }
    
    plateGroup.rotation.x = 0; // Reset di partenza
    
    const t1 = new TWEEN.Tween(plateGroup.rotation).to({ x: 0.25 }, 120).easing(TWEEN.Easing.Quadratic.Out);
    const t2 = new TWEEN.Tween(plateGroup.rotation).to({ x: -0.12 }, 220).easing(TWEEN.Easing.Quadratic.InOut);
    const t3 = new TWEEN.Tween(plateGroup.rotation).to({ x: 0 }, 300).easing(TWEEN.Easing.Quadratic.InOut);
    
    t1.chain(t2);
    t2.chain(t3);
    
    plateGroup.userData.tweens = [t1, t2, t3];
    t1.start();
  }

  _triggerResetSequence() {
    console.log('%c⛩️ [ZenXR] Terzo colpo! Dissolvenza in corso...', 'color:#ff4444; font-weight:bold;');
    
    // Impediamo ulteriori interazioni fisiche sul gong portando il cooldown all'infinito
    this.lastGongHitTime = Infinity;

    // Attraversiamo TUTTI gli oggetti del giardino per farli svanire (una sola volta per materiale condiviso)
    const fadedMaterials = new Set();
    this.gardenGroup.traverse((child) => {
      if (child.isMesh && child.visible && child.material) {
        const materials = Array.isArray(child.material) ? child.material : [child.material];
        materials.forEach((mat) => {
          if (!mat || fadedMaterials.has(mat)) return;
          if (mat.colorWrite === false || mat.visible === false) return;
          fadedMaterials.add(mat);

          mat.transparent = true;
          mat.needsUpdate = true;

          new TWEEN.Tween(mat)
            .to({ opacity: 0 }, 1500)
            .easing(TWEEN.Easing.Quadratic.Out)
            .start();
        });
      }
    });

    // Eseguiamo il ricaricamento passando la palla al main tramite callback
    setTimeout(() => {
      if (this.onReset) this.onReset();
    }, 1600);
  }
}