import type { Entity, StandardMaterial } from 'playcanvas';
import { addShaderHooks, standard, unlit } from '../engine/materials';
import type { StandardOptions } from '../engine/materials';
import type { InstantiatedTankRig } from '../AssetLoader';
import type { Team } from '../types';
import { box, cone, cylinder, Geo, roundedBox, sphere } from '../engine/geometry';
import { clamp, Vec3 } from '../engine/math';
import { group, meshNode, setVisible, userData } from '../engine/scene';
import { GeoBucket } from './GeoBucket';

function mat(
  color: string | number,
  roughness: number,
  metalness: number,
  extra: Partial<StandardOptions> = {}
): StandardMaterial {
  return standard({ color, roughness, metalness, envIntensity: 1.15, ...extra });
}

interface LoftOptions {
  capStart?: boolean;
  capEnd?: boolean;
  /** Ring vertex indices where smooth shading splits into a sharp stealth crease (0..N-1). */
  creases?: number[];
}

/**
 * Lofts a sequence of closed 3D cross-section rings into a valid Geo with smooth
 * area-weighted normals (split cleanly across optional stealth crease indices)
 * and verified outward CCW winding.
 */
function loftCrossSections(rings: Vec3[][], opts: LoftOptions = {}): Geo {
  const numRings = rings.length;
  if (numRings < 2) return new Geo();
  const n = rings[0].length;
  if (n < 3) return new Geo();

  const centroids: Vec3[] = rings.map((ring) => {
    const c = new Vec3();
    for (const p of ring) c.add(p);
    return c.mulScalar(1 / ring.length);
  });

  // Determine whether (a, c, b) winding faces outward relative to ring centroids
  let windingScore = 0;
  const e1 = new Vec3();
  const e2 = new Vec3();
  const fn = new Vec3();
  const mid = new Vec3();
  const rel = new Vec3();
  for (let i = 0; i < numRings - 1; i++) {
    const r0 = rings[i];
    const r1 = rings[i + 1];
    mid.add2(centroids[i], centroids[i + 1]).mulScalar(0.5);
    for (let j = 0; j < n; j++) {
      const jn = (j + 1) % n;
      const a = r0[j];
      const b = r1[j];
      const c = r0[jn];
      const d = r1[jn];
      e1.sub2(c, a);
      e2.sub2(b, a);
      fn.cross(e1, e2);
      rel.set(
        (a.x + b.x + c.x + d.x) * 0.25 - mid.x,
        (a.y + b.y + c.y + d.y) * 0.25 - mid.y,
        (a.z + b.z + c.z + d.z) * 0.25 - mid.z
      );
      windingScore += fn.dot(rel);
    }
  }
  const flip = windingScore < 0;

  // Build smooth arc segments between crease indices
  const rawCreases = (opts.creases ?? [])
    .map((idx) => ((idx % n) + n) % n)
    .filter((v, idx, arr) => arr.indexOf(v) === idx)
    .sort((a, b) => a - b);

  const arcs: number[][] = [];
  if (rawCreases.length === 0) {
    // Single seamless closed loop
    const loop: number[] = [];
    for (let j = 0; j < n; j++) loop.push(j);
    arcs.push(loop);
  } else {
    for (let k = 0; k < rawCreases.length; k++) {
      const start = rawCreases[k];
      const end = rawCreases[(k + 1) % rawCreases.length];
      const arc: number[] = [start];
      let cur = start;
      while (cur !== end) {
        cur = (cur + 1) % n;
        arc.push(cur);
      }
      arcs.push(arc);
    }
  }

  const g = new Geo();
  const isClosedSingle = rawCreases.length === 0;

  // Precompute longitudinal V parameter (0..1)
  const vCoords: number[] = [0];
  let totalLen = 0;
  for (let i = 1; i < numRings; i++) {
    totalLen += centroids[i].distance(centroids[i - 1]);
    vCoords.push(totalLen);
  }
  const invLen = totalLen > 1e-6 ? 1 / totalLen : 1;
  for (let i = 0; i < numRings; i++) vCoords[i] *= invLen;

  for (const arc of arcs) {
    const m = arc.length;
    const base = g.vertexCount;
    for (let i = 0; i < numRings; i++) {
      const ring = rings[i];
      const v = vCoords[i];
      for (let k = 0; k < m; k++) {
        const p = ring[arc[k]];
        g.positions.push(p.x, p.y, p.z);
        g.normals.push(0, 0, 0);
        g.uvs.push(k / Math.max(1, isClosedSingle ? m : m - 1), v);
      }
    }
    const segCount = isClosedSingle ? m : m - 1;
    for (let i = 0; i < numRings - 1; i++) {
      for (let k = 0; k < segCount; k++) {
        const kn = (k + 1) % m;
        const a = base + i * m + k;
        const b = base + (i + 1) * m + k;
        const c = base + i * m + kn;
        const d = base + (i + 1) * m + kn;
        if (!flip) {
          g.indices.push(a, c, b, b, c, d);
        } else {
          g.indices.push(a, b, c, b, d, c);
        }
      }
    }
  }

  const addCap = (ringIdx: number, isEnd: boolean) => {
    const ring = rings[ringIdx];
    const center = centroids[ringIdx];
    const neighbor = centroids[isEnd ? ringIdx - 1 : ringIdx + 1];
    const outward = new Vec3().sub2(center, neighbor);
    if (outward.lengthSq() < 1e-10) outward.set(0, 0, isEnd ? 1 : -1);
    else outward.normalize();

    // Verify cap winding against outward axis
    let capScore = 0;
    for (let j = 0; j < n; j++) {
      const p0 = ring[j];
      const p1 = ring[(j + 1) % n];
      e1.sub2(p0, center);
      e2.sub2(p1, center);
      fn.cross(e1, e2);
      capScore += fn.dot(outward);
    }
    const reverseCap = capScore < 0;

    const cIdx = g.vertexCount;
    g.positions.push(center.x, center.y, center.z);
    g.normals.push(outward.x, outward.y, outward.z);
    g.uvs.push(0.5, 0.5);
    for (let j = 0; j < n; j++) {
      const p = ring[j];
      const a = (j / n) * Math.PI * 2;
      g.positions.push(p.x, p.y, p.z);
      g.normals.push(outward.x, outward.y, outward.z);
      g.uvs.push(0.5 + 0.5 * Math.cos(a), 0.5 + 0.5 * Math.sin(a));
    }
    for (let j = 0; j < n; j++) {
      const v0 = cIdx + 1 + j;
      const v1 = cIdx + 1 + ((j + 1) % n);
      if (!reverseCap) g.indices.push(cIdx, v0, v1);
      else g.indices.push(cIdx, v1, v0);
    }
  };

  if (opts.capStart) addCap(0, false);
  if (opts.capEnd) addCap(numRings - 1, true);

  return g.computeNormals();
}

function mirrorRingsX(rings: Vec3[][]): Vec3[][] {
  return rings.map((ring) => ring.map((p) => new Vec3(-p.x, p.y, p.z)));
}

/** Symmetric supersonic NACA-style airfoil cross-section ring (20 verts; 0 = TE, 10 = LE). */
function airfoilSection(
  zLE: number,
  zTE: number,
  thickness: number,
  camber = 0.0
): { z: number; h: number }[] {
  const chord = Math.max(0.05, zLE - zTE);
  const halfSteps = 10;
  const pts: { z: number; h: number }[] = [];
  const halfThick = (u: number) => {
    const t = Math.max(0.004, thickness);
    const yt =
      5 *
      t *
      (0.2969 * Math.sqrt(Math.max(0, u)) -
        0.126 * u -
        0.3516 * u * u +
        0.2843 * u * u * u -
        0.1015 * u * u * u * u);
    return Math.max(0.0035, yt);
  };
  const camberY = (u: number) => camber * chord * 4 * u * (1 - u);

  // Upper surface: TE (u=1) -> LE (u=0)
  for (let i = 0; i <= halfSteps; i++) {
    const t = i / halfSteps;
    const u = 0.5 * (1 + Math.cos(t * Math.PI)); // cosine clustering near LE & TE
    const z = zLE - u * chord;
    const h = i === halfSteps ? 0 : camberY(u) + halfThick(u);
    pts.push({ z, h });
  }
  // Lower surface: LE -> TE (excluding duplicate LE and TE)
  for (let i = halfSteps - 1; i >= 1; i--) {
    const t = i / halfSteps;
    const u = 0.5 * (1 + Math.cos(t * Math.PI));
    const z = zLE - u * chord;
    const h = camberY(u) - halfThick(u);
    pts.push({ z, h });
  }
  return pts;
}

/** Builds a lofted horizontal aerodynamic surface (wing or stabilator) on the +X (port) side. */
function buildWingRings(
  stations: { x: number; y: number; zLE: number; zTE: number; t: number; camber?: number }[]
): Vec3[][] {
  return stations.map((s) =>
    airfoilSection(s.zLE, s.zTE, s.t, s.camber ?? 0).map((p) => new Vec3(s.x, s.y + p.h, p.z))
  );
}

/** Builds a lofted canted vertical tail fin on the +X (port) side, canted outward by `cantRad`. */
function buildCantedFinRings(
  baseX: number,
  baseY: number,
  cantRad: number,
  stations: { span: number; zLE: number; zTE: number; t: number }[]
): Vec3[][] {
  const sinC = Math.sin(cantRad);
  const cosC = Math.cos(cantRad);
  // Span axis u = (sinC, cosC, 0); thickness normal n = (cosC, -sinC, 0)
  return stations.map((s) => {
    const cx = baseX + s.span * sinC;
    const cy = baseY + s.span * cosC;
    return airfoilSection(s.zLE, s.zTE, s.t, 0).map(
      (p) => new Vec3(cx + p.h * cosC, cy - p.h * sinC, p.z)
    );
  });
}

/**
 * Procedural PBR Stealth RAM Metallic Sheen shader hook for the F-22 airframe.
 * Features fwidth-antialiased geometric sawtooth panel seams, bevel edge highlights,
 * Have Glass V grazing metallic iridescence, micro-roughness variation, and rear exhaust soot.
 */
function applyStealthRamShader(
  material: StandardMaterial,
  isBlue: boolean,
  variant: 'body' | 'dark' | 'trim'
): void {
  const sheenColor = isBlue ? 'vec3(0.76, 0.85, 0.96)' : 'vec3(0.72, 0.64, 0.56)';
  const sheenStr = variant === 'trim' ? 0.16 : variant === 'dark' ? 0.24 : 0.28;
  const seamStrength = variant === 'trim' ? 0.18 : 0.34;
  const microGrain = variant === 'trim' ? 0.025 : 0.04;

  addShaderHooks(material, {
    vsDecl: 'varying vec3 vRamPos;',
    vsMainEnd: 'vRamPos = vertex_position.xyz;',
    psDecl: `
      varying vec3 vRamPos;
      uniform vec3 view_position;

      float ramHash2(vec2 p) {
        p = fract(p * vec2(123.34, 456.21));
        p += dot(p, p + 45.32);
        return fract(p.x * p.y);
      }

      float ramNoise2(vec2 p) {
        vec2 i = floor(p);
        vec2 f = fract(p);
        vec2 u = f * f * (3.0 - 2.0 * f);
        return mix(
          mix(ramHash2(i), ramHash2(i + vec2(1.0, 0.0)), u.x),
          mix(ramHash2(i + vec2(0.0, 1.0)), ramHash2(i + vec2(1.0, 1.0)), u.x),
          u.y
        );
      }

      // Antialiased sawtooth seam helper: returns vec2(darkGroove, brightBevel)
      vec2 ramLineAA(float coord, float halfWidth) {
        float d = abs(coord);
        float fw = max(fwidth(coord), 0.0005);
        float fade = 1.0 - smoothstep(0.18, 0.45, fw);
        float groove = (1.0 - smoothstep(halfWidth, halfWidth + fw * 1.4, d)) * fade;
        float bevel = (1.0 - smoothstep(halfWidth * 1.5, halfWidth * 3.0 + fw * 1.6, abs(coord - halfWidth * 2.1))) * fade;
        return vec2(groove, bevel);
      }

      // Returns vec3(seamGroove, bevelHighlight, panelToneShift)
      vec3 evalStealthPanels(vec3 p) {
        vec2 sym = vec2(abs(p.x), p.z);

        // 1. Sawtooth radome collar around z = 5.05
        float radSaw = abs(fract((sym.x + abs(p.y - 1.18)) * 3.2) - 0.5) * 0.24;
        vec2 sRad = ramLineAA((sym.y - (5.05 + radSaw)) * 1.2, 0.014);

        // 2. Main longitudinal sawtooth fuselage & engine bay seams
        float sawZ = abs(fract(sym.y * 1.05) - 0.5) * 0.16;
        vec2 sLong1 = ramLineAA((sym.x - (0.52 + sawZ * 0.65)) * 1.0, 0.011);
        vec2 sLong2 = ramLineAA((sym.x - (0.98 - sawZ * 0.55)) * 1.0, 0.011);

        // 3. Transverse stealth sawtooth panel grid (fwidth-safe repeating)
        float sawX = abs(fract(sym.x * 1.45) - 0.5) * 0.22;
        float gridZ = fract((sym.y + sawX) * 0.62) - 0.5;
        vec2 sTrans = ramLineAA(gridZ, 0.011);

        // 4. Swept wing slat & flaperon seams parallel to 42 deg LE and -14 deg TE
        float onWing = smoothstep(0.95, 1.20, sym.x);
        float leCoord = sym.y + sym.x * 1.06;
        vec2 sSlat = ramLineAA(leCoord - 2.92, 0.016) * onWing;
        float teCoord = sym.y - sym.x * 0.22;
        vec2 sFlap = ramLineAA(teCoord + 2.28, 0.016) * onWing;
        vec2 sRib = ramLineAA(fract(sym.x * 0.95) - 0.5, 0.011) * onWing;

        // 5. Ventral weapons bay seam lines
        float onBelly = 1.0 - smoothstep(0.88, 1.02, p.y);
        float bayMask = smoothstep(-1.85, -1.65, sym.y) * (1.0 - smoothstep(1.45, 1.65, sym.y));
        vec2 sBay = (ramLineAA(sym.x, 0.012) + ramLineAA(sym.x - 0.56, 0.012)) * onBelly * bayMask;

        float groove = clamp(max(max(sRad.x, max(sLong1.x, sLong2.x)), max(sTrans.x, max(max(sSlat.x, sFlap.x), max(sRib.x, sBay.x)))), 0.0, 1.0);
        float bevel = clamp(max(max(sRad.y, max(sLong1.y, sLong2.y)), max(sTrans.y, max(sSlat.y, sFlap.y))), 0.0, 1.0);

        // Per-panel subtle RAM tone shift
        vec2 pid = floor(vec2(sym.x * 1.35, (sym.y + sawX) * 0.62));
        float panelTone = (ramHash2(pid) - 0.5) * 0.085;
        return vec3(groove, bevel, panelTone);
      }
    `,
    albedo: `
      vec3 ramN = normalize(vNormalW);
      vec3 ramV = normalize(view_position - vPositionW);
      float ramNdotV = clamp(dot(ramN, ramV), 0.0, 1.0);
      float ramFresnel = pow(1.0 - ramNdotV, 3.0);

      vec3 ramP = evalStealthPanels(vRamPos);
      float ramFine = (ramNoise2(vRamPos.xz * 26.0 + vRamPos.y * 13.0) - 0.5) * ${microGrain.toFixed(4)};

      // Subtle RAM panel variation + micro-grain
      dAlbedo *= (1.0 + ramP.z + ramFine);

      // Crisp recessed stealth sawtooth panel seams & metallic bevel edge highlight
      dAlbedo *= (1.0 - ramP.x * ${seamStrength.toFixed(3)});
      dAlbedo += vec3(0.055, 0.062, 0.072) * ramP.y * (1.0 - ramP.x);

      // Have Glass V iridescent metallic Raptor sheen at grazing view angles
      vec3 raptorSheen = ${sheenColor};
      dAlbedo = mix(dAlbedo, dAlbedo * 0.55 + raptorSheen * 0.45, ramFresnel * ${sheenStr.toFixed(3)});

      // Subtle rear exhaust heat-bluing & carbon soot darkening toward twin 2D nozzles (z < -3.4)
      float aftFactor = smoothstep(-3.40, -4.95, vRamPos.z);
      float nozzleProx = (1.0 - smoothstep(0.65, 1.15, abs(vRamPos.x))) * smoothstep(0.88, 1.48, vRamPos.y);
      float soot = aftFactor * nozzleProx;
      vec3 heatTint = mix(vec3(0.32, 0.27, 0.24), vec3(0.16, 0.17, 0.21), smoothstep(-3.8, -4.6, vRamPos.z));
      dAlbedo = mix(dAlbedo, dAlbedo * 0.42 + heatTint * 0.18, soot * 0.68);

      // Clean aerospace ventral shading (gentle ambient shadow on lower fuselage)
      float ventralShade = mix(0.84, 1.0, smoothstep(0.82, 1.24, vRamPos.y));
      dAlbedo *= ventralShade;
    `,
    gloss: `
      vec3 ramNg = normalize(vNormalW);
      vec3 ramVg = normalize(view_position - vPositionW);
      float ramFg = pow(1.0 - clamp(dot(ramNg, ramVg), 0.0, 1.0), 3.0);
      vec3 ramPg = evalStealthPanels(vRamPos);
      float ramMicroG = (ramNoise2(vRamPos.xz * 34.0 + vRamPos.y * 17.0) - 0.5) * 0.08;
      float sootG = smoothstep(-3.40, -4.95, vRamPos.z) * (1.0 - smoothstep(0.65, 1.15, abs(vRamPos.x)));
      dGlossiness = clamp(dGlossiness + ramPg.z * 0.45 + ramMicroG + ramFg * 0.14 - ramPg.x * 0.28 - sootG * 0.22, 0.10, 0.88);
    `,
    metalness: `
      vec3 ramNm = normalize(vNormalW);
      vec3 ramVm = normalize(view_position - vPositionW);
      float ramFm = pow(1.0 - clamp(dot(ramNm, ramVm), 0.0, 1.0), 2.6);
      vec3 ramPm = evalStealthPanels(vRamPos);
      float sootM = smoothstep(-3.40, -4.95, vRamPos.z) * (1.0 - smoothstep(0.65, 1.15, abs(vRamPos.x)));
      dMetalness = clamp(dMetalness + ramFm * 0.20 + ramPm.z * 0.35 - ramPm.x * 0.24 - sootM * 0.14, 0.08, 0.92);
    `,
  });
}

/**
 * Physical Gold-Iridium F-22 Stealth Canopy glass shader.
 * Uses Schlick Fresnel (F0) to shift from translucent gold-amber cockpit view at normal
 * incidence to a mirror-bright metallic gold-sky reflection at grazing angles (roughness ~0.04).
 */
function applyGoldIridiumCanopyShader(material: StandardMaterial): void {
  addShaderHooks(material, {
    vsDecl: 'varying vec3 vCanopyPos;',
    vsMainEnd: 'vCanopyPos = vertex_position.xyz;',
    psDecl: `
      varying vec3 vCanopyPos;
      uniform vec3 view_position;
    `,
    albedo: `
      vec3 cN = normalize(vNormalW);
      vec3 cV = normalize(view_position - vPositionW);
      float cNdotV = clamp(dot(cN, cV), 0.0, 1.0);
      float cF0 = 0.08;
      float cFresnel = cF0 + (1.0 - cF0) * pow(1.0 - cNdotV, 4.0);
      vec3 cCoreAmber = vec3(0.42, 0.29, 0.09);
      vec3 cGoldMirror = vec3(0.96, 0.75, 0.26);
      vec3 cSkyGold = vec3(1.00, 0.88, 0.56);
      float cUp = smoothstep(-0.1, 0.85, cN.y);
      dAlbedo = mix(cCoreAmber, mix(cGoldMirror, cSkyGold, cUp * 0.45), cFresnel);
    `,
    gloss: `
      dGlossiness = 0.96;
    `,
    metalness: `
      vec3 cNm = normalize(vNormalW);
      vec3 cVm = normalize(view_position - vPositionW);
      float cFm = 0.08 + 0.92 * pow(1.0 - clamp(dot(cNm, cVm), 0.0, 1.0), 3.6);
      dMetalness = mix(0.24, 0.95, cFm);
    `,
    emission: `
      vec3 cNe = normalize(vNormalW);
      vec3 cVe = normalize(view_position - vPositionW);
      float cFe = pow(1.0 - clamp(dot(cNe, cVe), 0.0, 1.0), 3.2);
      float cSkyRim = smoothstep(0.05, 0.9, cNe.y);
      dEmission *= (0.30 + 2.10 * cFe * (0.65 + 0.55 * cSkyRim));
    `,
    opacity: `
      #ifdef FORWARD_PASS
        vec3 cNo = normalize(vNormalW);
        vec3 cVo = normalize(view_position - vPositionW);
        float cFo = 0.08 + 0.92 * pow(1.0 - clamp(dot(cNo, cVo), 0.0, 1.0), 3.8);
        dAlpha = clamp(mix(0.32, 0.92, cFo), 0.28, 0.94);
      #else
        dAlpha = clamp(dAlpha, 0.28, 0.94);
      #endif
    `,
  });
}

/**
 * Generates a 24-vertex symmetric F-22 stealth fuselage cross-section at station z.
 * Vertex 0 is +X (port) razor chine; vertex 12 is -X (starboard) razor chine.
 */
interface FuselageStation {
  z: number;
  halfW: number;
  yChine: number;
  yTop: number;
  yBot: number;
  /** Twin Pratt & Whitney F119 dorsal engine hump amplitude. */
  hump: number;
  /** Cockpit bay center recess depth along centerline. */
  cockpitDip: number;
  /** Bottom flat weapons-bay half-width fraction (0..0.85). */
  bellyFlat: number;
}

function makeFuselageRing(s: FuselageStation): Vec3[] {
  const ring: Vec3[] = [];
  // Upper arch: 13 points from +halfW (i=0) across top (i=6) to -halfW (i=12)
  for (let i = 0; i <= 12; i++) {
    const t = i / 12; // 0..1
    const u = Math.cos(t * Math.PI); // +1 -> -1
    const ax = Math.abs(u);
    const x = u * s.halfW;

    // Smooth stealth chine flare blending into muscular upper fuselage deck
    const arch = Math.pow(Math.max(0, 1 - ax * ax), 0.68);
    // Twin dorsal engine spine humps peaking around |u| = 0.44
    const humpEnv = Math.exp(-Math.pow((ax - 0.44) / 0.24, 2));
    // Central cockpit tub recess near centerline (|u| < 0.42)
    const dipEnv = s.cockpitDip > 0 ? Math.exp(-Math.pow(ax / 0.28, 2.4)) : 0;

    let y = s.yChine + (s.yTop - s.yChine) * arch + s.hump * humpEnv - s.cockpitDip * dipEnv;
    // Keep cockpit sill shoulders crisp and raised around |u| ~ 0.42
    if (s.cockpitDip > 0) {
      const sillShoulder = Math.exp(-Math.pow((ax - 0.45) / 0.16, 2)) * s.cockpitDip * 0.28;
      y += sillShoulder;
    }
    ring.push(new Vec3(x, y, s.z));
  }

  // Lower hull: 11 interior points from -halfW back to +halfW (i=1..11)
  // Faceted stealth canted lower sides meeting flat ventral weapons bay
  for (let i = 1; i <= 11; i++) {
    const t = i / 12; // 1/12 .. 11/12
    const u = -Math.cos(t * Math.PI); // -1 -> +1
    const ax = Math.abs(u);
    const x = u * s.halfW;

    let bellyT: number;
    if (ax <= s.bellyFlat) {
      // Gentle sculpted flatness across ventral weapons bay
      const f = s.bellyFlat > 1e-4 ? ax / s.bellyFlat : 0;
      bellyT = 1.0 - 0.04 * f * f;
    } else {
      // Crisp radar-deflecting canted lower fuselage facet up to chine
      const side = (ax - s.bellyFlat) / Math.max(1e-4, 1 - s.bellyFlat);
      bellyT = 0.96 * (1 - Math.pow(side, 1.18));
    }
    const y = s.yChine - (s.yChine - s.yBot) * bellyT;
    ring.push(new Vec3(x, y, s.z));
  }

  return ring;
}

/**
 * Generates a lofted 3D Caret DSI Air Intake cowl on the +X (port) side.
 * Sharp forward-swept rhomboid caret mouth blending back into the fuselage side.
 */
function buildCaretIntakeRings(): { cowl: Vec3[][]; lipTrim: Vec3[][]; throat: Vec3[][]; bump: Vec3[][] } {
  // Each ring is an 8-point rounded parallelogram/caret duct cross-section around the intake tube
  const makeDuctRing = (
    zTopOut: number,
    zTopIn: number,
    zBotOut: number,
    zBotIn: number,
    xIn: number,
    xOutTop: number,
    xOutBot: number,
    yTop: number,
    yBot: number
  ): Vec3[] => {
    const yMid = (yTop + yBot) * 0.5;
    const xMidOut = (xOutTop + xOutBot) * 0.5;
    const zMidOut = (zTopOut + zBotOut) * 0.5;
    const zMidIn = (zTopIn + zBotIn) * 0.5;
    return [
      new Vec3(xIn, yTop, zTopIn),
      new Vec3((xIn + xOutTop) * 0.5, yTop + 0.015, (zTopIn + zTopOut) * 0.5),
      new Vec3(xOutTop, yTop - 0.01, zTopOut),
      new Vec3(xMidOut + 0.02, yMid, zMidOut),
      new Vec3(xOutBot, yBot + 0.01, zBotOut),
      new Vec3((xIn + xOutBot) * 0.5, yBot - 0.01, (zBotIn + zBotOut) * 0.5),
      new Vec3(xIn, yBot, zBotIn),
      new Vec3(xIn, yMid, zMidIn),
    ];
  };

  // Forward-swept caret intake cowl: upper lip overhangs at z = 2.68, lower lip at z = 2.28
  const cowl: Vec3[][] = [
    makeDuctRing(2.68, 2.74, 2.28, 2.40, 0.72, 1.24, 1.12, 1.38, 0.94),
    makeDuctRing(2.44, 2.50, 2.12, 2.22, 0.72, 1.32, 1.18, 1.40, 0.91),
    makeDuctRing(1.65, 1.68, 1.55, 1.60, 0.74, 1.34, 1.20, 1.40, 0.89),
    makeDuctRing(0.50, 0.50, 0.50, 0.50, 0.76, 1.30, 1.16, 1.38, 0.88),
    makeDuctRing(-0.75, -0.75, -0.75, -0.75, 0.76, 1.22, 1.08, 1.35, 0.89),
    makeDuctRing(-1.68, -1.68, -1.68, -1.68, 0.72, 1.04, 0.96, 1.31, 0.92),
  ];

  // Crisp beveled caret leading-edge RAM lip collar right around the intake mouth
  const lipTrim: Vec3[][] = [
    makeDuctRing(2.71, 2.77, 2.31, 2.43, 0.73, 1.245, 1.125, 1.386, 0.934),
    makeDuctRing(2.58, 2.64, 2.20, 2.32, 0.73, 1.29, 1.16, 1.396, 0.922),
  ];

  // Deep dark recessed intake throat cavity tucked just inside the caret mouth
  const throat: Vec3[][] = [
    makeDuctRing(2.64, 2.69, 2.27, 2.38, 0.77, 1.20, 1.09, 1.33, 0.97),
    makeDuctRing(2.05, 2.08, 1.98, 2.02, 0.80, 1.14, 1.04, 1.29, 0.98),
  ];

  // Sculpted inboard diverterless supersonic compression bump / boundary splitter
  const bump: Vec3[][] = [
    [
      new Vec3(0.72, 1.33, 2.66),
      new Vec3(0.84, 1.26, 2.62),
      new Vec3(0.88, 1.15, 2.55),
      new Vec3(0.82, 1.02, 2.45),
      new Vec3(0.72, 0.96, 2.40),
    ],
    [
      new Vec3(0.72, 1.35, 2.46),
      new Vec3(0.92, 1.27, 2.44),
      new Vec3(0.97, 1.15, 2.38),
      new Vec3(0.90, 1.01, 2.30),
      new Vec3(0.72, 0.95, 2.26),
    ],
    [
      new Vec3(0.72, 1.33, 2.10),
      new Vec3(0.86, 1.25, 2.10),
      new Vec3(0.89, 1.15, 2.08),
      new Vec3(0.84, 1.03, 2.04),
      new Vec3(0.72, 0.97, 2.02),
    ],
  ];

  return { cowl, lipTrim, throat, bump };
}

/** Builds a sculpted 2D rectangular/trapezoidal thrust-vectoring nozzle shroud at +X. */
function buildNozzleShroudRings(nx: number): Vec3[][] {
  const makeRing = (z: number, hwTop: number, hwBot: number, hh: number, round: number): Vec3[] => {
    const yc = 1.21;
    const pts: [number, number][] = [
      [hwTop, hh - round],
      [hwTop - round, hh],
      [0, hh + round * 0.25],
      [-hwTop + round, hh],
      [-hwTop, hh - round],
      [-hwBot, -hh + round],
      [-hwBot + round, -hh],
      [0, -hh - round * 0.2],
      [hwBot - round, -hh],
      [hwBot, -hh + round],
    ];
    return pts.map(([lx, ly]) => new Vec3(nx + lx, yc + ly, z));
  };

  return [
    makeRing(-4.18, 0.36, 0.34, 0.24, 0.085),
    makeRing(-4.52, 0.35, 0.32, 0.21, 0.055),
    makeRing(-4.84, 0.33, 0.30, 0.175, 0.032),
    makeRing(-4.98, 0.31, 0.29, 0.155, 0.022),
  ];
}

/** Builds the frameless double-curved F-22 teardrop bubble canopy loft rings. */
function buildCanopyRings(): Vec3[][] {
  // 14 longitudinal stations from rear dorsal fairing (z = 1.42) to windscreen apex (z = 4.10)
  const stations: { z: number; hw: number; yBase: number; yPeak: number }[] = [
    { z: 1.42, hw: 0.05, yBase: 1.66, yPeak: 1.69 },
    { z: 1.62, hw: 0.21, yBase: 1.62, yPeak: 1.81 },
    { z: 1.88, hw: 0.32, yBase: 1.56, yPeak: 1.93 },
    { z: 2.18, hw: 0.39, yBase: 1.53, yPeak: 2.02 },
    { z: 2.48, hw: 0.42, yBase: 1.51, yPeak: 2.08 },
    { z: 2.78, hw: 0.43, yBase: 1.50, yPeak: 2.12 },
    { z: 3.06, hw: 0.42, yBase: 1.50, yPeak: 2.11 },
    { z: 3.32, hw: 0.38, yBase: 1.50, yPeak: 2.05 },
    { z: 3.56, hw: 0.32, yBase: 1.50, yPeak: 1.94 },
    { z: 3.76, hw: 0.25, yBase: 1.50, yPeak: 1.80 },
    { z: 3.92, hw: 0.17, yBase: 1.50, yPeak: 1.66 },
    { z: 4.04, hw: 0.09, yBase: 1.50, yPeak: 1.56 },
    { z: 4.11, hw: 0.025, yBase: 1.50, yPeak: 1.52 },
  ];

  // Closed oval/teardrop cross-section with tucked lower sill edge seated inside cockpit coaming
  return stations.map((s) => {
    const ring: Vec3[] = [];
    const domeH = Math.max(0.015, s.yPeak - s.yBase);
    // 14 upper dome points from +hw over apex to -hw
    for (let i = 0; i <= 14; i++) {
      const a = (i / 14) * Math.PI; // 0 .. pi
      const x = Math.cos(a) * s.hw;
      const sinA = Math.sin(a);
      // Blown bubble teardrop fullness (slightly wider high shoulder)
      const y = s.yBase + domeH * Math.pow(sinA, 0.84);
      ring.push(new Vec3(x, y, s.z));
    }
    // Lower closing sill tucked slightly inside fuselage coaming (yBase - 0.03)
    ring.push(new Vec3(-s.hw * 0.72, s.yBase - 0.03, s.z));
    ring.push(new Vec3(0, s.yBase - 0.04, s.z));
    ring.push(new Vec3(s.hw * 0.72, s.yBase - 0.03, s.z));
    return ring;
  });
}

/** Builds a detailed AIM-120 AMRAAM missile mesh (single merged Geo for low draw calls). */
function buildAim120Geo(): Geo {
  const parts: Geo[] = [
    // Main cylindrical airframe
    cylinder(0.052, 0.052, 1.38, 12).rotateX(Math.PI / 2),
    // Pointed tangent-ogive radome nose
    cone(0.052, 0.30, 12).rotateX(Math.PI / 2).translate(0, 0, 0.84),
    // Rear boat-tail exhaust nozzle
    cylinder(0.052, 0.038, 0.09, 10).rotateX(Math.PI / 2).translate(0, 0, -0.735),
  ];
  // 4 cruciform mid-body clipped delta wings + 4 tail control fins
  for (let k = 0; k < 4; k++) {
    const a = k * (Math.PI / 2) + Math.PI / 4;
    const midFin = box(0.012, 0.14, 0.24).translate(0, 0.095, 0.08).rotateZ(a);
    const tailFin = box(0.011, 0.13, 0.16).translate(0, 0.09, -0.60).rotateZ(a);
    parts.push(midFin, tailFin);
  }
  return Geo.merge(parts)!;
}

/** Builds a sculpted multi-piece grooved aircraft tyre centered at (0,0,0), axis along X. */
function buildAircraftTyreGeo(radius: number, width: number): Geo {
  // Radial segment count 24 (divisible by 4!) ensures exact bottom vertex at y = -radius!
  const seg = 24;
  const sideW = width * 0.18;
  const treadW = width - sideW * 2;
  const shoulderR = radius * 0.94;
  const grooveR = radius * 0.985;
  return Geo.merge([
    // Central main tread crown (touches y = -radius strictly!)
    cylinder(radius, radius, treadW * 0.44, seg).rotateZ(Math.PI / 2),
    // Left & right tread shoulders flanking central circumferential rain grooves
    cylinder(radius, radius, treadW * 0.24, seg).rotateZ(Math.PI / 2).translate(treadW * 0.38, 0, 0),
    cylinder(radius, radius, treadW * 0.24, seg).rotateZ(Math.PI / 2).translate(-treadW * 0.38, 0, 0),
    // Circumferential groove beds
    cylinder(grooveR, grooveR, treadW * 0.92, seg).rotateZ(Math.PI / 2),
    // Tapered rubber sidewalls
    cylinder(radius, shoulderR, sideW, seg).rotateZ(Math.PI / 2).translate(-(treadW * 0.5 + sideW * 0.5), 0, 0),
    cylinder(shoulderR, radius, sideW, seg).rotateZ(Math.PI / 2).translate(treadW * 0.5 + sideW * 0.5, 0, 0),
  ])!;
}

/**
 * 5th-generation F-22 Raptor stealth air-superiority fighter.
 * Oriented along +Z (nose forward), +Y up, grounded cleanly at y = 0.000 on tricycle landing gear.
 */
export function buildF22RaptorRig(team: Team): InstantiatedTankRig {
  const isBlue = team === 'blue';
  const root = group(`f22_${team}`);
  const hullTiltGroup = group('hull_tilt_group', root);
  const visualRoot = group('f22_visual', hullTiltGroup);
  const hullMeshes: Entity[] = [];

  // ---------------- Bespoke Stealth RAM & Physical Materials ----------------
  // Blue: USAF two-tone Have Glass metallic air-superiority grey
  // Red: Menacing Aggressor dark splinter slate-charcoal with crimson-amber markings
  const bodyMat = mat(isBlue ? '#6f7b85' : '#4c4641', 0.42, 0.46, { envIntensity: 1.32 });
  applyStealthRamShader(bodyMat, isBlue, 'body');

  const darkMat = mat(isBlue ? '#49545e' : '#322e2b', 0.46, 0.48, { envIntensity: 1.25 });
  applyStealthRamShader(darkMat, isBlue, 'dark');

  const trimMat = mat(isBlue ? '#8f9ba4' : '#706256', 0.44, 0.38, { envIntensity: 1.2 });
  applyStealthRamShader(trimMat, isBlue, 'trim');

  const nozzleMat = mat('#23272c', 0.32, 0.84, { envIntensity: 1.35 });
  const intakeDark = mat('#101317', 0.88, 0.14, { envIntensity: 0.45 });
  const accentMat = mat(isBlue ? '#486e8a' : '#b24430', 0.48, 0.32, { envIntensity: 1.15 });
  const strutMat = mat('#c8ced2', 0.36, 0.62, { envIntensity: 1.15 });
  const chromeMat = mat('#e4eaee', 0.14, 0.94, { envIntensity: 1.45 });
  const tireMat = mat('#17191c', 0.92, 0.04, { envIntensity: 0.4 });

  const turbineGlowMat = unlit({ color: '#ff781c' });
  const hudGlassMat = mat('#1ef29e', 0.08, 0.15, {
    emissive: '#10d882',
    emissiveIntensity: 0.95,
    opacity: 0.46,
    transparent: true,
    doubleSided: true,
    depthWrite: false,
  });
  const navLightMat = unlit({ color: '#ffffff', vertexColors: true });

  const canopyMat = mat('#8a6824', 0.04, 0.68, {
    emissive: '#4d350c',
    emissiveIntensity: 0.28,
    opacity: 0.52,
    transparent: true,
    clearcoat: 1.0,
    clearcoatRoughness: 0.04,
    envIntensity: 1.65,
  });
  applyGoldIridiumCanopyShader(canopyMat);

  const b = new GeoBucket();

  // ---------------- 1. Lofted Chined Stealth Fuselage (z = -5.05 to +6.35) ----------------
  const fuselageStations: FuselageStation[] = [
    { z: -5.05, halfW: 0.16, yChine: 1.21, yTop: 1.245, yBot: 1.175, hump: 0.0, cockpitDip: 0.0, bellyFlat: 0.35 },
    { z: -4.82, halfW: 0.46, yChine: 1.21, yTop: 1.35, yBot: 1.07, hump: 0.02, cockpitDip: 0.0, bellyFlat: 0.45 },
    { z: -4.38, halfW: 0.84, yChine: 1.20, yTop: 1.44, yBot: 1.00, hump: 0.06, cockpitDip: 0.0, bellyFlat: 0.56 },
    { z: -3.75, halfW: 0.97, yChine: 1.20, yTop: 1.50, yBot: 0.95, hump: 0.085, cockpitDip: 0.0, bellyFlat: 0.62 },
    { z: -2.95, halfW: 1.08, yChine: 1.20, yTop: 1.57, yBot: 0.91, hump: 0.105, cockpitDip: 0.0, bellyFlat: 0.66 },
    { z: -2.05, halfW: 1.15, yChine: 1.21, yTop: 1.62, yBot: 0.87, hump: 0.125, cockpitDip: 0.0, bellyFlat: 0.70 },
    { z: -1.10, halfW: 1.19, yChine: 1.22, yTop: 1.66, yBot: 0.85, hump: 0.135, cockpitDip: 0.0, bellyFlat: 0.72 },
    { z: -0.15, halfW: 1.21, yChine: 1.23, yTop: 1.68, yBot: 0.845, hump: 0.125, cockpitDip: 0.0, bellyFlat: 0.72 },
    { z: 0.72, halfW: 1.18, yChine: 1.24, yTop: 1.70, yBot: 0.85, hump: 0.085, cockpitDip: 0.0, bellyFlat: 0.70 },
    { z: 1.45, halfW: 1.13, yChine: 1.24, yTop: 1.71, yBot: 0.855, hump: 0.03, cockpitDip: 0.02, bellyFlat: 0.66 },
    { z: 2.02, halfW: 1.05, yChine: 1.24, yTop: 1.66, yBot: 0.86, hump: 0.0, cockpitDip: 0.16, bellyFlat: 0.62 },
    { z: 2.68, halfW: 0.95, yChine: 1.23, yTop: 1.61, yBot: 0.87, hump: 0.0, cockpitDip: 0.18, bellyFlat: 0.56 },
    { z: 3.35, halfW: 0.86, yChine: 1.22, yTop: 1.57, yBot: 0.88, hump: 0.0, cockpitDip: 0.14, bellyFlat: 0.50 },
    { z: 3.92, halfW: 0.74, yChine: 1.20, yTop: 1.53, yBot: 0.90, hump: 0.0, cockpitDip: 0.04, bellyFlat: 0.44 },
    { z: 4.55, halfW: 0.61, yChine: 1.18, yTop: 1.46, yBot: 0.93, hump: 0.0, cockpitDip: 0.0, bellyFlat: 0.36 },
    { z: 5.05, halfW: 0.49, yChine: 1.17, yTop: 1.39, yBot: 0.97, hump: 0.0, cockpitDip: 0.0, bellyFlat: 0.28 },
    { z: 5.55, halfW: 0.35, yChine: 1.16, yTop: 1.31, yBot: 1.02, hump: 0.0, cockpitDip: 0.0, bellyFlat: 0.18 },
    { z: 6.02, halfW: 0.17, yChine: 1.155, yTop: 1.225, yBot: 1.085, hump: 0.0, cockpitDip: 0.0, bellyFlat: 0.08 },
    { z: 6.35, halfW: 0.014, yChine: 1.15, yTop: 1.162, yBot: 1.138, hump: 0.0, cockpitDip: 0.0, bellyFlat: 0.0 },
  ];

  const mainFuselageRings = fuselageStations.slice(0, 16).map(makeFuselageRing);
  const radomeRings = fuselageStations.slice(15).map(makeFuselageRing);
  // Crisp horizontal stealth chine creases at vertex 0 (+X) and vertex 12 (-X)
  b.put(bodyMat, loftCrossSections(mainFuselageRings, { capStart: true, capEnd: true, creases: [0, 12] }));
  // Dielectric RAM radome nose cone (z = 5.05..6.35)
  b.put(trimMat, loftCrossSections(radomeRings, { capStart: true, capEnd: true, creases: [0, 12] }));

  // Sculpted dorsal two-tone stealth camo spine & twin engine hump shrouds
  const spineStations: FuselageStation[] = [
    { z: -4.25, halfW: 0.68, yChine: 1.38, yTop: 1.48, yBot: 1.32, hump: 0.075, cockpitDip: 0, bellyFlat: 0.5 },
    { z: -2.80, halfW: 0.78, yChine: 1.46, yTop: 1.59, yBot: 1.40, hump: 0.115, cockpitDip: 0, bellyFlat: 0.5 },
    { z: -0.90, halfW: 0.84, yChine: 1.50, yTop: 1.675, yBot: 1.44, hump: 0.14, cockpitDip: 0, bellyFlat: 0.5 },
    { z: 0.75, halfW: 0.76, yChine: 1.54, yTop: 1.715, yBot: 1.48, hump: 0.08, cockpitDip: 0, bellyFlat: 0.5 },
    { z: 1.52, halfW: 0.44, yChine: 1.61, yTop: 1.72, yBot: 1.56, hump: 0.0, cockpitDip: 0, bellyFlat: 0.4 },
  ];
  b.put(darkMat, loftCrossSections(spineStations.map(makeFuselageRing), { capStart: true, capEnd: true, creases: [0, 12] }));

  // Flush aerial refueling receptacle fairing on dorsal spine & starboard M61A2 Vulcan gun fairing
  b.rbox(trimMat, 0.24, 0.05, 0.72, 0.015, 0, 1.72, 0.48);
  b.box(intakeDark, 0.10, 0.04, 0.34, 0, 1.735, 0.48);
  // M61A2 20mm rotary cannon fairing & flush stealth gun door right near coaxNode
  b.rbox(darkMat, 0.22, 0.11, 1.25, 0.03, 0.62, 1.48, 1.75, 0.04, -0.06, 0);
  b.box(intakeDark, 0.07, 0.06, 0.14, 0.62, 1.48, 2.36);

  // Subtle nose squadron chevron band & pitot/air-data probes
  b.rbox(accentMat, 0.72, 0.14, 0.22, 0.02, 0, 1.28, 4.48);
  // Ventral internal weapons bay sculpted door frame & central keel strake
  b.rbox(darkMat, 1.14, 0.055, 2.72, 0.018, 0, 0.845, 0.06);
  b.box(trimMat, 0.045, 0.065, 2.66, 0, 0.835, 0.06);

  // ---------------- 2. Sculpted Caret DSI Air Intakes ----------------
  const intakeData = buildCaretIntakeRings();
  for (const mirror of [false, true]) {
    const cowlRings = mirror ? mirrorRingsX(intakeData.cowl) : intakeData.cowl;
    const lipRings = mirror ? mirrorRingsX(intakeData.lipTrim) : intakeData.lipTrim;
    const throatRings = mirror ? mirrorRingsX(intakeData.throat) : intakeData.throat;
    const bumpRings = mirror ? mirrorRingsX(intakeData.bump) : intakeData.bump;

    b.put(bodyMat, loftCrossSections(cowlRings, { capStart: true, capEnd: true, creases: [0, 2, 4, 6] }));
    b.put(trimMat, loftCrossSections(lipRings, { capStart: true, capEnd: true, creases: [0, 2, 4, 6] }));
    b.put(intakeDark, loftCrossSections(throatRings, { capStart: true, capEnd: true, creases: [0, 2, 4, 6] }));
    b.put(darkMat, loftCrossSections(bumpRings, { capStart: true, capEnd: true }));
  }

  // ---------------- 3. True Airfoil-Section Clipped-Delta Main Wings (span = 8.40m) ----------------
  const portWingRings = buildWingRings([
    { x: 0.82, y: 1.23, zLE: 2.18, zTE: -2.44, t: 0.25, camber: 0.008 },
    { x: 1.38, y: 1.22, zLE: 1.72, zTE: -2.34, t: 0.21, camber: 0.008 },
    { x: 2.28, y: 1.20, zLE: 0.76, zTE: -2.14, t: 0.16, camber: 0.006 },
    { x: 3.24, y: 1.175, zLE: -0.24, zTE: -1.92, t: 0.105, camber: 0.004 },
    { x: 4.19, y: 1.15, zLE: -1.24, zTE: -1.76, t: 0.052, camber: 0.0 },
  ]);

  // Conformal upper stealth RAM camouflage panel & leading-edge dielectric RAM tape
  const portWingCamoRings = buildWingRings([
    { x: 1.22, y: 1.242, zLE: 1.18, zTE: -2.08, t: 0.195, camber: 0.009 },
    { x: 2.30, y: 1.215, zLE: 0.22, zTE: -1.94, t: 0.145, camber: 0.006 },
    { x: 3.42, y: 1.182, zLE: -0.78, zTE: -1.78, t: 0.088, camber: 0.004 },
  ]);

  const portLeTrimRings = buildWingRings([
    { x: 1.12, y: 1.226, zLE: 1.98, zTE: 1.54, t: 0.115 },
    { x: 2.65, y: 1.19, zLE: 0.38, zTE: -0.02, t: 0.075 },
    { x: 4.18, y: 1.15, zLE: -1.24, zTE: -1.46, t: 0.036 },
  ]);

  for (const sx of [1, -1]) {
    const mirror = sx < 0;
    b.put(
      bodyMat,
      loftCrossSections(mirror ? mirrorRingsX(portWingRings) : portWingRings, {
        capStart: true,
        capEnd: true,
        creases: [0, 10],
      })
    );
    b.put(
      darkMat,
      loftCrossSections(mirror ? mirrorRingsX(portWingCamoRings) : portWingCamoRings, {
        capStart: true,
        capEnd: true,
        creases: [0, 10],
      })
    );
    b.put(
      trimMat,
      loftCrossSections(mirror ? mirrorRingsX(portLeTrimRings) : portLeTrimRings, {
        capStart: true,
        capEnd: true,
        creases: [0, 10],
      })
    );

    // Squadron low-vis chevron stripe on upper wing surface (embedded flush into airfoil top)
    b.box(accentMat, 0.78, 0.045, 0.22, sx * 2.52, 1.258, -1.16, 0.02, sx * 0.22, -sx * 0.03);
    // Streamlined underwing flaperon actuator canoe fairings (authentic F-22 underwing hardware)
    b.rbox(darkMat, 0.085, 0.085, 0.68, 0.028, sx * 1.92, 1.12, -1.72, 0, sx * 0.04, 0);
    b.rbox(darkMat, 0.07, 0.072, 0.56, 0.024, sx * 2.98, 1.11, -1.56, 0, sx * 0.04, 0);
    // Clipped wingtip aerodynamic nav-light fairing & embedded emissive lens
    // (+X is port = RED, -X is starboard = GREEN in +Z-forward right-handed coordinates)
    b.rbox(trimMat, 0.09, 0.055, 0.44, 0.018, sx * 4.16, 1.15, -1.50);
    const navGeo = roundedBox(0.065, 0.042, 0.16, 2, 0.014).setColor(sx > 0 ? '#ff2a2a' : '#24ff6a');
    b.put(navLightMat, navGeo, sx * 4.19, 1.152, -1.36);
  }

  // ---------------- 4. Swept All-Moving Horizontal Stabilators (x = +/-2.52) ----------------
  const portStabRings = buildWingRings([
    { x: 0.72, y: 1.18, zLE: -2.84, zTE: -4.44, t: 0.115 },
    { x: 1.56, y: 1.168, zLE: -3.50, zTE: -4.58, t: 0.078 },
    { x: 2.52, y: 1.152, zLE: -4.22, zTE: -4.74, t: 0.038 },
  ]);
  const portStabTrimRings = buildWingRings([
    { x: 0.88, y: 1.178, zLE: -2.96, zTE: -3.26, t: 0.068 },
    { x: 2.51, y: 1.152, zLE: -4.22, zTE: -4.40, t: 0.03 },
  ]);

  for (const sx of [1, -1]) {
    const mirror = sx < 0;
    b.put(
      darkMat,
      loftCrossSections(mirror ? mirrorRingsX(portStabRings) : portStabRings, {
        capStart: true,
        capEnd: true,
        creases: [0, 10],
      })
    );
    b.put(
      trimMat,
      loftCrossSections(mirror ? mirrorRingsX(portStabTrimRings) : portStabTrimRings, {
        capStart: true,
        capEnd: true,
        creases: [0, 10],
      })
    );
  }

  // ---------------- 5. Twin Canted Outward Vertical Tail Fins (~28 deg V-Tail) ----------------
  const tailCant = 0.489; // 28 degrees outward
  const portFinRings = buildCantedFinRings(0.70, 1.32, tailCant, [
    { span: 0.0, zLE: -2.00, zTE: -4.26, t: 0.125 },
    { span: 0.62, zLE: -2.50, zTE: -4.22, t: 0.098 },
    { span: 1.24, zLE: -3.00, zTE: -4.18, t: 0.072 },
    { span: 1.80, zLE: -3.46, zTE: -4.14, t: 0.044 },
  ]);
  const portFinCapRings = buildCantedFinRings(0.70, 1.32, tailCant, [
    { span: 1.66, zLE: -3.35, zTE: -4.15, t: 0.052 },
    { span: 1.84, zLE: -3.50, zTE: -4.14, t: 0.036 },
  ]);
  const portFinLeRings = buildCantedFinRings(0.70, 1.32, tailCant, [
    { span: 0.12, zLE: -2.10, zTE: -2.38, t: 0.072 },
    { span: 1.76, zLE: -3.43, zTE: -3.62, t: 0.034 },
  ]);

  for (const sx of [1, -1]) {
    const mirror = sx < 0;
    b.put(
      darkMat,
      loftCrossSections(mirror ? mirrorRingsX(portFinRings) : portFinRings, {
        capStart: true,
        capEnd: true,
        creases: [0, 10],
      })
    );
    // RWR / ECM dielectric tip cap fairing & leading edge RAM strip
    b.put(
      trimMat,
      loftCrossSections(mirror ? mirrorRingsX(portFinCapRings) : portFinCapRings, {
        capStart: true,
        capEnd: true,
        creases: [0, 10],
      })
    );
    b.put(
      trimMat,
      loftCrossSections(mirror ? mirrorRingsX(portFinLeRings) : portFinLeRings, {
        capStart: true,
        capEnd: true,
        creases: [0, 10],
      })
    );

    // Tail tip squadron flash stripe contoured along canted fin (span ~1.48)
    const flashSpan = 1.48;
    const fx = sx * (0.70 + flashSpan * Math.sin(tailCant));
    const fy = 1.32 + flashSpan * Math.cos(tailCant);
    b.box(accentMat, 0.072, 0.16, 0.72, fx, fy, -3.72, 0, 0, -sx * tailCant);

    // Rudder actuator blister fairing on lower fin root
    const actSpan = 0.42;
    const ax = sx * (0.70 + actSpan * Math.sin(tailCant));
    const ay = 1.32 + actSpan * Math.cos(tailCant);
    b.rbox(bodyMat, 0.105, 0.12, 0.42, 0.025, ax, ay, -3.65, 0, 0, -sx * tailCant);

    // Top trailing anticollision strobe light embedded into port/starboard tail tips
    const tipSpan = 1.80;
    const tx = sx * (0.70 + tipSpan * Math.sin(tailCant));
    const ty = 1.32 + tipSpan * Math.cos(tailCant);
    const strobeGeo = roundedBox(0.04, 0.05, 0.08, 2, 0.012).setColor('#ff4232');
    b.put(navLightMat, strobeGeo, tx, ty, -4.12, 0, 0, -sx * tailCant);
  }

  // ---------------- 6. Twin 2D Thrust-Vectoring Exhaust Nozzles ----------------
  const portNozzleRings = buildNozzleShroudRings(0.45);
  for (const sx of [1, -1]) {
    const nx = sx * 0.45;
    const mirror = sx < 0;
    b.put(
      nozzleMat,
      loftCrossSections(mirror ? mirrorRingsX(portNozzleRings) : portNozzleRings, {
        capStart: true,
        capEnd: true,
        creases: [0, 4, 5, 9],
      })
    );

    // Serrated sawtooth trailing stealth chevrons flanking each nozzle cheek
    for (const side of [-1, 1]) {
      const cx = nx + side * 0.305;
      b.box(nozzleMat, 0.055, 0.24, 0.30, cx, 1.21, -4.96, 0, -side * 0.14, 0);
      // Two triangular sawtooth cheek tabs
      b.put(
        nozzleMat,
        cone(0.085, 0.22, 4).rotateX(-Math.PI / 2).scale(0.38, 1.15, 1),
        cx,
        1.27,
        -5.05
      );
      b.put(
        nozzleMat,
        cone(0.085, 0.22, 4).rotateX(-Math.PI / 2).scale(0.38, 1.15, 1),
        cx,
        1.15,
        -5.05
      );
    }

    // Upper & lower 2D pitch-vectoring paddles with chamfered trailing lips
    b.rbox(nozzleMat, 0.56, 0.052, 0.34, 0.012, nx, 1.35, -4.97, 0.13, 0, 0);
    b.rbox(nozzleMat, 0.56, 0.052, 0.34, 0.012, nx, 1.07, -4.97, -0.13, 0, 0);
    // Dark recessed exhaust throat cavity
    b.box(intakeDark, 0.50, 0.22, 0.28, nx, 1.21, -4.84);

    // Glowing amber-orange internal turbine / flameholder ring & radial spray bars
    const ringSegs = 12;
    const flameR = 0.095;
    for (let k = 0; k < ringSegs; k++) {
      const a0 = (k / ringSegs) * Math.PI * 2;
      const a1 = ((k + 1) / ringSegs) * Math.PI * 2;
      const am = (a0 + a1) * 0.5;
      b.box(
        turbineGlowMat,
        0.024,
        0.056,
        0.03,
        nx + Math.cos(am) * flameR * 1.45,
        1.21 + Math.sin(am) * flameR * 0.82,
        -4.95,
        0,
        0,
        am
      );
    }
    // Inner glowing turbine cone & radial afterburner spray bars
    b.put(turbineGlowMat, cone(0.068, 0.14, 10).rotateX(-Math.PI / 2), nx, 1.21, -4.92);
    for (let k = 0; k < 4; k++) {
      b.box(turbineGlowMat, 0.34, 0.018, 0.025, nx, 1.21, -4.955, 0, 0, (k * Math.PI) / 4);
    }
  }

  // ---------------- 7. Detailed Recessed Cockpit Tub, Pilot, MFDs, HUD & Gold Bubble Canopy ----------------
  // Recessed matte-black cockpit interior tub seated into the sculpted fuselage saddle
  b.rbox(intakeDark, 0.72, 0.22, 2.08, 0.04, 0, 1.48, 2.86);
  // Left & right side avionics switch consoles
  for (const sx of [-1, 1]) {
    b.box(darkMat, 0.14, 0.12, 1.52, sx * 0.29, 1.56, 2.84);
  }
  // Forward glare shield hood & instrument coaming
  b.rbox(intakeDark, 0.56, 0.16, 0.42, 0.03, 0, 1.66, 3.64, -0.22, 0, 0);
  // 3 glowing emerald MFD cockpit displays mounted beneath glare shield
  for (const mx of [-0.14, 0, 0.14]) {
    b.box(hudGlassMat, 0.10, 0.085, 0.015, mx, 1.63, 3.44, -0.35, 0, 0);
  }
  // Emerald-tinted angled HUD combiner glass pane on top of glare shield
  b.box(hudGlassMat, 0.19, 0.16, 0.014, 0, 1.80, 3.55, -0.48, 0, 0);
  b.box(darkMat, 0.21, 0.025, 0.04, 0, 1.72, 3.58); // HUD projector base

  // ACES II angled ejection seat (tilted back ~18 deg like authentic F-22!)
  b.rbox(darkMat, 0.34, 0.48, 0.12, 0.03, 0, 1.74, 2.40, -0.30, 0, 0); // seat backrest
  b.rbox(darkMat, 0.34, 0.14, 0.36, 0.03, 0, 1.55, 2.66); // seat pan
  b.rbox(intakeDark, 0.26, 0.15, 0.14, 0.03, 0, 1.94, 2.33, -0.26, 0, 0); // headrest & chute pack
  for (const sx of [-1, 1]) {
    b.box(darkMat, 0.05, 0.36, 0.16, sx * 0.17, 1.72, 2.46, -0.30, 0, 0); // side bolsters
  }

  // Pilot silhouette (flight suit shoulders, torso, oxygen mask, and visor helmet)
  b.rbox(darkMat, 0.30, 0.24, 0.18, 0.06, 0, 1.68, 2.62, -0.22, 0, 0); // torso & shoulders
  b.put(darkMat, sphere(0.108, 14, 10).scale(0.95, 1.05, 1.08), 0, 1.87, 2.62); // flight helmet
  b.put(canopyMat, sphere(0.104, 12, 8).scale(0.94, 0.72, 0.92), 0, 1.88, 2.66); // tinted helmet visor

  // Sculpted perimeter canopy sill collar ring (sits flush onto fuselage shoulders)
  const sillPts: [number, number, number][] = [
    [0, 1.66, 1.44],
    [0.24, 1.60, 1.74],
    [0.39, 1.54, 2.24],
    [0.43, 1.51, 2.84],
    [0.37, 1.51, 3.42],
    [0.22, 1.51, 3.84],
    [0, 1.51, 4.09],
  ];
  for (const sx of [1, -1]) {
    for (let i = 0; i < sillPts.length - 1; i++) {
      const a = sillPts[i];
      const c = sillPts[i + 1];
      const mx = sx * (a[0] + c[0]) * 0.5;
      const my = (a[1] + c[1]) * 0.5;
      const mz = (a[2] + c[2]) * 0.5;
      const dx = sx * (c[0] - a[0]);
      const dy = c[1] - a[1];
      const dz = c[2] - a[2];
      const len = Math.hypot(dx, dy, dz) + 0.03;
      const yaw = Math.atan2(dx, dz);
      const pitch = -Math.atan2(dy, Math.hypot(dx, dz));
      b.rbox(trimMat, 0.055, 0.048, len, 0.015, mx, my, mz, pitch, yaw, 0);
    }
  }

  // Lofted double-curved teardrop Gold-Iridium stealth bubble canopy!
  b.put(canopyMat, loftCrossSections(buildCanopyRings(), { capStart: true, capEnd: true }));

  b.flush(visualRoot, hullMeshes);

  // ---------------- 8. Detailed Retractable Tricycle Landing Gear (Grounded strictly at y = 0.000) ----------------
  const gearGroup = group('f22_landing_gear', visualRoot);
  const gearB = new GeoBucket();

  // --- Nose Landing Gear (z = +3.32, twin nose tyres radius 0.220 centered at y = 0.220 -> bottom = 0.0000!) ---
  const nz = 3.32;
  const noseR = 0.22;
  // Upper main nose oleo housing (extends up to y = 1.04 inside fuselage nose wheel well)
  gearB.cyl(strutMat, 0.056, 0.064, 0.54, 12, 0, 0.77, nz);
  // Polished chrome lower oleo shock piston
  gearB.cyl(chromeMat, 0.038, 0.038, 0.40, 12, 0, 0.42, nz);
  // Forward diagonal drag brace connecting mid-strut into nose bay
  gearB.cyl(strutMat, 0.026, 0.026, 0.48, 10, 0, 0.80, nz + 0.16, 0.78, 0, 0);
  // Articulated rear scissor torque link (upper + lower V-arms + knee pin)
  gearB.box(strutMat, 0.042, 0.024, 0.17, 0, 0.54, nz - 0.075, 0.58, 0, 0);
  gearB.box(strutMat, 0.042, 0.024, 0.17, 0, 0.42, nz - 0.075, -0.58, 0, 0);
  gearB.cyl(chromeMat, 0.018, 0.018, 0.06, 8, 0, 0.48, nz - 0.14, 0, 0, Math.PI / 2);
  // Nose axle yoke & horizontal axle joining twin wheels
  gearB.rbox(strutMat, 0.11, 0.10, 0.09, 0.02, 0, noseR + 0.04, nz);
  gearB.cyl(chromeMat, 0.032, 0.032, 0.36, 12, 0, noseR, nz, 0, 0, Math.PI / 2);
  // Nose strut taxi landing light
  gearB.rbox(strutMat, 0.085, 0.075, 0.07, 0.018, 0, 0.66, nz + 0.06);
  gearB.put(
    navLightMat,
    cylinder(0.026, 0.026, 0.03, 10).rotateX(Math.PI / 2).setColor('#fff5d8'),
    0,
    0.66,
    nz + 0.095
  );

  // Twin side-by-side sculpted nose tyres & multi-bolt hubs (bottom strictly at y = 0.0000!)
  const noseTyreGeo = buildAircraftTyreGeo(noseR, 0.10);
  for (const sx of [-1, 1]) {
    const nx = sx * 0.115;
    gearB.put(tireMat, noseTyreGeo, nx, noseR, nz);
    gearB.cyl(strutMat, 0.105, 0.105, 0.108, 12, nx, noseR, nz, 0, 0, Math.PI / 2);
    gearB.cyl(chromeMat, 0.04, 0.04, 0.125, 10, nx, noseR, nz, 0, 0, Math.PI / 2);
    // 5 radial lug bolts on outer hub face
    for (let k = 0; k < 5; k++) {
      const a = (k / 5) * Math.PI * 2;
      gearB.cyl(
        chromeMat,
        0.01,
        0.01,
        0.024,
        6,
        nx + sx * 0.052,
        noseR + Math.sin(a) * 0.065,
        nz + Math.cos(a) * 0.065,
        0,
        0,
        Math.PI / 2
      );
    }
  }
  // Twin hinged nose gear bay doors (solidly attached to fuselage belly at y = 0.90)
  for (const sx of [-1, 1]) {
    gearB.rbox(bodyMat, 0.04, 0.30, 0.86, 0.01, sx * 0.28, 0.78, nz - 0.14, 0, 0, -sx * 0.24);
    gearB.box(strutMat, 0.024, 0.24, 0.76, sx * 0.26, 0.78, nz - 0.14, 0, 0, -sx * 0.24);
  }

  // --- Left & Right Main Landing Gear (x = +/-1.20, z = -0.72, tyre radius 0.270 -> bottom = 0.0000!) ---
  const mz = -0.72;
  const mainR = 0.27;
  const mainTyreGeo = buildAircraftTyreGeo(mainR, 0.21);
  for (const sx of [-1, 1]) {
    const strutTopX = sx * 0.96;
    const kneeX = sx * 1.10;
    const wheelX = sx * 1.22;

    // Canted upper main oleo strut (top embedded cleanly at y = 1.06 inside wing-root wheel well)
    gearB.cyl(strutMat, 0.062, 0.072, 0.64, 12, (strutTopX + kneeX) * 0.5, 0.78, mz, 0, 0, sx * 0.22);
    // Polished chrome lower main oleo piston
    gearB.cyl(chromeMat, 0.045, 0.045, 0.34, 12, kneeX, 0.41, mz);
    // Diagonal side drag brace solidly joining mid-strut to fuselage keel
    gearB.cyl(strutMat, 0.032, 0.032, 0.56, 10, sx * 0.84, 0.82, mz, 0, 0, -sx * 1.05);
    // Diagonal forward drag brace joining mid-strut into forward wheel well
    gearB.cyl(strutMat, 0.028, 0.028, 0.50, 10, sx * 1.00, 0.82, mz + 0.20, 0.74, 0, sx * 0.18);
    // Rear scissor torque link on main oleo
    gearB.box(strutMat, 0.048, 0.026, 0.19, kneeX, 0.53, mz - 0.085, 0.54, 0, 0);
    gearB.box(strutMat, 0.048, 0.026, 0.19, kneeX, 0.40, mz - 0.085, -0.54, 0, 0);
    gearB.cyl(chromeMat, 0.02, 0.02, 0.07, 8, kneeX, 0.465, mz - 0.155, 0, 0, Math.PI / 2);

    // Axle housing, brake caliper & axle shaft joining strut knee to main wheel hub
    gearB.rbox(strutMat, 0.12, 0.11, 0.11, 0.02, kneeX, mainR, mz);
    gearB.cyl(chromeMat, 0.042, 0.042, 0.34, 12, (kneeX + wheelX) * 0.5 + sx * 0.04, mainR, mz, 0, 0, Math.PI / 2);
    gearB.rbox(darkMat, 0.07, 0.14, 0.14, 0.02, wheelX - sx * 0.11, mainR + 0.05, mz - 0.04); // brake caliper

    // Grooved main aircraft tyre (bottom strictly at y = 0.0000!)
    gearB.put(tireMat, mainTyreGeo, wheelX, mainR, mz);
    // Recessed multi-bolt aircraft wheel hub
    gearB.cyl(strutMat, 0.135, 0.135, 0.218, 14, wheelX, mainR, mz, 0, 0, Math.PI / 2);
    gearB.cyl(darkMat, 0.10, 0.10, 0.224, 12, wheelX, mainR, mz, 0, 0, Math.PI / 2);
    gearB.cyl(chromeMat, 0.048, 0.048, 0.242, 10, wheelX, mainR, mz, 0, 0, Math.PI / 2);
    for (let k = 0; k < 6; k++) {
      const a = (k / 6) * Math.PI * 2;
      gearB.cyl(
        chromeMat,
        0.012,
        0.012,
        0.03,
        6,
        wheelX + sx * 0.106,
        mainR + Math.sin(a) * 0.08,
        mz + Math.cos(a) * 0.08,
        0,
        0,
        Math.PI / 2
      );
    }

    // Hinged main gear bay door solidly attached to fuselage belly edge
    gearB.rbox(bodyMat, 0.042, 0.36, 0.96, 0.012, sx * 0.72, 0.74, mz + 0.06, 0, 0, sx * 0.18);
    gearB.box(strutMat, 0.025, 0.30, 0.86, sx * 0.74, 0.74, mz + 0.06, 0, 0, sx * 0.18);
  }

  gearB.flush(gearGroup, hullMeshes);

  // ---------------- 9. Multi-Layer Animated Mach-Diamond Afterburner Plumes ----------------
  const burnerGroup = group('f22_afterburners', visualRoot);
  userData(burnerGroup).noDamageBounds = true;
  setVisible(burnerGroup, false);

  const burnerMatOuter = unlit({ color: '#ff7d1e', opacity: 0.68, transparent: true, depthWrite: false, additive: true });
  const burnerMatInner = unlit({ color: '#58c0ff', opacity: 0.84, transparent: true, depthWrite: false, additive: true });
  const burnerMatDiamond = unlit({ color: '#eefaff', opacity: 0.92, transparent: true, depthWrite: false, additive: true });

  const outerPlumeGeo = cone(0.24, 2.45, 14).rotateX(-Math.PI / 2).translate(0, 0, -1.22);
  const innerCoreGeo = cone(0.145, 1.62, 12).rotateX(-Math.PI / 2).translate(0, 0, -0.81);
  // Biconical Mach shock diamond geometry (unit centered at origin)
  const machDiamondGeo = Geo.merge([
    cone(0.105, 0.18, 10).rotateX(Math.PI / 2).translate(0, 0, 0.09),
    cone(0.105, 0.22, 10).rotateX(-Math.PI / 2).translate(0, 0, -0.11),
  ])!;

  interface NozzlePlume {
    outer: Entity;
    inner: Entity;
    diamonds: Entity[];
  }
  const plumes: NozzlePlume[] = [];

  for (const sx of [-1, 1]) {
    // Keep parent node scale strictly uniform (1,1,1) so SceneAudit never warns NON_UNIFORM_PARENT!
    const bNode = group(`f22_burner_${sx < 0 ? 'R' : 'L'}`, burnerGroup);
    bNode.setLocalPosition(sx * 0.45, 1.21, -4.96);
    const outer = meshNode(outerPlumeGeo, burnerMatOuter, bNode, { castShadows: false, receiveShadows: false });
    const inner = meshNode(innerCoreGeo, burnerMatInner, bNode, { castShadows: false, receiveShadows: false });
    const diamonds: Entity[] = [];
    for (let d = 0; d < 4; d++) {
      const dm = meshNode(machDiamondGeo, burnerMatDiamond, bNode, { castShadows: false, receiveShadows: false });
      dm.setLocalPosition(0, 0, -(0.24 + d * 0.36));
      diamonds.push(dm);
    }
    plumes.push({ outer, inner, diamonds });
  }

  // ---------------- 10. Internal Bay AIM-120 Missiles & M61A2 Vulcan Mount ----------------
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
  const aimGeo = buildAim120Geo();
  const aimMat = mat('#dcdad2', 0.38, 0.42);
  for (let i = 0; i < 6; i++) {
    const col = (i % 3) - 1;
    const row = Math.floor(i / 3);
    const m = group(`f22_aim_${i}`, visualRoot);
    m.setLocalPosition(col * 0.30, 0.84, 0.68 - row * 1.24);
    meshNode(aimGeo, aimMat, m, { castShadows: false, receiveShadows: false });
    rocketMeshes.push(m);
  }

  let burnerPulse = 0;
  let lastThrottle = 0;
  let gearExplicit = false;

  const updatePlumes = (t: number) => {
    const show = t > 0.28;
    setVisible(burnerGroup, show);
    if (!show) return;
    const ab = clamp((t - 0.25) / 0.75, 0.14, 1.35);
    const flick1 = 0.93 + 0.13 * Math.sin(burnerPulse);
    const flick2 = 0.94 + 0.11 * Math.sin(burnerPulse * 1.73 + 1.1);
    const wOuter = 0.78 + 0.28 * t;
    const hOuter = 0.62 + 0.22 * t;
    const lenOuter = ab * 1.48 * flick1;
    const lenInner = ab * 1.32 * flick2;

    for (let pIdx = 0; pIdx < plumes.length; pIdx++) {
      const p = plumes[pIdx];
      const phase = pIdx * 1.4;
      const pFlick = 0.94 + 0.10 * Math.sin(burnerPulse * 1.25 + phase);
      p.outer.setLocalScale(wOuter, hOuter, lenOuter * pFlick);
      p.inner.setLocalScale(wOuter * 0.92, hOuter * 0.88, lenInner * pFlick);
      for (let d = 0; d < p.diamonds.length; d++) {
        const dm = p.diamonds[d];
        const decay = 1 - d * 0.19;
        const dWave = 0.90 + 0.18 * Math.sin(burnerPulse * 2.1 - d * 1.2 + phase);
        const zPos = -(0.22 + d * (0.30 + 0.26 * ab));
        dm.setLocalPosition(0, 0, zPos);
        dm.setLocalScale(
          (0.72 + 0.30 * t) * decay * dWave,
          (0.64 + 0.24 * t) * decay * dWave,
          (0.75 + 0.55 * ab) * decay * dWave
        );
      }
    }
  };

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
    spinRotors(dt) {
      burnerPulse += dt * 34;
      if (!gearExplicit) {
        const rootY = root.getLocalPosition().y;
        setVisible(gearGroup, rootY <= 12);
      }
      if (lastThrottle > 0.28) {
        updatePlumes(lastThrottle);
      }
    },
    setGear(deployed) {
      gearExplicit = true;
      setVisible(gearGroup, deployed);
    },
    articulate(throttle01) {
      lastThrottle = clamp(throttle01, 0, 1);
      updatePlumes(lastThrottle);
    },
  };
}
