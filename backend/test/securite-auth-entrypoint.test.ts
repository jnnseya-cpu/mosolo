/**
 * Audit de sécurité du 12/12/2026 — constat 7 : le point d'entrée de l'image démarrait en DÉMONSTRATION par défaut
 * (`mode="${1:-${MOSOLO_MODE:-demo}}"`). Désormais : sans argument ni MOSOLO_MODE, refus de démarrer (message clair) ;
 * le mode « demo » reste disponible, demandé explicitement.
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SCRIPT = fileURLToPath(new URL('../../infra/docker/entrypoint.sh', import.meta.url));

function run(args: string[], extraEnv: Record<string, string> = {}) {
  // Environnement minimal : aucune variable MOSOLO_* héritée du lanceur de tests.
  const env: Record<string, string> = { PATH: process.env.PATH ?? '/usr/bin:/bin', ...extraEnv };
  return spawnSync('sh', [SCRIPT, ...args], { env, encoding: 'utf8' });
}

describe('Point d’entrée Docker : aucun mode implicite (audit du 12/12/2026)', () => {
  it('sans argument ni MOSOLO_MODE : refus de démarrer, message explicite en français', () => {
    const r = run([]);
    expect(r.status).toBe(64);
    expect(r.stderr).toMatch(/Refus de démarrer : aucun mode indiqué/);
    expect(r.stderr).toMatch(/MOSOLO_MODE/);
  });

  it('MOSOLO_MODE vide (fichier .env « MOSOLO_MODE= ») : même refus', () => {
    expect(run([], { MOSOLO_MODE: '' }).status).toBe(64);
  });

  it('mode explicite (argument ou MOSOLO_MODE) : exécuté comme avant ; production refuse toujours MOSOLO_DEMO_MODE', () => {
    // « toute autre commande » est exécutée telle quelle : `true` sert de commande neutre.
    expect(run(['true']).status).toBe(0);
    expect(run([], { MOSOLO_MODE: 'true' }).status).toBe(0);
    const prod = run(['production'], { MOSOLO_DEMO_MODE: 'true' });
    expect(prod.status).toBe(1);
    expect(prod.stderr).toMatch(/interdits en production/);
  });
});
