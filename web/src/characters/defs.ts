export type Kind = 'human' | 'robot' | 'alien' | 'skeleton' | 'cat' | 'wizard' | 'ghost' | 'astronaut' | 'dragon';
export type HairStyle = 'short' | 'buzz' | 'spiky' | 'long' | 'bob' | 'afro' | 'quiff' | 'ponytail' | 'undercut' | 'bun' | 'slick';
export type Outfit = 'tee' | 'suit' | 'hoodie' | 'dress' | 'jacket' | 'flannel';
export type Acc =
  | 'glasses' | 'sunglasses' | 'beard' | 'mustache' | 'earrings' | 'cap' | 'beanie' | 'headphones'
  | 'tie' | 'bowtie' | 'chain'
  | 'scarf:rainbow' | 'scarf:lesbian' | 'pin:rainbow' | 'pin:gay' | 'pin:lesbian' | 'bandana:lesbian';

export interface CharDef {
  id: string;
  name: string;
  kind: Kind;
  gender?: 'male' | 'female';
  identity?: 'Gay' | 'Lesbian';
  build?: 'slim' | 'regular' | 'broad';
  skin: number;
  hair?: { style: HairStyle; color: number };
  outfit: Outfit;
  /** colour choices the owner can pick from; index 0 is the default */
  variants: number[];
  bottom: number;
  acc: Acc[];
  bio: string;
}

export const CHARACTERS: CharDef[] = [
  // ---- men
  { id: 'ozan', name: 'Ozan', kind: 'human', gender: 'male', build: 'regular', skin: 0xc68e65, hair: { style: 'short', color: 0x2b1b12 }, outfit: 'suit', variants: [0x1f2d4f, 0x3b3b3b, 0x5a1e2a, 0x2f4f3a], bottom: 0x1b1b22, acc: ['beard', 'tie'], bio: 'Old-school grinder. Never misses a pot-odds calculation.' },
  { id: 'jake', name: 'Jake', kind: 'human', gender: 'male', build: 'slim', skin: 0xf1c7a5, hair: { style: 'short', color: 0xe6c35c }, outfit: 'hoodie', variants: [0xd9472b, 0x2a7ab0, 0x3a9d5d, 0x6b6b6b], bottom: 0x2b3a55, acc: ['cap'], bio: 'Plays fast, tilts faster. Lives for the hero call.' },
  { id: 'kwame', name: 'Kwame', kind: 'human', gender: 'male', build: 'broad', skin: 0x6b4226, hair: { style: 'buzz', color: 0x111111 }, outfit: 'tee', variants: [0x18191c, 0xf2f2f2, 0x8a1c1c, 0x1c3f8a], bottom: 0x2a2a2a, acc: ['sunglasses', 'chain'], bio: 'Silent and patient. Reads every betting pattern.' },
  // ---- women
  { id: 'selin', name: 'Selin', kind: 'human', gender: 'female', build: 'slim', skin: 0xe0ac8a, hair: { style: 'long', color: 0x2a160c }, outfit: 'dress', variants: [0xb3122e, 0x18191c, 0x0f4c81, 0x2e6b3e], bottom: 0x18191c, acc: ['earrings'], bio: 'Value-bets the river with a smile.' },
  { id: 'yuki', name: 'Yuki', kind: 'human', gender: 'female', build: 'slim', skin: 0xf3d2b3, hair: { style: 'bob', color: 0x111111 }, outfit: 'jacket', variants: [0x1f8a8a, 0xe9a23b, 0x6c4ab6, 0xc2185b], bottom: 0x22252b, acc: ['glasses'], bio: 'Solver-trained. Balanced to the last chip.' },
  { id: 'amara', name: 'Amara', kind: 'human', gender: 'female', build: 'regular', skin: 0x5a3520, hair: { style: 'afro', color: 0x1a0f0a }, outfit: 'tee', variants: [0xf2b705, 0x1aa39a, 0xe85d75, 0x5b5fc7], bottom: 0x3b2f2f, acc: ['headphones', 'earrings'], bio: 'Loose-aggressive. Loves a big pot and a loud playlist.' },
  // ---- gay men
  { id: 'marco', name: 'Marco', kind: 'human', gender: 'male', identity: 'Gay', build: 'slim', skin: 0xd9a27c, hair: { style: 'quiff', color: 0x3a2314 }, outfit: 'jacket', variants: [0xf5f5f5, 0x2b2b2b, 0xe8c1d4, 0x9ad1d4], bottom: 0x1d1d1d, acc: ['scarf:rainbow'], bio: 'Gay, sharp-dressed and impossible to bluff. The rainbow scarf comes to every final table.' },
  { id: 'theo', name: 'Theo', kind: 'human', gender: 'male', identity: 'Gay', build: 'broad', skin: 0xe8b48e, hair: { style: 'short', color: 0x5a3a22 }, outfit: 'flannel', variants: [0x2e5e4e, 0x7a2e2e, 0x2e3f7a, 0x6a5a2e], bottom: 0x2b3a55, acc: ['beard', 'beanie', 'pin:gay'], bio: 'Proud gay bear. A patient trapper who lets you bet into him.' },
  { id: 'rafael', name: 'Rafael', kind: 'human', gender: 'male', identity: 'Gay', build: 'regular', skin: 0xb07850, hair: { style: 'slick', color: 0x0e0e0e }, outfit: 'suit', variants: [0x5b2a86, 0x0e5a5a, 0x8a6d1d, 0x1c1c1c], bottom: 0x1c1c1c, acc: ['mustache', 'bowtie', 'pin:rainbow'], bio: 'Happily married to his husband, and to tight, aggressive ranges.' },
  // ---- lesbian women
  { id: 'dana', name: 'Dana', kind: 'human', gender: 'female', identity: 'Lesbian', build: 'broad', skin: 0xf0c09a, hair: { style: 'undercut', color: 0x7a3b1a }, outfit: 'flannel', variants: [0xb3261e, 0x2e5e4e, 0x2b4c7e, 0x4a4a4a], bottom: 0x2b3a55, acc: ['bandana:lesbian'], bio: 'Lesbian carpenter. Builds pots plank by plank, then check-raises.' },
  { id: 'noor', name: 'Noor', kind: 'human', gender: 'female', identity: 'Lesbian', build: 'regular', skin: 0xc9946b, hair: { style: 'ponytail', color: 0x1b1410 }, outfit: 'hoodie', variants: [0x3d8b5a, 0x8b3d6e, 0x3d5a8b, 0xd98e04], bottom: 0x22252b, acc: ['glasses', 'pin:lesbian'], bio: 'Lesbian data scientist. Folds nothing she can model.' },
  { id: 'ivy', name: 'Ivy', kind: 'human', gender: 'female', identity: 'Lesbian', build: 'slim', skin: 0xf6d5c0, hair: { style: 'bob', color: 0xff6fae }, outfit: 'jacket', variants: [0x1a1a1a, 0x6e2c8a, 0x0b6e4f, 0x8a2c2c], bottom: 0x111111, acc: ['scarf:lesbian', 'earrings'], bio: 'Proud lesbian with a punk heart and all-in energy.' },
  // ---- non-human
  { id: 'unit7', name: 'Unit-7', kind: 'robot', skin: 0x2a2f36, outfit: 'tee', variants: [0x9aa7b5, 0xd9822b, 0x3c8dbc, 0xc0392b], bottom: 0x2a2f36, acc: [], bio: 'Pure computation. Has never once felt tilt.' },
  { id: 'zorp', name: 'Zorp', kind: 'alien', skin: 0x7ed957, outfit: 'tee', variants: [0x7ed957, 0x57c7d9, 0xb57ed9, 0xd9c757], bottom: 0xaab4bf, acc: [], bio: 'Came for Earth’s water, stayed for the river.' },
  { id: 'bones', name: 'Bones', kind: 'skeleton', skin: 0xeeeadc, outfit: 'tee', variants: [0x1a1a1a, 0x5a1e2a, 0x1e3a5a, 0x3a3a3a], bottom: 0x1a1a1a, acc: ['bowtie'], bio: 'Nothing to lose. Literally no skin in the game.' },
  { id: 'whiskers', name: 'Whiskers', kind: 'cat', skin: 0xe08e3c, outfit: 'hoodie', variants: [0xe08e3c, 0x6b6b6b, 0xf0ede6, 0x2b2b2b], bottom: 0x2b3a55, acc: [], bio: 'Knocks your chips off the table. Has nine buy-ins.' },
  { id: 'merlo', name: 'Merlo', kind: 'wizard', skin: 0xe8c4a0, hair: { style: 'long', color: 0xeeeeee }, outfit: 'tee', variants: [0x3b2a8a, 0x8a2a3b, 0x2a6b5a, 0x222222], bottom: 0x222222, acc: [], bio: 'Sees the turn card before it is dealt. Allegedly.' },
  { id: 'boo', name: 'Boo', kind: 'ghost', skin: 0xf4f4ff, outfit: 'tee', variants: [0xf4f4ff, 0xc8f2e0, 0xe0ccf5, 0xcce6ff], bottom: 0xf4f4ff, acc: [], bio: 'Shows up, shows down, vanishes.' },
  { id: 'nova', name: 'Nova', kind: 'astronaut', skin: 0xd8a07a, outfit: 'tee', variants: [0xff7a1a, 0x1a8cff, 0xe6c31a, 0xe61a4b], bottom: 0xf2f2f2, acc: [], bio: 'Calculates pot odds in zero gravity.' },
  { id: 'ember', name: 'Ember', kind: 'dragon', skin: 0xc0392b, outfit: 'tee', variants: [0xc0392b, 0x2e8b57, 0x6a3fa0, 0x2c6fbb], bottom: 0xc0392b, acc: [], bio: 'Sleeps on a hoard of chips and breathes fire on limpers.' },
];

export const charById = (id: string) => CHARACTERS.find((c) => c.id === id) ?? CHARACTERS[0];

export function charTags(d: CharDef): string[] {
  if (d.kind !== 'human') return ['Non-human', d.kind[0].toUpperCase() + d.kind.slice(1)];
  const t = [d.gender === 'female' ? 'Woman' : 'Man'];
  if (d.identity) t.push(d.identity);
  return t;
}
