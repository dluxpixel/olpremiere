// @vitest-environment jsdom
//
// The videos under "Clip behind this text": the one that plays is pressed, a click puts
// another there, and nothing shows for a clip that is no text of a reel.

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { activeSequence, defaultTitleDef, newProject, newTitleClip, videoTracks, type Clip, type MediaAsset, type Sequence } from '../engine/types'
import type { MenuItem } from '../state/contextMenu'
import { useStore } from '../state/store'
import { ClipBehindText } from './ClipBehindText'
import { clipContextMenuItems } from './timelineClipMenu'
import { makeAsset, makeClip, makeSeq, makeTrack } from './timelineTestFixtures'

const video = (id: string): MediaAsset => makeAsset({ id, name: `${id}.mov`, durationS: 60, width: 1080, height: 1920, thumbnailKey: undefined })
const assets = { squat: video('squat'), curl: video('curl') }

let texts: Clip[] = []
function open(over: Partial<Sequence> = {}, bin: Record<string, MediaAsset> = assets): void {
  const p = newProject('Reel', { w: 1080, h: 1920 })
  texts = [0, 4, 8].map((at) => newTitleClip(defaultTitleDef(`text at ${at}`), at, 4))
  const seq = makeSeq(
    [makeTrack({ clips: [makeClip({ id: 'v', assetId: 'squat', startS: 0, outS: 12 })] }), makeTrack({ name: 'V2', clips: texts }), makeTrack({ kind: 'audio', name: 'A1' })],
    { id: p.activeSequenceId, width: 1080, height: 1920, ...over },
  )
  useStore.setState({ project: { ...p, assets: bin, sequences: { [p.activeSequenceId]: seq } } })
}
const now = () => activeSequence(useStore.getState().project)
function Shown({ id }: { id: string }) {
  const seq = useStore((s) => activeSequence(s.project))
  const clip = seq.tracks.flatMap((t) => t.clips).find((c) => c.id === id)!
  return <ClipBehindText clip={clip} seq={seq} />
}
const pressed = () => screen.getAllByTestId('behind-choice').map((b) => [b.getAttribute('aria-label'), b.getAttribute('aria-pressed')])
const behind = () => videoTracks(now())[0]!.clips.map((c) => [c.assetId, c.startS])

beforeEach(() => open())
afterEach(cleanup)

describe('the clip behind a text, in the inspector', () => {
  it('shows the videos with the playing one pressed, and a click puts the other behind this text only', () => {
    render(<Shown id={texts[1]!.id} />)
    expect(pressed()).toEqual([
      ['squat.mov', 'true'],
      ['curl.mov', 'false'],
    ])
    fireEvent.click(screen.getByLabelText('curl.mov'))
    expect(pressed()).toEqual([
      ['squat.mov', 'false'],
      ['curl.mov', 'true'],
    ])
    expect(behind()).toEqual([
      ['squat', 0],
      ['curl', 4],
      ['squat', 8],
    ])
  })

  it('is not there for the video itself, on a wide frame, or with no video in the bin', () => {
    render(<Shown id="v" />)
    expect(screen.queryByTestId('clip-behind-text')).toBeNull()
    cleanup()
    open({ width: 1920, height: 1080 })
    render(<Shown id={texts[0]!.id} />)
    expect(screen.queryByTestId('clip-behind-text')).toBeNull()
    cleanup()
    open({}, {})
    render(<Shown id={texts[0]!.id} />)
    expect(screen.queryByTestId('clip-behind-text')).toBeNull()
  })

  it('says how to get more when there is only one', () => {
    open({}, { squat: assets.squat })
    render(<Shown id={texts[0]!.id} />)
    expect(screen.getByText('Drag more clips in to switch between them.')).toBeTruthy()
  })
})

describe('the clip behind a text, in the right click menu', () => {
  const menu = (clip: Clip, selNow: string[]): MenuItem[] =>
    clipContextMenuItems({ clip, seq: now(), assets, selNow, keepSelection: selNow.length > 1, playheadS: 1, show: () => {} })

  it('lists the videos with the playing one ticked, and changes it', () => {
    const item = menu(texts[2]!, [texts[2]!.id]).find((m) => m.label === 'Clip behind this text')!
    expect(item.submenu!.map((m) => [m.label, m.checked])).toEqual([
      ['squat.mov', true],
      ['curl.mov', false],
    ])
    item.submenu![1]!.onClick!()
    expect(behind()).toEqual([
      ['squat', 0],
      ['curl', 8],
    ])
  })

  it('takes every selected text at once, and is not offered on the video', () => {
    const two = [texts[1]!.id, texts[2]!.id]
    menu(texts[2]!, two)
      .find((m) => m.label === 'Clip behind these 2 texts')!
      .submenu![1]!.onClick!()
    expect(behind().map((b) => b[0])).toEqual(['squat', 'curl', 'curl'])
    expect(menu(videoTracks(now())[0]!.clips[0]!, ['v']).some((m) => m.label.startsWith('Clip behind'))).toBe(false)
  })
})
