// Builds tiny .glb files for tests.
export function makeGlb(opts: { triangles?: number; size?: number; json?: Record<string, unknown>; png?: { w: number; h: number } } = {}) {
  const tris = opts.triangles ?? 1;
  const s = opts.size ?? 1;
  const pos = new Float32Array(tris * 9);
  for (let i = 0; i < tris; i++) pos.set([0, 0, 0, s, 0, 0, 0, s, 0], i * 9);
  let bin = Buffer.from(pos.buffer);
  const gltf: Record<string, unknown> = {
    asset: { version: '2.0' },
    buffers: [{ byteLength: 0 }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: pos.byteLength }],
    accessors: [{ bufferView: 0, componentType: 5126, count: tris * 3, type: 'VEC3', min: [0, 0, 0], max: [s, s, 0] }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    nodes: [{ mesh: 0 }],
    scenes: [{ nodes: [0] }],
    materials: [{}],
    ...opts.json,
  };
  if (opts.png) {
    const png = Buffer.alloc(33);
    png.writeUInt32BE(0x89504e47, 0);
    png.writeUInt32BE(opts.png.w, 16);
    png.writeUInt32BE(opts.png.h, 20);
    (gltf.bufferViews as object[]).push({ buffer: 0, byteOffset: bin.length, byteLength: png.length });
    gltf.images = [{ bufferView: 1, mimeType: 'image/png' }];
    bin = Buffer.concat([bin, png]);
  }
  while (bin.length % 4) bin = Buffer.concat([bin, Buffer.from([0])]);
  (gltf.buffers as { byteLength: number }[])[0].byteLength = bin.length;
  let json = Buffer.from(JSON.stringify(gltf));
  while (json.length % 4) json = Buffer.concat([json, Buffer.from(' ')]);
  const head = Buffer.alloc(12);
  const total = 12 + 8 + json.length + 8 + bin.length;
  head.writeUInt32LE(0x46546c67, 0);
  head.writeUInt32LE(2, 4);
  head.writeUInt32LE(total, 8);
  const ch = (len: number, type: number) => { const b = Buffer.alloc(8); b.writeUInt32LE(len, 0); b.writeUInt32LE(type, 4); return b; };
  return Buffer.concat([head, ch(json.length, 0x4e4f534a), json, ch(bin.length, 0x004e4942), bin]);
}
