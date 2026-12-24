/**
 * Audit de sécurité du 12/12/2026 — constat 1 : force brute des codes SMS sans budget cumulé.
 * Ajout : budget CUMULÉ d'échecs par numéro (10 par 24 h — par défaut, à confirmer par le maître d'ouvrage) ; au-delà,
 * connexion par ce numéro suspendue pour le reste de la fenêtre et alerte ; réponse identique numéro connu ou inconnu.
 */
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { ManualClock } from '../src/core/clock.js';
import { createSoclePlugin } from '../src/plugins/socle/plugin.js';
import { DEFAULT_RATE_LIMITS } from '../src/plugins/socle/rate-limit.js';
import { MAX_PHONE_CODE_FAILURES } from '../src/plugins/socle/service.js';

const SECRETS = { auditHmacKey: 'test-audit-key', providerSecrets: { 'mm-operator-a': 'test-secret-mm-operator-a' }, commsProviderKeys: {} };
const KNOWN = '+243810000001';
const UNKNOWN = '+243899999990';

async function setup() {
  const clock = new ManualClock('2026-12-12T09:00:00.000Z');
  const app = buildApp({ clock, secrets: SECRETS, plugins: [createSoclePlugin({ rateLimit: { ...DEFAULT_RATE_LIMITS, enabled: false }, persistence: null })] });
  await app.ready();
  const post = (url: string, body: unknown) => app.inject({ method: 'POST', url, headers: { 'content-type': 'application/json' }, payload: JSON.stringify(body) });
  return { app, clock, post };
}

type Post = Awaited<ReturnType<typeof setup>>['post'];

async function ask(post: Post, phone: string) {
  const r = await post('/v1/auth/login', { method: 'phone', phone });
  return { status: r.statusCode, body: r.json() as { challengeId: string; demoCode: string; code?: string } };
}

/** Épuise le budget : deux défis × 5 codes faux. Trace des statuts et codes d'erreur (comparaison connu / inconnu). */
async function bruteForce(post: Post, phone: string): Promise<string[]> {
  const trace: string[] = [];
  for (let round = 0; round < 2; round++) {
    const ch = await ask(post, phone);
    trace.push(`login:${ch.status}`);
    const wrong = ch.body.demoCode === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) {
      const r = await post('/v1/auth/otp', { challengeId: ch.body.challengeId, code: wrong });
      trace.push(`otp:${r.statusCode}:${(r.json() as { code: string }).code}`);
    }
  }
  const after = await post('/v1/auth/login', { method: 'phone', phone });
  trace.push(`login:${after.statusCode}:${(after.json() as { code?: string }).code ?? ''}`);
  return trace;
}

describe('Codes SMS : budget cumulé d’échecs par numéro (audit du 12/12/2026)', () => {
  it('au-delà du budget, la connexion par ce numéro est suspendue (429) et une alerte est levée ; levée après la fenêtre', async () => {
    const { app, clock, post } = await setup();
    const trace = await bruteForce(post, KNOWN);
    expect(MAX_PHONE_CODE_FAILURES).toBe(10);
    expect(trace.at(-1)).toBe('login:429:OTP_LOCKED');
    expect(app.ctx.alerts.alerts.all().filter((a) => a.type === 'OTP_SMS_FORCE_BRUTE')).toHaveLength(1);
    // Aucune trace du numéro en clair dans l'alerte.
    expect(JSON.stringify(app.ctx.alerts.alerts.all())).not.toContain('810000001');
    // Toujours suspendu quelques heures plus tard (fenêtre cumulée, pas la fenêtre de 15 min des envois).
    clock.advance(6 * 3_600_000);
    expect((await ask(post, KNOWN)).status).toBe(429);
    // Fenêtre écoulée : le titulaire se reconnecte normalement.
    clock.advance(18 * 3_600_000 + 60_000);
    const ch = await ask(post, KNOWN);
    expect(ch.status).toBe(200);
    const ok = await post('/v1/auth/otp', { challengeId: ch.body.challengeId, code: ch.body.demoCode });
    expect(ok.statusCode).toBe(200);
    await app.close();
  });

  it('un défi ouvert ne permet plus d’essai une fois le budget atteint', async () => {
    const { app, post } = await setup();
    // 9 échecs : un défi épuisé (5) + 4 sur un second.
    const a = await ask(post, KNOWN);
    const wrongA = a.body.demoCode === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) await post('/v1/auth/otp', { challengeId: a.body.challengeId, code: wrongA });
    const b = await ask(post, KNOWN);
    const wrongB = b.body.demoCode === '000000' ? '111111' : '000000';
    for (let i = 0; i < 4; i++) expect((await post('/v1/auth/otp', { challengeId: b.body.challengeId, code: wrongB })).statusCode).toBe(401);
    // Dixième échec : défi clos, le bon code n'est plus accepté.
    const tenth = await post('/v1/auth/otp', { challengeId: b.body.challengeId, code: wrongB });
    expect(tenth.json()).toMatchObject({ code: 'CHALLENGE_EXHAUSTED' });
    expect((await post('/v1/auth/otp', { challengeId: b.body.challengeId, code: b.body.demoCode })).statusCode).toBe(401);
    await app.close();
  });

  it('numéro inconnu : exactement la même séquence de réponses qu’un numéro connu (aucune énumération)', async () => {
    const k = await setup();
    const known = await bruteForce(k.post, KNOWN);
    await k.app.close();
    const u = await setup();
    const unknown = await bruteForce(u.post, UNKNOWN);
    expect(unknown).toEqual(known);
    expect(u.app.ctx.alerts.alerts.all().filter((a) => a.type === 'OTP_SMS_FORCE_BRUTE')).toHaveLength(1);
    await u.app.close();
  });

  it('chemin légitime : quelques erreurs de saisie puis le bon code — connexion acceptée', async () => {
    const { app, post } = await setup();
    const ch = await ask(post, KNOWN);
    const wrong = ch.body.demoCode === '000000' ? '111111' : '000000';
    for (let i = 0; i < 3; i++) expect((await post('/v1/auth/otp', { challengeId: ch.body.challengeId, code: wrong })).statusCode).toBe(401);
    expect((await post('/v1/auth/otp', { challengeId: ch.body.challengeId, code: ch.body.demoCode })).statusCode).toBe(200);
    expect(app.ctx.alerts.alerts.all().some((a) => a.type === 'OTP_SMS_FORCE_BRUTE')).toBe(false);
    await app.close();
  });
});
