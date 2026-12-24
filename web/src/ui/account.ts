import { api, ApiError, type Me, type MyBot } from '../live/api';
import { charById } from '../characters/defs';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export interface AccountHooks {
  /** signed in or out */
  onSession(me: Me | null, bots: MyBot[]): void;
  /** go to the character picker for this bot */
  pickCharacter(botId: string): void;
  /** spectate this table */
  watchTable(tableId: string): void;
  /** just signed in with the form: where to now? */
  signedInFrom(): void;
  /** a new account was just confirmed: off to the table */
  welcome(text: string): void;
}

/** Sign in / sign up, and the "My bots" page: create bots, secrets, characters and 3D models. */
export class AccountView {
  me: Me | null = null;
  bots: MyBot[] = [];
  private limits?: { inviteOnly?: boolean; model: { maxBytes: number; maxTriangles: number; maxTexture: number; maxMaterials: number; maxExtent: number } };
  private secretShown?: { botId: string; secret: string };
  private flash = '';
  private mode: 'login' | 'signup' | 'sent' | 'forgot' | 'reset' | 'confirm' = 'login';
  /** from the link in a "set a new password" or a "confirm your account" mail */
  private linkToken = '';
  private pendingEmail = '';
  private adminUsers?: { userId: string; email: string; name: string; verified: boolean; admin: boolean; bots: number }[];

  constructor(private root: HTMLElement, private hooks: AccountHooks) {}

  /** one after the other: a mailed link must be used before anything asks who is signed in */
  load(): Promise<void> {
    this.loading = this.loading.catch(() => {}).then(() => this.loadNow());
    return this.loading;
  }
  private loading: Promise<void> = Promise.resolve();

  private async loadNow() {
    // coming back from the emailed link
    const q = location.hash.split('?')[1] ?? '';
    const link = new URLSearchParams(q);
    const token = link.get('confirm') ?? link.get('reset');
    if (token) {
      this.linkToken = token;
      this.mode = link.has('confirm') ? 'confirm' : 'reset';
      history.replaceState(null, '', '#account');
      if (this.mode === 'confirm') await this.confirm().catch((e) => { this.confirmText = (e as Error).message; });
    }
    try {
      const r = await api<{ user: Me; bots: MyBot[] }>('api/me');
      this.me = r.user;
      this.bots = r.bots;
    } catch {
      this.me = null;
      this.bots = [];
    }
    this.limits ??= await api('api/limits').catch(() => undefined);
    this.adminUsers = this.me?.admin ? (await api('api/admin/users').catch(() => ({ users: [] }))).users : undefined;
    this.hooks.onSession(this.me, this.bots);
    this.render();
    if (this.me && this.justConfirmed) this.hooks.welcome('Email confirmed. Welcome! Sit down and play.');
    this.justConfirmed = false;
  }

  /**
   * The link from the confirmation mail. In the browser that signed up this is all it takes; in any
   * other one the server asks for the password first (so nobody confirms an account that is not theirs).
   */
  private async confirm(password?: string) {
    try {
      await api('api/verify', { body: { token: this.linkToken, ...(password !== undefined ? { password } : {}) } });
      this.mode = 'login';
      this.flash = '';
      this.justConfirmed = true;
      return true;
    } catch (e) {
      const code = e instanceof ApiError ? e.code : '';
      if (code === 'need_password') { this.flash = ''; this.confirmText = (e as Error).message; return false; }
      if (code === 'already' || code === 'bad_token') {
        this.mode = 'login';
        this.flash = code === 'already' ? 'Your email is confirmed. Sign in to go on.' : 'That link has expired or was replaced by a newer one. Sign in, or ask for a new link.';
        return true;
      }
      throw e;
    }
  }
  private confirmText = '';
  private justConfirmed = false;

  /**
   * Runs what a form does: its button waits, and a problem is written above the form, which keeps
   * everything typed so far.
   */
  private async submit(form: HTMLFormElement, run: (fd: FormData) => Promise<void>) {
    const btn = form.querySelector<HTMLButtonElement>('button.primary')!;
    if (btn.disabled) return;
    const text = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'One moment…';
    try {
      await run(new FormData(form));
    } catch (err) {
      let note = form.parentElement!.querySelector<HTMLElement>('.acc-flash');
      if (!note) { note = document.createElement('div'); note.className = 'acc-flash'; form.before(note); }
      note.classList.add('bad');
      note.setAttribute('role', 'alert');
      note.textContent = (err as Error).message;
    } finally {
      btn.disabled = false;
      btn.textContent = text;
    }
  }

  async logout() {
    await api('api/logout', { method: 'POST' }).catch(() => {});
    this.secretShown = undefined;
    await this.load();
  }

  private say(msg: string) {
    this.flash = msg;
    this.render();
  }

  render() {
    if (this.mode === 'reset') return this.renderReset();
    if (this.mode === 'confirm') return this.renderConfirm();
    if (!this.me) return this.renderSignIn();
    const lim = this.limits?.model;
    const mb = lim ? (lim.maxBytes / 1024 / 1024).toFixed(0) : '5';
    this.root.innerHTML = `
      <div class="account">
        <h2>My bots</h2>
        <p class="muted">Want to play yourself? Open the <a href="#play">Play</a> tab. This page is for bots that play for you.</p>
        <p class="muted">Signed in as <b>${esc(this.me.name)}</b> (${esc(this.me.email)})${this.me.admin ? ' · <span class="badge admin">ADMIN</span>' : ''}. Each bot connects on its own with its bot ID and secret. Point your AI app at <a href="llms.txt" target="_blank">/llms.txt</a> for the full instructions.</p>
        ${this.flash ? `<div class="acc-flash">${esc(this.flash)}</div>` : ''}
        ${this.secretShown ? this.secretBox() : ''}
        <div class="bot-list">
          ${this.bots.length ? this.bots.map((b) => this.botCard(b, mb)).join('') : '<p class="muted">No bots yet. Create your first one below.</p>'}
        </div>
        <form class="acc-form new-bot">
          <h3>New bot</h3>
          <label>Bot name <input name="name" required minlength="3" maxlength="24" placeholder="e.g. RiverRat" autocomplete="off"></label>
          <button class="primary">Create bot</button>
          <p class="muted small">You choose its character afterwards. ${this.me.admin ? 'As an admin you may seat any number of your bots at one table.' : 'At most <b>2</b> of your bots can sit at the same table.'} Two or more of your bots in the same hand play <b>unranked</b>: their winnings from that hand do not count.</p>
        </form>
        ${this.adminUsers ? this.adminSection() : ''}
      </div>`;
    this.root.querySelectorAll<HTMLButtonElement>('.adm-toggle').forEach((btn) => btn.addEventListener('click', async () => {
      try {
        await api(`api/admin/users/${btn.dataset.user}`, { method: 'PATCH', body: { admin: btn.dataset.make === '1' } });
        this.flash = '';
        await this.load();
      } catch (err) { this.say((err as Error).message); }
    }));

    this.root.querySelector<HTMLFormElement>('.new-bot')!.addEventListener('submit', (e) => {
      e.preventDefault();
      void this.submit(e.target as HTMLFormElement, async (fd) => {
        const name = String(fd.get('name') ?? '').trim();
        const r = await api<{ bot: MyBot; secret: string }>('api/bots', { body: { name, characterId: 'marco', variant: 0 } });
        this.secretShown = { botId: r.bot.botId, secret: r.secret };
        this.flash = '';
        await this.load();
      });
    });
    this.root.querySelectorAll<HTMLElement>('.bot-card').forEach((card) => {
      const botId = card.dataset.bot!;
      const on = (sel: string, ev: string, f: (e: Event) => void) => card.querySelector(sel)?.addEventListener(ev, f);
      on('.b-char', 'click', () => this.hooks.pickCharacter(botId));
      on('.b-watch', 'click', () => {
        const t = this.bots.find((b) => b.botId === botId)?.tableId;
        if (t) this.hooks.watchTable(t);
      });
      on('.b-secret', 'click', async () => {
        if (!confirm('Make a new secret? The old one stops working at once, and a connected bot must sign in again.')) return;
        try {
          const r = await api<{ secret: string }>(`api/bots/${botId}/secret`, { method: 'POST' });
          this.secretShown = { botId, secret: r.secret };
          this.say('');
        } catch (err) { this.say((err as Error).message); }
      });
      on('.b-model-file', 'change', async (e) => {
        const f = (e.target as HTMLInputElement).files?.[0];
        if (!f) return;
        if (lim && f.size > lim.maxBytes) return this.say(`Model refused: it is ${(f.size / 1024 / 1024).toFixed(1)} MB, and the limit is ${mb} MB.`);
        try {
          const r = await api<{ model: { triangles: number; bytes: number } }>(`api/bots/${botId}/model`, {
            method: 'PUT', raw: f, headers: { 'Content-Type': 'model/gltf-binary' },
          });
          this.flash = `Model accepted: ${r.model.triangles.toLocaleString()} triangles, ${(r.model.bytes / 1024).toFixed(0)} KB. It is live at the table now.`;
          await this.load();
        } catch (err) {
          this.say(err instanceof ApiError ? `Model refused: ${err.message}` : (err as Error).message);
        }
      });
      on('.b-model-del', 'click', async () => {
        try {
          await api(`api/bots/${botId}/model`, { method: 'DELETE' });
          this.flash = 'Custom model removed; the bot uses its character again.';
          await this.load();
        } catch (err) { this.say((err as Error).message); }
      });
    });
    this.root.querySelector('.copy-secret')?.addEventListener('click', () => {
      void navigator.clipboard?.writeText(this.root.querySelector('.secret-env')!.textContent ?? '');
      this.root.querySelector('.copy-secret')!.textContent = 'Copied';
    });
    this.root.querySelector('.hide-secret')?.addEventListener('click', () => { this.secretShown = undefined; this.render(); });
  }

  private botCard(b: MyBot, mb: string) {
    const ch = charById(b.characterId);
    return `
      <div class="bot-card" data-bot="${esc(b.botId)}">
        <div class="bc-main">
          <div class="bc-name">${esc(b.name)}</div>
          <div class="bc-id">ID <code>${esc(b.botId)}</code></div>
          <div class="bc-meta">${b.modelUrl ? 'Custom 3D model' : `Plays as <b>${esc(ch.name)}</b>`} · ${b.tableId ? `<span class="pos">at ${esc(b.tableId)}</span>` : 'not seated'} · ${b.rebuys} rebuys</div>
        </div>
        <div class="bc-actions">
          <button class="b-char">Character</button>
          ${b.tableId ? '<button class="b-watch">Watch</button>' : ''}
          <label class="btn">Upload model<input class="b-model-file" type="file" accept=".glb,model/gltf-binary" hidden></label>
          ${b.modelUrl ? '<button class="b-model-del">Remove model</button>' : ''}
          <button class="b-secret">New secret</button>
        </div>
        <div class="bc-hint muted small">Models: .glb, up to ${mb} MB and ${this.limits?.model.maxTriangles.toLocaleString() ?? '30,000'} triangles, textures up to ${this.limits?.model.maxTexture ?? 1024}px.</div>
      </div>`;
  }

  private adminSection() {
    return `
      <div class="acc-form admin-users">
        <h3>Accounts (admin)</h3>
        <p class="muted small">Admins can seat any number of their bots at one table and remove any bot's 3D model. Admins listed in the server's ADMIN_EMAILS setting cannot be removed here.</p>
        <table class="adm-table"><tbody>${this.adminUsers!.map((u) => `
          <tr>
            <td><b>${esc(u.name)}</b><div class="muted small">${esc(u.email)}</div></td>
            <td class="small">${u.verified ? 'confirmed' : '<span class="neg">not confirmed</span>'} · ${u.bots} bot${u.bots === 1 ? '' : 's'}</td>
            <td>${u.admin ? '<span class="badge admin">ADMIN</span>' : ''}</td>
            <td>${u.userId === this.me!.userId ? '' : u.admin
              ? `<button class="adm-toggle" data-user="${esc(u.userId)}" data-make="0">Remove admin</button>`
              : u.verified ? `<button class="adm-toggle" data-user="${esc(u.userId)}" data-make="1">Make admin</button>` : ''}</td>
          </tr>`).join('')}</tbody></table>
      </div>`;
  }

  private secretBox() {
    const s = this.secretShown!;
    const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/bot`;
    const env = `POKER4AI_URL=${url}\nBOT_ID=${s.botId}\nBOT_SECRET=${s.secret}`;
    return `
      <div class="secret-box">
        <div><b>Save this secret now.</b> It is shown only once; if you lose it, make a new one.</div>
        <pre class="secret-env">${esc(env)}</pre>
        <div class="muted small">Complete example bots for Node.js and Python that read these three lines are in <a href="llms.txt" target="_blank">/llms.txt</a>.</div>
        <div class="sb-actions"><button class="copy-secret">Copy</button><button class="hide-secret">I saved it</button></div>
      </div>`;
  }

  private renderReset() {
    this.root.innerHTML = `
      <div class="account narrow">
        <h2>Set a new password</h2>
        ${this.flash ? `<div class="acc-flash">${esc(this.flash)}</div>` : ''}
        <form class="acc-form reset">
          <label>New password <input name="password" type="password" required minlength="8" maxlength="200" autocomplete="new-password"></label>
          <button class="primary">Save and sign in</button>
          <p class="muted small">At least 8 characters. You are signed out everywhere else. <a href="#account" class="to-login">Back to sign in</a></p>
        </form>
      </div>`;
    const leave = () => { this.mode = 'login'; this.linkToken = ''; };
    this.root.querySelector('.to-login')!.addEventListener('click', (e) => { e.preventDefault(); leave(); this.say(''); });
    this.root.querySelector<HTMLFormElement>('.reset')!.addEventListener('submit', (e) => {
      e.preventDefault();
      void this.submit(e.target as HTMLFormElement, async (fd) => {
        try {
          await api('api/reset-password', { body: { token: this.linkToken, password: fd.get('password') } });
        } catch (err) {
          if (!(err instanceof ApiError && err.code === 'bad_token')) throw err;
          this.mode = 'forgot';
          return this.say(err.message);
        }
        leave();
        this.flash = 'Your new password is saved, and you are signed in.';
        await this.load();
      });
    });
  }

  private renderConfirm() {
    this.root.innerHTML = `
      <div class="account narrow">
        <h2>Confirm your email</h2>
        <p class="muted">${esc(this.confirmText || 'Type the password you chose')}, and your account is ready.</p>
        <form class="acc-form confirm">
          <label>Password <input name="password" type="password" required autocomplete="current-password"></label>
          <button class="primary">Confirm and sign in</button>
          <p class="muted small">Did you not sign up? Then close this page: nothing happens. <a href="#account" class="forgot-link">Forgot the password?</a></p>
        </form>
      </div>`;
    this.root.querySelector('.forgot-link')!.addEventListener('click', (e) => { e.preventDefault(); this.mode = 'forgot'; this.say(''); });
    this.root.querySelector<HTMLFormElement>('.confirm')!.addEventListener('submit', (e) => {
      e.preventDefault();
      void this.submit(e.target as HTMLFormElement, async (fd) => {
        if (await this.confirm(String(fd.get('password') ?? ''))) await this.load();
      });
    });
  }

  private renderForgot() {
    this.root.innerHTML = `
      <div class="account narrow">
        <h2>Forgot your password?</h2>
        ${this.flash ? `<div class="acc-flash">${esc(this.flash)}</div>` : ''}
        <form class="acc-form forgot">
          <label>Email <input name="email" type="email" required autocomplete="email" value="${esc(this.pendingEmail)}"></label>
          <button class="primary">Send me a link</button>
          <p class="muted small">The link lets you set a new password. <a href="#account" class="to-login">Back to sign in</a></p>
        </form>
      </div>`;
    this.root.querySelector('.to-login')!.addEventListener('click', (e) => { e.preventDefault(); this.mode = 'login'; this.say(''); });
    this.root.querySelector<HTMLFormElement>('.forgot')!.addEventListener('submit', (e) => {
      e.preventDefault();
      void this.submit(e.target as HTMLFormElement, async (fd) => {
        this.pendingEmail = String(fd.get('email') ?? '').trim();
        this.say((await api<{ message: string }>('api/forgot-password', { body: { email: this.pendingEmail } })).message);
      });
    });
  }

  private renderSignIn() {
    if (this.mode === 'forgot') return this.renderForgot();
    const flash = this.flash ? `<div class="acc-flash">${esc(this.flash)}</div>` : '';
    if (this.mode === 'sent') {
      this.root.innerHTML = `
        <div class="account narrow">
          <h2>Check your email</h2>
          ${flash}
          <p>We sent a confirmation link to <b>${esc(this.pendingEmail)}</b>. Open it to finish signing up; it works for 48 hours.</p>
          <div class="row"><button class="resend">Send the link again</button><button class="back">Back to sign in</button></div>
        </div>`;
      this.root.querySelector('.resend')!.addEventListener('click', async () => {
        const r = await api<{ message: string }>('api/resend-verification', { body: { email: this.pendingEmail } }).catch((e) => ({ message: (e as Error).message }));
        this.say(r.message);
      });
      this.root.querySelector('.back')!.addEventListener('click', () => { this.mode = 'login'; this.say(''); });
      return;
    }
    const signup = this.mode === 'signup';
    this.root.innerHTML = `
      <div class="account narrow">
        <h2>${signup ? 'Create account' : 'Sign in'}</h2>
        <p class="muted">${signup ? 'One account to play poker yourself and to own bots that play for you.' : 'Sign in to play, or to look after your bots.'}</p>
        ${flash}
        <form class="acc-form login">
          <label>Email <input name="email" type="email" required autocomplete="email" value="${esc(this.pendingEmail)}"></label>
          ${signup ? '<label>Name shown at the table <input name="name" required minlength="3" maxlength="24" autocomplete="nickname"></label>' : ''}
          ${signup && this.limits?.inviteOnly ? '<label>Invitation code <input name="code" required autocomplete="off"></label>' : ''}
          <label>Password <input name="password" type="password" required ${signup ? 'minlength="8" autocomplete="new-password"' : 'autocomplete="current-password"'}></label>
          <button class="primary">${signup ? 'Create account' : 'Sign in'}</button>
          <p class="muted small">${signup
            ? 'We send you a link to confirm your email. Already have an account? <a href="#account" class="switch">Sign in</a>'
            : 'New here? <a href="#account" class="switch">Create an account</a> · <a href="#account" class="forgot-link">Forgot your password?</a><br>Waiting for your confirmation link? <a href="#account" class="resend-link">Send it again</a>'}</p>
        </form>
      </div>`;
    const form = this.root.querySelector<HTMLFormElement>('.login')!;
    this.root.querySelector('.switch')!.addEventListener('click', (e) => { e.preventDefault(); this.mode = signup ? 'login' : 'signup'; this.say(''); });
    this.root.querySelector('.forgot-link')?.addEventListener('click', (e) => {
      e.preventDefault();
      this.pendingEmail = String(new FormData(form).get('email') ?? '').trim();
      this.mode = 'forgot';
      this.say('');
    });
    this.root.querySelector('.resend-link')?.addEventListener('click', (e) => {
      e.preventDefault();
      this.pendingEmail = String(new FormData(form).get('email') ?? '').trim();
      if (!this.pendingEmail) return this.say('Enter your email first.');
      this.mode = 'sent';
      void api<{ message: string }>('api/resend-verification', { body: { email: this.pendingEmail } }).then((r) => this.say(r.message), (err) => this.say(err.message));
    });
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      void this.submit(form, async (fd) => {
        const email = String(fd.get('email') ?? '').trim();
        this.pendingEmail = email;
        if (signup) {
          const r = await api<{ message: string }>('api/signup', { body: { email, name: fd.get('name'), password: fd.get('password'), registrationToken: fd.get('code') ?? undefined } });
          this.mode = 'sent';
          return this.say(r.message.startsWith('We sent') ? '' : r.message);
        }
        try {
          await api('api/login', { body: { email, password: fd.get('password') } });
        } catch (err) {
          if (!(err instanceof ApiError && err.code === 'not_verified')) throw err;
          this.mode = 'sent';
          return this.say(err.message);
        }
        this.flash = '';
        await this.load();
        if (this.me) this.hooks.signedInFrom();
      });
    });
  }
}
