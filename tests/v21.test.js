const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'afkbot-'));
const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('events');
const Minecraft247Bot = require('../bot');
const ChatGames = require('../managers/chatGames');
const ChatManager = require('../managers/chatManager');
const { pickGreen } = require('../managers/menuManager');
const { BOT_STATES } = require('../core/stateManager');

const sups = [];
test.after(() => sups.forEach(s => s.stop()));
const wait = ms => new Promise(r => setTimeout(r, ms));

function setup() {
  const sup = new Minecraft247Bot();
  sups.push(sup);
  const inst = sup.primaryBot;
  inst.start = () => {};
  inst.chatGames.delayMs = 20;
  const sent = [], clicks = [];
  const bot = new EventEmitter();
  Object.assign(bot, {
    username: 'Gotto', chat: m => sent.push(m), quit() {}, _client: new EventEmitter(), currentWindow: null,
    clickWindow: async s => { clicks.push(s); }, closeWindow() { bot.closed = true; }
  });
  const sid = inst.sessionManager.startNewSession('t');
  for (const s of ['CONNECTING', 'LOBBY', 'VERIFYING_ECONOMY']) inst.stateManager.setBotState(BOT_STATES[s]);
  inst.bot = bot;
  inst.setupEvents(sid);
  inst.currentServer = 'economy';
  return { sup, inst, bot, sent, clicks, sid };
}

test('Matematika: AllaySMP logidagi haqiqiy savol-javoblar', () => {
  const real = {
    '-2 - 1': '-3', '5 - 6 - (-2) + 8': '9', '2 * 10': '20', '4 - 9': '-5', '6 - (-4) * 10': '46', '0 * -1 * 0': '-0',
    '-5 * -2': '10', '-4 * -1 - 5 + 0': '-1', '1 + 4 + 4 - (-2)': '11', '4 + 1 + (-5) * 7': '-30', '-5 + 8 + 5 * 10': '53',
    '8 + 0 + 5 * 4': '28', '-1 + 8': '7', '-5 - 8': '-13', '2 * -1 + 10 * 6': '58', '-4 * 10 - 2': '-42'
  };
  for (const [q, a] of Object.entries(real)) assert.equal(ChatGames.solveMath(q), a, q);
  for (const bad of ['Lime Bed', '5 / 0', '(2', 'process.exit()', '']) assert.equal(ChatGames.solveMath(bad), null);
});

test('Savolga chatda javob beradi, o\'yinchi xabarlariga yo\'q', async () => {
  const { bot, sent } = setup();
  const ask = (...l) => l.forEach(x => bot.emit('messagestr', x, 'system'));
  ask('⚑ CHATGAMES', 'Answer the math question', 'to receive exciting rewards!');
  bot.emit('messagestr', 'LOYAL Troll:  1 + 1', 'system');
  ask(' 6 - (-4) * 10');
  await wait(50);
  assert.deepEqual(sent, ['46']);
  ask('Answer the math question', '3 + 7', 'Steve correctly answered the equation');
  await wait(50);
  assert.deepEqual(sent, ['46']);
});

const item = (name, customName) => ({ name, customName });
const win = (slots, title = 'Menu') => ({ title, inventoryStart: slots.length, slots });

test('Yashil tugma: tasdiqni tanlaydi, savdo menyusiga tegmaydi', () => {
  const tp = win([null, item('red_stained_glass_pane', 'Cancel'), item('gray_stained_glass_pane'), item('lime_stained_glass_pane', 'Confirm')]);
  assert.equal(pickGreen(tp, '/tpaccept Fingoxenpro').slot, 3);
  assert.equal(pickGreen(win([item('lime_wool')]), '').slot, 0);
  assert.equal(pickGreen(win([item('red_wool')]), ''), null);
  assert.ok(pickGreen(win([item('lime_wool', 'Confirm')], 'Shard Shop'), '').skip);
  assert.ok(pickGreen(win([item('lime_wool', 'Confirm $5,000')]), '').skip);
  assert.ok(pickGreen(win([item('lime_wool', 'Confirm')]), '/shards').skip);
});

test('Menyu ochilsa yashil tugma bosiladi', async () => {
  const { bot, inst, clicks } = setup();
  inst.safeChat('/tpaccept Fingoxenpro', true);
  bot.currentWindow = win([item('red_wool', 'Deny'), item('lime_wool', 'Accept')]);
  bot.emit('windowOpen', bot.currentWindow);
  await wait(600);
  assert.deepEqual(clicks, [1]);
});

test('/home dan keyin joyida qoladi va restartda ham eslaydi, /afk qaytaradi', async () => {
  const { bot, inst, sent, sid } = setup();
  inst.safeChat('/afk', true);
  assert.equal(inst.status, 'afk_active');
  inst.safeChat('/home 1', true);
  assert.equal(inst.targetLocation, 'home');
  assert.equal(inst.isAfk, false);
  assert.equal(inst.afkManager.isAfkActive, false);
  bot.emit('messagestr', 'AFK • You exited to the afk area', 'system');
  inst.activateAfk(10, sid); // qayta ulanishdagi oqim
  await wait(50);
  assert.deepEqual(sent, ['/afk', '/home 1']);

  const again = setup().inst;
  assert.equal(again.targetLocation, 'home');
  again.safeChat('/afk', true);
  assert.equal(setup().inst.targetLocation, 'afk');
});

test('tpahere qabul qilinsa ko\'chgan joyida qoladi, oddiy tpa da AFK saqlanadi', () => {
  const { bot, inst, sent } = setup();
  inst.safeChat('/afk', true);
  bot.emit('messagestr', 'TPA • Fingoxenpro sent you a tpa request.', 'system');
  assert.equal(sent.at(-1), '/tpaccept Fingoxenpro');
  assert.equal(inst.targetLocation, 'afk');
  bot.emit('messagestr', 'TPA • Fingoxenpro sent you a tpahere request.', 'system');
  assert.equal(inst.targetLocation, 'tp');
  bot.emit('messagestr', 'TPA • Begona1 sent you a tpa request.', 'system');
  assert.equal(sent.filter(s => s.includes('Begona1')).length, 0);
  inst.safeChat('/afk', true);
});

test('Rank bilan yozilgan o\'yinchi xabari server xabari deb olinmaydi', () => {
  const cm = new ChatManager({ owners: ['fingoxenpro'] });
  for (const m of ['LOYAL Troll:  Shards: 1', 'ALLAY++ x_1:  kitpvp', '.Bedrock1:  practice']) assert.equal(cm.parseMessage(m).type, 'public_chat', m);
  assert.equal(cm.parseMessage('AFK • You have: ★9.1K Shard').type, 'system');
});

test('!afk hoziroq, !afk 12s/12h esa vaqtida; o\'zicha AFK ga qaytmaydi', () => {
  const { inst, bot, sent } = setup();
  const say = m => bot.emit('messagestr', `LOYAL Fingoxenpro:  ${m}`, 'system');
  const pd = Minecraft247Bot.parseDelay;
  assert.deepEqual(['', '12s', '30m', '12h', '5', 'abc', '0s', '999h'].map(pd), [0, 12000, 1800000, 43200000, 300000, null, null, 3596400000]);

  inst.safeChat('/home 1', true);
  inst.checkScheduledAfk();
  assert.deepEqual(sent, ['/home 1']);
  assert.equal(inst.getAfkInSec(), null);

  say('!afk 12h');
  assert.equal(inst.getAfkInSec(), 43200);
  inst.checkScheduledAfk();
  inst.safeChat('/home 2', true); // ko'chish taymerni buzmaydi
  assert.deepEqual(sent, ['/home 1', '/home 2']);
  assert.ok(setup().inst.getAfkInSec() > 43000, 'restartda ham saqlanadi');

  bot.emit('messagestr', 'LOYAL Begona:  !afk 1s', 'system');
  assert.ok(inst.getAfkInSec() > 43000);
  say('!afk 12s');
  assert.equal(inst.getAfkInSec(), 12);
  inst.afkAt = Date.now() - 1;
  inst.checkScheduledAfk();
  inst.checkScheduledAfk();
  assert.deepEqual(sent, ['/home 1', '/home 2', '/afk']);
  assert.equal(inst.getAfkInSec(), null);

  inst.safeChat('/home 1', true);
  say('!afk 5m');
  say('!afk');
  assert.equal(sent.at(-1), '/afk');
  assert.equal(inst.getAfkInSec(), null);
});

test('"Guess the correct number 1-15" da oraliqdan bitta son yozadi, matematika buzilmaydi', async () => {
  const { bot, sent } = setup();
  const ask = (...l) => l.forEach(x => bot.emit('messagestr', x, 'system'));
  ask('Guess the correct number', 'to receive exciting rewards!', '1-15');
  await wait(50);
  assert.equal(sent.length, 1);
  assert.ok(Number(sent[0]) >= 1 && Number(sent[0]) <= 15);
  ask('Answer the math question', 'to receive exciting rewards!', '1-15');
  await wait(50);
  assert.equal(sent[1], '-14');
  ask('Guess the correct number', '1-15', 'Friz_wwwww correctly guessed the number');
  await wait(50);
  assert.equal(sent.length, 2);
});

test('So\'z o\'yinlari va trivia: logdagi haqiqiy savollar', async () => {
  const cases = [
    ['Type the given word correctly', 'DxwPd4I', 'DxwPd4I'],
    ['Unreverse the given word', 'q83HKLosF3', '3FsoLKH38q'],
    ['Unscramble the given word', 'eondoW rowdS', 'Wooden Sword'],
    ['Unscramble the given word', 'Aidloarml', 'Armadillo'],
    ['Fill in the missing letters', '_axed _e__her__ C_p___ Bulb', 'Waxed Weathered Copper Bulb'],
    ['Answer the Minecraft trivia question', 'How many minecart types are there?', '4']
  ];
  for (const [prompt, q, a] of cases) {
    const { bot, sent } = setup();
    for (const l of ['⚑ CHATGAMES', prompt, 'to receive exciting rewards!', 'HOMES • Teleporting in 5 seconds', q]) bot.emit('messagestr', l, 'system');
    await wait(50);
    assert.deepEqual(sent, [a], q);
  }
});

test('Bilmagan savolga jim turadi, javobini o\'rganib keyingi safar yozadi', async () => {
  const { bot, sent } = setup();
  const ask = (...l) => l.forEach(x => bot.emit('messagestr', x, 'system'));
  ask('Answer the Minecraft trivia question', 'Yangi savol?');
  await wait(50);
  assert.deepEqual(sent, []);
  ask('Steve correctly answered the question', 'and won in 3.13 seconds!', 'The answer was: 42');
  const next = setup();
  for (const l of ['Answer the Minecraft trivia question', 'Yangi savol?']) next.bot.emit('messagestr', l, 'system');
  await wait(50);
  assert.deepEqual(next.sent, ['42']);
});
