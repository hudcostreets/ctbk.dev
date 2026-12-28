import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { useMutation, useQuery } from '@tanstack/react-query'
import { useAction } from 'use-kbd'
import { defaultMovieName, movieFileName, type MovieCapabilities, type MovieJob } from '../query/movieExport'
import { hideParam, localDateTime, parseHide, parseLocalDateTime, studioDefaults, studioQuery } from '../query/movieStudio'
import { formatLength, parseLength } from '../query/timelapseLinked'
import { useTheme } from '../contexts/ThemeContext'
import type { MoviePage } from 'tk-movie'
import type { Movie } from 'tk-movie/record'
import css from './MovieStudio.module.css'

type Plan = MoviePage
type Job = MovieJob
async function json<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init)
  const value = await response.json()
  if (!response.ok) throw new Error(value.error ?? `Request failed (${response.status})`)
  return value as T
}

export default function MovieStudio() {
  const [params, setParams] = useSearchParams()
  const { actualTheme } = useTheme()
  const [initial] = useState(() => studioDefaults(params))
  const [query, setQuery] = useState(() => {
    const p = studioQuery(params, initial)
    if (actualTheme === 'light') p.set('lm', '')
    else p.delete('lm')
    return p.toString()
  })
  const currentQuery = useRef(query)
  const [start, setStart] = useState(localDateTime(initial.start))
  const [end, setEnd] = useState(localDateTime(initial.end))
  const [length, setLength] = useState(formatLength(initial.seconds))
  const [fps, setFps] = useState(String(initial.fps))
  const [size, setSize] = useState(`${initial.width}x${initial.height}`)
  const [dimensions, setDimensions] = useState([initial.width, initial.height])
  const [show, setShow] = useState(() => { const h = parseHide(params.get('hide')); return { header: !h.header, timeline: !h.timeline, map: !h.map } })
  const [fileName, setFileName] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [plan, setPlan] = useState<Plan | null>(null)
  const [frame, setFrame] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [loop, setLoop] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(true)
  const [busy, setBusy] = useState(false)
  const [jobId, setJobId] = useState<string | null>(params.get('job'))
  const iframe = useRef<HTMLIFrameElement>(null)
  const stage = useRef<HTMLDivElement>(null)
  const [scale, setScale] = useState(1)
  const seekChain = useRef(Promise.resolve())
  const currentFrame = useRef(0)
  const generation = useRef(0)
  // Recording in this browser (`tk-movie/record`): each frame of the preview iframe's `__movie`, drawn and encoded here
  const [recordable, setRecordable] = useState(false)
  const [recording, setRecording] = useState<{ done: number; total: number } | null>(null)
  const recordingRef = useRef(false)
  const abortRecording = useRef<AbortController | null>(null)
  const [recorded, setRecorded] = useState<{ movie: Movie; url: string } | null>(null)
  const [recordError, setRecordError] = useState<string | null>(null)
  const { data: capabilities } = useQuery({ queryKey: ['movie-export-capabilities'], queryFn: () => json<MovieCapabilities>('/__movies/capabilities'), retry: false, staleTime: 60_000 })
  const job = useQuery({ queryKey: ['movie-export', jobId], queryFn: () => json<Job>(`/__movies/jobs/${jobId}`), enabled: !!jobId, refetchInterval: (q) => q.state.data && ['complete', 'failed', 'cancelled'].includes(q.state.data.state) ? false : 1500, retry: false })
  const exportMovie = useMutation({
    mutationFn: () => json<Job>('/__movies/jobs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: currentQuery.current }) }),
    onSuccess: (j) => { setJobId(j.id); const p = new URLSearchParams(currentQuery.current); p.set('job', j.id); setParams(p, { replace: true }) },
  })
  const cancelExport = useMutation({ mutationFn: () => json<Job>(`/__movies/jobs/${jobId}`, { method: 'DELETE' }), onSuccess: () => { void job.refetch() } })
  const [width, height] = dimensions
  useEffect(() => {
    // WebCodecs exists only in secure contexts (HTTPS, localhost); mediabunny loads only on this page
    if (!window.isSecureContext) return
    let live = true
    import('tk-movie/record')
      .then(({ canRecord }) => canRecord(width, height))
      .then((ok) => { if (live) setRecordable(ok) }, (e) => { console.error('canRecord', e); if (live) setRecordable(false) })
    return () => { live = false }
  }, [width, height])
  useEffect(() => () => { if (recorded) URL.revokeObjectURL(recorded.url) }, [recorded])
  useLayoutEffect(() => {
    if (!stage.current) return
    const fit = () => {
      const box = stage.current!.getBoundingClientRect()
      setScale(Math.min(box.width / width, box.height / height, 1))
    }
    const observer = new ResizeObserver(fit)
    observer.observe(stage.current)
    fit()
    return () => observer.disconnect()
  }, [width, height])
  useEffect(() => {
    const receive = (event: MessageEvent) => {
      if (event.origin !== window.location.origin || event.source !== iframe.current?.contentWindow || event.data?.type !== 'ctbk-movie-view') return
      const p = new URLSearchParams(currentQuery.current)
      if (event.data.view) p.set('ll', event.data.view)
      else p.delete('ll')
      currentQuery.current = p.toString()
      if (jobId) p.set('job', jobId)
      setParams(p, { replace: true })
    }
    window.addEventListener('message', receive)
    return () => window.removeEventListener('message', receive)
  }, [setParams, jobId])
  useEffect(() => {
    let disposed = false
    const timer = setInterval(() => {
      const win = iframe.current?.contentWindow
      const api = win?.__movie
      if (!disposed && api && win.document.querySelector('[data-tl-frame]')) {
        setPlan(api)
        clearInterval(timer)
      }
    }, 200)
    return () => { disposed = true; clearInterval(timer) }
  }, [query])

  const seek = useCallback((value: number) => {
    if (!plan || recordingRef.current) return Promise.resolve()
    const target = Math.max(0, Math.min(plan.frames - 1, value))
    const token = generation.current
    const run = seekChain.current.then(async () => {
      if (token !== generation.current) return
      const pending = window.setTimeout(() => setBusy(true), 250)
      try {
        await plan.seek(target)
        if (token === generation.current) { currentFrame.current = target; setFrame(target) }
      } catch (e) {
        if (token === generation.current) { setPlaying(false); setError(e instanceof Error ? e.message : String(e)) }
      } finally { clearTimeout(pending); if (token === generation.current) setBusy(false) }
    })
    seekChain.current = run
    return run
  }, [plan])
  useEffect(() => {
    if (!playing || !plan) return
    let cancelled = false, timer = 0
    let from = currentFrame.current, began = performance.now()
    const tick = async () => {
      if (cancelled) return
      let target = from + Math.floor((performance.now() - began) * plan.fps / 1000)
      if (target >= plan.frames) {
        if (loop) { from = 0; began = performance.now(); target = 0 }
        else { await seek(plan.frames - 1); setPlaying(false); return }
      }
      if (target !== currentFrame.current) await seek(target)
      if (!cancelled) timer = window.setTimeout(() => { void tick() }, 1000 / plan.fps)
    }
    void tick()
    return () => { cancelled = true; clearTimeout(timer) }
  }, [playing, loop, plan, seek])
  const toggle = useCallback(() => {
    if (!plan) return
    if (!playing && currentFrame.current >= plan.frames - 1) { void seek(0).then(() => setPlaying(true)); return }
    setPlaying(!playing)
  }, [playing, plan, seek])
  const step = useCallback((delta: number) => { setPlaying(false); void seek(currentFrame.current + delta) }, [seek])
  useEffect(() => {
    const receiveKey = (event: MessageEvent) => {
      if (event.origin !== window.location.origin || event.source !== iframe.current?.contentWindow || event.data?.type !== 'ctbk-movie-key' || recordingRef.current) return
      if (event.data.action === 'play') toggle()
      else if (event.data.action === 'prev') step(-1)
      else if (event.data.action === 'next') step(1)
    }
    window.addEventListener('message', receiveKey)
    return () => window.removeEventListener('message', receiveKey)
  }, [toggle, step])
  useAction('movie:play', { label: 'Play / pause movie preview', group: 'Movie', defaultBindings: ['space'], handler: toggle, enabled: !!plan && !recording })
  useAction('movie:prev', { label: 'Previous movie frame', group: 'Movie', defaultBindings: ['arrowleft'], handler: () => step(-1), enabled: !!plan && !recording })
  useAction('movie:next', { label: 'Next movie frame', group: 'Movie', defaultBindings: ['arrowright'], handler: () => step(1), enabled: !!plan && !recording })

  const apply = (event: React.FormEvent) => {
    event.preventDefault()
    if (recordingRef.current) return
    try {
      const [w, h] = size.split('x').map(Number)
      const s = { start: parseLocalDateTime(start), end: parseLocalDateTime(end), seconds: parseLength(length) ?? NaN, fps: Number(fps), width: w, height: h }
      const p = studioQuery(new URLSearchParams(currentQuery.current), s)
      const hide = hideParam({ header: !show.header, timeline: !show.timeline, map: !show.map })
      if (hide) p.set('hide', hide)
      else p.delete('hide')
      generation.current++
      seekChain.current = Promise.resolve()
      setBusy(false)
      setPlaying(false); setPlan(null); currentFrame.current = 0; setFrame(0); setError(null)
      setDimensions([w, h]); setLength(formatLength(s.seconds))
      currentQuery.current = p.toString(); setQuery(p.toString()); setParams(p, { replace: true }); setJobId(null)
    } catch (e) { setError(e instanceof Error ? e.message : String(e)) }
  }
  const previewQuery = new URLSearchParams(query)
  // `px`: the iframe is laid out at the export size, so its canvases are at exactly the video's, on any screen
  previewQuery.set('mv', '1'); previewQuery.set('pv', '1'); previewQuery.set('px', '1')
  const activeJob = job.data && ['queued', 'rendering'].includes(job.data.state)
  const applied = studioDefaults(new URLSearchParams(query))
  const appliedHide = hideParam(parseHide(new URLSearchParams(query).get('hide')))
  const defaultName = defaultMovieName(query)
  const saveName = movieFileName(fileName, defaultName)
  const record = async () => {
    const page = iframe.current?.contentWindow?.__movie
    if (!page || recordingRef.current) return
    // Preview seeks stop (`seek` returns early, and those queued are dropped), and the iframe takes no pointer events,
    // so that nothing moves the frame or the camera mid-recording
    recordingRef.current = true
    generation.current++
    setPlaying(false)
    const abort = new AbortController()
    abortRecording.current = abort
    setRecordError(null)
    setRecording({ done: 0, total: page.frames })
    try {
      const { recordPage } = await import('tk-movie/record')
      const movie = await recordPage(page, { width, height, signal: abort.signal, onProgress: (done, total) => setRecording({ done, total }) })
      setRecorded({ movie, url: URL.createObjectURL(movie.blob) })
    } catch (e) {
      if (!abort.signal.aborted) setRecordError(e instanceof Error ? e.message : String(e))
    } finally {
      recordingRef.current = false
      abortRecording.current = null
      setRecording(null)
      void seek(currentFrame.current)
    }
  }
  const dirty = start !== localDateTime(applied.start) || end !== localDateTime(applied.end) || parseLength(length) !== applied.seconds || Number(fps) !== applied.fps || size !== `${applied.width}x${applied.height}` || hideParam({ header: !show.header, timeline: !show.timeline, map: !show.map }) !== appliedHide
  const mapQuery = new URLSearchParams(currentQuery.current)
  for (const key of ['mlen', 'mw', 'mh', 'cfps', 'clip', 'hide']) mapQuery.delete(key)
  return <div className={css.page} data-og-page-ready={!!plan}>
    <header className={css.heading}>
      <div><h1>Movie preview</h1><p>Pan or zoom the frame. Export uses this exact view.</p></div>
      <div className={css.headingActions}>
        <Link to={`/timelapse?${mapQuery}`}>Back to map</Link>
        <button type="button" aria-expanded={settingsOpen} aria-controls="movie-settings" onClick={() => setSettingsOpen(!settingsOpen)}>{settingsOpen ? 'Hide settings ›' : '‹ Show settings'}</button>
      </div>
    </header>
    <div className={settingsOpen ? css.workspace : `${css.workspace} ${css.collapsed}`}>
      <div className={css.viewer}>
        <div className={css.stage} ref={stage}>
          <div className={css.frame} style={{ width: width * scale, height: height * scale }}>
            <iframe ref={iframe} title="Movie frame" src={`/timelapse?${previewQuery}`} width={width} height={height} style={{ transform: `scale(${scale})`, pointerEvents: recording ? 'none' : undefined }} />
          </div>
        </div>
        <div className={css.transport}>
          <button type="button" disabled={!plan || !!recording} onClick={() => step(-1)} aria-label="Previous movie frame">‹</button>
          <button type="button" className={css.play} disabled={!plan || !!recording} onClick={toggle} aria-label={playing ? 'Pause movie preview' : 'Play movie preview'}>{playing ? 'Ⅱ' : '▶'}</button>
          <button type="button" disabled={!plan || !!recording} onClick={() => step(1)} aria-label="Next movie frame">›</button>
          <input type="range" aria-label="Movie playhead" min={0} max={(plan?.frames ?? 1) - 1} value={frame} disabled={!plan || !!recording} onChange={(e) => { setPlaying(false); void seek(Number(e.target.value)) }} />
          <span className={css.time}>{formatLength(Math.floor(frame / (plan?.fps ?? 30)))} / {formatLength(plan ? plan.frames / plan.fps : applied.seconds)}</span>
          <label><input type="checkbox" checked={loop} onChange={(e) => setLoop(e.target.checked)} /> loop</label>
        </div>
        <div className={css.frameNote} aria-live="polite">{plan ? `${width} × ${height} · ${plan.fps} fps · frame ${frame + 1} of ${plan.frames}${busy ? ' · buffering' : ''}` : 'Loading movie frame…'}</div>
      </div>
      <aside id="movie-settings" className={css.sidebar} hidden={!settingsOpen}>
        <form onSubmit={apply}>
          <h2>Clip</h2>
          <label>Start (New York time)<input aria-label="Movie start" type="datetime-local" value={start} onChange={(e) => setStart(e.target.value)} required /></label>
          <label>End (exclusive)<input aria-label="Movie end" type="datetime-local" value={end} onChange={(e) => setEnd(e.target.value)} required /></label>
          <div className={css.pair}>
            <label>Length<input aria-label="Movie length" value={length} onChange={(e) => setLength(e.target.value)} /></label>
            <label>FPS<input aria-label="Movie FPS" type="number" min={1} max={60} value={fps} onChange={(e) => setFps(e.target.value)} /></label>
          </div>
          <label>Format<select aria-label="Movie format" value={size} onChange={(e) => setSize(e.target.value)}>
            <option value="1080x1350">Portrait · 1080 × 1350</option><option value="1080x1080">Square · 1080 × 1080</option><option value="1920x1080">Landscape · 1920 × 1080</option><option value="720x1280">Tall · 720 × 1280</option><option value="480x600">Small portrait · 480 × 600</option>
            {!['1080x1350', '1080x1080', '1920x1080', '720x1280', '480x600'].includes(size) && <option value={size}>{size.replace('x', ' × ')}</option>}
          </select></label>
          <fieldset className={css.show}>
            <legend>Show</legend>
            <label><input type="checkbox" checked={show.header} onChange={(e) => setShow({ ...show, header: e.target.checked })} /> Clock, ride count and key</label>
            <label><input type="checkbox" checked={show.timeline} onChange={(e) => setShow({ ...show, timeline: e.target.checked })} /> Timeline</label>
            <label><input type="checkbox" checked={show.map} onChange={(e) => setShow({ ...show, map: e.target.checked })} /> Map, with its credit</label>
            <p>With all three off, the rides move on black, to layer over other footage.</p>
          </fieldset>
          <button type="submit" disabled={!!recording}>Apply to preview</button>
          {error && <p role="alert" className={css.error}>{error}</p>}
        </form>
        <section className={css.export}>
          <h2>Export</h2>
          <label>File name<input aria-label="Movie file name" value={fileName} placeholder={defaultName} onChange={(e) => setFileName(e.target.value)} spellCheck={false} /></label>
          <p>{capabilities?.mode === 'hosted' ? capabilities.authenticationRequired ? 'Sign in to render and download your movie. Any email is welcome.' : `Render an MP4 for ${capabilities.email}. You can keep editing while it renders.` : capabilities?.available ? 'Render an MP4 on this computer. You can keep editing while it renders.' : 'Open this page on localhost to render an MP4.'}</p>
          {capabilities?.authenticationRequired && capabilities.signInUrl && <p><a href={`${capabilities.signInUrl}${capabilities.signInUrl.includes('?') ? '&' : '?'}next=${encodeURIComponent(window.location.pathname + window.location.search)}`}>Sign in to export</a></p>}
          <button type="button" className={css.exportButton} disabled={!plan || dirty || !capabilities?.available || exportMovie.isPending || !!activeJob} onClick={() => exportMovie.mutate()}>{exportMovie.isPending ? 'Starting…' : 'Export MP4'}</button>
          {dirty && <p>Apply clip settings before exporting.</p>}
          {exportMovie.error && <p role="alert" className={css.error}>{exportMovie.error.message}</p>}
          {job.error && <p role="alert" className={css.error}>{job.error.message}</p>}
          {job.data && <div className={css.job} data-testid="movie-export-status">
            <span>{job.data.state === 'rendering' ? `Rendering ${job.data.frame} / ${job.data.frames} frames` : job.data.state === 'complete' ? 'MP4 ready' : job.data.state}</span>
            {activeJob && <><progress max={job.data.frames} value={job.data.frame} /><button type="button" onClick={() => cancelExport.mutate()} disabled={cancelExport.isPending}>Cancel export</button></>}
            {job.data.state === 'complete' && <a href={`/__movies/jobs/${job.data.id}/file?download=1&name=${encodeURIComponent(saveName)}`} download={`${saveName}.mp4`}>Download MP4</a>}
            {job.data.error && <p role="alert" className={css.error}>{job.data.error}</p>}
            {cancelExport.error && <p role="alert" className={css.error}>{cancelExport.error.message}</p>}
          </div>}
          {recordable && <>
            <p className={css.or}>Or record it in this browser, frame by frame. Keep this tab in front until it finishes.</p>
            <button type="button" className={css.exportButton} disabled={!plan || dirty || !!recording} onClick={() => void record()}>Export in this browser</button>
          </>}
          {!window.isSecureContext && <p className={css.or}>Recording in this browser needs HTTPS or localhost.</p>}
          {recording && <div className={css.job} data-testid="movie-record-status">
            <span>Recording {recording.done} / {recording.total} frames</span>
            <progress max={recording.total} value={recording.done} />
            <button type="button" onClick={() => abortRecording.current?.abort()}>Cancel recording</button>
          </div>}
          {recordError && <p role="alert" className={css.error}>{recordError}</p>}
          {recorded && !recording && <div className={css.job} data-testid="movie-recorded">
            {/* No download in the video's own menu: it would save under the object URL's UUID */}
            <video className={css.recorded} src={recorded.url} controls controlsList="nodownload" muted playsInline aria-label="Recorded movie" />
            <span>{recorded.movie.width} × {recorded.movie.height} · {recorded.movie.frames} frames · {recorded.movie.extension.slice(1).toUpperCase()}</span>
            <a className={css.save} href={recorded.url} download={saveName + recorded.movie.extension}>Save {recorded.movie.extension.slice(1).toUpperCase()}</a>
          </div>}
        </section>
      </aside>
    </div>
  </div>
}
