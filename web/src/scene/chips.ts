import * as THREE from 'three';
import { chipMaterials, DENOMS } from './textures';

const CHIP_H = 0.016;
const chipGeo = new THREE.CylinderGeometry(0.055, 0.055, CHIP_H, 24);
const COLUMN_OFFSETS: [number, number][] = [
  [0, 0], [0.118, 0], [-0.118, 0], [0.059, 0.1], [-0.059, 0.1], [0.059, -0.1], [-0.059, -0.1], [0.177, 0.1], [-0.177, 0.1],
];
const MAX_PER_COLUMN = 10;

/** A pile of chips for an amount, origin at the base centre. */
export function makeChipPile(amount: number): THREE.Group {
  const g = new THREE.Group();
  const chips: number[] = [];
  let rest = Math.max(0, Math.round(amount));
  for (const d of DENOMS) {
    while (rest >= d && chips.length < COLUMN_OFFSETS.length * MAX_PER_COLUMN) {
      chips.push(d);
      rest -= d;
    }
  }
  // group by denomination into columns
  const cols: number[][] = [];
  for (const d of DENOMS) {
    const same = chips.filter((c) => c === d);
    for (let i = 0; i < same.length; i += MAX_PER_COLUMN) cols.push(same.slice(i, i + MAX_PER_COLUMN));
  }
  cols.slice(0, COLUMN_OFFSETS.length).forEach((col, ci) => {
    const [ox, oz] = COLUMN_OFFSETS[ci];
    col.forEach((d, i) => {
      const m = new THREE.Mesh(chipGeo, chipMaterials(d));
      m.position.set(ox + (Math.random() - 0.5) * 0.006, CHIP_H / 2 + i * CHIP_H, oz + (Math.random() - 0.5) * 0.006);
      m.rotation.y = Math.random() * Math.PI;
      m.castShadow = true;
      m.receiveShadow = true;
      g.add(m);
    });
  });
  return g;
}
