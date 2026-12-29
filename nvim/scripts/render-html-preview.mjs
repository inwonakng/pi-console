import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [browser, output, theme, widthArg, scaleArg] = process.argv.slice(2);
const width = Number(widthArg);
const deviceScaleFactor = Number(scaleArg);
const input = readFileSync(0);
if (!browser || !output || !['light', 'dark'].includes(theme) ||
    !Number.isSafeInteger(width) || width < 1 || width > 800 ||
    !Number.isFinite(deviceScaleFactor) || deviceScaleFactor <= 0 || input.length > 65536) {
  throw new Error('Invalid HTML preview input');
}
const html = input.toString('utf8');
const csp = "default-src 'none'; style-src 'unsafe-inline'; img-src data:";
const fullDocument = /^(?:<!doctype|<html)/i.test(html.trimStart());
const css = fullDocument ? '' : readFileSync(new URL('../../web/html-preview.css', import.meta.url), 'utf8');
const document = fullDocument ? html : `<!doctype html><html data-theme="${theme}"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><style>${css}</style></head><body>${html}</body></html>`;
const profile = mkdtempSync(join(tmpdir(), 'ubipi-html-preview-'));
const chrome = spawn(browser, [
  '--headless', '--remote-debugging-pipe', `--user-data-dir=${profile}`,
  '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
  '--disable-component-update', '--disable-sync', '--disable-domain-reliability',
  '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND', 'about:blank',
], { stdio: ['ignore', 'ignore', 'inherit', 'pipe', 'pipe'] });
const [commands, replies] = chrome.stdio.slice(3);
const events = new EventEmitter();
const pending = new Map();
let id = 0;
let buffered = '';
let fail;
const failed = new Promise((_, reject) => { fail = reject; });
const closed = new Promise(resolve => chrome.once('close', (code, signal) => {
  fail(new Error(`Headless Chrome exited (${code ?? signal})`));
  resolve();
}));
const timer = setTimeout(() => fail(new Error('HTML preview timed out')), 12000);
const terminate = () => fail(new Error('HTML preview cancelled'));
process.once('SIGTERM', terminate);
chrome.on('error', fail);
commands.on('error', fail);
replies.on('error', fail);
replies.setEncoding('utf8');
replies.on('data', chunk => {
  buffered += chunk;
  let end;
  while ((end = buffered.indexOf('\0')) !== -1) {
    const message = JSON.parse(buffered.slice(0, end));
    buffered = buffered.slice(end + 1);
    const request = pending.get(message.id);
    if (request) {
      pending.delete(message.id);
      if (message.error) request.reject(new Error(message.error.message));
      else request.resolve(message.result);
    } else if (message.method) {
      events.emit(message.method, message.params, message.sessionId);
    }
  }
});

function send(method, params = {}, sessionId) {
  return new Promise((resolve, reject) => {
    pending.set(++id, { resolve, reject });
    commands.write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
  });
}

async function render() {
  const url = 'https://ubipi-html-preview.invalid/';
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const page = (method, params) => send(method, params, sessionId);
  await page('Page.enable');
  await page('Emulation.setScriptExecutionDisabled', { value: true });
  await page('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
  await page('Emulation.setDeviceMetricsOverride', { width, height: 1, deviceScaleFactor, mobile: false });
  await page('Emulation.setScrollbarsHidden', { hidden: true });
  // No preview URL is fetched. Only the synthetic top-level response is allowed;
  // the response CSP also applies before a full document can supply any markup.
  events.on('Fetch.requestPaused', ({ requestId, request, resourceType }, session) => {
    if (session !== sessionId) return;
    const response = request.url === url && resourceType === 'Document'
      ? page('Fetch.fulfillRequest', { requestId, responseCode: 200, responseHeaders: [
        { name: 'Content-Type', value: 'text/html; charset=utf-8' },
        { name: 'Content-Security-Policy', value: `${csp}; sandbox; base-uri 'none'; form-action 'none'` },
        { name: 'X-DNS-Prefetch-Control', value: 'off' },
      ], body: Buffer.from(document).toString('base64') })
      : page('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
    response.catch(fail);
  });
  await page('Fetch.enable');
  const loaded = new Promise(resolve => events.on('Page.loadEventFired', (_, session) => {
    if (session === sessionId) resolve();
  }));
  const navigation = await page('Page.navigate', { url });
  if (navigation.errorText) throw new Error(navigation.errorText);
  await loaded;
  // The root scrollHeight includes the viewport itself. Measure the body
  // instead, as the web preview does, so short cards leave no extra padding.
  const { result, exceptionDetails } = await page('Runtime.evaluate', { returnByValue: true, expression: `(() => {
    const body = document.body;
    if (!body) return document.documentElement.scrollHeight;
    const bounds = body.getBoundingClientRect();
    const margin = parseFloat(getComputedStyle(body).marginBottom) || 0;
    return Math.min(16384, Math.max(1, Math.ceil(bounds.top + Math.max(bounds.height, body.scrollHeight) + margin)));
  })()` });
  const height = result.value;
  if (exceptionDetails || !Number.isSafeInteger(height) || height < 1 || height > 16384) {
    throw new Error('Could not measure HTML preview');
  }
  const { data } = await page('Page.captureScreenshot', {
    format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width, height, scale: 1 },
  });
  writeFileSync(output, Buffer.from(data, 'base64'));
}

try {
  await Promise.race([render(), failed]);
} finally {
  clearTimeout(timer);
  process.off('SIGTERM', terminate);
  chrome.kill('SIGKILL');
  await closed;
  rmSync(profile, { recursive: true, force: true });
}
