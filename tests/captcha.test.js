const test = require('node:test');
const assert = require('node:assert');
const EventEmitter = require('events');
const Minecraft247Bot = require('../bot');
const { createMapPng } = require('../captchaImage');
const { BOT_STATES } = require('../core/stateManager');

const supervisors = [];
test.after(() => supervisors.forEach(s => s.stop()));

function setup() {
  const sup = new Minecraft247Bot();
  supervisors.push(sup);
  const inst = sup.primaryBot;
  inst.start = () => {};
  inst.password = 'testpass';
  const sent = [];
  const bot = new EventEmitter();
  Object.assign(bot, { username: 'Gotto', chat: m => sent.push(m), quit: () => {}, _client: new EventEmitter() });
  const sid = inst.sessionManager.startNewSession('test');
  inst.stateManager.setBotState(BOT_STATES.CONNECTING);
  inst.bot = bot;
  inst.setupEvents(sid);
  const map = Buffer.alloc(128 * 128, 34);
  map[500] = 65;
  return { sup, inst, bot, sent, packet: { columns: 128, rows: 128, data: map } };
}

test('createMapPng yaroqli PNG qaytaradi', () => {
  const png = createMapPng(128, 128, Buffer.alloc(128 * 128, 34), 2);
  assert.deepStrictEqual([...png.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
});

test('Captcha dashboardga chiqadi, kutilayotganda /login ketmaydi, kodni egasi yuboradi', async () => {
  const { sup, inst, bot, sent, packet } = setup();
  bot.emit('spawn');
  bot._client.emit('packet', packet, { name: 'map' });
  assert.strictEqual(inst.getSummary().is_captcha_pending, true);
  assert.ok(Buffer.isBuffer(inst.lastCaptchaPng));
  await new Promise(r => setTimeout(r, 2200));
  assert.deepStrictEqual(sent, []);

  assert.strictEqual(sup.handleWebAction('/api/captcha/solve', { code: '/op me' }).success, false);
  assert.strictEqual(sup.handleWebAction('/api/captcha/solve', { code: 'aB3x', bot: 'Gotto' }).success, true);
  assert.strictEqual(inst.isCaptchaPending, false);
  await new Promise(r => setTimeout(r, 3200));
  assert.deepStrictEqual(sent, ['aB3x', '/login testpass']);
});

test('Economy ichidagi map art captcha hisoblanmaydi', () => {
  const { inst, bot, packet } = setup();
  inst.currentServer = 'economy';
  bot._client.emit('packet', packet, { name: 'map' });
  assert.strictEqual(inst.isCaptchaPending, false);
});

test('Navbat vaqti isbotsiz tugasa, AFK aktiv deb ko\'rsatilmaydi', async () => {
  const { inst } = setup();
  inst.stateManager.setBotState(BOT_STATES.LOBBY);
  inst.startQueueWait(30);
  await new Promise(r => setTimeout(r, 80));
  assert.strictEqual(inst.isQueueWaiting, false);
  assert.strictEqual(inst.isAfk, false);
  assert.notStrictEqual(inst.status, 'afk_active');
  assert.strictEqual(inst.recoveryManager.isVerifyingEconomy, true);
});

test('Action bar AFK ni tasdiqlaydi, o\'yinchi chati esa balansni o\'zgartira olmaydi', () => {
  const { sup, inst, bot } = setup();
  bot._client.emit('packet', { text: 'AFK • You have: ★7.2K Shard' }, { name: 'action_bar' });
  assert.strictEqual(sup.shardTracker.state.total_shards, 7200);
  inst.isAfk = true;
  assert.strictEqual(inst.getSummary().afk_verified, true);
  bot.emit('messagestr', 'Troll: Shards: 1', 'chat');
  assert.strictEqual(sup.shardTracker.state.total_shards, 7200);
});

test('Captcha kickidan keyin kutish 30 daqiqagacha uzayadi', () => {
  const { inst, bot } = setup();
  const delays = [];
  inst.scheduleReconnect = d => delays.push(d);
  inst.cleanup = () => {};
  for (let i = 0; i < 7; i++) bot.emit('kicked', 'captcha failed');
  assert.strictEqual(delays[0], 120000);
  assert.strictEqual(delays[6], 30 * 60000);
});
