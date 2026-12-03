// The HEX move code every bot must compute and send each turn.
//
// 28 bytes, sent as 56 lowercase or uppercase hex characters:
//   [0]      version   0x01
//   [1]      action    0 fold, 1 check, 2 call, 3 bet/raise, 4 all-in
//   [2..5]   amount    uint32 big-endian; the total bet to raise TO for action 3, otherwise 0
//   [6..9]   handId    uint32 big-endian, from your_turn
//   [10..11] turnSeq   uint16 big-endian, from your_turn
//   [12..27] mac       first 16 bytes of HMAC-SHA256(key = secret bytes, msg = nonce bytes ‖ bytes 0..11)
//
// secret and nonce are hex strings; their raw bytes are used (Buffer.from(x, 'hex')).
import { createHmac, timingSafeEqual } from 'node:crypto';

export const MOVE_VERSION = 1;
export const MOVE_BYTES = 28;

export const ACTION_CODES = { fold: 0, check: 1, call: 2, raise: 3, allin: 4 } as const;
export type MoveAction = keyof typeof ACTION_CODES;
const ACTION_NAMES: MoveAction[] = ['fold', 'check', 'call', 'raise', 'allin'];

export interface Move {
  action: MoveAction;
  /** total bet to raise to (action 'raise'); 0 otherwise */
  amount: number;
  handId: number;
  turnSeq: number;
}

function body(m: Move): Buffer {
  const b = Buffer.alloc(12);
  b.writeUInt8(MOVE_VERSION, 0);
  b.writeUInt8(ACTION_CODES[m.action], 1);
  b.writeUInt32BE(m.action === 'raise' ? m.amount >>> 0 : 0, 2);
  b.writeUInt32BE(m.handId >>> 0, 6);
  b.writeUInt16BE(m.turnSeq & 0xffff, 10);
  return b;
}

function mac(secretHex: string, nonceHex: string, b: Buffer): Buffer {
  return createHmac('sha256', Buffer.from(secretHex, 'hex')).update(Buffer.from(nonceHex, 'hex')).update(b).digest().subarray(0, 16);
}

/** Build the hex code for a move (what a bot sends). */
export function encodeMove(m: Move, secretHex: string, nonceHex: string): string {
  const b = body(m);
  return Buffer.concat([b, mac(secretHex, nonceHex, b)]).toString('hex');
}

export type DecodeResult = { ok: true; move: Move } | { ok: false; code: string; message: string };

/** Parse and authenticate a hex code (what the server does). */
export function decodeMove(hex: string, secretHex: string, nonceHex: string): DecodeResult {
  if (typeof hex !== 'string' || !/^[0-9a-fA-F]{56}$/.test(hex)) {
    return { ok: false, code: 'bad_format', message: `hex must be exactly ${MOVE_BYTES * 2} hex characters` };
  }
  const buf = Buffer.from(hex, 'hex');
  if (buf[0] !== MOVE_VERSION) return { ok: false, code: 'bad_version', message: `version byte must be 0x0${MOVE_VERSION}` };
  const expected = mac(secretHex, nonceHex, buf.subarray(0, 12));
  if (!timingSafeEqual(expected, buf.subarray(12, 28))) return { ok: false, code: 'bad_mac', message: 'MAC does not match: check secret, nonce and byte layout' };
  const a = buf[1];
  if (a > 4) return { ok: false, code: 'bad_action', message: 'action byte must be 0..4' };
  return {
    ok: true,
    move: { action: ACTION_NAMES[a], amount: buf.readUInt32BE(2), handId: buf.readUInt32BE(6), turnSeq: buf.readUInt16BE(10) },
  };
}

/** Login proof: hex HMAC-SHA256(secret bytes, nonce bytes). */
export function authProof(secretHex: string, nonceHex: string): string {
  return createHmac('sha256', Buffer.from(secretHex, 'hex')).update(Buffer.from(nonceHex, 'hex')).digest('hex');
}

export function checkAuthProof(secretHex: string, nonceHex: string, proofHex: string): boolean {
  if (typeof proofHex !== 'string' || !/^[0-9a-fA-F]{64}$/.test(proofHex)) return false;
  return timingSafeEqual(Buffer.from(authProof(secretHex, nonceHex), 'hex'), Buffer.from(proofHex, 'hex'));
}

/** Model upload signature: hex HMAC-SHA256(secret bytes, nonce bytes ‖ sha256(file)). */
export function uploadSignature(secretHex: string, nonceHex: string, fileSha256: Buffer): string {
  return createHmac('sha256', Buffer.from(secretHex, 'hex')).update(Buffer.from(nonceHex, 'hex')).update(fileSha256).digest('hex');
}
