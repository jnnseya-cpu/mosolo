/**
 * Audit de sécurité du 12/12/2026 — constats 2 et 6 :
 *  - verrouillage du mot de passe : un tiers pouvait verrouiller indéfiniment un compte connu, et seuls les
 *    identifiants existants recevaient 429 (énumération). Désormais : même compteur pour un identifiant inconnu, et le
 *    titulaire passe un verrouillage en présentant ENSEMBLE le bon mot de passe et un TOTP valide ;
 *  - identifiants de démonstration (`demo: true`) refusés hors démonstration ; lignes `"demo": true` reconnues comme
 *    données de démonstration par la persistance.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { ManualClock } from '../src/core/clock.js';
import { lignesDemonstration } from '../src/persistence/runtime.js';
import { createSoclePlugin, type SocleService } from '../src/plugins/socle/plugin.js';
import { DEFAULT_RATE_LIMITS } from '../src/plugins/socle/rate-limit.js';
import { DEMO_PASSWORD, demoTotpSecret } from '../src/plugins/socle/service.js';
import { hashPassword, totp } from '../src/plugins/socle/tokens.js';

const SECRETS = { auditHmacKey: 'test-audit-key', providerSecrets: { 'mm-operator-a': 'test-secret-mm-operator-a' }, commsProviderKeys: {} };

afterEach(() => {
  process.env.MOSOLO_DEMO_MODE = 'true';
});

async function setup(opts: { demoCredentials?: boolean } = {}) {
  const clock = new ManualClock('2026-12-12T09:00:00.000Z');
  const plugin = createSoclePlugin({
    rateLimit: { ...DEFAULT_RATE_LIMITS, enabled: false }, persistence: null,
    // Budget par IP neutralisé ici : ce fichier éprouve le verrouillage par compte (budget : securite-auth-dos).
    idp: { attemptBudget: false, ...(opts.demoCredentials !== undefined ? { demoCredentials: opts.demoCredentials } : {}) },
  });
  const app = buildApp({ clock, secrets: SECRETS, plugins: [plugin] });
  await app.ready();
  const post = (url: string, body: unknown) => app.inject({ method: 'POST', url, headers: { 'content-type': 'application/json' }, payload: JSON.stringify(body) });
  return { app, clock, post, svc: app.ctx.ext.socle as SocleService };
}

type Post = Awaited<ReturnType<typeof setup>>['post'];
const pwd = (post: Post, login: string, password: string, extra: Record<string, unknown> = {}) => post('/v1/auth/login', { method: 'password', login, password, ...extra });

describe('Verrouillage du mot de passe (audit du 12/12/2026)', () => {
  it('identifiant inconnu : même séquence 401 … 429 qu’un identifiant connu (aucune énumération)', async () => {
    const { app, post } = await setup();
    const seq = async (login: string) => {
      const out: string[] = [];
      for (let i = 0; i < 6; i++) {
        const r = await pwd(post, login, 'mauvais-mot-de-passe');
        out.push(`${r.statusCode}:${(r.json() as { code: string }).code}`);
      }
      return out;
    };
    const known = await seq('u-guichet');
    const unknown = await seq('personne-inconnue');
    expect(known.at(-1)).toBe('429:LOGIN_TEMPORARILY_LOCKED');
    expect(unknown).toEqual(known);
    // Même détail (durée annoncée) dans les deux cas.
    const k = (await pwd(post, 'u-guichet', 'x')).json() as { detail: string; retryAfter?: number };
    const u = (await pwd(post, 'personne-inconnue', 'x')).json() as { detail: string };
    expect(u.detail).toBe(k.detail);
    expect(app.ctx.audit.list({ action: 'auth.login.locked' }).total).toBe(2);
    await app.close();
  });

  it('compte verrouillé par un tiers : le titulaire passe avec mot de passe ET TOTP valides ; tout autre essai reçoit le même 429', async () => {
    const { app, clock, post } = await setup();
    for (let i = 0; i < 5; i++) await pwd(post, 'u-guichet', 'devinette');
    const locked = await pwd(post, 'u-guichet', DEMO_PASSWORD);
    expect(locked.statusCode).toBe(429);
    const code = totp(demoTotpSecret('u-guichet'), clock.now());
    const wrongCode = code === '000000' ? '111111' : '000000';
    // Mot de passe juste + TOTP faux, ou mot de passe faux + TOTP juste : réponse identique (rien n'est révélé).
    const a = await pwd(post, 'u-guichet', DEMO_PASSWORD, { totp: wrongCode });
    const b = await pwd(post, 'u-guichet', 'devinette', { totp: code });
    expect([a.statusCode, b.statusCode]).toEqual([429, 429]);
    expect((a.json() as { code: string }).code).toBe('LOGIN_TEMPORARILY_LOCKED');
    expect((b.json() as { code: string }).code).toBe('LOGIN_TEMPORARILY_LOCKED');
    // Les deux facteurs ensemble : session ouverte au niveau MFA.
    const ok = await pwd(post, 'u-guichet', DEMO_PASSWORD, { totp: code });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ acr: 'urn:mosolo:acr:mfa', user: { id: 'u-guichet' }, accessToken: expect.any(String) });
    expect(app.ctx.audit.list({ action: 'auth.login.lock_bypass' }).total).toBe(1);
    expect(app.ctx.alerts.alerts.all().some((x) => x.type === 'CONNEXION_PENDANT_VERROUILLAGE')).toBe(true);
    // Anti-rejeu : le même pas TOTP ne sert pas deux fois ; le verrouillage reste en place pour la devinette.
    expect((await pwd(post, 'u-guichet', DEMO_PASSWORD, { totp: code })).statusCode).toBe(429);
    expect((await pwd(post, 'u-guichet', DEMO_PASSWORD)).statusCode).toBe(429);
    // Fin du verrouillage : parcours ordinaire inchangé.
    clock.advance(16 * 60_000);
    const r1 = await pwd(post, 'u-guichet', DEMO_PASSWORD);
    expect(r1.statusCode).toBe(200);
    const r2 = await post('/v1/auth/otp', { challengeId: (r1.json() as { challengeId: string }).challengeId, code: totp(demoTotpSecret('u-guichet'), clock.now()) });
    expect(r2.statusCode).toBe(200);
    await app.close();
  });

  it('identifiant inconnu verrouillé : un TOTP quelconque ne change rien (même 429)', async () => {
    const { app, post } = await setup();
    for (let i = 0; i < 5; i++) await pwd(post, 'personne-inconnue', 'x');
    const r = await pwd(post, 'personne-inconnue', 'x', { totp: '123456' });
    expect(r.statusCode).toBe(429);
    expect(r.json()).toMatchObject({ code: 'LOGIN_TEMPORARILY_LOCKED' });
    await app.close();
  });
});

describe('Identifiants de démonstration hors démonstration (audit du 12/12/2026)', () => {
  it('une ligne `demo: true` (base restaurée) est refusée hors démonstration ; un compte réel enrôlé fonctionne', async () => {
    // Annuaire construit, aucun identifiant de démonstration semé ; puis le serveur fonctionne hors démonstration.
    const { app, clock, post, svc } = await setup({ demoCredentials: false });
    process.env.MOSOLO_DEMO_MODE = 'false';
    expect(app.ctx.users.get('u-tresor')).toBeDefined();
    // Identifiant de démonstration tel qu'il serait relu d'une base remplie par une démonstration.
    svc.idp.credentials.insert({
      id: 'u-tresor', login: 'u-tresor', passwordHash: hashPassword(DEMO_PASSWORD), totpSecret: demoTotpSecret('u-tresor'),
      failedAttempts: 0, demo: true, createdAt: clock.now().toISOString(),
    });
    const refused = await pwd(post, 'u-tresor', DEMO_PASSWORD);
    expect(refused.statusCode).toBe(401);
    expect(refused.json()).toMatchObject({ code: 'INVALID_CREDENTIALS' });
    expect(app.ctx.audit.list({ action: 'auth.login.failed' }).items.some((e) => (e.details as { reason?: string }).reason === 'DEMO_CREDENTIAL_OUTSIDE_DEMO')).toBe(true);
    // Compte réel (demo: false) : parcours inchangé.
    const e = svc.idp.enrolWorkAccount('u-guichet', 'Mot-de-passe-reel-2026');
    const r1 = await pwd(post, 'u-guichet', 'Mot-de-passe-reel-2026');
    expect(r1.statusCode).toBe(200);
    const r2 = await post('/v1/auth/otp', { challengeId: (r1.json() as { challengeId: string }).challengeId, code: totp(e.totpSecret, clock.now()) });
    expect(r2.statusCode).toBe(200);
    await app.close();
  });

  it('en démonstration, les identifiants de démonstration restent acceptés', async () => {
    const { app, post } = await setup();
    expect((await pwd(post, 'u-tresor', DEMO_PASSWORD)).statusCode).toBe(200);
    await app.close();
  });

  it('persistance : une ligne portant `"demo": true` est une ligne de démonstration', () => {
    const rows = [
      { repo: 'ext.socle.idp.credentials', id: 'u-tresor', seq: 1, doc: { login: 'u-tresor', demo: true } },
      { repo: 'ext.socle.idp.credentials', id: 'u-guichet', seq: 2, doc: { login: 'u-guichet', demo: false } },
      { repo: 'rules', id: 'R-2026-001', seq: 3, doc: { code: 'IRL-2026' } },
    ];
    expect(lignesDemonstration(rows as never).map((r) => r.id)).toEqual(['u-tresor']);
  });
});
