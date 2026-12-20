export type Theme = 'dark' | 'light' | 'system'

/** The theme until a visitor picks one, and in previews without `?theme=`. */
export const DEFAULT_THEME: Theme = 'dark'

/** The theme button's and `shift+t`'s order. */
export const NEXT_THEME: Record<Theme, Theme> = { dark: 'light', light: 'system', system: 'dark' }

/** A visitor's pick, written only when they make one. */
export const THEME_KEY = 'ctbk:theme'

/** The previous key, which every visit wrote, so a `'system'` in it is no pick. A `'light'` or
 *  `'dark'` was (or came from opening a `?theme=` link), so it still counts. */
export const LEGACY_THEME_KEY = 'ctbk-theme'

const isTheme = (value: string | null): value is Theme => value === 'dark' || value === 'light' || value === 'system'

/** A page's theme on load: `?theme=light|dark` (for that page only), then the visitor's pick,
 *  then `DEFAULT_THEME`. `index.html` repeats this before first paint. */
export function initialTheme(search: string, storage: Pick<Storage, 'getItem'>): Theme {
  const url = new URLSearchParams(search).get('theme')
  if (url === 'light' || url === 'dark') return url
  const stored = storage.getItem(THEME_KEY)
  if (isTheme(stored)) return stored
  const legacy = storage.getItem(LEGACY_THEME_KEY)
  if (legacy === 'light' || legacy === 'dark') return legacy
  return DEFAULT_THEME
}
