# Audit de bugs — SQL Wayfarer 0.99.28

> **Mise à jour du 13/12/2026 : les 70 constats sont corrigés** — les 37 High et Medium
> d'abord (section « Les corrections »), puis les 33 Low (section « Les corrections Low »).
> L'audit a été refait sur l'arbre de travail après les corrections : `npm run lint` est vert,
> 1 689 tests unitaires, 1 776 tests sous VS Code, 280 tests *live* contre le SQL Server local
> et 83 tests e2e passent.

**Commit audité** : `573fe37` (Release 0.99.28), branche `main`, arbre de travail propre
**Date** : 2026-12-13
**Périmètre** : `extension.js`, `panels/` (dont les 21 handlers), `database/` (hors `database/generated/`), `storage/`, `webview/`, `scripts/`, configuration de build et d'empaquetage
**Mode** : lecture seule — aucun fichier du dépôt modifié (le seul fichier non suivi, `AUDIT_SECURITE.md`, provient d'une autre session)

> Ce rapport est le pendant de `REVIEW.md`, qui couvre la version 0.11.3. Les constats S1–S8 / F1–F24
> de ce document-là sont tous corrigés ; les points ci-dessous sont **nouveaux**.

---

## Verdict

| Sévérité | Nombre | Nature |
|---|---|---|
| Critical | 0 | — |
| **High** | **14** | crash de l'UI, contenu faux affiché ou **appliqué** à l'utilisateur, perte de saisie, garde-fou de sécurité contourné, migration interrompue |
| **Medium** | **23** | mauvais index affiché, erreurs perdues, courses entre requêtes, état d'onglet perdu, outillage de build cassé |
| **Low** | **33** | tri incohérent, texte d'interface trompeur, fuites mineures, hygiène de l'empaquetage |
| **Total** | **70** | |

Aucun des constats ci-dessous n'est couvert par la suite de tests existante : les suites sont vertes
(1 524 tests unitaires, 280 tests *live* contre le SQL Server local, 83 tests e2e) et laissent
pourtant passer tous ces défauts.

**Les 14 défauts High, en une phrase chacun**

1. Un schéma nommé `constructor` ou `__proto__` fait **planter** la liste d'objets de l'Explorer (`webview/explorerObjectList.js:443`).
2. « Top 10 » produit un **SQL à trois parties** quand le nom de l'objet contient un point (`webview/explorerObjectList.js:16-24`).
3. Taper `constructor.` ou `__proto__.` lève une **TypeError non rattrapée** dans l'autocomplétion, qui garde la liste de suggestions précédente (`webview/sqlAutocomplete.js:662`).
4. Un script contenant `USE constructor;` **tue l'autocomplétion** de ce script (`webview/sqlAutocomplete.js:197`).
5. L'arbre de dépendances est **tronqué au premier nœud** dont le nom diffère de la clé canonique (casse ou préfixe de base) (`database/DependencyService.js:635`).
6. Le registre des builds d'index est indexé **par le nom de la base seule** : l'index du serveur A est renvoyé au serveur B (`database/IndexServices.js:83`).
7. Les écritures à travers une **CTE sont perdues** : la table est classée « lecture », aucun trigger ne part (`database/ColumnLineageVisitor.js:287-293`).
8. Un **alias réemployé en sous-requête** écrase l'alias externe : le footprint déclare écrite la mauvaise table (`database/sqlParseHelpers.js:107-108`).
9. L'export de comparaison écrit `CREATE SCHEMA [nom]` **sans doubler le `]`** : fichier cassé + injection latente (`database/compareExport.js:40`).
10. Un `ALTER COLUMN` sur une colonne de clé est classé **« safe »** puis refusé par le serveur : la migration s'arrête au milieu (`database/schemaDiff.js:117-120`).
11. Une apostrophe **dans un identifiant** neutralise l'analyseur de risque : un `DROP TABLE` part **sans confirmation** (`database/QueryRiskAnalyzer.js:28-42`).
12. Un résultat de comparaison arrivé **après un changement de base** est affiché, puis **appliqué** à la base sélectionnée (`webview/compareManager.js:465-480`).
13. L'onglet passe en « sauvegardé » avec le contenu **vif** au lieu du contenu réellement écrit : la saisie récente est perdue sans avertissement (`webview/queryFileManager.js:722-734`).
14. L'onglet « Comments » demande et **modifie** un autre objet que celui sélectionné, quand il est hors schéma `dbo` (`webview/detailsTabManager.js:41-50`).

---

## Méthode et preuves

- **8 revues approfondies parallèles**, chacune sur un périmètre disjoint et sans recouvrement, avec pour consigne explicite de ne signaler que des défauts concrets, de les vérifier contre le code d'appel et les tests, et de ne pas toucher aux fichiers.
- **Contrôles automatiques exécutés par l'auditeur** : `npm run test:unit` (1 524 passing), `npm run test:e2e` (83 passing, Chromium, pages réelles), `npx mocha test/live*.test.js` avec un login SQL temporaire sur l'instance locale `MSSQLSERVER` (280 passing), `npx eslint` sur le périmètre du projet (exit 0), `npx vsce ls` (contenu réellement publié).
- **Contre-vérification** : chaque constat High et Medium a été relu sur la source, et plusieurs ont été reproduits par exécution (page webview réelle en Chromium, index réellement construit sur le serveur local, script de migration réellement appliqué sur une base jetable).
- **Base temporaire** : le login SQL `sw_audit` et les bases jetables ont été supprimés après coup.

---

# Constats High

### H1 — Un schéma nommé comme un membre de `Object.prototype` fait planter la liste d'objets

- **Fichier** : `webview/explorerObjectList.js:443` (appelé depuis `webview/explorerObjectList.js:321`)
- **Déclencheur** : une base contenant un schéma nommé `constructor`, `__proto__`, `toString`, `valueOf` ou `hasOwnProperty` (`CREATE SCHEMA [constructor]` est parfaitement légal, vérifié sur le serveur local). `_groupObjectsBySchema` utilise un objet littéral `{}` comme dictionnaire : `if (!grouped[schema])` est faux pour ces clés (héritées de `Object.prototype`), donc `grouped[schema].push(obj)` lève.
- **Impact** : exception non rattrapée dans le gestionnaire de messages. Toute la liste d'objets est perdue (pas même le message « No objects found », la liste ayant été vidée avant le throw), les filtres restent désactivés et l'onglet reste sur « Loading objects… ». Reproduit en Chromium : `grouped[schema].push is not a function`, 0 `.object-item`, 0 `.schema-header`.
- **Correction** : indexer par schéma dans une `Map` (ou `Object.create(null)`) au lieu d'un objet littéral.

### H2 — « Top 10 » : un nom d'objet contenant un point produit un SQL à trois parties

- **Fichier** : `webview/explorerObjectList.js:16-24`
- **Déclencheur** : un objet dont le nom contient un point (`CREATE TABLE [my.table]` est légal). `qualified_name` vaut alors `dbo.my.table`, et le code fait `.split('.')` puis `[...]` sur **chaque** partie → `[dbo].[my].[table]`, que SQL Server lit comme *base*.*schéma*.*objet*.
- **Impact** : requête invalide (« Invalid object name 'dbo.my.table' », reproduit sur le serveur local) ou lecture d'un objet homonyme d'une base portant le nom du schéma. Le message `SELECT TOP 10 * FROM [dbo].[my].[table]` part bien vers l'extension. Le côté hôte traite déjà ce cas (`database/parseObjectName.js`, `test/parseObjectName.test.js` : « an object name containing a dot is kept whole ») ; le correctif n'a jamais été répercuté côté webview.
- **Correction** : bracketer le schéma et le nom séparément (`[schema].[nom]`) à partir de `obj.schema_name` / `obj.object_name`, sans redécouper la qualified name.

### H3 — Taper `constructor.` ou `__proto__.` lève une TypeError non rattrapée

- **Fichier** : `webview/sqlAutocomplete.js:662` (et `:721`, appelé depuis `_dottedItems` `:1392` ← `compute` `:848`)
- **Déclencheur** : l'utilisateur tape un mot suivi d'un point dont la forme minuscule est `constructor` ou `__proto__` (un alias ou une base portant ce nom, ou le mot saisi par inadvertance). `aliases` est un objet littéral `{}` : `aliases['constructor']` et `aliases['__proto__']` renvoient le membre hérité au lieu de `undefined`, et `.replace()` est appelé dessus.
- **Preuve** (page webview réelle, pile complète) : `TypeError: (aliases[baseLower] || base).replace is not a function` à `buildSuggestions (webview/sqlAutocomplete.js:662:59)` ← `_dottedItems` ← `compute`.
- **Impact** : l'exception est levée depuis le gestionnaire `input` de l'éditeur : la liste de suggestions n'est plus recalculée, le menu conserve la liste **de la frappe précédente** (sans rapport) et l'utilisateur peut accepter une insertion incorrecte. Le `retrigger` échoue de même, donc les listes « schéma. » / « base. » ne s'affichent plus.
- **Correction** : remplacer les objets littéraux utilisés comme tables de hachage par `new Map()` (ou `Object.create(null)`), et/ou tester `Object.prototype.hasOwnProperty.call(aliases, baseLower)`.

### H4 — `USE <base>;` où la base s'appelle `constructor` ou `__proto__` casse l'autocomplétion

- **Fichier** : `webview/sqlAutocomplete.js:197` (lecture du cache) → `:874` (`_visibleObjects`)
- **Déclencheur** : le script contient `USE constructor;`. `this.objectsCache` est un objet littéral ; `this.objectsCache['constructor']` renvoie la fonction `Object` et `['__proto__']` renvoie `Object.prototype` — tous deux *truthy*. `compute` conclut que la liste d'objets de cette base est déjà chargée.
- **Preuve** (page réelle) : `TypeError: objects.filter is not a function` à `_visibleObjects (webview/sqlAutocomplete.js:874:32)` ; `USE constructor;` puis `SELECT * FROM ` → **5 exceptions non rattrapées**, une par frappe.
- **Impact** : dès que le `USE` est exécuté, l'autocomplétion est entièrement morte dans ce script.
- **Correction** : même correctif que H3 — `this.objectsCache` doit être une `Map` (idem `columnsCache` / `paramsCache`).

### H5 — L'arbre de dépendances s'arrête au premier nœud dont le nom diffère de la clé canonique

- **Fichier** : `database/DependencyService.js:616-648` (lookup fautif ligne **635**) ; origine `database/IndexServices.js:873-877` et `1158-1163`
- **Déclencheur** : un module écrit la table avec une casse différente du catalogue (`FROM DBO.orders` alors que le catalogue dit `dbo.Orders`) ou avec le préfixe de base (`FROM MyDb.dbo.Orders`). Le DMV rapporte le nom **tel qu'écrit dans le source** ; l'index le stocke tel quel, alors que `index.objects` est indexé par le nom canonique. La lecture `index.objects[objName.replace(/[\[\]]/g,'')]` est **sensible à la casse et au préfixe de base**.
- **Preuve** (index réel construit sur le serveur local) : `dep of vCase -> ["DBO.orders"]` (casse du source), `dep of uspSelfQual -> ["sqlwf_audit_x.dbo.Orders"]` (préfixe de base) ; l'arbre correspondant montre ces nœuds comme des feuilles sans dépendances.
- **Impact** : l'onglet « Dependency tree » ne montre qu'un seul niveau ; l'étiquette et la cible du clic sont une clé inexistante de l'index. `getDependencies` n'est pas touché (il normalise via `lowerIndex`) : c'est l'incohérence entre les deux lecteurs qui est le défaut.
- **Correction** : résoudre le nom du nœud contre l'index sans tenir compte de la casse et en retirant le préfixe de base, au lieu d'un accès direct par clé.

### H6 — Le registre des builds est indexé par le nom de la base seule : le build d'un serveur fuite vers l'autre

- **Fichier** : `database/IndexServices.js:83` (`this._builds = new Map()`), `91-93`, `131-141` (`peekIndex`), `314-330` (`getIndex`), `367-380` (`forceReindex`)
- **Déclencheur** : un build est en cours sur le serveur A pour la base `Db` ; l'utilisateur change de serveur dans l'Explorer (le serveur B a aussi une base `Db`).
- **Preuve** (deux serveurs, un build bloqué) : `peekIndex returned index.server=serverA currentServer=serverB objects=["dbo.Orders"]` ; `file on disk for serverB exists: false`.
- **Impact** : `peekIndex('Db')` renvoie **l'index du serveur A** pour le serveur B (l'Explorer affiche les objets d'un autre serveur) ; `getIndex('Db')` sur B **rejoint** le build de A et renvoie son index ; `requestCancel('Db')` annule le build du mauvais serveur.
- **Correction** : keyed le registre `_builds` par `(server, database)`, comme le chemin de cache le fait déjà.

### H7 — Les écritures à travers une CTE perdent l'écriture au niveau table

- **Fichier** : `database/ColumnLineageVisitor.js:287-293` (`_resolveQualifier` renvoie `null` pour un nom de CTE) · `:364-424` (`visitUpdate_statement`, `visitInsert_statement`, `visitDelete_statement`) · `:454-494` (`visitMerge_statement`)
- **Déclencheur** : un DML dont la cible est une CTE — `WITH c AS (SELECT id, qty FROM dbo.OrderLines) DELETE FROM c;` (idem `UPDATE c SET …`, `INSERT INTO c …`, `MERGE c …`).
- **Preuve** (exécution du vrai code, footprint simulé de bout en bout avec les triggers du jeu de test live) : `DELETE via CTE -> tables = [dbo.OrderLines:read]`, `triggers fired = []` ; `UPDATE direct -> tables = [dbo.OrderLines:write, dbo.AuditUpd:write]`.
- **Impact** : (a) pour un `DELETE`/`INSERT` via CTE, l'écriture est **invisible** : table classée « read », aucun trigger ne part, et les tables réellement écrites par ces triggers **manquent du footprint** ; (b) pour un `UPDATE` via CTE, `tableWriteOps` est vide → les triggers `AFTER INSERT` **et** `AFTER UPDATE` partent, donc des tables non écrites apparaissent dans le footprint ; (c) pour un `MERGE` via CTE, l'alias de la cible n'est pas enregistré → fausse « unresolved ref ».
- **Correction** : résoudre un nom de CTE vers les tables de son corps et en déduire la cible d'écriture ; à défaut, ne pas laisser `tableWrites` vide quand une écriture de colonne est détectée sur une cible de CTE.

### H8 — Un alias réutilisé dans une sous-requête écrase l'alias externe : l'écriture part sur la mauvaise table

- **Fichier** : `database/sqlParseHelpers.js:107-108` (`scope.aliases.set`, une seule entrée par nom d'alias) · `database/ColumnLineageVisitor.js:287-293` (`_resolveQualifier` lit ce map plat) · `database/sqlParseHelpers.js:100-113`
- **Déclencheur** : `UPDATE o SET total = 1 FROM dbo.Orders o WHERE o.id IN (SELECT o.order_id FROM dbo.OrderLines o)` — l'alias `o` de la sous-requête remplace l'alias `o` de l'`UPDATE`.
- **Preuve** : `analyzeDefinition` → `writes: ["dbo.orderlines"]` (au lieu de `dbo.orders`) ; `columnRefs['dbo.orderlines'].total.write = true`, `columnRefs['dbo.orders'].total.write = false`. Le cas lecture seule est faux aussi (`o.total` attribué à `dbo.orderlines`, `dbo.orders` disparaît de la lineage).
- **Impact** : le footprint déclare **écrit** `dbo.OrderLines` au lieu de `dbo.Orders` : les triggers de la mauvaise table partent, ceux de la vraie table non.
- **Correction** : empiler les scopes d'alias (du plus interne au plus externe), comme le fait déjà `JoinGraphVisitor._conditionRefs` (`database/JoinGraphVisitor.js:205-212`).

### H9 — Un nom de schéma est écrit dans `CREATE SCHEMA [...]` sans doubler le `]`

- **Fichier** : `database/compareExport.js:40` (fonction `sideText`)
- **Déclencheur** : un schéma dont le nom contient `]` (`CREATE SCHEMA [a]b]` est autorisé par SQL Server) existe dans l'une des deux bases comparées et le changement est sélectionné à l'export. Le nom est interpolé tel quel : `CREATE SCHEMA [${change.name}];`, sans passer par `bracketIdentifier`.
- **Impact** : le fichier exporté (`reference/schema/<nom>.sql`) **n'est pas du T-SQL valide** et ne peut pas être exécuté (vérifié sur SQL Server 2022 : *Msg 156 « Incorrect syntax near the keyword 'DROP' »*). La valeur venant de la base peut porter une instruction arbitraire ; **atténuation vérifiée** : exécuté en un seul lot, SQL Server refuse le lot (`CREATE SCHEMA` doit être seul dans le lot) et l'instruction injectée **ne s'exécute pas** — elle le ferait si le fichier était découpé instruction par instruction. Le chemin `migrationScript.js` traite le même cas correctement (`sql.createSchema`), ce qui confirme que l'export est le chemin oublié.
- **Correction** : remplacer l'interpolation par `bracketIdentifier(change.name)`.

### H10 — Un `ALTER COLUMN` qui change le type d'une colonne de clé est classé « safe », mais refusé par le serveur

- **Fichier** : `database/schemaDiff.js:117-120` (classement du risque) · `database/migrationScript.js:139-143` (SQL produit) · `:408-421` (étape)
- **Déclencheur** : une colonne qui fait partie de la `PRIMARY KEY` ou d'une contrainte `UNIQUE` change de type (ex. `id int` → `id bigint`), ou un index l'utilise. `typeChangeRisk` classe l'élargissement en `SAFE`.
- **Preuve** (contrôle de bout en bout du code de l'extension sur une base scratch) : `ops: [{"op":"alterColumn","changes":["type"],"risk":"safe"}]`, `steps: 1, warnings: [], skipped: []`, puis `errors: [{batch: 3, line: 9, message: "ALTER TABLE ALTER COLUMN id failed because one or more objects access this column."}]`, `ran/total: 3/4`. Même erreur reproduite pour une `UNIQUE` et pour un index non clusterisé (Msg 5074 / 4922).
- **Impact** : le diff affiche « safe », aucun avertissement ; le script ne contient que l'`ALTER COLUMN`, sans déposer la clé/index qui en dépend. `applyScript` s'arrête à la première erreur : **toutes les étapes suivantes (clés, index, checks, FK, code) ne sont jamais appliquées** et la base cible reste à moitié migrée.
- **Correction** : déposer les clés et index dépendants avant l'`ALTER COLUMN` (phases `DROP_KEY` / `DROP_INDEX` déjà existantes) et les recréer après, ou classer ce changement `caution` et le dire explicitement.

### H11 — L'analyseur de risque laisse passer un `DROP` lorsqu'un identifiant contient une apostrophe

- **Fichier** : `database/QueryRiskAnalyzer.js:28-42` (branche `'` de `stripCommentsAndStrings`)
- **Déclencheur** : `SELECT [don't] FROM dbo.T; DROP TABLE dbo.T;` — l'apostrophe de l'identifiant entre crochets (ou entre guillemets) est prise pour le début d'une chaîne littérale, et **tout ce qui suit est neutralisé**.
- **Preuve** : `analyze("SELECT [don't] FROM dbo.t; DROP TABLE dbo.t;")` → `[]`, alors que `analyze('DROP TABLE dbo.t;')` → `["DROP TABLE dbo.t"]` ; le cas contrôle `SELECT 1 FROM dbo.T WHERE c = 'x'; DROP TABLE dbo.T;` est bien détecté.
- **Impact** : le `DROP TABLE` est exécuté **sans confirmation**, en mode normal comme en mode `production` — précisément le rôle de garde du module.
- **Correction** : neutraliser les identifiants entre crochets (et entre guillemets) avant de chercher les littéraux de chaîne.

### H12 — Un résultat de comparaison qui ne concerne plus la base sélectionnée est affiché, puis servi au Script / Apply / Export

- **Fichier** : `webview/compareManager.js:465-480` (`onResult`) et `:321-337`
- **Déclencheur** : une comparaison est lancée pour la base `Sales`, puis l'utilisateur change la base du Comparateur **pendant** l'analyse (`onSourceChanged()` ne remet qu'à zéro l'état local, n'annule pas la requête). La réponse tardive `compareResult` arrive : `onResult()` ne vérifie ni `message.database` ni `message.reference` et accepte le message tel quel.
- **Impact** : le Comparateur affiche le diff de `Sales` alors que son sélecteur indique `Archive` ; `choice()` → `pickedIds()` lit `this.result`, donc **Script to editor**, **Export zip** et **Apply** portent les changements de `Sales`. Reproduit : source `Archive`, en-tête `S1 → Sales`, ligne `dbo.SalesOnly`, pied `1 of 1 selected`. Le même trou existe pour la référence (`compareManager.js:96-100` n'efface pas `this.result`).
- **Correction** : rejeter `onResult` dont `message.database !== this.database` ou dont la référence n'est plus celle sélectionnée, et effacer `this.result` au changement de référence.

### H13 — Le contenu « enregistré » est pris dans l'onglet vivant : les modifications écrites pendant l'enregistrement sont déclarées sauvegardées

- **Fichier** : `webview/queryFileManager.js:722-734` (`onSqlFileSaved`) et `:736-757` (`onSqlFileSavedAs`)
- **Déclencheur** : `saveActiveTab()` envoie `content` et mémorise `tab.content` ; pendant que l'hôte écrit le fichier, l'utilisateur continue de taper → `onEditorInput()` → `persistDraftsNow()` (debounce 1 500 ms) met `tab.content` à jour ; la réponse `sqlFileSaved` arrive alors et fait `tab.savedContent = tab.content` — **le contenu vivant**, pas celui réellement écrit.
- **Impact** : l'onglet passe en « sauvegardé » alors que le disque contient l'ancienne version ; le bouton Save se désactive, le point d'état passe à `saved`, et la fermeture de l'onglet n'a **aucun** avertissement : la saisie récente est perdue. Reproduit : `content sent to disk = "SELECT 2"`, puis `tab after the answer = {"savedContent":"SELECT 3","content":"SELECT 3"}`, `Save button disabled = true`.
- **Correction** : mémoriser le contenu effectivement envoyé (par onglet, en attendant la réponse) ou faire renvoyer ce contenu par l'hôte, au lieu de relire `tab.content`.

### H14 — L'onglet « Comments » demande et **modifie** un autre objet que celui sélectionné (schéma perdu)

- **Fichier** : `webview/detailsTabManager.js:41-50` (le cas `comments` de `switchDetailsTab`)
- **Déclencheur** : un objet hors schéma `dbo` est sélectionné (ex. `sales.Orders`), puis l'utilisateur clique « Comments ». `switchDetailsTab` passe `appState.selectedObject.name` (le nom nu, `"Orders"`) alors que les onglets `code` et `tree` passent `objectNameForBackend` (le nom qualifié). Côté hôte, `parseObjectName('Orders')` retombe sur le schéma `dbo`.
- **Impact** : le panneau affiche les commentaires de `dbo.Orders` — un autre objet — et surtout `editTableDescription()` / `editColumnDescription()` envoient `tableName: this.currentObject` (le nom nu) : **l'extension décrit `dbo.Orders` pendant que l'utilisateur croit éditer `sales.Orders`**. Reproduit : `messages sent = [{c:'getTableExtendedProperties', n:'Orders'}]` alors que l'onglet Code envoie `sales.Orders`.
- **Correction** : passer le nom qualifié (`objectNameForBackend`) à `loadCommentsForObject`, comme le fait `explorerManager._refreshActiveDetailsTab` (`explorerManager.js:412-414`).

---

# Constats Medium

| # | Fichier | Constat | Impact en une phrase |
|---|---|---|---|
| **M1** | `webview/explorerManager.js:308-330` + `webview/explorerDetails.js:18-25` | Changement de base : les détails tardifs de l'ancienne base écrasent le panneau (`appState.selectedObject` et `_currentDetailsDatabase` ne sont pas remis à zéro) | Le panneau « Structure » affiche la table d'une **autre base** que celle sélectionnée (reproduit en Chromium) |
| **M2** | `webview/connectionStatus.js:103-106` + `webview/main.js:533-536` | Les erreurs envoyées par l'hôte après la connexion sont écrites dans un overlay **retiré du DOM** | Échec silencieux : l'Explorer reste sur « Loading objects… » sans message ni action possible |
| **M3** | `panels/SqlWayfarerPanel.js:109` + `panels/panelState.js:16-44` | `PanelStateStore` est instancié **par panneau** alors que l'état est partagé : la file d'attente est une variable d'instance | Deux onglets qui persistent en même temps : l'entrée de l'un est **perdue silencieusement** (reproduit : `{"serverB":…}` au lieu de `{"serverA":…,"serverB":…}`) |
| **M4** | `database/connectionIdentity.js:11-20` | L'identité de connexion n'est pas normalisée (`port: ''` ≠ `port: '1433'`, `.` ≠ `localhost`) | Deux onglets et deux pools pour la même cible ; l'historique de requêtes se scinde |
| **M5** | `database/connectionImport.js:81-84` | `sameTarget` compare le port brut et ignore le login | L'import crée un doublon de connexion, ou annonce « déjà enregistré » pour un login différent |
| **M6** | `webview/sqlContext.js:553-560` | `CREATE OR ALTER TABLE #t (...)` : le second jeton attendu est `table` | La table temporaire est invisible : **plus aucune suggestion** dans ce script |
| **M7** | `database/IndexServices.js:1264-1266,1276-1278,1318-1345` | `_pathSegment` n'est pas injectif (`Sales Data` et `Sales_Data` → même fichier) et `_loadIndex` ne vérifie ni `data.database` ni `data.server` | Le second build **écrase** le cache du premier ; l'Explorer montre les objets de l'autre base, sans message |
| **M8** | `database/IndexServices.js:293-305,1135-1146` | Une référence non liée **sans schéma** est promue en dépendance, alors que la voie de réparation exige un nom qualifié | L'index affirme une dépendance fausse **et** le vrai trou (table manquante) n'est pas signalé |
| **M9** | `database/IndexServices.js:1196-1222` | L'usage des colonnes ne matche pas les références qui nomment leur base (`MyDb.dbo.Orders`) | Le panneau « column usage » **omet** les objets qui référencent la table ainsi |
| **M10** | `database/IndexServices.js:1318-1345` | L'écriture de la réparation est dans le `try` : si elle échoue, `_loadIndex` renvoie `null` | Un cache valide est déclaré « non construit » → l'extension demande une **reconstruction complète** (minutes sur une base legacy) |
| **M11** | `database/sqlBatches.js:60-100` | Le tokeniseur ne gère pas les identifiants entre **guillemets doubles** (`"…"`) | `SELECT "it's" FROM t` + `GO` : le `GO` n'est plus un séparateur → *Msg 102 « Incorrect syntax near 'GO' »*, le script ne s'exécute plus |
| **M12** | `database/parseObjectName.js:17-54` | La séparation se fait sur le **premier** point : un schéma nommé `my.schema` rend le nom qualifié ambigu | **Tout objet de ce schéma devient injoignable** (détails, script, commentaires, lineage) |
| **M13** | `database/migrationScript.js:269,319-323` | `orderModules` n'est appelé qu'**à l'intérieur** de chaque `kind` | Une vue qui lit une fonction table échoue (*Msg 208*) et **la migration s'arrête** |
| **M14** | `database/schemaCatalog.js:86-98` + `database/migrationScript.js:332-341` | Un trigger DDL (`parent` nul) est sauté par la génération de script | L'activation d'un trigger DDL est annoncée dans la comparaison mais **jamais appliquée** — et rien ne le dit |
| **M15** | `database/dataScript.js:63-68` + `database/migrationApply.js:58-64` | `SET IDENTITY_INSERT ON` et `OFF` sont dans deux lots distincts ; le `OFF` n'est pas dans le nettoyage | `IDENTITY_INSERT` reste ON sur la **connexion du pool** : le script de données suivant échoue (*Msg 8107*) |
| **M16** | `database/dataDiff.js:160-175` | La passe de hachage ramène **toutes** les lignes dans l'hôte d'extension | Gel ou OOM de VS Code sur une table de plusieurs millions de lignes |
| **M17** | `database/ColumnLineageVisitor.js:466-467` | Le type d'écriture d'un `MERGE` est cherché par **sous-chaîne** dans tout le texte | `THEN UPDATE SET note = 'theninsert'` → la cible passe pour une cible `INSERT`ée → un trigger `AFTER INSERT` part à tort |
| **M18** | `database/WriteFootprintService.js:50-60,71-81` | Les deux lectures SQL vers la base externe ne sont pas isolées (l'index, lui, l'est) | Une base externe illisible fait échouer **tout** le footprint, y compris la partie locale calculable |
| **M19** | `.vscodeignore` | `.worktrees/**` n'est pas exclu | **363 des 438 fichiers** du VSIX publié sont une copie de worktree du dépôt (sources, tests, `node_modules`) |
| **M20** | `eslint.config.mjs:4` | `.worktrees/**` n'est pas dans les `ignores` d'eslint | `npm run lint` scanne le VS Code téléchargé dans le worktree : **timeout (>10 min)**, des milliers d'erreurs sur du code tiers — le garde-fou de lint est inutilisable |
| **M21** | `webview/footprintManager.js:428-436` (+ `:256-269`) | Une réponse tardive de footprint remplace le graphe de l'objet **ouvert** (`onResult` n'accepte pas l'objet demandé) | Le titre dit « Table footprint — dbo.Second » mais le graphe montre `dbo.First` : l'utilisateur analyse la mauvaise procédure |
| **M22** | `webview/footprintManager.js:622-640` (+ `:612-620`) | La documentation d'un objet précédent est fusionnée dans le doc de l'objet courant | L'onglet **Tables** du footprint de `dbo.Second` affiche la doc de `dbo.First.T` |
| **M23** | `webview/dataCompareManager.js` (`onResult`) | Le résultat n'est filtré que par la base, pas par la **référence** | Le diff affiché (et le script MERGE/DELETE, l'export, l'Apply) porte sur l'ancienne référence |

---

# Constats Low

### Webview

| # | Fichier | Constat |
|---|---|---|
| L1 | `webview/objectsTabManager.js:599-614` | `onIndexingCompleted` ne compare pas `database` à `this.currentDatabase` (contrairement à `onIndexStatus`) : la pastille affiche « Index up to date » pour une base **sans** index |
| L2 | `webview/explorerObjectList.js:323` vs `:449-455` | Les en-têtes de schéma sont triés par `Object.keys().sort()` (UTF-16), les objets par `localeCompare` : les deux listes n'ont pas le même ordre |
| L3 | `webview/sidebarConnections.js:186-200` | Un groupe parent plié **sans** connexion directe n'est plus rendu : ses sous-groupes sont masqués par `isHiddenByAncestor()` et plus aucun en-tête ne permet de les déplier |
| L4 | `webview/filterManager.js:141-162` | `visibleBySchema` est un objet littéral : un schéma `constructor` affiche `function Object() { [native code] }1 of 15` (latent : masqué par H1) |
| L5 | `webview/footprintManager.js:1393-1394` | `fkByCol` est un objet littéral indexé par un nom de **colonne** venant de la base : une colonne `constructor` perd sa vraie clé étrangère, n'est plus listée, et reçoit à tort l'icône 🔗 (confirmé par deux audits indépendants) |
| L32 | `webview/footprintManager.js:1196-1200` + `webview/explorerManager.js:239-244` | « Reveal in Explorer » ne fait rien sur une table d'une autre base (`allObjects` ne contient que la base courante) | L'action de menu est **silencieusement sans effet** sur les tables externes |
| L33 | `webview/compareManager.js` (`onFailed`), `webview/dataCompareManager.js` (`onProgress`, `onFailed`) | Les messages d'échec et de progression ne sont pas filtrés par la base | La note affiche « Comparing dbo.Customers… » pour une autre base |

### Couche hôte

| # | Fichier | Constat |
|---|---|---|
| L6 | `panels/handlers/QueryFileHandlers.js:231-243` | « Save As… » n'applique pas `applyEol` : un fichier CRLF est réécrit en LF (le message `saveSqlFileAs` ne transporte pas `eol`) |
| L7 | `panels/SqlWayfarerPanel.js:269-273,341-351,507-515` | `_pendingTabRestore` n'est remis à zéro que sur `databasesLoaded` : si la lecture des bases échoue, l'onglet choisi n'est **plus jamais mémorisé** pour la session |
| L8 | `panels/handlers/QueryHandlers.js:486-499` | Le `finally` qui rallume `SHOWPLAN_XML` écrase l'erreur SQL déjà collectée ; le `ON` est hors du `try` alors que la session est épinglée pour la vie de l'onglet → une connexion survivant à un `OFF` raté reste **en mode plan-only** |
| L9 | `panels/handlers/DatabaseHandlers.js:151-163` | `handleGetObjectDetails` fait trois lectures **séquentielles** là où `handleGetTableDetails` fait un `Promise.all` : le panneau s'affiche trois fois plus tard |
| L10 | `panels/SnippetSidebarProvider.js:92-126` | Le `switch` des handlers est dans un callback `async` **sans `try/catch`** : rejet de promesse non géré dans l'hôte d'extension, l'action « ne fait rien » |
| L11 | `panels/handlers/ConnectionHandlers.js:53-63` | `setLastConnectionName` est dans le même `try` que la connexion : son échec affiche « Failed to connect » alors que la connexion est vivante |
| L12 | `panels/handlers/IndexHandlers.js:189-196` | Le minuteur de « Retry » n'est ni gardé ni annulé : il survit à la fermeture du panneau et relance un build sur un service déjà disposé |

### Base de données

| # | Fichier | Constat |
|---|---|---|
| L13 | `database/ConnectionManager.js:166-176,297-312` | Pendant la fermeture du pool, `_activeConnection` pointe encore vers le pool fermé : une requête partie à cet instant échoue, et `isConnectionLostMessage` ne reconnaît pas `Connection is closing` |
| L14 | `database/DatabaseService.js:414-443` | `getObjectDefinition` avale **toutes** les erreurs : la perte de connexion n'est jamais signalée → **pas de barre « Reconnect »** |
| L15 | `database/ConnectionManager.js:262-266` | `resetPoolContext` peut attendre sans limite une connexion du pool (`tarn` n'a pas de délai par défaut) |
| L16 | `database/SspiPool.js:106-120` | `child.stdout` n'a pas d'écouteur `error` (contrairement à `stderr` et `stdin`) — durcissement, non reproduit |
| L17 | `database/IndexServices.js:1268-1273,1285-1315` | La migration de l'ancien layout peut installer l'index d'une base sur une autre (serveur `A_B` + base `C` vs serveur `A` + base `B_C`) |
| L18 | `database/sqlParseHelpers.js:30-36` | `cleanTableKey` supprime les guillemets doubles **et** le guillemet intérieur : la clé du parseur ne correspond plus à celle de l'index pour un nom contenant `"` |
| L19 | `database/compareExport.js:22,60` | Deux objets exportés dont les noms ne diffèrent que par un caractère interdit obtiennent le **même nom d'entrée** dans le zip → l'un écrase l'autre |
| L20 | `database/sqlBatches.js:43` | `GO 0` exécute le lot **une fois** (`Math.max(1, …)`) alors que `sqlcmd` le saute : le lot que l'utilisateur a désactivé est exécuté |
| L21 | `database/dataDiff.js:160-175` | Le hachage compare octet par octet alors que la collation compare **sans tenir compte de la casse** : des lignes `modified` annoncées à tort |
| L22 | `database/dataDiff.js:154-158,240` (+ `webview/dataCompareManager.js:870-871`) | `changedColumns` peut être vide pour une ligne différente (datetime2(7), decimal(38,x)) : le détail affiché est vide |
| L23 | `database/dataExport.js:14`, `database/compareExport.js:24` | Le nom d'objet est écrit tel quel dans le CSV : un nom commençant par `=`, `+`, `-` ou `@` est **évalué comme formule** par Excel |
| L24 | `database/QueryRiskAnalyzer.js:282` | `ALTER TABLE … DROP CONSTRAINT` n'est pas signalé (le script de migration en produit lui-même) |
| L25 | `database/migrationScript.js:364-372`, `database/compareExport.js:65-68` | Le script exporté ne contient aucun `USE` : ouvert dans SSMS, il s'applique à la **mauvaise base** |
| L26 | `database/RiskVisitor.js:16-29` | L'alias de la cible n'est pas résolu : le risque affiché nomme `t` au lieu de `dbo.Task` |
| L27 | `database/JoinGraphVisitor.js:160-188` | Une auto-jointure ne produit **aucune arête** dans le join graph |
| L28 | `database/ColumnLineageVisitor.js:254-261`, `database/WriteFootprintService.js:589` | Les tables temporaires et variables de table sont signalées comme « unresolved refs » |
| L29 | `database/DataDictionaryService.js:740-750,858-860` | Deux schémas au même slug (`My Schema` / `My-Schema`) → un schéma **disparaît** de l'export complet, sans avertissement |
| L30 | `database/WriteFootprintService.js:103-140,689` | Au-delà de 8 bases externes, les suivantes sont abandonnées **sans aucun signal** (ni `missing`, ni `truncated`) |
| L31 | `.vscodeignore` | `table-footprint.jpg` (capture d'écran à la racine) et `.vscode-test.live.mjs` sont publiés dans le VSIX |

---

# Thématiques transversales

**1. Un objet littéral utilisé comme table de hachage (famille de 5 défauts — H1, H3, H4, L4, L5).**
C'est le thème le plus rentable du dépôt : `database/` utilise massivement `Object.create(null)` et `Map`, mais le webview est resté sur `{}`. Toute clé qui vaut `constructor`, `__proto__`, `toString`, `valueOf` ou `hasOwnProperty` — donc tout nom d'objet, de schéma ou de colonne venant de la base — passe à travers le prototype. Le correctif est transversal : passer ces tables en `Map` (ou `Object.create(null)`) et ajouter un test de garde qui vérifie le comportement pour une clé `constructor`.

**2. Les noms d'objets « exotiques » (8 défauts — H2, H5, H9, M7, M11, M12, L18, L20).**
Un point, un `]`, un guillemet double, un apostrophe ou un `GO 0` dans un nom ou un script : le webview, le parseur de lots, `parseObjectName` et l'export ne les traitent pas de la même façon. Le côté hôte sait déjà faire (`parseObjectName`, `bracketIdentifier`, `database/sqlIdentifier.js`) ; les chemins webview et export n'ont pas suivi.

**3. La casse et le préfixe de base (3 défauts — H5, M8, M9).**
Le DMV rapporte les noms **tels qu'écrits dans le source** ; l'index est indexé par le nom **canonique** du catalogue. Trois lecteurs ne normalisent pas de la même façon : l'arbre (sensible à la casse), `getDependencies` (insensible), l'usage des colonnes (sans préfixe). C'est le même bug à trois endroits.

**4. Des identifiants leaking entre serveurs / entre bases (3 défauts — H6, M7, L17).**
L'index est indexé par `(server, database)` sur disque, mais le registre des builds ne l'est que par `database`, et le segment de chemin n'est pas injectif. Un index peut donc être servi, ou écrasé, par un autre.

**5. L'outillage de développement (2 défauts — M19, M20).**
La présence d'un worktree git dans le dossier du projet suffit à **casser le lint** et à **polluer le VSIX publié**. Deux lignes d'ignore règlent le problème ; en l'état, `npm run lint` n'est plus exécutable en moins de dix minutes.

**6. Les réponses tardives ne sont pas filtrées (6 défauts — H12, M1, M21, M22, M23, L33).**
Six chemins distincts acceptent une réponse qui ne correspond plus à l'état courant : un diff de l'autre base est affiché **et appliqué**, un footprint porte sur l'ancien objet, une doc est fusionnée dans le mauvais objet, un progress d'une autre base s'affiche. C'est le thème le plus répandu après les clés de prototype : partout où un message asynchrone arrive, la garde « est-ce encore l'objet demandé ? » manque. Le correctif générique : horodater ou identifier la demande (le pattern `requestId` existe déjà dans `getRelationshipsAmong`) et rejeter la réponse si elle ne correspond pas.

---

# Zones vérifiées, aucun défaut trouvé

- **XSS / injection HTML** : tous les points d'injection du webview ont été énumérés un par un ; `escapeHtml` est défini dans chaque classe qui l'utilise (`test/webviewEscape.test.js`) et appliqué aux noms d'objets, colonnes, définitions, dépendances, filtres et messages d'erreur. `swIcon` / `swObjectIcon` ne réinjectent jamais leur argument. `miniXml.js` ne fait aucune expansion XXE.
- **Injection SQL** : tous les noms viennent de paramètres (`@schema`, `@objectName`, `@pattern`) ou de listes blanches ; `bracketIdentifier` / `escapeLiteral` sont les seuls chemins de quoting — à l'exception de **H9**.
- **Secrets** : les mots de passe vivent dans le `SecretStorage`, ne sont jamais renvoyés au webview, ni journalisés, ni écrits dans la configuration persistée.
- **CSP et isolation des pages** : `default-src 'none'`, aucune ressource distante, `localResourceRoots` restreint à `extensionUri`, aucun script inline.
- **Cycle de vie du panneau** : `dispose()` désenregistre le panneau, annule les builds, libère la source de schéma, le vérificateur de syntaxe, les connexions cibles, la session de requête (rollback + `release()`) et le pool ; `post()` et `_handleMessage` sont protégés par `_disposed`.
- **Protocole webview ↔ hôte** : `test/webviewProtocol.test.js` couvre l'aller-retour ; un balayage plus large (messages à clé `command` non première, commandes dynamiques) ne révèle aucun type orphelin.
- **Transactions** : session épinglée par onglet, `@@TRANCOUNT` reporté, commit/rollback explicites, question modale à la fermeture — validés par les tests *live*.
- **Pools `mssql`** : un pool par manager, `release()` de la connexion exacte, `close()` attendu, pas de double libération, reconnexion sérialisée.
- **Le préfixe `USE [db];`** ne décale pas les `recordsets` — vérifié en direct sur le pilote (y compris quand un `SELECT` échoue dans un `TRY/CATCH`).
- **Migration** : gardes idempotentes (`COL_LENGTH` vérifié serveur), ordonnancement des phases, `orderModules` (cycles, chaînes de dépendances), arrêts à la première erreur avec numéro de lot et de ligne, retour à `master` et libération de la connexion.
- **Autocomplétion** : le fuzz sur chaque position du caret et chaque réglage est vert ; `partialStart` / `replaceStart` / `caretBack` corrects ; les 16 réglages `sqlwayfarer.autocomplete.*` sont tous consommés ; pas de boucle infinie ni de backtracking catastrophique.
- **Grille de résultats** : colonnes dupliquées correctement mappées (`id`, `id (2)`), `NULL`/décimaux/dates/`time(n)`/`bigint` conformes, limite de rendu à 2 000 lignes, tri et filtre dans le bon ordre.
- **Analyse du plan d'exécution** : `NodeId`/`StatementId` correspondent aux attributs produits par `html-query-plan` ; la synchronisation « Top Operations → diagramme » est correcte.
- **Empaquetage** : `helper/SqlWayfarerSspi.exe` (10/12/2026) est **plus récent** que sa source `SqlWayfarerSspi.cs` (07/11/2026) ; `npm run package` reconstruit le helper avant d'emballer.

---

# Limites de l'audit

- Les suites *live* qui exigent le module `vscode` (`liveQueryHandlers`, `liveMigration`, `liveFootprint`, `liveSnapshotCompare`) n'ont pas pu tourner hors de l'hôte d'extension : elles n'ont pas été vérifiées.
- Le chemin d'authentification Windows / SSPI n'a pas été validé contre un vrai helper en conditions réelles.
- `database/generated/` (parser ANTLR) est hors périmètre, comme lors de l'audit précédent.
- Azure SQL et SQL Server Container n'ont pas été testés (instance locale SQL Server 2022 uniquement).
- L16 (`child.stdout`) est une hypothèse de durcissement, non reproduite.
- Une partie des constats Medium/Low repose sur une lecture ligne à ligne du chemin d'exécution, sans exécution (ils sont signalés comme tels dans les rapports d'origine).


---

# Les corrections

Les 37 constats High et Medium ont été corrigés, chacun couvert par un test qui échoue avant le
correctif et passe après. Répartition du travail : 8 lots de fichiers disjoints, puis une passe
de revue et de vérification globale.

| Lot | Périmètre | Constats |
|---|---|---|
| Webview — Explorer et éditeur | `webview/explorerObjectList.js`, `sqlAutocomplete.js`, `explorerManager.js`, `explorerDetails.js`, `connectionStatus.js`, `main.js`, `sqlContext.js` | H1, H2, H3, H4, M1, M2, M6 |
| Webview — outils | `webview/compareManager.js`, `queryFileManager.js`, `detailsTabManager.js`, `footprintManager.js`, `dataCompareManager.js` | H12, H13, H14, M21, M22, M23 |
| Index et dépendances | `database/IndexServices.js`, `database/DependencyService.js` | H5, H6, M7, M8, M9, M10 |
| Lineage, empreinte, parsing | `database/ColumnLineageVisitor.js`, `sqlParseHelpers.js`, `WriteFootprintService.js`, `sqlBatches.js`, `parseObjectName.js` | H7, H8, M11, M12, M17, M18 |
| Migration et schéma | `database/compareExport.js`, `schemaDiff.js`, `migrationScript.js`, `schemaCatalog.js`, `dataScript.js`, `migrationApply.js`, `dataDiff.js`, `QueryRiskAnalyzer.js` | H9, H10, H11, M13, M14, M15, M16 |
| Connexion et panneau | `database/connectionIdentity.js`, `connectionImport.js`, `panels/panelState.js`, `PanelRegistry.js`, `SqlWayfarerPanel.js`, `connectionLauncher.js`, `handlers/ConnectionHandlers.js` | M3, M4, M5 |
| Outillage | `.vscodeignore`, `eslint.config.mjs` | M19, M20 |
| Prolongement | `database/DatabaseService.js`, `CommentsService.js` | M12 (les appelants) |

## Ce que chaque correction change

- **H1, H3, H4, L4, L5** — les tables de hachage du webview passent de `{}` à `Map` ou
  `Object.create(null)` : un nom qui vaut `constructor` ou `__proto__` est une clé comme une autre.
- **H2** — « Top 10 » brackète le schéma et le nom séparément, au lieu de redécouper la qualified name.
- **H5, M8, M9** — les noms sont résolus sans tenir compte de la casse et sans le préfixe de base,
  et une référence non liée sans schéma reste « non liée » : les deux chemins (construction et
  réparation) sont d'accord.
- **H6, M7, L17** — le registre des builds et le fichier de cache sont indexés par
  `(serveur, base)`, le segment de chemin est injectif, et un cache qui appartient à une autre base
  n'est pas lu.
- **H7, H8, M17** — les écritures à travers une CTE sont attribuées aux tables du corps de la CTE,
  les alias sont empilés par niveau de requête, et le type d'écriture d'un `MERGE` vient de son
  arbre et non d'une recherche de sous-chaîne.
- **H9, H11** — `CREATE SCHEMA` utilise `bracketIdentifier`, et l'analyseur de risque neutralise
  les identifiants entre crochets et entre guillemets avant de chercher les littéraux.
- **H10** — une clé, un index ou une clé étrangère qui utilise la colonne dont le type change est
  déposé avant l'`ALTER COLUMN` et recréé après ; le script ne s'arrête plus au milieu.
- **H12, H13, H14, M21, M22, M23, M1** — chaque réponse tardienne est comparée à ce qui est
  réellement affiché : la base, la référence, l'objet ou le contenu envoyé.
- **H13** — l'onglet passe en « sauvegardé » avec le contenu **envoyé**, pas avec celui que
  l'éditeur holds à l'instant de la réponse.
- **M2** — les erreurs arrivant après la connexion sont écrites sur le bandeau, qui reste dans la
  page, et non sur l'overlay retiré du DOM.
- **M3** — la file d'écriture de l'état du panneau appartient à l'état (une seule file par
  `workspaceState`), et non à chaque instance du magasin : deux onglets ne perdent plus une entrée.
- **M4, M5** — l'identité de connexion est normalisée (le port par défaut, l'adresse locale), et
  la cible d'un import tient compte du login. La clé des données stockées (historique, brouillons)
  n'a pas changé : rien n'est perdu.
- **M6** — `CREATE [OR ALTER] TABLE #t` définit bien une table temporaire.
- **M10** — l'écriture de la réparation est isolée : un index lisible reste lu même si l'écriture
  échoue.
- **M11** — le découpage en lots tokenise les identifiants entre guillemets doubles.
- **M12** — le nom qualified est coupé comme le serveur le lit, grâce aux schémas de la base que
  l'extension connaît (les appels transmettent la liste des schémas).
- **M13** — les modules sont ordonnés par ce qu'ils lisent, y compris entre les genres : une vue
  qui lit une fonction table est créée après elle, sans changer l'ordre habituel.
- **M14** — un trigger DDL dont l'état change est **dit** (dans `skipped`), plus jamais ignoré.
- **M15** — le `SET IDENTITY_INSERT OFF` est rendu à la connexion du pool quand le script échoue.
- **M16** — le hachage est plafonné : une table de plus de 200 000 lignes n'est pas lue ligne à ligne,
  et elle est dite « non comparée » plutôt que comparée à zéro.
- **M19, M20** — `.worktrees/**` est exclu du lint et du paquet publié.

## Les corrections Low

Les 33 constats Low sont corrigés eux aussi, par lots de fichiers disjoints.

| Lot | Périmètre | Constats |
|---|---|---|
| Webview — liste, filtre, connexions | `webview/objectsTabManager.js`, `explorerObjectList.js`, `sidebarConnections.js`, `filterManager.js` | L1, L2, L3, L4 |
| Webview — footprint et comparaison | `webview/footprintManager.js`, `explorerManager.js`, `compareManager.js`, `dataCompareManager.js` | L5, L22 (webview), L32, L33 |
| Hôte — fichiers, requête, panneau | `panels/handlers/QueryFileHandlers.js`, `SqlWayfarerPanel.js`, `handlers/QueryHandlers.js`, `handlers/DatabaseHandlers.js` | L6, L7, L8, L9 |
| Hôte — sidebar, connexion, index | `panels/SnippetSidebarProvider.js`, `handlers/ConnectionHandlers.js`, `handlers/IndexHandlers.js` | L10, L11, L12 |
| Base — connexion, index, parsing | `database/ConnectionManager.js`, `DatabaseService.js`, `SspiPool.js`, `IndexServices.js`, `sqlParseHelpers.js`, `sqlBatches.js`, `connectionLoss.js` | L13, L14, L15, L16, L17, L18, L20 |
| Base — export, diff, migration | `database/compareExport.js`, `dataExport.js`, `dataDiff.js`, `migrationScript.js` | L19, L21, L22, L23, L25 |
| Base — risque, lineage, dictionnaire | `database/QueryRiskAnalyzer.js`, `RiskVisitor.js`, `JoinGraphVisitor.js`, `ColumnLineageVisitor.js`, `WriteFootprintService.js`, `DataDictionaryService.js` | L24, L26, L27, L28, L29, L30 |
| Outillage | `.vscodeignore` | L31 |

### Ce que chaque correction change (Low)

- **L1** — la pastille d'index n'est plus affichée pour une base qui n'est pas celle de l'écran.
- **L2** — les en-têtes de schéma et les objets sont triés de la même façon.
- **L3** — un groupe plié garde son en-tête : il peut être déplié.
- **L4, L5** — `visibleBySchema` et `fkByCol` sont des `Map` : un schéma ou une colonne qui
  s'appelle `constructor` est une clé comme une autre.
- **L6** — « Save As… » transporte les fins de ligne de l'onglet : une copie d'un fichier CRLF
  reste un fichier CRLF.
- **L7** — l'onglet choisi est mémorisé même si la lecture des bases échoue.
- **L8** — le `ON` et le `OFF` du mode plan sont dans le `try` : l'erreur SQL n'est plus
  écrasée, le mode plan est toujours remis, et une connexion dont l'état de session est
  inconnu est remise en état (ou fermée) avant de retourner au pool.
- **L9** — les trois lectures d'un objet sont parallèles.
- **L10** — une action de la sidebar qui échoue est dite et journalisée, plus jamais silencieuse.
- **L11** — l'échec de l'enregistrement du nom de connexion n'abandonne pas la connexion.
- **L12** — le minuteur de « Retry » est gardé et annulé à la fermeture du panneau.
- **L13** — pendant la fermeture du pool, `_activeConnection` ne désigne plus le pool fermé, et
  « Connection is closing » est reconnu comme une perte de connexion.
- **L14** — `getObjectDefinition` ne swallows plus les erreurs de connexion : la barre
  « Reconnect » apparaît.
- **L15** — la réinitialisation du contexte du pool est bornée dans le temps.
- **L16** — `child.stdout` a un gestionnaire `error`.
- **L17** — la migration de l'ancien layout n'installe plus l'index d'une base sur une autre :
  le contenu du fichier est vérifié avant qu'il soit déplacé.
- **L18** — `cleanTableKey` ne retire que les guillemets délimiteurs : le guillemet échappé à
  l'intérieur d'un identifiant reste dans la clé.
- **L19** — deux objets dont les noms ne diffèrent que par un caractère interdit ont deux
  entrées de zip différentes : aucun fichier n'écrase l'autre.
- **L20** — un lot `GO 0` (ou un compte négatif) n'est pas exécuté, comme `sqlcmd` le fait.
- **L21** — le hachage suit la collation de la colonne : deux valeurs qui ne diffèrent que par
  la casse ne sont plus annoncées comme modifiées.
- **L22** — les colonnes qui ne changent que dans la précision perdue (`datetime2(7)`,
  `decimal(38,x)`) sont nommées : le détail de la ligne n'est plus vide.
- **L23** — un nom qui commence par `=`, `+`, `-` ou `@` est écrit avec une apostrophe dans
  le CSV : un tableur ne l'évalue pas comme une formule.
- **L24** — `ALTER TABLE … DROP CONSTRAINT` est signalé.
- **L25** — le script **exporté** commence par `USE [base];` : ouvert dans SSMS, il s'applique à la
  base attendue. Le script que l'extension applique elle-même ne change pas de base : il
  s'applique là où l'utilisateur l'a demandé (c'est ce que la suite *live* a vérifié).
- **L26** — l'alias de la cible d'un `UPDATE`/`DELETE` est résolu : le risque nomme
  `dbo.Task`, pas `t`.
- **L27** — une auto-jointure produit une arête dans le join graph.
- **L28** — une table temporaire ou une variable de table n'est plus signalée comme une
  référence non résolue ; l'écriture d'une table temporaire créée par le script reste suivie.
- **L29** — deux schémas dont le slug est le même ont deux pages : aucun schéma ne disparaît
  de l'export.
- **L30** — les bases externes que la limite de 8 laisse de côté sont nommées, au lieu d'être
  abandonnées sans un mot.
- **L31** — `table-footprint.jpg`, `.vscode-test.live.mjs` et les rapports d'audit ne sont
  plus publiés dans le VSIX.

## Les tests ajoutés

| Fichier | Ce qu'il couvre |
|---|---|
| `test/audit-webviewExplorer.test.js` | H1, H2, H3, H4, M1, M2, M6 |
| `test/audit-webviewTools.test.js` | H12, H13, H14, M21, M22, M23 |
| `test/audit-indexServices.test.js` | H5, H6, M7, M8, M9, M10 |
| `test/audit-lineageFootprint.test.js` | H7, H8, M11, M12, M17, M18 |
| `test/audit-migration.test.js` | H10, M13, M14, M15, M16 |
| `test/audit-riskExport.test.js` | H9, H11 |
| `test/audit-connection.test.js` | M3, M4, M5 |
| `test/audit-low-webviewList.test.js` | L1, L2, L3, L4 |
| `test/audit-low-footprintCompare.test.js` | L5, L22 (webview), L32, L33 |
| `test/audit-low-hostQuery.test.js` | L6, L7, L8, L9 |
| `test/audit-low-hostSide.test.js` | L10, L11, L12 |
| `test/audit-low-connectionParse.test.js` | L13, L14, L15, L16, L17, L18, L20 |
| `test/audit-low-exportDiff.test.js` | L19, L21, L22, L23, L25 |
| `test/audit-low-riskLineage.test.js` | L24, L26, L27, L28, L29, L30 |

## Ce qui reste ouvert

- **M12** : la correction est complète pour `DatabaseService` et `CommentsService` ; un autre appelant
  qui reconstruirait `schema + '.' + nom` devrait transmettre la liste des schémas de la même façon.
- **M16** : une table de plus de 200 000 lignes n'est pas comparée ligne à ligne (le seuil est dans
  `database/dataDiff.js`, `MAX_HASH_ROWS_PER_TABLE`).
- **H10** : déposer une clé primaire qu'une clé étrangère d'une autre table utilise échoue encore à
  la première tentative ; le script le dit dans ses avertissements.
- **L20** : le webview compte les lots sans connaître `GO 0` : pour un script qui en
  contient, la numérotation des lots affichée dans l'éditeur peut différer d'un du découpage
  de l'hôte. Le lot, lui, n'est pas exécuté — comme le veut `sqlcmd`.
- **L21** : la collation qui décide est celle du côté courant (l'index de la référence peut
  differ) ; le rapport entre les deux est celui de la base comparée.
- **L30** : la limite de 8 bases externes reste une limite : les bases au-delà sont nommées,
  mais leur contenu n'est pas suivi.
- Les suites *live* qui exigent le module `vscode` n'ont pas pu tourner hors de l'hôte d'extension.

---

## Reproductibilité

```powershell
# tests unitaires, e2e et live
npm run test:unit
npm run build; npm run test:e2e
$env:SQLWAYFARER_TEST_SQL = '{"server":"localhost","user":"…","password":"…","database":"master","options":{"trustServerCertificate":true,"encrypt":false}}'
npx mocha --ui tdd "test/live*.test.js" --ignore "test/liveQueryHandlers.test.js"

# lint (M20 corrigé : .worktrees est exclu de l'analyse, exit 0)
npm run lint
npx eslint extension.js panels database storage webview webview-build scripts test --max-warnings=0

# contenu réellement publié
npx vsce ls --no-dependencies
```
