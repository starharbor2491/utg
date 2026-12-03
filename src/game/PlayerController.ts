import type { Entity } from 'playcanvas';
import { GRAVITY, solveBallisticAim, solveRocketAim } from './Ballistics';
import { clamp, quatFromEuler, Quat, radToDeg, Vec3 } from './engine/math';
import type { TankEntity, TankIntent, TerrainQuery } from './types';
import { AIRCRAFT_ROTATION_GAIN } from './types';

const BASE_FOV_DEG = 58;
const TURRET_LOCK_CONE_COS = Math.cos((10 * Math.PI) / 180);
const TURRET_LOCK_ACQUIRE_RANGE = 1350;
const TURRET_LOCK_DROP_RANGE = 1450;
const TURRET_LOCK_LOS_DROP_SEC = 3.0;

function canUseTurretLock(tank: TankEntity): boolean {
  return tank.stats.drive !== 'air' && tank.stats.vehicleClass !== 'support';
}
const DEFAULT_SNIPER_FOV_DEG = 22; // ~2.8x optical magnification
const DEFAULT_TP_DISTANCE = 11.5;
const MIN_TP_DISTANCE = 7.5;
const MAX_TP_DISTANCE = 18.0;
const MAX_AIM_RAY_DIST = 1800;

function wrapAnglePi(a: number): number {
  let r = (a + Math.PI) % (Math.PI * 2);
  if (r < 0) r += Math.PI * 2;
  return r - Math.PI;
}

export class PlayerController {
  private readonly camera: Entity;
  private readonly canvas: HTMLElement;

  private readonly keysDown = new Set<string>();
  private mouseLeftDown = false;
  /** F5b: while a player FPV drone is airborne the mouse drives the drone,
   *  the vehicle brakes, and the camera sits at the drone. */
  public droneMode = false;
  private aircraftControls = false;
  private jetControls = false;
  private flightPitchDelta = 0;
  private flightRollDelta = 0;
  public fpvCamPos: Vec3 | null = null;
  public fpvCamQuat: Quat | null = null;
  private _droneDX = 0;
  private _droneDY = 0;
  private _edgeLmb = false;
  private _edgeRmb = false;
  private _edgeKeyF = false;
  private _edgeMG = false;
  /** 120 ms reload shot buffer: clicking just before cannon reload finishes fires on the ready frame. */
  private _cannonBufferSec = 0;
  /** Per-frame click edges (set by mousedown, cleared each update) — quick
   *  clicks that down+up inside one frame still register once. */
  public frameLmb = false;
  public frameRmb = false;
  public get pressedKeys(): ReadonlySet<string> {
    return this.keysDown;
  }

  private _cameraYaw = 0;
  private _cameraPitch = -0.06;
  private orbitYaw = 0;
  private orbitPitch = 0;
  private readonly fpvLookRotation = new Quat();
  private readonly fpvCombinedRotation = new Quat();
  private readonly airCameraRotation = new Quat();
  private _sniperZoom = false;
  private rmbZoomDownTime = 0;
  private rmbTurnedZoomOn = false;
  private hasLock = false;
  private lockPending = false;
  private wantsGameplay = false;
  private inputEnabled = true;
  private _pointerLockBlocked = false;
  private _keepEngagedOnUnlock = false;
  private reducedMotion = false;
  private readonly _reducedMotionMql: MediaQueryList | null;
  private pendingShellSlot: 0 | 1 | 'toggle' | null = null;
  private pendingFlare = false;
  private pendingTurretLockToggle = false;
  private _turretLockTarget: TankEntity | null = null;
  private _turretLockLosLostSec = 0;
  private _turretLockLosTimer = 0;
  private _turretLockRocketTimer = 0;
  private readonly _turretLockSmoothedVel = new Vec3();
  private readonly _turretLockAimWorld = new Vec3();
  private readonly _turretLockTargetCenter = new Vec3();
  private readonly _turretLockMuzzlePos = new Vec3();
  private readonly _turretLockMuzzleDir = new Vec3();
  private readonly _turretLockOrigin = new Vec3();
  private readonly _turretLockToTarget = new Vec3();
  public readonly turretLockLeadWorld = new Vec3();
  private selfDestructHold = 0;
  public selfDestructProgress = 0;
  private lastDragX: number | null = null;
  private lastDragY: number | null = null;
  private initialized = false;

  private tpDistance = DEFAULT_TP_DISTANCE;
  private sniperFovDeg = DEFAULT_SNIPER_FOV_DEG;
  private currentFovDeg = BASE_FOV_DEG;

  private trauma = 0;
  private shakeClock = 0;

  private readonly followPivot = new Vec3();
  public readonly commanderAimWorld = new Vec3(0, 0, 100);

  private readonly intent: TankIntent & { aimRayOrigin: Vec3 } = {
    throttle: 0,
    steer: 0,
    brake: false,
    aimPoint: new Vec3(0, 0, 100),
    aimRayOrigin: new Vec3(),
    fireCannon: false,
    fireMG: false,
  };

  // Scratch vectors to avoid per-frame allocations
  private readonly _lookDir = new Vec3();
  private readonly _anchor = new Vec3();
  private readonly _baseCamPos = new Vec3();
  private readonly _finalCamPos = new Vec3();
  private readonly _holdPos = new Vec3();
  private readonly _holdDir = new Vec3();
  private readonly _rayOrigin = new Vec3();
  private readonly _camOffsetDir = new Vec3();
  private readonly _camRight = new Vec3();
  private readonly _camUp = new Vec3();
  private readonly _lookTarget = new Vec3();
  private readonly _enemyCenter = new Vec3();

  // Bound DOM listeners for clean disposal
  private readonly _onKeyDown: (e: KeyboardEvent) => void;
  private readonly _onKeyUp: (e: KeyboardEvent) => void;
  private readonly _onMouseDown: (e: MouseEvent) => void;
  private readonly _onMouseUp: (e: MouseEvent) => void;
  private readonly _onMouseMove: (e: MouseEvent) => void;
  private readonly _onWheel: (e: WheelEvent) => void;
  private readonly _onContextMenu: (e: MouseEvent) => void;
  private readonly _onPointerLockChange: () => void;
  private readonly _onPointerLockError: () => void;
  private readonly _onWindowBlur: () => void;
  private readonly _onVisibilityChange: () => void;
  private readonly _onReducedMotionChange: () => void;

  constructor(camera: Entity, canvas: HTMLElement) {
    this.camera = camera;
    this.canvas = canvas;

    this.hasLock = document.pointerLockElement === this.canvas;
    this._reducedMotionMql = typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)')
      : null;
    this.reducedMotion = Boolean(this._reducedMotionMql?.matches);
    this._onReducedMotionChange = () => {
      this.reducedMotion = Boolean(this._reducedMotionMql?.matches);
    };

    this._onKeyDown = (e: KeyboardEvent) => {
      if (!this.inputEnabled) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (!this.pointerLocked && e.code === 'Space' && tag === 'BUTTON') return;
      if (e.repeat && !this.keysDown.has(e.code)) return;
      const alt = e.code === 'AltLeft' || e.code === 'AltRight';
      if (alt && !this.pointerLocked) return;

      if (
        alt ||
        e.code === 'Space' ||
        e.code === 'ArrowUp' ||
        e.code === 'ArrowDown' ||
        e.code === 'ArrowLeft' ||
        e.code === 'ArrowRight'
      ) {
        e.preventDefault();
      }

      if (alt && !this.freeLooking) {
        this.flightPitchDelta = this.flightRollDelta = 0;
        this.orbitYaw = this.droneMode ? 0 : this._cameraYaw;
        this.orbitPitch = this.droneMode ? 0 : this._cameraPitch;
        this._edgeLmb = this._edgeRmb = false;
        this._droneDX = this._droneDY = 0;
      }
      this.keysDown.add(e.code);

      if (!e.repeat) {
        if (e.code === 'KeyV' || (!this.aircraftControls && (e.code === 'ShiftLeft' || e.code === 'ShiftRight'))) {
          if (!this.freeLooking) this._sniperZoom = !this._sniperZoom;
        } else if (e.code === 'Digit1') {
          this.pendingShellSlot = 0;
        } else if (e.code === 'Digit2') {
          this.pendingShellSlot = 1;
        } else if (e.code === 'KeyQ') {
          const slot = this.pendingShellSlot;
          this.pendingShellSlot = slot === null ? 'toggle' : slot === 'toggle' ? null : slot === 0 ? 1 : 0;
        } else if (e.code === 'KeyE') {
          if (this.pointerLocked && !this.freeLooking) this.pendingFlare = true;
        } else if (e.code === 'KeyT') {
          if (this.pointerLocked && !this.freeLooking && !this.droneMode) {
            this.pendingTurretLockToggle = true;
          }
        } else if (e.code === 'KeyF') {
          if (this.pointerLocked && !this.freeLooking && !this.droneMode) {
            this._edgeKeyF = true;
            this._cannonBufferSec = 0.12;
          }
        } else if (e.code === 'Space' || e.code === 'KeyC') {
          if (this.pointerLocked && !this.freeLooking) {
            this._edgeMG = true;
          }
        } else if (e.code === 'Escape' || e.code === 'KeyP') {
          if (this.hasLock) {
            document.exitPointerLock?.();
          }
          this.wantsGameplay = false;
          this.lockPending = false;
          this.clearHeldInput();
        }
      }
    };

    this._onKeyUp = (e: KeyboardEvent) => {
      this.keysDown.delete(e.code);
    };

    this._onMouseDown = (e: MouseEvent) => {
      if (!this.inputEnabled) return;
      const targetEl = e.target as HTMLElement | null;
      const clickedInteractiveUI = Boolean(targetEl?.closest('button, a, .fcs-respawn-banner'));

      if (!this.hasLock && !this.wantsGameplay) {
        if (targetEl === this.canvas) {
          this.wantsGameplay = true;
          this.requestLock();
        }
        return;
      }
      if (!this.hasLock && !clickedInteractiveUI) {
        this.requestLock();
      }
      this.lastDragX = e.clientX;
      this.lastDragY = e.clientY;
      if (this.freeLooking) return;
      if (e.button === 0 && !clickedInteractiveUI) {
        this.mouseLeftDown = true;
        this._edgeLmb = true;
        if (!this.droneMode) this._cannonBufferSec = 0.12;
      } else if (e.button === 2) {
        e.preventDefault();
        if (this.droneMode) {
          this._edgeRmb = true;
        } else {
          this.rmbZoomDownTime = performance.now();
          this._sniperZoom = !this._sniperZoom;
          this.rmbTurnedZoomOn = this._sniperZoom;
        }
      } else if (e.button === 1) {
        e.preventDefault();
        this._sniperZoom = !this._sniperZoom;
      }
    };

    this._onMouseUp = (e: MouseEvent) => {
      this.lastDragX = null;
      this.lastDragY = null;
      if (e.button === 0) {
        this.mouseLeftDown = false;
      } else if (e.button === 2) {
        // Hybrid hold/tap zoom: if held >= 230ms, releasing RMB exits zoom; quick tap keeps zoom toggled ON
        const heldMs = performance.now() - this.rmbZoomDownTime;
        if (this.rmbTurnedZoomOn && heldMs >= 230) {
          this._sniperZoom = false;
        }
        this.rmbTurnedZoomOn = false;
      }
    };

    this._onMouseMove = (e: MouseEvent) => {
      let dx = 0;
      let dy = 0;
      if (this.hasLock) {
        dx = e.movementX;
        dy = e.movementY;
      } else if (this.wantsGameplay) {
        dx = e.movementX || (this.lastDragX !== null ? e.clientX - this.lastDragX : 0);
        dy = e.movementY || (this.lastDragY !== null ? e.clientY - this.lastDragY : 0);
        this.lastDragX = e.clientX;
        this.lastDragY = e.clientY;
      } else {
        return;
      }

      if (this.freeLooking) {
        this.orbitYaw = wrapAnglePi(this.orbitYaw - dx * 0.007);
        const nextPitch = this.orbitPitch - dy * 0.005;
        this.orbitPitch = this.aircraftControls ? wrapAnglePi(nextPitch) : clamp(nextPitch, -1.52, 1.52);
        return;
      }

      if (this.droneMode) {
        this._droneDX += dx;
        this._droneDY += dy;
        return;
      }

      // Scale mouse sensitivity smoothly with live interpolated FOV across zoom transitions
      const baseSens = 0.0021;
      const liveRatio = clamp(this.currentFovDeg / BASE_FOV_DEG, 0.06, 1.0);
      const fovScale = liveRatio < 0.98 ? liveRatio * (0.92 + 0.08 * liveRatio) : 1.0;
      const sens = baseSens * fovScale * (this.aircraftControls ? AIRCRAFT_ROTATION_GAIN : 1);

      if (this.aircraftControls && this.keysDown.has('KeyR')) {
        this.flightRollDelta += dx * sens;
      } else {
        this._cameraYaw = wrapAnglePi(this._cameraYaw - dx * sens);
      }
      if (this.aircraftControls) this.flightPitchDelta += dy * sens;

      const nextPitch = this._cameraPitch - dy * sens;
      this._cameraPitch = this.aircraftControls ? wrapAnglePi(nextPitch)
        : clamp(nextPitch, this._sniperZoom ? -0.34 : -0.48, this._sniperZoom ? 0.46 : 0.62);
    };

    this._onWheel = (e: WheelEvent) => {
      if (!this.inputEnabled || e.ctrlKey || e.metaKey) return;
      if (!this.hasLock && e.target !== this.canvas) return;
      e.preventDefault();
      if (this.freeLooking || this.droneMode) return;
      const delta = Math.sign(e.deltaY);
      if (delta === 0) return;

      if (this._sniperZoom) {
        this.sniperFovDeg = clamp(this.sniperFovDeg * (delta > 0 ? 1.19 : 1 / 1.19), 4, 28);
      } else {
        this.tpDistance = clamp(
          this.tpDistance + delta * 0.9,
          MIN_TP_DISTANCE,
          MAX_TP_DISTANCE
        );
      }
    };

    this._onContextMenu = (e: MouseEvent) => {
      e.preventDefault();
    };

    this._onPointerLockChange = () => {
      const wasLocked = this.hasLock;
      this.hasLock = document.pointerLockElement === this.canvas;
      this.lockPending = false;
      if (this.hasLock) {
        this._pointerLockBlocked = false;
        this.wantsGameplay = true;
        document.body.style.cursor = 'none';
      } else {
        document.body.style.cursor = '';
        if (wasLocked) {
          if (this._keepEngagedOnUnlock) {
            this._keepEngagedOnUnlock = false;
          } else {
            this.wantsGameplay = false;
          }
          this.clearHeldInput();
        }
      }
    };

    this._onPointerLockError = () => {
      this.lockPending = false;
      // Record transient failure for UX banner, without permanently blocking future retries
      if (!this.hasLock) this._pointerLockBlocked = true;
    };

    this._onWindowBlur = () => {
      this.lockPending = false;
      this.clearHeldInput();
    };

    this._onVisibilityChange = () => {
      if (document.hidden) {
        this.lockPending = false;
        this.clearHeldInput();
      }
    };

    window.addEventListener('keydown', this._onKeyDown);
    window.addEventListener('keyup', this._onKeyUp);
    window.addEventListener('mousedown', this._onMouseDown);
    window.addEventListener('mouseup', this._onMouseUp);
    document.addEventListener('mousemove', this._onMouseMove);
    this.canvas.addEventListener('wheel', this._onWheel, { passive: false });
    window.addEventListener('contextmenu', this._onContextMenu);
    document.addEventListener('pointerlockchange', this._onPointerLockChange);
    document.addEventListener('pointerlockerror', this._onPointerLockError);
    window.addEventListener('blur', this._onWindowBlur);
    document.addEventListener('visibilitychange', this._onVisibilityChange);
    this._reducedMotionMql?.addEventListener?.('change', this._onReducedMotionChange);
  }

  public get cameraYaw(): number {
    return this.freeLooking && !this.droneMode ? this.orbitYaw : this._cameraYaw;
  }

  public get cameraPitch(): number {
    return this.freeLooking && !this.droneMode ? this.orbitPitch : this._cameraPitch;
  }

  public get sniperZoom(): boolean {
    return this._sniperZoom && !this.freeLooking && !this.droneMode;
  }

  public get freeLooking(): boolean {
    return this.pointerLocked && (this.keysDown.has('AltLeft') || this.keysDown.has('AltRight'));
  }

  public get pointerLocked(): boolean {
    return this.hasLock || this.wantsGameplay;
  }

  public get hasTruePointerLock(): boolean {
    return this.hasLock;
  }

  public get pointerLockBlockedByHost(): boolean {
    return this._pointerLockBlocked;
  }

  public get activeFovDeg(): number {
    return this.currentFovDeg;
  }

  public get turretLockTarget(): TankEntity | null {
    return this._turretLockTarget;
  }

  public clearTurretLock(): void {
    this._turretLockTarget = null;
    this._turretLockLosLostSec = 0;
    this._turretLockLosTimer = 0;
    this._turretLockRocketTimer = 0;
  }

  public setEngaged(engaged: boolean): void {
    this.wantsGameplay = engaged;
    if (!engaged) this.lockPending = false;
  }

  /** Releases browser pointer lock for in-battle UI (e.g. post-death Respawn Chooser) without pausing. */
  public unlockForUI(): void {
    this.clearHeldInput();
    this.lockPending = false;
    if (document.pointerLockElement === this.canvas) {
      this._keepEngagedOnUnlock = true;
      document.exitPointerLock?.();
    }
  }

  public setInputEnabled(enabled: boolean): void {
    this.inputEnabled = enabled;
    this.clearHeldInput();
    if (!enabled) {
      this.wantsGameplay = false;
      this.lockPending = false;
      this._sniperZoom = false;
    }
  }

  private clearHeldInput(): void {
    this.keysDown.clear();
    this.flightPitchDelta = this.flightRollDelta = 0;
    this.mouseLeftDown = false;
    this._edgeLmb = this._edgeRmb = false;
    this._edgeKeyF = this._edgeMG = false;
    this._cannonBufferSec = 0;
    this._droneDX = this._droneDY = 0;
    this.pendingShellSlot = null;
    this.pendingFlare = false;
    this.pendingTurretLockToggle = false;
    this.selfDestructHold = 0;
    this.selfDestructProgress = 0;
    this.lastDragX = this.lastDragY = null;
  }

  public setViewAngles(yaw: number, pitch: number): void {
    this._cameraYaw = wrapAnglePi(yaw);
    this._cameraPitch = this.aircraftControls ? wrapAnglePi(pitch) : clamp(pitch, -0.55, 0.65);
  }

  public requestLock(): void {
    if (document.pointerLockElement === this.canvas || this.lockPending) return;
    this._pointerLockBlocked = false;
    this.lockPending = true;
    try {
      this.canvas.focus?.();
      const maybePromise = this.canvas.requestPointerLock?.() as unknown as Promise<void> | undefined;
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then(
          () => {
            this.lockPending = false;
            this._pointerLockBlocked = false;
          },
          (err: unknown) => {
            this.lockPending = false;
            // Only flag host-blocked when pointer lock fails with a permanent policy error (not transient user abort)
            const name = (err as { name?: string } | null)?.name ?? '';
            if (name !== 'AbortError') this._pointerLockBlocked = true;
          }
        );
      } else {
        this.lockPending = false;
      }
    } catch {
      this.lockPending = false;
      this._pointerLockBlocked = true;
    }
  }

  public addShake(amount: number): void {
    if (amount > 0) {
      this.trauma = Math.min(1.25, this.trauma + amount);
    }
  }

  public update(
    dt: number,
    playerTank: TankEntity,
    world: TerrainQuery,
    allTanks: readonly TankEntity[],
    shakeTrauma: number
  ): TankIntent {
    const safeDt = Math.min(Math.max(dt, 0.0001), 0.08);
    if (this.aircraftControls && playerTank.stats.drive !== 'air') {
      this._cameraPitch = clamp(this._cameraPitch, this._sniperZoom ? -0.34 : -0.48, this._sniperZoom ? 0.46 : 0.62);
    }
    const wasJet = this.jetControls;
    this.aircraftControls = playerTank.stats.drive === 'air';
    this.jetControls = playerTank.stats.airModel === 'jet';
    if (this.jetControls && !wasJet) {
      this._cameraPitch = 0.18;
    }
    const flightPitchDelta = this.flightPitchDelta;
    const flightRollDelta = this.flightRollDelta;
    this.flightPitchDelta = this.flightRollDelta = 0;
    this.frameLmb = this._edgeLmb;
    this.frameRmb = this._edgeRmb;
    const edgeKeyF = this._edgeKeyF;
    const edgeMG = this._edgeMG;
    this._edgeLmb = false;
    this._edgeRmb = false;
    this._edgeKeyF = false;
    this._edgeMG = false;
    if (this._cannonBufferSec > 0) {
      this._cannonBufferSec = Math.max(0, this._cannonBufferSec - safeDt);
    }

    // First-frame or post-respawn teleport snap
    if (!this.initialized) {
      this.initialized = true;
      this._cameraYaw = playerTank.hullYaw;
      this._cameraPitch = this.jetControls ? 0.18 : this.aircraftControls ? 0 : -0.05;
      this.followPivot.copy(playerTank.position);
    } else if (this.followPivot.distanceSq(playerTank.position) > 25 * 25) {
      this.followPivot.copy(playerTank.position);
      this._cameraYaw = playerTank.hullYaw;
      if (this.jetControls) this._cameraPitch = 0.18;
    } else {
      const followAlpha = 1 - Math.exp(-14.5 * safeDt);
      this.followPivot.lerp(this.followPivot, playerTank.position, followAlpha);
    }

    if (!playerTank.alive) {
      this._sniperZoom = false;
    }

    // Compute un-shaken unit look vector from (cameraYaw, cameraPitch)
    const freeLook = this.freeLooking;
    const viewYaw = this.cameraYaw;
    const viewPitch = this.cameraPitch;
    const cosP = Math.cos(viewPitch);
    const sinP = Math.sin(viewPitch);
    const sinY = Math.sin(viewYaw);
    const cosY = Math.cos(viewYaw);
    this._lookDir.set(sinY * cosP, sinP, cosY * cosP).normalize();

    // Right-hand screen horizontal basis: rightXZ = (-cosY, 0, sinY)
    this._camRight.set(-cosY, 0, sinY);
    this._camUp.cross(this._camRight, this._lookDir).normalize();

    // Position camera in either Gunner 2.8x Sniper Optic or Third-Person Chase mode
    let targetFovDeg: number;
    if (this.sniperZoom && playerTank.alive) {
      // Gunner optic mounted just above/forward of turret roof so hull never occludes view
      const opticOffset = this.aircraftControls ? playerTank.stats.hullHalfLength + 0.6 : 1.25;
      this._baseCamPos.set(
        playerTank.position.x + sinY * opticOffset,
        playerTank.position.y + (this.aircraftControls ? 2.55 : 1.95) + sinP * 0.25,
        playerTank.position.z + cosY * opticOffset
      );
      const minGroundY = world.getHeightAt(this._baseCamPos.x, this._baseCamPos.z) + 0.65;
      if (this._baseCamPos.y < minGroundY) {
        this._baseCamPos.y = minGroundY;
      }
      targetFovDeg = this.sniperFovDeg;
    } else {
      // Third-person orbital chase camera (~11.5m back, ~4.2m above hull base)
      this._anchor.set(
        this.followPivot.x,
        this.followPivot.y + 2.35,
        this.followPivot.z
      );

      const dist = (freeLook ? Math.max(7, this.tpDistance) : this.tpDistance) + (this.jetControls ? 5.5 : 0);
      this._baseCamPos.copy(this._anchor).addScaled(this._lookDir, -dist);
      if (!freeLook && !this.aircraftControls) this._baseCamPos.y += 1.85 + this._lookDir.y * dist * 0.22;

      // Pull camera forward if a tall building/cliff sits between anchor and chase camera
      this._camOffsetDir.sub2(this._baseCamPos, this._anchor);
      const offsetLen = this._camOffsetDir.length();
      if (offsetLen > 0.5) {
        this._camOffsetDir.mulScalar(1 / offsetLen);
        const camBlockHit = world.raycastWorld(this._anchor, this._camOffsetDir, offsetLen);
        if (
          camBlockHit &&
          (camBlockHit.hitKind === 'terrain' ||
            (camBlockHit.obstacle && !camBlockHit.obstacle.lightCover))
        ) {
          const safeDist = Math.max(freeLook || this.aircraftControls ? 0.2 : 3.4, camBlockHit.distance - 0.55);
          this._baseCamPos.copy(this._anchor).addScaled(this._camOffsetDir, safeDist);
        }
      }

      // Hard clamp above terrain heightmap so camera NEVER clips underground
      const minTerrainY = world.getHeightAt(this._baseCamPos.x, this._baseCamPos.z) +
        (world.getWaterDepthAt?.(this._baseCamPos.x, this._baseCamPos.z) ?? 0) + 1.12;
      if (this._baseCamPos.y < minTerrainY) {
        this._baseCamPos.y = minTerrainY;
      }

      const speedBoostFov = clamp(Math.abs(playerTank.speed) * 0.26, 0, 4.2);
      targetFovDeg = BASE_FOV_DEG + speedBoostFov;
    }

    // Smoothly interpolate camera FOV
    const fovLerp = 1 - Math.exp(-16 * safeDt);
    this.currentFovDeg += (targetFovDeg - this.currentFovDeg) * fovLerp;
    const camera = this.camera.camera!;
    const far = this.aircraftControls ? Math.max(4600, Math.ceil((this._baseCamPos.y + 3800) / 100) * 100) : 3600;
    if (camera.farClip !== far) {
      camera.farClip = far;
      camera.nearClip = Math.max(0.35, Math.min(3.5, far / 5500));
    }
    if (!this.fpvCamPos && Math.abs(this.camera.camera!.fov - this.currentFovDeg) > 0.01) {
      this.camera.camera!.fov = this.currentFovDeg;
    }

    if (!freeLook && !this.droneMode) this.updateAim(playerTank, world, allTanks);
    this.updateTurretLock(safeDt, playerTank, world, allTanks);

    // Apply trauma shake (from EffectsManager impulses + direct addShake)
    if (shakeTrauma > 0) {
      this.trauma = Math.min(1.25, this.trauma + shakeTrauma);
    }
    this.trauma = Math.max(0, this.trauma - safeDt * 2.35);
    this.shakeClock += safeDt * 38;

    this._finalCamPos.copy(this._baseCamPos);
    const shakeAmt = this.reducedMotion ? 0 : this.trauma * this.trauma * (this._sniperZoom ? 0.32 : 1.0);

    let shakePitch = 0;
    let shakeYaw = 0;
    let shakeRoll = 0;
    if (shakeAmt > 0.0001) {
      const s1 = Math.sin(this.shakeClock * 1.13) * 0.65 + Math.cos(this.shakeClock * 2.41) * 0.35;
      const s2 = Math.cos(this.shakeClock * 1.47) * 0.6 + Math.sin(this.shakeClock * 2.89) * 0.4;
      const s3 = Math.sin(this.shakeClock * 1.91);

      this._finalCamPos.addScaled(this._camRight, s1 * 0.26 * shakeAmt);
      this._finalCamPos.addScaled(this._camUp, s2 * 0.24 * shakeAmt);

      // Keep shaken camera safely above terrain too
      const shakenFloor = world.getHeightAt(this._finalCamPos.x, this._finalCamPos.z) + 0.65;
      if (this._finalCamPos.y < shakenFloor) {
        this._finalCamPos.y = shakenFloor;
      }

      shakeYaw = s1 * 0.014 * shakeAmt;
      shakePitch = s2 * 0.016 * shakeAmt;
      shakeRoll = s3 * 0.020 * shakeAmt;
    }

    if (!this.applyDroneCamera()) {
      this.camera.setPosition(this._finalCamPos);
      if (freeLook) {
        this.camera.lookAt(this._anchor, this.aircraftControls ? this._camUp : Vec3.UP);
      } else if (this.aircraftControls) {
        // Build from yaw and pitch so the camera basis stays defined at the poles.
        this.camera.setRotation(quatFromEuler(this.airCameraRotation, viewPitch + shakePitch, viewYaw + shakeYaw + Math.PI, 0, 'YXZ'));
      } else {
        const effYaw = viewYaw + shakeYaw;
        const effPitch = clamp(viewPitch + shakePitch, -1.35, 1.35);
        const effCosP = Math.cos(effPitch);
        this._lookTarget.set(
          this._finalCamPos.x + Math.sin(effYaw) * effCosP * 60,
          this._finalCamPos.y + Math.sin(effPitch) * 60,
          this._finalCamPos.z + Math.cos(effYaw) * effCosP * 60
        );
        this.camera.lookAt(this._lookTarget);
      }
      if (shakeRoll !== 0) this.camera.rotateLocal(0, 0, radToDeg(shakeRoll));
    }

    // Build player TankIntent
    if (!playerTank.alive) {
      this.intent.throttle = 0;
      this.intent.steer = 0;
      this.intent.brake = true;
      this.intent.aimPoint.copy(this.commanderAimWorld);
      this.intent.seekerAimPoint = undefined;
      this.intent.fireCannon = false;
      this.intent.fireMG = false;
      this.intent.selectShell = null;
      this.intent.deployFlare = false;
      this.intent.selfDestruct = false;
      this.pendingFlare = false;
      this.selfDestructHold = 0;
      this.selfDestructProgress = 0;
      return this.intent;
    }

    if (this.droneMode) {
      // Vehicle brakes to a stop and holds its turret while the drone flies.
      this.intent.throttle = 0;
      this.intent.steer = 0;
      this.intent.brake = true;
      this.intent.fireCannon = false;
      this.intent.fireMG = false;
      this.intent.selectShell = null;
      this.intent.deployFlare = this.pendingFlare;
      this.pendingFlare = false;
      this.intent.selfDestruct = false;
      this.selfDestructHold = 0;
      this.selfDestructProgress = 0;
      // hold turret: aim at a point along the current muzzle line
      playerTank.getMuzzleWorld(this._holdPos, this._holdDir);
      this.intent.aimPoint.copy(this._holdPos).addScaled(this._holdDir, 80);
      this.intent.seekerAimPoint = undefined;
      return this.intent;
    }

    const fwd = this.keysDown.has('KeyW') || this.keysDown.has('ArrowUp') ? 1 : 0;
    const rev = this.keysDown.has('KeyS') || this.keysDown.has('ArrowDown') ? 1 : 0;
    // KeyA / ArrowLeft -> +1 (+hullYaw CCW = turns toward screen LEFT)
    // KeyD / ArrowRight -> -1 (-hullYaw CW = turns toward screen RIGHT)
    const left = this.keysDown.has('KeyA') || this.keysDown.has('ArrowLeft') ? 1 : 0;
    const right = this.keysDown.has('KeyD') || this.keysDown.has('ArrowRight') ? 1 : 0;

    if (this.jetControls) {
      // Fighter jets: W/S control throttle, ArrowUp/ArrowDown direct pitch, A/D roll/turn,
      // mouse cursor orients flight heading/pitch, Shift engages High-Alpha maneuvers.
      const wDown = Number(this.keysDown.has('KeyW'));
      const sDown = Number(this.keysDown.has('KeyS'));
      const upArr = Number(this.keysDown.has('ArrowUp'));
      const downArr = Number(this.keysDown.has('ArrowDown'));
      this.intent.throttle = upArr - downArr;
      this.intent.steer = left - right;
      this.intent.brake = false;
      this.intent.flightYaw = this._cameraYaw;
      this.intent.flightAimPitch = this._cameraPitch;
      this.intent.flightPitchDelta = undefined;
      this.intent.flightRollDelta = this.pointerLocked && !freeLook ? flightRollDelta : undefined;
      this.intent.collectiveAdjust = wDown - sDown;
      this.intent.highAlpha = this.keysDown.has('ShiftLeft') || this.keysDown.has('ShiftRight');
    } else {
      this.intent.throttle = fwd - rev;
      this.intent.steer = left - right;
      this.intent.brake = !this.aircraftControls && this.keysDown.has('KeyX');
      this.intent.flightYaw = this.aircraftControls ? this._cameraYaw : undefined;
      this.intent.flightAimPitch = undefined;
      this.intent.highAlpha = false;
      this.intent.flightPitchDelta = this.aircraftControls && this.pointerLocked && !freeLook ? flightPitchDelta : undefined;
      this.intent.flightRollDelta = this.aircraftControls && this.pointerLocked && !freeLook ? flightRollDelta : undefined;
      this.intent.collectiveAdjust = this.aircraftControls
        ? Number(this.keysDown.has('ShiftLeft') || this.keysDown.has('ShiftRight')) -
          Number(this.keysDown.has('ControlLeft') || this.keysDown.has('ControlRight'))
        : undefined;
    }
    if (this._turretLockTarget && this._turretLockTarget.alive) {
      this.intent.aimPoint.copy(this._turretLockAimWorld);
      this.intent.seekerAimPoint = this._turretLockTargetCenter;
    } else {
      this.intent.aimPoint.copy(this.commanderAimWorld);
      this.intent.seekerAimPoint = undefined;
    }
    // Handle [1], [2], or [Q] shell / belt slot toggle
    if (this.pendingShellSlot !== null) {
      if (this.pendingShellSlot === 'toggle') {
        this.intent.selectShell = playerTank.selectedShellIndex === 0 ? 1 : 0;
      } else {
        this.intent.selectShell = this.pendingShellSlot;
      }
      this.pendingShellSlot = null;
    } else {
      this.intent.selectShell = null;
    }

    const activeControl = this.pointerLocked && !freeLook;
    const directCannon = this.mouseLeftDown || this.frameLmb || edgeKeyF || this.keysDown.has('KeyF');
    const bufferedCannon = this._cannonBufferSec > 0 && playerTank.cannonCooldown <= 0.01;
    this.intent.fireCannon = activeControl && (directCannon || bufferedCannon);
    if (this.intent.fireCannon && playerTank.cannonCooldown <= 0.01) {
      this._cannonBufferSec = 0;
    }
    this.intent.fireMG =
      activeControl && (this.keysDown.has('Space') || this.keysDown.has('KeyC') || edgeMG);
    this.intent.deployFlare = activeControl && this.pendingFlare;
    this.pendingFlare = false;

    if (activeControl && this.keysDown.has('KeyJ')) {
      this.selfDestructHold += safeDt;
      this.selfDestructProgress = clamp(this.selfDestructHold / 1.2, 0, 1);
      if (this.selfDestructHold >= 1.2) {
        this.intent.selfDestruct = true;
        this.selfDestructHold = 0;
        this.selfDestructProgress = 0;
      } else {
        this.intent.selfDestruct = false;
      }
    } else {
      this.selfDestructHold = 0;
      this.selfDestructProgress = 0;
      this.intent.selfDestruct = false;
    }

    return this.intent;
  }

  private updateAim(playerTank: TankEntity, world: TerrainQuery, allTanks: readonly TankEntity[]): void {
    // Start in front of the hull in chase view, but keep the sight origin for the seeker.
    this.intent.aimRayOrigin.copy(this._baseCamPos);
    let startAdvance = 0;
    if (!this.sniperZoom) {
      const toTankX = playerTank.position.x - this._baseCamPos.x;
      const toTankY = playerTank.position.y + 1.6 - this._baseCamPos.y;
      const toTankZ = playerTank.position.z - this._baseCamPos.z;
      const proj =
        toTankX * this._lookDir.x + toTankY * this._lookDir.y + toTankZ * this._lookDir.z;
      startAdvance = Math.max(0, proj + 1.2);
    }

    this._rayOrigin.copy(this._baseCamPos).addScaled(this._lookDir, startAdvance);

    let bestAimDist = MAX_AIM_RAY_DIST;
    const worldAimHit = world.raycastWorld(this._rayOrigin, this._lookDir, MAX_AIM_RAY_DIST);
    if (worldAimHit && worldAimHit.distance < bestAimDist) {
      bestAimDist = worldAimHit.distance;
    }

    // Also intersect enemy tank bounding spheres so aiming directly at a hull/turret locks cleanly
    for (let i = 0; i < allTanks.length; i++) {
      const t = allTanks[i];
      if (t === playerTank || !t.alive) continue;
      t.getCenterMassWorld(this._enemyCenter);
      const ocX = this._rayOrigin.x - this._enemyCenter.x;
      const ocY = this._rayOrigin.y - this._enemyCenter.y;
      const ocZ = this._rayOrigin.z - this._enemyCenter.z;
      const r = t.stats.hitRadius;
      const b = ocX * this._lookDir.x + ocY * this._lookDir.y + ocZ * this._lookDir.z;
      const c = ocX * ocX + ocY * ocY + ocZ * ocZ - r * r;
      if (b < 0) {
        const disc = b * b - c;
        if (disc >= 0) {
          const hitD = -b - Math.sqrt(disc);
          if (hitD >= 0 && hitD < bestAimDist) {
            bestAimDist = hitD;
          }
        }
      }
    }

    this.commanderAimWorld.copy(this._rayOrigin).addScaled(this._lookDir, bestAimDist);
  }

  private acquireTurretLockTarget(
    playerTank: TankEntity,
    world: TerrainQuery,
    allTanks: readonly TankEntity[]
  ): TankEntity | null {
    // Keep top-3 angular candidates inside the 10 deg sight cone (zero allocations)
    let c0: TankEntity | null = null, d0 = TURRET_LOCK_CONE_COS;
    let c1: TankEntity | null = null, d1 = TURRET_LOCK_CONE_COS;
    let c2: TankEntity | null = null, d2 = TURRET_LOCK_CONE_COS;

    for (let i = 0; i < allTanks.length; i++) {
      const t = allTanks[i];
      if (t === playerTank || !t.alive || t.team === playerTank.team) continue;
      if (playerTank.position.distance(t.position) > TURRET_LOCK_ACQUIRE_RANGE) continue;
      t.getCenterMassWorld(this._enemyCenter);
      this._turretLockToTarget.sub2(this._enemyCenter, this._baseCamPos);
      const dist = this._turretLockToTarget.length();
      if (dist < 1) continue;
      const dot = this._turretLockToTarget.dot(this._lookDir) / dist;
      if (dot > d0) {
        c2 = c1; d2 = d1;
        c1 = c0; d1 = d0;
        c0 = t; d0 = dot;
      } else if (dot > d1) {
        c2 = c1; d2 = d1;
        c1 = t; d1 = dot;
      } else if (dot > d2) {
        c2 = t; d2 = dot;
      }
    }

    const candidates = [c0, c1, c2];
    for (let i = 0; i < candidates.length; i++) {
      const cand = candidates[i];
      if (!cand) break;
      cand.getCenterMassWorld(this._enemyCenter);
      this._turretLockToTarget.sub2(this._enemyCenter, this._baseCamPos);
      const dist = this._turretLockToTarget.length();
      if (dist < 1) continue;
      this._turretLockToTarget.mulScalar(1 / dist);
      const checkDist = Math.max(0.5, dist - cand.stats.hitRadius * 0.5 - 1.0);
      const hit = world.raycastWorld(this._baseCamPos, this._turretLockToTarget, checkDist);
      if (!hit || (hit.hitKind === 'obstacle' && Boolean(hit.obstacle?.lightCover) && hit.distance < 12)) {
        return cand;
      }
    }
    return null;
  }

  private updateTurretLock(
    dt: number,
    playerTank: TankEntity,
    world: TerrainQuery,
    allTanks: readonly TankEntity[]
  ): void {
    if (!playerTank.alive || this.droneMode || !canUseTurretLock(playerTank)) {
      this.clearTurretLock();
      this.pendingTurretLockToggle = false;
      return;
    }

    if (this.pendingTurretLockToggle) {
      this.pendingTurretLockToggle = false;
      if (this._turretLockTarget) {
        this.clearTurretLock();
      } else {
        const acquired = this.acquireTurretLockTarget(playerTank, world, allTanks);
        if (acquired) {
          this._turretLockTarget = acquired;
          this._turretLockLosLostSec = 0;
          this._turretLockLosTimer = 0;
          this._turretLockRocketTimer = 0;
          this._turretLockSmoothedVel.copy(acquired.velocity);
        }
      }
    }

    const target = this._turretLockTarget;
    if (!target) return;

    if (
      !target.alive ||
      target.team === playerTank.team ||
      !allTanks.includes(target) ||
      playerTank.position.distance(target.position) > TURRET_LOCK_DROP_RANGE
    ) {
      this.clearTurretLock();
      return;
    }

    target.getCenterMassWorld(this._turretLockTargetCenter);

    // 10 Hz continuous LOS validation from turret roof; drop lock after >3.0s blocked
    this._turretLockLosTimer -= dt;
    if (this._turretLockLosTimer <= 0) {
      this._turretLockLosTimer = 0.1;
      this._turretLockOrigin.set(playerTank.position.x, playerTank.position.y + 2.2, playerTank.position.z);
      this._turretLockToTarget.sub2(this._turretLockTargetCenter, this._turretLockOrigin);
      const dist = this._turretLockToTarget.length();
      let blocked = false;
      if (dist > 2) {
        this._turretLockToTarget.mulScalar(1 / dist);
        const checkDist = Math.max(0.5, dist - target.stats.hitRadius * 0.5 - 1.0);
        const hit = world.raycastWorld(this._turretLockOrigin, this._turretLockToTarget, checkDist);
        if (hit && !(hit.hitKind === 'obstacle' && Boolean(hit.obstacle?.lightCover) && hit.distance < 12)) {
          blocked = true;
        }
      }
      if (blocked) {
        this._turretLockLosLostSec += 0.1;
        if (this._turretLockLosLostSec > TURRET_LOCK_LOS_DROP_SEC) {
          this.clearTurretLock();
          return;
        }
      } else {
        this._turretLockLosLostSec = 0;
      }
    }

    const velAlpha = 1 - Math.exp(-8 * dt);
    this._turretLockSmoothedVel.lerp(this._turretLockSmoothedVel, target.velocity, velAlpha);

    const dualWeapon = Boolean(
      playerTank.stats.hasMainCannon && playerTank.stats.salvoSize && playerTank.stats.hasCoaxMG
    );
    const activeShell = playerTank.activeShell;
    const isGuidedSlot = Boolean(
      ((dualWeapon && playerTank.selectedShellIndex === 0) || (!dualWeapon && playerTank.stats.salvoSize)) &&
      activeShell.guidance
    );

    if (isGuidedSlot) {
      // Guided missile mode (AA SAM / Humvee TOW / MLRS HEAT-SEEK): track target center mass directly
      this._turretLockAimWorld.copy(this._turretLockTargetCenter);
      this.turretLockLeadWorld.copy(this._turretLockTargetCenter);
    } else if (activeShell.rocket) {
      // Unguided rocket salvo (MLRS HE-ROCKET): solve ballistic rocket launch pitch
      playerTank.getMuzzleWorld(this._turretLockMuzzlePos, this._turretLockMuzzleDir);
      this._turretLockRocketTimer -= dt;
      if (this._turretLockRocketTimer <= 0) {
        this._turretLockRocketTimer = 0.2;
        solveRocketAim(
          this._turretLockMuzzlePos,
          this._turretLockTargetCenter,
          this._turretLockSmoothedVel,
          activeShell,
          playerTank.stats.gunMinPitch,
          playerTank.stats.gunMaxPitch,
          this._turretLockAimWorld
        );
      }
      const rDist = this._turretLockMuzzlePos.distance(this._turretLockTargetCenter);
      const rTof = clamp(rDist / 140, 0.2, 6);
      this.turretLockLeadWorld.set(
        this._turretLockTargetCenter.x + this._turretLockSmoothedVel.x * rTof,
        this._turretLockTargetCenter.y + this._turretLockSmoothedVel.y * rTof,
        this._turretLockTargetCenter.z + this._turretLockSmoothedVel.z * rTof
      );
    } else {
      // Direct-fire cannon / IFV 30mm / AA 35mm / Humvee .50 cal: real-time ballistic lead + gravity drop
      if (!playerTank.stats.hasMainCannon || (dualWeapon && playerTank.selectedShellIndex === 1)) {
        playerTank.getCoaxWorld(this._turretLockMuzzlePos, this._turretLockMuzzleDir);
      } else {
        playerTank.getMuzzleWorld(this._turretLockMuzzlePos, this._turretLockMuzzleDir);
      }
      const leadSpeed = dualWeapon && playerTank.selectedShellIndex === 1
        ? playerTank.stats.shells[1].muzzleSpeed
        : activeShell.muzzleSpeed;
      solveBallisticAim(
        this._turretLockMuzzlePos,
        this._turretLockTargetCenter,
        this._turretLockSmoothedVel,
        leadSpeed,
        GRAVITY,
        this._turretLockAimWorld
      );
      this.turretLockLeadWorld.copy(this._turretLockAimWorld);
    }
  }

  /** Consume accumulated mouse pixel deltas for drone control. */
  public takeDroneDelta(): { dx: number; dy: number } {
    const out = { dx: this._droneDX, dy: this._droneDY };
    this._droneDX = 0;
    this._droneDY = 0;
    return out;
  }

  /** Edge-triggered drone buttons (LMB launch / RMB abort) — per-frame
   *  latched edges so instant clicks register. */
  public takeDroneEdges(): { lmb: boolean; rmb: boolean } {
    const edges = { lmb: this.frameLmb, rmb: this.frameRmb };
    this.frameLmb = this.frameRmb = false;
    return edges;
  }

  public get primaryHeld(): boolean { return this.mouseLeftDown; }

  public applyDroneCamera(): boolean {
    if (!this.fpvCamPos || !this.fpvCamQuat) return false;
    this.camera.setPosition(this.fpvCamPos);
    this.fpvCombinedRotation.copy(this.fpvCamQuat);
    if (this.freeLooking) {
      quatFromEuler(this.fpvLookRotation, this.orbitPitch, this.orbitYaw, 0, 'YXZ');
      this.fpvCombinedRotation.mul(this.fpvLookRotation);
    }
    this.camera.setRotation(this.fpvCombinedRotation);
    if (Math.abs(this.camera.camera!.fov - 95) > 0.01) this.camera.camera!.fov = 95;
    return true;
  }

  // ---- chase-camera state save/restore across FPV ----
  private _savedCamYaw = 0;
  private _savedCamPitch = 0;
  private _savedSniper = false;
  private _savedTpDist = 0;
  public saveChaseState(): void {
    this._savedCamYaw = this._cameraYaw;
    this._savedCamPitch = this._cameraPitch;
    this._dbgCamWrite = `save (${this._cameraYaw.toFixed(3)},${this._cameraPitch.toFixed(3)})`;
    this._savedSniper = this._sniperZoom;
    this._savedTpDist = this.tpDistance;
  }
  public _dbgCamWrite = '';
  public restoreChaseState(): void {
    this._cameraYaw = this._savedCamYaw;
    this._cameraPitch = this._savedCamPitch;
    this.orbitYaw = this._cameraYaw;
    this.orbitPitch = this._cameraPitch;
    this._dbgCamWrite = `restore saved=(${this._savedCamYaw.toFixed(3)},${this._savedCamPitch.toFixed(3)})`;
    this._sniperZoom = this._savedSniper;
    this.tpDistance = this._savedTpDist;
  }

  public dispose(): void {
    window.removeEventListener('keydown', this._onKeyDown);
    window.removeEventListener('keyup', this._onKeyUp);
    window.removeEventListener('mousedown', this._onMouseDown);
    window.removeEventListener('mouseup', this._onMouseUp);
    document.removeEventListener('mousemove', this._onMouseMove);
    this.canvas.removeEventListener('wheel', this._onWheel);
    window.removeEventListener('contextmenu', this._onContextMenu);
    document.removeEventListener('pointerlockchange', this._onPointerLockChange);
    document.removeEventListener('pointerlockerror', this._onPointerLockError);
    window.removeEventListener('blur', this._onWindowBlur);
    document.removeEventListener('visibilitychange', this._onVisibilityChange);
    this._reducedMotionMql?.removeEventListener?.('change', this._onReducedMotionChange);
    document.body.style.cursor = '';
  }
}
