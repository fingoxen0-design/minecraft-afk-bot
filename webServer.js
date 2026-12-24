const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const url = require('url');
const crypto = require('crypto');
const config = require('./config');

class LogBuffer {
  constructor(maxHours = 2.0, maxEntries = 1500) {
    this.maxSeconds = maxHours * 3600;
    this.maxEntries = maxEntries;
    this.entries = [];
    this.nextId = 1;
    this.boot = Date.now();
  }

  add(message, level = 'INFO') {
    const now = Date.now() / 1000;
    const date = new Date();
    const timeStr = date.toTimeString().split(' ')[0];
    const cutoff = now - this.maxSeconds;

    while (this.entries.length > 0 && this.entries[0].timestamp < cutoff) {
      this.entries.shift();
    }
    if (this.entries.length >= this.maxEntries) {
      this.entries.shift();
    }

    this.entries.push({
      id: this.nextId++,
      timestamp: now,
      time: timeStr,
      level: level,
      message: String(message).trim()
    });
  }

  getLogs(since = 0, limit = 0) {
    const now = Date.now() / 1000;
    const cutoff = now - this.maxSeconds;
    while (this.entries.length > 0 && this.entries[0].timestamp < cutoff) {
      this.entries.shift();
    }
    let list = this.entries;
    if (since > 0) {
      list = list.filter(e => e.timestamp > since);
    }
    if (limit > 0 && list.length > limit) {
      list = list.slice(-limit);
    }
    return [...list];
  }
}

const globalLogBuffer = new LogBuffer(24.0, 1500);

// console.log va console.error ni ushlab LogBuffer ga yozish
const originalLog = console.log;
const originalError = console.error;

console.log = function (...args) {
  originalLog.apply(console, args);
  const text = args.map(a => typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' ');
  globalLogBuffer.add(text, 'INFO');
};

console.error = function (...args) {
  originalError.apply(console, args);
  const text = args.map(a => typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' ');
  globalLogBuffer.add(text, 'ERROR');
};

const DASHBOARD_FILE = path.resolve(__dirname, 'dashboard.html');
let cachedDashboardHtml = '';
function getDashboardHtml() {
  try {
    if (!cachedDashboardHtml) {
      if (fs.existsSync(DASHBOARD_FILE)) {
        cachedDashboardHtml = fs.readFileSync(DASHBOARD_FILE, 'utf-8');
      }
    }
  } catch (_) {}
  return cachedDashboardHtml || '<!DOCTYPE html><html><head><title>Minecraft 24/7 AFK Bot</title></head><body>Dashboard</body></html>';
}
const HTML_DASHBOARD = getDashboardHtml();

const MAX_POST_BODY_BYTES = 64 * 1024;

// Parolni vaqtga bog'liq bo'lmagan usulda solishtirish (timing attack'dan himoya)
function safeEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !expected) return false;
  const a = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
  // Hash'lar bir xil uzunlikda, lekin uzunlik farqini ham alohida tekshiramiz
  const sameLength = Buffer.byteLength(provided, 'utf8') === Buffer.byteLength(expected, 'utf8');
  return crypto.timingSafeEqual(a, b) && sameLength;
}

class WebServer {
  constructor(port = config.PORT, host = config.HOST, getStatusCallback = null, actionCallback = null, supervisor = null) {
    this.port = port;
    this.host = host;
    this.getStatusCallback = getStatusCallback;
    this.actionCallback = actionCallback;
    this.supervisor = supervisor;
    this.server = null;
    this.startTime = Date.now();
    this.keepAliveTimer = null;
    this.dashboardPassword = typeof config.DASHBOARD_PASSWORD === 'string' ? config.DASHBOARD_PASSWORD : '';
  }

  isAuthorized(req) {
    const header = req.headers['x-dashboard-password'];
    const provided = Array.isArray(header) ? header[0] : header;
    return safeEqual(provided || '', this.dashboardPassword);
  }

  start() {
    if (!this.dashboardPassword) {
      console.log('[WebServer] OGOHLANTIRISH: DASHBOARD_PASSWORD o\'rnatilmagan! Dashboard boshqaruvi (POST) o\'chirilgan, ma\'lumotlar esa parolsiz ochiq. .env faylida DASHBOARD_PASSWORD ni belgilang.');
    }
    this.server = http.createServer((req, res) => {
      const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const cleanPath = parsedUrl.pathname.replace(/\/$/, '') || '/';

      const isHead = req.method === 'HEAD';
      const sendJson = (status, data) => {
        const body = Buffer.from(JSON.stringify(data, null, 2), 'utf-8');
        res.writeHead(status, {
          'Content-Type': 'application/json',
          'Content-Length': body.length
        });
        if (isHead) { res.end(); return; }
        res.end(body);
      };

      const unauthorized = () => sendJson(401, { success: false, error: 'Ruxsat yo\'q: dashboard paroli noto\'g\'ri yoki kiritilmagan' });

      // GET va HEAD so'rovlar
      if (req.method === 'GET' || isHead) {
        if (cleanPath === '/' || cleanPath === '/logs' || cleanPath === '/dashboard') {
          const body = Buffer.from(getDashboardHtml(), 'utf-8');
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Length': body.length,
            'Cache-Control': 'no-cache',
            'X-Frame-Options': 'DENY',
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'no-referrer'
          });
          if (isHead) { res.end(); return; }
          res.end(body);
          return;
        }

        // Bot ma'lumotlarini ochuvchi barcha /api/* GET endpointlari parol talab qiladi
        // (parol o'rnatilmagan bo'lsa, faqat o'qish uchun ochiq qoladi)
        if (cleanPath.startsWith('/api/') && this.dashboardPassword && !this.isAuthorized(req)) {
          unauthorized();
          return;
        }

        if (cleanPath === '/api/captcha.png' || cleanPath === '/api/captcha/image') {
          const botParam = parsedUrl.searchParams.get('bot');
          let png = null;
          const bots = (this.supervisor && this.supervisor.bots) || [];
          const targetBot = bots.find(b => botParam && b.username.toLowerCase() === botParam.toLowerCase()) || bots[0];
          if (targetBot) png = targetBot.lastCaptchaPng;
          if (png) {
            res.writeHead(200, {
              'Content-Type': 'image/png',
              'Content-Length': png.length,
              'Cache-Control': 'no-cache, no-store, must-revalidate'
            });
            res.end(png);
            return;
          }
          const blankPng = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2d0000000049454e44ae426082', 'hex');
          res.writeHead(200, {
            'Content-Type': 'image/png',
            'Content-Length': blankPng.length,
            'Cache-Control': 'no-cache'
          });
          res.end(blankPng);
          return;
        }

        if (cleanPath === '/api/logs') {
          const uptime = Math.floor((Date.now() - this.startTime) / 1000);
          const since = parseFloat(parsedUrl.searchParams.get('since') || '0');
          const limit = parseInt(parsedUrl.searchParams.get('limit') || '0', 10);
          const after = parseInt(parsedUrl.searchParams.get('after') || '0', 10);
          const logs = globalLogBuffer.getLogs(since, limit).filter(l => l.id > after);
          if (parsedUrl.searchParams.has('after')) {
            sendJson(200, { boot: globalLogBuffer.boot, logs });
            return;
          }
          const data = this.getStatusCallback ? this.getStatusCallback() : {};
          sendJson(200, {
            status: 'healthy',
            uptime: uptime,
            count: logs.length,
            total_count: globalLogBuffer.entries.length,
            window_hours: 24.0,
            data: data,
            logs: logs
          });
          return;
        }

        if (cleanPath === '/api/state') {
          sendJson(200, { boot: globalLogBuffer.boot, now: Date.now(), uptime: Math.floor((Date.now() - this.startTime) / 1000), data: this.getStatusCallback ? this.getStatusCallback() : {} });
          return;
        }

        if ((cleanPath === '/api/inventory' || cleanPath === '/api/players') && this.supervisor) {
          sendJson(200, cleanPath === '/api/inventory' ? this.supervisor.getInventory() : this.supervisor.getPlayers());
          return;
        }

        if (cleanPath === '/api/activity') {
          sendJson(200, this.supervisor && this.supervisor.activity ? { ...this.supervisor.activity.getSummary(), chart: this.supervisor.shardTracker.getChart() } : { events: [], stats: {}, ban_report: null });
          return;
        }

        if (cleanPath === '/api/ban_report') {
          const report = this.supervisor && this.supervisor.activity && this.supervisor.activity.banReport;
          sendJson(report ? 200 : 404, report || { error: 'Ban hisoboti yo\'q' });
          return;
        }

        if (cleanPath === '/health' || cleanPath === '/ping') {
          const uptime = Math.floor((Date.now() - this.startTime) / 1000);
          const result = { status: 'healthy', uptime };
          // Parol qo'yilgan bo'lsa, ochiq endpoint bot ma'lumotlarini bermaydi
          if (!this.dashboardPassword) result.data = this.getStatusCallback ? this.getStatusCallback() : {};
          sendJson(200, result);
          return;
        }

        sendJson(404, { error: 'Not Found' });
        return;
      }

      // POST so'rovlar
      if (req.method === 'POST') {
        if (!this.dashboardPassword) {
          req.resume();
          sendJson(403, { success: false, error: 'Boshqaruv o\'chirilgan: serverda DASHBOARD_PASSWORD o\'rnatilmagan. Avval .env faylida parolni belgilang.' });
          return;
        }
        if (!this.isAuthorized(req)) {
          req.resume();
          unauthorized();
          return;
        }

        const declaredLength = parseInt(req.headers['content-length'] || '0', 10);
        if (declaredLength > MAX_POST_BODY_BYTES) {
          req.resume();
          res.setHeader('Connection', 'close');
          sendJson(413, { success: false, error: 'So\'rov hajmi juda katta (maksimum 64 KB)' });
          return;
        }

        const chunks = [];
        let received = 0;
        let aborted = false;
        req.on('data', chunk => {
          if (aborted) return;
          received += chunk.length;
          if (received > MAX_POST_BODY_BYTES) {
            aborted = true;
            res.setHeader('Connection', 'close');
            sendJson(413, { success: false, error: 'So\'rov hajmi juda katta (maksimum 64 KB)' });
            req.resume();
            return;
          }
          chunks.push(chunk);
        });
        req.on('end', () => {
          if (aborted) return;
          const bodyRaw = Buffer.concat(chunks).toString('utf-8');
          let payload = {};
          if (bodyRaw) {
            try { payload = JSON.parse(bodyRaw); } catch (_) {}
          }

          if (this.actionCallback) {
            try {
              const result = this.actionCallback(cleanPath, payload);
              sendJson(200, result);
              return;
            } catch (err) {
              sendJson(500, { success: false, error: err.message });
              return;
            }
          }

          sendJson(400, { success: false, error: 'Action handler topilmadi' });
        });
        return;
      }

      sendJson(405, { error: 'Method Not Allowed' });
    });

    this.server.listen(this.port, this.host, () => {
      console.log(`[WebServer] Veb Dashboard ishga tushdi: http://${this.host}:${this.port} (Health: /health)`);
    });
  }

  startKeepAlive(externalUrl = config.SERVER_PUBLIC_URL, intervalSec = config.KEEP_ALIVE_INTERVAL) {
    if (!externalUrl) return;
    const target = `${externalUrl.replace(/\/$/, '')}/health`;
    console.log(`[KeepAlive] 24/7 Render anti-sleep tizimi faol: ${target} (har ${Math.round(intervalSec / 60)} daqiqada)`);

    const ping = () => {
      try {
        const client = target.startsWith('https') ? https : http;
        const req = client.get(target, { headers: { 'User-Agent': 'Render-KeepAlive/2.0' }, timeout: 15000 }, (res) => {
          if (res.statusCode === 200) {
            res.resume();
          } else {
            res.resume();
            console.log(`[KeepAlive] Kutilmagan status: ${res.statusCode}`);
          }
        });
        req.on('error', (err) => {
          console.log(`[KeepAlive] Ping ogohlantirishi: ${err.message}`);
        });
        req.on('timeout', () => {
          req.destroy();
        });
      } catch (err) {
        console.log(`[KeepAlive] Xatolik: ${err.message}`);
      }
    };

    setTimeout(ping, 10000);
    this.keepAliveTimer = setInterval(ping, intervalSec * 1000);
  }

  stop() {
    if (this.keepAliveTimer) clearInterval(this.keepAliveTimer);
    if (this.server) {
      this.server.close();
      console.log('[WebServer] Veb server to\'xtatildi.');
    }
  }
}

module.exports = { WebServer, globalLogBuffer };
