// ===== Page Classements (Beatmakers / Chanteurs) =====

let roleActuel = "beatmaker";  // "beatmaker" ou "chanteur"
let typeFiltre = "tous";       // "tous", "pro" ou "amateur"

// Convertit proprement un nombre venant des données démo (chaîne) ou d'un compte inscrit
function _pts(v) { return Number(String(v ?? 0).replace(/,/g, "")) || 0; }

function medaille(position) {
  if (position === 1) return "🥇";
  if (position === 2) return "🥈";
  if (position === 3) return "🥉";
  return position;
}

function podiumHTML(liste) {
  if (liste.length < 3) return "";
  const [a, b, c] = liste;
  const carte = (art, pos, classe) => `
    <div class="podium-card ${classe}">
      <div class="podium-pos">${medaille(pos)}</div>
      <div class="podium-avatar">${art.emoji}</div>
      <div class="podium-nom">${art.nom}</div>
      <div class="podium-genre">${art.genre}</div>
      <div class="podium-points">${_pts(art.pointsTotal ?? art.points).toLocaleString("fr-FR")} pts</div>
    </div>`;
  return carte(b, 2, "second") + carte(a, 1, "first") + carte(c, 3, "third");
}

function ligneHTML(art, pos) {
  const badge = art.type === "pro"
    ? '<span class="badge badge-pro">PRO</span>'
    : '<span class="badge badge-amateur">AMATEUR</span>';
  // Votre compte inscrit est surligné et marqué du badge "VOUS"
  const _u = typeof sessionUser === "function" ? sessionUser() : null;
  const _moi = !!(art.inscrit && _u && art.nom.toLowerCase() === String(_u.pseudo).toLowerCase());
  return `
    <tr class="${pos <= 3 ? 'top3' : ''}${_moi ? ' moi-ligne' : ''}">
      <td class="pos">${medaille(pos)}</td>
      <td class="artiste-cell">
        <span class="avatar-sm">${art.emoji}</span>
        <strong>${art.nom}</strong> ${badge}${_moi ? '<span class="badge-vous">VOUS</span>' : ""}
      </td>
      <td>${art.type === "pro" ? "Professionnel" : "Amateur"}</td>
      <td>${art.genre}</td>
      <td>${art.followers}</td>
      <td>${art.ecoutes}</td>
      <td class="points">${_pts(art.pointsTotal ?? art.points).toLocaleString("fr-FR")}${_htmlBonus(art)}</td>
    </tr>`;
}

// Petit détail sous le score : bonus gagné grâce aux likes/vues du compte local
function _htmlBonus(art) {
  if (!art.pointsLike) return "";
  return `<br><small class="bonus-pts">+${art.pointsLike.toLocaleString("fr-FR")} 👍${art.nbVues ? ` · 👁 ${art.nbVues}` : ""}</small>`;
}

function listeActive() {
  return _avecBonus()
    .filter(a => a.role === roleActuel)
    .filter(a => typeFiltre === "tous" || a.type === typeFiltre);
}

// Classement enrichi : points de base + bonus des likes 👍 (10 pts) et vues 👁 (2 pts),
// trié du mieux au moins bien scoré.
function _avecBonus() {
  return [...artistes, ...artistesInscrits()]   // ⚠️ tous les comptes inscrits sont maintenant au classement
    .map(a => {
      const b = statsArtiste(a.nom);
      return { ...a, pointsLike: b.points, nbLikes: b.likes, nbVues: b.vues, pointsTotal: a.points + b.points };
    })
    .sort((x, y) => y.pointsTotal - x.pointsTotal);
}

function renderClassement() {
  const liste = listeActive();
  document.getElementById("podium").innerHTML = podiumHTML(liste);
  document.getElementById("chart-body").innerHTML = liste.length
    ? liste.map(ligneHTML).join("")
    : '<tr><td colspan="7" style="text-align:center;padding:30px;">Aucun résultat 😕</td></tr>';

  const roles = {
    beatmaker: { tous: "🏆 Classement Beatmakers", pro: "🏆 Classement Beatmakers — Pros", amateur: "🏆 Classement Beatmakers — Amateurs" },
    chanteur:  { tous: "🎤 Classement Artistes & Chanteurs", pro: "🎤 Classement Artistes & Chanteurs — Pros", amateur: "🎤 Classement Artistes & Chanteurs — Amateurs" },
  };
  document.getElementById("classement-title").textContent = roles[roleActuel][typeFiltre];

  // 🏆 Votre place personnelle : chaque compte inscrit figure désormais au classement
  const zonePlace = document.getElementById("ma-place");
  if (zonePlace) {
    const u = typeof sessionUser === "function" ? sessionUser() : null;
    const rang = u ? liste.findIndex(a => a.inscrit && a.nom.toLowerCase() === String(u.pseudo).toLowerCase()) : -1;
    zonePlace.innerHTML = rang > -1
      ? `🏆 Votre place actuelle : <b>${rang === 0 ? "1ère" : rang + 1 + "ème"}</b> sur ${liste.length} — ${_pts(liste[rang].pointsTotal).toLocaleString("fr-FR")} pts (likes × 10 + vues × 2)`
      : "";
  }
}

function switchRole(role) {
  roleActuel = role;
  document.querySelectorAll(".tab").forEach(t =>
    t.classList.toggle("active", t.dataset.role === role));
  renderClassement();
}

function switchType(type) {
  typeFiltre = type;
  document.querySelectorAll(".sous-tab").forEach(t =>
    t.classList.toggle("active", t.dataset.type === type));
  renderClassement();
}

// ===== Fiche artiste en avant (grande vidéo YouTube) =====
function videoYouTubeSrc(art) {
  // Si l'artiste a un champ "youtube" (ID de vidéo) dans donnees.js,
  // on l'utilise. Sinon : recherche YouTube intégrée sur son nom.
  if (art.youtube) return `https://www.youtube.com/embed/${art.youtube}`;
  return `https://www.youtube.com/embed?listType=search&list=${encodeURIComponent(art.nom + " " + (art.genre || ""))}`;
}

function afficherFicheArtiste(art) {
  const zone = document.getElementById("fiche-artiste");
  if (!zone) return;
  const badge = art.type === "pro"
    ? '<span class="badge badge-pro">PRO</span>'
    : '<span class="badge badge-amateur">AMATEUR</span>';
  zone.innerHTML = `
    <div class="fiche-artiste">
      <button class="fiche-fermer" title="Fermer" onclick="fermerFiche()">✕</button>
      <div class="fiche-head">
        <span class="fiche-emoji">${art.emoji}</span>
        <div>
          <div class="fiche-nom">${art.nom} ${badge}</div>
          <div class="fiche-meta">
            ${art.role === "beatmaker" ? "🏆 Beatmaker" : "🎤 Chanteur"} ·
            Genre : ${art.genre} ·
            👥 ${_pts(art.followers).toLocaleString("fr-FR")} abonnés ·
            🎧 ${_pts(art.ecoutes).toLocaleString("fr-FR")} écoutes ·
            ⭐ ${_pts(art.inscrit ? art.pointsTotal : art.points + statsArtiste(art.nom).points).toLocaleString("fr-FR")} pts
          </div>
        </div>
      </div>
      <div class="fiche-video-wrap">
        <iframe src="${videoYouTubeSrc(art)}" title="Vidéo YouTube de ${art.nom}"
          allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
          allowfullscreen loading="lazy"></iframe>
      </div>
      <a class="fiche-lien" target="_blank" rel="noopener"
         href="https://www.youtube.com/results?search_query=${encodeURIComponent(art.nom)}">▶ Voir sur YouTube</a>
    </div>`;
}

function fermerFiche() {
  const zone = document.getElementById("fiche-artiste");
  if (zone) zone.innerHTML = "";
}

// Si le texte saisi correspond exactement au pseudo d'un compte inscrit,
// on le redirige vers sa page artiste.
function redirectionSiPseudo(q) {
  if (!q) return false;
  const u = getUsers().find(x => x.pseudo.toLowerCase() === q);
  if (u) { location.href = "artiste.html?nom=" + encodeURIComponent(u.pseudo); return true; }
  return false;
}

function searchClassement() {
  const q = document.getElementById("search-input").value.toLowerCase().trim();
  if (redirectionSiPseudo(q)) return;
  if (!q) { fermerFiche(); renderClassement(); return; }
  const liste = _avecBonus()
    .filter(a => a.role === roleActuel)
    .filter(a => a.nom.toLowerCase().includes(q) || a.genre.toLowerCase().includes(q));
  document.getElementById("podium").innerHTML = liste.length >= 3 ? podiumHTML(liste.slice(0, 3)) : "";
  document.getElementById("chart-body").innerHTML = liste.length
    ? liste.map(ligneHTML).join("")
    : '<tr><td colspan="7" style="text-align:center;padding:30px;">Aucun trouvé 😕</td></tr>';

  // Si le texte saisi correspond (au moins de près) à un nom d'artiste :
  // on affiche sa fiche avec la grande vidéo YouTube en avant.
  const tous = _avecBonus();   // inclut les comptes inscrits
  const art = tous.find(a => a.nom.toLowerCase() === q)
    || tous.find(a => a.nom.toLowerCase().includes(q));
  if (art) afficherFicheArtiste(art);
  else fermerFiche();
}

document.getElementById("search-input").addEventListener("keydown", e => {
  if (e.key === "Enter") searchClassement();
});

// Recherche en direct dès qu'on tape le nom de l'artiste
let _timerRecherche = null;
document.getElementById("search-input").addEventListener("input", () => {
  clearTimeout(_timerRecherche);
  _timerRecherche = setTimeout(searchClassement, 250);
});

// Cliquer sur un nom d'artiste dans le classement affiche sa fiche vidéo
// (délégation d'événements : fonctionne pour toutes les lignes, présentes ou futures)
document.getElementById("chart-body").addEventListener("click", e => {
  const strong = e.target.closest("strong");
  if (!strong) return;
  const nom = strong.textContent;
  const art = _avecBonus().find(a => a.nom === nom);
  if (art) afficherFicheArtiste(art);
});

renderClassement();