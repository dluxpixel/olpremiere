// "Clip behind this text" in the inspector: the videos in his bin as small standing
// pictures, the one playing behind the selected text ringed. One click puts another there
// (state/clipBehindText.ts). Shown for a text of a reel only.

import { Film } from 'lucide-react'
import type { Clip, MediaAsset, Sequence } from '../engine/types'
import { assetBehindText, reelTexts, setClipBehindTexts, videosToPick } from '../state/clipBehindText'
import { useBlobUrl } from '../state/blobUrls'
import { useStore } from '../state/store'
import { SectionLabel } from './EffectControls'

function VideoChoice({ asset, on, onPick }: { asset: MediaAsset; on: boolean; onPick: () => void }) {
  const url = useBlobUrl(asset.thumbnailKey)
  return (
    <button
      type="button"
      data-testid="behind-choice"
      aria-pressed={on}
      aria-label={asset.name}
      title={asset.name}
      onClick={onPick}
      className={`relative flex aspect-[9/16] w-[46px] shrink-0 items-center justify-center overflow-hidden rounded-inner bg-black outline-none transition-shadow duration-[120ms] ease-out focus-visible:ring-2 focus-visible:ring-accent-hover ${
        on ? 'ring-2 ring-accent' : 'ring-1 ring-border hover:ring-border-strong'
      }`}
    >
      {url ? (
        <img src={url} alt="" draggable={false} className="h-full w-full object-cover" />
      ) : (
        <Film size={16} strokeWidth={1.5} className="text-text-muted" aria-hidden />
      )}
    </button>
  )
}

/** The section with its divider under it, or nothing when `clip` is not a text of a reel. */
export function ClipBehindText({ clip, seq }: { clip: Clip; seq: Sequence }) {
  const assets = useStore((s) => s.project.assets)
  if (!reelTexts(seq, assets).some((t) => t.id === clip.id)) return null
  const videos = videosToPick(assets)
  if (videos.length === 0) return null
  const behind = assetBehindText(seq, assets, clip.id)
  return (
    <>
      <section data-testid="clip-behind-text" className="flex flex-col gap-2">
        <SectionLabel>Clip behind this text</SectionLabel>
        <div className="flex flex-wrap gap-2">
          {videos.map((v) => (
            <VideoChoice key={v.id} asset={v} on={v.id === behind} onPick={() => setClipBehindTexts([clip.id], v.id)} />
          ))}
        </div>
        {videos.length === 1 && <p className="text-dense text-text-muted">Drag more clips in to switch between them.</p>}
      </section>
      <div className="h-px bg-border" />
    </>
  )
}
