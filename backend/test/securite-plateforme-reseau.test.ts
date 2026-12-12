/**
 * Audit de sécurité du 12/12/2026 — rappels sortants des partenaires (SSRF) : URL analysée, https sans identifiants,
 * adresses privées / locales / réservées refusées (à l'abonnement et à chaque livraison, résolution DNS comprise),
 * redirections jamais suivies (3xx = échec). http://localhost n'est admis que sous les tests automatisés.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { adresseRappelInterdite, controleAdresseRappel, creerTransportHttp } from '../src/plugins/plateforme/partenaires.js';

describe('Adresses interdites comme destination d’un rappel', () => {
  it('privées, boucle locale, lien local, ULA, CGNAT, IPv4 mappée, non spécifiée : refusées ; publiques : admises', () => {
    for (const ip of ['10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '127.0.0.1', '169.254.169.254', '100.64.0.1', '100.127.255.254', '0.0.0.0',
      '::1', '::', 'fe80::1', 'fc00::1', 'fd12:3456::1', '::ffff:10.0.0.1', '::ffff:8.8.8.8', '64:ff9b::a00:1', '224.0.0.1']) {
      expect(adresseRappelInterdite(ip), ip).toBe(true);
    }
    for (const ip of ['8.8.8.8', '41.243.10.20', '100.128.0.1', '2001:4860:4860::8888']) expect(adresseRappelInterdite(ip), ip).toBe(false);
  });

  it('contrôle à l’abonnement : https obligatoire, aucun identifiant, aucune IP privée littérale, boucle locale seulement en test', () => {
    expect(controleAdresseRappel('https://partenaire.example/rappels')).toBeNull();
    expect(controleAdresseRappel('http://partenaire.example/rappels')).toMatch(/HTTPS/);
    expect(controleAdresseRappel('https://user:pass@partenaire.example/rappels')).toMatch(/identifiants/);
    expect(controleAdresseRappel('https://169.254.169.254/latest/meta-data')).toMatch(/privée/);
    expect(controleAdresseRappel('https://[::ffff:127.0.0.1]/x')).toMatch(/privée|boucle/);
    expect(controleAdresseRappel('https://10.0.0.5/x')).toMatch(/privée/);
    expect(controleAdresseRappel('pas une url')).toMatch(/invalide/);
    expect(controleAdresseRappel('http://localhost:9999/x', { autoriserBoucleLocale: false })).toMatch(/HTTPS/);
    expect(controleAdresseRappel('https://localhost/x', { autoriserBoucleLocale: false })).toMatch(/boucle locale/);
    expect(controleAdresseRappel('http://localhost:9999/x', { autoriserBoucleLocale: true })).toBeNull();
  });
});

describe('Transport HTTP réel des rappels', () => {
  let server: Server | null = null;
  afterEach(async () => { await new Promise<void>((r) => (server ? server.close(() => r()) : r())); server = null; });
  const demarrer = async (status: number) => {
    const recus: string[] = [];
    server = createServer((req, res) => {
      let b = '';
      req.on('data', (c) => (b += c));
      req.on('end', () => { recus.push(b); res.writeHead(status, status >= 300 && status < 400 ? { location: 'http://169.254.169.254/' } : {}); res.end(); });
    });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', () => r()));
    return { port: (server.address() as AddressInfo).port, recus };
  };

  it('hors tests : localhost (nom résolu vers 127.0.0.1) et IP littérale privée refusés AVANT toute connexion', async () => {
    const { port, recus } = await demarrer(200);
    const prod = creerTransportHttp({ autoriserBoucleLocale: false });
    await expect(prod(`http://127.0.0.1:${port}/r`, '{}', {})).rejects.toThrow(/refus|HTTPS/);
    await expect(prod(`https://localhost:${port}/r`, '{}', {})).rejects.toThrow(/refus|boucle/);
    expect(recus).toHaveLength(0);
  });

  it('redirection jamais suivie : une réponse 3xx est un échec ; 2xx livré', async () => {
    const redirige = await demarrer(302);
    const test = creerTransportHttp({ autoriserBoucleLocale: true });
    await expect(test(`http://localhost:${redirige.port}/r`, '{"a":1}', { 'x-mosolo-event': 'paiement.confirme' })).rejects.toThrow(/Redirection refusée/);
    expect(redirige.recus).toEqual(['{"a":1}']);
    await new Promise<void>((r) => server!.close(() => r()));
    server = null;
    const ok = await demarrer(204);
    expect(await test(`http://localhost:${ok.port}/r`, '{}', {})).toEqual({ status: 204 });
  });
});
