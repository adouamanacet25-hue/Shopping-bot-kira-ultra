'use strict';
// ============================================================
// server.js — point d'entrée : Express + anti-sommeil (ping 5 min)
//             + bot Telegraf (/start, force join, /shop, /sell via shop.js)
// ============================================================
require('dotenv').config();
const express = require('express');
const axios = require('axios');
const { Telegraf } = require('telegraf');
const shop = require('./shop');
const { btn } = shop;

// ---------- Configuration ----------
const BOT_TOKEN = process.env.BOT_TOKEN;
if (!BOT_TOKEN) {
  console.error('❌ BOT_TOKEN manquant (variable d’environnement).');
  process.exit(1);
}
const PORT = process.env.PORT || 3000;

const cfg = {
  ADMIN_ID: process.env.ADMIN_ID || '',
  ADMIN_CODE: process.env.ADMIN_CODE || 'Mana2011@', // à surcharger dans Render
  SUPPORT: 'KIRA_SUPPORT_HUB',
  CHANNEL_LINK: 'https://t.me/+mQ3aQpCsEqI0YmY0',
  // IDs numériques (-100…) : le bot doit être ADMIN de ces chats pour vérifier les membres / poster
  CHANNEL_ID: process.env.CHANNEL_ID || '',
  GROUP1_ID: process.env.GROUP1_ID || '',
  GROUP2_ID: process.env.GROUP2_ID || '',
  EXTRA_CHANNEL_IDS: (process.env.EXTRA_CHANNEL_IDS || '').split(',').map((s) => s.trim()).filter(Boolean),
};

const BRAND = '𝘀𝗵𝗼𝗽𝗽𝗶𝗻𝗴 𝗸𝗶𝗿𝗮 𝗵𝘂𝗯';
const WELCOME_IMG = 'https://i.ibb.co/rKsyctSh/DF38-B949-DD7E-469B-918D-F943A7CB9566.jpg';
const LINKS = {
  channelTg: 'https://t.me/+mQ3aQpCsEqI0YmY0',
  group1: 'https://t.me/+2JDC_Be4_ww1N2Vk',
  group2: 'https://t.me/+Z-P_xjUgJjU0MjM0',
  channelWa: 'https://whatsapp.com/channel/0029Vb7WJzp84OmBD0fEEJ2X',
  groupWa: 'https://chat.whatsapp.com/IP0nFB79rMDF0nvFSMXtDR',
};

// ============================================================
// EXPRESS + ANTI-SOMMEIL (Render free)
// ============================================================
const app = express();
app.get('/', (_req, res) => res.status(200).send(`${BRAND} — en ligne ✅`));
app.get('/health', (_req, res) => res.status(200).json({ status: 'ok', uptime: Math.round(process.uptime()) }));
const server = app.listen(PORT, () => console.log(`[express] port ${PORT}`));

// Le bot se ping lui-même toutes les 5 minutes pour que Render ne l'endorme pas
const SELF_URL = process.env.RENDER_URL || process.env.RENDER_EXTERNAL_URL || `http://127.0.0.1:${PORT}`;
const PING_EVERY_MS = 5 * 60 * 1000;
setInterval(() => {
  axios
    .get(`${SELF_URL}/health`, { timeout: 15000 })
    .then(() => console.log('[ping] ok'))
    .catch((e) => console.warn('[ping] échec :', e.message));
}, PING_EVERY_MS);

// ============================================================
// BOT TELEGRAM
// ============================================================
const bot = new Telegraf(BOT_TOKEN);
shop.initShop(bot, cfg); // /sell, paiement Stars, livraison, publications auto

const pendingBuy = new Map(); // userId -> id produit (lien d'achat reçu avant la validation)

// Vérifie l'appartenance aux chats Telegram (WhatsApp n'est pas vérifiable : accepté par défaut)
async function missingChats(ctx) {
  const checks = [
    ['Chaîne Telegram', cfg.CHANNEL_ID],
    ['Groupe Telegram 1', cfg.GROUP1_ID],
    ['Groupe Telegram 2', cfg.GROUP2_ID],
  ].filter(([, id]) => id);

  const missing = [];
  for (const [label, id] of checks) {
    try {
      const m = await ctx.telegram.getChatMember(id, ctx.from.id);
      const ok = ['creator', 'administrator', 'member'].includes(m.status) || (m.status === 'restricted' && m.is_member);
      if (!ok) missing.push(label);
    } catch (e) {
      // Bot non admin du chat ou ID invalide : on ne bloque pas l'utilisateur, on log
      console.error(`[force-join] ${label} :`, e.message);
    }
  }
  return missing;
}

async function sendGate(ctx) {
  const caption =
`════════════════════════════════════
   ✦  WELCOME IN BOT SHOPPING 🛍 ✦
════════════════════════════════════

🔒 RESTRICTED ACCESS

⚠️ Pour utiliser ce bot, tu dois rejoindre :

  • CHANNEL TÉLÉGRAM
  • GROUPE TÉLÉGRAM 1
  • GROUPE TÉLÉGRAM 2
  • CHANNEL WHATSAPP
  • GROUPE WHATSAPP

NB : Rejoins-les puis clique sur « Valider ✅ »
(les canaux WhatsApp ne sont pas vérifiables)

──────────────────────────────────────`;
  return ctx.replyWithPhoto(WELCOME_IMG, {
    caption,
    reply_markup: {
      inline_keyboard: [
        [btn('📢 Suivre la chaîne Telegram', 'primary', { url: LINKS.channelTg })],
        [btn('1️⃣ Rejoindre le groupe 1', 'primary', { url: LINKS.group1 })],
        [btn('2️⃣ Rejoindre le groupe 2', 'primary', { url: LINKS.group2 })],
        [btn('📢 Suivre la chaîne WhatsApp', 'primary', { url: LINKS.channelWa })],
        [btn('🌐 Rejoindre le groupe WhatsApp', 'primary', { url: LINKS.groupWa })],
        [btn('Valider ✅', 'success', { callback_data: 'check_join' })],
      ],
    },
  });
}

async function sendMenu(ctx) {
  return ctx.reply(
    `✅ ACCÈS VALIDÉ\n\nBienvenue sur ${BRAND} 🛍\n\n/shop — voir le catalogue\n/sell — publier une annonce (admin)`,
    {
      reply_markup: {
        inline_keyboard: [
          [btn('🛍 Boutique', 'success', { callback_data: 'menu_shop' }), btn('🛠 Vendre', 'primary', { callback_data: 'menu_sell' })],
          [btn('𝗦𝗨𝗣𝗣𝗢𝗥𝗧 🔧', 'primary', { url: `https://t.me/${cfg.SUPPORT}` })],
          [btn('𝗖𝗛𝗔𝗡𝗡𝗘𝗟 ⭐️', 'success', { url: cfg.CHANNEL_LINK })],
        ],
      },
    }
  );
}

bot.start(async (ctx) => {
  if (ctx.chat.type !== 'private') return;
  const m = /^buy_(\d+)$/.exec(ctx.startPayload || '');
  if (m) pendingBuy.set(ctx.from.id, m[1]);

  if (!shop.isVerified(ctx.from.id)) return sendGate(ctx);

  if (m) {
    pendingBuy.delete(ctx.from.id);
    return shop.showProduct(ctx, m[1]);
  }
  return sendMenu(ctx);
});

bot.action('check_join', async (ctx) => {
  const missing = await missingChats(ctx);
  if (missing.length) {
    return ctx.answerCbQuery(`❌ Rejoins d’abord : ${missing.join(', ')}`, { show_alert: true });
  }
  shop.markVerified(ctx.from.id);
  await ctx.answerCbQuery('Accès validé ✅');
  await sendMenu(ctx);
  const pending = pendingBuy.get(ctx.from.id);
  if (pending) {
    pendingBuy.delete(ctx.from.id);
    await shop.showProduct(ctx, pending);
  }
});

bot.command('shop', async (ctx) => {
  if (ctx.chat.type !== 'private') {
    const me = await ctx.telegram.getMe();
    return ctx.reply('🛍 Ouvre la boutique en privé :', {
      reply_markup: { inline_keyboard: [[btn('Ouvrir la boutique', 'success', { url: `https://t.me/${me.username}?start=shop` })]] },
    });
  }
  if (!shop.isVerified(ctx.from.id)) return sendGate(ctx);
  return shop.sendShop(ctx, 1);
});

bot.action('menu_shop', async (ctx) => {
  await ctx.answerCbQuery();
  if (!shop.isVerified(ctx.from.id)) return sendGate(ctx);
  return shop.sendShop(ctx, 1);
});

bot.action('menu_sell', async (ctx) => {
  await ctx.answerCbQuery();
  return shop.startSell(ctx);
});

bot.catch((err, ctx) => console.error(`[bot] erreur (${ctx.updateType}) :`, err.message));

bot
  .launch({
    dropPendingUpdates: true,
    allowedUpdates: ['message', 'callback_query', 'pre_checkout_query', 'my_chat_member'],
  })
  .catch((e) => {
    console.error('❌ Lancement du bot impossible :', e.message);
    process.exit(1);
  });
console.log(`[bot] ${BRAND} démarré`);

// ---------- Arrêt propre (Render envoie SIGTERM) ----------
function stop(signal) {
  try { bot.stop(signal); } catch (_) {}
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000);
}
process.once('SIGINT', () => stop('SIGINT'));
process.once('SIGTERM', () => stop('SIGTERM'));
