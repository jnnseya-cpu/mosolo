/**
 * Audit de sécurité du 12/12/2026 — constat 3 : déni de service par calcul (scrypt synchrone sur /v1/auth/login, y
 * compris l'empreinte leurre, et dans le garde d'accès à la démonstration pour chaque en-tête Basic).
 * Ajout : scrypt asynchrone + budget de tentatives par IP (10 par minute — par défaut, à confirmer) vérifié AVANT
 * toute dérivation ; 429 avec Retry-After au-delà ; les autres adresses ne sont pas affectées.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { ManualClock } from '../src/core/clock.js';
import { DEMO_ACCESS_COOKIE } from '../src/core/demo-gate.js';
import { createSoclePlugin } from '../src/plugins/socle/plugin.js';
import { DEFAULT_ATTEMPT_BUDGET, DEFAULT_RATE_LIMITS, TokenBucket, attemptBudgetFromEnv } from '../src/plugins/socle/rate-limit.js';
import { DEMO_PASSWORD } from '../src/plugins/socle/service.js';
import { hashPassword, hashPasswordAsync, verifyPassword, verifyPasswordAsync } from '../src/plugins/socle/tokens.js';

const SECRETS = { auditHmacKey: 'test-audit-key', providerSecrets: { 'mm-operator-a': 'test-secret-mm-operator-a' }, commsProviderKeys: {} };

afterEach(() => {
  delete process.env.MOSOLO_DEMO_ACCESS_PASSWORD;
  process.env.MOSOLO_DEMO_MODE = 'true';
});

describe('Budget de tentatives par IP (audit du 12/12/2026)', () => {
  it('valeurs par défaut (à confirmer) et seau à jetons : recharge progressive', () => {
    expect(DEFAULT_ATTEMPT_BUDGET).toEqual({ capacity: 10, refillMs: 60_000 });
    expect(attemptBudgetFromEnv({}).capacity).toBe(10);
    expect(attemptBudgetFromEnv({ MOSOLO_TENTATIVES_PAR_MINUTE: '20' }).capacity).toBe(20);
    const b = new TokenBucket(10, 60_000);
    for (let i = 0; i < 10; i++) expect(b.take('ip:a', 0).allowed).toBe(true);
    const denied = b.take('ip:a', 0);
    expect(denied).toEqual({ allowed: false, retryAfterS: 6 });
    expect(b.take('ip:b', 0).allowed).toBe(true);
    expect(b.take('ip:a', 6_000).allowed).toBe(true);
    expect(b.take('ip:a', 6_000).allowed).toBe(false);
  });

  it('connexion par mot de passe : 11e tentative de la minute refusée (429 + Retry-After) AVANT toute vérification ; autre IP admise', async () => {
    const clock = new ManualClock('2026-12-12T09:00:00.000Z');
    // Limitation générale désactivée : seul le nouveau budget est éprouvé (il reste actif même si MOSOLO_RATE_LIMIT=off).
    const app = buildApp({ clock, secrets: SECRETS, plugins: [createSoclePlugin({ rateLimit: { ...DEFAULT_RATE_LIMITS, enabled: false }, persistence: null })] });
    await app.ready();
    const login = (ip: string, login: string, password: string) => app.inject({
      method: 'POST', url: '/v1/auth/login', remoteAddress: ip, headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ method: 'password', login, password }),
    });
    // Identifiants inconnus variés (aucun verrouillage par compte) : seul le budget par IP s'applique.
    for (let i = 0; i < 10; i++) expect((await login('203.0.113.7', `inconnu-${i}`, 'x')).statusCode).toBe(401);
    const failedBefore = app.ctx.audit.list({ action: 'auth.login.failed' }).total;
    const throttled = await login('203.0.113.7', 'inconnu-10', 'x');
    expect(throttled.statusCode).toBe(429);
    expect(throttled.json()).toMatchObject({ code: 'LOGIN_ATTEMPTS_THROTTLED' });
    expect(Number(throttled.headers['retry-after'])).toBeGreaterThan(0);
    // Refus avant toute vérification du mot de passe : aucun nouvel échec d'identifiant journalisé.
    expect(app.ctx.audit.list({ action: 'auth.login.failed' }).total).toBe(failedBefore);
    expect(app.ctx.audit.list({ action: 'auth.login.ip_throttled' }).total).toBe(1);
    // Même avec le bon mot de passe : refusé depuis cette adresse ; une autre adresse se connecte normalement.
    expect((await login('203.0.113.7', 'u-guichet', DEMO_PASSWORD)).statusCode).toBe(429);
    expect((await login('198.51.100.20', 'u-guichet', DEMO_PASSWORD)).statusCode).toBe(200);
    // Recharge : une minute plus tard, l'adresse retrouve son budget.
    clock.advance(60_000);
    expect((await login('203.0.113.7', 'u-guichet', DEMO_PASSWORD)).statusCode).toBe(200);
    await app.close();
  });

  it('garde d’accès à la démonstration : tentatives Basic bornées par IP (429) ; bon mot de passe d’une autre adresse et témoin admis', async () => {
    const PASSWORD = 'essai-demo-acces-0001';
    process.env.MOSOLO_DEMO_ACCESS_PASSWORD = PASSWORD;
    const app = buildApp({ plugins: [], secrets: { auditHmacKey: 'test-audit-key', providerSecrets: {}, commsProviderKeys: {} } });
    await app.ready();
    const basic = (p: string) => `Basic ${Buffer.from(`gouvernorat:${p}`).toString('base64')}`;
    const get = (ip: string, headers: Record<string, string>) => app.inject({ method: 'GET', url: '/v1/obligations', remoteAddress: ip, headers: { 'x-demo-user': 'u-contribuable', ...headers } });
    for (let i = 0; i < 10; i++) expect((await get('203.0.113.9', { authorization: basic(`mauvais-${i}-xxxxxxxx`) })).statusCode).toBe(401);
    const throttled = await get('203.0.113.9', { authorization: basic('encore-un-mauvais-mdp') });
    expect(throttled.statusCode).toBe(429);
    expect(throttled.json()).toMatchObject({ code: 'DEMO_ACCESS_THROTTLED' });
    expect(Number(throttled.headers['retry-after'])).toBeGreaterThan(0);
    expect(throttled.body).not.toContain(PASSWORD);
    const ok = await get('198.51.100.21', { authorization: basic(PASSWORD) });
    expect(ok.statusCode).toBe(200);
    // Le témoin (aucune dérivation) n'est pas compté : admis même depuis l'adresse épuisée.
    const cookie = String(ok.headers['set-cookie']).split(';')[0]!;
    expect(cookie.startsWith(`${DEMO_ACCESS_COOKIE}=`)).toBe(true);
    expect((await get('203.0.113.9', { cookie })).statusCode).toBe(200);
    await app.close();
  });

  it('scrypt asynchrone : mêmes empreintes que la version synchrone (compatibilité des comptes existants)', async () => {
    const h = hashPassword('Mot-de-passe-2026');
    expect(await verifyPasswordAsync('Mot-de-passe-2026', h)).toBe(true);
    expect(await verifyPasswordAsync('autre', h)).toBe(false);
    const h2 = await hashPasswordAsync('Mot-de-passe-2026');
    expect(verifyPassword('Mot-de-passe-2026', h2)).toBe(true);
  });
});
