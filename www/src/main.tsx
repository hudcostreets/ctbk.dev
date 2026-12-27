import 'bootstrap/dist/css/bootstrap.css'
import 'use-kbd/styles.css'
import 'tk-tooltip/style.css'
import 'tk-toggle/style.css'
import 'tk-multi-select/style.css'
import '../styles/globals.css'
import { HotkeysProvider, ShortcutsModal, Omnibar, LookupModal, SequenceModal, useHotkeysContext } from 'use-kbd'
import { ThemeProvider as MuiThemeProvider, createTheme } from "@mui/material"
import { StrictMode, Suspense, lazy, useEffect, useMemo } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter, Routes, Route, useLocation } from 'react-router-dom'
import { QueryClientProvider } from '@tanstack/react-query'
import { queryClient } from "./query/client"
import { ThemeProvider, useTheme } from "./contexts/ThemeContext"
import { FlagsProvider } from "./contexts/FlagsContext"
import { FlagsPanel } from "./components/FlagsPanel"
import { DbgPanel } from "./components/DbgPanel"
import { AppSpeedDial } from "./components/AppSpeedDial"
import { useScrollToHash } from "./hooks/useScrollToHash"
import { useGlobalStationsOmnibar } from "./hooks/useGlobalStationsOmnibar"
import Home from "./pages/Home"
import NotFound from "./pages/NotFound"
import { Box } from "@mui/material"
import { Footer } from "./components/Footer"
import { OgCapture } from './components/OgCapture'
import { PageSectionSpy } from './components/PageSectionSpy'
import { TitleTooltip, TooltipGroup } from './components/Tip'
import { pageSections, renameLegacySection } from './lib/pageSections'

// Cloudflare Web Analytics (RUM: page views + Core Web Vitals). Manual
// mode — the beacon reports directly to CF's collector (predates the
// Workers-Assets hosting; still fine under it). Prod-only: the RUM endpoint
// rejects CORS preflight from origins not in the token's allowed-domains
// list, which would spam the console on `localhost` dev.
if (import.meta.env.PROD && !new URLSearchParams(location.search).has('__og')) {
  const s = document.createElement('script')
  s.defer = true
  s.src = 'https://static.cloudflareinsights.com/beacon.min.js'
  s.setAttribute('data-cf-beacon', '{"token": "4bd00e4ade70447c89813154f57c6260"}')
  document.head.appendChild(s)
}

// Links from before 2026-12-24 name the section param `section`; rename it before the router and section spies read
// the URL.
const renamedSearch = renameLegacySection(location.search)
if (renamedSearch !== null) history.replaceState(history.state, '', location.pathname + renamedSearch + location.hash)

// A lazy chunk that won't load means a deploy replaced this build (a tab left open across it, or a load inside the
// seconds the deploy takes to reach the edges): reload into the new one, at most once a minute so a broken deploy
// can't loop. Vite fires `vite:preloadError` in builds, not on the dev server.
window.addEventListener('vite:preloadError', () => {
  const last = Number(sessionStorage.getItem('preload-reload') ?? 0)
  if (Date.now() - last < 60_000) return
  sessionStorage.setItem('preload-reload', String(Date.now()))
  location.reload()
})

// Other routes are lazy so leaflet / station-detail / MDX stay off Home's
// critical path. Home itself is eagerly imported since it's the common
// landing page.
const Stations = lazy(() => import("./pages/Stations"))
const StationDetail = lazy(() => import("./pages/StationDetail"))
const PipelineMdx = lazy(() => import("./pages/Pipeline.mdx"))
const Files = lazy(() => import("./pages/Files"))
const Health = lazy(() => import("./pages/Health"))
const FeedHealth = lazy(() => import("./pages/FeedHealth"))
const CellsDebug = lazy(() => import("./pages/CellsDebug"))
const MergeReview = lazy(() => import("./pages/MergeReview"))
const StationChanges = lazy(() => import("./pages/StationChanges"))
const Timelapse = lazy(() => import("./pages/Timelapse"))
const MovieStudio = lazy(() => import("./pages/MovieStudio"))
const SignIn = lazy(() => import("./pages/SignIn"))

function Pipeline() {
  return (
    <Box sx={{ p: 4, maxWidth: 900, mx: 'auto' }}>
      <PipelineMdx />
      <Footer showHome showPipeline={false} />
    </Box>
  )
}

function AppContent() {
  const { isModalOpen, closeModal } = useHotkeysContext()
  const { pathname } = useLocation()
  const isStationsPage = pathname === '/stations'
  useScrollToHash()
  useGlobalStationsOmnibar()
  useEffect(() => {
    const blurSelection = (event: Event) => {
      if (event.target instanceof HTMLSelectElement) event.target.blur()
    }
    document.addEventListener('change', blurSelection)
    return () => document.removeEventListener('change', blurSelection)
  }, [])

  return (
    // Once one tip is open, a neighbor's opens at once: scanning a row of
    // controls or a column of headers doesn't wait at each.
    <TooltipGroup>
      <OgCapture />
      {pathname !== '/' && pathname !== '/v2' && pageSections(pathname).length > 0 && <PageSectionSpy key={pathname} />}
      <Suspense fallback={null}>
        <Routes>
          <Route path="/" element={<Home />} />
          {/* `/v2` alias preserves bookmarks from the pre-cutover canary phase
              (see #71). Can be removed after a deprecation window. */}
          <Route path="/v2" element={<Home />} />
          <Route path="/stations" element={<Stations />} />
          <Route path="/s/:id" element={<StationDetail />} />
          {/* Back-compat: redirect old /stations/:id form to /s/:id */}
          <Route path="/stations/:id" element={<StationDetail />} />
          <Route path="/pipeline" element={<Pipeline />} />
          <Route path="/files" element={<Files />} />
          <Route path="/files/*" element={<Files />} />
          <Route path="/health" element={<Health />} />
          <Route path="/health/feed" element={<FeedHealth />} />
          <Route path="/cells-debug" element={<CellsDebug />} />
          <Route path="/merge-review" element={<MergeReview />} />
          <Route path="/changes" element={<StationChanges />} />
          <Route path="/timelapse" element={<Timelapse />} />
          <Route path="/movie" element={<MovieStudio />} />
          <Route path="/signin" element={<SignIn />} />
          {/* Catch-all: the CFW assets router SPA-fallbacks unknown paths
              to index.html with a 200 (specs/done/www-cfw-migration.md),
              so the router must render a real 404 page, not an empty
              outlet. */}
          <Route path="*" element={<NotFound />} />
        </Routes>
      </Suspense>
      {/* `/timelapse` owns the bottom edge (control bar + bottom sheet); its
          corner widget would sit on top of the ⚙ / scrubber. */}
      {pathname !== '/timelapse' && pathname !== '/movie' && !isStationsPage && <AppSpeedDial />}
      <ShortcutsModal
        isOpen={isModalOpen}
        onClose={closeModal}
        editable
        TooltipComponent={TitleTooltip}
      />
      <Omnibar />
      <LookupModal />
      <SequenceModal />
      <FlagsPanel />
      <DbgPanel />
    </TooltipGroup>
  )
}

function MuiThemeWrapper({ children }: { children: React.ReactNode }) {
  const { actualTheme } = useTheme()
  const muiTheme = useMemo(() => createTheme({
    palette: {
      mode: actualTheme,
    },
  }), [actualTheme])

  return (
    <MuiThemeProvider theme={muiTheme}>
      {children}
    </MuiThemeProvider>
  )
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <FlagsProvider>
      <ThemeProvider>
        <HotkeysProvider>
          <MuiThemeWrapper>
            <BrowserRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
              <AppContent />
            </BrowserRouter>
          </MuiThemeWrapper>
        </HotkeysProvider>
      </ThemeProvider>
      </FlagsProvider>
    </QueryClientProvider>
  </StrictMode>,
)
