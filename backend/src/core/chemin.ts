/**
 * Chemin canonique d'une requête (12/12/2026, audit de sécurité). Le routeur décode les « %xx » du chemin AVANT de
 * choisir la route : un contrôle qui compare le texte brut de l'URL (`/v1/acces/%6Dandates`) ne reconnaît pas la route
 * réellement servie (`/v1/acces/mandates`). Tout contrôle de sécurité fondé sur le chemin utilise donc ce chemin décodé.
 */

/** Chemin (sans la requête) décodé ; une séquence invalide laisse le texte brut (elle sera refusée par le bouclier). */
export function cheminCanonique(url: string): string {
  const brut = url.split('?')[0] ?? '';
  try { return decodeURIComponent(brut); } catch { return brut; }
}

/**
 * Encodage de contournement : un caractère qui n'a jamais besoin d'être encodé (lettre, chiffre, « - . _ ~ ») l'est
 * quand même dans le CHEMIN. Aucun navigateur ni client normal ne le fait : seule une tentative de contournement.
 */
export function encodageSuspect(url: string): boolean {
  const chemin = url.split('?')[0] ?? '';
  for (const m of chemin.matchAll(/%([0-9a-fA-F]{2})/g)) {
    const c = parseInt(m[1]!, 16);
    if ((c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || c === 0x2d || c === 0x2e || c === 0x5f || c === 0x7e || c === 0x25) return true;
  }
  return false;
}
