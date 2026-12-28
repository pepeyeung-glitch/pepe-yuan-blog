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

// =========================================================================
// REVERSIBLE ALLOWLIST SITE LOCK (protects non-portfolio pages while maintaining)
// Quick full unlock: set Railway env SITE_LOCK=off (or set DEFAULT_SITE_LOCK = false)
// Resume-only unlock: set Railway env UNLOCK_PEPE_RESUME=on (or DEFAULT_UNLOCK_PEPE_RESUME = true)
// =========================================================================
const DEFAULT_SITE_LOCK = true;
const DEFAULT_UNLOCK_PEPE_RESUME = false;
const SITE_LOCK_SALT = 'd37b4ec95dfbbdfacadefceb8a4d7144';
const SITE_LOCK_HASH = '6ed7d75388dfeacd0be712288355a6ba06802be9685d8b88325efc55768247c5';
const SITE_LOCK_SCRYPT_OPTS = { N: 16384, r: 8, p: 1 };
const siteLockFailMap = new Map();
const SITE_LOCK_WINDOW_MS = 15 * 60 * 1000;
const SITE_LOCK_MAX_FAILS = 20;

function isSiteLockEnabled() {
  const v = (process.env.SITE_LOCK || '').trim().toLowerCase();
  if (v === 'off' || v === 'false' || v === '0') return false;
  if (v === 'on' || v === 'true' || v === '1') return true;
  return DEFAULT_SITE_LOCK;
}

function isResumeUnlocked() {
  const v = (process.env.UNLOCK_PEPE_RESUME || '').trim().toLowerCase();
  if (v === 'on' || v === 'true' || v === '1') return true;
  if (v === 'off' || v === 'false' || v === '0') return false;
  return DEFAULT_UNLOCK_PEPE_RESUME;
}

function verifySiteLockPassword(input) {
  if (typeof input !== 'string' || !input) return false;
  const candidate = input.trim();
  if (!candidate) return false;
  const envOverride = (process.env.SITE_LOCK_PASSWORD || '').trim();
  if (envOverride) {
    const a = crypto.createHash('sha256').update(candidate).digest();
    const b = crypto.createHash('sha256').update(envOverride).digest();
    return crypto.timingSafeEqual(a, b);
  }
  const derived = crypto.scryptSync(candidate, SITE_LOCK_SALT, 32, SITE_LOCK_SCRYPT_OPTS);
  const expected = Buffer.from(SITE_LOCK_HASH, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function checkSiteLockRateLimit(ip, now) {
  if (siteLockFailMap.size > 500) {
    for (const [k, v] of siteLockFailMap.entries()) {
      if (now - v.start > SITE_LOCK_WINDOW_MS) siteLockFailMap.delete(k);
    }
  }
  const rec = siteLockFailMap.get(ip);
  if (!rec || now - rec.start > SITE_LOCK_WINDOW_MS) return false;
  return rec.count >= SITE_LOCK_MAX_FAILS;
}

function recordSiteLockFail(ip, now) {
  const rec = siteLockFailMap.get(ip);
  if (!rec || now - rec.start > SITE_LOCK_WINDOW_MS) {
    siteLockFailMap.set(ip, { count: 1, start: now });
  } else {
    rec.count += 1;
  }
}

function normalizeSitePath(rawPath) {
  let decoded = rawPath || '/';
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    return '/';
  }
  const collapsed = decoded.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  const normPath = path.posix.normalize(collapsed);
  return normPath.startsWith('/') ? normPath : '/' + normPath;
}

function sanitizeNextPath(rawNext) {
  if (typeof rawNext !== 'string') return '/';
  const s = rawNext.trim();
  if (!s.startsWith('/') || s.startsWith('//') || s.includes('\\')) return '/';
  const low = s.toLowerCase();
  if (low.startsWith('/unlock') || low.startsWith('/lock')) return '/';
  return s;
}

function escapeHtmlAttr(str) {
  return String(str || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function isSiteLockBypassPath(method, rawPath) {
  const p = normalizeSitePath(rawPath);
  const low = p.toLowerCase();
  // Always allowed public portfolio hub, cases & download API
  if (low === '/pepe/projects' || low.startsWith('/pepe/projects/')) return true;
  if (low === '/pepe/ai-archive' || low.startsWith('/pepe/ai-archive/')) return true;
  if (low === '/pepe/org-chart' || low.startsWith('/pepe/org-chart/')) return true;
  if (method === 'POST' && low === '/api/pepe/ai-archive/download') return true;
  if (low === '/robots.txt') return true;
  // Admin & auth routes retain their own authentication
  if (low === '/admin' || low.startsWith('/admin/') || low === '/auth' || low.startsWith('/auth/')) return true;
  // Optional resume-only unlock switch
  if (isResumeUnlocked()) {
    if (low === '/pepe' || low === '/pepe/' || low === '/pepe/index.html' || low.startsWith('/pepe/assets/')) {
      return true;
    }
  }
  return false;
}

function renderSiteLockHtml(errMsg, nextPath) {
  const safeNext = escapeHtmlAttr(sanitizeNextPath(nextPath));
  const errHtml = errMsg
    ? `<div class="err" role="alert">${escapeHtmlAttr(errMsg)}</div>`
    : '';
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="robots" content="noindex, nofollow">
<title>Pepe Yeung · 站点升级维护中</title>
<style>
  :root { --cream:#EFE9D9; --cream2:#E4DCC4; --ink:#0F0F0F; --green:#1F8A4C; --green-dark:#136636; --yellow:#F5C518; }
  * { box-sizing:border-box; margin:0; padding:0; }
  html, body { min-height:100%; background:var(--cream); color:var(--ink); font-family:"Microsoft YaHei","PingFang SC","Noto Sans SC",system-ui,sans-serif; }
  body { display:flex; align-items:center; justify-content:center; padding:24px; }
  .card { width:100%; max-width:560px; background:#FFFFFF; border:4px solid var(--ink); box-shadow:14px 14px 0 var(--green), 14px 14px 0 4px var(--ink); overflow:hidden; }
  .head { background:var(--ink); color:var(--yellow); padding:18px 26px; font-family:Consolas,"Microsoft YaHei",monospace; font-size:13px; font-weight:700; letter-spacing:0.08em; display:flex; justify-content:space-between; align-items:center; }
  .body { padding:30px 28px 26px 28px; }
  h1 { font-size:28px; font-weight:900; line-height:1.25; margin-bottom:12px; }
  p { font-size:15px; line-height:1.7; color:#2A2A2A; margin-bottom:22px; }
  .cta { display:inline-flex; align-items:center; justify-content:center; gap:8px; width:100%; padding:14px 20px; background:var(--green); color:var(--cream); text-decoration:none; font-size:16px; font-weight:900; border:3px solid var(--ink); box-shadow:5px 5px 0 var(--ink); transition:transform 0.14s ease, box-shadow 0.14s ease; }
  .cta:hover { background:var(--green-dark); transform:translate(-2px,-2px); box-shadow:7px 7px 0 var(--ink); }
  .divider { border-top:2px dashed rgba(15,15,15,0.22); margin:26px 0 18px 0; }
  .unlock-label { font-size:12.5px; font-weight:700; color:#475569; margin-bottom:9px; letter-spacing:0.02em; }
  .row { display:flex; gap:10px; }
  input[type="password"] { flex:1; min-width:0; border:2.5px solid var(--ink); padding:10px 12px; font-size:14px; font-family:Consolas,"Microsoft YaHei",monospace; background:var(--cream); color:var(--ink); outline:none; }
  input[type="password"]:focus { background:#FFFFFF; box-shadow:3px 3px 0 var(--green); }
  button { border:2.5px solid var(--ink); background:var(--ink); color:var(--cream); padding:10px 18px; font-size:14px; font-weight:900; cursor:pointer; white-space:nowrap; }
  button:hover { background:#2A2A2A; }
  .err { margin-top:10px; font-size:13px; font-weight:700; color:#B91C1C; }
  .foot { padding:11px 28px; background:var(--cream2); border-top:2px solid var(--ink); font-size:12px; color:#475569; display:flex; justify-content:space-between; }
  @media (max-width:480px) { .row { flex-direction:column; } h1 { font-size:24px; } }
</style>
</head>
<body>
  <main class="card">
    <div class="head">
      <span>PEPE YEUNG · PERSONAL SITE</span>
      <span>MAINTENANCE</span>
    </div>
    <div class="body">
      <h1>站点升级维护中</h1>
      <p>当前个人主页与部分栏目正在整理更新，暂不对外开放访问。欢迎先浏览已公开发布的 AI 实战作品集。</p>
      <a class="cta" href="/pepe/projects/">浏览已公开的 HR 自动化与 AI 作品集 <span>→</span></a>
      <div class="divider"></div>
      <div class="unlock-label">站长 / 受邀访客临时解锁</div>
      <form method="POST" action="/unlock" autocomplete="off">
        <input type="hidden" name="next" value="${safeNext}">
        <div class="row">
          <input type="password" name="password" placeholder="请输入访问密码" required>
          <button type="submit">解锁进入</button>
        </div>
        ${errHtml}
      </form>
    </div>
    <div class="foot">
      <span>Pepe Yeung</span>
      <span>HR Automation &amp; AI</span>
    </div>
  </main>
</body>
</html>`;
}

app.get('/unlock', (req, res) => {
  res.set('X-Robots-Tag', 'noindex, nofollow');
  res.set('Cache-Control', 'no-store');
  const nextPath = sanitizeNextPath(req.query.next || '/');
  if (req.session && req.session.siteUnlocked) {
    return res.redirect(nextPath);
  }
  return res.status(200).type('html').send(renderSiteLockHtml('', nextPath));
});

app.post('/unlock', (req, res) => {
  res.set('X-Robots-Tag', 'noindex, nofollow');
  res.set('Cache-Control', 'no-store');
  const ip = req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
  const now = Date.now();
  const nextPath = sanitizeNextPath((req.body && req.body.next) || req.query.next || '/');
  const wantsJson = req.is('application/json') && (req.get('accept') || '').includes('application/json');

  if (checkSiteLockRateLimit(ip, now)) {
    if (wantsJson) return res.status(429).json({ error: 'Too many failed attempts. Try again later.' });
    return res.status(429).type('html').send(renderSiteLockHtml('尝试次数过多，请 15 分钟后再试。', nextPath));
  }
  const password = req.body && typeof req.body.password === 'string' ? req.body.password : '';
  if (!verifySiteLockPassword(password)) {
    recordSiteLockFail(ip, now);
    if (wantsJson) return res.status(403).json({ error: 'Invalid password' });
    return res.status(403).type('html').send(renderSiteLockHtml('访问密码不正确，请核对后重试。', nextPath));
  }
  siteLockFailMap.delete(ip);
  req.session.siteUnlocked = true;
  req.session.save((err) => {
    if (err) {
      console.error('Failed to persist siteUnlocked session:', err.message);
      if (wantsJson) return res.status(500).json({ error: 'Session save failed' });
      return res.status(500).type('html').send(renderSiteLockHtml('会话保存失败，请稍后重试。', nextPath));
    }
    if (wantsJson) return res.json({ ok: true, redirect: nextPath });
    return res.redirect(302, nextPath);
  });
});

app.all('/lock', (req, res) => {
  res.set('X-Robots-Tag', 'noindex, nofollow');
  res.set('Cache-Control', 'no-store');
  if (req.session) {
    delete req.session.siteUnlocked;
    return req.session.save(() => res.redirect(302, '/'));
  }
  return res.redirect(302, '/');
});

app.use((req, res, next) => {
  if (!isSiteLockEnabled()) return next();
  if (req.session && req.session.siteUnlocked) return next();
  if (isSiteLockBypassPath(req.method, req.path)) return next();

  res.set('X-Robots-Tag', 'noindex, nofollow');
  res.set('Cache-Control', 'no-store');

  const p = normalizeSitePath(req.path).toLowerCase();
  const isApi = p === '/api' || p.startsWith('/api/');
  const isUploads = p === '/uploads' || p.startsWith('/uploads/');
  const isPublicNonHtml = p.startsWith('/public/') && !p.endsWith('.html') && !p.endsWith('/');
  if (isApi || isUploads || isPublicNonHtml) {
    return res.status(403).json({ error: 'Site is currently under maintenance' });
  }
  return res.status(200).type('html').send(renderSiteLockHtml('', req.originalUrl || '/'));
});


// Static files (local uploads for dev; Supabase Storage used in production via URLs)
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));
// Keep private portfolio routes out of search engine indexes
app.use([
  '/pepe/projects', '/public/pepe/projects',
  '/pepe/ai-archive', '/public/pepe/ai-archive',
  '/pepe/org-chart', '/public/pepe/org-chart',
], (req, res, next) => {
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
