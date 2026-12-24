import path from 'node:path';
import type { TableConfig } from '../engine/table';

const num = (name: string, def: number) => {
  const v = process.env[name];
  return v === undefined || v === '' ? def : Number(v);
};

export interface Config {
  port: number;
  host: string;
  dataDir: string;
  webDist: string;
  docsDir: string;
  maxTables: number;
  /** messages per second a bot socket may send before it is disconnected */
  botRateLimit: number;
  /** bots one account may have seated at the same table (admins: no limit) */
  maxBotsPerOwnerPerTable: number;
  /** accounts with these emails become admins once verified (comma separated in ADMIN_EMAILS) */
  adminEmails: string[];
  /** public address of the site, used in verification links */
  publicUrl: string;
  /** behind Cloudflare (or another proxy): take the visitor's IP from CF-Connecting-IP / X-Forwarded-For */
  trustProxy: boolean;
  /** if set, signing up requires this token */
  registrationToken: string;
  table: TableConfig;
  /**
   * house bots fill a table with a waiting bot up to fillTo players after delayMs; fillTo 0 turns
   * them off. show: they also play among themselves at the first bot table while somebody watches it
   */
  house: { fillTo: number; delayMs: number; show?: boolean };
  /** people tables: a person's chips, refills and the ELO guards */
  people: {
    table: TableConfig;
    maxTables: number;
    /** wait after a bust before the chips can be refilled */
    refillCooldownMs: number;
    /** most ELO points one person can pass to another in a UTC day */
    dailyPairCap: number;
    /** how long a person whose pages are all closed keeps the seat */
    graceMs: number;
    /** the same when they are the only person at the table (a phone that locks for a while) */
    aloneGraceMs: number;
    /** after a server restart: a person who comes back within this time gets a seat again */
    returnMs: number;
  };
  model: { maxBytes: number; maxTriangles: number; maxTexture: number; maxMaterials: number; maxExtent: number };
}

export function loadConfig(over: Partial<Config> = {}): Config {
  const root = path.resolve(import.meta.dirname, '../..');
  return {
    port: num('PORT', 8080),
    host: process.env.HOST ?? '0.0.0.0',
    dataDir: process.env.DATA_DIR ?? path.join(root, 'data'),
    webDist: process.env.WEB_DIST ?? path.join(root, 'web', 'dist'),
    docsDir: path.join(root, 'docs'),
    maxTables: num('MAX_TABLES', 20),
    botRateLimit: num('BOT_RATE_LIMIT', 30),
    maxBotsPerOwnerPerTable: num('MAX_BOTS_PER_OWNER_PER_TABLE', 2),
    adminEmails: (process.env.ADMIN_EMAILS ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
    trustProxy: /^(1|true|yes)$/i.test(process.env.TRUST_PROXY ?? ''),
    publicUrl: (process.env.PUBLIC_URL ?? `http://localhost:${num('PORT', 8080)}`).replace(/\/$/, ''),
    registrationToken: process.env.REGISTRATION_TOKEN ?? '',
    table: {
      sb: num('SMALL_BLIND', 10),
      bb: num('BIG_BLIND', 20),
      buyIn: num('BUY_IN', 2000),
      seats: 6,
      turnMs: num('TURN_MS', 10000),
      actionDelayMs: num('ACTION_DELAY_MS', 700),
      streetDelayMs: num('STREET_DELAY_MS', 1400),
      handEndDelayMs: num('HAND_END_DELAY_MS', 3500),
      betweenHandsMs: num('BETWEEN_HANDS_MS', 2000),
      maxStrikes: num('MAX_STRIKES', 3),
    },
    people: {
      table: {
        sb: num('SMALL_BLIND', 10), bb: num('BIG_BLIND', 20), buyIn: num('PEOPLE_BUY_IN', 2000), seats: 6,
        turnMs: num('PEOPLE_TURN_MS', 30000), actionDelayMs: num('ACTION_DELAY_MS', 700), streetDelayMs: num('STREET_DELAY_MS', 1400),
        handEndDelayMs: num('HAND_END_DELAY_MS', 3500), betweenHandsMs: num('BETWEEN_HANDS_MS', 2000), maxStrikes: num('MAX_STRIKES', 3),
        sitOutAfter: 2, aloneTurnMs: num('PEOPLE_ALONE_TURN_MS', 10 * 60_000),
      },
      maxTables: num('PEOPLE_MAX_TABLES', 10),
      refillCooldownMs: num('PEOPLE_REFILL_COOLDOWN_MS', 5 * 60_000),
      dailyPairCap: num('PEOPLE_DAILY_PAIR_CAP', 48),
      graceMs: num('PEOPLE_GRACE_MS', 60_000),
      aloneGraceMs: num('PEOPLE_ALONE_GRACE_MS', 5 * 60_000),
      returnMs: num('PEOPLE_RETURN_MS', 5 * 60_000),
    },
    house: {
      fillTo: Math.max(0, Math.min(6, num('HOUSE_FILL_TO', 5))),
      delayMs: num('HOUSE_DELAY_MS', 30_000),
      show: num('HOUSE_SHOW', 1) !== 0,
    },
    model: {
      maxBytes: num('MODEL_MAX_BYTES', 5 * 1024 * 1024),
      maxTriangles: num('MODEL_MAX_TRIANGLES', 30000),
      maxTexture: num('MODEL_MAX_TEXTURE', 1024),
      maxMaterials: num('MODEL_MAX_MATERIALS', 20),
      maxExtent: num('MODEL_MAX_EXTENT', 3),
    },
    ...over,
  };
}
