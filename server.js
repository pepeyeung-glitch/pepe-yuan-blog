require('dotenv').config();
const express = require('express');
const session = require('express-session');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const config = require('./config/default');
const { getPool } = require('./config/database');

// Use connect-pg-simple for session storage (works with Supabase PostgreSQL)
const pgSession = require('connect-pg-simple')(session);
const sessionConfig = {
  store: new pgSession({
    pool: getPool(),
    tableName: 'session',
    createTableIfMissing: false,
  }),
  secret: config.session.secret,
  resave: false,
  saveUninitialized: false,
  cookie: { 
    maxAge: 86400000,
    secure: process.env.NODE_ENV === 'production',
    httpOnly: true,
  },
};

const apiRoutes = require('./routes/api');
const authRoutes = require('./routes/auth');
const adminApiRoutes = require('./routes/admin-api');
const authMiddleware = require('./middleware/auth');

const app = express();

// Trust proxy for Railway/Render deployments
if (process.env.NODE_ENV === 'production') {
  app.set('trust proxy', 1);
}

// Redirect pepeyuan.com to www.pepeyuan.com
app.use((req, res, next) => {
  const host = req.get('host');
  if (host === 'pepeyuan.com') {
    return res.redirect(301, `https://www.pepeyuan.com${req.originalUrl}`);
  }
  next();
});

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(session(sessionConfig));

// Static files (local uploads for dev; Supabase Storage used in production via URLs)
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));
// Keep private portfolio route out of search engine indexes
app.use(['/pepe/ai-archive', '/public/pepe/ai-archive'], (req, res, next) => {
  res.set('X-Robots-Tag', 'noindex, nofollow');
  next();
});

app.get('/robots.txt', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'robots.txt'));
});

app.use('/public', express.static(path.join(__dirname, 'public')));
app.use('/pepe', express.static(path.join(__dirname, 'public', 'pepe')));

// Public API
// Encrypted Skill package download (AES-256-GCM; no plaintext secret in repo)
const aiArchiveFailMap = new Map();
const AI_ARCHIVE_WINDOW_MS = 15 * 60 * 1000;
const AI_ARCHIVE_MAX_FAILS = 20;
const AI_ARCHIVE_ENC_PATH = path.join(__dirname, 'private_assets', 'hr-archive-ai-assistant.zip.enc');
const AI_ARCHIVE_MAGIC = Buffer.from('PAE1', 'ascii');
const AI_ARCHIVE_SCRYPT_OPTS = { N: 16384, r: 8, p: 1 };

function decryptAiArchiveBuffer(blob, password) {
  if (blob.length < 48 || !blob.subarray(0, 4).equals(AI_ARCHIVE_MAGIC)) {
    throw new Error('Invalid archive header');
  }
  const salt = blob.subarray(4, 20);
  const iv = blob.subarray(20, 32);
  const authTag = blob.subarray(32, 48);
  const ciphertext = blob.subarray(48);
  const key = crypto.scryptSync(password, salt, 32, AI_ARCHIVE_SCRYPT_OPTS);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function checkAiArchiveRateLimit(ip, now) {
  if (aiArchiveFailMap.size > 500) {
    for (const [k, v] of aiArchiveFailMap.entries()) {
      if (now - v.start > AI_ARCHIVE_WINDOW_MS) aiArchiveFailMap.delete(k);
    }
  }
  const rec = aiArchiveFailMap.get(ip);
  if (!rec || now - rec.start > AI_ARCHIVE_WINDOW_MS) return false;
  return rec.count >= AI_ARCHIVE_MAX_FAILS;
}

function recordAiArchiveFail(ip, now) {
  const rec = aiArchiveFailMap.get(ip);
  if (!rec || now - rec.start > AI_ARCHIVE_WINDOW_MS) {
    aiArchiveFailMap.set(ip, { count: 1, start: now });
  } else {
    rec.count += 1;
  }
}

app.post('/api/pepe/ai-archive/download', (req, res) => {
  res.set('X-Robots-Tag', 'noindex, nofollow');
  res.set('Cache-Control', 'no-store');
  const ip = req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
  const now = Date.now();
  if (checkAiArchiveRateLimit(ip, now)) {
    return res.status(429).json({ error: 'Too many failed attempts. Please try again later.' });
  }
  const password = req.body && typeof req.body.password === 'string' ? req.body.password.trim() : '';
  if (!password) {
    recordAiArchiveFail(ip, now);
    return res.status(403).json({ error: 'Invalid password' });
  }
  let encBlob;
  try {
    encBlob = fs.readFileSync(AI_ARCHIVE_ENC_PATH);
  } catch (err) {
    console.error('Missing encrypted skill archive:', err.message);
    return res.status(503).json({ error: 'Archive unavailable' });
  }
  try {
    const zipBuffer = decryptAiArchiveBuffer(encBlob, password);
    aiArchiveFailMap.delete(ip);
    res.set('Content-Type', 'application/zip');
    res.set('Content-Disposition', 'attachment; filename="hr-archive-ai-assistant-v2.0.zip"');
    return res.send(zipBuffer);
  } catch {
    recordAiArchiveFail(ip, now);
    return res.status(403).json({ error: 'Invalid password' });
  }
});

app.use('/api', apiRoutes);

// Auth
app.use('/auth', authRoutes);

// Admin login page (public)
app.get('/admin/login', (req, res) => {
  res.sendFile(path.join(__dirname, 'admin', 'login.html'));
});
app.get('/admin/css/:file', (req, res) => {
  res.sendFile(path.join(__dirname, 'admin', 'css', req.params.file));
});
app.get('/admin/js/:file', (req, res) => {
  res.sendFile(path.join(__dirname, 'admin', 'js', req.params.file));
});

// Admin API (protected)
app.use('/admin/api', authMiddleware, adminApiRoutes);

// Admin pages (protected)
app.get('/admin', authMiddleware, (req, res) => {
  res.sendFile(path.join(__dirname, 'admin', 'index.html'));
});
app.get('/admin/:page.html', authMiddleware, (req, res) => {
  const filePath = path.join(__dirname, 'admin', `${req.params.page}.html`);
  res.sendFile(filePath, (err) => {
    if (err) res.status(404).send('Page not found');
  });
});

// Frontend pages
app.get('/pepe', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'pepe', 'index.html'));
});

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});
app.get('/:page.html', (req, res) => {
  const allowed = ['about', 'timeline', 'entry'];
  if (allowed.includes(req.params.page)) {
    res.sendFile(path.join(__dirname, 'public', `${req.params.page}.html`));
  } else {
    res.status(404).send('Page not found');
  }
});

const PORT = process.env.PORT || config.port;

app.listen(PORT, () => {
  console.log(`Our Story is running at http://localhost:${PORT}`);
});
