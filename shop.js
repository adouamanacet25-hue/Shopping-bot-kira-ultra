'use strict';
// ============================================================
// shop.js — /shop, /sell (wizard admin), /sms (messages à boutons colorés),
//           paiement Stars, livraison auto en DM, publications automatiques
// ============================================================
const fs = require('fs');
const path = require('path');

const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const BRAND = '𝘀𝗵𝗼𝗽𝗽𝗶𝗻𝗴 𝗸𝗶𝗿𝗮 𝗵𝘂𝗯';
const LINE = '──────────────────────────────────────';

const LATEST = 10;                              // /shop = les 10 dernières actus
const REPOST_EVERY_MS = 10 * 60 * 60 * 1000;    // canaux + groupes : toutes les 10 h
const CROSSPOST_EVERY_MS = 2 * 60 * 60 * 1000;  // groupes : toutes les 2 h
const SESSION_TTL_MS = 30 * 60 * 1000;
const LOCK_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 3;

let cfg = {};
let rotation = 0;
let db = { products: [], purchases: [], verified: [], chats: {}, sms: [], nextId: 1, nextSmsId: 1 };

const sessions = new Map(); // userId -> { kind: 'sell' | 'sms', step, data, ts }
const attempts = new Map();
const locks = new Map();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clip = (s, n) => (s && s.length > n ? s.slice(0, n - 1) + '…' : s || '');

// Boutons colorés (Bot API 9.4) : primary = bleu · success = vert · danger = rouge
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
const supportUrl = () => `https://t.me/${cfg.SUPPORT}`;

// ---------- Canaux / groupes connus du bot ----------
function rememberChat(id, type) {
  if (db.chats[id] !== type) {
    db.chats[id] = type;
    saveDb();
  }
}
function forgetChat(id) {
  if (db.chats[id]) {
    delete db.chats[id];
    saveDb();
  }
}
function chatTargets(groupsOnly) {
  const ids = new Set();
  for (const [id, type] of Object.entries(db.chats)) {
    if (!groupsOnly || type !== 'channel') ids.add(String(id));
  }
  if (!groupsOnly) [cfg.CHANNEL_ID, ...(cfg.EXTRA_CHANNEL_IDS || [])].filter(Boolean).forEach((i) => ids.add(String(i)));
  return [...ids];
}

// ---------- Rendu d'une annonce ----------
const priceText = (p) => (p.currency === 'stars' ? `${p.amount} ⭐️` : `${p.amount} ${p.currency} 💴`);
const captionOf = (p) => `${LINE}\n🛍 ${BRAND} 🥂\n* 𝗡𝗢𝗠 : ${p.name}\n* 𝗣𝗥𝗜𝗫 : ${priceText(p)}\n${LINE}`;

// Deux courts boutons bleus + un long bouton vert
function buttonsAd(p) {
  return [
    [btn('𝗣𝗔𝗬𝗘𝗥 💎', 'primary', { callback_data: `pay_${p.id}` }), btn('Nous contacter 💳', 'primary', { url: supportUrl() })],
    [btn('𝗖𝗛𝗔𝗡𝗡𝗘𝗟 ⭐️', 'success', { url: cfg.CHANNEL_LINK })],
  ];
}
// Après clic sur PAYER : STARS / Wave / Autres en vert, RETOUR en rouge
function buttonsPay(p) {
  return [
    [btn('𝗦𝗧𝗔𝗥𝗦 ⭐️', 'success', { callback_data: `stars_${p.id}` })],
    [btn('Wave 💵', 'success', { url: supportUrl() }), btn('Autres ⁉️', 'success', { url: supportUrl() })],
    [btn('𝗥𝗘𝗧𝗢𝗨𝗥 ⬅️', 'danger', { callback_data: `back_${p.id}` })],
  ];
}

const sendProduct = (tg, chatId, p) =>
  tg.sendPhoto(chatId, p.image, { caption: captionOf(p), reply_markup: { inline_keyboard: buttonsAd(p) } });

// Envoi d'un contenu (texte, lien, image, vidéo, fichier, audio) avec boutons optionnels
async function sendRich(tg, chatId, c, keyboard) {
  const extra = keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {};
  const text = c.text || '';
  const methods = { image: 'sendPhoto', video: 'sendVideo', file: 'sendDocument', audio: 'sendAudio' };
  if (methods[c.type]) {
    const m = methods[c.type];
    if (text.length <= 1024) return tg[m](chatId, c.fileId, text ? { ...extra, caption: text } : extra);
    await tg[m](chatId, c.fileId);
    return tg.sendMessage(chatId, text, extra);
  }
  if (c.type === 'link') return tg.sendMessage(chatId, `🔗 ${text}`, extra);
  return tg.sendMessage(chatId, text || '✅', extra);
}

// ---------- /shop : les 10 dernières actus ----------
async function sendShop(ctx) {
  const list = [...db.products].reverse().slice(0, LATEST);
  if (!list.length) return ctx.reply('🛍 La boutique est vide pour le moment. Reviens bientôt ✨');
  for (const p of list) await sendProduct(ctx.telegram, ctx.chat.id, p);
}

// ---------- Publications ----------
async function publish(tg, products, targets) {
  let ok = 0;
  let fail = 0;
  for (const chat of targets) {
    for (const p of products) {
      try {
        await sendProduct(tg, chat, p);
        ok++;
      } catch (e) {
        fail++;
        console.error(`[publish] ${chat} :`, e.message);
        if (/kicked|not found|forbidden|deactivated|rights|blocked/i.test(e.message)) {
          forgetChat(chat);
          break;
        }
      }
      await sleep(1500);
    }
  }
  return { ok, fail, targets: targets.length };
}

// ---------- Parsing des contenus ----------
const lastPhoto = (msg) => msg.photo[msg.photo.length - 1].file_id;

function parseForKind(kind, msg) {
  const cap = msg.caption || '';
  switch (kind) {
    case 'text':
      return msg.text ? { type: 'text', text: msg.text } : null;
    case 'link': {
      const t = (msg.text || '').trim();
      return /^https?:\/\/\S+$/i.test(t) ? { type: 'link', text: t } : null;
    }
    case 'image':
      return msg.photo ? { type: 'image', fileId: lastPhoto(msg), text: cap } : null;
    case 'video':
      if (msg.video) return { type: 'video', fileId: msg.video.file_id, text: cap };
      if (msg.document) return { type: 'file', fileId: msg.document.file_id, text: cap };
      return null;
    case 'file':
      if (msg.document) return { type: 'file', fileId: msg.document.file_id, text: cap };
      if (msg.audio) return { type: 'audio', fileId: msg.audio.file_id, text: cap };
      if (msg.video) return { type: 'video', fileId: msg.video.file_id, text: cap };
      return null;
    default:
      return null;
  }
}
const ASK_KIND = {
  text: '📝 Envoie le texte.',
  file: '📎 Envoie le fichier (pdf, apk, mp3, mp4…). Tu peux ajouter un texte en légende.',
  video: '🎬 Envoie la vidéo avec son texte en légende.',
  image: '🖼 Envoie l’image avec son texte en légende.',
  link: '🔗 Envoie le lien (http…).',
};

// ============================================================
// /sell — wizard admin
// ============================================================
async function startSell(ctx) {
  if (ctx.chat.type !== 'private') return ctx.reply('🔒 Utilise /sell en message privé avec le bot.');
  if (!isAdmin(ctx.from.id)) return ctx.reply('⛔ Commande réservée à l’administrateur.');
  const until = locks.get(ctx.from.id);
  if (until && until > Date.now()) {
    return ctx.reply(`⛔ Accès bloqué. Réessaie dans ${Math.ceil((until - Date.now()) / 60000)} min.`);
  }
  sessions.set(ctx.from.id, { kind: 'sell', step: 'auth', data: {}, ts: Date.now() });
  return ctx.reply(`${LINE}\n\n🔒 RESTRICTED ACCESS\n\n${LINE}\n\n🔐 Envoie le code admin.\n(/cancel pour annuler)`);
}

const CURRENCIES = { stars: 'stars', FCFA: 'FCFA', EUR: '€', USD: '$' };

async function handleSell(ctx, s) {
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
        return ctx.reply('🔋 Code correct !!! ✨\n\n① Quel est le nom du produit à vendre ? 🛍\nEx : sac');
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
      return ctx.reply('② Envoie maintenant l’image du produit 🖼');
    }
    case 'image': {
      if (!msg.photo) return ctx.reply('② Envoie une photo (pas un fichier).');
      s.data.image = lastPhoto(msg);
      s.step = 'currency';
      return ctx.reply('③ Le prix 🏷 — en quelle monnaie ?', {
        reply_markup: {
          inline_keyboard: [
            [btn('⭐️ Stars', 'primary', { callback_data: 'sellcur_stars' }), btn('FCFA 💵', 'primary', { callback_data: 'sellcur_FCFA' })],
            [btn('€ Euro 💶', 'primary', { callback_data: 'sellcur_EUR' }), btn('$ Dollar 💸', 'primary', { callback_data: 'sellcur_USD' })],
          ],
        },
      });
    }
    case 'currency':
      return ctx.reply('③ Choisis la monnaie avec les boutons ci-dessus 👆');
    case 'amount': {
      const amount = msg.text ? parseFloat(msg.text.trim().replace(',', '.')) : NaN;
      const stars = s.data.currency === 'stars';
      if (!(amount > 0) || (stars && (!Number.isInteger(amount) || amount > 10000))) {
        return ctx.reply(stars ? '❌ Pour les Stars : un nombre entier entre 1 et 10000.' : '❌ Envoie un nombre valide (ex : 5000).');
      }
      s.data.amount = amount;
      s.step = 'kind';
      return ctx.reply('④ Après le paiement, veux-tu envoyer quelque chose à l’acheteur en DM ? 💎', {
        reply_markup: {
          inline_keyboard: [
            [btn('Texte 📝', 'primary', { callback_data: 'sellkind_text' }), btn('Fichier 📎', 'primary', { callback_data: 'sellkind_file' })],
            [btn('Vidéo + texte 🎬', 'primary', { callback_data: 'sellkind_video' }), btn('Image + texte 🖼', 'primary', { callback_data: 'sellkind_image' })],
            [btn('Lien 🔗', 'primary', { callback_data: 'sellkind_link' }), btn('Rien ❌', 'danger', { callback_data: 'sellkind_none' })],
          ],
        },
      });
    }
    case 'kind':
      return ctx.reply('④ Choisis avec les boutons ci-dessus 👆');
    case 'content': {
      const c = parseForKind(s.data.kind, msg);
      if (!c) return ctx.reply(`❌ Ce n’est pas le bon type.\n${ASK_KIND[s.data.kind]}`);
      s.data.content = c;
      s.step = 'thanks';
      return ctx.reply('⑤ Écris le message de remerciement envoyé à l’acheteur 💫');
    }
    case 'thanks': {
      if (!msg.text) return ctx.reply('⑤ Envoie le message de remerciement en texte.');
      const p = {
        id: db.nextId++,
        name: s.data.name,
        image: s.data.image,
        amount: s.data.amount,
        currency: s.data.currency,
        content: s.data.content || null,
        thanks: msg.text,
        createdAt: new Date().toISOString(),
      };
      db.products.push(p);
      saveDb();
      sessions.delete(uid);
      const targets = chatTargets(false);
      if (!targets.length) {
        return ctx.reply(`✅ Annonce #${p.id} enregistrée (visible dans /shop) ✨\n⚠️ Aucun canal/groupe connu : ajoute le bot comme ADMIN de ton canal et dans tes groupes.`);
      }
      await ctx.reply(`⏳ Publication de l’annonce #${p.id} dans ${targets.length} canal/groupe(s)…`);
      const r = await publish(ctx.telegram, [p], targets);
      return ctx.reply(`✅ Annonce #${p.id} publiée 🌟 : ${r.ok} envoi(s) réussi(s)${r.fail ? `, ${r.fail} échec(s)` : ''}.\n🔁 Republication : canaux + groupes toutes les 10 h, groupes toutes les 2 h.`);
    }
    default:
      return null;
  }
}

// ============================================================
// /sms — message + boutons colorés et fonctionnels
// ============================================================
async function startSms(ctx) {
  if (ctx.chat.type !== 'private') return ctx.reply('💬 Utilise /sms en message privé avec le bot.');
  sessions.set(ctx.from.id, { kind: 'sms', step: 'msg', data: { buttons: [] }, ts: Date.now() });
  return ctx.reply('💬 ① Envoie le message : texte, image + texte, ou vidéo (+ texte) ✨\n(/cancel pour annuler)');
}

const STYLE_LABEL = { primary: 'Bleu', success: 'Vert', danger: 'Rouge' };

function smsKeyboard(sm) {
  const items = sm.buttons.map((b, i) =>
    b.kind === 'link' ? btn(b.label, b.style, { url: b.url }) : btn(b.label, b.style, { callback_data: `sms_${sm.id}_${i}` })
  );
  const per = sm.buttons.some((b) => b.label.length > 18) ? 1 : 2;
  const rows = [];
  for (let i = 0; i < items.length; i += per) rows.push(items.slice(i, i + per));
  return rows;
}

function askButtonLabel(ctx, s) {
  s.step = 'label';
  return ctx.reply(`③ Bouton ${s.data.buttons.length + 1}/${s.data.count} — écris le texte du bouton 🔧`);
}

async function handleSms(ctx, s) {
  const msg = ctx.message;
  s.ts = Date.now();

  switch (s.step) {
    case 'msg': {
      let c = null;
      if (msg.photo) c = { type: 'image', fileId: lastPhoto(msg), text: msg.caption || '' };
      else if (msg.video) c = { type: 'video', fileId: msg.video.file_id, text: msg.caption || '' };
      else if (msg.text) c = { type: 'text', text: msg.text };
      if (!c) return ctx.reply('❌ Envoie un texte, une image (+ texte) ou une vidéo (+ texte).');
      s.data.msg = c;
      s.step = 'count';
      return ctx.reply('② Combien de boutons veux-tu ? (1 à 10) 💡');
    }
    case 'count': {
      const n = msg.text ? parseInt(msg.text.trim(), 10) : NaN;
      if (!Number.isInteger(n) || n < 1 || n > 10) return ctx.reply('❌ Envoie un nombre entre 1 et 10.');
      s.data.count = n;
      return askButtonLabel(ctx, s);
    }
    case 'label': {
      if (!msg.text) return ctx.reply('③ Envoie le texte du bouton.');
      s.data.cur = { label: clip(msg.text.trim(), 30) };
      s.step = 'color';
      return ctx.reply(`④ Couleur du bouton « ${s.data.cur.label} » 🎨`, {
        reply_markup: {
          inline_keyboard: [[btn('Bleu', 'primary', { callback_data: 'smsc_primary' }), btn('Vert', 'success', { callback_data: 'smsc_success' }), btn('Rouge', 'danger', { callback_data: 'smsc_danger' })]],
        },
      });
    }
    case 'color':
      return ctx.reply('④ Choisis la couleur avec les boutons ci-dessus 👆');
    case 'kind':
      return ctx.reply('⑤ Choisis avec les boutons ci-dessus 👆');
    case 'value': {
      const cur = s.data.cur;
      const c = parseForKind(cur.kind, msg);
      if (!c) return ctx.reply(`❌ Ce n’est pas le bon type.\n${ASK_KIND[cur.kind]}`);
      if (cur.kind === 'link') cur.url = c.text;
      else cur.content = c;
      s.data.buttons.push(cur);
      s.data.cur = null;
      if (s.data.buttons.length < s.data.count) return askButtonLabel(ctx, s);

      // Terminé : on renvoie le message avec ses boutons
      const sm = { id: db.nextSmsId++, msg: s.data.msg, buttons: s.data.buttons };
      db.sms.push(sm);
      saveDb();
      sessions.delete(ctx.from.id);
      await sendRich(ctx.telegram, ctx.chat.id, sm.msg, smsKeyboard(sm));
      return ctx.reply('✅ Voici ton message avec ses boutons colorés et fonctionnels 🌟');
    }
    default:
      return null;
  }
}

// ============================================================
// Branchement sur le bot Telegraf
// ============================================================
function initShop(bot, config) {
  cfg = config;
  loadDb();

  // Suivi des groupes (messages) et des canaux/groupes (ajout/retrait du bot)
  bot.use(async (ctx, next) => {
    const t = ctx.chat && ctx.chat.type;
    if (t === 'group' || t === 'supergroup') rememberChat(ctx.chat.id, t);
    return next();
  });
  bot.on('my_chat_member', async (ctx) => {
    const t = ctx.chat.type;
    if (t !== 'group' && t !== 'supergroup' && t !== 'channel') return;
    const st = ctx.myChatMember.new_chat_member.status;
    if (st === 'member' || st === 'administrator') rememberChat(ctx.chat.id, t);
    else forgetChat(ctx.chat.id);
  });

  // Wizards (/sell et /sms) : interceptent les messages privés pendant la création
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
      return ctx.reply('❌ Annulé.');
    }
    if (text && text.startsWith('/')) return next();
    return s.kind === 'sms' ? handleSms(ctx, s) : handleSell(ctx, s);
  });

  bot.command('sell', startSell);

  // ----- /sell : boutons monnaie et type de livraison -----
  bot.action(/^sellcur_(stars|FCFA|EUR|USD)$/, async (ctx) => {
    const s = sessions.get(ctx.from.id);
    if (!s || s.kind !== 'sell' || s.step !== 'currency') return ctx.answerCbQuery('Session expirée. Relance /sell.', { show_alert: true });
    s.data.currency = CURRENCIES[ctx.match[1]];
    s.step = 'amount';
    s.ts = Date.now();
    await ctx.answerCbQuery();
    await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
    return ctx.reply(s.data.currency === 'stars' ? '🏷 Combien de Stars ⭐️ ? (nombre entier)' : `🏷 Quel est le prix en ${s.data.currency} ? (nombre)`);
  });

  bot.action(/^sellkind_(text|file|video|image|link|none)$/, async (ctx) => {
    const s = sessions.get(ctx.from.id);
    if (!s || s.kind !== 'sell' || s.step !== 'kind') return ctx.answerCbQuery('Session expirée. Relance /sell.', { show_alert: true });
    const k = ctx.match[1];
    s.ts = Date.now();
    await ctx.answerCbQuery();
    await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
    if (k === 'none') {
      s.data.content = null;
      s.step = 'thanks';
      return ctx.reply('⑤ Écris le message de remerciement envoyé à l’acheteur 💫');
    }
    s.data.kind = k;
    s.step = 'content';
    return ctx.reply(ASK_KIND[k]);
  });

  // ----- /sms : couleur, type d'action, clic sur un bouton -----
  bot.action(/^smsc_(primary|success|danger)$/, async (ctx) => {
    const s = sessions.get(ctx.from.id);
    if (!s || s.kind !== 'sms' || s.step !== 'color') return ctx.answerCbQuery('Session expirée. Relance /sms.', { show_alert: true });
    s.data.cur.style = ctx.match[1];
    s.step = 'kind';
    s.ts = Date.now();
    await ctx.answerCbQuery(STYLE_LABEL[ctx.match[1]]);
    await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
    return ctx.reply('⑤ Que doit faire ce bouton quand on clique ? ⚙️', {
      reply_markup: {
        inline_keyboard: [
          [btn('Lien 🔗', 'primary', { callback_data: 'smsk_link' }), btn('Message 💬', 'primary', { callback_data: 'smsk_text' })],
          [btn('Image + texte 🖼', 'primary', { callback_data: 'smsk_image' }), btn('Vidéo + texte 🎬', 'primary', { callback_data: 'smsk_video' })],
          [btn('Fichier 📎', 'primary', { callback_data: 'smsk_file' })],
        ],
      },
    });
  });

  bot.action(/^smsk_(link|text|image|video|file)$/, async (ctx) => {
    const s = sessions.get(ctx.from.id);
    if (!s || s.kind !== 'sms' || s.step !== 'kind') return ctx.answerCbQuery('Session expirée. Relance /sms.', { show_alert: true });
    s.data.cur.kind = ctx.match[1];
    s.step = 'value';
    s.ts = Date.now();
    await ctx.answerCbQuery();
    await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
    return ctx.reply(ASK_KIND[ctx.match[1]]);
  });

  bot.action(/^sms_(\d+)_(\d+)$/, async (ctx) => {
    const sm = db.sms.find((x) => x.id === Number(ctx.match[1]));
    const b = sm && sm.buttons[Number(ctx.match[2])];
    if (!b || !b.content) return ctx.answerCbQuery('Bouton introuvable.', { show_alert: true });
    await ctx.answerCbQuery();
    return sendRich(ctx.telegram, ctx.chat.id, b.content).catch((e) => console.error('[sms] clic :', e.message));
  });

  // ---------- Paiement ----------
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
    return ctx.editMessageReplyMarkup({ inline_keyboard: buttonsAd(p) }).catch(() => {});
  });

  // STARS : vrai paiement Telegram Stars, la facture arrive en DM de l'acheteur
  bot.action(/^stars_(\d+)$/, async (ctx) => {
    const p = findProduct(ctx.match[1]);
    if (!p) return ctx.answerCbQuery('Produit introuvable.', { show_alert: true });
    if (p.currency !== 'stars') {
      return ctx.answerCbQuery(`Ce produit est à ${priceText(p)} : paie avec Wave 💵 ou Autres ⁉️ (support).`, { show_alert: true });
    }
    try {
      await ctx.telegram.sendInvoice(ctx.from.id, {
        title: clip(p.name, 32),
        description: clip(`Achat : ${p.name}`, 255),
        payload: `buy_${p.id}`,
        provider_token: '', // vide pour les Telegram Stars
        currency: 'XTR',
        prices: [{ label: clip(p.name, 30) || 'Produit', amount: Math.round(p.amount) }],
      });
      return ctx.answerCbQuery(ctx.chat && ctx.chat.type === 'private' ? undefined : 'Facture envoyée en DM 💫');
    } catch (e) {
      console.error('[stars] facture :', e.message);
      return ctx.answerCbQuery('Ouvre d’abord le bot en privé (/start) puis réessaie ⭐️', { show_alert: true });
    }
  });

  // Telegram exige une réponse (dans les 10 s) avant d'encaisser
  bot.on('pre_checkout_query', async (ctx) => {
    const m = /^buy_(\d+)$/.exec(ctx.preCheckoutQuery.invoice_payload || '');
    const ok = !!(m && findProduct(m[1]));
    return ctx.answerPreCheckoutQuery(ok, ok ? undefined : 'Produit indisponible.');
  });

  // Paiement réussi : livraison directe en DM + message de remerciement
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
    try {
      if (!p) throw new Error('produit introuvable');
      if (p.content) await sendRich(ctx.telegram, ctx.chat.id, p.content);
      await ctx.reply(p.thanks || '✅ Merci pour ton achat 💫');
    } catch (e) {
      console.error('[livraison] échec :', e.message);
      await ctx.reply(`⚠️ Paiement reçu mais la livraison a échoué. Contacte le support avec ce code :\n${pay.telegram_payment_charge_id}`, {
        reply_markup: { inline_keyboard: [[btn('Nous contacter 💳', 'primary', { url: supportUrl() })]] },
      });
    }
  });

  // ---------- Publications automatiques ----------
  // Toutes les 10 h : les dernières actus dans les canaux ET les groupes
  setInterval(() => {
    const latest = db.products.slice(-LATEST);
    const targets = chatTargets(false);
    if (latest.length && targets.length) publish(bot.telegram, latest, targets).catch((e) => console.error('[10h]', e.message));
  }, REPOST_EVERY_MS);

  // Toutes les 2 h : une actu (en rotation) dans tous les groupes
  setInterval(() => {
    if (!db.products.length) return;
    const p = db.products[rotation++ % db.products.length];
    const targets = chatTargets(true);
    if (targets.length) publish(bot.telegram, [p], targets).catch((e) => console.error('[2h]', e.message));
  }, CROSSPOST_EVERY_MS);
}

module.exports = { initShop, btn, sendShop, startSell, startSms, isVerified, markVerified };
