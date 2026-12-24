/**
 * Vie privée (D-15, audit du 12/12/2026) : les textes porteurs de données personnelles ou financières ne sont jamais
 * envoyés au service de traduction automatique ; les libellés d'interface le restent.
 */
import { describe, expect, it } from 'vitest';
import { traduisible } from '../src/lib/traductionAuto';

describe('Traduction automatique : données personnelles exclues', () => {
  it('libellés d’interface traduisibles', () => {
    expect(traduisible('Mes preuves')).toBe(true);
    expect(traduisible('Joindre la référence')).toBe(true);
    expect(traduisible('3 ventes')).toBe(true);
  });

  it('adresse, téléphone, NIF, plaque, montant : jamais envoyés', () => {
    expect(traduisible('Écrire à jean@example.cd')).toBe(false);
    expect(traduisible('Appeler le +243 81 000 0000')).toBe(false);
    expect(traduisible('Contribuable NIF A1234567B')).toBe(false);
    expect(traduisible('Véhicule CGO-1234 contrôlé')).toBe(false);
    expect(traduisible('Montant dû 125 000,00 FC')).toBe(false);
  });
});
