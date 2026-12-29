// ===== Serveur MonTube — http://localhost:8080 =====
// Sert les pages + les médias (audio/vidéo) avec streaming (permet le "seek" dans les lecteurs)
const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = 8080;
const ROOT = __dirname;
const UPLOADS = path.join(ROOT, "uploads");

// Création du dossier uploads s'il n'existe pas
if (!fs.existsSync(UPLOADS)) fs.mkdirSync(UPLOADS, { recursive: true });

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml", ".ico": "image/x-icon",
  // Audio
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg",
  ".oga": "audio/ogg", ".m4a": "audio/mp4", ".aac": "audio/aac",
  ".flac": "audio/flac", ".opus": "audio/opus", ".weba": "audio/webm",
  // Vidéo
  ".mp4": "video/mp4", ".webm": "video/webm", ".ogv": "video/ogg",
  ".mov": "video/quicktime", ".mkv": "video/x-matroska",
};

http.createServer((req, res) => {
  let urlPath = decodeURIComponent(req.url.split("?")[0]);
  if (urlPath === "/") urlPath = "/index.html";
  const filePath = path.join(ROOT, urlPath);

  // Sécurité : interdit de sortir du dossier du site
  if (!filePath.startsWith(ROOT)) { res.writeHead(403); return res.end("Interdit"); }

  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("Introuvable : " + urlPath);
    }
    const mime = MIME[path.extname(filePath).toLowerCase()] || "application/octet-stream";
    res.writeHead(200, {
      "Content-Type": mime,
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-cache",
    });
    fs.createReadStream(filePath).pipe(res); // streaming : indispensable pour audio/vidéo
  });
}).listen(PORT, () => console.log("✅ MonTube : http://localhost:" + PORT));