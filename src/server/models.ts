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
  bufferViews?: { buffer: number; byteOffset?: number; byteLength: number; byteStride?: number }[];
  accessors?: { count: number; type?: string; componentType?: number; byteOffset?: number; bufferView?: number; sparse?: unknown; min?: number[]; max?: number[] }[];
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

const PARTS: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };
const BYTES: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
/** pictures in one model: more than its materials could use */
const MAX_IMAGES = 40;
/** bytes a browser would fill with zeros for accessors that carry no data */
const MAX_EMPTY = 16 * 1024 * 1024;

/** a file that is not even shaped like a model is refused like any other, never an error of the server */
export function checkGlb(buf: Buffer, lim: ModelLimits): ModelCheck {
  try { return check(buf, lim); } catch { return { ok: false, error: 'the file is damaged: its description does not make sense' }; }
}

function check(buf: Buffer, lim: ModelLimits): ModelCheck {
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
  // Every list of numbers must really be in the file. A browser makes room for whatever count is
  // written here, so a tiny file could otherwise ask every spectator for gigabytes.
  let empty = 0;
  for (const a of acc) {
    const v = a.bufferView === undefined ? undefined : json.bufferViews?.[a.bufferView];
    const item = (PARTS[a.type ?? ''] ?? 0) * (BYTES[a.componentType ?? 0] ?? 0);
    if (!Number.isInteger(a.count) || a.count < 1 || !item) return fail('an accessor has no valid count or type');
    if (a.sparse !== undefined && !((a.sparse as { count?: number } | null)?.count! <= a.count)) return fail('a sparse accessor has no valid count');
    // (allowed without data of its own, e.g. shape keys: zeros, but not many of them)
    if (a.bufferView === undefined) {
      empty += a.count * item;
      if (empty > MAX_EMPTY) return fail('too much geometry without data');
      continue;
    }
    if (!v || !bin || !Number.isInteger(v.byteLength) || v.byteLength < 0 || (v.byteOffset ?? 0) < 0 || (v.byteOffset ?? 0) + v.byteLength > bin.length) return fail('an accessor points outside the file');
    const stride = v.byteStride ?? item;
    if ((a.byteOffset ?? 0) < 0 || stride < 1 || (a.byteOffset ?? 0) + stride * (a.count - 1) + item > v.byteLength) return fail('an accessor points outside the file');
  }
  if ((json.images?.length ?? 0) > MAX_IMAGES) return fail(`${json.images!.length} images; the limit is ${MAX_IMAGES}`);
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
      if (a && a.count > lim.maxTriangles * 3) return fail(`${a.count} points; the limit is ${lim.maxTriangles * 3}`);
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
