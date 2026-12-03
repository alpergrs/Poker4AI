// Check the SMTP settings from .env and send one test mail:  npm run mail:test -- someone@example.com
// If the configured server fails, it also tries the usual host/port combinations and says which one works.
import { promises as dns } from 'node:dns';
import nodemailer from 'nodemailer';

const to = process.argv[2];
const env = process.env;
if (!to) {
  console.error('usage: npm run mail:test -- <address>');
  process.exit(1);
}
if (!env.SMTP_HOST) {
  console.error('SMTP_HOST is not set: copy .env.example to .env and fill it in');
  process.exit(1);
}
if (!env.SMTP_PASS) console.warn('warning: SMTP_PASS is empty in .env');

/** errors from failed connections can have an empty message (AggregateError): show what is inside */
function describe(e: unknown): string {
  const err = e as Error & { code?: string; command?: string; response?: string; errors?: Error[] };
  const parts = [err.code, err.command && `during ${err.command}`, err.response, err.message].filter(Boolean);
  if (err.errors?.length) parts.push(err.errors.map((x) => describe(x)).join(' | '));
  return parts.join(' · ') || String(e);
}

const transport = (host: string, port: number) =>
  nodemailer.createTransport({
    host, port, secure: port === 465,
    auth: { user: env.SMTP_USER ?? '', pass: env.SMTP_PASS ?? '' },
    connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 15_000,
  });

const host = env.SMTP_HOST;
const port = Number(env.SMTP_PORT || 587);
const domain = (env.SMTP_USER ?? '').split('@')[1] ?? host.replace(/^mail\./, '');

try {
  console.log(`${host} resolves to ${(await dns.lookup(host, { all: true })).map((a) => a.address).join(', ')}`);
} catch (e) {
  console.log(`${host} does not resolve: ${describe(e)}`);
}
try {
  const mx = await dns.resolveMx(domain);
  console.log(`mail servers (MX) of ${domain}: ${mx.sort((a, b) => a.priority - b.priority).map((m) => m.exchange).join(', ')}`);
} catch { /* no MX lookup possible */ }

const candidates: [string, number][] = [[host, port]];
for (const h of [host, `mail.${domain}`, `smtp.${domain}`, domain]) for (const p of [465, 587, 25]) {
  if (!candidates.some(([ch, cp]) => ch === h && cp === p)) candidates.push([h, p]);
}

for (const [h, p] of candidates) {
  process.stdout.write(`trying ${h}:${p} ... `);
  try {
    const t = transport(h, p);
    await t.verify();
    console.log('login OK');
    await t.sendMail({
      from: env.SMTP_FROM || env.SMTP_USER, to,
      subject: 'Poker4AI mail test', text: 'If you can read this, Poker4AI can send confirmation mails.',
    });
    console.log(`\nsent to ${to}.`);
    if (h !== host || p !== port) console.log(`put these in .env:\nSMTP_HOST=${h}\nSMTP_PORT=${p}`);
    process.exit(0);
  } catch (e) {
    console.log(`failed: ${describe(e)}`);
    // a wrong password will not get better on another port
    if (/EAUTH/.test(describe(e))) {
      console.log('\nthe server answered but refused the login: check SMTP_USER and SMTP_PASS in .env');
      process.exit(1);
    }
  }
}
console.log('\nno combination worked; see the errors above');
process.exit(1);
