import type { Entity, StandardMaterial } from 'playcanvas';
import { applyRealisticArmorShader } from '../engine/materials';
import type { InstantiatedTankRig } from '../AssetLoader';
import type { Team } from '../types';
import { cone, cylinder, extrude, Geo, Shape, torus } from '../engine/geometry';
import { standard } from '../engine/materials';
import type { StandardOptions } from '../engine/materials';
import { setLocalEulerRad, Vec2, Vec3 } from '../engine/math';
import { group, meshNode, userData } from '../engine/scene';
import { GeoBucket } from './GeoBucket';
import { applySurfaceFinish } from './SurfaceFinish';
import { addSixWheels, SIX_WHEEL_BASE } from './SixWheelBase';

function mat(color: string | number, roughness: number, metalness: number, extra: Partial<StandardOptions> = {}): StandardMaterial {
  return standard({ color, roughness, metalness, envIntensity: 1, ...extra });
}

export function buildAntiAirRig(team: Team): InstantiatedTankRig {
  const isBlue = team === 'blue';
  const root = group(`aa_${team}`);
  const hullTiltGroup = group('hull_tilt_group', root);
  const visualRoot = group('aa_visual', hullTiltGroup);
  const hullMeshes: Entity[] = [];

  const paintMat = mat(isBlue ? '#48594c' : '#736148', 0.58, 0.28, { envIntensity: 1.05 });
  applyRealisticArmorShader(paintMat, 'aa-paint', { grain: 0.5 });
  const darkPaint = mat(isBlue ? '#36443a' : '#594a36', 0.65, 0.24);
  applyRealisticArmorShader(darkPaint, 'aa-dark', { grain: 0.5 });
  const steelMat = mat('#2d3230', 0.44, 0.72, { envIntensity: 1.15 });
  applyRealisticArmorShader(steelMat, 'aa-steel', { grain: 0.5 });
  const darkSteel = mat('#1d2020', 0.54, 0.62);
  applyRealisticArmorShader(darkSteel, 'aa-dark-steel', { grain: 0.5 });
  const glassMat = mat('#17292e', 0.2, 0.68, { envIntensity: 1.25 });
  applySurfaceFinish(glassMat, 'glass');
  const lensMat = mat('#d9cf98', 0.28, 0.36, { emissive: '#8d7d3c', emissiveIntensity: 0.55 });
  const tailMat = mat('#6e251e', 0.34, 0.14, { emissive: '#5e1612', emissiveIntensity: 0.42 });
  const radarFace = mat(isBlue ? '#7a8a7e' : '#96866a', 0.5, 0.45, { envIntensity: 1.1 });
  const missileMat = mat('#c8c4b2', 0.42, 0.38);
  const bandMat = mat(isBlue ? '#4e7794' : '#a85d44', 0.48, 0.3);

  const hull = new GeoBucket();

  // Solid axles and frame rails joining all six wheel hubs to the armored lower hull.
  for (const z of SIX_WHEEL_BASE.axleZ) {
    hull.cyl(darkSteel, 0.10, 0.10, SIX_WHEEL_BASE.trackX * 2, 12, 0, SIX_WHEEL_BASE.wheelRadius, z, 0, 0, Math.PI / 2);
    hull.rbox(steelMat, 0.36, 0.24, 0.34, 0.03, 0, SIX_WHEEL_BASE.wheelRadius, z);
    for (const sx of [-1, 1]) {
      hull.box(steelMat, 0.12, 0.36, 0.24, sx * 0.64, 0.76, z);
    }
  }
  hull.cyl(darkSteel, 0.08, 0.08, 4.9, 10, 0, 0.64, 0, Math.PI / 2);

  // Lower hull tub (fits cleanly between inner tyre sidewalls at +/-0.84).
  const lowerProfile = new Shape([
    new Vec2(-3.20, 0.80), new Vec2(2.75, 0.80), new Vec2(3.32, 1.26),
    new Vec2(3.25, 1.38), new Vec2(-3.26, 1.38),
  ]);
  hull.put(darkPaint, extrude(lowerProfile, { depth: 1.56, bevelEnabled: false }).rotateY(-Math.PI / 2).translate(0.78, 0, 0));

  // Upper sloped armored hull body extending over the wheels.
  const upperProfile = new Shape([
    new Vec2(-3.26, 1.26), new Vec2(3.30, 1.26), new Vec2(2.55, 1.74),
    new Vec2(-3.08, 1.74), new Vec2(-3.28, 1.56),
  ]);
  hull.put(paintMat, extrude(upperProfile, { depth: 2.34, bevelEnabled: false }).rotateY(-Math.PI / 2).translate(1.17, 0, 0));

  // Side armored sponsons and fenders with flared mudguards.
  for (const sx of [-1, 1]) {
    hull.rbox(darkPaint, 0.28, 0.18, 6.26, 0.03, sx * 1.12, 1.30, 0.02);
    hull.rbox(paintMat, 0.14, 0.30, 2.35, 0.02, sx * 1.18, 1.52, 0.65);
    hull.rbox(darkPaint, 0.20, 0.28, 0.92, 0.025, sx * 1.14, 1.52, -2.55);
    hull.rbox(steelMat, 0.16, 0.22, 0.64, 0.02, sx * 1.15, 1.52, -0.15);
    // Armored headlight pods & tow hooks
    hull.rbox(darkSteel, 0.24, 0.16, 0.16, 0.02, sx * 0.88, 1.32, 3.22);
    hull.rbox(lensMat, 0.16, 0.10, 0.04, 0.01, sx * 0.88, 1.32, 3.30);
    hull.put(steelMat, torus(0.06, 0.02, 8, 12, Math.PI), sx * 0.56, 1.02, 3.10);
    // Tail lights
    hull.rbox(darkSteel, 0.22, 0.12, 0.06, 0.015, sx * 0.88, 1.44, -3.26);
    hull.rbox(tailMat, 0.15, 0.08, 0.03, 0.01, sx * 0.88, 1.44, -3.29);
  }

  // Front armored driver hood, vision blocks, and glacis armor plate.
  hull.rbox(darkPaint, 1.44, 0.20, 0.68, 0.03, 0, 1.72, 1.88);
  for (const vx of [-0.40, 0, 0.40]) {
    hull.rbox(darkSteel, 0.30, 0.14, 0.08, 0.015, vx, 1.73, 2.22);
    hull.rbox(glassMat, 0.24, 0.09, 0.04, 0.01, vx, 1.73, 2.25);
  }
  // Engine deck grilles & twin exhaust mufflers
  for (let i = 0; i < 6; i++) {
    hull.box(darkSteel, 0.72, 0.04, 0.08, -0.45, 1.75, -2.15 - i * 0.16);
    hull.box(darkSteel, 0.72, 0.04, 0.08, 0.45, 1.75, -2.15 - i * 0.16);
  }
  for (const sx of [-1, 1]) {
    hull.cyl(steelMat, 0.065, 0.065, 1.05, 10, sx * 0.94, 1.78, -2.55, Math.PI / 2);
  }
  // Whip communications antenna
  hull.cyl(darkSteel, 0.012, 0.020, 1.45, 6, -0.96, 2.45, -2.95);

  const { wheels, steerNodes } = addSixWheels(visualRoot, hullMeshes);
  hull.flush(visualRoot, hullMeshes);

  // ---------------- SPAAG Radar Turret ----------------
  const turretPivot = group('aa_turret_pivot', hullTiltGroup);
  const turretRestPos = new Vec3(0, 1.72, -0.25);
  turretPivot.setLocalPosition(turretRestPos);

  const tur = new GeoBucket();
  tur.cyl(darkSteel, 0.92, 0.98, 0.16, 24, 0, 0.06, 0);
  // Sloped Gepard/Pantsir turret shell
  const turretSide = new Shape([
    new Vec2(-1.12, 0.10), new Vec2(1.06, 0.10), new Vec2(0.84, 0.74),
    new Vec2(-0.98, 0.74), new Vec2(-1.18, 0.42),
  ]);
  tur.put(paintMat, extrude(turretSide, { depth: 1.56, bevelEnabled: false }).rotateY(-Math.PI / 2).translate(0.78, 0, 0));
  // Front electro-optical / tracking radar dome on turret brow
  tur.rbox(darkPaint, 0.56, 0.30, 0.36, 0.04, 0, 0.62, 0.94);
  tur.cyl(radarFace, 0.17, 0.17, 0.08, 18, 0, 0.62, 1.13, Math.PI / 2);
  tur.rbox(glassMat, 0.14, 0.12, 0.06, 0.015, 0.36, 0.62, 0.98);
  // Commander cupola hatch & side smoke/flare dischargers
  tur.cyl(darkPaint, 0.28, 0.30, 0.12, 16, -0.36, 0.78, 0.12);
  tur.cyl(darkPaint, 0.24, 0.26, 0.10, 16, 0.36, 0.77, 0.18);
  for (const sx of [-1, 1]) {
    // Side trunnion housings
    tur.rbox(darkPaint, 0.24, 0.42, 0.72, 0.03, sx * 0.86, 0.42, 0.18);
    tur.cyl(steelMat, 0.16, 0.16, 0.18, 16, sx * 0.96, 0.42, 0.22, 0, 0, Math.PI / 2);
    // Triple flare/smoke countermeasure tubes
    for (let k = 0; k < 3; k++) {
      tur.cyl(darkSteel, 0.038, 0.038, 0.24, 8, sx * 0.82, 0.62, -0.32 - k * 0.14, -0.45, sx * 0.35);
    }
  }
  // Search radar mast base
  tur.cyl(steelMat, 0.18, 0.22, 0.24, 16, 0, 0.82, -0.58);
  tur.flush(turretPivot, hullMeshes);

  // Continuously rotating search radar dish on turret roof
  const radarPivot = group('aa_search_radar', turretPivot);
  radarPivot.setLocalPosition(0, 0.94, -0.58);
  userData(radarPivot).noDamageBounds = true;
  const rad = new GeoBucket();
  rad.cyl(darkSteel, 0.11, 0.13, 0.28, 12, 0, 0.12, 0);
  rad.rbox(darkPaint, 1.46, 0.30, 0.12, 0.025, 0, 0.34, -0.02, -0.18);
  rad.rbox(radarFace, 1.36, 0.22, 0.05, 0.015, 0, 0.34, 0.04, -0.18);
  for (const sx of [-1, 1]) {
    rad.rbox(darkPaint, 0.08, 0.32, 0.18, 0.015, sx * 0.72, 0.34, 0.02, -0.18);
  }
  rad.box(steelMat, 0.05, 0.05, 0.24, 0, 0.34, 0.14);
  rad.rbox(darkSteel, 0.12, 0.09, 0.08, 0.015, 0, 0.34, 0.26);
  rad.flush(radarPivot, hullMeshes);

  // ---------------- Elevating Twin 35mm Cannons + Quad SAM Pods ----------------
  const gunPivot = group('aa_gun_pivot', turretPivot);
  gunPivot.setLocalPosition(0, 0.42, 0.22);
  const gunRecoilGroup = group('aa_gun_recoil', gunPivot);

  const gunB = new GeoBucket();
  const rocketMeshes: Entity[] = [];
  const samGeo = Geo.merge([
    cylinder(0.068, 0.068, 1.15, 14).rotateX(Math.PI / 2).translate(0, 0, -0.12),
    cone(0.068, 0.26, 14).rotateX(Math.PI / 2).translate(0, 0, 0.58),
  ])!;
  const bandGeo = cylinder(0.071, 0.071, 0.06, 14).rotateX(Math.PI / 2);

  for (const sx of [-1, 1]) {
    const gx = sx * 1.04;
    // 35mm KDA autocannon breech housing & feed chute
    gunB.rbox(darkPaint, 0.28, 0.34, 0.92, 0.03, gx, 0.02, 0.06);
    gunB.rbox(steelMat, 0.14, 0.18, 0.44, 0.02, gx - sx * 0.14, 0.0, 0.0);
    // Fluted cooling jacket & long 35mm barrel
    gunB.cyl(darkSteel, 0.088, 0.096, 0.78, 14, gx, 0.04, 0.88, Math.PI / 2);
    gunB.cyl(steelMat, 0.052, 0.066, 1.56, 14, gx, 0.04, 1.88, Math.PI / 2);
    // Slotted muzzle velocity radar brake
    gunB.cyl(darkSteel, 0.074, 0.068, 0.22, 14, gx, 0.04, 2.68, Math.PI / 2);
    gunB.rbox(steelMat, 0.08, 0.14, 0.16, 0.015, gx, 0.14, 2.52);

    // Outboard Dual SAM Launcher Pod (2 stacked tubes per side = 4 SAMs total)
    const px = sx * 1.38;
    gunB.box(steelMat, 0.28, 0.10, 0.58, sx * 1.21, 0.02, -0.02);
    gunB.rbox(paintMat, 0.30, 0.56, 1.38, 0.03, px, 0.04, -0.04);
    for (const row of [-1, 1]) {
      const ty = 0.04 + row * 0.14;
      gunB.cyl(darkSteel, 0.095, 0.095, 1.44, 14, px, ty, -0.04, Math.PI / 2);
      const sam = group(`aa_sam_${rocketMeshes.length}`, gunRecoilGroup);
      sam.setLocalPosition(px, ty, 0.14);
      meshNode(samGeo, missileMat, sam, { castShadows: true, receiveShadows: true });
      const bNode = meshNode(bandGeo, bandMat, sam, { castShadows: false, receiveShadows: false });
      bNode.setLocalPosition(0, 0, 0.28);
      rocketMeshes.push(sam);
    }
  }
  gunB.flush(gunRecoilGroup, hullMeshes);

  const muzzleNode = group('muzzle_datum', gunRecoilGroup);
  const coaxNode = group('coax_datum', gunRecoilGroup);
  muzzleNode.setLocalPosition(0, 0.04, 2.82);
  coaxNode.setLocalPosition(0, 0.04, 2.82);

  let radarAngle = 0;
  return {
    root,
    hullTiltGroup,
    visualRoot,
    turretPivot,
    turretRestPos,
    gunPivot,
    gunRecoilGroup,
    muzzleNode,
    coaxNode,
    rwsNode: null,
    wheels,
    steerNodes,
    rocketMeshes,
    hullMeshes,
    spinRotors(dt) {
      radarAngle += 3.2 * dt;
      setLocalEulerRad(radarPivot, 0, radarAngle, 0);
    },
  };
}
