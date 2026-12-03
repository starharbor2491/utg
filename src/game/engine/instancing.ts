import {
  BUFFER_DYNAMIC,
  Entity,
  Mesh,
  MeshInstance,
  SEMANTIC_ATTR10,
  SEMANTIC_ATTR11,
  SEMANTIC_ATTR12,
  SEMANTIC_ATTR14,
  SEMANTIC_ATTR15,
  SEMANTIC_ATTR7,
  SEMANTIC_ATTR8,
  SEMANTIC_ATTR9,
  StandardMaterial,
  TYPE_FLOAT32,
  VertexBuffer,
  VertexFormat,
} from 'playcanvas';
import type { GraphNode, Material } from 'playcanvas';
import { getDevice } from './app';
import { addShaderHooks } from './materials';
import type { Mat4 } from './math';
import { Geo } from './geometry';
import { rememberGeo, userData } from './scene';

/** Extra per-instance float attribute; read it in shader hooks as `attribute <type> <name>` under INSTANCING. */
export interface InstanceAttribute {
  name: string;
  components: 1 | 2 | 3 | 4;
}

export interface InstancedMeshOptions {
  name?: string;
  parent?: GraphNode | null;
  castShadows?: boolean;
  receiveShadows?: boolean;
  /** Adds a per-instance RGBA tint (Three's instanceColor). Material must be prepared with enableInstanceColor. */
  color?: boolean;
  attributes?: InstanceAttribute[];
}

// Instance matrices use the engine's default slots (ATTR11, 12, 14, 15); ATTR13 is the tangent slot.
const EXTRA_SLOTS = [SEMANTIC_ATTR9, SEMANTIC_ATTR8, SEMANTIC_ATTR7];
export const INSTANCE_COLOR_SEMANTIC = SEMANTIC_ATTR10;

/**
 * Three's InstancedMesh. Instance matrices are relative to the owning entity, like Three.
 * Write instances, set count, then call update() once per frame (or after edits).
 */
export class InstancedMesh {
  readonly entity: Entity;
  readonly meshInstance: MeshInstance;
  readonly capacity: number;
  readonly data: Float32Array;
  /** Floats per instance. */
  readonly stride: number;
  /** Number of instances drawn. */
  count: number;
  private readonly vb: VertexBuffer;
  private readonly colorOffset: number;
  private readonly attrOffsets = new Map<string, { offset: number; components: 1 | 2 | 3 | 4 }>();
  private dirty = true;

  constructor(src: Mesh | Geo, material: Material, capacity: number, opts: InstancedMeshOptions = {}) {
    const device = getDevice();
    const mesh = src instanceof Geo ? src.toMesh() : src;
    if (src instanceof Geo) rememberGeo(mesh, src);
    const desc: { semantic: string; components: number; type: number }[] = [
      { semantic: SEMANTIC_ATTR11, components: 4, type: TYPE_FLOAT32 },
      { semantic: SEMANTIC_ATTR12, components: 4, type: TYPE_FLOAT32 },
      { semantic: SEMANTIC_ATTR14, components: 4, type: TYPE_FLOAT32 },
      { semantic: SEMANTIC_ATTR15, components: 4, type: TYPE_FLOAT32 },
    ];
    let stride = 16;
    this.colorOffset = -1;
    if (opts.color) {
      desc.push({ semantic: INSTANCE_COLOR_SEMANTIC, components: 4, type: TYPE_FLOAT32 });
      this.colorOffset = stride;
      stride += 4;
    }
    const attrs = opts.attributes ?? [];
    if (attrs.length > EXTRA_SLOTS.length) throw new Error('Too many instance attributes');
    attrs.forEach((a, i) => {
      desc.push({ semantic: EXTRA_SLOTS[i], components: a.components, type: TYPE_FLOAT32 });
      this.attrOffsets.set(a.name, { offset: stride, components: a.components });
      stride += a.components;
      if (material instanceof StandardMaterial) material.setAttribute(a.name, EXTRA_SLOTS[i]);
    });
    this.stride = stride;
    this.capacity = capacity;
    this.count = capacity;
    const format = new VertexFormat(device, desc);
    this.data = new Float32Array(capacity * stride);
    for (let i = 0; i < capacity; i++) {
      const o = i * stride;
      this.data[o] = this.data[o + 5] = this.data[o + 10] = this.data[o + 15] = 1;
      if (this.colorOffset >= 0) this.data.fill(1, o + this.colorOffset, o + this.colorOffset + 4);
    }
    this.vb = new VertexBuffer(device, format, capacity, { usage: BUFFER_DYNAMIC, data: this.data });

    this.entity = new Entity(opts.name ?? 'instanced');
    userData(this.entity).instancedMesh = this;
    Object.assign(this.entity, { instancedMesh: this });
    const render = this.entity.addComponent('render', {})!;
    this.meshInstance = new MeshInstance(mesh, material, this.entity);
    this.meshInstance.setInstancing(this.vb);
    render.meshInstances = [this.meshInstance];
    render.castShadows = opts.castShadows ?? false;
    render.receiveShadows = opts.receiveShadows ?? true;
    opts.parent?.addChild(this.entity);
    this.update();
  }

  setMatrixAt(i: number, m: Mat4): void {
    this.data.set(m.data, i * this.stride);
    this.dirty = true;
  }

  getMatrixAt(i: number, out: Mat4): Mat4 {
    const o = i * this.stride;
    for (let k = 0; k < 16; k++) out.data[k] = this.data[o + k];
    return out;
  }

  /** Linear RGB (Three's instanceColor values) plus optional alpha. */
  setColorAt(i: number, r: number, g: number, b: number, a = 1): void {
    if (this.colorOffset < 0) throw new Error('InstancedMesh created without color');
    const o = i * this.stride + this.colorOffset;
    this.data[o] = r; this.data[o + 1] = g; this.data[o + 2] = b; this.data[o + 3] = a;
    this.dirty = true;
  }

  setAttributeAt(i: number, name: string, a: number, b = 0, c = 0, d = 0): void {
    const attr = this.attrOffsets.get(name);
    if (!attr) throw new Error(`Unknown instance attribute ${name}`);
    const o = i * this.stride + attr.offset;
    this.data[o] = a;
    if (attr.components > 1) this.data[o + 1] = b;
    if (attr.components > 2) this.data[o + 2] = c;
    if (attr.components > 3) this.data[o + 3] = d;
    this.dirty = true;
  }

  markDirty(): void {
    this.dirty = true;
  }

  /** Uploads edited active instances and applies count. Cheap when nothing changed. */
  update(): void {
    const n = Math.max(0, Math.min(this.count, this.capacity));
    this.meshInstance.instancingCount = n;
    this.meshInstance.visible = n > 0;
    if (this.dirty) {
      if (n > 0) this.vb.unlock(0, n * this.stride * 4);
      this.dirty = false;
    }
  }

  destroy(): void {
    this.entity.destroy();
    this.vb.destroy();
  }
}

/**
 * Prepares a StandardMaterial to multiply albedo (or emission for unlit materials) by the
 * per-instance colour, and opacity by its alpha. Non-instanced use of the material is unaffected.
 */
export function enableInstanceColor(m: StandardMaterial): void {
  m.setAttribute('instance_color', INSTANCE_COLOR_SEMANTIC);
  addShaderHooks(m, {
    vsDecl: '#ifdef INSTANCING\nattribute vec4 instance_color;\nvarying vec4 vInstanceColor;\n#endif',
    vsMainEnd: '#ifdef INSTANCING\nvInstanceColor = instance_color;\n#endif',
    psDecl: '#ifdef INSTANCING\nvarying vec4 vInstanceColor;\n#endif',
    albedo: '#ifdef INSTANCING\ndAlbedo *= vInstanceColor.rgb;\n#endif',
    emission: '#ifdef INSTANCING\ndEmission *= vInstanceColor.rgb;\n#endif',
    opacity: '#ifdef INSTANCING\ndAlpha *= vInstanceColor.a;\n#endif',
  });
}
