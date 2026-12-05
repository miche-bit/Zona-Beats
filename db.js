const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const fs = require('node:fs');

const DATA_ROOT = process.env.RAILWAY_VOLUME_MOUNT_PATH || __dirname;
const DB_DIR = path.join(DATA_ROOT, 'db');
if (!fs.existsSync(DB_DIR)) fs.mkdirSync(DB_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DB_DIR, 'app.db'));
// Si otro proceso (una copia, una herramienta) tiene la base ocupada un instante, se espera en vez de fallar.
db.exec('PRAGMA busy_timeout = 5000');
// WAL: las lecturas (tienda, descargas) no esperan a las escrituras (ventas, subidas) ni a los backups.
// Los backups usan VACUUM INTO y la restauración cierra la base y borra -wal/-shm, así que siguen funcionando igual.
db.exec('PRAGMA journal_mode = WAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS tracks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    genre TEXT DEFAULT '',
    description TEXT DEFAULT '',
    artist_credit TEXT DEFAULT '',
    audio_filename TEXT NOT NULL,
    master_filename TEXT DEFAULT '',
    master_hash TEXT DEFAULT '',
    stems_filename TEXT DEFAULT '',
    cover_filename TEXT DEFAULT '',
    duration_seconds INTEGER DEFAULT 0,
    plays INTEGER DEFAULT 0,
    likes INTEGER DEFAULT 0,
    price_label TEXT DEFAULT '',
    price_cup REAL DEFAULT 0,
    for_sale INTEGER DEFAULT 0,
    is_playlist INTEGER DEFAULT 0,
    is_exclusive INTEGER DEFAULT 0,
    sold INTEGER DEFAULT 0,
    producer_id INTEGER,
    approval_status TEXT DEFAULT 'approved',
    rejection_reason TEXT DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS track_licenses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    track_id INTEGER NOT NULL,
    license_type TEXT NOT NULL,
    price_cup REAL NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(track_id, license_type)
  );

  CREATE TABLE IF NOT EXISTS profile (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    artist_name TEXT DEFAULT '',
    bio TEXT DEFAULT '',
    avatar_filename TEXT DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS payment_info (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    contact_phone TEXT DEFAULT '',
    accounts_json TEXT DEFAULT '[]'
  );

  CREATE TABLE IF NOT EXISTS stream_tokens (
    token TEXT PRIMARY KEY,
    track_id INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    track_id INTEGER NOT NULL,
    track_title TEXT NOT NULL,
    price_label TEXT DEFAULT '',
    currency TEXT DEFAULT 'CUP',
    buyer_name TEXT NOT NULL,
    buyer_phone TEXT NOT NULL,
    receipt_filename TEXT NOT NULL,
    status TEXT DEFAULT 'pending',
    producer_id INTEGER,
    price_cup_at_sale REAL DEFAULT 0,
    commission_percent_at_sale REAL DEFAULT 0,
    producer_earning_cup REAL DEFAULT 0,
    license_type TEXT DEFAULT 'basic',
    certificate_id TEXT,
    certificate_hash TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS watermark_config (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    voice_filename TEXT DEFAULT '',
    interval_seconds INTEGER DEFAULT 20,
    volume REAL DEFAULT 0.35
  );

  CREATE TABLE IF NOT EXISTS social_links (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    links_json TEXT DEFAULT '[]'
  );

  CREATE TABLE IF NOT EXISTS exchange_rates (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    rates_json TEXT DEFAULT '[]'
  );

  CREATE TABLE IF NOT EXISTS site_config (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    promo_text TEXT DEFAULT '',
    promo_active INTEGER DEFAULT 0,
    schedule_text TEXT DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS producers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    password_salt TEXT NOT NULL,
    active INTEGER DEFAULT 1,
    exclusive_enabled INTEGER DEFAULT 0,
    approved INTEGER DEFAULT 0,
    plan TEXT DEFAULT 'free',
    plan_paid_until TEXT DEFAULT '',
    avatar_filename TEXT DEFAULT '',
    bio TEXT DEFAULT '',
    social_links_json TEXT DEFAULT '[]',
    accounts_json TEXT DEFAULT '[]',
    contact_phone TEXT DEFAULT '',
    disabled_reason TEXT DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS producer_sessions (
    token TEXT PRIMARY KEY,
    producer_id INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS platform_config (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    commission_percent REAL DEFAULT 20,
    admin_phone TEXT DEFAULT '',
    discount_percent REAL DEFAULT 0,
    plan_price_pro_cup REAL DEFAULT 5000,
    plan_price_studio_cup REAL DEFAULT 15000
  );

  CREATE TABLE IF NOT EXISTS plan_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    producer_id INTEGER NOT NULL,
    plan TEXT NOT NULL,
    months INTEGER NOT NULL DEFAULT 1,
    amount_cup REAL NOT NULL DEFAULT 0,
    currency TEXT DEFAULT 'CUP',
    receipt_filename TEXT NOT NULL,
    status TEXT DEFAULT 'pending',
    reject_reason TEXT DEFAULT '',
    paid_until_result TEXT DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    resolved_at TEXT DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS producer_payouts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    producer_id INTEGER NOT NULL,
    producer_name TEXT DEFAULT '',
    amount_cup REAL NOT NULL DEFAULT 0,
    orders_count INTEGER DEFAULT 0,
    account_text TEXT DEFAULT '',
    note TEXT DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// migraciones para bases ya existentes
const trackCols = db.prepare("PRAGMA table_info(tracks)").all().map(c => c.name);
if (!trackCols.includes('price_label')) {
  db.exec("ALTER TABLE tracks ADD COLUMN price_label TEXT DEFAULT ''");
}
if (!trackCols.includes('for_sale')) {
  db.exec('ALTER TABLE tracks ADD COLUMN for_sale INTEGER DEFAULT 0');
}
if (!trackCols.includes('price_cup')) {
  db.exec('ALTER TABLE tracks ADD COLUMN price_cup REAL DEFAULT 0');
}
if (!trackCols.includes('is_playlist')) {
  db.exec('ALTER TABLE tracks ADD COLUMN is_playlist INTEGER DEFAULT 0');
}
if (!trackCols.includes('is_exclusive')) {
  db.exec('ALTER TABLE tracks ADD COLUMN is_exclusive INTEGER DEFAULT 0');
}
if (!trackCols.includes('sold')) {
  db.exec('ALTER TABLE tracks ADD COLUMN sold INTEGER DEFAULT 0');
}
if (!trackCols.includes('artist_credit')) {
  db.exec("ALTER TABLE tracks ADD COLUMN artist_credit TEXT DEFAULT ''");
}
if (!trackCols.includes('likes')) {
  db.exec('ALTER TABLE tracks ADD COLUMN likes INTEGER DEFAULT 0');
}
if (!trackCols.includes('producer_id')) {
  db.exec('ALTER TABLE tracks ADD COLUMN producer_id INTEGER');
}
if (!trackCols.includes('approval_status')) {
  db.exec("ALTER TABLE tracks ADD COLUMN approval_status TEXT DEFAULT 'approved'");
}
if (!trackCols.includes('master_filename')) {
  db.exec("ALTER TABLE tracks ADD COLUMN master_filename TEXT DEFAULT ''");
}
if (!trackCols.includes('master_hash')) {
  db.exec("ALTER TABLE tracks ADD COLUMN master_hash TEXT DEFAULT ''");
}

if (!trackCols.includes('wav_filename')) db.exec("ALTER TABLE tracks ADD COLUMN wav_filename TEXT DEFAULT ''");
if (!trackCols.includes('stems_filename')) {
  db.exec("ALTER TABLE tracks ADD COLUMN stems_filename TEXT DEFAULT ''");
}
if (!trackCols.includes('rejection_reason')) {
  db.exec("ALTER TABLE tracks ADD COLUMN rejection_reason TEXT DEFAULT ''");
}

const orderCols = db.prepare("PRAGMA table_info(orders)").all().map(c => c.name);
if (!orderCols.includes('currency')) {
  db.exec("ALTER TABLE orders ADD COLUMN currency TEXT DEFAULT 'CUP'");
}
if (!orderCols.includes('status')) {
  db.exec("ALTER TABLE orders ADD COLUMN status TEXT DEFAULT 'pending'");
}
if (!orderCols.includes('producer_id')) {
  db.exec('ALTER TABLE orders ADD COLUMN producer_id INTEGER');
}
if (!orderCols.includes('price_cup_at_sale')) {
  db.exec('ALTER TABLE orders ADD COLUMN price_cup_at_sale REAL DEFAULT 0');
}
if (!orderCols.includes('commission_percent_at_sale')) {
  db.exec('ALTER TABLE orders ADD COLUMN commission_percent_at_sale REAL DEFAULT 0');
}
if (!orderCols.includes('producer_earning_cup')) {
  db.exec('ALTER TABLE orders ADD COLUMN producer_earning_cup REAL DEFAULT 0');
}
if (!orderCols.includes('license_type')) {
  db.exec("ALTER TABLE orders ADD COLUMN license_type TEXT DEFAULT 'basic'");
}
if (!orderCols.includes('certificate_id')) {
  db.exec('ALTER TABLE orders ADD COLUMN certificate_id TEXT');
}
if (!orderCols.includes('certificate_hash')) {
  db.exec('ALTER TABLE orders ADD COLUMN certificate_hash TEXT');
}

const producerCols = db.prepare("PRAGMA table_info(producers)").all().map(c => c.name);
if (!producerCols.includes('exclusive_enabled')) {
  db.exec('ALTER TABLE producers ADD COLUMN exclusive_enabled INTEGER DEFAULT 0');
}

if (!producerCols.includes('approved')) db.exec('ALTER TABLE producers ADD COLUMN approved INTEGER DEFAULT 0');
if (!producerCols.includes('plan')) db.exec("ALTER TABLE producers ADD COLUMN plan TEXT DEFAULT 'free'");
if (!producerCols.includes('plan_paid_until')) db.exec("ALTER TABLE producers ADD COLUMN plan_paid_until TEXT DEFAULT ''");
// cuándo el admin cambió el plan a mano: deja atrás los avisos de pagos anteriores (p. ej. un rechazo)
if (!producerCols.includes('plan_set_at')) db.exec("ALTER TABLE producers ADD COLUMN plan_set_at TEXT DEFAULT ''");
if (!producerCols.includes('avatar_filename')) db.exec("ALTER TABLE producers ADD COLUMN avatar_filename TEXT DEFAULT ''");
if (!producerCols.includes('bio')) db.exec("ALTER TABLE producers ADD COLUMN bio TEXT DEFAULT ''");
if (!producerCols.includes('social_links_json')) db.exec("ALTER TABLE producers ADD COLUMN social_links_json TEXT DEFAULT '[]'");
if (!producerCols.includes('accounts_json')) db.exec("ALTER TABLE producers ADD COLUMN accounts_json TEXT DEFAULT '[]'");
if (!producerCols.includes('contact_phone')) db.exec("ALTER TABLE producers ADD COLUMN contact_phone TEXT DEFAULT ''");
if (!producerCols.includes('disabled_reason')) db.exec("ALTER TABLE producers ADD COLUMN disabled_reason TEXT DEFAULT ''");
db.exec("UPDATE producers SET approved = 1 WHERE approved IS NULL OR (approved = 0 AND created_at < datetime('now','-1 second') AND active = 1 AND plan IS NULL)");

const platCols = db.prepare("PRAGMA table_info(platform_config)").all().map(c => c.name);
if (!platCols.includes('admin_phone')) db.exec("ALTER TABLE platform_config ADD COLUMN admin_phone TEXT DEFAULT ''");
if (!platCols.includes('discount_percent')) db.exec("ALTER TABLE platform_config ADD COLUMN discount_percent REAL DEFAULT 0");
if (!platCols.includes('plan_price_pro_cup')) db.exec("ALTER TABLE platform_config ADD COLUMN plan_price_pro_cup REAL DEFAULT 5000");
if (!platCols.includes('plan_price_studio_cup')) db.exec("ALTER TABLE platform_config ADD COLUMN plan_price_studio_cup REAL DEFAULT 15000");

const orderCols2 = db.prepare("PRAGMA table_info(orders)").all().map(c => c.name);
if (!orderCols2.includes('producer_paid')) db.exec('ALTER TABLE orders ADD COLUMN producer_paid INTEGER DEFAULT 0');
if (!orderCols2.includes('payout_id')) db.exec('ALTER TABLE orders ADD COLUMN payout_id INTEGER');
if (!orderCols2.includes('approved_at')) db.exec("ALTER TABLE orders ADD COLUMN approved_at TEXT DEFAULT ''");
if (!orderCols2.includes('buyer_token')) db.exec("ALTER TABLE orders ADD COLUMN buyer_token TEXT DEFAULT ''");
db.exec("CREATE INDEX IF NOT EXISTS idx_orders_buyer_token ON orders(buyer_token)");

// ---- Planes en USD, retiros, bonos y referidos ----
const platCols2 = db.prepare("PRAGMA table_info(platform_config)").all().map(c => c.name);
const addPlat = (col, def) => { if (!platCols2.includes(col)) db.exec(`ALTER TABLE platform_config ADD COLUMN ${col} ${def}`); };
addPlat('plan_price_pro_usd', 'REAL DEFAULT 5');
addPlat('plan_price_studio_usd', 'REAL DEFAULT 19');
addPlat('payout_rates_json', "TEXT DEFAULT '{}'");
addPlat('likes_per_bonus', 'INTEGER DEFAULT 1000');
addPlat('likes_bonus_cup', 'REAL DEFAULT 2000');
addPlat('referrals_per_bonus', 'INTEGER DEFAULT 10');
addPlat('referral_bonus_cup', 'REAL DEFAULT 200');
// Lo mínimo que un productor tiene que ganar vendiendo sus beats para cobrar sus bonos por referidos
addPlat('referral_min_sales_cup', 'REAL DEFAULT 500');
// y haber subido al menos estos beats (aprobados, sin contar la Playlist)
addPlat('referral_min_beats', 'INTEGER DEFAULT 3');

// ---- Hots: beats destacados en la portada (los productores pagan por semana) ----
addPlat('hot_price_usd', 'REAL DEFAULT 2');
// Tasa del USD solo para calcular planes y Hots en CUP (no es forma de pago en la tienda)
addPlat('plan_usd_rate', 'REAL DEFAULT 0');
// Desde cuándo cuentan «Este mes» y «Desde el inicio» en el Resumen (el admin puede reiniciarlo)
addPlat('stats_desde', "TEXT DEFAULT ''");
addPlat('hot_slots', 'INTEGER DEFAULT 8');
// Legal: cuándo aceptó los términos cada productor, cuándo declaró la autoría de cada beat, y denuncias
if (!db.prepare("PRAGMA table_info(producers)").all().some(c => c.name === 'terms_accepted_at')) db.exec("ALTER TABLE producers ADD COLUMN terms_accepted_at TEXT DEFAULT ''");
if (!db.prepare("PRAGMA table_info(tracks)").all().some(c => c.name === 'authorship_declared_at')) db.exec("ALTER TABLE tracks ADD COLUMN authorship_declared_at TEXT DEFAULT ''");
// Sample Packs: se guardan como pistas con is_pack = 1 (demo para escuchar + ZIP que recibe el comprador)
if (!db.prepare("PRAGMA table_info(tracks)").all().some(c => c.name === 'is_pack')) db.exec('ALTER TABLE tracks ADD COLUMN is_pack INTEGER DEFAULT 0');

db.exec(`CREATE TABLE IF NOT EXISTS reportes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  beat TEXT NOT NULL,
  motivo TEXT NOT NULL,
  nombre TEXT NOT NULL,
  contacto TEXT NOT NULL,
  detalle TEXT DEFAULT '',
  status TEXT DEFAULT 'pending',
  created_at TEXT DEFAULT (datetime('now'))
)`);
db.exec(`CREATE TABLE IF NOT EXISTS hot_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  producer_id INTEGER,
  track_id INTEGER NOT NULL,
  weeks INTEGER NOT NULL DEFAULT 1,
  amount_cup REAL NOT NULL DEFAULT 0,
  currency TEXT DEFAULT 'CUP',
  receipt_filename TEXT DEFAULT '',
  status TEXT DEFAULT 'pending',
  reject_reason TEXT DEFAULT '',
  starts_at TEXT DEFAULT '',
  ends_at TEXT DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  resolved_at TEXT DEFAULT ''
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_hot_track ON hot_requests(track_id, status)');

const producerCols2 = db.prepare("PRAGMA table_info(producers)").all().map(c => c.name);
if (!producerCols2.includes('referral_code')) db.exec("ALTER TABLE producers ADD COLUMN referral_code TEXT DEFAULT ''");
if (!producerCols2.includes('referred_by')) db.exec('ALTER TABLE producers ADD COLUMN referred_by INTEGER');
if (!producerCols2.includes('referral_units_credited')) db.exec('ALTER TABLE producers ADD COLUMN referral_units_credited INTEGER DEFAULT 0');

const trackCols3 = db.prepare("PRAGMA table_info(tracks)").all().map(c => c.name);
if (!trackCols3.includes('bonus_units_credited')) db.exec('ALTER TABLE tracks ADD COLUMN bonus_units_credited INTEGER DEFAULT 0');

const orderCols3 = db.prepare("PRAGMA table_info(orders)").all().map(c => c.name);
if (!orderCols3.includes('withdrawal_id')) db.exec('ALTER TABLE orders ADD COLUMN withdrawal_id INTEGER');

db.exec(`
  CREATE TABLE IF NOT EXISTS track_likes (
    track_id INTEGER NOT NULL,
    voter TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (track_id, voter)
  );

  CREATE TABLE IF NOT EXISTS producer_credits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    producer_id INTEGER NOT NULL,
    kind TEXT NOT NULL,
    amount_cup REAL NOT NULL DEFAULT 0,
    detail TEXT DEFAULT '',
    withdrawal_id INTEGER,
    paid INTEGER DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS producer_withdrawals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    producer_id INTEGER NOT NULL,
    producer_name TEXT DEFAULT '',
    amount_cup REAL NOT NULL DEFAULT 0,
    currency TEXT DEFAULT 'CUP',
    currency_label TEXT DEFAULT 'CUP',
    rate_cup_per_unit REAL DEFAULT 1,
    fee_units REAL DEFAULT 0,
    amount_units REAL DEFAULT 0,
    net_units REAL DEFAULT 0,
    account_text TEXT DEFAULT '',
    status TEXT DEFAULT 'pending',
    note TEXT DEFAULT '',
    due_at TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    resolved_at TEXT DEFAULT ''
  );
`);

// ---- Auditoría: subidas por partes, entregas completas, rechazos, VIP e índices ----
const trackCols4 = db.prepare("PRAGMA table_info(tracks)").all().map(c => c.name);
if (!trackCols4.includes('mp3_filename')) db.exec("ALTER TABLE tracks ADD COLUMN mp3_filename TEXT DEFAULT ''");
if (!trackCols4.includes('wav_hash')) db.exec("ALTER TABLE tracks ADD COLUMN wav_hash TEXT DEFAULT ''");
if (!trackCols4.includes('stems_hash')) db.exec("ALTER TABLE tracks ADD COLUMN stems_hash TEXT DEFAULT ''");
if (!trackCols4.includes('mp3_hash')) db.exec("ALTER TABLE tracks ADD COLUMN mp3_hash TEXT DEFAULT ''");

const orderCols4 = db.prepare("PRAGMA table_info(orders)").all().map(c => c.name);
if (!orderCols4.includes('reject_reason')) db.exec("ALTER TABLE orders ADD COLUMN reject_reason TEXT DEFAULT ''");
if (!orderCols4.includes('rejected_at')) db.exec("ALTER TABLE orders ADD COLUMN rejected_at TEXT DEFAULT ''");
if (!orderCols4.includes('vip_public')) db.exec('ALTER TABLE orders ADD COLUMN vip_public INTEGER DEFAULT 0');

// Billetera por moneda: lo que pagó el comprador en su moneda y lo que le toca al productor en esa misma moneda.
const orderCols5 = db.prepare("PRAGMA table_info(orders)").all().map(c => c.name);
if (!orderCols5.includes('wallet_currency')) {
  db.exec("ALTER TABLE orders ADD COLUMN wallet_currency TEXT DEFAULT ''");
  db.exec('ALTER TABLE orders ADD COLUMN paid_units REAL DEFAULT 0');
  db.exec('ALTER TABLE orders ADD COLUMN rate_at_sale REAL DEFAULT 1');
  db.exec('ALTER TABLE orders ADD COLUMN producer_earning_units REAL DEFAULT 0');
  // las compras de antes quedan en la billetera de CUP (así se venían pagando)
  db.exec("UPDATE orders SET wallet_currency = 'CUP', paid_units = price_cup_at_sale, rate_at_sale = 1, producer_earning_units = producer_earning_cup");
}
// Créditos y cargos en cualquier moneda (p. ej. un plan pagado con el saldo en USDT es un cargo negativo en USDT)
const credCols = db.prepare("PRAGMA table_info(producer_credits)").all().map(c => c.name);
if (!credCols.includes('currency')) {
  db.exec("ALTER TABLE producer_credits ADD COLUMN currency TEXT DEFAULT 'CUP'");
  db.exec('ALTER TABLE producer_credits ADD COLUMN amount_units REAL DEFAULT NULL');
}
const wCols = db.prepare("PRAGMA table_info(producer_withdrawals)").all().map(c => c.name);
if (!wCols.includes('wallet')) db.exec("ALTER TABLE producer_withdrawals ADD COLUMN wallet TEXT DEFAULT 'CUP'");
// Retiros por monto libre: cuánto se descuenta de la billetera (en su moneda)
const wCols2 = db.prepare("PRAGMA table_info(producer_withdrawals)").all().map(c => c.name);
if (!wCols2.includes('debit_units')) {
  db.exec('ALTER TABLE producer_withdrawals ADD COLUMN debit_units REAL DEFAULT NULL');
  db.exec("UPDATE producer_withdrawals SET debit_units = CASE WHEN COALESCE(wallet, 'CUP') = 'CUP' THEN amount_cup ELSE amount_units END");
}

// Entradas que el administrador o un productor borró de sus historiales.
// Solo se ocultan de esa lista: el saldo, las ventas y las licencias no cambian.
db.exec(`CREATE TABLE IF NOT EXISTS historial_oculto (
  lista TEXT NOT NULL,
  clave TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now')),
  PRIMARY KEY (lista, clave)
)`);

// Previews que se hicieron con la marca de agua (plan Free): si el productor sube de plan se rehacen sin ella.
const trackCols5 = db.prepare("PRAGMA table_info(tracks)").all().map(c => c.name);
if (!trackCols5.includes('preview_marca')) {
  db.exec('ALTER TABLE tracks ADD COLUMN preview_marca INTEGER DEFAULT 0');
  const wm = db.prepare('SELECT voice_filename FROM watermark_config WHERE id = 1').get();
  if (wm && wm.voice_filename) {
    db.exec("UPDATE tracks SET preview_marca = 1 WHERE producer_id IN (SELECT id FROM producers WHERE COALESCE(plan, 'free') = 'free')");
  }
}

db.exec(`
  CREATE TABLE IF NOT EXISTS app_secrets (
    clave TEXT PRIMARY KEY,
    valor TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS uploads (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    kind TEXT NOT NULL,
    original_name TEXT DEFAULT '',
    ext TEXT NOT NULL,
    size INTEGER NOT NULL,
    received INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_orders_track ON orders(track_id);
  CREATE INDEX IF NOT EXISTS idx_orders_producer ON orders(producer_id);
  CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
  CREATE INDEX IF NOT EXISTS idx_orders_withdrawal ON orders(withdrawal_id);
  CREATE INDEX IF NOT EXISTS idx_tracks_producer ON tracks(producer_id);
  CREATE INDEX IF NOT EXISTS idx_tracks_status ON tracks(approval_status);
  CREATE INDEX IF NOT EXISTS idx_producers_ref ON producers(referred_by);
  CREATE INDEX IF NOT EXISTS idx_credits_producer ON producer_credits(producer_id);
  CREATE INDEX IF NOT EXISTS idx_uploads_owner ON uploads(owner);
`);

// Código de referido para los productores que se registraron antes de existir el sistema de referidos
db.exec("UPDATE producers SET referral_code = upper(substr(hex(randomblob(4)), 1, 7)) WHERE referral_code IS NULL OR referral_code = ''");

// (solo los beats de antes de existir las licencias, que no tienen ninguna: así no vuelve a aparecer
// una Básica que se quitó a propósito, por ejemplo la monetizable ya vendida o la de un plan que no la vende)
const existingLicenseTracks = db.prepare(`
  SELECT id, price_cup, is_exclusive FROM tracks
  WHERE is_playlist = 0 AND for_sale = 1 AND price_cup > 0
    AND NOT EXISTS (SELECT 1 FROM track_licenses l WHERE l.track_id = tracks.id)
`).all();
for (const t of existingLicenseTracks) {
  const type = t.is_exclusive ? 'exclusive' : 'basic';
  const already = db.prepare('SELECT id FROM track_licenses WHERE track_id = ? AND license_type = ?').get(t.id, type);
  if (!already) {
    db.prepare('INSERT INTO track_licenses (track_id, license_type, price_cup) VALUES (?, ?, ?)').run(t.id, type, t.price_cup);
  }
}

const profileCols = db.prepare("PRAGMA table_info(profile)").all().map(c => c.name);
if (profileCols.includes('dj_name') && !profileCols.includes('artist_name')) {
  db.exec("ALTER TABLE profile ADD COLUMN artist_name TEXT DEFAULT ''");
  db.exec('UPDATE profile SET artist_name = dj_name WHERE id = 1');
}

const profileExists = db.prepare('SELECT id FROM profile WHERE id = 1').get();
if (!profileExists) {
  db.prepare(`INSERT INTO profile (id, artist_name, bio) VALUES (1, '', 'Bienvenido a mi música')`).run();
}

const paymentExists = db.prepare('SELECT id FROM payment_info WHERE id = 1').get();
if (!paymentExists) {
  db.prepare(`INSERT INTO payment_info (id, contact_phone, accounts_json) VALUES (1, '', '[]')`).run();
}

const watermarkExists = db.prepare('SELECT id FROM watermark_config WHERE id = 1').get();
if (!watermarkExists) {
  db.prepare(`INSERT INTO watermark_config (id, voice_filename, interval_seconds, volume) VALUES (1, '', 20, 0.35)`).run();
}

const socialExists = db.prepare('SELECT id FROM social_links WHERE id = 1').get();
if (!socialExists) {
  const defaultLinks = JSON.stringify([
    { label: 'Spotify', url: 'https://open.spotify.com/artist/5miqqIFpsWv8Tpx1OlD4Ay' },
    { label: 'Facebook', url: 'https://www.facebook.com/share/1HQWkiRP8T/' },
    { label: 'YouTube Music', url: 'https://music.youtube.com/@jlarryrg' },
    { label: 'Instagram', url: 'https://www.instagram.com/jlarryrg' },
  ]);
  db.prepare('INSERT INTO social_links (id, links_json) VALUES (1, ?)').run(defaultLinks);
}

// CUP fija en 1, el resto arranca en 0 hasta que se configuren
const ratesExist = db.prepare('SELECT id FROM exchange_rates WHERE id = 1').get();
if (!ratesExist) {
  const defaultRates = JSON.stringify([
    { code: 'CUP', label: 'CUP', cupPerUnit: 1 },
    { code: 'MLC', label: 'MLC', cupPerUnit: 0 },
    { code: 'USD', label: 'USD', cupPerUnit: 0 },
    { code: 'USDT_BEP20', label: 'USDT (BEP20)', cupPerUnit: 0 },
    { code: 'USDT_TRC20', label: 'USDT (TRC20)', cupPerUnit: 0 },
    { code: 'USDT_POLYGON', label: 'USDT (Polygon)', cupPerUnit: 0 },
    { code: 'SALDO_MOVIL', label: 'Saldo Móvil', cupPerUnit: 0 },
  ]);
  db.prepare('INSERT INTO exchange_rates (id, rates_json) VALUES (1, ?)').run(defaultRates);
}

const siteConfigExists = db.prepare('SELECT id FROM site_config WHERE id = 1').get();
if (!siteConfigExists) {
  db.prepare(`INSERT INTO site_config (id, promo_text, promo_active, schedule_text) VALUES (1, '', 0, '')`).run();
}

const platformConfigExists = db.prepare('SELECT id FROM platform_config WHERE id = 1').get();
if (!platformConfigExists) {
  db.prepare('INSERT INTO platform_config (id, commission_percent) VALUES (1, 20)').run();
}

// ---------- Confianza ----------
const colsDe = (t) => db.prepare(`PRAGMA table_info(${t})`).all().map(c => c.name);
const agregarCol = (t, col, def) => { if (!colsDe(t).includes(col)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${col} ${def}`); };
// Registro de autoría: una fila por beat o pack de productor. No se borra aunque se borre el beat:
// es la prueba del productor de que lo subió él y cuándo.
db.exec(`CREATE TABLE IF NOT EXISTS registros (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  codigo TEXT UNIQUE NOT NULL,
  track_id INTEGER,
  producer_id INTEGER NOT NULL,
  producer_name TEXT NOT NULL,
  titulo TEXT NOT NULL,
  tipo TEXT NOT NULL DEFAULT 'beat',
  archivos_json TEXT NOT NULL DEFAULT '[]',
  declarado_at TEXT DEFAULT '',
  created_at TEXT DEFAULT (datetime('now'))
)`);
// Lo que el administrador hace con las cosas de cada productor. Solo se agrega: no hay forma de borrarlo.
db.exec(`CREATE TABLE IF NOT EXISTS actividad (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  producer_id INTEGER NOT NULL,
  accion TEXT NOT NULL,
  detalle TEXT DEFAULT '',
  track_id INTEGER,
  created_at TEXT DEFAULT (datetime('now'))
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_actividad_productor ON actividad (producer_id, id)');
db.exec(`CREATE TRIGGER IF NOT EXISTS actividad_sin_cambios BEFORE UPDATE ON actividad
         BEGIN SELECT RAISE(ABORT, 'el registro de actividad no se modifica'); END`);
db.exec(`CREATE TRIGGER IF NOT EXISTS registros_sin_cambios BEFORE UPDATE ON registros
         BEGIN SELECT RAISE(ABORT, 'los registros de autoría no se modifican'); END`);
// huellas que se agregan después a un registro (la del pack de 20 GB se calcula en segundo plano)
db.exec(`CREATE TABLE IF NOT EXISTS registro_huellas (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  codigo TEXT NOT NULL,
  etiqueta TEXT NOT NULL,
  hash TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now'))
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_registro_huellas ON registro_huellas (codigo)');
db.exec(`CREATE TRIGGER IF NOT EXISTS huellas_sin_cambios BEFORE UPDATE ON registro_huellas
         BEGIN SELECT RAISE(ABORT, 'los registros de autoría no se modifican'); END`);
db.exec(`CREATE TRIGGER IF NOT EXISTS huellas_sin_borrar BEFORE DELETE ON registro_huellas
         BEGIN SELECT RAISE(ABORT, 'los registros de autoría no se borran'); END`);
db.exec(`CREATE TRIGGER IF NOT EXISTS actividad_sin_borrar BEFORE DELETE ON actividad
         BEGIN SELECT RAISE(ABORT, 'el registro de actividad no se borra'); END`);
db.exec(`CREATE TRIGGER IF NOT EXISTS registros_sin_borrar BEFORE DELETE ON registros
         BEGIN SELECT RAISE(ABORT, 'los registros de autoría no se borran'); END`);
agregarCol('producer_withdrawals', 'proof_filename', "TEXT DEFAULT ''");
agregarCol('orders', 'control_code', "TEXT DEFAULT ''");
agregarCol('orders', 'reclamo_at', "TEXT DEFAULT ''");
agregarCol('orders', 'reclamo_texto', "TEXT DEFAULT ''");
agregarCol('orders', 'reclamo_atendido', 'INTEGER DEFAULT 0');
agregarCol('platform_config', 'titular_nombre', "TEXT DEFAULT ''");
agregarCol('platform_config', 'titular_figura', "TEXT DEFAULT ''");
agregarCol('platform_config', 'orden_horas', 'INTEGER DEFAULT 24');
// archivos grandes (packs y STEMS) que viven en el almacenamiento externo
agregarCol('tracks', 'stems_remote', "TEXT DEFAULT ''");
agregarCol('tracks', 'stems_size', 'INTEGER DEFAULT 0');

// ---------- Antifraude, reseñas, insignias y originalidad ----------
agregarCol('orders', 'transaction_ref', "TEXT DEFAULT ''");
agregarCol('orders', 'receipt_hash', "TEXT DEFAULT ''");
agregarCol('producers', 'identidad_verificada_at', "TEXT DEFAULT ''");
// lo que declara el productor al subir: si el beat ya salió en otro lado y si está en Content ID
agregarCol('tracks', 'prelanzado', "TEXT DEFAULT ''");
agregarCol('tracks', 'content_id_declarado', 'INTEGER DEFAULT 0');
// forma de onda para dibujar el beat (64 barras en base 36; '-' = no se pudo calcular)
agregarCol('tracks', 'onda', "TEXT DEFAULT ''");
// días que tiene la plataforma para pagar un retiro, por plan (vacío = los de fábrica)
agregarCol('platform_config', 'payout_days_json', "TEXT DEFAULT ''");
// cobro automático con QvaPay
agregarCol('orders', 'pago_metodo', "TEXT DEFAULT ''");
agregarCol('orders', 'qvapay_uuid', "TEXT DEFAULT ''");
agregarCol('orders', 'qvapay_url', "TEXT DEFAULT ''");
agregarCol('orders', 'qvapay_pagado_at', "TEXT DEFAULT ''");
agregarCol('orders', 'qvapay_monto', 'REAL DEFAULT 0');
agregarCol('orders', 'qvapay_error', "TEXT DEFAULT ''");
agregarCol('platform_config', 'orig_auto_retiro', 'INTEGER DEFAULT 1');
// consumo de AudD: consultas incluidas en el plan y punto de partida sincronizado con su panel
agregarCol('platform_config', 'audd_incluidas', 'INTEGER DEFAULT 300');
agregarCol('platform_config', 'audd_base', 'INTEGER DEFAULT 0');
agregarCol('platform_config', 'audd_base_fecha', "TEXT DEFAULT ''");
db.exec(`CREATE TABLE IF NOT EXISTS audd_uso (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  creado TEXT DEFAULT (datetime('now')),
  consultas INTEGER NOT NULL,
  track_id INTEGER,
  tipo TEXT DEFAULT 'verificacion'
)`);
db.exec(`CREATE TABLE IF NOT EXISTS resenas (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER UNIQUE NOT NULL,
  track_id INTEGER,
  producer_id INTEGER,
  track_title TEXT DEFAULT '',
  buyer_name TEXT DEFAULT '',
  estrellas INTEGER NOT NULL,
  texto TEXT DEFAULT '',
  respuesta TEXT DEFAULT '',
  respuesta_at TEXT DEFAULT '',
  oculta INTEGER DEFAULT 0,
  oculta_motivo TEXT DEFAULT '',
  created_at TEXT DEFAULT (datetime('now'))
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_resenas_track ON resenas (track_id)');
db.exec('CREATE INDEX IF NOT EXISTS idx_resenas_productor ON resenas (producer_id)');
// verificación de originalidad de cada audio (huella propia + servicio externo de reconocimiento)
db.exec(`CREATE TABLE IF NOT EXISTS originalidad (
  track_id INTEGER PRIMARY KEY,
  estado TEXT NOT NULL DEFAULT 'pendiente',
  huella TEXT DEFAULT '',
  internas_json TEXT DEFAULT '[]',
  externas_json TEXT DEFAULT '[]',
  servicio TEXT DEFAULT '',
  error TEXT DEFAULT '',
  checked_at TEXT DEFAULT '',
  override_motivo TEXT DEFAULT '',
  override_at TEXT DEFAULT ''
)`);
// coincidencias de originalidad: retiro automático y estado anterior para poder devolverla
agregarCol('originalidad', 'retirada_auto', 'INTEGER DEFAULT 0');
agregarCol('originalidad', 'estado_previo', "TEXT DEFAULT ''");
// reclamos de Content ID que reportan los compradores
db.exec(`CREATE TABLE IF NOT EXISTS reclamos_cid (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL,
  track_id INTEGER,
  producer_id INTEGER,
  track_title TEXT DEFAULT '',
  plataforma TEXT DEFAULT '',
  reclamante TEXT DEFAULT '',
  enlace TEXT DEFAULT '',
  detalle TEXT DEFAULT '',
  estado TEXT DEFAULT 'abierto',
  nota TEXT DEFAULT '',
  created_at TEXT DEFAULT (datetime('now')),
  resuelto_at TEXT DEFAULT ''
)`);

// ---------- Modelo de licencias 2 (nov. 2026) ----------
// Free vende la Básica práctica (demo de 1 minuto, sin monetizar) y la Básica monetizable única;
// Pro vende Premium; Studio, Premium, Ilimitada y Exclusiva. Todo lo monetizable exige la verificación AudD.
agregarCol('tracks', 'demo_filename', "TEXT DEFAULT ''");        // demo de 1 minuto (MP3 con tag) de la Básica práctica
agregarCol('tracks', 'demo_wav_filename', "TEXT DEFAULT ''");    // la misma demo en WAV (si el productor subió el WAV con tag)
agregarCol('tracks', 'tagwav_filename', "TEXT DEFAULT ''");      // WAV con tag que sube el plan Free (solo para la demo)
agregarCol('tracks', 'mon_mp3_filename', "TEXT DEFAULT ''");     // MP3 sin tag sacado del WAV sin tag (Básica monetizable del Free)
agregarCol('tracks', 'verif_pagada', 'INTEGER DEFAULT 0');       // ya se pagó la verificación AudD de este beat (nunca se cobra dos veces)
agregarCol('tracks', 'verif_pagador', "TEXT DEFAULT ''");        // 'productor' | 'artista'
agregarCol('originalidad', 'audd_at', "TEXT DEFAULT ''");        // primera verificación AudD que salió bien (cuenta para el cupo del mes)
// Resultado guardado de AudD: el mismo audio nunca se vuelve a mandar (ahorra consultas para los beats nuevos)
// Plan Free: segundo donde empieza la muestra de 1 minuto de la tienda (-1 = escucha completa)
agregarCol('tracks', 'muestra_inicio', 'INTEGER DEFAULT -1');
// beats Free pausados al pasar a las reglas nuevas (WAV + MP3 sin tag, 3 minutos, 2 beats)
agregarCol('tracks', 'pausa_free', "TEXT DEFAULT ''");
// Marca de agua forense por pedido (planes Free y Studio): '' | 'pendiente' | 'lista' | 'error'
agregarCol('orders', 'forense', "TEXT DEFAULT ''");
agregarCol('orders', 'forense_wav', "TEXT DEFAULT ''");
agregarCol('orders', 'forense_mp3', "TEXT DEFAULT ''");
// si un beat subido coincide con uno vendido con marca forense: de qué pedido salió (JSON)
agregarCol('originalidad', 'forense_json', "TEXT DEFAULT ''");
agregarCol('originalidad', 'audd_archivo', "TEXT DEFAULT ''");   // qué archivo se escaneó (nombre:tamaño)
agregarCol('originalidad', 'audd_json', "TEXT DEFAULT ''");      // lo que respondió AudD para ese archivo
agregarCol('orders', 'terms_v', 'INTEGER DEFAULT 1');            // versión de los términos de la licencia (los pedidos viejos son la 1)
agregarCol('orders', 'verif_suplemento', 'REAL DEFAULT 0');      // CUP que pagó el artista por verificar un beat Free sin verificar
agregarCol('orders', 'verif_pago_ok', 'INTEGER DEFAULT 0');      // el admin confirmó el pago; falta que la verificación salga bien
agregarCol('orders', 'verif_estado', "TEXT DEFAULT ''");         // '' | 'esperando' | 'fallo'
agregarCol('platform_config', 'verif_precio_cup', 'REAL DEFAULT 1000');
agregarCol('platform_config', 'precios_sugeridos_json', "TEXT DEFAULT ''");
db.exec(`CREATE TABLE IF NOT EXISTS verificaciones (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  producer_id INTEGER,
  track_id INTEGER,
  monto_cup REAL DEFAULT 0,
  metodo TEXT DEFAULT 'comprobante',
  currency TEXT DEFAULT 'CUP',
  receipt_filename TEXT DEFAULT '',
  status TEXT DEFAULT 'pending',
  reject_reason TEXT DEFAULT '',
  resultado TEXT DEFAULT '',
  credito TEXT DEFAULT '',
  credito_usado_en INTEGER,
  order_id INTEGER,
  created_at TEXT DEFAULT (datetime('now')),
  resolved_at TEXT DEFAULT ''
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_verif_track ON verificaciones (track_id)');
db.exec('CREATE INDEX IF NOT EXISTS idx_verif_productor ON verificaciones (producer_id)');

agregarCol('hot_requests', 'descuento_pct', 'REAL DEFAULT 0');          // descuento del plan aplicado a ese Hot

// Índices para las consultas que crecen con el uso (retiros y pagos de plan de cada productor)
db.exec('CREATE INDEX IF NOT EXISTS idx_retiros_productor ON producer_withdrawals (producer_id)');
db.exec('CREATE INDEX IF NOT EXISTS idx_planes_productor ON plan_requests (producer_id, id)');
db.exec('CREATE INDEX IF NOT EXISTS idx_hots_productor ON hot_requests (producer_id, status)');

// Cambio de plan a uno menor: queda en cola y empieza cuando termina el plan pagado
agregarCol('producers', 'plan_next', "TEXT DEFAULT ''");
agregarCol('producers', 'plan_next_months', 'INTEGER DEFAULT 0');
// Interruptores del admin: qué pueden subir hoy los productores
agregarCol('platform_config', 'prod_beats_on', 'INTEGER DEFAULT 1');
agregarCol('platform_config', 'prod_packs_on', 'INTEGER DEFAULT 1');

// Subidas que van directo al bucket (STEMS y packs): solo pasa por el volumen un trozo pequeño a la vez
agregarCol('uploads', 'remoto_key', "TEXT DEFAULT ''");
agregarCol('uploads', 'remoto_upload_id', "TEXT DEFAULT ''");
agregarCol('uploads', 'remoto_partes', "TEXT DEFAULT '[]'");
agregarCol('uploads', 'remoto_subido', 'INTEGER DEFAULT 0');
agregarCol('uploads', 'remoto_listo', 'INTEGER DEFAULT 0');

// Archivos maestros (MP3 320, WAV, copias de entrega) que ya están en el bucket y no en el volumen
db.exec(`CREATE TABLE IF NOT EXISTS archivos_bucket (
  nombre TEXT PRIMARY KEY,
  clave TEXT NOT NULL,
  size INTEGER DEFAULT 0,
  subido_at TEXT DEFAULT (datetime('now'))
)`);

// Cada vez que un comprador pide un archivo de su compra (para el límite de descargas y para ver abusos)
db.exec(`CREATE TABLE IF NOT EXISTS descargas (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL,
  archivo TEXT NOT NULL,
  ip TEXT DEFAULT '',
  agente TEXT DEFAULT '',
  created_at TEXT DEFAULT (datetime('now'))
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_descargas_pedido ON descargas (order_id, archivo)');
agregarCol('orders', 'descargas_extra', 'INTEGER DEFAULT 0');       // descargas que el admin volvió a habilitar
agregarCol('orders', 'forense_at', "TEXT DEFAULT ''");              // cuándo quedaron listas las copias con marca forense

// La moneda de QvaPay se llama QUSD: los retiros ya creados guardaban «QvaPay» como etiqueta (solo texto)
db.exec("UPDATE producer_withdrawals SET currency_label = 'QUSD' WHERE currency = 'QVAPAY' AND currency_label != 'QUSD'");

module.exports = db;
