# Profil projet — Connecteur Tesla (voiture-mcp)

Serveur MCP sur Cloudflare Workers qui pilote une vraie Tesla Model Y (commandes signées Vehicle Command Protocol, OAuth, Durable Objects) et sert l'appli iPhone « Ma voiture ». Fork public sous licence MIT ; règles détaillées dans AGENTS.md.

## Stack
- TypeScript strict, ESM
- Cloudflare Workers + Durable Objects + KV
- Tesla Fleet API et Vehicle Command Protocol (protobuf, signature)
- OAuth (@cloudflare/workers-oauth-provider)
- Biome, tests runtime Workers, conformance Go
- appli web dans src/app/

## Contraintes
- Suivre AGENTS.md : jamais de secret, de clé ou de jeton dans le code, les journaux ou les commits
- Jamais de commit sur main : branche de fonctionnalité puis PR
- Ne jamais affaiblir un contrôle (tests, lint, types, confirmation, auth)
- Toute commande qui déverrouille, ouvre, démarre ou affaiblit la sécurité déclare un dangerousAction
- Les outils de lecture ne réveillent jamais la voiture
- Vérifier avec npm run check, npm run deploy:dry et la conformance Go

## Criticité : elevee

## Zones sensibles (routeur : au moins Opus 5.5 · high)
`src/tesla/vcp`, `src/owner`, `src/oauth`, `src/auth.ts`, `src/mcp/dangerous.ts`, `src/mcp/server.ts`, `conformance` ; mots-clés : signature, deverrouill, unlock, dangerous, confirm, oauth, jeton, cle privee, pem, vcsec, demarr, ouvr, coffre, frunk, vitre, porte
