//! Bifrost puts Gemini thought signatures in both item.id and call_id. Codex's
//! code-mode runtime has a 256-byte call ID limit. Retain the original item ID
//! in client history, expose a bounded call_id, and restore the signed ID from
//! that history on replay. No signature stripping or process-local ID cache.

use std::collections::HashMap;

use bytes::Bytes;
use futures::{Stream, StreamExt};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::proxy::sse::{strip_sse_field, SseBuffer};

fn short_id(original: &str) -> String {
    format!("call_ccsg_{:x}", Sha256::digest(original.as_bytes()))
}

fn is_call(item: &Value) -> bool {
    matches!(
        item.get("type").and_then(Value::as_str),
        Some("function_call" | "custom_tool_call")
    )
}

fn shorten_item(item: &mut Value) -> usize {
    if !is_call(item) {
        return 0;
    }
    let Some(original) = item.get("call_id").and_then(Value::as_str) else {
        return 0;
    };
    // Only change the gateway shape whose original ID can be recovered from
    // standard Responses history. Reserve headroom for nested code-mode IDs.
    if original.len() <= 128 || item.get("id").and_then(Value::as_str) != Some(original) {
        return 0;
    }
    item["call_id"] = Value::String(short_id(original));
    1
}

pub(crate) fn rewrite_response(value: &mut Value) -> usize {
    if is_call(value) {
        return shorten_item(value);
    }
    let mut count = 0;
    if let Some(item) = value.get_mut("item") {
        count += shorten_item(item);
    }
    if let Some(output) = value.get_mut("output").and_then(Value::as_array_mut) {
        for item in output {
            count += shorten_item(item);
        }
    }
    if let Some(response) = value.get_mut("response") {
        if let Some(output) = response.get_mut("output").and_then(Value::as_array_mut) {
            for item in output {
                count += shorten_item(item);
            }
        }
    }
    count
}

pub(crate) fn restore_request(body: &mut Value) -> usize {
    if !super::transform_codex_responses_gemini_schema::is_gemini_model(
        body.get("model").and_then(Value::as_str),
    ) {
        return 0;
    }
    let Some(items) = body.get_mut("input").and_then(Value::as_array_mut) else {
        return 0;
    };
    let mut originals = HashMap::new();
    for item in items.iter().filter(|item| is_call(item)) {
        if let (Some(original), Some(alias)) = (
            item.get("id").and_then(Value::as_str),
            item.get("call_id").and_then(Value::as_str),
        ) {
            if original.len() > 128 && short_id(original) == alias {
                originals.insert(alias.to_string(), original.to_string());
            }
        }
    }
    let mut count = 0;
    for item in items {
        if !is_call(item)
            && !matches!(
                item.get("type").and_then(Value::as_str),
                Some("function_call_output" | "custom_tool_call_output")
            )
        {
            continue;
        }
        if let Some(original) = item
            .get("call_id")
            .and_then(Value::as_str)
            .and_then(|alias| originals.get(alias))
        {
            item["call_id"] = Value::String(original.clone());
            count += 1;
        }
    }
    count
}

fn rewrite_block(raw: &str) -> Bytes {
    let data: Vec<_> = raw
        .lines()
        .filter_map(|line| strip_sse_field(line, "data"))
        .collect();
    if let Ok(mut event) = serde_json::from_str::<Value>(&data.join("\n")) {
        if rewrite_response(&mut event) > 0 {
            let json = serde_json::to_string(&event).expect("Responses event is JSON");
            let mut emitted = false;
            let mut output = String::new();
            for line in raw.lines() {
                if strip_sse_field(line, "data").is_some() {
                    if !emitted {
                        output.push_str(&format!("data: {json}\n"));
                        emitted = true;
                    }
                } else {
                    output.push_str(line);
                    output.push('\n');
                }
            }
            output.push('\n');
            return Bytes::from(output);
        }
    }
    Bytes::from(format!("{raw}\n\n"))
}

pub(crate) fn rewrite_stream<S>(
    input: S,
) -> impl Stream<Item = Result<Bytes, std::io::Error>> + Send
where
    S: Stream<Item = Result<Bytes, std::io::Error>> + Send + 'static,
{
    async_stream::stream! {
        futures::pin_mut!(input);
        let mut buffer = SseBuffer::new();
        while let Some(chunk) = input.next().await {
            match chunk {
                Ok(bytes) => {
                    buffer.push_bytes(&bytes);
                    while let Some(block) = buffer.next_block() { yield Ok(rewrite_block(block)); }
                }
                Err(error) => { yield Err(error); return; }
            }
        }
        let tail = buffer.take_tail();
        if !tail.trim().is_empty() { yield Ok(rewrite_block(&tail)); }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn signed_ids_round_trip_for_function_and_custom_calls_without_state() {
        let original = format!("call_123_ts{}", "signature".repeat(90));
        for (call_type, output_type) in [
            ("function_call", "function_call_output"),
            ("custom_tool_call", "custom_tool_call_output"),
        ] {
            let mut item = json!({"type":call_type,"id":original,"call_id":original,"name":"exec","arguments":"{}","input":"text('ok')"});
            let before = item.clone();
            assert_eq!(rewrite_response(&mut item), 1);
            assert_eq!(item["id"], original);
            assert!(item["call_id"].as_str().unwrap().len() < 128);
            assert_eq!(rewrite_response(&mut item), 0);
            let mut body = json!({"model":"vertex/gemini-3.7-flash","input":[item.clone(),{"type":output_type,"call_id":item["call_id"],"output":"ok"}]});
            assert_eq!(restore_request(&mut body), 2);
            assert_eq!(body["input"][0], before);
            assert_eq!(body["input"][1]["call_id"], original);
            assert_eq!(restore_request(&mut body), 0);
        }
    }

    #[test]
    fn changes_only_recoverable_call_fields_and_matching_history() {
        let long = "x".repeat(700);
        let mut value = json!({"output":[{"type":"message","id":long,"content":[{"type":"output_text","text":long}]},
            {"type":"function_call","id":"different-id","call_id":long},
            {"type":"function_call","id":"short","call_id":"short"}]});
        let before = value.clone();
        assert_eq!(rewrite_response(&mut value), 0);
        assert_eq!(value, before);
        let item = json!({"type":"function_call","id":long,"call_id":"call_ccsg_unrelated"});
        for model in [
            "vertex/gemini-3.7-flash",
            "openai/gpt-6.1-sol",
            "SkyWalk/claude-sonnet-5",
        ] {
            let mut body = json!({"model":model,"input":[item.clone()]});
            let before = body.clone();
            assert_eq!(restore_request(&mut body), 0);
            assert_eq!(body, before);
        }
    }

    #[tokio::test]
    async fn fragmented_sse_keeps_item_ids_and_complete_signed_history() {
        let original = format!("call_1_ts{}", "sig".repeat(300));
        let item = json!({"type":"custom_tool_call","id":original,"call_id":original,"name":"exec","input":"text('中文🙂')"});
        let mut source = String::from(": ping\n\n");
        for event in [
            json!({"type":"response.output_item.added","item":item}),
            json!({"type":"response.output_item.done","item":item}),
            json!({"type":"response.completed","response":{"output":[item]}}),
        ] {
            source.push_str(&format!(
                "event: {}\ndata: {}\n\n",
                event["type"].as_str().unwrap(),
                event
            ));
        }
        source.push_str("data: [DONE]");
        let chunks: Vec<_> = source
            .as_bytes()
            .chunks(1)
            .map(|b| Ok(Bytes::copy_from_slice(b)))
            .collect();
        let output: Vec<_> = rewrite_stream(futures::stream::iter(chunks))
            .collect()
            .await;
        let joined = String::from_utf8(
            output
                .into_iter()
                .flat_map(|x| x.unwrap().to_vec())
                .collect(),
        )
        .unwrap();
        assert!(joined.starts_with(": ping\n\n"));
        assert!(joined.ends_with("data: [DONE]\n\n"));
        let mut count = 0;
        for line in joined.lines().filter_map(|l| strip_sse_field(l, "data")) {
            if let Ok(event) = serde_json::from_str::<Value>(line) {
                let i = event
                    .get("item")
                    .or_else(|| event.pointer("/response/output/0"))
                    .unwrap();
                assert_eq!(i["id"], original);
                assert_eq!(i["call_id"], short_id(&original));
                count += 1;
            }
        }
        assert_eq!(count, 3);
    }

    #[tokio::test]
    async fn stream_errors_are_not_swallowed() {
        let input = futures::stream::iter(vec![Err(std::io::Error::other("upstream interrupted"))]);
        let values: Vec<_> = rewrite_stream(input).collect().await;
        assert_eq!(values.len(), 1);
        assert_eq!(
            values[0].as_ref().unwrap_err().to_string(),
            "upstream interrupted"
        );
    }
}
