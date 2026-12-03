import { describe, expect, it } from 'vitest';
import { authProof, checkAuthProof, decodeMove, encodeMove } from '../shared/movePacket';

const SECRET = '00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff';
const NONCE = '0f0e0d0c0b0a09080706050403020100';

describe('move packet', () => {
  it('encodes the documented layout', () => {
    const hex = encodeMove({ action: 'raise', amount: 120, handId: 42, turnSeq: 7 }, SECRET, NONCE);
    expect(hex).toHaveLength(56);
    expect(hex.slice(0, 24)).toBe('01' + '03' + '00000078' + '0000002a' + '0007');
    const d = decodeMove(hex, SECRET, NONCE);
    expect(d).toEqual({ ok: true, move: { action: 'raise', amount: 120, handId: 42, turnSeq: 7 } });
  });

  it('non-raise actions carry amount 0', () => {
    const hex = encodeMove({ action: 'call', amount: 999, handId: 1, turnSeq: 1 }, SECRET, NONCE);
    expect(hex.slice(4, 12)).toBe('00000000');
  });

  it('rejects tampering, a wrong nonce (replay) and junk', () => {
    const hex = encodeMove({ action: 'call', amount: 0, handId: 9, turnSeq: 3 }, SECRET, NONCE);
    const tampered = hex.slice(0, 3) + '3' + hex.slice(4); // call -> raise
    expect(decodeMove(tampered, SECRET, NONCE)).toMatchObject({ ok: false, code: 'bad_mac' });
    expect(decodeMove(hex, SECRET, 'ff'.repeat(16))).toMatchObject({ ok: false, code: 'bad_mac' });
    expect(decodeMove(hex, 'aa'.repeat(32), NONCE)).toMatchObject({ ok: false, code: 'bad_mac' });
    expect(decodeMove('zz', SECRET, NONCE)).toMatchObject({ ok: false, code: 'bad_format' });
    expect(decodeMove('02' + hex.slice(2), SECRET, NONCE)).toMatchObject({ ok: false });
    const badAction = encodeMove({ action: 'call', amount: 0, handId: 9, turnSeq: 3 }, SECRET, NONCE);
    expect(decodeMove(badAction.slice(0, 2) + '09' + badAction.slice(4), SECRET, NONCE).ok).toBe(false);
  });

  it('auth proof', () => {
    const p = authProof(SECRET, NONCE);
    expect(p).toMatch(/^[0-9a-f]{64}$/);
    expect(checkAuthProof(SECRET, NONCE, p)).toBe(true);
    expect(checkAuthProof(SECRET, NONCE, p.replace(/.$/, (c) => (c === '0' ? '1' : '0')))).toBe(false);
    expect(checkAuthProof(SECRET, NONCE, 'nothex')).toBe(false);
  });
});
