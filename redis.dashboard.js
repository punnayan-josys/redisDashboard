/*
Redis Session Dashboard - single-file Node.js app
Requirements:
  - Node 18+
  - npm install express ioredis cors

Usage:
  - Save this file as redis-session-dashboard.js
  - Install deps: npm i express ioredis cors
  - Run: node redis-session-dashboard.js
  - Open http://localhost:3000 and enter a sessionId

What it does:
  - Exposes a small web UI to enter a sessionId
  - Backend queries Redis (using SCAN + a set of patterns inferred from your inventory)
  - For each matching key it returns type, TTL and a friendly preview of the value
  - Designed for debugging (read-only)

Security note: this is a debugging tool. Do NOT expose it to the public internet without proper auth and network protections.
*/

const express = require('express');
const Redis = require('ioredis');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json());

// Configure Redis connection via env vars or defaults
const REDIS_HOST = process.env.REDIS_HOST || '127.0.0.1';
const REDIS_PORT = process.env.REDIS_PORT ? parseInt(process.env.REDIS_PORT) : 6379;
const REDIS_PASSWORD = process.env.REDIS_PASSWORD || undefined;

const redis = new Redis({ host: REDIS_HOST, port: REDIS_PORT, password: REDIS_PASSWORD });

// The patterns derived from your inventory. We will replace {sessionId} with the user input.
const KEY_PATTERNS = [
  'rpaQueue-{sessionId}',
  'session:{sessionId}',
  'session:status:{sessionId}',
  'session:meta:{sessionId}',
  'session:outcome:{sessionId}',
  'session:storage:{sessionId}',
  'session:seq:{sessionId}',
  'session:tasks:{sessionId}',
  'history-steps:{sessionId}',
  'owner:{sessionId}',
  'owner:session:{sessionId}',
  'reinit:lock:{sessionId}',
  'rpa:session:status:{sessionId}',
  'rpa:session:tasks:{sessionId}',
  'rpa:history:{sessionId}',
  // some patterns that may contain the sessionId as suffix/prefix
  '*{sessionId}*',
  'session:*{sessionId}*'
];

// Utility: scan keys matching a pattern (async generator)
async function scanKeys(pattern) {
  const matched = [];
  let cursor = '0';
  do {
    const reply = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 1000);
    cursor = reply[0];
    const keys = reply[1];
    if (keys.length) matched.push(...keys);
  } while (cursor !== '0');
  return matched;
}

// Get a friendly preview for a key
async function describeKey(key) {
  const type = await redis.type(key);
  const ttl = await redis.ttl(key);
  let preview = null;
  try {
    if (type === 'string') {
      const v = await redis.get(key);
      preview = v && v.length > 1000 ? v.slice(0, 1000) + '... (truncated)' : v;
    } else if (type === 'hash') {
      const h = await redis.hgetall(key);
      // limit fields for preview
      const limited = {};
      const keys = Object.keys(h).slice(0, 50);
      for (const k of keys) limited[k] = h[k];
      preview = limited;
    } else if (type === 'list') {
      const len = await redis.llen(key);
      const start = 0;
      const end = Math.min(99, len - 1);
      const items = await redis.lrange(key, start, end);
      preview = { length: len, items: items.slice(0, 50) };
    } else if (type === 'set') {
      const members = await redis.smembers(key);
      preview = { size: members.length, members: members.slice(0, 200) };
    } else if (type === 'zset') {
      const members = await redis.zrange(key, 0, 199, 'WITHSCORES');
      // convert flat array to pairs
      const pairs = [];
      for (let i = 0; i < members.length; i += 2) pairs.push({ member: members[i], score: members[i + 1] });
      preview = { size: await redis.zcard(key), members: pairs };
    } else if (type === 'stream') {
      const info = await redis.xinfo('STREAM', key).catch(() => null);
      preview = info || 'stream (no xinfo available)';
    } else {
      preview = `unknown type ${type}`;
    }
  } catch (e) {
    preview = `error reading value: ${String(e.message || e)}`;
  }

  return { key, type, ttl, preview };
}

// Main endpoint: GET /api/session/:sessionId
app.get('/api/session/:sessionId', async (req, res) => {
  const sessionId = req.params.sessionId;
  if (!sessionId) return res.status(400).json({ error: 'sessionId required' });

  // Build expanded patterns
  const patterns = KEY_PATTERNS.map(p => p.replace(/\{sessionId\}/g, sessionId));

  // Use a Set to dedupe keys from multiple patterns
  const keysSet = new Set();
  try {
    for (const pattern of patterns) {
      // avoid scanning a plain '*' unless the pattern really contains sessionId
      if (pattern === '*') continue;
      const found = await scanKeys(pattern);
      for (const k of found) keysSet.add(k);
    }

    // Also check for common queue entries like 'rpaQueue-${sessionId}' exact
    const extraExact = [
      `rpaQueue-${sessionId}`,
      `session:${sessionId}`,
      `session:tasks:${sessionId}`,
      `history-steps:${sessionId}`,
      `rpa:history:${sessionId}`,
    ];
    for (const k of extraExact) {
      const exists = await redis.exists(k);
      if (exists) keysSet.add(k);
    }

    const keys = Array.from(keysSet).sort();

    const descriptions = [];
    for (const key of keys) {
      const desc = await describeKey(key);
      descriptions.push(desc);
    }

    return res.json({ sessionId, found: descriptions.length, keys: descriptions });
  } catch (err) {
    console.error('Error while scanning Redis:', err);
    return res.status(500).json({ error: String(err.message || err) });
  }
});

// Modern frontend with auto-refresh and search
app.get('/', (req, res) => {
  res.type('html').send(`
<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>Redis Session Dashboard</title>
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <style>
    * {
      margin: 0;
      padding: 0;
      box-sizing: border-box;
    }
    
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Oxygen, Ubuntu, Cantarell, sans-serif;
      background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
      min-height: 100vh;
      padding: 20px;
    }
    
    .container {
      max-width: 1400px;
      margin: 0 auto;
      background: white;
      border-radius: 16px;
      box-shadow: 0 20px 40px rgba(0,0,0,0.1);
      overflow: hidden;
    }
    
    .header {
      background: linear-gradient(135deg, #2c3e50 0%, #34495e 100%);
      color: white;
      padding: 30px;
      text-align: center;
    }
    
    .header h1 {
      font-size: 2.5rem;
      font-weight: 300;
      margin-bottom: 10px;
    }
    
    .header p {
      opacity: 0.8;
      font-size: 1.1rem;
    }
    
    .controls {
      padding: 30px;
      background: #f8f9fa;
      border-bottom: 1px solid #e9ecef;
    }
    
    .input-group {
      display: flex;
      gap: 15px;
      align-items: center;
      flex-wrap: wrap;
      margin-bottom: 20px;
    }
    
    .input-wrapper {
      flex: 1;
      min-width: 300px;
    }
    
    input[type="text"] {
      width: 100%;
      padding: 15px 20px;
      border: 2px solid #e9ecef;
      border-radius: 10px;
      font-size: 16px;
      transition: all 0.3s ease;
      background: white;
    }
    
    input[type="text"]:focus {
      outline: none;
      border-color: #667eea;
      box-shadow: 0 0 0 3px rgba(102, 126, 234, 0.1);
    }
    
    .btn {
      padding: 15px 30px;
      border: none;
      border-radius: 10px;
      font-size: 16px;
      font-weight: 600;
      cursor: pointer;
      transition: all 0.3s ease;
      text-transform: uppercase;
      letter-spacing: 0.5px;
    }
    
    .btn-primary {
      background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
      color: white;
    }
    
    .btn-primary:hover {
      transform: translateY(-2px);
      box-shadow: 0 10px 20px rgba(102, 126, 234, 0.3);
    }
    
    .btn-secondary {
      background: #6c757d;
      color: white;
    }
    
    .btn-secondary:hover {
      background: #5a6268;
      transform: translateY(-2px);
    }
    
    .status-bar {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 15px 30px;
      background: #e9ecef;
      border-bottom: 1px solid #dee2e6;
    }
    
    .status-info {
      display: flex;
      gap: 20px;
      align-items: center;
    }
    
    .status-badge {
      padding: 8px 16px;
      border-radius: 20px;
      font-size: 14px;
      font-weight: 600;
    }
    
    .status-success {
      background: #d4edda;
      color: #155724;
    }
    
    .status-error {
      background: #f8d7da;
      color: #721c24;
    }
    
    .status-loading {
      background: #d1ecf1;
      color: #0c5460;
    }
    
    .auto-refresh {
      display: flex;
      align-items: center;
      gap: 10px;
    }
    
    .toggle-switch {
      position: relative;
      width: 50px;
      height: 24px;
      background: #ccc;
      border-radius: 12px;
      cursor: pointer;
      transition: background 0.3s;
    }
    
    .toggle-switch.active {
      background: #667eea;
    }
    
    .toggle-switch::after {
      content: '';
      position: absolute;
      width: 20px;
      height: 20px;
      background: white;
      border-radius: 50%;
      top: 2px;
      left: 2px;
      transition: transform 0.3s;
    }
    
    .toggle-switch.active::after {
      transform: translateX(26px);
    }
    
    .content {
      padding: 30px;
    }
    
    .table-container {
      overflow-x: auto;
      border-radius: 10px;
      box-shadow: 0 4px 6px rgba(0,0,0,0.1);
    }
    
    table {
      width: 100%;
      border-collapse: collapse;
      background: white;
    }
    
    th {
      background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
      color: white;
      padding: 20px 15px;
      text-align: left;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.5px;
      font-size: 14px;
    }
    
    td {
      padding: 15px;
      border-bottom: 1px solid #e9ecef;
      vertical-align: top;
    }
    
    tr:hover {
      background: #f8f9fa;
    }
    
    .key-cell {
      font-family: 'Monaco', 'Menlo', 'Ubuntu Mono', monospace;
      font-size: 14px;
      color: #495057;
      word-break: break-all;
    }
    
    .type-badge {
      padding: 6px 12px;
      border-radius: 15px;
      font-size: 12px;
      font-weight: 600;
      text-transform: uppercase;
    }
    
    .type-string { background: #d4edda; color: #155724; }
    .type-hash { background: #d1ecf1; color: #0c5460; }
    .type-list { background: #fff3cd; color: #856404; }
    .type-set { background: #f8d7da; color: #721c24; }
    .type-zset { background: #e2e3e5; color: #383d41; }
    .type-stream { background: #d1ecf1; color: #0c5460; }
    
    .ttl-cell {
      font-family: monospace;
      font-weight: 600;
    }
    
    .ttl-positive { color: #28a745; }
    .ttl-negative { color: #dc3545; }
    .ttl-zero { color: #6c757d; }
    
    .preview-cell {
      max-width: 400px;
    }
    
    .preview-content {
      background: #f8f9fa;
      border: 1px solid #e9ecef;
      border-radius: 8px;
      padding: 15px;
      font-family: 'Monaco', 'Menlo', 'Ubuntu Mono', monospace;
      font-size: 13px;
      line-height: 1.4;
      max-height: 200px;
      overflow-y: auto;
      white-space: pre-wrap;
      word-break: break-word;
    }
    
    .no-data {
      text-align: center;
      padding: 60px 20px;
      color: #6c757d;
    }
    
    .no-data h3 {
      font-size: 1.5rem;
      margin-bottom: 10px;
    }
    
    .loading-spinner {
      display: inline-block;
      width: 20px;
      height: 20px;
      border: 3px solid #f3f3f3;
      border-top: 3px solid #667eea;
      border-radius: 50%;
      animation: spin 1s linear infinite;
    }
    
    @keyframes spin {
      0% { transform: rotate(0deg); }
      100% { transform: rotate(360deg); }
    }
    
    .search-highlight {
      background: #fff3cd;
      padding: 2px 4px;
      border-radius: 3px;
    }
    
    @media (max-width: 768px) {
      .input-group {
        flex-direction: column;
      }
      
      .input-wrapper {
        min-width: auto;
      }
      
      .status-bar {
        flex-direction: column;
        gap: 15px;
        text-align: center;
      }
      
      .header h1 {
        font-size: 2rem;
      }
      
      .preview-cell {
        max-width: 200px;
      }
    }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <h1>🔍 Redis Session Dashboard</h1>
      <p>Monitor and inspect Redis session data in real-time</p>
    </div>
    
    <div class="controls">
      <div class="input-group">
        <div class="input-wrapper">
          <input type="text" id="sid" placeholder="Enter sessionId (e.g., abc123)" />
        </div>
        <button class="btn btn-primary" id="go">Fetch Data</button>
        <button class="btn btn-secondary" id="clear">Clear</button>
      </div>
      
      <div class="input-group">
        <div class="input-wrapper">
          <input type="text" id="search" placeholder="Search keys..." />
        </div>
        <div class="auto-refresh">
          <span>Auto-refresh:</span>
          <div class="toggle-switch" id="autoRefreshToggle"></div>
          <span id="refreshStatus">OFF</span>
        </div>
      </div>
    </div>
    
    <div class="status-bar">
      <div class="status-info">
        <div id="status" class="status-badge status-loading">Ready</div>
        <div id="lastUpdate"></div>
      </div>
      <div id="refreshTimer"></div>
    </div>
    
    <div class="content">
  <div id="out"></div>
    </div>
  </div>

  <script>
    let currentSessionId = '';
    let autoRefreshInterval = null;
    let refreshCountdown = 0;
    let allKeys = [];
    let filteredKeys = [];
    
    // DOM elements
    const sidInput = document.getElementById('sid');
    const searchInput = document.getElementById('search');
    const goBtn = document.getElementById('go');
    const clearBtn = document.getElementById('clear');
    const autoRefreshToggle = document.getElementById('autoRefreshToggle');
    const refreshStatus = document.getElementById('refreshStatus');
    const status = document.getElementById('status');
    const lastUpdate = document.getElementById('lastUpdate');
    const refreshTimer = document.getElementById('refreshTimer');
    const out = document.getElementById('out');
    
    // Event listeners
    goBtn.addEventListener('click', fetchData);
    clearBtn.addEventListener('click', clearData);
    autoRefreshToggle.addEventListener('click', toggleAutoRefresh);
    searchInput.addEventListener('input', filterKeys);
    sidInput.addEventListener('keypress', (e) => {
      if (e.key === 'Enter') fetchData();
    });
    
    function updateStatus(message, type = 'loading') {
      status.textContent = message;
      status.className = \`status-badge status-\${type}\`;
    }
    
    function updateLastUpdate() {
      const now = new Date();
      lastUpdate.textContent = \`Last updated: \${now.toLocaleTimeString()}\`;
    }
    
    function startRefreshCountdown() {
      refreshCountdown = 1;
      const countdownInterval = setInterval(() => {
        refreshTimer.textContent = \`Next refresh in \${refreshCountdown}s\`;
        refreshCountdown--;
        if (refreshCountdown < 0) {
          clearInterval(countdownInterval);
          refreshTimer.textContent = '';
        }
      }, 1000);
    }
    
    async function fetchData() {
      const sid = sidInput.value.trim();
      if (!sid) {
        alert('Please enter a sessionId');
        return;
      }
      
      currentSessionId = sid;
      updateStatus('Querying Redis...', 'loading');
      out.innerHTML = '<div class="no-data"><div class="loading-spinner"></div><h3>Loading...</h3></div>';
      
      try {
        const response = await fetch('/api/session/' + encodeURIComponent(sid));
        if (!response.ok) {
          const error = await response.json();
          throw new Error(error.error || response.statusText);
        }
        
        const data = await response.json();
        allKeys = data.keys || [];
        filterKeys();
        
        updateStatus(\`Found \${data.found} keys for sessionId \${sid}\`, 'success');
        updateLastUpdate();
        
        if (autoRefreshInterval) {
          startRefreshCountdown();
        }
        
      } catch (error) {
        updateStatus('Error: ' + error.message, 'error');
        out.innerHTML = \`<div class="no-data"><h3>Error</h3><p>\${escapeHtml(error.message)}</p></div>\`;
      }
    }
    
    function filterKeys() {
      const searchTerm = searchInput.value.toLowerCase().trim();
      
      if (!searchTerm) {
        filteredKeys = allKeys;
      } else {
        filteredKeys = allKeys.filter(key => 
          key.key.toLowerCase().includes(searchTerm) ||
          key.type.toLowerCase().includes(searchTerm) ||
          JSON.stringify(key.preview).toLowerCase().includes(searchTerm)
        );
      }
      
      renderTable();
    }
    
    function renderTable() {
      if (filteredKeys.length === 0) {
        const searchTerm = searchInput.value.trim();
        if (searchTerm) {
          out.innerHTML = \`<div class="no-data"><h3>No matching keys found</h3><p>No keys match your search term: "\${escapeHtml(searchTerm)}"</p></div>\`;
        } else {
          out.innerHTML = '<div class="no-data"><h3>No keys found</h3><p>No Redis keys found for this sessionId</p></div>';
        }
        return;
      }
      
      const rows = filteredKeys.map(key => {
        const typeClass = \`type-\${key.type}\`;
        const ttlClass = key.ttl > 0 ? 'ttl-positive' : key.ttl === 0 ? 'ttl-zero' : 'ttl-negative';
        const ttlDisplay = key.ttl === -1 ? 'No expiry' : key.ttl === -2 ? 'Expired' : key.ttl;
        
        return \`
          <tr>
            <td class="key-cell">\${highlightSearch(key.key)}</td>
            <td><span class="type-badge \${typeClass}">\${key.type}</span></td>
            <td class="ttl-cell \${ttlClass}">\${ttlDisplay}</td>
            <td class="preview-cell">
              <div class="preview-content">\${escapeHtml(JSON.stringify(key.preview, null, 2))}</div>
            </td>
          </tr>
        \`;
      }).join('');
      
      out.innerHTML = \`
        <div class="table-container">
          <table>
            <thead>
              <tr>
                <th>Key</th>
                <th>Type</th>
                <th>TTL</th>
                <th>Preview</th>
              </tr>
            </thead>
            <tbody>\${rows}</tbody>
          </table>
        </div>
      \`;
    }
    
    function highlightSearch(text) {
      const searchTerm = searchInput.value.trim();
      if (!searchTerm) return escapeHtml(text);
      
      const regex = new RegExp(\`(\${escapeRegex(searchTerm)})\`, 'gi');
      return escapeHtml(text).replace(regex, '<span class="search-highlight">$1</span>');
    }
    
    function escapeRegex(string) {
      return string.replace(/[\\^$.*+?()[\]{}|]/g, '\\\\$&');
    }
    
    function toggleAutoRefresh() {
      if (autoRefreshInterval) {
        clearInterval(autoRefreshInterval);
        autoRefreshInterval = null;
        autoRefreshToggle.classList.remove('active');
        refreshStatus.textContent = 'OFF';
        refreshTimer.textContent = '';
      } else {
        if (!currentSessionId) {
          alert('Please enter a sessionId first');
          return;
        }
        
        autoRefreshInterval = setInterval(() => {
          if (currentSessionId) {
            fetchData();
          }
        }, 1000);
        
        autoRefreshToggle.classList.add('active');
        refreshStatus.textContent = 'ON';
        startRefreshCountdown();
      }
    }
    
    function clearData() {
      currentSessionId = '';
      allKeys = [];
      filteredKeys = [];
      sidInput.value = '';
      searchInput.value = '';
      out.innerHTML = '<div class="no-data"><h3>Ready</h3><p>Enter a sessionId to start monitoring</p></div>';
      updateStatus('Ready', 'loading');
      lastUpdate.textContent = '';
      
      if (autoRefreshInterval) {
        clearInterval(autoRefreshInterval);
        autoRefreshInterval = null;
        autoRefreshToggle.classList.remove('active');
        refreshStatus.textContent = 'OFF';
        refreshTimer.textContent = '';
      }
    }
    
    function escapeHtml(text) {
      if (text === null || text === undefined) return '';
      return String(text)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }
    
    // Initialize
    clearData();
  </script>
</body>
</html>
  `);
});

const PORT = process.env.PORT ? parseInt(process.env.PORT) : 3010;
app.listen(PORT, () => console.log(`Redis Session Dashboard running on http://localhost:${PORT}`));
