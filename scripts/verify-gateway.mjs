// Isolated, real Magpie/moejs integration against a local upstream, never a live API key.
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { spawn, spawnSync } from "node:child_process"
import { setTimeout as delay } from "node:timers/promises"
import { countResponsesModelTurns } from "../history.mjs"

const executable = process.env.MAGPIE_BIN ?? (process.platform === "win32" ? "magpie.com" : "magpie")
const root = fileURLToPath(new URL("../", import.meta.url))
const temporary = process.env.OPENCODE_TEMP_DIR ?? tmpdir()
const sandbox = await mkdtemp(join(temporary, "omni-gateway-test-"))
const captured = []
let processLog = ""
let gateway

const listen = server => new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve(server.address().port)))
const upstream = createServer(async (req, res) => {
  let text = ""
  for await (const chunk of req) text += chunk
  if (!req.url.startsWith("/v1/responses")) {
    res.writeHead(404).end()
    return
  }
  const body = JSON.parse(text)
  captured.push(body)
  const users = body.input.filter(item => item.role === "user").length
  const models = countResponsesModelTurns(body.input)
  if (users > 100 || models > 100) {
    res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: {
      code: "session_turn_limit_exceeded", message: "This conversation has reached 100 turns. Please start a new session.",
    } }))
    return
  }
  const output = { id: "resp_local", object: "response", created_at: 1, status: "completed", model: body.model,
    output: [{ type: "message", role: "assistant", id: "msg_local", status: "completed", content: [{ type: "output_text", text: "OK", annotations: [] }] }],
    usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 } }
  if (!body.stream) {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(output))
    return
  }
  res.writeHead(200, { "content-type": "text/event-stream" })
  const event = (type, payload) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`)
  event("response.created", { response: { ...output, status: "in_progress", output: [] } })
  event("response.output_item.added", { output_index: 0, item: { ...output.output[0], content: [] } })
  event("response.content_part.added", { output_index: 0, content_index: 0, item_id: "msg_local", part: { type: "output_text", text: "", annotations: [] } })
  event("response.output_text.delta", { output_index: 0, content_index: 0, item_id: "msg_local", delta: "OK" })
  event("response.output_item.done", { output_index: 0, item: output.output[0] })
  event("response.completed", { response: output })
  res.end()
})

try {
  const upstreamPort = await listen(upstream)
  const reservation = createServer()
  const gatewayPort = await listen(reservation)
  await new Promise(resolve => reservation.close(resolve))
  const origin = `http://127.0.0.1:${upstreamPort}`
  const base = `http://127.0.0.1:${gatewayPort}`
  const env = { ...process.env, HOME: sandbox, USERPROFILE: sandbox, APPDATA: sandbox, LOCALAPPDATA: sandbox,
    XDG_CONFIG_HOME: join(sandbox, "config"), XDG_CACHE_HOME: join(sandbox, "cache"), MAGPIE_ADDR: `127.0.0.1:${gatewayPort}`,
    MAGPIE_PLUGIN_MARKET: "off" }
  const cli = (...args) => {
    const result = spawnSync(executable, args, { env, encoding: "utf8", timeout: 20000, windowsHide: true })
    assert.equal(result.status, 0, `magpie ${args[0]} failed: ${result.error?.message ?? ""}\n${result.stderr}\n${result.stdout}`)
    return result.stdout
  }
  // Both providers use fake credentials and a local stand-in, only in this sandbox.
  for (const id of ["omni", "other"]) cli("provider", "add", id, `id=${id}`, `responses=${origin}/v1`, `key=local-test-${id}`, "models=gpt-6.1-sol", "list=off")
  cli("plugin", "add", resolve(root))
  cli("plugin", "options", resolve(root), JSON.stringify({ origin }))
  const plugins = cli("plugin", "list")
  assert.match(plugins, /onProvider/, "Magpie must recognize the middleware hook")
  console.log("Plugin recognized by Magpie: onProvider")

  gateway = spawn(executable, ["serve"], { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
  gateway.stdout.on("data", chunk => { processLog += chunk })
  gateway.stderr.on("data", chunk => { processLog += chunk })
  gateway.on("error", error => { processLog += error.message })
  let ready = false
  for (let attempt = 0; attempt < 100; attempt++) {
    if (gateway.exitCode !== null) throw Error(`Isolated gateway exited: ${processLog}`)
    try {
      ready = (await fetch(`${base}/v1/models`, { headers: { authorization: "Bearer magpie" }, signal: AbortSignal.timeout(500) })).ok
      if (ready) break
    } catch {}
    await delay(100)
  }
  assert.ok(ready, `Gateway did not become ready: ${processLog}`)
  const rounds = count => Array.from({ length: count }, (_, i) => [
    { role: "user", content: [{ type: "input_text", text: `task ${i}` }] },
    { role: "assistant", content: [{ type: "output_text", text: `answer ${i}` }] },
  ]).flat().slice(0, -1)
  const tools = [{ role: "user", content: [{ type: "input_text", text: "Update README, retry_limit=7" }] }]
  for (let i = 0; i < 105; i++) tools.push(
    { type: "function_call", call_id: `call_${i}`, name: "read", arguments: "{}" },
    { type: "function_call_output", call_id: `call_${i}`, output: `step ${i}` },
  )
  for (const scenario of [
    { name: "100 user rounds unchanged", input: rounds(100), users: 100 },
    { name: "101 user rounds", input: rounds(101), packed: true },
    { name: "101 user rounds SSE", input: rounds(101), stream: true, packed: true },
    { name: "105 completed tool calls", input: tools, packed: true },
    { name: "other provider not changed", input: rounds(101), provider: "other", error: true, users: 101 },
  ]) {
    const before = captured.length
    const response = await fetch(`${base}/v1/responses`, {
      method: "POST", headers: { authorization: "Bearer magpie", "content-type": "application/json" },
      body: JSON.stringify({ model: `${scenario.provider ?? "omni"}/gpt-6.1-sol`, input: scenario.input,
        store: false, stream: scenario.stream ?? false, max_output_tokens: 32 }), signal: AbortSignal.timeout(20000),
    })
    const text = await response.text()
    assert.equal(response.ok, !scenario.error, `${scenario.name}: ${response.status} ${text}`)
    assert.ok(captured.length > before, "Request must actually reach the upstream")
    const sent = captured.at(-1).input
    if (scenario.users) assert.equal(sent.filter(item => item.role === "user").length, scenario.users)
    if (scenario.packed) {
      assert.ok(sent.filter(item => item.role === "user").length < 100)
      assert.ok(countResponsesModelTurns(sent) < 100)
      const archive = sent.find(item => item.content?.[0]?.text?.startsWith("EARLIER CONVERSATION"))
      assert.ok(archive, "Local upstream must receive a verbatim archive")
      const records = JSON.parse(archive.content.find(part => part.text?.startsWith("[{")).text)
      assert.deepEqual([...records, ...sent.slice(sent.indexOf(archive) + 1)], scenario.input)
    }
    if (scenario.stream) assert.match(text, /response.completed/)
    console.log(`${scenario.name}: HTTP ${response.status}; upstream users=${sent.filter(x => x.role === "user").length}, model-items=${countResponsesModelTurns(sent)}`)
  }
  assert.doesNotMatch(processLog, /middleware.*(?:failed|error)|ReferenceError|TypeError/i)
  console.log(`Gateway integration passed. Isolated test data (no live secrets): ${sandbox}`)
} catch (error) {
  console.error(processLog)
  throw error
} finally {
  // On Windows magpie.com starts magpie.exe; killing the wrapper alone leaves the gateway running.
  if (gateway?.pid && gateway.exitCode === null) {
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(gateway.pid), "/T", "/F"], { windowsHide: true })
    else gateway.kill()
  }
  upstream.closeAllConnections()
  await new Promise(resolve => upstream.close(resolve))
}
