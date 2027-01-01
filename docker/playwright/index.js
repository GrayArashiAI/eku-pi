// What `playwright` is for the scripts of a chat. The browser ends with every command, so what
// sites stored in it is kept in the workspace and given to the next one. Databases stay in the
// files of Chrome, the only form that has their keys and files. Chrome forgets cookies of the
// session and writes the others and localStorage late, so these are saved as JSON every few
// seconds: a command may be ended at any time.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const playwright = require('../core');

const DIR = path.join(os.homedir(), '.browser');
const STATE_FILE = path.join(DIR, 'state.json');
const URL_FILE = path.join(DIR, 'last-url');
/** When each site was opened last. */
const SITES_FILE = path.join(DIR, 'sites.json');
const DATABASES = path.join(DIR, 'IndexedDB');
/** In the folder of a database that Chrome cannot open. */
const BROKEN = 'eku-broken';
const SAVE_EVERY_MS = 2_000;
const SAVE_TIMEOUT_MS = 15_000;
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;
/** With localStorage. Each one is opened again when a browser starts, which takes time. */
const MAX_SITES = 10;
const MAX_STATE_CHARS = 10_000_000;
const MAX_DATABASE_BYTES = 50_000_000;
/** Temporary files count as memory in the sandbox, and the cache is among them. */
const ARGS = ['--disk-cache-size=20000000'];
/** What sandbox-chrome.sh locks too. */
const LOCK_FILE = '/usr/local/lib/headless-shell/headless-shell';
const LOCK_WAIT_SEC = 25;

const cookieKey = (c) => JSON.stringify([c.name, c.domain, c.path, c.partitionKey]);

/** Cookies and localStorage of each site, by what tells them apart. */
function toMaps(state) {
  return {
    cookies: new Map(state.cookies.map((c) => [cookieKey(c), c])),
    origins: new Map(
      state.origins.map(({ origin, localStorage }) => [origin, { origin, localStorage }]),
    ),
  };
}

function toState(maps) {
  return { cookies: [...maps.cookies.values()], origins: [...maps.origins.values()] };
}

/** Whoever reads it finds the old file or the new one, also when the command ends in between. */
function writeFile(file, text) {
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(`${file}.new`, text);
  fs.renameSync(`${file}.new`, file);
}

/** What is kept, without the sites that were not opened for long. */
function readKept() {
  let kept;
  try {
    const { cookies, origins } = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    kept = toMaps({ cookies, origins });
  } catch {
    kept = toMaps({ cookies: [], origins: [] });
  }
  const now = Date.now();
  let times = {};
  try {
    times = JSON.parse(fs.readFileSync(SITES_FILE, 'utf8')) ?? {};
  } catch {}
  const all = Object.entries(times).filter(([site, at]) => URL.canParse(site) && at > 0);
  for (const origin of kept.origins.keys()) if (!times[origin]) all.push([origin, now]);
  all.sort((a, b) => a[1] - b[1]);
  kept.sites = new Map(all.filter(([, at]) => now - at < KEEP_MS));
  for (const [origin] of all) if (!kept.sites.has(origin)) forget(kept, origin);
  return kept;
}

function forget(kept, origin) {
  kept.origins.delete(origin);
  const sent = (host, domain) => host === domain || host.endsWith(`.${domain}`);
  const { hostname } = new URL(origin);
  const others = [...kept.sites.keys()].map((site) => new URL(site).hostname);
  for (const [key, cookie] of kept.cookies) {
    const domain = cookie.domain.replace(/^\./, '');
    if (sent(hostname, domain) && !others.some((host) => sent(host, domain)))
      kept.cookies.delete(key);
  }
}

/** What Chrome calls the folders of a site. */
function folderName(origin) {
  const { protocol, hostname, port } = new URL(origin);
  return `${protocol.slice(0, -1)}_${hostname}_${port || 0}`;
}

/** Chrome does not make a database again whose list of files is damaged. */
function isBroken(folder) {
  if (fs.existsSync(path.join(folder, BROKEN))) return true;
  try {
    const current = fs.readFileSync(path.join(folder, 'CURRENT'), 'utf8').trim();
    return !/^MANIFEST-\d+$/.test(current) || !fs.existsSync(path.join(folder, current));
  } catch {
    return true;
  }
}

function sizeOf(folder) {
  let bytes = 0;
  for (const entry of fs.readdirSync(folder, { recursive: true, withFileTypes: true }))
    if (entry.isFile()) bytes += fs.statSync(path.join(entry.parentPath, entry.name)).size;
  return bytes;
}

/** Only while no page is open: removes databases of old sites, and the oldest when it is too much. */
function pruneDatabases(sites) {
  const times = new Map([...sites].map(([origin, at]) => [folderName(origin), at]));
  const found = new Map();
  for (const entry of fs.readdirSync(DATABASES)) {
    const folder = path.join(DATABASES, entry);
    const name = entry.replace(/\.indexeddb\.(leveldb|blob)$/, '');
    const site = found.get(name) ?? { folders: [], bytes: 0, broken: false, at: times.get(name) };
    site.folders.push(folder);
    site.bytes += sizeOf(folder);
    // A frame of another site, for one, is not among the sites that were opened.
    site.at ??= fs.statSync(folder).mtimeMs;
    if (entry.endsWith('.leveldb')) site.broken = isBroken(folder);
    found.set(name, site);
  }
  let total = 0;
  for (const site of [...found.values()].sort((a, b) => b.at - a.at)) {
    // One that is too much by itself is not counted, or all the others would go with it.
    const fits = site.bytes <= MAX_DATABASE_BYTES;
    if (fits && !site.broken && Date.now() - site.at < KEEP_MS) {
      total += site.bytes;
      if (total <= MAX_DATABASE_BYTES) continue;
    }
    for (const folder of site.folders) fs.rmSync(folder, { recursive: true, force: true });
  }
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
function keep(context, kept) {
  const { sites } = kept;
  const checked = new Set();
  let before = toMaps(toState(kept));
  let lastUrl;
  let timer;
  let saving = Promise.resolve();

  const visited = (frame) => {
    if (frame.parentFrame() || !/^https?:/.test(frame.url())) return;
    lastUrl = frame.url();
    const { origin } = new URL(lastUrl);
    sites.delete(origin);
    sites.set(origin, Date.now());
  };
  context.on('page', (page) => {
    // A tab that a page opened is known only after it went to its first address.
    visited(page.mainFrame());
    page.on('framenavigated', visited);
  });

  /** Marks a database that Chrome cannot open, for the next browser to remove. */
  const check = async (page) => {
    if (!/^https?:/.test(page.url())) return;
    const { origin } = new URL(page.url());
    const folder = path.join(DATABASES, `${folderName(origin)}.indexeddb.leveldb`);
    if (checked.has(origin) || !fs.existsSync(folder)) return;
    checked.add(origin);
    const error = await within(
      page.evaluate(() =>
        indexedDB.databases().then(
          () => '',
          (err) => err.name,
        ),
      ),
      SAVE_TIMEOUT_MS,
    );
    if (error === 'UnknownError') fs.writeFileSync(path.join(folder, BROKEN), '');
  };
  const save = async () => {
    const state = await within(context.storageState(), SAVE_TIMEOUT_MS);
    const now = toMaps({ ...state, origins: state.origins.filter((o) => sites.has(o.origin)) });
    merge(kept.cookies, before.cookies, now.cookies);
    merge(kept.origins, before.origins, now.origins);
    before = now;
    const latest = [...sites.keys()].filter((o) => kept.origins.has(o)).slice(-MAX_SITES);
    kept.origins = new Map(latest.map((origin) => [origin, kept.origins.get(origin)]));
    const text = JSON.stringify(toState(kept));
    if (text.length > MAX_STATE_CHARS) throw new Error('the sites stored too much');
    if (text !== kept.written) writeFile(STATE_FILE, text);
    kept.written = text;
    writeFile(SITES_FILE, JSON.stringify(Object.fromEntries(sites)));
    if (lastUrl) writeFile(URL_FILE, `${lastUrl}\n`);
    await Promise.all(context.pages().map((page) => check(page).catch(() => {})));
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

/** Chrome writes databases to the workspace, and everything else to a folder that goes away. */
function makeProfile() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-'));
  fs.mkdirSync(path.join(profile, 'Default'));
  try {
    fs.mkdirSync(DATABASES, { recursive: true });
    fs.symlinkSync(DATABASES, path.join(profile, 'Default', 'IndexedDB'));
  } catch {
    // The browser works without it; saving the rest tells what is wrong.
  }
  return profile;
}

/** Gives the sites their cookies and localStorage back. */
async function restore(context, kept) {
  await context.addCookies([...kept.cookies.values()]);
  if (kept.origins.size === 0) return;
  const page = await context.newPage();
  await page.route('**/*', (route) => route.fulfill({ contentType: 'text/html', body: '' }));
  for (const { origin, localStorage: items } of kept.origins.values()) {
    await page.goto(origin);
    await page.evaluate((all) => {
      for (const { name, value } of all) localStorage.setItem(name, value);
    }, items);
  }
  await page.close();
}

/**
 * Waits until no other command has a browser, and returns what lets the next one have it. The lock
 * belongs to the open file of this process, so it ends with the process too.
 */
async function takeTurn() {
  const fd = fs.openSync(LOCK_FILE, 'r');
  try {
    const code = await new Promise((resolve, reject) => {
      const flock = spawn('flock', ['-w', String(LOCK_WAIT_SEC), '3'], {
        stdio: ['ignore', 'ignore', 'ignore', fd],
      });
      flock.on('error', reject);
      flock.on('close', resolve);
    });
    if (code !== 0) throw new Error('Another chat is using the browser. Try again in a minute.');
  } catch (err) {
    fs.closeSync(fd);
    throw err;
  }
  let held = true;
  return () => {
    if (held) fs.closeSync(fd);
    held = false;
  };
}

const launchPersistent = playwright.chromium.launchPersistentContext.bind(playwright.chromium);

/**
 * Only the first context of a Chrome can have databases in files, and it gets its options when
 * Chrome starts. So Chrome is started again when the script asks for a context with options, and
 * the script has a browser that stands for whichever one is running. Its turn lasts until it
 * closes that browser, so no other command comes in between.
 */
playwright.chromium.launch = async (options = {}) => {
  const endTurn = await takeTurn();
  const env = { ...(options.env ?? process.env), EKU_BROWSER_LOCKED: '1' };
  /** The Chrome that runs: its first context, and whether the script has that one. */
  let main;
  let kept;
  let ended = false;
  let turn = Promise.resolve();
  const finals = new Set();
  const given = new Set();

  const start = async (contextOptions) => {
    const profile = makeProfile();
    const args = [...ARGS, ...(options.args ?? [])];
    let context;
    try {
      context = await launchPersistent(profile, { ...options, ...contextOptions, args, env });
    } catch (err) {
      fs.rmSync(profile, { recursive: true, force: true });
      throw err;
    }
    const raw = context.browser();
    // After a crash the script may launch another one.
    raw.on('disconnected', endTurn);
    main = { context, raw, profile, used: false, close: context.close.bind(context) };
    if (kept) return;
    // One Chrome runs at a time, so from here on no other command changes these files.
    kept = readKept();
    try {
      pruneDatabases(kept.sites);
    } catch {}
  };
  const stop = async (closeOptions) => {
    const { raw, profile, close } = main;
    main = undefined;
    if (!ended) raw.removeAllListeners('disconnected');
    await close(closeOptions);
    await raw.close();
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
  };

  /** Saves the context until it closes, and lets `end` close it. */
  const give = (context, end) => {
    const final = keep(context, kept);
    finals.add(final);
    given.add(context);
    context.browser = () => browser;
    context.close = async (closeOptions) => {
      if (!given.has(context)) return;
      await final();
      finals.delete(final);
      given.delete(context);
      await end(closeOptions);
    };
    return context;
  };
  const clear = () => {
    kept.cookies.clear();
    kept.origins.clear();
  };

  const makeContext = async (contextOptions = {}) => {
    if (ended) throw new Error('The browser has been closed');
    if (!main) await start(contextOptions.storageState ? {} : contextOptions);
    else if (
      !main.used &&
      given.size === 0 &&
      !contextOptions.storageState &&
      Object.keys(contextOptions).length > 0
    ) {
      await stop();
      await start(contextOptions);
    }
    const { raw } = main;
    // The script brings its own, and looks after it.
    if (contextOptions.storageState) {
      const context = await raw.newContext(contextOptions);
      given.add(context);
      context.on('close', () => given.delete(context));
      return context;
    }
    if (main.used || given.size > 0) {
      let context;
      try {
        context = await raw.newContext({ ...contextOptions, storageState: toState(kept) });
      } catch {
        // It may be what was kept, or the options of the script, which then fail again.
        context = await raw.newContext(contextOptions);
        clear();
      }
      return give(context, context.close.bind(context));
    }
    const { context } = main;
    main.used = true;
    const blank = context.pages();
    await restore(context, kept).catch(clear);
    for (const page of blank.length ? context.pages() : []) await page.close();
    return give(context, async (closeOptions) => {
      if (given.size === 0) return stop(closeOptions);
      // Other contexts of the script are in the same Chrome.
      for (const page of context.pages()) await page.close();
    });
  };

  const own = {
    newContext: (contextOptions) => {
      const made = turn.then(() => makeContext(contextOptions));
      turn = made.catch(() => {});
      return made;
    },
    newPage: async (contextOptions) => {
      const context = await own.newContext(contextOptions);
      const page = await context.newPage();
      page.close = () => context.close();
      return page;
    },
    contexts: () => [...given],
    isConnected: () => !ended && (!main || main.raw.isConnected()),
    close: async (closeOptions) => {
      if (ended) return;
      ended = true;
      try {
        for (const final of finals) await final();
        if (main) await stop(closeOptions);
      } finally {
        endTurn();
      }
    },
  };

  try {
    await start({});
  } catch (err) {
    endTurn();
    throw err;
  }
  let last = main.raw;
  const browser = new Proxy(own, {
    get(target, key) {
      // Nobody awaits a browser into something else.
      if (key === 'then') return undefined;
      if (Object.hasOwn(target, key)) return target[key];
      if (main) last = main.raw;
      const value = last[key];
      return typeof value === 'function' ? value.bind(last) : value;
    },
  });
  return browser;
};

module.exports = playwright;
