// Shared by the tests that sign people up.
import type { App } from '../src/server/app';

/** the token in the last confirmation mail to this address */
export const verifyToken = (app: App, email: string) =>
  app.mailer.outbox.findLast((m) => m.to === email && m.text.includes('/api/verify'))!.text.match(/\/api\/verify\?token=([0-9a-f]+)/)![1]!;

/** confirm a new account the way a person does on another device: with the mailed link and the password */
export async function confirmMail(app: App, base: string, email: string, password = 'correct horse') {
  const r = await fetch(base + '/api/verify', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: verifyToken(app, email), password }),
  });
  // (a test may use the same person as an earlier one)
  if (!r.ok && r.status !== 409) throw new Error(`could not confirm ${email}: ${await r.text()}`);
}
