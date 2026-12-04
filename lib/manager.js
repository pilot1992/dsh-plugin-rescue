/**
 * Thin, defensive wrapper over the profile's plugin manager, plus the one thing
 * the rest of the plugin needs: the absolute directory of a module specifier.
 *
 * Two facts shape this module:
 *
 * - The manager service is optional. A profile can compose the rescue plugin
 *   without `pluginManager`; every method then reports "unavailable" instead of
 *   throwing, and the rescue plugin degrades to report-only.
 * - `process.env.DSH_PROFILE_DIR` is a *shell* fact, not a Host fact. This
 *   plugin runs inside the Host process, where that variable may be absent, so
 *   the profile location is taken from the Host itself — the config editor's
 *   document path, or `pluginPackages`, the service the plugin manager uses to
 *   map a specifier to the package that owns it.
 *
 * @module dsh-plugin-rescue/manager
 */

import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * Read a package.json name without throwing.
 * @param {string} file
 * @returns {string | undefined}
 */
function packageNameOf(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    return typeof parsed?.name === 'string' ? parsed.name : undefined
  } catch {
    return undefined
  }
}

/**
 * Walk up from a resolved entry point until a directory whose manifest names the
 * specifier is found. `require.resolve()` of a package without an exported
 * `./package.json` answers its `main` file, whose directory is often `lib/`.
 * @param {string} start
 * @param {string} specifier
 * @returns {string | undefined}
 */
function packageRootFrom(start, specifier) {
  let dir = start
  for (let hop = 0; hop < 6; hop++) {
    const manifest = path.join(dir, 'package.json')
    if (fs.existsSync(manifest) && packageNameOf(manifest) === specifier) return dir
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

/**
 * The directory this profile's plugins live in, as the Host knows it.
 * @param {any} ctx
 * @returns {string | undefined}
 */
export function profileDirOf(ctx) {
  try {
    const editor = ctx.get('configEditor')
    if (typeof editor?.documentPath === 'string' && editor.documentPath !== '') {
      return path.dirname(editor.documentPath)
    }
  } catch {
    // optional service
  }
  try {
    const loader = ctx.get('loader')
    const baseUrl = [...loader.entries()][0]?.parent?.tree?.ctx?.baseUrl
    if (typeof baseUrl === 'string' && baseUrl.startsWith('file:')) {
      return path.dirname(decodeURIComponent(new URL(baseUrl).pathname))
    }
  } catch {
    // optional service
  }
  const fromEnv = String(process.env.DSH_PROFILE_DIR ?? '').trim()
  return fromEnv === '' ? undefined : fromEnv
}

/**
 * Build a cached specifier → package directory resolver.
 *
 * The Host's own resolver answers first, because it understands linked
 * packages, pnpm layouts, and the installation's own node_modules. The two
 * filesystem fallbacks only run in tests and unusually bare profiles.
 *
 * @param {any} ctx
 * @returns {(specifier: string) => string | undefined}
 */
export function createDirectoryResolver(ctx) {
  /** @type {Map<string, string | undefined>} */
  const cache = new Map()

  /** The Loader resolution base, if one is readable. */
  let base
  const baseUrl = () => {
    if (base !== undefined) return base
    try {
      const loader = ctx.get('loader')
      for (const entry of loader.entries()) {
        const candidate = entry?.parent?.tree?.ctx?.baseUrl
        if (typeof candidate === 'string' && candidate !== '') return (base = candidate)
      }
    } catch {
      // fall through
    }
    const profileDir = profileDirOf(ctx)
    base = profileDir === undefined ? undefined : pathToFileURL(path.join(profileDir, 'package.json')).href
    return base
  }

  return function resolvePackageDir(specifier) {
    const key = String(specifier ?? '').trim()
    if (key === '') return undefined
    if (cache.has(key)) return cache.get(key)

    /** @type {string | undefined} */
    let dir
    try {
      const packages = ctx.get('pluginPackages')
      const parentURL = baseUrl()
      if (typeof packages?.packageOf === 'function' && parentURL !== undefined) {
        const found = packages.packageOf(key, parentURL)
        if (typeof found?.dir === 'string' && found.dir !== '') {
          // A profile bundle is usually a pnpm link; the real directory is what
          // a human (and the repair Session) wants to see.
          try {
            dir = fs.realpathSync(found.dir)
          } catch {
            dir = found.dir
          }
        }
      }
    } catch {
      // fall through to the filesystem
    }

    if (dir === undefined) {
      const anchors = []
      const profileDir = profileDirOf(ctx)
      const installDir = String(process.env.DSH_INSTALL_DIR ?? '').trim()
      if (profileDir !== undefined) anchors.push(profileDir)
      if (installDir !== '') anchors.push(installDir)
      for (const anchor of anchors) {
        try {
          const require = createRequire(path.join(anchor, 'package.json'))
          let resolved
          try {
            resolved = require.resolve(`${key}/package.json`)
            dir = path.dirname(resolved)
          } catch {
            resolved = require.resolve(key)
            dir = packageRootFrom(path.dirname(resolved), key)
          }
        } catch {
          continue
        }
        if (dir !== undefined) break
        const direct = path.join(anchor, 'node_modules', key)
        try {
          dir = fs.realpathSync(direct)
          break
        } catch {
          // next anchor
        }
      }
    }

    cache.set(key, dir)
    return dir
  }
}

/**
 * One row of the profile: a Loader entry plus the bundle that declares it.
 * @typedef {object} ManagedRow
 * @property {string} moduleName
 * @property {string | undefined} entryId
 * @property {string | undefined} patchId
 * @property {string | undefined} bundle
 * @property {boolean} enabled
 * @property {string | undefined} phase
 * @property {string | undefined} packageDir
 */

/**
 * @param {any} ctx
 * @returns {any | undefined}
 */
function managerOf(ctx) {
  try {
    return ctx.get('pluginManager')
  } catch {
    return undefined
  }
}

/**
 * Build the manager facade.
 * @param {any} ctx
 * @param {{ log: (event: string, detail?: unknown) => void }} options
 */
export function createManager(ctx, options) {
  const resolvePackageDir = createDirectoryResolver(ctx)

  /**
   * Current profile rows, one per Loader entry, joined with their bundle.
   * @returns {Promise<{ rows: ManagedRow[], bundles: any[], available: boolean }>}
   */
  async function inventory() {
    const manager = managerOf(ctx)
    if (manager === undefined) return { rows: [], bundles: [], available: false }
    /** @type {any[]} */
    let bundles = []
    try {
      bundles = await manager.listBundles()
    } catch (error) {
      options.log('rescue.listBundles-failed', String(error))
    }
    /** @type {any[]} */
    let entries = []
    try {
      entries = await manager.listPlugins()
    } catch (error) {
      options.log('rescue.listPlugins-failed', String(error))
    }

    /** @type {Map<string, any>} */
    const bundleByEntry = new Map()
    for (const bundle of bundles) {
      for (const row of bundle.rows ?? []) {
        if (row.entryId !== undefined) bundleByEntry.set(String(row.entryId), bundle)
      }
    }

    /** @type {ManagedRow[]} */
    const rows = []
    for (const entry of entries) {
      const entryId = entry.entryId === undefined ? undefined : String(entry.entryId)
      const bundle = entryId === undefined ? undefined : bundleByEntry.get(entryId)
      const moduleName = String(entry.moduleName ?? '').trim()
      rows.push({
        moduleName,
        entryId,
        patchId: entry.patchId === undefined ? undefined : String(entry.patchId),
        bundle: bundle === undefined ? undefined : String(bundle.name),
        enabled: entry.enabled === true,
        phase: entry.fiberPhase ?? undefined,
        packageDir: moduleName === '' ? undefined : resolvePackageDir(moduleName),
      })
    }
    return { rows, bundles, available: true }
  }

  /**
   * Is this module specifier a profile bundle that can be switched off whole?
   * @param {string} name
   * @returns {Promise<boolean>}
   */
  async function hasBundle(name) {
    const manager = managerOf(ctx)
    if (manager === undefined) return false
    try {
      const bundles = await manager.listBundles()
      return bundles.some(bundle => String(bundle.name) === name)
    } catch {
      return false
    }
  }

  /**
   * Disable one plugin row or its whole bundle.
   *
   * The bundle is preferred: it is the unit the user turned on, and switching it
   * off also removes whatever other rows it contributes. A row the profile's own
   * patch declares has no bundle, so it is disabled by entry id.
   *
   * @param {{ moduleName: string, bundle?: string, entryId?: string, patchId?: string }} target
   * @param {boolean} enabled
   * @returns {Promise<{ changed: boolean, application: string, detail?: string }>}
   */
  async function setEnabled(target, enabled) {
    const manager = managerOf(ctx)
    if (manager === undefined) return { changed: false, application: 'unavailable', detail: 'pluginManager is not mounted' }
    const bundle = target.bundle ?? (await hasBundle(target.moduleName) ? target.moduleName : undefined)
    if (bundle !== undefined) {
      try {
        const result = await manager.setBundleEnabled(bundle, enabled)
        return {
          changed: result?.changed === true,
          application: String(result?.application ?? 'unknown'),
          detail: result?.error === undefined ? undefined : JSON.stringify(result.error),
        }
      } catch (error) {
        options.log('rescue.setBundleEnabled-failed', { bundle, enabled, error: String(error) })
      }
    }
    if (target.entryId !== undefined && target.patchId !== undefined) {
      try {
        const result = await manager.setPluginEnabled(target.entryId, enabled)
        return {
          changed: result?.changed === true,
          application: String(result?.application ?? 'unknown'),
          detail: result?.error === undefined ? undefined : JSON.stringify(result.error),
        }
      } catch (error) {
        options.log('rescue.setPluginEnabled-failed', { entryId: target.entryId, enabled, error: String(error) })
        return { changed: false, application: 'failed', detail: String(error) }
      }
    }
    return { changed: false, application: 'unaddressable', detail: 'the row is not manageable in this profile' }
  }

  /**
   * Everything the repair prompt needs to describe one plugin.
   * @param {string} moduleName
   * @returns {Promise<{ moduleName: string, bundle?: string, enabled?: boolean, packageDir?: string, rows: ManagedRow[] }>}
   */
  async function describe(moduleName) {
    const { rows } = await inventory()
    const owned = rows.filter(row => row.moduleName === moduleName)
    const first = owned[0]
    return {
      moduleName,
      ...first?.bundle === undefined ? {} : { bundle: first.bundle },
      ...first === undefined ? {} : { enabled: first.enabled },
      ...first?.packageDir === undefined ? {} : { packageDir: first.packageDir },
      rows: owned,
    }
  }

  return { inventory, setEnabled, describe, available: () => managerOf(ctx) !== undefined, resolvePackageDir }
}
