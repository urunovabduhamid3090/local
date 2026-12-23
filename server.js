const express = require('express');
const Database = require('better-sqlite3');
const path = require('path');

const app = express();
app.set('trust proxy', true);

const db = new Database('visitors.db');

// Пересоздаём таблицу, если нужно добавить поля
db.exec(`
  CREATE TABLE IF NOT EXISTS visits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ip TEXT,
    city TEXT,
    region TEXT,
    country TEXT,
    district TEXT,
    street TEXT,
    house TEXT,
    full_address TEXT,
    lat REAL,
    lon REAL,
    accuracy REAL,
    source TEXT,
    user_agent TEXT,
    created_at TEXT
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

app.post('/api/visit', async (req, res) => {
  const ip = getIP(req);
  const ua = req.headers['user-agent'] || '';
  const coords = req.body?.coords;

  let record = {
    ip,
    city: 'Unknown', region: '-', country: '-', district: '-',
    street: '-', house: '-', full_address: '-',
    lat: 0, lon: 0, accuracy: 0,
    source: 'ip',
    user_agent: ua
  };

  // 1. Если пришли GPS-координаты — используем их (точно!)
  if (coords && coords.lat && coords.lon) {
    record.lat = coords.lat;
    record.lon = coords.lon;
    record.accuracy = coords.acc || 0;
    record.source = 'gps';

    const geo = await reverseGeocode(coords.lat, coords.lon);
    if (geo) {
      record.country      = geo.country;
      record.region       = geo.region;
      record.city         = geo.city;
      record.district     = geo.district;
      record.street       = geo.street;
      record.house        = geo.house;
      record.full_address = geo.full;
    }
  } else {
    // 2. Иначе — по IP (максимум город)
    const isLocal = ip === '127.0.0.1' || ip === '::1'
      || ip.startsWith('192.168.') || ip.startsWith('10.');
    if (ip && !isLocal) {
      try {
        const r = await fetch(`http://ip-api.com/json/${ip}?fields=status,city,regionName,country,lat,lon`);
        const data = await r.json();
        if (data.status === 'success') {
          record.city    = data.city || 'Unknown';
          record.region  = data.regionName || '-';
          record.country = data.country || '-';
          record.lat     = data.lat || 0;
          record.lon     = data.lon || 0;
        }
      } catch (e) {
        console.error('ip geo error', e.message);
      }
    }
  }

  db.prepare(`
    INSERT INTO visits
      (ip, city, region, country, district, street, house, full_address,
       lat, lon, accuracy, source, user_agent, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).run(
    record.ip, record.city, record.region, record.country,
    record.district, record.street, record.house, record.full_address,
    record.lat, record.lon, record.accuracy, record.source,
    record.user_agent, new Date().toISOString()
  );

  res.json({ ok: true, record });
});

app.get('/api/visits', requireAuth, (req, res) => {
  const rows = db.prepare('SELECT * FROM visits ORDER BY id DESC LIMIT 200').all();
  res.json(rows);
});

app.get('/admin', requireAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'public/admin.html'));
});

app.get('/healthz', (req, res) => res.send('ok'));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Сервер слушает порт ${PORT}`));