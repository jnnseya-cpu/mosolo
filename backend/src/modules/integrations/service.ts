/**
 * « Clés et raccordements » (29/09/2026) — console du super-administrateur (R26), validée par une seconde personne
 * (R26 ou responsable sécurité R28), pour DÉFINIR ou FAIRE TOURNER les clés et secrets des services externes, EN PLUS de
 * la configuration par variables d'environnement (qui reste en place et prioritaire).
 *
 * Doctrine :
 *  - ÉCRITURE SEULE : aucune route ne renvoie une valeur, pas même masquée ; seules la présence, la source active et la
 *    version sont affichées ;
 *  - CHIFFREMENT AU REPOS : AES-256-GCM, clé maîtresse MOSOLO_CONFIG_MASTER_KEY (environnement seulement), vecteur aléatoire
 *    par valeur, nom de la variable lié en données authentifiées (un bloc ne peut pas être déplacé vers une autre
 *    variable). Sans clé maîtresse : la console REFUSE toute écriture (hors démonstration, où une clé éphémère, perdue au
 *    redémarrage, est utilisée et signalée) ;
 *  - DEUX PERSONNES : une personne propose, une personne DISTINCTE approuve ; rien ne s'applique avant l'approbation ;
 *    une proposition refusée voit sa valeur chiffrée effacée ;
 *  - AUDIT sans valeur (qui, quand, quelle variable, quelle décision) ;
 *  - RÉSOLUTION : la variable d'environnement PRÉVAUT ; la valeur de la console ne s'applique qu'en son absence, et la
 *    source active est affichée — choix « par défaut — à confirmer par le maître d'ouvrage » ;
 *  - PRISE EN COMPTE SANS REDÉPLOIEMENT : les connecteurs relisent la configuration par le résolveur (empreinte).
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { RoleCode } from '@mosolo/shared';
import type { AuditLog } from '../../core/audit.js';
import type { AlertService } from '../alerts/service.js';
import { ACR, isProduction, requireAcr, type User } from '../../core/auth.js';
import type { Clock } from '../../core/clock.js';
import { sha256Hex } from '../../core/crypto.js';
import { ApiError, conflict, forbidden, notFound, unprocessable } from '../../core/errors.js';
import { assertDistinctPerson, authorize } from '../../core/policy.js';
import { IdGenerator, InMemoryRepository } from '../../core/repository.js';
import { parseEd25519PublicKey } from '../payments/connectors/bitripay.js';
import { CONNECTOR_BASE_VARS, INVENTORY, variable, type FormatRule, type IntegrationVariable } from './inventory.js';

/** Bloc chiffré (jamais la valeur en clair). */
export interface EncryptedBlob {
  alg: 'AES-256-GCM';
  /** Empreinte courte de la clé maîtresse (12 caractères hexadécimaux de SHA-256), pour détecter un changement de clé. */
  keyId: string;
  iv: string;
  tag: string;
  ct: string;
}

export type ProposalKind = 'DEFINIR' | 'RETIRER';
export type ProposalStatus = 'EN_ATTENTE' | 'APPROUVEE' | 'REJETEE' | 'REMPLACEE';

export interface ConfigProposal {
  id: string;
  variable: string;
  kind: ProposalKind;
  status: ProposalStatus;
  motif: string;
  proposedBy: string;
  proposedAt: string;
  decidedBy?: string;
  decidedAt?: string;
  decisionMotif?: string;
  /** Valeur chiffrée en attente ; effacée (null) dès la décision (copiée dans la valeur active si approuvée). */
  blob: EncryptedBlob | null;
}

/** Vue publique d'une proposition (sans valeur ni bloc chiffré). */
export interface ProposalView {
  id: string;
  variable: string;
  kind: ProposalKind;
  status: ProposalStatus;
  motif: string;
  proposedBy: string;
  proposedAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionMotif: string | null;
  /** Vrai si une valeur chiffrée est en attente (jamais la valeur). */
  valueHeld: boolean;
}

/** Valeur ACTIVE de la console pour une variable (identifiant = nom de la variable). */
export interface ConsoleValue {
  id: string;
  version: number;
  /** null : valeur retirée par décision à deux personnes (l'historique reste dans les propositions et l'audit). */
  blob: EncryptedBlob | null;
  proposalId: string;
  proposedBy: string;
  approvedBy: string;
  effectiveAt: string;
}

/** Dernière réception d'un webhook entrant (hors prestataires connectés, suivis par le module de paiement). */
export interface InboundDelivery {
  id: string;
  at: string;
  verification: 'VALIDE' | 'REFUSEE' | 'SIMULEE';
  code: string | null;
}

export type ActiveSource = 'ENVIRONNEMENT' | 'CONSOLE' | 'ABSENTE';

/** Groupes dont les valeurs s'appliquent sur la seule décision du super-administrateur (décision du 01/10/2026). */
/**
 * Décisions du maître d'ouvrage du 01/10/2026 : d'abord les clés d'IA, puis TOUTES les clés (paiement compris) sont
 * appliquées sur la seule décision du super-administrateur (R26), sans seconde personne. Le circuit d'approbation
 * reste disponible (routes conservées) pour les propositions antérieures encore en attente.
 */
export const APPROBATION_UNIQUE_TOUTES = true;
export const APPROBATION_UNIQUE = new Set<string>(['ia']);
export const APPROBATION_UNIQUE_MOTIF = 'Approbation unique du super-administrateur (décisions du maître d’ouvrage du 01/10/2026 : clés d’IA, puis toutes les clés).';

export const RESOLUTION_RULE = 'La variable d’environnement prévaut ; la valeur de la console ne s’applique qu’en son absence (par défaut — à confirmer par le maître d’ouvrage).';

const MIN_SECRET_LENGTH = 16; // règle existante des secrets de rappel (context.ts), reprise ici.
const isDemoValue = (v: string) => /^demo-/i.test(v.trim());

/** Contrôle de format ; message sans jamais citer la valeur. */
export function checkFormat(v: IntegrationVariable, value: string, opts: { production: boolean; demo?: boolean; test?: boolean }): string | null {
  const name = v.name;
  // Clé publique PEM : retours à la ligne admis (format standard) ; partout ailleurs, refusés.
  if (value !== value.trim() || (v.format !== 'CLE_PUBLIQUE_ED25519' && /[\r\n\t]/.test(value))) return `${name} : espaces ou retours à la ligne en début, en fin ou à l’intérieur refusés.`;
  if (value.length === 0) return `${name} : valeur vide.`;
  if (value.length > 4096) return `${name} : valeur trop longue.`;
  if (v.secret && isDemoValue(value)) return `${name} : valeur de démonstration publique refusée.`;
  const serverKey = (restricted: boolean) => {
      if (/^pk_/.test(value)) return `${name} : clé publiable pk_… refusée — seule une clé secrète sk_… côté serveur est admise (jamais dans le navigateur).`;
      if (!restricted && /^rk_/.test(value)) return `${name} : clé en lecture seule rk_… refusée — une clé secrète sk_… est requise.`;
      const m = (restricted ? /^(?:sk|rk)_(test|live)_([A-Za-z0-9_]+)$/ : /^sk_(test|live)_([A-Za-z0-9_]+)$/).exec(value);
      if (!m) return `${name} : clé attendue au format sk_test_… ou sk_live_…${restricted ? ' (ou clé restreinte rk_test_… / rk_live_…)' : ''} (lettres, chiffres, soulignés).`;
      if (m[2]!.length < MIN_SECRET_LENGTH) return `${name} : clé trop courte (au moins ${MIN_SECRET_LENGTH} caractères après le préfixe).`;
      // En production déclarée, une clé de test est refusée (par défaut — à confirmer par le maître d'ouvrage).
      if (opts.production && m[1] === 'test') return `${name} : clé de test refusée en production (NODE_ENV=production) — clé *_live_… attendue.`;
      return null;
  };
  const rules: Record<FormatRule, () => string | null> = {
    CLE_SECRETE_SK: () => serverKey(false),
    CLE_SECRETE_SK_OU_RK: () => serverKey(true),
    SECRET_WHSEC: () => {
      const m = /^whsec_([A-Za-z0-9_+/=-]+)$/.exec(value);
      if (!m) return `${name} : secret de point de terminaison attendu au format whsec_….`;
      return m[1]!.length < MIN_SECRET_LENGTH ? `${name} : secret trop court (au moins ${MIN_SECRET_LENGTH} caractères après whsec_).` : null;
    },
    SECRET: () => (value.length < MIN_SECRET_LENGTH ? `${name} : secret trop court (au moins ${MIN_SECRET_LENGTH} caractères).` : /\s/.test(value) ? `${name} : espaces refusés.` : null),
    URL_HTTPS: () => {
      try {
        const u = new URL(value);
        const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
        // Audit du 12/12/2026 : adresse locale http admise SEULEMENT pendant les tests automatisés (VITEST ou
        // NODE_ENV=test), jamais en démonstration ni en production.
        if (u.protocol === 'https:' || (u.protocol === 'http:' && loopback && boucleLocaleAdmise(opts))) return null;
        return `${name} : adresse https attendue.`;
      } catch {
        return `${name} : URL invalide.`;
      }
    },
    BOOLEEN: () => (/^(true|false|1|0|oui|non|yes|no)$/i.test(value) ? null : `${name} : true ou false attendu.`),
    EXPOSANT_0_2: () => (value === '0' || value === '2' ? null : `${name} : 0 ou 2 attendu.`),
    LISTE_OPERATEURS: () => (/^[a-z][a-z0-9_]{1,30}(,[a-z][a-z0-9_]{1,30})*$/.test(value) ? null : `${name} : liste d’opérateurs séparés par des virgules attendue (ex. orange_cd,mpesa_cd).`),
    ALIAS_COFFRE: () => (/^[A-Z0-9][A-Z0-9-]{2,63}$/.test(value) ? null : `${name} : alias du coffre attendu (majuscules, chiffres, tirets).`),
    COMPTE_CONNECTE: () => (/^acct_[A-Za-z0-9_]{4,64}$/.test(value) ? null : `${name} : identifiant de compte connecté acct_… attendu.`),
    NOM_CHAMP: () => (/^[a-z][a-z0-9_]{1,40}$/.test(value) ? null : `${name} : nom de champ en minuscules attendu (ex. return_url).`),
    CLE_PUBLIQUE_ED25519: () => {
      try {
        parseEd25519PublicKey(value);
        return null;
      } catch {
        return `${name} : clé publique Ed25519 invalide (PEM ou 32 octets en base64 attendus).`;
      }
    },
    TEXTE: () => null,
  };
  return rules[v.format]();
}

/** Exécution sous les tests automatisés (VITEST ou NODE_ENV=test). */
export function enTestAutomatise(env: Record<string, string | undefined> = process.env): boolean {
  return !!env.VITEST || env.NODE_ENV === 'test';
}

/** Adresse locale (localhost, 127.0.0.1) : tests automatisés seulement, jamais en démonstration ni en production. */
function boucleLocaleAdmise(opts: { production: boolean; demo?: boolean; test?: boolean }): boolean {
  if (opts.production) return false;
  return opts.test ?? enTestAutomatise();
}

/** Âge maximal de l'authentification renforcée pour écrire dans la console (minutes, par défaut — à confirmer). */
export const CLES_AUTH_RECENTE_MINUTES = 15;

/** Plafond maximal du nombre quotidien d'appels à l'IA externe saisi dans la console (par défaut — à confirmer). */
export const IA_PLAFOND_JOUR_MAX = 1000;

/**
 * Variables critiques pour l'argent (audit du 12/12/2026) : clés et réglages des passerelles de paiement, secrets de
 * webhook, alias des comptes de règlement / bénéficiaires. Chaque changement lève une alerte ÉLEVÉE (sans valeur)
 * adressée au Trésor (R17), au gestionnaire du coffre des bénéficiaires (R19) et à la sécurité (R28).
 */
export function estVariablePaiementCritique(name: string): boolean {
  return /^(BITRIPAY|KODA)_/.test(name) || /_WEBHOOK_SECRET$/.test(name) || /SETTLEMENT|BENEFICIA|ALIAS/.test(name);
}
export const ROLES_ALERTE_PAIEMENT: RoleCode[] = ['R17', 'R19', 'R28'];

/** Variables d'adresse de retour (succès, annulation…) : même origine que MOSOLO_PUBLIC_URL, ou vide. */
const estAdresseDeRetour = (name: string) => /_(SUCCESS|RETURN|CANCEL|FAILURE|ERROR)_URL$/.test(name);

/** Hôtes admis pour les adresses d'API saisies dans la console (l'environnement peut toujours les remplacer). */
const HOTES_PRESTATAIRES: Record<string, string> = { BITRIPAY_BASE_URL: 'bitripay.com', KODA_BASE_URL: 'kodajnn.com' };
/** Contrôles de signature et de confirmation : décision du 29/09/2026, jamais désactivables depuis la console. */
const CONTROLES_EXIGES = new Set(['BITRIPAY_HMAC_REQUIRED', 'BITRIPAY_ED25519_REQUIRED', 'BITRIPAY_RESOLUTION_CHECK']);
/** Clés réelles dont la présence dans l'environnement verrouille la console d'une démonstration publique. */
const CLES_REELLES = ['BITRIPAY_API_KEY', 'KODA_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY'];
/** Groupes verrouillés historiquement (24/10/2026) ; depuis l'audit du 12/12/2026, TOUS les groupes le sont. */
const GROUPES_VERROUILLES_EN_DEMO = new Set(['bitripay', 'koda', 'plateforme', 'ia']);
/**
 * Toute clé d'API réelle d'un prestataire (paiement, IA, communications : variables secrètes *_API_KEY et
 * *_PROVIDER_KEY de l'inventaire), en plus de la liste historique. Les secrets de webhook n'en sont pas.
 */
function clesReellesPresentes(env: (n: string) => string | undefined): boolean {
  if (CLES_REELLES.some((n) => env(n))) return true;
  return INVENTORY.some((v) => v.secret && /_(API_KEY|PROVIDER_KEY)$/.test(v.name) && !!env(v.name));
}
/** Démonstration joignable publiquement : MOSOLO_PUBLIC_URL de l'environnement désigne un hôte qui n'est pas local. */
function adressePubliqueNonLocale(env: (n: string) => string | undefined): boolean {
  const u = env('MOSOLO_PUBLIC_URL');
  if (!u) return false;
  try {
    return !['localhost', '127.0.0.1', '[::1]'].includes(new URL(u).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Garde-fous de la console (audit de sécurité du 24/10/2026), en plus du contrôle de format — message sans valeur :
 *  - adresse d'API d'un prestataire : hôte du prestataire seulement (sinon la clé API partirait vers un tiers) ;
 *  - contrôles de signature (HMAC, Ed25519) et confirmation de résolution : jamais désactivés depuis la console ;
 *  - plafond quotidien d'appels à l'IA : nombre entier ;
 *  - démonstration publique (n'importe qui peut s'y présenter sous n'importe quel rôle) : dès qu'une clé réelle est
 *    fournie par l'environnement, les variables de paiement, d'adresse publique et d'IA ne se changent plus depuis la
 *    console — l'environnement du serveur fait foi.
 */
export function gardeConsole(v: IntegrationVariable, kind: 'DEFINIR' | 'RETIRER', value: string | undefined, ctx: { demo: boolean; production: boolean; env: (n: string) => string | undefined; demoProtegee?: boolean; test?: boolean; publicUrl?: string | undefined }): string | null {
  // Démonstration protégée par un mot de passe d'accès (MOSOLO_DEMO_ACCESS_PASSWORD) : elle n'est plus « publique ».
  if (ctx.demo && !ctx.demoProtegee && GROUPES_VERROUILLES_EN_DEMO.has(v.group) && CLES_REELLES.some((n) => ctx.env(n))) {
    return `${v.name} : démonstration publique avec des clés réelles dans l’environnement — modification depuis la console refusée ; modifier l’environnement du serveur.`;
  }
  // Audit du 12/12/2026 : démonstration publique (sans mot de passe d'accès) avec une clé réelle d'un prestataire dans
  // l'environnement, ou joignable à une adresse publique : AUCUNE écriture de la console, pour TOUS les groupes.
  if (ctx.demo && !ctx.demoProtegee && (clesReellesPresentes(ctx.env) || adressePubliqueNonLocale(ctx.env))) {
    return `${v.name} : démonstration publique (sans mot de passe d’accès) avec une clé réelle dans l’environnement ou une adresse publique — toute écriture de la console est refusée, pour tous les groupes ; modifier l’environnement du serveur ou protéger la démonstration (MOSOLO_DEMO_ACCESS_PASSWORD).`;
  }
  if (kind !== 'DEFINIR' || value === undefined) return null;
  const hote = HOTES_PRESTATAIRES[v.name];
  if (hote) {
    let h: string;
    try { h = new URL(value).hostname.toLowerCase(); } catch { return null; } // le contrôle de format signale l'URL invalide
    const boucle = ['localhost', '127.0.0.1', '[::1]'].includes(h) && boucleLocaleAdmise(ctx);
    if (!boucle && h !== hote && !h.endsWith(`.${hote}`)) return `${v.name} : seule une adresse du prestataire (${hote}) est admise depuis la console.`;
  }
  if (CONTROLES_EXIGES.has(v.name) && /^(false|0|non|no)$/i.test(value.trim())) {
    return `${v.name} : contrôle exigé (décision du 29/09/2026) — il ne peut pas être désactivé depuis la console.`;
  }
  if (v.name === 'MOSOLO_IA_PLAFOND_JOUR' && !/^\d{1,6}$/.test(value.trim())) return `${v.name} : nombre entier attendu (0 = IA externe coupée).`;
  // Plafond borné (audit du 12/12/2026) : au plus IA_PLAFOND_JOUR_MAX appels par jour (par défaut — à confirmer).
  if (v.name === 'MOSOLO_IA_PLAFOND_JOUR' && Number(value.trim()) > IA_PLAFOND_JOUR_MAX) return `${v.name} : au plus ${IA_PLAFOND_JOUR_MAX} appels par jour (par défaut — à confirmer par le maître d’ouvrage).`;
  // Adresse de retour après paiement : même origine que l'adresse publique de la plateforme (sinon redirection ouverte).
  if (estAdresseDeRetour(v.name)) {
    let origine: string | null;
    try { origine = ctx.publicUrl ? new URL(ctx.publicUrl).origin : null; } catch { origine = null; }
    let cible: string;
    try { cible = new URL(value).origin; } catch { return null; } // le contrôle de format signale l'URL invalide
    if (!origine) return `${v.name} : définir d’abord MOSOLO_PUBLIC_URL — l’adresse de retour doit être sur la même origine que la plateforme (ou rester vide).`;
    if (cible !== origine) return `${v.name} : l’adresse de retour doit être sur la même origine que MOSOLO_PUBLIC_URL (ou rester vide).`;
  }
  return null;
}

/** Nombre minimal d'octets distincts dans une clé maîtresse de 32 octets (une clé aléatoire en compte environ 30). */
export const MASTER_KEY_MIN_DISTINCT = 16;

/**
 * Lecture de la clé maîtresse (32 octets, hexadécimal ou base64) ; `null` si absente, erreur si mal formée.
 * Audit du 12/12/2026 : une clé faible (octets tous identiques, moins de 16 valeurs d'octet distinctes) est refusée.
 * Seuls les tests automatisés (VITEST) admettent des clés de test lisibles, sauf `exigerForte: true`.
 */
export function parseMasterKey(raw: string | undefined, opts: { exigerForte?: boolean } = {}): Buffer | null {
  const v = raw?.trim();
  if (!v) return null;
  let key: Buffer | null = null;
  if (/^[0-9a-fA-F]{64}$/.test(v)) key = Buffer.from(v, 'hex');
  else {
    const b = Buffer.from(v, 'base64');
    if (b.length === 32) key = b;
  }
  if (!key) throw new ApiError(500, 'CONFIG_MASTER_KEY_INVALID', 'MOSOLO_CONFIG_MASTER_KEY invalide : 32 octets attendus (64 caractères hexadécimaux ou base64).');
  const exigerForte = opts.exigerForte ?? !process.env.VITEST;
  if (exigerForte && new Set(key).size < MASTER_KEY_MIN_DISTINCT) {
    throw new ApiError(500, 'CONFIG_MASTER_KEY_WEAK', `MOSOLO_CONFIG_MASTER_KEY trop faible : au moins ${MASTER_KEY_MIN_DISTINCT} valeurs d’octet distinctes attendues sur 32 (générer une clé aléatoire, ex. « openssl rand -hex 32 »).`);
  }
  return key;
}

/** JSON canonique (clés triées, récursif) : base de l'authentification du fichier des clés. */
export function jsonCanonique(x: unknown): string {
  if (Array.isArray(x)) return `[${x.map(jsonCanonique).join(',')}]`;
  if (x && typeof x === 'object') {
    return `{${Object.keys(x as Record<string, unknown>).filter((k) => (x as Record<string, unknown>)[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${jsonCanonique((x as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(x);
}

/** Format du fichier des clés : version 2 = document authentifié (HMAC-SHA256) ; version 1 = ancien, sans MAC. */
export const CONSOLE_FILE_FORMAT = 'mosolo-console/2';
const CONSOLE_FILE_FORMAT_ANCIEN = 'mosolo-console/1';

export interface IntegrationConfigOptions {
  /** Environnement des connecteurs de paiement (injectable en test) ; défaut : process.env. */
  connectorEnv?: Record<string, string | undefined>;
  /** Environnement du processus (autres variables). */
  processEnv?: Record<string, string | undefined>;
  demo: boolean;
  /**
   * Ancien circuit à deux personnes (une propose, une autre approuve), conservé et réactivable : option de l'application
   * ou variable d'environnement MOSOLO_CLES_DEUX_PERSONNES=true. Par défaut (décision du 01/10/2026) : désactivé — le
   * super-administrateur applique seul. Les clés d'IA restent toujours en approbation unique.
   */
  deuxPersonnes?: boolean;
  /**
   * Fichier où les valeurs de la console sont conservées (24/10/2026, demande du maître d'ouvrage : toutes les clés
   * saisies dans le compte d'administration). Contenu : blocs CHIFFRÉS seulement (AES-256-GCM), jamais une valeur en
   * clair ; exige une clé maîtresse stable (MOSOLO_CONFIG_MASTER_KEY). Défaut : variable MOSOLO_CONSOLE_FILE.
   */
  fichier?: string;
}

export class IntegrationConfigService {
  readonly proposals = new InMemoryRepository<ConfigProposal>();
  readonly values = new InMemoryRepository<ConsoleValue>();
  /** Dernière réception par webhook entrant (SMS, SVI, WhatsApp, rappels génériques). */
  readonly inbound = new InMemoryRepository<InboundDelivery>();
  private readonly ids = new IdGenerator();
  private readonly masterKey: Buffer | null;
  readonly masterKeyState: 'PRESENTE' | 'EPHEMERE_DEMO' | 'ABSENTE';
  private readonly keyId: string | null;
  private cache: { fp: string; values: Map<string, string> } | null = null;
  /** Abonnés aux changements approuvés (canaux de communication…). */
  private readonly listeners: (() => void)[] = [];
  /** Alertes de sécurité (branchées par les routes) : changement d'une variable critique pour l'argent. */
  private alerter: Pick<AlertService, 'raise'> | null = null;
  /** Fichier des clés refusé (authentification en échec) : copie conservée avant toute réécriture. */
  private fichierRefuse = false;

  constructor(private readonly clock: Clock, private readonly audit: AuditLog, private readonly opts: IntegrationConfigOptions) {
    const env = opts.processEnv ?? process.env;
    const key = parseMasterKey(env.MOSOLO_CONFIG_MASTER_KEY, { exigerForte: !env.VITEST });
    if (key) {
      this.masterKey = key;
      this.masterKeyState = 'PRESENTE';
    } else if (opts.demo) {
      // Démonstration : clé éphémère (valeurs illisibles après redémarrage — signalé dans la console).
      this.masterKey = randomBytes(32);
      this.masterKeyState = 'EPHEMERE_DEMO';
    } else {
      this.masterKey = null;
      this.masterKeyState = 'ABSENTE';
    }
    this.keyId = this.masterKey ? sha256Hex(this.masterKey).slice(0, 12) : null;
  }

  onChange(fn: () => void): void {
    this.listeners.push(fn);
  }

  /**
   * Authentification renforcée (mot de passe + TOTP, niveau MFA) ET récente (moins de CLES_AUTH_RECENTE_MINUTES) pour
   * proposer ou appliquer une valeur. En démonstration par en-tête (aucun contexte d'authentification), levée comme
   * partout ailleurs (requireAcr).
   */
  private exigerAuthentificationRecente(user: User): void {
    requireAcr(user, ACR.MFA);
    if (!user.auth) return;
    const age = this.clock.now().getTime() - Date.parse(user.auth.authTime);
    if (!Number.isFinite(age) || age > CLES_AUTH_RECENTE_MINUTES * 60_000) {
      throw forbidden('RECENT_AUTH_REQUIRED', `Clés et raccordements : authentification renforcée de moins de ${CLES_AUTH_RECENTE_MINUTES} minutes exigée — reconnectez-vous (mot de passe + code TOTP).`, { maxAgeMinutes: CLES_AUTH_RECENTE_MINUTES });
    }
  }

  /** Branche le service d'alertes (Trésor R17, coffre R19, sécurité R28 notifiés des changements critiques). */
  brancherAlertes(alerter: IntegrationConfigService['alerter']): void {
    this.alerter = alerter;
  }

  private get envProcessus(): Record<string, string | undefined> {
    return this.opts.processEnv ?? process.env;
  }

  /** Applique les effets vivants (après une approbation ou une restauration de la persistance). */
  applyLiveEffects(): void {
    for (const fn of this.listeners) fn();
  }

  private baseEnv(name: string): string | undefined {
    const env = CONNECTOR_BASE_VARS.has(name) ? this.opts.connectorEnv ?? this.opts.processEnv ?? process.env : this.opts.processEnv ?? process.env;
    const v = env[name];
    return v === undefined || v === '' ? undefined : v;
  }

  // ------------------------------------------------------------------ chiffrement
  private encrypt(name: string, value: string): EncryptedBlob {
    if (!this.masterKey || !this.keyId) throw this.noMasterKey();
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.masterKey, iv);
    cipher.setAAD(Buffer.from(`mosolo-config:${name}`, 'utf8'));
    const ct = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return { alg: 'AES-256-GCM', keyId: this.keyId, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ct: ct.toString('base64') };
  }

  private decrypt(name: string, blob: EncryptedBlob): string | undefined {
    if (!this.masterKey || blob.keyId !== this.keyId) return undefined;
    try {
      const d = createDecipheriv('aes-256-gcm', this.masterKey, Buffer.from(blob.iv, 'base64'));
      d.setAAD(Buffer.from(`mosolo-config:${name}`, 'utf8'));
      d.setAuthTag(Buffer.from(blob.tag, 'base64'));
      return Buffer.concat([d.update(Buffer.from(blob.ct, 'base64')), d.final()]).toString('utf8');
    } catch {
      return undefined;
    }
  }

  private noMasterKey(): ApiError {
    return conflict('CONFIG_MASTER_KEY_ABSENT',
      'Écriture refusée : MOSOLO_CONFIG_MASTER_KEY est absente — aucune valeur ne peut être chiffrée au repos. Renseignez la clé maîtresse (32 octets) dans l’environnement, ou configurez la variable directement dans l’environnement.');
  }

  // ------------------------------------------------------------------ résolution
  /** Empreinte des valeurs actives de la console (changement ⇒ reconstruction des connecteurs). */
  fingerprint(names?: ReadonlySet<string>): string {
    return this.values.all().filter((v) => !names || names.has(v.id)).map((v) => `${v.id}:${v.version}:${v.blob ? 1 : 0}`).sort().join('|');
  }

  private consoleValues(): Map<string, string> {
    const fp = this.fingerprint();
    if (this.cache?.fp === fp) return this.cache.values;
    const values = new Map<string, string>();
    for (const v of this.values.all()) {
      if (!v.blob) continue;
      const plain = this.decrypt(v.id, v.blob);
      if (plain !== undefined) values.set(v.id, plain);
    }
    this.cache = { fp, values };
    return values;
  }

  /** Source active d'une variable : environnement (prioritaire), console, ou absente. */
  sourceOf(name: string): ActiveSource {
    if (this.baseEnv(name) !== undefined) return 'ENVIRONNEMENT';
    const meta = variable(name);
    if (meta && meta.effect !== 'ENVIRONNEMENT_SEUL' && this.consoleValues().has(name)) return 'CONSOLE';
    return 'ABSENTE';
  }

  /** Valeur résolue (usage INTERNE au serveur uniquement : jamais renvoyée par une route). */
  value(name: string): string | undefined {
    const env = this.baseEnv(name);
    if (env !== undefined) return env;
    const meta = variable(name);
    if (!meta || meta.effect === 'ENVIRONNEMENT_SEUL') return undefined;
    return this.consoleValues().get(name);
  }

  /** Environnement résolu des connecteurs de paiement : base + valeurs de la console pour les variables absentes. */
  connectorEnv(): Record<string, string | undefined> {
    const base = { ...(this.opts.connectorEnv ?? this.opts.processEnv ?? process.env) };
    for (const [name, v] of this.consoleValues()) {
      if (CONNECTOR_BASE_VARS.has(name) && (base[name] === undefined || base[name] === '')) base[name] = v;
    }
    return base;
  }

  // ------------------------------------------------------------------ circuit à deux personnes
  propose(user: User, name: string, input: { kind: ProposalKind; value?: string; motif: string }): ProposalView {
    authorize(user, 'integration.propose');
    // Audit du 12/12/2026 : authentification renforcée récente exigée pour proposer ou appliquer une valeur (le
    // super-administrateur reste seul à décider — décision du 01/10/2026).
    this.exigerAuthentificationRecente(user);
    const meta = variable(name);
    if (!meta) throw notFound('UNKNOWN_VARIABLE', `Variable inconnue de l’inventaire : ${name}`);
    if (meta.effect === 'ENVIRONNEMENT_SEUL') {
      throw conflict('ENVIRONMENT_ONLY', `${name} ne peut être définie que dans l’environnement (lue au démarrage ou clé interne du socle).`);
    }
    if (!this.masterKey) throw this.noMasterKey();
    const garde = gardeConsole(meta, input.kind, input.value?.trim(), {
      demo: this.opts.demo, production: isProduction(this.envProcessus), env: (n) => this.baseEnv(n),
      demoProtegee: this.envProcessus.MOSOLO_DEMO_ACCESS_PASSWORD?.trim().length ? true : false,
      test: enTestAutomatise(this.envProcessus), publicUrl: this.value('MOSOLO_PUBLIC_URL'),
    });
    if (garde) {
      this.audit.append({
        actor: { kind: 'user', id: user.id, roles: user.roles }, action: 'integration.config.refused', resourceType: 'integration_variable', resourceId: name,
        outcome: 'DENIED', details: { variable: name, reason: 'GARDE_CONSOLE' },
      });
      throw forbidden('CONSOLE_GUARD', garde);
    }
    let blob: EncryptedBlob | null = null;
    if (input.kind === 'DEFINIR') {
      if (typeof input.value !== 'string') throw unprocessable('VALUE_REQUIRED', `${name} : valeur requise.`);
      // Copier-coller (02/10/2026) : espaces et retours à la ligne en début et en fin retirés avant contrôle ; ceux de
      // l'intérieur restent refusés (sauf clé PEM).
      const value = input.value.trim();
      const problem = checkFormat(meta, value, { production: isProduction(this.envProcessus), demo: this.opts.demo, test: enTestAutomatise(this.envProcessus) });
      if (problem) {
        this.audit.append({
          actor: { kind: 'user', id: user.id, roles: user.roles }, action: 'integration.config.refused', resourceType: 'integration_variable', resourceId: name,
          outcome: 'FAILURE', details: { variable: name, reason: 'FORMAT', rule: meta.format },
        });
        throw unprocessable('INVALID_VALUE_FORMAT', problem, { variable: name, rule: meta.format });
      }
      blob = this.encrypt(name, value);
    } else if (!this.values.get(name)?.blob) {
      throw conflict('NOTHING_TO_REMOVE', `${name} : aucune valeur de la console à retirer.`);
    }
    // Une seule proposition en attente par variable : la précédente est remplacée (sa valeur chiffrée est effacée).
    const now = this.clock.now().toISOString();
    for (const p of this.proposals.find((x) => x.variable === name && x.status === 'EN_ATTENTE')) {
      this.proposals.update({ ...p, status: 'REMPLACEE', blob: null, decidedAt: now, decidedBy: user.id, decisionMotif: 'Remplacée par une nouvelle proposition.' });
    }
    const proposal = this.proposals.insert({
      id: this.ids.next('CFGP'), variable: name, kind: input.kind, status: 'EN_ATTENTE', motif: input.motif,
      proposedBy: user.id, proposedAt: now, blob,
    });
    this.audit.append({
      actor: { kind: 'user', id: user.id, roles: user.roles }, action: 'integration.config.proposed', resourceType: 'integration_variable', resourceId: name,
      details: { proposalId: proposal.id, variable: name, kind: input.kind, secret: meta.secret, note: 'Valeur jamais journalisée.' },
    });
    // Décision du maître d'ouvrage (01/10/2026) : les clés des fournisseurs d'IA (groupe « ia ») sont appliquées sur la
    // seule décision du super-administrateur, sans seconde personne. Les autres groupes (paiement, SMS…) gardent la règle
    // des deux personnes.
    const deuxPersonnes = this.opts.deuxPersonnes ?? /^(true|1|oui)$/i.test((this.opts.processEnv ?? process.env).MOSOLO_CLES_DEUX_PERSONNES?.trim() ?? '');
    if ((APPROBATION_UNIQUE_TOUTES && !deuxPersonnes) || APPROBATION_UNIQUE.has(meta.group)) return this.appliquer(user, proposal, APPROBATION_UNIQUE_MOTIF).proposal;
    return this.proposalView(proposal);
  }

  approve(user: User, proposalId: string, motif?: string): { proposal: ProposalView; effective: boolean; activeSource: ActiveSource } {
    authorize(user, 'integration.approve');
    this.exigerAuthentificationRecente(user); // audit du 12/12/2026 : authentification renforcée pour appliquer une valeur
    const p = this.proposals.get(proposalId);
    if (!p) throw notFound('PROPOSAL_NOT_FOUND', 'Proposition inconnue.');
    if (p.status !== 'EN_ATTENTE') throw conflict('PROPOSAL_NOT_PENDING', `Proposition déjà ${p.status.toLowerCase()}.`);
    // Règle des deux personnes (circuit réactivable) : la PERSONNE, pas seulement le compte (assertDistinctPerson :
    // deux comptes d'une même personne sont une seule personne — audit du 12/12/2026).
    let memePersonne = p.proposedBy === user.id;
    if (!memePersonne) {
      try {
        assertDistinctPerson(user.id, [p.proposedBy], 'Règle des deux personnes : la personne qui a proposé ne peut pas approuver sa propre proposition.');
      } catch (e) {
        if (!(e instanceof ApiError)) throw e;
        memePersonne = true;
      }
    }
    if (memePersonne) {
      this.audit.append({
        actor: { kind: 'user', id: user.id, roles: user.roles }, action: 'integration.config.refused', resourceType: 'integration_variable', resourceId: p.variable,
        outcome: 'DENIED', details: { proposalId: p.id, reason: 'MEME_PERSONNE' },
      });
      throw forbidden('SAME_PERSON', 'Règle des deux personnes : la personne qui a proposé ne peut pas approuver sa propre proposition.');
    }
    if (!this.masterKey) throw this.noMasterKey();
    return this.appliquer(user, p, motif);
  }

  /** Rend effective une proposition (approbation par une seconde personne, ou approbation unique du groupe « ia »). */
  private appliquer(user: User, p: ConfigProposal, motif?: string): { proposal: ProposalView; effective: boolean; activeSource: ActiveSource } {
    const now = this.clock.now().toISOString();
    const prev = this.values.get(p.variable);
    const next = {
      id: p.variable, version: (prev?.version ?? 0) + 1, blob: p.kind === 'DEFINIR' ? p.blob : null,
      proposalId: p.id, proposedBy: p.proposedBy, approvedBy: user.id, effectiveAt: now,
    };
    if (prev) this.values.update(next);
    else this.values.insert(next);
    this.ecrireFichier();
    const decided = this.proposals.update({ ...p, status: 'APPROUVEE', blob: null, decidedBy: user.id, decidedAt: now, ...(motif ? { decisionMotif: motif } : {}) });
    const activeSource = this.sourceOf(p.variable);
    this.audit.append({
      actor: { kind: 'user', id: user.id, roles: user.roles }, action: 'integration.config.approved', resourceType: 'integration_variable', resourceId: p.variable,
      details: { proposalId: p.id, variable: p.variable, kind: p.kind, version: next.version, proposedBy: p.proposedBy, approbationUnique: p.proposedBy === user.id, activeSource, note: 'Valeur jamais journalisée.' },
    });
    // Variable critique pour l'argent : alerte ÉLEVÉE au Trésor (R17), au coffre des bénéficiaires (R19) et à la
    // sécurité (R28), à CHAQUE changement — jamais la valeur (audit du 12/12/2026).
    if (estVariablePaiementCritique(p.variable)) {
      this.alerter?.raise({
        type: 'PAYMENT_KEY_CHANGED', severity: 'HIGH', source: 'cles-raccordements',
        detail: `Changement de la variable de paiement ${p.variable} (${p.kind === 'DEFINIR' ? 'définie' : 'retirée'}, version ${next.version}) par ${user.id} — valeur jamais communiquée.`,
        context: { variable: p.variable, kind: p.kind, version: next.version, proposalId: p.id, by: user.id },
        actor: { kind: 'user', id: user.id, roles: user.roles }, notifyRoles: ROLES_ALERTE_PAIEMENT,
      });
    }
    this.applyLiveEffects();
    return { proposal: this.proposalView(decided), effective: activeSource === 'CONSOLE' || (p.kind === 'RETIRER' && activeSource !== 'ENVIRONNEMENT'), activeSource };
  }

  reject(user: User, proposalId: string, motif: string): ProposalView {
    authorize(user, 'integration.approve');
    const p = this.proposals.get(proposalId);
    if (!p) throw notFound('PROPOSAL_NOT_FOUND', 'Proposition inconnue.');
    if (p.status !== 'EN_ATTENTE') throw conflict('PROPOSAL_NOT_PENDING', `Proposition déjà ${p.status.toLowerCase()}.`);
    const decided = this.proposals.update({ ...p, status: 'REJETEE', blob: null, decidedBy: user.id, decidedAt: this.clock.now().toISOString(), decisionMotif: motif });
    this.audit.append({
      actor: { kind: 'user', id: user.id, roles: user.roles }, action: 'integration.config.rejected', resourceType: 'integration_variable', resourceId: p.variable,
      details: { proposalId: p.id, variable: p.variable, kind: p.kind, proposedBy: p.proposedBy },
    });
    return this.proposalView(decided);
  }

  /** Vue d'une proposition : JAMAIS la valeur, ni le bloc chiffré. */
  proposalView(p: ConfigProposal): ProposalView {
    return {
      id: p.id, variable: p.variable, kind: p.kind, status: p.status, motif: p.motif, proposedBy: p.proposedBy, proposedAt: p.proposedAt,
      decidedBy: p.decidedBy ?? null, decidedAt: p.decidedAt ?? null, decisionMotif: p.decisionMotif ?? null, valueHeld: !!p.blob,
    };
  }

  listProposals(user: User) {
    authorize(user, 'integration.read');
    return this.proposals.all().slice().reverse().map((p) => this.proposalView(p));
  }

  /** Inventaire : noms, rôle, source active, présence, version — JAMAIS une valeur (même masquée). */
  // ------------------------------------------------------------------ conservation durable (fichier chiffré)
  private persistanceDetail: { active: boolean; detail: string } | null = null;

  private cheminFichier(): string | undefined {
    const f = this.opts.fichier ?? (this.opts.processEnv ?? process.env).MOSOLO_CONSOLE_FILE?.trim();
    return f ? f : undefined;
  }

  /** État de la conservation des valeurs saisies (affiché en tête de la console, sans valeur). */
  persistance(): { active: boolean; detail: string } {
    if (this.persistanceDetail) return this.persistanceDetail;
    const f = this.cheminFichier();
    if (!this.opts.demo && !f) return { active: true, detail: 'Valeurs conservées par la base de données de la plateforme (chiffrées).' };
    if (!f) return { active: false, detail: 'Les valeurs saisies ici sont PERDUES à chaque redémarrage du serveur : renseigner MOSOLO_CONSOLE_FILE (fichier sur un volume durable) et MOSOLO_CONFIG_MASTER_KEY.' };
    if (this.masterKeyState !== 'PRESENTE') return { active: false, detail: 'MOSOLO_CONFIG_MASTER_KEY absente : la clé maîtresse change à chaque démarrage, les valeurs ne peuvent pas être conservées.' };
    return { active: true, detail: 'Valeurs conservées après redémarrage (fichier chiffré AES-256-GCM, aucune valeur en clair).' };
  }

  /** Chargement au démarrage des valeurs conservées (après le rattachement des connecteurs, qui se reconstruisent). */
  chargerFichier(): void {
    const f = this.cheminFichier();
    if (!f || this.masterKeyState !== 'PRESENTE' || !existsSync(f)) return;
    try {
      const doc = JSON.parse(readFileSync(f, 'utf8')) as { format?: string; keyId?: string; values?: ConsoleValue[]; mac?: string };
      if ((doc.format !== CONSOLE_FILE_FORMAT && doc.format !== CONSOLE_FILE_FORMAT_ANCIEN) || !Array.isArray(doc.values)) throw new Error('format inconnu');
      if (doc.keyId !== this.keyId) {
        this.persistanceDetail = { active: false, detail: 'Fichier des clés illisible : il a été chiffré avec une autre clé maîtresse (MOSOLO_CONFIG_MASTER_KEY a changé). Ressaisir les valeurs.' };
        return;
      }
      // Audit du 12/12/2026 : le document entier est authentifié (HMAC dérivé de la clé maîtresse, JSON canonique
      // version comprise). Échec ⇒ AUCUNE valeur rechargée (refus net), copie conservée avant toute réécriture.
      let migration = false;
      if (doc.format === CONSOLE_FILE_FORMAT) {
        const attendu = this.macFichier({ format: doc.format, keyId: doc.keyId, values: doc.values });
        const recu = typeof doc.mac === 'string' ? Buffer.from(doc.mac, 'hex') : Buffer.alloc(0);
        if (recu.length !== attendu.length || !timingSafeEqual(recu, attendu)) {
          this.fichierRefuse = true;
          this.persistanceDetail = { active: false, detail: 'Fichier des clés REFUSÉ : son authentification (HMAC) a échoué — fichier modifié hors de la plateforme. Aucune valeur n’a été rechargée ; vérifier le serveur puis ressaisir les valeurs.' };
          this.audit.append({
            actor: { kind: 'system', id: 'cles-raccordements' }, action: 'integration.console.fichier.refuse', resourceType: 'integration_console', resourceId: 'fichier',
            outcome: 'DENIED', details: { reason: 'MAC_INVALIDE' },
          });
          return;
        }
      } else {
        // Ancien format sans MAC : accepté UNE fois, puis réécrit authentifié (journalisé).
        migration = true;
      }
      for (const v of doc.values) {
        if (!variable(v.id)) continue;
        if (this.values.get(v.id)) this.values.update(v);
        else this.values.insert(v);
      }
      if (migration) {
        this.audit.append({
          actor: { kind: 'system', id: 'cles-raccordements' }, action: 'integration.console.fichier.migre', resourceType: 'integration_console', resourceId: 'fichier',
          details: { de: CONSOLE_FILE_FORMAT_ANCIEN, vers: CONSOLE_FILE_FORMAT, note: 'Ancien fichier sans authentification accepté une fois puis réécrit avec HMAC.' },
        });
        console.warn('[cles-raccordements] Fichier des clés à l’ancien format (sans HMAC) : accepté une fois et réécrit authentifié.');
        this.ecrireFichier();
      }
      this.applyLiveEffects();
    } catch (e) {
      this.persistanceDetail = { active: false, detail: `Fichier des clés illisible (${e instanceof Error ? e.message : 'erreur'}) : les valeurs n’ont pas été rechargées.` };
    }
  }

  /** HMAC-SHA256 du document (clé dérivée de la clé maîtresse, distincte de la clé de chiffrement). */
  private macFichier(doc: { format: string; keyId: string | null | undefined; values: unknown }): Buffer {
    if (!this.masterKey) throw this.noMasterKey();
    const cleMac = createHmac('sha256', this.masterKey).update('mosolo-console-mac/v1').digest();
    return createHmac('sha256', cleMac).update(jsonCanonique(doc), 'utf8').digest();
  }

  /** Écriture atomique (fichier temporaire au nom aléatoire puis renommage, droits 600, dossier 700), document authentifié. */
  private ecrireFichier(): void {
    const f = this.cheminFichier();
    if (!f || this.masterKeyState !== 'PRESENTE') return;
    try {
      mkdirSync(dirname(f), { recursive: true, mode: 0o700 });
      // Fichier refusé au démarrage : une copie est conservée pour l'enquête avant la première réécriture.
      if (this.fichierRefuse && existsSync(f)) {
        copyFileSync(f, `${f}.refuse-${randomBytes(4).toString('hex')}`);
        this.fichierRefuse = false;
      }
      const tmp = `${f}.${randomBytes(8).toString('hex')}.tmp`;
      const doc = { format: CONSOLE_FILE_FORMAT, keyId: this.keyId, values: this.values.all() };
      writeFileSync(tmp, JSON.stringify({ ...doc, mac: this.macFichier(doc).toString('hex') }), { mode: 0o600, flag: 'wx' });
      renameSync(tmp, f);
      chmodSync(f, 0o600);
      this.persistanceDetail = null;
    } catch (e) {
      this.persistanceDetail = { active: false, detail: `Écriture du fichier des clés impossible (${e instanceof Error ? e.message : 'erreur'}) : la valeur est appliquée mais sera perdue au redémarrage.` };
    }
  }

  inventory(user: User) {
    authorize(user, 'integration.read');
    const consoleVals = this.consoleValues();
    return INVENTORY.map((v) => {
      const cv = this.values.get(v.name);
      const pending = this.proposals.findOne((p) => p.variable === v.name && p.status === 'EN_ATTENTE');
      const envPresent = this.baseEnv(v.name) !== undefined;
      const consolePresent = !!cv?.blob;
      return {
        name: v.name, group: v.group, purpose: v.purpose, secret: v.secret, required: v.required, effect: v.effect, format: v.format,
        proposedName: !!v.proposedName, readBy: v.readBy, settable: v.effect !== 'ENVIRONNEMENT_SEUL',
        envPresent, consolePresent,
        /** Valeur de la console présente mais illisible (clé maîtresse changée ou éphémère perdue). */
        consoleUnreadable: consolePresent && !consoleVals.has(v.name),
        activeSource: this.sourceOf(v.name),
        consoleVersion: cv?.version ?? null, consoleEffectiveAt: cv?.effectiveAt ?? null, consoleApprovedBy: cv?.approvedBy ?? null, consoleProposedBy: cv?.proposedBy ?? null,
        pending: pending ? { id: pending.id, kind: pending.kind, proposedBy: pending.proposedBy, proposedAt: pending.proposedAt } : null,
      };
    });
  }

  /** Réception d'un webhook entrant (journal de la dernière réception ; jamais le corps ni la signature). */
  recordInbound(id: string, verification: InboundDelivery['verification'], code: string | null = null): void {
    const rec = { id, at: this.clock.now().toISOString(), verification, code };
    if (this.inbound.get(id)) this.inbound.update(rec);
    else this.inbound.insert(rec);
  }
}
