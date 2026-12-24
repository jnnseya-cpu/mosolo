/**
 * Délégations (audit de sécurité du 12/12/2026) : une délégation approuvée ne donne ses rôles que pendant sa période
 * et dans son territoire. Avant ce correctif, les rôles arrivaient à l'approbation, même datée dans le futur, et un
 * délégataire sans territoire recevait les droits sur toute la ville-province.
 */
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { DAY_MS, ManualClock } from '../src/core/clock.js';

async function env() {
  const clock = new ManualClock('2026-09-26T09:00:00.000Z');
  const app = buildApp({ clock, secrets: { auditHmacKey: 'k', providerSecrets: { 'mm-operator-a': 's' }, commsProviderKeys: {} } });
  await app.ready();
  const req = (method: string, url: string, user: string, body?: unknown) => app.inject({ method: method as 'GET', url, headers: { 'x-demo-user': user, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, ...(body !== undefined ? { payload: JSON.stringify(body) } : {}) });
  return { app, clock, req };
}

describe('Délégations bornées par la période et le territoire', () => {
  it('délégation datée dans le futur : approuvée mais PLANIFIÉE, aucun rôle avant le premier jour, puis activée seule', async () => {
    const { app, clock, req } = await env();
    const d = (await req('POST', '/v1/acces/delegations', 'u-controleur', { delegateId: 'u-guichet', roles: ['R11'], scope: { territory: ['Limete'] }, motif: 'Congé annuel du titulaire', from: '2026-10-05', to: '2026-10-15' })).json();
    const ok = (await req('POST', `/v1/acces/delegations/${d.id}/decision`, 'u-admin-entite', { approve: true, motif: 'Intérim validé par l’administrateur' })).json();
    expect(ok.status).toBe('PLANIFIEE');
    expect(app.ctx.users.get('u-guichet')!.roles).not.toContain('R11');
    clock.advance(10 * DAY_MS);
    await req('GET', '/v1/acces/delegations', 'u-rssi');
    expect(app.ctx.users.get('u-guichet')!.roles).toContain('R11');
  });

  it('délégataire sans territoire : borné au territoire délégué pendant la délégation, territoire d’origine restauré à la fin', async () => {
    const { app, clock, req } = await env();
    expect(app.ctx.users.get('u-guichet')!.territory).toBeUndefined();
    const d = (await req('POST', '/v1/acces/delegations', 'u-controleur', { delegateId: 'u-guichet', roles: ['R11'], scope: { territory: ['Limete'] }, motif: 'Congé annuel du titulaire', from: '2026-09-26', to: '2026-10-10' })).json();
    expect((await req('POST', `/v1/acces/delegations/${d.id}/decision`, 'u-admin-entite', { approve: true, motif: 'Intérim validé par l’administrateur' })).json().status).toBe('ACTIVE');
    expect(app.ctx.users.get('u-guichet')!.territory).toEqual(['Limete']);
    clock.advance(16 * DAY_MS);
    await req('GET', '/v1/acces/delegations', 'u-rssi'); // échéance constatée sans attendre le passage horaire
    expect(app.ctx.users.get('u-guichet')!.roles).not.toContain('R11');
    expect(app.ctx.users.get('u-guichet')!.territory).toBeUndefined();
  });
});
