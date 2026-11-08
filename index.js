import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  Browsers,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import fs from 'node:fs';

// ================= CONFIG =================
const PHONE_NUMBER = '6283155656347';
// Custom pairing code: tepat 8 karakter A-Z/0-9. Kosongkan env untuk kode acak dari WhatsApp.
const CUSTOM_PAIRING = (process.env.PAIRING_CODE || 'RAILWAY').toUpperCase();
const AUTH_DIR = process.env.AUTH_DIR || 'auth_info'; // di Railway: mount volume lalu set AUTH_DIR=/data/auth_info
const MAX_WARNINGS = 3;
const LINK_REGEX = /(https?:\/\/|www\.)[^\s]+|\b[a-z0-9-]+\.(com|net|org|id|io|me|xyz|info|co|link|site|online|top|club|ly|gg)\b(\/[^\s]*)?|chat\.whatsapp\.com\/[A-Za-z0-9]+/i;
// Status code yang berarti sesi rusak / tidak valid -> hapus auth_info
const CLEAR_AUTH_CODES = new Set([
  DisconnectReason.loggedOut,        // 401
  DisconnectReason.badSession,       // 500
  DisconnectReason.forbidden,        // 403
  DisconnectReason.multideviceMismatch, // 411
]);

const logger = pino({ level: 'silent' });
const log = (step, msg) => console.log(`[${new Date().toISOString()}] [${step}] ${msg}`);

const warnings = new Map(); // `${group}:${user}` -> count
let reconnectAttempts = 0;
let reconnectTimer = null;
let starting = false;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function clearAuth() {
  try {
    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    fs.mkdirSync(AUTH_DIR, { recursive: true });
    log('AUTH', `Isi ${AUTH_DIR} sekarang: ${fs.readdirSync(AUTH_DIR).length} file`);
    log('AUTH', `Folder ${AUTH_DIR} dihapus (state di-reset)`);
  } catch (e) {
    log('AUTH', `Gagal hapus ${AUTH_DIR}: ${e.message}`);
  }
}

// Hapus sesi lama sebelum pairing: belum terdaftar, atau terdaftar untuk nomor lain.
function resetStaleAuth() {
  if (!fs.existsSync(AUTH_DIR) || fs.readdirSync(AUTH_DIR).length === 0) {
    log('AUTH', `${AUTH_DIR} kosong, mulai bersih`);
    return;
  }
  let creds = null;
  try { creds = JSON.parse(fs.readFileSync(`${AUTH_DIR}/creds.json`, 'utf8')); } catch {}
  const meNumber = creds?.me?.id?.split(':')[0]?.split('@')[0];
  if (!creds || (!creds.registered && !creds.me)) {
    log('AUTH', 'Sesi lama belum terdaftar, dihapus sebelum pairing baru');
    clearAuth();
  } else if (meNumber && meNumber !== PHONE_NUMBER) {
    log('AUTH', `Sesi milik nomor lain (${meNumber}), dihapus`);
    clearAuth();
  } else {
    log('AUTH', `Sesi valid untuk ${meNumber || PHONE_NUMBER}, dipakai ulang`);
  }
}

function scheduleReconnect(reason) {
  if (reconnectTimer) return;
  reconnectAttempts++;
  const delay = Math.min(5000 * 2 ** Math.min(reconnectAttempts - 1, 5), 120000);
  log('RECONNECT', `${reason}. Percobaan #${reconnectAttempts}, tunggu ${delay / 1000}s`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    startBot().catch(onStartError);
  }, delay);
}

function onStartError(e) {
  log('ERROR', `startBot gagal: ${e?.stack || e}`);
  scheduleReconnect('Error saat start');
}

async function startBot() {
  if (starting) return;
  starting = true;
  try {
    resetStaleAuth();
    log('LOAD', `Memuat auth state dari ${AUTH_DIR}`);
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

    log('LOAD', 'Mengambil versi WhatsApp Web terbaru');
    let version;
    try {
      ({ version } = await fetchLatestBaileysVersion());
      log('LOAD', `Versi WA: ${version.join('.')}`);
    } catch (e) {
      log('LOAD', `Gagal fetch versi (${e.message}), pakai default Baileys`);
    }

    log('CONNECTING', 'Membuat socket...');
    const sock = makeWASocket({
      ...(version ? { version } : {}),
      logger,
      printQRInTerminal: false,
      browser: Browsers.ubuntu('Chrome'), // wajib browser valid agar pairing code diterima
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, logger),
      },
      markOnlineOnConnect: false,
      syncFullHistory: false,
    });

    sock.ev.on('creds.update', saveCreds);

    let pairingRequested = false;

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;
      if (connection) log('CONNECTION', `status: ${connection}`);

      // 'qr' dikirim server ketika handshake siap & belum terdaftar => saat yang tepat minta pairing code
      if (qr && !sock.authState.creds.registered && !pairingRequested) {
        pairingRequested = true;
        try {
          log('PAIRING', `Meminta pairing code untuk ${PHONE_NUMBER}...`);
          const code = CUSTOM_PAIRING.length === 8
            ? await sock.requestPairingCode(PHONE_NUMBER, CUSTOM_PAIRING)
            : await sock.requestPairingCode(PHONE_NUMBER);
          const pretty = code?.match(/.{1,4}/g)?.join('-') || code;
          log('PAIRING', `KODE PAIRING: ${pretty}`);
          log('PAIRING', 'WhatsApp > Perangkat tertaut > Tautkan perangkat > Tautkan dengan nomor telepon. Masukkan kode dalam ~60 detik.');
        } catch (e) {
          pairingRequested = false;
          log('PAIRING', `Gagal minta kode: ${e.message}`);
          try { sock.end(e); } catch {}
        }
      }

      if (connection === 'open') {
        reconnectAttempts = 0;
        log('SUCCESS', `Terhubung sebagai ${sock.user?.id}`);
      }

      if (connection === 'close') {
        const code = lastDisconnect?.error?.output?.statusCode;
        const msg = lastDisconnect?.error?.message;
        log('CLOSE', `code=${code} msg=${msg}`);
        try { sock.ev.removeAllListeners(); } catch {}
        starting = false;

        if (CLEAR_AUTH_CODES.has(code)) {
          clearAuth();
          reconnectAttempts = 0;
          return scheduleReconnect(`Sesi tidak valid (code ${code}), auth dibersihkan`);
        }
        if (!sock.authState.creds.registered && !sock.authState.creds.me && pairingRequested) {
          // pairing gagal / kedaluwarsa: bersihkan state setengah jadi
          clearAuth();
        }
        scheduleReconnect(`Koneksi tertutup (code ${code})`);
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;
      for (const m of messages) {
        try { await handleAntiLink(sock, m); } catch (e) { log('ANTILINK', `Error: ${e.message}`); }
      }
    });
  } finally {
    starting = false;
  }
}

function getText(m) {
  const c = m.message;
  if (!c) return '';
  return (
    c.conversation ||
    c.extendedTextMessage?.text ||
    c.imageMessage?.caption ||
    c.videoMessage?.caption ||
    c.documentMessage?.caption ||
    ''
  );
}

async function handleAntiLink(sock, m) {
  const jid = m.key.remoteJid;
  if (!jid?.endsWith('@g.us') || m.key.fromMe) return;
  const text = getText(m);
  if (!text || !LINK_REGEX.test(text)) return;

  const sender = m.key.participant || m.participant;
  if (!sender) return;

  const meta = await sock.groupMetadata(jid);
  const isAdmin = (id) => meta.participants.some((p) => p.id === id && p.admin);
  if (isAdmin(sender)) return; // admin boleh kirim link

  const botId = sock.user.id.replace(/:\d+@/, '@');
  const botIsAdmin = meta.participants.some((p) => p.id.replace(/:\d+@/, '@') === botId && p.admin);
  if (!botIsAdmin) {
    log('ANTILINK', `Link terdeteksi di ${meta.subject} tapi bot bukan admin`);
    return;
  }

  await sock.sendMessage(jid, { delete: m.key });
  const key = `${jid}:${sender}`;
  const count = (warnings.get(key) || 0) + 1;
  warnings.set(key, count);
  log('ANTILINK', `Link dihapus dari ${sender} (${count}/${MAX_WARNINGS})`);

  if (count >= MAX_WARNINGS) {
    await sock.sendMessage(jid, {
      text: `@${sender.split('@')[0]} dikeluarkan karena mengirim link ${MAX_WARNINGS}x.`,
      mentions: [sender],
    });
    await sock.groupParticipantsUpdate(jid, [sender], 'remove');
    warnings.delete(key);
    log('ANTILINK', `${sender} di-kick`);
  } else {
    await sock.sendMessage(jid, {
      text: `@${sender.split('@')[0]} dilarang kirim link! Peringatan ${count}/${MAX_WARNINGS}.`,
      mentions: [sender],
    });
  }
}

// Jangan crash karena error tak tertangani
process.on('unhandledRejection', (e) => log('UNHANDLED', `rejection: ${e?.stack || e}`));
process.on('uncaughtException', (e) => log('UNCAUGHT', `exception: ${e?.stack || e}`));
for (const s of ['SIGTERM', 'SIGINT']) {
  process.on(s, () => { log('SHUTDOWN', `${s} diterima, keluar`); process.exit(0); });
}

log('LOAD', 'Bot start');
startBot().catch(onStartError);
