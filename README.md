# Zimbra EML Downloader

Extension Firefox (Manifest V3) qui ajoute une entrée **« Télécharger »**
dans les menus du Zimbra Classic Web Client, au format natif de chaque
élément :

| Où                                              | Quoi                         | Fichier |
|-------------------------------------------------|------------------------------|---------|
| Mail ouvert → menu **Actions**                  | le mail, ou le `.eml` joint ouvert | `.eml` |
| Liste des mails → **clic droit**                | mail(s), conversation (un fichier par mail) | `.eml` |
| Contacts → **clic droit**                       | contact(s)                   | `.vcf`  |
| Calendrier → **clic droit** sur un rendez-vous  | rendez-vous                  | `.ics`  |

Noms de fichiers (sanitisés pour Windows/macOS/Linux) :
`zimbra-mail-<id>-<sujet>.eml`, `zimbra-mail-<id>-pj<part>-<sujet>.eml`
(`.eml` joint), `zimbra-contact-<id>-<nom>.vcf`,
`zimbra-rdv-<id>-<titre>.ics`.

> Ce README décrit l'état **v5**. L'historique des versions antérieures
> est conservé en fin de document, à titre de changelog uniquement —
> **les instructions qui y figurent ne s'appliquent plus**.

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
3. Confirmer dans la boîte de dialogue **native de Firefox**.
4. **Recharger** l'onglet Zimbra (les scripts sont injectés au
   chargement de la page).

L'autorisation est persistante et révocable à tout moment (bouton ✕
dans la popup, ou `about:addons`). HTTPS uniquement.

## Usage

- Mail ouvert, ou `.eml` joint ouvert : **Actions → Télécharger en .eml**
  (juste sous « Montrer l'original »).
- Liste des mails : **clic droit → Télécharger en .eml**.
- Contacts : **clic droit → Télécharger en .vcf**.
- Calendrier : **clic droit sur un rendez-vous → Télécharger en .ics**.

L'entrée est grisée quand la sélection ne contient rien de
téléchargeable (contact de l'annuaire global, élément d'un carnet ou
calendrier partagé par un autre compte…).

## Comment ça marche

### Où l'extension prend les identifiants
Exactement là où Zimbra les prend lui-même — rien n'est deviné depuis
le HTML de la page :
- « Montrer l'original » de Zimbra
  (`ZmMailListController._showMsgSource`) utilise `msg.id` et, pour un
  mail joint ouvert, `msg.partId`. L'extension utilise les mêmes.
- Le zimlet **Downloader** (`com_zimbra_emaildownloader`) prend les `id`
  des messages sélectionnés et les `msgIds` des conversations.
  L'extension aussi.

### Comment l'entrée de menu est ajoutée
Par les points d'extension que Zimbra offre à ses zimlets, depuis le
contexte JS de la page (`page_hook.js`, monde MAIN) :
- menu **Actions** : à chaque ouverture
  (`ZmBaseController._actionsButtonListener`) ;
- menu **clic droit** de la liste des mails : sur l'événement zimlet
  `onMailActionMenuResetOperations`, envoyé juste avant l'affichage ;
- menu **clic droit** des Contacts et du Calendrier (qui n'envoient pas
  d'événement équivalent) : à l'ouverture du menu (`ZmPopupMenu.popup`),
  uniquement pour le menu clic droit du contrôleur courant — tous les
  autres menus passent sans être touchés.

L'entrée est créée avec l'API de menus de Zimbra (`ZmActionMenu.createOp`)
et se comporte comme une entrée native. Chaque point d'accroche rappelle
**toujours** la fonction d'origine de Zimbra, même si le code de
l'extension échoue.

### Comment le fichier est récupéré
Par l'API REST de Zimbra — celle du zimlet Downloader, qui demande
`/home/<compte>/?fmt=zip&list=…` — **sans demander d'archive** :

| Requête                             | Réponse du serveur                     |
|-------------------------------------|----------------------------------------|
| `/home/<compte>/?id=<id>`           | le mail complet, brut                  |
| `/home/<compte>/?id=<id>&part=<n>`  | le `.eml` joint seul (`message/rfc822`) |
| `/home/<compte>/?fmt=vcf&list=<id>` | un contact (vCard) — format du zimlet  |
| `/home/<compte>/?fmt=ics&list=<id>` | un rendez-vous (iCalendar) — format du zimlet |

Vérifié sur le serveur : `?id=<id>` renvoie un fichier **identique octet
pour octet** au `.eml` contenu dans le zip du Downloader.

## Architecture

| Fichier             | Rôle                                                                      |
|---------------------|---------------------------------------------------------------------------|
| `manifest.json`     | MV3, 3 permissions d'API, host permissions **optionnelles** uniquement    |
| `page_hook.js`      | Monde MAIN : entrée de menu Zimbra, lecture de la sélection, aucune requête réseau |
| `content_script.js` | Monde isolé : relais page → background (`CustomEvent` → `runtime.sendMessage`) |
| `background.js`     | Event page : validation, téléchargement, contrôles, écriture disque       |
| `popup.html/js`     | Centre de configuration : octroi/révocation des domaines                  |

- Les deux scripts de page sont **enregistrés dynamiquement**
  (`scripting.registerContentScripts`) sur les seules origines
  accordées, resynchronisés à chaque octroi/révocation et au démarrage
  (synchronisations sérialisées).
- **Téléchargement en deux temps** : le background fait le `fetch`,
  inspecte la réponse, puis passe les octets validés à
  `downloads.download` via une blob URL.
- Une conversation est téléchargée **séquentiellement**, un mail après
  l'autre ; les échecs sont regroupés dans une seule notification.

## Modèle de sécurité

### Permissions
- 3 permissions d'API : `downloads`, `notifications`, `scripting`.
- **Zéro accès host par défaut** : chaque origine passe par la demande
  explicite de l'utilisateur et la confirmation native de Firefox.

### Frontière de confiance
`page_hook.js` tourne dans le contexte de la page : tout ce qu'il émet
est traité comme **non fiable**. Une page Zimbra compromise (XSS) pourrait
au pire demander le téléchargement de mails de la boîte de l'utilisateur
connecté vers son propre dossier de téléchargements — rien de plus.
Verrous, dans l'ordre :
1. **Forme du message** vérifiée par le content script (types, tailles,
   200 éléments au plus).
2. **Origine** : l'onglet émetteur doit être en HTTPS sur une origine
   accordée (`permissions.contains`).
3. **Champs revalidés** en background : type (`msg`, `contact`,
   `appt`, `part` réservé aux mails), `id` `/^\d{1,12}$/`, `part`
   `/^\d{1,3}(\.\d{1,3}){0,5}$/`, compte sans `/`, `\`, `?`, `#`,
   espace ni second `@` (et encodé dans l'URL). Ferme l'injection de
   paramètres et la traversée de chemin.
4. **Session expirée** : `Content-Type` HTML ou URL finale hors de
   `/home/` → refus.
5. **Contenu réel** : un mail doit commencer par un en-tête RFC 5322,
   une vCard par `BEGIN:VCARD`, un iCalendar par `BEGIN:VCALENDAR` —
   sinon rien n'est écrit sur disque.

### Entrées non fiables, sanitisées
- **Sujet du mail** (lu dans les en-têtes du fichier téléchargé, décodé
  RFC 2047), **nom du contact** (`FN`) ou **titre du rendez-vous**
  (`SUMMARY`) → nom de fichier : caractères interdits Windows, noms de
  périphériques réservés, point/espace final, troncature par code point,
  retrait des caractères bidirectionnels et largeur zéro.
- **Domaine saisi dans la popup** : motif de nom d'hôte strict.

### Limites assumées
- Dépend de classes internes du client Classic (`ZmBaseController`,
  `ZmAppCtxt`, `ZmActionMenu`) : une mise à jour majeure de Zimbra
  pourrait les changer. Dans ce cas l'entrée n'apparaît simplement pas ;
  Zimbra n'est pas affecté.
- Ids non numériques (dossiers partagés d'un autre compte,
  `compte:id`, contacts de l'annuaire global) : refusés.
- Rendez-vous récurrent : Zimbra affiche un menu intermédiaire
  « cette occurrence / la série » ; l'entrée n'est ajoutée qu'au menu
  clic droit principal du calendrier.
- La blob URL est révoquée après 30 s ; si l'event page se suspend
  avant, à sa mort. Fuite bornée, sans impact.

## Publication AMO — checklist

1. **ID gecko** : déjà fixé à un UUID dans `manifest.json`
   (`{f8d7fa8b-…}`). ⚠️ Il est définitif et lie toutes les futures
   versions — ne pas le changer une fois publié.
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

- **v5.1** — Contacts (`.vcf`) et rendez-vous (`.ics`) au clic droit,
  par les formats du zimlet Downloader (`?fmt=vcf|ics&list=<id>`) ;
  contrôle du contenu par format ; libellé de l'entrée selon le type
  sélectionné.
- **v5.0** — Entrée « Télécharger en .eml » dans les menus de Zimbra
  (Actions et clic droit), via les points d'extension zimlet et les
  objets de sélection de Zimbra (`page_hook.js`, monde MAIN).
  Téléchargement par l'API REST du zimlet Downloader
  (`/home/<compte>/?id=…[&part=…]`), `.eml` joint ouvert pris en charge,
  conversations (un fichier par mail). Supprimés : téléchargement
  automatique sur « Montrer l'original » (qui interceptait aussi
  l'ouverture des pièces jointes) et menu contextuel du navigateur ;
  permission `menus` retirée ; sujet lu dans les en-têtes du fichier
  (plus de requête `fmt=json`).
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
