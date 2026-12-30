// ===== Auth MonTube — comptes utilisateurs (localStorage) =====
// NB : démo statique, les comptes sont stockés dans le navigateur de chaque visiteur.

const USERS_KEY = "montube_users";
const SESSION_KEY = "montube_session";

function getUsers() {
  try { return JSON.parse(localStorage.getItem(USERS_KEY)) || []; }
  catch { return []; }
}
function saveUsers(list) { localStorage.setItem(USERS_KEY, JSON.stringify(list)); }

// ===== Artistes inscrits intégrés au classement officiel =====
// Chaque compte inscrit compte comme un artiste du classement : sa position
// se base sur les likes et les vues reçus par ses morceaux publiés.
function artistesInscrits() {
  let users = [];
  try { users = getUsers(); } catch {}
  const demo = typeof artistes !== "undefined" ? artistes : [];
  return users
    // On exclut les comptes dont le pseudo reprend un nom déjà dans les données démo
    .filter(u => u.pseudo && !demo.some(d => String(d.nom).toLowerCase() === String(u.pseudo).toLowerCase()))
    .map(u => {
      const stats = typeof statsArtiste === "function" ? statsArtiste(u.pseudo) : { points: 0, likes: 0, vues: 0 };
      return {
        nom: u.pseudo,
        type: u.type === "pro" ? "pro" : "amateur",
        role: u.role === "beatmaker" ? "beatmaker" : "chanteur",
        genre: u.genre || "—",
        followers: 0,
        ecoutes: stats.vues || 0,
        points: 0,                   // pas de points de base pour un compte inscrit
        pointsLike: stats.points || 0, // bonus réel = likes × 10 + vues × 2
        nbVues: stats.vues || 0,
        emoji: estUrlAvatar(u.avatar) ? `<img class="avatar-emoji-img" src="${esc(u.avatar)}" alt="" referrerpolicy="no-referrer">` : (u.avatar || (u.role === "beatmaker" ? "🏆" : "🎤")),
        youtube: normaliserYoutube(u.youtube || u.lien || ""),
        inscrit: true                // marqueur : ligne venant d'un compte inscrit
      };
    });
}

// Un avatar peut être une URL (photo Google/Facebook) ou un emoji.
// Dans les listes/classements, on l'affiche en petite image si c'est une URL.
function estUrlAvatar(a) { return /^https?:\/\//i.test(String(a || "")); }

// Petit hash "maison" (démo — jamais de vrai mot de passe en clair ni en production !)
function hashMdp(mdp) {
  let h = 0;
  const s = "MonTube::2025::" + mdp;
  for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return "h" + Math.abs(h).toString(36);
}

function sessionUser() {
  try {
    const s = JSON.parse(localStorage.getItem(SESSION_KEY));
    if (!s) return null;
    return getUsers().find(u => u.email === s.email) || null;
  } catch { return null; }
}
function setSession(email) { localStorage.setItem(SESSION_KEY, JSON.stringify({ email, date: Date.now() })); }
function clearSession() { localStorage.removeItem(SESSION_KEY); }

function majUser(email, champs) {
  const list = getUsers();
  const i = list.findIndex(u => u.email === email);
  if (i > -1) { list[i] = { ...list[i], ...champs }; saveUsers(list); }
  return sessionUser();
}
function supprimerUser(email) {
  saveUsers(getUsers().filter(u => u.email !== email));
  clearSession();
}

// ===== Champ YouTube : accepte un ID ou n'importe quelle URL YouTube =====
// Formes acceptées : "9bZkp7q1rfo", https://www.youtube.com/watch?v=ID,
// https://youtu.be/ID, https://www.youtube.com/shorts/ID, .../embed/ID
function normaliserYoutube(champ) {
  const s = String(champ || "").trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s; // ID brut
  const m = s.match(/(?:v=|youtu\.be\/|shorts\/|embed\/)([A-Za-z0-9_-]{11})/);
  return m ? m[1] : "";
}

// Affiche le bon bouton dans le header de toutes les pages
// ===== Connexion Google (OAuth 2.0 — Google Identity Services) =====
const GOOGLE_CLIENT_ID = "8891469236-mgvsq14dk8c340tictj6c1inbmgie7e3.apps.googleusercontent.com";

// Décode le JWT renvoyé par Google (payload only — la vérification de signature
// est faite par Google elle-même avant de nous donner le credential).
function decodeJwtGoogle(jwt) {
  try {
    const part = jwt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const json = decodeURIComponent(escape(atob(part)));
    return JSON.parse(json);
  } catch { return null; }
}

// Appelée par Google GIS après un clic sur « Continuer avec Google »
function connexionGoogle(credential) {
  try {
    const p = decodeJwtGoogle(credential);
    if (!p || !p.email) throw new Error("credential invalide");
    const email = String(p.email).toLowerCase();
    let list = getUsers();
    let u = list.find(x => String(x.email).toLowerCase() === email);
    if (!u) {
      // Nouveau compte lié à Google : pseudo et photo récupérés automatiquement
      u = {
        pseudo: p.name || p.given_name || email.split("@")[0],
        email,
        mdp: null,                  // compte Google : pas de mot de passe local
        googleId: p.sub,
        avatar: p.picture || "🎤",
        role: "chanteur",
        type: "amateur",
        bio: "",
        genre: "Hip-Hop",
        genresFavoris: [],
        creeLe: new Date().toISOString(),
      };
      list.push(u);
      saveUsers(list);
    } else if (!u.googleId) {
      // Compte existant : on lie le compte Google (connexion rapide ensuite)
      majUser(email, { googleId: p.sub, avatar: u.avatar || p.picture || "🎤" });
    }
    setSession(email);
    majHeaderAuth();
    if (typeof renderCompte === "function") renderCompte();
    const err = document.getElementById("google-erreur");
    if (err) err.textContent = "";
  } catch (e) {
    const err = document.getElementById("google-erreur");
    if (err) err.textContent = "Connexion Google impossible (" + (e && e.message || e) + "). Utilise le lien « Continuer avec Google (sans popup) » ci-dessous.";
    console.error("Google:", e);
  }
}

// Secours sans popup : redirection OAuth vers Google puis retour sur la page
function connexionGoogleRedirect() {
  const params = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    redirect_uri: location.origin + location.pathname,
    response_type: 'id_token',
    scope: 'openid email profile',
    prompt: 'select_account',
  });
  location.href = 'https://accounts.google.com/o/oauth2/v2/auth?' + params.toString();
}
window.connexionGoogleRedirect = connexionGoogleRedirect;

// Au chargement : si Google nous renvoie un id_token dans l'URL, on connecte
(function () {
  if (location.hash.indexOf('id_token=') !== -1) {
    const t = new URLSearchParams(location.hash.slice(1)).get('id_token');
    if (t) {
      history.replaceState(null, '', location.pathname + location.search);
      // petit délai pour que loginWithGoogle soit dispo
      setTimeout(function () { connexionGoogle(t); }, 300);
    }
  }
})();
window.connexionGoogle = connexionGoogle;
window.handleGoogleCredential = connexionGoogle;

// Initialise le bouton Google dès que le script GSI est chargé (avec retries)
function initGoogleAuth() {
  if (!window.google || !google.accounts || !google.accounts.id) { setTimeout(initGoogleAuth, 300); return; }
  google.accounts.id.initialize({
    client_id: GOOGLE_CLIENT_ID,
    callback: connexionGoogle,
    auto_select: false,
    cancel_on_tap_outside: true,
  });
  document.querySelectorAll(".google-btn-slot").forEach(el => {
    el.innerHTML = "";
    try {
      google.accounts.id.renderButton(el, { theme: "filled_blue", size: "large", shape: "pill", text: "continue_with", width: 300 });
    } catch (e) { console.error("Google renderButton:", e); }
    // Lien de secours sans popup (toujours visible)
    const lien = document.createElement("a");
    lien.href = "#";
    lien.textContent = "Continuer avec Google (sans popup)";
    lien.style.cssText = "display:inline-block;margin-top:10px;color:#8ab4f8;font-size:14px;text-decoration:underline;cursor:pointer;";
    lien.onclick = function (e) { e.preventDefault(); connexionGoogleRedirect(); };
    el.appendChild(lien);
  });
}
document.addEventListener("DOMContentLoaded", initGoogleAuth);

// Affiche le bon bouton dans le header de toutes les pages
function majHeaderAuth() {
  const slot = document.getElementById("auth-slot");
  if (!slot) return;
  const u = sessionUser();
  if (u) {
    const avatar = estUrlAvatar(u.avatar)
      ? `<img src="${esc(u.avatar)}" class="avatar-mini" alt="" referrerpolicy="no-referrer" style="width:20px;height:20px;border-radius:50%;object-fit:cover;vertical-align:middle;">`
      : "👤";
    slot.innerHTML = `<a href="compte.html" class="btn-upload btn-compte" title="Mon compte">${avatar} ${u.pseudo}</a>`;
  } else {
    slot.innerHTML = `<a href="compte.html" class="btn-upload">👤 Créer un compte</a>`;
  }
}
document.addEventListener("DOMContentLoaded", majHeaderAuth);