// WhatsApp Bot (Baileys) — Sticker Pack Manager, Media Converter & Group Protection:
// 1) Anti-Link          : pesan berisi link WhatsApp dihapus + warn (kecuali link saluran resmi)
// 2) Anti Status Grup   : status grup dari non-admin -> langsung kick
// 3) Anti Saluran       : pesan teruskan dari saluran (channel) dihapus + warn
// 4) Anti Kudeta        : admin korban dinaikin lagi, pelaku warn 1x lalu diturunin dari admin
// 5) Anti Mention       : tag massal (banyak orang / @semua) -> hapus + warn
// 6) Anti Spam Chat     : kirim chat beruntun / teks sama berulang -> langsung hapus
// 7) Anti Spam Sticker  : kirim stiker beruntun / stiker sama berulang -> langsung hapus
// 8) Sticker Bersuara   : .sa & .sac (support foto, foto live, video, slideshow/link sosmed)
// 9) Media Converter    : .toimg | .tovideo | .tomp3 | .tovn | .togif | .tolive (tanpa spasi!)
// 10) Brat & Bratvid    : .brat & .bratvid (teks generator stiker & video bergerak)
// 11) Menu Bot          : .menu (menampilkan daftar command umum yang tersedia)
// + /bansticker & /unbansticker (admin): ban orang dari kirim stiker apapun (termasuk stiker audio)
// + .sapnew <Nama Paket> (admin): buat paket stiker baru
// + .sap <link1> <link2> ... (admin): unduh banyak link sosmed jadi stiker audio & masukkan ke paket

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
const { spawn } = require('child_process')

const DATA_DIR = fs.existsSync('/data') ? '/data' : '.'
const PHONE_NUMBER = '18723532445'
const DEBUG = false
const MAX_WARN = 1
const MENTION_LIMIT = 5

const CHAT_SPAM_MAX = 5
const CHAT_SPAM_WINDOW = 8000
const CHAT_DUP_MAX = 2
const CHAT_DUP_WINDOW = 30000

const STK_SPAM_MAX = 3
const STK_SPAM_WINDOW = 10000
const STK_DUP_MAX = 2
const STK_DUP_WINDOW = 30000

const SPAM_WARN_COOLDOWN = 30000
fs.mkdirSync(DATA_DIR, { recursive: true })
const DB = `${DATA_DIR}/warns.json`
const warns = fs.existsSync(DB) ? JSON.parse(fs.readFileSync(DB)) : {}
const save = () => fs.writeFileSync(DB, JSON.stringify(warns, null, 2))

// Link saluran resmi yang diizinkan untuk member
const ALLOWED_CHANNEL_URL = 'https://whatsapp.com/channel/0029VbEGaLG77qVQFjZ2yx1T'
const LINK_REGEX = /(chat\.whatsapp\.com|api\.whatsapp\.com|wa\.me|wa\.link|whatsapp\.com\/(channel|invite))\/?\S*/i

function hasBlockedLink(text) {
  if (!text) return false
  // Hapus link resmi dari pengecekan agar member boleh mengirimnya
  const cleanedText = String(text).replace(/https?:\/\/(?:www\.)?whatsapp\.com\/channel\/0029VbEGaLG77qVQFjZ2yx1T\/?\S*/gi, '')
  return LINK_REGEX.test(cleanedText)
}

// ---------- helper ----------
function unwrap(msg) {
  let x = msg
  for (let i = 0; i < 6 && x; i++) {
    const inner =
      x.ephemeralMessage?.message ||
      x.viewOnceMessage?.message ||
      x.viewOnceMessageV2?.message ||
      x.documentWithCaptionMessage?.message ||
      x.editedMessage?.message ||
      x.audioStickerMessage?.message
    if (!inner) break
    x = inner
  }
  return x
}

// Cek apakah pesan adalah stiker (termasuk stiker bersuara / audioStickerMessage)
function isAnyStickerMessage(msg) {
  if (!msg) return false
  if (msg.audioStickerMessage || msg.stickerMessage) return true
  const inner = unwrap(msg)
  return !!(inner && (inner.stickerMessage || inner.audioStickerMessage))
}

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

function countMentions(message) {
  let max = 0
  const walk = (o, d = 0) => {
    if (!o || typeof o !== 'object' || d > 10) return
    if (Array.isArray(o.mentionedJid)) max = Math.max(max, new Set(o.mentionedJid).size)
    if (o.nonJidMentions > 0) max = Math.max(max, MENTION_LIMIT)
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

function trackChatSpam(groupId, sender, message, text) {
  if (isAnyStickerMessage(message)) return false
  const inner = unwrap(message) || message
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

function trackStickerSpam(groupId, sender, message) {
  if (!isAnyStickerMessage(message)) return false
  const inner = unwrap(message) || message
  const stk = inner.stickerMessage || message.audioStickerMessage?.message?.stickerMessage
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

// ═══════════════ WATERMARK EXIF STICKER PACK ═══════════════
const DEFAULT_PACK_AUTHOR = 'Sticker By F4ii : https://whatsapp.com/channel/0029VbEGaLG77qVQFjZ2yx1T'
const DEFAULT_PACK_NAME = 'Sticker By F4ii : https://whatsapp.com/channel/0029VbEGaLG77qVQFjZ2yx1T'
const SAP_AUTHOR_SUFFIX = 'By F4ii : https://whatsapp.com/channel/0029VbEGaLG77qVQFjZ2yx1T'

let WebpImage = null
try {
  WebpImage = require('node-webpmux').Image
} catch {}

function buildStickerExif(packName, packAuthor) {
  const json = JSON.stringify({
    'sticker-pack-id': 'com.f4ii.sticker.' + Date.now(),
    'sticker-pack-name': packName,
    'sticker-pack-publisher': packAuthor,
    emojis: ['✨'],
  })
  const exifAttr = Buffer.from([
    0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x16, 0x00, 0x00, 0x00,
  ])
  const jsonBuff = Buffer.from(json, 'utf-8')
  const exif = Buffer.concat([exifAttr, jsonBuff])
  exif.writeUIntLE(jsonBuff.length, 14, 4)
  return exif
}

async function injectWebpExif(webpBuf, packName = DEFAULT_PACK_NAME, packAuthor = DEFAULT_PACK_AUTHOR) {
  const exifBuf = buildStickerExif(packName, packAuthor)
  if (WebpImage) {
    try {
      const img = new WebpImage()
      await img.load(webpBuf)
      img.exif = exifBuf
      return await img.save(null)
    } catch {}
  }

  if (webpBuf.length < 16 || webpBuf.toString('ascii', 0, 4) !== 'RIFF' || webpBuf.toString('ascii', 8, 12) !== 'WEBP') {
    return webpBuf
  }

  const chunks = []
  let offset = 12
  let vp8xChunk = null
  let firstFrameDims = { width: 512, height: 512 }

  while (offset + 8 <= webpBuf.length) {
    const fourCC = webpBuf.toString('ascii', offset, offset + 4)
    const chunkSize = webpBuf.readUInt32LE(offset + 4)
    const paddedSize = chunkSize + (chunkSize % 2)
    const chunkEnd = Math.min(webpBuf.length, offset + 8 + paddedSize)
    const data = webpBuf.subarray(offset + 8, offset + 8 + chunkSize)

    if (fourCC === 'VP8X' && data.length >= 10) {
      vp8xChunk = Buffer.from(data)
    } else if (fourCC !== 'EXIF') {
      if (fourCC === 'VP8 ' && data.length >= 10) {
        firstFrameDims.width = data.readUInt16LE(6) & 0x3fff
        firstFrameDims.height = data.readUInt16LE(8) & 0x3fff
      } else if (fourCC === 'VP8L' && data.length >= 5) {
        const b = data.readUInt32LE(1)
        firstFrameDims.width = (b & 0x3fff) + 1
        firstFrameDims.height = ((b >> 14) & 0x3fff) + 1
      }
      chunks.push({ fourCC, data })
    }
    offset = chunkEnd
  }

  if (!vp8xChunk) {
    vp8xChunk = Buffer.alloc(10)
    vp8xChunk[0] = 0x08
    const w = Math.max(1, firstFrameDims.width) - 1
    const h = Math.max(1, firstFrameDims.height) - 1
    vp8xChunk[4] = w & 0xff
    vp8xChunk[5] = (w >> 8) & 0xff
    vp8xChunk[6] = (w >> 16) & 0xff
    vp8xChunk[7] = h & 0xff
    vp8xChunk[8] = (h >> 8) & 0xff
    vp8xChunk[9] = (h >> 16) & 0xff
  } else {
    vp8xChunk[0] |= 0x08
  }

  const makeChunk = (fourCC, data) => {
    const header = Buffer.alloc(8)
    header.write(fourCC, 0, 4, 'ascii')
    header.writeUInt32LE(data.length, 4)
    return data.length % 2 === 1 ? Buffer.concat([header, data, Buffer.from([0x00])]) : Buffer.concat([header, data])
  }

  const outChunks = [makeChunk('VP8X', vp8xChunk)]
  for (const c of chunks) outChunks.push(makeChunk(c.fourCC, c.data))
  outChunks.push(makeChunk('EXIF', exifBuf))

  const body = Buffer.concat(outChunks)
  const riffHeader = Buffer.alloc(12)
  riffHeader.write('RIFF', 0, 4, 'ascii')
  riffHeader.writeUInt32LE(4 + body.length, 4)
  riffHeader.write('WEBP', 8, 4, 'ascii')
  return Buffer.concat([riffHeader, body])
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
    const p = spawn(SND_FFMPEG, ['-hide_banner', '-loglevel', 'error', ...args])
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
    const p = spawn(SND_FFMPEG, ['-hide_banner', '-i', file])
    let err = ''
    p.stderr.on('data', (d) => (err += d))
    p.on('error', () => resolve({ audio: false, video: false, seconds: 0 }))
    p.on('close', () => {
      const d = err.match(/Duration: (\d+):(\d+):(\d+\.\d+)/)
      resolve({ audio: /Audio:/.test(err), video: /Video:/.test(err), seconds: d ? +d[1] * 3600 + +d[2] * 60 + +d[3] : 0 })
    })
  })
}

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
    const p = spawn(SND_FFMPEG, ['-hide_banner', '-i', file, '-vn', '-af', 'volumedetect', '-f', 'null', '-'])
    let err = ''
    p.stderr.on('data', (d) => (err += d))
    p.on('error', () => resolve(null))
    p.on('close', () => {
      const m = err.match(/max_volume: (-?[\d.]+) dB/)
      resolve(m ? parseFloat(m[1]) : null)
    })
  })
}

async function sndFromMedia(media, customTitle = DEFAULT_PACK_NAME) {
  return sndWithTmp(async (dir) => {
    const inp = sndPath.join(dir, 'in.bin')
    const webp = sndPath.join(dir, 'o.webp')
    const ogg = sndPath.join(dir, 'o.ogg')
    fs.writeFileSync(inp, media.buf)

    if (media.type === 'image') {
      await sndStaticWebp(inp, webp)
      const webpBuf = await injectWebpExif(fs.readFileSync(webp), customTitle, customTitle)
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
    const webpBuf = await injectWebpExif(fs.readFileSync(webp), customTitle, customTitle)
    if (!info.audio) return { webp: webpBuf, ogg: null, seconds: 0, animated: true, reason: 'novoice' }
    const src = await sndOpus(inp, ogg, SND_AUDIO_SECONDS)
    const vol = await sndMaxVolume(ogg)
    if (src < 0.3 || (vol !== null && vol < -50)) return { webp: webpBuf, ogg: null, seconds: 0, animated: true, reason: 'silent' }
    return { webp: webpBuf, ogg: fs.readFileSync(ogg), seconds: SND_AUDIO_SECONDS, animated: sndIsAnimatedWebp(webpBuf) }
  })
}

async function sndMerge(media, audioBuf, customTitle = DEFAULT_PACK_NAME) {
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
      webpBuf = await injectWebpExif(media.buf, customTitle, customTitle)
      animated = sndIsAnimatedWebp(webpBuf)
    } else if (media.type === 'video') {
      if (!(await sndProbe(med)).video) throw new Error('ini bukan video (tidak ada gambarnya)')
      await sndAnimatedWebp(med, webp, SND_VIDEO_SECONDS)
      webpBuf = await injectWebpExif(fs.readFileSync(webp), customTitle, customTitle)
      animated = sndIsAnimatedWebp(webpBuf)
    } else {
      await sndStaticWebp(med, webp)
      webpBuf = await injectWebpExif(fs.readFileSync(webp), customTitle, customTitle)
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
  if (x.stickerMessage) {
    return {
      type: 'sticker',
      animated: !!x.stickerMessage.isAnimated,
      size: size(x.stickerMessage),
      embeddedAudio: x.stickerMessage.audioMessage || null, // deteksi audio di dalam stiker bersuara
    }
  }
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
  if (own) return { ...own, dl: m, unwrappedMessage: unwrap(m.message) || m.message }
  const ci = sndContext(m.message)
  const q = ci?.quotedMessage
  const d = q && sndDescribe(q)
  if (!d) return null
  const unwrappedQ = unwrap(q) || q
  return {
    ...d,
    unwrappedMessage: unwrappedQ,
    dl: {
      key: { remoteJid: m.key.remoteJid, id: ci.stanzaId, participant: ci.participant, fromMe: false },
      message: unwrappedQ,
    },
  }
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
const sndFindUrls = (t) => (String(t || '').match(/https?:\/\/[^\s<>"']+/gi) || [])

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

async function sndDownloadTikTok(url) {
  const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
  try {
    const apiRes = await fetch(`https://www.tikwm.com/api/?url=${encodeURIComponent(url)}&hd=1`, {
      headers: { 'User-Agent': UA, Accept: 'application/json' },
      signal: AbortSignal.timeout(25000),
    })
    if (!apiRes.ok) return null
    const json = await apiRes.json()
    const data = json?.data
    if (!data) return null

    const videoUrl = data.hdplay || data.play || data.wmplay
    if (videoUrl && (!Array.isArray(data.images) || data.images.length === 0)) {
      const vidRes = await fetch(videoUrl, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(40000) })
      if (vidRes.ok) {
        const buf = Buffer.from(await vidRes.arrayBuffer())
        if (buf.length > 1000) {
          return { buf, type: 'video', animated: true }
        }
      }
    }

    if (Array.isArray(data.images) && data.images.length > 0) {
      const slideMatch = String(url).match(/[?&#]slide=(\d+)/i)
      const idx = slideMatch ? Math.min(data.images.length - 1, Math.max(0, parseInt(slideMatch[1], 10) - 1)) : 0
      const targetImgUrl = data.images[idx]

      const imgRes = await fetch(targetImgUrl, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(25000) })
      if (imgRes.ok) {
        const buf = Buffer.from(await imgRes.arrayBuffer())
        let audioBuf = null
        const musicUrl = data.music || data.music_info?.play
        if (musicUrl) {
          try {
            const audRes = await fetch(musicUrl, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(25000) })
            if (audRes.ok) audioBuf = Buffer.from(await audRes.arrayBuffer())
          } catch {}
        }
        return { buf, type: 'image', animated: false, audioBuf }
      }
    }

    if (videoUrl) {
      const vidRes = await fetch(videoUrl, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(40000) })
      if (vidRes.ok) {
        const buf = Buffer.from(await vidRes.arrayBuffer())
        return { buf, type: 'video', animated: true }
      }
    }
  } catch (e) {
    console.error('TikWM error |', e?.message || e)
  }
  return null
}

async function sndDownloadPhotoFallback(url) {
  const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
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

async function sndDownloadLink(url) {
  if (!(await sndSafeUrl(url))) throw new Error('link tidak valid / tidak diizinkan')

  if (/tiktok\.com/i.test(url)) {
    const tt = await sndDownloadTikTok(url)
    if (tt) return tt
  }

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
          const p = spawn(bin, args)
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
    const fb = await sndDownloadPhotoFallback(url)
    if (fb) return fb
    throw ytErr
  }
}

// ═══════════════ BAN STICKER (/bansticker, /unbansticker) ═══════════════
const BAN_USERS_FILE = `${DATA_DIR}/banned-sticker-users.json`
const bannedStickerUsers = fs.existsSync(BAN_USERS_FILE) ? JSON.parse(fs.readFileSync(BAN_USERS_FILE)) : {}
const saveBannedUsers = () => fs.writeFileSync(BAN_USERS_FILE, JSON.stringify(bannedStickerUsers, null, 2))

const userStickerHistory = new Map()
function recordUserStickerMsg(groupId, senderIds, m) {
  if (!isAnyStickerMessage(m.message)) return
  for (const id of senderIds.filter(Boolean).map(sndNorm)) {
    const k = `${groupId}:${id}`
    const list = userStickerHistory.get(k) || []
    list.push({ key: m.key, t: Date.now() })
    if (list.length > 100) list.shift()
    userStickerHistory.set(k, list)
  }
}

function isUserStickerBanned(groupId, ids, meta = null) {
  const list = bannedStickerUsers[groupId] || []
  if (!list.length) return false
  const out = new Set(ids.filter(Boolean).map(sndNorm))
  if (meta && Array.isArray(meta.participants)) {
    for (const p of meta.participants) {
      const pids = [p.id, p.phoneNumber, p.lid].filter(Boolean).map(sndNorm)
      if (pids.some((x) => out.has(x))) pids.forEach((x) => out.add(x))
    }
  }
  return [...out].some((id) => list.includes(id))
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

  if (!isAdminOf([sender, m.key.participantAlt, m.key.participantPn])) {
    return true
  }

  const ci = sndContext(m.message)
  const targetParticipant = ci?.participant
  const mentioned = Array.isArray(ci?.mentionedJid) && ci.mentionedJid[0] ? ci.mentionedJid[0] : null
  const targetJid = targetParticipant || mentioned

  if (!targetJid) {
    await sock.sendMessage(groupId, { delete: m.key }).catch(() => {})
    await sock.sendMessage(groupId, { text: `Reply pesan orang yang mau di-${un ? 'unban' : 'ban'} stikernya dengan ${mt[0]}` })
    return true
  }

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

  if (!isAdminOf([sock.user?.id, sock.user?.lid])) {
    await sock.sendMessage(groupId, { text: '⚠️ Jadikan bot admin dulu supaya bisa menghapus pesan stiker.' })
    return true
  }

  if (isAdminOf(targetAllIds)) {
    await sock.sendMessage(groupId, { text: '❌ Tidak bisa ban stiker sesama admin grup.' })
    return true
  }

  for (const id of targetAllIds) {
    if (!list.includes(id)) list.push(id)
  }
  saveBannedUsers()

  if (ci?.quotedMessage && sndDescribe(ci.quotedMessage)?.type === 'sticker' && ci.stanzaId) {
    await sock.sendMessage(groupId, {
      delete: { remoteJid: groupId, fromMe: false, id: ci.stanzaId, participant: targetParticipant },
    }).catch(() => {})
  }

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

// ═══════════════ STICKER PACK MANAGER (.sapnew, .sap) (KHUSUS ADMIN) ═══════════════
const SAP_DB_FILE = `${DATA_DIR}/sticker-packs.json`
const sapData = fs.existsSync(SAP_DB_FILE)
  ? JSON.parse(fs.readFileSync(SAP_DB_FILE))
  : { packs: [] }
if (!Array.isArray(sapData.packs)) sapData.packs = []
const saveSap = () => fs.writeFileSync(SAP_DB_FILE, JSON.stringify(sapData, null, 2))

const SAP_PACKS_DIR = `${DATA_DIR}/sap_packs`
fs.mkdirSync(SAP_PACKS_DIR, { recursive: true })

const sapPendingSelection = new Map()

async function handleSapCommands(sock, m, groupId, text) {
  const sender = m.key.participant || m.participant
  const userKey = `${groupId}:${sndNorm(sender)}`
  const reply = (t) => sock.sendMessage(groupId, { text: t }, { quoted: m })

  let meta
  try {
    meta = await sock.groupMetadata(groupId)
  } catch {
    return true
  }

  const checkAdmin = () => {
    const out = new Set([sender, m.key.participantAlt, m.key.participantPn].filter(Boolean).map(sndNorm))
    return meta.participants.some((p) => {
      if (!p.admin) return false
      const pids = [p.id, p.phoneNumber, p.lid].filter(Boolean).map(sndNorm)
      return pids.some((y) => out.has(y))
    })
  }

  const pendingSel = sapPendingSelection.get(userKey)
  if (pendingSel && Date.now() - pendingSel.at < 3 * 60 * 1000) {
    const num = parseInt(text.trim(), 10)
    if (!isNaN(num)) {
      if (!checkAdmin()) return false
      sapPendingSelection.delete(userKey)
      const pack = sapData.packs.find((p) => p.number === num)
      if (!pack) {
        await reply(`❌ Paket nomor ${num} tidak ditemukan. Ketik *.sap <link>* ulang untuk memilih lagi.`)
        return true
      }

      const links = pendingSel.links
      await reply(`⏳ Memproses ${links.length} link untuk dimasukkan ke paket *${pack.customName}*...`)

      let addedCount = 0
      let duplicateCount = 0

      for (const link of links) {
        try {
          const dlRes = await sndDownloadLink(link)
          const r = await sndFromMedia(dlRes, pack.fullName)

          const sig = getStickerSig({ fileSha256: r.webp })
          const isDuplicate = pack.stickers.some((s) => s.sig === sig)

          if (isDuplicate) {
            duplicateCount++
            continue
          }

          const idx = pack.stickers.length + 1
          const fileName = `${pack.id}_${idx}.webp`
          fs.writeFileSync(sndPath.join(SAP_PACKS_DIR, fileName), r.webp)

          pack.stickers.push({
            index: idx,
            file: fileName,
            sig,
            addedAt: Date.now(),
          })
          saveSap()
          addedCount++

          await sndSend(sock, groupId, m, r)
        } catch (e) {
          console.error('Gagal proses link sap |', link, '|', e?.message || e)
        }
      }

      await reply(
        `✅ Selesai!\n` +
        `📦 Paket: *${pack.fullName}*\n` +
        `📥 Berhasil ditambahkan: *${addedCount} stiker*\n` +
        (duplicateCount > 0 ? `⏭️ Dilewati (sudah ada/duplikat): *${duplicateCount} stiker*\n` : '') +
        `📊 Total isi paket sekarang: *${pack.stickers.length} stiker*`
      )
      return true
    }
  } else if (pendingSel) {
    sapPendingSelection.delete(userKey)
  }

  const mtNew = /^[./]sapnew(?=\s|$)/i.exec(text)
  if (mtNew) {
    if (!checkAdmin()) return true
    const arg = text.slice(mtNew[0].length).trim()
    if (!arg) {
      await reply(
        '*Cara pakai .sapnew*\n' +
        'Ketik: *.sapnew <Nama Paket>*\n' +
        `Contoh: *.sapnew Pixel Emoji*\n\n` +
        `Hasil nama paket:\n*Pixel Emoji By F4ii : https://whatsapp.com/channel/0029VbEGaLG77qVQFjZ2yx1T*`
      )
      return true
    }

    const cleanName = arg.replace(/\s+/g, ' ').trim()
    const fullTitle = `${cleanName} ${SAP_AUTHOR_SUFFIX}`
    const packNumber = sapData.packs.length + 1
    const packId = `sap_${Date.now()}_${packNumber}`

    const newPack = {
      id: packId,
      number: packNumber,
      customName: cleanName,
      fullName: fullTitle,
      createdAt: Date.now(),
      stickers: [],
    }
    sapData.packs.push(newPack)
    saveSap()

    await reply(
      `✅ Paket stiker baru berhasil dibuat!\n\n` +
      `📦 Nomor Paket: *${packNumber}*\n` +
      `🏷️ Nama Paket: *${cleanName}*\n` +
      `📋 Nama Lengkap (EXIF): *${fullTitle}*\n\n` +
      `Gunakan *.sap <link>* untuk memasukkan stiker audio ke paket ini.`
    )
    return true
  }

  const mtSap = /^[./]sap(?=\s|$)/i.exec(text)
  if (mtSap) {
    if (!checkAdmin()) return true
    const argText = text.slice(mtSap[0].length).trim()
    const links = sndFindUrls(argText)

    if (links.length === 0) {
      if (sapData.packs.length === 0) {
        await reply('📦 Belum ada paket stiker. Buat dulu dengan *.sapnew <Nama Paket>*')
        return true
      }
      const listLines = sapData.packs.map((p) => `• *${p.number}* — ${p.customName} (${p.stickers.length} stiker)`)
      await reply(
        '*Cara pakai .sap*\n' +
        'Ketik: *.sap <link_sosmed>* (bisa banyak link sekaligus)\n\n' +
        'Daftar Paket yang Tersedia:\n' +
        listLines.join('\n') +
        '\n\nContoh: *.sap https://vt.tiktok.com/...*'
      )
      return true
    }

    if (sapData.packs.length === 0) {
      await reply('❌ Belum ada paket stiker yang dibuat. Buat dulu dengan *.sapnew <Nama Paket>*')
      return true
    }

    sapPendingSelection.set(userKey, { links, at: Date.now() })

    const listLines = sapData.packs.map((p) => `• *[ Nomor ${p.number} ]* ${p.customName} (${p.stickers.length} stiker)`)
    await reply(
      `🔗 Ditemukan *${links.length} link*.\n\n` +
      `Silakan *balas pesan ini* atau ketik nomor paket tujuan di bawah ini:\n\n` +
      listLines.join('\n') +
      `\n\n*(Ketik nomornya saja, contoh: 1)*`
    )
    return true
  }

  return false
}

// ═══════════════ COMMAND .menu (HANYA COMMAND UMUM) ═══════════════
const MENU_TEXT =
  '🤖 *DAFTAR COMMAND BOT* 🤖\n\n' +
  '🔊 *STIKER BERSUARA*\n' +
  '• *.sa* — Ubah video, foto live, foto/slideshow, atau link sosmed menjadi stiker audio (10 detik).\n' +
  '• *.sac* — Gabungkan media apa saja (foto, foto live, GIF, video, stiker) + audio/VN/lagu menjadi stiker audio.\n\n' +
  '🔄 *KONVERSI MEDIA (TANPA SPASI)*\n' +
  '• *.toimg* — Ubah stiker atau video menjadi gambar (JPG/PNG).\n' +
  '• *.tovideo* — Ubah stiker bergerak (animasi) atau GIF menjadi video MP4.\n' +
  '• *.tomp3* — Ekstrak suara dari video, stiker bersuara, atau link menjadi file audio MP3.\n' +
  '• *.tovn* — Ubah audio/video/stiker bersuara/link menjadi Voice Note (VN/PTT).\n' +
  '• *.togif* — Ubah stiker bergerak atau video menjadi GIF tanpa suara.\n' +
  '• *.tolive* — Ubah foto/stiker/video pendek menjadi Live Photo (MP4 bergerak).\n\n' +
  '✍️ *BRAT & BRATVID*\n' +
  '• *.brat <teks>* — Buat stiker teks ala brat.\n' +
  '• *.bratvid <teks>* — Buat video teks bergerak ala bratvid.\n\n' +
  'ℹ️ *LAINNYA*\n' +
  '• *.menu* — Menampilkan daftar command ini.'

async function handleMenuCommand(sock, m, groupId, text) {
  if (!/^[./]menu(?=\s|$)/i.test(text)) return false
  await sock.sendMessage(groupId, { text: MENU_TEXT }, { quoted: m })
  return true
}

// ═══════════════ COMMAND .brat & .bratvid (TEKS GERAK) ═══════════════
async function handleBratCommands(sock, m, groupId, text) {
  const mtBrat = /^[./]brat(?=\s|$)/i.exec(text)
  const mtBratVid = /^[./]bratvid(?=\s|$)/i.exec(text)

  if (!mtBrat && !mtBratVid) return false

  const isVid = !!mtBratVid
  const query = text.slice((isVid ? mtBratVid[0] : mtBrat[0]).length).trim()

  const reply = (t) => sock.sendMessage(groupId, { text: t }, { quoted: m })
  if (!query) {
    await reply(`*Cara pakai .${isVid ? 'bratvid' : 'brat'}*\nKetik: *.${isVid ? 'bratvid' : 'brat'} <teks>*`)
    return true
  }

  await reply(`⏳ Membuat ${isVid ? 'bratvid (teks bergerak)' : 'stiker brat'}...`)

  try {
    const apiURL = `https://rzk.cloud/api/maker/brat?text=${encodeURIComponent(query)}`
    const res = await fetch(apiURL, { signal: AbortSignal.timeout(30000) })
    if (!res.ok) throw new Error('Gagal terhubung ke server brat generator.')
    const buf = Buffer.from(await res.arrayBuffer())

    if (isVid) {
      await sndWithTmp(async (dir) => {
        const imgPath = sndPath.join(dir, 'in.png')
        const outVid = sndPath.join(dir, 'brat.mp4')
        fs.writeFileSync(imgPath, buf)
        await sndRun([
          '-y', '-loop', '1', '-t', '3', '-i', imgPath,
          '-vf', 'zoompan=z=\'min(zoom+0.002,1.1)\':d=75:s=512x512,format=yuv420p',
          '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
          outVid,
        ])
        const vidBuf = fs.readFileSync(outVid)
        await sock.sendMessage(groupId, { video: vidBuf, gifPlayback: true, caption: '✨ BratVid by Bot' }, { quoted: m })
      })
    } else {
      const webpBuf = await injectWebpExif(buf, DEFAULT_PACK_NAME, DEFAULT_PACK_AUTHOR)
      await sock.sendMessage(groupId, { sticker: webpBuf }, { quoted: m })
    }
  } catch (e) {
    console.error('Brat error |', e?.message || e)
    await reply('❌ Gagal membuat brat/bratvid. Coba teks yang lebih singkat.')
  }
  return true
}

// ═══════════════ COMMAND .to<mode> TANPA SPASI (.toimg, .tovideo, .togif, .tolive, .tomp3, .tovn) ═══════════════
const TO_HELP =
  '*Cara pakai konversi media (tanpa spasi)* 🔄\n' +
  '• *.tomp3* — Video/stiker audio/link → Audio MP3\n' +
  '• *.tovn* — Audio/video/stiker audio/link → Voice Note (VN)\n' +
  '• *.toimg* — Stiker/video → Gambar\n' +
  '• *.tovideo* — Stiker animasi/GIF → Video MP4\n' +
  '• *.togif* — Stiker/video → GIF\n' +
  '• *.tolive* — Video/stiker audio/foto → Live Photo'

async function handleToCommand(sock, m, groupId, text) {
  // Wajib rapat tanpa spasi setelah .to (contoh: .tolive, .toimg, .tovideo, .togif, .tomp3, .tovn)
  const mt = /^[./]to([a-z0-9]+)(?=\s|$)/i.exec(text)
  if (!mt) return false
  if (hasBlockedLink(text)) return false

  const mode = mt[1].toLowerCase()
  const validModes = ['img', 'image', 'foto', 'video', 'vid', 'mp4', 'audio', 'mp3', 'vn', 'gif', 'live']
  const reply = (t) => sock.sendMessage(groupId, { text: t }, { quoted: m })

  if (!validModes.includes(mode)) {
    return false
  }

  const download = (dl) =>
    baileys.downloadMediaMessage(dl, 'buffer', {}, { logger: sndLogger, reuploadRequest: sock.updateMediaMessage })
  const target = sndTarget(m)
  const argLink = sndFindUrls(text)[0]
  const link = argLink || (!target ? sndFindUrls(sndQuotedText(m))[0] : null)

  if (!target && !link) {
    await reply(`❌ Reply/kirim media atau sertakan link untuk diubah dengan *.to${mode}*`)
    return true
  }

  if (target && target.size > SND_MAX_INPUT_MB * 1024 * 1024) {
    await reply(`❌ File terlalu besar (maks ${SND_MAX_INPUT_MB} MB).`)
    return true
  }

  const { promise, position } = sndEnqueueGroup(groupId, async () => {
    try {
      let mediaData
      if (target) {
        let embeddedAudioBuf = null
        // Jika target adalah stiker bersuara (audioStickerMessage), ekstrak audioMessage-nya sekalian
        if (target.type === 'sticker' && target.embeddedAudio) {
          try {
            embeddedAudioBuf = await download({
              key: target.dl.key,
              message: { audioMessage: target.embeddedAudio },
            })
          } catch {}
        }
        mediaData = {
          buf: await download(target.dl),
          type: target.type,
          animated: target.animated,
          audioBuf: embeddedAudioBuf,
        }
      } else {
        mediaData = await sndDownloadLink(link)
      }

      await sndWithTmp(async (dir) => {
        const inp = sndPath.join(dir, 'in.bin')
        fs.writeFileSync(inp, mediaData.buf)

        // 1. .toimg
        if (['img', 'image', 'foto'].includes(mode)) {
          const outImg = sndPath.join(dir, 'out.png')
          if (mediaData.type === 'sticker' || mediaData.type === 'image' || mediaData.type === 'video') {
            await sndRun(['-y', '-i', inp, '-frames:v', '1', outImg])
          } else {
            throw new Error('Media ini tidak bisa diubah menjadi gambar.')
          }
          await sock.sendMessage(groupId, { image: fs.readFileSync(outImg), caption: '✅ Berhasil diubah ke Gambar!' }, { quoted: m })
          return
        }

        // 2. .tovideo
        if (['video', 'vid', 'mp4'].includes(mode)) {
          const outVid = sndPath.join(dir, 'out.mp4')
          if (mediaData.type === 'sticker') {
            if (mediaData.audioBuf) {
              const audIn = sndPath.join(dir, 'stk_aud.bin')
              fs.writeFileSync(audIn, mediaData.audioBuf)
              await sndRun([
                '-y',
                ...(mediaData.animated ? [] : ['-loop', '1', '-t', '3']),
                '-i', inp,
                '-i', audIn,
                '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p',
                '-c:v', 'libx264', '-c:a', 'aac', '-shortest',
                '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
                outVid,
              ])
            } else {
              await sndRun([
                '-y',
                ...(mediaData.animated ? [] : ['-loop', '1', '-t', '3']),
                '-i', inp,
                '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p',
                '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
                outVid,
              ])
            }
          } else if (mediaData.type === 'video') {
            await sndRun([
              '-y', '-i', inp,
              '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p',
              '-c:v', 'libx264', '-c:a', 'aac',
              '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
              outVid,
            ])
          } else if (mediaData.type === 'image') {
            await sndRun([
              '-y', '-loop', '1', '-t', '3', '-i', inp,
              '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p',
              '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
              outVid,
            ])
          } else {
            throw new Error('Media ini tidak bisa diubah menjadi video.')
          }
          await sock.sendMessage(groupId, { video: fs.readFileSync(outVid), caption: '✅ Berhasil diubah ke Video!' }, { quoted: m })
          return
        }

        // 3. .tomp3 / .tovn / .toaudio
        if (['audio', 'mp3', 'vn'].includes(mode)) {
          const outAud = sndPath.join(dir, 'out.mp3')
          if (mediaData.audioBuf) {
            const audIn = sndPath.join(dir, 'aud_src.bin')
            fs.writeFileSync(audIn, mediaData.audioBuf)
            await sndRun(['-y', '-i', audIn, '-vn', '-c:a', 'libmp3lame', '-b:a', '128k', outAud])
          } else {
            const probe = await sndProbe(inp)
            if (!probe.audio) throw new Error('Media ini tidak memiliki suara/audio.')
            await sndRun(['-y', '-i', inp, '-vn', '-c:a', 'libmp3lame', '-b:a', '128k', outAud])
          }
          const isVn = mode === 'vn'
          await sock.sendMessage(
            groupId,
            {
              audio: fs.readFileSync(outAud),
              mimetype: isVn ? 'audio/ogg; codecs=opus' : 'audio/mpeg',
              ptt: isVn,
            },
            { quoted: m }
          )
          return
        }

        // 4. .togif
        if (mode === 'gif') {
          const outGif = sndPath.join(dir, 'out.mp4')
          if (mediaData.type === 'sticker' || mediaData.type === 'video') {
            await sndRun([
              '-y',
              ...(mediaData.type === 'sticker' && !mediaData.animated ? ['-loop', '1', '-t', '2'] : ['-t', '15']),
              '-i', inp,
              '-an',
              '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p',
              '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
              outGif,
            ])
          } else if (mediaData.type === 'image') {
            await sndRun([
              '-y', '-loop', '1', '-t', '2', '-i', inp,
              '-an',
              '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p',
              '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
              outGif,
            ])
          } else {
            throw new Error('Media ini tidak bisa diubah menjadi GIF.')
          }
          await sock.sendMessage(
            groupId,
            { video: fs.readFileSync(outGif), gifPlayback: true, caption: '✅ Berhasil diubah ke GIF!' },
            { quoted: m }
          )
          return
        }

        // 5. .tolive (Mendukung video, gambar, stiker biasa, maupun stiker audio)
        if (mode === 'live') {
          const outLive = sndPath.join(dir, 'live.mp4')
          if (mediaData.type === 'video') {
            const probe = await sndProbe(inp)
            await sndRun([
              '-y', '-t', '3', '-i', inp,
              '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p',
              '-c:v', 'libx264',
              ...(probe.audio ? ['-c:a', 'aac'] : ['-an']),
              '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
              outLive,
            ])
          } else if (mediaData.audioBuf) {
            // Stiker bersuara / foto bersuara -> gabungkan visual + audio jadi Live Photo MP4
            const audIn = sndPath.join(dir, 'live_aud.bin')
            fs.writeFileSync(audIn, mediaData.audioBuf)
            await sndRun([
              '-y',
              ...(mediaData.type === 'sticker' && mediaData.animated ? [] : ['-loop', '1', '-t', '3']),
              '-i', inp,
              '-i', audIn,
              '-t', '3',
              '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p',
              '-c:v', 'libx264', '-c:a', 'aac', '-shortest',
              '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
              outLive,
            ])
          } else if (mediaData.type === 'sticker' && mediaData.animated) {
            await sndRun([
              '-y', '-t', '3', '-i', inp,
              '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p',
              '-c:v', 'libx264', '-an',
              '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
              outLive,
            ])
          } else {
            await sndRun([
              '-y', '-loop', '1', '-t', '3', '-i', inp,
              '-vf', 'zoompan=z=\'min(zoom+0.0015,1.08)\':d=75:s=720x720,scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p',
              '-c:v', 'libx264', '-an',
              '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
              outLive,
            ])
          }
          await sock.sendMessage(
            groupId,
            { video: fs.readFileSync(outLive), gifPlayback: true, caption: '✅ Live Photo berhasil dibuat!' },
            { quoted: m }
          )
        }
      })
    } catch (e) {
      console.error(`.to${mode} gagal |`, e?.message || e)
      await reply(`❌ Gagal mengubah ke *${mode}*.\n` + sndFriendly(e))
    }
  })

  if (position > 0) {
    await reply(`⏳ Masuk antrean grup ke-${position}. Menunggu giliran sebelumnya selesai dulu ya...`)
  } else {
    await reply(`⏳ Mengubah media menjadi *${mode.toUpperCase()}*...`)
  }
  await promise
  return true
}

// ═══════════════ .sa & .sac (SMART DETECTOR) ═══════════════
const SND_CMD_RE = /^[./](sac|sa)(?=\s|$)/i
const SAC_HELP =
  '*Stiker audio (.sac)* 🔊\n' +
  'Gabungin media apa saja (foto, foto live, GIF, video, stiker) + audio jadi satu stiker audio (10 detik).\n\n' +
  'Cukup pakai perintah *.sac* saja:\n' +
  '1️⃣ Kirim/reply media dengan *.sac*\n' +
  '2️⃣ Kirim/reply audio/VN dengan *.sac*\n\n' +
  '*.sa* — video, foto live, atau foto/slideshow langsung jadi stiker audio. Link: *.sa <link>*'

async function handleSoundSticker(sock, m, groupId, text) {
  const mt = SND_CMD_RE.exec(text)
  if (!mt) return false
  const cmd = mt[1].toLowerCase()
  if (!(await sndGroups(sock)).has(groupId)) return false
  if (hasBlockedLink(text)) return false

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

  const argLink = sndFindUrls(text.slice(mt[0].length))[0]
  const link = argLink || (!target ? sndFindUrls(sndQuotedText(m))[0] : null)

  if (cmd === 'sa') {
    const hasMedia = target && ['video', 'image'].includes(target.type)
    if (!hasMedia && !link) {
      await reply('*Cara pakai .sa* (video/foto → stiker audio)\n• Reply video/foto dengan *.sa*\n• Link sosmed: *.sa <link>*')
      return true
    }

    const { promise, position } = sndEnqueueGroup(groupId, async () => {
      try {
        const dlRes = hasMedia
          ? { buf: await download(target.dl), type: target.type, animated: target.type === 'video' }
          : await sndDownloadLink(link)
        const r = await sndFromMedia(dlRes, DEFAULT_PACK_NAME)
        await sndSend(sock, groupId, m, r)
        if (!r.ogg) {
          await reply(r.reason === 'silent' ? '🔇 Medianya hening, stiker dibuat tanpa suara.' : '🔇 Media tidak punya suara.')
        }
      } catch (e) {
        console.error('.sa gagal |', e?.message || e)
        await reply('❌ Gagal memproses.\n' + sndFriendly(e))
      }
    })

    if (position > 0) {
      await reply(`⏳ Masuk antrean grup ke-${position}. Menunggu giliran sebelumnya selesai...`)
    } else {
      await reply(hasMedia ? '⏳ Sedang diproses...' : '⏳ Mengunduh & memproses media...')
    }
    await promise
    return true
  }

  if (cmd === 'sac') {
    if (!target && !link) {
      await reply(SAC_HELP)
      return true
    }

    const currentItem = target
      ? { kind: 'file', type: target.type, animated: target.animated, dl: target.dl }
      : { kind: 'link', url: link }

    const prev = sndPending.get(pendKey)
    if (!prev || Date.now() - prev.at > SND_PENDING_TTL) {
      sndPending.set(pendKey, { item: currentItem, at: Date.now() })
      const label = currentItem.kind === 'link' ? '🔗 Link' : currentItem.type === 'audio' ? '🎧 Audio' : '🖼️ Media'
      await reply(`✅ ${label} pertama disimpan!\nSekarang kirim/reply pasangannya dengan *.sac* untuk digabungkan.`)
      return true
    }

    sndPending.delete(pendKey)
    const firstItem = prev.item
    const secondItem = currentItem

    const { promise, position } = sndEnqueueGroup(groupId, async () => {
      try {
        const resolveItem = async (it) => {
          if (it.kind === 'link') {
            const dl = await sndDownloadLink(it.url)
            return { type: dl.type, animated: dl.animated, buf: dl.buf, audioBuf: dl.audioBuf || null }
          }
          return { type: it.type, animated: it.animated, buf: await download(it.dl), audioBuf: null }
        }

        const [a, b] = await Promise.all([resolveItem(firstItem), resolveItem(secondItem)])

        let mediaPart = null
        let audioPart = null

        if (a.type === 'audio' && b.type !== 'audio') {
          audioPart = a
          mediaPart = b
        } else if (b.type === 'audio' && a.type !== 'audio') {
          mediaPart = a
          audioPart = b
        } else if (a.type === 'audio' && b.type === 'audio') {
          throw new Error('keduanya adalah audio!')
        } else if ((a.type === 'image' || a.type === 'sticker') && b.type === 'video') {
          mediaPart = a
          audioPart = b
        } else if ((b.type === 'image' || b.type === 'sticker') && a.type === 'video') {
          mediaPart = b
          audioPart = a
        } else {
          mediaPart = a
          audioPart = b
        }

        const audioBuffer = audioPart.audioBuf || audioPart.buf
        await sndSend(sock, groupId, m, await sndMerge(mediaPart, audioBuffer, DEFAULT_PACK_NAME))
      } catch (e) {
        console.error('.sac gagal |', e?.message || e)
        await reply('❌ Gagal menggabungkan.\n' + sndFriendly(e))
      }
    })

    if (position > 0) {
      await reply(`⏳ Masuk antrean grup ke-${position}. Menunggu giliran sebelumnya selesai...`)
    } else {
      await reply('⏳ Menggabungkan media & audio...')
    }
    await promise
    return true
  }

  return false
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
      console.log('Bot aktif ✅ (anti-link whitelist + anti status grup + anti saluran + anti kudeta + antispam + bansticker fix + to tanpa spasi + sticker audio converter)')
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
          await sock.sendMessage(groupId, {
            delete: { remoteJid: groupId, fromMe: false, id, participant: m.key.participant },
          })
        } catch {}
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
      } catch {}
      for (const id of innerKeyIds(m.message)) if (id !== m.key.id) await tryDelete(id)
    } else {
      await sock.sendMessage(groupId, { delete: m.key }).catch(() => {})
    }

    const tag = '@' + sender.split('@')[0]
    if (type === 'status') {
      await sock.sendMessage(groupId, { text: kickText(tag), mentions: [sender] })
      await sock.groupParticipantsUpdate(groupId, [sender], 'remove')
      return
    }

    if (type === 'spam_chat' || type === 'spam_sticker' || type === 'bansticker') {
      const k = `${groupId}:${sender}:${type}`
      if (Date.now() - (spamWarnAt.get(k) || 0) < SPAM_WARN_COOLDOWN) return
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
        const rawText =
          msg.conversation ||
          msg.extendedTextMessage?.text ||
          msg.imageMessage?.caption ||
          msg.videoMessage?.caption ||
          innerMsg.documentMessage?.caption ||
          ''

        const text = rawText.trim()
        const sender = m.key.participant || m.participant
        const senderAllIds = [sender, m.key.participantAlt, m.key.participantPn]

        recordUserStickerMsg(groupId, senderAllIds, m)

        let meta = null
        try {
          meta = await sock.groupMetadata(groupId)
        } catch {}

        const norm = (j = '') => j.split(':')[0].split('@')[0]
        const admins = meta ? meta.participants.filter((p) => p.admin) : []
        const isAdmin = (ids) =>
          admins.some((p) => {
            const adminIds = [p.id, p.phoneNumber, p.lid].filter(Boolean).map(norm)
            return ids.filter(Boolean).map(norm).some((x) => adminIds.includes(x))
          })

        const botIsAdmin = meta ? isAdmin([sock.user.id, sock.user.lid]) : false
        const senderIsAdmin = meta ? isAdmin(senderAllIds) : false

        // Cek apakah user di-ban kirim stiker (termasuk stiker bersuara / audioStickerMessage)
        const isStickerMsg = isAnyStickerMessage(msg)
        const isUserBannedStk = !senderIsAdmin && isStickerMsg && isUserStickerBanned(groupId, senderAllIds, meta)

        // Jika di-ban stiker, langsung hapus stiker dan blokir dari command apapun
        if (isUserBannedStk) {
          if (botIsAdmin) {
            await punish({
              groupId, m, sender, type: 'bansticker',
              warnText: (tag) => `🚫 ${tag}, kamu dilarang mengirim stiker apapun di grup ini!`,
            })
          }
          continue
        }

        if (await handleMenuCommand(sock, m, groupId, text)) continue
        if (await handleBanSticker(sock, m, groupId, text)) continue
        if (await handleSapCommands(sock, m, groupId, text)) continue
        if (await handleBratCommands(sock, m, groupId, text)) continue
        if (await handleToCommand(sock, m, groupId, text)) continue
        if (await handleSoundSticker(sock, m, groupId, text)) continue

        const isStatus = isGroupStatus(msg)
        const isChannel = !isStatus && isFromChannel(msg)
        const isMention = !isStatus && !isChannel && countMentions(msg) >= MENTION_LIMIT
        const isLink = !isStatus && !isChannel && !isMention && hasBlockedLink(rawText)
        const stkSpamKind = !isStatus && trackStickerSpam(groupId, sender, msg)
        const chatSpamKind = !isStatus && !stkSpamKind && trackChatSpam(groupId, sender, msg, rawText)

        if (!isStatus && !isChannel && !isMention && !isLink && !stkSpamKind && !chatSpamKind) continue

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
