// ===== Données de démonstration (placeholders à remplacer par vos vraies données) =====
// role : "beatmaker" (producteurs/instrus) ou "chanteur" (voix)
// type : "pro" ou "amateur" — points = score du classement
// youtube (optionnel) : ID d'une vidéo YouTube (ex. "dQw4w9WgXcQ") pour afficher
//   la vidéo exacte dans la fiche artiste. Si absent, une recherche YouTube intégrée
//   sur le nom de l'artiste est utilisée (ex. : { ..., youtube: "9bZkp7q1rfo" })

const artistes = [
  // --- Beatmakers PRO ---
  { nom: "DJ Saphir",        type: "pro",     role: "beatmaker", genre: "Électro",   followers: "1,5M", ecoutes: "15,9M", points: 8740, emoji: "💎" , youtube: "9bZkp7q1rfo" },
  { nom: "Prod'Official",    type: "pro",     role: "beatmaker", genre: "Hip-Hop",   followers: "890K", ecoutes: "7,2M",  points: 7350, emoji: "🎛️" },
  { nom: "Bass Master",      type: "pro",     role: "beatmaker", genre: "Dubstep",   followers: "640K", ecoutes: "5,1M",  points: 6420, emoji: "🔊" },
  { nom: "Studio Velvet",    type: "pro",     role: "beatmaker", genre: "R&B",       followers: "410K", ecoutes: "3,3M",  points: 5230, emoji: "🎹" },
  // --- Chanteurs PRO ---
  { nom: "Luna Nova",        type: "pro",     role: "chanteur",  genre: "Pop",        followers: "2,4M", ecoutes: "18,2M", points: 9850, emoji: "🌙" , youtube: "CevxZvSJLk8" },
  { nom: "Max Fury",         type: "pro",     role: "chanteur",  genre: "Rock",       followers: "1,8M", ecoutes: "12,7M", points: 9120, emoji: "🎸" , youtube: "hTWKbfoikeg" },
  { nom: "Claice",           type: "pro",     role: "chanteur",  genre: "R&B",        followers: "980K", ecoutes: "8,3M",  points: 7615, emoji: "🎤" , youtube: "fJ9rUzIMcZQ" },
  { nom: "Les Frères Sonik", type: "pro",     role: "chanteur",  genre: "Hip-Hop",    followers: "760K", ecoutes: "6,1M",  points: 6980, emoji: "🎧" },
  { nom: "SK Drill King",    type: "pro",     role: "chanteur",  genre: "Drill",      followers: "1,1M", ecoutes: "9,4M",  points: 8025, emoji: "🥶" },
  { nom: "Rap National",     type: "pro",     role: "chanteur",  genre: "Rap",        followers: "890K", ecoutes: "7,2M",  points: 7350, emoji: "🗣️" },
  { nom: "Jah Rasta Sound",  type: "pro",     role: "chanteur",  genre: "Reggae",     followers: "720K", ecoutes: "5,8M",  points: 6540, emoji: "🟢" },
  { nom: "Élise & le Vent",  type: "pro",     role: "chanteur",  genre: "Folk",       followers: "540K", ecoutes: "4,8M",  points: 6230, emoji: "🍃" },
  // --- Beatmakers AMATEURS ---
  { nom: "Kevin Beats",       type: "amateur", role: "beatmaker", genre: "Trap",      followers: "120K", ecoutes: "1,4M", points: 4870, emoji: "🔥" },
  { nom: "Zik-O-Matic",       type: "amateur", role: "beatmaker", genre: "Électro",   followers: "64K",  ecoutes: "610K", points: 3540, emoji: "🤖" },
  { nom: "Deep Dub Zone",     type: "amateur", role: "beatmaker", genre: "Dub",       followers: "61K",  ecoutes: "520K", points: 3220, emoji: "🌊" },
  { nom: "Bassbreaker",       type: "amateur", role: "beatmaker", genre: "Dubstep",   followers: "73K",  ecoutes: "640K", points: 3410, emoji: "💣" },
  { nom: "Marion Strings",    type: "amateur", role: "beatmaker", genre: "Classique", followers: "38K",  ecoutes: "290K", points: 2150, emoji: "🎻" },
  // --- Chanteurs AMATEURS ---
  { nom: "Sarah Acoustique",  type: "amateur", role: "chanteur",  genre: "Acoustique", followers: "85K", ecoutes: "920K", points: 4120, emoji: "🎶" },
  { nom: "Nina Voix",         type: "amateur", role: "chanteur",  genre: "Pop",        followers: "52K",  ecoutes: "480K", points: 3010, emoji: "🌸" },
  { nom: "Tom des Toits",     type: "amateur", role: "chanteur",  genre: "Rap",        followers: "41K",  ecoutes: "350K", points: 2480, emoji: "🏙️" },
  { nom: "Miss Ragga",        type: "amateur", role: "chanteur",  genre: "Ragga",      followers: "95K",  ecoutes: "870K", points: 3980, emoji: "💃" },
];

// Morceaux (page d'accueil)
const morceaux = [
  { titre: "Nuit Étoilée",       artiste: "Luna Nova",        genre: "Pop",        duree: "3:24", ecoutes: "4,2M", hd: true },
  { titre: "Feu Rouge",          artiste: "Max Fury",         genre: "Rock",       duree: "4:12", ecoutes: "2,8M", hd: true },
  { titre: "Néon",               artiste: "DJ Saphir",        genre: "Électro",    duree: "5:03", ecoutes: "3,6M", hd: true },
  { titre: "Douceur",            artiste: "Claice",           genre: "R&B",        duree: "3:51", ecoutes: "1,9M", hd: false },
  { titre: "Rue 13",             artiste: "Les Frères Sonik", genre: "Hip-Hop",   duree: "2:58", ecoutes: "1,2M", hd: false },
  { titre: "Voyage",             artiste: "Élise & le Vent",  genre: "Folk",       duree: "4:44", ecoutes: "890K", hd: true },
  { titre: "Minuit Trap",        artiste: "Kevin Beats",      genre: "Trap",       duree: "2:31", ecoutes: "640K", hd: false },
  { titre: "Café le Matin",      artiste: "Sarah Acoustique", genre: "Acoustique", duree: "3:37", ecoutes: "410K", hd: false },
  { titre: "Cyber Dance",        artiste: "Zik-O-Matic",      genre: "Électro",    duree: "4:02", ecoutes: "280K", hd: true },
  { titre: "Rêves",              artiste: "Nina Voix",        genre: "Pop",        duree: "3:15", ecoutes: "220K", hd: false },
  { titre: "Bételgi",            artiste: "Tom des Toits",    genre: "Rap",        duree: "3:48", ecoutes: "150K", hd: false },
  { titre: "Adagio",             artiste: "Marion Strings",   genre: "Classique",  duree: "6:10", ecoutes: "98K",  hd: true },
  { titre: "Blok Traffic",       artiste: "SK Drill King",    genre: "Drill",      duree: "2:47", ecoutes: "3,1M", hd: true },
  { titre: "Vrai ou Faux",       artiste: "Rap National",     genre: "Rap",        duree: "3:55", ecoutes: "2,4M", hd: true },
  { titre: "Soleil Jamaica",     artiste: "Jah Rasta Sound", genre: "Reggae",     duree: "4:18", ecoutes: "1,7M", hd: false },
  { titre: "Wine Up",            artiste: "Miss Ragga",       genre: "Ragga",      duree: "3:09", ecoutes: "430K", hd: false },
  { titre: "Échos de la Bas",    artiste: "Deep Dub Zone",    genre: "Dub",        duree: "7:22", ecoutes: "210K", hd: false },
  { titre: "Wobble Nation",      artiste: "Bassbreaker",      genre: "Dubstep",    duree: "4:33", ecoutes: "380K", hd: true },
];