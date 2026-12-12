/**
 * Module « socle » : authentification réelle (fournisseur d'identité local compatible OIDC, jetons de session),
 * limitation de débit globale, rattachement de la persistance PostgreSQL optionnelle (DATABASE_URL).
 *
 * Ordre : peut être placé n'importe où dans DEFAULT_PLUGINS (la persistance s'attache dans `routes`, après toutes les
 * données de démonstration de tous les modules) ; recommandé EN DERNIER pour que la limitation de débit s'ajoute
 * après tous les crochets des autres modules.
 */
import { ApiError } from '../../core/errors.js';
import type { AppContext } from '../../context.js';
import { registerBearerVerifier } from '../../core/auth.js';
import { getActivePersistence, type PersistenceRuntime } from '../../persistence/runtime.js';
import { definePlugin, type MosoloPlugin } from '../types.js';
import { installRateLimit, rateLimitFromEnv, type RateLimitConfig } from './rate-limit.js';
import { collectRows } from '../../persistence/registry.js';
import { BulkExportService } from './exports.js';
import { installMtls, mtlsFromEnv, type MtlsConfig } from './mtls.js';
import { PasskeyService, webauthnFromEnv } from './passkeys.js';
import { redactExportRows, registerSocleRoutes } from './routes.js';
import { IdentityProviderService, type IdpOptions } from './service.js';

export interface SocleOptions {
  idp?: IdpOptions;
  /** Configuration de limitation ; défaut : variables d'environnement (désactivée sous vitest sauf MOSOLO_RATE_LIMIT=on). */
  rateLimit?: RateLimitConfig;
  /** Moteur de persistance ; défaut : celui préparé par persistence/boot.ts (DATABASE_URL), sinon aucun. */
  persistence?: PersistenceRuntime | null;
}

export interface SocleService {
  idp: IdentityProviderService;
  rateLimit: RateLimitConfig;
  persistence: PersistenceRuntime | null;
  /** Clés d'accès FIDO2 / WebAuthn (§ 31). */
  passkeys: PasskeyService;
  /** Extraction massive à trois visas (§ 12.3, § 12.5, § 31.1). */
  bulk: BulkExportService;
  /** TLS mutuel des partenaires, points agréés et terminaux (§ 30.1) — désactivé par défaut. */
  mtls: MtlsConfig;
}

export function createSoclePlugin(opts: SocleOptions = {}): MosoloPlugin<SocleService> {
  return definePlugin<SocleService>({
    name: 'socle',
    create: (ctx: AppContext) => {
      const idp = new IdentityProviderService(ctx, {
        issuer: process.env.MOSOLO_OIDC_ISSUER,
        jwtPrivateKeyPem: process.env.MOSOLO_JWT_PRIVATE_KEY?.replace(/\\n/g, '\n'),
        ...opts.idp,
      });
      registerBearerVerifier(ctx.users, (token) => idp.verifyAccessToken(token));
      const persistence = opts.persistence === undefined ? getActivePersistence() ?? null : opts.persistence;
      // Identifiants leurres des clés d'accès : dérivés de la clé de signature des jetons (stable), sinon aléatoires.
      const passkeys = new PasskeyService(ctx, webauthnFromEnv(), process.env.MOSOLO_JWT_PRIVATE_KEY || opts.idp?.jwtPrivateKeyPem);
      idp.attachPasskeys(passkeys);
      const bulk = new BulkExportService(ctx, () => redactExportRows(collectRows(ctx)).rows);
      return { idp, rateLimit: opts.rateLimit ?? rateLimitFromEnv(), persistence, passkeys, bulk, mtls: mtlsFromEnv() };
    },
    routes: (app, ctx, svc) => {
      // Identifiants de démonstration : après les utilisateurs semés par TOUS les modules (les `routes` suivent les `seed`).
      svc.idp.seedDemo();
      // Persistance : après les données de démonstration de TOUS les modules (les `routes` suivent tous les `seed`).
      if (svc.persistence && !svc.persistence.attached) {
        svc.persistence.attach(ctx);
        // « Clés et raccordements » : valeurs approuvées restaurées ⇒ effets vivants réappliqués (canaux de communication) ;
        // les connecteurs de paiement, eux, se reconstruisent d'eux-mêmes à la prochaine lecture (empreinte).
        ctx.integrations.applyLiveEffects();
        const rt = svc.persistence;
        ctx.storageHealth = () => ({ degraded: rt.degraded, consecutiveFailures: rt.status().consecutiveFailures });
        // Stockage en échec (deuxième passe adverse, 27/09/2026) : toute écriture est refusée (503, RFC 9457) au lieu
        // d'être acceptée puis perdue au prochain arrêt ; un prestataire recevant 503 renverra son rappel plus tard.
        app.addHook('onRequest', async (req, reply) => {
          if (!rt.degraded || req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return;
          const e = new ApiError(503, 'STOCKAGE_INDISPONIBLE', 'Enregistrement momentanément impossible : le stockage est indisponible. Aucune opération n’a été effectuée ; réessayez dans quelques minutes.');
          return reply.code(503).header('retry-after', '60').type('application/problem+json').send(e.toProblem(req.url));
        });
        app.addHook('onClose', async () => {
          await svc.persistence?.flush().catch(() => undefined);
        });
      }
      installRateLimit(app, ctx, svc.rateLimit);
      installMtls(app, ctx, svc.mtls);
      registerSocleRoutes(app, ctx, svc);
    },
  });
}

export const soclePlugin = createSoclePlugin();
