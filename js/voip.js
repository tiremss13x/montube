// ===== VoIP MonTube : appels vocaux & vidéo 1-à-1 + appels de groupe =====
// Technique : WebRTC (média pair-à-pair, chiffré SRTP) dont la signalisation
// passe par les MÊMES brokers MQTT publics que la page Live (js/live.js).
// Appels de groupe : topologie mesh (chaque participant relie chaque autre),
// présence via des messages retained + battement toutes les 5 s.
//
// Signalisation : topic  montube-live-2026/calls/<from>/<to>
//   - invite : appelant -> appelé   {from,to,type:"invite",callId,pseudo,video}
//   - accept : appelé -> appelant   {from,to,type:"accept",callId}
//   - decline : appelé -> appelant  {from,to,type:"decline",callId,reason}
//   - offer / answer / ice / bye : pendant l'établissement et l'appel
// Présence : montube-live-2026/voip/presence/<id> (battement toutes les 5 s)
//
// Dépend de bindings globaux définis dans js/live.js : CLIENT_ID, monPseudo(),
// mqttClient, systemMsg(), connectMqtt(). Les deux fichiers sont des scripts
// classiques : les déclarations top-level (let/const/function) sont partagées.

"use strict";

const VOIP_NS = "montube-live-2026";
const VOIP_ICE = {
  iceServers: [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun1.l.google.com:19302" },
    { urls: "stun:stun2.l.google.com:19302" },
    { urls: "stun:stun.cloudflare.com:3478" },
    { urls: "stun:global.stun.twilio.com:3478" }
  ],
  iceCandidatePoolSize: 4
};

const voipPeers = new Map(); // id -> {pseudo, ts}
const voipGroupPresenceMap = new Map();
const voipGroupPendingIce = new Map(); // peerId -> [candidate] en attente de description distante

let voipCall = null;          // {peerId, peerPseudo, video, callId, phase, accepting?}
let voipLocalStream = null;
let voipRemoteStream = null;  // flux distant conservé même si l'overlay est reconstruit
let voipPendingIce = [];      // candidats ICE reçus avant la description distante
let voipRemoteReady = false;  // description distante posée ?
let voipPC = null;
let voipSeconds = 0;
let voipClock = null;
let voipRingTimeout = null;
let voipConnectTimeout = null;
let voipIncomingRingTimeout = null;
let voipDisconnectTimer = null;
let voipRestartingIce = false;
let voipLastOfferSdp = null; // dédoublonnage QoS 1 des offers
let voipLastSentOfferSdp = null;
let voipTrickleMode = false; // true uniquement si la collecte ICE a dépassé le délai (repli)
let voipIceSendTimer = null;
const voipLateIceQueue = [];
let voipHeartbeatTimer = null;
let voipSubscribedClient = null; // client mqtt actuellement abonné
let voipOfflineSince = 0;
let voipMicOn = true;
let voipCamOn = true;

let elVoipUsers = null, elVoipStatusText = null, elVoipStatusDot = null, elVoipGroupBtn = null;
let voipOverlay = null;
let voipAutoplayUnlockBound = false;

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
      setTimeout(() => { if (voipRingTimer) voipBeep(880, 0.35, 0.07, "triangle"); }, 420);
    } else {
      voipBeep(425, 1, 0.05); // tonalité d'appel sortant ~ 425 Hz
    }
  };
  play();
  voipRingTimer = setInterval(play, incoming ? 3000 : 4000);
}

// ---------- médias : récupération micro/caméra avec repli audio seul ----------
function voipMediaSupported() {
  return !!(navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === "function");
}

async function voipGetUserMedia(wantVideo) {
  if (!voipMediaSupported()) {
    const err = new Error("Micro/caméra bloqués par le navigateur (page en HTTPS requise).");
    err.code = "NO_MEDIADEVICES";
    throw err;
  }
  wantVideo = !!wantVideo;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: true,
      video: wantVideo ? { width: { ideal: 640 }, height: { ideal: 480 } } : false
    });
    return { stream, video: !!(wantVideo && stream.getVideoTracks().length) };
  } catch (e) {
    // Caméra refusée, absente ou occupée : on tente au moins la voix.
    if (wantVideo) {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        systemMsg("⚠️ Caméra indisponible : l'appel continue en audio seul.");
        return { stream, video: false };
      } catch (e2) {}
    }
    throw e;
  }
}

function voipStopStream(stream) {
  if (!stream) return;
  try { stream.getTracks().forEach(t => { try { t.stop(); } catch (e) {} }); } catch (e) {}
}

// ===================== APPELS DE GROUPE (topologie mesh) =====================
// Chaque participant relie chaque autre (N-1 connexions). Signalisation via
// montube-live-2026/group/<callId> ; présence via group-presence/<id> (retained).
let voipGroup = null;
// { callId, initiator, localStream, pcs:Map, known:Map, clock, presenceTimer, startedAt }

function voipGroupTopic() { return VOIP_NS + "/group/" + (voipGroup ? voipGroup.callId : ""); }

function voipGroupPub(payload, qos) {
  try {
    if (voipGroup && typeof mqttClient !== "undefined" && mqttClient && mqttClient.connected)
      mqttClient.publish(voipGroupTopic(), JSON.stringify(payload), { qos: qos ? qos : 0 });
  } catch (e) {}
}

async function voipStartGroupCall(userIds, withVideo) {
  if (voipGroup) return systemMsg("⚠️ Tu es déjà dans un appel de groupe.");
  if (voipCall) voipEnd(false, ""); // coupe un appel 1-to-1 en cours
  if (!userIds || !userIds.length) return systemMsg("⚠️ Aucun participant en ligne.");
  let media;
  try { media = await voipGetUserMedia(!!withVideo); }
  catch (e) { return systemMsg("⚠️ Micro/caméra refusés : appel de groupe impossible (vérifie les permissions et HTTPS)."); }
  if (voipGroup) { voipStopStream(media.stream); return; }
  if (voipCall) voipEnd(false, "");
  withVideo = media.video;
  voipGroup = {
    callId: Math.random().toString(36).slice(2, 10),
    initiator: true,
    video: withVideo,
    localStream: media.stream,
    pcs: new Map(),
    known: new Map(),
    startedAt: Date.now(),
    clock: null,
    presenceTimer: null,
  };
  // Invite chaque participant via le topic d'appel 1-to-1 existant
  for (const pid of userIds) {
    try { voipPub({ from: CLIENT_ID, to: String(pid), type: "group-invite", callId: voipGroup.callId, pseudo: monPseudo(), video: withVideo }); } catch (e) {}
  }
  voipBuildGroupOverlay();
  voipBeep(660, 0.15, 0.07); setTimeout(() => voipBeep(880, 0.2, 0.06), 170);
  voipGroupPresenceHeartbeat();
  voipGroupSub();
  voipGroup.presenceTimer = setInterval(voipGroupPresenceHeartbeat, 5000);
  systemMsg("👥 Appel de groupe créé (" + (userIds.length + 1) + " participants) — en attente des pairs…");
  voipSetStatus("on", "👥 Appel de groupe en cours (" + (userIds.length + 1) + ")");
}

async function voipJoinGroupCall(callId, who, withVideo) {
  if (voipGroup) return;
  if (voipCall) { systemMsg("⚠️ Tu es déjà en appel 1-to-1."); return; }
  // Le participant doit avoir son propre micro pour être audible
  let media = null;
  try { media = await voipGetUserMedia(!!withVideo); }
  catch (e) {
    try {
      const s = await navigator.mediaDevices.getUserMedia({ audio: true });
      media = { stream: s, video: false };
    } catch (e2) {
      systemMsg("⚠️ Micro refusé : tu entendras le groupe mais tu ne seras pas audible.");
    }
  }
  if (voipGroup) { if (media) voipStopStream(media.stream); return; } // déjà parti entre-temps
  voipGroup = {
    callId,
    initiator: false,
    video: !!(media && media.video),
    localStream: media ? media.stream : null,
    pcs: new Map(),
    known: new Map(),
    startedAt: Date.now(),
    clock: null,
    presenceTimer: null,
    joinerPseudo: who,
  };
  voipBuildGroupOverlay();
  voipGroupPresenceHeartbeat();
  voipGroupSub();
  voipGroup.presenceTimer = setInterval(voipGroupPresenceHeartbeat, 5000);
  voipSetStatus("on", "👥 Appel de groupe en cours");
  systemMsg("👥 Tu as rejoint l'appel de groupe de " + who + ".");
}

function voipGroupLeave() {
  const g = voipGroup;
  if (!g) return;
  try {
    g.pcs.forEach(rec => { try { rec.pc.close(); } catch (e) {} });
    voipStopStream(g.localStream);
    if (g.presenceTimer) clearInterval(g.presenceTimer);
    if (g.clock) clearInterval(g.clock);
    voipGroupPendingIce.clear();
    if (typeof mqttClient !== "undefined" && mqttClient && mqttClient.connected) {
      try { mqttClient.unsubscribe(VOIP_NS + "/group/" + g.callId); } catch (e) {}
    }
    voipPubRetained(VOIP_NS + "/group-presence/" + CLIENT_ID, "{}"); // marque la sortie
  } catch (e) {}
  voipGroup = null;
  const ov = document.getElementById("voip-group-overlay");
  if (ov) ov.remove();
  systemMsg("👥 Appel de groupe terminé.");
  voipSetStatus(voipAlive() ? "on" : "off", voipAlive() ? "🟢 En ligne — tu peux appeler" : "🔴 Hors ligne");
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
  if (typeof mqttClient !== "undefined" && mqttClient && mqttClient.connected) {
    try { mqttClient.subscribe(VOIP_NS + "/group/" + g.callId, { qos: 1 }); } catch (e) {}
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
  if (g.known.has(peerId)) {
    if (pseudo) g.known.get(peerId).pseudo = String(pseudo).slice(0, 30);
    const rec = g.known.get(peerId);
    if (!rec.offered && String(CLIENT_ID) < String(peerId)) voipGroupCreateOffer(peerId);
    return;
  }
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
    const cur = g.pcs.get(peerId);
    if (voipGroup !== g || !cur || cur.pc !== pc) return;
    const iceDone = await voipSetLocalAndGather(pc, offer, 2000);
    if (voipGroup !== g || !g.pcs.has(peerId) || g.pcs.get(peerId).pc !== pc) return;
    const entry = g.pcs.get(peerId);
    entry.trickleMode = !iceDone; entry.iceQueue = [];
    voipGroupPub({ from: CLIENT_ID, to: peerId, type: "offer", sdp: pc.localDescription, iceDone, pseudo: monPseudo(), callId: g.callId }, 1);
  } catch (e) { console.error("group offer", e); rec.offered = false; }
}

function voipEnsureTransceivers(pc, hasVideo) {
  try {
    const trs = pc.getTransceivers ? pc.getTransceivers() : [];
    if (!trs.some(tr => tr.receiver && tr.receiver.track && tr.receiver.track.kind === "audio")) {
      pc.addTransceiver("audio", { direction: "sendrecv" });
    }
    if (!trs.some(tr => tr.receiver && tr.receiver.track && tr.receiver.track.kind === "video")) {
      pc.addTransceiver("video", { direction: hasVideo ? "sendrecv" : "recvonly" });
    }
  } catch (e) {}
}

function voipGroupGetPC(peerId) {
  const g = voipGroup;
  let rec = g.pcs.get(peerId);
  if (rec) return rec.pc;
  const pc = new RTCPeerConnection(VOIP_ICE);
  const stream = new MediaStream();
  const entry = { pc, stream, iceSentAfterSdp: false };
  g.pcs.set(peerId, entry);
  (g.localStream ? g.localStream.getTracks() : []).forEach(t => {
    try { pc.addTrack(t, g.localStream); } catch (e) {}
  });
  voipEnsureTransceivers(pc, !!(g.localStream && g.localStream.getVideoTracks().length));
  // Les candidats sont embarqués dans le SDP (non-trickle). On ne publie en dehors du SDP
  // que les candidats tardifs si la collecte a dépassé le délai, en les espaçant (anti quota MQTT).
  pc.onicecandidate = e => {
    if (!e.candidate || voipGroup !== g || !entry.trickleMode) return;
    entry.iceQueue = entry.iceQueue || [];
    entry.iceQueue.push(e.candidate);
    if (entry.iceBatchTimer) return;
    const drain = () => {
      entry.iceBatchTimer = null;
      if (voipGroup !== g || !g.pcs.has(peerId) || !entry.trickleMode) return;
      const c = entry.iceQueue.shift();
      if (c) voipGroupPub({ from: CLIENT_ID, to: peerId, type: "ice", candidate: c, callId: g.callId }, 1);
      if (entry.iceQueue.length) entry.iceBatchTimer = setTimeout(drain, 250);
    };
    entry.iceBatchTimer = setTimeout(drain, 120);
  };
  pc.ontrack = e => {
    if (voipGroup !== g) return;
    if (e.streams && e.streams[0]) {
      e.streams[0].getTracks().forEach(t => {
        if (!stream.getTracks().includes(t)) { try { stream.addTrack(t); } catch (err) {} }
      });
    } else if (e.track && !stream.getTracks().includes(e.track)) {
      try { stream.addTrack(e.track); } catch (err) {}
    }
    voipGroupRenderRemote(peerId);
  };
  pc.onconnectionstatechange = () => {
    if (voipGroup !== g) return;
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
  voipGroupPendingIce.delete(peerId);
  const el = document.getElementById("vg-" + peerId);
  if (el) el.remove();
  voipGroupRenderCount();
}

async function voipGroupFlushIce(peerId, pc) {
  const q = voipGroupPendingIce.get(peerId) || [];
  voipGroupPendingIce.delete(peerId);
  for (const c of q) {
    try { await pc.addIceCandidate(c); } catch (e) {}
  }
}

async function voipGroupOnSignal(data, topic) {
  const g = voipGroup;
  try {
    if (!data || !data.from || data.from === CLIENT_ID) return; // diffusion : on ignore nos messages
    if (data.to && data.to !== CLIENT_ID && data.to !== "*") return;
    // Invitation individuelle reçue via /calls/ : gérée dans voipRouteSignal.
    if (!g) return; // pas dans un groupe : on ignore le reste
    if (topic && topic !== voipGroupTopic()) return; // message d'un ancien groupe
    if (data.callId && data.callId !== g.callId && data.type !== "group-hello") return;

    if (data.type === "group-hello") {
      // Pas de réponse en broadcast à un broadcast : sinon boucle infinie.
      voipGroupEnsurePeer(String(data.from), data.pseudo);
      return;
    }
    voipGroupEnsurePeer(String(data.from), data.pseudo);
    const peerId = String(data.from);
    if (data.type === "offer") {
      const pc = voipGroupGetPC(peerId);
      const entry = g.pcs.get(peerId);
      await pc.setRemoteDescription(data.sdp);
      await voipGroupFlushIce(peerId, pc);
      const answer = await pc.createAnswer();
      const iceDone = await voipSetLocalAndGather(pc, answer, 2000);
      if (voipGroup !== g || !g.pcs.get(peerId) || g.pcs.get(peerId).pc !== pc) return;
      if (entry) { entry.trickleMode = !iceDone; entry.iceQueue = []; }
      voipGroupPub({ from: CLIENT_ID, to: peerId, type: "answer", sdp: pc.localDescription, iceDone, callId: g.callId }, 1);
    } else if (data.type === "answer") {
      const pc = voipGroupGetPC(peerId);
      try {
        if (pc.signalingState === "have-local-offer") {
          await pc.setRemoteDescription(data.sdp);
        }
        await voipGroupFlushIce(peerId, pc);
      } catch (e) { console.warn("[VoIP] answer groupe ignorée", e); }
    } else if (data.type === "ice") {
      const pc = voipGroupGetPC(peerId);
      if (!pc.remoteDescription || !pc.remoteDescription.type) {
        let q = voipGroupPendingIce.get(peerId); if (!q) { q = []; voipGroupPendingIce.set(peerId, q); }
        q.push(data.candidate);
      } else {
        try { await pc.addIceCandidate(data.candidate); } catch (e) { console.warn("[VoIP] ICE groupe ignorée", e); }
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
  if (!g) return;
  const old = document.getElementById("voip-group-overlay");
  if (old) old.remove();
  const ov = document.createElement("div");
  ov.id = "voip-group-overlay";
  ov.style.cssText = "position:fixed;right:16px;bottom:16px;width:360px;max-width:92vw;z-index:10000;background:var(--panel,#1f1f1f);border:1px solid var(--border,#333);border-radius:12px;box-shadow:0 8px 30px rgba(0,0,0,.5);font-size:13px;color:var(--text,#eee)";
  ov.innerHTML =
    '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:10px 14px;border-bottom:1px solid var(--border,#333)">' +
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
  if (selfVid && g.localStream) {
    selfVid.srcObject = g.localStream;
    if (!g.localStream.getVideoTracks().length) selfVid.style.opacity = "0";
    selfVid.play().catch(() => {});
  }
  ov.querySelector("#voip-group-mute").onclick = () => {
    if (!g.localStream) return;
    const a = g.localStream.getAudioTracks();
    if (!a.length) return;
    const on = a[0].enabled;
    a.forEach(t => { t.enabled = !on; });
    ov.querySelector("#voip-group-mute").textContent = !on ? "🎙️" : "🔇";
  };
  ov.querySelector("#voip-group-leave").onclick = () => { voipGroupBye(); voipGroupLeave(); };
  if (!g.clock) {
    const timerEl = ov.querySelector("#voip-group-timer");
    g.clock = setInterval(() => {
      if (!voipGroup) return;
      const s = Math.floor((Date.now() - voipGroup.startedAt) / 1000);
      if (timerEl) timerEl.textContent = Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
    }, 1000);
  }
  voipGroupRenderCount();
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
    el.appendChild(vid);
    const lab = document.createElement("span");
    lab.className = "vg-label";
    lab.style.cssText = "position:absolute;left:6px;bottom:6px;font-size:11px;background:rgba(0,0,0,.55);padding:2px 8px;border-radius:10px;color:#fff";
    el.appendChild(lab);
    grid.appendChild(el);
    voipGroupRenderCount();
  }
  const vid = el.querySelector("video");
  if (vid) {
    if (vid.srcObject !== rec.stream) vid.srcObject = rec.stream;
    vid.style.opacity = rec.stream.getVideoTracks().length ? "1" : "0";
    vid.play().catch(() => {});
  }
  const lab = el.querySelector(".vg-label");
  if (lab) lab.textContent = (g.known && g.known.get(peerId) ? g.known.get(peerId).pseudo : "participant") + (rec.stream.getVideoTracks().length ? "" : " 🎤");
}

function voipGroupBye() {
  try { voipGroupPub({ from: CLIENT_ID, to: "*", type: "group-bye", pseudo: monPseudo(), callId: voipGroup ? voipGroup.callId : "" }); } catch (e) {}
}

// ---------- collecte ICE intégrée au SDP (non-trickle) ----------
// Sur les brokers MQTT publics gratuits (EMQX notamment), un abonnement est limité à
// ~10 messages/s et l'excédent est jeté MÊME avec QoS 1 (PUBACK envoyé puis drop).
// Une rafale de 40 candidats ICE + offer + bye saturait ce quota et faisait perdre
// l'offre, des candidats ou le raccrochage. Avec les serveurs STUN la collecte prend
// ~120 ms : on embarque donc tous les candidats dans l'offer/answer (1 message !).
function voipSetLocalAndGather(pc, desc, maxWaitMs) {
  return pc.setLocalDescription(desc).then(() => {
    if (pc.iceGatheringState === "complete") return true;
    return new Promise(resolve => {
      let done = false;
      const finish = complete => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { pc.removeEventListener("icegatheringstatechange", onState); } catch (e) {}
        resolve(!!complete);
      };
      const onState = () => { if (pc.iceGatheringState === "complete") finish(true); };
      const timer = setTimeout(() => finish(pc.iceGatheringState === "complete"), maxWaitMs || 2000);
      try { pc.addEventListener("icegatheringstatechange", onState); } catch (e) {}
      if (pc.iceGatheringState === "complete") finish(true);
    });
  });
}

// ---------- état de la connexion MQTT (celle de live.js) ----------
function voipAlive() {
  try { return typeof mqttClient !== "undefined" && mqttClient && mqttClient.connected; }
  catch (e) { return false; }
}

function voipPub(payload) {
  if (!voipAlive() || !payload) return;
  try {
    // QoS 1 : les invitations, offres, réponses et candidats ICE ne doivent pas se perdre.
    mqttClient.publish(VOIP_NS + "/calls/" + payload.from + "/" + payload.to,
      JSON.stringify(payload), { qos: 1 });
  } catch (e) {}
}

function voipHeartbeat() {
  if (!voipAlive()) return;
  try {
    mqttClient.publish(VOIP_NS + "/voip/presence/" + CLIENT_ID,
      JSON.stringify({ pseudo: monPseudo(), ts: Date.now() }), { qos: 0 });
  } catch (e) {}
}

function voipSubscribeAll(client) {
  if (!client || !client.connected) return;
  try {
    // Abonnement ciblé sur NOTRE boîte de réception uniquement (topic calls/<from>/<to>) :
    // les appels des autres utilisateurs ne saturent plus notre quota MQTT de 10 msg/s.
    // Compatible avec l'ancien format de publication calls/<from>/<to>.
    client.subscribe(VOIP_NS + "/calls/+/" + CLIENT_ID, { qos: 1 });
    client.subscribe(VOIP_NS + "/voip/presence/#", { qos: 0 });
    client.subscribe(VOIP_NS + "/group-presence/+", { qos: 0 });
  } catch (e) {}
  voipSubscribedClient = client;
  voipOfflineSince = 0;
  voipHeartbeat();
  if (!voipHeartbeatTimer) voipHeartbeatTimer = setInterval(voipHeartbeat, 5000);
  if (voipGroup) {
    voipGroupSub();
    voipGroupPresenceHeartbeat();
    voipGroupPub({ from: CLIENT_ID, to: "*", type: "group-hello", pseudo: monPseudo(), callId: voipGroup.callId });
    voipSetStatus("on", "👥 Appel de groupe en cours");
  } else {
    voipSetStatus("on", "🟢 En ligne — tu peux appeler");
  }
  renderVoipUsers();
}

// Appelé par js/live.js à CHAQUE connexion MQTT (y compris les reconnexions auto).
// Avec clean:true, le broker oublie tous les abonnements à chaque reconnexion :
// il faut impérativement se réabonner sinon les appels entrants n'arrivent plus.
function voipMqttConnect(client) {
  voipSubscribeAll(client || (typeof mqttClient !== "undefined" ? mqttClient : null));
}

// ---------- boucle principale : détecte (re)connexions MQTT ----------
function voipTick() {
  if (voipAlive()) {
    if (voipSubscribedClient !== mqttClient) {
      voipSubscribeAll(mqttClient);
    }
  } else {
    if (voipSubscribedClient !== null) {
      voipSubscribedClient = null;
      voipOfflineSince = Date.now();
      voipSetStatus("off", "🔴 Hors ligne — reconnexion…");
    } else if (!voipOfflineSince) {
      voipOfflineSince = Date.now();
    }
    // Note : un appel déjà CONNECTÉ est en pair-à-pair (WebRTC) : on ne le coupe
    // PAS si MQTT décroche quelques secondes. Seuls les appels non établis ont
    // leurs propres temporisations de fin.
    if (voipOfflineSince && Date.now() - voipOfflineSince > 60000 && voipGroup) {
      voipGroupBye(); voipGroupLeave();
      systemMsg("⚠️ Appel de groupe interrompu (connexion au serveur perdue).");
    }
    // Relance une connexion MQTT si aucune n'est en cours (secours).
    if (typeof connectMqtt === "function") {
      try {
        const connecting = typeof mqttConnecting !== "undefined" && mqttConnecting;
        if (!connecting) connectMqtt();
      } catch (e) {}
    }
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
      if (id === CLIENT_ID || !data || !data.pseudo) return;
      const isNew = !voipPeers.has(id);
      voipPeers.set(id, { pseudo: String(data.pseudo).slice(0, 30), ts: Date.now() });
      if (isNew) renderVoipUsers();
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
      voipGroupOnSignal(data, topic);
      return;
    }
  } catch (e) { console.error("[VoIP] message MQTT ignoré", e); }
}

function voipRouteSignal(data) {
  if (!data || String(data.to) !== String(CLIENT_ID) || String(data.from) === String(CLIENT_ID)) return; // pas nos messages ni nous-mêmes
  const type = String(data.type || "");
  if (type === "invite")   return voipOnInvite(data);
  if (type === "group-invite") return voipOnGroupInvite(data);
  if (type === "group-join") return voipGroupOnJoin(data);

  // Tous les messages ci-dessous concernent un appel 1-à-1 en cours avec CE pair.
  if (!voipCall || String(data.from) !== String(voipCall.peerId)) return;
  if (String(data.callId || "") !== String(voipCall.callId || "")) return;

  if (type === "accept")   return voipOnAccept(data);
  if (type === "decline")  return voipOnDecline(data);
  if (type === "bye") {
    const who = data.pseudo || voipCall.peerPseudo || "l'autre";
    return voipEnd(false, "📵 Appel terminé par " + who + ".");
  }
  if (type === "offer")    return voipOnOffer(data);
  if (type === "answer")   return voipOnAnswer(data);
  if (type === "ice")      return voipOnIce(data);
}

// ---------- invitation à un appel de groupe ----------
const voipRecentGroupInvites = new Map(); // callId|from -> ts (anti-doublons QoS 1)
function voipOnGroupInvite(data) {
  const key = String(data.callId || "") + "|" + String(data.from || "");
  const now = Date.now();
  for (const [k, ts] of voipRecentGroupInvites) { if (now - ts > 60000) voipRecentGroupInvites.delete(k); }
  if (voipRecentGroupInvites.has(key)) return;
  voipRecentGroupInvites.set(key, now);

  if (voipGroup) { systemMsg("⚠️ Tu es déjà dans un appel de groupe."); return; }
  if (voipCall) { systemMsg("⚠️ Tu es déjà en appel 1-to-1 — raccroche d'abord."); return; }
  const who = String(data.pseudo || "Quelqu'un");
  let ok = false;
  try { ok = !!window.confirm("👥 " + who + " t'invite à un appel de groupe" + (data.video ? " vidéo" : " vocal") + ". Rejoindre ?"); } catch (e) { ok = true; }
  if (!ok || !data.callId) return; // refus silencieux (pas de message qui perturberait un appel 1-to-1)
  voipJoinGroupCall(String(data.callId), who, !!data.video);
}

function voipGroupOnJoin(data) {
  // Reçu par l'initiateur : un participant a rejoint -> on le connaît plus tôt
  if (voipGroup) voipGroupEnsurePeer(String(data.from), data.pseudo);
}

// ---------- appel entrant ----------
function voipOnInvite(data) {
  const from = String(data.from || "");
  if (!from || from === CLIENT_ID) return;
  if (voipGroup) { // déjà dans un appel de groupe : occupé
    voipPub({ from: CLIENT_ID, to: from, type: "decline", callId: String(data.callId || ""), reason: "busy", pseudo: monPseudo() });
    return;
  }
  if (voipCall) {
    // Même invitation reçue en double (QoS 1) : on l'ignore sans décrocher/refuser.
    if (String(voipCall.callId) === String(data.callId || "")) return;
    // Collision d'appels simultanés (A appelle B pendant que B appelle A) :
    // le plus petit CLIENT_ID gagne, l'autre bascule sur l'appel entrant.
    if (voipCall.phase === "outgoing" && String(voipCall.peerId) === from && String(CLIENT_ID) > from) {
      voipEnd(false, ""); // coupe notre appel sortant en douceur (sans bye vers l'autre)
    } else {
      voipPub({ from: CLIENT_ID, to: from, type: "decline", callId: String(data.callId || ""), reason: "busy", pseudo: monPseudo() });
      return;
    }
  }
  voipCall = {
    peerId: from, peerPseudo: String(data.pseudo || "?"),
    video: !!data.video, callId: String(data.callId || (from + "|" + Date.now())), phase: "incoming"
  };
  voipRemoteStream = null;
  voipPendingIce = [];
  voipRemoteReady = false;
  voipBuildOverlay();
  voipStartRing(true);
  if (navigator.vibrate) { try { navigator.vibrate([400, 200, 400]); } catch (e) {} }
  systemMsg("📞 " + voipCall.peerPseudo + " (" + (voipCall.video ? "appel vidéo" : "appel vocal") + ") t'appelle…");
  // Arrêt de la sonnerie si personne ne décroche au bout de 45 s (timeout mémorisé)
  clearTimeout(voipIncomingRingTimeout);
  const cid = voipCall.callId;
  voipIncomingRingTimeout = setTimeout(() => {
    voipIncomingRingTimeout = null;
    if (voipCall && voipCall.callId === cid && voipCall.phase === "incoming" && !voipCall.accepting) {
      const who = voipCall.peerPseudo;
      try { voipPub({ from: CLIENT_ID, to: voipCall.peerId, type: "decline", callId: cid, reason: "timeout", pseudo: monPseudo() }); } catch (e) {}
      voipEnd(false, "📵 Appel manqué de " + who + " (pas de réponse).");
    }
  }, 45000);
}

async function voipAccepter() {
  if (!voipCall || voipCall.phase !== "incoming" || voipCall.accepting) return;
  const call = voipCall;
  call.accepting = true;
  voipStopRing(); // coupe la sonnerie dès le clic sur Accepter
  clearTimeout(voipIncomingRingTimeout); voipIncomingRingTimeout = null;
  voipBuildOverlay();

  let media;
  try {
    media = await voipGetUserMedia(call.video);
  } catch (e) {
    call.accepting = false;
    if (voipCall !== call) return;
    voipPub({ from: CLIENT_ID, to: call.peerId, type: "decline", callId: call.callId, reason: "media", pseudo: monPseudo() });
    voipEnd(false, e && e.code === "NO_MEDIADEVICES"
      ? "⚠️ " + e.message
      : "⚠️ Micro" + (call.video ? "/caméra" : "") + " refusé ou introuvable : appel non décroché.");
    return;
  }
  // Pendant la demande d'autorisation micro/caméra, l'appel a pu être annulé :
  // il ne faut alors surtout pas utiliser voipCall (null) ni laisser le micro ouvert.
  if (voipCall !== call || call.phase !== "incoming") {
    voipStopStream(media.stream);
    return;
  }

  voipLocalStream = media.stream;
  call.video = !!media.video;
  voipCamOn = call.video;
  voipMicOn = true;
  call.phase = "connecting";
  voipBuildOverlay(); // remplace l'écran "appel entrant" par l'écran de connexion
  voipSetupPC(false); // l'appelé attend l'offer de l'appelant
  voipPub({ from: CLIENT_ID, to: call.peerId, type: "accept", callId: call.callId, pseudo: monPseudo(), video: call.video });
  systemMsg("✅ Appel accepté, connexion en cours avec " + call.peerPseudo + "…");
}

function voipDecliner() {
  if (!voipCall || voipCall.phase !== "incoming") return;
  voipStopRing();
  voipPub({ from: CLIENT_ID, to: voipCall.peerId, type: "decline", callId: voipCall.callId, reason: "declined", pseudo: monPseudo() });
  voipEnd(false, "");
}

// ---------- appel sortant ----------
async function voipAppeler(peerId, peerPseudo, withVideo) {
  peerId = String(peerId || "");
  peerPseudo = String(peerPseudo || "?");
  if (!peerId || peerId === CLIENT_ID) return;
  if (voipCall || voipGroup) { alert("Tu es déjà en appel 😉"); return; }
  if (!voipAlive()) {
    if (typeof connectMqtt === "function") { try { connectMqtt(); } catch (e) {} }
    alert("Pas connecté au serveur d'appels. Réessaie dans quelques secondes.");
    return;
  }
  voipAudioCtx(); // déverrouille l'audio pendant le clic utilisateur
  let media;
  try {
    media = await voipGetUserMedia(!!withVideo);
  } catch (e) {
    alert(e && e.code === "NO_MEDIADEVICES"
      ? e.message
      : "Accès micro" + (withVideo ? " et caméra" : "") + " refusé ou impossible. Vérifie les permissions du navigateur.");
    return;
  }
  if (voipCall || voipGroup) { voipStopStream(media.stream); return; }

  withVideo = media.video;
  voipLocalStream = media.stream;
  voipRemoteStream = null;
  voipPendingIce = [];
  voipRemoteReady = false;
  voipCamOn = withVideo;
  voipMicOn = true;
  voipCall = {
    peerId, peerPseudo, video: withVideo,
    callId: CLIENT_ID + "|" + peerId + "|" + Date.now(), phase: "outgoing"
  };
  voipBuildOverlay();
  voipPub({ from: CLIENT_ID, to: peerId, type: "invite", callId: voipCall.callId, pseudo: monPseudo(), video: withVideo });
  voipStartRing(false);
  systemMsg("📞 Appel en cours vers " + peerPseudo + "…");
  clearTimeout(voipRingTimeout);
  voipRingTimeout = setTimeout(() => {
    voipRingTimeout = null;
    if (voipCall && voipCall.phase === "outgoing") voipEnd(true, "📵 Aucune réponse après 45 s.");
  }, 45000);
}

// appelé -> appelant : "accept" reçu
function voipOnAccept() {
  if (!voipCall || voipCall.phase !== "outgoing") return;
  clearTimeout(voipRingTimeout); voipRingTimeout = null;
  voipStopRing();
  voipCall.phase = "connecting";
  voipBuildOverlay(); // affiche l'état "connexion en cours"
  voipSetupPC(true); // l'appelant crée l'offre
}

function voipOnDecline(data) {
  if (!voipCall || voipCall.phase !== "outgoing") return;
  const why = data.reason === "busy" ? "occupé(e)" : data.reason === "media" ? "micro/caméra indisponible" : data.reason === "timeout" ? "sans réponse" : "refusé(e)";
  voipStopRing();
  voipEnd(false, "📵 Appel non abouti avec " + voipCall.peerPseudo + " (" + why + ").");
}

// ---------- établissement WebRTC ----------
function voipArmConnectTimeout() {
  clearTimeout(voipConnectTimeout);
  voipConnectTimeout = setTimeout(() => {
    voipConnectTimeout = null;
    if (voipCall && voipCall.phase === "connecting") {
      voipEnd(true, "⚠️ Connexion impossible (délai dépassé). Vérifie le réseau puis réessaie.");
    }
  }, 45000);
}

function voipCreateAndSendOffer(iceRestart) {
  const pc = voipPC, call = voipCall;
  if (!pc || !call) return;
  const opts = iceRestart ? { iceRestart: true } : undefined;
  voipTrickleMode = false;
  pc.createOffer(opts)
    .then(o => {
      if (voipPC !== pc || voipCall !== call) return null;
      return voipSetLocalAndGather(pc, o, 2000);
    })
    .then(iceDone => {
      if (typeof iceDone !== "boolean" || voipPC !== pc || voipCall !== call || !pc.localDescription) return;
      voipTrickleMode = !iceDone;
      voipLateIceQueue.length = 0;
      voipLastSentOfferSdp = pc.localDescription.sdp || null;
      voipPub({ from: CLIENT_ID, to: call.peerId, type: "offer", callId: call.callId, sdp: pc.localDescription, iceDone });
    })
    .catch(e => {
      console.error("[VoIP] createOffer", e);
      if (voipCall === call) voipEnd(true, "⚠️ Impossible de démarrer l'appel (" + (e && e.message ? e.message : "erreur") + ").");
    });
}

function voipSetupPC(isOfferer) {
  if (!voipCall) return;
  if (voipPC) { try { voipPC.close(); } catch (e) {} }
  // On conserve voipPendingIce : des candidats ont pu arriver pendant la demande
  // d'autorisation micro/caméra ; ils seront ajoutés dès la description distante posée.
  voipRemoteReady = false;
  voipRestartingIce = false;
  voipLastOfferSdp = null;
  voipLastSentOfferSdp = null;
  voipTrickleMode = false;
  clearTimeout(voipIceSendTimer); voipIceSendTimer = null;
  voipLateIceQueue.length = 0;
  clearTimeout(voipDisconnectTimer); voipDisconnectTimer = null;

  const pc = new RTCPeerConnection(VOIP_ICE);
  voipPC = pc;
  if (voipLocalStream) voipLocalStream.getTracks().forEach(t => {
    try { pc.addTrack(t, voipLocalStream); } catch (e) {}
  });
  // Garantit les m-lines audio ET vidéo même si un côté n'a pas de caméra
  // (sinon le navigateur Unified Plan ignore offerToReceiveVideo).
  voipEnsureTransceivers(pc, !!(voipLocalStream && voipLocalStream.getVideoTracks().length));

  pc.onicecandidate = (e) => {
    if (!voipCall || voipPC !== pc || !e.candidate) return;
    // En mode normal (non-trickle) les candidats partent dans le SDP de offer/answer.
    // Repli trickle (réseau très lent à collecter) : candidats tardifs uniquement, à 4 msg/s
    // max pour rester très en dessous du plafond EMQX (10 msg/s par abonnement).
    if (!voipTrickleMode) return;
    voipLateIceQueue.push(e.candidate);
    if (voipIceSendTimer) return;
    const drain = () => {
      voipIceSendTimer = null;
      if (!voipCall || voipPC !== pc || !voipTrickleMode) return;
      const next = voipLateIceQueue.shift();
      if (next) voipPub({ from: CLIENT_ID, to: voipCall.peerId, type: "ice", callId: voipCall.callId, cand: next });
      if (voipLateIceQueue.length) voipIceSendTimer = setTimeout(drain, 250);
    };
    voipIceSendTimer = setTimeout(drain, 120);
  };
  pc.ontrack = (e) => {
    if (voipPC !== pc || !voipCall) return;
    let rs = (e.streams && e.streams[0]) || null;
    if (rs) {
      voipRemoteStream = rs;
      if (e.track && !rs.getTracks().includes(e.track)) { try { rs.addTrack(e.track); } catch (err) {} }
    } else {
      if (!voipRemoteStream) voipRemoteStream = new MediaStream();
      if (e.track && !voipRemoteStream.getTracks().includes(e.track)) { try { voipRemoteStream.addTrack(e.track); } catch (err) {} }
      rs = voipRemoteStream;
    }
    if (e.track) {
      e.track.onunmute = () => { if (voipPC === pc) { voipAttachRemote(voipRemoteStream); voipRefreshRemoteView(); } };
      e.track.onended = () => { if (voipPC === pc) voipRefreshRemoteView(); };
    }
    voipAttachRemote(rs);
    voipRefreshRemoteView();
  };
  pc.onconnectionstatechange = () => {
    if (!voipCall || voipPC !== pc) return;
    const st = pc.connectionState;
    if (st === "connected") {
      clearTimeout(voipDisconnectTimer); voipDisconnectTimer = null;
      voipRestartingIce = false;
      voipOnConnected();
    } else if (st === "failed") {
      if (!voipRestartingIce && isOfferer && pc.signalingState === "stable") {
        // Dernière chance avant de raccrocher : une relance ICE (changement de réseau / NAT).
        voipRestartingIce = true;
        voipCreateAndSendOffer(true);
        clearTimeout(voipDisconnectTimer);
        voipDisconnectTimer = setTimeout(() => {
          if (voipCall && voipPC === pc && pc.connectionState === "failed") {
            voipEnd(true, "⚠️ Connexion P2P impossible (réseaux restrictifs ou NAT).");
          }
        }, 10000);
      } else if (!voipDisconnectTimer) {
        voipDisconnectTimer = setTimeout(() => {
          if (voipCall && voipPC === pc && pc.connectionState === "failed") {
            voipEnd(true, "⚠️ Connexion P2P impossible (réseaux restrictifs ou NAT).");
          }
        }, 8000);
      }
    } else if (st === "disconnected") {
      clearTimeout(voipDisconnectTimer);
      voipDisconnectTimer = setTimeout(() => {
        if (voipCall && voipPC === pc && (pc.connectionState === "disconnected" || pc.connectionState === "failed")) {
          voipEnd(true, "⚠️ Connexion P2P perdue.");
        }
      }, 12000);
    }
  };
  pc.onicecandidateerror = (ev) => { console.warn("[VoIP] candidat ICE inaccessible", ev && ev.errorCode); };

  voipArmConnectTimeout();
  if (isOfferer) voipCreateAndSendOffer(false);
}

// ---------- négociation : description distante + file d'attente ICE ----------
// Un candidat ICE reçu AVANT la description distante est rejeté par le navigateur :
// on les met donc en file et on les rejoue dès que la description est posée.
function voipFlushPendingIce() {
  if (!voipPC || !voipPC.remoteDescription || !voipPendingIce.length) return;
  const pc = voipPC;
  const q = voipPendingIce.slice();
  voipPendingIce = [];
  q.forEach(c => { try { const p = pc.addIceCandidate(c); if (p && p.catch) p.catch(() => {}); } catch (e) {} });
}

function voipSetRemoteDescription(desc) {
  const pc = voipPC;
  if (!pc) return Promise.reject(new Error("Pas de PeerConnection"));
  return pc.setRemoteDescription(desc).then(() => {
    if (voipPC !== pc) return;
    voipRemoteReady = true;
    voipFlushPendingIce();
  });
}

function voipAttachRemote(stream) {
  const remote = document.getElementById("voip-remote");
  if (!remote || !stream) return;
  remote.autoplay = true;
  remote.playsInline = true;
  if (remote.srcObject !== stream) remote.srcObject = stream;
  const p = remote.play();
  if (p && p.catch) p.catch(() => {
    // Certains navigateurs bloquent l'autoplay avec son : on relance au prochain clic.
    if (voipAutoplayUnlockBound) return;
    voipAutoplayUnlockBound = true;
    const resume = () => {
      voipAutoplayUnlockBound = false;
      document.removeEventListener("click", resume, true);
      const r = document.getElementById("voip-remote");
      if (r) r.play().catch(() => {});
    };
    document.addEventListener("click", resume, true);
  });
}

function voipOnOffer(data) {
  if (!voipPC || !voipCall || !data.sdp) return;
  if (data.sdp.sdp && data.sdp.sdp === voipLastOfferSdp) return; // doublon QoS 1 de la même offre
  const pc = voipPC, call = voipCall;
  if (pc.signalingState !== "stable" && pc.signalingState !== "have-remote-offer") {
    console.warn("[VoIP] offre ignorée (état " + pc.signalingState + ")");
    return;
  }
  voipLastOfferSdp = data.sdp.sdp || null;
  voipRemoteReady = false;
  voipTrickleMode = false;
  voipSetRemoteDescription(data.sdp)
    .then(() => {
      if (voipPC !== pc || voipCall !== call) return null;
      return pc.createAnswer();
    })
    .then(a => {
      if (!a || voipPC !== pc || voipCall !== call) return null;
      return voipSetLocalAndGather(pc, a, 2000);
    })
    .then(iceDone => {
      if (typeof iceDone !== "boolean" || voipPC !== pc || voipCall !== call || !pc.localDescription) return;
      voipTrickleMode = !iceDone;
      voipLateIceQueue.length = 0;
      voipPub({ from: CLIENT_ID, to: call.peerId, type: "answer", callId: call.callId, sdp: pc.localDescription, iceDone });
    })
    .catch(e => {
      console.error("[VoIP] offre ignorée :", e);
      if (voipCall === call && call.phase === "connecting") voipEnd(true, "⚠️ Erreur de négociation vidéo/audio.");
    });
}

function voipOnAnswer(data) {
  if (!voipPC || !voipCall || !data.sdp) return;
  const pc = voipPC;
  if (pc.signalingState !== "have-local-offer") return; // doublon QoS 1 ou réponse tardive : on ignore
  voipRemoteReady = false;
  voipSetRemoteDescription(data.sdp).catch(e => console.error("[VoIP] réponse ignorée :", e));
}

function voipOnIce(data) {
  if (!voipCall || !data.cand) return;
  const pc = voipPC;
  if (!pc || !pc.remoteDescription || !pc.remoteDescription.type) {
    if (voipPendingIce.length < 200) voipPendingIce.push(data.cand);
    return;
  }
  try { const p = pc.addIceCandidate(data.cand); if (p && p.catch) p.catch(() => {}); } catch (e) {}
}

// ---------- appel connecté ----------
function voipOnConnected() {
  if (!voipCall || voipCall.phase === "connected") return;
  voipStopRing();
  clearTimeout(voipConnectTimeout); voipConnectTimeout = null;
  clearTimeout(voipDisconnectTimer); voipDisconnectTimer = null;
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
  if (!voipCall) return;
  voipBeep(520, 0.15, 0.06); setTimeout(() => voipBeep(330, 0.25, 0.06), 160); // bip de fin
  voipEnd(true, "📵 Appel terminé (" + voipFmt(voipSeconds) + ").");
}

// ---------- fin d'appel / nettoyage ----------
function voipEnd(notify, reason) {
  voipStopRing(); // indispensable : sinon la sonnerie continue après l'échec/fin
  clearTimeout(voipRingTimeout); voipRingTimeout = null;
  clearTimeout(voipConnectTimeout); voipConnectTimeout = null;
  clearTimeout(voipIncomingRingTimeout); voipIncomingRingTimeout = null;
  clearTimeout(voipDisconnectTimer); voipDisconnectTimer = null;
  if (voipClock) { clearInterval(voipClock); voipClock = null; }
  voipRestartingIce = false;

  if (voipCall && notify) {
    try { voipPub({ from: CLIENT_ID, to: voipCall.peerId, type: "bye", callId: voipCall.callId, pseudo: monPseudo() }); } catch (e) {}
  }
  if (voipPC) { try { voipPC.close(); } catch (e) {} voipPC = null; }
  voipStopStream(voipLocalStream);
  voipLocalStream = null;
  const r = document.getElementById("voip-remote");
  if (r) { try { r.srcObject = null; } catch (e) {} }
  voipCall = null;
  voipRemoteStream = null;
  voipPendingIce = [];
  voipRemoteReady = false;
  voipLastOfferSdp = null;
  voipLastSentOfferSdp = null;
  voipTrickleMode = false;
  clearTimeout(voipIceSendTimer); voipIceSendTimer = null;
  voipLateIceQueue.length = 0;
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
    if (now - p.ts > 15000) { voipPeers.delete(id); continue; }
    if (id === CLIENT_ID) continue;
    users.push({ id, ...p });
  }
  users.sort((a, b) => String(a.pseudo).localeCompare(String(b.pseudo), "fr"));
  if (!users.length) {
    elVoipUsers.innerHTML = '<p class="live-empty">Personne d\'autre n\'est en ligne pour l\'instant… Ouvre cette page dans un autre navigateur ou en navigation privée pour tester.</p>';
    return;
  }
  elVoipUsers.innerHTML = "";
  const busy = !!(voipCall || voipGroup);
  // Ligne : appel de groupe avec tous les participants en ligne
  if (!voipGroup) {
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
function voipRefreshRemoteView() {
  if (!voipCall) return;
  const remote = document.getElementById("voip-remote");
  const placeholder = document.getElementById("voip-audio-placeholder");
  const hasRemoteVideo = !!(voipRemoteStream && voipRemoteStream.getVideoTracks().some(t => t.readyState !== "ended"));
  const hasLocalVideo = !!(voipLocalStream && voipLocalStream.getVideoTracks().some(t => t.readyState !== "ended"));
  if (remote) {
    if (hasRemoteVideo) {
      // Affiche la vidéo distante (styles CSS #voip-remote)
      remote.style.cssText = "";
    } else {
      // Appel audio : l'élément reste actif pour jouer le son, mais invisible.
      remote.style.cssText = "position:absolute;left:0;top:0;width:1px;height:1px;opacity:0;pointer-events:none";
    }
  }
  if (placeholder) placeholder.style.display = hasRemoteVideo ? "none" : "";
  const local = document.getElementById("voip-local");
  if (local) local.style.visibility = (voipCamOn && hasLocalVideo) ? "visible" : "hidden";
}

function voipBuildOverlay() {
  if (!voipCall) { if (voipOverlay) { voipOverlay.remove(); voipOverlay = null; } return; }
  if (voipOverlay) voipOverlay.remove();

  const back = document.createElement("div");
  back.className = "voip-backdrop";

  const modal = document.createElement("div");
  modal.className = "voip-modal";

  // En-tête : état de l'appel (construit en textContent : pas d'injection HTML via le pseudo)
  const head = document.createElement("div");
  head.className = "voip-head";
  if (voipCall.phase === "incoming") {
    head.textContent = "📞 " + voipCall.peerPseudo + (voipCall.video ? " 🎥" : " 🎤") + " t'appelle…";
  } else if (voipCall.phase === "outgoing") {
    head.textContent = "📞 Appel vers " + voipCall.peerPseudo + "…";
  } else if (voipCall.phase === "connecting") {
    head.textContent = "⏳ Connexion avec " + voipCall.peerPseudo + "…";
  } else {
    const dot = document.createElement("span");
    dot.textContent = "🟢 " + voipCall.peerPseudo + " ";
    const timer = document.createElement("span");
    timer.id = "voip-timer";
    timer.textContent = voipFmt(voipSeconds);
    head.appendChild(dot);
    head.appendChild(timer);
  }
  modal.appendChild(head);

  // Zone vidéo
  const videos = document.createElement("div");
  videos.className = "voip-videos";
  const remote = document.createElement("video");
  remote.id = "voip-remote";
  remote.autoplay = true; remote.playsInline = true;
  videos.appendChild(remote);
  if (voipRemoteStream) voipAttachRemote(voipRemoteStream);

  if (voipCall.video || (voipLocalStream && voipLocalStream.getVideoTracks().length)) {
    const local = document.createElement("video");
    local.id = "voip-local";
    local.autoplay = true; local.muted = true; local.playsInline = true;
    local.srcObject = voipLocalStream;
    local.style.visibility = voipCamOn ? "visible" : "hidden";
    local.play().catch(() => {});
    videos.appendChild(local);
  }

  const audioIcon = document.createElement("div");
  audioIcon.id = "voip-audio-placeholder";
  audioIcon.className = "voip-audio-only";
  audioIcon.textContent = "📞";
  videos.appendChild(audioIcon);
  modal.appendChild(videos);
  voipRefreshRemoteView();

  // Contrôles
  const ctrls = document.createElement("div");
  ctrls.className = "voip-controls";
  const mk = (id, cls, txt, fn) => {
    const b = document.createElement("button");
    b.className = "live-btn voip-ctrl " + cls; b.id = id; b.textContent = txt;
    if (fn) b.onclick = fn;
    ctrls.appendChild(b);
    return b;
  };
  if (voipCall.phase === "incoming") {
    if (voipCall.accepting) {
      mk("voip-btn-accept", "ok", "⏳ Ouverture du micro…", null).disabled = true;
      mk("voip-btn-hangup", "danger", "📵 Annuler", () => {
        if (!voipCall) return;
        voipPub({ from: CLIENT_ID, to: voipCall.peerId, type: "decline", callId: voipCall.callId, reason: "declined", pseudo: monPseudo() });
        voipEnd(false, "📵 Appel annulé.");
      });
    } else {
      mk("voip-btn-accept", "ok", "✅ Accepter", voipAccepter);
      mk("voip-btn-decline", "danger", "❌ Refuser", voipDecliner);
    }
  } else {
    mk("voip-btn-mic", "", voipMicOn ? "🎤" : "🔇", voipToggleMic);
    if (voipLocalStream && voipLocalStream.getVideoTracks().length) {
      mk("voip-btn-cam", "", voipCamOn ? "🎥" : "🚫", voipToggleCam);
    }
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

window.addEventListener("focus", () => { voipHeartbeat(); });
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") voipHeartbeat();
});

function voipInitUI() {
  elVoipUsers = document.getElementById("voip-users");
  elVoipStatusText = document.getElementById("voip-status-text");
  elVoipStatusDot = document.getElementById("voip-status-dot");
  voipSetStatus("", "Connexion au serveur d'appels…");
  voipTick();
  setInterval(voipTick, 1500);
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", voipInitUI);
} else {
  voipInitUI();
}
