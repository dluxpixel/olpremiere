import { describe, expect, it } from 'vitest'
import { isHdRaster } from '../export/messages'
import { buildLayerFs, ENLARGE_MIN_SCALE, layerFilter, SHRINK_MAX_SCALE } from './glRenderer'
import { computeQuad, cropUV, quadScale } from './mat'
import { defaultTransform } from '../types'
import type { ResolvedTransform } from './types'

const tf = (over: Partial<ResolvedTransform> = {}): ResolvedTransform => ({
  ...defaultTransform(),
  cropT: 0,
  cropR: 0,
  cropB: 0,
  cropL: 0,
  ...over,
})

/** The scale the renderer would compute for this layer, via the real quad maths. */
function scaleOf(frameW: number, frameH: number, texW: number, texH: number, transform = tf()): number {
  const { corners } = computeQuad({ frameW, frameH, texW, texH, transform })
  const uv = cropUV(transform.cropT, transform.cropR, transform.cropB, transform.cropL)
  return quadScale(corners, uv, texW, texH)
}

/** The extra user scale a COVER fit needs on top of the renderer's contain fit. */
const coverScale = (texW: number, texH: number, frameW: number, frameH: number): number =>
  Math.max(frameW / texW, frameH / texH) / Math.min(frameW / texW, frameH / texH)

// The layer shader resamples with a Lanczos filter instead of the hardware
// bilinear and mip lookup, and this is the arithmetic that decides which layers
// get it. It has
// to be exact at 1.0 in particular: gl.TEXTURE_MAG_FILTER = gl.LINEAR is the
// byte-stable path every golden export was recorded on, and a scale that came
// back as 1.0000001 would quietly move those bytes.
describe('quadScale: destination pixels per source texel', () => {
  it('is EXACTLY 1 when a clip fills a frame of its own size', () => {
    expect(scaleOf(1920, 1080, 1920, 1080)).toBe(1)
  })

  it('is exactly 1 for the golden SD raster too', () => {
    expect(scaleOf(640, 360, 640, 360)).toBe(1)
  })

  it('reports the cover magnification for his vertical short, 1920x1080 into 1080x1920', () => {
    const s = scaleOf(1080, 1920, 1920, 1080, tf({ scale: coverScale(1920, 1080, 1080, 1920) }))
    // 1920/1080: the frame is 1.7778x the height of the fitted footage.
    expect(s).toBeCloseTo(16 / 9, 10)
  })

  it('reports MINIFICATION when 4K footage is cut into the same vertical short', () => {
    const s = scaleOf(1080, 1920, 3840, 2160, tf({ scale: coverScale(3840, 2160, 1080, 1920) }))
    expect(s).toBeCloseTo(8 / 9, 10)
    expect(s).toBeLessThan(1)
  })

  it('is unchanged by rotation: an edge LENGTH is the size it covers', () => {
    const straight = scaleOf(1080, 1920, 1920, 1080, tf({ scale: 2 }))
    const turned = scaleOf(1080, 1920, 1920, 1080, tf({ scale: 2, rotationDeg: 37 }))
    expect(turned).toBeCloseTo(straight, 10)
  })

  it('divides by the CROPPED texel span, not the whole texture', () => {
    // A 100px quad over the middle HALF of a 200-texel source is 100 destination
    // pixels for 100 texels, which is 1:1. Dividing by the full 200 would call it
    // 0.5 and quietly leave a magnified crop on the soft path.
    const corners: [number, number][] = [
      [0, 0],
      [100, 0],
      [100, 100],
      [0, 100],
    ]
    expect(quadScale(corners, { u0: 0.25, v0: 0.25, u1: 0.75, v1: 0.75 }, 200, 200)).toBe(1)
  })

  it('reads a crop-in as the magnification it really is', () => {
    // The renderer CONTAIN-fits, so cropping 25% off each side re-fits 960
    // surviving columns across the frame's full 1080. Those columns really are
    // being enlarged, so 1.125 is the honest answer and the enlarge path is the
    // right one for it.
    const full = scaleOf(1080, 1920, 1920, 1080)
    const cropped = scaleOf(1080, 1920, 1920, 1080, tf({ cropL: 0.25, cropR: 0.25 }))
    expect(full).toBeCloseTo(0.5625, 10)
    expect(cropped).toBeCloseTo(1.125, 10)
    expect(layerFilter(full, 1080, 1920)).toBe('shrink')
    expect(layerFilter(cropped, 1080, 1920)).toBe('enlarge')
  })

  it('is 0 for a degenerate source rather than dividing by zero', () => {
    const corners: [number, number][] = [
      [0, 0],
      [100, 0],
      [100, 100],
      [0, 100],
    ]
    expect(quadScale(corners, cropUV(0, 0, 0, 0), 0, 0)).toBe(0)
    expect(quadScale(corners, { u0: 0.5, v0: 0, u1: 0.5, v1: 1 }, 1920, 1080)).toBe(0)
  })

  it('is 0 for an empty corner list rather than throwing', () => {
    expect(quadScale([], cropUV(0, 0, 0, 0), 1920, 1080)).toBe(0)
  })
})


// Two gates, and the second one is a fence around the golden export. The Lanczos
// paths are different resamplers, so a layer that reaches them produces different
// bytes by design; sub-HD must never reach them, exactly as with the dither.
describe('layerFilter: enlarge above 1:1, shrink below it, and only above SD', () => {
  const HIS_SHORT = 16 / 9

  it('takes the enlarge path for his 1.78x vertical short', () => {
    expect(layerFilter(HIS_SHORT, 1080, 1920)).toBe('enlarge')
  })

  it('takes the enlarge path for a 9:16 clip filling the taller Phone frame at 1.1x', () => {
    expect(layerFilter(1.1, 1080, 2112)).toBe('enlarge')
  })

  it('takes the shrink path for 4K footage drawn into the Phone frame at 0.55x', () => {
    expect(layerFilter(0.55, 1080, 2112)).toBe('shrink')
  })

  it('takes the shrink path for 4K footage cut into the same vertical short', () => {
    expect(layerFilter(8 / 9, 1080, 1920)).toBe('shrink')
    expect(layerFilter(0.25, 3840, 2160)).toBe('shrink')
  })

  it('leaves the identity case on the byte-stable LINEAR path', () => {
    expect(layerFilter(1, 1920, 1080)).toBe('linear')
    expect(layerFilter(1, 1080, 2112)).toBe('linear')
  })

  it('never fires below HD, however hard the layer is scaled', () => {
    for (const s of [0.1, 0.5, 4, 1000]) {
      expect(layerFilter(s, 640, 360)).toBe('linear')
      expect(layerFilter(s, 854, 480)).toBe('linear')
      expect(layerFilter(s, 1279, 719)).toBe('linear')
    }
  })

  it('uses the same HD fence the export path draws, so the two cannot drift', () => {
    const rasters: [number, number][] = [
      [640, 360],
      [854, 480],
      [1280, 720],
      [1920, 1080],
      [1080, 1920],
      [720, 1280],
      [3840, 2160],
      [1279, 719],
    ]
    for (const [w, h] of rasters) {
      expect(layerFilter(HIS_SHORT, w, h) !== 'linear').toBe(isHdRaster(w, h))
      expect(layerFilter(0.5, w, h) !== 'linear').toBe(isHdRaster(w, h))
    }
  })

  it('holds a hair either side of 1.0, so a zoom hovering at 1:1 cannot flicker between filters', () => {
    expect(ENLARGE_MIN_SCALE).toBeGreaterThan(1)
    expect(ENLARGE_MIN_SCALE).toBeLessThan(1.01)
    expect(SHRINK_MAX_SCALE).toBeLessThan(1)
    expect(SHRINK_MAX_SCALE).toBeGreaterThan(0.99)
    expect(layerFilter(ENLARGE_MIN_SCALE, 1080, 1920)).toBe('linear')
    expect(layerFilter(ENLARGE_MIN_SCALE + 1e-6, 1080, 1920)).toBe('enlarge')
    expect(layerFilter(SHRINK_MAX_SCALE, 1080, 1920)).toBe('linear')
    expect(layerFilter(SHRINK_MAX_SCALE - 1e-6, 1080, 1920)).toBe('shrink')
  })

  it('rejects a degenerate scale instead of resizing nothing', () => {
    expect(layerFilter(0, 1080, 1920)).toBe('linear')
    expect(layerFilter(-1, 1080, 1920)).toBe('linear')
    expect(layerFilter(Number.NaN, 1080, 1920)).toBe('linear')
  })
})

// A layer at 1:1 must not carry a single tap of the new filters, not even behind
// a branch, and each resized layer carries only its own.
describe('the layer shader carries the filter only in the variant that needs it', () => {
  const lin = buildLayerFs([], false, 'linear', true)
  const enl = buildLayerFs([], false, 'enlarge', true)
  const shr = buildLayerFs([], false, 'shrink', true)

  it('linear: the plain hardware fetch and none of the Lanczos code', () => {
    expect(lin).toContain('texture(uTex, vUV)')
    expect(lin).not.toContain('olpLanczos')
    expect(lin).not.toContain('olpEnlarge')
    expect(lin).not.toContain('olpShrink')
    expect(lin).not.toContain('dFdx')
  })

  it('enlarge: the 6x6 Lanczos fetch, no shrink code and no derivatives', () => {
    expect(enl).toContain('olpEnlarge(uTex, vUV, uUVRect)')
    expect(enl).toContain('olpLanczos')
    expect(enl).not.toContain('olpShrink')
    expect(enl).not.toContain('dFdx')
    expect(enl).not.toContain('texture(uTex, vUV)')
  })

  it('shrink: the widened Lanczos fetch, footprint read before any early return', () => {
    expect(shr).toContain('olpShrink(uTex, vUV, uUVRect, olpFoot)')
    expect(shr).toContain('olpFootprint')
    expect(shr).not.toContain('olpEnlarge')
    expect(shr).not.toContain('texture(uTex, vUV)')
    // dFdx must run in uniform control flow, so before the crop reject returns.
    expect(shr.indexOf('float olpFoot')).toBeGreaterThan(0)
    expect(shr.indexOf('float olpFoot')).toBeLessThan(shr.indexOf('outColor = vec4(0.0)'))
  })

  it('shrink reads coarser mip levels only when the textures have a chain', () => {
    expect(shr).toContain('const int OLP_MIPS = 1;')
    expect(buildLayerFs([], false, 'shrink', false)).toContain('const int OLP_MIPS = 0;')
  })

  it('every variant keeps the premultiplied output, the dither and the content box', () => {
    for (const fs of [lin, enl, shr]) {
      expect(fs).toContain('outColor = vec4(ditherPm(c * a, a, uDither, gl_FragCoord.xy, uSeed), a);')
      expect(fs).toContain('uContentBox')
      expect(fs).toContain('float a = src.a * uOpacity;')
    }
  })

  it('both resize filters clamp their taps into the crop window', () => {
    expect(enl).toContain('clamp(base + vec2(float(i) - 2.0, float(j) - 2.0), lo, hi)')
    expect(shr).toContain('clamp(vec2(first.x + float(i), first.y + float(j)), lo, hi)')
  })
})
