// Zimbra EML Downloader — v5 (Manifest V3, modèle opt-in)
//
// Une entrée "Télécharger en .eml" est ajoutée aux menus de Zimbra (menu
// Actions de la barre d'outils, menu clic droit de la liste) par
// page_hook.js, qui tourne dans le contexte JS de Zimbra. Au clic, il
// transmet le compte et les ids des messages au content script, qui
// relaie ici.
//
// Ce background fait le téléchargement par l'API REST de Zimbra, la même
// que le zimlet Downloader (/home/<compte>/?fmt=zip&list=…), mais sans
// demander d'archive : le serveur renvoie alors le message brut.
//
//   /home/<compte>/?id=<id>             → le mail complet
//   /home/<compte>/?id=<id>&part=<n>    → un .eml joint (partie message/rfc822)
//   /home/<compte>/?fmt=vcf&list=<id>   → un contact (.vcf), comme le zimlet
//   /home/<compte>/?fmt=ics&list=<id>   → un rendez-vous (.ics), comme le zimlet
//
// Vérifié sur le serveur : ?id=… renvoie un fichier identique, octet pour
// octet, au .eml contenu dans le zip du Downloader.
//
// L'icône de la barre d'outils ouvre la popup de CONFIGURATION
// (popup.html + popup.js), où l'utilisateur autorise et révoque ses
// domaines Zimbra (permissions optionnelles).

function notify(title, message) {
  browser.notifications.create({ type: "basic", title, message });
}

// --- Permissions optionnelles : synchronisation des content scripts -------
//
// Avec optional_host_permissions, l'injection doit être enregistrée
// dynamiquement, et resynchronisée à chaque octroi/révocation ainsi qu'au
// démarrage. Deux scripts :
//   - content_script.js : monde isolé, relais vers le background ;
//   - page_hook.js      : monde MAIN, accès aux objets de Zimbra pour
//                         ajouter l'entrée de menu et lire la sélection.

const SCRIPTS = [
  { id: "zeml-bridge", js: ["content_script.js"], world: "ISOLATED" },
  { id: "zeml-page-hook", js: ["page_hook.js"], world: "MAIN" }
];

async function grantedOrigins() {
  const perms = await browser.permissions.getAll();
  return (perms.origins || []).filter((o) => o.startsWith("https://"));
}

async function doSyncContentScripts() {
  // On repart de zéro : désenregistre tous les scripts de l'extension, y
  // compris ceux d'une version précédente (v4 : "zimbra-eml-cs").
  await browser.scripting.unregisterContentScripts();

  const origins = await grantedOrigins();
  if (origins.length === 0) return;

  await browser.scripting.registerContentScripts(
    SCRIPTS.map((s) => ({
      ...s,
      matches: origins,
      runAt: "document_idle",
      // allFrames: false (défaut) — le client Zimbra vit dans le document
      // principal ; les iframes de corps de message n'ont rien à faire de
      // ces scripts.
      persistAcrossSessions: true
    }))
  );
}

// Sérialise les synchronisations : démarrage et octroi peuvent arriver en
// même temps, et deux enregistrements concurrents du même id échouent.
let syncChain = Promise.resolve();
function syncContentScripts() {
  syncChain = syncChain
    .then(doSyncContentScripts)
    .catch((err) => console.error("[Zimbra EML Downloader] sync content scripts:", err));
  return syncChain;
}

browser.permissions.onAdded.addListener(syncContentScripts);
browser.permissions.onRemoved.addListener(syncContentScripts);
syncContentScripts();

// Vérifie que l'utilisateur a explicitement autorisé cette origine.
async function isGrantedOrigin(origin) {
  try {
    return await browser.permissions.contains({ origins: [`${origin}/*`] });
  } catch (err) {
    return false;
  }
}

// --- Validation des données venues de la page -----------------------------
//
// [SEC] Tout ce qui arrive du content script a transité par le contexte de
// la page : donnée non fiable, revalidée ici champ par champ.

// Id local Zimbra Classic : chiffres uniquement. Ferme l'injection de
// paramètres (id=1&fmt=zip) et la traversée de chemin dans le nom de
// fichier (id=../..).
function isValidZimbraId(id) {
  return typeof id === "string" && /^\d{1,12}$/.test(id);
}

// Numéro de partie MIME ("2", "2.1", "1.2.3").
function isValidPartNumber(part) {
  return typeof part === "string" && /^\d{1,3}(\.\d{1,3}){0,5}$/.test(part);
}

// Compte Zimbra (adresse) : pas d'espace, de "/", "?", "#" ni "\" — il est
// inséré dans le chemin de l'URL REST (encodé en plus).
function isValidAccount(account) {
  return typeof account === "string" && account.length <= 254 &&
    /^[^\s/\\?#@]+@[^\s/\\?#@]+$/.test(account);
}

// Mail : message brut (?id=…). Contact et rendez-vous : exactement les
// formats du zimlet Downloader (?fmt=vcf|ics&list=…), un élément par
// requête.
function buildDownloadUrl(origin, account, kind, id, part) {
  const base = `${origin}/home/${encodeURIComponent(account)}/`;
  const eid = encodeURIComponent(id);
  if (kind === "contact") return `${base}?fmt=vcf&list=${eid}`;
  if (kind === "appt") return `${base}?fmt=ics&list=${eid}`;
  let url = `${base}?id=${eid}`;
  if (part) url += `&part=${encodeURIComponent(part)}`;
  return url;
}

// --- Nom de fichier ------------------------------------------------------
//
// Nettoie le sujet pour en faire un nom de fichier valide sur
// Windows/macOS/Linux. Windows est le plus restrictif ; le couvrir couvre
// les autres. Pièges au-delà des caractères interdits évidents :
//   - Windows refuse un nom se terminant par un point ou un espace.
//   - Windows réserve des noms de périphériques (CON, NUL, COM1...) —
//     "Nul" est un mot français courant.
//   - Tronquer une chaîne UTF-16 peut couper une paire de substitution.
//   - Caractères de contrôle Unicode invisibles : marqueurs
//     bidirectionnels (RLO/LRO — camouflage classique "facture.exe") et
//     caractères largeur zéro. Le sujet est une donnée externe non fiable.
const BIDI_CONTROL_CHARS = /[؜‎‏‪-‮⁦-⁩]/g;
const ZERO_WIDTH_CHARS = /[​-‍﻿]/g;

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

function filenameFromSubject(prefix, subject, ext = "eml") {
  const clean = subject ? sanitizeForFilename(subject) : "";
  return clean ? `${prefix}-${clean}.${ext}` : `${prefix}.${ext}`;
}

// vCard (RFC 6350) / iCalendar (RFC 5545) : lit la valeur d'une propriété
// (FN, SUMMARY), après dépliage des lignes et retrait des échappements.
function readTextProperty(text, name) {
  const unfolded = text.replace(/\r?\n[ \t]/g, "");
  const m = unfolded.match(new RegExp(`^${name}(?:;[^:\\r\\n]*)?:(.*)$`, "im"));
  if (!m) return null;
  return m[1]
    .replace(/\\[nN]/g, " ")
    .replace(/\\([,;\\])/g, "$1")
    .trim();
}

async function contactName(blob) {
  return readTextProperty(await blob.slice(0, 65536).text(), "FN");
}

async function appointmentTitle(blob) {
  const text = await blob.slice(0, 262144).text();
  const start = text.search(/^BEGIN:VEVENT/im); // pas le SUMMARY d'un VTIMEZONE/VALARM
  return readTextProperty(start >= 0 ? text.slice(start) : text, "SUMMARY");
}

function startsWithLine(blob, re) {
  return blob.slice(0, 512).text().then((head) => re.test(head.replace(/^﻿/, "")));
}

// Décode les "encoded-words" RFC 2047 (=?UTF-8?B?...?= / =?ISO-8859-1?Q?...?=)
// qu'on trouve dans quasiment tous les sujets non ASCII.
function decodeEncodedWords(text) {
  return text
    .replace(/(=\?[^?]+\?[BbQq]\?[^?]*\?=)\s+(?==\?)/g, "$1") // espaces entre mots encodés : ignorés
    .replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (whole, charset, enc, data) => {
      try {
        let bytes;
        if (enc.toUpperCase() === "B") {
          bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
        } else {
          const raw = data.replace(/_/g, " ").replace(/=([0-9A-Fa-f]{2})/g,
            (m, h) => String.fromCharCode(parseInt(h, 16)));
          bytes = Uint8Array.from(raw, (c) => c.charCodeAt(0));
        }
        return new TextDecoder(charset.split("*")[0]).decode(bytes);
      } catch (err) {
        return whole;
      }
    });
}

// Sujet lu directement dans les en-têtes du message téléchargé : vaut pour
// un mail comme pour un .eml joint (pour lequel le serveur ne donne que
// filename="unknown"), sans requête supplémentaire.
async function subjectFromRfc822(blob) {
  const head = await blob.slice(0, 65536).text();
  const headerBlock = head.split(/\r?\n\r?\n/, 1)[0];
  const unfolded = headerBlock.replace(/\r?\n[ \t]+/g, " ");
  const m = unfolded.match(/^Subject:[ \t]*(.*)$/im);
  return m ? decodeEncodedWords(m[1]) : null;
}

// --- Contrôles de la réponse ------------------------------------------------

// Session expirée : le serveur peut répondre 200 avec la page de
// connexion en HTML. Un vrai message est text/plain ou message/rfc822,
// jamais du HTML ; et l'URL finale doit rester sur la route REST.
function looksLikeLoginRedirect(response) {
  const contentType = response.headers.get("content-type") || "";
  if (contentType.includes("text/html")) return true;
  try {
    if (!new URL(response.url).pathname.startsWith("/home/")) return true;
  } catch (err) {
    return true;
  }
  return false;
}

// [SEC] Vérification du CONTENU, pas seulement des en-têtes HTTP : un
// message RFC 822 commence par une ligne d'en-tête "Nom-D-En-Tete: valeur"
// (Return-Path:, Received:, From:...). Sinon, refus d'écrire sur disque.
async function looksLikeRfc822(blob) {
  const head = await blob.slice(0, 512).text();
  const firstLine = head.split(/\r?\n/, 1)[0] || "";
  return /^[A-Za-z][A-Za-z0-9.-]*:[ \t]?/.test(firstLine);
}

// --- Téléchargement ----------------------------------------------------------

// Récupère les octets nous-mêmes (plutôt que de laisser
// downloads.download aller chercher l'URL) pour vérifier la réponse avant
// d'écrire sur disque ; les octets validés passent par une blob URL.
// Par type d'élément : contrôle du contenu réel, nom lisible, extension.
// [SEC] Le contrôle de contenu est le dernier verrou avant le disque :
// rien n'est écrit si les octets ne ressemblent pas au format attendu.
const KINDS = {
  msg: {
    ext: "eml",
    check: looksLikeRfc822,
    title: subjectFromRfc822,
    prefix: (id, part) => (part ? `zimbra-mail-${id}-pj${part}` : `zimbra-mail-${id}`),
    invalid: "la réponse ne ressemble pas à un email"
  },
  contact: {
    ext: "vcf",
    check: (blob) => startsWithLine(blob, /^BEGIN:VCARD\r?\n/i),
    title: contactName,
    prefix: (id) => `zimbra-contact-${id}`,
    invalid: "la réponse ne ressemble pas à une vCard"
  },
  appt: {
    ext: "ics",
    check: (blob) => startsWithLine(blob, /^BEGIN:VCALENDAR\r?\n/i),
    title: appointmentTitle,
    prefix: (id) => `zimbra-rdv-${id}`,
    invalid: "la réponse ne ressemble pas à un fichier iCalendar"
  }
};

// Renvoie null en cas de succès, sinon un message d'erreur court.
async function downloadItem(origin, account, kind, id, part) {
  const spec = KINDS[kind];
  const response = await fetch(buildDownloadUrl(origin, account, kind, id, part), {
    credentials: "include"
  }).catch((err) => ({ fetchError: err }));

  if (response.fetchError) return `requête impossible (${response.fetchError.message})`;
  if (!response.ok) return `le serveur a répondu ${response.status}`;
  if (looksLikeLoginRedirect(response)) return "session Zimbra probablement expirée";

  const blob = await response.blob();
  if (!(await spec.check(blob))) return spec.invalid;

  const filename = filenameFromSubject(spec.prefix(id, part), await spec.title(blob), spec.ext);

  const blobUrl = URL.createObjectURL(blob);
  try {
    await browser.downloads.download({ url: blobUrl, filename, saveAs: false });
    return null;
  } catch (err) {
    return err.message;
  } finally {
    // Laisse le temps au téléchargement de démarrer avant de libérer la
    // mémoire. Si l'event page se suspend avant 30 s, la révocation a lieu
    // à sa mort — fuite bornée, sans impact.
    setTimeout(() => URL.revokeObjectURL(blobUrl), 30000);
  }
}

const MAX_ITEMS = 200;

async function handleDownloadRequest(msg, sender) {
  let origin;
  try {
    const url = new URL(sender.url);
    if (url.protocol !== "https:") return;
    origin = url.origin;
  } catch (err) {
    return;
  }

  // [SEC] Aucune requête vers une origine non autorisée par l'utilisateur.
  if (!(await isGrantedOrigin(origin))) return;

  if (!isValidAccount(msg.account) || !Array.isArray(msg.items) ||
      msg.items.length === 0 || msg.items.length > MAX_ITEMS) {
    notify("Zimbra EML Downloader", "Demande de téléchargement invalide — refusée.");
    return;
  }

  const items = [];
  for (const it of msg.items) {
    const part = it && it.part != null ? it.part : null;
    const kind = it && it.kind;
    if (!it || !Object.hasOwn(KINDS, kind) || !isValidZimbraId(it.id) ||
        (part !== null && (kind !== "msg" || !isValidPartNumber(part)))) {
      notify("Zimbra EML Downloader", "Élément invalide — téléchargement refusé.");
      return;
    }
    items.push({ kind, id: it.id, part });
  }

  // Séquentiel : pas de rafale de requêtes vers le serveur pour une grosse
  // conversation.
  const failures = [];
  for (const { kind, id, part } of items) {
    const error = await downloadItem(origin, msg.account, kind, id, part);
    if (error) failures.push(`${part ? `${id} (PJ ${part})` : id} : ${error}`);
  }

  if (failures.length > 0) {
    const ok = items.length - failures.length;
    notify(
      "Zimbra EML Downloader — erreur",
      (ok > 0 ? `${ok} fichier(s) téléchargé(s), ${failures.length} échec(s).\n` : "") +
        failures.slice(0, 3).join("\n") +
        (failures.length > 3 ? `\n… et ${failures.length - 3} autre(s)` : "") +
        (failures.some((f) => f.includes("session")) ? "\nReconnectez-vous puis réessayez." : "")
    );
  }
}

browser.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || msg.type !== "zeml-download" || !sender.tab || !sender.url) return;
  handleDownloadRequest(msg, sender).catch((err) =>
    notify("Zimbra EML Downloader — erreur", err.message)
  );
});
