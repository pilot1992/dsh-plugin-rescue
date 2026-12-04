/**
 * Bilingual rendering for everything a human or a model reads.
 *
 * The rescue plugin is unusual in that its output lands in *other people's*
 * conversations: the repair Session it opens, the recovery turn it queues, and
 * the prompt section every Agent sees. A Chinese-only magazine is unreadable for
 * an English-speaking user, so every human-facing sentence comes from here.
 *
 * `language` is one of:
 * - `bilingual` (default) — English first, Chinese underneath;
 * - `en` — English only;
 * - `zh` — Chinese only.
 *
 * @module dsh-plugin-rescue/i18n
 */

/** Accepted values of the `language` setting. */
const LANGUAGES = ['en', 'zh', 'bilingual']

/**
 * Normalise the `language` setting. Unknown values fall back to `bilingual`,
 * because dropping one of the two languages is worse than printing both.
 * @param {unknown} value
 * @returns {'en' | 'zh' | 'bilingual'}
 */
export function resolveLanguage(value) {
  const text = String(value ?? '').trim().toLowerCase()
  if (text === 'en' || text === 'en-us' || text === 'en_us' || text === 'english') return 'en'
  if (text === 'zh' || text === 'zh-cn' || text === 'zh_cn' || text === 'chinese' || text === '中文') return 'zh'
  // `auto` has no dependable source on the Host side, so it means "both".
  return 'bilingual'
}

/**
 * @typedef {object} Translator
 * @property {'en' | 'zh' | 'bilingual'} mode
 * @property {(en: string, zh: string) => string} line - one message, maybe two lines.
 * @property {(en: string, zh: string, level?: number) => string} heading - markdown heading.
 */

/**
 * Build the translator for one language setting.
 * @param {unknown} language
 * @returns {Translator}
 */
export function createTranslator(language) {
  const mode = resolveLanguage(language)
  return {
    mode,
    line(en, zh) {
      if (mode === 'en') return en
      if (mode === 'zh') return zh
      return zh === undefined || zh === '' || zh === en ? en : `${en}\n${zh}`
    },
    heading(en, zh, level = 2) {
      const hashes = '#'.repeat(Math.min(6, Math.max(1, Math.trunc(level))))
      if (mode === 'en') return `${hashes} ${en}`
      if (mode === 'zh') return `${hashes} ${zh}`
      return `${hashes} ${en} · ${zh}`
    },
  }
}

export { LANGUAGES }
