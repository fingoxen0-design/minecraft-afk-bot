const EventEmitter = require('events');
const { readJson, writeJson } = require('../core/jsonStore');
const WORDS = require('../data/words.json');
const TRIVIA = require('../data/trivia.json');

const LEARNED_FILE = 'chatgames_learned.json';
const PROMPTS = [
  [/^answer the math question/i, 'math'],
  [/^guess the correct number/i, 'number'],
  [/^answer the minecraft trivia/i, 'trivia'],
  [/^type the given word/i, 'type'],
  [/^unreverse the given word/i, 'reverse'],
  [/^unscramble the given word/i, 'scramble'],
  [/^fill in the missing letters/i, 'fill']
];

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

// "1-15" ayirish emas: 1 dan 15 gacha yashirin son, bitta taxmin yuboriladi
function guessNumber(range) {
  const m = /^(\d{1,4})\s*-\s*(\d{1,4})$/.exec(range);
  if (!m || Number(m[2]) < Number(m[1])) return null;
  const lo = Number(m[1]);
  return String(lo + Math.floor(Math.random() * (Number(m[2]) - lo + 1)));
}

const letters = s => s.toLowerCase().split(' ').map(w => [...w].sort().join('')).join(' ');
const shape = s => s.split(' ').map(w => w.length).join();

function fits(word, pattern) {
  return shape(word) === shape(pattern) &&
    [...pattern.toLowerCase()].every((c, i) => c === '_' || c === word[i].toLowerCase());
}

// AllaySMP CHATGAMES: savolni taniydi, javob beradi va bilmaganini serverdan o'rganadi
class ChatGames extends EventEmitter {
  constructor(options = {}) {
    super();
    this.delayMs = options.delayMs != null ? options.delayMs : 2000;
    this.learned = Object.assign({ trivia: {}, words: [] }, readJson(LEARNED_FILE, {}));
    this.waitingSince = 0;
    this.kind = null;
    this.last = null;
    this.timer = null;
  }

  solve(kind, q) {
    switch (kind) {
      case 'math': return solveMath(q);
      case 'number': return guessNumber(q);
      case 'type': return q;
      case 'reverse': return [...q].reverse().join('');
      case 'trivia': return this.learned.trivia[q] || TRIVIA[q] || null;
      case 'scramble': return this.findWord(w => w.length === q.length && letters(w) === letters(q));
      case 'fill': return this.findWord(w => w.length === q.length && fits(w, q));
      default: return null;
    }
  }

  findWord(test) {
    return this.learned.words.find(test) || WORDS.find(test) || null;
  }

  // Faqat server xabarlari beriladi (o'yinchi chati emas)
  onServerMessage(text) {
    for (const raw of String(text || '').split('\n')) {
      const line = raw.trim();
      if (line) this.onLine(line);
    }
  }

  onLine(line) {
    const prompt = PROMPTS.find(([re]) => re.test(line));
    if (prompt) {
      this.cancel();
      this.kind = prompt[1];
      this.last = null;
      this.waitingSince = Date.now();
      return;
    }

    const reveal = /^the (answer|number|(?:correct )?word) was: (.+)$/i.exec(line);
    if (reveal) {
      this.cancel();
      this.learn(reveal[2].trim());
      return;
    }
    // Kimdir topdi yoki vaqt tugadi: kechikkan javob yuborilmaydi
    if (/^\S+ (?:correctly|successfully) [a-z]+ the |^time has run out/i.test(line)) {
      this.cancel();
      return;
    }
    if (!this.waitingSince || /^to (?:receive|win) exciting rewards/i.test(line)) return;

    // Savol darrov keladi; begona server xabarini savol deb olmaslik uchun
    const kind = this.kind;
    const late = Date.now() - this.waitingSince > 3000;
    if (!late && !this.looksLikeQuestion(kind, line)) return;
    this.waitingSince = 0;
    if (late) return;

    this.last = { kind, q: line };
    const answer = this.solve(kind, line);
    // "/" yoki "!" bilan boshlangan javob buyruqqa aylanib ketmasin
    if (!answer || /^[/!]/.test(answer)) {
      this.emit('unknown', { kind, question: line });
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      this.emit('answer', { kind, question: line, answer });
    }, this.delayMs);
  }

  looksLikeQuestion(kind, line) {
    if (/•|[⚑☠➤+]\s|ᴊᴏɪɴᴇᴅ|ʟᴇꜰᴛ/.test(line) && kind !== 'math') return false;
    if (kind === 'math') return solveMath(line) !== null;
    if (kind === 'number') return guessNumber(line) !== null;
    if (kind === 'trivia') return line.endsWith('?');
    if (kind === 'fill') return line.includes('_');
    return /^[A-Za-z0-9' ]{2,50}$/.test(line);
  }

  // Server e'lon qilgan to'g'ri javobni eslab qolish
  learn(value) {
    const last = this.last;
    this.last = null;
    if (!last) return;
    if (last.kind === 'trivia') {
      if ((this.learned.trivia[last.q] || TRIVIA[last.q]) === value) return;
      this.learned.trivia[last.q] = value;
    } else if (last.kind === 'scramble' || last.kind === 'fill') {
      if (WORDS.includes(value) || this.learned.words.includes(value)) return;
      this.learned.words.push(value);
    } else {
      return;
    }
    writeJson(LEARNED_FILE, this.learned);
    this.emit('learned', { kind: last.kind, question: last.q, answer: value });
  }

  cancel() {
    this.waitingSince = 0;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}

module.exports = ChatGames;
module.exports.solveMath = solveMath;
