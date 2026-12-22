// Ochilgan menyudagi yashil (tasdiqlash) tugmani tanlash
const GREEN = /^(?:lime|green)_(?:stained_glass|stained_glass_pane|wool|concrete|terracotta|glazed_terracotta|dye|candle|carpet|bed|banner|shulker_box)$|^emerald(?:_block)?$|^slime_(?:ball|block)$/;
const YES = /confirm|accept|agree|yes|tasdiq|qabul|ᴄᴏɴꜰɪʀᴍ|ᴀᴄᴄᴇᴘᴛ/i;
const NO = /cancel|deny|decline|refuse|close|back|ᴄᴀɴᴄᴇʟ|ᴅᴇɴʏ|ᴅᴇᴄʟɪɴᴇ/i;
// Pul yoki shard sarflaydigan menyular: bularga avtomatik tegilmaydi
const SPEND = /shop|store|buy|purchase|price|cost|auction|coinflip|invest|bid|\$\s*\d|\d[\d.,]*[km]?\s*shards?|ʙᴜʏ|ꜱʜᴏᴘ|ѕʜᴏᴘ|ᴘʀɪᴄᴇ|ᴄᴏꜱᴛ/i;
const SPEND_COMMAND = /^\/(?:shards?|shardshop|shop|ah|auction\w*|order\w*|coinflip|cf|sell\w*|buy|crates?|store|invest|pay)\b/i;

function textOf(value) {
  if (value == null) return '';
  if (typeof value !== 'object') return String(value);
  return Object.values(value).map(textOf).join(' ');
}

function itemText(item) {
  let lore = '';
  let name = '';
  try { name = textOf(item.customName); } catch (_) {}
  try { lore = textOf(item.customLore); } catch (_) {}
  return `${name} ${lore}`.replace(/§[0-9a-fk-or]/gi, '');
}

/** @returns {{slot:number,name:string}|{skip:string}|null} null = yashil narsa yo'q */
function pickGreen(window, lastCommand = '') {
  const end = Number.isInteger(window.inventoryStart) ? window.inventoryStart : window.slots.length;
  const items = window.slots.slice(0, end)
    .map((item, slot) => item && { slot, name: item.name, text: itemText(item) })
    .filter(Boolean);
  const greens = items.filter(i => GREEN.test(i.name) && !NO.test(i.text));
  if (greens.length === 0) return null;

  if (SPEND_COMMAND.test(lastCommand) || SPEND.test(textOf(window.title))) return { skip: 'savdo menyusi' };
  const best = greens.find(i => YES.test(i.text)) || greens[0];
  if (SPEND.test(best.text)) return { skip: 'pul/shard sarflaydi' };
  return { slot: best.slot, name: best.name };
}

module.exports = { pickGreen };
