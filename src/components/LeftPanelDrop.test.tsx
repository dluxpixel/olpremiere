// @vitest-environment jsdom
//
// What a drop on the window hands on. A reel folder goes to main as the folder he dropped,
// never as its walked files, and a footage folder with a reel somewhere deep in it is footage.

import { cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  waiting: false,
  importDropped: vi.fn<(files: File[]) => Promise<void>>(async () => {}),
  fillDropped: vi.fn<(files: File[]) => Promise<void>>(async () => {}),
  importFiles: vi.fn<(files: File[]) => Promise<string[]>>(async () => []),
}))

// The bin's media check reads the blob store, which jsdom does not have. Every file is there.
vi.mock('../state/relinkMedia', async (actual) => ({
  ...(await actual<typeof import('../state/relinkMedia')>()),
  missingMedia: async () => [],
}))
vi.mock('../state/mediaActions', async (actual) => ({
  ...(await actual<typeof import('../state/mediaActions')>()),
  importFiles: h.importFiles,
}))
vi.mock('../state/reelPlanImport', () => ({
  importReelPlanDropped: h.importDropped,
  fillReelPlanDropped: h.fillDropped,
  reelPlanIsWaiting: () => h.waiting,
}))

import type { DropEntry } from './dropWalk'
import { LeftPanel } from './LeftPanel'

const fileEntry = (name: string): DropEntry => ({
  isFile: true,
  isDirectory: false,
  name,
  file: (ok) => ok(new File(['x'], name)),
})
const dirEntry = (name: string, kids: DropEntry[]): DropEntry => ({
  isFile: false,
  isDirectory: true,
  name,
  createReader: () => {
    let page = kids
    return {
      readEntries: (ok) => {
        const now = page
        page = []
        ok(now)
      },
    }
  },
})

/** Drop one entry on the window. Answers the File the browser hands over for it. */
function drop(entry: DropEntry): File {
  const top = new File([], entry.name)
  const e = new Event('drop', { cancelable: true })
  Object.defineProperty(e, 'dataTransfer', {
    value: { types: ['Files'], items: [{ webkitGetAsEntry: () => entry }], files: [top] },
  })
  window.dispatchEvent(e)
  return top
}

beforeEach(() => {
  h.waiting = false
  h.importDropped.mockClear()
  h.fillDropped.mockClear()
  h.importFiles.mockClear()
  render(<LeftPanel width={280} />)
})
afterEach(cleanup)

describe('a drop on the window', () => {
  it('hands a reel folder on as the folder he dropped, and nothing it holds', async () => {
    const top = drop(dirEntry('20261217-dirty-bulk', [fileEntry('reel-plan.json'), fileEntry('card1.png'), fileEntry('preview.mp4')]))
    await vi.waitFor(() => expect(h.importDropped).toHaveBeenCalledTimes(1))
    expect(h.importDropped.mock.calls[0][0]).toEqual([top])
    expect(h.importDropped.mock.calls[0][0][0]).toBe(top)
    expect(h.importFiles).not.toHaveBeenCalled()
  })

  it('imports a footage folder that holds a reel deeper down as footage', async () => {
    drop(dirEntry('gym', [fileEntry('IMG_1.MOV'), dirEntry('reels', [fileEntry('reel-plan.json')])]))
    await vi.waitFor(() => expect(h.importFiles).toHaveBeenCalledTimes(1))
    expect(h.importFiles.mock.calls[0][0].map((f) => f.name)).toEqual(['IMG_1.MOV', 'reel-plan.json'])
    expect(h.importDropped).not.toHaveBeenCalled()
  })

  it('fills a waiting plan with a clip, and imports footage with pictures as before', async () => {
    h.waiting = true
    const clip = drop(fileEntry('IMG_1.MOV'))
    await vi.waitFor(() => expect(h.fillDropped).toHaveBeenCalledTimes(1))
    expect(h.fillDropped.mock.calls[0][0][0]).toBe(clip)
    drop(dirEntry('shoot', [fileEntry('IMG_2.MOV'), fileEntry('still.png')]))
    await vi.waitFor(() => expect(h.importFiles).toHaveBeenCalledTimes(1))
    expect(h.fillDropped).toHaveBeenCalledTimes(1)
  })
})
