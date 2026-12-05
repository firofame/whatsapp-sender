#!/usr/bin/env node
/**
 * Send OGG/Opus files as WhatsApp voice notes (and plain text) via Baileys.
 * No browser: Baileys speaks the WhatsApp Web protocol directly as a linked device.
 *
 * Usage:
 *   send-whatsapp --login                           Link by QR code (shown in terminal)
 *   send-whatsapp --pair 919876543210               Link by 8-character pairing code
 *   send-whatsapp [PHONE] file.ogg [more.ogg ...]   Send voice note(s)
 *   send-whatsapp [PHONE] file.ogg --title "TITLE"  Custom label sent before the note
 *   send-whatsapp [PHONE] --text "message"          Send a text message only
 *   send-whatsapp --groups                          List your groups and their IDs
 *   send-whatsapp --logout                          Unlink this device
 *
 * PHONE: country code + number, no '+' (10-digit numbers get 91 prepended),
 * or a group ID ending in @g.us (see --groups).
 * If omitted, WA_DEFAULT_PHONE (or the built-in default) is used.
 * Auth is stored in WA_AUTH_DIR (default ~/.whatsapp-baileys-auth).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
} from 'baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';

const DEFAULT_PHONE = process.env.WA_DEFAULT_PHONE || '919895822141';
const AUTH_DIR = process.env.WA_AUTH_DIR || path.join(os.homedir(), '.whatsapp-baileys-auth');
const MAX_BYTES = 16 * 1024 * 1024; // WhatsApp's audio limit
const TARGET_PART_BYTES = 14 * 1024 * 1024; // leave headroom under the limit
const CONNECT_TIMEOUT_MS = 60_000;
const ACK_TIMEOUT_MS = 30_000;
const EXIT_UNACKED = 3; // sent, but WhatsApp's server never confirmed it
const LABEL_PREFIXES = ['📖', '🌸', '🌹', '✨', '⚡', '🕌', '🕋', '*'];

const USAGE = `Usage:
  send-whatsapp --login                           Link by QR code
  send-whatsapp --pair 919876543210               Link by pairing code
  send-whatsapp [PHONE] file.ogg [more.ogg ...]   Send voice note(s)
  send-whatsapp [PHONE] file.ogg --title "TITLE"  Custom label before the note
  send-whatsapp [PHONE] --text "message"          Send text only
  send-whatsapp --groups                          List your groups and their IDs
  send-whatsapp --logout                          Unlink this device

PHONE can also be a group ID ending in @g.us (find it with --groups).`;

// libsignal (inside Baileys) logs whole session objects, private keys included,
// via console.*. Drop those lines unless debugging.
if (process.env.WA_LOG_LEVEL !== 'debug') {
  const noisy = /^(Closing session|Closing open session|Session already closed|Migrating session|Decrypted message with closed session|Failed to decrypt message|Session error)/;
  for (const level of ['log', 'info', 'warn', 'error']) {
    const orig = console[level].bind(console);
    console[level] = (first, ...rest) => {
      if (typeof first === 'string' && noisy.test(first)) return;
      orig(first, ...rest);
    };
  }
}

const logger = pino({ level: process.env.WA_LOG_LEVEL || 'silent' });
const die = (msg) => { console.error(`❌ ${msg}`); process.exit(1); };

// ---------- argument parsing ----------

function parseArgs(argv) {
  const opts = { mode: 'send', title: null, text: null, phone: null, files: [] };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--login') opts.mode = 'login';
    else if (a === '--logout') opts.mode = 'logout';
    else if (a === '--groups') opts.mode = 'groups';
    else if (a === '--pair') { opts.mode = 'pair'; opts.phone = argv[++i]; }
    else if (a === '--title' || a === '-t') opts.title = argv[++i];
    else if (a.startsWith('--title=')) opts.title = a.slice(8);
    else if (a === '--text') opts.text = argv[++i];
    else if (a.startsWith('--text=')) opts.text = a.slice(7);
    else if (a === '-h' || a === '--help') opts.mode = 'help';
    else rest.push(a);
  }
  if (opts.mode === 'send') {
    if (rest.length && !rest[0].toLowerCase().endsWith('.ogg') && !fs.existsSync(rest[0])) {
      opts.phone = rest.shift();
    }
    opts.files = rest.map((f) => path.resolve(f));
  }
  if (opts.mode === 'pair') opts.phone = normalizePhone(opts.phone || DEFAULT_PHONE);
  if (opts.mode === 'send') opts.phone = normalizeRecipient(opts.phone || DEFAULT_PHONE);
  return opts;
}

const isGroup = (r) => /@g\.us$/i.test(r);

// A group ID is used as-is; anything else is treated as a phone number.
function normalizeRecipient(r) {
  const s = String(r).trim();
  if (isGroup(s)) {
    if (!/^[\d-]+@g\.us$/i.test(s)) die(`"${s}" is not a valid group ID. Run --groups to list them.`);
    return s.toLowerCase();
  }
  return normalizePhone(s);
}

const toJid = (r) => (isGroup(r) ? r : `${r}@s.whatsapp.net`);

function normalizePhone(p) {
  const digits = String(p ?? '').replace(/\D/g, '');
  if (!digits) die('No phone number given.');
  return digits.length === 10 ? `91${digits}` : digits;
}

// ---------- connection ----------

/**
 * Open a socket and resolve once the connection is 'open'.
 * Handles the post-pairing restart (515) by reconnecting transparently.
 */
async function connect({ pairPhone = null, showQr = false } = {}) {
  fs.mkdirSync(AUTH_DIR, { recursive: true, mode: 0o700 });
  const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));

  return new Promise((resolve, reject) => {
    let pairingRequested = false;
    const timer = (pairPhone || showQr)
      ? null // linking waits for the human
      : setTimeout(() => reject(new Error('Timed out connecting to WhatsApp')), CONNECT_TIMEOUT_MS);

    const start = async () => {
      const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
      if (!pairPhone && !showQr && !state.creds.registered) {
        reject(new Error('Not linked yet. Run with --login or --pair PHONE first.'));
        return;
      }
      const sock = makeWASocket({
        auth: state,
        version,
        logger,
        browser: Browsers.ubuntu('Chrome'),
        markOnlineOnConnect: false, // keep your phone's notifications working
        syncFullHistory: false,
        shouldSyncHistoryMessage: () => false,
      });
      sock.ev.on('creds.update', saveCreds);

      sock.ev.on('connection.update', async (u) => {
        const { connection, lastDisconnect, qr } = u;

        if (qr && showQr) {
          console.log('\nScan in WhatsApp → Linked devices → Link a device:\n');
          qrcode.generate(qr, { small: true });
        }
        if (qr && pairPhone && !pairingRequested) {
          pairingRequested = true;
          try {
            const code = await sock.requestPairingCode(pairPhone);
            console.log(`\n🔑 Pairing code: ${code.match(/.{1,4}/g).join('-')}`);
            console.log('On your phone: WhatsApp → Linked devices → Link a device → Link with phone number instead.');
            console.log('Waiting for you to enter it...');
          } catch (e) {
            reject(new Error(`Could not get pairing code: ${e.message}`));
          }
        }

        if (connection === 'open') {
          if (timer) clearTimeout(timer);
          resolve(sock);
        } else if (connection === 'close') {
          const code = lastDisconnect?.error?.output?.statusCode;
          if (code === DisconnectReason.restartRequired) {
            start().catch(reject); // normal right after linking
          } else if (code === DisconnectReason.loggedOut) {
            reject(new Error('Logged out from phone. Delete the auth dir and link again.'));
          } else {
            reject(new Error(`Connection closed (${code ?? 'unknown'}): ${lastDisconnect?.error?.message ?? ''}`));
          }
        }
      });
    };
    start().catch(reject);
  });
}

let unacked = 0;

/**
 * Send a message and wait until WhatsApp's server acknowledges it. The status
 * listener is attached before sending, so a receipt that arrives before
 * sendMessage() resolves is not missed.
 */
async function sendAndConfirm(sock, jid, content) {
  const acked = new Set();
  let onAck = () => {};
  const onUpdate = (updates) => {
    for (const { key, update } of updates) {
      if (typeof update.status === 'number' && update.status >= 2) { acked.add(key.id); onAck(); }
    }
  };
  sock.ev.on('messages.update', onUpdate);
  try {
    const msg = await sock.sendMessage(jid, content);
    const ok = acked.has(msg.key.id) || await new Promise((resolve) => {
      const t = setTimeout(() => resolve(false), ACK_TIMEOUT_MS);
      onAck = () => { if (acked.has(msg.key.id)) { clearTimeout(t); resolve(true); } };
    });
    if (!ok) {
      unacked++;
      console.warn('⚠️  No server ack within 30s (message may still arrive).');
    }
    return msg;
  } finally {
    sock.ev.off('messages.update', onUpdate);
  }
}

// ---------- audio helpers ----------

function audioSeconds(file) {
  try {
    const out = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]);
    return Math.round(parseFloat(out.toString()));
  } catch { return undefined; }
}

/** 64-sample waveform (0–100), like WhatsApp's own voice notes. */
function audioWaveform(file, samples = 64) {
  try {
    const pcm = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-ac', '1', '-ar', '8000', '-f', 's16le', '-'],
      { maxBuffer: 512 * 1024 * 1024 });
    const n = pcm.length >> 1;
    if (!n) return undefined;
    const block = Math.max(1, Math.floor(n / samples));
    const vals = [];
    for (let s = 0; s < samples; s++) {
      let sum = 0;
      const end = Math.min(n, (s + 1) * block);
      for (let i = s * block; i < end; i++) sum += Math.abs(pcm.readInt16LE(i * 2));
      vals.push(sum / Math.max(1, end - s * block));
    }
    const max = Math.max(...vals) || 1;
    return new Uint8Array(vals.map((v) => Math.floor((v / max) * 100)));
  } catch { return undefined; }
}

function splitAudio(file) {
  const { dir, name } = path.parse(file);
  const pattern = path.join(dir, `${name}_part_%02d.ogg`);
  // Size parts from the file's real bitrate so each lands under the limit.
  const duration = audioSeconds(file);
  if (!duration) die(`Could not read duration of ${file}`);
  const segment = Math.max(60, Math.floor(duration * TARGET_PART_BYTES / fs.statSync(file).size));
  try {
    execFileSync('ffmpeg', ['-y', '-v', 'error', '-i', file, '-f', 'segment', '-segment_time', String(segment), '-c', 'copy', pattern]);
  } catch (e) {
    die(`ffmpeg split failed: ${e.stderr?.toString() || e.message}`);
  }
  return fs.readdirSync(dir)
    .filter((f) => f.startsWith(`${name}_part_`) && f.endsWith('.ogg'))
    .sort()
    .map((f) => path.join(dir, f));
}

function labelFor(file, title) {
  if (title) return title;
  return path.parse(file).name
    .replace(/^\d+[\s_-]+/, '')
    .replace(/[_-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function decorate(label) {
  return LABEL_PREFIXES.some((p) => label.startsWith(p)) || label.includes('\n') ? label : `📖 ${label}`;
}

async function sendVoiceNote(sock, jid, file, title) {
  const label = labelFor(file, title);

  if (fs.statSync(file).size > MAX_BYTES) {
    console.log(`⚠️  ${path.basename(file)} is over 16 MB, splitting...`);
    const parts = splitAudio(file);
    if (parts.some((p) => fs.statSync(p).size > MAX_BYTES)) {
      parts.forEach((p) => fs.rmSync(p, { force: true }));
      die('Split parts are still over 16 MB; re-encode at a lower bitrate.');
    }
    console.log(`✅ Split into ${parts.length} part(s).`);
    for (const [i, part] of parts.entries()) {
      try {
        await sendVoiceNote(sock, jid, part, `${label} - ഭാഗം ${i + 1}`);
      } finally {
        fs.rmSync(part, { force: true });
      }
    }
    return;
  }

  const text = decorate(label);
  console.log(`Sending label:\n${text}`);
  try {
    await sendAndConfirm(sock, jid, { text });
  } catch (e) {
    console.warn(`⚠️  Label failed: ${e.message}`);
  }

  console.log(`Sending ${path.basename(file)}...`);
  await sendAndConfirm(sock, jid, {
    audio: fs.readFileSync(file),
    mimetype: 'audio/ogg; codecs=opus',
    ptt: true,
    seconds: audioSeconds(file),
    waveform: audioWaveform(file),
  });
  console.log(`✅ Sent as voice note: ${path.basename(file)}`);
}

// ---------- main ----------

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  if (opts.mode === 'help' || (opts.mode === 'send' && !opts.files.length && !opts.text)) {
    console.log(USAGE);
    process.exit(opts.mode === 'help' ? 0 : 1);
  }

  if (opts.mode === 'logout') {
    const sock = await connect();
    await sock.logout();
    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    console.log('✅ Logged out and removed local session.');
    return;
  }

  if (opts.mode === 'groups') {
    const sock = await connect();
    try {
      const groups = Object.values(await sock.groupFetchAllParticipating())
        .sort((a, b) => (a.subject || '').localeCompare(b.subject || ''));
      if (!groups.length) console.log('You are not in any groups.');
      for (const g of groups) {
        const members = g.participants?.length ?? g.size;
        console.log(`${g.id}  ${g.subject || '(no name)'}${members ? `  (${members} members)` : ''}`);
      }
    } finally {
      sock.end(undefined);
    }
    return;
  }

  if (opts.mode === 'login' || opts.mode === 'pair') {
    const sock = await connect({ showQr: opts.mode === 'login', pairPhone: opts.mode === 'pair' ? opts.phone : null });
    console.log(`✅ Linked as ${sock.user?.id}. Session saved to ${AUTH_DIR}`);
    await new Promise((r) => setTimeout(r, 3000)); // let creds flush
    sock.end(undefined);
    return;
  }

  for (const f of opts.files) if (!fs.existsSync(f)) die(`${f} does not exist.`);

  const sock = await connect();
  const jid = toJid(opts.phone);
  try {
    if (opts.text) {
      await sendAndConfirm(sock, jid, { text: opts.text });
      console.log(`✅ Text sent to ${opts.phone}`);
    }
    for (const [i, f] of opts.files.entries()) {
      await sendVoiceNote(sock, jid, f, opts.title);
      if (i < opts.files.length - 1) await new Promise((r) => setTimeout(r, 1000));
    }
    if (opts.files.length) console.log(`\n🎉 All ${opts.files.length} voice note(s) sent to ${opts.phone}!`);
  } finally {
    sock.end(undefined); // close without logging out
  }
}

main().then(() => process.exit(unacked ? EXIT_UNACKED : 0)).catch((e) => die(e.message));
