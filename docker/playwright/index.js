// What `playwright` is for the scripts of a chat. The browser ends with every command, so what
// sites stored in it is kept in the workspace and given to the next one: cookies, those of the
// session included, localStorage and IndexedDB. A command may be ended at any time, which is why
// it is saved every few seconds and not only on closing.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const playwright = require('../core');

const DIR = path.join(os.homedir(), '.browser');
const STATE_FILE = path.join(DIR, 'state.json');
const URL_FILE = path.join(DIR, 'last-url');
const SAVE_EVERY_MS = 2_000;
const SAVE_TIMEOUT_MS = 15_000;
/** Each one is opened again when a browser starts, which takes time. */
const MAX_SITES = 10;
const MAX_STATE_CHARS = 10_000_000;

const cookieKey = (c) => JSON.stringify([c.name, c.domain, c.path, c.partitionKey]);

/**
 * Playwright turns keys and files into empty objects. Only what it encodes can have them: a value
 * of plain data is kept as it is.
 */
function lostSomething(encoded) {
  if (!Array.isArray(encoded)) return false;
  return (encoded[0] === 'o' && encoded.length === 1) || encoded.slice(1).some(lostSomething);
}

/** A site makes a database that is missing again, but would use the broken records of one. */
function withoutBroken(origin) {
  if (!origin.indexedDB) return origin;
  const broken = (db) =>
    db.stores.some((store) => store.records.some((record) => lostSomething(record.valueEncoded)));
  return { ...origin, indexedDB: origin.indexedDB.filter((db) => !broken(db)) };
}

/** Cookies and the storage of each site, by what tells them apart. */
function toMaps(state) {
  return {
    cookies: new Map(state.cookies.map((c) => [cookieKey(c), c])),
    origins: new Map(state.origins.map((o) => [o.origin, withoutBroken(o)])),
  };
}

function toState(maps) {
  return { cookies: [...maps.cookies.values()], origins: [...maps.origins.values()] };
}

/** What is kept, the site opened last at the end. */
function readKept() {
  try {
    const { cookies, origins } = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    return toMaps({ cookies, origins });
  } catch {
    return toMaps({ cookies: [], origins: [] });
  }
}

/** Whoever reads it finds the old file or the new one, also when the command ends in between. */
function writeFile(file, text) {
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(`${file}.new`, text);
  fs.renameSync(`${file}.new`, file);
}

/** Puts what one context changed into what is kept, so that two of them do not undo each other. */
function merge(kept, before, now) {
  for (const key of before.keys()) if (!now.has(key)) kept.delete(key);
  for (const [key, value] of now) {
    if (JSON.stringify(before.get(key)) === JSON.stringify(value)) continue;
    kept.set(key, value);
  }
}

function within(promise, ms) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('the page did not answer')), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** Saves what the sites of this context stored, until it closes. */
function keep(context, kept, opened) {
  let before = toMaps(toState(kept));
  let lastUrl;
  let timer;
  let saving = Promise.resolve();

  const visited = (frame) => {
    if (frame.parentFrame() || !/^https?:/.test(frame.url())) return;
    lastUrl = frame.url();
    const { origin } = new URL(lastUrl);
    opened.delete(origin);
    opened.add(origin);
  };
  context.on('page', (page) => {
    // A tab that a page opened is known only after it went to its first address.
    visited(page.mainFrame());
    page.on('framenavigated', visited);
  });

  const collect = async (indexedDB) => {
    const state = await within(context.storageState({ indexedDB }), SAVE_TIMEOUT_MS);
    return { ...state, origins: state.origins.filter((o) => opened.has(o.origin)) };
  };
  const save = async () => {
    let state = await collect(true);
    if (JSON.stringify(state).length > MAX_STATE_CHARS) state = await collect(false);
    const now = toMaps(state);
    merge(kept.cookies, before.cookies, now.cookies);
    merge(kept.origins, before.origins, now.origins);
    before = now;
    const sites = [...opened].filter((origin) => kept.origins.has(origin)).slice(-MAX_SITES);
    kept.origins = new Map(sites.map((origin) => [origin, kept.origins.get(origin)]));
    const text = JSON.stringify(toState(kept));
    if (text.length > MAX_STATE_CHARS) throw new Error('the sites stored too much');
    if (text !== kept.written) writeFile(STATE_FILE, text);
    kept.written = text;
    if (lastUrl) writeFile(URL_FILE, `${lastUrl}\n`);
  };
  const saveNow = () => {
    saving = saving.catch(() => {}).then(save);
    return saving;
  };
  const schedule = (ms) => {
    timer = setTimeout(async () => {
      const start = Date.now();
      await saveNow().catch(() => {});
      // A context with many sites takes longer, and the page should have most of the time.
      if (timer) schedule(Math.max(SAVE_EVERY_MS, (Date.now() - start) * 10));
    }, ms);
    timer.unref();
  };
  const stop = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  context.on('close', stop);
  schedule(SAVE_EVERY_MS);

  return async () => {
    if (!timer) return;
    stop();
    await saveNow().catch((err) => {
      console.error(`What the sites stored in the browser was not saved: ${err.message}`);
    });
  };
}

const launch = playwright.chromium.launch.bind(playwright.chromium);
playwright.chromium.launch = async (options) => {
  const browser = await launch(options);
  const kept = readKept();
  // Ads and other frames would push out the sites that were really opened.
  const opened = new Set(kept.origins.keys());
  const finals = new Set();

  const newContext = browser.newContext.bind(browser);
  browser.newContext = async (contextOptions = {}) => {
    // The script brings its own, and looks after it.
    if (contextOptions.storageState) return newContext(contextOptions);
    let context;
    try {
      context = await newContext({ ...contextOptions, storageState: toState(kept) });
    } catch (err) {
      if (kept.cookies.size + kept.origins.size === 0) throw err;
      // It may be what was kept, or the options of the script, which then fail again.
      context = await newContext(contextOptions);
      kept.cookies.clear();
      kept.origins.clear();
    }
    const final = keep(context, kept, opened);
    finals.add(final);
    const close = context.close.bind(context);
    context.close = async (closeOptions) => {
      await final();
      finals.delete(final);
      await close(closeOptions);
    };
    return context;
  };
  const close = browser.close.bind(browser);
  browser.close = async (closeOptions) => {
    for (const final of finals) await final();
    await close(closeOptions);
  };
  return browser;
};

module.exports = playwright;
