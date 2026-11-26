const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const RealMinecraft247Bot = require('../bot');

// Track every supervisor created so timers/sockets are released at the end
const createdBots = [];
class Minecraft247Bot extends RealMinecraft247Bot {
  constructor(...args) {
    super(...args);
    // Never open a real Minecraft connection from unit tests
    this.bots.forEach(b => { b.start = () => {}; });
    createdBots.push(this);
  }
}

test.after(() => {
  createdBots.forEach(b => b.stop());
});

const testVoteState = path.resolve(__dirname, 'test_bot_vote_state.json');

function cleanup() {
  if (fs.existsSync(testVoteState)) fs.unlinkSync(testVoteState);
  if (fs.existsSync(`${testVoteState}.tmp`)) fs.unlinkSync(`${testVoteState}.tmp`);
}

test('Minecraft247Bot - initialization and status', () => {
  cleanup();
  const bot = new Minecraft247Bot({ voteStateFile: testVoteState });
  const status = bot.getSystemStatus();

  assert.strictEqual(status.bot.status, 'stopped');
  assert.strictEqual(status.bot.username, 'Gotto');
  assert.strictEqual(status.bot.host, 'allaysmp.pro');
  assert.strictEqual(status.vote.total_slots, 4);

  // Bot assertions
  assert.ok(Array.isArray(status.bots));
  assert.strictEqual(status.bots.length, 1);
  assert.strictEqual(status.bots[0].username, 'Gotto');
  cleanup();
});

test('Minecraft247Bot - web actions routing and shards', () => {
  cleanup();
  const bot = new Minecraft247Bot({ voteStateFile: testVoteState });

  // Test vote recording via web action
  const voteRes = bot.handleWebAction('/api/vote/record', { vote_id: 1 });
  assert.strictEqual(voteRes.success, true);
  assert.strictEqual(bot.tracker.isTimeToVote(1), false);

  // Test chat when bot offline
  const chatRes = bot.handleWebAction('/api/bot/chat', { text: 'Hello' });
  assert.strictEqual(chatRes.success, false);

  // Test set url
  const urlRes = bot.handleWebAction('/api/vote/set_url', { vote_id: 2, url: 'https://test2.com', name: 'Server 2' });
  assert.strictEqual(urlRes.success, true);
  assert.strictEqual(bot.tracker.getVoteUrl(2), 'https://test2.com');

  // Test recover_afk action (mock start to prevent real network connection in unit test)
  bot.primaryBot.start = () => {};
  const recoverRes = bot.handleWebAction('/api/bot/recover_afk', {});
  assert.strictEqual(recoverRes.success, true);

  // Test shards check & add actions
  const shardAddRes = bot.handleWebAction('/api/shards/add', { amount: 20 });
  assert.strictEqual(shardAddRes.success, true);
  assert.ok(bot.shardTracker.state.total_shards >= 6120);

  const status = bot.getSystemStatus();
  assert.ok(status.shards);
  assert.strictEqual(typeof status.shards.total, 'number');

  bot.stop();
  cleanup();
});

test('SingleBotInstance - Velocity queue protection blocks chat and allows force', () => {
  const bot = new Minecraft247Bot();
  const instance = bot.primaryBot;

  // Mock bot chat
  let lastChat = '';
  instance.bot = {
    chat: (msg) => { lastChat = msg; }
  };

  // Initially not in queue
  assert.strictEqual(instance.isQueueWaiting, false);
  const ok1 = instance.safeChat('test message 1');
  assert.strictEqual(ok1, true);
  assert.strictEqual(lastChat, 'test message 1');

  // Start queue wait
  instance.startQueueWait(80000);
  assert.strictEqual(instance.isQueueWaiting, true);
  assert.strictEqual(instance.status, 'in_queue');

  // Safe chat must be blocked without force to prevent velocity kick
  const ok2 = instance.safeChat('hello during queue');
  assert.strictEqual(ok2, false);
  assert.strictEqual(lastChat, 'test message 1'); // Did not change

  // Forced chat is allowed
  const ok3 = instance.safeChat('forced command', true);
  assert.strictEqual(ok3, true);
  assert.strictEqual(lastChat, 'forced command');

  // Summary reflects queue
  const summary = instance.getSummary();
  assert.strictEqual(summary.is_queue_waiting, true);
  assert.ok(summary.queue_remaining_seconds > 0 && summary.queue_remaining_seconds <= 80);

  // Cleanup resets queue state and currentServer to lobby
  instance.cleanup();
  assert.strictEqual(instance.isQueueWaiting, false);
  assert.strictEqual(instance.currentServer, 'lobby');
});

test('Minecraft247Bot - clean text extraction from NBT/Compound', () => {
  const extractCleanText = Minecraft247Bot.extractCleanText;
  assert.ok(typeof extractCleanText === 'function');

  const compound1 = {
    text: {
      type: 'compound',
      value: {
        color: { type: 'string', value: 'red' },
        text: { type: 'string', value: 'You are already logged in!' }
      }
    }
  };
  assert.strictEqual(extractCleanText(compound1), 'You are already logged in!');

  const emptyCompound = { text: { type: 'string', value: '' } };
  assert.strictEqual(extractCleanText(emptyCompound), '');

  const formattedStr = '§aWELCOME§r to §6AllaySMP!';
  assert.strictEqual(extractCleanText(formattedStr), 'WELCOME to AllaySMP!');
});

test('Minecraft247Bot - normalizeCommand cleans legacy telegram /cmd, /say and adds leading slash', () => {
  const normalize = Minecraft247Bot.normalizeCommand;
  assert.ok(typeof normalize === 'function');

  // Telegram /cmd leftovers
  assert.strictEqual(normalize('/cmd tpaccept'), '/tpaccept');
  assert.strictEqual(normalize('/cmd home 1'), '/home 1');
  assert.strictEqual(normalize('/CMD /home 1'), '/home 1');
  assert.strictEqual(normalize('/cmd'), '');

  // Telegram /say leftovers
  assert.strictEqual(normalize('/say salom do\'stlar'), 'salom do\'stlar');

  // Known commands missing leading slash
  assert.strictEqual(normalize('home 1'), '/home 1');
  assert.strictEqual(normalize('tpaccept'), '/tpaccept');
  assert.strictEqual(normalize('afk'), '/afk');
  assert.strictEqual(normalize('tpa Fingoxenpro'), '/tpa Fingoxenpro');
  assert.strictEqual(normalize('spawn'), '/spawn');
  assert.strictEqual(normalize('balance'), '/balance');

  // Normal chat or already slashed commands
  assert.strictEqual(normalize('/home 1'), '/home 1');
  assert.strictEqual(normalize('/tpahere Fingoxenpro'), '/tpahere Fingoxenpro');
  assert.strictEqual(normalize(''), '');
});
