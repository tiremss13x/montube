// ===== Page Compte — Créer un compte / Mon profil / Options / Préférences =====

const AVATARS = ["🎧", "🎤", "🎹", "🎸", "🥁", "🎺", "🎻", "🎷", "🎚️", "🎛️", "🔥", "⚡", "👑", "🚀", "💿", "🎶"];
const GENRES_LISTE = ["Pop", "Rock", "Électro", "Hip-Hop", "R&B", "Trap", "Rap", "Drill", "Reggae", "Dub", "Dubstep", "Folk", "Acoustique"];

let ongletActif = "profil";

// ---------- Utilitaires ----------
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, c =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// ---------- Liens externes : YouTube + toutes plateformes ----------
function youtubeId(url) {
  const m = String(url).match(
    /(?:youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|embed\/|live\/|v\/)|youtu\.be\/|music\.youtube\.com\/watch\?v=)([A-Za-z0-9_-]{11})/
  );
  return m ? m[1] : null;
}

function detecterPlateforme(url) {
  let h = "";
  try { h = new URL(url).hostname.replace(/^www\.|^m\./, "").toLowerCase(); } catch (e) {}
  if (h.includes("youtube.com") || h.includes("youtu.be")) return { nom: "YouTube", emoji: "▶️" };
  if (h.includes("soundcloud.com")) return { nom: "SoundCloud", emoji: "🔊" };
  if (h.includes("spotify.com")) return { nom: "Spotify", emoji: "🟢" };
  if (h.includes("instagram.com")) return { nom: "Instagram", emoji: "📸" };
  if (h.includes("tiktok.com")) return { nom: "TikTok", emoji: "🎵" };
  if (h.includes("twitter.com") || h.includes("x.com")) return { nom: "X / Twitter", emoji: "🐦" };
  if (h.includes("facebook.com")) return { nom: "Facebook", emoji: "📘" };
  if (h.includes("deezer.com")) return { nom: "Deezer", emoji: "🎶" };
  if (h.includes("apple.com") || h.includes("music.apple.com")) return { nom: "Apple Music", emoji: "🍎" };
  return h ? { nom: h, emoji: "🔗" } : { nom: "Lien", emoji: "🔗" };
}

// Aperçu en direct du champ YouTube dédié (miniature de la vidéo)
function apercuYoutube() {
  const id = normaliserYoutube(document.getElementById("pf-youtube").value);
  const zone = document.getElementById("pf-youtube-apercu");
  if (!id) { zone.innerHTML = ""; return; }
  zone.innerHTML = `✅ Vidéo YouTube enregistrée (ID : <code>${id}</code>). Aperçu :<br>
    <img class="yt-apercu" src="https://i.ytimg.com/vi/${id}/mqdefault.jpg" alt="Miniature YouTube" loading="lazy">`;
}

// Aperçu en direct pendant que l'on colle le lien
function apercuLien() {
  const url = document.getElementById("pf-lien").value.trim();
  const zone = document.getElementById("pf-lien-apercu");
  if (!url) { zone.innerHTML = ""; return; }
  const vid = youtubeId(url);
  if (vid) {
    zone.innerHTML = `✅ Lien YouTube reconnu ! Votre vidéo YouTube en introduction :<br>
      <iframe class="intro-video" src="https://www.youtube.com/embed/${vid}" title="Aperçu YouTube"
        allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture" allowfullscreen></iframe>`;
  } else {
    const p = detecterPlateforme(url);
    zone.innerHTML = `${p.emoji} Plateforme détectée : <strong>${esc(p.nom)}</strong>`;
  }
}
function afficherErreur(id, message) {
  const el = document.getElementById(id);
  el.textContent = message;
  el.classList.toggle("visible", !!message);
}

// ---------- Choix du mode : inscription ou connexion ----------
function modeAuth(mode) {
  document.getElementById("form-inscription").style.display = mode === "inscription" ? "" : "none";
  document.getElementById("form-connexion").style.display = mode === "connexion" ? "" : "none";
  document.getElementById("auth-title").textContent = mode === "inscription" ? "👤 Créer un compte" : "🔑 Se connecter";
  document.getElementById("btn-mode-inscription").classList.toggle("active", mode === "inscription");
  document.getElementById("btn-mode-connexion").classList.toggle("active", mode === "connexion");
}

// ---------- Inscription ----------
function inscription() {
  const pseudo = document.getElementById("insc-pseudo").value.trim();
  const email = document.getElementById("insc-email").value.trim().toLowerCase();
  const mdp = document.getElementById("insc-mdp").value;
  const mdp2 = document.getElementById("insc-mdp2").value;
  const role = document.getElementById("insc-role").value;
  const type = document.getElementById("insc-type").value;

  // Validations
  if (pseudo.length < 2) return afficherErreur("insc-erreur", "Le pseudo doit faire au moins 2 caractères.");
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return afficherErreur("insc-erreur", "Adresse email invalide.");
  if (typeof estBanni === "function" && estBanni(pseudo, email)) return afficherErreur("insc-erreur", "⛔ Ce pseudo ou cet email est banni du site MonTube.");
  if (getUsers().some(u => u.email === email)) return afficherErreur("insc-erreur", "Un compte existe déjà avec cet email. Connectez-vous !");
  if (mdp.length < 4) return afficherErreur("insc-erreur", "Le mot de passe doit faire au moins 4 caractères.");
  if (mdp !== mdp2) return afficherErreur("insc-erreur", "Les mots de passe ne correspondent pas.");
  afficherErreur("insc-erreur", "");

  // Création du compte
  const user = {
    pseudo, email,
    mdp: hashMdp(mdp),
    role, type,
    avatar: "🎧",
    bio: "",
    genre: "Hip-Hop",
    genresFavoris: [],
    creeLe: new Date().toISOString(),
  };
  saveUsers([...getUsers(), user]);
  setSession(email);
  majHeaderAuth();
  renderCompte();
}

// ---------- Connexion / Déconnexion ----------
function connexion() {
  const email = document.getElementById("conn-email").value.trim().toLowerCase();
  const mdp = document.getElementById("conn-mdp").value;
  const u = getUsers().find(x => x.email === email);
  if (!u || u.mdp !== hashMdp(mdp)) return afficherErreur("conn-erreur", "Email ou mot de passe incorrect.");
  if (typeof estBanni === "function" && estBanni(u.pseudo, email)) { setSession(null); return afficherErreur("conn-erreur", "⛔ Ce compte est banni du site MonTube."); }
  afficherErreur("conn-erreur", "");
  setSession(email);
  majHeaderAuth();
  renderCompte();
}
function deconnexion() {
  clearSession();
  majHeaderAuth();
  renderCompte();
}

// ---------- Rendu général ----------
function renderCompte() {
  const u = sessionUser();
  document.getElementById("vue-auth").style.display = u ? "none" : "";
  document.getElementById("vue-compte").style.display = u ? "" : "none";
  if (u) { renderBandeau(u); renderOnglet(u); }
}

function renderBandeau(u) {
  // L'avatar peut être un emoji OU une URL de photo (connexion Google/Facebook)
  const zoneAvatar = document.getElementById("pc-avatar");
  if (/^https?:\/\//i.test(String(u.avatar || ""))) {
    zoneAvatar.innerHTML = `<img class="avatar-photo" src="${esc(u.avatar)}" alt="Photo de ${esc(u.pseudo)}" referrerpolicy="no-referrer" style="width:48px;height:48px;border-radius:50%;object-fit:cover;display:block;">`;
  } else {
    zoneAvatar.textContent = u.avatar;
  }
  document.getElementById("pc-nom").textContent = u.pseudo;

  // Image carrée d'introduction + lien vers la plateforme
  const zoneLien = document.getElementById("pc-lien");
  const url = (u.lien || "").trim();
  const vid = url ? youtubeId(url) : null;
  if (url) {
    const p = detecterPlateforme(url);
    zoneLien.innerHTML = vid
      ? `<iframe class="intro-video" src="https://www.youtube.com/embed/${vid}" title="Ma vidéo ${p.nom}"
           allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture" allowfullscreen></iframe>
         <a class="intro-legende" href="${esc(url)}" target="_blank" rel="noopener">▶️ Ma vidéo ${p.nom}</a>`
      : `<a class="lien-bouton" href="${esc(url)}" target="_blank" rel="noopener">${p.emoji} ${esc(p.nom)}</a>`;
    zoneLien.style.display = "";
  } else {
    zoneLien.innerHTML = "";
    zoneLien.style.display = "none";
  }
  const badge = u.type === "pro" ? "PRO 🌟" : "AMATEUR 🚀";
  const roleTxt = u.role === "beatmaker" ? "🏆 Beatmaker" : "🎤 Chanteur / Artiste";
  document.getElementById("pc-meta").innerHTML = `${roleTxt} · <span class="badge badge-${u.type}">${badge}</span> · membre depuis ${new Date(u.creeLe || u.date || Date.now()).toLocaleDateString("fr-FR")}`;
}

function switchOnglet(onglet) {
  ongletActif = onglet;
  document.querySelectorAll("#vue-compte .sous-tab").forEach(b =>
    b.classList.toggle("active", b.dataset.onglet === onglet));
  renderOnglet(sessionUser());
}

function renderOnglet(u) {
  if (!u) return;
  const div = document.getElementById("onglet-contenu");
  if (ongletActif === "profil") div.innerHTML = vueProfil(u);
  else if (ongletActif === "options") div.innerHTML = vueOptions(u);
  else div.innerHTML = vuePreferences(u);
}

// ===================== SOUS-ONGLET 1 : MON PROFIL =====================
function vueProfil(u) {
  const emojis = AVATARS.map(a =>
    `<button class="emoji-btn ${a === u.avatar ? "choisi" : ""}" onclick="choisirAvatar('${a}')">${a}</button>`).join("");

  // Position au classement : artistes démo + TOUS les comptes inscrits (artistesInscrits)
  const _nb = a => Number(String(a.points).replace(/,/g, "")) + (a.pointsLike || 0);
  const classement = [...artistes, ...artistesInscrits()]
    .filter(a => a.role === u.role)
    .sort((x, y) => _nb(y) - _nb(x));
  const rang = classement.findIndex(a => a.inscrit && a.nom.toLowerCase() === u.pseudo.toLowerCase());

  return `
  <div class="form-card">
    <h3 class="form-titre">Mon avatar</h3>
    <div class="emoji-picker">${emojis}</div>

    <h3 class="form-titre">Mes informations</h3>
    <div class="form-group">
      <label>Pseudo</label>
      <input type="text" id="pf-pseudo" value="${esc(u.pseudo)}" maxlength="30">
    </div>
    <div class="form-group">
      <label>🔗 Mon lien externe (YouTube, SoundCloud, Instagram, TikTok, site perso…)</label>
      <input type="url" id="pf-lien" value="${esc(u.lien || "")}" placeholder="Ex : https://www.youtube.com/watch?v=..." oninput="apercuLien()">
      <p class="note" id="pf-lien-apercu"></p>
      <p class="note">💡 Un lien YouTube affiche votre <strong>vidéo en grand</strong> en haut de votre compte. Cliquez sur le titre : redirection vers la plateforme.</p>
    </div>
    <div class="form-group">
      <label>🎬 Ma vidéo YouTube mise en avant</label>
      <input type="text" id="pf-youtube" value="${esc(u.youtube || "")}" placeholder="Collez une URL YouTube (watch, youtu.be, shorts…) ou l'ID de la vidéo" oninput="apercuYoutube()">
      <p class="note" id="pf-youtube-apercu"></p>
      <p class="note">💡 Cette vidéo s'affiche en grand sur votre <strong>page artiste publique</strong> (<code>artiste.html?nom=votre-pseudo</code>) et dans le classement.</p>
    </div>
    <div class="form-group">
      <label>Mon genre principal</label>
      <select id="pf-genre">${GENRES_LISTE.map(g =>
        `<option ${g === u.genre ? "selected" : ""}>${g}</option>`).join("")}</select>
    </div>
    <div class="form-group">
      <label>Ma bio</label>
      <textarea id="pf-bio" rows="3" maxlength="200" placeholder="Présentez-vous en quelques mots…">${esc(u.bio)}</textarea>
    </div>
    <p class="form-erreur" id="pf-erreur"></p>
    <button class="btn-grand" onclick="sauvegarderProfil()">Enregistrer ✅</button>
  </div>

  <div class="form-card">
    <h3 class="form-titre">📊 Mes stats (classement officiel)</h3>
    <div class="stats-grid">
      <div class="stat"><div class="stat-val">${rang > -1 ? ["🥇", "🥈", "🥉"][rang] || rang + 1 : "—"}</div><div class="stat-nom">Position</div></div>
      <div class="stat"><div class="stat-val">${rang > -1 ? _nb(classement[rang]).toLocaleString("fr-FR") : "—"}</div><div class="stat-nom">Points</div></div>
      <div class="stat"><div class="stat-val">${rang > -1 ? classement[rang].followers.toLocaleString("fr-FR") : "—"}</div><div class="stat-nom">Abonnés</div></div>
      <div class="stat"><div class="stat-val">${rang > -1 ? classement[rang].ecoutes.toLocaleString("fr-FR") : "—"}</div><div class="stat-nom">Écoutes</div></div>
    </div>
    ${rang === -1 ? `<p class="note">💡 Publiez des morceaux pour entrer dans le classement ${u.role === "beatmaker" ? "beatmakers" : "artistes"} !</p>` : ""}
  </div>`;
}

function choisirAvatar(emoji) {
  const u = sessionUser();
  majUser(u.email, { avatar: emoji });
  document.getElementById("pc-avatar").textContent = emoji;
  document.querySelectorAll(".emoji-btn").forEach(b => b.classList.toggle("choisi", b.textContent === emoji));
}

function sauvegarderProfil() {
  const u = sessionUser();
  const pseudo = document.getElementById("pf-pseudo").value.trim();
  if (pseudo.length < 2) return afficherErreur("pf-erreur", "Le pseudo doit faire au moins 2 caractères.");
  afficherErreur("pf-erreur", "");
  majUser(u.email, {
    pseudo,
    genre: document.getElementById("pf-genre").value,
    bio: document.getElementById("pf-bio").value.trim(),
    lien: document.getElementById("pf-lien").value.trim(),
    youtube: normaliserYoutube(document.getElementById("pf-youtube").value),
  });
  majHeaderAuth();
  renderCompte();
  renderOnglet(sessionUser());
}

// ===================== SOUS-ONGLET 2 : OPTIONS =====================
function vueOptions(u) {
  return `
  <div class="form-card">
    <h3 class="form-titre">🔒 Changer mon mot de passe</h3>
    <div class="form-group">
      <label>Mot de passe actuel</label>
      <input type="password" id="opt-mdp-actuel">
    </div>
    <div class="form-row">
      <div class="form-group">
        <label>Nouveau mot de passe</label>
        <input type="password" id="opt-mdp-neuf">
      </div>
      <div class="form-group">
        <label>Confirmer</label>
        <input type="password" id="opt-mdp-neuf2">
      </div>
    </div>
    <p class="form-erreur" id="opt-erreur"></p>
    <button class="btn-grand" onclick="changerMdp()">Changer le mot de passe</button>
  </div>

  <div class="form-card">
    <h3 class="form-titre">🗑️ Zone dangereuse</h3>
    <p class="note">Supprimer votre compte est définitif et irréversible.</p>
    <button class="btn-danger" onclick="supprimerCompte()">Supprimer définitivement mon compte</button>
  </div>`;
}

function changerMdp() {
  const u = sessionUser();
  const actuel = document.getElementById("opt-mdp-actuel").value;
  const neuf = document.getElementById("opt-mdp-neuf").value;
  const neuf2 = document.getElementById("opt-mdp-neuf2").value;
  if (u.mdp !== hashMdp(actuel)) return afficherErreur("opt-erreur", "Mot de passe actuel incorrect.");
  if (neuf.length < 4) return afficherErreur("opt-erreur", "Le nouveau mot de passe doit faire au moins 4 caractères.");
  if (neuf !== neuf2) return afficherErreur("opt-erreur", "La confirmation ne correspond pas.");
  afficherErreur("opt-erreur", "");
  majUser(u.email, { mdp: hashMdp(neuf) });
  alert("✅ Mot de passe changé avec succès !");
  renderOnglet(sessionUser());
}

function supprimerCompte() {
  const u = sessionUser();
  if (!confirm("Supprimer définitivement le compte « " + u.pseudo + " » ?")) return;
  if (!confirm("Vraiment sûr ? Cette action est IRRÉVERSIBLE.")) return;
  supprimerUser(u.email);
  majHeaderAuth();
  renderCompte();
}

// ===================== SOUS-ONGLET 3 : PRÉFÉRENCES (avec filtre de recherche) =====================
let filtreRole = "beatmaker";
let filtreType = "tous";
let filtreTexte = "";

function vuePreferences(u) {
  const favoris = GENRES_LISTE.map(g => {
    const actif = (u.genresFavoris || []).includes(g);
    return `<button class="genre-chip ${actif ? "choisi" : ""}" onclick="basculeFavori('${g}')">${g}</button>`;
  }).join("");

  return `
  <div class="form-card">
    <h3 class="form-titre">🎵 Mes genres préférés</h3>
    <div class="genres-picker">${favoris}</div>
    <p class="note">Vos genres préférés apparaîtront en premier sur l'accueil.</p>
  </div>

  <div class="form-card">
    <h3 class="form-titre">🔍 Filtre de recherche — trouver un artiste</h3>
    <div class="filtre-bar">
      <input type="text" id="filtre-input" placeholder="Nom ou genre d'artiste…" value="${esc(filtreTexte)}" oninput="filtreTexte=this.value;afficherFiltre()">
      <button class="sous-tab ${filtreRole === "beatmaker" ? "active" : ""}" onclick="filtreRole='beatmaker';afficherFiltre()">🏆 Beatmakers</button>
      <button class="sous-tab ${filtreRole === "chanteur" ? "active" : ""}" onclick="filtreRole='chanteur';afficherFiltre()">🎤 Chanteurs</button>
      <button class="sous-tab ${filtreType === "tous" ? "active" : ""}" onclick="filtreType='tous';afficherFiltre()">Tous</button>
      <button class="sous-tab ${filtreType === "pro" ? "active" : ""}" onclick="filtreType='pro';afficherFiltre()">Pros 🌟</button>
      <button class="sous-tab ${filtreType === "amateur" ? "active" : ""}" onclick="filtreType='amateur';afficherFiltre()">Amateurs 🚀</button>
    </div>
    <div id="filtre-resultats"></div>
  </div>`;
}

function basculeFavori(genre) {
  const u = sessionUser();
  const favoris = new Set(u.genresFavoris || []);
  favoris.has(genre) ? favoris.delete(genre) : favoris.add(genre);
  majUser(u.email, { genresFavoris: [...favoris] });
  renderOnglet(sessionUser());
}

function afficherFiltre() {
  const q = filtreTexte.toLowerCase().trim();
  const _nb = a => Number(String(a.points).replace(/,/g, "")) + (a.pointsLike || 0);
  const liste = [...artistes, ...artistesInscrits()]   // ⚠️ tous les comptes inscrits apparaissent ici
    .filter(a => a.role === filtreRole)
    .filter(a => filtreType === "tous" || a.type === filtreType)
    .filter(a => !q || a.nom.toLowerCase().includes(q) || a.genre.toLowerCase().includes(q))
    .sort((x, y) => _nb(y) - _nb(x));

  const html = liste.length
    ? `<table class="chart-table">
        <thead><tr><th>#</th><th>Nom</th><th>Niveau</th><th>Genre</th><th>Points</th></tr></thead>
        <tbody>${liste.map((a, i) => `
          <tr>
            <td class="pos">${["🥇", "🥈", "🥉"][i] || i + 1}</td>
            <td class="artiste-cell"><span class="avatar-sm">${a.emoji}</span> <strong>${esc(a.nom)}</strong>
              <span class="badge badge-${a.type}">${a.type.toUpperCase()}</span></td>
            <td>${a.type === "pro" ? "Professionnel" : "Amateur"}</td>
            <td>${a.genre}</td>
            <td class="points">${_nb(a).toLocaleString("fr-FR")}</td>
          </tr>`).join("")}
        </tbody></table>`
    : `<p class="note">Aucun artiste ne correspond à votre filtre 😕</p>`;

  document.getElementById("filtre-resultats").innerHTML = html;
}

// ---------- Démarrage ----------
document.addEventListener("DOMContentLoaded", renderCompte);