# AGENTS.md — Zimbra EML Downloader

Guide pour les agents IA (et les humains) qui modifient ce dépôt. Le
[`README.md`](README.md) décrit l'usage ; ce fichier décrit **comment ça
marche et ce qu'il ne faut pas casser**.

## Rôle en une phrase

Extension Firefox MV3 qui ajoute « Télécharger en .eml / .vcf / .ics » aux
menus de **Zimbra Classic Web Client** et récupère l'élément brut par l'API
REST de Zimbra (`/home/<compte>/?id=…`), avec la session de l'utilisateur,
uniquement sur les domaines qu'il a autorisés.

Pourquoi cette API : `/home/<compte>/?id=<id>` est la route REST native du
serveur de boîtes aux lettres ; elle renvoie le message brut, sans archive ni
conversion.

## Fichiers

| Fichier             | Contexte d'exécution              | Responsabilité |
|---------------------|-----------------------------------|----------------|
| `manifest.json`     | —                                 | MV3, id gecko, Firefox ≥ 128, permissions `downloads` `notifications` `scripting`, hôtes **optionnels** `https://*/*`. Pas d'`icons`. |
| `background.js`     | Background (event page)           | Enregistre les content scripts sur les origines autorisées ; **revalide** les demandes ; télécharge, contrôle le contenu, nomme et écrit le fichier ; notifie les erreurs. Seul à faire ses propres requêtes et à écrire sur disque. |
| `page_hook.js`      | Page, monde `MAIN` (JS de Zimbra) | S'accroche aux objets Zimbra (`Zm*`, `Ajx*`) pour ajouter l'entrée de menu et lire la sélection. Aucune requête propre. |
| `content_script.js` | Content script, monde `ISOLATED`  | Relais : écoute le `CustomEvent`, vérifie la forme, transmet au background. |
| `popup.html/js`     | Popup de l'action                 | Autoriser (`permissions.request`) / lister / révoquer des domaines ; mode d'emploi. |
| `zimbra-eml-downloader-<v>.zip` | —                     | Paquet **publié sur AMO** de la version courante, figé (voir Publication). Il embarque le README de sa date. Anciens paquets conservés hors dépôt. |

## Flux d'un téléchargement

```
Utilisateur ouvre un menu Zimbra
  └─ page_hook.js : ensureMenuItem() ajoute/active l'entrée ZEML_DOWNLOAD, adapte le libellé
Clic
  └─ page_hook.js : onDownload → collectTargets(ctrl) → [{kind, id, part}]
       conv → ses msgIds (conv.load de Zimbra si non chargée), dédoublonnage, ≤ 200
       compte = appCtxt.getActiveAccount().name
       document.dispatchEvent(CustomEvent "zeml-download-request", detail = JSON string {account, items})
       barre d'état : « Téléchargement en cours… »
  └─ content_script.js : parseRequest() → browser.runtime.sendMessage({type:"zeml-download", …})
  └─ background.js : handleDownloadRequest()
       origine = sender.url ; non HTTPS ou non autorisée → abandon SILENCIEUX
       validation compte / ids / part / kind / ≤ 200 → un invalide = lot entier refusé (notification)
       pour chaque élément, séquentiellement : downloadItem()
         fetch(URL REST, credentials:"include")
         refus si !ok, si HTML ou URL finale hors /home/ (session expirée)
         refus si contenu ≠ format attendu (KINDS[kind].check)
         nom = préfixe + titre lu dans le fichier (Subject RFC 2047 / FN / SUMMARY du 1er VEVENT)
         downloads.download(blob URL, saveAs:false) ; blob révoquée après 30 s
       une notification regroupée seulement en cas d'échec
```

URLs REST (`buildDownloadUrl`) :

| kind      | URL                                      | Contrôle de contenu         |
|-----------|------------------------------------------|-----------------------------|
| `msg`     | `/home/<compte>/?id=<id>[&part=<n>]`     | 1ʳᵉ ligne = en-tête RFC 822 |
| `contact` | `/home/<compte>/?fmt=vcf&list=<id>`      | `BEGIN:VCARD`               |
| `appt`    | `/home/<compte>/?fmt=ics&list=<id>`      | `BEGIN:VCALENDAR`           |

## Points d'accroche Zimbra (`page_hook.js`)

1. **Menu Actions** de la barre d'outils : remplace
   `ZmBaseController.prototype._actionsButtonListener` (tous les contrôleurs).
   Entrée insérée sous `ZmOperation.SHOW_ORIG` si présente, sinon en fin.
2. **Clic droit de la liste des mails** : remplace
   `ZmAppCtxt.prototype.notifyZimlets`, filtre l'événement
   `onMailActionMenuResetOperations` (`args = [ctrl, menu]`), émis par
   `ZmMailListController` juste avant d'afficher le menu. Notre code doit
   rester **avant** l'appel à l'original : celui-ci peut sortir tôt.
3. **Clic droit Contacts / Calendrier** : remplace
   `ZmPopupMenu.prototype.popup`, uniquement si le contrôleur courant est
   `isZmContactListController` / `isZmCalViewController` et que le menu est
   son `_actionMenu`.

Installation différée : sondage toutes les 500 ms (240 essais, 2 min) jusqu'à
ce que les classes `REQUIRED` existent, sinon abandon silencieux (page non
Zimbra ou client non Classic) ; garde `window.__zemlHookInstalled`.

Sources des ids : comme « Montrer l'original » (`msg.id`, `msg.partId` pour un
`.eml` joint ouvert) ; une conversation donne ses `conv.msgIds`. Un id négatif
(`-123`) = conversation à un seul message → `123`. Pour un mail/une
conversation, l'entrée est toujours active ; pour contact/rendez-vous, grisée
si l'id n'est pas numérique (GAL, partage).

## Invariants — à respecter dans toute modification

1. **Ne jamais casser Zimbra** : chaque fonction remplacée appelle *toujours*
   l'originale (`orig.apply(this, arguments)`), notre code étant dans un
   `try/catch` placé avant.
2. **La page n'est pas de confiance** : tout ce qui vient de `page_hook.js`
   est revalidé dans `background.js` (`isValidAccount`, `isValidZimbraId`
   `^\d{1,12}$`, `isValidPartNumber`, `Object.hasOwn(KINDS, kind)`,
   `part` seulement pour `msg`, ≤ `MAX_ITEMS`). La validation du content
   script n'est qu'un premier filtre.
3. **Aucune requête vers une origine non autorisée** : origine prise dans
   `sender.url` (jamais dans le message), HTTPS, `permissions.contains`.
4. **Rien sur disque sans contrôle du contenu** (`KINDS[kind].check`) et sans
   détection de page de connexion (`looksLikeLoginRedirect`).
5. **Noms de fichiers via `sanitizeForFilename`** uniquement.
6. **Accès opt-in** : jamais de `host_permissions` obligatoires ; les content
   scripts sont enregistrés dynamiquement (`syncContentScripts`, sérialisé,
   rejoué au démarrage et à chaque octroi/révocation ; il désenregistre aussi
   l'ancien script v4 `zimbra-eml-cs`). Document principal seulement,
   `document_idle`, `persistAcrossSessions`.
7. `page_hook.js` ne fait **aucune requête propre** (seul `conv.load` de
   Zimbra peut en déclencher une) ; seul `background.js` télécharge.
8. Constantes à garder alignées entre fichiers : événement
   `zeml-download-request`, type de message `zeml-download`,
   `MAX_ITEMS = 200` (×3), kinds `msg|contact|appt`.
9. **L'id gecko `{f8d7fa8b-665e-470d-b448-4f9ea0e85bdf}` est définitif** :
   le changer crée une autre extension pour AMO et pour les utilisateurs.

## Modifier sans se tromper

- **Nouveau type d'élément** : `page_hook.js` (`itemKind`, `isDownloadable`,
  `collectTargets`, `LABELS`) + liste des kinds dans `content_script.js` +
  `background.js` (`KINDS`, `buildDownloadUrl`, règle `part` réservée à
  `msg`) + mode d'emploi de `popup.html` + `description` du manifest + README.
- **Nouveau menu** : un point d'accroche dans `install()` qui appelle
  `ensureMenuItem(menu, ctrl)` puis l'original.
- **Textes affichés** : en dur, en français, dans `page_hook.js` (menus,
  barre d'état), `background.js` (notifications), `popup.html/js`. Pas
  d'i18n (`_locales`) pour l'instant.

## Vérification (pas de tests automatisés)

Ni tests ni lint. Avant de livrer, au minimum :

```sh
for f in *.js; do node --check "$f"; done
python3 -m json.tool manifest.json >/dev/null
```

Puis, en chargement temporaire (`about:debugging`) sur un vrai Zimbra
Classic : mail seul, conversation multiple, `.eml` joint ouvert, contact,
rendez-vous, sélection mixte (libellé « .eml »), session expirée (notifie,
n'écrit rien), domaine révoqué (sans rechargement : clic sans effet ; après
rechargement : entrée absente).

## Publication (AMO)

Règle : **un zip publié sur AMO est figé.** Ne jamais reconstruire le zip
d'une version déjà publiée, même pour un changement de
documentation : tout nouveau paquet = nouvelle version. Une modification de
la seule documentation n'impose pas de nouveau paquet ; elle part dans le
prochain.

1. Incrémenter `version` dans `manifest.json` ; mettre à jour « Version
   actuelle » du README.
2. Reconstruire le zip (commande dans le README ; fichiers à la racine),
   retirer l'ancien zip du dépôt (le conserver hors dépôt).
3. Soumettre sur addons.mozilla.org : « On this site » (publique) ou « On
   your own » (signature seule). Notes au relecteur : permissions d'hôte
   optionnelles uniquement, validation stricte des données de la page,
   contrôle du contenu avant écriture.

## Historique

- **5.1.1** : aucun changement de comportement ; documentation réécrite
  (README, AGENTS.md) et commentaires du code mis à jour.
- **5.1** : `.vcf` et `.ics`, contrôle de contenu par format, libellé selon
  le type.
- **5.0** : entrée intégrée aux menus Zimbra (`page_hook.js`). Retirés : le
  téléchargement automatique sur « Montrer l'original » (il interceptait
  l'ouverture des pièces jointes), le menu contextuel du navigateur, la
  permission `menus`, la requête `fmt=json`.
- **4.x** : modèle opt-in (permissions d'hôte optionnelles, popup).
- **3.x** : passage MV3 ; permissions larges abandonnées ensuite.

## Contexte

- Langue du projet (code, commentaires, UI, docs) : **français**.
- Commentaires `[SEC]` = contrôles de sécurité : ne pas les retirer sans
  raison écrite.
- Pistes ouvertes (hors dépôt, `../../tasks.md`) : Android, i18n, intégration de l'autorisation du domaine dans
  la page Zimbra.
