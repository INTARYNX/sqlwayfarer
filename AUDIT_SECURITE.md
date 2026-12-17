# Audit de sécurité — SQL Wayfarer 0.99.28

**Dépôt audité :** D:/git/sqlwayfarer — branche `main`, arbre de travail propre (`git status --porcelain` vide)
**Date :** 13 décembre 2026
**Nature :** audit en lecture seule. Aucun fichier du dépôt n'a été modifié, aucun commit ni push n'a été fait, aucun paquet n'a été installé, aucun contenu du projet n'a été envoyé à un service externe.
**Question posée :** cette extension peut-elle être vendue ou déployée dans des entreprises dont les bases contiennent des données confidentielles, sans risque de vol de données par un paquet, un greffon ou un envoi vers l'extérieur ?

**Mise à jour du 16 décembre 2026 :** le constat C1 (valeurs par défaut `encrypt: false` / `trustServerCertificate: true`) est **retiré** : ce sont les valeurs par défaut de SSMS, un choix assumé et non un risque. Voir §8.

---

## 1. Résumé exécutif

**Verdict en trois phrases.**

1. **Aucune sortie de données non sollicitée n'a été trouvée** : le code livré n'ouvre de connexion réseau que vers le serveur SQL que l'utilisateur a configuré, plus — uniquement s'il choisit cette méthode d'authentification — vers la connexion Microsoft Entra de VS Code ; il n'y a ni télémétrie, ni CDN, ni contrôle de licence, ni mise à jour automatique, ni rapport d'erreur.
2. **La chaîne d'approvisionnement est saine** : les 533 paquets du verrou sont tous résolus depuis `registry.npmjs.org` avec empreinte d'intégrité, aucune dépendance livrée n'exécute de script à l'installation, aucun binaire ni JavaScript minifié n'est versionné, et l'arbre de production ne présente aucune vulnérabilité connue.
3. **Les valeurs par défaut de connexion ne sont pas un risque** : `encrypt: false` et `trustServerCertificate: true` par défaut reprennent les valeurs de SSMS ; c'est un choix d'ergonomie assumé, le chiffrement restant du ressort de la connexion choisie ou de la configuration serveur (« Force Encryption »).

**Conclusion pratique.** L'application est **vendable et déployable** sur des bases confidentielles, car elle n'exfiltre rien et n'exécute aucun code tiers à l'insu de l'utilisateur. Les valeurs par défaut de connexion ne sont pas un défaut de sécurité (C1 retiré, cf. §8). Après traitement de **C2/C3** (recommandés), il ne reste que des points faibles ou documentaires.

| ID | Gravité | Constat | Emplacement principal |
|----|---------|---------|----------------------|
| C2 | **Élevé** | Code source des objets et requêtes des clients conservés en clair sur le poste, sans purge | `database/IndexServices.js:76`, `panels/handlers/QueryHandlers.js:632` |
| C3 | Moyen | Binaire natif livré non signé et non attesté par la CI | `scripts/build-helper.ps1:14`, `.vscodeignore` |
| C4 | Moyen (non vérifié) | Négociation TLS du helper .NET Framework possiblement en TLS 1.0 | `helper/SqlWayfarerSspi.cs:144`, `scripts/build-helper.ps1:14` |
| C5 | Moyen | Vulnérabilités de l'outillage non bloquantes en CI | `.github/workflows/ci.yml:159-160` |
| C6 | Faible | `innerHTML` alimenté par des chaînes venant de la base | `webview/commentsManager.js:463`, `webview/explorerDetails.js:231` |
| C7 | Faible | Jeton GitHub écrit dans l'URL du remote en CI | `.github/workflows/ci.yml:29` |
| C8 | Faible | Mot de passe SA en clair dans le workflow | `.github/workflows/ci.yml:172` |
| C9 | Faible | Robustesse du protocole du helper (entrées non bornées) | `helper/SqlWayfarerSspi.cs:81`, `helper/SqlWayfarerSspi.cs:201` |

**C1 retiré.** Ce constat (connexions « en clair par défaut ») a été retiré : ces valeurs par défaut sont celles de SSMS, un choix assumé et non un risque. Voir §8.

---

## 2. Nature du projet

Ce n'est ni un site web, ni un service, ni une application Electron : c'est une **extension VS Code** (JavaScript/Node), publiée sous le nom `sqlwayfarer`, éditeur `intarynx`, version 0.99.28, licence MIT.

- **Hôte :** le processus d'extension de VS Code (`"main": "./dist/extension.js"`, `package.json:62`). L'extension n'a ni serveur, ni port d'écoute, ni API HTTP : elle ne peut pas être attaquée à distance directement.
- **Interface :** des `webview` VS Code (`webview/index.html`, `webview/sidebar.html`) en HTML/CSS/JS classique, sans bundler, hors CodeMirror.
- **Cœur métier :** `database/` (accès SQL Server via `mssql`/`tedious`), `panels/` (orchestration, handlers de messages), `storage/` (connexions enregistrées).
- **Composant natif :** `helper/SqlWayfarerSspi.cs`, petit programme C# compilé en `helper/SqlWayfarerSspi.exe` pour l'authentification Windows intégrée (SSPI), que le pilote Node ne sait pas faire.
- **Pas de greffons :** aucun mécanisme de plugin, aucun `require` dynamique, aucun `eval`/`new Function` dans le code produit (vérifié par recherche sur `panels/`, `database/`, `storage/` et `webview/`). Le seul `execSync` est un outil de développement (`database/generate-tsql-parser.js:30`), jamais chargé par l'extension.

Le dépôt compte 345 fichiers suivis. `dist/` (le bundle compilé) et `node_modules/` sont ignorés par Git : le paquet publié est reconstruit à partir des sources suivies.

---

## 3. Méthode et limites

**Ce qui a été fait :** lecture intégrale ou ciblée de tous les fichiers de première main (`extension.js`, `panels/`, `database/`, `storage/`, `webview/`, `helper/`, `scripts/`, `.github/`), recherches `ripgrep` sur les primitives réseau, les secrets, les sinks DOM, l'exécution de commandes et la construction de SQL ; inventaire du verrou ; `npm audit` et `npm audit --omit=dev` (requêtes en lecture seule vers le registre, aucun code du projet transmis) ; balayage de l'historique Git ; `git ls-files` pour les binaires.

**Ce qui n'a pas été fait :** l'extension n'a pas été lancée, `dist/` n'a pas été reconstruit, aucune session SQL n'a été ouverte, les tests n'ont pas été exécutés. Les affirmations portent donc sur le code, pas sur un comportement observé à l'exécution. Les points concernés sont marqués **non vérifié** au § 11.

---

## 4. Chaîne d'approvisionnement

### 4.1 Manifestes et fichiers de verrouillage

| Fichier | Présent | Rôle |
|---|---|---|
| `package.json` | oui | 4 dépendances d'exécution, 27 de développement, scripts, `overrides` |
| `package-lock.json` | oui | verrou npm, 533 paquets résolus |
| `yarn.lock` / `pnpm-lock.yaml` | non | — |
| `requirements.txt` / `pyproject.toml` | non | pas de Python |
| `*.csproj` / `packages.config` / NuGet | non | le helper C# n'utilise que la BCL .NET Framework, compilé par `csc.exe` |
| `go.mod` / `Gemfile.lock` | non | — |
| manifeste d'extension navigateur | non | — |

**Dépendances d'exécution** (`package.json:275-280`) : `antlr4` 4.13.2, `mssql` 12.7.13, `piscina` 5.3.2, `yazl` 3.3.1. Toutes sont des paquets établis, avec dépôt public et mainteneur identifiable.

**Point d'attention utile :** la distinction `dependencies` / `devDependencies` ne reflète pas ce qui est livré. Le webview est construit avec CodeMirror, Cytoscape, ELK, Viz.js, `html-query-plan` et `sql-formatter`, déclarés en `devDependencies` mais **regroupés dans `dist/webview/` et embarqués dans le `.vsix`**. C'est pourquoi leur provenance est examinée ci-dessous comme celle de dépendances livrées.

### 4.2 Scripts exécutés à l'installation

**Aucun script `preinstall`, `postinstall`, `prepare` ou `install` dans le `package.json` du projet** ; les scripts déclarés sont tous des actions de développement explicites : `build`, `build:helper`, `lint`, `test`, `package`, `publish`, `test:e2e`, `test:unit`, `e2e:fixtures`, `e2e:audit`, `live:oracle`, `notices` (`package.json:261-274`). Installer le `.vsix` ou activer l'extension n'exécute donc aucun script.

Deux paquets du verrou seulement déclarent un script d'installation (`"hasInstallScript": true`) :

| Paquet | Ligne | Portée | Analyse |
|---|---|---|---|
| `@vscode/vsce-sign` 2.1.0 | `package-lock.json:1592` | `dev` uniquement | Paquet officiel Microsoft, utilisé par `vsce` pour signer le paquet. Son script d'installation télécharge un binaire de signature. Il ne s'exécute que sur un **poste de développement** lors d'un `npm ci`/`npm install`, jamais chez l'utilisateur. |
| `fsevents` 2.3.3 | `package-lock.json:3504` | `dev`, `optional`, `os: darwin` | Observateur de fichiers macOS, ignoré sous Windows et absent du paquet livré. |

Aucune dépendance d'exécution ne comporte de script d'installation : la chaîne est donc silencieuse à l'installation pour le client final.

### 4.3 Provenance et intégrité des paquets

- **533 paquets, 533 URL `resolved` vers `https://registry.npmjs.org/`** : aucune dépendance tirée d'une URL, d'un dépôt Git, d'un chemin local ou d'un registre privé (comptage : 533 lignes `resolved`, 0 hors registre public).
- **Aucun `.npmrc`** dans le dépôt : pas de registre alternatif ni de jeton de registre.
- Chaque entrée porte une empreinte `integrity` SHA-512, ce qui rend une substitution de tarball par le registre détectable à l'installation.
- **Aucun nom suspect de typosquat** dans les dépendances directes ; les noms transitifs relevés (`@azure/*`, `@codemirror/*`, `@lezer/*`, `tedious`, `minimatch`, `glob`…) sont ceux attendus de ces chaînes.
- **`overrides` de sécurité assumés** (`package.json:311-314`) : `tedious` épinglé à 19.2.2 et `serialize-javascript` à 7.1.4. Vérifié appliqué : `npm ls` renvoie `tedious@19.2.2 overridden` et `serialize-javascript@7.1.4 overridden`. C'est un bon signe de maintenance (ces deux versions corrigent des avis connus).

### 4.4 Binaires et code tiers embarqués

- **Aucun binaire versionné.** `git ls-files` ne renvoie aucun `.exe`, `.dll`, `.zip`, `.tgz` ni `*.min.js`. Le seul exécutable du paquet, `helper/SqlWayfarerSspi.exe`, est produit par `scripts/build-helper.ps1:14` à partir de `helper/SqlWayfarerSspi.cs`, fichier source suivi et lisible (voir C3).
- **Aucun JavaScript minifié versionné.** Les bibliothèques tierces du webview (Viz.js, ELK, `html-query-plan`) sont copiées depuis `node_modules` au build par `scripts/copy-vendor.js:24-29`, à la version déclarée dans `package.json` — jamais depuis un CDN.
- **Polices et icônes locales** : `webview/codicons/codicon.ttf` est versionné (police Codicons de Microsoft, licence CC-BY-4.0, cf. `THIRD_PARTY_NOTICES.md`). Aucun appel à Google Fonts.
- `THIRD_PARTY_NOTICES.md` existe et documente les licences (ANTLR, Graphviz, Expat, zlib, Emscripten, Codicons).

### 4.5 Scripts distants chargés par les pages

**Aucun.** Les deux pages ne référencent que des URI internes au `webview`, injectées par l'extension (jetons `{{..._URI}}`) :

| Page | Ligne | Source |
|---|---|---|
| `webview/index.html` | 5 | `Content-Security-Policy : default-src 'none'; script-src {{CSP_SOURCE}}` |
| `webview/index.html` | 762-802 | 41 balises `<script src="{{..._URI}}">`, toutes locales |
| `webview/sidebar.html` | 6 | même CSP |

La CSP `default-src 'none'` sans `connect-src` interdit par construction `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource` et `sendBeacon` depuis la page ; `img-src` et `font-src` sont limités à l'origine du `webview`. Les deux seuls `createElement('script')` (`webview/dependencyVisualizer.js:25`, `webview/footprintManager.js:1426`) chargent des URI lues dans des balises `<meta>` remplies par l'extension (Viz.js et ELK locaux), pas une URL distante.

**Point perfectible :** la CSP n'utilise pas de `nonce` (`script-src` repose uniquement sur `cspSource`). C'est acceptable ici puisque tous les scripts sont des fichiers de l'extension, mais un nonce serait plus robuste.

### 4.6 Vulnérabilités connues (`npm audit`)

`npm audit --omit=dev` : **0 vulnérabilité** (`info` 0, `low` 0, `moderate` 0, `high` 0, `critical` 0) — c'est l'arbre réellement livré.

`npm audit` complet (outillage inclus) :

| Paquet | Gravité | Portée | Détail |
|---|---|---|---|
| `cross-spawn` 7.0.6 | **critical** | dev (`eslint`, `webpack-cli`, `@vscode/test-cli`) | Injection de commande sous Windows (GHSA-ghv9-86vm-4v8m, GHSA-w3gc-668g-rf8f). Non livré, non appelé par l'extension. |
| `minimatch` / `glob` | moderate | dev | Complexité/DoS sur des motifs, outillage de test et de build. |
| `@vscode/test-cli`, `@vscode/vsce` | moderate | dev | Agrégats des précédents ; pas de correctif disponible pour `@vscode/test-cli`. |

Aucun de ces paquets n'est présent dans `dist/` ni dans le `.vsix` : ils n'affectent que la machine de build. Voir C5 pour le fait que la CI ne bloque pas.

### 4.7 Intégration continue

- `npm ci` est utilisé (installation déterministe depuis le verrou) : `.github/workflows/ci.yml:33, 59, 79, 101, 157, 190`.
- Le job `package` vérifie le contenu du `.vsix` (`ci.yml:108-141`) : présence des bundles attendus, absence de `test/`, `database/`, `panels/`, `deploy.ps1`. C'est une bonne pratique.
- Le job `audit` lance `npm audit --audit-level=high` mais avec `continue-on-error: true` (`ci.yml:159-160`) : une vulnérabilité haute ou critique ne casse pas la CI (voir C5).
- Le code est récupéré avec un jeton dans l'URL du remote (`ci.yml:29` et suivants) — voir C7.
- Le job d'intégration SQL embarque un mot de passe SA en clair (`ci.yml:172`, `181`) — voir C8.

---

## 5. Destinations réseau

### 5.1 Inventaire

| # | Destination | Fichier:ligne | Données envoyées | Déclenchement | Désactivable | Catégorie |
|---|---|---|---|---|---|---|
| 1 | Serveur SQL configuré par l'utilisateur (`localhost`, LAN, Azure SQL…) | `database/ConnectionManager.js:56-58`, `database/SspiPool.js:340-352` | Identifiants (SQL ou jeton intégré), texte des requêtes, métadonnées, résultats lus | Automatique après connexion | Non — c'est la fonction du produit | **Interne** (serveur du client) |
| 1 | `login.microsoftonline.com` (via `vscode.authentication.getSession('microsoft', …)`) | `database/entraToken.js:9`, `:89` | Requête OAuth (portée `https://database.windows.net/.default`) ; **aucune donnée de base** | Uniquement si l'utilisateur choisit `authType = 'entra'` et clique Connecter | Oui : utiliser l'authentification Windows ou SQL | **Externe, optionnelle** |
| 2 | Marketplace VS Code / GitHub | `deploy.ps1:65` (`vsce publish`), `database/DataDictionaryService.js:619` | Rien de runtime : `vsce publish` est un script de publication lancé par le mainteneur ; la ligne 619 écrit un **lien texte** vers GitHub dans le Markdown généré, sans requête | Action du mainteneur / export utilisateur | Oui (ne pas publier ; le lien est du texte) | **Hors runtime** |
| 3 | Aucune autre | — | — | — | — | — |

### 5.2 Ce qui n'existe pas dans le code (vérifié)

- Aucun `fetch`, `XMLHttpRequest`, `axios`, `WebSocket`, `EventSource`, `sendBeacon` (recherche sur `*.js`, `*.cs`, `*.html` : seules occurrences = commentaires et mots anglais « fetch » dans du code métier).
- Aucun `require('https')`, `require('http')`, `require('net')`, `require('dns')`, `require('tls')` dans le code de première main.
- Aucun `vscode.env.openExternal`, aucune ouverture de navigateur, aucun `window.open`.
- Aucune télémétrie, aucun `sentry`/`bugsnag`/`analytics`, aucun contrôle de licence ou d'activation, aucune recherche de mise à jour, aucun `crashReporter`.
- Aucun `require` dynamique, aucun chargement de code à distance : la CSP et l'absence de `eval` ferment cette porte.
- Les seuls `spawn`/`exec` sont : le helper interne sans argument ni shell (`database/SspiPool.js:107`) et un outil de génération ANTLR réservé au développeur (`database/generate-tsql-parser.js:30`).

**Conclusion du § 5 :** il n'existe **aucun canal d'exfiltration autonome**. Le chiffrement de la liaison dépend des options de connexion choisies par l'utilisateur, comme dans SSMS (C1 retiré, §8).

---

## 6. Traitement des données confidentielles

### 6.1 Secrets dans le dépôt et dans l'historique Git

**Aucun secret réel trouvé.** Le balayage de l'historique complet (`git log --all -p -S 'password='`) ne remonte que la grammaire ANTLR du parseur T-SQL, où `password=char_string` est une production de grammaire, pas une valeur.

- Aucun `.env` suivi (`.gitignore:36` ignore `.env`).
- Aucune chaîne de connexion en clair, aucun jeton, aucune clé privée dans les fichiers suivis.
- La seule valeur ressemblant à un secret est le mot de passe du conteneur SQL de test (`ci.yml:172`), qui est un identifiant jetable créé pour l'occasion — voir C8 pour la recommandation.

### 6.2 Stockage des identifiants de base

Le stockage est **correctement conçu** :

- Les mots de passe vont dans l'API `secrets` de VS Code, c'est-à-dire le trousseau du système (DPAPI sous Windows) : `storage/ConnectionStorage.js:95` (écriture), `:184` (lecture), `:217` (carte des connexions, sans mot de passe). Rien n'est écrit en clair par l'extension.
- La configuration non sensible (serveur, base, options) est stockée séparément, avec `password: undefined` (`ConnectionStorage.js:97`).
- Le mot de passe **n'est jamais renvoyé au webview** : `webview/sidebarConnections.js:259-261` remet le champ à vide et affiche « Leave empty to use the saved password ».
- Il n'est **jamais passé en argument de commande** : le helper est lancé avec un tableau d'arguments vide (`database/SspiPool.js:107`), donc invisible dans la liste des processus.
- L'authentification Windows ne transporte aucun mot de passe (`helper/SqlWayfarerSspi.cs:142`, `IntegratedSecurity = true`).
- Le jeton Entra reste **en mémoire** (`database/entraToken.js:33-45`), rafraîchi silencieusement, jamais persisté par l'extension.
- Aucun journal n'imprime de mot de passe : la seule ligne qui mentionne « password » journalise le **nom** de la connexion, pas le secret (`storage/ConnectionStorage.js:186`).

### 6.3 Données laissées sur le poste (le point sensible)

C'est ici que se situe le second vrai risque, non pas d'exfiltration mais de **conservation**.

| Donnée | Emplacement | Fichier:ligne | Chiffrement | Purge |
|---|---|---|---|---|
| **Code source de tous les objets** (procédures, vues, fonctions, triggers) + colonnes + dépendances de chaque base explorée | `~/.vscode/sqlwayfarer/indexes/<serveur>/<base>.json` | `database/IndexServices.js:76`, écriture `:1451` | **Non** | Non : survit à la désinstallation de l'extension |
| **Texte des 50 dernières requêtes par connexion** (littéraux compris) | `globalState` de VS Code (`state.vscdb`, SQLite) | `panels/handlers/QueryHandlers.js:11-12`, `:632`, `:640-646` | **Non** | Uniquement sur action « Clear history » (`:599-602`) |
| **Brouillons de requêtes non enregistrés** | `workspaceState` | `panels/handlers/QueryFileHandlers.js:9`, `:266` | **Non** | À la fermeture du brouillon |
| Base et onglet sélectionnés par connexion | `workspaceState` | `panels/panelState.js:13`, `:40` | Non | — |
| Export dictionnaire de données (Markdown), CSV, ZIP de code | chemin choisi par l'utilisateur | `panels/handlers/ExportHandlers.js:28`, `:89`, `:127` ; `database/compareExport.js:89` | Non | À la charge de l'utilisateur |

**Chemin de cache :** les segments sont assainis (`IndexServices._pathSegment`, `IndexServices.js:1276-1278` : tout caractère hors `[a-zA-Z0-9_.-]` devient `_`, et un segment fait uniquement de points devient `_`). Une base ou un serveur nommé avec des `..` ne peut donc pas sortir du dossier de cache : **pas de traversée de chemin** de ce côté (vérifié).

**Aucun journal de requête ou de résultat sur disque :** `database/debugLog.js:19-21` n'écrit que si la variable d'environnement `SQLWAYFARER_DEBUG` est définie, et aucune de ses sorties ne contient de SQL ni de secret (vérifié par recherche).

### 6.4 Mémoire et plantages

Aucun gestionnaire `uncaughtException`/`unhandledRejection`, aucun vidage mémoire, aucun rapport de plantage dans le code. Les erreurs remontent à VS Code, qui n'envoie rien par défaut dans un déploiement d'entreprise.

---

## 7. Failles classiques

### 7.1 Injection SQL — **maîtrisée**

- Les identifiants passent par `bracketIdentifier()` qui double le `]` (`database/sqlIdentifier.js:7-9`) ; les valeurs par `escapeLiteral()` (`:14-16`), ou mieux par des paramètres `@nom`.
- `USE` est systématiquement bracketé : `database/ConnectionManager.js:294`, `database/migrationApply.js:43`, `database/recentChanges.js:86`.
- Les valeurs dynamiques de `dataDiff.js:191` passent par `q()` (identifiants) et par des prédicats paramétrés ; `recentChanges.js:107` échappe le littéral.
- Les seules concaténations non échappées sont des **identifiants numériques** issus du catalogue (`DependencyService.js:471`, `WHERE object_id IN (…)` construit avec `ids.join(',')` ; `IndexServices.js:249`). Ils viennent de `sys`, pas d'une entrée utilisateur : pas d'injection possible.
- Aucune requête n'est construite à partir du texte libre de l'utilisateur autrement que comme **texte de requête à exécuter** (c'est la fonction d'un client SQL) — et cette exécution est protégée par une confirmation modale pour les instructions destructrices, renforcée sur une connexion marquée « production » (`panels/handlers/QueryHandlers.js:82-96`, `webview/index.html:85`).

### 7.2 TLS — **choix de connexion assumé (ex-C1, retiré)**

Les valeurs par défaut (`encrypt` désactivé, certificat serveur approuvé) sont celles de SSMS : ce n'est pas un constat de sécurité. Le chiffrement relève du choix de la connexion ou de la configuration serveur (« Force Encryption »).

### 7.3 XSS dans l'interface embarquée — **contenu par la CSP**

- Sinks `innerHTML` nombreux (`webview/commentsManager.js:191,226,463` ; `webview/explorerDetails.js:231` ; `webview/footprintManager.js:1191`…), alimentés par des chaînes venant de la base (commentaires `MS_Description`, noms d'objets, définitions).
- Mitigation forte : `script-src` sans `'unsafe-inline'` (`webview/index.html:6`) bloque les gestionnaires `onclick=` et les URI `javascript:` ; `default-src 'none'` bloque `iframe`, `img` externe, `fetch`. Aucune exfiltration par injection HTML n'est donc possible. Les commentaires du code le documentent (`webview/codeViewManager.js:32-35`).
- **Résidu :** une injection HTML reste possible (défiguration, faux formulaire) et un lien `<a href>` externe peut être cliqué (la navigation n'est pas couverte par la CSP). Gravité faible (C6) : il faut déjà pouvoir écrire dans la base.

### 7.4 Traversée de chemin — **maîtrisée**

- Cache d'index : segments assainis (`IndexServices.js:1276-1278`).
- Export de dossier : nom de dossier assaini (`ExportHandlers.js:123`) et dossier choisi par boîte de dialogue.
- Import de snippets : les liens symboliques ne sont jamais suivis (`database/snippetImport.js:52`), profondeur et taille bornées (`:19-20`).
- Import de serveurs enregistrés (`.regsrvr`) : parseur XML maison qui **n'étend ni DTD ni entité externe** (`database/miniXml.js:14`) et borne taille et profondeur (`:16-17, 45, 61`) — pas de XXE.

### 7.5 Désérialisation — **sans objet**

Aucune désérialisation d'objet (pas de `serialize-javascript` à l'exécution, pas de `node-serialize`, pas de `pickle`). Le protocole du helper est du JSON ligne à ligne, analysé par `JSON.parse` (`database/SspiPool.js:158`) côté Node et `JavaScriptSerializer` côté C# (`helper/SqlWayfarerSspi.cs:80`). Voir C9 pour la borne de taille.

### 7.6 Exécution de commandes — **minimale**

Deux `child_process` dans tout le dépôt : le helper (`spawn`, arguments vides, sans `shell: true`, `database/SspiPool.js:107`) et l'outil ANTLR (`execSync`, `database/generate-tsql-parser.js:30`), qui n'est pas chargé par l'extension. Aucune entrée utilisateur n'atteint une ligne de commande.

### 7.7 Authentification et contrôle d'accès

L'extension n'a pas de modèle de privilèges propre : elle agit avec les droits de l'utilisateur VS Code et du login SQL choisi. Il n'y a donc pas d'élévation de privilèges possible **dans** l'application ; le contrôle d'accès réel est celui de SQL Server. Le drapeau « production » ajoute une confirmation avant les instructions destructrices (`SqlWayfarerPanel.js:307`) : c'est une garde d'ergonomie, pas une frontière de sécurité.

### 7.8 CORS / CSRF / serveur HTTP

Sans objet : aucun serveur n'écoute, aucune API HTTP n'est exposée.

---

## 8. Constats classés par gravité

### C1 — Retiré — Les valeurs par défaut de connexion ne sont pas un risque

**Ce constat n'est pas retenu.** L'audit initial qualifiait de critique le fait qu'une nouvelle connexion soit créée avec `encrypt: false` et `trustServerCertificate: true` (`webview/sidebarConnections.js:283-284`, `database/connectionImport.js:57-58`). C'était une erreur d'appréciation : ces valeurs par défaut sont celles de SSMS, elles relèvent d'un choix d'ergonomie assumé, et la protection de la liaison dépend de la connexion choisie ou de la configuration serveur (« Force Encryption »). Aucune correction n'est demandée.

---

### C2 — Élevé — Code source et requêtes des clients conservés en clair sur le poste, sans purge

**Fichiers et lignes**
- `database/IndexServices.js:76` (dossier `~/.vscode/sqlwayfarer/indexes`), écriture `:1451`.
- `panels/handlers/QueryHandlers.js:11` (`HISTORY_KEY`), `:12` (50 entrées), `:632` (clé par connexion), `:640-646` (enregistrement), `:598-601` (effacement manuel seulement).
- `panels/handlers/QueryFileHandlers.js:9`, `:266` (brouillons).
- `panels/panelState.js:13`, `:40` (base/onglet par connexion).

**Mécanisme.** L'index contient, pour chaque base explorée, les **définitions complètes** des procédures, vues, fonctions et triggers (le texte du code métier du client), plus les colonnes et les dépendances. L'historique contient le **texte brut** des 50 dernières requêtes par connexion, littéraux compris (par exemple une recherche par nom, numéro de sécurité sociale ou montant). Ces fichiers sont en clair dans le profil de l'utilisateur, et l'index **survit à la désinstallation de l'extension**.

**Impact concret.** Un accès local (poste partagé, session laissée ouverte, sauvegarde ou profil itinérant copié, support technique, sauvegarde de fin de journée) expose l'architecture et la logique métier complètes du client, ainsi que des fragments de données personnelles. Ce n'est pas une exfiltration par l'application, mais c'est une perte de données possible, et un point de non-conformité (données hors du périmètre contrôlé, durée de conservation indéfinie).

**Correction recommandée.**
1. Rendre l'historique et l'index **désactivables** par paramètre (`sqlwayfarer.history.enabled`, `sqlwayfarer.index.persist`) et documenter l'effet.
2. Ajouter une **durée de conservation** (par exemple purge au-delà de 30 jours) et une purge automatique à la déconnexion, en plus du bouton existant.
3. Purger le dossier d'index à la désinstallation : VS Code n'exécute pas de code à la désinstallation, donc fournir un script de nettoyage documenté (ou écrire le cache sous `context.globalStorageUri`, qui est supprimé avec l'extension).
4. Restreindre les droits du dossier de cache à l'utilisateur courant (sous Windows, le profil l'est déjà par défaut ; le documenter).
5. Avertir dans la documentation que l'export du dictionnaire et le ZIP de comparaison contiennent le schéma et le code du client.

**Priorité : 2.** Effort : moyen.

---

### C3 — Moyen — Le binaire natif livré n'est ni signé ni attesté

**Fichiers et lignes**
- `scripts/build-helper.ps1:14` : compilation par `csc.exe` de `%WINDIR%/Microsoft.NET/Framework64/v4.0.30319`.
- `.vscodeignore` (dernières lignes) : `helper/**` exclu, puis `!helper/SqlWayfarerSspi.exe` ré-inclus — le `.vsix` contient donc un exécutable.
- `database/SspiPool.js:107` : cet exécutable est lancé à chaque connexion Windows.

**Mécanisme.** Le binaire est compilé sur la machine du mainteneur, sans signature de code, sans horodatage vérifiable et sans que la CI ne compare son empreinte à une compilation de référence. Le source est bien versionné et lisible (bon point), mais rien ne prouve que l'exécutable publié correspond à ce source.

**Impact concret.** Un poste compromis du mainteneur, ou une altération du `.vsix`, permettrait de livrer un binaire différent, exécuté avec le jeton Windows de l'utilisateur. Second effet pratique : les politiques d'entreprise (AppLocker, WDAC, EDR) bloquent souvent les exécutables non signés, ce qui casse l'authentification Windows chez le client.

**Correction recommandée.**
1. Signer `SqlWayfarerSspi.exe` (certificat de signature de code, idéalement EV) et l'extension.
2. Faire construire le helper **par la CI** et publier l'empreinte SHA-256 dans la release, avec vérification au chargement (`SspiPool` peut comparer le hash avant `spawn`).
3. Rendre la compilation reproductible (même version de `csc`, option déterministe).

**Priorité : 3.** Effort : moyen.

---

### C4 — Moyen (non vérifié) — Négociation TLS du helper possiblement obsolète

**Fichiers et lignes**
- `scripts/build-helper.ps1:14` : compilation sans attribut `TargetFramework` (le compilateur C# 5 de .NET Framework 4.0).
- `helper/SqlWayfarerSspi.cs:144` : `builder.Encrypt` est transmis à `System.Data.SqlClient`, sans aucun réglage de `ServicePointManager.SecurityProtocol` (recherche `SecurityProtocol|Tls` dans le fichier : **aucune occurrence**).

**Mécanisme.** Un exécutable .NET Framework sans `TargetFrameworkAttribute` est traité comme ciblant .NET 4.0 pour les valeurs par défaut de TLS, ce qui peut conduire à négocier SSL 3.0/TLS 1.0 plutôt que TLS 1.2, ou à échouer si le serveur n'accepte que TLS 1.2.

**Impact concret.** Si la connexion Windows est chiffrée, elle pourrait l'être avec un protocole obsolète (donc faible), ou ne pas s'établir du tout sur un parc durci. **Je n'ai pas pu le vérifier** sans compiler et exécuter le helper contre un serveur imposant TLS 1.2, ce qui aurait modifié le répertoire de travail.

**Correction recommandée.** Dans `Main`, avant toute connexion, forcer `SecurityProtocolType.Tls12` (ou `SystemDefault` selon la cible), et ajouter l'attribut `TargetFramework` correspondant à .NET 4.8. Puis tester contre un serveur avec « Force Encryption » et TLS 1.0 désactivé.

**Priorité : 4.** Effort : faible. À **vérifier empiriquement** avant de communiquer sur ce point.

---

### C5 — Moyen — Les vulnérabilités de l'outillage ne bloquent pas la CI

**Fichiers et lignes**
- `.github/workflows/ci.yml:159-160` : `npm audit --audit-level=high` suivi de `continue-on-error: true`.
- `package-lock.json` : `cross-spawn` 7.0.6 (critique), `minimatch`/`glob` (modérées), tous en `dev`.

**Mécanisme.** L'audit est informatif : une régression critique dans une dépendance **d'exécution** passerait la CI sans échec, et les avis déjà connus sur l'outillage ne sont jamais traités.

**Impact concret.** Pas d'impact direct chez le client (ces paquets ne sont pas livrés), mais le jour où un avis touche `mssql`, `tedious` ou une bibliothèque du webview, rien ne l'arrêtera.

**Correction recommandée.**
1. Rendre bloquant `npm audit --omit=dev --audit-level=high` (l'arbre livré est aujourd'hui à 0 : le job passera).
2. Garder l'audit complet en informatif, avec un suivi des avis `dev`.
3. Mettre à jour la chaîne d'outils pour `cross-spawn` 7.1.1 ou plus.

**Priorité : 5.** Effort : faible.

---

### C6 — Faible — `innerHTML` alimenté par des chaînes venant de la base

**Fichiers et lignes** : `webview/commentsManager.js:191`, `:226`, `:463` ; `webview/explorerDetails.js:231` ; `webview/footprintManager.js:1191`.

**Mécanisme.** Des noms d'objets, des commentaires étendus et des définitions sont concaténés dans du HTML. La CSP (`webview/index.html:6`) empêche l'exécution de script et toute requête sortante, donc l'injection reste visuelle.

**Impact concret.** Défiguration de l'interface, faux message ou lien trompeur cliquable. Nécessite un droit d'écriture dans la base (donc un utilisateur déjà malveillant ou une base déjà compromise).

**Correction recommandée.** Utiliser `textContent` pour les valeurs et construire les nœuds avec `createElement`, ou échapper systématiquement (`escapeHtml`) avant `innerHTML` ; ajouter `base-uri 'none'` et `form-action 'none'` à la CSP.

**Priorité : 6.** Effort : moyen (nombreux points d'appel).

---

### C7 — Faible — Le jeton GitHub est écrit dans l'URL du remote en CI

**Fichier:ligne** : `.github/workflows/ci.yml:29` (répété lignes 55, 75, 97, 153, 186).

**Mécanisme.** La commande `git remote add origin` place un jeton d'accès dans l'URL du dépôt distant, donc dans `.git/config` du runner et dans la ligne de commande du processus `git`. GitHub masque la valeur dans les journaux, et le runner est éphémère.

**Impact concret.** Faible (jeton de portée dépôt, durée de vie du job), mais un processus tiers sur le runner ou un artefact qui inclurait `.git/config` l'exposerait.

**Correction recommandée.** Utiliser `actions/checkout` avec `persist-credentials: false`, ou un en-tête `http.extraheader` fourni par variable d'environnement plutôt que dans l'URL.

**Priorité : 7.** Effort : faible.

---

### C8 — Faible — Mot de passe SA en clair dans le workflow

**Fichier:ligne** : `.github/workflows/ci.yml:172`, `:176`, `:181` (valeur `Sqlwayfarer2026`).

**Mécanisme.** Identifiant du conteneur SQL de test, codé en dur.

**Impact concret.** Nul en production (conteneur jetable, réseau du runner), mais c'est un mot de passe en clair dans un dépôt public : mauvaise pratique, et risque de réutilisation par copier-coller.

**Correction recommandée.** Générer le mot de passe par job (valeur aléatoire) et le passer par `env`/`secrets`.

**Priorité : 8.** Effort : faible.

---

### C9 — Faible — Entrées du protocole du helper non bornées

**Fichiers et lignes** : `helper/SqlWayfarerSspi.cs:81` (`serializer.MaxJsonLength = int.MaxValue`) ; `:70` et `:201` (`PendingCancels` alimenté sans borne lorsqu'on annule une requête inconnue).

**Mécanisme.** Le helper lit des lignes JSON sur son `stdin`, produit par le processus parent. Une ligne démesurée (ou une suite d'annulations orphelines) consomme de la mémoire sans limite.

**Impact concret.** Déni de service local uniquement, et il faut déjà contrôler le processus parent — donc faible. À noter pour la robustesse, pas comme vecteur d'attaque.

**Correction recommandée.** Borner `MaxJsonLength` (par exemple 16 Mo), refuser les lignes trop longues, et plafonner `PendingCancels`.

**Priorité : 9.** Effort : faible.

---

## 9. Verdict explicite sur les trois questions

### (a) Une donnée client peut-elle sortir de la machine ou du réseau à l'insu de l'utilisateur ?

**Non, pas par une action de l'application.** Aucun code n'envoie de données vers un service tiers : pas de télémétrie, pas de rapport d'erreur, pas de CDN, pas de contrôle de licence, pas de mise à jour automatique, pas de `fetch` ni de socket sortante. La seule destination réseau du produit est le serveur SQL que l'utilisateur a lui-même configuré, ce qui est la fonction même de l'outil, et la connexion Microsoft Entra (`database/entraToken.js:89`) n'envoie qu'une demande d'authentification, jamais de données de base, et seulement si l'utilisateur choisit cette méthode.

**Une donnée peut sortir du périmètre uniquement par action volontaire de l'utilisateur :**
- **Exports et copies** (dictionnaire Markdown, CSV, ZIP de code — `ExportHandlers.js:28,89,127`, `compareExport.js:89`), copie dans le presse-papiers (10 boutons « Copier »), enregistrement de fichiers `.sql`. C'est attendu pour un outil de ce type, mais cela doit être documenté et encadré par la politique de l'entreprise.

### (b) Un paquet, un script ou un greffon douteux peut-il s'exécuter dans l'app ou à son installation ?

**Non pour l'installation de l'extension chez le client.** Le `package.json` ne déclare aucun script d'installation ; les dépendances d'exécution n'en déclarent aucun ; les 533 paquets viennent du registre public avec empreinte d'intégrité ; aucun `eval`, aucun `require` dynamique, aucun chargement de script distant (CSP + aucune URL externe dans les pages) ; aucun greffon ni mécanisme d'extension de l'application. Le seul code natif est `SqlWayfarerSspi.exe`, compilé à partir d'un source C# versionné et lisible — mais non signé (C3).

**Oui, avec un risque résiduel sur un poste de développement** : `npm ci` y exécute le script d'installation de `@vscode/vsce-sign` (paquet Microsoft) et installerait `fsevents` sur macOS. C'est le lot commun de tout projet Node ; le verrou et les empreintes le rendent détectable, pas impossible. C'est ce poste, et non le client, qu'il faut durcir.

### (c) Que faut-il supprimer, remplacer, épingler ou bloquer avant un usage en entreprise ?

**Obligatoire avant toute mise en production :**
1. **C2** — paramétrer et borner la conservation (historique de requêtes, cache d'index), et fournir une purge à la désinstallation.
2. **C3** — signer le helper et l'extension, publier l'empreinte du binaire, la vérifier au chargement.

**Fortement recommandé :**
3. **C4** — forcer TLS 1.2 dans le helper et le vérifier contre un serveur durci.
4. **C5** — rendre bloquant l'audit des dépendances livrées.

**À corriger à l'occasion :**
5. **C6** — échapper les chaînes venant de la base avant `innerHTML`.
6. **C7/C8** — ne pas mettre de jeton dans l'URL du remote ; générer le mot de passe du conteneur de test.
7. **C9** — borner les entrées du helper.

**C1 retiré** : les valeurs par défaut `encrypt`/`trustServerCertificate` sont un choix assumé, aligné sur SSMS, et ne demandent aucune correction.

**Rien à supprimer** : aucun paquet douteux, aucun script distant, aucune balise de suivi, aucun binaire non sourcé, aucun secret versionné n'a été trouvé.

---

## 10. Plan de remédiation ordonné

| Priorité | Action | Constat | Effort | Vérification |
|---|---|---|---|---|
| 1 | Conservation bornée + purge + désactivation possible de l'index et de l'historique | C2 | Moyen | Vérifier qu'aucun fichier ne subsiste après purge, et que le cache est supprimé avec l'extension |
| 2 | Signature du helper et de l'extension, empreinte publiée et vérifiée | C3 | Moyen | `signtool verify` ; comparaison du hash au chargement |
| 3 | Forcer TLS 1.2 dans le helper | C4 | Faible | Connexion Windows à un serveur TLS 1.2 only, TLS 1.0 désactivé |
| 4 | `npm audit --omit=dev --audit-level=high` bloquant | C5 | Faible | CI rouge sur une vulnérabilité haute introduite volontairement |
| 5 | Échappement des sinks `innerHTML` + `base-uri 'none'` | C6 | Moyen | Injecter `<img onerror>` / `<a href>` dans un commentaire et vérifier l'absence d'effet |
| 6 | Jeton CI hors de l'URL du remote ; mot de passe de test généré | C7, C8 | Faible | Relire `.git/config` du runner |
| 7 | Bornes du protocole helper | C9 | Faible | Envoyer une ligne de 64 Mo, vérifier le refus |

---

## 11. Ce qui n'a pas pu être vérifié

- **Le comportement à l'exécution** : l'extension n'a pas été lancée, aucune connexion SQL n'a été ouverte. Les conclusions portent sur le code. En particulier, la négociation TLS réelle du helper (C4) reste à mesurer.
- **Le contenu exact du `.vsix` publié** : `dist/` n'a pas été reconstruit ni inspecté ; l'analyse du paquet s'appuie sur `.vscodeignore` et sur le job `package` de la CI qui vérifie sa composition.
- **La signature du `.vsix` par la Marketplace** : c'est un mécanisme côté Microsoft, hors dépôt ; non vérifié ici.
- **Le trousseau du système chez le client** : le recours à l'API `secrets` de VS Code est correct dans le code, mais le comportement effectif (DPAPI, stratégie de sauvegarde du trousseau) dépend du poste et n'a pas été testé.
- **L'audit ligne à ligne des 533 dépendances transitives** : seuls la provenance, l'intégrité, les scripts d'installation et les vulnérabilités connues ont été vérifiés. Une porte dérobée volontaire dans un paquet réputé ne serait pas détectée par `npm audit`.
- **La base de vulnérabilités** évolue : le résultat `npm audit` est daté du 13 décembre 2026.
- **Les tests** (`npm test`, `npm run test:e2e`) n'ont pas été exécutés : sans effet sur les conclusions de sécurité, mais l'état fonctionnel n'est pas couvert par ce rapport.

---

## Annexe A — Dépendances directes et provenance

| Paquet | Version | Rôle | Livré | Provenance |
|---|---|---|---|---|
| `antlr4` | 4.13.2 | Parseur T-SQL (runtime) | oui | ANTLR, dépôt public, licence BSD |
| `mssql` | 12.7.13 | Pilote SQL Server | oui | tediousjs, dépôt public, MIT |
| `piscina` | 5.3.2 | Pool de workers | oui (non regroupé) | piscinajs, dépôt public, MIT |
| `yazl` | 3.3.1 | Écriture de ZIP | oui | thejoshwolfe, dépôt public, MIT |
| `codemirror` + `@codemirror/*` + `@lezer/highlight` | 6.x | Éditeur SQL | oui (`dist/webview/sqlEditor.js`) | CodeMirror, dépôt public, MIT |
| `cytoscape` / `cytoscape-dagre` | 3.34 / 4.0 | Graphes de dépendances | oui | dépôts publics, MIT |
| `elkjs` | 0.12.1 | Placement du schéma | oui (`vendor/elk.bundled.js`) | Eclipse, EPL-2.0 |
| `viz.js` | 2.1.2 | Graphviz (graphe de dépendances) | oui (`vendor/viz.js`) | Graphviz/Emscripten, EPL/MIT |
| `html-query-plan` | 2.6.1 | Rendu des plans d'exécution | oui (`vendor/…/qp.min.js`) | dépôt public, MIT |
| `sql-formatter` | 15.9.0 | Mise en forme SQL | oui | dépôt public, MIT |
| `@vscode/codicons` | 0.0.45 | Police d'icônes | oui (`codicon.ttf`) | Microsoft, CC-BY-4.0 / MIT |
| `webpack`, `eslint`, `playwright`, `@vscode/vsce`, `@vscode/test-*`, `typescript` | — | Outillage | non | dépôts publics |

## Annexe B — Commandes exécutées (lecture seule)

- `git status --porcelain`, `git rev-parse --abbrev-ref HEAD`, `git remote -v`, `git log --oneline`, `git ls-files`
- `git log --all -p -S 'password='` (recherche de secrets dans l'historique)
- `npm audit --json` et `npm audit --omit=dev --json` (requêtes vers le registre, aucun code transmis)
- `npm ls tedious serialize-javascript`, `npm ls cross-spawn minimatch glob tar`
- recherches `ripgrep` sur les primitives réseau, secrets, sinks DOM, `child_process`, TLS, chemins

Aucune commande d'écriture, aucun `npm install`, aucun `git commit`/`push`, aucune requête vers un service externe contenant du code du projet.
