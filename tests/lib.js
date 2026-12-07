// Outils communs aux tests : appels HTTP avec cookies de session (HttpOnly) et jeton anti-CSRF,
// comme le ferait un navigateur. Chaque « client » a sa propre session (clients séparés).
const BASE = (process.env.API || 'http://localhost:4000');
let ipSeq = 1;

function newClient() {
  const jar = {};
  const client = {
    jar,
    async call(method, path, body, extraHeaders = {}) {
      const headers = { 'Content-Type': 'application/json', 'X-Forwarded-For': `10.${(ipSeq >> 16) & 255}.${(ipSeq >> 8) & 255}.${ipSeq++ & 255}`, ...extraHeaders };
      const cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
      if (cookie) headers.Cookie = cookie;
      if (method !== 'GET' && jar.rdv_csrf && !('X-CSRF-Token' in extraHeaders)) headers['X-CSRF-Token'] = decodeURIComponent(jar.rdv_csrf);
      const r = await fetch(BASE + '/api' + path, { method, headers, body: body == null ? undefined : JSON.stringify(body) });
      for (const c of r.headers.getSetCookie ? r.headers.getSetCookie() : []) {
        const [kv] = c.split(';'); const i = kv.indexOf('=');
        const k = kv.slice(0, i), v = kv.slice(i + 1);
        if (v === '' || /Expires=Thu, 01 Jan 1970/i.test(c)) delete jar[k]; else jar[k] = v;
      }
      let j = {}; try { j = await r.json(); } catch {}
      return { s: r.status, j, headers: r.headers };
    },
  };
  return client;
}

// Client admin connecté (code lu dans ADMIN_CODE_TEST, jamais écrit dans un fichier)
async function adminClient() {
  if (!process.env.ADMIN_CODE_TEST) {
    console.error('Définissez ADMIN_CODE_TEST (code admin de la base LOCALE) : ADMIN_CODE_TEST=xxxx node ' + process.argv[1]);
    process.exit(2);
  }
  const c = newClient();
  const r = await c.call('POST', '/admin/login', { code: process.env.ADMIN_CODE_TEST });
  if (r.s !== 200) { console.error('Connexion admin impossible :', r.s, r.j.error); process.exit(2); }
  return c;
}

// call(m, p, b, admin) : si « admin » est fourni, la requête part avec sa session ; sinon en visiteur anonyme
const anon = newClient();
function call(m, p, b, admin) { return (admin || anon).call(m, p, b); }

module.exports = { newClient, adminClient, call, BASE };
