/** The app's corner widget: use-kbd's `SpeedDial`, with search always
 *  visible and a chevron for the rest (GitHub, theme, shortcuts). One per
 *  page: `/stations` renders `MapSpeedDial` (positioned above its panels)
 *  instead of the global `AppSpeedDial`. Neither renders in captures. */
import { useMemo } from 'react'
import { FaGithub, FaHome, FaMap } from 'react-icons/fa'
import { MdBrightnessAuto, MdDarkMode, MdLightMode } from 'react-icons/md'
import { useNavigate } from 'react-router-dom'
import { SpeedDial, type SpeedDialAction, type SpeedDialProps } from 'use-kbd'
import { stringParam, useUrlState } from 'use-prms'
import { useCaptureMode } from './OgCapture'
import { SpeedDialTip } from './Tip'
import { useTheme, type Theme } from '../contexts/ThemeContext'

type Props = Omit<SpeedDialProps, 'actions' | 'TooltipRenderer'>

const GITHUB: SpeedDialAction = {
  key: 'github',
  label: 'View on GitHub',
  icon: <FaGithub />,
  href: 'https://github.com/hudcostreets/ctbk.dev',
  external: true,
}

const THEMES: Record<Theme, { next: Theme, label: string, icon: JSX.Element }> = {
  system: { next: 'light', label: 'System', icon: <MdBrightnessAuto /> },
  light: { next: 'dark', label: 'Light', icon: <MdLightMode /> },
  dark: { next: 'system', label: 'Dark', icon: <MdDarkMode /> },
}

export function AppSpeedDial(props: Props) {
  const capture = useCaptureMode()
  const { theme, setTheme } = useTheme()
  const actions = useMemo((): SpeedDialAction[] => [
    GITHUB,
    {
      key: 'theme',
      label: `Theme: ${THEMES[theme].label} (click to cycle)`,
      icon: THEMES[theme].icon,
      onClick: () => setTheme(THEMES[theme].next),
    },
  ], [theme, setTheme])
  if (capture) return null
  return <SpeedDial actions={actions} TooltipRenderer={SpeedDialTip} {...props} />
}

/** `/stations` variant: adds Home, and cycles Light → Dark → OSM tiles. */
export function MapSpeedDial(props: Props) {
  const capture = useCaptureMode()
  const { actualTheme, setTheme } = useTheme()
  const navigate = useNavigate()
  const [tileCode, setTileCode] = useUrlState('t', stringParam('a'))
  const state = tileCode === 'o' ? 'osm' : actualTheme
  const actions = useMemo((): SpeedDialAction[] => [
    { key: 'home', label: 'Home', icon: <FaHome />, onClick: () => navigate('/') },
    GITHUB,
    {
      key: 'theme',
      label: `Map: ${{ light: 'Light', dark: 'Dark', osm: 'OSM' }[state]} (click to cycle)`,
      icon: { light: <MdLightMode />, dark: <MdDarkMode />, osm: <FaMap /> }[state],
      onClick: () => {
        if (state === 'light') { setTheme('dark'); setTileCode('a') }
        else if (state === 'dark') setTileCode('o')
        else { setTheme('light'); setTileCode('a') }
      },
    },
  ], [state, navigate, setTheme, setTileCode])
  if (capture) return null
  return <SpeedDial actions={actions} TooltipRenderer={SpeedDialTip} {...props} />
}
