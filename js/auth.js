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
// ===== MODÉRATION : liste de comptes bannis (js/banlist.json — remplie via config.Montube) =====
let BANLIST = [];
(function chargerBanlist() {
  try {
    const xhr = new XMLHttpRequest();
    xhr.open("GET", "js/banlist.json?t=" + Date.now(), false);
    xhr.send();
    if (xhr.status === 200 || xhr.status === 0) BANLIST = JSON.parse(xhr.responseText) || [];
  } catch (e) { BANLIST = []; }
})();
function estBanni(...champs) {
  const liste = BANLIST.map(s => String(s).trim().toLowerCase()).filter(Boolean);
  return champs.some(c => c && liste.includes(String(c).trim().toLowerCase()));
}
