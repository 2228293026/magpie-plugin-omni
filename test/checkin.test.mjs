import test from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { OmniPlugin } from "../index.mjs"
import { openBrowserSession, readBrowserSession } from "../browser.mjs"

const oauth = (name = "a") => ({ type: "oauth", access: `sk-${name}`, panelToken: `panel-${name}`,
  refresh: `refresh-${name}`, accountId: `${name}@example.test`, uid: name, expires: 1 })
const ready = { enabled: true, checked_in: false, can_checkin: true, amount: 10, streak: 2,
  next_reset_at: "2026-12-11T00:00:00+08:00" }

async function fixture(run) {
  const calls = []
  let handler = () => ({ data: ready })
  const server = createServer(async (req, res) => {
    let body = ""
    for await (const chunk of req) body += chunk
    const call = { path: req.url, method: req.method, token: req.headers.authorization, body: body ? JSON.parse(body) : null }
    calls.push(call)
    const result = handler(call)
    res.writeHead(result.http ?? 200, { "content-type": "application/json" })
    res.end(result.raw ?? JSON.stringify({ code: result.code ?? 0, data: result.data, message: result.message }))
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  const site = `http://127.0.0.1:${server.address().port}`
  let stored = oauth()
  let lockCalls = 0
  let lockTail = Promise.resolve()
  const input = { client: { auth: {
    async set({ path, body }) { assert.equal(path.id, "omni"); stored = body },
    async lock({ path }, callback) {
      assert.equal(path.id, "omni")
      lockCalls++
      const work = lockTail.then(() => callback(stored))
      lockTail = work.catch(() => {})
      return work
    },
  } } }
  const plugin = await OmniPlugin(input, { panelBaseUrl: site, baseUrl: `${site}/v1` })
  try { await run({ site, plugin, input, calls, getAuth: async () => stored,
    setAuth: value => { stored = value }, setHandler: value => { handler = value }, lockCalls: () => lockCalls }) }
  finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
}

test("checkin reads the actual Omni endpoint, claims once, and reports true streak only", () => fixture(async f => {
  f.setHandler(call => ({ data: call.method === "POST" ? { amount: 30, streak: 3 } : ready }))
  assert.deepEqual(await f.plugin.auth.checkin(f.getAuth), { outcome: "claimed", credit: 30, streak: 3, message: "签到成功，获得 $30 站内额度" })
  assert.deepEqual(f.calls.map(c => [c.path, c.method, c.token]), [
    ["/api/checkin/status", "GET", "Bearer panel-a"], ["/api/checkin", "POST", "Bearer panel-a"],
  ])
  assert.ok(f.calls.every(c => c.token !== "Bearer sk-a"))
  f.setHandler(call => ({ data: call.method === "POST" ? { amount: 10, total_count: 99 } : ready }))
  assert.equal((await f.plugin.auth.checkin(f.getAuth)).streak, undefined)
}))

test("already claimed, paused, ineligible, malformed, and API-key-only accounts never POST", () => fixture(async f => {
  for (const [data, outcome] of [
    [{ ...ready, checked_in: true, can_checkin: false }, "done"],
    [{ enabled: false }, "inactive"], [{ ...ready, can_checkin: false }, "ineligible"],
    [{}, "failed"], [null, "failed"],
  ]) {
    f.setHandler(() => ({ data }))
    assert.equal((await f.plugin.auth.checkin(f.getAuth)).outcome, outcome)
  }
  f.setAuth({ type: "api", key: "sk-api-only" })
  assert.equal((await f.plugin.auth.checkin(f.getAuth)).outcome, "ineligible")
  assert.ok(f.calls.every(c => c.method === "GET"))
}))

test("HTTP and business failures, captcha, duplicates and missing awards are not successes", () => fixture(async f => {
  for (const [reply, expected] of [
    [{ http: 409, code: 409 }, "done"], [{ http: 403, code: 403, message: "每日签到已暂停" }, "inactive"],
    [{ http: 403, code: 403, message: "账号已禁用" }, "ineligible"],
    [{ http: 403, code: "CAPTCHA_REQUIRED" }, "captcha"],
    [{ http: 502, raw: "upstream unavailable" }, "failed"],
    [{ code: 1, message: "失败" }, "failed"], [{ data: {} }, "failed"], [{ raw: "<html>login</html>" }, "failed"],
  ]) {
    f.setHandler(call => call.method === "GET" ? { data: ready } : reply)
    const result = await f.plugin.auth.checkin(f.getAuth)
    assert.equal(result.outcome, expected, JSON.stringify(reply))
  }
}))

test("401 renews with the account lock, preserves all credentials, and concurrent readers share renewal", () => fixture(async f => {
  const original = { ...oauth(), metadata: { custom: "keep" }, customTop: 42 }
  f.setAuth(original)
  f.setHandler(call => call.path === "/api/v1/auth/refresh"
    ? { data: { access_token: "panel-new", refresh_token: "refresh-new", expires_in: 3600 } }
    : call.token === "Bearer panel-a" ? { http: 401, code: 401 } : { data: { ...ready, checked_in: true } })
  const outcomes = await Promise.all([f.plugin.auth.checkin(f.getAuth), f.plugin.auth.checkin(f.getAuth)])
  assert.ok(outcomes.every(result => result.outcome === "done"))
  assert.equal(f.calls.filter(call => call.path === "/api/v1/auth/refresh").length, 1)
  assert.ok(f.lockCalls() >= 1)
  const renewed = await f.getAuth()
  assert.equal(renewed.access, "sk-a")
  assert.equal(renewed.refresh, "refresh-new")
  assert.equal(renewed.panelToken, "panel-new")
  assert.deepEqual(renewed.metadata, original.metadata)
  assert.equal(renewed.customTop, 42)
}))

test("older hosts without renewal locks do not spend refresh tokens", () => fixture(async f => {
  delete f.input.client.auth.lock
  f.setHandler(() => ({ http: 401, code: 401 }))
  const result = await f.plugin.auth.checkin(f.getAuth)
  assert.equal(result.outcome, "failed")
  assert.match(result.message, /续期锁/)
  assert.equal(f.calls.length, 1)
}))

test("a concurrent sign-out does not recreate the account from stale credentials", () => fixture(async f => {
  f.input.client.auth.lock = async (_path, callback) => callback(undefined)
  f.setHandler(() => ({ http: 401, code: 401 }))
  const result = await f.plugin.auth.checkin(f.getAuth)
  assert.equal(result.outcome, "failed")
  assert.match(result.message, /已退出/)
  assert.equal(f.calls.length, 1)
}))

test("replacing an account while a request is pending never checks in the replacement", () => fixture(async f => {
  f.input.client.auth.lock = async (_path, callback) => callback(oauth("b"))
  f.setHandler(() => ({ http: 401, code: 401 }))
  const result = await f.plugin.auth.checkin(f.getAuth)
  assert.equal(result.outcome, "failed")
  assert.match(result.message, /已切换/)
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].token, "Bearer panel-a")
}))

test("switching accounts between status and claim does not send a claim for either account", () => fixture(async f => {
  f.setHandler(() => { f.setAuth(oauth("b")); return { data: ready } })
  const result = await f.plugin.auth.checkin(f.getAuth)
  assert.equal(result.outcome, "failed")
  assert.match(result.message, /已切换/)
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].method, "GET")
}))

test("switching accounts while the refresh response is in flight cannot overwrite the new account", () => fixture(async f => {
  f.setHandler(call => {
    if (call.path === "/api/v1/auth/refresh") {
      f.setAuth(oauth("b"))
      return { data: { access_token: "panel-new", refresh_token: "refresh-new", expires_in: 3600 } }
    }
    return { http: 401, code: 401 }
  })
  const result = await f.plugin.auth.checkin(f.getAuth)
  assert.equal(result.outcome, "failed")
  assert.match(result.message, /已切换/)
  assert.equal((await f.getAuth()).uid, "b")
  assert.equal(f.calls.length, 2)
}))

test("a temporary persistence error retries saving the rotated token without spending the old token again", () => fixture(async f => {
  const save = f.input.client.auth.set
  let attempts = 0
  f.input.client.auth.set = async args => {
    if (attempts++ === 0) throw Error("EBUSY")
    await save(args)
  }
  f.setHandler(call => call.path === "/api/v1/auth/refresh"
    ? { data: { access_token: "panel-new", refresh_token: "refresh-new", expires_in: 3600 } }
    : call.token === "Bearer panel-a" ? { http: 401, code: 401 } : { data: { ...ready, checked_in: true, streak: 3 } })
  assert.equal((await f.plugin.auth.checkin(f.getAuth)).outcome, "failed")
  const retried = await f.plugin.auth.checkin(f.getAuth)
  assert.equal(retried.outcome, "done")
  assert.equal(retried.streak, 3)
  assert.equal(f.calls.filter(call => call.path === "/api/v1/auth/refresh").length, 1)
  assert.equal((await f.getAuth()).refresh, "refresh-new")
  assert.equal(attempts, 2)
}))

test("host proactive renewal reuses a rotated session left by a failed manual save", () => fixture(async f => {
  f.input.client.auth.set = async () => { throw Error("EBUSY") }
  f.setHandler(call => call.path === "/api/v1/auth/refresh"
    ? { data: { access_token: "panel-new", refresh_token: "refresh-new", expires_in: 3600 } }
    : { http: 401, code: 401 })
  assert.equal((await f.plugin.auth.checkin(f.getAuth)).outcome, "failed")
  const renewed = await f.plugin.auth.refresh(await f.getAuth())
  assert.equal(renewed.refresh, "refresh-new")
  assert.equal(renewed.access, "sk-a")
  assert.equal(f.calls.filter(call => call.path === "/api/v1/auth/refresh").length, 1)
}))

test("API accounts renew their panel token without changing the model key", () => fixture(async f => {
  f.setAuth({ type: "api", key: "sk-api", metadata: { panelToken: "panel-a", refreshToken: "refresh-a", extra: 7 } })
  f.setHandler(call => call.path === "/api/v1/auth/refresh"
    ? { data: { access_token: "panel-new", refresh_token: "refresh-new", expires_in: 10 } }
    : call.token === "Bearer panel-a" ? { http: 401, code: 401 } : { data: { ...ready, checked_in: true } })
  assert.equal((await f.plugin.auth.checkin(f.getAuth)).outcome, "done")
  assert.equal((await f.getAuth()).key, "sk-api")
  assert.equal((await f.getAuth()).metadata.panelToken, "panel-new")
  assert.equal((await f.getAuth()).metadata.extra, 7)
}))

test("accounts do not share keys, sessions or usage; usage does not claim", () => fixture(async f => {
  f.setHandler(call => ({ data: call.path === "/api/v1/auth/me" ? { email: call.token, balance: 12.5 }
    : { ...ready, checked_in: call.token === "Bearer panel-a", streak: 4 } }))
  for (const name of ["a", "b"]) {
    f.setAuth(oauth(name))
    assert.equal((await f.plugin.auth.loader(f.getAuth)).apiKey, `sk-${name}`)
    const usage = await f.plugin.auth.usage(f.getAuth)
    assert.equal(usage.user, `Bearer panel-${name}`)
    assert.equal(usage.windows[0].balance, 12.5)
    assert.equal(usage.windows[1].aside, true)
    assert.match(usage.windows[1].display, name === "a" ? /今日已签到/ : /今日可领取/)
  }
  assert.ok(f.calls.every(call => call.method === "GET"))
}))

test("token login validates account ownership and reuses active existing keys without provisioning", () => fixture(async f => {
  f.setHandler(call => ({ data: call.path === "/api/v1/auth/me" ? { id: 7, email: "a@example.test" } : { items: [
    { key: "sk-disabled", group_id: 1, status: "disabled" },
    { key: "sk-unbound", group_id: null, status: "active" },
    { key: "sk-spent", group_id: 1, quota: 10, quota_used: 10 },
    { key: "sk-available", group_id: 1, status: "active" },
  ], pages: 1 } }))
  const method = f.plugin.auth.methods[2]
  const result = await method.authorize({ accessToken: JSON.stringify({ auth_token: "panel-a", refresh_token: "refresh-a" }) })
  assert.equal(result.type, "success")
  assert.equal(result.key, "sk-available")
  assert.equal(result.accountId, "a@example.test")
  assert.equal(result.metadata.refreshToken, "refresh-a")
  const mismatch = await method.authorize({ accessToken: "panel-a", apiKey: "sk-other-account" })
  assert.equal(mismatch.type, "failed")
  assert.ok(f.calls.every(call => call.method === "GET"))
}))

test("config preserves user models and host refresh preserves the API key", () => fixture(async f => {
  const existing = { api: "https://custom.example/v1", models: { custom: { name: "Custom" } } }
  const cfg = { provider: { omni: existing } }
  await f.plugin.config(cfg)
  assert.equal(cfg.provider.omni, existing)
  f.setHandler(() => ({ data: { access_token: "renewed", expires_in: 3600 } }))
  const result = await f.plugin.auth.refresh(oauth())
  assert.equal(result.access, "sk-a")
  assert.equal(result.panelToken, "renewed")
  assert.equal(result.refresh, "refresh-a")
}))

test("browser profiles are unique and cleanup preserves sibling data", async () => {
  const root = await mkdtemp(join(process.env.OPENCODE_TEMP_DIR ?? tmpdir(), "omni-browser-test-"))
  const previous = process.env.OMNI_BROWSER
  process.env.OMNI_BROWSER = process.execPath
  const sessions = []
  try {
    await writeFile(join(root, "keep"), "previous-account")
    sessions.push(await openBrowserSession("https://sub.omniai.cc/login", { profileRoot: root }))
    sessions.push(await openBrowserSession("https://sub.omniai.cc/login", { profileRoot: root }))
    assert.notEqual(sessions[0].profilePath, sessions[1].profilePath)
    assert.deepEqual(await readdir(sessions[0].profilePath), [])
    await sessions[0].close()
    await sessions[0].close()
    assert.ok((await readdir(root)).includes("keep"))
    assert.ok((await readdir(root)).includes(sessions[1].profilePath.split(/[\\/]/).at(-1)))
  } finally {
    await Promise.all(sessions.map(session => session.close()))
    if (previous === undefined) delete process.env.OMNI_BROWSER
    else process.env.OMNI_BROWSER = previous
    await rm(root, { recursive: true, force: true })
  }
  const result = await readBrowserSession(async expression => {
    assert.match(expression, /location\.origin === "https:\/\/sub\.omniai\.cc"/)
    return { access: "panel-a", refresh: "refresh-a", expiresAt: "1234" }
  }, "https://sub.omniai.cc")
  assert.equal(result.accessToken, "panel-a")
  assert.equal(result.expiresAt, 1234)
})
