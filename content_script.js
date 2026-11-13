// Zimbra EML Downloader — content_script.js (monde isolé)
//
// Simple relais : page_hook.js (monde MAIN, contexte de Zimbra) émet un
// CustomEvent "zeml-download-request" quand l'utilisateur clique sur
// "Télécharger en .eml/.vcf/.ics" ; ce script vérifie la forme du message et le
// transmet au background, seul à faire des requêtes et à écrire sur
// disque.
//
// Le contenu vient du contexte de la page : donnée non fiable. On ne
// laisse passer que des chaînes courtes à la forme attendue ; le
// background revalide de toute façon chaque champ.

const EVENT = "zeml-download-request";
const MAX_ITEMS = 200;

function parseRequest(detail) {
  if (typeof detail !== "string" || detail.length > 50000) return null;
  let data;
  try {
    data = JSON.parse(detail);
  } catch (err) {
    return null;
  }
  if (!data || typeof data.account !== "string" || !Array.isArray(data.items)) return null;
  if (data.items.length === 0 || data.items.length > MAX_ITEMS) return null;
  const items = [];
  for (const it of data.items) {
    if (!it || typeof it.id !== "string") return null;
    if (!["msg", "contact", "appt"].includes(it.kind)) return null;
    if (it.part !== null && typeof it.part !== "string") return null;
    items.push({ kind: it.kind, id: it.id, part: it.part });
  }
  return { account: data.account, items };
}

document.addEventListener(EVENT, (ev) => {
  const req = parseRequest(ev.detail);
  if (!req) return;
  browser.runtime.sendMessage({ type: "zeml-download", account: req.account, items: req.items });
});
