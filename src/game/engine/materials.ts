import {
  BLEND_ADDITIVE,
  BLEND_ADDITIVEALPHA,
  BLEND_NONE,
  BLEND_NORMAL,
  CULLFACE_BACK,
  CULLFACE_NONE,
  SHADERLANGUAGE_GLSL,
  ShaderChunks,
  StandardMaterial,
} from 'playcanvas';
import type { Color, Texture } from 'playcanvas';
import { SHADER_CHUNKS_VERSION, getDevice } from './app';
import { srgb } from './math';

type ColorInput = string | number | Color;

const toColor = (c: ColorInput): Color => (typeof c === 'string' || typeof c === 'number' ? srgb(c) : c.clone());

export interface StandardOptions {
  name?: string;
  /** sRGB, like Three's material.color. */
  color?: ColorInput;
  roughness?: number;
  metalness?: number;
  emissive?: ColorInput;
  emissiveIntensity?: number;
  opacity?: number;
  /** Alpha blending (Three's transparent: true). */
  transparent?: boolean;
  additive?: boolean;
  depthWrite?: boolean;
  depthTest?: boolean;
  doubleSided?: boolean;
  /** Multiply albedo by linear vertex colours (Three's vertexColors: true). */
  vertexColors?: boolean;
  /** Environment reflection strength (Three's envMapIntensity). */
  envIntensity?: number;
  clearcoat?: number;
  clearcoatRoughness?: number;
  map?: Texture | null;
  normalMap?: Texture | null;
  normalScale?: number;
  alphaTest?: number;
  fog?: boolean;
  flatShading?: boolean;
}

/** Lit PBR material with metalness/roughness semantics matching Three's MeshStandardMaterial. */
export function standard(o: StandardOptions = {}): StandardMaterial {
  const m = new StandardMaterial();
  if (o.name) m.name = o.name;
  m.useMetalness = true;
  m.diffuse = toColor(o.color ?? '#ffffff');
  m.metalness = o.metalness ?? 0;
  m.gloss = 1 - (o.roughness ?? 1);
  if (o.emissive !== undefined) {
    m.emissive = toColor(o.emissive);
    m.emissiveIntensity = o.emissiveIntensity ?? 1;
  }
  if (o.envIntensity !== undefined) m.reflectivity = o.envIntensity;
  if (o.clearcoat) {
    m.clearCoat = o.clearcoat;
    m.clearCoatGloss = 1 - (o.clearcoatRoughness ?? 0);
  }
  if (o.map) m.diffuseMap = o.map;
  if (o.normalMap) {
    m.normalMap = o.normalMap;
    m.bumpiness = o.normalScale ?? 1;
  }
  if (o.vertexColors) {
    m.diffuseVertexColor = true;
    m.diffuseVertexColorChannel = 'rgb';
  }
  if (o.flatShading) m.flatShading = true;
  if (o.fog === false) m.useFog = false;
  applyBlend(m, o);
  m.update();
  return m;
}

export interface UnlitOptions {
  name?: string;
  color?: ColorInput;
  opacity?: number;
  map?: Texture | null;
  /** Use the map's alpha channel for opacity (default true when a map is given). */
  mapAlpha?: boolean;
  transparent?: boolean;
  additive?: boolean;
  depthWrite?: boolean;
  depthTest?: boolean;
  doubleSided?: boolean;
  vertexColors?: boolean;
  fog?: boolean;
  alphaTest?: number;
}

/** Unlit colour (Three's MeshBasicMaterial). Still fogged and tone-mapped like Three's default. */
export function unlit(o: UnlitOptions = {}): StandardMaterial {
  const m = new StandardMaterial();
  if (o.name) m.name = o.name;
  m.useLighting = false;
  m.useSkybox = false;
  m.useMetalness = true;
  m.metalness = 0;
  m.specularityFactor = 0;
  m.diffuse.set(0, 0, 0);
  m.emissive = toColor(o.color ?? '#ffffff');
  m.emissiveIntensity = 1;
  if (o.map) {
    m.emissiveMap = o.map;
    if (o.mapAlpha ?? true) {
      m.opacityMap = o.map;
      m.opacityMapChannel = 'a';
    }
  }
  if (o.vertexColors) {
    m.emissiveVertexColor = true;
    m.emissiveVertexColorChannel = 'rgb';
  }
  if (o.fog === false) m.useFog = false;
  applyBlend(m, o);
  m.update();
  return m;
}

function applyBlend(
  m: StandardMaterial,
  o: { opacity?: number; transparent?: boolean; additive?: boolean; depthWrite?: boolean; depthTest?: boolean; doubleSided?: boolean; alphaTest?: number }
): void {
  m.opacity = o.opacity ?? 1;
  if (o.additive) m.blendType = o.transparent === false ? BLEND_ADDITIVE : BLEND_ADDITIVEALPHA;
  else m.blendType = o.transparent ? BLEND_NORMAL : BLEND_NONE;
  // Three keeps depthWrite on for transparent materials unless told otherwise.
  m.depthWrite = o.depthWrite ?? true;
  if (o.depthTest !== undefined) m.depthTest = o.depthTest;
  if (o.doubleSided) {
    m.cull = CULLFACE_NONE;
    m.twoSidedLighting = true;
  } else {
    m.cull = CULLFACE_BACK;
  }
  if (o.alphaTest !== undefined) m.alphaTest = o.alphaTest;
}

// ---------------------------------------------------------------------------
// Shader hooks: composable snippets injected into StandardMaterial chunks. They
// replace Three's onBeforeCompile and keep PlayCanvas fog, shadows, tone mapping
// and instancing intact. GLSL only: the device is pinned to WebGL2.
// ---------------------------------------------------------------------------

export interface ShaderHooks {
  /** Vertex declarations (attributes, varyings, uniforms, functions). Inserted before transform code. */
  vsDecl?: string;
  /** Code at the end of the vertex main(); vertex_position (vec4), vPositionW, vNormalW are available. */
  vsMainEnd?: string;
  /**
   * Code inside getLocalPosition(vec3 vertexPosition) before it returns; edit the vec3 localPos.
   * Runs for colour and shadow passes, so displacement shadows correctly.
   */
  vsLocalPosition?: string;
  /** Fragment declarations: varyings, uniforms and helper functions used by the hooks below. */
  psDecl?: string;
  /** Appended inside getAlbedo(); edit vec3 dAlbedo. vPositionW and vNormalW are available. */
  albedo?: string;
  /** Appended inside getGlossiness(); edit float dGlossiness (1 - roughness). */
  gloss?: string;
  /** Appended inside getMetalness(); edit float dMetalness. */
  metalness?: string;
  /** Appended inside getEmission(); edit vec3 dEmission. Requires a non-black emissive or emissive map. */
  emission?: string;
  /** Appended inside getOpacity(); edit float dAlpha. Only compiled for blended or alpha-tested materials. */
  opacity?: string;
  /** End of the fragment main(); edit gl_FragColor (already lit, fogged and tone mapped). */
  psMainEnd?: string;
}

const hooksOf = new WeakMap<StandardMaterial, Required<ShaderHooks>>();
const EMPTY: Required<ShaderHooks> = {
  vsDecl: '', vsMainEnd: '', vsLocalPosition: '', psDecl: '', albedo: '', gloss: '', metalness: '',
  emission: '', opacity: '', psMainEnd: '',
};

/** Clones a standard material together with hooks registered by this module. */
export function cloneStandardMaterial(src: StandardMaterial): StandardMaterial {
  const clone = src.clone() as StandardMaterial;
  const hooks = hooksOf.get(src);
  if (hooks) addShaderHooks(clone, hooks);
  return clone;
}

function appendToFunction(source: string, code: string): string {
  const end = source.lastIndexOf('}');
  return `${source.slice(0, end)}\n${code}\n${source.slice(end)}`;
}

/**
 * Adds shader snippets to a StandardMaterial. Repeated calls accumulate, so features such as
 * instance tints and procedural weathering compose. Call before the material first renders.
 */
export function addShaderHooks(m: StandardMaterial, hooks: ShaderHooks): void {
  const acc = { ...(hooksOf.get(m) ?? EMPTY) };
  for (const k of Object.keys(hooks) as (keyof ShaderHooks)[]) {
    if (hooks[k]) acc[k] = acc[k] ? `${acc[k]}\n${hooks[k]}` : hooks[k]!;
  }
  hooksOf.set(m, acc);
  const stock = ShaderChunks.get(getDevice(), SHADERLANGUAGE_GLSL);
  const chunks = m.getShaderChunks(SHADERLANGUAGE_GLSL);
  m.shaderChunksVersion = SHADER_CHUNKS_VERSION;
  if (acc.vsDecl) chunks.set('litUserDeclarationVS', acc.vsDecl);
  if (acc.vsMainEnd) chunks.set('litUserMainEndVS', acc.vsMainEnd);
  if (acc.psDecl) chunks.set('litUserDeclarationPS', acc.psDecl);
  if (acc.psMainEnd) chunks.set('litUserMainEndPS', acc.psMainEnd);
  if (acc.vsLocalPosition) {
    const core = stock.get('transformCoreVS')!;
    chunks.set('transformCoreVS', core.replace('return localPos;', `${acc.vsLocalPosition}\n\treturn localPos;`));
  }
  const fns: [keyof ShaderHooks, string][] = [
    ['albedo', 'diffusePS'], ['gloss', 'glossPS'], ['metalness', 'metalnessPS'], ['emission', 'emissivePS'], ['opacity', 'opacityPS'],
  ];
  for (const [key, chunk] of fns) {
    if (acc[key]) chunks.set(chunk, appendToFunction(stock.get(chunk)!, acc[key]));
  }
  m.update();
}

/** Multi-scale rolled homogenous armor (RHA), bevel edge wear, and weathering in the standard PBR pass. */
export function applyRealisticArmorShader(
  mat: StandardMaterial,
  _cacheTag = 'rha-v1',
  opts?: { grain?: number; heightRef?: number; dust?: number }
): void {
  const grain = opts?.grain ?? 1, heightRef = opts?.heightRef ?? 0, dust = opts?.dust ?? 0.07;
  addShaderHooks(mat, {
    vsDecl: 'varying vec3 vArmorLocalPos;',
    vsMainEnd: 'vArmorLocalPos = vertex_position.xyz;',
    psDecl: `
      varying vec3 vArmorLocalPos;
      float rhaEdgeWear = 0.0;
      float rhaMudMask = 0.0;
      float rhaWetMask = 0.0;
      float rhaDustMask = 0.0;
      float rhaSootMask = 0.0;
      float rhaMicroRough = 0.0;
      vec3 rhaSafeNorm(vec3 v) {
        float l2 = dot(v, v);
        return l2 > 1e-8 ? v * inversesqrt(l2) : vec3(0.0, 1.0, 0.0);
      }
      float rhaHash(vec3 p) {
        p = fract(p * 0.3183099 + 0.1);
        p *= 17.0;
        return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
      }
      float rhaNoise(vec3 p) {
        vec3 i = floor(p);
        vec3 f = fract(p);
        vec3 u = f * f * (3.0 - 2.0 * f);
        return mix(
          mix(mix(rhaHash(i), rhaHash(i + vec3(1.0, 0.0, 0.0)), u.x),
              mix(rhaHash(i + vec3(0.0, 1.0, 0.0)), rhaHash(i + vec3(1.0, 1.0, 0.0)), u.x), u.y),
          mix(mix(rhaHash(i + vec3(0.0, 0.0, 1.0)), rhaHash(i + vec3(1.0, 0.0, 1.0)), u.x),
              mix(rhaHash(i + vec3(0.0, 1.0, 1.0)), rhaHash(i + vec3(1.0, 1.0, 1.0)), u.x), u.y),
          u.z
        );
      }
      float rhaFilter(vec3 p) {
        return 1.0 - smoothstep(0.35, 1.35, length(fwidth(p)));
      }`,
    albedo: `
      vec3 rha_nW = rhaSafeNorm(vNormalW);
      float rha_h = vArmorLocalPos.y + ${heightRef.toFixed(3)};

      // Multi-scale RHA surface: cast/rolled steel micro-pitting + directional mill/brush grain (fwidth view-filtered)
      vec3 rha_pitP = vArmorLocalPos * 42.0;
      float rha_pitFade = rhaFilter(rha_pitP);
      float rha_pitRaw = rhaNoise(rha_pitP);
      float rha_pitIndent = smoothstep(0.68, 0.92, rha_pitRaw) * rha_pitFade;
      float rha_pitGrain = (rha_pitRaw * 2.0 - 1.0) * rha_pitFade;

      vec3 rha_brushP = vec3(vArmorLocalPos.x * 16.0, vArmorLocalPos.y * 88.0, vArmorLocalPos.z * 14.0);
      float rha_brushGrain = (rhaNoise(rha_brushP) * 2.0 - 1.0) * rhaFilter(rha_brushP);

      float rha_medN = rhaNoise(vArmorLocalPos * 5.6);
      float rha_streakN = rhaNoise(vec3(vArmorLocalPos.x * 7.2, vArmorLocalPos.y * 2.4, vArmorLocalPos.z * 6.8));
      float rha_mottle = (rha_medN - 0.5) * 0.08 * ${grain.toFixed(4)};

      float rha_steelMod = (rha_pitGrain * 0.055 + rha_brushGrain * 0.045 - rha_pitIndent * 0.09) * ${grain.toFixed(4)} + rha_mottle;
      rhaMicroRough = clamp((rha_pitGrain * 0.075 - rha_brushGrain * 0.045 + rha_pitIndent * 0.14) * ${grain.toFixed(4)}, -0.18, 0.22);

      // Curvature / bevel edge wear via length(fwidth(vNormalW)) with screen-space distance attenuation
      float rha_curv = length(fwidth(vNormalW)) / max(length(vNormalW), 1e-4);
      float rha_distAtten = 1.0 - smoothstep(0.06, 0.24, length(fwidth(vPositionW)));
      float rha_rawEdge = smoothstep(0.09, 0.44, rha_curv) * rha_distAtten * (0.50 + 0.50 * rha_streakN);

      // Lower-hull mud & splash grime (wet-mud gloss streaks vs dry chalky crust)
      float rha_mudLine = 1.0 - smoothstep(0.04, 0.78, rha_h + (rha_medN - 0.5) * 0.34);
      rhaMudMask = clamp(rha_mudLine * (0.62 + 0.38 * rha_medN), 0.0, 0.88);
      rhaWetMask = clamp(smoothstep(0.54, 0.80, rha_streakN) * (1.0 - smoothstep(0.02, 0.54, rha_h)), 0.0, 1.0);

      // Top-surface warm steppe dust accumulation
      float rha_upFace = smoothstep(0.52, 0.96, rha_nW.y);
      rhaDustMask = clamp(rha_upFace * (0.65 + 0.35 * rha_medN) * ${(dust * 3.4).toFixed(4)}, 0.0, 0.42);

      // Subtle rear-hull engine exhaust soot darkening (-Z rear deck & louvers)
      float rha_rearZone = smoothstep(-1.10, -2.85, vArmorLocalPos.z) * smoothstep(0.45, 1.05, rha_h);
      rhaSootMask = clamp(rha_rearZone * (0.55 + 0.45 * rha_streakN) * 0.48, 0.0, 0.45);

      // Mask exposed bevel steel beneath thick mud or exhaust soot
      rhaEdgeWear = clamp(rha_rawEdge * (1.0 - rhaMudMask * 0.78) * (1.0 - rhaSootMask * 0.60), 0.0, 0.85);

      // Compose albedo layers and grounded contact AO
      vec3 rha_col = dAlbedo * clamp(1.0 + rha_steelMod, 0.76, 1.24);
      vec3 rha_wornSteel = max(rha_col * 1.42, vec3(0.30, 0.32, 0.34));
      rha_col = mix(rha_col, rha_wornSteel, rhaEdgeWear * 0.44);
      rha_col = mix(rha_col, vec3(0.44, 0.39, 0.29), rhaDustMask);
      vec3 rha_mudCol = mix(vec3(0.31, 0.26, 0.18), vec3(0.09, 0.075, 0.05), rhaWetMask);
      rha_col = mix(rha_col, rha_mudCol, rhaMudMask * 0.56);
      rha_col = mix(rha_col, vec3(0.035, 0.033, 0.030), rhaSootMask * 0.58);
      float rha_contactAO = mix(0.54, 1.0, smoothstep(-0.08, 0.94, rha_h));
      float rha_underAO = mix(0.76, 1.0, smoothstep(-0.85, 0.15, rha_nW.y));
      dAlbedo = clamp(rha_col * rha_contactAO * rha_underAO, vec3(0.0), vec3(1.0));`,
    gloss: `
      float rha_g = dGlossiness - rhaMicroRough;
      rha_g = mix(rha_g, 0.78, rhaEdgeWear * 0.58);
      rha_g = mix(rha_g, 0.10, rhaDustMask * 0.75);
      float rha_mudGloss = mix(0.08, 0.78, rhaWetMask);
      rha_g = mix(rha_g, rha_mudGloss, rhaMudMask * 0.72);
      rha_g = mix(rha_g, 0.12, rhaSootMask * 0.65);
      dGlossiness = clamp(rha_g, 0.04, 0.90);`,
    metalness: `
      float rha_isMetal = smoothstep(0.06, 0.18, dMetalness);
      float rha_m = dMetalness - rhaMicroRough * 0.25;
      rha_m = mix(rha_m, 0.86, rhaEdgeWear * 0.68 * rha_isMetal);
      rha_m *= (1.0 - rhaDustMask * 0.72);
      rha_m *= (1.0 - rhaMudMask * 0.88);
      rha_m *= (1.0 - rhaSootMask * 0.70);
      dMetalness = clamp(rha_m, 0.0, 0.96);`,
  });
}

const sharedMaterials = new WeakSet<object>();

/** Marks a material as shared across instances so per-rig disposal will not destroy it. */
export function markSharedMaterial(m: object): void {
  sharedMaterials.add(m);
}

export function isSharedMaterial(m: object): boolean {
  return sharedMaterials.has(m);
}
