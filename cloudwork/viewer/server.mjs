#!/usr/bin/env node
/**
 * Work Cloud Report & File Viewer Hub (/view/)
 * Zero-dependency Node.js 22 HTTP service:
 * - Unified auth (Bearer token for API, signed HttpOnly cookie for browser)
 * - Publish API: single file OR tar.gz directory bundle
 * - Byte-Range (206 Partial Content) media streaming for audio/video/pdf
 * - Built-in responsive dashboard & viewer for HTML, Markdown, CSV/TSV, Code/Text, Images, PDF, Audio, Video
 * - Automatic age + total-size retention cleanup
 */

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const PORT = Number(process.env.PORT || 18085);
const HOST = process.env.HOST || '127.0.0.1';
const TOKEN = (process.env.VIEWER_TOKEN || '').trim();
if (!TOKEN) {
  console.error('[hapi-viewer] VIEWER_TOKEN environment variable is required.');
  process.exit(1);
}
const DATA_DIR = path.resolve(process.env.DATA_DIR || './data');
const PUBLIC_BASE = (process.env.PUBLIC_BASE_URL || `http://127.0.0.1:${PORT}/view`).replace(/\/+$/, '');
const PORTAL_URL = (process.env.PORTAL_URL || '/').trim();
const HAPI_CHAT_URL = (process.env.HAPI_CHAT_URL || '/').trim();
const MAX_UPLOAD_BYTES = Number(process.env.MAX_UPLOAD_BYTES || 300 * 1024 * 1024); // 300 MB per upload
const MAX_TOTAL_BYTES = Number(process.env.MAX_TOTAL_BYTES || 5 * 1024 * 1024 * 1024); // 5 GB total
const MAX_AGE_DAYS = Number(process.env.MAX_AGE_DAYS || 30);
const COOKIE_NAME = 'hapi_viewer_auth';

fs.mkdirSync(DATA_DIR, { recursive: true });

const COOKIE_SECRET = crypto.createHash('sha256').update(`hapi-viewer-v1:${TOKEN}`).digest();

function signCookie(expSec) {
  const payload = `v1.${expSec}`;
  const sig = crypto.createHmac('sha256', COOKIE_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyCookie(val) {
  if (!val || typeof val !== 'string') return false;
  const parts = val.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return false;
  const expSec = Number(parts[1]);
  if (!Number.isFinite(expSec) || expSec < Math.floor(Date.now() / 1000)) return false;
  const expected = crypto.createHmac('sha256', COOKIE_SECRET).update(`${parts[0]}.${parts[1]}`).digest('base64url');
  const a = Buffer.from(parts[2]);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    out[k] = decodeURIComponent(v);
  }
  return out;
}

function constantTimeTokenMatch(candidate) {
  if (typeof candidate !== 'string') return false;
  const a = Buffer.from(candidate);
  const b = Buffer.from(TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function isAuthorized(req) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ') && constantTimeTokenMatch(auth.slice(7).trim())) {
    return true;
  }
  const cookies = parseCookies(req.headers.cookie);
  return verifyCookie(cookies[COOKIE_NAME]);
}

const MIME_BY_EXT = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.mdx': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.tsv': 'text/tab-separated-values; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.pdf': 'application/pdf',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.m4v': 'video/mp4',
  '.py': 'text/plain; charset=utf-8',
  '.ts': 'text/plain; charset=utf-8',
  '.tsx': 'text/plain; charset=utf-8',
  '.sh': 'text/plain; charset=utf-8',
  '.c': 'text/plain; charset=utf-8',
  '.cpp': 'text/plain; charset=utf-8',
  '.rs': 'text/plain; charset=utf-8',
  '.go': 'text/plain; charset=utf-8',
  '.sql': 'text/plain; charset=utf-8',
  '.toml': 'text/plain; charset=utf-8',
  '.ini': 'text/plain; charset=utf-8',
  '.conf': 'text/plain; charset=utf-8',
};

function guessMime(filePath) {
  return MIME_BY_EXT[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatBytes(n) {
  if (!Number.isFinite(n) || n < 0) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function sanitizeId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{6,80}$/.test(id) ? id : null;
}

function sanitizeRelPath(p) {
  if (typeof p !== 'string') return null;
  let norm = p.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!norm || norm.includes('\0')) return null;
  const parts = [];
  for (const seg of norm.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') return null;
    parts.push(seg);
  }
  return parts.length ? parts.join('/') : null;
}

function generateId() {
  const now = new Date();
  const pad = (x) => String(x).padStart(2, '0');
  const ts = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const rnd = crypto.randomBytes(3).toString('hex');
  return `${ts}-${rnd}`;
}

async function listFilesRecursive(rootDir, baseRel = '') {
  const out = [];
  const entries = await fsp.readdir(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(rootDir, entry.name);
    const rel = baseRel ? `${baseRel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...(await listFilesRecursive(full, rel)));
    } else if (entry.isFile()) {
      const st = await fsp.stat(full);
      out.push({ path: rel, size: st.size, mime: guessMime(rel) });
    }
  }
  out.sort((a, b) => a.path.localeCompare(b.path));
  return out;
}

function pickDefaultEntry(files, requestedEntry) {
  if (requestedEntry) {
    const clean = sanitizeRelPath(requestedEntry);
    if (clean && files.some((f) => f.path === clean)) return clean;
  }
  const exactIndex = files.find((f) => f.path.toLowerCase() === 'index.html');
  if (exactIndex) return exactIndex.path;
  const nestedIndex = files.find((f) => path.basename(f.path).toLowerCase() === 'index.html');
  if (nestedIndex) return nestedIndex.path;
  const firstHtml = files.find((f) => /\.html?$/i.test(f.path));
  if (firstHtml) return firstHtml.path;
  const readme = files.find((f) => /^readme\.md$/i.test(path.basename(f.path)));
  if (readme) return readme.path;
  const firstMd = files.find((f) => /\.mdx?$/i.test(f.path));
  if (firstMd) return firstMd.path;
  return files[0]?.path || '';
}

async function readItemMeta(id) {
  const safeId = sanitizeId(id);
  if (!safeId) return null;
  const metaPath = path.join(DATA_DIR, safeId, '_meta.json');
  try {
    const raw = await fsp.readFile(metaPath, 'utf-8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function listAllItems() {
  const entries = await fsp.readdir(DATA_DIR, { withFileTypes: true }).catch(() => []);
  const items = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const meta = await readItemMeta(e.name);
    if (meta) items.push(meta);
  }
  items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return items;
}

async function runRetentionCleanup() {
  try {
    const items = await listAllItems();
    const cutoff = Date.now() - MAX_AGE_DAYS * 86400 * 1000;
    const kept = [];
    for (const item of items) {
      if ((item.createdAt || 0) < cutoff) {
        await fsp.rm(path.join(DATA_DIR, item.id), { recursive: true, force: true });
      } else {
        kept.push(item);
      }
    }
    let total = kept.reduce((acc, it) => acc + (it.totalBytes || 0), 0);
    // Evict oldest first while over MAX_TOTAL_BYTES
    while (total > MAX_TOTAL_BYTES && kept.length > 1) {
      const oldest = kept.pop();
      if (!oldest) break;
      await fsp.rm(path.join(DATA_DIR, oldest.id), { recursive: true, force: true });
      total -= oldest.totalBytes || 0;
    }
  } catch (err) {
    console.error('[viewer] retention cleanup error:', err);
  }
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendHtml(res, status, html, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(html);
}

async function readBodyToFile(req, destPath, maxBytes) {
  await fsp.mkdir(path.dirname(destPath), { recursive: true });
  return new Promise((resolve, reject) => {
    let total = 0;
    let settled = false;
    const ws = fs.createWriteStream(destPath);
    const fail = (err) => {
      if (settled) return;
      settled = true;
      ws.destroy();
      fs.unlink(destPath, () => {});
      reject(err);
    };
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        fail(Object.assign(new Error(`Upload exceeds limit (${formatBytes(maxBytes)})`), { statusCode: 413 }));
        req.resume();
        return;
      }
      if (!ws.write(chunk)) {
        req.pause();
        ws.once('drain', () => req.resume());
      }
    });
    req.on('error', fail);
    ws.on('error', fail);
    req.on('end', () => {
      if (settled) return;
      ws.end(() => {
        if (!settled) {
          settled = true;
          resolve(total);
        }
      });
    });
  });
}

async function readSmallBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > limit) {
        reject(new Error('Body too large'));
        req.resume();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    req.on('error', reject);
  });
}

async function streamFileWithRange(req, res, filePath, mimeType, downloadName = null) {
  let st;
  try {
    st = await fsp.stat(filePath);
    if (!st.isFile()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
  } catch {
    res.writeHead(404);
    res.end('Not found');
    return;
  }

  const size = st.size;
  const headers = {
    'Content-Type': mimeType,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, max-age=3600',
  };
  if (downloadName) {
    headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(downloadName)}`;
  }

  const rangeHeader = req.headers.range;
  if (rangeHeader && /^bytes=\d*-\d*$/i.test(rangeHeader)) {
    const [, startStr, endStr] = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader);
    let start = startStr === '' ? size - Number(endStr) : Number(startStr);
    let end = endStr === '' ? size - 1 : Number(endStr);
    if (startStr === '' && endStr === '') {
      start = 0;
      end = size - 1;
    }
    if (start < 0) start = 0;
    if (end >= size) end = size - 1;
    if (start > end || start >= size) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` });
      res.end();
      return;
    }
    headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    headers['Content-Length'] = end - start + 1;
    res.writeHead(206, headers);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    fs.createReadStream(filePath, { start, end }).pipe(res);
    return;
  }

  headers['Content-Length'] = size;
  res.writeHead(200, headers);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(filePath).pipe(res);
}

function renderLoginPage(nextUrl = '/view/', errorMsg = '') {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>登录 · 实验结果与文件中心</title>
  <style>
    :root { color-scheme: dark; --bg:#0b0f14; --card:#141a22; --border:#26303d; --accent:#4c9aff; --text:#e6edf3; --muted:#8b949e; --err:#f85149; }
    * { box-sizing: border-box; }
    body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center; padding:20px; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC",sans-serif; background:radial-gradient(circle at top,#131c2b 0%,var(--bg) 60%); color:var(--text); }
    .card { width:min(400px,100%); background:var(--card); border:1px solid var(--border); border-radius:14px; padding:26px; }
    h1 { margin:0 0 6px; font-size:20px; }
    p { margin:0 0 18px; font-size:13px; color:var(--muted); }
    input { width:100%; padding:10px 12px; border-radius:8px; border:1px solid var(--border); background:#0d1117; color:var(--text); font-size:14px; margin-bottom:12px; }
    input:focus { outline:none; border-color:var(--accent); }
    button { width:100%; padding:10px 14px; border:0; border-radius:8px; background:#1f6feb; color:#fff; font-size:14px; font-weight:600; cursor:pointer; }
    button:hover { background:#388bfd; }
    .err { color:var(--err); font-size:13px; margin-bottom:12px; }
    .back { display:inline-block; margin-top:14px; font-size:12px; color:var(--muted); text-decoration:none; }
    .back:hover { color:var(--accent); }
  </style>
</head>
<body>
  <form class="card" method="POST" action="/view/login">
    <h1>实验结果与文件中心</h1>
    <p>输入统一访问密码登录（一次登录保持 30 天）</p>
    ${errorMsg ? `<div class="err">${escapeHtml(errorMsg)}</div>` : ''}
    <input type="hidden" name="next" value="${escapeHtml(nextUrl)}" />
    <input type="password" name="password" placeholder="访问密码" autocomplete="current-password" autofocus required />
    <button type="submit">登录</button>
    <a class="back" href="${escapeHtml(PORTAL_URL)}">← 返回 CloudWork 门户</a>
  </form>
</body>
</html>`;
}

function renderIndexPage(items) {
  const totalBytes = items.reduce((a, b) => a + (b.totalBytes || 0), 0);
  const itemsJson = JSON.stringify(items).replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>实验结果与文件中心 · Work Cloud</title>
  <style>
    :root { color-scheme: dark; --bg:#0b0f14; --card:#141a22; --card-h:#19212c; --border:#26303d; --accent:#4c9aff; --text:#e6edf3; --muted:#8b949e; --danger:#f85149; --chip:#1c2533; }
    * { box-sizing: border-box; }
    body { margin:0; min-height:100vh; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC",sans-serif; background:var(--bg); color:var(--text); }
    .wrap { max-width:1100px; margin:0 auto; padding:20px 16px 48px; }
    header { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:12px; margin-bottom:20px; padding-bottom:16px; border-bottom:1px solid var(--border); }
    h1 { margin:0 0 4px; font-size:22px; }
    .sub { margin:0; font-size:13px; color:var(--muted); }
    .nav { display:flex; gap:8px; flex-wrap:wrap; }
    .btn { border:1px solid var(--border); background:var(--card); color:var(--text); border-radius:8px; padding:7px 12px; font-size:13px; text-decoration:none; cursor:pointer; display:inline-flex; align-items:center; gap:6px; }
    .btn:hover { border-color:var(--accent); background:var(--card-h); }
    .btn.danger { color:#ff7b72; }
    .btn.danger:hover { border-color:var(--danger); }
    .controls { display:flex; gap:10px; flex-wrap:wrap; margin-bottom:16px; }
    .search { flex:1; min-width:220px; padding:9px 12px; border-radius:8px; border:1px solid var(--border); background:#0d1117; color:var(--text); font-size:14px; }
    .search:focus { outline:none; border-color:var(--accent); }
    select { padding:9px 12px; border-radius:8px; border:1px solid var(--border); background:#0d1117; color:var(--text); font-size:13px; }
    .grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(310px,1fr)); gap:14px; }
    .card { background:var(--card); border:1px solid var(--border); border-radius:12px; padding:16px; display:flex; flex-direction:column; gap:10px; transition:border-color .15s,background .15s; }
    .card:hover { border-color:var(--accent); background:var(--card-h); }
    .card-top { display:flex; justify-content:space-between; align-items:flex-start; gap:8px; }
    .title { font-size:16px; font-weight:600; color:var(--text); text-decoration:none; word-break:break-word; }
    .title:hover { color:var(--accent); }
    .meta { font-size:12px; color:var(--muted); display:flex; flex-wrap:wrap; gap:8px; }
    .summary { font-size:13px; color:#c9d1d9; line-height:1.5; margin:0; display:-webkit-box; -webkit-line-clamp:3; -webkit-box-orient:vertical; overflow:hidden; }
    .chips { display:flex; flex-wrap:wrap; gap:6px; }
    .chip { font-size:11px; padding:2px 8px; border-radius:999px; background:var(--chip); color:#79c0ff; border:1px solid #2b3a50; }
    .chip.machine { color:#7ee787; border-color:#264631; background:#13261b; }
    .actions { display:flex; gap:8px; margin-top:auto; padding-top:8px; border-top:1px solid #1e2631; flex-wrap:wrap; }
    .empty { text-align:center; padding:56px 20px; color:var(--muted); border:1px dashed var(--border); border-radius:12px; }
    code { background:#161b22; padding:2px 6px; border-radius:5px; font-size:12px; color:#a5d6ff; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>实验结果与文件中心</h1>
        <p class="sub">共 ${items.length} 条记录 · 已用 ${formatBytes(totalBytes)} / ${formatBytes(MAX_TOTAL_BYTES)} · 保留 ${MAX_AGE_DAYS} 天</p>
      </div>
      <div class="nav">
        <a class="btn" href="${escapeHtml(PORTAL_URL)}">← 首页门户</a>
        <a class="btn" href="${escapeHtml(HAPI_CHAT_URL)}" target="_blank" rel="noopener">AI 对话 ↗</a>
      </div>
    </header>
    <div class="controls">
      <input class="search" id="q" placeholder="搜索标题、项目、标签、文件名..." />
      <select id="machine"><option value="">全部机器</option></select>
    </div>
    <div id="list"></div>
  </div>
  <script>
    const ITEMS = ${itemsJson};
    const qEl = document.getElementById('q');
    const mEl = document.getElementById('machine');
    const listEl = document.getElementById('list');
    const machines = [...new Set(ITEMS.map(x => x.machine).filter(Boolean))].sort();
    for (const m of machines) {
      const opt = document.createElement('option');
      opt.value = m; opt.textContent = m;
      mEl.appendChild(opt);
    }
    function esc(s){return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');}
    function fmtSize(n){if(n<1024)return n+' B';if(n<1048576)return (n/1024).toFixed(1)+' KB';return (n/1048576).toFixed(2)+' MB';}
    function fmtTime(ms){try{return new Date(ms).toLocaleString('zh-CN',{hour12:false});}catch{return '';}}
    function render() {
      const q = qEl.value.trim().toLowerCase();
      const mach = mEl.value;
      const filtered = ITEMS.filter(it => {
        if (mach && it.machine !== mach) return false;
        if (!q) return true;
        const hay = [it.title, it.project, it.machine, it.summary, ...(it.tags||[]), ...(it.files||[]).map(f=>f.path)].join(' ').toLowerCase();
        return hay.includes(q);
      });
      if (!filtered.length) {
        listEl.innerHTML = '<div class="empty">暂无已发布内容。<br><br>在终端或 Agent 中运行 <code>hapi-publish &lt;文件或目录&gt; --title "实验对比"</code> 即可发布到这里。</div>';
        return;
      }
      listEl.innerHTML = '<div class="grid">' + filtered.map(it => {
        const entry = it.entry || (it.files && it.files[0] && it.files[0].path) || '';
        const viewUrl = '/view/p/' + encodeURIComponent(it.id) + '/' + entry.split('/').map(encodeURIComponent).join('/');
        const rawUrl = '/view/raw/' + encodeURIComponent(it.id) + '/' + entry.split('/').map(encodeURIComponent).join('/');
        const isHtml = /\\.html?$/i.test(entry);
        return '<div class="card">'
          + '<div class="card-top"><a class="title" href="' + viewUrl + '">' + esc(it.title || it.id) + '</a></div>'
          + '<div class="chips">'
          + (it.machine ? '<span class="chip machine">' + esc(it.machine) + '</span>' : '')
          + (it.project ? '<span class="chip">' + esc(it.project) + '</span>' : '')
          + (it.tags||[]).map(t => '<span class="chip">#' + esc(t) + '</span>').join('')
          + '</div>'
          + (it.summary ? '<p class="summary">' + esc(it.summary) + '</p>' : '')
          + '<div class="meta"><span>' + fmtTime(it.createdAt) + '</span><span>' + (it.files||[]).length + ' 个文件</span><span>' + fmtSize(it.totalBytes||0) + '</span></div>'
          + '<div class="actions">'
          + '<a class="btn" href="' + viewUrl + '">打开预览</a>'
          + (isHtml ? '<a class="btn" href="' + rawUrl + '" target="_blank" rel="noopener">全屏直开 ↗</a>' : '')
          + '<button class="btn danger" data-del="' + esc(it.id) + '">删除</button>'
          + '</div></div>';
      }).join('') + '</div>';
      listEl.querySelectorAll('button[data-del]').forEach(btn => {
        btn.addEventListener('click', async () => {
          const id = btn.getAttribute('data-del');
          if (!confirm('确认删除这条归档？')) return;
          const r = await fetch('/view/api/items/' + encodeURIComponent(id), { method: 'DELETE' });
          if (r.ok) location.reload();
          else alert('删除失败: ' + r.status);
        });
      });
    }
    qEl.addEventListener('input', render);
    mEl.addEventListener('change', render);
    render();
  </script>
</body>
</html>`;
}

function renderViewerPage(meta, relPath) {
  const encodedRel = relPath.split('/').map(encodeURIComponent).join('/');
  const rawUrl = `/view/raw/${encodeURIComponent(meta.id)}/${encodedRel}`;
  const downloadUrl = `${rawUrl}?download=1`;
  const ext = path.extname(relPath).toLowerCase();
  const fileObj = (meta.files || []).find((f) => f.path === relPath);
  const filesJson = JSON.stringify(meta.files || []).replace(/</g, '\\u003c');
  const metaSafe = JSON.stringify({
    id: meta.id,
    title: meta.title || meta.id,
    machine: meta.machine || '',
    project: meta.project || '',
    relPath,
    ext,
    rawUrl,
    downloadUrl,
    size: fileObj?.size || 0,
  }).replace(/</g, '\\u003c');

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(meta.title || relPath)} · 实验结果预览</title>
  <style>
    :root { color-scheme: dark; --bg:#0b0f14; --bar:#111720; --card:#141a22; --border:#26303d; --accent:#4c9aff; --text:#e6edf3; --muted:#8b949e; }
    * { box-sizing: border-box; }
    html, body { margin:0; height:100%; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC",sans-serif; background:var(--bg); color:var(--text); }
    body { display:flex; flex-direction:column; }
    .bar { display:flex; align-items:center; justify-content:space-between; gap:10px; padding:10px 14px; background:var(--bar); border-bottom:1px solid var(--border); flex-wrap:wrap; flex-shrink:0; }
    .left { display:flex; align-items:center; gap:10px; min-width:0; flex:1; flex-wrap:wrap; }
    .right { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
    .btn { border:1px solid var(--border); background:var(--card); color:var(--text); border-radius:7px; padding:6px 10px; font-size:12px; text-decoration:none; cursor:pointer; display:inline-flex; align-items:center; gap:5px; }
    .btn:hover { border-color:var(--accent); }
    .btn.active { background:#1f6feb; border-color:#1f6feb; color:#fff; }
    .title { font-weight:600; font-size:14px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; max-width:340px; }
    .chip { font-size:11px; padding:2px 7px; border-radius:999px; background:#13261b; color:#7ee787; border:1px solid #264631; }
    select.file-sel { max-width:260px; padding:5px 8px; border-radius:7px; border:1px solid var(--border); background:#0d1117; color:var(--text); font-size:12px; }
    main { flex:1; min-height:0; overflow:auto; }
    .iframe-full { display:block; width:100%; height:100%; border:0; background:#fff; }
    .container { max-width:1040px; margin:0 auto; padding:20px 16px 48px; }
    .md-body { line-height:1.7; font-size:15px; color:#e6edf3; word-break:break-word; }
    .md-body h1,.md-body h2,.md-body h3 { border-bottom:1px solid var(--border); padding-bottom:6px; margin-top:24px; }
    .md-body pre { background:#0d1117; border:1px solid var(--border); border-radius:8px; padding:12px 14px; overflow-x:auto; font-size:13px; }
    .md-body code { background:#161b22; padding:2px 5px; border-radius:4px; font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:0.9em; }
    .md-body pre code { background:none; padding:0; }
    .md-body table { border-collapse:collapse; width:100%; margin:14px 0; font-size:13px; display:block; overflow-x:auto; }
    .md-body th,.md-body td { border:1px solid var(--border); padding:7px 10px; text-align:left; }
    .md-body th { background:#161b22; }
    .md-body blockquote { margin:12px 0; padding:6px 14px; border-left:3px solid var(--accent); background:#111720; color:#c9d1d9; }
    .md-body img { max-width:100%; border-radius:8px; border:1px solid var(--border); }
    .md-body a { color:var(--accent); }
    .code-box { background:#0d1117; border:1px solid var(--border); border-radius:10px; overflow:hidden; }
    .code-box pre { margin:0; padding:14px; overflow:auto; font-size:13px; line-height:1.55; font-family:ui-monospace,SFMono-Regular,Menlo,monospace; }
    .code-box pre.wrap { white-space:pre-wrap; word-break:break-word; }
    .media-box { display:flex; flex-direction:column; align-items:center; gap:14px; padding:24px 12px; }
    .media-box img { max-width:100%; max-height:80vh; border-radius:8px; border:1px solid var(--border); background:#0d1117; }
    .media-box video { max-width:100%; max-height:78vh; border-radius:8px; background:#000; }
    .media-box audio { width:min(720px,100%); }
    .csv-wrap { overflow:auto; border:1px solid var(--border); border-radius:10px; background:#0d1117; }
    .csv-wrap table { border-collapse:collapse; width:100%; font-size:13px; }
    .csv-wrap th,.csv-wrap td { border:1px solid #21262d; padding:6px 10px; text-align:left; white-space:nowrap; }
    .csv-wrap th { background:#161b22; position:sticky; top:0; cursor:pointer; }
    .csv-wrap tr:nth-child(even) td { background:#10151d; }
  </style>
</head>
<body>
  <div class="bar">
    <div class="left">
      <a class="btn" href="/view/">← 列表</a>
      <span class="title" title="${escapeHtml(meta.title || meta.id)}">${escapeHtml(meta.title || meta.id)}</span>
      ${meta.machine ? `<span class="chip">${escapeHtml(meta.machine)}</span>` : ''}
      <select class="file-sel" id="file-sel" aria-label="切换文件"></select>
    </div>
    <div class="right" id="actions">
      <a class="btn" href="${rawUrl}" target="_blank" rel="noopener">新窗口直开 ↗</a>
      <a class="btn" href="${downloadUrl}">下载</a>
    </div>
  </div>
  <main id="stage"></main>
  <script>
    const INFO = ${metaSafe};
    const FILES = ${filesJson};
    const sel = document.getElementById('file-sel');
    const stage = document.getElementById('stage');
    const actions = document.getElementById('actions');

    for (const f of FILES) {
      const opt = document.createElement('option');
      opt.value = f.path;
      opt.textContent = f.path;
      if (f.path === INFO.relPath) opt.selected = true;
      sel.appendChild(opt);
    }
    if (FILES.length <= 1) sel.style.display = 'none';
    sel.addEventListener('change', () => {
      const target = sel.value.split('/').map(encodeURIComponent).join('/');
      location.href = '/view/p/' + encodeURIComponent(INFO.id) + '/' + target;
    });

    function esc(s){return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');}
    function resolveRel(href) {
      if (!href || /^(https?:|mailto:|#|\\/)/i.test(href)) return href;
      const dir = INFO.relPath.includes('/') ? INFO.relPath.slice(0, INFO.relPath.lastIndexOf('/') + 1) : '';
      const joined = (dir + href).split('/').reduce((acc, seg) => {
        if (!seg || seg === '.') return acc;
        if (seg === '..') { acc.pop(); return acc; }
        acc.push(seg); return acc;
      }, []).map(encodeURIComponent).join('/');
      return '/view/raw/' + encodeURIComponent(INFO.id) + '/' + joined;
    }

    // Lightweight self-contained Markdown renderer (zero CDN dependency)
    function renderMd(md) {
      const lines = md.replace(/\\r\\n/g, '\\n').split('\\n');
      let html = '', i = 0;
      function inline(s) {
        s = esc(s);
        s = s.replace(/\\\`([^\\\`]+)\\\`/g, '<code>$1</code>');
        s = s.replace(/!\\[([^\\]]*)\\]\\(([^)]+)\\)/g, (_, alt, src) => {
          const u = resolveRel(src);
          if (/\\.(mp3|wav|ogg|m4a|flac)$/i.test(u)) return '<audio controls preload="metadata" src="' + esc(u) + '"></audio>';
          if (/\\.(mp4|webm|mov)$/i.test(u)) return '<video controls preload="metadata" src="' + esc(u) + '" style="max-width:100%"></video>';
          return '<img alt="' + alt + '" src="' + esc(u) + '" />';
        });
        s = s.replace(/\\[([^\\]]+)\\]\\(([^)]+)\\)/g, (_, txt, href) => {
          const u = resolveRel(href);
          return '<a href="' + esc(u) + '" target="_blank" rel="noopener">' + txt + '</a>';
        });
        s = s.replace(/\\*\\*([^*]+)\\*\\*/g, '<strong>$1</strong>');
        s = s.replace(/\\*([^*]+)\\*/g, '<em>$1</em>');
        return s;
      }
      while (i < lines.length) {
        const line = lines[i];
        if (/^\`\`\`/.test(line)) {
          let code = []; i++;
          while (i < lines.length && !/^\`\`\`/.test(lines[i])) { code.push(lines[i]); i++; }
          i++;
          html += '<pre><code>' + esc(code.join('\\n')) + '</code></pre>';
          continue;
        }
        const hm = /^(#{1,6})\\s+(.*)$/.exec(line);
        if (hm) {
          const lvl = hm[1].length;
          html += '<h' + lvl + '>' + inline(hm[2]) + '</h' + lvl + '>';
          i++; continue;
        }
        if (/^>\\s?/.test(line)) {
          let bq = [];
          while (i < lines.length && /^>\\s?/.test(lines[i])) { bq.push(lines[i].replace(/^>\\s?/, '')); i++; }
          html += '<blockquote>' + bq.map(inline).join('<br>') + '</blockquote>';
          continue;
        }
        if (line.includes('|') && i + 1 < lines.length && /^\\s*\\|?[\\s:-]+\\|[\\s|:-]+$/.test(lines[i + 1])) {
          const parseRow = (r) => r.trim().replace(/^\\|/, '').replace(/\\|$/, '').split('|').map(c => c.trim());
          const headers = parseRow(line);
          i += 2;
          let rows = [];
          while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') { rows.push(parseRow(lines[i])); i++; }
          html += '<table><thead><tr>' + headers.map(h => '<th>' + inline(h) + '</th>').join('') + '</tr></thead><tbody>'
            + rows.map(r => '<tr>' + r.map(c => '<td>' + inline(c) + '</td>').join('') + '</tr>').join('') + '</tbody></table>';
          continue;
        }
        if (/^\\s*[-*+]\\s+/.test(line)) {
          let items = [];
          while (i < lines.length && /^\\s*[-*+]\\s+/.test(lines[i])) { items.push(lines[i].replace(/^\\s*[-*+]\\s+/, '')); i++; }
          html += '<ul>' + items.map(x => '<li>' + inline(x) + '</li>').join('') + '</ul>';
          continue;
        }
        if (/^\\s*\\d+\\.\\s+/.test(line)) {
          let items = [];
          while (i < lines.length && /^\\s*\\d+\\.\\s+/.test(lines[i])) { items.push(lines[i].replace(/^\\s*\\d+\\.\\s+/, '')); i++; }
          html += '<ol>' + items.map(x => '<li>' + inline(x) + '</li>').join('') + '</ol>';
          continue;
        }
        if (/^---+$/.test(line.trim())) { html += '<hr>'; i++; continue; }
        if (line.trim() === '') { i++; continue; }
        let para = [];
        while (i < lines.length && lines[i].trim() !== '' && !/^(#{1,6}\\s|\`\`\`|>|\\s*[-*+]\\s|\\s*\\d+\\.\\s)/.test(lines[i])) {
          para.push(lines[i]); i++;
        }
        html += '<p>' + para.map(inline).join('<br>') + '</p>';
      }
      return html;
    }

    function parseDelimited(text, delim) {
      const rows = []; let row = [], cell = '', inQ = false;
      for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (inQ) {
          if (ch === '"' && text[i+1] === '"') { cell += '"'; i++; }
          else if (ch === '"') inQ = false;
          else cell += ch;
        } else if (ch === '"') inQ = true;
        else if (ch === delim) { row.push(cell); cell = ''; }
        else if (ch === '\\n' || ch === '\\r') {
          if (ch === '\\r' && text[i+1] === '\\n') i++;
          row.push(cell); if (row.some(c => c !== '')) rows.push(row);
          row = []; cell = '';
        } else cell += ch;
      }
      if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
      return rows;
    }

    async function init() {
      const ext = INFO.ext;
      if (ext === '.html' || ext === '.htm' || ext === '.pdf') {
        stage.style.overflow = 'hidden';
        stage.innerHTML = '<iframe class="iframe-full" src="' + esc(INFO.rawUrl) + '"></iframe>';
        return;
      }
      if (['.png','.jpg','.jpeg','.webp','.gif','.svg','.bmp','.ico'].includes(ext)) {
        stage.innerHTML = '<div class="media-box"><img src="' + esc(INFO.rawUrl) + '" alt="' + esc(INFO.relPath) + '" /></div>';
        return;
      }
      if (['.mp3','.wav','.ogg','.opus','.m4a','.flac','.aac'].includes(ext)) {
        stage.innerHTML = '<div class="media-box"><div style="color:#8b949e;font-size:13px">' + esc(INFO.relPath) + '</div><audio controls preload="metadata" src="' + esc(INFO.rawUrl) + '"></audio></div>';
        return;
      }
      if (['.mp4','.webm','.mov','.m4v'].includes(ext)) {
        stage.innerHTML = '<div class="media-box"><video controls preload="metadata" src="' + esc(INFO.rawUrl) + '"></video></div>';
        return;
      }
      // Text / Markdown / CSV / JSON / Code
      const res = await fetch(INFO.rawUrl);
      const rawText = await res.text();
      if (ext === '.md' || ext === '.mdx') {
        let mode = 'preview';
        const btnToggle = document.createElement('button');
        btnToggle.className = 'btn';
        const draw = () => {
          btnToggle.textContent = mode === 'preview' ? '查看源码' : '渲染预览';
          if (mode === 'preview') {
            stage.innerHTML = '<div class="container"><div class="md-body">' + renderMd(rawText) + '</div></div>';
          } else {
            stage.innerHTML = '<div class="container"><div class="code-box"><pre class="wrap">' + esc(rawText) + '</pre></div></div>';
          }
        };
        btnToggle.onclick = () => { mode = mode === 'preview' ? 'source' : 'preview'; draw(); };
        actions.prepend(btnToggle);
        draw();
        return;
      }
      if (ext === '.csv' || ext === '.tsv') {
        let mode = 'table';
        const rows = parseDelimited(rawText, ext === '.tsv' ? '\\t' : ',');
        const btnToggle = document.createElement('button');
        btnToggle.className = 'btn';
        const draw = () => {
          btnToggle.textContent = mode === 'table' ? '原始文本' : '表格视图';
          if (mode === 'table' && rows.length) {
            const head = rows[0];
            const body = rows.slice(1);
            stage.innerHTML = '<div class="container"><div class="csv-wrap"><table><thead><tr>'
              + head.map(h => '<th>' + esc(h) + '</th>').join('') + '</tr></thead><tbody>'
              + body.map(r => '<tr>' + r.map(c => '<td>' + esc(c) + '</td>').join('') + '</tr>').join('')
              + '</tbody></table></div></div>';
          } else {
            stage.innerHTML = '<div class="container"><div class="code-box"><pre>' + esc(rawText) + '</pre></div></div>';
          }
        };
        btnToggle.onclick = () => { mode = mode === 'table' ? 'raw' : 'table'; draw(); };
        actions.prepend(btnToggle);
        draw();
        return;
      }
      let display = rawText;
      if (ext === '.json') {
        try { display = JSON.stringify(JSON.parse(rawText), null, 2); } catch {}
      }
      let wrap = true;
      const btnWrap = document.createElement('button');
      btnWrap.className = 'btn';
      const btnCopy = document.createElement('button');
      btnCopy.className = 'btn';
      btnCopy.textContent = '复制内容';
      btnCopy.onclick = async () => { await navigator.clipboard.writeText(rawText); btnCopy.textContent = '已复制'; setTimeout(() => btnCopy.textContent = '复制内容', 1200); };
      const draw = () => {
        btnWrap.textContent = wrap ? '取消换行' : '自动换行';
        stage.innerHTML = '<div class="container"><div class="code-box"><pre class="' + (wrap ? 'wrap' : '') + '">' + esc(display) + '</pre></div></div>';
      };
      btnWrap.onclick = () => { wrap = !wrap; draw(); };
      actions.prepend(btnCopy);
      actions.prepend(btnWrap);
      draw();
    }
    init().catch(err => {
      stage.innerHTML = '<div class="container" style="color:#f85149">加载失败: ' + esc(err.message || err) + '</div>';
    });
  </script>
</body>
</html>`;
}

async function handlePublish(req, res, urlObj) {
  if (!isAuthorized(req)) return sendJson(res, 401, { error: 'Unauthorized' });

  const format = (urlObj.searchParams.get('format') || 'file').toLowerCase();
  const title = (urlObj.searchParams.get('title') || '').trim().slice(0, 200);
  const machine = (urlObj.searchParams.get('machine') || '').trim().slice(0, 64);
  const project = (urlObj.searchParams.get('project') || '').trim().slice(0, 100);
  const summary = (urlObj.searchParams.get('summary') || '').trim().slice(0, 1000);
  const tagsRaw = (urlObj.searchParams.get('tags') || '').trim();
  const tags = tagsRaw ? tagsRaw.split(',').map((t) => t.trim()).filter(Boolean).slice(0, 12) : [];
  const requestedEntry = (urlObj.searchParams.get('entry') || '').trim();

  const id = generateId();
  const itemDir = path.join(DATA_DIR, id);
  const filesDir = path.join(itemDir, 'files');
  await fsp.mkdir(filesDir, { recursive: true });

  try {
    if (format === 'tar.gz' || format === 'tgz') {
      const tmpTar = path.join(itemDir, '_upload.tar.gz');
      await readBodyToFile(req, tmpTar, MAX_UPLOAD_BYTES);

      // Verify archive entries before extraction (reject absolute paths, .., symlinks/devices)
      const [{ stdout: verboseOut }, { stdout: namesOut }] = await Promise.all([
        execFileAsync('tar', ['-tzvf', tmpTar], { maxBuffer: 16 * 1024 * 1024 }),
        execFileAsync('tar', ['-tzf', tmpTar], { maxBuffer: 16 * 1024 * 1024 }),
      ]);
      for (const rawLine of verboseOut.split('\n')) {
        const line = rawLine.trim();
        if (!line) continue;
        const typeChar = line[0];
        if (typeChar !== '-' && typeChar !== 'd') {
          throw Object.assign(new Error(`Archive contains unsupported entry type: ${line}`), { statusCode: 400 });
        }
      }
      for (const rawName of namesOut.split('\n')) {
        const name = rawName.trim();
        if (!name) continue;
        if (name.startsWith('/') || name.split('/').includes('..')) {
          throw Object.assign(new Error(`Unsafe archive path: ${name}`), { statusCode: 400 });
        }
      }

      await execFileAsync('tar', ['-xzf', tmpTar, '-C', filesDir, '--no-same-owner', '--no-same-permissions']);
      await fsp.unlink(tmpTar).catch(() => {});
    } else {
      const filename = sanitizeRelPath(urlObj.searchParams.get('filename') || 'artifact.txt');
      if (!filename) {
        throw Object.assign(new Error('Invalid filename'), { statusCode: 400 });
      }
      const dest = path.join(filesDir, filename);
      await readBodyToFile(req, dest, MAX_UPLOAD_BYTES);
    }

    const files = await listFilesRecursive(filesDir);
    if (files.length === 0) {
      throw Object.assign(new Error('No files uploaded'), { statusCode: 400 });
    }
    const totalBytes = files.reduce((acc, f) => acc + f.size, 0);
    const entry = pickDefaultEntry(files, requestedEntry);
    const meta = {
      id,
      title: title || path.basename(entry) || id,
      machine,
      project,
      summary,
      tags,
      entry,
      files,
      totalBytes,
      createdAt: Date.now(),
    };
    await fsp.writeFile(path.join(itemDir, '_meta.json'), JSON.stringify(meta, null, 2));
    void runRetentionCleanup();

    const encodedEntry = entry.split('/').map(encodeURIComponent).join('/');
    return sendJson(res, 200, {
      ok: true,
      id,
      entry,
      totalBytes,
      fileCount: files.length,
      url: `${PUBLIC_BASE}/p/${encodeURIComponent(id)}/${encodedEntry}`,
      rawUrl: `${PUBLIC_BASE}/raw/${encodeURIComponent(id)}/${encodedEntry}`,
      indexUrl: `${PUBLIC_BASE}/`,
    });
  } catch (err) {
    await fsp.rm(itemDir, { recursive: true, force: true }).catch(() => {});
    const code = err?.statusCode || 500;
    return sendJson(res, code, { error: err?.message || String(err) });
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    let pathname = urlObj.pathname;
    // Accept both /view/... (direct) and /... (if reverse-proxied with strip)
    if (pathname === '/view') {
      res.writeHead(308, { Location: '/view/' });
      res.end();
      return;
    }
    const sub = pathname.startsWith('/view/') ? pathname.slice(5) : pathname;

    // Health check (unauthenticated)
    if (sub === '/health') {
      return sendJson(res, 200, { ok: true });
    }

    // Login routes
    if (sub === '/login' && req.method === 'GET') {
      const nextUrl = urlObj.searchParams.get('next') || '/view/';
      const safeNext = nextUrl.startsWith('/view') ? nextUrl : '/view/';
      return sendHtml(res, 200, renderLoginPage(safeNext));
    }
    if (sub === '/login' && req.method === 'POST') {
      const raw = await readSmallBody(req);
      const params = new URLSearchParams(raw);
      const pw = params.get('password') || '';
      const nextUrl = params.get('next') || '/view/';
      const safeNext = nextUrl.startsWith('/view') ? nextUrl : '/view/';
      if (!constantTimeTokenMatch(pw)) {
        return sendHtml(res, 401, renderLoginPage(safeNext, '密码错误'));
      }
      const expSec = Math.floor(Date.now() / 1000) + 30 * 86400;
      const cookieVal = signCookie(expSec);
      res.writeHead(302, {
        Location: safeNext,
        'Set-Cookie': `${COOKIE_NAME}=${encodeURIComponent(cookieVal)}; Path=/view; HttpOnly; SameSite=Lax; Max-Age=${30 * 86400}`,
      });
      res.end();
      return;
    }

    // API endpoints
    if (sub === '/api/publish' && req.method === 'POST') {
      return await handlePublish(req, res, urlObj);
    }
    if (sub === '/api/items' && req.method === 'GET') {
      if (!isAuthorized(req)) return sendJson(res, 401, { error: 'Unauthorized' });
      const items = await listAllItems();
      return sendJson(res, 200, { items });
    }
    const delMatch = /^\/api\/items\/([^/]+)$/.exec(sub);
    if (delMatch && req.method === 'DELETE') {
      if (!isAuthorized(req)) return sendJson(res, 401, { error: 'Unauthorized' });
      const id = sanitizeId(decodeURIComponent(delMatch[1]));
      if (!id) return sendJson(res, 400, { error: 'Invalid id' });
      await fsp.rm(path.join(DATA_DIR, id), { recursive: true, force: true });
      return sendJson(res, 200, { ok: true, id });
    }

    // Browser routes require auth
    if (!isAuthorized(req)) {
      const nextTarget = pathname + (urlObj.search || '');
      res.writeHead(302, { Location: `/view/login?next=${encodeURIComponent(nextTarget)}` });
      res.end();
      return;
    }

    // Dashboard index
    if ((sub === '/' || sub === '') && (req.method === 'GET' || req.method === 'HEAD')) {
      const items = await listAllItems();
      return sendHtml(res, 200, renderIndexPage(items));
    }

    // Raw file serving with Byte-Range support: /view/raw/<id>/<relPath...>
    const rawMatch = /^\/raw\/([^/]+)\/(.+)$/.exec(sub);
    if (rawMatch && (req.method === 'GET' || req.method === 'HEAD')) {
      const id = sanitizeId(decodeURIComponent(rawMatch[1]));
      const rel = sanitizeRelPath(decodeURIComponent(rawMatch[2]));
      if (!id || !rel) {
        res.writeHead(400); res.end('Invalid path'); return;
      }
      const filesRoot = path.join(DATA_DIR, id, 'files');
      const fullPath = path.resolve(filesRoot, rel);
      if (!fullPath.startsWith(filesRoot + path.sep)) {
        res.writeHead(403); res.end('Forbidden'); return;
      }
      const dl = urlObj.searchParams.get('download') === '1' ? path.basename(fullPath) : null;
      return await streamFileWithRange(req, res, fullPath, guessMime(fullPath), dl);
    }

    // Wrapped viewer page: /view/p/<id>/<relPath...> (or /view/p/<id>)
    const pMatch = /^\/p\/([^/]+)(?:\/(.*))?$/.exec(sub);
    if (pMatch && (req.method === 'GET' || req.method === 'HEAD')) {
      const id = sanitizeId(decodeURIComponent(pMatch[1]));
      if (!id) {
        res.writeHead(400); res.end('Invalid id'); return;
      }
      const meta = await readItemMeta(id);
      if (!meta) {
        res.writeHead(404); res.end('Item not found'); return;
      }
      const rawRel = pMatch[2] ? decodeURIComponent(pMatch[2]) : '';
      const rel = rawRel ? sanitizeRelPath(rawRel) : meta.entry;
      if (!rel || !(meta.files || []).some((f) => f.path === rel)) {
        res.writeHead(404); res.end('File not found'); return;
      }
      return sendHtml(res, 200, renderViewerPage(meta, rel));
    }

    res.writeHead(404);
    res.end('Not found');
  } catch (err) {
    console.error('[viewer] request error:', err);
    if (!res.headersSent) {
      res.writeHead(500);
      res.end('Internal server error');
    }
  }
});

runRetentionCleanup();
setInterval(runRetentionCleanup, 6 * 3600 * 1000).unref();

server.listen(PORT, HOST, () => {
  console.log(`[hapi-viewer] listening on http://${HOST}:${PORT} (data=${DATA_DIR})`);
});
