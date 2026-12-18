const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 10000;
const HOME_DIR = path.join(__dirname, 'home');
const HTML_FILE = path.join(HOME_DIR, 'index.html');
const VERSION_FILE = path.join(HOME_DIR, 'version.json');

app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

app.get('/', (req, res) => {
  res.json({
    name: 'Nova Home UI Server',
    status: 'online',
    updateEndpoint: '/api/home/version',
    homePage: '/home/index.html'
  });
});

app.get('/health', (req, res) => {
  res.json({ ok: true, service: 'nova-home', time: new Date().toISOString() });
});

app.get('/api/home/version', (req, res) => {
  try {
    const html = fs.readFileSync(HTML_FILE);
    const versionData = JSON.parse(fs.readFileSync(VERSION_FILE, 'utf8'));
    const version = String(versionData.version || '');
    if (!/^\d+(\.\d+){0,3}$/.test(version)) {
      return res.status(500).json({ error: 'Invalid home UI version' });
    }
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.json({
      version,
      htmlUrl: '/home/index.html',
      sha256: crypto.createHash('sha256').update(html).digest('hex'),
      bytes: html.length
    });
  } catch (error) {
    console.error('Unable to create UI manifest:', error.message);
    res.status(500).json({ error: 'Home UI manifest unavailable' });
  }
});

app.use('/home', express.static(HOME_DIR, {
  index: false,
  etag: false,
  lastModified: false,
  setHeaders: (res, filePath) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    if (filePath.endsWith('.html')) res.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (filePath.endsWith('.json')) res.setHeader('Content-Type', 'application/json; charset=utf-8');
  }
}));

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Nova Home UI server listening on ${PORT}`);
});
