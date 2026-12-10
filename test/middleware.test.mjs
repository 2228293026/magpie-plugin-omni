import test from "node:test"
import assert from "node:assert/strict"
import { onProvider } from "../omni.middleware.mjs"

const context = (overrides = {}) => ({
  protocol: "responses", provider: { id: "omni", origin: "https://sub.omniai.cc" }, options: {}, ...overrides,
})
const user = text => ({ role: "user", content: [{ type: "input_text", text }] })
const assistant = text => ({ role: "assistant", content: [{ type: "output_text", text }] })
const rounds = count => Array.from({ length: count }, (_, i) => [user(`task ${i}`), assistant(`answer ${i}`)]).flat().slice(0, -1)
const modelTurns = input => input.filter(x => x.role === "assistant" || x.type === "reasoning" || x.type === "item_reference" || x.type?.endsWith("_call")).length

test("101 user rounds become a verbatim archive plus recent native messages", () => {
  const body = { model: "omni/gpt-6.1-sol", input: rounds(101), stream: true, store: false, instructions: "Keep exact values" }
  const before = structuredClone(body)
  const result = onProvider(body, context())
  assert.ok(result.input.filter(x => x.role === "user").length < 100)
  assert.ok(modelTurns(result.input) < 100)
  const archived = JSON.parse(result.input[0].content.find(x => x.text?.startsWith("[{")).text)
  assert.deepEqual([...archived, ...result.input.slice(1)], before.input)
  assert.deepEqual(result.input.at(-1), before.input.at(-1))
  assert.equal(result.instructions, before.instructions)
  assert.equal(result.stream, true)
  assert.deepEqual(body, before, "Do not mutate the input shared with other routing attempts")
})

test("a single user task with 105 completed tool calls is packed too", () => {
  const input = [user("Update README; retry_limit=7")]
  for (let i = 0; i < 105; i++) input.push(
    { type: "function_call", call_id: `call_${i}`, name: "read", arguments: JSON.stringify({ step: i }) },
    { type: "function_call_output", call_id: `call_${i}`, output: `step ${i}` },
  )
  const result = onProvider({ model: "omni/gpt-6.1-sol", input }, context())
  assert.ok(modelTurns(result.input) < 100)
  assert.match(result.input[0].content[1].text, /Update README; retry_limit=7/)
  const archived = JSON.parse(result.input[0].content.find(x => x.text?.startsWith("[{")).text)
  assert.deepEqual([...archived, ...result.input.slice(1)], input)
  const native = result.input.slice(1)
  for (const output of native.filter(x => x.type === "function_call_output")) {
    assert.ok(native.some(x => x.type === "function_call" && x.call_id === output.call_id))
  }
})

test("100 user rounds and short requests are unchanged", () => {
  for (const count of [1, 50, 100]) {
    const body = { input: rounds(count) }
    assert.strictEqual(onProvider(body, context()), body)
  }
})

test("other providers, origins and protocols are untouched, even when model names resemble Omni", () => {
  const body = { model: "omni/gpt-6.1-sol", input: rounds(101) }
  for (const ctx of [
    context({ provider: { id: "xingchi", origin: "https://api.xingchiapi.com" } }),
    context({ provider: { id: "omni", origin: "https://example.com" } }),
    context({ protocol: "chat" }), context({ protocol: "anthropic" }), context({ provider: undefined }),
  ]) assert.strictEqual(onProvider(body, ctx), body)
})

test("stateful chains, non-array input and disabled packing are not rewritten", () => {
  for (const body of [{ input: "Hello" }, { input: rounds(101), previous_response_id: "resp_old" }, { model: "x" }]) {
    assert.strictEqual(onProvider(body, context()), body)
  }
  const body = { input: rounds(101) }
  assert.strictEqual(onProvider(body, context({ options: { enabled: false } })), body)
})

test("system and developer messages retain their native roles", () => {
  const system = { role: "system", content: "System rules" }
  const developer = { role: "developer", content: "Developer rules" }
  const result = onProvider({ input: [system, developer, ...rounds(101)] }, context())
  assert.deepEqual(result.input.slice(0, 2), [system, developer])
  assert.ok(result.input.filter(x => x.role === "user").length < 100)
})

test("unfinished calls and cross-boundary item references are never orphaned", () => {
  const input = [user("task"), { type: "function_call", call_id: "pending", id: "item_pending", name: "read", arguments: "{}" }, ...rounds(110)]
  const body = { input }
  assert.strictEqual(onProvider(body, context()), body, "Unsafe cut must fail open rather than lose pending work")
  input.push({ type: "item_reference", id: "item_pending" })
  assert.strictEqual(onProvider(body, context()), body)
})

test("repeat packing flattens previous archives and retains images natively", () => {
  const image = { type: "input_image", image_url: "data:image/png;base64,AAAA" }
  const input = rounds(101)
  input[0].content.push(image)
  const first = onProvider({ input }, context())
  const second = onProvider({ input: [...first.input, ...rounds(101)] }, context())
  const archive = JSON.parse(second.input[0].content.find(x => x.text?.startsWith("[{")).text)
  assert.equal(archive[0].content[0].text, "task 0")
  assert.deepEqual(archive[0].content[1], { archived_attachment: 1, original_type: "input_image" })
  assert.deepEqual(second.input[0].content.at(-1), image)
  assert.equal(archive.filter(x => x.content?.[0]?.text?.includes("EARLIER CONVERSATION")).length, 0)
})

test("custom budgets and provider id are validated", () => {
  const body = { input: rounds(31) }
  const ctx = context({ provider: { id: "omni-personal", origin: "https://sub.omniai.cc" }, options: { provider: "omni-personal", maxUserTurns: 20, maxModelTurns: 20 } })
  assert.ok(onProvider(body, ctx).input.filter(x => x.role === "user").length <= 20)
  for (const value of [0, -1, "20", 1.5, null]) {
    assert.strictEqual(onProvider(body, context({ options: { maxUserTurns: value, maxModelTurns: value } })), body)
  }
})

test("reasoning and parallel calls stay together when the model budget cuts within one user task", () => {
  const input = [user("Complete the task")]
  for (let i = 0; i < 35; i++) input.push(
    { type: "reasoning", id: `reason_${i}`, encrypted_content: `sealed_${i}`, summary: [] },
    { type: "function_call", call_id: `a_${i}`, name: "read", arguments: "{}" },
    { type: "function_call", call_id: `b_${i}`, name: "read", arguments: "{}" },
    { type: "function_call_output", call_id: `a_${i}`, output: "a" },
    { type: "function_call_output", call_id: `b_${i}`, output: "b" },
  )
  const result = onProvider({ input }, context())
  assert.ok(modelTurns(result.input) < 100)
  assert.equal(result.input[1].type, "reasoning")
  const archived = JSON.parse(result.input[0].content.find(x => x.text?.startsWith("[{")).text)
  assert.deepEqual([...archived, ...result.input.slice(1)], input)
})

test("an output or item reference on the recent side retains its old target", () => {
  for (const link of [
    { type: "function_call_output", call_id: "early", output: "late result" },
    { type: "item_reference", id: "early_item" },
  ]) {
    const input = [user("first"), { type: "function_call", id: "early_item", call_id: "early", name: "read", arguments: "{}" },
      { type: "function_call_output", call_id: "early", output: "done" }, ...rounds(110), link]
    const body = { input }
    assert.strictEqual(onProvider(body, context()), body)
  }
})

test("custom origin is explicit; a missing origin still matches the exact provider id", () => {
  const body = { input: rounds(101) }
  const local = context({ provider: { id: "omni", origin: "http://127.0.0.1:1234" }, options: { origin: "http://127.0.0.1:1234" } })
  assert.notStrictEqual(onProvider(body, local), body)
  assert.notStrictEqual(onProvider(body, context({ provider: { id: "omni" } })), body)
  for (const origin of ["https://sub.omniai.cc/", "https://sub.omniai.cc/v1", "HTTPS://SUB.OMNIAI.CC"]) {
    assert.notStrictEqual(onProvider(body, context({ provider: { id: "omni", origin } })), body, origin)
  }
  assert.strictEqual(onProvider(body, context({ provider: { id: "omni", origin: "https://sub.omniai.cc.evil.example" } })), body)
})

test("a developer message mid-history keeps its place when it is on the recent side", () => {
  const early = { role: "developer", content: "Early rule" }
  const late = { role: "developer", content: "Permissions changed" }
  const input = [early, ...rounds(101)]
  input.splice(input.length - 3, 0, late)
  const result = onProvider({ input }, context())
  assert.deepEqual(result.input[0], early)
  assert.match(result.input[1].content[0].text, /^EARLIER CONVERSATION/)
  const lateAt = result.input.indexOf(late)
  assert.equal(result.input[lateAt + 1], input[input.indexOf(late) + 1], "Late developer item still precedes what it preceded")
  assert.deepEqual(result.input.slice(lateAt), input.slice(input.indexOf(late)))
})

test("an item with a non-string type passes through instead of throwing", () => {
  const input = rounds(101)
  input.splice(10, 0, { type: 42, call_id: "odd" })
  assert.doesNotThrow(() => onProvider({ input }, context()))
})

test("when the whole history is archived (kept === 0), privileged items still lead and nothing is lost", () => {
  const developer = { role: "developer", content: "Rules" }
  const input = [developer, user("Run the steps")]
  for (let i = 0; i < 4; i++) input.push(
    { type: "reasoning", id: `r_${i}`, encrypted_content: `s_${i}`, summary: [] },
    { type: "function_call", call_id: `c_${i}`, name: "read", arguments: "{}" },
    { type: "function_call_output", call_id: `c_${i}`, output: `out ${i}` },
  )
  const result = onProvider({ input }, context({ options: { maxModelTurns: 6 } }))
  assert.equal(result.input.length, 2)
  assert.deepEqual(result.input[0], developer)
  const archived = JSON.parse(result.input[1].content.find(x => x.text?.startsWith("[{")).text)
  assert.deepEqual(archived, input.slice(1))
  assert.match(result.input[1].content[1].text, /Run the steps/)
})
