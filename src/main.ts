import {
  Application,
  Entity,
  FILLMODE_FILL_WINDOW,
  Material,
  RESOLUTION_AUTO,
  SHADOWUPDATE_NONE,
  SHADOWUPDATE_THISFRAME,
  StandardMaterial,
  TONEMAP_ACES,
} from 'playcanvas';
import { setApp } from './game/engine/app';
import {
  applyMat4,
  applyMat4Projective,
  applyQuat,
  Box3,
  clamp,
  degToRad,
  distSq,
  lerp,
  Mat4,
  Quat,
  quatLookAtMinusZ,
  transformDirection,
  Vec3,
} from './game/engine/math';
import { group, setVisible, worldBounds } from './game/engine/scene';
import type { InstancedMesh } from './game/engine/instancing';

import { disposeRig, instantiateTankRig, loadAllGameAssets } from './game/AssetLoader';
import { World } from './game/World';
import { Tank, TANK_STATS } from './game/Tank';
import { EffectsManager } from './game/Effects';
import { DestructionManager } from './game/Destruction';
import { BallisticsManager, predictBarrelImpact } from './game/Ballistics';
import { PlayerController } from './game/PlayerController';
import { VehiclePreview } from './game/VehiclePreview';
import { BotAIManager } from './game/BotAI';
import { Match } from './game/Match';
import { DRONE_BELT, DroneManager, type PilotInput } from './game/Drone';
import { DUEL_CLASSES, DuelRoom, makeCode, numberPacket } from './game/Duel';
import { HUD } from './game/HUD';
import { HitCam } from './game/HitCam';
import { SoundEngine } from './game/Audio';
import { auditThreeObject, type AuditIssue } from './game/SceneAudit';
import type {
  DamageEvent,
  GameModeSize,
  HUDTelemetry,
  MinimapObstacle,
  MinimapUnit,
  ScreenReticlePos,
  ShellSpec,
  TankEntity,
  TankIntent,
  Team,
  VehicleClass,
} from './game/types';

interface UnitMarkerDOM {
  el: HTMLDivElement;
  codeEl: HTMLSpanElement;
  distEl: HTMLSpanElement;
  isAlly: boolean;
  losTimer: number;
  losBlocked: boolean;
}

const _viewMat = new Mat4();
const _viewProjMat = new Mat4();
function projectNdc(worldPos: Vec3, camera: Entity, out: Vec3): Vec3 {
  _viewMat.copy(camera.getWorldTransform()).invert();
  _viewProjMat.mul2(camera.camera!.projectionMatrix, _viewMat);
  return applyMat4Projective(worldPos, _viewProjMat, out);
}

function projectWorldToScreen(
  worldPos: Vec3,
  camera: Entity,
  width: number,
  height: number,
  out: ScreenReticlePos,
  scratch: Vec3
): void {
  projectNdc(worldPos, camera, scratch);
  out.visible = scratch.z >= -1 && scratch.z <= 1.0;
  out.x = (scratch.x * 0.5 + 0.5) * width;
  out.y = (-scratch.y * 0.5 + 0.5) * height;
}

/** Fixed display order for the vehicle parts panel. */
const PARTS_ORDER: readonly { id: string; label: string; group: 'hull' | 'track' | 'turret' | 'gun' }[] = [
  { id: 'engine', label: 'ENGINE', group: 'hull' },
  { id: 'fuel', label: 'FUEL', group: 'hull' },
  { id: 'ammo', label: 'AMMO', group: 'hull' },
  { id: 'track_left', label: 'TRACK L', group: 'track' },
  { id: 'track_right', label: 'TRACK R', group: 'track' },
  { id: 'wheels_left', label: 'WHEELS L', group: 'track' },
  { id: 'wheels_right', label: 'WHEELS R', group: 'track' },
  { id: 'turret_ring', label: 'TURRET', group: 'turret' },
  { id: 'gun', label: 'GUN', group: 'gun' },
  { id: 'launcher', label: 'LAUNCHER', group: 'gun' },
];
const CREW_PIP_ORDER: readonly { id: string; letter: 'D' | 'G' | 'C' | 'L' }[] = [
  { id: 'driver', letter: 'D' },
  { id: 'gunner', letter: 'G' },
  { id: 'commander', letter: 'C' },
  { id: 'loader', letter: 'L' },
];

type PartTelemetryItem = { id: string; state: 'ok' | 'damaged' | 'destroyed'; repairSec: number };
type CrewPipItem = { role: 'D' | 'G' | 'C' | 'L'; state: 'ok' | 'wounded' | 'out' };

function fillPartsTelemetry(t: Tank, pool: PartTelemetryItem[], out: PartTelemetryItem[]): PartTelemetryItem[] {
  const wheeled = t.modules.has('wheels_left');
  let n = 0;
  for (let i = 0; i < PARTS_ORDER.length; i++) {
    const p = PARTS_ORDER[i];
    if (p.id.startsWith('track_') && wheeled) continue;
    if (p.id.startsWith('wheels_') && !wheeled) continue;
    const st = t.moduleHealth(p.id as never);
    if (!st) continue;
    let item = pool[n];
    if (!item) {
      item = { id: p.id, state: st, repairSec: 0 };
      pool[n] = item;
    }
    item.id = p.id;
    item.state = st;
    item.repairSec = t.moduleRepairRemaining(p.id as never);
    out[n++] = item;
  }
  out.length = n;
  return out;
}

function fillCrewPipsTelemetry(t: Tank, pool: CrewPipItem[], out: CrewPipItem[]): CrewPipItem[] {
  let n = 0;
  for (let i = 0; i < CREW_PIP_ORDER.length; i++) {
    const c = CREW_PIP_ORDER[i];
    const st = t.moduleHealth(c.id as never);
    if (!st) continue;
    const mapped = st === 'ok' ? 'ok' : st === 'damaged' ? 'wounded' : 'out';
    let item = pool[n];
    if (!item) {
      item = { role: c.letter, state: mapped };
      pool[n] = item;
    }
    item.role = c.letter;
    item.state = mapped;
    out[n++] = item;
  }
  out.length = n;
  return out;
}

function markerCodeForClass(cls: VehicleClass): string {
  if (cls === 'heavy') return 'Heavy';
  if (cls === 'ifv') return 'IFV';
  if (cls === 'humvee') return 'Humvee';
  if (cls === 'rocket') return 'Rocket';
  if (cls === 'support') return 'Drone Carrier';
  if (cls === 'aa') return 'Anti-Air';
  if (cls === 'littlebird') return 'Little Bird';
  if (cls === 'apache') return 'Apache';
  if (cls === 'f22') return 'F-22 Raptor';
  return 'MBT';
}

function buildUnitMarker(isAlly: boolean, callsign: string, cls: VehicleClass): UnitMarkerDOM {
  const el = document.createElement('div');
  el.className = `fcs-unit-marker${isAlly ? ' is-ally' : ' is-enemy'}`;

  const topRow = document.createElement('div');
  topRow.className = 'fcs-um-top';

  const codeEl = document.createElement('span');
  codeEl.className = 'fcs-um-code';
  codeEl.textContent = isAlly ? callsign : markerCodeForClass(cls);
  const distEl = document.createElement('span');
  distEl.className = 'fcs-um-dist';
  topRow.append(codeEl, distEl);

  const diamond = document.createElement('div');
  diamond.className = 'fcs-um-diamond';

  el.dataset.unitMarker = isAlly ? 'ally' : 'enemy';
  el.append(topRow, diamond);
  return { el, codeEl, distEl, isAlly,
    losTimer: Math.random() * 0.2,
    losBlocked: false,};
}

async function bootstrap(): Promise<void> {
  const canvas = document.getElementById('viewport') as HTMLCanvasElement;
  const hudRoot = document.getElementById('hud-root') as HTMLElement;

  // Render directly to the native WebGL2 backbuffer; no offscreen composer.
  const app = new Application(canvas, {
    graphicsDeviceOptions: { antialias: true, powerPreference: 'high-performance', stencil: false, depth: true },
  });
  setApp(app);
  app.autoRender = false;
  app.renderNextFrame = false;
  app.setCanvasFillMode(FILLMODE_FILL_WINDOW);
  app.setCanvasResolution(RESOLUTION_AUTO);
  app.scene.exposure = 1.05;
  const getOptimalDpr = () => Math.min(window.devicePixelRatio || 1, 1.35);
  let sunLight: Entity | null = null;
  const seenLayers = new Set<unknown>();
  const sceneTriangleEstimate = (): number => {
    let triangles = 0;
    seenLayers.clear();
    for (const layer of app.scene.layers.layerList) {
      if (!layer.enabled || seenLayers.has(layer)) continue;
      seenLayers.add(layer);
      for (const mi of layer.meshInstances) {
        if (!mi.visible || !mi.mesh) continue;
        triangles += (mi.mesh.primitive[0]?.count ?? 0) / 3 * Math.max(1, mi.instancingCount);
      }
    }
    return Math.round(triangles);
  };
  const renderer = {
    shadowMap: { enabled: true, needsUpdate: true },
    setPixelRatio(value: number) { app.graphicsDevice.maxPixelRatio = value; },
    getPixelRatio() { return app.graphicsDevice.maxPixelRatio; },
    setSize(width: number, height: number) { app.resizeCanvas(width, height); },
    render() {
      if (sunLight?.light) {
        sunLight.light.castShadows = renderer.shadowMap.enabled;
        sunLight.light.shadowUpdateMode = renderer.shadowMap.enabled && renderer.shadowMap.needsUpdate ? SHADOWUPDATE_THISFRAME : SHADOWUPDATE_NONE;
        renderer.shadowMap.needsUpdate = false;
      }
      app.renderNextFrame = true;
      app.render();
      app.stats.updateBasic(performance.now(), 0, 0, app.renderer, app.graphicsDevice);
    },
    getContext() { return (app.graphicsDevice as unknown as { gl: WebGL2RenderingContext }).gl; },
    info: {
      get programs() { return { length: app.stats.shaders.linked }; },
      get render() { return { calls: app.stats.drawCalls.total, triangles: sceneTriangleEstimate() }; },
      get memory() { return { geometries: app.stats.scene.meshInstances, textures: app.assets.list().filter((a) => a.type === 'texture').length }; },
    },
  };
  renderer.setPixelRatio(getOptimalDpr());
  renderer.setSize(window.innerWidth, window.innerHeight);
  let qualityLevel = 0;

  const scene = app.root;
  const camera = new Entity('player_camera');
  camera.addComponent('camera', { fov: 58, nearClip: 0.55, farClip: 3600, aspectRatio: window.innerWidth / window.innerHeight });
  camera.camera!.toneMapping = TONEMAP_ACES;
  scene.addChild(camera);

  let controllerRef: PlayerController | null = null;
  let swapPlayerClassFn: ((cls: VehicleClass) => void) | null = null;
  let respawnDeployFn: ((cls: VehicleClass) => void) | null = null;
  let setTeamSizeFn: ((size: GameModeSize) => void) | null = null;
  let selfDestructFn: (() => void) | null = null;
  let startRoomFn: ((host: boolean, code: string) => void) | null = null;
  let leaveRoomFn: (() => void) | null = null;
  let room: DuelRoom | null = null;

  const sound = new SoundEngine();
  const unlockSound = () => sound.unlock();
  window.addEventListener('pointerdown', unlockSound, { once: true });
  window.addEventListener('keydown', unlockSound, { once: true });

  const hud = new HUD(hudRoot, {
    onEngageClick: () => {
      sound.unlock();
      sound.playUiClick();
      if (!controllerRef) return;
      controllerRef.setEngaged(true);
      controllerRef.requestLock();
      hud.setBriefingVisible(false);
    },
    onSelectVehicleClass: (cls) => {
      sound.unlock();
      sound.playUiClick();
      swapPlayerClassFn?.(cls);
    },
    onRespawnDeployClick: (cls) => {
      sound.unlock();
      sound.playUiClick();
      respawnDeployFn?.(cls);
    },
    onSelectTeamSize: (size) => {
      sound.unlock();
      sound.playUiClick();
      setTeamSizeFn?.(size);
    },
    onSelfDestruct: () => {
      sound.unlock();
      sound.playUiClick();
      selfDestructFn?.();
    },
    onDuelRequest: (host, code) => { sound.unlock(); sound.playUiClick(); startRoomFn?.(host, code); },
    onDuelLeave: () => { sound.unlock(); sound.playUiClick(); leaveRoomFn?.(); },
    onDuelReady: () => { sound.unlock(); sound.playUiClick(); room?.toggleReady(); },
    onAudioMuteToggle: (muted) => { sound.unlock(); sound.setMuted(muted); },
    onAudioVolumeChange: (vol) => { sound.unlock(); sound.setVolume(vol); },
    onUiClick: () => { sound.unlock(); sound.playUiClick(); },
    initialAudioMuted: sound.muted,
    initialAudioVolume: sound.volume,
  });

  const markerLayer = document.createElement('div');
  markerLayer.className = 'fcs-marker-layer';
  markerLayer.style.cssText =
    'position:fixed;inset:0;pointer-events:none;overflow:hidden;';
  hudRoot.appendChild(markerLayer);

  const hitCam = new HitCam(hudRoot);

  hud.setLoadingProgress(0.04, 'Initializing...');

  const assets = await loadAllGameAssets(app, (progress, label) => {
    hud.setLoadingProgress(progress, label);
  });

  const world = new World(scene, assets);
  sunLight = world.sunLight;
  const effects = new EffectsManager(scene);
  effects.groundProbe = (x, z) => world.getHeightAt(x, z);
  const collapsePos = new Vec3();
  world.onObstacleDestroyed = (o) => {
    collapsePos.set(o.x, o.y + 0.35, o.z);
    effects.spawnTrackDust(collapsePos, 0.9);
  };
  const ballistics = new BallisticsManager(scene, effects);
  const destruction = new DestructionManager(scene, world, effects);
  const match = new Match(scene, world, assets);
  const preview = new VehiclePreview(scene, assets, world, hud.previewPane, hud.previewProfile);
  const droneManager = new DroneManager();
  droneManager.world = world;
  droneManager.effects = effects;

  // Kill first-kill hitches: bake wreck cache + compile every vehicle/wreck/
  // debris shader program while the loading screen is still up. Runs after
  // Match so the 12 live tanks' programs are covered too.
  hud.setLoadingProgress(0.97, 'Compiling shaders...');
  await destruction.prewarmWrecksAndVehicles(app, scene, camera, assets);
  hud.setLoadingProgress(1, 'Ready');

  // Persistent physical wrecks for every kill (current roster + prebuilt human vehicles)
  const bindTank = (t: Tank) => {
    if (t.onDestroyed) return;
    t.onDestroyed = (info) => destruction.spawnWreck(info);
    // Internal kills (cook-off, fire) happen outside Ballistics' onDamage path.
    t.onKillEvent = (ev) => {
      match.onDamage({
        victim: ev.victim,
        attacker: ev.attacker,
        amount: ev.amount,
        killed: ev.killed,
        hitPoint: ev.hitPoint,
        weapon: ev.weapon,
        xrayReport: ev.victim.lastXRayReport,
        killReason: ev.killReason,
      });
    };
  };
  match.forEachTankEver(bindTank);

  // Bots = every tank except the human (tanks[0]); stable for the whole match
  const allTanks: Tank[] = match.tanks;
  droneManager.allTanks = allTanks;
  const bots: Tank[] = match.tanks.slice(1);
  const botAI = new BotAIManager({
    blue: match.baseCenter('blue'),
    red: match.baseCenter('red'),
  });

  // Per-unit screen markers: enemies get class code + HP bar, allies get callsign chevron
  const unitMarkers: UnitMarkerDOM[] = [];
  for (const bot of bots) {
    const isAlly = bot.team === 'blue';
    const m = buildUnitMarker(isAlly, bot.callsign, bot.stats.vehicleClass);
    markerLayer.appendChild(m.el);
    unitMarkers.push(m);
  }

  // Minimap unit telemetry (reused objects, zero per-frame allocations)
  const minimapUnits: MinimapUnit[] = bots.map((b) => ({
    x: b.position.x,
    z: b.position.z,
    yaw: b.hullYaw,
    alive: b.alive,
    ally: b.team === 'blue',
    spotted: false,
  }));

  let kills = 0;
  let deaths = 0;
  let friendlyFireEvents = 0;

  let desiredClass: VehicleClass = 'normal';
  let duelActive = false;
  let duelRoster = false;
  let duelBattle = false;
  let remoteInput: number[] | null = null;
  let remoteAt = 0;
  let remoteClass: VehicleClass | null = null;
  let wirePitch = 0, wireRoll = 0, wireDx = 0, wireDy = 0, wireEdges = 0, wireSlot = -1, wireShot = false;
  let snapshotTimer = 0;
  let guestSendTimer = 0;
  let pendingMenuSelfDestruct = false;
  let pendingGuestFlare = false;
  let pendingGuestSD = false;
  swapPlayerClassFn = (cls) => {
    desiredClass = cls;
    if (!duelActive || room?.host) match.selectHumanClass(cls);
    if (!duelActive || duelBattle) return;
    if (room?.host) sendDuelSnapshot();
    else room?.send([9, DUEL_CLASSES.indexOf(cls)], true);
  };
  respawnDeployFn = (cls) => {
    desiredClass = cls;
    const spawned = match.confirmHumanRespawn(cls);
    if (spawned) {
      controller.setEngaged(true);
      controller.requestLock();
    }
  };
  const rebuildBotTracking = () => {
    bots.splice(0, bots.length, ...match.tanks.slice(1));
    match.forEachTankEver(bindTank);
    markerLayer.replaceChildren();
    unitMarkers.length = 0;
    minimapUnits.length = 0;
    riverSidePrev.length = 0;
    riverCrossings.length = 0;
    for (const bot of bots) {
      const isAlly = bot.team === match.human.team;
      const m = buildUnitMarker(isAlly, bot.callsign, bot.stats.vehicleClass);
      markerLayer.appendChild(m.el);
      unitMarkers.push(m);
      minimapUnits.push({
        x: bot.position.x,
        z: bot.position.z,
        yaw: bot.hullYaw,
        alive: bot.alive,
        ally: isAlly,
        spotted: false,
      });
      riverSidePrev.push(Array(world.riverCount).fill(0));
      riverCrossings.push(Array(world.riverCount).fill(0));
    }
  };
  match.onBotReplaced = (botIndex, tank) => {
    bindTank(tank);
    if (botIndex >= 0 && botIndex < bots.length) {
      bots[botIndex] = tank;
      const m = unitMarkers[botIndex];
      if (m && !m.isAlly) m.codeEl.textContent = markerCodeForClass(tank.stats.vehicleClass);
    }
  };
  setTeamSizeFn = (size) => {
    if (duelActive || duelRoster) return;
    droneManager.reset();
    botAI.reset();
    match.setTeamSize(size);
    rebuildBotTracking();
    kills = deaths = 0;
  };
  selfDestructFn = () => {
    if (!controllerRef) return;
    if (duelActive && !room?.host) {
      pendingGuestSD = true;
    } else {
      pendingMenuSelfDestruct = true;
    }
    controllerRef.setEngaged(true);
    controllerRef.requestLock();
    hud.setBriefingVisible(false);
  };

  const controller = new PlayerController(camera, canvas);
  controllerRef = controller;

  window.addEventListener('resize', () => {
    const w = window.innerWidth;
    const h = window.innerHeight;
    camera.camera!.aspectRatio = w / h;
    renderer.setPixelRatio(qualityLevel === 0 ? getOptimalDpr() : 1.0);
    renderer.setSize(w, h);
  });

  const minimapObstacles: MinimapObstacle[] = world
    .getObstacles()
    .filter((o) => o.kind !== 'tree' && o.kind !== 'crates');

  // Static terrain layers for the tactical radar (rivers + mounds)
  const radarRivers = world.getRiverRadarSamples();
  const radarMounds = world.getMoundRadarSamples();

  // River ford telemetry: per-bot side flips across each centreline
  const riverSidesNow: number[] = Array(world.riverCount).fill(0);
  const riverSidePrev: number[][] = bots.map(() => Array(world.riverCount).fill(0));
  const riverCrossings: number[][] = bots.map(() => Array(world.riverCount).fill(0));

  // Cursor-lock prompt (top-center)
  const lockBannerEl = document.createElement('button');
  lockBannerEl.type = 'button';
  lockBannerEl.className = 'fcs-lock-banner';
  lockBannerEl.hidden = true;
  lockBannerEl.textContent = 'Click to aim · Esc pauses';
  lockBannerEl.addEventListener('click', () => {
    if (duelRoster && !duelBattle) return;
    if (controller.pointerLockBlockedByHost) {
      window.open(window.location.href, '_blank');
    } else {
      controller.setEngaged(true);
      controller.requestLock();
    }
  });
  hudRoot.appendChild(lockBannerEl);

  let hitMarkerKind: 'none' | 'hit' | 'kill' = 'none';
  let hitMarkerTimer = 0;
  let hitResultText = '';
  let hitResultTimer = 0;
  let incomingDamageYaw = 0;
  let incomingDamageTimer = 0;

  const handleDamage = (ev: DamageEvent, replica = false) => {
    if (!replica) match.onDamage(ev);
    if (ev.attacker && ev.attacker.team === ev.victim.team) {
      friendlyFireEvents++;
    }

    const victim = ev.victim as Tank;
    const attacker = ev.attacker as Tank | null;
    const killedNow = ev.killed;

    const localTarget = victim === match.human;
    const localShooter = attacker?.team === match.human.team && !!attacker?.isHuman;
    if (!localTarget && ev.xrayReport && localShooter) {
      xrayFlashCount++;
      hitCam.showHit(ev.xrayReport);
    }
    const camDist = camera.getPosition().distance(ev.hitPoint);
    if (killedNow) {
      // Heavy kills jolt nearby sleeping wreck bodies back to life
      destruction.applyBlast(ev.hitPoint, ev.weapon === 'cannon' ? 7 : 3, 14);
      sound.playExplosion(ev.weapon === 'cannon' ? 1.35 : 0.95, camDist);
    }
    if (!victim.isHuman) {
      botAI.notifyDamaged(victim.id, attacker?.id ?? null);
    }

    if (localShooter && victim.team !== match.human.team) {
      const xr = ev.xrayReport;
      if (xr) {
        if (ev.weapon === 'mg' && !xr.penetrated && xr.hitModules.length) {
          const part = xr.hitModules.find((m) => m.newState === 'destroyed') ?? xr.hitModules[0];
          hitResultText = `${part.label} ${part.newState === 'destroyed' ? 'DESTROYED' :
            part.newState === 'damaged' ? 'DAMAGED' : 'TAKING DAMAGE'}`;
        } else if (xr.ricochet) hitResultText = 'RICOCHET';
        else if (xr.penetrated) {
          const broke = xr.hitModules
            .filter((h) => h.newState !== 'ok')
            .sort((a, b) => Number(b.newState === 'destroyed') - Number(a.newState === 'destroyed'))
            .slice(0, 2)
            .map((h) => `${h.label} ${h.newState === 'destroyed' ? 'DESTROYED' : 'DAMAGED'}`);
          hitResultText = 'PENETRATION' + (broke.length ? ` · ${broke.join(' · ')}` : '');
        } else {
          hitResultText = 'NO PENETRATION';
        }
        hitResultTimer = 1.2;
      }
      if (xr?.ricochet) {
        sound.playRicochet();
      } else if (xr?.penetrated || killedNow) {
        sound.playPenetration(killedNow);
      } else if (ev.weapon === 'cannon') {
        sound.playRicochet();
      }
      if (killedNow) {
        kills++;
        hitMarkerKind = 'kill';
        hitMarkerTimer = 0.85;
      } else {
        if (hitMarkerKind !== 'kill' || hitMarkerTimer <= 0.1) {
          hitMarkerKind = 'hit';
        }
        hitMarkerTimer = Math.max(hitMarkerTimer, ev.weapon === 'cannon' ? 0.45 : 0.18);
      }
    } else if (localTarget) {
      if (attacker) {
        incomingDamageYaw = Math.atan2(
          attacker.position.x - victim.position.x,
          attacker.position.z - victim.position.z
        );
        incomingDamageTimer = 1.1;
      }
      controller.addShake(ev.weapon === 'cannon' ? 0.2 : 0.025);
      if (ev.weapon === 'cannon') {
        sound.playExplosion(0.95, 0);
      } else if (ev.xrayReport?.ricochet) {
        sound.playRicochet();
      }
      if (killedNow) {
        deaths++;
      }
    }
    if (!replica && duelActive && room?.host) {
      const xr = ev.xrayReport;
      const eLoc = xr?.entryLocal ?? [0, 1.2, 0];
      const pLoc = xr?.penEndLocal ?? eLoc;
      const dLoc = xr?.dirLocal ?? [0, 0, 1];
      room.send([
        3,
        attacker ? Number(attacker.team === 'red') : -1,
        Number(victim.team === 'red'),
        Number(ev.weapon === 'mg'),
        Number(killedNow),
        ev.hitPoint.x, ev.hitPoint.y, ev.hitPoint.z,
        xr?.penetrated ? 1 : xr?.ricochet ? 2 : 0,
        eLoc[0], eLoc[1], eLoc[2],
        pLoc[0], pLoc[1], pLoc[2],
        dLoc[0], dLoc[1], dLoc[2],
        victim.crewAlive, victim.crewTotal,
      ], killedNow);
    }
  };

  const _muzzlePos = new Vec3();
  droneManager.onDamage = handleDamage;
  const sendShot = (shooter: TankEntity, pos: Vec3, dir: Vec3, mg: boolean, slot: number, guided = false) => {
    if (duelActive && room?.host) room.send([2, Number(shooter.team === 'red'), Number(mg), slot,
      pos.x, pos.y, pos.z, dir.x, dir.y, dir.z, Number(guided)]);
  };
  droneManager.onFireMG = (shooter, pos, dir, spec) => {
    ballistics.fireCoaxMG(shooter, pos, dir, spec);
    sendShot(shooter, pos, dir, true, 2);
  };
  droneManager.onGunLost = (shotDown) => {
    hitResultText = shotDown ? 'GUN DRONE SHOT DOWN' : 'GUN DRONE LOST';
    hitResultTimer = 2;
  };
  ballistics.hitDrone = (team, origin, dir, limit, damage) =>
    !ballistics.visualOnly && droneManager.hitByProjectile(team, origin, dir, limit, damage);
  const _muzzleDir = new Vec3();
  const _boreImpactWorld = new Vec3();
  const _projScratch = new Vec3();
  const _markerWorldPos = new Vec3();
  const _losDir = new Vec3();

  const commanderAimScreen: ScreenReticlePos = { x: 0, y: 0, visible: true };
  const gunnerBoreScreen = { x: 0, y: 0, visible: true, onTarget: false, rangeMeters: 100 };
  const lockTargetScreen: ScreenReticlePos = { x: 0, y: 0, visible: true };
  const turretLockScreen: ScreenReticlePos = { x: 0, y: 0, visible: true };
  const turretLeadScreen: ScreenReticlePos = { x: 0, y: 0, visible: true };
  const _qaAimPoint = new Vec3();
  const _qaAimOrigin = new Vec3();
  const _qaIntent: TankIntent = {
    throttle: 0,
    steer: 0,
    brake: false,
    aimPoint: _qaAimPoint,
    aimRayOrigin: _qaAimOrigin,
    fireCannon: false,
    fireMG: false,
    selectShell: null,
  };
  let qaIntentOverride: TankIntent | null = null;
  let qaFireCannonOnce = false;

  let fpsSmooth = 60;
  let cameraOverrideActive = false;
  let forceHideBriefing = false;
  const perfProbe = { active: false, target: 0, frames: 0, simMs: 0, renderMs: 0 };

  // --- Bench/QA instrumentation (dev tooling, zero-cost when unused) ---
  interface BenchFx {
    smokeMesh: InstancedMesh;
    fireMesh: InstancedMesh;
    sparkMesh: InstancedMesh;
    flashMesh: InstancedMesh;
    ringMesh: InstancedMesh;
    scorchMesh: InstancedMesh;
    lightPool: { light: Entity }[];
  }
  interface BenchDest {
    debrisMeshes: InstancedMesh[];
    wrecks: { group: Entity; active: boolean }[];
    wreckLights: Entity[];
    mergeCount: number;
  }
  interface BenchWorld {
    grassMesh: InstancedMesh | null;
  }
  const benchFx = effects as unknown as BenchFx;
  const benchDest = destruction as unknown as BenchDest;
  const benchWorld = world as unknown as BenchWorld;

  const hitchLog: { t: number; ms: number; tags: string; rc: number }[] = [];
  const FRAME_TIME_CAP = 900;
  const frameTimeBuf = new Float64Array(FRAME_TIME_CAP);
  let frameTimeHead = 0;
  let frameTimeCount = 0;
  const getFrameTimesChrono = (): number[] => {
    const out = new Array<number>(frameTimeCount);
    const start = frameTimeCount === FRAME_TIME_CAP ? frameTimeHead : 0;
    for (let i = 0; i < frameTimeCount; i++) {
      out[i] = frameTimeBuf[(start + i) % FRAME_TIME_CAP];
    }
    return out;
  };
  const partsPool: PartTelemetryItem[] = [];
  const partsActive: PartTelemetryItem[] = [];
  const crewPipsPool: CrewPipItem[] = [];
  const crewPipsActive: CrewPipItem[] = [];
  const reusableTurretLock: NonNullable<HUDTelemetry['turretLock']> = {
    targetId: '', label: '', screenX: 0, screenY: 0, leadScreenX: 0, leadScreenY: 0,
    onScreen: false, leadOnScreen: false, rangeMeters: 0,
  };
  const reusableLockOn: NonNullable<HUDTelemetry['lockOn']> = {
    targetId: '', progress: 0, locked: false, screenX: 0, screenY: 0, onScreen: true, rangeMeters: 0,
  };
  const reusableTelemetry: HUDTelemetry = {
    vehicleClass: 'normal', activeShellIndex: 0, shell0Code: '', shell1Code: '',
    hasMainCannon: true, hasCoaxMG: true, infiniteMG: false,
    crewAlive: 4, crewTotal: 4, parts: partsActive, crewPips: crewPipsActive,
    onFire: false, fireExtSec: 0, hitResultText: '', hitResultIntensity: 0,
    deathReason: null, baseHealing: false, awaitingRespawnDeploy: false,
    selectedRespawnClass: 'normal', alive: true, respawnRemaining: 0,
    speedKmh: 0, gearLabel: 'F', throttle: 0, hullYaw: 0, turretWorldYaw: 0,
    cameraYaw: 0, cameraFovRad: 1, cannonReloadProgress: 1, cannonCooldownSec: 0,
    rocketsLeft: 0, flaresLeft: 0, flaresMax: 0, flareCooldownSec: 0,
    missileWarning: false, selfDestructProgress: 0, shellSpeedMs: 0,
    mgHeat: 0, mgOverheated: false, commanderAim: commanderAimScreen, gunnerBore: gunnerBoreScreen,
    kills: 0, deaths: 0, activeEnemies: 0, score: match.score, playerTeam: 'blue', fps: 60,
    hitMarker: { kind: 'none', intensity: 0 },
    incomingDamageArc: { fromWorldYaw: 0, intensity: 0 },
    feedMessages: match.feed, pointerLocked: false, freeLooking: false, sniperZoom: false,
    minimap: {
      playerX: 0, playerZ: 0, worldHalfSize: world.worldHalfSize,
      units: minimapUnits, obstacles: minimapObstacles, rivers: radarRivers, mounds: radarMounds,
    },
  };
  let xrayFlashCount = 0;

  const tankCallbacks = {
    onFireCannon: (shooter: Tank, pos: Vec3, dir: Vec3, shell: ShellSpec, guideTarget?: TankEntity | null) => {
      ballistics.fireCannon(shooter, pos, dir, shell, guideTarget);
      sendShot(shooter, pos, dir, false, shell === shooter.stats.shells[1] ? 1 : 0, !!guideTarget);
      const dist = shooter === match.human ? 0 : camera.getPosition().distance(pos);
      if (shell.rocket) sound.playRocket(dist);
      else sound.playCannon(shooter.stats.vehicleClass === 'heavy', dist);
      if (shooter === match.human) {
        controller.addShake(shooter.stats.vehicleClass === 'heavy' ? 0.52 : 0.34);
      }
    },
    onFireMG: (shooter: Tank, pos: Vec3, dir: Vec3, beltSpec?: ShellSpec) => {
      ballistics.fireCoaxMG(shooter, pos, dir, beltSpec);
      sendShot(shooter, pos, dir, true, !beltSpec ? -1 : beltSpec === shooter.stats.shells[1] ? 1 : 0);
      const dist = shooter === match.human ? 0 : camera.getPosition().distance(pos);
      const cal = shooter.stats.vehicleClass === 'f22' || shooter.stats.vehicleClass === 'littlebird'
        ? 'vulcan'
        : beltSpec ? 'auto' : 'light';
      sound.playMG(cal, dist);
      if (shooter === match.human && beltSpec) {
        controller.addShake(0.035);
      }
    },
    onTrackDust: (pos: Vec3, intensity01: number) => {
      effects.spawnTrackDust(pos, intensity01);
    },
    onWaterWake: (pos: Vec3, intensity01: number, sprayX: number, sprayZ: number, bow: boolean) => {
      effects.spawnWaterWake(pos, intensity01, sprayX, sprayZ, bow);
    },
    onWreckSmoke: (pos: Vec3) => {
      effects.spawnWreckSmoke(pos);
    },
    onDeployFlare: (tank: Tank) => {
      effects.spawnFlareBurst(tank.position, tank.velocity, tank.hullYaw, tank.team, tank.stats.drive === 'air');
      if (tank === match.human) sound.playFlare();
      if (duelActive && room?.host) room.send([5, Number(tank.team === 'red')], true);
    },
    onCrashExplosion: (pos: Vec3) => {
      effects.spawnExplosion(pos, _projScratch.set(0, 1, 0), 1.45, 'tank_kill');
      destruction.applyBlast(pos, 7, 14);
      sound.playExplosion(1.45, camera.getPosition().distance(pos));
    },
  };

  let lastFrameTime = performance.now();
  const _fpvQuat = new Quat();
  const _fpvLookAt = new Mat4();
  const _fpvPos = new Vec3();
  const _fpvDirTmp = new Vec3();
  const _lastFpvPos = new Vec3();
  const _lastFpvQuat = new Quat();
  let fpvExitT = -1;
  let wasFpv = false;
  let wasGunDrone = false;
  const remoteAim = new Vec3(), remoteOrigin = new Vec3(), netPos = new Vec3(), netDir = new Vec3();
  const remoteKeys = new Set<string>();
  const duelObstacles = world.getObstacles();
  const obstacleDestroyed = world.onObstacleDestroyed;
  world.onObstacleDestroyed = (o) => {
    obstacleDestroyed?.(o);
    if (duelActive && room?.host) room.send([4, duelObstacles.indexOf(o)]);
  };

  const sendDuelSnapshot = () => {
    const packet = [1, match.score.blue, match.score.red];
    for (const tank of match.tanks) packet.push(DUEL_CLASSES.indexOf(tank.stats.vehicleClass),
      ...tank.duelSnapshot(), ...droneManager.duelSnapshot(tank));
    room?.send(packet);
  };

  const receiveRoomPacket = (data: unknown) => {
    if (!duelActive || !room || !Array.isArray(data)) return;
    if (room.host) {
      if (!duelBattle) {
        if (data[0] === 9 && numberPacket(data, 2) && DUEL_CLASSES[data[1]]) {
          match.selectDuelClass(1, DUEL_CLASSES[data[1]]);
          sendDuelSnapshot();
        }
        return;
      }
      if (data[0] !== 0 || !numberPacket(data, 26) || !DUEL_CLASSES[data[1]]) return;
      remoteInput = data;
      remoteAt = performance.now();
      wirePitch += clamp(data[16], -3, 3); wireRoll += clamp(data[17], -3, 3);
      wireDx += clamp(data[19], -2000, 2000); wireDy += clamp(data[20], -2000, 2000);
      if (data[14] === 0 || data[14] === 1) wireSlot = data[14];
      wireEdges |= (data[24] | 0) & 31;
      wireShot ||= data[12] === 1;
      return;
    }
    const block = Tank.duelSnapshotLength + 11;
    if (data[0] === 1 && numberPacket(data, 3 + 2 * block)) {
      const hostClass = DUEL_CLASSES[data[3]], localClass = DUEL_CLASSES[data[3 + block]];
      if (!hostClass || !localClass) return;
      const local = match.mountDuelVehicle(0, localClass), host = match.mountDuelVehicle(1, hostClass);
      bindTank(local); bindTank(host);
      local.applyDuelSnapshot(data.slice(4 + block, 4 + block + Tank.duelSnapshotLength), host);
      host.applyDuelSnapshot(data.slice(4, 4 + Tank.duelSnapshotLength), local);
      droneManager.applyDuelSnapshot(local, data.slice(4 + block + Tank.duelSnapshotLength), scene);
      droneManager.applyDuelSnapshot(host, data.slice(4 + Tank.duelSnapshotLength, 3 + block), scene);
      match.score.blue = data[1]; match.score.red = data[2];
      bots[0] = host;
    } else if (duelBattle && data[0] === 2 && numberPacket(data, 11) && (data[1] === 0 || data[1] === 1)) {
      const shooter = match.tanks[data[1] === 0 ? 1 : 0], target = match.tanks[data[1] === 0 ? 0 : 1];
      netPos.set(data[4], data[5], data[6]); netDir.set(data[7], data[8], data[9]);
      const spec = data[3] === 2 ? DRONE_BELT : data[3] < 0 ? undefined : shooter.stats.shells[data[3] === 1 ? 1 : 0];
      const dist = shooter === match.human ? 0 : camera.getPosition().distance(netPos);
      if (data[2] === 1) {
        ballistics.fireCoaxMG(shooter, netPos, netDir, spec);
        sound.playMG(spec ? 'auto' : 'light', dist);
      } else if (spec?.muzzleSpeed) {
        ballistics.fireCannon(shooter, netPos, netDir, spec, data[10] === 1 ? target : null);
        if (spec.rocket) sound.playRocket(dist);
        else sound.playCannon(shooter.stats.vehicleClass === 'heavy', dist);
      }
    } else if (duelBattle && data[0] === 3 && (numberPacket(data, 20) || numberPacket(data, 9))) {
      const victim = match.tanks[data[2] === 0 ? 1 : 0];
      const attacker = data[1] < 0 ? null : match.tanks[data[1] === 0 ? 1 : 0];
      const isMg = data[3] === 1;
      const killed = data[4] === 1;
      const penetrated = data[8] === 1;
      const ricochet = data[8] === 2;
      const hasSummary = data.length === 20;
      const xrayReport = attacker === match.human && victim && (!isMg || penetrated || ricochet || killed)
        ? {
            victimId: victim.id,
            vehicleClass: victim.stats.vehicleClass,
            armorZone: ricochet ? 'ARMOR (RICOCHET)' : 'HULL',
            penetrated,
            ricochet,
            killed,
            killReason: killed ? 'TARGET DESTROYED' : null,
            weapon: (isMg ? 'mg' : 'cannon') as 'mg' | 'cannon',
            entryLocal: (hasSummary ? [data[9], data[10], data[11]] : [0, 1.2, 0]) as [number, number, number],
            penEndLocal: (hasSummary ? [data[12], data[13], data[14]] : [0, 1.2, 0]) as [number, number, number],
            dirLocal: (hasSummary ? [data[15], data[16], data[17]] : [0, 0, 1]) as [number, number, number],
            turretRelYaw: victim.turretRelYaw,
            spallRays: [],
            hitModules: [],
            allModuleStates: {} as NonNullable<DamageEvent['xrayReport']>['allModuleStates'],
            crewAlive: hasSummary ? Math.max(0, Math.round(data[18])) : victim.crewAlive,
            crewTotal: hasSummary ? Math.max(1, Math.round(data[19])) : victim.crewTotal,
          }
        : null;
      handleDamage({
        victim, attacker, weapon: isMg ? 'mg' : 'cannon', killed,
        amount: 0, hitPoint: netPos.set(data[5], data[6], data[7]), xrayReport,
      }, true);
      if (killed && attacker && victim && attacker.team !== victim.team) {
        const accent = attacker === match.human ? 'kill' : victim === match.human ? 'death' : 'info';
        match.pushFeed(`${attacker.callsign} destroyed ${victim.callsign}`, accent, attacker, victim);
      }
      if (attacker === match.human) {
        hitResultText = penetrated ? 'PENETRATION' : isMg ? 'TARGET HIT' : ricochet ? 'RICOCHET' : 'NO PENETRATION';
        hitResultTimer = 1.2;
      }
    } else if (data[0] === 4 && numberPacket(data, 2) && duelObstacles[data[1]]) {
      world.damageObstacle(duelObstacles[data[1]], 100000);
    } else if (duelBattle && data[0] === 5 && numberPacket(data, 2)) {
      const src = match.tanks[data[1] === 0 ? 1 : 0];
      if (src) {
        effects.spawnFlareBurst(src.position, src.velocity, src.hullYaw, src.team, src.stats.drive === 'air');
        if (src === match.human) sound.playFlare();
      }
    }
  };

  startRoomFn = (host, code) => {
    if (duelRoster) return;
    room?.close();
    const newRoom = new DuelRoom(host, host ? makeCode() : code, (state, detail) => {
      if (room !== newRoom) return;
      hud.setRoomStatus(state, host && (state === 'waiting' || state === 'connected') ? newRoom.code : '', detail);
      if (state === 'connected') {
        duelActive = duelRoster = true;
        const localTeam = host ? 'blue' : 'red';
        droneManager.reset();
        droneManager.localTeam = localTeam;
        droneManager.botLaunchesEnabled = false;
        ballistics.visualOnly = !host;
        match.beginDuel(localTeam);
        match.selectHumanClass(desiredClass);
        match.tanks.forEach(bindTank);
        bots.splice(0, bots.length, match.tanks[1]);
        markerLayer.replaceChildren();
        unitMarkers.splice(0, unitMarkers.length, buildUnitMarker(false, 'Opponent', 'normal'));
        markerLayer.appendChild(unitMarkers[0].el);
        minimapUnits.splice(0, minimapUnits.length, { x: 0, z: 0, yaw: 0, alive: true, spotted: false, ally: false });
        if (host) for (let i = 0; i < duelObstacles.length; i++) {
          if (duelObstacles[i].destroyed) newRoom.send([4, i]);
        }
        if (host) sendDuelSnapshot();
        else newRoom.send([9, DUEL_CLASSES.indexOf(desiredClass)], true);
        kills = deaths = 0;
        controller.setInputEnabled(false);
        document.exitPointerLock?.();
      } else if (state === 'closed') {
        duelActive = duelBattle = false;
        controller.setInputEnabled(false);
        document.exitPointerLock?.();
      }
    }, receiveRoomPacket, (state) => hud.setDuelLobby(state), () => {
      if (room !== newRoom) return;
      duelBattle = true;
      qaFireCannonOnce = false;
      controller.setInputEnabled(true);
      controller.setEngaged(true);
      hud.startDuelBattle();
      hud.setBriefingVisible(false);
      if (document.hasFocus()) canvas.focus();
    });
    room = newRoom;
    newRoom.connect();
  };
  leaveRoomFn = () => {
    room?.close();
    room = null;
    if (duelRoster) {
      duelActive = false;
      duelRoster = false;
      duelBattle = false;
      remoteInput = null;
      remoteAt = 0;
      remoteClass = null;
      wirePitch = wireRoll = wireDx = wireDy = wireEdges = 0;
      wireSlot = -1;
      wireShot = false;
      snapshotTimer = guestSendTimer = 0;
      pendingMenuSelfDestruct = pendingGuestFlare = pendingGuestSD = false;
      ballistics.visualOnly = false;
      droneManager.reset();
      droneManager.localTeam = 'blue';
      droneManager.botLaunchesEnabled = true;
      botAI.reset();
      match.exitDuel();
      rebuildBotTracking();
      kills = deaths = 0;
      controller.setEngaged(false);
      controller.setInputEnabled(true);
      document.exitPointerLock?.();
      hud.resetToStart();
    } else {
      hud.setRoomStatus('idle');
    }
  };
  window.addEventListener('pagehide', () => room?.close());
  let shadowTickToggle = 0;

  // Adaptive quality: L0 = full, L1 = DPR 1.0 + medium world, L2 = L1 + 15 Hz
  // shadows + halved wreck FX + max 4 burning-wreck fire emitters.
  let qualityManual: number | null = null;
  let qualityEma = 8;
  let qualityBadTime = 0;
  let qualityGoodTime = 0;
  let shadowInterval = 2;
  const applyQuality = (lvl: number): void => {
    qualityLevel = lvl;
    renderer.setPixelRatio(lvl === 0 ? getOptimalDpr() : 1.0);
    renderer.setSize(window.innerWidth, window.innerHeight);
    world.setQuality(lvl === 0 ? 'default' : 'medium');
    shadowInterval = lvl === 2 ? 4 : 2;
    destruction.fxRateMul = lvl === 2 ? 0.5 : 1;
    destruction.maxFireWrecks = lvl === 2 ? 4 : Infinity;
  };

  const updateUnitMarkers = (vw: number, vh: number, markerDt: number) => {
    const human = match.human;
    const fpv = controller.droneMode;
    const hideAll = !controller.pointerLocked && !forceHideBriefing;
    for (let i = 0; i < bots.length; i++) {
      const e = bots[i];
      const m = unitMarkers[i];
      if (hideAll || !e.alive) {
        m.el.style.display = 'none';
        continue;
      }

      const dist = (fpv ? camera.getPosition() : human.position).distance(e.position);
      _markerWorldPos.set(
        e.position.x,
        e.position.y + (e.stats.vehicleClass === 'ifv' ? 2.9 : 3.35),
        e.position.z
      );
      projectNdc(_markerWorldPos, camera, _projScratch);
      if (_projScratch.z < -1 || _projScratch.z > 1) {
        m.el.style.display = 'none';
        continue;
      }

      if (m.isAlly) {
        // Allies: small blue chevron + callsign, visible out to 950m, no LOS test
        if (dist > 950) {
          m.el.style.display = 'none';
          continue;
        }
        const sx = (_projScratch.x * 0.5 + 0.5) * vw;
        const sy = (-_projScratch.y * 0.5 + 0.5) * vh;
        m.el.style.display = 'flex';
        m.el.style.transform = `translate3d(${sx.toFixed(1)}px, ${sy.toFixed(1)}px, 0) translate(-50%, -100%)`;
        m.distEl.textContent = ` · ${Math.round(dist)} m`;
        continue;
      }

      // Enemies: spot-range + LOS rules scaled to expanded battlefield
      const maxSpotDist = fpv ? 650 : controller.sniperZoom ? 900 : human.stats.airModel === 'jet' ? 950 : 420;
      if (dist > maxSpotDist) {
        m.el.style.display = 'none';
        continue;
      }

      m.losTimer -= markerDt;
      if (m.losTimer <= 0) {
        m.losTimer = 0.2;
        m.losBlocked = false;
        _losDir.sub2(_markerWorldPos, camera.getPosition());
        const losLen = _losDir.length();
        if (losLen > 1) {
          _losDir.mulScalar(1 / losLen);
          const hit = world.raycastWorld(camera.getPosition(), _losDir, losLen - 2.2);
          if (hit && (hit.hitKind === 'terrain' || !hit.obstacle?.lightCover)) {
            m.losBlocked = true;
          }
        }
      }
      if (m.losBlocked) {
        m.el.style.display = 'none';
        continue;
      }

      const sx = (_projScratch.x * 0.5 + 0.5) * vw;
      const sy = (-_projScratch.y * 0.5 + 0.5) * vh;
      m.el.style.display = 'flex';
      m.el.style.transform = `translate3d(${sx.toFixed(1)}px, ${sy.toFixed(1)}px, 0) translate(-50%, -100%)`;
      m.codeEl.textContent = fpv ? e.callsign : markerCodeForClass(e.stats.vehicleClass);
      m.distEl.textContent = ` · ${Math.round(dist)} m`;
      // Unit markers no longer show HP bars (damage model: crew/modules).
    }
  };

  let activeEnemyCount = 0;
  let lastPlayerThrottle = 0;

  // All simulation work (no HUD/DOM/render) — steppable headlessly via __tankQA.fastForward
  const stepSimulation = (dt: number): void => {
    if (duelRoster && !duelBattle) return;
    const human = match.human;
    const isDeployed = !document.hidden && (controller.pointerLocked || forceHideBriefing);

    const shakeImpulse = effects.consumeCameraShake(camera.getPosition());
    let playerIntent = null;
    if (qaIntentOverride) {
      playerIntent = qaIntentOverride;
    } else if (!cameraOverrideActive && !document.hidden) {
      playerIntent = controller.update(dt, human, world, allTanks, shakeImpulse);
    }
    if (playerIntent && qaFireCannonOnce) {
      playerIntent.fireCannon = true;
      qaFireCannonOnce = false;
    }
    lastPlayerThrottle = playerIntent?.throttle ?? 0;

    const dmx = controller.takeDroneDelta();
    const dEdges = controller.takeDroneEdges();
    const keys = controller.pressedKeys;
    const droneInput: PilotInput = {
      dmx: dmx.dx, dmy: dmx.dy, keys,
      up: keys.has('KeyW') || keys.has('ArrowUp'), down: keys.has('KeyS') || keys.has('ArrowDown'),
      fire: !controller.freeLooking && (controller.primaryHeld || dEdges.lmb || keys.has('Space') || keys.has('KeyC')),
    };
    const guest = duelActive && !room?.host;
    if (guest) {
      if (playerIntent?.deployFlare) pendingGuestFlare = true;
      if (playerIntent?.selfDestruct) pendingGuestSD = true;
      guestSendTimer -= dt;
      const edgeBits = Number(dEdges.lmb) | (Number(dEdges.rmb) << 1) | (Number(pendingGuestFlare) << 2) | (Number(pendingGuestSD) << 3) | (Number(!!playerIntent?.highAlpha) << 4);
      const urgent = (edgeBits & 15) !== 0 || playerIntent?.selectShell === 0 || playerIntent?.selectShell === 1 || !!playerIntent?.fireCannon;
      if (urgent || guestSendTimer <= 0) {
        guestSendTimer = 1 / 30;
        const a = playerIntent?.aimPoint, o = playerIntent?.aimRayOrigin;
        const side = Number(keys.has('KeyA') || keys.has('ArrowLeft')) - Number(keys.has('KeyD') || keys.has('ArrowRight'));
        room?.send([0, DUEL_CLASSES.indexOf(desiredClass), Number(isDeployed),
          playerIntent?.throttle ?? 0, playerIntent?.steer ?? 0, Number(!!playerIntent?.brake),
          a?.x ?? 0, a?.y ?? 0, a?.z ?? 0, o?.x ?? 0, o?.y ?? 0, o?.z ?? 0,
          Number(!!playerIntent?.fireCannon), Number(!!playerIntent?.fireMG), playerIntent?.selectShell ?? -1,
          playerIntent?.flightYaw ?? 10, playerIntent?.flightPitchDelta ?? 0, playerIntent?.flightRollDelta ?? 0,
          playerIntent?.collectiveAdjust ?? 0, dmx.dx, dmx.dy, side, Number(droneInput.up) - Number(droneInput.down),
          Number(droneInput.fire), edgeBits, playerIntent?.flightAimPitch ?? 10], (edgeBits & 15) !== 0);
        pendingGuestFlare = false;
        pendingGuestSD = false;
      }
      for (const tank of allTanks) tank.animateDuelReplica(dt);
    } else {
      if (pendingMenuSelfDestruct) {
        pendingMenuSelfDestruct = false;
        human.selfDestruct(tankCallbacks.onCrashExplosion);
      }
      human.stepKinematics(dt, isDeployed ? playerIntent : null, world, allTanks, tankCallbacks);
      if (duelActive) {
        const latest = remoteInput && performance.now() - remoteAt < 1500 ? remoteInput : null;
        const cls = latest ? DUEL_CLASSES[latest[1]] : null;
        if (cls && cls !== remoteClass) {
          remoteClass = cls;
          match.selectDuelClass(1, cls);
        }
        const opponent = match.tanks[1];
        bindTank(opponent);
        const intent: TankIntent | null = latest?.[2] === 1 ? {
          throttle: clamp(latest[3], -1, 1), steer: clamp(latest[4], -1, 1), brake: latest[5] === 1,
          aimPoint: remoteAim.set(latest[6], latest[7], latest[8]), aimRayOrigin: remoteOrigin.set(latest[9], latest[10], latest[11]),
          fireCannon: wireShot || latest[12] === 1, fireMG: latest[13] === 1, selectShell: wireSlot === 0 || wireSlot === 1 ? wireSlot : null,
          flightYaw: Math.abs(latest[15]) <= Math.PI ? latest[15] : undefined,
          flightAimPitch: Math.abs(latest[25]) <= Math.PI ? latest[25] : undefined,
          highAlpha: (latest[24] & 16) !== 0,
          flightPitchDelta: clamp(wirePitch, -3, 3), flightRollDelta: clamp(wireRoll, -3, 3),
          collectiveAdjust: clamp(latest[18], -1, 1),
          deployFlare: (wireEdges & 4) !== 0,
          selfDestruct: (wireEdges & 8) !== 0,
        } : (wireEdges & 8) !== 0 ? {
          throttle: 0, steer: 0, brake: true, aimPoint: remoteAim, fireCannon: false, fireMG: false, selfDestruct: true,
        } : null;
        const airborne = droneManager.drones.find((d) => d.team === opponent.team && d.alive && d.health > 0);
        opponent.stepKinematics(dt, airborne ? null : intent, world, allTanks, tankCallbacks);
        droneManager.opponentInput = null;
        if (intent && latest) {
          if (airborne) {
            remoteKeys.clear();
            if (latest[21] > 0) remoteKeys.add('KeyA');
            if (latest[21] < 0) remoteKeys.add('KeyD');
            droneManager.opponentInput = { dmx: clamp(wireDx, -2000, 2000), dmy: clamp(wireDy, -2000, 2000),
              up: latest[22] > 0, down: latest[22] < 0, fire: latest[23] === 1, keys: remoteKeys };
            if (wireEdges & 2) airborne.phase = 'fall';
          } else if ((wireEdges & 1) && opponent.alive && opponent.stats.vehicleClass === 'support' &&
            !droneManager.drones.some((d) => d.team === opponent.team && d.alive)) {
            droneManager.launch(opponent, { kind: opponent.selectedShellIndex === 1 ? 'fpv' : 'gun' });
          }
        }
        wirePitch = wireRoll = wireDx = wireDy = wireEdges = 0;
        wireShot = false;
        wireSlot = -1;
      } else {
        const aiIntents = isDeployed ? botAI.update(dt, bots, allTanks, world, (t) => ballistics.hasIncomingGuidedMissile(t)) : null;
        for (const bot of bots) bot.stepKinematics(dt, aiIntents?.get(bot.id) ?? null, world, allTanks, tankCallbacks);
      }
    }

    // Drone pilot camera and local controls.
    const playerDrone = droneManager.playerDrone;
    const onCarrier = human.stats.vehicleClass === 'support';
    if (playerDrone) {
      if (!wasFpv && !wasGunDrone && guest) controller.saveChaseState();
      droneManager.playerInput = isDeployed ? droneInput : null;
      controller.droneMode = true;
      if (!guest && isDeployed && dEdges.rmb) playerDrone.phase = 'fall';
      playerDrone.getCameraPose(_fpvPos, _fpvQuat);
      controller.fpvCamPos = _fpvPos;
      controller.fpvCamQuat = _fpvQuat;
      fpvExitT = -1;
      wasFpv = playerDrone.kind === 'fpv';
      wasGunDrone = playerDrone.kind === 'gun';
    } else {
      droneManager.playerInput = null;
      if (wasGunDrone) controller.restoreChaseState();
      wasGunDrone = false;
      const exiting = wasFpv && fpvExitT < 0;
      if (exiting) {
        fpvExitT = 3.2;
        _fpvPos.copy(_lastFpvPos);
        _fpvQuat.copy(_lastFpvQuat);
        if (droneManager.lastDetonation.shooter?.team === human.team && droneManager.lastDetonation.shooter.isHuman) {
          const hit = droneManager.lastDetonation.pos;
          applyQuat(_fpvDirTmp.set(0, 0, -1), _fpvQuat);
          _fpvPos.copy(hit).addScaled(_fpvDirTmp, -6);
          _fpvPos.y = Math.max(_fpvPos.y, world.getHeightAt(_fpvPos.x, _fpvPos.z) + 1.4, hit.y + 1.75);
          quatLookAtMinusZ(_fpvQuat, _fpvPos, hit, Vec3.UP);
        }
      }
      if (fpvExitT >= 0) {
        // Hold on the blast before returning to the vehicle.
        fpvExitT -= dt;
        controller.droneMode = true;
        controller.fpvCamPos = _fpvPos;
        controller.fpvCamQuat = _fpvQuat;
        if (fpvExitT < 0) {
          controller.droneMode = false;
          controller.fpvCamPos = null;
          controller.fpvCamQuat = null;
          controller.restoreChaseState();
        }
      } else {
        controller.droneMode = false;
        controller.fpvCamPos = null;
        controller.fpvCamQuat = null;
      }
      wasFpv = false;
      if (!guest && isDeployed && human.alive && !controller.droneMode && onCarrier && dEdges.lmb && droneManager.cooldownLeft(human) <= 0) {
        controller.saveChaseState();
        if (droneManager.launch(human, { autopilot: false, kind: human.selectedShellIndex === 1 ? 'fpv' : 'gun' })) {
          controller.droneMode = true;
        }
      }
    }
    if (!guest) droneManager.update(dt, scene, isDeployed || duelActive);
    if (playerDrone?.alive) {
      // Follow the integrated position, not the previous frame's pose inside the moving drone.
      playerDrone.getCameraPose(_fpvPos, _fpvQuat);
      if (!cameraOverrideActive) controller.applyDroneCamera();
      _lastFpvPos.copy(_fpvPos);
      _lastFpvQuat.copy(_fpvQuat);
    }

    ballistics.update(dt, world, allTanks, handleDamage, destruction.getDecoyPoints(), effects.getFlareDecoys());
    if (!guest) match.update(dt);
    if (duelActive && room?.host) {
      bots[0] = match.tanks[1];
      match.tanks.forEach(bindTank);
      snapshotTimer -= dt;
      if (snapshotTimer <= 0) {
        snapshotTimer = Math.max(0, snapshotTimer + 1 / 30);
        sendDuelSnapshot();
      }
    }
    world.update(dt, human.position, camera.getPosition());
    effects.update(dt, camera);
    destruction.update(dt, camera.getPosition());

    // Minimap unit telemetry + enemy spotting (red visible only within 220m of a live blue tank)
    activeEnemyCount = 0;
    for (let i = 0; i < bots.length; i++) {
      const e = bots[i];
      const u = minimapUnits[i];
      u.x = e.position.x;
      u.z = e.position.z;
      u.yaw = e.hullYaw;
      u.alive = e.alive;
      if (e.team !== human.team) {
        if (e.alive) {
          activeEnemyCount++;
          u.spotted = false;
          for (let a = 0; a < allTanks.length; a++) {
            const ally = allTanks[a];
            if (!ally.alive || ally.team !== human.team) continue;
            const sdx = ally.position.x - e.position.x;
            const sdz = ally.position.z - e.position.z;
            const spotRange = ally.stats.vehicleClass === 'humvee' ? 680 : ally.stats.vehicleClass === 'aa' || ally.stats.vehicleClass === 'f22' ? 560 : 380;
            if (sdx * sdx + sdz * sdz <= spotRange * spotRange) {
              u.spotted = true;
              break;
            }
          }
        } else {
          u.spotted = false;
        }
      }

      // Ford tracking: a crossing = side flip between two non-zero readings
      world.getRiverSides(e.position.x, e.position.z, riverSidesNow);
      const prevSides = riverSidePrev[i];
      const cross = riverCrossings[i];
      for (let ri = 0; ri < riverSidesNow.length; ri++) {
        const s = riverSidesNow[ri];
        const p = prevSides[ri];
        if (s !== 0 && p !== 0 && s !== p) cross[ri]++;
        if (s !== 0) prevSides[ri] = s;
      }
    }
  };

  const FIXED_DT = 1 / 60;
  const MAX_SIM_STEPS = 6;
  let simAccum = 0;
  let duelMenuAccum = 0;

  // Keep the hosted battle moving when the host switches tabs, without rendering.
  window.setInterval(() => {
    if (duelBattle && room?.host && document.hidden) {
      for (let k = 0; k < 3; k++) stepSimulation(FIXED_DT);
    }
  }, 50);

  let lastDuelFrame = performance.now();
  let wasRespawnChooserOpen = false;
  function tick(now: number): void {
    requestAnimationFrame(tick);

    // Zero GPU burn when browser tab is hidden/minimized!
    if (document.hidden) {
      lastDuelFrame = lastFrameTime = now;
      simAccum = 0;
      duelMenuAccum = 0;
      return;
    }

    const isDeployed = controller.pointerLocked || forceHideBriefing;
    if (duelBattle && !isDeployed) {
      // Keep duel simulation at fixed 60 Hz cadence without rendering the open menu at 60 Hz.
      const elapsedSec = Math.min(Math.max((now - lastDuelFrame) * 0.001, 0), 0.1);
      lastDuelFrame = now;
      duelMenuAccum = Math.min(duelMenuAccum + elapsedSec, FIXED_DT * MAX_SIM_STEPS);
      let steps = 0;
      while (duelMenuAccum >= FIXED_DT && steps < MAX_SIM_STEPS) {
        stepSimulation(FIXED_DT);
        duelMenuAccum -= FIXED_DT;
        steps++;
      }
    } else {
      lastDuelFrame = now;
      duelMenuAccum = 0;
    }
    // Thermal frame limiter: 60 FPS max when playing (prevents 120Hz ProMotion double GPU load), 15 FPS when paused on menu!
    const minIntervalMs = isDeployed || cameraOverrideActive ? 15.6 : 64.0;
    const elapsedMs = now - lastFrameTime;
    if (elapsedMs < minIntervalMs) {
      return;
    }

    const rawDt = elapsedMs * 0.001;
    lastFrameTime = now;
    const dt = Math.min(Math.max(rawDt, 0.001), 0.1);
    fpsSmooth = lerp(fpsSmooth, 1 / Math.max(rawDt, 0.001), 0.08);

    // Hitch instrumentation: snapshot per-frame work counters at frame start
    const marks0 = {
      programs: renderer.info.programs?.length ?? 0,
      merges: benchDest.mergeCount,
      explosions: effects.explosionsSpawned,
      xrays: xrayFlashCount,
      raycasts: world.raycastCount,
    };
    const frameStart = performance.now();
    frameTimeBuf[frameTimeHead] = now;
    frameTimeHead = (frameTimeHead + 1) % FRAME_TIME_CAP;
    if (frameTimeCount < FRAME_TIME_CAP) frameTimeCount++;

    const respawnChooserOpen = !match.human.alive && !controller.droneMode && !duelRoster && isDeployed;
    if (respawnChooserOpen && !wasRespawnChooserOpen) {
      controller.unlockForUI();
    }
    wasRespawnChooserOpen = respawnChooserOpen;
    if (!forceHideBriefing) {
      hud.setBriefingVisible((duelRoster && !duelBattle) || (!controller.pointerLocked && !respawnChooserOpen));
    }

    const _perfS0 = perfProbe.active ? performance.now() : 0;
    if (isDeployed && (!duelRoster || duelBattle)) {
      // Fixed-timestep accumulator (dt = 1/60) for 20/30/60/120 Hz physics parity
      simAccum = Math.min(simAccum + dt, FIXED_DT * MAX_SIM_STEPS);
      let steps = 0;
      while (simAccum >= FIXED_DT - 1e-4 && steps < MAX_SIM_STEPS) {
        stepSimulation(FIXED_DT);
        simAccum = Math.max(0, simAccum - FIXED_DT);
        steps++;
      }
    } else {
      simAccum = 0;
      if (!duelBattle && !cameraOverrideActive) controller.update(dt, match.human, world, allTanks, 0);
    }
    if (perfProbe.active) perfProbe.simMs += performance.now() - _perfS0;
    const playerTank = match.human;

    const vw = window.innerWidth;
    const vh = window.innerHeight;
    preview.update(!isDeployed && !cameraOverrideActive, desiredClass, playerTank.team, camera);
    projectWorldToScreen(controller.commanderAimWorld, camera, vw, vh, commanderAimScreen, _projScratch);

    const playerDualWeapon = Boolean(playerTank.stats.hasMainCannon && playerTank.stats.salvoSize && playerTank.stats.hasCoaxMG);
    if (playerDualWeapon && playerTank.selectedShellIndex === 1) {
      playerTank.getCoaxWorld(_muzzlePos, _muzzleDir);
    } else {
      playerTank.getMuzzleWorld(_muzzlePos, _muzzleDir);
    }
    const activeShell = playerTank.activeShell;
    if (isDeployed || cameraOverrideActive) {
      const rangeMeters = predictBarrelImpact(
        _muzzlePos,
        _muzzleDir,
        activeShell.muzzleSpeed,
        world,
        allTanks,
        playerTank,
        _boreImpactWorld,
        activeShell
      );
      projectWorldToScreen(_boreImpactWorld, camera, vw, vh, gunnerBoreScreen, _projScratch);
      gunnerBoreScreen.rangeMeters = rangeMeters;
    } else {
      gunnerBoreScreen.visible = false;
      gunnerBoreScreen.onTarget = false;
    }
    // Project Tank Turret FCS target lock-on ([T]) box & predicted lead diamond
    let turretLockTelemetry: HUDTelemetry['turretLock'];
    const tLock = controller.turretLockTarget;
    if (tLock && tLock.alive && !controller.droneMode) {
      tLock.getCenterMassWorld(_projScratch);
      projectWorldToScreen(_projScratch, camera, vw, vh, turretLockScreen, _markerWorldPos);
      projectWorldToScreen(controller.turretLockLeadWorld, camera, vw, vh, turretLeadScreen, _markerWorldPos);
      const tMargin = 40;
      const onScreen =
        turretLockScreen.visible &&
        turretLockScreen.x >= -tMargin &&
        turretLockScreen.x <= vw + tMargin &&
        turretLockScreen.y >= -tMargin &&
        turretLockScreen.y <= vh + tMargin;
      const leadOnScreen =
        turretLeadScreen.visible &&
        turretLeadScreen.x >= -tMargin &&
        turretLeadScreen.x <= vw + tMargin &&
        turretLeadScreen.y >= -tMargin &&
        turretLeadScreen.y <= vh + tMargin;
      reusableTurretLock.targetId = tLock.id;
      reusableTurretLock.label = tLock.stats.displayName;
      reusableTurretLock.screenX = turretLockScreen.x;
      reusableTurretLock.screenY = turretLockScreen.y;
      reusableTurretLock.leadScreenX = turretLeadScreen.x;
      reusableTurretLock.leadScreenY = turretLeadScreen.y;
      reusableTurretLock.onScreen = onScreen;
      reusableTurretLock.leadOnScreen = leadOnScreen;
      reusableTurretLock.rangeMeters = playerTank.position.distance(tLock.position);
      turretLockTelemetry = reusableTurretLock;
    }

    if (isDeployed || cameraOverrideActive) {
      const aimRefX = turretLockTelemetry?.leadOnScreen ? turretLockTelemetry.leadScreenX : commanderAimScreen.x;
      const aimRefY = turretLockTelemetry?.leadOnScreen ? turretLockTelemetry.leadScreenY : commanderAimScreen.y;
      const reticlePixelGap = Math.hypot(
        gunnerBoreScreen.x - aimRefX,
        gunnerBoreScreen.y - aimRefY
      );
      gunnerBoreScreen.onTarget = reticlePixelGap < 18 && playerTank.cannonCooldown <= 0.01;
    }

    // Project the seeker box. The seeker itself tracks the aim ray, not the render camera.
    let lockOnTelemetry: HUDTelemetry['lockOn'];
    const seeker = playerTank.seekerLock;
    if (!controller.freeLooking && seeker?.target && seeker.progress > 0 && playerTank.stats.salvoSize) {
      const lt = seeker.target as Tank;
      lt.getCenterMassWorld(_projScratch);
      projectWorldToScreen(_projScratch, camera, vw, vh, lockTargetScreen, _markerWorldPos);
      const margin = 30;
      const offScreen =
        !lockTargetScreen.visible ||
        lockTargetScreen.x < -margin ||
        lockTargetScreen.x > vw + margin ||
        lockTargetScreen.y < -margin ||
        lockTargetScreen.y > vh + margin;
      if (!offScreen) {
        reusableLockOn.targetId = lt.id;
        reusableLockOn.progress = seeker.progress;
        reusableLockOn.locked = seeker.locked;
        reusableLockOn.screenX = lockTargetScreen.x;
        reusableLockOn.screenY = lockTargetScreen.y;
        reusableLockOn.onScreen = true;
        reusableLockOn.rangeMeters = playerTank.position.distance(lt.position);
        lockOnTelemetry = reusableLockOn;
      }
    }
    if (lockOnTelemetry?.locked) {
      // Lock box replaces the predicted-impact pip for guided rockets
      gunnerBoreScreen.visible = false;
    }

    hitMarkerTimer = Math.max(0, hitMarkerTimer - dt);
    if (hitMarkerTimer <= 0) hitMarkerKind = 'none';
    hitResultTimer = Math.max(0, hitResultTimer - dt);
    incomingDamageTimer = Math.max(0, incomingDamageTimer - dt);

    const reloadProg =
      1 - clamp(playerTank.cannonCooldown / playerTank.cannonReloadDuration, 0, 1);

    const telemetry = reusableTelemetry;
    telemetry.vehicleClass = playerTank.stats.vehicleClass;
    telemetry.activeShellIndex = playerTank.selectedShellIndex;
    telemetry.shell0Code = playerTank.stats.shells[0].shortCode;
    telemetry.shell1Code = playerTank.stats.shells[1].shortCode;
    telemetry.fpv = droneManager.fpvTelemetry() ?? undefined;
    telemetry.fpvSlotStatus =
      playerTank.stats.vehicleClass === 'support'
        ? droneManager.slotStatus(playerTank).text
        : undefined;
    telemetry.hasMainCannon = playerTank.stats.hasMainCannon;
    telemetry.hasCoaxMG = playerTank.stats.hasCoaxMG;
    telemetry.infiniteMG = playerTank.stats.infiniteMG;
    telemetry.crewAlive = playerTank.crewAlive;
    telemetry.crewTotal = playerTank.crewTotal;
    telemetry.parts = fillPartsTelemetry(playerTank, partsPool, partsActive);
    telemetry.crewPips = fillCrewPipsTelemetry(playerTank, crewPipsPool, crewPipsActive);
    telemetry.onFire = playerTank.isBurning;
    telemetry.fireExtSec = playerTank.fireExtinguisherIn;
    telemetry.hitResultText = hitResultText;
    telemetry.hitResultIntensity = clamp(hitResultTimer / 1.2, 0, 1);
    telemetry.deathReason = playerTank.alive ? null : playerTank.lastKillReason;
    telemetry.baseHealing = playerTank.inBaseHealing;
    telemetry.awaitingRespawnDeploy = match.humanRespawnReady;
    telemetry.selectedRespawnClass = match.selectedHumanClass;
    telemetry.inDuel = duelActive;
    telemetry.alive = playerTank.alive;
    telemetry.respawnRemaining = playerTank.respawnTimer;
    telemetry.speedKmh = playerTank.speed * 3.6;
    telemetry.altitudeM = playerTank.stats.drive === 'air'
      ? Math.max(0, playerTank.position.y - world.getHeightAt(playerTank.position.x, playerTank.position.z))
      : undefined;
    telemetry.highAlphaActive = playerTank.highAlphaActive;
    telemetry.throttle = playerTank.stats.drive === 'air' ? playerTank.flightThrottle : lastPlayerThrottle;
    telemetry.hullYaw = playerTank.hullYaw;
    telemetry.turretWorldYaw = playerTank.turretWorldYaw;
    telemetry.cameraYaw = controller.droneMode
      ? Math.atan2(-camera.getWorldTransform().data[8], -camera.getWorldTransform().data[10])
      : controller.cameraYaw;
    telemetry.cameraFovRad = degToRad(camera.camera!.fov);
    telemetry.cannonReloadProgress = reloadProg;
    telemetry.cannonCooldownSec = playerTank.cannonCooldown;
    telemetry.rocketsLeft = playerTank.rocketsLeft;
    telemetry.salvoSize = playerTank.stats.salvoSize;
    telemetry.flaresLeft = playerTank.flaresLeft;
    telemetry.flaresMax = playerTank.stats.flareCapacity ?? 0;
    telemetry.flareCooldownSec = playerTank.flareCooldown;
    telemetry.missileWarning = ballistics.hasIncomingGuidedMissile(playerTank);
    telemetry.selfDestructProgress = controller.selfDestructProgress;
    telemetry.shellSpeedMs = activeShell.muzzleSpeed;
    telemetry.mgHeat = playerTank.mgHeat;
    telemetry.mgOverheated = playerTank.mgOverheated;
    telemetry.lockOn = lockOnTelemetry;
    telemetry.turretLock = turretLockTelemetry;
    telemetry.kills = kills;
    telemetry.deaths = deaths;
    telemetry.activeEnemies = activeEnemyCount;
    telemetry.playerTeam = playerTank.team;
    telemetry.fps = Math.round(fpsSmooth);
    telemetry.hitMarker.kind = hitMarkerKind;
    telemetry.hitMarker.intensity = clamp(hitMarkerTimer * 2.2, 0, 1);
    telemetry.incomingDamageArc.fromWorldYaw = incomingDamageYaw;
    telemetry.incomingDamageArc.intensity = clamp(incomingDamageTimer, 0, 1);
    telemetry.pointerLocked = isDeployed;
    telemetry.freeLooking = controller.freeLooking;
    telemetry.sniperZoom = controller.sniperZoom;
    const pd = droneManager.playerDrone;
    telemetry.minimap.playerX = pd ? pd.pos.x : playerTank.position.x;
    telemetry.minimap.playerZ = pd ? pd.pos.z : playerTank.position.z;

    if (isDeployed && playerTank.alive && !cameraOverrideActive) {
      sound.updateSeekerTone(
        Boolean(lockOnTelemetry && !controller.droneMode),
        Boolean(lockOnTelemetry?.locked),
        lockOnTelemetry?.progress ?? 0
      );
      sound.updateRwrWarning(Boolean(telemetry.missileWarning));
    }

    if (!cameraOverrideActive) {
      markerLayer.classList.toggle('is-fpv', controller.droneMode);
      hud.update(telemetry, dt);
      updateUnitMarkers(vw, vh, dt);

      if (isDeployed && !controller.hasTruePointerLock && !forceHideBriefing && !respawnChooserOpen) {
        lockBannerEl.hidden = false;
        lockBannerEl.textContent = controller.pointerLockBlockedByHost
          ? 'Mouse lock is blocked here · click to open in a browser tab'
          : duelBattle ? 'Click to lock mouse · Esc opens menu' : 'Click to aim · Esc pauses';
      } else {
        lockBannerEl.hidden = true;
      }

      hitCam.update(dt);
    } else {
      markerLayer.style.display = 'none';
      lockBannerEl.hidden = true;
    }

    // Refresh directional shadow map every 2nd active frame (30 Hz) — cuts shadow GPU work by 50%!
    shadowTickToggle = (shadowTickToggle + 1) % shadowInterval;
    if (shadowTickToggle === 0) {
      renderer.shadowMap.needsUpdate = true;
    }

    const hideOwnTankInOptic = controller.sniperZoom && !cameraOverrideActive && playerTank.alive;
    if (hideOwnTankInOptic) setVisible(playerTank.root, false);
    const _perfR0 = perfProbe.active ? performance.now() : 0;
    renderer.render();
    if (perfProbe.active) {
      perfProbe.renderMs += performance.now() - _perfR0;
      perfProbe.frames++;
      if (perfProbe.frames >= perfProbe.target) perfProbe.active = false;
    }
    if (hideOwnTankInOptic) setVisible(playerTank.root, true);

    // Hitch log: frames whose total wall time exceeds 25 ms, tagged by work done
    const frameMs = performance.now() - frameStart;
    if (frameMs > 25) {
      const tags: string[] = [];
      const dPrograms = (renderer.info.programs?.length ?? 0) - marks0.programs;
      const dMerges = benchDest.mergeCount - marks0.merges;
      const dExplosions = effects.explosionsSpawned - marks0.explosions;
      const dXrays = xrayFlashCount - marks0.xrays;
      const dRaycasts = world.raycastCount - marks0.raycasts;
      if (dPrograms > 0) tags.push(`shader+${dPrograms}`);
      if (dMerges > 0) tags.push(`wreckBake+${dMerges}`);
      if (dExplosions > 0) tags.push(`explosion+${dExplosions}`);
      if (dXrays > 0) tags.push(`xray+${dXrays}`);
      if (dRaycasts > 200) tags.push(`raycasts+${dRaycasts}`);
      hitchLog.push({
        t: now / 1000,
        ms: Math.round(frameMs * 10) / 10,
        tags: tags.join(',') || 'other',
        rc: dRaycasts,
      });
      if (hitchLog.length > 300) hitchLog.splice(0, hitchLog.length - 300);
    }

    // Adaptive quality: cheap always-on CPU EMA (sim + render submit + HUD).
    qualityEma += (frameMs - qualityEma) * 0.08;
    if (qualityManual === null) {
      if (qualityEma > 12) {
        qualityBadTime += dt;
        qualityGoodTime = 0;
      } else if (qualityEma < 6) {
        qualityGoodTime += dt;
        qualityBadTime = 0;
      } else {
        qualityBadTime = 0;
        qualityGoodTime = 0;
      }
      if (qualityBadTime > 2 && qualityLevel < 2) {
        applyQuality(qualityLevel + 1);
        qualityBadTime = 0;
        qualityGoodTime = 0;
      } else if (qualityGoodTime > 10 && qualityLevel > 0) {
        applyQuality(qualityLevel - 1);
        qualityBadTime = 0;
        qualityGoodTime = 0;
      }
    }
  }

  const killTankNow = (t: Tank, catastrophic: boolean): boolean => {
    if (!t.alive) return false;
    const fx = Math.sin(t.hullYaw);
    const fz = Math.cos(t.hullYaw);
    _markerWorldPos.set(t.position.x + fx * t.stats.collisionRadius, t.position.y + 1.4, t.position.z + fz * t.stats.collisionRadius);
    effects.spawnExplosion(_markerWorldPos, _projScratch.set(0, 1, 0), 1.3, 'tank_kill');
    destruction.applyBlast(_markerWorldPos, 6, 12);
    t.debugKill(catastrophic);
    return true;
  };

  /** Shared guidedTest/guidedScene setup: player rocket 300 m south of a
   *  red tank circling at 12 m/s around (0,-50); all other tanks parked. */
  const setupGuidedScene = (target: Tank): void => {
    const human = match.human;
    const px = 0;
    const pz = -350;
    human.respawnAt(_markerWorldPos.set(px, world.getHeightAt(px, pz), pz), 0);
    (human as unknown as { spawnProtect: number }).spawnProtect = 0;

    target.qaDriveCircle = { cx: 0, cz: -50, radius: 40, speed: 12, phase: 0 };
    target.respawnAt(_markerWorldPos.set(40, world.getHeightAt(40, -50), -50), 0);
    (target as unknown as { spawnProtect: number }).spawnProtect = 0;

    let parkIdx = 0;
    for (const b of allTanks) {
      if (b === human || b === target) continue;
      const a = parkIdx * 2.399;
      const r = 465;
      const x = Math.cos(a) * r;
      const z = Math.sin(a) * r;
      b.respawnAt(_markerWorldPos.set(x, world.getHeightAt(x, z), z), a);
      (b as unknown as { spawnProtect: number }).spawnProtect = 0;
      parkIdx++;
    }
  };

  // Expose QA & GPU render-stats telemetry in dev/local/explicit ?qa=1 environments only
  const qaEnabled =
    Boolean((import.meta as { env?: { DEV?: boolean } }).env?.DEV) ||
    location.hostname === '127.0.0.1' ||
    location.hostname === 'localhost' ||
    location.protocol === 'file:' ||
    location.search.includes('qa=1');
  if (qaEnabled) (window as unknown as Record<string, unknown>).__tankQA = {
    getAssetsForTest: () => assets,
    engageForTest: () => {
      forceHideBriefing = true;
      controller.setEngaged(true);
      hud.setBriefingVisible(false);
      markerLayer.style.display = 'block';
    },
    selectClassForTest: (cls: VehicleClass) => {
      swapPlayerClassFn?.(cls);
    },
    confirmRespawnForTest: (cls?: VehicleClass) => match.confirmHumanRespawn(cls),
    getBaseDomeForTest: (team: 'blue' | 'red') => world.getBaseDome(team),
    getTerrainNormalForTest: (x: number, z: number) => world.getNormalAt(x, z).toArray(),
    setCameraForTest: (px: number, py: number, pz: number, lx: number, ly: number, lz: number) => {
      cameraOverrideActive = true;
      camera.setPosition(px, py, pz);
      camera.lookAt(lx, ly, lz);
      camera.getWorldTransform();
    },
    clearCameraForTest: () => {
      cameraOverrideActive = false;
      markerLayer.style.display = '';
    },
    /** Free-roam stress: teleports the player along a serpentine path every
     *  call to force grass-chunk/terrain work; returns current position. */
    teleportRoamForTest: (leg: number) => {
      const t = match.human;
      // Serpentine across the map: x sweeps -400..400, z oscillates 0..±300
      const phase = (leg % 8) / 8;
      const x = -400 + phase * 800;
      const z = Math.sin(leg * 0.9) * 300;
      const y = world.getHeightAt(x, z);
      t.respawnAt(_markerWorldPos.set(x, y, z), Math.atan2(-x, -z));
      return { x, y, z };
    },
    setWreckFxVisible: (v: boolean) => effects.setWreckFxVisible(v),
    killForTest: (tankId: string, catastrophic: boolean) => {
      const t = allTanks.find((x) => x.id === tankId);
      return t ? killTankNow(t, catastrophic) : false;
    },
    /** Deterministic big-fight stress scene: all bots on a 50–140 m ring ±35°
     *  in front of the camera, facing the ring centre; 5 are killed
     *  catastrophically (wreck FX on). Leaves a 3v3 bot fight + 5 wrecks. */
    setupBigFight: () => {
      const human = match.human;
      const camYaw = controller.cameraYaw;
      const ringX = human.position.x + Math.sin(camYaw) * 95;
      const ringZ = human.position.z + Math.cos(camYaw) * 95;
      const n = bots.length;
      for (let i = 0; i < n; i++) {
        const b = bots[i];
        const bearing = camYaw + degToRad(-35 + (70 * i) / Math.max(1, n - 1));
        const dist = 50 + ((i * 53) % 91);
        const x = human.position.x + Math.sin(bearing) * dist;
        const z = human.position.z + Math.cos(bearing) * dist;
        const y = world.getHeightAt(x, z);
        b.respawnAt(_markerWorldPos.set(x, y, z), Math.atan2(ringX - x, ringZ - z));
        (b as unknown as { spawnProtect: number }).spawnProtect = 0;
      }
      // Kill indices 1,3 (blue) + 6,8,10 (red) -> 3v3 still fighting, 5 wrecks
      for (const idx of [1, 3, 6, 8, 10]) {
        if (bots[idx]) killTankNow(bots[idx], true);
      }
      return { placed: n, killed: 5 };
    },
    /** Synchronous GPU+CPU frame cost: n renders at the 30 Hz shadow cadence,
     *  forced to completion with a 1x1 readPixels. */
    benchRender: (n: number) => {
      const frames = Math.max(1, Math.round(n));
      const t0 = performance.now();
      for (let i = 0; i < frames; i++) {
        renderer.shadowMap.needsUpdate = i % 2 === 0;
        renderer.render();
      }
      const gl = renderer.getContext();
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
      const total = performance.now() - t0;
      return {
        msPerFrame: Math.round((total / frames) * 100) / 100,
        totalMs: Math.round(total * 10) / 10,
        calls: renderer.info.render.calls,
        triangles: renderer.info.render.triangles,
        programs: renderer.info.programs?.length ?? 0,
        dpr: renderer.getPixelRatio(),
      };
    },
    setBenchToggle: (name: string, on: boolean) => {
      switch (name) {
        case 'smoke':
          benchFx.smokeMesh.entity.enabled = on;
          break;
        case 'fire':
          benchFx.fireMesh.entity.enabled = on;
          break;
        case 'debris':
          for (const m of benchDest.debrisMeshes) m.entity.enabled = on;
          break;
        case 'wreckFx':
          effects.wreckFxVisible = on;
          break;
        case 'pointLights':
          for (const s of benchFx.lightPool) s.light.enabled = on;
          for (const l of benchDest.wreckLights) l.enabled = on;
          break;
        case 'shadows':
          renderer.shadowMap.enabled = on;
          scene.forEach((o) => {
            for (const mi of (o as Entity).render?.meshInstances ?? []) (mi.material as Material).update();
          });
          break;
        case 'grass':
          if (benchWorld.grassMesh) benchWorld.grassMesh.entity.enabled = on;
          break;
        case 'wrecks':
          for (const w of benchDest.wrecks) w.group.enabled = on && w.active;
          break;
        case 'vehicles':
          for (const t of allTanks) t.root.enabled = on && t.alive;
          break;
        case 'markers':
          markerLayer.style.display = on ? '' : 'none';
          break;
        default:
          return false;
      }
      return true;
    },
    setBenchDpr: (x: number) => {
      renderer.setPixelRatio(Math.max(0.5, x));
      renderer.setSize(window.innerWidth, window.innerHeight);
      return renderer.getPixelRatio();
    },
    getQualityLevel: () => qualityLevel,
    forceQualityLevel: (n: number | null) => {
      qualityManual = n;
      if (n !== null) applyQuality(Math.max(0, Math.min(2, Math.round(n))));
      return qualityLevel;
    },
    getHitchLog: () => hitchLog.slice(),
    /** Program cache keys for shader-growth diffing (dev tooling). */
    getProgramKeys: () => Array.from({ length: renderer.info.programs.length }, (_, i) => `playcanvas_shader_${i}`),
    /** Timestamps (ms) of executed ticks — deltas give true rendered-frame pacing. */
    getFrameTimes: () => getFrameTimesChrono(),
    /** Mesh counts per rig region for all 5 classes x 2 teams (dev tooling). */
    getRigMeshCounts: () => {
      const out: Record<string, { total: number; hull: number; turret: number; gun: number; wheels: number; physical: number; glass: number }> = {};
      const classes: VehicleClass[] = ['normal', 'heavy', 'ifv', 'humvee', 'rocket'];
      const teams: Team[] = ['blue', 'red'];
      for (const cls of classes) {
        for (const team of teams) {
          const rig = instantiateTankRig(assets, cls, team);
          const wheelNodes = new Set<Entity>(rig.wheels.map((w) => w.node));
          const counts = { total: 0, hull: 0, turret: 0, gun: 0, wheels: 0, physical: 0, glass: 0 };
          const inSubtree = (root: Entity, mesh: Entity): boolean => {
            for (let p: Entity | null = mesh; p; p = p.parent as Entity | null) {
              if (p === root) return true;
              if (p === rig.visualRoot) return false;
            }
            return false;
          };
          rig.visualRoot.forEach((node) => {
            const o = node as Entity;
            for (const mi of o.render?.meshInstances ?? []) {
              counts.total++;
              const ms = mi.material as StandardMaterial;
              if (ms.clearCoat > 0) counts.physical++;
              if (ms.opacity < 1 || ms.blendType !== 0 || /glass|window|lens/.test((ms.name || '').toLowerCase())) counts.glass++;
              if (inSubtree(rig.gunRecoilGroup, o)) counts.gun++;
              else if (inSubtree(rig.turretPivot, o)) counts.turret++;
              else {
                let isWheel = false;
                for (const w of wheelNodes) if (inSubtree(w, o)) { isWheel = true; break; }
                if (isWheel) counts.wheels++; else counts.hull++;
              }
            }
          });
          out[`${cls}_${team}`] = counts;
          disposeRig(rig);
        }
      }
      return out;
    },
    physicsSelfTest: () => destruction.selfTest(),
    getWreckState: () => destruction.getWreckState(),
    probeWreckClearance: () => destruction.probeClearance(),
    perfSample: (frames: number) => {
      perfProbe.active = true;
      perfProbe.target = Math.max(1, Math.round(frames));
      perfProbe.frames = 0;
      perfProbe.simMs = 0;
      perfProbe.renderMs = 0;
    },
    getPerfResult: () => ({
      frames: perfProbe.frames,
      simMsAvg: perfProbe.frames ? perfProbe.simMs / perfProbe.frames : 0,
      renderMsAvg: perfProbe.frames ? perfProbe.renderMs / perfProbe.frames : 0,
      active: perfProbe.active,
    }),
    getRenderStats: () => ({
      calls: renderer.info.render.calls,
      triangles: renderer.info.render.triangles,
      programs: renderer.info.programs?.length ?? 0,
      geometries: renderer.info.memory.geometries,
      textures: renderer.info.memory.textures,
      activeClass: match.human.stats.vehicleClass,
      activeShell: match.human.activeShell.shortCode,
      mgHeat: match.human.mgHeat,
      rocketsLeft: match.human.rocketsLeft,
      salvoActive: match.human.salvoInProgress,
    }),
    fastForward: (seconds: number) => {
      const steps = Math.max(1, Math.round(seconds / FIXED_DT));
      for (let i = 0; i < steps; i++) {
        stepSimulation(FIXED_DT);
      }
    },
    /** F4b screenshot helper: fires a crafted real takeDamage shot at the
     *  nearest suitable enemy so the hit-result readout / HitCam show
     *  RICOCHET, NO PENETRATION or PENETRATION · … for real. */
    probeHitForTest: (kind: 'ricochet' | 'pen' | 'nopen') => {
      const human = match.human;
      const wantCls = kind === 'pen' ? 'humvee' : kind === 'ricochet' ? 'normal' : 'heavy';
      let victim: Tank | null = null;
      let best = Infinity;
      for (const t of allTanks) {
        if (t.team === human.team || !t.alive) continue;
        if (kind === 'pen' && t.stats.vehicleClass !== 'humvee') continue;
        if (kind !== 'pen' && t.stats.vehicleClass === 'humvee') continue;
        const d = distSq(t.position, human.position);
        if (d < best) { best = d; victim = t; }
      }
      if (!victim) {
        for (const t of allTanks) {
          if (t.team === human.team || !t.alive) continue;
          const d = distSq(t.position, human.position);
          if (d < best) { best = d; victim = t; }
        }
      }
      if (!victim) return { error: 'no enemy' };
      const v = victim;
      (v as unknown as { spawnProtect: number }).spawnProtect = 0;
      const db = v.getDamageBounds();
      const part = v.rig.hullTiltGroup;
      part.getWorldTransform();
      const lp = new Vec3();
      const A = new Vec3();
      const M = new Vec3();
      const D = new Vec3();
      const L = 120;
      let spec: ShellSpec | undefined;
      let dmg = 2.8;
      let weapon: 'cannon' | 'mg' = 'mg';
      if (kind === 'ricochet') {
        // grazing shot across the front plate, ~80 deg off the face normal
        spec = TANK_STATS.normal.shells[0];
        dmg = spec.directDamage; weapon = 'cannon';
        lp.set(
          db.hullMin.x + db.hullSize.x * 0.12,
          db.hullMin.y + db.hullSize.y * 0.55,
          db.hullMin.z + db.hullSize.z - 0.15
        );
        applyMat4(lp, part.getWorldTransform(), A);
        transformDirection(D.set(-0.985, 0, -0.173), part.getWorldTransform()).normalize();
      } else if (kind === 'pen') {
        // .50 cal into the hull side plate of a soft-skin
        spec = TANK_STATS.humvee.shells[0];
        dmg = spec.directDamage; weapon = 'cannon';
        lp.set(db.hullMin.x + db.hullSize.x, db.hullMin.y + db.hullSize.y * 0.5, db.hullMin.z + db.hullSize.z * 0.5);
        applyMat4(lp, part.getWorldTransform(), A);
        transformDirection(D.set(-1, 0, 0), part.getWorldTransform()).normalize();
      } else {
        // 7.62 coax vs heavy front: never penetrates
        lp.set(
          db.hullMin.x + db.hullSize.x * 0.5,
          db.hullMin.y + db.hullSize.y * 0.55,
          db.hullMin.z + db.hullSize.z - 0.15
        );
        applyMat4(lp, part.getWorldTransform(), A);
        transformDirection(D.set(0, -0.02, -1), part.getWorldTransform()).normalize();
      }
      M.copy(A).addScaled(D, -L);
      const killed = v.takeDamage(dmg, A, M, D, weapon, spec, { attacker: human });
      // Route through the same DamageEvent path Ballistics uses so the
      // hit marker / hit-result readout / HitCam / scoring all fire.
      handleDamage({
        victim: v,
        attacker: human,
        amount: dmg,
        killed,
        hitPoint: A,
        weapon,
        xrayReport: v.lastXRayReport,
        killReason: v.lastKillReason,
      });
      return {
        ok: true,
        victim: v.id,
        cls: v.stats.vehicleClass,
        penetrated: v.lastXRayReport?.penetrated ?? null,
        ricochet: v.lastXRayReport?.ricochet ?? null,
        killed,
        text: hitResultText,
      };
    },
    /** F4b screenshot helper: puts the player MBT into a damaged state —
     *  engine destroyed, left track mid-repair, loader out, fuel fire burning. */
    damageShowcaseForTest: () => {
      const t = match.human;
      if (!t.alive) t.respawnAt(t.position.clone(), t.hullYaw);
      // Move outside base dome so base repair/extinguish does not undo showcase damage
      if (world.isInsideBaseDome(t.team, t.position)) {
        const outZ = t.team === 'blue' ? -1180 : 1180;
        const outY = world.getHeightAt(0, outZ);
        t.respawnAt(_markerWorldPos.set(0, outY, outZ), t.hullYaw);
      }
      t.debugDamageModule('track_left', 999);
      for (let i = 0; i < 4 * 60; i++) stepSimulation(FIXED_DT); // repair 12 -> ~8 s
      t.debugDamageModule('engine', 999);
      t.debugDamageModule('fuel', 999);   // starts the fire
      t.debugDamageModule('loader', 999); // crew seat out
      for (let i = 0; i < 2 * 60; i++) stepSimulation(FIXED_DT); // fire ~2 s in
      return {
        alive: t.alive,
        crew: `${t.crewAlive}/${t.crewTotal}`,
        burning: t.isBurning,
        fireExtIn: t.fireExtinguisherIn,
        trackRepair: t.moduleRepairRemaining('track_left'),
      };
    },
    /** Precise teleport for verification shots (x, z, yaw radians). */
    teleportForTest: (x: number, z: number, yaw = 0) => {
      const t = match.human;
      const y = world.getHeightAt(x, z);
      t.respawnAt(_markerWorldPos.set(x, y, z), yaw);
      return { x, y, z };
    },
    /** Fire a shell straight down into the river at (x,z) for splash shots. */
    splashAtForTest: (x: number, z: number) => {
      const lvl = world.getWaterLevelAt(x, z);
      const depth = world.getWaterDepthAt(x, z);
      if (depth <= 0.05) return { ok: false, reason: 'no water', depth };
      const dir = new Vec3(0, -1, 0);
      const pos = new Vec3(x, lvl + 60, z);
      ballistics.fireCannon(match.human, pos, dir, match.human.activeShell);
      return { ok: true, depth, level: lvl };
    },
    /** Single-point water query for ford scouting. */
    waterAtForTest: (x: number, z: number) => ({
      depth: world.getWaterDepthAt(x, z),
      level: world.getWaterLevelAt(x, z),
      height: world.getHeightAt(x, z),
    }),
    /** World/terrain probe for F2 verification. */
    probeWorld: () => ({
      worldHalfSize: world.worldHalfSize,
      mounds: world.moundCount,
      moundSamples: world.getMoundRadarSamples(),
      rivers: world.riverCount,
      obstacles: world.obstacleCount,
      grass: world.grassStats,
      waterSamples: radarRivers.flatMap((river) => river.filter(({ x }) => Math.abs(x) <= 200)
        .map(({ x, z }) => ({ x, z, depth: world.getWaterDepthAt(x, z), level: world.getWaterLevelAt(x, z) }))),
      spawnChecks: (() => {
        const out: { x: number; z: number; ok: boolean; depth: number }[] = [];
        let seed = 1234567;
        const rng = () => {
          seed = (seed * 1664525 + 1013904223) >>> 0;
          return seed / 4294967296;
        };
        for (let i = 0; i < 30; i++) {
          const ang = rng() * Math.PI * 2;
          const rad = 10 + rng() * 35;
          const bz = i % 2 === 0 ? -1420 : 1420;
          const x = Math.cos(ang) * rad;
          const z = bz + Math.sin(ang) * rad;
          const depth = world.getWaterDepthAt(x, z);
          out.push({ x: Math.round(x), z: Math.round(z), ok: depth <= 0.02, depth: Math.round(depth * 100) / 100 });
        }
        return out;
      })(),
    }),
    getKillReasonHistogram: () => ({ ...match.killReasons }),
    getCamDebug: () => ({
      yaw: controller.cameraYaw,
      pitch: controller.cameraPitch,
      fov: camera.camera!.fov,
      droneMode: controller.droneMode,
      freeLooking: controller.freeLooking,
      aim: controller.commanderAimWorld.toArray(),
      fpvActive: !!controller.fpvCamPos,
      fpvExitT,
      camPos: camera.getPosition().toArray().map((v) => Math.round(v * 10) / 10),
      camDir: _fpvDirTmp.copy(camera.forward).toArray().map((v) => Math.round(v * 100) / 100),
      dbgWrite: (controller as unknown as { _dbgCamWrite: string })._dbgCamWrite,
      saved: (() => { const c = controller as unknown as { _savedCamYaw: number; _savedCamPitch: number }; return [Math.round(c._savedCamYaw * 1000) / 1000, Math.round(c._savedCamPitch * 1000) / 1000]; })(),
    }),
    getClassKills: () => ({ ...match.classKills }),
    getRiverCrossings: () => ({
      // [botIndex][riverIndex] crossing counts; river 0 = south (~z=-170), 1 = north (~z=+170)
      perBot: riverCrossings.map((r) => [r[0], r[1]]),
      bots: bots.map((b, i) => ({
        id: b.id,
        team: b.team,
        cls: b.stats.vehicleClass,
        south: riverCrossings[i]?.[0] ?? 0,
        north: riverCrossings[i]?.[1] ?? 0,
      })),
      totals: [
        riverCrossings.reduce((s, r) => s + r[0], 0),
        riverCrossings.reduce((s, r) => s + r[1], 0),
      ],
    }),
    getMatchState: () => ({
      score: { blue: match.score.blue, red: match.score.red },
      classKills: { ...match.classKills },
      drones: {
        active: droneManager.drones.filter((d) => d.alive).length,
        launched: droneManager.stats.launched,
        hits: droneManager.stats.hits,
        shotDown: droneManager.stats.shotDown,
        lost: droneManager.stats.lost,
      },
      friendlyFireEvents,
      kills,
      deaths,
      turretLock: controller.turretLockTarget
        ? {
            targetId: controller.turretLockTarget.id,
            label: controller.turretLockTarget.stats.displayName,
            leadX: Math.round(controller.turretLockLeadWorld.x * 10) / 10,
            leadY: Math.round(controller.turretLockLeadWorld.y * 10) / 10,
            leadZ: Math.round(controller.turretLockLeadWorld.z * 10) / 10,
          }
        : null,
      tanks: allTanks.map((t) => ({
        id: t.id,
        team: t.team,
        cls: t.stats.vehicleClass,
        alive: t.alive,
        crewAlive: t.crewAlive,
        crewTotal: t.crewTotal,
        killReason: t.alive ? null : t.lastKillReason,
        modules: Object.fromEntries(
          [...t.modules.entries()].map(([id, rt]) => [
            id,
            rt.integrity <= 0 ? 'destroyed' : rt.integrity <= 0.6 ? 'damaged' : 'ok',
          ])
        ),
        x: Math.round(t.position.x * 10) / 10,
        y: Math.round(t.position.y * 10) / 10,
        z: Math.round(t.position.z * 10) / 10,
        yaw: t.hullYaw,
        flight: t.stats.drive === 'air' ? {
          throttle: t.flightThrottle, pitch: t.hullTilt.x, roll: t.hullTilt.z, climb: t.velocity.y,
          mgHeat: t.mgHeat,
        } : undefined,
        seeker: t.seekerLock
          ? {
              target: t.seekerLock.target?.id ?? null,
              progress: Math.round(t.seekerLock.progress * 100) / 100,
              locked: t.seekerLock.locked,
            }
          : undefined,
      })),
    }),
    /** Sets up the guidedTest scene WITHOUT running it: player rocket at
     *  (0,-350), a red tank circling at 12 m/s around (0,-50) ~300 m ahead,
     *  all other tanks parked at the map rim. Real seeker/HUD path then runs. */
    guidedScene: () => {
      swapPlayerClassFn?.('rocket');
      const human = match.human;
      const target =
        bots.find((b) => b.team === 'red' && b.stats.vehicleClass !== 'rocket') ??
        bots.find((b) => b.team === 'red') ??
        null;
      if (!target) return { error: 'no red bot available' };
      setupGuidedScene(target);
      return { ok: true, targetId: target.id };
    },
    /** Fires one player cannon trigger through the normal intent path. */
    firePlayerCannonForTest: () => {
      qaFireCannonOnce = true;
      return true;
    },
    stageDuelShotForTest: () => {
      if (!duelBattle || !room?.host) throw new Error('Requires a hosted duel in progress');
      const target = match.tanks[1];
      const p = target.position;
      target.getCenterMassWorld(_qaAimPoint);
      const origin = _qaAimOrigin.copy(_qaAimPoint).addScaled(Vec3.FORWARD, 7);
      const dir = netDir.sub2(_qaAimPoint, origin).normalize();
      const spec = TANK_STATS.heavy.shells[1];
      for (let i = 0; i < 6; i++) {
        origin.y = p.y + 0.65 + i * 0.17;
        ballistics.fireCannon(match.human, origin, dir, spec);
      }
    },
    /** Guided-munition QA: a red tank drives a 40 m circle at 12 m/s, 300 m
     *  from the player's rocket launcher. Runs guided (locked), unguided
     *  (no lock) and decoy (burning wreck in front of target, 3 salvos)
     *  scenarios; reports hits, min miss distance and decoy count. */
    /** F4a: per-class module-based self-test (destroyed-module immunity, crew KO,
     *  80-degree ricochet, 7.62 vs MBT). Runs on live match tanks, restores state. */
    damageSelfTest: () => {
      const victim =
        allTanks.find((t) => t.stats.vehicleClass === 'normal' && !t.isHuman) ?? allTanks[1];
      const od = victim.onDestroyed;
      const ok = victim.onKillEvent;
      victim.onDestroyed = null;
      victim.onKillEvent = null;
      const home = victim.position.clone();
      const homeYaw = victim.hullYaw;
      const checks: Record<string, unknown> = {};
      const spot = new Vec3(0, world.getHeightAt(0, 0), 0);
      const M = new Vec3();
      const A = new Vec3();
      const D = new Vec3();
      const fresh = () => {
        victim.respawnAt(spot, 0);
        (victim as unknown as { spawnProtect: number }).spawnProtect = 0;
      };
      try {
        // 1. Destroyed modules ignore further damage
        fresh();
        victim.debugDamageModule('engine', 999);
        const e1 = victim.modules.get('engine')!.integrity;
        victim.debugDamageModule('engine', 50);
        const e2 = victim.modules.get('engine')!.integrity;
        checks.destroyedModuleIgnoresDamage = e1 <= 0 && e2 === e1;

        // 2. Crew knockout: < 2 living crew = out (non-catastrophic)
        fresh();
        victim.debugDamageModule('driver', 999);
        victim.debugDamageModule('gunner', 999);
        victim.debugDamageModule('commander', 999);
        checks.crewKnockout = !victim.alive && victim.lastKillReason === 'CREW KNOCKED OUT';
        fresh();
        victim.debugDamageModule('driver', 999);
        victim.debugDamageModule('gunner', 999);
        victim.debugDamageModule('loader', 999);
        checks.crewKOSecondTry = !victim.alive;

        // 3. Ricochet at ~80 deg off the front face: no penetration, no internal damage
        fresh();
        const apfsds = TANK_STATS.normal.shells[0];
        // Solve the intercept against the real hull AABB: dir ~ (-0.985,0,-0.173) is
        // 80 deg off the +Z face normal; entry picked left-of-centre so the grazing
        // ray crosses the front plane before any side plane.
        victim.root.getWorldTransform();
        const hb = worldBounds(victim.rig.hullTiltGroup);
        const ex = hb.min.x + (hb.max.x - hb.min.x) * 0.12;
        const ey = hb.min.y + (hb.max.y - hb.min.y) * 0.55;
        const ez = hb.max.z - 0.15;
        D.set(-0.985, 0, -0.173).normalize();
        const L = 60;
        M.set(ex - D.x * L, ey - D.y * L, ez - D.z * L);
        A.copy(M).addScaled(D, L - 1);
        victim.takeDamage(apfsds.directDamage, A, M, D, 'cannon', apfsds, { attacker: null });
        const rr = victim.lastXRayReport;
        checks.ricochet80 = !!rr && rr.ricochet === true && rr.penetrated === false;
        checks._ricochetDebug = rr
          ? { zone: rr.armorZone, pen: rr.penetrated, ric: rr.ricochet, hits: rr.hitModules.length, entry: rr.entryLocal.map((v) => Math.round(v * 100) / 100), dir: rr.dirLocal.map((v) => Math.round(v * 100) / 100) }
          : null;

        // 4. 7.62 coax vs MBT front: never penetrates, never destroys a module
        fresh();
        let allOk = true;
        let anyPen = false;
        for (let i = 0; i < 15; i++) {
          const ox = (i - 7) * 0.35;
          M.set(spot.x + ox, spot.y + 1.4, spot.z + 60);
          A.set(spot.x + ox * 0.5, spot.y + 1.4 + (i % 3) * 0.3, spot.z + 2.2);
          D.sub2(A, M).normalize();
          const killed = victim.takeDamage(2.8, A, M, D, 'mg', undefined, { attacker: null });
          void killed;
          const rep = victim.lastXRayReport;
          if (rep?.penetrated) anyPen = true;
          for (const rt of victim.modules.values()) {
            if (rt.integrity <= 0) allOk = false;
          }
        }
        checks.coaxNeverPensMBT = !anyPen && allOk;

        // 5. Fresh tanks of every class: all modules 'ok', crew full —
        //    integrityScale is an incoming-damage multiplier, not a spawn
        //    handicap, so mobility/dispersion penalties must not apply.
        const spawnOK: Record<string, boolean> = {};
        const seenCls = new Set<string>();
        match.forEachTankEver((t2) => {
          const cls = t2.stats.vehicleClass;
          if (seenCls.has(cls)) return;
          seenCls.add(cls);
          const od2 = t2.onDestroyed;
          const ok2 = t2.onKillEvent;
          t2.onDestroyed = null;
          t2.onKillEvent = null;
          const home2 = t2.position.clone();
          const yaw2 = t2.hullYaw;
          const wasEnabled = t2.root.enabled;
          t2.respawnAt(spot, 0);
          (t2 as unknown as { spawnProtect: number }).spawnProtect = 0;
          let modulesOk = true;
          for (const rt of t2.modules.values()) {
            if (rt.integrity <= 0.6) { modulesOk = false; break; }
          }
          // mobility-affecting modules must all be ok -> no speed penalty;
          // crew must be full -> no wounded-seat penalty either
          spawnOK[cls] = modulesOk && t2.crewAlive === t2.crewTotal;
          t2.onDestroyed = od2;
          t2.onKillEvent = ok2;
          t2.respawnAt(home2, yaw2);
          (t2 as unknown as { spawnProtect: number }).spawnProtect = 0;
          setVisible(t2.root, wasEnabled);
        });
        checks.freshTanksAllOk = seenCls.size === Object.keys(TANK_STATS).length && Object.values(spawnOK).every(Boolean);
        checks._spawnOK = spawnOK;
      } finally {
        victim.onDestroyed = od;
        victim.onKillEvent = ok;
        victim.respawnAt(home, homeYaw);
        (victim as unknown as { spawnProtect: number }).spawnProtect = 0;
      }
      const pass = Object.values(checks).every(Boolean);
      return { pass, checks };
    },

    /** F4a balance matrix: attacker shell x victim class x aspect, 40 trials of
     *  up-to-40 shots through the real takeDamage path. Returns pen% and
     *  median shots-to-KO ('inf' when <50% of trials kill). */
    damageMatrix: () => {
      const TRIALS = 40;
      const MAX_SHOTS = 40;
      interface DMRow { attacker: string; victim: VehicleClass; aspect: string; penPct: number; medianKO: number | 'inf'; kos: number }
      const shellList: { name: string; spec: ShellSpec | undefined; dmg: number; weapon: 'cannon' | 'mg' }[] = [
        { name: 'APFSDS', spec: TANK_STATS.normal.shells[0], dmg: TANK_STATS.normal.shells[0].directDamage, weapon: 'cannon' },
        { name: 'MBT-HE', spec: TANK_STATS.normal.shells[1], dmg: TANK_STATS.normal.shells[1].directDamage, weapon: 'cannon' },
        { name: 'APCBC', spec: TANK_STATS.heavy.shells[0], dmg: TANK_STATS.heavy.shells[0].directDamage, weapon: 'cannon' },
        { name: 'Hvy-HE', spec: TANK_STATS.heavy.shells[1], dmg: TANK_STATS.heavy.shells[1].directDamage, weapon: 'cannon' },
        { name: 'APDS-T', spec: TANK_STATS.ifv.shells[0], dmg: TANK_STATS.ifv.shells[0].directDamage, weapon: 'mg' },
        { name: 'IFV-HEI', spec: TANK_STATS.ifv.shells[1], dmg: TANK_STATS.ifv.shells[1].directDamage, weapon: 'mg' },
        { name: 'M2-.50', spec: TANK_STATS.humvee.shells[0], dmg: TANK_STATS.humvee.shells[0].directDamage, weapon: 'mg' },
        { name: '7.62', spec: undefined, dmg: 9, weapon: 'mg' },
        { name: 'Rkt-HE', spec: TANK_STATS.rocket.shells[0], dmg: TANK_STATS.rocket.shells[0].directDamage, weapon: 'cannon' },
        { name: 'Rkt-AT', spec: TANK_STATS.rocket.shells[1], dmg: TANK_STATS.rocket.shells[1].directDamage, weapon: 'cannon' },
        { name: 'Drone MG', spec: DRONE_BELT, dmg: DRONE_BELT.directDamage, weapon: 'mg' },
      ];
      const victimClasses: VehicleClass[] = ['normal', 'heavy', 'ifv', 'humvee', 'rocket', 'support'];
      const aspects = ['front', 'side', 'rear', 'top'] as const;
      const victimOf = new Map<VehicleClass, Tank>();
      for (const t of allTanks) {
        if (!t.isHuman && !victimOf.has(t.stats.vehicleClass)) victimOf.set(t.stats.vehicleClass, t);
      }
      // Suppress wreck spawning + scoring while the matrix runs.
      const saved = new Map<Tank, { od: Tank['onDestroyed']; ok: Tank['onKillEvent'] }>();
      for (const v of victimOf.values()) {
        saved.set(v, { od: v.onDestroyed, ok: v.onKillEvent });
        v.onDestroyed = null;
        v.onKillEvent = null;
      }
      const rows: DMRow[] = [];
      const P = new Vec3();
      const M = new Vec3();
      const A = new Vec3();
      const D = new Vec3();
      const C = new Vec3();
      const _dmLP = new Vec3();
      try {
        for (const sh of shellList) {
          for (const vc of victimClasses) {
            const victim = victimOf.get(vc);
            if (!victim) continue;
            const home = victim.position.clone();
            const homeYaw = victim.hullYaw;
            for (const aspect of aspects) {
              const koShots: number[] = [];
              let pens = 0;
              for (let trial = 0; trial < TRIALS; trial++) {
                P.set(0, world.getHeightAt(0, 0), 0);
                victim.respawnAt(P, 0);
                (victim as unknown as { spawnProtect: number }).spawnProtect = 0;
                C.set(P.x, P.y + 1.4, P.z);
                const reach = victim.stats.collisionRadius * 0.8;
                // 'side' alternates flanks per trial so both crew sides are engaged
                const sideSign = trial % 2 === 0 ? 1 : -1;
                for (let shot = 1; shot <= MAX_SHOTS; shot++) {
                  // Sample a uniformly random point on the entered face rectangle
                  // (part-local bounds -> world via the part's matrix), muzzle 150 m out.
                  {
                    const db = victim.getDamageBounds();
                    const useTurret = false; // face shots always enter the hull box first
                    const mn = useTurret ? db.turretMin : db.hullMin;
                    const sz = useTurret ? db.turretSize : db.hullSize;
                    const part = useTurret ? (victim.rig.turretPivot as Entity) : victim.rig.hullTiltGroup;
                    part.getWorldTransform();
                    const rx = Math.random(), ry = Math.random();
                    // local face point: front=+Z max, rear=-Z min, side=+/-X, top=+Y max
                    if (aspect === 'front') _dmLP.set(mn.x + sz.x * rx, mn.y + sz.y * ry, mn.z + sz.z);
                    else if (aspect === 'rear') _dmLP.set(mn.x + sz.x * rx, mn.y + sz.y * ry, mn.z);
                    else if (aspect === 'side') _dmLP.set(sideSign > 0 ? mn.x + sz.x : mn.x, mn.y + sz.y * ry, mn.z + sz.z * rx);
                    else _dmLP.set(mn.x + sz.x * rx, mn.y + sz.y, mn.z + sz.z * ry); // top
                    applyMat4(_dmLP, part.getWorldTransform(), A);
                    // 150 m standoff along the aspect direction + small lateral jitter
                    if (aspect === 'front') M.set(A.x + (Math.random() - 0.5) * 2, A.y + (Math.random() - 0.5) * 1.5, A.z + 150);
                    else if (aspect === 'rear') M.set(A.x + (Math.random() - 0.5) * 2, A.y + (Math.random() - 0.5) * 1.5, A.z - 150);
                    else if (aspect === 'side') M.set(A.x + sideSign * 150, A.y + (Math.random() - 0.5) * 1.5, A.z + (Math.random() - 0.5) * 3);
                    else M.set(A.x + (Math.random() - 0.5) * 2, A.y + 150, A.z + (Math.random() - 0.5) * 2);
                  }
                  D.sub2(A, M).normalize();
                  victim.takeDamage(sh.dmg, A, M, D, sh.weapon, sh.spec, { attacker: null });
                  if (shot === 1 && victim.lastXRayReport?.penetrated) pens++;
                  if (!victim.alive) { koShots.push(shot); break; }
                }
              }
              koShots.sort((a, b) => a - b);
              const koCount = koShots.length;
              const medianKO =
                koCount < Math.ceil(TRIALS * 0.5)
                  ? ('inf' as const)
                  : koCount % 2 === 1
                    ? koShots[(koCount - 1) / 2]
                    : Math.round((koShots[koCount / 2 - 1] + koShots[koCount / 2]) / 2);
              rows.push({
                attacker: sh.name,
                victim: vc,
                aspect,
                penPct: Math.round((pens / TRIALS) * 1000) / 10,
                medianKO,
                kos: koCount,
              });
            }
            victim.respawnAt(home, homeYaw);
            (victim as unknown as { spawnProtect: number }).spawnProtect = 0;
          }
        }
      } finally {
        for (const [v, cb] of saved) {
          v.onDestroyed = cb.od;
          v.onKillEvent = cb.ok;
        }
      }
      return { trials: TRIALS, maxShots: MAX_SHOTS, rows };
    },

    /** F5b: 10 autopilot top-attack runs vs a stationary red MBT at 250 m,
     *  then 10 vs a moving humvee. Reports hit rate / face / pen / KO. */
    droneTest: () => {
      const savedBotLaunches = droneManager.botLaunchesEnabled;
      droneManager.botLaunchesEnabled = false;
      const human = match.human;
      const run = (victim: Tank, moving: boolean, worst: Map<string, number>) => {
        const results: { hit: boolean; face: string; pen: boolean; ko: boolean; endPhase?: string; endDist?: number; minDist?: number; endY?: number; terrY?: number; hitCounter?: number; dbg?: unknown }[] = [];
        for (let i = 0; i < 10; i++) {
          // reset victim
          victim.respawnAt(_markerWorldPos.set(0, world.getHeightAt(0, -250), -250), 0);
          (victim as unknown as { spawnProtect: number }).spawnProtect = 0;
          if (moving) victim.qaDriveCircle = { cx: 0, cz: -250, radius: 30, speed: 10, phase: i };
          else victim.qaDriveCircle = null;
          // park everyone else far away
          let pi = 0;
          for (const b of allTanks) {
            if (b === human || b === victim) continue;
            const a = pi * 2.399 + i;
            const x = Math.cos(a) * 460, z = Math.sin(a) * 460;
            b.respawnAt(_markerWorldPos.set(x, world.getHeightAt(x, z), z), a);
            (b as unknown as { spawnProtect: number }).spawnProtect = 0;
            pi++;
          }
          human.respawnAt(_markerWorldPos.set(0, world.getHeightAt(0, -500), -500), 0);
          (human as unknown as { spawnProtect: number }).spawnProtect = 0;
          // force cooldown clear + launch autopilot drone at victim
          (droneManager as unknown as { cooldowns: Map<TankEntity, number> }).cooldowns.clear();
          for (let k = droneManager.drones.length - 1; k >= 0; k--) {
            const dd = droneManager.drones[k];
            dd.phase = 'dead';
            dd.dispose();
            droneManager.drones.splice(k, 1);
          }
          const d = droneManager.launch(human, { autopilot: true, target: victim });
          if (!d) { results.push({ hit: false, face: 'nolaunch', pen: false, ko: false }); continue; }
          d.launchT = 0.95; // skip rise
          d.phase = 'fly';
          d.pos.set(human.position.x, human.position.y + 30, human.position.z - 10);
          let steps = 0;
          let minDist = Infinity;
          while (d.alive && steps < 60 * 20) {
            stepSimulation(1 / 30);
            steps++;
            const dd = d.pos.distance(victim.position);
            if (dd < minDist) minDist = dd;
          }
          const ko = !victim.alive || victim.crewAlive < 2;
          results.push({
            hitCounter: (victim as unknown as { hitCounter: number }).hitCounter,
            dbg: (victim as unknown as { dbgTakeDamage: unknown }).dbgTakeDamage,
            hit: droneManager.stats.hits > 0,
            face: 'top/dive',
            pen: true,
            ko,
            endPhase: d.phase,
            endDist: Math.round(d.pos.distance(victim.position) * 10) / 10,
            minDist: Math.round(minDist * 10) / 10,
            endY: Math.round(d.pos.y * 10) / 10,
            terrY: Math.round(world.getHeightAt(d.pos.x, d.pos.z) * 10) / 10,
          });
          droneManager.stats.hits = 0;
          // accumulate worst module state seen this run for the histogram
          for (const [, m] of victim.modules) {
            const st = m.integrity <= 0 ? 2 : m.integrity <= 0.6 ? 1 : 0;
            if ((worst.get(m.id) ?? 0) < st) worst.set(m.id, st);
          }
        }
        return results;
      };
      const mbt = bots.find((b) => b.team === 'red' && b.stats.vehicleClass === 'normal') ?? bots.find((b) => b.team === 'red')!;
      const humvee = bots.find((b) => b.team === 'red' && b.stats.vehicleClass === 'humvee') ?? mbt;
      const worstMBT = new Map<string, number>();
      const vsMBT = run(mbt, false, worstMBT);
      const worstHum = new Map<string, number>();
      const vsHumvee = run(humvee, true, worstHum);
      const histWorst = (worst: Map<string, number>) => {
        const h: Record<string, number> = { ok: 0, damaged: 0, destroyed: 0 };
        const names = ['ok', 'damaged', 'destroyed'];
        for (const [, st] of worst) h[names[st]]++;
        return h;
      };
      const summarize = (rs: typeof vsMBT, worst: Map<string, number>) => ({
        runs: rs.length,
        hits: rs.filter((r) => r.hit).length,
        kos: rs.filter((r) => r.ko).length,
        modules: histWorst(worst),
        detail: rs,
      });
      droneManager.botLaunchesEnabled = savedBotLaunches;
      return { vsMBT: summarize(vsMBT, worstMBT), vsHumvee: summarize(vsHumvee, worstHum) };
    },
    guidedTest: () => {
      swapPlayerClassFn?.('rocket');
      const human = match.human;
      const target =
        bots.find((b) => b.team === 'red' && b.stats.vehicleClass !== 'rocket') ??
        bots.find((b) => b.team === 'red') ??
        null;
      if (!target) return { error: 'no red bot available' };

      const runScenario = (mode: 'guided' | 'unguided' | 'decoy') => {
        ballistics.resetGuidedStats();
        ballistics.missProbeTarget = target;
        ballistics.missProbeMin = Infinity;
        setupGuidedScene(target);

        // Decoy mode: kill spare bots at the near-side point before each salvo
        const decoySpare = allTanks.filter((t) => t !== human && t !== target);
        let decoyArmed = 0;

        qaIntentOverride = _qaIntent;
        let steps = 0;
        const maxSteps = mode === 'decoy' ? 1600 : 800;
        const wantSalvos = mode === 'decoy' ? 3 : 1;
        let salvosStarted = 0;
        let lastSalvoStep = -1;
        let wasSalvo = false;
        let unguidedFired = false;

        while (steps < maxSteps) {
          steps++;
          target.getCenterMassWorld(_qaAimPoint);
          _qaAimOrigin.set(human.position.x, human.position.y + 2.2, human.position.z);
          _qaIntent.throttle = 0;
          _qaIntent.steer = 0;
          _qaIntent.brake = false;
          _qaIntent.fireMG = false;
          _qaIntent.selectShell = null;

          const canTrigger =
            human.cannonCooldown <= 0 && human.rocketsLeft > 0 && !human.salvoInProgress;

          if (mode === 'unguided') {
            // Fire the first available salvo with no lock wait
            _qaIntent.fireCannon = !unguidedFired && canTrigger;
            if (human.salvoInProgress) unguidedFired = true;
          } else {
            const locked = Boolean(human.seekerLock?.locked);
            _qaIntent.fireCannon = locked && canTrigger && salvosStarted < wantSalvos;
          }

          if (mode === 'decoy' && salvosStarted < wantSalvos) {
            // Arm a fresh burning wreck ~30 m in front of the target line
            const need = salvosStarted; // one per upcoming salvo
            if (decoyArmed <= need && decoySpare.length > 0) {
              const spare = decoySpare[decoyArmed % decoySpare.length];
              const bx = 0;
              const bz = -110 - decoyArmed * 6;
              spare.respawnAt(_markerWorldPos.set(bx, world.getHeightAt(bx, bz), bz), 0);
              (spare as unknown as { spawnProtect: number }).spawnProtect = 0;
              killTankNow(spare, true);
              decoyArmed++;
            }
          }

          stepSimulation(1 / 30);

          const isSalvo = human.salvoInProgress;
          if (isSalvo && !wasSalvo) {
            salvosStarted++;
            lastSalvoStep = steps;
          }
          wasSalvo = isSalvo;

          if (salvosStarted >= wantSalvos && steps > lastSalvoStep + 260) break;
        }

        qaIntentOverride = null;
        target.qaDriveCircle = null;
        ballistics.missProbeTarget = null;

        const minMiss = ballistics.missProbeMin;
        return {
          mode,
          steps,
          salvos: salvosStarted,
          hits: ballistics.guidedHits,
          decoys: ballistics.guidedDecoys,
          minMiss: minMiss === Infinity ? null : Math.round(minMiss * 10) / 10,
          guidedMinMiss:
            ballistics.guidedMinMiss === Infinity ? null : Math.round(ballistics.guidedMinMiss * 10) / 10,
          targetAlive: target.alive,
          targetCrew: `${target.crewAlive}/${target.crewTotal}`,
        };
      };

      const guided = runScenario('guided');
      const unguided = runScenario('unguided');
      const decoy = runScenario('decoy');
      return { guided, unguided, decoy };
    },
    runThreeAudit: () => {
      const results: Record<string, AuditIssue[]> = {};
      const testClasses: VehicleClass[] = ['normal', 'heavy', 'ifv', 'humvee', 'rocket', 'support', 'aa', 'littlebird', 'apache', 'f22'];
      const auditRoot = group('scene_audit_root', scene);
      try {
        for (const cls of testClasses) {
          const tempTank = new Tank(`audit_${cls}`, 'blue', cls, assets, new Vec3(0, 0, 0), 0, false, 'Audit');
          auditRoot.addChild(tempTank.root);
          results[cls] = auditThreeObject(tempTank.root, {
            groundY: 0,
            maxGap: 0.02,
            camera,
            checkConnectivity: true,
            checkInterpenetration: false,
          });
          auditRoot.removeChild(tempTank.root);
          tempTank.dispose();
        }
      } finally {
        auditRoot.destroy();
      }
      return results;
    },
  };

  requestAnimationFrame(tick);
}

bootstrap().catch((err) => {
  console.error('Fatal bootstrap error:', err);
});
