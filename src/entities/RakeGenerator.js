/**
 * Responsabilità unica: generare proceduralmente il rastrello assemblando
 * primitive di base di Three.js (CylinderGeometry, BoxGeometry) in un
 * singolo gruppo.
 * * L'origine del gruppo (0,0,0) è posta al centro del manico, ideale
 * per facilitare l'aggancio alla mano dell'utente nella logica di presa (Grab).
 */
import * as THREE from 'three';

/**
 * Crea il rastrello procedurale.
 * @param {Object} [options]
 * @param {number} [options.handleLength=0.4] Lunghezza del manico.
 * @param {number} [options.handleRadius=0.008] Spessore del manico.
 * @param {number} [options.crossbarWidth=0.12] Larghezza della traversa porta-denti.
 * @param {number} [options.color=0xc2b280] Colore base (legno chiaro/bambù).
 * @returns {THREE.Group} Il gruppo contenente il rastrello completo.
 */
export function createRake({
  handleLength = 0.4,
  handleRadius = 0.008,
  crossbarWidth = 0.12,
  color = 0xc2b280
} = {}) {
  const group = new THREE.Group();

  const woodMaterial = new THREE.MeshStandardMaterial({
    color,
    roughness: 0.78,
    metalness: 0.02,
    flatShading: true,
  });

  // 1. Manico (CylinderGeometry)
  // Three.js orienta i cilindri lungo l'asse Y di default. Lo ruotiamo
  // per allinearlo lungo l'asse Z, che rappresenta la direzione "in avanti".
  const handleGeometry = new THREE.CylinderGeometry(handleRadius, handleRadius, handleLength, 8);
  handleGeometry.rotateX(Math.PI / 2); 
  const handle = new THREE.Mesh(handleGeometry, woodMaterial);
  handle.userData.physics = { shape: 'convexHull' };
  handle.castShadow = true;
  handle.receiveShadow = true;
  group.add(handle);

  // 2. Traversa (BoxGeometry)
  const crossbarHeight = 0.015;
  const crossbarDepth = 0.015;
  const crossbarGeometry = new THREE.BoxGeometry(crossbarWidth, crossbarHeight, crossbarDepth);
  const crossbar = new THREE.Mesh(crossbarGeometry, woodMaterial);
  crossbar.userData.physics = { shape: 'convexHull' };
  // La posizioniamo a un'estremità del manico (asse Z negativo)
  crossbar.position.set(0, 0, -handleLength / 2);
  crossbar.castShadow = true;
  crossbar.receiveShadow = true;
  group.add(crossbar);

  // 3. Denti (CylinderGeometry)
  const teethCount = 5;
  const toothLength = 0.025;
  const toothRadius = 0.003;
  const toothGeometry = new THREE.CylinderGeometry(toothRadius, toothRadius, toothLength, 6);
  // Spostiamo i vertici affinché l'origine del dente sia in cima, per agganciarlo facilmente
  toothGeometry.translate(0, -toothLength / 2, 0);

  const spacing = crossbarWidth / (teethCount + 1);
  for (let i = 0; i < teethCount; i++) {
    const tooth = new THREE.Mesh(toothGeometry, woodMaterial);
    tooth.userData.physics = { shape: 'convexHull' };
    const xOffset = -crossbarWidth / 2 + spacing * (i + 1);
    // Posizioniamo il dente sotto la traversa
    tooth.position.set(xOffset, -crossbarHeight / 2, -handleLength / 2);
    tooth.castShadow = true;
    tooth.receiveShadow = true;
    group.add(tooth);
  }

  // Marcatura per interazioni, salvataggio e logica fisica
  group.userData = {
    kind: 'rake',
    interactable: true,
    interactionRadius: 0.2,
    attachToHand: false,
    physicalGrab: true,
    physics: {
      type: 'dynamic',
      isCompoundRoot: true,
      density: 800.0,
      friction: 0.15,
      restitution: 0.0,
      linearDamping: 0.8,
      angularDamping: 0.8,
      gravityScale: 0.0,
      ccdEnabled: true,
      collisionGroups: 0x0004FFFD
    }
  };

  return group;
}