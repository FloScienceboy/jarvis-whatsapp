/**
 * JARVIS WhatsApp Bot
 * ───────────────────
 * Sendet automatische Trading-Alerts und reagiert auf Befehle.
 *
 * Befehle (im WhatsApp Chat senden):
 *   !hilfe           → Befehlsübersicht
 *   !markt           → Aktueller Risiko-Status + MC Report
 *   !depot           → Portfolio-Wert + Positionen
 *   !signale         → Letzte Trading-Signale
 *   !status          → API Health-Check
 *   !kaufe X AAPL    → Market Buy (X Stück, mit Bestätigung)
 *   !verkaufe X MSFT → Market Sell (X Stück, mit Bestätigung)
 *   !ja              → Bestätigt ausstehende Order
 *   !nein            → Bricht ausstehende Order ab
 *   !jarvis <text>   → Fragt Jarvis AI
 */

require('dotenv').config();
const { Client, LocalAuth, MessageMedia } = require('whatsapp-web.js');
const qrcode   = require('qrcode-terminal');

// ── Config ──────────────────────────────────────────────────────────────────
const API_BASE    = process.env.JARVIS_API_URL || 'http://localhost:8000';
const MY_NUMBER   = process.env.MY_WHATSAPP_NUMBER || '';   // e.g. "4917612345678@c.us"
const ALERT_CHAT  = process.env.ALERT_CHAT_ID || MY_NUMBER; // where to send proactive alerts
const CHECK_INTERVAL_MS = parseInt(process.env.CHECK_INTERVAL_MS || '900000'); // 15 min

// State
let pendingOrder  = null;   // { symbol, qty, side, chatId }
let lastRiskStatus = null;
let lastAlertCount = 0;

// ── WhatsApp Client ──────────────────────────────────────────────────────────
const client = new Client({
  authStrategy: new LocalAuth({ dataPath: './session' }),
  puppeteer: {
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
    ],
  },
});

client.on('qr', (qr) => {
  console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('  JARVIS WhatsApp — QR Code scannen:');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');
  qrcode.generate(qr, { small: true });
  console.log('\n  → WhatsApp öffnen → Einstellungen → Verknüpfte Geräte → Gerät hinzufügen\n');
});

client.on('authenticated', () => {
  console.log('✓ WhatsApp authentifiziert');
});

client.on('ready', () => {
  console.log('🤖 JARVIS WhatsApp Bot ist online!\n');
  if (ALERT_CHAT) {
    sendMsg(ALERT_CHAT, '🤖 *JARVIS Online*\nIch bin jetzt aktiv und überwache dein Portfolio.\nSende `!hilfe` für alle Befehle.');
  }
  // Start proactive monitoring
  startMonitoring();
});

client.on('auth_failure', (msg) => {
  console.error('✗ Auth fehlgeschlagen:', msg);
});

client.on('disconnected', (reason) => {
  console.log('⚠ Verbindung getrennt:', reason);
});

// ── Message Handler ──────────────────────────────────────────────────────────
client.on('message', async (msg) => {
  // Only respond to the owner's number (security)
  if (MY_NUMBER && msg.from !== MY_NUMBER && msg.from !== MY_NUMBER.replace('@c.us', '@s.whatsapp.net')) {
    return;
  }

  const text = msg.body.trim();
  if (!text.startsWith('!')) return;

  const parts   = text.split(/\s+/);
  const cmd     = parts[0].toLowerCase();
  const args    = parts.slice(1);

  console.log(`[CMD] ${msg.from}: ${text}`);

  try {
    switch (cmd) {
      case '!hilfe':
      case '!help':
        await msg.reply(helpText());
        break;

      case '!markt':
      case '!market':
        await msg.reply('⏳ Lade Marktdaten…');
        await handleMarket(msg);
        break;

      case '!depot':
      case '!portfolio':
        await msg.reply('⏳ Lade Portfolio…');
        await handlePortfolio(msg);
        break;

      case '!signale':
      case '!signals':
        await handleSignals(msg);
        break;

      case '!status':
        await handleStatus(msg);
        break;

      case '!kaufe':
      case '!buy': {
        const qty    = parseInt(args[0]);
        const symbol = (args[1] || '').toUpperCase();
        if (!qty || !symbol) { await msg.reply('❌ Format: `!kaufe 5 AAPL`'); break; }
        await handleTradePreview(msg, symbol, qty, 'buy');
        break;
      }

      case '!verkaufe':
      case '!sell': {
        const qty    = parseInt(args[0]);
        const symbol = (args[1] || '').toUpperCase();
        if (!qty || !symbol) { await msg.reply('❌ Format: `!verkaufe 3 MSFT`'); break; }
        await handleTradePreview(msg, symbol, qty, 'sell');
        break;
      }

      case '!ja':
      case '!yes':
        await handleConfirm(msg);
        break;

      case '!nein':
      case '!no':
      case '!abbrechen':
        pendingOrder = null;
        await msg.reply('❌ Order abgebrochen.');
        break;

      case '!jarvis':
      case '!j': {
        const question = args.join(' ');
        if (!question) { await msg.reply('❓ Beispiel: `!jarvis Wie hoch ist mein Risiko?`'); break; }
        await msg.reply('🤔 Jarvis denkt…');
        await handleJarvisChat(msg, question);
        break;
      }

      default:
        await msg.reply(`❓ Unbekannter Befehl. Sende \`!hilfe\` für alle Befehle.`);
    }
  } catch (e) {
    console.error('[ERROR]', e.message);
    await msg.reply('⚠️ Fehler: ' + e.message);
  }
});

// ── Command Handlers ─────────────────────────────────────────────────────────

async function handleMarket(msg) {
  const data = await apiGet('/api/market');
  if (!data) { await msg.reply('❌ API nicht erreichbar.'); return; }

  const risk = data.risk || {};
  const mc   = data.monte_carlo || {};

  const statusEmoji = {
    'GREEN': '🟢', 'YELLOW': '🟡', 'RED': '🔴'
  }[risk.overall_status] || '⚪';

  const alerts = (risk.alerts || []).slice(0, 3);
  const alertText = alerts.length
    ? '\n\n⚠️ *Alerts:*\n' + alerts.map(a => `• ${a}`).join('\n')
    : '\n\n✅ Keine aktiven Alerts';

  const mcText = mc.median_end_value
    ? `\n\n📊 *Monte Carlo (5 Jahre):*\n• Median: $${fmt(mc.median_end_value)}\n• CAGR: ${(mc.expected_cagr * 100).toFixed(1)}%`
    : '';

  await msg.reply(
    `🤖 *JARVIS Marktbericht*\n\n` +
    `${statusEmoji} Risiko-Status: *${risk.overall_status || '?'}*\n` +
    `💼 Portfolio: $${fmt(risk.portfolio_value || 0)}` +
    mcText + alertText
  );
}

async function handlePortfolio(msg) {
  const data = await apiGet('/api/portfolio');
  if (!data) { await msg.reply('❌ Alpaca nicht verbunden.'); return; }

  const a    = data.account;
  const pos  = data.positions || [];
  const pl   = a.day_pl;
  const sign = pl >= 0 ? '+' : '';

  let posText = '';
  if (pos.length > 0) {
    posText = '\n\n📋 *Positionen:*\n' + pos.map(p => {
      const ppl = p.unrealized_pl;
      const pplSign = ppl >= 0 ? '+' : '';
      return `• *${p.symbol}* ${p.qty.toFixed(0)}x @ $${p.current_price.toFixed(2)} (${pplSign}$${Math.abs(ppl).toFixed(0)})`;
    }).join('\n');
  } else {
    posText = '\n\nKeine offenen Positionen.';
  }

  await msg.reply(
    `💼 *JARVIS Portfolio*${a.paper ? ' _(Paper)_' : ''}\n\n` +
    `💰 Wert: *$${fmt(a.portfolio_value)}*\n` +
    `💵 Cash: $${fmt(a.cash)}\n` +
    `📈 Heute: *${sign}$${fmt(Math.abs(pl))}*` +
    posText
  );
}

async function handleSignals(msg) {
  const data = await apiGet('/api/signals');
  if (!data || !data.signals) { await msg.reply('❌ Keine Signaldaten.'); return; }

  const signals = data.signals.slice(0, 8);
  if (signals.length === 0) {
    await msg.reply('📭 Noch keine Signale aufgezeichnet.');
    return;
  }

  const lines = signals.map(s => {
    const side = (s.side || s.action || '').toLowerCase();
    const icon = side === 'buy' ? '🟢' : '🔴';
    const price = s.price ? ` @ $${(+s.price).toFixed(2)}` : '';
    return `${icon} *${s.symbol}* ${side.toUpperCase()}${price}`;
  });

  await msg.reply(`📊 *Letzte Signale* (${data.total || signals.length} gesamt)\n\n` + lines.join('\n'));
}

async function handleStatus(msg) {
  const data = await apiGet('/health');
  if (!data) {
    await msg.reply('❌ API offline / nicht erreichbar!');
    return;
  }
  const alpaca = data.alpaca_key_set ? '✅' : '❌';
  await msg.reply(
    `🤖 *JARVIS Status*\n\n` +
    `🟢 API: Online\n` +
    `${alpaca} Alpaca: ${data.alpaca_key_set ? 'Verbunden' : 'KEIN KEY'}\n` +
    `🕐 Server-Zeit: ${new Date(data.time).toLocaleString('de-DE')}\n` +
    `📦 Version: ${data.version}`
  );
}

async function handleTradePreview(msg, symbol, qty, side) {
  const data = await apiPost('/api/trade', { symbol, qty, side, confirmed: false });
  if (!data || !data.preview) {
    await msg.reply('❌ Preisabfrage fehlgeschlagen.');
    return;
  }

  const sideDE = side === 'buy' ? 'KAUFEN' : 'VERKAUFEN';
  const modeTag = data.paper ? '_(Paper Trading)_' : '_⚠️ LIVE Trading!_';

  pendingOrder = { symbol, qty, side, chatId: msg.from };

  await msg.reply(
    `🔔 *Order-Vorschau* ${modeTag}\n\n` +
    `${side === 'buy' ? '🟢' : '🔴'} *${sideDE}: ${qty} ${symbol}*\n` +
    `💲 Kurs ca.: $${(+data.est_price).toFixed(2)}\n` +
    `💰 Gesamt ca.: $${fmt(data.est_total)}\n\n` +
    `Antworte mit \`!ja\` zum Bestätigen oder \`!nein\` zum Abbrechen.\n` +
    `⏱ Läuft in 60 Sekunden ab.`
  );

  // Auto-expire after 60 sec
  setTimeout(() => {
    if (pendingOrder && pendingOrder.chatId === msg.from) {
      pendingOrder = null;
      sendMsg(msg.from, '⏱ Order-Bestätigung abgelaufen.');
    }
  }, 60000);
}

async function handleConfirm(msg) {
  if (!pendingOrder || pendingOrder.chatId !== msg.from) {
    await msg.reply('❌ Keine ausstehende Order.');
    return;
  }

  const o = pendingOrder;
  pendingOrder = null;

  await msg.reply('⏳ Führe Order aus…');

  const data = await apiPost('/api/trade', {
    symbol: o.symbol, qty: o.qty, side: o.side, confirmed: true
  });

  if (!data || !data.success) {
    await msg.reply('❌ Order fehlgeschlagen: ' + (data?.detail || 'Unbekannter Fehler'));
    return;
  }

  const sideDE = o.side === 'buy' ? 'GEKAUFT' : 'VERKAUFT';
  await msg.reply(
    `✅ *Order ausgeführt!*\n\n` +
    `${o.side === 'buy' ? '🟢' : '🔴'} ${sideDE}: ${data.qty} ${data.symbol}\n` +
    `📋 Order-ID: ${data.order_id.slice(0, 8)}…\n` +
    `📊 Status: ${data.status}`
  );
}

async function handleJarvisChat(msg, question) {
  const data = await apiPost('/api/chat', { message: question, lang: 'de' });
  if (!data || !data.reply) {
    await msg.reply('❌ Jarvis KI nicht erreichbar.');
    return;
  }
  await msg.reply(`🤖 *Jarvis:*\n\n${data.reply}`);
}

// ── Proactive Monitoring ──────────────────────────────────────────────────────
function startMonitoring() {
  if (!ALERT_CHAT) {
    console.log('ℹ MY_WHATSAPP_NUMBER nicht gesetzt — keine proaktiven Alerts.');
    return;
  }

  console.log(`📡 Portfolio-Monitoring alle ${CHECK_INTERVAL_MS / 60000} Minuten`);

  const check = async () => {
    try {
      const data = await apiGet('/api/market');
      if (!data || !data.risk) return;

      const risk      = data.risk;
      const status    = risk.overall_status || 'UNKNOWN';
      const alertCount = (risk.alerts || []).length;

      // Risk-Status-Wechsel
      if (lastRiskStatus !== null && lastRiskStatus !== status) {
        const emoji = { GREEN: '🟢', YELLOW: '🟡', RED: '🔴' }[status] || '⚪';
        const msg = status === 'RED'
          ? `🚨 *ALARM — Portfolio-Risiko ROT!*\n\n${(risk.alerts || []).slice(0, 3).join('\n')}\n\nSende \`!markt\` für Details.`
          : `${emoji} *Risiko-Status: ${status}*\nVorher: ${lastRiskStatus}`;
        sendMsg(ALERT_CHAT, msg);
      }

      // Neue Alerts aufgetaucht
      if (lastRiskStatus !== null && alertCount > lastAlertCount && alertCount > 0) {
        const newAlerts = (risk.alerts || []).slice(0, 3);
        sendMsg(ALERT_CHAT,
          `⚠️ *Neue Portfolio-Alerts (${alertCount})*\n\n` +
          newAlerts.map(a => `• ${a}`).join('\n') +
          '\n\nSende `!depot` für Details.'
        );
      }

      lastRiskStatus = status;
      lastAlertCount = alertCount;
    } catch (e) {
      // silent — no spam on connection errors
    }
  };

  // Run immediately on start, then on interval
  setTimeout(check, 5000);
  setInterval(check, CHECK_INTERVAL_MS);
}

// ── API Helpers ───────────────────────────────────────────────────────────────
async function apiGet(path) {
  try {
    const { default: fetch } = await import('node-fetch');
    const r = await fetch(API_BASE + path, { timeout: 10000 });
    if (!r.ok) return null;
    return await r.json();
  } catch (e) {
    console.error('[API GET]', path, e.message);
    return null;
  }
}

async function apiPost(path, body) {
  try {
    const { default: fetch } = await import('node-fetch');
    const r = await fetch(API_BASE + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      timeout: 15000,
    });
    if (!r.ok) {
      const err = await r.json().catch(() => ({}));
      return err;
    }
    return await r.json();
  } catch (e) {
    console.error('[API POST]', path, e.message);
    return null;
  }
}

async function sendMsg(chatId, text) {
  try {
    await client.sendMessage(chatId, text);
  } catch (e) {
    console.error('[SEND MSG]', e.message);
  }
}

// ── Help Text ─────────────────────────────────────────────────────────────────
function helpText() {
  return `🤖 *JARVIS Bot — Befehle*

📊 *Markt & Portfolio*
\`!markt\` — Risiko-Status + Monte Carlo
\`!depot\` — Portfolio-Wert + Positionen
\`!signale\` — Letzte Trading-Signale
\`!status\` — API Health-Check

📈 *Trading* _(Paper Mode)_
\`!kaufe 5 AAPL\` — 5 Aktien kaufen
\`!verkaufe 3 MSFT\` — 3 Aktien verkaufen
\`!ja\` — Order bestätigen
\`!nein\` — Order abbrechen

🧠 *KI Assistent*
\`!jarvis Wie ist mein Risiko?\` — Jarvis fragen

❓ *Hilfe*
\`!hilfe\` — Diese Übersicht`;
}

// ── Format helper ─────────────────────────────────────────────────────────────
function fmt(n) {
  if (!n && n !== 0) return '—';
  return (+n).toLocaleString('de-DE', { maximumFractionDigits: 0 });
}

// ── Start ─────────────────────────────────────────────────────────────────────
console.log('🚀 JARVIS WhatsApp Bot startet…');
console.log(`   API: ${API_BASE}`);
client.initialize();
