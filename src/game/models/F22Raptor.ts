import type { Entity, StandardMaterial } from 'playcanvas';
import { applyRealisticArmorShader, standard, unlit } from '../engine/materials';
import type { StandardOptions } from '../engine/materials';
import type { InstantiatedTankRig } from '../AssetLoader';
import type { Team } from '../types';
import { cone, cylinder, extrude, Geo, Shape } from '../engine/geometry';
import { clamp, Vec2, Vec3 } from '../engine/math';
import { group, meshNode, setVisible, userData } from '../engine/scene';
import { GeoBucket } from './GeoBucket';
import { applySurfaceFinish } from './SurfaceFinish';

function mat(color: string | number, roughness: number, metalness: number, extra: Partial<StandardOptions> = {}): StandardMaterial {
  return standard({ color, roughness, metalness, envIntensity: 1.1, ...extra });
}

/**
 * 5th-generation F-22 Raptor stealth air-superiority fighter.
 * Oriented along +Z (nose forward), +Y up, grounded at y = 0 on tricycle landing gear.
 */
export function buildF22RaptorRig(team: Team): InstantiatedTankRig {
  const isBlue = team === 'blue';
  const root = group(`f22_${team}`);
  const hullTiltGroup = group('hull_tilt_group', root);
  const visualRoot = group('f22_visual', hullTiltGroup);
  const hullMeshes: Entity[] = [];

  // Metallic stealth RAM coatings: USAF air-superiority two-tone grey vs Aggressor dark slate
  const bodyMat = mat(isBlue ? '#6e7982' : '#58514a', 0.44, 0.42, { envIntensity: 1.25 });
  applyRealisticArmorShader(bodyMat, 'f22-body', { grain: 0.35 });
  const darkMat = mat(isBlue ? '#48525b' : '#3a342f', 0.48, 0.46, { envIntensity: 1.2 });
  applyRealisticArmorShader(darkMat, 'f22-dark', { grain: 0.35 });
  const trimMat = mat(isBlue ? '#8b97a0' : '#7a6856', 0.46, 0.36);
  const nozzleMat = mat('#222629', 0.36, 0.78, { envIntensity: 1.25 });
  const intakeDark = mat('#111417', 0.85, 0.15);
  const accentMat = mat(isBlue ? '#4f7c9b' : '#b2563c', 0.52, 0.28);
  const strutMat = mat('#b6bcc0', 0.38, 0.72);
  const tireMat = mat('#16181a', 0.92, 0.04);
  const canopyMat = mat('#5c4a24', 0.14, 0.72, {
    emissive: '#3a2c10',
    emissiveIntensity: 0.22,
    opacity: 0.72,
    transparent: true,
    envIntensity: 1.5,
  });
  applySurfaceFinish(canopyMat, 'glass');

  const b = new GeoBucket();

  // ---------------- Central Blended Stealth Fuselage ----------------
  // Side elevation profile stops ahead of the cockpit so the tapered stealth radome forms a sharp point.
  const centerSide = new Shape([
    new Vec2(-4.55, 0.98),
    new Vec2(-2.20, 0.86),
    new Vec2(1.90, 0.86),
    new Vec2(3.35, 0.96),
    new Vec2(3.35, 1.44),
    new Vec2(2.10, 1.54),
    new Vec2(0.45, 1.62),
    new Vec2(-2.60, 1.54),
    new Vec2(-4.55, 1.42),
  ]);
  b.put(bodyMat, extrude(centerSide, { depth: 1.24, bevelEnabled: false }).rotateY(-Math.PI / 2).translate(0.62, 0, 0));

  // Sleek chined stealth radome tapering smoothly from cockpit front (z = 3.25) to sharp point (z = 5.95)
  const noseUpper = cone(0.62, 2.72, 6).rotateX(Math.PI / 2).scale(1.12, 0.44, 1);
  b.put(bodyMat, noseUpper, 0, 1.22, 4.58);
  const noseRadome = cone(0.32, 1.45, 8).rotateX(Math.PI / 2).scale(1.06, 0.56, 1);
  b.put(trimMat, noseRadome, 0, 1.19, 5.26);

  // Upper spine fairing behind cockpit & twin dorsal engine humps
  for (const sx of [-1, 1]) {
    b.rbox(darkMat, 0.56, 0.36, 5.4, 0.08, sx * 0.44, 1.44, -1.72);
    // Caret-shaped stealth DSI side air intakes tucked under LERX
    const intakeSide = new Shape([
      new Vec2(-1.6, 0.90),
      new Vec2(2.35, 0.94),
      new Vec2(2.62, 1.36),
      new Vec2(-1.6, 1.42),
    ]);
    b.put(bodyMat, extrude(intakeSide, { depth: 0.58, bevelEnabled: false }).rotateY(-Math.PI / 2).translate(sx * 0.82 + 0.29, 0, 0));
    // Dark intake throat opening
    b.box(intakeDark, 0.44, 0.34, 0.08, sx * 0.84, 1.16, 2.48, -0.18, sx * 0.22);
    // Intake outer lip / diverterless bump
    b.box(trimMat, 0.06, 0.42, 0.46, sx * 1.10, 1.16, 2.30, -0.18, sx * 0.16);
  }

  // Forward chine strakes blending nose into wing leading edges
  const chinePlan = new Shape([
    new Vec2(0.0, 5.45),
    new Vec2(0.62, 3.85),
    new Vec2(1.18, 2.25),
    new Vec2(1.18, 0.85),
    new Vec2(-1.18, 0.85),
    new Vec2(-1.18, 2.25),
    new Vec2(-0.62, 3.85),
  ]);
  b.put(darkMat, extrude(chinePlan, { depth: 0.14, bevelEnabled: false }).rotateX(Math.PI / 2), 0, 1.25, 0);

  // ---------------- Iconic Trapezoidal Clipped-Delta Main Wings ----------------
  const wingPlan = new Shape([
    new Vec2(0.70, 1.65),
    new Vec2(3.92, -1.25),
    new Vec2(3.92, -1.96),
    new Vec2(0.70, -2.42),
    new Vec2(-0.70, -2.42),
    new Vec2(-3.92, -1.96),
    new Vec2(-3.92, -1.25),
    new Vec2(-0.70, 1.65),
  ]);
  b.put(bodyMat, extrude(wingPlan, { depth: 0.13, bevelEnabled: false }).rotateX(Math.PI / 2), 0, 1.26, 0);

  // Darker stealth radar-absorbent wing centre panels & squadron stripes
  const wingPatch = new Shape([
    new Vec2(1.05, 0.92),
    new Vec2(3.38, -1.22),
    new Vec2(3.38, -1.78),
    new Vec2(1.05, -2.14),
  ]);
  const wingPatchGeo = extrude(wingPatch, { depth: 0.025, bevelEnabled: false }).rotateX(Math.PI / 2);
  b.put(darkMat, wingPatchGeo, 0, 1.285, 0);
  const wingPatchL = new Shape([
    new Vec2(-1.05, 0.92),
    new Vec2(-1.05, -2.14),
    new Vec2(-3.38, -1.78),
    new Vec2(-3.38, -1.22),
  ]);
  b.put(darkMat, extrude(wingPatchL, { depth: 0.025, bevelEnabled: false }).rotateX(Math.PI / 2), 0, 1.285, 0);
  for (const sx of [-1, 1]) {
    b.box(accentMat, 0.65, 0.03, 0.24, sx * 2.55, 1.275, -1.35, 0, sx * 0.25);
  }

  // ---------------- Swept All-Moving Horizontal Stabilators ----------------
  const stabPlan = new Shape([
    new Vec2(0.72, -2.88),
    new Vec2(2.38, -4.08),
    new Vec2(2.38, -4.58),
    new Vec2(0.72, -4.42),
    new Vec2(-0.72, -4.42),
    new Vec2(-2.38, -4.58),
    new Vec2(-2.38, -4.08),
    new Vec2(-0.72, -2.88),
  ]);
  b.put(darkMat, extrude(stabPlan, { depth: 0.09, bevelEnabled: false }).rotateX(Math.PI / 2), 0, 1.22, 0);

  // ---------------- Twin Canted Outward Vertical Tail Fins (Signature F-22 V-Tail) ----------------
  const finShape = new Shape([
    new Vec2(-4.20, 0.0),
    new Vec2(-2.12, 0.0),
    new Vec2(-3.08, 1.56),
    new Vec2(-3.88, 1.56),
  ]);
  const finGeo = extrude(finShape, { depth: 0.085, bevelEnabled: false }).rotateY(-Math.PI / 2).translate(0.0425, 0, 0);
  for (const sx of [-1, 1]) {
    b.put(darkMat, finGeo, sx * 0.72, 1.44, 0, 0, 0, -sx * 0.44);
    // Tail tip squadron flash
    b.box(accentMat, 0.095, 0.16, 0.66, sx * 1.28, 2.70, -3.45, 0, 0, -sx * 0.44);
  }

  // ---------------- Twin Rectangular 2D Thrust-Vectoring Exhaust Nozzles ----------------
  for (const sx of [-1, 1]) {
    const nx = sx * 0.44;
    b.rbox(nozzleMat, 0.62, 0.36, 0.64, 0.03, nx, 1.22, -4.68);
    b.box(intakeDark, 0.48, 0.22, 0.16, nx, 1.22, -4.98);
    // Upper/lower 2D vectoring petals
    b.box(nozzleMat, 0.56, 0.05, 0.34, nx, 1.38, -4.90, 0.14);
    b.box(nozzleMat, 0.56, 0.05, 0.34, nx, 1.06, -4.90, -0.14);
  }

  // ---------------- Cockpit Tub & Gold-Tinted Stealth Bubble Canopy ----------------
  b.rbox(intakeDark, 0.72, 0.28, 1.92, 0.04, 0, 1.52, 2.48);
  b.rbox(darkMat, 0.34, 0.34, 0.36, 0.04, 0, 1.66, 2.25); // ejection seat headrest
  const canopySide = new Shape([
    new Vec2(1.42, 1.52),
    new Vec2(3.68, 1.40),
    new Vec2(3.15, 1.88),
    new Vec2(2.42, 2.02),
    new Vec2(1.72, 1.82),
  ]);
  b.put(canopyMat, extrude(canopySide, { depth: 0.68, bevelEnabled: false }).rotateY(-Math.PI / 2).translate(0.34, 0, 0));

  // Ventral weapons bay panel outline
  b.rbox(darkMat, 1.18, 0.08, 2.45, 0.02, 0, 0.84, 0.05);

  b.flush(visualRoot, hullMeshes);

  // ---------------- Retractable Tricycle Landing Gear (Grounded cleanly at y = 0) ----------------
  const gearGroup = group('f22_landing_gear', visualRoot);
  const gearB = new GeoBucket();
  // Nose landing gear (z = +3.30, tyre radius 0.22 centered at y = 0.22 -> bottom at y = 0.0)
  gearB.cyl(strutMat, 0.055, 0.065, 0.80, 10, 0, 0.60, 3.30);
  gearB.cyl(tireMat, 0.22, 0.22, 0.16, 16, 0, 0.22, 3.30, 0, 0, Math.PI / 2);
  gearB.cyl(strutMat, 0.10, 0.10, 0.18, 10, 0, 0.22, 3.30, 0, 0, Math.PI / 2);
  // Left & Right Main landing gear (x = +/-1.08, z = -0.68, tyre radius 0.27 centered at y = 0.27 -> bottom at y = 0.0)
  for (const sx of [-1, 1]) {
    const gx = sx * 1.08;
    gearB.cyl(strutMat, 0.065, 0.075, 0.86, 10, gx, 0.68, -0.68);
    gearB.box(strutMat, 0.42, 0.07, 0.07, sx * 0.86, 0.90, -0.68, 0, 0, sx * 0.25);
    gearB.cyl(tireMat, 0.27, 0.27, 0.22, 18, gx, 0.27, -0.68, 0, 0, Math.PI / 2);
    gearB.cyl(strutMat, 0.13, 0.13, 0.24, 12, gx, 0.27, -0.68, 0, 0, Math.PI / 2);
  }
  gearB.flush(gearGroup, hullMeshes);

  // ---------------- Twin Animated Afterburner Plumes ----------------
  const burnerGroup = group('f22_afterburners', visualRoot);
  userData(burnerGroup).noDamageBounds = true;
  const burnerMatOuter = unlit({ color: '#ff8a28', opacity: 0.72, transparent: true, depthWrite: false, additive: true });
  const burnerMatInner = unlit({ color: '#9ee6ff', opacity: 0.88, transparent: true, depthWrite: false, additive: true });
  const outerConeGeo = cone(0.24, 2.2, 12).rotateX(-Math.PI / 2).translate(0, 0, -1.1);
  const innerConeGeo = cone(0.14, 1.45, 10).rotateX(-Math.PI / 2).translate(0, 0, -0.72);
  const burners: Entity[] = [];
  for (const sx of [-1, 1]) {
    const bNode = group(`f22_burner_${sx < 0 ? 'L' : 'R'}`, burnerGroup);
    bNode.setLocalPosition(sx * 0.44, 1.22, -5.02);
    meshNode(outerConeGeo, burnerMatOuter, bNode, { castShadows: false, receiveShadows: false });
    meshNode(innerConeGeo, burnerMatInner, bNode, { castShadows: false, receiveShadows: false });
    bNode.setLocalScale(0.01, 0.01, 0.01);
    burners.push(bNode);
  }

  // ---------------- Internal Bay AIM-9X/AIM-120 Missiles & M61A2 Vulcan Mount ----------------
  const turretPivot = group('f22_weapon_pivot', visualRoot);
  const turretRestPos = new Vec3(0, 1.12, 1.8);
  turretPivot.setLocalPosition(turretRestPos);
  const gunPivot = group('f22_gun_pivot', turretPivot);
  const gunRecoilGroup = group('f22_gun_recoil', gunPivot);
  const muzzleNode = group('muzzle_datum', gunRecoilGroup);
  const coaxNode = group('coax_datum', gunRecoilGroup);
  muzzleNode.setLocalPosition(0, -0.22, 0.8);
  coaxNode.setLocalPosition(0.58, 0.22, 0.15);

  const rocketMeshes: Entity[] = [];
  const aimGeo = Geo.merge([
    cylinder(0.055, 0.055, 1.45, 10).rotateX(Math.PI / 2),
    cone(0.055, 0.28, 10).rotateX(Math.PI / 2).translate(0, 0, 0.86),
  ])!;
  const aimMat = mat('#d6d4cc', 0.4, 0.42);
  for (let i = 0; i < 6; i++) {
    const col = (i % 3) - 1;
    const row = Math.floor(i / 3);
    const m = group(`f22_aim_${i}`, visualRoot);
    m.setLocalPosition(col * 0.32, 0.82, 0.65 - row * 1.15);
    meshNode(aimGeo, aimMat, m, { castShadows: false, receiveShadows: false });
    rocketMeshes.push(m);
  }

  let burnerPulse = 0;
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
    wheels: [],
    steerNodes: [],
    rocketMeshes,
    hullMeshes,
    // Called every flight step with throttle-scaled dt; animates afterburners & landing gear retraction!
    spinRotors(dt) {
      burnerPulse += dt * 32;
      // Extract approximate throttle from rotorDt scaling (Tank passes dt * (0.42 + throttle * 0.7))
      const flick = 0.92 + 0.16 * Math.sin(burnerPulse);
      const rootY = root.getLocalPosition().y;
      const airborneGearRetract = rootY > 12;
      setVisible(gearGroup, !airborneGearRetract);
      const ab = clamp((dt > 0 ? 1 : 0), 0, 1);
      for (const bn of burners) {
        const len = Math.max(0.15, ab * flick);
        bn.setLocalScale(0.85, 0.72, len);
      }
    },
    articulate(throttle01) {
      // Used by Tank.stepJetFlight to drive exact afterburner scale from throttle (0..1) and gear retract
      const t = clamp(throttle01, 0, 1);
      const show = t > 0.28;
      setVisible(burnerGroup, show);
      if (show) {
        const s = clamp((t - 0.25) / 0.75, 0.12, 1.35) * (0.92 + 0.14 * Math.sin(burnerPulse));
        for (const bn of burners) bn.setLocalScale(0.75 + 0.3 * t, 0.65 + 0.25 * t, s * 1.45);
      }
    },
  };
}
