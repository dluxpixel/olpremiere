// Copy / Paste Attributes (Premiere's Cmd+Alt+C / Cmd+Alt+V): grab one clip's
// LOOK, meaning its effect stack, transform, opacity, blend mode, mask, and (for
// a title) its style + animation, then stamp it onto every selected clip in one
// undo step. Faster than a saved preset when you just want "make these look
// like that one".

import { applyAppearanceToClip } from '../engine/anim/appearance'
import {
  activeSequence,
  newId,
  type AppearanceSpec,
  type Clip,
  type EffectInstance,
  type TitleDef,
} from '../engine/types'
import { canAppear } from './appearanceActions'
import { lockedLeftOut } from './bulkEdits'
import { updateActiveSequence, useStore } from './store'
import { useToasts } from './toasts'

interface ClipAttrs {
  effects: EffectInstance[]
  transform: Clip['transform']
  opacity: number
  blendMode: Clip['blendMode']
  /** undefined = the source had no mask; pasting CLEARS the target's. */
  mask: Clip['mask']
  /** Title style (everything but the text), only for title clips. */
  title?: Partial<TitleDef>
  appearance?: AppearanceSpec
}

let clipboard: ClipAttrs | null = null

export function hasClipAttributes(): boolean {
  return clipboard !== null
}

/** Copy the attributes of a clip (defaults to the first selected clip). */
export function copyClipAttributes(clipId?: string): void {
  const s = useStore.getState()
  const seq = activeSequence(s.project)
  const id = clipId ?? s.ui.selection[0]
  const clip = id ? seq.tracks.flatMap((t) => t.clips).find((c) => c.id === id) : undefined
  if (!clip) {
    useToasts.getState().show('Select a clip to copy attributes from', 'info')
    return
  }
  const t = clip.title
  clipboard = {
    effects: clip.effects,
    transform: clip.transform,
    opacity: clip.opacity,
    blendMode: clip.blendMode,
    mask: clip.mask ? structuredClone(clip.mask) : undefined,
    appearance: clip.appearance,
    title: t
      ? {
          fontFamily: t.fontFamily,
          fontSizePx: t.fontSizePx,
          bold: t.bold,
          italic: t.italic,
          textCase: t.textCase,
          color: t.color,
          align: t.align,
          vAlign: t.vAlign,
          outline: t.outline,
          shadow: t.shadow,
          box: t.box,
          // The TikTok line highlight: undefined when the source has none, so a paste clears the target's.
          lineBox: t.lineBox,
          // A gym reel text's line width and line height go along. The size is his now, so it no longer follows the words.
          reelFit: t.reelFit && { wrapEm: t.reelFit.wrapEm },
          ...(t.reelFit ? { lineHeight: t.lineHeight } : {}),
          offsetXPx: t.offsetXPx,
          offsetYPx: t.offsetYPx,
        }
      : undefined,
  }
  useToasts.getState().show('Attributes copied, paste onto other clips')
}

/** Deep-clone an effect stack with fresh instance ids (so each clip owns its copy). */
function cloneEffects(effects: readonly EffectInstance[]): EffectInstance[] {
  return effects.map((e) => ({ ...structuredClone(e), id: newId() }))
}

/** Paste the copied attributes onto every selected clip (or `ids`) in one undo step. */
export function pasteClipAttributes(ids?: Iterable<string>): void {
  const attrs = clipboard
  if (!attrs) {
    useToasts.getState().show('Nothing to paste, copy attributes first', 'info')
    return
  }
  const idSet = new Set(ids ?? useStore.getState().ui.selection)
  if (idSet.size === 0) {
    useToasts.getState().show('Select the clips to paste onto first', 'info')
    return
  }
  let pasted = 0
  let heldBack = 0
  const assets = useStore.getState().project.assets
  updateActiveSequence('Paste attributes', (seq) => {
    let changed = false
    const tracks = seq.tracks.map((t) => {
      // A look is a picture's: the sound partner that rides along in a selection
      // takes none of it, and is not counted as a clip it was pasted onto.
      if (t.kind === 'audio' || !t.clips.some((c) => idSet.has(c.id))) return t
      if (t.locked) {
        heldBack += t.clips.filter((c) => idSet.has(c.id)).length
        return t
      }
      const clips = t.clips.map((c) => {
        if (!idSet.has(c.id)) return c
        changed = true
        pasted++
        let nc: Clip = {
          ...c,
          effects: cloneEffects(attrs.effects),
          transform: attrs.transform,
          opacity: attrs.opacity,
          blendMode: attrs.blendMode ?? 'normal',
          // Clone per target so pasted clips never share one mask object.
          mask: attrs.mask ? structuredClone(attrs.mask) : undefined,
        }
        // Titles also inherit the style (never the text) + animation.
        if (c.title && attrs.title) nc = { ...nc, title: { ...c.title, ...attrs.title } }
        // ⛔ ONLY WHEN THE SOURCE ACTUALLY CARRIES ONE. This used to run on every
        // paste with `attrs.appearance ?? {}`, and an EMPTY spec makes
        // applyAppearanceToClip clear APPEARANCE_CHANNELS: opacity, scale, posX,
        // posY, rotation. Those are the channels a MOVE lives on, so copying a
        // look off a plain clip and pasting it onto one he had animated deleted
        // the move, silently, on a gesture he thinks is about colour and opacity.
        // Keyframe audit item 5, 2026-08-14.
        //
        // The comment that used to sit here argued the clear was needed or
        // "leftover keyframes would override the pasted static transform". That
        // tension is real and the cure was worse: one outcome destroys work he
        // did by hand with nothing said, the other leaves a move playing around
        // a base that just changed, which he can see and can undo. → D99.
        //
        // And only onto a clip that can TAKE one: a title or a still image. A
        // caption's pop pasted onto footage compiled onto it (wiping its move on
        // the way) and left it with an animation nothing could take off again
        // (review, 2026-10-07), the very thing setClipsAppearance refuses.
        if (attrs.appearance && canAppear(c, assets)) nc = applyAppearanceToClip(nc, attrs.appearance, seq.width, seq.height)
        return nc
      })
      return { ...t, clips }
    })
    return changed ? { ...seq, tracks } : seq
  })
  const show = useToasts.getState().show
  if (pasted > 0) {
    const left = heldBack > 0 ? `. ${lockedLeftOut(heldBack)}` : ''
    show(`Attributes pasted to ${pasted} clip${pasted === 1 ? '' : 's'}${left}`)
  } else if (heldBack > 0) show('Those clips are on a locked track', 'danger')
  else show('Attributes don’t apply to audio clips', 'danger')
}
