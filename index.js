// ───────────── part1.js ─────────────
// WhatsApp Bot (Baileys) — F4ii Bot
// Moderasi otomatis : anti-link, anti status grup, anti saluran, anti kudeta, anti mention, antispam
// Stiker & media (semua grup & PC) : .sa .sac .sapnew .sap .saplist .sapdelete .slide .f4ii .menu
//                                .toimg .tovideo .togif .tolive .tomp3 .tovn .brat .bratvid
// Butuh: npm i   (daftar modul ada di package.json)
// Jalankan: node index.js (login pairing code ke nomor bot)
// Pengaturan opsional lewat variabel lingkungan (lihat README): USE_FORK, DEBUG, SND_MAX_SECONDS, COOKIES_B64, ...

// Fork @itsliaaa/baileys = drop-in Baileys v7 + dukungan Stiker Audio (audioStickerMessage) & Paket Stiker (stickerPack)
let baileys
try { baileys = process.env.USE_FORK === '0' ? require('@whiskeysockets/baileys') : require('@itsliaaa/baileys') } catch (e) { console.error('load baileys gagal |', e?.message || e); baileys = require('@whiskeysockets/baileys') }
const makeWASocket = baileys.makeWASocket || baileys.default
const { useMultiFileAuthState, DisconnectReason, Browsers, fetchLatestBaileysVersion } = baileys
const newId = () => (baileys.generateMessageIDV2 || baileys.generateMessageID)()
const pino = require('pino')
const fs = require('fs')
const sndPath = require('path')

// Volume Railway (kalau dipasang) ada di /data. Kalau /data tidak bisa ditulis, data disimpan di folder aplikasi.
const DATA_DIR = (() => {
  if (fs.existsSync('/data')) {
    try { fs.accessSync('/data', fs.constants.W_OK); return '/data' } catch {}
  }
  return '.'
})()
const PHONE_NUMBER = process.env.PHONE_NUMBER || ''
const envInt = (name, def, min, max) => {
  const n = parseInt(process.env[name], 10)
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def
}
const DEBUG = process.env.DEBUG === '1'
const MAX_WARN = 1
const MENTION_LIMIT = 5
const SPAM_MAX = 5
const SPAM_WINDOW = 8000
const DUP_MAX = 2
const DUP_WINDOW = 30000
const ANTISPAM_CHAT = true
const ANTISPAM_STICKER = true
const SPAM_WARN_COOLDOWN = 30000

// Grup utama (tetap diizinkan untuk chat pribadi walau daftar anggota belum termuat)
const TARGET_GROUPS = [
  '120363423600392448@g.us', // GB Sticker Audio²
  '120363420363938385@g.us'  // Percobaan
]

fs.mkdirSync(DATA_DIR, { recursive: true })

// Baca JSON dengan aman: kalau file rusak, simpan salinannya sebagai .rusak lalu mulai dari data kosong
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) ?? (typeof fallback === 'function' ? fallback() : fallback) }
  catch (e) {
    if (e.code !== 'ENOENT') {
      console.error(`File ${sndPath.basename(file)} rusak (${e.message}) — disimpan salinannya, data direset.`)
      try { fs.copyFileSync(file, `${file}.rusak-${Date.now()}`) } catch {}
    }
    return typeof fallback === 'function' ? fallback() : fallback
  }
}
// Tulis JSON secara atomik (tulis ke .tmp lalu ganti nama) supaya tidak setengah jadi kalau proses mati
function writeJson(file, data) {
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2))
  fs.renameSync(tmp, file)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function withTimeout(promise, ms, label = 'operasi') {
  let t
  const guard = new Promise((_, reject) => { t = setTimeout(() => reject(new Error(`${label} timeout`)), ms) })
  return Promise.race([promise, guard]).finally(() => clearTimeout(t))
}

const DB = `${DATA_DIR}/warns.json`
const warns = readJson(DB, {})
const save = () => writeJson(DB, warns)

const LINK_REGEX = /(chat\.whatsapp\.com|api\.whatsapp\.com|wa\.me|wa\.link|whatsapp\.com\/(channel|invite))\/?\S*/i

// Pembungkus pesan yang isinya pesan lain (ephemeral, view once, stiker audio, anak Live Photo, dll.)
const WRAPPER_KEYS = [
  'ephemeralMessage', 'viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension',
  'documentWithCaptionMessage', 'editedMessage', 'audioStickerMessage', 'associatedChildMessage',
  'lottieStickerMessage', 'limitSharingMessage', 'spoilerMessage', 'botForwardedMessage', 'eventCoverImage',
]
function unwrap(msg) {
  let x = msg
  for (let i = 0; i < 6 && x && typeof x === 'object'; i++) {
    const k = WRAPPER_KEYS.find((w) => x[w]?.message)
    if (!k) break
    x = x[k].message
  }
  return x
}
// Isi terdalam yang dipakai handler: pembungkus grup-status dibiarkan apa adanya (ditangani isGroupStatus)
const sndInner = (message) => unwrap(message) || message || {}

function isGroupStatus(message) {
  const layers = [message, unwrap(message)].filter(Boolean)
  const wrapper = layers.find((l) => Object.keys(l).some((k) => /^groupStatusMessage/i.test(k)))
  if (wrapper) {
    const inner = wrapper[Object.keys(wrapper).find((k) => /^groupStatusMessage/i.test(k))]?.message
    const innerUnwrapped = inner && (unwrap(inner) || inner)
    if (innerUnwrapped?.protocolMessage) return false
    return true
  }
  const walk = (o, d = 0) => {
    if (!o || typeof o !== 'object' || d > 10) return false
    const isReply = !!(o.stanzaId || o.quotedMessage)
    if (!isReply) {
      if (o.isGroupStatus === true) return true
      if (Array.isArray(o.statusAttributions) && o.statusAttributions.some((a) => a?.type === 'GROUP_STATUS' || a?.groupStatus)) return true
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

const spamLog = new Map()
const spamWarnAt = new Map()
setInterval(() => {
  const now = Date.now()
  for (const [k, arr] of spamLog) if (!arr.length || now - arr[arr.length - 1].t > DUP_WINDOW) spamLog.delete(k)
}, 60000).unref()

const SYSTEM_TYPES = [
  'protocolMessage', 'senderKeyDistributionMessage', 'messageContextInfo',
  'stickerPackMessage', 'pollUpdateMessage', 'reactionMessage',
  'keepInChatMessage', 'encReactionMessage', 'pinInChatMessage', 'deviceSentMessage',
  'groupStatusMessage', 'groupStatusMessageV2'
]

function trackSpam(groupId, sender, message, text) {
  const inner = unwrap(message) || message
  if (SYSTEM_TYPES.some((t) => inner[t])) return false

  const stk = inner.stickerMessage
  const isMedia = !!(inner.imageMessage || inner.videoMessage || inner.documentMessage || inner.audioMessage)
  const isText = !!(inner.conversation || inner.extendedTextMessage?.text)
  if (!stk && !isMedia && !isText) return false

  const kind = stk ? 'sticker' : 'chat'
  if (kind === 'chat' && !ANTISPAM_CHAT) return false
  if (kind === 'sticker' && !ANTISPAM_STICKER) return false

  const cleanText = (text || '').trim().toLowerCase()
  if (kind === 'chat' && !stk && !isMedia && !cleanText) return false

  const now = Date.now()
  const key = `${groupId}:${String(sender).split(':')[0].split('@')[0]}:${kind}`
  const arr = (spamLog.get(key) || []).filter((x) => now - x.t < DUP_WINDOW)

  const raw = stk ? stk.fileSha256 || stk.fileEncSha256 || stk.mediaKey : null
  let sig = ''
  if (stk) {
    sig = raw ? 'stk:' + Buffer.from(raw).toString('base64') : 'stk:' + (stk.directPath || stk.url || '')
  } else if (isMedia && !cleanText) {
    sig = ''
  } else {
    sig = cleanText
  }

  arr.push({ t: now, sig })
  spamLog.set(key, arr)

  const dup = sig ? arr.filter((x) => x.sig === sig).length : 0
  if (dup >= DUP_MAX) return { kind: kind + '-dup', dup: true }
  if (arr.filter((x) => now - x.t < SPAM_WINDOW).length > SPAM_MAX) return { kind: kind + '-flood', dup: false }
  return false
}

function wrapperName(message) {
  for (const l of [message, unwrap(message)]) {
    const k = l && Object.keys(l).find((x) => /^groupStatusMessage/i.test(x))
    if (k) return k
  }
  return 'groupStatusMessageV2'
}

function innerKeyIds(message) {
  const ids = new Set()
  const wrapper = Object.entries(unwrap(message) || message).find(([k]) => /^groupStatusMessage/i.test(k))?.[1]
  const walk = (o, d = 0) => {
    if (!o || typeof o !== 'object' || d > 8) return
    if (o.key?.id) ids.add(o.key.id)
    for (const v of Object.values(o)) walk(v, d + 1)
  }
  walk(wrapper)
  return [...ids]
}

// ───────────── part2.js ─────────────
// ═══════════════ STIKER AUDIO & MEDIA ═══════════════
const STICKER_NAME = 'Sticker By F4ii : https://whatsapp.com/channel/0029VbEGaLG77qVQFjZ2yx1T'
const STICKER_AUTHOR = 'F4ii'
const SND_MAX_INPUT_MB = envInt('SND_MAX_INPUT_MB', 20, 1, 100)
const SND_MAX_INPUT = SND_MAX_INPUT_MB * 1048576
const SND_MAX_WEBP_KB = envInt('SND_MAX_WEBP_KB', 900, 100, 2000)
// Batas durasi satu stiker audio (detik). .sa dN tidak bisa melebihi angka ini supaya aman di server kecil.
const SND_MAX_SECONDS = envInt('SND_MAX_SECONDS', 10, 2, 30)
const SND_PENDING_TTL = 3 * 60 * 1000
const SND_COOLDOWN = 8000
const SAP_MAX_LINKS = 10
// Batas waktu satu pekerjaan berat (unduh + encode). Kalau lewat, proses ffmpeg/yt-dlp dibunuh.
const SND_JOB_TIMEOUT = envInt('SND_JOB_TIMEOUT', 150000, 20000, 600000)
const SND_MAX_QUEUE = 5

const sndOs = require('os')
const sndCrypto = require('crypto')
const { spawn: sndSpawn } = require('child_process')
const sndDns = require('dns').promises
let SND_FFMPEG = 'ffmpeg'
try { SND_FFMPEG = require('ffmpeg-static') || 'ffmpeg' } catch {}
const sndLogger = pino({ level: 'silent' })
const SND_UA = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Mobile Safari/537.36'
const sndNorm = (j = '') => String(j).split(':')[0].split('@')[0]
const sndSha = (buf) => sndCrypto.createHash('sha256').update(buf).digest('hex')
const sndVarint = (n) => {
  const o = []
  while (n > 127) { o.push((n & 127) | 128); n >>>= 7 }
  o.push(n)
  return Buffer.from(o)
}
// Jumlah thread ffmpeg: maksimal 2 supaya tidak menyandera CPU di Railway Free Tier
const SND_THREADS = Math.max(1, Math.min(envInt('SND_THREADS', 2, 1, 4), sndOs.cpus().length || 1))
const sndTh = ['-threads', String(SND_THREADS)]

// Error berkode: kode dipakai sndFriendly() untuk menerjemahkan jadi pesan yang jelas
function sndFail(code, message) {
  const e = new Error(message || code)
  e.code = code
  return e
}

// ── Proto stiker audio ──
let sndPatched = false
function sndScanField(raw, field) {
  let i = 0
  const varint = () => {
    let r = 0, sh = 0, b
    do {
      if (i >= raw.length) throw new Error('eof')
      b = raw[i++]
      r += (b & 127) * 2 ** sh
      sh += 7
    } while (b & 128)
    return r
  }
  while (i < raw.length) {
    const tag = varint()
    const f = Math.floor(tag / 8)
    const wt = tag % 8
    if (wt === 0) varint()
    else if (wt === 1) i += 8
    else if (wt === 5) i += 4
    else if (wt === 2) {
      const len = varint()
      if (f === field) return raw.subarray(i, i + len)
      i += len
    } else throw new Error('wiretype')
  }
  return null
}
// Dipakai hanya kalau library belum mengenal field stiker audio (@whiskeysockets/baileys versi lama).
// Di @itsliaaa/baileys 0.5.6 kedua field sudah ada, jadi fungsi ini tidak melakukan apa-apa.
function patchSoundStickerProto() {
  try {
    const Msg = baileys.proto.Message
    const Sticker = Msg.StickerMessage
    const Audio = Msg.AudioMessage
    const supportedEnc = (T, obj) => {
      try { return T.encode(T.create(obj)).finish().length > 0 } catch { return false }
    }
    if (!supportedEnc(Sticker, { audioMessage: { ptt: true } })) {
      const orig = Sticker.encode
      Sticker.encode = function (m, w) {
        w = orig.call(this, m, w)
        if (m && m.audioMessage) w.uint32(210).bytes(Audio.encode(m.audioMessage).finish())
        return w
      }
    }
    if (!supportedEnc(Msg, { audioStickerMessage: { message: { conversation: 'x' } } })) {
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
    const sliceOf = (reader, length) => {
      if (reader && reader.buf && typeof reader.pos === 'number') return reader.buf.subarray(reader.pos, length === undefined ? reader.len : reader.pos + length)
      return length === undefined ? reader : reader.subarray(0, length)
    }
    {
      const orig = Sticker.decode
      Sticker.decode = function (reader, length, ...rest) {
        let raw = null
        try { raw = sliceOf(reader, length) } catch {}
        const m = orig.call(this, reader, length, ...rest)
        try {
          const au = raw && !m.audioMessage ? sndScanField(raw, 26) : null
          if (au) m.audioMessage = Audio.decode(au)
        } catch {}
        return m
      }
    }
    {
      const orig = Msg.decode
      Msg.decode = function (reader, length, ...rest) {
        let raw = null
        try { raw = sliceOf(reader, length) } catch {}
        const m = orig.call(this, reader, length, ...rest)
        try {
          const b = raw && !m.audioStickerMessage ? sndScanField(raw, 134) : null
          const fp = b && sndScanField(b, 1)
          if (fp) m.audioStickerMessage = { message: Msg.decode(fp) }
        } catch {}
        return m
      }
    }
    {
      const o1 = Msg.fromObject
      Msg.fromObject = function (o) {
        const m = o1.call(this, o)
        if (o && o.audioStickerMessage && !m.audioStickerMessage) m.audioStickerMessage = o.audioStickerMessage
        return m
      }
      const o2 = Sticker.fromObject
      Sticker.fromObject = function (o) {
        const m = o2.call(this, o)
        if (o && o.audioMessage && !m.audioMessage) m.audioMessage = o.audioMessage
        return m
      }
    }
    sndPatched = true
  } catch (e) { console.error('patch stiker audio gagal |', e?.message || e) }
  return sndPatched
}

function sndAddExif(buf, name = STICKER_NAME, publisher = STICKER_AUTHOR) {
  try {
    if (buf.length < 20 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') return buf
    const chunks = []
    for (let p = 12; p + 8 <= buf.length;) {
      const id = buf.toString('ascii', p, p + 4)
      const sz = buf.readUInt32LE(p + 4)
      chunks.push({ id, data: buf.subarray(p + 8, p + 8 + sz) })
      p += 8 + sz + (sz & 1)
    }
    const rest = chunks.filter((c) => c.id !== 'EXIF' && c.id !== 'VP8X')
    let vp8x = chunks.find((c) => c.id === 'VP8X')
    if (vp8x) vp8x = { id: 'VP8X', data: Buffer.from(vp8x.data) }
    else {
      const first = rest.find((c) => c.id === 'VP8 ' || c.id === 'VP8L')
      if (!first) return buf
      let w, h, alpha = 0
      if (first.id === 'VP8 ') {
        w = first.data.readUInt16LE(6) & 0x3fff
        h = first.data.readUInt16LE(8) & 0x3fff
      } else {
        const v = first.data.readUInt32LE(1)
        w = (v & 0x3fff) + 1
        h = ((v >>> 14) & 0x3fff) + 1
        alpha = (v >>> 28) & 1
      }
      const d = Buffer.alloc(10)
      d[0] = alpha ? 0x10 : 0
      d.writeUIntLE(w - 1, 4, 3)
      d.writeUIntLE(h - 1, 7, 3)
      vp8x = { id: 'VP8X', data: d }
    }
    vp8x.data[0] |= 0x08
    const json = Buffer.from(JSON.stringify({
      'sticker-pack-id': sndCrypto.randomBytes(16).toString('hex'),
      'sticker-pack-name': name,
      'sticker-pack-publisher': publisher,
      emojis: [],
    }), 'utf8')
    const head = Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00, 0x00, 0x00, 0x16, 0x00, 0x00, 0x00])
    const exif = Buffer.concat([head, json])
    exif.writeUInt32LE(json.length, 14)
    const parts = []
    for (const c of [vp8x, ...rest, { id: 'EXIF', data: exif }]) {
      const h = Buffer.alloc(8)
      h.write(c.id, 0, 'ascii')
      h.writeUInt32LE(c.data.length, 4)
      parts.push(h, c.data)
      if (c.data.length & 1) parts.push(Buffer.alloc(1))
    }
    const body = Buffer.concat(parts)
    const head2 = Buffer.alloc(12)
    head2.write('RIFF', 0, 'ascii')
    head2.writeUInt32LE(4 + body.length, 4)
    head2.write('WEBP', 8, 'ascii')
    return Buffer.concat([head2, body])
  } catch { return buf }
}

// ── Jalankan proses eksternal (ffmpeg / yt-dlp) dengan batas waktu ──
// Proses dijalankan sebagai pemimpin grup proses sendiri, jadi saat timeout semua anaknya (ffmpeg milik yt-dlp) ikut mati
const sndProcs = new Set()
function sndKill(p) {
  try { if (p.pid) process.kill(-p.pid, 'SIGKILL') } catch {}
  try { p.kill('SIGKILL') } catch {}
}
function sndAbortAll() { for (const p of [...sndProcs]) sndKill(p) }
function sndSpawnProc(cmd, args, { timeoutMs = 120000, maxErr = 16384 } = {}) {
  return new Promise((resolve, reject) => {
    let p
    const name = sndPath.basename(String(cmd))
    try {
      p = sndSpawn(cmd, args, { detached: sndOs.platform() !== 'win32', stdio: ['ignore', 'ignore', 'pipe'] })
    } catch (e) { return reject(sndFail('spawn', `${name} tidak bisa dijalankan: ${e.message}`)) }
    let err = '', timedOut = false
    sndProcs.add(p)
    const t = setTimeout(() => { timedOut = true; sndKill(p) }, timeoutMs)
    p.stderr?.on('data', (d) => { if (err.length < maxErr) err += d })
    p.on('error', (e) => { clearTimeout(t); sndProcs.delete(p); reject(sndFail('spawn', `${name} tidak bisa dijalankan: ${e.message}`)) })
    p.on('close', (code, signal) => { clearTimeout(t); sndProcs.delete(p); resolve({ code, signal, err, timedOut }) })
  })
}
async function sndRun(args, timeoutMs = 120000) {
  const r = await sndSpawnProc(SND_FFMPEG, ['-hide_banner', '-loglevel', 'error', ...args], { timeoutMs })
  if (r.code === 0) return
  if (r.timedOut) throw sndFail('timeout', 'ffmpeg timeout')
  if (r.signal) throw sndFail('killed', `ffmpeg dihentikan paksa (${r.signal}) — kemungkinan server kehabisan memori`)
  throw sndFail('ffmpeg', r.err.split('\n').map((x) => x.trim()).filter(Boolean).slice(-2).join(' | ').slice(0, 300) || 'ffmpeg exit ' + r.code)
}
async function sndProbe(file) {
  const r = await sndSpawnProc(SND_FFMPEG, ['-hide_banner', '-i', file], { timeoutMs: 30000, maxErr: 65536 })
  const err = r.err
  const d = err.match(/Duration: (\d+):(\d+):(\d+\.\d+)/)
  return {
    ok: /Input #0,/.test(err),
    audio: /Stream #.*Audio:/.test(err),
    video: /Stream #.*Video:/.test(err),
    seconds: d ? +d[1] * 3600 + +d[2] * 60 + +d[3] : 0,
  }
}
async function sndWithTmp(fn) {
  const dir = fs.mkdtempSync(sndPath.join(sndOs.tmpdir(), 'snd-'))
  try { return await fn(dir) } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}
// Bersihkan sisa folder sementara dari proses sebelumnya yang mati mendadak
function sndCleanTmp() {
  try {
    for (const d of fs.readdirSync(sndOs.tmpdir())) if (/^snd-/.test(d)) {
      try { fs.rmSync(sndPath.join(sndOs.tmpdir(), d), { recursive: true, force: true }) } catch {}
    }
  } catch {}
}
// Tinggi suara (0..1) dari file WAV 16-bit; dipakai untuk mendeteksi video yang audionya hening
function sndWavPeak(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 44) return 0
  let p = 12
  while (p + 8 <= buf.length) {
    const id = buf.toString('ascii', p, p + 4), sz = buf.readUInt32LE(p + 4)
    if (id === 'data') {
      const end = Math.min(buf.length, p + 8 + sz)
      let peak = 0
      for (let i = p + 8; i + 1 < end; i += 2) { const v = Math.abs(buf.readInt16LE(i)); if (v > peak) peak = v }
      return peak / 32768
    }
    p += 8 + sz + (sz & 1)
  }
  return 0
}

// ── Pipeline video → stiker ──
const SND_FIT = 'scale=512:512:force_original_aspect_ratio=increase,crop=512:512,format=yuv420p'
const sndIsAnimatedWebp = (b) => !!b && b.length > 21 && b.toString('ascii', 12, 16) === 'VP8X' && (b[20] & 0x02) !== 0

// Durasi potongan: default sepanjang video (maks SND_MAX_SECONDS); .sa dN memaksa N detik (tetap dijepit ke batas)
function sndClipSeconds(srcSecs, forceSecs = 0) {
  const want = forceSecs > 0 ? Math.min(SND_MAX_SECONDS, Math.max(1, forceSecs)) : SND_MAX_SECONDS
  let secs, loop = false
  if (!(srcSecs > 0)) secs = forceSecs > 0 ? want : SND_MAX_SECONDS
  else if (forceSecs > 0) { secs = want; loop = want > srcSecs + 0.25 }
  else secs = Math.min(srcSecs, SND_MAX_SECONDS)
  return { secs: Math.max(0.5, Math.round(secs * 100) / 100), loop }
}

// Tangga kualitas WebP animasi: [fps, kualitas]. Kalau hasilnya masih terlalu besar, turun satu (atau dua) anak tangga.
function sndWebpSteps(secs) {
  const f = secs <= 10 ? 15 : 12
  return [[f, 40], [f, 30], [f, 22], [Math.max(8, f - 3), 16], [8, 12]]
}
// Encode WebP animasi. Kalau wav diisi, audio ikut diekstrak di proses yang sama (video hanya didekode sekali).
async function sndEncodeWebp(inp, webp, secs, { wav = null, loop = false } = {}) {
  const limit = SND_MAX_WEBP_KB * 1024
  const steps = sndWebpSteps(secs)
  let i = 0
  for (;;) {
    const [fps, q] = steps[i]
    const withAudio = i === 0 && !!wav
    await sndRun([
      '-y', ...sndTh, ...(loop ? ['-stream_loop', '-1'] : []), '-i', inp,
      '-t', String(secs), '-map', '0:v:0', '-an', '-sn', '-vf', `fps=${fps},${SND_FIT}`,
      '-c:v', 'libwebp', '-lossless', '0', '-q:v', String(q), '-compression_level', '4', '-loop', '0', webp,
      ...(withAudio ? ['-t', String(secs), '-map', '0:a:0', '-vn', '-ac', '1', '-ar', '48000', '-c:a', 'pcm_s16le', wav] : []),
    ])
    const size = fs.statSync(webp).size
    if (size <= limit || i >= steps.length - 1) {
      if (size > limit) console.log(`stiker ${Math.round(secs)} detik masih ${Math.round(size / 1024)} KB di langkah terakhir`)
      return size
    }
    i = Math.min(steps.length - 1, i + (size / limit > 1.7 ? 2 : 1))
  }
}
const sndStaticWebp = (inp, out) => sndRun(['-y', ...sndTh, '-i', inp, '-frames:v', '1', '-vf', SND_FIT, '-c:v', 'libwebp', '-lossless', '0', '-q:v', '75', out])

async function sndOpus(inp, out, secs) {
  const d = (await sndProbe(inp)).seconds
  const loop = d >= 0.3 && d < secs - 0.05
  await sndRun(['-y', ...sndTh, ...(loop ? ['-stream_loop', '-1'] : []), '-i', inp, '-t', String(secs), '-c:a', 'libopus', '-b:a', '32k', out])
  return d
}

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
  } catch { return false }
}
const sndFindUrl = (t) => (String(t || '').match(/https?:\/\/[^\s<>"']+/i) || [])[0]
const sndFindUrls = (t) => [...new Set(String(t || '').match(/https?:\/\/[^\s<>"']+/gi) || [])]
const sndIsTikTok = (u) => { try { return /(^|\.)tiktok\.com$/i.test(new URL(u).hostname) } catch { return false } }
const sndHost = (u) => { try { return new URL(u).hostname } catch { return '' } }

// Unduh HTTP: redirect diikuti manual dan tiap lompatan dicek (anti SSRF), ukuran dibatasi, dibaca bertahap
async function sndHttp(url, { timeoutMs = 30000, maxBytes = SND_MAX_INPUT, headers = {}, as = 'buf', redirects = 5 } = {}) {
  let cur = url
  for (let hop = 0; hop <= redirects; hop++) {
    if (!(await sndSafeUrl(cur))) throw sndFail('unsafe', 'alamat file tidak diizinkan')
    let r
    try {
      r = await fetch(cur, { headers: { 'user-agent': SND_UA, ...headers }, signal: AbortSignal.timeout(timeoutMs), redirect: 'manual' })
    } catch (e) { throw sndFail(/timeout|abort/i.test(e.message) ? 'timeout' : 'network', 'gagal terhubung ke server (' + (e.cause?.code || e.message) + ')') }
    if ([301, 302, 303, 307, 308].includes(r.status)) {
      const loc = r.headers.get('location')
      try { await r.body?.cancel() } catch {}
      if (!loc) throw sndFail('http', 'redirect tanpa tujuan')
      cur = new URL(loc, cur).toString()
      continue
    }
    if (!r.ok) { try { await r.body?.cancel() } catch {}; throw sndFail('http', 'HTTP ' + r.status, { status: r.status }) }
    const total = Number(r.headers.get('content-length') || 0)
    if (total > maxBytes) { try { await r.body?.cancel() } catch {}; throw sndFail('toolarge', `file terlalu besar (${(total / 1048576).toFixed(1)} MB, maks ${Math.round(maxBytes / 1048576)} MB)`) }
    const chunks = []
    let n = 0
    if (r.body) {
      const reader = r.body.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        n += value.length
        if (n > maxBytes) { try { await reader.cancel() } catch {}; throw sndFail('toolarge', `file terlalu besar (maks ${Math.round(maxBytes / 1048576)} MB)`) }
        chunks.push(value)
      }
    }
    const buf = Buffer.concat(chunks)
    if (!buf.length) throw sndFail('empty', 'server mengirim file kosong')
    if (as === 'json') { try { return JSON.parse(buf.toString('utf8')) } catch { throw sndFail('badjson', 'jawaban server bukan JSON') } }
    if (as === 'text') return buf.toString('utf8')
    return buf
  }
  throw sndFail('http', 'terlalu banyak redirect')
}

// ── Tautan pendek ──
const SHORT_HOSTS = /(^|\.)(vt\.tiktok\.com|vm\.tiktok\.com|t\.tiktok\.com|m\.tiktok\.com|t\.co|youtu\.be|fb\.watch|fb\.com|goo\.gl|bit\.ly|tinyurl\.com|ow\.ly|is\.gd|cutt\.ly|pin\.it|instagr\.am|rebrand\.ly|shorturl\.at)$/i
// Ikuti redirect tautan pendek (vt.tiktok.com dll) sampai ke URL aslinya. Gagal ikuti = pakai URL apa adanya.
async function sndResolve(url, depth = 0) {
  if (depth >= 6) return url
  const host = sndHost(url)
  if (!host) return url
  let isTikTokShort = false
  try { isTikTokShort = /(^|\.)(vt|vm|t|m|www)\.tiktok\.com$/i.test(host) && !/\/(video|photo)\/\d+/.test(new URL(url).pathname) } catch {}
  if (!SHORT_HOSTS.test(host) && !isTikTokShort) return url
  if (!(await sndSafeUrl(url))) return url
  try {
    const r = await fetch(url, { headers: { 'user-agent': SND_UA }, redirect: 'manual', signal: AbortSignal.timeout(12000) })
    try { await r.body?.cancel() } catch {}
    const loc = r.headers.get('location')
    if (loc) return sndResolve(new URL(loc, url).toString(), depth + 1)
  } catch {}
  return url
}

// ── Slideshow foto → video (untuk posting foto TikTok) ──
function sndSlideshow(images, audioBuf, forceSecs = 0) {
  return sndWithTmp(async (dir) => {
    const n = images.length
    const d = forceSecs > 0 ? forceSecs / n : Math.max(1.2, Math.min(3.0, 60 / n))
    let list = ''
    images.forEach((b, i) => {
      const f = sndPath.join(dir, `i${i}.img`)
      fs.writeFileSync(f, b)
      list += `file '${f}'\nduration ${d}\n`
    })
    list += `file '${sndPath.join(dir, `i${n - 1}.img`)}'\n`
    const lf = sndPath.join(dir, 'list.txt')
    fs.writeFileSync(lf, list)
    const out = sndPath.join(dir, 'slide.mp4')
    const aud = sndPath.join(dir, 'a.bin')
    if (audioBuf) fs.writeFileSync(aud, audioBuf)

    const probeAud = audioBuf ? (await sndProbe(aud)).seconds : 0
    const finalDur = forceSecs > 0 ? forceSecs : (audioBuf ? Math.min(probeAud || SND_MAX_SECONDS, SND_MAX_SECONDS) : Math.min(n * d, SND_MAX_SECONDS))

    await sndRun([
      '-y', ...sndTh, '-f', 'concat', '-safe', '0', '-i', lf, ...(audioBuf ? ['-i', aud] : []), '-t', String(finalDur),
      '-vf', 'scale=720:1280:force_original_aspect_ratio=decrease,pad=720:1280:(ow-iw)/2:(oh-ih)/2:black,setsar=1,fps=15,format=yuv420p',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', ...(audioBuf ? ['-c:a', 'aac', '-shortest'] : ['-an']), '-movflags', '+faststart', out,
    ])
    return fs.readFileSync(out)
  })
}

// ── TikTok lewat tikwm ──
// Ambil ID video dari bentuk URL TikTok apa pun (@user/video/ID, @user/photo/ID, i18n/share/video/ID, t.tiktok.com/ID)
function sndTikTokId(u) {
  try {
    const url = new URL(u)
    const m = url.pathname.match(/\/(?:video|photo)\/(\d{15,22})/) || url.pathname.match(/\/(\d{17,22})\/?$/) || url.search.match(/[?&](?:item_id|video_id)=(\d{15,22})/)
    return m ? m[1] : null
  } catch { return null }
}
// tikwm hanya mau URL berbentuk www.tiktok.com/...; tautan pendek vt.tiktok.com harus di-resolve dulu.
async function sndTikwm(url, timeoutMs = 35000) {
  const j = await sndHttp('https://www.tikwm.com/api/?hd=1&url=' + encodeURIComponent(url), { timeoutMs, maxBytes: 12 * 1048576, as: 'json' })
  if (!j || j.code !== 0 || !j.data) throw sndFail('tiktok', String(j?.msg || 'tikwm gagal').slice(0, 120))
  const d = j.data
  const images = Array.isArray(d.images) ? d.images.filter(Boolean) : []
  if (images.length) return { type: 'slideshow', imgs: images, music: d.music || d.music_info?.play || null, count: images.length, base: 'https://www.tiktok.com' }
  const v = d.play || d.hdplay || d.wmplay
  if (!v) throw sndFail('tiktok', 'tikwm: tidak ada video')
  // pakai versi biasa dulu (lebih kecil & cepat), bukan HD — untuk stiker 512px sudah cukup
  return { type: 'video', buf: await sndHttp(v, { timeoutMs: 60000 }), count: 1, title: d.title || '' }
}

// ── yt-dlp (YouTube, Instagram, Facebook, X, Pinterest, dll) ──
// Cookie opsional (format Netscape "cookies.txt") untuk situs yang butuh login: COOKIES_FILE (path) atau COOKIES_B64 (isi file base64)
let sndCookies = null
function sndCookieFile() {
  if (sndCookies !== null) return sndCookies
  try {
    const p = process.env.COOKIES_FILE
    if (p && fs.existsSync(p)) return (sndCookies = p)
    const b64 = process.env.COOKIES_B64
    if (b64) {
      const dest = sndPath.resolve(DATA_DIR, 'cookies.txt')
      const buf = Buffer.from(b64, 'base64')
      if (buf.length > 20 && /#\s*Netscape|^#HttpOnly_|\t/.test(buf.toString('utf8').slice(0, 4096))) {
        fs.writeFileSync(dest, buf, { mode: 0o600 })
        return (sndCookies = dest)
      }
    }
  } catch (e) { console.error('cookie tidak bisa dipakai |', e.message) }
  return (sndCookies = false)
}
async function sndEnsureYtDlp() {
  const bin = sndPath.resolve(DATA_DIR, 'yt-dlp')
  const fresh = fs.existsSync(bin) && Date.now() - fs.statSync(bin).mtimeMs < 3 * 86400000
  if (fresh) return bin
  try {
    console.log('Mengunduh yt-dlp...')
    const file = process.arch === 'arm64' ? 'yt-dlp_linux_aarch64' : 'yt-dlp_linux'
    const r = await fetch(`https://github.com/yt-dlp/yt-dlp/releases/latest/download/${file}`, { redirect: 'follow', signal: AbortSignal.timeout(120000) })
    if (!r.ok) throw new Error('HTTP ' + r.status)
    fs.writeFileSync(bin + '.tmp', Buffer.from(await r.arrayBuffer()))
    fs.chmodSync(bin + '.tmp', 0o755)
    fs.renameSync(bin + '.tmp', bin)
  } catch (e) {
    console.error('Unduh yt-dlp gagal |', e?.message || e)
    if (!fs.existsSync(bin)) throw sndFail('noytdlp', 'yt-dlp belum terpasang di server (gagal unduh: ' + String(e?.message || e).slice(0, 80) + ')')
  }
  return bin
}
const sndHms = (secs) => new Date((Math.round(secs) || 0) * 1000).toISOString().slice(11, 19)
function sndYtArgs(url, out, { clipSecs = 0, sections = true, cookies = false, extra = [] }) {
  const ck = cookies ? sndCookieFile() : false
  const ffmpeg = fs.existsSync(SND_FFMPEG) || sndPath.isAbsolute(SND_FFMPEG) ? SND_FFMPEG : null
  return [
    '--no-playlist', '--no-warnings', '--no-progress', '--socket-timeout', '20',
    '--retries', '2', '--fragment-retries', '2', '--extractor-retries', '2',
    ...(ck ? ['--cookies', ck] : []),
    ...extra,
    '--match-filter', '!is_live & !was_live & duration<=14400',
    // Hanya ambil N detik pertama (hemat kuota & RAM, video panjang pun bisa); kalau tidak didukung situsnya, fallback unduh penuh
    ...(sections && clipSecs > 0 ? ['--download-sections', `*00:00:00-${sndHms(clipSecs + 2)}`] : ['--max-filesize', SND_MAX_INPUT_MB + 'M']),
    '-f', 'b[height<=480]/bv*[height<=480]+ba/b[height<=720]/b/bv*+ba/w',
    '-S', 'proto,vcodec:h264,acodec:m4a,ext:mp4:m4a',
    '--merge-output-format', 'mp4/mkv',
    ...(ffmpeg ? ['--ffmpeg-location', ffmpeg] : []),
    '-o', out, '--', url,
  ]
}
function sndYtError(err) {
  const t = String(err || '')
  const line = (t.split('\n').filter((x) => /ERROR|error:/i.test(x)).pop() || t.slice(-200) || '').replace(/^ERROR:\s*/, '').trim()
  if (/Sign in to confirm|login required|log in|cookies|login to|not logged/i.test(line)) return sndFail('login', line.slice(0, 220))
  if (/\b429\b|rate.?limit|Too Many Requests/i.test(line)) return sndFail('ratelimit', line.slice(0, 220))
  if (/ffmpeg (is )?not installed|ffprobe and ffmpeg not installed/i.test(line)) return sndFail('noffmpeg', line.slice(0, 220))
  if (/Unsupported URL/i.test(line)) return sndFail('unsupported', line.slice(0, 220))
  if (/max-filesize|larger than|File is larger/i.test(line)) return sndFail('toolarge', line.slice(0, 220))
  if (/timed out|timeout|Connection reset|Unable to download|Network is unreachable|Temporary failure|Name or service|SSL|certificate/i.test(line)) return sndFail('network', line.slice(0, 220))
  if (/private|not available|unavailable|has been removed|deleted|does not exist|not found|Page Not Found|\b404\b|cannot be found/i.test(line)) return sndFail('unavailable', line.slice(0, 220))
  return sndFail('download', line.slice(0, 220))
}
async function sndYtDlp(url, { clipSecs = 0, sections = true, cookies = false, extra = [] } = {}) {
  const bin = await sndEnsureYtDlp()
  return sndWithTmp(async (dir) => {
    const out = sndPath.join(dir, 'dl.%(ext)s')
    const args = sndYtArgs(url, out, { clipSecs, sections, cookies, extra })
    const r = await sndSpawnProc(bin, args, { timeoutMs: sections && clipSecs > 0 ? 110000 : 170000, maxErr: 65536 })
    const f = r.code === 0 && fs.readdirSync(dir).find((x) => x.startsWith('dl.'))
    if (f) {
      const p = sndPath.join(dir, f)
      const size = fs.statSync(p).size
      if (size > SND_MAX_INPUT) throw sndFail('toolarge', `Video hasil unduhan ${ (size / 1048576).toFixed(1)} MB, lebih dari batas ${SND_MAX_INPUT_MB} MB. Coba potongan yang lebih pendek.`)
      if (size < 2048) throw sndFail('empty', 'File hasil unduhan kosong / rusak')
      return { type: 'video', buf: fs.readFileSync(p), count: 1 }
    }
    if (r.timedOut) throw sndFail('timeout', 'unduh timeout')
    throw sndYtError(r.err)
  })
}
// Usaha terakhir untuk Instagram tanpa login: halaman embed publik (belum terverifikasi di semua wilayah)
async function sndInstagramEmbed(url) {
  const m = String(url).match(/instagram\.com\/(?:reels?|p|tv)\/([A-Za-z0-9_-]+)/i)
  if (!m) return null
  const html = await sndHttp(`https://www.instagram.com/reel/${m[1]}/embed/captioned/`, {
    timeoutMs: 25000, maxBytes: 8 * 1048576, as: 'text',
    headers: { referer: 'https://www.instagram.com/', 'accept-language': 'en-US,en;q=0.9' },
  })
  const un = html.replace(/\\u0026/g, '&').replace(/\\\//g, '/').replace(/&amp;/g, '&')
  const v = (un.match(/property="og:video"\s+content="([^"]+)"/) || [])[1] || (un.match(/"video_url"\s*:\s*"([^"]+)"/) || [])[1] || (un.match(/https?:\/\/[^"'\s<>\\]+?\.mp4[^"'\s<>\\]*/) || [])[0]
  if (!v) throw sndFail('login', 'Instagram tidak menampilkan video tanpa login')
  const buf = await sndHttp(v, { timeoutMs: 60000 })
  return { type: 'video', buf, count: 1 }
}

const sndLooksMedia = (u) => { try { return /\.(mp4|mkv|webm|mov|m4v|3gp|avi|gifv?|jpg|jpeg|png|webp)(\?|#|$)/i.test(new URL(u).pathname) } catch { return false } }

// Unduh satu link sosial media → { type: 'video', buf } atau { type: 'slideshow', imgs, music, count }
async function sndDownloadLink(rawUrl, { clipSecs = SND_MAX_SECONDS } = {}) {
  if (!(await sndSafeUrl(rawUrl))) throw sndFail('unsafe', 'link tidak valid / tidak diizinkan')
  const url = await sndResolve(rawUrl)
  const host = sndHost(url).toLowerCase()

  // 1) tautan langsung ke file media
  if (sndLooksMedia(url)) {
    try { return { type: 'video', buf: await sndHttp(url, { timeoutMs: 90000 }), count: 1 } } catch (e) { if (DEBUG) console.log('unduh langsung gagal |', e.message) }
  }

  // 2) TikTok: tikwm dulu (paling cepat), lalu yt-dlp
  if (sndIsTikTok(url) || sndIsTikTok(rawUrl)) {
    let tikErr
    const id = sndTikTokId(url) || sndTikTokId(rawUrl)
    const canonical = id && /\/@[^/]+\/(?:video|photo)\//.test(new URL(url).pathname) ? `https://www.tiktok.com${new URL(url).pathname}` : (id ? `https://www.tiktok.com/video/${id}` : url)
    try { return await sndTikwm(canonical) } catch (e) { tikErr = e }
    try { return await sndYtDlp(url, { clipSecs }) }
    catch (e) {
      if (/url parsing is failed|not available|private|removed/i.test(String(tikErr.message))) {
        throw sndFail('unavailable', 'Video TikTok ini tidak bisa diambil (dihapus, privat, atau diblokir wilayah).')
      }
      throw sndFail(e.code || 'download', `TikTok: ${String(tikErr.message).slice(0, 80)} | yt-dlp: ${String(e.message).slice(0, 100)}`)
    }
  }

  // 3) situs lain lewat yt-dlp: potongan N detik dulu, lalu dengan cookie (kalau ada), terakhir unduh penuh
  const ck = !!sndCookieFile()
  const attempts = [{ sections: true, cookies: false }]
  if (ck) attempts.push({ sections: true, cookies: true })
  attempts.push({ sections: false, cookies: ck })
  let last = null
  for (const a of attempts) {
    try { return await sndYtDlp(url, { clipSecs, ...a }) }
    catch (e) {
      last = e
      if (DEBUG) console.log(`yt-dlp gagal (${JSON.stringify(a)}) |`, e.code, '|', e.message)
      if (['timeout', 'toolarge', 'unsupported'].includes(e.code)) break
    }
  }
  if (/instagram\.com/i.test(host) && last && ['login', 'ratelimit', 'unavailable', 'download'].includes(last.code)) {
    try { const r = await sndInstagramEmbed(url); if (r) return r } catch (e) { if (DEBUG) console.log('embed IG gagal |', e.message) }
  }
  throw last
}
async function sndDownloadAsVideo(url, { clipSecs = SND_MAX_SECONDS, forceSecs = 0 } = {}) {
  const dl = await sndDownloadLink(url, { clipSecs })
  if (dl.type !== 'slideshow') return dl
  const imgs = []
  for (const u of dl.imgs.slice(0, 15)) imgs.push(await sndHttp(u, { timeoutMs: 45000, headers: { referer: 'https://www.tiktok.com/' } }))
  const audio = dl.music ? await sndHttp(dl.music, { timeoutMs: 45000 }).catch(() => null) : null
  return { type: 'video', buf: await sndSlideshow(imgs, audio, forceSecs > 0 ? Math.min(forceSecs, SND_MAX_SECONDS) : 0), count: dl.count }
}

// Video → WebP animasi + audio Opus. Satu kali dekode: frame dan suara diambil sekaligus.
async function sndFromVideo(videoBuf, forceSecs = 0) {
  return sndWithTmp(async (dir) => {
    const inp = sndPath.join(dir, 'in.bin')
    const webp = sndPath.join(dir, 'o.webp')
    const wav = sndPath.join(dir, 'o.wav')
    const ogg = sndPath.join(dir, 'o.ogg')
    fs.writeFileSync(inp, videoBuf)
    const info = await sndProbe(inp)
    if (!info.ok) throw sndFail('noread', 'File ini tidak bisa dibaca sebagai video (rusak atau bukan media).')
    if (!info.video) throw sndFail('novideo', 'Ini bukan video (tidak ada gambarnya).')

    const { secs, loop } = sndClipSeconds(info.seconds, forceSecs)
    await sndEncodeWebp(inp, webp, secs, { wav: info.audio ? wav : null, loop })
    const webpBuf = fs.readFileSync(webp)
    const animated = sndIsAnimatedWebp(webpBuf)
    if (!info.audio) return { webp: webpBuf, ogg: null, seconds: secs, animated, reason: 'novoice' }
    let peak = 0
    try { peak = sndWavPeak(fs.readFileSync(wav)) } catch {}
    if (peak < 0.01) return { webp: webpBuf, ogg: null, seconds: secs, animated, reason: 'silent' }
    await sndOpus(wav, ogg, secs)
    return { webp: webpBuf, ogg: fs.readFileSync(ogg), seconds: secs, animated }
  })
}
// Gabung media (foto / video / stiker) + audio → stiker audio (untuk .sac)
async function sndMerge(media, audioBuf, forceSecs = 0) {
  return sndWithTmp(async (dir) => {
    const med = sndPath.join(dir, 'med.bin')
    const aud = sndPath.join(dir, 'aud.bin')
    const webp = sndPath.join(dir, 'o.webp')
    const ogg = sndPath.join(dir, 'o.ogg')
    fs.writeFileSync(med, media.buf)
    fs.writeFileSync(aud, audioBuf)
    const audInfo = await sndProbe(aud)
    if (!audInfo.audio) throw sndFail('noaudio', 'Sumber suaranya tidak punya audio.')
    const secs = Math.min(SND_MAX_SECONDS, Math.max(0.5, forceSecs > 0 ? forceSecs : audInfo.seconds || 10))
    let webpBuf
    if (media.type === 'sticker') webpBuf = media.buf
    else if (media.type === 'video') {
      const vi = await sndProbe(med)
      if (!vi.video) throw sndFail('novideo', 'Ini bukan video (tidak ada gambarnya).')
      // kalau video lebih pendek dari audionya, videonya diulang sampai pas dengan durasi audio
      await sndEncodeWebp(med, webp, secs, { loop: vi.seconds > 0 && vi.seconds < secs - 0.25 })
      webpBuf = fs.readFileSync(webp)
    } else {
      await sndStaticWebp(med, webp)
      webpBuf = fs.readFileSync(webp)
    }
    const animated = sndIsAnimatedWebp(webpBuf)
    const src = await sndOpus(aud, ogg, secs)
    if (src < 0.3) throw sndFail('shortaudio', 'Audionya terlalu pendek / hening.')
    return { webp: webpBuf, ogg: fs.readFileSync(ogg), seconds: secs, animated }
  })
}

// ───────────── part3.js ─────────────

// ── Penyimpanan pesan media terbaru ──
// Salinan pesan yang di-quote sering tidak punya URL media. Pesan aslinya disimpan sebentar supaya
// media bisa diunduh (dan diminta unggah ulang ke server WhatsApp kalau URL-nya kedaluwarsa).
const MEDIA_KEYS = ['imageMessage', 'videoMessage', 'ptvMessage', 'stickerMessage', 'audioMessage', 'documentMessage']
const sndMsgStore = new Map()
const SND_STORE_MAX = 400
const sndMsgId = (key) => `${key?.remoteJid}|${key?.id}`
function sndHasMedia(x) {
  const c = unwrap(x) || x
  return !!c && typeof c === 'object' && MEDIA_KEYS.some((k) => c[k] && typeof c[k] === 'object')
}
function sndRemember(m) {
  const x = m?.message
  if (!x || typeof x !== 'object') return
  const k = sndMsgId(m.key)
  sndMsgStore.delete(k)
  sndMsgStore.set(k, { key: m.key, message: x })
  if (sndMsgStore.size > SND_STORE_MAX) sndMsgStore.delete(sndMsgStore.keys().next().value)
}

// ── Cache audio stiker (OGG) di disk ──
// WhatsApp sering membuang audioMessage dari salinan pesan yang di-quote, dan URL media bisa kedaluwarsa.
// Jadi audio setiap stiker audio (buatan bot maupun yang masuk) disimpan di disk, diindeks lewat hash WebP & ID pesan.
const SND_CACHE_DIR = sndPath.resolve(DATA_DIR, 'snd-cache')
fs.mkdirSync(SND_CACHE_DIR, { recursive: true })
const SND_CACHE_IDX = sndPath.join(SND_CACHE_DIR, 'index.json')
const SND_CACHE_MAX = 400
const sndCache = readJson(SND_CACHE_IDX, { webp: {}, id: {} })
if (!sndCache.webp || typeof sndCache.webp !== 'object') sndCache.webp = {}
if (!sndCache.id || typeof sndCache.id !== 'object') sndCache.id = {}
// hash fileSha256 bisa datang sebagai Buffer (proto), string base64, atau string hex → diseragamkan jadi hex kecil
const b64hex = (v) => {
  try {
    if (!v) return ''
    if (Buffer.isBuffer(v)) return v.toString('hex')
    const s = String(v)
    if (/^[0-9a-f]{64}$/i.test(s)) return s.toLowerCase()
    const b = Buffer.from(s, 'base64')
    return b.length === 32 ? b.toString('hex') : ''
  } catch { return '' }
}
const sndCacheFile = (entry) => (entry && entry.f && fs.existsSync(sndPath.join(SND_CACHE_DIR, entry.f)) ? sndPath.join(SND_CACHE_DIR, entry.f) : null)
const sndCacheByWebp = (shaHex) => (shaHex && sndCache.webp[shaHex] ? sndCacheFile(sndCache.webp[shaHex]) : null)
const sndCacheById = (idKey) => (idKey && sndCache.id[idKey] ? sndCacheFile(sndCache.id[idKey]) : null)
function sndCachePut({ webpSha, msgId, ogg, seconds }) {
  if (!Buffer.isBuffer(ogg) || !ogg.length) return
  const f = `${sndSha(ogg)}.ogg`
  const p = sndPath.join(SND_CACHE_DIR, f)
  if (!fs.existsSync(p)) fs.writeFileSync(p, ogg)
  const at = Date.now()
  const entry = { f, s: Math.round(seconds) || 0, at }
  const hex = b64hex(webpSha)
  if (hex) sndCache.webp[hex] = entry
  if (msgId) sndCache.id[msgId] = entry
  sndPruneCache()
  writeJson(SND_CACHE_IDX, sndCache)
}
function sndPruneCache() {
  const latest = new Map()
  for (const grp of [sndCache.webp, sndCache.id]) {
    for (const [k, v] of Object.entries(grp)) {
      if (!v || !v.f) { delete grp[k]; continue }
      latest.set(v.f, Math.max(latest.get(v.f) || 0, v.at || 0))
    }
  }
  const drop = new Set([...latest.entries()].sort((a, b) => b[1] - a[1]).slice(SND_CACHE_MAX).map((x) => x[0]))
  for (const grp of [sndCache.webp, sndCache.id]) for (const [k, v] of Object.entries(grp)) if (drop.has(v.f)) delete grp[k]
  drop.forEach((f) => { try { fs.unlinkSync(sndPath.join(SND_CACHE_DIR, f)) } catch {} })
  try {
    for (const f of fs.readdirSync(SND_CACHE_DIR)) if (f.endsWith('.ogg') && !latest.has(f)) {
      try { fs.unlinkSync(sndPath.join(SND_CACHE_DIR, f)) } catch {}
    }
  } catch {}
}

// Stiker audio yang masuk: audionya diambil di background lalu disimpan ke cache (dipakai .tomp3 / .sa / .sac nanti)
const sndOggQueue = []
let sndOggBusy = false
const sndDownloadAudio = (sock, key, am) => sndFetchWA(sock, key, { audioMessage: am })
function sndRememberSound(sock, m) {
  const x = m?.message
  const st = x && (unwrap(x) || x).stickerMessage
  const am = st && st.audioMessage
  if (!am) return
  sndOggQueue.push({ key: m.key, am, webpSha: st.fileSha256, at: Date.now() })
  if (sndOggQueue.length > 20) sndOggQueue.shift()
  sndOggRun(sock)
}
async function sndOggRun(sock) {
  if (sndOggBusy) return
  sndOggBusy = true
  try {
    while (sndOggQueue.length) {
      const it = sndOggQueue.shift()
      try {
        if (it.webpSha && sndCacheByWebp(b64hex(it.webpSha))) continue
        const ogg = await sndDownloadAudio(sock, it.key, it.am)
        sndCachePut({ webpSha: it.webpSha, msgId: sndMsgId(it.key), ogg, seconds: it.am.seconds })
      } catch (e) { if (DEBUG) console.log('cache audio stiker gagal |', e.message) }
    }
  } finally { sndOggBusy = false }
}

// ── Live Photo: pasangan foto induk + video anak ──
const SND_PAIRED_PARENT = 5   // ContextInfo.PairedMediaType.MOTION_PHOTO_PARENT
const SND_PAIRED_CHILD = 6    // ContextInfo.PairedMediaType.MOTION_PHOTO_CHILD
const SND_ASSOC_LIVE = 12    // MessageAssociation.AssociationType.MOTION_PHOTO
const sndLiveKids = new Map()     // 'remoteJid|idFoto' → { key, message } video anaknya
const sndLiveParents = new Map() // 'remoteJid|id' → waktu (foto induk Live Photo yang pernah diterima)
const liveTrim = (map, max) => { if (map.size > max) map.delete(map.keys().next().value) }
function sndRememberLive(m) {
  const x = m?.message
  if (!x || typeof x !== 'object') return
  if (x.associatedChildMessage?.message) {
    const assoc = x.messageContextInfo?.messageAssociation
    const pk = assoc?.parentMessageKey
    const isLive = assoc && (Number(assoc.associationType) === SND_ASSOC_LIVE || assoc.associationType === 'MOTION_PHOTO')
    if (isLive && pk?.id) {
      sndLiveKids.set(`${pk.remoteJid || m.key.remoteJid}|${pk.id}`, { key: m.key, message: x })
      liveTrim(sndLiveKids, 200)
    }
  }
  const im = (unwrap(x) || x).imageMessage
  const pm = im && im.contextInfo && im.contextInfo.pairedMediaType
  if (pm === SND_PAIRED_PARENT || pm === 'MOTION_PHOTO_PARENT') {
    sndLiveParents.set(sndMsgId(m.key), Date.now())
    liveTrim(sndLiveParents, 400)
  }
}
async function sndLiveChild(remoteJid, parentId, waitMs = 5000) {
  const k = `${remoteJid}|${parentId}`
  const t0 = Date.now()
  for (;;) {
    const c = sndLiveKids.get(k)
    if (c) return c
    if (Date.now() - t0 > waitMs) return null
    await sleep(400)
  }
}
// Live Photo lama kadang berupa JPEG yang videonyya menempel di dalam filenya: potong bagian MP4-nya
function sndEmbeddedMp4(jpg) {
  if (!Buffer.isBuffer(jpg) || jpg.length < 8192) return null
  const at = jpg.indexOf(Buffer.from('ftyp'), 4)
  if (at < 4) return null
  const box = at - 4
  const size = jpg.readUInt32BE(box)
  if (size < 16 || box + size > jpg.length || jpg.length - box < 4096) return null
  return jpg.subarray(box)
}

// ── Unduh media dari pesan WhatsApp ──
function sndMediaError(e) {
  const t = String(e?.message || e)
  const status = [e?.status, e?.statusCode, e?.output?.statusCode, e?.data?.statusCode].find((x) => typeof x === 'number')
  if (/No message present|not a media message/i.test(t)) return sndFail('nomedia', 'Pesan ini tidak berisi media.')
  if (/re-upload failed|Could not find media|\b404\b|\b410\b|not available|Not Found|Failed to fetch stream/i.test(t) || [404, 410].includes(status)) {
    return sndFail('expired', 'Media ini sudah kedaluwarsa di server WhatsApp (terlalu lama sejak dikirim). Kirim ulang medianya, lalu reply dengan perintahnya lagi.')
  }
  if (/timed out|timeout|ETIMEDOUT|ECONNRESET|fetch failed|ECONNREFUSED|ENOTFOUND/i.test(t)) return sndFail('wanet', 'Gagal menghubungi server WhatsApp saat mengunduh media. Coba lagi.')
  return sndFail('download', 'Gagal mengunduh media: ' + t.slice(0, 140))
}
function sndMediaEntry(content) {
  const x = unwrap(content) || content
  if (!x || typeof x !== 'object') return null
  for (const k of MEDIA_KEYS) if (x[k] && typeof x[k] === 'object') return [k, x[k]]
  return null
}
async function sndFetchWA(sock, key, content) {
  // kalau yang diminta jenis media tertentu (mis. audioMessage stiker), pesan tersimpan hanya dipakai kalau jenisnya sama
  const want = content ? sndMediaEntry(content) : null
  const stored = key && sndMsgStore.get(sndMsgId(key))
  const candidates = []
  if (stored && !want) candidates.push(stored)
  else if (stored && want) {
    const se = sndMediaEntry(stored.message)
    if (se?.[0] === want[0]) candidates.push(stored)
    // audio stiker: salinan yang di-quote kehilangan audionya, tapi pesan aslinya masih menyimpannya
    else if (want[0] === 'audioMessage' && se?.[1].audioMessage?.url) candidates.push({ key: stored.key, message: { audioMessage: se[1].audioMessage } })
  }
  if (want) candidates.push({ key, message: content })
  let lastErr = null
  for (const c of candidates) {
    const ent = sndMediaEntry(c.message)
    if (!ent) continue
    const [mk, media] = ent
    if (!media.url && !media.directPath) continue // hanya ada thumbnail = bukan media aslinya
    // salinan pesan yang di-quote biasanya tanpa url: susun url-nya dari directPath
    const message = media.url ? c.message : { [mk]: { ...media, url: 'https://mmg.whatsapp.net' + media.directPath } }
    try { return await sndDownloadWA(sock, c.key, message) } catch (e) { lastErr = e }
  }
  if (lastErr) throw sndMediaError(lastErr)
  // ada medianya tapi tanpa alamat unduh (sudah terlalu lama), atau memang bukan pesan media
  if (!candidates.length) throw sndFail('nomedia', 'Pesan ini tidak berisi media.')
  throw sndFail('expired', 'Media ini sudah tidak bisa diunduh dari server WhatsApp (terlalu lama sejak dikirim). Kirim ulang medianya, lalu reply dengan perintahnya lagi.')
}

// Unduh media dengan batas waktu; kalau URL-nya kedaluwarsa (404/410) Baileys minta pengirim mengunggah ulang
const SND_DOWNLOAD_TIMEOUT = 90000
const sndDownloadWA = (sock, key, message) => withTimeout(
  baileys.downloadMediaMessage({ key, message }, 'buffer', {}, {
    logger: sndLogger,
    reuploadRequest: (msg) => withTimeout(Promise.resolve(sock.updateMediaMessage(msg)), 30000, 'reupload'),
  }),
  SND_DOWNLOAD_TIMEOUT, 'unduh media'
)

const sndFindAudio = (o, d = 0) => {
  if (!o || typeof o !== 'object' || d > 6) return null
  if (o.audioMessage && typeof o.audioMessage === 'object') return o.audioMessage
  for (const [k, v] of Object.entries(o)) {
    if (k === 'contextInfo') continue
    const r = sndFindAudio(v, d + 1)
    if (r) return r
  }
  return null
}
const sndStickerAudio = (content) => { const x = unwrap(content) || content; return (x && x.stickerMessage && x.stickerMessage.audioMessage) || sndFindAudio(x) }

// Ambil audio (OGG) dari sebuah stiker audio: dari audioMessage pesan, atau dari cache disk
async function sndStickerOgg(sock, target, webpBuf) {
  const idKey = sndMsgId({ remoteJid: target.dl.key.remoteJid, id: target.stanzaId || target.dl.key.id })
  const am = sndStickerAudio(target.origMsg) || sndStickerAudio(target.dl.message)
  if (am) {
    try {
      const ogg = await sndFetchWA(sock, target.dl.key, { audioMessage: am })
      sndCachePut({ webpSha: target.origMsg?.stickerMessage?.fileSha256, msgId: idKey, ogg, seconds: am.seconds })
      return ogg
    } catch (e) { if (DEBUG) console.log('unduh audio stiker gagal |', e.message) }
  }
  const shaField = target.origMsg?.stickerMessage?.fileSha256 || target.dl.message?.stickerMessage?.fileSha256
  const byWebp = webpBuf ? [sndCacheByWebp(sndSha(webpBuf))] : []
  for (const p of [sndCacheById(idKey), sndCacheByWebp(b64hex(shaField)), ...byWebp]) {
    if (p) { try { return fs.readFileSync(p) } catch {} }
  }
  return null
}

// ── Muat media target ──
async function sndLoad(sock, target) {
  const out = { type: target.type, animated: !!target.animated, sound: !!target.sound, live: target.type === 'live' }
  if (target.type === 'live') {
    const parentId = target.stanzaId || target.dl.key.id
    const child = await sndLiveChild(target.dl.key.remoteJid, parentId)
    if (child) {
      out.buf = await sndFetchWA(sock, child.key, child.message)
    } else {
      // Live Photo lawas: videonya menempel di dalam file JPEG-nya
      const mp4 = sndEmbeddedMp4(await sndFetchWA(sock, target.dl.key, target.dl.message))
      if (!mp4 || mp4.length <= 4096 || !(await sndIsVideoBuf(mp4))) throw sndFail('nolive', 'Bagian video dari Live Photo ini belum diterima bot. Tunggu sebentar lalu reply lagi, atau kirim ulang Live Photo-nya.')
      out.buf = mp4
    }
    out.type = 'video'
    return out
  }
  if (target.type === 'sticker') {
    // gambar stiker dicoba diunduh; kalau sudah kedaluwarsa, audionya masih bisa diambil dari cache (.tomp3 / .tovn tetap jalan)
    try { out.buf = await sndFetchWA(sock, target.dl.key, target.dl.message) } catch (e) { if (DEBUG) console.log('unduh gambar stiker gagal |', e.message) }
    out.audioBuf = await sndStickerOgg(sock, target, out.buf)
    return out
  }
  out.buf = await sndFetchWA(sock, target.dl.key, target.dl.message)
  if (target.type === 'image') {
    const mp4 = sndEmbeddedMp4(out.buf)
    if (mp4 && mp4.length > 4096 && (await sndIsVideoBuf(mp4))) { out.buf = mp4; out.type = 'video'; out.live = true }
  }
  return out
}
// Cek apakah sebuah buffer benar-benar video yang bisa dibaca ffmpeg
async function sndIsVideoBuf(buf) {
  return sndWithTmp(async (dir) => {
    const f = sndPath.join(dir, 'v.bin')
    fs.writeFileSync(f, buf)
    return (await sndProbe(f)).video
  }).catch(() => false)
}

// ── Kumpulkan info media dari sebuah pesan ──
const sndLen = (o) => {
  const v = o?.fileLength
  if (v && typeof v === 'object') return Number(v.low || 0) + Number(v.high || 0) * 4294967296
  return Number(v) || 0
}
function sndDescribe(message, liveId = null) {
  const x = unwrap(message) || message || {}
  if (!x || typeof x !== 'object') return null
  const size = (o) => sndLen(o)
  if (x.imageMessage) {
    const pm = x.imageMessage.contextInfo && x.imageMessage.contextInfo.pairedMediaType
    if (pm === SND_PAIRED_PARENT || pm === 'MOTION_PHOTO_PARENT' || (liveId && sndLiveParents.has(liveId))) return { type: 'live', size: size(x.imageMessage) }
    return { type: 'image', size: size(x.imageMessage) }
  }
  if (x.videoMessage) return { type: 'video', size: size(x.videoMessage), gif: !!x.videoMessage.gifPlayback }
  if (x.ptvMessage) return { type: 'video', size: size(x.ptvMessage) }
  if (x.stickerMessage) return { type: 'sticker', animated: !!x.stickerMessage.isAnimated, sound: !!x.stickerMessage.audioMessage, size: size(x.stickerMessage) }
  if (x.audioMessage) return { type: 'audio', size: size(x.audioMessage) }
  if (x.documentMessage) {
    const mt = x.documentMessage.mimetype || '', sz = size(x.documentMessage)
    if (/^video\//.test(mt) || /\.(mp4|mkv|webm|mov|m4v|3gp|avi)$/i.test(x.documentMessage.fileName || '')) return { type: 'video', size: sz }
    if (/^audio\//.test(mt)) return { type: 'audio', size: sz }
    if (/^image\//.test(mt)) return { type: 'image', size: sz }
    return { type: 'document', size: sz }
  }
  return null
}
let curSock = null
function sndTarget(m) {
  const own = sndDescribe(m.message, sndMsgId(m.key))
  if (own) return { ...own, dl: { key: m.key, message: unwrap(m.message) || m.message }, origMsg: m.message, stanzaId: null }
  const ci = sndContext(m.message)
  const q = ci?.quotedMessage
  const d = q && sndDescribe(q, ci.stanzaId ? `${m.key.remoteJid}|${ci.stanzaId}` : null)
  if (!d) return null
  const me = [curSock?.user?.id, curSock?.user?.lid].filter(Boolean).map(sndNorm)
  const fromMe = !!ci.participant && me.includes(sndNorm(ci.participant))
  return {
    ...d,
    dl: { key: { remoteJid: m.key.remoteJid, id: ci.stanzaId, participant: ci.participant, fromMe }, message: unwrap(q) || q },
    origMsg: q,
    stanzaId: ci.stanzaId,
  }
}
function sndContext(msg) {
  const x = unwrap(msg) || msg || {}
  if (!x || typeof x !== 'object') return undefined
  for (const v of Object.values(x)) {
    if (v && typeof v === 'object' && v.contextInfo) return v.contextInfo
  }
  return undefined
}
function sndQuotedText(m) {
  const q = sndContext(m.message)?.quotedMessage
  const x = q && (unwrap(q) || q)
  return x ? x.conversation || x.extendedTextMessage?.text || x.imageMessage?.caption || x.videoMessage?.caption || x.documentMessage?.caption || '' : ''
}

// ── Antrean pekerjaan berat (satu-ish pada satu waktu per chat, 'global' = semua) ──
const sndQueues = new Map()
const sndQueueSize = (gid) => sndQueues.get(gid)?.size || 0
function sndQueueRun(gid, job) {
  const q = sndQueues.get(gid) || { chain: Promise.resolve(), size: 0 }
  sndQueues.set(gid, q)
  q.size++
  const run = q.chain.then(job)
  q.chain = run.catch(() => {}).then(() => { if (--q.size === 0) sndQueues.delete(gid) })
  return run
}

// ── Pesan error yang jelas ──
function sndFriendly(e) {
  const t = String(e?.message || e).replace(/\s+/g, ' ').trim()
  switch (e?.code) {
    case 'unavailable': return 'Video tidak tersedia (dihapus, privat, atau diblokir wilayah).'
    case 'login': return 'Konten ini butuh login (Instagram / Facebook, terkadang YouTube). Tambahkan cookie lewat variabel COOKIES_B64 — caranya di README.'
    case 'ratelimit': return 'Situsnya membatasi permintaan sementara (rate limit). Tunggu beberapa menit, atau pakai cookie (COOKIES_B64).'
    case 'unsupported': return 'Link ini belum didukung. Kirim link video langsung (TikTok, Instagram, YouTube, Facebook, X).'
    case 'noytdlp': return 'Pengunduh video (yt-dlp) belum siap di server. Coba lagi beberapa saat.'
    case 'noffmpeg': return 'ffmpeg tidak ketemu saat menggabungkan video. Coba lagi.'
    case 'timeout': return 'Prosesnya kelamaan (timeout). Coba lagi, atau pakai potongan yang lebih pendek (.sa d5).'
    case 'killed': return 'Proses dihentikan server (kemungkinan kehabisan memori). Coba potongan yang lebih pendek (.sa d5).'
    case 'network': return 'Koneksi ke situs gagal (' + t.slice(0, 80) + '). Coba lagi.'
    case 'unsafe': return 'Link tidak valid / tidak diizinkan.'
    case 'toolarge': case 'expired': case 'nomedia': case 'novideo': case 'noaudio': case 'shortaudio':
    case 'nolive': case 'noread': case 'download': case 'ffmpeg': case 'spawn': case 'wanet': case 'noimage': case 'nof4ii':
      return t
    default: break
  }
  const line = t.split('\n').map((x) => x.trim()).filter(Boolean).pop() || t
  return 'Gagal memproses: ' + line.slice(0, 160)
}
const sndErrText = (e) => '❌ ' + sndFriendly(e)
function sndUserKey(m) {
  const c = [m.key.participant, m.key.participantAlt, m.key.participantPn, m.participant, m.key.remoteJid].filter(Boolean)
  return sndNorm(c.find((x) => x.endsWith('@s.whatsapp.net')) || c[0])
}

// ── Kirim stiker audio ──
async function sndSend(sock, jid, quoted, { webp, ogg, seconds, animated }) {
  const tagged = sndAddExif(webp)
  const secs = Math.round(seconds) || 0
  if (!ogg) return sock.sendMessage(jid, { sticker: tagged, isAnimated: animated }, { quoted })
  if (!sndPatched) {
    // library benar-benar tidak bisa kirim stiker audio: kirim stiker + audionya terpisah
    await sock.sendMessage(jid, { sticker: tagged, isAnimated: animated }, { quoted })
    return sock.sendMessage(jid, { audio: ogg, mimetype: 'audio/ogg; codecs=opus', ptt: true }, { quoted })
  }
  const up = { upload: sock.waUploadToServer, logger: sndLogger }
  const s = await baileys.prepareWAMessageMedia({ sticker: tagged, isAnimated: animated, mimetype: 'image/webp' }, up)
  // seconds diberi supaya library tidak memanggil ffmpeg lagi hanya untuk mengukur durasi
  const a = await baileys.prepareWAMessageMedia({ audio: ogg, mimetype: 'audio/ogg; codecs=opus', seconds: secs }, up)
  const stickerMessage = { ...s.stickerMessage, mimetype: 'image/webp', isAnimated: animated, width: 512, height: 512, audioMessage: { ...a.audioMessage, mimetype: 'audio/ogg; codecs=opus', seconds: secs, ptt: false } }
  const msgId = newId()
  await sock.relayMessage(jid, { audioStickerMessage: { message: { stickerMessage } } }, { messageId: msgId })
  // simpan audionya supaya .tomp3 / .sa / .sac bisa memakainya lagi walau chat sudah lama
  sndCachePut({ webpSha: s.stickerMessage?.fileSha256, msgId: `${jid}|${msgId}`, ogg, seconds: secs })
  return msgId
}

// ── Kirim Live Photo ──
// Dua pesan: (1) foto induk dengan penanda MOTION_PHOTO_PARENT, (2) video anak di dalam associatedChildMessage
// yang terhubung ke foto lewat messageContextInfo.messageAssociation (MOTION_PHOTO). Struktur ini mengikuti
// bentuk pesan Live Photo asli WhatsApp (protokol WhatsApp Web 2026-11).
async function sndSendLive(sock, jid, quoted, { mp4, jpg, seconds, offsetMs }) {
  const base = { logger: sndLogger, userJid: curSock?.user?.id, upload: sock.waUploadToServer, options: quoted ? { quoted } : {} }
  const sharp = require('sharp')
  const jpegThumbnail = await sharp(jpg).resize(64).jpeg({ quality: 60 }).toBuffer().catch(() => undefined)
  const parent = await baileys.generateWAMessage(jid, { image: jpg, mimetype: 'image/jpeg' }, { ...base, messageId: newId() })
  const im = parent.message.imageMessage
  im.contextInfo = { ...(im.contextInfo || {}), pairedMediaType: SND_PAIRED_PARENT }
  await sock.relayMessage(jid, parent.message, { messageId: parent.key.id })
  const child = await baileys.generateWAMessage(jid, { video: mp4, mimetype: 'video/mp4', seconds: Math.round(seconds), jpegThumbnail }, { ...base, messageId: newId() })
  const vm = child.message.videoMessage
  const videoMessage = {
    ...vm,
    contextInfo: { ...(vm.contextInfo || {}), pairedMediaType: SND_PAIRED_CHILD },
    motionPhotoPresentationOffsetMs: Math.round(offsetMs) || 0,
    externalShareFullVideoDurationInSeconds: 0,
  }
  const content = {
    messageContextInfo: { ...(child.message.messageContextInfo || {}), messageAssociation: { associationType: SND_ASSOC_LIVE, parentMessageKey: parent.key } },
    associatedChildMessage: { message: { videoMessage } },
  }
  await sock.relayMessage(jid, content, { messageId: child.key.id })
  return parent.key
}

// ───────────── part4.js ─────────────

// ── Konversi media (.toimg .tovideo .togif .tolive .tomp3 .tovn) ──
const SND_EVEN = 'scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p'
const SND_VENC = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-movflags', '+faststart']
const SND_LIVE_SECS = 3
// Sisi panjang Live Photo dibatasi 720 px supaya videonya kecil dan cepat dibuat
const SND_LIVE_SCALE = "scale='if(gt(iw,ih),min(720,iw),-2)':'if(gt(iw,ih),-2,min(720,ih))'"

async function sndStickerFrames(buf, dir) {
  let sharp
  try { sharp = require('sharp') } catch { throw new Error('Stiker animasi butuh modul sharp, belum terpasang di server.') }
  const meta = await sharp(buf, { animated: true }).metadata()
  const pages = meta.pages || 1
  const delays = meta.delay || []
  let list = '', last = ''
  for (let i = 0; i < pages; i++) {
    last = sndPath.join(dir, `f${i}.png`)
    await sharp(buf, { page: i }).png().toFile(last)
    list += `file '${last}'\nduration ${Math.max(0.04, (delays[i] || 100) / 1000)}\n`
  }
  list += `file '${last}'\n`
  const lf = sndPath.join(dir, 'frames.txt')
  fs.writeFileSync(lf, list)
  return lf
}

// ── Live Photo (foto yang benar-benar bergerak) ──
// Videonya 3 detik; fotonya = frame di tengah video (offset-nya dicatat di motionPhotoPresentationOffsetMs).
async function sndLiveStill(dir, mp4) {
  const jpg = sndPath.join(dir, 'still.jpg')
  const offsetMs = Math.round(SND_LIVE_SECS * 1000 / 2)
  const grab = (ss) => sndRun(['-y', ...sndTh, ...(ss ? ['-ss', String(ss)] : []), '-i', mp4, '-frames:v', '1', '-q:v', '3', jpg], 60000).catch(() => {})
  await grab(offsetMs / 1000)
  let use = fs.existsSync(jpg) && fs.statSync(jpg).size > 500
  if (!use) { try { fs.unlinkSync(jpg) } catch {} await grab(0); use = fs.existsSync(jpg) && fs.statSync(jpg).size > 500 }
  if (!use) throw sndFail('ffmpeg', 'foto Live Photo gagal dibuat dari video')
  return { jpg: fs.readFileSync(jpg), offsetMs: use ? offsetMs : 0 }
}
// vis = sumber gambar bergerak (video). audio = file suaranya (boleh sama dengan vis).
async function sndLiveBuild(dir, vis, { loopSrc = false, audio = null } = {}) {
  const mp4 = sndPath.join(dir, 'live.mp4')
  const same = !!audio && audio === vis
  await sndRun([
    '-y', ...sndTh, ...(loopSrc ? ['-stream_loop', '-1'] : []), '-i', vis, ...(audio && !same ? ['-i', audio] : []),
    '-t', String(SND_LIVE_SECS), '-map', '0:v:0',
    ...(audio ? [`-map`, `${same ? 0 : 1}:a:0`, '-c:a', 'aac', '-b:a', '96k', '-ac', '2'] : ['-an']),
    '-vf', `${SND_LIVE_SCALE},${SND_EVEN}`, ...SND_VENC, mp4,
  ], 120000)
  const { jpg, offsetMs } = await sndLiveStill(dir, mp4)
  return { mp4: fs.readFileSync(mp4), jpg, seconds: SND_LIVE_SECS, offsetMs }
}
// Foto diam → video "bernafas": zoom pelan (Ken Burns) 3 detik, lalu fotonya diambil dari frame tengah
async function sndLiveFromImage(dir, img, audio = null) {
  let sharp
  try { sharp = require('sharp') } catch { throw new Error('Live Photo dari foto butuh modul sharp, belum terpasang di server.') }
  const meta = await sharp(img).metadata()
  const k = 720 / Math.max(meta.width || 720, meta.height || 720)
  const w = Math.max(2, Math.round((meta.width || 720) * k / 2) * 2)
  const h = Math.max(2, Math.round((meta.height || 720) * k / 2) * 2)
  const frames = SND_LIVE_SECS * 30
  const mp4 = sndPath.join(dir, 'live.mp4')
  await sndRun([
    '-y', ...sndTh, '-loop', '1', '-framerate', '30', '-t', String(SND_LIVE_SECS), '-i', img, ...(audio ? ['-i', audio] : []),
    '-t', String(SND_LIVE_SECS), '-map', '0:v:0',
    ...(audio ? ['-map', '1:a:0', '-c:a', 'aac', '-b:a', '96k', '-ac', '2'] : ['-an']),
    '-vf', `scale=${w * 2}:${h * 2}:force_original_aspect_ratio=increase,crop=${w * 2}:${h * 2},zoompan=z='min(1+0.2*on/${frames},1.2)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=${w}x${h}:fps=30,format=yuv420p`,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-movflags', '+faststart', mp4,
  ], 120000)
  const { jpg, offsetMs } = await sndLiveStill(dir, mp4)
  return { mp4: fs.readFileSync(mp4), jpg, seconds: SND_LIVE_SECS, offsetMs }
}

async function sndConvert(cmd, media) {
  const { type, buf, animated, audioBuf } = media
  return sndWithTmp(async (dir) => {
    const med = sndPath.join(dir, 'med.bin')
    // media bergambar wajib ada, kecuali tomp3/tovn pada stiker audio (cukup audionya dari cache)
    if (!buf && !(type === 'sticker' && audioBuf && (cmd === 'tomp3' || cmd === 'tovn'))) throw sndFail('expired', 'Media ini sudah tidak bisa diunduh dari server WhatsApp (terlalu lama). Kirim ulang mediannya, lalu reply lagi.')
    if (buf) fs.writeFileSync(med, buf)
    let aud = null
    if (type === 'audio') aud = med
    else if (type === 'video') {
      const pi = await sndProbe(med)
      if (!pi.video && !pi.audio) throw sndFail('noread', 'File ini tidak bisa dibaca sebagai video (rusak atau formatnya tidak dikenali).')
      if (pi.audio) aud = med
    } else if (type === 'sticker' && audioBuf) {
      aud = sndPath.join(dir, 'aud.bin')
      fs.writeFileSync(aud, audioBuf)
    }
    const noAudioMsg = () => type === 'image' ? 'Foto tidak punya suara, jadi tidak bisa dijadikan audio.' : type === 'sticker' ? 'Stiker ini tidak punya audio yang bisa diambil (stiker biasa, atau stiker audionya sudah lama). Kirim ulang stiker audionya, lalu reply lagi dengan .tomp3.' : 'Video ini tidak punya suara.'

    if (cmd === 'tomp3' || cmd === 'tovn') {
      if (!aud) throw sndFail('noaudio', noAudioMsg())
      const out = sndPath.join(dir, cmd === 'tomp3' ? 'o.mp3' : 'o.ogg')
      if (cmd === 'tomp3') await sndRun(['-y', ...sndTh, '-i', aud, '-vn', '-t', '900', '-ac', '2', '-ar', '44100', '-c:a', 'libmp3lame', '-b:a', '128k', out], 120000)
      else await sndRun(['-y', ...sndTh, '-i', aud, '-vn', '-t', '300', '-ac', '1', '-ar', '48000', '-c:a', 'libopus', '-b:a', '32k', out], 120000)
      return { kind: cmd === 'tomp3' ? 'audio' : 'vn', buf: fs.readFileSync(out) }
    }

    if (type === 'audio') {
      throw sndFail('noimage', cmd === 'toimg' ? 'Audio tidak bisa dijadikan gambar. Kirim stiker, foto, GIF, atau video.' : 'Audio tidak punya gambar, jadi tidak bisa dijadikan ' + (cmd === 'tovideo' ? 'video' : cmd === 'togif' ? 'GIF' : 'Live Photo') + '. Pakai .tomp3 / .tovn, atau kirim media bergambar.')
    }

    if (cmd === 'toimg') {
      if (type === 'image') return { kind: 'image', buf }
      if (type === 'sticker' && animated) {
        let sharp
        try { sharp = require('sharp') } catch { throw new Error('Stiker animasi butuh modul sharp, belum terpasang di server.') }
        return { kind: 'image', buf: await sharp(buf, { page: 0 }).png().toBuffer() }
      }
      const out = sndPath.join(dir, 'o.png')
      // frame di detik pertama (seek, bukan decode seluruh video); kalau videonya lebih pendek, pakai frame awal
      await sndRun(['-y', ...sndTh, '-ss', '1', '-i', med, '-frames:v', '1', out], 90000).catch(async () => { await sndRun(['-y', ...sndTh, '-i', med, '-frames:v', '1', out], 90000) })
      if (!fs.existsSync(out) || fs.statSync(out).size < 100) await sndRun(['-y', ...sndTh, '-i', med, '-frames:v', '1', out], 90000)
      return { kind: 'image', buf: fs.readFileSync(out) }
    }

    if (cmd === 'tolive') {
      if (type === 'image') return { kind: 'live', ...(await sndLiveFromImage(dir, med, null)) }
      let vis = med, loopSrc = false
      if (type === 'video') {
        const pi = await sndProbe(med)
        loopSrc = pi.seconds > 0 && pi.seconds < 2.5
      } else {
        if (animated) {
          const list = await sndStickerFrames(buf, dir)
          vis = sndPath.join(dir, 'cycle.mp4')
          await sndRun(['-y', ...sndTh, '-f', 'concat', '-safe', '0', '-i', list, '-vf', SND_EVEN, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-an', vis], 120000)
        } else {
          vis = sndPath.join(dir, 'still.png')
          let sharp
          try { sharp = require('sharp') } catch { throw new Error('Live Photo dari stiker butuh modul sharp, belum terpasang di server.') }
          fs.writeFileSync(vis, await sharp(buf).png().toBuffer())
          return { kind: 'live', ...(await sndLiveFromImage(dir, vis, aud)) }
        }
        loopSrc = true
      }
      return { kind: 'live', ...(await sndLiveBuild(dir, vis, { loopSrc, audio: aud })) }
    }

    const out = sndPath.join(dir, 'o.mp4')
    if (type === 'video') {
      const gif = cmd === 'togif'
      await sndRun(['-y', ...sndTh, '-t', gif ? '15' : '120', '-i', med, '-map', '0:v:0', ...(gif || !aud ? ['-an'] : ['-map', '0:a:0', '-c:a', 'aac']), '-vf', SND_EVEN, ...SND_VENC, out], 150000)
      return { kind: gif ? 'gif' : 'video', buf: fs.readFileSync(out) }
    }

    let vis = med, moving = false
    if (type === 'sticker' && animated) {
      const list = await sndStickerFrames(buf, dir)
      vis = sndPath.join(dir, 'cycle.mp4')
      await sndRun(['-y', ...sndTh, '-f', 'concat', '-safe', '0', '-i', list, '-vf', SND_EVEN, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-an', vis], 120000)
      moving = true
    }
    const useAud = aud && cmd !== 'togif'
    const audLen = useAud ? (await sndProbe(aud)).seconds : 0
    const secs = useAud ? Math.min(60, Math.max(1, audLen)) : cmd === 'togif' ? 4 : 3
    await sndRun(['-y', ...sndTh, ...(moving ? ['-stream_loop', '-1'] : ['-loop', '1']), '-i', vis, ...(useAud ? ['-i', aud] : []), '-t', String(secs), '-map', '0:v:0', ...(useAud ? ['-map', '1:a:0', '-c:a', 'aac'] : ['-an']), '-vf', SND_EVEN, ...SND_VENC, out], 120000)
    return { kind: cmd === 'togif' ? 'gif' : 'video', buf: fs.readFileSync(out) }
  })
}

// ── Brat & Font Setup ──
let sndFontPath = null
async function sndEnsureFont() {
  if (sndFontPath && fs.existsSync(sndFontPath)) return sndFontPath

  const cands = []
  try { cands.push(require.resolve('dejavu-fonts-ttf/ttf/DejaVuSansCondensed.ttf')) } catch {}
  cands.push(sndPath.resolve(DATA_DIR, 'brat-font.ttf'), '/usr/share/fonts/truetype/dejavu/DejaVuSansCondensed.ttf', '/usr/share/fonts/dejavu/DejaVuSansCondensed.ttf', '/usr/share/fonts/TTF/DejaVuSansCondensed.ttf', '/usr/share/fonts/truetype/liberation/LiberationSansNarrow-Regular.ttf')
  for (const f of cands) if (fs.existsSync(f)) return (sndFontPath = f)

  const dest = sndPath.resolve(DATA_DIR, 'brat-font.ttf')
  const r = await fetch('https://cdn.jsdelivr.net/npm/dejavu-fonts-ttf@2.37.3/ttf/DejaVuSansCondensed.ttf', { signal: AbortSignal.timeout(60000) })
  if (!r.ok) throw new Error('font untuk Brat tidak tersedia di server')
  fs.writeFileSync(dest, Buffer.from(await r.arrayBuffer()))
  return (sndFontPath = dest)
}

const BRAT_BG = '#ffffff'

async function sndBrat(text, animated) {
  let C, sharp
  try { C = require('@napi-rs/canvas') } catch { throw new Error('modul @napi-rs/canvas belum terpasang (npm i @napi-rs/canvas)') }
  try { sharp = require('sharp') } catch { throw new Error('modul sharp belum terpasang') }
  const font = await sndEnsureFont()
  try { C.GlobalFonts.registerFromPath(font, 'BratFont') } catch {}
  const words = text.toLowerCase().replace(/\s+/g, ' ').trim().split(' ').filter(Boolean).slice(0, 40)
  if (!words.length) throw new Error('teksnya kosong')

  const S = 512, pad = 24, maxW = S - 2 * pad
  const cv = C.createCanvas(S, S), ctx = cv.getContext('2d')
  let size = 110
  const wrap = () => {
    ctx.font = `${size}px BratFont`
    const out = []; let cur = []
    for (const w of words) {
      if (!cur.length || ctx.measureText([...cur, w].join(' ')).width <= maxW) cur.push(w)
      else { out.push(cur); cur = [w] }
    }
    if (cur.length) out.push(cur)
    return out
  }
  let lines = wrap()
  while (size > 24 && (lines.length * size * 1.1 > S - 2 * pad || lines.some((l) => ctx.measureText(l.join(' ')).width > maxW))) { size -= 4; lines = wrap() }

  const pos = []
  lines.forEach((l, li) => {
    const y = pad + size * 0.85 + li * size * 1.1
    const widths = l.map((w) => ctx.measureText(w).width)
    const last = li === lines.length - 1
    const gap = l.length > 1 && !last ? (maxW - widths.reduce((a, b) => a + b, 0)) / (l.length - 1) : ctx.measureText(' ').width
    let x = pad
    l.forEach((w, i) => { pos.push({ w, x, y }); x += widths[i] + gap })
  })

  const render = async (n) => {
    ctx.fillStyle = BRAT_BG; ctx.fillRect(0, 0, S, S)
    ctx.fillStyle = '#000'; ctx.font = `${size}px BratFont`; ctx.textBaseline = 'alphabetic'
    for (let i = 0; i < n; i++) ctx.fillText(pos[i].w, pos[i].x, pos[i].y)
    return sharp(cv.toBuffer('image/png')).blur(1.2).png().toBuffer()
  }

  if (!animated) return sharp(await render(pos.length)).webp({ quality: 90 }).toBuffer()

  return sndWithTmp(async (dir) => {
    const n = pos.length
    const nm = (i) => `f${String(i).padStart(3, '0')}.png`
    for (let i = 1; i <= n; i++) fs.writeFileSync(sndPath.join(dir, nm(i)), await render(i))
    for (let i = n + 1; i <= n + 6; i++) fs.copyFileSync(sndPath.join(dir, nm(n)), sndPath.join(dir, nm(i)))
    const out = sndPath.join(dir, 'brat.webp')
    await sndRun(['-y', '-framerate', '3', '-i', sndPath.join(dir, 'f%03d.png'), '-c:v', 'libwebp', '-lossless', '0', '-q:v', '60', '-loop', '0', out], 120000)
    return fs.readFileSync(out)
  })
}

// ── Stiker biasa F4iiBot.png ──
let f4iiPath = process.env.F4II_PNG || null
function f4iiFind() {
  if (f4iiPath && fs.existsSync(f4iiPath)) return f4iiPath
  for (const dir of ['.', __dirname, '/data']) {
    try {
      const f = fs.readdirSync(dir).find((x) => /^f4iibot\.(png|jpe?g|webp)$/i.test(x))
      if (f) return (f4iiPath = sndPath.resolve(dir, f))
    } catch {}
  }
  return null
}
async function f4iiSend(sock, jid, quoted) {
  const p = f4iiFind()
  if (!p) throw sndFail('nof4ii', 'File F4iiBot.png tidak ditemukan di server. Letakkan filenya di folder bot (satu folder dengan index.js) atau di /data.')
  const sharp = require('sharp')
  const webp = await sharp(fs.readFileSync(p)).resize(512, 512, { fit: 'contain', background: { r: 255, g: 255, b: 255, alpha: 1 } }).webp({ quality: 90 }).toBuffer()
  return sock.sendMessage(jid, { sticker: sndAddExif(webp) }, { quoted })
}

// ── Paket Stiker Audio ──
// Paket = kumpulan stiker audio milik satu pengguna. Stikernya disimpan sebagai pasangan file WebP (gambar) + OGG (suara).
const SAP_DIR = sndPath.resolve(DATA_DIR, 'sap')
fs.mkdirSync(SAP_DIR, { recursive: true })
const SAP_DB = sndPath.join(SAP_DIR, 'db.json')
const sapDb = readJson(SAP_DB, { users: {} })
if (!sapDb.users || typeof sapDb.users !== 'object') sapDb.users = {}
const sapSave = () => writeJson(SAP_DB, sapDb)
const sapPacks = (key) => (sapDb.users[key] ||= { packs: [] }).packs
const sapLabel = (pack) => pack.label || String(pack.name || 'Paket').split(' Sticker By')[0]
const sapPackDir = (key, pack) => sndPath.join(SAP_DIR, key, pack.id)
const sapStickerFile = (dir, hash, ext) => sndPath.join(dir, hash.slice(0, 16) + ext)
function sapReadSticker(key, pack, f) {
  const dir = sapPackDir(key, pack)
  try {
    return { webp: fs.readFileSync(sapStickerFile(dir, f.hash, '.webp')), ogg: fs.readFileSync(sapStickerFile(dir, f.hash, '.ogg')), seconds: f.seconds || 10, animated: !!f.animated }
  } catch { return null }
}
// Hapus satu stiker dari paket (idx mulai dari 0). Balik: deskripsi stiker yang dihapus, atau null kalau tidak ada.
function sapRemoveSticker(key, pack, idx) {
  const f = pack.files[idx]
  if (!f) return null
  if (!pack.files.some((o, i) => i !== idx && o.hash === f.hash)) {
    for (const ext of ['.webp', '.ogg']) { try { fs.unlinkSync(sapStickerFile(sapPackDir(key, pack), f.hash, ext)) } catch {} }
  }
  pack.files.splice(idx, 1)
  return f
}
// Hapus satu paket beserta foldernya
function sapDropPack(key, n) {
  const [pack] = sapPacks(key).splice(n - 1, 1)
  if (pack) { try { fs.rmSync(sapPackDir(key, pack), { recursive: true, force: true }) } catch {} }
  return pack || null
}
const sapNaming = new Map()
const sapBatch = new Map()
const sapTikTok = new Map()
const sndPending = new Map()
const sndLast = new Map()
setInterval(() => {
  const now = Date.now()
  for (const [k, v] of sndPending) if (now - v.at > SND_PENDING_TTL) sndPending.delete(k)
  for (const [k, v] of sapNaming) if (now - v.at > SND_PENDING_TTL) sapNaming.delete(k)
  for (const [k, v] of sapBatch) if (now - v.at > 5 * 60 * 1000) sapBatch.delete(k)
  for (const [k, v] of sapTikTok) if (now - v.at > 5 * 60 * 1000) sapTikTok.delete(k)
}, 60000).unref()

async function sapCreate(sock, m, groupId, key, raw) {
  const clean = String(raw).replace(/\s+/g, ' ').trim().slice(0, 40).replace(/ Sticker By.*$/i, '').trim()
  if (!clean) return sock.sendMessage(groupId, { text: 'Nama paketnya tidak boleh kosong. Contoh: *.sapnew stiker lucu*' }, { quoted: m }).catch(() => {})
  sapPacks(key).push({ id: sndCrypto.randomBytes(4).toString('hex'), name: `${clean} ${STICKER_NAME}`, label: clean, files: [], at: Date.now() })
  sapSave()
  await sock.sendMessage(groupId, { text: `✅ Paket stiker audio *${clean}* dibuat.\nKirim video / Live Photo / stiker audio / link dengan *.sap*, lalu pilih paketnya.\nLihat isi paket: *.saplist*` }, { quoted: m }).catch(() => {})
  const b = sapBatch.get(key)
  if (b && b.groupId === groupId && b.stickers?.length) await sapAsk(sock, m, groupId, key).catch(() => {})
}
async function sapAsk(sock, m, groupId, key) {
  const b = sapBatch.get(key), packs = sapPacks(key), count = b?.stickers?.length || 0
  if (!packs.length) return sock.sendMessage(groupId, { text: `🎵 ${count} stiker audio siap, tapi kamu belum punya paket.\nBuat dulu dengan *.sapnew <nama>* (hasil ditahan 5 menit).` }, { quoted: m })
  const list = packs.map((p, i) => `*.sap${i + 1}* — ${sapLabel(p)} (${p.files.length} stiker)`).join('\n')
  return sock.sendMessage(groupId, { text: `🎵 ${count} stiker audio siap dimasukkan.\nPilih paket tujuan:\n\n${list}\n\nBalas *.sap0* untuk batal.` }, { quoted: m })
}
// Masukkan stiker yang menunggu (sapBatch) ke paket nomor n, lalu kirim stiker audionya satu per satu
async function sapApply(sock, m, groupId, key, n) {
  const packs = sapPacks(key)
  const pack = packs[n - 1]
  if (!pack) return sock.sendMessage(groupId, { text: 'Nomor paket tidak ada. Lihat daftarnya dengan *.saplist*, atau balas 0 untuk batal.' }, { quoted: m })
  const b = sapBatch.get(key)
  const items = b && b.groupId === groupId && Array.isArray(b.stickers) ? b.stickers : []
  if (!items.length) return sock.sendMessage(groupId, { text: 'Tidak ada stiker audio yang menunggu. Kirim link / reply video dengan *.sap* dulu.' }, { quoted: m })
  const dir = sapPackDir(key, pack)
  fs.mkdirSync(dir, { recursive: true })
  const have = new Set(pack.files.map((f) => f.hash))
  let added = 0, dup = b.dup || 0
  const fresh = []
  for (const it of items) {
    if (have.has(it.hash)) { dup++; continue }
    fs.writeFileSync(sapStickerFile(dir, it.hash, '.webp'), it.webp)
    fs.writeFileSync(sapStickerFile(dir, it.hash, '.ogg'), it.ogg)
    pack.files.push({ hash: it.hash, src: it.src, seconds: it.seconds, animated: !!it.animated, bytes: it.webp.length + it.ogg.length, at: Date.now() })
    have.add(it.hash)
    fresh.push(it)
    added++
  }
  sapSave()
  sapBatch.delete(key)
  const label = sapLabel(pack)
  await sock.sendMessage(groupId, { text: `✅ ${added} stiker audio masuk ke paket *${label}* (total ${pack.files.length} stiker).` + (dup ? `\n♻️ ${dup} duplikat dilewati` : '') + `\nStiker audionya dikirim di bawah ini.` }, { quoted: m }).catch(() => {})
  for (const it of fresh) {
    try { await sndSend(sock, groupId, m, { webp: it.webp, ogg: it.ogg, seconds: it.seconds, animated: !!it.animated }) }
    catch (e) { console.error('kirim stiker paket gagal |', e?.message || e) }
    await sleep(400)
  }
}
function sapListText(key) {
  const packs = sapPacks(key)
  if (!packs.length) return 'Kamu belum punya paket stiker audio. Buat dengan *.sapnew <nama>*'
  return '🎵 *Paket stiker audio kamu*\n' + packs.map((p, i) => `*.sap${i + 1}* — ${sapLabel(p)} (${p.files.length} stiker)`).join('\n') +
    '\n\n• Lihat isi paket: *.saplist <nomor paket>*\n• Hapus satu stiker: *.sapdelete<nomor paket> [nomor stiker]*'
}
function sapListPack(key, n) {
  const pack = sapPacks(key)[n - 1]
  if (!pack) return 'Nomor paket tidak ada. Lihat daftarnya dengan *.saplist*.'
  if (!pack.files.length) return `*${sapLabel(pack)}* masih kosong. Isi dengan *.sap*.`
  const fmt = (t) => new Date(t || 0).toLocaleDateString('id-ID', { day: 'numeric', month: 'short' })
  return `🎵 *${sapLabel(pack)}* — ${pack.files.length} stiker audio\n\n` + pack.files.map((f, i) => `${i + 1}. ${String(f.src || '').replace(/^https?:\/\//, '').slice(0, 48) || 'stiker'} (${fmt(f.at)})`).join('\n') +
    '\n\nHapus salah satu: *.sapdelete' + n + ' <nomor stiker>*'
}

// ── Ban Sticker ──
const BANU_FILE = sndPath.resolve(DATA_DIR, 'banned-sticker-users.json')
const bannedUsers = readJson(BANU_FILE, {})
const saveBannedUsers = () => writeJson(BANU_FILE, bannedUsers)

const stkCache = new Map()
function rememberSticker(groupId, m, msg) {
  const inner = unwrap(msg) || msg
  if (!inner.stickerMessage) return
  const arr = stkCache.get(groupId) || []
  arr.push({ key: m.key, ids: [m.key.participant, m.key.participantAlt, m.key.participantPn, m.participant].filter(Boolean).map(sndNorm) })
  if (arr.length > 300) arr.shift()
  stkCache.set(groupId, arr)
}

function sndIdsOf(jids, meta) {
  const out = new Set(jids.filter(Boolean).map(sndNorm))
  for (const p of meta.participants || []) {
    const pid = [p.id, p.phoneNumber, p.lid].filter(Boolean).map(sndNorm)
    if (pid.some((x) => out.has(x))) pid.forEach((x) => out.add(x))
  }
  return out
}
function sndStickerBanned(groupId, m, msg) {
  const list = bannedUsers[groupId]
  if (!Array.isArray(list) || !list.length) return false
  const inner = unwrap(msg) || msg
  if (!inner.stickerMessage) return false
  const ids = [m.key.participant, m.key.participantAlt, m.key.participantPn, m.participant].filter(Boolean).map(sndNorm)
  return list.some((e) => e.ids.some((x) => ids.includes(x)))
}
async function handleBanSticker(sock, m, groupId, text) {
  const mt = /^\.(bansticker|unbansticker)(?=\s|$)/i.exec(text)
  if (!mt) return false
  const un = mt[1].toLowerCase() === 'unbansticker'
  const reply = (t, mentions = []) => sock.sendMessage(groupId, { text: t, mentions }, { quoted: m }).catch(() => {})
  if (!groupId.endsWith('@g.us')) { await reply('Perintah ini hanya untuk grup.'); return true }
  let meta
  try { meta = await grpGetMeta(sock, groupId) } catch { await reply('Daftar anggota grup belum bisa dibaca. Coba lagi sebentar.'); return true }
  const isAdminIds = (ids) => meta.participants.some((p) => p.admin && [p.id, p.phoneNumber, p.lid].filter(Boolean).map(sndNorm).some((x) => ids.has(x)))
  const senderIds = sndIdsOf([m.key.participant, m.key.participantAlt, m.key.participantPn, m.participant], meta)
  if (!isAdminIds(senderIds)) { await reply('❌ Khusus admin grup.'); return true }
  const ci = sndContext(m.message)
  const target = ci?.participant
  if (!target) { await reply(`Reply *pesan orang* yang mau ${un ? 'dibuka larangannya' : 'dilarang kirim stiker'} dengan ${mt[0]}`); return true }
  const ids = sndIdsOf([target], meta)
  const botIds = sndIdsOf([sock.user?.id, sock.user?.lid], meta)
  if (!un && (isAdminIds(ids) || [...ids].some((x) => botIds.has(x)))) { await reply('❌ Admin dan bot tidak bisa di-ban stiker.'); return true }

  const list = (bannedUsers[groupId] ||= [])
  if (un) {
    bannedUsers[groupId] = list.filter((e) => !e.ids.some((x) => ids.has(x)))
    saveBannedUsers()
    await sock.sendMessage(groupId, { delete: m.key }).catch(() => {})
    const tag = '@' + sndNorm(target)
    await sock.sendMessage(groupId, { text: `✅ ${tag} boleh kirim stiker lagi.`, mentions: [target] }).catch(() => {})
  } else {
    if (!list.some((e) => e.ids.some((x) => ids.has(x)))) list.push({ ids: [...ids] })
    saveBannedUsers()

    await sock.sendMessage(groupId, { delete: m.key }).catch(() => {})
    if (ci.stanzaId) {
      await sock.sendMessage(groupId, { delete: { remoteJid: groupId, fromMe: false, id: ci.stanzaId, participant: target } }).catch(() => {})
    }

    let deletedCount = 0
    const cached = stkCache.get(groupId) || []
    for (const e of cached) {
      if (!e.ids.some((x) => ids.has(x))) continue
      await sock.sendMessage(groupId, { delete: { remoteJid: groupId, fromMe: false, id: e.key.id, participant: e.key.participant } }).catch(() => {})
      deletedCount++
      await sleep(300)
    }
    stkCache.set(groupId, cached.filter((e) => !e.ids.some((x) => ids.has(x))))
    const tag = '@' + sndNorm(target)
    await sock.sendMessage(groupId, { text: `🚫 ${tag} dilarang kirim stiker apa pun di grup ini.` + (deletedCount ? `\n🗑️ ${deletedCount} stiker lamanya dihapus.` : ''), mentions: [target] }).catch(() => {})
  }
  return true
}

// ── Daftar anggota semua grup (dipakai untuk memutuskan siapa yang boleh chat pribadi) ──
const GRP_FILE = sndPath.resolve(DATA_DIR, 'group-members.json')
const grpReg = readJson(GRP_FILE, { groups: {} })
if (!grpReg.groups || typeof grpReg.groups !== 'object') grpReg.groups = {}
const grpSave = () => writeJson(GRP_FILE, grpReg)
// bentuk JID apa pun (123@s.whatsapp.net, 123:2@lid, 123@lid) disimpan sebagai "domain:nomor"
const jidTag = (j) => (typeof j === 'string' && j ? j.split(':')[0] : '')
const grpSenderJids = (m) => [m.key.participant, m.key.participantPn, m.key.participantAlt, m.participant, m.key.remoteJid].filter(Boolean)
function grpRegSet(gid, meta) {
  const members = new Set()
  for (const p of meta.participants || []) for (const j of [p.id, p.lid, p.phoneNumber, p.pn, p.jid]) if (typeof j === 'string' && j) members.add(jidTag(j))
  grpReg.groups[gid] = { at: Date.now(), name: meta.subject || grpReg.groups[gid]?.name || '', members: [...members] }
}
function grpIsMember(jids) {
  const want = new Set((Array.isArray(jids) ? jids : [jids]).filter(Boolean).map(jidTag))
  if (!want.size) return false
  for (const g of Object.values(grpReg.groups)) for (const m of g.members || []) if (want.has(m)) return true
  return false
}
// Muat ulang daftar anggota semua grup sekaligus. Hasil kosong tidak menghapus data lama.
async function grpRegistryRefresh(sock) {
  try {
    const all = await withTimeout(Promise.resolve(sock.groupFetchAllParticipating()), 20000, 'groupFetchAllParticipating')
    if (!all || typeof all !== 'object' || !Object.keys(all).length) return false
    for (const [gid, meta] of Object.entries(all)) if (meta && Array.isArray(meta.participants)) grpRegSet(gid, meta)
    grpSave()
    return true
  } catch (e) { if (DEBUG) console.log('refresh anggota grup gagal |', e.message); return false }
}
// Cek keanggotaan untuk pengirim pesan; kalau belum ada datanya, coba isi dari grup-grup utama (paling sekali per 5 menit per grup)
const grpLazyAt = new Map()
async function grpAllowedPrivate(sock, m) {
  const jids = grpSenderJids(m)
  if (grpIsMember(jids)) return true
  for (const gid of TARGET_GROUPS) {
    const last = grpLazyAt.get(gid) || 0
    if (Date.now() - last < 5 * 60 * 1000) continue
    grpLazyAt.set(gid, Date.now())
    try { grpRegSet(gid, await withTimeout(sock.groupMetadata(gid), 10000, 'groupMetadata')); grpSave() } catch {}
  }
  return grpIsMember(jids)
}

// ── Metadata grup (cache 5 menit, diisi ulang saat ada perubahan anggota) ──
const grpMetaCache = new Map()
const GRP_META_TTL = 5 * 60 * 1000
function grpInvalidate(gid) { grpMetaCache.delete(gid) }
async function grpGetMeta(sock, gid) {
  const c = grpMetaCache.get(gid)
  if (c && Date.now() - c.at < GRP_META_TTL) return c.meta
  try {
    const meta = await withTimeout(sock.groupMetadata(gid), 15000, 'groupMetadata')
    if (meta && Array.isArray(meta.participants)) {
      grpMetaCache.set(gid, { at: Date.now(), meta })
      grpRegSet(gid, meta)
      grpSave()
      return meta
    }
    if (c) return c.meta
    throw new Error('metadata grup kosong')
  } catch (e) {
    if (c) return c.meta // data lama lebih baik daripada gagal total
    throw e
  }
}
async function grpSenderAdmin(sock, gid, m) {
  if (!gid.endsWith('@g.us')) return false
  const meta = await grpGetMeta(sock, gid)
  const ids = sndIdsOf([m.key.participant, m.key.participantAlt, m.key.participantPn, m.participant], meta)
  return meta.participants.some((p) => p.admin && [p.id, p.phoneNumber, p.lid].filter(Boolean).map(sndNorm).some((x) => ids.has(x)))
}

// ── Menu & Help ──
const SND_MENU_PUBLIC =
  '*📖 MENU F4ii Bot*\n\n' +
  '*🔊 Stiker Audio*\n' +
  '• *.sa* — reply video / Live Photo / stiker audio, atau kirim link\n' +
  '• *.sa d5* — atur durasi (detik)\n' +
  '• *.sac* — gabung media + audio (urutan bebas)\n' +
  '• *.saplist* — lihat paket stiker kamu\n' +
  '• *.f4ii* — stiker F4ii biasa\n\n' +
  '*🔄 Konversi (reply medianya)*\n' +
  '• *.toimg* • *.tovideo* • *.togif*\n' +
  '• *.tolive* — jadi Live Photo (foto bergerak)\n' +
  '• *.tomp3* • *.tovn*\n\n' +
  '*🟩 Brat*\n' +
  '• *.brat <kata>* • *.bratvid <kata>*\n\n' +
  '• *.menu* — tampilkan menu ini'

const SND_MENU_ADMIN =
  '\n\n*🛡️ MENU ADMIN*\n' +
  '• *.sapnew <nama>* — buat paket stiker audio\n' +
  '• *.sap <link1>+<link2>* — masukkan stiker audio ke paket\n' +
  '• *.sapdelete<nomor paket>* — hapus satu stiker dari paket\n' +
  '• *.bansticker* — larang & hapus stiker orang\n' +
  '• *.unbansticker* — buka larangan stiker'

const SAC_HELP =
  '*Stiker audio (.sac)* 🔊\n' +
  'Gabungin media + audio jadi satu stiker audio. Urutan bebas:\n\n' +
  '🖼️ *Media* = GIF, video, foto, Live Photo, atau stiker\n' +
  '🎧 *Audio* = voice note / file audio\n\n' +
  '1. Kirim salah satunya dengan *.sac*\n' +
  '2. Lalu kirim pasangannya dengan *.sac* juga\n\n' +
  'Link sosmed juga bisa: .sac <link>'

function sndAssign(x, y) {
  switch (x.kind + '+' + y.kind) {
    case 'media+audio': case 'link+audio': case 'media+link': case 'link+link': return { media: x, audio: y }
    case 'audio+media': case 'audio+link': case 'link+media': return { media: y, audio: x }
    default: return null
  }
}

// ───────────── part5.js ─────────────

// ═══════════════ COMMAND HANDLER ═══════════════
const SND_CMD_RE = /^\.(sapnew|saplist|sapdelete\d*|sap\d*|sac|sa|menu|toimg|tovideo|togif|tolive|tomp3|tovn|bratvid|brat|slide|f4iibot|f4ii)(?=\s|$)/i
const msgText = (msg) => {
  const x = unwrap(msg) || msg
  return msg.conversation || msg.extendedTextMessage?.text || x.conversation || x.extendedTextMessage?.text || x.imageMessage?.caption || x.videoMessage?.caption || x.documentMessage?.caption || ''
}
const sapNum = (c) => { const mm = /^sap(\d+)$/.exec(c); return mm ? parseInt(mm[1], 10) : -1 }
const STICKER_EXPIRED = 'Gambar stikernya sudah tidak bisa diunduh dari server WhatsApp (terlalu lama). Kirim ulang stikernya, lalu reply lagi.'

// Stiker dari foto diam (foto tidak punya suara, jadi hasilnya stiker biasa)
function sndFromImage(imgBuf) {
  return sndWithTmp(async (dir) => {
    const inp = sndPath.join(dir, 'in.img')
    const out = sndPath.join(dir, 'o.webp')
    fs.writeFileSync(inp, imgBuf)
    await sndStaticWebp(inp, out)
    return { webp: fs.readFileSync(out), ogg: null, seconds: 0, animated: false, reason: 'novoice' }
  })
}
const sndNoSound = (res) => res.reason === 'silent'
  ? '🔇 Videonya hening (tidak ada suara yang terdeteksi), jadi hasilnya stiker biasa.'
  : '🔇 Videonya tidak punya suara, jadi hasilnya stiker biasa.'

// Satu pekerjaan .sap: ubah link / media jadi stiker audio, simpan sementara, lalu masukkan ke paket (pack > 0) atau tawarkan pilihan paket
async function sapBatchRun(sock, m, groupId, key, { links, target, forceSecs, pack = 0 }) {
  const reply = (t) => sock.sendMessage(groupId, { text: t }, { quoted: m }).catch(() => {})
  const results = [], fails = []
  const one = async (make, src) => {
    try {
      const r = await make()
      if (!r.ogg) { fails.push(`• ${src} — ${r.reason === 'silent' ? 'suaranya hening' : 'tidak ada suara'}`); return }
      results.push({ hash: sndSha(Buffer.concat([r.webp, r.ogg])), webp: r.webp, ogg: r.ogg, seconds: r.seconds, animated: r.animated, src })
    } catch (e) { console.error('sap gagal |', e?.message || e); fails.push(`• ${src} — ${sndFriendly(e)}`) }
  }
  if (target) {
    const kind = target.type === 'live' ? 'Live Photo' : target.type === 'sticker' ? 'stiker audio' : 'video'
    await one(async () => {
      const t = await sndLoad(sock, target)
      if (target.type === 'sticker') {
        if (!t.buf) throw sndFail('expired', STICKER_EXPIRED)
        return t.audioBuf ? { webp: t.buf, ogg: t.audioBuf, seconds: Number(sndStickerAudio(target.origMsg)?.seconds) || 10, animated: t.animated } : { ogg: null }
      }
      return sndFromVideo(t.buf, forceSecs)
    }, kind)
  }
  for (const u of links) {
    const short = u.replace(/^https?:\/\//, '').slice(0, 55)
    await one(async () => sndFromVideo((await sndDownloadAsVideo(u, { clipSecs: forceSecs || SND_MAX_SECONDS, forceSecs })).buf, forceSecs), short)
  }
  if (fails.length) await reply('⚠️ Sebagian gagal:\n' + fails.join('\n'))
  if (!results.length) return
  sapBatch.set(key, { groupId, at: Date.now(), stickers: results, dup: 0 })
  if (pack > 0) return sapApply(sock, m, groupId, key, pack)
  return sapAsk(sock, m, groupId, key)
}

async function handleStickerSuite(sock, m, groupId, text, isPrivate = false) {
  const key = sndUserKey(m)
  const mt = SND_CMD_RE.exec(text)
  if (!mt) return false
  const cmd = mt[1].toLowerCase()
  if (LINK_REGEX.test(text)) return false

  const send = (content, opts = {}) => sock.sendMessage(groupId, content, { quoted: m, ...opts }).catch((e) => { console.error('kirim pesan gagal |', e?.message || e) })
  const reply = (t, mentions = []) => send({ text: t, mentions })
  const rawArg = text.slice(mt[0].length)
  const fm = /(?:^|\s)d\s?(\d{1,2})(?=\s|$)/i.exec(rawArg)
  const forceSecs = fm ? parseInt(fm[1], 10) : 0
  const argText = (fm ? rawArg.replace(fm[0], ' ') : rawArg).trim()
  let target = sndTarget(m)
  const argLink = sndFindUrl(argText)
  const link = argLink || (!target ? sndFindUrl(sndQuotedText(m)) : null)
  if (target && target.size > SND_MAX_INPUT) { await reply(`❌ File terlalu besar (maks ${SND_MAX_INPUT_MB} MB).`); return true }
  const busy = () => Date.now() - (sndLast.get(key) || 0) < SND_COOLDOWN

  // Satu pekerjaan berat pada satu waktu untuk seluruh bot (hemat RAM/CPU di server kecil), dengan batas waktu
  const queued = async (job) => {
    if (sndQueueSize('global') >= SND_MAX_QUEUE) { await reply(`⏳ Antrian masih penuh (${SND_MAX_QUEUE} pekerjaan), coba lagi sebentar.`); return }
    const wait = await sock.sendMessage(groupId, { text: '⏳ Sedang memproses media, mohon tunggu...' }, { quoted: m }).catch(() => null)
    sndQueueRun('global', async () => {
      try {
        await withTimeout(Promise.resolve().then(job), SND_JOB_TIMEOUT)
      } catch (e) {
        if (String(e?.message) === 'pekerjaan timeout') {
          sndAbortAll()
          e = sndFail('timeout', `Prosesnya melebihi ${Math.round(SND_JOB_TIMEOUT / 1000)} detik dan dihentikan. Coba potongan yang lebih pendek (.sa d5) atau ulangi nanti.`)
        }
        console.error(`.${cmd} gagal |`, e?.message || e)
        await reply(sndErrText(e))
      } finally {
        if (wait?.key) await sock.sendMessage(groupId, { delete: wait.key }).catch(() => {})
        await sock.sendMessage(groupId, { delete: m.key }).catch(() => {})
        const context = sndContext(m.message)
        if (context?.stanzaId) {
          const mine = !!context.participant && [curSock?.user?.id, curSock?.user?.lid].filter(Boolean).map(sndNorm).includes(sndNorm(context.participant))
          await sock.sendMessage(groupId, { delete: { remoteJid: groupId, fromMe: mine, id: context.stanzaId, participant: context.participant } }).catch(() => {})
        }
      }
    }).catch(() => {})
  }

  if (cmd === 'menu') {
    let isAdmin = false
    try { isAdmin = await grpSenderAdmin(sock, groupId, m) } catch {}
    await reply(SND_MENU_PUBLIC + (isAdmin ? SND_MENU_ADMIN : ''))
    return true
  }

  if (cmd === 'f4ii' || cmd === 'f4iibot') {
    try { await f4iiSend(sock, groupId, m) } catch (e) { console.error('.f4ii gagal |', e?.message || e); await reply(sndErrText(e)) }
    return true
  }

  if (cmd === 'slide') {
    const tData = sapTikTok.get(key)
    const slideMt = /^\s*(\d+)\s*$/.exec(rawArg)
    if (!tData) { await reply('Tidak ada foto TikTok yang menunggu. Kirim dulu `.sa <link foto TikTok>`.'); return true }
    if (!slideMt) { await reply('Pakai: *.slide <nomor>* atau *.slide 0* untuk semua.'); return true }
    const n = parseInt(slideMt[1], 10)
    if (n < 0 || n > tData.imgs.length) { await reply(`❌ Nomor tidak valid. Pilih 1 - ${tData.imgs.length}, atau 0 untuk semua.`); return true }
    if (busy()) { await reply('⏳ Tunggu sebentar ya.'); return true }
    sndLast.set(key, Date.now())
    sapTikTok.delete(key)
    await queued(async () => {
      const urls = n === 0 ? tData.imgs.slice(0, 15) : [tData.imgs[n - 1]]
      const imgs = []
      for (const u of urls) imgs.push(await sndHttp(u, { timeoutMs: 45000, headers: { referer: 'https://www.tiktok.com/' } }))
      const music = tData.music ? await sndHttp(tData.music, { timeoutMs: 45000 }).catch(() => null) : null
      await sndSend(sock, groupId, m, await sndFromVideo(await sndSlideshow(imgs, music, tData.forceSecs || 0), tData.forceSecs || 0))
    })
    return true
  }

  // Perintah paket: .sapnew / .sap / .sapN hanya untuk admin di grup (di chat pribadi semua orang boleh)
  const n = sapNum(cmd)
  if ((cmd === 'sapnew' || cmd === 'sap' || n >= 0) && !isPrivate) {
    let isAdmin = false
    try { isAdmin = await grpSenderAdmin(sock, groupId, m) } catch {}
    if (!isAdmin) { await reply('❌ Khusus admin grup.'); return true }
  }

  if (cmd === 'sapnew') {
    const name = argText.trim()
    if (name) await sapCreate(sock, m, groupId, key, name).catch((e) => console.error('sapnew gagal |', e?.message || e))
    else {
      sapNaming.set(key, { groupId, at: Date.now() })
      await reply('📝 Mau dikasih nama apa paketnya? Kirim namanya saja (maks 40 huruf).')
    }
    return true
  }

  // .sapdelete<nomor paket> [nomor stiker] — hapus satu stiker audio dari paket; kalau paket sudah kosong, paketnya ikut dihapus
  if (cmd === 'sapdelete' || /^sapdelete\d+$/.test(cmd)) {
    const packs = sapPacks(key)
    if (!packs.length) { await reply('Kamu belum punya paket stiker audio. Buat dengan *.sapnew <nama>*'); return true }
    const arg = argText.split(/\s+/)[0] || ''
    const attached = /^sapdelete(\d+)$/.exec(cmd)
    const pn = attached ? parseInt(attached[1], 10) : packs.length === 1 ? 1 : 0
    if (!pn || pn > packs.length) {
      await reply('Nomor paket tidak ada.\n\n' + sapListText(key) + '\n\nContoh: *.sapdelete1* (paket 1), *.sapdelete1 3* (stiker nomor 3 di paket 1).')
      return true
    }
    const pack = packs[pn - 1]
    const label = sapLabel(pack)
    if (!pack.files.length) {
      sapDropPack(key, pn); sapSave()
      await reply(`🗑️ Paket *${label}* sudah tidak punya stiker, jadi paketnya ikut dihapus.`)
      return true
    }
    if (/^(semua|all)$/i.test(arg)) {
      const count = pack.files.length
      sapDropPack(key, pn); sapSave()
      await reply(`🗑️ Paket *${label}* (${count} stiker audio) berhasil dihapus.`)
      return true
    }
    let idx
    if (/^\d+$/.test(arg)) {
      idx = parseInt(arg, 10) - 1
      if (idx < 0 || idx >= pack.files.length) { await reply(`❌ Nomor stiker tidak valid. Pilih 1 - ${pack.files.length} (lihat *.saplist ${pn}*).`); return true }
    } else idx = pack.files.length - 1 // tanpa nomor: stiker terakhir yang ditambahkan
    sapRemoveSticker(key, pack, idx)
    if (!pack.files.length) {
      sapDropPack(key, pn); sapSave()
      await reply(`🗑️ Sticker audio berhasil dihapus dari paket *${label}* (nomor ${idx + 1}).\nPaket ini sudah tidak punya stiker lagi, jadi paketnya ikut dihapus.\n\nDaftar paket:\n${sapListText(key)}`)
    } else {
      sapSave()
      await reply(`🗑️ Sticker audio berhasil dihapus dari paket *${label}* (nomor ${idx + 1}). Sisa ${pack.files.length} stiker.`)
    }
    return true
  }

  if (cmd === 'saplist') {
    const pn = parseInt(argText.split(/\s+/)[0], 10)
    await reply(pn > 0 ? sapListPack(key, pn) : sapListText(key))
    return true
  }

  if (n >= 0) {
    // .sap0 = batal; .sapN <link> = langsung masuk ke paket N; .sapN = masukkan stiker yang menunggu ke paket N
    const b = sapBatch.get(key)
    const pending = b && b.groupId === groupId && Array.isArray(b.stickers) && b.stickers.length
    if (n === 0) { sapBatch.delete(key); await reply('Dibatalkan.'); return true }
    if (pending) return (await sapApply(sock, m, groupId, key, n).catch((e) => console.error('sap' + n + ' gagal |', e?.message || e)), true)
    if (link) {
      if (busy()) { await reply('⏳ Tunggu sebentar ya.'); return true }
      sndLast.set(key, Date.now())
      await queued(() => sapBatchRun(sock, m, groupId, key, { links: [link], target: null, forceSecs, pack: n }))
      return true
    }
    if (target && ['video', 'live', 'sticker'].includes(target.type)) {
      if (busy()) { await reply('⏳ Tunggu sebentar ya.'); return true }
      sndLast.set(key, Date.now())
      await queued(() => sapBatchRun(sock, m, groupId, key, { links: [], target, forceSecs, pack: n }))
      return true
    }
    await reply('Tidak ada stiker audio yang menunggu.\nKirim link / reply video dengan *.sap*, atau langsung: *.sap' + n + ' <link>*')
    return true
  }

  if (cmd === 'sap') {
    let links = argText.split('+').map((s) => sndFindUrl(s.trim())).filter(Boolean)
    if (!links.length) links = sndFindUrls(argText)
    if (!links.length) links = sndFindUrls(sndQuotedText(m))
    links = links.slice(0, SAP_MAX_LINKS)
    const fromMedia = !links.length && !!target && ['video', 'live', 'sticker'].includes(target.type)
    if (!links.length && !fromMedia) {
      await reply('*Cara pakai .sap* 🎵\n• *.sap <link1>+<link2>* — maksimal ' + SAP_MAX_LINKS + ' link video\n• Reply video / Live Photo / stiker audio dengan *.sap*\n• Atau langsung ke paket: *.sap<nomor paket> <link>*\n\nBot mengambil videonya, membuat stiker audio, lalu kamu pilih paketnya.')
      return true
    }
    if (busy()) { await reply('⏳ Tunggu sebentar ya.'); return true }
    sndLast.set(key, Date.now())
    await queued(() => sapBatchRun(sock, m, groupId, key, { links, target: fromMedia ? target : null, forceSecs, pack: 0 }))
    return true
  }

  if (cmd === 'sa') {
    // Live Photo yang datanya induknya belum tercatat: tunggu sebentar videonya
    if (target && target.type === 'image' && (await sndLiveChild(m.key.remoteJid, target.stanzaId || m.key.id, 1500))) target = { ...target, type: 'live' }
    const types = target ? [target.type] : []
    const supported = types.some((t) => ['video', 'live', 'sticker', 'image'].includes(t))
    if (!link && (!target || !supported)) {
      await reply(target && target.type === 'audio'
        ? '🎧 Audio tidak punya gambar, jadi tidak bisa jadi stiker audio sendiri.\nKirim gambar/video dengan *.sac*, lalu kirim audionya dengan *.sac* juga.'
        : `❌ File ini tidak bisa dibuat stiker (${target?.type || 'tidak ada media'}). Kirim video, GIF, foto, Live Photo, atau stiker.`)
      return true
    }
    if (busy()) { await reply('⏳ Tunggu sebentar ya.'); return true }
    sndLast.set(key, Date.now())
    await queued(async () => {
      const out = async (res) => { await sndSend(sock, groupId, m, res); if (!res.ogg) await reply(sndNoSound(res)) }
      if (link) {
        const dl = await sndDownloadLink(link, { clipSecs: forceSecs || SND_MAX_SECONDS })
        if (dl.type === 'slideshow') {
          if (dl.count > 1) {
            sapTikTok.set(key, { groupId, at: Date.now(), imgs: dl.imgs, music: dl.music, forceSecs })
            await reply(`🖼️ *Foto TikTok terdeteksi* (${dl.count} slide).\nPilih nomor slide dengan *.slide <nomor>* (misal: .slide 1) atau *.slide 0* untuk memproses semuanya.`)
            return
          }
          const img = await sndHttp(dl.imgs[0], { timeoutMs: 45000, headers: { referer: 'https://www.tiktok.com/' } })
          const music = dl.music ? await sndHttp(dl.music, { timeoutMs: 45000 }).catch(() => null) : null
          return out(await sndFromVideo(await sndSlideshow([img], music, forceSecs), forceSecs))
        }
        return out(await sndFromVideo(dl.buf, forceSecs))
      }
      if (target.type === 'video' || target.type === 'live') return out(await sndFromVideo((await sndLoad(sock, target)).buf, forceSecs))
      if (target.type === 'sticker') {
        const t = await sndLoad(sock, target)
        if (!t.buf) throw sndFail('expired', STICKER_EXPIRED)
        if (t.audioBuf) return sndSend(sock, groupId, m, { webp: t.buf, ogg: t.audioBuf, seconds: Number(sndStickerAudio(target.origMsg)?.seconds) || 10, animated: t.animated })
        await sock.sendMessage(groupId, { sticker: sndAddExif(t.buf), isAnimated: t.animated }, { quoted: m }).catch(() => {})
        return reply('Stiker ini stiker biasa (tidak punya suara), jadi dikirim apa adanya.\nMau jadi stiker audio? Kirim videonya / Live Photo dengan *.sa*, atau gabungkan stiker ini dengan audio lewat *.sac*.')
      }
      // foto diam
      await sndSend(sock, groupId, m, await sndFromImage((await sndLoad(sock, target)).buf))
      await reply('📷 Foto tidak punya suara, jadi hasilnya stiker biasa.\nMau jadi stiker audio? Reply foto ini dengan *.sac*, lalu kirim audionya dengan *.sac* juga.')
    })
    return true
  }

  if (cmd === 'sac') {
    const items = []
    if (target) items.push({ kind: target.type === 'audio' ? 'audio' : 'media', target })
    if (link && (argLink || !target)) items.push({ kind: 'link', url: link })
    const pend = sndPending.get(key)
    const fresh = pend && Date.now() - pend.at < SND_PENDING_TTL
    if (!items.length) {
      await reply(SAC_HELP + (fresh ? `\n\n⏳ Saat ini menunggu: *${pend.item.kind === 'media' ? 'audio' : pend.item.kind === 'audio' ? 'media' : 'audio / media'}*` : ''))
      return true
    }
    let pair = null
    if (items.length === 2) pair = sndAssign(items[0], items[1])
    else if (fresh) pair = sndAssign(pend.item, items[0])
    if (!pair) {
      const item = items[items.length - 1]
      const replaced = fresh && pend.item.kind === item.kind
      sndPending.set(key, { item, at: Date.now() })
      await reply((replaced ? '♻️ Yang tadi diganti.\n' : '✅ ') + (item.kind === 'media' ? 'Media disimpan. Kirim *audionya* dengan *.sac*.' : item.kind === 'audio' ? 'Audio disimpan. Kirim *media*-nya dengan *.sac*.' : 'Link disimpan. Kirim pasangannya dengan *.sac*.'))
      return true
    }
    if (busy()) { await reply('⏳ Tunggu sebentar ya.'); return true }
    sndPending.delete(key)
    sndLast.set(key, Date.now())
    await queued(async () => {
      const mi = pair.media, au = pair.audio
      const media = mi.kind === 'link' ? { type: 'video', animated: false, buf: (await sndDownloadAsVideo(mi.url, { forceSecs })).buf } : await sndLoad(sock, mi.target)
      const audioBuf = au.kind === 'link' ? (await sndDownloadAsVideo(au.url, { forceSecs })).buf : (await sndLoad(sock, au.target)).buf
      await sndSend(sock, groupId, m, await sndMerge(media, audioBuf, forceSecs))
    })
    return true
  }

  if (cmd === 'brat' || cmd === 'bratvid') {
    const t = (argText.trim() || sndQuotedText(m).trim()).slice(0, 250)
    if (!t) { await reply(`Contoh: .${cmd} halo semua`); return true }
    if (busy()) { await reply('⏳ Tunggu sebentar ya.'); return true }
    sndLast.set(key, Date.now())
    await queued(async () => {
      const webp = await sndBrat(t, cmd === 'bratvid')
      await sock.sendMessage(groupId, { sticker: sndAddExif(webp), isAnimated: cmd === 'bratvid' }, { quoted: m })
    })
    return true
  }

  if (cmd.startsWith('to')) {
    if (!target) { await reply(`Reply / kirim media dengan *.${cmd}*`); return true }
    if (busy()) { await reply('⏳ Tunggu sebentar ya.'); return true }
    sndLast.set(key, Date.now())
    await queued(async () => {
      const out = await sndConvert(cmd, await sndLoad(sock, target))
      if (out.kind === 'image') await send({ image: out.buf })
      else if (out.kind === 'video') await send({ video: out.buf, mimetype: 'video/mp4' })
      else if (out.kind === 'gif') await send({ video: out.buf, mimetype: 'video/mp4', gifPlayback: true })
      else if (out.kind === 'live') await sndSendLive(sock, groupId, m, out)
      else if (out.kind === 'audio') await send({ audio: out.buf, mimetype: 'audio/mpeg' })
      else await send({ audio: out.buf, mimetype: 'audio/ogg; codecs=opus', ptt: true })
    })
    return true
  }

  return false
}

// Jawaban teks biasa yang menunggu (mis. nama paket setelah .sapnew)
async function handlePlainReply(sock, m, groupId, text, key) {
  const nm = sapNaming.get(key)
  if (nm && nm.groupId === groupId && Date.now() - nm.at < SND_PENDING_TTL && text && !/^\./.test(text)) {
    sapNaming.delete(key)
    await sapCreate(sock, m, groupId, key, text).catch((e) => console.error('sapnew (nama) gagal |', e?.message || e))
    return true
  }
  return false
}

// ═══════════════ KONEKSI & LOOP UTAMA ═══════════════
// Error yang tidak tertangkap dicatat saja; bot tidak mati. Kalau errornya badak (lebih dari 5 dalam 1 menit),
// proses dihentikan supaya server (Railway) menyalakannya ulang dari kondisi bersih.
let crashCount = 0, crashAt = 0
function onCrash(where, e) {
  console.error(`${where}:`, e?.message || e)
  const now = Date.now()
  if (now - crashAt > 60000) { crashAt = now; crashCount = 0 }
  if (++crashCount > 5) { console.error('Terlalu banyak error dalam 1 menit — proses dihentikan agar dinyalakan ulang oleh server.'); process.exit(1) }
}
process.on('unhandledRejection', (e) => onCrash('unhandledRejection', e))
process.on('uncaughtException', (e) => onCrash('uncaughtException', e))
process.once('exit', sndAbortAll)

// Hukuman moderasi: hapus pesannya (status grup di-revoke), lalu beri peringatan / keluarkan
async function punish(sock, { groupId, m, sender, type, warnText, kickText }) {
  if (type === 'status') {
    const tryDelete = async (id) => {
      try { await sock.sendMessage(groupId, { delete: { remoteJid: groupId, fromMe: false, id, participant: m.key.participant } }) } catch {}
    }
    await tryDelete(m.key.id)
    try {
      await sock.relayMessage(groupId, { [wrapperName(m.message)]: { message: { protocolMessage: { key: { remoteJid: groupId, fromMe: false, id: m.key.id, participant: m.key.participant }, type: 0 } } } }, { messageId: newId(), additionalAttributes: { edit: '8' } })
    } catch {}
    for (const id of innerKeyIds(m.message)) if (id !== m.key.id) await tryDelete(id)
  } else {
    await sock.sendMessage(groupId, { delete: m.key }).catch(() => {})
  }

  const tag = '@' + sender.split('@')[0]
  if (type === 'status') {
    await sock.sendMessage(groupId, { text: kickText(tag), mentions: [sender] }).catch(() => {})
    await sock.groupParticipantsUpdate(groupId, [sender], 'remove').catch(() => {})
    return
  }

  if (type === 'spam') {
    const k = `${groupId}:${sender}:${type}`
    if (Date.now() - (spamWarnAt.get(k) || 0) < SPAM_WARN_COOLDOWN) return
    spamWarnAt.set(k, Date.now())
  }
  await sock.sendMessage(groupId, { text: warnText(tag), mentions: [sender] }).catch(() => {})
}

// Satu pesan masuk: simpan media, saring chat pribadi, jalankan perintah, lalu moderasi antispam
async function processIncoming(sock, m) {
  if (!m?.message || typeof m.message !== 'object') return
  // simpan dulu (termasuk pesan bot sendiri) supaya medianya masih bisa diambil saat di-quote
  if (sndHasMedia(m.message)) sndRemember(m)
  sndRememberLive(m)
  if (m.key.fromMe) return

  const chatId = m.key.remoteJid
  const isGroup = chatId.endsWith('@g.us')
  const msg = m.message
  if (isGroup) rememberSticker(chatId, m, msg)
  sndRememberSound(sock, m) // simpan audio stiker yang masuk ke cache (di latar belakang)

  const text = msgText(msg)
  let isPrivate = false
  if (!isGroup) {
    isPrivate = true
    // chat pribadi hanya dilayani kalau pengirimnya anggota salah satu grup bot
    if (!(await grpAllowedPrivate(sock, m))) return
  }

  if (await handleBanSticker(sock, m, chatId, text.trim())) return
  if (await handlePlainReply(sock, m, chatId, text.trim(), sndUserKey(m))) return
  if (await handleStickerSuite(sock, m, chatId, text.trim(), isPrivate)) return

  if (isPrivate) return

  if (sndStickerBanned(chatId, m, msg)) {
    await sock.sendMessage(chatId, { delete: m.key }).catch(() => {})
    return
  }

  const sender = m.key.participant || m.participant
  const isStatus = isGroupStatus(msg)
  const isChannel = !isStatus && isFromChannel(msg)
  const isMention = !isStatus && !isChannel && countMentions(msg) >= MENTION_LIMIT
  const isLink = !isStatus && !isChannel && !isMention && LINK_REGEX.test(text)
  const spamResult = !isStatus && trackSpam(chatId, sender, msg, text)
  const isSpam = !!spamResult

  if (!isStatus && !isChannel && !isMention && !isLink && !isSpam) return

  const type = isStatus ? 'status' : isChannel ? 'saluran' : isMention ? 'mention' : isLink ? 'link' : 'spam'
  const meta = await grpGetMeta(sock, chatId)
  const admins = meta.participants.filter((p) => p.admin)
  const isAdmin = (ids) => admins.some((p) => {
    const adminIds = [p.id, p.phoneNumber, p.lid].filter(Boolean).map(sndNorm)
    return ids.filter(Boolean).map(sndNorm).some((x) => adminIds.includes(x))
  })
  const botIsAdmin = isAdmin([sock.user?.id, sock.user?.lid])
  const senderIsAdmin = isAdmin([sender, m.key.participantAlt, m.key.participantPn])

  if (!botIsAdmin || senderIsAdmin) return

  if (isStatus) await punish(sock, { groupId: chatId, m, sender, type: 'status', kickText: (tag) => `🚫 ${tag} dikeluarkan karena bikin status grup (dilarang).` })
  else if (isChannel) await punish(sock, { groupId: chatId, m, sender, type: 'saluran', warnText: (tag) => `⚠️ ${tag}, dilarang teruskan pesan saluran!` })
  else if (isMention) await punish(sock, { groupId: chatId, m, sender, type: 'mention', warnText: (tag) => `⚠️ ${tag}, dilarang tag massal!` })
  else if (isLink) await punish(sock, { groupId: chatId, m, sender, type: 'link', warnText: (tag) => `⚠️ ${tag}, dilarang kirim link!` })
  else await punish(sock, { groupId: chatId, m, sender, type: 'spam', warnText: (tag) => ({
    'chat-dup': `⚠️ ${tag}, dilarang kirim chat yang sama berulang kali!`,
    'chat-flood': `⚠️ ${tag}, dilarang spam chat!`,
    'sticker-dup': `⚠️ ${tag}, dilarang kirim stiker yang sama berulang kali!`,
    'sticker-flood': `⚠️ ${tag}, dilarang spam stiker!`,
  })[spamResult.kind] })
}

let starting = false
let lastStart = 0
let reconnectDelay = 3000
async function start() {
  if (starting || Date.now() - lastStart < 2000) return
  starting = true
  lastStart = Date.now()
  let sock, saveCreds
  try {
    const auth = await useMultiFileAuthState(`${DATA_DIR}/session`)
    saveCreds = auth.saveCreds
    let version
    try { version = (await fetchLatestBaileysVersion()).version } catch {}
    sock = makeWASocket({ version, auth: auth.state, browser: Browsers.ubuntu('Chrome'), logger: pino({ level: 'silent' }) })
  } catch (e) {
    starting = false
    console.error('Koneksi gagal dibuat |', e?.message || e)
    setTimeout(start, reconnectDelay)
    return
  }
  curSock = sock
  starting = false

  sock.ev.on('creds.update', saveCreds)

  if (!sock.authState.creds.registered) {
    if (!PHONE_NUMBER) {
      console.error('ERROR: Set variabel PHONE_NUMBER dulu (contoh: PHONE_NUMBER=628123456789 node index.js)')
    } else {
      await sleep(3000)
      let retries = 3
      while (retries-- > 0) {
        try {
          const code = await sock.requestPairingCode(PHONE_NUMBER.replace(/[^0-9]/g, ''))
          console.log('╔══════════════════════╗')
          console.log('║  PAIRING CODE:', String(code).match(/.{1,4}/g).join('-'), '  ║')
          console.log('╚══════════════════════╝')
          break
        } catch (e) {
          console.error('Pairing code gagal |', e?.message || e)
          if (retries > 0) { console.log(`Coba lagi dalam 5 detik... (${retries} sisa)`); await sleep(5000) }
        }
      }
    }
  }

  sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
    if (qr) console.log('QR tersedia (scan dengan WhatsApp) — atau pakai pairing code di atas.')
    if (connection === 'open') {
      reconnectDelay = 3000
      console.log('Bot aktif ✅')
      // daftar anggota semua grup dimuat di latar belakang (dipakai untuk saringan chat pribadi)
      grpRegistryRefresh(sock).then(() => { if (DEBUG) console.log('daftar anggota grup termuat |', Object.keys(grpReg.groups).length, 'grup') })
    }
    if (connection === 'close') {
      if (curSock === sock) curSock = null
      const status = lastDisconnect?.error?.output?.statusCode
      console.log('Koneksi ditutup | status:', status)
      if (status === DisconnectReason.loggedOut) { console.log('Logout. Hapus folder session lalu jalankan lagi untuk pairing baru.'); return }
      // sambung ulang dengan jeda yang makin panjang (maks 60 detik) kalau koneksi terus gagal
      const delay = reconnectDelay
      reconnectDelay = Math.min(60000, reconnectDelay * 2)
      setTimeout(start, delay)
    }
  })

  sock.ev.on('messages.upsert', async ({ messages }) => {
    for (const m of messages) {
      try { await processIncoming(sock, m) } catch (e) { console.error('Error handler:', e?.message || e) }
    }
  })

  // ================= ANTI KUDETA =================
  const jidOf = (p) => (typeof p === 'string' ? p : p?.id)
  const anyIn = (a, b) => [...a].some((x) => b.has(x))

  sock.ev.on('group-participants.update', async (ev) => {
    const { id: groupId, author, action } = ev
    // daftar anggota & metadata grup diperbarui setiap ada perubahan anggota
    grpInvalidate(groupId)
    const botLeft = action === 'remove' && (ev.participants || []).map(jidOf).some((j) => j && [sock.user?.id, sock.user?.lid].filter(Boolean).map(jidTag).includes(jidTag(j)))
    if (botLeft) { delete grpReg.groups[groupId]; grpSave(); return }
    setTimeout(() => {
      sock.groupMetadata(groupId).then((meta) => { grpRegSet(groupId, meta); grpSave() }).catch(() => {})
    }, 3000)
    if (action !== 'demote' || !author) return
    try {
      const meta = await grpGetMeta(sock, groupId)
      const botIds = sndIdsOf([sock.user?.id, sock.user?.lid], meta)
      const authorIds = sndIdsOf([author, ev.authorPn], meta)
      if (anyIn(authorIds, botIds)) return
      const botIsAdmin = meta.participants.some((p) => p.admin && [p.id, p.phoneNumber, p.lid].filter(Boolean).map(sndNorm).some((x) => botIds.has(x)))
      if (!botIsAdmin) return

      const victims = (ev.participants || []).map(jidOf).filter(Boolean).filter((t) => {
        const tIds = sndIdsOf([t], meta)
        return !anyIn(tIds, authorIds) && !anyIn(tIds, botIds)
      })
      if (!victims.length) return

      let restored = true
      try { await sock.groupParticipantsUpdate(groupId, victims, 'promote') } catch (e) { restored = false }

      const k = `kudeta:${groupId}:${sndNorm(author)}`
      warns[k] = (warns[k] || 0) + 1
      save()
      const tag = '@' + sndNorm(author)

      if (warns[k] <= MAX_WARN) {
        await sock.sendMessage(groupId, { text: `⚠️ ${tag}, dilarang menurunkan admin grup!\n` + (restored ? 'Admin yang diturunkan sudah dikembalikan.\n' : '') + `Peringatan ${warns[k]}/${MAX_WARN}. Ulangi lagi = kamu diturunkan dari admin.`, mentions: [author] }).catch(() => {})
      } else {
        let authorDemoted = true
        try { await sock.groupParticipantsUpdate(groupId, [author], 'demote') } catch (e) { authorDemoted = false }
        await sock.sendMessage(groupId, { text: `🚨 ${tag} menurunkan admin grup lagi!\n` + (authorDemoted ? `${tag} diturunkan dari admin.\n` : '') + (restored ? 'Admin yang diturunkan sudah dikembalikan.' : ''), mentions: [author] }).catch(() => {})
        delete warns[k]
        save()
      }
    } catch (e) { console.error('Error anti kudeta:', e?.message || e) }
  })
}

// Muat ulang daftar anggota grup setiap 30 menit supaya orang yang keluar dari grup tidak lagi bisa chat pribadi
setInterval(() => { if (curSock) grpRegistryRefresh(curSock) }, 30 * 60 * 1000).unref()

patchSoundStickerProto()
sndCleanTmp()

module.exports = {
  sndConvert, sndFromVideo, sndFromImage, sndMerge, sndSend, sndSendLive, sndAddExif, sndLiveFromImage, sndLiveBuild,
  sndTarget, sndDescribe, sndLoad, sndFetchWA, sndStickerOgg, sndCachePut, sndCacheByWebp, sndCacheById, sndMsgStore, sndRemember, sndRememberLive,
  sndLiveChild, sndEmbeddedMp4, sndDownloadLink, sndDownloadAsVideo, sndResolve, sndTikwm, sndYtDlp, sndHttp, sndFriendly, sndClipSeconds, sndEncodeWebp, sndProbe,
  handleStickerSuite, handlePlainReply, sapCreate, sapApply, sapAsk, sapListText, sapListPack, sapRemoveSticker, sapDropPack, sapPacks, sapBatch, sapNaming, sapTikTok,
  grpIsMember, grpRegSet, grpReg, grpAllowedPrivate, grpGetMeta, f4iiFind, f4iiSend, sndBrat, sndIsVideoBuf, unwrap, sndContext, patchSoundStickerProto, msgText,
  processIncoming, handleBanSticker, sndStickerBanned, sapDb, sndQueueSize,
  // dipakai uji lokal: pasang sock palsu supaya pengecekan "pesan dari bot sendiri" jalan tanpa koneksi
  _setCurSock: (s) => { curSock = s },
}

if (require.main === module) start()
