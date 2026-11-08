import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
} from "@whiskeysockets/baileys";
import pino from "pino";
import fs from "fs";

// ==== KONFIGURASI ====
const WARN_LIMIT = 3; 
const WARN_FILE = "./warnings.json";
// MASUKIN NOMOR WA LU DI SINI
const PHONE_NUMBER = "18723532445"; // <--- GANTI NOMOR LU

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
  const { state, saveCreds } = await useMultiFileAuthState("./auth_info");
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: "silent" }),
    printQRInTerminal: false,
    // Tambahan biar lebih stabil di server
    browser: ["Ubuntu", "Chrome", "20.0.04"],
    keepAliveIntervalMs: 30000,
  });

  sock.ev.on("creds.update", saveCreds);

  // ==== CONNECTION UPDATE & PAIRING LOGIC ====
  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect } = update;

    // Logic buat minta Pairing Code pas koneksi nyambung tapi belum login
    if (connection === "connecting" && !sock.authState.creds.registered) {
      setTimeout(async () => {
        try {
          let code = await sock.requestPairingCode(PHONE_NUMBER);
          code = code?.match(/.{1,4}/g)?.join("-") || code;
          console.log(`\n⚠️ PAIRING CODE WA LU: ${code}\n`);
        } catch (err) {
          console.log("Gagal minta pairing code:", err.message);
        }
      }, 6000); // Nunggu 6 detik biar socket bener-bener siap
    }

    if (connection === "close") {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      
      console.log(`Koneksi putus (Status: ${statusCode}). Reconnect: ${shouldReconnect}`);
      
      if (shouldReconnect) {
        startBot();
      } else {
        console.log("Bot logout. Hapus folder auth_info dan pairing ulang.");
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
      await sock.sendMessage(groupId, {
        delete: {
          remoteJid: groupId,
          fromMe: false,
          id: msg.key.id,
          participant: sender,
        },
      });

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
      console.error("Gagal hapus/kick:", err.message);
    }
  });

  return sock;
}

startBot().catch((err) => {
  console.error("Fatal error:", err);
  // Jangan langsung exit biar Railway ga nganggep crash terus-terusan
  // process.exit(1); 
});
