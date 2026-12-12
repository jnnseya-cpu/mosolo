/**
 * Sécurité des données — appareils partagés (constat vérifié du 12/12/2026) : « Mes preuves » et les textes traduits de
 * l'écran ne sont jamais écrits dans le stockage durable d'un appareil partagé, et sont purgés à la déconnexion.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { appareilPartage, CLE_CACHE_PREUVES, purgerDonneesEcran, stockageEcran } from '../src/lib/traductionAuto';

afterEach(() => { localStorage.clear(); sessionStorage.clear(); });

describe('Stockage des données d’écran selon l’appareil', () => {
  it('appareil personnel : stockage durable', () => {
    expect(appareilPartage()).toBe(false);
    expect(stockageEcran()).toBe(localStorage);
  });

  it('appareil partagé (session dans le stockage de l’onglet) : stockage de l’onglet seulement', () => {
    sessionStorage.setItem('mosolo.session', JSON.stringify({ accessToken: 'x' }));
    expect(appareilPartage()).toBe(true);
    expect(stockageEcran()).toBe(sessionStorage);
    stockageEcran()!.setItem(`${CLE_CACHE_PREUVES}.u-1`, '{"preuves":[]}');
    expect(localStorage.getItem(`${CLE_CACHE_PREUVES}.u-1`)).toBeNull();
  });

  it('déconnexion : preuves et traductions purgées des deux stockages, le reste conservé', () => {
    localStorage.setItem(`${CLE_CACHE_PREUVES}.u-1`, '{}');
    localStorage.setItem('mosolo.traduction.ln', '{"Bonjour":"Mbote"}');
    sessionStorage.setItem('mosolo.traduction.sw', '{}');
    localStorage.setItem('mosolo.lang', 'fr');
    purgerDonneesEcran();
    expect(localStorage.getItem(`${CLE_CACHE_PREUVES}.u-1`)).toBeNull();
    expect(localStorage.getItem('mosolo.traduction.ln')).toBeNull();
    expect(sessionStorage.getItem('mosolo.traduction.sw')).toBeNull();
    expect(localStorage.getItem('mosolo.lang')).toBe('fr');
  });
});
