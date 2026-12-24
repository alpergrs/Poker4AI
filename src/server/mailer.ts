import nodemailer from 'nodemailer';

export interface Mail { to: string; subject: string; text: string }
export interface Mailer { send(m: Mail): Promise<void>; outbox: Mail[] }

/**
 * SMTP when SMTP_HOST is set (SMTP_PORT, SMTP_USER, SMTP_PASS, SMTP_FROM).
 * Without it, mails are printed to the server log, so a development server still works.
 */
export function createMailer(env: NodeJS.ProcessEnv = process.env, quiet = false): Mailer {
  const outbox: Mail[] = [];
  const from = env.SMTP_FROM || 'Poker4AI <no-reply@localhost>';
  const transport = env.SMTP_HOST
    ? nodemailer.createTransport({
        host: env.SMTP_HOST,
        port: Number(env.SMTP_PORT || 587),
        secure: Number(env.SMTP_PORT) === 465,
        // a mail server that does not answer must not keep a sign-up waiting for minutes
        connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000,
        ...(env.SMTP_USER ? { auth: { user: env.SMTP_USER, pass: env.SMTP_PASS ?? '' } } : {}),
      })
    : null;
  return {
    outbox,
    async send(m) {
      outbox.push(m);
      if (outbox.length > 50) outbox.shift();
      if (transport) await transport.sendMail({ from, ...m });
      else if (!quiet) console.log(`[mail to ${m.to}] ${m.subject}\n${m.text}\n`);
    },
  };
}
