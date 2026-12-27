// lib/autobioText.js
// Shared helper for the autobio feature. Kept separate from plugins/autobio.js
// (which calls Module(...) as a side effect) so lib/client.js can safely
// import just the text/apply logic without touching the plugin registry.

const BRAND_TEXTS = [
  "🤖 𝙰𝙽𝙹𝙰𝙽 ʬ 合 𝚂𝙼𝙰𝚁𝚃. Fast. Reliable.",
  "⚡𝙰𝚄𝚃𝙾𝙼𝙰𝚃𝙸𝙲 𝙲𝙾𝙽𝚅𝙴𝚁𝚂𝙸𝙾𝙽.",
  "🛠️ 𝙱𝚄𝙸𝙻𝙳 𝚆𝙸𝚃𝙷 𝙰𝙽𝙹𝙰𝙽 𝙳𝙷𝙰𝚁💥",
  "🔗 𝟸𝟺/𝟽 𝙾𝙽𝙻𝙸𝙽𝙴 (𝙿𝙾𝚆𝙴𝚁𝙴𝙳 𝙱𝚈 𝙰𝙽𝙹𝙰𝙽)",
];

const BIO_TIMEZONE = process.env.AUTOBIO_TIMEZONE || "Asia/Kolkata";

function formatNow() {
  const now = new Date();
  const day = now.toLocaleDateString("en-US", { weekday: "long", timeZone: BIO_TIMEZONE });
  const date = now.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric", timeZone: BIO_TIMEZONE });
  const time = now.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hour12: true, timeZone: BIO_TIMEZONE });
  return `📅 ${day}, ${date} • ⏰ ${time}`;
}

function bioTextFor(index) {
  const brand = BRAND_TEXTS[(index || 0) % BRAND_TEXTS.length];
  return `${brand}\n${formatNow()}`;
}

// Throws instead of swallowing errors — callers decide how to report failure
// (e.g. WhatsApp rate-limits frequent About/bio changes, so this can genuinely fail).
async function applyBio(conn, index) {
  if (typeof conn?.updateProfileStatus !== "function") {
    throw new Error("এই socket-এ updateProfileStatus ফাংশন নেই (Baileys ভার্সন মিসম্যাচ হতে পারে)");
  }
  const text = bioTextFor(index);
  await conn.updateProfileStatus(text);
  return text;
}

export { BRAND_TEXTS, formatNow, bioTextFor, applyBio };
