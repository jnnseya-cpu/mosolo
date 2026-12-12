/**
 * Audit de sécurité du 12/12/2026 — socle : sérialiseur sans pollution de prototype, bouclier (IPv6 par /64, mémoire
 * plafonnée, journal agrégé), jeton de collecte des métriques réellement utilisable, ancre d'audit absente refusée,
 * clé des jetons de session exigée en production.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { AuditLog } from '../src/core/audit.js';
import { ConfigurationError } from '../src/core/auth.js';
import { BOUCLIER_MAX_ETATS, Bouclier, cleAdresse } from '../src/core/bouclier.js';
import { ManualClock } from '../src/core/clock.js';
import { MemoryAuditAnchor } from '../src/persistence/anchor.js';
import { assertBootSecrets } from '../src/persistence/boot.js';
import { decodeDoc, encodeDoc } from '../src/persistence/codec.js';
import { PersistenceRuntime } from '../src/persistence/runtime.js';
import { MemorySnapshotStore } from '../src/persistence/store.js';
import { createSoclePlugin } from '../src/plugins/socle/plugin.js';
import { DEFAULT_RATE_LIMITS } from '../src/plugins/socle/rate-limit.js';
import { DEFAULT_PLUGINS } from '../src/plugins/index.js';

const TOUCHED = ['MOSOLO_DEMO_MODE', 'MOSOLO_METRICS_TOKEN', 'MOSOLO_ANCRE_REINITIALISATION'];
const saved = Object.fromEntries(TOUCHED.map((k) => [k, process.env[k]]));
afterEach(() => { for (const k of TOUCHED) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

describe('Sérialiseur : jamais de remplacement de prototype', () => {
  it('__proto__, constructor et prototype ignorés au décodage et à l’encodage', () => {
    const altere = JSON.parse('{"id":"X-1","__proto__":{"admin":true},"constructor":{"prototype":{"pollue":1}},"prototype":1,"nested":{"__proto__":{"admin":true}}}');
    const d = decodeDoc(altere) as Record<string, unknown> & { nested: Record<string, unknown> };
    expect(d.id).toBe('X-1');
    expect(Object.getPrototypeOf(d)).toBe(Object.prototype);
    expect((d as { admin?: unknown }).admin).toBeUndefined();
    expect((d.nested as { admin?: unknown }).admin).toBeUndefined();
    expect(Object.keys(d)).toEqual(['id', 'nested']);
    expect(({} as { pollue?: unknown }).pollue).toBeUndefined();
    const e = encodeDoc(altere) as Record<string, unknown>;
    expect(Object.keys(e)).toEqual(['id', 'nested']);
  });
});

describe('Bouclier : IPv6 par préfixe /64, mémoire plafonnée, journal agrégé', () => {
  const contexte = () => {
    const clock = new ManualClock('2026-12-12T09:00:00.000Z');
    const actions: string[] = [];
    return { clock, actions, ctx: { clock, audit: { append: (i: { action: string }) => { actions.push(i.action); } } as unknown as AuditLog, alerts: { raiseOnce: () => null } } };
  };
  const requete = (ip: string, url = '/.env') => ({ ip, url, method: 'GET', headers: {}, id: 'r' });

  it('clé d’adresse : IPv6 regroupée par /64, IPv4 mappée ramenée à l’IPv4', () => {
    expect(cleAdresse('2001:db8:aa:bb:1:2:3:4')).toBe('2001:db8:aa:bb::/64');
    expect(cleAdresse('2001:db8:aa:bb::99')).toBe('2001:db8:aa:bb::/64');
    expect(cleAdresse('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(cleAdresse('::ffff:41.243.10.20')).toBe('41.243.10.20');
    expect(cleAdresse('41.243.10.20')).toBe('41.243.10.20');
  });

  it('un attaquant qui change d’adresse dans son /64 est bloqué ; un seul événement « refus » par fenêtre, le blocage porte le nombre', () => {
    const { ctx, actions } = contexte();
    const b = new Bouclier(ctx, {});
    for (let i = 1; i <= 5; i++) b.examiner(requete(`2001:db8:aa:bb::${i}`));
    expect(b.examiner(requete('2001:db8:aa:bb::ffff', '/v1/public/ou-va-votre-argent'))).toMatchObject({ refus: true, code: 'ACCES_BLOQUE_TEMPORAIREMENT' });
    expect(b.examiner(requete('2001:db8:aa:cc::1', '/v1/public/ou-va-votre-argent'))).toEqual({ refus: false });
    expect(actions.filter((a) => a === 'securite.bouclier.refus')).toHaveLength(1);
    expect(actions.filter((a) => a === 'securite.bouclier.blocage')).toHaveLength(1);
  });

  it(`table des adresses plafonnée à ${BOUCLIER_MAX_ETATS} entrées (les plus anciennes oubliées)`, () => {
    const { ctx } = contexte();
    const b = new Bouclier(ctx, {});
    for (let i = 0; i < BOUCLIER_MAX_ETATS + 50; i++) b.examiner(requete(`10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`));
    expect(b.taille()).toBeLessThanOrEqual(BOUCLIER_MAX_ETATS);
  }, 60_000);
});

describe('Jeton de collecte des métriques', () => {
  it('jeton valide ⇒ 200 (même avec le fournisseur d’identité chargé) ; jeton erroné ⇒ 401 ; le jeton ne vaut que sur cette route', async () => {
    const TOKEN = 'jeton-de-collecte-prometheus-0123456789';
    process.env.MOSOLO_METRICS_TOKEN = TOKEN;
    const app = buildApp({ clock: new ManualClock('2026-12-12T09:00:00.000Z'), seed: true, plugins: DEFAULT_PLUGINS, secrets: { auditHmacKey: 'k', providerSecrets: {}, commsProviderKeys: {} } });
    await app.ready();
    const get = (url: string, bearer: string) => app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${bearer}` } });
    const ok = await get('/v1/plateforme/metrics', TOKEN);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.headers['content-type']).toMatch(/text\/plain/);
    expect((await get('/v1/plateforme/metrics', 'jeton-errone-0000000000000000000')).statusCode).toBe(401);
    expect((await get('/v1/plateforme/supervision', TOKEN)).statusCode).toBe(401);
    await app.close();
  });
});

describe('Ancre externe absente alors que la base contient un journal d’audit', () => {
  const AUDIT_KEY = 'cle-audit-reelle-de-test-0123456789abcdef';
  const SECRETS = { auditHmacKey: AUDIT_KEY, providerSecrets: { 'mm-operator-a': 'secret-reel-operateur-a-0123456789', 'bank-a': 'secret-reel-banque-a-0123456789', 'card-gateway': 'secret-reel-passerelle-carte-0123456789' }, commsProviderKeys: {} };
  async function demarrer(store: MemorySnapshotStore, anchor: MemoryAuditAnchor, opts: { motif?: string } = {}) {
    const rt = await PersistenceRuntime.open(store, { anchor, ...(opts.motif ? { anchorReinitialisationReason: opts.motif } : {}) });
    const app = buildApp({ clock: new ManualClock('2026-12-12T09:00:00.000Z'), connectorEnv: {}, seed: false, secrets: SECRETS, plugins: [createSoclePlugin({ persistence: rt, rateLimit: { ...DEFAULT_RATE_LIMITS, enabled: false } })] });
    await app.ready();
    return { rt, app };
  }

  it('hors démonstration : démarrage refusé ; réinitialisation motivée ⇒ démarrage et événement tracé', async () => {
    process.env.MOSOLO_DEMO_MODE = 'false';
    const store = new MemorySnapshotStore();
    const premier = await demarrer(store, new MemoryAuditAnchor(AUDIT_KEY));
    premier.app.ctx.audit.append({ actor: { kind: 'system', id: 'amorcage' }, action: 'test.amorcage', resourceType: 'test' });
    await premier.rt.flush();
    await premier.app.close();
    // Fichier d'ancre perdu (nouvelle ancre vide) : refus clair.
    await expect(demarrer(store, new MemoryAuditAnchor(AUDIT_KEY))).rejects.toThrow(/Ancre externe.*ABSENTE[\s\S]*MOSOLO_ANCRE_REINITIALISATION/);
    // Réinitialisation explicite et motivée : démarrage, événement dans la chaîne.
    const repris = await demarrer(store, new MemoryAuditAnchor(AUDIT_KEY), { motif: 'Ancre perdue lors de la migration du serveur — enquête n° SEC-2026-12' });
    const ev = repris.app.ctx.audit.list({ action: 'audit.anchor.reinitialised' }).items;
    expect(ev).toHaveLength(1);
    expect(ev[0]!.details).toMatchObject({ accepted: 'MOSOLO_ANCRE_REINITIALISATION', motif: expect.stringMatching(/migration/) });
    await repris.app.close();
  });
});

describe('Démarrage de production : clé des jetons de session obligatoire', () => {
  it('NODE_ENV=production sans MOSOLO_JWT_PRIVATE_KEY : refus nommant la variable', () => {
    expect(() => assertBootSecrets({ NODE_ENV: 'production' })).toThrow(ConfigurationError);
    expect(() => assertBootSecrets({ NODE_ENV: 'production' })).toThrow(/MOSOLO_JWT_PRIVATE_KEY/);
  });
});
