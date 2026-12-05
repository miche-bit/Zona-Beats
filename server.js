(function loadEnv() {
  const fs = require('node:fs');
  const path = require('node:path');
  const envPath = path.join(__dirname, '.env');
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, 'utf8');
  content.split('\n').forEach((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return;
    const idx = trimmed.indexOf('=');
    if (idx === -1) return;
    const key = trimmed.slice(0, idx).trim();
    let value = trimmed.slice(idx + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = value;
  });
})();

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { URL } = require('node:url');
const zlib = require('node:zlib');
const seoMod = require('./seo');

const db = require('./db');
const { issueStreamToken, validateStreamToken } = require('./streamAuth');
const { enviarBackup, restaurarDesdeZip, limpiarRestosRestauracion } = require('./backup');
const { DatabaseSync } = require('node:sqlite');
const { buildLicensePdf, buildRegistroPdf, buildPedidoPdf, buildCartaContentIdPdf, buildReporteMensualPdf, LICENSE_LABELS_V2, etiquetaLicencia } = require('./license');
const LICENSE_LABELS = LICENSE_LABELS_V2; // nombres de hoy (los de un pedido viejo salen con etiquetaLicencia y su versión)
const almacen = require('./almacen');
const originalidad = require('./originalidad');
const qvapay = require('./qvapay');
const eltoque = require('./eltoque');
const onda = require('./onda');

// Cuerpo JSON de una petición: si no es un objeto (null, un número, una lista…) se trata como vacío.
// Un JSON mal formado sigue lanzando el error, para que cada ruta responda 400.
function jsonObjeto(txt) {
  const v = JSON.parse(txt);
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
}
const producerAuth = require('./producerAuth');
const forense = require('./forense');
const { applyWatermark, bitsWav, formatoAudio, getDurationSeconds, transcodificarMp3, miniaturaImagen, cortarDemo, cortarMuestra, marcarEntrega } = require('./watermark');
const { pipeline } = require('node:stream/promises');
const { Transform } = require('node:stream');

const PORT = process.env.PORT || 3000;

// ---------- Configuración por variables de entorno (Railway > Variables) ----------
// ALLOWED_ORIGINS: otros dominios que pueden usar la API desde el navegador, separados por coma
//   (ej. https://zonabeats.com). Vacío = solo el propio dominio de la app (lo más seguro).
// RATE_LIMIT_API_PER_MIN: pedidos a la API por minuto y por conexión antes de frenar (por defecto 1200).
// MAX_CONNECTIONS: conexiones abiertas a la vez como máximo (0 = sin límite).
const numeroEnv = (nombre, porDefecto, minimo) => {
  const n = parseInt(process.env[nombre], 10);
  return Number.isFinite(n) && n >= minimo ? n : porDefecto;
};
const CONFIG = {
  origenesPermitidos: String(process.env.ALLOWED_ORIGINS || '').split(',').map(o => o.trim().replace(/\/+$/, '')).filter(Boolean),
  limiteApiPorMinuto: numeroEnv('RATE_LIMIT_API_PER_MIN', 1200, 60),
  maxConexiones: numeroEnv('MAX_CONNECTIONS', 0, 0),
};
for (const o of CONFIG.origenesPermitidos) {
  if (!/^https?:\/\/[^/\s]+$/.test(o)) console.warn(`ATENCIÓN: ALLOWED_ORIGINS tiene un valor inválido («${o}»). Usa el formato https://dominio.com`);
}
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'cambiaesto123';
const EN_PRODUCCION = Boolean(process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_ENVIRONMENT_NAME ||
  process.env.RAILWAY_PROJECT_ID || process.env.RAILWAY_VOLUME_MOUNT_PATH) || process.env.NODE_ENV === 'production';
// En el servidor de verdad no se deja entrar con la contraseña de ejemplo: cualquiera la conoce.
const PASSWORD_DE_EJEMPLO = !process.env.ADMIN_PASSWORD || process.env.ADMIN_PASSWORD === 'cambiaesto123';
if (EN_PRODUCCION && PASSWORD_DE_EJEMPLO) {
  console.warn('ATENCIÓN: falta la variable ADMIN_PASSWORD (o sigue siendo la de ejemplo). El panel de administración queda bloqueado hasta que la pongas en Railway > Variables.');
} else if (EN_PRODUCCION && ADMIN_PASSWORD.length < 10) {
  console.warn('ATENCIÓN: ADMIN_PASSWORD es corta. Usa una de al menos 10 caracteres.');
}
// Si no se define ADMIN_SESSION_SECRET se genera una vez y se guarda en la base de datos,
// así un reinicio o un deploy no cierra la sesión del administrador.
function secretoDeSesion() {
  if (process.env.ADMIN_SESSION_SECRET) return process.env.ADMIN_SESSION_SECRET;
  const fila = db.prepare("SELECT valor FROM app_secrets WHERE clave = 'admin_session'").get();
  if (fila && fila.valor) return fila.valor;
  const nuevo = crypto.randomBytes(32).toString('hex');
  db.prepare("INSERT OR REPLACE INTO app_secrets (clave, valor) VALUES ('admin_session', ?)").run(nuevo);
  return nuevo;
}
const ADMIN_SESSION_SECRET = secretoDeSesion();
// La firma depende también de la contraseña: si la cambias, todas las sesiones abiertas se cierran.
const CLAVE_FIRMA_ADMIN = crypto.createHash('sha256').update(`${ADMIN_SESSION_SECRET}|${ADMIN_PASSWORD}`).digest();

const DATA_ROOT = process.env.RAILWAY_VOLUME_MOUNT_PATH || __dirname;
const UPLOADS_AUDIO = path.join(DATA_ROOT, 'uploads', 'audio');
const UPLOADS_COVERS = path.join(DATA_ROOT, 'uploads', 'covers');
const UPLOADS_RECEIPTS = path.join(DATA_ROOT, 'uploads', 'receipts');
const UPLOADS_WATERMARK = path.join(DATA_ROOT, 'uploads', 'watermark');
const TMP_PROCESSING = path.join(DATA_ROOT, 'uploads', 'tmp');
const UPLOADS_MASTERS = path.join(DATA_ROOT, 'uploads', 'masters');
[UPLOADS_AUDIO, UPLOADS_COVERS, UPLOADS_RECEIPTS, UPLOADS_WATERMARK, TMP_PROCESSING, UPLOADS_MASTERS].forEach(d => fs.mkdirSync(d, { recursive: true }));

// ---------- Archivos maestros: en el volumen o en el bucket ----------
// El MP3 320, el WAV, el audio original y las copias de entrega se crean en uploads/masters.
// Con el bucket configurado pasan solos a él (prefijo «masters/») y se borran del volumen; así el volumen
// solo guarda la base de datos, las portadas y los previews. Cuando hace falta procesar uno que ya está en
// el bucket (marca forense, AudD, muestra…), se baja una copia temporal y se borra al terminar.
// Los previews y portadas se quedan en el volumen: son livianos y la tienda los pide todo el tiempo.
const DIR_CACHE = path.join(TMP_PROCESSING, 'cache');
fs.rmSync(DIR_CACHE, { recursive: true, force: true });       // copias temporales que quedaron de un reinicio
fs.mkdirSync(DIR_CACHE, { recursive: true });
const PREFIJO_BUCKET = 'masters/';
// un archivo recién creado se espera un rato antes de subirlo (puede estar escribiéndose o procesándose)
const ESPERA_SUBIDA_MS = Math.max(0, Number(process.env.ZB_BUCKET_ESPERA_SEG ?? 600)) * 1000;
const CADA_SUBIDA_MS = Math.max(5, Number(process.env.ZB_BUCKET_CADA_SEG) || 300) * 1000;
const maestrosEnUso = new Map();
const usarMaestro = (n, d) => { const v = (maestrosEnUso.get(n) || 0) + d; if (v > 0) maestrosEnUso.set(n, v); else maestrosEnUso.delete(n); };

function maestroLocal(nombre) {
  if (!nombre || nombre !== path.basename(nombre)) return null;
  const p = path.join(UPLOADS_MASTERS, nombre);
  try { return fs.statSync(p).isFile() ? p : null; } catch { return null; }
}
function maestroRemoto(nombre) {
  if (!nombre) return null;
  return db.prepare('SELECT clave, size FROM archivos_bucket WHERE nombre = ?').get(nombre) || null;
}
function archivoExiste(nombre) {
  return Boolean(maestroLocal(nombre) || (almacen.activo() && maestroRemoto(nombre)));
}
// dónde está y cuánto pesa (null si no existe)
function infoMaestro(nombre) {
  const local = maestroLocal(nombre);
  if (local) { try { return { local, size: fs.statSync(local).size }; } catch { /* se borró recién */ } }
  const r = almacen.activo() ? maestroRemoto(nombre) : null;
  return r ? { remoto: r.clave, size: Number(r.size) || 0 } : null;
}
// Ruta local del archivo para procesarlo; si está en el bucket se baja una copia que se borra al terminar.
// La copia conserva el nombre original (la caché de AudD lo usa para reconocer el mismo audio).
async function conMaestro(nombre, fn) {
  usarMaestro(nombre, 1);
  try {
    const local = maestroLocal(nombre);
    if (local) return await fn(local);
    const r = almacen.activo() ? maestroRemoto(nombre) : null;
    if (!r) throw new Error(`no se encontró el archivo ${nombre}`);
    const dir = path.join(DIR_CACHE, crypto.randomUUID());
    fs.mkdirSync(dir);
    try {
      const copia = path.join(dir, nombre);
      await almacen.bajarArchivo(r.clave, copia);
      return await fn(copia);
    } finally { fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {}); }
  } finally { usarMaestro(nombre, -1); }
}
// borra el archivo del volumen y del bucket
function borrarMaestro(nombre) {
  if (!nombre || nombre !== path.basename(nombre)) return;
  const local = path.join(UPLOADS_MASTERS, nombre);
  fs.promises.unlink(local).catch(() => {});
  const r = maestroRemoto(nombre);
  if (r) {
    db.prepare('DELETE FROM archivos_bucket WHERE nombre = ?').run(nombre);
    almacen.borrar(r.clave);
  }
}
// archivos de masters que la app usa (los STEMS y packs tienen su propio camino al bucket)
function maestrosReferenciados() {
  const s = new Set();
  for (const r of db.prepare(`SELECT master_filename a, mp3_filename b, wav_filename c, mon_mp3_filename d, tagwav_filename e,
      demo_filename f, demo_wav_filename g FROM tracks`).all()) for (const v of Object.values(r)) if (v) s.add(v);
  for (const r of db.prepare("SELECT forense_wav a, forense_mp3 b FROM orders WHERE forense_wav != '' OR forense_mp3 != ''").all()) {
    if (r.a) s.add(r.a);
    if (r.b) s.add(r.b);
  }
  return s;
}
const estadoBucket = { subiendo: false, ultimaRevision: '', ultimoError: '', subidosEnVuelta: 0 };
async function subirMaestrosAlBucket() {
  if (!almacen.activo() || estadoBucket.subiendo) return;
  estadoBucket.subiendo = true;
  estadoBucket.subidosEnVuelta = 0;
  try {
    const refs = maestrosReferenciados();
    let nombres = [];
    try { nombres = fs.readdirSync(UPLOADS_MASTERS); } catch { nombres = []; }
    for (const nombre of nombres) {
      const usado = refs.has(nombre) || /^entrega-\d+-demo\.(mp3|wav)$/.test(nombre);
      if (!usado || maestrosEnUso.has(nombre)) continue;
      const local = path.join(UPLOADS_MASTERS, nombre);
      let st;
      try { st = fs.statSync(local); } catch { continue; }
      if (!st.isFile() || Date.now() - st.mtimeMs < ESPERA_SUBIDA_MS) continue;
      try {
        if (!maestroRemoto(nombre)) {
          const clave = PREFIJO_BUCKET + nombre;
          const size = await almacen.subirArchivo(local, clave, { tipo: contentTypeDescarga(path.extname(nombre).toLowerCase()) });
          const enBucket = await almacen.tamano(clave);
          if (enBucket !== st.size || size !== st.size) throw new Error(`el bucket guardó ${enBucket} bytes de ${st.size}`);
          db.prepare("INSERT OR REPLACE INTO archivos_bucket (nombre, clave, size, subido_at) VALUES (?, ?, ?, datetime('now'))").run(nombre, clave, st.size);
          // si mientras subía lo borraron (beat eliminado, WAV reemplazado), se borra también del bucket
          if (!maestrosReferenciados().has(nombre) && !/^entrega-/.test(nombre)) { borrarMaestro(nombre); continue; }
          estadoBucket.subidosEnVuelta++;
        }
        if (!maestrosEnUso.has(nombre)) fs.unlinkSync(local);
      } catch (e) {
        estadoBucket.ultimoError = `${nombre}: ${String(e.message || e).slice(0, 200)}`;
        console.error('No se pudo pasar al bucket', nombre, e.message);
      }
    }
    estadoBucket.ultimaRevision = new Date().toISOString();
  } finally { estadoBucket.subiendo = false; }
}
// al arrancar, el registro de Railway dice si el bucket responde (para el desarrollador; el admin no ve detalles técnicos)
if (almacen.activo()) {
  almacen.probar().then((r) => console.log(r.ok ? `Bucket conectado (${r.ms} ms)` : `ATENCIÓN: el bucket no responde: ${r.error}`));
} else console.log('Sin bucket: la música se guarda en el volumen');
setTimeout(() => { subirMaestrosAlBucket().catch((e) => console.error('Bucket:', e.message)); }, 20 * 1000).unref();
setInterval(() => { subirMaestrosAlBucket().catch((e) => console.error('Bucket:', e.message)); }, CADA_SUBIDA_MS).unref();

const MAX_COVER_BYTES = 8 * 1024 * 1024;  // 8MB portada
const MAX_RECEIPT_BYTES = 12 * 1024 * 1024; // 12MB comprobante (fotos de capturas de pantalla pueden pesar más que una portada)
const MAX_WATERMARK_BYTES = 10 * 1024 * 1024; // 10MB para el audio corto de la voz de marca de agua

function signSession() {
  const payload = `admin:${Date.now()}`;
  const sig = crypto.createHmac('sha256', CLAVE_FIRMA_ADMIN).update(payload).digest('hex');
  return Buffer.from(`${payload}.${sig}`).toString('base64');
}

function verifySession(cookieValue) {
  try {
    if (EN_PRODUCCION && PASSWORD_DE_EJEMPLO) return false;
    const decoded = Buffer.from(String(cookieValue), 'base64').toString('utf8');
    const [payload, sig] = decoded.split('.');
    if (!payload || !sig) return false;
    const expectedSig = crypto.createHmac('sha256', CLAVE_FIRMA_ADMIN).update(payload).digest('hex');
    const a = Buffer.from(sig);
    const b = Buffer.from(expectedSig);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
    const ts = Number(payload.split(':')[1]);
    return Number.isFinite(ts) && Date.now() - ts < 1000 * 60 * 60 * 12 && ts <= Date.now() + 60000;
  } catch {
    return false;
  }
}

function getCookie(req, name) {
  const header = req.headers.cookie || '';
  const parts = header.split(';').map(p => p.trim());
  for (const p of parts) {
    if (!p.startsWith(name + '=')) continue;
    // una cookie mal formada (por ejemplo, con un % suelto) cuenta como sesión inexistente
    try { return decodeURIComponent(p.slice(name.length + 1)); } catch { return null; }
  }
  return null;
}

function isAdminAuthed(req) {
  const cookie = getCookie(req, 'admin_session');
  return Boolean(cookie && verifySession(cookie));
}

function getAuthedProducer(req) {
  const token = getCookie(req, 'producer_session');
  return producerAuth.getProducerFromSession(token);
}

// Si se responde antes de leer todo el cuerpo (un archivo demasiado grande, un trozo cortado),
// la conexión no se puede reutilizar: se avisa con «Connection: close» y se cierra al terminar.
function cerrarSiQuedoCuerpo(res, headers) {
  const req = res.req;
  if (!req || req.complete) return;
  const tieneCuerpo = Number(req.headers['content-length']) > 0 || Boolean(req.headers['transfer-encoding']);
  if (!tieneCuerpo) return;
  headers.Connection = 'close';
  res.once('finish', () => {
    const socket = req.socket;
    if (socket && !socket.destroyed) setTimeout(() => socket.destroy(), 1500).unref();
  });
}

function sendJSON(res, status, obj, extra) {
  if (res.headersSent || res.destroyed) return;
  const body = JSON.stringify(obj);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...(extra || {}),
  };
  cerrarSiQuedoCuerpo(res, headers);
  res.writeHead(status, headers);
  res.end(body);
}

function sendFile(res, filePath, contentType, cacheSeconds = 0) {
  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) return sendJSON(res, 404, { error: 'No encontrado' });
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': st.size,
      'Cache-Control': cacheSeconds ? `public, max-age=${cacheSeconds}` : 'no-cache',
    });
    fs.createReadStream(filePath).on('error', () => res.destroy()).pipe(res);
  });
}

function aplicarCabecerasSeguridad(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  // CSP: el navegador solo ejecuta scripts de este mismo dominio; un script metido en un nombre o título no corre.
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "connect-src 'self'",
    "frame-ancestors 'self'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
  ].join('; '));
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  // otros sitios no pueden incrustar los audios ni las portadas (evita que usen tu ancho de banda)
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
}

// ---------- CORS y pedidos falsificados desde otros sitios ----------
// Un pedido que cambia datos (POST, PUT, DELETE) solo se acepta si viene de la propia app
// o de un dominio de ALLOWED_ORIGINS. Sin cabecera Origin (apps, curl) se acepta: lo protege la sesión.
function hostPropio(req) {
  return String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase();
}
function origenDelPedido(req) {
  const o = req.headers.origin;
  if (o) return String(o);
  const ref = req.headers.referer;
  if (ref) { try { return new URL(ref).origin; } catch { return 'null'; } }
  return '';
}
function origenPermitido(req, origen) {
  if (!origen) return true;
  if (origen === 'null') return false;
  let host;
  try { host = new URL(origen).host.toLowerCase(); } catch { return false; }
  return host === hostPropio(req) || CONFIG.origenesPermitidos.includes(origen.replace(/\/+$/, ''));
}
function aplicarCors(req, res, origen) {
  // solo se abren las puertas a los dominios de ALLOWED_ORIGINS (el propio dominio no necesita CORS)
  if (origen && CONFIG.origenesPermitidos.includes(origen)) {
    res.setHeader('Access-Control-Allow-Origin', origen);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Vary', 'Origin');
  }
}

function esHttps(req) {
  return String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
}

function cookieSegura(req, nombre, valor, maxAge) {
  return `${nombre}=${encodeURIComponent(valor)}; HttpOnly; Path=/; Max-Age=${maxAge}; SameSite=Lax${esHttps(req) ? '; Secure' : ''}`;
}

// Límite simple de intentos por IP (en memoria) para frenar fuerza bruta.
const rateBuckets = new Map();
// Detrás del proxy de Railway, la IP real es la ÚLTIMA de X-Forwarded-For (la que agrega el proxy);
// la primera la puede inventar cualquiera.
function clientIp(req) {
  const partes = String(req.headers['x-forwarded-for'] || '').split(',').map(x => x.trim()).filter(Boolean);
  return partes.length ? partes[partes.length - 1] : String((req.socket && req.socket.remoteAddress) || '');
}
function limiteAlcanzado(clave, max) {
  const b = rateBuckets.get(clave);
  return Boolean(b && Date.now() <= b.reset && b.count >= max);
}
function sumarIntento(clave, windowMs) {
  const now = Date.now();
  let b = rateBuckets.get(clave);
  if (!b || now > b.reset) { b = { count: 0, reset: now + windowMs }; rateBuckets.set(clave, b); }
  b.count++;
}
function limpiarIntentos(clave) { rateBuckets.delete(clave); }
function rateLimit(req, key, max, windowMs) {
  const k = key + '|' + clientIp(req);
  const now = Date.now();
  let b = rateBuckets.get(k);
  if (!b || now > b.reset) { b = { count: 0, reset: now + windowMs }; rateBuckets.set(k, b); }
  b.count++;
  return b.count <= max;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, b] of rateBuckets) if (now > b.reset) rateBuckets.delete(k);
}, 10 * 60 * 1000).unref();

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let excedido = false;
    req.on('data', (chunk) => {
      if (excedido) return; // lo que sigue se descarta; la respuesta cierra la conexión
      size += chunk.length;
      if (size > maxBytes) {
        excedido = true;
        chunks.length = 0;
        reject(new Error('PAYLOAD_TOO_LARGE'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => { if (!excedido) resolve(Buffer.concat(chunks)); });
    req.on('error', reject);
    req.on('aborted', () => reject(new Error('ABORTED')));
  });
}

function parseMultipart(buffer, boundary) {
  const boundaryBuf = Buffer.from(`--${boundary}`);
  const parts = [];
  let start = buffer.indexOf(boundaryBuf);
  while (start !== -1) {
    const next = buffer.indexOf(boundaryBuf, start + boundaryBuf.length);
    if (next === -1) break;
    let part = buffer.slice(start + boundaryBuf.length, next);
    if (part.slice(0, 2).toString() === '\r\n') part = part.slice(2);
    part = part.slice(0, part.length - 2); // quitar CRLF final antes del siguiente boundary
    if (part.length > 0) parts.push(part);
    start = next;
  }

  return parts.map(part => {
    const headerEnd = part.indexOf('\r\n\r\n');
    const headerStr = part.slice(0, headerEnd).toString('utf8');
    const content = part.slice(headerEnd + 4);

    const nameMatch = headerStr.match(/name="([^"]+)"/);
    const filenameMatch = headerStr.match(/filename="([^"]*)"/);
    const typeMatch = headerStr.match(/Content-Type:\s*([^\r\n]+)/i);

    return {
      name: nameMatch ? nameMatch[1] : null,
      filename: filenameMatch ? filenameMatch[1] : null,
      contentType: typeMatch ? typeMatch[1].trim() : null,
      data: content,
    };
  });
}

// Convierte lo que escribe una persona en un número: "10.000" = 10000, "1.500,50" = 1500.5, "400" = 400.
function parsePrecio(valor, decimales = 2) {
  if (typeof valor === 'number') {
    if (!Number.isFinite(valor) || valor < 0) return 0;
    const f0 = Math.pow(10, decimales);
    return Math.min(Math.round(valor * f0) / f0, 1e9);
  }
  let t = String(valor ?? '').trim().replace(/\s/g, '').replace(/[^0-9.,-]/g, '');
  if (!t) return 0;
  const tienePunto = t.includes('.'), tieneComa = t.includes(',');
  if (tienePunto && tieneComa) {
    // el último separador es el decimal
    if (t.lastIndexOf(',') > t.lastIndexOf('.')) t = t.replace(/\./g, '').replace(',', '.');
    else t = t.replace(/,/g, '');
  } else if (tieneComa) {
    // «0,016» es decimal (nadie escribe miles empezando en 0); «1,500» es mil quinientos
    t = /^-?[1-9]\d{0,2}(,\d{3})+$/.test(t) ? t.replace(/,/g, '') : t.replace(',', '.');
  } else if (tienePunto) {
    if (/^-?[1-9]\d{0,2}(\.\d{3})+$/.test(t)) t = t.replace(/\./g, '');
  }
  const n = parseFloat(t);
  if (!Number.isFinite(n) || n < 0) return 0;
  const f = Math.pow(10, decimales);
  return Math.min(Math.round(n * f) / f, 1e9);
}

function limpiarTexto(v, max) {
  return String(v ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim().slice(0, max);
}

function safeExt(filename, fallback) {
  const ext = path.extname(filename || '').toLowerCase().replace(/[^a-z0-9.]/g, '');
  return ext || fallback;
}

const ALLOWED_AUDIO_EXT = ['.mp3', '.wav', '.m4a', '.ogg', '.flac'];
const ALLOWED_IMAGE_EXT = ['.jpg', '.jpeg', '.png', '.webp'];

function contentTypeForAudio(ext) {
  return {
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.m4a': 'audio/mp4',
    '.ogg': 'audio/ogg',
    '.flac': 'audio/flac',
  }[ext] || 'application/octet-stream';
}

function contentTypeForImage(ext) {
  return {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
  }[ext] || 'application/octet-stream';
}

// ---------- Envío de archivos con soporte de Range (reanudar descargas y adelantar el audio) ----------
function enviarArchivo(req, res, filePath, contentType, extra = {}) {
  let stat;
  try { stat = fs.statSync(filePath); } catch { return sendJSON(res, 404, { error: 'Archivo no encontrado' }); }
  if (!stat.isFile()) return sendJSON(res, 404, { error: 'Archivo no encontrado' });
  const base = { 'Content-Type': contentType, 'Accept-Ranges': 'bytes', 'Last-Modified': stat.mtime.toUTCString(), ...extra };
  const range = req.headers.range;
  const m = range ? String(range).match(/^bytes=(\d*)-(\d*)$/) : null;
  if (m && (m[1] || m[2])) {
    let start = m[1] ? parseInt(m[1], 10) : 0;
    let end = m[2] ? parseInt(m[2], 10) : stat.size - 1;
    if (!m[1] && m[2]) { start = Math.max(0, stat.size - parseInt(m[2], 10)); end = stat.size - 1; }
    if (end >= stat.size) end = stat.size - 1;
    if (start > end || start >= stat.size) {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
      return res.end();
    }
    res.writeHead(206, { ...base, 'Content-Range': `bytes ${start}-${end}/${stat.size}`, 'Content-Length': end - start + 1 });
    fs.createReadStream(filePath, { start, end }).on('error', () => res.destroy()).pipe(res);
    return;
  }
  res.writeHead(200, { ...base, 'Content-Length': stat.size });
  fs.createReadStream(filePath).on('error', () => res.destroy()).pipe(res);
}

// Nombre de descarga con tildes (RFC 5987) y una versión simple para navegadores viejos.
function dispositionAdjunto(nombre) {
  const simple = String(nombre).normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-zA-Z0-9 ._()-]/g, '').trim() || 'archivo';
  return `attachment; filename="${simple}"; filename*=UTF-8''${encodeURIComponent(nombre)}`;
}

function hashArchivo(filePath) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(filePath).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
}

function leerTrozo(filePath, offset, largo) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const b = Buffer.alloc(largo);
    const n = fs.readSync(fd, b, 0, largo, offset);
    return b.subarray(0, n);
  } finally { fs.closeSync(fd); }
}

// ---------- Miniaturas de portadas y fotos (la tienda no descarga imágenes de varios MB) ----------
const UPLOADS_THUMBS = path.join(UPLOADS_COVERS, 'thumbs');
fs.mkdirSync(UPLOADS_THUMBS, { recursive: true });
const TAMANOS_MINIATURA = [160, 300, 600];
const miniaturasEnCurso = new Map();
let trabajosImagen = 0;
const colaImagen = [];
function conCupoImagen(fn) {
  return new Promise((resolve, reject) => {
    const correr = () => {
      trabajosImagen++;
      fn().then(resolve, reject).finally(() => { trabajosImagen--; const sig = colaImagen.shift(); if (sig) sig(); });
    };
    if (trabajosImagen < 2) correr(); else colaImagen.push(correr);
  });
}

// ffmpeg con audio es pesado: como mucho 2 procesos a la vez para no ahogar el servidor.
let trabajosAudio = 0;
const colaAudio = [];
function conCupoAudio(fn) {
  return new Promise((resolve, reject) => {
    const correr = () => {
      trabajosAudio++;
      Promise.resolve().then(fn).then(resolve, reject).finally(() => { trabajosAudio--; const sig = colaAudio.shift(); if (sig) sig(); });
    };
    if (trabajosAudio < 2) correr(); else colaAudio.push(correr);
  });
}

async function servirImagen(req, res, dir, filename, query, cacheSeg) {
  if (!filename) return sendJSON(res, 404, { error: 'Sin imagen' });
  const original = path.join(dir, path.basename(filename));
  if (!fs.existsSync(original)) return sendJSON(res, 404, { error: 'Imagen no encontrada' });
  const lado = Number(query && query.get('s'));
  if (!TAMANOS_MINIATURA.includes(lado)) {
    return sendFile(res, original, contentTypeForImage(path.extname(filename).toLowerCase()), cacheSeg);
  }
  const miniatura = path.join(UPLOADS_THUMBS, `${path.basename(filename)}-${lado}.jpg`);
  if (!fs.existsSync(miniatura)) {
    let tarea = miniaturasEnCurso.get(miniatura);
    if (!tarea) {
      const tmp = miniatura + '.tmp.jpg';
      tarea = conCupoImagen(() => miniaturaImagen(original, tmp, lado)).then(() => fs.renameSync(tmp, miniatura))
        .finally(() => miniaturasEnCurso.delete(miniatura));
      miniaturasEnCurso.set(miniatura, tarea);
    }
    try { await tarea; } catch (e) {
      // sin ffmpeg o imagen rara: se manda la original
      return sendFile(res, original, contentTypeForImage(path.extname(filename).toLowerCase()), 3600);
    }
  }
  sendFile(res, miniatura, 'image/jpeg', cacheSeg);
}

function borrarMiniaturas(filename) {
  if (!filename) return;
  const base = path.basename(filename);
  for (const lado of TAMANOS_MINIATURA) {
    try { fs.unlinkSync(path.join(UPLOADS_THUMBS, `${base}-${lado}.jpg`)); } catch { /* no existía */ }
  }
}

// ---------- Subidas por partes (reanudables) ----------
// Railway corta cualquier petición cuyo cuerpo tarde más de 5 minutos en subir y con los datos
// de Cuba un WAV o unos STEMS nunca entran en ese tiempo. Por eso los archivos grandes se mandan
// en trozos de pocos MB: si se cae la conexión se sigue desde el último trozo, y el servidor
// escribe directo al disco sin cargar el archivo en memoria.
const UPLOAD_KINDS = {
  audio: { exts: ALLOWED_AUDIO_EXT, max: 250 * 1024 * 1024, etiqueta: 'el audio' },
  wav: { exts: ['.wav'], max: 1024 * 1024 * 1024, etiqueta: 'el WAV' },
  stems: { exts: ['.zip', '.rar', '.7z'], max: 4 * 1024 * 1024 * 1024, etiqueta: 'los STEMS' },
  pack: { exts: ['.zip', '.rar', '.7z'], max: 20 * 1024 * 1024 * 1024, etiqueta: 'el Sample Pack' },
  cover: { exts: ALLOWED_IMAGE_EXT, max: MAX_COVER_BYTES, etiqueta: 'la portada' },
  backup: { exts: ['.zip'], max: 64 * 1024 * 1024 * 1024, etiqueta: 'el backup', soloAdmin: true },
};
const CHUNK_SIZE = 4 * 1024 * 1024;
const CHUNK_MAX = 8 * 1024 * 1024;
const subidasOcupadas = new Set();

// Espacio libre del volumen (ZB_ESPACIO_LIBRE solo sirve para pruebas)
function espacioLibre() {
  if (process.env.ZB_ESPACIO_LIBRE) return Number(process.env.ZB_ESPACIO_LIBRE);
  try { const st = fs.statfsSync(TMP_PROCESSING); return Number(st.bavail) * Number(st.bsize); } catch { return Infinity; }
}
function fmtMB(bytes) {
  return bytes >= 1024 * 1024 * 1024 ? `${Math.round(bytes / 1024 / 1024 / 1024 * 10) / 10} GB` : `${Math.round(bytes / 1024 / 1024)} MB`;
}
function rutaSubida(id) { return path.join(TMP_PROCESSING, `up-${id}.part`); }
// Quien tenga abiertos el panel y el portal en el mismo navegador tiene las dos sesiones:
// cada página dice para quién sube (cabecera X-Panel) y así la subida queda a nombre correcto.
function duenoSubida(req) {
  const panel = String(req.headers['x-panel'] || '');
  const productor = () => { const p = getAuthedProducer(req); return p ? `p:${p.id}` : null; };
  if (panel === 'productor') return productor();
  if (panel === 'admin') return isAdminAuthed(req) ? 'admin' : null;
  if (isAdminAuthed(req)) return 'admin';
  return productor();
}
function subidaDe(id, owner) {
  if (!/^[a-f0-9]{32}$/.test(String(id || ''))) return null;
  const up = db.prepare('SELECT * FROM uploads WHERE id = ?').get(String(id));
  return up && up.owner === owner ? up : null;
}

// ---- Subidas directas al bucket ----
// Los STEMS y los Sample Packs (lo más pesado, y no hay que procesarlos) no se guardan en el volumen:
// cada trozo que llega se junta en un archivo pequeño y, al pasar de PARTE_DIRECTA, sale hacia el bucket
// como una parte. Así un pack de 20 GB se sube aunque el volumen tenga pocos GB libres.
// El audio, el WAV y la portada sí pasan por el volumen: hay que medirlos, verificarlos y sacar el preview.
const PARTE_DIRECTA = Math.max(5, Number(process.env.ZB_PARTE_DIRECTA_MB) || 8) * 1024 * 1024;
const KINDS_DIRECTOS = { stems: ['stems', 'stems-'], pack: ['packs', 'pack-'] };
// borra una subida (terminada o a medias) con todo lo que dejó en el volumen y en el bucket
function descartarSubida(up) {
  try { fs.unlinkSync(rutaSubida(up.id)); } catch { /* ya no estaba */ }
  if (up.remoto_key) {
    if (up.remoto_listo) almacen.borrar(up.remoto_key);
    else almacen.abortarMultiparte(up.remoto_key, up.remoto_upload_id);
  }
  db.prepare('DELETE FROM uploads WHERE id = ?').run(up.id);
}

function limpiarSubidasViejas() {
  // una subida a medias se guarda 7 días desde el último trozo (apagones, conexión que se cae por horas)
  const limite = Date.now() - 7 * 24 * 3600 * 1000;
  for (const up of db.prepare('SELECT * FROM uploads WHERE updated_at < ?').all(limite)) descartarSubida(up);
  // restos de procesamientos cortados a la mitad
  try {
    for (const f of fs.readdirSync(TMP_PROCESSING)) {
      if (f === '.gitkeep') continue;
      const fp = path.join(TMP_PROCESSING, f);
      const st = fs.statSync(fp);
      // las carpetas (como cache/) tienen su propia limpieza: unlinkSync en una carpeta falla y cortaba el resto
      if (st.isDirectory()) continue;
      if (st.mtimeMs < limite && !f.startsWith('up-')) fs.unlinkSync(fp);
      if (f.startsWith('up-') && !db.prepare('SELECT 1 FROM uploads WHERE id = ?').get(f.slice(3, -5)) && st.mtimeMs < Date.now() - 3600 * 1000) fs.unlinkSync(fp);
    }
  } catch (e) { console.error('Limpieza de temporales:', e.message); }
}

// Toma un archivo ya subido completo para usarlo; lanza un error claro si falta o está a medias.
function tomarSubida(id, owner, kind) {
  if (!id) return null;
  const tipo = UPLOAD_KINDS[kind];
  const up = subidaDe(id, owner);
  if (!up || up.kind !== kind) throw { status: 400, error: `No encontramos ${tipo.etiqueta}. Vuelve a elegir el archivo.` };
  if (up.remoto_key) {
    // ya está entero en el bucket: no hay archivo local que mover
    if (up.received !== up.size || !up.remoto_listo) throw { status: 400, error: `${tipo.etiqueta.charAt(0).toUpperCase() + tipo.etiqueta.slice(1)} no terminó de subirse. Espera a que llegue al 100%.` };
    return { ...up, path: null, remoto: up.remoto_key };
  }
  let st = null;
  try { st = fs.statSync(rutaSubida(up.id)); } catch { st = null; }
  if (!st || up.received !== up.size || st.size !== up.size) {
    throw { status: 400, error: `${tipo.etiqueta.charAt(0).toUpperCase() + tipo.etiqueta.slice(1)} no terminó de subirse. Espera a que llegue al 100%.` };
  }
  return { ...up, path: rutaSubida(up.id) };
}

function moverSubida(up, dir, prefijo) {
  const nombre = `${prefijo}${crypto.randomUUID()}${up.ext}`;
  fs.renameSync(up.path, path.join(dir, nombre));
  db.prepare('DELETE FROM uploads WHERE id = ?').run(up.id);
  return nombre;
}

const routes = [];
function route(method, pattern, handler) {
  const paramNames = [];
  const regex = new RegExp('^' + pattern.replace(/:[^/]+/g, (m) => {
    paramNames.push(m.slice(1));
    return '([^/]+)';
  }) + '$');
  routes.push({ method, pattern, regex, paramNames, handler });
}

function matchRoute(method, pathname) {
  for (const r of routes) {
    if (r.method !== method) continue;
    const match = pathname.match(r.regex);
    if (!match) continue;
    const params = {};
    try {
      r.paramNames.forEach((name, i) => { params[name] = decodeURIComponent(match[i + 1]); });
    } catch {
      return null; // %XX mal formado: se trata como ruta inexistente en vez de tumbar el servidor
    }
    return { handler: r.handler, params };
  }
  return null;
}

route('POST', '/api/uploads', async (req, res) => {
  const owner = duenoSubida(req);
  if (!owner) return sendJSON(res, 401, { error: 'Tu sesión expiró. Vuelve a entrar.' });
  let d;
  try { d = jsonObjeto((await readBody(req, 4096)).toString('utf8') || '{}'); }
  catch { return sendJSON(res, 400, { error: 'Solicitud inválida' }); }
  const kind = String(d.kind || '');
  const tipo = UPLOAD_KINDS[kind];
  if (!tipo) return sendJSON(res, 400, { error: 'Tipo de archivo desconocido' });
  if (tipo.soloAdmin && owner !== 'admin') return sendJSON(res, 403, { error: 'No autorizado' });
  const size = Number(d.size);
  if (!Number.isInteger(size) || size <= 0) return sendJSON(res, 400, { error: `El archivo de ${tipo.etiqueta} está vacío` });
  if (size > tipo.max) return sendJSON(res, 413, { error: `${tipo.etiqueta.charAt(0).toUpperCase() + tipo.etiqueta.slice(1)} pesa ${fmtMB(size)} y el máximo es ${fmtMB(tipo.max)}.` });
  const ext = safeExt(String(d.name || ''), '');
  if (!tipo.exts.includes(ext)) {
    return sendJSON(res, 400, { error: `Formato no permitido para ${tipo.etiqueta}. Usa: ${tipo.exts.join(', ').toUpperCase().replace(/\./g, '')}.` });
  }
  if (owner !== 'admin') {
    const full = producerFull(Number(owner.slice(2)));
    if (!full || !full.approved) return sendJSON(res, 403, { error: 'Tu cuenta todavía no fue aprobada por el administrador.' });
    if (!full.active || !planVigente(full)) return sendJSON(res, 403, { error: 'Tu plan está vencido o tu cuenta desactivada. Renueva para subir beats.' });
    // se avisa antes de subir nada si el plan no permite ese archivo
    const plan = planEfectivo(full);
    if (kind === 'wav' && !plan.wav) return sendJSON(res, 403, { error: `Tu plan ${plan.label} no incluye entrega en WAV. Sube al plan Pro o Studio.` });
    if (kind === 'stems' && !plan.stems) return sendJSON(res, 403, { error: `Tu plan ${plan.label} no incluye STEMS. Solo el plan Studio permite subir STEMS.` });
    if (kind === 'pack') { const no = motivoSinPacks(plan); if (no) return sendJSON(res, 403, { error: no.error }); }
    if (kind === 'audio' && !plan.audioExt.includes(ext)) {
      return sendJSON(res, 403, { error: plan.audioExt.length === 1 ? `Tu plan ${plan.label} solo permite subir audio en MP3 (320 kbps).` : `Tu plan ${plan.label} permite subir el audio en MP3 (320 kbps) o WAV.` });
    }
  }
  // si alguien deja muchas subidas a medias, se borran las más viejas
  const abiertas = db.prepare('SELECT * FROM uploads WHERE owner = ? ORDER BY updated_at DESC').all(owner);
  for (const vieja of abiertas.slice(39)) descartarSubida(vieja);
  // STEMS y packs van directo al bucket (si no responde, se sube por el volumen como antes)
  let remotoKey = '', remotoUploadId = '';
  if (KINDS_DIRECTOS[kind] && almacen.activo()) {
    const [carpeta, prefijo] = KINDS_DIRECTOS[kind];
    remotoKey = `${carpeta}/${prefijo}${crypto.randomUUID()}${ext}`;
    try { remotoUploadId = await almacen.iniciarMultiparte(remotoKey, contentTypeDescarga(ext)); }
    catch (e) { console.error('Subida directa al bucket no disponible:', e.message); remotoKey = ''; }
  }
  // ¿cabe en el disco? Se cuenta lo que falta por llegar de las otras subidas a medias (las directas no ocupan)
  const faltaDeOtras = db.prepare("SELECT COALESCE(SUM(size - received), 0) as s FROM uploads WHERE remoto_key = ''").get().s;
  const libre = espacioLibre();
  if (!remotoKey && size + faltaDeOtras + 512 * 1024 * 1024 > libre) {
    return sendJSON(res, 507, { sinEspacio: true, error: owner === 'admin'
      ? `Espacio de almacenamiento insuficiente: el archivo pesa ${fmtMB(size)} y quedan ${fmtMB(Math.max(0, libre - faltaDeOtras))} disponibles.`
      : `No es posible subir este archivo (${fmtMB(size)}) en este momento. Inténtalo más tarde.` });
  }
  if (owner !== 'admin') {
    const enCurso = db.prepare('SELECT COALESCE(SUM(size), 0) as s FROM uploads WHERE owner = ?').get(owner).s;
    if (enCurso + size > 22 * 1024 * 1024 * 1024) {
      if (remotoKey) almacen.abortarMultiparte(remotoKey, remotoUploadId);
      return sendJSON(res, 413, { error: 'Tienes demasiadas subidas sin terminar. Completa la publicación pendiente.' });
    }
  }
  const id = crypto.randomBytes(16).toString('hex');
  fs.writeFileSync(rutaSubida(id), Buffer.alloc(0));
  const ahora = Date.now();
  db.prepare('INSERT INTO uploads (id, owner, kind, original_name, ext, size, received, created_at, updated_at, remoto_key, remoto_upload_id) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)')
    .run(id, owner, kind, limpiarTexto(d.name, 200), ext, size, ahora, ahora, remotoKey, remotoUploadId);
  sendJSON(res, 201, { id, chunkSize: CHUNK_SIZE, received: 0, size });
});

route('GET', '/api/uploads/:id', (req, res, params) => {
  const owner = duenoSubida(req);
  if (!owner) return sendJSON(res, 401, { error: 'Tu sesión expiró. Vuelve a entrar.' });
  const up = subidaDe(params.id, owner);
  if (!up) return sendJSON(res, 404, { error: 'Esa subida ya no existe' });
  sendJSON(res, 200, { id: up.id, kind: up.kind, size: up.size, received: up.received, chunkSize: CHUNK_SIZE });
});

route('DELETE', '/api/uploads/:id', (req, res, params) => {
  const owner = duenoSubida(req);
  if (!owner) return sendJSON(res, 401, { error: 'Tu sesión expiró. Vuelve a entrar.' });
  const up = subidaDe(params.id, owner);
  // solo el dueño puede borrarla; para cualquier otro «no existe»
  if (!up) return sendJSON(res, 404, { error: 'Subida no encontrada' });
  descartarSubida(up);
  sendJSON(res, 200, { ok: true });
});

function drenar(req) {
  return new Promise((resolve) => { req.on('end', resolve); req.on('error', resolve); req.on('close', resolve); req.resume(); });
}

route('PUT', '/api/uploads/:id/chunk', async (req, res, params, query) => {
  const owner = duenoSubida(req);
  if (!owner) { await drenar(req); return sendJSON(res, 401, { error: 'Tu sesión expiró. Vuelve a entrar.' }); }
  const up = subidaDe(params.id, owner);
  if (!up) { await drenar(req); return sendJSON(res, 404, { error: 'Esa subida ya no existe. Vuelve a elegir el archivo.' }); }
  const offset = Number(query.get('offset'));
  if (!Number.isInteger(offset) || offset < 0) { await drenar(req); return sendJSON(res, 400, { error: 'Posición inválida' }); }
  if (subidasOcupadas.has(up.id)) { await drenar(req); return sendJSON(res, 409, { error: 'Ocupado', received: up.received, busy: true }); }
  if (offset !== up.received) { await drenar(req); return sendJSON(res, offset < up.received ? 200 : 409, { received: up.received }); }
  const restante = up.size - up.received;
  if (restante <= 0) { await drenar(req); return sendJSON(res, 200, { received: up.received, done: true }); }

  subidasOcupadas.add(up.id);
  const destino = rutaSubida(up.id);
  // en una subida directa el archivo local solo guarda lo que todavía no salió hacia el bucket
  const yaEnBucket = up.remoto_key ? Number(up.remoto_subido) || 0 : 0;
  const enLocal = up.received - yaEnBucket;
  let escritos = 0;
  try {
    // si el servidor se cayó justo después de escribir un trozo (y antes de anotarlo), el archivo
    // puede tener bytes de más: se recorta a lo anotado para que el siguiente trozo caiga en su lugar
    try {
      const st = fs.statSync(destino);
      if (st.size < enLocal) throw new Error('falta parte del archivo');
      if (st.size !== enLocal) fs.truncateSync(destino, enLocal);
    } catch {
      fs.writeFileSync(destino, Buffer.alloc(0));
      if (enLocal > 0) {
        // se perdió lo que había en el volumen: se retoma desde lo último que quedó a salvo
        db.prepare('UPDATE uploads SET received = ?, updated_at = ? WHERE id = ?').run(yaEnBucket, Date.now(), up.id);
        await drenar(req);
        return sendJSON(res, 409, { error: 'El archivo parcial se perdió. Se retoma desde lo último guardado.', received: yaEnBucket });
      }
    }
    const limite = Math.min(CHUNK_MAX, restante);
    const contador = new Transform({
      transform(chunk, enc, cb) {
        escritos += chunk.length;
        if (escritos > limite) return cb(Object.assign(new Error('Trozo demasiado grande'), { code: 'TROZO_GRANDE' }));
        cb(null, chunk);
      },
    });
    await pipeline(req, contador, fs.createWriteStream(destino, { flags: 'a' }));
    const declarado = Number(req.headers['content-length']);
    if (Number.isFinite(declarado) && declarado !== escritos) throw Object.assign(new Error('Trozo incompleto'), { code: 'INCOMPLETO' });
    const recibido = up.received + escritos;
    const completo = recibido >= up.size;
    if (up.remoto_key && (enLocal + escritos >= PARTE_DIRECTA || completo)) {
      // lo juntado sale hacia el bucket como una parte; con la última se unen todas
      const etags = JSON.parse(up.remoto_partes || '[]');
      try {
        try {
          etags.push(await almacen.subirParte(up.remoto_key, up.remoto_upload_id, etags.length + 1, destino, enLocal + escritos));
          if (completo) await almacen.completarMultiparte(up.remoto_key, up.remoto_upload_id, etags);
        } catch (e) {
          // si ya se había unido justo antes de un reinicio, el archivo entero está en el bucket
          if (!(completo && e.status === 404 && await almacen.tamano(up.remoto_key).catch(() => -1) === up.size)) throw e;
        }
        if (completo && await almacen.tamano(up.remoto_key) !== up.size) throw new Error('el bucket guardó un tamaño distinto');
      } catch (e) {
        console.error(`Subida directa ${up.id} (${up.remoto_key}):`, e.message);
        try { fs.truncateSync(destino, enLocal); } catch { /* nada */ }
        return sendJSON(res, 503, { error: 'No se pudo guardar esta parte. Reintentando…', received: up.received });
      }
      db.prepare('UPDATE uploads SET received = ?, remoto_subido = ?, remoto_partes = ?, remoto_listo = ?, updated_at = ? WHERE id = ?')
        .run(recibido, recibido, JSON.stringify(etags), completo ? 1 : 0, Date.now(), up.id);
      try { fs.truncateSync(destino, 0); } catch { /* nada */ }
      if (completo) { try { fs.unlinkSync(destino); } catch { /* nada */ } }
      return sendJSON(res, 200, { received: recibido, done: completo });
    }
    db.prepare('UPDATE uploads SET received = ?, updated_at = ? WHERE id = ?').run(recibido, Date.now(), up.id);
    sendJSON(res, 200, { received: recibido, done: completo });
  } catch (err) {
    // se deshace lo que haya entrado a medias para que el archivo nunca quede corrupto
    try { fs.truncateSync(destino, enLocal); } catch { /* nada */ }
    if (!res.headersSent && !res.destroyed) {
      const grande = err && err.code === 'TROZO_GRANDE';
      const lleno = err && err.code === 'ENOSPC';
      const body = JSON.stringify({ error: lleno ? 'La subida se detuvo por falta de espacio. Inténtalo más tarde: continuará donde quedó.'
        : grande ? 'Error de transferencia.' : 'Transferencia incompleta. Reintentando…', received: up.received });
      res.writeHead(lleno ? 507 : grande ? 413 : 400, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body), Connection: 'close' });
      res.end(body);
      res.once('finish', () => { if (req.socket && !req.socket.destroyed) setTimeout(() => req.socket.destroy(), 1500).unref(); });
    }
  } finally {
    subidasOcupadas.delete(up.id);
  }
});

// Un beat de un productor desactivado o sin aprobar no se muestra ni se vende.
function pistaVisible(track) {
  if (!track || !track.producer_id) return true;
  const p = db.prepare('SELECT active, approved FROM producers WHERE id = ?').get(track.producer_id);
  return Boolean(p && p.active && p.approved);
}
const FILTRO_PRODUCTOR_ACTIVO = '(t.producer_id IS NULL OR (p.active = 1 AND p.approved = 1))';

// Nombre que se muestra como productor: el del productor, o el nombre artístico del admin si la subió él
function nombreAdmin() {
  const pr = db.prepare('SELECT artist_name FROM profile WHERE id = 1').get();
  return (pr && String(pr.artist_name || '').trim()) || 'Zona Beats';
}
function conProductor(rows) {
  const admin = nombreAdmin();
  return rows.map(t => ({ ...t, producer_display: t.producer_name || admin }));
}

// Prioridad por plan: Studio alta, Pro media, Free baja (los beats del administrador, alta).
// Ordena el catálogo de la tienda, la lista de beats por revisar y la cola de verificación.
const PRIORIDAD = { studio: 3, pro: 2, free: 1 };
const NOMBRE_PRIORIDAD = { 3: 'alta', 2: 'media', 1: 'baja' };
function mapaPrioridad() {
  const m = new Map();
  for (const p of db.prepare('SELECT id, plan, plan_paid_until FROM producers').all()) m.set(p.id, PRIORIDAD[planClave(p)] || 1);
  return m;
}
const prioridadDe = (mapa, producerId) => (producerId ? (mapa.get(producerId) || 1) : 3);
// de mayor a menor prioridad; dentro de la misma, lo más nuevo primero (o lo más viejo, para revisar)
function ordenarPorPrioridad(rows, masViejoPrimero = false) {
  const m = mapaPrioridad();
  const fecha = (t) => String(t.created_at || '');
  return rows.map((t, i) => ({ t, i, p: prioridadDe(m, t.producer_id) }))
    .sort((a, b) => (b.p - a.p) || (masViejoPrimero ? fecha(a.t).localeCompare(fecha(b.t)) : fecha(b.t).localeCompare(fecha(a.t))) || (a.i - b.i))
    .map(x => x.t);
}

// Licencias que ve el comprador: cada una dice si se compra ya ('ok'), si espera la verificación AudD
// ('verificando') o si lleva el suplemento de verificación ('suplemento'). Las que no pasaron, no salen.
const mapaOriginalidadVenta = () => new Map(db.prepare('SELECT track_id, estado, servicio, error, override_motivo FROM originalidad').all().map(o => [o.track_id, o]));
function conLicenciasDeVenta(t, pct, origs) {
  const sup = precioVerificacion();
  const licenses = getTrackLicenses(t.id).map(l => {
    const venta = estadoLicenciaVenta(t, l.license_type, origs.get(t.id) || null);
    if (!venta) return null;
    return { ...l, price_cup: aplicarDescuento(l.price_cup, pct), original_cup: l.price_cup, venta, ...(venta === 'suplemento' ? { suplemento_cup: sup } : {}) };
  }).filter(Boolean);
  const vendibles = licenses.filter(l => l.venta === 'ok' || l.venta === 'suplemento');
  const desde = vendibles.length ? Math.min(...vendibles.map(l => l.original_cup)) : t.price_cup;
  const { wav_filename, verif_pagada, demo_filename, ...pub } = t;
  return { ...pub, price_cup: aplicarDescuento(desde, pct), original_cup: desde, licenses, enVerificacion: licenses.length > 0 && !vendibles.length && !licenses.some(l => l.venta === 'gratis') };
}

// GET /api/tracks?type=catalog|playlist|vip|packs
route('GET', '/api/tracks', (req, res, params, query) => {
  const type = query.get('type') || 'catalog';
  let rows;

  if (type === 'playlist') {
    rows = db.prepare(`
      SELECT t.id, t.title, t.genre, t.description, t.artist_credit, t.cover_filename, t.duration_seconds, t.plays, t.likes, t.created_at,
             t.producer_id, p.name as producer_name, t.onda
      FROM tracks t LEFT JOIN producers p ON p.id = t.producer_id
      WHERE t.is_playlist = 1 AND t.approval_status = 'approved' AND ${FILTRO_PRODUCTOR_ACTIVO} ORDER BY t.created_at DESC
    `).all();
  } else if (type === 'vip') {
    rows = db.prepare(`
      SELECT t.id, t.title, t.genre, t.description, t.cover_filename, t.duration_seconds, t.plays,
             t.price_label, t.price_cup, t.for_sale, t.is_exclusive, t.sold, t.created_at, t.onda,
             p.name as producer_name,
             (SELECT CASE WHEN o.vip_public = 1 THEN o.buyer_name ELSE '' END FROM orders o
               WHERE o.track_id = t.id AND o.status = 'approved' AND o.license_type = 'exclusive'
               ORDER BY o.id DESC LIMIT 1) as vip_owner
      FROM tracks t
      LEFT JOIN producers p ON p.id = t.producer_id
      WHERE t.is_playlist = 0 AND t.is_pack = 0 AND t.is_exclusive = 1 AND t.sold = 1 AND t.approval_status = 'approved'
      ORDER BY t.created_at DESC
    `).all();
  } else {
    rows = db.prepare(`
      SELECT t.id, t.title, t.genre, t.description, t.cover_filename, t.duration_seconds, t.plays, t.likes,
             t.price_label, t.price_cup, t.for_sale, t.is_exclusive, t.sold, t.is_pack, t.created_at, t.onda,
             t.producer_id, p.name as producer_name, t.wav_filename, t.verif_pagada, t.demo_filename
      FROM tracks t
      LEFT JOIN producers p ON p.id = t.producer_id
      WHERE t.is_playlist = 0 AND t.sold = 0 AND t.is_pack = ${type === 'packs' ? 1 : 0} AND t.approval_status = 'approved' AND ${FILTRO_PRODUCTOR_ACTIVO}
      ORDER BY t.created_at DESC
    `).all();
    rows = ordenarPorPrioridad(rows);
  }

  const pct = descuentoActivo();
  const notas = mapaResenasPorPista();
  const verificados = new Set(db.prepare("SELECT o.track_id FROM originalidad o WHERE o.estado = 'limpio' OR (o.estado = 'coincidencias' AND o.override_motivo != '')").all().map(r => r.track_id));
  const prodVerif = new Set(db.prepare("SELECT id FROM producers WHERE identidad_verificada_at != ''").all().map(r => r.id));
  const conExterno = new Set(db.prepare("SELECT track_id FROM originalidad WHERE servicio != ''").all().map(r => r.track_id));
  rows = rows.map(t => ({ ...t, rating: notas.get(t.id) || null, originalidadVerificada: verificados.has(t.id), originalidadExterna: conExterno.has(t.id), producer_verificado: Boolean(t.producer_id && prodVerif.has(t.producer_id)) }));
  if (type === 'catalog' || type === 'packs') {
    // cada licencia dice si se puede comprar ya, si espera la verificación AudD o si lleva el suplemento de verificación
    const origs = mapaOriginalidadVenta();
    rows = rows.map(t => conLicenciasDeVenta(t, pct, origs));
  }

  sendJSON(res, 200, { tracks: conProductor(rows), discountPercent: pct });
});

route('GET', '/api/profile', (req, res) => {
  const profile = db.prepare('SELECT artist_name, bio, avatar_filename FROM profile WHERE id = 1').get();
  sendJSON(res, 200, { profile });
});

route('GET', '/api/site-config', (req, res) => {
  const config = db.prepare('SELECT promo_text, promo_active, schedule_text FROM site_config WHERE id = 1').get();
  sendJSON(res, 200, {
    promoText: config.promo_text || '',
    promoActive: Boolean(config.promo_active),
    scheduleText: config.schedule_text || '',
    discountPercent: descuentoActivo(),
  });
});

route('GET', '/api/exchange-rates', (req, res) => {
  const row = db.prepare('SELECT rates_json FROM exchange_rates WHERE id = 1').get();
  let rates = [];
  try { rates = JSON.parse(row.rates_json || '[]'); } catch { rates = []; }
  sendJSON(res, 200, { rates });
});

route('GET', '/api/payment-info', (req, res) => {
  const info = db.prepare('SELECT contact_phone, accounts_json FROM payment_info WHERE id = 1').get();
  let accounts = [];
  try { accounts = JSON.parse(info.accounts_json || '[]'); } catch { accounts = []; }
  sendJSON(res, 200, { contactPhone: info.contact_phone || '', accounts, qvapay: qvapayDisponible() ? { moneda: 'QVAPAY' } : null });
});

// QvaPay se ofrece cuando están las claves y el administrador agregó «QvaPay» con su tasa en Tasas de cambio
function qvapayDisponible() {
  if (!qvapay.activo()) return false;
  const r = ratesMap().QVAPAY;
  return Boolean(r && Number(r.cupPerUnit) > 0);
}

function findApprovedOrderByCertificate(certificateId) {
  return db.prepare(`
    SELECT o.*, p.name as producer_name
    FROM orders o
    LEFT JOIN producers p ON p.id = o.producer_id
    WHERE o.certificate_id = ? AND o.status = 'approved'
  `).get(certificateId);
}

function baseUrlFrom(req) {
  const proto = (req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost';
  return `${proto}://${host}`;
}

route('GET', '/api/verify-hash/:hash', (req, res, params) => {
  const hash = String(params.hash || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(hash)) {
    return sendJSON(res, 400, { error: 'Eso no es un hash SHA-256 válido (deben ser 64 caracteres hexadecimales).' });
  }

  const lic = db.prepare("SELECT certificate_id FROM orders WHERE certificate_hash = ? AND status = 'approved'").get(hash);
  if (lic) return sendJSON(res, 200, { type: 'license', certificateId: lic.certificate_id });

  const track = db.prepare(`
    SELECT t.id, t.title, t.created_at, p.name as producer_name,
           CASE WHEN t.stems_hash = ? THEN (CASE WHEN t.is_pack = 1 THEN 'pack' ELSE 'stems' END) WHEN t.wav_hash = ? THEN 'wav' WHEN t.mp3_hash = ? THEN 'mp3' ELSE 'master' END as tipo_archivo
    FROM tracks t LEFT JOIN producers p ON p.id = t.producer_id
    WHERE t.master_hash = ? OR t.mp3_hash = ? OR t.wav_hash = ? OR t.stems_hash = ?
  `).get(hash, hash, hash, hash, hash, hash, hash);
  if (track) {
    const profile = db.prepare('SELECT artist_name FROM profile WHERE id = 1').get();
    const licencias = db.prepare(`
      SELECT certificate_id, license_type, terms_v, created_at FROM orders
      WHERE track_id = ? AND status = 'approved' ORDER BY created_at ASC
    `).all(track.id);
    return sendJSON(res, 200, {
      type: 'audio',
      fileKind: track.tipo_archivo,
      trackTitle: track.title,
      producerName: track.producer_name || (profile && profile.artist_name) || 'Zona Beats',
      uploadedAt: track.created_at,
      licenciasEmitidas: licencias.map(l => ({
        certificateId: l.certificate_id,
        licenseLabel: etiquetaLicencia(l.license_type, l.terms_v),
        createdAt: l.created_at,
      })),
    });
  }

  // el beat pudo borrarse de la tienda, pero su registro de autoría sigue
  const reg = db.prepare('SELECT * FROM registros WHERE archivos_json LIKE ?').get(`%"hash":"${hash}"%`)
    || db.prepare('SELECT r.* FROM registros r JOIN registro_huellas h ON h.codigo = r.codigo WHERE h.hash = ?').get(hash);
  if (reg) return sendJSON(res, 200, { type: 'registro', ...registroPublico(reg) });

  sendJSON(res, 404, { error: 'Ese hash no corresponde a ninguna licencia ni a ningún archivo registrado en esta plataforma.' });
});

route('GET', '/api/license/:certificateId', (req, res, params) => {
  if (!rateLimit(req, 'license', 240, 60 * 1000)) return sendJSON(res, 429, { error: 'Demasiadas consultas. Espera un minuto.' });
  const order = findApprovedOrderByCertificate(params.certificateId);
  if (!order) return sendJSON(res, 404, { error: 'No existe una licencia con ese numero' });
  const profile = db.prepare('SELECT artist_name FROM profile WHERE id = 1').get();
  sendJSON(res, 200, {
    valid: true,
    certificateId: order.certificate_id,
    certificateHash: order.certificate_hash,
    trackTitle: order.track_title,
    producerName: order.producer_name || (profile && profile.artist_name) || 'Zona Beats',
    buyerName: order.buyer_name,
    licenseType: order.license_type,
    licenseLabel: etiquetaLicencia(order.license_type, order.terms_v),
    priceLabel: order.price_label,
    createdAt: order.created_at,
  });
});

// ---------- Compras del comprador (link privado, no se comparte) ----------
// El número LIC es público (sirve para verificar), por eso NO permite descargar.
// La descarga usa un token secreto que solo tiene el comprador.
function findOrderByBuyerToken(token) {
  const t = String(token || '').toLowerCase();
  if (!/^[a-f0-9]{48}$/.test(t)) return null;
  return db.prepare('SELECT * FROM orders WHERE buyer_token = ?').get(t) || null;
}

// Qué archivos recibe cada licencia: Básica MP3 · Premium MP3 + WAV · Ilimitada/Exclusiva MP3 + WAV + STEMS
function archivosDeCompra(order) {
  const t = db.prepare('SELECT title, master_filename, mp3_filename, wav_filename, stems_filename, stems_remote, stems_size, demo_filename, demo_wav_filename, mon_mp3_filename FROM tracks WHERE id = ?').get(order.track_id);
  if (!t) return [];
  const lista = [];
  const vistos = new Set();
  const nombreBonito = (ext, tipo) => {
    if (tipo === 'stems') return `STEMS (${ext.replace('.', '').toUpperCase()})`;
    if (tipo === 'pack') return `Sample Pack (${ext.replace('.', '').toUpperCase()})`;
    return ext.replace('.', '').toUpperCase();
  };
  const agregar = (tipo, nombre, etiqueta) => {
    if (!nombre || vistos.has(nombre)) return;
    const info = infoMaestro(nombre);
    if (!info) return;
    vistos.add(nombre);
    const ext = path.extname(nombre).toLowerCase();
    // en el volumen se envía por el servidor; en el bucket, con enlace firmado directo
    lista.push({ f: tipo, etiqueta: etiqueta || nombreBonito(ext, tipo), nombre, path: info.local || null, remoto: info.remoto || null, ext, size: info.size, titulo: t.title });
  };
  // el archivo grande (pack o STEMS) puede estar en el almacenamiento externo
  const agregarGrande = (tipo) => {
    if (t.stems_remote) {
      const ext = path.extname(t.stems_remote).toLowerCase();
      lista.push({ f: tipo, etiqueta: nombreBonito(ext, tipo), nombre: t.stems_remote, remoto: t.stems_remote, ext, size: Number(t.stems_size) || 0, titulo: t.title });
    } else agregar(tipo, t.stems_filename);
  };
  // un Sample Pack entrega solo el archivo comprimido del pack
  if (order.license_type === 'pack') { agregarGrande('pack'); return lista; }
  if (Number(order.terms_v) >= 2) {
    if (order.license_type === 'practice') {
      // solo la demo de 1 minuto (con la marca invisible de esta compra, si ya está lista); nunca el beat completo
      const conMarca = (ext, sinMarca) => (archivoExiste(nombreEntrega(order.id, ext)) ? nombreEntrega(order.id, ext) : sinMarca);
      agregar('mp3', t.demo_filename && conMarca('.mp3', t.demo_filename), 'MP3 (demo 1 min)');
      agregar('wav', t.demo_wav_filename && conMarca('.wav', t.demo_wav_filename), 'WAV (demo 1 min)');
      if (!lista.length) programarDemo(order.track_id);
      else if (!archivoExiste(nombreEntrega(order.id, '.mp3'))) prepararEntregaPractica(order.id).catch(() => {});
      return lista;
    }
    // marca forense (Free y Studio): se entregan las copias marcadas de este pedido
    if (order.forense === 'lista' || order.forense === 'archivada') {
      if (order.forense === 'lista' && archivoExiste(order.forense_wav)) {
        agregar('wav', order.forense_wav);
        agregar('mp3', order.forense_mp3);
      } else rehacerForense(order.id);   // se archivaron (o se perdieron): se vuelven a crear, con la misma marca
    } else if (order.forense !== 'pendiente') {
      agregar('wav', t.wav_filename);
      // beats Free de antes (MP3 con tag): el MP3 sin tag sale del WAV sin tag que subió después
      agregar('mp3', t.mon_mp3_filename || t.mp3_filename || t.master_filename);
    }
    if (['unlimited', 'exclusive'].includes(order.license_type)) agregarGrande('stems');
    return lista;
  }
  agregar('mp3', t.mp3_filename || t.master_filename);
  if (['premium', 'unlimited', 'exclusive'].includes(order.license_type)) agregar('wav', t.wav_filename);
  if (SINGLE_SALE_LICENSES.includes(order.license_type)) agregarGrande('stems');
  return lista;
}

function contentTypeDescarga(ext) {
  if (['.zip'].includes(ext)) return 'application/zip';
  if (['.rar', '.7z'].includes(ext)) return 'application/octet-stream';
  return contentTypeForAudio(ext);
}

route('GET', '/api/purchase/:token', (req, res, params) => {
  if (!rateLimit(req, 'purchase', 400, 60 * 1000)) return sendJSON(res, 429, { error: 'Demasiadas consultas. Espera un minuto.' });
  const order = findOrderByBuyerToken(params.token);
  if (!order) return sendJSON(res, 404, { error: 'No encontramos esta compra. Escríbele al vendedor por WhatsApp.' });
  const aprobada = order.status === 'approved';
  const archivos = aprobada ? archivosDeCompra(order) : [];
  const base = `/api/purchase/${order.buyer_token}/download`;
  sendJSON(res, 200, {
    status: aprobada ? 'approved' : (order.status === 'rejected' ? 'rejected' : order.status === 'esperando_pago' ? 'esperando_pago' : 'pending'),
    qvapay: order.pago_metodo === 'qvapay' ? { url: order.status === 'esperando_pago' ? order.qvapay_url : '', pagado: Boolean(order.qvapay_pagado_at) } : null,
    rejectReason: order.status === 'rejected' ? (order.reject_reason || '') : '',
    // el artista pagó la verificación: el pago está confirmado y se espera a AudD
    verificacion: order.status === 'pending' && order.verif_pago_ok ? (order.verif_estado === 'fallo' ? 'fallo' : 'esperando') : '',
    trackTitle: order.track_title,
    licenseType: order.license_type,
    licenseLabel: etiquetaLicencia(order.license_type, order.terms_v),
    priceLabel: order.price_label,
    createdAt: normalizarFecha(order.created_at),
    certificateId: aprobada ? order.certificate_id : null,
    pdfUrl: aprobada ? `/api/license/${encodeURIComponent(order.certificate_id)}/pdf` : null,
    files: archivos.map(a => ({ f: a.f, label: a.etiqueta, size: a.size, url: `${base}?f=${a.f}`,
      restantes: Math.max(0, descargasPermitidas(order) - descargasUsadas(order.id, a.f)) })),
    limiteDescargas: descargasPermitidas(order),
    // se están preparando los archivos con la marca forense de esta compra (tarda uno o dos minutos)
    preparando: aprobada && ['pendiente', 'archivada', 'lista'].includes(order.forense) && !archivos.some(a => a.f === 'wav'),
    downloadUrl: archivos.length ? `${base}?f=${archivos[0].f}` : null,
    codigo: codigoPedido(order),
    comprobanteUrl: `/api/purchase/${order.buyer_token}/comprobante`,
    limiteAprobacion: limiteAprobacion(order).toISOString(),
    horasAprobacion: confianzaConfig().horas,
    puedeReclamar: order.status === 'rejected' || (order.status === 'pending' && Date.now() >= limiteAprobacion(order).getTime()),
    reclamo: order.reclamo_at ? { fecha: order.reclamo_at, texto: order.reclamo_texto, atendido: Boolean(order.reclamo_atendido) } : null,
    resena: (() => { const r = db.prepare('SELECT * FROM resenas WHERE order_id = ?').get(order.id); return r ? { ...resenaPublica(r), oculta: Boolean(r.oculta) } : null; })(),
    contentId: aprobada ? {
      cartaUrl: `/api/purchase/${order.buyer_token}/carta-content-id`,
      monetiza: licenciaMonetiza(order),
      reportes: db.prepare('SELECT id, plataforma, reclamante, estado, nota, created_at FROM reclamos_cid WHERE order_id = ? ORDER BY id DESC').all(order.id),
    } : null,
    adminPhone: telefonoAdmin(),
  });
});

// ---- Límite de descargas por compra ----
// Cada archivo de una compra se puede pedir LIMITE_DESCARGAS veces (el admin puede habilitar más).
// Un mismo comprador que reintenta desde la misma conexión en 10 minutos cuenta una sola vez,
// y retomar una descarga cortada (gestores como ADM o IDM) no cuenta.
const LIMITE_DESCARGAS = Math.max(1, Number(process.env.ZB_LIMITE_DESCARGAS) || 10);
const HORAS_ENLACE_COMPRA = 12;
function descargasUsadas(orderId, archivo) {
  return db.prepare('SELECT COUNT(*) as c FROM descargas WHERE order_id = ? AND archivo = ?').get(orderId, archivo).c;
}
function descargasPermitidas(order) { return LIMITE_DESCARGAS + (Number(order.descargas_extra) || 0); }
function anotarDescarga(req, order, archivo) {
  const ip = clientIp(req);
  const reciente = db.prepare("SELECT 1 FROM descargas WHERE order_id = ? AND archivo = ? AND ip = ? AND created_at >= datetime('now', '-10 minutes')").get(order.id, archivo, ip);
  if (!reciente) db.prepare('INSERT INTO descargas (order_id, archivo, ip, agente) VALUES (?, ?, ?, ?)').run(order.id, archivo, ip, String(req.headers['user-agent'] || '').slice(0, 200));
}
// el comprador llega con un enlace del navegador: si algo falla, ve una página clara y no un JSON
function avisoDescarga(req, res, status, mensaje, token) {
  if (!/text\/html/.test(String(req.headers.accept || ''))) return sendJSON(res, status, { error: mensaje });
  const volver = token ? `/?compra=${encodeURIComponent(token)}` : '/';
  const html = `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Descarga · Zona Beats</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#120e1a;color:#ece8f4;font:16px/1.5 system-ui,sans-serif;padding:24px}main{max-width:420px;text-align:center}h1{font-size:20px;margin:0 0 8px}p{color:#b8b0c8;margin:0 0 20px}a{display:inline-block;padding:12px 22px;border-radius:999px;background:#ece8f4;color:#120e1a;font-weight:700;text-decoration:none}</style></head>
<body><main><h1>No se pudo descargar</h1><p>${escaparAtributo(mensaje)}</p><a href="${escaparAtributo(volver)}">Volver a mi compra</a></main></body></html>`;
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(html);
}

route('GET', '/api/purchase/:token/download', (req, res, params, query) => {
  if (!rateLimit(req, 'purchase-dl', 120, 60 * 1000)) return avisoDescarga(req, res, 429, 'Demasiadas descargas seguidas. Espera un minuto y vuelve a intentarlo.');
  const order = findOrderByBuyerToken(params.token);
  if (!order || order.status !== 'approved') return avisoDescarga(req, res, 404, 'Esta compra no existe o todavía no fue aprobada.');
  const archivos = archivosDeCompra(order);
  const pedido = String(query.get('f') || '');
  const archivo = pedido ? archivos.find(a => a.f === pedido) : archivos[0];
  if (!archivo) {
    return avisoDescarga(req, res, 404, 'Tus archivos todavía se están preparando. Vuelve a intentarlo en unos minutos o escríbele al vendedor por WhatsApp.', order.buyer_token);
  }
  // retomar una descarga ya empezada (Range que no arranca en 0) no cuenta ni se frena
  const rango = String(req.headers.range || '');
  const esReanudacion = /^bytes=\d+-/.test(rango) && !/^bytes=0-/.test(rango);
  if (!esReanudacion) {
    if (descargasUsadas(order.id, archivo.f) >= descargasPermitidas(order)) {
      return avisoDescarga(req, res, 429, `Ya descargaste este archivo ${descargasPermitidas(order)} veces, el máximo por compra. Escríbele al vendedor por WhatsApp y te habilita más descargas.`, order.buyer_token);
    }
    anotarDescarga(req, order, archivo.f);
  }
  const nombre = archivo.f === 'pack' ? `${archivo.titulo || 'Sample Pack'}${archivo.ext}` : `${archivo.titulo || 'beat'} - ${archivo.etiqueta.replace(/[()]/g, '')}${archivo.ext}`;
  if (archivo.remoto) {
    // directo desde el bucket: no pasa por el límite de 15 minutos de Railway y se puede retomar.
    // El enlace sirve 12 horas para empezar o retomar; después, «Descargar» da uno nuevo.
    if (!almacen.activo()) return avisoDescarga(req, res, 503, 'La descarga no está disponible en este momento. Escríbele al vendedor por WhatsApp.', order.buyer_token);
    res.writeHead(302, { Location: almacen.enlaceFirmado(archivo.remoto, { nombre, segundos: HORAS_ENLACE_COMPRA * 3600 }), 'Cache-Control': 'private, no-store' });
    return res.end();
  }
  enviarArchivo(req, res, archivo.path, contentTypeDescarga(archivo.ext), {
    'Content-Disposition': dispositionAdjunto(nombre),
    'Cache-Control': 'private, no-store',
  });
});

// Modelo del contrato de una licencia, para leerlo ANTES de pagar
route('GET', '/api/tracks/:id/contrato/:tipo', (req, res, params, query) => {
  if (!rateLimit(req, 'contrato', 120, 60 * 1000)) return sendJSON(res, 429, { error: 'Demasiadas consultas. Espera un minuto.' });
  const t = db.prepare('SELECT t.id, t.title, t.producer_id, t.approval_status, p.name as producer_name FROM tracks t LEFT JOIN producers p ON p.id = t.producer_id WHERE t.id = ?').get(params.id);
  if (!t || t.approval_status !== 'approved') return sendJSON(res, 404, { error: 'No encontrada' });
  const lic = db.prepare('SELECT price_cup FROM track_licenses WHERE track_id = ? AND license_type = ?').get(t.id, String(params.tipo));
  if (!lic) return sendJSON(res, 404, { error: 'Esa licencia no está a la venta para esta pista' });
  const precioCup = aplicarDescuento(lic.price_cup, descuentoActivo());
  const pago = montoEnMoneda(precioCup, String(query.get('moneda') || 'CUP').slice(0, 20));
  const perfil = db.prepare('SELECT artist_name FROM profile WHERE id = 1').get();
  const pdf = buildLicensePdf({
    ejemplo: true, certificateId: 'LIC-MODELO', certificateHash: '0'.repeat(64), trackTitle: t.title,
    producerName: t.producer_name || (perfil && perfil.artist_name) || 'Zona Beats', buyerName: '(tu nombre)',
    licenseType: String(params.tipo), termsV: 2, priceLabel: etiquetaPrecioVenta(precioCup, pago), createdAt: new Date().toISOString().slice(0, 19).replace('T', ' '),
    verifyUrl: `${baseUrlFrom(req)}/verify`, platformName: (perfil && perfil.artist_name) || 'Zona Beats',
  });
  res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="contrato-modelo.pdf"`, 'Content-Length': pdf.length, 'Cache-Control': 'no-store' });
  res.end(pdf);
});

route('GET', '/api/license/:certificateId/pdf', (req, res, params) => {
  const order = findApprovedOrderByCertificate(params.certificateId);
  if (!order) return sendJSON(res, 404, { error: 'No existe una licencia con ese numero' });
  const profile = db.prepare('SELECT artist_name FROM profile WHERE id = 1').get();
  try {
    const pdf = buildLicensePdf({
      certificateId: order.certificate_id,
      certificateHash: order.certificate_hash,
      trackTitle: order.track_title,
      producerName: order.producer_name || (profile && profile.artist_name) || 'Zona Beats',
      buyerName: order.buyer_name,
      licenseType: order.license_type,
      termsV: order.terms_v,
      priceLabel: order.price_label,
      createdAt: order.created_at,
      verifyUrl: `${baseUrlFrom(req)}/verify/${order.certificate_id}`,
      platformName: (profile && profile.artist_name) || 'Zona Beats',
    });
    res.writeHead(200, {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${order.certificate_id}.pdf"`,
      'Content-Length': pdf.length,
    });
    res.end(pdf);
  } catch (err) {
    console.error('Error generando licencia PDF:', err.message);
    sendJSON(res, 500, { error: 'No se pudo generar el PDF de la licencia' });
  }
});

route('POST', '/api/producer/register', async (req, res) => {
  if (!rateLimit(req, 'register', 40, 60 * 60 * 1000)) {
    return sendJSON(res, 429, { error: 'Demasiados registros desde esta conexión. Intenta más tarde.' });
  }
  try {
    const body = await readBody(req, 1024 * 5);
    const { name, email, password, phone, referralCode, acepta } = jsonObjeto(body.toString('utf8'));
    if (acepta !== true) {
      return sendJSON(res, 400, { error: 'Para crear tu cuenta tienes que aceptar los Términos y la Política de privacidad.' });
    }
    const cleanName = (name || '').trim().slice(0, 80);
    const cleanEmail = (email || '').trim().toLowerCase().slice(0, 120);
    const cleanPhone = String(phone || '').replace(/[^0-9+]/g, '').slice(0, 20);
    if (!cleanName || !cleanEmail || !password || password.length < 6) {
      return sendJSON(res, 400, { error: 'Nombre, correo y contraseña (mínimo 6 caracteres) son obligatorios' });
    }
    if (cleanPhone.replace(/[^0-9]/g, '').length < 8) {
      return sendJSON(res, 400, { error: 'Escribe tu número de teléfono (WhatsApp) para que el administrador pueda contactarte' });
    }
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(cleanEmail)) {
      return sendJSON(res, 400, { error: 'Escribe un correo válido' });
    }
    if (db.prepare('SELECT id FROM producers WHERE email = ?').get(cleanEmail)) {
      return sendJSON(res, 409, { error: 'Ya existe una cuenta con ese correo' });
    }
    const { hash, salt } = producerAuth.hashPassword(password);
    const codigo = String(referralCode || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
    const padrino = codigo ? db.prepare('SELECT id FROM producers WHERE referral_code = ?').get(codigo) : null;
    db.prepare(`INSERT INTO producers (name, email, password_hash, password_salt, active, approved, plan, contact_phone, referral_code, referred_by, terms_accepted_at)
                VALUES (?, ?, ?, ?, 1, 0, 'free', ?, ?, ?, datetime('now'))`)
      .run(cleanName, cleanEmail, hash, salt, cleanPhone, nuevoCodigoReferido(), padrino ? padrino.id : null);
    sendJSON(res, 201, { ok: true, pending: true });
  } catch {
    sendJSON(res, 400, { error: 'Solicitud inválida' });
  }
});

route('GET', '/api/producer/me', (req, res) => {
  const producer = getAuthedProducer(req);
  if (!producer) return sendJSON(res, 401, { error: 'No autorizado' });
  const full = producerFull(producer.id);
  const plan = getPlan(full);
  const cfg = db.prepare('SELECT admin_phone FROM platform_config WHERE id = 1').get();
  const usados = db.prepare("SELECT COUNT(*) as c FROM tracks WHERE producer_id = ? AND approval_status != 'rejected' AND sold = 0 AND is_pack = 0").get(producer.id).c;
  let social = []; let accounts = [];
  try { social = JSON.parse(full.social_links_json || '[]'); } catch {}
  try { accounts = JSON.parse(full.accounts_json || '[]'); } catch {}
  sendJSON(res, 200, {
    id: full.id,
    name: full.name,
    email: full.email,
    bio: full.bio || '',
    avatar: full.avatar_filename || '',
    approved: Boolean(full.approved),
    active: Boolean(full.active),
    desactivadoPorPago: !full.active && full.disabled_reason === 'plan_vencido',
    exclusiveEnabled: licenciasPermitidas(full).includes('exclusive'),
    licenciasPermitidas: licenciasPermitidas(full),
    puedePlaylist: planEfectivo(full).playlist,
    puedeStats: planEfectivo(full).stats,
    usdRate: tasaUsd().rate,
    referralCode: codigoReferido(full),
    plan: full.plan || 'free',
    planLabel: plan.label,
    planCommission: plan.commission,
    planMaxBeats: plan.maxBeats === Infinity ? null : plan.maxBeats,
    planPayout: plan.payout,
    planPaidUntil: full.plan_paid_until || '',
    planVigente: planVigente(full),
    diasRestantes: diasRestantesPlan(full),
    diasParaEliminar: diasParaEliminar(full),
    puedeRedes: planEfectivo(full).social,
    puedeWav: plan.wav,
    puedeStems: plan.stems,
    soloMp3: Boolean(plan.audioExt && plan.audioExt.length === 1),
    previewConMarca: plan.watermarkPreview,
    maxSegundos: plan.maxSegundos || 0,
    muestraSegundos: plan.muestraSegundos || 0,
    beatsUsados: usados,
    socialLinks: social,
    accounts,
    contactPhone: full.contact_phone || '',
    adminPhone: (cfg && cfg.admin_phone) || '',
    monedasPermitidas: monedasCobroProductor(full.id),
    etiquetasMonedas: Object.fromEntries(monedasCobroProductor(full.id).map(c => [c, etiquetaMoneda(c)])),
    planes: Object.entries(PRODUCER_PLANS).map(([k, v]) => ({
      key: k, label: v.label, commission: v.commission,
      maxBeats: v.maxBeats === Infinity ? null : v.maxBeats,
      priceUsd: planPriceUsd(k), priceCup: planPriceCup(k), payout: v.payout, exclusiveAuto: v.exclusiveAuto,
      wav: v.wav, stems: v.stems, social: v.social, watermarkPreview: v.watermarkPreview,
      playlist: v.playlist, stats: v.stats, licenses: v.licenses, packs: v.packs, payoutDays: v.payoutDays, auddMes: v.auddMes,
    })),
    planRequest: ultimaSolicitudPlan(full.id),
    planEnCola: planEnCola(full),
    subidas: subidasProductores(),
    planClave: planClave(full),
    verificacion: { precio: precioVerificacion(), creditos: creditosVerificacion(full.id), cupo: cupoAudd(full.id), externoActivo: originalidad.externoActivo() },
    rangosFree: RANGOS_FREE,
    preciosSugeridos: preciosSugeridos(),
    // bono Studio por me gusta, con los números que puso el administrador
    bonoLikes: (() => { const b = configBonos(); return { cada: b.likesPorBono, cup: b.bonoLikesCup }; })(),
  });
});

route('POST', '/api/producer/profile', async (req, res) => {
  const producer = getAuthedProducer(req);
  if (!producer) return sendJSON(res, 401, { error: 'No autorizado' });
  try {
    const body = await readBody(req, 1024 * 30);
    const { name, bio, socialLinks, accounts, contactPhone } = jsonObjeto(body.toString('utf8'));
    const permitidas = monedasCobroProductor(producer.id);
    const telefono = String(contactPhone || '').replace(/[^0-9+]/g, '').slice(0, 20);
    if (telefono.replace(/[^0-9]/g, '').length < 8) {
      return sendJSON(res, 400, { error: 'Escribe tu WhatsApp completo (el administrador te contacta ahí para pagarte)' });
    }

    const cleanSocial = Array.isArray(socialLinks) ? socialLinks
      .filter(l => l && l.url && /^https?:\/\//i.test(l.url))
      .slice(0, 8)
      .map(l => ({ label: String(l.label || '').slice(0, 40).trim(), url: String(l.url).slice(0, 300).trim() })) : [];

    const rechazadas = [];
    const cleanAccounts = Array.isArray(accounts) ? accounts
      .filter(a => a && (a.bank || a.number))
      .slice(0, 10)
      .filter(a => {
        const ok = permitidas.includes(String(a.currency || ''));
        if (!ok) rechazadas.push(String(a.currency || '?'));
        return ok;
      })
      .map(a => ({
        currency: String(a.currency).slice(0, 20).trim(),
        bank: String(a.bank || '').slice(0, 60).trim(),
        number: String(a.number || '').slice(0, 60).trim(),
      })) : [];

    db.prepare('UPDATE producers SET name = ?, bio = ?, social_links_json = ?, accounts_json = ?, contact_phone = ? WHERE id = ?')
      .run(
        String(name || producer.name).slice(0, 80).trim() || producer.name,
        String(bio || '').slice(0, 400).trim(),
        JSON.stringify(cleanSocial),
        JSON.stringify(cleanAccounts),
        telefono,
        producer.id
      );
    sendJSON(res, 200, { ok: true, rechazadas: [...new Set(rechazadas)], monedasPermitidas: permitidas });
  } catch {
    sendJSON(res, 400, { error: 'Solicitud inválida' });
  }
});

route('POST', '/api/producer/password', async (req, res) => {
  const producer = getAuthedProducer(req);
  if (!producer) return sendJSON(res, 401, { error: 'No autorizado' });
  let d;
  try { d = jsonObjeto((await readBody(req, 2048)).toString('utf8')); }
  catch { return sendJSON(res, 400, { error: 'Solicitud inválida' }); }
  const full = producerFull(producer.id);
  let ok = false;
  try { ok = producerAuth.verifyPassword(String(d.current || ''), full.password_hash, full.password_salt); } catch { ok = false; }
  if (!ok) return sendJSON(res, 400, { error: 'La contraseña actual no es correcta' });
  const nueva = String(d.password || '');
  if (nueva.length < 6) return sendJSON(res, 400, { error: 'La contraseña nueva debe tener al menos 6 caracteres' });
  const { hash, salt } = producerAuth.hashPassword(nueva);
  db.prepare('UPDATE producers SET password_hash = ?, password_salt = ? WHERE id = ?').run(hash, salt, producer.id);
  // cierra las otras sesiones abiertas (por si alguien más tenía la contraseña)
  const actual = getCookie(req, 'producer_session');
  db.prepare('DELETE FROM producer_sessions WHERE producer_id = ? AND token != ?').run(producer.id, actual || '');
  sendJSON(res, 200, { ok: true });
});

// Teléfono del administrador para el enlace «¿Olvidaste tu contraseña?»
route('GET', '/api/contact', (req, res) => {
  sendJSON(res, 200, { adminPhone: telefonoAdmin() });
});

route('GET', '/api/producer/avatar/:id', async (req, res, params, query) => {
  const row = db.prepare('SELECT avatar_filename FROM producers WHERE id = ?').get(params.id);
  if (!row || !row.avatar_filename) return sendJSON(res, 404, { error: 'Sin foto' });
  await servirImagen(req, res, UPLOADS_COVERS, row.avatar_filename, query, 600);
});

route('POST', '/api/producer/avatar', async (req, res) => {
  const producer = getAuthedProducer(req);
  if (!producer) return sendJSON(res, 401, { error: 'No autorizado' });
  const contentType = req.headers['content-type'] || '';
  const bm = contentType.match(/boundary=(.+)$/);
  if (!bm) return sendJSON(res, 400, { error: 'Falta boundary multipart' });
  let buffer;
  try { buffer = await readBody(req, MAX_COVER_BYTES + 1024 * 50); }
  catch { return sendJSON(res, 413, { error: 'Imagen demasiado grande' }); }

  const parts = parseMultipart(buffer, bm[1]);
  const avatarPart = parts.find(p => p.filename && p.name === 'avatar');
  if (!avatarPart) return sendJSON(res, 400, { error: 'Falta la imagen' });
  const ext = safeExt(avatarPart.filename, '.jpg');
  if (!ALLOWED_IMAGE_EXT.includes(ext)) return sendJSON(res, 400, { error: 'Formato no permitido' });

  const prev = db.prepare('SELECT avatar_filename FROM producers WHERE id = ?').get(producer.id);
  if (prev && prev.avatar_filename) {
    const old = path.join(UPLOADS_COVERS, prev.avatar_filename);
    if (fs.existsSync(old)) fs.unlinkSync(old);
  }
  const filename = `prod-${crypto.randomUUID()}${ext}`;
  fs.writeFileSync(path.join(UPLOADS_COVERS, filename), avatarPart.data);
  db.prepare('UPDATE producers SET avatar_filename = ? WHERE id = ?').run(filename, producer.id);
  sendJSON(res, 200, { ok: true, avatar: filename });
});

const PLAN_MESES_PERMITIDOS = [1, 3, 6, 12];

// ---- Cambios de plan ----
// · El mismo plan vigente: los meses se suman a su fecha (renovación).
// · Un plan MAYOR (Pro → Studio): empieza hoy, y los días ya pagados del plan anterior no se pierden:
//   se convierten en días del plan nuevo según lo que valían (días × precio viejo ÷ precio nuevo).
// · Un plan MENOR (Studio → Pro) con el actual todavía pagado: NO se le quita lo que pagó. El plan
//   menor queda en cola y empieza solo, sin cortes, el día que termina el actual.
const RANGO_PLAN = { free: 0, pro: 1, studio: 2 };
function sumarDias(fechaISO, dias) {
  const d = new Date(fechaISO + 'T12:00:00');
  d.setDate(d.getDate() + dias);
  return d.toISOString().slice(0, 10);
}
function activarPlan(p, plan, months) {
  const hoy = hoyISO();
  const actual = PRODUCER_PLANS[p.plan] ? p.plan : 'free';
  const vigente = actual !== 'free' && p.plan_paid_until && p.plan_paid_until >= hoy;
  if (vigente && RANGO_PLAN[plan] < RANGO_PLAN[actual]) {
    const meses = (p.plan_next === plan ? Number(p.plan_next_months) || 0 : 0) + months;
    db.prepare('UPDATE producers SET plan_next = ?, plan_next_months = ?, approved = 1 WHERE id = ?').run(plan, meses, p.id);
    return { hasta: sumarMeses(p.plan_paid_until, meses), extendido: false, programado: true, desde: sumarDias(p.plan_paid_until, 1), sigueCon: actual, sigueHasta: p.plan_paid_until };
  }
  const mismoPlanVigente = vigente && actual === plan;
  let hasta = sumarMeses(mismoPlanVigente ? p.plan_paid_until : hoy, months);
  let diasAbonados = 0;
  if (vigente && RANGO_PLAN[plan] > RANGO_PLAN[actual]) {
    const restan = Math.max(0, Math.round((new Date(p.plan_paid_until + 'T12:00:00') - new Date(hoy + 'T12:00:00')) / 86400000));
    const viejo = planPriceUsd(actual), nuevo = planPriceUsd(plan);
    if (restan > 0 && viejo > 0 && nuevo > 0) diasAbonados = Math.floor(restan * Math.min(1, viejo / nuevo));
    if (diasAbonados > 0) hasta = sumarDias(hasta, diasAbonados);
  }
  // un plan en cola solo se conserva si sigue siendo menor que el que queda activo
  const cola = p.plan_next && RANGO_PLAN[p.plan_next] < RANGO_PLAN[plan] ? [p.plan_next, Number(p.plan_next_months) || 0] : ['', 0];
  db.prepare("UPDATE producers SET plan = ?, plan_paid_until = ?, plan_next = ?, plan_next_months = ?, approved = 1, active = CASE WHEN disabled_reason = 'plan_vencido' THEN 1 ELSE active END, disabled_reason = CASE WHEN disabled_reason = 'plan_vencido' THEN '' ELSE disabled_reason END WHERE id = ?")
    .run(plan, hasta, cola[0], cola[1], p.id);
  return { hasta, extendido: Boolean(mismoPlanVigente), programado: false, diasAbonados };
}
// Al terminar un plan, si hay otro pagado en cola, entra ese (desde el día en que terminó el anterior)
function aplicarPlanesEnCola() {
  const hoy = hoyISO();
  let n = 0;
  for (const p of db.prepare("SELECT id, plan, plan_paid_until, plan_next, plan_next_months FROM producers WHERE plan_next != '' AND plan_paid_until != '' AND plan_paid_until < ?").all(hoy)) {
    if (!PRODUCER_PLANS[p.plan_next] || !(p.plan_next_months > 0)) { db.prepare("UPDATE producers SET plan_next = '', plan_next_months = 0 WHERE id = ?").run(p.id); continue; }
    const hasta = sumarMeses(p.plan_paid_until, p.plan_next_months);
    db.prepare("UPDATE producers SET plan = ?, plan_paid_until = ?, plan_next = '', plan_next_months = 0, active = CASE WHEN disabled_reason = 'plan_vencido' THEN 1 ELSE active END, disabled_reason = CASE WHEN disabled_reason = 'plan_vencido' THEN '' ELSE disabled_reason END WHERE id = ?")
      .run(p.plan_next, hasta, p.id);
    anotar(p.id, 'Empezó tu nuevo plan', `Terminó tu plan ${PRODUCER_PLANS[p.plan].label} y empezó el ${PRODUCER_PLANS[p.plan_next].label}, pagado hasta el ${hasta}.`);
    n++;
  }
  return n;
}
// lo que el productor ve de su plan en cola
function planEnCola(full) {
  if (!full || !full.plan_next || !PRODUCER_PLANS[full.plan_next] || !full.plan_paid_until) return null;
  return { plan: full.plan_next, label: PRODUCER_PLANS[full.plan_next].label, meses: Number(full.plan_next_months) || 0,
    desde: sumarDias(full.plan_paid_until, 1), hasta: sumarMeses(full.plan_paid_until, Number(full.plan_next_months) || 0) };
}

// Lo que cuesta un plan en la moneda de una billetera (con la tasa de venta del admin).
function costoPlanEn(precioCup, moneda) {
  if (moneda === 'CUP') return { ok: true, unidades: precioCup, tasa: 1 };
  const r = ratesMap()[moneda];
  const tasa = r ? Number(r.cupPerUnit) || 0 : 0;
  if (!(tasa > 0)) return { ok: false };
  // se redondea hacia arriba para no cobrar de menos
  const dec = decimalesMoneda(moneda);
  const f = Math.pow(10, dec);
  return { ok: true, unidades: Math.ceil((precioCup / tasa) * f - 1e-9) / f, tasa };
}

// El productor paga (o renueva) su plan con el saldo que tiene en el portal: se activa al instante.
route('POST', '/api/producer/plan-con-saldo', async (req, res) => {
  const producer = getAuthedProducer(req);
  if (!producer) return sendJSON(res, 401, { error: 'No autorizado' });
  let d;
  try { d = jsonObjeto((await readBody(req, 2048)).toString('utf8') || '{}'); }
  catch { return sendJSON(res, 400, { error: 'Solicitud inválida' }); }
  const plan = String(d.plan || '');
  const months = parseInt(d.months, 10);
  const moneda = String(d.wallet || 'CUP').slice(0, 30);
  if (plan !== 'pro' && plan !== 'studio') return sendJSON(res, 400, { error: 'Elige el plan Pro o Studio' });
  if (!PLAN_MESES_PERMITIDOS.includes(months)) return sendJSON(res, 400, { error: 'Elige cuántos meses vas a pagar' });
  const precioMes = planPriceCup(plan);
  if (!precioMes) return sendJSON(res, 400, { error: 'El administrador todavía no puso precio a ese plan' });
  const totalCup = precioMes * months;
  const costo = costoPlanEn(totalCup, moneda);
  if (!costo.ok) return sendJSON(res, 400, { error: 'Moneda no disponible. Elige otro saldo.' });

  acreditarBonos(producer.id);
  const saldo = saldoDisponible(producer.id);
  const b = saldo.billeteras.find(x => x.code === moneda);
  if (!b || b.unidades + 1e-9 < costo.unidades) {
    return sendJSON(res, 400, { error: `Tu saldo en ${etiquetaMoneda(moneda)} no alcanza: el plan cuesta ${fmtMonto(costo.unidades, moneda)} y tienes ${fmtMonto(b ? b.unidades : 0, moneda)}.` });
  }
  const full = producerFull(producer.id);
  const nombre = PRODUCER_PLANS[plan].label;
  const { hasta, extendido, programado, desde, diasAbonados } = activarPlan(full, plan, months);
  db.prepare("INSERT INTO producer_credits (producer_id, kind, amount_cup, detail, currency, amount_units) VALUES (?, 'plan', ?, ?, ?, ?)")
    .run(producer.id, -totalCup, `Plan ${nombre} · ${months} ${months === 1 ? 'mes' : 'meses'} pagado con tu saldo`, moneda, -costo.unidades);
  db.prepare(`INSERT INTO plan_requests (producer_id, plan, months, amount_cup, currency, receipt_filename, status, paid_until_result, resolved_at)
              VALUES (?, ?, ?, ?, ?, '', 'approved', ?, datetime('now'))`)
    .run(producer.id, plan, months, totalCup, `Saldo ${etiquetaMoneda(moneda)}`, hasta);
  const previewsSinMarca = programado ? 0 : quitarMarcaDePreviews(producer.id);
  sendJSON(res, 201, { ok: true, plan, paidUntil: hasta, extendido, programado: Boolean(programado), desde: desde || '', diasAbonados: diasAbonados || 0, cobrado: costo.unidades, moneda: etiquetaMoneda(moneda), previewsSinMarca });
});

// ================= HOTS =================
// Un productor paga por semanas para que un beat suyo salga en el carrusel de la portada.
// Hay cupos limitados (los pedidos en revisión apartan su cupo). El admin también puede destacar gratis.
const HOT_SEMANAS = [1, 2, 4];
// Hots según el plan: Free no compra Hots; Pro tiene 10 % de descuento desde 5 ventas aprobadas;
// Studio, desde 10 ventas, tiene 1 Hot al mes con 20 % de descuento.
const HOT_PRO_VENTAS = 5, HOT_PRO_PCT = 10, HOT_STUDIO_VENTAS = 10, HOT_STUDIO_PCT = 20;
function beneficioHot(producerId) {
  const k = planClave(producerFull(producerId));
  const ventas = db.prepare("SELECT COUNT(*) as c FROM orders WHERE producer_id = ? AND status = 'approved' AND COALESCE(pago_metodo, '') != 'gratis'").get(producerId).c;
  if (k === 'free') return { permitido: false, pct: 0, ventas, texto: 'Los Hots son de los planes Pro y Studio.' };
  if (k === 'pro') {
    return ventas >= HOT_PRO_VENTAS
      ? { permitido: true, pct: HOT_PRO_PCT, ventas, texto: `Plan Pro: ${HOT_PRO_PCT} % de descuento en tus Hots.` }
      : { permitido: true, pct: 0, ventas, texto: `Plan Pro: con ${HOT_PRO_VENTAS} ventas aprobadas tienes ${HOT_PRO_PCT} % de descuento en tus Hots (llevas ${ventas}).` };
  }
  if (ventas < HOT_STUDIO_VENTAS) return { permitido: true, pct: 0, ventas, texto: `Plan Studio: con ${HOT_STUDIO_VENTAS} ventas aprobadas tienes 1 Hot al mes con ${HOT_STUDIO_PCT} % de descuento (llevas ${ventas}).` };
  const usado = db.prepare("SELECT 1 FROM hot_requests WHERE producer_id = ? AND descuento_pct > 0 AND status != 'rejected' AND created_at >= ?").get(producerId, inicioDeMes());
  return usado
    ? { permitido: true, pct: 0, ventas, texto: `Plan Studio: ya usaste tu Hot con ${HOT_STUDIO_PCT} % de descuento de este mes; el próximo mes tienes otro.` }
    : { permitido: true, pct: HOT_STUDIO_PCT, ventas, texto: `Plan Studio: este Hot tiene ${HOT_STUDIO_PCT} % de descuento (1 al mes).` };
}
const precioHotCon = (semanalCup, semanas, pct) => Math.round(semanalCup * semanas * (1 - (pct || 0) / 100));
const sqlFecha = (d) => d.toISOString().slice(0, 19).replace('T', ' ');
function hotConfig() {
  const c = db.prepare('SELECT hot_price_usd, hot_slots FROM platform_config WHERE id = 1').get() || {};
  const usd = Math.max(0, Number(c.hot_price_usd) || 0);
  const { rate } = tasaUsd();
  return { precioSemanaUsd: usd, precioSemanaCup: usd > 0 && rate > 0 ? Math.round(usd * rate) : 0, cupos: Math.max(1, Number(c.hot_slots) || 8) };
}
// Condición SQL de un beat que puede estar en Hots (a la venta, aprobado, de un productor activo)
const HOT_TRACK_OK = `t.is_playlist = 0 AND t.is_pack = 0 AND t.sold = 0 AND t.approval_status = 'approved' AND ${FILTRO_PRODUCTOR_ACTIVO}`;
function hotsActivos() {
  return db.prepare(`
    SELECT h.track_id, MAX(h.ends_at) as ends_at
    FROM hot_requests h JOIN tracks t ON t.id = h.track_id LEFT JOIN producers p ON p.id = t.producer_id
    WHERE h.status = 'approved' AND h.starts_at <= datetime('now') AND h.ends_at > datetime('now') AND ${HOT_TRACK_OK}
    GROUP BY h.track_id
  `).all();
}
function cuposHot() {
  const cfg = hotConfig();
  const activos = hotsActivos();
  const idsActivos = new Set(activos.map(a => a.track_id));
  const pendientes = db.prepare("SELECT DISTINCT track_id FROM hot_requests WHERE status = 'pending'").all().map(r => r.track_id).filter(id => !idsActivos.has(id));
  const ocupados = activos.length + pendientes.length;
  const proximo = activos.map(a => a.ends_at).sort()[0] || '';
  return { cupos: cfg.cupos, ocupados, libres: Math.max(0, cfg.cupos - ocupados), proximoLibre: proximo ? normalizarFecha(proximo) : '', idsActivos, pendientes: new Set(pendientes) };
}
// El beat tiene que ser del productor y poder venderse
function beatParaHot(trackId, producerId) {
  const t = db.prepare(`SELECT t.id, t.title, t.producer_id FROM tracks t LEFT JOIN producers p ON p.id = t.producer_id WHERE t.id = ? AND ${HOT_TRACK_OK}`).get(trackId);
  if (!t) return { error: 'Ese beat no está a la venta en el catálogo.' };
  if (producerId != null && t.producer_id !== producerId) return { error: 'Ese beat no es tuyo.' };
  return { track: t };
}
// Revisa si se puede pedir Hot para ese beat ahora (cupos, pedido repetido)
function puedePedirHot(trackId, producerId) {
  if (db.prepare("SELECT 1 FROM hot_requests WHERE track_id = ? AND status = 'pending'").get(trackId)) {
    return 'Ese beat ya tiene un pedido de Hot en revisión.';
  }
  // un solo pedido por transferencia en revisión por productor (los pedidos apartan cupo)
  if (producerId != null && db.prepare("SELECT 1 FROM hot_requests WHERE producer_id = ? AND status = 'pending'").get(producerId)) {
    return 'Ya tienes un pedido de Hot en revisión. Espera a que el administrador lo apruebe o lo rechace.';
  }
  const c = cuposHot();
  // si el beat ya está en Hots, extender no ocupa otro cupo
  if (!c.idsActivos.has(trackId) && c.libres <= 0) {
    return 'Los cupos de Hots están llenos.' + (c.proximoLibre ? ' El próximo se libera el ' + new Date(c.proximoLibre).toLocaleString('es', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: 'America/Havana' }) + '.' : '');
  }
  return '';
}
// Activa (o extiende) el Hot: empieza ahora o cuando termine el que ya tiene ese beat
function activarHot(reqId) {
  const r = db.prepare('SELECT * FROM hot_requests WHERE id = ?').get(reqId);
  const ultimo = db.prepare("SELECT MAX(ends_at) as fin FROM hot_requests WHERE track_id = ? AND status = 'approved' AND ends_at > datetime('now')").get(r.track_id);
  const inicio = ultimo && ultimo.fin ? new Date(normalizarFecha(ultimo.fin)) : new Date();
  const fin = new Date(inicio.getTime() + r.weeks * 7 * 86400000);
  db.prepare("UPDATE hot_requests SET status = 'approved', starts_at = ?, ends_at = ?, resolved_at = datetime('now') WHERE id = ?")
    .run(sqlFecha(inicio), sqlFecha(fin), r.id);
  return { desde: inicio.toISOString(), hasta: fin.toISOString(), extendido: Boolean(ultimo && ultimo.fin) };
}
function leerSemanas(v) {
  const n = parseInt(v, 10);
  return HOT_SEMANAS.includes(n) ? n : 0;
}

// Carrusel de la portada: beats en Hots ahora (orden al azar para que todos salgan adelante)
route('GET', '/api/hots', (req, res) => {
  const activos = hotsActivos();
  if (!activos.length) return sendJSON(res, 200, { hots: [] });
  const fin = Object.fromEntries(activos.map(a => [a.track_id, a.ends_at]));
  const pct = descuentoActivo();
  let rows = db.prepare(`
    SELECT t.id, t.title, t.genre, t.description, t.cover_filename, t.duration_seconds, t.plays, t.likes,
           t.price_label, t.price_cup, t.for_sale, t.is_exclusive, t.sold, t.created_at, t.producer_id, p.name as producer_name, t.onda,
           t.wav_filename, t.verif_pagada, t.demo_filename
    FROM tracks t LEFT JOIN producers p ON p.id = t.producer_id
    WHERE t.id IN (${activos.map(() => '?').join(',')}) AND ${HOT_TRACK_OK}
  `).all(...activos.map(a => a.track_id));
  const origsH = mapaOriginalidadVenta();
  rows = rows.map(t => ({ ...conLicenciasDeVenta(t, pct, origsH), hot_until: normalizarFecha(fin[t.id]) }));
  for (let i = rows.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [rows[i], rows[j]] = [rows[j], rows[i]]; }
  sendJSON(res, 200, { hots: conProductor(rows), discountPercent: pct });
});

// Portal: precio, cupos y los Hots del productor
route('GET', '/api/producer/hots', (req, res) => {
  const producer = getAuthedProducer(req);
  if (!producer) return sendJSON(res, 401, { error: 'No autorizado' });
  acreditarBonos(producer.id);
  const cfg = hotConfig();
  const c = cuposHot();
  const pedidos = db.prepare(`
    SELECT h.id, h.track_id, h.weeks, h.amount_cup, h.currency, h.status, h.reject_reason, h.starts_at, h.ends_at, h.created_at, t.title
    FROM hot_requests h LEFT JOIN tracks t ON t.id = h.track_id
    WHERE h.producer_id = ? ORDER BY h.id DESC LIMIT 50
  `).all(producer.id).map(h => ({ ...h, starts_at: normalizarFecha(h.starts_at), ends_at: normalizarFecha(h.ends_at), created_at: normalizarFecha(h.created_at) }));
  // Hots vigentes de sus beats (también los que el admin destacó gratis)
  const activosMios = {};
  for (const h of db.prepare(`SELECT h.track_id, MAX(h.ends_at) as fin FROM hot_requests h JOIN tracks t ON t.id = h.track_id
                              WHERE t.producer_id = ? AND h.status = 'approved' AND h.ends_at > datetime('now') GROUP BY h.track_id`).all(producer.id)) {
    activosMios[h.track_id] = normalizarFecha(h.fin);
  }
  sendJSON(res, 200, {
    ...cfg, semanas: HOT_SEMANAS, beneficio: beneficioHot(producer.id),
    cupos: c.cupos, ocupados: c.ocupados, libres: c.libres, proximoLibre: c.proximoLibre,
    activos: activosMios,
    enRevision: pedidos.filter(h => h.status === 'pending').map(h => h.track_id),
    pedidos,
    billeteras: saldoDisponible(producer.id).billeteras,
  });
});

// Pagar el Hot con el saldo: se activa al instante
route('POST', '/api/producer/hots/saldo', async (req, res) => {
  const producer = getAuthedProducer(req);
  if (!producer) return sendJSON(res, 401, { error: 'No autorizado' });
  let d;
  try { d = jsonObjeto((await readBody(req, 2048)).toString('utf8') || '{}'); }
  catch { return sendJSON(res, 400, { error: 'Solicitud inválida' }); }
  const semanas = leerSemanas(d.weeks);
  if (!semanas) return sendJSON(res, 400, { error: 'Elige 1, 2 o 4 semanas' });
  const cfg = hotConfig();
  if (!cfg.precioSemanaCup) return sendJSON(res, 400, { error: 'Los Hots aún no están disponibles.' });
  const { track, error } = beatParaHot(Number(d.trackId), producer.id);
  if (error) return sendJSON(res, 400, { error });
  const bloqueo = puedePedirHot(track.id);
  if (bloqueo) return sendJSON(res, 409, { error: bloqueo });
  const ben = beneficioHot(producer.id);
  if (!ben.permitido) return sendJSON(res, 403, { error: ben.texto });
  const moneda = String(d.wallet || 'CUP').slice(0, 30);
  const totalCup = precioHotCon(cfg.precioSemanaCup, semanas, ben.pct);
  const costo = costoPlanEn(totalCup, moneda);
  if (!costo.ok) return sendJSON(res, 400, { error: 'Moneda no disponible. Elige otro saldo.' });
  acreditarBonos(producer.id);
  const b = saldoDisponible(producer.id).billeteras.find(x => x.code === moneda);
  if (!b || b.unidades + 1e-9 < costo.unidades) {
    return sendJSON(res, 400, { error: `Tu saldo en ${etiquetaMoneda(moneda)} no alcanza: el Hot cuesta ${fmtMonto(costo.unidades, moneda)} y tienes ${fmtMonto(b ? b.unidades : 0, moneda)}.` });
  }
  db.exec('BEGIN');
  let act;
  try {
    const info = db.prepare(`INSERT INTO hot_requests (producer_id, track_id, weeks, amount_cup, currency, receipt_filename, status, descuento_pct)
                             VALUES (?, ?, ?, ?, ?, '', 'pending', ?)`).run(producer.id, track.id, semanas, totalCup, `Saldo ${etiquetaMoneda(moneda)}`, ben.pct);
    act = activarHot(Number(info.lastInsertRowid));
    db.prepare("INSERT INTO producer_credits (producer_id, kind, amount_cup, detail, currency, amount_units) VALUES (?, 'hot', ?, ?, ?, ?)")
      .run(producer.id, -totalCup, `Hot · ${track.title} · ${semanas} ${semanas === 1 ? 'semana' : 'semanas'}`, moneda, -costo.unidades);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  sendJSON(res, 201, { ok: true, ...act, cobrado: costo.unidades, moneda: etiquetaMoneda(moneda) });
});

// Pagar el Hot por transferencia (con comprobante): se activa cuando el admin lo aprueba
route('POST', '/api/producer/hots', async (req, res) => {
  const producer = getAuthedProducer(req);
  if (!producer) return sendJSON(res, 401, { error: 'No autorizado' });
  if (!rateLimit(req, 'comprobantes', 30, 60 * 60 * 1000)) return sendJSON(res, 429, { error: 'Demasiados comprobantes seguidos. Espera un rato.' });
  const bm = (req.headers['content-type'] || '').match(/boundary=(.+)$/);
  if (!bm) return sendJSON(res, 400, { error: 'Falta boundary multipart' });
  let buffer;
  try { buffer = await readBody(req, MAX_RECEIPT_BYTES + 1024 * 20); }
  catch { return sendJSON(res, 413, { error: 'La imagen del comprobante es demasiado grande (máx 12MB)' }); }
  const fields = {};
  let receiptPart = null;
  for (const part of parseMultipart(buffer, bm[1])) {
    if (part.filename && part.name === 'receipt') receiptPart = part;
    else if (part.name) fields[part.name] = part.data.toString('utf8');
  }
  const semanas = leerSemanas(fields.weeks);
  if (!semanas) return sendJSON(res, 400, { error: 'Elige 1, 2 o 4 semanas' });
  const cfg = hotConfig();
  if (!cfg.precioSemanaCup) return sendJSON(res, 400, { error: 'Los Hots aún no están disponibles.' });
  const { track, error } = beatParaHot(Number(fields.trackId), producer.id);
  if (error) return sendJSON(res, 400, { error });
  if (!receiptPart || !receiptPart.data.length) return sendJSON(res, 400, { error: 'Adjunta la foto del comprobante de pago' });
  const ext = safeExt(receiptPart.filename, '.jpg');
  if (!ALLOWED_IMAGE_EXT.includes(ext)) return sendJSON(res, 400, { error: 'El comprobante debe ser una imagen (JPG, PNG o WEBP)' });
  const bloqueo = puedePedirHot(track.id, producer.id);
  if (bloqueo) return sendJSON(res, 409, { error: bloqueo });
  const ben = beneficioHot(producer.id);
  if (!ben.permitido) return sendJSON(res, 403, { error: ben.texto });
  const currency = limpiarTexto(fields.currency || 'CUP', 30) || 'CUP';
  const filename = `hot-${crypto.randomUUID()}${ext}`;
  fs.writeFileSync(path.join(UPLOADS_RECEIPTS, filename), receiptPart.data);
  const info = db.prepare(`INSERT INTO hot_requests (producer_id, track_id, weeks, amount_cup, currency, receipt_filename, descuento_pct)
                           VALUES (?, ?, ?, ?, ?, ?, ?)`).run(producer.id, track.id, semanas, precioHotCon(cfg.precioSemanaCup, semanas, ben.pct), currency, filename, ben.pct);
  sendJSON(res, 201, { ok: true, id: Number(info.lastInsertRowid) });
});

// ---- Panel ----
route('GET', '/api/admin/hots', (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const cfg = hotConfig();
  const c = cuposHot();
  const base = `SELECT h.*, t.title as track_title, COALESCE(p.name, '') as producer_name, p.contact_phone as producer_phone
                FROM hot_requests h LEFT JOIN tracks t ON t.id = h.track_id LEFT JOIN producers p ON p.id = h.producer_id`;
  const fix = (h) => ({ ...h, starts_at: normalizarFecha(h.starts_at), ends_at: normalizarFecha(h.ends_at), created_at: normalizarFecha(h.created_at), resolved_at: normalizarFecha(h.resolved_at) });
  const pendientes = db.prepare(base + " WHERE h.status = 'pending' ORDER BY h.id ASC").all().map(fix);
  const activos = db.prepare(base + " WHERE h.status = 'approved' AND h.ends_at > datetime('now') ORDER BY h.ends_at ASC").all().map(fix)
    .map(h => ({ ...h, visible: c.idsActivos.has(h.track_id) && new Date(h.starts_at) <= new Date() }));
  const oc = clavesOcultas('admin:hots');
  const historial = db.prepare(base + " WHERE h.status = 'rejected' OR (h.status = 'approved' AND h.ends_at <= datetime('now')) ORDER BY COALESCE(NULLIF(h.resolved_at, ''), h.created_at) DESC, h.id DESC LIMIT 300").all().map(fix)
    .filter(h => !oc.has('hot:' + h.id));
  const beats = db.prepare(`SELECT t.id, t.title, COALESCE(p.name, 'Tuyo') as producer_name FROM tracks t LEFT JOIN producers p ON p.id = t.producer_id WHERE ${HOT_TRACK_OK} ORDER BY t.title`).all();
  sendJSON(res, 200, { ...cfg, ocupados: c.ocupados, libres: c.libres, proximoLibre: c.proximoLibre, semanas: HOT_SEMANAS, pendientes, activos, historial, ocultos: contarOcultas('admin:hots'), beats });
});

route('POST', '/api/admin/hots/config', async (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  let d;
  try { d = jsonObjeto((await readBody(req, 2048)).toString('utf8') || '{}'); }
  catch { return sendJSON(res, 400, { error: 'Solicitud inválida' }); }
  const precio = parsePrecio(d.priceUsd);
  const cupos = parseInt(d.slots, 10);
  if (!(precio >= 0) || !(cupos >= 1 && cupos <= 50)) return sendJSON(res, 400, { error: 'Pon el precio por semana en USD y entre 1 y 50 cupos' });
  db.prepare('UPDATE platform_config SET hot_price_usd = ?, hot_slots = ? WHERE id = 1').run(precio, cupos);
  sendJSON(res, 200, { ok: true, ...hotConfig() });
});

route('GET', '/api/admin/hots/:id/receipt', (req, res, params) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const r = db.prepare('SELECT receipt_filename FROM hot_requests WHERE id = ?').get(params.id);
  if (!r || !r.receipt_filename) return sendJSON(res, 404, { error: 'Comprobante no encontrado' });
  sendFile(res, path.join(UPLOADS_RECEIPTS, r.receipt_filename), contentTypeForImage(path.extname(r.receipt_filename).toLowerCase()));
});

route('POST', '/api/admin/hots/:id/approve', (req, res, params) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const r = db.prepare('SELECT * FROM hot_requests WHERE id = ?').get(params.id);
  if (!r) return sendJSON(res, 404, { error: 'Pedido no encontrado' });
  if (r.status !== 'pending') return sendJSON(res, 409, { error: 'Este pedido ya fue respondido' });
  const { error } = beatParaHot(r.track_id, null);
  if (error) return sendJSON(res, 400, { error: error + ' Recházalo y avísale al productor.' });
  const act = activarHot(r.id);
  const tituloHot = (db.prepare('SELECT title FROM tracks WHERE id = ?').get(r.track_id) || {}).title || '';
  anotar(r.producer_id, 'Aprobó tu Hot', `«${tituloHot}» · ${r.weeks} semana(s)`, r.track_id);
  sendJSON(res, 200, { ok: true, ...act });
});

route('POST', '/api/admin/hots/:id/reject', async (req, res, params) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const r = db.prepare('SELECT id, status, producer_id, track_id FROM hot_requests WHERE id = ?').get(params.id);
  if (!r) return sendJSON(res, 404, { error: 'Pedido no encontrado' });
  if (r.status !== 'pending') return sendJSON(res, 409, { error: 'Este pedido ya fue respondido' });
  let reason = '';
  try { const b = await readBody(req, 2048); if (b.length) reason = limpiarTexto(jsonObjeto(b.toString('utf8')).reason, 300); } catch { /* sin motivo */ }
  db.prepare("UPDATE hot_requests SET status = 'rejected', reject_reason = ?, resolved_at = datetime('now') WHERE id = ?").run(reason, r.id);
  anotar(r.producer_id, 'Rechazó tu pedido de Hot', reason ? `Motivo: ${reason}` : '', r.track_id);
  sendJSON(res, 200, { ok: true });
});

// Destacar gratis cualquier beat (tuyo o de un productor)
route('POST', '/api/admin/hots/gratis', async (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  let d;
  try { d = jsonObjeto((await readBody(req, 2048)).toString('utf8') || '{}'); }
  catch { return sendJSON(res, 400, { error: 'Solicitud inválida' }); }
  const semanas = leerSemanas(d.weeks);
  if (!semanas) return sendJSON(res, 400, { error: 'Elige 1, 2 o 4 semanas' });
  const { track, error } = beatParaHot(Number(d.trackId), null);
  if (error) return sendJSON(res, 400, { error });
  const info = db.prepare(`INSERT INTO hot_requests (producer_id, track_id, weeks, amount_cup, currency, receipt_filename)
                           VALUES (NULL, ?, ?, 0, 'Gratis', '')`).run(track.id, semanas);
  sendJSON(res, 201, { ok: true, ...activarHot(Number(info.lastInsertRowid)) });
});

// Quitar un Hot antes de tiempo
route('POST', '/api/admin/hots/:id/quitar', (req, res, params) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const r = db.prepare('SELECT * FROM hot_requests WHERE id = ?').get(params.id);
  if (!r || r.status !== 'approved') return sendJSON(res, 404, { error: 'Hot no encontrado' });
  db.prepare("UPDATE hot_requests SET ends_at = datetime('now'), starts_at = CASE WHEN starts_at > datetime('now') THEN datetime('now') ELSE starts_at END, reject_reason = 'Lo quitó el administrador' WHERE id = ?").run(r.id);
  const tq = db.prepare('SELECT title FROM tracks WHERE id = ?').get(r.track_id) || {};
  anotar(r.producer_id, 'Quitó tu beat de Hots antes de tiempo', `«${tq.title || ''}»`, r.track_id);
  sendJSON(res, 200, { ok: true });
});

route('POST', '/api/producer/plan-request', async (req, res) => {
  const producer = getAuthedProducer(req);
  if (!producer) return sendJSON(res, 401, { error: 'No autorizado' });
  if (!rateLimit(req, 'comprobantes', 30, 60 * 60 * 1000)) return sendJSON(res, 429, { error: 'Demasiados comprobantes seguidos. Espera un rato.' });

  const contentType = req.headers['content-type'] || '';
  const bm = contentType.match(/boundary=(.+)$/);
  if (!bm) return sendJSON(res, 400, { error: 'Falta boundary multipart' });

  let buffer;
  try { buffer = await readBody(req, MAX_RECEIPT_BYTES + 1024 * 20); }
  catch { return sendJSON(res, 413, { error: 'La imagen del comprobante es demasiado grande (máx 12MB)' }); }

  const parts = parseMultipart(buffer, bm[1]);
  const fields = {};
  let receiptPart = null;
  for (const part of parts) {
    if (part.filename && part.name === 'receipt') receiptPart = part;
    else if (part.name) fields[part.name] = part.data.toString('utf8');
  }

  const plan = String(fields.plan || '');
  const months = parseInt(fields.months, 10);
  const currency = String(fields.currency || 'CUP').slice(0, 30).trim();
  if (plan !== 'pro' && plan !== 'studio') return sendJSON(res, 400, { error: 'Elige el plan Pro o Studio' });
  if (!PLAN_MESES_PERMITIDOS.includes(months)) return sendJSON(res, 400, { error: 'Elige cuántos meses vas a pagar' });
  if (!receiptPart || !receiptPart.data.length) return sendJSON(res, 400, { error: 'Adjunta la foto del comprobante de pago' });

  const ext = safeExt(receiptPart.filename, '.jpg');
  if (!ALLOWED_IMAGE_EXT.includes(ext)) return sendJSON(res, 400, { error: 'El comprobante debe ser una imagen (JPG, PNG o WEBP)' });

  const pendiente = db.prepare("SELECT id FROM plan_requests WHERE producer_id = ? AND status = 'pending'").get(producer.id);
  if (pendiente) return sendJSON(res, 409, { error: 'Ya tienes una solicitud de plan en revisión. Espera a que el administrador la responda.' });

  const precio = planPriceCup(plan);
  if (!precio) return sendJSON(res, 400, { error: 'El administrador todavía no puso precio a ese plan' });

  const filename = `plan-${crypto.randomUUID()}${ext}`;
  fs.writeFileSync(path.join(UPLOADS_RECEIPTS, filename), receiptPart.data);
  db.prepare(`INSERT INTO plan_requests (producer_id, plan, months, amount_cup, currency, receipt_filename)
              VALUES (?, ?, ?, ?, ?, ?)`).run(producer.id, plan, months, precio * months, currency, filename);
  sendJSON(res, 201, { ok: true });
});

route('GET', '/api/admin/plan-requests', (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const rows = db.prepare(`
    SELECT r.*, p.name as producer_name, p.email as producer_email, p.contact_phone as producer_phone,
           p.plan as current_plan, p.plan_paid_until as current_paid_until
    FROM plan_requests r LEFT JOIN producers p ON p.id = r.producer_id
    ORDER BY CASE r.status WHEN 'pending' THEN 0 ELSE 1 END, r.created_at DESC, r.id DESC
    LIMIT 300
  `).all();
  const oc = clavesOcultas('admin:planes');
  sendJSON(res, 200, { requests: rows.filter(r => r.status === 'pending' || !oc.has('plan:' + r.id)), ocultos: contarOcultas('admin:planes') });
});

route('GET', '/api/admin/plan-requests/:id/receipt', (req, res, params) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const r = db.prepare('SELECT receipt_filename FROM plan_requests WHERE id = ?').get(params.id);
  if (!r || !r.receipt_filename) return sendJSON(res, 404, { error: 'Comprobante no encontrado' });
  sendFile(res, path.join(UPLOADS_RECEIPTS, r.receipt_filename), contentTypeForImage(path.extname(r.receipt_filename).toLowerCase()));
});

route('POST', '/api/admin/plan-requests/:id/approve', (req, res, params) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const r = db.prepare('SELECT * FROM plan_requests WHERE id = ?').get(params.id);
  if (!r) return sendJSON(res, 404, { error: 'Solicitud no encontrada' });
  if (r.status !== 'pending') return sendJSON(res, 409, { error: 'Esta solicitud ya fue respondida' });
  const p = producerFull(r.producer_id);
  if (!p) return sendJSON(res, 404, { error: 'El productor ya no existe' });

  const { hasta, extendido, programado, desde, sigueCon, diasAbonados } = activarPlan(p, r.plan, r.months);
  db.prepare("UPDATE plan_requests SET status = 'approved', paid_until_result = ?, resolved_at = datetime('now') WHERE id = ?").run(hasta, r.id);
  const previewsLimpios = programado ? 0 : quitarMarcaDePreviews(r.producer_id);
  const etq = (PRODUCER_PLANS[r.plan] || {}).label || r.plan;
  anotar(r.producer_id, 'Aprobó tu compra de plan', programado
    ? `Plan ${etq}: empieza el ${desde}, cuando termine tu ${PRODUCER_PLANS[sigueCon].label}, y queda pagado hasta el ${hasta}`
    : `Plan ${etq} hasta el ${hasta}` + (diasAbonados ? ` (incluye ${diasAbonados} días por lo que te quedaba del plan anterior)` : ''));
  sendJSON(res, 200, { ok: true, plan: r.plan, paidUntil: hasta, extendido, programado: Boolean(programado), desde: desde || '', sigueCon: sigueCon || '', diasAbonados: diasAbonados || 0, previewsSinMarca: previewsLimpios });
});

route('POST', '/api/admin/plan-requests/:id/reject', async (req, res, params) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const r = db.prepare('SELECT id, status, producer_id FROM plan_requests WHERE id = ?').get(params.id);
  if (!r) return sendJSON(res, 404, { error: 'Solicitud no encontrada' });
  if (r.status !== 'pending') return sendJSON(res, 409, { error: 'Esta solicitud ya fue respondida' });
  let reason = '';
  try {
    const body = await readBody(req, 1024 * 2);
    if (body.length) reason = String(jsonObjeto(body.toString('utf8')).reason || '').slice(0, 300).trim();
  } catch { /* sin motivo */ }
  db.prepare("UPDATE plan_requests SET status = 'rejected', reject_reason = ?, resolved_at = datetime('now') WHERE id = ?").run(reason, r.id);
  anotar(r.producer_id, 'Rechazó tu compra de plan', reason ? `Motivo: ${reason}` : '');
  sendJSON(res, 200, { ok: true });
});

route('GET', '/api/producers', (req, res) => {
  const rows = db.prepare(`
    SELECT id, name, bio, avatar_filename, social_links_json, plan, plan_paid_until, identidad_verificada_at, created_at
    FROM producers WHERE approved = 1 AND active = 1 ORDER BY name ASC
  `).all();
  const producers = rows.map(r => {
    let social = [];
    if (planEfectivo(r).social) {
      try { social = JSON.parse(r.social_links_json || '[]'); } catch {}
    }
    const beats = db.prepare("SELECT COUNT(*) as c FROM tracks WHERE producer_id = ? AND approval_status = 'approved' AND sold = 0 AND is_pack = 0").get(r.id).c;
    return { id: r.id, name: r.name, bio: r.bio || '', avatar: r.avatar_filename || '', socialLinks: social, beats, insignias: insigniasProductor(r) };
  });
  sendJSON(res, 200, { producers });
});

route('GET', '/api/producers/:id/tracks', (req, res, params) => {
  const prod = db.prepare('SELECT id, name, bio, avatar_filename, social_links_json, plan, plan_paid_until, identidad_verificada_at, created_at FROM producers WHERE id = ? AND approved = 1 AND active = 1').get(params.id);
  if (!prod) return sendJSON(res, 404, { error: 'Productor no encontrado' });
  let social = [];
  if (planEfectivo(prod).social) {
    try { social = JSON.parse(prod.social_links_json || '[]'); } catch {}
  }
  let tracks = db.prepare(`
    SELECT id, title, genre, description, cover_filename, duration_seconds, plays, likes,
           price_label, price_cup, for_sale, is_exclusive, sold, created_at, producer_id, onda, wav_filename, verif_pagada, demo_filename
    FROM tracks WHERE producer_id = ? AND approval_status = 'approved' AND sold = 0 AND is_playlist = 0 AND is_pack = 0
    ORDER BY created_at DESC
  `).all(params.id);
  const pct = descuentoActivo();
  const notasP = mapaResenasPorPista();
  const origsP = mapaOriginalidadVenta();
  tracks = tracks.map(t => ({
    ...conLicenciasDeVenta(t, pct, origsP),
    rating: notasP.get(t.id) || null,
    producer_verificado: Boolean(prod.identidad_verificada_at),
    producer_name: prod.name,
    producer_display: prod.name,
  }));
  sendJSON(res, 200, {
    producer: { id: prod.id, name: prod.name, bio: prod.bio || '', avatar: prod.avatar_filename || '', socialLinks: social, insignias: insigniasProductor(prod) },
    tracks,
    discountPercent: pct,
  });
});

route('GET', '/api/social-links', (req, res) => {
  const row = db.prepare('SELECT links_json FROM social_links WHERE id = 1').get();
  let links = [];
  try { links = JSON.parse(row.links_json || '[]'); } catch { links = []; }
  sendJSON(res, 200, { links });
});

// Comprueba que la pista y la licencia se pueden comprar ahora y calcula el precio de venta.
function prepararCompra(trackId, licenseType) {
  const fallo = (status, body) => ({ status, body });
  const track = db.prepare('SELECT id, title, for_sale, is_playlist, is_exclusive, sold, producer_id, approval_status, wav_filename, verif_pagada, demo_filename FROM tracks WHERE id = ?').get(trackId);
  if (!track) return fallo(404, { error: 'Pista no encontrada' });

  if (track.is_playlist) {
    return fallo(400, { error: 'Esta pista es gratuita, no está a la venta' });
  }
  if (track.approval_status !== 'approved') {
    return fallo(403, { error: 'Esta pista todavía no está disponible' });
  }
  if (track.sold) {
    return fallo(409, {
      error: track.is_exclusive
        ? 'Esta pista ya fue comprada de forma exclusiva por otra persona'
        : 'Esta pista ya no está a la venta: alguien compró la licencia Ilimitada y se retiró del catálogo',
    });
  }
  if (!track.for_sale) {
    return fallo(400, { error: 'Esta pista no está a la venta' });
  }
  if (!pistaVisible(track)) {
    return fallo(403, { error: 'Esta pista ya no está disponible' });
  }

  const licenseRow = db.prepare('SELECT price_cup FROM track_licenses WHERE track_id = ? AND license_type = ?').get(trackId, licenseType);
  if (!licenseRow) {
    return fallo(400, { error: 'Esa licencia no está disponible para esta pista' });
  }
  // lo monetizable solo con la verificación AudD aprobada; la Básica del Free sin verificar, con suplemento
  const venta = estadoLicenciaVenta(track, licenseType);
  if (licenseType === 'practice') return fallo(400, { error: 'La Básica práctica ya no se vende.' });
  if (!venta) return fallo(409, { error: 'Esta licencia no está disponible: el beat no pasó la verificación de originalidad.' });
  if (venta === 'verificando') return fallo(409, { error: 'Esta licencia se habilita cuando termine la verificación de originalidad del beat. Vuelve a intentarlo más tarde.' });
  if (licenseType === 'basic' && basicaUnicaVendida(track.id)) return fallo(409, { error: 'La Básica monetizable de este beat ya se vendió (es venta única).' });
  const suplemento = venta === 'suplemento' ? precioVerificacion() : 0;
  return { track, suplemento, priceCupAtSale: aplicarDescuento(licenseRow.price_cup, descuentoActivo()) + suplemento };
}

// Lo que gana el productor y lo que paga el comprador en su moneda
// (el suplemento de verificación que paga el artista es para AudD: no entra en la ganancia del productor)
function importesPedido(track, priceCupAtSale, pago, suplemento = 0) {
  let commissionPercent = 0;
  let producerEarning = 0;
  const parte = priceCupAtSale > 0 ? Math.max(0, priceCupAtSale - suplemento) / priceCupAtSale : 1;
  if (track.producer_id) {
    commissionPercent = planEfectivo(producerFull(track.producer_id)).commission;
    producerEarning = (priceCupAtSale - suplemento) * (1 - commissionPercent / 100);
  }
  return { commissionPercent, producerEarning: redondear(producerEarning),
    producerEarningUnits: track.producer_id ? redondearMoneda(pago.unidades * parte * (1 - commissionPercent / 100), pago.moneda) : 0 };
}

route('POST', '/api/orders', async (req, res) => {
  if (!rateLimit(req, 'orders', 40, 60 * 60 * 1000)) {
    return sendJSON(res, 429, { error: 'Demasiados comprobantes desde esta conexión. Espera un rato y vuelve a intentar.' });
  }
  const contentType = req.headers['content-type'] || '';
  const boundaryMatch = contentType.match(/boundary=(.+)$/);
  if (!boundaryMatch) return sendJSON(res, 400, { error: 'Falta boundary multipart' });

  let buffer;
  try {
    buffer = await readBody(req, MAX_RECEIPT_BYTES + 1024 * 50);
  } catch {
    return sendJSON(res, 413, { error: 'La imagen del comprobante es demasiado grande' });
  }

  const parts = parseMultipart(buffer, boundaryMatch[1]);
  const fields = {};
  let receiptPart = null;
  for (const part of parts) {
    if (part.filename && part.name === 'receipt') receiptPart = part;
    else if (part.name) fields[part.name] = part.data.toString('utf8');
  }

  const trackId = Number(fields.trackId);
  const buyerName = (fields.buyerName || '').trim().slice(0, 100);
  const buyerPhone = (fields.buyerPhone || '').trim().slice(0, 40);
  const currency = (fields.currency || 'CUP').trim().slice(0, 20);
  // (el precio que muestra el navegador ya no se usa: la etiqueta de la licencia la arma el servidor)
  const licenseType = (LICENSE_TYPES.includes(fields.licenseType) || fields.licenseType === 'pack') ? fields.licenseType : null;

  if (!trackId || !buyerName || !buyerPhone || !receiptPart || !licenseType) {
    return sendJSON(res, 400, { error: 'Faltan datos: nombre, teléfono, comprobante o tipo de licencia' });
  }
  if (buyerPhone.replace(/[^0-9]/g, '').length < 8) {
    return sendJSON(res, 400, { error: 'Escribe un teléfono válido (con WhatsApp) para poder contactarte' });
  }
  // número de la transacción (Transfermóvil, EnZona, banco o hash de la cripto): sirve para detectar
  // el mismo pago usado en dos compras
  const transaccion = limpiarTexto(fields.transactionRef, 120);
  if (normalizarRef(transaccion).length < 4) {
    return sendJSON(res, 400, { error: 'Indica el número de la transacción.' });
  }
  const vipPublico = licenseType === 'exclusive' && (fields.vipPublic === '1' || fields.vipPublic === 'true') ? 1 : 0;

  const prep = prepararCompra(trackId, licenseType);
  if (prep.status) return sendJSON(res, prep.status, prep.body);
  const { track, priceCupAtSale, suplemento } = prep;

  const receiptExt = safeExt(receiptPart.filename, '.jpg');
  if (!ALLOWED_IMAGE_EXT.includes(receiptExt)) {
    return sendJSON(res, 400, { error: 'El comprobante debe ser una imagen (JPG, PNG o WEBP)' });
  }
  if (receiptPart.data.length > MAX_RECEIPT_BYTES) {
    return sendJSON(res, 413, { error: 'La imagen del comprobante es demasiado grande' });
  }

  const receiptFilename = `${crypto.randomUUID()}${receiptExt}`;
  fs.writeFileSync(path.join(UPLOADS_RECEIPTS, receiptFilename), receiptPart.data);
  const receiptHash = crypto.createHash('sha256').update(receiptPart.data).digest('hex');

  // Lo que el comprador pagó en SU moneda, con la tasa de ese momento (va a la billetera del productor en esa moneda)
  const pago = montoEnMoneda(priceCupAtSale, currency);
  const imp = importesPedido(track, priceCupAtSale, pago, suplemento);

  const buyerToken = crypto.randomBytes(24).toString('hex');
  db.prepare(`
    INSERT INTO orders (track_id, track_title, price_label, currency, buyer_name, buyer_phone, receipt_filename,
                         producer_id, price_cup_at_sale, commission_percent_at_sale, producer_earning_cup, license_type, buyer_token, vip_public,
                         wallet_currency, paid_units, rate_at_sale, producer_earning_units)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    track.id, track.title, etiquetaPrecioVenta(priceCupAtSale, pago), currency, buyerName, buyerPhone, receiptFilename,
    track.producer_id || null, priceCupAtSale, imp.commissionPercent, imp.producerEarning, licenseType, buyerToken, vipPublico,
    pago.moneda, pago.unidades, pago.tasa, imp.producerEarningUnits
  );
  db.prepare('UPDATE orders SET transaction_ref = ?, receipt_hash = ?, terms_v = ?, verif_suplemento = ? WHERE buyer_token = ?').run(transaccion, receiptHash, TERMS_V, suplemento, buyerToken);
  if (suplemento) db.prepare("UPDATE orders SET price_label = price_label || ' (incluye la verificación)' WHERE buyer_token = ?").run(buyerToken);
  const nuevaOrden = db.prepare('SELECT * FROM orders WHERE buyer_token = ?').get(buyerToken);
  const codigo = codigoPedido(nuevaOrden);

  sendJSON(res, 201, { ok: true, orderToken: buyerToken, codigo, comprobanteUrl: `/api/purchase/${buyerToken}/comprobante`, horasAprobacion: confianzaConfig().horas });
});

// ---------- Cobro automático con QvaPay ----------
// El artista paga con su saldo QvaPay; al confirmarse el pago la licencia se entrega sola.
route('POST', '/api/orders/qvapay', async (req, res) => {
  if (!rateLimit(req, 'orders', 40, 60 * 60 * 1000)) return sendJSON(res, 429, { error: 'Demasiados pedidos desde esta conexión. Espera un rato.' });
  if (!qvapayDisponible()) return sendJSON(res, 503, { error: 'El pago con QvaPay no está disponible en este momento.' });
  let d;
  try { d = jsonObjeto((await readBody(req, 4096)).toString('utf8') || '{}'); } catch { return sendJSON(res, 400, { error: 'Solicitud inválida' }); }
  const trackId = Number(d.trackId);
  const buyerName = limpiarTexto(d.buyerName, 100);
  const buyerPhone = limpiarTexto(d.buyerPhone, 40);
  const licenseType = (LICENSE_TYPES.includes(d.licenseType) || d.licenseType === 'pack') ? d.licenseType : null;
  if (!trackId || !buyerName || !buyerPhone || !licenseType) return sendJSON(res, 400, { error: 'Faltan datos: nombre, teléfono o licencia' });
  if (buyerPhone.replace(/[^0-9]/g, '').length < 8) return sendJSON(res, 400, { error: 'Escribe un teléfono válido (con WhatsApp)' });
  const vipPublico = licenseType === 'exclusive' && d.vipPublic === true ? 1 : 0;

  const prep = prepararCompra(trackId, licenseType);
  if (prep.status) return sendJSON(res, prep.status, prep.body);
  const { track, priceCupAtSale, suplemento } = prep;
  const pago = montoEnMoneda(priceCupAtSale, 'QVAPAY');
  if (pago.moneda !== 'QVAPAY' || !(pago.unidades > 0)) return sendJSON(res, 503, { error: 'El pago con QvaPay no está disponible en este momento.' });
  if (pago.unidades > 100000) return sendJSON(res, 400, { error: 'El importe supera el máximo que admite QvaPay.' });
  const imp = importesPedido(track, priceCupAtSale, pago, suplemento);

  const buyerToken = crypto.randomBytes(24).toString('hex');
  const info = db.prepare(`
    INSERT INTO orders (track_id, track_title, price_label, currency, buyer_name, buyer_phone, receipt_filename,
                         producer_id, price_cup_at_sale, commission_percent_at_sale, producer_earning_cup, license_type, buyer_token, vip_public,
                         wallet_currency, paid_units, rate_at_sale, producer_earning_units, status, pago_metodo)
    VALUES (?, ?, ?, 'QVAPAY', ?, ?, '', ?, ?, ?, ?, ?, ?, ?, 'QVAPAY', ?, ?, ?, 'esperando_pago', 'qvapay')
  `).run(track.id, track.title, etiquetaPrecioVenta(priceCupAtSale, pago), buyerName, buyerPhone,
    track.producer_id || null, priceCupAtSale, imp.commissionPercent, imp.producerEarning, licenseType, buyerToken, vipPublico,
    pago.unidades, pago.tasa, imp.producerEarningUnits);
  const orderId = Number(info.lastInsertRowid);
  db.prepare('UPDATE orders SET terms_v = ?, verif_suplemento = ? WHERE id = ?').run(TERMS_V, suplemento, orderId);
  if (suplemento) db.prepare("UPDATE orders SET price_label = price_label || ' (incluye la verificación)' WHERE id = ?").run(orderId);
  const orden = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
  const base = baseUrlFrom(req);
  let factura;
  try {
    factura = await qvapay.crearFactura({
      amount: pago.unidades,
      description: `${LICENSE_LABELS[licenseType] || licenseType} · ${track.title} · ${codigoPedido(orden)}`,
      remoteId: String(orderId),
      webhook: `${base}/api/pagos/qvapay/webhook`,
      expireAt: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
    });
  } catch (e) {
    db.prepare('DELETE FROM orders WHERE id = ?').run(orderId);
    console.error('QvaPay create_invoice:', e.message);
    return sendJSON(res, 502, { error: 'No se pudo generar el pago con QvaPay. Inténtalo de nuevo en un momento.' });
  }
  db.prepare('UPDATE orders SET qvapay_uuid = ?, qvapay_url = ? WHERE id = ?').run(factura.uuid, factura.url, orderId);
  sendJSON(res, 201, { ok: true, orderToken: buyerToken, codigo: codigoPedido(orden), url: factura.url });
});

// Aviso de QvaPay cuando se paga una factura. Solo se acepta con la firma correcta.
route('POST', '/api/pagos/qvapay/webhook', async (req, res) => {
  let raw;
  try { raw = await readBody(req, 64 * 1024); } catch { return sendJSON(res, 413, { error: 'too_large' }); }
  if (!qvapay.activo()) return sendJSON(res, 503, { error: 'not_configured' });
  if (!qvapay.firmaValida(raw, req.headers['x-qvapay-signature'], req.headers['x-qvapay-timestamp'])) {
    return sendJSON(res, 401, { error: 'invalid_signature' });
  }
  let d;
  try { d = JSON.parse(raw.toString('utf8')); } catch { return sendJSON(res, 400, { error: 'invalid_json' }); }
  const uuid = String(d.transaction_uuid || ''), remoteId = String(d.remote_id || ''), estado = String(d.status || '');
  if (!uuid || !remoteId || !estado) return sendJSON(res, 400, { error: 'missing_fields' });
  const order = /^\d+$/.test(remoteId) ? db.prepare('SELECT * FROM orders WHERE id = ?').get(Number(remoteId)) : null;
  if (!order || order.pago_metodo !== 'qvapay') return sendJSON(res, 200, { received: true, order_found: false });
  if (order.qvapay_uuid && order.qvapay_uuid !== uuid) return sendJSON(res, 400, { error: 'uuid_mismatch' });
  if (order.qvapay_pagado_at) return sendJSON(res, 200, { received: true, already_processed: true });
  if (estado !== 'paid') return sendJSON(res, 200, { received: true, ignored_status: estado });

  const monto = Number(d.amount);
  db.prepare("UPDATE orders SET qvapay_pagado_at = datetime('now'), qvapay_monto = ?, transaction_ref = ? WHERE id = ?")
    .run(Number.isFinite(monto) ? monto : 0, uuid, order.id);
  // si el importe no coincide, lo revisa el administrador
  if (Number.isFinite(monto) && monto + 0.009 < Number(order.paid_units)) {
    db.prepare("UPDATE orders SET status = 'pending', qvapay_error = ? WHERE id = ?")
      .run(`QvaPay informó ${fmtMonto(monto, 'QVAPAY')} QUSD y el pedido era de ${fmtMonto(order.paid_units, 'QVAPAY')} QUSD.`, order.id);
    return sendJSON(res, 200, { received: true, review: true });
  }
  const r = aprobarPedido(db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id), baseUrlFrom(req));
  if (r.status !== 200) {
    // pagado pero no se pudo entregar (por ejemplo, otro artista se llevó la licencia única): lo resuelve el administrador
    db.prepare("UPDATE orders SET status = 'pending', qvapay_error = ? WHERE id = ?").run(String(r.body.error || 'No se pudo entregar'), order.id);
    return sendJSON(res, 200, { received: true, review: true });
  }
  anotar(order.producer_id, 'Venta cobrada con QvaPay', `«${order.track_title}» · ${etiquetaLicencia(order.license_type, order.terms_v)} · ${order.price_label}`, order.track_id);
  sendJSON(res, 200, { received: true });
});

// Pedidos de QvaPay sin pagar: se borran a los 3 días (la factura vence a las 24 horas)
function limpiarQvapayVencidos() {
  db.prepare("DELETE FROM orders WHERE status = 'esperando_pago' AND created_at < datetime('now', '-3 days')").run();
}
setTimeout(limpiarQvapayVencidos, 15000).unref();
setInterval(limpiarQvapayVencidos, 6 * 3600 * 1000).unref();

const reproduccionesRecientes = new Map();
setInterval(() => {
  const ahora = Date.now();
  for (const [k, t] of reproduccionesRecientes) if (ahora - t > 10 * 60 * 1000) reproduccionesRecientes.delete(k);
}, 5 * 60 * 1000).unref();

route('POST', '/api/tracks/:id/token', (req, res, params) => {
  const track = db.prepare('SELECT id, approval_status, producer_id, sold FROM tracks WHERE id = ?').get(params.id);
  if (!track) return sendJSON(res, 404, { error: 'Pista no encontrada' });
  if (track.approval_status !== 'approved') return sendJSON(res, 403, { error: 'Esta pista todavía no está disponible' });
  if (!track.sold && !pistaVisible(track)) return sendJSON(res, 403, { error: 'Esta pista ya no está disponible' });
  if (!rateLimit(req, 'stream-token', 600, 60 * 1000)) return sendJSON(res, 429, { error: 'Demasiadas reproducciones seguidas. Espera un momento.' });
  const token = issueStreamToken(track.id);
  // una reproducción por conexión y pista cada 10 minutos (las estadísticas no se inflan con recargas)
  const clave = `${clientIp(req)}|${track.id}`;
  if (!reproduccionesRecientes.has(clave)) {
    db.prepare('UPDATE tracks SET plays = plays + 1 WHERE id = ?').run(track.id);
  }
  reproduccionesRecientes.set(clave, Date.now());
  sendJSON(res, 200, { token, expiresInSeconds: 1800 });
});

// Un "me gusta" por dispositivo y pista; además límite por IP para frenar trampas (los likes dan bonos en Studio).
// El dispositivo se reconoce con una cookie propia y anónima («zb_dispositivo», 1 año). Una página web no puede
// leer la dirección MAC del equipo; la cookie es lo equivalente. Si aún no la tiene, se crea con el identificador
// que el navegador ya guardaba (así nadie puede repetir sus me gusta de antes).
const COOKIE_DISPOSITIVO = 'zb_dispositivo';
const ID_DISPOSITIVO_OK = /^[a-zA-Z0-9-]{16,80}$/;
async function leerVotante(req) {
  try {
    const body = await readBody(req, 1024);
    const d = body.length ? jsonObjeto(body.toString('utf8')) : {};
    const deCookie = String(getCookie(req, COOKIE_DISPOSITIVO) || '');
    const delNavegador = String(d.voterId || '').slice(0, 80);
    const id = ID_DISPOSITIVO_OK.test(deCookie) ? deCookie : delNavegador;
    if (!ID_DISPOSITIVO_OK.test(id)) return null;
    return { hash: crypto.createHash('sha256').update('zb-like|' + id).digest('hex'), id, nueva: id !== deCookie };
  } catch { return null; }
}
const cabecerasVotante = (req, v) => (v.nueva ? { 'Set-Cookie': cookieSegura(req, COOKIE_DISPOSITIVO, v.id, 31536000) } : {});

route('POST', '/api/tracks/:id/like', async (req, res, params) => {
  const track = db.prepare('SELECT id, likes, producer_id FROM tracks WHERE id = ?').get(params.id);
  if (!track) return sendJSON(res, 404, { error: 'Pista no encontrada' });
  const voter = await leerVotante(req);
  if (!voter) return sendJSON(res, 400, { error: 'Solicitud inválida' });
  if (!rateLimit(req, 'like', 300, 60 * 60 * 1000)) return sendJSON(res, 429, { error: 'Demasiados me gusta seguidos. Intenta más tarde.' });
  // Los me gusta dan dinero (bono Studio): desde una misma IP se aceptan hasta 20 por canción al día.
  // No es 1 por IP porque en Cuba muchas personas salen a internet por la misma IP de la operadora.
  if (!rateLimit(req, 'like-pista-' + track.id, 20, 24 * 60 * 60 * 1000)) return sendJSON(res, 429, { error: 'Esta canción ya recibió muchos me gusta desde tu conexión hoy. Prueba mañana.' });
  const r = db.prepare('INSERT OR IGNORE INTO track_likes (track_id, voter) VALUES (?, ?)').run(track.id, voter.hash);
  if (r.changes) db.prepare('UPDATE tracks SET likes = likes + 1 WHERE id = ?').run(track.id);
  const likes = db.prepare('SELECT likes FROM tracks WHERE id = ?').get(track.id).likes;
  if (r.changes && track.producer_id) { try { acreditarBonos(track.producer_id); } catch (e) { console.error(e); } }
  sendJSON(res, 200, { likes }, cabecerasVotante(req, voter));
});

route('POST', '/api/tracks/:id/unlike', async (req, res, params) => {
  const track = db.prepare('SELECT id FROM tracks WHERE id = ?').get(params.id);
  if (!track) return sendJSON(res, 404, { error: 'Pista no encontrada' });
  const voter = await leerVotante(req);
  if (!voter) return sendJSON(res, 400, { error: 'Solicitud inválida' });
  const r = db.prepare('DELETE FROM track_likes WHERE track_id = ? AND voter = ?').run(track.id, voter.hash);
  if (r.changes) db.prepare('UPDATE tracks SET likes = MAX(0, likes - 1) WHERE id = ?').run(track.id);
  const likes = db.prepare('SELECT likes FROM tracks WHERE id = ?').get(track.id).likes;
  sendJSON(res, 200, { likes }, cabecerasVotante(req, voter));
});

// solo playlist puede descargarse
route('GET', '/api/download/:id', (req, res, params) => {
  const track = db.prepare('SELECT * FROM tracks WHERE id = ?').get(params.id);
  if (!track) return sendJSON(res, 404, { error: 'Pista no encontrada' });
  if (!track.is_playlist) return sendJSON(res, 403, { error: 'Esta pista no está disponible para descarga' });
  if (track.approval_status !== 'approved') return sendJSON(res, 403, { error: 'Esta pista todavía no está disponible' });
  if (!pistaVisible(track)) return sendJSON(res, 403, { error: 'Esta pista ya no está disponible' });
  // se descarga el MP3 de 320 kbps si existe; si no, el preview
  let filePath = path.join(UPLOADS_AUDIO, track.audio_filename);
  const mp3 = infoMaestro(track.mp3_filename);
  if (mp3 && mp3.remoto) {
    res.writeHead(302, { Location: almacen.enlaceFirmado(mp3.remoto, { nombre: `${track.title}.mp3`, segundos: 3600 }), 'Cache-Control': 'no-store' });
    return res.end();
  }
  if (mp3) filePath = mp3.local;
  const ext = path.extname(filePath).toLowerCase();
  enviarArchivo(req, res, filePath, contentTypeForAudio(ext), { 'Content-Disposition': dispositionAdjunto(`${track.title}${ext}`) });
});

route('GET', '/api/stream/:id', (req, res, params, query) => {
  const track = db.prepare('SELECT * FROM tracks WHERE id = ?').get(params.id);
  if (!track) return sendJSON(res, 404, { error: 'Pista no encontrada' });
  const token = query.get('t');
  if (!token || !validateStreamToken(token, track.id)) {
    return sendJSON(res, 403, { error: 'Token inválido o expirado' });
  }
  const ext = path.extname(track.audio_filename).toLowerCase();
  enviarArchivo(req, res, path.join(UPLOADS_AUDIO, track.audio_filename), contentTypeForAudio(ext), {
    'Content-Disposition': 'inline',
    'Cache-Control': 'no-store',
  });
});

route('GET', '/api/cover/:id', async (req, res, params, query) => {
  const track = db.prepare('SELECT cover_filename FROM tracks WHERE id = ?').get(params.id);
  if (!track || !track.cover_filename) return sendJSON(res, 404, { error: 'Sin portada' });
  await servirImagen(req, res, UPLOADS_COVERS, track.cover_filename, query, 7 * 86400);
});

route('GET', '/api/avatar', async (req, res, params, query) => {
  const profile = db.prepare('SELECT avatar_filename FROM profile WHERE id = 1').get();
  if (!profile || !profile.avatar_filename) return sendJSON(res, 404, { error: 'Sin avatar' });
  await servirImagen(req, res, UPLOADS_COVERS, profile.avatar_filename, query, 600);
});


// ---------- Confianza: registro de autoría, actividad, comprobantes y reclamos ----------
function nuevoCodigo(prefijo, id) {
  return `${prefijo}-${String(id).padStart(6, '0')}-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
}

// Anota en el registro del productor algo que el administrador hizo con sus cosas.
// `sinRepetirMin` evita anotar diez veces la misma descarga (el navegador la pide por partes).
function anotar(producerId, accion, detalle = '', trackId = null, sinRepetirMin = 0) {
  if (!producerId) return;
  try {
    if (sinRepetirMin) {
      const igual = db.prepare(`SELECT 1 FROM actividad WHERE producer_id = ? AND accion = ? AND COALESCE(track_id, 0) = ? AND detalle = ?
                                AND created_at > datetime('now', ?)`).get(producerId, accion, trackId || 0, String(detalle || ''), `-${sinRepetirMin} minutes`);
      if (igual) return;
    }
    db.prepare('INSERT INTO actividad (producer_id, accion, detalle, track_id) VALUES (?, ?, ?, ?)')
      .run(producerId, accion, String(detalle || '').slice(0, 500), trackId || null);
  } catch (e) { console.error('Registro de actividad:', e.message); }
}

function archivosParaRegistro(t) {
  const lista = [];
  const vistos = new Set();
  const add = (etiqueta, hash) => { if (hash && !vistos.has(hash)) { vistos.add(hash); lista.push({ etiqueta, hash }); } };
  if (t.is_pack) { add('Archivo del pack', t.stems_hash); add('Demo', t.master_hash); return lista; }
  add('Audio original', t.master_hash);
  add('MP3 de entrega', t.mp3_hash);
  add('WAV', t.wav_hash);
  add('STEMS', t.stems_hash);
  return lista;
}

// Registro de autoría de un beat o pack de productor (una vez; luego no cambia ni se borra)
function registrarObra(trackId) {
  const t = db.prepare('SELECT t.*, p.name as producer_name FROM tracks t JOIN producers p ON p.id = t.producer_id WHERE t.id = ?').get(trackId);
  if (!t) return null;
  const ya = db.prepare('SELECT * FROM registros WHERE track_id = ?').get(t.id);
  if (ya) return ya;
  db.prepare(`INSERT INTO registros (codigo, track_id, producer_id, producer_name, titulo, tipo, archivos_json, declarado_at, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(nuevoCodigo('REG', t.id), t.id, t.producer_id, t.producer_name, t.title, t.is_pack ? 'pack' : 'beat',
      JSON.stringify(archivosParaRegistro(t)), t.authorship_declared_at || '', t.created_at || new Date().toISOString().slice(0, 19).replace('T', ' '));
  return db.prepare('SELECT * FROM registros WHERE track_id = ?').get(t.id);
}
// los beats y packs subidos antes de existir el registro también quedan registrados
try {
  for (const t of db.prepare('SELECT id FROM tracks WHERE producer_id IS NOT NULL AND id NOT IN (SELECT track_id FROM registros WHERE track_id IS NOT NULL)').all()) registrarObra(t.id);
} catch (e) { console.error('Registros de autoría:', e.message); }

// agrega a un registro la huella que se calculó después (solo se agrega, nunca se cambia)
function agregarHuellaRegistro(trackId, etiqueta, hash) {
  const r = db.prepare('SELECT * FROM registros WHERE track_id = ?').get(trackId);
  if (!r || !hash) return;
  if (registroPublico(r).archivos.some(a => a.hash === hash)) return;
  db.prepare('INSERT INTO registro_huellas (codigo, etiqueta, hash) VALUES (?, ?, ?)').run(r.codigo, etiqueta, hash);
}

function registroPublico(r) {
  let archivos = [];
  try { archivos = JSON.parse(r.archivos_json || '[]'); } catch { archivos = []; }
  for (const h of db.prepare('SELECT etiqueta, hash FROM registro_huellas WHERE codigo = ? ORDER BY id').all(r.codigo)) archivos.push({ etiqueta: h.etiqueta, hash: h.hash });
  return {
    codigo: r.codigo, titulo: r.titulo, tipo: r.tipo, productor: r.producer_name,
    fecha: r.created_at, declarado: r.declarado_at || '', archivos,
  };
}

route('GET', '/api/producer/registros', (req, res) => {
  const producer = getAuthedProducer(req);
  if (!producer) return sendJSON(res, 401, { error: 'No autorizado' });
  const filas = db.prepare(`SELECT r.*, (SELECT COUNT(*) FROM tracks t WHERE t.id = r.track_id) as sigue
                            FROM registros r WHERE r.producer_id = ? ORDER BY r.id DESC`).all(producer.id);
  sendJSON(res, 200, { registros: filas.map(r => ({ ...registroPublico(r), trackId: r.track_id, sigue: Boolean(r.sigue) })) });
});

route('GET', '/api/producer/registros/:codigo/pdf', (req, res, params) => {
  const producer = getAuthedProducer(req);
  if (!producer) return sendJSON(res, 401, { error: 'No autorizado' });
  const r = db.prepare('SELECT * FROM registros WHERE codigo = ? AND producer_id = ?').get(String(params.codigo || '').toUpperCase(), producer.id);
  if (!r) return sendJSON(res, 404, { error: 'Registro no encontrado' });
  const perfil = db.prepare('SELECT artist_name FROM profile WHERE id = 1').get();
  const d = registroPublico(r);
  const pdf = buildRegistroPdf({ ...d, verifyUrl: `${baseUrlFrom(req)}/verify/${r.codigo}`, platformName: (perfil && perfil.artist_name) || 'Zona Beats' });
  res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': dispositionAdjunto(`Registro ${r.codigo}.pdf`), 'Content-Length': pdf.length, 'Cache-Control': 'private, no-store' });
  res.end(pdf);
});

// verificación pública de un registro de autoría
route('GET', '/api/registro/:codigo', (req, res, params) => {
  if (!rateLimit(req, 'registro', 240, 60 * 1000)) return sendJSON(res, 429, { error: 'Demasiadas consultas. Espera un minuto.' });
  const r = db.prepare('SELECT * FROM registros WHERE codigo = ?').get(String(params.codigo || '').toUpperCase());
  if (!r) return sendJSON(res, 404, { error: 'No existe un registro con ese código' });
  sendJSON(res, 200, registroPublico(r));
});

route('GET', '/api/producer/actividad', (req, res) => {
  const producer = getAuthedProducer(req);
  if (!producer) return sendJSON(res, 401, { error: 'No autorizado' });
  const filas = db.prepare('SELECT id, accion, detalle, track_id, created_at FROM actividad WHERE producer_id = ? ORDER BY id DESC LIMIT 1000').all(producer.id);
  sendJSON(res, 200, { actividad: filas });
});

// --- pedidos: comprobante, plazo y reclamo
function confianzaConfig() {
  const c = db.prepare('SELECT titular_nombre, titular_figura, orden_horas FROM platform_config WHERE id = 1').get() || {};
  return { titular: c.titular_nombre || '', figura: c.titular_figura || '', horas: Math.max(1, Number(c.orden_horas) || 24) };
}
function fechaUtc(f) {
  const t = String(f || '');
  return new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(t) ? t : t.replace(' ', 'T') + 'Z');
}
function limiteAprobacion(order) {
  return new Date(fechaUtc(order.created_at).getTime() + confianzaConfig().horas * 3600000);
}
function normalizarRef(v) { return String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); }
// Otros pedidos con el mismo número de transacción o la misma imagen de comprobante
function pagosRepetidos(order) {
  const lista = [];
  const ref = normalizarRef(order.transaction_ref);
  if (ref.length >= 4) {
    for (const o of db.prepare("SELECT id, control_code, buyer_name, status, created_at, transaction_ref FROM orders WHERE id != ? AND transaction_ref != ''").all(order.id)) {
      if (normalizarRef(o.transaction_ref) === ref) lista.push({ id: o.id, codigo: o.control_code, comprador: o.buyer_name, estado: o.status, fecha: o.created_at, motivo: 'mismo número de transacción' });
    }
  }
  if (order.receipt_hash) {
    for (const o of db.prepare('SELECT id, control_code, buyer_name, status, created_at FROM orders WHERE id != ? AND receipt_hash = ?').all(order.id, order.receipt_hash)) {
      const ya = lista.find(x => x.id === o.id);
      if (ya) ya.motivo += ' y misma imagen'; else lista.push({ id: o.id, codigo: o.control_code, comprador: o.buyer_name, estado: o.status, fecha: o.created_at, motivo: 'misma imagen de comprobante' });
    }
  }
  return lista;
}
function codigoPedido(order) {
  if (order.control_code) return order.control_code;
  const codigo = nuevoCodigo('PED', order.id);
  db.prepare('UPDATE orders SET control_code = ? WHERE id = ?').run(codigo, order.id);
  return codigo;
}
const ESTADO_PEDIDO = { pending: 'pago enviado, pendiente de verificación', approved: 'aprobado (licencia emitida)', rejected: 'rechazado' };

route('GET', '/api/purchase/:token/comprobante', (req, res, params) => {
  if (!rateLimit(req, 'purchase', 400, 60 * 1000)) return sendJSON(res, 429, { error: 'Demasiadas consultas. Espera un minuto.' });
  const order = findOrderByBuyerToken(params.token);
  if (!order) return sendJSON(res, 404, { error: 'No encontramos esta compra.' });
  const perfil = db.prepare('SELECT artist_name FROM profile WHERE id = 1').get();
  const cfg = confianzaConfig();
  const codigo = codigoPedido(order);
  const pdf = buildPedidoPdf({
    codigo, titulo: order.track_title, esPack: order.license_type === 'pack',
    licencia: etiquetaLicencia(order.license_type, order.terms_v), precio: order.price_label,
    comprador: order.buyer_name, fecha: order.created_at, estado: ESTADO_PEDIDO[order.status] || order.status,
    horas: cfg.horas, titular: cfg.titular, figura: cfg.figura, contacto: telefonoAdmin(),
    verifyUrl: `${baseUrlFrom(req)}/verify/${codigo}`, platformName: (perfil && perfil.artist_name) || 'Zona Beats',
  });
  res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': dispositionAdjunto(`Pedido ${codigo}.pdf`), 'Content-Length': pdf.length, 'Cache-Control': 'private, no-store' });
  res.end(pdf);
});

// verificación pública de un pedido (sin datos personales del comprador)
route('GET', '/api/pedido/:codigo', (req, res, params) => {
  if (!rateLimit(req, 'license', 240, 60 * 1000)) return sendJSON(res, 429, { error: 'Demasiadas consultas. Espera un minuto.' });
  const o = db.prepare('SELECT * FROM orders WHERE control_code = ?').get(String(params.codigo || '').toUpperCase());
  if (!o) return sendJSON(res, 404, { error: 'No existe un pedido con ese código' });
  sendJSON(res, 200, {
    codigo: o.control_code, titulo: o.track_title, licencia: etiquetaLicencia(o.license_type, o.terms_v),
    precio: o.price_label, fecha: o.created_at, estado: o.status, estadoTexto: ESTADO_PEDIDO[o.status] || o.status,
    certificateId: o.status === 'approved' ? o.certificate_id : null,
  });
});

route('POST', '/api/purchase/:token/reclamo', async (req, res, params) => {
  if (!rateLimit(req, 'reclamo', 10, 60 * 60 * 1000)) return sendJSON(res, 429, { error: 'Ya enviaste varios reclamos. Espera un rato.' });
  const order = findOrderByBuyerToken(params.token);
  if (!order) return sendJSON(res, 404, { error: 'No encontramos esta compra.' });
  let d;
  try { d = jsonObjeto((await readBody(req, 4096)).toString('utf8') || '{}'); } catch { return sendJSON(res, 400, { error: 'Solicitud inválida' }); }
  const texto = limpiarTexto(d.texto, 600);
  if (texto.length < 5) return sendJSON(res, 400, { error: 'Cuéntale al vendedor qué pasó.' });
  if (order.status === 'approved') return sendJSON(res, 409, { error: 'Esta compra ya fue aprobada.' });
  if (order.status === 'pending' && Date.now() < limiteAprobacion(order).getTime()) {
    return sendJSON(res, 409, { error: 'El vendedor todavía está dentro del plazo para aprobar tu compra.' });
  }
  db.prepare("UPDATE orders SET reclamo_at = datetime('now'), reclamo_texto = ?, reclamo_atendido = 0 WHERE id = ?").run(texto, order.id);
  sendJSON(res, 200, { ok: true, adminPhone: telefonoAdmin(), codigo: codigoPedido(order) });
});

route('POST', '/api/admin/orders/:id/reclamo-atendido', (req, res, params) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const r = db.prepare("UPDATE orders SET reclamo_atendido = 1 WHERE id = ? AND reclamo_at != ''").run(Number(params.id));
  if (!r.changes) return sendJSON(res, 404, { error: 'Ese pedido no tiene reclamo' });
  sendJSON(res, 200, { ok: true });
});

// --- datos públicos de la tienda: quién vende y cifras reales
function minutosAprobacion() {
  const filas = db.prepare("SELECT created_at, approved_at FROM orders WHERE status = 'approved' AND COALESCE(pago_metodo, '') != 'gratis' AND approved_at != '' AND approved_at IS NOT NULL AND created_at > datetime('now', '-90 days')").all();
  const mins = filas.map(o => (fechaUtc(o.approved_at) - fechaUtc(o.created_at)) / 60000).filter(m => Number.isFinite(m) && m >= 0).sort((a, b) => a - b);
  if (!mins.length) return null;
  const mitad = Math.floor(mins.length / 2);
  return { mediana: Math.round(mins.length % 2 ? mins[mitad] : (mins[mitad - 1] + mins[mitad]) / 2), muestras: mins.length };
}

route('GET', '/api/confianza', (req, res) => {
  const cfg = confianzaConfig();
  const entregadas = db.prepare("SELECT COUNT(*) as c FROM orders WHERE status = 'approved' AND COALESCE(pago_metodo, '') != 'gratis'").get().c;
  const productores = db.prepare('SELECT COUNT(*) as c FROM producers WHERE approved = 1 AND active = 1').get().c;
  const primera = db.prepare("SELECT MIN(created_at) as f FROM orders WHERE status = 'approved'").get().f || '';
  sendJSON(res, 200, {
    titular: cfg.titular, figura: cfg.figura, contacto: telefonoAdmin(), horasAprobacion: cfg.horas,
    cifras: { entregadas, productores, aprobacion: minutosAprobacion(), desde: primera },
  });
});

route('GET', '/api/admin/confianza', (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  sendJSON(res, 200, confianzaConfig());
});
route('POST', '/api/admin/confianza', async (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  let d;
  try { d = jsonObjeto((await readBody(req, 4096)).toString('utf8') || '{}'); } catch { return sendJSON(res, 400, { error: 'Solicitud inválida' }); }
  const horas = Math.round(Number(d.horas));
  if (!Number.isFinite(horas) || horas < 1 || horas > 720) return sendJSON(res, 400, { error: 'El plazo para aprobar va de 1 a 720 horas.' });
  db.prepare('UPDATE platform_config SET titular_nombre = ?, titular_figura = ?, orden_horas = ? WHERE id = 1')
    .run(limpiarTexto(d.titular, 120), limpiarTexto(d.figura, 200), horas);
  sendJSON(res, 200, { ok: true, ...confianzaConfig() });
});

// --- comprobante del pago que el administrador le hace al productor
function guardarImagenDataUrl(dataUrl, prefijo) {
  const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
  if (!m) return null;
  const buf = Buffer.from(m[2], 'base64');
  if (!buf.length || buf.length > MAX_RECEIPT_BYTES) return null;
  const firmas = { jpeg: [0xff, 0xd8], png: [0x89, 0x50], webp: [0x52, 0x49] };
  if (!firmas[m[1]].every((b, i) => buf[i] === b)) return null;
  const nombre = `${prefijo}${crypto.randomUUID()}.${m[1] === 'jpeg' ? 'jpg' : m[1]}`;
  fs.writeFileSync(path.join(UPLOADS_RECEIPTS, nombre), buf);
  return nombre;
}
function enviarComprobantePago(req, res, w) {
  if (!w || !w.proof_filename) return sendJSON(res, 404, { error: 'Este pago no tiene comprobante' });
  const ext = path.extname(w.proof_filename).toLowerCase();
  enviarArchivo(req, res, path.join(UPLOADS_RECEIPTS, path.basename(w.proof_filename)), contentTypeForImage(ext), { 'Cache-Control': 'private, no-store' });
}
route('GET', '/api/producer/withdrawals/:id/comprobante', (req, res, params) => {
  const producer = getAuthedProducer(req);
  if (!producer) return sendJSON(res, 401, { error: 'No autorizado' });
  enviarComprobantePago(req, res, db.prepare('SELECT * FROM producer_withdrawals WHERE id = ? AND producer_id = ?').get(params.id, producer.id));
});
route('GET', '/api/admin/withdrawals/:id/comprobante', (req, res, params) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  enviarComprobantePago(req, res, db.prepare('SELECT * FROM producer_withdrawals WHERE id = ?').get(params.id));
});

route('POST', '/api/admin/login', async (req, res) => {
  if (EN_PRODUCCION && PASSWORD_DE_EJEMPLO) {
    return sendJSON(res, 503, { error: 'Panel bloqueado: falta configurar la contraseña de administrador.' });
  }
  const clave = 'admin-login-fallo|' + clientIp(req);
  if (limiteAlcanzado(clave, 10)) {
    return sendJSON(res, 429, { error: 'Demasiados intentos fallidos. Espera 15 minutos.' });
  }
  try {
    const body = await readBody(req, 1024 * 10);
    const { password } = jsonObjeto(body.toString('utf8'));
    const a = Buffer.from(String(password || ''));
    const b = Buffer.from(ADMIN_PASSWORD);
    const ok = a.length === b.length && crypto.timingSafeEqual(a, b);
    if (!ok) {
      sumarIntento(clave, 15 * 60 * 1000);
      return sendJSON(res, 401, { error: 'Contraseña incorrecta' });
    }
    limpiarIntentos(clave);
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Set-Cookie': cookieSegura(req, 'admin_session', signSession(), 43200),
    });
    res.end(JSON.stringify({ ok: true }));
  } catch (e) {
    sendJSON(res, 400, { error: 'Solicitud inválida' });
  }
});

route('POST', '/api/admin/logout', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'application/json',
    'Set-Cookie': cookieSegura(req, 'admin_session', '', 0),
  });
  res.end(JSON.stringify({ ok: true }));
});

route('GET', '/api/admin/check', (req, res) => {
  sendJSON(res, 200, { authenticated: isAdminAuthed(req) });
});

route('POST', '/api/producer/login', async (req, res) => {
  const claveIp = 'plogin-ip|' + clientIp(req);
  if (limiteAlcanzado(claveIp, 60)) {
    return sendJSON(res, 429, { error: 'Demasiados intentos fallidos desde esta conexión. Espera 15 minutos.' });
  }
  try {
    const body = await readBody(req, 1024 * 10);
    const { email, password } = jsonObjeto(body.toString('utf8'));
    const correo = String(email || '').trim().toLowerCase().slice(0, 120);
    const claveCorreo = 'plogin-mail|' + correo;
    if (limiteAlcanzado(claveCorreo, 8)) {
      return sendJSON(res, 429, { error: 'Demasiados intentos. Espera 15 minutos.' });
    }
    const producer = db.prepare('SELECT * FROM producers WHERE email = ?').get(correo);
    let valid = false;
    if (producer) {
      try { valid = producerAuth.verifyPassword(String(password || ''), producer.password_hash, producer.password_salt); } catch { valid = false; }
    }
    if (!valid) {
      sumarIntento(claveIp, 15 * 60 * 1000);
      sumarIntento(claveCorreo, 15 * 60 * 1000);
      return sendJSON(res, 401, { error: 'Correo o contraseña incorrectos' });
    }
    limpiarIntentos(claveCorreo);
    if (!producer.approved) {
      return sendJSON(res, 403, { error: 'Tu cuenta todavía está esperando la aprobación del administrador.' });
    }
    if (!producer.active && producer.disabled_reason !== 'plan_vencido') {
      const cfgTel = db.prepare('SELECT admin_phone FROM platform_config WHERE id = 1').get();
      const pinfo = db.prepare('SELECT contact_phone FROM payment_info WHERE id = 1').get();
      const tel = (cfgTel && cfgTel.admin_phone) || (pinfo && pinfo.contact_phone) || '';
      return sendJSON(res, 403, {
        error: 'Su cuenta ha sido desactivada. Contacte con el administrador.',
        desactivada: true,
        adminPhone: tel,
      });
    }
    const token = producerAuth.createProducerSession(producer.id);
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Set-Cookie': cookieSegura(req, 'producer_session', token, 604800),
    });
    res.end(JSON.stringify({ ok: true, name: producer.name }));
  } catch {
    sendJSON(res, 400, { error: 'Solicitud inválida' });
  }
});

route('POST', '/api/producer/logout', (req, res) => {
  const token = getCookie(req, 'producer_session');
  producerAuth.destroyProducerSession(token);
  res.writeHead(200, {
    'Content-Type': 'application/json',
    'Set-Cookie': cookieSegura(req, 'producer_session', '', 0),
  });
  res.end(JSON.stringify({ ok: true }));
});

route('GET', '/api/producer/check', (req, res) => {
  const producer = getAuthedProducer(req);
  if (!producer) return sendJSON(res, 200, { authenticated: false, name: null, exclusiveEnabled: false });
  const row = db.prepare('SELECT exclusive_enabled FROM producers WHERE id = ?').get(producer.id);
  sendJSON(res, 200, {
    authenticated: true,
    name: producer.name,
    exclusiveEnabled: Boolean(row && row.exclusive_enabled),
  });
});

route('GET', '/api/producer/tracks', (req, res) => {
  const producer = getAuthedProducer(req);
  if (!producer) return sendJSON(res, 401, { error: 'No autorizado' });
  const fullP = producerFull(producer.id);
  const tracks = db.prepare('SELECT * FROM tracks WHERE producer_id = ? AND is_pack = 0 ORDER BY created_at DESC').all(producer.id).map(t => ({
    id: t.id, title: t.title, genre: t.genre, description: t.description, artist_credit: t.artist_credit,
    cover_filename: t.cover_filename, plays: t.plays, likes: t.likes, price_label: t.price_label, price_cup: t.price_cup,
    is_playlist: t.is_playlist, is_exclusive: t.is_exclusive, sold: t.sold, approval_status: t.approval_status,
    rejection_reason: t.rejection_reason, created_at: t.created_at, duration_seconds: t.duration_seconds,
    onda: t.onda && t.onda !== '-' ? t.onda : '',
    licenses: getTrackLicenses(t.id),
    archivos: archivosDePista(t),
    ventas: db.prepare("SELECT COUNT(*) as c FROM orders WHERE track_id = ? AND status = 'approved' AND COALESCE(pago_metodo, '') != 'gratis'").get(t.id).c,
    registro: (db.prepare('SELECT codigo FROM registros WHERE track_id = ?').get(t.id) || {}).codigo || '',
    originalidad: originalidadPublica(t.id, false),
    rating: resumenResenas('track_id', t.id),
    monet: monetDePista(t, fullP),
    basicaVendida: basicaUnicaVendida(t.id),
    muestraInicio: Number(t.muestra_inicio) >= 0 ? Number(t.muestra_inicio) : null,
    pausaFree: t.pausa_free || '',
  }));
  sendJSON(res, 200, { tracks });
});

// El productor corrige su beat: título, género, descripción y precios.
// Si estaba rechazado, al corregirlo vuelve a revisión.
route('POST', '/api/producer/tracks/:id', async (req, res, params) => {
  const producer = getAuthedProducer(req);
  if (!producer) return sendJSON(res, 401, { error: 'No autorizado' });
  const track = db.prepare('SELECT * FROM tracks WHERE id = ? AND producer_id = ?').get(params.id, producer.id);
  if (!track) return sendJSON(res, 404, { error: 'Beat no encontrado' });
  if (track.is_pack) return sendJSON(res, 400, { error: 'Los Sample Packs se editan desde la pestaña Sample Packs.' });
  if (track.sold) return sendJSON(res, 409, { error: 'Este beat ya se vendió con licencia única y no se puede editar.' });
  let d;
  try { d = jsonObjeto((await readBody(req, 16 * 1024)).toString('utf8')); }
  catch { return sendJSON(res, 400, { error: 'Solicitud inválida' }); }
  const full = producerFull(producer.id);
  const titulo = limpiarTexto(d.title, 120);
  if (!titulo) return sendJSON(res, 400, { error: 'El título no puede quedar vacío' });
  let avisosPrecio = [];

  if (!track.is_playlist) {
    const precios = parseLicensePrices(d);
    const permitidas = licenciasPermitidas(full);
    const noPermitidas = LICENSE_TYPES.filter(t => precios[t] > 0 && !permitidas.includes(t));
    if (noPermitidas.length) {
      return sendJSON(res, 403, { error: `Tu plan ${getPlan(full).label} no permite vender: ${noPermitidas.map(t => LICENSE_LABELS[t] || t).join(', ')}.` });
    }
    const validacion = validateLicenseCombination(precios);
    if (!validacion.ok) return sendJSON(res, 400, { error: validacion.error });
    const rg = revisarRangos(precios, planClave(full));
    if (rg.error) return sendJSON(res, 400, { error: rg.error });
    avisosPrecio = rg.avisos;
    if (precios.basic > 0 && basicaUnicaVendida(track.id)) return sendJSON(res, 409, { error: 'La Básica monetizable de este beat ya se vendió (es venta única). Puedes seguir vendiendo la práctica.' });
    const falta = faltanArchivosPara(precios, archivosDePista(track));
    if (falta) return sendJSON(res, 400, { error: falta + ' Súbelo de nuevo como un beat nuevo con todos los archivos.' });
    if (validacion.isExclusive) {
      const vendidas = db.prepare("SELECT COUNT(*) as c FROM orders WHERE track_id = ? AND status = 'approved'").get(track.id).c;
      if (vendidas > 0) return sendJSON(res, 409, { error: 'No puedes volver exclusivo un beat que ya vendió licencias normales.' });
    }
    aplicarPrecios(track.id, precios, validacion);
  }
  // un beat pausado por las reglas nuevas del Free vuelve solo al subir su WAV sin tag
  const volverARevision = track.approval_status === 'rejected' && !track.pausa_free;
  // Free: el productor puede cambiar desde qué segundo suena la muestra de 1 minuto
  let muestraCambio = false;
  if (getPlan(full).muestraSegundos && !track.is_playlist && d.muestraInicio !== undefined && d.muestraInicio !== null && d.muestraInicio !== '') {
    const nuevo = Math.max(0, Math.round(Number(d.muestraInicio) || 0));
    if (nuevo !== Number(track.muestra_inicio)) {
      try { await regenerarMuestra(track.id, nuevo); muestraCambio = true; }
      catch (e) { console.error('Muestra:', e.message); return sendJSON(res, 500, { error: 'No se pudo rehacer la muestra de 1 minuto.' }); }
    }
  }
  db.prepare(`UPDATE tracks SET title = ?, genre = ?, description = ?, artist_credit = ?,
              approval_status = CASE WHEN ? THEN 'pending' ELSE approval_status END,
              rejection_reason = CASE WHEN ? THEN '' ELSE rejection_reason END WHERE id = ?`)
    .run(titulo, limpiarTexto(d.genre, 60), limpiarTexto(d.description, 1000), track.is_playlist ? limpiarTexto(d.artistCredit, 120) : '',
      volverARevision ? 1 : 0, volverARevision ? 1 : 0, track.id);
  sendJSON(res, 200, { ok: true, reenviado: volverARevision, avisos: avisosPrecio, muestraCambio });
});

route('DELETE', '/api/producer/tracks/:id', (req, res, params) => {
  const producer = getAuthedProducer(req);
  if (!producer) return sendJSON(res, 401, { error: 'No autorizado' });
  const track = db.prepare('SELECT * FROM tracks WHERE id = ? AND producer_id = ?').get(params.id, producer.id);
  if (!track) return sendJSON(res, 404, { error: 'Beat no encontrado' });

  const soldCount = db.prepare("SELECT COUNT(*) as c FROM orders WHERE track_id = ? AND status = 'approved' AND COALESCE(pago_metodo, '') != 'gratis'").get(params.id).c;
  if (track.sold || soldCount > 0) {
    return sendJSON(res, 409, { error: 'No puedes eliminar un beat que ya tiene ventas aprobadas' });
  }
  const pendientes = db.prepare("SELECT COUNT(*) as c FROM orders WHERE track_id = ? AND status = 'pending'").get(params.id).c;
  if (pendientes > 0) {
    return sendJSON(res, 409, { error: 'Este beat tiene una compra pendiente de confirmar.' });
  }

  borrarArchivosTrack(track);
  db.prepare('DELETE FROM track_licenses WHERE track_id = ?').run(params.id);
  db.prepare('DELETE FROM tracks WHERE id = ?').run(params.id);
  sendJSON(res, 200, { ok: true });
});

route('GET', '/api/producer/earnings', (req, res) => {
  const producer = getAuthedProducer(req);
  if (!producer) return sendJSON(res, 401, { error: 'No autorizado' });

  const orders = db.prepare(`
    SELECT o.*, t.title as current_title FROM orders o
    LEFT JOIN tracks t ON t.id = o.track_id
    WHERE o.producer_id = ? AND COALESCE(o.pago_metodo, '') != 'gratis' ORDER BY o.created_at DESC
  `).all(producer.id);

  const approved = orders.filter(o => o.status === 'approved');
  const totalSalesCup = approved.reduce((sum, o) => sum + (o.price_cup_at_sale || 0), 0);
  const totalEarningsCup = approved.reduce((sum, o) => sum + (o.producer_earning_cup || 0), 0);

  acreditarBonos(producer.id);
  const saldo = saldoDisponible(producer.id);
  const paidCup = redondear(
    db.prepare("SELECT COALESCE(SUM(amount_cup),0) as t FROM producer_withdrawals WHERE producer_id = ? AND status = 'paid'").get(producer.id).t +
    approved.filter(o => o.producer_paid && !o.withdrawal_id).reduce((s, o) => s + (o.producer_earning_cup || 0), 0));
  const enRetiro = retiroPendiente(producer.id);

  sendJSON(res, 200, {
    summary: {
      totalSales: approved.length,
      totalSalesCup,
      totalEarningsCup,
      availableCup: saldo.total,
      bonusCup: saldo.totalBonos,
      inWithdrawalCup: enRetiro ? enRetiro.amount_cup : 0,
      paidCup,
      billeteras: saldo.billeteras.map(b => ({ code: b.code, label: b.label, unidades: b.unidades, cupEquivalente: b.cupEquivalente })),
    },
    orders: orders.map(o => ({ ...o, buyer_phone: undefined, buyer_token: undefined, receipt_filename: undefined, wallet_label: etiquetaMoneda(o.wallet_currency || 'CUP') })),
  });
});

function borrarArchivosTrack(t) {
  borrarMiniaturas(t.cover_filename);
  if (t.stems_remote) almacen.borrar(t.stems_remote);
  // si el pack se borra antes de terminar su huella, primero se calcula (para el registro del productor) y después se borra
  let stemsLocal = t.stems_filename;
  if (t.stems_filename && !t.stems_hash && t.producer_id && fs.existsSync(path.join(UPLOADS_MASTERS, t.stems_filename))) {
    const ruta = path.join(UPLOADS_MASTERS, t.stems_filename);
    stemsLocal = '';
    colaArchivos = colaArchivos
      .then(() => hashArchivo(ruta))
      .then((h) => agregarHuellaRegistro(t.id, t.is_pack ? 'Archivo del pack' : 'STEMS', h))
      .catch((e) => console.error('Huella antes de borrar:', e.message))
      .then(() => { try { fs.unlinkSync(ruta); } catch { /* nada */ } });
  }
  const pares = [[UPLOADS_AUDIO, t.audio_filename], [UPLOADS_COVERS, t.cover_filename], [UPLOADS_MASTERS, stemsLocal]];
  for (const [dir, file] of pares) {
    if (!file) continue;
    try { const fp = path.join(dir, file); if (fs.existsSync(fp)) fs.unlinkSync(fp); } catch { /* ya no existe */ }
  }
  // los maestros pueden estar en el volumen o en el bucket (las copias de las compras ya hechas no se tocan)
  for (const f of new Set([t.master_filename, t.wav_filename, t.mp3_filename, t.mon_mp3_filename, t.tagwav_filename, t.demo_filename, t.demo_wav_filename])) borrarMaestro(f);
}

// Lee la calidad (kbps) de un MP3 sin librerías: primer frame + cabecera Xing si es VBR.
// buf empieza donde empieza el audio (después de la etiqueta ID3); totalBytes es el tamaño del audio.
function mp3Kbps(buf, totalBytes) {
  try {
    const BR = {
      '1-1': [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
      '2-1': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
    };
    const SR = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };
    const limite = buf.length - 4;
    for (let i = 0; i < limite; i++) {
      if (buf[i] !== 0xff || (buf[i + 1] & 0xe0) !== 0xe0) continue;
      const version = (buf[i + 1] >> 3) & 3; // 3 = MPEG1, 2 = MPEG2, 0 = MPEG2.5
      const layer = (buf[i + 1] >> 1) & 3;   // 1 = Layer III
      const brIdx = (buf[i + 2] >> 4) & 15;
      const srIdx = (buf[i + 2] >> 2) & 3;
      if (version === 1 || layer !== 1 || brIdx === 0 || brIdx === 15 || srIdx === 3) continue;
      const tabla = version === 3 ? BR['1-1'] : BR['2-1'];
      const kbps = tabla[brIdx];
      const sampleRate = SR[version][srIdx];
      const mono = ((buf[i + 3] >> 6) & 3) === 3;
      const sideInfo = version === 3 ? (mono ? 17 : 32) : (mono ? 9 : 17);
      const x = i + 4 + sideInfo;
      if (x + 12 <= buf.length && buf.toString('latin1', x, x + 4) === 'Xing') {
        const flags = buf.readUInt32BE(x + 4);
        if (flags & 1) {
          const frames = buf.readUInt32BE(x + 8);
          const muestras = version === 3 ? 1152 : 576;
          const segundos = frames * muestras / sampleRate;
          if (segundos > 0) return Math.round((totalBytes * 8) / segundos / 1000);
        }
      }
      return kbps;
    }
  } catch { /* no se pudo leer: se deja pasar */ }
  return 0;
}

function mp3KbpsArchivo(filePath, size) {
  try {
    let inicio = 0;
    const cab = leerTrozo(filePath, 0, 10);
    if (cab.length === 10 && cab.toString('latin1', 0, 3) === 'ID3') {
      inicio = 10 + (((cab[6] & 0x7f) << 21) | ((cab[7] & 0x7f) << 14) | ((cab[8] & 0x7f) << 7) | (cab[9] & 0x7f));
    }
    return mp3Kbps(leerTrozo(filePath, inicio, 128 * 1024), Math.max(0, size - inicio));
  } catch { return 0; }
}

// Crea una pista a partir de archivos ya subidos por partes. Valida TODO antes de tocar los archivos,
// así si falta algo (por ejemplo el WAV) la persona corrige y reenvía sin volver a subir el resto.
const formatoMinutos = (s) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')} min`;
// El contenido manda, no la extensión: el MP3 tiene que ser MP3 de verdad y el WAV un WAV,
// y los dos campos no pueden traer el mismo archivo.
async function revisarArchivosDistintos(audio, wav, esPlaylist) {
  if (!esPlaylist) {
    const fa = await formatoAudio(audio.path);
    if (fa !== null && !/(^|,)mp3(,|$)/.test(fa)) {
      throw { status: 400, error: fa === '' ? 'No pudimos leer el audio principal. Expórtalo de nuevo en MP3 de 320 kbps.'
        : /wav/.test(fa) ? 'El audio principal es un WAV con nombre de MP3. Arriba va el MP3 de 320 kbps; el WAV va en su propio campo.'
        : 'El audio principal no es un MP3 de verdad. Expórtalo en MP3 de 320 kbps.' };
    }
  }
  if (wav) {
    const fw = await formatoAudio(wav.path);
    if (fw !== null && !/(^|,)wav(,|$)/.test(fw)) {
      throw { status: 400, error: fw === '' ? 'No pudimos leer el WAV. Expórtalo de nuevo en WAV.' : 'El archivo del campo WAV no es un WAV de verdad (parece ' + fw.split(',')[0].toUpperCase() + '). Sube el WAV original.' };
    }
    if (wav.size === audio.size && await hashArchivo(wav.path) === await hashArchivo(audio.path)) {
      throw { status: 400, error: 'Subiste el mismo archivo en los dos campos. Arriba va el MP3 de 320 kbps y abajo el WAV.' };
    }
  }
}

async function crearPistaDesdeSubidas(d, owner, opts = {}) {
  const titulo = limpiarTexto(d.title, 120);
  if (!titulo) throw { status: 400, error: 'Ponle título al beat' };
  const genero = limpiarTexto(d.genre, 60);
  const descripcion = limpiarTexto(d.description, 1000);
  const credito = limpiarTexto(d.artistCredit, 120);
  const esPlaylist = d.isPlaylist === true || d.isPlaylist === 1 || d.isPlaylist === '1' || d.isPlaylist === 'true';
  if (esPlaylist && opts.allowPlaylist === false) throw { status: 403, error: 'La Playlist es solo del plan Studio.' };

  const precios = esPlaylist ? { practice: 0, basic: 0, premium: 0, unlimited: 0, exclusive: 0 } : parseLicensePrices(d);
  let validacion = { ok: true, offered: [], isExclusive: false };
  if (!esPlaylist) {
    if (opts.allowedLicenses) {
      const noPermitidas = LICENSE_TYPES.filter(t => precios[t] > 0 && !opts.allowedLicenses.includes(t));
      if (noPermitidas.length) {
        throw { status: 403, error: `Tu plan ${opts.planLabel} no permite vender: ${noPermitidas.map(t => LICENSE_LABELS[t] || t).join(', ')}.` };
      }
    }
    validacion = validateLicenseCombination(precios);
    if (!validacion.ok) throw { status: 400, error: validacion.error };
    if (opts.planKey) {
      const rg = revisarRangos(precios, opts.planKey);
      if (rg.error) throw { status: 400, error: rg.error };
      validacion.avisos = rg.avisos;
    }
  }

  const audio = tomarSubida(d.audioUploadId, owner, 'audio');
  if (!audio) throw { status: 400, error: 'Falta el archivo de audio' };
  const cover = tomarSubida(d.coverUploadId, owner, 'cover');
  if (!cover) throw { status: 400, error: 'La portada es obligatoria. Sube una imagen cuadrada de 3000x3000 px.' };
  const wav = esPlaylist ? null : tomarSubida(d.wavUploadId, owner, 'wav');
  const stems = esPlaylist ? null : tomarSubida(d.stemsUploadId, owner, 'stems');

  if (opts.audioExt && !opts.audioExt.includes(audio.ext)) {
    throw { status: 403, error: opts.audioExt.length === 1
      ? `Tu plan ${opts.planLabel} solo permite subir audio en MP3 (320 kbps).`
      : `Tu plan ${opts.planLabel} permite subir el audio en MP3 (320 kbps) o WAV.` };
  }
  if (wav && opts.allowWav === false) throw { status: 403, error: `Tu plan ${opts.planLabel} no incluye entrega en WAV. Sube al plan Pro o Studio.` };
  // un beat a la venta lleva el MP3 arriba y el WAV en su propio campo (obligatorio): nunca el mismo archivo dos veces
  if (!esPlaylist && audio.ext !== '.mp3') throw { status: 400, error: 'El audio principal va en MP3 (320 kbps). El WAV se sube en su propio campo, abajo.' };
  await revisarArchivosDistintos(audio, wav, esPlaylist);
  if (stems && opts.allowStems === false) throw { status: 403, error: `Tu plan ${opts.planLabel} no incluye STEMS. Solo el plan Studio permite subir STEMS.` };

  const hayWav = Boolean(wav);
  if (!esPlaylist) {
    if (precios.basic > 0 && !hayWav) throw { status: 400, error: 'La Básica monetizable entrega el WAV y el MP3 sin tag: sube el archivo WAV (es obligatorio).' };
    if (precios.premium > 0 && !hayWav) throw { status: 400, error: 'Pusiste precio a la licencia Premium: sube el archivo WAV (es obligatorio).' };
    if ((precios.unlimited > 0 || precios.exclusive > 0) && (!hayWav || !stems)) {
      throw { status: 400, error: 'Pusiste precio a la licencia Ilimitada o Exclusiva: sube el WAV y los STEMS, son obligatorios.' };
    }
  }
  if (opts.requireMp3_320 && audio.ext === '.mp3') {
    const kbps = mp3KbpsArchivo(audio.path, audio.size);
    if (kbps && kbps < 310) throw { status: 400, error: `El MP3 tiene que ser de 320 kbps y este es de ${kbps} kbps. Expórtalo de nuevo a 320 kbps.` };
  }

  // productores: el WAV de entrega se recomienda de 24 bits; de 16 se acepta con aviso, menos no
  const avisosWav = [];
  if (opts.requireWav24) {
    for (const a of [audio, wav].filter(x => x && x.ext === '.wav')) {
      const bits = await bitsWav(a.path);
      if (bits && bits < 16) throw { status: 400, error: `El WAV es de ${bits} bits: tiene que ser de 16 o, mejor, de 24 bits.` };
      if (bits === 16 && !avisosWav.length) avisosWav.push('El WAV es de 16 bits: se acepta, pero se recomienda de 24 bits para la mejor calidad.');
    }
  }
  if (avisosWav.length) validacion.avisos = [...(validacion.avisos || []), ...avisosWav];
  // duración máxima por beat según el plan (Free 3, Pro 10, Studio 20 minutos), en el MP3 y en el WAV
  let muestraInicio = 0;
  if (opts.maxSegundos) {
    for (const a of [audio, wav].filter(Boolean)) {
      let seg = 0;
      try { seg = await getDurationSeconds(a.path); } catch { seg = 0; }
      if (seg > opts.maxSegundos + 1) throw { status: 400, error: `En el plan ${opts.planLabel} cada beat dura como máximo ${opts.maxSegundos / 60} minutos (este dura ${formatoMinutos(seg)}). Recórtalo${opts.planKey === 'studio' ? '' : ' o sube de plan'}.` };
    }
  }
  if (opts.muestraSegundos) muestraInicio = Math.max(0, Math.round(Number(d.muestraInicio) || 0));

  // --- a partir de aquí se mueven archivos: si algo falla se deshace todo
  const r = await conCupoAudio(() => procesarPista({ titulo, genero, descripcion, credito, esPlaylist, precios, validacion, audio, cover, wav, stems }, { ...opts, muestraInicio }));
  return r;
}

async function procesarPista({ titulo, genero, descripcion, credito, esPlaylist, precios, validacion, audio, cover, wav, stems }, opts) {
  const creados = [];
  const quitarCreados = () => {
    for (const [dir, f] of creados) { try { fs.unlinkSync(path.join(dir, f)); } catch { /* nada */ } }
  };
  try {
    const masterFilename = moverSubida(audio, UPLOADS_MASTERS, 'master-');
    creados.push([UPLOADS_MASTERS, masterFilename]);
    const masterPath = path.join(UPLOADS_MASTERS, masterFilename);
    const masterHash = await hashArchivo(masterPath);

    const coverFilename = moverSubida(cover, UPLOADS_COVERS, '');
    creados.push([UPLOADS_COVERS, coverFilename]);

    let wavFilename = '', wavHash = '';
    if (wav) {
      wavFilename = moverSubida(wav, UPLOADS_MASTERS, 'wav-');
      creados.push([UPLOADS_MASTERS, wavFilename]);
      wavHash = await hashArchivo(path.join(UPLOADS_MASTERS, wavFilename));
    } else if (audio.ext === '.wav' && !esPlaylist) {
      wavFilename = masterFilename; wavHash = masterHash;
    }

    let stemsFilename = '', stemsHash = '', stemsRemoto = null;
    if (stems && stems.remoto) {
      // ya está en el bucket: no se mueve nada; su huella se calcula después, leyéndolo desde allí
      stemsFilename = path.basename(stems.remoto);
      stemsRemoto = { key: stems.remoto, size: stems.size, subidaId: stems.id };
    } else if (stems) {
      stemsFilename = moverSubida(stems, UPLOADS_MASTERS, opts.prefijoGrande || 'stems-');
      creados.push([UPLOADS_MASTERS, stemsFilename]);
      // un pack de 20 GB tarda en leerse: su huella se calcula después, en segundo plano
      if (!opts.hashStemsLater) stemsHash = await hashArchivo(path.join(UPLOADS_MASTERS, stemsFilename));
    }

    // MP3 que recibe el comprador (o que se descarga gratis en la Playlist):
    // si el audio principal no era MP3, se convierte a 320 kbps.
    let mp3Filename = '', mp3Hash = '';
    if (audio.ext === '.mp3') { mp3Filename = masterFilename; mp3Hash = masterHash; }
    else {
      const nombre = `mp3-${crypto.randomUUID()}.mp3`;
      try {
        await transcodificarMp3(masterPath, path.join(UPLOADS_MASTERS, nombre), 320);
        creados.push([UPLOADS_MASTERS, nombre]);
        mp3Filename = nombre;
        mp3Hash = await hashArchivo(path.join(UPLOADS_MASTERS, nombre));
      } catch (e) { console.error('No se pudo crear el MP3 de entrega:', e.message); }
    }

    // Preview que escucha el público: MP3 de 192 kbps (liviano para los datos móviles)
    const wm = db.prepare('SELECT * FROM watermark_config WHERE id = 1').get();
    let audioFilename = `${crypto.randomUUID()}.mp3`;
    const previewPath = path.join(UPLOADS_AUDIO, audioFilename);
    const conMarca = Boolean(opts.watermark && wm && wm.voice_filename);
    if (conMarca) {
      try {
        await applyWatermark({
          inputPath: masterPath,
          watermarkPath: path.join(UPLOADS_WATERMARK, wm.voice_filename),
          outputPath: previewPath,
          intervalSeconds: wm.interval_seconds,
          volume: wm.volume,
          kbps: 192,
        });
        creados.push([UPLOADS_AUDIO, audioFilename]);
      } catch (e) {
        console.error('Marca de agua:', e.message);
        throw { status: 500, error: 'No se pudo procesar el audio con la marca de agua. Verifica que el archivo no esté dañado.' };
      }
    } else {
      try {
        await transcodificarMp3(masterPath, previewPath, 192);
        creados.push([UPLOADS_AUDIO, audioFilename]);
      } catch (e) {
        // sin ffmpeg: se sirve una copia del original
        audioFilename = `${crypto.randomUUID()}${audio.ext}`;
        fs.copyFileSync(masterPath, path.join(UPLOADS_AUDIO, audioFilename));
        creados.push([UPLOADS_AUDIO, audioFilename]);
      }
    }

    let duracion = 0;
    try { duracion = Math.round(await getDurationSeconds(masterPath)); } catch { duracion = 0; }

    // Plan Free: en la tienda solo se escucha 1 minuto, desde el segundo que eligió el productor
    if (opts.muestraSegundos && !esPlaylist) {
      const inicio = Math.min(Math.max(0, opts.muestraInicio || 0), Math.max(0, duracion - opts.muestraSegundos));
      opts.muestraInicio = inicio;
      const corto = `${crypto.randomUUID()}.mp3`;
      try {
        await cortarMuestra(path.join(UPLOADS_AUDIO, audioFilename), path.join(UPLOADS_AUDIO, corto), inicio, opts.muestraSegundos);
        creados.push([UPLOADS_AUDIO, corto]);
        try { fs.unlinkSync(path.join(UPLOADS_AUDIO, audioFilename)); } catch { /* nada */ }
        audioFilename = corto;
      } catch (e) {
        console.error('Muestra de 1 minuto:', e.message);
        throw { status: 500, error: 'No se pudo preparar la muestra de 1 minuto. Verifica que el archivo no esté dañado.' };
      }
    }

    return {
      titulo, genero, descripcion, credito, esPlaylist, precios, validacion,
      masterFilename, masterHash, coverFilename, wavFilename, wavHash, stemsFilename, stemsHash, stemsRemoto,
      mp3Filename, mp3Hash, audioFilename, duracion, conMarca, muestraInicio: opts.muestraSegundos ? opts.muestraInicio || 0 : null,
      deshacer: quitarCreados,
    };
  } catch (err) {
    quitarCreados();
    throw err;
  }
}

function archivosDePista(t) {
  return { wav: archivoExiste(t.wav_filename), stems: Boolean(t.stems_remote) || Boolean(maestroLocal(t.stems_filename)), mp3: archivoExiste(t.mp3_filename || t.master_filename) };
}

// Revisa que cada licencia con precio tenga el archivo que entrega.
function faltanArchivosPara(precios, archivos) {
  if (precios.basic > 0 && !archivos.wav) return 'La Básica monetizable entrega el WAV sin tag y este beat no lo tiene subido.';
  if (precios.premium > 0 && !archivos.wav) return 'La licencia Premium entrega el WAV y este beat no tiene WAV subido.';
  if ((precios.unlimited > 0 || precios.exclusive > 0) && (!archivos.wav || !archivos.stems)) {
    return 'Las licencias Ilimitada y Exclusiva entregan WAV y STEMS, y este beat no los tiene subidos.';
  }
  return null;
}

function aplicarPrecios(trackId, precios, validacion) {
  const { lowest, label } = etiquetaPrecio(precios, validacion);
  db.prepare('UPDATE tracks SET price_label = ?, price_cup = ?, for_sale = 1, is_exclusive = ? WHERE id = ?')
    .run(label, lowest, validacion.isExclusive ? 1 : 0, trackId);
  saveLicensesForTrack(trackId, precios);
}

function etiquetaPrecio(precios, validacion) {
  const ofrecidas = validacion.offered || [];
  if (!ofrecidas.length) return { lowest: 0, label: '' };
  const lowest = Math.min(...ofrecidas.map(t => precios[t]));
  if (validacion.isExclusive) return { lowest: precios.exclusive, label: `${precios.exclusive} CUP` };
  return { lowest, label: ofrecidas.length > 1 ? `Desde ${lowest} CUP` : `${lowest} CUP` };
}

// STEMS o pack que se subió directo al bucket: la obra ya nace apuntando a él
function anotarGrandeRemoto(trackId, r) {
  if (!r.stemsRemoto) return;
  db.prepare('UPDATE tracks SET stems_remote = ?, stems_size = ? WHERE id = ?').run(r.stemsRemoto.key, r.stemsRemoto.size, trackId);
  db.prepare('DELETE FROM uploads WHERE id = ?').run(r.stemsRemoto.subidaId);
}

function insertarPista(r, { producerId, estado }) {
  const { lowest, label } = etiquetaPrecio(r.precios, r.validacion);
  const result = db.prepare(`
    INSERT INTO tracks (title, genre, description, artist_credit, audio_filename, cover_filename,
                        price_label, price_cup, for_sale, is_playlist, is_exclusive, producer_id, approval_status,
                        master_filename, master_hash, stems_filename, stems_hash, wav_filename, wav_hash,
                        mp3_filename, mp3_hash, duration_seconds, preview_marca)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    r.titulo, r.genero, r.descripcion, r.esPlaylist ? r.credito : '', r.audioFilename, r.coverFilename,
    label, lowest, r.esPlaylist ? 0 : 1, r.esPlaylist ? 1 : 0, r.validacion.isExclusive ? 1 : 0, producerId, estado,
    r.masterFilename, r.masterHash, r.stemsFilename, r.stemsHash, r.wavFilename, r.wavHash,
    r.mp3Filename, r.mp3Hash, r.duracion, r.conMarca ? 1 : 0
  );
  const trackId = Number(result.lastInsertRowid);
  anotarGrandeRemoto(trackId, r);
  if (!r.esPlaylist) saveLicensesForTrack(trackId, r.precios);
  if (r.muestraInicio !== null && r.muestraInicio !== undefined) db.prepare('UPDATE tracks SET muestra_inicio = ? WHERE id = ?').run(r.muestraInicio, trackId);
  return trackId;
}

const PRODUCER_PLANS = {
  free: {
    // Free: 2 beats de 3 minutos como máximo, WAV + MP3 sin tag verificados con AudD al subir (gratis),
    // venta única de la Básica monetizable y en la tienda solo una muestra de 1 minuto elegida por el productor
    label: 'Free', commission: 30, maxBeats: 2, watermarkPreview: true, exclusiveAuto: false,
    payout: '14 días', payoutDays: 14, audioExt: ['.mp3', '.wav'], wav: true, stems: false,
    social: false, playlist: false, stats: false, packs: false, licenses: ['basic'], auddMes: 6,
    maxSegundos: 180, muestraSegundos: 60, forense: true,
  },
  pro: {
    // Pro: 50 beats de 10 minutos como máximo, solo Premium, sin marca forense ni Sample Packs
    label: 'Pro', commission: 20, maxBeats: 50, watermarkPreview: false, exclusiveAuto: false,
    payout: '7 días', payoutDays: 7, audioExt: ['.mp3', '.wav'], wav: true, stems: false,
    social: true, playlist: false, stats: true, packs: false, licenses: ['premium'], auddMes: 50,
    maxSegundos: 600,
  },
  studio: {
    // Studio: 150 beats de 20 minutos como máximo, Premium, Ilimitada y Exclusiva, con marca forense
    label: 'Studio', commission: 10, maxBeats: 150, watermarkPreview: false, exclusiveAuto: true,
    payout: '24 horas', payoutDays: 1, audioExt: ['.mp3', '.wav'], wav: true, stems: true,
    social: true, playlist: true, stats: true, packs: true, licenses: ['premium', 'unlimited', 'exclusive'], auddMes: 150, forense: true,
    maxSegundos: 1200,
  },
};

// Plazo para pagar retiros: el admin lo cambia por plan en Productores → Planes, bonos y retiros
const PLAZOS_FABRICA = { free: 14, pro: 7, studio: 1 };
// una sola vez: el plan Pro pasa de 3 a 7 días (si el admin lo tenía en 3, el valor de antes)
(function migrarPlazoPro() {
  if (db.prepare("SELECT 1 FROM app_secrets WHERE clave = 'mig_plazo_pro_7'").get()) return;
  let g = {};
  try { g = JSON.parse(db.prepare('SELECT payout_days_json FROM platform_config WHERE id = 1').get().payout_days_json || '{}') || {}; } catch { g = {}; }
  if (!g.pro || Number(g.pro) === 3) {
    g.pro = 7;
    db.prepare('UPDATE platform_config SET payout_days_json = ? WHERE id = 1').run(JSON.stringify(g));
  }
  db.prepare("INSERT INTO app_secrets (clave, valor) VALUES ('mig_plazo_pro_7', datetime('now'))").run();
})();
function plazoTexto(dias) { return dias === 1 ? '24 horas' : `${dias} días`; }
function plazosRetiro() {
  let guardado = {};
  try { guardado = JSON.parse(db.prepare('SELECT payout_days_json FROM platform_config WHERE id = 1').get().payout_days_json || '{}') || {}; } catch { guardado = {}; }
  const out = {};
  for (const k of Object.keys(PLAZOS_FABRICA)) {
    const n = parseInt(guardado[k], 10);
    out[k] = n >= 1 && n <= 60 ? n : PLAZOS_FABRICA[k];
  }
  return out;
}
function aplicarPlazos() {
  const p = plazosRetiro();
  for (const [k, dias] of Object.entries(p)) { PRODUCER_PLANS[k].payoutDays = dias; PRODUCER_PLANS[k].payout = plazoTexto(dias); }
}
aplicarPlazos();

// Licencias que el productor puede vender hoy (Pro puede tener la Exclusiva si el admin se la habilitó a mano)
function licenciasPermitidas(full) {
  const plan = planEfectivo(full);
  const lista = plan.licenses.slice();
  if (!lista.includes('exclusive') && full && full.exclusive_enabled && (full.plan || 'free') !== 'free' && planVigente(full)) lista.push('exclusive');
  return lista;
}

// Tasa del USD para los planes y Hots: primero la exclusiva de planes; si no hay, la de venta del USD/USDT
function tasaUsd() {
  const propia = db.prepare('SELECT plan_usd_rate FROM platform_config WHERE id = 1').get();
  if (propia && Number(propia.plan_usd_rate) > 0) return { code: 'PLANES', rate: Number(propia.plan_usd_rate) };
  const row = db.prepare('SELECT rates_json FROM exchange_rates WHERE id = 1').get();
  let rates = [];
  try { rates = JSON.parse(row.rates_json || '[]'); } catch { rates = []; }
  for (const code of ['USD', 'USDT_TRC20', 'USDT_BEP20', 'USDT_POLYGON']) {
    const r = rates.find(x => x.code === code && Number(x.cupPerUnit) > 0);
    if (r) return { code, rate: Number(r.cupPerUnit) };
  }
  return { code: '', rate: 0 };
}

function planPriceUsd(planKey) {
  if (planKey === 'free') return 0;
  const cfg = db.prepare('SELECT plan_price_pro_usd, plan_price_studio_usd FROM platform_config WHERE id = 1').get();
  return Number(planKey === 'studio' ? cfg.plan_price_studio_usd : cfg.plan_price_pro_usd) || 0;
}


function getPlan(producerRow) {
  return PRODUCER_PLANS[(producerRow && producerRow.plan) || 'free'] || PRODUCER_PLANS.free;
}

// Plan que realmente aplica hoy: si el plan pagado venció, cobra como Free.
function planEfectivo(producerRow) {
  return planVigente(producerRow) ? getPlan(producerRow) : PRODUCER_PLANS.free;
}
// 'free' | 'pro' | 'studio' según el plan que rige hoy (un plan vencido cuenta como Free)
function planClave(producerRow) {
  if (!producerRow) return 'free';
  const k = producerRow.plan || 'free';
  if (PRODUCER_PLANS[k] && planVigente(producerRow)) return k;
  // terminó el plan pero hay otro pagado en cola: rige ese desde ya (el cambio se asienta cada hora)
  return producerRow.plan_next && PRODUCER_PLANS[producerRow.plan_next] ? producerRow.plan_next : 'free';
}

function planVigente(producerRow) {
  if (!producerRow) return false;
  const plan = (producerRow.plan || 'free');
  if (plan === 'free') return true;
  if (!producerRow.plan_paid_until) return false;
  if (new Date(producerRow.plan_paid_until + 'T23:59:59') >= new Date()) return true;
  // recién terminó, pero tiene otro plan pagado en cola (entra en la próxima revisión, cada hora)
  return Boolean(producerRow.plan_next && PRODUCER_PLANS[producerRow.plan_next] && producerRow.plan_next_months > 0);
}

function diasRestantesPlan(producerRow) {
  if (!producerRow || !producerRow.plan_paid_until) return null;
  const fin = new Date(producerRow.plan_paid_until + 'T23:59:59');
  return Math.ceil((fin - new Date()) / (1000 * 60 * 60 * 24));
}

const DIAS_GRACIA = 15;

function diasParaEliminar(producerRow) {
  if (!producerRow || (producerRow.plan || 'free') === 'free' || !producerRow.plan_paid_until) return null;
  const vence = new Date(producerRow.plan_paid_until + 'T23:59:59');
  if (vence >= new Date()) return null;
  const diasVencido = Math.floor((new Date() - vence) / (1000 * 60 * 60 * 24));
  return Math.max(0, DIAS_GRACIA - diasVencido);
}

function desactivarVencidos() {
  const candidatos = db.prepare("SELECT * FROM producers WHERE active = 1 AND plan != 'free' AND plan_paid_until != ''").all();
  let n = 0;
  for (const p of candidatos) {
    if (diasParaEliminar(p) === 0) {
      db.prepare("UPDATE producers SET active = 0, disabled_reason = 'plan_vencido' WHERE id = ?").run(p.id);
      db.prepare('DELETE FROM producer_sessions WHERE producer_id = ?').run(p.id);
      n++;
    }
  }
  if (n) console.log(`Cuentas desactivadas por plan vencido hace más de ${DIAS_GRACIA} días: ${n}`);
  return n;
}

// El precio del plan se fija en USD y se pasa a CUP con la tasa que el admin tenga puesta.
function planPriceCup(planKey) {
  if (planKey === 'free') return 0;
  const usd = planPriceUsd(planKey);
  const { rate } = tasaUsd();
  if (usd > 0 && rate > 0) return Math.round(usd * rate);
  const cfg = db.prepare('SELECT plan_price_pro_cup, plan_price_studio_cup FROM platform_config WHERE id = 1').get();
  return planKey === 'studio' ? Number(cfg.plan_price_studio_cup || 0) : Number(cfg.plan_price_pro_cup || 0);
}

function ultimaSolicitudPlan(producerId) {
  const r = db.prepare('SELECT id, plan, months, amount_cup, currency, status, reject_reason, paid_until_result, created_at, resolved_at FROM plan_requests WHERE producer_id = ? ORDER BY id DESC LIMIT 1').get(producerId);
  if (!r) return null;
  // si después de responder ese pago el admin cambió el plan a mano, el aviso viejo ya no aplica
  const p = db.prepare('SELECT plan_set_at FROM producers WHERE id = ?').get(producerId);
  if (r.status !== 'pending' && p && p.plan_set_at && r.resolved_at && p.plan_set_at >= r.resolved_at) return null;
  return r;
}

function sumarMeses(fechaISO, meses) {
  const d = new Date(fechaISO + 'T12:00:00');
  const dia = d.getDate();
  d.setMonth(d.getMonth() + meses);
  if (d.getDate() < dia) d.setDate(0);
  return d.toISOString().slice(0, 10);
}

function hoyISO() {
  return new Date().toISOString().slice(0, 10);
}

function producerFull(id) {
  let p = db.prepare('SELECT * FROM producers WHERE id = ?').get(id);
  // si su plan acaba de terminar y tiene otro pagado en cola, entra en este momento
  if (p && p.plan_next && p.plan_paid_until && p.plan_paid_until < hoyISO()) {
    aplicarPlanesEnCola();
    p = db.prepare('SELECT * FROM producers WHERE id = ?').get(id);
  }
  return p;
}

// Cuando un productor pasa de Free a Pro/Studio, sus previews se rehacen sin la marca de agua
// (en segundo plano, de a poco, para no frenar el servidor).
function quitarMarcaDePreviews(producerId) {
  const full = producerFull(producerId);
  if (!full || planEfectivo(full).watermarkPreview) return 0;
  const pistas = db.prepare('SELECT id, master_filename FROM tracks WHERE producer_id = ? AND preview_marca = 1').all(producerId);
  for (const t of pistas) {
    conCupoAudio(async () => {
      if (!archivoExiste(t.master_filename)) return;
      const nuevo = `${crypto.randomUUID()}.mp3`;
      await conMaestro(t.master_filename, (master) => transcodificarMp3(master, path.join(UPLOADS_AUDIO, nuevo), 192));
      const actual = db.prepare('SELECT audio_filename FROM tracks WHERE id = ?').get(t.id);
      if (!actual) { try { fs.unlinkSync(path.join(UPLOADS_AUDIO, nuevo)); } catch { /* nada */ } return; }
      db.prepare('UPDATE tracks SET audio_filename = ?, preview_marca = 0 WHERE id = ?').run(nuevo, t.id);
      try { fs.unlinkSync(path.join(UPLOADS_AUDIO, actual.audio_filename)); } catch { /* nada */ }
    }).catch((e) => console.error(`No se pudo quitar la marca de agua del preview ${t.id}:`, e.message));
  }
  if (pistas.length) console.log(`Rehaciendo ${pistas.length} preview(s) sin marca de agua del productor ${producerId}`);
  return pistas.length;
}

// Monedas en las que un productor puede tener cuenta de cobro: las que acepta el admin
// y las de cualquier saldo que todavía tenga (por ejemplo USDT de ventas viejas).
function monedasCobroProductor(producerId) {
  const set = new Set(adminCurrencies());
  for (const b of saldoDisponible(producerId).billeteras) set.add(b.code);
  return [...set];
}

function adminCurrencies() {
  const info = db.prepare('SELECT accounts_json FROM payment_info WHERE id = 1').get();
  let accounts = [];
  try { accounts = JSON.parse(info.accounts_json || '[]'); } catch { accounts = []; }
  return [...new Set(accounts.map(a => a.currency).filter(Boolean))];
}

function descuentoActivo() {
  const cfg = db.prepare('SELECT promo_active FROM site_config WHERE id = 1').get();
  const plat = db.prepare('SELECT discount_percent FROM platform_config WHERE id = 1').get();
  const pct = plat && plat.discount_percent ? Number(plat.discount_percent) : 0;
  if (!cfg || !cfg.promo_active || pct <= 0) return 0;
  return Math.min(90, pct);
}

function aplicarDescuento(precio, pct) {
  if (!pct) return precio;
  return Math.round(precio * (1 - pct / 100));
}

const LICENSE_TYPES = ['practice', 'basic', 'premium', 'unlimited', 'exclusive'];
// Términos 1 (pedidos viejos): la Ilimitada y la Exclusiva cerraban el beat. Términos 2: solo la Exclusiva
// lo cierra; la Básica monetizable es única (se retira esa licencia y la práctica sigue a la venta).
const SINGLE_SALE_LICENSES = ['unlimited', 'exclusive'];
const MONETIZABLES = ['basic', 'premium', 'unlimited', 'exclusive'];
const LICENCIAS_ADMIN = ['premium', 'unlimited', 'exclusive'];
const TERMS_V = 2;
const cierraElBeat = (o) => (Number(o.terms_v) >= 2 ? o.license_type === 'exclusive' : SINGLE_SALE_LICENSES.includes(o.license_type));
const licenciaMonetiza = (o) => (Number(o.terms_v) >= 2 ? MONETIZABLES.includes(o.license_type) : ['unlimited', 'exclusive'].includes(o.license_type));
// Rangos del plan Free (CUP). Pro y Studio no tienen mínimo ni máximo: solo precio sugerido y aviso si es muy bajo.
// Plan Free: la Básica monetizable tiene precio mínimo y no tiene techo (null = sin máximo).
// La Básica práctica ya no se vende: queda solo para entregar los pedidos viejos.
const RANGOS_FREE = { basic: [1900, null] };
const SUGERIDOS_FABRICA = { premium: 3000, unlimited: 6000, exclusive: 15000 };
function preciosSugeridos() {
  const c = db.prepare('SELECT precios_sugeridos_json FROM platform_config WHERE id = 1').get();
  let j = {};
  try { j = JSON.parse((c && c.precios_sugeridos_json) || '{}'); } catch { j = {}; }
  return Object.fromEntries(Object.entries(SUGERIDOS_FABRICA).map(([k, v]) => [k, Number(j[k]) > 0 ? Number(j[k]) : v]));
}
function precioVerificacion() {
  const c = db.prepare('SELECT verif_precio_cup FROM platform_config WHERE id = 1').get();
  return Math.max(0, Number(c && c.verif_precio_cup) || 0) || 1000;
}
// Revisa los precios según el plan: los rangos del Free son obligatorios; en Pro y Studio solo se avisa.
function revisarRangos(precios, planKey) {
  const avisos = [];
  const fmt = (n) => Number(n).toLocaleString('es');
  if (planKey === 'free') {
    for (const [t, [min, max]] of Object.entries(RANGOS_FREE)) {
      if (precios[t] > 0 && (precios[t] < min || (max && precios[t] > max))) {
        return { error: max ? `${LICENSE_LABELS[t]}: en el plan Free va de ${fmt(min)} a ${fmt(max)} CUP.` : `${LICENSE_LABELS[t]}: en el plan Free cuesta como mínimo ${fmt(min)} CUP.` };
      }
    }
  } else if (planKey === 'pro' || planKey === 'studio') {
    const sug = preciosSugeridos();
    for (const t of ['premium', 'unlimited', 'exclusive']) {
      if (precios[t] > 0 && precios[t] < sug[t] * 0.5) avisos.push(`${LICENSE_LABELS[t]} a ${fmt(precios[t])} CUP está muy por debajo del precio sugerido (${fmt(sug[t])} CUP).`);
    }
  }
  return { avisos };
}

function parseLicensePrices(fields) {
  return {
    practice: 0,
    basic: parsePrecio(fields.priceBasic),
    premium: parsePrecio(fields.pricePremium),
    unlimited: parsePrecio(fields.priceUnlimited),
    exclusive: parsePrecio(fields.priceExclusive),
  };
}

function saveLicensesForTrack(trackId, prices) {
  db.prepare('DELETE FROM track_licenses WHERE track_id = ?').run(trackId);
  const offered = [];
  for (const type of LICENSE_TYPES) {
    if (prices[type] > 0) {
      db.prepare('INSERT INTO track_licenses (track_id, license_type, price_cup) VALUES (?, ?, ?)').run(trackId, type, prices[type]);
      offered.push(type);
    }
  }
  return offered;
}

function validateLicenseCombination(prices) {
  const offered = LICENSE_TYPES.filter(t => prices[t] > 0);
  if (offered.length === 0) {
    return { ok: false, error: 'Pon precio a al menos una licencia en CUP' };
  }
  const hasExclusive = prices.exclusive > 0;
  const hasOthers = prices.basic > 0 || prices.premium > 0 || prices.unlimited > 0;
  if (hasExclusive && hasOthers) {
    return {
      ok: false,
      error: 'Un beat exclusivo no puede ofrecer otras licencias.',
    };
  }
  return { ok: true, offered, isExclusive: hasExclusive };
}

function getTrackLicenses(trackId) {
  return db.prepare('SELECT license_type, price_cup FROM track_licenses WHERE track_id = ? ORDER BY price_cup ASC').all(trackId);
}


// ---------- Archivos grandes (packs y STEMS): huella y copia al almacenamiento externo ----------
// Se hace en segundo plano, de a uno, para que publicar un pack de 20 GB no deje la página esperando.
// Si el servidor se reinicia a la mitad, la revisión periódica lo retoma.
const archivosEnCola = new Set();
let colaArchivos = Promise.resolve();
function programarArchivo(trackId) {
  if (!trackId || archivosEnCola.has(trackId)) return;
  archivosEnCola.add(trackId);
  colaArchivos = colaArchivos
    .then(() => procesarArchivoGrande(trackId))
    .catch((e) => console.error(`Archivo grande de la pista ${trackId}:`, e.message))
    .then(() => { archivosEnCola.delete(trackId); });
}
async function procesarArchivoGrande(id) {
  let t = db.prepare('SELECT * FROM tracks WHERE id = ?').get(id);
  if (!t || !t.stems_filename) return;
  const local = path.join(UPLOADS_MASTERS, t.stems_filename);
  const hayLocal = fs.existsSync(local);
  if (!t.stems_hash && hayLocal) {
    const h = await hashArchivo(local);
    db.prepare('UPDATE tracks SET stems_hash = ? WHERE id = ?').run(h, id);
    agregarHuellaRegistro(id, t.is_pack ? 'Archivo del pack' : 'STEMS', h);
    t = db.prepare('SELECT * FROM tracks WHERE id = ?').get(id);
    if (!t) return;
  }
  if (!t.stems_hash && !hayLocal && t.stems_remote && almacen.activo()) {
    // se subió directo al bucket: la huella se saca leyéndolo desde allí, sin tocar el volumen
    const h = await almacen.hashRemoto(t.stems_remote);
    if (!db.prepare('SELECT id FROM tracks WHERE id = ?').get(id)) return;
    db.prepare('UPDATE tracks SET stems_hash = ? WHERE id = ?').run(h, id);
    agregarHuellaRegistro(id, t.is_pack ? 'Archivo del pack' : 'STEMS', h);
    t = db.prepare('SELECT * FROM tracks WHERE id = ?').get(id);
  }
  if (t.producer_id) registrarObra(id);
  if (almacen.activo() && !t.stems_remote && hayLocal) {
    const key = `${t.is_pack ? 'packs' : 'stems'}/${t.stems_filename}`;
    const size = await almacen.subirArchivo(local, key, { tipo: contentTypeDescarga(path.extname(local).toLowerCase()) });
    if (!db.prepare('SELECT id FROM tracks WHERE id = ?').get(id)) { almacen.borrar(key); return; }
    db.prepare('UPDATE tracks SET stems_remote = ?, stems_size = ? WHERE id = ?').run(key, size, id);
    try { fs.unlinkSync(local); } catch { /* nada */ }
  }
}
function revisarArchivosPendientes() {
  const remoto = almacen.activo() ? " OR stems_remote = '' OR stems_remote IS NULL" : '';
  for (const f of db.prepare(`SELECT id FROM tracks WHERE stems_filename != '' AND stems_filename IS NOT NULL AND (stems_hash = '' OR stems_hash IS NULL${remoto})`).all()) {
    programarArchivo(f.id);
  }
}
setTimeout(revisarArchivosPendientes, 4000).unref();
setInterval(revisarArchivosPendientes, 10 * 60 * 1000).unref();
function archivoGrandeEnProceso(t) {
  if (!t || !t.stems_filename) return false;
  return !t.stems_hash || (almacen.activo() && !t.stems_remote);
}

// ---------- Reseñas verificadas e insignias del productor ----------
// Solo puede reseñar quien tiene una compra aprobada (una reseña por compra). El productor responde.
// El administrador puede ocultar una reseña ofensiva, pero la tienda muestra cuántas están ocultas.
function nombreCorto(n) {
  const partes = String(n || '').trim().split(/\s+/).filter(Boolean);
  if (!partes.length) return 'Comprador';
  return partes[0] + (partes[1] ? ' ' + partes[1].charAt(0).toUpperCase() + '.' : '');
}
function resumenResenas(campo, id) {
  const r = db.prepare(`SELECT COUNT(*) as total, AVG(estrellas) as promedio FROM resenas WHERE ${campo} = ? AND oculta = 0`).get(id);
  return { total: r.total, promedio: r.total ? Math.round(r.promedio * 10) / 10 : 0 };
}
function mapaResenasPorPista() {
  const m = new Map();
  for (const r of db.prepare('SELECT track_id, COUNT(*) as total, AVG(estrellas) as promedio FROM resenas WHERE oculta = 0 GROUP BY track_id').all()) {
    m.set(r.track_id, { total: r.total, promedio: Math.round(r.promedio * 10) / 10 });
  }
  return m;
}
function insigniasProductor(p) {
  if (!p) return null;
  const ventas = db.prepare("SELECT COUNT(*) as c FROM orders WHERE producer_id = ? AND status = 'approved' AND COALESCE(pago_metodo, '') != 'gratis'").get(p.id).c;
  return {
    identidadVerificada: Boolean(p.identidad_verificada_at), verificadaEl: p.identidad_verificada_at || '',
    miembroDesde: p.created_at || '', ventasEntregadas: ventas, resenas: resumenResenas('producer_id', p.id),
  };
}
function resenaPublica(r) {
  return { id: r.id, estrellas: r.estrellas, texto: r.texto, nombre: nombreCorto(r.buyer_name), fecha: r.created_at,
    respuesta: r.respuesta || '', respuestaFecha: r.respuesta_at || '', titulo: r.track_title };
}

route('GET', '/api/tracks/:id/resenas', (req, res, params) => {
  const id = Number(params.id);
  const filas = db.prepare('SELECT * FROM resenas WHERE track_id = ? AND oculta = 0 ORDER BY id DESC LIMIT 50').all(id);
  const ocultas = db.prepare('SELECT COUNT(*) as c FROM resenas WHERE track_id = ? AND oculta = 1').get(id).c;
  sendJSON(res, 200, { ...resumenResenas('track_id', id), ocultas, resenas: filas.map(resenaPublica) });
});

route('POST', '/api/purchase/:token/resena', async (req, res, params) => {
  if (!rateLimit(req, 'resena', 20, 60 * 60 * 1000)) return sendJSON(res, 429, { error: 'Demasiados intentos. Espera un rato.' });
  const order = findOrderByBuyerToken(params.token);
  if (!order) return sendJSON(res, 404, { error: 'No encontramos esta compra.' });
  if (order.status !== 'approved') return sendJSON(res, 409, { error: 'Puedes calificar cuando tu compra esté aprobada.' });
  let d;
  try { d = jsonObjeto((await readBody(req, 4096)).toString('utf8') || '{}'); } catch { return sendJSON(res, 400, { error: 'Solicitud inválida' }); }
  const estrellas = Math.round(Number(d.estrellas));
  if (!(estrellas >= 1 && estrellas <= 5)) return sendJSON(res, 400, { error: 'Elige de 1 a 5 estrellas.' });
  const texto = limpiarTexto(d.texto, 600);
  const ya = db.prepare('SELECT * FROM resenas WHERE order_id = ?').get(order.id);
  if (ya && ya.oculta) return sendJSON(res, 409, { error: 'Tu reseña fue ocultada por el administrador y no se puede cambiar.' });
  if (ya) db.prepare("UPDATE resenas SET estrellas = ?, texto = ?, created_at = datetime('now') WHERE id = ?").run(estrellas, texto, ya.id);
  else db.prepare('INSERT INTO resenas (order_id, track_id, producer_id, track_title, buyer_name, estrellas, texto) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(order.id, order.track_id, order.producer_id || null, order.track_title, order.buyer_name, estrellas, texto);
  sendJSON(res, 200, { ok: true, resena: resenaPublica(db.prepare('SELECT * FROM resenas WHERE order_id = ?').get(order.id)) });
});

route('GET', '/api/producer/resenas', (req, res) => {
  const producer = getAuthedProducer(req);
  if (!producer) return sendJSON(res, 401, { error: 'No autorizado' });
  const filas = db.prepare('SELECT * FROM resenas WHERE producer_id = ? ORDER BY id DESC LIMIT 300').all(producer.id);
  sendJSON(res, 200, { ...resumenResenas('producer_id', producer.id), resenas: filas.map(r => ({ ...resenaPublica(r), oculta: Boolean(r.oculta), motivo: r.oculta_motivo })) });
});
route('POST', '/api/producer/resenas/:id/respuesta', async (req, res, params) => {
  const producer = getAuthedProducer(req);
  if (!producer) return sendJSON(res, 401, { error: 'No autorizado' });
  const r = db.prepare('SELECT * FROM resenas WHERE id = ? AND producer_id = ?').get(params.id, producer.id);
  if (!r) return sendJSON(res, 404, { error: 'Reseña no encontrada' });
  let d;
  try { d = jsonObjeto((await readBody(req, 4096)).toString('utf8') || '{}'); } catch { return sendJSON(res, 400, { error: 'Solicitud inválida' }); }
  const texto = limpiarTexto(d.texto, 600);
  db.prepare("UPDATE resenas SET respuesta = ?, respuesta_at = CASE WHEN ? = '' THEN '' ELSE datetime('now') END WHERE id = ?").run(texto, texto, r.id);
  sendJSON(res, 200, { ok: true });
});

route('GET', '/api/admin/resenas', (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const nombres = Object.fromEntries(db.prepare('SELECT id, name FROM producers').all().map(p => [p.id, p.name]));
  const filas = db.prepare('SELECT * FROM resenas ORDER BY id DESC LIMIT 500').all();
  sendJSON(res, 200, { resenas: filas.map(r => ({ ...resenaPublica(r), comprador: r.buyer_name, productor: r.producer_id ? (nombres[r.producer_id] || '') : nombreAdmin(), oculta: Boolean(r.oculta), motivo: r.oculta_motivo })) });
});
route('POST', '/api/admin/resenas/:id/ocultar', async (req, res, params) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const r = db.prepare('SELECT * FROM resenas WHERE id = ?').get(params.id);
  if (!r) return sendJSON(res, 404, { error: 'Reseña no encontrada' });
  let d = {};
  try { d = jsonObjeto((await readBody(req, 2048)).toString('utf8') || '{}'); } catch { /* nada */ }
  const ocultar = d.ocultar !== false;
  const motivo = limpiarTexto(d.motivo, 200);
  if (ocultar && motivo.length < 5) return sendJSON(res, 400, { error: 'Escribe el motivo (por ejemplo: insultos, datos personales).' });
  db.prepare('UPDATE resenas SET oculta = ?, oculta_motivo = ? WHERE id = ?').run(ocultar ? 1 : 0, ocultar ? motivo : '', r.id);
  anotar(r.producer_id, ocultar ? 'Ocultó una reseña de tu obra' : 'Volvió a mostrar una reseña de tu obra', `«${r.track_title}» · ${r.estrellas} estrellas` + (ocultar ? ` · motivo: ${motivo}` : ''), r.track_id);
  sendJSON(res, 200, { ok: true });
});

route('POST', '/api/admin/producers/:id/identidad', async (req, res, params) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const p = db.prepare('SELECT id, identidad_verificada_at FROM producers WHERE id = ?').get(params.id);
  if (!p) return sendJSON(res, 404, { error: 'Productor no encontrado' });
  let d = {};
  try { d = jsonObjeto((await readBody(req, 1024)).toString('utf8') || '{}'); } catch { /* nada */ }
  const marcar = d.verificada !== false;
  db.prepare(`UPDATE producers SET identidad_verificada_at = ${marcar ? "datetime('now')" : "''"} WHERE id = ?`).run(p.id);
  anotar(p.id, marcar ? 'Verificó tu identidad' : 'Quitó la verificación de identidad', marcar ? 'Tu perfil muestra la insignia «Identidad verificada»' : '');
  sendJSON(res, 200, { ok: true, verificada: marcar });
});

// ---------- Content ID: carta para impugnar y reportes de los compradores ----------
route('GET', '/api/purchase/:token/carta-content-id', (req, res, params) => {
  if (!rateLimit(req, 'purchase', 400, 60 * 1000)) return sendJSON(res, 429, { error: 'Demasiadas consultas. Espera un minuto.' });
  const order = findOrderByBuyerToken(params.token);
  if (!order || order.status !== 'approved') return sendJSON(res, 404, { error: 'Esta compra no existe o todavía no fue aprobada' });
  const perfil = db.prepare('SELECT artist_name FROM profile WHERE id = 1').get();
  const prod = order.producer_id ? db.prepare('SELECT name FROM producers WHERE id = ?').get(order.producer_id) : null;
  const cfg = confianzaConfig();
  const pdf = buildCartaContentIdPdf({
    certificateId: order.certificate_id, certificateHash: order.certificate_hash, trackTitle: order.track_title,
    producerName: (prod && prod.name) || (perfil && perfil.artist_name) || 'Zona Beats', buyerName: order.buyer_name,
    licenseType: order.license_type, termsV: order.terms_v, createdAt: order.approved_at ? String(order.approved_at).slice(0, 19).replace('T', ' ') : order.created_at,
    monetiza: licenciaMonetiza(order),
    verifyUrl: `${baseUrlFrom(req)}/verify/${order.certificate_id}`, platformName: (perfil && perfil.artist_name) || 'Zona Beats',
    contacto: telefonoAdmin(), titular: cfg.titular,
  });
  res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': dispositionAdjunto(`Carta Content ID ${order.certificate_id}.pdf`), 'Content-Length': pdf.length, 'Cache-Control': 'private, no-store' });
  res.end(pdf);
});

const PLATAFORMAS_CID = ['YouTube', 'Facebook / Instagram', 'TikTok', 'SoundCloud', 'Twitch', 'Spotify / Apple Music / distribuidora', 'Otra'];
route('POST', '/api/purchase/:token/content-id', async (req, res, params) => {
  if (!rateLimit(req, 'contentid', 10, 60 * 60 * 1000)) return sendJSON(res, 429, { error: 'Ya enviaste varios reportes. Espera un rato.' });
  const order = findOrderByBuyerToken(params.token);
  if (!order || order.status !== 'approved') return sendJSON(res, 404, { error: 'Esta compra no existe o todavía no fue aprobada' });
  let d;
  try { d = jsonObjeto((await readBody(req, 4096)).toString('utf8') || '{}'); } catch { return sendJSON(res, 400, { error: 'Solicitud inválida' }); }
  const plataforma = PLATAFORMAS_CID.includes(d.plataforma) ? d.plataforma : '';
  const reclamante = limpiarTexto(d.reclamante, 150);
  if (!plataforma) return sendJSON(res, 400, { error: 'Elige dónde te saltó el reclamo.' });
  if (reclamante.length < 2) return sendJSON(res, 400, { error: 'Escribe quién hizo el reclamo (aparece en el aviso de derechos de autor).' });
  const enlace = limpiarTexto(d.enlace, 300);
  const detalle = limpiarTexto(d.detalle, 800);
  db.prepare('INSERT INTO reclamos_cid (order_id, track_id, producer_id, track_title, plataforma, reclamante, enlace, detalle) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(order.id, order.track_id, order.producer_id || null, order.track_title, plataforma, reclamante, enlace, detalle);
  anotar(order.producer_id, 'Un comprador reportó un reclamo de Content ID', `«${order.track_title}» · ${etiquetaLicencia(order.license_type, order.terms_v)} · en ${plataforma} · reclama: ${reclamante}. Si el reclamo es tuyo o de tu distribuidora, libéralo: el comprador tiene licencia.`, order.track_id);
  sendJSON(res, 201, { ok: true, cartaUrl: `/api/purchase/${order.buyer_token}/carta-content-id`, adminPhone: telefonoAdmin() });
});

route('GET', '/api/admin/reclamos-cid', (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const filas = db.prepare(`SELECT r.*, o.buyer_name, o.buyer_phone, o.license_type, o.terms_v, o.certificate_id, o.control_code, p.name as producer_name, p.contact_phone as producer_phone
    FROM reclamos_cid r LEFT JOIN orders o ON o.id = r.order_id LEFT JOIN producers p ON p.id = r.producer_id
    ORDER BY CASE r.estado WHEN 'abierto' THEN 0 ELSE 1 END, r.id DESC LIMIT 300`).all()
    .map(r => ({ ...r, licencia: etiquetaLicencia(r.license_type, r.terms_v), productor: r.producer_name || nombreAdmin() }));
  sendJSON(res, 200, { reclamos: filas, abiertos: filas.filter(r => r.estado === 'abierto').length });
});
route('POST', '/api/admin/reclamos-cid/:id/resolver', async (req, res, params) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const r = db.prepare('SELECT * FROM reclamos_cid WHERE id = ?').get(params.id);
  if (!r) return sendJSON(res, 404, { error: 'Reporte no encontrado' });
  let d = {};
  try { d = jsonObjeto((await readBody(req, 2048)).toString('utf8') || '{}'); } catch { /* nada */ }
  const nota = limpiarTexto(d.nota, 300);
  if (nota.length < 5) return sendJSON(res, 400, { error: 'Escribe cómo se resolvió (lo ve el comprador).' });
  db.prepare("UPDATE reclamos_cid SET estado = 'resuelto', nota = ?, resuelto_at = datetime('now') WHERE id = ?").run(nota, r.id);
  anotar(r.producer_id, 'Cerró un reclamo de Content ID de tu obra', `«${r.track_title}» · ${nota}`, r.track_id);
  sendJSON(res, 200, { ok: true });
});

// ---------- Venta monetizable: verificación AudD por plan ----------
// Reglas (noviembre de 2026):
//  - Ninguna licencia monetizable se vende sin la verificación AudD aprobada (o la revisión manual del admin).
//  - Pro y Studio se verifican solos al subir, con un cupo al mes (Pro 50, Studio 150). Agotado el cupo,
//    el beat espera al mes siguiente o el productor paga una verificación extra.
//  - Free no se verifica solo: para vender la Básica monetizable paga la pre-verificación y sube el WAV sin tag.
//    Si no la pagó, el artista puede pagarla al comprar (suplemento): nunca se cobra dos veces por el mismo beat.
//  - Si no es original: no se vende monetizable; el productor recibe un crédito para verificar otro beat
//    (o pide la revisión manual). Si falla por un error técnico, la verificación se repite sin cobrar.
const NOTA_FREE_SIN_AUDD = 'Plan Free: AudD revisa el beat cuando se paga la verificación';
const NOTA_EN_COLA = 'En cola: se agotó el cupo de verificaciones AudD del mes';
const filaOriginalidad = (id) => db.prepare('SELECT * FROM originalidad WHERE track_id = ?').get(id);
const inicioDeMes = () => { const d = new Date(); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString().slice(0, 19).replace('T', ' '); };

// cuántas verificaciones automáticas del cupo usó el productor este mes (las pagadas aparte no cuentan)
function cupoAudd(producerId) {
  const full = producerFull(producerId);
  const k = planClave(full);
  const cap = PRODUCER_PLANS[k].auddMes || 0;
  const usados = db.prepare(`SELECT COUNT(*) as c FROM originalidad o JOIN tracks t ON t.id = o.track_id
    WHERE t.producer_id = ? AND t.verif_pagada = 0 AND o.audd_at >= ?`).get(producerId, inicioDeMes()).c;
  return { plan: k, cap, usados, quedan: Math.max(0, cap - usados) };
}

// ¿Este beat se manda a AudD ahora? Devuelve { ok } o { ok: false, nota }
function decisionAudd(t, o) {
  if (t.is_playlist) return { ok: false, nota: 'Playlist: no se vende, no pasa por AudD' };
  if (!t.producer_id) return { ok: true };
  if (o && o.audd_at) return { ok: true };             // ya se verificó antes: repetir no gasta cupo ni se cobra
  if (t.verif_pagada) return { ok: true };
  if (t.is_pack) return { ok: true };
  const c = cupoAudd(t.producer_id);
  if (c.usados < c.cap) return { ok: true };
  return { ok: false, nota: `${NOTA_EN_COLA} (${c.cap}). Se verifica el mes que viene${c.plan === 'free' ? '' : ', o paga una verificación extra'}.` };
}

// Estado de la venta monetizable de un beat:
//  'aprobada' | 'rechazada' | 'verificando' | 'en_cola' | 'sin_verificar'
function estadoMonet(t, o) {
  if (o === undefined) o = filaOriginalidad(t.id);
  if (o && o.override_motivo) return 'aprobada';     // revisión manual del administrador
  if (!o || o.estado === 'pendiente') return 'verificando';
  if (o.estado === 'coincidencias') return 'rechazada';
  if (o.estado === 'limpio' && o.servicio === 'AudD') return 'aprobada';
  if (String(o.error || '').startsWith(NOTA_EN_COLA)) return 'en_cola';
  if (String(o.error || '').startsWith(NOTA_FREE_SIN_AUDD) && !t.verif_pagada) return 'sin_verificar';
  return 'verificando';                               // AudD sin responder, error técnico o pagada y en curso
}

// Qué ve el comprador en cada licencia: 'ok' | 'verificando' | 'suplemento' | null (no se ofrece)
function estadoLicenciaVenta(t, tipo, o) {
  if (tipo === 'practice') return null;               // la Básica práctica ya no se vende
  if (!MONETIZABLES.includes(tipo)) return 'ok';
  const e = estadoMonet(t, o);
  if (e === 'rechazada') return null;
  if (e === 'aprobada') return tipo === 'basic' && t.producer_id && !archivoExiste(t.wav_filename) ? 'verificando' : 'ok';
  if (e === 'sin_verificar') return tipo === 'basic' ? 'suplemento' : null;
  return 'verificando';
}
function basicaUnicaVendida(trackId) {
  return Boolean(db.prepare("SELECT 1 FROM orders WHERE track_id = ? AND license_type = 'basic' AND terms_v >= 2 AND status = 'approved'").get(trackId));
}

// vuelve a calcular la etiqueta de precio con las licencias que quedan
function recalcularPrecio(trackId) {
  const lic = getTrackLicenses(trackId);
  const precios = Object.fromEntries(LICENSE_TYPES.map(k => [k, 0]));
  lic.forEach(l => { precios[l.license_type] = l.price_cup; });
  const v = validateLicenseCombination(precios);
  if (!v.ok) {
    // si solo queda la Básica práctica gratis, el beat sigue en la tienda para descargar la demo
    const soloDemo = lic.some(l => l.license_type === 'practice');
    db.prepare('UPDATE tracks SET price_label = ?, price_cup = 0, for_sale = ? WHERE id = ?').run(soloDemo ? 'Demo gratis' : '', soloDemo ? 1 : 0, trackId);
    return;
  }
  const { lowest, label } = etiquetaPrecio(precios, v);
  db.prepare('UPDATE tracks SET price_label = ?, price_cup = ?, for_sale = 1 WHERE id = ?').run(label, lowest, trackId);
}

// ---- Demo de 1 minuto de la Básica práctica (se hace en segundo plano, de a una) ----
const demosEnCola = new Set();
let colaDemos = Promise.resolve();
function programarDemo(trackId) {
  if (!trackId || demosEnCola.has(trackId)) return;
  demosEnCola.add(trackId);
  colaDemos = colaDemos.then(() => generarDemo(trackId))
    .catch((e) => console.error(`Demo de la pista ${trackId}:`, e.message))
    .then(() => { demosEnCola.delete(trackId); });
}
async function generarDemo(id) {
  const t = db.prepare('SELECT id, master_filename, mp3_filename, tagwav_filename, demo_filename, demo_wav_filename FROM tracks WHERE id = ?').get(id);
  if (!t) return;
  const fuente = [t.master_filename, t.mp3_filename].find(archivoExiste);
  if (!fuente) return;
  const mp3 = `demo-${crypto.randomUUID()}.mp3`;
  await conMaestro(fuente, (src) => cortarDemo(src, path.join(UPLOADS_MASTERS, mp3), 60));
  let wav = '';
  if (archivoExiste(t.tagwav_filename)) {
    wav = `demo-${crypto.randomUUID()}.wav`;
    try { await conMaestro(t.tagwav_filename, (src) => cortarDemo(src, path.join(UPLOADS_MASTERS, wav), 60)); }
    catch (e) { wav = ''; console.error(`Demo WAV de la pista ${id}:`, e.message); }
  }
  db.prepare('UPDATE tracks SET demo_filename = ?, demo_wav_filename = ? WHERE id = ?').run(mp3, wav, id);
  for (const viejo of [t.demo_filename, t.demo_wav_filename]) { if (viejo) borrarMaestro(viejo); }
}
function completarDemos() {
  for (const r of db.prepare("SELECT DISTINCT l.track_id as id FROM track_licenses l JOIN tracks t ON t.id = l.track_id WHERE l.license_type = 'practice' AND COALESCE(t.demo_filename, '') = '' LIMIT 20").all()) programarDemo(r.id);
}
setTimeout(completarDemos, 8000).unref();
setInterval(completarDemos, 10 * 60 * 1000).unref();

// Copia de la demo con la marca invisible (comprador y número de licencia en los metadatos), una por pedido
const marcasEnCurso = new Set();
function nombreEntrega(orderId, ext) { return `entrega-${orderId}-demo${ext}`; }
async function prepararEntregaPractica(orderId) {
  if (marcasEnCurso.has(orderId)) return;
  marcasEnCurso.add(orderId);
  try {
    const o = db.prepare('SELECT o.id, o.track_id, o.certificate_id, o.buyer_name, o.license_type, o.terms_v, t.title, t.demo_filename, t.demo_wav_filename, p.name as producer_name FROM orders o JOIN tracks t ON t.id = o.track_id LEFT JOIN producers p ON p.id = t.producer_id WHERE o.id = ?').get(orderId);
    if (!o || o.license_type !== 'practice' || !o.certificate_id) return;
    const comentario = `Zona Beats · Licencia Básica Práctica ${o.certificate_id} · ${o.buyer_name} · no monetizable`;
    for (const [f, ext] of [[o.demo_filename, '.mp3'], [o.demo_wav_filename, '.wav']]) {
      if (!archivoExiste(f)) continue;
      const destino = path.join(UPLOADS_MASTERS, nombreEntrega(o.id, ext));
      if (archivoExiste(nombreEntrega(o.id, ext))) continue;
      const tmp = destino + '.tmp' + ext;
      try {
        await conMaestro(f, (src) => marcarEntrega(src, tmp, { comentario, titulo: `${o.title} (demo)`, artista: o.producer_name || nombreAdmin() }));
        fs.renameSync(tmp, destino);
      } catch (e) { try { fs.unlinkSync(tmp); } catch { /* nada */ } console.error(`Marca de la entrega ${o.id}:`, e.message); }
    }
  } finally { marcasEnCurso.delete(orderId); }
}

// ---- Marca de agua forense (planes Free y Studio) ----
// Cada pedido monetizable recibe su propia copia del WAV y del MP3 con el código del pedido escondido en el sonido.
function secretoForense() {
  const f = db.prepare("SELECT valor FROM app_secrets WHERE clave = 'forense_secreto'").get();
  if (f) return f.valor;
  const s = crypto.randomBytes(32).toString('hex');
  db.prepare("INSERT OR IGNORE INTO app_secrets (clave, valor) VALUES ('forense_secreto', ?)").run(s);
  return db.prepare("SELECT valor FROM app_secrets WHERE clave = 'forense_secreto'").get().valor;
}
const codigoForense = (orderId) => 'pedido-' + orderId;
function llevaForense(order) {
  if (Number(order.terms_v) < 2 || !MONETIZABLES.includes(order.license_type) || !order.producer_id) return false;
  const plan = PRODUCER_PLANS[planClave(producerFull(order.producer_id))];
  if (!plan || !plan.forense) return false;
  const t = db.prepare('SELECT wav_filename FROM tracks WHERE id = ?').get(order.track_id);
  return Boolean(t && archivoExiste(t.wav_filename));
}
const forenseEnCola = new Set();
let colaForense = Promise.resolve();
function programarForense(orderId) {
  if (forenseEnCola.has(orderId)) return;
  forenseEnCola.add(orderId);
  colaForense = colaForense.then(() => generarForense(orderId))
    .catch((e) => console.error(`Marca forense del pedido ${orderId}:`, e.message))
    .then(() => { forenseEnCola.delete(orderId); });
}
async function generarForense(orderId) {
  const o = db.prepare('SELECT o.*, t.wav_filename, t.title FROM orders o JOIN tracks t ON t.id = o.track_id WHERE o.id = ?').get(orderId);
  if (!o || o.forense !== 'pendiente') return;
  const wav = `forense-${o.id}-${crypto.randomUUID()}.wav`, mp3 = wav.replace(/\.wav$/, '.mp3');
  const pw = path.join(UPLOADS_MASTERS, wav), pm = path.join(UPLOADS_MASTERS, mp3);
  try {
    await conCupoAudio(async () => {
      await conMaestro(o.wav_filename, (src) => forense.marcar(src, pw, { secreto: secretoForense(), codigo: codigoForense(o.id) }));
      await transcodificarMp3(pw, pm, 320);
    });
    db.prepare("UPDATE orders SET forense = 'lista', forense_wav = ?, forense_mp3 = ?, forense_at = datetime('now') WHERE id = ?").run(wav, mp3, o.id);
  } catch (e) {
    for (const p of [pw, pm]) fs.promises.unlink(p).catch(() => {});
    // si no se pudo marcar, se entrega el archivo normal para no dejar al artista sin su compra
    db.prepare("UPDATE orders SET forense = 'error' WHERE id = ?").run(o.id);
    throw e;
  }
}
// Las copias marcadas pesan como el beat entero: si nadie las bajó en 30 días se archivan (se borran)
// y, si el comprador vuelve, se crean otra vez con la misma marca (sale siempre del número de pedido).
const DIAS_COPIA_FORENSE = Math.max(1, Number(process.env.ZB_DIAS_COPIA_FORENSE) || 30);
// pedidos cuya marca vale para rastrear (aunque la copia esté archivada o rehaciéndose)
const FORENSE_CON_MARCA = "('lista', 'archivada', 'pendiente')";
function rehacerForense(orderId) {
  // sin el WAV original a mano (p. ej. el bucket se desconectó) no se intenta: así no termina en «error»
  // y entregando el original sin marca; queda archivada y se rehace cuando el archivo vuelva a estar.
  const t = db.prepare('SELECT t.wav_filename FROM orders o JOIN tracks t ON t.id = o.track_id WHERE o.id = ?').get(orderId);
  if (!t || !archivoExiste(t.wav_filename)) return;
  const r = db.prepare("UPDATE orders SET forense = 'pendiente', forense_wav = '', forense_mp3 = '' WHERE id = ? AND forense IN ('lista', 'archivada')").run(orderId);
  if (r.changes) programarForense(orderId);
}
function archivarCopiasForenses() {
  const dias = `-${DIAS_COPIA_FORENSE} days`;
  const viejas = db.prepare(`SELECT id, forense_wav, forense_mp3 FROM orders o WHERE forense = 'lista'
      AND COALESCE(NULLIF(forense_at, ''), NULLIF(approved_at, ''), created_at) < datetime('now', ?)
      AND NOT EXISTS (SELECT 1 FROM descargas d WHERE d.order_id = o.id AND d.created_at >= datetime('now', ?))
      LIMIT 200`).all(dias, dias);
  for (const o of viejas) {
    db.prepare("UPDATE orders SET forense = 'archivada', forense_wav = '', forense_mp3 = '' WHERE id = ? AND forense = 'lista'").run(o.id);
    borrarMaestro(o.forense_wav);
    borrarMaestro(o.forense_mp3);
  }
  if (viejas.length) console.log(`Copias con marca forense archivadas: ${viejas.length}`);
}
setTimeout(archivarCopiasForenses, 60 * 1000).unref();
setInterval(archivarCopiasForenses, Math.max(5, Number(process.env.ZB_ARCHIVAR_CADA_SEG) || 6 * 3600) * 1000).unref();

// al arrancar: lo que quedó a medias
function completarForense() {
  for (const r of db.prepare("SELECT id FROM orders WHERE forense = 'pendiente' AND status = 'approved' LIMIT 50").all()) programarForense(r.id);
}
setTimeout(completarForense, 5000).unref();

// ¿De qué pedido salió este archivo? Busca el beat por su huella (si no se indica) y lee la marca.
async function rastrearArchivo(archivo, trackId) {
  let track = trackId ? db.prepare('SELECT id, title, wav_filename, producer_id FROM tracks WHERE id = ?').get(trackId) : null;
  let similitud = null;
  if (!track) {
    const h = await originalidad.huella(archivo);
    let mejor = null;
    for (const r of db.prepare(`SELECT DISTINCT o.track_id, g.huella FROM orders o JOIN originalidad g ON g.track_id = o.track_id
      WHERE o.forense IN ${FORENSE_CON_MARCA} AND g.huella != ''`).all()) {
      const c = originalidad.comparar(h, originalidad.deTexto(r.huella));
      if (!mejor || c.similitud > mejor.similitud) mejor = { trackId: r.track_id, similitud: c.similitud };
    }
    if (!mejor || mejor.similitud < UMBRAL_MISMO_AUDIO) return { encontrado: false, motivo: 'No se parece a ningún beat vendido con marca forense.' };
    track = db.prepare('SELECT id, title, wav_filename, producer_id FROM tracks WHERE id = ?').get(mejor.trackId);
    similitud = Math.round(mejor.similitud * 100);
  }
  if (!track) return { encontrado: false, motivo: 'Beat no encontrado.' };
  const pedidos = db.prepare(`SELECT id, control_code, buyer_name, buyer_phone, license_type, terms_v, certificate_id, approved_at, created_at FROM orders WHERE track_id = ? AND forense IN ${FORENSE_CON_MARCA}`).all(track.id);
  const beat = { id: track.id, titulo: track.title, similitud };
  if (!pedidos.length) return { encontrado: false, beat, motivo: 'Este beat no tiene ventas con marca forense.' };
  if (!archivoExiste(track.wav_filename)) return { encontrado: false, beat, motivo: 'Falta el WAV original del beat para comparar.' };
  const r = await conCupoAudio(() => conMaestro(track.wav_filename, (original) => forense.detectar(original, archivo, { secreto: secretoForense(), codigos: pedidos.map(p => codigoForense(p.id)) })));
  const porCodigo = new Map(pedidos.map(p => [codigoForense(p.id), p]));
  const fila = (x) => { const p = porCodigo.get(x.codigo); return { pedido: codigoPedido(p), comprador: p.buyer_name, telefono: p.buyer_phone, licencia: etiquetaLicencia(p.license_type, p.terms_v), certificado: p.certificate_id, fecha: normalizarFecha(p.approved_at || p.created_at), confianza: Math.round(x.z) }; };
  return { encontrado: Boolean(r.encontrado), beat, pedido: r.encontrado ? fila(r.resultados[0]) : null,
    candidatos: r.resultados.slice(0, 5).map(fila), segundosAnalizados: r.segundosAnalizados, desdeSegundo: r.desplazamientoSeg };
}

// Panel: el administrador sube un archivo sospechoso y la app dice de qué compra salió
route('POST', '/api/admin/forense/rastrear', async (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  let d;
  try { d = jsonObjeto((await readBody(req, 4096)).toString('utf8') || '{}'); } catch { return sendJSON(res, 400, { error: 'Solicitud inválida' }); }
  let up;
  try { up = tomarSubida(d.uploadId, 'admin', 'audio'); } catch (err) { return sendJSON(res, err.status || 400, { error: err.error || 'Falta el archivo' }); }
  if (!up) return sendJSON(res, 400, { error: 'Sube el archivo que quieres rastrear.' });
  try {
    const r = await rastrearArchivo(up.path, Number(d.trackId) || 0);
    sendJSON(res, 200, r);
  } catch (e) {
    sendJSON(res, 400, { error: 'No se pudo analizar el archivo: ' + String(e.message || e).slice(0, 200) });
  } finally {
    fs.promises.unlink(up.path).catch(() => {});
    db.prepare('DELETE FROM uploads WHERE id = ?').run(up.id);
  }
});

// Si un beat que se sube coincide con otro vendido con marca forense, se lee la marca sola:
// así el administrador ve de qué compra salió la copia que intentan volver a vender.
async function revisarFiltracion(trackId, internas) {
  const vendidos = internas.filter(x => db.prepare(`SELECT 1 FROM orders WHERE track_id = ? AND forense IN ${FORENSE_CON_MARCA}`).get(x.trackId));
  if (!vendidos.length) return;
  const t = db.prepare('SELECT * FROM tracks WHERE id = ?').get(trackId);
  if (!t) return;
  // se prueba con cada archivo que subió (el audio principal y el WAV pueden venir de copias distintas)
  const archivos = [...new Set([t.master_filename, t.mp3_filename, t.wav_filename].filter(Boolean))].filter(archivoExiste);
  for (const v of vendidos) {
    for (const nombre of archivos) {
      try {
        const r = await conMaestro(nombre, (archivo) => rastrearArchivo(archivo, v.trackId));
        if (r.encontrado) {
          db.prepare('UPDATE originalidad SET forense_json = ? WHERE track_id = ?').run(JSON.stringify({ beatOriginal: r.beat, pedido: r.pedido }), trackId);
          return;
        }
      } catch (e) { console.error(`Rastreo forense de la pista ${trackId}:`, e.message); }
    }
  }
}

// ---- Qué pasa cuando termina una verificación ----
function alTerminarVerificacion(trackId) {
  const t = db.prepare('SELECT * FROM tracks WHERE id = ?').get(trackId);
  if (!t) return;
  const o = filaOriginalidad(trackId);
  const e = estadoMonet(t, o);
  const v = db.prepare("SELECT * FROM verificaciones WHERE track_id = ? AND status = 'approved' AND resultado = '' ORDER BY id DESC LIMIT 1").get(trackId);
  if (e === 'aprobada') {
    if (v) db.prepare("UPDATE verificaciones SET resultado = 'ok', resolved_at = datetime('now') WHERE id = ?").run(v.id);
    if (v) anotar(t.producer_id, 'Verificación AudD aprobada', `«${t.title}» ya se puede vender con licencia monetizable`, t.id, 60);
    // pedidos de artistas que pagaron la verificación: se entregan solos si ya está el WAV sin tag
    if (!t.producer_id || archivoExiste(t.wav_filename)) {
      for (const ord of db.prepare("SELECT * FROM orders WHERE track_id = ? AND status = 'pending' AND verif_pago_ok = 1").all(trackId)) {
        const r = aprobarPedido(ord, '');
        if (r.status === 200) anotar(t.producer_id, 'Venta entregada tras la verificación', `«${t.title}» · ${etiquetaLicencia(ord.license_type, ord.terms_v)} · ${ord.price_label}`, t.id);
      }
    }
  } else if (e === 'rechazada' && v) {
    const credito = v.metodo !== 'artista' ? 'disponible' : '';
    db.prepare("UPDATE verificaciones SET resultado = 'no_original', credito = ?, resolved_at = datetime('now') WHERE id = ?").run(credito, v.id);
    anotar(t.producer_id, 'Verificación AudD: no se puede vender monetizable', `«${t.title}» tiene coincidencias.` +
      (credito ? ' Te queda un crédito para verificar otro beat (sin reembolso en efectivo), o pide la revisión manual.' : ' El administrador lo revisa a mano.'), t.id);
    db.prepare("UPDATE orders SET verif_estado = 'fallo' WHERE track_id = ? AND status = 'pending' AND verif_pago_ok = 1").run(trackId);
  }
}

// marca el beat como pagado (por el productor o por un artista) y lo manda a AudD
function marcarVerifPagada(trackId, pagador) {
  db.prepare("UPDATE tracks SET verif_pagada = 1, verif_pagador = ? WHERE id = ?").run(pagador, trackId);
  programarOriginalidad(trackId);
}

// Guarda el WAV sin tag del beat completo (Free) y saca de él el MP3 sin tag de entrega
async function guardarWavSinTag(track, up) {
  const nombre = moverSubida(up, UPLOADS_MASTERS, 'wav-');
  const h = await hashArchivo(path.join(UPLOADS_MASTERS, nombre));
  const viejo = db.prepare('SELECT wav_filename, mon_mp3_filename FROM tracks WHERE id = ?').get(track.id);
  db.prepare('UPDATE tracks SET wav_filename = ?, wav_hash = ? WHERE id = ?').run(nombre, h, track.id);
  agregarHuellaRegistro(track.id, 'WAV sin tag', h);
  const mp3 = `mp3mon-${crypto.randomUUID()}.mp3`;
  try {
    await conCupoAudio(() => transcodificarMp3(path.join(UPLOADS_MASTERS, nombre), path.join(UPLOADS_MASTERS, mp3), 320));
    db.prepare('UPDATE tracks SET mon_mp3_filename = ? WHERE id = ?').run(mp3, track.id);
  } catch (e) { console.error('MP3 sin tag:', e.message); }
  if (viejo) {
    for (const f of [viejo.wav_filename, viejo.mon_mp3_filename]) if (f && f !== nombre) borrarMaestro(f);
  }
}

function creditosVerificacion(producerId) {
  return db.prepare("SELECT COUNT(*) as c FROM verificaciones WHERE producer_id = ? AND credito = 'disponible'").get(producerId).c;
}
// lo que el productor ve de la verificación de un beat suyo
function monetDePista(t, full) {
  if (t.is_playlist || t.is_pack) return null;
  const o = filaOriginalidad(t.id);
  const e = estadoMonet(t, o);
  const pendiente = db.prepare("SELECT id FROM verificaciones WHERE track_id = ? AND status = 'pending'").get(t.id);
  const k = planClave(full);
  const ofreceBasica = Boolean(db.prepare("SELECT 1 FROM track_licenses WHERE track_id = ? AND license_type = 'basic'").get(t.id));
  const puedePagar = !t.verif_pagada && !pendiente && !t.sold && t.approval_status !== 'rejected' &&
    (k === 'pro' || k === 'studio') && e === 'en_cola';
  return {
    estado: e, pagada: Boolean(t.verif_pagada), pagador: t.verif_pagador || '', enRevisionPago: Boolean(pendiente),
    puedePagar, ofreceBasica, wavSinTag: archivoExiste(t.wav_filename),
    // plan Free: sin el WAV sin tag no se puede vender (beats de antes, pausados)
    faltaWav: k === 'free' && !t.sold && !archivoExiste(t.wav_filename),
    puedeRevisionManual: e === 'rechazada',
  };
}

// ---- Productor: pagar la verificación ----
route('GET', '/api/producer/verificaciones', (req, res) => {
  const producer = getAuthedProducer(req);
  if (!producer) return sendJSON(res, 401, { error: 'No autorizado' });
  const lista = db.prepare(`SELECT v.id, v.track_id, v.monto_cup, v.metodo, v.currency, v.status, v.reject_reason, v.resultado, v.credito, v.created_at, v.resolved_at, t.title
    FROM verificaciones v LEFT JOIN tracks t ON t.id = v.track_id WHERE v.producer_id = ? ORDER BY v.id DESC LIMIT 100`).all(producer.id)
    .map(v => ({ ...v, created_at: normalizarFecha(v.created_at), resolved_at: normalizarFecha(v.resolved_at) }));
  sendJSON(res, 200, { precio: precioVerificacion(), creditos: creditosVerificacion(producer.id), cupo: cupoAudd(producer.id), lista, externoActivo: originalidad.externoActivo() });
});

route('POST', '/api/producer/verificaciones', async (req, res) => {
  const producer = getAuthedProducer(req);
  if (!producer) return sendJSON(res, 401, { error: 'No autorizado' });
  if (!rateLimit(req, 'comprobantes', 30, 60 * 60 * 1000)) return sendJSON(res, 429, { error: 'Demasiados pedidos seguidos. Espera un rato.' });
  const bm = (req.headers['content-type'] || '').match(/boundary=(.+)$/);
  if (!bm) return sendJSON(res, 400, { error: 'Falta boundary multipart' });
  let buffer;
  try { buffer = await readBody(req, MAX_RECEIPT_BYTES + 1024 * 20); }
  catch { return sendJSON(res, 413, { error: 'La imagen del comprobante es demasiado grande (máx 12MB)' }); }
  const fields = {};
  let receiptPart = null;
  for (const part of parseMultipart(buffer, bm[1])) {
    if (part.filename && part.name === 'receipt') receiptPart = part;
    else if (part.name) fields[part.name] = part.data.toString('utf8');
  }
  const full = producerFull(producer.id);
  const t = db.prepare('SELECT * FROM tracks WHERE id = ? AND producer_id = ?').get(Number(fields.trackId), producer.id);
  if (!t) return sendJSON(res, 404, { error: 'Beat no encontrado' });
  const m = monetDePista(t, full);
  if (!m) return sendJSON(res, 400, { error: 'Esta obra no necesita verificación para venderse.' });
  if (t.verif_pagada) return sendJSON(res, 409, { error: 'La verificación de este beat ya está pagada: nunca se cobra dos veces.' });
  if (m.enRevisionPago) return sendJSON(res, 409, { error: 'Ya enviaste el pago de esta verificación: espera a que el administrador lo confirme.' });
  if (!m.puedePagar) {
    return sendJSON(res, 409, { error: m.estado === 'aprobada' ? 'Este beat ya tiene la verificación aprobada.'
      : m.estado === 'rechazada' ? 'Este beat no pasó la verificación. Puedes pedir la revisión manual.'
      : 'Este beat ya se está verificando.' });
  }
  const k = planClave(full);
  // Free: hace falta el WAV sin tag del beat completo (es lo que se verifica y lo que se entrega)
  let wav = null;
  if (k === 'free' && !archivoExiste(t.wav_filename)) {
    try { wav = tomarSubida(fields.wavUploadId, `p:${producer.id}`, 'wav'); } catch (err) { return sendJSON(res, err.status || 400, { error: err.error || 'Falta el WAV' }); }
    if (!wav) return sendJSON(res, 400, { error: 'Sube el WAV sin tag del beat completo: es lo que se verifica y lo que recibe el artista.' });
    const fw = await formatoAudio(wav.path);
    if (fw !== null && !/(^|,)wav(,|$)/.test(fw)) return sendJSON(res, 400, { error: 'Ese archivo no es un WAV de verdad. Sube el WAV original del beat.' });
  }
  const metodo = ['saldo', 'credito', 'comprobante'].includes(fields.metodo) ? fields.metodo : 'comprobante';
  const precio = precioVerificacion();
  let filaCredito = null, costo = null, moneda = 'CUP', receiptFilename = '';
  if (metodo === 'credito') {
    filaCredito = db.prepare("SELECT id FROM verificaciones WHERE producer_id = ? AND credito = 'disponible' ORDER BY id ASC LIMIT 1").get(producer.id);
    if (!filaCredito) return sendJSON(res, 400, { error: 'No tienes créditos de verificación.' });
  } else if (metodo === 'saldo') {
    moneda = limpiarTexto(fields.wallet || 'CUP', 30) || 'CUP';
    costo = costoPlanEn(precio, moneda);
    if (!costo.ok) return sendJSON(res, 400, { error: 'Moneda no disponible. Elige otro saldo.' });
    acreditarBonos(producer.id);
    const b = saldoDisponible(producer.id).billeteras.find(x => x.code === moneda);
    if (!b || b.unidades + 1e-9 < costo.unidades) {
      return sendJSON(res, 400, { error: `Tu saldo en ${etiquetaMoneda(moneda)} no alcanza: la verificación cuesta ${fmtMonto(costo.unidades, moneda)} y tienes ${fmtMonto(b ? b.unidades : 0, moneda)}.` });
    }
  } else {
    if (!receiptPart || !receiptPart.data.length) return sendJSON(res, 400, { error: 'Adjunta la foto del comprobante de pago' });
    const ext = safeExt(receiptPart.filename, '.jpg');
    if (!ALLOWED_IMAGE_EXT.includes(ext)) return sendJSON(res, 400, { error: 'El comprobante debe ser una imagen (JPG, PNG o WEBP)' });
    moneda = limpiarTexto(fields.currency || 'CUP', 30) || 'CUP';
    receiptFilename = `verif-${crypto.randomUUID()}${ext}`;
    fs.writeFileSync(path.join(UPLOADS_RECEIPTS, receiptFilename), receiptPart.data);
  }
  if (wav) {
    try { await guardarWavSinTag(t, wav); } catch (e) { console.error('WAV sin tag:', e.message); return sendJSON(res, 500, { error: 'No se pudo guardar el WAV. Inténtalo de nuevo.' }); }
  }
  const aprobada = metodo !== 'comprobante';
  const info = db.prepare(`INSERT INTO verificaciones (producer_id, track_id, monto_cup, metodo, currency, receipt_filename, status, resolved_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(producer.id, t.id, metodo === 'credito' ? 0 : precio, metodo, moneda, receiptFilename,
    aprobada ? 'approved' : 'pending', aprobada ? new Date().toISOString().slice(0, 19).replace('T', ' ') : '');
  if (metodo === 'credito') db.prepare("UPDATE verificaciones SET credito = 'usado', credito_usado_en = ? WHERE id = ?").run(t.id, filaCredito.id);
  if (metodo === 'saldo') {
    db.prepare("INSERT INTO producer_credits (producer_id, kind, amount_cup, detail, currency, amount_units) VALUES (?, 'verificacion', ?, ?, ?, ?)")
      .run(producer.id, -precio, `Verificación AudD de «${t.title}» pagada con tu saldo`, moneda, -costo.unidades);
  }
  if (aprobada) marcarVerifPagada(t.id, 'productor');
  sendJSON(res, 201, { ok: true, id: Number(info.lastInsertRowid), aprobada });
});

// El productor sube el WAV sin tag cuando un artista ya pagó la verificación (o para cambiarlo antes de vender)
// Muestra de 1 minuto de la tienda (plan Free), desde el segundo elegido. Sale del audio sin tag
// (con la marca de la plataforma si el plan la lleva) y reemplaza el preview de la pista.
async function regenerarMuestra(trackId, inicio) {
  const t = db.prepare('SELECT * FROM tracks WHERE id = ?').get(trackId);
  const k = t && t.producer_id ? planClave(producerFull(t.producer_id)) : '';
  const plan = PRODUCER_PLANS[k];
  if (!plan || !plan.muestraSegundos) return null;
  const nombreFuente = [t.wav_filename, t.master_filename, t.mp3_filename].find(archivoExiste);
  if (!nombreFuente) throw new Error('no se encontró el audio');
  return conMaestro(nombreFuente, (fuente) => regenerarMuestraDesde(t, plan, fuente, inicio));
}
async function regenerarMuestraDesde(t, plan, fuente, inicio) {
  const trackId = t.id;
  let dur = 0;
  try { dur = await getDurationSeconds(fuente); } catch { dur = Number(t.duration_seconds) || 0; }
  const st = Math.min(Math.max(0, Math.round(Number(inicio) || 0)), Math.max(0, Math.floor(dur - plan.muestraSegundos)));
  const wm = db.prepare('SELECT * FROM watermark_config WHERE id = 1').get();
  const tmp = path.join(UPLOADS_AUDIO, `tmp-${crypto.randomUUID()}.mp3`);
  const nuevo = `${crypto.randomUUID()}.mp3`;
  try {
    await conCupoAudio(async () => {
      if (plan.watermarkPreview && wm && wm.voice_filename) {
        await applyWatermark({ inputPath: fuente, watermarkPath: path.join(UPLOADS_WATERMARK, wm.voice_filename), outputPath: tmp,
          intervalSeconds: wm.interval_seconds, volume: wm.volume, kbps: 192 });
      } else await transcodificarMp3(fuente, tmp, 192);
      await cortarMuestra(tmp, path.join(UPLOADS_AUDIO, nuevo), st, plan.muestraSegundos);
    });
  } finally { fs.promises.unlink(tmp).catch(() => {}); }
  db.prepare('UPDATE tracks SET audio_filename = ?, muestra_inicio = ?, preview_marca = ? WHERE id = ?')
    .run(nuevo, st, plan.watermarkPreview && wm && wm.voice_filename ? 1 : 0, trackId);
  if (t.audio_filename && t.audio_filename !== nuevo) fs.promises.unlink(path.join(UPLOADS_AUDIO, t.audio_filename)).catch(() => {});
  return st;
}
const activosDe = (producerId, salvo = 0) => db.prepare("SELECT COUNT(*) as c FROM tracks WHERE producer_id = ? AND approval_status != 'rejected' AND sold = 0 AND is_pack = 0 AND id != ?").get(producerId, salvo).c;

// Plan Free: el productor sube el WAV sin tag (3 minutos como máximo) de un beat pausado o sin WAV.
// Se guarda, se rehace la muestra, se verifica con AudD y el beat vuelve a revisión (si le queda lugar).
route('POST', '/api/producer/tracks/:id/wav-sin-tag', async (req, res, params) => {
  const producer = getAuthedProducer(req);
  if (!producer) return sendJSON(res, 401, { error: 'No autorizado' });
  const t = db.prepare('SELECT * FROM tracks WHERE id = ? AND producer_id = ?').get(params.id, producer.id);
  if (!t) return sendJSON(res, 404, { error: 'Beat no encontrado' });
  if (t.sold || basicaUnicaVendida(t.id)) return sendJSON(res, 409, { error: 'La Básica monetizable de este beat ya se entregó.' });
  const full = producerFull(producer.id);
  const plan = getPlan(full);
  let d;
  try { d = jsonObjeto((await readBody(req, 4096)).toString('utf8') || '{}'); } catch { return sendJSON(res, 400, { error: 'Solicitud inválida' }); }
  let wav;
  try { wav = tomarSubida(d.wavUploadId, `p:${producer.id}`, 'wav'); } catch (err) { return sendJSON(res, err.status || 400, { error: err.error || 'Falta el WAV' }); }
  if (!wav) return sendJSON(res, 400, { error: 'Sube el WAV sin tag del beat completo.' });
  const fw = await formatoAudio(wav.path);
  if (fw !== null && !/(^|,)wav(,|$)/.test(fw)) return sendJSON(res, 400, { error: 'Ese archivo no es un WAV de verdad. Sube el WAV original del beat.' });
  const bits = await bitsWav(wav.path);
  if (bits && bits < 16) return sendJSON(res, 400, { error: `El WAV es de ${bits} bits: tiene que ser de 16 o, mejor, de 24 bits.` });
  if (plan.maxSegundos) {
    let seg = 0;
    try { seg = await getDurationSeconds(wav.path); } catch { seg = 0; }
    if (seg > plan.maxSegundos + 1) return sendJSON(res, 400, { error: `En el plan ${plan.label} cada beat dura como máximo ${plan.maxSegundos / 60} minutos (este dura ${formatoMinutos(seg)}).` });
  }
  try { await guardarWavSinTag(t, wav); } catch (e) { console.error('WAV sin tag:', e.message); return sendJSON(res, 500, { error: 'No se pudo guardar el WAV.' }); }
  try { await regenerarMuestra(t.id, d.muestraInicio !== undefined ? d.muestraInicio : Math.max(0, t.muestra_inicio)); } catch (e) { console.error('Muestra:', e.message); }
  let reactivado = false, aviso = '';
  if (t.pausa_free) {
    if (plan.maxBeats !== Infinity && activosDe(producer.id, t.id) >= plan.maxBeats) {
      aviso = `WAV guardado. El beat sigue pausado porque ya tienes ${plan.maxBeats} beats activos: elimina o pausa otro para activarlo.`;
    } else {
      db.prepare("UPDATE tracks SET approval_status = 'pending', rejection_reason = '', pausa_free = '' WHERE id = ?").run(t.id);
      reactivado = true;
    }
  }
  // el audio cambió: AudD lo escanea de nuevo (gratis para el productor)
  db.prepare("INSERT INTO originalidad (track_id, estado) VALUES (?, 'pendiente') ON CONFLICT(track_id) DO UPDATE SET estado = 'pendiente', error = ''").run(t.id);
  programarOriginalidad(t.id);
  if (bits === 16) aviso = (aviso ? aviso + ' ' : '') + 'Ojo: el WAV es de 16 bits; se recomienda de 24 bits.';
  sendJSON(res, 200, { ok: true, reactivado, aviso });
});

// El productor pide la revisión manual de un beat que AudD marcó
route('POST', '/api/producer/tracks/:id/revision-manual', (req, res, params) => {
  const producer = getAuthedProducer(req);
  if (!producer) return sendJSON(res, 401, { error: 'No autorizado' });
  const t = db.prepare('SELECT * FROM tracks WHERE id = ? AND producer_id = ?').get(params.id, producer.id);
  if (!t) return sendJSON(res, 404, { error: 'Beat no encontrado' });
  if (estadoMonet(t) !== 'rechazada') return sendJSON(res, 409, { error: 'Este beat no necesita revisión manual.' });
  anotar(producer.id, 'Pediste la revisión manual de la originalidad', `«${t.title}»: el administrador revisa las coincidencias`, t.id, 60);
  db.prepare("UPDATE originalidad SET estado_previo = 'revision_pedida' WHERE track_id = ? AND COALESCE(estado_previo, '') = ''").run(t.id);
  sendJSON(res, 200, { ok: true });
});

// ---- Panel: verificaciones pagadas por comprobante ----
route('GET', '/api/admin/verificaciones', (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const base = `SELECT v.*, t.title as track_title, COALESCE(p.name, '') as producer_name, p.contact_phone as producer_phone
    FROM verificaciones v LEFT JOIN tracks t ON t.id = v.track_id LEFT JOIN producers p ON p.id = v.producer_id`;
  const fix = (v) => ({ ...v, created_at: normalizarFecha(v.created_at), resolved_at: normalizarFecha(v.resolved_at) });
  sendJSON(res, 200, {
    precio: precioVerificacion(), sugeridos: preciosSugeridos(), rangosFree: RANGOS_FREE,
    cupos: { pro: PRODUCER_PLANS.pro.auddMes, studio: PRODUCER_PLANS.studio.auddMes },
    pendientes: db.prepare(base + " WHERE v.status = 'pending' ORDER BY v.id ASC").all().map(fix),
    historial: db.prepare(base + " WHERE v.status != 'pending' ORDER BY v.id DESC LIMIT 100").all().map(fix),
  });
});
route('GET', '/api/admin/verificaciones/:id/receipt', (req, res, params) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const r = db.prepare('SELECT receipt_filename FROM verificaciones WHERE id = ?').get(params.id);
  if (!r || !r.receipt_filename) return sendJSON(res, 404, { error: 'Comprobante no encontrado' });
  sendFile(res, path.join(UPLOADS_RECEIPTS, r.receipt_filename), contentTypeForImage(path.extname(r.receipt_filename).toLowerCase()));
});
route('POST', '/api/admin/verificaciones/:id/approve', (req, res, params) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const v = db.prepare('SELECT * FROM verificaciones WHERE id = ?').get(params.id);
  if (!v) return sendJSON(res, 404, { error: 'Pedido no encontrado' });
  if (v.status !== 'pending') return sendJSON(res, 409, { error: 'Este pedido ya fue respondido' });
  db.prepare("UPDATE verificaciones SET status = 'approved', resolved_at = datetime('now') WHERE id = ?").run(v.id);
  const t = db.prepare('SELECT id, title FROM tracks WHERE id = ?').get(v.track_id);
  if (t) {
    marcarVerifPagada(t.id, 'productor');
    anotar(v.producer_id, 'Confirmó el pago de tu verificación AudD', `«${t.title}» · se está verificando`, t.id);
  }
  sendJSON(res, 200, { ok: true });
});
route('POST', '/api/admin/verificaciones/:id/reject', async (req, res, params) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  let d = {};
  try { d = jsonObjeto((await readBody(req, 4096)).toString('utf8') || '{}'); } catch { d = {}; }
  const v = db.prepare('SELECT * FROM verificaciones WHERE id = ?').get(params.id);
  if (!v) return sendJSON(res, 404, { error: 'Pedido no encontrado' });
  if (v.status !== 'pending') return sendJSON(res, 409, { error: 'Este pedido ya fue respondido' });
  const motivo = limpiarTexto(d.reason, 300);
  db.prepare("UPDATE verificaciones SET status = 'rejected', reject_reason = ?, resolved_at = datetime('now') WHERE id = ?").run(motivo, v.id);
  const t = db.prepare('SELECT id, title FROM tracks WHERE id = ?').get(v.track_id);
  anotar(v.producer_id, 'Rechazó el pago de tu verificación AudD', `«${t ? t.title : 'beat'}»` + (motivo ? ` · motivo: ${motivo}` : ''), v.track_id);
  sendJSON(res, 200, { ok: true });
});
route('POST', '/api/admin/verificaciones/config', async (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  let d;
  try { d = jsonObjeto((await readBody(req, 4096)).toString('utf8') || '{}'); } catch { return sendJSON(res, 400, { error: 'Solicitud inválida' }); }
  const precio = parsePrecio(d.precio);
  if (!(precio > 0)) return sendJSON(res, 400, { error: 'Pon el precio de la verificación en CUP.' });
  const sug = {};
  for (const k of Object.keys(SUGERIDOS_FABRICA)) { const n = parsePrecio(d.sugeridos && d.sugeridos[k]); if (n > 0) sug[k] = n; }
  db.prepare('UPDATE platform_config SET verif_precio_cup = ?, precios_sugeridos_json = ? WHERE id = 1').run(precio, JSON.stringify(sug));
  sendJSON(res, 200, { ok: true, precio: precioVerificacion(), sugeridos: preciosSugeridos() });
});
// Revisión manual: el administrador aprueba la venta monetizable de un beat (por ejemplo sin AudD disponible,
// o tras revisar las coincidencias). Queda anotado con el motivo.
route('POST', '/api/admin/tracks/:id/monetizable', async (req, res, params) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  let d = {};
  try { d = jsonObjeto((await readBody(req, 4096)).toString('utf8') || '{}'); } catch { d = {}; }
  const t = db.prepare('SELECT * FROM tracks WHERE id = ?').get(params.id);
  if (!t) return sendJSON(res, 404, { error: 'No encontrada' });
  const motivo = limpiarTexto(d.motivo, 300);
  if (motivo.length < 10) return sendJSON(res, 400, { error: 'Escribe el motivo de la revisión manual (mínimo 10 caracteres).' });
  if (!filaOriginalidad(t.id)) db.prepare("INSERT OR IGNORE INTO originalidad (track_id, estado) VALUES (?, 'pendiente')").run(t.id);
  db.prepare("UPDATE originalidad SET override_motivo = ?, override_at = datetime('now') WHERE track_id = ?").run(motivo, t.id);
  // si el productor ya tenía un crédito por este beat y el admin lo aprueba, el crédito se anula (si no lo usó)
  db.prepare("UPDATE verificaciones SET credito = 'anulado', resultado = 'ok' WHERE track_id = ? AND credito = 'disponible'").run(t.id);
  anotar(t.producer_id, 'Aprobó a mano la venta monetizable de tu beat', `«${t.title}» · motivo: ${motivo}`, t.id);
  alTerminarVerificacion(t.id);
  sendJSON(res, 200, { ok: true, estado: estadoMonet(t) });
});

// ---- Migración única al modelo de licencias 2 ----
// Free: la Básica vieja (MP3 sin monetizar) pasa a ser la Básica práctica (precio dentro de 800–1200 CUP).
// Pro y Studio ya no venden Básica: se quita (si era la única licencia, el beat queda sin precio y se avisa).
// Los beats del administrador conservan su precio y pasan a práctica.
function migrarLicenciasV2() {
  if (db.prepare("SELECT 1 FROM app_secrets WHERE clave = 'mig_licencias_v2'").get()) return;
  db.exec('BEGIN');
  try {
    const filas = db.prepare("SELECT l.track_id, l.price_cup, t.producer_id, t.title FROM track_licenses l JOIN tracks t ON t.id = l.track_id WHERE l.license_type = 'basic'").all();
    const aDemo = [];
    for (const f of filas) {
      const k = f.producer_id ? planClave(producerFull(f.producer_id)) : 'admin';
      if (k === 'free' || k === 'admin') {
        const precio = 0;                              // la Básica práctica ahora es gratis
        if (db.prepare("SELECT 1 FROM track_licenses WHERE track_id = ? AND license_type = 'practice'").get(f.track_id)) {
          db.prepare("DELETE FROM track_licenses WHERE track_id = ? AND license_type = 'basic'").run(f.track_id);
        } else {
          db.prepare("UPDATE track_licenses SET license_type = 'practice', price_cup = ? WHERE track_id = ? AND license_type = 'basic'").run(precio, f.track_id);
        }
        aDemo.push(f.track_id);
        if (f.producer_id) anotar(f.producer_id, 'Tu Básica ahora es la Básica práctica', `«${f.title}»: demo de 1 minuto sin monetizar, gratis cuando el beat pase AudD. Pon precio a la Básica monetizable con «Editar».`, f.track_id);
      } else {
        db.prepare("DELETE FROM track_licenses WHERE track_id = ? AND license_type = 'basic'").run(f.track_id);
        anotar(f.producer_id, 'Tu plan ya no vende la Básica', `«${f.title}»: ${k === 'pro' ? 'el plan Pro vende la Premium' : 'el plan Studio vende Premium, Ilimitada y Exclusiva'}. Revisa sus precios con «Editar».`, f.track_id);
      }
      recalcularPrecio(f.track_id);
    }
    db.prepare("INSERT INTO app_secrets (clave, valor) VALUES ('mig_licencias_v2', datetime('now'))").run();
    db.exec('COMMIT');
    aDemo.forEach(programarDemo);
    if (filas.length) console.log(`Licencias 2: ${filas.length} licencia(s) Básica revisada(s)`);
  } catch (e) {
    db.exec('ROLLBACK');
    console.error('No se pudo pasar al modelo de licencias 2:', e.message);
  }
}

// ---- Migración única: la Básica práctica pasa a ser gratis ----
// Las prácticas con precio quedan a 0 CUP y todos los beats del plan Free ofrecen la demo gratis.
// Los pedidos de práctica ya vendidos conservan su licencia (si hay que devolver algo, se hace a mano).
function migrarPracticaGratis() {
  if (db.prepare("SELECT 1 FROM app_secrets WHERE clave = 'mig_practica_gratis'").get()) return;
  db.exec('BEGIN');
  try {
    const conPrecio = db.prepare("SELECT l.track_id, t.producer_id, t.title FROM track_licenses l JOIN tracks t ON t.id = l.track_id WHERE l.license_type = 'practice' AND l.price_cup > 0").all();
    db.prepare("UPDATE track_licenses SET price_cup = 0 WHERE license_type = 'practice'").run();
    const nuevas = [];
    for (const t of db.prepare("SELECT id, producer_id, title FROM tracks WHERE producer_id IS NOT NULL AND is_playlist = 0 AND is_pack = 0 AND is_exclusive = 0 AND sold = 0").all()) {
      if (planClave(producerFull(t.producer_id)) !== 'free') continue;
      if (db.prepare("SELECT 1 FROM track_licenses WHERE track_id = ? AND license_type = 'practice'").get(t.id)) continue;
      db.prepare("INSERT INTO track_licenses (track_id, license_type, price_cup) VALUES (?, 'practice', 0)").run(t.id);
      nuevas.push(t.id);
    }
    const tocadas = [...new Set([...conPrecio.map(f => f.track_id), ...nuevas])];
    tocadas.forEach(recalcularPrecio);
    for (const f of conPrecio) {
      if (!f.producer_id) continue;
      const sinBasica = !db.prepare("SELECT 1 FROM track_licenses WHERE track_id = ? AND license_type != 'practice'").get(f.track_id);
      anotar(f.producer_id, 'La Básica práctica ahora es gratis', `«${f.title}»: la demo de 1 minuto se descarga gratis cuando el beat pasa AudD. ` +
        (sinBasica ? 'Pon precio a la Básica monetizable (1 900–3 000 CUP) con «Editar» para ganar con este beat.' : 'Tus ventas siguen con la Básica monetizable.'), f.track_id);
    }
    db.prepare("INSERT INTO app_secrets (clave, valor) VALUES ('mig_practica_gratis', datetime('now'))").run();
    db.exec('COMMIT');
    tocadas.forEach(programarDemo);
    if (tocadas.length) console.log(`Práctica gratis: ${tocadas.length} beat(s) actualizados`);
  } catch (e) {
    db.exec('ROLLBACK');
    console.error('No se pudo pasar la Básica práctica a gratis:', e.message);
  }
}

// ---- Migración única: plan Free nuevo ----
// Se deja de vender la Básica práctica. Los beats Free que no cumplen (sin WAV sin tag o de más de 3 minutos)
// y los que pasan de 2 activos se pausan con aviso; los que quedan pasan a la muestra de 1 minuto y a AudD.
function migrarFreeV3() {
  if (db.prepare("SELECT 1 FROM app_secrets WHERE clave = 'mig_free_v3'").get()) return;
  const muestras = [];
  db.exec('BEGIN');
  try {
    const conPractica = db.prepare("SELECT DISTINCT track_id FROM track_licenses WHERE license_type = 'practice'").all().map(r => r.track_id);
    db.prepare("DELETE FROM track_licenses WHERE license_type = 'practice'").run();
    conPractica.forEach(recalcularPrecio);
    const plan = PRODUCER_PLANS.free;
    for (const p of db.prepare('SELECT id FROM producers').all()) {
      if (planClave(producerFull(p.id)) !== 'free') continue;
      const pistas = db.prepare("SELECT * FROM tracks WHERE producer_id = ? AND is_playlist = 0 AND is_pack = 0 AND sold = 0 AND approval_status != 'rejected' ORDER BY id DESC").all(p.id);
      let quedan = 0;
      for (const t of pistas) {
        const sinWav = !archivoExiste(t.wav_filename);
        const largo = Number(t.duration_seconds) > plan.maxSegundos + 1;
        let motivo = '';
        if (sinWav || largo) motivo = 'Pausado por el plan Free nuevo: ' + [sinWav ? 'sube el WAV sin tag' : '', largo ? `el beat dura más de ${plan.maxSegundos / 60} minutos` : ''].filter(Boolean).join(' y ') + '.';
        else if (quedan >= plan.maxBeats) motivo = `Pausado por el plan Free nuevo: máximo ${plan.maxBeats} beats activos.`;
        if (motivo) {
          db.prepare("UPDATE tracks SET approval_status = 'rejected', rejection_reason = ?, pausa_free = ? WHERE id = ?").run(motivo, largo ? 'largo' : (sinWav ? 'wav' : 'limite'), t.id);
          anotar(p.id, 'Tu beat quedó pausado', `«${t.title}» · ${motivo}` + (largo ? ' Súbelo de nuevo recortado (máx. 3 min), en WAV y MP3 sin tag.' : sinWav ? ' Hazlo desde «Mis beats» → «Subir WAV sin tag».' : ' Elimina o vende otro para activarlo.'), t.id);
        } else {
          quedan++;
          muestras.push(t.id);
          // AudD lo verifica gratis (ya no hace falta pagar la verificación en el plan Free)
          db.prepare("UPDATE originalidad SET estado = 'pendiente', error = '' WHERE track_id = ? AND audd_at = ''").run(t.id);
        }
      }
    }
    db.prepare("INSERT INTO app_secrets (clave, valor) VALUES ('mig_free_v3', datetime('now'))").run();
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    console.error('No se pudo pasar al plan Free nuevo:', e.message);
    return;
  }
  // la muestra de 1 minuto se hace en segundo plano
  (async () => { for (const id of muestras) { try { await regenerarMuestra(id, 0); } catch (e) { console.error(`Muestra de la pista ${id}:`, e.message); } } })();
}

// ---- Migración única: quien ya tiene un plan pagado vigente no arrastra el aviso de un pago rechazado antes ----
function migrarRechazoViejo() {
  if (db.prepare("SELECT 1 FROM app_secrets WHERE clave = 'mig_rechazo_viejo'").get()) return;
  const r = db.prepare(`UPDATE producers SET plan_set_at = datetime('now')
    WHERE plan != 'free' AND plan_paid_until >= date('now')
      AND (SELECT status FROM plan_requests q WHERE q.producer_id = producers.id ORDER BY q.id DESC LIMIT 1) = 'rejected'`).run();
  db.prepare("INSERT INTO app_secrets (clave, valor) VALUES ('mig_rechazo_viejo', datetime('now'))").run();
  if (r.changes) console.log(`Planes activados a mano: se limpió el aviso de rechazo de ${r.changes}`);
}

// ---- Migración única: las pistas del administrador dejan de vender la Básica ----
function migrarAdminSinBasica() {
  if (db.prepare("SELECT 1 FROM app_secrets WHERE clave = 'mig_admin_sin_basica'").get()) return;
  const ids = db.prepare("SELECT l.track_id FROM track_licenses l JOIN tracks t ON t.id = l.track_id WHERE t.producer_id IS NULL AND l.license_type = 'basic'").all().map(r => r.track_id);
  db.prepare("DELETE FROM track_licenses WHERE license_type = 'basic' AND track_id IN (SELECT id FROM tracks WHERE producer_id IS NULL)").run();
  ids.forEach(recalcularPrecio);
  db.prepare("INSERT INTO app_secrets (clave, valor) VALUES ('mig_admin_sin_basica', datetime('now'))").run();
  if (ids.length) console.log(`Pistas del administrador: se quitó la Básica de ${ids.length}`);
}

// ---------- Originalidad: huella propia + reconocimiento externo, obligatoria antes de publicar ----------
const originalidadEnCola = new Set();
let colaOriginalidad = Promise.resolve();
function programarOriginalidad(trackId) {
  if (!trackId || originalidadEnCola.has(trackId)) return;
  originalidadEnCola.add(trackId);
  db.prepare("INSERT OR IGNORE INTO originalidad (track_id, estado) VALUES (?, 'pendiente')").run(trackId);
  colaOriginalidad = colaOriginalidad
    .then(() => verificarOriginalidad(trackId))
    .catch((e) => {
      console.error(`Originalidad de la pista ${trackId}:`, e.message);
      try { db.prepare("UPDATE originalidad SET estado = 'error', error = ?, checked_at = datetime('now') WHERE track_id = ?").run(String(e.message).slice(0, 300), trackId); } catch { /* nada */ }
    })
    .then(() => { originalidadEnCola.delete(trackId); });
}
const UMBRAL_MISMO_AUDIO = 0.85;
const NOTA_SIN_AUDD = 'Solo se comparó dentro de la tienda: AudD no respondió. Se vuelve a intentar solo.';
// por qué AudD no está respondiendo (token vencido, sin suscripción…), si es el caso
function fallaAudd() {
  try { const f = db.prepare("SELECT valor FROM app_secrets WHERE clave = 'audd_falla'").get(); return f ? JSON.parse(f.valor) : null; } catch { return null; }
}
async function verificarOriginalidad(id) {
  await verificarOriginalidadPista(id);
  try { alTerminarVerificacion(id); } catch (e) { console.error(`Después de verificar la pista ${id}:`, e.message); }
}
async function verificarOriginalidadPista(id) {
  const t = db.prepare('SELECT * FROM tracks WHERE id = ?').get(id);
  if (!t) { db.prepare('DELETE FROM originalidad WHERE track_id = ?').run(id); return; }
  // Free: primero el WAV sin tag, que es lo que se entrega y lo que tiene que pasar AudD
  const wavPrimero = t.producer_id && archivoExiste(t.wav_filename) && planClave(producerFull(t.producer_id)) === 'free';
  const nombre = [wavPrimero ? t.wav_filename : '', t.master_filename, t.mp3_filename].filter(Boolean).find(archivoExiste);
  if (nombre) return conMaestro(nombre, (archivo) => verificarOriginalidadCon(id, t, archivo));
  const preview = path.join(UPLOADS_AUDIO, t.audio_filename || '-');
  if (!fs.existsSync(preview)) throw new Error('no se encontró el audio para verificar');
  return verificarOriginalidadCon(id, t, preview);
}
async function verificarOriginalidadCon(id, t, archivo) {
  if (!t.onda) {
    try { db.prepare('UPDATE tracks SET onda = ? WHERE id = ?').run((await onda.calcular(archivo)) || '-', id); }
    catch (e) { console.error(`Onda de la pista ${id}:`, e.message); }
  }
  const h = await originalidad.huella(archivo);
  if (h.length < 40) {
    // un audio de menos de ~6 segundos no tiene huella útil: se deja constancia y no bloquea
    db.prepare("UPDATE originalidad SET estado = 'limpio', huella = '', internas_json = '[]', externas_json = '[]', servicio = '', error = 'Audio demasiado corto para comparar', checked_at = datetime('now') WHERE track_id = ?").run(id);
    return;
  }
  // 1. contra todo lo que ya hay en la plataforma
  const internas = [];
  for (const o of db.prepare("SELECT o.track_id, o.huella, t.title, t.producer_id, t.is_pack, p.name as producer_name FROM originalidad o JOIN tracks t ON t.id = o.track_id LEFT JOIN producers p ON p.id = t.producer_id WHERE o.track_id != ? AND o.huella != ''").all(id)) {
    const c = originalidad.comparar(h, originalidad.deTexto(o.huella));
    if (c.similitud >= UMBRAL_MISMO_AUDIO && c.segundos >= 15) {
      internas.push({ trackId: o.track_id, titulo: o.title, productor: o.producer_name || nombreAdmin(), mismoProductor: (o.producer_id || 0) === (t.producer_id || 0),
        similitud: Math.round(c.similitud * 100), segundos: c.segundos });
    }
  }
  // 2. contra las canciones publicadas (si el servicio está conectado).
  // Si AudD falla (token vencido, sin suscripción, caído) la verificación NO se bloquea: queda hecha
  // dentro de la tienda, con la nota de que falta AudD, y se repite sola cuando AudD vuelva a responder.
  let externas = [];
  let servicio = '';
  let nota = '';
  const previa = filaOriginalidad(id);
  const dec = decisionAudd(t, previa);
  const guardado = resultadoAuddGuardado(previa, archivo);
  if (guardado) {
    // este mismo audio ya pasó por AudD: se usa lo que respondió entonces, sin gastar consultas
    externas = guardado;
    servicio = 'AudD';
    anotarConsumoAudd(0, id, 'reutilizada');
    if (!previa.audd_archivo) db.prepare('UPDATE originalidad SET audd_archivo = ?, audd_json = ? WHERE track_id = ?').run(firmaArchivo(archivo), JSON.stringify(guardado), id);
  } else if (!dec.ok) nota = dec.nota;
  else if (originalidad.externoActivo()) {
    try {
      externas = await originalidad.reconocerExterno(archivo) || [];
      servicio = 'AudD';
      if (externas.consultas) anotarConsumoAudd(externas.consultas, id, 'verificacion');
      db.prepare("DELETE FROM app_secrets WHERE clave = 'audd_falla'").run();
      if (!previa || !previa.audd_at) db.prepare("UPDATE originalidad SET audd_at = datetime('now') WHERE track_id = ?").run(id);
      db.prepare('UPDATE originalidad SET audd_archivo = ?, audd_json = ? WHERE track_id = ?').run(firmaArchivo(archivo), JSON.stringify([...externas]), id);
    } catch (e) {
      externas = [];
      const msg = String((e && e.message) || 'sin respuesta').slice(0, 240);
      // el motivo técnico va al registro del servidor (para el desarrollador); el panel muestra un texto claro
      console.error(`AudD no respondió (pista ${id}):`, msg);
      nota = NOTA_SIN_AUDD;
      db.prepare("INSERT OR REPLACE INTO app_secrets (clave, valor) VALUES ('audd_falla', ?)").run(JSON.stringify({ msg, at: new Date().toISOString() }));
    }
  }
  const estado = internas.length || externas.length ? 'coincidencias' : 'limpio';
  db.prepare(`UPDATE originalidad SET estado = ?, huella = ?, internas_json = ?, externas_json = ?, servicio = ?, error = ?, checked_at = datetime('now') WHERE track_id = ?`)
    .run(estado, originalidad.aTexto(h), JSON.stringify(internas), JSON.stringify(externas), servicio, nota, id);
  if (internas.length) revisarFiltracion(id, internas).catch(() => {});
  if (t.producer_id && estado === 'coincidencias') {
    anotar(t.producer_id, 'Verificación de originalidad: coincidencias', `«${t.title}»: ` +
      [...internas.map(x => `se parece ${x.similitud} % a «${x.titulo}» de ${x.productor}`), ...externas.map(x => `coincide con «${x.titulo}» de ${x.artista}`)].join(' · ').slice(0, 400), id);
  }
  // si se había retirado sola y al verificar de nuevo ya no coincide con nada, vuelve a la tienda
  const prev = db.prepare('SELECT retirada_auto, estado_previo FROM originalidad WHERE track_id = ?').get(id);
  if (estado === 'limpio' && prev && prev.retirada_auto && t.approval_status === 'rejected') {
    db.prepare("UPDATE tracks SET approval_status = ?, rejection_reason = '' WHERE id = ?").run(prev.estado_previo || 'approved', id);
    db.prepare('UPDATE originalidad SET retirada_auto = 0 WHERE track_id = ?').run(id);
    anotar(t.producer_id, 'Tu obra volvió a la tienda', `«${t.title}» · la nueva verificación de originalidad no encontró coincidencias`, id);
    return;
  }
  // Prioridad máxima: si ya estaba a la venta y coincide con una canción publicada, sale de la tienda
  // (salvo que el administrador ya la haya revisado y la haya dejado publicada a propósito)
  const rev = db.prepare('SELECT override_motivo FROM originalidad WHERE track_id = ?').get(id);
  if (externas.length && t.approval_status === 'approved' && autoRetiroActivo() && !(rev && rev.override_motivo)) {
    const motivo = `Retirado automáticamente: coincide con «${externas[0].titulo}» de ${externas[0].artista}`;
    db.prepare("UPDATE tracks SET approval_status = 'rejected', rejection_reason = ? WHERE id = ?").run(motivo.slice(0, 300), id);
    db.prepare("UPDATE originalidad SET retirada_auto = 1, estado_previo = 'approved' WHERE track_id = ?").run(id);
    anotar(t.producer_id, t.is_pack ? 'Retiró tu Sample Pack de la tienda' : 'Retiró tu beat de la tienda', `«${t.title}» · ${motivo}`, id);
  }
}
// «nombre:tamaño» del archivo escaneado: si el productor sube otro audio (p. ej. el WAV sin tag), cambia
function firmaArchivo(f) {
  try { return path.basename(f) + ':' + fs.statSync(f).size; } catch { return path.basename(f); }
}
// Resultado de AudD ya guardado para este mismo audio (null si nunca se escaneó o si el audio cambió)
function resultadoAuddGuardado(o, archivo) {
  if (!o || !o.audd_at) return null;
  if (o.audd_archivo && o.audd_archivo !== firmaArchivo(archivo)) return null;
  const fuente = o.audd_json || (o.servicio === 'AudD' ? o.externas_json : '');
  if (!fuente) return null;                              // escaneo viejo sin resultado guardado: se repite una vez
  try { const r = JSON.parse(fuente); return Array.isArray(r) ? r : null; } catch { return null; }
}
function autoRetiroActivo() {
  const c = db.prepare('SELECT orig_auto_retiro FROM platform_config WHERE id = 1').get();
  return !c || c.orig_auto_retiro !== 0;
}
function originalidadPublica(trackId, completa) {
  const v = db.prepare('SELECT * FROM originalidad WHERE track_id = ?').get(trackId);
  if (!v) return { estado: 'pendiente' };
  const base = { estado: v.estado, servicio: v.servicio, fecha: v.checked_at };
  if (!completa) return base;
  let internas = [], externas = [];
  try { internas = JSON.parse(v.internas_json || '[]'); } catch { internas = []; }
  try { externas = JSON.parse(v.externas_json || '[]'); } catch { externas = []; }
  let filtracion = null;
  try { filtracion = v.forense_json ? JSON.parse(v.forense_json) : null; } catch { filtracion = null; }
  return { ...base, error: v.error, internas, externas, filtracion, override: v.override_motivo ? { motivo: v.override_motivo, fecha: v.override_at } : null };
}
// revisa lo que falta verificar (al arrancar, cada 10 minutos, y cuando se conecta el servicio externo)
function revisarOriginalidadPendiente() {
  // de a poco y solo con la cola libre: lo recién subido nunca espera detrás del catálogo viejo
  if (originalidadEnCola.size > 0) return;
  const externo = originalidad.externoActivo();
  const filas = db.prepare(`SELECT t.id FROM tracks t LEFT JOIN originalidad o ON o.track_id = t.id
    WHERE o.track_id IS NULL OR o.estado = 'pendiente' OR (o.estado = 'error' AND o.checked_at < datetime('now', '-1 hour'))
    ${externo ? "OR (o.servicio = '' AND o.error = '' AND o.estado IN ('limpio', 'coincidencias')) OR (o.servicio = '' AND o.error LIKE 'Solo se comparó dentro%' AND o.checked_at < datetime('now', '-6 hours')) OR (o.servicio = '' AND o.error LIKE 'En cola%' AND o.checked_at < datetime('now', 'start of month'))" : ''}
    ORDER BY t.approval_status = 'pending' DESC, (SELECT CASE p.plan WHEN 'studio' THEN 0 WHEN 'pro' THEN 1 ELSE 2 END FROM producers p WHERE p.id = t.producer_id) ASC, t.id DESC LIMIT 5`).all();
  for (const f of filas) programarOriginalidad(f.id);
}
// Pistas que todavía no tienen forma de onda (las subidas antes de esta función): de a pocas
let ondasEnCurso = false;
async function completarOndas() {
  if (ondasEnCurso) return;
  ondasEnCurso = true;
  try {
    for (const t of db.prepare("SELECT id, master_filename, mp3_filename, audio_filename FROM tracks WHERE onda = '' OR onda IS NULL ORDER BY id DESC LIMIT 20").all()) {
      const nombre = [t.master_filename, t.mp3_filename].filter(Boolean).find(archivoExiste);
      const preview = path.join(UPLOADS_AUDIO, t.audio_filename || '-');
      let o = '-';
      try {
        if (nombre) o = (await conMaestro(nombre, (archivo) => onda.calcular(archivo))) || '-';
        else if (fs.existsSync(preview)) o = (await onda.calcular(preview)) || '-';
      } catch (e) { console.error(`Onda de la pista ${t.id}:`, e.message); }
      db.prepare('UPDATE tracks SET onda = ? WHERE id = ?').run(o, t.id);
    }
  } finally { ondasEnCurso = false; }
}
setTimeout(completarOndas, 4000).unref();
setInterval(completarOndas, 60 * 1000).unref();
setTimeout(revisarOriginalidadPendiente, 6000).unref();
setInterval(revisarOriginalidadPendiente, 60 * 1000).unref();

route('POST', '/api/admin/tracks/:id/originalidad', (req, res, params) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const t = db.prepare('SELECT id FROM tracks WHERE id = ?').get(params.id);
  if (!t) return sendJSON(res, 404, { error: 'No encontrada' });
  db.prepare("INSERT INTO originalidad (track_id, estado) VALUES (?, 'pendiente') ON CONFLICT(track_id) DO UPDATE SET estado = 'pendiente', error = ''").run(t.id);
  programarOriginalidad(t.id);
  sendJSON(res, 200, { ok: true });
});
route('GET', '/api/admin/tracks/:id/originalidad', (req, res, params) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  sendJSON(res, 200, { originalidad: originalidadPublica(Number(params.id), true), servicioExterno: originalidad.externoActivo() });
});

// ---------- Sample Packs ----------
// Un pack es una pista con is_pack = 1: tiene una demo para escuchar (audio), una portada y el
// archivo comprimido que recibe el comprador (se guarda en stems_filename). Tiene un solo precio
// (licencia «pack») y no es exclusivo: se vende cuantas veces se compre.
async function crearPackDesdeSubidas(d, owner, opts = {}) {
  const titulo = limpiarTexto(d.title, 120);
  if (!titulo) throw { status: 400, error: 'Ponle nombre al Sample Pack' };
  const genero = limpiarTexto(d.genre, 60);
  const descripcion = limpiarTexto(d.description, 1000);
  const precio = parsePrecio(d.price);
  if (!(precio > 0)) throw { status: 400, error: 'Ponle precio al Sample Pack' };
  const audio = tomarSubida(d.audioUploadId, owner, 'audio');
  if (!audio) throw { status: 400, error: 'Falta la demo: un audio corto para que se escuche el pack' };
  const cover = tomarSubida(d.coverUploadId, owner, 'cover');
  if (!cover) throw { status: 400, error: 'La portada es obligatoria. Sube una imagen cuadrada.' };
  const pack = tomarSubida(d.packUploadId, owner, 'pack');
  if (!pack) throw { status: 400, error: 'Falta el archivo del pack (ZIP, RAR o 7Z)' };
  if (opts.audioExt && !opts.audioExt.includes(audio.ext)) {
    throw { status: 403, error: `Tu plan ${opts.planLabel} permite la demo en MP3 o WAV.` };
  }
  const precios = { basic: 0, premium: 0, unlimited: 0, exclusive: 0 };
  const r = await conCupoAudio(() => procesarPista({
    titulo, genero, descripcion, credito: '', esPlaylist: false, precios, validacion: { ok: true, offered: [], isExclusive: false },
    audio, cover, wav: null, stems: pack,
  }, { ...opts, hashStemsLater: true, prefijoGrande: 'pack-' }));
  return { ...r, precio };
}

function insertarPack(r, { producerId, estado }) {
  const result = db.prepare(`
    INSERT INTO tracks (title, genre, description, artist_credit, audio_filename, cover_filename,
                        price_label, price_cup, for_sale, is_playlist, is_exclusive, is_pack, producer_id, approval_status,
                        master_filename, master_hash, stems_filename, stems_hash, wav_filename, wav_hash,
                        mp3_filename, mp3_hash, duration_seconds, preview_marca, authorship_declared_at)
    VALUES (?, ?, ?, '', ?, ?, ?, ?, 1, 0, 0, 1, ?, ?, ?, ?, ?, ?, '', '', ?, ?, ?, ?, datetime('now'))
  `).run(
    r.titulo, r.genero, r.descripcion, r.audioFilename, r.coverFilename,
    `${r.precio} CUP`, r.precio, producerId, estado,
    r.masterFilename, r.masterHash, r.stemsFilename, r.stemsHash,
    r.mp3Filename, r.mp3Hash, r.duracion, r.conMarca ? 1 : 0
  );
  const id = Number(result.lastInsertRowid);
  anotarGrandeRemoto(id, r);
  db.prepare("INSERT INTO track_licenses (track_id, license_type, price_cup) VALUES (?, 'pack', ?)").run(id, r.precio);
  return id;
}

function ponerPrecioPack(id, precio) {
  db.prepare('UPDATE tracks SET price_label = ?, price_cup = ? WHERE id = ?').run(`${precio} CUP`, precio, id);
  db.prepare("DELETE FROM track_licenses WHERE track_id = ?").run(id);
  db.prepare("INSERT INTO track_licenses (track_id, license_type, price_cup) VALUES (?, 'pack', ?)").run(id, precio);
}

function packParaPanel(t, nombres) {
  const existe = (f) => { if (!f) return false; try { return fs.statSync(path.join(UPLOADS_MASTERS, f)).isFile(); } catch { return false; } };
  let peso = Number(t.stems_size) || 0;
  if (!t.stems_remote) { try { peso = fs.statSync(path.join(UPLOADS_MASTERS, t.stems_filename)).size; } catch { peso = 0; } }
  return {
    id: t.id, title: t.title, genre: t.genre, description: t.description, cover_filename: t.cover_filename,
    price_cup: t.price_cup, price_label: t.price_label, approval_status: t.approval_status, rejection_reason: t.rejection_reason || '',
    plays: t.plays, duration_seconds: t.duration_seconds, created_at: t.created_at, producer_id: t.producer_id,
    producer_name: t.producer_id ? ((nombres && nombres[t.producer_id]) || 'Productor eliminado') : '',
    archivo: Boolean(t.stems_remote) || existe(t.stems_filename), peso,
    procesando: archivoGrandeEnProceso(t), externo: almacen.activo(),
    originalidad: originalidadPublica(t.id, Boolean(nombres)),
    ventas: db.prepare("SELECT COUNT(*) as c FROM orders WHERE track_id = ? AND status = 'approved' AND COALESCE(pago_metodo, '') != 'gratis'").get(t.id).c,
    registro: (db.prepare('SELECT codigo FROM registros WHERE track_id = ?').get(t.id) || {}).codigo || '',
  };
}

async function editarPack(req, res, track, { volverARevision, anotarCambios }) {
  let d;
  try { d = jsonObjeto((await readBody(req, 16 * 1024)).toString('utf8') || '{}'); }
  catch { return sendJSON(res, 400, { error: 'Solicitud inválida' }); }
  const titulo = limpiarTexto(d.title, 120);
  if (!titulo) return sendJSON(res, 400, { error: 'El nombre no puede quedar vacío' });
  const precio = parsePrecio(d.price);
  if (!(precio > 0)) return sendJSON(res, 400, { error: 'Ponle precio al Sample Pack' });
  const reenviar = volverARevision && track.approval_status === 'rejected';
  db.prepare(`UPDATE tracks SET title = ?, genre = ?, description = ?,
              approval_status = CASE WHEN ? THEN 'pending' ELSE approval_status END,
              rejection_reason = CASE WHEN ? THEN '' ELSE rejection_reason END WHERE id = ?`)
    .run(titulo, limpiarTexto(d.genre, 60), limpiarTexto(d.description, 1000), reenviar ? 1 : 0, reenviar ? 1 : 0, track.id);
  ponerPrecioPack(track.id, precio);
  if (anotarCambios && track.producer_id) {
    const cambios = [];
    if (titulo !== track.title) cambios.push(`nombre «${track.title}» → «${titulo}»`);
    if (precio !== Number(track.price_cup)) cambios.push(`precio ${track.price_cup} → ${precio} CUP`);
    if (limpiarTexto(d.genre, 60) !== (track.genre || '')) cambios.push('tipo de sonidos');
    if (limpiarTexto(d.description, 1000) !== (track.description || '')) cambios.push('descripción');
    if (cambios.length) anotar(track.producer_id, 'Editó tu Sample Pack', `«${track.title}»: ${cambios.join(' · ')}`, track.id);
  }
  sendJSON(res, 200, { ok: true, reenviado: reenviar });
}

// --- productor (solo planes Pro y Studio)
// ---- Lo que los productores pueden subir hoy (interruptores del admin, en Pagos → Reglas → Subidas) ----
function subidasProductores() {
  const c = db.prepare('SELECT prod_beats_on, prod_packs_on FROM platform_config WHERE id = 1').get() || {};
  return { beats: c.prod_beats_on !== 0, packs: c.prod_packs_on !== 0 };
}
const MSG_BEATS_PAUSA = 'La subida de beats nuevos está en pausa por el momento. Te avisamos en cuanto vuelva.';
const MSG_PACKS_PAUSA = 'La subida de Sample Packs está en pausa por el momento. Te avisamos en cuanto vuelva.';
// null si puede subir packs; si no, por qué: su plan no los incluye o el admin los pausó
function motivoSinPacks(plan) {
  if (!plan.packs) return { motivo: 'plan', error: 'Los Sample Packs están incluidos en el plan Studio.' };
  if (!subidasProductores().packs) return { motivo: 'pausa', error: MSG_PACKS_PAUSA };
  return null;
}

// para subir un pack nuevo o cambiar su archivo (borrar uno propio siempre se puede)
function productorConPacks(req, res) {
  const producer = getAuthedProducer(req);
  if (!producer) { sendJSON(res, 401, { error: 'No autorizado' }); return null; }
  const full = producerFull(producer.id);
  const no = motivoSinPacks(planEfectivo(full));
  if (no) { sendJSON(res, 403, { error: no.error }); return null; }
  return full;
}

route('GET', '/api/producer/packs', (req, res) => {
  const producer = getAuthedProducer(req);
  if (!producer) return sendJSON(res, 401, { error: 'No autorizado' });
  const plan = planEfectivo(producerFull(producer.id));
  const packs = db.prepare('SELECT * FROM tracks WHERE producer_id = ? AND is_pack = 1 ORDER BY created_at DESC').all(producer.id).map(t => packParaPanel(t));
  const no = motivoSinPacks(plan);
  sendJSON(res, 200, { permitido: !no, motivo: no ? no.motivo : '', aviso: no ? no.error : '', plan: plan.label, packs });
});

route('POST', '/api/producer/packs', async (req, res) => {
  const full = productorConPacks(req, res);
  if (!full) return;
  const plan = getPlan(full);
  if (!full.approved) return sendJSON(res, 403, { error: 'Tu cuenta todavía no fue aprobada por el administrador.' });
  if (!planVigente(full)) return sendJSON(res, 403, { error: `Tu plan ${plan.label} está vencido. Renuévalo para volver a subir.` });
  if (!full.active) return sendJSON(res, 403, { error: 'Tu cuenta está desactivada. Renueva tu plan o contacta al administrador.' });
  let d;
  try { d = jsonObjeto((await readBody(req, 64 * 1024)).toString('utf8') || '{}'); }
  catch { return sendJSON(res, 400, { error: 'Solicitud inválida' }); }
  if (d.declaraAutoria !== true) {
    return sendJSON(res, 400, { error: 'Confirma la declaración de autoría del pack.' });
  }
  let r;
  try {
    r = await crearPackDesdeSubidas(d, `p:${full.id}`, { watermark: plan.watermarkPreview, audioExt: plan.audioExt, planLabel: plan.label });
  } catch (err) {
    if (!err || !err.status) console.error(err);
    return sendJSON(res, (err && err.status) || 500, { error: (err && err.error) || 'Error al procesar el pack' });
  }
  const idPack = insertarPack(r, { producerId: full.id, estado: 'pending' });
  programarArchivo(idPack);
  programarOriginalidad(idPack);
  const registro = registrarObra(idPack);
  sendJSON(res, 201, { id: idPack, registro: registro ? registro.codigo : null });
});

route('POST', '/api/producer/packs/:id', async (req, res, params) => {
  const full = productorConPacks(req, res);
  if (!full) return;
  const track = db.prepare('SELECT * FROM tracks WHERE id = ? AND producer_id = ? AND is_pack = 1').get(params.id, full.id);
  if (!track) return sendJSON(res, 404, { error: 'Sample Pack no encontrado' });
  return editarPack(req, res, track, { volverARevision: true });
});

route('DELETE', '/api/producer/packs/:id', (req, res, params) => {
  const producer = getAuthedProducer(req);
  if (!producer) return sendJSON(res, 401, { error: 'No autorizado' });
  const track = db.prepare('SELECT * FROM tracks WHERE id = ? AND producer_id = ? AND is_pack = 1').get(params.id, producer.id);
  if (!track) return sendJSON(res, 404, { error: 'Sample Pack no encontrado' });
  const ventas = db.prepare("SELECT COUNT(*) as c FROM orders WHERE track_id = ? AND status IN ('approved', 'pending')").get(track.id).c;
  if (ventas > 0) return sendJSON(res, 409, { error: 'Un pack con ventas no puede eliminarse.' });
  borrarArchivosTrack(track);
  db.prepare('DELETE FROM track_licenses WHERE track_id = ?').run(track.id);
  db.prepare('DELETE FROM tracks WHERE id = ?').run(track.id);
  sendJSON(res, 200, { ok: true });
});

// --- administrador
route('GET', '/api/admin/packs', (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const nombres = Object.fromEntries(db.prepare('SELECT id, name FROM producers').all().map(p => [p.id, p.name]));
  const packs = db.prepare(`SELECT * FROM tracks WHERE is_pack = 1
                            ORDER BY CASE approval_status WHEN 'pending' THEN 0 ELSE 1 END, created_at DESC`).all().map(t => packParaPanel(t, nombres));
  sendJSON(res, 200, { packs, pendientes: packs.filter(p => p.approval_status === 'pending').length, almacenamiento: almacen.activo() ? 'externo' : 'servidor' });
});

route('POST', '/api/admin/packs', async (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  let d;
  try { d = jsonObjeto((await readBody(req, 64 * 1024)).toString('utf8') || '{}'); }
  catch { return sendJSON(res, 400, { error: 'Solicitud inválida' }); }
  let r;
  try { r = await crearPackDesdeSubidas(d, 'admin', { watermark: false }); }
  catch (err) {
    if (!err || !err.status) console.error(err);
    return sendJSON(res, (err && err.status) || 500, { error: (err && err.error) || 'Error al procesar el pack' });
  }
  const idPackAdmin = insertarPack(r, { producerId: null, estado: 'approved' });
  programarArchivo(idPackAdmin);
  programarOriginalidad(idPackAdmin);
  sendJSON(res, 201, { id: idPackAdmin });
});

route('POST', '/api/admin/packs/:id', async (req, res, params) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const track = db.prepare('SELECT * FROM tracks WHERE id = ? AND is_pack = 1').get(params.id);
  if (!track) return sendJSON(res, 404, { error: 'Sample Pack no encontrado' });
  return editarPack(req, res, track, { volverARevision: false, anotarCambios: true });
});

route('POST', '/api/admin/tracks', async (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  let d;
  try { d = jsonObjeto((await readBody(req, 64 * 1024)).toString('utf8') || '{}'); }
  catch { return sendJSON(res, 400, { error: 'Solicitud inválida' }); }
  let r;
  try {
    // el administrador vende Premium, Ilimitada y Exclusiva (la Básica es del plan Free)
    r = await crearPistaDesdeSubidas(d, 'admin', { watermark: false, allowedLicenses: LICENCIAS_ADMIN, planLabel: 'de administrador' });
  } catch (err) {
    if (!err || !err.status) console.error(err);
    return sendJSON(res, (err && err.status) || 500, { error: (err && err.error) || 'Error al procesar la pista' });
  }
  const id = insertarPista(r, { producerId: null, estado: 'approved' });
  if (r.stemsFilename) programarArchivo(id);
  programarOriginalidad(id);
  sendJSON(res, 201, { id });
});

route('POST', '/api/producer/tracks', async (req, res) => {
  const producer = getAuthedProducer(req);
  if (!producer) return sendJSON(res, 401, { error: 'No autorizado' });
  const full = producerFull(producer.id);
  const plan = getPlan(full);
  if (!full.approved) return sendJSON(res, 403, { error: 'Tu cuenta todavía no fue aprobada por el administrador.' });
  if (!subidasProductores().beats) return sendJSON(res, 403, { error: MSG_BEATS_PAUSA });
  if (!planVigente(full)) return sendJSON(res, 403, { error: `Tu plan ${plan.label} está vencido. Renuévalo para volver a subir beats.` });
  if (!full.active) return sendJSON(res, 403, { error: 'Tu cuenta está desactivada. Renueva tu plan o contacta al administrador.' });
  const activos = db.prepare("SELECT COUNT(*) as c FROM tracks WHERE producer_id = ? AND approval_status != 'rejected' AND sold = 0 AND is_pack = 0").get(producer.id).c;
  if (plan.maxBeats !== Infinity && activos >= plan.maxBeats) {
    return sendJSON(res, 403, { error: `Tu plan ${plan.label} permite ${plan.maxBeats} beats activos y ya tienes ${activos}. Elimina alguno o sube de plan para publicar más.` });
  }
  let d;
  try { d = jsonObjeto((await readBody(req, 64 * 1024)).toString('utf8') || '{}'); }
  catch { return sendJSON(res, 400, { error: 'Solicitud inválida' }); }
  if (d.declaraAutoria !== true) {
    return sendJSON(res, 400, { error: 'Marca la casilla donde declaras que el beat es tuyo y que tienes los derechos de todo lo que usa.' });
  }
  // Content ID: el productor tiene que decir si el beat ya salió en otro lado y si está registrado
  if (typeof d.publicadoAntes !== 'boolean' || typeof d.contentId !== 'boolean') {
    return sendJSON(res, 400, { error: 'Responde si el beat ya se publicó o vendió en otro sitio y si está registrado en Content ID.' });
  }
  if (d.contentId) {
    return sendJSON(res, 400, { error: 'No se aceptan beats registrados en Content ID en ninguna plataforma.' });
  }
  const dondePublicado = d.publicadoAntes ? limpiarTexto(d.publicadoDonde, 200) : '';
  if (d.publicadoAntes && dondePublicado.length < 3) return sendJSON(res, 400, { error: 'Di dónde se publicó o vendió antes el beat (por ejemplo: BeatStars, YouTube, Spotify).' });
  let r;
  try {
    r = await crearPistaDesdeSubidas(d, `p:${producer.id}`, {
      watermark: plan.watermarkPreview,
      audioExt: plan.audioExt,
      allowWav: plan.wav,
      allowStems: plan.stems,
      allowPlaylist: plan.playlist,
      allowedLicenses: licenciasPermitidas(full),
      requireMp3_320: true,
      requireWav24: true,
      planLabel: plan.label,
      planKey: planClave(full),
      maxSegundos: plan.maxSegundos || 0,
      muestraSegundos: plan.muestraSegundos || 0,
    });
  } catch (err) {
    if (!err || !err.status) console.error(err);
    return sendJSON(res, (err && err.status) || 500, { error: (err && err.error) || 'Error al procesar el beat' });
  }
  // se vuelve a contar: mientras se procesaba el audio pudo entrar otro beat (subidas en paralelo)
  const activosAhora = db.prepare("SELECT COUNT(*) as c FROM tracks WHERE producer_id = ? AND approval_status != 'rejected' AND sold = 0 AND is_pack = 0").get(producer.id).c;
  if (plan.maxBeats !== Infinity && activosAhora >= plan.maxBeats) {
    try { r.deshacer(); } catch { /* nada */ }
    return sendJSON(res, 403, { error: `Tu plan ${plan.label} permite ${plan.maxBeats} beats activos y ya tienes ${activosAhora}. Elimina alguno o sube de plan para publicar más.` });
  }
  const id = insertarPista(r, { producerId: producer.id, estado: 'pending' });
  db.prepare("UPDATE tracks SET authorship_declared_at = datetime('now'), prelanzado = ?, content_id_declarado = 0 WHERE id = ?").run(dondePublicado, id);
  const registro = registrarObra(id);
  programarOriginalidad(id);
  if (r.stemsFilename) programarArchivo(id);
  sendJSON(res, 201, { id, registro: registro ? registro.codigo : null, avisos: (r.validacion && r.validacion.avisos) || [] });
});

route('GET', '/api/admin/tracks', (req, res, params, query) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const type = query.get('type') || 'catalog';

  let tracks;
  if (type === 'playlist') {
    tracks = db.prepare('SELECT * FROM tracks WHERE is_playlist = 1 ORDER BY created_at DESC').all();
  } else if (type === 'vip') {
    tracks = db.prepare('SELECT * FROM tracks WHERE is_playlist = 0 AND is_pack = 0 AND is_exclusive = 1 AND sold = 1 ORDER BY created_at DESC').all();
  } else if (type === 'vendidos') {
    // vendidos con venta única que no son Exclusiva (esos van en Beats VIP): fuera del catálogo
    tracks = db.prepare('SELECT * FROM tracks WHERE is_playlist = 0 AND is_pack = 0 AND sold = 1 AND is_exclusive = 0 ORDER BY created_at DESC').all();
  } else {
    tracks = db.prepare('SELECT * FROM tracks WHERE is_playlist = 0 AND is_pack = 0 AND sold = 0 ORDER BY created_at DESC').all();
  }

  if (query.get('solo') === 'cuenta') return sendJSON(res, 200, { cuenta: tracks.length });
  const nombres = Object.fromEntries(db.prepare('SELECT id, name FROM producers').all().map(p => [p.id, p.name]));
  // con qué venta salió del catálogo (la última aprobada que lo cerró)
  const ventaQueCerro = (t) => {
    const o = db.prepare("SELECT license_type, terms_v, buyer_name, price_label, approved_at, control_code, id FROM orders WHERE track_id = ? AND status = 'approved' AND license_type IN ('basic', 'unlimited', 'exclusive') ORDER BY id DESC LIMIT 1").get(t.id);
    return o ? { licencia: etiquetaLicencia(o.license_type, o.terms_v), comprador: o.buyer_name, precio: o.price_label, fecha: normalizarFecha(o.approved_at), pedido: codigoPedido(o) } : null;
  };
  tracks = tracks.map(t => ({
    ...t,
    vendidaCon: type === 'vendidos' ? ventaQueCerro(t) : undefined,
    producer_name: t.producer_id ? (nombres[t.producer_id] || 'Productor eliminado') : '',
    licenses: type === 'catalog' ? getTrackLicenses(t.id) : [],
    archivos: archivosDePista(t),
    originalidad: originalidadPublica(t.id, true),
    monet: t.is_playlist || t.is_pack ? null : estadoMonet(t),
  }));

  sendJSON(res, 200, { tracks, servicioExterno: originalidad.externoActivo() });
});

// Estado de la verificación de originalidad y prueba de conexión con AudD
route('GET', '/api/admin/originalidad/estado', (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const cuenta = (e) => db.prepare('SELECT COUNT(*) as c FROM originalidad WHERE estado = ?').get(e).c;
  sendJSON(res, 200, { servicioExterno: originalidad.externoActivo(), autoRetiro: autoRetiroActivo(), sinDecidir: contarCoincidencias(), consumo: consumoAudd(), limpio: cuenta('limpio'), coincidencias: cuenta('coincidencias'), pendiente: cuenta('pendiente'), error: cuenta('error'),
    ultimoError: (db.prepare("SELECT error FROM originalidad WHERE estado = 'error' ORDER BY checked_at DESC LIMIT 1").get() || {}).error || '',
    fallaAudd: originalidad.externoActivo() ? fallaAudd() : null,
    sinAudd: db.prepare("SELECT COUNT(*) as c FROM originalidad WHERE servicio = '' AND error LIKE 'Solo se comparó dentro%'").get().c });
});
// ---------- Coincidencias de originalidad: lo que el administrador tiene que decidir ----------
// coincidencias sin revisar: las que siguen a la venta o en revisión, y las retiradas automáticamente
const sinDecidir = "(o.estado = 'coincidencias' AND COALESCE(o.override_motivo, '') = '' AND (t.approval_status != 'rejected' OR o.retirada_auto = 1))";
function contarCoincidencias() {
  return db.prepare(`SELECT COUNT(*) as c FROM originalidad o JOIN tracks t ON t.id = o.track_id WHERE ${sinDecidir}`).get().c;
}
route('GET', '/api/admin/coincidencias', (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const filas = db.prepare(`SELECT t.id, t.title, t.producer_id, t.approval_status, t.rejection_reason, t.is_pack, t.is_playlist, t.cover_filename, t.created_at,
      o.internas_json, o.externas_json, o.servicio, o.checked_at, o.retirada_auto, o.forense_json, p.name as producer_name, p.contact_phone as producer_phone
    FROM originalidad o JOIN tracks t ON t.id = o.track_id LEFT JOIN producers p ON p.id = t.producer_id
    WHERE ${sinDecidir} ORDER BY (o.externas_json != '[]') DESC, o.checked_at DESC`).all();
  const existe = db.prepare('SELECT id, approval_status FROM tracks WHERE id = ?');
  sendJSON(res, 200, {
    autoRetiro: autoRetiroActivo(),
    obras: filas.map(f => {
      let internas = [], externas = [];
      try { internas = JSON.parse(f.internas_json || '[]'); } catch { internas = []; }
      try { externas = JSON.parse(f.externas_json || '[]'); } catch { externas = []; }
      return {
        id: f.id, titulo: f.title, productor: f.producer_id ? (f.producer_name || 'Productor eliminado') : '', productorTel: f.producer_phone || '',
        tipo: f.is_pack ? 'pack' : (f.is_playlist ? 'playlist' : 'beat'), estado: f.approval_status, motivo: f.rejection_reason || '',
        retiradaAuto: Boolean(f.retirada_auto), portada: Boolean(f.cover_filename), subida: f.created_at, verificada: f.checked_at, servicio: f.servicio,
        ventas: db.prepare("SELECT COUNT(*) as c FROM orders WHERE track_id = ? AND status = 'approved' AND COALESCE(pago_metodo, '') != 'gratis'").get(f.id).c,
        externas,
        internas: internas.map(x => ({ ...x, existe: Boolean(existe.get(x.trackId)) })),
        filtracion: (() => { try { return f.forense_json ? JSON.parse(f.forense_json) : null; } catch { return null; } })(),
      };
    }),
  });
});
route('POST', '/api/admin/coincidencias/:id/retirar', async (req, res, params) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const t = db.prepare('SELECT id, title, producer_id, is_pack FROM tracks WHERE id = ?').get(params.id);
  if (!t) return sendJSON(res, 404, { error: 'No encontrada' });
  let d = {};
  try { d = jsonObjeto((await readBody(req, 2048)).toString('utf8') || '{}'); } catch { /* sin cuerpo */ }
  const motivo = limpiarTexto(d.motivo, 300) || 'Coincide con otra obra (verificación de originalidad)';
  db.prepare("UPDATE tracks SET approval_status = 'rejected', rejection_reason = ? WHERE id = ?").run(motivo, t.id);
  // decidido: deja de figurar como pendiente de revisión
  db.prepare("UPDATE originalidad SET retirada_auto = 0, override_motivo = '', estado_previo = '' WHERE track_id = ?").run(t.id);
  anotar(t.producer_id, t.is_pack ? 'Retiró tu Sample Pack de la tienda' : 'Retiró tu beat de la tienda', `«${t.title}» · ${motivo}`, t.id);
  sendJSON(res, 200, { ok: true });
});
route('POST', '/api/admin/coincidencias/:id/mantener', async (req, res, params) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const t = db.prepare('SELECT id, title, producer_id, approval_status FROM tracks WHERE id = ?').get(params.id);
  const v = db.prepare('SELECT * FROM originalidad WHERE track_id = ?').get(params.id);
  if (!t || !v) return sendJSON(res, 404, { error: 'No encontrada' });
  let d = {};
  try { d = jsonObjeto((await readBody(req, 2048)).toString('utf8') || '{}'); } catch { /* sin cuerpo */ }
  const motivo = limpiarTexto(d.motivo, 300);
  if (motivo.length < 10) return sendJSON(res, 400, { error: 'Indica el motivo (mínimo 10 caracteres).' });
  db.prepare("UPDATE originalidad SET override_motivo = ?, override_at = datetime('now') WHERE track_id = ?").run(motivo, t.id);
  let vuelve = false;
  if (v.retirada_auto && t.approval_status === 'rejected') {
    db.prepare("UPDATE tracks SET approval_status = ?, rejection_reason = '' WHERE id = ?").run(v.estado_previo || 'approved', t.id);
    db.prepare("UPDATE originalidad SET retirada_auto = 0 WHERE track_id = ?").run(t.id);
    vuelve = true;
  }
  anotar(t.producer_id, 'Revisó las coincidencias de originalidad de tu obra', `«${t.title}» · se mantiene${vuelve ? ' y vuelve a la tienda' : ''} · motivo: ${motivo}`, t.id);
  sendJSON(res, 200, { ok: true, vuelveATienda: vuelve, estado: db.prepare('SELECT approval_status FROM tracks WHERE id = ?').get(t.id).approval_status });
});
route('POST', '/api/admin/originalidad/config', async (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  let d = {};
  try { d = jsonObjeto((await readBody(req, 1024)).toString('utf8') || '{}'); } catch { return sendJSON(res, 400, { error: 'Solicitud inválida' }); }
  db.prepare('UPDATE platform_config SET orig_auto_retiro = ? WHERE id = 1').run(d.autoRetiro === false ? 0 : 1);
  sendJSON(res, 200, { ok: true, autoRetiro: autoRetiroActivo() });
});

route('POST', '/api/admin/originalidad/probar', async (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  if (!rateLimit(req, 'audd-probar', 5, 60 * 60 * 1000)) return sendJSON(res, 429, { error: 'Espera un rato antes de volver a probar.' });
  const r = await originalidad.probarExterno();
  if (r.ok && r.consultas) anotarConsumoAudd(r.consultas, null, 'prueba');
  sendJSON(res, 200, r);
});

// ---------- Consumo de AudD ----------
// AudD no informa el saldo con el token (solo en su panel, con sesión), así que la app cuenta lo que gasta.
function anotarConsumoAudd(consultas, trackId, tipo) {
  try { db.prepare('INSERT INTO audd_uso (consultas, track_id, tipo) VALUES (?, ?, ?)').run(Math.max(0, Math.round(consultas)), trackId || null, tipo); } catch { /* nada */ }
}
function consumoAudd() {
  const c = db.prepare('SELECT audd_incluidas, audd_base, audd_base_fecha FROM platform_config WHERE id = 1').get() || {};
  const desde = c.audd_base_fecha || '';
  const gastadas = db.prepare(`SELECT COALESCE(SUM(consultas), 0) as n FROM audd_uso ${desde ? 'WHERE creado > ?' : ''}`).get(...(desde ? [desde] : [])).n;
  const incluidas = Math.max(0, Number(c.audd_incluidas) || 0);
  const usadas = (Number(c.audd_base) || 0) + gastadas;
  const quedan = Math.max(0, incluidas - usadas);
  // promedio real de las últimas 20 verificaciones (5 si todavía no hay datos: un beat de 3 minutos)
  const ult = db.prepare("SELECT consultas FROM audd_uso WHERE tipo = 'verificacion' ORDER BY id DESC LIMIT 20").all().map(r => r.consultas);
  const porCancion = ult.length ? Math.max(1, Math.round(ult.reduce((a, b) => a + b, 0) / ult.length)) : 5;
  return { incluidas, usadas, quedan, porCancion, cancionesPlan: Math.floor(incluidas / porCancion), alcanzaPara: Math.floor(quedan / porCancion),
    desde, verificaciones: db.prepare(`SELECT COUNT(*) as n FROM audd_uso WHERE tipo = 'verificacion' ${desde ? 'AND creado > ?' : ''}`).get(...(desde ? [desde] : [])).n,
    // veces que se volvió a verificar un beat ya escaneado sin gastar consultas, y beats que ya tienen su resultado guardado
    reutilizadas: db.prepare("SELECT COUNT(*) as n FROM audd_uso WHERE tipo = 'reutilizada'").get().n,
    escaneados: db.prepare("SELECT COUNT(*) as n FROM originalidad WHERE audd_at != ''").get().n };
}
route('POST', '/api/admin/originalidad/consumo', async (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  let d;
  try { d = jsonObjeto((await readBody(req, 1024)).toString('utf8') || '{}'); } catch { return sendJSON(res, 400, { error: 'Solicitud inválida' }); }
  const incluidas = Number(d.incluidas);
  if (!Number.isInteger(incluidas) || incluidas < 1 || incluidas > 10000000) return sendJSON(res, 400, { error: 'Indica las consultas que incluye tu plan de AudD.' });
  db.prepare('UPDATE platform_config SET audd_incluidas = ? WHERE id = 1').run(incluidas);
  if (d.usadas !== undefined && String(d.usadas).trim() !== '') {
    const usadas = Number(d.usadas);
    if (!Number.isInteger(usadas) || usadas < 0) return sendJSON(res, 400, { error: 'Las consultas usadas deben ser un número entero.' });
    // a partir de ahora se cuenta desde el número que muestra el panel de AudD
    db.prepare("UPDATE platform_config SET audd_base = ?, audd_base_fecha = datetime('now') WHERE id = 1").run(usadas);
  }
  sendJSON(res, 200, { ok: true, consumo: consumoAudd() });
});

route('POST', '/api/admin/tracks/:id/price', async (req, res, params) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const track = db.prepare('SELECT * FROM tracks WHERE id = ?').get(params.id);
  if (!track) return sendJSON(res, 404, { error: 'No encontrada' });
  if (track.is_playlist) return sendJSON(res, 400, { error: 'Las pistas de Playlist no tienen precio' });
  if (track.is_pack) return sendJSON(res, 400, { error: 'Los Sample Packs se editan desde su panel.' });
  if (track.sold) return sendJSON(res, 409, { error: 'Esta pista ya se vendió con licencia única: ya no se le pueden cambiar los precios.' });

  try {
    const body = await readBody(req, 1024 * 5);
    const raw = jsonObjeto(body.toString('utf8'));
    const prices = {
      practice: 0,
      basic: parsePrecio(raw.priceBasic ?? raw.priceCup),
      premium: parsePrecio(raw.pricePremium),
      unlimited: parsePrecio(raw.priceUnlimited),
      exclusive: parsePrecio(raw.priceExclusive),
    };

    if (!track.producer_id && prices.basic > 0) return sendJSON(res, 403, { error: 'La Básica es solo del plan Free: tus pistas se venden con Premium, Ilimitada o Exclusiva.' });
    const validation = validateLicenseCombination(prices);
    if (!validation.ok) {
      return sendJSON(res, 400, { error: validation.error });
    }
    const falta = faltanArchivosPara(prices, archivosDePista(track));
    if (falta) return sendJSON(res, 400, { error: falta });

    if (validation.isExclusive) {
      const soldNonExclusive = db.prepare(`
        SELECT COUNT(*) as c FROM orders
        WHERE track_id = ? AND status = 'approved' AND license_type != 'exclusive'
      `).get(params.id).c;
      if (soldNonExclusive > 0) {
        return sendJSON(res, 409, {
          error: `Este beat ya tiene ${soldNonExclusive} licencia(s) vendida(s) y no puede pasar a exclusivo.`,
        });
      }
    }

    const antes = getTrackLicenses(track.id).map(l => `${etiquetaLicencia(l.license_type, 2)} ${l.price_cup}`).join(', ') || 'sin precio';
    aplicarPrecios(track.id, prices, validation);
    const despues = getTrackLicenses(track.id).map(l => `${etiquetaLicencia(l.license_type, 2)} ${l.price_cup}`).join(', ') || 'sin precio';
    if (antes !== despues) anotar(track.producer_id, 'Cambió los precios de un beat', `«${track.title}»: antes ${antes} CUP · ahora ${despues} CUP`, track.id);
    sendJSON(res, 200, { ok: true });
  } catch {
    sendJSON(res, 400, { error: 'Solicitud inválida' });
  }
});

route('POST', '/api/admin/tracks/:id/info', async (req, res, params) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const track = db.prepare('SELECT id, is_playlist, title, genre, description, producer_id FROM tracks WHERE id = ?').get(params.id);
  if (!track) return sendJSON(res, 404, { error: 'No encontrada' });
  let d;
  try { d = jsonObjeto((await readBody(req, 8192)).toString('utf8')); }
  catch { return sendJSON(res, 400, { error: 'Solicitud inválida' }); }
  const titulo = limpiarTexto(d.title, 120);
  if (!titulo) return sendJSON(res, 400, { error: 'El título no puede quedar vacío' });
  const cambios = [];
  if (titulo !== track.title) cambios.push(`título «${track.title}» → «${titulo}»`);
  if (limpiarTexto(d.genre, 60) !== (track.genre || '')) cambios.push(`género «${track.genre || ''}» → «${limpiarTexto(d.genre, 60)}»`);
  if (limpiarTexto(d.description, 1000) !== (track.description || '')) cambios.push('descripción');
  if (cambios.length) anotar(track.producer_id, 'Editó los datos de un beat', `«${track.title}»: ${cambios.join(' · ')}`, track.id);
  db.prepare('UPDATE tracks SET title = ?, genre = ?, description = ?, artist_credit = ? WHERE id = ?')
    .run(titulo, limpiarTexto(d.genre, 60), limpiarTexto(d.description, 1000), track.is_playlist ? limpiarTexto(d.artistCredit, 120) : '', track.id);
  sendJSON(res, 200, { ok: true });
});

route('DELETE', '/api/admin/tracks/:id', (req, res, params, query) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const track = db.prepare('SELECT * FROM tracks WHERE id = ?').get(params.id);
  if (!track) return sendJSON(res, 404, { error: 'No encontrada' });

  const ventasAprobadas = db.prepare("SELECT COUNT(*) as c FROM orders WHERE track_id = ? AND status = 'approved'").get(params.id).c;
  const pendientes = db.prepare("SELECT COUNT(*) as c FROM orders WHERE track_id = ? AND status = 'pending'").get(params.id).c;
  if ((ventasAprobadas > 0 || pendientes > 0) && query.get('force') !== '1') {
    const partes = [];
    if (ventasAprobadas) partes.push(`${ventasAprobadas} venta(s) aprobada(s): esos compradores ya no podrán volver a descargar sus archivos (sus licencias sí siguen siendo verificables)`);
    if (pendientes) partes.push(`${pendientes} compra(s) esperando aprobación: tendrás que rechazarlas y devolver el dinero`);
    return sendJSON(res, 409, { error: `Esta pista tiene ${partes.join('; y ')}.`, ventasAprobadas, pendientes });
  }

  borrarArchivosTrack(track);
  db.prepare('DELETE FROM track_licenses WHERE track_id = ?').run(params.id);
  db.prepare('DELETE FROM tracks WHERE id = ?').run(params.id);
  anotar(track.producer_id, track.is_pack ? 'Eliminó tu Sample Pack' : 'Eliminó tu beat', `«${track.title}»` +
    (ventasAprobadas ? ` · tenía ${ventasAprobadas} venta(s) aprobada(s); tu registro de autoría sigue vigente` : ' · tu registro de autoría sigue vigente'), track.id);
  sendJSON(res, 200, { ok: true });
});

route('POST', '/api/admin/profile', async (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });

  const contentType = req.headers['content-type'] || '';
  const boundaryMatch = contentType.match(/boundary=(.+)$/);
  if (!boundaryMatch) return sendJSON(res, 400, { error: 'Falta boundary multipart' });

  let buffer;
  try {
    buffer = await readBody(req, MAX_COVER_BYTES + 1024 * 50);
  } catch {
    return sendJSON(res, 413, { error: 'Archivo demasiado grande' });
  }

  const parts = parseMultipart(buffer, boundaryMatch[1]);
  const fields = {};
  let avatarPart = null;
  for (const part of parts) {
    if (part.filename && part.name === 'avatar') avatarPart = part;
    else if (part.name) fields[part.name] = part.data.toString('utf8');
  }

  const current = db.prepare('SELECT * FROM profile WHERE id = 1').get();
  let avatarFilename = current.avatar_filename;

  if (avatarPart && avatarPart.data.length > 0) {
    const ext = safeExt(avatarPart.filename, '.jpg');
    if (ALLOWED_IMAGE_EXT.includes(ext) && avatarPart.data.length <= MAX_COVER_BYTES) {
      avatarFilename = `${crypto.randomUUID()}${ext}`;
      fs.writeFileSync(path.join(UPLOADS_COVERS, avatarFilename), avatarPart.data);
    }
  }

  db.prepare('UPDATE profile SET artist_name = ?, bio = ?, avatar_filename = ? WHERE id = 1')
    .run(limpiarTexto(fields.artist_name, 80) || current.artist_name, fields.bio != null ? limpiarTexto(fields.bio, 600) : current.bio, avatarFilename);

  sendJSON(res, 200, { ok: true });
});

route('GET', '/api/admin/payment-info', (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const info = db.prepare('SELECT contact_phone, accounts_json FROM payment_info WHERE id = 1').get();
  let accounts = [];
  try { accounts = JSON.parse(info.accounts_json || '[]'); } catch { accounts = []; }
  sendJSON(res, 200, { contactPhone: info.contact_phone || '', accounts });
});

route('POST', '/api/admin/payment-info', async (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  try {
    const body = await readBody(req, 1024 * 20);
    const { contactPhone, accounts } = jsonObjeto(body.toString('utf8'));

    if (!Array.isArray(accounts)) {
      return sendJSON(res, 400, { error: 'Formato de cuentas inválido' });
    }
    const cleanAccounts = accounts
      .filter(a => a && (a.bank || a.number))
      .map(a => ({
        currency: String(a.currency || 'CUP').slice(0, 20).trim(),
        bank: String(a.bank || '').slice(0, 60).trim(),
        number: String(a.number || '').slice(0, 60).trim(),
      }));

    db.prepare('UPDATE payment_info SET contact_phone = ?, accounts_json = ? WHERE id = 1')
      .run(String(contactPhone || '').slice(0, 40).trim(), JSON.stringify(cleanAccounts));

    const monedasVigentes = [...new Set(cleanAccounts.map(a => a.currency))];
    const productores = db.prepare('SELECT id, accounts_json FROM producers').all();
    for (const prod of productores) {
      let cuentasProd = [];
      try { cuentasProd = JSON.parse(prod.accounts_json || '[]'); } catch { cuentasProd = []; }
      // se quitan las cuentas en monedas que el admin ya no acepta, salvo las de un saldo que el productor
      // todavía tiene (si no, no podría cobrarlo)
      const conSaldo = new Set(saldoDisponible(prod.id).billeteras.map(b => b.code));
      const filtradas = cuentasProd.filter(a => monedasVigentes.includes(a.currency) || conSaldo.has(a.currency));
      if (filtradas.length !== cuentasProd.length) {
        db.prepare('UPDATE producers SET accounts_json = ? WHERE id = ?').run(JSON.stringify(filtradas), prod.id);
      }
    }

    sendJSON(res, 200, { ok: true });
  } catch {
    sendJSON(res, 400, { error: 'Solicitud inválida' });
  }
});

route('GET', '/api/admin/social-links', (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const row = db.prepare('SELECT links_json FROM social_links WHERE id = 1').get();
  let links = [];
  try { links = JSON.parse(row.links_json || '[]'); } catch { links = []; }
  sendJSON(res, 200, { links });
});

route('POST', '/api/admin/social-links', async (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  try {
    const body = await readBody(req, 1024 * 20);
    const { links } = jsonObjeto(body.toString('utf8'));

    if (!Array.isArray(links)) {
      return sendJSON(res, 400, { error: 'Formato de redes sociales inválido' });
    }

    const cleanLinks = links
      .filter(l => l && (l.label || l.url))
      .map(l => ({
        label: String(l.label || '').slice(0, 40).trim(),
        url: String(l.url || '').slice(0, 500).trim(),
      }))
      .filter(l => l.url); // sin URL no tiene sentido guardar la entrada

    for (const l of cleanLinks) {
      if (!/^https?:\/\//i.test(l.url)) {
        return sendJSON(res, 400, { error: `El link "${l.url}" debe empezar con http:// o https://` });
      }
    }

    db.prepare('UPDATE social_links SET links_json = ? WHERE id = 1').run(JSON.stringify(cleanLinks));
    sendJSON(res, 200, { ok: true });
  } catch {
    sendJSON(res, 400, { error: 'Solicitud inválida' });
  }
});

route('GET', '/api/admin/exchange-rates', (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const row = db.prepare('SELECT rates_json FROM exchange_rates WHERE id = 1').get();
  let rates = [];
  try { rates = JSON.parse(row.rates_json || '[]'); } catch { rates = []; }
  // tasa del USD solo para planes y Hots (no es forma de pago)
  const cfg = db.prepare('SELECT plan_usd_rate FROM platform_config WHERE id = 1').get();
  const qv = rates.find(r => r.code === 'QVAPAY');
  sendJSON(res, 200, { rates, planUsdRate: Number(cfg && cfg.plan_usd_rate) || 0, qvapay: { claves: qvapay.activo(), moneda: Boolean(qv && Number(qv.cupPerUnit) > 0) }, eltoque: estadoElToque() });
});

route('POST', '/api/admin/exchange-rates', async (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  try {
    const body = await readBody(req, 1024 * 10);
    const { rates, planUsdRate, auto, planAuto } = jsonObjeto(body.toString('utf8'));
    if (!Array.isArray(rates)) return sendJSON(res, 400, { error: 'Formato de tasas inválido' });
    if (planUsdRate !== undefined) {
      db.prepare('UPDATE platform_config SET plan_usd_rate = ? WHERE id = 1').run(Math.max(0, parsePrecio(planUsdRate, 4) || 0));
    }

    const vistos = new Set();
    const cleanRates = rates.map(r => {
      const code = String(r.code || '').toUpperCase().replace(/[^A-Z0-9_]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '').slice(0, 30);
      return {
        code,
        label: String(r.label || code).slice(0, 40).trim() || code,
        cupPerUnit: code === 'CUP' ? 1 : Math.max(0, parsePrecio(r.cupPerUnit, 6) || 0),
      };
    }).filter(r => r.code && !vistos.has(r.code) && vistos.add(r.code));
    if (!cleanRates.some(r => r.code === 'CUP')) cleanRates.unshift({ code: 'CUP', label: 'CUP', cupPerUnit: 1 });

    db.prepare('UPDATE exchange_rates SET rates_json = ? WHERE id = 1').run(JSON.stringify(cleanRates));
    // qué monedas siguen a elTOQUE: las que se acaban de activar toman su tasa ya, sin esperar a la hora
    let nuevas = [];
    if (Array.isArray(auto) || planAuto !== undefined) {
      const cfgT = configElToque();
      const antes = new Set(cfgT.auto.concat(cfgT.planAuto ? ['PLAN'] : []));
      if (Array.isArray(auto)) cfgT.auto = [...new Set(auto.map(c => String(c || '').toUpperCase()).filter(c => cleanRates.some(r => r.code === c) && eltoque.fuenteDe(c)))].slice(0, 30);
      if (planAuto !== undefined) cfgT.planAuto = Boolean(planAuto);
      guardarSecretoJson('eltoque_cfg', cfgT);
      nuevas = cfgT.auto.concat(cfgT.planAuto ? ['PLAN'] : []).filter(c => !antes.has(c));
    }
    if (nuevas.length && tokenElToque()) await actualizarElToque({ forzar: new Set(nuevas) });
    sendJSON(res, 200, { ok: true, eltoque: estadoElToque() });
  } catch {
    sendJSON(res, 400, { error: 'Solicitud inválida' });
  }
});

// ---------- Tasas automáticas con elTOQUE ----------
// El admin pega su token (se guarda en el servidor y nunca se vuelve a mostrar entero), elige qué monedas
// siguen a elTOQUE y un margen opcional. Cada hora se piden las tasas y se aplican.
// Freno: si una tasa cambia más de un 30 % de golpe no se aplica sola; queda «por aprobar» en el panel.
// Si elTOQUE falla, la tienda sigue con las últimas tasas buenas.
const ELTOQUE_SALTO_MAX = 0.30;
const leerSecreto = (clave) => { const f = db.prepare('SELECT valor FROM app_secrets WHERE clave = ?').get(clave); return f ? String(f.valor || '') : ''; };
const guardarSecreto = (clave, valor) => db.prepare('INSERT OR REPLACE INTO app_secrets (clave, valor) VALUES (?, ?)').run(clave, String(valor));
const borrarSecreto = (clave) => db.prepare('DELETE FROM app_secrets WHERE clave = ?').run(clave);
const leerSecretoJson = (clave, def) => { try { return { ...def, ...JSON.parse(leerSecreto(clave) || '{}') }; } catch { return { ...def }; } };
const guardarSecretoJson = (clave, obj) => guardarSecreto(clave, JSON.stringify(obj));
const tokenElToque = () => leerSecreto('eltoque_token') || process.env.ELTOQUE_TOKEN || '';
function configElToque() {
  const c = leerSecretoJson('eltoque_cfg', { margen: 0, auto: [], planAuto: false });
  c.margen = Math.max(-50, Math.min(50, Number(c.margen) || 0));
  c.auto = Array.isArray(c.auto) ? c.auto.map(String) : [];
  c.planAuto = Boolean(c.planAuto);
  return c;
}
function estadoElToque() {
  const t = tokenElToque();
  const cfg = configElToque();
  const e = leerSecretoJson('eltoque_estado', { ultimoOk: '', ultimoIntento: '', error: '', tasas: {}, pendientes: [] });
  return {
    conectado: Boolean(t), tokenFin: t ? t.slice(-4) : '', delEntorno: Boolean(t && !leerSecreto('eltoque_token')),
    margen: cfg.margen, auto: cfg.auto, planAuto: cfg.planAuto,
    ultimoOk: e.ultimoOk, ultimoIntento: e.ultimoIntento, error: e.error, tasas: e.tasas || {}, pendientes: e.pendientes || [],
  };
}
const redondearTasa = (n) => (n >= 100 ? Math.round(n) : Math.round(n * 100) / 100);
// Aplica unas tasas de elTOQUE a las monedas automáticas. forzar: true (todas) o un Set de códigos que no pasan por el freno.
function aplicarTasasElToque(tasas, forzar) {
  const cfg = configElToque();
  const libre = (c) => forzar === true || (forzar instanceof Set && forzar.has(c));
  const factor = 1 + cfg.margen / 100;
  const row = db.prepare('SELECT rates_json FROM exchange_rates WHERE id = 1').get();
  let rates = [];
  try { rates = JSON.parse((row && row.rates_json) || '[]'); } catch { rates = []; }
  const pendientes = [];
  let cambios = 0;
  const decidir = (code, label, viejo) => {
    const v = tasas[eltoque.fuenteDe(code === 'PLAN' ? 'USD' : code)];
    if (!v) return null;
    const nuevo = redondearTasa(v * factor);
    if (nuevo === viejo) return null;
    if (viejo > 0 && Math.abs(nuevo - viejo) / viejo > ELTOQUE_SALTO_MAX && !libre(code)) { pendientes.push({ code, label, viejo, nuevo }); return null; }
    cambios++;
    return nuevo;
  };
  rates.forEach(r => {
    if (r.code === 'CUP' || !cfg.auto.includes(r.code)) return;
    const n = decidir(r.code, r.label, Number(r.cupPerUnit) || 0);
    if (n != null) r.cupPerUnit = n;
  });
  if (cambios) db.prepare('UPDATE exchange_rates SET rates_json = ? WHERE id = 1').run(JSON.stringify(rates));
  if (cfg.planAuto) {
    const pc = db.prepare('SELECT plan_usd_rate FROM platform_config WHERE id = 1').get();
    const n = decidir('PLAN', 'USD para planes y Hots', Number(pc && pc.plan_usd_rate) || 0);
    if (n != null) db.prepare('UPDATE platform_config SET plan_usd_rate = ? WHERE id = 1').run(n);
  }
  return { pendientes, cambios };
}
let elToqueEnCurso = null;
function actualizarElToque({ forzar = null } = {}) {
  if (elToqueEnCurso) return elToqueEnCurso;
  const token = tokenElToque();
  if (!token) return Promise.resolve(estadoElToque());
  elToqueEnCurso = (async () => {
    const e = leerSecretoJson('eltoque_estado', {});
    e.ultimoIntento = new Date().toISOString();
    try {
      const tasas = await eltoque.pedirTasas(token);
      const r = aplicarTasasElToque(tasas, forzar);
      Object.assign(e, { tasas, ultimoOk: e.ultimoIntento, error: '', pendientes: r.pendientes });
    } catch (err) {
      e.error = String((err && err.message) || 'No se pudo consultar elTOQUE.').slice(0, 200);
      console.error('elTOQUE:', e.error, err && err.status ? `(HTTP ${err.status})` : '');
    }
    guardarSecretoJson('eltoque_estado', e);
    return estadoElToque();
  })().finally(() => { elToqueEnCurso = null; });
  return elToqueEnCurso;
}
setTimeout(() => { actualizarElToque().catch(() => {}); }, 20 * 1000).unref();
setInterval(() => { actualizarElToque().catch(() => {}); }, 60 * 60 * 1000).unref();

route('GET', '/api/admin/eltoque', (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  sendJSON(res, 200, estadoElToque());
});
route('POST', '/api/admin/eltoque', async (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  let d;
  try { d = jsonObjeto((await readBody(req, 8192)).toString('utf8')); } catch { return sendJSON(res, 400, { error: 'Solicitud inválida' }); }
  if (d.quitarToken) {
    borrarSecreto('eltoque_token');
    // las tasas se quedan como están y pasan a ser manuales
    guardarSecretoJson('eltoque_cfg', { ...configElToque(), auto: [], planAuto: false });
    guardarSecretoJson('eltoque_estado', { ultimoOk: '', ultimoIntento: '', error: '', tasas: {}, pendientes: [] });
  }
  const token = typeof d.token === 'string' ? d.token.trim() : '';
  if (token) {
    if (token.length < 10 || token.length > 4000 || /\s/.test(token)) return sendJSON(res, 400, { error: 'Ese token no parece válido: cópialo entero, sin espacios.' });
    // se prueba antes de guardarlo: un token malo no reemplaza al bueno
    try { await eltoque.pedirTasas(token); } catch (err) { return sendJSON(res, 400, { error: err.message }); }
    guardarSecreto('eltoque_token', token);
  }
  if (d.margen !== undefined) {
    const m = Number(String(d.margen).replace(',', '.'));
    if (!Number.isFinite(m) || m < -50 || m > 50) return sendJSON(res, 400, { error: 'El margen va de −50 % a +50 %.' });
    const cfg = configElToque(); cfg.margen = Math.round(m * 100) / 100; guardarSecretoJson('eltoque_cfg', cfg);
  }
  // con token nuevo o margen nuevo se aplica enseguida (el margen lo eligió el admin: sin freno)
  const estado = tokenElToque() ? await actualizarElToque({ forzar: d.margen !== undefined ? true : null }) : estadoElToque();
  sendJSON(res, 200, estado);
});
let elToqueManual = 0;
route('POST', '/api/admin/eltoque/actualizar', async (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  if (!tokenElToque()) return sendJSON(res, 400, { error: 'Primero conecta elTOQUE con tu token.' });
  if (Date.now() - elToqueManual < 15000) return sendJSON(res, 429, { error: 'Espera unos segundos antes de volver a actualizar.' });
  elToqueManual = Date.now();
  sendJSON(res, 200, await actualizarElToque());
});
route('POST', '/api/admin/eltoque/aprobar', (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const e = leerSecretoJson('eltoque_estado', {});
  if (!e.pendientes || !e.pendientes.length) return sendJSON(res, 200, estadoElToque());
  aplicarTasasElToque(e.tasas || {}, new Set(e.pendientes.map(p => p.code)));
  e.pendientes = [];
  guardarSecretoJson('eltoque_estado', e);
  sendJSON(res, 200, estadoElToque());
});

route('GET', '/api/admin/site-config', (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const config = db.prepare('SELECT promo_text, promo_active, schedule_text FROM site_config WHERE id = 1').get();
  const plat = db.prepare('SELECT discount_percent FROM platform_config WHERE id = 1').get();
  sendJSON(res, 200, {
    promoText: config.promo_text || '',
    promoActive: Boolean(config.promo_active),
    scheduleText: config.schedule_text || '',
    discountPercent: Number(plat && plat.discount_percent) || 0,
  });
});

route('POST', '/api/admin/site-config', async (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  try {
    const body = await readBody(req, 1024 * 10);
    const { promoText, promoActive, scheduleText, discountPercent } = jsonObjeto(body.toString('utf8'));
    const pct = parseFloat(String(discountPercent ?? '0').replace(',', '.'));
    if (!Number.isFinite(pct) || pct < 0 || pct > 90) {
      return sendJSON(res, 400, { error: 'El descuento debe ser un número entre 0 y 90' });
    }
    db.prepare('UPDATE site_config SET promo_text = ?, promo_active = ?, schedule_text = ? WHERE id = 1')
      .run(String(promoText || '').slice(0, 300).trim(), promoActive ? 1 : 0, String(scheduleText || '').slice(0, 300).trim());
    db.prepare('UPDATE platform_config SET discount_percent = ? WHERE id = 1').run(Math.round(pct * 100) / 100);
    sendJSON(res, 200, { ok: true });
  } catch {
    sendJSON(res, 400, { error: 'Solicitud inválida' });
  }
});

route('GET', '/api/admin/commission', (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const config = db.prepare('SELECT commission_percent FROM platform_config WHERE id = 1').get();
  sendJSON(res, 200, { commissionPercent: config.commission_percent });
});

route('POST', '/api/admin/commission', async (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  try {
    const body = await readBody(req, 1024 * 5);
    const { commissionPercent } = jsonObjeto(body.toString('utf8'));
    const clean = Math.max(0, Math.min(100, parseFloat(commissionPercent) || 0));
    db.prepare('UPDATE platform_config SET commission_percent = ? WHERE id = 1').run(clean);
    sendJSON(res, 200, { ok: true });
  } catch {
    sendJSON(res, 400, { error: 'Solicitud inválida' });
  }
});

route('GET', '/api/admin/producers', (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const producers = db.prepare('SELECT id, name, email, active, exclusive_enabled, approved, plan, plan_paid_until, contact_phone, accounts_json, disabled_reason, referred_by, created_at, identidad_verificada_at FROM producers ORDER BY approved ASC, created_at DESC').all();
  const withStats = producers.map(p => {
    const stats = db.prepare(`
      SELECT COUNT(*) as totalTracks,
             COALESCE(SUM(CASE WHEN status = 'approved' THEN price_cup_at_sale ELSE 0 END), 0) as totalSalesCup,
             COALESCE(SUM(CASE WHEN status = 'approved' THEN producer_earning_cup ELSE 0 END), 0) as totalEarningsCup,
             COALESCE(SUM(CASE WHEN status = 'approved' AND COALESCE(producer_paid, 0) = 0 THEN producer_earning_cup ELSE 0 END), 0) as pendingPayoutCup
      FROM orders WHERE producer_id = ?
    `).get(p.id);
    stats.pendingPayoutCup = deudaConProductor(p.id);
    stats.referidos = referidosAprobados(p.id);
    stats.pendingOrders = db.prepare("SELECT COUNT(*) as c FROM orders WHERE producer_id = ? AND status = 'pending'").get(p.id).c;
    const trackCount = db.prepare('SELECT COUNT(*) as c FROM tracks WHERE producer_id = ?').get(p.id).c;
    return { ...p, trackCount, ...stats };
  });
  sendJSON(res, 200, { producers: withStats });
});

route('POST', '/api/admin/producers', async (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  try {
    const body = await readBody(req, 1024 * 5);
    const { name, email, password, phone } = jsonObjeto(body.toString('utf8'));
    const cleanEmail = limpiarTexto(email, 120).toLowerCase();
    const cleanName = limpiarTexto(name, 80);
    const cleanPhone = String(phone || '').replace(/[^0-9+]/g, '').slice(0, 20);

    if (!cleanName || !cleanEmail || !password || password.length < 6) {
      return sendJSON(res, 400, { error: 'Nombre, correo y contraseña (mínimo 6 caracteres) son obligatorios' });
    }
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(cleanEmail)) {
      return sendJSON(res, 400, { error: 'Escribe un correo válido' });
    }

    const existing = db.prepare('SELECT id FROM producers WHERE email = ?').get(cleanEmail);
    if (existing) {
      return sendJSON(res, 409, { error: 'Ya existe un productor con ese correo' });
    }

    const { hash, salt } = producerAuth.hashPassword(password);
    const result = db.prepare(`INSERT INTO producers (name, email, password_hash, password_salt, active, approved, plan, contact_phone, referral_code)
                                VALUES (?, ?, ?, ?, 1, 1, 'free', ?, ?)`)
      .run(cleanName, cleanEmail, hash, salt, cleanPhone, nuevoCodigoReferido());
    sendJSON(res, 201, { id: Number(result.lastInsertRowid) });
  } catch {
    sendJSON(res, 400, { error: 'Solicitud inválida' });
  }
});

route('POST', '/api/admin/producers/:id/approve', (req, res, params) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const p = db.prepare('SELECT id, referred_by FROM producers WHERE id = ?').get(params.id);
  if (!p) return sendJSON(res, 404, { error: 'Productor no encontrado' });
  db.prepare('UPDATE producers SET approved = 1 WHERE id = ?').run(params.id);
  anotar(p.id, 'Aprobó tu cuenta', 'Ya puedes subir beats');
  if (p.referred_by) { try { acreditarBonos(p.referred_by); } catch (e) { console.error(e); } }
  sendJSON(res, 200, { ok: true });
});

// El admin le pone una contraseña nueva a un productor que la olvidó
route('POST', '/api/admin/producers/:id/password', async (req, res, params) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const p = db.prepare('SELECT id FROM producers WHERE id = ?').get(params.id);
  if (!p) return sendJSON(res, 404, { error: 'Productor no encontrado' });
  let password = '';
  try { password = String(jsonObjeto((await readBody(req, 2048)).toString('utf8')).password || ''); }
  catch { return sendJSON(res, 400, { error: 'Solicitud inválida' }); }
  if (password.length < 6) return sendJSON(res, 400, { error: 'La contraseña debe tener al menos 6 caracteres' });
  const { hash, salt } = producerAuth.hashPassword(password);
  db.prepare('UPDATE producers SET password_hash = ?, password_salt = ? WHERE id = ?').run(hash, salt, p.id);
  db.prepare('DELETE FROM producer_sessions WHERE producer_id = ?').run(p.id);
  anotar(p.id, 'Cambió tu contraseña', 'Se cerraron tus sesiones abiertas. Si no lo pediste, escríbele al administrador.');
  sendJSON(res, 200, { ok: true });
});

route('POST', '/api/admin/producers/:id/plan', async (req, res, params) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const p = db.prepare('SELECT id FROM producers WHERE id = ?').get(params.id);
  if (!p) return sendJSON(res, 404, { error: 'Productor no encontrado' });
  try {
    const body = await readBody(req, 1024 * 5);
    const { plan, paidUntil } = jsonObjeto(body.toString('utf8'));
    if (!PRODUCER_PLANS[plan]) return sendJSON(res, 400, { error: 'Plan inválido' });
    const fechaValida = /^\d{4}-\d{2}-\d{2}$/.test(String(paidUntil || ''));
    if (plan !== 'free') {
      if (!fechaValida) {
        return sendJSON(res, 400, { error: 'Los planes Pro y Studio necesitan una fecha de pago (hasta cuándo tiene pagado).' });
      }
      if (new Date(paidUntil + 'T23:59:59') < new Date()) {
        return sendJSON(res, 400, { error: 'La fecha de pago no puede ser en el pasado.' });
      }
    }
    const fecha = plan === 'free' ? '' : paidUntil;
    db.prepare(`UPDATE producers SET plan = ?, plan_paid_until = ?, plan_set_at = datetime('now'), plan_next = '', plan_next_months = 0,
                active = CASE WHEN ? AND disabled_reason = 'plan_vencido' THEN 1 ELSE active END,
                disabled_reason = CASE WHEN ? AND disabled_reason = 'plan_vencido' THEN '' ELSE disabled_reason END
                WHERE id = ?`).run(plan, fecha, plan !== 'free' ? 1 : 0, plan !== 'free' ? 1 : 0, params.id);
    const previewsLimpios = quitarMarcaDePreviews(Number(params.id));
    anotar(Number(params.id), 'Cambió tu plan', `Plan ${PRODUCER_PLANS[plan].label}` + (fecha ? ` pagado hasta el ${fecha}` : ''));
    sendJSON(res, 200, { ok: true, previewsSinMarca: previewsLimpios });
  } catch {
    sendJSON(res, 400, { error: 'Solicitud inválida' });
  }
});

route('GET', '/api/admin/platform-config', (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const cfg = db.prepare('SELECT admin_phone, plan_price_pro_usd, plan_price_studio_usd FROM platform_config WHERE id = 1').get();
  const bonos = configBonos();
  const tu = tasaUsd();
  sendJSON(res, 200, {
    adminPhone: cfg.admin_phone || '',
    planPriceProUsd: cfg.plan_price_pro_usd || 0,
    planPriceStudioUsd: cfg.plan_price_studio_usd || 0,
    planPriceProCup: planPriceCup('pro'),
    planPriceStudioCup: planPriceCup('studio'),
    usdRate: tu.rate, usdRateCode: tu.code,
    likesPerBonus: bonos.likesPorBono, likesBonusCup: bonos.bonoLikesCup,
    referralsPerBonus: bonos.referidosPorBono, referralBonusCup: bonos.bonoReferidosCup,
    referralMinSalesCup: bonos.referidosMinVentasCup,
    referralMinBeats: bonos.referidosMinBeats,
    payoutRates: bonos.tasasRetiro,
    payoutDays: plazosRetiro(),
    subidas: subidasProductores(),
  });
});

route('POST', '/api/admin/platform-config', async (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  try {
    const body = await readBody(req, 1024 * 10);
    const d = jsonObjeto(body.toString('utf8'));
    const num = (v) => parseFloat(String(v ?? '').replace(',', '.'));
    const pro = num(d.planPriceProUsd), studio = num(d.planPriceStudioUsd);
    if (!(pro > 0) || !(studio > 0)) return sendJSON(res, 400, { error: 'Pon el precio mensual en USD de los planes Pro y Studio' });
    const lpb = parseInt(d.likesPerBonus, 10), lbc = num(d.likesBonusCup), rpb = parseInt(d.referralsPerBonus, 10), rbc = num(d.referralBonusCup);
    if (!(lpb >= 1) || !(rpb >= 1) || !(lbc >= 0) || !(rbc >= 0)) return sendJSON(res, 400, { error: 'Revisa los números de los bonos' });
    if (d.referralMinBeats !== undefined) {
      const minBeats = parseInt(d.referralMinBeats, 10);
      if (!(minBeats >= 0 && minBeats <= 100)) return sendJSON(res, 400, { error: 'Los beats mínimos para cobrar referidos van de 0 a 100' });
      db.prepare('UPDATE platform_config SET referral_min_beats = ? WHERE id = 1').run(minBeats);
    }
    if (d.referralMinSalesCup !== undefined) {
      const minimo = parsePrecio(d.referralMinSalesCup, 0);
      db.prepare('UPDATE platform_config SET referral_min_sales_cup = ? WHERE id = 1').run(Math.max(0, minimo));
    }
    if (d.subidas && typeof d.subidas === 'object') {
      db.prepare('UPDATE platform_config SET prod_beats_on = ?, prod_packs_on = ? WHERE id = 1').run(d.subidas.beats === false ? 0 : 1, d.subidas.packs === false ? 0 : 1);
    }
    if (d.payoutDays && typeof d.payoutDays === 'object') {
      const plazos = {};
      for (const k of Object.keys(PLAZOS_FABRICA)) {
        const n = Number(String(d.payoutDays[k] ?? '').trim());
        if (!Number.isInteger(n) || n < 1 || n > 60) return sendJSON(res, 400, { error: `Los días para pagar los retiros del plan ${PRODUCER_PLANS[k].label} van de 1 a 60 (1 = 24 horas).` });
        plazos[k] = n;
      }
      const antes = plazosRetiro();
      db.prepare('UPDATE platform_config SET payout_days_json = ? WHERE id = 1').run(JSON.stringify(plazos));
      aplicarPlazos();
      // queda anotado para los productores del plan que cambió
      for (const k of Object.keys(plazos)) {
        if (plazos[k] === antes[k]) continue;
        for (const p of db.prepare("SELECT id FROM producers WHERE COALESCE(plan, 'free') = ?").all(k)) {
          anotar(p.id, 'Cambió el plazo de pago de retiros de tu plan', `${PRODUCER_PLANS[k].label}: de ${plazoTexto(antes[k])} a ${plazoTexto(plazos[k])}. Aplica a los retiros que pidas desde ahora.`);
        }
      }
    }
    const tasas = {};
    if (d.payoutRates && typeof d.payoutRates === 'object') {
      for (const [code, v] of Object.entries(d.payoutRates)) {
        const c = String(code).toUpperCase().replace(/[^A-Z0-9_]/g, '').slice(0, 30);
        if (!c || c === 'CUP') continue;
        const fee = Math.max(0, num(v && v.fee) || 0);
        tasas[c] = { fee };
      }
    }
    db.prepare(`UPDATE platform_config SET admin_phone = ?, plan_price_pro_usd = ?, plan_price_studio_usd = ?,
                likes_per_bonus = ?, likes_bonus_cup = ?, referrals_per_bonus = ?, referral_bonus_cup = ?, payout_rates_json = ? WHERE id = 1`)
      .run(String(d.adminPhone || '').slice(0, 40).trim(), pro, studio, lpb, lbc, rpb, rbc, JSON.stringify(tasas));
    sendJSON(res, 200, { ok: true, planPriceProCup: planPriceCup('pro'), planPriceStudioCup: planPriceCup('studio') });
  } catch {
    sendJSON(res, 400, { error: 'Solicitud inválida' });
  }
});

// ---------- Saldo, bonos, referidos y retiros de productores ----------
function redondear(n) { return Math.round((Number(n) || 0) * 100) / 100; }

function configBonos() {
  const c = db.prepare('SELECT likes_per_bonus, likes_bonus_cup, referrals_per_bonus, referral_bonus_cup, referral_min_sales_cup, referral_min_beats, payout_rates_json FROM platform_config WHERE id = 1').get();
  let tasas = {};
  try { tasas = JSON.parse(c.payout_rates_json || '{}'); } catch { tasas = {}; }
  return {
    likesPorBono: Math.max(1, Number(c.likes_per_bonus) || 1000),
    bonoLikesCup: Math.max(0, Number(c.likes_bonus_cup) || 0),
    referidosPorBono: Math.max(1, Number(c.referrals_per_bonus) || 10),
    bonoReferidosCup: Math.max(0, Number(c.referral_bonus_cup) || 0),
    referidosMinVentasCup: Math.max(0, Number(c.referral_min_sales_cup) || 0),
    referidosMinBeats: Math.max(0, parseInt(c.referral_min_beats, 10) || 0),
    tasasRetiro: tasas,
  };
}

function nuevoCodigoReferido() {
  for (let i = 0; i < 20; i++) {
    const code = crypto.randomBytes(4).toString('hex').toUpperCase().slice(0, 7);
    if (!db.prepare('SELECT id FROM producers WHERE referral_code = ?').get(code)) return code;
  }
  return crypto.randomBytes(6).toString('hex').toUpperCase();
}

function codigoReferido(full) {
  if (full.referral_code) return full.referral_code;
  const code = nuevoCodigoReferido();
  db.prepare('UPDATE producers SET referral_code = ? WHERE id = ?').run(code, full.id);
  return code;
}

// Un referido cuenta para el bono cuando su cuenta está aprobada y él también cumple los mínimos
// (lo ganado vendiendo sus beats y los beats aprobados), igual que se le pide a quien lo invitó.
function estadoReferido(ref, cfg) {
  if (!ref.approved) return { cuenta: false, faltaVentas: false, faltaBeats: false };
  const faltaVentas = gananciaVentasCup(ref.id) + 1e-9 < cfg.referidosMinVentasCup;
  const faltaBeats = beatsSubidos(ref.id) < cfg.referidosMinBeats;
  return { cuenta: !faltaVentas && !faltaBeats, faltaVentas, faltaBeats };
}
function referidosAprobados(producerId, cfg) {
  const c = cfg || configBonos();
  return db.prepare('SELECT id, approved FROM producers WHERE referred_by = ? AND approved = 1').all(producerId)
    .filter(r => estadoReferido(r, c).cuenta).length;
}

// Convierte likes (Studio, pistas de Playlist) y referidos en créditos a favor del productor. Idempotente.
// Lo que el productor ganó vendiendo sus beats (ventas aprobadas, en CUP, ya sin la comisión)
// Beats que el productor tiene subidos y aprobados (a la venta o ya vendidos; la Playlist no cuenta)
function beatsSubidos(producerId) {
  return db.prepare("SELECT COUNT(*) as c FROM tracks WHERE producer_id = ? AND is_playlist = 0 AND is_pack = 0 AND approval_status = 'approved'").get(producerId).c;
}
// ¿Ya puede cobrar sus referidos? Tiene que haber ganado el mínimo vendiendo y tener el mínimo de beats subidos.
function cobraReferidos(producerId, cfg) {
  return gananciaVentasCup(producerId) + 1e-9 >= cfg.referidosMinVentasCup && beatsSubidos(producerId) >= cfg.referidosMinBeats;
}
function gananciaVentasCup(producerId) {
  return db.prepare("SELECT COALESCE(SUM(producer_earning_cup), 0) as t FROM orders WHERE producer_id = ? AND status = 'approved'").get(producerId).t;
}

function acreditarBonos(producerId) {
  const full = producerFull(producerId);
  if (!full) return;
  const cfg = configBonos();
  const plan = planEfectivo(full);
  if ((full.plan || 'free') === 'studio' && plan === PRODUCER_PLANS.studio && cfg.bonoLikesCup > 0) {
    const pistas = db.prepare('SELECT id, title, likes, bonus_units_credited FROM tracks WHERE producer_id = ? AND is_playlist = 1 AND approval_status = ?').all(producerId, 'approved');
    for (const t of pistas) {
      const unidades = Math.floor((t.likes || 0) / cfg.likesPorBono);
      const nuevas = unidades - (t.bonus_units_credited || 0);
      if (nuevas > 0) {
        db.prepare('INSERT INTO producer_credits (producer_id, kind, amount_cup, detail) VALUES (?, ?, ?, ?)')
          .run(producerId, 'likes', nuevas * cfg.bonoLikesCup, `"${t.title}" llegó a ${unidades * cfg.likesPorBono} me gusta en Playlist`);
        db.prepare('UPDATE tracks SET bonus_units_credited = ? WHERE id = ?').run(unidades, t.id);
      }
    }
  }
  // Los bonos por referidos se pagan en CUP y solo cuando el productor ya ganó el mínimo vendiendo sus beats
  // y subió el mínimo de beats. Mientras tanto se van acumulando y se acreditan todos juntos al cumplirlo.
  if (cfg.bonoReferidosCup > 0 && cobraReferidos(producerId, cfg)) {
    const total = referidosAprobados(producerId, cfg);
    const unidades = Math.floor(total / cfg.referidosPorBono);
    const nuevas = unidades - (full.referral_units_credited || 0);
    if (nuevas > 0) {
      db.prepare('INSERT INTO producer_credits (producer_id, kind, amount_cup, detail) VALUES (?, ?, ?, ?)')
        .run(producerId, 'referidos', nuevas * cfg.bonoReferidosCup, `Llegaste a ${unidades * cfg.referidosPorBono} productores referidos aprobados`);
      db.prepare('UPDATE producers SET referral_units_credited = ? WHERE id = ?').run(unidades, producerId);
    }
  }
}

const MONEDAS_SIN_DECIMALES = ['CUP', 'SALDO_MOVIL'];
// Decimales de cada moneda: CUP y Saldo Móvil van en enteros; las cripto como BNB valen mucho por unidad
// y un beat cuesta una fracción pequeña (0,016 BNB), así que llevan 6 decimales; el resto, 2.
function decimalesMoneda(code) {
  const c = String(code || '').toUpperCase();
  if (MONEDAS_SIN_DECIMALES.includes(c)) return 0;
  if (/^(BNB|BTC|ETH|SOL|TRX)(_|$)/.test(c)) return 6;
  return 2;
}
function redondearMoneda(n, moneda) {
  const dec = decimalesMoneda(moneda);
  const f = Math.pow(10, dec);
  return Math.round((Number(n) || 0) * f) / f;
}
// Importe para mostrar en textos: con coma decimal y los decimales de esa moneda (19,05 · 1500)
function fmtMonto(n, moneda) {
  const dec = decimalesMoneda(moneda);
  return (Number(n) || 0).toLocaleString('es', { minimumFractionDigits: dec, maximumFractionDigits: dec });
}
const ETIQUETAS_VIEJAS = { USDT_BEP20: 'USDT (BEP20)', USDT_TRC20: 'USDT (TRC20)', USDT_POLYGON: 'USDT (Polygon)', BNB_BEP20: 'BNB (BEP20)', SALDO_MOVIL: 'Saldo Móvil' };
// Precio que sale en la licencia y en la verificación: lo calcula el servidor, nunca lo manda el comprador
function etiquetaPrecioVenta(priceCup, pago) {
  const cup = `${Number(priceCup || 0).toLocaleString('es', { maximumFractionDigits: 2 })} CUP`;
  if (!pago || pago.moneda === 'CUP') return cup;
  const dec = decimalesMoneda(pago.moneda);
  return `${Number(pago.unidades).toLocaleString('es', { minimumFractionDigits: dec, maximumFractionDigits: dec })} ${unidadMoneda(pago.moneda)} (${cup})`;
}
// Nombre de la moneda junto a un importe. QvaPay es el método de pago; su moneda se llama QUSD.
function unidadMoneda(code) {
  return code === 'QVAPAY' ? 'QUSD' : etiquetaMoneda(code);
}
function etiquetaMoneda(code) {
  if (!code || code === 'CUP') return 'CUP';
  // QvaPay es el método de pago; su moneda se llama QUSD (saldos, importes, retiros y movimientos)
  if (code === 'QVAPAY') return 'QUSD';
  const r = ratesMap()[code];
  return (r && r.label) || ETIQUETAS_VIEJAS[code] || code;
}
// Pasa un precio en CUP a la moneda en que pagó el comprador, con la tasa de venta actual.
// Si esa moneda no tiene tasa, queda en CUP.
function montoEnMoneda(priceCup, currency) {
  const code = String(currency || 'CUP');
  if (code === 'CUP') return { moneda: 'CUP', unidades: redondearMoneda(priceCup, 'CUP'), tasa: 1 };
  const r = ratesMap()[code];
  const tasa = r ? Number(r.cupPerUnit) || 0 : 0;
  if (!(tasa > 0)) return { moneda: 'CUP', unidades: redondearMoneda(priceCup, 'CUP'), tasa: 1 };
  return { moneda: code, unidades: redondearMoneda(priceCup / tasa, code), tasa };
}

// Saldo del productor por billetera (moneda), como un libro de movimientos:
//   ventas aprobadas (en la moneda que pagó el comprador, menos la comisión)
// + bonos y cargos (planes pagados con saldo)
// − retiros pedidos o pagados (los cancelados no cuentan)
// Las ventas marcadas como pagadas con el sistema viejo (sin retiro) ya no suman.
function saldoDisponible(producerId) {
  const ordenes = db.prepare(`
    SELECT id, track_title, license_type, price_cup_at_sale, commission_percent_at_sale, producer_earning_cup,
           COALESCE(NULLIF(wallet_currency, ''), 'CUP') as moneda, paid_units, producer_earning_units,
           COALESCE(NULLIF(approved_at, ''), created_at) as fecha
    FROM orders
    WHERE producer_id = ? AND status = 'approved' AND COALESCE(pago_metodo, '') != 'gratis' AND NOT (COALESCE(producer_paid, 0) = 1 AND withdrawal_id IS NULL)
    ORDER BY fecha ASC
  `).all(producerId);
  const creditos = db.prepare('SELECT * FROM producer_credits WHERE producer_id = ? ORDER BY id').all(producerId);
  const retiros = db.prepare("SELECT * FROM producer_withdrawals WHERE producer_id = ? AND status IN ('pending', 'paid')").all(producerId);
  const mapa = {};
  const billetera = (code) => {
    if (!mapa[code]) mapa[code] = { code, label: etiquetaMoneda(code), unidades: 0, cupEquivalente: 0, ventas: 0, bonos: 0, cargos: 0, retirado: 0 };
    return mapa[code];
  };
  let totalVentas = 0, totalBonos = 0;
  for (const o of ordenes) {
    const b = billetera(o.moneda);
    const u = Number(o.producer_earning_units) || 0;
    b.unidades += u; b.ventas += u;
    b.cupEquivalente += o.producer_earning_cup || 0;
    totalVentas += o.producer_earning_cup || 0;
  }
  for (const c of creditos) {
    const moneda = c.currency || 'CUP';
    const b = billetera(moneda);
    const u = moneda === 'CUP' || c.amount_units == null ? (c.amount_cup || 0) : Number(c.amount_units) || 0;
    b.unidades += u;
    b.cupEquivalente += c.amount_cup || 0;
    if (u > 0) { b.bonos += u; totalBonos += c.amount_cup || 0; } else b.cargos += u;
  }
  for (const w of retiros) {
    const b = billetera(w.wallet || 'CUP');
    const u = w.debit_units != null ? Number(w.debit_units) : ((w.wallet || 'CUP') === 'CUP' ? w.amount_cup : w.amount_units);
    b.unidades -= u; b.retirado += u;
    b.cupEquivalente -= w.amount_cup || 0;
  }
  const billeteras = Object.values(mapa).map(b => ({
    ...b,
    unidades: redondearMoneda(b.unidades, b.code),
    ventas: redondearMoneda(b.ventas, b.code),
    bonos: redondearMoneda(b.bonos, b.code),
    cargos: redondearMoneda(b.cargos, b.code),
    retirado: redondearMoneda(b.retirado, b.code),
    cupEquivalente: redondear(Math.max(0, b.cupEquivalente)),
  })).filter(b => b.unidades > 0.0001).sort((a, b) => (a.code === 'CUP' ? -1 : b.code === 'CUP' ? 1 : a.code.localeCompare(b.code)));
  const total = redondear(billeteras.reduce((s, b) => s + b.cupEquivalente, 0));
  return { ordenes, creditos, billeteras, totalVentas: redondear(totalVentas), totalBonos: redondear(totalBonos), total };
}

// Lo que la plataforma le debe a un productor (saldo + retiro en curso), en CUP de referencia.
function deudaConProductor(producerId) {
  const pend = db.prepare("SELECT COALESCE(SUM(amount_cup), 0) as t FROM producer_withdrawals WHERE producer_id = ? AND status = 'pending'").get(producerId).t;
  return redondear(saldoDisponible(producerId).total + pend);
}

function normalizarFecha(f) {
  const t = String(f || '');
  if (!t) return '';
  return t.includes('T') ? t : t.replace(' ', 'T') + 'Z';
}

// Historial de todo lo que pasa con el dinero del productor.
function movimientosProductor(producerId) {
  const lista = [];
  const ventas = db.prepare(`
    SELECT id, track_title, license_type, terms_v, commission_percent_at_sale, producer_earning_cup, producer_paid, withdrawal_id,
           COALESCE(NULLIF(wallet_currency, ''), 'CUP') as moneda, paid_units, producer_earning_units, price_cup_at_sale,
           COALESCE(NULLIF(approved_at, ''), created_at) as fecha
    FROM orders WHERE producer_id = ? AND status = 'approved' AND COALESCE(pago_metodo, '') != 'gratis'
  `).all(producerId);
  for (const o of ventas) {
    const antiguo = o.producer_paid && !o.withdrawal_id;
    lista.push({
      clave: 'venta:' + o.id, id: o.id, borrable: true,
      fecha: normalizarFecha(o.fecha), tipo: 'venta',
      titulo: `Venta · ${o.track_title}`,
      detalle: `${etiquetaLicencia(o.license_type, o.terms_v)} · el comprador pagó ${fmtMonto(o.paid_units || o.price_cup_at_sale, o.moneda)} ${unidadMoneda(o.moneda)} · comisión ${o.commission_percent_at_sale || 0}%`,
      moneda: o.moneda, label: etiquetaMoneda(o.moneda), unidades: Number(o.producer_earning_units) || 0,
      estado: antiguo ? 'cobrada antes' : '',
    });
  }
  // Ventas que el administrador todavía no aprueba: se ven, pero no suman hasta aprobarse
  for (const o of db.prepare(`
    SELECT id, track_title, license_type, terms_v, created_at, COALESCE(NULLIF(wallet_currency, ''), 'CUP') as moneda, paid_units, price_cup_at_sale
    FROM orders WHERE producer_id = ? AND status = 'pending'
  `).all(producerId)) {
    lista.push({
      clave: 'venta:' + o.id, id: o.id, borrable: false,
      fecha: normalizarFecha(o.created_at), tipo: 'venta',
      titulo: `Venta · ${o.track_title}`,
      detalle: `${etiquetaLicencia(o.license_type, o.terms_v)} · el comprador pagó ${fmtMonto(o.paid_units || o.price_cup_at_sale, o.moneda)} ${unidadMoneda(o.moneda)} · se suma cuando el administrador apruebe el pago`,
      moneda: o.moneda, label: etiquetaMoneda(o.moneda), unidades: 0, estado: 'esperando aprobación',
    });
  }
  for (const c of db.prepare('SELECT * FROM producer_credits WHERE producer_id = ?').all(producerId)) {
    const moneda = c.currency || 'CUP';
    const u = moneda === 'CUP' || c.amount_units == null ? c.amount_cup : Number(c.amount_units);
    const titulos = { likes: 'Bono por me gusta', referidos: 'Bono por referidos', plan: 'Plan pagado con tu saldo', hot: 'Hot pagado con tu saldo' };
    lista.push({
      clave: 'credito:' + c.id, id: c.id, borrable: true,
      fecha: normalizarFecha(c.created_at), tipo: c.kind === 'plan' ? 'plan' : c.kind === 'hot' ? 'hot' : 'bono',
      titulo: titulos[c.kind] || 'Ajuste', detalle: c.detail || '',
      moneda, label: etiquetaMoneda(moneda), unidades: u, estado: '',
    });
  }
  for (const r of db.prepare("SELECT * FROM plan_requests WHERE producer_id = ? AND COALESCE(receipt_filename, '') != ''").all(producerId)) {
    const nombre = (PRODUCER_PLANS[r.plan] || {}).label || r.plan;
    const estados = { pending: 'en revisión', approved: 'aprobado', rejected: 'rechazado' };
    lista.push({
      clave: 'plan:' + r.id, id: r.id, borrable: r.status !== 'pending',
      fecha: normalizarFecha(r.created_at), tipo: 'plan',
      titulo: `Compra de plan ${nombre} por transferencia`,
      detalle: `${r.months} ${r.months === 1 ? 'mes' : 'meses'} · ${Number(r.amount_cup).toLocaleString('es')} CUP` +
        (r.status === 'approved' && r.paid_until_result ? ` · activo hasta ${r.paid_until_result}` : '') +
        (r.status === 'rejected' && r.reject_reason ? ` · ${r.reject_reason}` : '') + ' · no toca tu saldo',
      moneda: 'CUP', label: 'CUP', unidades: 0, estado: estados[r.status] || r.status,
    });
  }
  for (const h of db.prepare(`SELECT h.*, t.title FROM hot_requests h LEFT JOIN tracks t ON t.id = h.track_id
                              WHERE h.producer_id = ? AND COALESCE(h.receipt_filename, '') != ''`).all(producerId)) {
    const estados = { pending: 'en revisión', approved: 'aprobado', rejected: 'rechazado' };
    lista.push({
      clave: 'hotreq:' + h.id, id: h.id, borrable: h.status !== 'pending',
      fecha: normalizarFecha(h.created_at), tipo: 'hot',
      titulo: `Hot por transferencia · ${h.title || 'beat'}`,
      detalle: `${h.weeks} ${h.weeks === 1 ? 'semana' : 'semanas'} · ${Number(h.amount_cup).toLocaleString('es')} CUP` +
        (h.status === 'approved' && h.ends_at ? ` · en portada hasta ${normalizarFecha(h.ends_at).slice(0, 10)}` : '') +
        (h.status === 'rejected' && h.reject_reason ? ` · ${h.reject_reason}` : '') + ' · no toca tu saldo',
      moneda: 'CUP', label: 'CUP', unidades: 0, estado: estados[h.status] || h.status,
    });
  }
  for (const w of db.prepare('SELECT * FROM producer_withdrawals WHERE producer_id = ?').all(producerId)) {
    const moneda = w.wallet || 'CUP';
    const u = w.debit_units != null ? Number(w.debit_units) : (moneda === 'CUP' ? w.amount_cup : w.amount_units);
    const estados = { pending: 'en curso', paid: 'pagado', cancelled: 'cancelado (se devolvió a tu saldo)' };
    const dec = decimalesMoneda(w.currency);
    lista.push({
      clave: 'retiro:' + w.id, id: w.id, borrable: w.status !== 'pending',
      fecha: normalizarFecha(w.created_at), tipo: 'retiro',
      titulo: 'Retiro de dinero',
      detalle: `Recibes ${Number(w.net_units).toLocaleString('es', { minimumFractionDigits: dec, maximumFractionDigits: dec })} ${w.currency_label || w.currency}` +
        (w.fee_units ? ` (fee de red ${fmtMonto(w.fee_units, w.currency)})` : '') + ` · ${w.account_text}` + (w.note ? ` · ${w.note}` : ''),
      moneda, label: etiquetaMoneda(moneda), unidades: w.status === 'cancelled' ? 0 : -u, montoOriginal: -u,
      estado: estados[w.status] || w.status,
      comprobanteUrl: w.proof_filename ? `/api/producer/withdrawals/${w.id}/comprobante` : '',
      fueraDePlazo: w.due_at ? (w.status === 'paid' ? fechaUtc(w.resolved_at) > fechaUtc(w.due_at) : w.status === 'pending' && Date.now() > fechaUtc(w.due_at).getTime()) : false,
    });
  }
  for (const pgo of db.prepare('SELECT * FROM producer_payouts WHERE producer_id = ?').all(producerId)) {
    lista.push({
      clave: 'pago:' + pgo.id, id: pgo.id, borrable: true,
      fecha: normalizarFecha(pgo.created_at), tipo: 'retiro', titulo: 'Pago recibido (sistema anterior)',
      detalle: `${pgo.orders_count || 0} ventas${pgo.note ? ' · ' + pgo.note : ''}`,
      moneda: 'CUP', label: 'CUP', unidades: 0, montoOriginal: -pgo.amount_cup, estado: 'pagado',
    });
  }
  // más nuevo primero; si dos pasan en el mismo segundo, el último creado arriba
  lista.sort((a, b) => String(b.fecha).localeCompare(String(a.fecha)) || (b.id - a.id));
  return lista;
}

// ---------- Historiales: borrar (ocultar) y restaurar ----------
function clavesOcultas(lista) {
  return new Set(db.prepare('SELECT clave FROM historial_oculto WHERE lista = ?').all(lista).map(r => r.clave));
}
function contarOcultas(lista) {
  return db.prepare('SELECT COUNT(*) as n FROM historial_oculto WHERE lista = ?').get(lista).n;
}
function sinOcultos(lista, items, claveDe) {
  const oc = clavesOcultas(lista);
  return oc.size ? items.filter(x => !oc.has(claveDe(x))) : items;
}
// accion 'ocultar' con las claves permitidas, o 'restaurar' para volver a mostrar todo
async function cambiarHistorial(req, res, lista, permitidas) {
  let d;
  try { d = jsonObjeto((await readBody(req, 256 * 1024)).toString('utf8') || '{}'); }
  catch { return sendJSON(res, 400, { error: 'Solicitud inválida' }); }
  if (d.accion === 'restaurar') {
    const n = db.prepare('DELETE FROM historial_oculto WHERE lista = ?').run(lista).changes;
    return sendJSON(res, 200, { ok: true, restaurados: n });
  }
  if (d.accion !== 'ocultar' || !Array.isArray(d.claves)) return sendJSON(res, 400, { error: 'Solicitud inválida' });
  const ok = permitidas();
  const claves = [...new Set(d.claves.map(String))].filter(c => ok.has(c));
  if (!claves.length) return sendJSON(res, 400, { error: 'No hay nada que se pueda borrar (lo que está en curso no se borra).' });
  const st = db.prepare('INSERT OR IGNORE INTO historial_oculto (lista, clave) VALUES (?, ?)');
  db.exec('BEGIN');
  try { for (const c of claves) st.run(lista, c); db.exec('COMMIT'); }
  catch (e) { db.exec('ROLLBACK'); throw e; }
  sendJSON(res, 200, { ok: true, borrados: claves.length, ignorados: d.claves.length - claves.length });
}
const clavesBorrables = (items) => new Set(items.filter(m => m.borrable).map(m => m.clave));

route('GET', '/api/producer/movimientos', (req, res) => {
  const producer = getAuthedProducer(req);
  if (!producer) return sendJSON(res, 401, { error: 'No autorizado' });
  acreditarBonos(producer.id);
  const lista = 'p:' + producer.id;
  sendJSON(res, 200, {
    movimientos: sinOcultos(lista, movimientosProductor(producer.id), m => m.clave),
    ocultos: contarOcultas(lista),
    billeteras: saldoDisponible(producer.id).billeteras,
  });
});

route('POST', '/api/producer/historial', async (req, res) => {
  const producer = getAuthedProducer(req);
  if (!producer) return sendJSON(res, 401, { error: 'No autorizado' });
  return cambiarHistorial(req, res, 'p:' + producer.id, () => clavesBorrables(movimientosProductor(producer.id)));
});

route('GET', '/api/admin/producers/:id/movimientos', (req, res, params) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const p = producerFull(Number(params.id));
  if (!p) return sendJSON(res, 404, { error: 'Productor no encontrado' });
  const lista = 'admin:movs:' + p.id;
  sendJSON(res, 200, {
    nombre: p.name,
    movimientos: sinOcultos(lista, movimientosProductor(p.id), m => m.clave),
    ocultos: contarOcultas(lista),
    billeteras: saldoDisponible(p.id).billeteras,
  });
});

// Historiales del panel: compras, planes, retiros y movimientos de cada productor
route('POST', '/api/admin/historial/:lista', async (req, res, params, query) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  if (params.lista === 'compras') {
    return cambiarHistorial(req, res, 'admin:compras', () =>
      new Set(db.prepare("SELECT id FROM orders WHERE status IN ('approved', 'rejected')").all().map(r => 'orden:' + r.id)));
  }
  if (params.lista === 'planes') {
    return cambiarHistorial(req, res, 'admin:planes', () =>
      new Set(db.prepare("SELECT id FROM plan_requests WHERE status != 'pending'").all().map(r => 'plan:' + r.id)));
  }
  if (params.lista === 'retiros') {
    return cambiarHistorial(req, res, 'admin:retiros', () => new Set([
      ...db.prepare("SELECT id FROM producer_withdrawals WHERE status != 'pending'").all().map(r => 'retiro:' + r.id),
      ...db.prepare('SELECT id FROM producer_payouts').all().map(r => 'pago:' + r.id),
    ]));
  }
  if (params.lista === 'hots') {
    return cambiarHistorial(req, res, 'admin:hots', () =>
      new Set(db.prepare("SELECT id FROM hot_requests WHERE status = 'rejected' OR (status = 'approved' AND ends_at <= datetime('now'))").all().map(r => 'hot:' + r.id)));
  }
  if (params.lista === 'movs') {
    const p = producerFull(Number(query.get('productor')));
    if (!p) return sendJSON(res, 404, { error: 'Productor no encontrado' });
    return cambiarHistorial(req, res, 'admin:movs:' + p.id, () => clavesBorrables(movimientosProductor(p.id)));
  }
  sendJSON(res, 404, { error: 'Historial desconocido' });
});

function ratesMap() {
  const row = db.prepare('SELECT rates_json FROM exchange_rates WHERE id = 1').get();
  let rates = [];
  try { rates = JSON.parse(row.rates_json || '[]'); } catch { rates = []; }
  return Object.fromEntries(rates.map(r => [r.code, r]));
}

// Fee de red que el admin descuenta al transferir (USDT, etc.). No hay conversión:
// cada billetera se cobra en la misma moneda en que pagaron los compradores.
// La tasa de venta solo se usa para mostrar el equivalente en CUP.
function condicionesRetiro(code) {
  if (code === 'CUP') return { rate: 1, fee: 0, label: 'CUP' };
  const cfg = configBonos();
  const r = ratesMap()[code] || {};
  const t = cfg.tasasRetiro[code] || {};
  return { rate: Number(r.cupPerUnit) || 0, fee: Math.max(0, Number(t.fee) || 0), label: code === 'QVAPAY' ? 'QUSD' : (r.label || etiquetaMoneda(code)) };
}

function calcularRetiroBilletera(b, code, monto) {
  const cantidad = monto == null ? b.unidades : monto;
  if (code !== b.code) return { ok: false, error: `El saldo en ${b.label} se cobra en ${b.label}.`, label: b.label, rate: 0, fee: 0 };
  const c = condicionesRetiro(code);
  const dec = decimalesMoneda(code);
  const f = (n) => Math.floor(n * Math.pow(10, dec) + 1e-9) / Math.pow(10, dec);
  const neto = cantidad - c.fee;
  if (neto <= 0) return { ...c, label: b.label, ok: false, error: 'Ese monto no alcanza para cubrir el fee de red.' };
  return { ...c, label: b.label, ok: true, directo: true, amountUnits: f(cantidad), netUnits: f(neto), netCup: redondear(neto * (c.rate || 0)), decimals: dec };
}

function retiroPendiente(producerId) {
  return db.prepare("SELECT * FROM producer_withdrawals WHERE producer_id = ? AND status = 'pending' ORDER BY id DESC LIMIT 1").get(producerId) || null;
}

function telefonoAdmin() {
  const cfgTel = db.prepare('SELECT admin_phone FROM platform_config WHERE id = 1').get();
  const pinfo = db.prepare('SELECT contact_phone FROM payment_info WHERE id = 1').get();
  return (cfgTel && cfgTel.admin_phone) || (pinfo && pinfo.contact_phone) || '';
}

route('GET', '/api/producer/withdrawals', (req, res) => {
  const producer = getAuthedProducer(req);
  if (!producer) return sendJSON(res, 401, { error: 'No autorizado' });
  acreditarBonos(producer.id);
  const full = producerFull(producer.id);
  const saldo = saldoDisponible(producer.id);
  let cuentas = [];
  try { cuentas = JSON.parse(full.accounts_json || '[]'); } catch { cuentas = []; }
  const monedas = [...new Set(cuentas.map(c => c.currency))];
  const billeteras = saldo.billeteras.map(b => ({
    code: b.code, label: b.label, unidades: b.unidades, cupEquivalente: b.cupEquivalente, ventas: b.ventas, bonos: b.bonos,
    decimales: decimalesMoneda(b.code),
    opciones: monedas.filter(m => m === b.code).map(code => ({
      code, cuentas: cuentas.filter(c => c.currency === code), ...calcularRetiroBilletera(b, code),
    })),
  }));
  // compatibilidad: opciones de la billetera de CUP
  const cupB = billeteras.find(b => b.code === 'CUP');
  const opciones = cupB ? cupB.opciones : [];
  const historial = db.prepare('SELECT * FROM producer_withdrawals WHERE producer_id = ? ORDER BY id DESC LIMIT 30').all(producer.id);
  const plan = planEfectivo(full);
  sendJSON(res, 200, {
    saldo: { total: saldo.total, ventas: saldo.totalVentas, bonos: saldo.totalBonos, creditos: saldo.creditos },
    billeteras,
    pendiente: retiroPendiente(producer.id),
    historial,
    opciones,
    plazo: plan.payout,
    plazoDias: plan.payoutDays,
    adminPhone: telefonoAdmin(),
  });
});

route('POST', '/api/producer/withdrawals', async (req, res) => {
  const producer = getAuthedProducer(req);
  if (!producer) return sendJSON(res, 401, { error: 'No autorizado' });
  let currency = 'CUP';
  let walletPedida = '';
  let currencyPedida = '';
  let montoPedido = null;
  try {
    const body = jsonObjeto((await readBody(req, 1024 * 2)).toString('utf8') || '{}');
    currency = String(body.currency || 'CUP').slice(0, 30);
    currencyPedida = String(body.currency || '').slice(0, 30);
    walletPedida = String(body.wallet || '').slice(0, 30);
    montoPedido = body.amount == null || body.amount === '' ? null : parsePrecio(body.amount, 8);
  } catch { return sendJSON(res, 400, { error: 'Solicitud inválida' }); }

  if (retiroPendiente(producer.id)) return sendJSON(res, 409, { error: 'Ya tienes un retiro en curso.' });
  acreditarBonos(producer.id);
  const full = producerFull(producer.id);
  const saldo = saldoDisponible(producer.id);
  if (!saldo.billeteras.length) return sendJSON(res, 400, { error: 'No tienes saldo disponible para retirar.' });
  // sin billetera indicada: la de la moneda pedida si existe, si no la de CUP
  const codigoB = walletPedida || (saldo.billeteras.some(b => b.code === currency) ? currency : 'CUP');
  const b = saldo.billeteras.find(x => x.code === codigoB);
  if (!b) return sendJSON(res, 400, { error: 'No tienes saldo en esa moneda.' });
  // se cobra en la misma moneda del saldo (sin conversión)
  if (currencyPedida && currencyPedida !== b.code) return sendJSON(res, 400, { error: `El saldo en ${b.label} se cobra en ${b.label}.` });
  currency = b.code;

  let cuentas = [];
  try { cuentas = JSON.parse(full.accounts_json || '[]'); } catch { cuentas = []; }
  const cuentasMoneda = cuentas.filter(c => c.currency === currency);
  if (!cuentasMoneda.length) return sendJSON(res, 400, { error: `Primero agrega en tu Perfil una cuenta de cobro en ${b.label}.` });

  // se puede retirar la cantidad que quiera, siempre que no pase de lo que tiene en esa billetera
  const monto = montoPedido == null ? b.unidades : redondearMoneda(montoPedido, b.code);
  if (!(monto > 0)) return sendJSON(res, 400, { error: 'Escribe cuánto quieres retirar.' });
  if (monto > b.unidades + 1e-9) return sendJSON(res, 400, { error: `No puedes retirar más de lo que tienes: ${fmtMonto(b.unidades, b.code)} ${b.label}.` });
  const calc = calcularRetiroBilletera(b, currency, monto);
  if (!calc.ok) return sendJSON(res, 400, { error: calc.error });
  const montoCup = b.code === 'CUP' ? monto : redondear(b.cupEquivalente * (monto / b.unidades));

  const plan = planEfectivo(full);
  const due = new Date(Date.now() + plan.payoutDays * 86400000).toISOString();
  const cuentaTxt = cuentasMoneda.map(c => `${c.bank} ${c.number}`.trim()).join(' | ');
  const info = db.prepare(`INSERT INTO producer_withdrawals
      (producer_id, producer_name, amount_cup, currency, currency_label, rate_cup_per_unit, fee_units, amount_units, net_units, account_text, due_at, wallet, debit_units)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(full.id, full.name, montoCup, currency, calc.label, calc.rate, calc.fee, calc.amountUnits, calc.netUnits, cuentaTxt, due, b.code, monto);
  const wid = Number(info.lastInsertRowid);

  const fmt = (n, d) => Number(n).toLocaleString('es', { minimumFractionDigits: d, maximumFractionDigits: d });
  const dec = decimalesMoneda(currency);
  const recibe = `${fmt(calc.netUnits, dec)} ${calc.label}`;
  const detalle = `de ${fmt(monto, dec)} ${b.label}` + (calc.fee ? ` − fee de red ${fmt(calc.fee, dec)} = ${recibe}` : '');
  const mensaje = `Hola, soy ${full.name} (productor de Zona Beats). Acabo de solicitar un retiro ${detalle}.` +
    `\nCuenta: ${cuentaTxt}\nPlazo de mi plan ${plan.label}: ${plan.payout}.`;
  sendJSON(res, 201, { ok: true, id: wid, dueAt: due, adminPhone: telefonoAdmin(), whatsappText: mensaje });
});

route('GET', '/api/admin/withdrawals', (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const pendientes = db.prepare(`
    SELECT w.*, p.contact_phone as producer_phone, p.email as producer_email, p.plan as producer_plan
    FROM producer_withdrawals w LEFT JOIN producers p ON p.id = w.producer_id
    WHERE w.status = 'pending' ORDER BY w.due_at ASC
  `).all().map(w => ({
    ...w,
    ventas: db.prepare(`SELECT track_title, license_type, price_cup_at_sale, commission_percent_at_sale, producer_earning_cup,
                        COALESCE(NULLIF(wallet_currency, ''), 'CUP') as moneda, paid_units, producer_earning_units
                        FROM orders WHERE withdrawal_id = ?`).all(w.id),
    movimientos: movimientosProductor(w.producer_id).filter(m => m.moneda === (w.wallet || 'CUP') && (m.unidades || m.tipo === 'retiro')).slice(0, 15),
    saldoRestante: (saldoDisponible(w.producer_id).billeteras.find(b => b.code === (w.wallet || 'CUP')) || { unidades: 0 }).unidades,
    wallet_label: etiquetaMoneda(w.wallet || 'CUP'),
    bonos: db.prepare("SELECT kind, amount_cup, detail, COALESCE(currency, 'CUP') as moneda, amount_units FROM producer_credits WHERE withdrawal_id = ?").all(w.id),
  }));
  const ocR = clavesOcultas('admin:retiros');
  const historial = db.prepare("SELECT * FROM producer_withdrawals WHERE status != 'pending' ORDER BY COALESCE(NULLIF(resolved_at, ''), created_at) DESC, id DESC LIMIT 500").all()
    .filter(w => !ocR.has('retiro:' + w.id));
  const antiguos = db.prepare('SELECT * FROM producer_payouts ORDER BY created_at DESC, id DESC LIMIT 200').all()
    .filter(p => !ocR.has('pago:' + p.id));
  const retirosOcultos = contarOcultas('admin:retiros');
  // Saldos que todavía nadie pidió retirar (solo informativo)
  const sinSolicitar = db.prepare('SELECT id, name FROM producers').all().map(p => {
    const sd = saldoDisponible(p.id);
    return { producerId: p.id, name: p.name, totalCup: sd.total, billeteras: sd.billeteras.map(b => ({ code: b.code, label: b.label, unidades: b.unidades })) };
  }).filter(x => x.totalCup > 0 || x.billeteras.length);
  sendJSON(res, 200, { pendientes, historial, antiguos, sinSolicitar, ocultos: retirosOcultos });
});

route('POST', '/api/admin/withdrawals/:id/paid', async (req, res, params) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  let note = '';
  let comprobante = '';
  try {
    const b = await readBody(req, Math.ceil(MAX_RECEIPT_BYTES * 1.4) + 4096);
    if (b.length) { const d = jsonObjeto(b.toString('utf8')); note = String(d.note || '').slice(0, 300).trim(); comprobante = String(d.comprobante || ''); }
  } catch { return sendJSON(res, 400, { error: 'Solicitud inválida o imagen demasiado grande' }); }
  const w = db.prepare('SELECT * FROM producer_withdrawals WHERE id = ?').get(params.id);
  if (!w) return sendJSON(res, 404, { error: 'Retiro no encontrado' });
  if (w.status !== 'pending') return sendJSON(res, 409, { error: 'Este retiro ya fue resuelto' });
  let proof = '';
  if (comprobante) {
    proof = guardarImagenDataUrl(comprobante, 'pago-') || '';
    if (!proof) return sendJSON(res, 400, { error: 'La captura del pago debe ser una imagen JPG, PNG o WEBP de menos de 12 MB.' });
  }
  db.prepare("UPDATE producer_withdrawals SET status = 'paid', note = ?, proof_filename = ?, resolved_at = datetime('now') WHERE id = ?").run(note, proof, w.id);
  const tarde = Date.now() > fechaUtc(w.due_at).getTime();
  anotar(w.producer_id, 'Te pagó un retiro', `${fmtMonto(w.net_units, w.currency)} ${w.currency_label || w.currency} a ${w.account_text}` +
    (proof ? ' · con captura del pago' : ' · sin captura del pago') + (tarde ? ' · fuera del plazo de tu plan' : '') + (note ? ` · nota: ${note}` : ''));
  db.prepare('UPDATE orders SET producer_paid = 1 WHERE withdrawal_id = ?').run(w.id);
  db.prepare('UPDATE producer_credits SET paid = 1 WHERE withdrawal_id = ?').run(w.id);
  sendJSON(res, 200, { ok: true });
});

route('POST', '/api/admin/withdrawals/:id/cancel', async (req, res, params) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  let note = '';
  try { const b = await readBody(req, 2048); if (b.length) note = String(jsonObjeto(b.toString('utf8')).note || '').slice(0, 300).trim(); }
  catch { return sendJSON(res, 400, { error: 'Solicitud inválida' }); }
  const w = db.prepare('SELECT * FROM producer_withdrawals WHERE id = ?').get(params.id);
  if (!w) return sendJSON(res, 404, { error: 'Retiro no encontrado' });
  if (w.status !== 'pending') return sendJSON(res, 409, { error: 'Este retiro ya fue resuelto' });
  db.prepare("UPDATE producer_withdrawals SET status = 'cancelled', note = ?, resolved_at = datetime('now') WHERE id = ?").run(note, w.id);
  anotar(w.producer_id, 'Canceló un retiro', `${fmtMonto(w.net_units, w.currency)} ${w.currency_label || w.currency} (el dinero volvió a tu saldo)` + (note ? ` · motivo: ${note}` : ''));
  db.prepare('UPDATE orders SET withdrawal_id = NULL WHERE withdrawal_id = ?').run(w.id);
  db.prepare('UPDATE producer_credits SET withdrawal_id = NULL WHERE withdrawal_id = ?').run(w.id);
  sendJSON(res, 200, { ok: true });
});

route('GET', '/api/producer/stats', (req, res) => {
  const producer = getAuthedProducer(req);
  if (!producer) return sendJSON(res, 401, { error: 'No autorizado' });
  acreditarBonos(producer.id);
  const full = producerFull(producer.id);
  const plan = planEfectivo(full);
  const cfg = configBonos();
  const referidos = db.prepare('SELECT id, name, approved, created_at FROM producers WHERE referred_by = ? ORDER BY id DESC').all(full.id)
    .map(r => ({ ...r, ...estadoReferido(r, cfg) }));
  // «aprobados» = los que ya cuentan para el bono
  const aprobados = referidos.filter(r => r.cuenta).length;
  const enCamino = referidos.filter(r => r.approved && !r.cuenta).length;
  const bonosRef = db.prepare("SELECT COALESCE(SUM(amount_cup),0) as t FROM producer_credits WHERE producer_id = ? AND kind = 'referidos'").get(full.id).t;
  const out = {
    referidos: {
      code: codigoReferido(full),
      total: referidos.length,
      aprobados,
      enCamino,
      pendientes: referidos.filter(r => !r.approved).length,
      cadaCuantos: cfg.referidosPorBono,
      bonoCup: cfg.bonoReferidosCup,
      faltanParaBono: cfg.referidosPorBono - (aprobados % cfg.referidosPorBono),
      ganadoCup: bonosRef,
      minVentasCup: cfg.referidosMinVentasCup,
      ventasCup: redondear(gananciaVentasCup(full.id)),
      minBeats: cfg.referidosMinBeats,
      beatsSubidos: beatsSubidos(full.id),
      habilitado: cobraReferidos(full.id, cfg),
      // bonos ya ganados por referidos que esperan a que llegue al mínimo en ventas
      enEsperaCup: Math.max(0, Math.floor(aprobados / cfg.referidosPorBono) - (full.referral_units_credited || 0)) * cfg.bonoReferidosCup,
      // de cada invitado solo se dice qué le falta, no cuánto vendió
      lista: referidos.map(r => ({ name: r.name, approved: Boolean(r.approved), cuenta: r.cuenta, faltaVentas: r.faltaVentas, faltaBeats: r.faltaBeats, createdAt: r.created_at })),
    },
    statsPermitidas: plan.stats,
  };
  if (plan.stats) {
    const pistas = db.prepare(`
      SELECT t.id, t.title, t.plays, t.likes, t.is_playlist, t.approval_status, t.sold,
             (SELECT COUNT(*) FROM orders o WHERE o.track_id = t.id AND o.status = 'approved' AND COALESCE(o.pago_metodo, '') != 'gratis') as ventas,
             (SELECT COALESCE(SUM(o.producer_earning_cup),0) FROM orders o WHERE o.track_id = t.id AND o.status = 'approved' AND COALESCE(o.pago_metodo, '') != 'gratis') as ganado
      FROM tracks t WHERE t.producer_id = ? ORDER BY t.plays DESC
    `).all(full.id);
    out.pistas = pistas;
    out.totales = {
      reproducciones: pistas.reduce((s, t) => s + (t.plays || 0), 0),
      likes: pistas.reduce((s, t) => s + (t.likes || 0), 0),
      ventas: pistas.reduce((s, t) => s + (t.ventas || 0), 0),
      ganado: redondear(pistas.reduce((s, t) => s + (t.ganado || 0), 0)),
    };
    // reporte básico (Pro): lo de este mes; Studio además descarga el reporte mensual en PDF
    const m = datosMes(full.id, mesActual());
    out.mes = { clave: m.clave, texto: m.texto, ventas: m.ventas, ganado: m.ganado };
    if (planClave(full) === 'studio') out.reportes = [mesActual(), mesAnterior()].map(k => ({ mes: k, texto: textoMes(k) }));
  }
  if ((full.plan || 'free') === 'studio' && plan === PRODUCER_PLANS.studio) {
    out.bonoLikes = {
      cadaCuantos: cfg.likesPorBono,
      bonoCup: cfg.bonoLikesCup,
      pistas: db.prepare("SELECT id, title, likes, bonus_units_credited FROM tracks WHERE producer_id = ? AND is_playlist = 1 AND approval_status = 'approved' ORDER BY likes DESC").all(full.id),
      ganadoCup: db.prepare("SELECT COALESCE(SUM(amount_cup),0) as t FROM producer_credits WHERE producer_id = ? AND kind = 'likes'").get(full.id).t,
    };
  }
  sendJSON(res, 200, out);
});

// ---------- Reportes ----------
const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const mesActual = () => new Date().toISOString().slice(0, 7);
const mesAnterior = () => { const d = new Date(); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - 1); return d.toISOString().slice(0, 7); };
const textoMes = (k) => { const [y, m] = String(k).split('-').map(Number); return `${MESES[(m || 1) - 1]} de ${y}`; };
function datosMes(producerId, clave) {
  const fechaVenta = "substr(COALESCE(NULLIF(o.approved_at, ''), o.created_at), 1, 7)";
  const ventas = db.prepare(`SELECT o.track_title, o.license_type, o.terms_v, o.producer_earning_cup, o.price_cup_at_sale, o.verif_suplemento
    FROM orders o WHERE o.producer_id = ? AND o.status = 'approved' AND COALESCE(o.pago_metodo, '') != 'gratis' AND ${fechaVenta} = ?`).all(producerId, clave);
  const demos = db.prepare(`SELECT COUNT(*) as c FROM orders o WHERE o.producer_id = ? AND o.status = 'approved' AND o.pago_metodo = 'gratis' AND ${fechaVenta} = ?`).get(producerId, clave).c;
  const porLic = new Map(), porBeat = new Map();
  for (const v of ventas) {
    const n = etiquetaLicencia(v.license_type, v.terms_v);
    const a = porLic.get(n) || { nombre: n, ventas: 0, ganado: 0 }; a.ventas++; a.ganado += v.producer_earning_cup || 0; porLic.set(n, a);
    const b = porBeat.get(v.track_title) || { titulo: v.track_title, ventas: 0, ganado: 0 }; b.ventas++; b.ganado += v.producer_earning_cup || 0; porBeat.set(v.track_title, b);
  }
  const retiros = db.prepare("SELECT COUNT(*) as c, COALESCE(SUM(amount_cup), 0) as t FROM producer_withdrawals WHERE producer_id = ? AND status = 'paid' AND substr(COALESCE(NULLIF(resolved_at, ''), created_at), 1, 7) = ?").get(producerId, clave);
  return {
    clave, texto: textoMes(clave), ventas: ventas.length, demos,
    ganado: redondear(ventas.reduce((s, v) => s + (v.producer_earning_cup || 0), 0)),
    vendido: redondear(ventas.reduce((s, v) => s + (v.price_cup_at_sale || 0) - (v.verif_suplemento || 0), 0)),
    porLicencia: [...porLic.values()].sort((a, b) => b.ganado - a.ganado),
    porBeat: [...porBeat.values()].sort((a, b) => b.ventas - a.ventas || b.ganado - a.ganado).slice(0, 8),
    retiros: retiros.c, retirado: retiros.t,
    hots: db.prepare("SELECT COUNT(*) as c FROM hot_requests WHERE producer_id = ? AND status = 'approved' AND substr(created_at, 1, 7) = ?").get(producerId, clave).c,
    verificaciones: db.prepare("SELECT COUNT(*) as c FROM originalidad o JOIN tracks t ON t.id = o.track_id WHERE t.producer_id = ? AND substr(o.audd_at, 1, 7) = ?").get(producerId, clave).c,
  };
}
route('GET', '/api/producer/reporte', (req, res, params, query) => {
  const producer = getAuthedProducer(req);
  if (!producer) return sendJSON(res, 401, { error: 'No autorizado' });
  const full = producerFull(producer.id);
  if (planClave(full) !== 'studio') return sendJSON(res, 403, { error: 'El reporte mensual en PDF es del plan Studio.' });
  const clave = String(query.get('mes') || mesActual());
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(clave)) return sendJSON(res, 400, { error: 'Mes inválido' });
  const d = datosMes(full.id, clave);
  const perfil = db.prepare('SELECT artist_name FROM profile WHERE id = 1').get();
  const pdf = buildReporteMensualPdf({
    ...d, productor: full.name, mesTexto: d.texto,
    escuchados: db.prepare('SELECT title as titulo, plays, likes FROM tracks WHERE producer_id = ? AND is_pack = 0 ORDER BY plays DESC LIMIT 5').all(full.id),
    generado: new Date().toLocaleDateString('es', { day: '2-digit', month: 'long', year: 'numeric', timeZone: 'America/Havana' }),
    platformName: (perfil && perfil.artist_name) || 'Zona Beats',
  });
  res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': dispositionAdjunto(`Reporte ${d.texto}.pdf`), 'Content-Length': pdf.length, 'Cache-Control': 'private, no-store' });
  res.end(pdf);
});

route('GET', '/api/admin/orders-history', (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const orders = db.prepare(`
    SELECT o.*, p.name as producer_name
    FROM orders o LEFT JOIN producers p ON p.id = o.producer_id
    WHERE o.status IN ('approved', 'rejected') AND COALESCE(o.pago_metodo, '') != 'gratis' ORDER BY COALESCE(NULLIF(o.approved_at, ''), NULLIF(o.rejected_at, ''), o.created_at) DESC, o.id DESC
    LIMIT 3000
  `).all();
  // descargas de cada compra: cuántas, desde cuántas conexiones distintas y si llegó al tope
  const usos = new Map(db.prepare(`SELECT order_id, COUNT(*) as n, COUNT(DISTINCT ip) as ips, MAX(c) as maximo FROM
      (SELECT order_id, archivo, ip, COUNT(*) OVER (PARTITION BY order_id, archivo) as c FROM descargas) GROUP BY order_id`).all().map(r => [r.order_id, r]));
  const oc = clavesOcultas('admin:compras');
  sendJSON(res, 200, {
    orders: orders.filter(o => !oc.has('orden:' + o.id)).map(o => {
      const u = usos.get(o.id);
      return { ...o, descargas: u ? { total: u.n, conexiones: u.ips, agotada: u.maximo >= descargasPermitidas(o), limite: descargasPermitidas(o) } : null };
    }),
    ocultos: contarOcultas('admin:compras'), limiteDescargas: LIMITE_DESCARGAS,
  });
});

// ---- Panel: estado del almacenamiento (bucket y volumen) ----
function pesoCarpeta(dir, filtro) {
  let n = 0, bytes = 0;
  let nombres = [];
  try { nombres = fs.readdirSync(dir); } catch { return { archivos: 0, bytes: 0 }; }
  for (const f of nombres) {
    if (filtro && !filtro(f)) continue;
    try { const st = fs.statSync(path.join(dir, f)); if (st.isFile()) { n++; bytes += st.size; } } catch { /* se borró recién */ }
  }
  return { archivos: n, bytes };
}
function estadoAlmacenamiento() {
  const maestros = db.prepare('SELECT COUNT(*) as n, COALESCE(SUM(size), 0) as b FROM archivos_bucket').get();
  const grandes = db.prepare("SELECT COUNT(*) as n, COALESCE(SUM(stems_size), 0) as b FROM tracks WHERE stems_remote != '' AND stems_remote IS NOT NULL").get();
  const refs = maestrosReferenciados();
  const stemsLocales = new Set(db.prepare("SELECT stems_filename f FROM tracks WHERE stems_filename != '' AND (stems_remote = '' OR stems_remote IS NULL)").all().map(r => r.f));
  const pendientes = pesoCarpeta(UPLOADS_MASTERS, (f) => (refs.has(f) && !maestroRemoto(f)) || stemsLocales.has(f) || /^entrega-\d+-demo\./.test(f));
  return {
    activo: almacen.activo(),
    enBucket: { archivos: maestros.n + grandes.n, bytes: Number(maestros.b) + Number(grandes.b) },
    pendientes,
    volumen: { libres: espacioLibre(), previews: pesoCarpeta(UPLOADS_AUDIO).bytes, maestros: pesoCarpeta(UPLOADS_MASTERS).bytes },
    subiendo: estadoBucket.subiendo, ultimaRevision: estadoBucket.ultimaRevision, ultimoError: estadoBucket.ultimoError,
    cadaMinutos: Math.round(CADA_SUBIDA_MS / 60000),
  };
}
route('GET', '/api/admin/almacenamiento', (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  sendJSON(res, 200, estadoAlmacenamiento());
});
route('POST', '/api/admin/almacenamiento/probar', async (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  if (!rateLimit(req, 'almacen-probar', 10, 60 * 1000)) return sendJSON(res, 429, { error: 'Espera un minuto.' });
  const r = await almacen.probar();
  // si conecta, de una vez se revisa lo que falta subir
  if (r.ok) { subirMaestrosAlBucket().catch((e) => console.error('Bucket:', e.message)); revisarArchivosPendientes(); }
  sendJSON(res, 200, r);
});

// El comprador llegó al tope de descargas (cambió de teléfono, se le perdió el archivo…): el admin le da otra tanda
route('POST', '/api/admin/orders/:id/mas-descargas', (req, res, params) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const o = db.prepare("SELECT id, status, descargas_extra FROM orders WHERE id = ?").get(params.id);
  if (!o) return sendJSON(res, 404, { error: 'Pedido no encontrado' });
  if (o.status !== 'approved') return sendJSON(res, 409, { error: 'Solo las compras aprobadas tienen descargas' });
  db.prepare('UPDATE orders SET descargas_extra = descargas_extra + ? WHERE id = ?').run(LIMITE_DESCARGAS, o.id);
  sendJSON(res, 200, { ok: true, extra: (Number(o.descargas_extra) || 0) + LIMITE_DESCARGAS });
});

route('POST', '/api/admin/producers/:id/toggle-exclusive', (req, res, params) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const producer = db.prepare('SELECT exclusive_enabled FROM producers WHERE id = ?').get(params.id);
  if (!producer) return sendJSON(res, 404, { error: 'Productor no encontrado' });
  const next = producer.exclusive_enabled ? 0 : 1;
  db.prepare('UPDATE producers SET exclusive_enabled = ? WHERE id = ?').run(next, params.id);
  anotar(Number(params.id), next ? 'Te habilitó la licencia Exclusiva' : 'Te quitó la licencia Exclusiva', '');
  sendJSON(res, 200, { ok: true, exclusiveEnabled: Boolean(next) });
});

route('POST', '/api/admin/producers/:id/toggle', (req, res, params) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const producer = db.prepare('SELECT active FROM producers WHERE id = ?').get(params.id);
  if (!producer) return sendJSON(res, 404, { error: 'Productor no encontrado' });
  db.prepare("UPDATE producers SET active = ?, disabled_reason = '' WHERE id = ?").run(producer.active ? 0 : 1, params.id);
  anotar(Number(params.id), producer.active ? 'Desactivó tu cuenta' : 'Activó tu cuenta', producer.active ? 'Tus beats dejan de verse en la tienda' : 'Tus beats vuelven a la tienda');
  sendJSON(res, 200, { ok: true, active: !producer.active });
});

route('DELETE', '/api/admin/producers/:id', (req, res, params) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const producer = db.prepare('SELECT id FROM producers WHERE id = ?').get(params.id);
  if (!producer) return sendJSON(res, 404, { error: 'Productor no encontrado' });
  const ventas = db.prepare("SELECT COUNT(*) as c FROM orders WHERE producer_id = ? AND status = 'approved'").get(params.id).c;
  const tracks = db.prepare('SELECT * FROM tracks WHERE producer_id = ?').all(params.id);

  for (const t of tracks) {
    borrarArchivosTrack(t);
    db.prepare('DELETE FROM track_licenses WHERE track_id = ?').run(t.id);
    db.prepare('DELETE FROM tracks WHERE id = ?').run(t.id);
  }

  const prodRow = db.prepare('SELECT avatar_filename FROM producers WHERE id = ?').get(params.id);
  if (prodRow && prodRow.avatar_filename) {
    const av = path.join(UPLOADS_COVERS, prodRow.avatar_filename);
    if (fs.existsSync(av)) fs.unlinkSync(av);
  }

  const fullProd = producerFull(params.id);
  const deudaPendienteCup = fullProd ? redondear(saldoDisponible(fullProd.id).total + ((retiroPendiente(fullProd.id) || {}).amount_cup || 0)) : 0;

  for (const r of db.prepare('SELECT receipt_filename FROM plan_requests WHERE producer_id = ?').all(params.id)) {
    if (!r.receipt_filename) continue;
    const fp = path.join(UPLOADS_RECEIPTS, r.receipt_filename);
    try { if (fs.existsSync(fp)) fs.unlinkSync(fp); } catch { /* ya no existe */ }
  }
  db.prepare('DELETE FROM plan_requests WHERE producer_id = ?').run(params.id);
  db.prepare("UPDATE producer_withdrawals SET status = 'cancelled', note = 'Productor eliminado', resolved_at = datetime('now') WHERE producer_id = ? AND status = 'pending'").run(params.id);
  db.prepare('DELETE FROM producer_credits WHERE producer_id = ? AND paid = 0').run(params.id);
  db.prepare('UPDATE producers SET referred_by = NULL WHERE referred_by = ?').run(params.id);
  db.prepare('DELETE FROM producer_sessions WHERE producer_id = ?').run(params.id);
  db.prepare('DELETE FROM producers WHERE id = ?').run(params.id);
  const comprasPendientes = db.prepare("SELECT COUNT(*) as c FROM orders WHERE producer_id = ? AND status = 'pending'").get(params.id).c;
  db.prepare("UPDATE orders SET status = 'rejected', reject_reason = 'El productor fue eliminado de la plataforma', rejected_at = datetime('now') WHERE producer_id = ? AND status = 'pending'").run(params.id);
  sendJSON(res, 200, { ok: true, tracksEliminados: tracks.length, ventasConservadas: ventas, deudaPendienteCup, comprasPendientes });
});

route('GET', '/api/admin/preview-audio/:id', (req, res, params) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const track = db.prepare('SELECT audio_filename FROM tracks WHERE id = ?').get(params.id);
  if (!track) return sendJSON(res, 404, { error: 'Pista no encontrada' });
  const ext = path.extname(track.audio_filename).toLowerCase();
  enviarArchivo(req, res, path.join(UPLOADS_AUDIO, track.audio_filename), contentTypeForAudio(ext), { 'Cache-Control': 'no-store' });
});

// El admin puede bajar los archivos que subió un productor para revisarlos antes de aprobar.
route('GET', '/api/admin/tracks/:id/file', (req, res, params, query) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const t = db.prepare('SELECT title, master_filename, mp3_filename, wav_filename, stems_filename, stems_remote, producer_id, is_pack FROM tracks WHERE id = ?').get(params.id);
  if (!t) return sendJSON(res, 404, { error: 'Pista no encontrada' });
  const mapa = { master: t.master_filename, mp3: t.mp3_filename || t.master_filename, wav: t.wav_filename, stems: t.stems_remote || t.stems_filename };
  const nombre = mapa[String(query.get('f') || 'master')];
  if (!nombre) return sendJSON(res, 404, { error: 'Ese archivo no existe' });
  const rango = String(req.headers.range || '');
  if (t.producer_id && (!rango || /^bytes=0-/.test(rango))) {
    const que = { master: 'el audio original', mp3: 'el MP3', wav: 'el WAV', stems: t.is_pack ? 'el archivo del pack' : 'los STEMS' }[String(query.get('f') || 'master')];
    anotar(t.producer_id, 'Descargó un archivo tuyo', `${que} de «${t.title}»`, Number(params.id), 30);
  }
  if (String(query.get('f')) === 'stems' && t.stems_remote) {
    if (!almacen.activo()) return sendJSON(res, 503, { error: 'Descarga no disponible en este momento.' });
    res.writeHead(302, { Location: almacen.enlaceFirmado(t.stems_remote, { nombre: `${t.title} - ${t.is_pack ? 'PACK' : 'STEMS'}${path.extname(t.stems_remote)}`, segundos: 3600 }), 'Cache-Control': 'no-store' });
    return res.end();
  }
  const ext = path.extname(nombre).toLowerCase();
  const nombreBajada = `${t.title} - ${String(query.get('f') || 'master').toUpperCase()}${ext}`;
  const info = infoMaestro(nombre);
  if (info && info.remoto) {
    res.writeHead(302, { Location: almacen.enlaceFirmado(info.remoto, { nombre: nombreBajada, segundos: 3600 }), 'Cache-Control': 'no-store' });
    return res.end();
  }
  enviarArchivo(req, res, path.join(UPLOADS_MASTERS, nombre), contentTypeDescarga(ext), {
    'Content-Disposition': dispositionAdjunto(nombreBajada),
    'Cache-Control': 'no-store',
  });
});

route('GET', '/api/admin/pending-tracks', (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const filas = db.prepare(`
    SELECT t.*, p.name as producer_name, p.email as producer_email, p.plan as producer_plan
    FROM tracks t
    LEFT JOIN producers p ON p.id = t.producer_id
    WHERE t.approval_status = 'pending' AND t.is_pack = 0
    ORDER BY t.created_at ASC
  `).all();
  const mp = mapaPrioridad();
  const tracks = ordenarPorPrioridad(filas, true).map(t => ({ ...t, prioridad: NOMBRE_PRIORIDAD[prioridadDe(mp, t.producer_id)], licenses: getTrackLicenses(t.id), archivos: archivosDePista(t), originalidad: originalidadPublica(t.id, true), monet: t.is_playlist || t.is_pack ? null : estadoMonet(t) }));
  sendJSON(res, 200, { tracks, servicioExterno: originalidad.externoActivo() });
});

route('POST', '/api/admin/tracks/:id/approve', async (req, res, params) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const track = db.prepare('SELECT id, title, producer_id, is_pack, approval_status FROM tracks WHERE id = ?').get(params.id);
  if (!track) return sendJSON(res, 404, { error: 'Pista no encontrada' });
  // Verificación de originalidad obligatoria antes de publicar lo de un productor
  if (track.producer_id && track.approval_status !== 'approved') {
    let d = {};
    try { const b = await readBody(req, 4096); if (b.length) d = jsonObjeto(b.toString('utf8')); } catch { /* sin cuerpo */ }
    let v = db.prepare('SELECT * FROM originalidad WHERE track_id = ?').get(track.id);
    if (!v || v.estado === 'pendiente') {
      // si está en curso, se espera un poco (casi siempre tarda unos segundos)
      programarOriginalidad(track.id);
      for (let i = 0; i < 100 && (!v || v.estado === 'pendiente'); i++) {
        await new Promise(r => setTimeout(r, 250));
        v = db.prepare('SELECT * FROM originalidad WHERE track_id = ?').get(track.id);
      }
    }
    if (!v || v.estado === 'pendiente') {
      programarOriginalidad(track.id);
      return sendJSON(res, 409, { verificacion: 'pendiente', error: 'La verificación de originalidad todavía no terminó. Espera un momento y vuelve a intentarlo.' });
    }
    if (v.estado === 'error' && !v.override_motivo) {
      const motivo = limpiarTexto(d.motivo, 300);
      if (d.forzar !== true || motivo.length < 10) {
        return sendJSON(res, 409, { verificacion: 'error', error: 'La verificación de originalidad falló: ' + (v.error || 'error desconocido') + '. Pulsa «Verificar de nuevo» o apruébalo indicando el motivo.' });
      }
      db.prepare("UPDATE originalidad SET override_motivo = ?, override_at = datetime('now') WHERE track_id = ?").run(motivo, track.id);
      anotar(track.producer_id, 'Publicó tu obra sin verificación de originalidad', `«${track.title}» · motivo del administrador: ${motivo}`, track.id);
    }
    if (v.estado === 'coincidencias' && !v.override_motivo) {
      const motivo = limpiarTexto(d.motivo, 300);
      if (d.forzar !== true || motivo.length < 10) {
        return sendJSON(res, 409, { verificacion: 'coincidencias', error: 'Hay coincidencias de originalidad. Para publicar, indica el motivo (mínimo 10 caracteres).' });
      }
      db.prepare("UPDATE originalidad SET override_motivo = ?, override_at = datetime('now') WHERE track_id = ?").run(motivo, track.id);
      anotar(track.producer_id, 'Publicó tu obra pese a coincidencias de originalidad', `«${track.title}» · motivo del administrador: ${motivo}`, track.id);
    }
  }
  db.prepare("UPDATE tracks SET approval_status = 'approved' WHERE id = ?").run(params.id);
  if (track.approval_status !== 'approved') anotar(track.producer_id, track.is_pack ? 'Aprobó tu Sample Pack' : 'Aprobó tu beat', `«${track.title}» ya está en la tienda`, track.id);
  sendJSON(res, 200, { ok: true });
});

route('POST', '/api/admin/tracks/:id/reject', async (req, res, params) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const track = db.prepare('SELECT id, title, producer_id, is_pack FROM tracks WHERE id = ?').get(params.id);
  if (!track) return sendJSON(res, 404, { error: 'Pista no encontrada' });
  let reason = '';
  try {
    const body = await readBody(req, 1024 * 2);
    if (body.length) reason = (jsonObjeto(body.toString('utf8')).reason || '').slice(0, 300).trim();
  } catch { /* rechazo sin motivo también es válido */ }
  db.prepare("UPDATE tracks SET approval_status = 'rejected', rejection_reason = ? WHERE id = ?").run(reason, params.id);
  anotar(track.producer_id, track.is_pack ? 'Rechazó tu Sample Pack' : 'Rechazó tu beat', `«${track.title}»` + (reason ? ` · motivo: ${reason}` : ''), track.id);
  sendJSON(res, 200, { ok: true });
});

// Backup en ZIP que se genera mientras se descarga (no ocupa memoria ni disco).
//  ?tipo=datos     base de datos, portadas/fotos, comprobantes y marca de agua (pesa poco)
//  ?tipo=completo  además previews, masters, WAV y STEMS (puede pesar varios GB)
route('GET', '/api/admin/backup', async (req, res, params, query) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const tipo = query.get('tipo') === 'completo' ? 'completo' : 'datos';
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  res.writeHead(200, {
    'Content-Type': 'application/zip',
    'Content-Disposition': `attachment; filename="zona-beats-${tipo}-${stamp}.zip"`,
    'Cache-Control': 'no-store',
  });
  try {
    const r = await enviarBackup(res, { root: DATA_ROOT, db, tipo });
    res.end();
    console.log(`Backup ${tipo} descargado: ${r.archivos} archivos, ${Math.round(r.bytes / 1024 / 1024)} MB`);
  } catch (err) {
    console.error('Backup interrumpido:', err.message);
    res.destroy();
  }
});

let restaurando = false;
route('POST', '/api/admin/restore', async (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  let d;
  try { d = jsonObjeto((await readBody(req, 4096)).toString('utf8') || '{}'); }
  catch { return sendJSON(res, 400, { error: 'Solicitud inválida. Actualiza la página del panel y vuelve a intentarlo.' }); }
  let up;
  try { up = tomarSubida(d.uploadId, 'admin', 'backup'); }
  catch (err) { return sendJSON(res, (err && err.status) || 400, { error: (err && err.error) || 'No se encontró el backup subido' }); }
  if (!up) return sendJSON(res, 400, { error: 'Primero sube el archivo del backup.' });
  if (restaurando) return sendJSON(res, 409, { error: 'Ya hay una restauración en curso. Espera a que termine.' });
  restaurando = true;
  let dbCerrada = false;
  try {
    const r = await restaurarDesdeZip(DATA_ROOT, up.path, {
      abrirDbPrueba: (ruta) => {
        const prueba = new DatabaseSync(ruta);
        try {
          const chequeo = prueba.prepare('PRAGMA quick_check').get();
          if (!chequeo || Object.values(chequeo)[0] !== 'ok') throw new Error('La base de datos del backup está dañada.');
          const tablas = prueba.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(t => t.name);
          if (!tablas.includes('tracks') || !tablas.includes('orders')) throw new Error('Ese archivo no es un backup de Zona Beats.');
        } finally { prueba.close(); }
      },
      cerrarDb: () => { db.close(); dbCerrada = true; },
    });
    try { fs.unlinkSync(up.path); } catch { /* nada */ }
    sendJSON(res, 200, { ok: true, restoredCount: r.archivos, tipo: r.tipo });
    console.log(`Backup restaurado (${r.tipo}, ${r.archivos} archivos). Reiniciando para abrir los datos restaurados…`);
    // Código 1 para que Railway (o Docker) vuelva a levantar el servicio con los datos nuevos.
    setTimeout(() => process.exit(1), 600);
  } catch (err) {
    restaurando = false;
    console.error('Error restaurando backup:', err && err.message);
    sendJSON(res, 400, { error: (err && err.message) || 'No se pudo restaurar el backup' });
    if (dbCerrada) setTimeout(() => process.exit(1), 600);
  }
});

let cacheDisco = { at: 0, bytes: 0 };
function tamanoCarpeta(dir) {
  let total = 0;
  try {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const fp = path.join(dir, item.name);
      if (item.isDirectory()) total += tamanoCarpeta(fp);
      else { try { total += fs.statSync(fp).size; } catch { /* nada */ } }
    }
  } catch { /* nada */ }
  return total;
}

// ---------- Denuncias de derechos de autor ----------
const MOTIVOS_DENUNCIA = { autor: 'El beat es mío y lo subió otra persona', sample: 'Usa un sample o una voz mía sin permiso', otro: 'Otro motivo' };
route('POST', '/api/denuncias', async (req, res) => {
  if (!rateLimit(req, 'denuncia', 5, 60 * 60 * 1000)) return sendJSON(res, 429, { error: 'Ya enviaste varias denuncias. Intenta más tarde.' });
  let d;
  try { d = jsonObjeto((await readBody(req, 16 * 1024)).toString('utf8') || '{}'); }
  catch { return sendJSON(res, 400, { error: 'Solicitud inválida' }); }
  const beat = limpiarTexto(d.beat, 160), nombre = limpiarTexto(d.nombre, 80), contacto = limpiarTexto(d.contacto, 120), detalle = limpiarTexto(d.detalle, 1500);
  const motivo = Object.prototype.hasOwnProperty.call(MOTIVOS_DENUNCIA, d.motivo) ? d.motivo : '';
  if (!beat) return sendJSON(res, 400, { error: 'Escribe el nombre del beat que denuncias.' });
  if (!motivo) return sendJSON(res, 400, { error: 'Elige el motivo de la denuncia.' });
  if (!nombre) return sendJSON(res, 400, { error: 'Escribe tu nombre.' });
  if (contacto.length < 6) return sendJSON(res, 400, { error: 'Deja un teléfono o correo para poder contactarte.' });
  if (detalle.length < 15) return sendJSON(res, 400, { error: 'Explica en pocas palabras por qué el beat es tuyo y cómo podemos comprobarlo.' });
  if (d.declara !== true) return sendJSON(res, 400, { error: 'Tienes que declarar que lo que dices es cierto.' });
  db.prepare('INSERT INTO reportes (beat, motivo, nombre, contacto, detalle) VALUES (?, ?, ?, ?, ?)').run(beat, motivo, nombre, contacto, detalle);
  sendJSON(res, 201, { ok: true });
});
route('GET', '/api/admin/denuncias', (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const rows = db.prepare("SELECT * FROM reportes ORDER BY (status = 'pending') DESC, id DESC LIMIT 300").all()
    .map(r => ({ ...r, motivoTexto: MOTIVOS_DENUNCIA[r.motivo] || r.motivo }));
  sendJSON(res, 200, { denuncias: rows, pendientes: rows.filter(r => r.status === 'pending').length });
});
route('POST', '/api/admin/denuncias/:id/resolver', (req, res, params) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const r = db.prepare("UPDATE reportes SET status = CASE status WHEN 'pending' THEN 'resolved' ELSE 'pending' END WHERE id = ?").run(Number(params.id));
  if (!r.changes) return sendJSON(res, 404, { error: 'No encontrada' });
  sendJSON(res, 200, { ok: true });
});
route('DELETE', '/api/admin/denuncias/:id', (req, res, params) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  db.prepare('DELETE FROM reportes WHERE id = ?').run(Number(params.id));
  sendJSON(res, 200, { ok: true });
});

route('GET', '/api/admin/summary', (req, res, params, query) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  if (query.get('fresco') === '1') cacheDisco.at = 0;
  // 'YYYY-MM-01' compara bien tanto con fechas '2026-09-01 10:00:00' como '2026-09-01T10:00:00Z'
  // Los contadores empiezan el día 1 del mes, o desde que el admin los reinició (lo que sea más nuevo)
  const reinicio = (db.prepare('SELECT stats_desde FROM platform_config WHERE id = 1').get() || {}).stats_desde || '';
  const inicioMes = new Date().toISOString().slice(0, 8) + '01 00:00:00';
  const desdeMes = reinicio && reinicio > inicioMes ? reinicio : inicioMes;
  const sumar = (desde) => db.prepare(`SELECT COUNT(*) as ventas, COALESCE(SUM(price_cup_at_sale),0) as total,
      COALESCE(SUM(CASE WHEN producer_id IS NULL THEN price_cup_at_sale ELSE price_cup_at_sale - producer_earning_cup END),0) as tuyo
      FROM orders WHERE status = 'approved' AND COALESCE(pago_metodo, '') != 'gratis' AND datetime(COALESCE(NULLIF(approved_at, ''), created_at)) >= datetime(?)`).get(desde);
  const mes = sumar(desdeMes);
  const siempre = sumar(reinicio || '0000-01-01 00:00:00');
  const deuda = db.prepare('SELECT id FROM producers').all().reduce((s, p) => s + deudaConProductor(p.id), 0);
  if (Date.now() - cacheDisco.at > 10 * 60 * 1000) {
    cacheDisco = { at: Date.now(), bytes: tamanoCarpeta(path.join(DATA_ROOT, 'uploads')) + (() => { try { return fs.statSync(path.join(DATA_ROOT, 'db', 'app.db')).size; } catch { return 0; } })() };
  }
  sendJSON(res, 200, {
    mes: { ventas: mes.ventas, total: redondear(mes.total), tuyo: redondear(mes.tuyo) },
    siempre: { ventas: siempre.ventas, total: redondear(siempre.total), tuyo: redondear(siempre.tuyo) },
    deudaProductores: redondear(deuda),
    contadorDesde: reinicio ? normalizarFecha(reinicio) : '',
    pendientes: {
      pedidos: db.prepare("SELECT COUNT(*) as c FROM orders WHERE status = 'pending'").get().c,
      reclamos: db.prepare("SELECT COUNT(*) as c FROM orders WHERE reclamo_at != '' AND reclamo_atendido = 0 AND status != 'approved'").get().c,
      contentId: db.prepare("SELECT COUNT(*) as c FROM reclamos_cid WHERE estado = 'abierto'").get().c,
      coincidencias: contarCoincidencias(),
      auddPocas: originalidad.externoActivo() ? (() => { const c = consumoAudd(); return c.alcanzaPara <= 5 ? c.alcanzaPara : -1; })() : -1,
      beats: db.prepare("SELECT COUNT(*) as c FROM tracks WHERE approval_status = 'pending' AND is_pack = 0").get().c,
      packs: db.prepare("SELECT COUNT(*) as c FROM tracks WHERE approval_status = 'pending' AND is_pack = 1").get().c,
      productores: db.prepare('SELECT COUNT(*) as c FROM producers WHERE approved = 0').get().c,
      planes: db.prepare("SELECT COUNT(*) as c FROM plan_requests WHERE status = 'pending'").get().c,
      retiros: db.prepare("SELECT COUNT(*) as c FROM producer_withdrawals WHERE status = 'pending'").get().c,
    },
    discoBytes: cacheDisco.bytes,
  });
});

// Reiniciar el contador del Resumen: «Este mes» y «Desde el inicio» cuentan desde ahora.
// No borra nada. «deshacer» vuelve a contar todo.
route('POST', '/api/admin/ventas/reiniciar-contador', async (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  let d = {};
  try { const b = await readBody(req, 512); if (b.length) d = jsonObjeto(b.toString('utf8')); } catch { return sendJSON(res, 400, { error: 'Solicitud inválida' }); }
  const valor = d.deshacer ? '' : sqlFecha(new Date());
  db.prepare('UPDATE platform_config SET stats_desde = ? WHERE id = 1').run(valor);
  sendJSON(res, 200, { ok: true, contadorDesde: valor ? normalizarFecha(valor) : '' });
});

// Borrar TODAS las ventas (pedido del admin: fueron de prueba). Pide escribir BORRAR y antes guarda
// una copia completa de la base de datos en el Volume para poder volver atrás.
// Se van: comprobantes y licencias, retiros y pagos a productores, bonos y lo que se pagó con ese saldo.
// Los beats vendidos en exclusiva/ilimitada vuelven al catálogo. Productores, beats y planes quedan.
route('POST', '/api/admin/ventas/borrar-todo', async (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  let d = {};
  try { d = jsonObjeto((await readBody(req, 512)).toString('utf8') || '{}'); } catch { return sendJSON(res, 400, { error: 'Solicitud inválida' }); }
  if (String(d.confirmar || '').trim().toUpperCase() !== 'BORRAR') return sendJSON(res, 400, { error: 'Escribe BORRAR para confirmar.' });
  const copia = path.join(DATA_ROOT, 'db', `respaldo-antes-de-borrar-ventas-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.db`);
  try { db.exec(`VACUUM INTO '${copia.replace(/'/g, "''")}'`); }
  catch (e) { return sendJSON(res, 500, { error: 'No se pudo hacer la copia de seguridad; no se borró nada.' }); }
  const ordenes = db.prepare('SELECT track_id, license_type, status, receipt_filename, producer_id FROM orders').all();
  const porProductor = {};
  for (const o of ordenes) if (o.producer_id && o.status === 'approved') porProductor[o.producer_id] = (porProductor[o.producer_id] || 0) + 1;
  const pruebasPago = db.prepare("SELECT proof_filename FROM producer_withdrawals WHERE proof_filename != ''").all();
  const retirosDe = Object.fromEntries(db.prepare('SELECT producer_id, COUNT(*) as c FROM producer_withdrawals GROUP BY producer_id').all().map(r => [r.producer_id, r.c]));
  const vendidas = [...new Set(ordenes.filter(o => o.status === 'approved' && SINGLE_SALE_LICENSES.includes(o.license_type)).map(o => o.track_id))];
  const cuenta = {};
  db.exec('BEGIN');
  try {
    cuenta.ventas = db.prepare('DELETE FROM orders').run().changes;
    const volver = db.prepare('UPDATE tracks SET sold = 0 WHERE id = ?');
    cuenta.beatsDevueltos = vendidas.reduce((n, id) => n + volver.run(id).changes, 0);
    cuenta.retiros = db.prepare('DELETE FROM producer_withdrawals').run().changes;
    cuenta.pagosViejos = db.prepare('DELETE FROM producer_payouts').run().changes;
    // todos los ingresos de prueba: bonos y lo que se pagó con ese saldo (los planes y Hots siguen activos).
    // Las marcas de bonos ya dados se quedan, así no se vuelven a acreditar los mismos me gusta o referidos.
    cuenta.bonosYCargos = db.prepare('DELETE FROM producer_credits').run().changes;
    db.prepare("DELETE FROM historial_oculto WHERE clave LIKE 'orden:%' OR clave LIKE 'retiro:%' OR clave LIKE 'pago:%' OR clave LIKE 'venta:%' OR clave LIKE 'credito:%'").run();
    db.prepare("UPDATE platform_config SET stats_desde = '' WHERE id = 1").run();
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    return sendJSON(res, 500, { error: 'No se pudo borrar; todo quedó como estaba.' });
  }
  for (const o of ordenes) {
    if (o.receipt_filename) fs.promises.unlink(path.join(UPLOADS_RECEIPTS, path.basename(o.receipt_filename))).catch(() => {});
  }
  for (const w of pruebasPago) fs.promises.unlink(path.join(UPLOADS_RECEIPTS, path.basename(w.proof_filename))).catch(() => {});
  for (const pid of new Set([...Object.keys(porProductor), ...Object.keys(retirosDe)])) {
    anotar(Number(pid), 'Borró todas las ventas de la tienda', `Se borraron ${porProductor[pid] || 0} venta(s) aprobada(s) de tus beats, ${retirosDe[pid] || 0} retiro(s) y tus bonos y cargos`);
  }
  sendJSON(res, 200, { ok: true, ...cuenta, copia: path.basename(copia) });
});

route('GET', '/api/admin/orders', (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const orders = db.prepare(`
    SELECT o.*, p.name as producer_name, t.sold as track_sold, t.is_exclusive as track_exclusive
    FROM orders o LEFT JOIN producers p ON p.id = o.producer_id LEFT JOIN tracks t ON t.id = o.track_id
    WHERE o.status = 'pending' OR (o.status = 'rejected' AND o.reclamo_at != '' AND o.reclamo_atendido = 0)
    ORDER BY CASE WHEN o.reclamo_at != '' AND o.reclamo_atendido = 0 THEN 0 ELSE 1 END, o.created_at ASC
  `).all().map(o => ({ ...o, limite: limiteAprobacion(o).toISOString(), vencido: o.status === 'pending' && Date.now() >= limiteAprobacion(o).getTime(),
                        codigo: codigoPedido(o), conReclamo: Boolean(o.reclamo_at) && !o.reclamo_atendido, repetidos: pagosRepetidos(o) }));
  sendJSON(res, 200, { orders, horasAprobacion: confianzaConfig().horas });
});

route('POST', '/api/admin/orders/:id/reject', async (req, res, params) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const order = db.prepare('SELECT id, status, producer_id, track_id, track_title, price_label, license_type FROM orders WHERE id = ?').get(params.id);
  if (!order) return sendJSON(res, 404, { error: 'Pedido no encontrado' });
  if (order.status !== 'pending') return sendJSON(res, 409, { error: 'Este pedido ya fue respondido' });
  let reason = '';
  try { const b = await readBody(req, 2048); if (b.length) reason = limpiarTexto(jsonObjeto(b.toString('utf8')).reason, 300); }
  catch { return sendJSON(res, 400, { error: 'Solicitud inválida' }); }
  db.prepare("UPDATE orders SET status = 'rejected', reject_reason = ?, rejected_at = datetime('now') WHERE id = ?").run(reason, order.id);
  anotar(order.producer_id, 'Rechazó un pago de tu beat', `«${order.track_title}» · ${etiquetaLicencia(order.license_type, order.terms_v)} · ${order.price_label}` + (reason ? ` · motivo: ${reason}` : ''), order.track_id);
  sendJSON(res, 200, { ok: true });
});

route('GET', '/api/admin/orders/:id/receipt', (req, res, params) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const order = db.prepare('SELECT receipt_filename FROM orders WHERE id = ?').get(params.id);
  if (!order) return sendJSON(res, 404, { error: 'Pedido no encontrado' });
  if (!order.receipt_filename) return sendJSON(res, 404, { error: 'El comprobante de este pedido ya fue eliminado' });
  const filePath = path.join(UPLOADS_RECEIPTS, order.receipt_filename);
  const ext = path.extname(order.receipt_filename).toLowerCase();
  sendFile(res, filePath, contentTypeForImage(ext));
});

function generateCertificateId() {
  const year = new Date().getFullYear();
  const rows = db.prepare("SELECT certificate_id FROM orders WHERE certificate_id LIKE ?").all(`LIC-${year}-%`);
  let max = 0;
  for (const r of rows) {
    const m = String(r.certificate_id || '').match(/^LIC-\d{4}-(\d{4})/);
    if (m) max = Math.max(max, parseInt(m[1], 10));
  }

  for (let intento = 0; intento < 20; intento++) {
    const seq = String(max + 1 + intento).padStart(4, '0');
    const sufijo = crypto.randomBytes(2).toString('hex').toUpperCase();
    const candidato = `LIC-${year}-${seq}-${sufijo}`;
    const existe = db.prepare('SELECT 1 FROM orders WHERE certificate_id = ?').get(candidato);
    if (!existe) return candidato;
  }
  return `LIC-${year}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
}

function generateCertificateHash(order, certificateId) {
  const payload = `${certificateId}|${order.track_id}|${order.buyer_name}|${order.buyer_phone}|${order.price_cup_at_sale}|${order.license_type}|${order.created_at}`;
  return crypto.createHash('sha256').update(payload).digest('hex');
}

// Aprueba un pedido: lo usa el administrador y el cobro automático de QvaPay.
// Devuelve { status, body } con lo mismo que respondía la ruta.
function aprobarPedido(order, base) {
  if (!order) return { status: 404, body: { error: 'Pedido no encontrado' } };
  if (order.status === 'approved') return { status: 409, body: { error: 'Este pedido ya estaba aprobado' } };
  const trackExiste = db.prepare('SELECT id FROM tracks WHERE id = ?').get(order.track_id);
  if (!trackExiste) {
    return { status: 409, body: { error: 'El beat de este pedido fue eliminado. Rechaza el pedido y gestiona la devolución.' } };
  }

  // El artista pagó la verificación de un beat Free sin verificar: el pago se confirma ahora y la licencia
  // se entrega sola cuando la verificación AudD salga bien (y el productor haya subido el WAV sin tag).
  if (Number(order.verif_suplemento) > 0) {
    const tv = db.prepare('SELECT * FROM tracks WHERE id = ?').get(order.track_id);
    const listo = estadoMonet(tv) === 'aprobada' && (!tv.producer_id || archivoExiste(tv.wav_filename));
    if (!listo) {
      if (order.verif_pago_ok) {
        return { status: 409, body: { error: order.verif_estado === 'fallo'
          ? 'El beat no pasó la verificación de originalidad: no se puede entregar la licencia monetizable. Ofrécele otro beat al artista o devuélvele el dinero.'
          : 'Pago ya confirmado: la licencia se entrega sola cuando termine la verificación del beat.' } };
      }
      db.prepare("UPDATE orders SET verif_pago_ok = 1, verif_estado = 'esperando' WHERE id = ?").run(order.id);
      if (!tv.verif_pagada) {
        db.prepare("INSERT INTO verificaciones (producer_id, track_id, monto_cup, metodo, status, order_id, resolved_at) VALUES (?, ?, ?, 'artista', 'approved', ?, datetime('now'))")
          .run(tv.producer_id || null, tv.id, order.verif_suplemento, order.id);
        marcarVerifPagada(tv.id, 'artista');
      }
      const faltaWav = tv.producer_id && !archivoExiste(tv.wav_filename);
      anotar(tv.producer_id, 'Un artista pagó la verificación de tu beat', `«${tv.title}» · quiere la Básica monetizable.` +
        (faltaWav ? ' Sube el WAV sin tag del beat completo desde «Mis beats» para que se verifique y se entregue.' : ' Se está verificando con AudD.'), tv.id);
      return { status: 200, body: { ok: true, esperandoVerificacion: true,
        warning: 'Pago confirmado. La licencia se entrega sola cuando el beat pase la verificación AudD' + (faltaWav ? ' (el productor tiene que subir el WAV sin tag).' : '.') } };
    }
  }

  let trackMarkedSold = false;
  let wentToVip = false;
  let warning = null;
  const trackRow = db.prepare('SELECT id, sold, is_exclusive FROM tracks WHERE id = ?').get(order.track_id);

  if (Number(order.terms_v) >= 2 && order.license_type === 'basic' && basicaUnicaVendida(order.track_id)) {
    return { status: 409, body: { error: 'La Básica monetizable de este beat ya se vendió a otro artista (es venta única). Rechaza el pedido y gestiona la devolución.' } };
  }
  if (cierraElBeat(order)) {
    if (trackRow && trackRow.sold) {
      return { status: 409, body: { error: 'Este beat ya se vendió con licencia única. Rechaza el pedido y gestiona la devolución.' } };
    }
    if (trackRow) {
      db.prepare('UPDATE tracks SET sold = 1 WHERE id = ?').run(trackRow.id);
      trackMarkedSold = true;
      wentToVip = order.license_type === 'exclusive';
    }
  } else if (trackRow && trackRow.sold) {
    warning = trackRow.is_exclusive
      ? 'Ojo: este beat ya se vendió como Exclusiva. Esta licencia se pagó antes de esa venta, pero aprobarla contradice la exclusividad prometida. Considera devolverle el dinero a este comprador en vez de aprobar.'
      : 'Ojo: este beat ya se cerró con una licencia Ilimitada. Esta licencia se pagó antes de ese cierre, así que es legítima, pero avísale al comprador de la Ilimitada para evitar malentendidos.';
  }

  const repetidos = pagosRepetidos(order);
  if (repetidos.length) {
    const aviso = `Ojo: este pago se parece a otro pedido (${repetidos.map(r => `${r.codigo || 'pedido ' + r.id} de ${r.comprador}: ${r.motivo}`).join('; ')}). Confirma en tu cuenta que el dinero entró dos veces.`;
    warning = warning ? `${warning}\n\n${aviso}` : aviso;
  }
  // Beats viejos (de antes de exigir los archivos) pueden no tener lo que la licencia promete.
  const pistaCompleta = db.prepare('SELECT * FROM tracks WHERE id = ?').get(order.track_id);
  const arch = archivosDePista(pistaCompleta);
  const faltan = [];
  if ((['premium', 'unlimited', 'exclusive'].includes(order.license_type) || (Number(order.terms_v) >= 2 && order.license_type === 'basic')) && !arch.wav) faltan.push('WAV');
  if (['unlimited', 'exclusive'].includes(order.license_type) && !arch.stems) faltan.push('STEMS');
  if (faltan.length) {
    const aviso = `Ojo: este beat no tiene ${faltan.join(' ni ')} subido, así que el comprador solo va a recibir lo que hay. Pídele esos archivos al productor y mándaselos por WhatsApp.`;
    warning = warning ? `${warning}\n\n${aviso}` : aviso;
  }

  // La comisión se recalcula con el plan que el productor tiene HOY (al aprobar),
  // no con el que tenía cuando el cliente mandó el comprobante.
  let commissionPercent = order.commission_percent_at_sale || 0;
  let producerEarning = order.producer_earning_cup || 0;
  const monedaBilletera = order.wallet_currency || 'CUP';
  const pagado = order.wallet_currency ? Number(order.paid_units) || 0 : Number(order.price_cup_at_sale) || 0;
  let producerEarningUnits = Number(order.producer_earning_units) || 0;
  if (order.producer_id) {
    const prodRow = producerFull(order.producer_id);
    if (prodRow) {
      commissionPercent = planEfectivo(prodRow).commission;
      // el suplemento de verificación (si el artista lo pagó) no es ganancia del productor
      const total = Number(order.price_cup_at_sale) || 0;
      const sup = Math.min(total, Number(order.verif_suplemento) || 0);
      const parte = total > 0 ? (total - sup) / total : 1;
      producerEarning = Math.round((total - sup) * (1 - commissionPercent / 100) * 100) / 100;
      // a la billetera del productor va lo que pagó el comprador, en su moneda, menos la comisión del plan
      producerEarningUnits = redondearMoneda(pagado * parte * (1 - commissionPercent / 100), monedaBilletera);
    }
  }

  const certificateId = generateCertificateId();
  const certificateHash = generateCertificateHash(order, certificateId);
  const buyerToken = order.buyer_token || crypto.randomBytes(24).toString('hex');
  db.prepare(`UPDATE orders SET status = 'approved', certificate_id = ?, certificate_hash = ?,
              commission_percent_at_sale = ?, producer_earning_cup = ?, approved_at = ?, buyer_token = ?, reject_reason = '',
              wallet_currency = ?, paid_units = ?, producer_earning_units = ? WHERE id = ?`)
    .run(certificateId, certificateHash, commissionPercent, producerEarning, new Date().toISOString(), buyerToken,
      monedaBilletera, pagado, order.producer_id ? producerEarningUnits : 0, order.id);
  if (order.verif_pago_ok) db.prepare("UPDATE orders SET verif_estado = '' WHERE id = ?").run(order.id);
  // Básica monetizable: venta única. Se retira esa licencia; la práctica sigue a la venta.
  if (Number(order.terms_v) >= 2 && order.license_type === 'basic') {
    db.prepare("DELETE FROM track_licenses WHERE track_id = ? AND license_type = 'basic'").run(order.track_id);
    recalcularPrecio(order.track_id);
    // si no le queda otra licencia (plan Free), el beat sale del catálogo y libera su lugar
    if (!db.prepare('SELECT 1 FROM track_licenses WHERE track_id = ?').get(order.track_id)) {
      db.prepare('UPDATE tracks SET sold = 1, for_sale = 0 WHERE id = ?').run(order.track_id);
      trackMarkedSold = true;
    }
  }
  if (order.license_type === 'practice') prepararEntregaPractica(order.id).catch(() => {});
  if (llevaForense(order)) {
    db.prepare("UPDATE orders SET forense = 'pendiente' WHERE id = ?").run(order.id);
    programarForense(order.id);
  }

  return { status: 200, body: {
    ok: true, trackMarkedSold, wentToVip, warning, certificateId, commissionPercent, producerEarning,
    billetera: order.producer_id ? { moneda: monedaBilletera, etiqueta: etiquetaMoneda(monedaBilletera), unidades: producerEarningUnits, pagado } : null,
    purchaseUrl: `${base}/?compra=${buyerToken}`,
  } };
}

route('POST', '/api/admin/orders/:id/approve', (req, res, params) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(params.id);
  const r = aprobarPedido(order, baseUrlFrom(req));
  sendJSON(res, r.status, r.body);
});

route('DELETE', '/api/admin/orders/:id', (req, res, params) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(params.id);
  if (!order) return sendJSON(res, 404, { error: 'Pedido no encontrado' });

  if (order.receipt_filename) {
    const receiptPath = path.join(UPLOADS_RECEIPTS, order.receipt_filename);
    if (fs.existsSync(receiptPath)) fs.unlinkSync(receiptPath);
  }

  if (order.certificate_id) {
    db.prepare("UPDATE orders SET receipt_filename = '' WHERE id = ?").run(params.id);
    return sendJSON(res, 200, {
      ok: true,
      keptLicense: true,
      certificateId: order.certificate_id,
    });
  }
  // un pedido rechazado se conserva (sin la foto) para que el comprador siga viendo el motivo
  if (order.status === 'rejected') {
    db.prepare("UPDATE orders SET receipt_filename = '' WHERE id = ?").run(params.id);
    return sendJSON(res, 200, { ok: true, keptLicense: false, keptRejected: true });
  }

  db.prepare('DELETE FROM orders WHERE id = ?').run(params.id);
  anotar(order.producer_id, 'Borró un pedido sin revisar', `«${order.track_title}» · ${order.price_label} · ${order.buyer_name ? 'comprador ' + order.buyer_name : ''}`, order.track_id);
  sendJSON(res, 200, { ok: true, keptLicense: false });
});

const ALLOWED_WATERMARK_EXT = ['.mp3', '.wav', '.m4a', '.ogg', '.flac'];

route('GET', '/api/admin/watermark', (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const config = db.prepare('SELECT * FROM watermark_config WHERE id = 1').get();
  sendJSON(res, 200, {
    active: Boolean(config.voice_filename),
    intervalSeconds: config.interval_seconds,
    volume: config.volume,
  });
});

route('POST', '/api/admin/watermark', async (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });

  const contentType = req.headers['content-type'] || '';
  const boundaryMatch = contentType.match(/boundary=(.+)$/);
  if (!boundaryMatch) return sendJSON(res, 400, { error: 'Falta boundary multipart' });

  let buffer;
  try {
    buffer = await readBody(req, MAX_WATERMARK_BYTES + 1024 * 50);
  } catch {
    return sendJSON(res, 413, { error: 'Archivo demasiado grande' });
  }

  const parts = parseMultipart(buffer, boundaryMatch[1]);
  const fields = {};
  let voicePart = null;
  for (const part of parts) {
    if (part.filename && part.name === 'voice') voicePart = part;
    else if (part.name) fields[part.name] = part.data.toString('utf8');
  }

  const current = db.prepare('SELECT * FROM watermark_config WHERE id = 1').get();
  let voiceFilename = current.voice_filename;

  if (voicePart && voicePart.data.length > 0) {
    const ext = safeExt(voicePart.filename, '.mp3');
    if (!ALLOWED_WATERMARK_EXT.includes(ext)) {
      return sendJSON(res, 400, { error: 'Formato de audio no permitido para la marca de agua' });
    }
    if (voicePart.data.length > MAX_WATERMARK_BYTES) {
      return sendJSON(res, 413, { error: `El audio de marca de agua debe pesar menos de ${MAX_WATERMARK_BYTES / 1024 / 1024}MB` });
    }
    if (current.voice_filename) {
      const oldPath = path.join(UPLOADS_WATERMARK, current.voice_filename);
      if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
    }
    voiceFilename = `${crypto.randomUUID()}${ext}`;
    fs.writeFileSync(path.join(UPLOADS_WATERMARK, voiceFilename), voicePart.data);
  }

  const intervalSeconds = fields.intervalSeconds ? Math.max(5, Math.min(600, parseInt(fields.intervalSeconds, 10) || 20)) : current.interval_seconds;
  const volume = fields.volume ? Math.max(0.05, Math.min(1, parseFloat(fields.volume) || 0.35)) : current.volume;

  db.prepare('UPDATE watermark_config SET voice_filename = ?, interval_seconds = ?, volume = ? WHERE id = 1')
    .run(voiceFilename, intervalSeconds, volume);

  sendJSON(res, 200, { ok: true, active: Boolean(voiceFilename) });
});

route('DELETE', '/api/admin/watermark', (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const current = db.prepare('SELECT * FROM watermark_config WHERE id = 1').get();
  if (current.voice_filename) {
    const voicePath = path.join(UPLOADS_WATERMARK, current.voice_filename);
    if (fs.existsSync(voicePath)) fs.unlinkSync(voicePath);
  }
  db.prepare("UPDATE watermark_config SET voice_filename = '' WHERE id = 1").run();
  sendJSON(res, 200, { ok: true });
});

route('GET', '/api/admin/watermark/preview', (req, res) => {
  if (!isAdminAuthed(req)) return sendJSON(res, 401, { error: 'No autorizado' });
  const config = db.prepare('SELECT voice_filename FROM watermark_config WHERE id = 1').get();
  if (!config.voice_filename) return sendJSON(res, 404, { error: 'No hay marca de agua configurada' });
  const filePath = path.join(UPLOADS_WATERMARK, config.voice_filename);
  const ext = path.extname(config.voice_filename).toLowerCase();
  sendFile(res, filePath, contentTypeForAudio(ext));
});

const STATIC_DIRS = {
  '/admin': path.join(__dirname, 'admin'),
  '/productores': path.join(__dirname, 'productores'),
  '': path.join(__dirname, 'public'),
};

function escaparAtributo(v) {
  return String(v || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Etiquetas para Google y para las vistas previas (WhatsApp, Facebook): título, descripción, canonical,
// Open Graph y datos estructurados de cada página. La lógica está en seo.js.
const archivoExisteEn = (nombre) => Boolean(nombre) && fs.existsSync(path.join(UPLOADS_COVERS, String(nombre)));
const seo = seoMod.crear(db, {
  coverExiste: (t) => archivoExisteEn(t.cover_filename),
  avatarProductorExiste: (p) => archivoExisteEn(p.avatar_filename),
  avatarTiendaExiste: () => archivoExisteEn((db.prepare('SELECT avatar_filename FROM profile WHERE id = 1').get() || {}).avatar_filename),
  // precios de las licencias que se pueden comprar ya (con la promoción activa), en CUP
  preciosVenta: (t) => {
    try {
      const pub = conLicenciasDeVenta(t, descuentoActivo(), new Map([[t.id, filaOriginalidad(t.id) || null]]));
      return pub.licenses.filter(l => l.venta === 'ok' || l.venta === 'suplemento').map(l => Number(l.price_cup)).filter(n => n > 0);
    } catch { return []; }
  },
  resenas: (id) => resumenResenas('track_id', id),
});
function htmlConVistaPrevia(html, req, query, ruta) {
  return seo.aplicar(html, req, query, ruta);
}

// ---- Archivos de la interfaz: comprimidos y con ETag ----
// Con datos móviles cada KB cuenta: el JS y el CSS salen con gzip (≈ 4 veces menos) y con ETag, así el
// navegador pregunta «¿cambió?» y, si no cambió, recibe un 304 vacío en vez de volver a bajar todo.
// Se guardan en memoria y se rehacen solos si el archivo cambia (tamaño o fecha distintos).
const COMPRIMIBLE = /^(text\/|application\/(javascript|json|manifest\+json)|image\/svg\+xml)/;
const cacheEstaticos = new Map(); // ruta -> { mtimeMs, size, etag, datos, gz }
function aceptaGzip(req) { return /\bgzip\b/i.test(String(req.headers['accept-encoding'] || '')); }
function responderComprimible(req, res, headers, datos, entrada) {
  const h = { ...headers };
  let cuerpo = datos;
  if (COMPRIMIBLE.test(h['Content-Type'] || '') && datos.length > 1024) {
    h.Vary = 'Accept-Encoding';
    if (aceptaGzip(req)) {
      if (entrada) { if (!entrada.gz) entrada.gz = zlib.gzipSync(datos, { level: 6 }); cuerpo = entrada.gz; }
      else cuerpo = zlib.gzipSync(datos, { level: 6 });
      h['Content-Encoding'] = 'gzip';
    }
  }
  h['Content-Length'] = cuerpo.length;
  res.writeHead(200, h);
  res.end(cuerpo);
}
function etagCoincide(req, etag) {
  const pedido = String(req.headers['if-none-match'] || '');
  return Boolean(pedido) && pedido.split(',').map(x => x.trim().replace(/^W\//, '')).includes(etag.replace(/^W\//, ''));
}
function leerEstatico(filePath, cb) {
  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) return cb(err || new Error('No es un archivo'));
    const previa = cacheEstaticos.get(filePath);
    if (previa && previa.mtimeMs === st.mtimeMs && previa.size === st.size) return cb(null, previa);
    fs.readFile(filePath, (err2, datos) => {
      if (err2) return cb(err2);
      const entrada = { mtimeMs: st.mtimeMs, size: st.size, etag: `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`, datos, gz: null };
      cacheEstaticos.set(filePath, entrada);
      cb(null, entrada);
    });
  });
}

function enviarTienda(req, res, query, estado) {
  fs.readFile(path.join(STATIC_DIRS[''], 'index.html'), 'utf8', (err, html) => {
    if (err) return sendJSON(res, 404, { error: 'No encontrado' });
    let out = html;
    try { out = htmlConVistaPrevia(html, req, query, estado === 404 ? 'no-existe' : ''); } catch (e) { console.error('Vista previa:', e.message); }
    const cab = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' };
    if (estado === 404) {
      cab['X-Robots-Tag'] = 'noindex';
      const cuerpo = Buffer.from(out, 'utf8');
      res.writeHead(404, { ...cab, 'Content-Length': cuerpo.length });
      return res.end(cuerpo);
    }
    responderComprimible(req, res, cab, Buffer.from(out, 'utf8'));
  });
}

function serveStatic(req, res, pathname, query) {
  let baseDir = STATIC_DIRS[''];
  let relativePath = pathname;

  if (pathname === '/verify' || pathname.startsWith('/verify/')) {
    return sendFile(res, path.join(STATIC_DIRS[''], 'verify.html'), 'text/html; charset=utf-8');
  }
  const legal = { '/terminos': 'terminos.html', '/privacidad': 'privacidad.html', '/denunciar': 'denunciar.html' }[pathname.replace(/\/$/, '')];
  if (legal) return sendFile(res, path.join(STATIC_DIRS[''], legal), 'text/html; charset=utf-8');
  // robots.txt y sitemap.xml para los buscadores (se arman con el catálogo de ese momento)
  if (pathname === '/robots.txt') {
    return responderComprimible(req, res, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=3600' }, Buffer.from(seo.robots(req), 'utf8'));
  }
  if (pathname === '/sitemap.xml') {
    let xml;
    try { xml = seo.sitemap(req); } catch (e) { console.error('Sitemap:', e.message); return sendJSON(res, 500, { error: 'Error interno' }); }
    return responderComprimible(req, res, { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=3600' }, Buffer.from(xml, 'utf8'));
  }
  const perfilCompartido = pathname.match(/^\/productor\/(\d+)\/?$/);
  // dirección limpia de cada beat: /beat/12-flow-state (el texto después del número es decorativo)
  const beatCompartido = pathname.match(/^\/beat\/(\d+)(?:-[a-z0-9-]*)?\/?$/);
  if (pathname === '/' || pathname === '/index.html' || perfilCompartido || beatCompartido) {
    if (perfilCompartido) query = new URLSearchParams({ productor: perfilCompartido[1] });
    if (beatCompartido) query = new URLSearchParams({ pista: beatCompartido[1] });
    return enviarTienda(req, res, query, 200);
  }

  if (pathname === '/admin' || pathname.startsWith('/admin/')) {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    baseDir = STATIC_DIRS['/admin'];
    relativePath = pathname.replace(/^\/admin/, '') || '/index.html';
  } else if (pathname === '/productores' || pathname.startsWith('/productores/')) {
    baseDir = STATIC_DIRS['/productores'];
    relativePath = pathname.replace(/^\/productores/, '') || '/index.html';
  }
  if (relativePath === '/' || relativePath === '') relativePath = '/index.html';

  const filePath = path.join(baseDir, relativePath);
  if (filePath !== baseDir && !filePath.startsWith(baseDir + path.sep)) {
    return sendJSON(res, 403, { error: 'Prohibido' });
  }

  leerEstatico(filePath, (err, entrada) => {
    // en la tienda, una dirección que no existe responde 404 (con la tienda dentro, para que el visitante
    // pueda seguir): antes respondía 200 y Google lo contaba como página duplicada
    if (err && baseDir === STATIC_DIRS['']) return enviarTienda(req, res, new URLSearchParams(), 404);
    if (err) {
      fs.readFile(path.join(baseDir, 'index.html'), (err2, indexData) => {
        if (err2) return sendJSON(res, 404, { error: 'No encontrado' });
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(indexData);
      });
      return;
    }
    const ext = path.extname(filePath);
    const types = {
      '.html': 'text/html; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.js': 'application/javascript; charset=utf-8',
      '.svg': 'image/svg+xml',
      '.png': 'image/png',
      '.ico': 'image/x-icon',
      '.webmanifest': 'application/manifest+json',
      '.woff2': 'font/woff2',
      '.txt': 'text/plain; charset=utf-8',
    };
    const cabeceras = {
      'Content-Type': types[ext] || 'application/octet-stream',
      // las fuentes no cambian nunca (si cambian, cambia el nombre del archivo): se guardan un año
      'Cache-Control': ext === '.woff2' ? 'public, max-age=31536000, immutable' : ext === '.svg' ? 'public, max-age=86400' : 'no-cache',
      ETag: entrada.etag,
    };
    // «no-cache» = el navegador guarda el archivo pero pregunta antes de usarlo; si no cambió, 304 sin cuerpo
    if (etagCoincide(req, entrada.etag)) {
      const h304 = { 'Cache-Control': cabeceras['Cache-Control'], ETag: entrada.etag };
      if (COMPRIMIBLE.test(cabeceras['Content-Type'])) h304.Vary = 'Accept-Encoding';
      res.writeHead(304, h304);
      return res.end();
    }
    responderComprimible(req, res, cabeceras, entrada.datos, entrada);
  });
}

const server = http.createServer(async (req, res) => {
  aplicarCabecerasSeguridad(res);
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    return sendJSON(res, 400, { error: 'Dirección inválida' });
  }
  const pathname = url.pathname;

  if (esHttps(req)) res.setHeader('Strict-Transport-Security', 'max-age=15552000');
  const destinoCanonico = seoMod.redireccionCanonica(req, pathname, url.search);
  if (destinoCanonico) { res.writeHead(301, { Location: destinoCanonico, 'Cache-Control': 'public, max-age=3600' }); return res.end(); }
  try {
    if (pathname.startsWith('/api/')) {
      const origen = origenDelPedido(req);
      aplicarCors(req, res, origen);
      if (req.method === 'OPTIONS') {
        // preflight: solo se contesta con permisos a los dominios de ALLOWED_ORIGINS
        if (origen && CONFIG.origenesPermitidos.includes(origen)) {
          res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE');
          res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Panel');
          res.setHeader('Access-Control-Max-Age', '600');
        }
        res.writeHead(204); return res.end();
      }
      if (!['GET', 'HEAD'].includes(req.method) && !origenPermitido(req, origen)) {
        return sendJSON(res, 403, { error: 'Origen no permitido' });
      }
      // freno general por conexión: nadie puede tumbar la app a pedidos.
      // No cuentan los pedidos baratos que el navegador hace solo y en cantidad: trozos de audio al
      // reproducir (Range), portadas, fotos y los trozos de una subida (esos tienen sus propios controles).
      const pedidoLiviano = /^\/api\/(stream\/|cover\/|avatar|producer\/avatar\/|uploads\/[a-f0-9]{32}\/chunk)/.test(pathname);
      if (!pedidoLiviano && !rateLimit(req, 'api', CONFIG.limiteApiPorMinuto, 60 * 1000)) {
        res.setHeader('Retry-After', '60');
        return sendJSON(res, 429, { error: 'Demasiados pedidos seguidos. Espera un minuto.' });
      }
      const matched = matchRoute(req.method, pathname);
      if (!matched) return sendJSON(res, 404, { error: 'Ruta no encontrada' });
      await matched.handler(req, res, matched.params, url.searchParams);
      return;
    }
    serveStatic(req, res, pathname, url.searchParams);
  } catch (err) {
    console.error(err);
    if (!res.headersSent) sendJSON(res, 500, { error: 'Error interno' });
    else res.destroy();
  }
});

// Un error inesperado se registra en los logs en vez de tumbar el servidor para todos.
process.on('unhandledRejection', (err) => { console.error('Promesa rechazada sin manejar:', err); });

limpiarRestosRestauracion(DATA_ROOT);
aplicarPlanesEnCola();
desactivarVencidos();
limpiarSubidasViejas();
setInterval(() => { aplicarPlanesEnCola(); desactivarVencidos(); limpiarSubidasViejas(); }, 60 * 60 * 1000).unref();

// ---------- Migración única: vuelve USDT (BEP20) ----------
// Por un tiempo la moneda se llamó «BNB (BEP20)». El cliente pidió que vuelva a ser USDT (BEP20):
// las cuentas de cobro (admin y productores) vuelven a USDT (BEP20) con la misma dirección.
// La tasa se conserva solo si parece de USDT (menos de 5000 CUP); si alguien puso el precio del BNB, queda en 0.
// Si la tienda nunca tuvo la versión con BNB, no cambia nada.
function volverUsdtBep20() {
  if (db.prepare("SELECT 1 FROM app_secrets WHERE clave = 'mig_usdt_bep20_vuelta'").get()) return;
  db.exec('BEGIN');
  try {
    const row = db.prepare('SELECT rates_json FROM exchange_rates WHERE id = 1').get();
    let rates = [];
    try { rates = JSON.parse((row && row.rates_json) || '[]'); } catch { rates = []; }
    if (rates.some(r => r.code === 'BNB_BEP20')) {
      const bnb = rates.find(r => r.code === 'BNB_BEP20');
      const tasa = Number(bnb.cupPerUnit) > 0 && Number(bnb.cupPerUnit) < 5000 ? Number(bnb.cupPerUnit) : 0;
      rates = rates.some(r => r.code === 'USDT_BEP20')
        ? rates.filter(r => r.code !== 'BNB_BEP20')
        : rates.map(r => r.code === 'BNB_BEP20' ? { code: 'USDT_BEP20', label: 'USDT (BEP20)', cupPerUnit: tasa } : r);
      db.prepare('UPDATE exchange_rates SET rates_json = ? WHERE id = 1').run(JSON.stringify(rates));
    }
    const sinRepetir = (acc) => {
      const vistos = new Set();
      return acc.map(a => a.currency === 'BNB_BEP20' ? { ...a, currency: 'USDT_BEP20' } : a)
        .filter(a => { const k = a.currency + '|' + String(a.number || '').trim().toLowerCase(); if (vistos.has(k)) return false; vistos.add(k); return true; });
    };
    const pi = db.prepare('SELECT accounts_json FROM payment_info WHERE id = 1').get();
    if (pi && String(pi.accounts_json || '').includes('BNB_BEP20')) {
      let acc = [];
      try { acc = JSON.parse(pi.accounts_json || '[]'); } catch { acc = []; }
      db.prepare('UPDATE payment_info SET accounts_json = ? WHERE id = 1').run(JSON.stringify(sinRepetir(acc)));
    }
    for (const p of db.prepare("SELECT id, accounts_json FROM producers WHERE accounts_json LIKE '%BNB_BEP20%'").all()) {
      let acc = [];
      try { acc = JSON.parse(p.accounts_json || '[]'); } catch { continue; }
      db.prepare('UPDATE producers SET accounts_json = ? WHERE id = ?').run(JSON.stringify(sinRepetir(acc).slice(0, 10)), p.id);
    }
    const cfg = db.prepare('SELECT payout_rates_json FROM platform_config WHERE id = 1').get();
    if (cfg && String(cfg.payout_rates_json || '').includes('BNB_BEP20')) {
      let t = {};
      try { t = JSON.parse(cfg.payout_rates_json || '{}'); } catch { t = {}; }
      delete t.BNB_BEP20; // el fee de BNB no sirve para USDT; el de USDT (BEP20) sigue guardado
      db.prepare('UPDATE platform_config SET payout_rates_json = ? WHERE id = 1').run(JSON.stringify(t));
    }
    db.prepare("INSERT INTO app_secrets (clave, valor) VALUES ('mig_usdt_bep20_vuelta', datetime('now'))").run();
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    console.error('No se pudo volver a USDT (BEP20):', e.message);
  }
}
volverUsdtBep20();
migrarLicenciasV2();
migrarPracticaGratis();
migrarFreeV3();
migrarAdminSinBasica();
migrarRechazoViejo();

server.listen(PORT, () => {
  console.log(`Servidor corriendo en http://localhost:${PORT}`);
  console.log(`Panel admin en http://localhost:${PORT}/admin`);
});

// subida de audio grande necesita más de los 2 min por defecto
server.timeout = 10 * 60 * 1000;
// Tiempos: las cabeceras tienen que llegar rápido (así no se puede colgar el servidor con conexiones
// lentísimas); un pedido completo puede durar hasta 10 min (subidas por partes con datos móviles).
server.headersTimeout = 30 * 1000;
server.requestTimeout = 10 * 60 * 1000;
server.keepAliveTimeout = 65 * 1000;
if (CONFIG.maxConexiones > 0) server.maxConnections = CONFIG.maxConexiones;
