// Validation of uploaded bot models (.glb, glTF 2.0 binary).
// Self-contained: the file must carry everything (no external URIs), and must stay within the limits.
import { createHash } from 'node:crypto';

export interface ModelLimits {
  maxBytes: number;
  maxTriangles: number;
  maxTexture: number;
  maxMaterials: number;
  maxExtent: number;
}

export interface ModelInfo {
  sha256: string;
  bytes: number;
  triangles: number;
  materials: number;
  textures: { width: number; height: number }[];
  extent: number;
  animations: string[];
}

export type ModelCheck = { ok: true; info: ModelInfo } | { ok: false; error: string };

const ALLOWED_EXTENSIONS = new Set([
  'KHR_materials_unlit', 'KHR_materials_emissive_strength', 'KHR_materials_ior', 'KHR_materials_specular',
  'KHR_materials_clearcoat', 'KHR_materials_sheen', 'KHR_materials_transmission', 'KHR_texture_transform',
  'KHR_mesh_quantization',
]);

interface Gltf {
  asset?: { version?: string };
  buffers?: { uri?: string; byteLength: number }[];
  bufferViews?: { buffer: number; byteOffset?: number; byteLength: number }[];
  accessors?: { count: number; min?: number[]; max?: number[] }[];
  meshes?: { primitives: { mode?: number; indices?: number; attributes: Record<string, number> }[] }[];
  nodes?: { mesh?: number }[];
  materials?: unknown[];
  images?: { uri?: string; bufferView?: number; mimeType?: string }[];
  animations?: { name?: string }[];
  extensionsUsed?: string[];
  extensionsRequired?: string[];
}

function imageSize(b: Buffer): { width: number; height: number } | null {
  // PNG: IHDR width/height at bytes 16..23
  if (b.length > 24 && b.readUInt32BE(0) === 0x89504e47) return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  // JPEG: walk the markers to a SOFn
  if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) return null;
      const marker = b[i + 1];
      const len = b.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
      }
      i += 2 + len;
    }
  }
  return null;
}

export function checkGlb(buf: Buffer, lim: ModelLimits): ModelCheck {
  const fail = (error: string): ModelCheck => ({ ok: false, error });
  if (buf.length > lim.maxBytes) return fail(`file is ${buf.length} bytes; the limit is ${lim.maxBytes}`);
  if (buf.length < 20 || buf.readUInt32LE(0) !== 0x46546c67) return fail('not a .glb file (magic "glTF" missing)');
  if (buf.readUInt32LE(4) !== 2) return fail('only glTF 2.0 is supported');
  if (buf.readUInt32LE(8) !== buf.length) return fail('glb header length does not match the file size');

  let off = 12;
  let json: Gltf | null = null;
  let bin: Buffer | null = null;
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32LE(off);
    const type = buf.readUInt32LE(off + 4);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (data.length !== len) return fail('truncated chunk');
    if (type === 0x4e4f534a && !json) {
      try { json = JSON.parse(data.toString('utf8')); } catch { return fail('JSON chunk is not valid JSON'); }
    } else if (type === 0x004e4942 && !bin) bin = data;
    off += 8 + len;
  }
  if (!json) return fail('missing JSON chunk');
  if (json.asset?.version !== '2.0') return fail('asset.version must be "2.0"');

  for (const b of json.buffers ?? []) if (b.uri !== undefined) return fail('external buffers are not allowed: everything must be inside the .glb');
  for (const im of json.images ?? []) if (im.uri !== undefined) return fail('external or data-URI images are not allowed: embed images in the .glb binary chunk');
  for (const e of [...(json.extensionsUsed ?? []), ...(json.extensionsRequired ?? [])]) {
    if (!ALLOWED_EXTENSIONS.has(e)) return fail(`extension ${e} is not allowed`);
  }

  const materials = json.materials?.length ?? 0;
  if (materials > lim.maxMaterials) return fail(`${materials} materials; the limit is ${lim.maxMaterials}`);

  const acc = json.accessors ?? [];
  const meshTris = (json.meshes ?? []).map((m) =>
    m.primitives.reduce((sum, p) => {
      const mode = p.mode ?? 4;
      const n = p.indices !== undefined ? acc[p.indices]?.count ?? 0 : acc[p.attributes.POSITION]?.count ?? 0;
      return sum + (mode === 4 ? Math.floor(n / 3) : mode === 5 || mode === 6 ? Math.max(0, n - 2) : 0);
    }, 0),
  );
  const uses = new Array(meshTris.length).fill(0);
  for (const n of json.nodes ?? []) if (n.mesh !== undefined && n.mesh < uses.length) uses[n.mesh]++;
  const triangles = meshTris.reduce((a, t, i) => a + t * Math.max(1, uses[i]), 0);
  if (triangles > lim.maxTriangles) return fail(`${triangles} triangles; the limit is ${lim.maxTriangles}`);
  if (triangles === 0) return fail('the model has no triangles');

  let extent = 0;
  for (const m of json.meshes ?? []) {
    for (const p of m.primitives) {
      const a = acc[p.attributes.POSITION];
      if (!a?.min || !a?.max) return fail('POSITION accessors must have min and max');
      for (let i = 0; i < 3; i++) extent = Math.max(extent, a.max[i] - a.min[i]);
    }
  }
  if (extent > lim.maxExtent) return fail(`model is ${extent.toFixed(2)} m on its longest side; the limit is ${lim.maxExtent} m (it is rescaled to the seat anyway)`);

  const textures: { width: number; height: number }[] = [];
  for (const im of json.images ?? []) {
    const bv = im.bufferView !== undefined ? json.bufferViews?.[im.bufferView] : undefined;
    if (!bv || !bin) return fail('image without a bufferView');
    const bytes = bin.subarray(bv.byteOffset ?? 0, (bv.byteOffset ?? 0) + bv.byteLength);
    const size = imageSize(bytes);
    if (!size) return fail('images must be PNG or JPEG');
    if (size.width > lim.maxTexture || size.height > lim.maxTexture) return fail(`texture ${size.width}x${size.height} is larger than ${lim.maxTexture}x${lim.maxTexture}`);
    textures.push(size);
  }

  return {
    ok: true,
    info: {
      sha256: createHash('sha256').update(buf).digest('hex'),
      bytes: buf.length, triangles, materials, textures, extent,
      animations: (json.animations ?? []).map((a) => a.name ?? ''),
    },
  };
}
