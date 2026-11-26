// WhatsApp Bot (Baileys) — 8 fitur:
// 1) Anti-Link          : pesan berisi link WhatsApp dihapus + warn
// 2) Anti Status Grup   : status grup dari non-admin -> langsung kick
// 3) Anti Saluran       : pesan teruskan dari saluran (channel) dihapus + warn
// 4) Anti Kudeta        : admin korban dinaikin lagi, pelaku warn 1x lalu diturunin dari admin
// 5) Anti Mention       : tag massal (banyak orang / @semua) -> hapus + warn
// 6) Anti Spam Chat     : kirim chat beruntun / teks sama berulang -> langsung hapus (kedua kalinya langsung hapus)
// 7) Anti Spam Sticker  : kirim stiker beruntun / stiker sama berulang -> langsung hapus (kedua kalinya langsung hapus)
// 8) Sticker Bersuara   : .sa & .sac (khusus 3 grup, sistem antrean/queue masing-masing per grup, support foto/slideshow)
// + /bansticker & /unbansticker (admin): ban orang dari kirim stiker apapun & hapus semua pesan stikernya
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

// Pengaturan Anti Spam Chat (kedua kalinya langsung hapus)
const CHAT_SPAM_MAX = 5 // > 5 chat dalam 8 detik = flood chat
const CHAT_SPAM_WINDOW = 8000
const CHAT_DUP_MAX = 2 // teks sama >= 2x (kedua kalinya) dalam 30 detik = langsung hapus
const CHAT_DUP_WINDOW = 30000

// Pengaturan Anti Spam Sticker (kedua kalinya langsung hapus)
const STK_SPAM_MAX = 3 // > 3 stiker dalam 10 detik = flood stiker
const STK_SPAM_WINDOW = 10000
const STK_DUP_MAX = 2 // stiker sama >= 2x (kedua kalinya) dalam 30 detik = langsung hapus
const STK_DUP_WINDOW = 30000

const SPAM_WARN_COOLDOWN = 30000 // jeda antar warn spam (ms) biar bot ga ikut spam (pesan tetap selalu dihapus)
fs.mkdirSync(DATA_DIR, { recursive: true })
const DB = `${DATA_DIR}/warns.json`
const warns = fs.existsSync(DB) ? JSON.parse(fs.readFileSync(DB)) : {}
const save = () => fs.writeFileSync(DB, JSON.stringify(warns, null, 2))

// anti-link: HANYA link WhatsApp (grup, saluran, wa.me, dll). Link lain (TikTok, YouTube, dll) dibiarkan.
const LINK_REGEX = /(chat\.whatsapp\.com|api\.whatsapp\.com|wa\.me|wa\.link|whatsapp\.com\/(channel|invite))\/?\S*/i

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

// deteksi pesan status grup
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

// hitung jumlah orang yang ditag dalam 1 pesan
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

// ---------- PELACAK SPAM TERPISAH (CHAT vs STICKER) ----------
const chatSpamLog = new Map()
const stickerSpamLog = new Map()
const spamWarnAt = new Map()

setInterval(() => {
  const now = Date.now()
  for (const [k, arr] of chatSpamLog) if (!arr.length || now - arr[arr.length - 1].t > CHAT_DUP_WINDOW) chatSpamLog.delete(k)
  for (const [k, arr] of stickerSpamLog) if (!arr.length || now - arr[arr.length - 1].t > STK_DUP_WINDOW) stickerSpamLog.delete(k)
}, 60000).unref()

// Ambil hash unik stiker (mendukung Buffer, Uint8Array, atau base64 string)
function getStickerSig(stkMsg) {
  if (!stkMsg) return null
  const raw = stkMsg.fileSha256 || stkMsg.fileEncSha256
  if (raw) {
    if (Buffer.isBuffer(raw) || raw instanceof Uint8Array) return 'sha:' + Buffer.from(raw).toString('base64')
    if (typeof raw === 'string') return 'sha:' + raw
    if (typeof raw === 'object') return 'sha:' + Buffer.from(Object.values(raw)).toString('base64')
  }
  if (stkMsg.mediaKey) return 'mk:' + Buffer.from(stkMsg.mediaKey).toString('base64')
  return `dim:${stkMsg.width || 0}x${stkMsg.height || 0}:${stkMsg.fileLength || 0}`
}

const CHAT_TYPES = [
  'conversation', 'extendedTextMessage', 'imageMessage', 'videoMessage',
  'audioMessage', 'documentMessage', 'contactMessage', 'locationMessage', 'pollCreationMessage',
]

// 1) Anti Spam Chat (kedua kalinya pesan sama / chat beruntun langsung hapus)
function trackChatSpam(groupId, sender, message, text) {
  const inner = unwrap(message) || message
  if (inner.stickerMessage) return false
  if (!CHAT_TYPES.some((t) => inner[t])) return false

  const now = Date.now()
  const key = `${groupId}:${String(sender).split(':')[0]}`
  const arr = (chatSpamLog.get(key) || []).filter((x) => now - x.t < CHAT_DUP_WINDOW)
  const sig = (text || '').trim().toLowerCase()
  arr.push({ t: now, sig })
  chatSpamLog.set(key, arr)

  const dup = sig ? arr.filter((x) => x.sig === sig).length : 0
  if (dup >= CHAT_DUP_MAX) return 'chat_dup'
  if (arr.filter((x) => now - x.t < CHAT_SPAM_WINDOW).length > CHAT_SPAM_MAX) return 'chat_flood'
  return false
}

// 2) Anti Spam Sticker (kedua kalinya stiker sama / stiker beruntun langsung hapus)
function trackStickerSpam(groupId, sender, message) {
  const inner = unwrap(message) || message
  const stk = inner.stickerMessage
  if (!stk) return false

  const now = Date.now()
  const key = `${groupId}:${String(sender).split(':')[0]}`
  const arr = (stickerSpamLog.get(key) || []).filter((x) => now - x.t < STK_DUP_WINDOW)
  const sig = getStickerSig(stk)
  arr.push({ t: now, sig })
  stickerSpamLog.set(key, arr)

  const dup = sig ? arr.filter((x) => x.sig === sig).length : 0
  if (dup >= STK_DUP_MAX) return 'stk_dup'
  if (arr.filter((x) => now - x.t < STK_SPAM_WINDOW).length > STK_SPAM_MAX) return 'stk_flood'
  return false
}

function wrapperName(message) {
  for (const l of [message, unwrap(message)]) {
    const k = l && Object.keys(l).find((x) => /^groupStatusMessage/i.test(x))
    if (k) return k
  }
  return 'groupStatusMessageV2'
}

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

// ═══════════════ STICKER BERSUARA (.sa & .sac) — khusus 3 grup ═══════════════
const SND_GROUP_CODES = [
  'CDDqElnh6qq2gXKp7Tr87P', // GB Stiker Audio¹
  'HWW2GsA6m2bIfWtZmpzO6s', // GB Stiker Audio²
  'HZZlLANAYLQ2F3JH4tPW47', // GB Percobaan
]
const SND_ASL_SECONDS = 10
const SND_VIDEO_SECONDS = 10
const SND_AUDIO_SECONDS = 10
const SND_MAX_INPUT_MB = 20
const SND_MAX_WEBP_KB = 500
const SND_PENDING_TTL = 3 * 60 * 1000

const sndOs = require('os')
const sndPath = require('path')
const { spawn: sndSpawn } = require('child_process')
let SND_FFMPEG = 'ffmpeg'
try {
  SND_FFMPEG = require('ffmpeg-static') || 'ffmpeg'
} catch {}
const sndLogger = pino({ level: 'silent' })
const sndNorm = (j = '') => String(j).split(':')[0].split('@')[0]
const sndVarint = (n) => {
  const o = []
  while (n > 127) {
    o.push((n & 127) | 128)
    n >>>= 7
  }
  o.push(n)
  return Buffer.from(o)
}

let sndPatched = false
function patchSoundStickerProto() {
  try {
    const Msg = baileys.proto.Message
    const Sticker = Msg.StickerMessage
    const Audio = Msg.AudioMessage
    const supported = (T, obj) => {
      try {
        return T.encode(T.create(obj)).finish().length > 0
      } catch {
        return false
      }
    }
    if (!supported(Sticker, { audioMessage: { ptt: true } })) {
      const orig = Sticker.encode
      Sticker.encode = function (m, w) {
        w = orig.call(this, m, w)
        if (m && m.audioMessage) w.uint32(210).bytes(Audio.encode(m.audioMessage).finish())
        return w
      }
    }
    if (!supported(Msg, { audioStickerMessage: { message: { conversation: 'x' } } })) {
      const orig = Msg.encode
      Msg.encode = function (m, w) {
        w = orig.call(this, m, w)
        const inner = m && m.audioStickerMessage && m.audioStickerMessage.message
        if (inner) {
          const bytes = Buffer.from(Msg.encode(inner).finish())
          w.uint32(1074).bytes(Buffer.concat([Buffer.from([0x0a]), sndVarint(bytes.length), bytes]))
        }
        return w
      }
    }
    sndPatched = true
  } catch (e) {
    console.error('patch sticker bersuara gagal |', e?.message || e)
  }
  return sndPatched
}
patchSoundStickerProto()

function sndRun(args, timeoutMs = 240000) {
  return new Promise((resolve, reject) => {
    const p = sndSpawn(SND_FFMPEG, ['-hide_banner', '-loglevel', 'error', ...args])
    let err = ''
    p.stderr.on('data', (d) => (err += d))
    const t = setTimeout(() => {
      p.kill('SIGKILL')
      reject(new Error('ffmpeg timeout'))
    }, timeoutMs)
    p.on('error', (e) => {
      clearTimeout(t)
      reject(e)
    })
    p.on('close', (code) => {
      clearTimeout(t)
      code === 0 ? resolve() : reject(new Error(err.slice(-300) || 'ffmpeg exit ' + code))
    })
  })
}

function sndProbe(file) {
  return new Promise((resolve) => {
    const p = sndSpawn(SND_FFMPEG, ['-hide_banner', '-i', file])
    let err = ''
    p.stderr.on('data', (d) => (err += d))
    p.on('error', () => resolve({ audio: false, video: false, seconds: 0 }))
    p.on('close', () => {
      const d = err.match(/Duration: (\d+):(\d+):(\d+\.\d+)/)
      resolve({ audio: /Audio:/.test(err), video: /Video:/.test(err), seconds: d ? +d[1] * 3600 + +d[2] * 60 + +d[3] : 0 })
    })
  })
}

// ── SISTEM ANTREAN (QUEUE) MASING-MASING PER GRUP ──
const sndGroupQueues = new Map()
function sndEnqueueGroup(groupId, fn) {
  if (!sndGroupQueues.has(groupId)) {
    sndGroupQueues.set(groupId, { chain: Promise.resolve(), count: 0 })
  }
  const q = sndGroupQueues.get(groupId)
  const position = q.count
  q.count++
  const run = q.chain.then(async () => {
    try {
      return await fn()
    } finally {
      q.count = Math.max(0, q.count - 1)
    }
  })
  q.chain = run.catch(() => {})
  return { promise: run, position }
}

async function sndWithTmp(fn) {
  const dir = fs.mkdtempSync(sndPath.join(sndOs.tmpdir(), 'snd-'))
  try {
    return await fn(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

const SND_FIT = 'scale=512:512:force_original_aspect_ratio=increase,crop=512:512,format=yuv420p'
const sndIsAnimatedWebp = (b) => b.length > 21 && b.toString('ascii', 12, 16) === 'VP8X' && (b[20] & 0x02) !== 0

async function sndAnimatedWebp(inp, out, secs) {
  const tries = [[15, 50, secs], [15, 40, secs], [15, 30, secs], [12, 35, secs], [12, 25, secs], [10, 25, secs], [10, 18, secs], [8, 15, secs], [8, 10, secs], [6, 10, secs], [6, 8, Math.min(secs, 6)], [5, 8, Math.min(secs, 4)]]
  const limit = SND_MAX_WEBP_KB * 1024
  for (let i = 0; i < tries.length; ) {
    const [fps, q, dur] = tries[i]
    await sndRun(['-y', '-t', String(dur), '-i', inp, '-an', '-sn', '-vf', `fps=${fps},${SND_FIT}`, '-c:v', 'libwebp', '-lossless', '0', '-q:v', String(q), '-compression_level', '3', '-loop', '0', '-vsync', '0', out])
    const size = fs.statSync(out).size
    if (size <= limit) return
    i += size > limit * 2.2 ? 3 : size > limit * 1.4 ? 2 : 1
  }
  throw new Error('sticker animasi kebesaran')
}

const sndStaticWebp = (inp, out) =>
  sndRun(['-y', '-i', inp, '-frames:v', '1', '-vf', SND_FIT, '-c:v', 'libwebp', '-lossless', '0', '-q:v', '75', out])

async function sndOpus(inp, out, secs, trimSilence = false) {
  const wav = out + '.wav'
  await sndRun(['-y', '-i', inp, '-vn', ...(trimSilence ? ['-af', 'silenceremove=start_periods=1:start_duration=0.05:start_threshold=-45dB'] : []), '-t', String(secs), '-ac', '1', '-ar', '48000', wav])
  const d = (await sndProbe(wav)).seconds
  const loop = d >= 0.3 && d < secs - 0.05
  await sndRun(['-y', ...(loop ? ['-stream_loop', '-1'] : []), '-i', wav, '-t', String(secs), '-c:a', 'libopus', '-b:a', '32k', out])
  return d
}

function sndMaxVolume(file) {
  return new Promise((resolve) => {
    const p = sndSpawn(SND_FFMPEG, ['-hide_banner', '-i', file, '-vn', '-af', 'volumedetect', '-f', 'null', '-'])
    let err = ''
    p.stderr.on('data', (d) => (err += d))
    p.on('error', () => resolve(null))
    p.on('close', () => {
      const m = err.match(/max_volume: (-?[\d.]+) dB/)
      resolve(m ? parseFloat(m[1]) : null)
    })
  })
}

// .sa : video atau foto/slideshow -> { webp, ogg (null kalau tanpa suara), seconds, animated }
function sndFromMedia(media) {
  return sndWithTmp(async (dir) => {
    const inp = sndPath.join(dir, 'in.bin')
    const webp = sndPath.join(dir, 'o.webp')
    const ogg = sndPath.join(dir, 'o.ogg')
    fs.writeFileSync(inp, media.buf)

    if (media.type === 'image') {
      await sndStaticWebp(inp, webp)
      const webpBuf = fs.readFileSync(webp)
      if (!media.audioBuf) {
        return { webp: webpBuf, ogg: null, seconds: 0, animated: false, reason: 'novoice' }
      }
      const audInp = sndPath.join(dir, 'aud.bin')
      fs.writeFileSync(audInp, media.audioBuf)
      if (!(await sndProbe(audInp)).audio) {
        return { webp: webpBuf, ogg: null, seconds: 0, animated: false, reason: 'novoice' }
      }
      const src = await sndOpus(audInp, ogg, SND_AUDIO_SECONDS)
      const vol = await sndMaxVolume(ogg)
      if (src < 0.3 || (vol !== null && vol < -50)) {
        return { webp: webpBuf, ogg: null, seconds: 0, animated: false, reason: 'silent' }
      }
      return { webp: webpBuf, ogg: fs.readFileSync(ogg), seconds: SND_AUDIO_SECONDS, animated: false }
    }

    const info = await sndProbe(inp)
    if (!info.video) throw new Error('media tidak memiliki gambar/video')
    await sndAnimatedWebp(inp, webp, SND_ASL_SECONDS)
    if (!info.audio) return { webp: fs.readFileSync(webp), ogg: null, seconds: 0, animated: true, reason: 'novoice' }
    const src = await sndOpus(inp, ogg, SND_AUDIO_SECONDS)
    const vol = await sndMaxVolume(ogg)
    if (src < 0.3 || (vol !== null && vol < -50)) return { webp: fs.readFileSync(webp), ogg: null, seconds: 0, animated: true, reason: 'silent' }
    const webpBuf = fs.readFileSync(webp)
    return { webp: webpBuf, ogg: fs.readFileSync(ogg), seconds: SND_AUDIO_SECONDS, animated: sndIsAnimatedWebp(webpBuf) }
  })
}

// .sacmedia + .sacaudio : media apapun + audio -> { webp, ogg, seconds, animated }
function sndMerge(media, audioBuf) {
  return sndWithTmp(async (dir) => {
    const med = sndPath.join(dir, 'med.bin')
    const aud = sndPath.join(dir, 'aud.bin')
    const webp = sndPath.join(dir, 'o.webp')
    const ogg = sndPath.join(dir, 'o.ogg')
    fs.writeFileSync(med, media.buf)
    fs.writeFileSync(aud, audioBuf)
    if (!(await sndProbe(aud)).audio) throw new Error('sumber suara tidak punya audio')
    let animated = false
    let webpBuf
    if (media.type === 'sticker') {
      webpBuf = media.buf
      animated = sndIsAnimatedWebp(webpBuf)
    } else if (media.type === 'video') {
      if (!(await sndProbe(med)).video) throw new Error('ini bukan video (tidak ada gambarnya)')
      await sndAnimatedWebp(med, webp, SND_VIDEO_SECONDS)
      webpBuf = fs.readFileSync(webp)
      animated = sndIsAnimatedWebp(webpBuf)
    } else {
      await sndStaticWebp(med, webp)
      webpBuf = fs.readFileSync(webp)
    }
    const src = await sndOpus(aud, ogg, SND_AUDIO_SECONDS)
    if (src < 0.3) throw new Error('audionya terlalu pendek / hening')
    return { webp: webpBuf, ogg: fs.readFileSync(ogg), seconds: SND_AUDIO_SECONDS, animated }
  })
}

async function sndSend(sock, jid, quoted, { webp, ogg, seconds, animated }) {
  if (!ogg) return sock.sendMessage(jid, { sticker: webp }, { quoted })
  if (!sndPatched) {
    await sock.sendMessage(jid, { sticker: webp }, { quoted })
    return sock.sendMessage(jid, { audio: ogg, mimetype: 'audio/ogg; codecs=opus', ptt: true }, { quoted })
  }
  const up = { upload: sock.waUploadToServer, logger: sndLogger }
  const s = await baileys.prepareWAMessageMedia({ sticker: webp, isAnimated: animated }, up)
  const a = await baileys.prepareWAMessageMedia({ audio: ogg, mimetype: 'audio/ogg; codecs=opus' }, up)
  const stickerMessage = {
    ...s.stickerMessage,
    mimetype: 'image/webp',
    isAnimated: animated,
    width: 512,
    height: 512,
    audioMessage: { ...a.audioMessage, mimetype: 'audio/ogg; codecs=opus', seconds, ptt: false },
  }
  await sock.relayMessage(jid, { audioStickerMessage: { message: { stickerMessage } } }, { messageId: newId() })
}

function sndContext(msg) {
  const x = unwrap(msg) || msg || {}
  return Object.values(x).find((v) => v && typeof v === 'object' && v.contextInfo)?.contextInfo
}

function sndDescribe(message) {
  const x = unwrap(message) || message || {}
  const size = (o) => Number(o?.fileLength?.low ?? o?.fileLength ?? 0)
  if (x.imageMessage) return { type: 'image', size: size(x.imageMessage) }
  if (x.videoMessage) return { type: 'video', size: size(x.videoMessage) }
  if (x.stickerMessage) return { type: 'sticker', animated: !!x.stickerMessage.isAnimated, size: size(x.stickerMessage) }
  if (x.audioMessage) return { type: 'audio', size: size(x.audioMessage) }
  if (x.documentMessage) {
    const mt = x.documentMessage.mimetype || ''
    const sz = size(x.documentMessage)
    if (mt.startsWith('video/')) return { type: 'video', size: sz }
    if (mt.startsWith('audio/')) return { type: 'audio', size: sz }
    if (mt.startsWith('image/')) return { type: 'image', size: sz }
  }
  return null
}

function sndTarget(m) {
  const own = sndDescribe(m.message)
  if (own) return { ...own, dl: m }
  const ci = sndContext(m.message)
  const q = ci?.quotedMessage
  const d = q && sndDescribe(q)
  if (!d) return null
  return { ...d, dl: { key: { remoteJid: m.key.remoteJid, id: ci.stanzaId, participant: ci.participant, fromMe: false }, message: q } }
}

function sndQuotedText(m) {
  const q = sndContext(m.message)?.quotedMessage
  const x = q && (unwrap(q) || q)
  return x ? x.conversation || x.extendedTextMessage?.text || x.imageMessage?.caption || x.videoMessage?.caption || '' : ''
}

function sndFriendly(e) {
  const t = String(e?.message || e)
  if (/10231|not available|unavailable|removed|deleted/i.test(t)) return 'Video/media tidak tersedia (dihapus / diblokir wilayah / privat).'
  if (/private|login|sign in|cookies|age/i.test(t)) return 'Konten privat / butuh login.'
  if (/larger than|max-filesize|terlalu besar/i.test(t)) return `File terlalu besar (maks ${SND_MAX_INPUT_MB} MB).`
  if (/does not pass filter|duration/i.test(t)) return 'Video terlalu panjang (maks 15 menit).'
  if (/timeout/i.test(t)) return 'Prosesnya kelamaan (timeout), coba file yang lebih pendek.'
  const line = t.split('\n').map((x) => x.trim()).filter(Boolean).pop() || t
  return line.slice(0, 140)
}

const sndPending = new Map()
const sndTargetGroups = new Map()

async function sndGroups(sock) {
  for (const code of SND_GROUP_CODES) {
    if (sndTargetGroups.has(code)) continue
    try {
      const info = await sock.groupGetInviteInfo(code)
      sndTargetGroups.set(code, info.id)
      console.log('Grup sticker bersuara:', info.subject, '|', info.id)
    } catch (e) {
      console.error('Gagal baca grup dari link', code, '|', e?.message || e)
    }
  }
  return new Set(sndTargetGroups.values())
}

const sndDns = require('dns').promises
function sndPrivateIp(ip) {
  const l = ip.toLowerCase()
  if (l.includes(':')) return l === '::1' || l === '::' || /^(fc|fd|fe8|fe9|fea|feb)/.test(l) || /^::ffff:(127|10|0|169\.254|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(l)
  const [a, b] = l.split('.').map(Number)
  return a === 0 || a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127)
}

async function sndSafeUrl(u) {
  try {
    const url = new URL(u)
    if (!/^https?:$/.test(url.protocol)) return false
    const host = url.hostname.replace(/^\[|\]$/g, '')
    if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return false
    const addrs = await sndDns.lookup(host, { all: true })
    return addrs.length > 0 && addrs.every((a) => !sndPrivateIp(a.address))
  } catch {
    return false
  }
}
const sndFindUrl = (t) => (String(t || '').match(/https?:\/\/[^\s<>"']+/i) || [])[0]

async function sndEnsureYtDlp() {
  const bin = sndPath.resolve(DATA_DIR, 'yt-dlp')
  const fresh = fs.existsSync(bin) && Date.now() - fs.statSync(bin).mtimeMs < 3 * 86400000
  if (fresh) return bin
  try {
    console.log('Mengunduh yt-dlp...')
    const file = process.arch === 'arm64' ? 'yt-dlp_linux_aarch64' : 'yt-dlp_linux'
    const r = await fetch(`https://github.com/yt-dlp/yt-dlp/releases/latest/download/${file}`, { redirect: 'follow', signal: AbortSignal.timeout(180000) })
    if (!r.ok) throw new Error('HTTP ' + r.status)
    fs.writeFileSync(bin + '.tmp', Buffer.from(await r.arrayBuffer()))
    fs.chmodSync(bin + '.tmp', 0o755)
    fs.renameSync(bin + '.tmp', bin)
  } catch (e) {
    console.error('Unduh yt-dlp gagal |', e?.message || e)
    if (!fs.existsSync(bin)) throw new Error('yt-dlp belum terpasang di server')
  }
  return bin
}

// Fallback pengunduh foto/slideshow TikTok, IG, atau halaman web (og:image / tikwm)
async function sndDownloadPhotoFallback(url) {
  const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

  // 1. Jika link TikTok (termasuk /photo/ atau vt.tiktok.com) -> pakai API publik tikwm.com
  if (/tiktok\.com/i.test(url)) {
    try {
      const apiRes = await fetch(`https://www.tikwm.com/api/?url=${encodeURIComponent(url)}`, {
        headers: { 'User-Agent': UA, Accept: 'application/json' },
        signal: AbortSignal.timeout(25000),
      })
      if (apiRes.ok) {
        const json = await apiRes.json()
        const data = json?.data
        if (data) {
          // Slideshow foto TikTok memiliki array `images` + audio latar `music`
          if (Array.isArray(data.images) && data.images.length > 0) {
            const imgRes = await fetch(data.images[0], { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(25000) })
            if (imgRes.ok) {
              const buf = Buffer.from(await imgRes.arrayBuffer())
              let audioBuf = null
              if (data.music) {
                try {
                  const audRes = await fetch(data.music, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(25000) })
                  if (audRes.ok) audioBuf = Buffer.from(await audRes.arrayBuffer())
                } catch {}
              }
              return { buf, type: 'image', animated: false, audioBuf }
            }
          }
          // Jika video TikTok gagal di yt-dlp, bisa fallback ke video tikwm
          if (data.play) {
            const vidRes = await fetch(data.play, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(40000) })
            if (vidRes.ok) {
              const buf = Buffer.from(await vidRes.arrayBuffer())
              return { buf, type: 'video', animated: true }
            }
          }
        }
      }
    } catch (e) {
      console.error('TikWM fallback error |', e?.message || e)
    }
  }

  // 2. Coba ambil meta og:image dari halaman web (IG / Pinterest / Twitter / dll)
  try {
    const pageRes = await fetch(url, {
      headers: { 'User-Agent': UA, Accept: 'text/html' },
      redirect: 'follow',
      signal: AbortSignal.timeout(20000),
    })
    if (pageRes.ok) {
      const html = await pageRes.text()
      const m =
        html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i) ||
        html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i)
      if (m && m[1]) {
        const imgUrl = m[1].replace(/&amp;/g, '&')
        const imgRes = await fetch(imgUrl, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(25000) })
        if (imgRes.ok) {
          const buf = Buffer.from(await imgRes.arrayBuffer())
          return { buf, type: 'image', animated: false }
        }
      }
    }
  } catch (e) {
    console.error('OG image fallback error |', e?.message || e)
  }

  return null
}

// Unduh link video/foto/slideshow (otomatis fallback jika link foto/slideshow)
async function sndDownloadLink(url) {
  if (!(await sndSafeUrl(url))) throw new Error('link tidak valid / tidak diizinkan')

  // Jika link mengarah langsung ke file gambar (.jpg / .png / .webp / .gif)
  if (/\.(jpg|jpeg|png|webp|gif)(\?.*)?$/i.test(url)) {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
      signal: AbortSignal.timeout(30000),
    })
    if (!res.ok) throw new Error('Gagal mengunduh gambar dari link (HTTP ' + res.status + ')')
    const buf = Buffer.from(await res.arrayBuffer())
    const isGif = /\.gif(\?.*)?$/i.test(url) || (res.headers.get('content-type') || '').includes('gif')
    return { buf, type: isGif ? 'video' : 'image', animated: isGif }
  }

  // Jika URL jelas mengandung /photo/ (misal TikTok slideshow), langsung pakai fallback foto+musik
  if (/\/photo\//i.test(url)) {
    const fb = await sndDownloadPhotoFallback(url)
    if (fb) return fb
  }

  const bin = await sndEnsureYtDlp()
  try {
    return await sndWithTmp(
      (dir) =>
        new Promise((resolve, reject) => {
          const args = [
            '--no-playlist', '--no-warnings', '--no-progress',
            '--socket-timeout', '25',
            '--user-agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
            '--geo-bypass',
            '--max-filesize', SND_MAX_INPUT_MB + 'M',
            '--match-filter', 'duration<=900',
            '-f', 'b[height<=480]/bv*[height<=480]+ba/b[height<=720]/b/bv*+ba',
            '--concurrent-fragments', '4',
            '--merge-output-format', 'mp4',
            ...(sndPath.isAbsolute(SND_FFMPEG) ? ['--ffmpeg-location', SND_FFMPEG] : []),
            '-o', sndPath.join(dir, 'dl.%(ext)s'), '--', url,
          ]
          const p = sndSpawn(bin, args)
          let err = ''
          p.stderr.on('data', (d) => (err += d))
          const t = setTimeout(() => { p.kill('SIGKILL'); reject(new Error('unduh timeout')) }, 150000)
          p.on('error', (e) => { clearTimeout(t); reject(e) })
          p.on('close', (code) => {
            clearTimeout(t)
            const f = fs.readdirSync(dir).find((x) => x.startsWith('dl.'))
            if (code === 0 && f) {
              const buf = fs.readFileSync(sndPath.join(dir, f))
              const isImg = /\.(jpg|jpeg|png|webp)$/i.test(f)
              return resolve({ buf, type: isImg ? 'image' : 'video', animated: !isImg })
            }
            const line = err.split('\n').filter((x) => /ERROR/.test(x)).pop() || err.slice(-150)
            reject(new Error('gagal unduh: ' + line.replace(/^ERROR:\s*/, '').slice(0, 140)))
          })
        })
    )
  } catch (ytErr) {
    // Jika yt-dlp gagal (misal karena link foto/slideshow atau blokir TikTok/IG), coba fallback foto/slideshow
    const fb = await sndDownloadPhotoFallback(url)
    if (fb) return fb
    throw ytErr
  }
}

// ═══════════════ BAN STICKER (/bansticker, /unbansticker) — BANNED ORANG KIRIM STIKER APAPUN ═══════════════
// Admin reply pesan orang -> orang itu dibanned dari kirim stiker apapun + semua pesan stikernya dihapus + pesan command dihapus
const BAN_USERS_FILE = `${DATA_DIR}/banned-sticker-users.json`
const bannedStickerUsers = fs.existsSync(BAN_USERS_FILE) ? JSON.parse(fs.readFileSync(BAN_USERS_FILE)) : {}
const saveBannedUsers = () => fs.writeFileSync(BAN_USERS_FILE, JSON.stringify(bannedStickerUsers, null, 2))

// Riwayat key pesan stiker per user di grup (untuk hapus semua pesan yang mengandung stiker saat diban)
const userStickerHistory = new Map() // `${groupId}:${userNorm}` -> Array<{ key, t }>
function recordUserStickerMsg(groupId, senderIds, m) {
  const inner = unwrap(m.message) || m.message || {}
  if (!inner.stickerMessage) return
  for (const id of senderIds.filter(Boolean).map(sndNorm)) {
    const k = `${groupId}:${id}`
    const list = userStickerHistory.get(k) || []
    list.push({ key: m.key, t: Date.now() })
    if (list.length > 100) list.shift() // simpan maksimal 100 pesan stiker terakhir per user
    userStickerHistory.set(k, list)
  }
}

function isUserStickerBanned(groupId, ids) {
  const list = bannedStickerUsers[groupId] || []
  const normIds = ids.filter(Boolean).map(sndNorm)
  return normIds.some((id) => list.includes(id))
}

async function handleBanSticker(sock, m, groupId, text) {
  const mt = /^[./](bansticker|unbansticker)(?=\s|$)/i.exec(text)
  if (!mt) return false
  const un = mt[1].toLowerCase() === 'unbansticker'
  const sender = m.key.participant || m.participant

  let meta
  try {
    meta = await sock.groupMetadata(groupId)
  } catch {
    return true
  }

  const allIdsOf = (jids) => {
    const out = new Set(jids.filter(Boolean).map(sndNorm))
    for (const p of meta.participants) {
      const pids = [p.id, p.phoneNumber, p.lid].filter(Boolean).map(sndNorm)
      if (pids.some((x) => out.has(x))) pids.forEach((x) => out.add(x))
    }
    return [...out]
  }

  const isAdminOf = (ids) => {
    const normIds = allIdsOf(ids)
    return meta.participants.some((p) => {
      if (!p.admin) return false
      const pids = [p.id, p.phoneNumber, p.lid].filter(Boolean).map(sndNorm)
      return pids.some((x) => normIds.includes(x))
    })
  }

  // Command hanya untuk admin
  if (!isAdminOf([sender, m.key.participantAlt, m.key.participantPn])) {
    return true // abaikan jika bukan admin
  }

  const ci = sndContext(m.message)
  const targetParticipant = ci?.participant
  const mentioned = Array.isArray(ci?.mentionedJid) && ci.mentionedJid[0] ? ci.mentionedJid[0] : null
  const targetJid = targetParticipant || mentioned

  if (!targetJid) {
    // Hapus pesan command admin juga jika salah pakai, lalu beri petunjuk singkat
    await sock.sendMessage(groupId, { delete: m.key }).catch(() => {})
    await sock.sendMessage(groupId, { text: `Reply pesan orang yang mau di-${un ? 'unban' : 'ban'} stikernya dengan ${mt[0]}` })
    return true
  }

  // Hapus pesan command admin (/bansticker atau /unbansticker)
  await sock.sendMessage(groupId, { delete: m.key }).catch(() => {})

  const targetAllIds = allIdsOf([targetJid])
  const list = (bannedStickerUsers[groupId] ||= [])

  if (un) {
    bannedStickerUsers[groupId] = list.filter((id) => !targetAllIds.includes(id))
    saveBannedUsers()
    const tag = '@' + sndNorm(targetJid)
    await sock.sendMessage(groupId, {
      text: `✅ ${tag} sekarang diperbolehkan mengirim stiker lagi.`,
      mentions: [targetJid],
    })
    return true
  }

  // Cek apakah bot admin
  if (!isAdminOf([sock.user?.id, sock.user?.lid])) {
    await sock.sendMessage(groupId, { text: '⚠️ Jadikan bot admin dulu supaya bisa menghapus pesan stiker.' })
    return true
  }

  // Jangan ban sesama admin
  if (isAdminOf(targetAllIds)) {
    await sock.sendMessage(groupId, { text: '❌ Tidak bisa ban stiker sesama admin grup.' })
    return true
  }

  // Simpan semua identitas (LID & nomor HP) target ke daftar banned sticker grup ini
  for (const id of targetAllIds) {
    if (!list.includes(id)) list.push(id)
  }
  saveBannedUsers()

  // Hapus pesan yang di-reply jika mengandung stiker
  if (ci?.quotedMessage && sndDescribe(ci.quotedMessage)?.type === 'sticker' && ci.stanzaId) {
    await sock.sendMessage(groupId, {
      delete: { remoteJid: groupId, fromMe: false, id: ci.stanzaId, participant: targetParticipant },
    }).catch(() => {})
  }

  // Hapus SEMUA riwayat pesan dari orang tersebut yang mengandung stiker di grup ini
  const keysToDelete = new Map()
  for (const id of targetAllIds) {
    const hist = userStickerHistory.get(`${groupId}:${id}`) || []
    for (const item of hist) {
      if (item?.key?.id) keysToDelete.set(item.key.id, item.key)
    }
    userStickerHistory.delete(`${groupId}:${id}`)
  }

  for (const msgKey of keysToDelete.values()) {
    await sock.sendMessage(groupId, { delete: msgKey }).catch(() => {})
  }

  const tag = '@' + sndNorm(targetJid)
  await sock.sendMessage(groupId, {
    text: `🚫 ${tag} telah di-ban dari mengirim stiker apapun di grup ini. Semua pesan stikernya telah dihapus.`,
    mentions: [targetJid],
  })
  return true
}

// ═══════════════ .sa / .sac / .sacmedia / .sacaudio ═══════════════
const SND_CMD_RE = /^[./](sacmedia|sacaudio|sac|sa)(?=\s|$)/i
const SAC_HELP =
  '*Stiker audio (.sac)* 🔊\n' +
  'Gabungin media apa saja (foto, foto live, GIF, video, stiker) + audio jadi satu stiker audio (10 detik).\n\n' +
  '1️⃣ *.sacmedia* — reply / kirim media apa saja (foto, foto live, GIF, video, stiker) atau .sacmedia <link>\n' +
  '2️⃣ *.sacaudio* — reply / kirim audionya (voice note, file audio, atau video) atau .sacaudio <link>\n\n' +
  'Urutan: *.sacmedia* dulu, baru *.sacaudio*.\n' +
  'Command bisa dikirim dengan cara *reply* pesannya, atau *langsung kirim* file bareng command-nya.\n\n' +
  '*.sa* — video atau foto/slideshow langsung jadi stiker audio. Link sosmed: .sa <link>'

async function handleSoundSticker(sock, m, groupId, text) {
  const mt = SND_CMD_RE.exec(text)
  if (!mt) return false
  const cmd = mt[1].toLowerCase()
  if (!(await sndGroups(sock)).has(groupId)) return false
  if (LINK_REGEX.test(text)) return false

  const sender = m.key.participant || m.participant
  const userKey = sndNorm(sender)
  const pendKey = `${groupId}:${userKey}`

  const reply = (t) => sock.sendMessage(groupId, { text: t }, { quoted: m })
  const download = (dl) => baileys.downloadMediaMessage(dl, 'buffer', {}, { logger: sndLogger, reuploadRequest: sock.updateMediaMessage })
  const target = sndTarget(m)
  
  if (target && target.size > SND_MAX_INPUT_MB * 1024 * 1024) {
    await reply(`❌ File terlalu besar (maks ${SND_MAX_INPUT_MB} MB).`)
    return true
  }

  const argLink = sndFindUrl(text.slice(mt[0].length))
  const link = argLink || (!target ? sndFindUrl(sndQuotedText(m)) : null)

  if (cmd === 'sac') {
    await reply(SAC_HELP)
    return true
  }

  // ── .sa : video / foto / slideshow -> stiker audio (masuk antrean gantian per grup) ──
  if (cmd === 'sa') {
    const hasMedia = target && ['video', 'image'].includes(target.type)
    if (!hasMedia && !link) {
      await reply('*Cara pakai .sa* (video / foto / slideshow → stiker audio)\n• Reply video/foto dengan .sa, atau kirim video dengan caption .sa\n• Link sosmed: .sa <link TikTok video/slideshow / IG / YouTube / dll>')
      return true
    }

    const { promise, position } = sndEnqueueGroup(groupId, async () => {
      try {
        const dlRes = hasMedia
          ? { buf: await download(target.dl), type: target.type, animated: target.type === 'video' }
          : await sndDownloadLink(link)
        const r = await sndFromMedia(dlRes)
        await sndSend(sock, groupId, m, r)
        if (!r.ogg) {
          await reply(r.reason === 'silent' ? '🔇 Medianya hening, jadi stikernya biasa tanpa suara.' : '🔇 Medianya tidak punya suara, jadi stikernya biasa.')
        }
      } catch (e) {
        console.error('.sa gagal |', e?.message || e)
        await reply('❌ Gagal memproses.\n' + sndFriendly(e))
      }
    })

    if (position > 0) {
      await reply(`⏳ Masuk antrean grup ke-${position}. Menunggu giliran sebelumnya selesai dulu ya...`)
    } else {
      await reply(hasMedia ? '⏳ Lagi diproses...' : '⏳ Mengunduh & memproses media...')
    }
    await promise
    return true
  }

  // ── .sacmedia : simpan media APAPUN (foto, foto live, gif, video, sticker) ──
  if (cmd === 'sacmedia') {
    let item = null
    if (target && ['video', 'image', 'sticker'].includes(target.type)) item = { kind: 'media', target }
    else if (link) item = { kind: 'link', url: link }
    if (!item) {
      await reply(
        target && target.type === 'audio'
          ? '🎧 Itu file audio. Untuk audio pakai *.sacaudio* (setelah .sacmedia).'
          : '*.sacmedia* — reply / kirim media apa saja (foto, foto live, GIF, video, stiker) dengan .sacmedia, atau .sacmedia <link>.\nSetelah itu lanjut *.sacaudio*.'
      )
      return true
    }
    sndPending.set(pendKey, { item, at: Date.now() })
    await reply('✅ Media disimpan.\nSekarang kirim *.sacaudio* — reply audionya, atau kirim audio/video bareng command-nya (atau .sacaudio <link>).')
    return true
  }

  // ── .sacaudio : ambil audio lalu gabung (masuk antrean gantian per grup) ──
  const pend = sndPending.get(pendKey)
  if (!pend || Date.now() - pend.at > SND_PENDING_TTL) {
    sndPending.delete(pendKey)
    await reply('⚠️ Belum ada media. Pakai *.sacmedia* dulu (reply / kirim foto, foto live, GIF, video, stiker), baru *.sacaudio*.')
    return true
  }
  let audioItem = null
  if (target && ['audio', 'video'].includes(target.type)) audioItem = { kind: 'audio', target }
  else if (link) audioItem = { kind: 'link', url: link }
  if (!audioItem) {
    await reply('*.sacaudio* — reply audionya (voice note / file audio / video) dengan .sacaudio, atau kirim file bareng command-nya, atau .sacaudio <link>.')
    return true
  }

  sndPending.delete(pendKey)
  const { promise, position } = sndEnqueueGroup(groupId, async () => {
    try {
      const mi = pend.item
      let media
      if (mi.kind === 'link') {
        const dl = await sndDownloadLink(mi.url)
        media = { type: dl.type, animated: dl.animated, buf: dl.buf }
      } else {
        media = { type: mi.target.type, animated: mi.target.animated, buf: await download(mi.target.dl) }
      }
      let audioBuf
      if (audioItem.kind === 'link') {
        const audDl = await sndDownloadLink(audioItem.url)
        audioBuf = audDl.audioBuf || audDl.buf
      } else {
        audioBuf = await download(audioItem.target.dl)
      }
      await sndSend(sock, groupId, m, await sndMerge(media, audioBuf))
    } catch (e) {
      console.error('.sacaudio gagal |', e?.message || e)
      await reply('❌ Gagal memproses.\n' + sndFriendly(e))
    }
  })

  if (position > 0) {
    await reply(`⏳ Masuk antrean grup ke-${position}. Menunggu giliran sebelumnya selesai dulu ya...`)
  } else {
    await reply(pend.item.kind === 'link' || audioItem.kind === 'link' ? '⏳ Mengunduh & memproses...' : '⏳ Lagi diproses...')
  }
  await promise
  return true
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
    if (connection === 'open') {
      console.log('Bot aktif ✅ (anti-link + anti status grup + anti saluran + anti kudeta + antispam chat & sticker)')
    }
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode
      console.log('Koneksi ditutup | status:', code, '|', lastDisconnect?.error?.message)
      if (code !== DisconnectReason.loggedOut) setTimeout(start, 3000)
      else console.log('Logout. Hapus folder session lalu pairing ulang.')
    }
  })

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

      try {
        const id = newId()
        await sock.relayMessage(
          groupId,
          {
            [wrapperName(m.message)]: {
              message: {
                protocolMessage: {
                  key: { remoteJid: groupId, fromMe: false, id: m.key.id, participant: m.key.participant },
                  type: 0,
                },
              },
            },
          },
          { messageId: id, additionalAttributes: { edit: '8' } }
        )
      } catch (e) {
        console.error('revoke status grup gagal |', e?.message || e)
      }
      for (const id of innerKeyIds(m.message)) if (id !== m.key.id) await tryDelete(id)
    } else {
      await sock.sendMessage(groupId, { delete: m.key })
    }

    const tag = '@' + sender.split('@')[0]

    if (type === 'status') {
      await sock.sendMessage(groupId, { text: kickText(tag), mentions: [sender] })
      await sock.groupParticipantsUpdate(groupId, [sender], 'remove')
      return
    }

    if (type === 'spam_chat' || type === 'spam_sticker' || type === 'bansticker') {
      const k = `${groupId}:${sender}:${type}`
      if (Date.now() - (spamWarnAt.get(k) || 0) < SPAM_WARN_COOLDOWN) return // pesan tetap dihapus, teks warn ga diulang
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

        const msg = m.message
        const innerMsg = unwrap(msg) || msg
        const text =
          msg.conversation ||
          msg.extendedTextMessage?.text ||
          msg.imageMessage?.caption ||
          msg.videoMessage?.caption ||
          innerMsg.documentMessage?.caption ||
          ''

        const sender = m.key.participant || m.participant
        const senderAllIds = [sender, m.key.participantAlt, m.key.participantPn]

        // Simpan riwayat pesan stiker untuk fitur /bansticker
        recordUserStickerMsg(groupId, senderAllIds, m)

        // Command admin /bansticker & /unbansticker
        if (await handleBanSticker(sock, m, groupId, text.trim())) continue

        // Cek apakah pengirim termasuk user yang diban mengirim stiker di grup ini
        const isStickerMsg = !!innerMsg.stickerMessage
        const isUserBannedStk = isStickerMsg && isUserStickerBanned(groupId, senderAllIds)

        // Jika bukan user yang diban stikernya, cek command stiker bersuara (.sa / .sac)
        if (!isUserBannedStk) {
          if (await handleSoundSticker(sock, m, groupId, text.trim())) continue
        }

        const isStatus = isGroupStatus(msg)
        const isChannel = !isStatus && !isUserBannedStk && isFromChannel(msg)
        const isMention = !isStatus && !isUserBannedStk && !isChannel && countMentions(msg) >= MENTION_LIMIT
        const isLink = !isStatus && !isUserBannedStk && !isChannel && !isMention && LINK_REGEX.test(text)
        const stkSpamKind = !isStatus && !isUserBannedStk && trackStickerSpam(groupId, sender, msg)
        const chatSpamKind = !isStatus && !isUserBannedStk && !stkSpamKind && trackChatSpam(groupId, sender, msg, text)

        if (!isStatus && !isUserBannedStk && !isChannel && !isMention && !isLink && !stkSpamKind && !chatSpamKind) continue

        const type = isStatus
          ? 'status'
          : isUserBannedStk
            ? 'bansticker'
            : isChannel
              ? 'saluran'
              : isMention
                ? 'mention'
                : isLink
                  ? 'link'
                  : stkSpamKind
                    ? 'spam_sticker'
                    : 'spam_chat'

        const meta = await sock.groupMetadata(groupId)

        const norm = (j = '') => j.split(':')[0].split('@')[0]
        const admins = meta.participants.filter((p) => p.admin)
        const isAdmin = (ids) =>
          admins.some((p) => {
            const adminIds = [p.id, p.phoneNumber, p.lid].filter(Boolean).map(norm)
            return ids.filter(Boolean).map(norm).some((x) => adminIds.includes(x))
          })

        const botIsAdmin = isAdmin([sock.user.id, sock.user.lid])
        const senderIsAdmin = isAdmin(senderAllIds)

        if (!botIsAdmin || senderIsAdmin) continue

        if (isStatus) {
          await punish({
            groupId, m, sender, type: 'status',
            kickText: (tag) => `🚫 ${tag} dikeluarkan karena bikin status grup (dilarang di grup ini).`,
          })
        } else if (isUserBannedStk) {
          await punish({
            groupId, m, sender, type: 'bansticker',
            warnText: (tag) => `🚫 ${tag}, kamu dilarang mengirim stiker apapun di grup ini!`,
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
        } else if (stkSpamKind) {
          await punish({
            groupId, m, sender, type: 'spam_sticker',
            warnText: (tag) =>
              stkSpamKind === 'stk_dup'
                ? `⚠️ ${tag}, dilarang spam stiker yang sama berulang kali!`
                : `⚠️ ${tag}, dilarang spam stiker berturut-turut di grup ini!`,
          })
        } else {
          await punish({
            groupId, m, sender, type: 'spam_chat',
            warnText: (tag) =>
              chatSpamKind === 'chat_dup'
                ? `⚠️ ${tag}, dilarang spam teks/pesan yang sama berulang kali!`
                : `⚠️ ${tag}, dilarang spam chat berturut-turut di grup ini!`,
          })
        }
      } catch (e) {
        console.error('Error handler:', e?.message || e)
      }
    }
  })

  // ================= ANTI KUDETA =================
  const norm = (j = '') => String(j).split(':')[0].split('@')[0]
  const jidOf = (p) => (typeof p === 'string' ? p : p?.id)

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

      if (anyIn(authorIds, botIds)) return

      const botIsAdmin = meta.participants.some(
        (p) => p.admin && [p.id, p.phoneNumber, p.lid].filter(Boolean).map(norm).some((x) => botIds.has(x))
      )
      if (!botIsAdmin) return

      const victims = (ev.participants || [])
        .map(jidOf)
        .filter(Boolean)
        .filter((t) => {
          const tIds = idsOf([t], meta)
          return !anyIn(tIds, authorIds) && !anyIn(tIds, botIds)
        })
      if (!victims.length) return

      let restored = true
      try {
        await sock.groupParticipantsUpdate(groupId, victims, 'promote')
      } catch (e) {
        restored = false
        console.error('promote korban gagal |', e?.message || e)
      }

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
