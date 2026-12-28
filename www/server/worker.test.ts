import { describe, expect, it } from 'vitest'
import { timelapseMovie } from './worker'

const studio = 'anim=1&b=1m&clip=260929T04-260929T05&cfps=30&mw=480&mh=600'

describe('timelapseMovie', () => {
  it('is /timelapse in movie mode, with the studio query, size and frames', () => {
    expect(timelapseMovie({ query: `${studio}&mlen=2` })).toEqual({
      path: '/timelapse',
      query: 'anim=1&b=1m&clip=260929T04-260929T05&cfps=30&mw=480&mh=600&mlen=2&d=260929-260929&sp=30&mv=1',
      width: 480, height: 600, fps: 30, seconds: 2, frames: 60,
    })
  })

  it("counts the page's frames, where round(length × fps) would be one short", () => {
    // 60 one-minute bins in 7.01 s: the page's `movieGrid` makes 211 frames; round(7.01 × 30) is 210
    expect(timelapseMovie({ query: `${studio}&mlen=7.01&hide=htm` })).toEqual({
      path: '/timelapse',
      query: 'anim=1&b=1m&clip=260929T04-260929T05&cfps=30&mw=480&mh=600&mlen=7.033333333333333&hide=htm&d=260929-260929&sp=8.559201141226819&mv=1',
      width: 480, height: 600, fps: 30, seconds: 211 / 30, frames: 211,
    })
  })

  it('turns down a setting the site does not allow, or a missing one, with a message to show', () => {
    expect(() => timelapseMovie({ query: `${studio}&mlen=2&mv=1` })).toThrow(new Error('Unsupported movie setting: mv'))
    expect(() => timelapseMovie({ query: 'anim=1&b=1m&clip=260929T04-260929T05&cfps=30&mw=480' })).toThrow(new Error('Export needs an explicit clip, length, FPS, width and height.'))
    expect(() => timelapseMovie({})).toThrow(new Error('Export needs the preview query.'))
  })
})
