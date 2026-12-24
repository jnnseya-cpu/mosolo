/**
 * Accès restreint à une DÉMONSTRATION hébergée (troisième passe GO / NO-GO, 28/09/2026, défaut D3-06).
 *
 * En mode démonstration, l'en-tête `x-demo-user` permet de se présenter sous n'importe quel rôle (c'est le principe du
 * sélecteur de démonstration). Un service de démonstration ouvert à tous sur Internet laisse donc n'importe qui agir
 * comme Gouverneur, Trésor ou administrateur sur les données fictives. Ce garde AJOUTE (sans rien retirer) un mot de
 * passe d'accès commun, en authentification HTTP « Basic » gérée nativement par les navigateurs :
 *
 *  - actif SEULEMENT en mode démonstration ET si `MOSOLO_DEMO_ACCESS_PASSWORD` est renseignée (sinon : comportement
 *    inchangé) ; hors démonstration, la variable est sans effet (l'authentification réelle s'applique) ;
 *  - mot de passe d'au moins 12 caractères (sinon refus de démarrer) ; comparaison à temps constant ; jamais journalisé ;
 *  - exemptés : sonde `/health` (Cloud Run, Docker), requêtes CORS `OPTIONS`, webhooks signés des prestataires ;
 *  - après un accès réussi, un témoin (cookie) HttpOnly SameSite=Strict est posé : les requêtes de l'application qui
 *    portent leur propre en-tête `Authorization: Bearer` (connexion par code) restent admises sans nouvelle saisie.
 *  - audit de sécurité du 12/12/2026 : dérivation scrypt ASYNCHRONE (la boucle d'événements n'est plus bloquée) et
 *    budget de tentatives Basic par adresse IP (10 par minute — par défaut, à confirmer par le maître d'ouvrage ;
 *    MOSOLO_TENTATIVES_PAR_MINUTE) vérifié AVANT toute dérivation : 429 + Retry-After au-delà.
 */
import { createHash, createHmac, randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto';
import { cheminCanonique } from './chemin.js';
import type { FastifyInstance } from 'fastify';
import { TokenBucket, attemptBudgetFromEnv } from '../plugins/socle/rate-limit.js';
import { ConfigurationError, isDemoMode } from './auth.js';

export const DEMO_ACCESS_ENV = 'MOSOLO_DEMO_ACCESS_PASSWORD';
export const DEMO_ACCESS_COOKIE = 'mosolo_demo_acces';
const MIN_LENGTH = 12;

const digest = (s: string) => createHash('sha256').update(s, 'utf8').digest();
/** Mot de passe : dérivation scrypt salée (coût volontaire contre la force brute, 01/12/2026). */
const SEL = randomBytes(16);
const derive = (s: string) => scryptSync(s, SEL, 32, { N: 16384, r: 8, p: 1 });
/** Même dérivation, asynchrone : utilisée pour chaque requête (jamais de scrypt synchrone sur le chemin d'une requête). */
const deriveAsync = (s: string) => new Promise<Buffer>((resolve, reject) => {
  scrypt(s, SEL, 32, { N: 16384, r: 8, p: 1 }, (err, key) => (err ? reject(err) : resolve(key)));
});

/** Mot de passe d'accès configuré (null : garde inactif). Refus explicite d'un mot de passe trop court. */
export function demoAccessPassword(env: NodeJS.ProcessEnv = process.env): string | null {
  const v = env[DEMO_ACCESS_ENV]?.trim();
  if (!v || !isDemoMode(env)) return null;
  if (v.length < MIN_LENGTH) throw new ConfigurationError(`${DEMO_ACCESS_ENV} : au moins ${MIN_LENGTH} caractères (mot de passe d'accès à la démonstration).`);
  return v;
}

const STATIC_FILE = /^\/(?!v1\/)(?:assets|media|icons|map|ocr|tiles|fonts)\/[^?#]+$|^\/(?!v1\/)[^/?#]+\.(?:js|mjs|css|png|webp|svg|ico|webmanifest|json|woff2?)$/;

function exempt(method: string, url: string): boolean {
  const path = cheminCanonique(url);
  if (method === 'OPTIONS' || path === '/health' || /^\/v1\/providers\/[^/]+\/webhooks$/.test(path)) return true;
  // Fichiers statiques de l'application (code public, aucune donnée) : exemptés pour que la page se charge même quand
  // un navigateur (onglets intégrés des applications mobiles) ne renvoie ni l'identifiant Basic ni le témoin pour les
  // ressources de la page (28/09/2026). Les pages HTML et toute l'API /v1 restent protégées.
  // Jamais l'API ni les pages légères : un chemin d'API qui finit par « .js » n'est pas un fichier statique (audit 12/12/2026).
  return (method === 'GET' || method === 'HEAD') && STATIC_FILE.test(path) && !path.startsWith('/v1/') && !path.startsWith('/l/');
}

/** Installe le garde (premier crochet utile, avant la résolution de l'utilisateur de démonstration). */
export function installDemoAccessGate(app: FastifyInstance, env: NodeJS.ProcessEnv = process.env): boolean {
  const password = demoAccessPassword(env);
  if (!password) return false;
  const expected = derive(password);
  const cookieValue = createHmac('sha256', password).update('mosolo-demo-acces/1').digest('hex');
  const expectedCookie = digest(cookieValue);
  const budget = attemptBudgetFromEnv(env);
  const attempts = new TokenBucket(budget.capacity, budget.refillMs);
  app.addHook('onRequest', async (req, reply) => {
    if (exempt(req.method, req.url)) return;
    const cookies = typeof req.headers.cookie === 'string' ? req.headers.cookie : '';
    const c = new RegExp(`(?:^|;\\s*)${DEMO_ACCESS_COOKIE}=([0-9a-f]{64})`).exec(cookies);
    if (c && timingSafeEqual(digest(c[1]!), expectedCookie)) return;
    const h = req.headers.authorization;
    const m = typeof h === 'string' ? /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(h.trim()) : null;
    if (m) {
      // Budget par IP AVANT la dérivation scrypt (déni de service par calcul).
      const t = attempts.take(`ip:${req.ip}`, Date.now());
      if (!t.allowed) {
        return reply.code(429).header('retry-after', String(t.retryAfterS)).type('application/problem+json')
          .send({ type: 'urn:mosolo:probleme:demo-access-throttled', title: 'Accès à la démonstration', status: 429, code: 'DEMO_ACCESS_THROTTLED', detail: `Trop de tentatives depuis cette adresse : réessayez dans ${t.retryAfterS} s.`, retryAfter: t.retryAfterS });
      }
      const decoded = Buffer.from(m[1]!, 'base64').toString('utf8');
      const given = decoded.includes(':') ? decoded.slice(decoded.indexOf(':') + 1) : decoded;
      if (given.length <= 256 && timingSafeEqual(await deriveAsync(given), expected)) {
        // L'en-tête Basic n'est pas un jeton de session : retiré avant l'authentification des routes.
        delete req.headers.authorization;
        const secure = req.protocol === 'https' ? '; Secure' : '';
        void reply.header('set-cookie', `${DEMO_ACCESS_COOKIE}=${cookieValue}; Path=/; HttpOnly; SameSite=Strict; Max-Age=43200${secure}`);
        return;
      }
    }
    return reply.code(401).header('www-authenticate', 'Basic realm="KINSHASA MOSOLO - demonstration", charset="UTF-8"')
      .type('application/problem+json')
      .send({ type: 'urn:mosolo:probleme:demo-access-required', title: 'Accès à la démonstration', status: 401, code: 'DEMO_ACCESS_REQUIRED', detail: 'Démonstration à accès restreint : saisissez le mot de passe communiqué par l’équipe du projet.' });
  });
  return true;
}
