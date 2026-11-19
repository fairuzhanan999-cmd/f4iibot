// WhatsApp Bot (Baileys) — 3 fitur:
// 1) Anti-Link        : pesan berisi link dihapus
// 2) Anti Status Grup : status grup dari non-admin -> langsung kick
// 3) Anti Saluran     : pesan teruskan dari saluran (channel) dihapus
// Anti-Link & Anti Saluran: pelanggaran 1 = peringatan, berikutnya = kick
// Admin kebal
// Jalankan: node index.js (login pairing code ke nomor bot)

const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  Browsers,
  fetchLatestBaileysVersion,
} = require('@whiskeysockets/baileys')
const baileys = require('@whiskeysockets/baileys')
const newId = () => (baileys.generateMessageIDV2 || baileys.generateMessageID)()
const pino = require('pino')
const fs = require('fs')

const MAX_WARN = 1 // jumlah peringatan sebelum kick (0 = langsung kick)
const DATA_DIR = fs.existsSync('/data') ? '/data' : '.' // Railway Volume di /data
const PHONE_NUMBER = '18723532445' // +1 (872) 353-2445
const DEBUG = false
fs.mkdirSync(DATA_DIR, { recursive: true })
const DB = `${DATA_DIR}/warns.json`
const warns = fs.existsSync(DB) ? JSON.parse(fs.readFileSync(DB)) : {}
const save = () => fs.writeFileSync(DB, JSON.stringify(warns, null, 2))

const LINK_REGEX =
  /(https?:\/\/|www\.)\S+|chat\.whatsapp\.com\/\S+|wa\.me\/\S+|\b[a-z0-9-]+\.(com|net|org|id|io|xyz|me|link|gg|co|site|online)\b/i

// ---------- helper ----------
function unwrap(msg) {
  let x = msg
  for (let i = 0; i < 5 && x; i++) {
    const inner =
      x.ephemeralMessage?.message ||
      x.viewOnceMessage?.message ||
      x.viewOnceMessageV2?.message ||
      x.documentWithCaptionMessage?.message ||
      x.editedMessage?.message
    if (!inner) break
    x = inner
  }
  return x
}

// deteksi pesan status grup (groupStatusMessage / groupStatusMessageV2)
function isGroupStatus(message) {
  return [message, unwrap(message)]
    .filter(Boolean)
    .some((l) => Object.keys(l).some((k) => /^groupStatusMessage/i.test(k)))
}

// deteksi pesan yang diteruskan dari saluran (channel/newsletter)
// (reply/quote diabaikan biar ga salah deteksi)
function isFromChannel(message) {
  const walk = (o, d = 0) => {
    if (!o || typeof o !== 'object' || d > 10) return false
    if (o.forwardedNewsletterMessageInfo) return true
    for (const [k, v] of Object.entries(o)) {
      if (k === 'quotedMessage') continue
      if (walk(v, d + 1)) return true
    }
    return false
  }
  return walk(message)
}

// nama pembungkus status grup (groupStatusMessage / groupStatusMessageV2)
function wrapperName(message) {
  for (const l of [message, unwrap(message)]) {
    const k = l && Object.keys(l).find((x) => /^groupStatusMessage/i.test(x))
    if (k) return k
  }
  return 'groupStatusMessageV2'
}

// dump struktur pesan (tanpa data biner) buat debugging
function dump(obj) {
  return JSON.stringify(
    obj,
    (k, v) => {
      if (v && v.type === 'Buffer') return '[bin]'
      if (v instanceof Uint8Array) return '[bin]'
      if (typeof v === 'string' && v.length > 80) return v.slice(0, 80) + '...'
      return v
    },
    1
  )
}

// cari id pesan di dalam bungkus status grup (selain id pesan luar)
function innerKeyIds(message) {
  const ids = new Set()
  const wrapper = Object.entries(unwrap(message) || message).find(([k]) =>
    /^groupStatusMessage/i.test(k)
  )?.[1]
  const walk = (o, d = 0) => {
    if (!o || typeof o !== 'object' || d > 8) return
    if (o.key?.id) ids.add(o.key.id)
    for (const v of Object.values(o)) walk(v, d + 1)
  }
  walk(wrapper)
  return [...ids]
}

async function start() {
  const { state, saveCreds } = await useMultiFileAuthState(`${DATA_DIR}/session`)
  const { version } = await fetchLatestBaileysVersion()
  const sock = makeWASocket({
    version,
    auth: state,
    browser: Browsers.ubuntu('Chrome'),
    logger: pino({ level: 'silent' }),
  })

  sock.ev.on('creds.update', saveCreds)

  // Login pakai pairing code (tanpa QR)
  if (!sock.authState.creds.registered) {
    await new Promise((r) => setTimeout(r, 3000))
    const code = await sock.requestPairingCode(PHONE_NUMBER)
    console.log('PAIRING CODE:', code.match(/.{1,4}/g).join('-'))
  }

  sock.ev.on('connection.update', ({ connection, lastDisconnect }) => {
    if (connection === 'open') console.log('Bot aktif ✅ (anti-link + anti status grup + anti saluran)')
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode
      console.log('Koneksi ditutup | status:', code, '|', lastDisconnect?.error?.message)
      if (code !== DisconnectReason.loggedOut) setTimeout(start, 3000)
      else console.log('Logout. Hapus folder session lalu pairing ulang.')
    }
  })

  // hapus pesan + warn/kick (dipakai kedua fitur)
  async function punish({ groupId, m, sender, type, warnText, kickText }) {
    if (type === 'status') {
      if (DEBUG) console.log('PESAN STATUS GRUP:', dump(m))
      const tryDelete = async (id) => {
        try {
          const res = await sock.sendMessage(groupId, {
            delete: { remoteJid: groupId, fromMe: false, id, participant: m.key.participant },
          })
          console.log('delete dicoba | id:', id, '| hasil id:', res?.key?.id)
        } catch (e) {
          console.error('delete gagal | id:', id, '|', e?.message || e)
        }
      }
      await tryDelete(m.key.id)

      // revoke versi status grup: revoke dibungkus pembungkus yang sama kayak statusnya
      try {
        const id = newId()
        await sock.relayMessage(
          groupId,
          {
            [wrapperName(m.message)]: {
              message: {
                protocolMessage: {
                  key: { remoteJid: groupId, fromMe: false, id: m.key.id, participant: m.key.participant },
                  type: 0, // REVOKE
                },
              },
            },
          },
          { messageId: id, additionalAttributes: { edit: '8' } } // 8 = admin revoke
        )
        console.log('revoke status grup dikirim | wrapper:', wrapperName(m.message), '| id:', id)
      } catch (e) {
        console.error('revoke status grup gagal |', e?.message || e)
      }
      for (const id of innerKeyIds(m.message)) if (id !== m.key.id) await tryDelete(id)
    } else {
      await sock.sendMessage(groupId, { delete: m.key })
    }

    const key = `${type}:${groupId}:${sender}`
    warns[key] = (warns[key] || 0) + 1
    save()
    const tag = '@' + sender.split('@')[0]

    const maxWarn = type === 'status' ? 0 : MAX_WARN // status grup = langsung kick
    if (warns[key] <= maxWarn) {
      await sock.sendMessage(groupId, {
        text: warnText(tag, warns[key]),
        mentions: [sender],
      })
    } else {
      await sock.sendMessage(groupId, { text: kickText(tag), mentions: [sender] })
      await sock.groupParticipantsUpdate(groupId, [sender], 'remove')
      delete warns[key]
      save()
    }
  }

  sock.ev.on('messages.upsert', async ({ messages }) => {
    for (const m of messages) {
      try {
        if (!m?.message || m.key.fromMe) continue

        const groupId = m.key.remoteJid
        if (!groupId?.endsWith('@g.us')) continue

        if (DEBUG) console.log('keys:', Object.keys(m.message))

        const msg = m.message
        const text =
          msg.conversation ||
          msg.extendedTextMessage?.text ||
          msg.imageMessage?.caption ||
          msg.videoMessage?.caption ||
          ''

        const isStatus = isGroupStatus(msg)
        const isChannel = !isStatus && isFromChannel(msg)
        const isLink = !isStatus && !isChannel && LINK_REGEX.test(text)
        if (!isStatus && !isChannel && !isLink) continue

        const sender = m.key.participant || m.participant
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
        console.log(
          `${isStatus ? 'Status grup' : isChannel ? 'Teruskan saluran' : 'Link'} terdeteksi | bot admin: ${botIsAdmin} | pengirim admin: ${senderIsAdmin}`
        )

        // Bot harus admin, dan admin lain dibebaskan
        if (!botIsAdmin || senderIsAdmin) continue

        if (isStatus) {
          await punish({
            groupId, m, sender, type: 'status',
            warnText: () => '',
            kickText: (tag) => `🚫 ${tag} dikeluarkan karena bikin status grup (dilarang di grup ini).`,
          })
        } else if (isChannel) {
          await punish({
            groupId, m, sender, type: 'saluran',
            warnText: (tag, n) =>
              `⚠️ ${tag}, dilarang teruskan pesan saluran ke grup ini!\nPeringatan ${n}/${MAX_WARN}. Pelanggaran berikutnya akan di-kick.`,
            kickText: (tag) => `🚫 ${tag} dikeluarkan karena meneruskan pesan saluran berulang kali.`,
          })
        } else {
          await punish({
            groupId, m, sender, type: 'link',
            warnText: (tag, n) =>
              `⚠️ ${tag}, dilarang kirim link di grup ini!\nPeringatan ${n}/${MAX_WARN}. Pelanggaran berikutnya akan di-kick.`,
            kickText: (tag) => `🚫 ${tag} dikeluarkan karena mengirim link berulang kali.`,
          })
        }
      } catch (e) {
        console.error('Error handler:', e?.message || e)
      }
    }
  })
}

start()
