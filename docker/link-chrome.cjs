// Puts the browser where Playwright looks for the one it would download. The place has the
// revision and the architecture in its name, so Playwright itself is asked; the build fails when a
// later version no longer tells it.
const fs = require('node:fs');
const path = require('node:path');
const { registry } = require('playwright-core/lib/coreBundle').registry;

const expected = registry.findExecutable('chromium-headless-shell').executablePath();
fs.mkdirSync(path.dirname(expected), { recursive: true });
fs.symlinkSync('/usr/local/lib/playwright/chrome.sh', expected);
