/**
 * Model-facing JSON Schema validation and in-flight repair.
 *
 * The tool registry validates a tool's `output.schema` but passes `parameters`
 * through verbatim; the model API is the first consumer that rejects a
 * malformed one, and it rejects it for *every* request while the tool is
 * registered. One misplaced keyword (`required: true`, the author-DSL spelling)
 * therefore makes a whole conversation unusable with
 * `Invalid schema for function 'x': true is not of type "array"`.
 *
 * This module is the pure half of the rescue plugin: walk a schema, report the
 * exact violations, and — when a violation has a safe mechanical repair —
 * produce a sanitized copy for one request without touching the plugin.
 *
 * @module dsh-plugin-rescue/schema
 */

/** Node types every OpenAI-compatible function-calling schema accepts. */
const TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'])

/** Keywords that only annotate and never constrain. */
const ANNOTATIONS = new Set(['description', 'title', 'default', 'examples'])

/** Keywords walked by this validator. */
const CONSTRAINTS = new Set(['type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const'])

/** Validation keywords passed through untouched: harmless and widely accepted. */
const PASS_THROUGH = new Set([
  'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum',
  'minItems', 'maxItems', 'minLength', 'maxLength',
  'pattern', 'format', 'multipleOf',
])

/**
 * Keywords that break the request outright because the provider does not
 * implement them in function-calling mode.
 */
const UNSUPPORTED = new Set([
  'anyOf', 'allOf', 'not', '$ref', '$defs', 'definitions', '$schema', '$id',
  'patternProperties', 'propertyNames', 'dependencies', 'dependentSchemas',
  'dependentRequired', 'if', 'then', 'else', 'contains', 'prefixItems',
  'unevaluatedProperties', 'unevaluatedItems', 'nullable', 'discriminator',
])

/** One structural violation, addressable by a dotted JSON path. */
class SchemaProblem {
  /**
   * @param {string} path - dotted path into the schema, e.g. `parameters.required`.
   * @param {string} kind - stable machine code, e.g. `required-not-array`.
   * @param {string} message - one human sentence.
   */
  constructor(path, kind, message) {
    this.path = path
    this.kind = kind
    this.message = message
  }

  get text() {
    return `${this.path}: ${this.message}`
  }
}

/**
 * True for a plain JSON object (not null, not an array).
 * @param {unknown} value
 * @returns {boolean}
 */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Collect every violation in a model-facing schema.
 * @param {unknown} schema
 * @param {string} [path]
 * @returns {SchemaProblem[]}
 */
export function inspectParameters(schema, path = 'parameters') {
  /** @type {SchemaProblem[]} */
  const problems = []

  /**
   * @param {unknown} node
   * @param {string} at
   */
  const walk = (node, at) => {
    if (!isRecord(node)) {
      problems.push(new SchemaProblem(at, 'not-object', 'must be a schema object'))
      return
    }
    const record = /** @type {Record<string, unknown>} */ (node)

    for (const key of Object.keys(record)) {
      if (CONSTRAINTS.has(key) || ANNOTATIONS.has(key) || PASS_THROUGH.has(key)) continue
      if (UNSUPPORTED.has(key)) {
        problems.push(new SchemaProblem(`${at}.${key}`, 'unsupported-keyword', 'is not supported by function-calling schemas'))
      } else {
        problems.push(new SchemaProblem(`${at}.${key}`, 'unknown-keyword', 'is not a schema keyword this API accepts'))
      }
    }

    if ('type' in record) {
      const type = record.type
      if (Array.isArray(type)) {
        // A union type is invalid for OpenAI-style function calling but valid
        // JSON Schema and accepted by some providers: report it, do not judge it.
        const unionValid = type.length > 0 && type.every(entry => typeof entry === 'string' && TYPES.has(entry))
        if (!unionValid) {
          problems.push(new SchemaProblem(`${at}.type`, 'bad-type', `must be one of ${[...TYPES].join('/')} (got ${describe(type)})`))
        } else {
          problems.push(new SchemaProblem(`${at}.type`, 'type-union', 'is a union type; OpenAI-style function calling rejects it (some providers accept it)'))
        }
      } else if (typeof type !== 'string' || !TYPES.has(type)) {
        problems.push(new SchemaProblem(`${at}.type`, 'bad-type', `must be one of ${[...TYPES].join('/')} (got ${describe(type)})`))
      }
    }

    if ('required' in record) {
      const required = record.required
      if (!Array.isArray(required)) {
        problems.push(new SchemaProblem(`${at}.required`, 'required-not-array', `must be an array of property names (got ${describe(required)})`))
      } else {
        if (required.some(name => typeof name !== 'string')) {
          problems.push(new SchemaProblem(`${at}.required`, 'required-not-strings', 'every entry must be a string'))
        }
        const properties = typeof record.properties === 'object' && record.properties !== null && !Array.isArray(record.properties)
          ? record.properties
          : {}
        for (const name of required) {
          if (typeof name === 'string' && !Object.hasOwn(properties, name)) {
            problems.push(new SchemaProblem(`${at}.required`, 'required-undeclared', `"${name}" is not declared in properties`))
          }
        }
        if (record.type !== undefined && record.type !== 'object') {
          problems.push(new SchemaProblem(`${at}.required`, 'required-on-non-object', 'is only meaningful on an object node'))
        }
      }
    }

    if ('properties' in record) {
      const properties = record.properties
      if (!isRecord(properties)) {
        problems.push(new SchemaProblem(`${at}.properties`, 'properties-not-object', 'must be an object of property schemas'))
      } else {
        for (const [name, child] of Object.entries(properties)) walk(child, `${at}.properties.${name}`)
      }
      if (record.type !== undefined && record.type !== 'object') {
        problems.push(new SchemaProblem(`${at}.properties`, 'properties-on-non-object', 'is only meaningful on an object node'))
      }
    }

    if ('items' in record) {
      if (Array.isArray(record.items)) {
        problems.push(new SchemaProblem(`${at}.items`, 'items-tuple', 'tuple form is not supported; declare one item schema'))
      } else {
        walk(record.items, `${at}.items`)
      }
      if (record.type !== undefined && record.type !== 'array') {
        problems.push(new SchemaProblem(`${at}.items`, 'items-on-non-array', 'is only meaningful on an array node'))
      }
    }

    if ('enum' in record) {
      const values = record.enum
      if (!Array.isArray(values) || values.length === 0) {
        problems.push(new SchemaProblem(`${at}.enum`, 'enum-not-array', 'must be a non-empty array'))
      } else if (values.some(value => value !== null && typeof value === 'object')) {
        problems.push(new SchemaProblem(`${at}.enum`, 'enum-not-scalars', 'entries must be scalars'))
      }
      if (record.type === 'object' || record.type === 'array') {
        problems.push(new SchemaProblem(`${at}.enum`, 'enum-on-container', 'is only meaningful on a scalar node'))
      }
    }

    if ('const' in record && record.type === undefined) {
      // A bare `const` is accepted by every provider that accepts `enum`.
    }

    if ('additionalProperties' in record && typeof record.additionalProperties !== 'boolean') {
      problems.push(new SchemaProblem(`${at}.additionalProperties`, 'additionalProperties-not-boolean', 'must be a boolean'))
    }

    if ('oneOf' in record) {
      const branches = record.oneOf
      if (!Array.isArray(branches) || branches.length < 2) {
        problems.push(new SchemaProblem(`${at}.oneOf`, 'oneOf-not-array', 'needs at least two branches'))
      } else {
        branches.forEach((branch, index) => walk(branch, `${at}.oneOf.${index}`))
      }
    }
  }

  walk(schema, path)
  return problems
}

/**
 * A short JSON rendering for diagnostics.
 * @param {unknown} value
 * @returns {string}
 */
function describe(value) {
  if (typeof value === 'string') return JSON.stringify(value)
  try {
    const text = JSON.stringify(value)
    return text === undefined ? String(value) : text.length > 60 ? `${text.slice(0, 60)}…` : text
  } catch {
    return String(value)
  }
}

/**
 * One mechanical repair: rewrite a node so it becomes valid without changing
 * the tool's meaning more than necessary.
 * @param {Record<string, unknown>} record
 * @param {string} at
 * @returns {boolean} whether anything changed
 */
function repairNode(record, at) {
  let changed = false

  for (const key of Object.keys(record)) {
    if (CONSTRAINTS.has(key) || ANNOTATIONS.has(key) || PASS_THROUGH.has(key)) continue
    delete record[key]
    changed = true
  }

  if ('type' in record) {
    const type = record.type
    if (Array.isArray(type)) {
      const inferred = type.find(entry => typeof entry === 'string' && TYPES.has(entry))
      if (inferred === undefined) {
        if (isRecord(record.properties)) record.type = 'object'
        else if ('items' in record) record.type = 'array'
        else delete record.type
      } else {
        record.type = inferred
      }
      changed = true
    } else if (typeof type !== 'string' || !TYPES.has(type)) {
      if (isRecord(record.properties)) record.type = 'object'
      else if ('items' in record) record.type = 'array'
      else delete record.type
      changed = true
    }
  } else if (isRecord(record.properties)) {
    record.type = 'object'
    changed = true
  } else if ('items' in record) {
    record.type = 'array'
    changed = true
  }

  if ('required' in record) {
    const required = record.required
    const properties = isRecord(record.properties) ? record.properties : {}
    if (!Array.isArray(required)) {
      // `required: true` is the author-DSL spelling: it means "the enclosing
      // property is required". At schema level the recoverable reading is
      // "every child that itself carries required: true", else nothing.
      const derived = required === true
        ? Object.entries(properties)
            .filter(([, child]) => isRecord(child) && child.required === true)
            .map(([name]) => name)
        : []
      for (const [, child] of Object.entries(properties)) {
        if (isRecord(child) && child.required === true) delete child.required
      }
      if (derived.length > 0) record.required = derived
      else delete record.required
      changed = true
    } else {
      const kept = required.filter(name => typeof name === 'string' && Object.hasOwn(properties, name))
      if (kept.length !== required.length) {
        if (kept.length > 0) record.required = kept
        else delete record.required
        changed = true
      }
    }
    if (record.type !== undefined && record.type !== 'object') delete record.required
  }

  if ('properties' in record) {
    if (!isRecord(record.properties)) {
      delete record.properties
      changed = true
    } else {
      for (const child of Object.values(record.properties)) {
        if (isRecord(child)) changed = repairNode(child, at) || changed
        else changed = true
      }
      // Non-object children are removed by the caller's second pass.
      for (const [name, child] of Object.entries(record.properties)) {
        if (!isRecord(child)) {
          record.properties[name] = { type: 'string' }
          changed = true
        }
      }
    }
  }

  if ('items' in record) {
    if (Array.isArray(record.items)) {
      const first = record.items.find(isRecord)
      if (first !== undefined) record.items = first
      else delete record.items
      changed = true
    } else if (isRecord(record.items)) {
      changed = repairNode(record.items, at) || changed
    } else {
      delete record.items
      changed = true
    }
  }

  if ('enum' in record && (!Array.isArray(record.enum) || record.enum.length === 0)) {
    delete record.enum
    changed = true
  }

  if ('additionalProperties' in record) {
    if (typeof record.additionalProperties !== 'boolean') {
      record.additionalProperties = record.type === 'object'
      changed = true
    }
  } else if (record.type === 'object' && record.properties !== undefined) {
    record.additionalProperties = false
    changed = true
  }

  if ('oneOf' in record) {
    const branches = record.oneOf
    if (!Array.isArray(branches) || branches.length < 2) {
      delete record.oneOf
      changed = true
    } else {
      for (const branch of branches) if (isRecord(branch)) changed = repairNode(branch, at) || changed
    }
  }

  return changed
}

/**
 * Produce a repaired copy of a tool parameter schema.
 *
 * Returns `undefined` when the schema is already valid, and `null` when it is
 * beyond mechanical repair (the caller should drop the tool for that request).
 *
 * @param {unknown} schema
 * @returns {{ schema: Record<string, unknown> | null, problems: SchemaProblem[], changes: string[] } | undefined}
 */
export function sanitizeParameters(schema) {
  const problems = inspectParameters(schema)
  if (problems.length === 0) return undefined
  if (!isRecord(schema)) return { schema: null, problems, changes: ['parameters replaced: not a schema object'] }

  /** @type {any} */
  let copy
  try {
    copy = JSON.parse(JSON.stringify(schema))
  } catch {
    return { schema: null, problems, changes: ['parameters dropped: not serializable'] }
  }

  /** @type {string[]} */
  const changes = []
  const repaired = repairNode(copy, 'parameters')
  if (!repaired) return { schema: null, problems, changes: ['parameters dropped: no mechanical repair available'] }

  for (const problem of problems) {
    if (inspectParameters(copy).every(remaining => remaining.path !== problem.path || remaining.kind !== problem.kind)) {
      changes.push(`${problem.path}: ${problem.kind}`)
    }
  }

  const remaining = inspectParameters(copy)
  if (remaining.length > 0) {
    return { schema: null, problems, changes: [...changes, ...remaining.map(problem => `unrepaired ${problem.path}: ${problem.kind}`)] }
  }
  if (!isRecord(copy) || (copy.type !== undefined && copy.type !== 'object')) {
    return { schema: null, problems, changes: ['parameters dropped: root is not an object schema'] }
  }
  return { schema: copy, problems, changes }
}

/**
 * Inspect every tool schema in one request's tool list.
 * @param {{ name: string, description?: string, parameters?: unknown }[]} tools
 * @returns {{ toolName: string, problems: SchemaProblem[], repair: ReturnType<typeof sanitizeParameters> }[]}
 */
export function inspectToolList(tools) {
  /** @type {{ toolName: string, problems: SchemaProblem[], repair: ReturnType<typeof sanitizeParameters> }[]} */
  const findings = []
  for (const tool of tools) {
    const problems = inspectParameters(tool.parameters)
    if (problems.length === 0) continue
    findings.push({ toolName: String(tool.name ?? '?'), problems, repair: sanitizeParameters(tool.parameters) })
  }
  return findings
}

export { SchemaProblem }
