// SOWP · servidor del portafolio (Cloudflare Worker + Workers KV)
// - Sirve el sitio estático (binding ASSETS) y, antes que él, /api/* y /media/*.
// - Guarda lo que se edita en el administrador (textos, ajustes y referencias a archivos) en KV, para todos los visitantes.
// - Guarda canciones, videos e imágenes en KV en trozos de 8 MB (KV admite hasta 25 MiB por valor),
//   así no hace falta R2 ni tarjeta; los sirve con soporte de Range para que los videos se puedan adelantar.
// - Contraseña: la variable secreta ADMIN_PASSWORD del Worker; si no existe, la primera vez se crea desde el panel.

const CHUNK = 8 * 1024 * 1024;               // tamaño de cada trozo que sube el panel
const MAX_FILE = 200 * 1024 * 1024;          // tope por archivo
const MAX_STATE = 512 * 1024;                // tope del JSON de contenido
const SESSION_TTL = 60 * 60 * 24 * 30;       // 30 días
const TYPES = /^(audio|video|image)\/[a-z0-9.+-]+$/i;

const json = (o, status = 200) => new Response(JSON.stringify(o), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
});
const hex = (buf) => [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, '0')).join('');
async function sha256(s) { return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))); }
function rand(n) { const a = new Uint8Array(n); crypto.getRandomValues(a); return hex(a); }
function same(a, b) { if (!a || !b || a.length !== b.length) return false; let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0; }

async function passHash(env) {
  if (env.ADMIN_PASSWORD) return sha256('sowp:' + env.ADMIN_PASSWORD);
  return env.SOWP.get('admin:pw');
}
async function newSession(env) {
  const t = rand(24);
  await env.SOWP.put('session:' + t, '1', { expirationTtl: SESSION_TTL });
  return t;
}
async function authed(req, env) {
  const h = req.headers.get('authorization') || '';
  const t = h.startsWith('Bearer ') ? h.slice(7) : '';
  if (!/^[0-9a-f]{48}$/.test(t)) return false;
  return (await env.SOWP.get('session:' + t)) === '1';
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
  JSON.stringify(state || {}).replace(/\/media\/([0-9a-f]{24})/g, (_, id) => { ids.add(id); return _; });
  return ids;
}
async function dropMedia(env, id) {
  const meta = await env.SOWP.get('m:' + id, 'json');
  if (!meta) return;
  for (let i = 0; i < meta.n; i++) await env.SOWP.delete('m:' + id + ':' + i);
  await env.SOWP.delete('m:' + id);
}

async function api(req, env, url, ctx) {
  const p = url.pathname, M = req.method;
  if (p === '/api/info' && M === 'GET') {
    return json({ ok: true, setup: !(await passHash(env)), chunk: CHUNK, maxFile: MAX_FILE });
  }
  if (p === '/api/state' && M === 'GET') {
    const s = await env.SOWP.get('state');
    return new Response(s || '{}', { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
  }
  if (p === '/api/setup' && M === 'POST') {
    if (await passHash(env)) return json({ error: 'ya_configurado' }, 409);
    const b = await body(req, 4096);
    if (!b || typeof b.password !== 'string' || b.password.length < 8) return json({ error: 'contrasena_corta' }, 400);
    await env.SOWP.put('admin:pw', await sha256('sowp:' + b.password));
    return json({ ok: true, token: await newSession(env) });
  }
  if (p === '/api/login' && M === 'POST') {
    const h = await passHash(env);
    if (!h) return json({ error: 'sin_contrasena', setup: true }, 409);
    const b = await body(req, 4096);
    if (!b || typeof b.password !== 'string') return json({ error: 'datos' }, 400);
    if (!same(await sha256('sowp:' + b.password), h)) return json({ error: 'contrasena_incorrecta' }, 401);
    return json({ ok: true, token: await newSession(env) });
  }
  if (p === '/api/logout' && M === 'POST') {
    const h = req.headers.get('authorization') || '';
    if (h.startsWith('Bearer ')) await env.SOWP.delete('session:' + h.slice(7));
    return json({ ok: true });
  }

  // a partir de aquí, solo con sesión
  if (!(await authed(req, env))) return json({ error: 'sin_sesion' }, 401);

  if (p === '/api/me' && M === 'GET') return json({ ok: true });
  if (p === '/api/state' && M === 'PUT') {
    const s = await body(req, MAX_STATE);
    if (!s || typeof s !== 'object' || Array.isArray(s)) return json({ error: 'contenido_invalido' }, 400);
    s.saved = new Date().toISOString();
    const prev = await env.SOWP.get('state', 'json');
    await env.SOWP.put('state', JSON.stringify(s));
    if (prev) {                                   // borra los archivos que ya no usa nadie
      const now = mediaIds(s), old = mediaIds(prev);
      const gone = [...old].filter((id) => !now.has(id));
      if (gone.length) ctx.waitUntil(Promise.all(gone.map((id) => dropMedia(env, id))));
    }
    return json({ ok: true, saved: s.saved });
  }
  // subida en trozos: POST /api/media (crea) → PUT /api/media/:id/:n (cada trozo) → POST /api/media/:id/done
  if (p === '/api/media' && M === 'POST') {
    const b = await body(req, 4096);
    if (!b || !TYPES.test(b.type || '') || /svg/i.test(b.type) || !(b.size > 0) || b.size > MAX_FILE) return json({ error: 'archivo_no_permitido' }, 400);
    const id = rand(12);
    await env.SOWP.put('up:' + id, JSON.stringify({ t: b.type, s: b.size, name: String(b.name || '').slice(0, 120), n: Math.ceil(b.size / CHUNK) }), { expirationTtl: 86400 });
    return json({ id, chunk: CHUNK });
  }
  let m = p.match(/^\/api\/media\/([0-9a-f]{24})\/(\d+)$/);
  if (m && M === 'PUT') {
    const up = await env.SOWP.get('up:' + m[1], 'json');
    const n = +m[2];
    if (!up || n >= up.n) return json({ error: 'subida_desconocida' }, 404);
    const len = +(req.headers.get('content-length') || 0);
    const want = n < up.n - 1 ? CHUNK : up.s - CHUNK * (up.n - 1);
    if (len !== want) return json({ error: 'tamano_de_trozo', want }, 400);
    await env.SOWP.put('m:' + m[1] + ':' + n, await req.arrayBuffer());
    return json({ ok: true });
  }
  m = p.match(/^\/api\/media\/([0-9a-f]{24})\/done$/);
  if (m && M === 'POST') {
    const up = await env.SOWP.get('up:' + m[1], 'json');
    if (!up) return json({ error: 'subida_desconocida' }, 404);
    await env.SOWP.put('m:' + m[1], JSON.stringify(up));
    await env.SOWP.delete('up:' + m[1]);
    return json({ ok: true, url: '/media/' + m[1], type: up.t, size: up.s, name: up.name });
  }
  return json({ error: 'no_encontrado' }, 404);
}

async function media(req, env, id) {
  const meta = await env.SOWP.get('m:' + id, 'json');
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
      if (url.pathname.startsWith('/api/')) return await api(req, env, url, ctx);
      const m = url.pathname.match(/^\/media\/([0-9a-f]{24})$/);
      if (m && (req.method === 'GET' || req.method === 'HEAD')) return await media(req, env, m[1]);
      if (url.pathname.startsWith('/media/')) return new Response('No encontrado', { status: 404 });
    } catch (e) {
      return json({ error: 'servidor', detalle: String(e && e.message || e) }, 500);
    }
    return env.ASSETS.fetch(req);
  }
};
