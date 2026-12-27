// lib/sudoStore.js
// Lightweight sync JSON-file store for dynamic sudo numbers.
// Kept separate from db-remote.js / client.js to avoid circular imports with serialize.js.
import fs from "fs";
import path from "path";

const DATA_DIR = path.join(process.cwd(), "data");
const SUDO_FILE = path.join(DATA_DIR, "sudo.json");

function ensureFile() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    if (!fs.existsSync(SUDO_FILE)) fs.writeFileSync(SUDO_FILE, "[]");
  } catch (e) {
    console.error("[sudoStore] ensureFile error:", e?.message || e);
  }
}

function normalizeNumber(num) {
  return String(num || "").replace(/[^0-9]/g, "");
}

// In-memory cache — avoids hitting disk on every message. isSudoNumber() is
// called several times per incoming message (once per candidate jid), so a
// synchronous file read here was a real hot-path bottleneck. The file is
// only read once (lazily, on first use); after that we serve from cache and
// keep it in sync on every write.
let _cache = null;

function loadFromDisk() {
  try {
    ensureFile();
    const raw = fs.readFileSync(SUDO_FILE, "utf8");
    const arr = JSON.parse(raw || "[]");
    return Array.isArray(arr) ? arr : [];
  } catch (e) {
    console.error("[sudoStore] load error:", e?.message || e);
    return [];
  }
}

export function getSudoNumbers() {
  if (_cache === null) _cache = loadFromDisk();
  return _cache;
}

export function addSudo(num) {
  const number = normalizeNumber(num);
  if (!number) return { ok: false, reason: "invalid_number" };
  const list = getSudoNumbers();
  if (list.includes(number)) return { ok: false, reason: "already_exists", list };
  list.push(number);
  try {
    ensureFile();
    fs.writeFileSync(SUDO_FILE, JSON.stringify(list, null, 2));
    _cache = list;
    return { ok: true, list };
  } catch (e) {
    console.error("[sudoStore] addSudo error:", e?.message || e);
    return { ok: false, reason: "write_failed" };
  }
}

export function delSudo(num) {
  const number = normalizeNumber(num);
  if (!number) return { ok: false, reason: "invalid_number" };
  const list = getSudoNumbers();
  if (!list.includes(number)) return { ok: false, reason: "not_found", list };
  const updated = list.filter((n) => n !== number);
  try {
    ensureFile();
    fs.writeFileSync(SUDO_FILE, JSON.stringify(updated, null, 2));
    _cache = updated;
    return { ok: true, list: updated };
  } catch (e) {
    console.error("[sudoStore] delSudo error:", e?.message || e);
    return { ok: false, reason: "write_failed" };
  }
}

export function isSudoNumber(jid) {
  if (!jid) return false;
  const num = String(jid).split("@")[0].split(":")[0].replace(/[^0-9]/g, "");
  if (!num) return false;
  return getSudoNumbers().includes(num);
}
