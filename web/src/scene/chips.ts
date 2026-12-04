import * as THREE from 'three';
import { chipMaterials, DENOMS } from './textures';

/** chips are drawn twice their real size so bets read clearly from the camera */
const SIZE = 2;
const CHIP_H = 0.016 * SIZE;
const chipGeo = new THREE.CylinderGeometry(0.055 * SIZE, 0.055 * SIZE, CHIP_H, 24);
const COLUMN_OFFSETS = ([
  [0, 0], [0.118, 0], [-0.118, 0], [0.059, 0.1], [-0.059, 0.1], [0.059, -0.1], [-0.059, -0.1], [0.177, 0.1], [-0.177, 0.1],
] as [number, number][]).map(([x, z]) => [x * SIZE, z * SIZE] as [number, number]);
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
      m.position.set(ox + (Math.random() - 0.5) * 0.006 * SIZE, CHIP_H / 2 + i * CHIP_H, oz + (Math.random() - 0.5) * 0.006 * SIZE);
      m.rotation.y = Math.random() * Math.PI;
      m.castShadow = true;
      m.receiveShadow = true;
      g.add(m);
    });
  });
  return g;
}
