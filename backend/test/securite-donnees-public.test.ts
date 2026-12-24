/**
 * Sécurité des données — surfaces publiques (constats vérifiés du 12/12/2026) :
 *  2. transparence : seuil anti-ré-identification PAR DEVISE, trimestres clos seulement ;
 *  3. carte conducteur et attestation de situation : « authentique » seulement sur signature valide, sinon aucun détail ;
 *  4. gains des agents du stationnement : vue complète réservée (R01, R02, R03, R05, R38) ;
 *  6. traduction : budget quotidien de caractères par adresse ;
 *  7. inscription : une inscription non vérifiée ne bloque pas durablement le vrai titulaire du numéro ;
 *  8. signalements publics : plafonds par adresse et par cible, notifications regroupées ;
 * 11. cadastre public : aucun total qui révèle une commune masquée par soustraction ;
 * 12. tendances : révision active seulement, plafond par adresse, comptage agrégé.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { ManualClock } from '../src/core/clock.js';
import type { AppContext } from '../src/context.js';
import { DEFAULT_PLUGINS } from '../src/plugins/index.js';
import type { CitoyenService } from '../src/plugins/citoyen/service.js';
import { TransparenceService } from '../src/plugins/decision/transparence.js';
import type { PilotageService } from '../src/plugins/pilotage/service.js';
import type { TendancesService } from '../src/plugins/tendances/service.js';
import { PLAFOND_SIGNALEMENTS_CIBLE_JOUR, PLAFOND_SIGNALEMENTS_IP_JOUR } from '../src/plugins/integrite/service.js';
import { PLAFOND_EVENEMENTS_CLIENT_JOUR } from '../src/plugins/tendances/service.js';

const SECRETS = { auditHmacKey: 'k', providerSecrets: { 'mm-operator-a': 's' }, commsProviderKeys: {} };
const ENV_SAUVE = process.env.MOSOLO_TRADUCTION_PLAFOND_IP_JOUR;
afterEach(() => {
  if (ENV_SAUVE === undefined) delete process.env.MOSOLO_TRADUCTION_PLAFOND_IP_JOUR;
  else process.env.MOSOLO_TRADUCTION_PLAFOND_IP_JOUR = ENV_SAUVE;
});

async function full(opts: { plugins?: typeof DEFAULT_PLUGINS; seed?: boolean; iso?: string } = {}) {
  const clock = new ManualClock(opts.iso ?? '2026-09-26T09:00:00.000Z');
  const app = buildApp({ clock, plugins: opts.plugins ?? DEFAULT_PLUGINS, ...(opts.seed ? { seed: true } : {}), secrets: SECRETS });
  await app.ready();
  const req = (method: string, url: string, user?: string, body?: unknown, ip = '127.0.0.1') => app.inject({
    method: method as 'GET', url, remoteAddress: ip,
    headers: { ...(user ? { 'x-demo-user': user } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
  });
  return { app, clock, req };
}

describe('Transparence : seuil par devise, trimestres clos seulement', () => {
  const orders = (n: number, currency: string, prefix: string) => Array.from({ length: n }, (_, i) => ({
    status: 'RAPPROCHE', reconciledAt: '2026-08-10T10:00:00.000Z', taxpayerId: `${prefix}-${i}`, amount: { amount: '100.00', currency },
  }));
  const service = (iso: string, list: unknown[]) => new TransparenceService(
    { clock: new ManualClock(iso), ext: {} } as unknown as AppContext,
    () => ({ facts: () => ({ orders: list }) }) as unknown as PilotageService,
  );

  it('une devise sous le seuil est masquée, même si le trimestre dépasse le seuil au total', () => {
    const r = service('2026-10-15T09:00:00.000Z', [...orders(6, 'USD', 'A'), ...orders(2, 'CDF', 'B')]).shares('2026-T3');
    expect(r.suppressed).toBe(false);
    expect(r.suppressedCurrencies).toEqual(['CDF']);
    const devises = new Set(r.byCategory.flatMap((c) => c.amounts.map((m) => m.currency)));
    expect([...devises]).toEqual(['USD']);
  });

  it('toutes les devises sous le seuil ⇒ trimestre masqué', () => {
    const r = service('2026-10-15T09:00:00.000Z', [...orders(3, 'USD', 'A'), ...orders(3, 'CDF', 'B')]).shares('2026-T3');
    expect(r.suppressed).toBe(true);
    expect(r.byCategory).toEqual([]);
  });

  it('trimestre en cours ou futur refusé (409 PERIOD_NOT_CLOSED)', () => {
    const s = service('2026-09-26T09:00:00.000Z', orders(6, 'USD', 'A'));
    expect(() => s.shares('2026-T3')).toThrow(/non clos/);
    expect(() => s.shares('2027-T1')).toThrow(/non clos/);
    expect(s.shares('2026-T2').period).toBe('2026-T2');
  });
});

describe('Vérifications publiques : authentique seulement sur signature valide', () => {
  it('carte conducteur : sans signature, signature fausse ou numéro inconnu ⇒ { authentique: false } sans détail', async () => {
    const { app } = await full();
    const svc = (app.ctx.ext.citoyen as CitoyenService).transport;
    const sig = 'a1b2c3d4e5f6a7b8c9d0e1f2';
    (svc as unknown as { cartes: { insert(c: unknown): void } }).cartes.insert({
      id: 'CCD-2026-99999-X', numero: 'CCD-2026-99999-X', conducteurTaxpayerId: 'TP-x', permisSha256: 'x', autorisationId: 'AUT-absente',
      plaque: 'KN1234AB', validUntil: '2027-12-31', statut: 'ACTIVE', signature: sig, emiseLe: '2026-09-01T00:00:00.000Z', emisePar: 'u',
    });
    for (const r of [svc.verifierCarte('CCD-2026-99999-X'), svc.verifierCarte('CCD-2026-99999-X', 'ffffffffffffffffffffffff'), svc.verifierCarte('CCD-2026-00000-Z', sig)]) {
      expect(r.authentique).toBe(false);
      expect(Object.keys(r).sort()).toEqual(['authentique', 'message', 'numero']);
    }
    const ok = svc.verifierCarte('CCD-2026-99999-X', sig, 'ip:test');
    expect(ok.authentique).toBe(true);
    expect(ok).toHaveProperty('plaqueMasquee');
  });

  it('attestation de situation : sans signature valide, ni date ni compte masqué', async () => {
    const { req } = await full();
    const att = (await req('POST', '/v1/citoyen/situation/attestations', 'u-contribuable', {})).json();
    for (const url of [`/v1/public/attestations-situation/${att.numero}`, `/v1/public/attestations-situation/${att.numero}?sig=faux`, `/v1/public/attestations-situation/ASI-2026-000000-X?sig=${att.signature}`]) {
      const v = (await req('GET', url)).json();
      expect(v.authentique).toBe(false);
      expect(v).not.toHaveProperty('compte');
      expect(v).not.toHaveProperty('emiseLe');
      expect(v).not.toHaveProperty('aJour');
    }
    expect((await req('GET', att.verification)).json()).toMatchObject({ authentique: true, compte: expect.any(String) });
  });
});

describe('Stationnement : gains des agents selon le profil', () => {
  it('Gouverneur : tous ; régie : ses agents ; autre profil habilité : sa seule ligne', async () => {
    const { req } = await full();
    const gouv = (await req('GET', '/v1/parking/agents/earnings', 'u-gouverneur')).json();
    expect(gouv.perimetre).toBe('COMPLET');
    const regie = (await req('GET', '/v1/parking/agents/earnings', 'pk-regie')).json();
    expect(regie.perimetre).toBe('ENTITE');
    const audit = await req('GET', '/v1/parking/agents/earnings', 'u-auditeur');
    expect(audit.statusCode).toBe(200);
    expect(audit.json().perimetre).toBe('PERSONNEL');
    expect(audit.json().items.every((i: { agentId: string }) => i.agentId === 'u-auditeur')).toBe(true);
  });
});

describe('Traduction publique : budget quotidien par adresse', () => {
  it('au-delà du budget de l’adresse, les textes restent en français ; une autre adresse garde le sien', async () => {
    process.env.MOSOLO_TRADUCTION_PLAFOND_IP_JOUR = '30';
    const clock = new ManualClock('2026-09-26T09:00:00.000Z');
    const app = buildApp({ clock, plugins: [], secrets: SECRETS, traducteur: async (t) => t.map((x) => `[ln] ${x}`) });
    await app.ready();
    const post = (textes: string[], ip: string) => app.inject({ method: 'POST', url: '/v1/traduction', remoteAddress: ip, headers: { 'content-type': 'application/json' }, payload: JSON.stringify({ langue: 'ln', textes }) });
    const a = (await post(['bonjour madame', 'bonsoir monsieur'], '10.0.0.1')).json();
    expect(a.traductions).toEqual(['[ln] bonjour madame', '[ln] bonsoir monsieur']);
    const b = (await post(['payer ma vignette'], '10.0.0.1')).json();
    expect(b.traductions).toEqual(['payer ma vignette']);
    const c = (await post(['payer ma vignette'], '10.0.0.2')).json();
    expect(c.traductions).toEqual(['[ln] payer ma vignette']);
  });
});

describe('Inscription publique : le numéro n’est réservé durablement qu’une fois vérifié', () => {
  it('inscription non vérifiée : bloque pendant le délai de réservation, puis le vrai titulaire peut s’inscrire', async () => {
    const { app, clock, req } = await full({ plugins: [] });
    const body = { phone: '+243899555001', fullName: 'Inscription non vérifiée', language: 'fr', situation: 'tenant' };
    const first = await req('POST', '/v1/registrations', undefined, body);
    expect(first.statusCode).toBe(201);
    expect((await req('POST', '/v1/registrations', undefined, { ...body, fullName: 'Vrai titulaire' })).statusCode).toBe(409);
    clock.advance(2 * 3_600_000);
    const owner = await req('POST', '/v1/registrations', undefined, { ...body, fullName: 'Vrai titulaire' });
    expect(owner.statusCode).toBe(201);
    expect(app.ctx.taxpayers.findByPhone('+243899555001')!.id).toBe(owner.json().taxpayerId);
    // Le premier compte est conservé (aucune suppression) ; seul son numéro non vérifié lui est retiré.
    expect(app.ctx.taxpayers.get(first.json().taxpayerId).phone).toBe('');
  });

  it('numéro vérifié : toujours réservé (refus et récupération)', async () => {
    const { app, clock, req } = await full({ plugins: [] });
    const body = { phone: '+243899555002', fullName: 'Titulaire vérifié', language: 'fr', situation: 'tenant' };
    const first = await req('POST', '/v1/registrations', undefined, body);
    app.ctx.taxpayers.markPhoneVerified(first.json().taxpayerId);
    clock.advance(48 * 3_600_000);
    const again = await req('POST', '/v1/registrations', undefined, { ...body, fullName: 'Autre' });
    expect(again.statusCode).toBe(409);
    expect(again.json().code).toBe('PHONE_ALREADY_REGISTERED');
  });
});

describe('Signalements publics : plafonds et regroupement des notifications', () => {
  const rapport = (ref: string) => ({ category: 'FAUX_AGENT', description: 'Faux agent au marché central (test)', anonymous: true, target: { kind: 'AGENT', reference: ref } });

  it('plafond quotidien par adresse réseau (web et page légère)', async () => {
    const { req, app } = await full();
    for (let i = 0; i < PLAFOND_SIGNALEMENTS_IP_JOUR; i++) {
      expect((await req('POST', '/v1/public/integrite/reports', undefined, { category: 'AUTRE', description: `Signalement de test numéro ${i}`, anonymous: true }, '10.1.0.1')).statusCode).toBe(201);
    }
    const trop = await req('POST', '/v1/public/integrite/reports', undefined, { category: 'AUTRE', description: 'Signalement de trop (test)', anonymous: true }, '10.1.0.1');
    expect(trop.statusCode).toBe(429);
    expect(trop.json().code).toBe('SIGNALEMENTS_TROP_NOMBREUX');
    const lite = await app.inject({ method: 'POST', url: '/l/signaler', remoteAddress: '10.1.0.1', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 't=Encore+un+signalement' });
    expect(lite.statusCode).toBe(429);
    expect(lite.body).not.toMatch(/<script/i);
    expect((await req('POST', '/v1/public/integrite/reports', undefined, { category: 'AUTRE', description: 'Autre poste (test)', anonymous: true }, '10.1.0.2')).statusCode).toBe(201);
  });

  it('plafond quotidien par cible ; une seule notification des enquêteurs par cible et par heure', async () => {
    const { req, app } = await full();
    const avant = app.ctx.audit.list({ action: 'integrite.report.notification_grouped' }).total;
    for (let i = 0; i < PLAFOND_SIGNALEMENTS_CIBLE_JOUR; i++) {
      const r = await req('POST', '/v1/public/integrite/reports', undefined, rapport('REF-CIBLE-TEST'), `10.2.0.${i + 1}`);
      expect(r.statusCode, `${i} ${r.body}`).toBe(201);
    }
    const trop = await req('POST', '/v1/public/integrite/reports', undefined, rapport(' ref-cible-test '), '10.2.1.1');
    expect(trop.statusCode).toBe(429);
    expect(trop.json().code).toBe('CIBLE_TROP_SIGNALEE');
    const regroupes = app.ctx.audit.list({ action: 'integrite.report.notification_grouped' }).total;
    expect(regroupes - avant).toBe(PLAFOND_SIGNALEMENTS_CIBLE_JOUR - 1);
    // Une autre cible reste notifiée normalement.
    expect((await req('POST', '/v1/public/integrite/reports', undefined, rapport('REF-AUTRE-CIBLE'), '10.2.1.2')).statusCode).toBe(201);
    expect(app.ctx.audit.list({ action: 'integrite.report.notification_grouped' }).total).toBe(regroupes);
  });
});

describe('Cadastre public : aucun total révélant une commune masquée', () => {
  it('dès qu’une commune est masquée, le total public l’est aussi', async () => {
    const { req } = await full();
    const pub = (await req('GET', '/v1/public/cadastre/couches')).json() as { couches: { total: number | null; parCommune: { total: number | null }[] | null }[] };
    for (const c of pub.couches) {
      if (c.parCommune?.some((x) => x.total === null)) expect(c.total).toBeNull();
    }
  });
});

describe('Tendances : évènements publics bornés', () => {
  it('révision non active ignorée ; plafond par adresse et par page ; comptage agrégé sans dépliage', async () => {
    const { app, req } = await full({ seed: true, iso: '2026-11-10T09:00:00.000Z' });
    const svc = app.ctx.ext.tendances as TendancesService;
    const url = '/v1/public/tendances/pages/vignette-automobile/evenements';
    expect((await req('POST', url, undefined, { evenement: 'VISITE', revision: 9 })).json().enregistre).toBe(false);
    const res: boolean[] = [];
    for (let i = 0; i < PLAFOND_EVENEMENTS_CLIENT_JOUR + 3; i++) res.push((await req('POST', url, undefined, { evenement: 'VISITE' }, '10.3.0.1')).json().enregistre);
    expect(res.filter(Boolean).length).toBe(PLAFOND_EVENEMENTS_CLIENT_JOUR);
    expect((await req('POST', url, undefined, { evenement: 'VISITE' }, '10.3.0.2')).json().enregistre).toBe(true);
    // Un compteur énorme ne se déplie jamais en autant d'éléments (mémoire bornée).
    const mesures = (svc as unknown as { mesures: { all(): { id: string; nombre: number }[]; update(m: unknown): void } }).mesures;
    const m = mesures.all()[0]!;
    mesures.update({ ...m, nombre: 50_000_000 });
    const t0 = Date.now();
    svc.collecter({ id: 'tendances-executeur', kind: 'system' } as never, 'kinshasa-mosolo');
    expect(Date.now() - t0).toBeLessThan(10_000);
  });
});
