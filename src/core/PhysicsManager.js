/**
 * Responsabilità unica (SRP): inizializzare e aggiornare il motore fisico
 * Rapier3D in modo agnostico.
 * Il manager non conosce le entità, ma si limita a parsare i contratti fisici
 * definiti in `userData.physics` per costruire le scene dinamiche.
 */
import * as THREE from 'three';
import RAPIER from 'rapier';
import { serializeGeometryPositions } from '../utils/GeometrySerializer.js';

export class PhysicsManager {
  constructor() {
    this.world = null;
    this.eventQueue = null;
    this.gongPlateColliderHandle = null;
    this.onGongHitCallback = null;
    this.onRockImpactCallback = null;
    this.meshBodyMap = new Map();
    this.colliderMap = new Map();
    this.grabbedObjects = new Map();
    this.gardenLimits = null;
    this.rakeMesh = null;
    this._impactGraceUntil = 0;

    // Variabili pre-allocate per evitare garbage collection nel loop
    this._worldPos = new THREE.Vector3();
    this._worldQuat = new THREE.Quaternion();
    this._parentQuat = new THREE.Quaternion();
    this._correctedWorld = new THREE.Vector3();
    this._impactPos = new THREE.Vector3();

    // Nuove variabili pre-allocate per la fisica del grab
    this._tempQ0 = new THREE.Quaternion();
    this._tempQ1 = new THREE.Quaternion();
    this._tempQDiff = new THREE.Quaternion();
    
    this.clock = new THREE.Clock();
  }

  async init() {
    await RAPIER.init();
    const gravity = { x: 0.0, y: -2.0, z: 0.0 };
    this.world = new RAPIER.World(gravity);
    this.eventQueue = new RAPIER.EventQueue();
    console.log('[ZenXR] Motore fisico (Rapier) inizializzato. Data-driven OCP.');
  }

  /**
   * Traversa il gruppo e costruisce la simulazione leggendo i metadati fisici.
   */
  addGardenElements(gardenGroup) {
    // Breve periodo di assestamento iniziale per non far suonare le rocce appena generate
    this._impactGraceUntil = performance.now() + 550;

    gardenGroup.traverse((child) => {
      const phys = child.userData?.physics;
      if (!phys) return;
      if (phys.shape === 'tray') {
        this._addStaticFloor(child, phys);
      } else if (phys.isCompoundRoot) {
        this._createCompoundBody(child);
      } else if (child.isMesh && !phys.isPartOfCompound) {
        this._createGenericBody(child);
      }
    });
  }

  /**
   * Costruisce il descrittore del Collider leggendo la forma geometrica.
   */
  _createColliderDesc(mesh, phys, localPos = null, localQuat = null) {
    let colliderDesc = null;
    if (phys.shape === 'convexHull') {
      const positions = phys.hullPoints || new Float32Array(serializeGeometryPositions(mesh.geometry));
      colliderDesc = RAPIER.ColliderDesc.convexHull(positions);
    } else if (phys.shape === 'cuboid') {
      const [hx, hy, hz] = phys.extents;
      colliderDesc = RAPIER.ColliderDesc.cuboid(hx, hy, hz);
    } else if (phys.shape === 'cylinder') {
      colliderDesc = RAPIER.ColliderDesc.cylinder(phys.halfHeight, phys.radius);
    } else if (phys.shape === 'trimesh') {
      const posAttr = mesh.geometry.attributes.position;
      if (posAttr && posAttr.count >= 3) {
        const vertices = new Float32Array(posAttr.array);
        let indices;
        if (mesh.geometry.index) {
          indices = new Uint32Array(mesh.geometry.index.array);
        } else {
          indices = new Uint32Array(posAttr.count);
          for (let i = 0; i < posAttr.count; i++) indices[i] = i;
        }
        if (indices.length >= 3) {
          colliderDesc = RAPIER.ColliderDesc.trimesh(vertices, indices);
        }
      }
    }
    if (colliderDesc) {
      // Calcolo offset di traslazione
      const tx = (localPos ? localPos.x : 0) + (phys.offsetX || 0);
      const ty = (localPos ? localPos.y : 0) + (phys.offsetY || 0);
      const tz = (localPos ? localPos.z : 0) + (phys.offsetZ || 0);
      if (tx !== 0 || ty !== 0 || tz !== 0) {
        colliderDesc.setTranslation(tx, ty, tz);
      }
      if (localQuat) {
        colliderDesc.setRotation(localQuat);
      }
    }
    return colliderDesc;
  }

  /**
   * Crea un corpo rigido standard per le Mesh singole (Rocce, Rami, Fiammiferi).
   */
  _createGenericBody(mesh) {
    const phys = mesh.userData.physics;
    mesh.getWorldPosition(this._worldPos);
    mesh.getWorldQuaternion(this._worldQuat);
    let bodyDesc;
    if (phys.type === 'dynamic') bodyDesc = RAPIER.RigidBodyDesc.dynamic();
    else if (phys.type === 'fixed') bodyDesc = RAPIER.RigidBodyDesc.fixed();
    else bodyDesc = RAPIER.RigidBodyDesc.kinematicPositionBased();
    bodyDesc.setTranslation(this._worldPos.x, this._worldPos.y, this._worldPos.z)
            .setRotation(this._worldQuat)
            .setLinearDamping(phys.linearDamping || 0.0)
            .setAngularDamping(phys.angularDamping || 0.0);
    if (phys.ccdEnabled) bodyDesc.setCcdEnabled(phys.ccdEnabled);
    const rigidBody = this.world.createRigidBody(bodyDesc);
    const colliderDesc = this._createColliderDesc(mesh, phys);
    if (colliderDesc) {
      if (phys.density) colliderDesc.setDensity(phys.density);
      if (phys.friction) colliderDesc.setFriction(phys.friction);
      if (phys.restitution) colliderDesc.setRestitution(phys.restitution);
      if (phys.collisionGroups !== undefined) colliderDesc.setCollisionGroups(phys.collisionGroups);
      if (phys.activeEvents) {
        colliderDesc.setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS);
      }
      const collider = this.world.createCollider(colliderDesc, rigidBody);
      this.colliderMap.set(collider.handle, {
        mesh,
        body: rigidBody,
        kind: mesh.userData?.kind || 'unknown',
        id: phys.id || null,
      });
    }
    this.meshBodyMap.set(mesh, rigidBody);
  }

  /**
   * Crea un corpo rigido composto (Rastrello, Gong) raccogliendo i collider dei figli.
   */
  _createCompoundBody(group) {
    const phys = group.userData.physics;
    group.getWorldPosition(this._worldPos);
    group.getWorldQuaternion(this._worldQuat);
    let bodyDesc;
    if (phys.type === 'dynamic') bodyDesc = RAPIER.RigidBodyDesc.dynamic();
    else if (phys.type === 'fixed') bodyDesc = RAPIER.RigidBodyDesc.fixed();
    else bodyDesc = RAPIER.RigidBodyDesc.kinematicPositionBased();
    bodyDesc.setTranslation(this._worldPos.x, this._worldPos.y, this._worldPos.z)
            .setRotation(this._worldQuat)
            .setLinearDamping(phys.linearDamping || 0.0)
            .setAngularDamping(phys.angularDamping || 0.0);
            
    if (phys.gravityScale !== undefined) bodyDesc.setGravityScale(phys.gravityScale);
    if (phys.ccdEnabled) bodyDesc.setCcdEnabled(phys.ccdEnabled);
    const rigidBody = this.world.createRigidBody(bodyDesc);
    
    // Inizializzazione specifica per la presa del rastrello
    if (group.userData.kind === 'rake') {
      this.rakeMesh = group;
      rigidBody.setBodyType(RAPIER.RigidBodyType.KinematicPositionBased, true);
    }
    const tempMatrix = new THREE.Matrix4();
    const localPos = new THREE.Vector3();
    const localQuat = new THREE.Quaternion();
    const localScale = new THREE.Vector3();
    group.updateMatrixWorld(true);
    group.traverse((child) => {
      const childPhys = child.userData?.physics;
      if (child.isMesh && childPhys) {
        child.updateMatrixWorld(true);
        tempMatrix.copy(group.matrixWorld).invert().multiply(child.matrixWorld);
        tempMatrix.decompose(localPos, localQuat, localScale);
        const colliderDesc = this._createColliderDesc(child, childPhys, localPos, localQuat);
        if (colliderDesc) {
          // Eredita le proprietà fisiche dal padre composto
          if (phys.density) colliderDesc.setDensity(phys.density);
          if (phys.friction) colliderDesc.setFriction(phys.friction);
          if (phys.restitution) colliderDesc.setRestitution(phys.restitution);
          if (phys.collisionGroups) colliderDesc.setCollisionGroups(phys.collisionGroups);
          
          if (childPhys.activeEvents) {
            colliderDesc.setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS);
          }
          const collider = this.world.createCollider(colliderDesc, rigidBody);
          this.colliderMap.set(collider.handle, {
            mesh: group,
            childMesh: child,
            body: rigidBody,
            kind: child.userData?.kind || group.userData?.kind || 'unknown',
            id: childPhys.id || null,
          });
          
          // Tracciamento specifico per gli eventi del gong
          if (childPhys.id === 'gong_plate') {
            this.gongPlateColliderHandle = collider.handle;
          }
        }
        childPhys.isPartOfCompound = true;
      }
    });
    this.meshBodyMap.set(group, rigidBody);
  }

  /**
   * Genera il recinto invisibile della vasca per contenere gli oggetti.
   */
  _addStaticFloor(mesh, phys) {
    mesh.geometry.computeBoundingBox();
    const bbox = mesh.geometry.boundingBox;
    const hx = (bbox.max.x - bbox.min.x) / 2;
    const hy = (bbox.max.y - bbox.min.y) / 2;
    const hz = (bbox.max.z - bbox.min.z) / 2;
    
    mesh.getWorldPosition(this._worldPos);
    mesh.getWorldQuaternion(this._worldQuat);
    
    this.gardenLimits = {
      hx: hx - 0.02,
      hz: hz - 0.02,
      minY: mesh.position.y + hy,
      waterLevelY: mesh.position.y + hy + 0.011
    };
    const bodyDesc = RAPIER.RigidBodyDesc.kinematicPositionBased()
      .setTranslation(this._worldPos.x, this._worldPos.y, this._worldPos.z)
      .setRotation(this._worldQuat);
      
    const rigidBody = this.world.createRigidBody(bodyDesc);
    const registerTrayCollider = (desc) => {
      const col = this.world.createCollider(desc, rigidBody);
      this.colliderMap.set(col.handle, {
        mesh,
        body: rigidBody,
        kind: 'sand_tray',
        id: null,
      });
    };

    if (!phys.hasCustomFloor) {
      const floorCollider = RAPIER.ColliderDesc.cuboid(hx, hy, hz);
      registerTrayCollider(floorCollider);
    } else if (typeof phys.rakeFloorY === 'number') {
      // Piano singolo piatto e ad attrito ZERO dedicato ESCLUSIVAMENTE al rastrello
      // (bit 3 = 0x0008, filtro bit 2 = 0x0004): ferma i denti sul fondo della sabbia
      // senza mai impuntarli sui triangoli del trimesh e senza bloccare i sassi sul laghetto.
      const rakeHalfH = Math.max(0.01, phys.rakeFloorY / 2);
      const localCenterY = rakeHalfH - mesh.position.y;
      const rakeFloor = RAPIER.ColliderDesc.cuboid(hx, rakeHalfH, hz)
        .setTranslation(0, localCenterY, 0)
        .setFriction(0.0)
        .setRestitution(0.0)
        .setCollisionGroups(0x00080004);
      if (RAPIER.CoefficientCombineRule) {
        rakeFloor.setFrictionCombineRule(RAPIER.CoefficientCombineRule.Min);
      }
      registerTrayCollider(rakeFloor);
    }
    const wallGroups = phys.wallGroups || 0x00020001;
    const wallH = phys.wallHeight || 1.0;
    const wallT = phys.wallThickness || 0.05;
    // Le pareti scendono sotto la base per contenere anche i sassi affondati nel laghetto
    const wallCenterY = wallH - 0.28;
    registerTrayCollider(RAPIER.ColliderDesc.cuboid(wallT, wallH, hz).setTranslation(-hx - wallT, wallCenterY, 0).setCollisionGroups(wallGroups));
    registerTrayCollider(RAPIER.ColliderDesc.cuboid(wallT, wallH, hz).setTranslation(hx + wallT, wallCenterY, 0).setCollisionGroups(wallGroups));
    registerTrayCollider(RAPIER.ColliderDesc.cuboid(hx + wallT * 2, wallH, wallT).setTranslation(0, wallCenterY, -hz - wallT).setCollisionGroups(wallGroups));
    registerTrayCollider(RAPIER.ColliderDesc.cuboid(hx + wallT * 2, wallH, wallT).setTranslation(0, wallCenterY, hz + wallT).setCollisionGroups(wallGroups));
    this.meshBodyMap.set(mesh, rigidBody);
  }

  setObjectGrabbed(mesh, isGrabbed, handQuat = null) {
    const body = this.meshBodyMap.get(mesh);
    if (!body) return;
    
    if (isGrabbed) {
      if (mesh === this.rakeMesh) {
        body.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
      }
      body.setGravityScale(0, true);
      body._restTime = 0;
      body.wakeUp();
      // Se si afferra una roccia (es. da una torre in equilibrio), sveglia le altre rocce
      // così eventuali pietre appoggiate sopra reagiscono subito alla gravità
      if (mesh.userData?.kind === 'rock') {
        for (const [m, b] of this.meshBodyMap) {
          if (m.userData?.kind === 'rock' && b !== body) {
            b._restTime = 0;
            b.wakeUp();
          }
        }
      }
      
      const offsetQuat = new THREE.Quaternion();
      if (handQuat && mesh !== this.rakeMesh) {
        const objectQuat = body.rotation();
        const qObj = new THREE.Quaternion(objectQuat.x, objectQuat.y, objectQuat.z, objectQuat.w);
        offsetQuat.copy(handQuat).invert().multiply(qObj);
      }
      
      this.grabbedObjects.set(mesh, {
        pos: new THREE.Vector3(),
        quat: new THREE.Quaternion(),
        offsetQuat: offsetQuat
      });
    } else {
      if (mesh === this.rakeMesh) {
        body.setBodyType(RAPIER.RigidBodyType.KinematicPositionBased, true);
        body.setLinvel({ x: 0, y: 0, z: 0 }, true);
        body.setAngvel({ x: 0, y: 0, z: 0 }, true);
      } else {
        body.setGravityScale(1.0, true);
        body._inWater = false;
        body._restTime = 0;
      }
      this.grabbedObjects.delete(mesh);
      body.wakeUp();
    }
  }

  moveGrabbedObject(mesh, targetWorldPos, targetWorldQuat = null) {
    if (this.grabbedObjects.has(mesh)) {
      const data = this.grabbedObjects.get(mesh);
      data.pos.copy(targetWorldPos);
      if (targetWorldQuat) {
        data.quat.copy(targetWorldQuat);
      }
    }
  }

  _applyGrabVelocities(dt) {
    for (const [mesh, targetData] of this.grabbedObjects) {
      const body = this.meshBodyMap.get(mesh);
      if (!body) return;
      
      const currentPos = body.translation();
      const smooth = 0.4;
      const vx = ((targetData.pos.x - currentPos.x) / dt) * smooth;
      const vy = ((targetData.pos.y - currentPos.y) / dt) * smooth;
      const vz = ((targetData.pos.z - currentPos.z) / dt) * smooth;
      
      body.setLinvel({ x: vx, y: vy, z: vz }, true);
      
      if (targetData.quat) {
        const currentQuat = body.rotation();
        
        this._tempQ0.set(currentQuat.x, currentQuat.y, currentQuat.z, currentQuat.w);
        this._tempQ1.copy(targetData.quat).multiply(targetData.offsetQuat);
        
        this._tempQDiff.copy(this._tempQ0).invert(); 
        this._tempQDiff.premultiply(this._tempQ1);
        
        const angle = 2 * Math.acos(THREE.MathUtils.clamp(this._tempQDiff.w, -1, 1));
        const s = Math.sqrt(1 - this._tempQDiff.w * this._tempQDiff.w);
        
        let rx = this._tempQDiff.x, ry = this._tempQDiff.y, rz = this._tempQDiff.z;
        if (s > 0.001) { rx /= s; ry /= s; rz /= s; }
        
        let normAngle = angle;
        if (normAngle > Math.PI) normAngle -= 2 * Math.PI;
        
        const smoothRot = 0.3;
        body.setAngvel({
          x: (rx * normAngle / dt) * smoothRot,
          y: (ry * normAngle / dt) * smoothRot,
          z: (rz * normAngle / dt) * smoothRot
        }, true);
      }
    }
  }

  _capturePreStepVelocities() {
    for (const [, body] of this.meshBodyMap) {
      if (body.bodyType() === RAPIER.RigidBodyType.Dynamic && !body.isSleeping()) {
        const lv = body.linvel();
        body._preVx = lv.x;
        body._preVy = lv.y;
        body._preVz = lv.z;
        const av = body.angvel();
        body._preAvx = av.x;
        body._preAvy = av.y;
        body._preAvz = av.z;
      } else {
        body._preVx = 0;
        body._preVy = 0;
        body._preVz = 0;
        body._preAvx = 0;
        body._preAvy = 0;
        body._preAvz = 0;
      }
    }
  }

  _processCollisionEvents() {
    if (!this.eventQueue) return;

    const inGrace = performance.now() < this._impactGraceUntil;

    this.eventQueue.drainCollisionEvents((handle1, handle2, started) => {
      if (!started) return;

      // 1. Impatto sul piatto del gong
      if (handle1 === this.gongPlateColliderHandle || handle2 === this.gongPlateColliderHandle) {
        if (this.onGongHitCallback) {
          const otherHandle = handle1 === this.gongPlateColliderHandle ? handle2 : handle1;
          const other = this.colliderMap.get(otherHandle);
          let strikerSpeed = 0.6;
          if (other?.body) {
            const linSpeed = Math.hypot(
              other.body._preVx || 0,
              other.body._preVy || 0,
              other.body._preVz || 0
            );
            // Considera anche la rotazione del manico del rastrello (braccio ~20 cm)
            const angTipSpeed =
              Math.hypot(
                other.body._preAvx || 0,
                other.body._preAvy || 0,
                other.body._preAvz || 0
              ) * 0.2;
            strikerSpeed = linSpeed + angTipSpeed;
          }
          const strength = THREE.MathUtils.clamp(0.45 + strikerSpeed * 0.6, 0.45, 1.0);
          this.onGongHitCallback(strength);
        }
        return;
      }

      // 2. Urti fisici delle rocce (filtrati durante il breve assestamento iniziale)
      if (inGrace || !this.onRockImpactCallback) return;

      const e1 = this.colliderMap.get(handle1);
      const e2 = this.colliderMap.get(handle2);
      if (!e1 || !e2) return;

      const isRock1 = e1.kind === 'rock';
      const isRock2 = e2.kind === 'rock';
      if (!isRock1 && !isRock2) return;

      const b1 = e1.body;
      const b2 = e2.body;
      const relSpeed = Math.hypot(
        (b1._preVx || 0) - (b2._preVx || 0),
        (b1._preVy || 0) - (b2._preVy || 0),
        (b1._preVz || 0) - (b2._preVz || 0)
      );

      // Filtra micro-contatti di assestamento di Rapier
      if (relSpeed < 0.055) return;

      // Calibrato sulla gravità addolcita di ZenXR (g = -2.0 m/s²)
      const intensity = THREE.MathUtils.clamp(
        Math.pow((relSpeed - 0.04) / 0.72, 0.72),
        0.08,
        1.0
      );

      const rockEntry = isRock1 ? e1 : e2;
      const otherEntry = isRock1 ? e2 : e1;

      const t1 = rockEntry.body.translation();
      if (isRock1 && isRock2) {
        const t2 = otherEntry.body.translation();
        this._impactPos.set(
          (t1.x + t2.x) * 0.5,
          (t1.y + t2.y) * 0.5,
          (t1.z + t2.z) * 0.5
        );
      } else {
        this._impactPos.set(t1.x, t1.y, t1.z);
      }

      let surface = 'wood';
      if (otherEntry.kind === 'rock') {
        surface = 'rock';
      } else if (otherEntry.kind === 'sand_physics_floor' || otherEntry.kind === 'pond_wet_sand') {
        surface = 'sand';
      } else if (otherEntry.kind === 'pond_bed') {
        surface = 'pond_bed';
      }

      this.onRockImpactCallback({
        intensity,
        worldPos: this._impactPos,
        surface,
        rockRadius: rockEntry.mesh?.userData?.radius || 0.032,
      });
    });
  }

  _enforceGardenLimits(mesh, body) {
    if (!this.gardenLimits || mesh === this.rakeMesh) return;
    let oob = false;
    
    if (this._worldPos.x < -this.gardenLimits.hx) { this._worldPos.x = -this.gardenLimits.hx; oob = true; }
    if (this._worldPos.x > this.gardenLimits.hx) { this._worldPos.x = this.gardenLimits.hx; oob = true; }
    if (this._worldPos.z < -this.gardenLimits.hz) { this._worldPos.z = -this.gardenLimits.hz; oob = true; }
    if (this._worldPos.z > this.gardenLimits.hz) { this._worldPos.z = this.gardenLimits.hz; oob = true; }
    
    if (this._worldPos.y < this.gardenLimits.minY - 0.30) {
      this._worldPos.y = this.gardenLimits.minY + 0.1;
      oob = true;
    }
    
    if (oob) {
      body.setLinvel({ x: 0, y: 0, z: 0 }, true);
      body.setAngvel({ x: 0, y: 0, z: 0 }, true);
      this._correctedWorld.copy(this._worldPos);
      mesh.parent.localToWorld(this._correctedWorld);
      body.setTranslation({ x: this._correctedWorld.x, y: this._correctedWorld.y, z: this._correctedWorld.z }, true);
    }
  }

  update() {
    if (!this.world) return;
    let dt = this.clock.getDelta();
    if (dt === 0) dt = 1 / 60;
    
    this._applyGrabVelocities(dt);
    this._capturePreStepVelocities();
    this.world.step(this.eventQueue);
    this._processCollisionEvents();
    
    for (const [mesh, body] of this.meshBodyMap) {
      if (body.bodyType() === RAPIER.RigidBodyType.Dynamic) {
        // I corpi già addormentati non vanno toccati: zero tremolii e zero lavoro inutile
        if (body.isSleeping()) continue;

        const t = body.translation();
        const r = body.rotation();
        
        this._worldPos.set(t.x, t.y, t.z);
        this._worldQuat.set(r.x, r.y, r.z, r.w);
        
        if (mesh.parent) {
          mesh.parent.worldToLocal(this._worldPos);
          mesh.parent.getWorldQuaternion(this._parentQuat);
          this._worldQuat.premultiply(this._parentQuat.invert());
          this._enforceGardenLimits(mesh, body);

          // Resistenza idrodinamica dolce + addormentamento pulito a riposo per i sassi
          if (this.gardenLimits && mesh.userData?.kind === 'rock' && !this.grabbedObjects.has(mesh)) {
            const isSubmerged = this._worldPos.y < this.gardenLimits.waterLevelY - 0.005;
            if (isSubmerged !== !!body._inWater) {
              body._inWater = isSubmerged;
              const phys = mesh.userData.physics;
              if (isSubmerged) {
                body.setGravityScale(0.42, true);
                body.setLinearDamping(2.8);
                body.setAngularDamping(2.0);
              } else {
                body.setGravityScale(phys?.gravityScale ?? 1.0, true);
                body.setLinearDamping(phys?.linearDamping || 0.6);
                body.setAngularDamping(phys?.angularDamping || 0.65);
              }
            }

            // Rilevamento riposo: spegne micro-oscillazioni residue dei sassi fermi
            const lv = body.linvel();
            const av = body.angvel();
            const linSq = lv.x * lv.x + lv.y * lv.y + lv.z * lv.z;
            const angSq = av.x * av.x + av.y * av.y + av.z * av.z;
            if (linSq < 0.00032 && angSq < 0.025 && Math.abs(lv.y) < 0.012) {
              body._restTime = (body._restTime || 0) + dt;
              if (body._restTime > 0.28) {
                body.setLinvel({ x: 0, y: 0, z: 0 }, false);
                body.setAngvel({ x: 0, y: 0, z: 0 }, false);
                body.sleep();
              }
            } else {
              body._restTime = 0;
            }
          }
        }
        
        mesh.position.copy(this._worldPos);
        mesh.quaternion.copy(this._worldQuat);
      } else if (body.bodyType() === RAPIER.RigidBodyType.KinematicPositionBased) {
        mesh.getWorldPosition(this._worldPos);
        mesh.getWorldQuaternion(this._worldQuat);

        // Aggiorna Rapier solo se il corpo cinematico si è davvero spostato (> 1.5 mm / 0.15°):
        // evita che il micro-rumore dell'ancora WebXR svegli e faccia tremolare i sassi ad ogni frame.
        if (!body._lastPos) {
          body._lastPos = this._worldPos.clone();
          body._lastQuat = this._worldQuat.clone();
          body.setNextKinematicTranslation(this._worldPos);
          body.setNextKinematicRotation(this._worldQuat);
        } else {
          const movedSq = body._lastPos.distanceToSquared(this._worldPos);
          const rotDot = Math.abs(body._lastQuat.dot(this._worldQuat));
          if (movedSq > 0.00000225 || rotDot < 0.999996) {
            body._lastPos.copy(this._worldPos);
            body._lastQuat.copy(this._worldQuat);
            body.setNextKinematicTranslation(this._worldPos);
            body.setNextKinematicRotation(this._worldQuat);
          }
        }
      }
    }
  }

  clear() {
    if (!this.world) return;
    this.world.forEachRigidBody((body) => {
      this.world.removeRigidBody(body);
    });
    this.meshBodyMap.clear();
    this.colliderMap.clear();
    this.grabbedObjects.clear();
    this.gongPlateColliderHandle = null;
    this.onGongHitCallback = null;
    this.onRockImpactCallback = null;
    this.rakeMesh = null;
  }
}