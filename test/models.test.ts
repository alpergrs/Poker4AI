import { describe, expect, it } from 'vitest';
import { checkGlb } from '../src/server/models';
import { makeGlb } from './glb';

const LIM = { maxBytes: 5 * 1024 * 1024, maxTriangles: 100, maxTexture: 1024, maxMaterials: 2, maxExtent: 3 };

describe('checkGlb', () => {
  it('accepts a small valid model', () => {
    const r = checkGlb(makeGlb({ triangles: 10, png: { w: 512, h: 512 } }), LIM);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.info).toMatchObject({ triangles: 10, materials: 1, extent: 1, textures: [{ width: 512, height: 512 }] });
  });
  it('rejects over the limits', () => {
    expect(checkGlb(makeGlb({ triangles: 101 }), LIM)).toMatchObject({ ok: false, error: expect.stringContaining('triangles') });
    expect(checkGlb(makeGlb({ size: 4 }), LIM)).toMatchObject({ ok: false, error: expect.stringContaining('longest side') });
    expect(checkGlb(makeGlb({ png: { w: 2048, h: 64 } }), LIM)).toMatchObject({ ok: false, error: expect.stringContaining('texture') });
    expect(checkGlb(makeGlb({ json: { materials: [{}, {}, {}] } }), LIM)).toMatchObject({ ok: false, error: expect.stringContaining('materials') });
    expect(checkGlb(makeGlb(), { ...LIM, maxBytes: 100 })).toMatchObject({ ok: false });
  });
  it('rejects external references, unknown extensions and non-glb', () => {
    expect(checkGlb(makeGlb({ json: { buffers: [{ uri: 'http://x/y.bin', byteLength: 36 }] } }), LIM).ok).toBe(false);
    expect(checkGlb(makeGlb({ json: { extensionsUsed: ['EXT_evil'] } }), LIM).ok).toBe(false);
    expect(checkGlb(Buffer.from('hello world, not a model'), LIM).ok).toBe(false);
  });
});
