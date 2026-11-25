const fs = require('fs');
const path = require('path');

const files = [
  path.resolve(__dirname, '../dashboard.html'),
  'C:/Users/bunyo/.gemini/antigravity/worktrees/bot/maqsadni_ayt_berish/dashboard.html'
];

let allPassed = true;

for (const file of files) {
  if (!fs.existsSync(file)) {
    console.error(`File not found: ${file}`);
    allPassed = false;
    continue;
  }
  const content = fs.readFileSync(file, 'utf8');
  const scripts = [...content.matchAll(/<script[\s\S]*?>([\s\S]*?)<\/script>/gi)];
  console.log(`Checking ${file}: Found ${scripts.length} script tags`);
  scripts.forEach((s, idx) => {
    try {
      new Function(s[1]);
      console.log(`  [OK] Script #${idx + 1} syntax is valid.`);
    } catch (err) {
      console.error(`  [FAIL] Script #${idx + 1} error:`, err.message);
      allPassed = false;
    }
  });
}

if (!allPassed) {
  process.exit(1);
} else {
  console.log('\n>>> ALL DASHBOARD SCRIPTS PARSED WITH 0 ERRORS! <<<');
}
