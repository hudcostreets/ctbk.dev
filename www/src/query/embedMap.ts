import { llzParam, serializeParams, type LLZ } from 'use-prms'
import { selParam } from '../lib/mapSelection'

export const EMBED_DEFAULT_VIEW: LLZ = { lat: 40.758, lng: -73.965, zoom: 12 }
export const embedViewParam = llzParam({ default: EMBED_DEFAULT_VIEW, latLngDecimals: 3 })
const outgoingViewParam = llzParam({ default: { lat: 0, lng: 0, zoom: 0 }, latLngDecimals: 3 })

/** The `/stations` link for the embed's view and selection. A light page's link says `lm`, so the
 *  stations page (or a new tab) matches it; dark is the default. */
export function stationsMapHref(view: LLZ, selection: string[], theme: 'dark' | 'light', month?: string): string {
  const params: Record<string, string> = {}
  const ids = selParam.encode(selection)
  if (ids) params.sel = ids
  params.ll = outgoingViewParam.encode(view)!
  if (month) params.m = month.slice(2)
  if (theme === 'light') params.lm = ''
  return `/stations?${serializeParams(params)}`
}
