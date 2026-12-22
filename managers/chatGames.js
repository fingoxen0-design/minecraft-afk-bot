const EventEmitter = require('events');

// "6 - (-4) * 10" kabi ifodani eval'siz hisoblash
function solveMath(expr) {
  const src = String(expr).replace(/[×x]/gi, '*').replace(/÷/g, '/').replace(/[=?]/g, '').replace(/\s+/g, '');
  if (!src || src.length > 100 || !/^[\d+\-*/().]+$/.test(src)) return null;
  let i = 0;
  const factor = () => {
    if (src[i] === '-') { i++; return -factor(); }
    if (src[i] === '+') { i++; return factor(); }
    if (src[i] === '(') {
      i++;
      const v = sum();
      if (src[i++] !== ')') throw new Error('qavs');
      return v;
    }
    const m = /^\d+(?:\.\d+)?/.exec(src.slice(i));
    if (!m) throw new Error('son');
    i += m[0].length;
    return Number(m[0]);
  };
  const product = () => {
    let v = factor();
    while (src[i] === '*' || src[i] === '/') v = src[i++] === '*' ? v * factor() : v / factor();
    return v;
  };
  const sum = () => {
    let v = product();
    while (src[i] === '+' || src[i] === '-') v = src[i++] === '+' ? v + product() : v - product();
    return v;
  };
  try {
    const v = sum();
    if (i !== src.length || !Number.isFinite(v)) return null;
    if (Object.is(v, -0)) return '-0'; // server ham aynan "-0" ni to'g'ri deb oladi
    return String(Math.round(v * 100) / 100);
  } catch (_) {
    return null;
  }
}

// AllaySMP CHATGAMES: faqat "Answer the math question" ga javob beradi
class ChatGames extends EventEmitter {
  constructor(options = {}) {
    super();
    this.delayMs = options.delayMs != null ? options.delayMs : 2000;
    this.waitingSince = 0;
    this.timer = null;
  }

  // Faqat server xabarlari beriladi (o'yinchi chati emas)
  onServerMessage(text) {
    for (const raw of String(text || '').split('\n')) {
      const line = raw.trim();
      if (line) this.onLine(line);
    }
  }

  onLine(line) {
    if (/^answer the math question/i.test(line)) {
      this.cancel();
      this.waitingSince = Date.now();
      return;
    }
    // Kimdir topdi yoki vaqt tugadi: kechikkan javob yuborilmaydi
    if (/^\S+ correctly answered |^time has run out|^the answer was:/i.test(line)) {
      this.cancel();
      return;
    }
    if (!this.waitingSince || /^to receive exciting rewards/i.test(line)) return;
    if (Date.now() - this.waitingSince > 3000) {
      this.waitingSince = 0;
      return;
    }
    const answer = solveMath(line);
    if (answer === null) return;
    this.waitingSince = 0;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.emit('answer', { question: line, answer });
    }, this.delayMs);
  }

  cancel() {
    this.waitingSince = 0;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}

module.exports = ChatGames;
module.exports.solveMath = solveMath;
