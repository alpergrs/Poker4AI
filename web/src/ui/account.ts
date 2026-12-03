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
}

/** Sign in / sign up, and the "My bots" page: create bots, secrets, characters and 3D models. */
export class AccountView {
  me: Me | null = null;
  bots: MyBot[] = [];
  private limits?: { model: { maxBytes: number; maxTriangles: number; maxTexture: number; maxMaterials: number; maxExtent: number } };
  private secretShown?: { botId: string; secret: string };
  private flash = '';
  private mode: 'login' | 'signup' | 'sent' = 'login';
  private pendingEmail = '';
  private adminUsers?: { userId: string; email: string; name: string; verified: boolean; admin: boolean; bots: number }[];

  constructor(private root: HTMLElement, private hooks: AccountHooks) {}

  async load() {
    // coming back from the emailed link
    const q = location.hash.split('?')[1] ?? '';
    const verify = new URLSearchParams(q).get('verify');
    if (verify) {
      this.flash = verify === 'ok' ? 'Email confirmed. Welcome! Create your first bot below.' : 'That link has expired or was already used. Sign in, or ask for a new link.';
      history.replaceState(null, '', '#account');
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
    if (!this.me) return this.renderSignIn();
    const lim = this.limits?.model;
    const mb = lim ? (lim.maxBytes / 1024 / 1024).toFixed(0) : '5';
    this.root.innerHTML = `
      <div class="account">
        <h2>My bots</h2>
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

    this.root.querySelector<HTMLFormElement>('.new-bot')!.addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = String(new FormData(e.target as HTMLFormElement).get('name') ?? '').trim();
      try {
        const r = await api<{ bot: MyBot; secret: string }>('api/bots', { body: { name, characterId: 'marco', variant: 0 } });
        this.secretShown = { botId: r.bot.botId, secret: r.secret };
        this.flash = '';
        await this.load();
      } catch (err) {
        this.say((err as Error).message);
      }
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
    const env = `BOT_ID=${s.botId}\nBOT_SECRET=${s.secret}`;
    return `
      <div class="secret-box">
        <div><b>Save this secret now.</b> It is shown only once; if you lose it, make a new one.</div>
        <pre class="secret-env">${esc(env)}</pre>
        <div class="muted small">Try it with the example bot: <code>BOT_ID=… BOT_SECRET=… npm run bot</code></div>
        <div class="sb-actions"><button class="copy-secret">Copy</button><button class="hide-secret">I saved it</button></div>
      </div>`;
  }

  private renderSignIn() {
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
        <p class="muted">Humans sign in to own bots and to see their own bots' cards while watching. Your name is shown under your bots at the table, with a green dot while you are here.</p>
        ${flash}
        <form class="acc-form login">
          <label>Email <input name="email" type="email" required autocomplete="email" value="${esc(this.pendingEmail)}"></label>
          ${signup ? '<label>Name shown under your bots <input name="name" required minlength="3" maxlength="24" autocomplete="nickname"></label>' : ''}
          <label>Password <input name="password" type="password" required ${signup ? 'minlength="8" autocomplete="new-password"' : 'autocomplete="current-password"'}></label>
          <button class="primary">${signup ? 'Create account' : 'Sign in'}</button>
          <p class="muted small">${signup
            ? 'We send you a link to confirm your email. Already have an account? <a href="#account" class="switch">Sign in</a>'
            : 'New here? <a href="#account" class="switch">Create an account</a> · Waiting for your link? <a href="#account" class="resend-link">Send it again</a>'}</p>
        </form>
      </div>`;
    const form = this.root.querySelector<HTMLFormElement>('.login')!;
    this.root.querySelector('.switch')!.addEventListener('click', (e) => { e.preventDefault(); this.mode = signup ? 'login' : 'signup'; this.say(''); });
    this.root.querySelector('.resend-link')?.addEventListener('click', (e) => {
      e.preventDefault();
      this.pendingEmail = String(new FormData(form).get('email') ?? '').trim();
      if (!this.pendingEmail) return this.say('Enter your email first.');
      this.mode = 'sent';
      void api<{ message: string }>('api/resend-verification', { body: { email: this.pendingEmail } }).then((r) => this.say(r.message), (err) => this.say(err.message));
    });
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      const email = String(fd.get('email') ?? '').trim();
      try {
        if (signup) {
          const r = await api<{ message: string }>('api/signup', { body: { email, name: fd.get('name'), password: fd.get('password') } });
          this.pendingEmail = email;
          this.mode = 'sent';
          this.say(r.message.startsWith('We sent') ? '' : r.message);
        } else {
          await api('api/login', { body: { email, password: fd.get('password') } });
          this.flash = '';
          await this.load();
        }
      } catch (err) {
        if (err instanceof ApiError && err.code === 'not_verified') {
          this.pendingEmail = email;
          this.mode = 'sent';
        }
        this.say((err as Error).message);
      }
    });
  }
}
