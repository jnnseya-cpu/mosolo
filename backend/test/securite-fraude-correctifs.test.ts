/**
 * Sécurité — correctifs anti-fraude (12/2026) : rapprochement par fichier de détail à quatre yeux, remplacement de
 * convention de répartition à deux personnes, abrogation à deux personnes, ventes privées confirmées par la référence
 * du prestataire, domaine de signature propre à la passerelle du stationnement, prestataire « réservé » (404),
 * Ed25519 BitriPay couvrant l'horodatage, adresse de paiement HTTPS, note du lundi échappée, CSV neutralisé.
 */
import { randomUUID, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { ManualClock } from '../src/core/clock.js';
import { sha256Hex } from '../src/core/crypto.js';
import { canonicalCallbackString, CALLBACK_DOMAIN, PARKING_GATEWAY_DOMAIN, signCallback, verifyCallbackSignature } from '../src/modules/payments/callback-signing.js';
import { safeCheckoutUrl } from '../src/modules/payments/connectors/types.js';
import { neutraliserCelluleCsv, toCsv } from '../src/plugins/pilotage/exports.js';
import { repartitionPlugin } from '../src/plugins/pilotage/repartition/plugin.js';
import { KEY_ID, type RepartitionService } from '../src/plugins/pilotage/repartition/service.js';
import { echapperHtml } from '../src/plugins/postes/vues.js';
import { rakapayPlugin } from '../src/plugins/rakapay/plugin.js';
import { RK_DEMO } from '../src/plugins/rakapay/seed.js';
import { titresPlugin } from '../src/plugins/titres/plugin.js';
import { tresorPlugin } from '../src/plugins/tresor/plugin.js';
import type { TresorService } from '../src/plugins/tresor/service.js';
import { DEMO } from '../src/seed.js';
import { callbackBody, postStatement, PROVIDER_SECRET, publishCertifiedRule, signedCallback, type TestEnv } from './helpers.js';
import { setupApp } from './partie5-helpers.js';
import { fiscalPlugin } from '../src/plugins/fiscal/plugin.js';
import type { FiscalService } from '../src/plugins/fiscal/service.js';
import { recouvrementPlugin } from '../src/plugins/recouvrement/plugin.js';

async function boot(plugins: NonNullable<NonNullable<Parameters<typeof buildApp>[0]>['plugins']> = []) {
  const clock = new ManualClock('2026-09-26T09:00:00.000Z');
  const app = buildApp({ clock, secrets: { auditHmacKey: 'test-audit-key', providerSecrets: { 'mm-operator-a': PROVIDER_SECRET }, commsProviderKeys: {} }, plugins });
  await app.ready();
  const env: TestEnv = {
    app, clock,
    req: (method, url, user, body, headers = {}) => app.inject({
      method: method as 'GET', url,
      headers: { ...(user ? { 'x-demo-user': user } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
    }),
  };
  return env;
}

async function payAndConfirm(env: TestEnv) {
  const ob = env.app.ctx.assessment.byTaxpayer(DEMO.taxpayerId)[0]!.id;
  const order = (await env.req('POST', `/v1/obligations/${ob}/payment-orders`, 'u-contribuable', { channel: 'MOBILE_MONEY' }, { 'idempotency-key': randomUUID() })).json();
  await signedCallback(env, callbackBody(env, order.paymentReference, order.amount));
  return order as { paymentReference: string; amount: { amount: string; currency: string } };
}

describe('1. Fichier de détail d’un crédit groupé : proposition, application par une autre personne', () => {
  it('le fichier saisi ne rapproche rien seul ; l’auteur ne peut pas l’appliquer ; un prestataire différent est refusé', async () => {
    const env = await boot([tresorPlugin]);
    const order = await payAndConfirm(env);
    const imp = (await postStatement(env, 'u-tresor', { statementId: `REL-${randomUUID().slice(0, 8)}`, lines: [{ accountAlias: DEMO.dgipkAlias, amount: order.amount, valueDate: '2026-09-26', paymentReference: 'LOT-GROUPE-77' }] })).json();
    const exId = imp.exceptions[0].id as string;
    const url = `/v1/tresor/exceptions/${exId}/detail-prestataire`;
    const details = [{ paymentReference: order.paymentReference, amount: order.amount }];
    // Prestataire du crédit groupé connu et différent de celui de l'ordre : refusé.
    expect((await env.req('POST', url, 'u-tresor', { details, detailFileSha256: sha256Hex('d-autre'), provider: 'autre-prestataire' })).json().code).toBe('GROUPED_CREDIT_MISMATCH');
    const p = await env.req('POST', url, 'u-tresor', { details, detailFileSha256: sha256Hex('d1') });
    expect(p.statusCode).toBe(200);
    expect(p.json()).toMatchObject({ status: 'PROPOSEE', kind: 'DETAIL_PRESTATAIRE', proposedBy: 'u-tresor' });
    // Rien n'est rapproché tant qu'une autre personne n'a pas décidé.
    expect(env.app.ctx.payments.byReference(order.paymentReference)!.status).toBe('CONFIRME');
    expect(env.app.ctx.treasury.exceptions.get(exId)!.status).not.toBe('RESOLUE');
    expect((await env.req('POST', url, 'u-analyste-rappro', { details, detailFileSha256: sha256Hex('d2') })).json().code).toBe('MATCH_ALREADY_PROPOSED');
    const self = await env.req('POST', `/v1/tresor/appariements/propositions/${p.json().id}/decision`, 'u-tresor', { approve: true, motif: 'Auto-application interdite (test).' });
    expect(self.json().code).toBe('SEPARATION_OF_DUTIES');
    const ok = await env.req('POST', `/v1/tresor/appariements/propositions/${p.json().id}/decision`, 'tresor-chef-comptable', { approve: true, motif: 'Fichier de détail contrôlé (test).' });
    expect(ok.json().status).toBe('CONFIRMEE');
    expect(env.app.ctx.payments.byReference(order.paymentReference)!.status).toBe('RAPPROCHE');
    expect(env.app.ctx.treasury.exceptions.get(exId)!.status).toBe('RESOLUE');
  });
});

describe('2. Remplacement de la convention d’une clé ACTIVE : deux personnes, exécution suspendue entre-temps', () => {
  const act = {
    instrumentId: 'demo-instrument-001', reference: 'ARR-2026-037A (fictif)', title: 'Arrêté provincial FICTIF', nature: 'ARRETE', signedOn: '2026-09-20', documentSha256: sha256Hex('acte-fictif'),
    conditions: { contratPpp: 'Contrat (fictif)', conformiteLofip: 'Avis (fictif)', conventionTripartite: 'Convention (fictive)', traitementFiscal: 'Note (fictive)' },
  };
  const keyRule = {
    code: 'CLE-REPARTITION-37A', revenueCategory: 'ACTE_REQUIS', label: 'Clé de répartition (test)', legalInstrumentIds: ['demo-instrument-001'],
    formula: 'recettes_rapprochees * (part_groupe_nseya + part_tutelle + part_agents + part_gouvernement) / 100',
    rateTable: { part_groupe_nseya: '10', part_tutelle: '10', part_agents: '10', part_gouvernement: '70' }, rounding: 'DOWN', periodicity: 'MENSUELLE', effectiveFrom: '2026-09-26',
  };
  const convention = (reference: string) => ({
    reference, bank: 'Banque de règlement (démo)', signedOn: '2026-09-21', documentSha256: sha256Hex(reference), periodicite: 'QUOTIDIENNE',
    beneficiaries: [{ flow: 'FLUX_1', currency: 'USD', alias: 'NSEYA-FLUX1-USD' }, { flow: 'FLUX_2', currency: 'USD', alias: 'GVT-PROV-FLUX2-USD' }],
  });

  it('proposition en attente, aucun versement automatique, décision par une personne distincte du proposant et de l’activateur', async () => {
    const env = await boot([tresorPlugin, repartitionPlugin]);
    const svc = env.app.ctx.ext.repartition as RepartitionService;
    const tresor = env.app.ctx.ext.tresor as TresorService;
    const order = await payAndConfirm(env);
    await postStatement(env, 'u-tresor', { statementId: `REL-${randomUUID().slice(0, 8)}`, lines: [{ accountAlias: DEMO.dgipkAlias, amount: order.amount, valueDate: '2026-09-26', paymentReference: order.paymentReference }] });
    const base = `/v1/pilotage/repartition/cles/${KEY_ID}`;
    await env.req('POST', `${base}/acte`, 'u-autorite-publication', act);
    await publishCertifiedRule(env, keyRule);
    await env.req('POST', `${base}/activation`, 'u-ministre-finances', { motif: 'Acte publié, conditions réunies (test).' });
    expect((await env.req('POST', `${base}/activation/decision`, 'u-gouverneur', { approve: true, motif: 'Activation en seconde lecture (test).' })).json().status).toBe('ACTIVE');
    expect((await env.req('POST', `${base}/convention`, 'u-autorite-publication', convention('CONV-A (fictive)'))).statusCode).toBe(200);

    // Remplacement sur clé ACTIVE : proposition seulement, la convention en vigueur ne change pas.
    const rep = (await env.req('POST', `${base}/convention`, 'u-autorite-publication', convention('CONV-B (fictive)'))).json();
    expect(rep.convention.reference).toBe('CONV-A (fictive)');
    expect(rep.pendingConvention).toMatchObject({ reference: 'CONV-B (fictive)', recordedBy: 'u-autorite-publication' });
    expect(env.app.ctx.alerts.list().some((a) => a.type === 'REPARTITION_CONVENTION_EN_ATTENTE')).toBe(true);
    expect((await env.req('POST', `${base}/convention`, 'u-autorite-publication', convention('CONV-C (fictive)'))).json().code).toBe('CONVENTION_EN_ATTENTE');

    // Exécution automatique suspendue : aucun versement, ni vers les anciens comptes, ni vers les nouveaux.
    env.clock.set('2026-09-27T08:00:00.000Z');
    expect(svc.runAutomatic().run).toMatchObject({ mode: 'AUCUN', skipped: [{ reason: 'CONVENTION_EN_ATTENTE' }] });
    expect(tresor.operations.all()).toHaveLength(0);

    const decide = (u: string) => env.req('POST', `${base}/convention/decision`, u, { approve: true, motif: 'Convention signée vérifiée (test).' });
    expect((await decide('u-autorite-publication')).json().code).toBe('SEPARATION_OF_DUTIES');
    expect((await decide('u-gouverneur')).json().code).toBe('SEPARATION_OF_DUTIES');
    const ok = (await decide('u-ministre-finances')).json();
    expect(ok.convention.reference).toBe('CONV-B (fictive)');
    expect(ok.pendingConvention).toBeUndefined();
    expect(svc.runAutomatic().run.mode).toBe('EXECUTION');
    expect(tresor.operations.all().length).toBe(2);
  });
});

describe('5. Correction de déclaration : seuil des quatre yeux sur l’obligation d’ORIGINE (baisses cumulées)', () => {
  it('une baisse sous le seuil, après une rectification antérieure, exige quand même une seconde validation', async () => {
    const env = await boot([recouvrementPlugin, fiscalPlugin]);
    const fiscal = env.app.ctx.ext['fiscal'] as FiscalService;
    await publishCertifiedRule(env, { code: 'IF-KIN-PP-BATI', effectiveFrom: '2026-09-26' });
    const decl = (await env.req('POST', '/v1/fiscal/declarations', 'u-contribuable', { objectId: DEMO.parcelId, kind: 'IF', period: '2027', inputs: {}, attest: true })).json();
    const ob = env.app.ctx.assessment.get(decl.liquidation.obligationId);
    expect(ob.amount.amount).toBe('1500.00');
    // Rectification antérieure de 50 USD (sous le seuil de 100) : la chaîne part de 1 500.
    const u = env.app.ctx.users.get('u-fiscal-chef-service')!;
    const ob2 = env.app.ctx.assessment.rectify(ob.id, { amount: '1450.00', currency: 'USD' }, { appealId: 'TEST-CHAINE', reason: 'Rectification antérieure (test)', decidedBy: u });
    const corr = (await env.req('POST', `/v1/fiscal/declarations/${decl.id}/corrections`, 'u-contribuable', { inputs: { superficie_m2: '550' }, reason: 'Surface surévaluée', attest: true })).json();
    expect(corr.status).toBe('A_INSTRUIRE');
    // Élément non vérifié et obligation courante = maillon rectifié : seule la baisse cumulée peut déclencher les quatre yeux.
    const d = fiscal.declarations.get(corr.id);
    fiscal.declarations.declarations.update({ ...d, verificationRequired: false, liquidation: { ...d.liquidation, obligationId: ob2.id } });
    const first = (await env.req('POST', `/v1/fiscal/declarations/${corr.id}/instruction`, 'u-controleur', { decision: 'ACCEPTEE', reason: 'Vérifié sur pièces' })).json();
    // 1 450 → 1 375 : 75 USD (< 100) ; mais 1 500 → 1 375 : 125 USD cumulés (> 100) ⇒ seconde validation.
    expect(first.status).toBe('A_INSTRUIRE');
    expect(first.firstReview.why.join(' ')).toMatch(/cumulée/);
  });
});

describe('6. Abrogation d’une règle ou d’un instrument : deux personnes distinctes', () => {
  it('proposée sans effet, refusée à son auteur, effective après approbation d’une autre personne', async () => {
    const env = await boot();
    const { id } = await publishCertifiedRule(env, { code: 'TEST-ABRO-SECU' });
    const p = await env.req('POST', `/v1/legal-rules/${id}/abrogate`, 'u-autorite-publication', { date: '2026-09-26', instrumentId: 'demo-instrument-001', reason: 'Abrogation fictive antidatée (test)' });
    expect(p.statusCode).toBe(202);
    expect(p.json().rule.abrogation).toBeUndefined();
    expect(p.json().rule.pendingAbrogation).toMatchObject({ by: 'u-autorite-publication', date: '2026-09-26' });
    expect(env.app.ctx.rules.get(id).status).toBe('ACTIVE');
    const self = await env.req('POST', `/v1/legal-rules/${id}/abrogation/decide`, 'u-autorite-publication', { approve: true, reason: 'Auto-approbation (test refusé)' });
    expect(self.json().code).toBe('SEPARATION_OF_DUTIES');
    const ok = await env.req('POST', `/v1/legal-rules/${id}/abrogation/decide`, 'u-validateur-financier', { approve: true, reason: 'Abrogation approuvée (test)' });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().rule).toMatchObject({ status: 'ABROGEE', abrogation: { by: 'u-autorite-publication', approvedBy: 'u-validateur-financier' } });

    const i = await env.req('POST', '/v1/legal-instruments/demo-instrument-001/abrogate', 'u-autorite-publication', { date: '2026-12-31', abrogatedBy: 'ol-18-004', reason: 'Abrogation fictive (test)' });
    expect(i.statusCode).toBe(202);
    expect(env.app.ctx.rules.instruments.get('demo-instrument-001')!.status).not.toBe('ABROGE');
    expect((await env.req('POST', '/v1/legal-instruments/demo-instrument-001/abrogation/decide', 'u-autorite-publication', { approve: true, reason: 'Auto-approbation (test refusé)' })).json().code).toBe('SEPARATION_OF_DUTIES');
    const io = await env.req('POST', '/v1/legal-instruments/demo-instrument-001/abrogation/decide', 'u-validateur-financier', { approve: true, reason: 'Abrogation approuvée (test)' });
    expect(io.json().instrument.status).toBe('ABROGE');
  });
});

describe('8. Ventes privées RakaPay : commission seulement avec la référence du prestataire', () => {
  it('sans référence : en attente, aucune commission ; confirmation par l’exploitant (jamais l’agent), référence unique', async () => {
    const env = await setupApp([titresPlugin, rakapayPlugin]);
    const ctx = env.app.ctx;
    const M = RK_DEMO.managerUser;
    ctx.taxpayers.register({ phone: '+243899300012', fullName: 'Parking privé fictif SARL [EXEMPLE]', language: 'fr', situation: 'other' }, 'TP-OP-PRIVE-12');
    ctx.users.add({ id: 'op-admin', name: 'Exploitant privé (démo)', roles: ['R30'], entity: 'PUBLIC', taxpayerId: 'TP-OP-PRIVE-12' });
    ctx.users.add({ id: 'rk-dg', name: 'DG DGTK (démo)', roles: ['R06'], entity: 'DGTK' });
    ctx.users.add({ id: 'op-agent-a', name: 'Agent opérateur A (démo)', roles: ['R35'], entity: 'OP-PRIVE' });
    const op = (await env.req('POST', '/v1/rakapay/operateurs/candidatures', 'op-admin', { name: 'Parking privé fictif', kind: 'PRIVE', commune: 'Gombe' })).json();
    await env.req('POST', `/v1/rakapay/operateurs/${op.id}/agrement/proposition`, M, { outcome: 'ACCREDITER', motif: 'Dossier complet (démonstration)' });
    await env.req('POST', `/v1/rakapay/operateurs/${op.id}/agrement/decision`, 'rk-dg', { approve: true, motif: 'Agrément accordé (démonstration)' });
    const offer = (await env.req('POST', `/v1/rakapay/operateurs/${op.id}/offres`, 'op-admin', { family: 'STATIONNEMENT', commercialName: 'Parking 3 h', duration: { unit: 'HEURE', value: 3 }, place: { commune: 'Gombe', label: 'Parking [EXEMPLE]', lat: -4.305, lon: 15.3 }, price: { amount: '1500', currency: 'CDF' } })).json();
    await env.req('POST', `/v1/rakapay/offres/${offer.id}/decision`, M, { approve: true, motif: 'Offre conforme (démonstration)' });
    await env.req('POST', `/v1/rakapay/operateurs/${op.id}/agents`, 'op-admin', { userId: 'op-agent-a' });
    await env.req('POST', `/v1/rakapay/operateurs/${op.id}/limites`, M, { commissionMaxPct: '10', priceBands: [{ offerId: offer.id, min: { amount: '1000', currency: 'CDF' }, max: { amount: '2000', currency: 'CDF' } }], motif: 'Limites contractuelles approuvées (démonstration).' });
    expect((await env.req('POST', `/v1/rakapay/operateurs/${op.id}/grille-commissions`, 'op-admin', { rates: [{ offerId: '*', pct: '8' }] })).statusCode).toBe(200);

    const sale = (await env.req('POST', '/v1/rakapay/ventes-privees', 'op-agent-a', { offerId: offer.id, channel: 'MOBILE_MONEY' })).json();
    expect(sale).toMatchObject({ confirmation: 'EN_ATTENTE_CONFIRMATION', commission: null });
    expect((await env.req('POST', '/v1/rakapay/ventes-privees', 'op-agent-a', { offerId: offer.id, channel: 'MOBILE_MONEY', providerTxnRef: 'x<1' })).json().code).toBe('PROVIDER_REF_INVALID');
    const url = `/v1/rakapay/ventes-privees/${sale.id}/confirmation`;
    expect((await env.req('POST', url, 'op-agent-a', { providerTxnRef: 'MM-TXN-777001' })).json().code).toBe('NOT_OPERATOR_ADMIN');
    const conf = (await env.req('POST', url, 'op-admin', { providerTxnRef: 'MM-TXN-777001' })).json();
    expect(conf).toMatchObject({ confirmation: 'CONFIRMEE', commission: { pct: '8' } });
    expect((await env.req('POST', url, 'op-admin', { providerTxnRef: 'MM-TXN-777002' })).json().code).toBe('SALE_ALREADY_CONFIRMED');
    // Une référence ne sert qu'une fois.
    expect((await env.req('POST', '/v1/rakapay/ventes-privees', 'op-agent-a', { offerId: offer.id, channel: 'MOBILE_MONEY', providerTxnRef: 'MM-TXN-777001' })).json().code).toBe('PROVIDER_REF_ALREADY_USED');
  });
});

describe('9 à 12. Signatures, prestataires, adresses de paiement', () => {
  it('9. passerelle du stationnement : domaine distinct des rappels de paiement (aucun rejeu croisé)', () => {
    const body = '{"channel":"SMS","msisdn":"+243000000000","text":"STAT"}';
    const ts = '2026-09-26T09:00:00.000Z';
    expect(canonicalCallbackString(ts, 'nonce-12345', body).startsWith(`${CALLBACK_DOMAIN}\n`)).toBe(true);
    const payment = signCallback(PROVIDER_SECRET, ts, 'nonce-12345', body);
    expect(verifyCallbackSignature([{ kid: 'default', secret: PROVIDER_SECRET }], payment, ts, 'nonce-12345', body, PARKING_GATEWAY_DOMAIN)).toBeUndefined();
    const parking = signCallback(PROVIDER_SECRET, ts, 'nonce-12345', body, PARKING_GATEWAY_DOMAIN);
    expect(verifyCallbackSignature([{ kid: 'default', secret: PROVIDER_SECRET }], parking, ts, 'nonce-12345', body)).toBeUndefined();
    expect(verifyCallbackSignature([{ kid: 'default', secret: PROVIDER_SECRET }], parking, ts, 'nonce-12345', body, PARKING_GATEWAY_DOMAIN)).toBe('default');
  });

  it('10. nom de prestataire réservé (constructor, __proto__) : 404, jamais 500', async () => {
    const env = await boot();
    for (const p of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      const r = await env.app.inject({ method: 'POST', url: `/v1/providers/${p}/callbacks`, headers: { 'content-type': 'application/json', 'x-signature': 'v2=00', 'x-nonce': 'nonce-12345678', 'x-timestamp': env.clock.now().toISOString() }, payload: '{}' });
      expect(r.statusCode, p).toBe(404);
    }
  });

  it('11. Ed25519 BitriPay : avec t, la signature du corps brut seul est refusée', async () => {
    const { generateKeyPairSync } = await import('node:crypto');
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const raw32 = publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('base64');
    const clock = new ManualClock('2026-09-26T09:00:00.000Z');
    const app = buildApp({ clock, plugins: [], secrets: { auditHmacKey: 'k', providerSecrets: {}, commsProviderKeys: {} }, connectorEnv: { BITRIPAY_ED25519_PUBLIC_KEY: raw32 } });
    await app.ready();
    const { signBitriPayWebhook, BITRIPAY_DEMO_WEBHOOK_SECRET } = await import('../src/modules/payments/connectors/bitripay.js');
    const raw = JSON.stringify({ id: 'evt_secu_1', type: 'payment_intent.succeeded', data: { object: { id: 'pi_x', amount_minor: 100, currency: 'usd' } } });
    const t = Math.floor(clock.now().getTime() / 1000);
    const post = (ed: string) => app.inject({ method: 'POST', url: '/v1/providers/bitripay/webhooks', payload: raw, headers: { 'content-type': 'application/json', 'bitripay-signature': signBitriPayWebhook(BITRIPAY_DEMO_WEBHOOK_SECRET, raw, t), 'bitripay-signature-ed25519': ed } });
    const bodyOnly = sign(null, Buffer.from(raw), privateKey).toString('base64');
    const r = await post(`k1,${t},${bodyOnly}`);
    expect(r.statusCode).toBe(401);
    expect(r.json().code).toBe('INVALID_SIGNATURE');
    await app.close();
  });

  it('12. adresse de la page de paiement : HTTPS seulement (page simulée relative admise en bac à sable)', () => {
    expect(safeCheckoutUrl('https://pay.bitripay.com/pi_1', { sandbox: false })).toBe('https://pay.bitripay.com/pi_1');
    expect(safeCheckoutUrl('http://pay.example/pi_1', { sandbox: false })).toBeNull();
    expect(safeCheckoutUrl('javascript:alert(1)', { sandbox: false })).toBeNull();
    expect(safeCheckoutUrl('https://user:pw@pay.example/x', { sandbox: false })).toBeNull();
    expect(safeCheckoutUrl('/demo/passerelle/koda?ref=PR-1&op=orange_cd', { sandbox: true })).toBe('/demo/passerelle/koda?ref=PR-1&op=orange_cd');
    expect(safeCheckoutUrl('/demo/passerelle/koda?ref=PR-1', { sandbox: false })).toBeNull();
    expect(safeCheckoutUrl('//evil.example/x', { sandbox: true })).toBeNull();
  });
});

describe('13 et 14. Note du lundi imprimable échappée ; CSV neutralisé', () => {
  it('13. un objet « <script> » saisi dans un dossier ne s’exécute pas à l’impression', async () => {
    const fullApp = buildApp({ clock: new ManualClock('2026-09-26T09:00:00.000Z'), secrets: { auditHmacKey: 'k', providerSecrets: { 'mm-operator-a': 's' }, commsProviderKeys: {} } });
    await fullApp.ready();
    const req = (method: string, url: string, user?: string, body?: unknown) => fullApp.inject({
      method: method as 'GET', url, headers: { ...(user ? { 'x-demo-user': user } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
    });
    // Conversion justifiée : accès de test au service des postes (forme publique du module).
    const svc = fullApp.ctx.ext.postes as { dossiers: { findOne(f: (d: { categorie: string }) => boolean): ({ id: string; objet: string } & Record<string, unknown>) | undefined; update(d: unknown): unknown } };
    const d = svc.dossiers.findOne((x) => x.categorie === 'ARBITRAGE_ASSIGNATIONS')!;
    svc.dossiers.update({ ...d, objet: '<script>alert(1)</script> Arbitrage (test)' });
    await req('POST', `/v1/postes/fiches/${encodeURIComponent(`DOSSIER:${d.id}`)}/action`, 'u-gouverneur', { action: 'REFUSER', motif: 'Écart insuffisamment expliqué (test)' });
    const note = (await req('POST', '/v1/postes/notes/production', 'u-gouverneur')).json();
    const imp = await req('GET', `/v1/postes/notes/${note.id}/impression`, 'u-gouverneur');
    expect(imp.statusCode).toBe(200);
    expect(imp.body).not.toContain('<script>alert(1)</script>');
    expect(imp.body).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(echapperHtml(`"'<&>`)).toBe('&quot;&#39;&lt;&amp;&gt;');
    await fullApp.close();
  });

  it('14. « -1+HYPERLINK(…) » n’est plus exempté ; nombres purs inchangés ; tabulation et retour chariot neutralisés', () => {
    expect(neutraliserCelluleCsv('-1+HYPERLINK("http://x","y")')).toBe(`'-1+HYPERLINK("http://x","y")`);
    expect(neutraliserCelluleCsv('=SUM(A1)')).toBe(`'=SUM(A1)`);
    expect(neutraliserCelluleCsv('\tcmd')).toBe(`'\tcmd`);
    expect(neutraliserCelluleCsv('\rcmd')).toBe(`'\rcmd`);
    expect(neutraliserCelluleCsv('-12.50')).toBe('-12.50');
    expect(neutraliserCelluleCsv('-3,5')).toBe('-3,5');
    expect(neutraliserCelluleCsv('42')).toBe('42');
    expect(toCsv(['a'], [['-1+2']])).toContain(`'-1+2`);
  });
});
