import { openBrowserSession } from "./browser.mjs"
import { apiKeyOf, panelTokenOf, sameAccount, sessionKey, parseTokenInput, panelRequest, exchangeSession,
  authenticatedRequest, resolvePanelKey, checkinState, checkinFailure } from "./panel.mjs"

export const OmniPlugin = async (input, options = {}) => {
  options ??= {}
  const providerId = options.provider ?? "omni"
  const site = new URL(options.panelBaseUrl ?? options.origin ?? "https://sub.omniai.cc").origin
  const baseURL = options.baseUrl ?? `${site}/v1`
  const pendingRenewals = new Map()
  const request = (getAuth, path, settings) => authenticatedRequest(input, providerId, site, getAuth, path, settings, pendingRenewals)

  const signIn = async (token, explicitKey = "", signal) => {
    const me = await panelRequest(site, "/api/v1/auth/me", { token, signal })
    if (!me.ok || !me.data?.id) throw Error(`网页令牌无效：${me.message || `HTTP ${me.status}`}`)
    const key = await resolvePanelKey(site, token, explicitKey, signal)
    return { key, accountId: me.data.email || String(me.data.id), uid: String(me.data.id) }
  }

  return {
    config: async cfg => {
      cfg.provider ??= {}
      cfg.provider[providerId] ??= { name: "Omni", npm: "@ai-sdk/openai", api: baseURL,
        models: Object.fromEntries(["gpt-6-astra", "gpt-6.1-sol"].map(id => [id, {
          name: id, limit: { context: 128000, output: 32768 }, reasoning: true, tool_call: true,
        }])) }
    },
    auth: {
      provider: providerId,
      rotating: true,
      methods: [
        { type: "oauth", label: "Omni 浏览器登录（可自动签到）",
          async authorize(_inputs, { signal } = {}) {
            const session = await openBrowserSession(`${site}/login`, { site, signal })
            return { url: "", opened: true, method: "auto",
              instructions: "在新打开的浏览器窗口登录 Omni，登录后会自动读取会话和现成 API key。",
              async callback(_code, { signal: callbackSignal } = {}) {
                try {
                  const found = await session.session(5 * 60 * 1000, callbackSignal)
                  if (!found) return { type: "failed", error: "登录超时或已取消，请重新发起登录" }
                  const account = await signIn(found.accessToken, "", callbackSignal)
                  return { type: "success", access: account.key, refresh: found.refreshToken,
                    expires: found.expiresAt, panelToken: found.accessToken, accountId: account.accountId, uid: account.uid }
                } catch (error) { return { type: "failed", error: String(error.message).slice(0, 500) } }
                finally { await session.close() }
              } }
          } },
        { type: "api", label: "Omni API key（不支持签到）", placeholder: "sk-…" },
        { type: "api", label: "Omni 网页令牌（可自动签到）", prompts: [
          { type: "password", key: "accessToken", message: "网页 auth_token", placeholder: "Omni localStorage 的 auth_token" },
          { type: "password", key: "refreshToken", message: "refresh_token（可选，用于续期）" },
          { type: "password", key: "apiKey", message: "该账号 API key（留空自动选取现成 key）" },
        ], async authorize(values, { signal } = {}) {
          try {
            const tokens = parseTokenInput(values?.accessToken)
            if (!tokens.accessToken) return { type: "failed", error: "缺少网页 auth_token" }
            const refresh = tokens.refreshToken || String(values?.refreshToken ?? "").trim()
            const account = await signIn(tokens.accessToken, String(values?.apiKey ?? "").trim(), signal)
            return { type: "success", ...account, metadata: { email: account.accountId,
              panelToken: tokens.accessToken, refreshToken: refresh } }
          } catch (error) { return { type: "failed", error: String(error.message).slice(0, 500) } }
        } },
      ],
      async loader(getAuth) {
        const key = apiKeyOf(await getAuth())
        return key ? { baseURL, apiKey: key } : {}
      },
      async refresh(auth) {
        if (!panelTokenOf(auth) || !auth.refresh) return {}
        return pendingRenewals.get(sessionKey(auth)) ?? exchangeSession(site, auth)
      },
      async checkin(getAuth) {
        const auth = await getAuth()
        if (!panelTokenOf(auth)) return { outcome: "ineligible", message: "该账号只有 API key，请用 Omni 浏览器登录或网页令牌登录后开启签到" }
        const getAccountAuth = async () => {
          const current = await getAuth()
          if (!sameAccount(current, auth)) throw Error("该账号已退出或已切换，请重新发起 Omni 操作")
          return current
        }
        try {
          const signal = AbortSignal.timeout(18000)
          const state = await request(getAccountAuth, "/api/checkin/status", { signal })
          if (!state.ok) return checkinFailure(state, site)
          const status = checkinState(state.data)
          if (!status) return { outcome: "failed", message: "Omni 签到状态格式异常" }
          if (status.outcome !== "available") return status
          const claim = await request(getAccountAuth, "/api/checkin", { method: "POST", signal })
          if (!claim.ok) return checkinFailure(claim, site)
          const amount = claim.data?.amount
          if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0) {
            return { outcome: "failed", message: "签到接口返回的奖励格式异常，请在 Omni 签到页面确认是否到账" }
          }
          return { outcome: "claimed", credit: amount,
            ...(Number.isSafeInteger(claim.data?.streak) ? { streak: claim.data.streak } : {}),
            message: `签到成功，获得 $${amount} 站内额度` }
        } catch (error) { return { outcome: "failed", message: String(error.message).slice(0, 300) } }
      },
      async usage(getAuth) {
        const auth = await getAuth()
        if (!panelTokenOf(auth)) return { windows: [], signIn: "kept" }
        try {
          const signal = AbortSignal.timeout(16000)
          const profile = await request(getAuth, "/api/v1/auth/me", { signal })
          if (!profile.ok) return { error: `读取 Omni 账号失败：${profile.message || `HTTP ${profile.status}`}`, windows: [], signIn: "kept" }
          const result = { user: profile.data?.email ?? auth.accountId, windows: [] }
          if (typeof profile.data?.balance === "number" && Number.isFinite(profile.data.balance)) {
            result.balance = `$${profile.data.balance.toFixed(2)}`
            result.windows.push({ name: "站内余额", balance: profile.data.balance, unit: "USD" })
          }
          const status = await request(getAuth, "/api/checkin/status", { signal })
          const state = status.ok ? checkinState(status.data) : null
          result.windows.push({ name: "每日签到", aside: true,
            display: !state ? "签到状态读取失败" : state.outcome === "inactive" ? "签到已暂停"
              : state.outcome === "done" ? `今日已签到 · 连续 ${status.data.streak ?? 0} 天`
                : state.outcome === "available" ? `今日可领取 $${status.data.amount}` : state.message,
            ...(typeof status.data?.next_reset_at === "string" ? { resetsAt: status.data.next_reset_at } : {}) })
          return result
        } catch (error) { return { error: String(error.message), windows: [], signIn: "kept" } }
      },
    },
    provider: { id: providerId, async models(provider, { auth } = {}) {
      const key = apiKeyOf(auth)
      if (!key) return provider.models
      const response = await fetch(`${baseURL}/models`, { headers: { authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(10000), redirect: "error" })
      if (!response.ok) throw Error(`Omni 模型列表读取失败：HTTP ${response.status}`)
      const body = await response.json()
      if (!Array.isArray(body.data)) throw Error("Omni 模型列表格式异常")
      return Object.fromEntries(body.data.filter(model => typeof model?.id === "string").map(model => [model.id, {
        ...(provider.models?.[model.id] ?? {}), id: model.id, name: model.name ?? model.id,
        api: { id: model.id, url: baseURL, npm: "@ai-sdk/openai" },
      }]))
    } },
  }
}
