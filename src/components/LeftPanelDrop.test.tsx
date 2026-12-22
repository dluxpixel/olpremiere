// @vitest-environment jsdom
//
// What a drop on the window hands on. A reel folder goes to main as the folder he dropped,
// never as its walked files, and a footage folder with a reel somewhere deep in it is footage.

import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  waiting: null as string | null,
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
  reelWaitingForDrop: () => h.waiting,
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
  h.waiting = null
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
    h.waiting = 'leg day'
    const clip = drop(fileEntry('IMG_1.MOV'))
    await vi.waitFor(() => expect(h.fillDropped).toHaveBeenCalledTimes(1))
    expect(h.fillDropped.mock.calls[0][0][0]).toBe(clip)
    drop(dirEntry('shoot', [fileEntry('IMG_2.MOV'), fileEntry('still.png')]))
    await vi.waitFor(() => expect(h.importFiles).toHaveBeenCalledTimes(1))
    expect(h.fillDropped).toHaveBeenCalledTimes(1)
  })

  it('says which reel the clip goes into while one waits, and says import for anything else', () => {
    const drag = (type: string, kind: 'dragenter' | 'dragleave' = 'dragenter') => {
      const e = new Event(kind, { cancelable: true })
      Object.defineProperty(e, 'dataTransfer', { value: { types: ['Files'], items: [{ type }] } })
      act(() => void window.dispatchEvent(e))
    }
    drag('video/quicktime')
    expect(screen.queryByText('Drop to import')).not.toBeNull()
    drag('video/quicktime', 'dragleave')
    expect(screen.queryByText('Drop to import')).toBeNull()

    h.waiting = 'leg day'
    drag('video/quicktime')
    expect(screen.queryByText('Drop the clip for “leg day”')).not.toBeNull()
    drag('video/quicktime', 'dragleave')
    // A picture goes into the edit he is in, so it never promises the reel.
    drag('image/png')
    expect(screen.queryByText('Drop to import')).not.toBeNull()
    drag('image/png', 'dragleave')
  })
})
