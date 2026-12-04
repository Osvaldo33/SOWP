// SOWP · servidor del portafolio (Cloudflare Worker)
// - Sirve el sitio estático (binding ASSETS) y, antes que él, /api/* y /media/*.
// - Lo que se edita en el administrador (contenido, contraseña, sesiones, datos de cada archivo) vive en un
//   Durable Object (binding DB): se guarda al instante y se lee igual desde cualquier celular o computadora.
// - Los archivos (canciones, videos, imágenes) van en Workers KV (binding SOWP) en trozos de 8 MB:
//   cada trozo se escribe una sola vez y se lee después, así no hay problemas de retraso.
// - Contraseña: el secreto ADMIN_PASSWORD del Worker; si no existe, la primera vez se crea desde el panel.

const CHUNK = 8 * 1024 * 1024;
const MAX_FILE = 200 * 1024 * 1024;
const MAX_STATE = 512 * 1024;
const SESSION_TTL = 60 * 60 * 24 * 30;
const TYPES = /^(audio|video|image)\/[a-z0-9.+-]+$/i;

// ---------- almacén con consistencia inmediata ----------
export class Store {
  constructor(ctx) { this.ctx = ctx; }
  async fetch(req) {
    const { op, k, v, ttl } = await req.json();
    const s = this.ctx.storage;
    if (op === 'get') {
      const r = await s.get(k);
      if (r == null) return Response.json({ v: null });
      if (r.exp && r.exp < Date.now()) { await s.delete(k); return Response.json({ v: null }); }
      return Response.json({ v: r.v });
    }
    if (op === 'put') { await s.put(k, { v, exp: ttl ? Date.now() + ttl * 1000 : 0 }); return Response.json({ ok: true }); }
    if (op === 'del') { await s.delete(k); return Response.json({ ok: true }); }
    return new Response('op', { status: 400 });
  }
}
function db(env) {
  const stub = env.DB.get(env.DB.idFromName('sowp'));
  const call = async (body) => (await stub.fetch('https://store/', { method: 'POST', body: JSON.stringify(body) })).json();
  return {
    get: async (k) => (await call({ op: 'get', k })).v,
    put: (k, v, ttl) => call({ op: 'put', k, v, ttl }),
    del: (k) => call({ op: 'del', k })
  };
}
// lo que se guardó con la versión anterior (todo en KV) se pasa una vez al almacén nuevo
async function getMigrating(env, D, k) {
  let v = await D.get(k);
  if (v == null && env.SOWP) { const old = await env.SOWP.get(k); if (old != null) { await D.put(k, old); v = old; } }
  return v;
}

const json = (o, status = 200) => new Response(JSON.stringify(o), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
});
const hex = (buf) => [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, '0')).join('');
async function sha256(s) { return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))); }
function rand(n) { const a = new Uint8Array(n); crypto.getRandomValues(a); return hex(a); }
function same(a, b) { if (!a || !b || a.length !== b.length) return false; let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0; }

async function passHash(env, D) {
  if (env.ADMIN_PASSWORD) return sha256('sowp:' + env.ADMIN_PASSWORD);
  return getMigrating(env, D, 'admin:pw');
}
async function newSession(D) { const t = rand(24); await D.put('session:' + t, 1, SESSION_TTL); return t; }
function token(req) { const h = req.headers.get('authorization') || ''; const t = h.startsWith('Bearer ') ? h.slice(7) : ''; return /^[0-9a-f]{48}$/.test(t) ? t : ''; }
async function authed(req, env, D) {
  const t = token(req); if (!t) return false;
  if (await D.get('session:' + t)) return true;
  if (env.SOWP && (await env.SOWP.get('session:' + t)) === '1') { await D.put('session:' + t, 1, SESSION_TTL); return true; }
  return false;
}
async function body(req, max) {
  const len = +(req.headers.get('content-length') || 0);
  if (len > max) return null;
  const t = await req.text();
  if (t.length > max) return null;
  try { return JSON.parse(t); } catch (e) { return null; }
}
function mediaIds(state) {
  const ids = new Set();
  String(state || '').replace(/\/media\/([0-9a-f]{24})/g, (_, id) => { ids.add(id); return _; });
  return ids;
}
async function dropMedia(env, D, id) {
  const meta = await D.get('m:' + id);
  if (!meta) return;
  for (let i = 0; i < meta.n; i++) await env.SOWP.delete('m:' + id + ':' + i);
  await D.del('m:' + id);
}

async function api(req, env, url, ctx, D) {
  const p = url.pathname, M = req.method;
  if (p === '/api/info' && M === 'GET') {
    return json({ ok: true, v: 3, setup: !(await passHash(env, D)), chunk: CHUNK, maxFile: MAX_FILE });
  }
  if (p === '/api/state' && M === 'GET') {
    const s = await getMigrating(env, D, 'state');
    return new Response(s || '{}', { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
  }
  if (p === '/api/setup' && M === 'POST') {
    if (await passHash(env, D)) return json({ error: 'ya_configurado' }, 409);
    const b = await body(req, 4096);
    if (!b || typeof b.password !== 'string' || b.password.length < 8) return json({ error: 'contrasena_corta' }, 400);
    await D.put('admin:pw', await sha256('sowp:' + b.password));
    return json({ ok: true, token: await newSession(D) });
  }
  if (p === '/api/login' && M === 'POST') {
    const h = await passHash(env, D);
    if (!h) return json({ error: 'sin_contrasena', setup: true }, 409);
    const b = await body(req, 4096);
    if (!b || typeof b.password !== 'string') return json({ error: 'datos' }, 400);
    if (!same(await sha256('sowp:' + b.password), h)) return json({ error: 'contrasena_incorrecta' }, 401);
    return json({ ok: true, token: await newSession(D) });
  }
  if (p === '/api/logout' && M === 'POST') {
    const t = token(req); if (t) await D.del('session:' + t);
    return json({ ok: true });
  }

  if (!(await authed(req, env, D))) return json({ error: 'sin_sesion' }, 401);

  if (p === '/api/me' && M === 'GET') return json({ ok: true });
  if (p === '/api/state' && M === 'PUT') {
    const s = await body(req, MAX_STATE);
    if (!s || typeof s !== 'object' || Array.isArray(s)) return json({ error: 'contenido_invalido' }, 400);
    s.saved = new Date().toISOString();
    const txt = JSON.stringify(s);
    const prev = await getMigrating(env, D, 'state');
    await D.put('state', txt);
    if (prev) {
      const now = mediaIds(txt);
      const gone = [...mediaIds(prev)].filter((id) => !now.has(id));
      if (gone.length) ctx.waitUntil(Promise.all(gone.map((id) => dropMedia(env, D, id))));
    }
    return json({ ok: true, saved: s.saved });
  }
  // subida en trozos: POST /api/media → PUT /api/media/:id/:n (cada trozo) → POST /api/media/:id/done
  if (p === '/api/media' && M === 'POST') {
    const b = await body(req, 4096);
    if (!b || !TYPES.test(b.type || '') || /svg/i.test(b.type) || !(b.size > 0) || b.size > MAX_FILE) return json({ error: 'archivo_no_permitido' }, 400);
    const id = rand(12);
    await D.put('up:' + id, { t: b.type, s: b.size, name: String(b.name || '').slice(0, 120), n: Math.ceil(b.size / CHUNK) }, 86400);
    return json({ id, chunk: CHUNK });
  }
  let m = p.match(/^\/api\/media\/([0-9a-f]{24})\/(\d+)$/);
  if (m && M === 'PUT') {
    const up = await D.get('up:' + m[1]);
    const n = +m[2];
    if (!up || n >= up.n) return json({ error: 'subida_desconocida' }, 404);
    const buf = await req.arrayBuffer();
    const want = n < up.n - 1 ? CHUNK : up.s - CHUNK * (up.n - 1);
    if (buf.byteLength !== want) return json({ error: 'tamano_de_trozo', want, got: buf.byteLength }, 400);
    await env.SOWP.put('m:' + m[1] + ':' + n, buf);
    return json({ ok: true });
  }
  m = p.match(/^\/api\/media\/([0-9a-f]{24})\/done$/);
  if (m && M === 'POST') {
    const up = await D.get('up:' + m[1]);
    if (!up) return json({ error: 'subida_desconocida' }, 404);
    await D.put('m:' + m[1], up);
    await D.del('up:' + m[1]);
    return json({ ok: true, url: '/media/' + m[1], type: up.t, size: up.s, name: up.name });
  }
  return json({ error: 'no_encontrado' }, 404);
}

async function media(req, env, D, id) {
  let meta = await D.get('m:' + id);
  if (!meta && env.SOWP) { meta = await env.SOWP.get('m:' + id, 'json'); if (meta) await D.put('m:' + id, meta); }
  if (!meta) return new Response('No encontrado', { status: 404 });
  const size = meta.s;
  const h = new Headers({
    'content-type': meta.t, 'accept-ranges': 'bytes', 'cache-control': 'public, max-age=31536000, immutable',
    'x-content-type-options': 'nosniff', 'etag': '"' + id + '"'
  });
  let start = 0, end = size - 1, status = 200;
  const r = (req.headers.get('range') || '').match(/^bytes=(\d*)-(\d*)$/);
  if (r && (r[1] || r[2])) {
    if (r[1]) { start = +r[1]; if (r[2]) end = Math.min(+r[2], size - 1); }
    else { start = Math.max(0, size - +r[2]); }
    if (start > end || start >= size) return new Response(null, { status: 416, headers: { 'content-range': 'bytes */' + size } });
    status = 206; h.set('content-range', 'bytes ' + start + '-' + end + '/' + size);
  }
  h.set('content-length', String(end - start + 1));
  if (req.method === 'HEAD') return new Response(null, { status, headers: h });
  const first = Math.floor(start / CHUNK), last = Math.floor(end / CHUNK);
  let i = first;
  const stream = new ReadableStream({
    async pull(ctl) {
      if (i > last) { ctl.close(); return; }
      const buf = await env.SOWP.get('m:' + id + ':' + i, 'arrayBuffer');
      if (!buf) { ctl.error(new Error('trozo perdido')); return; }
      const off = i * CHUNK, a = Math.max(0, start - off), b = Math.min(buf.byteLength, end - off + 1);
      ctl.enqueue(new Uint8Array(buf, a, b - a)); i++;
    }
  });
  return new Response(stream, { status, headers: h });
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    try {
      if (url.pathname.startsWith('/api/')) return await api(req, env, url, ctx, db(env));
      const m = url.pathname.match(/^\/media\/([0-9a-f]{24})$/);
      if (m && (req.method === 'GET' || req.method === 'HEAD')) return await media(req, env, db(env), m[1]);
      if (url.pathname.startsWith('/media/')) return new Response('No encontrado', { status: 404 });
    } catch (e) {
      return json({ error: 'servidor', detalle: String(e && e.message || e) }, 500);
    }
    return env.ASSETS.fetch(req);
  }
};
