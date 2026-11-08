import pkg from "@whiskeysockets/baileys";
const makeWASocket = pkg.default;
const { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } = pkg;

import pino from "pino";
import fs from "fs";
import path from "path";

// ==== KONFIGURASI ====
const WARN_LIMIT = 3; 
// Path volume di Railway
const AUTH_DIR = process.env.AUTH_DIR || "/data/auth_info";
const WARN_FILE = path.join(path.dirname(AUTH_DIR), "warnings.json");

// MASUKIN NOMOR LU
const PHONE_NUMBER = "18723532445"; 

// ==== WARNING STORAGE ====
let warnings = {};
if (fs.existsSync(WARN_FILE)) {
  try {
    warnings = JSON.parse(fs.readFileSync(WARN_FILE, "utf-8"));
  } catch {
    warnings = {};
  }
}

function saveWarnings() {
  fs.writeFileSync(WARN_FILE, JSON.stringify(warnings, null, 2));
}

function addWarning(groupId, userId) {
  if (!warnings[groupId]) warnings[groupId] = {};
  if (!warnings[groupId][userId]) warnings[groupId][userId] = 0;
  warnings[groupId][userId]++;
  saveWarnings();
  return warnings[groupId][userId];
}

function resetWarning(groupId, userId) {
  if (warnings[groupId] && warnings[groupId][userId]) {
    delete warnings[groupId][userId];
    saveWarnings();
  }
}

// ==== LINK DETECTOR ====
const LINK_REGEX = /(https?:\/\/|www\.|chat\.whatsapp\.com\/|bit\.ly|tinyurl\.com|cutt\.ly|s\.id|shorturl\.at|rb\.gy)/gi;

function containsLink(text) {
  if (!text) return false;
  return LINK_REGEX.test(text);
}

// ==== BOT START ====
async function startBot() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: "silent" }),
    printQRInTerminal: false,
    browser: ["Ubuntu", "Chrome", "20.0.04"],
    keepAliveIntervalMs: 30000,
  });

  sock.ev.on("creds.update", saveCreds);

  // ==== CONNECTION UPDATE & PAIRING LOGIC ====
  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect } = update;

    if (connection === "connecting" && !sock.authState.creds.registered) {
      setTimeout(async () => {
        try {
          let code = await sock.requestPairingCode(PHONE_NUMBER);
          code = code?.match(/.{1,4}/g)?.join("-") || code;
          console.log(`\n⚠️ PAIRING CODE WA LU: ${code}\n`);
        } catch (err) {
          console.log("Gagal minta pairing code:", err.message);
        }
      }, 6000); 
    }

    if (connection === "close") {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      
      console.log(`Koneksi putus (Status: ${statusCode}). Reconnect: ${shouldReconnect}`);
      
      if (shouldReconnect) {
        startBot();
      } else {
        console.log("Bot logout.");
        if (fs.existsSync(AUTH_DIR)) {
          fs.rmSync(AUTH_DIR, { recursive: true, force: true });
        }
      }
    } else if (connection === "open") {
      console.log("✅ Bot connected!");
    }
  });

  // ==== MESSAGE HANDLER ====
  sock.ev.on("messages.upsert", async (m) => {
    const msg = m.messages[0];
    if (!msg.message || msg.key.fromMe) return;

    const groupId = msg.key.remoteJid;
    if (!groupId?.endsWith("@g.us")) return;

    // Ambil ID pengirim (bisa LID atau JID biasa)
    const sender = msg.key.participant || msg.key.remoteJid;
    const messageText =
      msg.message.conversation ||
      msg.message.extendedTextMessage?.text ||
      msg.message.imageMessage?.caption ||
      msg.message.videoMessage?.caption ||
      "";

    if (!containsLink(messageText)) return;

    console.log(`🔗 Link detected from ${sender} in ${groupId}`);

    try {
      // 1. Ambil metadata grup
      const groupMetadata = await sock.groupMetadata(groupId);
      
      // 2. Cek Admin pake LID atau JID (Ini kunci fix-nya)
      const botId = sock.user.id.split(":")[0] + "@s.whatsapp.net";
      const botLid = sock.user.lid ? sock.user.lid.split(":")[0] + "@lid" : null;

      const botParticipant = groupMetadata.participants.find(p => 
        p.id === botId || p.id === botLid || p.jid === botId || p.jid === botLid
      );

      const isBotAdmin = botParticipant?.admin === "admin" || botParticipant?.admin === "superadmin";

      if (!isBotAdmin) {
        console.log(`[ANTI-LINK] Link terdeteksi di ${groupMetadata.subject}, tapi BOT BUKAN ADMIN.`);
        return; 
      }

      // 3. Hapus Pesan
      await sock.sendMessage(groupId, {
        delete: {
          remoteJid: groupId,
          fromMe: false,
          id: msg.key.id,
          participant: sender,
        },
      });

      // 4. Warning & Kick
      const warnCount = addWarning(groupId, sender);
      const mention = `@${sender.split("@")[0]}`;

      if (warnCount >= WARN_LIMIT) {
        await sock.groupParticipantsUpdate(groupId, [sender], "remove");
        await sock.sendMessage(groupId, {
          text: `🚫 ${mention} telah dikeluarkan karena mengirim link ${WARN_LIMIT}x.\n\n_Anti-Link Bot_`,
          mentions: [sender],
        });
        resetWarning(groupId, sender);
      } else {
        await sock.sendMessage(groupId, {
          text: `⚠️ ${mention} jangan kirim link di grup ini!\nWarning: ${warnCount}/${WARN_LIMIT}\n\n_Anti-Link Bot_`,
          mentions: [sender],
        });
      }
    } catch (err) {
      console.error("Gagal proses anti-link:", err.message);
    }
  });

  return sock;
}

startBot().catch((err) => {
  console.error("Fatal error:", err);
});
