/**
 * « Bouclier » — pare-feu applicatif de la plateforme (01/12/2026). Première ligne, avant toute route :
 *  - REFUSE les requêtes qui portent une signature d'attaque connue (remontée de répertoire, fichiers sensibles,
 *    injection SQL ou de script, sondes d'outils d'attaque, octets nuls, caractères de contrôle) : 403
 *    `REQUETE_REFUSEE`, sans indiquer au demandeur quelle règle l'a arrêté ;
 *  - BLOQUE temporairement une adresse après plusieurs requêtes refusées (5 en 10 minutes, blocage 15 minutes —
 *    par défaut, à confirmer par le maître d'ouvrage) : 403 `ACCES_BLOQUE_TEMPORAIREMENT` ;
 *  - JOURNALISE chaque refus et chaque blocage (chaîne d'audit), ALERTE la sécurité (R28) une fois par adresse et par
 *    jour, et OUVRE un incident d'exploitation (supervision) au premier blocage.
 * Seules les requêtes porteuses d'attaque comptent : un trafic normal partagé derrière une même adresse d'opérateur
 * (CGNAT, fréquent à Kinshasa) n'est jamais bloqué pour son volume — la limitation de débit existante s'en charge.
 * Ce n'est pas une sanction d'une personne : une mesure technique, temporaire, levable par la sécurité (motif journalisé).
 * Les adresses ne sont jamais affichées en clair : empreinte (HMAC) et forme masquée seulement.
 */
import { createHmac, randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import { encodageSuspect } from './chemin.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuditLog } from './audit.js';
import type { Clock } from './clock.js';
import { kinshasaDate } from './clock.js';

export const BOUCLIER_PARAMETRES = { seuilRefus: 5, fenetreMinutes: 10, blocageMinutes: 15, statut: 'par défaut — à confirmer par le maître d’ouvrage' };

/** Signatures (sur le chemin et la requête DÉCODÉS, en minuscules). Volontairement prudentes : aucun texte ordinaire. */
const SIGNATURES: { code: string; re: RegExp }[] = [
  { code: 'REMONTEE_REPERTOIRE', re: /(?:\.\.[/\\])|(?:[/\\]\.\.(?:[/\\]|$))/ },
  { code: 'DEPOT_SOURCE', re: /(?:^|\/)\.(?:git|svn|hg|bzr)(?:\/|$|[?#])/ },
  { code: 'FICHIER_SENSIBLE', re: /(?:^|\/)(?:\.env(?:\.[a-z]+)?|\.htaccess|\.htpasswd|\.ds_store|id_rsa|web\.config|composer\.(?:json|lock)|wp-config\.php)(?:$|[/?#])|\/etc\/(?:passwd|shadow)|\/proc\/self\// },
  { code: 'SONDE_CMS', re: /(?:^|\/)(?:wp-admin|wp-login\.php|wp-content|xmlrpc\.php|phpmyadmin|pma|cgi-bin|vendor\/phpunit|boaform|actuator\/(?:env|heapdump)|\.aws\/credentials|server-status)(?:$|[/?#])|\.(?:php|asp|aspx|jsp|cgi)(?:$|[?#])/ },
  { code: 'INJECTION_SQL', re: /(?:\bunion\b[\s(/*]+(?:all[\s(/*]+)?select\b)|(?:\b(?:or|and)\b\s+['"]?\d+['"]?\s*=\s*['"]?\d+)|(?:;\s*(?:drop|truncate|alter)\s+table\b)|(?:\bsleep\s*\(\s*\d+\s*\))|(?:\bbenchmark\s*\()|(?:\bwaitfor\s+delay\b)|(?:information_schema)|(?:'\s*--)/ },
  { code: 'INJECTION_SCRIPT', re: /<\s*script\b|javascript\s*:|\bon(?:error|load|mouseover|focus)\s*=|<\s*(?:iframe|svg|img)\b[^>]*\bon\w+\s*=|\$\{jndi:/ },
  { code: 'INJECTION_COMMANDE', re: /(?:;|\|\||&&|\|)\s*(?:cat|curl|wget|bash|sh|nc|python|perl)\b\s|`[^`]*`|\$\((?:[^)]*)\)/ },
];
/** Octet nul (encodé ou non) ou caractère de contrôle (hors tabulation et fins de ligne) : jamais légitime dans une URL. */
function caractereInterdit(t: string): boolean {
  if (t.includes('%00')) return true;
  for (let i = 0; i < t.length; i++) {
    const c = t.charCodeAt(i);
    if (c < 32 && c !== 9 && c !== 10 && c !== 13) return true;
  }
  return false;
}
/** Outils d'attaque qui s'annoncent (en-tête User-Agent) : refus direct, compté. */
const OUTILS = /\b(?:sqlmap|nikto|nmap|masscan|zgrab|nuclei|wpscan|dirbuster|gobuster|ffuf|feroxbuster|hydra|acunetix|netsparker|havij|w3af|openvas|jaeles)\b/i;
/** Jamais filtrés : contrôle de santé (sondes de la plateforme d'hébergement). */
const EXEMPTES = new Set(['/health', '/healthz', '/ready']);

interface Etat {
  refus: number[];
  bloqueJusqua: number;
  motifs: string[];
  /** Agrégation du journal (12/12/2026) : début de la fenêtre journalisée et refus non encore journalisés. */
  journalDebut?: number;
  nonJournalises?: number;
}

/** Plafond dur du nombre d'adresses suivies (audit du 12/12/2026) : au-delà, les plus anciennes sont oubliées. */
export const BOUCLIER_MAX_ETATS = 100_000;

/**
 * Clé de suivi d'une adresse (audit du 12/12/2026) : IPv4 telle quelle (IPv4 mappée en IPv6 ramenée à l'IPv4) ; IPv6
 * regroupée par préfixe /64 — un abonné reçoit en général un /64 entier, sinon il changerait d'adresse à volonté.
 */
export function cleAdresse(ip: string): string {
  const brut = ip.trim().replace(/^\[|\]$/g, '').split('%')[0]!;
  const mappee = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(brut);
  if (mappee) return mappee[1]!;
  if (isIP(brut) !== 6) return brut;
  const [tete, queue] = brut.toLowerCase().split('::') as [string, string | undefined];
  const a = tete ? tete.split(':') : [];
  const b = queue !== undefined && queue !== '' ? queue.split(':') : [];
  // Un suffixe IPv4 (ex. 64:ff9b::1.2.3.4) compte pour deux groupes.
  const groupes = (g: string[]) => g.flatMap((x) => (x.includes('.') ? ['0', '0'] : [x]));
  const ga = groupes(a);
  const gb = groupes(b);
  const plein = queue === undefined ? ga : [...ga, ...Array(Math.max(0, 8 - ga.length - gb.length)).fill('0'), ...gb];
  return `${plein.slice(0, 4).map((x) => (parseInt(x || '0', 16) || 0).toString(16)).join(':')}::/64`;
}
export interface Blocage { cle: string; adresseMasquee: string; refus: number; bloqueJusqua: string; motifs: string[] }

export interface BouclierContexte {
  clock: Clock;
  audit: AuditLog;
  alerts: { raiseOnce(fingerprint: string, input: { type: string; severity: 'MEDIUM' | 'HIGH' | 'CRITICAL'; source: string; detail: string; context?: Record<string, unknown>; notifyRoles?: ('R27' | 'R28')[] }): unknown };
  /** Ouverture d'un incident d'exploitation (supervision) — branché par le module « plateforme ». */
  incident?: (input: { empreinte: string; title: string; service: string; severity: 'S2' | 'S3' }) => void;
}

/** Décode prudemment (double encodage compris) ; une chaîne indécodable est elle-même suspecte. */
function decoder(s: string): { texte: string; invalide: boolean } {
  let t = s;
  try {
    for (let i = 0; i < 2 && /%[0-9a-f]{2}/i.test(t); i++) t = decodeURIComponent(t);
    return { texte: t.toLowerCase(), invalide: false };
  } catch {
    return { texte: s.toLowerCase(), invalide: true };
  }
}

/** Analyse une requête : code de la première signature reconnue, ou null. Pure, testable. */
export function analyser(url: string, userAgent: string | undefined): string | null {
  if (url.length > 4096) return 'URL_TROP_LONGUE';
  if (encodageSuspect(url)) return 'ENCODAGE_CONTOURNEMENT';
  const { texte, invalide } = decoder(url);
  if (invalide) return 'ENCODAGE_INVALIDE';
  if (caractereInterdit(texte) || caractereInterdit(url.toLowerCase())) return 'CARACTERE_INTERDIT';
  for (const s of SIGNATURES) if (s.re.test(texte)) return s.code;
  if (userAgent && OUTILS.test(userAgent)) return 'OUTIL_ATTAQUE';
  return null;
}

export class Bouclier {
  private readonly etats = new Map<string, Etat>();
  /** Clé d'empreinte des adresses : propre à l'instance, jamais exposée (les adresses ne quittent pas la mémoire). */
  private readonly sel = randomBytes(32);
  /** Dernier nettoyage des adresses inactives (ms). */
  private dernierNettoyage = Number.NEGATIVE_INFINITY;
  actif: boolean;

  constructor(private readonly ctx: BouclierContexte, env: NodeJS.ProcessEnv = process.env) {
    this.actif = (env.MOSOLO_BOUCLIER ?? '').trim().toLowerCase() !== 'off';
  }

  private now() { return this.ctx.clock.now().getTime(); }
  /** Branche l'ouverture d'incidents d'exploitation (module « plateforme », supervision). */
  brancherIncident(fn: NonNullable<BouclierContexte['incident']>) { this.ctx.incident = fn; }
  cle(ip: string) { return createHmac('sha256', this.sel).update(ip).digest('hex').slice(0, 16); }
  private masque(ip: string) {
    if (ip.includes(':')) return `${ip.split(':').slice(0, 2).join(':')}:…`;
    const p = ip.split('.');
    return p.length === 4 ? `${p[0]}.${p[1]}.x.x` : 'adresse masquée';
  }

  /** Vrai si la requête doit être refusée ; enregistre le refus et bloque l'adresse au seuil. */
  examiner(req: Pick<FastifyRequest, 'ip' | 'url' | 'method' | 'headers' | 'id'>): { refus: false } | { refus: true; code: 'REQUETE_REFUSEE' | 'ACCES_BLOQUE_TEMPORAIREMENT'; retryAfter?: number } {
    if (!this.actif) return { refus: false };
    const chemin = req.url.split('?')[0] ?? '';
    if (EXEMPTES.has(chemin)) return { refus: false };
    const t = this.now();
    const ip = cleAdresse(req.ip || 'inconnue');
    const e = this.etats.get(ip) ?? { refus: [], bloqueJusqua: 0, motifs: [] };
    if (e.bloqueJusqua > t) return { refus: true, code: 'ACCES_BLOQUE_TEMPORAIREMENT', retryAfter: Math.ceil((e.bloqueJusqua - t) / 1000) };
    const ua = req.headers['user-agent'];
    const motif = analyser(req.url, Array.isArray(ua) ? ua[0] : ua);
    if (!motif) return { refus: false };
    const fenetre = BOUCLIER_PARAMETRES.fenetreMinutes * 60_000;
    // Requête déclenchée par un AUTRE site dans le navigateur d'un visiteur (image ou lien piégé) : refusée, mais elle ne
    // compte pas pour le blocage — sinon un site tiers ferait bloquer l'adresse de ses visiteurs (audit du 12/12/2026).
    const sfs = req.headers['sec-fetch-site'];
    if ((Array.isArray(sfs) ? sfs[0] : sfs) === 'cross-site') return { refus: true, code: 'REQUETE_REFUSEE' };
    e.refus = [...e.refus.filter((x) => t - x < fenetre), t];
    e.motifs = [...new Set([...e.motifs, motif])].slice(-10);
    const cle = this.cle(ip);
    // Journal agrégé (audit du 12/12/2026) : au plus UN événement « refus » par adresse et par fenêtre ; les refus
    // suivants de la fenêtre sont comptés et reportés dans l'événement de blocage ou dans le prochain « refus ».
    if (e.journalDebut === undefined || t - e.journalDebut >= fenetre) {
      this.ctx.audit.append({
        actor: { kind: 'public', id: `adresse:${cle}` }, action: 'securite.bouclier.refus', resourceType: 'route', resourceId: `${req.method} ${chemin.slice(0, 200)}`,
        outcome: 'DENIED', details: { motif, requete: req.id, adresse: this.masque(ip), nombre: 1, refusPrecedentsNonJournalises: e.nonJournalises ?? 0, fenetreMinutes: BOUCLIER_PARAMETRES.fenetreMinutes },
      });
      e.journalDebut = t;
      e.nonJournalises = 0;
    } else {
      e.nonJournalises = (e.nonJournalises ?? 0) + 1;
    }
    if (e.refus.length >= BOUCLIER_PARAMETRES.seuilRefus) {
      e.bloqueJusqua = t + BOUCLIER_PARAMETRES.blocageMinutes * 60_000;
      this.ctx.audit.append({
        actor: { kind: 'system', id: 'bouclier' }, action: 'securite.bouclier.blocage', resourceType: 'adresse', resourceId: cle,
        details: { refus: e.refus.length, refusAgreges: e.nonJournalises ?? 0, motifs: e.motifs, jusqua: new Date(e.bloqueJusqua).toISOString(), adresse: this.masque(ip) },
      });
      e.nonJournalises = 0;
      this.ctx.alerts.raiseOnce(`bouclier:${cle}:${kinshasaDate(this.ctx.clock.now())}`, {
        type: 'BOUCLIER_BLOCAGE', severity: 'HIGH', source: 'bouclier',
        detail: `Adresse ${this.masque(ip)} bloquée ${BOUCLIER_PARAMETRES.blocageMinutes} min après ${e.refus.length} requêtes d’attaque (${e.motifs.join(', ')}).`,
        context: { cle, motifs: e.motifs }, notifyRoles: ['R28'],
      });
      this.ctx.incident?.({ empreinte: `BOUCLIER|${kinshasaDate(this.ctx.clock.now())}`, title: 'Tentatives d’attaque bloquées par le bouclier applicatif', service: 'bouclier', severity: 'S3' });
    }
    // Ordre d'insertion = ordre d'activité : l'adresse revient en fin de table.
    this.etats.delete(ip);
    this.etats.set(ip, e);
    // Mémoire bornée : on oublie les adresses sans activité récente.
    // Nettoyage au plus une fois par minute (12/12/2026) : un parcours complet à CHAQUE refus coûterait O(n²) sous attaque.
    if (this.etats.size > 50_000 && t - this.dernierNettoyage >= 60_000) {
      this.dernierNettoyage = t;
      for (const [k, v] of this.etats) if (v.bloqueJusqua < t && !v.refus.some((x) => t - x < fenetre)) this.etats.delete(k);
    }
    // Plafond dur : au-delà, les adresses les plus anciennement actives sont oubliées.
    if (this.etats.size > BOUCLIER_MAX_ETATS) {
      for (const k of this.etats.keys()) {
        if (this.etats.size <= BOUCLIER_MAX_ETATS) break;
        this.etats.delete(k);
      }
    }
    return e.bloqueJusqua > t ? { refus: true, code: 'ACCES_BLOQUE_TEMPORAIREMENT', retryAfter: Math.ceil((e.bloqueJusqua - t) / 1000) } : { refus: true, code: 'REQUETE_REFUSEE' };
  }

  /** Nombre d'adresses suivies (contrôle du plafond de mémoire). */
  taille(): number { return this.etats.size; }

  /** Blocages en cours (adresses masquées et empreintes seulement). */
  blocages(): Blocage[] {
    const t = this.now();
    return [...this.etats.entries()].filter(([, e]) => e.bloqueJusqua > t).map(([ip, e]) => ({ cle: this.cle(ip), adresseMasquee: this.masque(ip), refus: e.refus.length, bloqueJusqua: new Date(e.bloqueJusqua).toISOString(), motifs: e.motifs }));
  }

  /** Levée anticipée par la sécurité (le motif est journalisé par l'appelant). */
  lever(cle: string): boolean {
    for (const [ip, e] of this.etats) if (this.cle(ip) === cle && e.bloqueJusqua > this.now()) { e.bloqueJusqua = 0; e.refus = []; e.journalDebut = undefined; e.nonJournalises = 0; return true; }
    return false;
  }

  /** Premier crochet : avant l'authentification et les routes. */
  installer(app: FastifyInstance) {
    app.addHook('onRequest', async (req, reply) => {
      const r = this.examiner(req);
      if (!r.refus) return;
      if (r.retryAfter) reply.header('retry-after', String(r.retryAfter));
      // Réponse volontairement générique : le demandeur n'apprend pas quelle règle l'a arrêté.
      return reply.code(403).type('application/problem+json').send({
        type: 'about:blank', title: 'Accès refusé', status: 403, code: r.code,
        detail: r.code === 'ACCES_BLOQUE_TEMPORAIREMENT' ? 'Accès temporairement bloqué. Réessayez plus tard.' : 'Requête refusée.',
      });
    });
  }
}
