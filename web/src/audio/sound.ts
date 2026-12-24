// Table sounds: effects synthesized with Web Audio (no files to download), and spoken calls with the
// browser's own speech voices. Every character belongs to a voice group (female, male, others,
// fantasy) that can be turned on or off on its own; fantasy and "others" characters also get a
// little signature effect (a roar, a meow, a radio beep...) before they speak.

export type VoiceGroup = 'female' | 'male' | 'others' | 'fantasy';
export const VOICE_GROUPS: { id: VoiceGroup; label: string }[] = [
  { id: 'female', label: 'Female voices' },
  { id: 'male', label: 'Male voices' },
  { id: 'others', label: 'Other voices (robot, alien, astronaut)' },
  { id: 'fantasy', label: 'Fantasy voices (wizard, dragon, ghost...)' },
];

export type Call = 'check' | 'call' | 'bet' | 'raise' | 'allin' | 'fold' | 'win';
type Tag = 'radio' | 'beep' | 'warble' | 'rattle' | 'meow' | 'sparkle' | 'whoo' | 'roar';

interface VoiceDef {
  group: VoiceGroup;
  /** which kind of speech voice to look for */
  sex: 'female' | 'male';
  pitch: number;
  rate: number;
  tag?: Tag;
}

/** one voice per built-in character; custom 3D models speak with their fallback character's voice */
const VOICES: Record<string, VoiceDef> = {
  ozan: { group: 'male', sex: 'male', pitch: 0.85, rate: 0.95 },
  jake: { group: 'male', sex: 'male', pitch: 1.15, rate: 1.15 },
  kwame: { group: 'male', sex: 'male', pitch: 0.7, rate: 0.9 },
  marco: { group: 'male', sex: 'male', pitch: 1.1, rate: 1.05 },
  theo: { group: 'male', sex: 'male', pitch: 0.75, rate: 0.95 },
  rafael: { group: 'male', sex: 'male', pitch: 0.95, rate: 1.0 },
  selin: { group: 'female', sex: 'female', pitch: 1.1, rate: 1.0 },
  yuki: { group: 'female', sex: 'female', pitch: 1.25, rate: 1.05 },
  amara: { group: 'female', sex: 'female', pitch: 0.95, rate: 1.1 },
  dana: { group: 'female', sex: 'female', pitch: 0.85, rate: 0.95 },
  noor: { group: 'female', sex: 'female', pitch: 1.05, rate: 1.0 },
  ivy: { group: 'female', sex: 'female', pitch: 1.3, rate: 1.15 },
  unit7: { group: 'others', sex: 'male', pitch: 0.1, rate: 0.85, tag: 'beep' },
  zorp: { group: 'others', sex: 'male', pitch: 2, rate: 1.4, tag: 'warble' },
  nova: { group: 'others', sex: 'female', pitch: 1.0, rate: 1.05, tag: 'radio' },
  bones: { group: 'fantasy', sex: 'male', pitch: 0.3, rate: 0.8, tag: 'rattle' },
  whiskers: { group: 'fantasy', sex: 'female', pitch: 1.9, rate: 1.2, tag: 'meow' },
  merlo: { group: 'fantasy', sex: 'male', pitch: 0.55, rate: 0.8, tag: 'sparkle' },
  boo: { group: 'fantasy', sex: 'female', pitch: 1.6, rate: 0.7, tag: 'whoo' },
  ember: { group: 'fantasy', sex: 'male', pitch: 0.1, rate: 0.75, tag: 'roar' },
};
export const voiceOf = (characterId: string): VoiceDef => VOICES[characterId] ?? VOICES.ozan;

/** characters that knock on the table to check; everybody else says "Check" */
const KNOCKERS = new Set(['ozan', 'kwame', 'yuki', 'theo', 'dana', 'noor', 'unit7', 'bones', 'merlo', 'ember']);

const LINES: Record<Call, string[]> = {
  check: ['Check.', 'Check.', 'Check it.'],
  call: ['Call.', 'I call.', 'Call.'],
  bet: ['Bet.', 'I bet.'],
  raise: ['Raise!', 'I raise.', 'Raise it up!'],
  allin: ['All in!', "I'm all in!"],
  fold: ['Fold.', 'I fold.'],
  win: ['Ship it!', 'Thank you!', 'Mine!'],
};

// ---------------------------------------------------------------- settings
export interface SoundSettings {
  on: boolean;
  effects: boolean;
  volume: number;
  groups: Record<VoiceGroup, boolean>;
}
const KEY = 'p4ai.sound';
const DEFAULTS: SoundSettings = { on: true, effects: true, volume: 0.7, groups: { female: true, male: true, others: true, fantasy: true } };

function load(): SoundSettings {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '');
    return { ...DEFAULTS, ...v, groups: { ...DEFAULTS.groups, ...(v?.groups ?? {}) } };
  } catch {
    return { ...DEFAULTS, groups: { ...DEFAULTS.groups } };
  }
}

// ---------------------------------------------------------------- engine
class Sound {
  settings = load();
  private ctx?: AudioContext;
  private out?: GainNode;
  private noiseBuf?: AudioBuffer;
  private voices: SpeechSynthesisVoice[] = [];
  /** browsers start audio only after the visitor has clicked or tapped the page */
  unlocked = false;
  onChange?: () => void;

  constructor() {
    if ('speechSynthesis' in window) {
      const pick = () => { this.voices = speechSynthesis.getVoices(); };
      pick();
      speechSynthesis.addEventListener?.('voiceschanged', pick);
    }
    // phones (iPhones above all) allow speech only after the page has spoken once during a tap,
    // and count the end of a tap, not its start: so a silent word is said on the first one
    const events = ['pointerdown', 'pointerup', 'touchend', 'click', 'keydown'];
    const unlock = (e: Event) => {
      this.unlocked = true;
      this.ensure();
      void this.ctx?.resume();
      if (e.type === 'pointerdown' && (e as PointerEvent).pointerType !== 'mouse') { this.onChange?.(); return; }
      if ('speechSynthesis' in window) {
        const u = new SpeechSynthesisUtterance(' ');
        u.volume = 0;
        speechSynthesis.speak(u);
      }
      for (const ev of events) window.removeEventListener(ev, unlock);
      this.onChange?.();
    };
    for (const ev of events) window.addEventListener(ev, unlock);
  }

  save() {
    try { localStorage.setItem(KEY, JSON.stringify(this.settings)); } catch { /* storage unavailable */ }
    if (this.out) this.out.gain.value = this.settings.volume;
    if (!this.settings.on && 'speechSynthesis' in window) speechSynthesis.cancel();
    this.onChange?.();
  }

  private get live() {
    return this.settings.on && this.unlocked && !document.hidden;
  }

  private ensure() {
    if (this.ctx) return this.ctx;
    const AC = window.AudioContext ?? (window as any).webkitAudioContext;
    if (!AC) return undefined;
    this.ctx = new AC();
    this.out = this.ctx.createGain();
    this.out.gain.value = this.settings.volume;
    this.out.connect(this.ctx.destination);
    const len = this.ctx.sampleRate;
    this.noiseBuf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
    const d = this.noiseBuf.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    return this.ctx;
  }

  // ---- building blocks
  private noise(t: number, dur: number, freq: number, q: number, gain: number, type: BiquadFilterType = 'bandpass', sweepTo?: number) {
    const ctx = this.ctx!;
    const src = ctx.createBufferSource();
    src.buffer = this.noiseBuf!;
    const f = ctx.createBiquadFilter();
    f.type = type;
    f.frequency.setValueAtTime(freq, t);
    if (sweepTo) f.frequency.exponentialRampToValueAtTime(sweepTo, t + dur);
    f.Q.value = q;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(gain, t + Math.min(0.01, dur / 4));
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(f).connect(g).connect(this.out!);
    src.start(t, Math.random() * 0.5, dur + 0.05);
  }

  private tone(t: number, dur: number, freq: number, gain: number, type: OscillatorType = 'sine', freqTo?: number) {
    const ctx = this.ctx!;
    const o = ctx.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(freq, t);
    if (freqTo) o.frequency.exponentialRampToValueAtTime(freqTo, t + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(gain, t + 0.005);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g).connect(this.out!);
    o.start(t);
    o.stop(t + dur + 0.02);
  }

  private clink(t: number, gain = 0.12) {
    const f = 2600 + Math.random() * 1800;
    this.tone(t, 0.09, f, gain, 'triangle');
    this.tone(t, 0.06, f * 1.51, gain * 0.5, 'sine');
    this.noise(t, 0.03, 6000, 1.5, gain * 0.6, 'highpass');
  }

  private knock(t: number) {
    this.tone(t, 0.12, 150, 0.5, 'sine', 70);
    this.noise(t, 0.05, 900, 2, 0.25, 'lowpass');
  }

  // ---- effects
  /** play a table effect, `delay` seconds from now */
  fx(name: 'shuffle' | 'deal' | 'check' | 'chips' | 'allin' | 'fold' | 'win' | 'timeout' | 'reveal' | 'turn' | 'hurry', delay = 0) {
    // your own turn is heard from another tab too: that is when it matters most
    const forYou = name === 'turn' || name === 'hurry';
    if (!(this.live || (forYou && this.settings.on && this.unlocked)) || !this.settings.effects || !this.ensure()) return;
    const t = this.ctx!.currentTime + delay;
    switch (name) {
      case 'shuffle': // two riffles, then the cards squared on the felt
        for (let r = 0; r < 2; r++) {
          const s = t + r * 0.55;
          for (let i = 0; i < 26; i++) this.noise(s + i * 0.016 + Math.random() * 0.006, 0.025, 3200 + Math.random() * 1500, 1.2, 0.12);
          this.noise(s + 0.46, 0.06, 700, 1, 0.22, 'lowpass');
        }
        break;
      case 'deal':
        this.noise(t, 0.07, 2500, 0.8, 0.12, 'bandpass', 900);
        break;
      case 'check': // knock knock on the table
        this.knock(t);
        this.knock(t + 0.17);
        break;
      case 'chips':
        for (let i = 0; i < 4; i++) this.clink(t + i * 0.045 + Math.random() * 0.02);
        break;
      case 'allin':
        this.noise(t, 0.5, 3000, 0.6, 0.12, 'bandpass', 1500);
        for (let i = 0; i < 14; i++) this.clink(t + i * 0.035 + Math.random() * 0.02, 0.1);
        break;
      case 'fold':
        this.noise(t, 0.28, 1800, 0.7, 0.14, 'bandpass', 500);
        break;
      case 'win':
        for (let i = 0; i < 18; i++) this.clink(t + 0.05 + i * 0.05 + Math.random() * 0.03, 0.09);
        [523, 659, 784, 1047].forEach((f, i) => this.tone(t + i * 0.09, 0.35, f, 0.08, 'triangle'));
        break;
      case 'reveal': // cards turned face up on the felt
        for (let i = 0; i < 4; i++) this.noise(t + i * 0.11, 0.06, 1500, 0.9, 0.16, 'bandpass', 3200);
        break;
      case 'turn': // your move: two soft notes
        this.tone(t, 0.16, 587, 0.07, 'sine');
        this.tone(t + 0.11, 0.3, 880, 0.07, 'sine');
        break;
      case 'hurry': // the last seconds
        this.tone(t, 0.07, 1047, 0.09, 'triangle');
        this.tone(t + 0.14, 0.07, 1047, 0.09, 'triangle');
        break;
      case 'timeout':
        this.tone(t, 0.35, 180, 0.15, 'square', 120);
        break;
    }
  }

  private signature(tag: Tag, t: number) {
    switch (tag) {
      case 'beep': [880, 660, 990].forEach((f, i) => this.tone(t + i * 0.07, 0.06, f, 0.08, 'square')); break;
      case 'warble': this.tone(t, 0.35, 400, 0.08, 'sine', 1400); this.tone(t + 0.1, 0.3, 1200, 0.05, 'sine', 300); break;
      case 'radio': this.noise(t, 0.12, 2500, 0.5, 0.12, 'bandpass'); this.tone(t + 0.02, 0.08, 1500, 0.06, 'sine'); break;
      case 'rattle': for (let i = 0; i < 9; i++) this.noise(t + i * 0.035, 0.03, 1700 + Math.random() * 900, 4, 0.18); break;
      case 'meow': this.tone(t, 0.4, 500, 0.1, 'sawtooth', 850); this.tone(t + 0.22, 0.25, 850, 0.07, 'triangle', 420); break;
      case 'sparkle': [1568, 2093, 2637, 3136, 2637].forEach((f, i) => this.tone(t + i * 0.05, 0.25, f, 0.04, 'sine')); break;
      case 'whoo': this.tone(t, 0.7, 300, 0.07, 'sine', 520); this.noise(t, 0.7, 600, 0.6, 0.05, 'lowpass'); break;
      case 'roar': this.noise(t, 0.7, 180, 0.8, 0.45, 'lowpass', 90); this.tone(t, 0.6, 70, 0.25, 'sawtooth', 45); break;
    }
  }

  // ---- voices
  private speechVoice(sex: 'female' | 'male', seed: number) {
    const en = this.voices.filter((v) => /^en/i.test(v.lang));
    const pool = en.length ? en : this.voices;
    const F = /female|woman|zira|samantha|victoria|karen|moira|tessa|fiona|susan|hazel|catherine|serena|allison|ava|aria|jenny|libby|sonia|natasha|michelle|emma|ana\b|clara|google us english/i;
    const M = /\bmale|\bman\b|david|mark|daniel|alex\b|fred|george|ryan|guy|thomas|oliver|james|rishi|eric|roger|brian|christopher|andrew|steffan|google uk english male/i;
    const want = pool.filter((v) => (sex === 'female' ? F.test(v.name) && !/\bmale/i.test(v.name.replace(/female/i, '')) : M.test(v.name) && !/female/i.test(v.name)));
    const list = want.length ? want : pool;
    return list.length ? list[seed % list.length] : undefined;
  }

  /**
   * A check is either knock knock on the table or the word "Check", never both: each character has
   * its habit. A talker whose voice group is turned off knocks instead, so a check is never silent.
   */
  check(characterId: string) {
    const v = voiceOf(characterId);
    const talker = KNOCKERS.has(characterId) === false && 'speechSynthesis' in window && this.settings.groups[v.group];
    if (talker) this.say(characterId, 'check');
    else this.fx('check');
  }

  /** a bot says its move out loud, in its character's voice */
  say(characterId: string, call: Call) {
    if (!this.live || !('speechSynthesis' in window)) return;
    const v = voiceOf(characterId);
    if (!this.settings.groups[v.group]) return;
    if (v.tag && this.settings.effects && this.ensure()) this.signature(v.tag, this.ctx!.currentTime);
    const seed = [...characterId].reduce((a, c) => a + c.charCodeAt(0), 0);
    const lines = LINES[call];
    const u = new SpeechSynthesisUtterance(lines[Math.floor(Math.random() * lines.length)]);
    const voice = this.speechVoice(v.sex, seed);
    if (voice) { u.voice = voice; u.lang = voice.lang; } else u.lang = 'en-US';
    // with no voice of the wanted kind, the pitch alone tells women from men
    u.pitch = Math.max(0, Math.min(2, v.pitch * (voice ? 1 : v.sex === 'female' ? 1.25 : 0.8)));
    u.rate = v.rate;
    u.volume = Math.min(1, this.settings.volume * 1.2);
    // never let calls pile up behind a slow voice: the newest move is the one worth hearing
    // (Safari drops a word spoken right after a cancel, so it waits a moment then)
    const busy = speechSynthesis.speaking || speechSynthesis.pending;
    if (busy) speechSynthesis.cancel();
    const go = () => speechSynthesis.speak(u);
    const wait = v.tag && this.settings.effects ? (v.tag === 'roar' || v.tag === 'whoo' ? 450 : 250) : busy ? 60 : 0;
    if (wait) setTimeout(go, wait);
    else go();
  }
}

export const sound = new Sound();
