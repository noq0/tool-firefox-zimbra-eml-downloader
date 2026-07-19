# Zimbra EML Downloader

Extension Firefox (Manifest V3) qui télécharge un email en `.eml`
depuis le Zimbra Classic Web Client, en un seul clic natif :
**clic droit sur un mail → "Montrer l'original" → le fichier se
télécharge, l'onglet se referme.**

Le nom de fichier inclut l'ID du message et le sujet, sanitisé pour
Windows/macOS/Linux : `zimbra-mail-<id>-<sujet>.eml`.

> Ce README décrit l'état **v4.1**. L'historique des versions
> antérieures est conservé en fin de document, à titre de changelog
> uniquement — **les instructions qui y figurent ne s'appliquent plus**.

---

## Installation

### Depuis un zip (chargement temporaire, développement)
1. `about:debugging#/runtime/this-firefox` → **Charger un module
   complémentaire temporaire** → sélectionner `manifest.json`.

### Première configuration (obligatoire)
À l'installation, l'extension n'a accès à **aucun** site.
1. Cliquer sur l'icône de la barre d'outils → la popup de configuration
   s'ouvre.
2. Saisir votre domaine Zimbra (ex. `webmail.mondomaine.fr`) →
   **Autoriser**.
3. Confirmer dans la boîte de dialogue **native de Firefox** — l'octroi
   n'est effectif que par cette confirmation-là.

L'autorisation est persistante et révocable à tout moment (bouton ✕
dans la popup, ou `about:addons`). HTTPS uniquement : les instances
Zimbra en HTTP simple ne sont pas prises en charge (choix délibéré, la
session transporterait le cookie d'authentification en clair).

## Usage

1. Dans Zimbra, clic droit sur un mail → **Montrer l'original**
   (fonctionnalité native Zimbra).
2. Un onglet s'ouvre sur la source brute → le téléchargement démarre
   automatiquement et l'onglet se referme seul.

En secours, un menu clic droit "Télécharger en .eml" existe, mais
**uniquement sur la page "Montrer l'original" elle-même** — voir
"Le mur" ci-dessous pour la raison structurelle.

## Architecture

| Fichier             | Rôle                                                                 |
|---------------------|----------------------------------------------------------------------|
| `manifest.json`     | MV3, 4 permissions d'API, host permissions **optionnelles** uniquement |
| `background.js`     | Event page : auto-download, menu contextuel, garde-fous de sécurité  |
| `content_script.js` | Résolution de l'ID de message au clic droit (enregistré dynamiquement) |
| `popup.html/js`     | Centre de configuration : octroi/révocation des domaines             |

Points de conception notables :
- **Content script enregistré dynamiquement**
  (`scripting.registerContentScripts`) sur les seules origines
  accordées, resynchronisé à chaque octroi/révocation et au démarrage.
  Il n'est pas déclaré dans le manifeste — impossible avec des host
  permissions optionnelles.
- **Téléchargement en deux temps** : le background fait lui-même le
  `fetch`, inspecte la réponse, puis passe les octets validés à
  `downloads.download` via une blob URL. Aucune écriture disque sans
  vérification préalable du contenu.
- **Event page MV3** : le background s'endort et se réveille. Les états
  en mémoire (`alreadyDownloaded`, `pendingId`) sont volatils par
  conception — le dédoublonnage est *best-effort* (pire cas : un
  re-téléchargement), et le cycle du menu contextuel tient dans une
  seule interaction. `menus.removeAll()` avant `menus.create` rend
  l'initialisation idempotente au réveil.

## Modèle de sécurité

### Modèle de permissions
- 4 permissions d'API : `downloads`, `notifications`, `menus`,
  `scripting`.
- **Zéro accès host par défaut.** `optional_host_permissions:
  https://*/*` n'accorde rien : chaque origine passe par la demande
  explicite de l'utilisateur et la confirmation native de Firefox.
- Pas de permission `tabs` : sur les origines non accordées, `tab.url`
  arrive `undefined` dans `tabs.onUpdated` et le code l'ignore. Sur les
  origines accordées, la host permission expose déjà l'URL — `tabs`
  n'apporterait qu'une visibilité superflue sur la navigation.

### Défense en profondeur du téléchargement
Chaîne de verrous, dans l'ordre d'exécution :
1. **Pré-filtre d'URL** (`isShowOriginalUrl`) : HTTPS + chemin
   `/service/home/~/` + `id` strictement numérique. Déclencheur, pas
   défense — n'importe quel site peut imiter cette forme.
2. **Origine accordée** (`isGrantedOrigin`) : vérifiée par l'appelant
   *et* re-vérifiée dans `downloadEml()` — tout code futur hérite du
   verrou. Une URL parfaitement imitée sur un domaine non autorisé ne
   déclenche rien.
3. **Validation de l'`id`** (`/^\d{1,12}$/`) aux trois points d'entrée :
   URL de l'onglet, message du content script, garde-fou central de
   `downloadEml()`. Ferme l'injection de paramètres (`id=1%26fmt=zip`)
   et la traversée de chemin dans le nom de fichier.
4. **Détection de session expirée** : Content-Type `text/html` ou URL
   finale hors du chemin REST → refus (sinon on écrirait la page de
   login dans un `.eml`).
5. **Vérification du contenu réel** (`looksLikeRfc822`) : les en-têtes
   HTTP sont déclaratifs, seuls les octets font foi. Le fichier doit
   commencer par un en-tête RFC 5322 (`Nom-D-En-Tete: valeur`), sinon
   refus d'écrire sur disque. Un attaquant peut servir du texte imitant
   ce format, mais le résultat est un `.eml` texte inerte — aucun
   binaire déguisé possible.

### Entrées non fiables, sanitisées
- **Sujet du mail** (donnée externe) → nom de fichier : caractères
  interdits Windows, noms de périphériques réservés (CON, NUL…),
  point/espace final, troncature par code point (pas de paire de
  substitution coupée), retrait des caractères bidirectionnels
  (RLO/LRO — camouflage classique d'extension) et largeur zéro.
- **Domaine saisi dans la popup** : validé par un motif de nom d'hôte
  strict avant insertion dans le pattern d'origine — rejette userinfo,
  ports, chemins, wildcards, caractères de contrôle.
- **Réponse JSON du serveur** : parcours récursif borné (profondeur 6).

### Popup et messages
- Popup : `textContent` uniquement, aucun `innerHTML`/`eval` — zéro XSS.
- `runtime.onMessage` n'est joignable que depuis les propres scripts de
  l'extension (pages web exclues par conception de l'API) ; l'`id`
  remonté par le content script est néanmoins revalidé côté background,
  comme toute donnée ayant transité par une page.
- CSP par défaut de Manifest V3, aucune ressource distante.

### Limites assumées
- La blob URL est révoquée après 30 s ; si l'event page se suspend
  avant, la révocation n'a lieu qu'à la mort de la page. Fuite bornée,
  auto-résolue, sans impact.
- Le dédoublonnage de l'auto-download est best-effort (état volatil
  d'event page) — pire cas : un re-téléchargement du même fichier.

## Le mur : pourquoi pas d'entrée dans le menu contextuel *de Zimbra*

Sur la liste des mails, Zimbra intercepte l'événement `contextmenu` et
appelle `preventDefault()` pour afficher son propre menu
(`class="ActionMenu"`). Le menu natif de Firefox n'apparaît donc jamais
à cet endroit — et toute entrée ajoutée via `browser.menus` avec lui.
**Ce n'est pas un problème de sélecteur, c'est structurel.**

Obtenir une vraie entrée "Télécharger en .eml" *dans* le menu de Zimbra
exigerait de :
1. Observer l'apparition du menu via `MutationObserver`.
2. Y injecter une entrée jumelle de "Montrer l'original".
3. Résoudre l'ID du message sélectionné en lisant l'état interne de
   l'application (`appCtxt`, sélection de `ZmActionMenu`) — donc
   injecter un `<script>` dans le contexte JS de la page, hors du monde
   isolé du content script, sans API stable garantie par Zimbra.

C'est faisable (c'est ce que fait un zimlet officiel, mais "de
l'intérieur"), fragile aux mises à jour serveur, et rendu inutile par
l'auto-download : un seul clic natif Zimbra suffit déjà.

## Publication AMO — checklist

1. **ID gecko définitif** : remplacer
   `zimbra-eml-downloader@example.org` dans `manifest.json` par un
   identifiant qui vous appartient (`nom@votre-domaine` ou un UUID).
   ⚠️ Il est définitif et lie toutes les futures versions — c'est la
   seule édition de fichier requise avant soumission.
2. *(Optionnel mais recommandé)* Ajouter une clé `icons` (48/96 px) et
   `action.default_icon` — sans elles, Firefox affiche la pièce de
   puzzle générique dans la barre d'outils et sur la fiche AMO.
3. Zipper le **contenu** du dossier (fichiers à la racine du zip, pas le
   dossier lui-même).
4. Soumettre sur https://addons.mozilla.org/developers/ ("On this site"
   pour une publication publique, "On your own" pour une signature hors
   store).
5. Notes au relecteur : host permissions **optionnelles** uniquement,
   validation stricte des entrées (id numérique, nom d'hôte),
   vérification du contenu RFC 822 avant écriture disque — la section
   "Modèle de sécurité" ci-dessus fait office de dossier d'audit.

---

## Changelog (historique — instructions obsolètes, ne pas suivre)

- **v4.1** — Mise en cohérence documentation/code après les refontes v4 :
  README réécrit comme document de référence unique, commentaires
  périmés corrigés (`popup` = centre de configuration, plus "popup
  statique"), trace de conversation retirée de `content_script.js`,
  content script limité au document principal (`allFrames` retiré,
  [A5]), limites event-page documentées dans le code. Aucun changement
  de comportement utilisateur.
- **v4.0.1** — Second audit : permission `tabs` retirée (privilège
  minimal, [A1]), permission `storage` morte retirée ([A2]),
  `menus.removeAll()` pour l'idempotence au réveil ([A3]), garde-fou
  d'origine centralisé dans `downloadEml()` ([A4]).
- **v4.0** — Modèle opt-in pour AMO : `host_permissions: https://*/*` →
  `optional_host_permissions`, popup de gestion des domaines,
  content script enregistré dynamiquement, vérification
  `permissions.contains` sur l'auto-download, `gecko.id` ajouté.
- **v3.3** — Audit après l'élargissement à `https://*/*` : V1 drive-by
  download (vérification du contenu RFC 822), V2 injection via `id`
  (validation numérique stricte partout), V3 confiance dans les
  en-têtes HTTP (seuls les octets font foi), V4 menu contextuel
  restreint à `*/service/home/*`. *(Le modèle "wide + audit" de cette
  version a été remplacé par l'opt-in v4, qui rend le vecteur drive-by
  impossible par construction.)*
- **v3.2** — Généralisation à toute instance Zimbra (permissions
  élargies — approche abandonnée en v4).
- **v3.1** — Migration Manifest V2 → V3 (`browser_action` → `action`,
  séparation `permissions`/`host_permissions`).
- **v3** — Mécanisme auto-download sur "Montrer l'original" ; fallback
  URL dans le content script ; diagnostic du mur du menu Zimbra.
