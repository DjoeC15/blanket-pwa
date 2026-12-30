// Banc de test du PWA, sans dépendance : serveur statique, Chrome headless et
// protocole DevTools via le WebSocket intégré à Node. Les gestes passent par
// Input.dispatchTouchEvent, donc par la vraie reconnaissance tactile de Chrome
// (défilement, pointercancel, clic), ce qu'un événement synthétique ne fait pas.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
// Par launch(), donc par fichier. `node --test` lance les fichiers en parallèle :
// chacun a son port, son Chrome et son profil, mais ils se partagent le processeur.
const HARD_TIMEOUT_MS = 90_000;

const MIME = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.woff2': 'font/woff2', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.ogg': 'audio/ogg', '.wav': 'audio/wav',
};

const CHROME_PATHS = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
];

const KEY_CODES = { ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Home: 36, End: 35 };

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function startServer() {
  const server = http.createServer((req, res) => {
    let file;
    try { file = path.join(ROOT, decodeURIComponent(req.url.split('?')[0])); } catch { file = ''; }
    if (!file.startsWith(ROOT + path.sep)) { res.writeHead(404); res.end(); return; }
    fs.readFile(file, (err, data) => {
      if (err) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
      res.end(data);
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server;
}

async function connect(profile, chrome) {
  // Port 0 : Chrome choisit un port libre et l'écrit dans son profil.
  const portFile = path.join(profile, 'DevToolsActivePort');
  for (let i = 0; i < 150; i++) {
    if (chrome.exitCode !== null) throw new Error(`Chrome s'est arrêté (code ${chrome.exitCode})`);
    try {
      const port = Number(fs.readFileSync(portFile, 'utf8').split('\n')[0]);
      const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const page = targets.find(target => target.type === 'page');
      if (page) {
        const ws = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
        return ws;
      }
    } catch { /* pas encore prêt */ }
    await sleep(100);
  }
  throw new Error('Chrome ne répond pas');
}

/** Lance Chrome sur l'app, en 360×780 tactile. Toujours appeler `close()`. */
export async function launch() {
  const exe = CHROME_PATHS.find(p => p && fs.existsSync(p));
  if (!exe) throw new Error('Chrome introuvable (définir CHROME_PATH)');

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'blanket-test-'));
  let chrome, server, ws;

  const kill = () => { if (chrome && chrome.exitCode === null) chrome.kill(); };
  const removeProfile = () => {
    // Chrome met un instant à lâcher ses fichiers sous Windows.
    try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 }); } catch {}
  };
  const onExit = () => { kill(); removeProfile(); };
  process.once('exit', onExit);

  // Dernier recours : même si un test se fige, Chrome ne survit pas.
  const watchdog = setTimeout(() => {
    console.error(`Délai de ${HARD_TIMEOUT_MS / 1000} s dépassé, arrêt forcé`);
    process.exit(1);
  }, HARD_TIMEOUT_MS);

  async function close() {
    clearTimeout(watchdog);
    ws?.close();
    if (chrome && chrome.exitCode === null) {
      const exited = new Promise(resolve => chrome.once('exit', resolve));
      kill();
      await Promise.race([exited, sleep(3000)]);
    }
    server?.closeAllConnections();
    server?.close();
    removeProfile();
    process.off('exit', onExit);
  }

  try {
    server = await startServer();
    chrome = spawn(exe, [
      '--headless=new', '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check',
      '--mute-audio', '--autoplay-policy=no-user-gesture-required', `--user-data-dir=${profile}`, 'about:blank',
    ], { stdio: 'ignore' });
    // Sans écouteur, un échec de lancement ferait tomber tout le processus.
    chrome.on('error', () => {});
    ws = await connect(profile, chrome);
  } catch (e) {
    await close();
    throw e;
  }

  let nextId = 0;
  const pending = new Map();
  ws.onmessage = message => {
    const data = JSON.parse(message.data);
    const call = pending.get(data.id);
    if (!call) return;
    pending.delete(data.id);
    if (data.error) call.reject(new Error(`${call.method} : ${data.error.message}`));
    else call.resolve(data.result);
  };
  ws.onclose = () => {
    pending.forEach(call => call.reject(new Error(`${call.method} : Chrome déconnecté`)));
    pending.clear();
  };

  const send = (method, params = {}) => new Promise((resolve, reject) => {
    pending.set(++nextId, { method, resolve, reject });
    ws.send(JSON.stringify({ id: nextId, method, params }));
  });

  /** Évalue une expression, ou une fonction avec ses arguments (JSON), dans la page. */
  async function evaluate(code, ...args) {
    const expression = typeof code === 'function' ? `(${code})(...${JSON.stringify(args)})` : code;
    const { result, exceptionDetails } = await send('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise: true,
    });
    if (exceptionDetails) {
      throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    }
    return result.value;
  }

  async function waitFor(code, ...args) {
    for (let i = 0; i < 200; i++) {
      if (await evaluate(code, ...args).catch(() => false)) return;
      await sleep(50);
    }
    throw new Error(`Condition jamais remplie : ${code}`);
  }

  const touch = (type, points) => send('Input.dispatchTouchEvent', { type, touchPoints: points });

  /** Glisse du doigt par petits pas ; `dx = dy = 0` donne un appui franc. */
  async function swipe(x, y, dx, dy, { steps = 12, onMove } = {}) {
    await touch('touchStart', [{ x, y }]);
    await sleep(30);
    if (dx || dy) {
      for (let i = 1; i <= steps; i++) {
        await touch('touchMove', [{ x: x + dx * i / steps, y: y + dy * i / steps }]);
        await sleep(16);
        await onMove?.(i);
      }
    }
    await touch('touchEnd', []);
    await settle();
  }

  /**
   * Attend que l'écran soit au repos : ni animation en cours, ni défilement.
   * Le délai minimal laisse arriver le clic, émis après le lever du doigt.
   */
  async function settle() {
    await sleep(80);
    await evaluate(async () => {
      const scroll = document.getElementById('scroll');
      const moving = () => document.getAnimations().some(a =>
        a.playState === 'running' && a.effect.getComputedTiming().endTime !== Infinity);
      let last = null;
      for (let still = 0, frames = 0; still < 5 && frames < 180; frames++) {
        await new Promise(requestAnimationFrame);
        still = scroll.scrollTop === last && !moving() ? still + 1 : 0;
        last = scroll.scrollTop;
      }
    });
  }

  const tap = (x, y) => swipe(x, y, 0, 0);

  async function key(name) {
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: name, code: name, windowsVirtualKeyCode: KEY_CODES[name] });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: name, code: name, windowsVirtualKeyCode: KEY_CODES[name] });
  }

  async function mouse(type, x, y) {
    await send('Input.dispatchMouseEvent', {
      type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1,
    });
  }

  const origin = `http://127.0.0.1:${server.address().port}`;

  /** (Re)charge l'app et attend la fin de l'initialisation ; `keepStorage` garde les réglages. */
  async function load({ keepStorage = false } = {}) {
    // Un test échoué en plein geste laisserait ses doigts posés pour le suivant.
    await touch('touchCancel', []).catch(() => {});
    // La page quittée sauvegarde en passant à l'arrière-plan, parfois après le
    // démarrage de la suivante : on l'en empêche, sinon ses réglages y fuient.
    if (!keepStorage) await evaluate(() => { if (window.app) app._saveJSON = () => {}; });
    await send('Page.navigate', { url: 'about:blank' });
    if (!keepStorage) await send('Storage.clearDataForOrigin', { origin, storageTypes: 'indexeddb' });
    await send('Page.navigate', { url: `${origin}/pwa/index.html${keepStorage ? '' : '?vierge'}` });
    // L'écran de chargement s'efface en 400 ms, mais ne capte déjà plus le doigt.
    await waitFor(() => !!window.app && !document.querySelector('.splash:not(.done)'));
  }

  try {
    await send('Page.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: 360, height: 780, deviceScaleFactor: 2, mobile: true });
    await send('Emulation.setTouchEmulationEnabled', { enabled: true });
    await send('Page.addScriptToEvaluateOnNewDocument', {
      source: `if (location.protocol === 'http:') {
        if (location.search === '?vierge') localStorage.clear();
        localStorage.blanket_ui ??= JSON.stringify({ seenHelp: true, lang: 'fr' });
      }`,
    });
  } catch (e) {
    await close();
    throw e;
  }

  return { send, evaluate, waitFor, touch, settle, swipe, tap, key, mouse, load, close };
}
