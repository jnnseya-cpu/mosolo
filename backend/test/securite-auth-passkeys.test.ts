/**
 * Audit de sécurité du 12/12/2026 — constats 4 et 5 (clés d'accès FIDO2 / WebAuthn) :
 *  - une session de SECOURS TOTP (code éventuellement hameçonné) pouvait enregistrer une nouvelle clé d'accès :
 *    désormais, clé obligatoire ⇒ session PHR exigée ; session de secours ⇒ refus tant que le compte a (ou a eu) une clé ;
 *  - les options de connexion par clé révélaient l'existence du compte et ses identifiants de clé : un identifiant
 *    inconnu, ou sans clé, reçoit désormais des options de même forme (identifiant leurre déterministe).
 */
import type { FastifyRequest } from 'fastify';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { ManualClock } from '../src/core/clock.js';
import { createSoclePlugin, type SocleService } from '../src/plugins/socle/plugin.js';
import { DEFAULT_RATE_LIMITS } from '../src/plugins/socle/rate-limit.js';
import { DEMO_PASSWORD, demoTotpSecret } from '../src/plugins/socle/service.js';
import { totp } from '../src/plugins/socle/tokens.js';

const SECRETS = { auditHmacKey: 'test-audit-key', providerSecrets: { 'mm-operator-a': 'test-secret-mm-operator-a' }, commsProviderKeys: {} };
const FAKE_REQ = { ip: '127.0.0.1', headers: {} } as unknown as FastifyRequest;

async function setup() {
  const clock = new ManualClock('2026-12-12T09:00:00.000Z');
  const app = buildApp({ clock, secrets: SECRETS, plugins: [createSoclePlugin({ rateLimit: { ...DEFAULT_RATE_LIMITS, enabled: false }, persistence: null, idp: { attemptBudget: false } })] });
  await app.ready();
  const req = (method: string, url: string, o: { token?: string; body?: unknown } = {}) => app.inject({
    method: method as 'POST', url,
    headers: { ...(o.token ? { authorization: `Bearer ${o.token}` } : {}), ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(o.body !== undefined ? { payload: JSON.stringify(o.body) } : {}),
  });
  const svc = app.ctx.ext.socle as SocleService;
  /** Clé d'accès déjà enregistrée par le titulaire (insérée directement : seule l'existence compte ici). */
  const addPasskey = (userId: string, id = `cle-${userId}-0001`) => svc.passkeys.passkeys.insert({
    id, userId, publicKey: 'AA', counter: 0, transports: ['internal'], label: 'Clé du titulaire', aaguid: '00000000-0000-0000-0000-000000000000',
    deviceType: 'singleDevice', backedUp: false, createdAt: clock.now().toISOString(),
  });
  /** Connexion mot de passe + TOTP (avec motif de secours si fourni). */
  const totpLogin = async (login: string, fallbackReason?: string) => {
    const r1 = await req('POST', '/v1/auth/login', { body: { method: 'password', login, password: DEMO_PASSWORD, ...(fallbackReason ? { fallbackReason } : {}) } });
    expect(r1.statusCode).toBe(200);
    clock.advance(30_000);
    const r2 = await req('POST', '/v1/auth/otp', { body: { challengeId: r1.json().challengeId, code: totp(demoTotpSecret(login), clock.now()) } });
    expect(r2.statusCode).toBe(200);
    return r2.json() as { accessToken: string; acr: string };
  };
  return { app, clock, req, svc, addPasskey, totpLogin };
}

describe('Enregistrement d’une clé d’accès (audit du 12/12/2026)', () => {
  it('session de secours TOTP : enregistrement refusé (options et vérification), alerte de révocation en secours', async () => {
    const { app, req, svc, addPasskey, totpLogin } = await setup();
    addPasskey('u-tresor');
    const fb = await totpLogin('u-tresor', 'Clé oubliée au bureau, intervention urgente');
    const opts = await req('POST', '/v1/auth/passkeys/registration', { token: fb.accessToken, body: {} });
    expect(opts.statusCode).toBe(403);
    expect(opts.json()).toMatchObject({ code: 'PASSKEY_FALLBACK_SESSION' });
    // Contournement : retirer la clé du titulaire puis enregistrer la sienne — toujours refusé, et la révocation alerte.
    const rev = await req('POST', '/v1/auth/passkeys/cle-u-tresor-0001/revoke', { token: fb.accessToken, body: { reason: 'Clé perdue en mission' } });
    expect(rev.statusCode).toBe(200);
    expect(app.ctx.alerts.alerts.all().some((a) => a.type === 'CLE_ACCES_REVOQUEE_EN_SECOURS' && a.severity === 'HIGH')).toBe(true);
    expect(svc.passkeys.active('u-tresor')).toHaveLength(0);
    expect((await req('POST', '/v1/auth/passkeys/registration', { token: fb.accessToken, body: {} })).json()).toMatchObject({ code: 'PASSKEY_FALLBACK_SESSION' });
    // Vérification d'un défi obtenu autrement : même refus.
    const ch = await svc.passkeys.registrationOptions(app.ctx.users.get('u-tresor')!);
    const verify = await req('POST', '/v1/auth/passkeys/registration/verify', { token: fb.accessToken, body: { challengeId: ch.challengeId, response: { id: 'x' } } });
    expect(verify.statusCode).toBe(403);
    expect(app.ctx.audit.list({ action: 'auth.passkey.registration_denied' }).total).toBeGreaterThanOrEqual(3);
    await app.close();
  });

  it('clé obligatoire : session MFA (ouverte avant l’enregistrement de la clé) refusée ; session PHR (clé) admise', async () => {
    const { app, req, svc, addPasskey, totpLogin } = await setup();
    const mfa = await totpLogin('u-tresor');
    addPasskey('u-tresor');
    expect(svc.idp.passkeyEnforced(app.ctx.users.get('u-tresor')!)).toBe(true);
    const denied = await req('POST', '/v1/auth/passkeys/registration', { token: mfa.accessToken, body: {} });
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toMatchObject({ code: 'PASSKEY_PHR_REQUIRED' });
    const phr = svc.idp.loginWithPasskey(app.ctx.users.get('u-tresor')!, 'cle-u-tresor-0001', FAKE_REQ);
    expect(phr.acr).toBe('urn:mosolo:acr:phr');
    const ok = await req('POST', '/v1/auth/passkeys/registration', { token: phr.accessToken, body: {} });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ challengeId: expect.any(String) });
    await app.close();
  });

  it('chemins légitimes inchangés : première clé depuis une session MFA ; compte non sensible muni d’une clé', async () => {
    const { app, req, addPasskey, totpLogin } = await setup();
    const tresor = await totpLogin('u-tresor');
    expect((await req('POST', '/v1/auth/passkeys/registration', { token: tresor.accessToken, body: {} })).statusCode).toBe(200);
    addPasskey('u-guichet');
    const guichet = await totpLogin('u-guichet');
    expect((await req('POST', '/v1/auth/passkeys/registration', { token: guichet.accessToken, body: {} })).statusCode).toBe(200);
    await app.close();
  });
});

describe('Options de connexion par clé : aucune énumération (audit du 12/12/2026)', () => {
  it('identifiant inconnu, compte sans clé, compte muni d’une clé : réponses de même forme ; leurre stable', async () => {
    const { app, req, addPasskey } = await setup();
    addPasskey('u-tresor', 'Q2xlUmVlbGxlVHJlc29y');
    type Opt = { challengeId: string; expiresAt: string; options: { allowCredentials?: { id: string; type: string; transports?: string[] }[]; challenge: string } };
    const ask = async (login: string) => (await req('POST', '/v1/auth/passkeys/authentication/options', { body: { login } })).json() as Opt;
    const known = await ask('u-tresor');
    const noKey = await ask('u-guichet');
    const unknown = await ask('personne-inconnue');
    const shape = (o: Opt) => ({ top: Object.keys(o).sort(), opts: Object.keys(o.options).sort(), n: o.options.allowCredentials?.length, cred: Object.keys(o.options.allowCredentials?.[0] ?? {}).sort() });
    expect(shape(unknown)).toEqual(shape(known));
    expect(shape(noKey)).toEqual(shape(known));
    expect(known.options.allowCredentials![0]!.id).toBe('Q2xlUmVlbGxlVHJlc29y');
    // Leurre : base64url, déterministe pour un identifiant, différent d'un identifiant à l'autre.
    expect(unknown.options.allowCredentials![0]!.id).toMatch(/^[A-Za-z0-9_-]{16,}$/);
    expect((await ask('personne-inconnue')).options.allowCredentials![0]!.id).toBe(unknown.options.allowCredentials![0]!.id);
    expect(noKey.options.allowCredentials![0]!.id).not.toBe(unknown.options.allowCredentials![0]!.id);
    // Sans identifiant : connexion par clé découvrable, comme auparavant.
    const none = (await req('POST', '/v1/auth/passkeys/authentication/options', { body: {} })).json() as Opt;
    expect(none.options.allowCredentials ?? []).toHaveLength(0);
    await app.close();
  });
});
