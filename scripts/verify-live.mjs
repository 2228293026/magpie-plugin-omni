// Live check against Omni with the key already saved in Magpie. Prints no credential.
// Sends each history raw, then as packed by the middleware, so the before/after use one channel.
import { execFileSync } from "node:child_process"
import { onProvider } from "../omni.middleware.mjs"
import { countResponsesModelTurns } from "../history.mjs"

const magpie = process.env.MAGPIE_BIN ?? (process.platform === "win32" ? "magpie.com" : "magpie")
const key = execFileSync(magpie, ["provider", "keys", "omni"], { encoding: "utf8" })
  .split(/\r?\n/).map(line => line.trim()).find(line => /^sk-/.test(line))
if (!key) throw Error("No saved Omni key found")

const marker = `proj-${Math.random().toString(36).slice(2, 8)}`
const rounds = count => {
  const input = []
  for (let i = 0; i < count; i++) {
    const text = i === 0 ? `Project marker is ${marker}. Remember it.`
      : i === 1 ? "retry_limit=3" : i === 2 ? "Correction: retry_limit=7, not 3."
      : i === count - 1 ? "Reply with exactly: <project marker> <final retry_limit>" : `note ${i}`
    input.push({ role: "user", content: [{ type: "input_text", text }] })
    if (i < count - 1) input.push({ role: "assistant", content: [{ type: "output_text", text: "OK" }] })
  }
  return input
}
const toolTask = () => {
  const input = [{ role: "user", content: [{ type: "input_text", text: `Marker ${marker}. Read steps with the tool.` }] }]
  for (let i = 1; i <= 105; i++) input.push(
    { type: "function_call", call_id: `call_${i}`, name: "read_step", arguments: JSON.stringify({ step: i }) },
    { type: "function_call_output", call_id: `call_${i}`, output: `step ${i} done` },
  )
  input.push({ role: "user", content: [{ type: "input_text", text: "Do not call tools. Reply with exactly: <marker> <last step number>" }] })
  return input
}
const tools = [{ type: "function", name: "read_step", description: "Read one step",
  parameters: { type: "object", properties: { step: { type: "integer" } }, required: ["step"] } }]

async function send(label, input, extra = {}) {
  const body = { model: "gpt-6.1-sol", input, store: false, max_output_tokens: 64, ...extra }
  const started = Date.now()
  try {
    const res = await fetch("https://sub.omniai.cc/v1/responses", {
      method: "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(120000),
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "user-agent": "opencode/1.19.6" },
    })
    const text = await res.text()
    let summary = text.slice(0, 400)
    try {
      const json = JSON.parse(text)
      summary = json.error ? JSON.stringify(json.error).slice(0, 400)
        : `${json.status} ${JSON.stringify(json.output?.flatMap(o => o.content ?? []).map(c => c.text).join(" ")).slice(0, 200)}`
    } catch {}
    console.log(JSON.stringify({ label, http: res.status, users: input.filter(x => x.role === "user").length,
      modelItems: countResponsesModelTurns(input), ms: Date.now() - started, result: summary }))
  } catch (error) {
    console.log(JSON.stringify({ label, error: error.message, ms: Date.now() - started }))
  }
}

const ctx = { protocol: "responses", provider: { id: "omni", origin: "https://sub.omniai.cc" }, options: {} }
console.log(`marker=${marker}`)
for (const count of [100, 101]) await send(`raw ${count} rounds`, rounds(count))
await send("packed 101 rounds", onProvider({ input: rounds(101) }, ctx).input)
await send("raw 105 tool calls", toolTask(), { tools })
await send("packed 105 tool calls", onProvider({ input: toolTask() }, ctx).input, { tools })
