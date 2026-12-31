// ============================================================================
//  js/amis.js — Système d'amis MonTube (demandes, DM privés, présence)
//
//  Tout passe par le même broker MQTT公共 que le live :
//    montube-live-2026/friends/req/<dest>/<src>  demande d'ami (retained, topic par paire)
//    montube-live-2026/friends/acc/<dest>/<src>  réponse à une demande (retained, topic par paire)
//    montube-live-2026/friends/dm/<pseudo>       message privé (non retained)
//    montube-live-2026/friends/pres/<pseudo>     battement de présence (retained)
//
//  Stockage local : montube_amis (liste), montube_amis_att (reçues),
//                   montube_amis_env (envoyées), montube_pres_cache
//  API : window.Amis = { ajouter, refuser, retirer, liste, envoyerDM, ouvrirDM }
// ============================================================================
(function () {
  "use strict";

  const NS = "montube-live-2026";
  const AMIS_KEY = "montube_amis";
  const RECUES_KEY = "montube_amis_att";
  const ENVOY_KEY = "montube_amis_env";
  const PRESENE_CACHE_KEY = "montube_pres_cache";
  const ONLINE_MS = 90 * 1000; // présent si battement < 90 s

  let mqttClient = null;
  let conversationActive = null; // pseudo (lower) de la discussion ouverte

  // ---------- Helpers ----------
  const lower = (p) => String(p || "").trim().toLowerCase();

  function moi() {
    try {
      if (typeof sessionUser === "function") {
        const u = sessionUser();
        if (u && u.pseudo) return String(u.pseudo).trim();
      }
    } catch {}
    try {
      if (typeof CLIENT_ID !== "undefined" && CLIENT_ID) return String(CLIENT_ID);
    } catch {}
    try {
      const p = localStorage.getItem("montube_live_pseudo");
      if (p && p !== "anon") return String(p).trim();
    } catch {}
    try { return String(CLIENT_ID); } catch {}
    return "anon";
  }

  function echapper(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function load(key) { try { return JSON.parse(localStorage.getItem(key) || "{}"); } catch { return {}; } }
  function save(key, obj) { try { localStorage.setItem(key, JSON.stringify(obj)); } catch {} }

  function notifier() {
    try { window.dispatchEvent(new CustomEvent("amis-changed", { detail: { pseudo: moi() } })); } catch {}
  }

  // ---------- MQTT ----------
  function publier(topic, payload, retain) {
    console.log("[AMIS] publier", NS + "/" + topic, "| connecté:", !!(mqttClient && mqttClient.connected));
    if (!mqttClient || !mqttClient.connected) return false;
    try {
      mqttClient.publish(NS + "/" + topic, JSON.stringify(payload), { qos: 0, retain: !!retain });
      return true;
    } catch { return false; }
  }

  function demarrerMQTT() {
    console.log("[AMIS] demarrerMQTT — pseudo:", moi(), "| lib mqtt chargée:", typeof mqtt !== "undefined");
    if (mqttClient) return;
    if (typeof mqtt === "undefined") {
      // La bibliothèque MQTT n'est pas encore chargée : on réessaie plus tard
      setTimeout(demarrerMQTT, 2000);
      return;
    }
    try {
      mqttClient = mqtt.connect("wss://broker.hivemq.com:8884/mqtt", {
        clientId: "amit" + Math.random().toString(16).slice(2, 10),
        clean: true, connectTimeout: 8000, keepalive: 30, reconnectPeriod: 5000
      });
    } catch { mqttClient = null; return; }

    mqttClient.on("connect", () => {
      console.log("✅ Client MQTT connecté au broker! clientId:", mqttClient.options.clientId, "| m'abonne à:", NS + "/friends/req/" + lower(moi()) + "/+");
      // Wildcard : tous les expéditeurs possibles vers moi
      mqttClient.subscribe(NS + "/friends/req/" + lower(moi()) + "/+", { qos: 0 });
      mqttClient.subscribe(NS + "/friends/acc/" + lower(moi()) + "/+", { qos: 0 });
      API.liste().forEach(a => mqttClient.subscribe(NS + "/friends/pres/" + lower(a.pseudo), { qos: 0 }));
      notifier();
    });
    mqttClient.on("message", onMessage);
    mqttClient.on("error", (e) => { console.error("[AMIS] erreur MQTT:", e && e.message ? e.message : e); });
    mqttClient.on("close", () => { console.warn("[AMIS] MQTT déconnecté"); });
    mqttClient.on("offline", () => { console.warn("[AMIS] MQTT hors ligne"); });
  }

  function onMessage(topic, payloadBuf) {
    console.log("[AMIS] message reçu:", topic);
    let payload = {};
    try { payload = JSON.parse(payloadBuf.toString()); } catch { return; }

    if (topic.indexOf(NS + "/friends/req/" + lower(moi()) + "/") === 0) {
      // Demande d'ami entrante — topic par paire : .../req/<moi>/<expediteur>
      const expediteur = String((payload && payload.pseudo) ? payload.pseudo : topic.split("/").pop()).trim();
      if (!expediteur) return;
      if (payload && (payload.annule || payload.refuse)) {
        // L'expéditeur a annulé : on retire l'entrée locale et on vide le retained
        const rec = load(RECUES_KEY);
        delete rec[lower(expediteur)]; save(RECUES_KEY, rec);
        publier("friends/req/" + lower(moi()) + "/" + lower(expediteur), {}, true);
        toast(payload.refuse ? "😕 " + expediteur + " a refusé ta demande." : "👥 " + expediteur + " a annulé sa demande.");
        notifier();
        return;
      }
      if (API.estAmi(expediteur)) {
        // Déjà ami : on vide le retained du broker
        publier("friends/req/" + lower(moi()) + "/" + lower(expediteur), {}, true);
        return;
      }
      const rec = load(RECUES_KEY);
      rec[lower(expediteur)] = { pseudo: expediteur, t: Date.now() };
      save(RECUES_KEY, rec);
      toast("👥 " + expediteur + " veut être ton ami", "accepter", expediteur);
      notifier();
      return;
    }

    if (topic.indexOf(NS + "/friends/acc/" + lower(moi()) + "/") === 0) {
      // Réponse à ma demande d'ami (acceptation ou refus) — topic par paire : .../acc/<moi>/<repondant>
      const p = String((payload && payload.from) ? payload.from : topic.split("/").pop()).trim();
      if (p) {
        if (payload.refuse) {
          // Ma demande a été refusée : on retire l'entrée « envoyée »
          const env = load(ENVOY_KEY);
          delete env[lower(p)]; save(ENVOY_KEY, env);
          toast("😕 " + p + " a refusé ta demande d'ami.");
          notifier();
          return;
        }
        // Acceptation : on ajoute l'ami et on retire la demande envoyée
        const amis = load(AMIS_KEY);
        if (!amis[lower(p)]) {
          amis[lower(p)] = { pseudo: p, t: Date.now() };
          save(AMIS_KEY, amis);
        }
        const env = load(ENVOY_KEY);
        delete env[lower(p)]; save(ENVOY_KEY, env);
        toast("🎉 " + p + " a accepté ta demande d'ami !", "ouvrirDM", p);
        notifier();
      }
      return;
    }

    if (topic.indexOf(NS + "/friends/dm/") === 0) {
      // Message privé entrant — la conversation est celle de l'EXPÉDITEUR (payload.pseudo),
      // pas celle du destinataire (dernier segment du topic).
      const dePseudo = (payload && payload.pseudo) ? String(payload.pseudo).trim() : topic.split("/").pop();
      if (payload && payload.texte) ajouterDMLocale(dePseudo, payload.texte, false);
      if (conversationActive && lower(dePseudo) === conversationActive) renduZoneDM();
      else toast("💬 " + (payload && payload.pseudo ? payload.pseudo : "?") + " t'a envoyé un message privé", "ouvrirDM", dePseudo);
      notifier();
      return;
    }

    if (topic.indexOf(NS + "/friends/pres/") === 0) {
      majCachePresence(topic, payload);
      notifier();
      return;
    }
  }

  // ---------- Cache de présence ----------
  function majCachePresence(topic, payload) {
    try {
      const cache = load(PRESENE_CACHE_KEY);
      const p = lower((payload && payload.pseudo) || topic.split("/").pop());
      cache[p] = { t: Date.now() };
      save(PRESENE_CACHE_KEY, cache);
    } catch {}
  }

  function enLigne(pseudo) {
    try {
      const cache = load(PRESENE_CACHE_KEY);
      const entry = cache[lower(pseudo)];
      return !!(entry && (Date.now() - entry.t) < ONLINE_MS);
    } catch { return false; }
  }

  // ---------- Battement de présence personnel ----------
  function battement() {
    publier("friends/pres/" + lower(moi()), { p: moi(), t: Date.now() }, true);
  }

  // ---------- API publique : Amis ----------
  const API = {
    // Envoyer une demande d'ami
    ajouter(pseudo) {
      pseudo = String(pseudo || "").trim().slice(0, 30);
      if (!pseudo) return { ok: false, msg: "Entre un pseudo." };
      const lp = lower(pseudo);
      if (lp === lower(moi())) return { ok: false, msg: "Tu ne peux pas t'ajouter toi-même 🙂" };
      // Déjà amis ?
      const amis = load(AMIS_KEY);
      if (amis[lp]) return { ok: false, msg: "Vous êtes déjà amis." };
      // Déjà en attente des deux côtés ? -> acceptation mutuelle immédiate
      const envoyees = load(ENVOY_KEY);
      const recues = load(RECUES_KEY);
      if (envoyees[lp]) {
        // L'autre a déjà demandé ET on lui a demandé : ami mutuel !
        delete envoyees[lp]; save(ENVOY_KEY, envoyees);
        delete recues[lp]; save(RECUES_KEY, recues);
        amis[lp] = { pseudo: pseudo, t: Date.now() }; save(AMIS_KEY, amis);
        publier("friends/req/" + lp + "/" + lower(moi()), {}, true); // vide sa demande reçue de lp
        publier("friends/acc/" + lp + "/" + lower(moi()), { pseudo: moi(), from: moi(), t: Date.now() }, true);
        notifier();
        return { ok: true, msg: "Amis mutuels ! 🎉" };
      }
      envoyees[lp] = { pseudo: pseudo, t: Date.now() }; save(ENVOY_KEY, envoyees);
      // La demande reste sur le broker (retained, topic par paire) jusqu'à ce qu'on l'annule
      publier("friends/req/" + lp + "/" + lower(moi()), { pseudo: moi(), from: moi(), t: Date.now() }, true);
      notifier();
      return { ok: true, msg: "Demande envoyée à " + pseudo + " !" };
    },

    // Accepter une demande reçue
    accepter(pseudo) {
      pseudo = String(pseudo || "").trim();
      if (!pseudo) return { ok: false, msg: "Pseudo manquant." };
      const lp = lower(pseudo);
      const recues = load(RECUES_KEY);
      delete recues[lp]; save(RECUES_KEY, recues);
      const amis = load(AMIS_KEY);
      amis[lp] = { pseudo: pseudo, t: Date.now() }; save(AMIS_KEY, amis);
      // Vider le retained de sa demande (topic req/<moi>/lp) et prévenir l'autre que c'est accepté
      publier("friends/req/" + lower(moi()) + "/" + lp, {}, true);
      publier("friends/acc/" + lp + "/" + lower(moi()), { pseudo: moi(), from: moi(), t: Date.now() }, true);
      if (mqttClient) { try { mqttClient.subscribe(NS + "/friends/pres/" + lp, { qos: 0 }); } catch {} }
      notifier();
      return { ok: true, msg: pseudo + " est maintenant ton ami !" };
    },

    // Refuser une demande reçue
    refuser(pseudo) {
      pseudo = String(pseudo || "").trim();
      if (!pseudo) return { ok: false, msg: "Pseudo manquant." };
      const lp = lower(pseudo);
      const recues = load(RECUES_KEY);
      delete recues[lp]; save(RECUES_KEY, recues);
      // Vider le retained de sa demande (topic req/<moi>/lp)
      publier("friends/req/" + lower(moi()) + "/" + lp, {}, true);
      // Prévenir l'expéditeur que sa demande a été refusée (retained, donc il le verra à sa connexion)
      publier("friends/acc/" + lp + "/" + lower(moi()), { pseudo: moi(), from: moi(), refuse: true, t: Date.now() }, true);
      notifier();
      return { ok: true, msg: "Demande refusée." };
    },

    // Retirer quelqu'un de mes amis
    retirer(pseudo) {
      pseudo = String(pseudo || "").trim();
      const lp = lower(pseudo);
      const amis = load(AMIS_KEY);
      delete amis[lp]; save(AMIS_KEY, amis);
      if (mqttClient) { try { mqttClient.unsubscribe(NS + "/friends/pres/" + lp); } catch {} }
      notifier();
      return { ok: true, msg: pseudo + " retiré de tes amis." };
    },

    liste() {
      const amis = load(AMIS_KEY);
      return Object.keys(amis).sort().map(k => amis[k]);
    },

    recuesEnAttente() {
      const recues = load(RECUES_KEY);
      return Object.keys(recues).map(k => recues[k]);
    },

    envoyeesEnAttente() {
      const env = load(ENVOY_KEY);
      return Object.keys(env).map(k => env[k]);
    },

    // Envoyer un DM à un ami
    envoyerDM(pseudo, texte) {
      pseudo = String(pseudo || "").trim();
      texte = String(texte || "").trim().slice(0, 500);
      if (!pseudo || !texte) return { ok: false, msg: "Message vide." };
      const ok = publier("friends/dm/" + lower(pseudo), { pseudo: moi(), texte, t: Date.now() }, false);
      return ok ? { ok: true } : { ok: false, msg: "Pas connecté au broker." };
    },

    // Ouvrir une discussion (rend la zone DM visible sur live.html)
    ouvrirDM(pseudo) {
      pseudo = String(pseudo || "").trim();
      if (!pseudo) return;
      conversationActive = lower(pseudo);
      renduZoneDM();
      notifier();
    },

    fermerDM() {
      conversationActive = null;
      renduZoneDM();
      notifier();
    },

    maPseudo() { return moi(); },
    enLigne,
    estAmi(pseudo) { return !!load(AMIS_KEY)[lower(pseudo)]; }
  };

  window.Amis = API;

  // ---------- Toasts ----------
  function toast(texte, action, arg) {
    try {
      let zone = document.getElementById("amis-toasts");
      if (!zone) {
        zone = document.createElement("div");
        zone.id = "amis-toasts";
        document.body.appendChild(zone);
      }
      const div = document.createElement("div");
      div.className = "amis-toast";
      const span = document.createElement("span");
      span.textContent = texte;
      div.appendChild(span);
      if (action) {
        const btn = document.createElement("button");
        btn.className = "amis-toast-btn";
        btn.textContent = "Ouvrir";
        btn.onclick = () => { try { window.Amis[action](arg); } catch {} ; try { div.remove(); } catch {} };
        div.appendChild(btn);
      }
      zone.appendChild(div);
      setTimeout(() => { try { div.remove(); } catch {} }, 6000);
    } catch {}
  }

  // ---------- CSS ----------
  function injecterCSS() {
    if (document.getElementById("amis-css")) return;
    const st = document.createElement("style");
    st.id = "amis-css";
    st.textContent = `
      #amis-toasts { position: fixed; bottom: 16px; right: 16px; z-index: 9999; display: flex; flex-direction: column; gap: 8px; }
      .amis-toast { display: flex; align-items: center; gap: 10px; background: #1c0b16; border: 1px solid #4a1a38;
        color: #f5e9f0; padding: 10px 14px; border-radius: 10px; box-shadow: 0 4px 18px rgba(0,0,0,.5); font-size: 14px; }
      .amis-toast-btn { background: #ff2d78; border: 0; color: #fff; padding: 6px 12px; border-radius: 8px; cursor: pointer; font-weight: 700; }
      .amis-chips { display: flex; flex-wrap: wrap; gap: 8px; margin: 8px 0; }
      .amis-chip { display: inline-flex; align-items: center; gap: 6px; background: rgba(255,255,255,.06);
        border: 1px solid #4a1a38; color: inherit; padding: 6px 12px; border-radius: 999px; cursor: pointer; font-size: 13px; }
      .amis-chip:hover { background: rgba(255,45,120,.15); }
      .amis-dot { width: 8px; height: 8px; border-radius: 50%; background: #666; display: inline-block; }
      .amis-chip.online .amis-dot, .amis-dot.online { background: #35d07f; box-shadow: 0 0 6px #35d07f; }
      .amis-none { opacity: .6; font-size: 13px; }
      .amis-dm-zone { border: 1px solid #4a1a38; border-radius: 10px; padding: 10px; margin-top: 8px; }
      .amis-dm-head { display: flex; align-items: center; justify-content: space-between; font-size: 13px; margin-bottom: 6px; }
      .amis-dm-messages { max-height: 220px; overflow-y: auto; display: flex; flex-direction: column; gap: 6px; padding: 6px 0; }
      .amis-msg { font-size: 13px; padding: 6px 10px; border-radius: 10px; max-width: 85%; word-break: break-word; }
      .amis-msg.moi { align-self: flex-end; background: rgba(255,45,120,.25); }
      .amis-msg.autre { align-self: flex-start; background: rgba(255,255,255,.08); }
      .amis-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; padding: 8px 0; border-bottom: 1px solid rgba(255,255,255,.06); }
      .amis-statut { font-size: 12px; opacity: .7; }
      .amis-statut.online { color: #35d07f; opacity: 1; }
      .amis-vue h3 { margin: 18px 0 6px; }
    `;
    document.head.appendChild(st);
  }

  // ---------- Rendu page live ----------
  function renduZoneDM() {
    const zone = document.getElementById("amis-dm-zone");
    const nom = document.getElementById("amis-dm-nom");
    const liste = document.getElementById("amis-dm-messages");
    if (!zone || !liste) return;
    if (!conversationActive) { zone.style.display = "none"; return; }
    zone.style.display = "";
    if (nom) nom.textContent = conversationActive;
    const msgs =HistoriqueDM().slice(-100);
    liste.innerHTML = msgs.map(m =>
      `<div class="amis-msg ${m.moi ? "moi" : "autre"}">${echapper(m.texte)}</div>`
    ).join("");
    liste.scrollTop = liste.scrollHeight;
  }

  function HistoriqueDM() {
    if (!conversationActive) return [];
    try {
      const raw = localStorage.getItem("montube_dm_" + conversationActive);
      return raw ? JSON.parse(raw) : [];
    } catch { return []; }
  }

  function ajouterDMLocale(pseudo, texte, estMoi) {
    const key = "montube_dm_" + lower(pseudo);
    try {
      const msgs = JSON.parse(localStorage.getItem(key) || "[]");
      msgs.push({ pseudo: moi(), texte, moi: !!estMoi, t: Date.now() });
      while (msgs.length > 200) msgs.shift();
      localStorage.setItem(key, JSON.stringify(msgs));
    } catch {}
  }

  function renderChipsLive() {
    const chips = document.getElementById("amis-live-chips");
    if (!chips) return;
    const liste = API.liste();
    if (!liste.length) {
      chips.innerHTML = '<span class="amis-none">Aucun ami pour l\u2019instant — ajoute des artistes depuis ta page compte 🎵</span>';
      return;
    }
    chips.innerHTML = liste.map(a => {
      const on = enLigne(a.pseudo);
      return `<button class="amis-chip ${on ? "online" : ""}" data-amis-pseudo="${echapper(a.pseudo)}" title="Discuter en privé">
        <span class="amis-dot ${on ? "online" : ""}"></span>${echapper(a.pseudo)} 💬</button>`;
    }).join("");
  }

  // ---------- Rendu page compte (onglet Amis) ----------
  function renderVueCompte() {
    const cont = document.getElementById("onglet-contenu");
    if (!cont) return;
    const moiP = moi();
    const mes = API.liste();
    const enAtt = API.recuesEnAttente();
    const envoyees = API.envoyeesEnAttente();

    cont.innerHTML = `
      <div class="compte-form amis-vue">
        ${enAtt.length ? `
        <h3>📥 Demandes reçues (${enAtt.length})</h3>
        ${enAtt.map(a => `
          <div class="amis-row">
            <span class="amis-dot ${enLigne(a.pseudo) ? "online" : ""}"></span>
            <b>${echapper(a.pseudo)}</b>
            <span class="spacer" style="flex:1"></span>
            <button class="btn-grand" style="padding:8px 14px;" data-amis-accepter="${echapper(a.pseudo)}">Accepter ✅</button>
            <button class="btn-danger" style="padding:8px 14px;" data-amis-refuser="${echapper(a.pseudo)}">Refuser ❌</button>
          </div>`).join("")}` : ""}

        <h3>👥 Mes amis (${mes.length})</h3>
        ${mes.length ? mes.map(a => `
          <div class="amis-row">
            <span class="amis-dot ${enLigne(a.pseudo) ? "online" : ""}"></span>
            <b>${echapper(a.pseudo)}</b>
            <span class="amis-statut ${enLigne(a.pseudo) ? "online" : ""}">${enLigne(a.pseudo) ? "● En ligne" : "Hors ligne"}</span>
            <span style="flex:1"></span>
            <button class="sous-tab" data-amis-dm="${echapper(a.pseudo)}">💬 Message privé</button>
            <button class="sous-tab" data-amis-retirer="${echapper(a.pseudo)}">Retirer</button>
          </div>`).join("") : "<p class='amis-none'>Tu n'as pas encore d'ami. Envoie une demande ci-dessous !</p>"}

        <h3>➕ Ajouter un ami</h3>
        <div class="amis-row">
          <input id="amis-ajout-input" maxlength="30" placeholder="Pseudo de l'artiste (ex: ${echapper(moiP)})"
                 style="padding:10px 12px;border-radius:8px;border:1px solid #4a1a38;background:rgba(0,0,0,.2);color:inherit;flex:1;min-width:180px;">
          <button class="btn-grand" style="padding:10px 16px;" data-amis-demander>Envoyer la demande 📨</button>
        </div>

        ${envoyees.length ? `
        <h3>📤 Demandes envoyées</h3>
        ${envoyees.map(a => `
          <div class="amis-row">
            <b>${echapper(a.pseudo)}</b>
            <span class="amis-statut">En attente de réponse…</span>
            <span style="flex:1"></span>
            <button class="sous-tab" data-amis-annuler="${echapper(a.pseudo)}">Annuler</button>
          </div>`).join("")}` : ""}
      </div>`;

    // Délégation des clics
    cont.querySelectorAll("[data-amis-accepter]").forEach(b => b.onclick = () => { API.accepter(b.dataset.amisAccepter); renderVueCompte(); });
    cont.querySelectorAll("[data-amis-refuser]").forEach(b => b.onclick = () => { API.refuser(b.dataset.amisRefuser); renderVueCompte(); });
    cont.querySelectorAll("[data-amis-retirer]").forEach(b => b.onclick = () => { API.retirer(b.dataset.amisRetirer); renderVueCompte(); });
    cont.querySelectorAll("[data-amis-dm]").forEach(b => b.onclick = () => {
      // Ouvre la discussion privée sur live.html
      window.location.href = "live.html#dm=" + encodeURIComponent(b.dataset.amisDm);
    });
    cont.querySelectorAll("[data-amis-annuler]").forEach(b => b.onclick = () => {
      const env = load(ENVOY_KEY);
      delete env[lower(b.dataset.amisAnnuler)]; save(ENVOY_KEY, env);
      // Signal d'annulation retained : le destinataire vire l'entrée de sa boîte
      publier("friends/req/" + lower(b.dataset.amisAnnuler) + "/" + lower(moi()), { pseudo: moi(), annule: true, t: Date.now() }, true);
      notifier(); renderVueCompte();
    });
    const btn = cont.querySelector("[data-amis-demander]");
    const input = cont.querySelector("#amis-ajout-input");
    if (btn && input) {
      btn.onclick = () => {
        const res = API.ajouter(input.value);
        toast(res.msg);
        if (res.ok) input.value = "";
        renderVueCompte();
      };
      input.addEventListener("keydown", e => { if (e.key === "Enter") btn.click(); });
    }
  }

  API.renderVueCompte = renderVueCompte;

  // ---------- DM : stockage local + envoi ----------
  // On hook l'API envoyerDM pour garder un historique local
  const _envoyerDM = API.envoyerDM;
  API.envoyerDM = function (pseudo, texte) {
    const res = _envoyerDM(pseudo, texte);
    if (res.ok) {
      ajouterDMLocale(pseudo, texte, true);
      if (lower(conversationActive) === lower(pseudo)) renduZoneDM();
      notifier();
    }
    return res;
  };

  // Interception des DM entrants pour l'historique local :
  // on wrappe onMessage via un subscribe additionnel n'est pas possible,
  // donc on le fait dans onMessage directement (voir plus bas).

  // ---------- Démarrage ----------
  function brancherChipsLive() {
    const chips = document.getElementById("amis-live-chips");
    if (!chips) return;
    chips.addEventListener("click", e => {
      const b = e.target.closest("[data-amis-pseudo]");
      if (b) API.ouvrirDM(b.dataset.amisPseudo);
    });
    // Bouton fermer la zone DM
    const fermer = document.getElementById("amis-dm-fermer");
    if (fermer) fermer.onclick = () => API.fermerDM();
    const input = document.getElementById("amis-dm-input");
    if (input) {
      input.addEventListener("keydown", e => {
        if (e.key === "Enter") {
          const v = input.value.trim();
          if (v && conversationActive) { API.envoyerDM(conversationActive, v); input.value = ""; }
        }
      });
      const envoyer = document.getElementById("amis-dm-envoyer");
      if (envoyer) envoyer.onclick = () => {
        const v = input.value.trim();
        if (v && conversationActive) { API.envoyerDM(conversationActive, v); input.value = ""; }
      };
    }
    renderChipsLive();
    renduZoneDM();
  }

  function toutDémarrer() {
    injecterCSS();
    demarrerMQTT();
    battement();
    setInterval(battement, 40000);
    brancherChipsLive();
    setInterval(renderChipsLive, 15000);

    // Rafraîchir les vues quand l'état change
    window.addEventListener("amis-changed", () => {
      renderChipsLive();
      if (document.getElementById("onglet-contenu") && typeof ongletActif !== "undefined" && ongletActif === "amis") {
        try { renderVueCompte(); } catch {}
      }
    });

    // deep-link live.html#dm=<pseudo>
    try {
      const m = window.location.hash.match(/#dm=(.+)/);
      if (m && document.getElementById("amis-dm-zone")) {
        API.ouvrirDM(decodeURIComponent(m[1]));
      }
    } catch {}
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", toutDémarrer);
  } else {
    toutDémarrer();
  }
})();