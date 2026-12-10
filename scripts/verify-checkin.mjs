// Actual Magpie/Bun plugin host, fake accounts and a local Omni panel only.
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdtemp, readdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { createInterface } from "node:readline"
import { spawn, spawnSync } from "node:child_process"

const root = resolve(fileURLToPath(new URL("../", import.meta.url)))
const sandbox = await mkdtemp(join(process.env.OPENCODE_TEMP_DIR ?? tmpdir(), "omni-checkin-test-"))
const config = join(sandbox, "config", "magpie")
const cache = join(sandbox, "cache")
const executable = process.env.MAGPIE_BIN ?? (process.platform === "win32" ? "magpie.com" : "magpie")
const env = { ...process.env, HOME: sandbox, USERPROFILE: sandbox, APPDATA: sandbox, LOCALAPPDATA: sandbox,
  XDG_CONFIG_HOME: join(sandbox, "config"), XDG_CACHE_HOME: cache, MAGPIE_PLUGIN_MARKET: "off", OMNI_PROFILE: join(sandbox, "browser") }
let host, hostLog = "", sequence = 0
const pending = new Map()
const claims = new Map()
const expired = new Set()
const calls = []
const upstream = createServer(async (req, res) => {
  let body = ""
  for await (const chunk of req) body += chunk
  const token = req.headers.authorization?.replace(/^Bearer /, "") ?? ""
  const name = token.replace(/^(?:panel|sk)-/, "").replace(/-renewed$/, "")
  calls.push({ path: req.url, method: req.method, token })
  const send = (data, status = 200, code = 0) => res.writeHead(status, { "content-type": "application/json" })
    .end(JSON.stringify({ code, data, message: code === 0 ? "success" : "already claimed" }))
  if (req.url === "/login" && process.env.OMNI_VERIFY_BROWSER === "1") return res.writeHead(200, { "content-type": "text/html" }).end(
    '<!doctype html><title>Omni local login test</title><p>Local test account only. This window closes automatically.</p><script>localStorage.setItem("auth_token","panel-c");localStorage.setItem("refresh_token","refresh-c");localStorage.setItem("token_expires_at",String(Date.now()+3600000))</script>')
  if (req.url === "/api/v1/auth/refresh") {
    const name = JSON.parse(body).refresh_token.replace(/^refresh-/, "")
    return send({ access_token: `panel-${name}-renewed`, refresh_token: `refresh-${name}-renewed`, expires_in: 3600 })
  }
  if (expired.has(token)) return send(null, 401, 401)
  if (req.url === "/v1/models") return res.writeHead(200, { "content-type": "application/json" })
    .end(JSON.stringify({ data: [{ id: "gpt-6.1-sol" }] }))
  if (req.url === "/api/v1/auth/me") return send({ id: name === "a" ? 1 : 2, email: `${name}@example.test`, balance: 100 })
  if (req.url.startsWith("/api/v1/keys")) return send({ items: [{ key: `sk-${name}`, group_id: 1, status: "active" }], pages: 1 })
  const state = { enabled: true, checked_in: claims.has(name), can_checkin: !claims.has(name), amount: 10,
    streak: claims.has(name) ? 1 : 0, next_reset_at: "2026-12-11T00:00:00+08:00" }
  if (req.url === "/api/checkin/status") return send(state)
  if (req.url === "/api/checkin" && req.method === "POST") {
    if (claims.has(name)) return send(null, 409, 409)
    claims.set(name, 1)
    return send({ amount: 10, streak: 1 })
  }
  send(null, 404, 404)
})

async function cli(...args) {
  const child = spawn(executable, args, { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
  let stdout = "", stderr = ""
  child.stdout.on("data", chunk => { stdout += chunk })
  child.stderr.on("data", chunk => { stderr += chunk })
  const timeout = setTimeout(() => child.kill(), 25000)
  try {
    await new Promise((resolve, reject) => {
      child.once("error", reject)
      child.once("exit", code => code === 0 ? resolve() : reject(Error(`magpie ${args[0]}: ${stderr}\n${stdout}`)))
    })
    return stdout
  } finally { clearTimeout(timeout) }
}

function rpc(method, params) {
  const id = ++sequence
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(Error(`Plugin host ${method} timed out: ${hostLog}`)) }, 20000)
    pending.set(id, { resolve, reject, timer })
    host.stdin.write(JSON.stringify({ id, method, params }) + "\n")
  })
}

try {
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve))
  const reservation = createServer()
  await new Promise(resolve => reservation.listen(0, "127.0.0.1", resolve))
  env.MAGPIE_ADDR = `127.0.0.1:${reservation.address().port}`
  await new Promise(resolve => reservation.close(resolve))
  const site = `http://127.0.0.1:${upstream.address().port}`
  await cli("plugin", "add", root)
  await cli("plugin", "options", root, JSON.stringify({ origin: site }))
  const listed = JSON.parse(await cli("plugin", "--json"))
  const provider = listed.providers.find(provider => provider.id === "omni")
  assert.ok(provider?.checkin && provider?.usage && provider?.renews)
  assert.equal(provider.methods.length, 3)
  assert.ok(listed.middleware[root].hooks.includes("onProvider"))
  console.log("Magpie recognizes Omni account/checkin/usage/refresh and the existing middleware")

  const hostDir = join(cache, "magpie", "plugin-host")
  const hostFile = (await readdir(hostDir)).find(name => /^host-.*\.js$/.test(name))
  assert.ok(hostFile, "Magpie must release its actual plugin host")
  host = spawn(process.env.MAGPIE_BUN ?? (process.platform === "win32" ? "bun.exe" : "bun"), [join(hostDir, hostFile)], {
    // Chromium needs the real OS user folders on Windows; its own profile stays isolated below sandbox.
    env: process.env.OMNI_VERIFY_BROWSER === "1" ? { ...env, USERPROFILE: process.env.USERPROFILE,
      APPDATA: process.env.APPDATA, LOCALAPPDATA: process.env.LOCALAPPDATA } : env,
    cwd: sandbox, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
  })
  host.stderr.on("data", chunk => { hostLog += chunk })
  host.on("error", error => { for (const job of pending.values()) { clearTimeout(job.timer); job.reject(error) }; pending.clear() })
  const lines = createInterface({ input: host.stdout })
  lines.on("line", text => {
    const message = JSON.parse(text)
    const job = pending.get(message.id)
    if (!job) return
    pending.delete(message.id)
    clearTimeout(job.timer)
    if (message.error) job.reject(Error(message.error.message))
    else job.resolve(message.result)
  })
  const initialized = await rpc("init", { authPath: join(config, "plugin-auth.json"), directory: config,
    plugins: [{ spec: root, target: root, path: true, options: { panelBaseUrl: site, baseUrl: `${site}/v1` } }] })
  assert.ok(!initialized.plugins.some(plugin => plugin.error), JSON.stringify(initialized))
  const accounts = []
  for (const name of ["a", "b"]) {
    const signed = await rpc("apiKey", { provider: "omni", method: 2, inputs: { accessToken: `panel-${name}`, refreshToken: `refresh-${name}` } })
    assert.equal(signed.ok, true, JSON.stringify(signed))
    accounts.push(signed.account)
    const loader = await rpc("load", { provider: "omni", account: signed.account })
    assert.equal(loader.apiKey, `sk-${name}`)
    const first = await rpc("checkin", { provider: "omni", account: signed.account })
    assert.equal(first.outcome, "claimed", JSON.stringify(first))
    assert.equal(first.credit, 10)
    assert.equal(first.streak, 1)
    const second = await rpc("checkin", { provider: "omni", account: signed.account })
    assert.equal(second.outcome, "done")
    const usage = await rpc("usage", { provider: "omni", account: signed.account })
    assert.match(JSON.stringify(usage), /今日已签到/)
    assert.match(JSON.stringify(usage), new RegExp(`${name}@example.test`))
    console.log(`Account ${name}: token login → API key loader → claimed $10 → already done → usage card`)
    expired.add(`panel-${name}`)
    const renewed = await rpc("checkin", { provider: "omni", account: signed.account })
    assert.equal(renewed.outcome, "done", JSON.stringify(renewed))
    const again = await rpc("checkin", { provider: "omni", account: signed.account })
    assert.equal(again.outcome, "done")
    assert.equal((await rpc("load", { provider: "omni", account: signed.account })).apiKey, `sk-${name}`)
    console.log(`Account ${name}: expired panel session renewed and saved under the host lock; model key retained`)
  }
  assert.notEqual(accounts[0], accounts[1])
  assert.equal(calls.filter(call => call.path === "/api/checkin" && call.method === "POST").length, 2)
  assert.equal(calls.filter(call => call.path === "/api/v1/auth/refresh").length, 2)
  assert.ok(calls.filter(call => call.path.startsWith("/api/checkin")).every(call => call.token.startsWith("panel-")))
  assert.ok(calls.filter(call => call.path === "/v1/models").every(call => call.token.startsWith("sk-")))
  if (process.env.OMNI_VERIFY_BROWSER === "1") {
    const started = await rpc("authorize", { provider: "omni", method: 0 })
    assert.equal(started.ok, true, JSON.stringify(started))
    assert.equal(started.opened, true)
    const signed = await rpc("callback", { session: started.session })
    assert.equal(signed.ok, true, JSON.stringify(signed))
    assert.equal((await rpc("load", { provider: "omni", account: signed.account })).apiKey, "sk-c")
    assert.deepEqual(await readdir(env.OMNI_PROFILE), [])
    console.log("Real Chrome/Edge browser login → local fake session → saved account → API key loader → profile cleaned")
  }
  console.log(`Check-in host integration passed. Fake accounts only: ${sandbox}`)
} finally {
  if (host?.pid && host.exitCode === null) {
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(host.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" })
    else host.kill()
  }
  for (const job of pending.values()) { clearTimeout(job.timer); job.reject(Error("Host closed")) }
  upstream.closeAllConnections()
  await new Promise(resolve => upstream.close(resolve))
}
