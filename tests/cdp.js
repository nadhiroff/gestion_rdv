// Pilotage minimal de Chromium par le protocole DevTools (comme Playwright), en TEMPS RÉEL.
// Chaque navigateur = un processus séparé avec son propre profil (cookies, stockage, session isolés).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

async function launch(name, { chrome = process.env.CHROME || 'chromium', width = 1300, height = 900, mobile = false } = {}) {
  // Chromium « snap » ne peut pas écrire dans /tmp : profils dans ~/snap/chromium/common s'il existe
  const snapDir = path.join(os.homedir(), 'snap', 'chromium', 'common');
  const base = process.env.CDP_PROFILE_DIR || (fs.existsSync(snapDir) ? snapDir : os.tmpdir());
  const prof = fs.mkdtempSync(path.join(base, `rdv-${name}-`));
  const proc = spawn(chrome, ['--headless', '--no-sandbox', '--disable-gpu', '--remote-debugging-port=0', `--user-data-dir=${prof}`, `--window-size=${width},${height}`, 'about:blank'], { stdio: 'ignore' });
  const portFile = path.join(prof, 'DevToolsActivePort');
  for (let i = 0; i < 150 && !fs.existsSync(portFile); i++) await new Promise((r) => setTimeout(r, 100));
  if (!fs.existsSync(portFile)) { proc.kill('SIGKILL'); throw new Error(`Chromium « ${name} » n'a pas démarré`); }
  const port = fs.readFileSync(portFile, 'utf8').split('\n')[0];
  const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const ws = new WebSocket(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r, { once: true }));
  let id = 0; const pending = new Map(); const consoleErrors = [];
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    if (m.method === 'Runtime.exceptionThrown') consoleErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') consoleErrors.push(m.params.args.map((a) => a.value ?? a.description).join(' '));
  });
  const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  await send('Runtime.enable'); await send('Page.enable');
  if (mobile) await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: true });
  return {
    name, consoleErrors,
    async goto(url) { await send('Page.navigate', { url }); await new Promise((r) => setTimeout(r, 1500)); },
    // Évalue une expression (async autorisé) dans la page et renvoie sa valeur
    async eval(expr) {
      const r = await send('Runtime.evaluate', { expression: `(async()=>{ ${expr} })()`, awaitPromise: true, returnByValue: true });
      if (r.result.exceptionDetails) throw new Error(`[${name}] ${r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text}`);
      return r.result.result.value;
    },
    send, // commande DevTools brute (ex. Network.emulateNetworkConditions)
    async screenshot(file) { const r = await send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(file, Buffer.from(r.result.data, 'base64')); },
    async close() { try { ws.close(); } catch {} proc.kill('SIGKILL'); setTimeout(() => fs.rmSync(prof, { recursive: true, force: true }), 500); },
  };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
module.exports = { launch, sleep };
