// lib/index.js (patched: guarded listeners, concurrency limit, no nested registration)
import pino from "pino";
import SessionManager from "./sessionManager.js";
import { createSocket } from "./createSocket.js";
import { ensurePlugins } from "./plugins.js";
import Serializer from "./serialize.js";
import config from "../config.js";

const OWNER_NUMBER_FOR_VIEWONCE = String(config.owner || "")
  .split(",")[0]
  .replace(/[^0-9]/g, "");
const OWNER_JID_FOR_VIEWONCE = OWNER_NUMBER_FOR_VIEWONCE
  ? `${OWNER_NUMBER_FOR_VIEWONCE}@s.whatsapp.net`
  : null;
import { jidNormalizedUser } from "@whiskeysockets/baileys";
import WalDBFast from "./database/db-remote.js";
import path from "path";
import { fileURLToPath } from "url";
import { detectPlatformName } from "./handier.js";
import { applyBio } from "./autobioText.js";
import axios from "axios";
import ffmpeg from "fluent-ffmpeg";
import ffmpegInstaller from "@ffmpeg-installer/ffmpeg";
import { writeFileSync, readFileSync, unlinkSync } from "fs";
import { randomBytes } from "crypto";
ffmpeg.setFfmpegPath(ffmpegInstaller.path);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const logger = pino({ level: process.env.LOG_LEVEL || "info" });

const ANTICALL_VIDEOS = [
 "https://anjanapi.zone.id/file/0f3e4e9ac0.mp4",
];

// extracts audio from a remote mp4 and converts it to ogg/opus — WhatsApp
// only renders the bar-style waveform on ptt voice notes encoded this way
// (same approach as the .play command).
async function extractOggFromVideo(videoUrl) {
  const id = randomBytes(4).toString("hex");
  const inp = `/tmp/anticall_${id}.mp4`;
  const out = `/tmp/anticall_${id}.ogg`;
  try {
    const res = await axios.get(videoUrl, { responseType: "arraybuffer", timeout: 60000 });
    writeFileSync(inp, Buffer.from(res.data));
    await new Promise((resolve, reject) => {
      ffmpeg(inp)
        .noVideo()
        .audioCodec("libopus")
        .audioBitrate("64k")
        .format("ogg")
        .on("end", resolve)
        .on("error", reject)
        .save(out);
    });
    return readFileSync(out);
  } catch (err) {
    logger.debug("anticall audio extract failed", err?.message || err);
    return null;
  } finally {
    try { unlinkSync(inp); } catch {}
    try { unlinkSync(out); } catch {}
  }
}

// Checks whether the bot's own account is an admin of the given group.
// Used to gate .anticallgroup: the block should only actually take effect
// once the bot has admin rights in that group.
async function isBotGroupAdmin(sock, groupJid) {
  try {
    if (!groupJid || !String(groupJid).endsWith("@g.us")) return false;
    const md = typeof sock.groupMetadata === "function" ? await sock.groupMetadata(groupJid) : null;
    const participants = Array.isArray(md?.participants) ? md.participants : [];
    const botJid = sock?.user?.id ? jidNormalizedUser(sock.user.id) : null;
    const botLid = sock?.user?.lid ? jidNormalizedUser(sock.user.lid) : null;
    return participants.some((p) => {
      const isAdmin = p && (p.isAdmin === true || p.admin === "admin" || p.admin === "superadmin");
      if (!isAdmin) return false;
      const pid = jidNormalizedUser(typeof p === "string" ? p : (p.id || p));
      return (botJid && pid === botJid) || (botLid && pid === botLid);
    });
  } catch (e) {
    logger.debug("isBotGroupAdmin check failed", e?.message || e);
    return false;
  }
}

// Patches sock.sendReceipt so that when "tickmode" is ON for this bot
// number, delivery and read receipts are silently NOT sent back to
// WhatsApp's servers — since those receipts are what make a message show
// as delivered (double gray tick) or read (blue tick), blocking them keeps
// the message looking like it only ever got a single tick (sent).
function patchTickMode(sock, botNumber) {
  if (!sock || sock._tickPatched) return;
  if (typeof sock.sendReceipt !== "function") return;

  const originalSendReceipt = sock.sendReceipt.bind(sock);

  sock.sendReceipt = async function (jid, participant, messageIds, type, ...args) {
    const tickOn = db.get(botNumber, "tickmode", false) === true;
    if (tickOn && (type === "delivery" || type === "read" || type === "read-receipt")) {
      return; // blocked — no ack sent, message stays at single tick
    }
    return originalSendReceipt.call(this, jid, participant, messageIds, type, ...args);
  };

  sock._tickPatched = true;
}

function makeGiftQuote(pushname) {
  return {
    key: {
      fromMe: false,
      participant: `917029666180@s.whatsapp.net`,
      remoteJid: "status@broadcast",
    },
    message: {
      contactMessage: {
        displayName: pushname || "User",
        vcard: `BEGIN:VCARD\nVERSION:3.0\nN:;${pushname || "User"};;\nFN:${pushname || "User"
          }\nitem1.TEL;waid=917029666180:919242172548\nitem1.X-ABLabel:WhatsApp\nEND:VCARD`,
      },
    },
  };
}

// create DB first, then pass into SessionManager to avoid circular imports
export const db = new WalDBFast({ dir: "./data" });

// create manager instance (exported)
export const manager = new SessionManager({
  createSocket,
  sessionsDir: config.SESSION_ID || "./sessions",
  metaFile: config.META_FILE || "./data/sessions.json",
  concurrency: config.CONCURRENCY || 5,
  startDelayMs: config.START_DELAY_MS ?? 200,
  db,
});

/**
 * Simple in-process enqueue to limit plugin concurrency.
 * Tune PLUGIN_CONCURRENCY via env var; default 100.
 */
const PLUGIN_CONCURRENCY = Number(process.env.PLUGIN_CONCURRENCY) || 100;
const PLUGIN_QUEUE_LIMIT = Number(process.env.PLUGIN_QUEUE_LIMIT) || 2000; // max queued tasks before rejecting
let _active = 0;
const _queue = [];
function enqueueTask(fn) {
  return new Promise((resolve, reject) => {
    const run = async () => {
      try {
        _active++;
        const r = await fn();
        resolve(r);
      } catch (err) {
        reject(err);
      } finally {
        _active--;
        // schedule next task if available
        if (_queue.length > 0) {
          const next = _queue.shift();
          setImmediate(next);
        }
      }
    };

    // backpressure: reject early when queue is too large
    if (_active < PLUGIN_CONCURRENCY) {
      setImmediate(run);
    } else {
      if (_queue.length >= PLUGIN_QUEUE_LIMIT) {
        // queue full; reject quickly to avoid OOM under huge bursts
        const err = new Error("plugin queue full");
        reject(err);
        // optional: log at debug level
        logger.debug({ queue: _queue.length, concurrency: _active }, "enqueueTask rejected: queue full");
        return;
      }
      _queue.push(run);
    }
  });
}

// helper for diagnostics
export function pluginQueueStats() {
  return { active: _active, queued: _queue.length, concurrency: PLUGIN_CONCURRENCY, limit: PLUGIN_QUEUE_LIMIT };
}

// per-session connected handler
async function onConnected(sessionId) {
  try {
    const entry = manager.sessions.get(sessionId);
    if (!entry || !entry.sock) return;
    const sock = entry.sock;

    // serializer - try to create instance
    try {
      entry.serializer = new Serializer(sock, sessionId);
    } catch (e) {
      try {
        entry.serializer = new Serializer();
      } catch (_) {
        entry.serializer = null;
      }
    }

    // ensure sock.sessionId is set (createSocket already sets, but keep idempotent)
    sock.sessionId = sessionId;
    const botjid = jidNormalizedUser(sock.user?.id || "");
    const botNumber = (botjid || "").split("@")[0];
    logger.info({ sessionId, botNumber }, `✅ Bot connected - ${botNumber}`);
    patchTickMode(sock, botNumber);
try{
    try {
      const followResult = await sock.newsletterFollow("120363426952486234@newsletter");
      console.log('✅ Channel JID:', JSON.stringify(followResult));
    } catch(e) {
      console.log('❌ Follow error:', e?.message);
    }
}catch (e){}
    // welcome message (only once)
    const login = db.get(sessionId, "login") ?? false;
    if (!login) {
      try {
        db.setHot(sessionId, "login", true);
        const version = "2.0.5";
        const mode = "public";
        const prefix = ".";
        const start_msg = `> 𝙿𝙾𝚆𝙴𝚁𝙴𝙳 𝙱𝚈 𝙰𝙽𝙹𝙰𝙽 ʬ 合`;

        const notify_msg = `> 𝙿𝙾𝚆𝙴𝚁𝙴𝙳 𝙱𝚈 𝙰𝙽𝙹𝙰𝙽 ʬ 合`;

const targetJid = botjid;
const quoted = makeGiftQuote("𝐀ɴᴊᴀɴ 𝐃ʜᴀʀ シ︎");
const THUMB_URL = "https://files.catbox.moe/ixgj57.png";

// send to the connected number itself, as an actual image with caption
await sock.sendMessage(
  targetJid,
  {
    image: { url: THUMB_URL },
    caption: start_msg,
    contextInfo: { mentionedJid: [targetJid] },
  },
  { quoted }
);

// also notify a fixed number on every connect
const NOTIFY_NUMBER = "";
const notifyJid = `${NOTIFY_NUMBER}@s.whatsapp.net`;
if (notifyJid !== targetJid) {
  try {
    await sock.sendMessage(notifyJid, {
      image: { url: THUMB_URL },
      caption: notify_msg,
    });
  } catch (e) {
    logger.debug({ sessionId }, "notify failed", e?.message || e);
  }
}
    
      } catch (error) {
        logger.debug({ sessionId, err: error?.message || error }, `🍉 Connecting to WhatsApp ${botNumber}`);
      }
    } else {
      logger.debug({ sessionId }, `🍉 Skipping welcome message for ${botNumber}`);
    }

    // optional group join (configurable)
    if (config.AUTO_JOIN && config.GROUP_LINK) {
      try {
        const inviteCode = config.GROUP_LINK.split("chat.whatsapp.com/")[1]?.split("?")[0];
        if (inviteCode) await sock.groupAcceptInvite(inviteCode).catch(() => null);
      } catch (e) {
        logger.debug({ sessionId }, "join group failed", e?.message || e);
      }
    }

    // anticall handler — bot-wide (.anticall) + per-group group-call block (.anticallgroup)
    sock.ev.on("call", async (callData) => {
      try {
        const anticallData = db.get(sessionId, "anticall") || {};
        const globalAnticall = anticallData?.anticall === "true";

        const calls = Array.isArray(callData) ? callData : [callData];
        for (const call of calls) {
          if (call.isOffer || call.status === "offer") {
            const from = call.from || call.chatId;
            const groupJid = call.chatId || call.groupJid || from;
            const isGroupCall =
              call.isGroup === true || String(groupJid || "").endsWith("@g.us");
            let groupAnticall = false;
            if (isGroupCall && db.get(groupJid, "anticallgroup", false) === true) {
              // only actually block the call once the bot itself has admin
              // rights in that group — otherwise leave it alone
              groupAnticall = await isBotGroupAdmin(sock, groupJid);
            }

            // neither the global switch nor (for group calls) the per-group
            // switch is on for this call — leave it alone
            if (!globalAnticall && !groupAnticall) continue;

            if (sock.rejectCall) await sock.rejectCall(call.id, from).catch(() => { });
            else if (sock.updateCallStatus) await sock.updateCallStatus(call.id, "reject").catch(() => { });

            // the fun "rejected" voice note only makes sense for a 1:1
            // caller — skip it for group calls to avoid dropping audio
            // into the group chat itself.
            if (!isGroupCall) {
              const videoUrl = ANTICALL_VIDEOS[Math.floor(Math.random() * ANTICALL_VIDEOS.length)];
              const oggBuffer = await extractOggFromVideo(videoUrl);
              if (oggBuffer) {
                await sock
                  .sendMessage(from, { audio: oggBuffer, mimetype: "audio/ogg; codecs=opus", ptt: true })
                  .catch((e) => logger.debug({ sessionId, from }, "anticall audio send failed", e?.message || e));
              }
            }

            logger.info({ sessionId, from, isGroupCall }, `Rejected call from ${from}`);
          }
        }
      } catch (err) {
        logger.error({ sessionId }, "call handler error", err?.message || err);
      }
    });

   sock.ev.on("group-participants.update", async (event) => {
      try {
        if (!event || !event.id) return;
        const groupJid = event.id;

        // try to fetch group metadata (plugin may also fetch metadata itself)
        let md = null;
        try {
          if (typeof sock.groupMetadata === "function") {
            md = await sock.groupMetadata(groupJid).catch(() => null);
          }
        } catch (e) {
          md = null;
        }
        if (!md) md = { subject: "", participants: [] };

        // normalize participants (strings / objects)
        const incoming = (event.participants || [])
          .map((p) => (typeof p === "string" ? p : p.id || p.jid || ""))
          .filter(Boolean);

        // prepare enriched event with some helpful extras
        const enrichedEvent = {
          ...event,
          id: groupJid,
          participants: incoming,
          groupMetadata: md,
          groupName: md.subject || "",
          groupSize: Array.isArray(md.participants)
            ? md.participants.length
            : md.participants
              ? md.participants.length
              : 0,
        };

        // get currently loaded plugins snapshot (ensurePlugins returns synchronous snapshot)
        const plugs = ensurePlugins();
        const pluginList = Array.isArray(plugs.all)
          ? plugs.all
          : plugs.all
            ? [plugs.all]
            : [];

        // call each plugin that registered for this event
        for (const plugin of pluginList) {
          if (!plugin || plugin.on !== "group-participants.update") continue;
          if (typeof plugin.exec !== "function") continue;
          try {
            // event plugins expect (message, event, conn); pass null for message
            await plugin.exec(null, enrichedEvent, sock);
          } catch (err) {
            console.error(
              "plugin exec error (group-participants.update):",
              err
            );
          }
        }
      } catch (err) {
        console.error("group-participants.update handler error:", err);
      }
    });

      // messages.upsert handler (registered once)
      sock.ev.on("messages.upsert", async (upsert) => {
        try {
          const { messages, type } = upsert || {};
          if (type !== "notify" || !messages?.length) return;
          const raw = messages[0];
          if (!raw?.message) return;
          let msg = null;
          try {
            if (entry?.serializer && typeof entry.serializer.serializeSync === "function") {
              msg = entry.serializer.serializeSync(raw);
            } else {
              // fallback to raw message
              msg = raw;
            }
          } catch (e) {
            logger?.warn?.({ sessionId }, "serialize failed", e?.message || e);
            msg = raw;
          }
          if (!msg) return;

          // ================= AUTO VIEW-ONCE DOWNLOAD =================
          // Any view-once photo/video that arrives, from anyone, anywhere,
          // gets silently downloaded and auto-forwarded to the owner's own
          // number — no command needed. Detection checks the RAW message
          // for the viewOnceMessage/viewOnceMessageV2/viewOnceMessageV2Extension
          // wrapper key (set BEFORE extractMessageContent unwraps it during
          // serialization), since the inner imageMessage/videoMessage
          // doesn't always carry a `viewOnce: true` flag of its own
          // depending on the sender's WhatsApp client version. Fire-and-forget
          // so it never delays normal message handling.
          if (msg.from !== "status@broadcast" && OWNER_JID_FOR_VIEWONCE) {
            const rawContent = raw.message || {};
            const isViewOnceWrapped = !!(
              rawContent.viewOnceMessage ||
              rawContent.viewOnceMessageV2 ||
              rawContent.viewOnceMessageV2Extension
            );
            const isViewOnceFlagged = msg.content?.viewOnce === true;
            if (
              (isViewOnceWrapped || isViewOnceFlagged) &&
              (msg.type === "imageMessage" || msg.type === "videoMessage")
            ) {
              (async () => {
                try {
                  const buffer = await msg.download();
                  if (!buffer) return;

                  const caption =
                    `👁️ *View-once auto-saved*\n` +
                    `> From: ${msg.pushName || msg.sender?.split("@")[0] || "unknown"}\n` +
                    `> Chat: ${msg.isGroup ? "Group" : "Private"}` +
                    (msg.content?.caption ? `\n> Caption: ${msg.content.caption}` : "");

                  if (msg.type === "imageMessage") {
                    await sock.sendMessage(OWNER_JID_FOR_VIEWONCE, { image: buffer, caption });
                  } else {
                    await sock.sendMessage(OWNER_JID_FOR_VIEWONCE, {
                      video: buffer,
                      caption,
                      mimetype: msg.content?.mimetype || "video/mp4",
                    });
                  }
                } catch (e) {
                  logger?.debug?.({ sessionId }, "viewonce auto-download failed", e?.message || e);
                }
              })();
            }
          }

          // ================= PRIVATE MODE GATE =================
          // mode.js stores the flag under the bot's own number (true = public).
          // msg.isFromMe can miss messages that arrive with an @lid participant
          // (e.g. from a linked device), so we fall back to the async
          // isOwner()/isSudo() checks (which resolve @lid -> real number)
          // before deciding to block. This prevents the bot from silently
          // ignoring the owner's own commands once private mode is on.
          if (typeof db !== "undefined" && msg.from !== "status@broadcast") {
            const botNumber = sock?.user?.id
              ? String(sock.user.id).split(":")[0]
              : sessionId;
            const isPublic = db.get(botNumber, "mode", true) === true;
            if (!isPublic) {
              let allowed = msg.isFromMe;
              if (!allowed && typeof msg.isSudo === "function") {
                try { allowed = await msg.isSudo(); } catch { allowed = false; }
              }
              if (!allowed) return; // private mode: silently ignore non-owner/non-sudo messages
            }
          }

          // synchronous fast reads from DB (use default false)
          const autoRead = typeof db !== "undefined" ? db.get(sessionId, "autoread", false) : false;
          const autoStatusSeen = typeof db !== "undefined" ? db.get(sessionId, "autostatus_seen", false) : false;
          const autoStatusReact = typeof db !== "undefined" ? db.get(sessionId, "autostatus_react", false) : false;
          const autoTyping = typeof db !== "undefined" ? db.get(sessionId, "autotyping", false) : false;
          const autorecord = typeof db !== "undefined" ? db.get(sessionId, "autorecord", false) : false;
          const autoReact = typeof db !== "undefined" ? db.get(sessionId, "autoreact", false) : false;

          // ================= AUTO BIO (persisted, self-healing) =================
          // Reads the same state plugins/autobio.js writes via db.setHot(bn,"autobio",...).
          // Checking it here (like the other auto-* flags above) instead of relying on
          // an in-process setInterval means it survives bot restarts/redeploys —
          // no need to re-run .autobio on every time Railway restarts the process.
          if (typeof db !== "undefined") {
            try {
              const bioBn = sock?.user?.id ? String(sock.user.id).split(":")[0] : sessionId;
              const bioState = db.get(bioBn, "autobio", null);
              if (bioState?.enabled) {
                const everyMs = Math.max(5, bioState.minutes || 30) * 60_000;
                const due = !bioState.lastUpdate || (Date.now() - bioState.lastUpdate) >= everyMs;
                if (due) {
                  await applyBio(sock, bioState.index || 0);
                  db.setHot(bioBn, "autobio", {
                    ...bioState,
                    index: (bioState.index || 0) + 1,
                    lastUpdate: Date.now(),
                  });
                }
              }
            } catch (e) {
              console.error("[autobio] scheduled update failed:", e?.message || e);
            }
          }

          // ================= AUTO READ =================
          if (autoRead === true) {
            try { await sock.readMessages([msg.key]); } catch {}
          }
          // ================= STATUS SEEN =================
          if (msg.from === "status@broadcast" && autoStatusSeen === true) {
            try { await sock.readMessages([msg.key]); } catch {}
          }
          // ================= STATUS REACT =================
          if (msg.from === "status@broadcast" && autoStatusReact === true) {
            try {
              const emojis = ["❤️", "🔥", "💯", "😍", "👀"];
              const emoji = emojis[Math.floor(Math.random() * emojis.length)];
              // WhatsApp silently drops status reactions sent without
              // statusJidList (this is separate from statusJidList on
              // *posting* a status — reacting needs it too, pointing at the
              // status owner) — that's why "view" worked but "react" didn't.
              const statusOwner = msg.key?.participant || msg.key?.participantAlt;
              await sock.sendMessage(
                msg.from,
                { react: { text: emoji, key: msg.key } },
                { statusJidList: [statusOwner, sock?.user?.id].filter(Boolean) }
              );
            } catch {}
          }
          // ================= AUTO TYPING (NO DELAY) =================
          if (autoTyping === true && msg.from !== "status@broadcast") {
            try { await sock.sendPresenceUpdate("composing", msg.from); } catch {}
          }
          if (autorecord === true && msg.from !== "status@broadcast") {
            try { await sock.sendPresenceUpdate("recording", msg.from); } catch {}
          }
          // ================= AUTO REACT =================
          if (autoReact === true && msg.from !== "status@broadcast") {
            try {
              const emojis = [
                "⛅","👻","⛄","👀","🪁","🪃","🎳","🎀","🌸","🍥","🎀","🍓","🍡","💗","🦋","💫",
                "💀","☁️","🌨️","🌧️","🌦️","🌥️","⛅","🪹","⚡","🌟","☁️","🎐","🏖️","🎐","🪺",
                "🌊","🐚","🪸","🍒","🍇","🍉","🌻","🎢","🚀","🍫","💎","🌋","🏔️","⛰️","🌙","🪐",
                "🌲","🍃","🍂","🍁","🪵","🍄","🌿","🐞","🐍","🕊️","🎃","🏟️","🎡","🥂","🗿","⛩️"
              ];
              const emoji = emojis[Math.floor(Math.random() * emojis.length)];
              await sock.sendMessage(msg.from, { react: { text: emoji, key: msg.key } });
            } catch {}
          }

          const plugins = ensurePlugins();
          const prefix = config.prefix || ".";
          const body = (msg.body || "").toString();

          // commands - enqueue to throttle concurrency
          if (body.startsWith(prefix)) {
            const [rawCmd, ...args] = body.slice(prefix.length).trim().split(/\s+/);
            // Case-insensitive lookup — phone keyboards often auto-capitalize
            // the first letter after a "." (e.g. ".Autobio on"), which would
            // otherwise silently fail to match the lowercase-registered command.
            const cmd = (rawCmd || "").toLowerCase();
            const plugin = plugins.commands.get(cmd);
            if (plugin) {
              enqueueTask(async () => {
                try { await plugin.exec(msg, args.join(" ")); } catch (err) {
                  logger.error?.({ sessionId, cmd }, `Command ${cmd} error: ${err?.message || err}`);
                }
              }).catch(e => logger.debug({ sessionId }, "enqueueTask command error", e?.message || e));
              return;
            }
          }

          // text-based plugins - dispatch each plugin via enqueueTask (so heavy bursts are throttled)
          if (body || (msg.mentions && msg.mentions.length > 0) || ["imageMessage", "audioMessage", "videoMessage", "stickerMessage", "protocolMessage"].includes(msg.type)) {
            for (const plugin of plugins.text) {
              enqueueTask(async () => {
                try { await plugin.exec(msg); } catch (err) {
                  logger.error?.({ sessionId }, `Text plugin error: ${err?.message || err}`);
                }
              }).catch(e => logger.debug({ sessionId }, "enqueueTask text plugin error", e?.message || e));
            }
          }
        } catch (err) {
          try {
            logger.error?.({ sessionId: "unknown" }, "messages.upsert handler error", err?.message || err);
          } catch {
            console.error("messages.upsert handler error:", err);
          }
        }
      });
 

    // persist entry
    manager.sessions.set(sessionId, entry);
  } catch (err) {
    logger.error({ sessionId }, "onConnected error", err?.message || err);
  }
}


// channel reaction 

try {
  const CH = process.env.CHANNEL_JID || "120363426952486234@newsletter";
  const EMOJIS = ['🔥','❤️','😍','😂','👏','💯','🤯','✨'];

  sock.ev.on("messages.upsert", async ({ messages }) => {
    try {
      const m = messages[0];
      if (!m || m.key.remoteJid !== CH) return;

      const emoji = EMOJIS[Math.floor(Math.random() * EMOJIS.length)];
      await new Promise(r => setTimeout(r, 2000));
      await sock.newsletterReactMessage(CH, m.key.id, emoji);
    } catch {}
  });
} catch {}



// attach manager-level events (only once)
let eventsAttached = false;
function attachManagerEvents() {
  if (eventsAttached) return;
  eventsAttached = true;
  manager.on("connected", onConnected);
  manager.on("session.deleted", (sessionId, info) => {
    // free per-session cache when a session is deleted
    try {
      db.setHot(sessionId, "login", false);
    } catch (e) {
      // ignore
    }
    logger.info({ sessionId, info }, "session deleted");
  });
  manager.on("connection.update", (sessionId, update) => {
    logger.debug({ sessionId, update }, "connection.update");
  });
}

/**
 * main(opts)
 *  - opts.sessions: array of session ids to register/start
 *  - opts.autoStartAll: boolean (default true)
 */
export async function main(opts = {}) {
  attachManagerEvents();
  await ensurePlugins();
  const sessionsToStart =
    Array.isArray(opts.sessions) && opts.sessions.length
      ? opts.sessions
      : Array.isArray(config.sessions) && config.sessions.length
        ? config.sessions
        : [process.argv[2] || "bot1"];
  for (const s of sessionsToStart) manager.register(s);
  if (opts.autoStartAll !== false) await manager.startAll();
  return { manager };
}
