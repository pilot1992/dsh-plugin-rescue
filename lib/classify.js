/**
 * Classification of one failed model request.
 *
 * A plugin can make a conversation unusable in a few distinct ways; only some
 * of them are attributable to a single tool, and only those can be healed by
 * disabling the plugin that registered it. This module turns the provider's
 * error text into a structured incident, so the reactive path never guesses.
 *
 * @module dsh-plugin-rescue/classify
 */

/**
 * @typedef {object} Incident
 * @property {'tool-schema'} kind
 * @property {string[]} toolNames - tools the provider named, best first.
 * @property {number | undefined} toolIndex - positional hint when the provider names no tool.
 * @property {string} providerDetail - the provider's own sentence, verbatim.
 * @property {string} signature - stable dedupe key for this failure shape.
 */

/** Providers quote names inconsistently; accept straight quotes, curly quotes, and backticks. */
const TICK = String.fromCharCode(96)
const QUOTE_OPEN = `['"\\u2018\\u201c${TICK}]`
const QUOTE_CLOSE = `['"\\u2019\\u201d${TICK}]`
const QUOTED = `${QUOTE_OPEN}([^'"\\u2019\\u201d${TICK}]+)${QUOTE_CLOSE}`

const FUNCTION_PATTERNS = [
  new RegExp(`Invalid schema for function\\s+${QUOTED}`, 'i'),
  new RegExp(`Invalid schema for tool\\s+${QUOTED}`, 'i'),
  new RegExp(`Invalid\\s+['"]?parameters['"]?\\s+for\\s+(?:function|tool)\\s+${QUOTED}`, 'i'),
  new RegExp(`function\\s+${QUOTED}\\s*:\\s*(?:invalid|true|false|null|\\d)`, 'i'),
]

const INDEX_PATTERNS = [
  /tools?\[(\d+)\]/i,
  /tool_choice\[(\d+)\]/i,
]

/** Wording that only ever comes from tool/function schema validation. */
const SCHEMA_HINTS = [
  /is not of type\s+['"]?(?:array|object|string|boolean|integer|number|null)['"]?/i,
  /Invalid schema/i,
  /schema violation/i,
  /Invalid\s+['"]?tools?\s*\[/i,
  /tools?\[\d+\][^:]{0,40}:\s*(?:must be|schema|expected)/i,
  /parameters\.(?:required|properties|items|type|oneOf|additionalProperties)/i,
]

/** Requests this plugin must not touch: the messages themselves were rejected. */
const NOT_A_TOOL_SCHEMA = [
  /\bmessages\b/i,
  /\bsystem\b.*\bschema\b/i,
  /\bresponse_format\b/i,
  /\btool_choice\b.*\bnot\b/i,
]

/**
 * Strip provider quoting noise and unescape a name.
 * @param {string} name
 * @returns {string}
 */
function cleanName(name) {
  return name.trim().replace(/\\(['"`])/g, '$1')
}

/**
 * Classify an `LlmFailure` into an incident, or `undefined` when the failure is
 * not a tool-schema problem this plugin can heal.
 * @param {{ message?: unknown, code?: unknown, status?: unknown }} failure
 * @returns {Incident | undefined}
 */
export function classifyFailure(failure) {
  const message = typeof failure?.message === 'string' ? failure.message : ''
  if (message === '') return undefined

  /** @type {string[]} */
  const toolNames = []
  for (const pattern of FUNCTION_PATTERNS) {
    const match = pattern.exec(message)
    if (match !== null && match[1] !== undefined) {
      const name = cleanName(match[1])
      if (name !== '' && !toolNames.includes(name)) toolNames.push(name)
    }
  }

  /** @type {number | undefined} */
  let toolIndex
  for (const pattern of INDEX_PATTERNS) {
    const match = pattern.exec(message)
    if (match !== null) {
      toolIndex = Number(match[1])
      break
    }
  }

  const looksLikeSchema = toolNames.length > 0 || SCHEMA_HINTS.some(hint => hint.test(message))
  if (!looksLikeSchema) return undefined
  if (NOT_A_TOOL_SCHEMA.some(hint => hint.test(message)) && toolNames.length === 0) return undefined

  const detail = firstSentence(message)
  return {
    kind: 'tool-schema',
    toolNames,
    toolIndex,
    providerDetail: detail,
    signature: `tool-schema:${toolNames.join(',') || `#${toolIndex ?? '?'}`}:${detail.slice(0, 120)}`,
  }
}

/**
 * The provider sentence worth showing a human: long bodies are truncated, and
 * nested JSON details are kept because they name the exact keyword.
 * @param {string} message
 * @returns {string}
 */
export function firstSentence(message) {
  const text = message.replace(/\s+/g, ' ').trim()
  const cut = text.search(/\.\s/)
  const sentence = cut > 0 ? text.slice(0, cut + 1) : text
  return sentence.length > 400 ? `${sentence.slice(0, 400)}…` : sentence
}

export { SCHEMA_HINTS }
