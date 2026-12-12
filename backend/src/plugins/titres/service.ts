/**
 * Service du moteur de titres (modules 70 — titres et validité, 71 — contrôle des titres).
 *
 * Doctrine appliquée :
 *  - aucun titre sans paiement confirmé : commande → obligation (règle ACTIVE du registre) → ordre de paiement du circuit
 *    commun → rappel prestataire signé → quittance provisoire → titre ACTIF adossé à cette quittance (§ H.11.1) ;
 *  - validité calculée sur l'heure du SERVEUR (AC-TIT-01) ; six statuts affichés couleur + icône + texte (AC-TIT-02) ;
 *  - un contrôle négatif produit un CONSTAT à instruire, jamais une amende ni un montant (AC-TIT-06, ARB-12, RW1) ;
 *  - usage unique consommé une seule fois, y compris entre contrôles hors ligne réconciliés (AC-TIT-03) ;
 *  - suspension, annulation, remplacement : décision d'une personne habilitée, avec motif, tracée ;
 *  - réponse de contrôle minimale : ni nom, ni adresse, ni identifiant de contribuable.
 */
import { Money, normalizePlate, type MoneyJSON } from '@mosolo/shared';
import { z } from 'zod';
import type { AppContext } from '../../context.js';
import { isDemoMode, type User } from '../../core/auth.js';
import { HOUR_MS, kinshasaDate } from '../../core/clock.js';
import { canonicalJson, checkChar, hmacSha256Hex, randomCode, safeEqualHex, sha256Hex } from '../../core/crypto.js';
import { badRequest, conflict, forbidden, notFound, unauthorized, unprocessable } from '../../core/errors.js';
import { assertDistinctPerson, assertNotRelated, authorize, definePolicy, evaluate, GRANTS, type Resource } from '../../core/policy.js';
import { IdGenerator, InMemoryAppendOnlyRepository, InMemoryRepository } from '../../core/repository.js';
import { taxpayerRecipient } from '../../modules/identity/recipients.js';
import type { PaymentChannel } from '../../modules/payments/service.js';
import { isCommune } from '../../reference/kinshasa.js';
import {
  KINSHASA_OFFSET_MS, penaltyRuleCode, VALIDITY_MODEL_LABELS, visualFor,
  type Constat, type ConstatPenalty, type ControlMethod, type ControlResult, type Credential, type CredentialPlace, type CredentialState, type CredentialSubject,
  type CredentialType, type DisplayStatus, type FraudCase, type FraudKind, type Issuance, type IssuanceItem, type IssuancePayment, type Revocation, type UsageEvent,
  type UsePlace, type VerificationEvent, FRAUD_LABELS,
} from './model.js';
import { DYNAMIC_WINDOW_SECONDS, TokenSigner } from './tokens.js';
import { computeWindow, controlResultOf, statusAt, type StatusView } from './validity.js';

// ---------------------------------------------------------------------------------------------------------------
// Politique d'accès (non déclaré ⇒ refusé). Jamais permis à l'IA (garde assertAiMay du socle).
// ---------------------------------------------------------------------------------------------------------------
definePolicy('titres:read.own', { R30: GRANTS.ownTaxpayer, R31: GRANTS.mandant });
definePolicy('titres:purchase', { R30: GRANTS.ownTaxpayer, R31: GRANTS.mandant, R12: GRANTS.always });
definePolicy('titres:control', { R10: GRANTS.inTerritory('full'), R11: GRANTS.always, R35: GRANTS.inTerritory('full') });
definePolicy('titres:decide', { R06: GRANTS.sameEntity, R07: GRANTS.sameEntity });
definePolicy('titres:issue.receipt', { R12: GRANTS.always, R32: GRANTS.always });
definePolicy('titres:read.any', { R06: GRANTS.sameEntity, R07: GRANTS.sameEntity, R22: GRANTS.always, R23: GRANTS.always, R24: GRANTS.always });
definePolicy('titres:indicators', {
  R01: GRANTS.always, R02: GRANTS.always, R05: GRANTS.always, R06: GRANTS.always, R07: GRANTS.always,
  R22: GRANTS.always, R23: GRANTS.always, R36: GRANTS.always,
});

const PAID_STATUSES = ['CONFIRME', 'REGLE', 'RAPPROCHE'];
const MIN = 60_000;
/** Âge maximal d'un contrôle hors ligne accepté, avant la création du lot. */
const OFFLINE_MAX_AGE_MS = 72 * HOUR_MS;
const MAX_PACKS_PER_DEVICE = 50;

/**
 * Seuils de détection des copies — CONFIRMÉS par le maître d'ouvrage le 30/09/2026.
 * Déplacement impossible : vitesse apparente > 80 km/h entre deux contrôles distants de plus de 2 km ;
 * agents simultanés : 3 agents distincts ou plus en 10 minutes ; scans excessifs : plus de 12 en une heure.
 */
export const SEUILS_CLONE = { vitesseMaxKmH: 80, distanceMinKm: 2, fenetreAgentsMin: 10, agentsMax: 3, scansMaxHeure: 12, statut: 'confirmés par le maître d’ouvrage (30/09/2026)' } as const;
definePolicy('titres:fraude.read', { R24: GRANTS.always, R22: GRANTS.always, R23: GRANTS.always, R06: GRANTS.sameEntity, R07: GRANTS.sameEntity, R09: GRANTS.sameEntity });
definePolicy('titres:fraude.instruire', { R24: GRANTS.always });
definePolicy('titres:fraude.decider', { R06: GRANTS.sameEntity, R22: GRANTS.always });

function distanceKm(a: { lat?: number; lon?: number }, b: { lat?: number; lon?: number }): number | null {
  if (a.lat === undefined || a.lon === undefined || b.lat === undefined || b.lon === undefined) return null;
  const r = Math.PI / 180;
  const h = Math.sin(((b.lat - a.lat) * r) / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(((b.lon - a.lon) * r) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

export const placeSchema = z.object({
  lat: z.number().min(-90).max(90).optional(),
  lon: z.number().min(-180).max(180).optional(),
  label: z.string().trim().max(120).optional(),
  commune: z.string().trim().max(40).optional(),
}).strict();

export const offlineBatchSchema = z.object({
  batchId: z.string().min(4).max(100),
  deviceId: z.string().min(1).max(100),
  createdAt: z.string().datetime({ offset: true }),
  controls: z.array(z.object({
    opId: z.string().min(1).max(100),
    token: z.string().max(2000).optional(),
    plate: z.string().max(20).optional(),
    controlledAt: z.string().datetime({ offset: true }),
    place: placeSchema,
    offlineResult: z.enum(['VALIDE', 'INVALIDE', 'EXPIRE']),
    /** Module contrôlé (même règle qu'en ligne : un titre d'un autre service est refusé). */
    module: z.string().max(10).optional(),
    /** Plaque lue sur le véhicule (30/09/2026) : vérification croisée avec le titre présenté. */
    observedPlate: z.string().max(20).optional(),
  }).strict()).max(500),
}).strict();

export interface PurchaseItemInput {
  typeCode: string;
  holderTaxpayerId?: string;
  subject: CredentialSubject;
  place: CredentialPlace;
  requestedStart?: string;
  durationMinutes?: number;
  eventStart?: string;
  eventEnd?: string;
  renewsId?: string;
  autoRenewConsent?: boolean;
}

export interface PurchaseInput {
  payerTaxpayerId: string;
  channel: PaymentChannel;
  items: PurchaseItemInput[];
  groupPayer?: Issuance['groupPayer'];
  context?: string;
}

export interface ControlInput {
  qr?: string;
  plate?: string;
  code?: string;
  place: UsePlace & { commune?: string };
  deviceId?: string;
  module?: string;
  /** Plaque RÉELLEMENT lue sur le véhicule contrôlé (30/09/2026) : obligatoire pour un titre lié à une plaque. */
  observedPlate?: string;
}

/** Refus décidé avant l'enregistrement du contrôle (anti-fraude) : résultat rouge, aucun usage consommé. */
export interface RefusControle { reason: string; fraud?: FraudKind; detail?: string }

export interface MinimalControlView {
  controlId: string;
  result: ControlResult;
  status: DisplayStatus | 'INCONNU';
  color: string;
  icon: string;
  signal: string;
  text: string;
  remainingSeconds?: number;
  serverTime: string;
  module?: string;
  typeLabel?: string;
  prefix?: string;
  plate?: string;
  zone?: string;
  alreadyUsed?: { at: string; place: UsePlace };
  /** Un titre valide n'a rien à payer : aucune référence de paiement ni constat ne peut être produit. */
  nothingToPay: boolean;
  constat?: { id: string; notice: string };
  /** Fraude détectée : titre bloqué à titre conservatoire, dossier ouvert (décision par une personne). */
  fraude?: { kind: FraudKind; label: string; caseId: string };
  method: ControlMethod;
  offline: false;
}

/** Plaque normalisée (clé de comparaison partagée : majuscules, sans espaces ni tirets), réexportée pour les appelants. */
export { normalizePlate };

function kinshasaTime(iso: string): string {
  const d = new Date(new Date(iso).getTime() + KINSHASA_OFFSET_MS);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)}/${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

export class TitresService {
  readonly types = new InMemoryRepository<CredentialType>();
  readonly credentials = new InMemoryRepository<Credential>();
  readonly issuances = new InMemoryRepository<Issuance>();
  readonly controls = new InMemoryAppendOnlyRepository<VerificationEvent>();
  readonly usages = new InMemoryAppendOnlyRepository<UsageEvent>();
  readonly constats = new InMemoryRepository<Constat>();
  readonly revocations = new InMemoryAppendOnlyRepository<Revocation>();
  /** Dossiers de fraude sur les preuves (blocage conservatoire, instruction, décision par une personne distincte). */
  readonly fraudCases = new InMemoryRepository<FraudCase>();
  private readonly dynamicAudit = new Map<string, number>();
  readonly signer = new TokenSigner();
  private readonly ids = new IdGenerator();
  private readonly offlineBatches = new Map<string, { fingerprint: string; result: unknown }>();
  /**
   * Historique des téléchargements de paquet hors ligne par terminal (instants croissants) : un lot peut contenir des
   * contrôles faits sous un paquet antérieur au dernier téléchargé (le terminal a pu se recharger sans synchroniser).
   */
  private readonly devicePacks = new Map<string, number[]>();
  /** Instant de création du dernier lot synchronisé par terminal. */
  private readonly deviceSyncedAt = new Map<string, number>();
  /** Période de grâce (J28) par module : les constats y sont marqués « pédagogiques ». */
  readonly gracePeriods = new Map<string, string>();
  /**
   * Suspensions de constats déclarées par d'autres modules (ex. mode courtoisie de la chaîne véhicule) : un motif
   * renvoyé ⇒ le contrôle est journalisé mais AUCUN constat n'est créé.
   */
  readonly constatSuspensions: ((q: { module?: string; plate?: string; commune?: string; at: string }) => string | null)[] = [];
  /** Écouteurs des modules clients (ex. RakaPay) appelés à chaque émission de titre. */
  private readonly issuedListeners: ((c: Credential) => void)[] = [];

  constructor(private readonly ctx: AppContext) {}

  onIssued(fn: (c: Credential) => void): void {
    this.issuedListeners.push(fn);
  }

  /** Compte technique de liquidation d'un tarif PUBLIÉ (aucune décision : application déterministe d'une règle ACTIVE). */
  private liquidator(entity: string): User {
    return { kind: 'user', id: 'systeme-titres', name: 'Moteur de titres — liquidation d’un tarif publié', roles: ['R11'], entity };
  }

  private actor(user: User) {
    return { kind: 'user' as const, id: user.id, roles: user.roles };
  }

  // ------------------------------------------------------------------ Types de titres (fiche de configuration)

  defineType(input: Omit<CredentialType, 'id' | 'version' | 'createdAt' | 'createdBy'>, by = 'configuration-module'): CredentialType {
    if (!/^[A-Z]{2,4}$/.test(input.prefix)) throw badRequest('INVALID_PREFIX', 'Préfixe de code : 2 à 4 lettres majuscules.');
    const clash = this.types.findOne((t) => t.prefix === input.prefix && t.code !== input.code && t.module !== input.module);
    if (clash) throw conflict('PREFIX_IN_USE', `Préfixe ${input.prefix} déjà utilisé par le type ${clash.code}.`);
    const previous = this.types.find((t) => t.code === input.code).sort((a, b) => b.version - a.version)[0];
    const version = (previous?.version ?? 0) + 1;
    const t = this.types.insert({ ...structuredClone(input), id: `ctype-${input.code.toLowerCase()}-v${version}`, version, createdAt: this.ctx.clock.now().toISOString(), createdBy: by });
    this.ctx.audit.append({ actor: { kind: 'system', id: by }, action: 'titres.type.defined', resourceType: 'credential_type', resourceId: t.id, details: { code: t.code, version, model: t.validity.model, legalAct: t.legalAct } });
    return t;
  }

  type(code: string): CredentialType {
    const t = this.types.find((x) => x.code === code).sort((a, b) => b.version - a.version)[0];
    if (!t) throw notFound('CREDENTIAL_TYPE_NOT_FOUND', `Type de titre inconnu : ${code}`);
    return t;
  }

  private activeRule(ruleCode: string) {
    this.ctx.rules.refresh();
    const versions = this.ctx.rules.rules.find((r) => r.code === ruleCode).sort((a, b) => b.version - a.version);
    return versions.find((r) => r.status === 'ACTIVE') ?? versions[0];
  }

  /** Un type n'est activable qu'avec une référence d'acte (J21) et une règle de tarif ACTIVE du registre. */
  activation(t: CredentialType): { ok: true } | { ok: false; reason: string } {
    if (t.legalAct.status === 'ACTE_REQUIS') return { ok: false, reason: `Acte requis (${t.legalAct.ref}) : type non activable.` };
    if (!t.pricing) return { ok: false, reason: 'Aucune règle de tarif associée.' };
    const rule = this.activeRule(t.pricing.ruleCode);
    if (!rule) return { ok: false, reason: `Règle ${t.pricing.ruleCode} absente du registre.` };
    if (rule.status !== 'ACTIVE') return { ok: false, reason: `Règle ${rule.code} au statut ${rule.status}.` };
    return { ok: true };
  }

  /** Tarif unitaire affiché : calculé par la formule de la règle du registre (jamais saisi). */
  pricePreview(t: CredentialType, quantity = 1): { amount: MoneyJSON | null; ruleCode: string | null; ruleVersion: number | null; demo: boolean; executable: boolean; reason?: string } {
    if (!t.pricing) return { amount: null, ruleCode: null, ruleVersion: null, demo: t.demo, executable: false, reason: 'Aucune règle de tarif.' };
    const rule = this.activeRule(t.pricing.ruleCode);
    const act = this.activation(t);
    if (!rule) return { amount: null, ruleCode: t.pricing.ruleCode, ruleVersion: null, demo: t.demo, executable: false, reason: act.ok ? undefined : act.reason };
    const inputs = Object.fromEntries(Object.entries(t.pricing.inputs).map(([k, v]) => [k, Money.of(v, 'CDF').multiply(String(quantity)).toDecimalString()]));
    try {
      const ev = this.ctx.rules.evaluate(rule, inputs, 3);
      return {
        amount: Money.of(ev.value, rule.currency, rule.rounding).toJSON(), ruleCode: rule.code, ruleVersion: rule.version,
        demo: t.demo || !!(rule as { demo?: boolean }).demo, executable: act.ok, ...(act.ok ? {} : { reason: act.reason }),
      };
    } catch {
      return { amount: null, ruleCode: rule.code, ruleVersion: rule.version, demo: t.demo, executable: false, reason: 'Formule non évaluable.' };
    }
  }

  typeView(t: CredentialType) {
    const act = this.activation(t);
    return {
      code: t.code, version: t.version, module: t.module, moduleLabel: t.moduleLabel, label: t.label, prefix: t.prefix, entity: t.entity, visual: visualFor(t.prefix),
      validity: { ...t.validity, modelLabel: VALIDITY_MODEL_LABELS[t.validity.model].label, modelRule: VALIDITY_MODEL_LABELS[t.validity.model].rule, timezone: 'Africa/Kinshasa' },
      transferable: t.transferable, plateBound: t.plateBound, supports: t.supports, legalAct: t.legalAct, demo: t.demo,
      activable: act.ok, ...(act.ok ? {} : { notActivableReason: act.reason }), price: this.pricePreview(t),
    };
  }

  // ------------------------------------------------------------------ Commande et paiement (circuit commun)

  /** Objet de rattachement (point de service) du payeur dans la commune du fait générateur. */
  private serviceObject(payerTaxpayerId: string, place: CredentialPlace): string {
    const key = `${place.sourceId}`;
    const existing = this.ctx.objects.objects.findOne((o) => o.taxpayerId === payerTaxpayerId && o.attributes.titresPlaceKey === key);
    if (existing) return existing.id;
    if (!place.commune || !isCommune(place.commune)) throw unprocessable('PLACE_WITHOUT_COMMUNE', 'Le lieu du service doit être rattaché à une commune de Kinshasa (localisation obligatoire).');
    const obj = this.ctx.objects.objects.insert({
      id: this.ids.next('OBJ-TIT'), taxpayerId: payerTaxpayerId, category: 'AUTRE', commune: place.commune, quartier: place.label,
      localityRank: 3, lat: place.lat ?? 0, lon: place.lon ?? 0,
      attributes: { titresPlaceKey: key, nature: 'Point de service d’un titre (station, zone, lieu)', lieu: place.label, basis: place.basis },
      observed: {}, status: 'VALIDE', probativeStatus: 'DECLARE', createdBy: 'systeme-titres', createdAt: this.ctx.clock.now().toISOString(),
    });
    this.ctx.audit.append({ actor: { kind: 'system', id: 'systeme-titres' }, action: 'object.declared', resourceType: 'fiscal_object', resourceId: obj.id, details: { category: 'AUTRE', commune: obj.commune, placeKey: key } });
    return obj.id;
  }

  /** Titre courant ou futur de même type-famille (même module) pour le même sujet lié à la plaque. */
  private latestForSubject(module: string, subject: CredentialSubject): Credential | undefined {
    if (!subject.plate) return undefined;
    const plate = normalizePlate(subject.plate);
    return this.credentials
      .find((c) => c.module === module && c.subject.plate !== undefined && normalizePlate(c.subject.plate) === plate && c.state === 'EMIS')
      .sort((a, b) => b.validUntil.localeCompare(a.validUntil))[0];
  }

  purchase(user: User, input: PurchaseInput): Issuance {
    this.sync();
    if (input.items.length === 0) throw badRequest('NO_ITEMS', 'Aucun titre demandé.');
    if (input.items.length > 200) throw badRequest('TOO_MANY_ITEMS', 'Au plus 200 titres par commande.');
    authorize(user, 'titres:purchase', { taxpayerId: input.payerTaxpayerId });
    this.ctx.taxpayers.get(input.payerTaxpayerId);
    const types = input.items.map((i) => this.type(i.typeCode));
    const ruleCodes = new Set(types.map((t) => t.pricing?.ruleCode ?? ''));
    if (ruleCodes.size !== 1) throw unprocessable('MIXED_PRICING_RULES', 'Une commande groupée ne peut réunir que des titres tarifés par la même règle.');
    for (const t of types) {
      const act = this.activation(t);
      if (!act.ok) {
        this.ctx.audit.append({ actor: this.actor(user), action: 'titres.issuance.refused', resourceType: 'credential_type', resourceId: t.code, outcome: 'DENIED', details: { reason: act.reason } });
        throw unprocessable('CREDENTIAL_TYPE_NOT_ACTIVABLE', act.reason);
      }
    }
    // Un pass lié à une plaque : aucune commande en attente en double pour le même sujet.
    const pending = this.issuances.find((i) => i.status === 'EN_ATTENTE_PAIEMENT' || i.status === 'PARTIELLEMENT_EMISE');
    const seen = new Set<string>();
    input.items.forEach((item, idx) => {
      const t = types[idx]!;
      if (t.plateBound && !item.subject.plate) throw badRequest('PLATE_REQUIRED', `Le type ${t.code} est lié à une plaque.`);
      if (!item.place.commune) throw unprocessable('PLACE_WITHOUT_COMMUNE', 'Localisation obligatoire : commune du lieu de service.');
      if (item.subject.plate) {
        const k = `${t.module}|${normalizePlate(item.subject.plate)}`;
        if (seen.has(k)) throw conflict('DUPLICATE_SUBJECT', `La plaque ${item.subject.plate} figure deux fois dans la commande.`);
        seen.add(k);
        const dup = pending.find((i) => i.items.some((it, j) => !it.credentialId && !it.issueError && it.subject.plate && normalizePlate(it.subject.plate) === normalizePlate(item.subject.plate!) && this.type(i.items[j]!.typeCode).module === t.module));
        if (dup) throw conflict('PENDING_PURCHASE_EXISTS', `Une commande en attente de paiement existe déjà pour la plaque ${item.subject.plate}.`, { issuanceId: dup.id });
      }
      if (item.renewsId) {
        const prev = this.credential(item.renewsId);
        if (prev.typeCode.split('-')[0] !== t.code.split('-')[0] && prev.module !== t.module) throw unprocessable('RENEWAL_TYPE_MISMATCH', 'Renouvellement d’un titre d’un autre module.');
        if (prev.subject.plate && item.subject.plate && normalizePlate(prev.subject.plate) !== normalizePlate(item.subject.plate)) {
          throw unprocessable('NOT_TRANSFERABLE', 'Titre non transférable : le renouvellement porte sur la même plaque.');
        }
      }
      if (t.validity.startMode === 'PAIEMENT' && item.requestedStart) throw badRequest('START_NOT_CHOOSABLE', `Le type ${t.code} commence au paiement.`);
      // Fenêtre de validité vérifiée AVANT toute obligation (essai à blanc) : une durée hors plafond, des dates
      // d'événement manquantes ou un début invalide sont refusés ici (400), jamais découverts après le paiement.
      const requested = item.requestedStart !== undefined ? Date.parse(item.requestedStart) : undefined;
      if (requested !== undefined && Number.isNaN(requested)) throw badRequest('INVALID_REQUESTED_START', `Heure de début invalide : ${item.requestedStart}`);
      computeWindow(t.validity, {
        start: Math.max(this.ctx.clock.now().getTime(), requested ?? 0), ...(item.durationMinutes ? { durationMinutes: item.durationMinutes } : {}),
        ...(item.eventStart ? { eventStart: item.eventStart } : {}), ...(item.eventEnd ? { eventEnd: item.eventEnd } : {}),
      });
    });

    const now = this.ctx.clock.now();
    const issuanceId = this.ids.next('CMD-TIT');
    const items: IssuanceItem[] = input.items.map((i) => ({ ...structuredClone(i) }));
    // Une obligation (et une référence) par commune du fait générateur : la recette reste attribuée au bon lieu (§ 20.3).
    const groups = new Map<string, number[]>();
    items.forEach((it, idx) => {
      const k = it.place.commune!;
      groups.set(k, [...(groups.get(k) ?? []), idx]);
    });
    const payments: IssuancePayment[] = [];
    const created: { obligationId: string; ledgerEntryId?: string }[] = [];
    try {
      for (const [commune, idxs] of groups) {
        const first = items[idxs[0]!]!;
        const firstType = types[idxs[0]!]!;
        const rule = this.activeRule(firstType.pricing!.ruleCode)!;
        const inputs: Record<string, Money> = {};
        for (const i of idxs) {
          for (const [k, v] of Object.entries(types[i]!.pricing!.inputs)) inputs[k] = (inputs[k] ?? Money.of('0', 'CDF')).add(Money.of(v, 'CDF'));
        }
        const objectId = this.serviceObject(input.payerTaxpayerId, first.place);
        const res = this.ctx.assessment.calculate(this.liquidator(rule.administeringEntity), {
          ruleId: rule.id, taxpayerId: input.payerTaxpayerId, objectId, simulate: false,
          inputs: Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, v.toDecimalString()])),
        });
        const obligation = res.obligation!;
        created.push({ obligationId: obligation.id, ...(obligation.ledgerEntryId ? { ledgerEntryId: obligation.ledgerEntryId } : {}) });
        const order = this.ctx.payments.createOrder(user, obligation.id, { channel: input.channel });
        payments.push({
          commune, obligationId: obligation.id, paymentOrderId: order.id, paymentReference: order.paymentReference, amount: order.amount,
          expiresAt: order.expiresAt, status: 'EN_ATTENTE',
        });
        for (const i of idxs) items[i]!.paymentOrderId = order.id;
      }
    } catch (e) {
      for (const c of created) this.cancelObligation(c.obligationId, 'Commande de titre interrompue avant émission de la référence', user.id);
      throw e;
    }
    const issuance = this.issuances.insert({
      id: issuanceId, status: 'EN_ATTENTE_PAIEMENT', payerTaxpayerId: input.payerTaxpayerId, requestedBy: user.id, channel: input.channel,
      ...(input.groupPayer ? { groupPayer: input.groupPayer } : {}), items, payments, createdAt: now.toISOString(), ...(input.context ? { context: input.context } : {}),
    });
    this.ctx.audit.append({
      actor: this.actor(user), action: 'titres.issuance.created', resourceType: 'credential_issuance', resourceId: issuance.id,
      details: { items: items.length, types: [...new Set(items.map((i) => i.typeCode))], references: payments.map((p) => p.paymentReference), groupPayer: input.groupPayer?.id ?? null },
    });
    return issuance;
  }

  /** Annule l'obligation d'une commande non payée (aucun service rendu) : contre-écriture de la créance, tracée. */
  private cancelObligation(obligationId: string, reason: string, by: string): void {
    const o = this.ctx.assessment.obligations.get(obligationId);
    if (!o || o.status === 'ANNULEE') return;
    if (o.ledgerEntryId && !this.ctx.ledger.isReversed(o.ledgerEntryId)) {
      this.ctx.ledger.reverse(o.ledgerEntryId, reason, { kind: 'system', id: 'systeme-titres' });
    }
    this.ctx.assessment.setStatus(obligationId, 'ANNULEE');
    // Les références non payées de l'obligation annulée sont fermées (INITIE → ECHOUE, motif) : aucune espèce ne
    // peut plus être reçue sur elles (point agréé, monnaie mobile). Fermeture par l'assistant commun des paiements.
    const now = this.ctx.clock.now();
    const closeOrder = this.ctx.payments['closeOrder'].bind(this.ctx.payments);
    for (const order of this.ctx.payments.byObligation(obligationId).filter((x) => x.status === 'INITIE')) {
      closeOrder(order, new Date(order.expiresAt) <= now ? 'REFERENCE_EXPIREE' : 'OBLIGATION_NON_PAYABLE', { kind: 'system', id: 'systeme-titres' });
    }
    this.ctx.audit.append({ actor: { kind: 'system', id: 'systeme-titres' }, action: 'titres.issuance.obligation_cancelled', resourceType: 'obligation', resourceId: obligationId, details: { reason, requestedBy: by } });
  }

  /** Annulation par l'acheteur d'une commande encore non payée. */
  cancelIssuance(user: User, id: string): Issuance {
    this.sync();
    const iss = this.issuance(id);
    authorize(user, 'titres:purchase', { taxpayerId: iss.payerTaxpayerId });
    if (iss.status !== 'EN_ATTENTE_PAIEMENT') throw conflict('ISSUANCE_NOT_PENDING', `Commande au statut ${iss.status} : annulation impossible.`);
    for (const p of iss.payments) {
      const order = this.ctx.payments.orders.get(p.paymentOrderId);
      if (order && order.status !== 'INITIE') throw conflict('PAYMENT_ALREADY_RECEIVED', 'Un paiement a déjà été reçu : la commande ne peut plus être annulée.');
    }
    for (const p of iss.payments) this.cancelObligation(p.obligationId, 'Commande de titre annulée par l’acheteur avant paiement', user.id);
    const updated = this.issuances.update({ ...iss, status: 'ANNULEE', payments: iss.payments.map((p) => ({ ...p, status: 'EXPIRE' as const })) });
    this.ctx.audit.append({ actor: this.actor(user), action: 'titres.issuance.cancelled', resourceType: 'credential_issuance', resourceId: id });
    return updated;
  }

  issuance(id: string): Issuance {
    const i = this.issuances.get(id);
    if (!i) throw notFound('ISSUANCE_NOT_FOUND', `Commande de titre inconnue : ${id}`);
    return i;
  }

  // ------------------------------------------------------------------ Synchronisation avec le circuit de paiement

  /**
   * Rapproche les commandes et le circuit commun (idempotent, appelé à chaque lecture) :
   * ordre CONFIRME + quittance ⇒ titres émis ; ordre échoué ou référence expirée ⇒ commande close, obligation annulée ;
   * paiement contrepassé ou quittance annulée ⇒ titre révoqué (ARB-22) ; phase ambre ⇒ rappel unique.
   */
  sync(): void {
    const now = this.ctx.clock.now();
    for (const iss of this.issuances.find((i) => i.status === 'EN_ATTENTE_PAIEMENT' || i.status === 'PARTIELLEMENT_EMISE')) {
      let changed = false;
      const payments = iss.payments.map((p) => ({ ...p }));
      const items = iss.items.map((it) => ({ ...it }));
      for (const p of payments) {
        if (p.status !== 'EN_ATTENTE') continue;
        const order = this.ctx.payments.orders.get(p.paymentOrderId);
        if (!order) continue;
        if (PAID_STATUSES.includes(order.status)) {
          const receipt = this.ctx.receipts.byPaymentOrder(order.id);
          if (!receipt) continue;
          p.status = 'PAYE';
          changed = true;
          for (const it of items) {
            if (it.paymentOrderId !== order.id || it.credentialId || it.issueError) continue;
            try {
              // L'identifiant du titre est enregistré dès l'insertion, article par article : une erreur ultérieure
              // (autre article, écouteur d'un module) ne provoque jamais une seconde émission au passage suivant.
              this.issueCredential(iss, it, order, receipt, (c) => {
                it.credentialId = c.id;
                this.issuances.update({ ...this.issuances.get(iss.id)!, payments, items });
              });
            } catch (e) {
              if (it.credentialId) continue;
              // Paiement reçu mais titre non émissible : l'article est marqué, l'anomalie remonte à une personne habilitée.
              it.issueError = e instanceof Error ? e.message : String(e);
              this.issuances.update({ ...this.issuances.get(iss.id)!, payments, items });
              this.ctx.alerts.raise({
                type: 'CREDENTIAL_ISSUANCE_FAILED', severity: 'HIGH', source: 'titres',
                detail: `Paiement ${order.paymentReference} reçu mais titre ${it.typeCode} non émis : ${it.issueError}`,
                context: { issuanceId: iss.id, paymentOrderId: order.id, typeCode: it.typeCode },
              });
              this.ctx.audit.append({ actor: { kind: 'system', id: 'systeme-titres' }, action: 'titres.credential.issuance_failed', resourceType: 'credential_issuance', resourceId: iss.id, outcome: 'FAILURE', details: { typeCode: it.typeCode, error: it.issueError } });
            }
          }
        } else if (order.status === 'ECHOUE') {
          p.status = 'ECHOUE';
          changed = true;
          this.cancelObligation(p.obligationId, 'Paiement échoué : commande de titre close', 'systeme-titres');
        } else if (order.status === 'INITIE' && new Date(order.expiresAt) < now) {
          p.status = 'EXPIRE';
          changed = true;
          this.cancelObligation(p.obligationId, 'Référence de paiement expirée sans paiement : commande de titre close', 'systeme-titres');
        }
      }
      if (changed) {
        const paid = payments.filter((p) => p.status === 'PAYE').length;
        const open = payments.filter((p) => p.status === 'EN_ATTENTE').length;
        const failed = items.some((it) => it.issueError);
        const status: Issuance['status'] = open > 0 ? (paid > 0 ? 'PARTIELLEMENT_EMISE' : 'EN_ATTENTE_PAIEMENT') : paid === payments.length && !failed ? 'EMISE' : paid > 0 ? 'PARTIELLEMENT_EMISE' : 'EXPIREE';
        this.issuances.update({ ...iss, payments, items, status });
      }
    }
    for (const c of this.credentials.find((x) => x.state === 'EMIS' || x.state === 'SUSPENDU')) {
      const order = c.paymentOrderId ? this.ctx.payments.orders.get(c.paymentOrderId) : undefined;
      const receipts = c.receiptIds.map((id) => this.ctx.receipts.receipts.get(id));
      if ((order && (order.status === 'CONTREPASSE' || order.status === 'REMBOURSE')) || receipts.some((r) => r && r.status === 'ANNULEE')) {
        this.setState(c, 'REVOQUE', 'Paiement contrepassé ou quittance annulée (ARB-22)', 'systeme-titres');
        continue;
      }
      if (c.state === 'EMIS' && !c.amberNotifiedAt && ['BIENTOT_EXPIRE', 'CRITIQUE'].includes(statusAt(c, now).status) && c.holderTaxpayerId) {
        this.credentials.update({ ...c, amberNotifiedAt: now.toISOString() });
        const tp = this.ctx.taxpayers.taxpayers.get(c.holderTaxpayerId);
        if (tp) this.ctx.comms.publish('ticket.expiring', [taxpayerRecipient(tp)], { titre: c.number, heure: kinshasaTime(c.validUntil), reference: c.number }, { entity: c.entity });
        this.ctx.audit.append({ actor: { kind: 'system', id: 'systeme-titres' }, action: 'titres.credential.amber_reminder', resourceType: 'credential', resourceId: c.id });
      }
    }
  }

  private newShortCode(prefix: string): string {
    for (;;) {
      const core = randomCode(6);
      const code = `${prefix}${core}${checkChar(core)}`;
      if (!this.credentials.findOne((c) => c.shortCode === code)) return code;
    }
  }

  private issueCredential(
    iss: Issuance, item: IssuanceItem,
    order: { id: string; paymentReference: string; obligationId: string; amount: MoneyJSON },
    receipt: { id: string; number: string },
    /** Appelé juste après l'insertion du titre, avant journal, notifications et écouteurs des modules. */
    onInserted?: (c: Credential) => void,
  ): Credential {
    const t = this.type(item.typeCode);
    const now = this.ctx.clock.now().getTime();
    let start = now;
    if (item.requestedStart) start = Math.max(start, new Date(item.requestedStart).getTime());
    const prev = item.renewsId ? this.credentials.get(item.renewsId) : this.latestForSubject(t.module, item.subject);
    // Renouvellement : continuité, le nouveau titre commence à la fin du précédent s'il est encore valide.
    if (prev && prev.state === 'EMIS') start = Math.max(start, new Date(prev.validUntil).getTime() + 1);
    const w = computeWindow(t.validity, {
      start, ...(item.durationMinutes ? { durationMinutes: item.durationMinutes } : {}),
      ...(item.eventStart ? { eventStart: item.eventStart } : {}), ...(item.eventEnd ? { eventEnd: item.eventEnd } : {}),
    });
    const year = kinshasaDate(new Date(now)).slice(0, 4);
    const id = this.ids.next('TIT');
    const number = `${t.prefix}-${year}-${id.slice(4)}`;
    const validFrom = new Date(w.from).toISOString();
    const validUntil = new Date(w.until).toISOString();
    const staticToken = this.signer.signStatic({
      v: 1, id, n: number, ty: t.code, px: t.prefix, f: validFrom, u: validUntil, p: item.subject.plate ? normalizePlate(item.subject.plate) : null,
    });
    const nowIso = new Date(now).toISOString();
    const unit = this.pricePreview(t).amount;
    const c = this.credentials.insert({
      id, number, shortCode: this.newShortCode(t.prefix), typeCode: t.code, typeVersion: t.version, module: t.module, entity: t.entity,
      model: t.validity.model,
      ...(item.holderTaxpayerId ? { holderTaxpayerId: item.holderTaxpayerId } : {}),
      payerTaxpayerId: iss.payerTaxpayerId, subject: item.subject, place: item.place,
      attribution: { commune: item.place.commune, basis: item.place.basis, sourceId: item.place.sourceId, attributedAt: nowIso },
      validFrom, validUntil, toleranceMinutes: t.validity.toleranceMinutes, amberMinutes: t.validity.amberMinutes,
      ...(w.uses !== undefined ? { usesTotal: w.uses, usesLeft: w.uses } : {}),
      ...(t.validity.model === 'GLISSANT_CONDITIONNEL' ? { conditionMet: true } : {}),
      ...(t.validity.model === 'ABONNEMENT' ? { autoRenew: { consent: !!item.autoRenewConsent, ...(item.autoRenewConsent ? { consentAt: nowIso } : {}) } } : {}),
      state: 'EMIS', receiptIds: [receipt.id], receiptNumbers: [receipt.number], paymentOrderId: order.id, paymentReference: order.paymentReference,
      obligationId: order.obligationId, issuanceId: iss.id, ...(prev ? { renewsId: prev.id } : {}), ...(unit ? { amount: unit } : {}),
      staticToken, issuedAt: nowIso, demo: t.demo,
    });
    onInserted?.(c);
    this.ctx.audit.append({
      actor: { kind: 'system', id: 'systeme-titres' }, action: 'titres.credential.issued', resourceType: 'credential', resourceId: c.id,
      details: { number, typeCode: t.code, receipt: receipt.number, paymentReference: order.paymentReference, validFrom, validUntil, commune: c.attribution.commune, basis: c.attribution.basis, renewsId: prev?.id ?? null },
    });
    const recipients = [...new Set([c.holderTaxpayerId, iss.payerTaxpayerId].filter((x): x is string => !!x))]
      .map((tid) => this.ctx.taxpayers.taxpayers.get(tid)).filter((x): x is NonNullable<typeof x> => !!x).map(taxpayerRecipient);
    this.ctx.comms.publish('ticket.purchased', recipients, { titre: number, heure: kinshasaTime(validUntil), reference: number }, { entity: t.entity });
    for (const fn of this.issuedListeners) fn(c);
    return c;
  }

  /**
   * Émission au guichet ou chez un point agréé sur une quittance EXISTANTE (POST /v1/titres) : la quittance doit porter
   * sur la règle de tarif du type, ne jamais avoir servi, et le montant couvrir le tarif d'une unité.
   */
  issueOnReceipt(user: User, input: { typeCode: string; receiptNumber: string; subject: CredentialSubject; place: CredentialPlace; holderTaxpayerId?: string }): Credential {
    authorize(user, 'titres:issue.receipt');
    this.sync();
    const t = this.type(input.typeCode);
    const act = this.activation(t);
    if (!act.ok) throw unprocessable('CREDENTIAL_TYPE_NOT_ACTIVABLE', act.reason);
    const receipt = this.ctx.receipts.receipts.findOne((r) => r.number === input.receiptNumber || r.code === input.receiptNumber);
    if (!receipt) throw notFound('RECEIPT_NOT_FOUND', 'Quittance inconnue.');
    if (receipt.status !== 'PROVISOIRE' && receipt.status !== 'DEFINITIVE') throw unprocessable('RECEIPT_NOT_VALID', `Quittance au statut ${receipt.status}.`);
    if (this.credentials.findOne((c) => c.receiptIds.includes(receipt.id))) throw conflict('RECEIPT_ALREADY_USED', 'Cette quittance adosse déjà un titre.');
    const obligation = this.ctx.assessment.get(receipt.obligationId);
    if (obligation.ruleCode !== t.pricing?.ruleCode) throw unprocessable('RECEIPT_RULE_MISMATCH', 'La quittance ne porte pas sur la règle de tarif de ce type de titre.');
    const unit = this.pricePreview(t).amount;
    if (!unit || Money.fromJSON(receipt.amount).compare(Money.fromJSON(unit)) < 0) throw unprocessable('RECEIPT_AMOUNT_INSUFFICIENT', 'Le montant de la quittance ne couvre pas le tarif du titre.');
    if (t.plateBound && !input.subject.plate) throw badRequest('PLATE_REQUIRED', `Le type ${t.code} est lié à une plaque.`);
    const order = this.ctx.payments.orders.get(receipt.paymentOrderId)!;
    const iss = this.issuances.insert({
      id: this.ids.next('CMD-TIT'), status: 'EMISE', payerTaxpayerId: receipt.taxpayerId, requestedBy: user.id, channel: order.channel,
      items: [{ typeCode: t.code, subject: input.subject, place: input.place, paymentOrderId: order.id, ...(input.holderTaxpayerId ? { holderTaxpayerId: input.holderTaxpayerId } : {}) }],
      payments: [{ commune: input.place.commune, obligationId: obligation.id, paymentOrderId: order.id, paymentReference: order.paymentReference, amount: order.amount, expiresAt: order.expiresAt, status: 'PAYE' }],
      createdAt: this.ctx.clock.now().toISOString(), context: 'EMISSION_SUR_QUITTANCE',
    });
    const c = this.issueCredential(iss, iss.items[0]!, order, receipt);
    this.issuances.update({ ...iss, items: [{ ...iss.items[0]!, credentialId: c.id }] });
    this.ctx.audit.append({ actor: this.actor(user), action: 'titres.credential.issued_on_receipt', resourceType: 'credential', resourceId: c.id, details: { receipt: receipt.number } });
    return c;
  }

  // ------------------------------------------------------------------ Lectures

  credential(id: string): Credential {
    const c = this.credentials.get(id) ?? this.credentials.findOne((x) => x.number === id || x.shortCode === id);
    if (!c) throw notFound('CREDENTIAL_NOT_FOUND', `Titre inconnu : ${id}`);
    return c;
  }

  status(c: Credential): StatusView {
    return statusAt(c, this.ctx.clock.now());
  }

  /** Vue du titulaire (ou d'un agent habilité) : complète, sans le secret dynamique. */
  holderView(c: Credential) {
    const t = this.types.findOne((x) => x.code === c.typeCode && x.version === c.typeVersion);
    return {
      id: c.id, number: c.number, shortCode: c.shortCode, typeCode: c.typeCode, typeLabel: t?.label ?? c.typeCode, prefix: t?.prefix, module: c.module,
      entity: c.entity, model: c.model, modelLabel: VALIDITY_MODEL_LABELS[c.model].label, subject: c.subject, place: c.place, attribution: c.attribution,
      validFrom: c.validFrom, validUntil: c.validUntil, toleranceMinutes: c.toleranceMinutes, amberMinutes: c.amberMinutes,
      usesTotal: c.usesTotal, usesLeft: c.usesLeft, conditionMet: c.conditionMet, autoRenew: c.autoRenew,
      state: c.state, stateReason: c.stateReason, receiptNumbers: c.receiptNumbers, paymentReference: c.paymentReference, amount: c.amount,
      renewsId: c.renewsId, replacesId: c.replacesId, replacedById: c.replacedById, firstUse: c.firstUse, staticToken: c.staticToken,
      issuedAt: c.issuedAt, demo: c.demo, transferable: t?.transferable ?? false, status: this.status(c),
    };
  }

  byHolder(taxpayerId: string): Credential[] {
    return this.credentials.find((c) => c.holderTaxpayerId === taxpayerId || c.payerTaxpayerId === taxpayerId).sort((a, b) => b.issuedAt.localeCompare(a.issuedAt));
  }

  /** Le demandeur peut-il voir ce titre (titulaire, payeur, mandataire, agent habilité de l'entité) ? */
  assertCanRead(user: User, c: Credential): void {
    const own = [c.holderTaxpayerId, c.payerTaxpayerId].some((tid) => tid && evaluate(user, 'titres:read.own', { taxpayerId: tid }));
    if (own) return;
    authorize(user, 'titres:read.any', { entity: c.entity });
  }

  /** QR dynamique (titulaire seulement) : jeton de la fenêtre courante de 30 s. */
  dynamicQr(user: User, id: string) {
    this.sync();
    const c = this.credential(id);
    const holder = c.holderTaxpayerId ?? c.payerTaxpayerId;
    authorize(user, 'titres:read.own', { taxpayerId: holder });
    const now = this.ctx.clock.now();
    const d = this.signer.dynamicFor(c.id, now.getTime());
    // Chaîne de la fraude (30/09/2026) : qui génère le QR animé, et quand (une trace par titre et par 10 minutes).
    const last = this.dynamicAudit.get(`${c.id}|${user.id}`) ?? 0;
    if (now.getTime() - last > 10 * MIN) {
      this.dynamicAudit.set(`${c.id}|${user.id}`, now.getTime());
      this.ctx.audit.append({ actor: this.actor(user), action: 'titres.qr_dynamique.genere', resourceType: 'credential', resourceId: c.id, details: {} });
    }
    return { ...d, windowSeconds: DYNAMIC_WINDOW_SECONDS, number: c.number, prefix: c.number.split('-')[0], validUntil: c.validUntil, status: this.status(c), serverTime: now.toISOString() };
  }

  // ------------------------------------------------------------------ Contrôle en ligne

  private controlResource(user: User, place: ControlInput['place']): Resource {
    if (place.commune !== undefined && !isCommune(place.commune)) throw badRequest('UNKNOWN_COMMUNE', `Commune inconnue : ${place.commune}`);
    if (user.territory && !place.commune) throw badRequest('CONTROL_COMMUNE_REQUIRED', 'Commune du lieu de contrôle requise pour un agent à périmètre territorial.');
    return { communes: place.commune ? [place.commune] : [] };
  }

  /** Résout ce qui est présenté (QR dynamique, QR statique, code court). */
  resolvePresented(presented: string, now: number): { credential?: Credential; method: ControlMethod; failure?: string } {
    const p = presented.trim();
    if (p.startsWith('MD1.')) {
      const r = this.signer.verifyDynamic(p, now);
      if (!r.ok) {
        return {
          method: 'QR_DYNAMIQUE',
          failure: r.reason === 'FENETRE_EXPIREE' ? 'QR dynamique périmé (capture d’écran ou code copié)' : 'QR dynamique non authentique',
        };
      }
      const c = this.credentials.get(r.credentialId);
      return c ? { credential: c, method: 'QR_DYNAMIQUE' } : { method: 'QR_DYNAMIQUE', failure: 'Titre inconnu' };
    }
    if (p.startsWith('MT1.')) {
      const payload = this.signer.verifyStatic(p);
      if (!payload || typeof payload.id !== 'string') return { method: 'QR_STATIQUE', failure: 'QR non authentique (signature invalide)' };
      const c = this.credentials.get(payload.id);
      return c ? { credential: c, method: 'QR_STATIQUE' } : { method: 'QR_STATIQUE', failure: 'Titre inconnu' };
    }
    // QR d'une preuve imprimée : lien de vérification « …/preuve/<code> » (lisible par l'appareil photo de tout téléphone).
    const fromUrl = /\/preuve\/([^/?#\s]+)/.exec(p)?.[1];
    const code = (fromUrl ? decodeURIComponent(fromUrl) : p).toUpperCase();
    const c = this.credentials.findOne((x) => x.shortCode === code || x.number === code);
    return c ? { credential: c, method: fromUrl ? 'QR_STATIQUE' : 'CODE_COURT' } : { method: 'CODE_COURT', failure: 'Aucun titre ne correspond' };
  }

  /**
   * Résolution commune au contrôle en ligne et à la réconciliation hors ligne : même verdict pour une même
   * présentation au même instant `at` (plaque filtrée par module, QR dynamique vérifié sur sa fenêtre, QR statique,
   * lien « /preuve/<code> », code court ; titre d'un autre service refusé).
   */
  private resolveControl(input: { presented?: string; plate?: string; module?: string }, at: number): {
    credential?: Credential; method: ControlMethod; presented: string; failure?: string; module?: string;
  } {
    if (input.plate) {
      const best = this.byPlate(input.plate, input.module, new Date(at)).filter((c) => c.state !== 'REMPLACE')[0];
      return { ...(best ? { credential: best } : { failure: 'Aucun titre pour cette plaque' }), method: 'PLAQUE', presented: input.plate, ...(input.module ? { module: input.module } : {}) };
    }
    const presented = input.presented ?? '';
    const res = this.resolvePresented(presented, at);
    if (res.credential && input.module && res.credential.module !== input.module) {
      // Visuels par module : un titre ne peut pas être présenté pour un autre service.
      return { method: res.method, presented, failure: `Titre d’un autre service (${res.credential.number.split('-')[0]})` };
    }
    return { ...(res.credential ? { credential: res.credential } : {}), method: res.method, presented, ...(res.failure ? { failure: res.failure } : {}) };
  }

  /** Titres d'une plaque (tous états), les plus favorables d'abord (à l'instant `at`, par défaut l'heure serveur). */
  byPlate(plate: string, module?: string, at?: Date): Credential[] {
    const n = normalizePlate(plate);
    const rank: Record<DisplayStatus, number> = { VALIDE: 0, BIENTOT_EXPIRE: 1, CRITIQUE: 1, PAS_ENCORE_ACTIF: 2, SUSPENDU: 3, EXPIRE: 4, INVALIDE: 5 };
    const now = at ?? this.ctx.clock.now();
    return this.credentials
      .find((c) => !!c.subject.plate && normalizePlate(c.subject.plate) === n && (!module || c.module === module))
      .sort((a, b) => rank[statusAt(a, now).status] - rank[statusAt(b, now).status] || b.validUntil.localeCompare(a.validUntil));
  }

  /** GET /v1/vehicules/{plaque}/titres — contrôleur, journalisé, réponse minimale. */
  listPlate(user: User, plate: string, module?: string, commune?: string) {
    authorize(user, 'titres:control', this.controlResource(user, { ...(commune ? { commune } : {}) }));
    this.sync();
    const items = this.byPlate(plate, module).filter((c) => c.state !== 'REMPLACE');
    this.ctx.audit.append({ actor: this.actor(user), action: 'titres.plate.consulted', resourceType: 'plate', resourceId: normalizePlate(plate), details: { module: module ?? null, found: items.length } });
    return {
      plate: normalizePlate(plate), serverTime: this.ctx.clock.now().toISOString(),
      credentials: items.slice(0, 20).map((c) => {
        const s = this.status(c);
        const t = this.types.findOne((x) => x.code === c.typeCode);
        return { number: c.number, module: c.module, typeLabel: t?.label ?? c.typeCode, prefix: t?.prefix, validFrom: c.validFrom, validUntil: c.validUntil, zone: c.place.label, ...s, result: controlResultOf(s.status) };
      }),
    };
  }

  /**
   * Contrôle d'un titre (déjà résolu ou non) : journal (qui, où, quand, résultat), consommation d'usage,
   * constat si négatif. Utilisé par la route générique et par les modules (gilet wewa…).
   */
  recordControl(user: User, input: {
    credential?: Credential; method: ControlMethod; presented: string; place: ControlInput['place']; deviceId?: string; failure?: string;
    /** Module contrôlé (si aucun titre n'est trouvé, le constat reste rattaché au module). */
    module?: string;
    offline?: { at: string; batchId: string; offlineResult: ControlResult };
    /** Anti-fraude (30/09/2026) : refus décidé avant l'enregistrement (plaque différente, QR fixe d'un pass…). */
    refus?: RefusControle;
    /** Sécurité (12/2026) : contrôle hors ligne à revoir (jamais VALIDE) — motif. */
    aRevoir?: string;
  }): { event: VerificationEvent; status?: StatusView; constat?: Constat; fraudCase?: FraudCase } {
    const nowIso = this.ctx.clock.now().toISOString();
    const at = input.offline?.at ?? nowIso;
    const atDate = new Date(at);
    let c = input.credential;
    let status: StatusView | undefined;
    let consumed = false;
    let alreadyUsed: VerificationEvent['alreadyUsed'];
    let reason = input.failure;
    // Copie détectée à ce scan (déplacement impossible, agents simultanés, scans excessifs) : rouge immédiatement.
    let refus = input.refus;
    if (c && !refus) {
      const clone = this.detectClone(c, { at, place: input.place, controllerId: user.id });
      if (clone) refus = { reason: FRAUD_LABELS[clone.kind], fraud: clone.kind, detail: clone.detail };
    }
    if (c) {
      status = statusAt(c, atDate);
      if (c.state === 'CONSOMME' && c.firstUse) alreadyUsed = { at: c.firstUse.at, place: c.firstUse.place };
      if (!refus && (c.model === 'USAGE_UNIQUE' || c.model === 'CARNET_USAGES') && controlResultOf(status.status) === 'VALIDE' && (c.usesLeft ?? 0) > 0) {
        const left = (c.usesLeft ?? 1) - 1;
        consumed = true;
        c = this.credentials.update({
          ...c, usesLeft: left,
          ...(left === 0 ? { state: 'CONSOMME' as const, stateAt: at, stateReason: c.model === 'USAGE_UNIQUE' ? 'Usage unique consommé' : 'Carnet épuisé', stateBy: user.id } : {}),
          ...(c.firstUse ? {} : { firstUse: { at, place: input.place, controlId: '' } }),
        });
      }
      if (status.status === 'INVALIDE' && status.invalidReason === 'DEJA_UTILISE') {
        reason = 'Titre à usage unique déjà utilisé';
        this.ctx.alerts.raise({
          type: 'CREDENTIAL_REUSE_ATTEMPT', severity: 'MEDIUM', source: 'titres',
          detail: `Titre à usage unique ${c.number} présenté de nouveau${input.offline ? ' (contrôle hors ligne réconcilié)' : ''}.`,
          context: { credentialId: c.id, firstUse: c.firstUse, at }, actor: { kind: 'user', id: user.id, roles: user.roles },
        });
      } else if (status.status !== 'VALIDE' && status.status !== 'BIENTOT_EXPIRE' && status.status !== 'CRITIQUE') {
        reason = reason ?? status.text;
      }
    }
    if (!refus && input.aRevoir) refus = { reason: `À revoir (contrôle hors ligne) : ${input.aRevoir}` };
    if (refus) reason = refus.reason;
    const result: ControlResult = refus ? 'INVALIDE' : status ? controlResultOf(status.status) : 'INVALIDE';
    const event = this.controls.append({
      id: this.ids.next('CTL'), ...(c ? { credentialId: c.id, typeCode: c.typeCode, module: c.module } : input.module ? { module: input.module } : {}), method: input.method,
      presented: input.method === 'PLAQUE' ? normalizePlate(input.presented) : sha256Hex(input.presented).slice(0, 16),
      controllerId: user.id, ...(input.deviceId ? { deviceId: input.deviceId } : {}), registeredTerminal: this.isRegisteredTerminal(user, input.deviceId), place: input.place, at, offline: !!input.offline,
      ...(input.offline ? { offlineResult: input.offline.offlineResult, batchId: input.offline.batchId } : {}),
      result, displayStatus: status?.status ?? 'INCONNU', ...(reason ? { reason } : {}), consumedUse: consumed,
      ...(input.aRevoir ? { aRevoir: { motif: input.aRevoir, provenance: 'HORS_LIGNE' as const } } : {}),
      ...(alreadyUsed ? { alreadyUsed } : {}), recordedAt: nowIso,
    });
    if (consumed && c) {
      if (c.firstUse && c.firstUse.controlId === '') c = this.credentials.update({ ...c, firstUse: { ...c.firstUse, controlId: event.id } });
      this.usages.append({ id: this.ids.next('USG'), credentialId: c.id, controlId: event.id, at, place: input.place, ...(input.deviceId ? { deviceId: input.deviceId } : {}), usesLeftAfter: c.usesLeft ?? 0 });
      this.ctx.audit.append({ actor: this.actor(user), action: 'titres.credential.use_consumed', resourceType: 'credential', resourceId: c.id, details: { controlId: event.id, usesLeft: c.usesLeft } });
    }
    let constat: Constat | undefined;
    const suspendedBy = result !== 'VALIDE'
      ? this.constatSuspensions.map((f) => f({
        ...(c?.module ?? input.module ? { module: c?.module ?? input.module } : {}),
        ...(c?.subject.plate ?? (input.method === 'PLAQUE' ? input.presented : undefined) ? { plate: c?.subject.plate ?? input.presented } : {}),
        ...(input.place.commune ? { commune: input.place.commune } : {}), at,
      })).find((x) => !!x) ?? null
      : null;
    if (result !== 'VALIDE' && !suspendedBy) {
      const module = c?.module ?? input.module ?? 'inconnu';
      const graceUntil = this.gracePeriods.get(module);
      constat = this.constats.insert({
        id: this.ids.next('CST'), controlId: event.id, ...(c ? { credentialId: c.id } : {}), ...(module !== 'inconnu' ? { module } : {}), entity: c?.entity ?? user.entity,
        presented: event.presented, reason: reason ?? 'Aucun titre valide présenté', controllerId: user.id, place: input.place, at,
        status: 'OUVERT', legalEffect: 'AUCUN_MONTANT', duringGrace: !!graceUntil && kinshasaDate(atDate) <= graceUntil,
        notice: 'Constat à instruire par une personne habilitée : aucune amende, aucun montant, aucune immobilisation automatique. Pénalité éventuelle uniquement selon le barème de l’acte, par décision motivée et contestable (RW1).',
      });
    }
    this.ctx.audit.append({
      actor: this.actor(user), action: input.offline ? 'titres.control.offline_reconciled' : 'titres.control.recorded', resourceType: 'credential_control', resourceId: event.id,
      outcome: result === 'VALIDE' ? 'SUCCESS' : 'FAILURE',
      details: { credentialId: c?.id ?? null, method: input.method, result, place: input.place, deviceId: input.deviceId ?? null, constatId: constat?.id ?? null, consumedUse: consumed, ...(suspendedBy ? { constatSuspendu: suspendedBy } : {}) },
    });
    const fraudCase = c && refus?.fraud ? this.lockForFraud(user, c, refus.fraud, refus.detail ?? refus.reason, event) : undefined;
    // Statut présenté = état AU MOMENT du contrôle (avant consommation d'un usage).
    return { event, ...(status ? { status } : {}), ...(constat ? { constat } : {}), ...(fraudCase ? { fraudCase } : {}) };
  }

  // ------------------------------------------------------------------ Anti-fraude des preuves (30/09/2026)

  /**
   * Chaîne de la fraude (30/09/2026) : qui a acheté, qui a généré le QR animé, qui a imprimé ou vérifié publiquement,
   * où et quand le code a été présenté, quels agents l'ont laissé passer. Recette perdue : PROPOSITION seulement
   * (décision par une personne ; facturation par la fiche ACTIVE et le circuit commun).
   */
  fraudChain(user: User, id: string) {
    const f = this.fraudCases.get(id);
    if (!f) throw notFound('FRAUD_CASE_NOT_FOUND', 'Dossier de fraude inconnu.');
    const c = f.credentialId ? this.credentials.get(f.credentialId) : undefined;
    authorize(user, 'titres:fraude.read', c ? { entity: c.entity } : {});
    const audit = (action: string, resourceId: string) => this.ctx.audit.list({ action, resourceId, limit: 200 }).items.map((a) => ({ at: a.at, acteur: a.actor.id, details: a.details ?? null }));
    const controles = c ? this.controls.find((e) => e.credentialId === c.id).map((e) => ({ id: e.id, at: e.at, agent: e.controllerId, lieu: e.place, methode: e.method, resultat: e.result, motif: e.reason ?? null, horsLigne: e.offline })) : [];
    const valides = controles.filter((x) => x.resultat === 'VALIDE').length;
    const recettePerdue = c?.amount && valides > 1 ? Money.fromJSON(c.amount).multiply(String(valides - 1)).toJSON() : null;
    this.ctx.audit.append({ actor: this.actor(user), action: 'titres.fraude.chaine_consultee', resourceType: 'fraud_case', resourceId: f.id, details: {} });
    return {
      dossier: { ...f, libelle: FRAUD_LABELS[f.kind] },
      titre: c ? {
        id: c.id, numero: c.number, type: c.typeCode, etat: c.state, motifEtat: c.stateReason ?? null, emisLe: c.issuedAt, plaque: c.subject.plate ?? null,
        achat: { payeur: c.payerTaxpayerId, titulaire: c.holderTaxpayerId ?? null, referencePaiement: c.paymentReference ?? null, quittances: c.receiptNumbers, montant: c.amount ?? null },
      } : null,
      qrAnimeGenere: c ? audit('titres.qr_dynamique.genere', c.id) : [],
      impressions: c ? audit('proof.printed', `TITRE:${c.shortCode}`).concat(audit('proof.printed', `PASS_WEWA:${c.shortCode}`)) : [],
      verificationsPubliques: c ? audit('proof.verified', `TITRE:${c.shortCode}`).concat(audit('proof.verified', `PASS_WEWA:${c.shortCode}`)) : [],
      controles,
      agentsAyantLaissePasser: [...new Set(f.acceptedBy.map((a) => a.controllerId))].map((agent) => ({ agent, controles: f.acceptedBy.filter((a) => a.controllerId === agent).length })),
      recettePerdueProposee: recettePerdue ? { montant: recettePerdue, base: `${valides - 1} présentation(s) acceptée(s) au-delà de la première`, statut: 'PROPOSITION — décision humaine ; facturation au titulaire par la fiche ACTIVE et le circuit commun' } : null,
      doctrine: [
        'Le titre est bloqué à titre conservatoire (mesure de protection, pas une sanction).',
        'Instruction par un enquêteur anti-fraude ; décision par une personne distincte, motivée et contestable.',
        'Amendes et mesures disciplinaires : autorité compétente seulement. Aucune sanction automatique.',
      ],
    };
  }

  /** Dossiers de fraude (file de l'anti-fraude et des responsables). */
  fraudList(user: User) {
    // Anti-fraude, audit : tous les dossiers ; responsables et superviseurs : ceux des preuves de leur entité.
    authorize(user, 'titres:fraude.read', { entity: user.entity });
    const tous = evaluate(user, 'titres:fraude.read', {}) !== false;
    const visibles = this.fraudCases.all().filter((f) => tous || (f.credentialId ? this.credentials.get(f.credentialId)?.entity === user.entity : false));
    const items = visibles.sort((a, b) => b.openedAt.localeCompare(a.openedAt)).map((f) => ({ ...f, libelle: FRAUD_LABELS[f.kind], titre: f.credentialId ? this.credentials.get(f.credentialId)?.number ?? null : null }));
    // Suivi qualité : agents ayant laissé passer des preuves ensuite reconnues frauduleuses (dossiers « fraude établie »).
    const parAgent = new Map<string, { agent: string; dossiers: number; etablis: number }>();
    for (const f of visibles) for (const a of new Set(f.acceptedBy.map((x) => x.controllerId))) {
      const row = parAgent.get(a) ?? { agent: a, dossiers: 0, etablis: 0 };
      row.dossiers += 1; if (f.decision?.outcome === 'FRAUDE_ETABLIE') row.etablis += 1;
      parAgent.set(a, row);
    }
    return { items, agents: [...parAgent.values()].sort((a, b) => b.etablis - a.etablis || b.dossiers - a.dossiers), seuils: SEUILS_CLONE };
  }

  /** Prise en charge par un enquêteur (R24) ; jamais un agent mis en cause. */
  fraudInstruct(user: User, id: string) {
    authorize(user, 'titres:fraude.instruire', {});
    const f = this.fraudCases.get(id);
    if (!f) throw notFound('FRAUD_CASE_NOT_FOUND', 'Dossier de fraude inconnu.');
    if (f.status === 'DECIDE') throw conflict('FRAUD_CASE_CLOSED', 'Dossier déjà décidé.');
    if (f.acceptedBy.some((a) => a.controllerId === user.id) || f.detectedBy === user.id) throw forbidden('CONFLICT_OF_INTEREST', 'Une personne intervenue dans le dossier ne l’instruit pas.');
    // Sécurité (12/2026) : même contrôle par PERSONNE (un autre compte de la même personne est refusé aussi).
    assertDistinctPerson(user.id, [f.detectedBy, ...f.acceptedBy.map((a) => a.controllerId)].filter(Boolean), 'Une personne intervenue dans le dossier ne l’instruit pas.');
    const out = this.fraudCases.update({ ...f, status: 'EN_INSTRUCTION', investigatorId: user.id });
    this.ctx.audit.append({ actor: this.actor(user), action: 'titres.fraude.instruction', resourceType: 'fraud_case', resourceId: id, details: {} });
    return out;
  }

  /**
   * Décision (personne distincte de l'enquêteur, du détecteur et des agents mis en cause ; motif ≥ 20 caractères) :
   * CLASSEMENT ⇒ blocage levé ; FRAUDE_ETABLIE ⇒ titre révoqué, recette perdue retenue pour facturation au titulaire,
   * saisine de l'autorité compétente pour toute amende ou mesure disciplinaire (jamais par la plateforme).
   */
  fraudDecide(user: User, id: string, input: { outcome: 'CLASSEMENT' | 'FRAUDE_ETABLIE'; motif: string; retenirRecettePerdue?: boolean }) {
    const f = this.fraudCases.get(id);
    if (!f) throw notFound('FRAUD_CASE_NOT_FOUND', 'Dossier de fraude inconnu.');
    authorize(user, 'titres:fraude.decider', f.credentialId ? { entity: this.credentials.get(f.credentialId)?.entity } : {});
    if (f.status === 'DECIDE') throw conflict('FRAUD_CASE_CLOSED', 'Dossier déjà décidé.');
    if (!f.investigatorId) throw conflict('INSTRUCTION_REQUIRED', 'Instruction préalable par un enquêteur anti-fraude requise.');
    // Sécurité (12/2026) : séparation appréciée par PERSONNE (comptes d'une même personne compris), et aucun lien avec le titulaire.
    assertDistinctPerson(user.id, [f.investigatorId, f.detectedBy, ...f.acceptedBy.map((a) => a.controllerId)].filter(Boolean), 'Le décideur est distinct de l’enquêteur, du détecteur et des agents mis en cause.');
    assertNotRelated(user, f.credentialId ? this.credentials.get(f.credentialId)?.holderTaxpayerId : undefined, 'Conflit d’intérêts : le décideur est lié au titulaire du titre.');
    if (input.motif.trim().length < 20) throw badRequest('MOTIF_REQUIRED', 'Motif de la décision : 20 caractères au moins.');
    const c = f.credentialId ? this.credentials.get(f.credentialId) : undefined;
    const chain = this.fraudChain(user, id);
    if (c) {
      if (input.outcome === 'CLASSEMENT' && c.state === 'SUSPENDU') this.setState(c, 'EMIS', `Blocage levé après instruction : ${input.motif}`, user.id);
      if (input.outcome === 'FRAUDE_ETABLIE' && c.state !== 'REVOQUE') this.setState(c, 'REVOQUE', `Fraude établie (${FRAUD_LABELS[f.kind]}) : ${input.motif}`, user.id);
    }
    const lost = input.outcome === 'FRAUDE_ETABLIE' && input.retenirRecettePerdue ? chain.recettePerdueProposee?.montant ?? null : null;
    const out = this.fraudCases.update({ ...f, status: 'DECIDE', decision: { by: user.id, at: this.ctx.clock.now().toISOString(), outcome: input.outcome, motif: input.motif, lostRevenueProposal: lost } });
    this.ctx.audit.append({ actor: this.actor(user), action: 'titres.fraude.decision', resourceType: 'fraud_case', resourceId: id, details: { outcome: input.outcome, recettePerdue: lost, agentsMisEnCause: chain.agentsAyantLaissePasser.map((a) => a.agent) } });
    return { ...out, suite: input.outcome === 'FRAUDE_ETABLIE'
      ? ['Titre révoqué.', ...(lost ? [`Recette perdue retenue (${lost.amount} ${lost.currency}) : à liquider au titulaire par la fiche ACTIVE et le circuit commun.`] : []), 'Saisine de l’autorité compétente pour toute amende ; agents mis en cause signalés à leur hiérarchie (suivi qualité), mesure disciplinaire par l’autorité compétente.']
      : ['Blocage conservatoire levé ; titre de nouveau valable.'] };
  }

  /** Dossier de fraude sur une preuve hors moteur de titres (vignette technique…) : alerte HAUTE + dossier à instruire. */
  openFraudReference(user: User, kind: FraudKind, reference: string, detail: string): FraudCase {
    const now = this.ctx.clock.now().toISOString();
    const open = this.fraudCases.findOne((f) => f.reference === reference && f.kind === kind && f.status !== 'DECIDE');
    const fc = open ? this.fraudCases.update({ ...open, detail: `${open.detail}\n${detail}` })
      : this.fraudCases.insert({ id: this.ids.next('FRD'), kind, reference, detail, openedAt: now, detectedBy: user.id, acceptedBy: [], status: 'A_INSTRUIRE' });
    this.ctx.alerts.raise({ type: `FRAUDE_PREUVE_${kind}`, severity: 'HIGH', source: 'titres', detail: `${FRAUD_LABELS[kind]} — ${detail} Dossier ${fc.id} à instruire.`, context: { reference, caseId: fc.id }, actor: { kind: 'user', id: user.id, roles: user.roles } });
    this.ctx.audit.append({ actor: this.actor(user), action: 'titres.fraude.dossier_reference', resourceType: 'preuve', resourceId: reference, details: { kind, caseId: fc.id } });
    return fc;
  }

  /** Pass personnel (au porteur) : ni plaque, ni objet, valable sur une durée — présentable par le QR animé seulement. */
  isPassPersonnel(c: Credential): boolean {
    return !c.subject.plate && !c.subject.objectId && c.model !== 'USAGE_UNIQUE' && c.model !== 'CARNET_USAGES';
  }

  /**
   * Règles avant enregistrement : (1) un titre lié à une plaque exige la plaque RÉELLEMENT lue — différente ⇒ rouge,
   * blocage conservatoire, dossier ; (2) un pass personnel n'est accepté que par le QR animé de l'application de son
   * titulaire (lié à son compte) — QR fixe, capture ou code : refusé. `enLigne` : plaque absente ⇒ refus de saisie.
   */
  antiFraude(res: { credential?: Credential; method: ControlMethod }, observedPlate: string | undefined, enLigne: boolean): RefusControle | undefined {
    const c = res.credential;
    if (!c || res.method === 'PLAQUE') return undefined;
    if (this.isPassPersonnel(c) && res.method !== 'QR_DYNAMIQUE') {
      return { reason: 'QR fixe, capture ou code refusé pour un pass personnel : le titulaire présente le QR animé de l’application, lié à son compte.' };
    }
    if (!c.subject.plate) return undefined;
    if (!observedPlate?.trim()) {
      if (enLigne) throw unprocessable('PLAQUE_CONSTATEE_REQUISE', 'Titre lié à une plaque : saisissez ou scannez la plaque du véhicule contrôlé.');
      return undefined;
    }
    const lue = normalizePlate(observedPlate);
    if (lue === normalizePlate(c.subject.plate)) return undefined;
    return {
      reason: `Plaque différente : ce titre appartient à un autre véhicule (plaque finissant par ${normalizePlate(c.subject.plate).slice(-3)}), présenté sur ${lue}`,
      fraud: 'PLAQUE_DIFFERENTE', detail: `Titre ${c.number} (plaque ${normalizePlate(c.subject.plate)}) présenté sur le véhicule ${lue}.`,
    };
  }

  /** Détection de copie à chaque scan (seuils SEUILS_CLONE, par défaut — à confirmer). */
  private detectClone(c: Credential, cur: { at: string; place: UsePlace; controllerId: string }): { kind: FraudKind; detail: string } | null {
    const t = new Date(cur.at).getTime();
    const recent = this.controls.find((e) => e.credentialId === c.id && Math.abs(t - new Date(e.at).getTime()) <= 60 * MIN);
    for (const e of recent) {
      const d = distanceKm(e.place, cur.place);
      if (d === null || d <= SEUILS_CLONE.distanceMinKm) continue;
      const h = Math.max(Math.abs(t - new Date(e.at).getTime()) / HOUR_MS, 1 / 60);
      if (d / h > SEUILS_CLONE.vitesseMaxKmH) {
        return { kind: 'CLONE_DEPLACEMENT_IMPOSSIBLE', detail: `Titre ${c.number} : ${d.toFixed(1)} km en ${Math.round(h * 60)} min (${e.place.label ?? 'lieu 1'} → ${cur.place.label ?? 'lieu 2'}).` };
      }
    }
    const agents = new Set([...recent.filter((e) => Math.abs(t - new Date(e.at).getTime()) <= SEUILS_CLONE.fenetreAgentsMin * MIN).map((e) => e.controllerId), cur.controllerId]);
    if (agents.size >= SEUILS_CLONE.agentsMax) return { kind: 'CLONE_AGENTS_SIMULTANES', detail: `Titre ${c.number} contrôlé par ${agents.size} agents en ${SEUILS_CLONE.fenetreAgentsMin} minutes.` };
    if (recent.length + 1 > SEUILS_CLONE.scansMaxHeure) return { kind: 'CLONE_SCANS_EXCESSIFS', detail: `Titre ${c.number} scanné ${recent.length + 1} fois en une heure.` };
    return null;
  }

  /**
   * Verrouillage : titre SUSPENDU à titre conservatoire (mesure de protection, pas une sanction ; levée ou décision par
   * une personne habilitée), alerte HAUTE transmise à l'anti-fraude, dossier de fraude avec la chaîne des agents qui ont
   * laissé passer ce titre dans les 24 h. Aucune amende, aucune sanction automatique.
   */
  lockForFraud(user: User, c0: Credential, kind: FraudKind, detail: string, event?: VerificationEvent): FraudCase {
    let c = this.credentials.get(c0.id) ?? c0;
    if (c.state === 'EMIS') c = this.setState(c, 'SUSPENDU', `Blocage conservatoire anti-fraude : ${FRAUD_LABELS[kind]} — levée ou décision par une personne habilitée`, 'systeme-anti-fraude');
    const now = this.ctx.clock.now().toISOString();
    const since = new Date(event?.at ?? now).getTime() - 24 * HOUR_MS;
    const acceptedBy = this.controls
      .find((e) => e.credentialId === c.id && e.result === 'VALIDE' && new Date(e.at).getTime() >= since && e.id !== event?.id)
      .map((e) => ({ controllerId: e.controllerId, controlId: e.id, at: e.at }));
    const open = this.fraudCases.findOne((f) => f.credentialId === c.id && f.kind === kind && f.status !== 'DECIDE');
    const fc = open
      ? this.fraudCases.update({ ...open, detail: `${open.detail}\n${detail}`, acceptedBy: [...open.acceptedBy, ...acceptedBy.filter((a) => !open.acceptedBy.some((b) => b.controlId === a.controlId))] })
      : this.fraudCases.insert({ id: this.ids.next('FRD'), kind, credentialId: c.id, detail, ...(event ? { controlId: event.id } : {}), openedAt: now, detectedBy: user.id, acceptedBy, status: 'A_INSTRUIRE' });
    this.ctx.alerts.raise({
      type: `FRAUDE_PREUVE_${kind}`, severity: 'HIGH', source: 'titres', detail: `${FRAUD_LABELS[kind]} — ${detail} Titre bloqué à titre conservatoire ; dossier ${fc.id} à instruire.`,
      context: { credentialId: c.id, caseId: fc.id, controlId: event?.id ?? null, agentsAyantAccepte: acceptedBy.map((a) => a.controllerId) }, actor: { kind: 'user', id: user.id, roles: user.roles },
    });
    this.ctx.audit.append({ actor: this.actor(user), action: 'titres.fraude.blocage_conservatoire', resourceType: 'credential', resourceId: c.id, details: { kind, caseId: fc.id, controlId: event?.id ?? null } });
    return fc;
  }

  minimalView(ev: VerificationEvent, status: StatusView | undefined, c: Credential | undefined, constat?: Constat): MinimalControlView {
    const t = c ? this.types.findOne((x) => x.code === c.typeCode) : undefined;
    const shown = status && ev.consumedUse ? { ...status, text: `${status.text} — usage consommé${c?.usesLeft !== undefined && c.usesLeft > 0 ? ` (${c.usesLeft} restant${c.usesLeft > 1 ? 's' : ''})` : ''}` } : status;
    // Refus anti-fraude d'un titre par ailleurs valable (plaque différente, QR fixe d'un pass, copie) : noir, motif affiché.
    const refuse = !!shown && ev.result === 'INVALIDE' && controlResultOf(shown.status) === 'VALIDE';
    const pres = shown && !refuse ? { status: shown.status, color: shown.color, icon: shown.icon, signal: shown.signal, text: shown.text, remainingSeconds: shown.remainingSeconds }
      : { status: 'INCONNU' as const, color: 'noir', icon: 'ban', signal: 'DISTINCT', text: `INVALIDE — ${ev.reason ?? 'titre inconnu'}` };
    return {
      controlId: ev.id, result: ev.result, ...pres, serverTime: this.ctx.clock.now().toISOString(),
      ...(c ? { module: c.module, typeLabel: t?.label ?? c.typeCode, prefix: t?.prefix, zone: c.place.label } : {}),
      ...(c?.subject.plate ? { plate: normalizePlate(c.subject.plate) } : {}),
      ...(ev.alreadyUsed ? { alreadyUsed: ev.alreadyUsed } : {}),
      nothingToPay: ev.result === 'VALIDE',
      ...(constat ? { constat: { id: constat.id, notice: constat.notice } } : {}),
      method: ev.method, offline: false,
    };
  }

  /** Terminal enrôlé, actif et affecté à ce contrôleur (module 71 : « terminal enregistré obligatoire »). */
  isRegisteredTerminal(user: User, deviceId: string | undefined): boolean {
    if (!deviceId) return false;
    const d = this.ctx.field.devices.get(deviceId);
    return !!d && d.status === 'ACTIF' && d.agentUserId === user.id;
  }

  /** POST /v1/titres/controles — contrôle en ligne par QR (dynamique ou statique), code court ou plaque. */
  control(user: User, input: ControlInput): MinimalControlView {
    authorize(user, 'titres:control', this.controlResource(user, input.place));
    // Terminal présenté : il doit être enrôlé, actif et affecté au contrôleur ; sinon refus journalisé (module 71).
    if (input.deviceId && !this.isRegisteredTerminal(user, input.deviceId)) {
      this.ctx.audit.append({ actor: this.actor(user), action: 'titres.control.device_refused', resourceType: 'device', resourceId: input.deviceId, outcome: 'DENIED', details: { place: input.place } });
      throw forbidden('DEVICE_NOT_ALLOWED', 'Terminal non enrôlé, révoqué ou non affecté à ce contrôleur : contrôle refusé.');
    }
    // Terminal enregistré OBLIGATOIRE hors démonstration (module 71) : aucun contrôle depuis un poste non enrôlé. En
    // démonstration, le contrôle depuis un navigateur reste possible mais il est compté et signalé dans les indicateurs.
    if (!input.deviceId && !isDemoMode()) {
      this.ctx.audit.append({ actor: this.actor(user), action: 'titres.control.device_refused', resourceType: 'device', resourceId: 'aucun', outcome: 'DENIED', details: { place: input.place, reason: 'TERMINAL_REQUIS' } });
      throw forbidden('TERMINAL_REQUIRED', 'Terminal enregistré obligatoire : contrôle refusé depuis un poste non enrôlé (module 71).');
    }
    this.sync();
    const now = this.ctx.clock.now().getTime();
    const presented = input.qr ?? input.code;
    if (!input.plate && !presented) throw badRequest('NOTHING_PRESENTED', 'QR, code court ou plaque requis.');
    // Code présenté ET plaque (30/09/2026) : le contrôle porte sur le CODE, la plaque lue sert à la vérification croisée.
    const res = this.resolveControl({ ...(presented ? { presented } : { plate: input.plate }), ...(input.module ? { module: input.module } : {}) }, now);
    const refus = this.antiFraude(res, input.observedPlate ?? (presented ? input.plate : undefined), true);
    const r = this.recordControl(user, { ...res, place: input.place, ...(input.deviceId ? { deviceId: input.deviceId } : {}), ...(refus ? { refus } : {}) });
    const view = this.minimalView(r.event, r.status, res.credential ? this.credentials.get(res.credential.id) : undefined, r.constat);
    const out = r.fraudCase ? { ...view, fraude: { kind: r.fraudCase.kind, label: FRAUD_LABELS[r.fraudCase.kind], caseId: r.fraudCase.id } } : view;
    return input.plate ? { ...out, plate: normalizePlate(input.plate) } : out;
  }

  // ------------------------------------------------------------------ Contrôle hors ligne

  /** Liste de révocation signée (Ed25519) : titres suspendus, révoqués, annulés, remplacés, consommés. */
  revocationList() {
    const entries = this.credentials
      .find((c) => c.state !== 'EMIS')
      .map((c) => ({ id: c.id, number: c.number, state: c.state, at: c.stateAt ?? c.issuedAt }))
      .sort((a, b) => a.id.localeCompare(b.id));
    const doc = { kind: 'MOSOLO_TITRES_REVOCATIONS', generatedAt: this.ctx.clock.now().toISOString(), entries };
    return { ...doc, signature: this.signer.signDocument(doc), algorithm: 'Ed25519' as const };
  }

  /** Paquet hors ligne du terminal : clé publique, liste de révocation signée, plaques actives (sans donnée personnelle). */
  offlinePack(user: User, deviceId: string | undefined, module?: string) {
    authorize(user, 'titres:control', user.territory ? { communes: user.territory } : {});
    this.sync();
    const device = deviceId ? this.ctx.field.devices.get(deviceId) : undefined;
    if (deviceId && (!device || device.status !== 'ACTIF' || device.agentUserId !== user.id)) throw forbidden('DEVICE_NOT_ALLOWED', 'Terminal non enrôlé, révoqué ou non affecté à ce contrôleur.');
    const now = this.ctx.clock.now();
    if (deviceId) this.devicePacks.set(deviceId, [...(this.devicePacks.get(deviceId) ?? []), now.getTime()].slice(-MAX_PACKS_PER_DEVICE));
    const plates = this.credentials
      .find((c) => c.state === 'EMIS' && !!c.subject.plate && (!module || c.module === module) && new Date(c.validUntil).getTime() + c.toleranceMinutes * MIN > now.getTime())
      .map((c) => ({ plate: normalizePlate(c.subject.plate!), number: c.number, typeCode: c.typeCode, validFrom: c.validFrom, validUntil: c.validUntil, toleranceMinutes: c.toleranceMinutes, amberMinutes: c.amberMinutes }));
    const platesDoc = { kind: 'MOSOLO_TITRES_PLAQUES', generatedAt: now.toISOString(), plates };
    this.ctx.audit.append({ actor: this.actor(user), action: 'titres.offline_pack.downloaded', resourceType: 'device', resourceId: deviceId ?? 'navigateur', details: { plates: plates.length } });
    return {
      serverTime: now.toISOString(), algorithm: 'Ed25519', publicKeyPem: this.signer.publicKeyPem(),
      revocations: this.revocationList(), plates: { ...platesDoc, signature: this.signer.signDocument(platesDoc) },
      types: this.types.all().map((t) => ({ code: t.code, prefix: t.prefix, label: t.label, module: t.module, model: t.validity.model, plateBound: t.plateBound, amberMinutes: t.validity.amberMinutes, toleranceMinutes: t.validity.toleranceMinutes })),
      notice: 'Résultat hors ligne marqué « vérifié hors ligne » et reconfirmé à la synchronisation. Heure de référence : dernière synchronisation avec le serveur.',
    };
  }

  /**
   * Synchronisation d'un lot de contrôles hors ligne, signé HMAC par le terminal enrôlé (x-device-signature).
   * Chaque contrôle est reconfirmé par le serveur ; un usage unique déjà consommé est détecté (AC-TIT-03).
   */
  syncOffline(user: User, rawBody: string, signature: string | undefined) {
    authorize(user, 'titres:control', user.territory ? { communes: user.territory } : {});
    let json: unknown;
    try {
      json = JSON.parse(rawBody);
    } catch {
      throw badRequest('INVALID_JSON', 'Corps JSON invalide.');
    }
    const parsed = offlineBatchSchema.safeParse(json);
    if (!parsed.success) throw badRequest('VALIDATION_ERROR', parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
    const batch = parsed.data;
    const device = this.ctx.field.devices.get(batch.deviceId);
    if (!device) throw unauthorized('UNKNOWN_DEVICE', 'Terminal non enrôlé.');
    if (device.status !== 'ACTIF') throw forbidden('DEVICE_REVOKED', 'Terminal révoqué : synchronisation refusée.');
    if (device.agentUserId !== user.id) throw forbidden('DEVICE_USER_MISMATCH', 'Ce terminal n’est pas affecté à ce contrôleur.');
    if (!signature || !safeEqualHex(hmacSha256Hex(device.key, rawBody), signature.replace(/^sha256=/, '').toLowerCase())) {
      this.ctx.alerts.raise({ type: 'INVALID_DEVICE_SIGNATURE', severity: 'HIGH', source: 'titres', detail: `Signature de lot de contrôles invalide (${device.id}).`, context: { batchId: batch.batchId }, actor: { kind: 'device', id: device.id } });
      throw unauthorized('INVALID_DEVICE_SIGNATURE', 'Signature du lot invalide.');
    }
    const fingerprint = sha256Hex(canonicalJson(batch));
    const prev = this.offlineBatches.get(batch.batchId);
    if (prev) {
      if (prev.fingerprint !== fingerprint) throw conflict('BATCH_ID_REUSED', 'Identifiant de lot déjà utilisé avec un autre contenu.');
      return { ...(prev.result as object), replayed: true };
    }
    this.sync();
    const now = this.ctx.clock.now();
    // Borne basse : le plus ancien paquet dont les contrôles peuvent ne pas encore être synchronisés (celui en vigueur
    // au dernier lot synchronisé, ou le premier paquet), jamais plus de 72 h avant la création du lot.
    const createdAt = Math.min(new Date(batch.createdAt).getTime(), now.getTime());
    const packs = this.devicePacks.get(device.id) ?? [];
    const syncedAt = this.deviceSyncedAt.get(device.id);
    const inForceAtSync = syncedAt === undefined ? undefined : packs.filter((p) => p <= syncedAt).at(-1);
    const oldestOpenPack = inForceAtSync ?? packs[0];
    const floor = createdAt - OFFLINE_MAX_AGE_MS;
    const lowerBound = Math.max(oldestOpenPack ?? floor, floor) - 5 * MIN;
    const results: { opId: string; controlId?: string; offlineResult: ControlResult; reconfirmed?: ControlResult; divergent?: boolean; alreadyUsed?: unknown; constatId?: string; rejected?: string; aRevoir?: string }[] = [];
    const ops = [...batch.controls].sort((a, b) => a.controlledAt.localeCompare(b.controlledAt));
    for (const op of ops) {
      const at = new Date(op.controlledAt).getTime();
      if (at > now.getTime() + 2 * MIN || at < lowerBound) {
        results.push({ opId: op.opId, offlineResult: op.offlineResult, rejected: 'HORODATAGE_INCOHERENT' });
        continue;
      }
      if (!op.plate && !op.token) {
        results.push({ opId: op.opId, offlineResult: op.offlineResult, rejected: 'RIEN_PRESENTE' });
        continue;
      }
      // Même résolveur qu'en ligne, à l'instant du contrôle (QR dynamique vérifié sur sa fenêtre de 30 s).
      const res = this.resolveControl({ ...(op.plate ? { plate: op.plate } : { presented: op.token }), ...(op.module ? { module: op.module } : {}) }, at);
      const refus = this.antiFraude(res, op.observedPlate, false);
      // Sécurité (12/2026) : ce que le serveur ne peut pas confirmer hors ligne n'est jamais VALIDE (à revoir).
      const aRevoir = this.offlineReview(user, op, res);
      const r = this.recordControl(user, {
        ...res, place: op.place, deviceId: device.id, ...(refus ? { refus } : {}), ...(aRevoir ? { aRevoir } : {}),
        offline: { at: new Date(at).toISOString(), batchId: batch.batchId, offlineResult: op.offlineResult },
      });
      results.push({
        opId: op.opId, controlId: r.event.id, offlineResult: op.offlineResult, reconfirmed: r.event.result, divergent: r.event.result !== op.offlineResult,
        ...(r.event.alreadyUsed ? { alreadyUsed: r.event.alreadyUsed } : {}), ...(r.constat ? { constatId: r.constat.id } : {}),
        ...(r.event.aRevoir ? { aRevoir: r.event.aRevoir.motif } : {}),
      });
    }
    const result = {
      batchId: batch.batchId, deviceId: device.id, receivedAt: now.toISOString(), results,
      divergences: results.filter((r) => r.divergent).length, revocations: this.revocationList(),
    };
    this.offlineBatches.set(batch.batchId, { fingerprint, result });
    this.deviceSyncedAt.set(device.id, Math.max(syncedAt ?? 0, createdAt));
    this.ctx.audit.append({ actor: { kind: 'device', id: device.id }, action: 'titres.offline_batch.synced', resourceType: 'control_batch', resourceId: batch.batchId, details: { controls: results.length, divergences: result.divergences, agentId: user.id } });
    return result;
  }

  /**
   * Sécurité (12/2026) : motif « à revoir » d'un contrôle hors ligne que le serveur ne peut pas confirmer :
   *  (a) QR animé (MD1) : sa fenêtre de 30 s serait vérifiée à l'heure DÉCLARÉE par le terminal (rejeu possible) ;
   *  (b) titre lié à une plaque sans plaque lue sur le véhicule ;
   *  (c) commune du contrôle hors du territoire de l'agent, quand il en a un.
   */
  private offlineReview(user: User, op: { token?: string | undefined; observedPlate?: string | undefined; place: { commune?: string | undefined } }, res: { credential?: Credential; method: ControlMethod }): string | undefined {
    const motifs: string[] = [];
    if (op.token?.trim().startsWith('MD1.')) motifs.push('QR animé présenté hors ligne : sa validité dépend de l’heure déclarée par le terminal');
    if (res.credential?.subject.plate && res.method !== 'PLAQUE' && !op.observedPlate?.trim()) motifs.push('plaque non lue (titre lié à une plaque)');
    if (user.territory?.length && op.place.commune && !user.territory.includes(op.place.commune)) motifs.push(`commune ${op.place.commune} hors du territoire de l’agent`);
    return motifs.length ? motifs.join(' ; ') : undefined;
  }

  // ------------------------------------------------------------------ Décisions humaines (motif obligatoire)

  private setState(c: Credential, state: CredentialState, reason: string, by: string, extra: Partial<Credential> = {}): Credential {
    const at = this.ctx.clock.now().toISOString();
    const updated = this.credentials.update({ ...c, ...extra, state, stateReason: reason, stateBy: by, stateAt: at });
    if (state !== 'EMIS') this.revocations.append({ id: this.ids.next('REV'), credentialId: c.id, state, reason, by, at });
    this.ctx.audit.append({
      actor: by.startsWith('systeme') ? { kind: 'system', id: by } : { kind: 'user', id: by }, action: `titres.credential.${state === 'EMIS' ? 'reinstated' : state.toLowerCase()}`,
      resourceType: 'credential', resourceId: c.id, details: { from: c.state, to: state, reason },
    });
    const holder = c.holderTaxpayerId ? this.ctx.taxpayers.taxpayers.get(c.holderTaxpayerId) : undefined;
    if (holder && state !== 'CONSOMME' && state !== 'EMIS') {
      this.ctx.comms.publish(state === 'SUSPENDU' ? 'credential.suspended' : 'credential.revoked', [taxpayerRecipient(holder)], { reference: c.number, titre: c.number }, { entity: c.entity });
    }
    return updated;
  }

  decide(user: User, id: string, input: { decision: 'SUSPENDRE' | 'LEVER' | 'ANNULER' | 'REMPLACER'; motif: string; subject?: CredentialSubject }) {
    this.sync();
    const c = this.credential(id);
    authorize(user, 'titres:decide', { entity: c.entity });
    const motif = input.motif.trim();
    if (motif.length < 5) throw badRequest('MOTIF_REQUIRED', 'Motif obligatoire (5 caractères au moins).');
    switch (input.decision) {
      case 'SUSPENDRE':
        if (c.state !== 'EMIS') throw conflict('INVALID_CREDENTIAL_STATE', `Titre au statut ${c.state} : suspension impossible.`);
        return { credential: this.setState(c, 'SUSPENDU', motif, user.id) };
      case 'LEVER':
        if (c.state !== 'SUSPENDU') throw conflict('INVALID_CREDENTIAL_STATE', 'Seul un titre suspendu peut être rétabli.');
        return { credential: this.setState(c, 'EMIS', motif, user.id) };
      case 'ANNULER':
        if (c.state === 'ANNULE' || c.state === 'REMPLACE' || c.state === 'REVOQUE') throw conflict('INVALID_CREDENTIAL_STATE', `Titre déjà ${c.state}.`);
        return { credential: this.setState(c, 'ANNULE', motif, user.id), notice: 'Un remboursement éventuel suit la règle du module, par contre-écriture et approbation distincte du Trésor.' };
      case 'REMPLACER': {
        if (c.state !== 'EMIS' && c.state !== 'SUSPENDU') throw conflict('INVALID_CREDENTIAL_STATE', `Titre au statut ${c.state} : remplacement impossible.`);
        if (input.subject?.plate && c.subject.plate && normalizePlate(input.subject.plate) !== normalizePlate(c.subject.plate) && !motif.toLowerCase().includes('plaque')) {
          throw unprocessable('NOT_TRANSFERABLE', 'Titre non transférable : un remplacement ne change pas de plaque, sauf correction motivée de la plaque.');
        }
        const t = this.types.findOne((x) => x.code === c.typeCode && x.version === c.typeVersion) ?? this.type(c.typeCode);
        const newId = this.ids.next('TIT');
        const number = `${t.prefix}-${kinshasaDate(new Date(c.issuedAt)).slice(0, 4)}-${newId.slice(4)}`;
        const subject = { ...c.subject, ...(input.subject ?? {}) };
        const staticToken = this.signer.signStatic({ v: 1, id: newId, n: number, ty: c.typeCode, px: t.prefix, f: c.validFrom, u: c.validUntil, p: subject.plate ? normalizePlate(subject.plate) : null });
        const replacement = this.credentials.insert({
          ...structuredClone(c), id: newId, number, shortCode: this.newShortCode(t.prefix), subject, staticToken, state: 'EMIS',
          stateReason: undefined, stateBy: undefined, stateAt: undefined, replacesId: c.id, replacedById: undefined, issuedAt: this.ctx.clock.now().toISOString(), amberNotifiedAt: undefined,
        });
        const old = this.setState(c, 'REMPLACE', motif, user.id, { replacedById: newId });
        this.ctx.audit.append({ actor: this.actor(user), action: 'titres.credential.replacement_issued', resourceType: 'credential', resourceId: newId, details: { replaces: c.id, motif } });
        return { credential: old, replacement };
      }
    }
  }

  /** Condition d'un titre glissant conditionnel (appelée par le module propriétaire, tracée). */
  setCondition(id: string, met: boolean, reason: string, by: string): Credential {
    const c = this.credential(id);
    if (c.model !== 'GLISSANT_CONDITIONNEL') throw unprocessable('NOT_CONDITIONAL', 'Titre non conditionnel.');
    const u = this.credentials.update({ ...c, conditionMet: met });
    this.ctx.audit.append({ actor: { kind: 'system', id: by }, action: 'titres.credential.condition_changed', resourceType: 'credential', resourceId: c.id, details: { met, reason } });
    return u;
  }

  /** Abonnement : consentement au renouvellement ou résiliation par le titulaire. */
  setAutoRenew(user: User, id: string, consent: boolean): Credential {
    const c = this.credential(id);
    authorize(user, 'titres:read.own', { taxpayerId: c.holderTaxpayerId ?? c.payerTaxpayerId });
    if (c.model !== 'ABONNEMENT') throw unprocessable('NOT_A_SUBSCRIPTION', 'Seul un abonnement se renouvelle avec consentement.');
    const now = this.ctx.clock.now().toISOString();
    const u = this.credentials.update({ ...c, autoRenew: consent ? { consent: true, consentAt: now } : { consent: false, ...(c.autoRenew?.consentAt ? { consentAt: c.autoRenew.consentAt } : {}), cancelledAt: now } });
    this.ctx.audit.append({ actor: this.actor(user), action: consent ? 'titres.subscription.consented' : 'titres.subscription.cancelled', resourceType: 'credential', resourceId: c.id });
    return u;
  }

  decideConstat(user: User, id: string, input: { outcome: 'CLASSE' | 'TRANSMIS' | 'RETENU'; motif: string; referenceTypeCode?: string; holderTaxpayerId?: string; commune?: string }): Constat {
    const k = this.constats.get(id);
    if (!k) throw notFound('CONSTAT_NOT_FOUND', `Constat inconnu : ${id}`);
    authorize(user, 'titres:decide', { entity: k.entity });
    // Sécurité (12/2026) : séparation par PERSONNE et aucun lien avec le titulaire du titre (ou le titulaire désigné).
    assertDistinctPerson(user.id, [k.controllerId], 'Le contrôleur auteur du constat ne peut pas en décider.');
    assertNotRelated(user, (k.credentialId ? this.credentials.get(k.credentialId)?.holderTaxpayerId : undefined) ?? input.holderTaxpayerId, 'Conflit d’intérêts : le décideur est lié au titulaire concerné par le constat.');
    if (k.status !== 'OUVERT') throw conflict('CONSTAT_ALREADY_DECIDED', `Constat déjà ${k.status}.`);
    if (input.motif.trim().length < 5) throw badRequest('MOTIF_REQUIRED', 'Motif obligatoire.');
    const penalty = input.outcome === 'RETENU' ? this.liquidatePenalty(user, k, input) : undefined;
    const decided = this.constats.update({ ...k, status: input.outcome, decision: { by: user.id, at: this.ctx.clock.now().toISOString(), outcome: input.outcome, motif: input.motif.trim() }, ...(penalty ? { penalty } : {}) });
    this.ctx.audit.append({
      actor: this.actor(user), action: `titres.constat.${input.outcome.toLowerCase()}`, resourceType: 'constat', resourceId: id,
      details: { motif: input.motif.trim(), legalEffect: penalty ? 'PENALITE_DECIDEE' : 'AUCUN_MONTANT', ...(penalty ? { obligationId: penalty.obligationId, ruleCode: penalty.ruleCode, percentage: penalty.percentage } : {}) },
    });
    if (penalty) {
      const tp = this.ctx.taxpayers.taxpayers.get(penalty.holderTaxpayerId);
      if (tp) this.ctx.comms.publish('inspection.report.issued', [taxpayerRecipient(tp)], { reference: id }, { entity: k.entity });
    }
    return decided;
  }

  /**
   * Pénalité au pourcentage réglementaire du ticket (module 76) : règle ACTIVE du registre `PEN-TITRE-<module>` (formule
   * sur `prix_ticket`), prix du ticket de référence calculé par SA règle de tarif ACTIVE (jamais saisi), jamais pendant la
   * période de grâce, jamais sans redevable identifié. Liquidée par le moteur commun : contestable par le circuit des réclamations.
   */
  private liquidatePenalty(user: User, k: Constat, input: { referenceTypeCode?: string; holderTaxpayerId?: string; commune?: string }): ConstatPenalty {
    if (k.duringGrace) throw unprocessable('GRACE_PERIOD', 'Constat pédagogique : aucune pénalité pendant la période de grâce.');
    const module = k.module;
    if (!module) throw unprocessable('MODULE_UNKNOWN', 'Constat sans module : aucune pénalité possible.');
    const cred = k.credentialId ? this.credentials.get(k.credentialId) : undefined;
    const holder = cred?.holderTaxpayerId ?? cred?.payerTaxpayerId ?? input.holderTaxpayerId;
    if (!holder || !this.ctx.taxpayers.taxpayers.get(holder)) throw unprocessable('HOLDER_REQUIRED', 'Redevable non identifié : la décision peut classer ou transmettre, jamais liquider une pénalité.');
    const refCode = input.referenceTypeCode ?? cred?.typeCode;
    if (!refCode) throw badRequest('REFERENCE_TICKET_REQUIRED', 'Ticket de référence requis : la pénalité est un pourcentage de son prix.');
    const refType = this.type(refCode);
    if (refType.module !== module) throw unprocessable('REFERENCE_TICKET_MISMATCH', 'Le ticket de référence doit relever du module du constat.');
    const price = this.pricePreview(refType);
    if (!price.amount || !price.executable) throw unprocessable('ACTE_REQUIS', `Prix du ticket de référence non exigible : ${price.reason ?? 'règle de tarif non ACTIVE'}.`);
    const code = penaltyRuleCode(module);
    const rule = this.activeRule(code);
    if (!rule || rule.status !== 'ACTIVE') throw unprocessable('ACTE_REQUIS', `Aucune pénalité sans règle publiée : règle ${code} ${rule ? `au statut ${rule.status}` : 'absente du registre'}.`);
    if (rule.currency !== price.amount.currency) throw unprocessable('CURRENCY_MISMATCH', 'La règle de pénalité et le ticket de référence doivent être dans la même devise.');
    const commune = cred?.place.commune ?? (k.place as { commune?: string }).commune ?? input.commune;
    if (!commune || !isCommune(commune)) throw unprocessable('PLACE_WITHOUT_COMMUNE', 'Commune du constat requise (attribution territoriale de la pénalité).');
    const objectId = this.serviceObject(holder, { commune, sourceId: `CONSTAT-${module}-${commune}`, label: k.place.label ?? commune, basis: 'LIEU_OBJET', ...(k.place.lat !== undefined ? { lat: k.place.lat } : {}), ...(k.place.lon !== undefined ? { lon: k.place.lon } : {}) });
    const res = this.ctx.assessment.calculate(this.liquidator(rule.administeringEntity), { ruleId: rule.id, taxpayerId: holder, objectId, simulate: false, inputs: { prix_ticket: price.amount.amount } });
    const ob = res.obligation!;
    return {
      ruleCode: rule.code, ruleVersion: rule.version, referenceTypeCode: refType.code, ticketPrice: price.amount, percentage: String(rule.rateTable.pourcentage ?? ''),
      amount: ob.amount, obligationId: ob.id, holderTaxpayerId: holder,
    };
  }

  /** Contestation d'une pénalité retenue par le redevable : recours ouvert par le circuit commun des réclamations. */
  contestConstat(user: User, id: string, grounds: string): Constat {
    const k = this.constats.get(id);
    if (!k) throw notFound('CONSTAT_NOT_FOUND', `Constat inconnu : ${id}`);
    if (k.status !== 'RETENU' || !k.penalty) throw conflict('NOTHING_TO_CONTEST', 'Seule une pénalité retenue se conteste (le constat n’a aucun effet financier).');
    authorize(user, 'titres:read.own', { taxpayerId: k.penalty.holderTaxpayerId });
    if (grounds.trim().length < 10) throw badRequest('GROUNDS_REQUIRED', 'Motif de contestation de 10 caractères au moins.');
    const appeal = this.ctx.appeals.submit(user, { obligationId: k.penalty.obligationId, grounds: grounds.trim() });
    const next = this.constats.update({ ...k, contests: [...(k.contests ?? []), { appealId: appeal.id, by: user.id, at: this.ctx.clock.now().toISOString(), grounds: grounds.trim() }] });
    this.ctx.audit.append({ actor: this.actor(user), action: 'titres.constat.contested', resourceType: 'constat', resourceId: id, details: { appealId: appeal.id } });
    return next;
  }

  /** Prolongation / renouvellement (nouveau paiement) : même sujet, même lieu, continuité de validité. */
  extend(user: User, id: string, input: { channel: PaymentChannel; durationMinutes?: number }): Issuance {
    this.sync();
    const c = this.credential(id);
    const t = this.type(c.typeCode);
    if (!t.validity.extendable) throw unprocessable('NOT_EXTENDABLE', 'Ce type de titre ne se prolonge pas.');
    if (c.state !== 'EMIS') throw conflict('INVALID_CREDENTIAL_STATE', `Titre au statut ${c.state} : prolongation impossible.`);
    if (input.durationMinutes !== undefined && t.validity.model !== 'DUREE_COURTE') {
      throw badRequest('DURATION_NOT_APPLICABLE', `Le modèle ${t.validity.model} ne se prolonge pas d'une durée choisie.`);
    }
    // La fenêtre (plafond de durée, dates d'événement) est vérifiée par `purchase` avant toute obligation.
    return this.purchase(user, {
      payerTaxpayerId: c.holderTaxpayerId ?? c.payerTaxpayerId, channel: input.channel, context: 'PROLONGATION',
      items: [{
        typeCode: t.code, subject: c.subject, place: c.place, renewsId: c.id,
        ...(c.holderTaxpayerId ? { holderTaxpayerId: c.holderTaxpayerId } : {}), ...(input.durationMinutes ? { durationMinutes: input.durationMinutes } : {}),
      }],
    });
  }

  // ------------------------------------------------------------------ Indicateurs (agrégats)

  indicators(module?: string) {
    this.sync();
    const now = this.ctx.clock.now();
    const creds = this.credentials.find((c) => !module || c.module === module);
    const byStatus: Record<string, number> = {};
    for (const c of creds) {
      const s = statusAt(c, now).status;
      byStatus[s] = (byStatus[s] ?? 0) + 1;
    }
    const ctrls = this.controls.find((e) => !module || e.module === module);
    const active = (byStatus.VALIDE ?? 0) + (byStatus.BIENTOT_EXPIRE ?? 0) + (byStatus.CRITIQUE ?? 0);
    const red = ctrls.filter((e) => e.result === 'EXPIRE').length;
    const renewals = creds.filter((c) => c.renewsId).length;
    const amberRenewals = creds.filter((c) => {
      if (!c.renewsId) return false;
      const prev = this.credentials.get(c.renewsId);
      return !!prev && new Date(c.issuedAt).getTime() <= new Date(prev.validUntil).getTime();
    }).length;
    const constats = this.constats.find((k) => !module || k.module === module);
    return {
      serverTime: now.toISOString(), module: module ?? 'tous',
      credentials: { total: creds.length, active, byStatus },
      controls: {
        total: ctrls.length, valid: ctrls.filter((e) => e.result === 'VALIDE').length, expired: red, invalid: ctrls.filter((e) => e.result === 'INVALIDE').length,
        offline: ctrls.filter((e) => e.offline).length, redShare: ctrls.length ? (red / ctrls.length).toFixed(4) : '0',
        controlledOverActive: active ? (ctrls.length / active).toFixed(4) : '0',
        reuseAttempts: ctrls.filter((e) => e.displayStatus === 'INVALIDE' && e.alreadyUsed).length,
        // Module 71 : contrôles faits sans terminal enregistré (navigateur) — à résorber, signalés à l'audit.
        withRegisteredTerminal: ctrls.filter((e) => e.registeredTerminal === true || (e.offline && !!e.deviceId)).length,
        withoutRegisteredTerminal: ctrls.filter((e) => e.registeredTerminal === false && !e.offline).length,
      },
      renewals: { total: renewals, beforeExpiry: amberRenewals },
      constats: {
        total: constats.length, open: constats.filter((k) => k.status === 'OUVERT').length, classified: constats.filter((k) => k.status === 'CLASSE').length, transmitted: constats.filter((k) => k.status === 'TRANSMIS').length,
        // Module 76 : pénalités retenues (décision motivée) et pénalités contestées (recours ouvert).
        retained: constats.filter((k) => k.status === 'RETENU').length, contested: constats.filter((k) => (k.contests ?? []).length > 0).length,
      },
    };
  }
}

