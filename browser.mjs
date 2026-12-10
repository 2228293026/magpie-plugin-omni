// Adapted from magpie-plugin-xingchi/browser.mjs (MIT, copyright 2026 postdare).
// Each login owns a fresh profile and only reads sessions from the configured origin.
import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"

export function findBrowser(env = process.env, platform = process.platform) {
  if (env.OMNI_BROWSER && existsSync(env.OMNI_BROWSER)) return env.OMNI_BROWSER
  const candidates = platform === "win32" ? [
    join(env.PROGRAMFILES || "", "Google/Chrome/Application/chrome.exe"),
    join(env["PROGRAMFILES(X86)"] || "", "Google/Chrome/Application/chrome.exe"),
    join(env.LOCALAPPDATA || "", "Google/Chrome/Application/chrome.exe"),
    join(env.PROGRAMFILES || "", "Microsoft/Edge/Application/msedge.exe"),
    join(env["PROGRAMFILES(X86)"] || "", "Microsoft/Edge/Application/msedge.exe"),
  ] : platform === "darwin" ? [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
  ] : ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge"]
  return candidates.find(path => existsSync(path)) ?? ""
}

export function browserArgs(profile, port, url) {
  return [`--user-data-dir=${profile}`, `--remote-debugging-port=${port}`, "--remote-debugging-address=127.0.0.1",
    "--no-first-run", "--no-default-browser-check", "--disable-sync", "--disable-default-apps",
    "--disable-background-mode", "--new-window", url]
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port
      server.close(error => error ? reject(error) : resolve(port))
    })
  })
}

export function cdpEvaluate(url, expression, WebSocketImpl = globalThis.WebSocket) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocketImpl(url)
    const timer = setTimeout(() => finish(Error("浏览器读取会话超时")), 2500)
    let finished = false
    function finish(error, value) {
      if (finished) return
      finished = true
      clearTimeout(timer)
      try { ws.close() } catch {}
      if (error) reject(error)
      else resolve(value)
    }
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true } }))
    ws.onerror = () => finish(Error("无法连接登录浏览器"))
    ws.onclose = () => finish(Error("登录浏览器已关闭"))
    ws.onmessage = event => {
      let message
      try { message = JSON.parse(String(event.data)) } catch { return }
      if (message.id !== 1) return
      if (message.error || message.result?.exceptionDetails) return finish(Error("暂时无法读取登录页面会话"))
      finish(null, message.result?.result?.value)
    }
  })
}

export async function readBrowserSession(evaluate, site) {
  const value = await evaluate(`location.origin === ${JSON.stringify(new URL(site).origin)} ? ({access: localStorage.getItem("auth_token"), refresh: localStorage.getItem("refresh_token"), expiresAt: localStorage.getItem("token_expires_at")}) : null`)
  if (typeof value?.access !== "string" || !value.access.trim()) return null
  return { accessToken: value.access.trim(), refreshToken: typeof value.refresh === "string" ? value.refresh.trim() : "",
    expiresAt: Number(value.expiresAt) > 0 ? Number(value.expiresAt) : 0 }
}

const active = new Set()
process.once("exit", () => { for (const child of active) { try { child.kill() } catch {} } })

export async function openBrowserSession(url, { site = new URL(url).origin, signal,
  profileRoot = process.env.OMNI_PROFILE ?? join(process.env.OPENCODE_TEMP_DIR ?? tmpdir(), "magpie-omni-browser") } = {}) {
  signal?.throwIfAborted()
  const browser = findBrowser()
  if (!browser) throw Error("没有找到 Chrome 或 Edge，请设置 OMNI_BROWSER 或使用网页令牌登录")
  const port = await freePort()
  await mkdir(profileRoot, { recursive: true, mode: 0o700 })
  const profile = await mkdtemp(join(profileRoot, "login-"))
  const child = spawn(browser, browserArgs(profile, port, url), { stdio: "ignore", windowsHide: false })
  active.add(child)
  let exited = false, spawnError, closing
  child.once("exit", () => { exited = true })
  child.once("error", error => { spawnError = error; exited = true })
  const abort = () => { void close() }
  signal?.addEventListener("abort", abort, { once: true })
  const cleanupTimer = setTimeout(abort, 5 * 60 * 1000)
  cleanupTimer.unref?.()

  async function close() {
    if (closing) return closing
    signal?.removeEventListener("abort", abort)
    clearTimeout(cleanupTimer)
    closing = (async () => {
      if (child.exitCode === null && child.signalCode === null) {
        if (process.platform === "win32" && child.pid) {
          const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true })
          await new Promise(resolve => { killer.once("exit", resolve); killer.once("error", resolve) })
        } else { try { child.kill("SIGTERM") } catch {} }
        if (child.exitCode === null && child.signalCode === null) {
          await Promise.race([new Promise(resolve => child.once("exit", resolve)), delay(1000)])
          if (child.exitCode === null && child.signalCode === null) { try { child.kill("SIGKILL") } catch {} }
        }
      }
      active.delete(child)
      await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {})
    })()
    return closing
  }
  if (signal?.aborted) await close()

  return { profilePath: profile, close,
    async session(timeoutMs, callbackSignal) {
      const abortCallback = () => { void close() }
      callbackSignal?.addEventListener("abort", abortCallback, { once: true })
      const deadline = Date.now() + timeoutMs
      try {
        while (!closing && !exited && !signal?.aborted && !callbackSignal?.aborted && Date.now() < deadline) {
          try {
            const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1200) })
            const targets = await response.json()
            const target = targets.find(target => {
              try { return target.type === "page" && new URL(target.url).origin === site && target.webSocketDebuggerUrl } catch { return false }
            })
            if (target) {
              const value = await readBrowserSession(expression => cdpEvaluate(target.webSocketDebuggerUrl, expression), site)
              if (value) return value
            }
          } catch {}
          await delay(500)
        }
        if (spawnError) throw Error(`无法启动登录浏览器：${spawnError.message}`)
        return null
      } finally { callbackSignal?.removeEventListener("abort", abortCallback) }
    },
  }
}
