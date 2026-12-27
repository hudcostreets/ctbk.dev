/** Shared tooltip: `tk-tooltip` (Floating UI), styled in `styles/globals.css`.
 *
 *  Native `title=` is unusable for this: ~1s delay, unstyleable, and it
 *  can't render structure (the parquet cells want a small key/value
 *  table, not a string). This is the one hover primitive for the app —
 *  reach for it instead of `title` anywhere a hover explanation is
 *  worth showing.
 *
 *  Portals to `document.body`, so it escapes ancestors that clip
 *  (`overflow: hidden` on the parquet viewer's `<td>`, `<details>`
 *  panels, scroll containers). */
import { AnchorTooltip, Tooltip, type AnchorTooltipProps, type TooltipProps } from 'tk-tooltip'
import css from './Tip.module.css'
import type { ReactNode } from 'react'

export { TitleTooltip, TooltipGroup } from 'tk-tooltip'
export type TipProps = TooltipProps

/** `tk-tooltip`'s `Tooltip`, with ctbk's settings: the one place to add one for every tip. */
export function Tip(props: TooltipProps) {
  return <Tooltip {...props} />
}

/** use-kbd's `SpeedDial` `TooltipRenderer`, beside the buttons as before. */
export function SpeedDialTip(props: AnchorTooltipProps) {
  return <AnchorTooltip placement="left" {...props} />
}

/** Two-column key/value body — the common tooltip shape (raw value,
 *  derived stats, units). */
export function TipRows({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <table className={css.rows}>
      <tbody>
        {rows.map(([k, v]) => (
          <tr key={k}>
            <th>{k}</th>
            <td>{v}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}
