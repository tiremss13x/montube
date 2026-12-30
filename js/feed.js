// ===== Feed vidéo MonTube — défilement vertical plein écran =====
// Sources du fil :
//   1) Les titres uploadés par l'utilisateur (vidéo → vrai lecteur ; audio → visualiseur)
//   2) Les morceaux démo dont l'artiste a un ID YouTube → lecteur YouTube intégré
//   3) Les autres morceaux → écran "égaliseur" animé + lien YouTube

let _feedMuted = true;          // démarre muet (politique autoplay des navigateurs)
let _slides = [];              // { el, kind, id, media... }
let _activeIdx = 0;
let _tapTimer = null;

document.addEventListener("DOMContentLoaded", initFeed);

async function initFeed() {
  const feed = document.getElementById("feed");
  const items = await construireFil();

  if (items.length === 0) {
    feed.innerHTML = `
      <div class="feed-empty">
        <div style="font-size:64px">🎬</div>
        <p>Le fil est vide. Publie un premier titre !</p>
        <a href="upload.html" class="btn-upload">⬆ Publier</a>
      </div>`;
    return;
  }

  items.forEach((item, i) => feed.appendChild(construireSlide(item, i)));
  _slides = [...feed.querySelectorAll(".feed-slide")];
  surveillerDefilement();
  activerSlide(0);
  document.getElementById("feed-counter").textContent = `1 / ${_slides.length}`;

  // Cacher l'astuce au premier défilement
  let firstScroll = false;
  feed.addEventListener("scroll", () => {
    if (!firstScroll) {
      firstScroll = true;
      document.getElementById("feed-hint").classList.add("hidden");
    }
  }, { passive: true });

  // Flèches clavier haut/bas
  document.addEventListener("keydown", e => {
    if (e.key === "ArrowDown" || e.key === "PageDown") { e.preventDefault(); defilerVers(_activeIdx + 1); }
    if (e.key === "ArrowUp" || e.key === "PageUp")   { e.preventDefault(); defilerVers(_activeIdx - 1); }
    if (e.key === " " || e.key.toLowerCase() === "m") { e.preventDefault(); basculerMute(); }
  });

  document.getElementById("feed-mute").addEventListener("click", basculerMute);
}

// ---------- Construction des sources ----------
async function construireFil() {
  const items = [];

  // 1) Titres uploadés (les plus récents d'abord)
  try {
    const uploads = await listerTitres();
    for (const t of uploads) {
      items.push({
        kind: t.type === "video" ? "video" : "audio-local",
        titre: t.titre,
        artiste: t.pseudo || "Amateur",
        genre: t.genre,
        id: idTitreUpload(t),
        url: t.urlServeur || null,
        blob: t.blob || null,
        mime: t.mime,
      });
    }
  } catch (e) { console.warn("Feed: lecture IndexedDB impossible", e); }

  // 2) Morceaux démo
  for (const m of morceaux) {
    const art = artistes.find(a => a.nom === m.artiste);
    const ytId = m.youtube ? normaliserYoutube(m.youtube) : (art ? art.youtube : "");
    items.push({
      kind: ytId ? "youtube" : "audio-demo",
      titre: m.titre,
      artiste: m.artiste,
      genre: m.genre,
      id: idTitreDemo(m),
      ytId,
      emoji: art ? art.emoji : "🎵",
      youtube: ytId,
    });
  }
  return items;
}

// ---------- Construction d'une slide ----------
function construireSlide(item, i) {
  const sec = document.createElement("section");
  sec.className = "feed-slide";
  sec.dataset.idx = i;

  let mediaHTML = "";
  if (item.kind === "video") {
    mediaHTML = `
      <div class="slide-media">
        <video src="${item.url || ""}" loop playsinline preload="metadata"></video>
      </div>`;
  } else if (item.kind === "youtube") {
    mediaHTML = `
      <div class="slide-media">
        <iframe src="https://www.youtube.com/embed/${item.ytId}?enablejsapi=1&controls=0&modestbranding=1&playsinline=1&rel=0&mute=1"
                allow="autoplay; encrypted-media" allowfullscreen referrerpolicy="origin"></iframe>
      </div>`;
  } else {
    mediaHTML = `
      <div class="slide-media"><div class="slide-visual"><div class="eq-bars paused">
        <span></span><span></span><span></span><span></span><span></span><span></span><span></span>
      </div></div></div>`;
  }

  const ytSearch = "https://www.youtube.com/results?search_query=" +
    encodeURIComponent(item.titre + " " + item.artiste);

  sec.innerHTML = `
    ${mediaHTML}
    <button class="slide-tapzone" aria-label="Lecture / pause"></button>
    <div class="pause-badge">⏸</div>
    <div class="slide-shade"></div>

    <div class="slide-actions">
      <button class="slide-action-btn" data-act="like">
        <span class="ico">🤍</span><span class="count">0</span>
      </button>
      <button class="slide-action-btn" data-act="vue">
        <span class="ico">👁</span><span class="count">0</span>
      </button>
      <a class="slide-action-btn" href="artiste.html?nom=${encodeURIComponent(item.artiste)}" style="text-decoration:none">
        <span class="ico">${item.kind === "youtube" || item.kind === "audio-demo" ? (item.emoji || "🎤") : "🎤"}</span>
        <span>Artiste</span>
      </a>
      <button class="slide-action-btn" data-act="partager">
        <span class="ico">↗</span><span>Partager</span>
      </button>
      ${item.kind === "audio-demo" ? `<a class="slide-action-btn" href="${ytSearch}" target="_blank" rel="noopener" style="text-decoration:none"><span class="ico">▶</span><span>YouTube</span></a>` : ""}
    </div>

    <div class="slide-info">
      <h2 class="slide-titre">${item.titre}</h2>
      <a class="slide-artiste" href="artiste.html?nom=${encodeURIComponent(item.artiste)}">
        🎤 ${item.artiste}
      </a>
      <div class="slide-meta">
        ${item.genre}
        ${item.kind === "video" ? " · ta vidéo 📹" : ""}
        ${item.kind === "audio-local" ? " · ton morceau 🎧" : ""}
      </div>
      <div class="slide-progress" style="display:${item.kind === "video" ? "block" : "none"}">
        <div class="slide-progress-fill"></div>
      </div>
    </div>`;

  // Compteurs likes / vues réels
  majCompteursSlide(sec, item.id);

  // Tap simple = pause/lecture ; double-tap = like
  const zone = sec.querySelector(".slide-tapzone");
  zone.addEventListener("click", () => {
    clearTimeout(_tapTimer);
    _tapTimer = setTimeout(() => basculerLecture(sec), 260);
  });
  zone.addEventListener("dblclick", () => {
    clearTimeout(_tapTimer);
    coeurExplose(sec);
    aimerSlide(sec, item.id, item.artiste);
  });

  sec.querySelector('[data-act="like"]').addEventListener("click", e => {
    e.stopPropagation();
    aimerSlide(sec, item.id, item.artiste);
  });
  sec.querySelector('[data-act="vue"]').addEventListener("click", e => {
    e.stopPropagation();
    marquerVue(item.id, item.artiste);
    const v = sec.querySelector('[data-act="vue"] .count');
    if (v) v.textContent = nbVues(item.id);
    if (typeof _toast === "function") _toast("👁 Vue enregistrée !");
  });
  sec.querySelector('[data-act="partager"]').addEventListener("click", e => {
    e.stopPropagation();
    partagerSlide(item);
  });

  // Barre de progression cliquable (vidéos HTML5)
  const vid = sec.querySelector("video");
  const bar = sec.querySelector(".slide-progress");
  if (vid && bar) {
    bar.addEventListener("click", e => {
      const r = bar.getBoundingClientRect();
      vid.currentTime = ((e.clientX - r.left) / r.width) * vid.duration;
    });
    vid.addEventListener("timeupdate", () => {
      const fill = sec.querySelector(".slide-progress-fill");
      if (fill && vid.duration) fill.style.width = (vid.currentTime / vid.duration * 100) + "%";
    });
    vid.addEventListener("play", () => { sec.classList.remove("paused"); marquerVue(item.id, item.artiste); majCompteursSlide(sec, item.id); });
    vid.addEventListener("pause", () => sec.classList.add("paused"));
    vid.muted = _feedMuted;
  }

  return sec;
}

// ---------- Défilement & lecture ----------
function surveillerDefilement() {
  const obs = new IntersectionObserver(entries => {
    for (const en of entries) {
      if (en.isIntersecting && en.intersectionRatio >= 0.55) {
        activerSlide(+en.target.dataset.idx);
      }
    }
  }, { root: document.getElementById("feed"), threshold: [0, 0.55, 0.9] });
  _slides.forEach(s => obs.observe(s));
}

function defilerVers(i) {
  if (i < 0 || i >= _slides.length) return;
  _slides[i].scrollIntoView({ behavior: "smooth" });
}

function activerSlide(idx) {
  if (idx === _activeIdx && _slides[idx]?.dataset.active === "1") return;
  // Mettre en pause l'ancienne slide
  _slides.forEach((s, i) => {
    if (i !== idx) pauseMedia(s);
  });
  _activeIdx = idx;
  _slides[idx].dataset.active = "1";
  playMedia(_slides[idx]);
  document.getElementById("feed-counter").textContent = `${idx + 1} / ${_slides.length}`;
}

function playMedia(sec) {
  const vid = sec.querySelector("video");
  if (vid) { vid.muted = _feedMuted; vid.play().catch(() => {}); sec.classList.remove("paused"); return; }
  const iframe = sec.querySelector("iframe");
  if (iframe) { ytCommand(iframe, _feedMuted ? "mute" : "unMute"); ytCommand(iframe, "playVideo"); sec.classList.remove("paused"); return; }
  const eq = sec.querySelector(".eq-bars");
  if (eq) eq.classList.remove("paused");
}

function pauseMedia(sec) {
  sec.dataset.active = "";
  const vid = sec.querySelector("video");
  if (vid) { vid.pause(); sec.classList.add("paused"); return; }
  const iframe = sec.querySelector("iframe");
  if (iframe) { ytCommand(iframe, "pauseVideo"); sec.classList.add("paused"); return; }
  const eq = sec.querySelector(".eq-bars");
  if (eq) eq.classList.add("paused");
}

function basculerLecture(sec) {
  const vid = sec.querySelector("video");
  if (vid) { vid.paused ? vid.play().catch(() => {}) : vid.pause(); return; }
  const iframe = sec.querySelector("iframe");
  if (iframe) {
    const paused = sec.classList.contains("paused");
    ytCommand(iframe, paused ? "playVideo" : "pauseVideo");
    sec.classList.toggle("paused");
    return;
  }
  const eq = sec.querySelector(".eq-bars");
  if (eq) { eq.classList.toggle("paused"); sec.classList.toggle("paused"); }
}

function ytCommand(iframe, func) {
  try {
    iframe.contentWindow.postMessage(JSON.stringify({ event: "command", func, args: [] }), "*");
  } catch (e) { /* iframe pas prête */ }
}

// ---------- Actions ----------
function basculerMute() {
  _feedMuted = !_feedMuted;
  document.getElementById("feed-mute").textContent = _feedMuted ? "🔇" : "🔊";
  const sec = _slides[_activeIdx];
  if (!sec) return;
  const vid = sec.querySelector("video");
  if (vid) { vid.muted = _feedMuted; if (_feedMuted === false) vid.play().catch(() => {}); }
  const iframe = sec.querySelector("iframe");
  if (iframe) ytCommand(iframe, _feedMuted ? "mute" : "unMute");
}

function aimerSlide(sec, id, artiste) {
  basculerLike(id, artiste);
  const btn = sec.querySelector('[data-act="like"]');
  btn.classList.remove("liked");
  void btn.offsetWidth; // relance l'animation
  btn.classList.add("liked");
  const count = btn.querySelector(".count");
  if (count) count.textContent = nbLikes(id);
  btn.querySelector(".ico").textContent = aDejaLike(id) ? "💜" : "🤍";
}

function majCompteursSlide(sec, id) {
  const l = sec.querySelector('[data-act="like"] .count');
  const v = sec.querySelector('[data-act="vue"] .count');
  if (l) l.textContent = nbLikes(id);
  if (v) v.textContent = nbVues(id);
  const btn = sec.querySelector('[data-act="like"]');
  if (btn && aDejaLike(id)) btn.querySelector(".ico").textContent = "💜";
}

function coeurExplose(sec) {
  const h = document.createElement("div");
  h.className = "heart-burst";
  h.textContent = "💜";
  h.style.left = (30 + Math.random() * 40) + "%";
  h.style.top = (35 + Math.random() * 20) + "%";
  sec.appendChild(h);
  setTimeout(() => h.remove(), 900);
}

function partagerSlide(item) {
  const url = location.origin + location.pathname + "?partage=" + encodeURIComponent(item.id);
  if (navigator.share) {
    navigator.share({ title: item.titre + " — " + item.artiste, text: "Découvre ce titre sur MonTube !", url }).catch(() => {});
  } else if (navigator.clipboard) {
    navigator.clipboard.writeText(url).then(() => _toast("🔗 Lien copié !")).catch(() => _toast("Lien : " + url));
  } else {
    _toast("Lien : " + url);
  }
}