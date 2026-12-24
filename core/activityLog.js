const { readJson, writeJson } = require('./jsonStore');

const ACTIVITY_FILE = 'activity.json';
const MAX_EVENTS = 500;

// Botning muhim ishlari tarixi (chat shovqinisiz) va jami hisob
class ActivityLog {
  constructor(options = {}) {
    this.file = options.file || ACTIVITY_FILE;
    this.saveDelayMs = options.saveDelayMs != null ? options.saveDelayMs : 5000;
    const saved = readJson(this.file, {});
    this.events = Array.isArray(saved.events) ? saved.events.slice(-MAX_EVENTS) : [];
    this.stats = Object.assign({ since: Date.now(), gamesAnswered: 0, gamesWon: 0, moneyWon: 0, deaths: 0, connects: 0, bans: 0 }, saved.stats);
    this.banReport = saved.banReport || null;
    this.saveTimer = null;
  }

  add(type, text, bot = '') {
    this.events.push({ t: Date.now(), type, bot, text: String(text).slice(0, 300) });
    if (this.events.length > MAX_EVENTS) this.events.shift();
    this.save();
  }

  count(key, amount = 1) {
    this.stats[key] = (this.stats[key] || 0) + amount;
    this.save();
  }

  setBanReport(report) {
    this.banReport = report;
    this.save();
  }

  save() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => this.flush(), this.saveDelayMs);
    if (this.saveTimer.unref) this.saveTimer.unref();
  }

  flush() {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    writeJson(this.file, { events: this.events, stats: this.stats, banReport: this.banReport });
  }

  getSummary() {
    const r = this.banReport;
    return {
      events: this.events,
      stats: this.stats,
      ban_report: r ? { at: r.at, bot: r.bot, reason: r.reason, by: r.by, lines: r.logs.length } : null
    };
  }
}

module.exports = ActivityLog;
