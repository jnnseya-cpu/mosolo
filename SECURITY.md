# Sécurité de KINSHASA MOSOLO

## Signaler une vulnérabilité

Ne publiez **jamais** une vulnérabilité dans un ticket public. Utilisez le signalement privé de GitHub : onglet
**Security → Report a vulnerability** de ce dépôt. Accusé de réception visé : 72 heures (par défaut — à confirmer par le
maître d'ouvrage). Merci de ne pas tester contre la plateforme en service ni contre des données réelles.

## Protections automatiques (01/12/2026)

| Couche | Ce qui est automatique | Ce qui reste décidé par une personne |
|---|---|---|
| Bouclier applicatif (`backend/src/core/bouclier.ts`) | Refus des requêtes d'attaque (remontée de répertoire, fichiers sensibles, sondes, injections SQL / script / commande, outils d'attaque) ; blocage temporaire d'une adresse insistante (5 refus en 10 min ⇒ 15 min, par défaut — à confirmer) ; alerte sécurité (R28) ; incident d'exploitation | Levée anticipée d'un blocage (R28, motif journalisé) |
| Détection des incidents (supervision) | Toute erreur serveur et toute tâche planifiée en échec ouvre ou complète un incident ; alerte à l'astreinte (R27, R28) ; S2 au-delà de 20 occurrences | Prise en charge, rétablissement, clôture avec cause racine |
| Veille quotidienne (`.github/workflows/veille-quotidienne.yml`) | Contrôles complets chaque nuit ; ticket `incident-automatique` ouvert, complété, puis refermé au retour du vert | — |
| Correction automatique (`.github/workflows/correction-auto.yml`) | Sur l'étiquette `correction-auto` posée par une personne ayant le droit d'écriture : Claude propose une correction sur une branche, porte complète passée | Fusion : revue humaine et CI ; jamais de fusion automatique ; aucun accès à `.github/` ni `infra/` |
| Dépendances | Dependabot (npm, actions, image Docker) chaque semaine ; revue des dépendances à chaque demande de fusion ; `npm audit` bloquant en CI | Fusion des mises à jour |
| Chaîne d'approvisionnement | Actions GitHub épinglées par empreinte de commit ; jetons non conservés après le clonage ; droits minimaux par flux | — |
| Plateforme (déjà en place) | Politique d'accès sur chaque route, limitation de débit, en-têtes de sécurité et CSP, journal d'audit chaîné et ancré, signatures HMAC / Ed25519, idempotence, verrou de non-régression | — |

## Réglages du dépôt (propriétaire)

- Secret `ANTHROPIC_API_KEY` (Settings → Secrets and variables → Actions) pour activer la correction automatique.
- Recommandé : règle de protection de la branche par défaut (revue obligatoire, contrôles verts exigés, aucun
  « force push »), authentification à deux facteurs obligatoire pour tous les comptes ayant accès.

## Limite honnête

Aucun système n'est impénétrable. Ces couches réduisent fortement la surface d'attaque et détectent vite ; elles ne
remplacent ni un test d'intrusion indépendant (action H-07 de `launch-audit/human-actions.md`), ni la protection des
comptes (2FA), ni un hébergement de production durci (H-05, H-06).
