import { describe, expect, it } from 'vitest'
import { defaultMovieName, movieDisposition, movieFileName } from './movieExport'

describe('movie file names', () => {
  it('names a movie after its clip by default', () => {
    expect(defaultMovieName('anim=1&b=1m&d=250610-250610&clip=250610T17-250610T18&mlen=2')).toBe('ctbk-250610T17-250610T18')
  })
  it('keeps what can be a file name, and falls back when nothing is left', () => {
    expect([
      'Rush hour, June 10',
      '  rush/hour\\june:10?  ',
      'trails only.mp4',
      'trails only.WEBM',
      '..hidden',
      'tabs\tand\nnewlines',
      'Café à 17h',
      '',
      ' .. ',
      null,
      'x'.repeat(130),
    ].map((name) => movieFileName(name, 'ctbk-fallback'))).toEqual([
      'Rush hour, June 10',
      'rush-hour-june-10-',
      'trails only',
      'trails only',
      'hidden',
      'tabs-and-newlines',
      'Café à 17h',
      'ctbk-fallback',
      'ctbk-fallback',
      'ctbk-fallback',
      'x'.repeat(120),
    ])
  })
  it('sends an ASCII filename and the exact one', () => {
    expect([movieDisposition(true, 'ctbk-250610T17-250610T18'), movieDisposition(false, "Café l'été (draft)")]).toEqual([
      `attachment; filename="ctbk-250610T17-250610T18.mp4"; filename*=UTF-8''ctbk-250610T17-250610T18.mp4`,
      `inline; filename="Caf_ l'_t_ (draft).mp4"; filename*=UTF-8''Caf%C3%A9%20l%27%C3%A9t%C3%A9%20%28draft%29.mp4`,
    ])
  })
})
