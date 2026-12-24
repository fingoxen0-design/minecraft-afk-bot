const UNIT_MS = { second: 1000, minute: 60000, hour: 3600000, day: 86400000, week: 604800000, month: 2592000000, year: 31536000000 };

function parseDuration(text) {
  let ms = 0;
  let found = false;
  for (const m of String(text).matchAll(/(\d+)\s*(second|minute|hour|day|week|month|year)s?\b/gi)) {
    ms += Number(m[1]) * UNIT_MS[m[2].toLowerCase()];
    found = true;
  }
  return found ? ms : null;
}

/**
 * "You are banned from this server! ... Expires in: 20 hours, 5 minutes"
 * @returns {{durationMs:number|null, reason:string, by:string}|null} durationMs null = muddatsiz
 */
function parseBan(text) {
  const clean = String(text || '').replace(/§[0-9a-fk-or]/gi, '').trim();
  if (!/^(?:unable to connect to \S+:\s*|kicked from \S+:\s*)?you (?:are|have been|were) (?:\w+ )?banned\b/i.test(clean)) return null;
  const field = name => {
    const m = new RegExp(`${name}\\s*:\\s*(.+)`, 'i').exec(clean);
    return m ? m[1].trim() : '';
  };
  const expires = field('Expires(?: in)?');
  let durationMs = null;
  // Muddat yozilgan, lekin o'qib bo'lmasa ("a moment"), 5 daqiqadan keyin qayta tekshiriladi
  if (expires && !/never|permanent/i.test(expires)) durationMs = parseDuration(expires) ?? 5 * 60000;
  return { durationMs, reason: field('Reason'), by: field('Banned by') };
}

module.exports = { parseBan, parseDuration };
