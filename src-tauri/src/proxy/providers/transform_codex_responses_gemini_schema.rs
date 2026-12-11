//! Gemini gateways reject some local references inside `additionalProperties`,
//! including Codex Desktop's `#/$defs/JsonValue` pointing to an empty schema.
//! Inline references only in that schema position, for resolved Gemini models.
//! Keep tool names, history, other references and non-Gemini requests intact.

use serde_json::{json, Value};

// A conservative compatibility budget, not a claim about every Gemini route's
// vendor limit. Code-mode descriptions embed the complete nested tool catalog
// and can exceed 100 KiB even with only three top-level declarations.
const DESCRIPTION_BUDGET_BYTES: usize = 8192;
const DESCRIPTION_SUMMARY_BYTES: usize = 1024;

/// Keep complete tool documentation in model-visible instructions rather than
/// dropping tools or cutting off their signatures. Only outbound Gemini
/// requests are changed. Running the pipeline again does not duplicate docs.
pub(crate) fn relocate_gemini_tool_descriptions(body: &mut Value) -> usize {
    if !is_gemini_model(body.get("model").and_then(Value::as_str))
        || body
            .get("instructions")
            .is_some_and(|value| !value.is_null() && !value.is_string())
    {
        return 0;
    }
    let mut documents = Vec::new();
    if let Some(tools) = body.get_mut("tools").and_then(Value::as_array_mut) {
        for (index, tool) in tools.iter_mut().enumerate() {
            relocate_tool_description(tool, &format!("/tools/{index}"), &mut documents);
        }
    }
    let count = documents.len();
    if count > 0 {
        let existing = body
            .get("instructions")
            .and_then(Value::as_str)
            .unwrap_or("");
        body["instructions"] = Value::String(format!(
            "{existing}\n\n[CC Switch: complete tool documentation]\n\
             The following JSON records contain the full original descriptions of tools \
             whose inline descriptions were shortened for transport. Use these complete \
             descriptions, including nested tool signatures and runtime rules, when calling \
             those tools. Each path identifies the original request field.\n{}",
            serde_json::to_string(&documents).expect("tool documentation is JSON")
        ));
    }
    count
}

fn relocate_tool_description(tool: &mut Value, path: &str, documents: &mut Vec<Value>) {
    match tool.get("type").and_then(Value::as_str) {
        Some("function" | "custom" | "namespace") => {}
        _ => return,
    }
    if let Some(description) = tool.get("description").and_then(Value::as_str) {
        if description.len() > DESCRIPTION_BUDGET_BYTES {
            let field_path = format!("{path}/description");
            documents.push(json!({
                "path": field_path,
                "name": tool.get("name"),
                "description": description,
            }));
            let paragraph = description.split("\n\n").next().unwrap_or(description);
            let mut end = paragraph.len().min(DESCRIPTION_SUMMARY_BYTES);
            while !paragraph.is_char_boundary(end) {
                end -= 1;
            }
            tool["description"] = Value::String(format!(
                "{}\n\nFull description (including all nested tool APIs, if any) is in \
                 the complete tool documentation in instructions, path {field_path}. \
                 Read it before calling this tool.",
                &paragraph[..end]
            ));
        }
    }
    if tool.get("type").and_then(Value::as_str) == Some("namespace") {
        if let Some(children) = tool.get_mut("tools").and_then(Value::as_array_mut) {
            for (index, child) in children.iter_mut().enumerate() {
                relocate_tool_description(child, &format!("{path}/tools/{index}"), documents);
            }
        }
    }
}

const SCHEMA_MAPS: &[&str] = &[
    "properties",
    "patternProperties",
    "$defs",
    "definitions",
    "dependentSchemas",
    "dependencies",
];
const SCHEMA_ARRAYS: &[&str] = &["allOf", "anyOf", "oneOf", "prefixItems"];
const SCHEMA_VALUES: &[&str] = &[
    "items",
    "additionalItems",
    "unevaluatedItems",
    "contains",
    "additionalProperties",
    "unevaluatedProperties",
    "propertyNames",
    "not",
    "if",
    "then",
    "else",
    "contentSchema",
];

#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct RewriteStats {
    pub rewritten: usize,
    pub unresolved: usize,
}

/// Use the final model component, never the provider/host name: a single
/// aggregation gateway can serve Gemini, GPT, Claude and other model families.
pub(crate) fn is_gemini_model(model: Option<&str>) -> bool {
    model
        .and_then(|model| model.trim().rsplit('/').next())
        .is_some_and(|name| name.to_ascii_lowercase().starts_with("gemini-"))
}

pub(crate) fn rewrite_gemini_tool_schemas(body: &mut Value) -> RewriteStats {
    let mut stats = RewriteStats::default();
    if !is_gemini_model(body.get("model").and_then(Value::as_str)) {
        return stats;
    }
    if let Some(tools) = body.get_mut("tools").and_then(Value::as_array_mut) {
        for tool in tools {
            rewrite_tool(tool, &mut stats);
        }
    }
    stats
}

fn rewrite_tool(tool: &mut Value, stats: &mut RewriteStats) {
    match tool.get("type").and_then(Value::as_str) {
        Some("function") => {
            if let Some(schema) = tool.get_mut("parameters") {
                // Every function has its own reference root, including namespace children.
                let root = schema.clone();
                rewrite_additional_properties(schema, &root, stats);
            }
        }
        Some("namespace") => {
            if let Some(children) = tool.get_mut("tools").and_then(Value::as_array_mut) {
                for child in children {
                    rewrite_tool(child, stats);
                }
            }
        }
        _ => {}
    }
}

fn rewrite_additional_properties(schema: &mut Value, root: &Value, stats: &mut RewriteStats) {
    // Nested IDs change reference scope. Leave that entire subtree alone.
    if schema.get("$id").is_some() && schema != root {
        return;
    }
    if let Some(additional) = schema.get_mut("additionalProperties") {
        let mut refs = 0;
        let mut budget = 8192;
        match inline_refs(additional, root, &mut Vec::new(), &mut budget, 0, &mut refs) {
            Ok(mut expanded) if refs > 0 => {
                if expanded.as_object().is_some_and(|object| object.is_empty()) {
                    expanded = Value::Bool(true);
                }
                *additional = expanded;
                stats.rewritten += 1;
            }
            Err(()) => stats.unresolved += 1,
            _ => {}
        }
    }
    visit_schema_children(schema, |child| {
        rewrite_additional_properties(child, root, stats)
    });
}

/// Transactional and bounded: cyclic, external, missing or scope-changing
/// references leave the original additionalProperties schema untouched.
fn inline_refs(
    schema: &Value,
    root: &Value,
    stack: &mut Vec<String>,
    budget: &mut usize,
    depth: usize,
    refs: &mut usize,
) -> Result<Value, ()> {
    if depth >= 64 || *budget == 0 || schema.get("$id").is_some() {
        return Err(());
    }
    *budget -= 1;
    let mut result = schema.clone();
    if let Some(reference) = schema.get("$ref") {
        let reference = reference.as_str().ok_or(())?;
        let pointer = reference
            .strip_prefix('#')
            .filter(|p| p.is_empty() || p.starts_with('/'))
            .ok_or(())?;
        if stack.iter().any(|active| active == reference) {
            return Err(());
        }
        let target = root
            .pointer(pointer)
            .filter(|value| value.is_object() || value.is_boolean())
            .ok_or(())?;
        stack.push(reference.to_string());
        let expanded = inline_refs(target, root, stack, budget, depth + 1, refs);
        stack.pop();
        let expanded = expanded?;
        *refs += 1;
        let siblings = result.as_object_mut().ok_or(())?;
        siblings.remove("$ref");
        // A reference with siblings is a conjunction, not an overriding merge.
        // Preserve both constraints, including conflicting ones.
        if siblings.is_empty() || expanded == Value::Bool(false) {
            return Ok(expanded);
        }
        inline_children(&mut result, root, stack, budget, depth, refs)?;
        if expanded == Value::Bool(true)
            || expanded.as_object().is_some_and(|object| object.is_empty())
        {
            return Ok(result);
        }
        return Ok(json!({"allOf": [expanded, result]}));
    }
    inline_children(&mut result, root, stack, budget, depth, refs)?;
    Ok(result)
}

fn inline_children(
    schema: &mut Value,
    root: &Value,
    stack: &mut Vec<String>,
    budget: &mut usize,
    depth: usize,
    refs: &mut usize,
) -> Result<(), ()> {
    let mut failed = false;
    visit_schema_children(schema, |child| {
        if !failed {
            match inline_refs(child, root, stack, budget, depth + 1, refs) {
                Ok(expanded) => *child = expanded,
                Err(()) => failed = true,
            }
        }
    });
    if failed {
        Err(())
    } else {
        Ok(())
    }
}

/// Schema positions only. Literal `$ref` keys in defaults, enum values,
/// examples and property names are data, and must not be interpreted.
fn visit_schema_children(schema: &mut Value, mut visit: impl FnMut(&mut Value)) {
    let Some(map) = schema.as_object_mut() else {
        return;
    };
    for (key, child) in map {
        if SCHEMA_MAPS.contains(&key.as_str()) {
            if let Some(entries) = child.as_object_mut() {
                for value in entries.values_mut() {
                    visit(value);
                }
            }
        } else if SCHEMA_ARRAYS.contains(&key.as_str()) {
            if let Some(entries) = child.as_array_mut() {
                for value in entries {
                    visit(value);
                }
            }
        } else if SCHEMA_VALUES.contains(&key.as_str()) {
            if key == "items" && child.is_array() {
                for value in child.as_array_mut().unwrap() {
                    visit(value);
                }
            } else {
                visit(child);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn oversized_custom_tool_documentation_is_lossless_and_idempotent() {
        let description = format!(
            "Run JavaScript.\n\n{}\nLAST_TOOL_SIGNATURE",
            "完整工具说明🙂".repeat(9000)
        );
        let mut body = json!({"model":"vertex/gemini-3.7-flash",
            "instructions":"Original instructions.",
            "tools":[{"type":"custom","name":"exec","description":description,
                "format":{"type":"text"}}],
            "input":[{"type":"function_call_output","call_id":"keep","output":"unchanged"}]});
        let input = body["input"].clone();
        assert_eq!(relocate_gemini_tool_descriptions(&mut body), 1);
        let summary = body["tools"][0]["description"].as_str().unwrap();
        assert!(summary.len() <= DESCRIPTION_BUDGET_BYTES);
        assert!(summary.contains("/tools/0/description"));
        let instructions = body["instructions"].as_str().unwrap();
        assert!(instructions.starts_with("Original instructions."));
        let documents: Value = serde_json::from_str(instructions.lines().last().unwrap()).unwrap();
        assert_eq!(documents[0]["description"], description);
        assert_eq!(body["input"], input);
        assert_eq!(body["tools"][0]["format"], json!({"type":"text"}));
        let once = body.clone();
        assert_eq!(relocate_gemini_tool_descriptions(&mut body), 0);
        assert_eq!(body, once);
    }

    #[test]
    fn description_relocation_handles_functions_namespaces_and_empty_instructions() {
        for instructions in [None, Some(Value::Null), Some(json!(""))] {
            let mut body = json!({"model":"channel/GEMINI-4-argon","tools":[
                {"type":"function","name":"short","description":"unchanged"},
                {"type":"namespace","name":"group","description":"n".repeat(9000),"tools":[
                    {"type":"function","name":"probe","description":"f".repeat(9000),
                        "parameters":{"type":"object","properties":{}}}]}]});
            if let Some(instructions) = instructions {
                body["instructions"] = instructions;
            }
            let params = body["tools"][1]["tools"][0]["parameters"].clone();
            assert_eq!(relocate_gemini_tool_descriptions(&mut body), 2);
            assert_eq!(body["tools"][0]["description"], "unchanged");
            assert_eq!(body["tools"][1]["tools"][0]["parameters"], params);
            let docs: Value = serde_json::from_str(
                body["instructions"]
                    .as_str()
                    .unwrap()
                    .lines()
                    .last()
                    .unwrap(),
            )
            .unwrap();
            assert_eq!(docs[1]["path"], "/tools/1/tools/0/description");
            assert_eq!(docs[1]["description"], "f".repeat(9000));
        }
    }

    #[test]
    fn descriptions_within_budget_and_non_gemini_requests_are_unchanged() {
        for (model, length) in [
            ("vertex/gemini-3.7-flash", 8192),
            ("openai/gpt-6.1-sol", 200000),
            ("SkyWalk/claude-sonnet-5", 200000),
            ("gemini-provider/gpt-6.1-sol", 200000),
        ] {
            let mut body = json!({"model":model,"tools":[{"type":"custom","name":"exec","description":"x".repeat(length)}]});
            let original = serde_json::to_vec(&body).unwrap();
            assert_eq!(relocate_gemini_tool_descriptions(&mut body), 0);
            assert_eq!(serde_json::to_vec(&body).unwrap(), original);
        }
        let mut body = json!({"model":"gemini-3.7-flash","instructions":[],
            "tools":[{"type":"function","name":"probe","description":"x".repeat(9000)}]});
        let original = body.clone();
        assert_eq!(relocate_gemini_tool_descriptions(&mut body), 0);
        assert_eq!(body, original);
    }

    fn request(model: &str, schema: Value) -> Value {
        json!({"model": model, "tools": [{"type": "function", "name": "probe", "parameters": schema}],
            "input": [{"role": "user", "content": "Keep this history."}]})
    }

    fn regression_schema() -> Value {
        json!({"type": "object", "$defs": {"JsonValue": {}}, "properties": {
            "triggers": {"anyOf": [{"type": "array", "items": {"type": "object",
                "additionalProperties": {"$ref": "#/$defs/JsonValue"}}}, {"type": "null"}]}
        }})
    }

    #[test]
    fn gemini_additional_properties_empty_ref_regression() {
        let mut body = request(
            "ccs-newapi/modelhub-gemini/gemini-3.7-flash",
            regression_schema(),
        );
        let input = body["input"].clone();
        assert_eq!(
            rewrite_gemini_tool_schemas(&mut body),
            RewriteStats {
                rewritten: 1,
                unresolved: 0
            }
        );
        assert_eq!(
            body["tools"][0]["parameters"]["properties"]["triggers"]["anyOf"][0]["items"]
                ["additionalProperties"],
            true
        );
        assert_eq!(body["input"], input);
        assert_eq!(
            rewrite_gemini_tool_schemas(&mut body),
            RewriteStats::default()
        );
    }

    #[test]
    fn other_models_are_byte_identical_even_with_gemini_provider_names() {
        for model in [
            "gpt-6.1-sol",
            "SkyWalk/claude-sonnet-5",
            "gemini-provider/gpt-6.1-sol",
            "not-gemini-3.7",
            "",
        ] {
            let mut body = request(model, regression_schema());
            let original = serde_json::to_vec(&body).unwrap();
            assert_eq!(
                rewrite_gemini_tool_schemas(&mut body),
                RewriteStats::default()
            );
            assert_eq!(serde_json::to_vec(&body).unwrap(), original, "{model}");
        }
    }

    #[test]
    fn typed_refs_chains_escaped_pointers_and_siblings_preserve_constraints() {
        let mut body = request(
            "gemini-3.7-flash",
            json!({"type": "object", "$defs": {
            "a/b~c": {"type": "string", "maxLength": 9},
            "Alias": {"$ref": "#/$defs/a~1b~0c"}
        }, "additionalProperties": {"$ref": "#/$defs/Alias", "minLength": 2}}),
        );
        let stats = rewrite_gemini_tool_schemas(&mut body);
        assert_eq!(
            stats,
            RewriteStats {
                rewritten: 1,
                unresolved: 0
            }
        );
        assert_eq!(
            body["tools"][0]["parameters"]["additionalProperties"],
            json!({"allOf": [{"type": "string", "maxLength": 9}, {"minLength": 2}]})
        );
        assert_eq!(
            body["tools"][0]["parameters"]["$defs"]["Alias"],
            json!({"$ref": "#/$defs/a~1b~0c"})
        );
    }

    #[test]
    fn unsafe_refs_are_kept_without_partial_rewrites() {
        for reference in [
            "#/$defs/Missing",
            "https://example.invalid/schema",
            "#/$defs/Cycle",
            "#/$defs/Scoped",
            "#",
        ] {
            let mut body = request(
                "gemini-3.7-flash",
                json!({"type": "object", "$defs": {
                "Cycle": {"$ref": "#/$defs/Cycle"}, "Scoped": {"$id": "other.json", "type": "string"}
            }, "additionalProperties": {"$ref": reference}}),
            );
            let original = body.clone();
            let stats = rewrite_gemini_tool_schemas(&mut body);
            assert_eq!(body, original, "{reference}");
            assert_eq!(stats.rewritten, 0);
            assert_eq!(stats.unresolved, 1);
        }
    }

    #[test]
    fn namespace_functions_use_their_own_defs_and_keep_literal_data() {
        let mut schema = regression_schema();
        let literal = json!({"$ref": "literal", "additionalProperties": {"$ref": "literal"}});
        for key in ["default", "const", "examples", "enum", "x-extra"] {
            schema[key] = literal.clone();
        }
        schema["properties"]["$ref"] = json!({"type": "string"});
        let mut body = json!({"model": "vertex/gemini-3.7-flash", "tools": [{"type": "namespace", "name": "pages",
            "tools": [{"type": "function", "name": "create", "parameters": schema}]}]});
        assert_eq!(rewrite_gemini_tool_schemas(&mut body).rewritten, 1);
        let schema = &body["tools"][0]["tools"][0]["parameters"];
        for key in ["default", "const", "examples", "enum", "x-extra"] {
            assert_eq!(schema[key], literal);
        }
        assert_eq!(schema["properties"]["$ref"], json!({"type": "string"}));
    }

    #[test]
    fn boolean_and_reference_free_additional_properties_stay_exact() {
        for additional in [
            json!(false),
            json!(true),
            json!({}),
            json!({"type": "string"}),
        ] {
            let mut body = request(
                "gemini-3.7-flash",
                json!({"type": "object", "additionalProperties": additional}),
            );
            let original = body.clone();
            assert_eq!(
                rewrite_gemini_tool_schemas(&mut body),
                RewriteStats::default()
            );
            assert_eq!(body, original);
        }
    }
}
