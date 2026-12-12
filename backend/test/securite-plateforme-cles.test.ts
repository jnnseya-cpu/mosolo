/**
 * Audit de sécurité du 12/12/2026 — console « Clés et raccordements » (le super-administrateur R26 décide seul,
 * décision du 01/10/2026) : garde-fous ajoutés sans seconde personne.
 *  - démonstration publique + clé réelle (ou adresse publique) : AUCUNE écriture, tous groupes ;
 *  - plafond d'IA borné, adresse de retour sur la même origine, boucle locale réservée aux tests ;
 *  - authentification renforcée récente ; alerte ÉLEVÉE (R17, R19, R28) à chaque changement d'une variable de paiement ;
 *  - circuit à deux personnes réactivable : la PERSONNE (assertDistinctPerson), pas seulement le compte ;
 *  - clé maîtresse faible refusée ; fichier des clés authentifié (HMAC), ancien format migré, droits 600.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { AuditLog } from '../src/core/audit.js';
import { ACR, type User } from '../src/core/auth.js';
import { ManualClock } from '../src/core/clock.js';
import { registerPersonResolver } from '../src/core/policy.js';
import { variable } from '../src/modules/integrations/inventory.js';
import { CONSOLE_FILE_FORMAT, IntegrationConfigService, checkFormat, gardeConsole, parseMasterKey } from '../src/modules/integrations/service.js';
import { DEFAULT_PLUGINS } from '../src/plugins/index.js';

const v = (n: string) => variable(n)!;
const ctx = (env: Record<string, string> = {}, extra: Partial<Parameters<typeof gardeConsole>[3]> = {}) => ({ demo: true, production: false, env: (n: string) => env[n], ...extra });
const NOW = '2026-12-12T09:00:00.000Z';
const CLE_FORTE = () => randomBytes(32).toString('hex');

const admin = (auth?: Partial<NonNullable<User['auth']>>): User => ({
  id: 'u-superadmin', name: 'Super-administrateur', roles: ['R26'], entity: 'PLATEFORME',
  ...(auth ? { auth: { method: 'bearer', sessionId: 's1', acr: ACR.MFA, amr: ['pwd', 'otp'], authTime: NOW, expiresAt: '2026-12-12T10:00:00.000Z', ...auth } } : {}),
} as unknown as User);

const svc = (processEnv: Record<string, string | undefined>, extra: Partial<ConstructorParameters<typeof IntegrationConfigService>[2]> = {}) => {
  const clock = new ManualClock(NOW);
  return new IntegrationConfigService(clock, new AuditLog(clock, 'k'), { processEnv, demo: false, ...extra });
};

describe('Démonstration publique : toute écriture refusée, pour tous les groupes', () => {
  it('clé réelle d’un prestataire dans l’environnement ⇒ refus même pour SMS, e-mail, cartes… ; démonstration protégée par mot de passe : permis', () => {
    const reel = { MOSOLO_SMS_PROVIDER_KEY: 'cle-reelle-fournisseur-sms-000000' };
    for (const n of ['SMS_GATEWAY_SECRET', 'MOSOLO_EMAIL_PROVIDER_KEY', 'KODA_WEBHOOK_SECRET', 'MOSOLO_PUBLIC_URL']) {
      expect(gardeConsole(v(n), 'DEFINIR', 'valeur-quelconque-0000000000', ctx(reel)), n).toMatch(/tous les groupes/);
    }
    expect(gardeConsole(v('SMS_GATEWAY_SECRET'), 'RETIRER', undefined, ctx({ OPENAI_API_KEY: 'sk-proj-x' }))).toMatch(/tous les groupes/);
    expect(gardeConsole(v('SMS_GATEWAY_SECRET'), 'DEFINIR', 'valeur-quelconque-0000000000', ctx(reel, { demoProtegee: true }))).toBeNull();
    // Hors démonstration : inchangé.
    expect(gardeConsole(v('SMS_GATEWAY_SECRET'), 'DEFINIR', 'valeur-quelconque-0000000000', ctx(reel, { demo: false }))).toBeNull();
  });

  it('démonstration joignable à une adresse publique (MOSOLO_PUBLIC_URL non locale) sans mot de passe ⇒ refus', () => {
    expect(gardeConsole(v('SMS_GATEWAY_SECRET'), 'DEFINIR', 'valeur-quelconque-0000000000', ctx({ MOSOLO_PUBLIC_URL: 'https://demo.mosolo.example' }))).toMatch(/tous les groupes/);
    expect(gardeConsole(v('SMS_GATEWAY_SECRET'), 'DEFINIR', 'valeur-quelconque-0000000000', ctx({ MOSOLO_PUBLIC_URL: 'http://localhost:8080' }))).toBeNull();
  });
});

describe('Valeurs bornées', () => {
  it('plafond quotidien d’IA : au plus 1000', () => {
    expect(gardeConsole(v('MOSOLO_IA_PLAFOND_JOUR'), 'DEFINIR', '1001', ctx({}, { demo: false }))).toMatch(/au plus 1000/);
    expect(gardeConsole(v('MOSOLO_IA_PLAFOND_JOUR'), 'DEFINIR', '1000', ctx({}, { demo: false }))).toBeNull();
  });

  it('KODA_SUCCESS_URL : même origine que MOSOLO_PUBLIC_URL, sinon refus (redirection ouverte)', () => {
    const c = (publicUrl?: string) => ctx({}, { demo: false, ...(publicUrl ? { publicUrl } : {}) });
    expect(gardeConsole(v('KODA_SUCCESS_URL'), 'DEFINIR', 'https://attaquant.example/merci', c('https://mosolo.kinshasa.cd'))).toMatch(/même origine/);
    expect(gardeConsole(v('KODA_SUCCESS_URL'), 'DEFINIR', 'https://mosolo.kinshasa.cd.attaquant.example/x', c('https://mosolo.kinshasa.cd'))).toMatch(/même origine/);
    expect(gardeConsole(v('KODA_SUCCESS_URL'), 'DEFINIR', 'https://mosolo.kinshasa.cd/paiement/retour', c('https://mosolo.kinshasa.cd'))).toBeNull();
    expect(gardeConsole(v('KODA_SUCCESS_URL'), 'DEFINIR', 'https://mosolo.kinshasa.cd/paiement/retour', c())).toMatch(/MOSOLO_PUBLIC_URL/);
    // Retrait (valeur vide) toujours possible.
    expect(gardeConsole(v('KODA_SUCCESS_URL'), 'RETIRER', undefined, c())).toBeNull();
  });

  it('adresse locale http : tests automatisés seulement, jamais en démonstration réelle ni en production', () => {
    expect(checkFormat(v('BITRIPAY_BASE_URL'), 'http://127.0.0.1:9000/v1', { production: false, demo: true, test: false })).toMatch(/https/);
    expect(checkFormat(v('BITRIPAY_BASE_URL'), 'http://localhost:9000/v1', { production: true, test: true })).toMatch(/https/);
    expect(checkFormat(v('BITRIPAY_BASE_URL'), 'http://127.0.0.1:9000/v1', { production: false, test: true })).toBeNull();
    expect(gardeConsole(v('BITRIPAY_BASE_URL'), 'DEFINIR', 'http://127.0.0.1:9000/v1', ctx({}, { demo: false, test: false }))).toMatch(/bitripay\.com/);
  });
});

describe('Authentification renforcée récente, alerte de paiement, personne distincte', () => {
  it('jeton de session sans TOTP ⇒ MFA_REQUIRED ; authentification trop ancienne ⇒ RECENT_AUTH_REQUIRED ; récente ⇒ appliquée', () => {
    const s = svc({ MOSOLO_CONFIG_MASTER_KEY: CLE_FORTE() });
    const p = { kind: 'DEFINIR' as const, value: 'sk_test_ABCDEFGHIJKLMNOPQRST', motif: 'Raccordement' };
    expect(() => s.propose(admin({ acr: ACR.PWD }), 'KODA_API_KEY', p)).toThrow(expect.objectContaining({ code: 'MFA_REQUIRED' }));
    expect(() => s.propose(admin({ authTime: '2026-12-12T08:00:00.000Z' }), 'KODA_API_KEY', p)).toThrow(expect.objectContaining({ code: 'RECENT_AUTH_REQUIRED' }));
    expect(s.propose(admin({ authTime: '2026-12-12T08:50:00.000Z' }), 'KODA_API_KEY', p).status).toBe('APPROUVEE');
  });

  it('variable de paiement modifiée ⇒ alerte ÉLEVÉE, sans valeur, Trésor (R17), coffre (R19) et sécurité (R28) notifiés ; autre variable : pas d’alerte', async () => {
    const app = buildApp({ clock: new ManualClock(NOW), seed: true, plugins: DEFAULT_PLUGINS, secrets: { auditHmacKey: 'k', providerSecrets: {}, commsProviderKeys: {} } });
    await app.ready();
    const definir = (name: string, value: string) => app.inject({
      method: 'POST', url: `/v1/integrations/keys/${name}/proposals`, headers: { 'x-demo-user': 'u-superadmin', 'content-type': 'application/json' },
      payload: JSON.stringify({ kind: 'DEFINIR', value, motif: 'Raccordement' }),
    });
    const SECRET = 'sk_test_VALEUR_SECRETE_0123456789';
    expect((await definir('KODA_API_KEY', SECRET)).statusCode).toBe(201);
    expect((await definir('SMS_GATEWAY_SECRET', 'secret-passerelle-sms-0000000001')).statusCode).toBe(201);
    const alertes = app.ctx.alerts.list().filter((a) => a.type === 'PAYMENT_KEY_CHANGED');
    expect(alertes).toHaveLength(1);
    expect(alertes[0]).toMatchObject({ severity: 'HIGH', context: { variable: 'KODA_API_KEY' } });
    expect(JSON.stringify(alertes)).not.toContain(SECRET);
    const notifies = new Set(app.ctx.comms.deliveries.all().filter((d) => d.eventCode === 'fraud.alert.raised').map((d) => d.recipientId));
    for (const role of ['R17', 'R19', 'R28'] as const) {
      const comptes = app.ctx.users.withRole(role);
      expect(comptes.length, role).toBeGreaterThan(0);
      expect(comptes.some((u) => notifies.has(u.id)), role).toBe(true);
    }
    await app.close();
  });

  it('deux personnes (réactivé) : deux comptes d’une même personne ne peuvent pas proposer puis approuver', () => {
    const s = svc({ MOSOLO_CONFIG_MASTER_KEY: CLE_FORTE() }, { deuxPersonnes: true });
    const second = { ...admin(), id: 'u-superadmin-bis' } as User;
    registerPersonResolver((id) => (id.startsWith('u-superadmin') ? 'PERSONNE-1' : undefined));
    try {
      const p = s.propose(admin(), 'KODA_API_KEY', { kind: 'DEFINIR', value: 'sk_test_ABCDEFGHIJKLMNOPQRST', motif: 'Raccordement' });
      expect(p.status).toBe('EN_ATTENTE');
      expect(() => s.approve(second, p.id)).toThrow(expect.objectContaining({ code: 'SAME_PERSON' }));
    } finally {
      registerPersonResolver(() => undefined);
    }
  });
});

describe('Clé maîtresse et fichier des clés', () => {
  it('clé maîtresse faible (octets identiques, peu de valeurs distinctes) refusée ; clé aléatoire acceptée', () => {
    expect(() => parseMasterKey('a'.repeat(64), { exigerForte: true })).toThrow(/trop faible/);
    expect(() => parseMasterKey('aabbccdd'.repeat(8), { exigerForte: true })).toThrow(/trop faible/);
    expect(() => parseMasterKey(Buffer.alloc(32, 7).toString('base64'), { exigerForte: true })).toThrow(/trop faible/);
    expect(parseMasterKey(CLE_FORTE(), { exigerForte: true })).toHaveLength(32);
    // Le service, hors tests automatisés, refuse de démarrer avec une clé faible.
    expect(() => svc({ MOSOLO_CONFIG_MASTER_KEY: 'a'.repeat(64) })).toThrow(/trop faible/);
  });

  const TOUCHED = ['MOSOLO_CONSOLE_FILE'];
  const saved = Object.fromEntries(TOUCHED.map((k) => [k, process.env[k]]));
  afterEach(() => { for (const k of TOUCHED) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

  it('fichier authentifié (HMAC, droits 600) ; fichier modifié ⇒ REFUSÉ, rien rechargé, copie conservée ; ancien format ⇒ migré une fois', () => {
    const dossier = mkdtempSync(join(tmpdir(), 'mosolo-securite-cles-'));
    const fichier = join(dossier, 'sous', 'cles.json');
    const master = CLE_FORTE();
    const env = { MOSOLO_CONFIG_MASTER_KEY: master };
    const s1 = svc(env, { fichier });
    s1.propose(admin(), 'SMS_GATEWAY_SECRET', { kind: 'DEFINIR', value: 'secret-passerelle-sms-0000000001', motif: 'Raccordement' });
    const doc = JSON.parse(readFileSync(fichier, 'utf8'));
    expect(doc).toMatchObject({ format: CONSOLE_FILE_FORMAT, mac: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(statSync(fichier).mode & 0o777).toBe(0o600);
    expect(statSync(join(dossier, 'sous')).mode & 0o777).toBe(0o700);
    expect(readdirSync(join(dossier, 'sous')).filter((f) => f.endsWith('.tmp'))).toEqual([]);

    // Relecture conforme.
    const s2 = svc(env, { fichier });
    s2.chargerFichier();
    expect(s2.sourceOf('SMS_GATEWAY_SECRET')).toBe('CONSOLE');

    // Altération (retour arrière d'une version, suppression d'une valeur…) : refus net, aucune valeur rechargée.
    writeFileSync(fichier, JSON.stringify({ ...doc, values: doc.values.map((x: { version: number }) => ({ ...x, version: x.version + 1 })) }));
    const s3 = svc(env, { fichier });
    s3.chargerFichier();
    expect(s3.sourceOf('SMS_GATEWAY_SECRET')).toBe('ABSENTE');
    expect(s3.persistance()).toMatchObject({ active: false, detail: expect.stringMatching(/REFUSÉ/) });
    s3.propose(admin(), 'MOSOLO_EMAIL_PROVIDER_KEY', { kind: 'DEFINIR', value: 'cle-email-0000000000000001', motif: 'Raccordement' });
    expect(readdirSync(join(dossier, 'sous')).some((f) => f.startsWith('cles.json.refuse-'))).toBe(true);

    // Ancien format sans MAC : accepté une fois, réécrit authentifié.
    const { mac: _mac, ...sansMac } = JSON.parse(readFileSync(fichier, 'utf8'));
    writeFileSync(fichier, JSON.stringify({ ...sansMac, format: 'mosolo-console/1' }));
    const s4 = svc(env, { fichier });
    s4.chargerFichier();
    expect(s4.sourceOf('MOSOLO_EMAIL_PROVIDER_KEY')).toBe('CONSOLE');
    expect(JSON.parse(readFileSync(fichier, 'utf8'))).toMatchObject({ format: CONSOLE_FILE_FORMAT, mac: expect.any(String) });
    expect(existsSync(fichier)).toBe(true);
  });
});
