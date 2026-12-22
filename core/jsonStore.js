const fs = require('fs');
const path = require('path');

// Kichik holat fayllari. STATE_DIR doimiy diskka ko'rsatilsa, deploydan keyin ham saqlanadi.
function filePath(name) {
  return path.join(process.env.STATE_DIR || path.resolve(__dirname, '..'), name);
}

function readJson(name, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath(name), 'utf-8'));
  } catch (_) {
    return fallback;
  }
}

function writeJson(name, data) {
  try {
    const target = filePath(name);
    fs.writeFileSync(`${target}.tmp`, JSON.stringify(data, null, 2), 'utf-8');
    fs.renameSync(`${target}.tmp`, target);
  } catch (err) {
    console.error(`[Store] ${name} saqlanmadi:`, err.message);
  }
}

module.exports = { readJson, writeJson };
