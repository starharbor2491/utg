import type { Entity, StandardMaterial } from 'playcanvas';
import { box, cylinder, Geo, plane, ring, roundedBox, sphere } from '../engine/geometry';
import { addShaderHooks, standard, unlit } from '../engine/materials';
import { setLocalEulerRad, Vec3 } from '../engine/math';
import { group, meshNode } from '../engine/scene';
import { GeoBucket } from './GeoBucket';
import { applySurfaceFinish } from './SurfaceFinish';
import type { ObstacleCollider, Team, VehicleClass } from '../types';

export const BASE_DOME_RADIUS = 115;

export interface BaseComplexResult {
  root: Entity;
  radarDish: Entity;
  animatedMaterials: StandardMaterial[];
  colliders: ObstacleCollider[];
}

const TEAM_ACCENT: Record<Team, string> = {
  blue: '#4e8fc4',
  red: '#c95443',
};

const DOME_RGB: Record<Team, [number, number, number]> = {
  blue: [0.04, 0.56, 1.0],
  red: [1.0, 0.18, 0.10],
};

/** Procedural weathered architectural concrete shader (formwork seams, grit, rain streaks, base AO). */
function makeConcreteMaterial(colorHex: string, name: string): StandardMaterial {
  const mat = standard({ name, color: colorHex, roughness: 0.9, metalness: 0.03, envIntensity: 0.55 });
  addShaderHooks(mat, {
    vsDecl: 'varying vec3 vBaseWPos;',
    vsMainEnd: 'vBaseWPos = vPositionW;',
    psDecl: `
      varying vec3 vBaseWPos;
      float bcHash(vec2 p) {
        return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
      }
      float bcNoise(vec2 p) {
        vec2 i = floor(p), f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        return mix(mix(bcHash(i), bcHash(i + vec2(1.0, 0.0)), f.x),
                   mix(bcHash(i + vec2(0.0, 1.0)), bcHash(i + vec2(1.0, 1.0)), f.x), f.y);
      }`,
    albedo: `
      vec3 bcP = vBaseWPos;
      float bcMacro = bcNoise(bcP.xz * 0.14 + bcP.y * 0.11);
      float bcGrit = bcNoise(bcP.xz * 1.45 + bcP.y * 1.8) * 0.6 + bcNoise(bcP.xy * 2.9 + bcP.z * 2.3) * 0.4;
      float bcSeamX = smoothstep(0.955, 0.995, abs(sin(bcP.x * 0.7854))) * 0.08;
      float bcSeamY = smoothstep(0.96, 0.995, abs(sin(bcP.y * 1.0472))) * 0.09;
      float bcStreak = bcNoise(vec2((bcP.x + bcP.z) * 0.55, bcP.y * 0.09)) * (1.0 - smoothstep(0.0, 8.0, bcP.y));
      float bcBaseAO = mix(0.68, 1.0, smoothstep(0.0, 1.35, bcP.y));
      float bcMod = 0.88 + bcMacro * 0.18 + (bcGrit - 0.5) * 0.11 - bcSeamX - bcSeamY - bcStreak * 0.12;
      dAlbedo = clamp(dAlbedo * bcMod * bcBaseAO, vec3(0.0), vec3(1.0));`,
    gloss: `
      float bcG = bcNoise(vBaseWPos.xz * 0.45 + vBaseWPos.y * 0.35);
      dGlossiness = clamp(dGlossiness + (bcG - 0.5) * 0.12, 0.04, 0.42);`,
  });
  return mat;
}

/** Weathered dark asphalt runway / apron material with aggregate speckle and tire rubber tracks. */
function makeAsphaltMaterial(name: string): StandardMaterial {
  const mat = standard({ name, color: '#2b2e31', roughness: 0.86, metalness: 0.04, envIntensity: 0.55 });
  addShaderHooks(mat, {
    vsDecl: 'varying vec3 vAsphWPos;',
    vsMainEnd: 'vAsphWPos = vPositionW;',
    psDecl: `
      varying vec3 vAsphWPos;
      float asHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
      float asNoise(vec2 p) {
        vec2 i = floor(p), f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        return mix(mix(asHash(i), asHash(i + vec2(1.0, 0.0)), f.x),
                   mix(asHash(i + vec2(0.0, 1.0)), asHash(i + vec2(1.0, 1.0)), f.x), f.y);
      }`,
    albedo: `
      float aMacro = asNoise(vAsphWPos.xz * 0.08);
      float aFine = asNoise(vAsphWPos.xz * 1.65);
      float aTar = smoothstep(0.975, 0.996, abs(sin(vAsphWPos.z * 0.26)));
      vec3 aCol = dAlbedo * (0.86 + aMacro * 0.24 + (aFine - 0.5) * 0.12);
      dAlbedo = mix(aCol, aCol * 0.55, aTar * 0.45);`,
    gloss: `
      float aW = asNoise(vAsphWPos.xz * 0.12 + 4.7);
      dGlossiness = clamp(0.16 + smoothstep(0.55, 0.88, aW) * 0.18, 0.06, 0.42);`,
  });
  return mat;
}

/** Procedural industrial steel / painted hangar metal shader. */
function makeIndustrialSteelMaterial(colorHex: string, name: string, metalness = 0.62, roughness = 0.48): StandardMaterial {
  const mat = standard({ name, color: colorHex, roughness, metalness, envIntensity: 0.82 });
  addShaderHooks(mat, {
    vsDecl: 'varying vec3 vSteelWPos;',
    vsMainEnd: 'vSteelWPos = vPositionW;',
    psDecl: `
      varying vec3 vSteelWPos;
      float stHash(vec2 p) { return fract(sin(dot(p, vec2(41.1, 289.7))) * 43758.5453); }
      float stNoise(vec2 p) {
        vec2 i = floor(p), f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        return mix(mix(stHash(i), stHash(i + vec2(1.0, 0.0)), f.x),
                   mix(stHash(i + vec2(0.0, 1.0)), stHash(i + vec2(1.0, 1.0)), f.x), f.y);
      }`,
    albedo: `
      float sRib = sin((vSteelWPos.x + vSteelWPos.z) * 5.2) * 0.04;
      float sWear = stNoise(vSteelWPos.xz * 0.42 + vSteelWPos.y * 0.35);
      float sAO = mix(0.72, 1.0, smoothstep(0.0, 1.2, vSteelWPos.y));
      dAlbedo = clamp(dAlbedo * (0.90 + sWear * 0.18 + sRib) * sAO, vec3(0.0), vec3(1.0));`,
  });
  return mat;
}

/** Animated procedural hexagonal-grid Energy Dome shield material (crisp daylight-visible cyan-blue / crimson). */
function makeEnergyDomeMaterial(team: Team): StandardMaterial {
  const [r, g, b] = DOME_RGB[team];
  const mat = unlit({
    name: `base_dome_${team}`,
    color: team === 'blue' ? '#18a8ff' : '#ff3824',
    opacity: 0.72,
    transparent: true,
    additive: false,
    depthWrite: false,
    doubleSided: true,
  });
  mat.setParameter('uTime', 0);
  addShaderHooks(mat, {
    vsDecl: `
      varying vec3 vDomeLocal;
      varying vec3 vDomeWorld;
      varying vec3 vDomeNormalW;`,
    vsMainEnd: `
      vDomeLocal = vertex_position.xyz;
      vDomeWorld = vPositionW;
      vDomeNormalW = normalize(vNormalW);`,
    psDecl: `
      uniform float uTime;
      varying vec3 vDomeLocal;
      varying vec3 vDomeWorld;
      varying vec3 vDomeNormalW;
      float domeHexDist(vec2 p) {
        p = abs(p);
        return max(dot(p, normalize(vec2(1.0, 1.7320508))), p.x);
      }
      float domeHexEdge(vec2 uv) {
        vec2 r = vec2(1.0, 1.7320508);
        vec2 h = r * 0.5;
        vec2 a = mod(uv, r) - h;
        vec2 b = mod(uv - h, r) - h;
        vec2 gv = dot(a, a) < dot(b, b) ? a : b;
        float d = 0.5 - domeHexDist(gv);
        return 1.0 - smoothstep(0.016, 0.058, d);
      }`,
    emission: `
      vec3 dCore = vec3(${r.toFixed(3)}, ${g.toFixed(3)}, ${b.toFixed(3)});
      vec3 dDeep = dCore * vec3(0.45, 0.52, 0.62);
      vec3 dBright = mix(dCore, vec3(0.88, 0.97, 1.0), 0.42);
      vec3 nW = normalize(vDomeNormalW);
      vec3 vDir = normalize(view_position - vDomeWorld);
      float NoV = clamp(abs(dot(nW, vDir)), 0.0, 1.0);
      float fresnel = pow(1.0 - NoV, 2.4);

      // Seamless spherical-azimuth / elevation hex mapping (integer period 100 across 2*PI avoids +-PI seam)
      vec3 unitP = normalize(vDomeLocal + vec3(0.0, 0.0001, 0.0));
      float az = atan(unitP.x, unitP.z);
      float azTurns = az * 0.159154943 + 0.5;
      float elev = asin(clamp(unitP.y, -1.0, 1.0));
      vec2 sideUV = vec2(azTurns * 100.0, elev * 15.9154943);
      vec2 capUV = unitP.xz * 26.0;
      float capBlend = smoothstep(0.72, 0.92, unitP.y);
      float hex = mix(domeHexEdge(sideUV), domeHexEdge(capUV), capBlend);

      // Traveling vertical & helical energy pulse wave + subtle shimmer
      float pulse = pow(0.5 + 0.5 * sin(vDomeLocal.y * 0.14 - uTime * 2.2 + az * 2.0), 5.0);
      float shimmer = 0.90 + 0.10 * sin(uTime * 3.1 + vDomeLocal.x * 0.07 - vDomeLocal.z * 0.07);

      // Ground-contact anchor glow band
      float skirt = pow(1.0 - smoothstep(0.0, 14.0, max(vDomeLocal.y, 0.0)), 2.2);

      vec3 shieldCol = mix(dDeep, dCore, clamp(0.45 + fresnel * 0.55 + hex * 0.5, 0.0, 1.0));
      shieldCol = mix(shieldCol, dBright, clamp(hex * 0.42 + pulse * 0.35 + skirt * 0.45 + fresnel * 0.25, 0.0, 0.78));
      dEmission = shieldCol * (0.95 + hex * 0.55 + fresnel * 0.65 + pulse * 0.5 + skirt * 0.6) * shimmer;`,
    opacity: `
      vec3 oNW = normalize(vDomeNormalW);
      vec3 oV = normalize(view_position - vDomeWorld);
      float oFres = pow(1.0 - clamp(abs(dot(oNW, oV)), 0.0, 1.0), 2.3);
      float oSkirt = pow(1.0 - smoothstep(0.0, 14.0, max(vDomeLocal.y, 0.0)), 2.2);
      float oPulse = pow(0.5 + 0.5 * sin(vDomeLocal.y * 0.14 - uTime * 2.2), 5.0);
      vec3 oU = normalize(vDomeLocal + vec3(0.0, 0.0001, 0.0));
      float oAzTurns = atan(oU.x, oU.z) * 0.159154943 + 0.5;
      float oHex = mix(
        domeHexEdge(vec2(oAzTurns * 100.0, asin(clamp(oU.y, -1.0, 1.0)) * 15.9154943)),
        domeHexEdge(oU.xz * 26.0),
        smoothstep(0.72, 0.92, oU.y)
      );
      dAlpha = clamp(0.045 + oFres * 0.44 + oHex * (0.20 + oFres * 0.32 + oPulse * 0.22) + oSkirt * 0.52, 0.0, 0.82);`,
  });
  return mat;
}

/** Ground-contact shimmering ring at the base of the energy dome. */
function makeDomeRingMaterial(team: Team): StandardMaterial {
  const [r, g, b] = DOME_RGB[team];
  const mat = unlit({
    name: `base_dome_ring_${team}`,
    color: team === 'blue' ? '#24b4ff' : '#ff4028',
    opacity: 0.78,
    transparent: true,
    additive: false,
    depthWrite: false,
    doubleSided: true,
  });
  mat.setParameter('uTime', 0);
  addShaderHooks(mat, {
    vsDecl: 'varying vec3 vRingLocal;',
    vsMainEnd: 'vRingLocal = vertex_position.xyz;',
    psDecl: 'uniform float uTime; varying vec3 vRingLocal;',
    emission: `
      float rLen = length(vRingLocal.xz);
      float band = 1.0 - smoothstep(0.0, 2.4, abs(rLen - ${BASE_DOME_RADIUS.toFixed(1)}));
      float ang = atan(vRingLocal.x, vRingLocal.z);
      float sweep = 0.78 + 0.22 * sin(ang * 14.0 - uTime * 2.8);
      vec3 rCol = mix(vec3(${r.toFixed(3)}, ${g.toFixed(3)}, ${b.toFixed(3)}), vec3(0.85, 0.96, 1.0), band * 0.42);
      dEmission = rCol * (0.95 + band * 0.85) * sweep;`,
    opacity: `
      float rLenO = length(vRingLocal.xz);
      float bandO = 1.0 - smoothstep(0.0, 2.8, abs(rLenO - ${BASE_DOME_RADIUS.toFixed(1)}));
      dAlpha = clamp(bandO * 0.80, 0.0, 0.84);`,
  });
  return mat;
}

/** Local spawn slots by role inside base-local frame (+Z faces battlefield center). */
export const BASE_SPAWN_SLOTS_LOCAL: Record<'ground' | 'heli' | 'jet', readonly [number, number][]> = {
  ground: [
    [-38, 14], // Garage apron, directly in front of open drive-through portal
    [-38, -4], // Inside wide-open armored garage bay
    [-18, 14],
    [-18, -6],
    [0, 14],
    [0, -10],
    [-38, 34],
    [-16, 34],
    [12, 26],
  ],
  heli: [
    [38, 6],   // Center of raised octagonal helipad
    [24, 24],
    [38, 34],
    [24, -14],
  ],
  jet: [
    [68, -46], // Runway threshold aligned straight down 285m runway
    [68, -20],
    [68, 6],
  ],
};

export function baseRoleForClass(cls: VehicleClass): 'ground' | 'heli' | 'jet' {
  if (cls === 'f22') return 'jet';
  if (cls === 'littlebird' || cls === 'apache') return 'heli';
  return 'ground';
}

/**
 * Builds one complete GPU-batched Military Base Complex (Garage, Helipad, Runway + Blast Deflector,
 * ATC Radar Command Tower, Fuel Tank Farm, Ammo Bunkers, Perimeter Blast Walls, and Animated Hex Energy Dome).
 */
export function buildBaseComplex(
  team: Team,
  worldX: number,
  worldY: number,
  worldZ: number,
  yaw: number
): BaseComplexResult {
  const root = group(`military_base_${team}`);
  root.setLocalPosition(worldX, worldY, worldZ);
  setLocalEulerRad(root, 0, yaw, 0);

  const cosY = Math.cos(yaw);
  const sinY = Math.sin(yaw);
  const toWorldXZ = (lx: number, lz: number): [number, number] => [
    worldX + lx * cosY + lz * sinY,
    worldZ - lx * sinY + lz * cosY,
  ];

  const colliders: ObstacleCollider[] = [];
  let colIdx = 0;
  const addSolid = (
    lx: number,
    lz: number,
    radius: number,
    height: number,
    kind: ObstacleCollider['kind'] = 'building'
  ) => {
    const [wx, wz] = toWorldXZ(lx, lz);
    colliders.push({
      id: `base_${team}_${colIdx++}`,
      kind,
      x: wx,
      y: worldY,
      z: wz,
      radius,
      height,
      destructible: false,
      destroyed: false,
    });
  };

  // Materials (7 structural buckets + glass + emissive + dome + dome ring)
  const concreteMat = makeConcreteMaterial('#7b7d78', `base_concrete_${team}`);
  const darkConcreteMat = makeConcreteMaterial('#585a57', `base_dark_concrete_${team}`);
  const asphaltMat = makeAsphaltMaterial(`base_asphalt_${team}`);
  const steelMat = makeIndustrialSteelMaterial('#42484d', `base_steel_${team}`, 0.64, 0.46);
  const lightSteelMat = makeIndustrialSteelMaterial('#9da4a8', `base_light_steel_${team}`, 0.42, 0.52);
  const accentMat = makeIndustrialSteelMaterial(TEAM_ACCENT[team], `base_accent_${team}`, 0.35, 0.48);
  const hazardMat = standard({ name: `base_hazard_${team}`, color: '#d8a62a', roughness: 0.72, metalness: 0.08 });
  const paintWhiteMat = standard({ name: `base_paint_white_${team}`, color: '#d8d7d0', roughness: 0.78, metalness: 0.02 });
  const glassMat = standard({
    name: `base_atc_glass_${team}`,
    color: '#1b303c',
    roughness: 0.08,
    metalness: 0.15,
    opacity: 0.72,
    transparent: true,
    envIntensity: 1.35,
  });
  applySurfaceFinish(glassMat, 'glass');

  const warmLightMat = unlit({ name: `base_warm_light_${team}`, color: '#ffcf78' });
  const beaconMat = unlit({ name: `base_beacon_${team}`, color: team === 'blue' ? '#5cd4ff' : '#ff684a' });

  const b = new GeoBucket();
  const flatB = new GeoBucket(); // Non-shadow-casting flat pads & paint markings

  // =========================================================================
  // 1. CENTRAL CONCRETE MOTOR POOL APRON & TAXIWAYS (y top = 0.05)
  // =========================================================================
  flatB.box(darkConcreteMat, 114, 0.18, 92, -8, -0.04, 4);
  // Connecting taxiway from main apron to runway
  flatB.box(asphaltMat, 26, 0.18, 22, 49, -0.035, -18);
  flatB.box(asphaltMat, 26, 0.18, 20, 49, -0.035, 36);
  // Forward exit apron apron extending through North Gate
  flatB.box(asphaltMat, 40, 0.18, 62, 0, -0.035, 68);
  // Painted apron perimeter safety lines & parking bays
  flatB.box(hazardMat, 0.45, 0.03, 52, -22, 0.068, 22);
  flatB.box(hazardMat, 0.45, 0.03, 52, 18, 0.068, 22);
  flatB.box(hazardMat, 16, 0.03, 0.45, -38, 0.068, 20);
  flatB.box(hazardMat, 16, 0.03, 0.45, -38, 0.068, 8);
  flatB.box(hazardMat, 22, 0.03, 0.45, 48, 0.068, -18);
  flatB.box(hazardMat, 22, 0.03, 0.45, 48, 0.068, 36);

  // =========================================================================
  // 2. ARMORED DRIVE-THROUGH VEHICLE GARAGE / HANGAR (West side: lx=-38, lz=-8)
  // =========================================================================
  const gx = -38;
  const gz = -8;
  // Garage floor pad
  flatB.box(concreteMat, 28, 0.22, 38, gx, -0.04, gz);
  // Heavy reinforced side walls (open front at lz=+8 and open rear at lz=-24)
  b.box(concreteMat, 2.2, 10.2, 32, gx - 12.2, 5.1, gz);
  b.box(concreteMat, 2.2, 10.2, 32, gx + 12.2, 5.1, gz);
  // Outer angled concrete wall buttresses (5 per side)
  for (let i = -2; i <= 2; i++) {
    const bz = gz + i * 6.8;
    b.box(darkConcreteMat, 1.8, 7.6, 1.3, gx - 13.8, 3.8, bz);
    b.box(darkConcreteMat, 1.8, 7.6, 1.3, gx + 13.8, 3.8, bz);
    // Steel interior roof trusses spanning overhead (clear height 9.2m)
    b.box(steelMat, 24.4, 0.65, 0.55, gx, 9.65, bz);
    b.box(steelMat, 24.4, 0.45, 0.45, gx, 11.1, bz);
    b.box(steelMat, 0.45, 1.6, 0.45, gx - 6.0, 10.35, bz);
    b.box(steelMat, 0.45, 1.6, 0.45, gx, 10.35, bz);
    b.box(steelMat, 0.45, 1.6, 0.45, gx + 6.0, 10.35, bz);
  }
  // Armored sloped roof deck & fascia headers (front & rear portals stay 8.8m high x 22m wide!)
  b.box(steelMat, 14.5, 0.55, 33.4, gx - 6.7, 11.65, gz, 0, 0, 0.12);
  b.box(steelMat, 14.5, 0.55, 33.4, gx + 6.7, 11.65, gz, 0, 0, -0.12);
  // Portal lintel beams with team accent stripe
  b.box(concreteMat, 26.6, 1.65, 1.2, gx, 9.95, gz + 16.0);
  b.box(concreteMat, 26.6, 1.65, 1.2, gx, 9.95, gz - 16.0);
  b.box(accentMat, 26.8, 0.62, 1.35, gx, 10.1, gz + 16.05);
  b.box(accentMat, 26.8, 0.62, 1.35, gx, 10.1, gz - 16.05);
  // Team accent stripe along outer side walls
  b.box(accentMat, 0.25, 0.85, 32.2, gx - 13.38, 8.2, gz);
  b.box(accentMat, 0.25, 0.85, 32.2, gx + 13.38, 8.2, gz);
  // Overhead yellow repair gantry crane beam inside garage
  b.box(hazardMat, 22.0, 0.55, 0.75, gx, 8.65, gz + 2.5);
  b.box(steelMat, 1.6, 0.9, 1.2, gx - 2.5, 8.15, gz + 2.5);
  // Warm interior bay light strips under both eaves
  b.box(warmLightMat, 0.35, 0.22, 26, gx - 10.6, 8.9, gz);
  b.box(warmLightMat, 0.35, 0.22, 26, gx + 10.6, 8.9, gz);
  // Interior side tool/fuel racks (tucked tight to walls, leaving 18m drive-through lane)
  for (let i = -1; i <= 1; i++) {
    const rz = gz + i * 8.5;
    b.box(steelMat, 1.2, 2.2, 3.6, gx - 10.4, 1.1, rz);
    b.box(hazardMat, 1.1, 0.35, 3.4, gx - 10.3, 2.25, rz);
    b.cyl(accentMat, 0.55, 0.55, 1.6, 10, gx + 10.3, 0.8, rz - 1.2);
    b.cyl(lightSteelMat, 0.55, 0.55, 1.6, 10, gx + 10.3, 0.8, rz + 1.2);
  }
  // Register only the thick West & East garage walls as solid obstacles (center drive-through is 100% open!)
  for (const lz of [-19, -8, 3]) {
    addSolid(gx - 12.2, lz, 3.1, 11.5, 'building');
    addSolid(gx + 12.2, lz, 3.1, 11.5, 'building');
  }

  // =========================================================================
  // 3. DEDICATED HELIPAD (East side: lx=+38, lz=+6)
  // =========================================================================
  const hx = 38;
  const hz = 6;
  // Raised chamfered concrete octagonal deck (top y = 0.08)
  flatB.cyl(concreteMat, 14.5, 15.6, 0.24, 8, hx, -0.04, hz, 0, Math.PI / 8, 0);
  flatB.cyl(darkConcreteMat, 12.8, 13.0, 0.04, 8, hx, 0.075, hz, 0, Math.PI / 8, 0);
  // High-contrast crisp yellow/white H marking
  flatB.box(hazardMat, 1.35, 0.03, 9.6, hx - 3.0, 0.105, hz);
  flatB.box(hazardMat, 1.35, 0.03, 9.6, hx + 3.0, 0.105, hz);
  flatB.box(hazardMat, 6.2, 0.03, 1.35, hx, 0.105, hz);
  // Dashed safety circle (16 crisp white segments around radius 10.8m)
  for (let i = 0; i < 16; i++) {
    const a = (i / 16) * Math.PI * 2;
    flatB.box(paintWhiteMat, 2.3, 0.03, 0.55, hx + Math.sin(a) * 10.8, 0.105, hz + Math.cos(a) * 10.8, 0, a, 0);
  }
  // 4 corner glowing amber helipad beacon housings (low profile, clear of rotors)
  for (const [bx, bz] of [[-12.5, -12.5], [12.5, -12.5], [-12.5, 12.5], [12.5, 12.5]]) {
    b.cyl(steelMat, 0.42, 0.52, 0.45, 8, hx + bx, 0.22, hz + bz);
    b.cyl(warmLightMat, 0.30, 0.30, 0.28, 8, hx + bx, 0.56, hz + bz);
  }

  // =========================================================================
  // 4. PAVED FIGHTER JET RUNWAY & JET BLAST DEFLECTOR (lx=+68, lz=-66..+222)
  // =========================================================================
  const rx = 68;
  const rStart = -66;
  const rEnd = 222;
  const rLen = rEnd - rStart;
  const rMid = (rStart + rEnd) * 0.5;
  // Main asphalt runway strip (top y = 0.06) + concrete shoulders
  flatB.box(darkConcreteMat, 27, 0.18, rLen + 6, rx, -0.045, rMid);
  flatB.box(asphaltMat, 22, 0.18, rLen, rx, -0.03, rMid);
  // Crisp white threshold bars ("piano keys") at both runway ends
  for (const tz of [rStart + 6, rEnd - 8]) {
    for (let k = -3; k <= 3; k++) {
      if (k === 0) continue;
      const ox = k * 2.55;
      flatB.box(paintWhiteMat, 1.3, 0.03, 8.5, rx + ox, 0.075, tz);
    }
  }
  // Solid white runway edge stripes
  flatB.box(paintWhiteMat, 0.45, 0.03, rLen - 6, rx - 9.8, 0.075, rMid);
  flatB.box(paintWhiteMat, 0.45, 0.03, rLen - 6, rx + 9.8, 0.075, rMid);
  // Dashed white centerline
  for (let cz = rStart + 18; cz <= rEnd - 20; cz += 16) {
    flatB.box(paintWhiteMat, 0.55, 0.03, 8.0, rx, 0.075, cz);
  }
  // Edge runway lights along both flanks
  for (let cz = rStart + 6; cz <= rEnd - 6; cz += 28) {
    const lightMat = cz < rStart + 20 || cz > rEnd - 24 ? beaconMat : warmLightMat;
    for (const side of [-12.2, 12.2]) {
      b.cyl(steelMat, 0.22, 0.28, 0.42, 6, rx + side, 0.21, cz);
      b.cyl(lightMat, 0.18, 0.18, 0.22, 6, rx + side, 0.50, cz);
    }
  }
  // Angled Steel Jet Blast Deflector (JBD) behind runway threshold at lz = -74
  b.box(concreteMat, 22, 1.0, 4.2, rx, 0.5, rStart - 7.5);
  b.box(steelMat, 20.4, 4.6, 0.55, rx, 2.6, rStart - 7.8, -0.52, 0, 0);
  b.box(hazardMat, 20.4, 0.55, 0.62, rx, 4.15, rStart - 8.75, -0.52, 0, 0);
  for (let s = -2; s <= 2; s++) {
    b.box(steelMat, 0.45, 3.6, 0.45, rx + s * 4.2, 2.0, rStart - 9.6, 0.48, 0, 0);
  }
  addSolid(rx - 5.5, rStart - 8, 4.5, 4.8, 'barrier');
  addSolid(rx + 5.5, rStart - 8, 4.5, 4.8, 'barrier');

  // =========================================================================
  // 5. AIR TRAFFIC CONTROL / RADAR COMMAND TOWER (lx=+16, lz=-42)
  // =========================================================================
  const tx = 16;
  const tz = -42;
  // Base armored command bunker plinth
  b.box(concreteMat, 12.6, 4.2, 11.4, tx, 2.1, tz);
  b.box(accentMat, 12.8, 0.6, 11.6, tx, 3.8, tz);
  // Concrete core shaft + exterior stairway spine
  b.box(concreteMat, 7.6, 9.6, 7.6, tx, 8.8, tz);
  b.box(darkConcreteMat, 2.2, 12.2, 4.0, tx - 4.4, 6.1, tz);
  // Cantilevered steel observation cab deck
  b.box(darkConcreteMat, 10.6, 0.85, 10.6, tx, 13.8, tz);
  // Angled Fresnel glass observation windows (all 4 sides)
  b.box(glassMat, 9.4, 3.1, 9.4, tx, 15.65, tz);
  // Corner steel mullions framing the glass cab
  for (const [mx, mz] of [[-4.75, -4.75], [4.75, -4.75], [-4.75, 4.75], [4.75, 4.75], [0, -4.75], [0, 4.75], [-4.75, 0], [4.75, 0]]) {
    b.box(steelMat, 0.42, 3.4, 0.42, tx + mx, 15.65, tz + mz);
  }
  // Interior glowing tactical command console visible through glass
  b.box(beaconMat, 5.2, 0.65, 5.2, tx, 14.9, tz);
  // Roof overhang & communications antenna mast
  b.box(concreteMat, 11.2, 0.9, 11.2, tx, 17.55, tz);
  b.box(accentMat, 11.4, 0.35, 11.4, tx, 17.6, tz);
  b.cyl(steelMat, 0.85, 1.05, 1.5, 12, tx, 18.7, tz);
  b.cyl(steelMat, 0.14, 0.22, 6.2, 8, tx + 3.8, 21.0, tz - 3.6);
  b.cyl(beaconMat, 0.28, 0.28, 0.45, 8, tx + 3.8, 24.3, tz - 3.6);
  addSolid(tx, tz, 6.2, 23.0, 'tower');

  // Spinning Radar Dish Entity mounted atop the ATC tower
  const radarDish = group(`base_radar_${team}`);
  radarDish.setLocalPosition(tx, 19.65, tz);
  root.addChild(radarDish);
  const rb = new GeoBucket();
  rb.cyl(steelMat, 0.42, 0.48, 0.9, 10, 0, 0.3, 0);
  rb.box(lightSteelMat, 5.8, 1.85, 0.32, 0, 1.35, 0.35, -0.14, 0, 0);
  rb.box(accentMat, 5.9, 0.3, 0.38, 0, 1.35, 0.36, -0.14, 0, 0);
  rb.box(steelMat, 0.28, 0.28, 1.65, 0, 1.35, 1.15);
  rb.box(beaconMat, 0.45, 0.45, 0.35, 0, 1.35, 2.0);
  rb.flush(radarDish);

  // =========================================================================
  // 6. FUEL TANK FARM (lx=-62, lz=-44) & AMMO BUNKERS (lx=-24,-60 & -52,-68)
  // =========================================================================
  const fx = -62;
  const fz = -44;
  flatB.box(darkConcreteMat, 20, 0.24, 16, fx, -0.02, fz);
  b.box(concreteMat, 20.4, 0.95, 0.55, fx, 0.48, fz + 7.9);
  b.box(concreteMat, 20.4, 0.95, 0.55, fx, 0.48, fz - 7.9);
  for (let i = -1; i <= 1; i++) {
    const cz = fz + i * 4.4;
    b.cyl(lightSteelMat, 1.65, 1.65, 13.0, 14, fx, 2.35, cz, 0, 0, Math.PI * 0.5);
    b.cyl(accentMat, 1.7, 1.7, 1.2, 14, fx, 2.35, cz, 0, 0, Math.PI * 0.5);
    b.box(concreteMat, 1.2, 1.6, 2.8, fx - 4.2, 0.8, cz);
    b.box(concreteMat, 1.2, 1.6, 2.8, fx + 4.2, 0.8, cz);
  }
  b.box(steelMat, 0.45, 0.45, 11.2, fx + 7.2, 1.4, fz);
  addSolid(fx, fz, 9.6, 4.6, 'station');

  // Reinforced Ammo Bunkers
  for (const [bx, bz] of [[-22, -62], [-50, -68]]) {
    b.rbox(concreteMat, 13.5, 4.8, 10.2, 0.75, bx, 2.3, bz);
    b.box(darkConcreteMat, 14.2, 0.65, 10.8, bx, 4.85, bz);
    b.box(steelMat, 4.4, 3.4, 0.45, bx, 1.7, bz + 5.15);
    b.box(hazardMat, 4.8, 0.42, 0.52, bx, 3.65, bz + 5.18);
    b.box(accentMat, 13.7, 0.5, 0.35, bx, 4.3, bz + 5.15);
    addSolid(bx, bz, 7.6, 5.2, 'building');
  }

  // =========================================================================
  // 7. PERIMETER CONCRETE BLAST WALLS WITH WIDE OPEN N/S/E/W GATES
  // =========================================================================
  const addWallSpan = (x1: number, z1: number, x2: number, z2: number) => {
    const dx = x2 - x1;
    const dz = z2 - z1;
    const len = Math.hypot(dx, dz);
    const midX = (x1 + x2) * 0.5;
    const midZ = (z1 + z2) * 0.5;
    const ang = Math.atan2(dx, dz);
    // T-wall concrete barrier + base footing + team stripe
    b.box(concreteMat, 1.4, 4.2, len, midX, 2.1, midZ, 0, ang, 0);
    b.box(darkConcreteMat, 2.6, 0.65, len, midX, 0.32, midZ, 0, ang, 0);
    b.box(accentMat, 1.52, 0.42, len, midX, 3.55, midZ, 0, ang, 0);
    // Register solid cylinder colliders along the wall span
    const steps = Math.max(1, Math.round(len / 8));
    for (let i = 0; i < steps; i++) {
      const t = (i + 0.5) / steps;
      addSolid(x1 + dx * t, z1 + dz * t, 2.8, 4.5, 'barrier');
    }
  };

  // North Perimeter (leaves huge 52m Main Gate [-26..+26] and Runway corridor [+48..+88] wide open!)
  addWallSpan(-84, 58, -56, 82);
  addWallSpan(-56, 82, -26, 82);
  addWallSpan(26, 82, 46, 82);
  // North Main Gate guardhouse pylons + overhead marker beacons
  for (const gxSide of [-26, 26]) {
    b.box(darkConcreteMat, 4.2, 6.0, 4.2, gxSide, 3.0, 82);
    b.box(accentMat, 4.4, 0.7, 4.4, gxSide, 5.4, 82);
    b.cyl(beaconMat, 0.35, 0.35, 0.5, 8, gxSide, 6.25, 82);
  }
  // West Perimeter (leaves 36m West Gate [-18..+18] open!)
  addWallSpan(-86, 58, -86, 18);
  addWallSpan(-86, -18, -86, -58);
  addWallSpan(-86, -58, -62, -84);
  // South Perimeter (leaves 40m South Gate [-20..+20] open!)
  addWallSpan(-62, -84, -20, -86);
  addWallSpan(20, -86, 48, -86);

  // Flush all structural & flat geometry buckets (~9 draw calls total!)
  b.flush(root, [], true);
  flatB.flush(root, [], false);

  // =========================================================================
  // 8. GLOWING HEX-GRID ENERGY DOME (R = 115m) + GROUND CONTACT RING
  // =========================================================================
  const domeGeo = sphere(BASE_DOME_RADIUS, 48, 22, 0, Math.PI * 2, 0, Math.PI * 0.52);
  const domeMat = makeEnergyDomeMaterial(team);
  const domeMesh = meshNode(domeGeo, domeMat, root, {
    name: `base_energy_dome_${team}`,
    castShadows: false,
    receiveShadows: false,
  });
  domeMesh.setLocalPosition(0, -1.5, 0);
  domeMesh.render!.meshInstances[0].drawOrder = 6;
  domeMesh.render!.meshInstances[0].cull = false;

  const ringGeo = ring(BASE_DOME_RADIUS - 3.2, BASE_DOME_RADIUS + 3.2, 72).rotateX(-Math.PI * 0.5);
  const ringMat = makeDomeRingMaterial(team);
  const ringMesh = meshNode(ringGeo, ringMat, root, {
    name: `base_dome_ring_${team}`,
    castShadows: false,
    receiveShadows: false,
  });
  ringMesh.setLocalPosition(0, 0.14, 0);
  ringMesh.render!.meshInstances[0].drawOrder = 5;
  ringMesh.render!.meshInstances[0].cull = false;

  // Avoid unused import warnings if plane/roundedBox aren't used directly
  void plane;
  void roundedBox;
  void Geo;
  void Vec3;

  return {
    root,
    radarDish,
    animatedMaterials: [domeMat, ringMat],
    colliders,
  };
}
