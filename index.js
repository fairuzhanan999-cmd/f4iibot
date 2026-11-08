import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
} from "@whiskeysockets/baileys";
import pino from "pino";
import qrcode from "qrcode-terminal";
import fs from "fs";

// ==== CONFIG ====
const WARN_LIMIT = 3; // max warning sebelum kick
const WARN_FILE = "./warnings.json";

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
// Deteksi link biasa, WhatsApp invite, dan shortener umum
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
  });

  // ==== QR CODE ====
  sock.ev.on("connection.update", (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      console.log("\n📱 Scan QR ini pake WhatsApp lu:\n");
      qrcode.generate(qr, { small: true });
    }

    if (connection === "close") {
      const shouldReconnect =
        lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut;
      console.log("Koneksi putus. Reconnect:", shouldReconnect);
      if (shouldReconnect) startBot();
    } else if (connection === "open") {
      console.log("✅ Bot connected!");
    }
  });

  sock.ev.on("creds.update", saveCreds);

  // ==== MESSAGE HANDLER ====
  sock.ev.on("messages.upsert", async (m) => {
    const msg = m.messages[0];
    if (!msg.message) return;
    if (msg.key.fromMe) return;

    const groupId = msg.key.remoteJid;
    if (!groupId?.endsWith("@g.us")) return; // cuma handle grup

    const sender = msg.key.participant || msg.key.remoteJid;

    // Ambil teks dari berbagai tipe pesan
    const messageText =
      msg.message.conversation ||
      msg.message.extendedTextMessage?.text ||
      msg.message.imageMessage?.caption ||
      msg.message.videoMessage?.caption ||
      "";

    if (!containsLink(messageText)) return;

    // ==== ANTI-LINK TRIGGERED ====
    console.log(`🔗 Link detected from ${sender} in ${groupId}`);

    try {
      // Hapus pesan
      await sock.sendMessage(groupId, {
        delete: {
          remoteJid: groupId,
          fromMe: false,
          id: msg.key.id,
          participant: sender,
        },
      });

      // Kasih warning
      const warnCount = addWarning(groupId, sender);
      const mention = `@${sender.split("@")[0]}`;

      if (warnCount >= WARN_LIMIT) {
        // Kick member
        await sock.groupParticipantsUpdate(groupId, [sender], "remove");
        await sock.sendMessage(groupId, {
          text: `🚫 ${mention} telah dikeluarkan karena mengirim link ${WARN_LIMIT}x.\n\n_Anti-Link Bot_`,
          mentions: [sender],
        });
        resetWarning(groupId, sender);
      } else {
        // Warning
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

// ==== RUN ====
startBot().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
