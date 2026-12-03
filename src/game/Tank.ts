import type { Entity } from 'playcanvas';
import { disposeRig, instantiateTankRig, type InstantiatedTankRig, type LoadedGameAssets } from './AssetLoader';
import { applyMat4, applyQuat, Box3, clamp, damp, degToRad, lerp, Mat4, negate, Quat, quatFromEuler, setLocalEulerRad, transformDirection, Vec3, worldToLocal } from './engine/math';
import { setVisible, userData } from './engine/scene';
import { AIRCRAFT_ROTATION_GAIN } from './types';
import {
  DAMAGE_LAYOUTS,
  FIRE_COOKOFF_PER_S,
  FIRE_COOKOFF_PROPELLANT_PER_S,
  FIRE_DURATION_S,
  FIRE_DPS_HULL,
  FIRE_EXTINGUISH_AT_S,
  FIRE_EXTINGUISH_CHANCE,
  KILL_CREDIT_WINDOW_S,
  MIN_CREW_ALIVE,
  REPAIR_TIME_S,
  CREW_RECOVER_S,
  effectiveArmorMm,
  integrityState,
  isRicochet,
  moduleMaxIntegrity,
  postPenPathMm,
  rayBox,
  type CrewRole,
  type ModuleRuntime,
} from './DamageModel';
import type {
  ModuleHealthState,
  ModuleId,
  ShellHitXRayReport,
  ShellSpec,
  TankEntity,
  TankIntent,
  TankStats,
  Team,
  TerrainQuery,
  VehicleClass,
  WreckKillInfo,
  XRayModuleHitEntry,
  XRaySpallRay,
} from './types';

const NORMAL_SHELLS: readonly [ShellSpec, ShellSpec] = [
  {
    id: 'mbt_apfsds',
    shortCode: 'APFSDS',
    displayName: '120MM APFSDS SABOT',
    muzzleSpeed: 430,
    directDamage: 290,
    splashDamage: 0,
    splashRadius: 0,
    penetrationDepth: 4.5,
    penMm: 600,
    moduleDamage: { slug: 1.2, spall: 0.35, spallCount: 14 },
    spallCount: 12,
    spallWeight: 0.52,
    explosionScale: 0.65,
    tracerColorRGB: [4.2, 6.4, 9.0],
    dispersionRad: 0.0015,
  },
  {
    id: 'mbt_he',
    shortCode: 'HE-FRAG',
    displayName: '120MM HE-FRAG',
    muzzleSpeed: 245,
    directDamage: 225,
    splashDamage: 175,
    splashRadius: 10.5,
    penetrationDepth: 1.75,
    penMm: 60,
    moduleDamage: { slug: 0.8, spall: 0.3, spallCount: 10 },
    spallCount: 16,
    spallWeight: 0.34,
    explosionScale: 1.18,
    tracerColorRGB: [8.5, 4.4, 1.2],
    dispersionRad: 0.003,
  },
];

const HEAVY_SHELLS: readonly [ShellSpec, ShellSpec] = [
  {
    id: 'heavy_apcbc',
    shortCode: '152 APCBC',
    displayName: '152MM HEAVY APCBC',
    muzzleSpeed: 345,
    directDamage: 410,
    splashDamage: 70,
    splashRadius: 3.5,
    penetrationDepth: 4.35,
    penMm: 420,
    moduleDamage: { slug: 1.4, spall: 0.4, spallCount: 16 },
    spallCount: 20,
    spallWeight: 0.58,
    explosionScale: 1.15,
    tracerColorRGB: [8.8, 7.0, 3.2],
    dispersionRad: 0.0025,
  },
  {
    id: 'heavy_he',
    shortCode: '152MM HE',
    displayName: '152MM DEMOLITION HE',
    muzzleSpeed: 205,
    directDamage: 320,
    splashDamage: 260,
    splashRadius: 14.5,
    penetrationDepth: 2.0,
    penMm: 90,
    moduleDamage: { slug: 1.0, spall: 0.35, spallCount: 12 },
    spallCount: 18,
    spallWeight: 0.44,
    explosionScale: 1.58,
    tracerColorRGB: [9.2, 3.0, 0.75],
    dispersionRad: 0.0045,
  },
];

const IFV_BELTS: readonly [ShellSpec, ShellSpec] = [
  {
    id: 'ifv_apds',
    shortCode: '30MM APDS',
    displayName: '30MM APDS-T SABOT',
    muzzleSpeed: 560,
    directDamage: 58,
    splashDamage: 0,
    splashRadius: 0,
    penetrationDepth: 2.35,
    penMm: 90,
    moduleDamage: { slug: 0.94, spall: 0.25, spallCount: 5 },
    spallCount: 5,
    spallWeight: 0.34,
    explosionScale: 0.25,
    tracerColorRGB: [3.8, 7.2, 9.0],
    dispersionRad: 0.0075,
  },
  {
    id: 'ifv_hei',
    shortCode: '30MM HEI',
    displayName: '30MM HEI-T EXPLOSIVE',
    muzzleSpeed: 450,
    directDamage: 39,
    splashDamage: 34,
    splashRadius: 3.2,
    penetrationDepth: 0.95,
    penMm: 15,
    moduleDamage: { slug: 0.56, spall: 0.18, spallCount: 2 },
    spallCount: 6,
    spallWeight: 0.25,
    explosionScale: 0.36,
    tracerColorRGB: [9.0, 3.2, 0.8],
    dispersionRad: 0.011,
  },
];

const TOW_GUIDANCE = {
  seekerConeDeg: 55,
  lockTime: 0.4,
  navGain: 4,
  maxAccel: 75,
  boostDelay: 0.12,
  maxRange: 620,
  decoyable: true,
} as const;

const HUMVEE_50CAL: readonly [ShellSpec, ShellSpec] = [
  {
    id: 'humvee_tow',
    shortCode: 'TOW ATGM',
    displayName: 'BGM-71 TOW-2 ATGM',
    muzzleSpeed: 130,
    directDamage: 560,
    splashDamage: 160,
    splashRadius: 5,
    penetrationDepth: 3.4,
    penMm: 780,
    moduleDamage: { slug: 1.35, spall: 0.42, spallCount: 14 },
    spallCount: 14,
    spallWeight: 0.56,
    explosionScale: 1.15,
    tracerColorRGB: [4.8, 7.6, 9.5],
    dispersionRad: 0.004,
    rocket: { burnTime: 1.5, thrustAccel: 140 },
    guidance: TOW_GUIDANCE,
    trailScale: 0.65,
    trailBright: 0.45,
  },
  {
    id: 'humvee_127ap',
    shortCode: '12.7 M2',
    displayName: '12.7MM M2 AP',
    muzzleSpeed: 900,
    directDamage: 26,
    splashDamage: 0,
    splashRadius: 0,
    penetrationDepth: 1.35,
    penMm: 28,
    moduleDamage: { slug: 0.52, spall: 0.16, spallCount: 3 },
    spallCount: 3,
    spallWeight: 0.32,
    explosionScale: 0.2,
    tracerColorRGB: [7.5, 6.8, 4.5],
    dispersionRad: 0.011,
  },
];

const ROCKET_GUIDANCE = {
  seekerConeDeg: 50,
  lockTime: 0.6,
  navGain: 3,
  maxAccel: 45,
  boostDelay: 0.25,
  maxRange: 650,
  decoyable: true,
} as const;

const SAM_GUIDANCE = {
  seekerConeDeg: 65,
  lockTime: 0.32,
  navGain: 4.5,
  maxAccel: 125,
  boostDelay: 0.08,
  maxRange: 780,
  decoyable: true,
} as const;

const SAM_SHELLS: readonly [ShellSpec, ShellSpec] = [
  {
    id: 'sam',
    shortCode: '4× SAM',
    displayName: 'SURFACE-TO-AIR MISSILE',
    muzzleSpeed: 120,
    directDamage: 240,
    splashDamage: 195,
    splashRadius: 8,
    proximityRadius: 6,
    penetrationDepth: 1.2,
    penMm: 95,
    moduleDamage: { slug: 1.0, spall: 0.34, spallCount: 10 },
    spallCount: 10,
    spallWeight: 0.45,
    explosionScale: 1.0,
    tracerColorRGB: [9.0, 9.0, 9.5],
    dispersionRad: 0.008,
    rocket: { burnTime: 2.0, thrustAccel: 195 },
    guidance: SAM_GUIDANCE,
    trailScale: 0.72,
    trailBright: 0.65,
  },
  {
    id: 'fpv_drone',
    shortCode: 'FPV',
    displayName: 'FPV DRONE',
    muzzleSpeed: 0,
    directDamage: 0,
    splashDamage: 0,
    splashRadius: 0,
    penetrationDepth: 0,
    spallCount: 0,
    spallWeight: 0,
    explosionScale: 0,
    tracerColorRGB: [9, 9, 9],
    dispersionRad: 0,
  },
];
const AA_SHELLS: readonly [ShellSpec, ShellSpec] = [
  SAM_SHELLS[0],
  {
    id: 'aa_35mm',
    shortCode: '35MM VT',
    displayName: 'TWIN 35MM HE-VT FLAK',
    muzzleSpeed: 980,
    directDamage: 42,
    splashDamage: 38,
    splashRadius: 5.5,
    proximityRadius: 5.5,
    penetrationDepth: 1.65,
    penMm: 52,
    moduleDamage: { slug: 0.65, spall: 0.22, spallCount: 5 },
    spallCount: 6,
    spallWeight: 0.34,
    explosionScale: 0.42,
    tracerColorRGB: [9.2, 6.2, 1.8],
    dispersionRad: 0.008,
  },
];
const DRONE_SLOTS: readonly [ShellSpec, ShellSpec] = [
  { ...SAM_SHELLS[1], id: 'gun_drone', shortCode: 'GUN DRONE', displayName: 'GUN DRONE' },
  SAM_SHELLS[1],
];

const ROCKET_SHELLS: readonly [ShellSpec, ShellSpec] = [
  {
    id: 'rocket_he',
    shortCode: '227 HE',
    displayName: '227MM HYDRA 70 HE',
    muzzleSpeed: 70,
    directDamage: 520,
    splashDamage: 380,
    splashRadius: 13,
    penetrationDepth: 1.4,
    penMm: 60,
    moduleDamage: { slug: 0.9, spall: 0.3, spallCount: 12 },
    spallCount: 22,
    spallWeight: 0.5,
    explosionScale: 1.8,
    tracerColorRGB: [9.0, 5.5, 1.4],
    dispersionRad: 0.01,
    rocket: { burnTime: 1.2, thrustAccel: 100 },
    guidance: ROCKET_GUIDANCE,
  },
  {
    id: 'rocket_at',
    shortCode: '227 AT',
    displayName: '227MM HYDRA 70 AT',
    muzzleSpeed: 70,
    directDamage: 760,
    splashDamage: 120,
    splashRadius: 5,
    penetrationDepth: 3.2,
    penMm: 700,
    moduleDamage: { slug: 1.2, spall: 0.4, spallCount: 12 },
    spallCount: 14,
    spallWeight: 0.55,
    explosionScale: 1.2,
    tracerColorRGB: [5.5, 7.5, 9.5],
    dispersionRad: 0.01,
    rocket: { burnTime: 1.2, thrustAccel: 100 },
    guidance: ROCKET_GUIDANCE,
  },
];

export function playerDriveScale(cls: VehicleClass): number {
  return cls === 'humvee' || TANK_STATS[cls].drive === 'air' ? 1 : 1.25;
}

const LITTLE_BIRD_MISSILE: ShellSpec = {
  ...SAM_SHELLS[0],
  id: 'littlebird_missile',
  shortCode: '4× AGM',
  displayName: 'GUIDED AGM MISSILE',
  directDamage: 320,
  splashDamage: 240,
  splashRadius: 8.5,
  proximityRadius: 0,
  penMm: 340,
  explosionScale: 1.25,
  moduleDamage: { slug: 1.05, spall: 0.32, spallCount: 10 },
};
const APACHE_MISSILE: ShellSpec = {
  ...ROCKET_SHELLS[0], id: 'apache_missile', shortCode: '16× HE', displayName: 'HIGH-YIELD MISSILE',
  directDamage: 520, splashDamage: 320, splashRadius: 12, penMm: 200, explosionScale: 1.8,
  dispersionRad: 0.055, moduleDamage: { slug: 0.85, spall: 0.26, spallCount: 9 },
};
const F22_AIM_GUIDANCE = {
  seekerConeDeg: 70,
  lockTime: 0.28,
  navGain: 5.0,
  maxAccel: 155,
  boostDelay: 0.06,
  maxRange: 880,
  decoyable: true,
} as const;
const F22_MISSILE: ShellSpec = {
  ...SAM_SHELLS[0],
  id: 'f22_aim',
  shortCode: '6× AIM',
  displayName: 'AIM-9X / AIM-120',
  muzzleSpeed: 165,
  directDamage: 460,
  splashDamage: 280,
  splashRadius: 9,
  proximityRadius: 6.5,
  penMm: 360,
  explosionScale: 1.35,
  dispersionRad: 0.004,
  rocket: { burnTime: 2.2, thrustAccel: 220 },
  guidance: F22_AIM_GUIDANCE,
  moduleDamage: { slug: 1.2, spall: 0.38, spallCount: 12 },
  tracerColorRGB: [6.5, 8.8, 10.0],
  trailScale: 0.72,
  trailBright: 0.75,
};
const F22_VULCAN: ShellSpec = {
  id: 'f22_vulcan',
  shortCode: '20MM M61',
  displayName: 'M61A2 20MM VULCAN',
  muzzleSpeed: 1050,
  directDamage: 34,
  splashDamage: 18,
  splashRadius: 3.5,
  proximityRadius: 3.5,
  penetrationDepth: 1.6,
  penMm: 48,
  moduleDamage: { slug: 0.62, spall: 0.18, spallCount: 4 },
  spallCount: 5,
  spallWeight: 0.34,
  explosionScale: 0.32,
  tracerColorRGB: [9.5, 6.8, 2.4],
  dispersionRad: 0.006,
};

export const TANK_STATS: Record<VehicleClass, TankStats> = {
  normal: {
    vehicleClass: 'normal',
    displayName: 'NORMAL MBT',
    maxForwardSpeed: 17.2, // ~62 km/h
    maxReverseSpeed: 9.2,
    forwardAccel: 10.8,
    reverseAccel: 8.4,
    brakeDecel: 22.0,
    hullTurnRate: 1.05,
    turretTurnRate: 0.95,
    gunElevateRate: 0.68,
    gunMinPitch: -0.175,
    gunMaxPitch: 0.36,
    hasMainCannon: true,
    cannonReloadTime: 3.6,
    shellMuzzleSpeed: NORMAL_SHELLS[0].muzzleSpeed,
    shellDirectDamage: NORMAL_SHELLS[0].directDamage,
    shellSplashDamage: NORMAL_SHELLS[0].splashDamage,
    shellSplashRadius: NORMAL_SHELLS[0].splashRadius,
    shells: NORMAL_SHELLS,
    recoilImpulse: 0.10,
    hitRadius: 2.65,
    collisionRadius: 2.75,
    hasCoaxMG: true,
    infiniteMG: false,
    mgFireInterval: 0.085,
    drive: 'tracked',
    hullHalfWidth: 1.45,
    hullHalfLength: 2.65,
    flareCapacity: 4,
    flareCooldown: 8,
  },
  heavy: {
    vehicleClass: 'heavy',
    displayName: 'HEAVY TANK',
    maxForwardSpeed: 11.8, // ~42 km/h heavy juggernaut
    maxReverseSpeed: 5.8,
    forwardAccel: 6.8,
    reverseAccel: 5.5,
    brakeDecel: 19.0,
    hullTurnRate: 0.72,
    turretTurnRate: 0.64,
    gunElevateRate: 0.52,
    gunMinPitch: -0.14,
    gunMaxPitch: 0.34,
    hasMainCannon: true,
    cannonReloadTime: 5.2,
    shellMuzzleSpeed: HEAVY_SHELLS[0].muzzleSpeed,
    shellDirectDamage: HEAVY_SHELLS[0].directDamage,
    shellSplashDamage: HEAVY_SHELLS[0].splashDamage,
    shellSplashRadius: HEAVY_SHELLS[0].splashRadius,
    shells: HEAVY_SHELLS,
    recoilImpulse: 0.15,
    hitRadius: 2.85,
    collisionRadius: 2.9,
    hasCoaxMG: true,
    infiniteMG: false,
    mgFireInterval: 0.09,
    drive: 'tracked',
    hullHalfWidth: 1.5,
    hullHalfLength: 2.7,
    flareCapacity: 4,
    flareCooldown: 9,
  },
  ifv: {
    vehicleClass: 'ifv',
    displayName: 'IFV (AUTO-MG)',
    maxForwardSpeed: 20.5, // ~74 km/h rapid recon IFV
    maxReverseSpeed: 10.5,
    forwardAccel: 12.0,
    reverseAccel: 11.5,
    brakeDecel: 26.0,
    hullTurnRate: 1.45,
    turretTurnRate: 1.55,
    gunElevateRate: 0.95,
    gunMinPitch: -0.16,
    gunMaxPitch: 0.48,
    hasMainCannon: false,
    cannonReloadTime: 0.09,
    shellMuzzleSpeed: IFV_BELTS[0].muzzleSpeed,
    shellDirectDamage: IFV_BELTS[0].directDamage,
    shellSplashDamage: IFV_BELTS[0].splashDamage,
    shellSplashRadius: IFV_BELTS[0].splashRadius,
    shells: IFV_BELTS,
    recoilImpulse: 0.022,
    hitRadius: 2.35,
    collisionRadius: 2.3,
    hasCoaxMG: true,
    infiniteMG: true,
    mgFireInterval: 0.088,
    drive: 'tracked',
    hullHalfWidth: 1.55,
    hullHalfLength: 3.7,
    flareCapacity: 6,
    flareCooldown: 7,
  },
  humvee: {
    vehicleClass: 'humvee',
    displayName: 'HUMVEE (TOW + .50)',
    maxForwardSpeed: 34, // ~122 km/h fast recon & ATGM hunter
    maxReverseSpeed: 14,
    forwardAccel: 17,
    reverseAccel: 11,
    brakeDecel: 28,
    hullTurnRate: 1.35,
    turretTurnRate: 2.5,
    gunElevateRate: 1.6,
    gunMinPitch: -0.2,
    gunMaxPitch: 0.65,
    hasMainCannon: true,
    cannonReloadTime: 7.5,
    salvoSize: 2,
    salvoInterval: 0.5,
    shellMuzzleSpeed: HUMVEE_50CAL[0].muzzleSpeed,
    shellDirectDamage: HUMVEE_50CAL[0].directDamage,
    shellSplashDamage: HUMVEE_50CAL[0].splashDamage,
    shellSplashRadius: HUMVEE_50CAL[0].splashRadius,
    shells: HUMVEE_50CAL,
    recoilImpulse: 0.025,
    hitRadius: 1.9,
    collisionRadius: 2.0,
    hasCoaxMG: true,
    infiniteMG: true,
    mgFireInterval: 0.072,
    drive: 'wheeled',
    hullHalfWidth: 1.2,
    hullHalfLength: 2.6,
    wheelbase: 3.05,
    flareCapacity: 6,
    flareCooldown: 6,
  },
  rocket: {
    vehicleClass: 'rocket',
    displayName: 'MLRS ROCKET ARTY',
    maxForwardSpeed: 18.5, // ~67 km/h launcher truck
    maxReverseSpeed: 5.5,
    forwardAccel: 6.2,
    reverseAccel: 4,
    brakeDecel: 20,
    hullTurnRate: 0.7,
    turretTurnRate: 0.7,
    gunElevateRate: 0.35,
    gunMinPitch: 0,
    gunMaxPitch: 1.0,
    hasMainCannon: true,
    cannonReloadTime: 14,
    salvoSize: 6,
    salvoInterval: 0.28,
    shellMuzzleSpeed: ROCKET_SHELLS[0].muzzleSpeed,
    shellDirectDamage: ROCKET_SHELLS[0].directDamage,
    shellSplashDamage: ROCKET_SHELLS[0].splashDamage,
    shellSplashRadius: ROCKET_SHELLS[0].splashRadius,
    shells: ROCKET_SHELLS,
    recoilImpulse: 0.1,
    hitRadius: 2.9,
    collisionRadius: 2.6,
    hasCoaxMG: false,
    infiniteMG: false,
    mgFireInterval: 0.1,
    drive: 'wheeled',
    hullHalfWidth: 1.15,
    hullHalfLength: 3.4,
    wheelbase: 4.4,
    flareCapacity: 4,
    flareCooldown: 9,
  },
  support: {
    vehicleClass: 'support',
    displayName: 'DRONE CARRIER',
    maxForwardSpeed: 20.5, // ~74 km/h agile drone carrier
    maxReverseSpeed: 7.0,
    forwardAccel: 8.5,
    reverseAccel: 5.5,
    brakeDecel: 22,
    hullTurnRate: 0.85,
    turretTurnRate: 0.85,
    gunElevateRate: 0.35,
    gunMinPitch: 0,
    gunMaxPitch: 1.0,
    hasMainCannon: false,
    cannonReloadTime: 5,
    shellMuzzleSpeed: 0,
    shellDirectDamage: 0,
    shellSplashDamage: 0,
    shellSplashRadius: 0,
    shells: DRONE_SLOTS,
    recoilImpulse: 0.08,
    hitRadius: 2.9,
    collisionRadius: 2.6,
    hasCoaxMG: false,
    infiniteMG: false,
    mgFireInterval: 0.1,
    drive: 'wheeled',
    hullHalfWidth: 1.15,
    hullHalfLength: 3.4,
    wheelbase: 4.4,
    flareCapacity: 6,
    flareCooldown: 7,
  },
  aa: {
    vehicleClass: 'aa',
    displayName: 'MOBILE AA (SPAAG)',
    maxForwardSpeed: 21.5, // ~77 km/h 6x6 radar SPAAG/SAM
    maxReverseSpeed: 8.5,
    forwardAccel: 9.5,
    reverseAccel: 6.5,
    brakeDecel: 24,
    hullTurnRate: 0.95,
    turretTurnRate: 2.4,
    gunElevateRate: 1.9,
    gunMinPitch: -0.12,
    gunMaxPitch: 1.42,
    hasMainCannon: true,
    cannonReloadTime: 10,
    salvoSize: 4,
    salvoInterval: 0.4,
    shellMuzzleSpeed: AA_SHELLS[1].muzzleSpeed,
    shellDirectDamage: AA_SHELLS[0].directDamage,
    shellSplashDamage: AA_SHELLS[0].splashDamage,
    shellSplashRadius: AA_SHELLS[0].splashRadius,
    shells: AA_SHELLS,
    recoilImpulse: 0.03,
    hitRadius: 2.6,
    collisionRadius: 2.5,
    hasCoaxMG: true,
    infiniteMG: false,
    mgFireInterval: 0.072,
    drive: 'wheeled',
    hullHalfWidth: 1.2,
    hullHalfLength: 3.25,
    wheelbase: 4.2,
    flareCapacity: 6,
    flareCooldown: 7,
  },
  littlebird: {
    vehicleClass: 'littlebird',
    displayName: 'LITTLE BIRD',
    maxForwardSpeed: 52, maxReverseSpeed: 24,
    forwardAccel: 15, reverseAccel: 11, brakeDecel: 14,
    hullTurnRate: 3.5, turretTurnRate: 5.5, gunElevateRate: 5.0,
    gunMinPitch: -0.88, gunMaxPitch: 0.68,
    hasMainCannon: true, hasCoaxMG: true, infiniteMG: false,
    cannonReloadTime: 4.5, mgFireInterval: 0.055, recoilImpulse: 0.018,
    salvoSize: 4, salvoInterval: 0.35,
    shellMuzzleSpeed: LITTLE_BIRD_MISSILE.muzzleSpeed,
    shellDirectDamage: LITTLE_BIRD_MISSILE.directDamage,
    shellSplashDamage: LITTLE_BIRD_MISSILE.splashDamage,
    shellSplashRadius: LITTLE_BIRD_MISSILE.splashRadius,
    shells: [LITTLE_BIRD_MISSILE, {
      ...HUMVEE_50CAL[1], id: 'littlebird_mg', shortCode: 'MINIGUN', displayName: 'TWIN MINIGUN',
      directDamage: 24, muzzleSpeed: 820, penMm: 32, moduleDamage: { slug: 0.42, spall: 0.12, spallCount: 3 },
      dispersionRad: 0.01,
    }],
    hitRadius: 1.31, collisionRadius: 1.18,
    drive: 'air', airModel: 'heli', hullHalfWidth: 0.94, hullHalfLength: 1.5,
    flareCapacity: 8, flareCooldown: 6,
  },
  apache: {
    vehicleClass: 'apache',
    displayName: 'APACHE',
    maxForwardSpeed: 34, maxReverseSpeed: 16,
    forwardAccel: 8.2, reverseAccel: 6.5, brakeDecel: 9.5,
    hullTurnRate: 2.0, turretTurnRate: 4.2, gunElevateRate: 3.8,
    gunMinPitch: -1.04, gunMaxPitch: 0.54,
    hasMainCannon: true, hasCoaxMG: true, infiniteMG: false,
    cannonReloadTime: 13, mgFireInterval: 0.082, recoilImpulse: 0.036,
    salvoSize: 16, salvoInterval: 0,
    shellMuzzleSpeed: APACHE_MISSILE.muzzleSpeed,
    shellDirectDamage: APACHE_MISSILE.directDamage,
    shellSplashDamage: APACHE_MISSILE.splashDamage,
    shellSplashRadius: APACHE_MISSILE.splashRadius,
    shells: [APACHE_MISSILE, {
      ...IFV_BELTS[0], id: 'apache_gatling', shortCode: 'GATLING', displayName: 'HEAVY GATLING',
      muzzleSpeed: 640, directDamage: 54, penMm: 88,
      moduleDamage: { slug: 0.90, spall: 0.24, spallCount: 4 }, tracerColorRGB: [9, 5.5, 2],
    }],
    hitRadius: 2.25, collisionRadius: 2.1,
    drive: 'air', airModel: 'heli', hullHalfWidth: 1.1, hullHalfLength: 2.5,
    flareCapacity: 10, flareCooldown: 6,
  },
  f22: {
    vehicleClass: 'f22',
    displayName: 'F-22 RAPTOR',
    maxForwardSpeed: 125, maxReverseSpeed: 0,
    forwardAccel: 46, reverseAccel: 22, brakeDecel: 28,
    hullTurnRate: 2.8, turretTurnRate: 6.5, gunElevateRate: 6.0,
    gunMinPitch: -0.22, gunMaxPitch: 0.22,
    hasMainCannon: true, hasCoaxMG: true, infiniteMG: false,
    cannonReloadTime: 10, mgFireInterval: 0.045, recoilImpulse: 0.015,
    salvoSize: 6, salvoInterval: 0.30,
    shellMuzzleSpeed: F22_MISSILE.muzzleSpeed,
    shellDirectDamage: F22_MISSILE.directDamage,
    shellSplashDamage: F22_MISSILE.splashDamage,
    shellSplashRadius: F22_MISSILE.splashRadius,
    shells: [F22_MISSILE, F22_VULCAN],
    hitRadius: 2.55, collisionRadius: 2.35,
    drive: 'air', airModel: 'jet', hullHalfWidth: 1.9, hullHalfLength: 4.5,
    flareCapacity: 12, flareCooldown: 5,
  },
};

function wrapAnglePi(a: number): number {
  let r = (a + Math.PI) % (Math.PI * 2);
  if (r < 0) r += Math.PI * 2;
  return r - Math.PI;
}

const _nearObsScratch: import('./types').ObstacleCollider[] = [];
const _pushObsScratch: import('./types').ObstacleCollider[] = [];

const MODULE_LABELS: Record<ModuleId, { label: string; damagedEffect: string; destroyedEffect: string }> = {
  engine: { label: 'ENGINE', damagedEffect: 'POWER LOSS (-40%)', destroyedEffect: 'DESTROYED (IMMOBILE)' },
  fuel: { label: 'FUEL', damagedEffect: 'FUEL LEAK', destroyedEffect: 'FIRE / EXPLOSION' },
  ammo: { label: 'AMMO', damagedEffect: 'PROPELLANT DAMAGED', destroyedEffect: 'DETONATION / COOK-OFF' },
  track_left: { label: 'LEFT TRACK', damagedEffect: 'TRACTION REDUCED', destroyedEffect: 'SEVERED (IMMOBILIZED)' },
  track_right: { label: 'RIGHT TRACK', damagedEffect: 'TRACTION REDUCED', destroyedEffect: 'SEVERED (IMMOBILIZED)' },
  wheels_left: { label: 'LEFT WHEELS', damagedEffect: 'TYRE DAMAGE', destroyedEffect: 'WHEELS DESTROYED' },
  wheels_right: { label: 'RIGHT WHEELS', damagedEffect: 'TYRE DAMAGE', destroyedEffect: 'WHEELS DESTROYED' },
  turret_ring: { label: 'TURRET RING', damagedEffect: 'TRAVERSE SLOWED', destroyedEffect: 'JAMMED (TURRET LOCKED)' },
  gun: { label: 'GUN', damagedEffect: 'DISPERSION INCREASED', destroyedEffect: 'GUN DISABLED' },
  launcher: { label: 'LAUNCHER', damagedEffect: 'RELOAD SLOWED', destroyedEffect: 'LAUNCHER DESTROYED' },
  driver: { label: 'DRIVER', damagedEffect: 'WOUNDED (SLOW)', destroyedEffect: 'KNOCKED OUT' },
  gunner: { label: 'GUNNER', damagedEffect: 'CONCUSSED', destroyedEffect: 'KNOCKED OUT' },
  commander: { label: 'COMMANDER', damagedEffect: 'WOUNDED', destroyedEffect: 'KNOCKED OUT' },
  loader: { label: 'LOADER', damagedEffect: 'WOUNDED', destroyedEffect: 'KNOCKED OUT' },
};

const ALL_MODULE_IDS: readonly ModuleId[] = [
  'engine', 'fuel', 'ammo', 'track_left', 'track_right', 'wheels_left', 'wheels_right',
  'turret_ring', 'gun', 'launcher', 'driver', 'gunner', 'commander', 'loader',
];

function createModuleStates(cls: VehicleClass): Map<ModuleId, import('./DamageModel').ModuleRuntime> {
  const layout = DAMAGE_LAYOUTS[cls];
  const map = new Map<ModuleId, import('./DamageModel').ModuleRuntime>();
  for (const def of layout.modules) {
    const maxI = moduleMaxIntegrity(def.id);
    map.set(def.id, {
      id: def.id,
      integrity: maxI,
      maxIntegrity: maxI,
      part: 'hull',
      external: false,
      crew: def.crew ?? null,
      boxes: [],
    });
  }
  return map;
}

const _tmpVecA = new Vec3();
const _tmpVecB = new Vec3();
const _tmpQuat = new Quat();
const _seekOrigin = new Vec3();
const _seekDir = new Vec3();
const _seekTo = new Vec3();
const _seekLos = new Vec3();

// Damage-model scratch (never stored)
const _partInvM4 = new Mat4();
const _hO = new Vec3();
const _hD = new Vec3();
const _tO = new Vec3();
const _tD = new Vec3();
const _rayOrigin = new Vec3();
const _entryW = new Vec3();
const _v3b = new Vec3();
const _slugO = new Vec3();
const _spallOrg = new Vec3();
const _spallDir = new Vec3();
const _upRef = new Vec3();
const _basisA = new Vec3();
const _basisB = new Vec3();
const _sO = new Vec3();
const _sD = new Vec3();
const _sO2 = new Vec3();
const _sD2 = new Vec3();
const _blastO = new Vec3();
const _blastD = new Vec3();

export class Tank implements TankEntity {
  public readonly id: string;
  public readonly team: Team;
  public readonly isHuman: boolean;
  public readonly callsign: string;
  public readonly stats: TankStats;
  public readonly root: Entity;

  public position = new Vec3();
  public velocity = new Vec3();
  public hullYaw = 0;
  public turretRelYaw = 0;
  public gunPitch = 0;
  public speed = 0;
  /** Radian pose state written to the rig each step (never read back from quaternions). */
  public readonly hullTilt = { x: 0, y: 0, z: 0 };
  public rotorAngle = 0;
  public flightThrottle = 0;
  public highAlphaActive = false;
  private hasLiftedOff = false;
  private jetVaporAccum = 0;

  public flaresLeft = 0;
  public flareCooldown = 0;
  private flareRechargeTimer = 0;
  private baseFlareRechargeTimer = 0;
  public flareImmuneTimer = 0;
  public inBaseHealing = false;
  private _replicaMode = false;
  private readonly _repVisualPos = new Vec3();
  private _repVisualYaw = 0;
  private _repVisualTiltX = 0;
  private _repVisualTiltY = 0;
  private _repVisualTiltZ = 0;
  private _repVisualTurretYaw = 0;
  private _repVisualGunPitch = 0;
  private _repVisualInit = false;

  public hitCounter = 0;
  /** QA: last takeDamage internals (entry face, pen, modules hit). */
  public dbgTakeDamage: { amount: number; entryPart: string | null; penetrated: boolean; ricochet: boolean; armorZone: string; modulesHit: number; aliveAfterBlast?: boolean; applied?: number } | null = null;
  public dbgDamageCalls = 0;
  public crewAlive = 0;
  public crewTotal = 0;
  public alive = true;
  public respawnTimer = 0;
  private spawnProtect = 0;

  public cannonCooldown = 0;
  public mgCooldown = 0;
  public get cannonReloadDuration(): number {
    return this.stats.cannonReloadTime * (this.isHuman ? 0.5 : 1);
  }
  public dispersionMult = 1;
  public mgHeat = 0;
  public mgOverheated = false;
  public selectedShellIndex: 0 | 1 = 0;
  public lastXRayReport: ShellHitXRayReport | null = null;

  // ---- Damage model state ----
  /** Per-class module integrity map (only modules in the class layout exist). */
  public readonly modules: Map<ModuleId, ModuleRuntime> = new Map();
  /** Part bounding boxes in part-local metres, measured at rig build. */
  private hullBoundsMin = new Vec3();
  private hullBoundsSize = new Vec3();
  private turretBoundsMin = new Vec3();
  private turretBoundsSize = new Vec3();
  private layout = DAMAGE_LAYOUTS.normal;
  /** Module repair countdowns (destroyed -> damaged). */
  private repairTimers = new Map<ModuleId, number>();
  /** Crew seat recovery countdowns (destroyed -> wounded refill). */
  private crewOutTimers = new Map<CrewRole, number>();
  /** Internal fire state. */
  private fireT = 0;
  private fireElapsed = 0;
  private firePropellant = false;
  private extinguisherDone = false;
  private fireSmokeAccum = 0;
  private cookOffAccum = 0;
  /** Kill credit: last enemy to damage this tank. */
  private lastAttacker: TankEntity | null = null;
  private lastDamageAt = -999;
  private _clock = 0;

  public readonly rig: InstantiatedTankRig;

  private suspPitch = 0;
  private suspRoll = 0;
  private suspRollTarget = 0;
  private suspPitchVel = 0;
  private suspRollVel = 0;
  private prevSpeed = 0;
  private barrelRecoilZ = 0;
  private barrelRecoilVel = 0;
  private dustAccum = 0;

  // Last-hit context captured in takeDamage for the destruction manager
  private readonly _dkHitPoint = new Vec3();
  private readonly _dkShellDir = new Vec3();
  private _dkHasDir = false;
  private _dkWeapon: 'cannon' | 'mg' = 'cannon';
  private _dkDamage = 0;
  private _dkShellSpec: ShellSpec | null = null;
  private _dkKillReason: string | null = null;
  /** True while inside takeDamage — kills there are reported by the caller via the return value. */
  private _inTakeDamage = false;
  /** Kill reason of the most recent death (until respawn). */
  public get lastKillReason(): string | null {
    return this._dkKillReason;
  }
  /** Per-class module boxes (part-local metres) for the X-Ray hit cam. */
  private _xrayBoxes: NonNullable<ShellHitXRayReport['moduleBoxes']> = [];
  /** Wired by main.ts — internal kills (fire cook-off, ammo/fuel detonation) report here for scoring/feed. */
  public onKillEvent: ((ev: { victim: TankEntity; attacker: TankEntity | null; killed: boolean; hitPoint: Vec3; weapon: 'cannon' | 'mg'; amount: number; killReason: string | null }) => void) | null = null;
  /** Wired by main.ts — spawns the persistent physical wreck on kill */
  public onDestroyed: ((info: WreckKillInfo) => void) | null = null;

  // Wheeled drive state
  private steerAngle = 0;
  private wheelDistAccum = 0;
  private readonly wheelSpin = new Map<Entity, number>();

  // Rocket pod salvo state
  private salvoActive = false;
  private salvoTimer = 0;
  private salvoFired = 0;
  private _rocketsLeft = 0;
  private salvoSpec: ShellSpec | null = null;
  private salvoGuideTarget: TankEntity | null = null;

  // Guided-munition seeker state (salvo classes only)
  private seekerTarget: TankEntity | null = null;
  private seekerProgress = 0;
  private seekerLocked = false;
  private seekerOffTimer = 0;
  private seekerScanTimer = 0;
  private readonly _seekerLockView = {
    target: null as TankEntity | null,
    progress: 0,
    locked: false,
  };
  /** QA: forces this tank to drive a circle (guidedTest target). */
  public qaDriveCircle: { cx: number; cz: number; radius: number; speed: number; phase: number } | null = null;

  constructor(
    id: string,
    team: Team,
    vehicleClass: VehicleClass,
    assets: LoadedGameAssets,
    spawnPos: Vec3,
    spawnYaw: number,
    isHuman: boolean,
    callsign: string
  ) {
    this.id = id;
    this.team = team;
    this.isHuman = isHuman;
    this.callsign = callsign;
    this.stats = TANK_STATS[vehicleClass];

    this.rig = instantiateTankRig(assets, vehicleClass, team);
    this.root = this.rig.root;
    this._initDamageModel(vehicleClass);

    this.respawnAt(spawnPos, spawnYaw);
  }

  public get activeShell(): ShellSpec {
    return this.stats.shells[this.selectedShellIndex];
  }

  public duelSnapshot(): number[] {
    return [
      this.position.x, this.position.y, this.position.z, this.velocity.x, this.velocity.y, this.velocity.z,
      this.hullYaw, this.hullTilt.x, this.hullTilt.y, this.hullTilt.z, this.turretRelYaw, this.gunPitch, this.speed,
      Number(this.alive), this.respawnTimer, this.cannonCooldown, this.mgHeat, Number(this.mgOverheated),
      this.selectedShellIndex, this._rocketsLeft, this.flightThrottle, this.fireT,
      this.seekerProgress, Number(this.seekerLocked), this.flaresLeft, this.flareCooldown,
      ...ALL_MODULE_IDS.map((id) => this.modules.get(id)?.integrity ?? 1),
    ];
  }

  public static get duelSnapshotLength(): number { return 26 + ALL_MODULE_IDS.length; }

  public applyDuelSnapshot(s: readonly number[], opponent: Tank): void {
    const wasAlive = this.alive;
    this.position.set(s[0], s[1], s[2]);
    this.velocity.set(s[3], s[4], s[5]);
    this.hullYaw = s[6];
    [this.hullTilt.x, this.hullTilt.y, this.hullTilt.z] = [s[7], s[8], s[9]];
    this.turretRelYaw = s[10];
    this.gunPitch = s[11];
    this.speed = s[12];
    this.respawnTimer = clamp(s[14], 0, 60);
    this.cannonCooldown = clamp(s[15], 0, 60);
    this.mgHeat = clamp(s[16], 0, 1);
    this.mgOverheated = s[17] === 1;
    this.selectedShellIndex = s[18] === 1 ? 1 : 0;
    this._rocketsLeft = clamp(s[19], 0, this.stats.salvoSize ?? 0);
    this.flightThrottle = clamp(s[20], 0, 1);
    this.fireT = clamp(s[21], 0, 90);
    this.seekerProgress = clamp(s[22], 0, 1);
    this.seekerLocked = s[23] === 1;
    this.flaresLeft = clamp(Math.round(s[24]), 0, this.stats.flareCapacity ?? 12);
    this.flareCooldown = clamp(s[25], 0, 30);
    this.seekerTarget = this.seekerProgress > 0 ? opponent : null;
    ALL_MODULE_IDS.forEach((id, i) => {
      const rt = this.modules.get(id);
      if (rt) rt.integrity = clamp(s[26 + i], 0, rt.maxIntegrity);
    });
    this._recountCrew();
    const snapVisual = !this._repVisualInit || this._repVisualPos.distanceSq(this.position) > 36 || !wasAlive;
    if (snapVisual) {
      this._repVisualPos.copy(this.position);
      this._repVisualYaw = this.hullYaw;
      this._repVisualTiltX = this.hullTilt.x;
      this._repVisualTiltY = this.hullTilt.y;
      this._repVisualTiltZ = this.hullTilt.z;
      this._repVisualTurretYaw = this.turretRelYaw;
      this._repVisualGunPitch = this.gunPitch;
      this._repVisualInit = true;
      this.root.setLocalPosition(this._repVisualPos);
      setLocalEulerRad(this.root, 0, this._repVisualYaw, 0);
      setLocalEulerRad(this.rig.hullTiltGroup, this._repVisualTiltX, this._repVisualTiltY, this._repVisualTiltZ, 'YXZ');
      setLocalEulerRad(this.rig.turretPivot, 0, this._repVisualTurretYaw, 0);
      setLocalEulerRad(this.rig.gunPivot, -this._repVisualGunPitch, 0, 0);
    }
    this.rig.rocketMeshes.forEach((mesh, i) => setVisible(mesh, i >= this.rig.rocketMeshes.length - this._rocketsLeft));
    if (wasAlive && s[13] === 0) {
      this._replicaMode = true;
      this.debugKill(false);
      this._replicaMode = false;
    }
    this.alive = s[13] === 1;
    this.respawnTimer = clamp(s[14], 0, 60);
    setVisible(this.root, this.alive);
  }

  public animateDuelReplica(dt: number): void {
    if (!this.alive) return;
    const safeDt = Math.min(Math.max(dt, 0.0001), 0.05);
    if (this._repVisualInit) {
      this._repVisualPos.addScaled(this.velocity, safeDt);
      const blend = 1 - Math.exp(-18 * safeDt);
      this._repVisualPos.lerp(this._repVisualPos, this.position, blend);
      this._repVisualYaw = wrapAnglePi(this._repVisualYaw + wrapAnglePi(this.hullYaw - this._repVisualYaw) * blend);
      this._repVisualTiltX = wrapAnglePi(this._repVisualTiltX + wrapAnglePi(this.hullTilt.x - this._repVisualTiltX) * blend);
      this._repVisualTiltY = wrapAnglePi(this._repVisualTiltY + wrapAnglePi(this.hullTilt.y - this._repVisualTiltY) * blend);
      this._repVisualTiltZ = wrapAnglePi(this._repVisualTiltZ + wrapAnglePi(this.hullTilt.z - this._repVisualTiltZ) * blend);
      this._repVisualTurretYaw = wrapAnglePi(this._repVisualTurretYaw + wrapAnglePi(this.turretRelYaw - this._repVisualTurretYaw) * blend);
      this._repVisualGunPitch += (this.gunPitch - this._repVisualGunPitch) * blend;
      this.root.setLocalPosition(this._repVisualPos);
      setLocalEulerRad(this.root, 0, this._repVisualYaw, 0);
      setLocalEulerRad(this.rig.hullTiltGroup, this._repVisualTiltX, this._repVisualTiltY, this._repVisualTiltZ, 'YXZ');
      setLocalEulerRad(this.rig.turretPivot, 0, this._repVisualTurretYaw, 0);
      setLocalEulerRad(this.rig.gunPivot, -this._repVisualGunPitch, 0, 0);
    }
    if (this.stats.drive === 'air') {
      this.rig.spinRotors?.(safeDt * (0.42 + this.flightThrottle * 0.7));
      if (this.stats.airModel === 'jet') {
        this.rig.articulate?.(this.flightThrottle);
        this.rig.setGear?.(this.position.y <= 26 && this.velocity.length() < 68);
      }
    } else {
      this.rig.spinRotors?.(safeDt);
      if (this.rig.wheels.length > 0 && Math.abs(this.speed) > 0.05) {
        this.wheelDistAccum += this.speed * safeDt;
        for (const w of this.rig.wheels) {
          setLocalEulerRad(w.node, this.wheelDistAccum / w.radius, 0, 0);
        }
        for (const track of this.rig.tracks ?? []) track.advance(this.speed * safeDt);
      }
    }
    if (this.stats.airModel !== 'jet') this.rig.articulate?.(this._repVisualGunPitch);
  }

  /** Rocket pods: rounds remaining in the current pod (0 once empty until reload finishes). */
  public get rocketsLeft(): number {
    return this.stats.salvoSize ? this._rocketsLeft : 0;
  }

  public get salvoInProgress(): boolean {
    return this.salvoActive;
  }

  /** Seeker lock state for HUD/bots (reused view object — read synchronously).
   *  Undefined for classes without guided munitions. */
  public get seekerLock():
    | {
        readonly target: TankEntity | null;
        readonly progress: number;
        readonly locked: boolean;
      }
    | undefined {
    if (!this.stats.salvoSize || !this.activeShell.guidance) return undefined;
    const v = this._seekerLockView;
    v.target = this.seekerTarget;
    v.progress = this.seekerProgress;
    v.locked = this.seekerLocked;
    return v;
  }

  /** Drops the seeker lock (off-screen target, manual reset). */
  public dropSeekerLock(): void {
    this.seekerTarget = null;
    this.seekerProgress = 0;
    this.seekerLocked = false;
    this.seekerOffTimer = 0;
  }

  public get turretWorldYaw(): number {
    return wrapAnglePi(this.hullYaw + this.turretRelYaw);
  }

  public stepKinematics(
    dt: number,
    intent: TankIntent | null,
    world: TerrainQuery,
    allTanks: readonly Tank[],
    callbacks?: {
      onFireCannon?: (tank: Tank, pos: Vec3, dir: Vec3, shell: ShellSpec, guideTarget?: TankEntity | null) => void;
      onFireMG?: (tank: Tank, pos: Vec3, dir: Vec3, beltSpec?: ShellSpec) => void;
      onTrackDust?: (pos: Vec3, intensity01: number) => void;
      onWaterWake?: (pos: Vec3, intensity01: number, sprayX: number, sprayZ: number, bow: boolean) => void;
      onWreckSmoke?: (pos: Vec3) => void;
      onDeployFlare?: (tank: Tank) => void;
      onCrashExplosion?: (pos: Vec3) => void;
    },
    seekerExtras?: readonly TankEntity[]
  ): void {
    const safeDt = Math.min(dt, 0.05);

    if (!this.alive) {
      this.inBaseHealing = false;
      this.respawnTimer = Math.max(0, this.respawnTimer - safeDt);
      if (Math.abs(this.speed) > 0.02) {
        this.speed *= Math.exp(-4.5 * safeDt);
        this.velocity.set(Math.sin(this.hullYaw) * this.speed, 0, Math.cos(this.hullYaw) * this.speed);
        this.position.x += this.velocity.x * safeDt;
        this.position.z += this.velocity.z * safeDt;
        this.alignHullToTerrain(world, safeDt, 0);
      }

      return;
    }

    // QA-driven circular target path (guidedTest): kinematic placement, no
    // weapons fire, turret still tracks the supplied aim point.
    if (this.qaDriveCircle) {
      const d = this.qaDriveCircle;
      d.phase += (d.speed * safeDt) / d.radius;
      const px = d.cx + Math.cos(d.phase) * d.radius;
      const pz = d.cz + Math.sin(d.phase) * d.radius;
      this.hullYaw = Math.atan2(-Math.sin(d.phase), Math.cos(d.phase));
      this.position.set(px, 0, pz);
      this.speed = d.speed;
      this.velocity.set(Math.sin(this.hullYaw) * d.speed, 0, Math.cos(this.hullYaw) * d.speed);
      this.alignHullToTerrain(world, safeDt, 0);
      if (intent) this.updateTurretAndGunAim(intent.aimPoint, safeDt);
      this.rig.articulate?.(this.gunPitch);
      return;
    }

    // Handle shell/ammo belt switch ([1] / [2] / [Q])
    const dualWeapon = Boolean(this.stats.hasMainCannon && this.stats.salvoSize && this.stats.hasCoaxMG);
    if (intent?.selectShell === 0 || intent?.selectShell === 1) {
      if (this.selectedShellIndex !== intent.selectShell) {
        this.selectedShellIndex = intent.selectShell;
        // Dual-weapon slots (helicopters, AA, Humvee) select separate weapons and do not touch each other's timers.
        if (this.stats.hasMainCannon && !dualWeapon) {
          this.cannonCooldown = Math.max(this.cannonCooldown, this.isHuman ? 0.225 : 0.45);
        }
      }
    }

    this.cannonCooldown = Math.max(0, this.cannonCooldown - safeDt);
    this.mgCooldown = Math.max(0, this.mgCooldown - safeDt);
    this.spawnProtect = Math.max(0, this.spawnProtect - safeDt);
    this.flareCooldown = Math.max(0, this.flareCooldown - safeDt);
    this.flareImmuneTimer = Math.max(0, this.flareImmuneTimer - safeDt);
    const flareCap = this.stats.flareCapacity ?? 0;
    if (flareCap > 0 && this.flaresLeft < flareCap) {
      this.flareRechargeTimer += safeDt;
      if (this.flareRechargeTimer >= 14) {
        this.flareRechargeTimer = 0;
        this.flaresLeft++;
      }
    } else {
      this.flareRechargeTimer = 0;
    }

    if (intent?.selfDestruct) {
      this.selfDestruct(callbacks?.onCrashExplosion);
      return;
    }

    if (intent?.deployFlare && this.flaresLeft > 0 && this.flareCooldown <= 0) {
      this.flaresLeft--;
      this.flareCooldown = this.stats.flareCooldown ?? 7;
      this.flareImmuneTimer = 2.5;
      for (let i = 0; i < allTanks.length; i++) {
        const other = allTanks[i];
        if (other.team !== this.team && other.seekerLock?.target === this) {
          other.dropSeekerLock();
        }
      }
      callbacks?.onDeployFlare?.(this);
    }

    this._clock += safeDt;

    // ---- Base Repair & Resupply inside own team's energy dome (aircraft must be grounded, AGL < 3 m) ----
    const baseAgl = this.stats.drive === 'air' ? this.position.y - world.getHeightAt(this.position.x, this.position.z) : 0;
    const insideOwnBase = Boolean(world.isInsideBaseDome?.(this.team, this.position)) && (this.stats.drive !== 'air' || baseAgl < 3);
    this.inBaseHealing = insideOwnBase;
    if (insideOwnBase) {
      if (this.fireT > 0) {
        this.fireT = 0;
        this.fireElapsed = 0;
        this.firePropellant = false;
        this.extinguisherDone = false;
        this.cookOffAccum = 0;
      }
      this.repairTimers.clear();
      this.crewOutTimers.clear();
      let crewChanged = false;
      for (const rt of this.modules.values()) {
        if (rt.integrity < rt.maxIntegrity) {
          const prev = rt.integrity;
          const rate = rt.crew !== null ? 0.40 : 0.35;
          rt.integrity = Math.min(rt.maxIntegrity, rt.integrity + rate * safeDt);
          if (rt.crew !== null && prev <= 0 && rt.integrity > 0) crewChanged = true;
        }
      }
      if (crewChanged) this._recountCrew();
      if (flareCap > 0 && this.flaresLeft < flareCap) {
        this.baseFlareRechargeTimer += safeDt;
        if (this.baseFlareRechargeTimer >= 2.0) {
          this.baseFlareRechargeTimer -= 2.0;
          this.flaresLeft = Math.min(flareCap, this.flaresLeft + 1);
          this.flareRechargeTimer = 0;
        }
      } else {
        this.baseFlareRechargeTimer = 0;
      }
    } else {
      this.baseFlareRechargeTimer = 0;
    }

    // ---- module repairs & crew seat recovery (need >=2 crew, only while not on fire) ----
    const canRecover = this.alive && this.fireT <= 0 && this.crewAlive >= MIN_CREW_ALIVE;
    if (canRecover) {
      for (const [id, t] of this.repairTimers) {
        const nt = t - safeDt;
        if (nt <= 0) {
          const rt = this.modules.get(id);
          if (rt && rt.integrity <= 0) rt.integrity = 0.6; // destroyed -> damaged
          this.repairTimers.delete(id);
        } else {
          this.repairTimers.set(id, nt);
        }
      }
      for (const [role, t] of this.crewOutTimers) {
        const nt = t - safeDt;
        if (nt <= 0) {
          this.crewOutTimers.delete(role);
          const rt = this.modules.get(role as ModuleId);
          if (rt && rt.integrity <= 0) {
            let otherAlive = false;
            for (const c of this.modules.values()) {
              if (c.crew && c.id !== role && c.integrity > 0) {
                otherAlive = true;
                break;
              }
            }
            if (otherAlive) {
              rt.integrity = 0.5; // seat refilled by another crewman (wounded)
              this._recountCrew();
            }
          }
        } else {
          this.crewOutTimers.set(role, nt);
        }
      }
    }

    // ---- internal fire: burns hull crew + engine, cooks off ammo ----
    if (this.fireT > 0 && this.alive) {
      this.fireT = Math.max(0, this.fireT - safeDt);
      this.fireElapsed += safeDt;
      this.fireSmokeAccum += safeDt;
      if (this.fireSmokeAccum >= 0.14) {
        this.fireSmokeAccum = 0;
        callbacks?.onWreckSmoke?.(this._fireAnchorPos(_tmpVecA));
      }
      if (!this.extinguisherDone && this.fireElapsed >= FIRE_EXTINGUISH_AT_S) {
        this.extinguisherDone = true;
        if (Math.random() < FIRE_EXTINGUISH_CHANCE) this.fireT = 0;
      }
      const fireScale = this.isHuman ? 0.5 : 1;
      for (const rt of this.modules.values()) {
        if (rt.integrity <= 0) continue;
        const isHullCrew = rt.crew !== null && rt.boxes[0]?.part === 'hull';
        if (rt.id === 'engine' || isHullCrew) {
          this._damageModule(rt.id, FIRE_DPS_HULL * fireScale * safeDt);
        }
      }
      this.cookOffAccum += safeDt * fireScale * (this.firePropellant ? FIRE_COOKOFF_PROPELLANT_PER_S : FIRE_COOKOFF_PER_S);
      if (this.cookOffAccum >= 1 && this.alive) {
        this.cookOffAccum -= 1;
        const ammo = this.modules.get('ammo');
        if (ammo && ammo.integrity > 0) {
          ammo.integrity = 0;
          this._recountCrew();
          this.killTank(true, 'COOK-OFF');
        }
      }
    } else {
      this.fireSmokeAccum = 0;
    }

    // ---- derived module effects ----
    const mst = (id: ModuleId): ModuleHealthState => {
      const rt = this.modules.get(id);
      return rt ? integrityState(rt.integrity) : 'ok';
    };
    const tracksSevered = mst('track_left') === 'destroyed' || mst('track_right') === 'destroyed';
    const driverOut = mst('driver') === 'destroyed';
    const gunnerOut = mst('gunner') === 'destroyed';

    let mobilityMult = 1.0;
    let turnMult = 1.0;
    let wheelPull = 0;
    if (tracksSevered || driverOut || mst('engine') === 'destroyed') {
      mobilityMult = 0;
      turnMult = tracksSevered ? 0.15 : 0;
    } else {
      if (mst('track_left') === 'damaged') mobilityMult *= 0.75;
      if (mst('track_right') === 'damaged') mobilityMult *= 0.75;
      if (mst('engine') === 'damaged') mobilityMult *= 0.6;
      if (mst('driver') === 'damaged') {
        mobilityMult *= 0.7;
        turnMult *= 0.7;
      }
      if (this.stats.drive === 'wheeled') {
        const wl = mst('wheels_left');
        const wr = mst('wheels_right');
        if (wl === 'destroyed' || wr === 'destroyed') {
          mobilityMult *= 0.35;
          if (wl === 'destroyed') wheelPull += 0.5;
          if (wr === 'destroyed') wheelPull -= 0.5;
        } else {
          if (wl === 'damaged') mobilityMult *= 0.8;
          if (wr === 'damaged') mobilityMult *= 0.8;
        }
      }
    }

    const gunSt = mst('gun');
    const launcherSt = mst('launcher');
    const primarySt = mst(this.stats.salvoSize ? 'launcher' : 'gun');
    const primaryOut = primarySt === 'destroyed';
    const gunnerDisabled = gunnerOut;
    const airborne = this.stats.drive === 'air';
    const mgIsPrimary = !this.stats.hasMainCannon || (dualWeapon && this.selectedShellIndex === 1);
    const rawMGTrigger = Boolean(intent?.fireMG || (mgIsPrimary && intent?.fireCannon));
    // Classes without a separate main cannon lose their only weapon when 'gun' dies;
    // MBTs/heavy keep the coax MG when the main gun is knocked out.
    const mgWeaponOut = (!this.stats.hasMainCannon || dualWeapon) && gunSt === 'destroyed';
    const wantsMG = Boolean(
      rawMGTrigger && this.stats.hasCoaxMG && !this.mgOverheated && !gunnerDisabled && !mgWeaponOut
    );
    this.dispersionMult = gunSt === 'damaged' ? 2.5 : 1.0;
    const loaderSt = mst('loader');
    const reloadMult =
      (launcherSt === 'damaged' ? 2 : 1) *
      (loaderSt === 'destroyed' ? 1.6 : loaderSt === 'damaged' ? 1.43 : 1);
    const canFirePrimary = !primaryOut && !gunnerOut;

    if (this.stats.infiniteMG) {
      this.mgHeat = 0;
      this.mgOverheated = false;
    } else if (!wantsMG) {
      const coolRate = (this.mgOverheated ? 0.32 : 0.44) * (this.isHuman ? 2 : 1);
      this.mgHeat = Math.max(0, this.mgHeat - coolRate * safeDt);
      if (this.mgOverheated && this.mgHeat <= 0.15) {
        this.mgOverheated = false;
      }
    }

    if (airborne) {
      if (this.stats.airModel === 'jet') {
        this.stepJetFlight(safeDt, intent, world, mobilityMult, driverOut, mst('engine') === 'destroyed', callbacks?.onCrashExplosion, callbacks?.onTrackDust);
      } else {
        this.stepFlight(safeDt, intent, world, mobilityMult, driverOut, mst('engine') === 'destroyed', callbacks?.onCrashExplosion);
      }
      if (!this.alive) return;
    } else {
    this.rig.spinRotors?.(safeDt);
    // Water adds drag gradually, so momentum carries the vehicle across the bank.
    const waterDepth = world.getWaterDepthAt?.(this.position.x, this.position.z) ?? 0;
    const fordT = clamp(waterDepth / 1.1, 0, 1);
    const driveScale = this.isHuman ? playerDriveScale(this.stats.vehicleClass) : 0.6;
    const accelMul = (1 - 0.12 * fordT) * driveScale;

    const rawThrottle = intent ? clamp(intent.throttle, -1, 1) : 0;
    const rawSteer = intent ? clamp(intent.steer, -1, 1) : 0;
    const throttle = rawThrottle * mobilityMult;
    const steer = rawSteer * turnMult + wheelPull * Math.min(1, Math.abs(this.speed) / 4);
    const brake = Boolean(intent?.brake) || tracksSevered || driverOut;

    this.prevSpeed = this.speed;
    if (brake) {
      const decel = this.stats.brakeDecel * safeDt;
      if (Math.abs(this.speed) <= decel) this.speed = 0;
      else this.speed -= Math.sign(this.speed) * decel;
    } else if (Math.abs(throttle) > 0.02) {
      const maxFwd = this.stats.maxForwardSpeed * driveScale * mobilityMult;
      const maxRev = this.stats.maxReverseSpeed * driveScale * mobilityMult;
      if (throttle > 0) {
        const accel = this.speed < 0 ? this.stats.brakeDecel : this.stats.forwardAccel * mobilityMult * accelMul;
        this.speed = Math.min(maxFwd, this.speed + accel * rawThrottle * safeDt);
      } else {
        const accel = this.speed > 0 ? this.stats.brakeDecel : this.stats.reverseAccel * mobilityMult * accelMul;
        this.speed = Math.max(-maxRev, this.speed + accel * rawThrottle * safeDt);
      }
    } else {
      const drag = (this.isHuman ? 4.4 : 6.2) * safeDt;
      if (Math.abs(this.speed) <= drag) this.speed = 0;
      else this.speed -= Math.sign(this.speed) * drag;
    }
    this.speed *= Math.exp(-fordT * (this.stats.drive === 'wheeled' ? 0.23 : 0.18) * safeDt);

    const roadBoost = 1.0 + 0.08 * world.getRoadFactorAt(this.position.x, this.position.z);
    const effectiveSpeed = this.speed * roadBoost;

    const isWheeled = this.stats.drive === 'wheeled';
    let angularVel = 0;
    let lateralAccel = 0;

    if (isWheeled) {
      // Bicycle model: smoothed steer angle, speed-dependent max steer, no turn-on-spot
      const speedFrac = Math.min(1, Math.abs(this.speed) / Math.max(1, this.stats.maxForwardSpeed * driveScale));
      const maxSteer = lerp(0.6, 0.25, speedFrac);
      const steerTarget = steer * maxSteer;
      this.steerAngle += (steerTarget - this.steerAngle) * (1 - Math.exp(-10 * safeDt));
      const wheelbase = this.stats.wheelbase ?? 3.0;
      angularVel = (this.speed / wheelbase) * Math.tan(this.steerAngle);
      lateralAccel = angularVel * this.speed;
      this.hullYaw = wrapAnglePi(this.hullYaw + angularVel * safeDt);

      // Body roll from lateral acceleration (consumed by alignHullToTerrain's spring)
      this.suspRollTarget = clamp(-lateralAccel * 0.0065, -0.07, 0.07);
    } else {
      const reverseSteerSign = this.speed < -0.6 ? -1 : 1;
      angularVel = steer * reverseSteerSign * this.stats.hullTurnRate;
      this.hullYaw = wrapAnglePi(this.hullYaw + angularVel * safeDt);
    }

    const sinH = Math.sin(this.hullYaw);
    const cosH = Math.cos(this.hullYaw);
    let slip = 0;
    if (this.isHuman && Math.abs(effectiveSpeed) > 0.12) {
      // Keep some sideways momentum as the hull rotates, then recover grip.
      const oldSlip = -cosH * this.velocity.x + sinH * this.velocity.z;
      const grip = (brake ? 1.4 : isWheeled ? 1.8 : 2.6) * (1 - 0.45 * fordT);
      const maxSlip = Math.abs(effectiveSpeed) * (brake ? 0.78 : 0.62);
      slip = clamp(oldSlip * Math.exp(-grip * safeDt), -maxSlip, maxSlip);
    }
    this.velocity.set(sinH * effectiveSpeed - cosH * slip, 0, cosH * effectiveSpeed + sinH * slip);

    this.position.x += this.velocity.x * safeDt;
    this.position.z += this.velocity.z * safeDt;

    const bound = world.worldHalfSize - 8;
    if (Math.abs(this.position.x) > bound) {
      this.position.x = Math.sign(this.position.x) * bound;
      this.speed *= 0.65;
    }
    if (Math.abs(this.position.z) > bound) {
      this.position.z = Math.sign(this.position.z) * bound;
      this.speed *= 0.65;
    }

    this.resolveCollisions(world, allTanks);
    if (Math.abs(this.speed * roadBoost) < Math.abs(effectiveSpeed)) {
      this.velocity.mulScalar(Math.abs(this.speed * roadBoost / effectiveSpeed));
    }

    const longitudinalAccel = (this.speed - this.prevSpeed) / Math.max(safeDt, 0.001);
    this.alignHullToTerrain(world, safeDt, longitudinalAccel);

    if (this.rig.wheels.length > 0) {
      if (isWheeled) {
        // Wheel spin = distance travelled / radius; front steer nodes yaw with steerAngle
        this.wheelDistAccum += effectiveSpeed * safeDt;
        for (const w of this.rig.wheels) {
          setLocalEulerRad(w.node, this.wheelDistAccum / w.radius, 0, 0);
        }
        for (const s of this.rig.steerNodes) {
          setLocalEulerRad(s, 0, this.steerAngle, 0);
        }
      } else if (Math.abs(effectiveSpeed) > 0.01 || Math.abs(angularVel) > 0.01) {
        const halfTrack = 1.45;
        const vLeft = effectiveSpeed - angularVel * halfTrack;
        const vRight = effectiveSpeed + angularVel * halfTrack;
        for (const track of this.rig.tracks ?? []) {
          if (mst(track.side === 'L' ? 'track_left' : 'track_right') !== 'destroyed') {
            track.advance((track.side === 'L' ? vLeft : vRight) * safeDt);
          }
        }
        for (const w of this.rig.wheels) {
          const trackV = w.side === 'L' ? vLeft : vRight;
          const angle = (this.wheelSpin.get(w.node) ?? 0) + trackV * safeDt / w.radius;
          this.wheelSpin.set(w.node, angle);
          setLocalEulerRad(w.node, angle, 0, 0);
        }
      }
    }

    const absSpd = Math.abs(effectiveSpeed);
    if (absSpd > 2.5 && (callbacks?.onTrackDust || callbacks?.onWaterWake)) {
      this.dustAccum += safeDt;
      if (this.dustAccum >= (waterDepth > 0.01 ? 0.085 : 0.115)) {
        this.dustAccum = 0;
        const bow = this.stats.hullHalfLength * 0.77 * Math.sign(effectiveSpeed);
        const side = this.stats.hullHalfWidth * 0.8;
        const intensity = clamp(absSpd / this.stats.maxForwardSpeed, 0.16, 1);
        for (let sideSign = -1; sideSign <= 1; sideSign += 2) {
          const sx = -cosH * sideSign, sz = sinH * sideSign;
          for (let end = -1; end <= 1; end += 2) {
            const x = this.position.x + sinH * bow * end + sx * side;
            const z = this.position.z + cosH * bow * end + sz * side;
            const depth = world.getWaterDepthAt?.(x, z) ?? 0;
            if (depth > 0.025 && callbacks.onWaterWake) {
              const k = intensity * clamp(depth * 2.4, 0.18, 1);
              const spray = end === 1 ? absSpd * 0.29 : absSpd * 0.08;
              _tmpVecA.set(x, (world.getWaterLevelAt?.(x, z) ?? world.getHeightAt(x, z) + depth) + 0.05, z);
              callbacks.onWaterWake(_tmpVecA, k, sx * spray + this.velocity.x * 0.12, sz * spray + this.velocity.z * 0.12, end === 1);
            } else if (end === -1 && depth <= 0.025) {
              _tmpVecA.set(x, this.position.y + 0.25, z);
              callbacks.onTrackDust?.(_tmpVecA, intensity);
            }
          }
        }
      }
    }
    }

    if (intent) {
      this.updateTurretAndGunAim(intent.aimPoint, safeDt);
    }
    if (this.stats.airModel !== 'jet') this.rig.articulate?.(this.gunPitch);

    const recoilSpringK = 95;
    const recoilDamp = 16;
    const recoilAcc = -recoilSpringK * this.barrelRecoilZ - recoilDamp * this.barrelRecoilVel;
    this.barrelRecoilVel += recoilAcc * safeDt;
    this.barrelRecoilZ += this.barrelRecoilVel * safeDt;
    if (this.barrelRecoilZ > 0.01) this.barrelRecoilZ = 0.01;
    const recoilPos = this.rig.gunRecoilGroup.getLocalPosition();
    this.rig.gunRecoilGroup.setLocalPosition(recoilPos.x, recoilPos.y, this.barrelRecoilZ);

    // Guided-munition seeker: scan/track while the rocket class is active and
    // no salvo is in flight. Frozen during a salvo (each rocket already carries
    // the lock captured at trigger time).
    if (
      this.stats.salvoSize &&
      this.activeShell.guidance &&
      intent &&
      !this.salvoActive
    ) {
      this._updateSeeker(intent, world, allTanks, safeDt, seekerExtras);
    }

    // Fire main cannon (Normal MBT & Heavy Tank) or rocket pod salvo (MLRS)
    if (this.stats.hasMainCannon) {
      const canFireCannon = canFirePrimary;

      if (this.stats.salvoSize) {
        const salvoSize = this.stats.salvoSize;
        // Pod reload finished -> all tubes visible again
        if (!this.salvoActive && this.cannonCooldown <= 0 && this._rocketsLeft < salvoSize) {
          this._rocketsLeft = salvoSize;
          this._setRocketMeshesVisible(true);
        }

        if (this.salvoActive) {
          this.salvoTimer -= safeDt;
          if (this.salvoTimer <= 0 && this._rocketsLeft > 0 && canFireCannon) {
            this._fireNextRocket(callbacks);
            this.salvoTimer = (this.stats.salvoInterval ?? 0.28) * (this.isHuman ? 0.5 : 1);
          }
          if (this._rocketsLeft <= 0 || !canFireCannon) {
            this.salvoActive = false;
            if (this._rocketsLeft <= 0) {
              this.cannonCooldown = this.cannonReloadDuration * reloadMult;
            }
          }
        } else if (
          intent?.fireCannon && !mgIsPrimary &&
          this.cannonCooldown <= 0 &&
          this._rocketsLeft > 0 &&
          canFireCannon
        ) {
          this.salvoActive = true;
          this.salvoTimer = 0;
          this.salvoFired = 0;
          this.salvoSpec = this.activeShell;
          this.salvoGuideTarget = this.seekerLocked ? this.seekerTarget : null;
          if (this.stats.salvoInterval === 0) {
            while (this._rocketsLeft > 0) this._fireNextRocket(callbacks);
            this.salvoActive = false;
            this.cannonCooldown = this.cannonReloadDuration * reloadMult;
          }
        }
      } else if (intent?.fireCannon && this.cannonCooldown <= 0 && canFireCannon) {
        this.cannonCooldown = this.cannonReloadDuration * reloadMult;
        this.getMuzzleWorld(_tmpVecA, _tmpVecB);
        callbacks?.onFireCannon?.(this, _tmpVecA, _tmpVecB, this.activeShell);
      }
    }

    // Fire Coax MG (Normal/Heavy) OR Primary Infinite-Ammo 30mm Chain-Gun (IFV)
    if (wantsMG) this.rig.spinGatling?.(safeDt);
    if (wantsMG && this.mgCooldown <= 0) {
      this.mgCooldown = this.stats.mgFireInterval * (this.isHuman ? 0.5 : 1);
      if (!this.stats.infiniteMG) {
        this.mgHeat = Math.min(1, this.mgHeat + 0.032);
        if (this.mgHeat >= 1) {
          this.mgOverheated = true;
        }
      } else {
        // Subtle crisp chain-gun barrel recoil on IFV!
        this.barrelRecoilZ = -0.09;
        this.barrelRecoilVel = -0.6;
      }
      this.getCoaxWorld(_tmpVecA, _tmpVecB);
      callbacks?.onFireMG?.(
        this,
        _tmpVecA,
        _tmpVecB,
        dualWeapon ? this.stats.shells[1] : mgIsPrimary ? this.activeShell : undefined
      );
    }
  }

  private stepFlight(
    dt: number,
    intent: TankIntent | null,
    world: TerrainQuery,
    mobility: number,
    pilotOut: boolean,
    engineOut: boolean,
    onCrashExplosion?: (pos: Vec3) => void
  ): void {
    if (!pilotOut && intent?.collectiveAdjust) {
      this.flightThrottle = clamp(this.flightThrottle + intent.collectiveAdjust * dt * 0.9, 0, 1);
    }
    const rotorDt = dt * (engineOut ? 0.22 : 0.42 + this.flightThrottle * 0.7);
    this.rig.spinRotors?.(rotorDt);
    this.rotorAngle += 35 * rotorDt;
    const yaw = intent?.flightYaw;
    if (yaw !== undefined && !pilotOut) {
      const maxStep = this.stats.hullTurnRate * AIRCRAFT_ROTATION_GAIN * dt;
      const movement = wrapAnglePi(yaw - this.hullYaw) * (1 - Math.exp(-3.7 * AIRCRAFT_ROTATION_GAIN * dt));
      this.hullYaw = wrapAnglePi(this.hullYaw + clamp(movement, -maxStep, maxStep));
    }
    const p = this.position;
    const waterDepth = world.getWaterDepthAt?.(p.x, p.z) ?? 0;
    const ground = world.getHeightAt(p.x, p.z) + waterDepth;
    const grounded = p.y <= ground + 0.025;
    if (p.y > ground + 2.2) this.hasLiftedOff = true;
    const sin = Math.sin(this.hullYaw), cos = Math.cos(this.hullYaw);
    const v = this.velocity;
    const forwardSpeed = v.x * sin + v.z * cos;
    const sideSpeed = v.x * cos - v.z * sin;
    const pose = this.hullTilt;
    const control = pilotOut || engineOut ? 0 : Math.sqrt(mobility);
    const cyclicStep = Math.min(1, this.stats.hullTurnRate / 3) * AIRCRAFT_ROTATION_GAIN * dt;
    // Cyclic settings stay where the pilot leaves them; opposite input levels the craft.
    pose.x = wrapAnglePi(pose.x + ((intent?.throttle ?? 0) * 0.95 * cyclicStep + (intent?.flightPitchDelta ?? 0)) * control);
    pose.z = wrapAnglePi(pose.z + ((intent?.flightRollDelta ?? 0) - (intent?.steer ?? 0) * 0.9 * cyclicStep) * control);

    // The rotor pushes along the aircraft's tilted up vector. Drag and thrust,
    // not key state, determine velocity. Nothing adjusts throttle to hold altitude.
    const rotor = applyQuat(_tmpVecA.set(0, 1, 0), quatFromEuler(_tmpQuat, pose.x, pose.y, pose.z, 'YXZ'));
    setLocalEulerRad(this.rig.hullTiltGroup, pose.x, pose.y, pose.z, 'YXZ');
    const gravity = 9.81;
    const collective = engineOut ? 0 : this.flightThrottle * 23 * mobility;
    const dragF = forwardSpeed * (0.09 + Math.abs(forwardSpeed) * (forwardSpeed < 0 ? 0.006 : 0.0018));
    const dragS = sideSpeed * (0.16 + Math.abs(sideSpeed) * 0.004);
    const f = rotor.z * collective - dragF;
    const s = rotor.x * collective - dragS;
    v.x += (f * sin + s * cos) * dt;
    v.z += (f * cos - s * sin) * dt;
    v.y += (rotor.y * collective - gravity - v.y * (engineOut ? 0.57 : 0.17)) * dt;
    if (grounded && v.y <= 0) {
      const skidFriction = Math.exp(-7 * dt);
      v.x *= skidFriction;
      v.z *= skidFriction;
    }
    const distance = v.length() * dt;
    if (distance > 0.001) {
      const center = _tmpVecA.copy(p);
      center.y += 1.2;
      const hit = world.raycastWorld(center, _tmpVecB.copy(v).normalize(), distance + 0.75);
      if (hit?.hitKind === 'obstacle') {
        const inward = v.dot(hit.normal);
        if (this.hasLiftedOff && !hit.obstacle?.lightCover && -inward > 9.5) {
          this._dkHitPoint.copy(hit.point);
          onCrashExplosion?.(this._dkHitPoint);
          this.killTank(true, 'OBSTACLE IMPACT');
          return;
        }
        if (inward < 0) v.addScaled(hit.normal, -inward).mulScalar(0.72);
      }
    }
    p.addScaled(v, dt);
    this.enforceEnemyBaseDome(world, true);
    const limit = world.worldHalfSize - 8;
    if (Math.abs(p.x) > limit) { p.x = Math.sign(p.x) * limit; v.x = 0; }
    if (Math.abs(p.z) > limit) { p.z = Math.sign(p.z) * limit; v.z = 0; }
    if (p.y > 1300) { p.y = 1300; v.y = Math.min(0, v.y); }
    const nextWater = world.getWaterDepthAt?.(p.x, p.z) ?? 0;
    const floor = world.getHeightAt(p.x, p.z) + nextWater;
    if (p.y <= floor + 0.06) {
      const horizSpd = Math.hypot(v.x, v.z);
      const inWater = nextWater > 0.25;
      const rotorGroundStrike = rotor.y < 0.85 && (this.hasLiftedOff || this.flightThrottle > 0.15);
      const hardSlam = v.y < -5.2;
      const fastCrash = this.hasLiftedOff && horizSpd > 10.5;
      const deadEngineCrash = engineOut && this.hasLiftedOff;
      if (inWater || rotorGroundStrike || hardSlam || fastCrash || deadEngineCrash) {
        p.y = floor;
        this._dkHitPoint.set(p.x, p.y + 0.8, p.z);
        onCrashExplosion?.(this._dkHitPoint);
        const reason = inWater
          ? 'CRASHED INTO WATER'
          : rotorGroundStrike
            ? 'ROTOR STRIKE'
            : deadEngineCrash
              ? 'ENGINE FAILURE CRASH'
              : 'GROUND IMPACT';
        this.killTank(true, reason);
        return;
      }
      // Safe controlled touchdown: settle cleanly onto skids with strong braking and auto-leveling
      p.y = floor;
      v.y = Math.max(0, v.y);
      const skidBrake = Math.exp(-7 * dt);
      v.x *= skidBrake;
      v.z *= skidBrake;
      if (this.hasLiftedOff) {
        const levelDecay = Math.exp(-6.5 * dt);
        pose.x *= levelDecay;
        pose.z *= levelDecay;
        setLocalEulerRad(this.rig.hullTiltGroup, pose.x, pose.y, pose.z, 'YXZ');
      }
      if (this.hasLiftedOff && Math.hypot(v.x, v.z) < 2.5 && Math.abs(pose.x) < 0.04 && Math.abs(pose.z) < 0.04) {
        this.hasLiftedOff = false;
      }
    }
    this.speed = Math.hypot(v.x, v.z);
    this.root.setLocalPosition(p);
    setLocalEulerRad(this.root, 0, this.hullYaw, 0);
  }

  /**
   * Fixed-wing 5th-gen fighter jet flight model (F-22 Raptor).
   * - W/S adjust throttle (collectiveAdjust).
   * - Cursor orientation (flightYaw / flightAimPitch) or keyboard A/D/arrows steer pitch, yaw, and coordinated bank.
   * - Shift engages 2D thrust-vectoring High-Alpha (post-stall Cobra / J-turn) mode: 2.5x nose rotation authority
   *   and loose aerodynamic velocity coupling so the jet can whip its nose 75°+ off its flight path.
   */
  private stepJetFlight(
    dt: number,
    intent: TankIntent | null,
    world: TerrainQuery,
    mobility: number,
    pilotOut: boolean,
    engineOut: boolean,
    onCrashExplosion?: (pos: Vec3) => void,
    onVapor?: (pos: Vec3, intensity01: number) => void
  ): void {
    // True 0.0 .. 1.0 throttle — no artificial airborne throttle floor!
    if (!pilotOut && intent?.collectiveAdjust) {
      this.flightThrottle = clamp(this.flightThrottle + intent.collectiveAdjust * dt * 0.85, 0, 1);
    }
    const airbrake = !pilotOut && this.flightThrottle <= 0.02 && (intent?.collectiveAdjust ?? 0) < -0.1;

    const p = this.position;
    const v = this.velocity;
    const pose = this.hullTilt;
    const waterDepth = world.getWaterDepthAt?.(p.x, p.z) ?? 0;
    const ground = world.getHeightAt(p.x, p.z) + waterDepth;
    if (p.y > ground + 3.2) this.hasLiftedOff = true;

    const control = pilotOut || engineOut ? 0 : Math.sqrt(mobility);
    const highAlpha = Boolean(intent?.highAlpha && this.hasLiftedOff && control > 0.2);
    this.highAlphaActive = highAlpha;
    const onRunwayRollout = p.y <= ground + 0.14 && this.flightThrottle < 0.25;

    // 1. Nose Orientation: Mouse aim + A/D keyboard roll/steering + Arrow pitch + Shift high-alpha boost
    const preAirSpd = v.length();
    const aeroAuth = !this.hasLiftedOff
      ? 1.0
      : highAlpha
        ? Math.max(0.28, this.flightThrottle)
        : clamp(preAirSpd / 26, 0.2, 1.0);
    const yawRateCap = (highAlpha ? 3.8 : 1.75) * control * aeroAuth;
    const pitchRateCap = (highAlpha ? 4.4 : 2.15) * control * aeroAuth;
    const rollRateCap = (highAlpha ? 5.0 : 3.6) * control * aeroAuth;

    const kbRoll = -(intent?.steer ?? 0); // A (+1 steer) rolls left (-z), D (-1 steer) rolls right (+z)
    const kbPitch = intent?.throttle ?? 0; // ArrowUp/Down direct pitch when provided
    const hasManualRoll = Math.abs(kbRoll) > 0.05 || Math.abs(intent?.flightRollDelta ?? 0) > 0.0005;

    let yawDelta = 0;
    if (intent?.flightYaw !== undefined && control > 0) {
      const yawErr = wrapAnglePi(intent.flightYaw - this.hullYaw);
      const yawResp = highAlpha ? 6.8 : 3.4;
      yawDelta = clamp(yawErr * (1 - Math.exp(-yawResp * dt)), -yawRateCap * dt, yawRateCap * dt);
      this.hullYaw = wrapAnglePi(this.hullYaw + yawDelta);
      // Coordinated auto-bank into cursor turns when airborne (yields to explicit A/D roll and runway rollout)
      if (this.hasLiftedOff && !onRunwayRollout && !hasManualRoll) {
        const targetBank = clamp(-yawErr * (highAlpha ? 1.1 : 1.55), -1.18, 1.18);
        const bankErr = wrapAnglePi(targetBank - pose.z);
        pose.z = wrapAnglePi(pose.z + clamp(bankErr * (1 - Math.exp(-5.5 * dt)), -rollRateCap * dt, rollRateCap * dt));
      }
    }

    if (hasManualRoll && control > 0) {
      if (!this.hasLiftedOff || onRunwayRollout) {
        this.hullYaw = wrapAnglePi(this.hullYaw + (intent?.steer ?? 0) * 1.4 * dt);
        pose.z *= Math.exp(-9 * dt);
      } else {
        const rStep = kbRoll * rollRateCap * 0.85 * dt + (intent?.flightRollDelta ?? 0) * control;
        pose.z = wrapAnglePi(pose.z + rStep);
        this.hullYaw = wrapAnglePi(this.hullYaw - Math.sin(pose.z) * (highAlpha ? 1.9 : 1.35) * dt);
      }
    } else if (!this.hasLiftedOff || onRunwayRollout) {
      // Keep wings level while rolling on runway
      pose.z *= Math.exp(-9 * dt);
    }

    // Pitch: mouse pitch target (`-flightAimPitch` because negative pose.x pitches nose UP in PlayCanvas)
    // plus optional keyboard pitch deltas.
    if (control > 0) {
      if (Math.abs(kbPitch) > 0.05) {
        pose.x = wrapAnglePi(pose.x + kbPitch * pitchRateCap * 0.75 * dt);
      } else if (intent?.flightAimPitch !== undefined) {
        const desiredPoseX = onRunwayRollout
          ? clamp(-intent.flightAimPitch, -0.02, 0.02)
          : this.hasLiftedOff
            ? wrapAnglePi(-intent.flightAimPitch)
            : clamp(-intent.flightAimPitch, -0.32, 0.02); // on ground: can pull nose up for takeoff, never dig into dirt
        const pErr = wrapAnglePi(desiredPoseX - pose.x);
        const pResp = highAlpha ? 7.5 : 4.2;
        pose.x = wrapAnglePi(pose.x + clamp(pErr * (1 - Math.exp(-pResp * dt)), -pitchRateCap * dt, pitchRateCap * dt));
      } else if (Math.abs(intent?.flightPitchDelta ?? 0) > 0.0001) {
        pose.x = wrapAnglePi(pose.x + (intent?.flightPitchDelta ?? 0) * control);
      }
    }

    // 2. Energy-Conserving Fixed-Wing Aerodynamics + Twin F119 Propulsion
    const sinH = Math.sin(this.hullYaw), cosH = Math.cos(this.hullYaw);
    quatFromEuler(_tmpQuat, pose.x, pose.y, pose.z, 'YXZ');
    // World-space nose forward vector from (hullYaw, pose.x, pose.z)
    applyQuat(_tmpVecA.set(0, 0, 1), _tmpQuat);
    const noseX = _tmpVecA.x * cosH + _tmpVecA.z * sinH;
    const noseY = _tmpVecA.y;
    const noseZ = -_tmpVecA.x * sinH + _tmpVecA.z * cosH;
    // World-space local UP vector (wingUp)
    applyQuat(_tmpVecB.set(0, 1, 0), _tmpQuat);
    const upX = _tmpVecB.x * cosH + _tmpVecB.z * sinH;
    const upY = _tmpVecB.y;
    const upZ = -_tmpVecB.x * sinH + _tmpVecB.z * cosH;

    const maxJetSpd = this.stats.maxForwardSpeed * (this.isHuman ? 1 : 0.72);

    if (!this.hasLiftedOff) {
      // Runway taxi, braking, takeoff acceleration & rotation
      const thrustAcc = engineOut ? 0 : this.flightThrottle * 36.0 * mobility;
      const fwdSpd = Math.max(0, v.x * sinH + v.z * cosH);
      const wheelBrake = this.flightThrottle < 0.1
        ? (airbrake || (intent?.collectiveAdjust ?? 0) < -0.1 ? 18.0 : 8.5)
        : 0;
      const rollDrag = 0.00145 * fwdSpd * fwdSpd + 0.12 * fwdSpd + wheelBrake;
      const nextFwd = clamp(fwdSpd + (thrustAcc - rollDrag) * dt, 0, maxJetSpd);
      if (this.flightThrottle > 0.35 && nextFwd > 26 && (pose.x < -0.04 || this.flightThrottle > 0.55)) {
        const climbPitch = Math.max(0.22, -pose.x);
        v.set(sinH * nextFwd * Math.cos(climbPitch), nextFwd * Math.sin(climbPitch), cosH * nextFwd * Math.cos(climbPitch));
      } else {
        v.set(sinH * nextFwd, Math.max(0, v.y), cosH * nextFwd);
      }
    } else {
      // Airborne fixed-wing physics: true gravity + thrust along nose + wing lift along wingUp + drag + stall
      const airSpeed = v.length();
      const dotNose = v.x * noseX + v.y * noseY + v.z * noseZ;
      const vFwd = Math.max(0, dotNose);
      const cosAoA = airSpeed > 1.5 ? clamp(dotNose / airSpeed, -1, 1) : 1;
      const sinAoASq = Math.max(0, 1 - cosAoA * cosAoA);

      // (a) Gravity ALWAYS acts on the jet (climbing trades kinetic energy for altitude; diving accelerates!)
      v.y -= 9.81 * dt;

      // (b) Real Engine Thrust strictly along the nose forward vector (0 when throttle = 0!)
      const thrustAcc = engineOut ? 0 : this.flightThrottle * 29.0 * mobility;
      v.x += noseX * thrustAcc * dt;
      v.y += noseY * thrustAcc * dt;
      v.z += noseZ * thrustAcc * dt;

      // (c) Real Aerodynamic Wing Lift along wingUp, scaled by dynamic pressure.
      //     When pitching straight up (upY ~= 0), wing lift produces ZERO vertical lift!
      const qDyn = clamp((vFwd / 34) * (vFwd / 34), 0, 1.25);
      const rawLift = 9.81 * qDyn * clamp(upY, -0.3, 1.0);
      // Cap positive lift to 1G when already level/climbing so level cruise never balloons upward,
      // while allowing up to 1.25G when banked or arresting sink.
      const liftAcc = (upY > 0.05 && v.y > noseY * vFwd - 0.5)
        ? Math.min(rawLift, 9.81 * clamp(upY, 0, 1))
        : rawLift;
      v.x += upX * liftAcc * dt;
      v.y += upY * liftAcc * dt;
      v.z += upZ * liftAcc * dt;

      // Gentle level-flight vertical damping ONLY when wings & nose are level and airspeed > 34 m/s
      if (upY > 0.85 && Math.abs(noseY) < 0.18 && vFwd > 34) {
        v.y += (noseY * vFwd - v.y) * (1 - Math.exp(-2.4 * dt));
      }

      // (d) Aerodynamic Drag: parasitic + high-AoA induced + airbrake at 0 throttle
      const spdPost = v.length();
      if (spdPost > 0.05) {
        const parasiticDrag = 0.00145 * spdPost * spdPost;
        const inducedDrag = sinAoASq * (highAlpha ? 24 : 13) * clamp(spdPost / 25, 0.2, 1.5);
        const airbrakeDrag = airbrake ? 7.5 : 0;
        const totalDecel = (parasiticDrag + inducedDrag + airbrakeDrag) * dt;
        const nextSpd = Math.max(0, spdPost - totalDecel);
        v.mulScalar(nextSpd / spdPost);
      }

      // (e) Aerodynamic Velocity-to-Nose Alignment (pure direction rotation preserving exact speed — no fake speed floor!)
      const curSpd = v.length();
      const postDotNose = v.x * noseX + v.y * noseY + v.z * noseZ;
      if (curSpd > 6 && postDotNose > 2) {
        const alignRate = (engineOut ? 0.5 : highAlpha ? 0.85 : 4.2) * clamp(vFwd / 40, 0.15, 1.0);
        const alignT = 1 - Math.exp(-alignRate * dt);
        v.x += (noseX * curSpd - v.x) * alignT;
        v.y += (noseY * curSpd - v.y) * alignT;
        v.z += (noseZ * curSpd - v.z) * alignT;
        const alignedLen = v.length();
        if (alignedLen > 0.001) v.mulScalar(curSpd / alignedLen);
      }

      // (f) Stall Physics (at low forward airspeed < 24 m/s, above ground effect): nose droops gently toward downward velocity vector
      if (vFwd < 24 && !(highAlpha && this.flightThrottle > 0.55) && p.y > ground + 12.0) {
        const stallFrac = clamp((24 - vFwd) / 18, 0, 1);
        const horizSpd = Math.hypot(v.x, v.z);
        const velPitch = Math.atan2(v.y, Math.max(2, horizSpd));
        const targetDroopPoseX = clamp(-velPitch, 0.18, 1.05);
        if (pose.x < targetDroopPoseX) {
          pose.x = wrapAnglePi(pose.x + Math.min(targetDroopPoseX - pose.x, stallFrac * 2.1 * dt));
        }
      }

      // Clamp maximum airspeed
      const finalSpd = v.length();
      if (finalSpd > maxJetSpd * 1.1) v.mulScalar((maxJetSpd * 1.1) / finalSpd);

      // Subtle wingtip condensation vapor during high-alpha / high-G maneuvers
      if ((highAlpha || sinAoASq > 0.14) && curSpd > 30 && onVapor) {
        this.jetVaporAccum += dt;
        if (this.jetVaporAccum >= 0.05) {
          this.jetVaporAccum = 0;
          const rx = -cosH, rz = sinH;
          for (const side of [-1, 1]) {
            _tmpVecB.set(p.x + rx * side * 3.7, p.y + 1.2, p.z + rz * side * 3.7);
            onVapor(_tmpVecB, highAlpha ? 0.55 : 0.32);
          }
        }
      }
    }

    // 3. Obstacle impact check (explodes on solid hit once airborne!)
    const stepDist = v.length() * dt;
    if (stepDist > 0.001) {
      const center = _tmpVecA.copy(p);
      center.y += 1.25;
      const hit = world.raycastWorld(center, _tmpVecB.copy(v).normalize(), stepDist + 1.2);
      if (hit?.hitKind === 'obstacle') {
        const inward = v.dot(hit.normal);
        if (this.hasLiftedOff && !hit.obstacle?.lightCover && -inward > 9.5) {
          this._dkHitPoint.copy(hit.point);
          onCrashExplosion?.(this._dkHitPoint);
          this.killTank(true, 'OBSTACLE IMPACT');
          return;
        }
        if (inward < 0) v.addScaled(hit.normal, -inward).mulScalar(0.75);
      }
    }

    p.addScaled(v, dt);

    this.enforceEnemyBaseDome(world, true);
    // Soft-turn / map boundary clamp (keep jets inside playable airspace, 1300m ceiling)
    const limit = world.worldHalfSize - 10;
    if (Math.abs(p.x) > limit) { p.x = Math.sign(p.x) * limit; v.x = -Math.sign(p.x) * Math.abs(v.x) * 0.5; }
    if (Math.abs(p.z) > limit) { p.z = Math.sign(p.z) * limit; v.z = -Math.sign(p.z) * Math.abs(v.z) * 0.5; }
    if (p.y > 1300) { p.y = 1300; v.y = Math.min(0, v.y); }

    const nextWater = world.getWaterDepthAt?.(p.x, p.z) ?? 0;
    const floor = world.getHeightAt(p.x, p.z) + nextWater;
    if (p.y <= floor + 0.08) {
      const speedNow = v.length();
      const inWater = nextWater > 0.25;
      const safeTouchdown =
        !inWater &&
        !engineOut &&
        Math.abs(pose.z) <= 0.38 &&
        pose.x >= -0.40 &&
        pose.x <= 0.20 &&
        v.y >= -7.5 &&
        speedNow <= 68;
      if (inWater || (this.hasLiftedOff && !safeTouchdown)) {
        p.y = floor;
        this._dkHitPoint.set(p.x, p.y + 0.9, p.z);
        onCrashExplosion?.(this._dkHitPoint);
        const reason = inWater
          ? 'CRASHED INTO WATER'
          : engineOut
            ? 'ENGINE FAILURE CRASH'
            : Math.abs(pose.z) > 0.36
              ? 'WING STRIKE'
              : 'GROUND IMPACT';
        this.killTank(true, reason);
        return;
      }
      // Safe controlled jet landing & runway rollout!
      p.y = floor;
      v.y = Math.max(0, v.y);
      pose.z *= Math.exp(-9 * dt);
      if (this.flightThrottle < 0.35 || pose.x > 0) {
        pose.x *= Math.exp(-7 * dt);
      }
      if (this.hasLiftedOff) {
        const horizSpd = Math.hypot(v.x, v.z);
        if (horizSpd > 0.01) {
          const wheelBrake = this.flightThrottle < 0.1
            ? (airbrake || (intent?.collectiveAdjust ?? 0) < -0.1 ? 18.0 : 9.5)
            : 0.4;
          const decel = (wheelBrake + 0.002 * horizSpd * horizSpd) * dt;
          const nextH = Math.max(0, horizSpd - decel);
          const scale = nextH / horizSpd;
          v.x *= scale;
          v.z *= scale;
        }
        if (Math.hypot(v.x, v.z) < 22) {
          this.hasLiftedOff = false;
        }
      }
    }

    const aglAfter = Math.max(0, p.y - floor);
    this.speed = v.length();
    const gearDown = !this.hasLiftedOff || (aglAfter < 26 && this.speed < 68);
    this.rig.setGear?.(gearDown);

    this.root.setLocalPosition(p);
    setLocalEulerRad(this.root, 0, this.hullYaw, 0);
    setLocalEulerRad(this.rig.hullTiltGroup, pose.x, pose.y, pose.z, 'YXZ');
    this.rig.spinRotors?.(dt * (0.4 + this.flightThrottle * 0.9));
    this.rig.articulate?.(engineOut ? 0 : this.flightThrottle);
  }

  private updateTurretAndGunAim(worldAimPoint: Vec3, dt: number): void {
    const rtGunner = this.modules.get('gunner');
    if (rtGunner && rtGunner.integrity <= 0) return; // gunner out: no aiming

    const rtRing = this.modules.get('turret_ring');
    const ringFactor =
      (rtRing && rtRing.integrity <= 0 ? 0 : rtRing && rtRing.integrity <= 0.6 ? 0.5 : 1) *
      (rtGunner && rtGunner.integrity > 0 && rtGunner.integrity <= 0.6 ? 0.7 : 1);

    _tmpVecA.copy(worldAimPoint);
    worldToLocal(this.rig.hullTiltGroup, _tmpVecA);

    const tp = this.rig.turretPivot.getLocalPosition();
    const dx = _tmpVecA.x - tp.x;
    const dz = _tmpVecA.z - tp.z;
    const desiredRelYaw = Math.atan2(dx, dz);
    const yawDiff = wrapAnglePi(desiredRelYaw - this.turretRelYaw);
    const maxYawStep = this.stats.turretTurnRate * ringFactor * dt;
    this.turretRelYaw = wrapAnglePi(
      this.turretRelYaw + clamp(yawDiff, -maxYawStep, maxYawStep)
    );
    setLocalEulerRad(this.rig.turretPivot, 0, this.turretRelYaw, 0);

    if (this.rig.rwsNode) {
      setLocalEulerRad(this.rig.rwsNode, 0, this.turretRelYaw * 0.25, 0);
    }

    _tmpVecB.copy(worldAimPoint);
    worldToLocal(this.rig.turretPivot, _tmpVecB);

    const gp = this.rig.gunPivot.getLocalPosition();
    const gdx = _tmpVecB.x - gp.x;
    const gdy = _tmpVecB.y - gp.y;
    const gdz = _tmpVecB.z - gp.z;
    const horizDist = Math.max(0.5, Math.hypot(gdx, gdz));
    const desiredPitch = clamp(
      Math.atan2(gdy, horizDist),
      this.stats.gunMinPitch,
      this.stats.gunMaxPitch
    );
    const pitchDiff = desiredPitch - this.gunPitch;
    const maxPitchStep = this.stats.gunElevateRate * dt;
    this.gunPitch = clamp(
      this.gunPitch + clamp(pitchDiff, -maxPitchStep, maxPitchStep),
      this.stats.gunMinPitch,
      this.stats.gunMaxPitch
    );

    setLocalEulerRad(this.rig.gunPivot, -this.gunPitch, 0, 0);
  }

  private alignHullToTerrain(world: TerrainQuery, dt: number, longitudinalAccel: number): void {
    const sinH = Math.sin(this.hullYaw);
    const cosH = Math.cos(this.hullYaw);
    const rightX = -cosH;
    const rightZ = sinH;

    const hw = this.stats.hullHalfWidth;
    const hl = this.stats.hullHalfLength;

    const hFL = world.getHeightAt(
      this.position.x + sinH * hl - rightX * hw,
      this.position.z + cosH * hl - rightZ * hw
    );
    const hFR = world.getHeightAt(
      this.position.x + sinH * hl + rightX * hw,
      this.position.z + cosH * hl + rightZ * hw
    );
    const hRL = world.getHeightAt(
      this.position.x - sinH * hl - rightX * hw,
      this.position.z - cosH * hl - rightZ * hw
    );
    const hRR = world.getHeightAt(
      this.position.x - sinH * hl + rightX * hw,
      this.position.z - cosH * hl + rightZ * hw
    );
    const hCenter = world.getHeightAt(this.position.x, this.position.z);

    const avgCornerH = 0.25 * (hFL + hFR + hRL + hRR);
    this.position.y = Math.max(hCenter, avgCornerH);

    const frontAvg = 0.5 * (hFL + hFR);
    const rearAvg = 0.5 * (hRL + hRR);
    const leftAvg = 0.5 * (hFL + hRL);
    const rightAvg = 0.5 * (hFR + hRR);

    const terrainPitch = Math.atan2(frontAvg - rearAvg, hl * 2);
    const terrainRoll = Math.atan2(leftAvg - rightAvg, hw * 2);

    const targetSuspPitch = clamp(longitudinalAccel * 0.0045, -0.055, 0.055);
    const k = 42;
    const d = 9.5;
    this.suspPitchVel += (k * (targetSuspPitch - this.suspPitch) - d * this.suspPitchVel) * dt;
    this.suspPitch += this.suspPitchVel * dt;

    this.suspRollVel += (-k * (this.suspRoll - this.suspRollTarget) - d * this.suspRollVel) * dt;
    this.suspRoll += this.suspRollVel * dt;

    this.root.setLocalPosition(this.position);
    setLocalEulerRad(this.root, 0, this.hullYaw, 0);
    this.hullTilt.x = -(terrainPitch + this.suspPitch);
    this.hullTilt.y = 0;
    this.hullTilt.z = -(terrainRoll + this.suspRoll);
    setLocalEulerRad(this.rig.hullTiltGroup, this.hullTilt.x, 0, this.hullTilt.z, 'YXZ');
  }

  /** Prevents enemy vehicles & aircraft from entering the opposing team's base energy dome. */
  private enforceEnemyBaseDome(world: TerrainQuery, isAir: boolean): void {
    const enemyTeam: Team = this.team === 'blue' ? 'red' : 'blue';
    const dome = world.getBaseDome?.(enemyTeam);
    if (!dome) return;
    const minR = dome.radius + this.stats.collisionRadius + (isAir ? 2.5 : 2.0);
    const dx = this.position.x - dome.x;
    const dy = isAir ? Math.max(0, this.position.y - dome.y) : 0;
    const dz = this.position.z - dome.z;
    const distSq = dx * dx + dy * dy + dz * dz;
    if (distSq >= minR * minR) return;

    const dist = Math.sqrt(distSq);
    let nx: number, ny: number, nz: number;
    if (dist < 1e-4) {
      nx = 0;
      ny = 0;
      nz = dome.z > 0 ? -1 : 1;
    } else {
      const inv = 1 / dist;
      nx = dx * inv;
      ny = dy * inv;
      nz = dz * inv;
    }

    if (isAir) {
      this.position.x = dome.x + nx * minR;
      this.position.y = Math.max(dome.y + ny * minR, world.getHeightAt(this.position.x, this.position.z) + 0.1);
      this.position.z = dome.z + nz * minR;
      const vDotN = this.velocity.x * nx + this.velocity.y * ny + this.velocity.z * nz;
      if (vDotN < 0) {
        this.velocity.x -= 1.35 * vDotN * nx;
        this.velocity.y -= 1.35 * vDotN * ny;
        this.velocity.z -= 1.35 * vDotN * nz;
      }
    } else {
      this.position.x = dome.x + nx * minR;
      this.position.z = dome.z + nz * minR;
      const vDotN = this.velocity.x * nx + this.velocity.z * nz;
      if (vDotN < 0) {
        this.velocity.x -= 1.25 * vDotN * nx;
        this.velocity.z -= 1.25 * vDotN * nz;
      }
      const fwdDot = Math.sin(this.hullYaw) * nx + Math.cos(this.hullYaw) * nz;
      if ((this.speed > 0 && fwdDot < -0.15) || (this.speed < 0 && fwdDot > 0.15)) {
        this.speed *= -0.15;
      }
    }
  }

  private resolveCollisions(world: TerrainQuery, allTanks: readonly Tank[]): void {
    this.enforceEnemyBaseDome(world, false);
    const myR = this.stats.collisionRadius;
    let obstacles: readonly import('./types').ObstacleCollider[];
    let obsCount: number;
    if (world.queryObstaclesCircle) {
      obsCount = world.queryObstaclesCircle(this.position.x, this.position.z, myR + 12, _nearObsScratch);
      obstacles = _nearObsScratch;
    } else {
      obstacles = world.getObstacles();
      obsCount = obstacles.length;
    }

    for (let i = 0; i < obsCount; i++) {
      const obs = obstacles[i];
      if (obs.destroyed) continue;
      const dx = this.position.x - obs.x;
      const dz = this.position.z - obs.z;
      const minDist = myR + obs.radius;
      const distSq = dx * dx + dz * dz;
      if (distSq >= minDist * minDist) continue;

      const dist = Math.max(0.001, Math.sqrt(distSq));
      const nx = dx / dist;
      const nz = dz / dist;
      if (obs.destructible) {
        const approach = -(this.velocity.x * nx + this.velocity.z * nz);
        if (approach > (obs.lightCover ? 2.6 : 4.5)) {
          const mass = this.stats.vehicleClass === 'heavy' ? 2.1 : this.stats.drive === 'tracked' ? 1.45 : 0.8;
          const impact = approach * approach * mass;
          if (world.damageObstacle(obs, impact, this.velocity.x, this.velocity.z)) {
            this.speed *= obs.lightCover ? 0.84 : 0.55;
            continue;
          }
        }
      }
      const overlap = minDist - dist;
      this.position.x += nx * overlap;
      this.position.z += nz * overlap;

      const forwardDot = Math.sin(this.hullYaw) * nx + Math.cos(this.hullYaw) * nz;
      if ((this.speed > 0 && forwardDot < -0.25) || (this.speed < 0 && forwardDot > 0.25)) {
        this.speed *= 0.35;
      }
    }

    for (let i = 0; i < allTanks.length; i++) {
      const other = allTanks[i];
      if (other === this) continue;
      if (other.stats.drive === 'air' && other.position.y - this.position.y > 3) continue;
      const dx = this.position.x - other.position.x;
      const dz = this.position.z - other.position.z;
      const minDist = myR + other.stats.collisionRadius;
      const distSq = dx * dx + dz * dz;
      if (distSq >= minDist * minDist) continue;

      const dist = Math.max(0.001, Math.sqrt(distSq));
      const nx = dx / dist;
      const nz = dz / dist;
      const overlap = minDist - dist;
      const pushShare = other.alive ? 0.55 : 0.85;
      this.position.x += nx * overlap * pushShare;
      this.position.z += nz * overlap * pushShare;
      if (other.alive) {
        other.position.x -= nx * overlap * (1 - pushShare);
        other.position.z -= nz * overlap * (1 - pushShare);
        other._clampAfterExternalPush(world);
      }
      this.speed *= 0.72;
    }
  }

  private _clampAfterExternalPush(world: TerrainQuery): void {
    const isAir = this.stats.drive === 'air';
    this.enforceEnemyBaseDome(world, isAir);
    const myR = this.stats.collisionRadius;
    let obstacles: readonly import('./types').ObstacleCollider[];
    let obsCount: number;
    if (world.queryObstaclesCircle) {
      obsCount = world.queryObstaclesCircle(this.position.x, this.position.z, myR + 12, _pushObsScratch);
      obstacles = _pushObsScratch;
    } else {
      obstacles = world.getObstacles();
      obsCount = obstacles.length;
    }
    for (let i = 0; i < obsCount; i++) {
      const obs = obstacles[i];
      if (obs.destroyed || obs.lightCover) continue;
      if (isAir && this.position.y > obs.y + obs.height + 1) continue;
      const dx = this.position.x - obs.x;
      const dz = this.position.z - obs.z;
      const minDist = myR + obs.radius;
      const distSq = dx * dx + dz * dz;
      if (distSq >= minDist * minDist) continue;
      const dist = Math.max(0.001, Math.sqrt(distSq));
      const overlap = minDist - dist;
      this.position.x += (dx / dist) * overlap;
      this.position.z += (dz / dist) * overlap;
    }
    const limit = world.worldHalfSize - 8;
    this.position.x = clamp(this.position.x, -limit, limit);
    this.position.z = clamp(this.position.z, -limit, limit);
    const groundY = world.getHeightAt(this.position.x, this.position.z);
    if (isAir) {
      const floor = groundY + (world.getWaterDepthAt?.(this.position.x, this.position.z) ?? 0);
      if (this.position.y < floor) this.position.y = floor;
    } else {
      this.position.y = groundY;
    }
    this.root.setLocalPosition(this.position);
  }

  public getMuzzleWorld(outPos: Vec3, outDir: Vec3): void {
    outPos.copy(this.rig.muzzleNode.getPosition());
    _tmpQuat.copy(this.rig.gunPivot.getRotation());
    applyQuat(outDir.set(0, 0, 1), _tmpQuat).normalize();
  }

  public getCoaxWorld(outPos: Vec3, outDir: Vec3): void {
    outPos.copy(this.rig.coaxNode.getPosition());
    _tmpQuat.copy(this.rig.gunPivot.getRotation());
    applyQuat(outDir.set(0, 0, 1), _tmpQuat).normalize();
  }

  public getCenterMassWorld(outPos: Vec3): Vec3 {
    return outPos.set(this.position.x, this.position.y + 1.35, this.position.z);
  }

  /**
   * Guided-munition seeker: at 10 Hz pick the enemy nearest the aim ray inside
   * the guidance cone with clear LOS; per-frame track hold/drop. Lock completes
   * after `guidance.lockTime` seconds continuously inside the cone; leaving the
   * cone for >0.3 s (or the target dying) drops it.
   */
  private _updateSeeker(
    intent: TankIntent,
    world: TerrainQuery,
    allTanks: readonly Tank[],
    dt: number,
    extras?: readonly TankEntity[]
  ): void {
    const g = this.activeShell.guidance;
    if (!g) return;

    // Aim ray: player supplies the camera origin; bots fall back to own position.
    if (intent.aimRayOrigin) {
      _seekOrigin.copy(intent.aimRayOrigin);
    } else {
      _seekOrigin.set(this.position.x, this.position.y + 1.6, this.position.z);
    }
    // Seeker aim reference: bots pass their target bearing explicitly (their
    // aimPoint is an elevated ballistic solution, not a bearing); the player
    // uses the crosshair aim point.
    _seekDir.sub2(intent.seekerAimPoint ?? intent.aimPoint, _seekOrigin);
    if (_seekDir.lengthSq() < 0.04) {
      _seekDir.set(Math.sin(this.hullYaw), 0, Math.cos(this.hullYaw));
    } else {
      _seekDir.normalize();
    }
    // Lock-on acquisition/hold cone is a fixed 6° (guidance.seekerConeDeg is
    // the wider in-flight retention cone used by Ballistics)
    const coneCos = Math.cos(degToRad(6));

    // Instant drop on target death
    if (this.seekerTarget && !this.seekerTarget.alive) {
      this._clearSeeker();
    }

    // Per-frame hold/drop tracking on the current target (cheap cone test)
    if (this.seekerTarget) {
      const held = this._seekerInCone(this.seekerTarget, g, coneCos);
      if (!held) {
        this.seekerOffTimer += dt;
        this.seekerProgress = Math.max(0, this.seekerProgress - dt * 1.6);
        if (this.seekerOffTimer > 0.3) this._clearSeeker();
      } else {
        this.seekerOffTimer = 0;
        if (!this.seekerLocked) {
          this.seekerProgress = Math.min(1, this.seekerProgress + dt / g.lockTime);
          if (this.seekerProgress >= 1) this.seekerLocked = true;
        }
      }
    }

    // 10 Hz acquisition scan — skipped while locked (lock persists until drop)
    this.seekerScanTimer -= dt;
    if (this.seekerScanTimer <= 0 && !this.seekerLocked) {
      this.seekerScanTimer = 0.1;
      let cand = this._scanSeekerCandidate(world, allTanks, g, coneCos);
      if (extras && extras.length) {
        const alt = this._scanSeekerCandidate(world, extras, g, coneCos);
        if (alt && (!cand || this._seekerCandidateDot(alt, g, coneCos) > this._seekerCandidateDot(cand, g, coneCos))) {
          cand = alt;
        }
      }
      if (cand !== this.seekerTarget) {
        this.seekerTarget = cand;
        this.seekerProgress = 0;
        this.seekerOffTimer = 0;
        this.seekerLocked = false;
      }
    }
  }

  private _clearSeeker(): void {
    this.seekerTarget = null;
    this.seekerProgress = 0;
    this.seekerLocked = false;
    this.seekerOffTimer = 0;
  }

  /** Cheap per-frame cone/range/alive test for the current seeker target. */
  private _seekerInCone(t: TankEntity, g: NonNullable<ShellSpec['guidance']>, coneCos: number): boolean {
    if (!t.alive || t.team === this.team || (t as Tank).flareImmuneTimer > 0) return false;
    _seekTo.set(t.position.x, t.position.y + 1.5, t.position.z).sub(_seekOrigin);
    const dist = _seekTo.length();
    if (dist < 45 || dist > g.maxRange) return false;
    _seekTo.mulScalar(1 / dist);
    return _seekTo.dot(_seekDir) >= coneCos;
  }

  /** Dot of candidate vs seeker aim dir (for preferring drone/tank candidates). */
  private _seekerCandidateDot(t: TankEntity, _g: NonNullable<ShellSpec['guidance']>, _coneCos: number): number {
    _seekTo.set(t.position.x, t.position.y + 1.5, t.position.z).sub(_seekOrigin);
    const dist = _seekTo.length();
    return dist > 0.001 ? _seekTo.dot(_seekDir) / dist : -1;
  }

  /** 10 Hz scan: enemy nearest the aim ray inside cone+range with clear LOS. */
  private _scanSeekerCandidate(
    world: TerrainQuery,
    allTanks: readonly TankEntity[],
    g: NonNullable<ShellSpec['guidance']>,
    coneCos: number
  ): TankEntity | null {
    // Top-2 by aim-ray angle (dot), then LOS-check in order
    let best: TankEntity | null = null;
    let bestDot = coneCos;
    let second: TankEntity | null = null;
    let secondDot = coneCos;
    for (let i = 0; i < allTanks.length; i++) {
      const t = allTanks[i];
      if (t === this || !t.alive || t.team === this.team || (t as Tank).flareImmuneTimer > 0) continue;
      _seekTo.set(t.position.x, t.position.y + 1.5, t.position.z).sub(_seekOrigin);
      const dist = _seekTo.length();
      if (dist < 45 || dist > g.maxRange) continue;
      const dot = _seekTo.dot(_seekDir) / dist;
      if (dot > bestDot) {
        second = best;
        secondDot = bestDot;
        best = t;
        bestDot = dot;
      } else if (dot > secondDot) {
        second = t;
        secondDot = dot;
      }
    }
    for (const cand of [best, second]) {
      if (!cand) break;
      _seekTo.set(cand.position.x, cand.position.y + 1.5, cand.position.z).sub(_seekOrigin);
      const dist = _seekTo.length();
      if (dist < 1) continue;
      _seekLos.copy(_seekTo).mulScalar(1 / dist);
      const checkDist = Math.max(0.5, dist - (cand.stats?.hitRadius ?? 1.2) * 0.5 - 1);
      const hit = world.raycastWorld(_seekOrigin, _seekLos, checkDist);
      if (!hit) return cand;
      // Destructible brush < 12 m doesn't block the seeker
      const brushOk =
        hit.hitKind === 'obstacle' && Boolean(hit.obstacle?.lightCover) && hit.distance < 12;
      if (brushOk) return cand;
    }
    return null;
  }

  /** Launches the next rocket from its own pod tube; that tube's mesh stays hidden until reload. */
  private _fireNextRocket(callbacks?: {
    onFireCannon?: (tank: Tank, pos: Vec3, dir: Vec3, shell: ShellSpec, guideTarget?: TankEntity | null) => void;
  }): void {
    const meshes = this.rig.rocketMeshes;
    const mesh = meshes[this.salvoFired % meshes.length];
    this.salvoFired++;
    if (mesh) {
      _tmpVecA.copy(mesh.getPosition());
      _tmpQuat.copy(this.rig.gunPivot.getRotation());
      applyQuat(_tmpVecB.set(0, 0, 1), _tmpQuat).normalize();
      setVisible(mesh, false);
    } else this.getMuzzleWorld(_tmpVecA, _tmpVecB);
    this._rocketsLeft = Math.max(0, this._rocketsLeft - 1);
    callbacks?.onFireCannon?.(
      this,
      _tmpVecA,
      _tmpVecB,
      this.salvoSpec ?? this.activeShell,
      this.salvoGuideTarget
    );
  }

  private _setRocketMeshesVisible(visible: boolean): void {
    for (const m of this.rig.rocketMeshes) {
      setVisible(m, visible);
    }
  }

  public applyRecoil(): void {
    const isRocket = Boolean(this.stats.salvoSize);
    const isHeavy = this.stats.vehicleClass === 'heavy';
    this.barrelRecoilZ = isRocket ? -0.07 : isHeavy ? -0.56 : -0.42;
    this.barrelRecoilVel = isRocket ? -0.5 : isHeavy ? -2.0 : -1.5;

    const relCos = Math.cos(this.turretRelYaw);
    const relSin = Math.sin(this.turretRelYaw);
    this.suspPitchVel += relCos * this.stats.recoilImpulse * 6.5;
    this.suspRollVel -= relSin * this.stats.recoilImpulse * 5.0;
  }

  // ===================== DAMAGE MODEL =====================

  private _initDamageModel(cls: VehicleClass): void {
    this.layout = DAMAGE_LAYOUTS[cls];
    for (const [id, rt] of createModuleStates(cls)) this.modules.set(id, rt);
    this._measurePartBounds(this.rig.hullTiltGroup, this.rig.turretPivot as Entity, this.hullBoundsMin, this.hullBoundsSize);
    this._measurePartBounds(this.rig.turretPivot as Entity, null, this.turretBoundsMin, this.turretBoundsSize);
    if (this.turretBoundsSize.lengthSq() < 1e-4) {
      this.turretBoundsMin.copy(this.hullBoundsMin);
      this.turretBoundsSize.copy(this.hullBoundsSize);
    }
    // Build module runtimes with local-metre boxes + world anchors.
    for (const def of this.layout.modules) {
      const rt = this.modules.get(def.id);
      if (!rt) continue;
      for (const nb of def.boxes) {
        const isHull = nb.part === 'hull';
        const bMin2 = isHull ? this.hullBoundsMin : this.turretBoundsMin;
        const bSize2 = isHull ? this.hullBoundsSize : this.turretBoundsSize;
        rt.boxes.push({
          part: nb.part,
          external: nb.external,
          min: [
            bMin2.x + nb.min[0] * bSize2.x,
            bMin2.y + nb.min[1] * bSize2.y,
            bMin2.z + nb.min[2] * bSize2.z,
          ],
          max: [
            bMin2.x + nb.max[0] * bSize2.x,
            bMin2.y + nb.max[1] * bSize2.y,
            bMin2.z + nb.max[2] * bSize2.z,
          ],
        });
      }
      rt.part = def.boxes[0].part;
      rt.external = def.boxes.some((b) => b.external);
      rt.crew = def.crew ?? null;
    }
    this._recountCrew();
    this._buildXrayBoxes();
  }

  /** Union of mesh geometry bounds expressed in `space`'s local frame, skipping `skip` subtree. */
  private _measurePartBounds(
    space: Entity,
    skip: Entity | null,
    outMin: Vec3,
    outSize: Vec3
  ): void {
    const inv = new Mat4().copy(space.getWorldTransform()).invert();
    const box = new Box3(), cb = new Box3();
    space.forEach((node) => {
      for (let p: Entity | null = node as Entity; p && p !== space; p = p.parent as Entity | null) {
        if (p === skip || userData(p).noDamageBounds) return;
      }
      for (const mi of (node as Entity).render?.meshInstances ?? []) {
        if (mi.instancingData) continue;
        const aabb = mi.aabb;
        cb.set(aabb.getMin(), aabb.getMax()).applyMatrix4(inv);
        box.union(cb);
      }
    });
    if (box.isEmpty()) {
      outMin.set(-2, 0, -3);
      outSize.set(4, 2, 6);
      return;
    }
    outMin.copy(box.min);
    outSize.copy(box.max).sub(box.min);
  }

  private _rayToPartLocal(
    part: Entity,
    o: Vec3,
    d: Vec3,
    outO: Vec3,
    outD: Vec3
  ): void {
    _partInvM4.copy(part.getWorldTransform()).invert();
    applyMat4(outO.copy(o), _partInvM4);
    transformDirection(outD.copy(d), _partInvM4);
  }

  /** Entry face of an AABB for a ray already in that box's local space. */
  private _entryFace(
    ox: number, oy: number, oz: number,
    dx: number, dy: number, dz: number,
    minx: number, miny: number, minz: number,
    maxx: number, maxy: number, maxz: number
  ): { face: 'front' | 'side' | 'rear' | 'top' | 'bottom'; cos: number } {
    // largest entry t wins the slab -> that axis is the entered face
    let bestT = -Infinity;
    let axis = 0;
    const axes: [number, number, number, number, number][] = [
      [ox, dx, minx, maxx, 0],
      [oy, dy, miny, maxy, 1],
      [oz, dz, minz, maxz, 2],
    ];
    for (const [o, d, mn, mx, ax] of axes) {
      if (Math.abs(d) < 1e-9) continue;
      const t1 = (mn - o) / d;
      const t2 = (mx - o) / d;
      const tEnter = Math.min(t1, t2);
      if (tEnter > bestT) {
        bestT = tEnter;
        axis = ax;
      }
    }
    if (axis === 0) return { face: 'side', cos: Math.abs(dx) };
    if (axis === 1) {
      // +Y up: entering through top means dir.y < 0
      return { face: dy < 0 ? 'top' : 'bottom', cos: Math.abs(dy) };
    }
    // z: +Z forward; front face is maxz (dir.z < 0 enters it)
    return { face: dz < 0 ? 'front' : 'rear', cos: Math.abs(dz) };
  }

  /** |dot(dirLocal, tiltedFaceNormal)| for an armour zone slope.
   *  The face's outward normal is rotated about its horizontal axis so it
   *  tips upward by slopeDeg (glacis/skirt slope). */
  private _slopeFaceCos(
    face: 'front' | 'side' | 'rear' | 'top' | 'bottom',
    slopeDeg: number,
    lx: number, ly: number, lz: number,
    ld: Vec3,
    bMin: Vec3,
    bMax: Vec3
  ): number {
    // outward unit normal of the entered face
    let nx = 0, ny = 0, nz = 0;
    if (face === 'front') nz = 1;
    else if (face === 'rear') nz = -1;
    else if (face === 'top') ny = 1;
    else if (face === 'bottom') ny = -1;
    else nx = lx >= (bMin.x + bMax.x) * 0.5 ? 1 : -1;
    if (face === 'top' || face === 'bottom') return face === 'top' ? Math.abs(ld.y) : Math.abs(ld.y);
    const s = (slopeDeg * Math.PI) / 180;
    const cs = Math.cos(s), sn = Math.sin(s);
    // tilt the normal toward +Y (up-slope), renormalize
    const tx = nx * cs, ty = ny * cs + sn, tz = nz * cs;
    const tl = Math.hypot(tx, ty, tz) || 1;
    return Math.abs((ld.x * tx + ld.y * ty + ld.z * tz) / tl);
  }

  /** Part-space bounds used by the damage model (references, no alloc). */
  public getDamageBounds(): {
    hullMin: Vec3; hullSize: Vec3;
    turretMin: Vec3; turretSize: Vec3;
  } {
    return {
      hullMin: this.hullBoundsMin, hullSize: this.hullBoundsSize,
      turretMin: this.turretBoundsMin, turretSize: this.turretBoundsSize,
    };
  }

  /** Health state of one module for the HUD parts panel (null if absent). */
  public moduleHealth(id: ModuleId): ModuleHealthState | null {
    const rt = this.modules.get(id);
    return rt ? integrityState(rt.integrity) : null;
  }

  /** Seconds left on a destroyed->damaged auto-repair (0 when not repairing). */
  public moduleRepairRemaining(id: ModuleId): number {
    return this.repairTimers.get(id) ?? 0;
  }

  public get isBurning(): boolean {
    return this.fireT > 0 && this.alive;
  }

  /** Seconds until the one-shot extinguisher attempt; -1 when not pending. */
  public get fireExtinguisherIn(): number {
    if (this.fireT <= 0 || this.extinguisherDone || this.fireElapsed >= FIRE_EXTINGUISH_AT_S) return -1;
    return FIRE_EXTINGUISH_AT_S - this.fireElapsed;
  }

  private _recountCrew(): void {
    let alive = 0;
    let total = 0;
    for (const rt of this.modules.values()) {
      if (!rt.crew) continue;
      total++;
      if (rt.integrity > 0) alive++;
    }
    this.crewTotal = total;
    this.crewAlive = alive;
  }

  private _startFire(propellant: boolean): void {
    if (this.fireT > 0 || !this.alive) return;
    this.fireT = FIRE_DURATION_S;
    this.fireElapsed = 0;
    this.firePropellant = propellant;
    this.extinguisherDone = false;
    this.cookOffAccum = 0;
  }

  /** Applies damage to a module; handles destroy side-effects. Returns true if it was destroyed by this hit. */
  private _damageModule(id: ModuleId, dmg: number): boolean {
    const rt = this.modules.get(id);
    if (!rt || rt.integrity <= 0 || dmg <= 0 || !this.alive) return false;
    const wasAlive = rt.integrity > 0;
    // Fragile soft-skins: integrityScale divides incoming damage (identical
    // kill thresholds to scaling max integrity, but modules spawn 'ok').
    // Human players receive 2x effective health (half incoming module damage).
    const scale = (this.layout.integrityScale ?? 1) * (this.isHuman ? 2 : 1);
    rt.integrity = Math.max(0, rt.integrity - dmg / scale);
    this.dbgDamageCalls++;
    const destroyedNow = wasAlive && rt.integrity <= 0;
    if (rt.crew) this._recountCrew();
    if (destroyedNow) this._onModuleDestroyed(id);
    return destroyedNow;
  }

  private _onModuleDestroyed(id: ModuleId): void {
    const soft = this.layout.softSkin;
    if (id === 'engine') {
      if (Math.random() < 0.3) this._startFire(false);
    } else if (id === 'fuel') {
      this._startFire(false);
      if (soft && Math.random() < 0.35) {
        this.killTank(true, 'FUEL EXPLOSION');
        return;
      }
    } else if (id === 'ammo') {
      if (Math.random() < 0.8) {
        this.killTank(true, 'AMMO DETONATION');
      } else {
        this._startFire(true);
      }
    } else if (id === 'driver' || id === 'gunner' || id === 'commander' || id === 'loader') {
      this.crewOutTimers.set(id as CrewRole, CREW_RECOVER_S);
    } else {
      const t = REPAIR_TIME_S[id];
      if (t && this.crewAlive >= MIN_CREW_ALIVE) this.repairTimers.set(id, t);
    }
  }

  private _checkKO(): void {
    if (this.alive && this.crewAlive < MIN_CREW_ALIVE && this.crewTotal > 0) {
      this.killTank(false, 'CREW KNOCKED OUT');
    }
  }

  /** HE blast: per-module falloff; interior gated by armour on the face toward the blast. */
  private _applyBlast(center: Vec3, radius: number, spec: ShellSpec): void {
    if (radius <= 0) return;
    const splashFactor = (spec.splashDamage > 0 ? spec.splashDamage : 60) / 400;
    const penGate = (spec.penMm ?? 0) * 0.5;
    const anchor = new Vec3();
    const toBlast = new Vec3();
    const partObj = (p: 'hull' | 'turret') => (p === 'hull' ? this.rig.hullTiltGroup : this.rig.turretPivot);
    for (const rt of this.modules.values()) {
      if (rt.integrity <= 0) continue;
      // representative point = centre of first box, transformed to world
      const bx = rt.boxes[0];
      if (!bx) continue;
      const part = partObj(bx.part);
      anchor.set(
        (bx.min[0] + bx.max[0]) * 0.5,
        (bx.min[1] + bx.max[1]) * 0.5,
        (bx.min[2] + bx.max[2]) * 0.5
      );
      applyMat4(anchor, part.getWorldTransform());
      const d = anchor.distance(center);
      if (d >= radius) continue;
      const fall = 1 - d / radius;
      const dmg = splashFactor * fall * fall;
      if (dmg <= 0.01) continue;
      if (rt.external) {
        this._damageModule(rt.id, dmg);
        continue;
      }
      // interior: armour on the face toward the blast must be < penMm*0.5
      toBlast.sub2(center, anchor);
      this._rayToPartLocal(part, anchor, toBlast.normalize(), _blastO, _blastD);
      const ax = Math.abs(_blastD.x), ay = Math.abs(_blastD.y), az = Math.abs(_blastD.z);
      let face: 'front' | 'side' | 'rear' | 'top' | 'bottom';
      if (ax >= ay && ax >= az) face = 'side';
      else if (ay >= az) face = _blastD.y > 0 ? 'top' : 'bottom';
      else face = _blastD.z > 0 ? 'front' : 'rear';
      const armor = bx.part === 'hull' ? this.layout.hullArmor : this.layout.turretArmor;
      if (armor[face] < penGate) this._damageModule(rt.id, dmg);
    }
    if (!this.alive) return;
    this._checkKO();
  }

  public takeDamage(
    amount: number,
    hitWorldPos: Vec3,
    attackerPos?: Vec3,
    shellDirWorld?: Vec3,
    weapon: 'cannon' | 'mg' = 'cannon',
    shellSpec?: ShellSpec,
    opts?: {
      attacker?: TankEntity | null;
      blastCenter?: Vec3;
      blastRadius?: number;
    }
  ): boolean {
    if (!this.alive || this.spawnProtect > 0) return false;
    const blastC = opts?.blastCenter;
    const blastR = opts?.blastRadius ?? 0;
    const hasBlast = !!blastC && blastR > 0;
    if (amount <= 0 && !shellSpec && !hasBlast) return false;

    this._inTakeDamage = true;
    this._dkHitPoint.copy(hitWorldPos);
    this._dkHasDir = !!shellDirWorld;
    if (shellDirWorld) this._dkShellDir.copy(shellDirWorld);
    this._dkWeapon = weapon;
    this._dkDamage = amount;
    this._dkShellSpec = shellSpec ?? null;
    this.hitCounter++;
    this.dbgTakeDamage = { amount, entryPart: null, penetrated: false, ricochet: false, armorZone: 'PENDING', modulesHit: 0 };
    if (opts?.attacker && opts.attacker.team !== this.team) {
      this.lastAttacker = opts.attacker;
      this.lastDamageAt = this._clock;
    }

    const spec = shellSpec;
    const md = spec?.moduleDamage;
    const penMm = spec?.penMm ?? 0;
    const hitModules = new Map<ModuleId, { dmg: number; dist: number }>();
    const spallRays: XRaySpallRay[] = [];
    let armorZone = 'EXTERIOR';
    let ricochet = false;
    let penetrated = false;
    let entryPart: 'hull' | 'turret' | null = null;
    // Default X-ray entry & direction in victim hull-local space (used for blast-only hits too)
    worldToLocal(this.rig.hullTiltGroup, _tmpVecA.copy(hitWorldPos));
    let ex = _tmpVecA.x, ey = _tmpVecA.y, ez = _tmpVecA.z;
    const penEnd: [number, number, number] = [ex, ey, ez];
    const dirLocal: [number, number, number] = [0, 0, 1];
    if (attackerPos) {
      _tmpVecB.sub2(hitWorldPos, attackerPos);
      if (_tmpVecB.lengthSq() > 1e-6) {
        _tmpVecB.normalize();
        this._rayToPartLocal(this.rig.hullTiltGroup, hitWorldPos, _tmpVecB, _hO, _hD);
        dirLocal[0] = _hD.x; dirLocal[1] = _hD.y; dirLocal[2] = _hD.z;
      }
    }

    // ---------- HE blast path (splash victims / dedicated blast calls) ----------
    if (hasBlast && blastC && spec) {
      this._applyBlast(blastC, blastR, spec);
      if (this.dbgTakeDamage) this.dbgTakeDamage.aliveAfterBlast = this.alive;
      if (!this.alive) { this._inTakeDamage = false; this._finishDamageReport(armorZone, weapon, spec, hitModules, spallRays, ex, ey, ez, penEnd, dirLocal, entryPart, ricochet, penetrated); return true; }
      // splash-only callers pass no shellDirWorld -> done after blast
      if (!shellDirWorld) {
        this._inTakeDamage = false;
        this._finishDamageReport(armorZone, weapon, spec, hitModules, spallRays, ex, ey, ez, penEnd, dirLocal, entryPart, ricochet, penetrated);
        return false;
      }
    }

    // ---------- direct-hit path ----------
    if (shellDirWorld) {
      const dir = _tmpVecB.copy(shellDirWorld).normalize();
      // ray origin: 6 m behind the impact point
      const ro = _rayOrigin.copy(hitWorldPos).addScaled(dir, -6);
      // transform into both part spaces
      this._rayToPartLocal(this.rig.hullTiltGroup, ro, dir, _hO, _hD);
      this._rayToPartLocal(this.rig.turretPivot as Entity, ro, dir, _tO, _tD);
      dirLocal[0] = _hD.x; dirLocal[1] = _hD.y; dirLocal[2] = _hD.z;

      const tHull = rayBox(_hO.x, _hO.y, _hO.z, _hD.x, _hD.y, _hD.z,
        this.hullBoundsMin.x, this.hullBoundsMin.y, this.hullBoundsMin.z,
        this.hullBoundsMin.x + this.hullBoundsSize.x, this.hullBoundsMin.y + this.hullBoundsSize.y, this.hullBoundsMin.z + this.hullBoundsSize.z, 40);
      const tTurret = rayBox(_tO.x, _tO.y, _tO.z, _tD.x, _tD.y, _tD.z,
        this.turretBoundsMin.x, this.turretBoundsMin.y, this.turretBoundsMin.z,
        this.turretBoundsMin.x + this.turretBoundsSize.x, this.turretBoundsMin.y + this.turretBoundsSize.y, this.turretBoundsMin.z + this.turretBoundsSize.z, 40);

      let entryT = Infinity;
      if (tHull !== null && tHull < entryT) { entryT = tHull; entryPart = 'hull'; }
      if (tTurret !== null && tTurret < entryT) { entryT = tTurret; entryPart = 'turret'; }

      // entry point in world space -> victim hull-local space for XRay report
      const entryWorld = _entryW.copy(ro).addScaled(dir, Number.isFinite(entryT) ? entryT : 6);
      worldToLocal(this.rig.hullTiltGroup, _tmpVecA.copy(entryWorld));
      ex = _tmpVecA.x; ey = _tmpVecA.y; ez = _tmpVecA.z;
      penEnd[0] = ex; penEnd[1] = ey; penEnd[2] = ez;

      // entry-part local coords for armor zone UV lookup
      if (entryPart === 'turret') {
        _tmpVecA.copy(entryWorld);
        worldToLocal(this.rig.turretPivot, _tmpVecA);
      }
      const lx = _tmpVecA.x, ly = _tmpVecA.y, lz = _tmpVecA.z;

      // ---------- external modules: direct box hits regardless of armour ----------
      const smallArms = weapon === 'mg' && penMm <= 22;
      const chip = weapon === 'mg' ? clamp(amount * 0.008, 0, smallArms ? 0.125 : 0.22) : 0;
      const extSlug = smallArms ? chip : (md?.slug ?? amount * 0.004) * Math.min(1, penMm / 40);
      if (extSlug > 0) {
        for (const rt of this.modules.values()) {
          if (rt.integrity <= 0) continue;
          for (const bx of rt.boxes) {
            if (!bx.external) continue;
            const o = bx.part === 'hull' ? _hO : _tO;
            const d = bx.part === 'hull' ? _hD : _tD;
            const t = rayBox(o.x, o.y, o.z, d.x, d.y, d.z, bx.min[0], bx.min[1], bx.min[2], bx.max[0], bx.max[1], bx.max[2], 40);
            if (t !== null && t > entryT - 0.8 && t < entryT + 4.5) {
              const prev = hitModules.get(rt.id);
              const add = extSlug * (bx.external ? 1 : 0.5);
              if (prev) prev.dmg += add; else hitModules.set(rt.id, { dmg: add, dist: t });
              break; // one box per module is enough
            }
          }
        }
      }

      // ---------- armour + penetration on the entry part ----------
      if (entryPart !== null && Number.isFinite(entryT)) {
        const isHull = entryPart === 'hull';
        const lo = isHull ? _hO : _tO;
        const ld = isHull ? _hD : _tD;
        const armor = isHull ? this.layout.hullArmor : this.layout.turretArmor;
        const bMin = isHull ? this.hullBoundsMin : this.turretBoundsMin;
        const bMax = isHull
          ? _v3b.copy(this.hullBoundsMin).add(this.hullBoundsSize)
          : _v3b.copy(this.turretBoundsMin).add(this.turretBoundsSize);
        const faceInfo = this._entryFace(lo.x, lo.y, lo.z, ld.x, ld.y, ld.z, bMin.x, bMin.y, bMin.z, bMax.x, bMax.y, bMax.z);
        // Armour zones: normalized face rect -> mm + slope-tilted normal
        const zones = (isHull ? this.layout.hullZones : this.layout.turretZones)?.[faceInfo.face];
        let zoneMm = armor[faceInfo.face];
        let zoneCos = faceInfo.cos;
        if (zones && zones.length > 0) {
          const sx = Math.max(1e-6, bMax.x - bMin.x);
          const sy = Math.max(1e-6, bMax.y - bMin.y);
          const sz = Math.max(1e-6, bMax.z - bMin.z);
          let u = 0, v = 0;
          if (faceInfo.face === 'side') {
            u = (lz - bMin.z) / sz; v = (ly - bMin.y) / sy;
          } else if (faceInfo.face === 'top' || faceInfo.face === 'bottom') {
            u = (lx - bMin.x) / sx; v = (lz - bMin.z) / sz;
          } else {
            u = (lx - bMin.x) / sx; v = (ly - bMin.y) / sy;
          }
          const zone = zones.find((z) => u >= z.u0 && u <= z.u1 && v >= z.v0 && v <= z.v1);
          if (zone) {
            zoneMm = zone.mm;
            if (zone.slopeDeg > 0) zoneCos = this._slopeFaceCos(faceInfo.face, zone.slopeDeg, lx, ly, lz, ld, bMin, bMax);
          }
        }
        const faceMm = zoneMm;
        const effMm = effectiveArmorMm(faceMm, zoneCos);
        armorZone = `${faceInfo.face.toUpperCase()} ${isHull ? 'HULL' : 'TURRET'}`;
        penetrated = penMm > effMm && penMm > 0;
        ricochet = !penetrated && penMm > 0 && isRicochet(faceMm, penMm, zoneCos);

        if (penetrated && md) {
          const pathLen = postPenPathMm(penMm, effMm);
          // slug: damages internal modules along the path in BOTH part spaces
          const slugOriginWorld = _slugO.copy(entryWorld).addScaled(dir, 0.15);
          this._rayDamageModules(hitModules, slugOriginWorld, dir, pathLen, md.slug, null);
          // spall cone
          const numSpall = md.spallCount;
          if (numSpall > 0 && md.spall > 0) {
            const spallOrigin = _spallOrg.copy(entryWorld).addScaled(dir, 0.25);
            const upRef = Math.abs(dir.y) < 0.9 ? _upRef.set(0, 1, 0) : _upRef.set(1, 0, 0);
            const basisA = _basisA.cross(dir, upRef).normalize();
            const basisB = _basisB.cross(basisA, dir).normalize();
            const spread = 0.42;
            const spallLen = 2.4;
            for (let i = 0; i < numSpall; i++) {
              const ang = (i / numSpall) * Math.PI * 2 + (i % 2) * 0.3;
              _spallDir
                .copy(dir)
                .addScaled(basisA, Math.cos(ang) * spread)
                .addScaled(basisB, Math.sin(ang) * spread)
                .normalize();
              // record ray for xray in victim hull-local space
              worldToLocal(this.rig.hullTiltGroup, _tmpVecA.copy(spallOrigin));
              const rsx = _tmpVecA.x, rsy = _tmpVecA.y, rsz = _tmpVecA.z;
              _tmpVecA.copy(spallOrigin).addScaled(_spallDir, spallLen);
              worldToLocal(this.rig.hullTiltGroup, _tmpVecA);
              spallRays.push({
                start: [rsx, rsy, rsz],
                end: [_tmpVecA.x, _tmpVecA.y, _tmpVecA.z],
                hitModule: false,
              });
              this._rayDamageModules(hitModules, spallOrigin, _spallDir, spallLen, md.spall, spallRays[spallRays.length - 1]);
            }
          }
          penEnd[0] = ex + _hD.x * pathLen;
          penEnd[1] = ey + _hD.y * pathLen;
          penEnd[2] = ez + _hD.z * pathLen;
        } else if (chip > 0 && hitModules.size === 0) {
          // Worn hardware stays tied to this impact location; it does not spill into another module.
          let closestId: ModuleId | null = null;
          let closestSq = Infinity;
          for (const rt of this.modules.values()) {
            for (const bx of rt.boxes) {
              if (!bx.external) continue;
              const o = bx.part === 'hull' ? _hO : _tO;
              const d = bx.part === 'hull' ? _hD : _tD;
              const x = o.x + d.x * entryT;
              const y = o.y + d.y * entryT;
              const z = o.z + d.z * entryT;
              const dx = Math.max(bx.min[0] - x, x - bx.max[0], 0);
              const dy = Math.max(bx.min[1] - y, y - bx.max[1], 0);
              const dz = Math.max(bx.min[2] - z, z - bx.max[2], 0);
              const distSq = dx * dx + dy * dy + dz * dz;
              if (distSq < closestSq) { closestSq = distSq; closestId = rt.id; }
            }
          }
          if (closestId) hitModules.set(closestId, { dmg: chip * 0.8, dist: entryT });
        }
      }

      // HE direct hit also blasts the victim itself
      if (spec && spec.splashDamage > 0 && spec.splashRadius > 0 && !hasBlast) {
        this._applyBlast(hitWorldPos, spec.splashRadius, spec);
      }
    }

    // ---------- apply accumulated module damage ----------
    for (const [id, rec] of hitModules) {
      this._damageModule(id, rec.dmg);
    }
    if (!this.alive) {
      this._inTakeDamage = false;
      this._finishDamageReport(armorZone, weapon, spec, hitModules, spallRays, ex, ey, ez, penEnd, dirLocal, entryPart, ricochet, penetrated);
      return true;
    }
    this._checkKO();
    const killed = !this.alive;

    if (this.dbgTakeDamage) { this.dbgTakeDamage.entryPart = entryPart; this.dbgTakeDamage.penetrated = penetrated; this.dbgTakeDamage.ricochet = ricochet; this.dbgTakeDamage.armorZone = armorZone; this.dbgTakeDamage.modulesHit = hitModules.size; this.dbgTakeDamage.applied = this.dbgDamageCalls; }
    this._inTakeDamage = false;
    this._finishDamageReport(armorZone, weapon, spec, hitModules, spallRays, ex, ey, ez, penEnd, dirLocal, entryPart, ricochet, penetrated);
    void attackerPos;
    return killed;
  }

  /** Ray vs all internal module boxes (both part spaces); accumulates damage. */
  private _rayDamageModules(
    hitModules: Map<ModuleId, { dmg: number; dist: number }>,
    worldOrigin: Vec3,
    worldDir: Vec3,
    len: number,
    dmgPer: number,
    spallRay: XRaySpallRay | null
  ): void {
    this._rayToPartLocal(this.rig.hullTiltGroup, worldOrigin, worldDir, _sO, _sD);
    this._rayToPartLocal(this.rig.turretPivot as Entity, worldOrigin, worldDir, _sO2, _sD2);
    let anyHit = false;
    for (const rt of this.modules.values()) {
      if (rt.integrity <= 0) continue;
      for (const bx of rt.boxes) {
        if (bx.external) continue;
        const o = bx.part === 'hull' ? _sO : _sO2;
        const d = bx.part === 'hull' ? _sD : _sD2;
        const t = rayBox(o.x, o.y, o.z, d.x, d.y, d.z, bx.min[0], bx.min[1], bx.min[2], bx.max[0], bx.max[1], bx.max[2], len);
        if (t !== null) {
          anyHit = true;
          const prev = hitModules.get(rt.id);
          if (prev) prev.dmg += dmgPer; else hitModules.set(rt.id, { dmg: dmgPer, dist: t });
        }
      }
    }
    if (spallRay) spallRay.hitModule = anyHit;
  }

  private _finishDamageReport(
    armorZone: string,
    weapon: 'cannon' | 'mg',
    spec: ShellSpec | undefined,
    hitModules: Map<ModuleId, { dmg: number; dist: number }>,
    spallRays: XRaySpallRay[],
    ex: number, ey: number, ez: number,
    penEnd: [number, number, number],
    dirLocal: [number, number, number],
    entryPart: 'hull' | 'turret' | null,
    ricochet: boolean,
    penetrated: boolean
  ): void {
    const entries: XRayModuleHitEntry[] = [];
    const states: Record<ModuleId, ModuleHealthState> = {} as Record<ModuleId, ModuleHealthState>;
    for (const id of ALL_MODULE_IDS) {
      const rt = this.modules.get(id);
      states[id] = rt ? integrityState(rt.integrity) : 'ok';
    }
    // sort by distance along path
    const sorted = [...hitModules.entries()].sort((a, b) => a[1].dist - b[1].dist);
    for (const [id, rec] of sorted) {
      const rt = this.modules.get(id);
      const meta = MODULE_LABELS[id];
      const st = rt ? integrityState(rt.integrity) : 'ok';
      entries.push({
        id,
        label: meta.label,
        effectText: st === 'destroyed' ? meta.destroyedEffect : meta.damagedEffect,
        newState: st,
        hitTime01: clamp(rec.dist / 4, 0.05, 0.95),
      });
    }
    this.lastXRayReport = {
      victimId: this.id,
      vehicleClass: this.stats.vehicleClass,
      armorZone: ricochet ? `${armorZone} (RICOCHET)` : armorZone,
      penetrated,
      ricochet,
      killed: !this.alive,
      killReason: this.alive ? null : this._dkKillReason,
      weapon,
      entryLocal: [ex, ey, ez],
      penEndLocal: penEnd,
      dirLocal: [dirLocal[0], dirLocal[1], dirLocal[2]],
      turretRelYaw: this.turretRelYaw,
      spallRays,
      hitModules: entries,
      allModuleStates: states,
      crewAlive: this.crewAlive,
      crewTotal: this.crewTotal,
      moduleBoxes: this._xrayBoxes.map((b) => ({
        ...b,
        state: (() => {
          const rt = this.modules.get(b.id);
          return rt ? integrityState(rt.integrity) : ('ok' as ModuleHealthState);
        })(),
      })),
    };
    void entryPart;
  }

  /** QA/selftest: apply raw module damage bypassing ballistics. */
  public debugDamageModule(id: ModuleId, amount: number): void {
    this._damageModule(id, amount);
    this._checkKO();
  }

  /** World position of the burning module (fuel > ammo > engine > hull centre). */
  private _fireAnchorPos(out: Vec3): Vec3 {
    for (const id of ['fuel', 'ammo', 'engine'] as ModuleId[]) {
      const rt = this.modules.get(id);
      const bx = rt?.boxes[0];
      if (rt && rt.integrity <= 0 && bx) {
        const part = bx.part === 'hull' ? this.rig.hullTiltGroup : (this.rig.turretPivot as Entity);
        out.set(
          (bx.min[0] + bx.max[0]) * 0.5,
          (bx.min[1] + bx.max[1]) * 0.5,
          (bx.min[2] + bx.max[2]) * 0.5
        );
        applyMat4(out, part.getWorldTransform());
        return out;
      }
    }
    const sinE = Math.sin(this.hullYaw);
    const cosE = Math.cos(this.hullYaw);
    out.set(this.position.x - sinE * 2.5, this.position.y + 1.55, this.position.z - cosE * 2.5);
    return out;
  }

  private _resetDamageState(): void {
    for (const rt of this.modules.values()) {
      rt.integrity = rt.maxIntegrity;
    }
    this.repairTimers.clear();
    this.crewOutTimers.clear();
    this.fireT = 0;
    this.fireElapsed = 0;
    this.firePropellant = false;
    this.extinguisherDone = false;
    this.fireSmokeAccum = 0;
    this.cookOffAccum = 0;
    this._recountCrew();
  }

  /** Precompute X-Ray module boxes (part-local metres) with live states. */
  private _buildXrayBoxes(): void {
    const out: { id: ModuleId; space: 'hull' | 'turret'; min: [number, number, number]; max: [number, number, number]; state: ModuleHealthState }[] = [];
    for (const rt of this.modules.values()) {
      const st = integrityState(rt.integrity);
      for (const bx of rt.boxes) {
        out.push({
          id: rt.id,
          space: bx.part,
          min: [bx.min[0], bx.min[1], bx.min[2]],
          max: [bx.max[0], bx.max[1], bx.max[2]],
          state: st,
        });
      }
    }
    // keep geometry stable; refresh states each report instead
    this._xrayBoxes = out;
  }

  private killTank(catastrophic: boolean, reason?: string): void {
    if (!this.alive) return;
    this.alive = false;
    this.fireT = 0;
    this.respawnTimer = this.isHuman ? 5.0 : 7.0;
    this._dkKillReason = reason ?? (catastrophic ? 'DETONATION' : 'CREW KNOCKED OUT');

    // Kill credit: last enemy to damage this tank within the credit window.
    const killer =
      this.lastAttacker && this._clock - this.lastDamageAt <= KILL_CREDIT_WINDOW_S
        ? this.lastAttacker
        : null;

    // Wreck: catastrophic = ammo/fuel explosion or heavy blast; crew KO burns.
    if (this.onDestroyed) {
      this.onDestroyed({
        tank: this,
        hitPoint: this._dkHitPoint,
        shellDir: this._dkHasDir ? this._dkShellDir : null,
        weapon: this._dkWeapon,
        damage: this._dkDamage,
        catastrophic,
      });
    }
    if (!this._inTakeDamage && !this._replicaMode) {
      this.onKillEvent?.({
        victim: this,
        attacker: killer,
        killed: true,
        hitPoint: this._dkHitPoint,
        weapon: this._dkWeapon,
        amount: this._dkDamage,
        killReason: this._dkKillReason,
      });
    }
    setVisible(this.root, false);
  }

  public selfDestruct(onExplode?: (pos: Vec3) => void): void {
    if (!this.alive) return;
    this._dkHitPoint.set(this.position.x, this.position.y + 1.2, this.position.z);
    this._dkHasDir = false;
    this._dkWeapon = 'cannon';
    this._dkDamage = 9999;
    onExplode?.(this._dkHitPoint);
    this.killTank(true, 'SELF-DESTRUCT');
    this.respawnTimer = 2.2;
  }

  public respawnAt(pos: Vec3, yaw: number): void {
    this.position.copy(pos);
    this.velocity.set(0, 0, 0);
    this.hullYaw = wrapAnglePi(yaw);
    this.turretRelYaw = 0;
    this.gunPitch = 0;
    this.speed = 0;
    this.prevSpeed = 0;
    this.hitCounter = 0;
    this._dkKillReason = null;
    this.lastAttacker = null;
    this.lastDamageAt = -999;
    this.alive = true;
    this.respawnTimer = 0;
    this.spawnProtect = 3.0;
    this.cannonCooldown = 0;
    this.mgCooldown = 0;
    this.mgHeat = 0;
    this.mgOverheated = false;
    this.lastXRayReport = null;
    this._resetDamageState();
    this.suspPitch = 0;
    this.suspRoll = 0;
    this.suspRollTarget = 0;
    this.suspPitchVel = 0;
    this.suspRollVel = 0;
    this.barrelRecoilZ = 0;
    this.barrelRecoilVel = 0;
    this.steerAngle = 0;
    this.wheelDistAccum = 0;
    this.salvoActive = false;
    this.salvoTimer = 0;
    this.salvoFired = 0;
    this.salvoSpec = null;
    this.salvoGuideTarget = null;
    this.seekerTarget = null;
    this.seekerProgress = 0;
    this.seekerLocked = false;
    this.seekerOffTimer = 0;
    this.seekerScanTimer = 0;
    this.qaDriveCircle = null;
    this._rocketsLeft = this.stats.salvoSize ?? 0;
    this._setRocketMeshesVisible(true);

    setVisible(this.root, true);
    this.hullTilt.x = this.hullTilt.y = this.hullTilt.z = 0;
    this.rotorAngle = 0;
    this.flightThrottle = 0;
    this.highAlphaActive = false;
    this.hasLiftedOff = false;
    if (this.stats.airModel === 'jet') this.rig.setGear?.(true);
    this.jetVaporAccum = 0;
    this.flaresLeft = this.stats.flareCapacity ?? 0;
    this.flareCooldown = 0;
    this.flareRechargeTimer = 0;
    this.flareImmuneTimer = 0;
    this._repVisualInit = false;
    this.dustAccum = 0;
    this.wheelSpin.clear();
    setLocalEulerRad(this.rig.hullTiltGroup, 0, 0, 0, 'YXZ');
    setLocalEulerRad(this.rig.turretPivot, 0, 0, 0);
    this.rig.turretPivot.setLocalPosition(this.rig.turretRestPos);
    setLocalEulerRad(this.rig.gunPivot, 0, 0, 0);
    this.rig.gunRecoilGroup.setLocalPosition(0, 0, 0);

    this.root.setLocalPosition(pos);
    setLocalEulerRad(this.root, 0, this.hullYaw, 0);
  }

  /** QA hook: kill as if hit by a cannon round from the vehicle's front. */
  public debugKill(catastrophic: boolean): void {
    if (!this.alive) return;
    const fwd = _tmpVecA.set(Math.sin(this.hullYaw), 0, Math.cos(this.hullYaw));
    this._dkHitPoint.set(
      this.position.x + fwd.x * this.stats.collisionRadius,
      this.position.y + 1.4,
      this.position.z + fwd.z * this.stats.collisionRadius
    );
    negate(this._dkShellDir.copy(fwd));
    this._dkHasDir = true;
    this._dkWeapon = 'cannon';
    this._dkDamage = 9999;
    this._dkShellSpec = this.stats.shells[0];
    this.killTank(catastrophic);
  }

  /** Releases all GPU buffers, owned materials, procedural meshes, and entities for this vehicle. */
  public dispose(): void {
    this.onDestroyed = null;
    this.onKillEvent = null;
    disposeRig(this.rig);
  }
}
