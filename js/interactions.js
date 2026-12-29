// ===== Interactions : likes 👍 et vues 👁 =====
// Règle : UN SEUL like et UNE SEULE vue par compte et par titre.
// Stockage localStorage : { "idDuTitre": ["email1", "email2", ...] }

const LS_LIKES = "mt_likes";
const LS_VUES = "mt_views";
const LS_TITRES = "mt_tt"; // { idDuTitre : "nom de l'artiste" } pour le classement

// ===== Barème du classement =====
// Un 👍 like rapporte PLUS de points qu'une 👁 vue.
const PTS_LIKE = 10; // points gagnés par l'artiste pour chaque 👍
const PTS_VUE = 2;   // points gagnés par l'artiste pour chaque 👁 (vaut moins qu'un like)

function echapArtiste(s) {
  return String(s || "").replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

function _lireCle(cle) {
  try { return JSON.parse(localStorage.getItem(cle)) || {}; } catch { return {}; }
}
function _ecrireCle(cle, data) {
  localStorage.setItem(cle, JSON.stringify(data));
}
function _slug(id) {
  return String(id).replace(/[^A-Za-z0-9_-]/g, "_");
}

// ---------- Likes ----------
function listeLikes(id) { return _lireCle(LS_LIKES)[id] || []; }
function aDejaLike(id) {
  const u = sessionUser();
  return !!(u && listeLikes(id).includes(u.email));
}
function nbLikes(id) { return listeLikes(id).length; }

function basculerLike(id, artiste) {
  const u = sessionUser();
  if (!u) {
    _toast("🔒 Connecte-toi pour mettre un pouce bleu 👍");
    return;
  }
  if (aDejaLike(id)) {
    _toast("Tu as déjà liké ce titre 👍 (1 like par compte)");
    return;
  }
  const data = _lireCle(LS_LIKES);
  data[id] = data[id] || [];
  data[id].push(u.email);
  _ecrireCle(LS_LIKES, data);
  enregistrerArtisteTitre(id, artiste);
  _rafraichirCompteurs(id);
  _toast(artiste ? `👍 +${PTS_LIKE} pts pour ${artiste} !` : "👍 Merci pour ton like !");
}

// ===== Points du classement (likes > vues) =====
function _lireTitres() {
  try { return JSON.parse(localStorage.getItem(LS_TITRES)) || {}; } catch { return {}; }
}
function enregistrerArtisteTitre(id, artiste) {
  if (!artiste) return;
  const t = _lireTitres();
  if (t[id] !== artiste) {
    t[id] = artiste;
    localStorage.setItem(LS_TITRES, JSON.stringify(t));
  }
}
// Compte les likes et vues reçus par un artiste (tous ses titres confondus)
function statsArtiste(nom) {
  const cible = String(nom).toLowerCase();
  const titres = _lireTitres();
  const likesMap = _lireCle(LS_LIKES);
  const vuesMap = _lireCle(LS_VUES);
  let likes = 0, vues = 0;
  for (const id in titres) {
    if (String(titres[id]).toLowerCase() !== cible) continue;
    likes += (likesMap[id] || []).length;
    vues += (vuesMap[id] || []).length;
  }
  return { likes, vues, points: likes * PTS_LIKE + vues * PTS_VUE };
}

// ---------- Vues ----------
function listeVues(id) { return _lireCle(LS_VUES)[id] || []; }
function aDejaVu(id) {
  const u = sessionUser();
  return !!(u && listeVues(id).includes(u.email));
}
function nbVues(id) { return listeVues(id).length; }

function marquerVue(id, artiste) {
  const u = sessionUser();
  if (!u) return; // pas de compte : pas de vue comptabilisée
  if (aDejaVu(id)) return;
  const data = _lireCle(LS_VUES);
  data[id] = data[id] || [];
  data[id].push(u.email);
  _ecrireCle(LS_VUES, data);
  enregistrerArtisteTitre(id, artiste);
  _rafraichirCompteurs(id);
}

// ---------- Identifiants de titres ----------
function idTitreDemo(m) {
  return "demo:" + _slug((m.titre || "") + "|" + (m.artiste || ""));
}
function idTitreUpload(t) {
  return "idb:" + t.id;
}

// ---------- Affichage ----------
// Barre 👍 likes + 👁 vues à placer sous chaque titre
function htmlStats(id) {
  const s = _slug(id);
  return `
    <div class="stats-bar">
      <button type="button" class="like-btn${aDejaLike(id) ? " liked" : ""}"
              id="like-btn-${s}" onclick="event.stopPropagation(); basculerLike('${id}')">
        👍 <span id="likes-${s}">${nbLikes(id)}</span>
      </button>
      <span class="vues-badge" title="vues">👁 <span id="vues-${s}">${nbVues(id)}</span> vue${nbVues(id) > 1 ? "s" : ""}</span>
    </div>`;
}

function _rafraichirCompteurs(id) {
  const s = _slug(id);
  const likes = document.getElementById("likes-" + s);
  const vues = document.getElementById("vues-" + s);
  const btn = document.getElementById("like-btn-" + s);
  if (likes) likes.textContent = nbLikes(id);
  if (vues) vues.textContent = nbVues(id);
  if (btn && aDejaLike(id)) btn.classList.add("liked");
}

// ---------- Petit toast ----------
let _toastTimer = null;
function _toast(msg) {
  let t = document.getElementById("toast-msg");
  if (!t) {
    t = document.createElement("div");
    t.id = "toast-msg";
    t.className = "toast-msg";
    document.body.appendChild(t);
  }
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(_toastTimer);
  _toastTimer = setTimeout(() => t.classList.remove("show"), 2600);
}