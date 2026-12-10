// Middleware works on the caller's protocol, before Magpie translates it for Omni.
import { countResponsesModelTurns, packResponsesHistory } from "./history.mjs"

// moejs has no guaranteed URL global, so compare scheme://host[:port] textually.
const originOf = value => String(value).trim().toLowerCase().replace(/^([a-z][a-z0-9+.-]*:\/\/[^/?#]+).*$/, "$1")

export function onProvider(body, ctx) {
  const options = ctx?.options ?? {}
  const provider = ctx?.provider
  if (options.enabled === false || ctx?.protocol !== "responses" ||
      provider?.id !== (options.provider ?? "omni") ||
      provider.origin && originOf(provider.origin) !== originOf(options.origin ?? "https://sub.omniai.cc") ||
      !Array.isArray(body?.input) || body.previous_response_id) return body

  const maxUserTurns = options.maxUserTurns === undefined ? 100 : options.maxUserTurns
  const maxModelTurns = options.maxModelTurns === undefined ? 100 : options.maxModelTurns
  if (![maxUserTurns, maxModelTurns].every(value => Number.isSafeInteger(value) && value > 0)) return body
  const users = body.input.filter(item => item?.role === "user").length
  const models = countResponsesModelTurns(body.input)
  if (users <= maxUserTurns && models <= maxModelTurns) return body

  // System/developer records must not become quoted archive text. Only those before the cut move
  // ahead of the archive; later ones keep their place relative to the user turns they follow.
  const privileged = item => item?.role === "system" || item?.role === "developer"
  const positions = []
  const history = []
  for (let index = 0; index < body.input.length; index++) {
    if (privileged(body.input[index])) continue
    positions.push(index)
    history.push(body.input[index])
  }
  const packed = packResponsesHistory(history, maxUserTurns, maxModelTurns)
  if (packed === history) return body
  const kept = packed.length - 1
  const cut = kept > 0 ? positions[history.length - kept] : body.input.length
  const moved = body.input.slice(0, cut).filter(privileged)
  return { ...body, input: [...moved, packed[0], ...body.input.slice(cut)] }
}
