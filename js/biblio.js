// ===== Bibliothèque MonTube — stockage des titres uploadés =====
// Double stockage :
//  1) IndexedDB (navigateur) → toujours dispo, lecteur intégré
//  2) Dossier /uploads sur le serveur (Chrome/Edge) → titre vraiment EN LIGNE

const DB_NAME = "montube_db";

let _dbPromise = null;
function openDB() {
  if (_dbPromise) return _dbPromise;
  _dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = e => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains("tracks")) db.createObjectStore("tracks", { keyPath: "id", autoIncrement: true });
      if (!db.objectStoreNames.contains("handles")) db.createObjectStore("handles");
    };
    req.onsuccess = e => resolve(e.target.result);
    req.onerror = e => reject(e.target.error);
  });
  return _dbPromise;
}

async function idbPut(store, val) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, "readwrite");
    tx.objectStore(store).put(val);
    tx.oncomplete = () => resolve();
    tx.onerror = e => reject(e.target.error);
  });
}
async function idbGetAll(store) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const req = db.transaction(store).objectStore(store).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = e => reject(e.target.error);
  });
}
async function idbGet(store, key) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const req = db.transaction(store).objectStore(store).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = e => reject(e.target.error);
  });
}
async function idbDel(store, key) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, "readwrite");
    tx.objectStore(store).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = e => reject(e.target.error);
  });
}

// ===== Écriture du fichier dans le dossier /uploads du serveur =====
// (Chrome / Edge uniquement — autres navigateurs : IndexedDB seulement)
let _dirHandle = null;
let _dirReady = false;

async function getDirHandle() {
  if (_dirHandle) return _dirHandle;
  const stocke = await idbGet("handles", "uploads");
  if (stocke) _dirHandle = stocke;
  return _dirHandle;
}

async function demanderDossier() {
  // Demande à l'utilisateur de choisir le dossier "uploads" du site (1 seule fois)
  _dirHandle = await window.showDirectoryPicker({ id: "montube-uploads", mode: "readwrite" });
  await idbPut("handles", _dirHandle, "uploads");
  _dirReady = true;
}

async function ecrireSurServeur(blob, nomFichier) {
  if (!("showDirectoryPicker" in window)) return null; // navigateur sans support
  try {
    let handle = await getDirHandle();
    if (!handle) { await demanderDossier(); handle = _dirHandle; }
    let perm = await handle.queryPermission({ mode: "readwrite" });
    if (perm !== "granted") {
      perm = await handle.requestPermission({ mode: "readwrite" });
      if (perm !== "granted") return null;
    }
    const fh = await handle.getFileHandle(nomFichier, { create: true });
    const w = await fh.createWritable();
    await w.write(blob);
    await w.close();
    return "/uploads/" + nomFichier;
  } catch (err) {
    console.warn("Écriture serveur impossible :", err);
    return null;
  }
}

// ===== Titres =====
function nettoyerNom(titre) {
  return titre.toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50) || "titre";
}

async function publierTitre({ titre, genre, blob, mime, pseudo, email }) {
  const ext = (mime.split("/")[1] || "bin").split(";")[0];
  const nomFichier = nettoyerNom(titre) + "-" + Date.now() + "." + ext;
  const estVideo = mime.startsWith("video");

  // 1) Tentative d'écriture sur le serveur (Chrome/Edge)
  const urlServeur = await ecrireSurServeur(blob, nomFichier);

  // 2) Copie de secours dans IndexedDB (toujours disponible)
  const id = await new Promise((resolve, reject) => {
    openDB().then(db => {
      const tx = db.transaction("tracks", "readwrite");
      const req = tx.objectStore("tracks").add({
        titre, genre, pseudo, email,
        type: estVideo ? "video" : "audio",
        mime, nomFichier,
        urlServeur,                      // "/uploads/..." ou null
        blob,                             // copie de secours
        date: Date.now(),
      });
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = e => reject(e.target.error);
    });
  });
  return id;
}

async function listerTitres() {
  const tracks = await idbGetAll("tracks");
  return tracks.sort((a, b) => b.date - a.date);
}

async function supprimerTitre(id) {
  await idbDel("tracks", id);
}
