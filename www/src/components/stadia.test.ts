import { afterEach, describe, expect, it, vi } from 'vitest'

/** `stadia.ts` reads the env when it loads, so each case imports a fresh copy. */
const load = async (env: { DEV: boolean; VITE_STADIA_API_KEY?: string }) => {
  vi.resetModules()
  vi.stubEnv('DEV', env.DEV)
  vi.stubEnv('VITE_STADIA_API_KEY', env.VITE_STADIA_API_KEY)
  return (await import('./stadia')).stadiaTiles
}

describe('stadiaTiles', () => {
  afterEach(() => { vi.unstubAllEnvs() })

  it('adds the dev key on the dev server', async () => {
    const stadiaTiles = await load({ DEV: true, VITE_STADIA_API_KEY: 'dev-key' })
    expect(stadiaTiles('alidade_smooth_dark')).toBe('https://tiles.stadiamaps.com/tiles/alidade_smooth_dark/{z}/{x}/{y}.png?api_key=dev-key')
    expect(stadiaTiles('alidade_smooth', '{r}')).toBe('https://tiles.stadiamaps.com/tiles/alidade_smooth/{z}/{x}/{y}{r}.png?api_key=dev-key')
  })

  it('has no key without one', async () => {
    const stadiaTiles = await load({ DEV: true })
    expect(stadiaTiles('alidade_smooth_dark', '{r}')).toBe('https://tiles.stadiamaps.com/tiles/alidade_smooth_dark/{z}/{x}/{y}{r}.png')
  })

  it('never adds a key in a build, even if one is set', async () => {
    const stadiaTiles = await load({ DEV: false, VITE_STADIA_API_KEY: 'dev-key' })
    expect(stadiaTiles('alidade_smooth')).toBe('https://tiles.stadiamaps.com/tiles/alidade_smooth/{z}/{x}/{y}.png')
  })
})
