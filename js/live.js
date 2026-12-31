// ===== Live MonTube : chat temps réel + webcam (WebRTC via MQTT public) =====
// La page est 100% statique : le "serveur" est un broker MQTT public gratuit.
// - Chat        : topic  montube-live-2026/chat/general
// - Présence    : chaque live émet un battement de cœur sur montube-live-2026/presence/<id>
// - Signaling   : montube-live-2026/live/<id>/watch  (requêtes spectateurs -> broadcaster)
//                 montube-live-2026/live/<id>/view/<vid>  (offres/ICE broadcaster -> spectateur)

"use strict";

// ---------- Identité ----------
const LIVE_ID_KEY = "montube_live_id";
function monClientId() {
  // Identité PAR ONGLET (sessionStorage). Si l'ID était partagé via localStorage,
  // deux onglets du même navigateur utilisaient le MÊME clientId MQTT : le broker
  // éjectait l'un en boucle, ce qui coupait les appels VoIP juste après décrochage.
  let id = sessionStorage.getItem(LIVE_ID_KEY);
  if (!id) {
    id = "u" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
    sessionStorage.setItem(LIVE_ID_KEY, id);
  }
  return id;
}
const CLIENT_ID = monClientId();

function monPseudo() {
  try {
    const u = sessionUser();
    if (u && u.pseudo) return String(u.pseudo).slice(0, 30);
  } catch {}
  let p = localStorage.getItem("montube_live_pseudo");
  if (!p) {
    p = "Invité-" + CLIENT_ID.slice(1, 6);
    localStorage.setItem("montube_live_pseudo", p);
  }
  return p;
}
function setPseudoLive(p) {
  p = String(p || "").trim().slice(0, 30);
  if (p) localStorage.setItem("montube_live_pseudo", p);
}

// ---------- Éléments ----------
let elChat, elInput, elStatus, elDot, elList, elStage, elPseudoInput;

// ---------- MQTT ----------
const NS = "montube-live-2026";
const BROKERS = [
  { url: "wss://broker.emqx.io:8084/mqtt", name: "EMQX" },
  { url: "wss://broker.hivemq.com:8884/mqtt", name: "HiveMQ" },
  { url: "wss://test.mosquitto.org:8081/mqtt", name: "Mosquitto" }
];
let mqttClient = null;
let brokerIndex = 0;
let mqttOk = false;
let mqttConnecting = false;
let currentClient = null; // tentative EN COURS (pas encore connectée)

// Présence des lives
const presence = new Map(); // bid -> {pseudo, ts, topic}

// Broadcaster
let localStream = null;
let jeDiffuse = false;
let heartbeatTimer = null;
const pcsBroadcaster = new Map(); // vid -> RTCPeerConnection

// Spectateur
let currentWatch = null; // {bid, pseudo, pc, vid}

// ---------- Connexion ----------
function setStatus(state, text) {
  if (!elDot) return;
  elDot.className = "live-dot " + (state === "on" ? "on" : state === "off" ? "off" : "");
  if (elStatus) elStatus.textContent = text;
}

function connectMqtt() {
  // Idempotent : live.js et voip.js peuvent appeler cette fonction au chargement
  if (mqttClient || mqttConnecting) return;
  // On tourne en boucle sur les 3 brokers sans jamais abandonner définitivement.
  if (brokerIndex >= BROKERS.length) brokerIndex = 0;
  const b = BROKERS[brokerIndex];
  mqttConnecting = true;
  setStatus("", "Connexion au serveur de chat (" + b.name + ")…");

  const client = mqtt.connect(b.url, {
    clientId: CLIENT_ID,
    clean: true,
    keepalive: 25,
    reconnectPeriod: 4000,
    connectTimeout: 8000,
    protocolVersion: 4
  });
  currentClient = client;
  let ended = false;
  let everConnected = false;
  let watchdog = null;
  let failover = null;

  const clearTimers = () => {
    if (watchdog) { clearTimeout(watchdog); watchdog = null; }
    if (failover) { clearTimeout(failover); failover = null; }
  };

  // Abandonne cette tentative et passe au broker suivant sans toucher aux clients plus récents.
  const switchBroker = () => {
    if (ended) return;
    ended = true;
    clearTimers();
    try { client.end(true); } catch {}
    if (currentClient === client) currentClient = null;
    if (mqttClient === client) mqttClient = null;
    mqttConnecting = false;
    mqttOk = false;
    brokerIndex = (brokerIndex + 1) % BROKERS.length;
    setTimeout(connectMqtt, 400);
  };

  client.on("connect", () => {
    if (ended) return;
    const firstConnect = !everConnected;
    everConnected = true;
    clearTimers();
    mqttOk = true;
    mqttConnecting = false;
    mqttClient = client;
    currentClient = null;
    setStatus("on", "🟢 Connecté — le chat est en ligne");
    if (firstConnect) systemMsg("Bienvenue " + monPseudo() + " ! Tu peux discuter et regarder/démarrer un live.");
    client.subscribe(NS + "/chat/general", { qos: 0 });
    client.subscribe(NS + "/presence/+", { qos: 0 });
    if (currentWatch && currentWatch.viewTopic) {
      try { client.subscribe(currentWatch.viewTopic, { qos: 0 }); } catch {}
    }
    sendChatSystemJoin();
    // CRUCIAL : avec clean:true, chaque (re)connexion MQTT efface les abonnements.
    // On réabonne VoIP à chaque "connect" (et pas seulement au premier chargement).
    if (typeof voipMqttConnect === "function") {
      try { voipMqttConnect(client); } catch (e) { console.error("voipMqttConnect", e); }
    }
  });

  client.on("message", (topic, payload) => {
    if (ended) return;
    try { onMqttMessage(String(topic), JSON.parse(payload.toString())); } catch {}
  });

  client.on("close", () => {
    if (ended) return;
    mqttOk = false;
    setStatus("off", "🔴 Déconnecté du serveur de chat…");
    if (!everConnected) {
      // Broker injoignable dès le départ : bascule rapide vers le suivant.
      if (!failover) failover = setTimeout(switchBroker, 1500);
    } else if (!failover) {
      // mqtt.js retente tout seul toutes les 4 s ; si ça échoue pendant 20 s,
      // on change de broker pour ne pas rester hors ligne indéfiniment.
      failover = setTimeout(switchBroker, 20000);
    }
  });

  client.on("error", () => {
    if (ended) return;
    if (!everConnected && !failover) failover = setTimeout(switchBroker, 6000);
  });

  // Si le broker ne répond ni connect ni error (connexion bloquée), bascule au bout de 9 s.
  watchdog = setTimeout(() => { if (!everConnected) switchBroker(); }, 9000);
}

// ---------- Messages MQTT ----------
function onMqttMessage(topic, data) {
  // VoIP (calls + présence) -> géré par voip.js
  if (typeof voipOnMqttMessage === "function") {
    const t = String(topic);
    if (t.startsWith(NS + "/calls/") || t.startsWith(NS + "/voip/") || t.startsWith(NS + "/group/") || t.startsWith(NS + "/group-presence/")) {
      try { voipOnMqttMessage(t, data); } catch (e) { console.error("voip", e); }
      return;
    }
  }
  // Chat
  if (topic === NS + "/chat/general") {
    if (data && data.type === "msg") renderChatMsg(data);
    return;
  }
  // Présence des lives
  if (topic.startsWith(NS + "/presence/")) {
    const bid = topic.split("/").pop();
    if (bid === CLIENT_ID) return; // mon propre heartbeat
    presence.set(bid, { pseudo: data.pseudo || "?", ts: Date.now() });
    renderLiveList();
    return;
  }
  // Signaling broadcast -> spectateur (offres / ICE)
  if (topic.startsWith(NS + "/live/") && topic.includes("/view/")) {
    onSignalFromBroadcaster(data);
    return;
  }
  // Signaling spectateur -> broadcaster (requêtes / réponses / ICE)
  if (topic.endsWith("/watch")) {
    onWatchRequest(topic, data);
    return;
  }
}

// ---------- Chat ----------
function sendChat() {
  const text = (elInput.value || "").trim();
  if (!text || !mqttClient) return;
  elInput.value = "";
  setPseudoLive(monPseudo());
  mqttClient.publish(NS + "/chat/general", JSON.stringify({
    type: "msg", id: CLIENT_ID, pseudo: monPseudo(), text: text.slice(0, 500), ts: Date.now()
  }), { qos: 0 });
}

function sendChatSystemJoin() {
  // Petit message de présence (pas trop bruyant : uniquement à l'arrivée)
  try {
    mqttClient.publish(NS + "/chat/general", JSON.stringify({
      type: "msg", id: CLIENT_ID, pseudo: monPseudo(), text: "", ts: Date.now(), sys: "join"
    }), { qos: 0 });
  } catch {}
}

function renderChatMsg(data) {
  const div = document.createElement("div");
  if (data.sys === "join") {
    div.className = "live-msg system";
    div.textContent = "👋 " + (data.pseudo || "?") + " a rejoint le chat";
  } else {
    div.className = "live-msg";
    const when = document.createElement("span");
    when.className = "when";
    when.textContent = new Date(data.ts || Date.now()).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
    const who = document.createElement("span");
    who.className = "who";
    who.textContent = (data.pseudo || "?") + " : ";
    div.appendChild(who);
    div.appendChild(document.createTextNode(String(data.text || "")));
    div.appendChild(when);
  }
  elChat.appendChild(div);
  // Limite locale
  while (elChat.childElementCount > 200) elChat.removeChild(elChat.firstChild);
  elChat.scrollTop = elChat.scrollHeight;
}

function systemMsg(text) {
  if (!elChat) return;
  const div = document.createElement("div");
  div.className = "live-msg system";
  div.textContent = text;
  elChat.appendChild(div);
  elChat.scrollTop = elChat.scrollHeight;
}

// ---------- Liste des lives ----------
function renderLiveList() {
  if (!elList) return;
  const now = Date.now();
  const items = [];
  for (const [bid, p] of presence.entries()) {
    if (now - p.ts > 12000) { presence.delete(bid); continue; }
    items.push({ bid, ...p });
  }
  if (!items.length) {
    elList.innerHTML = '<p class="live-empty">Aucun live pour le moment. Lance le premier ! 🔴</p>';
    return;
  }
  elList.innerHTML = "";
  items.sort((a, b) => b.ts - a.ts);
  for (const it of items) {
    const row = document.createElement("div");
    row.className = "live-item";
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = "🔴 " + it.pseudo;
    const badge = document.createElement("span");
    badge.className = "badge-live";
    badge.textContent = "EN DIRECT";
    const btn = document.createElement("button");
    btn.className = "live-btn";
    btn.textContent = "▶ Regarder";
    btn.onclick = () => regarderLive(it.bid);
    row.appendChild(name);
    row.appendChild(badge);
    row.appendChild(btn);
    elList.appendChild(row);
  }
}
setInterval(renderLiveList, 5000);

// ---------- Broadcaster : diffuser ----------
async function demarrerLive() {
  try {
    localStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
  } catch (e) {
    alert("Accès webcam/micro refusé ou impossible : " + (e && e.message ? e.message : e));
    return;
  }
  jeDiffuse = true;
  renderStage();
  heartbeat();
  heartbeatTimer = setInterval(heartbeat, 4000);
  systemMsg("🔴 Tu es en direct. Les autres visiteurs peuvent te regarder.");
}

function heartbeat() {
  if (!mqttClient || !jeDiffuse) return;
  try {
    mqttClient.publish(NS + "/presence/" + CLIENT_ID, JSON.stringify({ pseudo: monPseudo(), ts: Date.now() }), { qos: 0 });
  } catch {}
}

function arreterLive() {
  jeDiffuse = false;
  if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
  if (mqttClient) {
    try { mqttClient.publish(NS + "/presence/" + CLIENT_ID, JSON.stringify({ pseudo: monPseudo(), ts: 0 }), { qos: 0, retain: false }); } catch {}
  }
  for (const [, pc] of pcsBroadcaster) { try { pc.close(); } catch {} }
  pcsBroadcaster.clear();
  if (localStream) { localStream.getTracks().forEach(t => t.stop()); localStream = null; }
  renderStage();
  systemMsg("⏹ Live terminé.");
}

function renderStage() {
  if (!elStage) return;
  if (jeDiffuse) {
    elStage.innerHTML = "";
    const box = document.createElement("div");
    box.className = "live-video-box";
    const v = document.createElement("video");
    v.autoplay = true; v.muted = true; v.playsInline = true;
    box.appendChild(v);
    const tag = document.createElement("div");
    tag.className = "live-tag";
    tag.innerHTML = '<span class="live-dot on"></span> EN DIRECT';
    box.appendChild(tag);
    elStage.appendChild(box);
    v.srcObject = localStream;
    const btn = document.createElement("button");
    btn.className = "live-btn danger";
    btn.textContent = "⏹ Arrêter le live";
    btn.onclick = arreterLive;
    elStage.appendChild(btn);
  } else {
    elStage.innerHTML = "";
    const empty = document.createElement("p");
    empty.className = "live-empty";
    empty.textContent = "Aucune diffusion en cours sur ton écran.";
    elStage.appendChild(empty);
    const btn = document.createElement("button");
    btn.className = "live-btn";
    btn.textContent = "🔴 Démarrer mon live webcam";
    btn.onclick = demarrerLive;
    elStage.appendChild(btn);
  }
}

// ---------- Signaling broadcaster ----------
function onWatchRequest(watchTopic, data) {
  if (!jeDiffuse || !data) return;
  const vid = String(data.vid || "").slice(0, 40);
  if (!vid) return;

  let pc = pcsBroadcaster.get(vid);
  if (data.type === "watch" && !pc) {
    pc = new RTCPeerConnection({ iceServers: [{ urls: "stun:stun.l.google.com:19302" }] });
    pcsBroadcaster.set(vid, pc);
    if (localStream) localStream.getTracks().forEach(t => pc.addTrack(t, localStream));
    pc.onicecandidate = (e) => {
      publishWatch(watchTopic, { type: "ice", vid, cand: e.candidate });
    };
    pc.onconnectionstatechange = () => {
      if (["failed", "closed", "disconnected"].includes(pc.connectionState)) {
        setTimeout(() => {
          if (pcsBroadcaster.has(vid) && pc.connectionState === "failed") {
            try { pc.close(); } catch {}
            pcsBroadcaster.delete(vid);
          }
        }, 3000);
      }
    };
    pc.createOffer().then(offer => pc.setLocalDescription(offer))
      .then(() => publishWatch(watchTopic, { type: "offer", vid, sdp: pc.localDescription }))
      .catch(() => {});
  } else if (data.type === "answer" && pc) {
    pc.setRemoteDescription(new RTCSessionDescription(data.sdp)).catch(() => {});
  } else if (data.type === "ice" && pc && data.cand) {
    pc.addIceCandidate(data.cand).catch(() => {});
  } else if (data.type === "bye") {
    const p = pcsBroadcaster.get(vid);
    if (p) { try { p.close(); } catch {} pcsBroadcaster.delete(vid); }
  }
}

function publishWatch(watchTopic, payload) {
  if (!mqttClient) return;
  try { mqttClient.publish(watchTopic, JSON.stringify(payload), { qos: 0 }); } catch {}
}

// ---------- Spectateur : regarder ----------
async function regarderLive(bid) {
  if (bid === CLIENT_ID) { alert("C'est ton propre live ! 😄"); return; }
  if (currentWatch) fermerLive();
  if (!mqttClient) return;

  const vid = CLIENT_ID;
  const viewTopic = NS + "/live/" + bid + "/view/" + vid;
  const watchTopic = NS + "/live/" + bid + "/watch";

  const pc = new RTCPeerConnection({ iceServers: [{ urls: "stun:stun.l.google.com:19302" }] });
  currentWatch = { bid, vid, pc, viewTopic, watchTopic };
  renderWatchUI();

  pc.onicecandidate = (e) => publishWatch(watchTopic, { type: "ice", vid, cand: e.candidate });
  pc.ontrack = (e) => {
    const v = document.getElementById("live-player");
    if (v && e.streams[0]) { v.srcObject = e.streams[0]; v.play().catch(() => {}); }
  };
  pc.onconnectionstatechange = () => {
    if (["failed", "disconnected"].includes(pc.connectionState) && currentWatch && currentWatch.bid === bid) {
      systemMsg("⚠️ Connexion vidéo interrompue (le flux peut être bloqué par le réseau).");
    }
  };

  // S'abonner à son topic de vue (offres du broadcaster)
  mqttClient.subscribe(viewTopic, { qos: 0 });

  // Demander le flux
  publishWatch(watchTopic, { type: "watch", vid });

  // Sécurité : pas de réponse dans les 15 s -> échec
  setTimeout(() => {
    if (currentWatch && currentWatch.bid === bid && currentWatch.pc === pc && pc.connectionState === "new" && !currentWatch.gotOffer) {
      systemMsg("⚠️ Le live n'a pas répondu. Il est peut-être parti, ou le réseau bloque la connexion directe (P2P).");
      fermerLive();
    }
  }, 15000);
}

function onSignalFromBroadcaster(data) {
  if (!data || !currentWatch) return;
  const pc = currentWatch.pc;
  if (data.type === "offer") {
    currentWatch.gotOffer = true;
    pc.setRemoteDescription(new RTCSessionDescription(data.sdp))
      .then(() => pc.createAnswer())
      .then(answer => pc.setLocalDescription(answer))
      .then(() => publishWatch(currentWatch.watchTopic, { type: "answer", vid: currentWatch.vid, sdp: pc.localDescription }))
      .catch(() => {});
  } else if (data.type === "ice" && data.cand) {
    pc.addIceCandidate(data.cand).catch(() => {});
  }
}

function fermerLive() {
  if (!currentWatch) return;
  const { bid, vid, watchTopic, pc } = currentWatch;
  try { publishWatch(watchTopic, { type: "bye", vid }); } catch {}
  try { pc.close(); } catch {}
  if (mqttClient) { try { mqttClient.unsubscribe(currentWatch.viewTopic); } catch {} }
  currentWatch = null;
  renderWatchUI();
}

function renderWatchUI() {
  if (!elStage) return;
  if (currentWatch) {
    const box = document.createElement("div");
    box.className = "live-video-box";
    const v = document.createElement("video");
    v.id = "live-player";
    v.autoplay = true; v.playsInline = true; v.controls = false;
    box.appendChild(v);
    const tag = document.createElement("div");
    tag.className = "live-tag";
    tag.innerHTML = '<span class="live-dot on"></span> EN DIRECT';
    box.appendChild(tag);
    elStage.innerHTML = "";
    elStage.appendChild(box);
    const btn = document.createElement("button");
    btn.className = "live-btn danger";
    btn.textContent = "✖ Fermer le live";
    btn.onclick = fermerLive;
    elStage.appendChild(btn);
    // Activer le son au clic (politiques navigateur)
    v.onclick = () => { v.muted = false; v.play().catch(() => {}); };
  } else if (jeDiffuse) {
    renderStage();
  } else {
    renderStage();
  }
}

// ---------- Init ----------
document.addEventListener("DOMContentLoaded", () => {
  elChat = document.getElementById("live-chat-messages");
  elInput = document.getElementById("live-chat-input");
  elStatus = document.getElementById("live-status-text");
  elDot = document.getElementById("live-status-dot");
  elList = document.getElementById("live-list");
  elStage = document.getElementById("live-stage");
  elPseudoInput = document.getElementById("live-pseudo");

  if (elPseudoInput) {
    elPseudoInput.value = monPseudo();
    elPseudoInput.addEventListener("change", () => setPseudoLive(elPseudoInput.value));
  }
  if (elInput) {
    elInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendChat(); }
    });
  }
  renderLiveList();
  connectMqtt();
});