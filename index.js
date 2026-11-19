// Anti Status Grup WhatsApp Bot (Baileys)
// Member non-admin posting "status grup" -> dihapus + warn, pelanggaran lanjut = kick
// Jalankan: node index.js  (login pairing code ke nomor bot)
// Debug tipe pesan: ubah DEBUG jadi true

const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  Browsers,
  fetchLatestBaileysVersion,
} = require('@whiskeysockets/baileys')
const pino = require('pino')
const fs = require('fs')

const MAX_WARN = 1 // 0 = langsung kick
const DATA_DIR = fs.existsSync('/data') ? '/data' : '.' // Railway Volume di /data
const PHONE_NUMBER = '18723532445' // +1 (872) 353-2445
const DEBUG = false
fs.mkdirSync(DATA_DIR, { recursive: true })
const DB = `${DATA_DIR}/warns.json`
const warns = fs.existsSync(DB) ? JSON.parse(fs.readFileSync(DB)) : {}
const save = () => fs.writeFileSync(DB, JSON.stringify(warns, null, 2))

// buka bungkus ephemeral / viewOnce / dll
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
  const layers = [message, unwrap(message)].filter(Boolean)
  return layers.some((l) =>
    Object.keys(l).some((k) => /^groupStatusMessage/i.test(k))
  )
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

  if (!sock.authState.creds.registered) {
    await new Promise((r) => setTimeout(r, 3000))
    const code = await sock.requestPairingCode(PHONE_NUMBER)
    console.log('PAIRING CODE:', code.match(/.{1,4}/g).join('-'))
  }

  sock.ev.on('connection.update', ({ connection, lastDisconnect }) => {
    if (connection === 'open') console.log('Bot anti status grup aktif ✅')
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode
      console.log('Koneksi ditutup | status:', code, '|', lastDisconnect?.error?.message)
      if (code !== DisconnectReason.loggedOut) setTimeout(start, 3000)
      else console.log('Logout. Hapus folder session lalu pairing ulang.')
    }
  })

  sock.ev.on('messages.upsert', async ({ messages }) => {
    for (const m of messages) {
      try {
        if (!m?.message || m.key.fromMe) continue

        const groupId = m.key.remoteJid
        if (!groupId?.endsWith('@g.us')) continue

        if (DEBUG) console.log('keys:', Object.keys(m.message))
        if (!isGroupStatus(m.message)) continue

        const sender = m.key.participant || m.participant
        const meta = await sock.groupMetadata(groupId)

        const norm = (j = '') => j.split(':')[0].split('@')[0]
        const admins = meta.participants.filter((p) => p.admin)
        const isAdmin = (ids) =>
          admins.some((p) => {
            const adminIds = [p.id, p.phoneNumber, p.lid].filter(Boolean).map(norm)
            return ids.filter(Boolean).map(norm).some((x) => adminIds.includes(x))
          })

        const botIsAdmin = isAdmin([sock.user.id, sock.user.lid])
        const senderIsAdmin = isAdmin([sender, m.key.participantAlt, m.key.participantPn])
        console.log(`Status grup terdeteksi | bot admin: ${botIsAdmin} | pengirim admin: ${senderIsAdmin}`)

        if (!botIsAdmin || senderIsAdmin) continue

        // hapus status grup
        console.log('PESAN STATUS GRUP:', dump(m))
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
        for (const id of innerKeyIds(m.message)) {
          if (id !== m.key.id) await tryDelete(id)
        }

        const key = `${groupId}:${sender}`
        warns[key] = (warns[key] || 0) + 1
        save()
        const tag = '@' + sender.split('@')[0]

        if (warns[key] <= MAX_WARN) {
          await sock.sendMessage(groupId, {
            text: `⚠️ ${tag}, dilarang bikin status grup di sini!\nPeringatan ${warns[key]}/${MAX_WARN}. Ulangi lagi = kick.`,
            mentions: [sender],
          })
        } else {
          await sock.sendMessage(groupId, {
            text: `🚫 ${tag} dikeluarkan karena spam status grup.`,
            mentions: [sender],
          })
          await sock.groupParticipantsUpdate(groupId, [sender], 'remove')
          delete warns[key]
          save()
        }
      } catch (e) {
        console.error('Error handler:', e?.message || e)
      }
    }
  })
}

start()
