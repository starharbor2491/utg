import {
  ADDRESS_CLAMP_TO_EDGE,
  ADDRESS_REPEAT,
  FILTER_NEAREST,
  PIXELFORMAT_RGBA8,
  TEXTUREPROJECTION_EQUIRECT,
  TEXTURETYPE_RGBE,
  Texture,
} from 'playcanvas';
import type { GraphicsDevice } from 'playcanvas';

/**
 * Radiance .hdr (RGBE) loader. PlayCanvas has no .hdr parser, but its env-lighting tools read
 * RGBE textures directly, so the scanlines are decoded only as far as their stored RGBE bytes.
 */
export function parseRadianceHdr(buffer: ArrayBuffer): { width: number; height: number; rgbe: Uint8Array } {
  const bytes = new Uint8Array(buffer);
  let pos = 0;
  const readLine = (): string => {
    if (pos >= bytes.length) throw new Error('Unexpected EOF in HDR header');
    let s = '';
    while (pos < bytes.length && bytes[pos] !== 0x0a) {
      const ch = bytes[pos++];
      if (ch !== 0x0d) s += String.fromCharCode(ch);
      if (s.length > 4096) throw new Error('HDR header line too long');
    }
    if (pos >= bytes.length) throw new Error('Unterminated HDR header line');
    pos++;
    return s;
  };
  const magic = readLine();
  if (!magic.startsWith('#?')) throw new Error('Not a Radiance HDR file');
  let line: string;
  let headerLines = 0;
  while ((line = readLine()) !== '') {
    if (++headerLines > 256) throw new Error('Too many HDR header lines');
    if (line.startsWith('FORMAT=') && !line.includes('32-bit_rle_rgbe')) throw new Error(`Unsupported HDR format ${line}`);
  }
  const size = /^-Y (\d+) \+X (\d+)$/.exec(readLine());
  if (!size) throw new Error('Unsupported HDR orientation');
  const height = +size[1], width = +size[2];
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 || width > 16384 || height > 16384) {
    throw new Error(`Invalid HDR dimensions ${width}x${height}`);
  }
  const rgbe = new Uint8Array(width * height * 4);
  const scan = new Uint8Array(width * 4);
  for (let y = 0; y < height; y++) {
    const row = rgbe.subarray(y * width * 4, (y + 1) * width * 4);
    const flatNeeded = width * 4;
    const canBeRle = width >= 8 && width <= 0x7fff && pos + 4 <= bytes.length &&
      bytes[pos] === 2 && bytes[pos + 1] === 2 && (bytes[pos + 2] & 0x80) === 0;
    if (!canBeRle) {
      // Flat (uncompressed) scanlines.
      if (pos + flatNeeded > bytes.length) throw new Error('Truncated flat HDR scanline');
      row.set(bytes.subarray(pos, pos + flatNeeded));
      pos += flatNeeded;
      continue;
    }
    if (((bytes[pos + 2] << 8) | bytes[pos + 3]) !== width) throw new Error('Bad HDR scanline width');
    pos += 4;
    for (let c = 0; c < 4; c++) {
      let x = 0;
      while (x < width) {
        if (pos >= bytes.length) throw new Error('Unexpected EOF in HDR RLE scanline');
        let count = bytes[pos++];
        if (count > 128) {
          count -= 128;
          if (count === 0 || x + count > width) throw new Error('Malformed HDR RLE run length');
          if (pos >= bytes.length) throw new Error('Unexpected EOF in HDR RLE run value');
          const v = bytes[pos++];
          for (let k = 0; k < count; k++) scan[(x++) * 4 + c] = v;
        } else {
          if (count === 0 || x + count > width) throw new Error('Malformed HDR RLE literal length');
          if (pos + count > bytes.length) throw new Error('Unexpected EOF in HDR RLE literal data');
          for (let k = 0; k < count; k++) scan[(x++) * 4 + c] = bytes[pos++];
        }
      }
    }
    row.set(scan);
  }
  return { width, height, rgbe };
}

/** Equirect RGBE texture suitable for EnvLighting.generateSkyboxCubemap / generateLightingSource. */
export function createHdrTexture(device: GraphicsDevice, buffer: ArrayBuffer, name = 'hdr'): Texture {
  const { width, height, rgbe } = parseRadianceHdr(buffer);
  const tex = new Texture(device, {
    name,
    width,
    height,
    format: PIXELFORMAT_RGBA8,
    type: TEXTURETYPE_RGBE,
    projection: TEXTUREPROJECTION_EQUIRECT,
    mipmaps: false,
    // RGBE must not be filtered before decoding.
    minFilter: FILTER_NEAREST,
    magFilter: FILTER_NEAREST,
    addressU: ADDRESS_REPEAT,
    addressV: ADDRESS_CLAMP_TO_EDGE,
    levels: [rgbe],
  });
  return tex;
}
