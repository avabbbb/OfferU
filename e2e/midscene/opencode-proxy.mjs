// Local OpenAI-compatible proxy for Midscene -> OpenCode Go.
// Adds the headers OpenCode Go requires (x-opencode-session + a real client UA)
// and keeps the API key out of the Midscene config. No key is written to disk.
import http from "node:http";

const key = process.env.OPENCODE_API_KEY || "";
const session = process.env.OPENCODE_SESSION || "offeru-midscene-local";
const upstream = "https://opencode.ai/inference/go/openai/v1/chat/completions";
const port = Number(process.env.MIDSCENE_PROXY_PORT || 8799);

if (!key) {
  console.error("OPENCODE_API_KEY is required");
  process.exit(1);
}

const server = http.createServer(async (req, res) => {
  if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
    return;
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks).toString("utf8");
  try {
    const response = await fetch(upstream, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        "User-Agent": "offeru-midscene/1.0",
        "x-opencode-session": session,
      },
      body,
    });
    const payload = Buffer.from(await response.arrayBuffer());
    res.writeHead(response.status, {
      "content-type": response.headers.get("content-type") || "application/json",
      "content-length": payload.length,
    });
    res.end(payload);
    const model = (() => { try { return JSON.parse(body).model; } catch { return "?"; } })();
    console.log(`[midscene-proxy] ${response.status} model=${model} bytes=${payload.length}`);
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    res.writeHead(502, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message } }));
    console.error("[midscene-proxy]", message);
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`[midscene-proxy] listening on http://127.0.0.1:${port}/v1`);
});
