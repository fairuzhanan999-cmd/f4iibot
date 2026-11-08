// Anti-Link WhatsApp Bot (Baileys)
// Pelanggaran 1 = peringatan, pelanggaran 2 = kick
// Install: npm i @whiskeysockets/baileys pino qrcode-terminal
// Jalankan: node index.js (scan QR di terminal)

const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
} = require('@whiskeysockets/baileys')
const pino = require('pino')
const fs = require('fs')

const MAX_WARN = 1 // jumlah peringatan sebelum kick
const DATA_DIR = process.env.DATA_DIR || '.' // di Railway: /data (Volume)
const PHONE_NUMBER = (process.env.PHONE_NUMBER || '').replace(/\D/g, '')
fs.mkdirSync(DATA_DIR, { recursive: true })
const DB = `${DATA_DIR}/warns.json`
const warns = fs.existsSync(DB) ? JSON.parse(fs.readFileSync(DB)) : {}
const save = () => fs.writeFileSync(DB, JSON.stringify(warns, null, 2))

const LINK_REGEX =
  /(https?:\/\/|www\.)\S+|chat\.whatsapp\.com\/\S+|wa\.me\/\S+|\b[a-z0-9-]+\.(com|net|org|id|io|xyz|me|link|gg|co|site|online)\b/i

async function start() {
  const { state, saveCreds } = await useMultiFileAuthState(`${DATA_DIR}/session`)
  const sock = makeWASocket({ auth: state, logger: pino({ level: 'silent' }) })

  sock.ev.on('creds.update', saveCreds)

  // Login pakai pairing code (tanpa QR)
  if (!sock.authState.creds.registered) {
    if (!PHONE_NUMBER) {
      console.error('Set env PHONE_NUMBER dulu (contoh 6281234567890)')
      process.exit(1)
    }
    await new Promise((r) => setTimeout(r, 3000))
    const code = await sock.requestPairingCode(PHONE_NUMBER)
    console.log('PAIRING CODE:', code.match(/.{1,4}/g).join('-'))
  }

  sock.ev.on('connection.update', ({ connection, lastDisconnect }) => {
    if (connection === 'open') console.log('Bot aktif ✅')
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode
      if (code !== DisconnectReason.loggedOut) start()
      else console.log('Logout. Hapus folder session lalu scan ulang.')
    }
  })

  sock.ev.on('messages.upsert', async ({ messages }) => {
    const m = messages[0]
    if (!m?.message || m.key.fromMe) return

    const groupId = m.key.remoteJid
    if (!groupId.endsWith('@g.us')) return

    const msg = m.message
    const text =
      msg.conversation ||
      msg.extendedTextMessage?.text ||
      msg.imageMessage?.caption ||
      msg.videoMessage?.caption ||
      ''
    if (!LINK_REGEX.test(text)) return

    const sender = m.key.participant
    const meta = await sock.groupMetadata(groupId)

    // Cocokkan ID lewat nomor/LID supaya aman di grup format baru
    const norm = (j = '') => j.split(':')[0].split('@')[0]
    const admins = meta.participants.filter((p) => p.admin)
    const isAdmin = (ids) =>
      admins.some((p) => {
        const adminIds = [p.id, p.phoneNumber, p.lid].filter(Boolean).map(norm)
        return ids.filter(Boolean).map(norm).some((x) => adminIds.includes(x))
      })

    const botIsAdmin = isAdmin([sock.user.id, sock.user.lid])
    const senderIsAdmin = isAdmin([sender, m.key.participantAlt, m.key.participantPn])
    console.log(`Link terdeteksi | bot admin: ${botIsAdmin} | pengirim admin: ${senderIsAdmin}`)

    // Bot harus admin, dan admin lain dibebaskan
    if (!botIsAdmin) return
    if (senderIsAdmin) return

    // Hapus pesan berisi link
    await sock.sendMessage(groupId, { delete: m.key })

    const key = `${groupId}:${sender}`
    warns[key] = (warns[key] || 0) + 1
    save()

    const tag = '@' + sender.split('@')[0]

    if (warns[key] <= MAX_WARN) {
      await sock.sendMessage(groupId, {
        text: `⚠️ ${tag}, dilarang kirim link di grup ini!\nPeringatan ${warns[key]}/${MAX_WARN}. Pelanggaran berikutnya akan di-kick.`,
        mentions: [sender],
      })
    } else {
      await sock.sendMessage(groupId, {
        text: `🚫 ${tag} dikeluarkan karena mengirim link berulang kali.`,
        mentions: [sender],
      })
      await sock.groupParticipantsUpdate(groupId, [sender], 'remove')
      delete warns[key]
      save()
    }
  })
}

start()
