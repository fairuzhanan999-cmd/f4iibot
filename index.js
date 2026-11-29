// WhatsApp Bot (Baileys) — F4ii Bot
// Moderasi otomatis : anti-link, anti status grup, anti saluran, anti kudeta, anti mention, antispam
// Stiker (semua grup & PC) : .sa .sac .sapnew .sap .sapdelete .saplist .menu .toimg .tovideo .togif .tolive .tomp3 .tovn .brat .bratvid
// Butuh: npm i @whiskeysockets/baileys pino ffmpeg-static sharp @napi-rs/canvas
// Jalankan: node index.js (login pairing code ke nomor bot)

// Fork @itsliaaa/baileys = drop-in Baileys v7 + dukungan kirim Paket Stiker (stickerPack)
let baileys
try { baileys = process.env.USE_FORK === '0' ? require('@whiskeysockets/baileys') : require('@itsliaaa/baileys') } catch (e) { console.error('load baileys gagal |', e?.message || e); baileys = require('@whiskeysockets/baileys') }
const makeWASocket = baileys.makeWASocket || baileys.default
const { useMultiFileAuthState, DisconnectReason, Browsers, fetchLatestBaileysVersion } = baileys
const newId = () => (baileys.generateMessageIDV2 || baileys.generateMessageID)()
const pino = require('pino')
const fs = require('fs')
const sndPath = require('path')

const DATA_DIR = fs.existsSync('/data') ? '/data' : '.'
const PHONE_NUMBER = '18723532445'
const DEBUG = false
const MAX_WARN = 1
const MENTION_LIMIT = 5
const SPAM_MAX = 5
const SPAM_WINDOW = 8000
const DUP_MAX = 2
const DUP_WINDOW = 30000
const ANTISPAM_CHAT = true
const ANTISPAM_STICKER = true
const SPAM_WARN_COOLDOWN = 30000

// Grup utama (untuk validasi Private Chat)
const TARGET_GROUPS = [
  '120363423600392448@g.us', // GB Sticker Audio²
  '120363420363938385@g.us'  // Percobaan
]

fs.mkdirSync(DATA_DIR, { recursive: true })
const DB = `${DATA_DIR}/warns.json`
const warns = fs.existsSync(DB) ? JSON.parse(fs.readFileSync(DB)) : {}
const save = () => fs.writeFileSync(DB, JSON.stringify(warns, null, 2))

const LINK_REGEX = /(chat\.whatsapp\.com|api\.whatsapp\.com|wa\.me|wa\.link|whatsapp\.com\/(channel|invite))\/?\S*/i

function unwrap(msg) {
  let x = msg
  for (let i = 0; i < 6 && x; i++) {
    const inner =
      x.ephemeralMessage?.message ||
      x.viewOnceMessage?.message ||
      x.viewOnceMessageV2?.message ||
      x.documentWithCaptionMessage?.message ||
      x.editedMessage?.message ||
      x.audioStickerMessage?.message ||
      null
    if (!inner) break
    x = inner
  }
  return x
}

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
  const key = `${groupId}:${String(sender).split(':')[0]}:${kind}`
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

// ═══════════════ STIKER AUDIO & MEDIA ═══════════════
const STICKER_NAME = 'Sticker By F4ii : https://whatsapp.com/channel/0029VbEGaLG77qVQFjZ2yx1T'
const STICKER_AUTHOR = 'F4ii'
const SND_MAX_INPUT_MB = 20
const SND_MAX_WEBP_KB = 900
const SND_PENDING_TTL = 3 * 60 * 1000
const SND_COOLDOWN = 8000
const SAP_MAX_LINKS = 10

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
patchSoundStickerProto()

function sndAddExif(buf, name = STICKER_NAME, publisher = STICKER_AUTHOR) {
  try {
    if (buf.length < 20 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') return buf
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

function sndRun(args, timeoutMs = 240000) {
  return new Promise((resolve, reject) => {
    const p = sndSpawn(SND_FFMPEG, ['-hide_banner', '-loglevel', 'error', ...args])
    let err = ''
    p.stderr.on('data', (d) => (err += d))
    const t = setTimeout(() => { p.kill('SIGKILL'); reject(new Error('ffmpeg timeout')) }, timeoutMs)
    p.on('error', (e) => { clearTimeout(t); reject(e) })
    p.on('close', (code) => {
      clearTimeout(t)
      code === 0 ? resolve() : reject(new Error(err.split('\n').map((x) => x.trim()).filter(Boolean).slice(-2).join(' | ').slice(0, 300) || 'ffmpeg exit ' + code))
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
async function sndWithTmp(fn) {
  const dir = fs.mkdtempSync(sndPath.join(sndOs.tmpdir(), 'snd-'))
  try { return await fn(dir) } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}

const SND_FIT = 'scale=512:512:force_original_aspect_ratio=increase,crop=512:512,format=yuv420p'
const sndIsAnimatedWebp = (b) => b.length > 21 && b.toString('ascii', 12, 16) === 'VP8X' && (b[20] & 0x02) !== 0

// FIX BUG 2: Smooth animation — hapus -vsync 0 (bikin VFR), naikkan threads & compression_level
// Prioritaskan turunkan kualitas dulu sebelum turunkan fps agar tetap smooth
async function sndAnimatedWebp(inp, out, secs) {
  const limit = SND_MAX_WEBP_KB * 1024
  const f = secs <= 15 ? 15 : secs <= 30 ? 12 : 10
  const tries = [
    [f, 40], [f, 30], [f, 22], [f, 16],
    [Math.max(f - 3, 8), 16], [Math.max(f - 3, 8), 12],
    [8, 10], [6, 10], [4, 8]
  ]
  for (const [fps, q] of tries) {
    await sndRun([
      '-y', '-threads', '4', '-t', String(secs), '-i', inp,
      '-an', '-sn',
      '-vf', `fps=${fps},${SND_FIT}`,
      '-c:v', 'libwebp', '-lossless', '0', '-q:v', String(q),
      '-compression_level', '4', '-loop', '0',
      out
    ])
    if (fs.statSync(out).size <= limit) return
  }
}
const sndStaticWebp = (inp, out) => sndRun(['-y', '-i', inp, '-frames:v', '1', '-vf', SND_FIT, '-c:v', 'libwebp', '-lossless', '0', '-q:v', '75', out])

async function sndOpus(inp, out, secs) {
  const wav = out + '.wav'
  await sndRun(['-y', '-i', inp, '-vn', '-t', String(secs), '-ac', '1', '-ar', '48000', wav])
  const d = (await sndProbe(wav)).seconds
  const loop = d >= 0.3 && d < secs - 0.05
  await sndRun(['-y', ...(loop ? ['-stream_loop', '-1'] : []), '-i', wav, '-t', String(secs), '-c:a', 'libopus', '-b:a', '32k', out])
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

async function sndFetchBuf(u, base) {
  const url = new URL(u, base).toString()
  if (!(await sndSafeUrl(url))) throw new Error('alamat file tidak diizinkan')
  const r = await fetch(url, { headers: { 'user-agent': SND_UA }, signal: AbortSignal.timeout(60000), redirect: 'follow' })
  if (!r.ok) throw new Error('HTTP ' + r.status)
  const max = SND_MAX_INPUT_MB * 1048576
  if (Number(r.headers.get('content-length') || 0) > max) throw new Error('file terlalu besar')
  const buf = Buffer.from(await r.arrayBuffer())
  if (buf.length > max) throw new Error('file terlalu besar')
  return buf
}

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
    list += `file '${sndPath.join(dir, `i${n - 1}.img`)}\n`
    const lf = sndPath.join(dir, 'list.txt')
    fs.writeFileSync(lf, list)
    const out = sndPath.join(dir, 'slide.mp4')
    const aud = sndPath.join(dir, 'a.bin')
    if (audioBuf) fs.writeFileSync(aud, audioBuf)

    const probeAud = audioBuf ? (await sndProbe(aud)).seconds : 0
    const finalDur = forceSecs > 0 ? forceSecs : (audioBuf ? Math.min(probeAud || 60, 60) : (n * d))

    await sndRun([
      '-y', '-f', 'concat', '-safe', '0', '-i', lf, ...(audioBuf ? ['-i', aud] : []), '-t', String(finalDur),
      '-vf', 'scale=720:1280:force_original_aspect_ratio=decrease,pad=720:1280:(ow-iw)/2:(oh-ih)/2:black,setsar=1,fps=15,format=yuv420p',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', ...(audioBuf ? ['-c:a', 'aac', '-shortest'] : ['-an']), '-movflags', '+faststart', out,
    ])
    return fs.readFileSync(out)
  })
}

async function sndTikwm(url) {
  const r = await fetch('https://www.tikwm.com/api/?hd=1&url=' + encodeURIComponent(url), { headers: { 'user-agent': SND_UA }, signal: AbortSignal.timeout(30000) })
  if (!r.ok) throw new Error('tikwm HTTP ' + r.status)
  const j = await r.json()
  if (!j || j.code !== 0 || !j.data) throw new Error('tikwm: ' + (j?.msg || 'gagal'))
  const d = j.data
  const images = Array.isArray(d.images) ? d.images.filter(Boolean) : []
  if (images.length) {
    return { type: 'slideshow', buf: null, count: images.length, imgs: images, music: d.music || d.music_info?.play }
  }
  const v = d.hdplay || d.play || d.wmplay
  if (!v) throw new Error('tikwm: tidak ada video')
  return { type: 'video', buf: await sndFetchBuf(v, 'https://www.tikwm.com'), count: 1 }
}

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

async function sndYtDlp(url) {
  const bin = await sndEnsureYtDlp()
  return sndWithTmp((dir) => new Promise((resolve, reject) => {
    const args = [
      '--no-playlist', '--no-warnings', '--no-progress', '--socket-timeout', '20',
      '--max-filesize', SND_MAX_INPUT_MB + 'M', '--match-filter', 'duration<=900',
      '-f', 'b[height<=480]/bv*[height<=480]+ba/b[height<=720]/b/bv*+ba', '--concurrent-fragments', '4', '--merge-output-format', 'mp4',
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
      if (code === 0 && f) return resolve({ type: 'video', buf: fs.readFileSync(sndPath.join(dir, f)), count: 1 })
      const line = err.split('\n').filter((x) => /ERROR/.test(x)).pop() || err.slice(-150)
      reject(new Error('gagal unduh: ' + line.replace(/^ERROR:\s*/, '').slice(0, 140)))
    })
  }))
}

async function sndDownloadLink(url) {
  if (!(await sndSafeUrl(url))) throw new Error('link tidak valid / tidak diizinkan')
  let tikErr
  if (sndIsTikTok(url)) {
    try { return await sndTikwm(url) } catch (e) { tikErr = e; console.error('tikwm gagal |', e?.message || e) }
  }
  try { return await sndYtDlp(url) } catch (e) {
    if (tikErr && /\/photo\//i.test(url)) throw new Error('Link foto TikTok gagal diambil: ' + String(tikErr.message).slice(0, 100))
    throw e
  }
}

async function sndDownloadAsVideo(url) {
  const dl = await sndDownloadLink(url)
  if (dl.type === 'slideshow') {
    const imgs = []
    for (const u of dl.imgs.slice(0, 15)) imgs.push(await sndFetchBuf(u, 'https://www.tikwm.com'))
    const audio = dl.music ? await sndFetchBuf(dl.music, 'https://www.tikwm.com').catch(() => null) : null
    return { type: 'video', buf: await sndSlideshow(imgs, audio), count: dl.count }
  }
  return dl
}

function sndFromVideo(videoBuf, forceSecs = 0) {
  return sndWithTmp(async (dir) => {
    const inp = sndPath.join(dir, 'in.bin')
    const webp = sndPath.join(dir, 'o.webp')
    const ogg = sndPath.join(dir, 'o.ogg')
    fs.writeFileSync(inp, videoBuf)
    const info = await sndProbe(inp)
    if (!info.video) throw new Error('ini bukan video (tidak ada gambarnya)')

    const dur = forceSecs > 0 ? Math.min(forceSecs, info.seconds || forceSecs, 60) : Math.min(info.seconds || 10, 60)
    await sndAnimatedWebp(inp, webp, dur)
    const webpBuf = fs.readFileSync(webp)
    const animated = sndIsAnimatedWebp(webpBuf)
    if (!info.audio) return { webp: webpBuf, ogg: null, seconds: 0, animated, reason: 'novoice' }
    const src = await sndOpus(inp, ogg, dur)
    if (src < 0.3) return { webp: webpBuf, ogg: null, seconds: 0, animated, reason: 'silent' }
    return { webp: webpBuf, ogg: fs.readFileSync(ogg), seconds: dur, animated }
  })
}

function sndMerge(media, audioBuf, forceSecs = 0) {
  return sndWithTmp(async (dir) => {
    const med = sndPath.join(dir, 'med.bin')
    const aud = sndPath.join(dir, 'aud.bin')
    const webp = sndPath.join(dir, 'o.webp')
    const ogg = sndPath.join(dir, 'o.ogg')
    fs.writeFileSync(med, media.buf)
    fs.writeFileSync(aud, audioBuf)
    const audInfo = await sndProbe(aud)
    if (!audInfo.audio) throw new Error('sumber suara tidak punya audio')

    const dur = forceSecs > 0 ? forceSecs : Math.min(audInfo.seconds || 10, 60)
    let webpBuf
    if (media.type === 'sticker') {
      webpBuf = media.buf
    } else if (media.type === 'video') {
      if (!(await sndProbe(med)).video) throw new Error('ini bukan video (tidak ada gambarnya)')
      await sndAnimatedWebp(med, webp, dur)
      webpBuf = fs.readFileSync(webp)
    } else {
      await sndStaticWebp(med, webp)
      webpBuf = fs.readFileSync(webp)
    }
    const animated = sndIsAnimatedWebp(webpBuf)
    const src = await sndOpus(aud, ogg, dur)
    if (src < 0.3) throw new Error('audionya terlalu pendek / hening')
    return { webp: webpBuf, ogg: fs.readFileSync(ogg), seconds: dur, animated }
  })
}

// FIX BUG 4: Cache OGG stiker audio yang dikirim bot, untuk fallback .tomp3
// WhatsApp kadang strip audioMessage dari quoted message, jadi pakai cache ini
const audioOggCache = new Map() // msgId → Buffer (ogg)
const AUDIO_OGG_CACHE_MAX = 100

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
  const stickerMessage = { ...s.stickerMessage, mimetype: 'image/webp', isAnimated: animated, width: 512, height: 512, audioMessage: { ...a.audioMessage, mimetype: 'audio/ogg; codecs=opus', seconds, ptt: false } }
  const msgId = newId()
  await sock.relayMessage(jid, { audioStickerMessage: { message: { stickerMessage } } }, { messageId: msgId })
  // Cache OGG agar .tomp3 bisa ambil audio nanti
  if (audioOggCache.size >= AUDIO_OGG_CACHE_MAX) audioOggCache.delete(audioOggCache.keys().next().value)
  audioOggCache.set(msgId, ogg)
}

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

function sndContext(msg) {
  const x = unwrap(msg) || msg || {}
  return Object.values(x).find((v) => v && typeof v === 'object' && v.contextInfo)?.contextInfo
}
function sndDescribe(message) {
  const x = unwrap(message) || message || {}
  const size = (o) => Number(o?.fileLength?.low ?? o?.fileLength ?? 0)
  if (x.imageMessage) return { type: 'image', size: size(x.imageMessage) }
  if (x.videoMessage) return { type: 'video', size: size(x.videoMessage) }
  if (x.stickerMessage) return { type: 'sticker', animated: !!x.stickerMessage.isAnimated, hasAudio: !!x.stickerMessage.audioMessage, size: size(x.stickerMessage) }
  if (x.audioMessage) return { type: 'audio', size: size(x.audioMessage) }
  if (x.documentMessage) {
    const mt = x.documentMessage.mimetype || '', sz = size(x.documentMessage)
    if (mt.startsWith('video/')) return { type: 'video', size: sz }
    if (mt.startsWith('audio/')) return { type: 'audio', size: sz }
    if (mt.startsWith('image/')) return { type: 'image', size: sz }
  }
  return null
}

// FIX BUG 4: Simpan origMsg & stanzaId agar sndLoad bisa cari audioMessage di tempat aslinya
function sndTarget(m) {
  const own = sndDescribe(m.message)
  if (own) return { ...own, dl: { key: m.key, message: unwrap(m.message) || m.message }, origMsg: m.message }
  const ci = sndContext(m.message)
  const q = ci?.quotedMessage
  const d = q && sndDescribe(q)
  if (!d) return null
  return {
    ...d,
    dl: { key: { remoteJid: m.key.remoteJid, id: ci.stanzaId, participant: ci.participant, fromMe: false }, message: unwrap(q) || q },
    origMsg: q,
    stanzaId: ci.stanzaId
  }
}

function sndQuotedText(m) {
  const q = sndContext(m.message)?.quotedMessage
  const x = q && (unwrap(q) || q)
  return x ? x.conversation || x.extendedTextMessage?.text || x.imageMessage?.caption || x.videoMessage?.caption || '' : ''
}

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

// FIX BUG 4: Cari audioMessage di banyak tempat; fallback ke audioOggCache untuk stiker buatan bot
async function sndLoad(sock, target) {
  const download = (dl) => baileys.downloadMediaMessage(dl, 'buffer', {}, { logger: sndLogger, reuploadRequest: sock.updateMediaMessage })
  const out = { type: target.type, animated: !!target.animated, buf: await download(target.dl) }
  if (target.type === 'sticker') {
    // Coba 1: dari dl.message (sudah di-unwrap)
    let am = sndFindAudio(target.dl.message)
    // Coba 2: dari pesan asli sebelum di-unwrap (origMsg)
    if (!am && target.origMsg) am = sndFindAudio(target.origMsg)
    if (am) {
      try { out.audioBuf = await download({ key: target.dl.key, message: { audioMessage: am } }) }
      catch (e) { console.error('unduh audio stiker gagal |', e?.message || e) }
    }
    // Coba 3: fallback ke cache OGG yang disimpan saat bot kirim stiker
    if (!out.audioBuf) {
      const lookupId = target.stanzaId || target.dl.key?.id
      if (lookupId && audioOggCache.has(lookupId)) {
        out.audioBuf = audioOggCache.get(lookupId)
        console.log('audio stiker dari cache OGG | id:', lookupId)
      }
    }
    if (!out.audioBuf) {
      console.log('audio stiker tidak ketemu | keys:', JSON.stringify(Object.keys(target.dl.message || {})), JSON.stringify(Object.keys(target.dl.message?.stickerMessage || {})))
    }
  }
  return out
}

function sndFriendly(e) {
  const t = String(e?.message || e)
  if (/Link foto TikTok gagal/i.test(t)) return t
  if (/Unsupported URL/i.test(t) && /\/photo\//i.test(t)) return 'Link foto / slideshow gagal diambil. Coba kirim ulang sebentar lagi.'
  if (/10231|not available|unavailable|removed|deleted/i.test(t)) return 'Video tidak tersedia (dihapus / diblokir wilayah / privat).'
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

const SND_EVEN = 'scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p'
const SND_VENC = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-movflags', '+faststart']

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

// FIX BUG 3: sndLiveFrom tetap ada tapi tidak dipakai lagi untuk .tolive
// (WhatsApp strip XMP metadata dari JPEG, jadi motion photo tidak bisa gerak)
function sndMotionPhoto(jpg, mp4) {
  const xmp = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:GCamera="http://ns.google.com/photos/1.0/camera/" GCamera:MicroVideo="1" GCamera:MicroVideoVersion="1" GCamera:MicroVideoOffset="${mp4.length}" GCamera:MicroVideoPresentationTimestampUs="0"/></rdf:RDF></x:xmpmeta>`
  const body = Buffer.concat([Buffer.from('http://ns.adobe.com/xap/1.0/\0', 'latin1'), Buffer.from(xmp, 'utf8')])
  const seg = Buffer.concat([Buffer.from([0xff, 0xe1, (body.length + 2) >> 8, (body.length + 2) & 255]), body])
  return Buffer.concat([jpg.subarray(0, 2), seg, jpg.subarray(2), mp4])
}
async function sndLiveFrom(dir, mp4) {
  const jpg = sndPath.join(dir, 'still.jpg')
  await sndRun(['-y', '-i', mp4, '-frames:v', '1', '-q:v', '2', jpg])
  return sndMotionPhoto(fs.readFileSync(jpg), fs.readFileSync(mp4))
}

// FIX BUG 3: .tolive kembalikan mp4 langsung (bukan motion photo JPEG)
// sehingga dikirim sebagai video pendek 3 detik — ini yang bisa "gerak"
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
    const noAudioMsg = () => type === 'image' ? 'Foto tidak punya suara, jadi tidak bisa dijadikan audio.' : type === 'sticker' ? 'Stiker ini tidak punya audio (hanya Stiker Audio yang bisa dijadikan audio).' : 'Video ini tidak punya suara.'

    if (cmd === 'tomp3' || cmd === 'tovn') {
      if (!aud) throw new Error(noAudioMsg())
      const out = sndPath.join(dir, cmd === 'tomp3' ? 'o.mp3' : 'o.ogg')
      if (cmd === 'tomp3') await sndRun(['-y', '-i', aud, '-vn', '-t', '900', '-ac', '2', '-ar', '44100', '-c:a', 'libmp3lame', '-b:a', '128k', out])
      else await sndRun(['-y', '-i', aud, '-vn', '-t', '300', '-ac', '1', '-ar', '48000', '-c:a', 'libopus', '-b:a', '32k', out])
      return { kind: cmd === 'tomp3' ? 'audio' : 'vn', buf: fs.readFileSync(out) }
    }

    if (type === 'audio') {
      throw new Error(cmd === 'toimg' ? 'Audio tidak bisa dijadikan gambar. Kirim stiker, foto, GIF, atau video.' : 'Audio tidak punya gambar, jadi tidak bisa dijadikan ' + (cmd === 'tovideo' ? 'video' : cmd === 'togif' ? 'GIF' : 'Live Photo') + '. Pakai .tomp3 / .tovn, atau kirim media bergambar.')
    }

    if (cmd === 'toimg') {
      if (type === 'image') return { kind: 'image', buf }
      if (type === 'sticker' && animated) {
        let sharp
        try { sharp = require('sharp') } catch { throw new Error('Stiker animasi butuh modul sharp, belum terpasang di server.') }
        return { kind: 'image', buf: await sharp(buf, { page: 0 }).png().toBuffer() }
      }
      const out = sndPath.join(dir, 'o.png')
      await sndRun(['-y', '-i', med, ...(type === 'video' ? ['-vf', 'thumbnail=40'] : []), '-frames:v', '1', out])
      return { kind: 'image', buf: fs.readFileSync(out) }
    }

    const out = sndPath.join(dir, 'o.mp4')
    if (type === 'video') {
      const gif = cmd === 'togif'
      const live = cmd === 'tolive'
      await sndRun(['-y', '-t', live ? '3' : gif ? '15' : '120', '-i', med, '-map', '0:v:0', ...(gif || !aud ? ['-an'] : ['-map', '0:a:0', '-c:a', 'aac']), '-vf', SND_EVEN, ...SND_VENC, out])
      // FIX BUG 3: kembalikan mp4 langsung, bukan motion photo JPEG
      if (live) return { kind: 'live', buf: fs.readFileSync(out) }
      return { kind: gif ? 'gif' : 'video', buf: fs.readFileSync(out) }
    }

    let vis = med, moving = false
    if (type === 'sticker' && animated) {
      const list = await sndStickerFrames(buf, dir)
      vis = sndPath.join(dir, 'cycle.mp4')
      await sndRun(['-y', '-f', 'concat', '-safe', '0', '-i', list, '-vf', SND_EVEN, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-an', vis])
      moving = true
    }
    const live = cmd === 'tolive'
    const useAud = aud && cmd !== 'togif'
    const audLen = useAud ? (await sndProbe(aud)).seconds : 0
    const secs = live ? 3 : useAud ? Math.min(60, Math.max(1, audLen)) : cmd === 'togif' ? 4 : 3
    await sndRun(['-y', ...(moving ? ['-stream_loop', '-1'] : ['-loop', '1']), '-i', vis, ...(useAud ? ['-i', aud] : []), '-t', String(secs), '-map', '0:v:0', ...(useAud ? ['-map', '1:a:0', '-c:a', 'aac'] : ['-an']), '-vf', SND_EVEN, ...SND_VENC, out])
    // FIX BUG 3: kembalikan mp4 langsung, bukan motion photo JPEG
    if (live) return { kind: 'live', buf: fs.readFileSync(out) }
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
    await sndRun(['-y', '-framerate', '3', '-i', sndPath.join(dir, 'f%03d.png'), '-c:v', 'libwebp', '-lossless', '0', '-q:v', '60', '-loop', '0', out])
    return fs.readFileSync(out)
  })
}

// ── Paket Stiker Audio ──
const SAP_DIR = sndPath.resolve(DATA_DIR, 'sap')
fs.mkdirSync(SAP_DIR, { recursive: true })
const SAP_DB = sndPath.join(SAP_DIR, 'db.json')
const sapDb = fs.existsSync(SAP_DB) ? JSON.parse(fs.readFileSync(SAP_DB)) : { users: {} }
const sapSave = () => fs.writeFileSync(SAP_DB, JSON.stringify(sapDb, null, 2))
const sapPacks = (key) => (sapDb.users[key] ||= { packs: [] }).packs
const sapNaming = new Map()
const sapBatch = new Map()
const sapTikTok = new Map()

// ── Ban Sticker ──
const BANU_FILE = sndPath.resolve(DATA_DIR, 'banned-sticker-users.json')
const bannedUsers = fs.existsSync(BANU_FILE) ? JSON.parse(fs.readFileSync(BANU_FILE)) : {}
const saveBannedUsers = () => fs.writeFileSync(BANU_FILE, JSON.stringify(bannedUsers))

const stkCache = new Map()
function rememberSticker(groupId, m, msg) {
  const inner = unwrap(msg) || msg
  if (!inner.stickerMessage && !inner.audioStickerMessage) return
  const arr = stkCache.get(groupId) || []
  arr.push({ key: m.key, ids: [m.key.participant, m.key.participantAlt, m.key.participantPn, m.participant].filter(Boolean).map(sndNorm) })
  if (arr.length > 300) arr.shift()
  stkCache.set(groupId, arr)
}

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
  if (!inner.stickerMessage && !inner.audioStickerMessage) return false
  const ids = [m.key.participant, m.key.participantAlt, m.key.participantPn, m.participant].filter(Boolean).map(sndNorm)
  return list.some((e) => e.ids.some((x) => ids.includes(x)))
}
async function handleBanSticker(sock, m, groupId, text) {
  const mt = /^\.(bansticker|unbansticker)(?=\s|$)/i.exec(text)
  if (!mt) return false
  const un = mt[1].toLowerCase() === 'unbansticker'
  const reply = (t, mentions = []) => sock.sendMessage(groupId, { text: t, mentions }, { quoted: m })
  let meta
  try { meta = await sock.groupMetadata(groupId) } catch { return true }
  const isAdminIds = (ids) => meta.participants.some((p) => p.admin && [p.id, p.phoneNumber, p.lid].filter(Boolean).map(sndNorm).some((x) => ids.has(x)))
  const senderIds = sndIdsOf([m.key.participant, m.key.participantAlt, m.key.participantPn, m.participant], meta)
  if (!isAdminIds(senderIds)) { await reply('❌ Khusus admin grup.'); return true }
  const target = sndContext(m.message)?.participant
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
    await sock.sendMessage(groupId, { text: `✅ ${tag} boleh kirim stiker lagi.`, mentions: [target] })
  } else {
    if (!list.some((e) => e.ids.some((x) => ids.has(x)))) list.push({ ids: [...ids] })
    saveBannedUsers()

    await sock.sendMessage(groupId, { delete: m.key }).catch(() => {})
    if (sndContext(m.message)?.stanzaId) {
      await sock.sendMessage(groupId, { delete: { remoteJid: groupId, fromMe: false, id: sndContext(m.message).stanzaId, participant: target } }).catch(() => {})
    }

    let deletedCount = 0
    const cached = stkCache.get(groupId) || []
    for (const e of cached) {
      if (!e.ids.some((x) => ids.has(x))) continue
      await sock.sendMessage(groupId, { delete: { remoteJid: groupId, fromMe: false, id: e.key.id, participant: e.key.participant } }).catch(() => {})
      deletedCount++
      await new Promise((r) => setTimeout(r, 300))
    }
    stkCache.set(groupId, cached.filter((e) => !e.ids.some((x) => ids.has(x))))
    const tag = '@' + sndNorm(target)
    await sock.sendMessage(groupId, { text: `🚫 ${tag} dilarang kirim stiker apa pun di grup ini.` + (deletedCount ? `\n🗑️ ${deletedCount} stiker lamanya dihapus.` : ''), mentions: [target] })
  }
  return true
}

// ── Menu & Help ──
const SND_MENU_PUBLIC =
  '*📖 MENU F4ii Bot*\n\n' +
  '*🔊 Stiker Audio*\n' +
  '• *.sa* — video / link → stiker audio\n' +
  '• *.sa d10* — paksa durasi 10 detik\n' +
  '• *.sac* — gabung media + audio (urutan bebas)\n' +
  '• *.saplist* — lihat paket stiker kamu\n\n' +
  '*🔄 Konversi*\n' +
  '• *.toimg* • *.tovideo* • *.togif*\n' +
  '• *.tolive* • *.tomp3* • *.tovn*\n\n' +
  '*🟩 Brat*\n' +
  '• *.brat <kata>* • *.bratvid <kata>*\n\n' +
  '• *.menu* — tampilkan menu ini'

const SND_MENU_ADMIN =
  '\n\n*🛡️ MENU ADMIN*\n' +
  '• *.sapnew <nama>* — buat paket baru\n' +
  '• *.sap <link1>+<link2>* — masukkan link ke paket\n' +
  '• *.sapdelete<nomor>* — hapus paket stiker\n' +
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
const sndPending = new Map()
const sndLast = new Map()
setInterval(() => {
  const now = Date.now()
  for (const [k, v] of sndPending) if (now - v.at > SND_PENDING_TTL) sndPending.delete(k)
  for (const [k, v] of sapNaming) if (now - v.at > SND_PENDING_TTL) sapNaming.delete(k)
  for (const [k, v] of sapBatch) if (now - v.at > 5 * 60 * 1000) sapBatch.delete(k)
  for (const [k, v] of sapTikTok) if (now - v.at > 5 * 60 * 1000) sapTikTok.delete(k)
}, 60000).unref()

async function sendPack(sock, groupId, quoted, name, webps) {
  const sharp = require('sharp')
  const f4 = ['./F4iiBot.png', './F4iiBot.jpg', '/data/F4iiBot.png', '/data/F4iiBot.jpg'].find((p) => fs.existsSync(p))
  if (!f4) throw new Error('F4iiBot.png tidak ditemukan')
  const cover = await sharp(f4).resize(512, 512, { fit: 'contain', background: { r: 255, g: 255, b: 255, alpha: 1 } }).webp({ quality: 80 }).toBuffer()
  const clean = name.split(' Sticker By')[0]
  const list = webps.length ? webps : [cover]
  try {
    await sock.sendMessage(groupId, {
      cover,
      stickers: list.slice(0, 30).map((data) => ({ data })),
      name: clean,
      publisher: 'F4ii Bot',
      description: 'Sticker By F4ii',
    }, { quoted })
    return 'pack'
  } catch (e) {
    console.error('stickerPack gagal |', e?.message || e)
    await sock.sendMessage(groupId, { sticker: sndAddExif(cover, name, 'F4ii Bot') }, { quoted })
    return 'sticker:' + String(e?.message || e).slice(0, 80)
  }
}

async function sapCreate(sock, m, groupId, key, raw) {
  const clean = String(raw).replace(/\s+/g, ' ').trim().slice(0, 40)
  const pack = { id: sndCrypto.randomBytes(4).toString('hex'), name: `${clean} ${STICKER_NAME}`, files: [] }
  sapPacks(key).push(pack)
  sapSave()

  try {
    const r = await sendPack(sock, groupId, m, pack.name, [])
    await sock.sendMessage(groupId, { text: `✅ Paket *${clean}* dibuat!\n` + (r === 'pack' ? 'Klik "Tambah ke WhatsApp" pada paket di atas.' : `⚠️ Paket gagal dikirim (${r.slice(8)}), jadi dikirim sebagai stiker biasa.`) }, { quoted: m })
  } catch (e) {
    console.error('sapnew gagal |', e?.message || e)
    await sock.sendMessage(groupId, { text: `✅ Paket *${clean}* dibuat, tapi cover gagal dikirim: ${String(e.message).slice(0, 80)}` }, { quoted: m })
  }

  if (sapBatch.get(key)?.groupId === groupId) await sapAsk(sock, m, groupId, key)
}
async function sapAsk(sock, m, groupId, key) {
  const b = sapBatch.get(key), packs = sapPacks(key), count = b.stickers?.length || 0
  if (!packs.length) return sock.sendMessage(groupId, { text: `🎵 ${count} stiker audio siap, tapi kamu belum punya paket.\nBuat dulu dengan *.sapnew* (hasil ditahan 5 menit).` }, { quoted: m })
  const list = packs.map((p, i) => `*.sap${i + 1}* — ${p.name.split(' Sticker By')[0]}`).join('\n')
  return sock.sendMessage(groupId, { text: `🎵 ${count} stiker audio siap dimasukkan.\nPilih paket tujuan:\n\n${list}\n\nBalas *.sap0* untuk batal.` }, { quoted: m })
}

// ═══════════════ COMMAND HANDLER ═══════════════
const SND_CMD_RE = /^\.(sapnew|saplist|sapdelete\d+|sap\d+|sap|sac|sa|menu|toimg|tovideo|togif|tolive|tomp3|tovn|bratvid|brat|slide)(?=\s|$)/i

async function handleStickerSuite(sock, m, groupId, text, isPrivate = false) {
  const key = sndUserKey(m)
  const mt = SND_CMD_RE.exec(text)
  if (!mt) return false
  const cmd = mt[1].toLowerCase()
  if (LINK_REGEX.test(text)) return false

  const reply = (t, mentions = []) => sock.sendMessage(groupId, { text: t, mentions }, { quoted: m })
  const target = sndTarget(m)
  if (target && target.size > SND_MAX_INPUT_MB * 1024 * 1024) {
    await reply(`❌ File terlalu besar (maks ${SND_MAX_INPUT_MB} MB).`)
    return true
  }
  const busy = () => Date.now() - (sndLast.get(key) || 0) < SND_COOLDOWN

  const rawArg = text.slice(mt[0].length)
  const fm = /(?:^|\s)d\s?(\d{1,2})(?=\s|$)/i.exec(rawArg)
  const forceSecs = fm ? parseInt(fm[1], 10) : 0
  const argText = fm ? rawArg.replace(fm[0], ' ') : rawArg
  const argLink = sndFindUrl(argText)
  const link = argLink || (!target ? sndFindUrl(sndQuotedText(m)) : null)

  const queued = async (job) => {
    const msg = await reply('⏳ Sedang memproses media, mohon tunggu...')
    sndQueueRun('global', async () => {
      try {
        await job()
      } catch (e) {
        console.error(`.${cmd} gagal |`, e?.message || e)
        await reply('❌ Gagal memproses.\n' + sndFriendly(e)).catch(() => {})
      } finally {
        await sock.sendMessage(groupId, { delete: msg.key }).catch(() => {})
        await sock.sendMessage(groupId, { delete: m.key }).catch(() => {})
        const context = sndContext(m.message)
        if (context?.stanzaId) {
          await sock.sendMessage(groupId, { delete: { remoteJid: groupId, fromMe: false, id: context.stanzaId, participant: context.participant } }).catch(() => {})
        }
      }
    }).catch(() => {})
  }

  if (cmd === 'menu') {
    let isAdmin = false
    if (!isPrivate) {
      try {
        const meta = await sock.groupMetadata(groupId)
        const senderIds = sndIdsOf([m.key.participant, m.key.participantAlt, m.key.participantPn, m.participant], meta)
        isAdmin = meta.participants.some((p) => p.admin && [p.id, p.phoneNumber, p.lid].filter(Boolean).map(sndNorm).some((x) => senderIds.has(x)))
      } catch {}
    }
    await reply(SND_MENU_PUBLIC + (isAdmin ? SND_MENU_ADMIN : ''))
    return true
  }

  if (cmd === 'slide') {
    const tData = sapTikTok.get(key)
    const slideMt = /^\s*(\d+)\s*$/.exec(rawArg)
    if (!tData) { await reply('Tidak ada foto TikTok yang menunggu. Kirim dulu `.sa <link foto TikTok>`.'); return true }
    if (!slideMt) { await reply('Pakai: *.slide <nomor>* atau *.slide 0* untuk semua.'); return true }
    const n = parseInt(slideMt[1], 10)
    if (n < 0 || n > tData.imgs.length) {
      await reply(`❌ Nomor tidak valid. Pilih 1 - ${tData.imgs.length}, atau 0 untuk semua.`)
      return true
    }
    if (busy()) { await reply('⏳ Tunggu sebentar ya.'); return true }
    sndLast.set(key, Date.now())
    sapTikTok.delete(key)
    await queued(async () => {
      const urls = n === 0 ? tData.imgs.slice(0, 15) : [tData.imgs[n - 1]]
      const imgs = []
      for (const u of urls) imgs.push(await sndFetchBuf(u, 'https://www.tikwm.com'))
      const music = tData.music ? await sndFetchBuf(tData.music, 'https://www.tikwm.com').catch(() => null) : null
      const buf = await sndSlideshow(imgs, music, tData.forceSecs || 0)
      const r = await sndFromVideo(buf, tData.forceSecs || 0)
      await sndSend(sock, groupId, m, r)
    })
    return true
  }

  let isAdmin = false
  if (!isPrivate) {
    try {
      const meta = await sock.groupMetadata(groupId)
      const senderIds = sndIdsOf([m.key.participant, m.key.participantAlt, m.key.participantPn, m.participant], meta)
      isAdmin = meta.participants.some((p) => p.admin && [p.id, p.phoneNumber, p.lid].filter(Boolean).map(sndNorm).some((x) => senderIds.has(x)))
    } catch {}
  }

  if (cmd === 'sapnew' || (cmd.startsWith('sap') && !cmd.startsWith('saplist') && !cmd.startsWith('sapdelete'))) {
    if (!isAdmin && !isPrivate) { await reply('❌ Khusus admin grup.'); return true }
  }

  if (cmd === 'sapnew') {
    const name = argText.trim()
    if (name) await sapCreate(sock, m, groupId, key, name)
    else {
      sapNaming.set(key, { groupId, at: Date.now() })
      await reply('📝 Mau dikasih nama apa paketnya? Kirim namanya saja (maks 40 huruf).')
    }
    return true
  }

  if (/^sapdelete\d+/i.test(cmd)) {
    const n = parseInt(cmd.replace('sapdelete', ''), 10)
    const packs = sapPacks(key)
    if (n > 0 && n <= packs.length) {
      const packName = packs[n - 1].name.split(' Sticker By')[0]
      const pDir = sndPath.join(SAP_DIR, key, packs[n - 1].id)
      if (fs.existsSync(pDir)) fs.rmSync(pDir, { recursive: true, force: true })
      packs.splice(n - 1, 1)
      sapSave()
      await reply(`✅ Paket *${packName}* berhasil dihapus.`)
    } else {
      await reply('❌ Nomor paket tidak valid.')
    }
    return true
  }

  if (cmd === 'saplist') {
    const packs = sapPacks(key)
    await reply(packs.length ? '🎵 *Paket kamu*\n' + packs.map((p, i) => `*.sap${i + 1}* — ${p.name.split(' Sticker By')[0]} (${p.files.length} stiker)`).join('\n') : 'Kamu belum punya paket. Buat dengan *.sapnew*')
    return true
  }

  if (cmd.startsWith('sap')) {
    if (/^\d+$/.test(cmd.replace('sap', ''))) {
      const n = parseInt(cmd.replace('sap', ''), 10)
      const b = sapBatch.get(key)
      if (!b || b.groupId !== groupId) { await reply('❌ Tidak ada antrean proses paket. Kirim link dengan .sap'); return true }
      if (n === 0) { sapBatch.delete(key); await reply('Dibatalkan.'); return true }
      const pack = sapPacks(key)[n - 1]
      if (!pack) { await reply('Nomor paket tidak ada. Balas dengan nomor dari daftar, atau 0 untuk batal.'); return true }

      const dir = sndPath.join(SAP_DIR, key, pack.id)
      fs.mkdirSync(dir, { recursive: true })
      const have = new Set(pack.files.map((f) => f.hash))
      let added = 0, dup = b.dup || 0
      const items = b.stickers || []

      // FIX BUG 1: Lacak stiker baru yang berhasil ditambahkan
      const newStickers = []
      for (const it of items) {
        if (have.has(it.hash)) { dup++; continue }
        fs.writeFileSync(sndPath.join(dir, it.hash.slice(0, 16) + '.webp'), it.webp)
        fs.writeFileSync(sndPath.join(dir, it.hash.slice(0, 16) + '.ogg'), it.ogg)
        pack.files.push({ hash: it.hash, src: it.src, bytes: it.webp.length + it.ogg.length, at: Date.now() })
        have.add(it.hash)
        newStickers.push(it)
        added++
      }
      sapSave()
      sapBatch.delete(key)
      await reply(`✅ ${added} stiker audio masuk ke paket:\n*${pack.name.split(' Sticker By')[0]}*` + (dup ? `\n♻️ ${dup} duplikat dilewati` : ''))

      // FIX BUG 1: Kirim setiap stiker audio baru ke chat (bukan hanya preview pack)
      for (const it of newStickers) {
        await sndSend(sock, groupId, m, { webp: it.webp, ogg: it.ogg, seconds: it.seconds || 10, animated: !!it.animated })
          .catch((e) => console.error('kirim stiker sap gagal |', e?.message || e))
      }

      // Kirim preview paket stiker
      try {
        const webps = pack.files.map((f) => sndPath.join(dir, f.hash.slice(0, 16) + '.webp')).filter((p) => fs.existsSync(p)).map((p) => fs.readFileSync(p))
        await sendPack(sock, groupId, m, pack.name, webps)
      } catch (e) { console.error('kirim paket gagal |', e?.message || e) }
      return true
    }

    let links = argText.split('+').map((s) => sndFindUrl(s.trim())).filter(Boolean)
    if (!links.length) links = sndFindUrls(argText)
    if (!links.length) links = sndFindUrls(sndQuotedText(m))
    links = links.slice(0, SAP_MAX_LINKS)
    if (!links.length) { await reply('*Cara pakai .sap*\n.sap <link1>+<link2>+<link3>\nBot ambil video, jadikan Sticker Audio, lalu pilih paket.'); return true }
    if (busy()) { await reply('⏳ Tunggu sebentar ya.'); return true }
    sndLast.set(key, Date.now())
    await queued(async () => {
      const results = [], fails = []
      for (const u of links) {
        try {
          const dl = await sndDownloadAsVideo(u)
          const r = await sndFromVideo(dl.buf, forceSecs)
          if (!r.ogg) { fails.push(`• ${u.slice(0, 55)} — tidak ada suara`); continue }
          const hash = sndSha(Buffer.concat([r.webp, r.ogg]))
          results.push({ hash, webp: r.webp, ogg: r.ogg, seconds: r.seconds, animated: r.animated, src: u })
        } catch (e) { fails.push(`• ${u.slice(0, 55)} — ${sndFriendly(e)}`) }
      }
      if (fails.length) await reply('⚠️ Gagal:\n' + fails.join('\n'))
      if (!results.length) return
      sapBatch.set(key, { groupId, at: Date.now(), stickers: results, dup: 0 })
      await sapAsk(sock, m, groupId, key)
    })
    return true
  }

  if (cmd === 'sa') {
    const hasVideo = target && target.type === 'video'
    if (!hasVideo && !link) { await reply('*Cara pakai .sa*\n• Reply video dengan .sa\n• Link sosmed: .sa <link>\n• Paksa durasi: .sa d10'); return true }
    if (busy()) { await reply('⏳ Tunggu sebentar ya.'); return true }
    sndLast.set(key, Date.now())
    await queued(async () => {
      if (link) {
        const dl = await sndDownloadLink(link)
        if (dl.type === 'slideshow') {
          if (dl.count > 1) {
            sapTikTok.set(key, { groupId, at: Date.now(), imgs: dl.imgs, music: dl.music, forceSecs })
            await reply(`🖼️ *Foto TikTok terdeteksi* (${dl.count} slide).\nPilih nomor slide dengan *.slide <nomor>* (misal: .slide 1) atau *.slide 0* untuk memproses semuanya.`)
            return
          }
          const img = await sndFetchBuf(dl.imgs[0], 'https://www.tikwm.com')
          const music = dl.music ? await sndFetchBuf(dl.music, 'https://www.tikwm.com').catch(() => null) : null
          const vid = await sndSlideshow([img], music, forceSecs)
          await sndSend(sock, groupId, m, await sndFromVideo(vid, forceSecs))
          return
        }
        const res = await sndFromVideo(dl.buf, forceSecs)
        await sndSend(sock, groupId, m, res)
      } else {
        const buf = (await sndLoad(sock, target)).buf
        const r = await sndFromVideo(buf, forceSecs)
        await sndSend(sock, groupId, m, r)
      }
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
      await reply((replaced ? '♻️ Yang tadi diganti.\n' : '✅ ') + (item.kind === 'media' ? 'Media disimpan. Kirim *audionya* dengan *.sac*.' : item.kind === 'audio' ? 'Audio disimpan. Kirim *media*-nya dengan *.sac*.' : 'Link disimpan.'))
      return true
    }
    if (busy()) { await reply('⏳ Tunggu sebentar ya.'); return true }
    sndPending.delete(key)
    sndLast.set(key, Date.now())
    await queued(async () => {
      const mi = pair.media, au = pair.audio
      const media = mi.kind === 'link' ? { type: 'video', animated: false, buf: (await sndDownloadAsVideo(mi.url)).buf } : await sndLoad(sock, mi.target)
      const audioBuf = au.kind === 'link' ? (await sndDownloadAsVideo(au.url)).buf : (await sndLoad(sock, au.target)).buf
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
      const q = { quoted: m }
      if (out.kind === 'image') await sock.sendMessage(groupId, { image: out.buf }, q)
      else if (out.kind === 'video') await sock.sendMessage(groupId, { video: out.buf, mimetype: 'video/mp4' }, q)
      else if (out.kind === 'gif') await sock.sendMessage(groupId, { video: out.buf, mimetype: 'video/mp4', gifPlayback: true }, q)
      // FIX BUG 3: .tolive dikirim sebagai video pendek 3 detik, bukan JPEG motion photo
      // (WhatsApp strip XMP metadata dari JPEG sehingga foto tidak bergerak sama sekali)
      else if (out.kind === 'live') await sock.sendMessage(groupId, { video: out.buf, mimetype: 'video/mp4' }, q)
      else if (out.kind === 'audio') await sock.sendMessage(groupId, { audio: out.buf, mimetype: 'audio/mpeg' }, q)
      else await sock.sendMessage(groupId, { audio: out.buf, mimetype: 'audio/ogg; codecs=opus', ptt: true }, q)
    })
    return true
  }

  return false
}

async function handlePlainReply(sock, m, groupId, text, key) {
  const nm = sapNaming.get(key)
  if (nm && nm.groupId === groupId && Date.now() - nm.at < SND_PENDING_TTL && text && !/^\./.test(text)) {
    sapNaming.delete(key)
    await sapCreate(sock, m, groupId, key, text)
    return true
  }
  return false
}

async function start() {
  const { state, saveCreds } = await useMultiFileAuthState(`${DATA_DIR}/session`)
  const { version } = await fetchLatestBaileysVersion()
  const sock = makeWASocket({ version, auth: state, browser: Browsers.ubuntu('Chrome'), logger: pino({ level: 'silent' }) })

  sock.ev.on('creds.update', saveCreds)

  if (!sock.authState.creds.registered) {
    await new Promise((r) => setTimeout(r, 3000))
    const code = await sock.requestPairingCode(PHONE_NUMBER)
    console.log('PAIRING CODE:', code.match(/.{1,4}/g).join('-'))
  }

  sock.ev.on('connection.update', ({ connection, lastDisconnect }) => {
    if (connection === 'open') console.log('Bot aktif ✅')
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode
      console.log('Koneksi ditutup | status:', code)
      if (code !== DisconnectReason.loggedOut) setTimeout(start, 3000)
      else console.log('Logout.')
    }
  })

  async function punish({ groupId, m, sender, type, warnText, kickText }) {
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
      await sock.sendMessage(groupId, { text: kickText(tag), mentions: [sender] })
      await sock.groupParticipantsUpdate(groupId, [sender], 'remove').catch(() => {})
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
        const chatId = m.key.remoteJid

        const msg = m.message
        if (chatId.endsWith('@g.us')) rememberSticker(chatId, m, msg)
        const text = msg.conversation || msg.extendedTextMessage?.text || msg.imageMessage?.caption || msg.videoMessage?.caption || (unwrap(msg) || msg).documentMessage?.caption || ''

        let isPrivate = false
        if (!chatId.endsWith('@g.us')) {
          isPrivate = true
          const sender = m.key.participant || m.participant || chatId
          let isAllowed = false
          for (const g of TARGET_GROUPS) {
            try {
              const meta = await sock.groupMetadata(g)
              if (meta.participants.some((p) => [p.id, p.phoneNumber, p.lid].filter(Boolean).map(sndNorm).includes(sndNorm(sender)))) {
                isAllowed = true; break
              }
            } catch {}
          }
          if (!isAllowed) return
        }

        if (await handleBanSticker(sock, m, chatId, text.trim())) continue
        if (await handlePlainReply(sock, m, chatId, text.trim(), sndUserKey(m))) continue
        if (await handleStickerSuite(sock, m, chatId, text.trim(), isPrivate)) continue

        if (isPrivate) continue

        if (sndStickerBanned(chatId, m, msg)) {
          await sock.sendMessage(chatId, { delete: m.key }).catch(() => {})
          continue
        }

        const sender = m.key.participant || m.participant
        const isStatus = isGroupStatus(msg)
        const isChannel = !isStatus && isFromChannel(msg)
        const isMention = !isStatus && !isChannel && countMentions(msg) >= MENTION_LIMIT
        const isLink = !isStatus && !isChannel && !isMention && LINK_REGEX.test(text)
        const spamResult = !isStatus && trackSpam(chatId, sender, msg, text)
        const isSpam = !!spamResult

        if (!isStatus && !isChannel && !isMention && !isLink && !isSpam) continue

        const type = isStatus ? 'status' : isChannel ? 'saluran' : isMention ? 'mention' : isLink ? 'link' : 'spam'
        const meta = await sock.groupMetadata(chatId)
        const norm = (j = '') => j.split(':')[0].split('@')[0]
        const admins = meta.participants.filter((p) => p.admin)
        const isAdmin = (ids) => admins.some((p) => {
          const adminIds = [p.id, p.phoneNumber, p.lid].filter(Boolean).map(norm)
          return ids.filter(Boolean).map(norm).some((x) => adminIds.includes(x))
        })
        const botIsAdmin = isAdmin([sock.user.id, sock.user.lid])
        const senderIsAdmin = isAdmin([sender, m.key.participantAlt, m.key.participantPn])

        if (!botIsAdmin || senderIsAdmin) continue

        if (isStatus) await punish({ groupId: chatId, m, sender, type: 'status', kickText: (tag) => `🚫 ${tag} dikeluarkan karena bikin status grup (dilarang).` })
        else if (isChannel) await punish({ groupId: chatId, m, sender, type: 'saluran', warnText: (tag) => `⚠️ ${tag}, dilarang teruskan pesan saluran!` })
        else if (isMention) await punish({ groupId: chatId, m, sender, type: 'mention', warnText: (tag) => `⚠️ ${tag}, dilarang tag massal!` })
        else if (isLink) await punish({ groupId: chatId, m, sender, type: 'link', warnText: (tag) => `⚠️ ${tag}, dilarang kirim link!` })
        else await punish({ groupId: chatId, m, sender, type: 'spam', warnText: (tag) => ({
          'chat-dup': `⚠️ ${tag}, dilarang kirim chat yang sama berulang kali!`,
          'chat-flood': `⚠️ ${tag}, dilarang spam chat!`,
          'sticker-dup': `⚠️ ${tag}, dilarang kirim stiker yang sama berulang kali!`,
          'sticker-flood': `⚠️ ${tag}, dilarang spam stiker!`,
        })[spamResult.kind] })

      } catch (e) { console.error('Error handler:', e?.message || e) }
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
      const botIsAdmin = meta.participants.some((p) => p.admin && [p.id, p.phoneNumber, p.lid].filter(Boolean).map(norm).some((x) => botIds.has(x)))
      if (!botIsAdmin) return

      const victims = (ev.participants || []).map(jidOf).filter(Boolean).filter((t) => {
        const tIds = idsOf([t], meta)
        return !anyIn(tIds, authorIds) && !anyIn(tIds, botIds)
      })
      if (!victims.length) return

      let restored = true
      try { await sock.groupParticipantsUpdate(groupId, victims, 'promote') } catch (e) { restored = false }

      const key = `kudeta:${groupId}:${norm(author)}`
      warns[key] = (warns[key] || 0) + 1
      save()
      const tag = '@' + norm(author)

      if (warns[key] <= MAX_WARN) {
        await sock.sendMessage(groupId, { text: `⚠️ ${tag}, dilarang menurunkan admin grup!\n` + (restored ? 'Admin yang diturunkan sudah dikembalikan.\n' : '') + `Peringatan ${warns[key]}/${MAX_WARN}. Ulangi lagi = kamu diturunkan dari admin.`, mentions: [author] })
      } else {
        let authorDemoted = true
        try { await sock.groupParticipantsUpdate(groupId, [author], 'demote') } catch (e) { authorDemoted = false }
        await sock.sendMessage(groupId, { text: `🚨 ${tag} menurunkan admin grup lagi!\n` + (authorDemoted ? `${tag} diturunkan dari admin.\n` : '') + (restored ? 'Admin yang diturunkan sudah dikembalikan.' : ''), mentions: [author] })
        delete warns[key]
        save()
      }
    } catch (e) { console.error('Error anti kudeta:', e?.message || e) }
  })
}
const http = require('http')
http.createServer((req, res) => res.end('ok')).listen(process.env.PORT || 3000)
start()
start()
