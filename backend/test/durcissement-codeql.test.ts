/**
 * Durcissement après l'analyse CodeQL du 01/12/2026 : clés de prototype ignorées dans les brouillons ; extraction du
 * texte d'un PDF téléversé sans retour arrière exponentiel (un fichier hostile ne bloque pas le serveur).
 */
import { describe, expect, it } from 'vitest';
import { flatten } from '../src/modules/drafts/service.js';
import { extractNativeText } from '../src/plugins/documents/service.js';

describe('Durcissement (analyse CodeQL)', () => {
  it('brouillon : « __proto__ », « constructor » et « prototype » sont ignorés ; aucune pollution de prototype', () => {
    const hostile = JSON.parse('{"__proto__":{"admin":true},"constructor":{"x":1},"nom":"Kalala","adresse":{"quartier":"Matonge","__proto__":{"y":2}}}');
    const plat = flatten(hostile);
    expect(plat).toEqual({ nom: 'Kalala', 'adresse.quartier': 'Matonge' });
    expect(({} as Record<string, unknown>).admin).toBeUndefined();
    expect(Object.getPrototypeOf(plat)).toBe(Object.prototype);
  });

  it('PDF hostile (crochets ouverts, milliers de fragments) : texte extrait en moins d’une seconde', () => {
    const hostile = `[${'(a) -1 '.repeat(20000)}` + 'X';
    const t0 = Date.now();
    extractNativeText('application/pdf', Buffer.from(hostile, 'latin1'));
    expect(Date.now() - t0).toBeLessThan(1000);
    const normal = extractNativeText('application/pdf', Buffer.from('BT (Quittance) Tj [(Ville) -20 (de) 10 (Kinshasa)] TJ ET', 'latin1'));
    expect(normal).toBe('Quittance VilledeKinshasa');
  });
});
