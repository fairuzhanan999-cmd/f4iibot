// WhatsApp Bot (Baileys) — F4ii Bot
// Moderasi otomatis : anti-link (khusus link WhatsApp), anti status grup (kick), anti saluran,
//                     anti kudeta, anti mention, antispamchat, antispamsticker
// Stiker (semua grup) : .sa .sac .sapnew .sap .saplist .menu .toimg .tovideo .togif .tolive .toaudio .tovn
//                       .brat .bratvid .bansticker .unbansticker  — semua stiker bernama "Sticker By F4ii"
// Anti-Link, Anti Saluran, Anti Mention, Antispam: hapus pesan + warn (tanpa kick). Admin kebal.
// Anti Kudeta: warn 1x, berikutnya diturunin dari admin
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
const DUP_MAX = 2 // pesan teks / stiker yang sama segini kali dalam DUP_WINDOW = dihapus
const DUP_WINDOW = 30000 // (ms)
const ANTISPAM_CHAT = true // antispamchat: chat sama 2x / chat beruntun -> hapus + warn
const ANTISPAM_STICKER = true // antispamsticker: stiker (biasa / audio) sama 2x / stiker beruntun -> hapus + warn
const SPAM_WARN_COOLDOWN = 30000 // jeda antar warn spam (ms) biar bot ga ikut spam
fs.mkdirSync(DATA_DIR, { recursive: true })
const DB = `${DATA_DIR}/warns.json`
const warns = fs.existsSync(DB) ? JSON.parse(fs.readFileSync(DB)) : {}
const save = () => fs.writeFileSync(DB, JSON.stringify(warns, null, 2))

// anti-link: HANYA link WhatsApp (grup, saluran, wa.me, dll). Link lain (TikTok, YouTube, dll) dibiarkan.
const LINK_REGEX = /(chat\.whatsapp\.com|api\.whatsapp\.com|wa\.me|wa\.link|whatsapp\.com\/(channel|invite))\/?\S*/i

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
      x.audioStickerMessage?.message || // FutureProofMessage{message: stickerMessage}
      null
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
  for (const [k, arr] of spamLog) if (!arr.length || now - arr[arr.length - 1].t > DUP_WINDOW) spamLog.delete(k)
}, 60000).unref()

const CHAT_TYPES = [
  'conversation', 'extendedTextMessage', 'imageMessage', 'videoMessage',
  'audioMessage', 'documentMessage', 'contactMessage', 'locationMessage', 'pollCreationMessage',
]
// return: { kind: 'chat-dup'|'chat-flood'|'sticker-dup'|'sticker-flood', dup: bool } | false
// chat & stiker dilacak terpisah (antispamchat / antispamsticker); stiker audio ikut terhitung
function trackSpam(groupId, sender, message, text) {
  const inner = unwrap(message) || message
  const stk = inner.stickerMessage
  const kind = stk ? 'sticker' : CHAT_TYPES.some((t) => inner[t]) ? 'chat' : null
  if (!kind) return false // abaikan reaksi, protokol, dll
  if (kind === 'chat' && !ANTISPAM_CHAT) return false
  if (kind === 'sticker' && !ANTISPAM_STICKER) return false
  const now = Date.now()
  const key = `${groupId}:${String(sender).split(':')[0]}:${kind}`
  const arr = (spamLog.get(key) || []).filter((x) => now - x.t < DUP_WINDOW)
  // tanda pesan: stiker yang sama (hash file), atau teks yang sama
  const raw = stk ? stk.fileSha256 || stk.fileEncSha256 || stk.mediaKey : null
  const sig = stk
    ? raw
      ? 'stk:' + Buffer.from(raw).toString('base64')
      : 'stk:' + (stk.directPath || stk.url || '')
    : (text || '').trim().toLowerCase()
  arr.push({ t: now, sig })
  spamLog.set(key, arr)
  const dup = sig ? arr.filter((x) => x.sig === sig).length : 0
  if (dup >= DUP_MAX) return { kind: kind + '-dup', dup: true }
  if (arr.filter((x) => now - x.t < SPAM_WINDOW).length > SPAM_MAX) return { kind: kind + '-flood', dup: false }
  return false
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

// ═══════════════ STIKER AUDIO & KOMANDO STIKER — semua grup ═══════════════
// .sa   : video / link sosmed -> stiker audio (suara dari videonya)
// .sac  : audio + media (urutan bebas) -> stiker audio
// .sapnew / .sap / .saplist : paket stiker audio dari link sosmed
// .toimg .tovideo .togif .tolive .toaudio .tovn : konversi media
// .brat .bratvid : stiker Brat
// .bansticker / .unbansticker (admin) : larang seseorang kirim stiker
// Format stiker audio WhatsApp: audioStickerMessage(134) -> stickerMessage -> audioMessage(26).
// Baileys belum punya field ini, jadi encoder & decoder protobuf-nya di-patch saat runtime.
const STICKER_NAME = 'Sticker By F4ii : https://whatsapp.com/channel/0029VbEGaLG77qVQFjZ2yx1T'
const STICKER_AUTHOR = 'F4ii'
const SND_SECONDS = 10 // durasi semua stiker audio
const SND_MAX_INPUT_MB = 20
const SND_MAX_WEBP_KB = 500 // batas ukuran stiker animasi (batas WhatsApp)
const SND_PENDING_TTL = 3 * 60 * 1000 // jarak maksimal antar 2 langkah .sac / pilih paket
const SND_COOLDOWN = 8000
const SAP_MAX_LINKS = 10

const sndOs = require('os')
const sndPath = require('path')
const sndCrypto = require('crypto')
const { spawn: sndSpawn } = require('child_process')
const sndDns = require('dns').promises
let SND_FFMPEG = 'ffmpeg'
try {
  SND_FFMPEG = require('ffmpeg-static') || 'ffmpeg'
} catch {}
const sndLogger = pino({ level: 'silent' })
const SND_UA =
  'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Mobile Safari/537.36'
const sndNorm = (j = '') => String(j).split(':')[0].split('@')[0]
const sndSha = (buf) => sndCrypto.createHash('sha256').update(buf).digest('hex')
const sndVarint = (n) => {
  const o = []
  while (n > 127) {
    o.push((n & 127) | 128)
    n >>>= 7
  }
  o.push(n)
  return Buffer.from(o)
}

// ── patch protobuf: kirim & terima stiker audio ──
let sndPatched = false
function sndScanField(raw, field) {
  let i = 0
  const varint = () => {
    let r = 0
    let sh = 0
    let b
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
function patchSoundStickerProto() {
  try {
    const Msg = baileys.proto.Message
    const Sticker = Msg.StickerMessage
    const Audio = Msg.AudioMessage
    const supportedEnc = (T, obj) => {
      try {
        return T.encode(T.create(obj)).finish().length > 0
      } catch {
        return false
      }
    }
    // ---- kirim (encode) ----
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
          w.uint32(1074).bytes(
            Buffer.concat([Buffer.from([0x0a]), sndVarint(bytes.length), bytes])
          )
        }
        return w
      }
    }
    // ---- terima (decode) ----
    const sliceOf = (reader, length) => {
      if (reader && reader.buf && typeof reader.pos === 'number')
        return reader.buf.subarray(reader.pos, length === undefined ? reader.len : reader.pos + length)
      return length === undefined ? reader : reader.subarray(0, length)
    }
    {
      const orig = Sticker.decode
      Sticker.decode = function (reader, length, ...rest) {
        let raw = null
        try {
          raw = sliceOf(reader, length)
        } catch {}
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
        try {
          raw = sliceOf(reader, length)
        } catch {}
        const m = orig.call(this, reader, length, ...rest)
        try {
          const b = raw && !m.audioStickerMessage ? sndScanField(raw, 134) : null
          const fp = b && sndScanField(b, 1)
          if (fp) m.audioStickerMessage = { message: Msg.decode(fp) }
        } catch {}
        return m
      }
    }
    // fromObject membuang field yang tidak dikenal -> bawa manual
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
  } catch (e) {
    console.error('patch stiker audio gagal |', e?.message || e)
  }
  return sndPatched
}
patchSoundStickerProto()

// ── nama stiker (EXIF di dalam file WebP) ──
function sndAddExif(buf, name = STICKER_NAME, publisher = STICKER_AUTHOR) {
  try {
    if (buf.length < 20 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP')
      return buf
    const chunks = []
    for (let p = 12; p + 8 <= buf.length; ) {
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
      let w, h
      let alpha = 0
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
    const json = Buffer.from(
      JSON.stringify({
        'sticker-pack-id': sndCrypto.randomBytes(16).toString('hex'),
        'sticker-pack-name': name,
        'sticker-pack-publisher': publisher,
        emojis: [],
      }),
      'utf8'
    )
    const head = Buffer.from([
      0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00, 0x00, 0x00, 0x16,
      0x00, 0x00, 0x00,
    ])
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
  } catch {
    return buf
  }
}

// ── ffmpeg ──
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
      code === 0
        ? resolve()
        : reject(
            new Error(
              err
                .split('\n')
                .map((x) => x.trim())
                .filter(Boolean)
                .slice(-2)
                .join(' | ')
                .slice(0, 300) || 'ffmpeg exit ' + code
            )
          )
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
      resolve({
        audio: /Audio:/.test(err),
        video: /Video:/.test(err),
        seconds: d ? +d[1] * 3600 + +d[2] * 60 + +d[3] : 0,
      })
    })
  })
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
  const tries = [
    [15, 50, secs], [15, 40, secs], [15, 30, secs], [12, 35, secs], [12, 25, secs], [10, 25, secs],
    [10, 18, secs], [8, 15, secs], [8, 10, secs], [6, 10, secs], [6, 8, Math.min(secs, 6)], [5, 8, Math.min(secs, 4)],
  ]
  const limit = SND_MAX_WEBP_KB * 1024
  for (let i = 0; i < tries.length; ) {
    const [fps, q, dur] = tries[i]
    await sndRun([
      '-y', '-t', String(dur), '-i', inp, '-an', '-sn', '-vf', `fps=${fps},${SND_FIT}`, '-c:v', 'libwebp',
      '-lossless', '0', '-q:v', String(q), '-compression_level', '3', '-loop', '0', '-vsync', '0', out,
    ])
    const size = fs.statSync(out).size
    if (size <= limit) return
    i += size > limit * 2.2 ? 3 : size > limit * 1.4 ? 2 : 1
  }
  throw new Error('sticker animasi kebesaran')
}
const sndStaticWebp = (inp, out) =>
  sndRun(['-y', '-i', inp, '-frames:v', '1', '-vf', SND_FIT, '-c:v', 'libwebp', '-lossless', '0', '-q:v', '75', out])
async function sndOpus(inp, out, secs) {
  const wav = out + '.wav'
  await sndRun(['-y', '-i', inp, '-vn', '-t', String(secs), '-ac', '1', '-ar', '48000', wav])
  const d = (await sndProbe(wav)).seconds
  const loop = d >= 0.3 && d < secs - 0.05
  await sndRun([
    '-y', ...(loop ? ['-stream_loop', '-1'] : []), '-i', wav, '-t', String(secs), '-c:a', 'libopus', '-b:a', '32k', out,
  ])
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

// ── unduh dari link sosmed ──
function sndPrivateIp(ip) {
  const l = ip.toLowerCase()
  if (l.includes(':'))
    return (
      l === '::1' ||
      l === '::' ||
      /^(fc|fd|fe8|fe9|fea|feb)/.test(l) ||
      /^::ffff:(127|10|0|169\.254|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(l)
    )
  const [a, b] = l.split('.').map(Number)
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b <= 127)
  )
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
const sndFindUrls = (t) => [...new Set(String(t || '').match(/https?:\/\/[^\s<>"']+/gi) || [])]
const sndIsTikTok = (u) => {
  try {
    return /(^|\.)tiktok\.com$/i.test(new URL(u).hostname)
  } catch {
    return false
  }
}
async function sndFetchBuf(u, base) {
  const url = new URL(u, base).toString()
  if (!(await sndSafeUrl(url))) throw new Error('alamat file tidak diizinkan')
  const r = await fetch(url, {
    headers: { 'user-agent': SND_UA },
    signal: AbortSignal.timeout(60000),
    redirect: 'follow',
  })
  if (!r.ok) throw new Error('HTTP ' + r.status)
  const max = SND_MAX_INPUT_MB * 1048576
  if (Number(r.headers.get('content-length') || 0) > max) throw new Error('file terlalu besar')
  const buf = Buffer.from(await r.arrayBuffer())
  if (buf.length > max) throw new Error('file terlalu besar')
  return buf
}
function sndSlideshow(images, audioBuf) {
  return sndWithTmp(async (dir) => {
    const n = images.length
    const d = Math.max(1.2, Math.min(2.5, SND_SECONDS / n))
    let list = ''
    images.forEach((b, i) => {
      const f = sndPath.join(dir, `i${i}.img`)
      fs.writeFileSync(f, b)
      list += `file '${f}'\nduration ${d}\n`
    })
    list += `file '${sndPath.join(dir, `i${n - 1}.img`)}\n`
    const lf = sndPath.join(dir, 'list.txt')
    fs.writeFileSync(lf, list)
    const out = sndPath.join(dir, 'slide.mp4')
    const aud = sndPath.join(dir, 'a.bin')
    if (audioBuf) fs.writeFileSync(aud, audioBuf)
    await sndRun([
      '-y', '-f', 'concat', '-safe', '0', '-i', lf, ...(audioBuf ? ['-i', aud] : []), '-t', String(SND_SECONDS),
      '-vf', 'scale=720:1280:force_original_aspect_ratio=decrease,pad=720:1280:(ow-iw)/2:(oh-ih)/2:black,setsar=1,fps=15,format=yuv420p',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28',
      ...(audioBuf ? ['-c:a', 'aac', '-shortest'] : ['-an']), '-movflags', '+faststart', out,
    ])
    return fs.readFileSync(out)
  })
}
async function sndTikwm(url) {
  const r = await fetch('https://www.tikwm.com/api/?hd=1&url=' + encodeURIComponent(url), {
    headers: { 'user-agent': SND_UA },
    signal: AbortSignal.timeout(30000),
  })
  if (!r.ok) throw new Error('tikwm HTTP ' + r.status)
  const j = await r.json()
  if (!j || j.code !== 0 || !j.data) throw new Error('tikwm: ' + (j?.msg || 'gagal'))
  const d = j.data
  const images = Array.isArray(d.images) ? d.images.filter(Boolean) : []
  if (images.length) {
    const imgs = []
    for (const u of images.slice(0, 15)) imgs.push(await sndFetchBuf(u, 'https://www.tikwm.com'))
    const music = d.music || d.music_info?.play
    const audio = music ? await sndFetchBuf(music, 'https://www.tikwm.com').catch(() => null) : null
    return sndSlideshow(imgs, audio)
  }
  const v = d.hdplay || d.play || d.wmplay
  if (!v) throw new Error('tikwm: tidak ada video')
  return sndFetchBuf(v, 'https://www.tikwm.com')
}
async function sndEnsureYtDlp() {
  const bin = sndPath.resolve(DATA_DIR, 'yt-dlp')
  const fresh = fs.existsSync(bin) && Date.now() - fs.statSync(bin).mtimeMs < 3 * 86400000
  if (fresh) return bin
  try {
    console.log('Mengunduh yt-dlp...')
    const file = process.arch === 'arm64' ? 'yt-dlp_linux_aarch64' : 'yt-dlp_linux'
    const r = await fetch(`https://github.com/yt-dlp/yt-dlp/releases/latest/download/${file}`, {
      redirect: 'follow',
      signal: AbortSignal.timeout(180000),
    })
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
async function sndYtDlp(url) {
  const bin = await sndEnsureYtDlp()
  return sndWithTmp(
    (dir) =>
      new Promise((resolve, reject) => {
        const args = [
          '--no-playlist', '--no-warnings', '--no-progress', '--socket-timeout', '20',
          '--max-filesize', SND_MAX_INPUT_MB + 'M', '--match-filter', 'duration<=900',
          '-f', 'b[height<=480]/bv*[height<=480]+ba/b[height<=720]/b/bv*+ba',
          '--concurrent-fragments', '4', '--merge-output-format', 'mp4',
          ...(sndPath.isAbsolute(SND_FFMPEG) ? ['--ffmpeg-location', SND_FFMPEG] : []),
          '-o', sndPath.join(dir, 'dl.%(ext)s'), '--', url,
        ]
        const p = sndSpawn(bin, args)
        let err = ''
        p.stderr.on('data', (d) => (err += d))
        const t = setTimeout(() => {
          p.kill('SIGKILL')
          reject(new Error('unduh timeout'))
        }, 150000)
        p.on('error', (e) => {
          clearTimeout(t)
          reject(e)
        })
        p.on('close', (code) => {
          clearTimeout(t)
          const f = fs.readdirSync(dir).find((x) => x.startsWith('dl.'))
          if (code === 0 && f) return resolve(fs.readFileSync(sndPath.join(dir, f)))
          const line = err.split('\n').filter((x) => /ERROR/.test(x)).pop() || err.slice(-150)
          reject(new Error('gagal unduh: ' + line.replace(/^ERROR:\s*/, '').slice(0, 140)))
        })
      })
  )
}
// link -> Buffer video (slideshow foto dirender jadi video).
// TikTok: coba tikwm dulu, lalu yt-dlp. Foto/slideshow TikTok ditangani tikwm.
async function sndDownloadLink(url) {
  if (!(await sndSafeUrl(url))) throw new Error('link tidak valid / tidak diizinkan')
  let tikErr
  if (sndIsTikTok(url)) {
    try {
      return await sndTikwm(url)
    } catch (e) {
      tikErr = e
      console.error('tikwm gagal |', e?.message || e)
    }
  }
  try {
    return await sndYtDlp(url)
  } catch (e) {
    if (tikErr && /\/photo\//i.test(url))
      throw new Error('Link foto TikTok gagal diambil: ' + String(tikErr.message).slice(0, 100))
    throw e
  }
}

// ── pembuat stiker audio ──
function sndFromVideo(videoBuf) {
  return sndWithTmp(async (dir) => {
    const inp = sndPath.join(dir, 'in.bin')
    const webp = sndPath.join(dir, 'o.webp')
    const ogg = sndPath.join(dir, 'o.ogg')
    fs.writeFileSync(inp, videoBuf)
    const info = await sndProbe(inp)
    if (!info.video) throw new Error('ini bukan video (tidak ada gambarnya)')
    await sndAnimatedWebp(inp, webp, SND_SECONDS)
    const webpBuf = fs.readFileSync(webp)
    const animated = sndIsAnimatedWebp(webpBuf)
    if (!info.audio) return { webp: webpBuf, ogg: null, seconds: 0, animated, reason: 'novoice' }
    const src = await sndOpus(inp, ogg, SND_SECONDS)
    const vol = await sndMaxVolume(ogg)
    console.log(
      `.sa | webp ${Math.round(webpBuf.length / 1024)}KB | ogg ${Math.round(
        fs.statSync(ogg).size / 1024
      )}KB (asli ${src.toFixed(1)}s -> ${SND_SECONDS}s) | volume puncak ${vol} dB`
    )
    if (src < 0.3 || (vol !== null && vol < -50))
      return { webp: webpBuf, ogg: null, seconds: 0, animated, reason: 'silent' }
    return { webp: webpBuf, ogg: fs.readFileSync(ogg), seconds: SND_SECONDS, animated }
  })
}
function sndMerge(media, audioBuf) {
  return sndWithTmp(async (dir) => {
    const med = sndPath.join(dir, 'med.bin')
    const aud = sndPath.join(dir, 'aud.bin')
    const webp = sndPath.join(dir, 'o.webp')
    const ogg = sndPath.join(dir, 'o.ogg')
    fs.writeFileSync(med, media.buf)
    fs.writeFileSync(aud, audioBuf)
    if (!(await sndProbe(aud)).audio) throw new Error('sumber suara tidak punya audio')
    let webpBuf
    if (media.type === 'sticker') {
      webpBuf = media.buf
    } else if (media.type === 'video') {
      if (!(await sndProbe(med)).video) throw new Error('ini bukan video (tidak ada gambarnya)')
      await sndAnimatedWebp(med, webp, SND_SECONDS)
      webpBuf = fs.readFileSync(webp)
    } else {
      await sndStaticWebp(med, webp)
      webpBuf = fs.readFileSync(webp)
    }
    const animated = sndIsAnimatedWebp(webpBuf)
    const src = await sndOpus(aud, ogg, SND_SECONDS)
    if (src < 0.3) throw new Error('audionya terlalu pendek / hening')
    console.log(
      `.sac | webp ${Math.round(webpBuf.length / 1024)}KB | ogg ${Math.round(
        fs.statSync(ogg).size / 1024
      )}KB (asli ${src.toFixed(1)}s -> ${SND_SECONDS}s) | volume puncak ${await sndMaxVolume(ogg)} dB`
    )
    return { webp: webpBuf, ogg: fs.readFileSync(ogg), seconds: SND_SECONDS, animated }
  })
}
async function sndSend(sock, jid, quoted, { webp, ogg, seconds, animated }) {
  const tagged = sndAddExif(webp)
  if (!ogg) return sock.sendMessage(jid, { sticker: tagged, isAnimated: animated }, { quoted })
  if (!sndPatched) {
    await sock.sendMessage(jid, { sticker: tagged, isAnimated: animated }, { quoted })
    return sock.sendMessage(jid, { audio: ogg, mimetype: 'audio/ogg; codecs=opus', ptt: true }, { quoted })
  }
  const up = { upload: sock.waUploadToServer, logger: sndLogger }
  const s = await baileys.prepareWAMessageMedia({ sticker: tagged, isAnimated: animated }, up)
  const a = await baileys.prepareWAMessageMedia({ audio: ogg, mimetype: 'audio/ogg; codecs=opus' }, up)
  const stickerMessage = {
    ...s.stickerMessage,
    mimetype: 'image/webp',
    isAnimated: animated,
    width: 512,
    height: 512,
    audioMessage: { ...a.audioMessage, mimetype: 'audio/ogg; codecs=opus', seconds, ptt: false },
  }
  await sock.relayMessage(
    jid,
    { audioStickerMessage: { message: { stickerMessage } } },
    { messageId: newId() }
  )
}

// ── antrean stiker audio: satu per satu, terpisah untuk tiap grup ──
const sndQueues = new Map()
const sndQueueSize = (gid) => sndQueues.get(gid)?.size || 0
function sndQueueRun(gid, job) {
  const q = sndQueues.get(gid) || { chain: Promise.resolve(), size: 0 }
  sndQueues.set(gid, q)
  q.size++
  const run = q.chain.then(job)
  q.chain = run
    .catch(() => {})
    .then(() => {
      if (--q.size === 0) sndQueues.delete(gid)
    })
  return run
}

// ── pesan: media/audio yang dimaksud ──
function sndContext(msg) {
  const x = unwrap(msg) || msg || {}
  return Object.values(x).find((v) => v && typeof v === 'object' && v.contextInfo)?.contextInfo
}
function sndDescribe(message) {
  const x = unwrap(message) || message || {}
  const size = (o) => Number(o?.fileLength?.low ?? o?.fileLength ?? 0)
  if (x.imageMessage) return { type: 'image', size: size(x.imageMessage), isViewOnce: !!x.imageMessage.viewOnce }
  if (x.videoMessage) return { type: 'video', size: size(x.videoMessage), isViewOnce: !!x.videoMessage.viewOnce }
  if (x.stickerMessage)
    return {
      type: 'sticker',
      animated: !!x.stickerMessage.isAnimated,
      hasAudio: !!x.stickerMessage.audioMessage,
      size: size(x.stickerMessage),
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
  if (own) return { ...own, dl: { key: m.key, message: unwrap(m.message) || m.message } }
  const ci = sndContext(m.message)
  const q = ci?.quotedMessage
  const d = q && sndDescribe(q)
  if (!d) return null
  return {
    ...d,
    dl: {
      key: { remoteJid: m.key.remoteJid, id: ci.stanzaId, participant: ci.participant, fromMe: false },
      message: unwrap(q) || q,
    },
  }
}
function sndQuotedText(m) {
  const q = sndContext(m.message)?.quotedMessage
  const x = q && (unwrap(q) || q)
  return x
    ? x.conversation || x.extendedTextMessage?.text || x.imageMessage?.caption || x.videoMessage?.caption || ''
    : ''
}
async function sndLoad(sock, target) {
  const download = (dl) =>
    baileys.downloadMediaMessage(dl, 'buffer', {}, { logger: sndLogger, reuploadRequest: sock.updateMediaMessage })
  const out = { type: target.type, animated: !!target.animated, buf: await download(target.dl) }
  const st = target.dl.message?.stickerMessage
  if (target.type === 'sticker' && st?.audioMessage) {
    try {
      out.audioBuf = await download({ key: target.dl.key, message: { audioMessage: st.audioMessage } })
    } catch {}
  }
  return out
}
function sndFriendly(e) {
  const t = String(e?.message || e)
  if (/Link foto TikTok gagal/i.test(t)) return t
  if (/Unsupported URL/i.test(t) && /\/photo\//i.test(t))
    return 'Link foto / slideshow gagal diambil. Coba kirim ulang sebentar lagi.'
  if (/10231|not available|unavailable|removed|deleted/i.test(t))
    return 'Video tidak tersedia (dihapus / diblokir wilayah / privat).'
  if (/Unsupported URL/i.test(t)) return 'Link ini belum didukung.'
  if (/private|login|sign in|cookies|age/i.test(t)) return 'Video privat / butuh login.'
  if (/larger than|max-filesize|terlalu besar/i.test(t)) return `File terlalu besar (maks ${SND_MAX_INPUT_MB} MB).`
  if (/does not pass filter|duration/i.test(t)) return 'Video terlalu panjang (maks 15 menit).'
  if (/timeout/i.test(t)) return 'Prosesnya kelamaan (timeout), coba yang lebih pendek.'
  const line = t.split('\n').map((x) => x.trim()).filter(Boolean).pop() || t
  return line.slice(0, 160)
}
function sndUserKey(m) {
  const c = [m.key.participant, m.key.participantAlt, m.key.participantPn, m.participant, m.key.remoteJid].filter(Boolean)
  return sndNorm(c.find((x) => x.endsWith('@s.whatsapp.net')) || c[0])
}

// ── konversi media (.toimg .tovideo .togif .tolive .toaudio .tovn) ──
const SND_EVEN = 'scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p'
const SND_VENC = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-movflags', '+faststart']
async function sndStickerFrames(buf, dir) {
  let sharp
  try {
    sharp = require('sharp')
  } catch {
    throw new Error('Stiker animasi butuh modul sharp, belum terpasang di server.')
  }
  const meta = await sharp(buf, { animated: true }).metadata()
  const pages = meta.pages || 1
  const delays = meta.delay || []
  let list = ''
  let last = ''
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
async function sndConvert(cmd, media) {
  const { type, buf, animated, audioBuf } = media
  return sndWithTmp(async (dir) => {
    const med = sndPath.join(dir, 'med.bin')
    fs.writeFileSync(med, buf)
    let aud = null
    if (type === 'audio') aud = med
    else if (type === 'video') {
      const pi = await sndProbe(med)
      if (!pi.video && !pi.audio) throw new Error('File ini tidak bisa dibaca sebagai video.')
      if (pi.audio) aud = med
    } else if (type === 'sticker' && audioBuf) {
      aud = sndPath.join(dir, 'aud.bin')
      fs.writeFileSync(aud, audioBuf)
    }
    const noAudioMsg = () =>
      type === 'image'
        ? 'Foto tidak punya suara, jadi tidak bisa dijadikan audio.'
        : type === 'sticker'
        ? 'Stiker ini tidak punya audio (hanya Stiker Audio yang bisa dijadikan audio).'
        : 'Video ini tidak punya suara.'

    if (cmd === 'toaudio' || cmd === 'tovn') {
      if (!aud) throw new Error(noAudioMsg())
      const out = sndPath.join(dir, cmd === 'toaudio' ? 'o.mp3' : 'o.ogg')
      if (cmd === 'toaudio')
        await sndRun([
          '-y', '-i', aud, '-vn', '-t', '900', '-ac', '2', '-ar', '44100', '-c:a', 'libmp3lame', '-b:a', '128k', out,
        ])
      else
        await sndRun([
          '-y', '-i', aud, '-vn', '-t', '300', '-ac', '1', '-ar', '48000', '-c:a', 'libopus', '-b:a', '32k', out,
        ])
      return { kind: cmd === 'toaudio' ? 'audio' : 'vn', buf: fs.readFileSync(out) }
    }

    if (type === 'audio') {
      throw new Error(
        cmd === 'toimg'
          ? 'Audio tidak bisa dijadikan gambar. Kirim stiker, foto, GIF, atau video.'
          : 'Audio tidak punya gambar, jadi tidak bisa dijadikan ' +
              (cmd === 'tovideo' ? 'video' : cmd === 'togif' ? 'GIF' : 'Live Photo') +
              '. Pakai .toaudio / .tovn, atau kirim media bergambar.'
      )
    }

    if (cmd === 'toimg') {
      if (type === 'image') return { kind: 'image', buf }
      if (type === 'sticker' && animated) {
        let sharp
        try {
          sharp = require('sharp')
        } catch {
          throw new Error('Stiker animasi butuh modul sharp, belum terpasang di server.')
        }
        return { kind: 'image', buf: await sharp(buf, { page: 0 }).png().toBuffer() }
      }
      const out = sndPath.join(dir, 'o.png')
      await sndRun(['-y', '-i', med, ...(type === 'video' ? ['-vf', 'thumbnail=40'] : []), '-frames:v', '1', out])
      return { kind: 'image', buf: fs.readFileSync(out) }
    }

    // tovideo / togif / tolive
    const out = sndPath.join(dir, 'o.mp4')
    if (type === 'video') {
      const gif = cmd === 'togif'
      const live = cmd === 'tolive'
      await sndRun([
        '-y', '-t', live ? '3' : gif ? String(SND_SECONDS) : '120', '-i', med, '-map', '0:v:0',
        ...(gif || !aud ? ['-an'] : ['-map', '0:a:0', '-c:a', 'aac']), '-vf', SND_EVEN, ...SND_VENC, out,
      ])
      return { kind: gif ? 'gif' : 'video', buf: fs.readFileSync(out) }
    }
    let vis = med
    let moving = false
    if (type === 'sticker' && animated) {
      const list = await sndStickerFrames(buf, dir)
      vis = sndPath.join(dir, 'cycle.mp4')
      await sndRun([
        '-y', '-f', 'concat', '-safe', '0', '-i', list, '-vf', SND_EVEN, '-c:v', 'libx264', '-preset', 'veryfast',
        '-crf', '26', '-an', vis,
      ])
      moving = true
    }
    const live = cmd === 'tolive'
    const useAud = aud && cmd !== 'togif'
    const audLen = useAud ? (await sndProbe(aud)).seconds : 0
    const secs = live ? 3 : useAud ? Math.min(SND_SECONDS, Math.max(1, audLen)) : cmd === 'togif' ? 4 : 3
    await sndRun([
      '-y', ...(moving ? ['-stream_loop', '-1'] : ['-loop', '1']), '-i', vis, ...(useAud ? ['-i', aud] : []),
      '-t', String(secs), '-map', '0:v:0', ...(useAud ? ['-map', '1:a:0', '-c:a', 'aac'] : ['-an']),
      '-vf', SND_EVEN, ...SND_VENC, out,
    ])
    return { kind: cmd === 'togif' ? 'gif' : 'video', buf: fs.readFileSync(out) }
  })
}

// ── Brat ──
let sndFontPath = null
function sndFindFont() {
  if (sndFontPath) return sndFontPath
  const cands = []
  try {
    cands.push(require.resolve('dejavu-fonts-ttf/ttf/DejaVuSansCondensed.ttf'))
  } catch {}
  cands.push(
    sndPath.resolve(DATA_DIR, 'brat-font.ttf'),
    '/usr/share/fonts/truetype/dejavu/DejaVuSansCondensed.ttf',
    '/usr/share/fonts/dejavu/DejaVuSansCondensed.ttf',
    '/usr/share/fonts/TTF/DejaVuSansCondensed.ttf',
    '/usr/share/fonts/truetype/liberation/LiberationSansNarrow-Regular.ttf'
  )
  for (const f of cands) if (fs.existsSync(f)) return (sndFontPath = f)
  const found = []
  const walk = (d, depth) => {
    if (depth > 4) return
    let ents = []
    try {
      ents = fs.readdirSync(d, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of ents) {
      const p = sndPath.join(d, e.name)
      if (e.isDirectory()) walk(p, depth + 1)
      else if (/\.ttf$/i.test(e.name) && !/(bold|italic|oblique|mono|symbol|emoji)/i.test(e.name)) found.push(p)
    }
  }
  for (const d of ['/usr/share/fonts', '/usr/local/share/fonts', '/nix/store']) walk(d, 0)
  found.sort((a, b) => (/(condensed|narrow)/i.test(b) ? 1 : 0) - (/(condensed|narrow)/i.test(a) ? 1 : 0))
  if (found[0]) return (sndFontPath = found[0])
  return null
}
async function sndEnsureFont() {
  const f = sndFindFont()
  if (f) return f
  const dest = sndPath.resolve(DATA_DIR, 'brat-font.ttf')
  const r = await fetch(
    'https://cdn.jsdelivr.net/npm/dejavu-fonts-ttf@2.37.3/ttf/DejaVuSansCondensed.ttf',
    { signal: AbortSignal.timeout(60000) }
  )
  if (!r.ok) throw new Error('font untuk Brat tidak tersedia di server')
  fs.writeFileSync(dest, Buffer.from(await r.arrayBuffer()))
  return (sndFontPath = dest)
}
function sndFontMetrics(file) {
  try {
    const b = fs.readFileSync(file)
    const tables = {}
    for (let i = 0; i < b.readUInt16BE(4); i++) {
      const o = 12 + 16 * i
      tables[b.toString('ascii', o, o + 4)] = { off: b.readUInt32BE(o + 8) }
    }
    const upm = b.readUInt16BE(tables.head.off + 18)
    const numHM = b.readUInt16BE(tables.hhea.off + 34)
    const cm = tables.cmap.off
    let sub4 = 0
    let sub12 = 0
    for (let i = 0; i < b.readUInt16BE(cm + 2); i++) {
      const pid = b.readUInt16BE(cm + 4 + 8 * i)
      const eid = b.readUInt16BE(cm + 6 + 8 * i)
      const off = cm + b.readUInt32BE(cm + 8 + 8 * i)
      const fmt = b.readUInt16BE(off)
      if (fmt === 4 && ((pid === 3 && eid === 1) || pid === 0)) sub4 = off
      if (fmt === 12 && ((pid === 3 && eid === 10) || pid === 0)) sub12 = off
    }
    const glyphOf = (cp) => {
      if (sub12) {
        const n = b.readUInt32BE(sub12 + 12)
        for (let g = 0; g < n; g++) {
          const o = sub12 + 16 + 12 * g
          const s = b.readUInt32BE(o)
          const e = b.readUInt32BE(o + 4)
          if (cp >= s && cp <= e) return b.readUInt32BE(o + 8) + cp - s
        }
      }
      if (sub4 && cp < 0x10000) {
        const segX2 = b.readUInt16BE(sub4 + 6)
        const endO = sub4 + 14
        const startO = endO + segX2 + 2
        const deltaO = startO + segX2
        const rangeO = deltaO + segX2
        for (let i = 0; i < segX2 / 2; i++) {
          if (cp <= b.readUInt16BE(endO + 2 * i)) {
            if (cp < b.readUInt16BE(startO + 2 * i)) return 0
            const ro = b.readUInt16BE(rangeO + 2 * i)
            const delta = b.readInt16BE(deltaO + 2 * i)
            if (ro === 0) return (cp + delta) & 0xffff
            const g = b.readUInt16BE(rangeO + 2 * i + ro + 2 * (cp - b.readUInt16BE(startO + 2 * i)))
            return g === 0 ? 0 : (g + delta) & 0xffff
          }
        }
      }
      return 0
    }
    const adv = (g) => b.readUInt16BE(tables.hmtx.off + Math.min(g, numHM - 1) * 4)
    return { width: (s) => [...s].reduce((w, ch) => w + adv(glyphOf(ch.codePointAt(0))) / upm, 0) }
  } catch {
    return { width: (s) => String(s).length * 0.5 }
  }
}
function sndBratLayout(words, metrics) {
  const pad = 26
  const maxW = 512 - 2 * pad
  for (let size = 176; size >= 22; size -= 4) {
    const lines = []
    let cur = []
    let ok = true
    for (const w of words) {
      if (metrics.width(w) * size > maxW) {
        ok = false
        break
      }
      const t = [...cur, w].join(' ')
      if (!cur.length || metrics.width(t) * size <= maxW) cur.push(w)
      else {
        lines.push(cur)
        cur = [w]
      }
    }
    if (!ok) continue
    if (cur.length) lines.push(cur)
    const lh = size * 1.1
    if (lines.length * lh <= 512 - 2 * pad) return { size, lines, lh, pad }
  }
  const size = 22
  const lines = []
  let cur = []
  for (const w of words) {
    const t = [...cur, w].join(' ')
    if (!cur.length || metrics.width(t) * size <= maxW) cur.push(w)
    else {
      lines.push(cur)
      cur = [w]
    }
  }
  if (cur.length) lines.push(cur)
  const lh = size * 1.1
  return { size, lines: lines.slice(0, Math.floor((512 - 2 * pad) / lh)), lh, pad }
}
async function sndBrat(text, animated) {
  const font = await sndEnsureFont()
  const metrics = sndFontMetrics(font)
  const words = text.toLowerCase().replace(/\s+/g, ' ').trim().split(' ').filter(Boolean).slice(0, 40)
  if (!words.length) throw new Error('teksnya kosong')
  const lay = sndBratLayout(words, metrics)
  return sndWithTmp(async (dir) => {
    const filters = []
    let idx = 0
    lay.lines.forEach((line, li) => {
      line.forEach((w, wi) => {
        const f = sndPath.join(dir, `w${idx}.txt`)
        fs.writeFileSync(f, w)
        const x = Math.round(
          lay.pad + metrics.width(line.slice(0, wi).join(' ') + (wi ? ' ' : '')) * lay.size
        )
        const y = Math.round(lay.pad + li * lay.lh)
        const en = animated ? `:enable='gte(t,${(idx * 0.45).toFixed(2)})'` : ''
        filters.push(
          `drawtext=fontfile='${font}':textfile='${f}':expansion=none:fontsize=${lay.size}:fontcolor=black:x=${x}:y=${y}${en}`
        )
        idx++
      })
    })
    const vf = [...filters, 'gblur=sigma=1.4', 'format=yuv420p'].join(',')
    const out = sndPath.join(dir, 'brat.webp')
    if (!animated) {
      await sndRun([
        '-y', '-f', 'lavfi', '-i', 'color=c=0x8ACE00:s=512x512:d=1:r=10', '-vf', vf, '-frames:v', '1',
        '-c:v', 'libwebp', '-lossless', '0', '-q:v', '85', out,
      ])
    } else {
      const dur = (idx * 0.45 + 1.6).toFixed(2)
      await sndRun([
        '-y', '-f', 'lavfi', '-i', `color=c=0x8ACE00:s=512x512:d=${dur}:r=10`, '-vf', vf,
        '-c:v', 'libwebp', '-lossless', '0', '-q:v', '60', '-compression_level', '3', '-loop', '0', '-vsync', '0', out,
      ])
    }
    return fs.readFileSync(out)
  })
}

// ── paket stiker audio ──
const SAP_DIR = sndPath.resolve(DATA_DIR, 'sap')
fs.mkdirSync(SAP_DIR, { recursive: true })
const SAP_DB = sndPath.join(SAP_DIR, 'db.json')
const sapDb = fs.existsSync(SAP_DB) ? JSON.parse(fs.readFileSync(SAP_DB)) : { users: {} }
const sapSave = () => fs.writeFileSync(SAP_DB, JSON.stringify(sapDb, null, 2))
const sapPacks = (key) => (sapDb.users[key] ||= { packs: [] }).packs
const sapNaming = new Map()
const sapBatch = new Map()
function sndToMp3(buf) {
  return sndWithTmp(async (dir) => {
    const inp = sndPath.join(dir, 'in.bin')
    const out = sndPath.join(dir, 'o.mp3')
    fs.writeFileSync(inp, buf)
    if (!(await sndProbe(inp)).audio) throw new Error('media ini tidak punya audio')
    await sndRun([
      '-y', '-i', inp, '-vn', '-t', '900', '-ac', '2', '-ar', '44100', '-c:a', 'libmp3lame', '-b:a', '128k', out,
    ])
    return fs.readFileSync(out)
  })
}

// ── larang orang tertentu kirim stiker ──
const BANU_FILE = sndPath.resolve(DATA_DIR, 'banned-sticker-users.json')
const bannedUsers = fs.existsSync(BANU_FILE) ? JSON.parse(fs.readFileSync(BANU_FILE)) : {}
const saveBannedUsers = () => fs.writeFileSync(BANU_FILE, JSON.stringify(bannedUsers))
function sndIdsOf(jids, meta) {
  const out = new Set(jids.filter(Boolean).map(sndNorm))
  for (const p of meta.participants) {
    const pid = [p.id, p.phoneNumber, p.lid].filter(Boolean).map(sndNorm)
    if (pid.some((x) => out.has(x))) pid.forEach((x) => out.add(x))
  }
  return out
}
function sndStickerBanned(groupId, m, msg) {
  const list = bannedUsers[groupId]
  if (!list || !list.length) return false
  const inner = unwrap(msg) || msg
  if (!inner.stickerMessage) return false
  const ids = [m.key.participant, m.key.participantAlt, m.key.participantPn, m.participant]
    .filter(Boolean)
    .map(sndNorm)
  return list.some((e) => e.ids.some((x) => ids.includes(x)))
}
async function handleBanSticker(sock, m, groupId, text) {
  const mt = /^[./](bansticker|unbansticker)(?=\s|$)/i.exec(text)
  if (!mt) return false
  const un = mt[1].toLowerCase() === 'unbansticker'
  const reply = (t, mentions = []) => sock.sendMessage(groupId, { text: t, mentions }, { quoted: m })
  let meta
  try {
    meta = await sock.groupMetadata(groupId)
  } catch {
    return true
  }
  const isAdminIds = (ids) =>
    meta.participants.some((p) =>
      p.admin &&
      [p.id, p.phoneNumber, p.lid]
        .filter(Boolean)
        .map(sndNorm)
        .some((x) => ids.has(x))
    )
  const senderIds = sndIdsOf([m.key.participant, m.key.participantAlt, m.key.participantPn, m.participant], meta)
  if (!isAdminIds(senderIds)) {
    await reply('❌ Khusus admin grup.')
    return true
  }
  const target = sndContext(m.message)?.participant
  if (!target) {
    await reply(`Reply *pesan orang* yang mau ${un ? 'dibuka larangannya' : 'dilarang kirim stiker'} dengan ${mt[0]}`)
    return true
  }
  const ids = sndIdsOf([target], meta)
  const botIds = sndIdsOf([sock.user?.id, sock.user?.lid], meta)
  if (!un && (isAdminIds(ids) || [...ids].some((x) => botIds.has(x)))) {
    await reply('❌ Admin dan bot tidak bisa di-ban stiker.')
    return true
  }
  const list = (bannedUsers[groupId] ||= [])
  if (un) bannedUsers[groupId] = list.filter((e) => !e.ids.some((x) => ids.has(x)))
  else if (!list.some((e) => e.ids.some((x) => ids.has(x)))) list.push({ ids: [...ids] })
  saveBannedUsers()
  await sock.sendMessage(groupId, { delete: m.key }).catch(() => {})
  const tag = '@' + sndNorm(target)
  await sock.sendMessage(groupId, {
    text: un ? `✅ ${tag} boleh kirim stiker lagi.` : `🚫 ${tag} dilarang kirim stiker apa pun di grup ini.`,
    mentions: [target],
  })
  return true
}

// ── teks bantuan ──
const SND_MENU =
  '*📖 MENU F4ii Bot*\n\n' +
  '*🔊 Stiker Audio*\n' +
  '• *.sa* — video jadi stiker audio (reply video / kirim video + .sa / .sa <link>)\n' +
  '• *.sac* — gabung media + audio jadi stiker audio (urutan bebas)\n' +
  '• *.sapnew* — buat paket stiker audio baru (admin)\n' +
  '• *.sap <link>* — simpan stiker audio dari link ke paket (admin)\n' +
  '• *.saplist* — lihat paket kamu\n\n' +
  '*🔄 Konversi* (reply / kirim media apa saja)\n' +
  '• *.toimg*  • *.tovideo*  • *.togif*\n' +
  '• *.tolive*  • *.toaudio*  • *.tovn*\n\n' +
  '*🟩 Brat*\n' +
  '• *.brat <kata>*  • *.bratvid <kata>*\n\n' +
  '*🛡️ Admin*\n' +
  '• *.bansticker* — reply orang untuk larang kirim stiker\n' +
  '• *.unbansticker* — reply orang untuk buka larangan\n\n' +
  '• *.menu* — tampilkan menu ini'
const SAC_HELP =
  '*Stiker audio (.sac)* 🔊\n' +
  'Gabungin media + audio jadi satu stiker audio (10 detik). Urutan bebas:\n\n' +
  '🖼️ *Media* = GIF, video, foto, Live Photo, atau stiker\n' +
  '🎧 *Audio* = voice note / file audio\n\n' +
  '1. Kirim salah satunya dengan *.sac* (reply pesannya, atau kirim file bareng command-nya)\n' +
  '2. Lalu kirim pasangannya dengan *.sac* juga\n\n' +
  'Link sosmed juga bisa: .sac <link> (jadi gambar kalau pasangannya audio, jadi sumber suara kalau pasangannya media).'

function sndAssign(x, y) {
  switch (x.kind + '+' + y.kind) {
    case 'media+audio':
    case 'link+audio':
    case 'media+link':
    case 'link+link':
      return { media: x, audio: y }
    case 'audio+media':
    case 'audio+link':
    case 'link+media':
      return { media: y, audio: x }
    default:
      return null
  }
}
const sndPending = new Map()
const sndLast = new Map()
setInterval(() => {
  const now = Date.now()
  for (const [k, v] of sndPending) if (now - v.at > SND_PENDING_TTL) sndPending.delete(k)
  for (const [k, v] of sapNaming) if (now - v.at > SND_PENDING_TTL) sapNaming.delete(k)
  for (const [k, v] of sapBatch) if (now - v.at > 5 * 60 * 1000) sapBatch.delete(k)
}, 60000).unref()

async function sapCreate(sock, m, groupId, key, raw) {
  const clean = String(raw).replace(/\s+/g, ' ').trim().slice(0, 40)
  const pack = { id: sndCrypto.randomBytes(4).toString('hex'), name: `${clean} ${STICKER_NAME}`, files: [] }
  sapPacks(key).push(pack)
  sapSave()
  await sock.sendMessage(groupId, { text: `✅ Paket dibuat:\n*${pack.name}*` }, { quoted: m })
  if (sapBatch.get(key)?.groupId === groupId) await sapAsk(sock, m, groupId, key)
}
async function sapAsk(sock, m, groupId, key) {
  const b = sapBatch.get(key)
  const packs = sapPacks(key)
  const count = b.stickers?.length || 0
  if (!packs.length)
    return sock.sendMessage(
      groupId,
      { text: `🎵 ${count} stiker audio siap, tapi kamu belum punya paket.\nBuat dulu dengan *.sapnew* (hasil ditahan 5 menit).` },
      { quoted: m }
    )
  const list = packs.map((p, i) => `${i + 1}. ${p.name} (${p.files.length} stiker)`).join('\n')
  return sock.sendMessage(
    groupId,
    { text: `🎵 ${count} stiker audio siap dimasukkan.\nPilih paket tujuan — balas dengan *nomor*:\n\n${list}\n\nBalas *0* untuk batal.` },
    { quoted: m }
  )
}
async function sapPlainReply(sock, m, groupId, text, key) {
  const t = text.trim()
  const nm = sapNaming.get(key)
  if (nm && nm.groupId === groupId && Date.now() - nm.at < SND_PENDING_TTL && t && !/^[./]\w+/.test(t)) {
    sapNaming.delete(key)
    await sapCreate(sock, m, groupId, key, t)
    return true
  }
  const b = sapBatch.get(key)
  if (b && b.groupId === groupId && /^\d{1,3}$/.test(t)) {
    const n = parseInt(t, 10)
    if (n === 0) {
      sapBatch.delete(key)
      await sock.sendMessage(groupId, { text: 'Dibatalkan.' }, { quoted: m })
      return true
    }
    const pack = sapPacks(key)[n - 1]
    if (!pack) {
      await sock.sendMessage(groupId, { text: 'Nomor paket tidak ada. Balas dengan nomor dari daftar, atau 0 untuk batal.' }, { quoted: m })
      return true
    }
    const dir = sndPath.join(SAP_DIR, key, pack.id)
    fs.mkdirSync(dir, { recursive: true })
    const have = new Set(pack.files.map((f) => f.hash))
    let added = 0
    let dup = b.dup || 0
    const items = b.stickers || []
    for (const it of items) {
      if (have.has(it.hash)) {
        dup++
        continue
      }
      fs.writeFileSync(sndPath.join(dir, it.hash.slice(0, 16) + '.webp'), it.webp)
      fs.writeFileSync(sndPath.join(dir, it.hash.slice(0, 16) + '.ogg'), it.ogg)
      pack.files.push({ hash: it.hash, src: it.src, bytes: it.webp.length + it.ogg.length, at: Date.now() })
      have.add(it.hash)
      added++
    }
    sapSave()
    sapBatch.delete(key)
    await sock.sendMessage(
      groupId,
      { text: `✅ ${added} stiker audio masuk ke paket:\n*${pack.name}*` + (dup ? `\n♻️ ${dup} duplikat dilewati` : '') },
      { quoted: m }
    )
    return true
  }
  return false
}

const SND_CMD_RE =
  /^[./](sapnew|saplist|sap|sac|sa|menu|toimg|tovideo|togif|tolive|toaudio|tovn|bratvid|brat)(?=\s|$)/i

async function handleStickerSuite(sock, m, groupId, text) {
  const key = sndUserKey(m)
  const mt = SND_CMD_RE.exec(text)
  if (!mt) return sapPlainReply(sock, m, groupId, text, key)
  const cmd = mt[1].toLowerCase()
  if (LINK_REGEX.test(text)) return false

  const reply = (t, mentions = []) => sock.sendMessage(groupId, { text: t, mentions }, { quoted: m })
  const target = sndTarget(m)
  if (target && target.size > SND_MAX_INPUT_MB * 1024 * 1024) {
    await reply(`❌ File terlalu besar (maks ${SND_MAX_INPUT_MB} MB).`)
    return true
  }
  const busy = () => Date.now() - (sndLast.get(key) || 0) < SND_COOLDOWN
  const argText = text.slice(mt[0].length)
  const argLink = sndFindUrl(argText)
  const link = argLink || (!target ? sndFindUrl(sndQuotedText(m)) : null)
  const queued = async (startText, job) => {
    const ahead = sndQueueSize(groupId)
    await reply(ahead > 0 ? `⏳ Masuk antrean ke-${ahead + 1} di grup ini. Tunggu giliranmu ya...` : startText)
    sndQueueRun(groupId, async () => {
      try {
        await job()
      } catch (e) {
        console.error(`.${cmd} gagal |`, e?.message || e)
        await reply('❌ Gagal memproses.\n' + sndFriendly(e)).catch(() => {})
      }
    }).catch(() => {})
  }

  switch (cmd) {
    case 'menu':
      await reply(SND_MENU)
      return true

    // ── .sa ──
    case 'sa': {
      const hasVideo = target && target.type === 'video'
      if (!hasVideo && !link) {
        await reply(
          '*Cara pakai .sa* (video → stiker audio)\n• Reply video dengan .sa, atau kirim video dengan caption .sa\n• Link sosmed: .sa <link TikTok / IG / YouTube / dll>\nSuara dari videonya ikut jadi stiker (10 detik).'
        )
        return true
      }
      if (busy()) {
        await reply('⏳ Tunggu sebentar ya.')
        return true
      }
      sndLast.set(key, Date.now())
      await queued(hasVideo ? '⏳ Lagi diproses...' : '⏳ Mengunduh & memproses video...', async () => {
        const buf = hasVideo ? (await sndLoad(sock, target)).buf : await sndDownloadLink(link)
        const r = await sndFromVideo(buf)
        await sndSend(sock, groupId, m, r)
        if (!r.ogg)
          await reply(
            r.reason === 'silent'
              ? '🔇 Videonya hening, jadi stikernya biasa tanpa suara.'
              : '🔇 Videonya tidak punya suara, jadi stikernya biasa.'
          )
      })
      return true
    }

    // ── .sac ──
    case 'sac': {
      const items = []
      if (target) items.push({ kind: target.type === 'audio' ? 'audio' : 'media', target })
      if (link && (argLink || !target)) items.push({ kind: 'link', url: link })
      const pend = sndPending.get(key)
      const fresh = pend && Date.now() - pend.at < SND_PENDING_TTL
      if (!items.length) {
        await reply(
          SAC_HELP +
            (fresh
              ? `\n\n⏳ Saat ini menunggu: *${
                  pend.item.kind === 'media' ? 'audio' : pend.item.kind === 'audio' ? 'media' : 'audio / media'
                }*`
              : '')
        )
        return true
      }
      let pair = null
      if (items.length === 2) pair = sndAssign(items[0], items[1])
      else if (fresh) pair = sndAssign(pend.item, items[0])
      if (!pair) {
        const item = items[items.length - 1]
        const replaced = fresh && pend.item.kind === item.kind
        sndPending.set(key, { item, at: Date.now() })
        await reply(
          (replaced ? '♻️ Yang tadi diganti.\n' : '✅ ') +
            (item.kind === 'media'
              ? 'Media disimpan. Sekarang kirim *audionya* dengan *.sac* (reply audio / kirim audio bareng command / .sac <link>).'
              : item.kind === 'audio'
              ? 'Audio disimpan. Sekarang kirim *media*-nya (GIF, video, foto, Live Photo, atau stiker) dengan *.sac*.'
              : 'Link disimpan. Sekarang kirim audio (link jadi gambar) atau media (link jadi sumber suara) dengan *.sac*, atau .sac <link lain>.')
        )
        return true
      }
      if (busy()) {
        await reply('⏳ Tunggu sebentar ya.')
        return true
      }
      sndPending.delete(key)
      sndLast.set(key, Date.now())
      await queued(
        pair.media.kind === 'link' || pair.audio.kind === 'link'
          ? '⏳ Mengunduh & memproses...'
          : '⏳ Lagi diproses...',
        async () => {
          const mi = pair.media
          const au = pair.audio
          const media =
            mi.kind === 'link'
              ? { type: 'video', animated: false, buf: await sndDownloadLink(mi.url) }
              : await sndLoad(sock, mi.target)
          const audioBuf = au.kind === 'link' ? await sndDownloadLink(au.url) : (await sndLoad(sock, au.target)).buf
          await sndSend(sock, groupId, m, await sndMerge(media, audioBuf))
        }
      )
      return true
    }

    // ── paket stiker audio ──
    case 'sapnew': {
      // khusus admin grup
      let meta
      try {
        meta = await sock.groupMetadata(groupId)
      } catch {
        return true
      }
      const senderIds = sndIdsOf(
        [m.key.participant, m.key.participantAlt, m.key.participantPn, m.participant],
        meta
      )
      const isAdmin = meta.participants.some(
        (p) =>
          p.admin &&
          [p.id, p.phoneNumber, p.lid]
            .filter(Boolean)
            .map(sndNorm)
            .some((x) => senderIds.has(x))
      )
      if (!isAdmin) {
        await reply('❌ Khusus admin grup.')
        return true
      }
      const name = argText.trim()
      if (name) await sapCreate(sock, m, groupId, key, name)
      else {
        sapNaming.set(key, { groupId, at: Date.now() })
        await reply('📝 Mau dikasih nama apa paketnya? Kirim namanya saja (maks 40 huruf).')
      }
      return true
    }
    case 'saplist': {
      const packs = sapPacks(key)
      await reply(
        packs.length
          ? '🎵 *Paket kamu*\n' + packs.map((p, i) => `${i + 1}. ${p.name} — ${p.files.length} stiker`).join('\n')
          : 'Kamu belum punya paket. Buat dengan *.sapnew*'
      )
      return true
    }
    case 'sap': {
      // khusus admin grup
      let meta
      try {
        meta = await sock.groupMetadata(groupId)
      } catch {
        return true
      }
      const senderIds = sndIdsOf(
        [m.key.participant, m.key.participantAlt, m.key.participantPn, m.participant],
        meta
      )
      const isAdmin = meta.participants.some(
        (p) =>
          p.admin &&
          [p.id, p.phoneNumber, p.lid]
            .filter(Boolean)
            .map(sndNorm)
            .some((x) => senderIds.has(x))
      )
      if (!isAdmin) {
        await reply('❌ Khusus admin grup.')
        return true
      }
      let links = sndFindUrls(argText)
      if (!links.length) links = sndFindUrls(sndQuotedText(m))
      links = links.slice(0, SAP_MAX_LINKS)
      if (!links.length) {
        await reply(
          '*Cara pakai .sap*\n.sap <link1> <link2> ...\nBot ambil video, jadikan Sticker Audio, lalu pilih paket. Buat paket dulu dengan *.sapnew*.'
        )
        return true
      }
      if (busy()) {
        await reply('⏳ Tunggu sebentar ya.')
        return true
      }
      sndLast.set(key, Date.now())
      await queued(`⏳ Memproses ${links.length} link...`, async () => {
        const results = []
        const fails = []
        for (const u of links) {
          try {
            const videoBuf = await sndDownloadLink(u)
            const r = await sndFromVideo(videoBuf)
            if (!r.ogg) {
              fails.push(`• ${u.slice(0, 55)} — video tidak punya suara`)
              continue
            }
            const hash = sndSha(Buffer.concat([r.webp, r.ogg]))
            results.push({ hash, webp: r.webp, ogg: r.ogg, seconds: r.seconds, animated: r.animated, src: u })
          } catch (e) {
            fails.push(`• ${u.slice(0, 55)} — ${sndFriendly(e)}`)
          }
        }
        if (fails.length) await reply('⚠️ Gagal:\n' + fails.join('\n'))
        if (!results.length) return
        sapBatch.set(key, { groupId, at: Date.now(), stickers: results, dup: 0 })
        await sapAsk(sock, m, groupId, key)
      })
      return true
    }

    // ── Brat ──
    case 'brat':
    case 'bratvid': {
      const t = (argText.trim() || sndQuotedText(m).trim()).slice(0, 250)
      if (!t) {
        await reply(`Contoh: .${cmd} halo semua`)
        return true
      }
      if (busy()) {
        await reply('⏳ Tunggu sebentar ya.')
        return true
      }
      sndLast.set(key, Date.now())
      try {
        const webp = await sndBrat(t, cmd === 'bratvid')
        await sock.sendMessage(groupId, { sticker: sndAddExif(webp), isAnimated: cmd === 'bratvid' }, { quoted: m })
      } catch (e) {
        console.error(`.${cmd} gagal |`, e?.message || e)
        await reply('❌ Gagal bikin Brat.\n' + sndFriendly(e))
      }
      return true
    }

    // ── konversi ──
    default: {
      if (!target) {
        await reply(`Reply / kirim media (stiker, stiker audio, GIF, video, foto, Live Photo, atau audio) dengan *.${cmd}*`)
        return true
      }
      if (busy()) {
        await reply('⏳ Tunggu sebentar ya.')
        return true
      }
      sndLast.set(key, Date.now())
      try {
        const out = await sndConvert(cmd, await sndLoad(sock, target))
        const q = { quoted: m }
        if (out.kind === 'image') await sock.sendMessage(groupId, { image: out.buf }, q)
        else if (out.kind === 'video') await sock.sendMessage(groupId, { video: out.buf, mimetype: 'video/mp4' }, q)
        else if (out.kind === 'gif')
          await sock.sendMessage(groupId, { video: out.buf, mimetype: 'video/mp4', gifPlayback: true }, q)
        else if (out.kind === 'audio') await sock.sendMessage(groupId, { audio: out.buf, mimetype: 'audio/mpeg' }, q)
        else await sock.sendMessage(groupId, { audio: out.buf, mimetype: 'audio/ogg; codecs=opus', ptt: true }, q)
      } catch (e) {
        console.error(`.${cmd} gagal |`, e?.message || e)
        await reply('❌ ' + sndFriendly(e))
      }
      return true
    }
  }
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
      console.log('Bot aktif ✅ (anti-link + anti status grup + anti saluran + anti kudeta + antispam)')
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
        console.log('revoke status grup dikirim | wrapper:', wrapperName(m.message), '| id:', id)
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

    if (type === 'spam') {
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

        if (DEBUG) console.log('keys:', Object.keys(m.message))

        const msg = m.message
        const text =
          msg.conversation ||
          msg.extendedTextMessage?.text ||
          msg.imageMessage?.caption ||
          msg.videoMessage?.caption ||
          (unwrap(msg) || msg).documentMessage?.caption ||
          ''

        // .bansticker / .unbansticker (admin)
        if (await handleBanSticker(sock, m, groupId, text.trim())) continue
        // .sa .sac .sap* .to* .brat* .menu
        if (await handleStickerSuite(sock, m, groupId, text.trim())) continue
        // orang yang di-ban stiker: semua stikernya (biasa / audio) dihapus diam-diam
        if (sndStickerBanned(groupId, m, msg)) {
          await sock.sendMessage(groupId, { delete: m.key }).catch(() => {})
          continue
        }

        const sender = m.key.participant || m.participant
        const isStatus = isGroupStatus(msg)
        const isChannel = !isStatus && isFromChannel(msg)
        const isMention = !isStatus && !isChannel && countMentions(msg) >= MENTION_LIMIT
        const isLink = !isStatus && !isChannel && !isMention && LINK_REGEX.test(text)
        const spamResult = !isStatus && trackSpam(groupId, sender, msg, text)
        const isSpam = !!spamResult
        if (!isStatus && !isChannel && !isMention && !isLink && !isSpam) continue

        const type = isStatus ? 'status' : isChannel ? 'saluran' : isMention ? 'mention' : isLink ? 'link' : 'spam'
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
        console.log(`${type} terdeteksi | bot admin: ${botIsAdmin} | pengirim admin: ${senderIsAdmin}`)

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
            warnText: (tag) =>
              ({
                'chat-dup': `⚠️ ${tag}, dilarang kirim chat yang sama berulang kali!`,
                'chat-flood': `⚠️ ${tag}, dilarang spam chat! Pelan-pelan kirim pesannya.`,
                'sticker-dup': `⚠️ ${tag}, dilarang kirim stiker yang sama berulang kali!`,
                'sticker-flood': `⚠️ ${tag}, dilarang spam stiker! Pelan-pelan kirim stikernya.`,
              })[spamResult.kind],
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

      console.log('KUDETA: admin', victims, 'diturunin oleh', author)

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
