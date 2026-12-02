import type { StandardMaterial } from 'playcanvas';
import { addShaderHooks } from '../engine/materials';

const SF_COMMON_PS = `
  varying vec3 vFinishPos;
  vec3 sfSafeNorm(vec3 v) {
    float l2 = dot(v, v);
    return l2 > 1e-8 ? v * inversesqrt(l2) : vec3(0.0, 1.0, 0.0);
  }
  float sfHash(vec3 p) {
    p = fract(p * 0.3183099 + 0.1);
    p *= 17.0;
    return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
  }
  float sfNoise(vec3 p) {
    vec3 i = floor(p);
    vec3 f = fract(p);
    vec3 u = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(mix(sfHash(i), sfHash(i + vec3(1.0, 0.0, 0.0)), u.x),
          mix(sfHash(i + vec3(0.0, 1.0, 0.0)), sfHash(i + vec3(1.0, 1.0, 0.0)), u.x), u.y),
      mix(mix(sfHash(i + vec3(0.0, 0.0, 1.0)), sfHash(i + vec3(1.0, 0.0, 1.0)), u.x),
          mix(sfHash(i + vec3(0.0, 1.0, 1.0)), sfHash(i + vec3(1.0, 1.0, 1.0)), u.x), u.y),
      u.z
    );
  }
  float sfFilter(vec3 p) {
    return 1.0 - smoothstep(0.35, 1.35, length(fwidth(p)));
  }
  float finishBand(float x) {
    return sin(x * 6.2831853) * (1.0 - smoothstep(0.18, 0.5, fwidth(x)));
  }
`;

/** Small, view-filtered procedural PBR material details, evaluated in the existing PBR pass. */
export function applySurfaceFinish(mat: StandardMaterial, finish: 'wheel' | 'track' | 'carbon' | 'glass'): void {
  if (finish === 'glass') {
    addShaderHooks(mat, {
      vsDecl: 'varying vec3 vFinishPos;',
      vsMainEnd: 'vFinishPos = vertex_position.xyz;',
      psDecl: `${SF_COMMON_PS}
        float sfGlassFresnel = 0.04;
        float sfGlassGrime = 0.0;
      `,
      albedo: `
        vec3 sf_nW = sfSafeNorm(vNormalW);
        vec3 sf_vDir = sfSafeNorm(view_position - vPositionW);
        float sf_NoV = clamp(abs(dot(sf_nW, sf_vDir)), 0.0, 1.0);
        float sf_f1 = 1.0 - sf_NoV;
        float sf_f2 = sf_f1 * sf_f1;
        float sf_f5 = sf_f2 * sf_f2 * sf_f1;
        sfGlassFresnel = 0.04 + 0.91 * sf_f5;

        // Subtle edge grime & wiper-arc dust (attenuated at distance)
        float sf_frameEdge = smoothstep(0.05, 0.30, length(fwidth(vNormalW)) / max(length(vNormalW), 1e-4))
          * (1.0 - smoothstep(0.06, 0.22, length(fwidth(vPositionW))));
        float sf_grimeN = sfNoise(vFinishPos * 14.0);
        float sf_wiper = smoothstep(0.38, 0.86, abs(sin(length(vFinishPos.xy * 5.0) * 3.14159))) * 0.28;
        sfGlassGrime = clamp((sf_frameEdge * 0.62 + smoothstep(0.56, 0.90, sf_grimeN) * 0.22 + sf_wiper * sf_grimeN * 0.24)
          * (1.0 - sf_f5 * 0.45), 0.0, 0.58);

        // Recessed interior tint at normal incidence -> bright grazing sky/environment reflection
        vec3 sf_interior = dAlbedo * mix(0.42, 0.80, sf_NoV) * (0.86 + 0.14 * clamp(sf_nW.y * 0.5 + 0.5, 0.0, 1.0));
        vec3 sf_skyTint = mix(vec3(0.78, 0.88, 0.96), max(dAlbedo * 1.85, vec3(0.74, 0.84, 0.92)), 0.26);
        vec3 sf_glassCol = mix(sf_interior, sf_skyTint, clamp(sf_f5 * 0.92 + 0.05, 0.0, 0.96));
        dAlbedo = clamp(mix(sf_glassCol, vec3(0.36, 0.33, 0.27), sfGlassGrime * 0.26), vec3(0.0), vec3(1.0));`,
      gloss: `
        dGlossiness = clamp(0.96 - sfGlassGrime * 0.42, 0.42, 0.97);`,
      metalness: `
        dMetalness = clamp(sfGlassFresnel * (1.0 - sfGlassGrime * 0.48), 0.04, 0.95);`,
      opacity: `
        #ifdef FORWARD_PASS
          vec3 sf_opN = sfSafeNorm(vNormalW);
          vec3 sf_opV = sfSafeNorm(view_position - vPositionW);
          float sf_op1 = 1.0 - clamp(abs(dot(sf_opN, sf_opV)), 0.0, 1.0);
          float sf_op2 = sf_op1 * sf_op1;
          float sf_op5 = sf_op2 * sf_op2 * sf_op1;
          dAlpha = clamp(dAlpha + 0.06 + sf_op5 * 0.30, 0.0, 0.98);
        #else
          dAlpha = clamp(dAlpha + 0.08, 0.0, 1.0);
        #endif`,
    });
    return;
  }

  if (finish === 'wheel') {
    addShaderHooks(mat, {
      vsDecl: 'varying vec3 vFinishPos;',
      vsMainEnd: 'vFinishPos = vertex_position.xyz;',
      psDecl: `${SF_COMMON_PS}
        float sfWheelRubber = 0.0;
        float sfWheelDust = 0.0;
        float sfWheelGrain = 0.0;
        float sfWheelRimGlint = 0.0;
      `,
      albedo: `
        // Capture clean rubber vs metallic rim mask from base vertex-colored albedo before dust/grain modulation
        sfWheelRubber = 1.0 - smoothstep(0.014, 0.024, dAlbedo.r);
        float sf_rim = 1.0 - sfWheelRubber;
        float sf_rad = length(vFinishPos.yz);

        // Tread & sidewall rubber micro-grain + concentric molding ribs (fwidth view-filtered)
        vec3 sf_rubP = vFinishPos * 68.0;
        float sf_rubMicro = (sfNoise(sf_rubP) * 2.0 - 1.0) * sfFilter(sf_rubP);
        float sf_filing = finishBand(vFinishPos.x * 27.0)
          + 0.40 * finishBand((vFinishPos.z + vFinishPos.y) * 61.0)
          + 0.30 * finishBand(sf_rad * 42.0);
        sfWheelGrain = clamp(sf_rubMicro * 0.50 + sf_filing * 0.25, -1.0, 1.0);

        // Dry steppe dust settled in recessed tyre tread grooves and sidewall rim bead
        float sf_treadZone = smoothstep(0.47, 0.53, sf_rad);
        float sf_groove = sf_treadZone * smoothstep(0.566, 0.538, sf_rad);
        float sf_beadDust = smoothstep(0.45, 0.31, sf_rad) * smoothstep(0.27, 0.33, sf_rad) * 0.45;
        float sf_dustPatch = 0.55 + 0.45 * sfNoise(vFinishPos * 15.0);
        sfWheelDust = clamp((sf_groove * 0.80 + sf_beadDust) * sf_dustPatch * sfWheelRubber, 0.0, 0.74);

        // Machined steel rim turning marks & specular edge glint on rim flange and lug bolts
        float sf_rimLathe = finishBand(sf_rad * 95.0) * 0.075;
        float sf_rimEdge = smoothstep(0.08, 0.40, length(fwidth(vNormalW)) / max(length(vNormalW), 1e-4))
          * (1.0 - smoothstep(0.06, 0.22, length(fwidth(vPositionW))));
        sfWheelRimGlint = sf_rim * clamp(0.32 + sf_rimEdge * 0.68, 0.0, 1.0);

        vec3 sf_wCol = dAlbedo * clamp(1.0 + sfWheelGrain * mix(0.05, 0.17, sfWheelRubber) + sf_rimLathe * sf_rim, 0.75, 1.28);
        sf_wCol = mix(sf_wCol, vec3(0.33, 0.29, 0.21), sfWheelDust * 0.60);
        sf_wCol = mix(sf_wCol, sf_wCol * 1.28 + vec3(0.035), sf_rimEdge * sf_rim * 0.48);
        dAlbedo = clamp(sf_wCol, vec3(0.0), vec3(1.0));`,
      gloss: `
        float sf_rubGloss = clamp(0.12 - sfWheelDust * 0.08 + sfWheelGrain * 0.035, 0.03, 0.22);
        float sf_rimGloss = clamp(0.54 + sfWheelRimGlint * 0.24, 0.38, 0.84);
        dGlossiness = mix(sf_rimGloss, sf_rubGloss, sfWheelRubber);`,
      metalness: `
        float sf_rimMetal = clamp(0.66 + sfWheelRimGlint * 0.22, 0.54, 0.88);
        dMetalness = mix(sf_rimMetal, 0.015 * (1.0 - sfWheelDust), sfWheelRubber);`,
    });
    return;
  }

  if (finish === 'track') {
    addShaderHooks(mat, {
      vsDecl: 'varying vec3 vFinishPos;',
      vsMainEnd: 'vFinishPos = vertex_position.xyz;',
      psDecl: `${SF_COMMON_PS}
        float sfTrackWear = 0.0;
        float sfTrackRecess = 0.0;
      `,
      albedo: `
        // Forged steel link cross-milling marks & micro-pitting (fwidth view-filtered)
        float sf_mill = finishBand(vFinishPos.z * 48.0 + vFinishPos.x * 1.8) * 0.65
          + finishBand(vFinishPos.x * 64.0) * 0.35;
        vec3 sf_fp = vFinishPos * 84.0;
        float sf_forgePit = (sfNoise(sf_fp) * 2.0 - 1.0) * sfFilter(sf_fp);

        // Worn bright metallic grouser ridges & bevel crests vs dark dusty link recesses
        float sf_ridgeH = smoothstep(0.012, 0.027, vFinishPos.y);
        float sf_trEdge = smoothstep(0.07, 0.36, length(fwidth(vNormalW)) / max(length(vNormalW), 1e-4))
          * (1.0 - smoothstep(0.05, 0.20, length(fwidth(vPositionW))));
        float sf_trBreak = 0.62 + 0.38 * sfNoise(vFinishPos * 24.0);
        sfTrackWear = clamp((sf_ridgeH * 0.72 + sf_trEdge * 0.56) * sf_trBreak, 0.0, 1.0);
        sfTrackRecess = clamp((1.0 - sf_ridgeH) * (0.62 + 0.38 * sfNoise(vFinishPos * 19.0 + 3.7)), 0.0, 1.0);

        vec3 sf_recessCol = mix(dAlbedo * 0.56, vec3(0.28, 0.24, 0.17), 0.46);
        vec3 sf_wornSteel = mix(dAlbedo * 1.35, vec3(0.40, 0.42, 0.44), 0.54);
        vec3 sf_tCol = mix(dAlbedo, sf_recessCol, sfTrackRecess * 0.76);
        sf_tCol = mix(sf_tCol, sf_wornSteel, sfTrackWear * 0.70);
        dAlbedo = clamp(sf_tCol * clamp(1.0 + sf_mill * 0.068 + sf_forgePit * 0.08, 0.75, 1.25), vec3(0.0), vec3(1.0));`,
      gloss: `
        dGlossiness = clamp(mix(0.24, 0.70, sfTrackWear) * (1.0 - sfTrackRecess * 0.68), 0.05, 0.80);`,
      metalness: `
        dMetalness = clamp(mix(0.32, 0.86, sfTrackWear) * (1.0 - sfTrackRecess * 0.78), 0.05, 0.90);`,
    });
    return;
  }

  // 'carbon': anisotropic diagonal 2x2 twill carbon-fiber weave with clearcoat gloss modulation
  addShaderHooks(mat, {
    vsDecl: 'varying vec3 vFinishPos;',
    vsMainEnd: 'vFinishPos = vertex_position.xyz;',
    psDecl: `${SF_COMMON_PS}
      float sfCarbonWeave = 0.5;
      float sfCarbonFresnel = 0.0;
    `,
    albedo: `
      vec2 sf_uv = vFinishPos.xz * 240.0 + vec2(vFinishPos.y, vFinishPos.y * 0.5) * 180.0;
      vec2 sf_cell = floor(sf_uv);
      vec2 sf_f = fract(sf_uv);
      float sf_diag = mod(sf_cell.x + sf_cell.y, 4.0);
      float sf_isWarp = step(sf_diag, 1.99);
      float sf_halfStep = mod(sf_cell.x + sf_cell.y, 2.0);
      float sf_warpTow = sin(sf_f.y * 3.14159265) * (0.72 + 0.28 * sin((sf_f.x + sf_halfStep) * 1.5707963));
      float sf_weftTow = sin(sf_f.x * 3.14159265) * (0.72 + 0.28 * sin((sf_f.y + sf_halfStep) * 1.5707963));
      float sf_tow = mix(sf_weftTow, sf_warpTow, sf_isWarp);

      vec3 sf_nW = sfSafeNorm(vNormalW);
      vec3 sf_vDir = sfSafeNorm(view_position - vPositionW);
      vec3 sf_t1 = sfSafeNorm(cross(sf_nW, abs(sf_nW.y) < 0.9 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0)));
      vec3 sf_t2 = cross(sf_nW, sf_t1);
      float sf_aniso = mix(1.0 - abs(dot(sf_vDir, sf_t2)), 1.0 - abs(dot(sf_vDir, sf_t1)), sf_isWarp);

      float sf_fade = 1.0 - smoothstep(0.28, 0.95, length(fwidth(sf_uv)));
      float sf_weaveTone = mix(0.0, (sf_tow - 0.52) * 0.42 + (sf_aniso - 0.5) * 0.36, sf_fade);
      sfCarbonWeave = mix(0.5, clamp(sf_tow * 0.65 + sf_aniso * 0.35, 0.0, 1.0), sf_fade);

      float sf_c1 = 1.0 - clamp(abs(dot(sf_nW, sf_vDir)), 0.0, 1.0);
      float sf_c2 = sf_c1 * sf_c1;
      sfCarbonFresnel = sf_c2 * sf_c2;

      dAlbedo = clamp(dAlbedo * (1.0 + sf_weaveTone), vec3(0.0), vec3(1.0));`,
    gloss: `
      dGlossiness = clamp(mix(0.46, 0.78, sfCarbonWeave) + sfCarbonFresnel * 0.14, 0.18, 0.92);`,
    metalness: `
      dMetalness = clamp(mix(0.08, 0.24, sfCarbonWeave), 0.04, 0.32);`,
  });
}
