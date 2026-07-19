// Popup — gestion des permissions optionnelles par domaine.
//
// Sécurité de la saisie : le domaine tapé par l'utilisateur est validé
// par un motif de nom d'hôte strict avant d'être inséré dans un pattern
// d'origine. Impossible d'y glisser un chemin, un port exotique, un
// wildcard ou des caractères de contrôle.

const HOSTNAME_RE = /^(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/i;

const input = document.getElementById("domain");
const grantBtn = document.getElementById("grant");
const statusEl = document.getElementById("status");
const grantedList = document.getElementById("granted");

function setStatus(message, ok) {
  statusEl.textContent = message;
  statusEl.className = ok ? "ok" : "err";
}

function normalizeDomain(raw) {
  let d = raw.trim().toLowerCase();
  d = d.replace(/^https?:\/\//, "").replace(/\/.*$/, ""); // tolère une URL collée
  return d;
}

async function refreshGrantedList() {
  const perms = await browser.permissions.getAll();
  const origins = (perms.origins || []).filter((o) => o !== "<all_urls>");
  grantedList.textContent = "";

  if (origins.length === 0) {
    const li = document.createElement("li");
    li.className = "empty";
    li.textContent = "Aucun domaine autorisé pour l'instant.";
    grantedList.appendChild(li);
    return;
  }

  for (const origin of origins) {
    const li = document.createElement("li");
    const label = document.createElement("span");
    label.textContent = origin.replace(/^https:\/\//, "").replace(/\/\*$/, "");
    const btn = document.createElement("button");
    btn.className = "revoke";
    btn.textContent = "✕ révoquer";
    btn.addEventListener("click", async () => {
      await browser.permissions.remove({ origins: [origin] });
      refreshGrantedList();
    });
    li.appendChild(label);
    li.appendChild(btn);
    grantedList.appendChild(li);
  }
}

grantBtn.addEventListener("click", async () => {
  const domain = normalizeDomain(input.value);

  if (!HOSTNAME_RE.test(domain)) {
    setStatus("Nom de domaine invalide (attendu : webmail.mondomaine.fr).", false);
    return;
  }

  const origin = `https://${domain}/*`;
  try {
    // Déclenche la boîte de dialogue native de Firefox. L'octroi n'est
    // effectif que si l'utilisateur confirme dans CETTE boîte-là.
    const granted = await browser.permissions.request({ origins: [origin] });
    if (granted) {
      setStatus(`${domain} autorisé.`, true);
      input.value = "";
    } else {
      setStatus("Autorisation refusée dans la boîte de dialogue Firefox.", false);
    }
  } catch (err) {
    setStatus(`Erreur : ${err.message}`, false);
  }
  refreshGrantedList();
});

input.addEventListener("keydown", (e) => {
  if (e.key === "Enter") grantBtn.click();
});

refreshGrantedList();
