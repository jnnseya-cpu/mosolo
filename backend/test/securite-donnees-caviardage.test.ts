/** Sécurité des données — caviardage renforcé avant tout envoi à un fournisseur d'IA (finding 5). */
import { describe, expect, it } from 'vitest';
import { caviarder } from '../src/modules/ia-fournisseurs/service.js';

describe('caviarder : données identifiantes masquées avant envoi externe', () => {
  it('conserve le comportement existant', () => {
    expect(caviarder('Appeler +243 99 123 4567 ou a.b@c.cd, IUC KIN-2026-000123')).toBe('Appeler [numéro] ou [courriel], IUC [identifiant]');
  });
  it('masque les plaques congolaises', () => {
    expect(caviarder('Véhicule 1234AB05 contrôlé')).toBe('Véhicule [plaque] contrôlé');
    expect(caviarder('Plaque 1234 AB 05')).toBe('Plaque [plaque]');
    expect(caviarder('Plaque CGO 4567 AB vue')).toBe('Plaque [plaque] vue');
    expect(caviarder('plaque KN-4471-BD')).not.toContain('4471');
  });
  it('masque NIF, passeport et IUC quelle que soit la casse', () => {
    expect(caviarder('NIF A1234567B')).not.toMatch(/1234567/);
    expect(caviarder('employeur A1234567B')).toBe('employeur [identifiant]');
    expect(caviarder('nif : 0123456X')).not.toMatch(/0123456/);
    expect(caviarder('Passeport OP1234567')).toBe('Passeport [passeport]');
    expect(caviarder('iuc kin-2026-000123')).not.toMatch(/000123/);
    expect(caviarder('compte iuc: KIN2026000123')).not.toMatch(/000123/);
  });
  it('masque les coordonnées GPS et l’indicatif « (+243) »', () => {
    expect(caviarder('Position -4.32178, 15.31254 relevée')).toBe('Position [position] relevée');
    expect(caviarder('lat=-4.3217 lon=15.3125')).not.toMatch(/4\.3217|15\.3125/);
    expect(caviarder('Tél. (+243) 99 123 4567')).toBe('Tél. [numéro]');
    expect(caviarder('Indicatif (+243) seul')).toBe('Indicatif [numéro] seul');
  });
  it('ne touche pas au texte ordinaire', () => {
    const t = 'Le sous-traitant et l’anti-fraude examinent 12 dossiers en 2026.';
    expect(caviarder(t)).toBe(t);
  });
});
