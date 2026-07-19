// Zimbra EML Downloader — v4.1 (Manifest V3, modèle opt-in)
//
// Deux mécanismes de téléchargement :
//
//   1) AUTO-DOWNLOAD (le mécanisme principal) : quand un onglet navigue
//      vers l'URL de "Montrer l'original"
//      (.../service/home/~/?...&id=<id>...) sur une origine que
//      l'utilisateur a explicitement autorisée, on déclenche le
//      téléchargement automatiquement. Aucun clic requis après avoir
//      cliqué sur "Montrer l'original" dans Zimbra.
//
//   2) Menu clic droit — utile UNIQUEMENT sur la page "Montrer
//      l'original" elle-même (le mécanisme 1 la rend redondante, gardé
//      en secours). NE FONCTIONNE PAS sur la liste des mails : Zimbra
//      intercepte l'événement contextmenu natif et affiche son propre
//      menu (preventDefault), ce qui empêche l'API browser.menus de
//      s'afficher à cet endroit. C'est structurel, pas un bug de
//      sélecteur — voir README.
//
// L'icône de la barre d'outils ouvre la popup de CONFIGURATION
// (popup.html + popup.js) : c'est là que l'utilisateur autorise et
// révoque ses domaines Zimbra (permissions optionnelles). Elle ne
// déclenche aucun téléchargement.

function notify(title, message) {
  browser.notifications.create({ type: "basic", title, message });
}

// --- Permissions optionnelles : synchronisation des content scripts -------
//
// Avec optional_host_permissions, le bloc content_scripts déclaratif du
// manifeste ne fonctionne plus : l'injection doit être enregistrée
// dynamiquement, et resynchronisée à chaque octroi/révocation par
// l'utilisateur (via la popup) ainsi qu'au démarrage.

const CS_ID = "zimbra-eml-cs";

async function grantedOrigins() {
  const perms = await browser.permissions.getAll();
  return (perms.origins || []).filter((o) => o.startsWith("https://"));
}

async function syncContentScripts() {
  const origins = await grantedOrigins();
  const existing = await browser.scripting.getRegisteredContentScripts({ ids: [CS_ID] });

  if (origins.length === 0) {
    if (existing.length > 0) {
      await browser.scripting.unregisterContentScripts({ ids: [CS_ID] });
    }
    return;
  }

  const script = {
    id: CS_ID,
    matches: origins,
    js: ["content_script.js"],
    runAt: "document_idle",
    // allFrames: false (défaut) — les deux points d'usage du content
    // script (résolution d'ID au clic droit) sont dans le document
    // principal : la liste des mails et la page "Montrer l'original".
    // Les iframes de corps de message n'en ont pas besoin ; ne pas s'y
    // injecter réduit la surface. [A5]
    persistAcrossSessions: true
  };

  if (existing.length > 0) {
    await browser.scripting.updateContentScripts([script]);
  } else {
    await browser.scripting.registerContentScripts([script]);
  }
}

browser.permissions.onAdded.addListener(syncContentScripts);
browser.permissions.onRemoved.addListener(syncContentScripts);
syncContentScripts().catch(() => {});

// Vérifie que l'utilisateur a explicitement autorisé cette origine —
// verrou complémentaire au pré-filtre d'URL : même une URL parfaitement
// imitée sur un domaine non autorisé ne déclenche plus rien.
async function isGrantedOrigin(origin) {
  try {
    return await browser.permissions.contains({ origins: [`${origin}/*`] });
  } catch (err) {
    return false;
  }
}

// [SEC V2] L'id vient d'une URL — donnée non fiable. On n'accepte que des
// chiffres (format des IDs locaux Zimbra Classic) : ferme à la fois
// l'injection de paramètres (id=1&fmt=zip) et la traversée de chemin
// dans le nom de fichier (id=../..).
function isValidZimbraId(id) {
  return typeof id === "string" && /^\d{1,12}$/.test(id);
}

function buildDownloadUrl(origin, id) {
  return `${origin}/service/home/~/?auth=co&id=${encodeURIComponent(id)}&fmt=eml&disp=a`;
}

// [SEC V1] Cette fonction n'est qu'un PRÉ-FILTRE de déclenchement :
// n'importe quel site peut imiter la forme de cette URL. Les vraies
// défenses sont (a) isGrantedOrigin — l'origine doit avoir été
// autorisée par l'utilisateur — et (b) downloadEml() qui vérifie le
// contenu réel de la réponse avant d'écrire quoi que ce soit sur disque.
function isShowOriginalUrl(urlString) {
  try {
    const url = new URL(urlString);
    if (url.protocol !== "https:") return false;
    if (!url.pathname.includes("/service/home/~/")) return false;
    return isValidZimbraId(url.searchParams.get("id"));
  } catch (err) {
    return false;
  }
}

// Cherche récursivement une clé "su" (convention Zimbra pour "subject")
// n'importe où dans la réponse JSON, peu importe l'enveloppe exacte
// (item direct, wrappé dans "m":[...], etc.) — évite de parier sur un
// chemin précis qu'on n'a pas pu vérifier à l'avance.
function findSubjectField(node, depth = 0) {
  if (depth > 6 || node == null) return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findSubjectField(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (typeof node !== "object") return null;
  if (typeof node.su === "string" && node.su.trim().length > 0) return node.su;
  for (const key of Object.keys(node)) {
    const found = findSubjectField(node[key], depth + 1);
    if (found) return found;
  }
  return null;
}

async function fetchSubject(origin, id) {
  try {
    const res = await fetch(
      `${origin}/service/home/~/?auth=co&id=${encodeURIComponent(id)}&fmt=json`,
      { credentials: "include" }
    );
    if (!res.ok) return null;
    const data = await res.json();
    return findSubjectField(data);
  } catch (err) {
    return null;
  }
}

// Nettoie le sujet pour en faire un nom de fichier valide sur
// Windows/macOS/Linux. Windows est le système le plus restrictif des
// trois (Linux/macOS n'interdisent en pratique que "/" et l'octet nul) ;
// le couvrir couvre donc les autres. Quatre pièges au-delà des
// caractères interdits évidents :
//   - Windows refuse un nom se terminant par un point ou un espace.
//   - Windows réserve des noms de périphériques (CON, NUL, COM1...) —
//     "Nul" étant un mot français courant, un sujet de mail pourrait
//     matcher accidentellement.
//   - Tronquer une chaîne UTF-16 à la longueur peut couper une paire de
//     substitution (emoji, certains caractères CJK) en deux.
//   - Caractères de contrôle Unicode invisibles : marqueurs
//     bidirectionnels (RLO/LRO et consorts — la technique classique pour
//     faire passer "facture.exe" pour autre chose en inversant l'ordre
//     d'affichage) et caractères largeur zéro (espaces invisibles, BOM).
//     Un sujet de mail est une donnée externe non fiable : on les retire
//     par précaution, même si le risque reste théorique pour un usage
//     strictement personnel.
const BIDI_CONTROL_CHARS = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
const ZERO_WIDTH_CHARS = /[\u200B-\u200D\uFEFF]/g;

function sanitizeForFilename(text) {
  let clean = text
    .replace(BIDI_CONTROL_CHARS, "")
    .replace(ZERO_WIDTH_CHARS, "")
    .replace(/[\\/:*?"<>|\u0000-\u001F]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (clean.length > 80) {
    clean = Array.from(clean).slice(0, 80).join(""); // troncature par code point
  }

  clean = clean.replace(/[.\s]+$/, ""); // pas de point/espace final (Windows)

  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(clean)) {
    clean = `_${clean}`; // évite les noms de périphériques réservés
  }

  return clean;
}

async function buildFilename(origin, id) {
  const subject = await fetchSubject(origin, id);
  if (!subject) return `zimbra-mail-${id}.eml`;
  const clean = sanitizeForFilename(subject);
  return clean ? `zimbra-mail-${id}-${clean}.eml` : `zimbra-mail-${id}.eml`;
}

// Détecte une redirection silencieuse vers la page de connexion : si la
// session a expiré, l'URL fmt=eml renvoie du HTML avec un statut 200 —
// aucune erreur ne se déclenche, on obtiendrait un ".eml" contenant en
// réalité la page de login. Deux signaux, combinés pour ne dépendre
// d'aucun comportement serveur précis non vérifié :
//   - Content-Type text/html (un vrai .eml est message/rfc822 ou
//     application/octet-stream, jamais du HTML).
//   - L'URL finale (après redirections) qui a dérivé hors du chemin
//     REST attendu.
// [SEC V1/V3] Vérification du CONTENU, pas seulement des en-têtes HTTP :
// un site malveillant qui a déclenché le pré-filtre d'URL contrôle
// entièrement son Content-Type — seuls les octets réels font foi. Un
// message RFC 822 commence obligatoirement par des lignes d'en-tête de
// la forme "Nom-D-En-Tete: valeur" en ASCII imprimable (Received:,
// From:, Return-Path:...). On inspecte le début du fichier : si ça n'y
// ressemble pas, on refuse d'écrire sur disque. Un attaquant peut
// certes servir du texte imitant ce format, mais le fichier résultant
// est alors un .eml texte inerte — plus aucun binaire déguisé possible.
async function looksLikeRfc822(blob) {
  const head = await blob.slice(0, 512).text();
  const firstLine = head.split(/\r?\n/, 1)[0] || "";
  // Nom d'en-tête RFC 5322 réel : lettres/chiffres/tirets/points,
  // commençant par une lettre — exclut JSON ({"a":1}), code, HTML.
  return /^[A-Za-z][A-Za-z0-9.-]*:[ \t]?/.test(firstLine);
}

function looksLikeLoginRedirect(response) {
  const contentType = response.headers.get("content-type") || "";
  if (contentType.includes("text/html")) return true;
  if (!response.url.includes("/service/home/~/")) return true;
  return false;
}

// Télécharge le message : on récupère nous-mêmes les octets (plutôt que
// de laisser browser.downloads.download aller chercher l'URL), pour
// pouvoir vérifier la réponse avant de l'écrire sur disque. Les octets
// validés sont ensuite passés via une blob: URL — aucune deuxième
// requête réseau n'est faite.
async function downloadEml(origin, id, filename) {
  // [SEC V2] Garde-fou central : quel que soit le chemin d'appel
  // (auto-download, menu, futur code), aucun id non numérique ne passe.
  if (!isValidZimbraId(id)) {
    notify("Zimbra EML Downloader", "ID de message invalide — téléchargement refusé.");
    return false;
  }

  // [SEC A4] Second garde-fou central : aucune requête vers une origine
  // que l'utilisateur n'a pas explicitement autorisée, même si un
  // appelant futur oubliait sa propre vérification.
  if (!(await isGrantedOrigin(origin))) {
    notify(
      "Zimbra EML Downloader",
      "Domaine non autorisé. Ouvrez la popup de l'extension pour autoriser votre domaine Zimbra."
    );
    return false;
  }

  const downloadUrl = buildDownloadUrl(origin, id);
  let response;
  try {
    response = await fetch(downloadUrl, { credentials: "include" });
  } catch (err) {
    notify("Zimbra EML Downloader — erreur", `Requête impossible : ${err.message}`);
    return false;
  }

  if (!response.ok) {
    notify(
      "Zimbra EML Downloader — erreur",
      `Le serveur a répondu ${response.status}. Session Zimbra peut-être expirée — reconnectez-vous puis réessayez.`
    );
    return false;
  }

  if (looksLikeLoginRedirect(response)) {
    notify(
      "Zimbra EML Downloader",
      "Session Zimbra probablement expirée : la réponse ressemble à la page de connexion, pas à un mail. Reconnectez-vous puis réessayez."
    );
    return false;
  }

  const blob = await response.blob();

  // [SEC V1/V3] Dernier verrou avant le disque : le contenu doit
  // ressembler à un vrai message RFC 822.
  if (!(await looksLikeRfc822(blob))) {
    notify(
      "Zimbra EML Downloader",
      "La réponse du serveur ne ressemble pas à un email — téléchargement refusé par précaution."
    );
    return false;
  }

  const blobUrl = URL.createObjectURL(blob);
  try {
    await browser.downloads.download({ url: blobUrl, filename, saveAs: false });
    return true;
  } catch (err) {
    notify("Zimbra EML Downloader — erreur", err.message);
    return false;
  } finally {
    // Laisse le temps au téléchargement de démarrer avant de libérer la
    // mémoire. Limite assumée : si l'event page MV3 se suspend avant les
    // 30 s, le timer meurt et la blob URL n'est révoquée qu'à la mort de
    // la page — fuite bornée et auto-résolue, sans impact utilisateur.
    setTimeout(() => URL.revokeObjectURL(blobUrl), 30000);
  }
}

// --- 1) Auto-download à l'ouverture de "Montrer l'original" ---------------

// Dédoublonnage best-effort : ce Set vit en mémoire de l'event page MV3
// et disparaît quand elle se suspend. Suffisant en pratique (le cycle
// navigation → téléchargement → fermeture d'onglet tient largement dans
// une période d'éveil) ; dans le pire cas — onglet resté ouvert après un
// échec, background réveillé, re-navigation — on retélécharge un fichier,
// rien de plus grave.
const alreadyDownloaded = new Set(); // clé "tabId:id"

browser.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (changeInfo.status !== "complete") return;
  // [A1] Sans permission "tabs", tab.url n'est renseigné que sur les
  // origines couvertes par une host permission accordée — undefined
  // partout ailleurs, ce que la garde ci-dessous ignore proprement.
  if (!tab.url || !isShowOriginalUrl(tab.url)) return;

  const url = new URL(tab.url);

  // [SEC] Ne rien faire sur un domaine que l'utilisateur n'a pas
  // explicitement autorisé via la popup — même si l'URL a la bonne forme.
  if (!(await isGrantedOrigin(url.origin))) return;

  const id = url.searchParams.get("id");
  const key = `${tabId}:${id}`;
  if (alreadyDownloaded.has(key)) return;
  alreadyDownloaded.add(key);

  const filename = await buildFilename(url.origin, id);
  const ok = await downloadEml(url.origin, id, filename);
  if (ok) browser.tabs.remove(tabId);
});

browser.tabs.onRemoved.addListener((tabId) => {
  for (const key of alreadyDownloaded) {
    if (key.startsWith(`${tabId}:`)) alreadyDownloaded.delete(key);
  }
});

// --- 2) Menu clic droit (utile seulement sur la page "Montrer l'original") -

// Même statut que alreadyDownloaded : mémoire volatile d'event page. Le
// cycle onShown → onClicked tient dans une seule interaction utilisateur,
// donc aucune perte possible en pratique.
const pendingId = new Map();

// [A3] En MV3, le background est une event page qui s'endort et se
// réveille : menus.create avec un ID déjà enregistré lèverait une
// erreur à chaque réveil. removeAll d'abord rend l'opération idempotente.
browser.menus.removeAll().then(() => {
  browser.menus.create({
    id: "zimbra-download-eml",
    title: "Télécharger en .eml",
    contexts: ["all"],
    // [SEC V4] Sans cette restriction, l'entrée apparaîtrait au clic
    // droit sur TOUS les sites autorisés. On la limite aux pages dont le
    // chemin correspond à la route REST Zimbra — seul endroit où elle a
    // un sens.
    documentUrlPatterns: ["https://*/service/home/*"]
  });
});

browser.menus.onShown.addListener((info, tab) => {
  if (!info.targetElementId) return;
  pendingId.delete(tab.id);
  browser.tabs.sendMessage(tab.id, {
    type: "zimbra-eml-resolve",
    targetElementId: info.targetElementId
  });
});

browser.runtime.onMessage.addListener((msg, sender) => {
  // [SEC V2] L'id remonté par le content script transite par une page
  // web : on le revalide ici, comme toute donnée d'origine non fiable.
  if (msg.type === "zimbra-eml-id-found" && sender.tab && isValidZimbraId(msg.id)) {
    pendingId.set(sender.tab.id, msg.id);
    browser.menus.refresh();
  }
});

browser.menus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== "zimbra-download-eml") return;

  const id = pendingId.get(tab.id);
  if (!id) {
    notify(
      "Zimbra EML Downloader",
      "ID introuvable ici. Sur la liste des mails, ce menu ne peut pas fonctionner (Zimbra bloque le menu natif) — utilisez \"Montrer l'original\", le téléchargement démarrera seul."
    );
    return;
  }

  const origin = new URL(tab.url).origin;
  const filename = await buildFilename(origin, id);
  await downloadEml(origin, id, filename);
});
