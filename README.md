# Zimbra EML Downloader

Extension Firefox (Manifest V3) qui ajoute une entrée **« Télécharger »** aux
menus de **Zimbra Classic Web Client** :

| Élément Zimbra                         | Fichier produit | Où cliquer                                   |
|----------------------------------------|-----------------|----------------------------------------------|
| Mail (ou conversation)                 | `.eml`          | Liste : clic droit · Mail ouvert : *Actions* |
| `.eml` joint, ouvert dans Zimbra       | `.eml`          | *Actions* du message joint ouvert            |
| Contact (carnet local)                 | `.vcf`          | Contacts : clic droit                        |
| Rendez-vous                            | `.ics`          | Calendrier : clic droit                      |

Le `.eml` est le message **brut** : identique octet pour octet au `.eml`
contenu dans le zip du zimlet *Downloader* de Zimbra (vérifié), et issu des
mêmes identifiants que « Montrer l'original ». L'extension utilise l'API REST
native `/home/<compte>/` ; son fonctionnement sur un serveur **sans** zimlet
Downloader n'a pas encore été vérifié.

Version actuelle : **5.1.0** · Firefox ≥ 128 · Aucune donnée collectée.

---

## Installation et premier usage

1. Installer la version **signée** (AMO, publique ou non listée). Un zip
   non signé ne s'installe pas durablement dans Firefox stable ; pour tester,
   voir *Développement*.
2. Cliquer sur l'icône de l'extension (pièce de puzzle), saisir le domaine du
   webmail (ex. `webmail.mondomaine.fr`), **Autoriser**, puis confirmer dans
   la boîte de dialogue native de Firefox.
3. **Recharger** l'onglet Zimbra.
4. Utiliser les menus :
   - liste des mails : **clic droit → Télécharger en .eml** (une
     conversation donne un fichier par mail) ;
   - mail ouvert ou `.eml` joint ouvert : **Actions → Télécharger en .eml**
     (sous « Montrer l'original » quand cette entrée existe, sinon en fin de
     menu) ;
   - Contacts / Calendrier : **clic droit → Télécharger en .vcf / .ics**.

Le libellé s'adapte au type sélectionné ; une sélection mixte affiche
« .eml ». Zimbra affiche « Téléchargement en cours… » dans sa barre d'état ;
il n'y a pas de notification de succès, seulement en cas d'échec (une seule
notification regroupée, 3 détails au plus).

Les fichiers vont dans le dossier de téléchargement de Firefox, sans boîte
« Enregistrer sous » :

| Type          | Nom                                            | Sans titre exploitable        |
|---------------|------------------------------------------------|-------------------------------|
| Mail          | `zimbra-mail-<id>-<sujet>.eml`                 | `zimbra-mail-<id>.eml`        |
| `.eml` joint  | `zimbra-mail-<id>-pj<partie>-<sujet>.eml`      | `zimbra-mail-<id>-pj<partie>.eml` |
| Contact       | `zimbra-contact-<id>-<nom>.vcf`                | `zimbra-contact-<id>.vcf`     |
| Rendez-vous   | `zimbra-rdv-<id>-<titre>.ics`                  | `zimbra-rdv-<id>.ics`         |

Le titre est lu dans le fichier lui-même (`Subject` décodé RFC 2047, `FN`,
`SUMMARY` du premier `VEVENT`) et tronqué à 80 caractères.

Un domaine se révoque depuis la même popup (**✕ révoquer**) ou dans
`about:addons`. Rechargez ensuite l'onglet : sans rechargement l'entrée reste
visible mais un clic n'a plus aucun effet.

## Limites connues

- **Zimbra Classic uniquement** (pas le *Modern Web Client*). L'extension
  dépend de classes internes du client (`ZmBaseController`, `ZmAppCtxt`,
  `ZmPopupMenu`…) : après une mise à jour majeure de Zimbra, l'entrée peut ne
  plus apparaître — Zimbra lui-même n'est pas affecté.
- **HTTPS uniquement.** La popup n'accepte ni port (`:8443`), ni nom sans
  point (`zimbra`), ni nom accentué (saisir la forme `xn--…`). IPv4 accepté,
  IPv6 non.
- Éléments **locaux** du compte actif seulement : dossier partagé
  (id `compte:123`), annuaire global (GAL) ou autre compte sont ignorés
  (« Rien de téléchargeable dans la sélection »).
- **Rendez-vous récurrent** : l'entrée est dans le menu clic droit principal
  du calendrier, pas dans le sous-menu « cette occurrence / la série ».
- 200 éléments maximum par demande, conversations dépliées comprises ;
  téléchargement séquentiel. Un seul élément invalide fait refuser tout le lot.
- Zimbra intégré dans une iframe : non pris en charge (scripts injectés dans
  le document principal uniquement).
- Session expirée (le serveur renvoie la page de connexion) : notification
  « Reconnectez-vous puis réessayez ». Une erreur 401/403 s'affiche seulement
  comme « le serveur a répondu 401 ».
- Interface en français uniquement. Firefox pour Android : non vérifié.

## Sécurité et vie privée

- **Aucun accès par défaut.** Permissions d'hôte uniquement *optionnelles*
  (`https://*/*`) : l'extension n'agit que sur les domaines autorisés
  explicitement, un par un, révocables.
- **Aucun serveur tiers.** Les seules requêtes vont au serveur Zimbra
  autorisé, avec la session déjà ouverte dans Firefox.
- **Le code de la page n'est pas de confiance.** Ce que la page transmet
  (compte, ids) est revalidé dans le background : origine HTTPS autorisée
  (lue dans l'expéditeur, jamais dans le message), ids numériques, numéro de
  partie MIME, format d'adresse, 200 éléments au maximum.
- **Contrôle du contenu avant écriture disque.** Rien n'est écrit si les
  octets reçus ne ressemblent pas au format attendu (en-tête RFC 822,
  `BEGIN:VCARD`, `BEGIN:VCALENDAR`) ou s'il s'agit d'une page de connexion HTML.
- **Noms de fichiers assainis** : caractères interdits, marqueurs
  bidirectionnels (camouflage `facture<U+202E>gpj.exe`), caractères de largeur
  nulle, point ou espace final.

Risque résiduel assumé : un script tiers exécuté *dans* la page Zimbra
autorisée pourrait déclencher des téléchargements d'éléments du compte
(uniquement `.eml`/`.vcf`/`.ics` validés, vers le dossier de téléchargement).
Un tel script a de toute façon déjà accès à toute la boîte via la session.

## Développement

Pas de dépendance, pas d'étape de compilation : les fichiers sont chargés
tels quels.

- **Tester** : `about:debugging` → *Ce Firefox* → *Charger un module
  complémentaire temporaire* → `manifest.json`. Journaux préfixés
  `[Zimbra EML Downloader]` : `console.debug` dans la console de l'onglet
  Zimbra, `console.error` dans la console du background (*Inspecter*).
- **Construire le paquet** (depuis ce dossier, GNU grep) :

  ```sh
  v=$(grep -oP '"version":\s*"\K[^"]+' manifest.json)
  rm -f "zimbra-eml-downloader-$v.zip" && \
  zip -X "zimbra-eml-downloader-$v.zip" manifest.json background.js \
      content_script.js page_hook.js popup.html popup.js README.md
  ```

- Architecture, invariants, publication et vérification : voir
  [`AGENTS.md`](AGENTS.md).
