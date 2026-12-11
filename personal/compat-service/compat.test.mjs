import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { adaptRequest, rewriteResponse, shortId, GeminiSse, patchCatalog, selfCheck } from './core.mjs';
import { createProxy } from './proxy.mjs';
import { replaceEndpoint, reconcileProviders, reconcileCatalog } from './guard.mjs';

const signed = `call_probe_ts${'签名_signature'.repeat(80)}`;
const item = () => ({ type: 'function_call', id: signed, call_id: signed, name: 'probe', arguments: '{"call_id":"literal data"}' });
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-switch-keepalive-test-'));
process.on('exit', () => fs.rmSync(temporary, { recursive: true, force: true }));

test('changing gateway origin never forwards a replacement credential to the old origin', async t => {
  const file = path.join(temporary, 'rotating-auth.json');
  fs.writeFileSync(file, JSON.stringify({ api_key: 'synthetic-old', base_url: 'https://gateway.example.invalid/v1' }));
  const proxy = createProxy({ upstream: 'https://gateway.example.invalid/v1', credentialPath: file, log: () => {} });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => { proxy.closeAllConnections(); proxy.close(); });
  fs.writeFileSync(file, JSON.stringify({ api_key: 'synthetic-replacement', base_url: 'https://different.example.invalid/v1' }));
  const response = await fetch(`http://127.0.0.1:${proxy.address().port}/v1/responses`, { method: 'POST', headers: { authorization: 'Bearer synthetic-replacement' }, body: '{}' });
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error.message, 'gateway_configuration_changed_restart_required');
});

test('description remains complete, UTF-8 safe and idempotent across namespace/custom tools', () => {
  const description = '中文说明🙂'.repeat(70000) + '\nTAIL_TOOL_529';
  const originalHistory = [{ type: 'message', role: 'user', content: 'Keep input unchanged.' }];
  const body = { model: 'ccs-newapi/vertex/GEMINI-3.7-flash', instructions: 'existing', input: originalHistory,
    tools: [{ type: 'namespace', name: 'group', tools: [{ type: 'custom', name: 'exec', description, format: { type: 'text' } }] }] };
  assert.equal(adaptRequest(body).descriptions, 1);
  assert.equal(body.input, originalHistory);
  assert(body.tools[0].tools[0].description.length < 8192);
  const documents = JSON.parse(body.instructions.split('\n').at(-1));
  assert.equal(documents[0].description, description);
  assert.equal(documents[0].path, '/tools/0/tools/0/description');
  const first = structuredClone(body); assert.equal(adaptRequest(body).descriptions, 0); assert.deepEqual(body, first);
  for (const model of ['openai/gpt-6.1-sol', 'SkyWalk/claude-sonnet-5', 'gemini-channel/gpt-6']) {
    const other = { ...structuredClone(first), model, tools: [{ type: 'function', description }] };
    const before = structuredClone(other); adaptRequest(other); assert.deepEqual(other, before);
  }
});

test('schema expansion is scoped, transactional and preserves literal data', () => {
  const params = { type: 'object', $defs: { value: {} }, properties: { data: { type: 'object', additionalProperties: { $ref: '#/$defs/value' } } }, default: { $ref: 'literal' } };
  const body = { model: 'vertex/gemini-test', tools: [{ type: 'namespace', tools: [{ type: 'function', parameters: params }] }] };
  assert.equal(adaptRequest(body).schemas, 1); assert.equal(params.properties.data.additionalProperties, true); assert.equal(params.default.$ref, 'literal');
  for (const ref of ['https://untrusted.invalid/schema', '#/$defs/missing', '#/$defs/cycle']) {
    const parameters = { $defs: { cycle: { $ref: '#/$defs/cycle' } }, additionalProperties: { $ref: ref } };
    const before = structuredClone(parameters); adaptRequest({ model: 'gemini-test', tools: [{ type: 'function', parameters }] }); assert.deepEqual(parameters, before);
  }
  const conjunction = { $defs: { s: { type: 'string' } }, additionalProperties: { $ref: '#/$defs/s', maxLength: 2 } };
  adaptRequest({ model: 'gemini-test', tools: [{ type: 'function', parameters: conjunction }] });
  assert.deepEqual(conjunction.additionalProperties, { allOf: [{ type: 'string' }, { maxLength: 2 }] });
});

test('call IDs survive stateless replay; text and different item IDs are untouched', () => {
  for (const type of ['function_call', 'custom_tool_call']) {
    const value = { ...item(), type }; assert.equal(rewriteResponse(value), 1); assert.equal(value.id, signed); assert.equal(value.call_id, shortId(signed));
    const body = { model: 'vertex/gemini-test', input: [value, { type: type + '_output', call_id: value.call_id, output: 'ok' }] };
    assert.equal(adaptRequest(body).restored, 2); assert.equal(body.input[1].call_id, signed);
  }
  const value = { output: [{ type: 'message', content: [{ text: signed }] }, { ...item(), id: 'different' }] };
  const before = structuredClone(value); assert.equal(rewriteResponse(value), 0); assert.deepEqual(value, before);
  assert.equal(selfCheck(), true);
});

test('fragmented SSE preserves comments, Unicode, terminal tail, event metadata and all ID locations', async () => {
  const event = { type: 'response.output_item.done', item: item() };
  const raw = Buffer.from(`: 心跳🙂\r\n\r\nevent: response.output_item.done\r\nid: event-1\r\ndata: ${JSON.stringify(event)}\r\n\r\ndata: ${JSON.stringify({ type: 'response.completed', response: { output: [item()] } })}\n\ndata: [DONE]`);
  const fragmented = [...raw].map(n => Buffer.from([n]));
  const parts = []; for await (const chunk of Readable.from(fragmented).pipe(new GeminiSse())) parts.push(chunk);
  const result = Buffer.concat(parts).toString();
  assert(result.includes(': 心跳🙂\r\n\r\n')); assert(result.includes('id: event-1')); assert(result.endsWith('data: [DONE]'));
  const events = result.split(/\r\n\r\n|\n\n/).flatMap(block => block.split(/\r?\n/).filter(l => l.startsWith('data: {')).map(l => JSON.parse(l.slice(6))));
  assert.equal(events[0].item.id, signed); assert.equal(events[0].item.call_id, shortId(signed)); assert.equal(events[1].response.output[0].call_id, shortId(signed));
});

test('catalog correction preserves every non-Gemini row and unknown fields', () => {
  const rows = [{ slug: 'ccs-newapi/vertex/gemini-test', tool_mode: 'function', extra: { keep: 1 } }, { slug: 'ccs-other/vertex/gemini-test', tool_mode: 'function' }, { slug: 'ccs-newapi/openai/gpt-6', comp_hash: 'native' }];
  const before = structuredClone(rows);
  assert.equal(patchCatalog({ models: rows }, ['ccs-newapi/']).gemini, 1);
  assert.deepEqual(rows.slice(1), before.slice(1)); assert.deepEqual(rows[0].extra, before[0].extra);
  assert.equal(patchCatalog({ models: rows }, ['ccs-newapi/']).changes, 0);
});

test('provider config reconciliation modifies only explicit managed endpoint; restore retains later user edits', () => {
  const databasePath = path.join(temporary, 'providers.db');
  const db = new DatabaseSync(databasePath);
  db.exec('CREATE TABLE providers(id TEXT,app_type TEXT,settings_config TEXT); CREATE TABLE provider_endpoints(id INTEGER,provider_id TEXT,app_type TEXT,url TEXT)');
  const original = { auth: { OPENAI_API_KEY: 'synthetic' }, config: 'model = "gpt-6"\n[model_providers.custom]\nbase_url = "https://gateway.example.invalid/v1" # keep comment\nwire_api = "responses"\n' };
  for (const id of ['managed', 'other']) db.prepare('INSERT INTO providers VALUES(?,?,?)').run(id, 'codex', JSON.stringify(original));
  const config = { databasePath, managedProviderIds: ['managed'], localBaseUrl: 'http://127.0.0.1:15722/v1', upstream: 'https://gateway.example.invalid/v1' };
  assert.equal(reconcileProviders(config).changed, 1); assert.equal(reconcileProviders(config).changed, 0);
  const after = JSON.parse(db.prepare('SELECT settings_config FROM providers WHERE id=?').get('managed').settings_config);
  assert.deepEqual(after.auth, original.auth); assert(after.config.includes('# keep comment')); assert(after.config.includes(config.localBaseUrl));
  assert.equal(db.prepare('SELECT settings_config FROM providers WHERE id=?').get('other').settings_config, JSON.stringify(original));
  after.config += '\n# user addition\n'; db.prepare('UPDATE providers SET settings_config=? WHERE id=?').run(JSON.stringify(after), 'managed');
  assert.equal(reconcileProviders(config, true).changed, 1);
  assert(JSON.parse(db.prepare('SELECT settings_config FROM providers WHERE id=?').get('managed').settings_config).config.endsWith('# user addition\n'));
  assert.equal(replaceEndpoint('base_url="https://other.invalid/v1"', config.upstream, config.localBaseUrl).changes, 0);
  db.close();
});

test('recreated catalog is repaired, including a single-provider directory', () => {
  const catalogPath = path.join(temporary, 'catalog.json'), codexConfigPath = path.join(temporary, 'config.toml');
  const config = { catalogPath, codexConfigPath, localBaseUrl: 'http://127.0.0.1:15722/v1', upstream: 'https://gateway.example.invalid/v1', managedCatalogPrefixes: ['ccs-newapi/'] };
  fs.writeFileSync(codexConfigPath, 'model_provider = "custom"\n[model_providers.custom]\nbase_url = "http://127.0.0.1:15722/v1"\n');
  fs.writeFileSync(catalogPath, JSON.stringify({ models: [{ slug: 'vertex/gemini-test' }, { slug: 'gpt-6', tool_mode: 'native' }] }));
  assert.equal(reconcileCatalog(config).gemini, 1); assert.equal(JSON.parse(fs.readFileSync(catalogPath)).models[0].tool_mode, 'code_mode_only');
  assert.equal(JSON.parse(fs.readFileSync(catalogPath)).models[1].tool_mode, 'native');
});

test('HTTP relay: unchanged GPT/Claude bytes, Gemini SSE/JSON, compression, ID replay, redirect refusal and auth', async t => {
  const credentialPath = path.join(temporary, 'auth.json'); fs.writeFileSync(credentialPath, JSON.stringify({ api_key: 'synthetic-test-key' }));
  const captured = [];
  const upstream = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const data = JSON.parse(raw); captured.push({ raw, data, headers: req.headers });
    if (data.redirect) { res.writeHead(307, { location: 'https://untrusted.invalid/' }); return res.end(); }
    if (!data.model.includes('gemini-')) { res.writeHead(200, { 'content-type': 'application/json', 'x-preserve': 'yes' }); return res.end(' { "unchanged" : true }\n'); }
    if (data.stream) {
      const output = Buffer.from(`data: ${JSON.stringify({ type: 'response.output_item.done', item: item() })}\n\ndata: [DONE]\n\n`);
      res.writeHead(200, { 'content-type': 'text/event-stream', ...(data.compressed ? { 'content-encoding': 'gzip' } : {}) });
      return res.end(data.compressed ? zlib.gzipSync(output) : output);
    }
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ output: [item()] }));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const proxy = createProxy({ upstream: `http://127.0.0.1:${upstream.address().port}/v1`, credentialPath, testOnly: true, log: () => {} });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => { proxy.closeAllConnections(); proxy.close(); upstream.closeAllConnections(); upstream.close(); });
  const endpoint = `http://127.0.0.1:${proxy.address().port}/v1/responses`;
  const send = (body, authorized = true) => fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json', ...(authorized ? { authorization: 'Bearer synthetic-test-key' } : {}) }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  for (const model of ['openai/gpt-6', 'SkyWalk/claude-sonnet-5']) {
    const body = ` { "model" : "${model}", "input" : "hello" }\n`;
    const response = await send(body); assert.equal(await response.text(), ' { "unchanged" : true }\n'); assert.equal(captured.at(-1).raw, body); assert.equal(response.headers.get('x-preserve'), 'yes');
    assert.equal(captured.at(-1).headers.authorization, 'Bearer synthetic-test-key');
    assert.equal(captured.at(-1).headers['x-bf-vk'], undefined);
  }
  const response = await send({ model: 'vertex/gemini-test', tools: [{ type: 'custom', name: 'exec', description: 'x'.repeat(20000) }] });
  const returned = (await response.json()).output[0]; assert.equal(returned.call_id, shortId(signed)); assert(captured.at(-1).data.instructions.includes('x'.repeat(20000)));
  await send({ model: 'vertex/gemini-test', input: [returned, { type: 'function_call_output', call_id: returned.call_id, output: 'OK' }] });
  assert.equal(captured.at(-1).data.input[1].call_id, signed);
  for (const compressed of [false, true]) {
    const streamed = await send({ model: 'vertex/gemini-test', stream: true, compressed }); const text = await streamed.text(); assert(text.includes(shortId(signed))); assert(!streamed.headers.get('content-encoding'));
  }
  assert.equal((await send({ model: 'gpt-6', redirect: true })).status, 502);
  const count = captured.length; assert.equal((await send({ model: 'gpt-6' }, false)).status, 401); assert.equal(captured.length, count);
  assert.throws(() => createProxy({ upstream: 'https://untrusted.invalid/v1', credentialPath }), /not_authorized/);
});
