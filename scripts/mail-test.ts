// Send one test mail with the SMTP settings from .env:  npm run mail:test -- someone@example.com
import { createMailer } from '../src/server/mailer';

const to = process.argv[2];
if (!to) {
  console.error('usage: npm run mail:test -- <address>');
  process.exit(1);
}
if (!process.env.SMTP_HOST) {
  console.error('SMTP_HOST is not set: copy .env.example to .env and fill it in');
  process.exit(1);
}
try {
  await createMailer().send({ to, subject: 'Poker4AI mail test', text: 'If you can read this, Poker4AI can send confirmation mails.' });
  console.log(`sent to ${to} via ${process.env.SMTP_HOST}:${process.env.SMTP_PORT || 587}`);
} catch (e) {
  console.error('sending failed:', (e as Error).message);
  process.exit(1);
}
