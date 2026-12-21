// What a drop on the window means for a reel plan: a plan with its clips, videos for a
// waiting plan, or nothing of ours.

import { describe, expect, it } from 'vitest'
import { isVideoName, reelPlanDrop } from './reelPlanDrop'

const file = (name: string): File => new File(['x'], name)
const names = (fs: File[]): string[] => fs.map((f) => f.name)

describe('a drop on the window', () => {
  it('a plan alone is a plan with no clips', () => {
    const r = reelPlanDrop([file('reel-plan.json')], false)
    expect(r?.kind).toBe('plan')
    if (r?.kind === 'plan') expect(r.clips).toEqual([])
  })

  it('a plan with videos brings them as its clips, and leaves the card PNGs out', () => {
    // A walked reel folder: its plan, its cards and the clip he put in it.
    const r = reelPlanDrop([file('card1.png'), file('IMG_2.MOV'), file('reel-plan.json'), file('card2.png')], false)
    expect(r?.kind).toBe('plan')
    if (r?.kind !== 'plan') return
    expect(r.plan.name).toBe('reel-plan.json')
    expect(names(r.clips)).toEqual(['IMG_2.MOV'])
  })

  it('takes the file named reel-plan.json when a drop holds more than one .json', () => {
    const r = reelPlanDrop([file('notes.json'), file('REEL-PLAN.JSON')], false)
    expect(r?.kind === 'plan' && r.plan.name).toBe('REEL-PLAN.JSON')
  })

  it('videos fill a waiting plan', () => {
    const r = reelPlanDrop([file('a.mp4'), file('c.mov')], true)
    expect(r).toEqual({ kind: 'fill', clips: [expect.any(File), expect.any(File)] })
    if (r?.kind === 'fill') expect(names(r.clips)).toEqual(['a.mp4', 'c.mov'])
  })

  it('videos with a picture, a song or a project file are footage, not the clip of a waiting plan', () => {
    for (const name of ['b.png', 'IMG_1.HEIC', 'song.mp3', 'edit.olstudio', 'edit.olstudio.json', 'Green_ab9fe413.olpbak']) {
      expect(reelPlanDrop([file('a.mp4'), file(name)], true)).toBeNull()
    }
    // By its type too, when the name says nothing.
    expect(reelPlanDrop([file('a.mp4'), new File(['x'], 'cover', { type: 'image/png' })], true)).toBeNull()
    expect(reelPlanDrop([file('a.mp4'), new File(['x'], 'voice', { type: 'audio/mp4' })], true)).toBeNull()
  })

  it('a plan deeper than the top of a dropped folder does not make the drop a reel', () => {
    // A footage folder with a finished reel somewhere in it.
    const clip = file('IMG_1.MOV')
    const nested = file('reel-plan.json')
    expect(reelPlanDrop([clip, nested], false, [clip])).toBeNull()
    expect(reelPlanDrop([clip, nested], false, [clip, nested])?.kind).toBe('plan')
  })

  it('videos with no plan waiting, pictures, and project files are not ours', () => {
    expect(reelPlanDrop([file('a.mp4')], false)).toBeNull()
    expect(reelPlanDrop([file('b.png')], true)).toBeNull()
    expect(reelPlanDrop([file('edit.olstudio')], true)).toBeNull()
  })

  it('a .json that is not named reel-plan.json is not a plan', () => {
    // An old project file, and a footage folder with a camera's metadata beside its
    // clips: both go on to the project and media import as before.
    expect(reelPlanDrop([file('edit.olstudio.json')], false)).toBeNull()
    expect(reelPlanDrop([file('metadata.json'), file('IMG_1.MOV'), file('IMG_2.MOV')], false)).toBeNull()
    expect(reelPlanDrop([file('metadata.json'), file('IMG_1.MOV')], true)?.kind).toBe('fill')
  })

  it('knows the video files a plan clip may be, in any case', () => {
    expect(['a.MP4', 'b.mov', 'c.m4v', 'd.webm', 'e.mkv', 'f.avi', 'g.mts', 'h.m2ts', 'i.3gp'].every(isVideoName)).toBe(true)
    expect(['a.png', 'b.json', 'c', 'mp4'].some(isVideoName)).toBe(false)
  })
})
