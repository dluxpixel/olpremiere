// What a text he adds wears in a gym reel, so it sits between the reel's own cards as one of them:
// a short text is big, a long one small, each with the line width and the edge the cards have. The
// steps are the gym reel maker's own (its rules.py). His pick, 2026-12-22, over a set a little smaller:
// "the before size, was better, to be completely honest."

import type { TitleDef } from './types'

/** Up to `words` words: the letter size and the width the lines wrap at, in px of the 1080 wide frame. */
const STEPS = [
  { words: 8, sizePx: 82, wrapPx: 780 },
  { words: 14, sizePx: 70, wrapPx: 760 },
  { words: 22, sizePx: 62, wrapPx: 740 },
  { words: Infinity, sizePx: 56, wrapPx: 700 },
] as const

/** A line's height and the black edge on each side, as parts of the letter size. The cards draw both in whole px. */
const LINE_STEP = 1.16
const EDGE = 0.054

/** The size, line width, line height and black edge the cards give a text of this many words. */
export function reelTextStyle(text: string): Required<Pick<TitleDef, 'fontSizePx' | 'lineHeight' | 'outline' | 'reelFit'>> {
  const words = text.split(/\s+/).filter(Boolean).length
  const { sizePx, wrapPx } = STEPS.find((s) => words <= s.words)!
  // The edge is stroked over the letter's outline, so half of it lands inside the letter.
  const edgePx = 2 * Math.round(sizePx * EDGE)
  return {
    fontSizePx: sizePx,
    lineHeight: Math.floor(sizePx * LINE_STEP) / sizePx,
    outline: { color: '#000000', widthPx: edgePx },
    reelFit: { wrapEm: wrapPx / sizePx, sizePx, edgePx },
  }
}

/**
 * What changes with the words of a reel text when they become `text`: the next step's size, and
 * the width, line height and edge that go with it. Nothing for any other text, and nothing once he
 * set a size of his own; an edge he changed stays his too.
 */
export function reelTextRetyped(def: TitleDef, text: string): Partial<TitleDef> {
  const fit = def.reelFit
  if (!fit || def.fontSizePx !== fit.sizePx) return {}
  const { outline, reelFit, ...size } = reelTextStyle(text)
  if (size.fontSizePx === def.fontSizePx) return {}
  if (!def.outline || def.outline.widthPx !== fit.edgePx) return { ...size, reelFit: { ...reelFit, edgePx: undefined } }
  return { ...size, reelFit, outline: { ...def.outline, widthPx: outline.widthPx } }
}
