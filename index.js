// WhatsApp Bot (Baileys) — 4 fitur:
// 1) Anti-Link        : pesan berisi link dihapus
// 2) Anti Status Grup : status grup dari non-admin -> langsung kick
// 3) Anti Saluran     : pesan teruskan dari saluran (channel) dihapus
// 4) Anti Kudeta      : admin korban dinaikin lagi, pelaku warn 1x lalu diturunin dari admin
// 5) Anti Mention     : tag massal (banyak orang / @semua) -> hapus + warn
// 6) Anti Spam        : kirim pesan beruntun / pesan sama berulang -> hapus + warn
// Anti-Link, Anti Saluran, Anti Mention, Anti Spam: hapus pesan + warn (tanpa kick)
// Anti Kudeta: warn 1x, berikutnya diturunin dari admin
// Admin kebal (kecuali anti kudeta)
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

const DATA_DIR = fs.existsSync('/data') ? '/data' : '.' // Railway Volume di /data
const PHONE_NUMBER = '18723532445' // +1 (872) 353-2445
const DEBUG = false
const MAX_WARN = 1 // jumlah peringatan sebelum kick (dipakai anti kudeta)
const MENTION_LIMIT = 5 // tag >= segini orang dalam 1 pesan = anti mention
const SPAM_MAX = 5 // lebih dari segini pesan ...
const SPAM_WINDOW = 8000 // ... dalam waktu segini (ms) = spam
const DUP_MAX = 3 // pesan teks yang sama segini kali dalam window = spam
const SPAM_WARN_COOLDOWN = 30000 // jeda antar warn spam (ms) biar bot ga ikut spam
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

// deteksi pesan status grup:
// 1) pembungkus groupStatusMessage / groupStatusMessageV2
// 2) penanda di contextInfo (isGroupStatus / statusAttributions GROUP_STATUS), buat status foto/video
//    (reply ke status diabaikan: yang punya stanzaId/quotedMessage tidak dihitung)
function isGroupStatus(message) {
  const layers = [message, unwrap(message)].filter(Boolean)
  if (layers.some((l) => Object.keys(l).some((k) => /^groupStatusMessage/i.test(k)))) return true

  const walk = (o, d = 0) => {
    if (!o || typeof o !== 'object' || d > 10) return false
    const isReply = !!(o.stanzaId || o.quotedMessage)
    if (!isReply) {
      if (o.isGroupStatus === true) return true
      if (
        Array.isArray(o.statusAttributions) &&
        o.statusAttributions.some((a) => a?.type === 'GROUP_STATUS' || a?.groupStatus)
      )
        return true
    }
    for (const [k, v] of Object.entries(o)) {
      if (k === 'quotedMessage') continue
      if (walk(v, d + 1)) return true
    }
    return false
  }
  return walk(message)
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

// hitung jumlah orang yang ditag dalam 1 pesan (reply/quote diabaikan)
function countMentions(message) {
  let max = 0
  const walk = (o, d = 0) => {
    if (!o || typeof o !== 'object' || d > 10) return
    if (Array.isArray(o.mentionedJid)) max = Math.max(max, new Set(o.mentionedJid).size)
    if (o.nonJidMentions > 0) max = Math.max(max, MENTION_LIMIT) // @semua / tag massal
    for (const [k, v] of Object.entries(o)) {
      if (k === 'quotedMessage') continue
      walk(v, d + 1)
    }
  }
  walk(message)
  return max
}

// pelacak spam: pesan beruntun & pesan sama berulang
const spamLog = new Map()
const spamWarnAt = new Map()
setInterval(() => {
  const now = Date.now()
  for (const [k, arr] of spamLog) if (!arr.length || now - arr[arr.length - 1].t > SPAM_WINDOW) spamLog.delete(k)
}, 60000).unref()

const CONTENT_TYPES = [
  'conversation', 'extendedTextMessage', 'imageMessage', 'videoMessage', 'stickerMessage',
  'audioMessage', 'documentMessage', 'contactMessage', 'locationMessage', 'pollCreationMessage',
]
function trackSpam(groupId, sender, message, text) {
  const inner = unwrap(message) || message
  if (!CONTENT_TYPES.some((t) => inner[t])) return false // abaikan reaksi, protokol, dll
  const now = Date.now()
  const key = `${groupId}:${String(sender).split(':')[0]}`
  const arr = (spamLog.get(key) || []).filter((x) => now - x.t < SPAM_WINDOW)
  const sig = (text || '').trim().toLowerCase()
  arr.push({ t: now, sig })
  spamLog.set(key, arr)
  const dup = sig ? arr.filter((x) => x.sig === sig).length : 0
  return arr.length > SPAM_MAX || dup >= DUP_MAX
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
    if (connection === 'open') {
      console.log('Bot aktif ✅ (anti-link + anti status grup + anti saluran + anti kudeta)')
    }
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode
      console.log('Koneksi ditutup | status:', code, '|', lastDisconnect?.error?.message)
      if (code !== DisconnectReason.loggedOut) setTimeout(start, 3000)
      else console.log('Logout. Hapus folder session lalu pairing ulang.')
    }
  })

  // hapus pesan; status grup = langsung kick, lainnya = warn saja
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

    const tag = '@' + sender.split('@')[0]

    // status grup = langsung kick
    if (type === 'status') {
      await sock.sendMessage(groupId, { text: kickText(tag), mentions: [sender] })
      await sock.groupParticipantsUpdate(groupId, [sender], 'remove')
      return
    }

    // link, saluran, mention, spam: hapus pesan + warn saja (tanpa kick)
    if (type === 'spam') {
      const k = `${groupId}:${sender}`
      if (Date.now() - (spamWarnAt.get(k) || 0) < SPAM_WARN_COOLDOWN) return // pesan tetap dihapus, warn ga diulang
      spamWarnAt.set(k, Date.now())
    }
    await sock.sendMessage(groupId, { text: warnText(tag), mentions: [sender] })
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

        const sender = m.key.participant || m.participant
        const isStatus = isGroupStatus(msg)
        const isChannel = !isStatus && isFromChannel(msg)
        const isMention = !isStatus && !isChannel && countMentions(msg) >= MENTION_LIMIT
        const isLink = !isStatus && !isChannel && !isMention && LINK_REGEX.test(text)
        const isSpam = !isStatus && trackSpam(groupId, sender, msg, text)
        if (!isStatus && !isChannel && !isMention && !isLink && !isSpam) continue

        const type = isStatus ? 'status' : isChannel ? 'saluran' : isMention ? 'mention' : isLink ? 'link' : 'spam'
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
          `${type} terdeteksi | bot admin: ${botIsAdmin} | pengirim admin: ${senderIsAdmin}`
        )

        // Bot harus admin, dan admin lain dibebaskan
        if (!botIsAdmin || senderIsAdmin) continue

        if (isStatus) {
          await punish({
            groupId, m, sender, type: 'status',
            kickText: (tag) => `🚫 ${tag} dikeluarkan karena bikin status grup (dilarang di grup ini).`,
          })
        } else if (isChannel) {
          await punish({
            groupId, m, sender, type: 'saluran',
            warnText: (tag) => `⚠️ ${tag}, dilarang teruskan pesan saluran ke grup ini!`,
          })
        } else if (isMention) {
          await punish({
            groupId, m, sender, type: 'mention',
            warnText: (tag) => `⚠️ ${tag}, dilarang tag massal / mention banyak orang di grup ini!`,
          })
        } else if (isLink) {
          await punish({
            groupId, m, sender, type: 'link',
            warnText: (tag) => `⚠️ ${tag}, dilarang kirim link di grup ini!`,
          })
        } else {
          await punish({
            groupId, m, sender, type: 'spam',
            warnText: (tag) => `⚠️ ${tag}, dilarang spam di grup ini! Pelan-pelan kirim pesannya.`,
          })
        }
      } catch (e) {
        console.error('Error handler:', e?.message || e)
      }
    }
  })
  // ================= ANTI KUDETA =================
  // Ada yang nurunin admin -> pelakunya diturunin dari admin, admin korban dinaikin lagi
  const norm = (j = '') => String(j).split(':')[0].split('@')[0]
  const jidOf = (p) => (typeof p === 'string' ? p : p?.id)

  // semua identitas (nomor/LID) milik sebuah jid, dicocokkan lewat daftar peserta grup
  function idsOf(jids, meta) {
    const out = new Set(jids.filter(Boolean).map(norm))
    for (const p of meta.participants) {
      const pid = [p.id, p.phoneNumber, p.lid].filter(Boolean).map(norm)
      if (pid.some((x) => out.has(x))) pid.forEach((x) => out.add(x))
    }
    return out
  }
  const anyIn = (a, b) => [...a].some((x) => b.has(x))

  sock.ev.on('group-participants.update', async (ev) => {
    const { id: groupId, author, action } = ev
    if (action !== 'demote' || !author) return
    try {
      const meta = await sock.groupMetadata(groupId)
      const botIds = idsOf([sock.user?.id, sock.user?.lid], meta)
      const authorIds = idsOf([author, ev.authorPn], meta)

      // demote yang dilakuin bot sendiri diabaikan
      if (anyIn(authorIds, botIds)) return

      const botIsAdmin = meta.participants.some(
        (p) => p.admin && [p.id, p.phoneNumber, p.lid].filter(Boolean).map(norm).some((x) => botIds.has(x))
      )
      if (!botIsAdmin) return

      // korban = yang diturunin, kecuali turun sendiri / bot
      const victims = (ev.participants || [])
        .map(jidOf)
        .filter(Boolean)
        .filter((t) => {
          const tIds = idsOf([t], meta)
          return !anyIn(tIds, authorIds) && !anyIn(tIds, botIds)
        })
      if (!victims.length) return

      console.log('KUDETA: admin', victims, 'diturunin oleh', author)

      // 1) naikin lagi admin yang diturunin (selalu)
      let restored = true
      try {
        await sock.groupParticipantsUpdate(groupId, victims, 'promote')
      } catch (e) {
        restored = false
        console.error('promote korban gagal |', e?.message || e)
      }

      // 2) pelaku: warn dulu, pelanggaran berikutnya diturunin dari admin
      const key = `kudeta:${groupId}:${norm(author)}`
      warns[key] = (warns[key] || 0) + 1
      save()
      const tag = '@' + norm(author)

      if (warns[key] <= MAX_WARN) {
        await sock.sendMessage(groupId, {
          text:
            `⚠️ ${tag}, dilarang menurunkan admin grup!\n` +
            (restored ? 'Admin yang diturunkan sudah dikembalikan.\n' : '') +
            `Peringatan ${warns[key]}/${MAX_WARN}. Ulangi lagi = kamu diturunkan dari admin.`,
          mentions: [author],
        })
      } else {
        let authorDemoted = true
        try {
          await sock.groupParticipantsUpdate(groupId, [author], 'demote')
        } catch (e) {
          authorDemoted = false
          console.error('demote pelaku gagal |', e?.message || e)
        }
        await sock.sendMessage(groupId, {
          text:
            `🚨 ${tag} menurunkan admin grup lagi!\n` +
            (authorDemoted ? `${tag} diturunkan dari admin.\n` : '') +
            (restored ? 'Admin yang diturunkan sudah dikembalikan.' : ''),
          mentions: [author],
        })
        delete warns[key]
        save()
      }
    } catch (e) {
      console.error('Error anti kudeta:', e?.message || e)
    }
  })
}

start()
  })
}

start()
