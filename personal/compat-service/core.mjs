import { createHash } from 'node:crypto';
import { Transform } from 'node:stream';

export const isGemini = model => typeof model === 'string' && model.trim().split('/').at(-1).toLowerCase().startsWith('gemini-');
const clone = value => structuredClone(value);
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const maps = ['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas', 'dependencies'];
const arrays = ['allOf', 'anyOf', 'oneOf', 'prefixItems'];
const values = ['items', 'additionalItems', 'unevaluatedItems', 'contains', 'additionalProperties', 'unevaluatedProperties', 'propertyNames', 'not', 'if', 'then', 'else', 'contentSchema'];

function visit(schema, callback) {
  if (!object(schema)) return;
  for (const [key, value] of Object.entries(schema)) {
    if (maps.includes(key) && object(value)) for (const k of Object.keys(value)) value[k] = callback(value[k]);
    else if ((arrays.includes(key) || key === 'items') && Array.isArray(value)) schema[key] = value.map(callback);
    else if (values.includes(key)) schema[key] = callback(value);
  }
}

function pointer(root, reference) {
  if (reference === '#') return root;
  if (!reference.startsWith('#/')) throw new Error('unsupported_ref');
  let node = root;
  for (const part of reference.slice(2).split('/')) {
    if (/~(?![01])/u.test(part)) throw new Error('bad_pointer');
    const key = part.replaceAll('~1', '/').replaceAll('~0', '~');
    if ((!object(node) && !Array.isArray(node)) || !Object.hasOwn(node, key)) throw new Error('missing_ref');
    node = node[key];
  }
  if (!object(node) && typeof node !== 'boolean') throw new Error('invalid_ref');
  return node;
}

function inline(schema, root, stack, budget, depth = 0) {
  if (depth >= 64 || --budget.remaining < 0 || (object(schema) && Object.hasOwn(schema, '$id'))) throw new Error('ref_budget_or_scope');
  let result = clone(schema);
  if (object(result) && Object.hasOwn(result, '$ref')) {
    const ref = result.$ref;
    if (typeof ref !== 'string' || stack.includes(ref)) throw new Error('cyclic_ref');
    const expanded = inline(pointer(root, ref), root, [...stack, ref], budget, depth + 1);
    budget.refs++;
    delete result.$ref;
    if (Object.keys(result).length === 0 || expanded === false) return expanded;
    visit(result, child => inline(child, root, stack, budget, depth + 1));
    if (expanded === true || (object(expanded) && Object.keys(expanded).length === 0)) return result;
    return { allOf: [expanded, result] };
  }
  visit(result, child => inline(child, root, stack, budget, depth + 1));
  return result;
}

function schemaCompat(schema, root, stats, isRoot = false) {
  if (!object(schema) || (!isRoot && Object.hasOwn(schema, '$id'))) return schema;
  if (Object.hasOwn(schema, 'additionalProperties')) {
    const budget = { remaining: 8192, refs: 0 };
    try {
      let expanded = inline(schema.additionalProperties, root, [], budget);
      if (budget.refs) {
        if (object(expanded) && Object.keys(expanded).length === 0) expanded = true;
        schema.additionalProperties = expanded;
        stats.schemas++;
      }
    } catch { stats.unresolved++; }
  }
  visit(schema, child => schemaCompat(child, root, stats));
  return schema;
}

function toolCompat(tool, path, documents, stats, moveDescriptions) {
  if (!object(tool) || !['function', 'custom', 'namespace'].includes(tool.type)) return;
  if (moveDescriptions && typeof tool.description === 'string' && Buffer.byteLength(tool.description) > 8192) {
    const field = `${path}/description`;
    documents.push({ path: field, name: tool.name ?? null, description: tool.description });
    let summary = '';
    for (const char of tool.description.split('\n\n')[0]) {
      if (Buffer.byteLength(summary) + Buffer.byteLength(char) > 1024) break;
      summary += char;
    }
    tool.description = `${summary}\n\nFull description (including all nested tool APIs, if any) is in the complete tool documentation in instructions, path ${field}. Read it before calling this tool.`;
    stats.descriptions++;
  }
  if (tool.type === 'function' && object(tool.parameters)) schemaCompat(tool.parameters, clone(tool.parameters), stats, true);
  if (tool.type === 'namespace' && Array.isArray(tool.tools)) tool.tools.forEach((child, i) => toolCompat(child, `${path}/tools/${i}`, documents, stats, moveDescriptions));
}

export const shortId = original => `call_ccsg_${createHash('sha256').update(original).digest('hex')}`;
const call = item => object(item) && ['function_call', 'custom_tool_call'].includes(item.type);

export function rewriteResponse(value) {
  let count = 0;
  function shorten(item) {
    if (call(item) && typeof item.call_id === 'string' && item.id === item.call_id && Buffer.byteLength(item.call_id) > 128) {
      item.call_id = shortId(item.call_id); count++;
    }
  }
  if (call(value)) shorten(value);
  else if (object(value)) {
    shorten(value.item);
    if (Array.isArray(value.output)) value.output.forEach(shorten);
    if (Array.isArray(value.response?.output)) value.response.output.forEach(shorten);
  }
  return count;
}

export function adaptRequest(body) {
  const stats = { schemas: 0, unresolved: 0, descriptions: 0, restored: 0 };
  if (!object(body) || !isGemini(body.model)) return stats;
  const items = Array.isArray(body.input) ? body.input : [];
  const originals = new Map();
  for (const item of items) if (call(item) && typeof item.id === 'string' && Buffer.byteLength(item.id) > 128 && shortId(item.id) === item.call_id) originals.set(item.call_id, item.id);
  for (const item of items) if ((call(item) || ['function_call_output', 'custom_tool_call_output'].includes(item?.type)) && originals.has(item.call_id)) {
    item.call_id = originals.get(item.call_id); stats.restored++;
  }
  const documents = [];
  const moveDescriptions = body.instructions == null || typeof body.instructions === 'string';
  if (Array.isArray(body.tools)) body.tools.forEach((tool, i) => toolCompat(tool, `/tools/${i}`, documents, stats, moveDescriptions));
  if (documents.length) body.instructions = `${body.instructions ?? ''}\n\n[CC Switch: complete tool documentation]\nThe following JSON records contain the full original descriptions of tools whose inline descriptions were shortened for transport. Use these complete descriptions, including nested tool signatures and runtime rules, when calling those tools. Each path identifies the original request field.\n${JSON.stringify(documents)}`;
  return stats;
}

function rewriteBlock(buffer) {
  const raw = buffer.toString('utf8');
  const lines = raw.split(/\r\n|\n|\r/);
  const data = lines.filter(line => /^data(?::|$)/.test(line)).map(line => line === 'data' ? '' : line.slice(5).replace(/^ /, '')).join('\n');
  let parsed;
  try { parsed = JSON.parse(data); } catch { return buffer; }
  if (!rewriteResponse(parsed)) return buffer;
  let written = false;
  const result = [];
  for (const line of lines) {
    if (/^data(?::|$)/.test(line)) {
      if (!written) result.push(`data: ${JSON.stringify(parsed)}`);
      written = true;
    } else result.push(line);
  }
  return Buffer.from(result.join('\n'));
}

export class GeminiSse extends Transform {
  constructor() { super(); this.pending = Buffer.alloc(0); }
  _transform(chunk, encoding, done) {
    this.pending = Buffer.concat([this.pending, chunk]);
    if (this.pending.length > 64 * 1024 * 1024) return done(new Error('sse_frame_too_large'));
    let match;
    while ((match = /\r\n\r\n|\n\n|\r\r/.exec(this.pending.toString('latin1')))) {
      const body = this.pending.subarray(0, match.index);
      const separator = this.pending.subarray(match.index, match.index + match[0].length);
      this.push(Buffer.concat([rewriteBlock(body), separator]));
      this.pending = this.pending.subarray(match.index + match[0].length);
    }
    done();
  }
  _flush(done) { if (this.pending.length) this.push(rewriteBlock(this.pending)); done(); }
}

export function patchCatalog(catalog, prefixes, allowRaw = false) {
  if (!object(catalog) || !Array.isArray(catalog.models) || catalog.models.some(r => !object(r) || typeof r.slug !== 'string')) throw new Error('unknown_catalog_format');
  let changes = 0, gemini = 0;
  for (const row of catalog.models) {
    if (!isGemini(row.slug) || !(prefixes.some(p => row.slug.startsWith(p)) || (allowRaw && !row.slug.startsWith('ccs-')))) continue;
    gemini++;
    const fields = { tool_mode: 'code_mode_only', supports_search_tool: false, comp_hash: 'cc-switch-code_mode_only' };
    for (const [key, value] of Object.entries(fields)) if (row[key] !== value) { row[key] = value; changes++; }
  }
  return { changes, gemini, total: catalog.models.length };
}

export function selfCheck() {
  const original = `call_selfcheck_ts${'signature'.repeat(80)}`;
  const item = { type: 'function_call', id: original, call_id: original, name: 'local_check', arguments: '{}' };
  if (rewriteResponse(item) !== 1 || item.id !== original || item.call_id.length !== 74) throw new Error('call_id_selfcheck');
  const body = { model: 'vertex/gemini-local-check', input: [item, { type: 'function_call_output', call_id: item.call_id, output: 'local_only' }] };
  if (adaptRequest(body).restored !== 2 || body.input[1].call_id !== original) throw new Error('restore_selfcheck');
  return true;
}
