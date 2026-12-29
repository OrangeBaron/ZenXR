import * as THREE from 'three';
import { GARDEN_WIDTH, GARDEN_DEPTH } from '../utils/GardenLayout.js';

export class SandSurfaceManager {
  constructor(renderer, resolution = 1024) {
    this.renderer = renderer;
    this.resolution = resolution;
    this.baseColor = new THREE.Color(0xffffff);
    this._oldClearColor = new THREE.Color();

    const options = {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
      type: THREE.UnsignedByteType,
      depthBuffer: false,
      stencilBuffer: false,
    };
    
    this.targetA = new THREE.WebGLRenderTarget(resolution, resolution, options);
    this.targetB = new THREE.WebGLRenderTarget(resolution, resolution, options);

    this.scene = new THREE.Scene();
    this.camera = new THREE.OrthographicCamera(
      -GARDEN_WIDTH / 2, GARDEN_WIDTH / 2,
      GARDEN_DEPTH / 2, -GARDEN_DEPTH / 2,
      0, 10
    );
    this.camera.position.z = 5;

    this._setupBackground();
    this._setupBrush();
    this._setupImprintBrush();
    this._setupEraseBrush();
    this.clear();
  }

  _setupBackground() {
    const bgGeometry = new THREE.PlaneGeometry(GARDEN_WIDTH, GARDEN_DEPTH);
    this.bgMaterial = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      map: this.targetA.texture,
      depthTest: false,
      depthWrite: false
    });
    this.bgMesh = new THREE.Mesh(bgGeometry, this.bgMaterial);
    this.bgMesh.position.z = -1;
    this.scene.add(this.bgMesh);
  }

  _setupBrush() {
    // La texture ora è un gradiente lineare verticale (1D)
    const size = 64;
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    const gradient = ctx.createLinearGradient(0, 0, 0, size);
    
    gradient.addColorStop(0.0, 'rgba(255, 255, 255, 0.0)');
    gradient.addColorStop(0.25, 'rgba(255, 255, 255, 1.0)');
    gradient.addColorStop(0.5, 'rgba(0, 0, 0, 1.0)');
    gradient.addColorStop(0.75, 'rgba(255, 255, 255, 1.0)');
    gradient.addColorStop(1.0, 'rgba(255, 255, 255, 0.0)');
    
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, 1, size);
    const brushTexture = new THREE.CanvasTexture(canvas);
    
    this.brushMaterial = new THREE.MeshBasicMaterial({
      map: brushTexture,
      transparent: true,
      blending: THREE.NormalBlending,
      depthTest: false,
      depthWrite: false
    });

    const brushGeometry = new THREE.PlaneGeometry(1, 1);
    
    // OTTIMIZZAZIONE: Usiamo un InstancedMesh per disegnare fino a 150 segmenti in un colpo solo
    this.maxStrokes = 150;
    this.brush = new THREE.InstancedMesh(brushGeometry, this.brushMaterial, this.maxStrokes);
    this.brush.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.brush.visible = false;
    this.scene.add(this.brush);

    // Dummy per calcolare le matrici senza usare `new` nei loop
    this._dummy = new THREE.Object3D();
  }

  /**
   * Pennello radiale "a pennarello" (MinEquation) per le impronte e il disegno
   * con i sassi: abbassa dolcemente la sabbia toccata senza sovrascrivere solchi
   * più profondi e senza accumulare artefatti sui punti sovrapposti.
   */
  _setupImprintBrush() {
    const size = 64;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');

    // Sfondo bianco pieno (1.0): con MinEquation lascia intatta la sabbia circostante
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, size, size);

    const half = size / 2;
    const gradient = ctx.createRadialGradient(half, half, 0, half, half, half - 1);
    gradient.addColorStop(0.0, '#0a0a0a');
    gradient.addColorStop(0.46, '#1e1e1e');
    gradient.addColorStop(0.76, '#8a8a8a');
    gradient.addColorStop(1.0, '#ffffff');

    ctx.fillStyle = gradient;
    ctx.beginPath();
    ctx.arc(half, half, half - 1, 0, Math.PI * 2);
    ctx.fill();

    const imprintTexture = new THREE.CanvasTexture(canvas);
    imprintTexture.minFilter = THREE.LinearFilter;
    imprintTexture.magFilter = THREE.LinearFilter;

    this.imprintMaterial = new THREE.MeshBasicMaterial({
      map: imprintTexture,
      transparent: true,
      blending: THREE.CustomBlending,
      blendEquation: THREE.MinEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor,
      depthTest: false,
      depthWrite: false,
    });

    const imprintGeo = new THREE.PlaneGeometry(1, 1);
    this.maxImprints = 256;
    this.imprintBrush = new THREE.InstancedMesh(imprintGeo, this.imprintMaterial, this.maxImprints);
    this.imprintBrush.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.imprintBrush.visible = false;
    this.scene.add(this.imprintBrush);
  }

  /**
   * Pennello radiale "gomma/spiana-sabbia" (MaxEquation) per le mani e le dita:
   * è il duale esatto del pennello dei sassi (riporta dolcemente verso 1.0 = sabbia
   * liscia e piatta dove la mano tocca, senza creare bordi netti né accumuli).
   */
  _setupEraseBrush() {
    const size = 64;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');

    // Sfondo nero pieno (0.0): con MaxEquation lascia invariata la sabbia circostante
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, size, size);

    const half = size / 2;
    const gradient = ctx.createRadialGradient(half, half, 0, half, half, half - 1);
    gradient.addColorStop(0.0, '#ffffff');
    gradient.addColorStop(0.52, '#f5f5f5');
    gradient.addColorStop(0.80, '#787878');
    gradient.addColorStop(1.0, '#000000');

    ctx.fillStyle = gradient;
    ctx.beginPath();
    ctx.arc(half, half, half - 1, 0, Math.PI * 2);
    ctx.fill();

    const eraseTexture = new THREE.CanvasTexture(canvas);
    eraseTexture.minFilter = THREE.LinearFilter;
    eraseTexture.magFilter = THREE.LinearFilter;

    this.eraseMaterial = new THREE.MeshBasicMaterial({
      map: eraseTexture,
      transparent: true,
      blending: THREE.CustomBlending,
      blendEquation: THREE.MaxEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor,
      depthTest: false,
      depthWrite: false,
    });

    const eraseGeo = new THREE.PlaneGeometry(1, 1);
    this.maxErases = 256;
    this.eraseBrush = new THREE.InstancedMesh(eraseGeo, this.eraseMaterial, this.maxErases);
    this.eraseBrush.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.eraseBrush.visible = false;
    this.scene.add(this.eraseBrush);
  }

  getTexture() {
    return this.targetA.texture;
  }

  clear() {
    const currentRenderTarget = this.renderer.getRenderTarget();
    const oldClearAlpha = this.renderer.getClearAlpha();
    this.renderer.getClearColor(this._oldClearColor);

    const xrEnabled = this.renderer.xr.enabled;
    this.renderer.xr.enabled = false;

    this.renderer.setClearColor(this.baseColor, 1.0);
    
    this.renderer.setRenderTarget(this.targetA);
    this.renderer.clear();
    this.renderer.setRenderTarget(this.targetB);
    this.renderer.clear();

    this.renderer.setRenderTarget(currentRenderTarget);
    this.renderer.setClearColor(this._oldClearColor, oldClearAlpha);

    this.renderer.xr.enabled = xrEnabled;
  }

  drawStrokes(segments) {
    if (!segments || segments.length === 0) return;

    const currentRenderTarget = this.renderer.getRenderTarget();
    const oldClearAlpha = this.renderer.getClearAlpha();
    this.renderer.getClearColor(this._oldClearColor);

    const xrEnabled = this.renderer.xr.enabled;
    this.renderer.xr.enabled = false;

    this.bgMaterial.map = this.targetA.texture;

    this.renderer.setRenderTarget(this.targetB);
    this.renderer.setClearColor(this.baseColor, 1.0);
    
    this.renderer.autoClear = false; 
    this.renderer.clear(); 
    
    // Disegna lo sfondo
    this.bgMesh.visible = true;
    this.brush.visible = false;
    this.imprintBrush.visible = false;
    this.eraseBrush.visible = false;
    this.renderer.render(this.scene, this.camera);
    
    // Disegna i nastri (Ribbon)
    this.bgMesh.visible = false;
    this.brush.visible = true;
    this.imprintBrush.visible = false;
    this.eraseBrush.visible = false;
    
    // Limitiamo il numero di segmenti al massimo consentito per sicurezza
    const count = Math.min(segments.length, this.maxStrokes);
    this.brush.count = count;

    for (let i = 0; i < count; i++) {
      const seg = segments[i];
      
      // 1. Calcola il vettore di spostamento
      const dx = seg.end.x - seg.start.x;
      const dy = -(seg.end.z - seg.start.z);
      
      const distance = Math.hypot(dx, dy);
      const angle = Math.atan2(dy, dx);
      
      // 2. Trova il centro
      const midX = seg.start.x + dx / 2;
      const midY = -seg.start.z + dy / 2;
      
      // 3. Applica la trasformazione al dummy
      this._dummy.position.set(midX, midY, 0);
      this._dummy.rotation.set(0, 0, angle);
      this._dummy.scale.set(distance + 0.001, 0.04, 1);
      this._dummy.updateMatrix();
      
      // 4. Salva la matrice nell'InstancedMesh
      this.brush.setMatrixAt(i, this._dummy.matrix);
    }
    
    // Notifica alla GPU che le matrici sono cambiate e renderizza UNA SOLA VOLTA
    this.brush.instanceMatrix.needsUpdate = true;
    this.renderer.render(this.scene, this.camera);
    
    this.renderer.autoClear = true;
    
    this.renderer.setRenderTarget(currentRenderTarget);
    this.renderer.setClearColor(this._oldClearColor, oldClearAlpha);
    this.renderer.xr.enabled = xrEnabled;
    
    const temp = this.targetA;
    this.targetA = this.targetB;
    this.targetB = temp;
  }

  /**
   * Esegue un passaggio FBO condiviso per pennelli a timbro istanziati
   * (usato sia da `drawImprints` con MinEquation sia da `eraseImprints` con MaxEquation).
   */
  _renderStampBrush(brushMesh, maxCount, stamps) {
    if (!stamps || stamps.length === 0) return;

    const currentRenderTarget = this.renderer.getRenderTarget();
    const oldClearAlpha = this.renderer.getClearAlpha();
    this.renderer.getClearColor(this._oldClearColor);

    const xrEnabled = this.renderer.xr.enabled;
    this.renderer.xr.enabled = false;

    this.bgMaterial.map = this.targetA.texture;

    this.renderer.setRenderTarget(this.targetB);
    this.renderer.setClearColor(this.baseColor, 1.0);

    this.renderer.autoClear = false;
    this.renderer.clear();

    // 1. Copia lo stato precedente della sabbia
    this.bgMesh.visible = true;
    this.brush.visible = false;
    this.imprintBrush.visible = false;
    this.eraseBrush.visible = false;
    this.renderer.render(this.scene, this.camera);

    // 2. Applica tutti i timbri in un singolo draw call
    this.bgMesh.visible = false;
    brushMesh.visible = true;

    const count = Math.min(stamps.length, maxCount);
    brushMesh.count = count;

    for (let i = 0; i < count; i++) {
      const st = stamps[i];
      const dx = st.diameterX;
      const dz = st.diameterZ ?? dx;

      this._dummy.position.set(st.x, -st.z, 0);
      this._dummy.rotation.set(0, 0, st.rotation || 0);
      this._dummy.scale.set(dx, dz, 1);
      this._dummy.updateMatrix();
      brushMesh.setMatrixAt(i, this._dummy.matrix);
    }

    brushMesh.instanceMatrix.needsUpdate = true;
    this.renderer.render(this.scene, this.camera);

    brushMesh.visible = false;
    this.renderer.autoClear = true;

    this.renderer.setRenderTarget(currentRenderTarget);
    this.renderer.setClearColor(this._oldClearColor, oldClearAlpha);
    this.renderer.xr.enabled = xrEnabled;

    const temp = this.targetA;
    this.targetA = this.targetB;
    this.targetB = temp;
  }

  /**
   * Imprime una o più impronte morbide circolari/ellittiche nella sabbia
   * (usato dai sassi appoggiati o trascinati come "pennarello").
   * @param {Array<{x:number, z:number, diameterX:number, diameterZ?:number, rotation?:number}>} imprints
   */
  drawImprints(imprints) {
    this._renderStampBrush(this.imprintBrush, this.maxImprints, imprints);
  }

  /**
   * Spiana/cancella dolcemente i disegni sulla sabbia nelle zone toccate dalle
   * mani o dalle dita (duale di `drawImprints`, via `MaxEquation`).
   * @param {Array<{x:number, z:number, diameterX:number, diameterZ?:number, rotation?:number}>} stamps
   */
  eraseImprints(stamps) {
    this._renderStampBrush(this.eraseBrush, this.maxErases, stamps);
  }

  /**
   * Legge i pixel della texture dalla GPU, li converte e restituisce
   * un Blob (PNG) tramite Promise, evitando di bloccare il thread principale.
   * @returns {Promise<Blob>} L'immagine della mappa in formato Blob binario.
   */
  exportBlob() {
    return new Promise((resolve) => {
      const width = this.resolution;
      const height = this.resolution;
      
      // 1. Prepariamo un buffer per ricevere i dati dalla scheda video
      const buffer = new Uint8Array(width * height * 4);
      this.renderer.readRenderTargetPixels(this.targetA, 0, 0, width, height, buffer);

      // 2. Spostiamo i pixel su un canvas per poterli esportare
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      const imgData = ctx.createImageData(width, height);

      // ATTENZIONE: WebGL legge i pixel dal basso verso l'alto, Canvas dall'alto verso il basso.
      for (let y = 0; y < height; y++) {
        const webglY = height - y - 1;
        const webglIndex = webglY * width * 4;
        const canvasIndex = y * width * 4;
        imgData.data.set(buffer.subarray(webglIndex, webglIndex + width * 4), canvasIndex);
      }
      
      ctx.putImageData(imgData, 0, 0);

      // 3. Esportazione asincrona in Blob (molto più leggera di toDataURL)
      canvas.toBlob((blob) => {
        resolve(blob);
      }, 'image/png');
    });
  }

  /**
   * Riceve un Blob salvato da IndexedDB e lo ri-stampa sull'FBO.
   * @param {Blob} blobData Il Blob binario dell'immagine.
   */
  restoreFromBlob(blobData) {
    if (!blobData || !(blobData instanceof Blob)) {
      console.warn('[ZenXR] Dati della sabbia mancanti o corrotti. Salto il ripristino.');
      return;
    }

    const img = new Image();
    // Creiamo un URL temporaneo per il file binario
    const objectUrl = URL.createObjectURL(blobData);

    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = this.resolution;
      canvas.height = this.resolution;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0);

      const texture = new THREE.CanvasTexture(canvas);
      texture.minFilter = THREE.LinearFilter;
      texture.magFilter = THREE.LinearFilter;

      // Disabilitiamo temporaneamente il WebXR come facciamo durante il disegno
      const xrEnabled = this.renderer.xr.enabled;
      this.renderer.xr.enabled = false;

      // Sostituiamo temporaneamente lo sfondo con la nostra texture caricata
      this.bgMaterial.map = texture;

      const currentRenderTarget = this.renderer.getRenderTarget();

      // Disegniamo la texture caricata sia sul targetA che sul targetB (per allinearli)
      this.renderer.setRenderTarget(this.targetA);
      this.renderer.clear();
      this.bgMesh.visible = true;
      this.brush.visible = false;
      this.imprintBrush.visible = false;
      this.eraseBrush.visible = false;
      this.renderer.render(this.scene, this.camera);

      this.renderer.setRenderTarget(this.targetB);
      this.renderer.clear();
      this.renderer.render(this.scene, this.camera);

      // Ripristiniamo lo stato
      this.renderer.setRenderTarget(currentRenderTarget);
      this.renderer.xr.enabled = xrEnabled;
      
      this.bgMaterial.map = this.targetA.texture;
      texture.dispose();
      
      // Pulizia della memoria: eliminiamo l'URL temporaneo
      URL.revokeObjectURL(objectUrl);
    };
    
    img.src = objectUrl;
  }
}