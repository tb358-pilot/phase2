const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();
app.use(express.json());

const PORT = 3000;
const DATA_DIR = path.join(__dirname, 'data');
const CATEGORY_CSV_PATH_OVERRIDE = process.env.CATEGORY_CSV_PATH || '';
const DEFAULT_CATEGORY = 'Other';
const TELEMETRY_INTERVAL_MS = 1000;

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

function csvEscape(value) {
  const str = String(value ?? '');
  if (/[",\n]/.test(str)) return `"${str.replace(/"/g, '""')}"`;
  return str;
}

function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];

    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }

    if (ch === ',' && !inQuotes) {
      out.push(cur);
      cur = '';
      continue;
    }

    cur += ch;
  }

  out.push(cur);
  return out;
}

function normalizeDomain(input) {
  if (!input) return '';

  let value = String(input).trim().toLowerCase();
  if (!value) return '';

  try {
    if (value.startsWith('//')) value = `https:${value}`;
    value = new URL(/^[a-z]+:\/\//i.test(value) ? value : `https://${value}`).hostname.toLowerCase();
  } catch (_) {
    value = value.replace(/^[a-z]+:\/\//i, '');
    value = value.replace(/^[^@/]+@/, '');
    value = value.split(/[/?#]/)[0];
  }

  value = value.replace(/^\.+|\.+$/g, '');
  value = value.replace(/^www\./, '');
  value = value.replace(/:\d+$/, '');
  return value;
}

function extractDomainCandidate(input) {
  if (!input || typeof input !== 'object') return '';
  return input.domain || input.url || input.hostname || input.host || input.website || input.site || '';
}

function getCategoryCsvPaths() {
  if (CATEGORY_CSV_PATH_OVERRIDE) return [CATEGORY_CSV_PATH_OVERRIDE];

  return fs.readdirSync(__dirname, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.toLowerCase().endsWith('.csv'))
    .map(entry => path.join(__dirname, entry.name))
    .sort((a, b) => path.basename(a).localeCompare(path.basename(b)));
}

function loadSingleCategoryCsv(filePath) {
  if (!fs.existsSync(filePath)) {
    return {
      ok: false,
      rowCount: 0,
      map: new Map(),
      message: 'File not found.',
    };
  }

  try {
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const lines = raw.split(/\r?\n/).filter(Boolean);
    if (lines.length === 0) {
      return {
        ok: false,
        rowCount: 0,
        map: new Map(),
        message: 'CSV is empty.',
      };
    }

    const headers = parseCsvLine(lines[0]).map(h => h.trim().toLowerCase());
    const domainIdx = headers.findIndex(h => ['domain', 'hostname', 'host', 'website', 'site'].includes(h));
    const categoryIdx = headers.findIndex(h => ['category', 'categories', 'content_category', 'radar_category'].includes(h));

    if (domainIdx === -1 || categoryIdx === -1) {
      return {
        ok: false,
        rowCount: 0,
        map: new Map(),
        message: `Missing domain/category columns. Found headers: ${headers.join(', ') || '(none)'}`,
      };
    }

    const map = new Map();
    let rowCount = 0;
    for (const line of lines.slice(1)) {
      const cols = parseCsvLine(line);
      const domain = normalizeDomain(cols[domainIdx]);
      const category = String(cols[categoryIdx] || '').trim();
      if (!domain || !category) continue;
      map.set(domain, category);
      rowCount++;
    }

    return {
      ok: true,
      rowCount,
      map,
      message: `Loaded ${map.size} categorized domains.`,
    };
  } catch (err) {
    return {
      ok: false,
      rowCount: 0,
      map: new Map(),
      message: `Failed to read CSV: ${err.message}`,
    };
  }
}

function loadCategoryDataset() {
  const paths = getCategoryCsvPaths();
  const status = {
    path: paths.join(', '),
    paths,
    loaded: false,
    exists: paths.length > 0,
    rowCount: 0,
    domainCount: 0,
    loadedFiles: 0,
    skippedFiles: 0,
    message: '',
  };

  const map = new Map();
  if (paths.length === 0) {
    status.message = 'No root-level category CSV files found.';
    return { status, map };
  }

  const details = [];
  for (const filePath of paths) {
    const result = loadSingleCategoryCsv(filePath);
    if (!result.ok) {
      status.skippedFiles++;
      details.push(`${path.basename(filePath)} skipped: ${result.message}`);
      continue;
    }

    for (const [domain, category] of result.map.entries()) {
      map.set(domain, category);
    }

    status.loadedFiles++;
    status.rowCount += result.rowCount;
    details.push(`${path.basename(filePath)} loaded: ${result.map.size} domains`);
  }

  status.loaded = map.size > 0;
  status.domainCount = map.size;
  status.message = status.loaded
    ? `Loaded ${map.size} categorized domains from ${status.loadedFiles} CSV file${status.loadedFiles === 1 ? '' : 's'}. ${details.join(' | ')}`
    : `No usable category CSVs found. ${details.join(' | ')}`;
  return { status, map };
}

let categoryDataset = loadCategoryDataset();

function refreshCategoryDataset() {
  categoryDataset = loadCategoryDataset();
  return categoryDataset;
}

function findCategoryForDomain(input) {
  const domain = normalizeDomain(input);
  if (!domain) return DEFAULT_CATEGORY;

  if (categoryDataset.map.has(domain)) return categoryDataset.map.get(domain);

  const parts = domain.split('.');
  for (let i = 1; i < parts.length - 1; i++) {
    const candidate = parts.slice(i).join('.');
    if (categoryDataset.map.has(candidate)) return categoryDataset.map.get(candidate);
  }

  return DEFAULT_CATEGORY;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function categoryClass(category) {
  return `cat-${String(category || DEFAULT_CATEGORY).replace(/[^a-z0-9_-]+/gi, '-')}`;
}

function toLocalDateString(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function parseLocalDate(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(y, m - 1, d);
}

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function generateSchedule() {
  const order = shuffle(CONDITIONS);
  const s = {};
  for (let i = 0; i < order.length; i++) {
    s[i + 1] = { rate: order[i], label: order[i] === 1 ? '1x' : `${order[i]}x` };
  }
  return s;
}

const STUDY_DAYS = 7;
const CONDITIONS = [10, 10.5, 10, 10.5, 10, 10, 10];

const DB_FILE = path.join(DATA_DIR, 'participants.json');

function loadDB() {
  return fs.existsSync(DB_FILE) ? JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) : {};
}

function saveDB(d) {
  fs.writeFileSync(DB_FILE, JSON.stringify(d, null, 2));
}

function appendTelemetry(pid, records) {
  const file = path.join(DATA_DIR, `telemetry_${pid}.csv`);
  const header = 'Timestamp,StudyDay,ThrottleRate,Category,PageCount,TabCount\n';
  if (!fs.existsSync(file)) fs.writeFileSync(file, header);

  for (const r of records) {
    const row = [
      r.timestamp,
      r.studyDay,
      r.throttleRate,
      r.category,
      r.pageCount,
      r.tabCount,
    ].map(csvEscape).join(',');
    fs.appendFileSync(file, `${row}\n`);
  }
}

function loadTelemetry(pid) {
  const file = path.join(DATA_DIR, `telemetry_${pid}.csv`);
  if (!fs.existsSync(file)) return [];

  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).slice(1);
  return lines.map(line => {
    const [timestamp, studyDay, throttleRate, category, pageCount, tabCount] = parseCsvLine(line);
    return {
      timestamp,
      studyDay,
      throttleRate,
      category,
      pageCount: +pageCount,
      tabCount: +tabCount,
    };
  });
}

function expandTelemetryRecords(payload) {
  const base = {
    timestamp: payload.timestamp || new Date().toISOString(),
    studyDay: payload.studyDay,
    throttleRate: payload.throttleRate ?? payload.currentRate ?? null,
    tabCount: payload.tabCount ?? 0,
  };

  if (Array.isArray(payload.domains) && payload.domains.length > 0) {
    const countsByCategory = {};

    for (const item of payload.domains) {
      const rawDomain = typeof item === 'string' ? item : extractDomainCandidate(item);
      const count = Number(typeof item === 'string' ? 1 : (item.count ?? item.pageCount ?? 1)) || 0;
      if (!rawDomain || count <= 0) continue;

      const category = findCategoryForDomain(rawDomain);
      countsByCategory[category] = (countsByCategory[category] || 0) + count;
    }

    return Object.entries(countsByCategory).map(([category, pageCount]) => ({
      ...base,
      category,
      pageCount,
    }));
  }

  const singleDomain = payload.domain || payload.url || payload.hostname || payload.host || payload.website || payload.site;
  if (singleDomain) {
    return [{
      ...base,
      category: findCategoryForDomain(singleDomain),
      pageCount: Number(payload.pageCount ?? 1) || 1,
    }];
  }

  return [{
    timestamp: payload.timestamp || new Date().toISOString(),
    studyDay: payload.studyDay,
    throttleRate: payload.throttleRate ?? payload.currentRate ?? null,
    category: payload.category || DEFAULT_CATEGORY,
    pageCount: Number(payload.pageCount ?? 0) || 0,
    tabCount: payload.tabCount ?? 0,
  }];
}

app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Content-Type');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

app.post('/api/register', (req, res) => {
  const db = loadDB();
  const id = crypto.randomUUID().split('-')[0];
  const name = req.body.name || 'Anonymous';

  db[id] = {
    name,
    registeredAt: new Date().toISOString(),
    startDate: toLocalDateString(),
    schedule: generateSchedule(),
    lastRate: null,
  };
  saveDB(db);

  console.log(`[Register] ${name} -> ${id}`);
  const sched = db[id].schedule;
  for (let d = 1; d <= STUDY_DAYS; d++) console.log(`  Day ${d}: ${sched[d].rate}x (${sched[d].label})`);

  res.json({
    success: true,
    participantId: id,
    telemetryIntervalMs: TELEMETRY_INTERVAL_MS,
  });
});

app.get('/api/condition/:id', (req, res) => {
  const db = loadDB();
  const p = db[req.params.id];
  if (!p) return res.status(404).json({ error: 'Not found' });

  const start = parseLocalDate(p.startDate);
  start.setHours(0, 0, 0, 0);

  const today = new Date();
  today.setHours(0, 0, 0, 0);

  const studyDay = Math.floor((today - start) / 86400000) + 1;
  if (studyDay < 1 || studyDay > STUDY_DAYS) {
    return res.json({
      studyDay,
      rate: 1,
      label: 'Inactive',
      active: false,
      telemetryIntervalMs: TELEMETRY_INTERVAL_MS,
    });
  }

  const cond = p.schedule[studyDay];
  console.log(`[Condition] ${p.name} (${req.params.id}) | Day ${studyDay} | ${cond.rate}x`);
  res.json({
    studyDay,
    rate: cond.rate,
    label: cond.label,
    active: true,
    totalDays: STUDY_DAYS,
    telemetryIntervalMs: TELEMETRY_INTERVAL_MS,
  });
});

app.get('/api/config', (req, res) => {
  res.json({
    telemetryIntervalMs: TELEMETRY_INTERVAL_MS,
  });
});

app.post('/api/telemetry/:id', (req, res) => {
  const db = loadDB();
  if (!db[req.params.id]) return res.status(404).json({ error: 'Not found' });

  const inputRecords = Array.isArray(req.body.records) ? req.body.records : [req.body];
  const records = inputRecords.flatMap(expandTelemetryRecords).filter(r => r.pageCount > 0);
  appendTelemetry(req.params.id, records);

  db[req.params.id].lastRate = req.body.currentRate ?? req.body.throttleRate ?? null;
  saveDB(db);

  console.log(`[Telemetry] ${db[req.params.id].name}: ${records.length} records`);
  res.json({
    success: true,
    ingestedRecords: records.length,
    categorySourceLoaded: categoryDataset.status.loaded,
    categorySourceMessage: categoryDataset.status.message,
    telemetryIntervalMs: TELEMETRY_INTERVAL_MS,
  });
});

app.get('/api/category-source', (req, res) => {
  const { status } = refreshCategoryDataset();
  res.json(status);
});

app.post('/api/categorize', (req, res) => {
  const domains = Array.isArray(req.body.domains) ? req.body.domains : [];
  const results = domains.map(input => {
    const domain = typeof input === 'string' ? input : extractDomainCandidate(input);
    return {
      domain: normalizeDomain(domain),
      category: findCategoryForDomain(domain),
    };
  });

  res.json({
    source: categoryDataset.status,
    results,
  });
});

app.get('/admin', (req, res) => {
  const db = loadDB();
  const ids = Object.keys(db);

  let html = `<!DOCTYPE html><html><head>
    <meta charset="utf-8"><title>Study Admin</title>
    <meta http-equiv="refresh" content="10">
    <style>
      body { font-family: -apple-system, sans-serif; padding: 30px; background: #f5f5f5; color: #1a1a1a; max-width: 900px; margin: 0 auto; }
      h1 { margin-bottom: 4px; }
      .subtitle { color: #888; font-size: 14px; margin-bottom: 24px; }
      .card { background: white; border-radius: 8px; padding: 16px 20px; margin-bottom: 14px; box-shadow: 0 1px 3px rgba(0,0,0,0.08); }
      .card-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px; }
      .name { font-size: 16px; font-weight: 600; }
      .pid { font-family: monospace; font-size: 12px; color: #888; }
      .schedule { display: flex; gap: 5px; margin-bottom: 10px; flex-wrap: wrap; }
      .day-badge { padding: 4px 10px; border-radius: 4px; font-size: 11px; font-weight: 500; }
      .day-1x { background: #e8f5e9; color: #2e7d32; }
      .day-throttle { background: #fff3e0; color: #e65100; }
      .day-current { outline: 2px solid #333; outline-offset: 1px; }
      .meta { font-size: 12px; color: #999; }
      .telemetry-section { margin-top: 10px; }
      .telem-table { width: 100%; border-collapse: collapse; font-size: 12px; }
      .telem-table th { text-align: left; padding: 4px 8px; color: #666; border-bottom: 2px solid #eee; }
      .telem-table td { padding: 4px 8px; border-bottom: 1px solid #f0f0f0; }
      .telem-table tr:last-child td { border-bottom: none; }
      .empty { color: #bbb; font-style: italic; padding: 20px; text-align: center; }
      .cat-badge { display: inline-block; padding: 2px 8px; border-radius: 3px; font-size: 11px; font-weight: 500; background: #eef2f7; color: #364152; }
      .dataset-note { font-size: 12px; color: #666; margin: 8px 0 20px; padding: 10px 12px; background: #fff; border-radius: 8px; box-shadow: 0 1px 3px rgba(0,0,0,0.08); }
    </style>
  </head><body>
    <h1>Phase 2 Study Admin</h1>
    <p class="subtitle">${ids.length} participant${ids.length !== 1 ? 's' : ''} registered &middot; Auto-refreshes every 10s &middot; Expected telemetry interval: ${TELEMETRY_INTERVAL_MS / 1000}s</p>
    <div class="dataset-note">Category dataset: ${escapeHtml(categoryDataset.status.message)}<br>CSV path: ${escapeHtml(categoryDataset.status.path)}</div>`;

  if (ids.length === 0) {
    html += '<div class="empty">No participants yet. They will appear here after joining via the extension.</div>';
  }

  for (const id of ids) {
    const p = db[id];
    const start = parseLocalDate(p.startDate);
    start.setHours(0, 0, 0, 0);

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const currentDay = Math.floor((today - start) / 86400000) + 1;
    const telem = loadTelemetry(id);
    const todayRecords = telem.filter(r => +r.studyDay === currentDay);
    const catTotals = {};

    for (const r of todayRecords) {
      catTotals[r.category] = (catTotals[r.category] || 0) + r.pageCount;
    }

    const totalPages = Object.values(catTotals).reduce((a, b) => a + b, 0);

    html += `<div class="card">
      <div class="card-header">
        <div>
          <span class="name">${escapeHtml(p.name)}</span>
          <span class="pid">${escapeHtml(id)}</span>
        </div>
      </div>
      <div class="schedule">`;

    for (let d = 1; d <= STUDY_DAYS; d++) {
      const cond = p.schedule[d];
      const cls = cond.rate === 1 ? 'day-1x' : 'day-throttle';
      const current = d === currentDay ? ' day-current' : '';
      html += `<div class="day-badge ${cls}${current}">D${d}: ${cond.rate}x</div>`;
    }

    html += `</div>`;
    html += `<div class="telemetry-section">`;

    if (todayRecords.length === 0) {
      html += `<div class="meta">No browsing data for Day ${currentDay} yet</div>`;
    } else {
      html += `<div class="meta" style="margin-bottom: 6px">Day ${currentDay} browsing: ${totalPages} pages total</div>`;
      html += `<table class="telem-table"><tr><th>Category</th><th>Pages</th><th>Last Report</th></tr>`;

      for (const [cat, count] of Object.entries(catTotals).sort((a, b) => b[1] - a[1])) {
        const lastRecord = todayRecords.filter(r => r.category === cat).pop();
        const lastTime = lastRecord ? new Date(lastRecord.timestamp).toLocaleTimeString() : '';
        html += `<tr><td><span class="cat-badge ${categoryClass(cat)}">${escapeHtml(cat)}</span></td><td>${count}</td><td>${escapeHtml(lastTime)}</td></tr>`;
      }

      html += `</table>`;
    }

    const recent = telem.slice(-10).reverse();
    if (recent.length > 0) {
      html += `<details style="margin-top: 8px"><summary style="font-size: 12px; color: #888; cursor: pointer">Raw telemetry (last ${recent.length} records)</summary>`;
      html += `<table class="telem-table" style="margin-top: 4px"><tr><th>Time</th><th>Day</th><th>Rate</th><th>Category</th><th>Pages</th><th>Tabs</th></tr>`;

      for (const r of recent) {
        html += `<tr><td>${escapeHtml(new Date(r.timestamp).toLocaleTimeString())}</td><td>${escapeHtml(r.studyDay)}</td><td>${escapeHtml(r.throttleRate)}x</td><td><span class="cat-badge ${categoryClass(r.category)}">${escapeHtml(r.category)}</span></td><td>${escapeHtml(r.pageCount)}</td><td>${escapeHtml(r.tabCount)}</td></tr>`;
      }

      html += `</table></details>`;
    }

    html += `</div></div>`;
  }

  html += '</body></html>';
  res.send(html);
});

app.listen(PORT, () => {
  refreshCategoryDataset();
  console.log(`\n  Phase 2 Study Server`);
  console.log(`  http://localhost:${PORT}`);
  console.log(`  Admin: http://localhost:${PORT}/admin`);
  console.log(`  Telemetry interval: ${TELEMETRY_INTERVAL_MS}ms`);
  console.log(`  Category CSV: ${categoryDataset.status.path}`);
  console.log(`  ${categoryDataset.status.message}\n`);
});
