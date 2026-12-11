import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import { timingSafeEqual } from 'node:crypto';
import { pipeline } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { adaptRequest, isGemini, rewriteResponse, GeminiSse, selfCheck } from './core.mjs';
import { settings, stateDir, atomicWrite, event } from './runtime.mjs';

const hop = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
function clean(headers) {
  const excluded = new Set([...hop, ...String(headers.connection ?? '').toLowerCase().split(',').map(v => v.trim())]);
  return Object.fromEntries(Object.entries(headers).filter(([k]) => !excluded.has(k.toLowerCase())));
}
const equal = (a, b) => typeof a === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export function createProxy(options) {
  const { port, credentialPath, testOnly = false, log = event } = options;
  let upstream = new URL(options.upstream);
  const credentialConfig = JSON.parse(fs.readFileSync(credentialPath, 'utf8'));
  const allowed = credentialConfig.base_url ? new URL(credentialConfig.base_url) : null;
  const trusted = allowed && upstream.href.replace(/\/$/, '') === allowed.href.replace(/\/$/, '');
  if (!(trusted && upstream.protocol === 'https:' && !upstream.search && !upstream.hash && !upstream.username && !upstream.password)) {
    if (!(testOnly && upstream.protocol === 'http:' && upstream.hostname === '127.0.0.1')) throw new Error('upstream_not_authorized');
  }
  const agent = upstream.protocol === 'https:' ? new https.Agent({ keepAlive: true, maxSockets: 64 }) : new http.Agent({ keepAlive: true, maxSockets: 32 });
  let active = 0;
  const started = Date.now();
  const server = http.createServer(async (req, res) => {
    if (req.url === '/healthz' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      return res.end(JSON.stringify({ service: 'cc-switch-compat', version: 1, pid: process.pid, uptime_seconds: Math.floor((Date.now() - started) / 1000), active_requests: active, self_check: selfCheck() }));
    }
    const reject = (status, code) => {
      if (!res.headersSent) { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { type: 'cc_switch_compat', message: code } })); }
      else res.destroy();
    };
    if (!req.url?.startsWith('/v1/') || req.url.startsWith('//') || req.url.includes('\\')) return reject(404, 'unknown_local_path');
    let credentials;
    try { credentials = JSON.parse(fs.readFileSync(credentialPath, 'utf8')); } catch { return reject(503, 'gateway_credential_unavailable'); }
    if (!testOnly) {
      try {
        if (new URL(credentials.base_url).href.replace(/\/$/, '') !== upstream.href.replace(/\/$/, '')) return reject(503, 'gateway_configuration_changed_restart_required');
      } catch { return reject(503, 'gateway_configuration_invalid'); }
    }
    if (typeof credentials.api_key !== 'string' || !credentials.api_key) return reject(503, 'gateway_credential_unavailable');
    if (!equal(req.headers.authorization, `Bearer ${credentials.api_key}`) && !equal(req.headers['x-bf-vk'], credentials.api_key) && !equal(req.headers['x-api-key'], credentials.api_key)) return reject(401, 'local_gateway_auth_required');
    const chunks = [];
    let size = 0;
    try {
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 64 * 1024 * 1024) return reject(413, 'request_too_large');
        chunks.push(chunk);
      }
    } catch { return; }
    let raw = Buffer.concat(chunks), gemini = false;
    const route = req.url.split('?')[0];
    if (req.method === 'POST' && ['/v1/responses', '/v1/responses/compact'].includes(route)) {
      if (req.headers['content-encoding'] && req.headers['content-encoding'] !== 'identity') return reject(415, 'compressed_request_unsupported');
      let body;
      try { body = JSON.parse(raw.toString('utf8')); } catch { return reject(400, 'invalid_json_request'); }
      gemini = isGemini(body.model);
      if (gemini) {
        let stats;
        try { stats = adaptRequest(body); } catch { return reject(422, 'unsupported_gemini_request_shape'); }
        if (stats.schemas || stats.descriptions || stats.restored) raw = Buffer.from(JSON.stringify(body));
        if (Object.values(stats).some(n => n > 0)) log('gemini_request_adapted', stats);
      }
    }
    const target = new URL(upstream.origin);
    // Treat the incoming URL strictly as an origin-form path, never a destination.
    target.pathname = upstream.pathname.replace(/\/$/, '') + req.url.split('?')[0].slice(3);
    target.search = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
    const headers = clean(req.headers);
    delete headers.host;
    for (const key of ['authorization', 'x-api-key', 'x-bf-vk', 'cookie', 'x-forwarded-host', 'x-forwarded-proto']) delete headers[key];
    headers.authorization = `Bearer ${credentials.api_key}`;
    // Live gateway verification: Bearer is accepted; adding x-bf-vk selects
    // a different credential path and returns access_not_found. Do not mix them.
    headers['content-length'] = String(raw.length);
    if (gemini) headers['accept-encoding'] = 'identity';
    active++;
    let finished = false;
    const finish = () => { if (!finished) { finished = true; active--; } };
    const transport = upstream.protocol === 'https:' ? https : http;
    const upstreamRequest = transport.request(target, { method: req.method, headers, agent }, response => {
      const status = response.statusCode ?? 502;
      if (status >= 300 && status < 400) { response.resume(); return reject(502, 'gateway_redirect_refused'); }
      const responseHeaders = clean(response.headers);
      const success = status >= 200 && status < 300;
      if (!gemini || !success) {
        res.writeHead(status, responseHeaders);
        return pipeline(response, res, err => { if (err) log('relay_closed', { code: err.code ?? 'stream_error' }); });
      }
      const type = String(responseHeaders['content-type'] ?? '').toLowerCase();
      const encoding = String(responseHeaders['content-encoding'] ?? 'identity').toLowerCase();
      let decoder;
      if (encoding === 'gzip') decoder = zlib.createGunzip();
      else if (encoding === 'deflate') decoder = zlib.createInflate();
      else if (encoding === 'br') decoder = zlib.createBrotliDecompress();
      else if (encoding !== 'identity') { response.resume(); return reject(502, 'unknown_gateway_encoding'); }
      if (type.includes('text/event-stream')) {
        delete responseHeaders['content-length']; delete responseHeaders['content-encoding']; delete responseHeaders.etag;
        responseHeaders['cache-control'] = 'no-cache';
        res.writeHead(status, responseHeaders);
        const streams = [response, ...(decoder ? [decoder] : []), new GeminiSse(), res];
        pipeline(...streams, err => { if (err) log('gemini_stream_closed', { code: err.code ?? 'stream_error' }); });
      } else if (type.includes('json')) {
        const jsonChunks = []; let bytes = 0;
        const source = decoder ? response.pipe(decoder) : response;
        response.on('error', () => source.destroy());
        source.on('error', () => reject(502, 'gateway_response_read_failed'));
        source.on('data', chunk => {
          bytes += chunk.length;
          if (bytes > 64 * 1024 * 1024) { source.destroy(); reject(502, 'gateway_response_too_large'); } else jsonChunks.push(chunk);
        });
        source.on('end', () => {
          let output = Buffer.concat(jsonChunks);
          try { const value = JSON.parse(output.toString('utf8')); if (rewriteResponse(value)) output = Buffer.from(JSON.stringify(value)); } catch {}
          delete responseHeaders['content-encoding']; delete responseHeaders.etag;
          responseHeaders['content-length'] = String(output.length);
          if (!res.headersSent && !res.destroyed) { res.writeHead(status, responseHeaders); res.end(output); }
        });
      } else { res.writeHead(status, responseHeaders); pipeline(response, res, () => {}); }
    });
    upstreamRequest.setTimeout(300_000, () => upstreamRequest.destroy(new Error('gateway_idle_timeout')));
    const initial = setTimeout(() => upstreamRequest.destroy(new Error('gateway_first_byte_timeout')), 180_000);
    upstreamRequest.once('response', () => clearTimeout(initial));
    upstreamRequest.once('error', err => { clearTimeout(initial); log('gateway_request_failed', { code: err.code ?? 'request_error' }); reject(502, 'gateway_connection_failed'); });
    res.once('close', () => { clearTimeout(initial); finish(); upstreamRequest.destroy(); });
    res.once('finish', finish);
    upstreamRequest.end(raw);
  });
  server.requestTimeout = 900_000;
  server.headersTimeout = 30_000;
  server.keepAliveTimeout = 5_000;
  server.on('clientError', (err, socket) => { if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); });
  server.on('close', () => agent.destroy());
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    selfCheck();
    const config = settings();
    const server = createProxy(config);
    server.listen(config.port, '127.0.0.1', () => {
      atomicWrite(path.join(stateDir, 'proxy.json'), { pid: process.pid, port: config.port, started_at: new Date().toISOString() });
      event('proxy_started', { pid: process.pid, port: config.port });
    });
    server.on('error', err => { event('proxy_failed', { code: err.code ?? 'server_error' }); process.exit(1); });
    process.on('SIGTERM', () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); });
  } catch { event('proxy_start_failed'); process.exit(1); }
}
