/**
 * Stadia's key for this dev machine (an HCCS Stadia property), from `VITE_STADIA_API_KEY` in the untracked
 * `www/.env.development.local`. Stadia's domain allowlist can't hold a bare tailnet name, so a dev server reached as
 * `m3:<port>` gets 401s without it; localhost and the production domains need no key. Only the dev server loads that
 * file: `vite build` never sees it.
 */
const devKey = import.meta.env.DEV ? import.meta.env.VITE_STADIA_API_KEY : undefined

/** The URL template for a Stadia raster style's tiles (`retina`: Leaflet's `{r}`), with the dev key when there is one. */
export const stadiaTiles = (style: string, retina = '') =>
  `https://tiles.stadiamaps.com/tiles/${style}/{z}/{x}/{y}${retina}.png${devKey ? `?api_key=${devKey}` : ''}`
