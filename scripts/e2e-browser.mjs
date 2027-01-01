import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildPinguServer } from '../src/api/server.ts';

function readArg(flag) {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1];
  }
  return undefined;
}

function findChromeBinary() {
  const envPath = process.env['PINGU_CHROME_PATH']?.trim();
  if (envPath && fs.existsSync(envPath)) return envPath;

  const systemCandidates = [
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
  ];
  for (const c of systemCandidates) {
    if (fs.existsSync(c)) return c;
  }

  const pwCache = path.join(os.homedir(), '.cache', 'ms-playwright');
  if (fs.existsSync(pwCache)) {
    const dirs = fs
      .readdirSync(pwCache)
      .filter((d) => d.startsWith('chromium-'))
      .sort()
      .reverse();
    for (const d of dirs) {
      const candidate = path.join(pwCache, d, 'chrome-linux64', 'chrome');
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  if (fs.existsSync(pwCache)) {
    const shellDirs = fs
      .readdirSync(pwCache)
      .filter((d) => d.startsWith('chromium_headless_shell-'))
      .sort()
      .reverse();
    for (const d of shellDirs) {
      const candidate = path.join(
        pwCache,
        d,
        'chrome-headless-shell-linux64',
        'chrome-headless-shell'
      );
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.handlers = new Map();
    this.openPromise = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', (err) => reject(err), { once: true });
    });
    this.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) {
          reject(new Error(`CDP error (${msg.error.code}): ${msg.error.message}`));
        } else {
          resolve(msg.result);
        }
        return;
      }
      if (msg.method && this.handlers.has(msg.method)) {
        for (const fn of this.handlers.get(msg.method)) {
          fn(msg.params ?? {});
        }
      }
    });
  }

  on(method, fn) {
    if (!this.handlers.has(method)) this.handlers.set(method, []);
    this.handlers.get(method).push(fn);
  }

  async send(method, params = {}) {
    await this.openPromise;
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        `Browser eval exception: ${res.exceptionDetails.text ?? JSON.stringify(res.exceptionDetails)}`
      );
    }
    return res.result?.value;
  }

  async close() {
    if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
      this.ws.close();
    }
  }
}

async function waitForCondition(fn, label, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
}

async function launchChrome(chromePath) {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pingu-chrome-'));
  const isShell = chromePath.includes('chrome-headless-shell');
  const crashDir = path.join(profileDir, 'crash');
  fs.mkdirSync(crashDir, { recursive: true });
  const proc = spawn(
    chromePath,
    [
      ...(isShell ? [] : ['--headless=new']),
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--disable-crash-reporter',
      `--crash-dumps-dir=${crashDir}`,
      '--remote-debugging-port=0',
      `--user-data-dir=${profileDir}`,
      'about:blank',
    ],
    {
      stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, HOME: profileDir, XDG_CONFIG_HOME: profileDir, XDG_CACHE_HOME: profileDir },
    }
  );

  const wsUrl = await new Promise((resolve, reject) => {
    let stderrBuf = '';
    const timer = setTimeout(() => {
      reject(new Error(`Chrome did not print DevTools URL in time. stderr:\n${stderrBuf}`));
    }, 10_000);
    proc.stderr.on('data', (chunk) => {
      stderrBuf += String(chunk);
      const match = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited prematurely with code ${code}. stderr:\n${stderrBuf}`));
    });
  });

  const port = new URL(wsUrl).port;
  const targetsRes = await fetch(`http://127.0.0.1:${port}/json/list`);
  const targets = await targetsRes.json();
  const pageTarget = targets.find((t) => t.type === 'page') ?? targets[0];
  assert.ok(pageTarget?.webSocketDebuggerUrl, 'No page target exposed by headless Chrome');

  return {
    proc,
    profileDir,
    client: new CdpClient(pageTarget.webSocketDebuggerUrl),
  };
}

async function saveScreenshot(client, screenshotsDir, fileName) {
  if (!screenshotsDir) return;
  fs.mkdirSync(screenshotsDir, { recursive: true });
  const { data } = await client.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(screenshotsDir, fileName), Buffer.from(data, 'base64'));
}

async function run() {
  const screenshotsDir = readArg('--screenshots-dir');
  const distWebDir = path.resolve(process.cwd(), 'dist', 'web');
  if (!fs.existsSync(path.join(distWebDir, 'index.html'))) {
    throw new Error('dist/web/index.html missing. Run "npm run build" first.');
  }

  const chromePath = findChromeBinary();
  if (!chromePath) {
    throw new Error(
      'Chromium binary not found. Set PINGU_CHROME_PATH or install Chromium in ~/.cache/ms-playwright.'
    );
  }

  const tmpDbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pingu-e2e-'));
  const prevEnv = { ...process.env };
  process.env['NODE_ENV'] = 'test';
  process.env['PINGU_EMAIL_MODE'] = 'MOCK';
  process.env['PINGU_SMS_MODE'] = 'MOCK';
  process.env['PINGU_WHATSAPP_MODE'] = 'MOCK';
  process.env['PINGU_ALLOW_DEV_KEY'] = 'true';

  const ctx = await buildPinguServer({
    dbPath: path.join(tmpDbDir, 'pingu-e2e.db'),
    pollIntervalMs: 50,
    timeScaleMs: 25,
    startScheduler: true,
    corsOrigins: false,
  });

  const baseUrl = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
  const chrome = await launchChrome(chromePath);
  const { client } = chrome;

  const consoleErrors = [];
  const pageErrors = [];
  const badResponses = [];

  try {
    await client.send('Page.enable');
    await client.send('Runtime.enable');
    await client.send('Network.enable');

    client.on('Runtime.consoleAPICalled', (p) => {
      if (p.type === 'error') {
        consoleErrors.push(p.args?.map((a) => a.value ?? a.description ?? '').join(' '));
      }
    });
    client.on('Runtime.exceptionThrown', (p) => {
      pageErrors.push(p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text ?? 'exception');
    });
    client.on('Network.responseReceived', (p) => {
      const url = p.response?.url ?? '';
      const status = p.response?.status ?? 0;
      if (url.startsWith(baseUrl) && status >= 400) {
        badResponses.push(`${status} ${url}`);
      }
    });

    // Inject API key & light theme before first app boot so production bundles bypass sign-in cleanly
    await client.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `
        if (!window.localStorage.getItem('pingu_api_key')) {
          window.localStorage.setItem('pingu_api_key', 'pingu_dev_key');
        }
        if (!window.localStorage.getItem('pingu_theme')) {
          window.localStorage.setItem('pingu_theme', 'light');
        }
      `,
    });

    // 1. Desktop (1440x900) — Dashboard Light & Dark
    await client.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await client.send('Page.navigate', { url: baseUrl });
    await waitForCondition(
      () =>
        client.eval(
          `document.body && document.body.innerText.includes('Dashboard') && !document.body.innerText.includes('Loading PINGU')`
        ),
      'Dashboard initial render'
    );
    await new Promise((r) => setTimeout(r, 350));

    const desktopOverflow = await client.eval(
      `document.documentElement.scrollWidth - document.documentElement.clientWidth`
    );
    assert.ok(desktopOverflow <= 1, `Desktop horizontal overflow: ${desktopOverflow}px`);
    await saveScreenshot(client, screenshotsDir, '01-desktop-dashboard-light.png');

    // Toggle Dark Theme and verify data-theme
    await client.eval(`(() => {
      const btns = Array.from(document.querySelectorAll('button'));
      const btn = btns.find((b) => /dark|light/i.test(b.textContent || '') || /theme/i.test(b.getAttribute('aria-label') || ''));
      if (btn) btn.click();
    })()`);
    await new Promise((r) => setTimeout(r, 250));
    const darkTheme = await client.eval(`document.documentElement.getAttribute('data-theme')`);
    assert.equal(darkTheme, 'dark', `Expected dark theme after toggle, got ${darkTheme}`);
    await saveScreenshot(client, screenshotsDir, '02-desktop-dashboard-dark.png');

    // 2. Navigate across every sidebar page and assert no errors/overflow
    const navPages = [
      'Notifications',
      'Scheduling',
      'Fallback Policies',
      'Templates',
      'Providers',
      'Analytics',
      'Logs',
      'Settings',
    ];
    for (const label of navPages) {
      await client.eval(`(() => {
        const nav = document.querySelector('nav[aria-label="Main navigation"]');
        const btn = Array.from(nav.querySelectorAll('button')).find((b) => (b.textContent || '').includes(${JSON.stringify(label)}));
        if (!btn) throw new Error('Missing nav button: ' + ${JSON.stringify(label)});
        btn.click();
      })()`);
      await new Promise((r) => setTimeout(r, 250));
      const overflow = await client.eval(
        `document.documentElement.scrollWidth - document.documentElement.clientWidth`
      );
      assert.ok(overflow <= 1, `Horizontal overflow on "${label}": ${overflow}px`);
      if (label === 'Providers') {
        await saveScreenshot(client, screenshotsDir, '03-desktop-providers-dark.png');
      }
      if (label === 'Settings') {
        const hasSecretLeak = await client.eval(
          `document.body.innerText.includes('re_super_secret') || document.body.innerText.includes('pingu_dev_key')`
        );
        assert.equal(hasSecretLeak, false, 'Settings page must not display stored plaintext API key');
      }
    }

    // 3. Run Live Fallback Simulator Scenario C (Email -> SMS -> WhatsApp) against real backend
    await client.eval(`(() => {
      const nav = document.querySelector('nav[aria-label="Main navigation"]');
      const btn = Array.from(nav.querySelectorAll('button')).find((b) => (b.textContent || '').includes('Simulator'));
      if (!btn) throw new Error('Missing Simulator nav button');
      btn.click();
    })()`);
    await waitForCondition(
      () => client.eval(`document.body.innerText.includes('Run Scenario')`),
      'Simulator page loaded'
    );

    // Select Scenario C (Email fails -> SMS fails -> WhatsApp succeeds)
    await client.eval(`(() => {
      const els = Array.from(document.querySelectorAll('button, [role="button"], label, div'));
      const card = els.find((el) =>
        el.tagName === 'BUTTON' && /Email.*SMS.*WhatsApp/i.test(el.textContent || '') && el.textContent.length < 180
      );
      if (card) card.click();
    })()`);
    await client.eval(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find((b) => (b.textContent || '').trim() === 'Run Scenario');
      if (!btn) throw new Error('Run Scenario button not found');
      btn.click();
    })()`);

    await waitForCondition(
      async () => {
        const res = await ctx.app.inject({
          method: 'GET',
          url: '/v1/simulator/runs',
          headers: { authorization: 'Bearer pingu_dev_key' },
        });
        const items = res.json().items ?? [];
        return items.length > 0 && items[0].status === 'DELIVERED';
      },
      'Simulator run persisted as DELIVERED in SQLite',
      10_000
    );

    const runsJson = (
      await ctx.app.inject({
        method: 'GET',
        url: '/v1/simulator/runs',
        headers: { authorization: 'Bearer pingu_dev_key' },
      })
    ).json();
    const latestRun = runsJson.items[0];
    assert.equal(latestRun.status, 'DELIVERED');
    const detailRes = await ctx.app.inject({
      method: 'GET',
      url: `/v1/notifications/${latestRun.id}`,
      headers: { authorization: 'Bearer pingu_dev_key' },
    });
    assert.equal(detailRes.statusCode, 200);
    const detail = detailRes.json();
    assert.equal(detail.status, 'DELIVERED');
    assert.ok(Array.isArray(detail.attempts) && detail.attempts.length >= 1, 'Expected persisted delivery attempts');

    await new Promise((r) => setTimeout(r, 400));
    await saveScreenshot(client, screenshotsDir, '04-desktop-simulator-dark.png');

    // Switch back to Light theme for Tablet & Mobile checks
    await client.eval(`(() => {
      const btns = Array.from(document.querySelectorAll('button'));
      const btn = btns.find((b) => /light|dark/i.test(b.textContent || '') || /theme/i.test(b.getAttribute('aria-label') || ''));
      if (btn) btn.click();
      const nav = document.querySelector('nav[aria-label="Main navigation"]');
      const dash = Array.from(nav.querySelectorAll('button')).find((b) => (b.textContent || '').includes('Dashboard'));
      if (dash) dash.click();
    })()`);
    await new Promise((r) => setTimeout(r, 250));

    // 4. Tablet viewport (768x1024)
    await client.send('Emulation.setDeviceMetricsOverride', {
      width: 768,
      height: 1024,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await new Promise((r) => setTimeout(r, 250));
    const tabletOverflow = await client.eval(
      `document.documentElement.scrollWidth - document.documentElement.clientWidth`
    );
    assert.ok(tabletOverflow <= 1, `Tablet horizontal overflow: ${tabletOverflow}px`);
    await saveScreenshot(client, screenshotsDir, '05-tablet-dashboard-light.png');

    // 5. Mobile viewport (390x844) + Sidebar toggle check
    await client.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await new Promise((r) => setTimeout(r, 250));
    const mobileOverflow = await client.eval(
      `document.documentElement.scrollWidth - document.documentElement.clientWidth`
    );
    assert.ok(mobileOverflow <= 1, `Mobile horizontal overflow: ${mobileOverflow}px`);
    await saveScreenshot(client, screenshotsDir, '06-mobile-dashboard-light.png');

    await client.eval(`document.querySelector('button[aria-label="Toggle navigation"]').click()`);
    await new Promise((r) => setTimeout(r, 250));
    const sidebarOpen = await client.eval(`Boolean(document.querySelector('.sidebar.open'))`);
    assert.equal(sidebarOpen, true, 'Expected mobile sidebar to open on toggle');
    await saveScreenshot(client, screenshotsDir, '07-mobile-nav-open.png');

    assert.equal(pageErrors.length, 0, `Uncaught page errors:\n${pageErrors.join('\n')}`);
    assert.equal(consoleErrors.length, 0, `Console errors:\n${consoleErrors.join('\n')}`);
    assert.equal(badResponses.length, 0, `Unexpected >=400 responses:\n${badResponses.join('\n')}`);

    console.log('✓ Real Chromium E2E & responsive QA passed');
    console.log(`  - Checked desktop (1440x900 dark+light), tablet (768x1024), mobile (390x844)`);
    console.log(`  - Verified all 10 routes, zero console/page errors, zero >=400 API responses`);
    console.log(`  - Verified Live Simulator end-to-end persistence (${latestRun.id} -> ${latestRun.status})`);
    if (screenshotsDir) {
      console.log(`  - Screenshots saved to: ${screenshotsDir}`);
    }
  } finally {
    await client.close().catch(() => {});
    chrome.proc.kill('SIGTERM');
    await ctx.app.close().catch(() => {});
    fs.rmSync(chrome.profileDir, { recursive: true, force: true });
    fs.rmSync(tmpDbDir, { recursive: true, force: true });
    for (const k of Object.keys(process.env)) {
      if (!(k in prevEnv)) delete process.env[k];
    }
    Object.assign(process.env, prevEnv);
  }
}

run().catch((err) => {
  console.error('✗ E2E browser QA failed:', err);
  process.exit(1);
});
