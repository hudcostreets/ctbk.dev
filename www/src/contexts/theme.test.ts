import { describe, expect, test } from 'vitest'
import { initialTheme, LEGACY_THEME_KEY, THEME_KEY } from './theme'

const storage = (entries: Record<string, string>) => ({ getItem: (key: string) => entries[key] ?? null })

describe('initialTheme', () => {
  test('dark until a visitor picks; their pick, then a light/dark from the old key; a link overrides both', () => {
    const cases: [string, Record<string, string>][] = [
      ['', {}],
      ['', { [LEGACY_THEME_KEY]: 'system' }],
      ['', { [LEGACY_THEME_KEY]: 'light' }],
      ['', { [LEGACY_THEME_KEY]: 'dark' }],
      ['', { [THEME_KEY]: 'system', [LEGACY_THEME_KEY]: 'light' }],
      ['', { [THEME_KEY]: 'light' }],
      ['', { [THEME_KEY]: 'bogus' }],
      ['?lm', { [THEME_KEY]: 'dark' }],
      ['?dm', { [THEME_KEY]: 'light' }],
      ['?sys', { [THEME_KEY]: 'light' }],
      ['?dm&lm', {}],
      ['?theme=light', { [THEME_KEY]: 'dark' }],
      ['?theme=dark', { [THEME_KEY]: 'light' }],
      ['?theme=system', { [THEME_KEY]: 'light' }],
    ]
    expect(cases.map(([search, entries]) => initialTheme(search, storage(entries)))).toEqual([
      'dark', 'dark', 'light', 'dark', 'system', 'light', 'dark',
      'light', 'dark', 'system', 'light',
      'light', 'dark', 'light',
    ])
  })
})
