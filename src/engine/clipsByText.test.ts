// The clips of a gym reel follow its texts, two texts to a clip.

import { describe, expect, it } from 'vitest'
import type { ReelPlan } from '../../electron/reelPlan'
import { clipCuts, clipsInUse, fillStretch, spreadClipsByText } from './clipsByText'

/** The brain reel's own times: six cards over 33 seconds. */
const CARDS = [0, 4, 6.5, 15, 20.5, 29]

function plan(clipIds: string[], over: Partial<ReelPlan> = {}): ReelPlan {
  return {
    version: 1,
    format: '9:16',
    fps: 30,
    duration: 33,
    source: {},
    clips: clipIds.map((id) => ({ id, path: `D:/${id}.mov` })),
    timeline: [{ clip: clipIds[0]!, src_in: 0, src_out: 33, at: 0 }],
    titles: [],
    captions: [],
    overlays: CARDS.map((at, i) => ({ path: `D:/card${i + 1}.png`, at, dur: (CARDS[i + 1] ?? 33) - at })),
    audio: { music: null, beats: [], keep_clip_audio: true },
    ...over,
  }
}
const shots = (p: ReelPlan) => p.timeline.map((s) => [s.clip, +s.at.toFixed(3), +s.src_in.toFixed(3), +(s.src_out - s.src_in).toFixed(3)])

/** Every frame of the reel has a picture: each shot starts where the one before ends. */
function expectNoHoles(p: ReelPlan): void {
  let at = 0
  for (const s of p.timeline) {
    expect(Math.round(s.at * p.fps)).toBe(at)
    at += Math.round((s.src_out - s.src_in) * p.fps)
  }
  expect(at).toBe(Math.round(p.duration * p.fps))
}

describe('a reel of six texts', () => {
  it('three clips: a new one with the third and the fifth text', () => {
    const p = spreadClipsByText(plan(['a', 'b', 'c']), { a: 60, b: 60, c: 60 })
    expect(shots(p)).toEqual([
      ['a', 0, 0, 6.5],
      ['b', 6.5, 0, 14],
      ['c', 20.5, 0, 12.5],
    ])
    expect(clipsInUse(p)).toBe(3)
    expectNoHoles(p)
  })

  it('two clips: the first comes back for the last two texts, and goes on where it stopped', () => {
    const p = spreadClipsByText(plan(['a', 'b']), { a: 60, b: 60 })
    expect(shots(p)).toEqual([
      ['a', 0, 0, 6.5],
      ['b', 6.5, 0, 14],
      ['a', 20.5, 6.5, 12.5],
    ])
  })

  it('a clip that comes back with too little left shows its last part instead of jumping', () => {
    const p = spreadClipsByText(plan(['a', 'b']), { a: 15, b: 60 })
    expect(shots(p).at(-1)).toEqual(['a', 20.5, 2.5, 12.5])
  })

  it('short clips play again until their two texts are over, never into the next ones', () => {
    const p = spreadClipsByText(plan(['a', 'b', 'c']), { a: 5, b: 6, c: 4 })
    expect(shots(p)).toEqual([
      ['a', 0, 0, 5],
      ['a', 5, 0, 1.5],
      ['b', 6.5, 0, 6],
      ['b', 12.5, 0, 6],
      ['b', 18.5, 0, 2],
      ['c', 20.5, 0, 4],
      ['c', 24.5, 0, 4],
      ['c', 28.5, 0, 4],
      ['c', 32.5, 0, 0.5],
    ])
    expectNoHoles(p)
  })

  it('more clips than the texts need: the first ones are used, in order', () => {
    const p = spreadClipsByText(plan(['a', 'b', 'c', 'd', 'e']), { a: 60, b: 60, c: 60, d: 60, e: 60 })
    expect(p.timeline.map((s) => s.clip)).toEqual(['a', 'b', 'c'])
  })

  it('one clip stays as it was, and so does a clip with no length', () => {
    const one = plan(['a'])
    expect(spreadClipsByText(one, { a: 10 })).toBe(one)
    const dead = plan(['a', 'b'])
    expect(spreadClipsByText(dead, { a: 10, b: 0 })).toBe(dead)
  })

  it('whole frames at an odd frame rate, with odd clip lengths', () => {
    const p = spreadClipsByText(plan(['a', 'b'], { fps: 24 }), { a: 7.913, b: 3.301 })
    expectNoHoles(p)
    for (const s of p.timeline) expect(s.src_out).toBeLessThanOrEqual(s.clip === 'a' ? 7.913 : 3.301)
  })
})

describe('which plans follow the texts', () => {
  it('his clips in the reel folder, laid whole one after another by the maker, do', () => {
    const p = plan(['a', 'b'], {
      timeline: [
        { clip: 'a', src_in: 0, src_out: 10.02, at: 0 },
        { clip: 'b', src_in: 0, src_out: 14, at: 10.02 },
        { clip: 'a', src_in: 0, src_out: 8.98, at: 24.02 },
      ],
    })
    expect(spreadClipsByText(p, { a: 10.02, b: 14 }).timeline.map((s) => [s.clip, +s.at.toFixed(3)])).toEqual([
      ['a', 0],
      ['b', 6.5],
      ['a', 20.5],
      ['a', 30.5],
    ])
  })

  it('a plan that cuts its clips itself does not', () => {
    const cut = plan(['a', 'b'], {
      timeline: [
        { clip: 'a', src_in: 0, src_out: 5, at: 0 },
        { clip: 'b', src_in: 0, src_out: 28, at: 5 },
      ],
    })
    // 5 seconds of a clip that is 60 long: a cut somebody chose.
    expect(spreadClipsByText(cut, { a: 60, b: 60 })).toBe(cut)
    const inside = plan(['a', 'b'], { timeline: [{ clip: 'a', src_in: 2, src_out: 35, at: 0 }] })
    expect(spreadClipsByText(inside, { a: 60, b: 60 })).toBe(inside)
    const gap = plan(['a', 'b'], { timeline: [{ clip: 'a', src_in: 0, src_out: 20, at: 0 }] })
    expect(spreadClipsByText(gap, { a: 60, b: 60 })).toBe(gap)
  })

  it('a plan that puts another clip than its first over the whole reel does not', () => {
    const p = plan(['a', 'b'], { timeline: [{ clip: 'b', src_in: 0, src_out: 33, at: 0 }] })
    expect(spreadClipsByText(p, { a: 60, b: 60 })).toBe(p)
  })

  it('a plan with no texts does not', () => {
    const bare = plan(['a', 'b'], { overlays: [] })
    expect(spreadClipsByText(bare, { a: 60, b: 60 })).toBe(bare)
  })

  it('titles count as texts, and words said out loud do not', () => {
    const p = plan(['a', 'b'], {
      overlays: [],
      titles: [0, 5, 11].map((at) => ({ text: 't', at, dur: 4, style: 'hook', box: [0, 0, 1080, 400] })),
      captions: [{ word: 'hey', at: 2, dur: 0.3 }],
    })
    expect(spreadClipsByText(p, { a: 60, b: 60 }).timeline.map((s) => s.at)).toEqual([0, 11])
  })
})

describe('the frames the clip changes on', () => {
  it('every second text, never twice on one frame, never past the end', () => {
    expect(clipCuts([0, 120, 195, 450, 615, 870], 990)).toEqual([0, 195, 615, 990])
    expect(clipCuts([10, 10, 50, 90], 100)).toEqual([0, 90, 100])
    expect(clipCuts([0, 50, 100, 150], 100)).toEqual([0, 100])
    expect(clipCuts([], 60)).toEqual([0, 60])
  })
})

describe('the part of a clip that fills a stretch', () => {
  it('goes on from where it stopped, takes the end when little is left, starts over when all was shown', () => {
    expect(fillStretch(300, 100)).toEqual([{ fromF: 0, n: 100 }])
    expect(fillStretch(300, 100, 100)).toEqual([{ fromF: 100, n: 100 }])
    expect(fillStretch(300, 100, 250)).toEqual([{ fromF: 200, n: 100 }])
    expect(fillStretch(300, 100, 300)).toEqual([{ fromF: 0, n: 100 }])
    expect(fillStretch(40, 100, 20)).toEqual([
      { fromF: 0, n: 40 },
      { fromF: 0, n: 40 },
      { fromF: 0, n: 20 },
    ])
    expect(fillStretch(0, 100)).toEqual([])
  })
})
