import type { Entity } from 'playcanvas';
import type { InstantiatedTankRig } from '../AssetLoader';
import { box, cylinder, Geo, roundedBox } from '../engine/geometry';
import { standard } from '../engine/materials';
import { setLocalEulerRad, Vec3 } from '../engine/math';
import { findByName, group, markSharedMesh, meshNode, userData } from '../engine/scene';
import { GeoBucket } from './GeoBucket';
import type { Team } from '../types';

const alongZ = (a: number, b: number, length: number, sides = 12) =>
  cylinder(a, b, length, sides).rotateX(Math.PI / 2);

const missileGeoCache = new Map<Team, Geo>();
function getApacheMissileGeo(team: Team): Geo {
  let geo = missileGeoCache.get(team);
  if (!geo) {
    const markHex = team === 'blue' ? '#677f8e' : '#ad7457';
    geo = Geo.merge([
      alongZ(0.062, 0.062, 0.92).translate(0, 0, -0.57).setColor('#535744'),
      alongZ(0.006, 0.062, 0.22).translate(0, 0, -0.005).setColor('#242b27'),
      alongZ(0.064, 0.064, 0.034).translate(0, 0, -0.26).setColor(markHex),
      alongZ(0.043, 0.063, 0.08).translate(0, 0, -1.04).setColor('#505b60'),
      box(0.214, 0.017, 0.16).translate(0, 0, -0.93).setColor('#242b27'),
      box(0.214, 0.017, 0.16).rotateZ(Math.PI / 2).translate(0, 0, -0.93).setColor('#242b27'),
    ])!;
    markSharedMesh(geo.toMesh());
    missileGeoCache.set(team, geo);
  }
  return geo;
}

export function buildApacheRig(team: Team, airframe: Entity): InstantiatedTankRig {
  const root = group(`apache_${team}`), hullTiltGroup = group('hull_tilt_group', root);
  const visualRoot = group('apache_visual', hullTiltGroup);
  const model = airframe.clone();
  visualRoot.addChild(model);
  const rotor = findByName(model, 'Apache_MainRotor')!, tailRotor = findByName(model, 'Apache_TailRotor')!;
  const body = findByName(model, 'Apache_Airframe')!, canopy = findByName(model, 'Apache_Canopy')!;
  userData(rotor).noDamageBounds = userData(tailRotor).noDamageBounds = true;
  const hullMeshes = [body, canopy, rotor, tailRotor], rocketMeshes: Entity[] = [];
  const frame = standard({ color: '#242b27', roughness: 0.66, metalness: 0.34 });
  const steel = standard({ color: '#505b60', metalness: 0.62, roughness: 0.43 });
  const missileMat = standard({ vertexColors: true, roughness: 0.58, metalness: 0.34 });
  const missileGeo = getApacheMissileGeo(team);
  const rack = group('apache_launcher_racks', visualRoot);
  const rackBucket = new GeoBucket();
  const rail = roundedBox(0.34, 0.16, 1.13, 2, 0.042);
  for (const side of [-1, 1]) {
    for (let pylon = 0; pylon < 2; pylon++) {
      const x = side * (1.10 + pylon * 0.49), z = -0.28 - pylon * 0.11;
      rackBucket.put(frame, rail, x, 0.99, z);
      rackBucket.put(frame, rail, x, 0.90, z, 0, 0, 0, 0.57, 0.48, 0.88);
      for (let row = 0; row < 2; row++) for (const col of [-1, 1]) {
        const round = group('apache_loaded_missile', rack);
        round.setLocalPosition(x + col * 0.086, 0.83 - row * 0.154, z + 0.67);
        meshNode(missileGeo, missileMat, round, { castShadows: true, receiveShadows: true });
        rocketMeshes.push(round);
      }
    }
  }
  rackBucket.flush(rack);

  const turretPivot = group('apache_chin_turret', visualRoot), turretRestPos = new Vec3(0, 0.68, 2.04);
  turretPivot.setLocalPosition(turretRestPos);
  const turretBase = meshNode(cylinder(0.28, 0.21, 0.29, 16), frame, turretPivot, { castShadows: true, receiveShadows: true });
  turretBase.setLocalPosition(0, 0.12, 0);
  const gunPivot = group('apache_gun', turretPivot), gunRecoilGroup = group('apache_gun_recoil', gunPivot);
  const muzzleNode = group('muzzle_datum', gunPivot), coaxNode = group('coax_datum', gunRecoilGroup);
  muzzleNode.setLocalPosition(1.59, 0.15, -1.76);
  coaxNode.setLocalPosition(0, -0.17, 1.59);
  const housing = new GeoBucket();
  housing.put(frame, roundedBox(0.45, 0.37, 0.57, 2, 0.092), 0, -0.07, 0.08);
  housing.put(steel, alongZ(0.16, 0.17, 0.38, 14), 0, -0.17, 0.44);
  housing.flush(gunRecoilGroup);
  const gatling = group('apache_gatling_barrels', gunRecoilGroup);
  gatling.setLocalPosition(0, -0.17, 0.36);
  const gatBucket = new GeoBucket();
  const barrel = alongZ(0.026, 0.031, 1.15, 8);
  const brake = alongZ(0.036, 0.032, 0.08, 10);
  for (let i = 0; i < 6; i++) {
    const a = i * Math.PI / 3, x = Math.cos(a) * 0.113, y = Math.sin(a) * 0.113;
    gatBucket.put(steel, barrel, x, y, 0.58);
    gatBucket.put(frame, brake, x, y, 1.16);
  }
  const collar = alongZ(0.155, 0.155, 0.077, 16);
  gatBucket.put(frame, collar, 0, 0, 0.40);
  gatBucket.put(frame, collar, 0, 0, 0.95);
  gatBucket.flush(gatling);
  let mainAngle = 0, tailAngle = 0, gunAngle = 0;
  return {
    root, hullTiltGroup, visualRoot, turretPivot, turretRestPos, gunPivot, gunRecoilGroup, muzzleNode, coaxNode,
    rwsNode: null, wheels: [], steerNodes: [], rocketMeshes, hullMeshes,
    spinRotors(dt) {
      mainAngle += 28 * dt;
      tailAngle += 68 * dt;
      setLocalEulerRad(rotor, 0, mainAngle, 0);
      setLocalEulerRad(tailRotor, tailAngle, 0, 0);
    },
    spinGatling(dt) {
      gunAngle += 36 * dt;
      setLocalEulerRad(gatling, 0, 0, gunAngle);
    },
  };
}
