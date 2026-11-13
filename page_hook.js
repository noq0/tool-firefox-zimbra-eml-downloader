// Zimbra EML Downloader — page_hook.js (monde MAIN, contexte JS de Zimbra)
//
// Ajoute "Télécharger en .eml / .vcf / .ics" dans les menus de Zimbra, en
// passant par les mêmes objets que Zimbra utilise lui-même — rien n'est
// deviné depuis le HTML :
//
//   - Menu "Actions" de la barre d'outils (mail ouvert, .eml joint ouvert,
//     volet de lecture) : accroché à ZmBaseController._actionsButtonListener,
//     appelé par Zimbra à chaque ouverture du menu Actions.
//   - Menu clic droit de la liste des mails : accroché à l'événement
//     "onMailActionMenuResetOperations", que Zimbra envoie aux zimlets
//     juste avant d'afficher ce menu.
//   - Menu clic droit des Contacts (.vcf) et du Calendrier (.ics) :
//     accroché à l'ouverture du menu (ZmPopupMenu.popup), filtré sur le
//     menu clic droit du contrôleur courant.
//
// Les identifiants viennent de la même source que "Montrer l'original"
// (ZmMailListController._showMsgSource : msg.id + msg.partId) et que le
// zimlet Downloader (sélection : id des messages, msgIds des
// conversations). Le téléchargement lui-même est fait par le background
// de l'extension, via l'API REST /home/<compte>/?id=…[&part=…].
//
// Ce script ne fait AUCUNE requête réseau : il transmet {compte, liste
// d'ids} au content script (monde isolé) par un CustomEvent, qui relaie
// au background. Tout est revalidé là-bas.
//
// Robustesse : chaque point d'accroche appelle TOUJOURS la fonction
// d'origine de Zimbra, même si notre code lève une exception — une panne
// de l'extension ne doit jamais casser un menu Zimbra.

(function () {
  "use strict";

  const OP = "ZEML_DOWNLOAD";
  const LABEL = "Télécharger en .eml";
  const LABELS = {
    msg: "Télécharger en .eml",
    contact: "Télécharger en .vcf",
    appt: "Télécharger en .ics"
  };
  const EVENT = "zeml-download-request";
  const MAX_ITEMS = 200;

  if (window.__zemlHookInstalled) return;

  function log(...args) {
    try { console.debug("[Zimbra EML Downloader]", ...args); } catch (e) { /* ignore */ }
  }

  function status(text, warning) {
    try {
      appCtxt.setStatusMsg(text, warning ? ZmStatusView.LEVEL_WARNING : ZmStatusView.LEVEL_INFO);
    } catch (e) { /* ignore */ }
  }

  // --- Collecte des messages à télécharger --------------------------------

  // Id de message Zimbra local : numérique. Un id "compte:123" (dossier
  // partagé) ou autre est refusé ici puis, de toute façon, en background.
  function normId(id) {
    const s = String(id);
    if (/^-\d+$/.test(s)) return s.slice(1); // conversation à un seul message : id négatif
    return /^\d+$/.test(s) ? s : null;
  }

  function msgTarget(msg) {
    const id = msg && normId(msg.id);
    if (!id) return null;
    return { kind: "msg", id, part: msg.partId ? String(msg.partId) : null };
  }

  // Contacts et rendez-vous : comme le zimlet Downloader (ZmContact → vcf,
  // ZmAppt → ics, id de l'élément). Les contacts de l'annuaire global
  // (GAL) ou d'un carnet partagé n'ont pas d'id numérique local : exclus.
  function itemKind(item) {
    if (!item) return null;
    if (item.type === ZmItem.MSG) return "msg";
    if (item.type === ZmItem.CONV) return "conv";
    if (item.type === ZmItem.CONTACT && !item.isGal) return "contact";
    if (item.type === ZmItem.APPT) return "appt";
    return null;
  }

  function simpleId(id) {
    const s = String(id);
    return /^\d+$/.test(s) ? s : null;
  }

  function convMsgIds(conv) {
    return new Promise((resolve) => {
      if (conv.msgIds && conv.msgIds.length) return resolve(conv.msgIds.slice());
      if (/^-\d+$/.test(String(conv.id))) return resolve([String(conv.id).slice(1)]);
      try {
        conv.load({}, new AjxCallback(null, () => resolve((conv.msgIds || []).slice())));
      } catch (e) {
        resolve([]);
      }
    });
  }

  function isZmMsgController(ctrl) {
    return typeof ZmMsgController === "function" && ctrl instanceof ZmMsgController;
  }

  function selectedItems(ctrl) {
    if (!ctrl) return [];
    // Mail ouvert seul (dont un .eml joint ouvert) : un seul message, celui
    // que "Montrer l'original" utiliserait.
    if (isZmMsgController(ctrl)) return [ctrl.getMsg()].filter(Boolean);
    try {
      const items = ctrl.getItems && ctrl.getItems();
      if (items && items.length) return items;
    } catch (e) { /* ignore */ }
    const msg = ctrl.getMsg && ctrl.getMsg();
    return msg ? [msg] : [];
  }

  function isDownloadable(item) {
    const kind = itemKind(item);
    if (kind === "msg" || kind === "conv") return true;
    if (kind === "contact" || kind === "appt") return simpleId(item.id) !== null;
    return false;
  }

  async function collectTargets(ctrl) {
    const targets = [];
    for (const item of selectedItems(ctrl)) {
      const kind = itemKind(item);
      if (kind === "msg") {
        const t = msgTarget(item);
        if (t) targets.push(t);
      } else if (kind === "conv") {
        for (const id of await convMsgIds(item)) {
          const n = normId(id);
          if (n) targets.push({ kind: "msg", id: n, part: null });
        }
      } else if (kind === "contact" || kind === "appt") {
        const id = simpleId(item.id);
        if (id) targets.push({ kind, id, part: null });
      }
    }
    // Dédoublonnage (un message peut apparaître via sa conversation et seul)
    const seen = new Set();
    return targets.filter((t) => {
      const k = `${t.kind}:${t.id}:${t.part || ""}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  }

  async function onDownload(ctrl) {
    try {
      ctrl = ctrl || appCtxt.getCurrentController();
      const targets = await collectTargets(ctrl);
      if (targets.length === 0) {
        status("Rien de téléchargeable dans la sélection.", true);
        return;
      }
      if (targets.length > MAX_ITEMS) {
        status(`Sélection trop grande (${targets.length} éléments, maximum ${MAX_ITEMS}).`, true);
        return;
      }
      const account = appCtxt.getActiveAccount().name;
      document.dispatchEvent(new CustomEvent(EVENT, {
        detail: JSON.stringify({ account, items: targets })
      }));
      status(targets.length === 1
        ? "Téléchargement en cours…"
        : `Téléchargement de ${targets.length} fichiers…`);
    } catch (e) {
      log("échec", e);
      status("Téléchargement impossible (voir la console).", true);
    }
  }

  // --- Entrée de menu -------------------------------------------------------

  function ensureMenuItem(menu, ctrl) {
    if (!menu || typeof menu.getOp !== "function") return;
    let item = menu.getOp(OP);
    if (!item) {
      let index;
      const showOrig = menu.getOp(ZmOperation.SHOW_ORIG);
      if (showOrig && menu.getChildren) {
        const pos = menu.getChildren().indexOf(showOrig);
        if (pos >= 0) index = pos + 1; // juste sous "Montrer l'original"
      }
      item = menu.createOp(OP, { text: LABEL, image: "Message", index });
      item.addSelectionListener(new AjxListener(null, () => onDownload(item.__zemlCtrl)));
    }
    // Le menu clic droit de la liste est partagé : on mémorise le
    // contrôleur courant à chaque affichage.
    item.__zemlCtrl = ctrl;
    let enabled = false;
    let label = LABEL;
    try {
      const items = selectedItems(ctrl);
      enabled = items.some(isDownloadable);
      const kinds = new Set(items.map(itemKind).filter(Boolean));
      if (kinds.size === 1) label = LABELS[[...kinds][0]] || LABEL; // conv → .eml (défaut)
    } catch (e) { /* ignore */ }
    try { item.setText(label); } catch (e) { /* ignore */ }
    item.setEnabled(enabled);
  }

  function isContactOrCalController(ctrl) {
    return !!(ctrl && (ctrl.isZmContactListController || ctrl.isZmCalViewController));
  }

  // --- Points d'accroche ----------------------------------------------------

  function install() {
    if (window.__zemlHookInstalled) return;
    window.__zemlHookInstalled = true;

    try {
      ZmOperation.registerOp(OP, { text: LABEL, image: "Message" });
    } catch (e) { /* facultatif */ }

    // 1) Menu "Actions" de la barre d'outils.
    const origActions = ZmBaseController.prototype._actionsButtonListener;
    ZmBaseController.prototype._actionsButtonListener = function () {
      try {
        const toolbar = this.getCurrentToolbar && this.getCurrentToolbar();
        const menu = toolbar && toolbar.getActionsMenu && toolbar.getActionsMenu();
        ensureMenuItem(menu, this);
      } catch (e) {
        log("menu Actions", e);
      }
      return origActions.apply(this, arguments);
    };

    // 2) Menu clic droit de la liste des mails.
    const origNotify = ZmAppCtxt.prototype.notifyZimlets;
    ZmAppCtxt.prototype.notifyZimlets = function (event, args) {
      try {
        if (event === "onMailActionMenuResetOperations" && Array.isArray(args)) {
          ensureMenuItem(args[1], args[0]);
        }
      } catch (e) {
        log("menu clic droit", e);
      }
      return origNotify.apply(this, arguments);
    };

    // 3) Menu clic droit des Contacts et du Calendrier : ces applications
    // n'envoient pas d'événement zimlet avant l'affichage, on s'accroche
    // donc à l'ouverture du menu — uniquement pour LE menu clic droit du
    // contrôleur courant (ctrl._actionMenu) ; tous les autres menus de
    // Zimbra passent sans être touchés.
    const origPopup = ZmPopupMenu.prototype.popup;
    ZmPopupMenu.prototype.popup = function () {
      try {
        const ctrl = appCtxt.getCurrentController();
        if (isContactOrCalController(ctrl) && ctrl._actionMenu === this) {
          ensureMenuItem(this, ctrl);
        }
      } catch (e) {
        log("menu contacts/calendrier", e);
      }
      return origPopup.apply(this, arguments);
    };

    log("installé");
  }

  // Zimbra charge son code par paquets après la page : on attend que les
  // classes nécessaires existent (2 minutes au plus).
  const REQUIRED = ["appCtxt", "ZmAppCtxt", "ZmBaseController", "ZmOperation",
                    "ZmItem", "AjxListener", "AjxCallback", "ZmStatusView",
                    "ZmPopupMenu"];
  let tries = 0;
  const timer = setInterval(() => {
    if (REQUIRED.every((name) => typeof window[name] !== "undefined")) {
      clearInterval(timer);
      try { install(); } catch (e) { log("installation impossible", e); }
    } else if (++tries > 240) {
      clearInterval(timer); // pas une page Zimbra (ou pas le client Classic)
    }
  }, 500);
})();
