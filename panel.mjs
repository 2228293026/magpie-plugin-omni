// Omni's panel session is separate from the API key used for model requests.
export const apiKeyOf = auth => auth?.key ?? auth?.access ?? ""
export const panelTokenOf = auth => auth?.panelToken ?? auth?.metadata?.panelToken ?? ""
export const refreshTokenOf = auth => auth?.refresh ?? auth?.metadata?.refreshToken ?? ""
const accountIdentity = auth => JSON.stringify([auth?.type, apiKeyOf(auth), auth?.accountId ?? auth?.metadata?.email ?? "", auth?.uid ?? ""])
export const sameAccount = (left, right) => !!left && !!right && accountIdentity(left) === accountIdentity(right)
export const sessionKey = auth => JSON.stringify([accountIdentity(auth), panelTokenOf(auth), refreshTokenOf(auth)])

export async function panelRequest(site, path, { token, method = "GET", body, signal } = {}) {
  const response = await fetch(`${site}${path}`, {
    method,
    headers: { accept: "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: signal ?? AbortSignal.timeout(10000),
    redirect: "error",
  })
  const text = await response.text()
  let parsed
  try { parsed = JSON.parse(text) } catch {}
  return { ok: response.ok && parsed?.code === 0, status: response.status,
    data: parsed?.data, code: parsed?.code, message: typeof parsed?.message === "string" ? parsed.message : "",
    reason: parsed?.reason, captcha: /captcha|turnstile|验证码|人机验证/i.test(`${parsed?.code ?? ""} ${parsed?.reason ?? ""} ${parsed?.message ?? ""}`) }
}

export function parseTokenInput(raw) {
  const text = String(raw ?? "").trim()
  if (!text.startsWith("{")) return { accessToken: text, refreshToken: "" }
  try {
    const value = JSON.parse(text)
    return { accessToken: String(value.auth_token ?? value.access_token ?? value.accessToken ?? "").trim(),
      refreshToken: String(value.refresh_token ?? value.refreshToken ?? "").trim() }
  } catch { return { accessToken: "", refreshToken: "" } }
}

export async function exchangeSession(site, auth, signal) {
  const refresh = refreshTokenOf(auth)
  if (!refresh) throw Error("网页会话已过期，请重新登录 Omni")
  const result = await panelRequest(site, "/api/v1/auth/refresh", {
    method: "POST", body: { refresh_token: refresh }, signal,
  })
  if (!result.ok || typeof result.data?.access_token !== "string" || !result.data.access_token) {
    throw Error(`网页会话续期失败：${result.message || `HTTP ${result.status}`}，请重试或重新登录 Omni`)
  }
  const data = result.data
  const expires = Number(data.expires_in) > 0 ? Date.now() + Number(data.expires_in) * 1000 : 0
  const nextRefresh = typeof data.refresh_token === "string" && data.refresh_token ? data.refresh_token : refresh
  return auth.type === "oauth"
    ? { ...auth, access: apiKeyOf(auth), panelToken: data.access_token, refresh: nextRefresh, expires }
    : { ...auth, metadata: { ...auth.metadata, panelToken: data.access_token, refreshToken: nextRefresh, expires } }
}

// A rotating refresh token must only be spent while the host's account lock is held.
export async function renewSession(input, provider, site, staleAuth, signal, pendingRenewals, getAuth) {
  let next
  let ran = false
  const pendingKey = sessionKey(staleAuth)
  if (input?.client?.auth?.lock) {
    await input.client.auth.lock({ path: { id: provider } }, async stored => {
      ran = true
      const current = stored
      if (!current || accountIdentity(current) !== accountIdentity(staleAuth)) {
        pendingRenewals?.delete(pendingKey)
        throw Error("该账号已退出或已切换，请重新发起 Omni 操作")
      }
      if (panelTokenOf(current) && panelTokenOf(current) !== panelTokenOf(staleAuth)) {
        pendingRenewals?.delete(pendingKey)
        next = current
        return
      }
      if (!input?.client?.auth?.set) throw Error("宿主无法保存续期会话，请重新登录 Omni")
      next = pendingRenewals?.get(pendingKey) ?? await exchangeSession(site, current, signal)
      // Keep a rotated session across a temporary save error, just as the host's refresh hook does.
      pendingRenewals?.set(pendingKey, next)
      let latest
      try { latest = await getAuth() }
      catch (error) { pendingRenewals?.delete(pendingKey); throw error }
      if (!sameAccount(latest, current)) {
        pendingRenewals?.delete(pendingKey)
        throw Error("该账号已退出或已切换，请重新发起 Omni 操作")
      }
      if (sessionKey(latest) !== sessionKey(current)) {
        pendingRenewals?.delete(pendingKey)
        next = latest
        return
      }
      await input.client.auth.set({ path: { id: provider }, body: next })
      pendingRenewals?.delete(pendingKey)
    })
  }
  if (!ran) throw Error("当前宿主不支持账号续期锁，请更新 Magpie 或重新登录 Omni")
  return next
}

export async function authenticatedRequest(input, provider, site, getAuth, path, options = {}, pendingRenewals) {
  let auth = await getAuth()
  const token = panelTokenOf(auth)
  if (!token) throw Error("该账号没有网页会话，请用 Omni 浏览器登录或网页令牌登录")
  const signal = options.signal ?? AbortSignal.timeout(12000)
  let result = await panelRequest(site, path, { ...options, token, signal })
  if (result.status === 401) {
    auth = await renewSession(input, provider, site, auth, signal, pendingRenewals, getAuth)
    result = await panelRequest(site, path, { ...options, token: panelTokenOf(auth), signal })
  }
  return result
}

export async function resolvePanelKey(site, token, explicitKey = "", signal) {
  const readSignal = signal ?? AbortSignal.timeout(12000)
  // Only reuse existing keys. Signing in never creates keys or changes their groups.
  for (let page = 1; page <= 50; page++) {
    const result = await panelRequest(site, `/api/v1/keys?page=${page}&page_size=100`, { token, signal: readSignal })
    if (!result.ok) throw Error(`无法读取账号 API key：${result.message || `HTTP ${result.status}`}`)
    const data = result.data
    const keys = Array.isArray(data) ? data : data?.items
    if (!Array.isArray(keys)) throw Error("账号 API key 列表格式异常")
    const key = keys.find(item => {
      if (typeof item?.key !== "string" || !item.key || explicitKey && item.key !== explicitKey) return false
      if (item.status && !["active", "enabled"].includes(item.status)) return false
      if (!(Number(item.group_id) > 0)) return false
      if (item.expires_at && Date.parse(item.expires_at) <= Date.now()) return false
      return !(Number(item.quota) > 0 && Number(item.quota_used) >= Number(item.quota))
    })
    if (key) return key.key
    if (Array.isArray(data) || Number.isSafeInteger(data?.pages) && page >= data.pages || keys.length < 100) break
  }
  throw Error(explicitKey ? "这把 API key 不属于当前网页账号，或已停用、过期、未绑定分组" : "账号中没有可用的现成 API key，请先在 Omni 面板创建并绑定分组")
}

export function checkinState(value) {
  if (!value || typeof value.enabled !== "boolean") return null
  if (!value.enabled) return { outcome: "inactive", message: "Omni 当前暂停每日签到" }
  if (typeof value.checked_in !== "boolean" || typeof value.can_checkin !== "boolean") return null
  if (value.checked_in) return { outcome: "done", message: "今天已签到",
    ...(Number.isSafeInteger(value.streak) && value.streak >= 0 ? { streak: value.streak } : {}) }
  if (!value.can_checkin) return { outcome: "ineligible", message: "该账号当前不可签到，请在 Omni 签到页面查看原因" }
  return { outcome: "available" }
}

export function checkinFailure(result, site) {
  if (result.captcha) return { outcome: "captcha", message: `请前往 ${site}/custom/daily-checkin 完成人机验证后重试` }
  if (result.status === 409) return { outcome: "done", message: "今天已经签过到了" }
  if (result.status === 403 && /暂停|关闭/.test(result.message)) return { outcome: "inactive", message: "Omni 当前暂停每日签到" }
  if (result.status === 403) return { outcome: "ineligible", message: result.message || "账号没有签到权限" }
  return { outcome: "failed", message: `签到失败：${result.message || `HTTP ${result.status}`}` }
}
