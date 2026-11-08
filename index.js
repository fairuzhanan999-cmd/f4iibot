import baileys from "@whiskeysockets/baileys";
const makeWASocket = baileys.default;
const { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } = baileys;

import pino from "pino";
import fs from "fs";
import path from "path";

// ==== KONFIGURASI ====
const WARN_LIMIT = 1; // <--- SEKALI KIRIM LANGSUNG KICK
// Pake folder default aja, jangan pake /data biar ga ribet
const AUTH_DIR = "./auth_info"; 
const WARN_FILE = "./warnings.json";

// GANTI NOMOR BARU LU DI SINI BOS!
const PHONE_NUMBER = "6289523032719"; 

// ==== WARNING STORAGE ====
let warnings = {};
if (fs.existsSync(WARN_FILE)) {
  try { warnings = JSON.parse(fs.readFileSync(WARN_FILE, "utf-8")); } catch { warnings = {}; }
}

function saveWarnings() { fs.writeFileSync(WARN_FILE, JSON.stringify(warnings, null, 2)); }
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
function containsLink(text) { return LINK_REGEX.test(text || ""); }

// ==== BOT START ====
async function startBot() {
  // Hapus folder auth_info kalo belom terdaftar
  if (!fs.existsSync(AUTH_DIR)) {
    fs.mkdirSync(AUTH_DIR, { recursive: true });
  }

  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: "silent" }),
    printQRInTerminal: false,
    browser: ["Android", "Chrome", "114.0.0.0"], 
    keepAliveIntervalMs: 30000,
    // Setting biar ga cepet putus pas pairing
    connectTimeoutMs: 60000,
    defaultQueryTimeoutMs: 60000,
  });

  sock.ev.on("creds.update", saveCreds);

  // ==== PAIRING LOGIC (ANTI CRASH) ====
  let isPairingRequested = false;
  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect } = update;

    // Pas status 'connecting', tunggu sebentar baru minta kode
    if (connection === "connecting" && !sock.authState.creds.registered && !isPairingRequested) {
      isPairingRequested = true;
      setTimeout(async () => {
        try {
          let code = await sock.requestPairingCode(PHONE_NUMBER);
          code = code?.match(/.{1,4}/g)?.join("-") || code;
          console.log(`\n⚠️ PAIRING CODE WA LU: ${code}\n`);
        } catch (err) {
          console.log("Gagal minta pairing code:", err.message);
          isPairingRequested = false; // Bolehin coba lagi
        }
      }, 8000); // Nunggu 8 detik
    }

    if (connection === "close") {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      console.log(`Koneksi putus (Status: ${statusCode}). Reconnect: ${shouldReconnect}`);
      
      if (shouldReconnect) {
        // Jeda 5 detik sebelum restart biar ga spam
        setTimeout(startBot, 5000);
      }
    } else if (connection === "open") {
      console.log("✅ Bot connected!");
      isPairingRequested = false;
    }
  });

  // ==== MESSAGE HANDLER ====
  sock.ev.on("messages.upsert", async (m) => {
    const msg = m.messages[0];
    if (!msg.message || msg.key.fromMe) return;

    const groupId = msg.key.remoteJid;
    if (!groupId?.endsWith("@g.us")) return;

    const sender = msg.key.participant || msg.key.remoteJid;
    const messageText = msg.message.conversation || msg.message.extendedTextMessage?.text || msg.message.imageMessage?.caption || msg.message.videoMessage?.caption || "";

    if (!containsLink(messageText)) return;

    console.log(`🔗 Link detected from ${sender} in ${groupId}`);

    try {
      const groupMetadata = await sock.groupMetadata(groupId);
      
      const botJid = sock.user.id.split(":")[0] + "@s.whatsapp.net";
      const botLid = sock.user.lid ? sock.user.lid.split(":")[0] + "@lid" : null;
      
      const isBotAdmin = groupMetadata.participants.some(p => {
        const isBot = p.id === botJid || p.id === botLid || p.jid === botJid || p.jid === botLid;
        const isAdmin = p.admin === "admin" || p.admin === "superadmin";
        return isBot && isAdmin;
      });

      if (!isBotAdmin) {
        console.log(`[ANTI-LINK] Bot bukan admin di grup ini.`);
        return; 
      }

      await sock.sendMessage(groupId, {
        delete: { remoteJid: groupId, fromMe: false, id: msg.key.id, participant: sender },
      });

      const warnCount = addWarning(groupId, sender);
      const mention = `@${sender.split("@")[0]}`;

      if (warnCount >= WARN_LIMIT) {
        await sock.groupParticipantsUpdate(groupId, [sender], "remove");
        await sock.sendMessage(groupId, {
          text: `🚫 ${mention} telah dikeluarkan karena mengirim link.\n\n_Anti-Link Bot_`,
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

// Error handling global biar ga mati total
process.on("uncaughtException", (err) => console.log("Uncaught Exception:", err));
process.on("unhandledRejection", (err) => console.log("Unhandled Rejection:", err));

startBot().catch((err) => {
  console.error("Fatal error:", err);
  setTimeout(startBot, 5000);
});
