import { RESIDENTIAL_SITUATIONS, LANGUAGE_CODES } from '@mosolo/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../../context.js';
import { requireUser } from '../../core/auth.js';
import { parse } from '../../core/http.js';
import { authorize } from '../../core/policy.js';
import { obligationSummary } from '../assessment/views.js';
import { maskPhone } from './service.js';
import { motifConsultation } from '../../core/consultation.js';

const registrationSchema = z.object({
  phone: z.string().regex(/^\+?[0-9 -]{9,20}$/, 'numéro de téléphone invalide'),
  fullName: z.string().trim().min(2).max(120),
  language: z.enum(LANGUAGE_CODES as [string, ...string[]]),
  situation: z.enum(RESIDENTIAL_SITUATIONS),
  email: z.string().email().optional(),
  // Compte unique (28/09/2026) : NIF facultatif (clé du compte quand il existe) et situation choisie (revendication).
  nif: z.string().trim().min(4).max(40).optional(),
  intention: z.enum(['PROPRIETAIRE', 'LOCATAIRE', 'EXPLOITANT', 'AUCUNE']).optional(),
  // Plusieurs situations possibles (spécification v1.0 § 4 : plusieurs rôles et plusieurs biens dans le même compte).
  intentions: z.array(z.enum(['PROPRIETAIRE', 'LOCATAIRE', 'EXPLOITANT'])).max(3).optional(),
}).strict();

/**
 * Durée pendant laquelle une inscription publique NON VÉRIFIÉE réserve son numéro (le temps de recevoir et saisir le
 * code) — par défaut 1 heure, à confirmer par le maître d'ouvrage. Passé ce délai, le vrai titulaire du numéro peut
 * s'inscrire : le numéro n'est réservé durablement qu'une fois vérifié.
 */
export const RESERVATION_NON_VERIFIEE_MS = 60 * 60_000;

export function registerIdentityRoutes(app: FastifyInstance, ctx: AppContext): void {
  // Comptes créés par l'inscription publique dans ce processus : seuls ceux-ci peuvent voir leur numéro NON VÉRIFIÉ
  // libéré (jamais un compte assisté, repris, ou de démonstration).
  const inscriptionsPubliques = new Set<string>();

  /** Inscription publique « nue » restée sans vérification au-delà du délai de réservation : numéro libérable. */
  const liberable = (phone: string): string | null => {
    const tel = phone.replace(/[\s-]/g, '');
    if (!tel) return null;
    const t = ctx.taxpayers.taxpayers.findOne((x) => x.phone === tel);
    if (!t || !inscriptionsPubliques.has(t.id)) return null;
    if (t.phoneVerifiedAt || t.assisted || t.importedFrom || t.status === 'FUSIONNE' || t.verificationLevel !== 'N0') return null;
    if (ctx.clock.now().getTime() - Date.parse(t.createdAt) < RESERVATION_NON_VERIFIEE_MS) return null;
    if (ctx.taxpayers.taxpayers.findOne((x) => x.mergedInto === t.id)) return null;
    if (ctx.users.all().some((u) => u.taxpayerId === t.id)) return null;
    if (ctx.objects.byTaxpayer(t.id).length || ctx.assessment.byTaxpayer(t.id).length) return null;
    if (ctx.compteUnique.fiches().some((f) => f.taxpayerId === t.id)) return null;
    return t.id;
  };

  app.post('/v1/registrations', async (req, reply) => {
    const body = parse(registrationSchema, req.body);
    const squat = liberable(body.phone);
    if (squat) {
      ctx.taxpayers.releaseUnverifiedPhone(squat, 'Nouvelle inscription du numéro après le délai de réservation d’une inscription non vérifiée.');
      inscriptionsPubliques.delete(squat);
    }
    const tp = ctx.taxpayers.register(body as Parameters<typeof ctx.taxpayers.register>[0]);
    inscriptionsPubliques.add(tp.id);
    return reply.code(201).send({ taxpayerId: tp.id, iuc: tp.iuc, verificationLevel: tp.verificationLevel });
  });

  app.get<{ Params: { id: string } }>('/v1/taxpayers/:id', async (req) => {
    const user = requireUser(req);
    const tp = ctx.taxpayers.get(req.params.id);
    const objects = ctx.objects.byTaxpayer(tp.id);
    const obligations = ctx.assessment.byTaxpayer(tp.id);
    const access = authorize(user, 'taxpayer.read', {
      taxpayerId: tp.id,
      entities: [...new Set(['DGIPK', ...obligations.map((o) => o.entity)])],
      communes: objects.map((o) => o.commune),
    });
    const isSelf = user.taxpayerId === tp.id;
    ctx.audit.append({ actor: { kind: 'user', id: user.id, roles: user.roles }, action: 'taxpayer.viewed', resourceType: 'taxpayer', resourceId: tp.id, details: { access, ...motifConsultation(req.headers, user, isSelf || (user.mandants ?? []).includes(tp.id)) } });
    const profile = {
      id: tp.id, iuc: tp.iuc, fullName: tp.fullName, phone: isSelf ? tp.phone : maskPhone(tp.phone), language: tp.language,
      situation: tp.situation, verificationLevel: tp.verificationLevel, createdAt: tp.createdAt,
    };
    if (access === 'minimal') {
      return { access, taxpayer: profile, objects, leases: null, obligations: obligations.map((o) => obligationSummary(o, 'minimal')), receipts: null, masked: true };
    }
    return {
      access,
      taxpayer: profile,
      objects,
      leases: ctx.objects.leasesOf(tp.id),
      obligations: obligations.map((o) => obligationSummary(o, 'full')),
      paymentOrders: obligations.flatMap((o) => ctx.payments.byObligation(o.id)).map((p) => ({
        paymentOrderId: p.id, paymentReference: p.paymentReference, obligationId: p.obligationId, status: p.status, amount: p.amount, createdAt: p.createdAt, expiresAt: p.expiresAt,
      })),
      receipts: ctx.receipts.byTaxpayer(tp.id),
      ...(isSelf ? { inbox: ctx.comms.inApp.inbox(tp.id) } : {}),
    };
  });
}
