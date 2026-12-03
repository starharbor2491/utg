import { Entity, FOG_EXP2, StandardMaterial } from 'playcanvas';
import type { LoadedGameAssets } from './AssetLoader';
import { getApp } from './engine/app';
import { circle, dodecahedron, Geo, plane } from './engine/geometry';
import { enableInstanceColor, InstancedMesh } from './engine/instancing';
import { addShaderHooks, cloneStandardMaterial, standard } from './engine/materials';
import { clamp, composeMat, decomposeMat, lerp, linearColor, Mat4, negate, Quat, quatFromAxisAngle, quatFromEuler, quatFromUnitVectors, setLocalEulerRad, srgb, Vec3 } from './engine/math';
import { findByName, group, meshNode } from './engine/scene';
import { BASE_DOME_RADIUS, BASE_SPAWN_SLOTS_LOCAL, baseRoleForClass, buildBaseComplex } from './models/BaseComplex';
import { GeoBucket } from './models/GeoBucket';
import type { BaseDomeInfo, ObstacleCollider, ObstacleKind, Team, TerrainQuery, VehicleClass, WorldRayHit } from './types';

interface LandmarkPad {
  x: number;
  z: number;
  innerRadius: number;
  outerRadius: number;
  elevation: number;
}

interface FallingPropAnim {
  mesh: Entity;
  axis: Vec3;
  angle: number;
  angVel: number;
  maxAngle: number;
  sinkY: number;
  startScaleY: number;
  collapse: boolean;
  obstacle: ObstacleCollider;
  batch?: PropBatchSlot;
}

interface PropBatchSlot {
  index: number;
  world: Mat4;
  parts: readonly { mesh: InstancedMesh; local: Mat4 }[];
}

interface IndexedObstacle extends ObstacleCollider {
  _gridStamp?: number;
}

interface MassifDef {
  x: number;
  z: number;
  rx: number;
  rz: number;
  peak: number;
  seedX: number;
  seedZ: number;
  /** Flat-top tactical mesa with a graded NE drive-up ramp. */
  mesa?: boolean;
}

const PROP_DURABILITY: Record<ObstacleKind, number> = {
  building: 340, station: 260, tower: 210, rock: 95, barrier: 75, tree: 28, crates: 16,
};

const TERRAIN_SIZE = 4000;
const TERRAIN_SEGMENTS = 512;
const TERRAIN_STRIDE = TERRAIN_SEGMENTS + 1;
const TERRAIN_HALF = TERRAIN_SIZE * 0.5;
const TERRAIN_INV_CELL = TERRAIN_SEGMENTS / TERRAIN_SIZE;

const OBS_CELL_SIZE = 64;
const OBS_GRID_MIN = -2048;
const OBS_GRID_DIM = 64;
const OBS_GRID_MAX = OBS_GRID_MIN + OBS_GRID_DIM * OBS_CELL_SIZE;

export const BASE_BLUE_Z = -1420;
export const BASE_RED_Z = 1420;

const HIGHLAND_LAKE = { x: 265, z: -78, radius: 52 };

const INTERIOR_MASSIFS: readonly MassifDef[] = [
  // 1. Western Alpine Massif (~118m peak)
  { x: -1040, z: -210, rx: 350, rz: 330, peak: 118, seedX: 3.7, seedZ: -2.1 },
  // 2. Eastern Crag Range (~128m peak)
  { x: 1050, z: 230, rx: 360, rz: 340, peak: 128, seedX: -5.2, seedZ: 4.3 },
  // 3. Northwest Overwatch Peak (~102m peak)
  { x: -960, z: 1020, rx: 315, rz: 300, peak: 102, seedX: 8.1, seedZ: 1.9 },
  // 4. Southeast Highland Peak (~98m peak)
  { x: 960, z: -1020, rx: 315, rz: 300, peak: 98, seedX: -2.9, seedZ: -7.4 },
  // 5. Southwest Flat-Top Tactical Mesa (~38m plateau with graded NE ramp)
  { x: -940, z: -980, rx: 280, rz: 270, peak: 38, seedX: 1.4, seedZ: 6.2, mesa: true },
  // 6. Northeast Fortress Ridge (~94m peak)
  { x: 950, z: 1000, rx: 310, rz: 295, peak: 94, seedX: -6.4, seedZ: 2.8 },
];

interface MoundDef {
  x: number;
  z: number;
  radius: number;
  height: number;
}

interface RiverDef {
  /** Mean centreline z (metres). */
  z0: number;
  ampA: number;
  kA: number;
  phaseA: number;
  ampB: number;
  kB: number;
  phaseB: number;
  halfWBase: number;
  halfWAmp: number;
  halfWK: number;
  halfWPhase: number;
  /** Precomputed smoothed water levels, one per RIVER_SAMPLE_STEP along x. */
  levels: Float32Array;
}

/** Deterministic PRNG for mound/prop placement (never Math.random). */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hash2(x: number, z: number): number {
  const s = Math.sin(x * 127.1 + z * 311.7) * 43758.5453123;
  return s - Math.floor(s);
}

function valueNoise(x: number, z: number): number {
  const ix = Math.floor(x);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fz = z - iz;
  const ux = fx * fx * (3 - 2 * fx);
  const uz = fz * fz * (3 - 2 * fz);

  const a = hash2(ix, iz);
  const b = hash2(ix + 1, iz);
  const c = hash2(ix, iz + 1);
  const d = hash2(ix + 1, iz + 1);

  return a + (b - a) * ux + (c - a) * uz + (a - b - c + d) * ux * uz;
}

function fbm(x: number, z: number): number {
  let v = 0;
  let amp = 0.5;
  let freq = 1;
  for (let i = 0; i < 4; i++) {
    v += amp * (valueNoise(x * freq, z * freq) * 2 - 1);
    freq *= 2.03;
    amp *= 0.5;
  }
  return v;
}

/** Jagged ridged multifractal noise (1 - |noise|) for alpine peaks and crags. */
function ridgedFbm(x: number, z: number): number {
  let v = 0;
  let amp = 0.54;
  let freq = 1;
  let weight = 1;
  for (let i = 0; i < 4; i++) {
    let n = 1 - Math.abs(valueNoise(x * freq, z * freq) * 2 - 1);
    n = n * n * weight;
    weight = clamp(n * 1.75, 0.25, 1.0);
    v += n * amp;
    freq *= 2.07;
    amp *= 0.48;
  }
  return v;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

export class World implements TerrainQuery {
  public readonly worldHalfSize = 1750;
  public readonly root = group('battlefield_world');
  public readonly sunLight: Entity;

  private readonly pads: LandmarkPad[] = [];
  private readonly obstacles: IndexedObstacle[] = [];
  private readonly obsGrid: IndexedObstacle[][] = Array.from({ length: OBS_GRID_DIM * OBS_GRID_DIM }, () => []);
  private obsVisitStamp = 1;
  private readonly fallingProps: FallingPropAnim[] = [];
  private readonly propBatchSlots = new Map<ObstacleCollider, PropBatchSlot>();
  private readonly propInstanceMatrix = new Mat4();
  private rubble: InstancedMesh | null = null;
  private rubbleIndex = 0;
  public onObstacleDestroyed?: (obstacle: ObstacleCollider) => void;
  private grassMesh: InstancedMesh | null = null;
  private grassMat: StandardMaterial | null = null;
  private readonly playerPosUniform = new Float32Array(3);
  private readonly heightGrid = new Float32Array(TERRAIN_STRIDE * TERRAIN_STRIDE);
  private heightGridReady = false;
  private grassTimeUniform = { value: 0 };
  private readonly animatedMaterials: StandardMaterial[] = [];
  private readonly baseRadarDishes: Entity[] = [];
  private readonly baseDomes: Record<Team, BaseDomeInfo> = {
    blue: { team: 'blue', x: 0, y: 0, z: BASE_BLUE_Z, radius: BASE_DOME_RADIUS },
    red: { team: 'red', x: 0, y: 0, z: BASE_RED_Z, radius: BASE_DOME_RADIUS },
  };
  private elapsedTime = 0;
  private highlandLakeLevel = 0;

  private readonly mounds: MoundDef[] = [];
  private readonly rivers: RiverDef[] = [];

  // Grass chunk streaming: 40 m cells, lazily computed tuft caches; the
  // InstancedMesh is refilled from chunks within GRASS_VIEW of the camera.
  private static readonly GRASS_CHUNK = 40;
  private static readonly GRASS_VIEW = 155;
  private static readonly GRASS_CAPACITY = 6200;
  private static readonly GRASS_CACHE_MAX = 96;
  private grassDensity = 1;
  private grassDirty = true;
  private grassChunks = new Map<number, { mats: Float32Array; cols: Float32Array; count: number } | null>();
  private readonly dirtyPropBatches = new Set<InstancedMesh>();
  private readonly _fallQuat = new Quat();
  private grassNeeded = new Set<number>();
  private grassComputeQueue: number[] = [];
  private _grassCellKey = -1;

  private readonly _rayPt = new Vec3();
  private readonly _rayNorm = new Vec3();
  private readonly _rayHitResult: WorldRayHit = {
    point: new Vec3(),
    normal: new Vec3(0, 1, 0),
    distance: 0,
    hitKind: 'terrain',
  };
  private lastShadowSnapX = Infinity;
  private lastShadowSnapZ = Infinity;

  /** Four winding fordable rivers spanning the 3.5 km alpine valley. */
  private readonly riverProtos: Omit<RiverDef, 'levels'>[] = [
    // 1. Far-South River (~z = -760), meanders ±70 m, half-width 13.6..16.8 m
    {
      z0: -760,
      ampA: 48, kA: (Math.PI * 2) / 1450, phaseA: -2.15,
      ampB: 22, kB: (Math.PI * 2) / 620, phaseB: 1.4,
      halfWBase: 15.2, halfWAmp: 1.6, halfWK: (Math.PI * 2) / 740, halfWPhase: 0.9,
    },
    // 2. South-Central River (~z = -240), meanders ±76 m, half-width 14.2..17.6 m
    {
      z0: -240,
      ampA: 52, kA: (Math.PI * 2) / 1820, phaseA: 0.45,
      ampB: 24, kB: (Math.PI * 2) / 680, phaseB: 2.3,
      halfWBase: 15.9, halfWAmp: 1.7, halfWK: (Math.PI * 2) / 810, halfWPhase: 2.1,
    },
    // 3. North-Central River (~z = +260), dramatic S-curve meanders ±78 m, half-width 14.4..18.0 m
    {
      z0: 260,
      ampA: 54, kA: (Math.PI * 2) / 1960, phaseA: Math.PI - 0.35,
      ampB: 24, kB: (Math.PI * 2) / 700, phaseB: 0.65,
      halfWBase: 16.2, halfWAmp: 1.8, halfWK: (Math.PI * 2) / 860, halfWPhase: 3.2,
    },
    // 4. Far-North River (~z = +780), meanders ±68 m, half-width 13.6..16.8 m
    {
      z0: 780,
      ampA: 46, kA: (Math.PI * 2) / 1520, phaseA: 2.35,
      ampB: 22, kB: (Math.PI * 2) / 640, phaseB: -0.9,
      halfWBase: 15.2, halfWAmp: 1.6, halfWK: (Math.PI * 2) / 760, halfWPhase: 4.1,
    },
  ];

  constructor(
    private readonly scene: Entity,
    private readonly assets: LoadedGameAssets
  ) {
    this.scene.addChild(this.root);

    const appScene = getApp().scene;
    appScene.skybox = assets.skyBox;
    appScene.envAtlas = assets.skyEnvAtlas;
    appScene.skyboxIntensity = 0.94;
    appScene.ambientLight = srgb('#3f483b');
    appScene.fog.type = FOG_EXP2;
    appScene.fog.color = srgb('#9eb0ba');
    appScene.fog.density = 0.00024;

    this.sunLight = new Entity('afternoon_sun');
    this.sunLight.addComponent('light', {
      type: 'directional', color: srgb('#fff1d6'), intensity: 2.68 / Math.PI,
      castShadows: true, shadowResolution: 1536, shadowDistance: 360, numCascades: 2,
      shadowBias: -0.00045, normalOffsetBias: 0.025,
    });
    this.sunLight.setPosition(110, 145, -85);
    this.sunLight.setRotation(quatFromUnitVectors(new Quat(), Vec3.DOWN, new Vec3(-110, -145, 85).normalize()));
    this.root.addChild(this.sunLight);

    this.initLandmarkPads();
    this.initMounds();
    this.initRivers();
    this.buildTerrainMesh();
    this.populateBattlefieldProps();
    this.buildBaseComplexes();
    this.buildRiverCrossingCauseways();
    this.buildRiverWaterMeshes();
    this.buildInstancedSteppeGrass();
  }

  public getBaseDome(team: Team): BaseDomeInfo {
    return this.baseDomes[team];
  }

  public isInsideBaseDome(team: Team, pos: Vec3): boolean {
    const dome = this.baseDomes[team];
    const dx = pos.x - dome.x;
    const dy = Math.max(0, pos.y - dome.y);
    const dz = pos.z - dome.z;
    return dx * dx + dy * dy + dz * dz < dome.radius * dome.radius;
  }

  public getBaseSpawnPose(
    team: Team,
    vehicleClass: VehicleClass,
    avoidPoints: readonly Vec3[] = []
  ): { pos: Vec3; yaw: number } {
    const baseZ = team === 'blue' ? BASE_BLUE_Z : BASE_RED_Z;
    const yaw = team === 'blue' ? 0 : Math.PI;
    const cosY = Math.cos(yaw);
    const sinY = Math.sin(yaw);
    const slots = BASE_SPAWN_SLOTS_LOCAL[baseRoleForClass(vehicleClass)];

    let bestX = 0;
    let bestZ = baseZ;
    let bestMinD = -1;
    for (let i = 0; i < slots.length; i++) {
      const [lx, lz] = slots[i];
      const wx = lx * cosY + lz * sinY;
      const wz = baseZ - lx * sinY + lz * cosY;
      let minD = 9999;
      for (let j = 0; j < avoidPoints.length; j++) {
        const d = Math.hypot(wx - avoidPoints[j].x, wz - avoidPoints[j].z);
        if (d < minD) minD = d;
      }
      if (minD >= 11) {
        bestX = wx;
        bestZ = wz;
        break;
      }
      if (minD > bestMinD) {
        bestMinD = minD;
        bestX = wx;
        bestZ = wz;
      }
    }
    return { pos: new Vec3(bestX, this.getHeightAt(bestX, bestZ), bestZ), yaw };
  }

  /** Attenuator in [0, 1]: 0 inside river corridors, 1 well outside them. */
  private riverValleyMask(x: number, z: number, innerPad: number, outerPad: number): number {
    let mask = 1;
    for (let i = 0; i < this.riverProtos.length; i++) {
      const r = this.riverProtos[i];
      const lat = Math.abs(z - this.riverCentreZ(r, x));
      const hw = this.riverHalfWidth(r, x);
      const m = smoothstep(hw + innerPad, hw + outerPad, lat);
      if (m < mask) mask = m;
    }
    return mask;
  }

  /** 1 inside base plateaus (r <= 130m) or paved fighter runways, smoothly fading out. */
  private baseAndRunwayFlattenWeight(x: number, z: number): number {
    let w = 0;
    const dBlue = Math.hypot(x, z - BASE_BLUE_Z);
    if (dBlue < 176) {
      w = Math.max(w, 1 - smoothstep(130, 176, dBlue));
    }
    const dRed = Math.hypot(x, z - BASE_RED_Z);
    if (dRed < 176) {
      w = Math.max(w, 1 - smoothstep(130, 176, dRed));
    }
    // Paved fighter jet runway strips extending cleanly out of each base toward center:
    // Blue local lx=+68 -> world x=+68, z in [-1495..-1195]; Red rotated PI -> world x=-68, z in [+1195..+1495]
    const blueRunLat = Math.abs(x - 68);
    if (blueRunLat < 34 && z >= BASE_BLUE_Z - 105 && z <= BASE_BLUE_Z + 265) {
      const latW = 1 - smoothstep(18, 34, blueRunLat);
      const longW = smoothstep(BASE_BLUE_Z - 105, BASE_BLUE_Z - 72, z)
        * (1 - smoothstep(BASE_BLUE_Z + 225, BASE_BLUE_Z + 265, z));
      w = Math.max(w, latW * longW);
    }
    const redRunLat = Math.abs(x + 68);
    if (redRunLat < 34 && z <= BASE_RED_Z + 105 && z >= BASE_RED_Z - 265) {
      const latW = 1 - smoothstep(18, 34, redRunLat);
      const longW = (1 - smoothstep(BASE_RED_Z + 72, BASE_RED_Z + 105, z))
        * smoothstep(BASE_RED_Z - 265, BASE_RED_Z - 225, z);
      w = Math.max(w, latW * longW);
    }
    // Smooth central gate approaches extending out along NS highway
    const absX = Math.abs(x);
    if (absX < 34) {
      const latW = 1 - smoothstep(18, 34, absX);
      if (z >= BASE_BLUE_Z - 30 && z <= BASE_BLUE_Z + 210) {
        const blueGate = smoothstep(BASE_BLUE_Z - 30, BASE_BLUE_Z, z)
          * (1 - smoothstep(BASE_BLUE_Z + 160, BASE_BLUE_Z + 210, z));
        w = Math.max(w, latW * blueGate);
      }
      if (z <= BASE_RED_Z + 30 && z >= BASE_RED_Z - 210) {
        const redGate = (1 - smoothstep(BASE_RED_Z, BASE_RED_Z + 30, z))
          * smoothstep(BASE_RED_Z - 210, BASE_RED_Z - 160, z);
        w = Math.max(w, latW * redGate);
      }
    }
    return w;
  }

  private rawSteppeHeight(x: number, z: number): number {
    // Rolling valley floor & steppe swells (+/- 7.8m) with tactical defilade hollows
    const macro = fbm(x * 0.0028 + 3.1, z * 0.0028 - 1.7) * 7.6;
    const mid = fbm(x * 0.0105 - 5.4, z * 0.0105 + 2.8) * 1.95;
    let h = macro + mid;

    const road = this.getRoadFactorAt(x, z);
    // Smooth flat grading along all highways and ring roads
    h *= 1 - road * 0.52;

    // Explicitly carved, smoothly graded mountain passes & valley corridors so roads and rivers
    // NEVER hit vertical walls or terrain spikes (n.y >= 0.80 everywhere along corridors!)
    const riverPass = this.riverValleyMask(x, z, 24, 132);
    const nsCenter = this.nsHighwayCenterX(z);
    const ewCenter = this.ewHighwayCenterZ(x);
    const ang = Math.atan2(z, x);
    const dInner = Math.abs(Math.hypot(x * 0.97, z * 1.03) - 560 + 24 * Math.sin(ang * 3 + 0.5));
    const dOuter = Math.abs(Math.hypot(x * 1.02, z * 0.98) - 1120 + 34 * Math.sin(ang * 4 - 0.8));

    const roadPass = Math.min(
      smoothstep(38, 178, Math.abs(x - nsCenter)),
      smoothstep(38, 178, Math.abs(z - ewCenter)),
      smoothstep(26, 136, dInner),
      smoothstep(32, 160, dOuter)
    );
    const massifMask = riverPass * roadPass * (1 - road * 0.92);

    // 6 Interior Mountain Massifs & Elevated Tactical Mesas
    for (let i = 0; i < INTERIOR_MASSIFS.length; i++) {
      const m = INTERIOR_MASSIFS[i];
      const dx = x - m.x;
      const dz = z - m.z;
      const nx = dx / m.rx;
      const nz = dz / m.rz;
      const r2 = nx * nx + nz * nz;
      if (r2 >= 1) continue;
      const r = Math.sqrt(r2);

      if (m.mesa) {
        // SW Flat-Top Tactical Mesa with a wide, smoothly graded NE approach ramp
        const mesaTop = 1 - smoothstep(0.42, 0.94, r);
        const rimDetail = (valueNoise(x * 0.018 + m.seedX, z * 0.018 + m.seedZ) - 0.5) * 3.2 * (1 - smoothstep(0.32, 0.52, Math.abs(r - 0.68)));
        // Graded NE ramp corridor (angle around +PI/4 -> dir (0.707, 0.707))
        const alongRamp = (dx * 0.7071 + dz * 0.7071) / m.rx;
        const perpRamp = Math.abs(-dx * 0.7071 + dz * 0.7071);
        const rampMask = alongRamp > 0.12 ? (1 - smoothstep(26, 56, perpRamp)) * smoothstep(0.12, 0.34, alongRamp) : 0;
        const rampH = (1 - smoothstep(0.32, 1.0, r)) * m.peak;
        const mesaH = lerp(mesaTop * m.peak + rimDetail, rampH, rampMask);
        h += mesaH * massifMask;
        continue;
      }

      const peakShape = Math.pow(1 - r, 1.6) * (1 + 0.5 * r);
      const ridge = ridgedFbm(x * 0.0058 + m.seedX, z * 0.0058 + m.seedZ);
      const fineRidge = ridgedFbm(x * 0.014 - m.seedZ, z * 0.014 + m.seedX);
      const spur = 0.45 + 0.80 * ridge + 0.22 * fineRidge;
      const crag = (valueNoise(x * 0.024 - m.seedZ, z * 0.024 + m.seedX) - 0.35) * 6.0 * (1 - r);
      h += (peakShape * m.peak * spur + crag * peakShape) * massifMask;
    }

    // Towering 360° Alpine Perimeter Mountain Ring (boxDist > 1620 rising toward 2000m, peaks 140-230m)
    const boxDist = Math.max(Math.abs(x), Math.abs(z));
    if (boxDist > 1620) {
      const ringT = Math.pow(smoothstep(1620, 1985, boxDist), 1.15);
      const ridgeA = ridgedFbm(x * 0.0036 + 4.3, z * 0.0036 - 2.7);
      const ridgeB = ridgedFbm(x * 0.0088 - 6.1, z * 0.0088 + 3.4);
      const peakAmp = 140 + 92 * clamp(ridgeA * 0.78 + ridgeB * 0.44 - 0.08, 0, 1);
      // Sweeping glacial valley exits where the 4 rivers cross the East/West perimeter
      const exitNotch = this.riverValleyMask(x, z, 36, 225);
      h += ringT * peakAmp * (0.05 + 0.95 * exitNotch);
    }

    // Base plateaus (r=130m) + paved fighter runways: flat, dry, graded to y = 0
    const baseW = this.baseAndRunwayFlattenWeight(x, z);
    if (baseW > 0) {
      h = lerp(h, 0.0, baseW);
    }

    return h;
  }

  /** Cosine-falloff hull-down mounds (85 deterministic bumps across valleys & flanks). */
  private moundHeightAt(x: number, z: number): number {
    let h = 0;
    for (let i = 0; i < this.mounds.length; i++) {
      const m = this.mounds[i];
      const dx = x - m.x;
      const dz = z - m.z;
      const rr = m.radius * m.radius;
      const d2 = dx * dx + dz * dz;
      if (d2 >= rr) continue;
      const t = Math.sqrt(d2) / m.radius;
      h += m.height * 0.5 * (1 + Math.cos(Math.PI * t));
    }
    return h;
  }

  /** Terrain height before river carving (raw steppe + massifs + mounds + landmark pads). */
  private heightBeforeRivers(x: number, z: number): number {
    let h = this.rawSteppeHeight(x, z) + this.moundHeightAt(x, z);
    for (let i = 0; i < this.pads.length; i++) {
      const p = this.pads[i];
      const d = Math.hypot(x - p.x, z - p.z);
      if (d < p.outerRadius) {
        const w = 1 - smoothstep(p.innerRadius, p.outerRadius, d);
        h = lerp(h, p.elevation, w);
      }
    }
    return h;
  }

  private initLandmarkPads(): void {
    const padSpecs: Omit<LandmarkPad, 'elevation'>[] = [
      // 22 Ruined apartment compounds across the 3.5km valley
      { x: 52, z: 128, innerRadius: 15, outerRadius: 28 },
      { x: -58, z: -112, innerRadius: 15, outerRadius: 28 },
      { x: -340, z: -130, innerRadius: 15, outerRadius: 28 },
      { x: 355, z: 150, innerRadius: 15, outerRadius: 28 },
      { x: -320, z: 420, innerRadius: 15, outerRadius: 28 },
      { x: 330, z: -410, innerRadius: 15, outerRadius: 28 },
      { x: -580, z: 105, innerRadius: 15, outerRadius: 28 },
      { x: 605, z: -95, innerRadius: 15, outerRadius: 28 },
      { x: -460, z: -560, innerRadius: 15, outerRadius: 28 },
      { x: 455, z: -575, innerRadius: 15, outerRadius: 28 },
      { x: -450, z: 585, innerRadius: 15, outerRadius: 28 },
      { x: 465, z: 570, innerRadius: 15, outerRadius: 28 },
      { x: -1140, z: 460, innerRadius: 15, outerRadius: 28 },
      { x: 1150, z: -440, innerRadius: 15, outerRadius: 28 },
      { x: -1180, z: -560, innerRadius: 15, outerRadius: 28 },
      { x: 1190, z: 580, innerRadius: 15, outerRadius: 28 },
      { x: -340, z: -1040, innerRadius: 15, outerRadius: 28 },
      { x: 345, z: -1030, innerRadius: 15, outerRadius: 28 },
      { x: -345, z: 1050, innerRadius: 15, outerRadius: 28 },
      { x: 350, z: 1040, innerRadius: 15, outerRadius: 28 },
      { x: -1360, z: -105, innerRadius: 15, outerRadius: 28 },
      { x: 1370, z: 115, innerRadius: 15, outerRadius: 28 },
      // 6 Fuel station depots
      { x: 36, z: 460, innerRadius: 15, outerRadius: 28 },
      { x: -38, z: -450, innerRadius: 15, outerRadius: 28 },
      { x: -590, z: 440, innerRadius: 15, outerRadius: 28 },
      { x: 600, z: -430, innerRadius: 15, outerRadius: 28 },
      { x: -640, z: -980, innerRadius: 15, outerRadius: 28 },
      { x: 645, z: 990, innerRadius: 15, outerRadius: 28 },
      // 14 Guard tower & radar hill outposts
      { x: -125, z: 138, innerRadius: 10, outerRadius: 20 },
      { x: 128, z: -132, innerRadius: 10, outerRadius: 20 },
      { x: -46, z: -640, innerRadius: 10, outerRadius: 20 },
      { x: 48, z: 655, innerRadius: 10, outerRadius: 20 },
      { x: -46, z: -1020, innerRadius: 10, outerRadius: 20 },
      { x: 48, z: 1030, innerRadius: 10, outerRadius: 20 },
      { x: -560, z: -380, innerRadius: 10, outerRadius: 20 },
      { x: 570, z: 395, innerRadius: 10, outerRadius: 20 },
      { x: -1080, z: -520, innerRadius: 10, outerRadius: 20 },
      { x: 1090, z: 530, innerRadius: 10, outerRadius: 20 },
      { x: -1100, z: 620, innerRadius: 10, outerRadius: 20 },
      { x: 1110, z: -610, innerRadius: 10, outerRadius: 20 },
      { x: -940, z: -980, innerRadius: 12, outerRadius: 22 }, // SW Mesa radar outpost
      { x: -42, z: 10, innerRadius: 10, outerRadius: 20 },
      // Supply crate depot pads
      { x: -185, z: -155, innerRadius: 9, outerRadius: 17 },
      { x: 185, z: 165, innerRadius: 9, outerRadius: 17 },
      { x: -520, z: -620, innerRadius: 9, outerRadius: 17 },
      { x: 525, z: 620, innerRadius: 9, outerRadius: 17 },
      { x: -240, z: -980, innerRadius: 9, outerRadius: 17 },
      { x: 245, z: 985, innerRadius: 9, outerRadius: 17 },
    ];

    for (const p of padSpecs) {
      this.pads.push({
        ...p,
        elevation: this.rawSteppeHeight(p.x, p.z),
      });
    }
  }

  /** Analytical terrain height evaluated once per grid vertex during startup. */
  private computeHeightAt(x: number, z: number): number {
    let h = this.heightBeforeRivers(x, z);
    for (let i = 0; i < this.rivers.length; i++) {
      const r = this.rivers[i];
      const cz = this.riverCentreZ(r, x);
      const lat = Math.abs(z - cz);
      const hw = this.riverHalfWidth(r, x);
      // Bank blend zone ends ~7.5 m past the waterline; beyond it terrain is untouched
      if (lat >= hw + 7.5) continue;
      const level = this.riverLevelAt(r, x);
      const silt = valueNoise(x * 0.11 + 7.7, z * 0.11 - 3.1) - 0.5;
      // Wide flat fordable riverbed past 0.78*hw (> 11.5m > 7.8125m grid cell) so baked triangles match exact depth
      const shelf = smoothstep(hw * 0.78, hw + 1.85, lat + silt * 0.65);
      const bed = level + lerp(-1.0 + silt * 0.10, 0.58, shelf);
      h = lerp(bed, h, smoothstep(hw + 1.6, hw + 7.5, lat));
    }
    // Shallow fordable central highland basin lake
    const lDist = Math.hypot(x - HIGHLAND_LAKE.x, z - HIGHLAND_LAKE.z);
    if (lDist < HIGHLAND_LAKE.radius + 14) {
      const silt = valueNoise(x * 0.08 - 3.2, z * 0.08 + 5.1) - 0.5;
      const shelf = smoothstep(HIGHLAND_LAKE.radius * 0.72, HIGHLAND_LAKE.radius + 1.6, lDist + silt * 1.4);
      const bed = this.highlandLakeLevel + lerp(-0.92 + silt * 0.12, 0.55, shelf);
      h = lerp(bed, h, smoothstep(HIGHLAND_LAKE.radius + 1.6, HIGHLAND_LAKE.radius + 14, lDist));
    }
    return h;
  }

  /** O(1) triangle-exact barycentric height lookup matching the rendered terrain mesh. */
  public getHeightAt(x: number, z: number): number {
    if (!this.heightGridReady) return this.computeHeightAt(x, z);
    const gx = clamp((x + TERRAIN_HALF) * TERRAIN_INV_CELL, 0, TERRAIN_SEGMENTS);
    const gz = clamp((z + TERRAIN_HALF) * TERRAIN_INV_CELL, 0, TERRAIN_SEGMENTS);
    const ix = gx < TERRAIN_SEGMENTS ? gx | 0 : TERRAIN_SEGMENTS - 1;
    const iz = gz < TERRAIN_SEGMENTS ? gz | 0 : TERRAIN_SEGMENTS - 1;
    const fx = gx - ix;
    const fz = gz - iz;
    const i = iz * TERRAIN_STRIDE + ix;
    const g = this.heightGrid;
    const east = g[i + 1];
    const south = g[i + TERRAIN_STRIDE];
    if (fx + fz <= 1) {
      return g[i] * (1 - fx - fz) + east * fx + south * fz;
    }
    return east * (1 - fz) + south * (1 - fx) + g[i + TERRAIN_STRIDE + 1] * (fx + fz - 1);
  }

  /** Water depth in metres at (x,z); 0 outside river corridors and the highland lake. */
  public getWaterDepthAt(x: number, z: number): number {
    const surface = this.riverSurfaceAt(x, z);
    return surface === undefined ? 0 : Math.max(0, surface - this.getHeightAt(x, z));
  }

  /** River/lake surface level at (x,z); 0 when the point is outside water bodies. */
  public getWaterLevelAt(x: number, z: number): number {
    return this.riverSurfaceAt(x, z) ?? 0;
  }

  private riverSurfaceAt(x: number, z: number): number | undefined {
    for (let i = 0; i < this.rivers.length; i++) {
      const r = this.rivers[i];
      const lat = Math.abs(z - this.riverCentreZ(r, x));
      if (lat < this.riverHalfWidth(r, x) + 1.6) return this.riverLevelAt(r, x);
    }
    const ldx = x - HIGHLAND_LAKE.x;
    const ldz = z - HIGHLAND_LAKE.z;
    const lr = HIGHLAND_LAKE.radius + 1.4;
    if (ldx * ldx + ldz * ldz < lr * lr) return this.highlandLakeLevel;
    return undefined;
  }

  private riverCentreZ(r: Omit<RiverDef, 'levels'>, x: number): number {
    return r.z0 + r.ampA * Math.sin(r.kA * x + r.phaseA) + r.ampB * Math.sin(r.kB * x + r.phaseB);
  }

  private riverHalfWidth(r: Omit<RiverDef, 'levels'>, x: number): number {
    return r.halfWBase + r.halfWAmp * Math.sin(r.halfWK * x + r.halfWPhase);
  }

  /** River x-extent covered by the level lookup tables. */
  private static readonly RIVER_X_MIN = -2020;
  private static readonly RIVER_X_MAX = 2020;
  private static readonly RIVER_SAMPLE_STEP = 16;

  private riverLevelAt(r: RiverDef, x: number): number {
    const fx = clamp(
      (x - World.RIVER_X_MIN) / World.RIVER_SAMPLE_STEP,
      0,
      r.levels.length - 1.001
    );
    const i0 = fx | 0;
    const t = fx - i0;
    return r.levels[i0] + (r.levels[i0 + 1] - r.levels[i0]) * t;
  }

  /** Deterministic hull-down mounds: 140 cosine domes kept off bases, runways, roads, rivers, lake, pads, and peaks. */
  private initMounds(): void {
    const rng = mulberry32(0x5eed2027);
    const placed: { x: number; z: number; r: number }[] = [];

    const spotOk = (x: number, z: number, r: number): boolean => {
      if (Math.abs(x) > 1580 || Math.abs(z) > 1580) return false;
      // Clear of both base plateaus & runways
      if (Math.hypot(x, z - BASE_BLUE_Z) < 160 + r * 0.5) return false;
      if (Math.hypot(x, z - BASE_RED_Z) < 160 + r * 0.5) return false;
      if (this.baseAndRunwayFlattenWeight(x, z) > 0.02) return false;
      // Clear of Highland Lake
      if (Math.hypot(x - HIGHLAND_LAKE.x, z - HIGHLAND_LAKE.z) < HIGHLAND_LAKE.radius + 18 + r * 0.65) return false;
      // Off roads
      if (this.getRoadFactorAt(x, z) > 0.12) return false;
      // Out of river corridors (water + 8 m banks + mound radius margin)
      for (const rv of this.riverProtos) {
        const lat = Math.abs(z - this.riverCentreZ(rv, x));
        if (lat < this.riverHalfWidth(rv, x) + 9 + r * 0.65) return false;
      }
      // Keep mounds in valleys & gentle foothills rather than sheer mountain peaks
      if (this.rawSteppeHeight(x, z) > 22) return false;
      // Clear of landmark pads
      for (const p of this.pads) {
        if (Math.hypot(x - p.x, z - p.z) < p.outerRadius + r * 0.5) return false;
      }
      // Min spacing between mound centres
      for (const q of placed) {
        if (Math.hypot(x - q.x, z - q.z) < 58) return false;
      }
      return true;
    };

    const tryAdd = (x: number, z: number, r: number, h: number): void => {
      if (this.mounds.length >= 140 || !spotOk(x, z, r)) return;
      this.mounds.push({ x, z, radius: r, height: h });
      placed.push({ x, z, r });
    };

    // River-flank mounds first: hull-down cover beside all 4 crossing reaches
    let flank = 0;
    for (let i = 0; i < 1100 && flank < 40; i++) {
      const rv = this.riverProtos[i % this.riverProtos.length];
      const x = -1520 + rng() * 3040;
      const side = rng() < 0.5 ? -1 : 1;
      const cz = this.riverCentreZ(rv, x);
      const hw = this.riverHalfWidth(rv, x);
      const z = cz + side * (hw + 20 + rng() * 28);
      const r = 14 + rng() * 14;
      const before = this.mounds.length;
      tryAdd(x, z, r, 3.0 + rng() * 3.8);
      if (this.mounds.length > before) flank++;
    }

    // Remaining mounds scattered across the valleys and mountain passes
    for (let i = 0; i < 4200 && this.mounds.length < 140; i++) {
      const x = (rng() * 2 - 1) * 1560;
      const z = (rng() * 2 - 1) * 1560;
      const r = 13 + rng() * 25;
      const h = 2.6 + rng() * 5.8;
      tryAdd(x, z, r, h);
    }
  }

  /** Sample terrain along each centreline and smooth into a gently flowing water level. */
  private initRivers(): void {
    const n = Math.floor((World.RIVER_X_MAX - World.RIVER_X_MIN) / World.RIVER_SAMPLE_STEP) + 1;
    for (const proto of this.riverProtos) {
      const r: RiverDef = { ...proto, levels: new Float32Array(n) };
      for (let i = 0; i < n; i++) {
        const x = World.RIVER_X_MIN + i * World.RIVER_SAMPLE_STEP;
        r.levels[i] = this.heightBeforeRivers(x, this.riverCentreZ(r, x));
      }
      // Two box-blur passes (~±144 m each) -> low-frequency level that tracks valley floor smoothly
      const radius = 9;
      const tmp = new Float32Array(n);
      for (let pass = 0; pass < 2; pass++) {
        for (let i = 0; i < n; i++) {
          let sum = 0;
          let cnt = 0;
          for (let j = -radius; j <= radius; j++) {
            const k = i + j;
            if (k < 0 || k >= n) continue;
            sum += r.levels[k];
            cnt++;
          }
          tmp[i] = sum / cnt;
        }
        r.levels.set(tmp);
      }
      this.rivers.push(r);
    }
    this.highlandLakeLevel = this.heightBeforeRivers(HIGHLAND_LAKE.x, HIGHLAND_LAKE.z) - 0.15;
  }

  public getNormalAt(x: number, z: number, out = new Vec3()): Vec3 {
    const eps = 0.6;
    const hL = this.getHeightAt(x - eps, z);
    const hR = this.getHeightAt(x + eps, z);
    const hD = this.getHeightAt(x, z - eps);
    const hU = this.getHeightAt(x, z + eps);
    return out.set(hL - hR, 2 * eps, hD - hU).normalize();
  }

  private nsHighwayCenterX(z: number): number {
    // Straighten smoothly into both military bases and forward gate approaches
    const straight = 1 - smoothstep(1040, 1240, Math.abs(z));
    return (28 * Math.sin(z * 0.0044) + 10 * Math.cos(z * 0.0108)) * straight;
  }

  private ewHighwayCenterZ(x: number): number {
    return 14 + 28 * Math.sin(x * 0.0042) + 11 * Math.cos(x * 0.0098);
  }

  public getRoadFactorAt(x: number, z: number): number {
    // 1. Primary North-South winding highway (connects Blue and Red bases, ends cleanly at bases)
    const dNS = Math.abs(x - this.nsHighwayCenterX(z));
    const nsEndFade = 1 - smoothstep(1340, 1420, Math.abs(z));
    const roadNS = (1 - smoothstep(4.8, 9.6, dNS)) * nsEndFade;

    // 2. East-West canyon highway (terminates cleanly before perimeter alpine walls)
    const dEW = Math.abs(z - this.ewHighwayCenterZ(x));
    const ewEndFade = 1 - smoothstep(1540, 1650, Math.abs(x));
    const roadEW = (1 - smoothstep(4.5, 9.2, dEW)) * ewEndFade;

    // 3. Inner tactical ring (r ≈ 560m)
    const ang = Math.atan2(z, x);
    const rInner = Math.hypot(x * 0.97, z * 1.03);
    const dInner = Math.abs(rInner - 560 + 24 * Math.sin(ang * 3 + 0.5));
    const roadInner = (1 - smoothstep(3.8, 8.4, dInner)) * 0.9;

    // 4. Outer flank canyon loop (r ≈ 1120m)
    const rOuter = Math.hypot(x * 1.02, z * 0.98);
    const dOuter = Math.abs(rOuter - 1120 + 34 * Math.sin(ang * 4 - 0.8));
    const roadOuter = (1 - smoothstep(4.0, 9.0, dOuter)) * 0.88;

    return Math.max(roadNS, roadEW, roadInner, roadOuter);
  }

  // ---------------------------------------------------------------------------
  // Zero-allocation 2D spatial hash grid (64m cells) for obstacles
  // ---------------------------------------------------------------------------

  private indexObstacle(obs: IndexedObstacle): void {
    const minCx = clamp(Math.floor((obs.x - obs.radius - OBS_GRID_MIN) / OBS_CELL_SIZE), 0, OBS_GRID_DIM - 1);
    const maxCx = clamp(Math.floor((obs.x + obs.radius - OBS_GRID_MIN) / OBS_CELL_SIZE), 0, OBS_GRID_DIM - 1);
    const minCz = clamp(Math.floor((obs.z - obs.radius - OBS_GRID_MIN) / OBS_CELL_SIZE), 0, OBS_GRID_DIM - 1);
    const maxCz = clamp(Math.floor((obs.z + obs.radius - OBS_GRID_MIN) / OBS_CELL_SIZE), 0, OBS_GRID_DIM - 1);
    for (let cz = minCz; cz <= maxCz; cz++) {
      const row = cz * OBS_GRID_DIM;
      for (let cx = minCx; cx <= maxCx; cx++) {
        this.obsGrid[row + cx].push(obs);
      }
    }
  }

  private unindexObstacle(obs: IndexedObstacle): void {
    const minCx = clamp(Math.floor((obs.x - obs.radius - OBS_GRID_MIN) / OBS_CELL_SIZE), 0, OBS_GRID_DIM - 1);
    const maxCx = clamp(Math.floor((obs.x + obs.radius - OBS_GRID_MIN) / OBS_CELL_SIZE), 0, OBS_GRID_DIM - 1);
    const minCz = clamp(Math.floor((obs.z - obs.radius - OBS_GRID_MIN) / OBS_CELL_SIZE), 0, OBS_GRID_DIM - 1);
    const maxCz = clamp(Math.floor((obs.z + obs.radius - OBS_GRID_MIN) / OBS_CELL_SIZE), 0, OBS_GRID_DIM - 1);
    for (let cz = minCz; cz <= maxCz; cz++) {
      const row = cz * OBS_GRID_DIM;
      for (let cx = minCx; cx <= maxCx; cx++) {
        const cell = this.obsGrid[row + cx];
        const idx = cell.indexOf(obs);
        if (idx >= 0) {
          const last = cell.length - 1;
          if (idx !== last) cell[idx] = cell[last];
          cell.pop();
        }
      }
    }
  }

  private nextVisitStamp(): number {
    this.obsVisitStamp++;
    if (this.obsVisitStamp >= 2000000000) {
      this.obsVisitStamp = 1;
      for (let i = 0; i < this.obstacles.length; i++) this.obstacles[i]._gridStamp = 0;
    }
    return this.obsVisitStamp;
  }

  /** Spatial-hash circle query returning nearby non-destroyed obstacles into caller's scratch array. */
  public queryObstaclesCircle(x: number, z: number, radius: number, out: ObstacleCollider[]): number {
    const minCx = clamp(Math.floor((x - radius - OBS_GRID_MIN) / OBS_CELL_SIZE), 0, OBS_GRID_DIM - 1);
    const maxCx = clamp(Math.floor((x + radius - OBS_GRID_MIN) / OBS_CELL_SIZE), 0, OBS_GRID_DIM - 1);
    const minCz = clamp(Math.floor((z - radius - OBS_GRID_MIN) / OBS_CELL_SIZE), 0, OBS_GRID_DIM - 1);
    const maxCz = clamp(Math.floor((z + radius - OBS_GRID_MIN) / OBS_CELL_SIZE), 0, OBS_GRID_DIM - 1);
    const stamp = this.nextVisitStamp();
    let count = 0;
    for (let cz = minCz; cz <= maxCz; cz++) {
      const row = cz * OBS_GRID_DIM;
      for (let cx = minCx; cx <= maxCx; cx++) {
        const cell = this.obsGrid[row + cx];
        for (let k = 0; k < cell.length; k++) {
          const obs = cell[k];
          if (obs._gridStamp === stamp) continue;
          obs._gridStamp = stamp;
          if (obs.destroyed) continue;
          const dx = x - obs.x;
          const dz = z - obs.z;
          const rSum = obs.radius + radius;
          if (dx * dx + dz * dz <= rSum * rSum) {
            out[count++] = obs;
          }
        }
      }
    }
    return count;
  }

  /** Register a runtime obstacle (e.g. a settled wreck). Pass the same object to removeObstacle. */
  public addObstacle(obs: ObstacleCollider): void {
    const indexed = obs as IndexedObstacle;
    this.obstacles.push(indexed);
    this.indexObstacle(indexed);
  }

  public removeObstacle(obs: ObstacleCollider): void {
    const indexed = obs as IndexedObstacle;
    const idx = this.obstacles.indexOf(indexed);
    if (idx >= 0) {
      this.obstacles.splice(idx, 1);
      this.unindexObstacle(indexed);
    }
  }

  public getObstacles(): readonly ObstacleCollider[] {
    return this.obstacles;
  }

  public setQuality(quality: 'high' | 'medium' | 'default'): void {
    const density = quality === 'medium' ? 0.45 : 1;
    if (density !== this.grassDensity) {
      this.grassDensity = density;
      this.grassDirty = true;
    }
    const targetShadow = quality === 'high' ? 2048 : quality === 'medium' ? 1024 : 1536;
    if (this.sunLight.light!.shadowResolution !== targetShadow) {
      this.sunLight.light!.shadowResolution = targetShadow;
    }
  }

  private buildTerrainMesh(): void {
    const geo = plane(TERRAIN_SIZE, TERRAIN_SIZE, TERRAIN_SEGMENTS, TERRAIN_SEGMENTS).rotateX(-Math.PI / 2);

    const pos = geo.positions;
    const count = geo.vertexCount;
    const roadAttr = new Float32Array(count);
    const meadowAttr = new Float32Array(count);
    const wetAttr = new Float32Array(count);

    for (let i = 0; i < count; i++) {
      const vx = pos[i * 3];
      const vz = pos[i * 3 + 2];
      const vy = this.computeHeightAt(vx, vz);
      pos[i * 3 + 1] = vy;
      this.heightGrid[i] = vy;

      const surface = this.riverSurfaceAt(vx, vz);
      wetAttr[i] = surface === undefined ? 0 : 1 - smoothstep(0.06, 0.72, vy - surface);

      let dirtMask = this.getRoadFactorAt(vx, vz);
      for (let p = 0; p < this.pads.length; p++) {
        const pad = this.pads[p];
        const dp = Math.hypot(vx - pad.x, vz - pad.z);
        if (dp < pad.outerRadius * 0.85) {
          dirtMask = Math.max(dirtMask, (1 - smoothstep(pad.innerRadius * 0.5, pad.outerRadius * 0.85, dp)) * 0.78);
        }
      }
      // Subtle gravel apron on base staging pads & runways
      const runwayW = this.baseAndRunwayFlattenWeight(vx, vz);
      if (runwayW > 0.25 && Math.abs(vx) < 18) {
        dirtMask = Math.max(dirtMask, (1 - smoothstep(8, 18, Math.abs(vx))) * runwayW * 0.65);
      }
      roadAttr[i] = dirtMask;
      meadowAttr[i] =
        0.58 * valueNoise(vx * 0.014 + 11.3, vz * 0.014 + 11.3) +
        0.29 * valueNoise(vx * 0.041 - 7.1, vz * 0.041 + 23.5) +
        0.13 * valueNoise(vx * 0.105 - 3.8, vz * 0.105 + 31.4);
    }

    this.heightGridReady = true;
    geo.computeNormals();

    const tex = this.assets.terrainTextures;
    const mat = standard({ roughness: 0.90, metalness: 0.02, envIntensity: 0.62 });
    mat.setAttribute('aRoadMask', 'ATTR7');
    mat.setAttribute('aMeadowDry', 'ATTR8');
    mat.setAttribute('aRiverWet', 'ATTR9');
    mat.setParameter('uGrassColor', tex.grassColor);
    mat.setParameter('uDirtColor', tex.dirtColor);
    mat.setParameter('uTime', this.grassTimeUniform.value);
    this.animatedMaterials.push(mat);

    // /shader-max single-pass procedural PBR terrain:
    // valley grass -> warm dry steppe -> stratified fractured granite cliff rock -> wind-swept alpine snow,
    // procedural micro-relief contrast (dFdx/dFdy), wet riverbanks & road puddles, cloud shadows, aerial haze.
    addShaderHooks(mat, {
      vsDecl: `
        attribute float aRoadMask;
        attribute float aMeadowDry;
        attribute float aRiverWet;
        varying vec3 vTerrainWorldPos;
        varying vec3 vTerrainWorldNormal;
        varying float vRoadMask;
        varying float vMeadowDry;
        varying float vRiverWet;`,
      vsMainEnd: `
        vTerrainWorldPos = vPositionW;
        vTerrainWorldNormal = normalize(vNormalW);
        vRoadMask = aRoadMask;
        vMeadowDry = aMeadowDry;
        vRiverWet = aRiverWet;`,
      psDecl: `
        uniform sampler2D uGrassColor;
        uniform sampler2D uDirtColor;
        uniform float uTime;
        varying vec3 vTerrainWorldPos;
        varying vec3 vTerrainWorldNormal;
        varying float vRoadMask;
        varying float vMeadowDry;
        varying float vRiverWet;
        float tPuddleMask = 0.0;
        float tRockMask = 0.0;
        float tSnowMask = 0.0;
        float tCreviceAO = 1.0;
        float tNoise(vec2 p) {
          vec2 i = floor(p), f = fract(p);
          f = f * f * (3.0 - 2.0 * f);
          float a = fract(sin(dot(i, vec2(127.1, 311.7))) * 43758.5453);
          float b = fract(sin(dot(i + vec2(1.0, 0.0), vec2(127.1, 311.7))) * 43758.5453);
          float c = fract(sin(dot(i + vec2(0.0, 1.0), vec2(127.1, 311.7))) * 43758.5453);
          float d = fract(sin(dot(i + vec2(1.0, 1.0), vec2(127.1, 311.7))) * 43758.5453);
          return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
        }
        float tFbm(vec2 p) {
          return tNoise(p) * 0.62 + tNoise(p * 2.13 + vec2(13.7, -8.4)) * 0.38;
        }`,
      albedo: `
        vec2 tXZ = vTerrainWorldPos.xz;
        float tY = vTerrainWorldPos.y;
        vec3 tN = normalize(vTerrainWorldNormal);
        float tSlope = 1.0 - clamp(tN.y, 0.0, 1.0);

        // Multi-scale anti-tiled grass & dirt detail textures
        vec2 detailUV = tXZ * 0.145;
        vec2 rotUV = mat2(0.8, 0.6, -0.6, 0.8) * tXZ * 0.083 + vec2(17.4, -6.1);
        float mixDetail = mix(0.19, 0.81, smoothstep(0.25, 0.74, vMeadowDry));
        vec3 grassCol = mix(texture2D(uGrassColor, detailUV).rgb, texture2D(uGrassColor, rotUV).rgb, mixDetail);
        vec3 dirtCol = mix(texture2D(uDirtColor, detailUV * 1.17).rgb,
                           texture2D(uDirtColor, rotUV * 1.21 + 7.3).rgb, 1.0 - mixDetail);

        // Lush valley grass -> warm dry upland steppe
        float elevDry = smoothstep(4.0, 26.0, tY) * 0.38;
        float dryMeadow = clamp(smoothstep(0.30, 0.74, vMeadowDry) + elevDry, 0.0, 1.0);
        grassCol *= mix(vec3(0.50, 0.78, 0.48), vec3(1.30, 1.02, 0.58), dryMeadow);
        dirtCol *= mix(vec3(0.68, 0.70, 0.63), vec3(1.20, 0.98, 0.74), dryMeadow);

        // Stratified fractured granite cliff rock with horizontal bedding & crevice AO
        float macroN = tFbm(tXZ * 0.019 + vec2(4.2, -3.1));
        float strataPhase = tY * 0.95 + macroN * 5.2 + tNoise(tXZ * 0.055) * 1.4;
        float strataBand = 0.5 + 0.5 * sin(strataPhase * 3.14159);
        float fracture = tNoise(vec2(tXZ.x * 0.17 + tY * 0.23, tXZ.y * 0.17 - tY * 0.19));
        float crevice = smoothstep(0.18, 0.42, abs(fracture - 0.5) * 2.0);
        tCreviceAO = mix(0.54, 1.0, crevice) * mix(0.84, 1.06, strataBand);
        vec3 graniteBase = mix(vec3(0.19, 0.19, 0.20), vec3(0.37, 0.34, 0.30), strataBand * 0.75 + macroN * 0.25);
        vec3 rockCol = graniteBase * mix(vec3(0.82), dirtCol * 1.65, 0.38) * tCreviceAO;

        float barePatches = smoothstep(0.54, 0.79, vMeadowDry) * 0.80;
        float slopeDirt = smoothstep(0.08, 0.26, tSlope) * 0.85;
        float splatDirt = max(max(vRoadMask * 0.96, slopeDirt), barePatches);
        vec3 baseAlbedo = mix(grassCol, dirtCol, splatDirt);

        tRockMask = clamp(max(smoothstep(0.15, 0.38, tSlope), smoothstep(19.0, 40.0, tY) * smoothstep(0.07, 0.24, tSlope + 0.05)), 0.0, 1.0);
        tRockMask *= (1.0 - vRoadMask * 0.72);
        baseAlbedo = mix(baseAlbedo, rockCol, tRockMask);

        // Wind-swept sunlit alpine snow above y = 36m: clings to ledges & bowls, sheds off steep granite cliffs
        float snowBreak = tNoise(tXZ * 0.048 + vec2(-9.1, 6.4));
        float snowLine = 36.0 + (macroN - 0.5) * 18.0 + (snowBreak - 0.5) * 11.0 - tN.z * 3.5;
        float snowElev = smoothstep(snowLine - 4.5, snowLine + 14.0, tY);
        float snowSlope = 1.0 - smoothstep(0.14, 0.36, tSlope - (snowBreak - 0.5) * 0.08);
        tSnowMask = clamp(snowElev * snowSlope * (1.0 - vRoadMask * 0.85), 0.0, 1.0);
        float sastrugi = tNoise(vec2(tXZ.x * 0.09 + tXZ.y * 0.04, tXZ.y * 0.22 - tXZ.x * 0.06));
        vec3 snowCol = mix(vec3(0.68, 0.75, 0.84), vec3(0.88, 0.90, 0.93), 0.45 + 0.55 * sastrugi);
        baseAlbedo = mix(baseAlbedo, snowCol, tSnowMask);

        // View-filtered procedural micro-relief contrast via dFdx/dFdy
        vec2 microP = tXZ * 0.92;
        float microFade = 1.0 - smoothstep(0.35, 1.4, length(fwidth(microP)));
        float microH = tNoise(microP) * 0.65 + tNoise(microP * 2.35 + 5.1) * 0.35;
        float microSlope = clamp((dFdx(microH) + dFdy(microH)) * 1.85, -0.18, 0.18) * microFade;
        baseAlbedo *= clamp(1.0 + microSlope * mix(0.85, 1.35, tRockMask) * (1.0 - tSnowMask * 0.55), 0.78, 1.22);

        // Glossy road puddles & dark wet riverbanks
        float rutWave = sin(tXZ.x * 0.72 + tXZ.y * 0.58);
        tPuddleMask = smoothstep(0.60, 0.90, vRoadMask)
          * smoothstep(0.55, 0.80, vMeadowDry + rutWave * 0.18)
          * smoothstep(0.94, 0.995, tN.y) * (1.0 - tSnowMask);
        baseAlbedo = mix(baseAlbedo, dirtCol * vec3(0.40, 0.39, 0.38), tPuddleMask * 0.82);
        baseAlbedo = mix(baseAlbedo, dirtCol * vec3(0.45, 0.41, 0.34), vRiverWet * 0.88);

        // Drifting cloud shadows across the valley & peaks
        vec2 cloudUV = tXZ * 0.0046 + vec2(uTime * 0.0085, uTime * 0.0042);
        float cloudN = tNoise(cloudUV) * 0.65 + tNoise(cloudUV * 2.25 + 4.1) * 0.35;
        baseAlbedo *= mix(0.74, 1.06, smoothstep(0.34, 0.68, cloudN));

        // Subtle alpine aerial perspective haze on distant ridges across the 3.5 km valley
        float camDist = length(view_position - vTerrainWorldPos);
        float alpineHaze = smoothstep(650.0, 3200.0, camDist) * smoothstep(10.0, 120.0, tY) * 0.24;
        dAlbedo = mix(baseAlbedo, vec3(0.56, 0.65, 0.76), alpineHaze);`,
      gloss: `
        float terrainRoughness = mix(0.92, 0.77, vRoadMask);
        terrainRoughness = mix(terrainRoughness, mix(0.84, 0.72, tCreviceAO), tRockMask);
        terrainRoughness = mix(terrainRoughness, 0.58, tSnowMask);
        terrainRoughness = mix(terrainRoughness, 0.10, tPuddleMask);
        terrainRoughness = mix(terrainRoughness, 0.11, vRiverWet * 0.92);
        dGlossiness = clamp(1.0 - terrainRoughness, 0.04, 0.93);`,
    });

    // Slice 512x512 terrain into an 8x8 grid of 64x64-segment tiles so PlayCanvas
    // frustum-culls offscreen tiles and uses 16-bit index buffers while keeping
    // global seamless normals computed above.
    const TILE_GRID = 8;
    const TILE_SEGS = TERRAIN_SEGMENTS / TILE_GRID;
    const TILE_STRIDE = TILE_SEGS + 1;
    const tileVertCount = TILE_STRIDE * TILE_STRIDE;
    const sharedTileIndices: number[] = [];
    for (let lz = 0; lz < TILE_SEGS; lz++) {
      for (let lx = 0; lx < TILE_SEGS; lx++) {
        const a = lz * TILE_STRIDE + lx;
        const b = a + TILE_STRIDE;
        sharedTileIndices.push(a, b, a + 1, a + 1, b, b + 1);
      }
    }
    const terrainGroup = group('steppe_terrain', this.root);
    const gPos = geo.positions;
    const gNorm = geo.normals;
    const gUv = geo.uvs;
    for (let tz = 0; tz < TILE_GRID; tz++) {
      const oz = tz * TILE_SEGS;
      for (let tx = 0; tx < TILE_GRID; tx++) {
        const ox = tx * TILE_SEGS;
        const tPos = new Array<number>(tileVertCount * 3);
        const tNorm = new Array<number>(tileVertCount * 3);
        const tUv = new Array<number>(tileVertCount * 2);
        const tRoad = new Float32Array(tileVertCount);
        const tMeadow = new Float32Array(tileVertCount);
        const tWet = new Float32Array(tileVertCount);
        let li = 0;
        for (let lz = 0; lz <= TILE_SEGS; lz++) {
          const gz = oz + lz;
          const rowBase = gz * TERRAIN_STRIDE + ox;
          for (let lx = 0; lx <= TILE_SEGS; lx++) {
            const gi = rowBase + lx;
            const g3 = gi * 3;
            const l3 = li * 3;
            tPos[l3] = gPos[g3];
            tPos[l3 + 1] = gPos[g3 + 1];
            tPos[l3 + 2] = gPos[g3 + 2];
            tNorm[l3] = gNorm[g3];
            tNorm[l3 + 1] = gNorm[g3 + 1];
            tNorm[l3 + 2] = gNorm[g3 + 2];
            const g2 = gi * 2;
            const l2 = li * 2;
            tUv[l2] = gUv[g2];
            tUv[l2 + 1] = gUv[g2 + 1];
            tRoad[li] = roadAttr[gi];
            tMeadow[li] = meadowAttr[gi];
            tWet[li] = wetAttr[gi];
            li++;
          }
        }
        const tileGeo = new Geo(tPos, tNorm, tUv, sharedTileIndices.slice());
        tileGeo.setAttribute('aRoadMask', tRoad, 1, 'ATTR7');
        tileGeo.setAttribute('aMeadowDry', tMeadow, 1, 'ATTR8');
        tileGeo.setAttribute('aRiverWet', tWet, 1, 'ATTR9');
        meshNode(tileGeo, mat, terrainGroup, {
          name: `steppe_terrain_${tx}_${tz}`,
          castShadows: false,
          receiveShadows: true,
        });
      }
    }
  }

  private populateBattlefieldProps(): void {
    const dummy = new Entity();

    // 1. 22 Ruined Apartment Compounds — batched into shared InstancedMeshes!
    const bldgSpecs: [string, number, number, number][] = [
      ['bldg_c_east', 52, 128, -0.35],
      ['bldg_c_west', -58, -112, 2.65],
      ['bldg_mid_w', -340, -130, 0.92],
      ['bldg_mid_e', 355, 150, -0.58],
      ['bldg_mid_nw', -320, 420, 2.15],
      ['bldg_mid_se', 330, -410, -1.25],
      ['bldg_w_ring', -580, 105, 0.45],
      ['bldg_e_ring', 605, -95, 2.85],
      ['bldg_s_west', -460, -560, 1.35],
      ['bldg_s_east', 455, -575, -2.05],
      ['bldg_n_west', -450, 585, 0.62],
      ['bldg_n_east', 465, 570, -0.88],
      ['bldg_far_nw', -1140, 460, 1.15],
      ['bldg_far_se', 1150, -440, -1.95],
      ['bldg_far_sw', -1180, -560, 1.75],
      ['bldg_far_ne', 1190, 580, -1.45],
      ['bldg_sb_w', -340, -1040, 0.42],
      ['bldg_sb_e', 345, -1030, -0.68],
      ['bldg_nb_w', -345, 1050, 2.45],
      ['bldg_nb_e', 350, 1040, -2.15],
      ['bldg_w_canyon', -1360, -105, 0.25],
      ['bldg_e_canyon', 1370, 115, 2.95],
    ];
    const bldgTransforms: Mat4[] = [];
    const bldgColliders: ObstacleCollider[] = [];
    for (const [id, x, z, yaw] of bldgSpecs) {
      const y = this.getHeightAt(x, z);
      dummy.setLocalPosition(x, y, z);
      setLocalEulerRad(dummy, 0, yaw, 0);
      dummy.setLocalScale(1, 1, 1);
      bldgTransforms.push(dummy.getWorldTransform().clone());
      // Verified from asset_report.json: ruined_building bounds center is [+1.56, 6.43, +2.47]
      const cosY = Math.cos(yaw);
      const sinY = Math.sin(yaw);
      const worldCx = x + 1.56 * cosY + 2.47 * sinY;
      const worldCz = z - 1.56 * sinY + 2.47 * cosY;
      bldgColliders.push({
        id,
        kind: 'building',
        x: worldCx,
        y,
        z: worldCz,
        radius: 9.6,
        height: 13.0,
        destructible: true,
        destroyed: false,
      });
    }
    this.addBatchedStaticModel(this.assets.models.ruined_building, bldgTransforms, true, bldgColliders);

    // 2. 6 Abandoned Fuel Station Depots — batched!
    const fuelSpecs: [string, number, number, number][] = [
      ['fuel_north_mid', 36, 460, 0.18],
      ['fuel_south_mid', -38, -450, -2.92],
      ['fuel_west_flank', -590, 440, 1.12],
      ['fuel_east_flank', 600, -430, -1.88],
      ['fuel_sw_outpost', -640, -980, 0.65],
      ['fuel_ne_outpost', 645, 990, -2.45],
    ];
    const fuelTransforms: Mat4[] = [];
    const fuelColliders: ObstacleCollider[] = [];
    for (const [id, x, z, yaw] of fuelSpecs) {
      const y = this.getHeightAt(x, z);
      dummy.setLocalPosition(x, y, z);
      setLocalEulerRad(dummy, 0, yaw, 0);
      dummy.setLocalScale(1, 1, 1);
      fuelTransforms.push(dummy.getWorldTransform().clone());
      fuelColliders.push({
        id,
        kind: 'station',
        x,
        y,
        z,
        radius: 8.8,
        height: 6.0,
        destructible: true,
        destroyed: false,
      });
    }
    this.addBatchedStaticModel(this.assets.models.fuel_station, fuelTransforms, true, fuelColliders);

    // 3. 14 Guard Tower & Radar Hill Checkpoints (tower bodies + barrier gates — batched!)
    const towerSpecs: [string, number, number, number][] = [
      ['tower_c_nw', -125, 138, 0.72],
      ['tower_c_se', 128, -132, -2.15],
      ['tower_s_bridge', -46, -640, 0.25],
      ['tower_n_bridge', 48, 655, 2.95],
      ['tower_sb_gate', -46, -1020, 0.15],
      ['tower_nb_gate', 48, 1030, -2.95],
      ['tower_w_canyon', -560, -380, 1.15],
      ['tower_e_canyon', 570, 395, -0.82],
      ['tower_sw_flank', -1080, -520, 0.55],
      ['tower_ne_flank', 1090, 530, -2.48],
      ['tower_nw_pass', -1100, 620, 1.42],
      ['tower_se_pass', 1110, -610, -1.62],
      ['tower_mesa_top', -940, -980, 0.78],
      ['tower_center', -42, 10, -0.35],
    ];
    const towerTemplate = this.assets.models.guard_tower;
    const gateTemplate = findByName(towerTemplate, 'barrier_gate');
    const towerTransforms: Mat4[] = [];
    const towerColliders: ObstacleCollider[] = [];
    const gateTransforms: Mat4[] = [];
    const gateColliders: ObstacleCollider[] = [];
    const invTowerRoot = new Mat4().copy(towerTemplate.getWorldTransform()).invert();
    const gateLocal = gateTemplate ? new Mat4().mul2(invTowerRoot, gateTemplate.getWorldTransform()) : null;

    for (const [id, x, z, yaw] of towerSpecs) {
      const y = this.getHeightAt(x, z);
      dummy.setLocalPosition(x, y, z);
      setLocalEulerRad(dummy, 0, yaw, 0);
      dummy.setLocalScale(1, 1, 1);
      const towerWorld = dummy.getWorldTransform().clone();
      towerTransforms.push(towerWorld);
      towerColliders.push({
        id,
        kind: 'tower',
        x,
        y,
        z,
        radius: 3.05,
        height: 10.45,
        destructible: true,
        destroyed: false,
      });

      if (gateTemplate && gateLocal) {
        gateTransforms.push(new Mat4().mul2(towerWorld, gateLocal));
        const cosY = Math.cos(yaw);
        const sinY = Math.sin(yaw);
        gateColliders.push({
          id: `${id}_gate`,
          kind: 'barrier',
          x: x + 7.5 * cosY,
          y,
          z: z - 7.5 * sinY,
          radius: 2.3,
          height: 2.3,
          destructible: true,
          lightCover: true,
          destroyed: false,
        });
      }
    }
    this.addBatchedStaticModel(towerTemplate, towerTransforms, true, towerColliders, gateTemplate ?? undefined);
    if (gateTemplate && gateTransforms.length > 0) {
      this.addBatchedStaticModel(gateTemplate, gateTransforms, false, gateColliders);
    }

    // 4. 34 Tactical Hesco Defensive Berm Clusters — batched into ONE InstancedMesh!
    const bermClusters: { cx: number; cz: number; yaw: number; count: number }[] = [
      { cx: 18, cz: -72, yaw: 0.14, count: 4 },
      { cx: -22, cz: 94, yaw: -0.42, count: 4 },
      { cx: 92, cz: 112, yaw: 1.32, count: 3 },
      { cx: -96, cz: -88, yaw: 0.65, count: 3 },
      { cx: -14, cz: 365, yaw: 0.08, count: 4 },
      { cx: 78, cz: -355, yaw: -0.5, count: 3 },
      { cx: -260, cz: -145, yaw: 0.3, count: 4 },
      { cx: 265, cz: 155, yaw: -1.2, count: 4 },
      { cx: -460, cz: -55, yaw: 1.85, count: 3 },
      { cx: 470, cz: 82, yaw: 0.55, count: 3 },
      { cx: -95, cz: -520, yaw: -0.88, count: 4 },
      { cx: 98, cz: 535, yaw: 2.4, count: 4 },
      { cx: -490, cz: 350, yaw: 0.22, count: 3 },
      { cx: 500, cz: -340, yaw: -2.55, count: 3 },
      { cx: -195, cz: -880, yaw: 0.45, count: 4 },
      { cx: 205, cz: 895, yaw: -0.52, count: 4 },
      { cx: -640, cz: -610, yaw: 1.1, count: 3 },
      { cx: 650, cz: 620, yaw: -1.25, count: 3 },
      { cx: -860, cz: 350, yaw: 0.35, count: 4 },
      { cx: 875, cz: -340, yaw: 2.75, count: 4 },
      { cx: -390, cz: -1080, yaw: -0.35, count: 3 },
      { cx: 395, cz: 1085, yaw: 0.42, count: 3 },
      { cx: -1150, cz: -660, yaw: 1.65, count: 3 },
      { cx: 1160, cz: 650, yaw: -1.55, count: 3 },
      { cx: -125, cz: 1080, yaw: 0.18, count: 4 },
      { cx: 125, cz: -1080, yaw: -0.18, count: 4 },
      { cx: -1320, cz: 150, yaw: 0.9, count: 4 },
      { cx: 1320, cz: -140, yaw: -0.9, count: 4 },
      { cx: -880, cz: -930, yaw: 0.75, count: 4 },
      { cx: 880, cz: 930, yaw: -2.35, count: 4 },
      { cx: -520, cz: 1120, yaw: 0.25, count: 3 },
      { cx: 520, cz: -1120, yaw: -0.25, count: 3 },
      { cx: -1280, cz: -950, yaw: 1.25, count: 3 },
      { cx: 1280, cz: 950, yaw: -1.25, count: 3 },
    ];
    const wallTransforms: Mat4[] = [];
    const wallColliders: ObstacleCollider[] = [];
    let wallIdx = 0;
    for (const c of bermClusters) {
      const cosY = Math.cos(c.yaw);
      const sinY = Math.sin(c.yaw);
      for (let i = 0; i < c.count; i++) {
        const offset = (i - (c.count - 1) * 0.5) * 3.05;
        const wx = c.cx + cosY * offset;
        const wz = c.cz - sinY * offset;
        if (this.getWaterDepthAt(wx, wz) > 0.02 || this.baseAndRunwayFlattenWeight(wx, wz) > 0.05) continue;
        if (this.getRoadFactorAt(wx, wz) > 0.25) continue;
        const wy = this.getHeightAt(wx, wz) - 0.04;
        dummy.setLocalPosition(wx, wy, wz);
        setLocalEulerRad(dummy, 0, c.yaw, 0);
        dummy.setLocalScale(1, 1, 1);
        wallTransforms.push(dummy.getWorldTransform().clone());
        wallColliders.push({
          id: `hesco_${wallIdx++}`,
          kind: 'barrier',
          x: wx,
          y: wy,
          z: wz,
          radius: 1.42,
          height: 1.43,
          destructible: true,
          destroyed: false,
        });
      }
    }
    this.addBatchedStaticModel(this.assets.models.barrier_wall, wallTransforms, false, wallColliders);

    // 5. ~46 Destructible Supply Crate Stacks — batched into ONE InstancedMesh!
    const crateCoords: [number, number, number][] = [
      [38, 122, 0.3], [42, 136, 1.1],
      [-44, -118, -0.4], [-68, -102, 0.8],
      [48, 452, -0.2], [22, 456, 0.6],
      [-26, -442, 0.5], [-50, -446, -0.7],
      [-115, 130, 0.5], [118, -124, -0.7],
      [-328, -124, 0.2], [344, 142, 1.0],
      [-308, 412, -0.3], [318, -402, 0.4],
      [-578, 432, 0.8], [588, -422, -0.9],
      [-448, -552, 0.25], [444, -566, 1.4],
      [-438, 576, -0.5], [452, 562, 0.9],
      [-1128, 450, 0.4], [1138, -430, -0.6],
      [-1168, -550, 0.7], [1178, 570, -0.8],
      [-328, -1032, 0.2], [332, -1022, -0.5],
      [-332, 1042, 1.1], [338, 1032, -1.2],
      // 6 Supply depot clusters
      [-190, -150, 0.4], [-182, -152, 1.2], [-186, -160, 2.1],
      [182, 160, -0.6], [190, 162, 0.8], [186, 170, 1.9],
      [-525, -616, 0.5], [-517, -618, 1.6], [-521, -626, 2.4],
      [521, 616, -0.4], [529, 618, 1.1], [525, 626, 2.0],
      [-245, -976, 0.3], [-237, -978, 1.5], [-241, -986, 2.2],
      [241, 981, -0.7], [249, 983, 0.9], [245, 991, 1.8],
    ];
    const crateTransforms: Mat4[] = [];
    const crateColliders: ObstacleCollider[] = [];
    crateCoords.forEach(([cx, cz, yaw], idx) => {
      if (this.getWaterDepthAt(cx, cz) > 0.02 || this.baseAndRunwayFlattenWeight(cx, cz) > 0.05) return;
      const cy = this.getHeightAt(cx, cz) - 0.03;
      dummy.setLocalPosition(cx, cy, cz);
      setLocalEulerRad(dummy, 0, yaw, 0);
      dummy.setLocalScale(1, 1, 1);
      crateTransforms.push(dummy.getWorldTransform().clone());
      crateColliders.push({
        id: `crate_${idx}`,
        kind: 'crates',
        x: cx,
        y: cy,
        z: cz,
        radius: 1.38,
        height: 2.6,
        destructible: true,
        lightCover: true,
        destroyed: false,
      });
    });
    this.addBatchedStaticModel(this.assets.models.supply_crates, crateTransforms, false, crateColliders);

    // 6. ~460 Deterministic Limestone Boulder Outcrops — batched into TWO InstancedMeshes!
    const largeRockTransforms: Mat4[] = [];
    const medRockTransforms: Mat4[] = [];
    const largeRockColliders: ObstacleCollider[] = [];
    const medRockColliders: ObstacleCollider[] = [];
    let rockIdx = 0;
    const rockRng = mulberry32(0x5704f);
    for (let i = 0; i < 940 && rockIdx < 460; i++) {
      const rx = (rockRng() * 2 - 1) * 1610;
      const rz = (rockRng() * 2 - 1) * 1610;
      if (!this.isClearForScatter(rx, rz, 9.0)) continue;

      const isLarge = i % 3 !== 0;
      const scale = isLarge ? 0.95 + hash2(i, 7.1) * 0.72 : 0.9 + hash2(i, 3.3) * 0.58;
      const ry = this.getHeightAt(rx, rz) - 0.08 * scale;
      dummy.setLocalPosition(rx, ry, rz);
      setLocalEulerRad(dummy, 0, hash2(i, 19.3) * Math.PI * 2, 0);
      dummy.setLocalScale(scale, scale, scale);
      if (isLarge) largeRockTransforms.push(dummy.getWorldTransform().clone());
      else medRockTransforms.push(dummy.getWorldTransform().clone());

      (isLarge ? largeRockColliders : medRockColliders).push({
        id: `rock_${rockIdx++}`,
        kind: 'rock',
        x: rx,
        y: ry,
        z: rz,
        radius: (isLarge ? 1.32 : 0.74) * scale,
        height: (isLarge ? 1.38 : 0.74) * scale,
        destructible: true,
        destroyed: false,
      });
    }
    this.addBatchedStaticModel(this.assets.models.boulder_large, largeRockTransforms, true, largeRockColliders);
    this.addBatchedStaticModel(this.assets.models.boulder_medium, medRockTransforms, false, medRockColliders);

    // 7. 52 Aspen/Pine Forest Groves (~360 trees) — batched into ONE set of InstancedMeshes
    //    with canopy-only wind sway & leaf subsurface translucency!
    const treeRng = mulberry32(0x7ee52027);
    const treeTransforms: Mat4[] = [];
    const treeColliders: ObstacleCollider[] = [];
    let treeIdx = 0;
    const clusterCount = 52;
    for (let c = 0; c < clusterCount && treeIdx < 368; c++) {
      let cx = 0;
      let cz = 0;
      let centreOk = false;
      for (let attempt = 0; attempt < 80 && !centreOk; attempt++) {
        cx = (treeRng() * 2 - 1) * 1560;
        cz = (treeRng() * 2 - 1) * 1560;
        if (this.getHeightAt(cx, cz) > 32) continue; // Keep trees below alpine tree line
        centreOk = this.isClearForScatter(cx, cz, 15);
      }
      if (!centreOk) continue;

      const treeCount = 6 + Math.floor(treeRng() * 3); // 6..8 trees per grove (~360 total)
      for (let t = 0; t < treeCount; t++) {
        const ta = treeRng() * Math.PI * 2;
        const tr = 3.5 + treeRng() * 20;
        const tx = cx + Math.cos(ta) * tr;
        const tz = cz + Math.sin(ta) * tr;
        if (Math.abs(tx) > this.worldHalfSize - 28 || Math.abs(tz) > this.worldHalfSize - 28) continue;
        if (this.baseAndRunwayFlattenWeight(tx, tz) > 0.04) continue;
        if (this.getWaterDepthAt(tx, tz) > 0.02) continue;
        if (this.getRoadFactorAt(tx, tz) > 0.26) continue;
        const tyRaw = this.getHeightAt(tx, tz);
        if (tyRaw > 35) continue;
        const n = this.getNormalAt(tx, tz, this._rayNorm);
        if (n.y < 0.78) continue;

        const scale = 0.82 + treeRng() * 0.45;
        const ty = tyRaw - 0.08 * scale;
        dummy.setLocalPosition(tx, ty, tz);
        setLocalEulerRad(dummy, 0, treeRng() * Math.PI * 2, 0);
        dummy.setLocalScale(scale, scale, scale);
        treeTransforms.push(dummy.getWorldTransform().clone());

        treeColliders.push({
          id: `tree_${treeIdx++}`,
          kind: 'tree',
          x: tx,
          y: ty,
          z: tz,
          radius: 0.48 * scale,
          height: 14.2 * scale,
          destructible: true,
          lightCover: true,
          destroyed: false,
        });
      }
    }
    this.addBatchedStaticModel(this.assets.models.tree, treeTransforms, true, treeColliders, undefined, true);
  }

  /** Instantiates both Blue (0, -1420) and Red (0, +1420) Military Base Complexes + Hex Energy Domes. */
  private buildBaseComplexes(): void {
    const specs: { team: Team; z: number; yaw: number }[] = [
      { team: 'blue', z: BASE_BLUE_Z, yaw: 0 },
      { team: 'red', z: BASE_RED_Z, yaw: Math.PI },
    ];
    for (const s of specs) {
      const y = this.getHeightAt(0, s.z);
      const base = buildBaseComplex(s.team, 0, y, s.z, s.yaw);
      this.root.addChild(base.root);
      this.baseRadarDishes.push(base.radarDish);
      for (const m of base.animatedMaterials) this.animatedMaterials.push(m);
      for (const c of base.colliders) this.addObstacle(c);
    }
  }

  /** Visual stone/concrete river crossing abutments & ford markers along the main NS highway (keeps rivers fordable!). */
  private buildRiverCrossingCauseways(): void {
    const stoneMat = standard({ name: 'ford_stone', color: '#706e68', roughness: 0.92, metalness: 0.03 });
    const markerMat = standard({ name: 'ford_marker', color: '#d4a42c', roughness: 0.68, metalness: 0.05 });
    const b = new GeoBucket();

    for (const r of this.rivers) {
      let cx = this.nsHighwayCenterX(r.z0);
      let cz = this.riverCentreZ(r, cx);
      cx = this.nsHighwayCenterX(cz);
      cz = this.riverCentreZ(r, cx);
      const hw = this.riverHalfWidth(r, cx);
      const level = this.riverLevelAt(r, cx);
      const bankOffset = hw + 3.4;

      for (const sideX of [-9.4, 9.4]) {
        for (const sideZ of [-bankOffset, bankOffset]) {
          const ax = cx + sideX;
          const az = cz + sideZ;
          const ay = this.getHeightAt(ax, az);
          b.box(stoneMat, 2.4, 1.5, 5.2, ax, ay + 0.55, az);
          b.box(markerMat, 0.35, 1.85, 0.35, ax, ay + 1.45, az + (sideZ > 0 ? -2.2 : 2.2));
        }
        b.box(stoneMat, 1.15, 0.72, hw * 2.1, cx + sideX, level - 0.12, cz);
      }
    }

    const causewayRoot = group('river_crossing_causeways');
    this.root.addChild(causewayRoot);
    b.flush(causewayRoot, [], true);
  }

  /** Four winding river strips + Highland Basin Lake with /shader-max procedural PBR water (no extra render passes). */
  private buildRiverWaterMeshes(): void {
    const COLS = 520;
    const ROWS = 21;
    const STEP = TERRAIN_SIZE / COLS;

    const sharedWaterMat = standard({ roughness: 0.09, metalness: 0.02, envIntensity: 1.25, transparent: true, depthWrite: false, doubleSided: true });
    sharedWaterMat.setAttribute('aWaterUv', 'ATTR7');
    sharedWaterMat.setAttribute('aWaterDepth', 'ATTR8');
    sharedWaterMat.setParameter('uTime', this.grassTimeUniform.value);
    this.animatedMaterials.push(sharedWaterMat);

    addShaderHooks(sharedWaterMat, {
      vsDecl: `
        attribute vec2 aWaterUv;
        attribute float aWaterDepth;
        varying vec2 vWaterUv;
        varying float vWaterDepth;
        varying vec3 vWaterWorld;`,
      vsMainEnd: `
        vWaterUv = aWaterUv;
        vWaterDepth = aWaterDepth;
        vWaterWorld = vPositionW;`,
      psDecl: `
        uniform float uTime;
        varying vec2 vWaterUv;
        varying float vWaterDepth;
        varying vec3 vWaterWorld;
        vec3 waterWaveGrad(vec2 uv, float t, float detailFade) {
          vec2 p1 = uv * 0.42 - vec2(t * 1.15, t * 0.14);
          vec2 p2 = vec2(uv.x * 0.78 - uv.y * 0.62, uv.x * 0.62 + uv.y * 0.78) * 0.68 - vec2(t * 0.72, -t * 0.48);
          float w1 = sin(p1.x + sin(p1.y * 1.3) * 0.6);
          float w2 = sin(p2.x * 1.7 + cos(p2.y * 1.4) * 0.5);
          float w3 = (sin(uv.x * 3.1 - t * 2.8 + uv.y * 1.9) * cos(uv.y * 2.7 + t * 2.1)) * detailFade;
          float dx = cos(p1.x) * 0.42 + cos(p2.x * 1.7) * 0.65 + cos(uv.x * 3.1 - t * 2.8 + uv.y * 1.9) * 0.55 * detailFade;
          float dz = cos(p1.y * 1.3) * 0.35 - sin(p2.y * 1.4) * 0.50 - sin(uv.y * 2.7 + t * 2.1) * 0.45 * detailFade;
          return vec3(dx, dz, w1 * 0.45 + w2 * 0.35 + w3 * 0.25);
        }
        float waterFoam(vec2 uv, float depth, float ripple, float t, float detailFade) {
          vec2 flow = uv - vec2(t * 1.05, 0.0);
          float shoreBand = smoothstep(0.015, 0.085, depth) * (1.0 - smoothstep(0.095, 0.32, depth));
          float foamFleck = sin(flow.x * 2.1 + ripple * 1.8) * sin(flow.x * 0.85 - flow.y * 3.4);
          float shoreFoam = shoreBand * smoothstep(0.16, 0.78, foamFleck + ripple * 0.25) * 0.56;
          float rapidFoam = smoothstep(0.52, 0.92, ripple) * smoothstep(0.12, 0.45, depth) * 0.14 * detailFade;
          return clamp(shoreFoam + rapidFoam, 0.0, 0.72);
        }`,
      albedo: `
        if (vWaterDepth <= 0.0) discard;
        float wFade = 1.0 - smoothstep(0.18, 0.85, length(fwidth(vWaterUv)));
        vec3 wGrad = waterWaveGrad(vWaterUv, uTime, wFade);
        float wRipple = wGrad.z;
        vec3 wNorm = normalize(vec3(-wGrad.x * 0.22, 1.0, -wGrad.y * 0.22));
        vec3 wView = normalize(view_position - vWaterWorld);
        float wNoV = clamp(abs(dot(wNorm, wView)), 0.0, 1.0);
        float wFresnel = 0.0204 + 0.9796 * pow(1.0 - wNoV, 5.0);

        // Beer-Lambert depth absorption: clear olive-amber shallows -> deep emerald-teal channel
        vec3 absorb = exp(-vec3(2.45, 1.12, 1.36) * max(vWaterDepth, 0.0));
        vec3 shallowTint = vec3(0.145, 0.122, 0.064);
        vec3 deepTint = vec3(0.014, 0.058, 0.056);
        vec3 bodyCol = mix(deepTint, shallowTint, clamp(absorb.g, 0.0, 1.0));
        bodyCol *= (1.0 + wRipple * 0.09);

        // Schlick Fresnel sky reflection + sun specular glint
        vec3 reflDir = reflect(-wView, wNorm);
        vec3 skyRefl = mix(vec3(0.46, 0.58, 0.68), vec3(0.16, 0.36, 0.60), clamp(reflDir.y * 1.9 + wRipple * 0.18, 0.0, 1.0));
        vec3 sunDir = normalize(vec3(110.0, 145.0, -85.0));
        vec3 halfVec = normalize(sunDir + wView);
        float sunGlint = pow(max(dot(wNorm, halfVec), 0.0), 150.0) * (0.65 + 0.35 * wFade);
        vec3 waterCol = mix(bodyCol, skyRefl, clamp(wFresnel * 0.72, 0.0, 0.84)) + vec3(1.18, 1.08, 0.90) * sunGlint * 1.05;

        float wFoam = waterFoam(vWaterUv, vWaterDepth, wRipple, uTime, wFade);
        dAlbedo = mix(waterCol, vec3(0.76, 0.80, 0.78), wFoam);`,
      opacity: `
        if (vWaterDepth <= 0.0) discard;
        #ifdef FORWARD_PASS
          float oFade = 1.0 - smoothstep(0.18, 0.85, length(fwidth(vWaterUv)));
          vec3 oGrad = waterWaveGrad(vWaterUv, uTime, oFade);
          vec3 oNorm = normalize(vec3(-oGrad.x * 0.22, 1.0, -oGrad.y * 0.22));
          vec3 oView = normalize(view_position - vWaterWorld);
          float oNoV = clamp(abs(dot(oNorm, oView)), 0.0, 1.0);
          float oFresnel = 0.0204 + 0.9796 * pow(1.0 - oNoV, 5.0);
          float oFoam = waterFoam(vWaterUv, vWaterDepth, oGrad.z, uTime, oFade);
          float wAbsorb = 1.0 - exp(-1.82 * vWaterDepth / max(0.24, oNoV));
          float wBaseAlpha = (1.0 - (1.0 - wAbsorb) * (1.0 - oFresnel)) * smoothstep(0.0, 0.11, vWaterDepth);
          dAlpha = clamp(max(wBaseAlpha, oFoam * 0.92), 0.0, 0.98);
        #else
          dAlpha = clamp(smoothstep(0.0, 0.11, vWaterDepth), 0.0, 1.0);
        #endif`,
      gloss: `
        float gFade = 1.0 - smoothstep(0.18, 0.85, length(fwidth(vWaterUv)));
        vec3 gGrad = waterWaveGrad(vWaterUv, uTime, gFade);
        float gFoam = waterFoam(vWaterUv, vWaterDepth, gGrad.z, uTime, gFade);
        dGlossiness = clamp(0.92 - 0.03 * abs(gGrad.z) - gFoam * 0.48, 0.20, 0.96);`,
    });

    for (const r of this.rivers) {
      const vertCount = (COLS + 1) * ROWS;
      const positions = new Float32Array(vertCount * 3);
      const uvs = new Float32Array(vertCount * 2);
      const depths = new Float32Array(vertCount);
      const indices: number[] = [];

      for (let c = 0; c <= COLS; c++) {
        const x = -TERRAIN_HALF + c * STEP;
        const cz = this.riverCentreZ(r, x);
        const hw = this.riverHalfWidth(r, x) + 4.5;
        const level = this.riverLevelAt(r, x);
        for (let j = 0; j < ROWS; j++) {
          const i = c * ROWS + j;
          const lateral = (2 * j / (ROWS - 1) - 1) * hw;
          const z = cz + lateral;
          positions.set([x, level, z], i * 3);
          uvs.set([x, lateral], i * 2);
          const edgeFade = 1 - smoothstep(0.82, 1, Math.abs(lateral / hw));
          depths[i] = Math.min(level - this.getHeightAt(x, z), 2 * edgeFade - 0.015);
        }
      }
      for (let c = 0; c < COLS; c++) {
        for (let j = 0; j < ROWS - 1; j++) {
          const a = c * ROWS + j;
          const b = a + ROWS;
          const d = a + 1;
          const e = b + 1;
          indices.push(a, d, b, b, d, e);
        }
      }

      const geo = new Geo(Array.from(positions), [], [], indices);
      geo.setAttribute('aWaterUv', uvs, 2, 'ATTR7');
      geo.setAttribute('aWaterDepth', depths, 1, 'ATTR8');
      geo.computeNormals();

      const mesh = meshNode(geo, sharedWaterMat, this.root, { name: 'river_water', castShadows: false, receiveShadows: true });
      mesh.render!.meshInstances[0].drawOrder = 2;
      mesh.render!.meshInstances[0].cull = false;
    }

    // Shallow Fordable Central Highland Basin Lake
    const lakeGeo = circle(HIGHLAND_LAKE.radius + 3.5, 44).rotateX(-Math.PI / 2);
    const lPos = lakeGeo.positions;
    const lCount = lakeGeo.vertexCount;
    const lUvs = new Float32Array(lCount * 2);
    const lDepths = new Float32Array(lCount);
    for (let i = 0; i < lCount; i++) {
      const lx = lPos[i * 3];
      const lz = lPos[i * 3 + 2];
      const wx = HIGHLAND_LAKE.x + lx;
      const wz = HIGHLAND_LAKE.z + lz;
      lPos[i * 3] = wx;
      lPos[i * 3 + 1] = this.highlandLakeLevel;
      lPos[i * 3 + 2] = wz;
      lUvs[i * 2] = wx;
      lUvs[i * 2 + 1] = wz;
      const radialFade = 1 - smoothstep(HIGHLAND_LAKE.radius * 0.85, HIGHLAND_LAKE.radius + 3.5, Math.hypot(lx, lz));
      lDepths[i] = Math.min(this.highlandLakeLevel - this.getHeightAt(wx, wz), 2 * radialFade - 0.015);
    }
    lakeGeo.setAttribute('aWaterUv', lUvs, 2, 'ATTR7');
    lakeGeo.setAttribute('aWaterDepth', lDepths, 1, 'ATTR8');
    lakeGeo.computeNormals();
    const lakeMesh = meshNode(lakeGeo, sharedWaterMat, this.root, { name: 'highland_lake_water', castShadows: false, receiveShadows: true });
    lakeMesh.render!.meshInstances[0].drawOrder = 2;
    lakeMesh.render!.meshInstances[0].cull = false;
  }

  /** Applies height-weighted canopy wind sway & leaf subsurface translucency to foliage materials. */
  private makeAnimatedFoliageMaterial(src: StandardMaterial, localYOffset: number, localScaleY: number): StandardMaterial {
    const mat = cloneStandardMaterial(src);
    mat.setParameter('uTime', this.grassTimeUniform.value);
    this.animatedMaterials.push(mat);
    const invScale = 1 / Math.max(0.01, localScaleY);
    addShaderHooks(mat, {
      vsDecl: `
        uniform float uTime;
        varying float vLeafHeight;`,
      vsLocalPosition: `
        vec3 treeWorld = getModelMatrix()[3].xyz;
        float treeH = clamp((${localYOffset.toFixed(3)} + vertex_position.y * ${localScaleY.toFixed(4)}) / 12.0, 0.0, 1.0);
        float canopyW = pow(treeH, 1.6);
        float gustA = sin(uTime * 1.45 + treeWorld.x * 0.055 + treeWorld.z * 0.042);
        float gustB = cos(uTime * 2.65 + treeWorld.x * 0.11 - treeWorld.z * 0.09 + vertex_position.x * 3.1);
        float flutter = sin(uTime * 5.2 + vertex_position.x * 9.0 + vertex_position.z * 8.5 + treeWorld.x * 0.3) * 0.045;
        float swayM = (gustA * 0.18 + gustB * 0.065 + flutter) * canopyW;
        localPos.x += swayM * ${invScale.toFixed(5)};
        localPos.z += (swayM * 0.58 + gustB * 0.04 * canopyW) * ${invScale.toFixed(5)};`,
      vsMainEnd: `
        vLeafHeight = clamp((${localYOffset.toFixed(3)} + vertex_position.y * ${localScaleY.toFixed(4)}) / 14.0, 0.0, 1.0);`,
      psDecl: `
        varying float vLeafHeight;`,
      albedo: `
        vec3 leafView = normalize(view_position - vPositionW);
        vec3 leafSun = normalize(vec3(110.0, 145.0, -85.0));
        float leafSSS = pow(clamp(dot(leafView, -leafSun), 0.0, 1.0), 3.0) * (0.35 + 0.65 * vLeafHeight);
        dAlbedo = clamp(dAlbedo + vec3(0.22, 0.30, 0.08) * leafSSS * 0.72, vec3(0.0), vec3(1.0));`,
    });
    return mat;
  }

  private isDescendantOf(node: Entity, ancestor: Entity): boolean {
    let cur = node.parent;
    while (cur) {
      if (cur === ancestor) return true;
      cur = cur.parent;
    }
    return false;
  }

  private addBatchedStaticModel(
    template: Entity,
    worldMatrices: readonly Mat4[],
    castShadow: boolean,
    colliders: readonly ObstacleCollider[],
    skipSubtree?: Entity,
    animateFoliage = false
  ): void {
    if (worldMatrices.length === 0) return;
    const invRoot = new Mat4().copy(template.getWorldTransform()).invert();
    const localMat = new Mat4();
    const finalMat = new Mat4();
    const parts: { mesh: InstancedMesh; local: Mat4 }[] = [];

    template.forEach((rawObj) => {
      const obj = rawObj as Entity;
      if (skipSubtree && (obj === skipSubtree || this.isDescendantOf(obj, skipSubtree))) return;
      for (const mi of obj.render?.meshInstances ?? []) {
        if (!mi.mesh || !mi.material) continue;
        localMat.mul2(invRoot, obj.getWorldTransform());
        let mat = mi.material;
        if (animateFoliage && mat instanceof StandardMaterial) {
          const isLeaves = mat.alphaTest > 0 || obj.name.toLowerCase().includes('leaves') || mat.name.toLowerCase().includes('leaves');
          if (isLeaves) {
            const d = localMat.data;
            const localScaleY = Math.hypot(d[4], d[5], d[6]);
            const localYOffset = d[13];
            mat = this.makeAnimatedFoliageMaterial(mat, localYOffset, localScaleY);
          }
        }
        const inst = new InstancedMesh(mi.mesh, mat, worldMatrices.length, {
          parent: this.root, castShadows: castShadow, receiveShadows: true,
        });
        for (let i = 0; i < worldMatrices.length; i++) {
          finalMat.mul2(worldMatrices[i], localMat);
          inst.setMatrixAt(i, finalMat);
        }
        inst.update();
        parts.push({ mesh: inst, local: localMat.clone() });
      }
    });
    for (let i = 0; i < colliders.length; i++) {
      this.addObstacle(colliders[i]);
      this.propBatchSlots.set(colliders[i], { index: i, world: worldMatrices[i], parts });
    }
  }

  private isClearForScatter(x: number, z: number, clearance: number): boolean {
    if (Math.abs(x) > this.worldHalfSize - 28 || Math.abs(z) > this.worldHalfSize - 28) return false;
    // Keep both military base plateaus, energy domes, and paved fighter runways 100% clear
    if (Math.hypot(x, z - BASE_BLUE_Z) < 148) return false;
    if (Math.hypot(x, z - BASE_RED_Z) < 148) return false;
    if (this.baseAndRunwayFlattenWeight(x, z) > 0.03) return false;
    // Keep roads clear
    if (this.getRoadFactorAt(x, z) > 0.32) return false;
    // Keep out of the rivers
    if (this.getWaterDepthAt(x, z) > 0.02) return false;
    // Keep landmark pads clear
    for (let i = 0; i < this.pads.length; i++) {
      const pad = this.pads[i];
      if (Math.hypot(x - pad.x, z - pad.z) < pad.innerRadius + 5) return false;
    }
    // Spatial hash query for existing nearby obstacles
    const padR = clearance * 0.45;
    const minCx = clamp(Math.floor((x - padR - OBS_GRID_MIN) / OBS_CELL_SIZE), 0, OBS_GRID_DIM - 1);
    const maxCx = clamp(Math.floor((x + padR - OBS_GRID_MIN) / OBS_CELL_SIZE), 0, OBS_GRID_DIM - 1);
    const minCz = clamp(Math.floor((z - padR - OBS_GRID_MIN) / OBS_CELL_SIZE), 0, OBS_GRID_DIM - 1);
    const maxCz = clamp(Math.floor((z + padR - OBS_GRID_MIN) / OBS_CELL_SIZE), 0, OBS_GRID_DIM - 1);
    const stamp = this.nextVisitStamp();
    for (let cz = minCz; cz <= maxCz; cz++) {
      const row = cz * OBS_GRID_DIM;
      for (let cx = minCx; cx <= maxCx; cx++) {
        const cell = this.obsGrid[row + cx];
        for (let k = 0; k < cell.length; k++) {
          const obs = cell[k];
          if (obs._gridStamp === stamp) continue;
          obs._gridStamp = stamp;
          const minD = obs.radius + padR;
          const dx = x - obs.x;
          const dz = z - obs.z;
          if (dx * dx + dz * dz < minD * minD) return false;
        }
      }
    }
    return true;
  }

  /**
   * Builds 6,200 GPU-instanced 4-blade grass clumps in a single draw call with layered
   * wind gusts, high-frequency tip flutter, vehicle push-away bending, and backlit SSS.
   */
  private buildInstancedSteppeGrass(): void {
    const bladeCount = 4, positions: number[] = [], normals: number[] = [], colors: number[] = [];
    const rootCol = linearColor('#2d381d'), tipCol = linearColor('#778348');
    for (let b = 0; b < bladeCount; b++) {
      const ang = b / bladeCount * Math.PI * 2 + b * 0.43;
      const lean = 0.09 + (b % 3) * 0.055, h = 0.24 + (b % 4) * 0.065, hw = 0.024;
      const cosA = Math.cos(ang), sinA = Math.sin(ang), offX = cosA * 0.06, offZ = sinA * 0.06;
      const lx = offX - sinA * hw, lz = offZ + cosA * hw;
      const rx = offX + sinA * hw, rz = offZ - cosA * hw;
      const tx = offX + cosA * lean, tz = offZ + sinA * lean;
      positions.push(lx, 0, lz, rx, 0, rz, tx, h, tz);
      normals.push(0, 1, 0, 0, 1, 0, 0, 1, 0);
      colors.push(rootCol.r, rootCol.g, rootCol.b, 1, rootCol.r, rootCol.g, rootCol.b, 1, tipCol.r, tipCol.g, tipCol.b, 1);
    }
    const tuftGeo = new Geo(positions, normals);
    tuftGeo.colors = colors;
    const tuftMat = standard({ vertexColors: true, doubleSided: true, roughness: 0.86, metalness: 0.0 });
    enableInstanceColor(tuftMat);
    tuftMat.setParameter('uTime', 0);
    tuftMat.setParameter('uPlayerPos', this.playerPosUniform);
    this.animatedMaterials.push(tuftMat);
    this.grassMat = tuftMat;
    addShaderHooks(tuftMat, {
      vsDecl: `
        uniform float uTime;
        uniform vec3 uPlayerPos;
        varying float vGrassH;`,
      vsLocalPosition: `
        mat4 gModel = getModelMatrix();
        vec3 instWorld = gModel[3].xyz;
        float gH = clamp(vertex_position.y / 0.44, 0.0, 1.0);
        float swayW = pow(gH, 1.5);
        float gustMain = sin(uTime * 1.85 + instWorld.x * 0.11 + instWorld.z * 0.085);
        float gustCross = cos(uTime * 3.1 + instWorld.x * 0.21 - instWorld.z * 0.18);
        float tipFlutter = sin(uTime * 6.4 + instWorld.x * 1.3 + vertex_position.x * 18.0) * 0.018;
        float windX = (gustMain * 0.075 + gustCross * 0.025 + tipFlutter) * swayW;
        float windZ = (gustMain * 0.042 - gustCross * 0.022 + tipFlutter * 0.7) * swayW;
        localPos.x += windX;
        localPos.z += windZ;

        // GPU vehicle push-away grass bending
        vec2 toTuft = instWorld.xz - uPlayerPos.xz;
        float pDist = length(toTuft);
        float pVert = 1.0 - smoothstep(1.8, 4.8, abs(instWorld.y - uPlayerPos.y));
        float push = (1.0 - smoothstep(1.0, 4.6, pDist)) * pVert;
        if (push > 0.001) {
          vec2 pushDir = pDist > 0.001 ? toTuft / pDist : vec2(1.0, 0.0);
          float sx2 = max(dot(gModel[0].xz, gModel[0].xz), 0.01);
          float sz2 = max(dot(gModel[2].xz, gModel[2].xz), 0.01);
          vec2 localPush = vec2(dot(pushDir, gModel[0].xz) / sx2, dot(pushDir, gModel[2].xz) / sz2);
          localPos.xz += localPush * push * swayW * 0.34;
          localPos.y *= (1.0 - 0.58 * push * swayW);
        }`,
      vsMainEnd: `
        vGrassH = clamp(vertex_position.y / 0.44, 0.0, 1.0);`,
      psDecl: `
        varying float vGrassH;`,
      albedo: `
        vec3 gView = normalize(view_position - vPositionW);
        vec3 gSun = normalize(vec3(110.0, 145.0, -85.0));
        float gSSS = pow(clamp(dot(gView, -gSun), 0.0, 1.0), 3.0) * smoothstep(0.12, 0.95, vGrassH);
        dAlbedo = clamp(dAlbedo + vec3(0.28, 0.34, 0.09) * gSSS * 0.85, vec3(0.0), vec3(1.0));`,
    });
    const inst = new InstancedMesh(tuftGeo, tuftMat, World.GRASS_CAPACITY, {
      name: 'steppe_grass_instanced', parent: this.root, color: true, castShadows: false, receiveShadows: false,
    });
    inst.count = 0;
    inst.update();
    this.grassMesh = inst;
  }

  /** Deterministic tuft candidates for one 40 m chunk; null when the chunk is bare. */
  private computeGrassChunk(
    cx: number,
    cz: number
  ): { mats: Float32Array; cols: Float32Array; count: number } | null {
    const CH = World.GRASS_CHUNK;
    const x0 = cx * CH;
    const z0 = cz * CH;
    const maxTufts = 90;
    const bound = this.worldHalfSize - 25;
    const mats = new Float32Array(maxTufts * 16);
    const cols = new Float32Array(maxTufts * 3);
    const dummy = new Entity();
    let count = 0;

    for (let i = 0; i < 240 && count < maxTufts; i++) {
      const gx = x0 + hash2(cx * 12.9898 + i * 0.731, cz * 78.233) * CH;
      const gz = z0 + hash2(cx * 39.346 + i * 1.913, cz * 11.135 + i * 0.377) * CH;
      if (Math.abs(gx) > bound || Math.abs(gz) > bound) continue;
      if (this.baseAndRunwayFlattenWeight(gx, gz) > 0.15) continue;
      if (this.getRoadFactorAt(gx, gz) > 0.22) continue;
      if (valueNoise(gx * 0.07 + 4.2, gz * 0.07 - 2.9) < 0.34) continue;
      if (this.getWaterDepthAt(gx, gz) > 0.02) continue;

      let insidePad = false;
      for (let p = 0; p < this.pads.length; p++) {
        const pad = this.pads[p];
        if (Math.hypot(gx - pad.x, gz - pad.z) < pad.innerRadius + 1.5) {
          insidePad = true;
          break;
        }
      }
      if (insidePad) continue;

      const gy = this.getHeightAt(gx, gz);
      if (gy > 32) continue;
      const n = this.getNormalAt(gx, gz, this._rayNorm);
      if (n.y < 0.84) continue;

      const sc = 0.75 + hash2(cx * 3.1 + i * 7.7, cz * 5.3 + i * 2.9) * 0.72;
      dummy.setLocalPosition(gx, gy - 0.015, gz);
      setLocalEulerRad(dummy, 0, hash2(cx * 9.7 + i, cz * 4.1 + i * 3.3) * Math.PI * 2, 0);
      dummy.setLocalScale(sc, sc, sc);
      const e = dummy.getWorldTransform().data;
      for (let j = 0; j < 16; j++) mats[count * 16 + j] = e[j];

      const dry = valueNoise(gx * 0.055 + 11.3, gz * 0.055 + 11.3);
      cols[count * 3] = lerp(0.82, 1.12, dry);
      cols[count * 3 + 1] = lerp(0.92, 1.00, dry);
      cols[count * 3 + 2] = lerp(0.74, 0.80, dry);
      count++;
    }

    if (count === 0) return null;
    return {
      mats: mats.slice(0, count * 16),
      cols: cols.slice(0, count * 3),
      count,
    };
  }

  /** Refill the single grass InstancedMesh from cached chunks in view. */
  private rebuildGrassInstances(): void {
    const inst = this.grassMesh;
    if (!inst) return;
    const stride = this.grassDensity >= 0.99 ? 1 : Math.max(1, Math.round(1 / this.grassDensity));
    const data = inst.data, instanceStride = inst.stride;
    let out = 0;
    const cap = World.GRASS_CAPACITY;

    for (const k of this.grassNeeded) {
      const ch = this.grassChunks.get(k);
      if (ch !== undefined) {
        // Touch for LRU recency
        this.grassChunks.delete(k);
        this.grassChunks.set(k, ch);
      }
      if (!ch) continue;
      for (let i = 0; i < ch.count && out < cap; i += stride) {
        const so = i * 16, dof = out * instanceStride;
        for (let j = 0; j < 16; j++) data[dof + j] = ch.mats[so + j];
        data[dof + 16] = ch.cols[i * 3];
        data[dof + 17] = ch.cols[i * 3 + 1];
        data[dof + 18] = ch.cols[i * 3 + 2];
        data[dof + 19] = 1;
        out++;
      }
      if (out >= cap) break;
    }

    inst.count = out;
    inst.markDirty();
    inst.update();
  }

  /** Camera-following grass streaming: one new chunk computed per frame max. */
  private updateGrass(focusX: number, focusZ: number): void {
    const inst = this.grassMesh;
    if (!inst) return;

    const CH = World.GRASS_CHUNK;
    const ccx = Math.floor(focusX / CH);
    const ccz = Math.floor(focusZ / CH);
    const cellKey = (ccx + 512) * 2048 + (ccz + 512);
    if (cellKey !== this._grassCellKey) {
      this._grassCellKey = cellKey;
      this.grassNeeded.clear();
      const reach = World.GRASS_VIEW + CH * 0.75;
      const reachSq = reach * reach;
      for (let dx = -5; dx <= 5; dx++) {
        for (let dz = -5; dz <= 5; dz++) {
          const cx = ccx + dx;
          const cz = ccz + dz;
          const mx = (cx + 0.5) * CH - focusX;
          const mz = (cz + 0.5) * CH - focusZ;
          if (mx * mx + mz * mz > reachSq) continue;
          this.grassNeeded.add((cx + 256) * 512 + (cz + 256));
        }
      }
      this.grassComputeQueue.length = 0;
      this.grassDirty = true;
    }

    if (this.grassComputeQueue.length === 0) {
      if (this.grassDirty) {
        const pending: { k: number; d: number }[] = [];
        for (const k of this.grassNeeded) {
          if (this.grassChunks.has(k)) continue;
          const cx = Math.floor(k / 512) - 256;
          const cz = (k % 512) - 256;
          const mx = (cx + 0.5) * CH - focusX;
          const mz = (cz + 0.5) * CH - focusZ;
          pending.push({ k, d: mx * mx + mz * mz });
        }
        if (pending.length > 0) {
          pending.sort((a, b) => a.d - b.d);
          this.grassComputeQueue = pending.map((p) => p.k);
        }
      }
    }

    if (this.grassComputeQueue.length > 0) {
      const k = this.grassComputeQueue.shift()!;
      const cx = Math.floor(k / 512) - 256;
      const cz = (k % 512) - 256;
      this.grassChunks.set(k, this.computeGrassChunk(cx, cz));
      if (this.grassChunks.size > World.GRASS_CACHE_MAX) {
        for (const oldKey of this.grassChunks.keys()) {
          if (!this.grassNeeded.has(oldKey)) {
            this.grassChunks.delete(oldKey);
            break;
          }
        }
      }
      this.grassDirty = true;
    }

    if (this.grassDirty) {
      this.rebuildGrassInstances();
      this.grassDirty = false;
    }
  }

  public damageObstacle(obstacle: ObstacleCollider, amount: number, dirX = 0, dirZ = 0): boolean {
    if (obstacle.destroyed || !obstacle.destructible || amount <= 0) return false;
    obstacle.damage = (obstacle.damage ?? 0) + amount;
    const durability = obstacle.lightCover && obstacle.kind === 'barrier' ? 24 : PROP_DURABILITY[obstacle.kind];
    if (obstacle.damage < durability) return false;
    obstacle.destroyed = true;
    const batch = this.propBatchSlots.get(obstacle);
    const mesh = obstacle.mesh ?? (batch ? new Entity() : null);
    if (mesh) {
      if (batch) {
        const p = new Vec3(), q = new Quat(), s = new Vec3();
        decomposeMat(batch.world, p, q, s);
        mesh.setLocalPosition(p);
        mesh.setLocalRotation(q);
        mesh.setLocalScale(s);
      }
      const axis = dirX * dirX + dirZ * dirZ > 0.001
        ? new Vec3(dirZ, 0, -dirX).normalize()
        : new Vec3(1, 0, 0);
      const collapse = !obstacle.lightCover;
      this.fallingProps.push({
        mesh,
        axis,
        angle: 0,
        angVel: collapse ? 0.1 : obstacle.kind === 'tree' ? 1.35 : 3.2,
        maxAngle: collapse ? 0.3 : Math.PI * 0.48,
        sinkY: collapse ? Math.min(0.6, obstacle.height * 0.1) : obstacle.kind === 'crates' ? 0.55 : 0.05,
        startScaleY: mesh.getLocalScale().y,
        collapse,
        obstacle,
        batch,
      });
    }
    this.onObstacleDestroyed?.(obstacle);
    return true;
  }

  public blastObstacles(x: number, y: number, z: number, radius: number, amount: number): void {
    if (radius <= 0 || amount <= 0) return;
    const minCx = clamp(Math.floor((x - radius - OBS_GRID_MIN) / OBS_CELL_SIZE), 0, OBS_GRID_DIM - 1);
    const maxCx = clamp(Math.floor((x + radius - OBS_GRID_MIN) / OBS_CELL_SIZE), 0, OBS_GRID_DIM - 1);
    const minCz = clamp(Math.floor((z - radius - OBS_GRID_MIN) / OBS_CELL_SIZE), 0, OBS_GRID_DIM - 1);
    const maxCz = clamp(Math.floor((z + radius - OBS_GRID_MIN) / OBS_CELL_SIZE), 0, OBS_GRID_DIM - 1);
    const stamp = this.nextVisitStamp();

    for (let cz = minCz; cz <= maxCz; cz++) {
      const row = cz * OBS_GRID_DIM;
      for (let cx = minCx; cx <= maxCx; cx++) {
        const cell = this.obsGrid[row + cx];
        for (let k = 0; k < cell.length; k++) {
          const o = cell[k];
          if (o._gridStamp === stamp) continue;
          o._gridStamp = stamp;
          if (o.destroyed || !o.destructible) continue;
          const dx = o.x - x, dz = o.z - z;
          const edge = Math.max(0, Math.hypot(dx, dz) - o.radius);
          const dy = Math.max(o.y - y, y - o.y - o.height, 0);
          const dist = Math.hypot(edge, dy);
          if (dist < radius) this.damageObstacle(o, amount * (1 - dist / radius), dx, dz);
        }
      }
    }
  }

  private scatterRubble(o: ObstacleCollider): void {
    const capacity = 800;
    if (!this.rubble) {
      const material = standard({ roughness: 0.94 });
      enableInstanceColor(material);
      this.rubble = new InstancedMesh(dodecahedron(1, 0), material, capacity, {
        name: 'scenery_rubble', parent: this.root, color: true, castShadows: false, receiveShadows: true,
      });
      this.rubble.count = 0;
    }
    const count = Math.min(18, 5 + Math.ceil(o.radius));
    for (let i = 0; i < count; i++) {
      const a = i * 2.39996 + o.x;
      const r = o.radius * Math.sqrt((i + 0.5) / count) * 0.97;
      const x = o.x + Math.sin(a) * r, z = o.z + Math.cos(a) * r;
      const size = Math.min(1.6, o.radius * 0.38) * (0.63 + 0.75 * hash2(i, o.x));
      const shade = 0.39 + hash2(i, o.z) * 0.16;
      const matrix = composeMat(new Mat4(), new Vec3(x, this.getHeightAt(x, z) + size * 0.17, z),
        quatFromEuler(new Quat(), i * 1.7, a, i * 0.54), new Vec3(size, size * 0.58, size * 0.83));
      this.rubble.setMatrixAt(this.rubbleIndex, matrix);
      this.rubble.setColorAt(this.rubbleIndex, shade, shade * 0.92, shade * 0.79);
      this.rubbleIndex = (this.rubbleIndex + 1) % capacity;
    }
    this.rubble.count = Math.min(capacity, this.rubble.count + count);
    this.rubble.update();
  }

  /** Dev/bench counter: total raycastWorld calls (reset via bench tooling). */
  public raycastCount = 0;

  public raycastWorld(origin: Vec3, dir: Vec3, maxDist: number): WorldRayHit | null {
    this.raycastCount++;
    let bestDist = maxDist;
    let hitKind: 'terrain' | 'obstacle' | null = null;
    let hitObs: ObstacleCollider | undefined;
    const hitPoint = this._rayPt;
    const hitNormal = this._rayNorm.set(0, 1, 0);

    const dx = dir.x;
    const dy = dir.y;
    const dz = dir.z;
    const horizLenSq = dx * dx + dz * dz;

    // 1. 2D Amanatides-Woo DDA traversal over the 64m obstacle spatial hash grid
    const stamp = this.nextVisitStamp();
    const testCell = (cell: readonly IndexedObstacle[]) => {
      for (let i = 0; i < cell.length; i++) {
        const obs = cell[i];
        if (obs._gridStamp === stamp) continue;
        obs._gridStamp = stamp;
        if (obs.destroyed) continue;
        const ox = origin.x - obs.x;
        const oz = origin.z - obs.z;
        const c = ox * ox + oz * oz - obs.radius * obs.radius;
        let first = 0, last = bestDist;
        if (horizLenSq > 1e-7) {
          const b = ox * dx + oz * dz;
          if (c > 0 && b > 0) continue;
          const disc = b * b - horizLenSq * c;
          if (disc < 0) continue;
          const root = Math.sqrt(disc);
          first = (-b - root) / horizLenSq;
          last = (-b + root) / horizLenSq;
        } else if (c > 0) continue;

        let cap = false;
        if (Math.abs(dy) > 1e-7) {
          const t1 = (obs.y - origin.y) / dy;
          const t2 = (obs.y + obs.height - origin.y) / dy;
          const enter = Math.min(t1, t2);
          if (enter > first) { first = enter; cap = true; }
          last = Math.min(last, Math.max(t1, t2));
        } else if (origin.y < obs.y || origin.y > obs.y + obs.height) continue;

        const t = Math.max(0, first);
        if (t > last || t >= bestDist) continue;
        bestDist = t;
        hitKind = 'obstacle';
        hitObs = obs;
        hitPoint.set(origin.x + dx * t, origin.y + dy * t, origin.z + dz * t);
        if (t === 0) negate(hitNormal.copy(dir));
        else if (cap) hitNormal.set(0, -Math.sign(dy), 0);
        else hitNormal.set(hitPoint.x - obs.x, 0, hitPoint.z - obs.z).normalize();
      }
    };

    if (horizLenSq <= 1e-7) {
      if (origin.x >= OBS_GRID_MIN && origin.x < OBS_GRID_MAX && origin.z >= OBS_GRID_MIN && origin.z < OBS_GRID_MAX) {
        const cx = Math.floor((origin.x - OBS_GRID_MIN) / OBS_CELL_SIZE);
        const cz = Math.floor((origin.z - OBS_GRID_MIN) / OBS_CELL_SIZE);
        testCell(this.obsGrid[cz * OBS_GRID_DIM + cx]);
      }
    } else {
      // Clip ray against 2D grid bounds
      let tEnter = 0;
      let tExit = bestDist;
      let enters = true;
      if (Math.abs(dx) > 1e-9) {
        const invX = 1 / dx;
        let tx0 = (OBS_GRID_MIN - origin.x) * invX;
        let tx1 = (OBS_GRID_MAX - origin.x) * invX;
        if (tx0 > tx1) { const tmp = tx0; tx0 = tx1; tx1 = tmp; }
        if (tx0 > tEnter) tEnter = tx0;
        if (tx1 < tExit) tExit = tx1;
        if (tEnter > tExit) enters = false;
      } else if (origin.x < OBS_GRID_MIN || origin.x >= OBS_GRID_MAX) {
        enters = false;
      }
      if (enters) {
        if (Math.abs(dz) > 1e-9) {
          const invZ = 1 / dz;
          let tz0 = (OBS_GRID_MIN - origin.z) * invZ;
          let tz1 = (OBS_GRID_MAX - origin.z) * invZ;
          if (tz0 > tz1) { const tmp = tz0; tz0 = tz1; tz1 = tmp; }
          if (tz0 > tEnter) tEnter = tz0;
          if (tz1 < tExit) tExit = tz1;
          if (tEnter > tExit) enters = false;
        } else if (origin.z < OBS_GRID_MIN || origin.z >= OBS_GRID_MAX) {
          enters = false;
        }
      }

      if (enters) {
        const sx = origin.x + dx * tEnter;
        const sz = origin.z + dz * tEnter;
        let cx = clamp(Math.floor((sx - OBS_GRID_MIN) / OBS_CELL_SIZE), 0, OBS_GRID_DIM - 1);
        let cz = clamp(Math.floor((sz - OBS_GRID_MIN) / OBS_CELL_SIZE), 0, OBS_GRID_DIM - 1);
        const stepX = dx > 1e-9 ? 1 : dx < -1e-9 ? -1 : 0;
        const stepZ = dz > 1e-9 ? 1 : dz < -1e-9 ? -1 : 0;
        const tDeltaX = stepX !== 0 ? Math.abs(OBS_CELL_SIZE / dx) : Infinity;
        const tDeltaZ = stepZ !== 0 ? Math.abs(OBS_CELL_SIZE / dz) : Infinity;
        let tMaxX = stepX !== 0 ? (OBS_GRID_MIN + (stepX > 0 ? cx + 1 : cx) * OBS_CELL_SIZE - origin.x) / dx : Infinity;
        let tMaxZ = stepZ !== 0 ? (OBS_GRID_MIN + (stepZ > 0 ? cz + 1 : cz) * OBS_CELL_SIZE - origin.z) / dz : Infinity;

        while (cx >= 0 && cx < OBS_GRID_DIM && cz >= 0 && cz < OBS_GRID_DIM) {
          const cell = this.obsGrid[cz * OBS_GRID_DIM + cx];
          if (cell.length > 0) testCell(cell);
          const nextT = tMaxX < tMaxZ ? tMaxX : tMaxZ;
          if (nextT > bestDist || nextT > tExit) break;
          if (tMaxX < tMaxZ) {
            tMaxX += tDeltaX;
            cx += stepX;
          } else {
            tMaxZ += tDeltaZ;
            cz += stepZ;
          }
        }
      }
    }

    // 2. Adaptive heightfield march + 5-step binary refinement (O(1) heightGrid lookups)
    let prevT = 0;
    let t = 3.8;
    while (prevT < bestDist) {
      const clampedT = t < bestDist ? t : bestDist;
      const px = origin.x + dx * clampedT;
      const py = origin.y + dy * clampedT;
      const pz = origin.z + dz * clampedT;

      if (py <= this.getHeightAt(px, pz)) {
        let lo = prevT;
        let hi = clampedT;
        for (let iter = 0; iter < 5; iter++) {
          const mid = 0.5 * (lo + hi);
          if (origin.y + dy * mid <= this.getHeightAt(origin.x + dx * mid, origin.z + dz * mid)) {
            hi = mid;
          } else {
            lo = mid;
          }
        }
        if (hi <= bestDist) {
          bestDist = hi;
          hitKind = 'terrain';
          hitObs = undefined;
          hitPoint.set(origin.x + dx * hi, origin.y + dy * hi, origin.z + dz * hi);
          hitPoint.y = this.getHeightAt(hitPoint.x, hitPoint.z);
          this.getNormalAt(hitPoint.x, hitPoint.z, hitNormal);
        }
        break;
      }

      prevT = clampedT;
      t += Math.min(8.0, 3.8 + clampedT * 0.015);
    }

    if (!hitKind) return null;

    this._rayHitResult.point.copy(hitPoint);
    this._rayHitResult.normal.copy(hitNormal);
    this._rayHitResult.distance = bestDist;
    this._rayHitResult.hitKind = hitKind;
    this._rayHitResult.obstacle = hitObs;
    return this._rayHitResult;
  }

  public getSafeSpawnPoint(
    preferRadiusMin: number,
    preferRadiusMax: number,
    avoidPoints: readonly Vec3[],
    center?: { x: number; z: number }
  ): Vec3 {
    const cx0 = center?.x ?? 0;
    const cz0 = center?.z ?? 0;
    const best = new Vec3(cx0, 0, cz0);
    let bestScore = -Infinity;

    for (let attempt = 0; attempt < 42; attempt++) {
      const ang = Math.random() * Math.PI * 2;
      const rad = lerp(preferRadiusMin, preferRadiusMax, Math.random());
      const cx = clamp(cx0 + Math.cos(ang) * rad, -this.worldHalfSize + 24, this.worldHalfSize - 24);
      const cz = clamp(cz0 + Math.sin(ang) * rad, -this.worldHalfSize + 24, this.worldHalfSize - 24);

      // Spatial hash query for nearby solid obstacles
      let blocked = false;
      const minCellX = clamp(Math.floor((cx - 5.5 - OBS_GRID_MIN) / OBS_CELL_SIZE), 0, OBS_GRID_DIM - 1);
      const maxCellX = clamp(Math.floor((cx + 5.5 - OBS_GRID_MIN) / OBS_CELL_SIZE), 0, OBS_GRID_DIM - 1);
      const minCellZ = clamp(Math.floor((cz - 5.5 - OBS_GRID_MIN) / OBS_CELL_SIZE), 0, OBS_GRID_DIM - 1);
      const maxCellZ = clamp(Math.floor((cz + 5.5 - OBS_GRID_MIN) / OBS_CELL_SIZE), 0, OBS_GRID_DIM - 1);
      const stamp = this.nextVisitStamp();
      for (let gcz = minCellZ; gcz <= maxCellZ && !blocked; gcz++) {
        const row = gcz * OBS_GRID_DIM;
        for (let gcx = minCellX; gcx <= maxCellX && !blocked; gcx++) {
          const cell = this.obsGrid[row + gcx];
          for (let k = 0; k < cell.length; k++) {
            const obs = cell[k];
            if (obs._gridStamp === stamp) continue;
            obs._gridStamp = stamp;
            if (obs.destroyed) continue;
            const dSq = (cx - obs.x) * (cx - obs.x) + (cz - obs.z) * (cz - obs.z);
            const need = obs.radius + 5.5;
            if (dSq < need * need) {
              blocked = true;
              break;
            }
          }
        }
      }
      if (blocked) continue;

      // Never spawn in water or on slopes tanks cannot climb
      if (this.getWaterDepthAt(cx, cz) > 0.02) continue;
      const n = this.getNormalAt(cx, cz, this._rayNorm);
      if (n.y < 0.72) continue;

      let minDistToAvoid = 999;
      for (const p of avoidPoints) {
        const d = Math.hypot(cx - p.x, cz - p.z);
        if (d < minDistToAvoid) minDistToAvoid = d;
      }

      if (minDistToAvoid > bestScore) {
        bestScore = minDistToAvoid;
        best.set(cx, this.getHeightAt(cx, cz), cz);
      }
      if (minDistToAvoid > 165) break;
    }

    best.y = this.getHeightAt(best.x, best.z);
    return best;
  }

  public update(dt: number, shadowFocusPos: Vec3, grassFocusPos?: Vec3): void {
    this.elapsedTime += dt;
    this.grassTimeUniform.value = this.elapsedTime;
    for (let i = 0; i < this.animatedMaterials.length; i++) {
      this.animatedMaterials[i].setParameter('uTime', this.elapsedTime);
    }
    for (let i = 0; i < this.baseRadarDishes.length; i++) {
      setLocalEulerRad(this.baseRadarDishes[i], 0, this.elapsedTime * 1.15 + i * Math.PI, 0);
    }
    if (this.grassMat) {
      this.playerPosUniform[0] = shadowFocusPos.x;
      this.playerPosUniform[1] = shadowFocusPos.y;
      this.playerPosUniform[2] = shadowFocusPos.z;
      this.grassMat.setParameter('uPlayerPos', this.playerPosUniform);
    }
    this.updateGrass((grassFocusPos ?? shadowFocusPos).x, (grassFocusPos ?? shadowFocusPos).z);

    // Only update sun shadow frustum when player moves onto a new 3m cell
    const snap = 3.0;
    const fx = Math.round(shadowFocusPos.x / snap) * snap;
    const fz = Math.round(shadowFocusPos.z / snap) * snap;
    if (fx !== this.lastShadowSnapX || fz !== this.lastShadowSnapZ) {
      this.lastShadowSnapX = fx;
      this.lastShadowSnapZ = fz;
      const fy = this.getHeightAt(fx, fz);
      this.sunLight.setPosition(fx + 110, fy + 145, fz - 85);
    }

    // Animate toppling trees / crushed crates / collapsing structures
    for (let i = this.fallingProps.length - 1; i >= 0; i--) {
      const fp = this.fallingProps[i];
      fp.angVel += 4.2 * dt;
      const step = Math.min(fp.angVel * dt, fp.maxAngle - fp.angle);
      fp.angle += step;
      fp.mesh.setRotation(quatFromAxisAngle(this._fallQuat, fp.axis, step).mul(fp.mesh.getRotation()));
      const position = fp.mesh.getLocalPosition();
      fp.mesh.setLocalPosition(position.x, position.y - fp.sinkY * (step / fp.maxAngle), position.z);
      if (fp.collapse) {
        const scale = fp.mesh.getLocalScale();
        fp.mesh.setLocalScale(scale.x, fp.startScaleY * (1 - 0.91 * fp.angle / fp.maxAngle), scale.z);
      }
      if (fp.batch) {
        for (const { mesh, local } of fp.batch.parts) {
          this.propInstanceMatrix.mul2(fp.mesh.getWorldTransform(), local);
          mesh.setMatrixAt(fp.batch.index, this.propInstanceMatrix);
          this.dirtyPropBatches.add(mesh);
        }
      }
      if (fp.angle >= fp.maxAngle - 0.001) {
        if (fp.collapse) this.scatterRubble(fp.obstacle);
        this.fallingProps.splice(i, 1);
      }
    }
    if (this.dirtyPropBatches.size > 0) {
      for (const mesh of this.dirtyPropBatches) mesh.update();
      this.dirtyPropBatches.clear();
    }
  }

  /** River centreline polylines for the tactical radar (built once at load). */
  public getRiverRadarSamples(): { x: number; z: number; halfWidth: number }[][] {
    const out: { x: number; z: number; halfWidth: number }[][] = [];
    for (const r of this.rivers) {
      const line: { x: number; z: number; halfWidth: number }[] = [];
      for (let x = -1640; x <= 1640; x += 32) {
        line.push({ x, z: this.riverCentreZ(r, x), halfWidth: this.riverHalfWidth(r, x) });
      }
      out.push(line);
    }
    return out;
  }

  /** Mound footprints for the tactical radar. */
  public getMoundRadarSamples(): { x: number; z: number; radius: number; height: number }[] {
    return this.mounds.map((m) => ({ x: m.x, z: m.z, radius: m.radius, height: m.height }));
  }

  /** Debug counters for QA probes. */
  public get moundCount(): number {
    return this.mounds.length;
  }
  public get riverCount(): number {
    return this.rivers.length;
  }
  public get grassStats(): { cached: number; needed: number; instances: number } {
    return {
      cached: this.grassChunks.size,
      needed: this.grassNeeded.size,
      instances: this.grassMesh?.count ?? 0,
    };
  }
  public get obstacleCount(): number {
    return this.obstacles.length;
  }

  /**
   * Side of each river centreline a point sits on: -1 south, +1 north,
   * 0 when comfortably outside the corridor. Used for ford telemetry.
   */
  public getRiverSides(x: number, z: number, out: number[]): void {
    out.length = 0;
    for (const r of this.rivers) {
      const lat = z - this.riverCentreZ(r, x);
      if (Math.abs(lat) > this.riverHalfWidth(r, x) + 30) {
        out.push(0);
      } else {
        out.push(lat >= 0 ? 1 : -1);
      }
    }
  }
}
