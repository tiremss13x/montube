// ===== Page d'accueil =====

// Cartes morceaux
function carteMorceau(m) {
  const idTitre = idTitreDemo(m);
  return `
    <div class="card">
      <div class="thumb" onclick="marquerVue('${idTitre}', '${echapArtiste(m.artiste)}')" title="Clique ▶ pour compter une vue">
        <span class="play">▶</span>
        ${m.hd ? '<span class="badge-hd">HD</span>' : ''}
        <span class="duration">${m.duree}</span>
      </div>
      <div class="card-info">
        <div class="card-title">${m.titre}</div>
        <div class="card-meta">${m.artiste} · ${m.genre} · ${m.ecoutes} écoutes</div>
        ${htmlStats(idTitre)}
      </div>
    </div>`;
}

// Cartes artistes (Top de la semaine)
function carteArtiste(a, pos) {
  return `
    <div class="card artist-card">
      <div class="artist-thumb">
        <span class="artist-emoji">${a.emoji}</span>
        <span class="rank-badge">${pos <= 3 ? medailleEmoji(pos) : "#" + pos}</span>
      </div>
      <div class="card-info">
        <div class="card-title">${a.nom}</div>
        <div class="card-meta">
          ${a.genre} · ${a.followers} abonnés
          ${a.role === "beatmaker" ? '<span class="badge-role">🏆 BEATMAKER</span>' : '<span class="badge-role">🎤 CHANTEUR</span>'}
          ${a.type === "pro" ? '<span class="badge badge-pro">PRO</span>' : '<span class="badge badge-amateur">AMATEUR</span>'}
        </div>
      </div>
    </div>`;
}

function medailleEmoji(pos) {
  return ["🥇", "🥈", "🥉"][pos - 1];
}

function afficherAccueil(genre = "Tous") {
  const filtres = genre === "Tous" ? morceaux : morceaux.filter(m => m.genre === genre);
  const grille = document.getElementById("music-grid");
  if (grille) grille.innerHTML =
    (filtres.length ? filtres : morceaux).map(carteMorceau).join("");
}

function afficherTopArtistes() {
  const topBM = [...artistes].filter(a => a.role === "beatmaker").sort((x, y) => y.points - x.points).slice(0, 3);
  const topCH = [...artistes].filter(a => a.role === "chanteur").sort((x, y) => y.points - x.points).slice(0, 3);
  document.getElementById("top-artists").innerHTML =
    [...topBM, ...topCH].map(carteArtiste).join("");
}

// Redirection vers la page de l'artiste si le texte saisi correspond à son nom
// Un pseudo de compte inscrit compte aussi comme un "artiste"
function artisteDepuisUser(u) {
  if (!u) return null;
  let yt = u.youtube || "";
  try { yt = normaliserYoutube(yt) || normaliserYoutube(u.lien || ""); } catch {}
  return {
    nom: u.pseudo, type: "amateur", role: "chanteur",
    genre: u.bio ? "Selon la bio" : "Inconnu",
    followers: 0, ecoutes: 0, points: 0,
    emoji: u.genre === "video" ? "🎬" : "🎤",
    youtube: yt // champ YouTube du profil → affiché sur la page artiste
  };
}

function retrouverArtiste(q) {
  if (!q) return null;
  let u = null;
  try { u = getUsers().find(x => x.pseudo.toLowerCase() === q)
        || getUsers().find(x => x.pseudo.toLowerCase().startsWith(q)); } catch {}
  return artistes.find(a => a.nom.toLowerCase() === q)
    || artistes.find(a => a.nom.toLowerCase().includes(q))
    || artisteDepuisUser(u);
}

function rechercheDepuisArtiste() {
  const q = document.getElementById("search-input").value.toLowerCase().trim();
  const art = retrouverArtiste(q);
  if (art) location.href = "artiste.html?nom=" + encodeURIComponent(art.nom);
  else search();
}

function search() {
  const art = retrouverArtiste(document.getElementById("search-input").value.toLowerCase().trim());
  if (art) { location.href = "artiste.html?nom=" + encodeURIComponent(art.nom); return; }
  const q = document.getElementById("search-input").value.toLowerCase().trim();
  if (!q) { afficherAccueil(); return; }
  const res = morceaux.filter(m =>
    m.titre.toLowerCase().includes(q) ||
    m.artiste.toLowerCase().includes(q) ||
    m.genre.toLowerCase().includes(q));
  const grille = document.getElementById("music-grid");
  if (grille) grille.innerHTML = res.length
    ? res.map(carteMorceau).join("")
    : '<p style="grid-column:1/-1;text-align:center;padding:40px;color:#9a9a9a;">Aucun résultat 😕</p>';
}

document.getElementById("search-input").addEventListener("keydown", e => {
  if (e.key === "Enter") search();
});

// Filtres genres
document.querySelectorAll(".cat").forEach(c => {
  c.addEventListener("click", e => {
    e.preventDefault();
    document.querySelectorAll(".cat").forEach(x => x.classList.remove("active"));
    c.classList.add("active");
    afficherAccueil(c.textContent.trim());
  });
});

afficherAccueil();
afficherTopArtistes();

// ===== Titres uploadés par la communauté (IndexedDB + serveur) =====
async function afficherUploadsAccueil() {
  const zone = document.getElementById("uploads-accueil");
  if (!zone) return;
  try {
    const tracks = await listerTitres();
    zone.innerHTML = tracks.length
      ? tracks.slice(0, 6).map(t => {
          const src = t.urlServeur || URL.createObjectURL(t.blob);
          const lecteur = t.type === "video"
            ? `<video controls preload="metadata" src="${src}" style="width:100%;max-height:220px;border-radius:8px;background:#000;"></video>`
            : `<audio controls preload="metadata" src="${src}" style="width:100%;"></audio>`;
          return `
            <div class="form-card upload-carte">
              <div class="upload-head">
                <span class="upload-emoji">${t.type === "video" ? "🎬" : "🎵"}</span>
                <div style="flex:1;">
                  <div class="card-title">${t.titre}</div>
                  <div class="card-meta">${t.pseudo} · ${t.genre} · ${new Date(t.date).toLocaleDateString("fr-FR")}
                    ${t.urlServeur ? '<span class="badge badge-pro">🌐 EN LIGNE</span>' : '<span class="badge badge-amateur">📱 NAVIGATEUR</span>'}
                  </div>
                </div>
              </div>
              ${lecteur}
            </div>`;
        }).join("")
      : '<p class="note">Aucun titre publié pour l\'instant — <a href="upload.html" style="color:var(--accent,#e50914);">sois le premier ! 🚀</a></p>';
  } catch (e) {
    zone.innerHTML = '<p class="note">Impossible de charger les titres.</p>';
  }
}
afficherUploadsAccueil();
