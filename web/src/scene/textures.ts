import * as THREE from 'three';

const SUIT_GLYPH: Record<string, string> = { s: '♠', h: '♥', d: '♦', c: '♣' };
export const suitGlyph = (s: string) => SUIT_GLYPH[s] ?? '?';
export const rankLabel = (r: string) => (r === 'T' ? '10' : r);
export const isRed = (s: string) => s === 'h' || s === 'd';

function canvas(w: number, h: number) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return [c, c.getContext('2d')!] as const;
}

function tex(c: HTMLCanvasElement) {
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8;
  return t;
}

const faceCache = new Map<string, THREE.MeshStandardMaterial>();
export function cardFaceMaterial(card: string): THREE.MeshStandardMaterial {
  let m = faceCache.get(card);
  if (m) return m;
  const [c, ctx] = canvas(256, 360);
  ctx.fillStyle = '#fbfaf5';
  ctx.beginPath();
  ctx.roundRect(0, 0, 256, 360, 22);
  ctx.fill();
  ctx.strokeStyle = '#c9c4b5';
  ctx.lineWidth = 4;
  ctx.stroke();
  const color = isRed(card[1]) ? '#c62828' : '#16181d';
  const rank = rankLabel(card[0]);
  const suit = suitGlyph(card[1]);
  ctx.fillStyle = color;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const corner = () => {
    ctx.font = 'bold 72px Georgia, "DejaVu Serif", serif';
    ctx.fillText(rank, 52, 56);
    ctx.font = '58px "DejaVu Sans", sans-serif';
    ctx.fillText(suit, 52, 118);
  };
  corner();
  ctx.save();
  ctx.translate(256, 360);
  ctx.rotate(Math.PI);
  corner();
  ctx.restore();
  ctx.font = '170px "DejaVu Sans", sans-serif';
  ctx.fillText(suit, 140, 200);
  m = new THREE.MeshStandardMaterial({ map: tex(c), roughness: 0.55 });
  faceCache.set(card, m);
  return m;
}

let backMat: THREE.MeshStandardMaterial | undefined;
export function cardBackMaterial() {
  if (backMat) return backMat;
  const [c, ctx] = canvas(256, 360);
  ctx.fillStyle = '#f4f1ea';
  ctx.beginPath();
  ctx.roundRect(0, 0, 256, 360, 22);
  ctx.fill();
  ctx.fillStyle = '#1b2a5e';
  ctx.beginPath();
  ctx.roundRect(16, 16, 224, 328, 14);
  ctx.fill();
  ctx.strokeStyle = 'rgba(255,215,140,0.35)';
  ctx.lineWidth = 3;
  for (let i = -360; i < 360; i += 22) {
    ctx.beginPath(); ctx.moveTo(16 + i, 16); ctx.lineTo(16 + i + 328, 344); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(240 - i, 16); ctx.lineTo(240 - i - 328, 344); ctx.stroke();
  }
  ctx.fillStyle = '#1b2a5e';
  ctx.beginPath();
  ctx.ellipse(128, 180, 62, 40, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = '#e8c66a';
  ctx.lineWidth = 4;
  ctx.stroke();
  ctx.fillStyle = '#e8c66a';
  ctx.font = 'bold 40px Georgia, serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('P4AI', 128, 182);
  backMat = new THREE.MeshStandardMaterial({ map: tex(c), roughness: 0.6 });
  return backMat;
}

export const cardEdgeMaterial = new THREE.MeshStandardMaterial({ color: 0xf2efe6, roughness: 0.7 });

export const FLAGS: Record<string, string[]> = {
  rainbow: ['#e40303', '#ff8c00', '#ffed00', '#008026', '#004cff', '#732982'],
  lesbian: ['#d52d00', '#ff9a56', '#ffffff', '#d362a4', '#a30262'],
  gay: ['#078d70', '#26ceaa', '#98e8c1', '#ffffff', '#7bade2', '#5049cc', '#3d1a78'],
};

const flagCache = new Map<string, THREE.MeshStandardMaterial>();
export function flagMaterial(name: string, vertical = false) {
  const key = name + vertical;
  let m = flagCache.get(key);
  if (m) return m;
  const stripes = FLAGS[name];
  const [c, ctx] = canvas(64, 64);
  stripes.forEach((col, i) => {
    ctx.fillStyle = col;
    const a = (i * 64) / stripes.length;
    const b = ((i + 1) * 64) / stripes.length + 1;
    if (vertical) ctx.fillRect(a, 0, b - a, 64);
    else ctx.fillRect(0, a, 64, b - a);
  });
  m = new THREE.MeshStandardMaterial({ map: tex(c), roughness: 0.8, flatShading: true });
  flagCache.set(key, m);
  return m;
}

const plaidCache = new Map<number, THREE.MeshStandardMaterial>();
export function plaidMaterial(color: number) {
  const have = plaidCache.get(color);
  if (have) return have;
  const [c, ctx] = canvas(64, 64);
  const base = new THREE.Color(color);
  ctx.fillStyle = '#' + base.getHexString();
  ctx.fillRect(0, 0, 64, 64);
  ctx.fillStyle = 'rgba(0,0,0,0.35)';
  for (let i = 0; i < 64; i += 16) { ctx.fillRect(i, 0, 6, 64); ctx.fillRect(0, i, 64, 6); }
  ctx.fillStyle = 'rgba(255,255,255,0.18)';
  for (let i = 8; i < 64; i += 16) { ctx.fillRect(i, 0, 2, 64); ctx.fillRect(0, i, 64, 2); }
  const t = tex(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(2, 2);
  t.magFilter = THREE.NearestFilter;
  const m = new THREE.MeshStandardMaterial({ map: t, roughness: 0.9, flatShading: true });
  plaidCache.set(color, m);
  return m;
}

export function dealerButtonMaterials() {
  const [c, ctx] = canvas(128, 128);
  ctx.fillStyle = '#f7f5ee';
  ctx.fillRect(0, 0, 128, 128);
  ctx.strokeStyle = '#222';
  ctx.lineWidth = 6;
  ctx.beginPath(); ctx.arc(64, 64, 52, 0, Math.PI * 2); ctx.stroke();
  ctx.fillStyle = '#16181d';
  ctx.font = 'bold 64px Georgia, serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('D', 64, 68);
  const top = new THREE.MeshStandardMaterial({ map: tex(c), roughness: 0.4 });
  const side = new THREE.MeshStandardMaterial({ color: 0xe8e4d8, roughness: 0.4 });
  return [side, top, side];
}

export function feltTexture() {
  const [c, ctx] = canvas(1024, 576);
  const g = ctx.createRadialGradient(512, 288, 40, 512, 288, 560);
  g.addColorStop(0, '#156240');
  g.addColorStop(1, '#0b3f27');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 1024, 576);
  const img = ctx.getImageData(0, 0, 1024, 576);
  for (let i = 0; i < img.data.length; i += 4) {
    const n = (Math.random() - 0.5) * 14;
    img.data[i] += n; img.data[i + 1] += n; img.data[i + 2] += n;
  }
  ctx.putImageData(img, 0, 0);
  ctx.strokeStyle = 'rgba(232,198,106,0.35)';
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.ellipse(512, 288, 430, 225, 0, 0, Math.PI * 2);
  ctx.stroke();
  ctx.fillStyle = 'rgba(232,198,106,0.16)';
  ctx.font = 'bold 54px Georgia, serif';
  ctx.textAlign = 'center';
  ctx.fillText('POKER4AI', 512, 440);
  ctx.font = '22px Georgia, serif';
  ctx.fillText('NO LIMIT TEXAS HOLD’EM', 512, 474);
  return tex(c);
}

const CHIP_DENOMS: [number, string][] = [
  [1000, '#d9a521'], [500, '#6f3aa0'], [100, '#1d1f24'], [25, '#2e7d32'], [5, '#c62828'], [1, '#eceae4'],
];
export const DENOMS = CHIP_DENOMS.map(([v]) => v);

const chipCache = new Map<number, THREE.Material[]>();
export function chipMaterials(denom: number): THREE.Material[] {
  let m = chipCache.get(denom);
  if (m) return m;
  const col = CHIP_DENOMS.find(([v]) => v === denom)![1];
  const stripe = denom === 1 ? '#3a6fd1' : '#f4f1ea';
  const [cs, sctx] = canvas(128, 16);
  sctx.fillStyle = col; sctx.fillRect(0, 0, 128, 16);
  sctx.fillStyle = stripe;
  for (let i = 0; i < 8; i++) sctx.fillRect(i * 16 + 4, 0, 8, 16);
  const [ct, tctx] = canvas(64, 64);
  tctx.fillStyle = col; tctx.fillRect(0, 0, 64, 64);
  tctx.strokeStyle = stripe; tctx.lineWidth = 6; tctx.setLineDash([8, 6]);
  tctx.beginPath(); tctx.arc(32, 32, 26, 0, Math.PI * 2); tctx.stroke();
  tctx.setLineDash([]);
  tctx.fillStyle = 'rgba(255,255,255,0.18)';
  tctx.beginPath(); tctx.arc(32, 32, 15, 0, Math.PI * 2); tctx.fill();
  const side = new THREE.MeshStandardMaterial({ map: tex(cs), roughness: 0.45 });
  const top = new THREE.MeshStandardMaterial({ map: tex(ct), roughness: 0.45 });
  m = [side, top, top];
  chipCache.set(denom, m);
  return m;
}
