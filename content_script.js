// Zimbra EML Downloader — content script
//
// Reçoit du background l'ID technique de l'élément DOM sur lequel
// l'utilisateur a fait un clic droit (targetElementId, fourni par
// browser.menus.onShown), le résout en élément réel via
// browser.menus.getTargetElement, puis remonte l'arbre DOM pour trouver
// l'ID du message Zimbra.
//
// HEURISTIQUE (à calibrer si ça échoue sur une instance donnée) : le
// toolkit Ajax de Zimbra Classic identifie généralement les lignes de
// la liste de mails via un attribut id/href/data-* se terminant par une
// suite de chiffres. On cherche ce motif dans l'élément cliqué puis ses
// parents (jusqu'à 8 niveaux).
//
// Si rien n'est trouvé sur votre instance : ouvrez les DevTools (F12),
// clic droit sur une ligne de mail > Inspecter, et repérez l'attribut
// "id" du <tr> ou <div> englobant, puis adaptez la regex de
// extractIdFromElement en conséquence.

function extractIdFromElement(el) {
  let node = el;
  for (let depth = 0; depth < 8 && node; depth++) {
    if (node.id) {
      const m = node.id.match(/(\d{3,})/);
      if (m) return m[1];
    }
    if (node.getAttribute) {
      for (const attr of ["data-id", "data-msg-id", "data-item-id"]) {
        const v = node.getAttribute(attr);
        if (v && /^\d+$/.test(v)) return v;
      }
      const href = node.getAttribute("href");
      if (href) {
        const m = href.match(/[?&]id=(\d+)/);
        if (m) return m[1];
      }
    }
    node = node.parentElement;
  }
  return null;
}

// Fallback : sur la page "Montrer l'original", l'ID n'est dans aucun
// attribut DOM — seulement dans l'URL de la page elle-même
// (.../service/home/~/?auth=co&view=text&id=23020). On le récupère là.
function extractIdFromLocation() {
  try {
    const id = new URL(window.location.href).searchParams.get("id");
    if (id && /^\d+$/.test(id)) return id;
  } catch (err) {
    /* ignore */
  }
  return null;
}

browser.runtime.onMessage.addListener((msg) => {
  if (msg.type !== "zimbra-eml-resolve") return;

  browser.menus.getTargetElement(msg.targetElementId).then((el) => {
    const id = (el && extractIdFromElement(el)) || extractIdFromLocation();
    if (id) {
      browser.runtime.sendMessage({ type: "zimbra-eml-id-found", id });
    }
  });
});
