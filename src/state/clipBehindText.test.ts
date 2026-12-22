// Changing the clip behind a text: exactly that stretch, with its sound, in one undo step.

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { activeSequence, audioTracks, clipEndS, defaultTitleDef, newProject, newTitleClip, videoTracks, type Clip, type MediaAsset, type Sequence } from '../engine/types'
import { makeAsset, makeClip, makeSeq, makeTrack } from '../components/timelineTestFixtures'

const toasts: string[] = []
vi.mock('./toasts', () => ({ useToasts: { getState: () => ({ show: (m: string) => toasts.push(m) }) } }))

const { assetBehindText, isCardReel, putClipBehindText, reelTexts, setClipBehindTexts, videosToPick, withClipBehindNewText } = await import('./clipBehindText')
const { addTitleClip } = await import('./titleActions')
const { copySelection, duplicateSelection, pasteAt } = await import('./clipboard')
const { useStore } = await import('./store')

const video = (id: string, over: Partial<MediaAsset> = {}): MediaAsset =>
  makeAsset({ id, name: `${id}.mov`, durationS: 60, width: 1080, height: 1920, hasAudio: true, ...over })
const assets: Record<string, MediaAsset> = {
  a: video('a'),
  b: video('b'),
  c: video('c'),
  short: video('short', { durationS: 2 }),
  mute: video('mute', { hasAudio: false }),
  card: makeAsset({ id: 'card', name: 'card.png', kind: 'image', durationS: 0, width: 1080, height: 1920, hasAudio: false }),
  photo: makeAsset({ id: 'photo', name: 'photo.png', kind: 'image', durationS: 0, width: 800, height: 600, hasAudio: false }),
}

/** A reel: texts at `at` (cards, back to back to 24 s), clip a behind the first two, b behind the rest. */
function reel(at = [0, 4, 8, 14, 20]) {
  const cards = at.map((t, i) => makeClip({ id: `t${i + 1}`, assetId: 'card', startS: t, outS: (at[i + 1] ?? 24) - t }))
  const cut = at[2] ?? 24
  const pair = (id: string, asset: string, startS: number, endS: number, inS = 0): [Clip, Clip] => {
    const base = { assetId: asset, startS, inS, outS: inS + endS - startS, linkId: `L-${id}` }
    return [makeClip({ id: `v-${id}`, ...base }), makeClip({ id: `s-${id}`, ...base })]
  }
  const [va, sa] = pair('a', 'a', 0, cut)
  const [vb, sb] = pair('b', 'b', cut, 24)
  const seq = makeSeq(
    [makeTrack({ id: 'V1', clips: [va, vb] }), makeTrack({ id: 'V2', name: 'V2', clips: cards }), makeTrack({ id: 'A1', kind: 'audio', name: 'A1', clips: [sa, sb] })],
    { width: 1080, height: 1920 },
  )
  return seq
}
const put = (seq: Sequence, text: string, asset: string): Sequence => {
  const out = putClipBehindText(seq, assets, text, assets[asset]!)
  if (out === 'locked') throw new Error('locked')
  return out
}
const r = (n: number) => +n.toFixed(3)
const row = (clips: Clip[]) => clips.map((c) => [c.assetId, r(c.startS), r(clipEndS(c)), r(c.inS)])
const v1 = (seq: Sequence) => row(videoTracks(seq)[0]!.clips)
const a1 = (seq: Sequence) => row(audioTracks(seq)[0]!.clips)

/** V1 has a picture on every frame, and every picture with sound is paired with one A1 clip as long as it. */
function expectWhole(seq: Sequence): void {
  let at = 0
  for (const c of videoTracks(seq)[0]!.clips) {
    expect(c.startS).toBeCloseTo(at, 6)
    at = clipEndS(c)
    const partners = audioTracks(seq).flatMap((t) => t.clips).filter((s) => s.linkId === c.linkId)
    if (c.linkId) expect(partners.map((p) => [r(p.startS), r(clipEndS(p)), r(p.inS)])).toEqual([[r(c.startS), r(clipEndS(c)), r(c.inS)]])
  }
  expect(at).toBeCloseTo(24, 6)
}

describe('the texts of a reel', () => {
  it('are its titles and full frame cards, in order, never its captions, stickers or photos', () => {
    const seq = reel()
    const title = newTitleClip(defaultTitleDef('hey'), 5, 1)
    const word = newTitleClip(defaultTitleDef('word'), 2, 0.4)
    const photo = makeClip({ assetId: 'photo', startS: 3 })
    const more = { ...seq, tracks: [...seq.tracks.slice(0, 2), makeTrack({ name: 'V3', clips: [photo, title] }), makeTrack({ name: 'Captions', clips: [word] }), seq.tracks[2]!] }
    expect(reelTexts(more, assets).map((t) => t.id)).toEqual(['t1', 't2', title.id, 't3', 't4', 't5'])
    expect(reelTexts({ ...more, width: 1920, height: 1080 }, assets)).toEqual([])
  })

  it('say which clip is behind each', () => {
    const seq = reel()
    expect(['t1', 't2', 't3', 't5'].map((t) => assetBehindText(seq, assets, t))).toEqual(['a', 'a', 'b', 'b'])
    expect(assetBehindText(seq, assets, 'v-a')).toBeNull()
  })

  it('the bin gives only videos to pick from', () => {
    expect(videosToPick(assets).map((a) => a.id)).toEqual(['a', 'b', 'c', 'short', 'mute'])
  })
})

describe('another clip behind a text', () => {
  it('fills exactly the time of that text, picture and sound, and leaves the rest alone', () => {
    const seq = reel()
    const out = put(seq, 't4', 'c')
    expect(v1(out)).toEqual([
      ['a', 0, 8, 0],
      ['b', 8, 14, 0],
      ['c', 14, 20, 0],
      ['b', 20, 24, 12],
    ])
    expect(a1(out)).toEqual(v1(out))
    expectWhole(out)
    videoTracks(seq)[1]!.clips.forEach((c, i) => expect(videoTracks(out)[1]!.clips[i]).toBe(c))
    // The first clip was not even rebuilt.
    expect(videoTracks(out)[0]!.clips[0]).toBe(videoTracks(seq)[0]!.clips[0])
  })

  it('goes on from the same clip before it, so two texts play as one shot', () => {
    const out = put(put(reel(), 't3', 'c'), 't4', 'c')
    expect(v1(out).slice(1, 3)).toEqual([
      ['c', 8, 14, 0],
      ['c', 14, 20, 6],
    ])
    expectWhole(out)
  })

  it('runs into the same clip after it', () => {
    // b plays from 0 at 8 s. Behind text 3 comes c; b then goes back behind text 3.
    const out = put(put(reel(), 't3', 'c'), 't3', 'b')
    expect(v1(out).slice(1)).toEqual([
      ['b', 8, 14, 0],
      ['b', 14, 24, 6],
    ])
  })

  it('a clip seen before goes on where it stopped, and a short one plays again', () => {
    expect(v1(put(reel(), 't4', 'a'))[2]).toEqual(['a', 14, 20, 8])
    const out = put(reel(), 't4', 'short')
    expect(v1(out).slice(2, 5)).toEqual([
      ['short', 14, 16, 0],
      ['short', 16, 18, 0],
      ['short', 18, 20, 0],
    ])
    expectWhole(out)
  })

  it('the clip already there changes nothing', () => {
    const seq = reel()
    expect(putClipBehindText(seq, assets, 't2', assets.a!)).toBe(seq)
    expect(putClipBehindText(seq, assets, 'v-a', assets.c!)).toBe(seq)
  })

  it('a text he adds later decides its own time only, and does not end the card under it', () => {
    const seq = reel()
    const title = newTitleClip(defaultTitleDef('wait for it'), 9, 2)
    const more = { ...seq, tracks: [...seq.tracks.slice(0, 2), makeTrack({ id: 'V3', name: 'V3', clips: [title] }), seq.tracks[2]!] }
    expect(v1(put(more, title.id, 'c'))).toEqual([
      ['a', 0, 8, 0],
      ['b', 8, 9, 0],
      ['c', 9, 11, 0],
      ['b', 11, 24, 3],
    ])
    expect(v1(put(more, 't3', 'c'))[1]).toEqual(['c', 8, 14, 0])
  })

  it('a short gap between two texts goes with the first, a long one stays as it is', () => {
    const at = (gap: number) => {
      const seq = reel()
      const cards = videoTracks(seq)[1]!.clips.map((c) => (c.id === 't3' ? { ...c, outS: 6 - gap } : c))
      return { ...seq, tracks: seq.tracks.map((t) => (t.id === 'V2' ? { ...t, clips: cards } : t)) }
    }
    expect(v1(put(at(0.5), 't3', 'c'))[1]).toEqual(['c', 8, 14, 0])
    expect(v1(put(at(3), 't3', 'c'))[1]).toEqual(['c', 8, 11, 0])
  })

  it('fills a hole he left behind a text', () => {
    const seq = reel()
    const bare = { ...seq, tracks: seq.tracks.map((t) => (t.id === 'V2' ? t : { ...t, clips: t.clips.slice(0, 1) })) }
    const out = put(bare, 't3', 'c')
    expect(v1(out)).toEqual([
      ['a', 0, 8, 0],
      ['c', 8, 14, 0],
    ])
    expect(a1(out)).toEqual(v1(out))
  })
})

describe('a text he adds after the end', () => {
  /** The reel with titles of 3 s after its end, one after another, each laid as the T key lays it. */
  function withTexts(n: number, seq = reel()): Sequence {
    let out = seq
    for (let i = 0; i < n; i++) {
      const t = newTitleClip(defaultTitleDef(`more ${i}`), 24 + i * 3, 3)
      out = { ...out, tracks: out.tracks.map((x) => (x.id === 'V2' ? { ...x, clips: [...x.clips, t] } : x)) }
      out = withClipBehindNewText(out, assets, t.id)
    }
    return out
  }

  it('gets the next clip, two texts to each, starting over after the last', () => {
    // b has three texts already (3, 4, 5), so the next text gets the next video of the bin.
    expect(v1(withTexts(5)).slice(2)).toEqual([
      ['c', 24, 27, 0],
      ['c', 27, 30, 3],
      ['short', 30, 32, 0],
      ['short', 32, 33, 0],
      ['short', 33, 35, 0],
      ['short', 35, 36, 0],
      ['mute', 36, 39, 0],
    ])
  })

  it('shares the last clip when that has only one text yet', () => {
    const seq = put(reel(), 't5', 'c')
    expect(v1(withTexts(2, seq)).slice(-3)).toEqual([
      ['c', 24, 27, 4],
      ['short', 27, 29, 0],
      ['short', 29, 30, 0],
    ])
  })

  it('that starts over the last clip keeps it to its end, with no cut in the middle', () => {
    const seq = reel()
    const t = newTitleClip(defaultTitleDef('late'), 23, 4)
    const more = { ...seq, tracks: [...seq.tracks.slice(0, 2), makeTrack({ id: 'V3', name: 'V3', clips: [t] }), seq.tracks[2]!] }
    const out = withClipBehindNewText(more, assets, t.id)
    expect(v1(out).slice(1)).toEqual([['b', 8, 27, 0]])
    expect(a1(out)).toEqual(v1(out))
  })

  /** The reel with the last clip and its sound changed, and a title of 4 s at `at`. */
  function lateText(at: number, over: Partial<Clip> = {}): { seq: Sequence; id: string } {
    const seq = reel()
    const t = newTitleClip(defaultTitleDef('late'), at, 4)
    const tracks = seq.tracks.map((x) => (x.id === 'V2' ? x : { ...x, clips: x.clips.map((c) => (c.assetId === 'b' ? { ...c, ...over } : c)) }))
    return { seq: { ...seq, tracks: [...tracks.slice(0, 2), makeTrack({ id: 'V3', name: 'V3', clips: [t] }), tracks[2]!] }, id: t.id }
  }

  it('that starts over a sped up, reframed or faded clip keeps its speed, its frame and its fade at the end', () => {
    const base = videoTracks(reel())[0]!.clips[1]!
    const { seq, id } = lateText(23, { speed: 2, outS: 32, fadeOutS: 1, transform: { ...base.transform, scale: 1.3 } })
    const out = withClipBehindNewText(seq, assets, id)
    const [, b, ...rest] = videoTracks(out)[0]!.clips
    expect(rest).toEqual([])
    expect([b!.speed, b!.transform.scale, b!.fadeOutS, r(clipEndS(b!))]).toEqual([2, 1.3, 1, 27])
    expect(a1(out)).toEqual(v1(out))
  })

  it('that starts over a clip with nothing left to show gets the rest of its time filled', () => {
    const { seq, id } = lateText(23, { inS: 43, outS: 59 })
    const out = withClipBehindNewText(seq, assets, id)
    expect(v1(out).map((x) => x.slice(0, 3))).toEqual([
      ['a', 0, 8],
      ['b', 8, 25],
      ['b', 25, 27],
    ])
  })

  it('a moment after the end: the last clip runs on up to it, nothing goes black, and the switch is on the text', () => {
    const { seq, id } = lateText(24.5)
    const out = withClipBehindNewText(seq, assets, id)
    expect(v1(out).slice(1)).toEqual([
      ['b', 8, 24.5, 0],
      ['c', 24.5, 28.5, 0],
    ])
    expect(a1(out)).toEqual(v1(out))
    // Far behind the end it is his own gap.
    const far = lateText(27)
    expect(v1(withClipBehindNewText(far.seq, assets, far.id)).slice(1)).toEqual([
      ['b', 8, 24, 0],
      ['c', 27, 31, 0],
    ])
  })

  it('changes nothing over a picture, in a reel without cards, or on a locked line', () => {
    const seq = reel()
    const inside = newTitleClip(defaultTitleDef('in'), 9, 2)
    const over = { ...seq, tracks: [...seq.tracks.slice(0, 2), makeTrack({ name: 'V3', clips: [inside] }), seq.tracks[2]!] }
    expect(withClipBehindNewText(over, assets, inside.id)).toBe(over)

    const titles = [newTitleClip(defaultTitleDef('one'), 0, 24), newTitleClip(defaultTitleDef('two'), 24, 3)]
    const plain = { ...seq, tracks: seq.tracks.map((t) => (t.id === 'V2' ? { ...t, clips: titles } : t)) }
    expect(isCardReel(plain, assets)).toBe(false)
    expect(withClipBehindNewText(plain, assets, titles[1]!.id)).toBe(plain)
  })
})

describe('sound and picture he cut on their own', () => {
  /** The reel with the clips of one line changed by id. */
  const change = (over: Record<string, Partial<Clip>>, seq = reel()): Sequence => ({
    ...seq,
    tracks: seq.tracks.map((t) => ({ ...t, clips: t.clips.map((c) => (over[c.id] ? { ...c, ...over[c.id] } : c)) })),
  })
  const sounds = (seq: Sequence) => audioTracks(seq).map((t) => row(t.clips))

  it('sound that stops early goes with its picture, and the new sound stops there too', () => {
    const out = put(change({ 's-b': { outS: 4 } }), 't3', 'c')
    expect(v1(out).slice(1)).toEqual([
      ['c', 8, 14, 0],
      ['b', 14, 24, 6],
    ])
    expect(sounds(out)).toEqual([
      [
        ['a', 0, 8, 0],
        ['c', 8, 12, 0],
      ],
    ])
    // What is left of b has no sound any more, and does not get it back when the project opens.
    expect(videoTracks(out)[0]!.clips[2]!.ownAudioOff).toBe(true)
  })

  it('sound that starts late stays with the part of the picture it belongs to', () => {
    const out = put(change({ 's-b': { startS: 16, inS: 8 } }), 't4', 'c')
    expect(sounds(out)).toEqual([
      [
        ['a', 0, 8, 0],
        ['c', 16, 20, 2],
        ['b', 20, 24, 12],
      ],
    ])
    const [, , , b] = videoTracks(out)[0]!.clips
    expect(audioTracks(out)[0]!.clips[2]!.linkId).toBe(b!.linkId)
    // Behind text 3 he had no sound at all, so there is none now.
    expect(sounds(put(change({ 's-b': { startS: 16, inS: 8 } }), 't3', 'c'))[0]!.map((x) => x[0])).toEqual(['a', 'b'])
  })

  it('sound that runs on past the stretch, or starts before it, keeps that part', () => {
    const L = put(change({ 's-a': { outS: 10 }, 's-b': { startS: 10, inS: 2 } }), 't2', 'c')
    expect(sounds(L)).toEqual([
      [
        ['a', 0, 4, 0],
        ['c', 4, 8, 0],
        ['a', 8, 10, 8],
        ['b', 10, 24, 2],
      ],
    ])
    const J = put(change({ 's-a': { outS: 6 }, 's-b': { startS: 6, inS: 0, outS: 18 }, 'v-b': { inS: 2, outS: 18 } }), 't3', 'c')
    expect(sounds(J)).toEqual([
      [
        ['a', 0, 6, 0],
        ['b', 6, 8, 0],
        ['c', 8, 14, 0],
        ['b', 14, 24, 8],
      ],
    ])
  })

  it('an edge between two frames never overlaps the new clip, and never costs the clip after it', () => {
    const edge = (at: number) => change({ 'v-a': { outS: at }, 's-a': { outS: at }, 'v-b': { startS: at, outS: 24 - at }, 's-b': { startS: at, outS: 24 - at } })
    const over = put(edge(8.01), 't3', 'c')
    expect(v1(over).map((x) => x.slice(0, 3))).toEqual([
      ['a', 0, 8],
      ['c', 8, 14],
      ['b', 14, 24],
    ])
    expect(sounds(over)).toEqual([v1(over)])
    const under = put(edge(7.98), 't2', 'c')
    expect(v1(under)).toEqual([
      ['a', 0, 4, 0],
      ['c', 4, 8, 0],
      ['b', 8, 24, 0.02],
    ])
    expect(sounds(under)).toEqual([v1(under)])
  })

  it('a title over the end of a card does not leave a flash of the old clip', () => {
    const seq = reel()
    const t = newTitleClip(defaultTitleDef('end'), 23.2, 0.8)
    const more = { ...seq, tracks: [...seq.tracks.slice(0, 2), makeTrack({ id: 'V3', name: 'V3', clips: [t] }), seq.tracks[2]!] }
    expect(v1(put(more, 't5', 'c')).at(-1)).toEqual(['c', 20, 24, 0])
  })
})

describe('the sound of the clip that comes in', () => {
  it('stays off where he switched it off, or drew its volume down to nothing', () => {
    const seq = reel()
    const withSound = (over: Partial<Clip>): Sequence => ({ ...seq, tracks: seq.tracks.map((t) => (t.kind === 'audio' ? { ...t, clips: t.clips.map((c) => ({ ...c, ...over })) } : t)) })
    const off = put(withSound({ enabled: false }), 't4', 'c')
    expect(audioTracks(off)[0]!.clips.map((c) => c.enabled)).toEqual([false, false, false, false])
    const drawn = put(withSound({ keyframes: { volume: [{ t: 0, value: -60, ease: 'linear' }] } }), 't4', 'c')
    expect(audioTracks(drawn)[0]!.clips.find((c) => c.assetId === 'c')!.audioGainDb).toBe(-60)
  })

  it('is as loud as the one that goes', () => {
    const seq = reel()
    const quiet = { ...seq, tracks: seq.tracks.map((t) => (t.kind === 'audio' ? { ...t, clips: t.clips.map((c) => ({ ...c, audioGainDb: -12 })) } : t)) }
    expect(audioTracks(put(quiet, 't4', 'c'))[0]!.clips.map((c) => c.audioGainDb)).toEqual([-12, -12, -12, -12])
  })

  it('stays off where he took the sound out', () => {
    const seq = reel()
    const silent: Sequence = {
      ...seq,
      tracks: seq.tracks.map((t) =>
        t.kind === 'audio' ? { ...t, clips: [] } : t.id === 'V1' ? { ...t, clips: t.clips.map((c) => ({ ...c, ownAudioOff: true as const })) } : t,
      ),
    }
    const out = put(silent, 't4', 'c')
    expect(a1(out)).toEqual([])
    const c = videoTracks(out)[0]!.clips.find((x) => x.assetId === 'c')!
    expect(c.ownAudioOff).toBe(true)
  })

  it('comes back after a clip that was filmed without any', () => {
    const out = put(put(reel(), 't4', 'mute'), 't4', 'c')
    expect(a1(out).map((x) => x[0])).toEqual(['a', 'b', 'c', 'b'])
    expectWhole(out)
  })

  it('never lands on the song he put on the same line', () => {
    const seq = reel()
    // The clips' sound is on A1; its stretch behind text 4 is freed and the new sound goes there.
    const song = makeClip({ id: 'song', assetId: 'a', startS: 0, outS: 24 })
    const withSong = { ...seq, tracks: [...seq.tracks, makeTrack({ id: 'A2', kind: 'audio', name: 'A2', clips: [song] })] }
    const out = put(withSong, 't4', 'c')
    expect(out.tracks.find((t) => t.id === 'A2')!.clips).toEqual([song])
  })
})

describe('from the inspector and the menu', () => {
  beforeEach(() => {
    toasts.length = 0
    const p = newProject('Reel', { w: 1080, h: 1920 })
    const seq = { ...reel(), id: p.activeSequenceId }
    useStore.setState({ project: { ...p, assets, sequences: { [p.activeSequenceId]: seq } } })
    useStore.getState().setUI({ playheadS: 1, selection: ['t4'], playing: false })
  })
  const now = () => activeSequence(useStore.getState().project)

  it('one pick is one undo step, the text stays selected, and the playhead goes to it', () => {
    const before = now()
    setClipBehindTexts(['t4'], 'c')
    expect(v1(now())[2]).toEqual(['c', 14, 20, 0])
    expect(useStore.getState().ui.playheadS).toBe(14)
    expect(useStore.getState().ui.selection).toEqual(['t4'])
    useStore.getState().undo()
    expect(v1(now())).toEqual(v1(before))
    expect(a1(now())).toEqual(a1(before))
  })

  it('two texts at once get one running shot, in one step, whatever order they were clicked in', () => {
    setClipBehindTexts(['t4', 't3', 'v-a'], 'c')
    expect(v1(now()).slice(1, 3)).toEqual([
      ['c', 8, 14, 0],
      ['c', 14, 20, 6],
    ])
    useStore.getState().undo()
    expect(v1(now())).toHaveLength(2)
  })

  it('leaves the playhead where it is when he already looks at that text', () => {
    useStore.getState().setUI({ playheadS: 16.5 })
    setClipBehindTexts(['t4'], 'c')
    expect(useStore.getState().ui.playheadS).toBe(16.5)
  })

  it('the T key adds a text like the cards, in the middle, with the next clip behind it, in one step', () => {
    useStore.getState().setUI({ playheadS: 24 })
    addTitleClip('one more thing')
    const t = videoTracks(now())[1]!.clips.at(-1)!
    expect(t.title).toMatchObject({ text: 'one more thing', fontSizePx: 56, align: 'center', vAlign: 'middle', outline: { widthPx: 6 } })
    expect(t.title!.fontFamily).toContain('TikTok Sans')
    expect([t.transform.x, t.transform.y, t.title!.offsetXPx, t.title!.offsetYPx]).toEqual([0, 0, 0, 0])
    expect(v1(now()).at(-1)!.slice(0, 2)).toEqual(['c', 24])
    useStore.getState().undo()
    expect(v1(now())).toHaveLength(2)
    expect(videoTracks(now())[1]!.clips).toHaveLength(5)
  })

  it('the T key in the middle of a full reel adds the text right there, on a line of its own, and no footage', () => {
    useStore.getState().setUI({ playheadS: 9 })
    const before = now()
    addTitleClip('wait')
    expect(videoTracks(now()).map((t) => t.clips.length)).toEqual([2, 5, 1])
    expect(videoTracks(now())[2]!.clips[0]!.startS).toBe(9)
    expect(v1(now())).toEqual(v1(before))
    expect(now().durationS).toBe(before.durationS)
    // The next one, at another time, goes on that same line.
    useStore.getState().setUI({ playheadS: 15 })
    addTitleClip('and now')
    expect(videoTracks(now()).map((t) => t.clips.length)).toEqual([2, 5, 2])
  })

  it('a duplicated card at the end gets a clip behind it too, in the same step, and so does a pasted one', () => {
    useStore.getState().setUI({ selection: ['t5'] })
    duplicateSelection()
    expect(row(videoTracks(now())[1]!.clips).at(-1)!.slice(0, 3)).toEqual(['card', 24, 28])
    expect(v1(now()).at(-1)!.slice(0, 3)).toEqual(['c', 24, 28])
    useStore.getState().undo()
    expect(v1(now())).toHaveLength(2)

    useStore.getState().setUI({ selection: ['t5'], playheadS: 24 })
    copySelection()
    pasteAt(1, 24)
    expect(v1(now()).at(-1)!.slice(0, 3)).toEqual(['c', 24, 28])
    expect(a1(now()).at(-1)!.slice(0, 3)).toEqual(['c', 24, 28])
    useStore.getState().undo()
    expect(v1(now())).toHaveLength(2)
  })

  it('a locked line is left alone, and he is told', () => {
    const p = useStore.getState().project
    for (const id of ['V1', 'A1']) {
      const seq = activeSequence(p)
      const locked = { ...seq, tracks: seq.tracks.map((t) => (t.id === id ? { ...t, locked: true } : t)) }
      useStore.setState({ project: { ...p, sequences: { [p.activeSequenceId]: locked } } })
      setClipBehindTexts(['t4'], 'c')
      expect(now()).toBe(locked)
    }
    expect(toasts).toEqual(['Track is locked', 'Track is locked'])
  })
})
