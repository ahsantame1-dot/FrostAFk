require('dotenv').config();
const fs = require('fs');
const path = require('path');
const {
  Client, GatewayIntentBits, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle,
  ModalBuilder, TextInputBuilder, TextInputStyle, PermissionFlagsBits, ChannelType,
  SlashCommandBuilder, REST, Routes, MessageFlags, AttachmentBuilder,
} = require('discord.js');
const mineflayer = require('mineflayer');
const dns = require('dns').promises;
let mcPing = null;
try { mcPing = require('minecraft-protocol').ping; } catch {}

const { DISCORD_TOKEN, CLIENT_ID } = process.env;
const MAX_BOTS = parseInt(process.env.MAX_BOTS || '10000');          // slots PER PANEL
const START_RATE = parseInt(process.env.START_RATE || '50');
const MAX_RETRIES = parseInt(process.env.RECONNECT_ATTEMPTS || '3');  // shown as "Attempt 1/3"
const MAX_PANELS = 4;
const BOT_PASSWORD = process.env.BOT_PASSWORD || 'Randoama12347axz9';
const BRAND = 'FrostSMP AFK System';
const ICE = 0x7cc7f0; // FrostSMP theme color
const EPH = MessageFlags.Ephemeral;

/* ---------------- storage ---------------- */
const FILE = process.env.DATA_FILE || './data.json';
let db = { users: {}, guilds: {} };
try { db = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch {}
db.owners ??= []; db.devs ??= []; db.maintenance ??= false;
// drop records from the old single-panel format
for (const k of Object.keys(db.users)) if (!db.users[k].panelId) delete db.users[k];
for (const g of Object.values(db.guilds)) g.panels = (g.panels || []).filter((p) => p.id);
let saveT;
const save = () => { clearTimeout(saveT); saveT = setTimeout(() => fs.writeFile(FILE, JSON.stringify(db), () => {}), 2000); };
const G = (id) => (db.guilds[id] ??= { panels: [] });
const findPanel = (gid, pid) => G(gid).panels.find((p) => p.id === pid);
const K = (pid, uid) => `${pid}:${uid}`; // every panel has its OWN bot per user

const client = new Client({ intents: [GatewayIntentBits.Guilds] });

/* ---------------- custom emojis (auto sync) ----------------
Put image files in ./emojis (file name = emoji name: online.png, offline.png, signal.png, like.png, dots.png).
On every start the bot uploads any missing ones as APPLICATION emojis and uses them everywhere. */
const EMO = { online: '🟢', offline: '🔴', signal: '📶', like: '👍', dots: '⚪' }; // fallbacks until synced
const E = (gid, name) => G(gid).emojis?.[name] || EMO[name] || '';   // per-server override set with /setemoji
const stEmoji = (s, gid) => (s === 'online' ? E(gid, 'online') : s === 'offline' || !s ? E(gid, 'offline') : E(gid, 'dots'));
// one shared channel for ALL panels (/setlogs) or, if not set, the panel's own channel
const logChannelId = (gid, pid) => G(gid).logChannelId || findPanel(gid, pid)?.logChannelId;
async function syncEmojis() {
  try {
    const dir = path.join(__dirname, 'emojis');
    if (!fs.existsSync(dir)) return;
    const existing = await client.application.emojis.fetch();
    for (const f of fs.readdirSync(dir)) {
      if (!/\.(png|gif|jpe?g|webp)$/i.test(f)) continue;
      const name = f.replace(/\.[^.]+$/, '').replace(/\W/g, '_').slice(0, 32);
      let e = existing.find((x) => x.name === name);
      if (!e) { e = await client.application.emojis.create({ attachment: path.join(dir, f), name }); console.log('emoji uploaded:', name); }
      EMO[name] = e.toString();
    }
  } catch (err) { console.error('emoji sync failed (using default emojis):', err.message); }
}

/* ---------------- permissions + live checks ---------------- */
let appOwnerId = null; // Discord application owner (always bot owner)
const isOwner = (id) => id === process.env.OWNER_ID || id === appOwnerId || db.owners.includes(id);
const isDev = (id) => isOwner(id) || db.devs.includes(id);
const privateIp = (ip) => /^(127\.|10\.|192\.168\.|169\.254\.|0\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip) || ip === '::1' || /^(f[cd]|fe80)/i.test(ip);
async function safeHost(host) { // blocks localhost / private network targets
  try { const { address } = await dns.lookup(host); return !privateIp(address); } catch { return false; }
}
async function pingServer(host, port) {
  if (!mcPing) return { ok: false, why: 'ping module missing' };
  try {
    const res = await Promise.race([mcPing({ host, port }), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 6000))]);
    return { ok: true, ms: res.latency, on: res.players?.online, max: res.players?.max, ver: res.version?.name };
  } catch { return { ok: false, why: 'offline / unreachable' }; }
}
const cooldown = new Map();
const onCooldown = (uid, sec = 8) => { const t = cooldown.get(uid) || 0; if (Date.now() - t < sec * 1000) return true; cooldown.set(uid, Date.now()); return false; };
const srvLine = (r) => (r.ok ? `${EMO.online} Online • ${r.on ?? '?'}/${r.max ?? '?'} players • ${r.ms} ms • ${String(r.ver || '?').slice(0, 24)}` : `${EMO.offline} ${r.why}`);

/* ---------------- helpers ---------------- */
// keeps the first letter of every part, hides the rest, hides the last part fully:  aternos.org -> axxxxxx.xxx
const maskHost = (h) => {
  const parts = String(h).split('.');
  return parts.map((p, i) => (i === parts.length - 1 && parts.length > 1 ? 'x'.repeat(p.length) : p.slice(0, 1) + 'x'.repeat(Math.max(p.length - 1, 0)))).join('.');
};
const redact = (text, u) => String(text).split(u.host).join(maskHost(u.host)).split(u.host.toLowerCase()).join(maskHost(u.host));
const fmtUp = (ms) => { const s = Math.floor(ms / 1000); return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m ${s % 60}s`; };

/* ---------------- logs (one channel per panel, server IP always masked) ---------------- */
async function log(u, title, color = ICE, extra = null, track = true) {
  try {
    const lid = logChannelId(u.guildId, u.panelId);
    if (!lid) return;
    const ch = await client.channels.fetch(lid).catch(() => null);
    if (!ch) return;
    const lines = [`User: <@${u.uid}>`, `Bot: \`${u.username}\``, ''];
    if (extra) lines.push(extra);
    lines.push(`Server: \`${maskHost(u.host)}\``);
    const m = await ch.send({ embeds: [new EmbedBuilder().setTitle(title).setDescription(lines.join('\n')).setColor(color).setFooter({ text: BRAND }).setTimestamp()] });
    if (track) { (u.logIds ??= []).push(m.id); if (u.logIds.length > 50) u.logIds.shift(); save(); }
  } catch {}
}

/* ---------------- AFK manager ---------------- */
const runtime = new Map(); // key -> { bot, status, since, retries, stopped, timers[] }
const startQueue = [];
const rt = (k) => runtime.get(k);
const panelKeys = (pid) => Object.keys(db.users).filter((k) => db.users[k].panelId === pid);
const onlineCount = (pid) => panelKeys(pid).filter((k) => rt(k)?.status === 'online').length;
const onlineTotal = () => [...runtime.values()].filter((r) => r.status === 'online').length;
const slotsLeft = (pid) => Math.max(0, MAX_BOTS - panelKeys(pid).length);

function enqueue(key) {
  const u = db.users[key];
  if (!u) return;
  let r = rt(key);
  if (r && ['online', 'connecting', 'queued'].includes(r.status)) return;
  if (!r) { r = { status: 'queued', retries: 0, stopped: false, timers: [] }; runtime.set(key, r); }
  r.status = 'queued'; r.stopped = false; r.retries = 0;
  u.autoStart = true; save();
  startQueue.push(key);
}

setInterval(() => {
  const n = Math.max(1, Math.ceil(START_RATE / 10));
  for (let i = 0; i < n && startQueue.length; i++) connect(startQueue.shift());
}, 100);

// EVERY join: /register first, then /login right after (fast).
// Two syntaxes are supported: "/register pw pw" (confirm) and "/register pw" (no confirm). Switches automatically if the server says "usage".
const regCmd = (v) => (v === 0 ? `/register ${BOT_PASSWORD} ${BOT_PASSWORD}` : `/register ${BOT_PASSWORD}`);
function autoAuth(bot, st) {
  const say = (c) => { try { bot.chat(c); } catch {} };
  st.until = Date.now() + 3500; // ignore the join prompt (it would make us send everything twice)
  say(regCmd(st.v));
  setTimeout(() => say(`/login ${BOT_PASSWORD}`), 700);
}

// walks a few steps one way, then the same way back (stays near its spot), looks around, jumps, swings
const OPP = { forward: 'back', back: 'forward', left: 'right', right: 'left' };
function wander(bot) {
  try {
    if (!bot.entity) return;
    const dir = ['forward', 'back', 'left', 'right'][Math.floor(Math.random() * 4)];
    const ms = 500 + Math.random() * 800;
    bot.look(Math.random() * Math.PI * 2, (Math.random() - 0.5) * 0.5, true);
    bot.swingArm('right');
    setTimeout(() => {
      try {
        bot.setControlState(dir, true);
        if (Math.random() < 0.6) bot.setControlState('jump', true);
        setTimeout(() => {
          try {
            bot.clearControlStates();
            setTimeout(() => {
              try {
                bot.setControlState(OPP[dir], true);
                setTimeout(() => { try { bot.clearControlStates(); } catch {} }, ms);
              } catch {}
            }, 300);
          } catch {}
        }, ms);
      } catch {}
    }, 400);
  } catch {}
}

function windowTitle(win) {
  let t = win.title;
  try { if (typeof t === 'string' && t.trim().startsWith('{')) t = JSON.parse(t); } catch {}
  const flat = (x) => (typeof x === 'string' ? x : x == null ? '' : (x.text || x.translate || '') + (Array.isArray(x.extra) ? x.extra.map(flat).join('') : ''));
  return (flat(t) || 'Menu').replace(/§./g, '').slice(0, 60);
}

function connect(key) {
  const u = db.users[key]; const r = rt(key);
  if (!u || !r || r.stopped) return;
  r.status = 'connecting';
  let bot;
  try {
    bot = mineflayer.createBot({
      host: u.host, port: u.port, username: u.username,
      version: u.version || false, auth: 'offline', hideErrors: true, checkTimeoutInterval: 60000,
    });
  } catch (e) { return scheduleReconnect(key, e.message); }
  r.bot = bot;
  const st = { v: 0, fixes: 0, until: 0, done: false, shown: 0, captcha: 0, capLast: 0 };

  bot.once('spawn', () => {
    r.status = 'online'; r.since = Date.now(); r.retries = 0;
    autoAuth(bot, st);
    log(u, `${E(u.guildId, 'online')} Bot Online`, 0x57f287);
    r.timers.push(setTimeout(() => wander(bot), 5000));
    const t = setInterval(() => wander(bot), 10000);
    r.timers.push(t);
  });
  // read the server's answers: show the important ones in the log channel, fix wrong syntax, never spam
  bot.on('messagestr', (msg) => {
    const m = String(msg).toLowerCase();
    const say = (c) => { try { bot.chat(c); } catch {} };
    if (st.shown < 3 && /(regist|log ?in|password|captcha|email|e-mail|exceed|limit|usage|wrong|invalid|incorrect|too short|too long)/.test(m)) {
      st.shown++;
      console.log(`[auth ${u.username}] ${redact(msg, u).slice(0, 160)}`);
      log(u, '💬 Server Message', ICE, `Message: ${redact(msg, u).slice(0, 180)}`);
    }
    // captcha printed in chat ("... use the command: /captcha AbC12") -> answer it, then register + login again
    const cap = /\/captcha\s+([A-Za-z0-9_-]+)/i.exec(String(msg));
    if (cap && st.captcha < 4 && Date.now() - st.capLast > 1000) {
      st.captcha++; st.capLast = Date.now(); st.until = Date.now() + 2500;
      say(`/captcha ${cap[1]}`);
      log(u, '🧩 Captcha', ICE, 'Captcha answered automatically');
      setTimeout(() => { say(regCmd(st.v)); setTimeout(() => say(`/login ${BOT_PASSWORD}`), 700); }, 900);
      return;
    }
    if (st.done || st.fixes >= 4 || Date.now() < st.until) return;
    if (/(success|logged in|logged-in|welcome back)/.test(m) && !/(not logged|please log)/.test(m)) { st.done = true; return; }
    if (m.includes('usage') && m.includes('/register')) {
      st.v = st.v === 0 ? 1 : 0; st.fixes++; st.until = Date.now() + 1500;
      say(regCmd(st.v)); setTimeout(() => say(`/login ${BOT_PASSWORD}`), 700);
    } else if (m.includes('/register') || m.includes('please register') || m.includes('register first')) {
      st.fixes++; st.until = Date.now() + 1500;
      say(regCmd(st.v)); setTimeout(() => say(`/login ${BOT_PASSWORD}`), 700);
    } else if (m.includes('/login') || m.includes('please log') || m.includes('login first')) {
      st.fixes++; st.until = Date.now() + 1500; say(`/login ${BOT_PASSWORD}`);
    }
  });
  bot.on('kicked', (reason) => log(u, `${E(u.guildId, 'offline')} Kicked`, 0xfaa61a, `Reason: ${redact(JSON.stringify(reason), u).slice(0, 200)}`));
  bot.on('error', () => {});
  // server resource pack -> accept it automatically (servers kick players who don't)
  let packLogs = 0; let menuLogs = 0;
  bot.on('resourcePack', () => {
    setTimeout(() => { try { bot.acceptResourcePack(); } catch {} }, 300);
    if (packLogs++ < 2) log(u, `${E(u.guildId, 'like')} Resource Pack`, 0x57f287, 'Resource pack accepted automatically');
  });
  // server opens a menu/GUI -> close it automatically
  bot.on('windowOpen', (win) => {
    setTimeout(() => { try { bot.closeWindow(win); } catch {} }, 600);
    if (menuLogs++ < 3) log(u, `${E(u.guildId, 'dots')} Menu Closed`, ICE, `Menu: ${redact(windowTitle(win), u)}`);
  });
  bot.once('end', () => {
    r.timers.forEach(clearInterval); r.timers = [];
    r.bot = null; r.since = null;
    if (r.stopped) { r.status = 'offline'; return; }
    scheduleReconnect(key);
  });
}

function scheduleReconnect(key) {
  const u = db.users[key]; const r = rt(key);
  if (!u || !r || r.stopped) return;
  r.retries++;
  if (r.retries > MAX_RETRIES) {
    r.status = 'offline'; r.stopped = true; u.autoStart = false; save();
    return log(u, `${E(u.guildId, 'offline')} Gave Up`, 0xed4245, `Failed ${MAX_RETRIES}/${MAX_RETRIES} attempts. Press Start Bot to try again.`);
  }
  r.status = 'reconnecting';
  log(u, `${E(u.guildId, 'dots')} Reconnecting`, 0xfaa61a, `Attempt ${r.retries}/${MAX_RETRIES}`);
  const delay = Math.min(5000 * 2 ** (r.retries - 1), 60000) + Math.random() * 3000;
  r.timers.push(setTimeout(() => { if (!r.stopped) startQueue.push(key); }, delay));
}

function stop(key, silent) {
  const r = rt(key); const u = db.users[key];
  if (u) { u.autoStart = false; save(); }
  if (!r) return;
  r.stopped = true; r.status = 'offline';
  r.timers.forEach((t) => { clearInterval(t); clearTimeout(t); }); r.timers = [];
  const qi = startQueue.indexOf(key); if (qi !== -1) startQueue.splice(qi, 1);
  try { r.bot?.quit(); r.bot?.end(); } catch {}
  r.bot = null; r.since = null;
  if (!silent && u) log(u, `${E(u.guildId, 'offline')} Bot Stopped`, 0xed4245);
}

// Delete = stop bot + remove registration + delete all of that bot's log messages
async function wipe(key) {
  const u = db.users[key]; if (!u) return;
  stop(key, true);
  try {
    const lid = logChannelId(u.guildId, u.panelId);
    const ch = lid && (await client.channels.fetch(lid).catch(() => null));
    if (ch && u.logIds?.length) await ch.bulkDelete(u.logIds, true).catch(() => {});
  } catch {}
  await log(u, `${E(u.guildId, 'offline')} Deleted`, 0xed4245, null, false);
  runtime.delete(key); delete db.users[key]; save();
}

/* ---------------- panel ---------------- */
function panelEmbed(p, gid) {
  const e = new EmbedBuilder()
    .setTitle('FrostSMP AFK Bot Control Panel')
    .setDescription('Manage your personal AFK bot using the buttons below.\n\n• Secure backend system\n• Auto reconnect support\n• One bot per user\n\nRole Required to Use Panel.')
    .addFields(
      { name: 'System Status', value: `${E(gid, 'signal')}\nOnline`, inline: true },
      { name: `Active Bots ${E(gid, 'like')}`, value: String(onlineCount(p.id)), inline: true },
      { name: 'Available Slots', value: `${E(gid, 'dots')}\n${slotsLeft(p.id)}`, inline: true })
    .setColor(ICE).setFooter({ text: `FrostSMP Panel #${p.n}` }).setTimestamp();
  if (process.env.PANEL_ICON) e.setThumbnail(process.env.PANEL_ICON);
  else if (fs.existsSync(ASSET('logo.png'))) e.setThumbnail('attachment://logo.png');
  if (process.env.PANEL_GIF) e.setImage(process.env.PANEL_GIF);
  else if (fs.existsSync(ASSET('banner.gif'))) e.setImage('attachment://banner.gif');
  return e;
}
// local logo + animated banner (./assets) are uploaded once, when the panel is created
const ASSET = (f) => [path.join(__dirname, 'assets', f), path.join(__dirname, f)].find((p) => fs.existsSync(p)) || path.join(__dirname, 'assets', f);
const panelFiles = () => [
  !process.env.PANEL_ICON && fs.existsSync(ASSET('logo.png')) && new AttachmentBuilder(ASSET('logo.png'), { name: 'logo.png' }),
  !process.env.PANEL_GIF && fs.existsSync(ASSET('banner.gif')) && new AttachmentBuilder(ASSET('banner.gif'), { name: 'banner.gif' }),
].filter(Boolean);
const btn = (pid, id, label, style) => new ButtonBuilder().setCustomId(`afk:${id}:${pid}`).setLabel(label).setStyle(style);
const panelRows = (pid) => [
  new ActionRowBuilder().addComponents(
    btn(pid, 'register', 'Register', ButtonStyle.Success),
    btn(pid, 'start', 'Start Bot', ButtonStyle.Primary),
    btn(pid, 'stop', 'Stop Bot', ButtonStyle.Danger)),
  new ActionRowBuilder().addComponents(
    btn(pid, 'restart', 'Restart Bot', ButtonStyle.Secondary),
    btn(pid, 'status', 'Status', ButtonStyle.Secondary),
    btn(pid, 'delete', 'Delete', ButtonStyle.Secondary)),
];

setInterval(async () => {
  for (const [gid, g] of Object.entries(db.guilds)) {
    for (const p of [...g.panels]) {
      try {
        const ch = await client.channels.fetch(p.channelId);
        const msg = await ch.messages.fetch(p.messageId);
        await msg.edit({ embeds: [panelEmbed(p, gid)], components: panelRows(p.id) });
      } catch (e) {
        if ([10003, 10008, 50001].includes(e.code)) { g.panels = g.panels.filter((x) => x !== p); save(); }
      }
      await new Promise((r) => setTimeout(r, 300));
    }
  }
}, 120000);

/* ---------------- commands ---------------- */
const commands = [
  new SlashCommandBuilder().setName('setup').setDescription('Create a NEW separate AFK panel (max 4 per server)')
    .addRoleOption((o) => o.setName('role').setDescription('Role required to use this panel'))
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
  new SlashCommandBuilder().setName('resetpanels').setDescription('Remove all panels (and their bots) in this server')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
  new SlashCommandBuilder().setName('setlogs').setDescription('Send ALL panel logs to one channel (leave empty = separate channel per panel)')
    .addChannelOption((o) => o.setName('channel').setDescription('Log channel').addChannelTypes(ChannelType.GuildText))
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
  new SlashCommandBuilder().setName('setemoji').setDescription('Change an emoji used by the panel and logs')
    .addStringOption((o) => o.setName('name').setDescription('Which emoji').setRequired(true).addChoices(
      { name: 'online', value: 'online' }, { name: 'offline', value: 'offline' }, { name: 'signal (system status)', value: 'signal' },
      { name: 'like (active bots)', value: 'like' }, { name: 'dots (slots / reconnecting)', value: 'dots' }))
    .addStringOption((o) => o.setName('emoji').setDescription('Emoji, e.g. 🟢 or <:name:id>. Empty or "reset" = default'))
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
  new SlashCommandBuilder().setName('ping').setDescription('Check bot ping and your AFK bot ping'),
  new SlashCommandBuilder().setName('clearlogs').setDescription('Delete the bot\'s log messages in this server\'s log channel(s)')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator).setDMPermission(false),
  new SlashCommandBuilder().setName('serverstatus').setDescription('Check if a Minecraft server is online (IP is hidden in the reply)')
    .addStringOption((o) => o.setName('ip').setDescription('ip or ip:port').setRequired(true)).setDMPermission(false),
  new SlashCommandBuilder().setName('livecheck').setDescription('Live status of your AFK bot(s) and their servers').setDMPermission(false),
  new SlashCommandBuilder().setName('setowner').setDescription('[Owner] Add a bot owner')
    .addUserOption((o) => o.setName('user').setDescription('User').setRequired(true)).setDMPermission(false),
  new SlashCommandBuilder().setName('setdev').setDescription('[Owner] Add a developer')
    .addUserOption((o) => o.setName('user').setDescription('User').setRequired(true)).setDMPermission(false),
  new SlashCommandBuilder().setName('removedev').setDescription('[Owner] Remove a developer or extra owner')
    .addUserOption((o) => o.setName('user').setDescription('User').setRequired(true)).setDMPermission(false),
  new SlashCommandBuilder().setName('devstats').setDescription('[Dev] Global bot statistics').setDMPermission(false),
  new SlashCommandBuilder().setName('botlist').setDescription('[Dev] List all registered AFK bots').setDMPermission(false),
  new SlashCommandBuilder().setName('forcestop').setDescription('[Dev] Stop (or delete) all AFK bots of a user')
    .addUserOption((o) => o.setName('user').setDescription('User').setRequired(true))
    .addBooleanOption((o) => o.setName('delete').setDescription('Also delete their registrations')).setDMPermission(false),
  new SlashCommandBuilder().setName('maintenance').setDescription('[Dev] Block Start/Restart for normal users')
    .addStringOption((o) => o.setName('mode').setDescription('on or off').setRequired(true).addChoices({ name: 'on', value: 'on' }, { name: 'off', value: 'off' })).setDMPermission(false),
].map((c) => c.toJSON());

async function createLogChannel(guild, n) {
  return guild.channels.create({
    name: `afk-logs-${n}`, type: ChannelType.GuildText,
    permissionOverwrites: [
      { id: guild.id, deny: [PermissionFlagsBits.ViewChannel] },
      { id: client.user.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks, PermissionFlagsBits.ManageMessages] },
    ],
  });
}

client.on('interactionCreate', async (i) => {
  try {
    /* ----- slash commands ----- */
    if (i.isChatInputCommand()) {
      const g = G(i.guildId);
      if (i.commandName === 'setup') {
        if (g.panels.length >= MAX_PANELS)
          return i.reply({ content: `❌ Max ${MAX_PANELS} panels per server. Use /resetpanels first.`, flags: EPH });
        await i.deferReply({ flags: EPH });
        const n = [1, 2, 3, 4].find((x) => !g.panels.some((p) => p.n === x));
        const role = i.options.getRole('role');
        const logCh = g.logChannelId ? null : await createLogChannel(i.guild, n);
        const p = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), n, roleId: role?.id || null, logChannelId: logCh?.id || null };
        const me = await i.guild.members.fetchMe();
        const canAttach = i.channel.permissionsFor(me)?.has(PermissionFlagsBits.AttachFiles);
        let warn = '';
        if (!canAttach) warn += '\n⚠️ I need the **Attach Files** permission in this channel to show the logo/GIF. Give it, then /resetpanels and /setup again.';
        if (!fs.existsSync(ASSET('banner.gif'))) warn += '\n⚠️ `banner.gif` was not found on the host (put it in the `assets` folder next to index.js).';
        if (!fs.existsSync(ASSET('logo.png'))) warn += '\n⚠️ `logo.png` was not found on the host.';
        const msg = await i.channel.send({ embeds: [panelEmbed(p, i.guildId)], components: panelRows(p.id), files: canAttach ? panelFiles() : [] });
        p.channelId = msg.channelId; p.messageId = msg.id;
        g.panels.push(p); save();
        return i.editReply((logCh ? `✅ Panel #${n} created (separate bots + logs: <#${logCh.id}>).` : `✅ Panel #${n} created. Logs go to <#${g.logChannelId}>.`) + warn);
      }
      if (i.commandName === 'resetpanels') {
        await i.deferReply({ flags: EPH });
        for (const p of g.panels) for (const k of panelKeys(p.id)) await wipe(k);
        g.panels = []; save();
        return i.editReply('✅ All panels cleared.');
      }
      const deny = (m) => i.reply({ content: `❌ ${m}`, flags: EPH });
      if (['setowner', 'setdev', 'removedev'].includes(i.commandName)) {
        if (!isOwner(i.user.id)) return deny('Only the bot owner can use this.');
        const t = i.options.getUser('user');
        if (i.commandName === 'setowner') { if (!db.owners.includes(t.id)) db.owners.push(t.id); db.devs = db.devs.filter((x) => x !== t.id); }
        if (i.commandName === 'setdev') { if (!db.devs.includes(t.id)) db.devs.push(t.id); }
        if (i.commandName === 'removedev') {
          if (t.id === appOwnerId || t.id === process.env.OWNER_ID) return deny('The main owner cannot be removed.');
          db.devs = db.devs.filter((x) => x !== t.id); db.owners = db.owners.filter((x) => x !== t.id);
        }
        save();
        const label = { setowner: 'is now an **owner**', setdev: 'is now a **developer**', removedev: 'was removed' }[i.commandName];
        return i.reply({ content: `✅ <@${t.id}> ${label}.`, flags: EPH });
      }
      if (['devstats', 'botlist', 'forcestop', 'maintenance'].includes(i.commandName)) {
        if (!isDev(i.user.id)) return deny('Developers only.');
        if (i.commandName === 'devstats') {
          const e = new EmbedBuilder().setTitle('🛠️ Dev Stats').setColor(ICE).setFooter({ text: BRAND }).setTimestamp().addFields(
            { name: 'Servers', value: String(client.guilds.cache.size), inline: true },
            { name: 'Panels', value: String(Object.values(db.guilds).reduce((a, x) => a + x.panels.length, 0)), inline: true },
            { name: 'Registered', value: String(Object.keys(db.users).length), inline: true },
            { name: 'Online bots', value: String(onlineTotal()), inline: true },
            { name: 'Start queue', value: String(startQueue.length), inline: true },
            { name: 'Maintenance', value: db.maintenance ? 'ON' : 'off', inline: true },
            { name: 'Gateway', value: `${Math.round(client.ws.ping)} ms`, inline: true },
            { name: 'Memory', value: `${Math.round(process.memoryUsage().rss / 1048576)} MB`, inline: true },
            { name: 'Uptime', value: fmtUp(process.uptime() * 1000), inline: true });
          return i.reply({ embeds: [e], flags: EPH });
        }
        if (i.commandName === 'botlist') {
          const all = Object.entries(db.users);
          const rows = all.slice(0, 20).map(([k, u]) => `${stEmoji(rt(k)?.status, i.guildId)} <@${u.uid}> • \`${u.username}\` • \`${maskHost(u.host)}\``);
          return i.reply({ content: `**Registered bots: ${all.length}**\n${rows.join('\n') || 'none'}${all.length > 20 ? '\n…' : ''}`, flags: EPH });
        }
        if (i.commandName === 'forcestop') {
          const t = i.options.getUser('user'); const del = i.options.getBoolean('delete');
          const keys = Object.keys(db.users).filter((k) => db.users[k].uid === t.id);
          if (!keys.length) return deny('That user has no registered bots.');
          await i.deferReply({ flags: EPH });
          for (const k of keys) { if (del) await wipe(k); else stop(k); }
          return i.editReply(`✅ ${del ? 'Deleted' : 'Stopped'} ${keys.length} bot(s) of <@${t.id}>.`);
        }
        if (i.commandName === 'maintenance') {
          db.maintenance = i.options.getString('mode') === 'on'; save();
          return i.reply({ content: `🛠️ Maintenance is now **${db.maintenance ? 'ON' : 'OFF'}**.`, flags: EPH });
        }
      }
      if (i.commandName === 'serverstatus') {
        if (onCooldown(i.user.id)) return deny('Slow down, try again in a few seconds.');
        const [host, pt] = i.options.getString('ip').trim().split(':'); const port = parseInt(pt || '25565');
        if (!host || isNaN(port) || port < 1 || port > 65535) return deny('Invalid IP or port.');
        await i.deferReply({ flags: EPH });
        if (!(await safeHost(host))) return i.editReply('❌ Could not resolve that host (private/local addresses are not allowed).');
        const r = await pingServer(host, port);
        const e = new EmbedBuilder().setTitle('Server Status').setColor(r.ok ? 0x57f287 : 0xed4245).setFooter({ text: BRAND }).setTimestamp()
          .setDescription(`Server: \`${maskHost(host)}\`\n${srvLine(r)}`);
        return i.editReply({ embeds: [e] });
      }
      if (i.commandName === 'livecheck') {
        if (onCooldown(i.user.id)) return deny('Slow down, try again in a few seconds.');
        const mine = Object.entries(db.users).filter(([, u]) => u.guildId === i.guildId && u.uid === i.user.id);
        if (!mine.length) return deny('You have no registered bot. Use Register on a panel first.');
        await i.deferReply({ flags: EPH });
        const results = await Promise.all(mine.slice(0, 4).map(([, u]) => pingServer(u.host, u.port)));
        const e = new EmbedBuilder().setTitle('Live Check').setColor(ICE).setFooter({ text: BRAND }).setTimestamp();
        mine.slice(0, 4).forEach(([k, u], n) => {
          const r = rt(k); const bp = r?.bot?.player?.ping;
          e.addFields({ name: `${stEmoji(r?.status, i.guildId)} ${u.username}`, value:
            `Bot: ${r?.status || 'offline'} • ${r?.since ? fmtUp(Date.now() - r.since) : '—'}${r?.status === 'online' && bp != null ? ` • ${bp} ms` : ''}\n` +
            `Server: ${srvLine(results[n])}\n\`${maskHost(u.host)}\`` });
        });
        return i.editReply({ embeds: [e] });
      }
      if (i.commandName === 'clearlogs') {
        await i.deferReply({ flags: EPH });
        const ids = new Set(); if (g.logChannelId) ids.add(g.logChannelId);
        for (const p of g.panels) if (p.logChannelId) ids.add(p.logChannelId);
        let n = 0;
        for (const id of ids) {
          const ch = await client.channels.fetch(id).catch(() => null); if (!ch) continue;
          const msgs = await ch.messages.fetch({ limit: 100 }).catch(() => null); if (!msgs) continue;
          const del = await ch.bulkDelete(msgs.filter((m) => m.author.id === client.user.id), true).catch(() => null);
          n += del?.size || 0;
        }
        for (const u of Object.values(db.users)) if (u.guildId === i.guildId) u.logIds = [];
        save();
        return i.editReply(`🧹 Deleted ${n} log message(s).`);
      }
      if (i.commandName === 'setlogs') {
        const ch = i.options.getChannel('channel');
        if (!ch) { delete g.logChannelId; save(); return i.reply({ content: '✅ Back to a separate log channel per panel.', flags: EPH }); }
        await i.deferReply({ flags: EPH });
        const me = await i.guild.members.fetchMe();
        const real = await i.guild.channels.fetch(ch.id).catch(() => null);
        const perms = real?.permissionsFor(me);
        if (!perms?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks]))
          return i.editReply(`❌ I need View Channel, Send Messages and Embed Links in <#${ch.id}>.`);
        g.logChannelId = ch.id; save();
        await real.send({ embeds: [new EmbedBuilder().setTitle('✅ Log channel set').setDescription('All AFK bot logs will appear here.').setColor(0x57f287).setFooter({ text: BRAND }).setTimestamp()] }).catch(() => {});
        return i.editReply(`✅ All logs from every panel now go to <#${ch.id}>.`);
      }
      if (i.commandName === 'setemoji') {
        const name = i.options.getString('name'); const val = (i.options.getString('emoji') || '').trim();
        g.emojis ??= {};
        if (!val || val.toLowerCase() === 'reset') { delete g.emojis[name]; save(); return i.reply({ content: `✅ \`${name}\` reset to default.`, flags: EPH }); }
        if (!(/^<a?:\w{2,32}:\d{15,25}>$/.test(val) || val.length <= 8))
          return i.reply({ content: '❌ Use a normal emoji or a custom one like <:name:123456789012345678>.', flags: EPH });
        g.emojis[name] = val; save();
        return i.reply({ content: `✅ \`${name}\` is now ${val} (shows on the next panel refresh, within 2 min).`, flags: EPH });
      }
      if (i.commandName === 'ping') {
        const t0 = Date.now();
        await i.deferReply({ flags: EPH });
        const api = Date.now() - t0;
        const mine = Object.entries(db.users).filter(([, u]) => u.guildId === i.guildId && u.uid === i.user.id);
        const lines = mine.map(([k, u]) => {
          const r = rt(k); const ping = r?.bot?.player?.ping;
          return `${stEmoji(r?.status, i.guildId)} \`${u.username}\` • ${r?.status || 'offline'} • ${r?.status === 'online' && ping != null ? ping + ' ms' : '—'} • \`${maskHost(u.host)}\``;
        });
        const e = new EmbedBuilder().setTitle('🏓 Pong').setColor(ICE).setFooter({ text: BRAND }).setTimestamp()
          .addFields(
            { name: 'Gateway', value: `${Math.round(client.ws.ping)} ms`, inline: true },
            { name: 'API', value: `${api} ms`, inline: true },
            { name: 'Active Bots', value: String(onlineTotal()), inline: true },
            { name: 'Your AFK bot ping', value: lines.join('\n') || 'No registered bot.' });
        return i.editReply({ embeds: [e] });
      }
    }

    /* ----- buttons ----- */
    if (i.isButton() && i.customId.startsWith('afk:')) {
      const [, action, pid] = i.customId.split(':');
      const p = pid && findPanel(i.guildId, pid);
      if (!p) return i.reply({ content: '❌ This panel is old. Ask an admin to run /setup again.', flags: EPH });
      if (p.roleId && !i.member.roles.cache.has(p.roleId))
        return i.reply({ content: `❌ You need <@&${p.roleId}> to use this panel.`, flags: EPH });
      const key = K(pid, i.user.id); const u = db.users[key];

      if (action === 'register') {
        const field = (id, label, required, value, min, max) => {
          const t = new TextInputBuilder().setCustomId(id).setLabel(label).setStyle(TextInputStyle.Short).setRequired(required);
          if (min) t.setMinLength(min);
          if (max) t.setMaxLength(max);
          if (value) t.setValue(String(value));
          return new ActionRowBuilder().addComponents(t);
        };
        const m = new ModalBuilder().setCustomId(`afk:modal:${pid}`).setTitle('Register AFK Bot').addComponents(
          field('host', 'Server IP (ip or ip:port)', true, u ? `${u.host}:${u.port}` : null, 1, 100),
          field('name', 'Bot username (3-16 chars)', true, u?.username, 3, 16),
          field('ver', 'Version (blank = auto, e.g. 1.20.4)', false, u?.version, null, 20));
        return i.showModal(m);
      }
      if (!u) return i.reply({ content: '❌ Register first.', flags: EPH });

      if ((action === 'start' || action === 'restart') && db.maintenance && !isDev(i.user.id))
        return i.reply({ content: '🛠️ Maintenance mode is on. Try again later.', flags: EPH });
      if (action === 'start') {
        const r = rt(key);
        if (r && ['online', 'connecting', 'queued', 'reconnecting'].includes(r.status))
          return i.reply({ content: `⚠️ Your bot is already **${r.status}**.`, flags: EPH });
        enqueue(key);
        log(u, `${E(u.guildId, 'signal')} Start Requested`);
        return i.reply({ content: '✅ Bot queued. It will join shortly.', flags: EPH });
      }
      if (action === 'stop') { stop(key); return i.reply({ content: '🛑 Bot stopped.', flags: EPH }); }
      if (action === 'restart') {
        stop(key, true);
        setTimeout(() => enqueue(key), 1500);
        log(u, `${E(u.guildId, 'dots')} Restart`);
        return i.reply({ content: '🔁 Restarting…', flags: EPH });
      }
      if (action === 'status') {
        const r = rt(key);
        const e = new EmbedBuilder().setTitle('Your AFK Bot').setColor(r?.status === 'online' ? 0x57f287 : 0xed4245).setFooter({ text: BRAND }).addFields(
          { name: 'Status', value: `${stEmoji(r?.status, i.guildId)} ${r?.status || 'offline'}`, inline: true },
          { name: 'Server', value: `\`${maskHost(u.host)}\``, inline: true },
          { name: 'Username', value: u.username, inline: true },
          { name: 'Uptime', value: r?.since ? fmtUp(Date.now() - r.since) : '—', inline: true },
          { name: 'Reconnects', value: `${r?.retries || 0}/${MAX_RETRIES}`, inline: true },
          { name: 'Version', value: u.version || 'auto', inline: true });
        return i.reply({ embeds: [e], flags: EPH });
      }
      if (action === 'delete') {
        await i.deferReply({ flags: EPH });
        await wipe(key);
        return i.editReply('🗑️ Your bot, registration and logs were deleted.');
      }
    }

    /* ----- modal ----- */
    if (i.isModalSubmit() && i.customId.startsWith('afk:modal:')) {
      const pid = i.customId.split(':')[2];
      const p = findPanel(i.guildId, pid);
      if (!p) return i.reply({ content: '❌ Panel not found.', flags: EPH });
      const key = K(pid, i.user.id);
      if (!db.users[key] && slotsLeft(pid) <= 0) return i.reply({ content: '❌ No slots available on this panel.', flags: EPH });
      const raw = i.fields.getTextInputValue('host').trim();
      const [host, pt] = raw.split(':');
      const port = parseInt(pt || '25565');
      const name = i.fields.getTextInputValue('name').trim();
      if (!host || isNaN(port) || port < 1 || port > 65535 || !/^\w{3,16}$/.test(name))
        return i.reply({ content: '❌ Invalid IP/port or username (letters, numbers, _ only).', flags: EPH });
      if (!(await safeHost(host))) return i.reply({ content: '❌ Could not resolve that server (private/local addresses are not allowed).', flags: EPH });
      const sig = `${host.toLowerCase()}:${port}`;
      const dup = Object.entries(db.users).find(([k, x]) => k !== key && `${x.host.toLowerCase()}:${x.port}` === sig);
      if (dup) return i.reply({ content: '❌ This server IP already has a bot registered. One IP = one bot.', flags: EPH });
      stop(key, true);
      const old = db.users[key];
      db.users[key] = { uid: i.user.id, guildId: i.guildId, panelId: pid, host, port, username: name, version: i.fields.getTextInputValue('ver').trim() || null, autoStart: false, logIds: old?.logIds || [] };
      save();
      log(db.users[key], `${E(i.guildId, 'like')} Registered`, 0x57f287);
      return i.reply({ content: '✅ Registered! Press **Start Bot**.', flags: EPH });
    }
  } catch (e) {
    console.error(e);
    const msg = `❌ Error: \`${String(e.message).slice(0, 150)}\``;
    if (i.deferred && !i.replied) i.editReply(msg).catch(() => {});
    else if (i.isRepliable() && !i.replied) i.reply({ content: msg, flags: EPH }).catch(() => {});
  }
});

/* ---------------- boot ---------------- */
client.once('ready', async () => {
  console.log(`Logged in as ${client.user.tag}`);
  console.log('Panel images:', fs.existsSync(ASSET('banner.gif')) ? 'banner.gif OK' : 'banner.gif NOT FOUND', '|', fs.existsSync(ASSET('logo.png')) ? 'logo.png OK' : 'logo.png NOT FOUND');
  try {
    await new REST().setToken(DISCORD_TOKEN).put(Routes.applicationCommands(CLIENT_ID), { body: commands });
    console.log('Commands registered:', commands.map((c) => '/' + c.name).join(' '));
  } catch (e) { console.error('COMMAND REGISTER FAILED:', e.message, JSON.stringify(e.rawError?.errors || '')); }
  try { const app = await client.application.fetch(); appOwnerId = app.owner?.ownerId ?? app.owner?.id ?? null; } catch {}
  await syncEmojis();
  for (const k of Object.keys(db.users)) if (db.users[k].autoStart) enqueue(k);
});

process.on('unhandledRejection', (e) => console.error('unhandled', e));
process.on('uncaughtException', (e) => console.error('uncaught', e));
client.login(DISCORD_TOKEN);