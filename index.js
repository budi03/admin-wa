import 'dotenv/config';
import crypto from 'crypto';
import express from 'express';
import WebSocket from 'ws';
import * as baileys from 'baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';

const makeWASocket =
  baileys.default?.default || baileys.default || baileys.makeWASocket;
const {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
} = baileys;

const DISCORD_USER_TOKEN = process.env.DISCORD_USER_TOKEN;
const WA_TARGET_JID = `${process.env.WA_TARGET_NUMBER}@s.whatsapp.net`;
// Nomor akun WhatsApp yang akan ditautkan (format internasional, tanpa + atau spasi).
// Bila tidak diisi, WA_TARGET_NUMBER dipakai sebagai fallback.
const WA_PAIRING_NUMBER = (process.env.WA_PAIRING_NUMBER || process.env.WA_TARGET_NUMBER || '')
  .replace(/\D/g, '');
const FILTER_USER_ID = process.env.FILTER_USER_ID || '';
const parseChannelIds = (value = '') =>
  value
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);

const ITEMKU_CHAT_CHANNEL_IDS = parseChannelIds(process.env.ITEMKU_CHAT_CHANNEL_ID);
const ITEMKU_ORDER_CHANNEL_IDS = parseChannelIds(process.env.ITEMKU_ORDER_CHANNEL_ID);

const PORT = process.env.PORT || 3000;
const ITEMKU_API_KEY = process.env.ITEMKU_API_KEY || '';
const ITEMKU_SECRET_KEY = process.env.ITEMKU_SECRET_KEY || '';

if (!DISCORD_USER_TOKEN || !process.env.WA_TARGET_NUMBER) {
  console.error('[ERROR] DISCORD_USER_TOKEN atau WA_TARGET_NUMBER belum diisi di .env');
  process.exit(1);
}

let waSock = null;
let isWaConnected = false;
let pairingCodeRequested = false;

async function showPairingCode() {
  if (pairingCodeRequested || !waSock || !WA_PAIRING_NUMBER) return;

  pairingCodeRequested = true;
  try {
    const code = await waSock.requestPairingCode(WA_PAIRING_NUMBER);
    const formattedCode = code?.match(/.{1,4}/g)?.join('-') || code;
    console.log(`\n[WA] Pairing code untuk +${WA_PAIRING_NUMBER}: ${formattedCode}`);
    console.log('[WA] WhatsApp > Perangkat tertaut > Tautkan perangkat > Tautkan dengan nomor telepon.');
  } catch (err) {
    pairingCodeRequested = false;
    throw err;
  }
}

// Menyimpan relasi ID pesan WA -> ID Channel DM Discord untuk fitur balas (reply)
const messageMap = new Map();

// ==========================================
// 1. INISIALISASI WHATSAPP (olivea777/baileys)
// ==========================================
async function startWhatsApp() {
  pairingCodeRequested = false;
  const { state, saveCreds } = await useMultiFileAuthState('./auth_info_baileys');
  const { version } = await fetchLatestBaileysVersion();

  waSock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: 'silent' }),
    browser: ['Discord & Itemku Forwarder', 'Chrome', '1.0.0'],
  });

  waSock.ev.on('creds.update', saveCreds);

  waSock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      console.log('\n[WA] Scan QR Code di bawah ini menggunakan WhatsApp:');
      qrcode.generate(qr, { small: true });

      // QR dan kode ditampilkan bersamaan agar login tetap praktis dari log VPS.
      if (WA_PAIRING_NUMBER) {
        showPairingCode().catch((err) => {
          console.error('[WA] Gagal membuat pairing code:', err.message);
        });
      }
    }

    if (connection === 'close') {
      isWaConnected = false;
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

      console.log(`[WA] Koneksi terputus (Status: ${statusCode}). Reconnect: ${shouldReconnect}`);
      if (shouldReconnect) {
        setTimeout(startWhatsApp, 3000);
      } else {
        console.log('[WA] Sesi logout. Hapus folder auth_info_baileys lalu jalankan ulang.');
      }
    } else if (connection === 'open') {
      isWaConnected = true;
      console.log('[WA] Berhasil terhubung ke WhatsApp!');
    }
  });

  // Listener balas pesan dari WhatsApp -> DM Discord
  waSock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const msg of messages) {
      if (!msg.message) continue;

      const contextInfo = msg.message?.extendedTextMessage?.contextInfo;
      const quotedStanzaId = contextInfo?.stanzaId;

      if (quotedStanzaId && messageMap.has(quotedStanzaId)) {
        const replyText =
          msg.message?.extendedTextMessage?.text ||
          msg.message?.conversation ||
          '';

        if (!replyText.trim()) continue;

        const discordChannelId = messageMap.get(quotedStanzaId);

        try {
          const res = await fetch(
            `https://discord.com/api/v9/channels/${discordChannelId}/messages`,
            {
              method: 'POST',
              headers: {
                Authorization: DISCORD_USER_TOKEN,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({ content: replyText }),
            }
          );

          if (!res.ok) {
            throw new Error(`HTTP ${res.status} - ${await res.text()}`);
          }

          console.log(`[REPLY] Balasan terkirim ke DM Discord: ${replyText}`);
        } catch (err) {
          console.error('[REPLY ERROR] Gagal mengirim balasan ke Discord:', err.message);
        }
      }
    }
  });
}

function formatDiscordTextForWa(text) {
  return text
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '$1: $2')
    .replace(/\*\*([^*]+)\*\*/g, '*$1*')
    .trim();
}

function extractDiscordMessageBody(d) {
  const parts = [];

  if (d.content && d.content.trim()) {
    parts.push(formatDiscordTextForWa(d.content));
  }

  for (const embed of d.embeds || []) {
    const embedLines = [];
    if (embed.title) embedLines.push(`*${embed.title}*`);
    if (embed.description) embedLines.push(formatDiscordTextForWa(embed.description));
    for (const field of embed.fields || []) {
      embedLines.push(`*${field.name}:* ${formatDiscordTextForWa(field.value || '')}`);
    }
    if (embed.footer?.text) embedLines.push(`_${embed.footer.text}_`);
    if (embedLines.length > 0) {
      parts.push(embedLines.join('\n'));
    }
  }

  return parts.join('\n\n').trim() || '(Tidak ada teks)';
}

// ==========================================
// 2. INISIALISASI DISCORD USER GATEWAY (WS)
// ==========================================
function startDiscordGateway() {
  const gatewayUrl = 'wss://gateway.discord.gg/?v=9&encoding=json';
  const ws = new WebSocket(gatewayUrl);

  let heartbeatInterval = null;
  let lastSequence = null;
  let selfUserId = null;

  ws.on('open', () => {
    console.log('[DISCORD] Terhubung ke Discord Gateway...');
  });

  ws.on('message', async (rawData) => {
    const payload = JSON.parse(rawData.toString());
    const { op, t, d, s } = payload;

    if (s !== null && s !== undefined) {
      lastSequence = s;
    }

    if (op === 10) {
      const interval = d.heartbeat_interval;

      heartbeatInterval = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ op: 1, d: lastSequence }));
        }
      }, interval);

      ws.send(
        JSON.stringify({
          op: 2,
          d: {
            token: DISCORD_USER_TOKEN,
            capabilities: 16381,
            properties: {
              os: 'Windows',
              browser: 'Chrome',
              device: '',
            },
          },
        })
      );
    }

    if (t === 'READY') {
      selfUserId = d.user.id;
      console.log(`[DISCORD] Login akun pribadi sebagai ${d.user.username} (${selfUserId})`);
    }

    if (t === 'MESSAGE_CREATE') {
      if (d.author?.id === selfUserId) return;

      const channelId = d.channel_id;
      const isItemkuChatChannel = ITEMKU_CHAT_CHANNEL_IDS.includes(channelId);
      const isItemkuOrderChannel = ITEMKU_ORDER_CHANNEL_IDS.includes(channelId);
      const isItemkuChannel = isItemkuChatChannel || isItemkuOrderChannel;

      if (d.guild_id && !isItemkuChannel) return;
      if (!d.guild_id && FILTER_USER_ID && d.author?.id !== FILTER_USER_ID) return;

      const senderName = d.author?.global_name
        ? `${d.author.global_name} (@${d.author.username})`
        : d.author?.username || 'Unknown';
      const senderId = d.author?.id || '-';
      const attachmentUrls = (d.attachments || []).map((att) => att.url);

      let formattedMessage;
      if (isItemkuChannel) {
        const body = extractDiscordMessageBody(d);
        const header = isItemkuOrderChannel
          ? '🛒 *Pesanan itemku (Discord)*'
          : '💬 *Chat Pelanggan itemku (Discord)*';
        const logTag = isItemkuOrderChannel
          ? '[ITEMKU ORDER DISCORD]'
          : '[ITEMKU CHAT DISCORD]';

        formattedMessage =
          `${header}\n` +
          `🤖 *Webhook:* ${senderName}\n\n` +
          `${body}`;
        console.log(`${logTag} Dari ${senderName}: ${body}`);
      } else {
        const content = d.content || '(Tidak ada teks)';
        formattedMessage =
          `📩 *DM Discord Masuk*\n` +
          `👤 *Dari:* ${senderName}\n` +
          `🆔 *ID:* \`${senderId}\`\n\n` +
          `💬 *Pesan:*\n${content}`;
        console.log(`[DM MASUK] Dari ${senderName}: ${content}`);
      }

      if (attachmentUrls.length > 0) {
        formattedMessage += `\n\n📎 *Lampiran:*\n${attachmentUrls.join('\n')}`;
      }

      if (!isWaConnected || !waSock) {
        console.warn('[WA] Pesan tidak terkirim karena WhatsApp belum terhubung.');
        return;
      }

      try {
        const sentMsg = await waSock.sendMessage(WA_TARGET_JID, {
          text: formattedMessage,
        });

        if (!isItemkuChannel && sentMsg?.key?.id) {
          messageMap.set(sentMsg.key.id, channelId);
        }

        console.log(
          isItemkuOrderChannel
            ? `[FORWARD] Pesanan itemku Discord diteruskan ke WhatsApp`
            : isItemkuChatChannel
              ? `[FORWARD] Chat itemku Discord diteruskan ke WhatsApp`
              : `[FORWARD] DM Discord diteruskan ke WhatsApp`
        );
      } catch (err) {
        console.error('[FORWARD ERROR] Gagal mengirim pesan ke WhatsApp:', err.message);
      }
    }
  });

  ws.on('close', (code) => {
    clearInterval(heartbeatInterval);
    console.log(`[DISCORD] Koneksi Gateway terputus (Code: ${code}). Reconnect dalam 5 detik...`);
    if (code !== 4004) {
      setTimeout(startDiscordGateway, 5000);
    } else {
      console.error('[DISCORD ERROR] Token tidak valid (Code 4004). Periksa DISCORD_USER_TOKEN di .env');
    }
  });

  ws.on('error', (err) => {
    console.error('[DISCORD WS ERROR]', err.message);
  });
}

// ==========================================
// 3. WEBHOOK SERVER ITEMKU (EXPRESS)
// ==========================================
function formatItemkuPayload(payload) {
  const eventName = payload.event || payload.type || 'Notifikasi Baru';
  const data = payload.data || payload;

  const orderNumber = data.order_number || data.order_id || data.invoice || null;
  const productName = data.product_name || data.item_name || data.title || null;
  const buyerName = data.buyer_name || data.username || data.customer_name || null;
  const quantity = data.quantity || data.qty || null;
  const totalPrice = data.total_price || data.price || data.amount || null;
  const status = data.status || data.order_status || null;
  const note =
    data.note ||
    data.buyer_note ||
    data.required_information ||
    data.description ||
    null;

  let text = `🛒 *Webhook itemku (${eventName})*\n`;

  if (orderNumber) text += `🧾 *No. Order:* \`${orderNumber}\`\n`;
  if (productName) text += `📦 *Produk:* ${productName}\n`;
  if (quantity) text += `🔢 *Jumlah:* ${quantity}\n`;
  if (totalPrice) text += `💰 *Nominal:* Rp ${Number(totalPrice).toLocaleString('id-ID')}\n`;
  if (buyerName) text += `👤 *Pembeli:* ${buyerName}\n`;
  if (status) text += `📌 *Status:* ${status}\n`;
  if (note) {
    const formattedNote = typeof note === 'object' ? JSON.stringify(note, null, 2) : note;
    text += `\n📝 *Catatan / Data Akun:*\n${formattedNote}\n`;
  }

  // Jika struktur payload dari itemku berbeda/custom, lampirkan ringkasan JSON-nya
  if (!orderNumber && !productName && !note) {
    text += `\n📄 *Detail Data:*\n\`\`\`${JSON.stringify(data, null, 2)}\`\`\``;
  }

  return text.trim();
}

function startWebhookServer() {
  const app = express();

  // Simpan rawBody untuk keperluan verifikasi HMAC-SHA256
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        req.rawBody = buf;
      },
    })
  );

  // Health check endpoint
  app.get('/', (_req, res) => {
    res.json({
      status: 'ok',
      whatsapp_connected: isWaConnected,
      webhook_endpoint: '/webhook/itemku',
    });
  });

  // Endpoint penerima webhook itemku
  app.post('/webhook/itemku', async (req, res) => {
    console.log('\n[ITEMKU WEBHOOK] Request masuk!');
    console.log('[ITEMKU HEADERS]', JSON.stringify(req.headers));
    console.log('[ITEMKU BODY]', JSON.stringify(req.body));

    // Verifikasi Signature jika itemku mengirimkan header signature
    const incomingSignature =
      req.headers['x-itemku-signature'] ||
      req.headers['x-signature'] ||
      req.headers['signature'];

    if (incomingSignature && ITEMKU_SECRET_KEY && req.rawBody) {
      const expectedSignature = crypto
        .createHmac('sha256', ITEMKU_SECRET_KEY)
        .update(req.rawBody)
        .digest('hex');

      if (incomingSignature !== expectedSignature) {
        console.warn('[ITEMKU] Signature tidak cocok! Request ditolak.');
        return res.status(401).json({ success: false, message: 'Invalid signature' });
      }
    }

    // Verifikasi API Key jika dikirim via header
    const incomingApiKey = req.headers['x-api-key'] || req.headers['authorization'];
    if (incomingApiKey && ITEMKU_API_KEY) {
      const cleanKey = incomingApiKey.replace(/^Bearer\s+/i, '').trim();
      if (cleanKey !== ITEMKU_API_KEY) {
        console.warn('[ITEMKU] API Key tidak cocok! Request ditolak.');
        return res.status(401).json({ success: false, message: 'Invalid API key' });
      }
    }

    const waText = formatItemkuPayload(req.body || {});

    if (isWaConnected && waSock) {
      try {
        await waSock.sendMessage(WA_TARGET_JID, { text: waText });
        console.log('[ITEMKU] Notifikasi berhasil diteruskan ke WhatsApp.');
      } catch (err) {
        console.error('[ITEMKU WA ERROR] Gagal mengirim ke WhatsApp:', err.message);
      }
    } else {
      console.warn('[ITEMKU] WhatsApp belum terhubung, pesan gagal diteruskan.');
    }

    // Selalu balas 200 OK agar server itemku tidak menganggap webhook gagal/timeout
    return res.status(200).json({ success: true, message: 'Webhook received' });
  });

  app.listen(PORT, () => {
    console.log(`[SERVER] Webhook server aktif di http://localhost:${PORT}/webhook/itemku`);
  });
}

// ==========================================
// 4. JALANKAN SEMUA SERVICE
// ==========================================
async function init() {
  startWebhookServer();
  await startWhatsApp();
  startDiscordGateway();
}

init().catch((err) => {
  console.error('[FATAL ERROR]', err);
});