/**
 * Minecraft 24/7 Multi-Bot Supervisor powered by Mineflayer (Pure Node.js)
 * Architecture:
 * - 11-State Finite State Machine (core/stateManager.js)
 * - Session ID & Stale Timer Invalidation (core/sessionManager.js)
 * - Priority Command Queue with Velocity Proxy Queue-Lock (core/commandQueue.js)
 * - Unified Chat, Ranks, Deduplication, TPA & Owner Auth (managers/chatManager.js)
 * - Exponential Backoff Reconnect & Practice/KitPvP Fallback (managers/recoveryManager.js)
 * - AFK Pool Verification, Shard Stall Monitor & Gentle Anti-Kick (managers/afkManager.js)
 * - Real-Time Dashboard UI with Progress Bar, Shards & Web Actions (webServer.js)
 */

const crypto = require('crypto');
const mineflayer = require('mineflayer');
const config = require('./config');
const VoteTracker = require('./voteTracker');
const ShardTracker = require('./shardTracker');
const { WebServer, globalLogBuffer } = require('./webServer');
const { createMapPng } = require('./captchaImage');

// Core modullar
const { StateManager, BOT_STATES, SERVER_STATES, CONNECTION_STATES, AFK_STATES } = require('./core/stateManager');
const SessionManager = require('./core/sessionManager');
const { CommandQueue, PRIORITY } = require('./core/commandQueue');

// Menejerlar
const ChatManager = require('./managers/chatManager');
const RecoveryManager = require('./managers/recoveryManager');
const AfkManager = require('./managers/afkManager');
const ChatGames = require('./managers/chatGames');
const { pickGreen } = require('./managers/menuManager');
const { parseBan } = require('./managers/banParser');
const ActivityLog = require('./core/activityLog');
const Settings = require('./core/settings');
const { readJson, writeJson } = require('./core/jsonStore');

const STATE_FILE = 'bot_state.json';
// Botni ko'chiradigan buyruqlar: shundan keyin bot o'sha yerda qoladi, /afk ga qaytmaydi
const MOVE_COMMAND = /^\/(home|homes|spawn|warp|rtp|tpa|tpahere|back|team\s+home|clan\s+home)\b/i;
const CAPTCHA_TIMEOUT_MS = 60000;
// Server muddatni daqiqagacha yaxlitlaydi: erta kirib qolmaslik uchun zaxira
const BAN_MARGIN_MS = 90000;
const RATE_KICK = /antibot|too fast|captcha|checked/i;

process.on('uncaughtException', (err) => {
  const msg = err ? (err.message || String(err)) : '';
  if (err && (err.name === 'PartialReadError' || msg.includes('PartialReadError') || msg.includes('timed out after') || msg.includes('Missing characters') || msg.includes('ECONNRESET'))) {
    return;
  }
  console.error('[UncaughtException]', err ? err.message : err);
});

// Minecraft NBT/Compound matnlaridan toza, tushunarli matnni ajratib olish
function extractCleanText(obj) {
  if (!obj) return '';
  if (typeof obj === 'string') {
    return obj.replace(/§[0-9a-fk-or]/gi, '').trim();
  }
  if (typeof obj === 'number' || typeof obj === 'boolean') {
    return String(obj);
  }
  if (Array.isArray(obj)) {
    return obj.map(extractCleanText).filter(Boolean).join('');
  }
  if (typeof obj === 'object') {
    let res = '';
    if (obj.text && typeof obj.text === 'string') {
      res += obj.text.replace(/§[0-9a-fk-or]/gi, '');
    } else if (obj.text) {
      res += extractCleanText(obj.text);
    }
    if (obj.value) {
      res += extractCleanText(obj.value);
    }
    if (obj.extra) {
      res += extractCleanText(obj.extra);
    }
    return res.trim();
  }
  return '';
}

// Buyruq va chatlarni tozalash, Telegram /cmd, /say qoldiqlarini to'g'rilash
function normalizeCommand(raw) {
  let str = String(raw || '').trim();
  if (!str) return '';

  if (/^\/cmd\s+/i.test(str)) {
    str = str.replace(/^\/cmd\s+/i, '').trim();
  } else if (/^\/cmd$/i.test(str)) {
    return '';
  }

  if (/^\/say\s+/i.test(str)) {
    str = str.replace(/^\/say\s+/i, '').trim();
  }

  if (/^(home(\s+\d+)?|spawn|afk|tpaccept|tpa(\s+.*)?|balance|pay(\s+.*)?|sethome(\s+.*)?)$/i.test(str)) {
    if (!str.startsWith('/')) {
      str = '/' + str;
    }
  }

  return str;
}

// "12s", "30m", "12h" -> ms; bo'sh -> 0 (hoziroq); xato -> null. Faqat raqam = daqiqa
function parseDelay(text) {
  if (!text) return 0;
  const m = /^(\d{1,5})(s|m|h)?$/i.exec(text);
  if (!m || Number(m[1]) === 0) return null;
  return Number(m[1]) * { s: 1000, m: 60000, h: 3600000 }[(m[2] || 'm').toLowerCase()];
}

class SingleBotInstance {
  constructor(account, supervisor) {
    this.account = account;
    this.username = account.username;
    this.password = account.password;
    this.supervisor = supervisor;
    this.settings = supervisor.settings.values;
    this.money = null;

    this.bot = null;
    this.health = 20;
    this.food = 20;
    this.startedAt = null;
    this.lastMessage = '';
    this.manualStopped = false;
    // Oxirgi joy: 'afk' yoki bot ko'chgan joy. Qayta ulanganda va restartda ham saqlanadi
    const saved = readJson(STATE_FILE, {})[this.username] || {};
    this.targetLocation = typeof saved.location === 'string' ? saved.location : 'afk';
    this.lastMoveCommand = typeof saved.command === 'string' ? saved.command : '/afk';
    this.afkAt = Number(saved.afkAt) || null;
    this.afkAtTimer = null;
    // Ban: {until: ms | null (muddatsiz), since, reason, by}
    this.ban = saved.ban && typeof saved.ban === 'object' ? saved.ban : null;
    this.lastCommand = '';
    this.lastTpaHereAt = 0;

    this.chatGames = new ChatGames({ delayMs: this.settings.gameDelaySec * 1000 });
    this.chatGames.on('answer', ({ kind, question, answer }) => {
      if (!this.settings.chatGames || !this.settings.games[kind]) return;
      if (!this.bot || this.isQueueWaiting || this.isCaptchaPending || this.currentServer !== config.MC_SUBSERVER) return;
      console.log(`[Mineflayer:${this.username}] 🧮 ChatGame (${kind}): ${question} → ${answer}`);
      this.count('gamesAnswered');
      this.note('game', `Javob yozdi (${kind}): ${question} → ${answer}`);
      this.safeChat(answer);
    });
    this.chatGames.on('unknown', ({ kind, question }) => {
      console.log(`[Mineflayer:${this.username}] ❔ ChatGame (${kind}) javobini bilmayman: ${question}`);
    });
    this.chatGames.on('learned', ({ kind, question, answer }) => {
      console.log(`[Mineflayer:${this.username}] 📚 Yangi javob o'rganildi (${kind}): ${question} → ${answer}`);
    });

    // 1. 11-Holatli State Machine
    this.stateManager = new StateManager(BOT_STATES.STOPPED);

    // 2. Session Manager (Eski taymerlarni yo'q qilish)
    this.sessionManager = new SessionManager();

    // 3. Priority Command Queue (Velocity Queue-lock)
    this.commandQueue = new CommandQueue({
      minIntervalMs: 1500,
      sendFn: (cmd, item) => this.dispatchChat(cmd, item)
    });

    // 4. Chat Manager (Rang kodlari, deduplikatsiya, TPA va egasi autentifikatsiyasi)
    this.chatManager = new ChatManager({
      botUsername: this.username,
      owners: this.settings.owners
    });

    // 5. Recovery Manager (Exponential backoff & Practice fallback)
    this.recoveryManager = new RecoveryManager({
      initialDelayMs: 15000,
      maxDelayMs: 300000,
      backoffFactor: 2.0
    });

    // Qayta ulanish himoyasi: bir vaqtda faqat bitta taymer, ulanishlar orasida minimal oraliq
    this.reconnectTimerId = null;
    this.lastConnectAttemptAt = 0;
    this.minConnectGapMs = 30000;
    this.lobbyRecoveryPending = false;
    this.lastAutoCommand = null;
    this.lastAutoCommandAt = 0;

    // 6. AFK Manager (AFK verification & gentle anti-kick)
    this.afkManager = new AfkManager({
      stallThresholdMs: 12 * 60 * 1000,
      antiKickIntervalMs: 4 * 60 * 1000
    });

    // Velocity Proxy Navbat parametrlari (orqaga moslik uchun)
    this.isQueueWaiting = false;
    this.queueStartedAt = null;
    this.queueDurationMs = 80000;
    this.queueTimer = null;

    // Ping & Network State
    this.measuredPing = 35;
    this.pingInterval = null; // start() da ishga tushadi (require/konstruktor tarmoqqa ulanmasligi uchun)

    // Captcha & Safety State
    this.hasLoggedIn = false;
    this.isCaptchaPending = false;
    this.lastCaptchaPng = null;
    this.lastMapHash = null;
    this.captchaId = 0;
    this.captchaTimer = null;
    this.captchaKicks = 0;
    this.loginFlowTimer = null;
    this.afkTimer = null;

    this.initEventWiring();
  }

  // Getters for backwards compatibility
  get status() {
    if (this.ban && this.stateManager.botState !== BOT_STATES.STOPPED) return 'banned';
    if (this.isQueueWaiting) return 'in_queue';
    const bState = this.stateManager.botState;
    if (bState === BOT_STATES.AFK_ACTIVE) return 'afk_active';
    if (bState === BOT_STATES.STOPPED) return 'stopped';
    if (bState === BOT_STATES.CONNECTING) return 'connecting';
    if (bState === BOT_STATES.AUTHENTICATING) return 'connecting';
    if (bState === BOT_STATES.LOBBY) return 'logged_in';
    if (bState === BOT_STATES.QUEUE_WAIT) return 'in_queue';
    if (bState === BOT_STATES.VERIFYING_ECONOMY) return 'in_economy';
    if (bState === BOT_STATES.RECOVERING) return 'reconnecting';
    return bState.toLowerCase();
  }

  set status(val) {
    // Orqaga moslik uchun setter
    if (val === 'stopped') this.stateManager.setBotState(BOT_STATES.STOPPED);
    else if (val === 'connecting') this.stateManager.setBotState(BOT_STATES.CONNECTING);
    else if (val === 'in_queue') this.stateManager.setBotState(BOT_STATES.QUEUE_WAIT);
    else if (val === 'afk_active') this.stateManager.setBotState(BOT_STATES.AFK_ACTIVE);
    else if (val === 'logged_in') this.stateManager.setBotState(BOT_STATES.LOBBY);
  }

  get currentServer() {
    return this.stateManager.serverState;
  }

  set currentServer(val) {
    this.stateManager.setServerState(val);
  }

  get isAfk() {
    return this.stateManager.afkState === AFK_STATES.ACTIVE;
  }

  set isAfk(val) {
    this.stateManager.setAfkState(val ? AFK_STATES.ACTIVE : AFK_STATES.INACTIVE);
  }

  initEventWiring() {
    // 1. Chat Manager hodisalari
    this.chatManager.on('ownerCommand', (data) => {
      console.log(`[Mineflayer:${this.username}] [OWNER_CMD] ${data.sender} dan buyruq: ${data.command} (${data.raw})`);
      this.note('owner', `${data.sender} buyrug'i: ${data.raw}`);
      if (data.command === 'afk') {
        const delayMs = parseDelay(data.args.join(''));
        if (delayMs === 0) {
          this.safeChat('/afk', true);
        } else if (delayMs) {
          this.scheduleAfk(delayMs);
          console.log(`[Mineflayer:${this.username}] ⏰ ${data.args.join('')} dan keyin AFK ga qaytadi.`);
        } else {
          console.log(`[Mineflayer:${this.username}] ⚠️ Vaqt tushunarsiz: "${data.raw}". Masalan: !afk 12s, !afk 30m, !afk 12h`);
        }
      } else if (data.command === 'tp' || data.command === 'tpa') {
        const target = data.args[0] || data.sender;
        this.safeChat(`/tpa ${target}`, true);
      } else if (data.command === 'tpaccept') {
        this.safeChat('/tpaccept', true);
      }
    });

    this.chatManager.on('tpaRequest', (data) => {
      if (data.isOwner) {
        console.log(`[Mineflayer:${this.username}] 🛡️ Egasi (${data.sender}) dan TPA so'rovi qabul qilinmoqda`);
        this.note('tp', `${data.sender} ning ${data.here ? 'tpahere' : 'tpa'} so'rovini qabul qildi`);
        if (data.here) this.lastTpaHereAt = Date.now();
        this.safeChat(`/tpaccept ${data.sender}`, true);
      } else {
        console.log(`[Mineflayer:${this.username}] ⚠️ Begona o'yinchi (${data.sender}) dan TPA so'rovi e'tiborsiz qoldirildi.`);
      }
    });

    this.chatManager.on('practiceSignal', (data) => {
      console.warn(`[Mineflayer:${this.username}] 🚨 Practice/Hub xabari aniqlandi: "${data.clean}"`);
      // AFK hovuzi yaqinda tasdiqlangan bo'lsa, bu shunchaki e'lon
      if (this.afkManager.hasRecentProof()) return;
      this.recoveryManager.handlePracticeDetected(this);
    });

    // 2. AFK Manager hodisalari
    this.afkManager.on('shardStallDetected', () => {
      console.warn(`[Mineflayer:${this.username}] ⚠️ AFK hovuzida shard to'xtab qolgan, qayta /afk yuborilmoqda...`);
      this.safeChat('/afk', true);
    });
    this.afkManager.on('afkLost', () => {
      console.warn(`[Mineflayer:${this.username}] ⚠️ /afk yordam bermadi, qayta ulanilmoqda.`);
      this.reconnect(3000, 'afk_lost');
    });
    this.afkManager.on('requestShardCheck', () => {
      if (this.isAfk && !this.afkManager.hasRecentProof() && !this.lobbyRecoveryPending && this.currentServer === config.MC_SUBSERVER && !this.commandQueue.isQueueLocked()) {
        console.log(`[Mineflayer:${this.username}] Avtomatik Shard balansi yangilanmoqda (/shards)...`);
        this.safeChat('/shards', true);
      }
    });

    // 3. Recovery Manager hodisalari
    this.recoveryManager.on('economyVerificationFailed', () => {
      console.warn(`[Mineflayer:${this.username}] ⚠️ Economy serveriga kirish tasdiqlanmadi (timeout). Qayta ulanish boshlanmoqda.`);
      this.reconnect(this.recoveryManager.getBackoffDelay(), 'economy_verification_timeout');
    });
  }

  startPingMeasurement(intervalMs = 8000) {
    if (this.pingInterval) return;
    const net = require('net');
    const measure = () => {
      const start = Date.now();
      const s = net.connect({ host: config.MC_HOST, port: config.MC_PORT, timeout: 3500 }, () => {
        this.measuredPing = Math.max(1, Date.now() - start);
        s.destroy();
      });
      s.on('error', () => { s.destroy(); });
      s.on('timeout', () => { s.destroy(); });
    };
    measure();
    this.pingInterval = setInterval(measure, intervalMs);
  }

  getPing() {
    if (this.bot) {
      if (this.bot.player && typeof this.bot.player.ping === 'number' && this.bot.player.ping > 0) {
        return this.bot.player.ping;
      }
      if (this.bot._client && typeof this.bot._client.latency === 'number' && this.bot._client.latency > 0) {
        return Math.round(this.bot._client.latency);
      }
    }
    return this.measuredPing || 35;
  }

  getSummary() {
    const uptimeSec = this.startedAt && this.stateManager.botState !== BOT_STATES.STOPPED
      ? Math.floor((Date.now() - this.startedAt) / 1000)
      : 0;

    const fsmState = this.stateManager.getState();
    const sessionStats = this.sessionManager.getSessionStats();
    const queueStatus = this.commandQueue.getStatus();

    return {
      username: this.username,
      status: this.status,
      ping: this.getPing(),
      bot_state: fsmState.botState,
      server_state: fsmState.serverState,
      connection_state: fsmState.connectionState,
      afk_state: fsmState.afkState,
      current_server: fsmState.serverState,
      is_afk: this.isAfk,
      is_queue_waiting: queueStatus.isLocked,
      queue_remaining_seconds: queueStatus.lockRemainingSec,
      queue_duration_ms: this.queueDurationMs,
      session_id: sessionStats.currentSessionId,
      session_uptime_sec: sessionStats.sessionUptimeSec,
      health: this.health,
      food: this.food,
      uptime: uptimeSec,
      target_location: this.targetLocation,
      money: this.money,
      level: (this.bot && this.bot.experience && this.bot.experience.level) || 0,
      level_progress: (this.bot && this.bot.experience && this.bot.experience.progress) || 0,
      state_since: this.stateManager.lastStateChange,
      ban: this.ban ? { until: this.ban.until, since: this.ban.since, reason: this.ban.reason, by: this.ban.by } : null,
      afk_in_sec: this.getAfkInSec(),
      afk_at: this.afkAt,
      last_message: this.lastMessage,
      started_at: this.startedAt,
      is_captcha_pending: this.isCaptchaPending,
      captcha_id: this.captchaId,
      afk_verified: this.isAfk && this.afkManager.hasRecentProof(),
      server: this.currentServer,
      host: config.MC_HOST,
      position: (this.bot && this.bot.entity && this.bot.entity.position) ? {
        x: Math.round(this.bot.entity.position.x),
        y: Math.round(this.bot.entity.position.y),
        z: Math.round(this.bot.entity.position.z)
      } : null,
      reconnect_retry_count: this.recoveryManager.retryCount,
      players: (this.bot && this.bot.players) ? Object.keys(this.bot.players).length : 0,
      nearby_players: (this.bot && this.bot.entities) ? Object.values(this.bot.entities)
        .filter(e => e.type === 'player' && e.username && e.username !== this.username && this.bot.entity && e.position)
        .map(e => ({
          username: e.username,
          distance: Math.round(this.bot.entity.position.distanceTo(e.position))
        })) : []
    };
  }

  dispatchChat(command, item) {
    if (!this.bot || typeof this.bot.chat !== 'function') {
      return;
    }
    try {
      this.bot.chat(command);
      this.noteCommand(command);
      if (/^\/(shards|afk)\b/i.test(command)) {
        this.lastAutoCommand = command;
        this.lastAutoCommandAt = Date.now();
      }
      // Parolni loglarda yashirish
      const safeLog = command.replace(/^(\/(?:login|l|register|reg|changepassword)\s+).*/i, '$1****');
      console.log(`[Mineflayer:${this.username}] [CHAT_OUT] ${safeLog}`);
    } catch (err) {
      console.error(`[Mineflayer:${this.username}] Chat yuborishda xatolik:`, err.message);
    }
  }

  // Oxirgi joylashuv buyrug'ini eslab qolish
  noteCommand(command) {
    if (!command.startsWith('/')) return;
    this.lastCommand = command;
    if (/^\/afk\b/i.test(command)) {
      this.scheduleAfk(null);
      this.setLocation('afk', '/afk');
      if (this.currentServer === config.MC_SUBSERVER) {
        this.isAfk = true;
        if (this.stateManager.botState !== BOT_STATES.AFK_ACTIVE) {
          this.stateManager.setBotState(BOT_STATES.ACTIVATING_AFK, 'afk_command');
          this.stateManager.setBotState(BOT_STATES.AFK_ACTIVE, 'afk_command');
        }
        if (!this.afkManager.isAfkActive) this.afkManager.startMonitoring();
      }
      return;
    }
    const move = MOVE_COMMAND.exec(command);
    const tpaHere = /^\/tpaccept\b/i.test(command) && Date.now() - this.lastTpaHereAt < 120000;
    // /tpahere boshqani chaqiradi, bot joyidan qo'zg'almaydi
    if (tpaHere || (move && !/^tpahere$/i.test(move[1]))) {
      this.lastTpaHereAt = 0;
      this.setLocation(tpaHere || /^tpa$/i.test(move[1]) ? 'tp' : move[1].toLowerCase(), command);
    }
  }

  setLocation(location, command) {
    if (location !== 'afk') {
      if (this.afkTimer) {
        this.sessionManager.clearTimeout(this.afkTimer);
        this.afkTimer = null;
      }
      this.afkManager.stopMonitoring();
      if (this.isAfk) {
        this.isAfk = false;
        this.stateManager.setBotState(BOT_STATES.VERIFYING_ECONOMY, 'moved');
      }
    }
    if (location === this.targetLocation && command === this.lastMoveCommand) return;
    this.targetLocation = location;
    this.lastMoveCommand = command;
    console.log(`[Mineflayer:${this.username}] 📍 Joy eslab qolindi: ${location} (${command})`);
    this.note(location === 'afk' ? 'afk' : 'tp', location === 'afk' ? 'AFK rejimiga o\'tdi' : `Ko'chdi: ${command}`);
    this.saveState();
  }

  saveState() {
    const all = readJson(STATE_FILE, {});
    all[this.username] = { location: this.targetLocation, command: this.lastMoveCommand, afkAt: this.afkAt, ban: this.ban };
    writeJson(STATE_FILE, all);
  }

  // "!afk 12h": belgilangan vaqtda bir marta /afk (null = bekor)
  scheduleAfk(delayMs) {
    const afkAt = delayMs ? Date.now() + delayMs : null;
    if (afkAt === this.afkAt) return;
    this.afkAt = afkAt;
    this.saveState();
  }

  getAfkInSec() {
    return this.afkAt ? Math.max(0, Math.ceil((this.afkAt - Date.now()) / 1000)) : null;
  }

  checkScheduledAfk() {
    if (!this.afkAt || Date.now() < this.afkAt) return;
    if (!this.bot || this.isQueueWaiting || this.isCaptchaPending || this.lobbyRecoveryPending || this.currentServer !== config.MC_SUBSERVER) return;
    console.log(`[Mineflayer:${this.username}] ⏰ Belgilangan vaqt keldi, AFK hovuziga qaytilmoqda...`);
    this.safeChat('/afk', true); // noteCommand() taymerni o'chiradi
  }

  note(type, text) {
    if (this.supervisor && this.supervisor.activity) this.supervisor.activity.add(type, text, this.username);
  }

  count(key, amount) {
    if (this.supervisor && this.supervisor.activity) this.supervisor.activity.count(key, amount);
  }

  // Ban aniqlansa: darrov chiqadi, loglarni saqlaydi va muddat tugaguncha ulanmaydi
  enterBan({ durationMs, reason, by }) {
    const now = Date.now();
    this.ban = { since: now, until: durationMs === null ? null : now + durationMs + BAN_MARGIN_MS, reason, by };
    const untilText = this.ban.until ? `${Math.ceil((this.ban.until - now) / 60000)} daqiqadan keyin o'zi qaytadi` : 'muddatsiz, o\'zi qaytmaydi';
    console.warn(`[Mineflayer:${this.username}] ⛔ BAN: ${reason || 'sababi yozilmagan'} (${by || '?'}). Bot serverdan chiqdi, ${untilText}.`);

    const activity = this.supervisor && this.supervisor.activity;
    if (activity) {
      // Render qayta yonganda shu ban yana ko'rinadi: birinchi (foydali) loglar ustiga yozilmaydi
      const prev = activity.banReport;
      const same = prev && prev.bot === this.username && prev.reason === reason && prev.until && this.ban.until &&
        Math.abs(prev.until - this.ban.until) < 10 * 60000;
      if (!same) {
        activity.count('bans');
        activity.setBanReport({ at: now, until: this.ban.until, bot: this.username, reason, by, logs: globalLogBuffer.getLogs(0, 600) });
      }
    }
    this.note('ban', `BAN: ${reason || 'sababi yozilmagan'}${by ? ` (${by})` : ''}. Bot chiqdi, ${untilText}`);

    this.sessionManager.clearAllTimers();
    this.reconnectTimerId = null;
    this.cleanup();
    this.stateManager.setBotState(BOT_STATES.RECOVERING, 'banned');
    this.stateManager.setBotState(BOT_STATES.COOLDOWN, 'banned');
    this.saveState();
    this.ensureTicker();
  }

  checkBanExpiry() {
    if (!this.ban || !this.ban.until || Date.now() < this.ban.until || this.manualStopped) return;
    this.note('ban', 'Ban muddati tugadi, bot serverga qaytmoqda');
    console.log(`[Mineflayer:${this.username}] ✅ Ban muddati tugadi, qayta ulanilmoqda...`);
    this.clearBan();
    this.start();
  }

  clearBan() {
    this.ban = null;
    this.recoveryManager.resetBackoff();
    this.saveState();
  }

  ensureTicker() {
    if (this.afkAtTimer) return;
    this.afkAtTimer = setInterval(() => {
      this.checkBanExpiry();
      this.checkScheduledAfk();
    }, 1000);
  }

  // Ochilgan menyuda yashil tugmani bosish (masalan /tpaccept tasdig'i)
  handleWindow(window, sessionId, attempt = 0) {
    if (!this.settings.autoGreen || this.currentServer !== config.MC_SUBSERVER) return;
    this.sessionManager.setTimeout(() => {
      if (!this.bot || this.bot.currentWindow !== window) return;
      const pick = pickGreen(window, this.lastCommand);
      if (!pick && attempt < 4) {
        this.handleWindow(window, sessionId, attempt + 1); // narsalar kechroq kelishi mumkin
        return;
      }
      if (pick && !pick.skip) {
        console.log(`[Mineflayer:${this.username}] 🟢 Menyu: yashil tugma bosildi (${pick.name}, slot ${pick.slot})`);
        this.note('menu', `Menyuda yashil tugmani bosdi (${this.lastCommand || 'buyruqsiz'})`);
        Promise.resolve(this.bot.clickWindow(pick.slot, 0, 0)).catch(err => {
          console.error(`[Mineflayer:${this.username}] Menyu bosilmadi:`, err.message);
        });
        return;
      }
      console.log(`[Mineflayer:${this.username}] Menyu yopildi (${pick ? pick.skip : 'yashil tugma yo\'q'})`);
      try { this.bot.closeWindow(window); } catch (_) {}
    }, 500, sessionId);
  }

  safeChat(message, force = false) {
    const raw = String(message || '').trim();
    if (!raw) return false;

    // Velocity Queue blokirovkasi tekshiruvi
    if (this.isQueueWaiting && !force) {
      const rem = this.commandQueue.getLockRemainingSec();
      console.log(`[Mineflayer:${this.username}] ⚠️ Navbat ketyapti (${rem}s qoldi). Velocity kick oldini olish uchun xabar bloklandi: "${raw}"`);
      return false;
    }

    if (this.bot && typeof this.bot.chat === 'function') {
      this.dispatchChat(raw);
      return true;
    }

    const currentSessionId = this.sessionManager.getCurrentSessionId();
    return this.commandQueue.enqueue(raw, {
      priority: force ? PRIORITY.HIGH : PRIORITY.NORMAL,
      force,
      sessionId: currentSessionId
    });
  }

  startQueueWait(durationMs = 80000) {
    this.isQueueWaiting = true;
    this.queueStartedAt = Date.now();
    this.queueDurationMs = durationMs;

    this.stateManager.setBotState(BOT_STATES.QUEUE_WAIT, 'startQueueWait');
    this.commandQueue.setLock(true, durationMs);
    console.log(`[Mineflayer:${this.username}] ⏳ Velocity navbatga qo'yildi (${Math.round(durationMs / 1000)}s kutish). Kick bo'lmasligi uchun xabar yuborish to'xtatildi.`);

    if (this.queueTimer) {
      this.sessionManager.clearTimeout(this.queueTimer);
      this.queueTimer = null;
    }

    const boundSession = this.sessionManager.getCurrentSessionId();
    this.queueTimer = this.sessionManager.setTimeout(() => {
      this.onQueueTimeout();
    }, durationMs, boundSession);

    // Economy kirishini tasdiqlash taymeri
    this.recoveryManager.startEconomyVerification();
  }

  // Subserverga o'tganimiz isbotlanganda chaqiriladi (server almashinuvi yoki economy xabari)
  onQueueWaitComplete(evidence = 'server_switch') {
    this.releaseQueue();
    this.recoveryManager.stopEconomyVerification();
    this.recoveryManager.resetBackoff();
    this.captchaKicks = 0;
    console.log(`[Mineflayer:${this.username}] ✅ ${config.MC_SUBSERVER} serveriga o'tildi (${evidence}).`);
    this.count('connects');
    this.note('connect', `${config.MC_SUBSERVER} serveriga kirdi`);

    this.currentServer = config.MC_SUBSERVER;
    this.stateManager.setBotState(BOT_STATES.VERIFYING_ECONOMY, evidence);
    this.activateAfk(3000, this.sessionManager.getCurrentSessionId());
  }

  // 80s o'tdi, lekin o'tish isboti yo'q: AFK deb hisoblamaymiz, tekshiruv taymeri qayta ulaydi
  onQueueTimeout() {
    this.releaseQueue();
    this.stateManager.setBotState(BOT_STATES.LOBBY, 'queue_timeout');
    console.warn(`[Mineflayer:${this.username}] ⚠️ Navbat vaqti tugadi, lekin ${config.MC_SUBSERVER} ga o'tish tasdiqlanmadi. Yana biroz kutilmoqda...`);
  }

  releaseQueue() {
    this.isQueueWaiting = false;
    this.commandQueue.setLock(false);
    if (this.queueTimer) {
      this.sessionManager.clearTimeout(this.queueTimer);
      this.queueTimer = null;
    }
  }

  activateAfk(delayMs, sessionId) {
    if (this.afkTimer) this.sessionManager.clearTimeout(this.afkTimer);
    this.afkTimer = this.sessionManager.setTimeout(() => {
      this.afkTimer = null;
      if (this.currentServer !== config.MC_SUBSERVER) return;
      if (this.targetLocation !== 'afk') {
        console.log(`[Mineflayer:${this.username}] 📍 Bot turgan joyida qoladi (${this.lastMoveCommand}), /afk yuborilmaydi.`);
        return;
      }
      console.log(`[Mineflayer:${this.username}] /afk rejimiga o'tilmoqda...`);
      this.safeChat('/afk', true); // holat noteCommand() da yangilanadi
    }, delayMs, sessionId);
  }

  recoverAfk() {
    if (this.ban) return { success: false, error: 'Bot ban olgan: muddat tugagach o\'zi qaytadi' };
    this.setLocation('afk', '/afk');
    if (this.manualStopped) {
      this.manualStopped = false;
    }
    if (!this.bot || this.stateManager.botState === BOT_STATES.STOPPED || this.stateManager.botState === BOT_STATES.OFFLINE) {
      this.start();
      return { success: true, message: 'Bot ishga tushirildi va Lobby -> 80s Queue -> AFK zanjiri boshlandi' };
    }

    if (this.currentServer === config.MC_SUBSERVER) {
      this.safeChat('/afk', true);
      return { success: true, message: 'Bot economy serverida, /afk yuborildi' };
    }

    if (this.commandQueue.isQueueLocked()) {
      const rem = this.commandQueue.getLockRemainingSec();
      return { success: true, message: `Bot hozir Velocity navbatida turibdi (${rem}s qoldi). Iltimos kuting.` };
    }

    if (this.currentServer === 'lobby') {
      console.log(`[Mineflayer:${this.username}] [AFK_RECOVER] Lobby dan Economy ga o'tish boshlanmoqda...`);
      this.safeChat(`/server ${config.MC_SUBSERVER}`, true);
      this.startQueueWait(80000);
      return { success: true, message: 'Lobby dan Economy navbatiga qo\'yildi (80s kutish)' };
    }

    console.log(`[Mineflayer:${this.username}] [AFK_RECOVER] Server noaniq, qayta toza ulanish amalga oshirilmoqda...`);
    this.reconnect(2000, 'manual_afk_recover');
    return { success: true, message: 'Bot qayta ulanmoqda va avtomatik AFK hovuziga kiradi' };
  }

  // Xarita captchasi: rasm dashboardga chiqariladi, kodni egasi o'zi kiritadi
  handleMapCaptcha(data) {
    try {
      // Economy ichidagi oddiy xaritalar (map art) captcha emas
      if (!data || !data.data || this.currentServer === config.MC_SUBSERVER) return;
      const { columns: cols = 0, rows = 0 } = data;
      if (cols !== 128 || rows !== 128) return;
      const buf = Buffer.isBuffer(data.data) ? data.data : Buffer.from(data.data);
      if (buf.length !== cols * rows) return;

      const mapHash = crypto.createHash('md5').update(buf).digest('hex');
      if (mapHash === this.lastMapHash) return;
      this.lastMapHash = mapHash;

      const png = createMapPng(cols, rows, buf);
      if (!png) return;
      this.lastCaptchaPng = png;
      this.captchaId += 1;
      this.isCaptchaPending = true;
      console.warn(`[Mineflayer:${this.username}] 🚨 CAPTCHA: dashboardni ochib, rasmdagi kodni kiriting.`);
      this.note('captcha', 'Server captcha so\'radi');

      if (this.captchaTimer) this.sessionManager.clearTimeout(this.captchaTimer);
      // Server chiqarib yubormasa va javob bo'lmasa, holat abadiy osilib qolmasin
      this.captchaTimer = this.sessionManager.setTimeout(() => {
        this.captchaTimer = null;
        this.finishCaptcha();
      }, CAPTCHA_TIMEOUT_MS);
    } catch (e) {
      console.error(`[Mineflayer:${this.username}] Captcha rasmini tayyorlashda xato:`, e.message);
    }
  }

  submitCaptcha(rawCode) {
    const code = String(rawCode || '').trim();
    if (!/^[a-zA-Z0-9]{3,8}$/.test(code)) return { success: false, error: 'Kod 3-8 ta harf yoki raqam bo\'lishi kerak' };
    if (!this.bot || !this.isCaptchaPending) return { success: false, error: 'Hozir captcha kutilmayapti' };
    this.safeChat(code, true);
    this.finishCaptcha();
    return { success: true, message: 'Captcha kodi yuborildi' };
  }

  finishCaptcha() {
    this.isCaptchaPending = false;
    if (this.captchaTimer) {
      this.sessionManager.clearTimeout(this.captchaTimer);
      this.captchaTimer = null;
    }
    if (this.bot && !this.isQueueWaiting && this.currentServer !== config.MC_SUBSERVER) {
      this.beginLoginFlow(this.sessionManager.getCurrentSessionId(), 3000);
    }
  }

  // /login -> /server. Captcha kutilayotganda buyruq yuborilmaydi (noto'g'ri javob hisoblanadi).
  beginLoginFlow(sessionId, delayMs = 2000) {
    if (this.loginFlowTimer) this.sessionManager.clearTimeout(this.loginFlowTimer);
    this.loginFlowTimer = this.sessionManager.setTimeout(() => {
      if (this.isCaptchaPending) return;
      if (!this.hasLoggedIn && this.password) {
        console.log(`[Mineflayer:${this.username}] /login buyrug'i yuborilmoqda...`);
        this.safeChat(`/login ${this.password}`, true);
        this.hasLoggedIn = true;
      }
      this.stateManager.setBotState(BOT_STATES.LOBBY, 'logged_in');

      this.loginFlowTimer = this.sessionManager.setTimeout(() => {
        this.loginFlowTimer = null;
        if (this.isCaptchaPending || this.isQueueWaiting || !config.MC_SUBSERVER) return;
        console.log(`[Mineflayer:${this.username}] Lobby dan ${config.MC_SUBSERVER} ga o'tish (/server ${config.MC_SUBSERVER})...`);
        this.safeChat(`/server ${config.MC_SUBSERVER}`, true);
        this.startQueueWait(80000);
      }, 3000, sessionId);
    }, delayMs, sessionId);
  }

  start() {
    if (this.manualStopped) {
      console.log(`[Mineflayer:${this.username}] Bot qo'lda to'xtatilgan, start chaqirildi.`);
      this.manualStopped = false;
    }
    this.ensureTicker();

    if (this.ban && (!this.ban.until || Date.now() < this.ban.until)) {
      console.log(`[Mineflayer:${this.username}] ⛔ Ban hali tugamagan, ulanilmaydi.`);
      this.stateManager.setBotState(BOT_STATES.RECOVERING, 'banned');
      this.stateManager.setBotState(BOT_STATES.COOLDOWN, 'banned');
      return;
    }
    this.ban = null;

    // ANTIBOT "You logged in too fast" oldini olish: ulanishlar orasida minimal oraliq
    const sinceLast = Date.now() - this.lastConnectAttemptAt;
    if (this.lastConnectAttemptAt && sinceLast < this.minConnectGapMs) {
      const waitMs = this.minConnectGapMs - sinceLast;
      if (!this.deferredStartTimer) {
        console.log(`[Mineflayer:${this.username}] ⏳ Oxirgi ulanishdan ${Math.round(sinceLast / 1000)}s o'tdi. ANTIBOT uchun ${Math.ceil(waitMs / 1000)}s keyin ulanadi.`);
        this.deferredStartTimer = setTimeout(() => {
          this.deferredStartTimer = null;
          if (!this.manualStopped) this.start();
        }, waitMs);
      }
      return;
    }
    if (this.deferredStartTimer) {
      clearTimeout(this.deferredStartTimer);
      this.deferredStartTimer = null;
    }
    this.lastConnectAttemptAt = Date.now();
    this.reconnectTimerId = null;
    this.lobbyRecoveryPending = false;

    if (this.bot) {
      this.cleanup();
    }

    this.startPingMeasurement();

    const sessionId = this.sessionManager.startNewSession('bot_start');
    this.currentServer = 'lobby';
    this.isAfk = false;
    this.hasLoggedIn = false;
    this.startedAt = Date.now();

    this.stateManager.setConnectionState(CONNECTION_STATES.CONNECTING);
    this.stateManager.setBotState(BOT_STATES.CONNECTING, 'start');

    console.log(`[Mineflayer:${this.username}] Minecraft serverga ulanish (Session #${sessionId}): ${config.MC_HOST}:${config.MC_PORT}`);

    const botOptions = {
      host: config.MC_HOST,
      port: config.MC_PORT,
      username: this.username,
      version: config.MC_VERSION || '1.21.1',
      checkTimeoutInterval: 90000,
      keepAlive: true,
      hideErrors: true,
      viewDistance: 'tiny' // Render 512MB: kam chunk = kam xotira
    };

    try {
      this.bot = mineflayer.createBot(botOptions);
      this.afkManager.setBot(this.bot);
      this.setupEvents(sessionId);
    } catch (err) {
      console.error(`[Mineflayer:${this.username}] Bot yaratishda xato: ${err.message}`);
      this.scheduleReconnect(15000, 'bot_create_error');
    }
  }

  // Faqat server matnlari uchun (o'yinchi chati soxta balans yozishi mumkin)
  trackShards(text) {
    this.afkManager.verifyAfkMessage(text);
    const tracker = this.supervisor && this.supervisor.shardTracker;
    const res = tracker && tracker.parseChat(text);
    if (res && res.amount > 0) this.afkManager.onShardReceived(res.amount, res.total);
  }

  setupEvents(boundSessionId) {
    const bot = this.bot;

    bot.once('spawn', () => {
      if (!this.sessionManager.isSessionValid(boundSessionId)) return;

      console.log(`[Mineflayer:${this.username}] Muvaffaqiyatli serverga ulandi! (Server: ${this.currentServer})`);
      this.stateManager.setConnectionState(CONNECTION_STATES.CONNECTED);
      this.stateManager.setBotState(BOT_STATES.AUTHENTICATING, 'spawn_event');
      this.currentServer = 'lobby';

      this.beginLoginFlow(boundSessionId);
    });

    bot.on('respawn', () => {
      if (!this.sessionManager.isSessionValid(boundSessionId)) return;
      console.log(`[Mineflayer:${this.username}] Server yoki dunyo almashdi (respawn).`);
      if (this.isQueueWaiting || this.recoveryManager.isVerifyingEconomy) {
        this.onQueueWaitComplete('respawn');
      } else if (this.currentServer === config.MC_SUBSERVER && !this.lobbyRecoveryPending) {
        // Economy ichida o'lish yoki dunyo almashishi: AFK hovuzdan chiqib ketgan bo'lishi mumkin
        this.activateAfk(3500, boundSessionId);
      }
    });

    bot.on('windowOpen', (window) => {
      if (!this.sessionManager.isSessionValid(boundSessionId)) return;
      this.handleWindow(window, boundSessionId);
    });

    // O'lib qolsa: AFK bo'lsa respawn /afk yuboradi, uyda bo'lsa uyiga qaytadi
    bot.on('death', () => {
      if (!this.sessionManager.isSessionValid(boundSessionId) || !/^\/(home|warp|spawn)\b/i.test(this.lastMoveCommand)) return;
      this.sessionManager.setTimeout(() => {
        if (this.currentServer !== config.MC_SUBSERVER || !/^\/(home|warp|spawn)\b/i.test(this.lastMoveCommand)) return;
        this.safeChat(this.lastMoveCommand, true);
      }, 5000, boundSessionId);
    });

    bot.on('chat', (username, message) => {
      if (!this.sessionManager.isSessionValid(boundSessionId)) return;
      if (username === bot.username) return;
      // Log messagestr'da yoziladi (bu yerda yozilsa har xabar ikki marta chiqadi)
      this.lastMessage = `${username}: ${message}`;
      this.chatManager.parseMessage(`${username}: ${message}`, 'chat');
    });

    bot.on('whisper', (username, message) => {
      if (!this.sessionManager.isSessionValid(boundSessionId)) return;
      if (username === bot.username) return;
      this.lastMessage = `${username} (whisper): ${message}`;
      console.log(`[Mineflayer:${this.username}] [WHISPER] <${username}> ${message}`);
      this.chatManager.parseMessage(`[MSG] ${username} » ${this.username}: ${message}`, 'whisper');
    });

    bot.on('messagestr', (message, position) => {
      if (!this.sessionManager.isSessionValid(boundSessionId)) return;
      const clean = (message || '').trim();
      if (!clean) return;

      this.lastMessage = clean;

      const ban = position !== 'chat' && parseBan(clean);
      if (ban) {
        console.log(`[Mineflayer:${this.username}] [CHAT] ${clean}`);
        this.enterBan(ban);
        return;
      }

      // In-game server/chat xabarlarini console'ga chiqarish (Web chat ko'rishi uchun)
      if (position !== 'game_info' && !clean.startsWith('[Mineflayer:') && !clean.startsWith('[KeepAlive]') && !clean.startsWith('[StateManager]') && !clean.startsWith('=')) {
        console.log(`[Mineflayer:${this.username}] [CHAT] ${clean}`);
      }

      // 0. Navbat paytida Economy xabarlari kelishi (masalan, coinflip, shards, auction, balance)
      if (this.isQueueWaiting && position !== 'chat' && /\b(?:coinflip|auction|shards?)\b/i.test(clean)) {
        console.log(`[Mineflayer:${this.username}] 🎯 Economy server xabarlari aniqlandi, navbat muddatidan oldin yakunlanmoqda.`);
        this.onQueueWaitComplete('economy_message');
      }

      // 1. Shard Tracker
      const parsed = this.chatManager.parseMessage(clean, 'messagestr');
      const fromPlayer = position === 'chat' || Boolean(parsed && ['whisper', 'public_chat'].includes(parsed.type));
      if (!fromPlayer) {
        this.trackShards(clean);
        const bal = /^BAL\s*•\s*You have (\$[\d.,]+[KMBT]?)/i.exec(clean);
        if (bal) this.money = bal[1];
        const prize = /^CHATGAMES\s*•\s*You received \$([\d,]+)/i.exec(clean);
        if (prize) {
          const money = Number(prize[1].replace(/,/g, ''));
          this.count('gamesWon');
          this.count('moneyWon', money);
          this.note('win', `O'yinda yutdi: +$${money.toLocaleString('en-US')}`);
        }
        const death = new RegExp(`^☠\\s*${this.username} (?:has died|was killed by\\s*(.*))`, 'i').exec(clean);
        if (death) {
          const killer = (death[1] || '').replace(/[^\w.]/g, '');
          this.count('deaths');
          this.note('death', killer ? `${killer} o'ldirdi` : 'O\'ldi');
        }
        if (this.settings.chatGames && position !== 'game_info' && this.currentServer === config.MC_SUBSERVER) {
          this.chatGames.onServerMessage(clean);
        }
        // Buyruqsiz hovuzdan chiqib ketgan bo'lsa (masalan server ko'chirsa) qaytadi
        if (/^AFK\s*•\s*You exited/i.test(clean)) {
          this.afkManager.lastProofAt = 0;
          if (this.targetLocation === 'afk') this.activateAfk(5000, boundSessionId);
        }
      }

      // 3.5. Economy'dan lobby'ga tushib qolishni aniqlash
      if (!fromPlayer) this.detectLobbyFallback(clean, boundSessionId);

      // 4. Parol va Login so'rovlarini avtomatik bajarish
      if (!fromPlayer && !this.hasLoggedIn && !this.isCaptchaPending && this.password) {
        const lower = clean.toLowerCase();
        if (lower.includes('/login') || lower.includes('parol') || lower.includes('login') || lower.includes('autentifikatsiya')) {
          console.log(`[Mineflayer:${this.username}] Tizim /login so'radi, parol yuborilmoqda...`);
          this.safeChat(`/login ${this.password}`, true);
          this.hasLoggedIn = true;
          this.stateManager.setBotState(BOT_STATES.LOBBY);
        }
      }
    });

    bot._client.on('packet', (data, meta) => {
      if (!this.sessionManager.isSessionValid(boundSessionId)) return;
      const name = meta ? meta.name : '';

      if (['finish_configuration', 'login'].includes(name)) {
        if (this.isQueueWaiting) {
          console.log(`[Mineflayer:${this.username}] 🎯 Velocity subserver almashinuvi paketi (${name}) aniqlandi.`);
          this.onQueueWaitComplete(name);
        } else if (this.currentServer === config.MC_SUBSERVER) {
          // Kutilmagan server almashinuvi: eski AFK tasdig'i endi yaroqsiz
          this.afkManager.lastProofAt = 0;
          this.activateAfk(3500, boundSessionId);
        }
      }

      if (['title', 'set_title_text', 'set_title_subtitle', 'action_bar'].includes(name)) {
        const text = extractCleanText(data);
        if (text) {
          this.lastMessage = text;
          this.trackShards(text);
        }
      }

      if (name === 'map' && data) {
        this.handleMapCaptcha(data);
      }

      if (name === 'set_slot' && data && data.item && this.currentServer !== config.MC_SUBSERVER) {
        const itemId = data.item.itemId || data.item.id;
        if (itemId === 982 || (data.item.name && data.item.name.includes('map'))) {
          try {
            if (bot.setQuickBarSlot) bot.setQuickBarSlot(0);
            this.sessionManager.setTimeout(() => {
              if (bot.activateItem) bot.activateItem();
            }, 800, boundSessionId);
          } catch (_) {}
        }
      }
    });

    bot.on('health', () => {
      this.health = bot.health;
      this.food = bot.food;
    });

    bot.on('kicked', (reason) => {
      if (!this.sessionManager.isSessionValid(boundSessionId)) return;
      let rText = typeof reason === 'string' ? reason : JSON.stringify(reason);
      console.log(`[Mineflayer:${this.username}] 🚨 KICK: Serverdan chiqarildi! (${rText})`);
      let kickText = reason;
      if (typeof reason === 'string') {
        try { kickText = JSON.parse(reason); } catch (_) {}
      }
      kickText = extractCleanText(kickText) || rText;
      const ban = parseBan(kickText);
      if (ban) {
        this.enterBan(ban);
        return;
      }
      this.note('disconnect', `Serverdan chiqarildi: ${kickText}`);
      this.stateManager.setConnectionState(CONNECTION_STATES.DISCONNECTED);
      this.stateManager.setBotState(BOT_STATES.RECOVERING, 'kicked');
      const captchaWasPending = this.isCaptchaPending;
      this.cleanup();
      let delay = this.recoveryManager.getBackoffDelay();
      // ANTIBOT kickidan keyin kamida 2 daqiqa kutish
      if (RATE_KICK.test(rText) || captchaWasPending) {
        this.captchaKicks += 1;
        // Egasi yo'q paytda serverni bezovta qilmaslik: 2, 4, 8 ... 30 daqiqa
        delay = Math.max(delay, Math.min(120000 * 2 ** (this.captchaKicks - 1), 30 * 60000));
      }
      this.scheduleReconnect(delay, 'kick_recovery');
    });

    bot.on('end', (reason) => {
      if (!this.sessionManager.isSessionValid(boundSessionId)) return;
      console.log(`[Mineflayer:${this.username}] Aloqa uzildi (${reason || 'end'}).`);
      this.note('disconnect', `Aloqa uzildi (${reason || 'end'})`);
      this.stateManager.setConnectionState(CONNECTION_STATES.DISCONNECTED);
      this.stateManager.setBotState(BOT_STATES.RECOVERING, 'end');
      this.cleanup();
      this.scheduleReconnect(this.recoveryManager.getBackoffDelay(), 'end_recovery');
    });

    bot.on('error', (err) => {
      if (!this.sessionManager.isSessionValid(boundSessionId)) return;
      console.error(`[Mineflayer:${this.username}] Bot xatosi: ${err.message}`);
      if (['ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND'].some(code => err.message.includes(code))) {
        this.cleanup();
        // Server o'chgan / restart: kamida 60s kutish
        this.scheduleReconnect(Math.max(this.recoveryManager.getBackoffDelay(), 60000), 'network_error');
      }
    });
  }

  scheduleReconnect(delayMs = 5000, reason = 'auto') {
    if (this.manualStopped) {
      console.log(`[Mineflayer:${this.username}] Bot qo'lda to'xtatilgan, qayta ulanish bekor qilindi.`);
      return;
    }

    // Bir vaqtda faqat bitta qayta ulanish taymeri
    if (this.reconnectTimerId) {
      console.log(`[Mineflayer:${this.username}] Qayta ulanish allaqachon rejalashtirilgan, takroriy so'rov e'tiborsiz (${reason}).`);
      return;
    }

    // Tasodifiy qo'shimcha (jitter), ANTIBOT shubhasini kamaytirish uchun
    delayMs = Math.round(delayMs + Math.random() * 5000);

    this.stateManager.setBotState(BOT_STATES.COOLDOWN, reason);
    console.log(`[Mineflayer:${this.username}] ⏳ ${Math.round(delayMs / 1000)} soniyadan keyin qayta ulanadi (Sabab: ${reason})...`);

    const boundSession = this.sessionManager.getCurrentSessionId();
    this.reconnectTimerId = this.sessionManager.setTimeout(() => {
      this.reconnectTimerId = null;
      if (!this.manualStopped) {
        this.start();
      }
    }, delayMs, boundSession);
  }

  detectLobbyFallback(clean, boundSessionId) {
    if (this.lobbyRecoveryPending || this.isQueueWaiting || !config.MC_SUBSERVER) return;

    const kickedToLobby = /you were kicked from\s+\S+/i.test(clean);
    const unknownAfterAuto = /unknown or incomplete command/i.test(clean) &&
      this.lastAutoCommand && (Date.now() - this.lastAutoCommandAt < 10000);

    if (!kickedToLobby && !unknownAfterAuto) return;

    console.warn(`[Mineflayer:${this.username}] ⚠️ Bot lobby'ga tushib qoldi ("${clean.slice(0, 80)}"). 20s dan keyin /server ${config.MC_SUBSERVER} qayta yuboriladi.`);
    this.lobbyRecoveryPending = true;
    this.releaseQueue();
    this.afkManager.stopMonitoring();
    this.isAfk = false;
    this.currentServer = 'lobby';
    this.stateManager.setBotState(BOT_STATES.LOBBY, 'lobby_fallback');

    this.sessionManager.setTimeout(() => {
      this.lobbyRecoveryPending = false;
      if (this.isQueueWaiting) return;
      console.log(`[Mineflayer:${this.username}] Lobby dan ${config.MC_SUBSERVER} ga qaytish (/server ${config.MC_SUBSERVER})...`);
      this.safeChat(`/server ${config.MC_SUBSERVER}`, true);
      this.startQueueWait(80000);
    }, 20000, boundSessionId);
  }

  reconnect(delayMs = 1000, reason = 'manual') {
    this.cleanup();
    this.scheduleReconnect(delayMs, reason);
  }

  cleanup() {
    this.chatGames.cancel();
    this.afkManager.stopMonitoring();
    this.recoveryManager.stopEconomyVerification();
    this.commandQueue.setLock(false);
    this.commandQueue.clear();

    this.isQueueWaiting = false;
    this.queueStartedAt = null;

    if (this.queueTimer) {
      this.sessionManager.clearTimeout(this.queueTimer);
      this.queueTimer = null;
    }

    if (this.bot) {
      try {
        this.bot.removeAllListeners();
        if (this.bot._client) this.bot._client.removeAllListeners();
        // Listenersiz qolgan 'error' jarayonni yiqitmasin
        this.bot.on('error', () => {});
        if (this.bot._client) this.bot._client.on('error', () => {});
        this.bot.quit();
      } catch (_) {}
      this.bot = null;
    }

    this.currentServer = 'lobby';
    this.isAfk = false;
    this.hasLoggedIn = false;
    this.isCaptchaPending = false;
    this.lastMapHash = null;
    for (const t of ['captchaTimer', 'loginFlowTimer', 'afkTimer']) {
      if (this[t]) this.sessionManager.clearTimeout(this[t]);
      this[t] = null;
    }
    this.stateManager.setConnectionState(CONNECTION_STATES.DISCONNECTED);
  }

  stop() {
    this.manualStopped = true;
    if (this.deferredStartTimer) {
      clearTimeout(this.deferredStartTimer);
      this.deferredStartTimer = null;
    }
    this.reconnectTimerId = null;
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = null;
    }
    if (this.afkAtTimer) {
      clearInterval(this.afkAtTimer);
      this.afkAtTimer = null;
    }
    this.sessionManager.clearAllTimers();
    this.cleanup();
    this.stateManager.setBotState(BOT_STATES.STOPPED, 'manual_stop');
    console.log(`[Mineflayer:${this.username}] Bot to'xtatildi.`);
  }
}

class Minecraft247Bot {
  constructor(options = {}) {
    this.activity = options.activity || new ActivityLog();
    this.settings = new Settings();
    this.accounts = options.accounts || config.BOT_ACCOUNTS || [
      { username: config.MC_USERNAME || 'Gotto', password: config.MC_PASSWORD || '' }
    ];
    this.bots = this.accounts.map(acc => new SingleBotInstance(acc, this));
    this.primaryBot = this.bots[0];

    // 4x Vote Tracker
    this.tracker = options.tracker || new VoteTracker(options.voteStateFile);

    // Shard Tracker (Doimiy AFK shard monitoring)
    this.shardTracker = new ShardTracker();

    // Veb Server
    this.webServer = new WebServer(
      config.PORT,
      config.HOST,
      () => this.getSystemStatus(),
      (path, payload) => this.handleWebAction(path, payload),
      this
    );

  }

  static get extractCleanText() {
    return extractCleanText;
  }

  static get normalizeCommand() {
    return normalizeCommand;
  }

  getSystemStatus() {
    const primary = this.primaryBot;
    const uptimeSec = primary && primary.startedAt && primary.stateManager.botState !== BOT_STATES.STOPPED
      ? Math.floor((Date.now() - primary.startedAt) / 1000)
      : 0;

    return {
      bot: {
        username: primary ? primary.username : 'Gotto',
        status: primary ? primary.status : 'stopped',
        bot_state: primary ? primary.stateManager.botState : 'STOPPED',
        server_state: primary ? primary.stateManager.serverState : 'unknown',
        connection_state: primary ? primary.stateManager.connectionState : 'disconnected',
        afk_state: primary ? primary.stateManager.afkState : 'inactive',
        subserver: primary ? primary.currentServer : 'lobby',
        is_afk: primary ? primary.isAfk : false,
        is_queue_waiting: primary ? primary.commandQueue.isQueueLocked() : false,
        queue_remaining_seconds: primary ? primary.commandQueue.getLockRemainingSec() : 0,
        queue_duration_ms: primary ? primary.queueDurationMs : 80000,
        session_id: primary ? primary.sessionManager.getCurrentSessionId() : 0,
        health: primary ? primary.health : 20,
        food: primary ? primary.food : 20,
        uptime: uptimeSec,
        host: config.MC_HOST,
        port: config.MC_PORT,
        target_location: primary ? primary.targetLocation : 'afk',
        is_captcha_pending: primary ? primary.isCaptchaPending : false
      },
      bots: this.bots.map(b => b.getSummary()),
      shards: this.shardTracker.getSummary(),
      vote: this.tracker.getSummary(),
      settings: this.settings.values,
      config: {
        host: config.MC_HOST,
        port: config.MC_PORT,
        subserver: config.MC_SUBSERVER,
        owners: this.settings.values.owners,
        auto_afk: config.AUTO_AFK_ON_BOOT
      }
    };
  }

  getInventory() {
    const b = this.primaryBot && this.primaryBot.bot;
    if (!b || !b.inventory) return { online: false, items: [] };
    return {
      online: true,
      held: b.quickBarSlot || 0,
      items: b.inventory.slots.map((it, slot) => it && {
        slot, id: it.name, name: it.displayName || it.name, count: it.count,
        block: Boolean(b.registry && b.registry.blocksByName[it.name]),
        wear: it.maxDurability ? Math.max(0, Math.min(1, 1 - (it.durabilityUsed || 0) / it.maxDurability)) : null
      }).filter(Boolean)
    };
  }

  getPlayers() {
    const inst = this.primaryBot;
    const b = inst && inst.bot;
    if (!b || !b.players) return { online: false, players: [] };
    const near = new Map(inst.getSummary().nearby_players.map(p => [p.username, p.distance]));
    return {
      online: true,
      players: Object.values(b.players).filter(p => p && /^\.?\w{2,16}$/.test(p.username)).slice(0, 300)
        .map(p => ({ username: p.username, ping: p.ping, distance: near.has(p.username) ? near.get(p.username) : null }))
    };
  }

  handleWebAction(path, payload = {}) {
    const primary = this.primaryBot;

    // AFK Tiklash (Lobby -> 80s Queue -> AFK)
    if (path === '/api/bot/recover_afk') {
      if (!primary) return { success: false, error: 'Asosiy bot mavjud emas' };
      return primary.recoverAfk();
    }

    // AFK taymeri: {delay: "45m"} yoki {cancel: true}
    if (path === '/api/bot/afk_timer') {
      if (!primary) return { success: false, error: 'Bot topilmadi' };
      if (payload.cancel) {
        primary.scheduleAfk(null);
        return { success: true, message: 'Taymer bekor qilindi' };
      }
      const ms = parseDelay(String(payload.delay || '').replace(/\s+/g, ''));
      if (!ms) return { success: false, error: 'Vaqtni 30s, 45m yoki 3h ko\'rinishida yoz' };
      primary.scheduleAfk(ms);
      return { success: true, message: `Bot ${payload.delay} dan keyin AFK ga boradi` };
    }

    if (path === '/api/settings') {
      const values = this.settings.update(payload);
      this.bots.forEach(b => {
        b.chatManager.setOwners(values.owners);
        b.chatGames.delayMs = values.gameDelaySec * 1000;
      });
      return { success: true, message: 'Saqlandi', settings: values };
    }

    // Shardlarni tekshirish yoki qo'lda qo'shish
    if (path === '/api/shards/add') {
      const amount = payload.amount || 10;
      const total = this.shardTracker.addShards(amount, payload.reason || 'manual_web');
      return { success: true, total_shards: total };
    }

    if (path === '/api/shards/status') {
      return { success: true, shards: this.shardTracker.getSummary() };
    }

    // Botni qayta ishga tushirish
    if (path === '/api/bot/restart') {
      console.log('[WebServer] Veb boshqaruv orqali bot qayta ishga tushirilmoqda...');
      if (primary) {
        primary.manualStopped = false;
        primary.captchaKicks = 0;
        primary.reconnect(1000, 'web_restart');
      }
      return { success: true, message: 'Bot qayta ishga tushirilmoqda...' };
    }

    // Botni to'xtatish
    if (path === '/api/bot/stop') {
      console.log('[WebServer] Veb boshqaruv orqali bot to\'xtatilmoqda...');
      this.bots.forEach(b => b.stop());
      return { success: true, message: 'Barcha botlar to\'xtatildi.' };
    }

    // Botni ishga tushirish
    if (path === '/api/bot/start') {
      console.log('[WebServer] Veb boshqaruv orqali bot ishga tushirilmoqda...');
      this.bots.forEach(b => {
        b.manualStopped = false;
        b.captchaKicks = 0;
        if (!b.bot) b.start(); // ulangan botni uzib qo'ymaslik
      });
      if (primary && primary.ban) return { success: false, error: 'Bot ban olgan: muddat tugagach o\'zi kiradi' };
      return { success: true, message: 'Botlar ishga tushirildi.' };
    }

    // Chat yuborish
    if (path === '/api/bot/chat') {
      const text = payload.text || payload.message || '';
      if (!text) return { success: false, error: 'Xabar matni kiritilmadi' };
      if (!primary || !primary.bot) return { success: false, error: 'Bot serverga ulanmagan' };

      const normalized = normalizeCommand(text);
      if (!normalized) return { success: false, error: 'Yaroqsiz buyruq' };

      if (primary.isQueueWaiting) {
        const rem = primary.commandQueue.getLockRemainingSec();
        return { success: false, error: `Bot hozir Velocity navbatida (${rem}s qoldi). Kick bo'lmasligi uchun buyruq bloklandi!` };
      }

      const ok = primary.safeChat(normalized, false);
      return { success: ok, message: ok ? `Buyruq yuborildi: ${normalized}` : 'Buyruq bloklandi (navbatda)' };
    }

    // Ban muddatidan oldin tekshirish (masalan staff bandan chiqargan bo'lsa)
    if (path === '/api/bot/unban_check') {
      if (!primary || !primary.ban) return { success: false, error: 'Bot ban holatida emas' };
      primary.clearBan();
      primary.manualStopped = false;
      primary.note('ban', 'Egasi so\'rovi bilan ban qayta tekshirilmoqda');
      primary.start();
      return { success: true, message: 'Tekshirilmoqda: ban tugagan bo\'lsa kiradi, bo\'lmasa yana kutadi' };
    }

    // Captcha kodi (egasi rasmga qarab kiritadi)
    if (path === '/api/captcha/solve') {
      const target = this.bots.find(b => b.username === payload.bot) || primary;
      return target ? target.submitCaptcha(payload.code) : { success: false, error: 'Bot topilmadi' };
    }

    if (path === '/api/shards/check') {
      if (!primary || !primary.bot || primary.currentServer !== config.MC_SUBSERVER) {
        return { success: false, error: 'Bot hali economy serverida emas' };
      }
      primary.safeChat('/shards', true);
      return { success: true, message: '/shards yuborildi' };
    }

    // Vote amallari
    if (path === '/api/vote/record') {
      const voteId = parseInt(payload.vote_id, 10);
      if (!voteId || voteId < 1 || voteId > 4) return { success: false, error: 'Noto\'g\'ri vote_id' };
      this.tracker.recordVote(voteId);
      return { success: true, message: `Vote #${voteId} qayd qilindi` };
    }

    if (path === '/api/vote/set_url') {
      const voteId = parseInt(payload.vote_id, 10);
      const url = payload.url || '';
      const name = payload.name || '';
      if (!voteId || voteId < 1 || voteId > 4) return { success: false, error: 'Noto\'g\'ri vote_id' };
      this.tracker.setVoteUrl(voteId, url, name);
      return { success: true, message: `Vote #${voteId} URL yangilandi` };
    }

    return { success: false, error: `Noma'lum amal: ${path}` };
  }

  start() {
    console.log('='.repeat(60));
    console.log('🚀 Minecraft 24/7 Multi-Bot Supervisor ishga tushmoqda...');
    console.log(`• Server: ${config.MC_HOST}:${config.MC_PORT} (Subserver: ${config.MC_SUBSERVER})`);
    console.log(`• Botlar soni: ${this.bots.length} (${this.bots.map(b => b.username).join(', ')})`);
    console.log(`• Veb Dashboard Porti: ${config.PORT}`);
    console.log('='.repeat(60));

    this.webServer.start();
    if (config.ENABLE_KEEP_ALIVE) {
      this.webServer.startKeepAlive();
    }

    this.bots.forEach(bot => {
      bot.start();
    });
  }

  stop() {
    console.log('[System] Tizim to\'xtatilmoqda...');
    this.bots.forEach(b => b.stop());
    this.activity.flush();
    this.webServer.stop();
  }
}

if (require.main === module) {
  const supervisor = new Minecraft247Bot();
  supervisor.start();

  process.on('SIGINT', () => {
    supervisor.stop();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    supervisor.stop();
    process.exit(0);
  });
}

Minecraft247Bot.extractCleanText = extractCleanText;
Minecraft247Bot.normalizeCommand = normalizeCommand;
Minecraft247Bot.parseDelay = parseDelay;

module.exports = Minecraft247Bot;
