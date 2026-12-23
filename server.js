const express = require('express');
const Database = require('better-sqlite3');
const path = require('path');

const app = express();

// Render работает за прокси — важно для правильного IP
app.set('trust proxy', true);

const db = new Database('visitors.db');

db.exec(`
  CREATE TABLE IF NOT EXISTS visits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ip TEXT,
    city TEXT,
    region TEXT,
    country TEXT,
    lat REAL,
    lon REAL,
    user_agent TEXT,
    created_at TEXT
  )
`);

app.use(express.json());
app.use(express.static('public'));

// Пароль админки (задаётся в Render → Environment)
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASS = process.env.ADMIN_PASS || 'admin123';

// --- Хелперы ---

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

// --- API ---

app.post('/api/visit', async (req, res) => {
  const ip = getIP(req);
  const ua = req.headers['user-agent'] || '';

  let geo = { city: 'Unknown', region: '-', country: '-', lat: 0, lon: 0 };

  const isLocal = ip === '127.0.0.1' || ip === '::1' || ip.startsWith('192.168.') || ip.startsWith('10.');
  if (ip && !isLocal) {
    try {
      const r = await fetch(`http://ip-api.com/json/${ip}?fields=status,city,regionName,country,lat,lon`);
      const data = await r.json();
      if (data.status === 'success') {
        geo = {
          city: data.city || 'Unknown',
          region: data.regionName || '-',
          country: data.country || '-',
          lat: data.lat || 0,
          lon: data.lon || 0
        };
      }
    } catch (e) {
      console.error('geo error', e.message);
    }
  }

  db.prepare(`
    INSERT INTO visits (ip, city, region, country, lat, lon, user_agent, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(ip, geo.city, geo.region, geo.country, geo.lat, geo.lon, ua, new Date().toISOString());

  res.json({ ok: true, geo });
});

app.get('/api/visits', requireAuth, (req, res) => {
  const rows = db.prepare('SELECT * FROM visits ORDER BY id DESC LIMIT 200').all();
  res.json(rows);
});

// --- Страницы ---

app.get('/admin', requireAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'public/admin.html'));
});

// Healthcheck для Render
app.get('/healthz', (req, res) => res.send('ok'));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Сервер слушает порт ${PORT}`));