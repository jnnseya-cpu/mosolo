/**
 * Sécurité des données — canaux sans Internet et preuves (constats vérifiés du 12/12/2026) :
 *  1. USSD / SVI : numéro appelant attesté par la passerelle signée, sinon jamais « téléphone vérifié » ; menu identique
 *     pour un numéro connu ou inconnu (aucun oracle d'existence) ; hors démonstration sans secret : refus 503 ;
 *  9. /l/imprimer : code borné, jamais d'erreur 500 ;
 * 10. WhatsApp : correspondance du numéro en E.164 complet (jamais les 9 derniers chiffres).
 */
import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { ManualClock } from '../src/core/clock.js';
import { DEFAULT_PLUGINS } from '../src/plugins/index.js';
import { canauxPlugin } from '../src/plugins/canaux/plugin.js';
import { normaliserE164 } from '../src/plugins/preuves/whatsapp.js';

const ENV_SAUVE = { ...process.env };
afterEach(() => {
  for (const k of ['USSD_GATEWAY_SECRET', 'SVI_GATEWAY_SECRET', 'MOSOLO_DEMO_MODE']) {
    if (ENV_SAUVE[k] === undefined) delete process.env[k];
    else process.env[k] = ENV_SAUVE[k];
  }
});

async function app(plugins: typeof DEFAULT_PLUGINS = [canauxPlugin as (typeof DEFAULT_PLUGINS)[number]]) {
  const clock = new ManualClock('2026-09-26T09:00:00.000Z');
  const a = buildApp({ clock, plugins, secrets: { auditHmacKey: 'k', providerSecrets: { 'mm-operator-a': 's' }, commsProviderKeys: {} } });
  await a.ready();
  const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
    a.inject({ method: 'POST', url, headers: { 'content-type': 'application/json', ...headers }, payload: typeof body === 'string' ? body : JSON.stringify(body) });
  return { app: a, clock, post };
}

const signe = (secret: string, raw: string) => createHmac('sha256', secret).update(raw).digest('hex');

describe('USSD / SVI : numéro attesté par la passerelle, aucun oracle d’existence', () => {
  it('premier menu identique pour un numéro connu et un numéro inconnu (même texte, mêmes options)', async () => {
    const { post } = await app();
    const connu = (await post('/v1/ussd/sessions', { msisdn: '+243810000001' })).json();
    const inconnu = (await post('/v1/ussd/sessions', { msisdn: '+243899777001' })).json();
    expect(connu.text).toBe(inconnu.text);
    expect(connu.prompts).toEqual(inconnu.prompts);
    expect(connu.options).toEqual(inconnu.options);
    // Invite d'authentification identique elle aussi (code secret OU carte).
    const a = (await post(`/v1/ussd/sessions/${connu.sessionId}/input`, { input: '1' })).json();
    const b = (await post(`/v1/ussd/sessions/${inconnu.sessionId}/input`, { input: '1' })).json();
    expect(a.text).toBe(b.text);
    // Un code à 4 chiffres depuis un numéro sans compte : même réponse qu'un code erroné.
    const faux = (await post(`/v1/ussd/sessions/${inconnu.sessionId}/input`, { input: '0000' })).json();
    const fauxConnu = (await post(`/v1/ussd/sessions/${connu.sessionId}/input`, { input: '0000' })).json();
    expect(faux.text).toBe(fauxConnu.text);
  });

  it('inscription par le simulateur (sans signature) : compte créé, téléphone NON vérifié', async () => {
    const { app: a, post } = await app();
    const s = (await post('/v1/ussd/sessions', { msisdn: '+243899777002' })).json();
    expect(s.simulated).toBe(true);
    for (const input of ['10', 'Mbala Kiese', '1']) await post(`/v1/ussd/sessions/${s.sessionId}/input`, { input });
    const tp = a.ctx.taxpayers.findByPhone('+243899777002')!;
    expect(tp).toBeDefined();
    expect(tp.phoneVerifiedAt).toBeUndefined();
  });

  it('passerelle signée (USSD_GATEWAY_SECRET) : signature exigée ; numéro attesté ⇒ téléphone vérifié', async () => {
    process.env.USSD_GATEWAY_SECRET = 'secret-passerelle-ussd';
    const { app: a, post } = await app();
    const raw = JSON.stringify({ msisdn: '+243899777003' });
    expect((await post('/v1/ussd/sessions', raw)).statusCode).toBe(403);
    expect((await post('/v1/ussd/sessions', raw, { 'x-mosolo-signature': '00'.repeat(32) })).json().code).toBe('BAD_SIGNATURE');
    const ok = await post('/v1/ussd/sessions', raw, { 'x-mosolo-signature': signe('secret-passerelle-ussd', raw) });
    expect(ok.statusCode).toBe(201);
    expect(ok.json().simulated).toBe(false);
    const id = ok.json().sessionId as string;
    // Chaque saisie passe aussi par la passerelle signée (audit du 12/12/2026).
    for (const input of ['10', 'Ilunga Tshala', '1']) { const r = JSON.stringify({ input }); await post(`/v1/ussd/sessions/${id}/input`, r, { 'x-mosolo-signature': signe('secret-passerelle-ussd', r) }); }
    const nonSigne = await post(`/v1/ussd/sessions/${id}/input`, { input: '0' });
    expect(nonSigne.statusCode).toBe(403);
    expect(a.ctx.taxpayers.findByPhone('+243899777003')!.phoneVerifiedAt).toBeDefined();
  });

  it('SVI : secret propre (SVI_GATEWAY_SECRET) ; un numéro déjà inscrit ne crée aucun doublon', async () => {
    process.env.SVI_GATEWAY_SECRET = 'secret-passerelle-svi';
    const { app: a, post } = await app();
    const raw = JSON.stringify({ msisdn: '+243810000001' });
    expect((await post('/v1/ivr/sessions', raw)).statusCode).toBe(403);
    const s = (await post('/v1/ivr/sessions', raw, { 'x-mosolo-signature': signe('secret-passerelle-svi', raw) })).json();
    const avant = a.ctx.taxpayers.taxpayers.count();
    const sid = s.sessionId as string;
    const svi = (input: string) => { const r = JSON.stringify({ input }); return post(`/v1/ivr/sessions/${sid}/input`, r, { 'x-mosolo-signature': signe('secret-passerelle-svi', r) }); };
    await svi('10');
    await svi('Autre Personne');
    const fin = (await svi('1')).json();
    expect(fin.end).toBe(true);
    expect(fin.text).not.toMatch(/KIN-/);
    expect(a.ctx.taxpayers.taxpayers.count()).toBe(avant);
  });

  it('hors démonstration, sans secret configuré : refus 503 (aucune session anonyme)', async () => {
    const { post } = await app();
    process.env.MOSOLO_DEMO_MODE = 'false';
    const r = await post('/v1/ussd/sessions', { msisdn: '+243899777004' });
    expect(r.statusCode).toBe(503);
    expect(r.json().code).toBe('GATEWAY_NOT_CONFIGURED');
    expect((await post('/v1/ivr/sessions', { msisdn: '+243899777004' })).statusCode).toBe(503);
  });
});

describe('Preuves : version imprimable bornée, WhatsApp en E.164 complet', () => {
  it('/l/imprimer : code de plus de 120 caractères refusé proprement (400), jamais une erreur 500', async () => {
    const { app: a } = await app(DEFAULT_PLUGINS);
    const long = await a.inject({ method: 'GET', url: `/l/imprimer?c=${'A'.repeat(500)}` });
    expect(long.statusCode).toBe(400);
    expect(long.headers['content-type']).toMatch(/text\/html/);
    const inconnu = await a.inject({ method: 'GET', url: '/l/imprimer?c=INCONNU-123' });
    expect(inconnu.statusCode).toBeLessThan(500);
  });

  it('normalisation E.164 : 8 ou 9 chiffres ne désignent personne ; formats national et international équivalents', () => {
    expect(normaliserE164('81000001')).toBeNull();
    expect(normaliserE164('810000001')).toBeNull();
    expect(normaliserE164('+243 810 000 001')).toBe('243810000001');
    expect(normaliserE164('00243810000001')).toBe('243810000001');
    expect(normaliserE164('0810000001')).toBe('243810000001');
  });

  it('WhatsApp : un expéditeur dont seuls les derniers chiffres coïncident n’est rattaché à aucun compte', async () => {
    const { app: a } = await app(DEFAULT_PLUGINS);
    const wa = (a.ctx.ext.preuves as { whatsapp: { taxpayerByPhone(m: string): unknown } }).whatsapp;
    const tp = a.ctx.taxpayers.taxpayers.all().find((t) => /^\+243\d{9}$/.test(t.phone))!;
    const digits = tp.phone.replace(/\D/g, '');
    expect(wa.taxpayerByPhone(digits)).toBeDefined();
    expect(wa.taxpayerByPhone(digits.slice(-9))).toBeUndefined();
    expect(wa.taxpayerByPhone(digits.slice(-8))).toBeUndefined();
    expect(wa.taxpayerByPhone(`33${digits.slice(-9)}`)).toBeUndefined();
  });
});
