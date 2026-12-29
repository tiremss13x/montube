// ===== Page d'upload MonTube =====
// Nécessite d'être connecté (session du compte, voir auth.js)

const $ = id => document.getElementById(id);

// ---- Affichage de la zone selon la connexion ----
function afficherZoneUpload() {
  const u = sessionUser();
  if (u) {
    $("pas-connecte").style.display = "none";
    $("zone-upload").style.display = "";
    $("upload-info").innerHTML =
      `Connecté en tant que <strong>${estUrlAvatar(u.avatar) ? `<img class="avatar-mini" src="${esc(u.avatar)}" alt="" referrerpolicy="no-referrer" style="width:20px;height:20px;border-radius:50%;object-fit:cover;vertical-align:middle;">` : (u.avatar || "👤")} ${u.pseudo}</strong> — ` +
      (u.type === "pro" ? '<span class="badge badge-pro">PRO</span>' : '<span class="badge badge-amateur">AMATEUR</span>');
  } else {
    $("pas-connecte").style.display = "";
    $("zone-upload").style.display = "none";
  }
}

// ---- Publication ----
$("btn-publier").addEventListener("click", async () => {
  const u = sessionUser();
  const err = $("up-erreur");
  err.classList.remove("visible");

  if (!u) { afficherZoneUpload(); return; }

  const titre = $("up-titre").value.trim();
  const genre = $("up-genre").value;
  const input = $("up-fichier");
  const fichier = input.files[0];

  if (!titre) { err.textContent = "Donne un titre à ton morceau !"; err.classList.add("visible"); return; }
  if (!fichier) { err.textContent = "Choisis un fichier audio ou vidéo !"; err.classList.add("visible"); return; }
  if (!fichier.type.startsWith("audio") && !fichier.type.startsWith("video")) {
    err.textContent = "Le fichier doit être de l'audio ou de la vidéo."; err.classList.add("visible"); return;
  }
  if (fichier.size > 50 * 1024 * 1024) {
    err.textContent = "Fichier trop lourd (max 50 Mo)."; err.classList.add("visible"); return;
  }

  const btn = $("btn-publier");
  btn.disabled = true;
  $("up-statut").textContent = "⏳ Publication en cours…";

  try {
    await publierTitre({
      titre, genre,
      blob: fichier, mime: fichier.type,
      pseudo: u.pseudo, email: u.email,
    });
    $("up-titre").value = "";
    input.value = "";
    $("up-statut").textContent = "";
    await afficherListe();
  } catch (e) {
    console.error(e);
    err.textContent = "Erreur pendant la publication. Réessaie.";
    err.classList.add("visible");
  }
  btn.disabled = false;
});

// ---- Liste des titres en ligne ----
function carteUpload(t, moi) {
  const src = t.urlServeur || URL.createObjectURL(t.blob);
  const idTitre = idTitreUpload(t);
  const onPlay = `onplay="marquerVue('${idTitre}', '${echapArtiste(t.pseudo)}')"`;
  const lecteur = t.type === "video"
    ? `<video controls preload="metadata" ${onPlay} src="${src}" style="width:100%;max-height:260px;border-radius:8px;background:#000;"></video>`
    : `<audio controls preload="metadata" ${onPlay} src="${src}" style="width:100%;"></audio>`;
  return `
    <div class="form-card upload-carte">
      <div class="upload-head">
        <span class="upload-emoji">${t.type === "video" ? "🎬" : "🎵"}</span>
        <div style="flex:1;">
          <div class="card-title">${t.titre}</div>
          <div class="card-meta">
            ${t.pseudo} · ${t.genre} · ${new Date(t.date).toLocaleDateString("fr-FR")}
            ${t.urlServeur ? '<span class="badge badge-pro">🌐 EN LIGNE</span>' : '<span class="badge badge-amateur">📱 NAVIGATEUR</span>'}
          </div>
        </div>
        ${moi ? `<button class="btn-danger btn-petit" onclick="retirerTitre(${t.id})">🗑 Retirer</button>` : ""}
      </div>
      ${lecteur}
      ${htmlStats(idTitre)}
    </div>`;
}

async function afficherListe() {
  const u = sessionUser();
  const tracks = await listerTitres();
  $("zone-liste").style.display = "";
  $("nb-titres").textContent = tracks.length ? `(${tracks.length})` : "";
  $("liste-uploads").innerHTML = tracks.length
    ? tracks.map(t => carteUpload(t, u && t.email === u.email)).join("")
    : '<p class="note">Aucun titre pour l\'instant — sois le premier à publier ! 🚀</p>';
}

async function retirerTitre(id) {
  if (!confirm("Retirer ce titre du site ?")) return;
  await supprimerTitre(id);
  await afficherListe();
}

afficherZoneUpload();
afficherListe();
