/** `tk-toggle`'s `Toggle` (a `<fieldset>` of native radios), with ctbk's `Tip` for options' tips. */
import { Toggle as TkToggle, type ToggleProps } from 'tk-toggle'
import { Tip } from './Tip'

export function Toggle<V extends string>(props: ToggleProps<V>) {
  return <TkToggle Tip={Tip} {...props} />
}
