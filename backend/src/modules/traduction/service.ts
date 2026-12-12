/**
 * Traduction automatique de l'interface (30/09/2026, demande du maître d'ouvrage : « la traduction complète ne fonctionne
 * pas ») : l'interface est rédigée en français (version qui fait foi) ; quand l'usager choisit une autre langue, les textes
 * affichés sont traduits AUTOMATIQUEMENT par Google Cloud Translation (lingala, kiswahili, kikongo, tshiluba, anglais),
 * dans le projet Google Cloud de la plateforme, et marqués « traduction automatique ».
 *
 * Accès au service, sans clé dans le dépôt : sur Cloud Run, jeton du compte de service (serveur de métadonnées) ; ailleurs,
 * clé `GOOGLE_TRANSLATE_API_KEY` si fournie. Sans l'un ni l'autre : indisponible (l'interface reste en français).
 * `MOSOLO_TRADUCTION=off` désactive le service. Cache en mémoire (les libellés d'interface sont traduits une seule fois).
 */
export const LANGUES_TRADUITES = ['ln', 'sw', 'kg', 'lua', 'en'] as const;
export type LangueTraduite = (typeof LANGUES_TRADUITES)[number];

export type Traducteur = (textes: string[], cible: LangueTraduite) => Promise<string[]>;

const API = 'https://translation.googleapis.com/language/translate/v2';
const METADATA = 'http://metadata.google.internal/computeMetadata/v1';
const MAX_CACHE = 60_000;
/**
 * Budget quotidien de caractères NON encore traduits PAR ADRESSE réseau, en plus du budget global : un seul poste ne peut
 * pas épuiser le budget de toute la plateforme. MOSOLO_TRADUCTION_PLAFOND_IP_JOUR — par défaut 50 000, à confirmer par le
 * maître d'ouvrage.
 */
export const PLAFOND_IP_JOUR_DEFAUT = 50_000;
/** Nombre maximal d'adresses suivies par jour (mémoire bornée) : au-delà, les plus anciennes sont oubliées. */
const MAX_CLIENTS_SUIVIS = 20_000;

/** Jeton du compte de service Cloud Run (serveur de métadonnées), mis en cache jusqu'à son expiration. */
function jetonMetadonnees(): () => Promise<{ token: string; projet: string | null }> {
  let cache: { token: string; exp: number; projet: string | null } | null = null;
  return async () => {
    if (cache && cache.exp > Date.now() + 60_000) return cache;
    const h = { 'Metadata-Flavor': 'Google' };
    const r = await fetch(`${METADATA}/instance/service-accounts/default/token`, { headers: h });
    if (!r.ok) throw new Error(`Jeton du compte de service indisponible (${r.status})`);
    const j = (await r.json()) as { access_token: string; expires_in: number };
    const p = await fetch(`${METADATA}/project/project-id`, { headers: h }).then((x) => (x.ok ? x.text() : null)).catch(() => null);
    cache = { token: j.access_token, exp: Date.now() + j.expires_in * 1000, projet: p };
    return cache;
  };
}

/** Fournisseur Google Cloud Translation v2 selon l'environnement ; null si aucun accès n'est configuré. */
export function traducteurGoogle(env: NodeJS.ProcessEnv = process.env): Traducteur | null {
  if ((env.MOSOLO_TRADUCTION ?? '').toLowerCase() === 'off') return null;
  const cle = env.GOOGLE_TRANSLATE_API_KEY?.trim();
  const surCloudRun = !!env.K_SERVICE;
  if (!cle && !surCloudRun) return null;
  const jeton = surCloudRun && !cle ? jetonMetadonnees() : null;
  return async (textes, cible) => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    let url = API;
    if (cle) url += `?key=${encodeURIComponent(cle)}`;
    else if (jeton) {
      const j = await jeton();
      headers.authorization = `Bearer ${j.token}`;
      // Pas d'en-tête « x-goog-user-project » (01/10/2026) : il exige un droit supplémentaire (serviceusage) et faisait
      // refuser toutes les langues ; le jeton du compte de service suffit, dans son propre projet.
    }
    const r = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ q: textes, source: 'fr', target: cible, format: 'text' }) });
    if (!r.ok) throw new Error(`Service de traduction : ${r.status} ${(await r.text()).slice(0, 200)}`);
    const j = (await r.json()) as { data: { translations: { translatedText: string }[] } };
    return j.data.translations.map((t) => t.translatedText);
  };
}

/**
 * Diagnostic lisible d'un échec (01/10/2026, « service momentanément indisponible » pour toutes les langues) : cause en
 * français et remède exact (commandes Cloud Shell). Aucun secret : seule la réponse d'erreur de Google est analysée.
 */
export function diagnostiquer(erreur: string | null): { cause: string; remede: string[] } | null {
  if (!erreur) return null;
  const e = erreur;
  const projet = 'PROJECT_ID=mosolo; REGION=africa-south1; SERVICE=mosolo-demo';
  const compte = 'SA=$(gcloud run services describe "$SERVICE" --region "$REGION" --project "$PROJECT_ID" --format=\'value(spec.template.spec.serviceAccountName)\'); [ -z "$SA" ] && SA="$(gcloud projects describe "$PROJECT_ID" --format=\'value(projectNumber)\')-compute@developer.gserviceaccount.com"';
  if (/SERVICE_DISABLED|has not been used|is disabled|accessNotConfigured/i.test(e)) {
    return { cause: 'L’API « Cloud Translation » n’est pas activée sur le projet Google Cloud.', remede: [projet, 'gcloud services enable translate.googleapis.com --project "$PROJECT_ID"', 'Attendre 2 à 5 minutes, puis réessayer.'] };
  }
  if (/BILLING|billing/i.test(e)) {
    return { cause: 'La facturation n’est pas activée sur le projet Google Cloud (exigée par Cloud Translation).', remede: ['Console Google Cloud → Facturation → associer un compte de facturation au projet « mosolo ».'] };
  }
  if (/PERMISSION_DENIED|cloudtranslate|403/i.test(e)) {
    return { cause: 'Le compte de service du serveur n’a pas le droit d’utiliser Cloud Translation.', remede: [projet, compte, 'gcloud projects add-iam-policy-binding "$PROJECT_ID" --member "serviceAccount:$SA" --role roles/cloudtranslate.user --condition=None', 'Attendre 1 à 2 minutes, puis réessayer.'] };
  }
  if (/Jeton du compte de service/i.test(e)) {
    return { cause: 'Le serveur n’obtient pas le jeton de son compte de service (hors Cloud Run ?).', remede: ['Hors Cloud Run : définir la variable GOOGLE_TRANSLATE_API_KEY (clé d’API restreinte à Cloud Translation).'] };
  }
  if (/429|RESOURCE_EXHAUSTED|quota/i.test(e)) {
    return { cause: 'Quota de traduction atteint sur le projet Google Cloud.', remede: ['Console Google Cloud → API Cloud Translation → Quotas : relever la limite, ou réessayer plus tard.'] };
  }
  if (/400|Bad language|invalid.*target|not supported/i.test(e)) {
    return { cause: 'Langue refusée par le fournisseur de traduction.', remede: ['Choisir une autre langue ; la langue concernée est signalée au maître d’ouvrage.'] };
  }
  return { cause: 'Le fournisseur de traduction ne répond pas correctement.', remede: ['Réessayer dans quelques minutes ; si cela persiste, consulter les journaux du service Cloud Run.'] };
}

export class TraductionService {
  private readonly cache = new Map<string, string>();
  private derniereErreur: string | null = null;
  /** Nombre d'adresses suivies aujourd'hui (contrôle de la mémoire bornée). */
  get clientsSuivis(): number { return this.parClient.size; }

  constructor(private readonly traducteur: Traducteur | null) {}

  get disponible(): boolean { return !!this.traducteur; }

  etat() {
    return {
      disponible: this.disponible, langues: LANGUES_TRADUITES, source: 'fr', fournisseur: this.disponible ? 'Google Cloud Translation' : null,
      mention: 'Traduction automatique — la version française fait foi.', derniereErreur: this.derniereErreur,
      diagnostic: diagnostiquer(this.derniereErreur),
    };
  }

  /**
   * Budget quotidien de caractères NON encore traduits (audit du 24/10/2026) : la route est publique ; sans plafond, des
   * textes aléatoires feraient grimper la facture Google sans limite. Une fois le budget atteint, les textes restent en
   * français (aucune erreur). MOSOLO_TRADUCTION_PLAFOND_JOUR — par défaut 2 000 000, à confirmer par le maître d'ouvrage.
   */
  private budget = { jour: '', caracteres: 0 };
  /** Caractères consommés par adresse le jour courant (remis à zéro chaque jour, mémoire bornée). */
  private parClient = new Map<string, number>();
  plafondClientJour(): number {
    const v = Number(process.env.MOSOLO_TRADUCTION_PLAFOND_IP_JOUR);
    return Number.isInteger(v) && v >= 0 ? v : PLAFOND_IP_JOUR_DEFAUT;
  }
  plafondJour(): number {
    const v = Number(process.env.MOSOLO_TRADUCTION_PLAFOND_JOUR);
    return Number.isInteger(v) && v >= 0 ? v : 2_000_000;
  }

  async traduire(textes: string[], cible: LangueTraduite, client?: string): Promise<string[]> {
    if (!this.traducteur) throw new Error('INDISPONIBLE');
    const jour = new Date().toISOString().slice(0, 10);
    if (this.budget.jour !== jour) { this.budget = { jour, caracteres: 0 }; this.parClient = new Map(); }
    const dejaClient = client ? (this.parClient.get(client) ?? 0) : 0;
    const restant = Math.min(this.plafondJour() - this.budget.caracteres, client ? this.plafondClientJour() - dejaClient : Number.POSITIVE_INFINITY);
    const manquants: string[] = [];
    let n = 0;
    for (const t of new Set(textes.filter((x) => !this.cache.has(`${cible}|${x}`)))) {
      if (n + t.length > restant) break; // budget du jour atteint : ces textes restent en français
      manquants.push(t); n += t.length;
    }
    this.budget.caracteres += n;
    if (client && n > 0) {
      this.parClient.delete(client); // réinsertion : l'ordre d'insertion sert d'ordre d'ancienneté
      this.parClient.set(client, dejaClient + n);
      if (this.parClient.size > MAX_CLIENTS_SUIVIS) {
        for (const k of [...this.parClient.keys()].slice(0, this.parClient.size - MAX_CLIENTS_SUIVIS)) this.parClient.delete(k);
      }
    }
    for (let i = 0; i < manquants.length; i += 100) {
      const lot = manquants.slice(i, i + 100);
      try {
        const out = await this.traducteur(lot, cible);
        lot.forEach((t, k) => { if (out[k] !== undefined) this.cache.set(`${cible}|${t}`, out[k]!); });
        this.derniereErreur = null;
      } catch (e) {
        this.derniereErreur = e instanceof Error ? e.message : String(e);
        throw e;
      }
    }
    if (this.cache.size > MAX_CACHE) for (const k of [...this.cache.keys()].slice(0, this.cache.size - MAX_CACHE)) this.cache.delete(k);
    return textes.map((t) => this.cache.get(`${cible}|${t}`) ?? t);
  }
}
