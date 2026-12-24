/**
 * Mandats (audit de sécurité du 12/12/2026) : un mandat n'ouvre que son périmètre — portée, objets, période. Avant ce
 * correctif, tout mandat donnait au mandataire tous les droits sur le mandant (paiement, recours, documents…).
 */
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { ManualClock } from '../src/core/clock.js';
import { DEMO } from '../src/seed.js';

async function env() {
  const app = buildApp({ clock: new ManualClock('2026-12-12T09:00:00.000Z'), seed: true, secrets: { auditHmacKey: 'k', providerSecrets: {}, commsProviderKeys: {} } });
  await app.ready();
  const acces = app.ctx.ext.acces as { mandates: { get(id: string): Record<string, unknown> | undefined; update(m: unknown): void } };
  const regler = (patch: Record<string, unknown>) => acces.mandates.update({ ...acces.mandates.get('MDT-DEMO-0001')!, ...patch });
  const obligation = app.ctx.assessment.obligations.all().find((o) => o.taxpayerId === DEMO.taxpayerId && o.status !== 'SOLDEE')!;
  const payer = (key: string) => app.inject({ method: 'POST', url: `/v1/obligations/${obligation.id}/payment-orders`, headers: { 'x-demo-user': 'u-mandataire', 'idempotency-key': key, 'content-type': 'application/json' }, payload: JSON.stringify({ channel: 'MOBILE_MONEY' }) });
  const lire = () => app.inject({ method: 'GET', url: `/v1/taxpayers/${DEMO.taxpayerId}`, headers: { 'x-demo-user': 'u-mandataire' } });
  return { app, regler, payer, lire };
}

describe('Mandats : le périmètre du mandat est appliqué', () => {
  it('mandat complet : consultation et paiement autorisés (comportement inchangé)', async () => {
    const { payer, lire } = await env();
    expect((await lire()).statusCode).toBe(200);
    expect((await payer('mandat-complet-01')).statusCode).toBe(201);
  });

  it('mandat « consulter » seulement : la consultation passe, le paiement est refusé', async () => {
    const { regler, payer, lire } = await env();
    regler({ scope: ['CONSULTER'] });
    expect((await lire()).statusCode).toBe(200);
    expect((await payer('mandat-consulter-01')).statusCode).toBe(403);
  });

  it('mandat daté dans le futur, expiré ou révoqué : aucun droit', async () => {
    const { regler, lire } = await env();
    regler({ validFrom: '2027-01-01', validTo: '2027-06-30' });
    expect((await lire()).statusCode).toBe(403);
    regler({ validFrom: '2026-01-01', validTo: '2026-12-01' });
    expect((await lire()).statusCode).toBe(403);
    regler({ validTo: '2027-12-31', status: 'REVOQUE' });
    expect((await lire()).statusCode).toBe(403);
  });
});
