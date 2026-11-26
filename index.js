// WhatsApp Bot (Baileys) — 7 fitur:
// 1) Anti-Link        : pesan berisi link dihapus
// 2) Anti Status Grup : status grup dari non-admin -> langsung kick
// 3) Anti Saluran     : pesan teruskan dari saluran (channel) dihapus
// 4) Anti Kudeta      : admin korban dinaikin lagi, pelaku warn 1x lalu diturunin dari admin
// 5) Anti Mention     : tag massal (banyak orang / @semua) -> hapus + warn
// 6) Anti Spam        : kirim pesan beruntun / pesan sama berulang -> hapus + warn
// 7) Sticker Bersuara : .sa & .sac (khusus 2 grup, bisa dipakai siapa saja)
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
const DUP_MAX = 2 // pesan teks / stiker yang sama segini kali dalam DUP_WINDOW = dihapus
const DUP_WINDOW = 30000 // (ms)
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
  for (const [k, arr] of spamLog) if (!arr.length || now - arr[arr.length - 1].t > DUP_WINDOW) spamLog.delete(k)
}, 60000).unref()

const CONTENT_TYPES = [
  'conversation', 'extendedTextMessage', 'imageMessage', 'videoMessage', 'stickerMessage',
  'audioMessage', 'documentMessage', 'contactMessage', 'locationMessage', 'pollCreationMessage',
]
// return: 'dup' (pesan/stiker sama berulang), 'flood' (terlalu banyak pesan cepat), atau false
function trackSpam(groupId, sender, message, text) {
  const inner = unwrap(message) || message
  if (!CONTENT_TYPES.some((t) => inner[t])) return false // abaikan reaksi, protokol, dll
  const now = Date.now()
  const key = `${groupId}:${String(sender).split(':')[0]}`
  const arr = (spamLog.get(key) || []).filter((x) => now - x.t < DUP_WINDOW)
  // tanda pesan: teks yang sama, atau stiker yang sama (hash file stiker)
  const stk = inner.stickerMessage?.fileSha256
  const sig = stk ? 'stk:' + Buffer.from(stk).toString('base64') : (text || '').trim().toLowerCase()
  arr.push({ t: now, sig })
  spamLog.set(key, arr)
  const dup = sig ? arr.filter((x) => x.sig === sig).length : 0
  if (dup >= DUP_MAX) return 'dup'
  if (arr.filter((x) => now - x.t < SPAM_WINDOW).length > SPAM_MAX) return 'flood'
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

// ═══════════════ STICKER BERSUARA (.sa & .sac) — khusus 2 grup ═══════════════
// .sa  : reply VIDEO atau kirim LINK video -> sticker animasi + suara dari video itu
// .sac : media + audio (reply atau link, urutan bebas) -> sticker bersuara
// Format "audio sticker" WhatsApp: audioStickerMessage(134) -> stickerMessage -> audioMessage(26).
// Baileys belum punya field ini, jadi encoder protobuf-nya di-patch saat runtime (patchSoundStickerProto).
// Sticker bersuara cuma tampil (ikon speaker) di WhatsApp versi terbaru.
const SND_GROUP_CODES = ['CDDqElnh6qq2gXKp7Tr87P', 'HZZlLANAYLQ2F3JH4tPW47'] // GB Stiker Audio & GB Percobaan
const SND_ASL_SECONDS = 10 // durasi maksimal .sa (video + suaranya)
const SND_VIDEO_SECONDS = 10 // durasi visual maksimal /as kalau medianya video
const SND_AUDIO_SECONDS = 10 // durasi audio maksimal
const SND_MAX_INPUT_MB = 20
const SND_MAX_WEBP_KB = 500 // batas ukuran sticker animasi (batas WhatsApp)
const SND_PENDING_TTL = 3 * 60 * 1000 // jarak maksimal antar 2 langkah /as
const SND_COOLDOWN = 8000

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

// tambah field protobuf yang belum dikenal Baileys (kalau sudah native, tidak diapa-apakan)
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
        if (m && m.audioMessage) w.uint32(210).bytes(Audio.encode(m.audioMessage).finish()) // StickerMessage.audioMessage = 26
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
          // FutureProofMessage { message = 1 } dibungkus ke Message.audioStickerMessage = 134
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
      code === 0 ? resolve() : reject(new Error(err.slice(-300) || 'ffmpeg exit ' + code))
    })
  })
}
// info file: ada audio atau tidak + durasi (detik)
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
let sndChain = Promise.resolve()
function sndEnqueue(fn) {
  const run = sndChain.then(fn)
  sndChain = run.catch(() => {})
  return run
}
async function sndWithTmp(fn) {
  const dir = fs.mkdtempSync(sndPath.join(sndOs.tmpdir(), 'snd-'))
  try {
    return await fn(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}
// auto-crop: isi penuh kotak 512x512, bagian tepi yang lebih dipotong (tengah dipertahankan)
const SND_FIT = 'scale=512:512:force_original_aspect_ratio=increase,crop=512:512,format=yuv420p' // penuh 1 kotak -> tanpa alpha, file lebih kecil
// cek beneran animasi atau tidak (webp animasi punya penanda di header VP8X)
const sndIsAnimatedWebp = (b) => b.length > 21 && b.toString('ascii', 12, 16) === 'VP8X' && (b[20] & 0x02) !== 0
async function sndAnimatedWebp(inp, out, secs) {
  // utamakan fps tinggi (lebih halus) & durasi penuh; yang diturunkan dulu kualitasnya, durasi paling terakhir
  const tries = [[15, 50, secs], [15, 40, secs], [15, 30, secs], [12, 35, secs], [12, 25, secs], [10, 25, secs], [10, 18, secs], [8, 15, secs], [8, 10, secs], [6, 10, secs], [6, 8, Math.min(secs, 6)], [5, 8, Math.min(secs, 4)]]
  const limit = SND_MAX_WEBP_KB * 1024
  for (let i = 0; i < tries.length; ) {
    const [fps, q, dur] = tries[i]
    await sndRun(['-y', '-t', String(dur), '-i', inp, '-an', '-sn', '-vf', `fps=${fps},${SND_FIT}`, '-c:v', 'libwebp', '-lossless', '0', '-q:v', String(q), '-compression_level', '3', '-loop', '0', '-vsync', '0', out])
    const size = fs.statSync(out).size
    if (size <= limit) return
    i += size > limit * 2.2 ? 3 : size > limit * 1.4 ? 2 : 1 // lompat lebih jauh kalau jauh melebihi batas (lebih cepat)
  }
  throw new Error('sticker animasi kebesaran')
}
const sndStaticWebp = (inp, out) =>
  sndRun(['-y', '-i', inp, '-frames:v', '1', '-vf', SND_FIT, '-c:v', 'libwebp', '-lossless', '0', '-q:v', '75', out])
// audio -> ogg opus. Audio yang lebih pendek dari `secs` diulang sampai tepat `secs` detik.
// return: durasi audio ASLI (sebelum diulang)
async function sndOpus(inp, out, secs, trimSilence = false) {
  const wav = out + '.wav'
  await sndRun(['-y', '-i', inp, '-vn', ...(trimSilence ? ['-af', 'silenceremove=start_periods=1:start_duration=0.05:start_threshold=-45dB'] : []), '-t', String(secs), '-ac', '1', '-ar', '48000', wav])
  const d = (await sndProbe(wav)).seconds
  const loop = d >= 0.3 && d < secs - 0.05
  await sndRun(['-y', ...(loop ? ['-stream_loop', '-1'] : []), '-i', wav, '-t', String(secs), '-c:a', 'libopus', '-b:a', '32k', out])
  return d
}
// volume puncak (dB) sebuah file audio, null kalau gagal dibaca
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

// .sa : video -> { webp, ogg (null kalau video tanpa suara), seconds }
function sndFromVideo(videoBuf) {
  return sndEnqueue(() =>
    sndWithTmp(async (dir) => {
      const inp = sndPath.join(dir, 'in.bin')
      const webp = sndPath.join(dir, 'o.webp')
      const ogg = sndPath.join(dir, 'o.ogg')
      fs.writeFileSync(inp, videoBuf)
      const info = await sndProbe(inp)
      if (!info.video) throw new Error('ini bukan video (tidak ada gambarnya)')
      await sndAnimatedWebp(inp, webp, SND_ASL_SECONDS)
      if (!info.audio) return { webp: fs.readFileSync(webp), ogg: null, seconds: 0, animated: true, reason: 'novoice' }
      const src = await sndOpus(inp, ogg, SND_AUDIO_SECONDS) // tanpa potong hening awal: biar suara tetap sinkron dengan gambar
      const vol = await sndMaxVolume(ogg)
      console.log(`.sa | webp ${Math.round(fs.statSync(webp).size / 1024)}KB | ogg ${Math.round(fs.statSync(ogg).size / 1024)}KB (asli ${src.toFixed(1)}s -> 10s) | volume puncak ${vol} dB`)
      // audio kosong / hening total -> jangan dibikin sticker bersuara
      if (src < 0.3 || (vol !== null && vol < -50)) return { webp: fs.readFileSync(webp), ogg: null, seconds: 0, animated: true, reason: 'silent' }
      const webpBuf = fs.readFileSync(webp)
      return { webp: webpBuf, ogg: fs.readFileSync(ogg), seconds: SND_AUDIO_SECONDS, animated: sndIsAnimatedWebp(webpBuf) }
    })
  )
}
// /as : media + audio -> { webp, ogg, seconds, animated }
function sndMerge(media, audioBuf) {
  return sndEnqueue(() =>
    sndWithTmp(async (dir) => {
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
        webpBuf = media.buf // sudah berupa sticker, pakai apa adanya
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
      console.log(`.sac | webp ${Math.round(webpBuf.length / 1024)}KB | ogg ${Math.round(fs.statSync(ogg).size / 1024)}KB (asli ${src.toFixed(1)}s -> 10s) | volume puncak ${await sndMaxVolume(ogg)} dB`)
      return { webp: webpBuf, ogg: fs.readFileSync(ogg), seconds: SND_AUDIO_SECONDS, animated }
    })
  )
}

// kirim sticker bersuara (kalau patch gagal: kirim sticker biasa + audio terpisah)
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

// ── pesan: media/audio yang dimaksud ──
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
// ubah pesan error teknis jadi bahasa manusia
function sndFriendly(e) {
  const t = String(e?.message || e)
  if (/Unsupported URL/i.test(t) && /\/photo\//i.test(t)) return 'Link foto / slideshow belum didukung, kirim link *video*.'
  if (/10231|not available|unavailable|removed|deleted/i.test(t)) return 'Video tidak tersedia (dihapus / diblokir wilayah / privat).'
  if (/Unsupported URL/i.test(t)) return 'Link ini belum didukung.'
  if (/private|login|sign in|cookies|age/i.test(t)) return 'Video privat / butuh login.'
  if (/larger than|max-filesize|terlalu besar/i.test(t)) return `Video terlalu besar (maks ${SND_MAX_INPUT_MB} MB).`
  if (/does not pass filter|duration/i.test(t)) return 'Video terlalu panjang (maks 15 menit).'
  if (/timeout/i.test(t)) return 'Prosesnya kelamaan (timeout), coba video yang lebih pendek.'
  const line = t.split('\n').map((x) => x.trim()).filter(Boolean).pop() || t
  return line.slice(0, 140)
}
const sndPending = new Map()
const sndLast = new Map()
const sndTargetGroups = new Map() // kode undangan -> id grup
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

// ── .sa <link>: unduh video dari sosmed lewat yt-dlp ──
const sndDns = require('dns').promises
function sndPrivateIp(ip) {
  const l = ip.toLowerCase()
  if (l.includes(':')) return l === '::1' || l === '::' || /^(fc|fd|fe8|fe9|fea|feb)/.test(l) || /^::ffff:(127|10|0|169\.254|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(l)
  const [a, b] = l.split('.').map(Number)
  return a === 0 || a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127)
}
// cegah link ke alamat internal (localhost / jaringan privat)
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
  const fresh = fs.existsSync(bin) && Date.now() - fs.statSync(bin).mtimeMs < 3 * 86400000 // update tiap 3 hari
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
// unduh video dari link -> Buffer
async function sndDownloadLink(url) {
  if (!(await sndSafeUrl(url))) throw new Error('link tidak valid / tidak diizinkan')
  const bin = await sndEnsureYtDlp()
  return sndWithTmp(
    (dir) =>
      new Promise((resolve, reject) => {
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
          if (code === 0 && f) return resolve(fs.readFileSync(sndPath.join(dir, f)))
          const line = err.split('\n').filter((x) => /ERROR/.test(x)).pop() || err.slice(-150)
          reject(new Error('gagal unduh: ' + line.replace(/^ERROR:\s*/, '').slice(0, 140)))
        })
      })
  )
}

// ═══════════════ BAN STICKER (/bansticker, /unbansticker) — admin, semua grup ═══════════════
const BAN_FILE = `${DATA_DIR}/banned-stickers.json`
const bannedStickers = fs.existsSync(BAN_FILE) ? JSON.parse(fs.readFileSync(BAN_FILE)) : {}
const saveBanned = () => fs.writeFileSync(BAN_FILE, JSON.stringify(bannedStickers))
function stickerHashOf(message) {
  const x = unwrap(message) || message || {}
  const h = x.stickerMessage?.fileSha256
  return h ? Buffer.from(h).toString('base64') : null
}
const isStickerBanned = (groupId, message) => {
  const h = stickerHashOf(message)
  return !!h && (bannedStickers[groupId] || []).includes(h)
}
async function handleBanSticker(sock, m, groupId, text) {
  const mt = /^[./](bansticker|unbansticker)(?=\s|$)/i.exec(text)
  if (!mt) return false
  const un = mt[1].toLowerCase() === 'unbansticker'
  const reply = (t) => sock.sendMessage(groupId, { text: t }, { quoted: m })
  const sender = m.key.participant || m.participant
  let meta
  try {
    meta = await sock.groupMetadata(groupId)
  } catch {
    return true
  }
  const isAdminOf = (ids) => meta.participants.some((p) => p.admin && [p.id, p.phoneNumber, p.lid].filter(Boolean).map(sndNorm).some((x) => ids.filter(Boolean).map(sndNorm).includes(x)))
  if (!isAdminOf([sender, m.key.participantAlt, m.key.participantPn])) {
    await reply('❌ Khusus admin grup.')
    return true
  }
  const ci = sndContext(m.message)
  const hash = ci?.quotedMessage ? stickerHashOf(ci.quotedMessage) : null
  if (!hash) {
    await reply(`Reply *stiker* yang mau ${un ? 'dibuka larangannya' : 'dilarang'} dengan ${mt[0]}`)
    return true
  }
  const list = (bannedStickers[groupId] ||= [])
  if (un) {
    bannedStickers[groupId] = list.filter((h) => h !== hash)
    saveBanned()
    await reply('✅ Stiker ini boleh dikirim lagi.')
    return true
  }
  if (!isAdminOf([sock.user?.id, sock.user?.lid])) {
    await reply('⚠️ Jadiin bot admin dulu supaya bisa menghapus stiker yang dilarang.')
    return true
  }
  if (!list.includes(hash)) list.push(hash)
  saveBanned()
  // hapus stiker yang di-reply sekalian
  await sock.sendMessage(groupId, { delete: { remoteJid: groupId, fromMe: false, id: ci.stanzaId, participant: ci.participant } }).catch(() => {})
  await reply('🚫 Stiker ini dilarang di grup ini. Kalau dikirim lagi akan dihapus.')
  return true
}

// ═══════════════ .sa / .sac / .sacmedia / .sacaudio ═══════════════
const SND_CMD_RE = /^[./](sacmedia|sacaudio|sac|sa)(?=\s|$)/i
const SAC_HELP =
  '*Stiker audio (.sac)* 🔊\n' +
  'Gabungin media bergerak + audio jadi satu stiker audio (10 detik).\n\n' +
  '1️⃣ *.sacmedia* — reply / kirim media bergerak (video, GIF, stiker bergerak, foto live) atau .sacmedia <link>\n' +
  '2️⃣ *.sacaudio* — reply / kirim audionya (voice note, file audio, atau video) atau .sacaudio <link>\n\n' +
  'Urutan: *.sacmedia* dulu, baru *.sacaudio*.\n' +
  'Command bisa dikirim dengan cara *reply* pesannya, atau *langsung kirim* file bareng command-nya (stiker harus lewat reply).\n\n' +
  '*.sa* — video langsung jadi stiker audio (suara dari videonya). Link sosmed: .sa <link>'

// return true kalau pesan ini command stiker audio di grup target (sudah ditangani)
async function handleSoundSticker(sock, m, groupId, text) {
  const mt = SND_CMD_RE.exec(text)
  if (!mt) return false
  const cmd = mt[1].toLowerCase()
  if (!(await sndGroups(sock)).has(groupId)) return false // hanya 2 grup target
  if (LINK_REGEX.test(text)) return false // link WhatsApp -> biar anti-link yang urus (jangan jadi celah)

  const sender = m.key.participant || m.participant
  const key = sndNorm(sender)
  const reply = (t) => sock.sendMessage(groupId, { text: t }, { quoted: m })

  const download = (dl) => baileys.downloadMediaMessage(dl, 'buffer', {}, { logger: sndLogger, reuploadRequest: sock.updateMediaMessage })
  const target = sndTarget(m)
  if (target && target.size > SND_MAX_INPUT_MB * 1024 * 1024) {
    await reply(`❌ File terlalu besar (maks ${SND_MAX_INPUT_MB} MB).`)
    return true
  }
  const busy = () => Date.now() - (sndLast.get(key) || 0) < SND_COOLDOWN
  const argLink = sndFindUrl(text.slice(mt[0].length))
  const link = argLink || (!target ? sndFindUrl(sndQuotedText(m)) : null)

  // ── .sac : petunjuk ──
  if (cmd === 'sac') {
    await reply(SAC_HELP)
    return true
  }

  // ── .sa : video (reply / kirim langsung) atau link -> stiker audio ──
  if (cmd === 'sa') {
    const hasVideo = target && target.type === 'video'
    if (!hasVideo && !link) {
      await reply('*Cara pakai .sa* (video → stiker audio)\n• Reply video dengan .sa, atau kirim video dengan caption .sa\n• Link sosmed: .sa <link TikTok / IG / YouTube / dll>\nSuara dari videonya ikut jadi stiker (10 detik).')
      return true
    }
    if (busy()) { await reply('⏳ Tunggu sebentar ya.'); return true }
    sndLast.set(key, Date.now())
    await reply(hasVideo ? '⏳ Lagi diproses...' : '⏳ Mengunduh & memproses video...')
    try {
      const r = await sndFromVideo(hasVideo ? await download(target.dl) : await sndDownloadLink(link))
      await sndSend(sock, groupId, m, r)
      if (!r.ogg) await reply(r.reason === 'silent' ? '🔇 Videonya hening, jadi stikernya biasa tanpa suara.' : '🔇 Videonya tidak punya suara, jadi stikernya biasa.')
    } catch (e) {
      console.error('.sa gagal |', e?.message || e)
      await reply('❌ Gagal memproses.\n' + sndFriendly(e))
    }
    return true
  }

  // ── .sacmedia : simpan media (langkah 1) ──
  if (cmd === 'sacmedia') {
    let item = null
    if (target && ['video', 'image', 'sticker'].includes(target.type)) item = { kind: 'media', target }
    else if (link) item = { kind: 'link', url: link }
    if (!item) {
      await reply(
        target && target.type === 'audio'
          ? '🎧 Itu audio. Untuk audio pakai *.sacaudio* (setelah .sacmedia).'
          : '*.sacmedia* — reply / kirim media bergerak (video, GIF, stiker bergerak, foto live) dengan .sacmedia, atau .sacmedia <link>.\nSetelah itu lanjut *.sacaudio*.'
      )
      return true
    }
    sndPending.set(key, { item, at: Date.now() })
    await reply('✅ Media disimpan.\nSekarang kirim *.sacaudio* — reply audionya, atau kirim audio/video bareng command-nya (atau .sacaudio <link>).')
    return true
  }

  // ── .sacaudio : ambil audio (langkah 2) lalu gabung ──
  const pend = sndPending.get(key)
  if (!pend || Date.now() - pend.at > SND_PENDING_TTL) {
    sndPending.delete(key)
    await reply('⚠️ Belum ada media. Pakai *.sacmedia* dulu (reply / kirim video, GIF, stiker bergerak, foto live), baru *.sacaudio*.')
    return true
  }
  let audioItem = null
  if (target && ['audio', 'video'].includes(target.type)) audioItem = { kind: 'audio', target }
  else if (link) audioItem = { kind: 'link', url: link }
  if (!audioItem) {
    await reply('*.sacaudio* — reply audionya (voice note / file audio / video) dengan .sacaudio, atau kirim file bareng command-nya, atau .sacaudio <link>.')
    return true
  }
  if (busy()) { await reply('⏳ Tunggu sebentar ya.'); return true }
  sndPending.delete(key)
  sndLast.set(key, Date.now())
  await reply(pend.item.kind === 'link' || audioItem.kind === 'link' ? '⏳ Mengunduh & memproses...' : '⏳ Lagi diproses...')
  try {
    const mi = pend.item
    const media =
      mi.kind === 'link'
        ? { type: 'video', animated: false, buf: await sndDownloadLink(mi.url) }
        : { type: mi.target.type, animated: mi.target.animated, buf: await download(mi.target.dl) }
    const audioBuf = audioItem.kind === 'link' ? await sndDownloadLink(audioItem.url) : await download(audioItem.target.dl)
    await sndSend(sock, groupId, m, await sndMerge(media, audioBuf))
  } catch (e) {
    console.error('.sacaudio gagal |', e?.message || e)
    await reply('❌ Gagal memproses.\n' + sndFriendly(e))
  }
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
    if (type === 'spam' || type === 'bansticker') {
      const k = `${groupId}:${sender}:${type}`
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
          (unwrap(msg) || msg).documentMessage?.caption ||
          ''

        // /bansticker & /unbansticker (admin)
        if (await handleBanSticker(sock, m, groupId, text.trim())) continue
        // .sa .sac .sacmedia .sacaudio (stiker audio, khusus 2 grup target)
        if (await handleSoundSticker(sock, m, groupId, text.trim())) continue

        const sender = m.key.participant || m.participant
        const isStatus = isGroupStatus(msg)
        const isBanned = !isStatus && isStickerBanned(groupId, msg)
        const isChannel = !isStatus && !isBanned && isFromChannel(msg)
        const isMention = !isStatus && !isBanned && !isChannel && countMentions(msg) >= MENTION_LIMIT
        const isLink = !isStatus && !isBanned && !isChannel && !isMention && LINK_REGEX.test(text)
        const spamKind = !isStatus && trackSpam(groupId, sender, msg, text)
        const isSpam = !!spamKind
        if (!isStatus && !isBanned && !isChannel && !isMention && !isLink && !isSpam) continue

        const type = isStatus ? 'status' : isBanned ? 'bansticker' : isChannel ? 'saluran' : isMention ? 'mention' : isLink ? 'link' : 'spam'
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
        } else if (isBanned) {
          await punish({
            groupId, m, sender, type: 'bansticker',
            warnText: (tag) => `⚠️ ${tag}, stiker itu dilarang di grup ini!`,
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
            warnText: (tag) => (spamKind === 'dup' ? `⚠️ ${tag}, dilarang kirim pesan / stiker yang sama berulang kali!` : `⚠️ ${tag}, dilarang spam di grup ini! Pelan-pelan kirim pesannya.`),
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
