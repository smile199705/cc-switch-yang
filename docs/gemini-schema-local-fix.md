# Gemini tool schema compatibility fix

Base: CC Switch v4.0.31 (`3c76d3bda670297dd8c27d7d9be9b18a4c9143f5`).

Codex Desktop can declare a free-form JSON object with
`additionalProperties: {"$ref":"#/$defs/JsonValue"}` and `$defs.JsonValue = {}`.
The tested Gemini gateway rejects that reference with HTTP 400. Its equivalent
`additionalProperties: true` succeeds.

The native Responses forwarding path now resolves local references inside
`additionalProperties` only when the final outbound model component starts
with `gemini-` (case insensitive). It supports names prefixed by gateway
providers, and both ordinary and namespaced function tools. References retain
their per-function root. Reference siblings keep conjunction semantics;
booleans and all other schema positions are preserved. Cyclic, missing,
external, overly large or scope-changing references are kept unchanged and
reported by counts without recording request contents. Official Codex providers
skip this compatibility step.

The patch does not change model catalogs, routing, authentication, tool names,
tool counts, response handling or conversation history. GPT and Claude tools
are covered by a forwarding test in both routing and stack modes.

Validation includes unit tests for the reported schema, escaped JSON pointers,
reference chains and siblings, unsafe references, namespace-local definitions,
literal JSON data, idempotence and unchanged non-Gemini schemas. Live checks
use synthetic conversation text, the compiled implementation, the company
gateway and the reported Gemini route. They verify rejection before the fix,
successful streaming tool calls and result continuation after it, and acceptance
of all 279 tool declarations from the failed request without removing tools.

This is a local patch, not an upstream release. Installing an official update
will replace it; retain the patch and the original application backup.
