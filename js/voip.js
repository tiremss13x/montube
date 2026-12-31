// ===== VoIP MonTube : appels vocaux & vidéo 1-à-1 + appels de groupe =====
// Technique : WebRTC (média pair-à-pair, chiffré SRTP) dont la signalisation
// passe par les MÊMES brokers MQTT publics que la page Live (js/live.js).
// Appels de groupe : topologie mesh (chaque participant relie chaque autre),
// présence via des messages retained + battement toutes les 5 s.
//
// Signalisation : topic  montube-live-2026/calls/<from>/<to>
//   - invite : appelant -> called   {from,to,type:"invite",callId,pseudo,video}
//   - accept : called -> appelant   {from,to,type:"accept",callId}
//   - decline : called -> appelant  {from,to,type:"decline",callId,reason}
//   - offer / answer / ice / bye : pendant l'établissement et l'appel
// Présence : montube-live-2026/voip/presence/<id> (battement toutes les 5 s)
//
// Dépend de bindings globaux définis dans js/live.js : CLIENT_ID, monPseudo(),
// mqttClient, systemMsg(). Les deux fichiers sont des scripts classiques :
// les déclarations top-level (let/const/function) sont partagées.

"use strict";

const VOIP_NS = "montube-live-2026";
const VOIP_ICE = { iceServers: [{ urls: "stun:stun.l.google.com:19302" }] };

const voipPeers = new Map(); // id -> {pseudo, ts}

let voipCall = null;          // {peerId, peerPseudo, video, callId, phase}
let voipLocalStream = null;
let voipRemoteStream = null;  // flux distant conservé même si l'overlay est reconstruit
let voipPendingIce = [];      // candidats ICE reçus avant la description distante
let voipRemoteReady = false;  // description distante posée ?
let voipPC = null;
let voipSeconds = 0;
let voipClock = null;
let voipRingTimeout = null;
let voipHeartbeatTimer = null;
let voipSubscribedClient = null; // client mqtt actuellement abonné
let voipMicOn = true;
let voipCamOn = true;

let elVoipUsers = null, elVoipStatusText = null, elVoipStatusDot = null, elVoipGroupBtn = null;
let voipOverlay = null;

// ===== sons (Web Audio : tonalités de téléphone générées, aucun fichier requis) =====
let voipACtx = null;
let voipRingTimer = null;

function voipAudioCtx() {
  try {
    if (!voipACtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) voipACtx = new AC();
    }
    if (voipACtx && voipACtx.state === "suspended") voipACtx.resume().catch(() => {});
  } catch (e) {}
  return voipACtx;
}

function voipBeep(freq, dur, vol = 0.06, type = "sine") {
  const ctx = voipAudioCtx();
  if (!ctx) return;
  try {
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.type = type; o.frequency.value = freq;
    o.connect(g); g.connect(ctx.destination);
    const t = ctx.currentTime;
    g.gain.setValueAtTime(vol, t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.start(t); o.stop(t + dur + 0.05);
  } catch (e) {}
}

function voipStopRing() {
  if (voipRingTimer) { clearInterval(voipRingTimer); voipRingTimer = null; }
}

function voipStartRing(incoming) {
  voipStopRing();
  voipAudioCtx(); // déverrouillage audio pendant un geste utilisateur (clic d'appel)
  const play = () => {
    if (incoming) { // sonnerie entrante : deux notes montantes
      voipBeep(660, 0.35, 0.07, "triangle");
      setTimeout(() => voipBeep(880, 0.35, 0.07, "triangle"), 420);
    } else {
      voipBeep(425, 1, 0.05); // tonalité d'appel sortant ~ 425 Hz
    }
  };
  play();
  voipRingTimer = setInterval(play, incoming ? 3000 : 4000);
}

// ===================== APPELS DE GROUPE (topologie mesh) =====================
// Chaque participant relie chaque autre (N-1 connexions). Signalisation via
// montube-live-2026/group/<callId> ; présence via group-presence/<id> (retained).
let voipGroup = null;
// { callId, initiator, members:Set<pseudo>, localStream, pcs:Map, clock, presenceTimer, startedAt }

function voipGroupTopic() { return VOIP_NS + "/group/" + voipGroup.callId; }

function voipGroupPub(payload) {
  try {
    if (voipGroup && typeof mqttClient !== "undefined" && mqttClient.connected)
      mqttClient.publish(voipGroupTopic(), JSON.stringify(payload));
  } catch (e) {}
}

async function voipStartGroupCall(userIds, withVideo) {
  if (voipGroup) return systemMsg("⚠️ Tu es déjà dans un appel de groupe.");
  if (voipCall) voipEnd(false, ""); // coupe un appel 1-to-1 en cours
  if (!userIds || !userIds.length) return systemMsg("⚠️ Aucun participant en ligne.");
  let stream = null;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: !!withVideo }); }
  catch (e) {
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
    catch (e2) { return systemMsg("⚠️ Micro/caméra refusés, appel de groupe impossible."); }
  }
  voipGroup = {
    callId: Math.random().toString(36).slice(2, 10),
    initiator: true,
    members: new Set(),
    known: new Map(),
    localStream: stream,
    pcs: new Map(),
    startedAt: Date.now(),
    clock: null,
    presenceTimer: null,
  };
  // Invite chaque participant via le topic d'appel 1-to-1 existant
  for (const pid of userIds) {
    try { voipPub({ from: CLIENT_ID, to: String(pid), type: "group-invite", callId: voipGroup.callId, pseudo: monPseudo() }); } catch (e) {}
  }
  voipBuildGroupOverlay();
  voipBeep(660, 0.15, 0.07); setTimeout(() => voipBeep(880, 0.2, 0.06), 170);
  voipGroupPresenceHeartbeat();
  voipGroupSub();
  voipGroup.presenceTimer = setInterval(voipGroupPresenceHeartbeat, 5000);
  systemMsg("👥 Appel de groupe créé (" + (userIds.length + 1) + " participants) — en attente des pairs…");
  voipSetStatus("on", "👥 Appel de groupe en cours (" + (userIds.length + 1) + ")");
}

async function voipJoinGroupCall(callId, who) {
  if (voipGroup) return;
  if (voipCall) { systemMsg("⚠️ Tu es déjà en appel 1-to-1."); return; }
  // Le participant doit avoir son propre micro pour être audible
  let stream = null;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
  catch (e) { try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); } catch (e2) { systemMsg("⚠️ Micro refusé : tu entendras le groupe mais tu ne sera pas audible."); } }
  if (voipGroup) return; // déjà parti entre-temps
  voipGroup = {
    callId,
    initiator: false,
    members: new Set(),
    known: new Map(),
    localStream: stream,
    pcs: new Map(),
    startedAt: Date.now(),
    clock: null,
    presenceTimer: null,
    joinerPseudo: who,
  };
  voipBuildGroupOverlay();
  voipGroupPresenceHeartbeat();
  voipGroupSub();
  voipGroup.presenceTimer = setInterval(voipGroupPresenceHeartbeat, 5000);
  systemMsg("👥 Tu as rejoint l'appel de groupe de " + who + ".");
}

function voipGroupLeave() {
  const g = voipGroup;
  if (!g) return;
  try {
    g.pcs.forEach(rec => { try { rec.pc.close(); } catch (e) {} });
    if (g.localStream) g.localStream.getTracks().forEach(t => { try { t.stop(); } catch (e) {} });
    if (g.presenceTimer) clearInterval(g.presenceTimer);
    if (g.clock) clearInterval(g.clock);
    voipPubRetained(VOIP_NS + "/group-presence/" + CLIENT_ID, "{}"); // marque la sortie
  } catch (e) {}
  voipGroup = null;
  const ov = document.getElementById("voip-group-overlay");
  if (ov) ov.remove();
  systemMsg("👥 Appel de groupe terminé.");
  voipSetStatus("on", "🟢 En ligne — tu peux appeler");
}

function voipGroupPresenceHeartbeat() {
  const g = voipGroup;
  const payload = { pseudo: monPseudo(), cid: CLIENT_ID, ts: Date.now() };
  if (g) payload.callId = g.callId;
  try { voipPubRetained(VOIP_NS + "/group-presence/" + CLIENT_ID, payload); } catch (e) {}
}

// Abonnements obligatoires pour un appel de groupe : le topic de signalisation
// du groupe ET le topic de présence global (découverte des pairs).
function voipGroupSub() {
  const g = voipGroup;
  if (!g) return;
  if (typeof mqttClient !== "undefined" && mqttClient.connected) {
    try { mqttClient.subscribe(VOIP_NS + "/group/" + g.callId, { qos: 0 }); } catch (e) {}
    try { mqttClient.subscribe(VOIP_NS + "/group-presence/+", { qos: 0 }); } catch (e) {}
  }
}

function voipGroupHandlePresence(payload) {
  try {
    const p = typeof payload === "string" ? JSON.parse(payload || "{}") : payload;
    if (!p || !p.cid || p.cid === CLIENT_ID) return;
    voipGroupPresenceMap.set(String(p.cid), { ts: Date.now(), callId: p.callId || null });
    if (voipGroup && p.callId && p.callId === voipGroup.callId) {
      voipGroupEnsurePeer(String(p.cid), p.pseudo);
    }
  } catch (e) {}
}
const voipGroupPresenceMap = new Map();

function voipPubRetained(topic, payload) {
  try {
    if (typeof mqttClient !== "undefined" && mqttClient && mqttClient.connected)
      mqttClient.publish(topic, typeof payload === "string" ? payload : JSON.stringify(payload), { qos: 0, retain: true });
  } catch (e) {}
}

// ---------- maillage : découverte des pairs et connexions ----------
function voipGroupEnsurePeer(peerId, pseudo) {
  const g = voipGroup;
  if (!g || !peerId || peerId === CLIENT_ID) return;
  if (!g.known) g.known = new Map();
  if (g.known.has(peerId)) { if (pseudo) g.known.get(peerId).pseudo = pseudo; return; }
  g.known.set(peerId, { pseudo: String(pseudo || "?").slice(0, 30), offered: false });
  // Règle anti-conflit d'offres : celui dont l'ID est le plus petit crée l'offer.
  if (String(CLIENT_ID) < String(peerId)) voipGroupCreateOffer(peerId);
  systemMsg("👥 Participant ajouté à l'appel de groupe : " + (pseudo || peerId));
  voipGroupRenderCount();
}

async function voipGroupCreateOffer(peerId) {
  const g = voipGroup;
  if (!g) return;
  const rec = g.known.get(peerId);
  if (!rec || rec.offered) return;
  rec.offered = true;
  const pc = voipGroupGetPC(peerId);
  try {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    voipGroupPub({ from: CLIENT_ID, to: peerId, type: "offer", sdp: pc.localDescription, pseudo: monPseudo() });
  } catch (e) { console.error("group offer", e); }
}

function voipGroupGetPC(peerId) {
  const g = voipGroup;
  let rec = g.pcs.get(peerId);
  if (rec) return rec.pc;
  const pc = new RTCPeerConnection(VOIP_ICE);
  const stream = new MediaStream();
  g.pcs.set(peerId, { pc, stream });
  (g.localStream ? g.localStream.getTracks() : []).forEach(t => {
    try { pc.addTrack(t, g.localStream); } catch (e) {}
  });
  pc.onicecandidate = e => {
    if (e.candidate) voipGroupPub({ from: CLIENT_ID, to: peerId, type: "ice", candidate: e.candidate });
  };
  pc.ontrack = e => {
    e.streams[0].getTracks().forEach(t => { try { stream.addTrack(t); } catch (err) {} });
    voipGroupRenderRemote(peerId);
  };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === "failed") { voipGroupDropPeer(peerId); }
  };
  return pc;
}

function voipGroupDropPeer(peerId) {
  const g = voipGroup;
  if (!g) return;
  const rec = g.pcs.get(peerId);
  if (rec) { try { rec.pc.close(); } catch (e) {} g.pcs.delete(peerId); }
  if (g.known) g.known.delete(peerId);
  const el = document.getElementById("vg-" + peerId);
  if (el) el.remove();
  voipGroupRenderCount();
}

async function voipGroupOnSignal(data) {
  const g = voipGroup;
  try {
    if (!data || !data.from || data.from === CLIENT_ID) return; // diffusion : on ignore nos messages
    if (data.to && data.to !== CLIENT_ID && data.to !== "*") return;
    // Invitation individuelle reçue via /calls/ : gérée dans voipRouteSignal.
    if (!g) return; // pas dans un groupe : on ignore le reste
    voipGroupEnsurePeer(String(data.from), data.pseudo);
    // Annonce de présence dans le groupe : on crée l'offre si notre ID est le plus grand
    if (data.type === "group-hello") {
      voipGroupPub({ from: CLIENT_ID, to: "*", type: "group-hello", pseudo: monPseudo(), callId: g.callId });
      return;
    }
    const peerId = String(data.from);
    if (data.type === "offer") {
      const pc = voipGroupGetPC(peerId);
      await pc.setRemoteDescription(data.sdp);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      voipGroupPub({ from: CLIENT_ID, to: peerId, type: "answer", sdp: pc.localDescription });
    } else if (data.type === "answer") {
      const pc = voipGroupGetPC(peerId);
      try { await pc.setRemoteDescription(data.sdp); } catch (e) {}
    } else if (data.type === "ice") {
      const pc = voipGroupGetPC(peerId);
      if (!pc.remoteDescription) {
        // candidat reçu avant la description distante : on le met en file
        let q = voipGroupPendingIce.get(peerId); if (!q) { q = []; voipGroupPendingIce.set(peerId, q); }
        q.push(data.candidate);
      } else {
        try { const p = pc.addIceCandidate(data.candidate); if (p && p.catch) p.catch(() => {}); } catch (e) { console.warn("[VoIP] ICE groupe ignorée", e); }
      }
    } else if (data.type === "group-bye") {
      voipGroupDropPeer(peerId);
      systemMsg("👥 Un participant a quitté l'appel de groupe.");
    }
  } catch (e) { console.error("group signal", e); }
}

// ---------- interface de l'appel de groupe ----------
function voipGroupRenderCount() {
  const g = voipGroup;
  if (!g) return;
  const el = document.getElementById("voip-group-count");
  if (el) el.textContent = (g.known ? g.known.size : 0) + 1 + " participant(s)";
}

function voipBuildGroupOverlay() {
  const g = voipGroup;
  const old = document.getElementById("voip-group-overlay");
  if (old) old.remove();
  const ov = document.createElement("div");
  ov.id = "voip-group-overlay";
  ov.style.cssText = "position:fixed;right:16px;bottom:16px;width:360px;max-width:92vw;z-index:10000;background:var(--panel,#1f1f1f);border:1px solid var(--border,#333);border-radius:12px;box-shadow:0 8px 30px rgba(0,0,0,.5);font-size:13px;color:var(--text,#eee)";
  ov.innerHTML =
    '<div style="display:flex;align-items:center;justify-content:space-between;padding:10px 14px;border-bottom:1px solid var(--border,#333)">' +
      '<span style="font-weight:600">👥 Appel de groupe</span>' +
      '<span id="voip-group-count">1</span>' +
      '<span id="voip-group-timer" style="font-variant-numeric:tabular-nums;color:var(--muted,#888)">0:00</span>' +
    '</div>' +
    '<div id="voip-group-grid" style="display:grid;grid-template-columns:1fr;gap:6px;padding:10px;max-height:50vh;overflow:auto">' +
      '<div style="position:relative;border-radius:8px;overflow:hidden;background:#111;aspect-ratio:16/9">' +
        '<video id="voip-group-selfvideo" autoplay muted playsinline style="width:100%;height:100%;object-fit:cover"></video>' +
        '<span style="position:absolute;left:6px;bottom:6px;font-size:11px;background:rgba(0,0,0,.55);padding:2px 8px;border-radius:10px;color:#fff">toi</span>' +
      '</div>' +
    '</div>' +
    '<div style="display:flex;gap:8px;padding:10px 14px;border-top:1px solid var(--border,#333);justify-content:center">' +
      '<button class="live-btn small" id="voip-group-mute">🎙️</button>' +
      '<button class="live-btn small danger" id="voip-group-leave">📵 Quitter</button>' +
    '</div>';
  document.body.appendChild(ov);
  const selfVid = ov.querySelector("#voip-group-selfvideo");
  if (selfVid && g && g.localStream) { selfVid.srcObject = g.localStream; selfVid.play().catch(() => {}); }
  ov.querySelector("#voip-group-mute").onclick = () => {
    if (!g || !g.localStream) return;
    const a = g.localStream.getAudioTracks();
    const on = a.length ? a[0].enabled : false;
    a.forEach(t => { t.enabled = !on; });
    ov.querySelector("#voip-group-mute").textContent = !on ? "🎙️" : "🔇";
  };
  ov.querySelector("#voip-group-leave").onclick = () => { voipGroupBye(); voipGroupLeave(); };
  if (g && !g.clock) {
    const timerEl = ov.querySelector("#voip-group-timer");
    g.clock = setInterval(() => {
      if (!voipGroup) return;
      const s = Math.floor((Date.now() - voipGroup.startedAt) / 1000);
      if (timerEl) timerEl.textContent = Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
    }, 1000);
  }
  // Annonce notre présence aux pairs du groupe
  voipGroupPub({ from: CLIENT_ID, to: "*", type: "group-hello", pseudo: monPseudo(), callId: g.callId });
}

function voipGroupRenderRemote(peerId) {
  const g = voipGroup;
  if (!g) return;
  const rec = g.pcs.get(peerId);
  if (!rec || rec.stream.getTracks().length === 0) return;
  const grid = document.getElementById("voip-group-grid");
  if (!grid) return;
  let el = document.getElementById("vg-" + peerId);
  if (!el) {
    el = document.createElement("div");
    el.id = "vg-" + peerId;
    el.style.cssText = "position:relative;border-radius:8px;overflow:hidden;background:#111;aspect-ratio:16/9";
    const vid = document.createElement("video");
    vid.autoplay = true; vid.playsInline = true;
    vid.style.cssText = "width:100%;height:100%;object-fit:cover";
    vid.srcObject = rec.stream;
    vid.play().catch(() => {});
    const lab = document.createElement("span");
    lab.textContent = (g.known && g.known.get(peerId) ? g.known.get(peerId).pseudo : "participant");
    lab.style.cssText = "position:absolute;left:6px;bottom:6px;font-size:11px;background:rgba(0,0,0,.55);padding:2px 8px;border-radius:10px;color:#fff";
    el.appendChild(vid); el.appendChild(lab);
    grid.appendChild(el);
    voipGroupRenderCount();
  }
}

function voipGroupBye() {
  try { voipGroupPub({ from: CLIENT_ID, to: "*", type: "group-bye", pseudo: monPseudo() }); } catch (e) {}
}

// ---------- état de la connexion MQTT (celle de live.js) ----------
function voipAlive() {
  try { return typeof mqttClient !== "undefined" && mqttClient && mqttClient.connected; }
  catch (e) { return false; }
}

function voipPub(payload) {
  if (!voipAlive() || !payload) return;
  try {
    mqttClient.publish(VOIP_NS + "/calls/" + payload.from + "/" + payload.to,
      JSON.stringify(payload), { qos: 0 });
  } catch (e) {}
}

function voipHeartbeat() {
  if (!voipAlive()) return;
  try {
    mqttClient.publish(VOIP_NS + "/voip/presence/" + CLIENT_ID,
      JSON.stringify({ pseudo: monPseudo(), ts: Date.now() }), { qos: 0 });
  } catch (e) {}
}

// ---------- boucle principale : détecte (re)connexions MQTT ----------
function voipTick() {
  if (voipAlive()) {
    if (voipSubscribedClient !== mqttClient) {
      voipSubscribedClient = mqttClient;
      try {
        mqttClient.subscribe(VOIP_NS + "/calls/#", { qos: 0 });
        mqttClient.subscribe(VOIP_NS + "/voip/presence/#", { qos: 0 });
      } catch (e) {}
      voipHeartbeat();
      if (!voipHeartbeatTimer) voipHeartbeatTimer = setInterval(voipHeartbeat, 5000);
      voipSetStatus("on", "🟢 En ligne — tu peux appeler");
    }
  } else if (voipSubscribedClient) {
    voipSubscribedClient = null;
    voipSetStatus("off", "🔴 Hors ligne");
    if (voipCall) voipEnd(false, "⚠️ Appel interrompu (connexion perdue).");
    if (voipGroup) { voipGroupBye(); voipGroupLeave(); systemMsg("⚠️ Appel de groupe interrompu (connexion perdue)."); }
  }
  renderVoipUsers();
}

function voipSetStatus(state, text) {
  if (elVoipStatusDot) elVoipStatusDot.className = "live-dot " + (state === "on" ? "on" : state === "off" ? "off" : "");
  if (elVoipStatusText) elVoipStatusText.textContent = text;
}

// ---------- réception des messages MQTT (branché depuis live.js) ----------
function voipOnMqttMessage(topic, data) {
  try {
    if (topic.startsWith(VOIP_NS + "/voip/presence/")) {
      const id = topic.split("/").pop();
      if (id === CLIENT_ID) return;
      voipPeers.set(id, { pseudo: String((data && data.pseudo) || "?").slice(0, 30), ts: Date.now() });
      return;
    }
    if (topic.startsWith(VOIP_NS + "/calls/")) {
      voipRouteSignal(data);
      return;
    }
    if (topic.startsWith(VOIP_NS + "/group-presence/")) {
      voipGroupHandlePresence(data);
      return;
    }
    if (topic.startsWith(VOIP_NS + "/group/")) {
      voipGroupOnSignal(data);
      return;
    }
  } catch (e) {}
}

function voipRouteSignal(data) {
  if (!data || data.to !== CLIENT_ID || data.from === CLIENT_ID) return; // pas nos messages ni nous-mêmes
  const type = String(data.type || "");
  if (type === "invite")   return voipOnInvite(data);
  if (type === "group-invite") return voipOnGroupInvite(data);
  if (type === "group-join") return voipGroupOnJoin(data);
  if (type === "accept")   return voipOnAccept();
  if (type === "decline")  return voipOnDecline(data);
  if (type === "bye")      return voipEnd(false, "📵 L'appel a été terminé par " + (data.pseudo || "l'autre") + ".");
  if (type === "offer")    return voipOnOffer(data);
  if (type === "answer")   return voipOnAnswer(data);
  if (type === "ice")      return voipOnIce(data);
}

// ---------- invitation à un appel de groupe ----------
function voipOnGroupInvite(data) {
  if (voipGroup) { systemMsg("⚠️ Tu es déjà dans un appel de groupe."); return; }
  if (voipCall) { systemMsg("⚠️ Tu es déjà en appel 1-to-1 — raccroche d'abord."); return; }
  const who = String(data.pseudo || "Quelqu'un");
  let ok = false;
  try { ok = !!window.confirm("👥 " + who + " t'invite à un appel de groupe. Rejoindre ?"); } catch (e) { ok = true; }
  if (!ok) {
    try { voipPub({ from: CLIENT_ID, to: String(data.from), type: "decline", callId: "", reason: "busy", pseudo: monPseudo() }); } catch (e) {}
    return;
  }
  voipJoinGroupCall(String(data.callId || ""), who);
}

function voipGroupOnJoin(data) {
  // Reçu par l'initiateur : un participant a rejoint -> on le connaît plus tôt
  if (voipGroup) voipGroupEnsurePeer(String(data.from), data.pseudo);
}

// ---------- appel entrant ----------
function voipOnInvite(data) {
  if (voipCall) { // occupé : on décline poliment
    voipPub({ from: CLIENT_ID, to: data.from, type: "decline", callId: data.callId || "", reason: "busy", pseudo: monPseudo() });
    return;
  }
  voipCall = {
    peerId: String(data.from || ""), peerPseudo: String(data.pseudo || "?"),
    video: !!data.video, callId: String(data.callId || ""), phase: "incoming"
  };
  voipBuildOverlay();
  voipStartRing(true);
  if (navigator.vibrate) { try { navigator.vibrate([400, 200, 400]); } catch (e) {} }
  systemMsg("📞 " + voipCall.peerPseudo + " (" + (voipCall.video ? "appel vidéo" : "appel vocal") + ") te appelle…");
  // Arrêt de la sonnerie si personne ne décroche au bout de 45 s
  setTimeout(voipStopRing, 45000);
}

async function voipAccepter() {
  if (!voipCall || voipCall.phase !== "incoming") return;
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia(voipCall.video ? { audio: true, video: true } : { audio: true });
  } catch (e) {
    voipPub({ from: CLIENT_ID, to: voipCall.peerId, type: "decline", callId: voipCall.callId, reason: "media", pseudo: monPseudo() });
    voipEnd(false, "⚠️ Micro" + (voipCall.video ? " et caméra" : "") + " refusés : appel terminé.");
    return;
  }
  voipLocalStream = stream;
  voipCamOn = !!voipCall.video;
  voipCall.phase = "connecting";
  voipSetupPC(false); // le called attend l'offer de l'appelant
  voipPub({ from: CLIENT_ID, to: voipCall.peerId, type: "accept", callId: voipCall.callId, pseudo: monPseudo() });
  systemMsg("✅ Appel connecté avec " + voipCall.peerPseudo + ".");
}

function voipDecliner() {
  if (!voipCall || voipCall.phase !== "incoming") return;
  voipStopRing();
  voipPub({ from: CLIENT_ID, to: voipCall.peerId, type: "decline", callId: voipCall.callId, reason: "declined", pseudo: monPseudo() });
  voipEnd(false, "");
}

// ---------- appel sortant ----------
async function voipAppeler(peerId, peerPseudo, withVideo) {
  if (voipCall) { alert("Tu es déjà en appel 😉"); return; }
  if (!voipAlive()) { alert("Pas connecté au serveur d'appels. Recharge la page."); return; }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia(withVideo ? { audio: true, video: true } : { audio: true });
  } catch (e) {
    alert("Accès micro" + (withVideo ? " et caméra" : "") + " refusé ou impossible.");
    return;
  }
  voipLocalStream = stream;
  voipCamOn = !!withVideo;
  voipMicOn = true;
  voipCall = {
    peerId, peerPseudo, video: !!withVideo,
    callId: CLIENT_ID + "|" + peerId + "|" + Date.now(), phase: "outgoing"
  };
  voipBuildOverlay();
  voipPub({ from: CLIENT_ID, to: peerId, type: "invite", callId: voipCall.callId, pseudo: monPseudo(), video: withVideo });
  voipStartRing(false);
  systemMsg("📞 Appel en cours vers " + peerPseudo + "…");
  voipRingTimeout = setTimeout(() => {
    if (voipCall && voipCall.phase === "outgoing") voipEnd(true, "📵 Aucun réponse après 30 s.");
  }, 30000);
}

// called -> appelant : "accept" reçu
function voipOnAccept() {
  if (!voipCall || voipCall.phase !== "outgoing") return;
  clearTimeout(voipRingTimeout); voipRingTimeout = null;
  voipStopRing();
  voipCall.phase = "connecting";
  voipSetupPC(true); // l'appelant-initiate-offer
}

function voipOnDecline(data) {
  if (!voipCall || voipCall.phase !== "outgoing") return;
  const why = data.reason === "busy" ? "occupé(e)" : "refusé(e)";
  voipStopRing();
  voipEnd(false, "📵 Appel refusé par " + voipCall.peerPseudo + " (" + why + ").");
}

// ---------- établissement WebRTC ----------
function voipSetupPC(isOfferer) {
  if (!voipCall) return;
  const pc = new RTCPeerConnection(VOIP_ICE);
  voipPC = pc;
  if (voipLocalStream) voipLocalStream.getTracks().forEach(t => pc.addTrack(t, voipLocalStream));

  pc.onicecandidate = (e) => {
    if (voipCall) voipPub({ from: CLIENT_ID, to: voipCall.peerId, type: "ice", callId: voipCall.callId, cand: e.candidate });
  };
  pc.ontrack = (e) => {
    const rs = e.streams && e.streams[0];
    if (rs) { voipRemoteStream = rs; voipAttachRemote(rs); }
  };
  pc.onconnectionstatechange = () => {
    if (!voipPC) return;
    if (pc.connectionState === "connected") voipOnConnected();
    else if (pc.connectionState === "failed") voipEnd(true, "⚠️ Connexion P2P impossible (réseaux restrictifs ?).");
  };
  pc.onicecandidateerror = (ev) => { console.warn("[VoIP] candidat ICE inaccessible", ev && ev.errorCode); };

  if (isOfferer) {
    pc.createOffer()
      .then(o => pc.setLocalDescription(o))
      .then(() => voipPub({ from: CLIENT_ID, to: voipCall.peerId, type: "offer", callId: voipCall.callId, sdp: pc.localDescription }))
      .catch(() => {});
  }
}

// ---------- négociation : description distante + file d'attente ICE ----------
// Un candidat ICE reçu AVANT la description distante est rejeté par le navigateur :
// on les met donc en file et on les rejoue dès que la description est posée.
function voipFlushPendingIce() {
  if (!voipPC || !voipPendingIce.length) return;
  const q = voipPendingIce.slice();
  voipPendingIce = [];
  q.forEach(c => { try { const p = voipPC.addIceCandidate(c); if (p && p.catch) p.catch(() => {}); } catch (e) {} });
}

function voipSetRemoteDescription(desc) {
  return voipPC.setRemoteDescription(desc).then(() => { voipRemoteReady = true; voipFlushPendingIce(); });
}

function voipAttachRemote(stream) {
  const remote = document.getElementById("voip-remote");
  if (!remote) return;
  if (remote.srcObject !== stream) remote.srcObject = stream;
  const p = remote.play(); if (p && p.catch) p.catch(() => {});
}

function voipOnOffer(data) {
  if (!voipPC || !voipCall) return;
  voipRemoteReady = false;
  voipSetRemoteDescription(new RTCSessionDescription(data.sdp))
    .then(() => voipPC.createAnswer())
    .then(a => voipPC.setLocalDescription(a))
    .then(() => voipPub({ from: CLIENT_ID, to: voipCall.peerId, type: "answer", callId: voipCall.callId, sdp: voipPC.localDescription }))
    .catch(e => console.error("[VoIP] offre ignorée :", e));
}

function voipOnAnswer(data) {
  if (!voipPC || !voipCall) return;
  voipRemoteReady = false;
  voipSetRemoteDescription(new RTCSessionDescription(data.sdp)).catch(e => console.error("[VoIP] réponse ignorée :", e));
}

function voipOnIce(data) {
  if (!voipPC || !voipCall || !data.cand) return;
  if (!voipRemoteReady) { voipPendingIce.push(data.cand); return; }
  try { const p = voipPC.addIceCandidate(data.cand); if (p && p.catch) p.catch(() => {}); } catch (e) {}
}

// ---------- appel connecté ----------
function voipOnConnected() {
  if (!voipCall || voipCall.phase === "connected") return;
  voipStopRing();
  voipBeep(880, 0.12, 0.07); setTimeout(() => voipBeep(1320, 0.2, 0.05), 140); // bip de connexion
  voipCall.phase = "connected";
  voipSeconds = 0;
  if (voipClock) clearInterval(voipClock);
  voipClock = setInterval(() => {
    voipSeconds++;
    const t = document.getElementById("voip-timer");
    if (t) t.textContent = voipFmt(voipSeconds);
  }, 1000);
  voipBuildOverlay();
}

function voipFmt(s) {
  const m = Math.floor(s / 60), r = s % 60;
  return (m < 10 ? "0" : "") + m + ":" + (r < 10 ? "0" : "") + r;
}

// ---------- contrôles ----------
function voipToggleMic() {
  voipMicOn = !voipMicOn;
  if (voipLocalStream) voipLocalStream.getAudioTracks().forEach(t => { t.enabled = voipMicOn; });
  const b = document.getElementById("voip-btn-mic");
  if (b) b.textContent = voipMicOn ? "🎤" : "🔇";
}

function voipToggleCam() {
  voipCamOn = !voipCamOn;
  if (voipLocalStream) voipLocalStream.getVideoTracks().forEach(t => { t.enabled = voipCamOn; });
  const lv = document.getElementById("voip-local");
  if (lv) lv.style.visibility = voipCamOn ? "visible" : "hidden";
  const b = document.getElementById("voip-btn-cam");
  if (b) b.textContent = voipCamOn ? "🎥" : "🚫";
}

function voipRaccrocher() {
  voipBeep(520, 0.15, 0.06); setTimeout(() => voipBeep(330, 0.25, 0.06), 160); // bip de fin
  voipEnd(true, "📵 Appel terminé (" + voipFmt(voipSeconds) + ").");
}

// ---------- fin d'appel / nettoyage ----------
function voipEnd(notify, reason) {
  if (voipCall && notify) {
    voipPub({ from: CLIENT_ID, to: voipCall.peerId, type: "bye", callId: voipCall.callId, pseudo: monPseudo() });
  }
  if (voipClock) { clearInterval(voipClock); voipClock = null; }
  if (voipRingTimeout) { clearTimeout(voipRingTimeout); voipRingTimeout = null; }
  if (voipPC) { try { voipPC.close(); } catch (e) {} voipPC = null; }
  if (voipLocalStream) { voipLocalStream.getTracks().forEach(t => t.stop()); voipLocalStream = null; }
  voipCall = null;
  voipRemoteStream = null;
  voipPendingIce = [];
  voipRemoteReady = false;
  voipMicOn = true; voipCamOn = true; voipSeconds = 0;
  if (voipOverlay) { voipOverlay.remove(); voipOverlay = null; }
  if (reason) systemMsg(reason);
  renderVoipUsers();
}

// ---------- interface : liste des utilisateurs en ligne ----------
function renderVoipUsers() {
  if (!elVoipUsers) return;
  const now = Date.now();
  const users = [];
  for (const [id, p] of voipPeers.entries()) {
    if (now - p.ts > 12000) { voipPeers.delete(id); continue; }
    users.push({ id, ...p });
  }
  users.sort((a, b) => String(a.pseudo).localeCompare(String(b.pseudo), "fr"));
  if (!users.length) {
    elVoipUsers.innerHTML = '<p class="live-empty">Personne d\'autre n\'est en ligne pour l\'instant… Ouvre cette page dans un autre navigateur ou en navigation privée pour tester.</p>';
    return;
  }
  elVoipUsers.innerHTML = "";
  const busy = !!voipCall;
  // Ligne : appel de groupe avec tous les participants en ligne
  if (users.length && !voipGroup) {
    const grpRow = document.createElement("div");
    grpRow.className = "voip-user";
    grpRow.style.borderStyle = "dashed";
    const gName = document.createElement("span");
    gName.className = "name";
    gName.textContent = "👥 Appel de groupe — " + users.length + " en ligne";
    const gVoice = document.createElement("button");
    gVoice.className = "live-btn small ok";
    gVoice.textContent = "👥 Vocal";
    gVoice.disabled = busy;
    gVoice.onclick = () => { try { voipStartGroupCall(users.map(u => u.id), false); } catch (e) {} };
    const gVideo = document.createElement("button");
    gVideo.className = "live-btn small";
    gVideo.textContent = "👥 Vidéo";
    gVideo.disabled = busy;
    gVideo.onclick = () => { try { voipStartGroupCall(users.map(u => u.id), true); } catch (e) {} };
    grpRow.appendChild(gName);
    grpRow.appendChild(gVoice);
    grpRow.appendChild(gVideo);
    elVoipUsers.appendChild(grpRow);
  }
  for (const u of users) {
    const row = document.createElement("div");
    row.className = "voip-user";
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = "🟢 " + u.pseudo;
    const bVoice = document.createElement("button");
    bVoice.className = "live-btn small ok";
    bVoice.textContent = "📞 Vocal";
    bVoice.disabled = busy;
    bVoice.onclick = () => voipAppeler(u.id, u.pseudo, false);
    const bVideo = document.createElement("button");
    bVideo.className = "live-btn small";
    bVideo.textContent = "🎥 Vidéo";
    bVideo.disabled = busy;
    bVideo.onclick = () => voipAppeler(u.id, u.pseudo, true);
    row.appendChild(name);
    row.appendChild(bVoice);
    row.appendChild(bVideo);
    elVoipUsers.appendChild(row);
  }
}

// ---------- interface : modale d'appel ----------
function voipBuildOverlay() {
  if (!voipCall) { if (voipOverlay) { voipOverlay.remove(); voipOverlay = null; } return; }
  if (voipOverlay) voipOverlay.remove();

  const back = document.createElement("div");
  back.className = "voip-backdrop";

  const modal = document.createElement("div");
  modal.className = "voip-modal";

  // En-tête : état de l'appel
  const head = document.createElement("div");
  head.className = "voip-head";
  if (voipCall.phase === "incoming") head.textContent = "📞 " + voipCall.peerPseudo + (voipCall.video ? " 🎥" : " 🎤") + " t'appelle…";
  else if (voipCall.phase === "outgoing") head.textContent = "📞 Appel vers " + voipCall.peerPseudo + "…";
  else head.innerHTML = "🟢 " + voipCall.peerPseudo + ' &nbsp;<span id="voip-timer">' + voipFmt(voipSeconds) + "</span>";
  modal.appendChild(head);

  // Zone vidéo
  const videos = document.createElement("div");
  videos.className = "voip-videos";
  const remote = document.createElement("video");
  remote.id = "voip-remote";
  remote.autoplay = true; remote.playsInline = true;
  if (!voipCall.video) {
    // appel audio : l'élément doit exister et jouer pour qu'on entende l'autre,
    // même s'il n'y a rien à afficher -> on le garde dans le DOM mais invisible
    remote.style.cssText = "position:absolute;left:0;top:0;width:1px;height:1px;opacity:0;pointer-events:none";
  }
  videos.appendChild(remote);
  if (voipRemoteStream) voipAttachRemote(voipRemoteStream);
  if (voipCall.video) {
    const local = document.createElement("video");
    local.id = "voip-local";
    local.autoplay = true; local.muted = true; local.playsInline = true;
    local.style.cssText = "width:100%;height:100%;object-fit:cover";
    local.srcObject = voipLocalStream;
    videos.appendChild(local);
  } else {
    const emoji = document.createElement("div");
    emoji.className = "voip-emoji";
    emoji.textContent = "📞";
    videos.appendChild(emoji);
  }
  modal.appendChild(videos);

  // Contrôles
  const ctrls = document.createElement("div");
  ctrls.className = "voip-controls";
  const mk = (id, cls, txt, fn) => {
    const b = document.createElement("button");
    b.className = "live-btn voip-ctrl " + cls; b.id = id; b.textContent = txt; b.onclick = fn;
    ctrls.appendChild(b);
  };
  if (voipCall.phase === "incoming") {
    mk("voip-btn-accept", "ok", "✅ Accepter", voipAccepter);
    mk("voip-btn-decline", "danger", "❌ Refuser", voipDecliner);
  } else {
    mk("voip-btn-mic", "", "🎤", voipToggleMic);
    if (voipCall.video) mk("voip-btn-cam", "", "🎥", voipToggleCam);
    mk("voip-btn-hangup", "danger", "📵 Raccrocher", voipRaccrocher);
  }
  modal.appendChild(ctrls);

  back.appendChild(modal);
  document.body.appendChild(back);
  voipOverlay = back;
}

// ---------- init ----------
window.addEventListener("beforeunload", () => {
  if (voipCall) voipEnd(true, "");
  if (voipGroup) { voipGroupBye(); voipGroupLeave(); }
});

document.addEventListener("DOMContentLoaded", () => {
  elVoipUsers = document.getElementById("voip-users");
  elVoipStatusText = document.getElementById("voip-status-text");
  elVoipStatusDot = document.getElementById("voip-status-dot");
  voipSetStatus("", "Connexion au serveur d'appels…");
  setInterval(voipTick, 1500);
});