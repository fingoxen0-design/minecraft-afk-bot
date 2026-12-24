const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'afkban-'));
const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('events');
const Minecraft247Bot = require('../bot');
const { parseBan, parseDuration } = require('../managers/banParser');
const { BOT_STATES } = require('../core/stateManager');

const BAN = 'Unable to connect to economy: You are banned from this server!\n\nBanned on: 2026-12-24\nBanned by: Console\nReason: Dodge screenshare\n\nExpires in: 20 hours, 5 minutes';
const sups = [];
test.after(() => sups.forEach(s => s.stop()));

function setup() {
  const sup = new Minecraft247Bot();
  sups.push(sup);
  const inst = sup.primaryBot;
  const bot = new EventEmitter();
  let quits = 0;
  const sent = [];
  Object.assign(bot, { username: 'Gotto', chat: m => sent.push(m), quit: () => { quits++; }, _client: new EventEmitter() });
  const sid = inst.sessionManager.startNewSession('t');
  inst.stateManager.setBotState(BOT_STATES.CONNECTING);
  inst.stateManager.setBotState(BOT_STATES.LOBBY);
  inst.bot = bot;
  inst.setupEvents(sid);
  return { sup, inst, bot, sent, quits: () => quits };
}

test('Ban xabarini o\'qiydi, o\'yinchi gapini ban deb olmaydi', () => {
  assert.deepEqual(parseBan(BAN), { durationMs: (20 * 60 + 5) * 60000, reason: 'Dodge screenshare', by: 'Console' });
  assert.equal(parseDuration('1 day, 2 hours'), 26 * 3600000);
  assert.equal(parseBan('You are permanently banned from this server!\nReason: Hack').durationMs, null);
  assert.equal(parseBan('LOYAL Troll:  You are banned from this server! Expires in: 9 days'), null);
  assert.equal(parseBan('itz_ua was temporarily banned by Console for 1 hour'), null);
});

test('Bandan keyin darrov chiqadi, qayta ulanmaydi, vaqti kelganda o\'zi kiradi', () => {
  const { sup, inst, bot, quits } = setup();
  inst.startQueueWait(80000);
  bot.emit('messagestr', BAN, 'system');
  assert.equal(quits(), 1);
  assert.equal(inst.bot, null);
  assert.equal(inst.status, 'banned');
  assert.equal(inst.recoveryManager.isVerifyingEconomy, false);
  assert.equal(inst.reconnectTimerId, null);
  const left = inst.getSummary().ban.until - Date.now();
  assert.ok(left > 20 * 3600000 && left < 20.2 * 3600000);

  inst.start(); // ban paytida ulanishga yo'l yo'q
  assert.equal(inst.bot, null);
  assert.equal(sup.handleWebAction('/api/bot/recover_afk').success, false);

  let starts = 0;
  inst.start = () => { starts++; };
  inst.checkBanExpiry();
  assert.equal(starts, 0);
  inst.ban.until = Date.now() - 1;
  inst.checkBanExpiry();
  inst.checkBanExpiry();
  assert.equal(starts, 1);
  assert.equal(inst.ban, null);
});

test('Qo\'lda to\'xtatilgan bot ban tugasa ham o\'zi kirmaydi', () => {
  const { inst, bot } = setup();
  bot.emit('messagestr', BAN, 'system');
  inst.stop();
  let starts = 0;
  inst.start = () => { starts++; };
  inst.ban.until = Date.now() - 1;
  inst.checkBanExpiry();
  assert.equal(starts, 0);
  assert.equal(inst.status, 'stopped');
  inst.clearBan();
});

test('Kick ko\'rinishidagi ban (JSON) ham taniladi, muddatsiz ban kutib turadi', () => {
  const { inst, bot } = setup();
  bot.emit('kicked', JSON.stringify({ text: '', extra: [{ text: 'You are banned from this server!\n' }, { text: 'Reason: Hack' }] }));
  assert.equal(inst.status, 'banned');
  assert.equal(inst.ban.until, null);
  inst.checkBanExpiry();
  assert.equal(inst.status, 'banned');
  inst.clearBan();
});

test('Faoliyat tarixi va ban hisoboti saqlanadi, takror ban loglarni o\'chirmaydi', () => {
  const { sup, inst, bot } = setup();
  sup.activity.banReport = null;
  const before = { ...sup.activity.stats };
  inst.currentServer = 'economy';
  bot.emit('messagestr', 'CHATGAMES • You received $15,000 for winning the chatgames', 'system');
  bot.emit('messagestr', '☠ Gotto was killed by 🗡 Fingoxenpro', 'system');
  bot.emit('messagestr', BAN, 'system');
  const s = sup.activity.stats;
  assert.equal(s.moneyWon - before.moneyWon, 15000);
  assert.equal(s.deaths - before.deaths, 1);
  assert.equal(s.bans - before.bans, 1);
  assert.deepEqual(sup.activity.events.slice(-3).map(e => e.type), ['win', 'death', 'ban']);
  const at = sup.activity.banReport.at;
  assert.ok(sup.activity.banReport.logs.some(l => l.message.includes('15,000')));

  sup.activity.flush();
  const again = setup();
  assert.equal(again.sup.activity.banReport.at, at);
  again.bot.emit('messagestr', BAN.replace('5 minutes', '3 minutes'), 'system');
  assert.equal(again.sup.activity.banReport.at, at);
  assert.equal(again.sup.activity.stats.bans, s.bans);
  again.inst.clearBan();
});

test('Dashboard: sozlamalar jonli o\'zgaradi va saqlanadi, noto\'g\'ri qiymat o\'tmaydi', () => {
  const { sup, inst } = setup();
  sup.handleWebAction('/api/settings', { chatGames: 'ha', gameDelaySec: 999, games: { math: false, hack: true }, owners: ['Yangi_Ega', '/op x'], autoGreen: false });
  const s = sup.settings.values;
  assert.equal(s.chatGames, true);
  assert.equal(s.gameDelaySec, 25);
  assert.equal(s.games.math, false);
  assert.equal('hack' in s.games, false);
  assert.deepEqual(s.owners, ['yangi_ega']);
  assert.equal(inst.chatManager.isOwner('Yangi_Ega'), true);
  assert.equal(inst.chatManager.isOwner('Fingoxenpro'), false);
  assert.equal(inst.chatGames.delayMs, 25000);
  const again = setup().sup.settings.values;
  assert.equal(again.autoGreen, false);
  sup.handleWebAction('/api/settings', { chatGames: true, gameDelaySec: 2, games: { math: true }, owners: ['fingoxenpro'], autoGreen: true });

  assert.equal(sup.handleWebAction('/api/bot/afk_timer', { delay: '45m' }).success, true);
  assert.equal(inst.getAfkInSec(), 2700);
  assert.equal(sup.handleWebAction('/api/bot/afk_timer', { delay: 'ertaga' }).success, false);
  sup.handleWebAction('/api/bot/afk_timer', { cancel: true });
  assert.equal(inst.getAfkInSec(), null);
  assert.equal(sup.getInventory().online, false);
});
