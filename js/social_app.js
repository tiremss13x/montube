// ===== MonTube Social : messagerie privée + salons publics + appels audio/vidéo =====
// 100 % statique : le "serveur" est un broker MQTT public gratuit (même principe que live.js).
// - Présence   : chaque utilisateur émet un battement sur  montube-social-2026/pres/<id>
// - MP privé    : envoi vers  montube-social-2026/pm/<moi>/<lui>   (réception : pm/+/<moi>)
// - Salons      : montube-social-2026/salon/<nom>
// - Appels      : montube-social-2026/appel/<de>/<à>  (signaling WebRTC : offre/réponse/ICE/bye)

// ---------- Identité ----------
const SOC_NS = "montube-social-2026";
const SOC_ID_KEY = "montube_social_id";
const SOC_PSEUDO_KEY = "montube_social_pseudo";
const SOC_HIST_KEY = "montube_social_hist";
const SOC_MAX_HIST = 120; // messages conservés par conversation

function idAuHasard(n) {
  const alphabet = "abcdefghijkmnpqrstuvwxyz23456789";
  let s = "";
  const rnd = (typeof crypto !== "undefined" && crypto.getRandomValues)
    ? crypto.getRandomValues(new Uint8Array(n))
    : null;
  for (let i = 0; i < n; i++) s += rnd ? alphabet[rnd[i] % alphabet.length] : alphabet[Math.floor(Math.random() * alphabet.length)];
  return s;
}

function monIdSocial() {
  let id = localStorage.getItem(SOC_ID_KEY);
  if (!id) { id = idAuHasard(10); localStorage.setItem(SOC_ID_KEY, id); }
  return id;
}

function monPseudoSocial() {
  const u = (typeof sessionUser === "function") ? sessionUser() : null;
  if (u && u.pseudo) return String(u.pseudo).slice(0, 30);
  let p = localStorage.getItem(SOC_PSEUDO_KEY);
  if (!p) { p = "Invité-" + idAuHasard(4); localStorage.setItem(SOC_PSEUDO_KEY, p); }
  return p;
}

function echapSocial(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// ---------- État global ----------
const SOC = {
  client: null,
  connecte: false,
  brokerNom: "—",
  monId: monIdSocial(),
  presence: new Map(),          // id -> {pseudo, ts}
  salonsActifs: new Set(),      // slugs auxquels on est abonné
  convCourante: null,           // {type:'pm'|'salon', cle, titre}
  nonLus: new Map(),            // cle -> nb
  historique: {},               // cle -> [messages]
  appel: null,                  // session d'appel en cours (voir plus bas)
};

// ---------- Historique localStorage ----------
function chargerHistorique() {
  try { SOC.historique = JSON.parse(localStorage.getItem(SOC_HIST_KEY)) || {}; }
  catch { SOC.historique = {}; }
}
function saveHistorique() {
  // on ne conserve que les N derniers messages de chaque conversation
  for (const cle of Object.keys(SOC.historique)) {
    const h = SOC.historique[cle];
    if (Array.isArray(h) && h.length > SOC_MAX_HIST) SOC.historique[cle] = h.slice(-SOC_MAX_HIST);
  }
  try { localStorage.setItem(SOC_HIST_KEY, JSON.stringify(SOC.historique)); } catch {}
}

// La liste "personnes en ligne" vit dans la sidebar : on délègue au rendu principal
function majListeEnLigne() { rendreSidebar(); }

// ---------- MQTT ----------
const SOC_BROKERS = [
  { url: "wss://broker.emqx.io:8084/mqtt", name: "EMQX" },
  { url: "wss://broker.hivemq.com:8884/mqtt", name: "HiveMQ" },
  { url: "wss://test.mosquitto.org:8081/mqtt", name: "Mosquitto" },
];
let brokerIdx = 0;

function statut(txt, ok) {
  const el = document.getElementById("soc-statut");
  if (!el) return;
  el.textContent = txt;
  el.className = "soc-statut" + (ok ? " ok" : " ko");
  const dot = document.getElementById("soc-dot");
  if (dot) dot.className = "soc-dot" + (ok ? " ok" : " ko");
}

function connexionMQTTSociale(tentative) {
  if (tentative >= SOC_BROKERS.length) {
    statut("Hors ligne — aucun broker joint. Réessayez plus tard.", false);
    return;
  }
  const b = SOC_BROKERS[tentative];
  statut("Connexion au broker " + b.name + "…", false);
  let client;
  try {
    client = mqtt.connect(b.url, {
      clientId: "montube_soc_" + SOC.monId + "_" + idAuHasard(6),
      clean: true,
      reconnectPeriod: 8000,
      connectTimeout: 12000,
      keepalive: 30,
    });
  } catch (e) {
    return connexionMQTTSociale(tentative + 1);
  }
  SOC.client = client;

  client.on("connect", () => {
    SOC.connecte = true;
    SOC.brokerNom = b.name;
    statut("En ligne (" + b.name + ")", true);
    // abonnements
    client.subscribe(SOC_NS + "/pres/+", { qos: 0 });
    client.subscribe(SOC_NS + "/pm/+/" + SOC.monId, { qos: 0 });
    client.subscribe(SOC_NS + "/appel/+", { qos: 0 });
    for (const slug of SOC.salonsActifs) client.subscribe(SOC_NS + "/salon/" + slug, { qos: 0 });
    battementDeCour();
    majListeEnLigne();
  });

  client.on("offline", () => { SOC.connecte = false; statut("Hors ligne…", false); majListeEnLigne(); });

  client.on("error", () => { /* on laisse le reconnet ou on passe au broker suivant */ });

  client.on("close", () => {
    if (SOC.connecte) { SOC.connecte = false; statut("Déconnecté…", false); }
  });

  client.on("message", (topic, payload) => {
    try { traiterMessageSocial(topic, payload.toString()); } catch (e) { console.warn("[MonTube Social]", e); }
  });
}

function publier(topic, objet) {
  if (!SOC.client || !SOC.connecte) return false;
  try { SOC.client.publish(topic, JSON.stringify(objet), { qos: 0 }); return true; }
  catch { return false; }
}

// ---------- Présence ----------
let battementTimer = null;
function battementDeCour() {
  clearInterval(battementTimer);
  const envoyer = () => publier(SOC_NS + "/pres/" + SOC.monId, { id: SOC.monId, p: monPseudoSocial(), ts: Date.now() });
  envoyer();
  battementTimer = setInterval(envoyer, 12000);
  setInterval(balayerPresence, 15000);
}

function balayerPresence() {
  const maintenant = Date.now();
  let change = false;
  for (const [id, info] of SOC.presence) {
    if (maintenant - info.ts > 45000) { SOC.presence.delete(id); change = true; }
  }
  if (change) { majListeEnLigne(); }
}

// ---------- Réception ----------
function traiterMessageSocial(topic, texte) {
  const parties = topic.split("/");
  // parties : [ns, 'pres', id] | [ns, 'pm', de, à] | [ns, 'salon', slug] | [ns, 'appel', de, à]
  const domaine = parties[1];
  if (domaine === "pres") {
    const de = parties[2];
    if (de === SOC.monId) return; // notre propre battement : on l'ignore
    SOC.presence.set(de, { pseudo: JSON.parse(texte).p || ("Utilisateur " + de.slice(0, 4)), ts: Date.now() });
    majListeEnLigneDebounced();
  }
  if (domaine === "pm") {
    let msg; try { msg = JSON.parse(texte); } catch { return; }
    if (!msg || msg.de === SOC.monId) return;
    const cle = "pm:" + msg.de;
    ajouterMessage(cle, { ...msg, ts: msg.ts || Date.now() });
    if (!maConversationOuvre(cle)) { bumpNonLu(cle); }
    return;
  }
  if (domaine === "salon") {
    let msg; try { msg = JSON.parse(texte); } catch { return; }
    const slug = parties[2];
    if (!msg || msg.de === SOC.monId) return;
    const cle = "salon:" + slug;
    ajouterMessage(cle, { ...msg, ts: msg.ts || Date.now() });
    if (!maConversationOuvre(cle)) bumpNonLu(cle);
    return;
  }
  if (domaine === "appel") {
    let msg; try { msg = JSON.parse(texte); } catch { return; }
    if (!msg || msg.a !== SOC.monId) return; // non destiné à moi
    gererSignalAppel(msg);
    return;
  }
}

function maConversationOuvre(cle) {
  return SOC.convCourante && SOC.convCourante.cle === cle;
}

// ---------- Messages ----------
function cleConversation(type, valeur) { return type === "pm" ? "pm:" + valeur : "salon:" + valeur; }

function ouvrirConversation(type, valeur, titre) {
  const cle = cleConversation(type, valeur);
  SOC.convCourante = { type, cle, titre, valeur };
  setNonLu(cle, 0);
  if (type === "salon" && !SOC.salonsActifs.has(valeur)) {
    SOC.salonsActifs.add(valeur);
    if (SOC.client && SOC.connecte) SOC.client.subscribe(SOC_NS + "/salon/" + valeur, { qos: 0 });
  }
  rendreChat();
  rendreSidebar();
  const input = document.getElementById("soc-input");
  if (input) input.focus();
}

function ajouterMessage(cle, msg) {
  if (!SOC.historique[cle]) SOC.historique[cle] = [];
  SOC.historique[cle].push(msg);
  saveHistorique();
  if (maConversationOuvre(cle)) {
    rendreChat();
    sonNotification(false);
  }
}

function bumpNonLu(cle) {
  SOC.nonLus.set(cle, (SOC.nonLus.get(cle) || 0) + 1);
  rendreSidebar();
  sonNotification(true);
}

function setNonLu(cle, n) {
  if (n > 0) SOC.nonLus.set(cle, n); else SOC.nonLus.delete(cle);
  rendreSidebar();
}

function envoyerMessage() {
  const input = document.getElementById("soc-input");
  if (!input) return;
  const texte = input.value.trim();
  if (!texte || !SOC.convCourante) { if (!SOC.convCourante) alert("Ouvrez d'abord une conversation (liste de gauche)."); return; }
  const c = SOC.convCourante;
  const msg = { de: SOC.monId, p: monPseudoSocial(), t: texte, ts: Date.now() };
  if (c.type === "pm") {
    publier(SOC_NS + "/pm/" + SOC.monId + "/" + c.valeur, msg);
  } else {
    publier(SOC_NS + "/salon/" + c.valeur, msg);
  }
  // on affiche immédiatement chez soi (l'écho ne nous sera pas renvoyé)
  ajouterMessage(c.cle, msg);
  input.value = "";
  rendreChat();
}

function envoyerImage(fichier) {
  if (!fichier || !SOC.convCourante) return;
  if (!/^image\//.test(fichier.type)) { alert("Seules les images sont acceptées."); return; }
  const c = SOC.convCourante;
  const reader = new FileReader();
  reader.onload = () => {
    const dataUrl = compresserImage(reader.result);
    const msg = { de: SOC.monId, p: monPseudoSocial(), img: dataUrl, ts: Date.now() };
    const topic = c.type === "pm" ? SOC_NS + "/pm/" + SOC.monId + "/" + c.valeur : SOC_NS + "/salon/" + c.valeur;
    if (!publier(topic, msg)) { alert("Vous êtes hors ligne."); return; }
    ajouterMessage(c.cle, msg);
    rendreChat();
  };
  reader.readAsDataURL(fichier);
}

function compresserImage(dataUrl) {
  // redimensionne les grandes images en canvas pour rester sous la limite MQTT (~256 Ko)
  return new Promise(resolve => {
    try {
      const img = new Image();
      img.onload = () => {
        const MAX = 900;
        let { width: w, height: h } = img;
        if (w <= MAX && h <= MAX && dataUrl.length < 200000) return resolve(dataUrl);
        const ratio = Math.min(MAX / w, MAX / h, 1);
        w = Math.round(w * ratio); h = Math.round(h * ratio);
        const canvas = document.createElement("canvas");
        canvas.width = w; canvas.height = h;
        canvas.getContext("2d").drawImage(img, 0, 0, w, h);
        let out = canvas.toDataURL("image/jpeg", 0.72);
        if (out.length > 240000) out = canvas.toDataURL("image/jpeg", 0.5);
        resolve(out);
      };
      img.onerror = () => resolve(dataUrl.slice(0, 200000));
      img.src = dataUrl;
    } catch { resolve(dataUrl.slice(0, 200000)); }
  });
}

// ---------- Rendu ----------
let sonTimer = null;
function sonNotification(fort) {
  // petit bip WebAudio (pas de fichier externe)
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.connect(g); g.connect(ctx.destination);
    o.frequency.value = fort ? 660 : 880;
    g.gain.setValueAtTime(0.08, ctx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.18);
    o.start(); o.stop(ctx.currentTime + 0.2);
    setTimeout(() => ctx.close(), 400);
  } catch {}
}

function rendreSidebar() {
  // Liste des personnes en ligne
  const liste = document.getElementById("soc-online");
  if (liste) {
    const enLigne = [...SOC.presence.entries()];
    liste.innerHTML = enLigne.length ? enLigne.map(([id, info]) => `
      <li class="soc-personne ${id === SOC.monId ? "moi" : ""}" data-action="pm" data-id="${echapSocial(id)}">
        <span class="soc-avatar">${echapSocial(info.pseudo.slice(0, 1).toUpperCase())}</span>
        <span class="soc-personne-nom">${echapSocial(info.pseudo)}${id === SOC.monId ? " (moi)" : ""}</span>
        ${id === SOC.monId ? "" : `<button class="soc-btn-mini" data-action="pm" data-id="${echapSocial(id)}" title="Message privé">💬</button>`}
        ${id === SOC.monId ? "" : `<button class="soc-btn-mini" data-action="appel-audio" data-id="${echapSocial(id)}" title="Appel audio">📞</button>
        <button class="soc-btn-mini" data-action="appel-video" data-id="${echapSocial(id)}" title="Appel vidéo">🎥</button>`}
      </li>`).join("")
      : `<li class="soc-vide">Personne d'autre en ligne pour l'instant.<br>Ouvrez le site dans un autre onglet/appareil avec un autre navigateur pour tester !</li>`;
  }
  // Conversations récentes
  const convs = document.getElementById("soc-convs");
  if (convs) {
    const cles = Object.keys(SOC.historique).filter(c => (SOC.historique[c] || []).length);
    convs.innerHTML = cles.length ? cles.map(cle => {
      const msgs = SOC.historique[cle];
      const dernier = msgs[msgs.length - 1];
      const titre = titreConversation(cle);
      const nl = SOC.nonLus.get(cle) || 0;
      return `<li class="soc-conv ${SOC.convCourante && SOC.convCourante.cle === cle ? "active" : ""}" data-action="ouvrir" data-cle="${echapSocial(cle)}">
        <span class="soc-conv-titre">${echapSocial(titre)}</span>
        <span class="soc-conv-dernier">${dernier.img ? "📷 image" : echapSocial(String(dernier.t || "").slice(0, 40))}</span>
        ${nl ? `<span class="soc-badge">${nl}</span>` : ""}
      </li>`;
    }).join("") : `<li class="soc-vide">Aucune conversation pour l'instant.</li>`;
  }
  // Salons
  const salons = document.getElementById("soc-salons");
  if (salons) {
    const fixes = [
      { slug: "general", nom: "🌍 Général" },
      { slug: "musique", nom: "🎵 Musique" },
      { slug: "beatmaking", nom: "🥁 Beatmaking" },
    ];
    const autres = [...SOC.salonsActifs].filter(s => !fixes.some(f => f.slug === s));
    salons.innerHTML = fixes.map(f => ligneSalon(f.slug, f.nom)).concat(autres.map(s => ligneSalon(s, "#" + s))).join("");
  }
}

function ligneSalon(slug, nom) {
  const cle = "salon:" + slug;
  const actif = SOC.convCourante && SOC.convCourante.cle === cle;
  const nl = SOC.nonLus.get(cle) || 0;
  return `<li class="soc-conv ${actif ? "active" : ""}" data-action="ouvrir" data-cle="${echapSocial(cle)}">
    <span class="soc-conv-titre">${echapSocial(nom)}</span>${nl ? `<span class="soc-badge">${nl}</span>` : ""}
  </li>`;
}

function titreConversation(cle) {
  if (cle.startsWith("pm:")) {
    const id = cle.slice(3);
    const info = SOC.presence.get(id);
    return info ? info.pseudo : "Utilisateur " + id.slice(0, 6);
  }
  const slug = cle.slice(6);
  const lab = { general: "🌍 Général", musique: "🎵 Musique", beatmaking: "🥁 Beatmaking" };
  return lab[slug] || ("#" + slug);
}

function rendreChat() {
  const zone = document.getElementById("soc-msgs");
  const entete = document.getElementById("soc-chat-titre");
  const actionsAppel = document.getElementById("soc-chat-actions");
  if (!zone) return;
  if (!SOC.convCourante) {
    if (entete) entete.textContent = "Bienvenue sur MonTube Social";
    if (actionsAppel) actionsAppel.innerHTML = "";
    zone.innerHTML = `<div class="soc-accueil">
      <div style="font-size:56px">💬</div>
      <h2>Choisissez une conversation</h2>
      <p>À gauche : les personnes en ligne, vos conversations privées et les salons publics.<br>
      Cliquez sur 💬 pour un message privé, sur 📞/🎥 pour un appel audio ou vidéo.</p>
    </div>`;
    return;
  }
  const c = SOC.convCourante;
  if (entete) entete.innerHTML = echapSocial(titreConversation(c.cle)) + (c.type === "pm" ? ` <span class="soc-sous-titre">message privé</span>` : ` <span class="soc-sous-titre">salon public</span>`);
  if (actionsAppel) {
    actionsAppel.innerHTML = c.type === "pm"
      ? `<button class="soc-btn" data-action="appel-audio-id" data-id="${echapSocial(c.valeur)}" title="Appel audio">📞 Audio</button>
         <button class="soc-btn" data-action="appel-video-id" data-id="${echapSocial(c.valeur)}" title="Appel vidéo">🎥 Vidéo</button>`
      : "";
  }
  const msgs = SOC.historique[c.cle] || [];
  zone.innerHTML = msgs.map(m => bulleMessage(m)).join("");
  zone.scrollTop = zone.scrollHeight;
}

function bulleMessage(m) {
  const mineur = m.de === SOC.monId;
  const heure = new Date(m.ts || Date.now()).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
  const corps = m.img
    ? `<a href="${m.img}" target="_blank" rel="noopener"><img class="soc-image" src="${m.img}" alt="image"></a>`
    : echapSocial(m.t || "");
  return `<div class="soc-bulle ${mineur ? "mine" : "leur"}">
    <div class="soc-bulle-meta">${mineur ? "moi" : echapSocial(m.p || "?")} · ${heure}</div>
    <div class="soc-bulle-corps">${corps}</div>
  </div>`;
}

// ---------- Création d'un salon ----------
function creerSalon() {
  const input = document.getElementById("soc-nouveau-salon");
  if (!input) return;
  let nom = input.value.trim().toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30);
  if (!nom) { alert("Donnez un nom au salon (lettres/chiffres)."); return; }
  input.value = "";
  ouvrirConversation("salon", nom, "#" + nom);
}

// =========================================================
// ============ APPELS AUDIO / VIDÉO (WebRTC) ============
// =========================================================
const ICE_CONFIG = { iceServers: [{ urls: "stun:stun.l.google.com:19302" }, { urls: "stun:stun1.l.google.com:19302" }] };

function topicAppel(de, a) { return SOC_NS + "/appel/" + de + "/" + a; }

async function demarrerAppel(cibleId, video) {
  if (!SOC.connecte) { alert("Vous êtes hors ligne : impossible d'appeler."); return; }
  if (SOC.appel && SOC.appel.actif) { alert("Vous êtes déjà en appel."); return; }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: true,
      video: video ? { width: { ideal: 640 }, height: { ideal: 480 } } : false,
    });
  } catch (e) {
    alert("Accès micro/caméra refusé ou impossible :\n" + (e && e.message ? e.message : e));
    return;
  }
  SOC.appel = {
    actif: true,
    cible: cibleId,
    video: !!video,
    streamLocal: stream,
    pc: null,
    callId: idAuHasard(8),
    timer: null,
    debut: 0,
    enAttente: true, // on attend l'acceptation
    sonnerie: false,
  };
  afficherOverlayAppel("Appel " + (video ? "vidéo" : "audio") + " en cours…");
  lancerSonnerieAppel("attendant");
  await construirePeerConnection();
  demarrerTimerAppel();
}

async function construirePeerConnection() {
  const a = SOC.appel;
  if (!a) return;
  const pc = new RTCPeerConnection(ICE_CONFIG);
  a.pc = pc;
  for (const track of a.streamLocal.getTracks()) pc.addTrack(track, a.streamLocal);
  pc.onicecandidate = (e) => {
    if (e.candidate) publier(topicAppel(SOC.monId, a.cible), { de: SOC.monId, a: a.cible, callId: a.callId, type: "ice", cand: e.candidate.candidate });
  };
  pc.ontrack = (e) => {
    attacherStreamDistant(e.streams[0]);
  };
  pc.onconnectionstatechange = () => {
    if (!SOC.appel) return;
    const etat = pc.connectionState;
    const elStatut = document.getElementById("soc-appel-statut");
    if (etat === "connected") {
      SOC.appel.enAttente = false;
      stopperSonnerie();
      if (elStatut) elStatut.textContent = "Appel en cours — " + duree();
    } else if (etat === "failed") {
      terminerAppelLocal("Échec de la connexion (réseau strict / pas de TURN).");
    } else if (etat === "disconnected") {
      if (elStatut) elStatut.textContent = "Connexion instable…";
    }
  };
  try {
    const offre = await pc.createOffer();
    await pc.setLocalDescription(offre);
    publier(topicAppel(SOC.monId, SOC.appel.cible), {
      de: SOC.monId, a: SOC.appel.cible, callId: SOC.appel.callId,
      type: SOC.appel.enAttente ? "appel" : "offre", sdp: pc.localDescription.sdp, video: SOC.appel.video,
    });
  } catch (e) { console.warn("[MonTube Social] erreur offre", e); }
}

function gererSignalAppel(msg) {
  const a = SOC.appel;
  if (msg.type === "appel") {
    // appel entrant
    if (a && a.actif && a.cible === msg.de && msg.callId === a.callId) return; // déjà en pourtour avec cette personne
    if (a && a.actif) { publier(topicAppel(SOC.monId, msg.de), { de: SOC.monId, a: msg.de, callId: a.callId, type: "bye" }); return; } // occupé
    sonnerieAppelEntrant(msg);
    return;
  }
  if (!a || !a.actif) return;
  if (msg.de !== a.cible && msg.a !== SOC.monId) return;
  if (msg.type === "offre") {
    // l'autre a accepté / répond à notre appel
    if (!a.pc) creerPeerConnectionSilencieuse(msg);
    appliquerOffreDistante(msg);
    return;
  }
  if (msg.type === "reponse") {
    if (a.pc) appliquerReponseDistante(msg);
    return;
  }
  if (msg.type === "ice") {
    if (a.pc && msg.callId === a.callId) ajouterCandidate(msg.cand);
    return;
  }
  if (msg.type === "bye") {
    terminerAppelLocal("Appel terminé.");
    return;
  }
}

async function creerPeerConnectionSilencieuse(msg) {
  // used when we receive an offer while not in a call (rare)
  const a = SOC.appel;
  if (!a) return;
  const pc = new RTCPeerConnection(ICE_CONFIG);
  a.pc = pc;
  pc.onicecandidate = (e) => { if (e.candidate) publier(topicAppel(SOC.monId, a.cible), { de: SOC.monId, a: a.cible, callId: a.callId, type: "ice", cand: e.candidate.candidate }); };
  pc.ontrack = (e) => attacherStreamDistant(e.streams[0]);
  pc.onconnectionstatechange = () => { if (SOC.appel && SOC.appel.pc === pc && pc.connectionState === "connected") { SOC.appel.enAttente = false; stopperSonnerie(); } };
}

async function appliquerOffreDistante(msg) {
  const a = SOC.appel;
  if (!a) return;
  try {
    await a.pc.setRemoteDescription({ type: "offer", sdp: msg.sdp });
    const reponse = await a.pc.createAnswer();
    await a.pc.setLocalDescription(reponse);
    publier(topicAppel(SOC.monId, a.cible), { de: SOC.monId, a: a.cible, callId: a.callId, type: "reponse", sdp: a.pc.localDescription.sdp });
    a.enAttente = false;
    stopperSonnerie();
    demarrerTimerAppel();
    afficherOverlayAppel("Appel en cours avec " + titreConversation("pm:" + a.cible));
  } catch (e) { console.warn("[MonTube Social] offre distante illisible", e); }
}

async function appliquerReponseDistante(msg) {
  const a = SOC.appel;
  if (!a || !a.pc) return;
  try {
    await a.pc.setRemoteDescription({ type: "answer", sdp: msg.sdp });
    a.enAttente = false;
    stopperSonnerie();
    demarrerTimerAppel();
  } catch (e) { console.warn("[MonTube Social] réponse illisible", e); }
}

async function ajouterCandidate(cand) {
  const a = SOC.appel;
  if (!a || !a.pc) return;
  try { await a.pc.addIceCandidate({ candidate: cand, sdpMid: "", sdpMLineIndex: 0 }); } catch {}
}

function attacherStreamDistant(stream) {
  const vid = document.getElementById("soc-appel-distant");
  const aud = document.getElementById("soc-appel-distant-audio");
  const cible = vid || aud;
  if (!cible) return;
  cible.srcObject = stream;
  cible.play().catch(() => {});
}

let timerAppelInterval = null;
function duree() {
  const a = SOC.appel;
  if (!a || !a.debut) return "0:00";
  const s = Math.floor((Date.now() - a.debut) / 1000);
  return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
}
function demarrerTimerAppel() {
  const a = SOC.appel;
  if (!a) return;
  if (!a.debut) a.debut = Date.now();
  clearInterval(timerAppelInterval);
  timerAppelInterval = setInterval(() => {
    const el = document.getElementById("soc-appel-statut");
    if (el && SOC.appel && !SOC.appel.enAttente) el.textContent = "Appel en cours — " + duree();
  }, 1000);
}

function afficherOverlayAppel(texte) {
  const ov = document.getElementById("soc-overlay");
  if (ov) { ov.hidden = false; }
  const st = document.getElementById("soc-appel-statut");
  if (st) st.textContent = texte;
  const local = document.getElementById("soc-appel-local");
  if (local && SOC.appel) { local.srcObject = SOC.appel.streamLocal; local.muted = true; local.play().catch(() => {}); }
  const zoneVideo = document.getElementById("soc-appel-local-video");
  if (zoneVideo) zoneVideo.hidden = !(SOC.appel && SOC.appel.video);
}

function masquerOverlayAppel() {
  const ov = document.getElementById("soc-overlay");
  if (ov) ov.hidden = true;
  const distant = document.getElementById("soc-appel-distant");
  const distantA = document.getElementById("soc-appel-distant-audio");
  if (distant) { distant.srcObject = null; }
  if (distantA) { distantA.srcObject = null; }
  const local = document.getElementById("soc-appel-local");
  if (local) { local.srcObject = null; }
}

function terminerAppelLocal(message) {
  const a = SOC.appel;
  clearInterval(timerAppelInterval);
  stopperSonnerie();
  if (a) {
    try { a.streamLocal.getTracks().forEach(t => t.stop()); } catch {}
    try { if (a.pc) a.pc.close(); } catch {}
  }
  SOC.appel = null;
  masquerOverlayAppel();
  if (message) {
    const zone = document.getElementById("soc-msgs");
    if (zone && SOC.convCourante) {
      // petit message système dans la conversation courante
      SOC.historique[SOC.convCourante.cle] = SOC.historique[SOC.convCourante.cle] || [];
      SOC.historique[SOC.convCourante.cle].push({ de: "system", p: "système", t: message, ts: Date.now() });
      saveHistorique();
      rendreChat();
    } else if (message !== "Appel terminé.") {
      alert(message);
    }
  }
}

function raccrocher() {
  const a = SOC.appel;
  if (a) publier(topicAppel(SOC.monId, a.cible), { de: SOC.monId, a: a.cible, callId: a.callId, type: "bye" });
  terminerAppelLocal("Appel terminé.");
}

function basculerMuet(btn) {
  const a = SOC.appel;
  if (!a) return;
  const tracks = a.streamLocal.getAudioTracks();
  const muet = tracks.some(t => t.enabled);
  tracks.forEach(t => t.enabled = !muet);
  btn.textContent = muet ? "🎙️ Reprendre le son" : "🔇 Couper le son";
}

function basculerCamera(btn) {
  const a = SOC.appel;
  if (!a) return;
  const tracks = a.streamLocal.getVideoTracks();
  if (!tracks.length) { alert("Appel audio uniquement : pas de caméra active."); return; }
  const coupee = tracks.some(t => t.enabled);
  tracks.forEach(t => t.enabled = !coupee);
  btn.textContent = coupee ? "📷 Caméra ON" : "🚫 Caméra OFF";
}

// Sonnerie : bip WebAudio périodique (appel entrant) / ton sur attente
let sonnerieInterval = null;
function lancerSonnerieAppel(mode) {
  stopperSonnerie();
  SOC.appel && (SOC.appel.sonnerie = true);
  const bip = (freqs, dureeMs, pauseMs) => {
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      let t = ctx.currentTime;
      for (const f of freqs) {
        const o = ctx.createOscillator(), g = ctx.createGain();
        o.connect(g); g.connect(ctx.destination);
        o.frequency.value = f; o.type = "sine";
        g.gain.setValueAtTime(0.06, t);
        g.gain.exponentialRampToValueAtTime(0.0001, t + dureeMs / 1000);
        o.start(t); o.stop(t + dureeMs / 1000 + 0.05);
        t += dureeMs / 1000 + 0.03;
      }
      setTimeout(() => ctx.close(), dureeMs * freqs.length + pauseMs + 300);
    } catch {}
  };
  if (mode === "entrant") {
    bip([880, 660], 350, 600);
    sonnerieInterval = setInterval(() => bip([880, 660], 350, 600), 2200);
  } else {
    bip([440], 250, 100);
    sonnerieInterval = setInterval(() => bip([440], 250, 100), 4000);
  }
}
function stopperSonnerie() {
  clearInterval(sonnerieInterval);
  sonnerieInterval = null;
}

let appelEntrantMsg = null;
function sonnerieAppelEntrant(msg) {
  appelEntrantMsg = msg;
  lancerSonnerieAppel("entrant");
  const ov = document.getElementById("soc-overlay-incoming");
  const nom = document.getElementById("soc-incoming-nom");
  if (nom) nom.textContent = titreConversation("pm:" + msg.de) + " vous appelle (" + (msg.video ? "vidéo" : "audio") + ")";
  if (ov) ov.hidden = false;
}

function accepterAppelEntrant() {
  const msg = appelEntrantMsg;
  appelEntrantMsg = null;
  const ov = document.getElementById("soc-overlay-incoming");
  if (ov) ov.hidden = true;
  stopperSonnerie();
  if (!msg) return;
  demarrerAppel(msg.de, !!msg.video);
  // une fois notre offre générée, l'appelant répondra via "offre" → on applique
}

function refuserAppelEntrant() {
  const msg = appelEntrantMsg;
  appelEntrantMsg = null;
  const ov = document.getElementById("soc-overlay-incoming");
  if (ov) ov.hidden = true;
  stopperSonnerie();
  if (msg) publier(topicAppel(SOC.monId, msg.de), { de: SOC.monId, a: msg.de, callId: msg.callId, type: "bye" });
}

// ---------- Pseudo ----------
function changerPseudo() {
  const u = (typeof sessionUser === "function") ? sessionUser() : null;
  if (u) { alert("Votre pseudo vient de votre compte MonTube (" + u.pseudo + ")."); return; }
  const p = prompt("Votre pseudo sur MonTube Social :", monPseudoSocial());
  if (p && p.trim()) { localStorage.setItem(SOC_PSEUDO_KEY, p.trim().slice(0, 30)); rendreSidebar(); }
}

// ---------- Événements UI ----------
function clicSocial(e) {
  const cible = e.target.closest("[data-action]");
  if (!cible) return;
  const action = cible.dataset.action;
  if (action === "pm") ouvrirConversation("pm", cible.dataset.id, "");
  else if (action === "ouvrir") ouvrirConversation(cible.dataset.cle.startsWith("pm:") ? "pm" : "salon", cible.dataset.cle.slice(cible.dataset.cle.indexOf(":") + 1), "");
  else if (action === "appel-audio" || action === "appel-video" || action === "appel-audio-id" || action === "appel-video-id") demarrerAppel(cible.dataset.id, action === "appel-video" || action === "appel-video-id");
}

// ---- Rafraîchissement de la liste des personnes en ligne (throttlé) ----
let listeTimer = null;
function majListeEnLigneDebounced() {
  clearTimeout(listeTimer);
  listeTimer = setTimeout(majListeEnLigne, 250);
}

// ---------- Démarrage ----------
function demarrerSocial() {
  chargerHistorique();
  statut("Connexion…", false);
  rendreSidebar();
  rendreChat();

  const zone = document.getElementById("soc-msgs");
  if (zone) zone.addEventListener("click", clicSocial);
  const side = document.getElementById("soc-side");
  if (side) side.addEventListener("click", (e) => {
    const cible = e.target.closest("[data-action]");
    if (!cible) return;
    const action = cible.dataset.action;
    if (action === "pm" || action === "ouvrir") clicSocial(e);
    else if (action === "pseudo") changerPseudo();
    else if (action === "salon") {
      const input = document.getElementById("soc-nouveau-salon");
      if (input && input.value.trim()) creerSalon();
      else { const nom = prompt("Nom du nouveau salon public :"); if (nom) { ouvrirConversation("salon", nom.toLowerCase().replace(/[^a-z0-9-]/g, "-"), nom); } }
    }
    else if (action === "appel-audio" || action === "appel-video") clicSocial(e);
  });

  const boutonEnvoi = document.getElementById("soc-envoyer");
  if (boutonEnvoi) boutonEnvoi.addEventListener("click", envoyerMessage);
  const input = document.getElementById("soc-input");
  if (input) input.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); envoyerMessage(); } });

  const imageBtn = document.getElementById("soc-image");
  const imageInput = document.getElementById("soc-image-fichier");
  if (imageBtn && imageInput) {
    imageBtn.addEventListener("click", () => imageInput.click());
    imageInput.addEventListener("change", () => { if (imageInput.files[0]) envoyerImage(imageInput.files[0]); imageInput.value = ""; });
  }

  const raccro = document.getElementById("soc-raccrocher");
  if (raccro) raccro.addEventListener("click", raccrocher);
  const muet = document.getElementById("soc-muet");
  if (muet) muet.addEventListener("click", () => basculerMuet(muet));
  const cam = document.getElementById("soc-cam");
  if (cam) cam.addEventListener("click", () => basculerCamera(cam));
  const accepter = document.getElementById("soc-accepter");
  if (accepter) accepter.addEventListener("click", accepterAppelEntrant);
  const refuser = document.getElementById("soc-refuser");
  if (refuser) refuser.addEventListener("click", refuserAppelEntrant);

  const pseudoBtn = document.getElementById("soc-pseudo-btn");
  if (pseudoBtn) pseudoBtn.addEventListener("click", changerPseudo);

  window.addEventListener("beforeunload", () => {
    // retire notre battement de présence (message conservé vide = suppression)
    try { if (SOC.client && SOC.connecte) SOC.client.publish(SOC_NS + "/pres/" + SOC.monId, "", { qos: 0, retain: true }); } catch {}
  });

  if (typeof mqtt === "undefined") {
    statut("Librairie MQTT non chargée — vérifiez votre connexion internet.", false);
    return;
  }
  connexionMQTTSociale(0);
}

document.addEventListener("DOMContentLoaded", demarrerSocial);