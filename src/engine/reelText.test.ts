// A text he adds in a gym reel follows the cards' sizes by its number of words.

import { describe, expect, it } from 'vitest'
import { reelTextRetyped, reelTextStyle } from './reelText'
import { defaultTitleDef, withTitleFontSize, type TitleDef } from './types'

const words = (n: number): string => Array.from({ length: n }, () => 'rep').join(' ')
const text = (n: number): TitleDef => ({ ...defaultTitleDef(words(n)), ...reelTextStyle(words(n)) })

describe('reelTextStyle', () => {
  it('is big for a short text and small for a long one, at the steps the cards change at', () => {
    const at = (n: number): number[] => {
      const s = reelTextStyle(words(n))
      return [s.fontSizePx, Math.round(s.reelFit.wrapEm * s.fontSizePx), Math.round(s.lineHeight * s.fontSizePx), s.outline.widthPx]
    }
    expect([0, 1, 8].map(at)).toEqual([[82, 780, 95, 8], [82, 780, 95, 8], [82, 780, 95, 8]])
    expect([9, 14].map(at)).toEqual([[70, 760, 81, 8], [70, 760, 81, 8]])
    expect([15, 22].map(at)).toEqual([[62, 740, 71, 6], [62, 740, 71, 6]])
    expect([23, 60].map(at)).toEqual([[56, 700, 64, 6], [56, 700, 64, 6]])
  })

  it('counts words, not spaces or new lines', () => {
    expect(reelTextStyle('  one\ntwo   three \n').fontSizePx).toBe(82)
  })
})

describe('reelTextRetyped', () => {
  it('goes a step down as he types past it, and back up when he deletes', () => {
    const long = { ...text(8), ...reelTextRetyped(text(8), words(9)), text: words(9) }
    expect(long).toEqual(text(9))
    expect({ ...long, ...reelTextRetyped(long, words(8)), text: words(8) }).toEqual(text(8))
  })

  it('changes nothing inside a step', () => {
    expect(reelTextRetyped(text(3), words(7))).toEqual({})
  })

  /** Typed on from `def`, one length after the other. */
  const typed = (def: TitleDef, ...lengths: number[]): TitleDef =>
    lengths.reduce((d, n) => ({ ...d, ...reelTextRetyped(d, words(n)), text: words(n) }), def)

  it('leaves a size he set himself alone, also one that is a step of its own', () => {
    expect(reelTextRetyped(withTitleFontSize(text(5), 100), words(30))).toEqual({})
    for (const his of [56, 62, 70, 100]) expect(typed(withTitleFontSize(text(3), his), 9, 15, 30, 3).fontSizePx).toBe(his)
    expect(typed(withTitleFontSize(text(30), 82), 15, 3, 30).fontSizePx).toBe(82)
  })

  it('leaves an edge he set himself alone, also one that is a step of its own', () => {
    const his = { ...text(3), outline: { color: '#000000', widthPx: 6 } }
    expect(typed(his, 15).outline!.widthPx).toBe(6)
    expect(typed(his, 15, 30, 3)).toMatchObject({ fontSizePx: 82, outline: { widthPx: 6 } })
  })

  it('leaves an edge he changed or took off alone, and keeps his colour', () => {
    expect(reelTextRetyped({ ...text(5), outline: { color: '#000000', widthPx: 20 } }, words(30))).not.toHaveProperty('outline')
    expect(reelTextRetyped({ ...text(5), outline: undefined }, words(30))).not.toHaveProperty('outline')
    expect(reelTextRetyped({ ...text(5), outline: { color: '#ff0000', widthPx: 8 } }, words(30)).outline).toEqual({ color: '#ff0000', widthPx: 6 })
  })

  it('does nothing to a text that is no reel text', () => {
    expect(reelTextRetyped({ ...defaultTitleDef(words(5)), fontSizePx: 82 }, words(30))).toEqual({})
  })
})
