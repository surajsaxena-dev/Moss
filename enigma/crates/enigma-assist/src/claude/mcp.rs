//! The MCP server that Moss runs in process for a Claude turn (the tools `suggest_change` and
//! `pulse_propose`). Claude Code reaches it through the control protocol: each JSON-RPC message
//! of the MCP client arrives as an `mcp_message` request, and its answer goes back as
//! `{ "mcp_response": <JSON-RPC response> }`.

use enigma_core::BoxFuture;
use serde_json::{Value, json};
use std::sync::Arc;

pub struct ToolOutput {
    pub text: String,
    pub is_error: bool,
}

impl ToolOutput {
    pub fn ok(value: &Value) -> Self {
        Self { text: value.to_string(), is_error: false }
    }

    pub fn failed(code: &str, message: &str) -> Self {
        Self { text: json!({ "ok": false, "error": { "code": code, "message": message } }).to_string(), is_error: true }
    }
}

pub type ToolFn = Arc<dyn Fn(Value) -> BoxFuture<ToolOutput> + Send + Sync>;

pub struct McpTool {
    pub name: String,
    pub description: String,
    /// The JSON Schema of the arguments.
    pub schema: Value,
    pub run: ToolFn,
}

pub struct McpServer {
    pub name: String,
    pub instructions: String,
    pub tools: Vec<McpTool>,
}

const PROTOCOL: &str = "2025-06-18";

fn error(id: &Value, code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

impl McpServer {
    /// The answer to one JSON-RPC message. A notification (no id) gets an empty result.
    pub async fn handle(&self, message: &Value) -> Value {
        let id = message.get("id").cloned().unwrap_or(Value::Null);
        let Some(method) = message.get("method").and_then(Value::as_str) else {
            return error(&id, -32600, "A message needs a method.");
        };
        if id.is_null() {
            return json!({ "jsonrpc": "2.0", "result": {}, "id": 0 });
        }
        let params = message.get("params").cloned().unwrap_or(Value::Null);
        let result = match method {
            "initialize" => json!({
                "protocolVersion": params.get("protocolVersion").and_then(Value::as_str).unwrap_or(PROTOCOL),
                "capabilities": { "tools": { "listChanged": false } },
                "serverInfo": { "name": self.name, "version": "1.0.0" },
                "instructions": self.instructions,
            }),
            "ping" => json!({}),
            "tools/list" => json!({
                "tools": self.tools.iter().map(|t| json!({
                    "name": t.name,
                    "description": t.description,
                    "inputSchema": t.schema,
                })).collect::<Vec<_>>()
            }),
            "tools/call" => {
                let name = params.get("name").and_then(Value::as_str).unwrap_or("");
                let Some(tool) = self.tools.iter().find(|t| t.name == name) else {
                    return json!({
                        "jsonrpc": "2.0", "id": id,
                        "result": { "content": [{ "type": "text", "text": format!("Tool {name} not found") }], "isError": true }
                    });
                };
                let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
                let out = (tool.run)(args).await;
                let mut result = json!({ "content": [{ "type": "text", "text": out.text }] });
                if out.is_error {
                    result["isError"] = json!(true);
                }
                result
            }
            "resources/list" => json!({ "resources": [] }),
            "prompts/list" => json!({ "prompts": [] }),
            other => return error(&id, -32601, &format!("Method not found: {other}")),
        };
        json!({ "jsonrpc": "2.0", "id": id, "result": result })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn server() -> McpServer {
        McpServer {
            name: "moss".to_owned(),
            instructions: "Tools of Moss.".to_owned(),
            tools: vec![McpTool {
                name: "echo".to_owned(),
                description: "Echo.".to_owned(),
                schema: json!({ "type": "object", "properties": { "text": { "type": "string" } }, "required": ["text"] }),
                run: Arc::new(|args| {
                    Box::pin(async move {
                        match args.get("text").and_then(Value::as_str) {
                            Some(t) => ToolOutput::ok(&json!({ "echo": t })),
                            None => ToolOutput::failed("E_INVALID", "text is missing"),
                        }
                    })
                }),
            }],
        }
    }

    #[tokio::test]
    async fn the_mcp_dialogue() {
        let s = server();
        let init = s.handle(&json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": "2025-03-26" } })).await;
        assert_eq!(init["result"]["protocolVersion"], "2025-03-26");
        assert_eq!(init["result"]["serverInfo"]["name"], "moss");
        let note = s.handle(&json!({ "jsonrpc": "2.0", "method": "notifications/initialized" })).await;
        assert_eq!(note["result"], json!({}));
        let list = s.handle(&json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" })).await;
        assert_eq!(list["result"]["tools"][0]["name"], "echo");
        let call = s.handle(&json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": { "name": "echo", "arguments": { "text": "hi" } } })).await;
        assert_eq!(call["id"], 3);
        assert!(call["result"]["content"][0]["text"].as_str().unwrap().contains("hi"));
        assert!(call["result"].get("isError").is_none());
        let bad = s.handle(&json!({ "jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": { "name": "echo", "arguments": {} } })).await;
        assert_eq!(bad["result"]["isError"], true);
        let none = s.handle(&json!({ "jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": { "name": "nope" } })).await;
        assert_eq!(none["result"]["isError"], true);
        let unknown = s.handle(&json!({ "jsonrpc": "2.0", "id": 6, "method": "wat" })).await;
        assert_eq!(unknown["error"]["code"], -32601);
    }
}
