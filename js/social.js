// ===== MonTube — Connexion sociale : Google & Facebook =====
// Le site étant 100 % statique, la connexion sociale est vérifiée côté
// navigateur via les SDK officiels (Google Identity Services / Facebook JS SDK).
// Une fois connectés, un compte MonTube est créé/réutilisé dans le localStorage.

// ⚙️ IDENTIFIANTS À REMPLIR PAR LE PROPRIÉTAIRE DU SITE :
const MONTUBE_GOOGLE_CLIENT_ID = "8891469236-rn1jeamte3ou5bjji4uajvp36ie6d62i.apps.googleusercontent.com";
const MONTUBE_FB_APP_ID = "4643777092611031"; // Identifiant de l'app Facebook MonTube

// ---------- Utilitaires ----------
function decodeJwtPayload(token) {
  try {
    let s = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    while (s.length % 4) s += "=";
    const json = decodeURIComponent(atob(s).split("").map(c => "%" + ("00" + c.charCodeAt(0).toString(16)).slice(-2)).join(""));
    return JSON.parse(json);
  } catch { return null; }
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    if (document.querySelector(`script[src="${src}"]`)) return resolve();
    const s = document.createElement("script");
    s.src = src; s.onload = resolve; s.onerror = () => reject(new Error(" chargement impossible"));
    document.head.appendChild(s);
  });
}

function socialNonConfig(fournisseur) {
  alert("La connexion " + fournisseur + " arrive très bientôt sur MonTube !\n\n(Son activation nécessite les identifiants officielles du propriétaire du site.)\n\nEn attendant, utilisez la création de compte classique (email + mot de passe).");
}

async function profilGoogleDepuisJeton(jeton) {
  // Récupère email, nom et photo directement via l'API Google (OAuth2 userinfo)
  const rep = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
    headers: { Authorization: "Bearer " + jeton },
  });
  const p = await rep.json();
  if (!p || !p.email) throw new Error("profil Google illisible : " + JSON.stringify(p));
  return { fournisseur: "Google", email: p.email, pseudo: p.name || p.email.split("@")[0], avatar: p.picture || "" };
}

// ---------- Connexion / création du compte MonTube via un fournisseur ----------
function connexionSociale(profil) {
  // profil : { fournisseur, email, pseudo, avatar }
  if (!profil || !profil.email) { alert("Connexion échouée."); return; }
  const email = profil.email.toLowerCase();
  let list = getUsers();
  let u = list.find(x => String(x.email).toLowerCase() === email);
  if (!u) {
    u = {
      pseudo: profil.pseudo || email.split("@")[0],
      email: email,
      mdp: hashMdp("social-" + profil.fournisseur + "-" + Date.now()),
      role: "chanteur", type: "amateur",
      avatar: profil.avatar || "🎧",
      fournisseur: profil.fournisseur,
      date: Date.now(),
      creeLe: Date.now(),
    };
    list.push(u);
    saveUsers(list);
  } else if (profil.avatar && !/^https?:/.test(String(u.avatar || ""))) {
    u = majUser(email, { avatar: profil.avatar });
  }
  setSession(email);
  if (typeof majHeaderAuth === "function") majHeaderAuth();
  alert("✅ Connecté via " + profil.fournisseur + " — bienvenue, " + u.pseudo + " !");
  // Redirection vers la page compte (ou retour à l'accueil)
  setTimeout(() => { location.href = location.pathname.endsWith("/compte.html") ? location.href : "compte.html"; }, 400);
}

// ---------- GOOGLE ----------
let _googleTokenClient = null;
async function connexionGoogle() {
  if (!MONTUBE_GOOGLE_CLIENT_ID) return socialNonConfig("Google");
  try {
    await loadScript("https://accounts.google.com/gsi/client");
    if (!_googleTokenClient) {
      _googleTokenClient = google.accounts.oauth2.initTokenClient({
        client_id: MONTUBE_GOOGLE_CLIENT_ID,
        scope: "openid email profile",
        callback: async (resp) => {
          try {
            console.log("[MonTube] réponse Google reçue :", resp);
            if (resp && resp.access_token) {
              const profil = await profilGoogleDepuisJeton(resp.access_token);
              return connexionSociale(profil);
            }
            if (resp && resp.id_token) {
              const p = decodeJwtPayload(resp.id_token);
              if (p) return connexionSociale({ fournisseur: "Google", email: p.email, pseudo: p.name || p.email.split("@")[0], avatar: p.picture || "" });
            }
            alert("Google n'a renvoyé aucun jeton. Clés reçues : " + Object.keys(resp || {}).join(", "));
          } catch (e) { alert("Erreur pendant la connexion Google : " + e.message); }
        },
        error_callback: (e) => {
          console.error("[MonTube] erreur Google :", e);
          alert("Google a renvoyé une erreur : " + (e && (e.type || JSON.stringify(e))));
        },
      });
    }
    _googleTokenClient.requestAccessToken();
  } catch { alert("Impossible de charger Google. Vérifiez votre connexion."); }
}

// ---------- FACEBOOK (OAuth page entière, SANS SDK JS) ----------
// Plan B : au lieu du popup FB.login (qui exige la validation du domaine JSSDK),
// on redirige la page vers la boîte de dialogue OAuth de Facebook.
// Facebook renvoie sur compte.html avec #access_token=... dans l'URL.
// Seul le champ "URIs de redirection OAuth valides" est requis — déjà configuré.
const FB_STATE_KEY = "montube_fb_state";

async function connexionFacebook() {
  if (!MONTUBE_FB_APP_ID) return socialNonConfig("Facebook");
  const redirectUri = location.origin + location.pathname.replace(/[^/]*$/, "") + "compte.html";
  // anti-CSRF : état aléatoire vérifié au retour
  const state = Math.random().toString(36).slice(2) + Date.now().toString(36);
  try { sessionStorage.setItem(FB_STATE_KEY, state); } catch {}
  const p = new URLSearchParams({
    client_id: MONTUBE_FB_APP_ID,
    redirect_uri: redirectUri,
    response_type: "token",
    scope: "public_profile,email",
    state: state,
    // rattrapage si l'app est en mode dev : fenêtre de dialogue forcée
    auth_type: "reauthenticate",
  });
  location.href = "https://www.facebook.com/v21.0/dialog/oauth?" + p.toString();
}

// Au chargement de la page : si Facebook nous a renvoyés avec un jeton, on le consomme.
async function traiterRetourFacebook() {
  if (!location.hash.includes("access_token=")) return;
  const params = new URLSearchParams(location.hash.substring(1));
  const token = params.get("access_token");
  const etat = params.get("state");
  let etatAttendu = null;
  try { etatAttendu = sessionStorage.getItem(FB_STATE_KEY); sessionStorage.removeItem(FB_STATE_KEY); } catch {}
  if (etatAttendu && etat !== etatAttendu) {
    alert("Connexion Facebook : état invalide. Réessayez.");
    history.replaceState(null, "", location.pathname + location.search);
    return;
  }
  if (!token) return;
  try {
    const p = new URLSearchParams({ fields: "id,name,email,picture.width(256).height(256)", access_token: token });
    const r = await fetch("https://graph.facebook.com/me?" + p.toString());
    const me = await r.json();
    if (!me || me.error) throw new Error(me && me.error.message);
    connexionSociale({
      fournisseur: "Facebook",
      email: me.email || ("fb-" + me.id + "@facebook.montube"),
      pseudo: me.name || "Artiste FB",
      avatar: me.picture && me.picture.data ? me.picture.data.url : "",
    });
  } catch (e) {
    alert("Connexion Facebook échouée : " + e.message);
  }
  // nettoyage de l'URL (on retire le #access_token)
  history.replaceState(null, "", location.pathname + location.search);
}
document.addEventListener("DOMContentLoaded", traiterRetourFacebook);