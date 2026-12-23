const express = require('express');
const Database = require('better-sqlite3');
const path = require('path');
const cookieParser = require('cookie-parser');

const app = express();          // ← сначала объявляем app
app.set('trust proxy', true);
app.use(cookieParser());        // ← потом используем

const db = new Database('visitors.db');

// Пересоздаём таблицу, если нужно добавить поля
db.exec(`
  CREATE TABLE IF NOT EXISTS visits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    uid TEXT,
    ip TEXT,
    ua TEXT,
    lat REAL,
    lon REAL,
    accuracy REAL,
    source TEXT,
    country TEXT,
    city TEXT,
    region TEXT,
    district TEXT,
    street TEXT,
    house TEXT,
    full_address TEXT,
    visited_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )
`);

// Миграция для старых БД — добавить недостающие колонки
const existingCols = new Set(
  db.prepare(`PRAGMA table_info(visits)`).all().map(c => c.name)
);
const wanted = [
  ['district', 'TEXT'], ['street', 'TEXT'], ['house', 'TEXT'],
  ['full_address', 'TEXT'], ['accuracy', 'REAL'], ['source', 'TEXT']
];
for (const [name, type] of wanted) {
  if (!existingCols.has(name)) {
    db.exec(`ALTER TABLE visits ADD COLUMN ${name} ${type}`);
  }
}

app.use(express.json());
app.use(express.static('public'));

const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASS = process.env.ADMIN_PASS || 'admin123';

function getIP(req) {
  return (
    req.headers['x-forwarded-for']?.split(',')[0].trim() ||
    req.socket.remoteAddress ||
    ''
  ).replace('::ffff:', '');
}

function checkAuth(req) {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Basic ')) return false;
  const decoded = Buffer.from(auth.slice(6), 'base64').toString();
  const [user, pass] = decoded.split(':');
  return user === ADMIN_USER && pass === ADMIN_PASS;
}

function requireAuth(req, res, next) {
  if (checkAuth(req)) return next();
  res.setHeader('WWW-Authenticate', 'Basic realm="Admin"');
  res.status(401).send('Требуется авторизация');
}

// Reverse geocoding через Nominatim (OpenStreetMap) — бесплатно
async function reverseGeocode(lat, lon) {
  try {
    const url = `https://nominatim.openstreetmap.org/reverse?lat=${lat}&lon=${lon}&format=jsonv2&accept-language=ru`;
    const r = await fetch(url, {
      headers: { 'User-Agent': 'visitor-tracker/1.0 (https://render.com)' }
    });
    const d = await r.json();
    const a = d.address || {};
    return {
      country:  a.country || '-',
      region:   a.state || a.region || '-',
      city:     a.city || a.town || a.village || a.municipality || 'Unknown',
      district: a.city_district || a.suburb || a.district || a.county || '-',
      street:   a.road || a.pedestrian || '-',
      house:    a.house_number || '-',
      full:     d.display_name || '-'
    };
  } catch (e) {
    console.error('reverse geocode error', e.message);
    return null;
  }
}

// Определяем «ключ» пользователя — cookie-uid
app.post('/api/visit', async (req, res) => {
  const ip        = req.ip || req.headers['x-forwarded-for'] || req.connection.remoteAddress;
  const ua        = req.headers['user-agent'] || '';
  const { coords } = req.body;

  // Cookie uid — чтобы связать多次 визиты одного пользователя
  let uid = req.cookies?.uid;
  if (!uid) {
    uid = crypto.randomUUID();
    res.cookie('uid', uid, { maxAge: 365 * 24 * 60 * 60 * 1000, httpOnly: true });
  }

  // IP-геолокация (fallback)
  let geo = { lat: null, lon: null, country: '', city: '', district: '', street: '', house: '', full_address: '' };
  try {
    const r = await fetch(`http://ip-api.com/json/${ip}?fields=status,country,regionName,city,lat,lon`);
    const d = await r.json();
    if (d.status === 'success') {
      geo = {
        lat: d.lat, lon: d.lon,
        country: d.country,
        city: d.city,
        region: d.regionName,
        district: '', street: '', house: '',
        full_address: [d.country, d.regionName, d.city].filter(Boolean).join(', ')
      };
    }
  } catch (e) {}

  // Если пришли GPS — перекрываем IP-данные и добавляем адрес через Nominatim
  if (coords && coords.lat) {
    geo.lat = coords.lat;
    geo.lon = coords.lon;
    geo.accuracy = coords.acc || null;
    geo.source = 'gps';

    // Reverse geocoding (не блокируем ответ)
    try {
      const r = await fetch(
        `https://nominatim.openstreetmap.org/reverse?lat=${coords.lat}&lon=${coords.lon}&format=json&accept-language=ru`,
        { headers: { 'User-Agent': 'VisitorTracker/1.0' } }
      );
      const d = await r.json();
      if (d.address) {
        geo.district    = d.address.suburb || d.address.district || d.address.city_district || '';
        geo.street      = d.address.road || '';
        geo.house       = d.address.house_number || '';
        geo.city        = d.address.city || d.address.town || d.address.village || '';
        geo.country     = d.address.country || '';
        geo.full_address = d.display_name || '';
      }
    } catch (e) {}
  } else {
    geo.source = 'ip';
  }

  // Upsert: если uid уже есть — обновляем последнюю запись
  const existing = db.prepare('SELECT id FROM visits WHERE uid = ? ORDER BY id DESC LIMIT 1').get(uid);
  if (existing && coords && coords.lat) {
    db.prepare(`
      UPDATE visits SET
        lat = ?, lon = ?, accuracy = ?, source = ?,
        country = ?, city = ?, district = ?, street = ?, house = ?, full_address = ?,
        visited_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(
      geo.lat, geo.lon, geo.accuracy, geo.source,
      geo.country, geo.city, geo.district, geo.street, geo.house, geo.full_address,
      existing.id
    );
  } else {
    db.prepare(`
      INSERT INTO visits (uid, ip, ua, lat, lon, accuracy, source, country, city, region, district, street, house, full_address)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      uid, ip, ua,
      geo.lat, geo.lon, geo.accuracy || null, geo.source,
      geo.country, geo.city, geo.region || '',
      geo.district, geo.street, geo.house, geo.full_address
    );
  }

  res.json({ ok: true, geo });
});

app.get('/api/visits', requireAuth, (req, res) => {
  const rows = db.prepare('SELECT * FROM visits ORDER BY id DESC LIMIT 200').all();
  res.json(rows);
});

app.get('/admin', requireAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'public/admin.html'));
});

app.get('/healthz', (req, res) => res.send('ok'));

app.get('/track', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'track.html'));
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Сервер слушает порт ${PORT}`));