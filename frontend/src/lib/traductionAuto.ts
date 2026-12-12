/**
 * Traduction automatique de l'écran (30/09/2026) : les textes affichés (et les attributs placeholder, title, aria-label)
 * sont envoyés par lots au serveur (POST /v1/traduction → Google Cloud Translation), puis remplacés à l'écran ; les
 * nouveaux textes sont suivis (MutationObserver). Le français d'origine est conservé et remis dès le retour au français.
 * Jamais traduits : champs de saisie, codes (classe « mono »), éléments marqués translate="no" ou data-no-translate,
 * cellules de données (TD), titres d'enregistrements (« row-title ») et textes porteurs de données personnelles (D-15).
 */
import { api } from './api';

type Cible = { node: Text; original: string; applique: string } | { el: Element; attr: string; original: string; applique: string };

const ATTRS = ['placeholder', 'title', 'aria-label'] as const;
const EXCLUS = new Set(['SCRIPT', 'STYLE', 'TEXTAREA', 'INPUT', 'CODE', 'PRE', 'NOSCRIPT']);
const CLE_CACHE = 'mosolo.traduction.';
/** Dernière liste « Mes preuves » conservée pour un contrôle sans réseau (préfixe des clés, une par utilisateur). */
export const CLE_CACHE_PREUVES = 'mosolo.mesPreuves';
/** Session réelle (même clé que `lib/api.ts`) : présente dans le stockage de l'onglet ⇔ appareil déclaré partagé. */
const CLE_SESSION = 'mosolo.session';

/**
 * Appareil partagé (case « appareil partagé » cochée à la connexion) : la session vit alors dans le stockage de l'onglet
 * (sessionStorage), jamais dans le stockage durable.
 */
export function appareilPartage(): boolean {
  try { return typeof sessionStorage !== 'undefined' && !!sessionStorage.getItem(CLE_SESSION); } catch { return false; }
}

/**
 * Stockage des données d'écran (textes traduits, preuves hors ligne) : stockage de l'onglet (effacé à la fermeture) sur
 * un appareil partagé, stockage durable sinon ; null si aucun stockage n'est disponible.
 */
export function stockageEcran(): Storage | null {
  try {
    if (appareilPartage()) return sessionStorage;
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch { return null; }
}

/** Purge, à la déconnexion, des données d'écran conservées sur l'appareil (traductions, preuves), dans les deux stockages. */
export function purgerDonneesEcran(): void {
  for (const nom of ['localStorage', 'sessionStorage'] as const) {
    try {
      const s = (globalThis as unknown as Record<string, Storage | undefined>)[nom];
      if (!s) continue;
      const cles: string[] = [];
      for (let i = 0; i < s.length; i++) { const k = s.key(i); if (k && (k.startsWith(CLE_CACHE) || k.startsWith(CLE_CACHE_PREUVES))) cles.push(k); }
      for (const k of cles) s.removeItem(k);
    } catch { /* stockage indisponible : rien à purger */ }
  }
}

/**
 * Sécurité / vie privée (D-15, audit du 12/12/2026) : un texte qui porte vraisemblablement une donnée personnelle ou
 * financière n'est jamais envoyé au service de traduction — adresse électronique, numéro de téléphone, NIF, plaque,
 * référence ou montant (suite de 4 chiffres ou plus, groupes de chiffres séparés). Il reste affiché en français.
 */
const DONNEE_SENSIBLE = /@|\d{4,}|\d[\d\s.,]{5,}\d|\b[A-Z]{1,4}[-/]?\d{2,}|\+\s?\d/;
/** Texte à traduire : au moins deux lettres minuscules (pas un code, un nombre, une plaque, un montant seul). */
export const traduisible = (t: string) => /[a-zà-ÿ]{2}/.test(t) && t.trim().length > 1 && !DONNEE_SENSIBLE.test(t);

function exclu(el: Element | null): boolean {
  for (let e = el; e; e = e.parentElement) {
    if (EXCLUS.has(e.tagName.toUpperCase())) return true;
    if (e.getAttribute('translate') === 'no' || e.hasAttribute('data-no-translate') || e.classList.contains('mono')) return true;
    // Vie privée (D-15) : cellules de données et titres d'enregistrements (noms, dossiers, doléances) jamais envoyés.
    if (e.tagName.toUpperCase() === 'TD' || e.classList.contains('row-title')) return true;
  }
  return false;
}

export class TraducteurEcran {
  private cibles: Cible[] = [];
  private readonly parNoeud = new WeakMap<Text, Cible>();
  private readonly parAttr = new WeakMap<Element, Map<string, Cible>>();
  private actif = false;
  private cache: Record<string, string> = {};
  private observer: MutationObserver | null = null;
  private minuterie: number | null = null;
  private enCours = false;
  onErreur?: (message: string) => void;

  constructor(private readonly langue: string, private readonly racine: HTMLElement = document.body) {
    try { this.cache = JSON.parse(stockageEcran()?.getItem(CLE_CACHE + langue) ?? '{}') as Record<string, string>; } catch { this.cache = {}; }
  }

  demarrer(): void {
    this.actif = true;
    document.documentElement.lang = this.langue;
    void this.passe();
    this.observer = new MutationObserver(() => this.planifier());
    this.observer.observe(this.racine, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: [...ATTRS] });
  }

  arreter(): void {
    this.actif = false;
    this.observer?.disconnect();
    this.observer = null;
    if (this.minuterie) window.clearTimeout(this.minuterie);
    // Retour au français : chaque texte remplacé retrouve sa version d'origine.
    for (const c of this.cibles) {
      if ('node' in c) { if (c.node.isConnected && c.node.nodeValue === c.applique) c.node.nodeValue = c.original; }
      else if (c.el.isConnected && c.el.getAttribute(c.attr) === c.applique) c.el.setAttribute(c.attr, c.original);
    }
    this.cibles = [];
    document.documentElement.lang = 'fr';
  }

  private planifier(): void {
    if (this.minuterie) window.clearTimeout(this.minuterie);
    this.minuterie = window.setTimeout(() => void this.passe(), 250);
  }

  private collecter(): { a: Cible[]; textes: Set<string> } {
    const a: Cible[] = [];
    const textes = new Set<string>();
    const walker = document.createTreeWalker(this.racine, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
      const v = n.nodeValue ?? '';
      const t = v.trim();
      if (!traduisible(t) || exclu(n.parentElement)) continue;
      const suivi = this.parNoeud.get(n);
      if (suivi && suivi.applique === v) continue; // déjà traduit ; sinon React a remis un nouveau texte français
      a.push({ node: n, original: v, applique: v });
      textes.add(t);
    }
    for (const el of Array.from(this.racine.querySelectorAll('[placeholder],[title],[aria-label]'))) {
      if (exclu(el) && el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA') continue;
      for (const attr of ATTRS) {
        const v = el.getAttribute(attr);
        if (!v || !traduisible(v)) continue;
        const suivi = this.parAttr.get(el)?.get(attr);
        if (suivi && suivi.applique === v) continue;
        a.push({ el, attr, original: v, applique: v });
        textes.add(v.trim());
      }
    }
    return { a, textes };
  }

  private async passe(): Promise<void> {
    if (this.enCours) { this.planifier(); return; }
    this.enCours = true;
    try {
      const { a, textes } = this.collecter();
      const manquants = [...textes].filter((t) => !(t in this.cache));
      for (let i = 0; i < manquants.length; i += 100) {
        const lot = manquants.slice(i, i + 100);
        const r = await api<{ traductions: string[] }>('/v1/traduction', { method: 'POST', body: { langue: this.langue, textes: lot } });
        lot.forEach((t, k) => { this.cache[t] = r.traductions[k] ?? t; });
      }
      // Appareil partagé : stockage de l'onglet seulement (effacé à la fermeture), jamais le stockage durable.
      try { stockageEcran()?.setItem(CLE_CACHE + this.langue, JSON.stringify(this.cache)); } catch { /* stockage plein : sans effet */ }
      if (!this.actif) return;
      this.observer?.disconnect();
      for (const c of a) {
        const src = c.original.trim();
        const tr = this.cache[src];
        if (!tr) continue;
        const val = c.original.replace(src, tr);
        if ('node' in c) { if (c.node.isConnected) { c.node.nodeValue = val; c.applique = val; this.cibles.push(c); this.parNoeud.set(c.node, c); } }
        else if (c.el.isConnected) {
          c.el.setAttribute(c.attr, val); c.applique = val; this.cibles.push(c);
          const m = this.parAttr.get(c.el) ?? new Map<string, Cible>(); m.set(c.attr, c); this.parAttr.set(c.el, m);
        }
      }
      // Suivi : textes retirés de l'écran oubliés (pas d'accumulation).
      if (this.cibles.length > 20_000) this.cibles = this.cibles.filter((c) => ('node' in c ? c.node.isConnected : c.el.isConnected));
      this.observer?.observe(this.racine, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: [...ATTRS] });
    } catch (e) {
      this.onErreur?.(e instanceof Error ? e.message : String(e));
    } finally {
      this.enCours = false;
    }
  }
}
