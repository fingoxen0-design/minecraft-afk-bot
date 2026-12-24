const config = require('../config');
const { readJson, writeJson } = require('./jsonStore');

const SETTINGS_FILE = 'settings.json';
const GAME_KINDS = ['math', 'number', 'trivia', 'type', 'reverse', 'scramble', 'fill'];

// Dashboarddan jonli o'zgartiriladigan sozlamalar (boshlang'ich qiymat .env dan)
class Settings {
  constructor() {
    this.values = {
      chatGames: config.CHAT_GAMES,
      games: Object.fromEntries(GAME_KINDS.map(k => [k, true])),
      gameDelaySec: 2,
      autoGreen: config.AUTO_GREEN,
      owners: [...config.MC_OWNERS]
    };
    this.update(readJson(SETTINGS_FILE, {}), false);
  }

  /** Noto'g'ri qiymatlar e'tiborsiz qoldiriladi. */
  update(patch, save = true) {
    const v = this.values;
    if (!patch || typeof patch !== 'object') return v;
    if (typeof patch.chatGames === 'boolean') v.chatGames = patch.chatGames;
    if (typeof patch.autoGreen === 'boolean') v.autoGreen = patch.autoGreen;
    if (patch.games && typeof patch.games === 'object') {
      for (const k of GAME_KINDS) if (typeof patch.games[k] === 'boolean') v.games[k] = patch.games[k];
    }
    const delay = Number(patch.gameDelaySec);
    if (patch.gameDelaySec != null && Number.isFinite(delay)) v.gameDelaySec = Math.min(25, Math.max(1, delay));
    if (Array.isArray(patch.owners)) {
      const owners = [...new Set(patch.owners.map(s => String(s).trim().toLowerCase()).filter(s => /^\.?\w{2,16}$/.test(s)))].slice(0, 20);
      if (owners.length) v.owners = owners;
    }
    if (save) writeJson(SETTINGS_FILE, v);
    return v;
  }
}

module.exports = Settings;
module.exports.GAME_KINDS = GAME_KINDS;
