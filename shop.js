'use strict';
// ============================================================
// shop.js — boutique : catalogue, /sell (wizard admin), paiement Stars,
//           livraison auto en DM, publications automatiques
// ============================================================
const fs = require('fs');
const path = require('path');

const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const BRAND = '𝘀𝗵𝗼𝗽𝗽𝗶𝗻𝗴 𝗸𝗶𝗿𝗮 𝗵𝘂𝗯';
const LINE = '──────────────────────────────────────';

const PAGE_SIZE = 10;                          // annonces par page dans /shop
const MAX_REPOST = 5;                          // annonces republiées à chaque cycle de 10 h
const REPOST_EVERY_MS = 10 * 60 * 60 * 1000;   // canal(aux) : toutes les 10 h
const CROSSPOST_EVERY_MS = 2 * 60 * 60 * 1000; // groupes : toutes les 2 h
const SESSION_TTL_MS = 30 * 60 * 1000;
const LOCK_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 3;

let cfg = {};
let botUsername = null;
let rotation = 0;
let db = { products: [], purchases: [], verified: [], groups: [], nextId: 1 };

const sessions = new Map(); // userId -> { step, data, ts }
const attempts = new Map(); // userId -> nb d'essais ratés
const locks = new Map();    // userId -> timestamp de fin de blocage

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- Boutons colorés (Bot API 9.4 : primary = bleu, success = vert, danger = rouge) ----------
function btn(text, style, extra) {
  return { text, ...extra, style };
}

// ---------- Stockage JSON ----------
function loadDb() {
  try {
    if (fs.existsSync(DATA_FILE)) db = { ...db, ...JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) };
  } catch (e) {
    console.error('[db] lecture impossible :', e.message);
  }
}
function saveDb() {
  try {
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, DATA_FILE);
  } catch (e) {
    console.error('[db] écriture impossible :', e.message);
  }
}

const isVerified = (id) => db.verified.includes(id);
function markVerified(id) {
  if (!db.verified.includes(id)) {
    db.verified.push(id);
    saveDb();
  }
}
const isAdmin = (id) => !cfg.ADMIN_ID || String(id) === String(cfg.ADMIN_ID);
const findProduct = (id) => db.products.find((p) => p.id === Number(id));

// ---------- Rendu d'une annonce ----------
function priceText(p) {
  return p.currency === 'stars' ? `${p.amount} ⭐️` : `${p.amount} ${p.currency} 💴`;
}
function captionOf(p) {
  return `${LINE}\n🛍 ${BRAND} 🥂\n* 𝗡𝗢𝗠 : ${p.name}\n* 𝗣𝗥𝗜𝗫 : ${priceText(p)}\n${LINE}`;
}
const supportUrl = () => `https://t.me/${cfg.SUPPORT}`;

function buttonsDm(p) {
  return [
    [btn('𝗣𝗔𝗬𝗘𝗥 💎', 'primary', { callback_data: `pay_${p.id}` }), btn('𝗦𝗨𝗣𝗣𝗢𝗥𝗧 🔧', 'primary', { url: supportUrl() })],
    [btn('𝗖𝗛𝗔𝗡𝗡𝗘𝗟 ⭐️', 'success', { url: cfg.CHANNEL_LINK })],
  ];
}
function buttonsPublic(p) {
  return [
    [btn('𝗣𝗔𝗬𝗘𝗥 💎', 'primary', { url: `https://t.me/${botUsername}?start=buy_${p.id}` }), btn('𝗦𝗨𝗣𝗣𝗢𝗥𝗧 🔧', 'primary', { url: supportUrl() })],
    [btn('𝗖𝗛𝗔𝗡𝗡𝗘𝗟 ⭐️', 'success', { url: cfg.CHANNEL_LINK })],
  ];
}
function buttonsPay(p) {
  return [
    [btn('𝗦𝗧𝗔𝗥𝗦 ⭐️', 'primary', { callback_data: `stars_${p.id}` }), btn('𝗧𝗔𝗣 𝗧𝗔𝗣 𝗦𝗘𝗡𝗗 💵', 'success', { url: supportUrl() })],
    [btn('𝗥𝗘𝗧𝗢𝗨𝗥 ⬅️', 'danger', { callback_data: `back_${p.id}` })],
  ];
}

async function ensureUsername(telegram) {
  if (!botUsername) botUsername = (await telegram.getMe()).username;
  return botUsername;
}

// mode 'dm' = boutons callback ; mode 'public' = canal/groupe (le bouton PAYER ouvre le bot en privé)
async function sendProduct(telegram, chatId, p, mode = 'dm') {
  if (mode === 'public') await ensureUsername(telegram);
  return telegram.sendPhoto(chatId, p.image, {
    caption: captionOf(p),
    reply_markup: { inline_keyboard: mode === 'dm' ? buttonsDm(p) : buttonsPublic(p) },
  });
}

async function showProduct(ctx, id) {
  const p = findProduct(id);
  if (!p) return ctx.reply('❌ Cette annonce n’existe plus.');
  return sendProduct(ctx.telegram, ctx.chat.id, p, 'dm');
}

// ---------- /shop ----------
async function sendShop(ctx, page = 1) {
  const list = [...db.products].reverse(); // plus récentes d'abord
  if (!list.length) return ctx.reply('🛍 La boutique est vide pour le moment. Reviens bientôt !');
  const pages = Math.ceil(list.length / PAGE_SIZE);
  page = Math.min(Math.max(1, page), pages);
  for (const p of list.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE)) {
    await sendProduct(ctx.telegram, ctx.chat.id, p, 'dm');
  }
  if (pages > 1) {
    const row = [];
    if (page > 1) row.push(btn('⬅️ Précédent', 'primary', { callback_data: `shop_page_${page - 1}` }));
    if (page < pages) row.push(btn('Suivant ➡️', 'primary', { callback_data: `shop_page_${page + 1}` }));
    await ctx.reply(`📄 Page ${page}/${pages}`, { reply_markup: { inline_keyboard: [row] } });
  }
}

// ---------- Livraison automatique ----------
async function deliver(telegram, chatId, p) {
  const c = p.content || {};
  const cap = c.text ? { caption: c.text } : {};
  switch (c.type) {
    case 'file': return telegram.sendDocument(chatId, c.fileId, cap);
    case 'video': return telegram.sendVideo(chatId, c.fileId, cap);
    case 'audio': return telegram.sendAudio(chatId, c.fileId, cap);
    case 'image': return telegram.sendPhoto(chatId, c.fileId, cap);
    case 'link': return telegram.sendMessage(chatId, `🔗 ${c.text}`);
    default: return telegram.sendMessage(chatId, c.text || '✅ Merci pour ton achat !');
  }
}

// ---------- Publications (canal / groupes) ----------
async function publishToChannels(telegram, products) {
  const targets = [cfg.CHANNEL_ID, ...(cfg.EXTRA_CHANNEL_IDS || [])].filter(Boolean);
  let ok = 0;
  let fail = 0;
  for (const chat of targets) {
    for (const p of products) {
      try {
        await sendProduct(telegram, chat, p, 'public');
        ok++;
      } catch (e) {
        fail++;
        console.error(`[publish] ${chat} :`, e.message);
      }
      await sleep(1500);
    }
  }
  return { ok, fail, targets: targets.length };
}

function addGroup(id) {
  if (!db.groups.includes(id)) {
    db.groups.push(id);
    saveDb();
  }
}
function removeGroup(id) {
  if (db.groups.includes(id)) {
    db.groups = db.groups.filter((g) => g !== id);
    saveDb();
  }
}

async function crossPostGroups(telegram) {
  if (!db.products.length || !db.groups.length) return;
  const me = await telegram.getMe();
  const p = db.products[rotation++ % db.products.length];
  for (const g of [...db.groups]) {
    try {
      const m = await telegram.getChatMember(g, me.id);
      if (m.status === 'left' || m.status === 'kicked') {
        removeGroup(g);
        continue;
      }
      await sendProduct(telegram, g, p, 'public');
    } catch (e) {
      console.error(`[crosspost] ${g} :`, e.message);
      if (/kicked|not found|chat not found|forbidden|deactivated/i.test(e.message)) removeGroup(g);
    }
    await sleep(1500);
  }
}

// ---------- Wizard /sell ----------
function parsePrice(raw) {
  const m = String(raw).trim().match(/^(\d+(?:[.,]\d+)?)\s*(.*)$/);
  if (!m) return null;
  const amount = parseFloat(m[1].replace(',', '.'));
  const unit = m[2].trim().toLowerCase();
  let currency;
  if (unit === '' || /(star|toile|⭐|xtr)/.test(unit)) currency = 'stars';
  else if (/(fcfa|xof|cfa|franc)/.test(unit)) currency = 'FCFA';
  else if (/(€|eur)/.test(unit)) currency = '€';
  else if (/(\$|usd|dollar)/.test(unit)) currency = '$';
  else return null;
  if (!(amount > 0)) return null;
  if (currency === 'stars') {
    if (!Number.isInteger(amount) || amount < 1 || amount > 10000) return null;
  }
  return { amount, currency };
}

function parseContent(msg) {
  const text = msg.caption || '';
  if (msg.document) return { type: 'file', fileId: msg.document.file_id, text };
  if (msg.video) return { type: 'video', fileId: msg.video.file_id, text };
  if (msg.audio) return { type: 'audio', fileId: msg.audio.file_id, text };
  if (msg.photo) return { type: 'image', fileId: msg.photo[msg.photo.length - 1].file_id, text };
  if (msg.text) {
    const t = msg.text.trim();
    return /^https?:\/\/\S+$/i.test(t) ? { type: 'link', text: t } : { type: 'text', text: msg.text };
  }
  return null;
}

const CONTENT_LABEL = { text: 'texte', link: 'lien', file: 'fichier', video: 'vidéo', audio: 'audio', image: 'image' };
const clip = (s, n) => (s && s.length > n ? s.slice(0, n - 1) + '…' : s || '');

async function startSell(ctx) {
  if (ctx.chat.type !== 'private') return ctx.reply('🔒 Utilise /sell en message privé avec le bot.');
  if (!isAdmin(ctx.from.id)) return ctx.reply('⛔ Commande réservée à l’administrateur.');
  const until = locks.get(ctx.from.id);
  if (until && until > Date.now()) {
    return ctx.reply(`⛔ Accès bloqué. Réessaie dans ${Math.ceil((until - Date.now()) / 60000)} min.`);
  }
  sessions.set(ctx.from.id, { step: 'auth', data: {}, ts: Date.now() });
  return ctx.reply('🔐 Envoie le code admin pour continuer.\n(/cancel pour annuler)');
}

async function handleWizard(ctx, s) {
  const uid = ctx.from.id;
  const msg = ctx.message;
  s.ts = Date.now();

  switch (s.step) {
    case 'auth': {
      if (!msg.text) return ctx.reply('🔐 Envoie le code admin en texte.');
      const given = msg.text.trim();
      await ctx.deleteMessage().catch(() => {}); // efface le code de la conversation
      if (given === cfg.ADMIN_CODE) {
        attempts.delete(uid);
        s.step = 'name';
        return ctx.reply('✅ Accès autorisé.\n\n① Quel est le nom du produit ? (ex : sac)');
      }
      const n = (attempts.get(uid) || 0) + 1;
      if (n >= MAX_ATTEMPTS) {
        attempts.delete(uid);
        locks.set(uid, Date.now() + LOCK_MS);
        sessions.delete(uid);
        return ctx.reply('⛔ Trop d’essais. Réessaie dans 10 minutes.');
      }
      attempts.set(uid, n);
      return ctx.reply(`❌ Code incorrect (${n}/${MAX_ATTEMPTS}). Réessaie ou /cancel.`);
    }
    case 'name': {
      if (!msg.text) return ctx.reply('① Envoie le nom du produit en texte.');
      s.data.name = clip(msg.text.trim(), 100);
      s.step = 'image';
      return ctx.reply('② Envoie l’image du produit (photo).');
    }
    case 'image': {
      if (!msg.photo) return ctx.reply('② Envoie une photo (pas un fichier).');
      s.data.image = msg.photo[msg.photo.length - 1].file_id;
      s.step = 'price';
      return ctx.reply('③ Quel est le prix ?\nExemples : 50 étoiles · 1000 FCFA · 5 € · 3 $');
    }
    case 'price': {
      const pr = msg.text && parsePrice(msg.text);
      if (!pr) {
        return ctx.reply('❌ Prix invalide. Exemples : 50 étoiles · 1000 FCFA · 5 € · 3 $\n(étoiles : nombre entier entre 1 et 10000)');
      }
      s.data.amount = pr.amount;
      s.data.currency = pr.currency;
      s.step = 'content';
      return ctx.reply('④ Envoie le contenu livré après paiement :\ntexte, fichier (pdf, apk, mp3, mp4…), vidéo + texte, image + texte ou lien.');
    }
    case 'content': {
      const c = parseContent(msg);
      if (!c) return ctx.reply('❌ Type non reconnu. Envoie un texte, un lien, un fichier, une vidéo, un audio ou une image.');
      s.data.content = c;
      s.step = 'thanks';
      return ctx.reply('⑤ Écris le message de remerciement envoyé après l’achat.');
    }
    case 'thanks': {
      if (!msg.text) return ctx.reply('⑤ Envoie le message de remerciement en texte.');
      s.data.thanks = msg.text;
      s.step = 'confirm';
      const preview = captionOf(s.data);
      return ctx.replyWithPhoto(s.data.image, {
        caption:
          `${preview}\n\n📦 Livraison : ${CONTENT_LABEL[s.data.content.type]}` +
          (s.data.content.text ? ` — ${clip(s.data.content.text, 80)}` : '') +
          `\n💬 Merci : ${clip(s.data.thanks, 120)}\n\n⑥ Confirmer et publier ?`,
        reply_markup: {
          inline_keyboard: [[btn('Publier ✅', 'success', { callback_data: 'sell_publish' }), btn('Annuler ❌', 'danger', { callback_data: 'sell_cancel' })]],
        },
      });
    }
    default:
      return ctx.reply('Utilise les boutons Publier / Annuler ci-dessus (ou /cancel).');
  }
}

// ============================================================
// Branchement sur le bot Telegraf
// ============================================================
function initShop(bot, config) {
  cfg = config;
  loadDb();

  // Suivi des groupes où le bot est présent (pour le cross-post toutes les 2 h)
  bot.use(async (ctx, next) => {
    const t = ctx.chat && ctx.chat.type;
    if (t === 'group' || t === 'supergroup') addGroup(ctx.chat.id);
    return next();
  });
  bot.on('my_chat_member', async (ctx) => {
    const t = ctx.chat.type;
    if (t !== 'group' && t !== 'supergroup') return;
    const st = ctx.myChatMember.new_chat_member.status;
    if (st === 'member' || st === 'administrator') addGroup(ctx.chat.id);
    else removeGroup(ctx.chat.id);
  });

  // Wizard /sell : intercepte les messages privés de l'admin en cours de création
  bot.use(async (ctx, next) => {
    if (!ctx.message || !ctx.from || ctx.chat.type !== 'private') return next();
    const s = sessions.get(ctx.from.id);
    if (!s) return next();
    if (Date.now() - s.ts > SESSION_TTL_MS) {
      sessions.delete(ctx.from.id);
      return next();
    }
    const text = ctx.message.text;
    if (text && /^\/cancel(@\w+)?$/i.test(text)) {
      sessions.delete(ctx.from.id);
      return ctx.reply('❌ Création annulée.');
    }
    if (text && text.startsWith('/')) return next();
    return handleWizard(ctx, s);
  });

  bot.command('sell', startSell);

  bot.action('sell_publish', async (ctx) => {
    const s = sessions.get(ctx.from.id);
    if (!s || s.step !== 'confirm') return ctx.answerCbQuery('Session expirée. Relance /sell.', { show_alert: true });
    const p = { id: db.nextId++, ...s.data, createdAt: new Date().toISOString() };
    db.products.push(p);
    saveDb();
    sessions.delete(ctx.from.id);
    await ctx.answerCbQuery('Publication en cours…');
    await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
    const r = await publishToChannels(ctx.telegram, [p]);
    if (!r.targets) {
      return ctx.reply(`✅ Annonce #${p.id} enregistrée (visible dans /shop).\n⚠️ CHANNEL_ID n’est pas défini : rien n’a été posté dans le canal.`);
    }
    return ctx.reply(`✅ Annonce #${p.id} publiée : ${r.ok} envoi(s) réussi(s)${r.fail ? `, ${r.fail} échec(s) (le bot est-il admin du canal ?)` : ''}.\n🔁 Elle sera republiée automatiquement.`);
  });

  bot.action('sell_cancel', async (ctx) => {
    sessions.delete(ctx.from.id);
    await ctx.answerCbQuery('Annulé');
    await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
    return ctx.reply('❌ Création annulée.');
  });

  // Pagination /shop
  bot.action(/^shop_page_(\d+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    return sendShop(ctx, parseInt(ctx.match[1], 10));
  });

  // ---------- Paiement Stars ----------
  bot.action(/^pay_(\d+)$/, async (ctx) => {
    const p = findProduct(ctx.match[1]);
    if (!p) return ctx.answerCbQuery('Produit introuvable.', { show_alert: true });
    await ctx.answerCbQuery();
    return ctx.editMessageReplyMarkup({ inline_keyboard: buttonsPay(p) }).catch(() => {});
  });

  bot.action(/^back_(\d+)$/, async (ctx) => {
    const p = findProduct(ctx.match[1]);
    if (!p) return ctx.answerCbQuery('Produit introuvable.', { show_alert: true });
    await ctx.answerCbQuery();
    return ctx.editMessageReplyMarkup({ inline_keyboard: buttonsDm(p) }).catch(() => {});
  });

  bot.action(/^stars_(\d+)$/, async (ctx) => {
    const p = findProduct(ctx.match[1]);
    if (!p) return ctx.answerCbQuery('Produit introuvable.', { show_alert: true });
    if (p.currency !== 'stars') {
      return ctx.answerCbQuery(`Ce produit est à ${priceText(p)} : utilise « TAP TAP SEND » pour payer via le support.`, { show_alert: true });
    }
    await ctx.answerCbQuery();
    return ctx.replyWithInvoice({
      title: clip(p.name, 32),
      description: clip(`Achat : ${p.name}`, 255),
      payload: `buy_${p.id}`,
      provider_token: '', // vide pour les Telegram Stars
      currency: 'XTR',
      prices: [{ label: clip(p.name, 30) || 'Produit', amount: Math.round(p.amount) }],
    });
  });

  // Telegram exige une réponse (dans les 10 s) avant d'encaisser
  bot.on('pre_checkout_query', async (ctx) => {
    const m = /^buy_(\d+)$/.exec(ctx.preCheckoutQuery.invoice_payload || '');
    const ok = !!(m && findProduct(m[1]));
    return ctx.answerPreCheckoutQuery(ok, ok ? undefined : 'Produit indisponible.');
  });

  bot.on('successful_payment', async (ctx) => {
    const pay = ctx.message.successful_payment;
    const m = /^buy_(\d+)$/.exec(pay.invoice_payload || '');
    const p = m && findProduct(m[1]);
    db.purchases.push({
      userId: ctx.from.id,
      username: ctx.from.username || null,
      productId: p ? p.id : null,
      amount: pay.total_amount,
      currency: pay.currency,
      chargeId: pay.telegram_payment_charge_id,
      date: new Date().toISOString(),
    });
    saveDb();

    const supportRow = [[btn('𝗦𝗨𝗣𝗣𝗢𝗥𝗧 🔧', 'primary', { url: supportUrl() })]];
    try {
      if (!p) throw new Error('produit introuvable');
      await deliver(ctx.telegram, ctx.chat.id, p);
      if (p.thanks) await ctx.reply(p.thanks);
      await ctx.reply('✅ Paiement confirmé ! Ton achat t’a été livré ci-dessus. Un souci ? Écris au support.', { reply_markup: { inline_keyboard: supportRow } });
    } catch (e) {
      console.error('[livraison] échec :', e.message);
      await ctx.reply(`⚠️ Paiement reçu mais la livraison a échoué. Contacte le support avec ce code :\n${pay.telegram_payment_charge_id}`, { reply_markup: { inline_keyboard: supportRow } });
    }
    if (cfg.ADMIN_ID) {
      ctx.telegram
        .sendMessage(cfg.ADMIN_ID, `💰 Nouvelle vente : ${p ? p.name : '?'} — ${pay.total_amount} ⭐️ — @${ctx.from.username || ctx.from.id}`)
        .catch(() => {});
    }
  });

  // ---------- Planificateurs ----------
  setInterval(() => {
    const latest = db.products.slice(-MAX_REPOST);
    if (latest.length) publishToChannels(bot.telegram, latest).catch((e) => console.error('[repost]', e.message));
  }, REPOST_EVERY_MS);

  setInterval(() => {
    crossPostGroups(bot.telegram).catch((e) => console.error('[crosspost]', e.message));
  }, CROSSPOST_EVERY_MS);
}

module.exports = { initShop, btn, sendShop, showProduct, startSell, isVerified, markVerified };
