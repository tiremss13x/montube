// ===== Page artiste (artiste.html?nom=...) =====

function artisteActif() {
  const params = new URLSearchParams(location.search);
  const q = (params.get("nom") || "").toLowerCase().trim();
  let art = artistes.find(a => a.nom.toLowerCase() === q)
    || artistes.find(a => a.nom.toLowerCase().includes(q))
    || null;
  if (!art && q) {
    // Le nom peut être le pseudo d'un compte inscrit : on construit sa fiche
    try {
      const u = getUsers().find(x => x.pseudo.toLowerCase() === q)
        || getUsers().find(x => x.pseudo.toLowerCase().startsWith(q));
      if (u) art = artisteDepuisUser(u);
    } catch {}
  }
  return art;
}

function afficherBanniereArtiste(art) {
  const zone = document.getElementById("banniere-artiste");
  if (!zone) return;
  const badge = art.type === "pro"
    ? '<span class="badge badge-pro">PRO</span>'
    : '<span class="badge badge-amateur">AMATEUR</span>';
  const role = art.role === "beatmaker" ? "🏆 Beatmaker" : "🎤 Chanteur";
  document.title = "MonTube — " + art.nom;
  zone.innerHTML = `
    <div class="fiche-head">
      <span class="fiche-emoji" style="font-size:64px;">${art.emoji}</span>
      <div>
        <div class="fiche-nom" style="font-size:28px;">${art.nom} ${badge}</div>
        <div class="fiche-meta">
          ${role} ·
          Genre : ${art.genre} ·
          👥 ${art.followers} abonnés ·
          🎧 ${art.ecoutes} écoutes ·
          ⭐ ${art.points} pts
        </div>
        <a class="fiche-lien" href="classement.html">🏆 Voir son classement</a>
      </div>
    </div>`;
}

async function afficherMorceauxArtiste(art) {
  const zone = document.getElementById("music-grid");
  if (!zone) return;
  let res = [];
  try {
    const tracks = await listerTitres();
    res = tracks.filter(t => (t.pseudo || "").toLowerCase() === art.nom.toLowerCase());
  } catch (e) { /* pas d'IndexedDB : on garde res vide */ }
  // Morceaux de démonstration correspondants
  const demo = morceaux.filter(m => m.artiste.toLowerCase() === art.nom.toLowerCase());
  zone.innerHTML = res.length || demo.length
    ? demo.map(carteMorceau).join("") + res.map(t => {
        const src = t.urlServeur || URL.createObjectURL(t.blob);
        const idTitre = idTitreUpload(t);
        const onPlay = `onplay="marquerVue('${idTitre}', '${echapArtiste(art.nom)}')"`;
        const lecteur = t.type === "video"
          ? `<video controls preload="metadata" ${onPlay} src="${src}" style="width:100%;max-height:220px;border-radius:8px;background:#000;"></video>`
          : `<audio controls preload="metadata" ${onPlay} src="${src}" style="width:100%;"></audio>`;
        return `
          <div class="form-card upload-carte">
            <div class="upload-head">
              <span class="upload-emoji">${t.type === "video" ? "🎬" : "🎵"}</span>
              <div style="flex:1;">
                <div class="card-title">${t.titre}</div>
                <div class="card-meta">${t.genre} · ${new Date(t.date).toLocaleDateString("fr-FR")}</div>
              </div>
            </div>
            ${lecteur}
            ${htmlStats(idTitre)}
          </div>`;
      }).join("")
    : '<p style="grid-column:1/-1;text-align:center;padding:40px;color:#9a9a9a;">Aucun morceau publié pour le moment 😕</p>';
}

function afficherYouTubeArtiste(art) {
  const zone = document.getElementById("youtube-artiste");
  if (!zone) return;
  const rechercheYT = "https://www.youtube.com/results?search_query=" + encodeURIComponent(art.nom + " " + (art.genre || ""));

  if (art.youtube) {
    // Miniature cliquable de la vidéo + lecteur intégré
    const vid = art.youtube;
    zone.innerHTML = `
      <div class="yt-bloc">
        <a class="yt-miniature" href="https://www.youtube.com/watch?v=${encodeURIComponent(vid)}"
           target="_blank" rel="noopener" title="Regarder sur YouTube">
          <img src="https://i.ytimg.com/vi/${encodeURIComponent(vid)}/hqdefault.jpg"
               onerror="this.onerror=null;this.src='https://i.ytimg.com/vi/${encodeURIComponent(vid)}/mqdefault.jpg'"
               alt="Miniature YouTube de ${art.nom}">
          <span class="yt-play">▶</span>
          <span class="yt-legende">▶️ Voir la vidéo sur YouTube</span>
        </a>
        <iframe class="yt-integree" src="https://www.youtube.com/embed/${encodeURIComponent(vid)}"
          title="Vidéo YouTube de ${art.nom}"
          allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
          allowfullscreen loading="lazy"></iframe>
      </div>`;
  } else {
    // Pas d'ID de vidéo : proposition de recherche YouTube
    zone.innerHTML = `
      <div class="yt-bloc">
        <p class="note">Aucune vidéo épinglée pour cet artiste pour l'instant.<br>
        <a class="yt-recherche-btn" href="${rechercheYT}" target="_blank" rel="noopener">
          🔍 Chercher « ${art.nom} » sur YouTube
        </a></p>
        <p class="note">💡 Astuce : ajoutez <code>youtube: "ID_DE_LA_VIDÉO"</code> à l'artiste dans
        <code>js/donnees.js</code> pour afficher ici sa miniature et sa vidéo en grand.</p>
      </div>`;
  }
}

// ===== Mini-barre de recherche de cette page =====
function rechercheArtistePage() {
  const q = document.getElementById("search-input").value.toLowerCase().trim();
  const art = typeof retrouverArtiste === "function" ? retrouverArtiste(q) : null;
  if (art) location.href = "artiste.html?nom=" + encodeURIComponent(art.nom);
  else location.href = "index.html";
}

(function init() {
  const art = artisteActif();
  const champ = document.getElementById("search-input");
  if (champ) {
    champ.addEventListener("keydown", e => { if (e.key === "Enter") rechercheArtistePage(); });
    champ.addEventListener("input", () => {
      clearTimeout(window._tRech);
      window._tRech = setTimeout(rechercheArtistePage, 600);
    });
  }
  if (!art) {
    const zone = document.getElementById("banniere-artiste");
    if (zone) zone.innerHTML = '<p class="note">Artiste introuvable 😕 — <a href="index.html" style="color:var(--accent,#e50914);">retour à l&#39;accueil</a></p>';
    const grille = document.getElementById("music-grid");
    if (grille) grille.innerHTML = "";
    const yt = document.getElementById("youtube-artiste");
    if (yt) yt.innerHTML = "";
    return;
  }
  afficherBanniereArtiste(art);
  afficherMorceauxArtiste(art);
  afficherYouTubeArtiste(art);
})();
