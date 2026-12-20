import { useAction } from 'use-kbd'

interface UseStationsKeyboardShortcutsProps {
  month: string | undefined
  setMonth: (month: string) => void
  availableMonths: string[]
  setSelectedId: (id: string | undefined) => void
  /** Empty the `?sel=` set (and leave multi-select mode). */
  clearSelection: () => void
  openSearch: () => void
  toggleTheme: () => void
  monthSelectRef: React.RefObject<HTMLSelectElement | null>
  colorByAge: boolean
  setColorByAge: (v: boolean) => void
  /** ←/→ month nav (off in time mode, where they step frames). */
  monthNav?: boolean
}

export function useStationsKeyboardShortcuts({
  month,
  setMonth,
  availableMonths,
  setSelectedId,
  clearSelection,
  openSearch,
  toggleTheme,
  monthSelectRef,
  colorByAge,
  setColorByAge,
  monthNav = true,
}: UseStationsKeyboardShortcutsProps) {
  // Month navigation
  useAction('month:prev', {
    label: 'Previous month',
    group: 'Month',
    // Unbound (not just disabled) in time mode: use-kbd dispatches a key to
    // the first action bound to it, enabled or not, so a disabled month
    // action would swallow the time mode's ←/→.
    defaultBindings: monthNav ? ['arrowleft'] : [],
    handler: () => {
      if (!month || availableMonths.length === 0) return
      const currentIdx = availableMonths.indexOf(month)
      // availableMonths is sorted newest first, so "prev" means older = higher index
      if (currentIdx < availableMonths.length - 1) {
        setMonth(availableMonths[currentIdx + 1])
      }
    },
  })

  useAction('month:next', {
    label: 'Next month',
    group: 'Month',
    defaultBindings: monthNav ? ['arrowright'] : [],
    handler: () => {
      if (!month || availableMonths.length === 0) return
      const currentIdx = availableMonths.indexOf(month)
      // availableMonths is sorted newest first, so "next" means newer = lower index
      if (currentIdx > 0) {
        setMonth(availableMonths[currentIdx - 1])
      }
    },
  })

  useAction('month:focus', {
    label: 'Focus month selector',
    group: 'Month',
    defaultBindings: ['m'],
    handler: () => {
      // Focus the month selector - MUI Select uses a hidden input
      const selectElement = monthSelectRef.current
      if (selectElement) {
        selectElement.focus()
        // Trigger click to open the dropdown
        selectElement.click()
      }
    },
  })

  // Station actions
  useAction('station:deselect', {
    label: 'Clear selection',
    group: 'Station',
    defaultBindings: ['escape'],
    handler: () => {
      setSelectedId(undefined)
      clearSelection()
    },
  })

  useAction('station:search', {
    label: 'Search stations',
    group: 'Station',
    defaultBindings: ['/'],
    handler: openSearch,
  })

  // Other
  useAction('stations:color', {
    label: 'Color by age',
    group: 'Other',
    defaultBindings: ['c'],
    handler: () => setColorByAge(!colorByAge),
  })

  useAction('stations:theme', {
    label: 'Theme (dark/light/system)',
    group: 'Other',
    defaultBindings: ['t'],
    handler: toggleTheme,
  })
}
