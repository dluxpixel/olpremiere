// Shared right-click menu builders for a clip, used by BOTH the timeline clip
// menu and the preview-monitor menu, so "how it appears", the font, and the size
// are reachable from wherever you click.

import { DEFAULT_APPEARANCE_DUR, ENTRANCE_PRESETS, EXIT_PRESETS } from '../engine/anim/appearance'
import { ensureTitleFont, TITLE_FONT_OPTIONS } from '../engine/render/titleFonts'
import { activeSequence, isTitleClip, type Clip, type Id, type MediaAsset, type Sequence } from '../engine/types'
import {
  APPEARANCE_SPEEDS,
  saveClipAppearanceAsDefault,
  setClipsAppearance,
  setClipsAppearanceDur,
} from './appearanceActions'
import { splitTitleIntoWordCaptions } from './captionActions'
import { assetBehindText, setClipBehindTexts, textsAmong, videosToPick } from './clipBehindText'
import type { MenuItem } from './contextMenu'
import { setTitlesFontSize, updateTitles } from './titleActions'
import { useStore } from './store'

const TITLE_SIZE_PRESETS = [
  { label: 'Small', px: 48 },
  { label: 'Medium', px: 96 },
  { label: 'Large', px: 160 },
  { label: 'Huge', px: 240 },
]

// FIVE rungs (2026-08-06: "there are just too many options"), and since
// 2026-09-23 each named one is the SAME number of seconds on every clip: "why
// should the normal animation still be very slow just because the text is
// long?" See APPEARANCE_SPEEDS for the whole account. Auto is the one that fits
// each clip, and its name says so.
export const SPEED_MENU: { label: string; spec: 'auto' | number }[] = [
  { label: 'Auto (fit each word)', spec: 'auto' },
  ...APPEARANCE_SPEEDS.map((s) => ({ label: s.label, spec: s.seconds })),
]

/**
 * Font + size quick-picks for a title clip. Actions apply to `ids` (the whole
 * selection when several are selected), so right-clicking one selected caption
 * restyles them all. Empty for non-title clips.
 */
export function titleFontSizeItems(clip: Clip, ids: string[] = [clip.id]): MenuItem[] {
  const def = clip.title
  if (!def) return []
  const suffix = ids.length > 1 ? ` · all ${ids.length}` : ''
  const fontSub: MenuItem[] = TITLE_FONT_OPTIONS.map((f) => ({
    label: f.label,
    checked: def.fontFamily === f.value,
    onClick: () => {
      // ⚠️ SAME AS THE INSPECTOR'S PICKER. Only the six core faces load at boot
      // since the library went to thirty-eight, so choosing one here has to
      // fetch it or the title draws in the fallback and caches that raster.
      void ensureTitleFont(document.fonts, f.value)
      updateTitles(ids, { fontFamily: f.value })
    },
  }))
  const sizeSub: MenuItem[] = TITLE_SIZE_PRESETS.map((s) => ({
    label: `${s.label} (${s.px}px)`,
    checked: def.fontSizePx === s.px,
    onClick: () => setTitlesFontSize(ids, s.px),
  }))
  return [
    { label: `Font${suffix}`, separator: true, submenu: fontSub },
    { label: `Size${suffix}`, submenu: sizeSub },
    // Jettism-style captions: one pop-in title per word (single clip only).
    ...(ids.length <= 1
      ? [{ label: 'Split into word captions', onClick: () => splitTitleIntoWordCaptions(clip.id) }]
      : []),
  ]
}

/** A still-image clip (not a title, not an adjustment layer): asset kind 'image'. */
function isStillImageClip(clip: Clip): boolean {
  if (clip.title !== undefined || clip.adjustment) return false
  return useStore.getState().project.assets[clip.assetId]?.kind === 'image'
}

/**
 * The selected clips a menu opened on `clip` may act on: the ones of ITS kind.
 * Right-clicked a caption, the selected captions; a still image, the selected
 * still images. Always includes `clip` itself.
 *
 * ⛔ The monitor menu used to hand every selected id to Entrance: with a whole
 * Short selected, Fade in also landed on the footage, and compiling it wiped
 * every move and punch in on that footage first (measured 2026-10-06). The
 * timeline menu already narrowed the same items to titles.
 */
export function sameKindIds(clip: Clip, ids: readonly string[]): string[] {
  const all = activeSequence(useStore.getState().project).tracks.flatMap((t) => t.clips)
  const kind = (c: Clip) => (isTitleClip(c) ? 'title' : isStillImageClip(c) ? 'image' : 'other')
  const want = kind(clip)
  const picked = new Set(ids)
  const out = all.filter((c) => picked.has(c.id) && c.id !== clip.id && kind(c) === want).map((c) => c.id)
  return [clip.id, ...out]
}

/**
 * Entrance / Exit / speed appearance controls. Actions apply to `ids` (the
 * selected clips when several are selected), so choosing an animation on ONE
 * right-clicked clip applies to the rest of the selection.
 * Shown for TITLES and still IMAGES: both "appear" on screen, so a fade/pop/slide
 * entrance suits them. Empty for VIDEO and audio: video animates via transitions
 * + the Motion submenu (its own set), which is the deliberate split.
 */
export function appearanceMenuItems(clip: Clip, picked: string[] = [clip.id]): MenuItem[] {
  const isTitle = isTitleClip(clip)
  if (!isTitle && !isStillImageClip(clip)) {
    // Footage never TAKES an In or Out, but one that carries one anyway (pasted
    // off a caption by an older build, an older project) can always lose it:
    // otherwise nothing in the app could take it off (review, 2026-10-07).
    if (!clip.appearance) return []
    const ids = sameKindIds(clip, picked)
    return [{ label: 'Clear animation', separator: true, onClick: () => setClipsAppearance(ids, { in: undefined, out: undefined }) }]
  }
  const ids = sameKindIds(clip, picked)
  const inId = clip.appearance?.in
  const outId = clip.appearance?.out
  const hasAppearance = !!(inId || outId)
  const curDur = clip.appearance?.durS ?? DEFAULT_APPEARANCE_DUR
  const suffix = ids.length > 1 ? ` · all ${ids.length}` : ''

  const entranceSub: MenuItem[] = [
    { label: 'None', checked: !inId, onClick: () => setClipsAppearance(ids, { in: undefined }) },
    ...ENTRANCE_PRESETS.map((p, i) => ({
      label: p.label,
      separator: i === 0,
      checked: inId === p.id,
      onClick: () => setClipsAppearance(ids, { in: p.id }),
    })),
  ]
  const exitSub: MenuItem[] = [
    { label: 'None', checked: !outId, onClick: () => setClipsAppearance(ids, { out: undefined }) },
    ...EXIT_PRESETS.map((p, i) => ({
      label: p.label,
      separator: i === 0,
      checked: outId === p.id,
      onClick: () => setClipsAppearance(ids, { out: p.id }),
    })),
  ]
  // Entrance / Exit stay top-level; the rest fold into one Animation submenu
  // (the menu only renders ONE submenu level, so Speed flattens in as leaves).
  const animationSub: MenuItem[] = [
    ...(hasAppearance
      ? SPEED_MENU.map((s, i) => ({
          label: `Speed: ${s.label}`,
          separator: i === 0,
          // A rung is its seconds on every clip, so the tick is a plain match.
          checked: s.spec !== 'auto' && Math.abs(curDur - s.spec) < 1e-3,
          onClick: () => setClipsAppearanceDur(ids, s.spec),
        }))
      : []),
    // "Save as default for new text" is text-specific, so titles only.
    ...(isTitle
      ? [{ label: 'Save as default for new text', separator: true, onClick: () => saveClipAppearanceAsDefault(clip.id) }]
      : []),
    { label: 'Clear animation', separator: !isTitle, disabled: !clip.appearance, onClick: () => setClipsAppearance(ids, { in: undefined, out: undefined }) },
  ]
  // "Fade in + out" used to sit on top of these as a fourth row for the same
  // idea, and its whole job is Entrance = Fade in plus Exit = Fade out, which are
  // the first item in each list right below it. Cut, 2026-07-28: "there is an
  // entrance and a transition in the text tab. This is a lot of bloat."
  return [
    { label: `Entrance${suffix}`, separator: true, submenu: entranceSub },
    { label: `Exit${suffix}`, submenu: exitSub },
    { label: 'Animation', submenu: animationSub },
  ]
}

/** The clip behind a text of a reel (clipBehindText.ts), for every text among `ids`. Nothing when there is none. */
export function behindTextItems(seq: Sequence, assets: Readonly<Record<Id, MediaAsset>>, ids: readonly Id[]): MenuItem[] {
  const texts = textsAmong(seq, assets, ids)
  const videos = texts.length > 0 ? videosToPick(assets) : []
  if (videos.length === 0) return []
  const behind = new Set(texts.map((id) => assetBehindText(seq, assets, id)))
  return [
    {
      label: texts.length > 1 ? `Clip behind these ${texts.length} texts` : 'Clip behind this text',
      separator: true,
      submenu: videos.map((v) => ({
        label: v.name,
        checked: behind.size === 1 && behind.has(v.id),
        onClick: () => setClipBehindTexts(texts, v.id),
      })),
    },
  ]
}

/** The focused menu shown when right-clicking a clip IN the preview monitor. */
export function previewClipMenu(clip: Clip, picked?: string[]): MenuItem[] {
  const ids = picked && sameKindIds(clip, picked)
  const items = [...titleFontSizeItems(clip, ids), ...appearanceMenuItems(clip, ids)]
  // Never a leading divider at the very top of the menu.
  if (items.length > 0) items[0] = { ...items[0], separator: false }
  return items
}
