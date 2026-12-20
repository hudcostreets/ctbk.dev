export type Theme = 'dark' | 'light' | 'system'

/** The theme until a visitor picks one, and in previews without `?lm`. */
export const DEFAULT_THEME: Theme = 'dark'

/** The theme button's and `shift+t`'s order. */
export const NEXT_THEME: Record<Theme, Theme> = { dark: 'light', light: 'system', system: 'dark' }

/** A visitor's pick, written only when they make one. */
export const THEME_KEY = 'ctbk:theme'

/** The previous key, which every visit wrote, so a `'system'` in it is no pick. A `'light'` or
 *  `'dark'` was (or came from opening a `?theme=` link), so it still counts. */
export const LEGACY_THEME_KEY = 'ctbk-theme'

const isTheme = (value: string | null): value is Theme => value === 'dark' || value === 'light' || value === 'system'

/** URL flags that set one page's theme without saving it. A link names at most one; if it names
 *  several, the first here wins. Links and previews carry only `lm`, since dark is the default. */
const URL_THEMES: [string, Theme][] = [['lm', 'light'], ['dm', 'dark'], ['sys', 'system']]

/** Every param that can set a page's theme, including the older `?theme=light|dark`. */
export const THEME_PARAMS = [...URL_THEMES.map(([flag]) => flag), 'theme']

/** The theme a URL sets for its page, if any. */
export function urlTheme(params: URLSearchParams): Theme | null {
  for (const [flag, theme] of URL_THEMES) if (params.has(flag)) return theme
  const legacy = params.get('theme')
  return legacy === 'light' || legacy === 'dark' ? legacy : null
}

/** A page's theme on load: the URL's (for that page only), then the visitor's pick, then
 *  `DEFAULT_THEME`. `index.html` repeats this before first paint. */
export function initialTheme(search: string, storage: Pick<Storage, 'getItem'>): Theme {
  const url = urlTheme(new URLSearchParams(search))
  if (url) return url
  const stored = storage.getItem(THEME_KEY)
  if (isTheme(stored)) return stored
  const legacy = storage.getItem(LEGACY_THEME_KEY)
  if (legacy === 'light' || legacy === 'dark') return legacy
  return DEFAULT_THEME
}
