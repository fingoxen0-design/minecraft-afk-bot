const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const md = require('minecraft-data')('1.21.1');

test('1.21.1 dagi har bir narsaga to\'g\'ri SVG rasm bor', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'dashboard.html'), 'utf-8');
  const src = html.slice(html.indexOf('const Icons = '), html.indexOf('let bagPick'));
  const Icons = new Function(`${src};return Icons`)();
  for (const { name } of md.itemsArray) {
    const svg = Icons.svg(name, Boolean(md.blocksByName[name]));
    assert.ok(svg.length > 90 && !/undefined|NaN|null/.test(svg), `${name}: ${svg.slice(0, 120)}`);
  }
  assert.ok(Icons.svg('kelajakdagi_narsa', false).startsWith('<svg'));
});
