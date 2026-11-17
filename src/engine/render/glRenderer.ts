// The ONE shared WebGL2 renderer. Runs unchanged in a main-thread <canvas>
// context (preview) and a worker OffscreenCanvas context (export), so it never
// touches document/window and takes the GL context from the caller. Given a
// RenderFrame (pure, from resolve.ts) and a TextureSource, it draws pixel-
// identical output in both places. This file is the sole engine exception that
// touches GL; all transform math lives in the pure, unit-tested mat.ts.

import type { ParsedCube } from '../effects/cube'
import { getLut } from '../effects/lutBank'
import { lutInfo, lutTexture } from '../effects/lutShader'
import { CLARITY_GRAIN_GLSL, LOOK_COMMON_GLSL, PASS_FLOOR } from '../effects/lookMath'
import { rgbSplitOffsets } from '../effects/gym'
import { cinematicBarsKeepGlsl, getEffect, stackSignature } from '../effects/registry'
import { blurPlan } from './blurPlan'
import { computeQuad, cropUV, edgeU, quadScale } from './mat'
import { deriveMotionBlur, quadCentre, quadRadius } from './motionBlur'
import type { RenderFrame, RenderLayer, RenderOp, ResolvedEffect, TextureSource, TransitionKind } from './types'

/** One layer shape a sequence will draw: its effects (types and order matter) and whether it is masked. */
export interface LayerShape {
  effects: readonly ResolvedEffect[]
  mask: boolean
}

export interface Renderer {
  render(frame: RenderFrame, tex: TextureSource): void
  /**
   * Start compiling the programs these layers will need, WITHOUT waiting for
   * them. See warm() in createRenderer for why.
   */
  warm(shapes: readonly LayerShape[]): void
  /**
   * Free the textures kept for stills and titles. Their keys are the pictures
   * themselves, so an edit tab that has gone to sleep would otherwise keep up to
   * STABLE_TEX_CAP of its title canvases and stills alive, here and on the GPU,
   * until the next edit happened to push them out. Everything rebuilds on the
   * next frame that draws it.
   */
  releaseSources?(): void
  dispose(): void
}

// Blur radius is bounded so a wild keyframe can't request thousands of taps.
const MAX_BLUR_PX = 64

/**
 * Rasters that get the output dither (below): HD and up, exactly the gate
 * `isHdRaster` in export/messages.ts draws, which dither.test.ts pins so the two
 * cannot drift. Sub-HD stays on the untouched legacy path for the same reason
 * `mipmapSources` does, so the golden 640x360 export keeps its exact bytes.
 *
 * The gate is read from the FRAME rather than taken as a RendererOptions flag,
 * because the preview caches one renderer per canvas across sequence-format
 * changes; a flag fixed at construction would go stale the moment he switches a
 * project from 640x360 to 1080x1920, and preview would stop matching export.
 */
export function ditherRaster(width: number, height: number): boolean {
  return height >= 720 || width >= 1280
}

/**
 * The on-screen scale above which a layer takes the ENLARGE filter (Lanczos-3).
 *
 * It is 1.0 plus a hair. At exactly 1.0 the destination pixels land on the
 * source texel centres, where every resampler returns the same texel and there
 * is nothing to recover, so the identity case stays on the byte-stable LINEAR
 * path. The hair keeps a keyframed zoom that hovers around 1.0 (and float noise
 * in the quad arithmetic) from flickering between the two, which costs nothing
 * to allow because the filters are indistinguishable down there anyway.
 */
export const ENLARGE_MIN_SCALE = 1.001

/** The mirror of ENLARGE_MIN_SCALE: below this the layer takes the SHRINK filter. */
export const SHRINK_MAX_SCALE = 0.999

/** Which resampler a layer's source fetch uses. 'linear' is the legacy hardware path. */
export type LayerFilter = 'linear' | 'enlarge' | 'shrink'

const LAYER_FILTERS: readonly LayerFilter[] = ['linear', 'enlarge', 'shrink']

/**
 * Which filter does this layer take? Two gates, and both must pass for anything
 * but 'linear'.
 *
 *   NOT 1:1     the layer covers more destination pixels than it has source
 *               texels ('enlarge') or fewer ('shrink'). At 1:1 there is nothing
 *               a better resampler can recover, and staying on LINEAR there is
 *               what keeps an unscaled export byte-identical to the one before
 *               this existed.
 *
 *   HD AND UP   the same fence `ditherRaster` draws, and deliberately the SAME
 *               FUNCTION rather than a second copy of one rule: the golden
 *               640x360 export must keep its exact legacy bytes, so every
 *               quality behaviour in this file hangs off one gate.
 *
 * Read from the FRAME on every draw for the same reason the dither is: the
 * preview keeps one renderer per canvas across sequence-format changes, and a
 * flag fixed at construction would go stale the moment he switches a project
 * from 640x360 to 1080x1920.
 */
export function layerFilter(scale: number, frameW: number, frameH: number): LayerFilter {
  if (!ditherRaster(frameW, frameH)) return 'linear'
  if (scale > ENLARGE_MIN_SCALE) return 'enlarge'
  if (scale > 0 && scale < SHRINK_MAX_SCALE) return 'shrink'
  return 'linear'
}

/**
 * The resolver frame index for this frame. Every op in a frame carries the same
 * one (resolve.ts derives it from t and fps once), so the first op answers for
 * all of them. It seeds the dither, which is why it has to come from the frame
 * and not from a counter: a re-render of the same timecode must produce the same
 * noise, or preview and export would disagree and a paused scrub would crawl.
 */
export function frameSeedOf(ops: readonly RenderOp[]): number {
  const op = ops[0]
  if (!op) return 0
  if (op.type === 'layer') return op.layer.frameSeed
  if (op.type === 'transition') return op.from.frameSeed
  return op.frameSeed
}

/**
 * Where a transition may sit when one of its sides has NO PICTURE AT ALL.
 *
 * ⛔ A MISSING SIDE IS NOT A TRANSPARENT SIDE, and the combine shader cannot
 * tell them apart. Both sides are premultiplied, so a cross dissolve weights
 * `mix(from, to, p)`: against a side that is genuinely see-through (a scaled PIP
 * over a background) that is right and lets the lower tracks through. Against a
 * side with no texture it means the picture we DO have is scaled by (1-p), which
 * on the frame reads as a fade to BLACK.
 *
 * That is not theoretical. `preview.ts` guards both sides of a live pair
 * transition: a side that cannot prove it is showing its own frame is served its
 * last confident frame instead. A side that has never had one yet has nothing to
 * hold, so it resolves to null, and on 2026-08-12 his ship gate caught exactly
 * that: rgb(0,29,0) decaying to (0,11,0) across a dissolve whose incoming clip
 * was still cold. It reproduced under load and not on a quiet machine, so the
 * hole is real and only its timing is luck.
 *
 * So the rule is the same one the held frames already state, carried to the case
 * where there is nothing held: **a transition never weights toward a side that
 * has no picture.** It waits at the last point it can honestly draw and moves on
 * the moment the picture arrives, which is a fraction of a second later and
 * invisible next to a black flash.
 *
 * Kind-agnostic on purpose. A dip whose incoming side is cold holds before the
 * dip rather than dipping into a hole it cannot come out of, and a wipe holds
 * its edge, with no per-kind rule to keep in step.
 *
 * It cannot mask a broken transition: the same spec asserts that at least one
 * frame carries BOTH clips, so a side that never arrives still fails, on the
 * assertion that means it.
 *
 * ⛔ `isPair` IS NOT OPTIONAL, and the gate is why it exists. The first cut of
 * this applied to every transition, and `a lone Dip to White dips through WHITE,
 * not through black` went red. **A lone edge has no second clip on purpose**:
 * `from` and `to` are the same clip, one side is a stand-in, and its empty side
 * is what the dip solid is weighted against, not a picture we failed to prove.
 * Forcing progress to an end there deletes the dip.
 *
 * That boundary is not a new one. `preview.ts` builds `transitionSides` for PAIR
 * transitions only and skips lone edges and whiteFlash stand-ins, so a guarded
 * null can only ever happen on a pair. **This is the same line drawn in the same
 * place**, and drawing it anywhere else breaks a transition that works.
 */
export function progressWithSides(
  progress: number,
  hasFrom: boolean,
  hasTo: boolean,
  isPair: boolean,
): number {
  const p = progress < 0 ? 0 : progress > 1 ? 1 : progress
  // A lone edge or a stand-in: an empty side is the design, not a missing frame.
  if (!isPair) return p
  // Nothing either way: no picture to protect, so leave the frame as resolved.
  if (hasFrom === hasTo) return p
  return hasFrom ? 0 : 1
}

// --- Shaders ---------------------------------------------------------------

// OUTPUT DITHER. The whole composite runs at 8 bits, so every value the shaders
// INVENT rather than inherit (an opacity fade, a cross dissolve, a blur, a glow,
// a dip to black) is a smooth ramp getting rounded to 8 bits with nothing to
// break up the contour, which is exactly how banding is made. This is loss the
// app introduces, not loss that came in with his footage, and no encoder setting
// can put it back. A triangular-PDF dither added to the value that is ABOUT to
// be rounded turns the contour into noise the eye reads as the ramp it was.
//
// MEASURED on his RTX 4060 with _verify/quality.mjs, the faded row (the same
// dark ramp put through a 0.42 opacity fade, which is the app inventing values):
// worst flat run 202 px to 110 px, and the MEAN worst run per row 202.0 px to
// 73.2 px, against a floor of 68 px which is the source ramp's own banding. So
// the average row now bands within 5 px of the source it came from, where before
// it banded three times as wide. The 1:1 rows do not move and cannot: they are
// already on codes. Encoded cost, same GPU, through the exact ffmpeg call
// electron/exportArgs.ts builds (x264 veryslow, crf 14, 1080x1920, 30 frames):
// his real operation, 1920x1080 cover-magnified with a dip to black, went
// 718230 to 716983 bytes, which is 0.17% SMALLER, since the contours the dither
// breaks up were costing more to describe than the noise costs. A synthetic
// all-gradient clip, the worst case a dither can have, went 19176 to 192696
// bytes: ten times, but of almost nothing, and about 1.4 Mbit/s at this raster.
//
// Half a code, and ONLY on channels that are not already sitting on one.
//
// That second half is not a nicety, it is measured. Amplitude alone was not
// enough: on an RTX 4060 a plain plus/minus-half-a-code dither took the harness's
// 1:1 geometry control from 100.000% bit-identical to 99.922%, because the GPU's
// float-to-unorm8 conversion does not round a value float32 cannot hold exactly
// the way the arithmetic says it should. Trimming the amplitude to 0.49 only got
// 99.948% back and cost banding (worst flat run 110 px to 117 px), so the
// amplitude stayed and ditherPm() skips on-code channels instead. That restores
// 100.000% / Infinity dB on the control while keeping the whole banding win.
//
// Widening every intermediate framebuffer to RGBA16F would fix the intermediate
// roundings too, but it costs real preview time; this costs two hashes on the one
// pass that writes the frame he actually keeps.
//
// Deterministic by construction: a pure function of gl_FragCoord and uSeed (the
// resolver frame index), so preview and export generate identical noise, which
// is the invariant the shared renderer exists to protect.
//
// ⛔ THE DITHER WENT DEAD ON 2026-09-17 AND NOTHING NOTICED FOR TWO WEEKS. The
// linear light change made every frame composite into an 8 bit sRGB accumulator
// first, and only the blit out of it reaches the canvas. Every fade and blur
// was rounded to a code IN that accumulator, undithered, so by the time the one
// dithered pass ran there was nothing between codes left to dither: it was
// handed values already on a code and, rightly, left them alone. MEASURED in
// the real app on his own footage, 2026-09-30: a 0.42 fade came out 94.8% equal
// to the undithered sum, with flat runs exactly as much wider as the fade
// squeezes the codes (94.6 to 138.8 px), and his mc night export showed bare
// one-code contour rings across the blurred backdrop sky (a flat run of 575 px
// in a 1080 px row). So the EXPORT now composites in 16 bit (see
// RendererOptions.highPrecision), where a fade really does land between codes,
// and the final blit has something to dither again (BLIT_DEEP_FS, below). The
// preview keeps the 8 bit buffers and the blit it was tuned on.

// THE WHOLE COMPOSITE RUNS IN LINEAR LIGHT, since 2026-09-17.
//
// Every source texture and every framebuffer is SRGB8_ALPHA8: the GPU decodes
// on every sample and encodes on every write, so filtering, blending, opacity,
// fades, dissolves, blurs and glows all happen on light, and the 8 bit storage
// stays perceptual so nothing bands. The one place values are encoded by hand
// is the final blit to the canvas (the canvas cannot be sRGB), which is also
// the one place the dither belongs, on the number the canvas is about to round.
//
// The pointwise effects (exposure, curves, saturation, the grades he has
// tuned on his own projects) still see ENCODED values: the layer shader
// encodes what it sampled before the stack and decodes after it, so every look
// he saved renders as it did. Blend modes are wrapped the same way, because
// overlay and soft light are defined on encoded values. Blur, glow, sharpen
// and the motion smear run on light, which is what they always should have.
const SRGB_GLSL = `
vec3 srgbToLinear(vec3 c) {
  vec3 lo = c / 12.92;
  vec3 hi = pow((c + 0.055) / 1.055, vec3(2.4));
  return mix(lo, hi, step(vec3(0.04045), c));
}
vec3 linearToSrgb(vec3 c) {
  vec3 lo = c * 12.92;
  vec3 hi = 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055;
  return mix(lo, hi, step(vec3(0.0031308), c));
}
/** Premultiplied linear light to premultiplied encoded, for the canvas write. */
vec4 encodePm(vec4 s) {
  return s.a > 0.0 ? vec4(linearToSrgb(clamp(s.rgb / s.a, 0.0, 1.0)) * s.a, s.a) : vec4(0.0);
}
`

const DITHER_GLSL = `
float ditherTpdf(vec2 p, float seed) {
  vec2 q = p + fract(seed * 0.0173) * 131.0;
  float r1 = fract(sin(dot(q, vec2(12.9898, 78.233))) * 43758.5453);
  float r2 = fract(sin(dot(q, vec2(63.7264, 10.873))) * 24634.6345);
  return (r1 - r2) * (0.5 / 255.0);
}

// Dither a PREMULTIPLIED rgb. Clamped back into [0, a] so anything that samples
// this later still sees a valid premultiplied pixel. \`on\` is 0 on every pass
// that writes an intermediate FBO, and the early return makes those passes the
// byte-for-byte copy they were before.
//
// ON-CODE PIXELS ARE LEFT ALONE, which is the whole reason this is safe. A
// channel already sitting on an 8-bit code is a value the pipeline carried
// through EXACTLY, and noise there can only take back something it got right;
// it is also, by definition, not banding, since banding is what happens to the
// values BETWEEN codes. The tolerance is a 4096th of a code, far above the
// float32 error in n/255*255 (about a 65000th) and far below any invented ramp.
vec3 ditherPm(vec3 pm, float a, float on, vec2 p, float seed) {
  if (on == 0.0) return pm;
  vec3 code = pm * 255.0;
  vec3 offCode = step(vec3(1.0 / 4096.0), abs(code - floor(code + 0.5)));
  return clamp(pm + ditherTpdf(p, seed) * offCode, vec3(0.0), vec3(a));
}
`

// LANCZOS RESIZE, for layers drawn at any scale other than 1:1.
//
// Two programs, picked per draw by layerFilter(): ENLARGE for a layer drawn
// larger than its source, SHRINK for one drawn smaller. At 1:1 neither is
// compiled in and the plain LINEAR fetch stays, which is what keeps the identity
// case byte-stable.
//
// WHY THE OLD FILTERS LOST PICTURE. Magnified layers went through plain bilinear
// (two taps per axis, the softest resampler there is) and then through a clamped
// Catmull-Rom; minified ones went through the trilinear mip chain. His most
// common operation is cutting a vertical short from 1920x1080 footage, which
// enlarges the source about 1.78x to fill a 1080x1920 frame, and a 9:16 clip also
// fills the taller Phone frame (1080x2112) at 1.1x. The softening happened BEFORE
// the encoder ever saw a pixel, so no encoder setting could put it back.
//
// MEASURED on his RTX 4060 with _verify/quality-phone.mjs on the natural scene
// (PSNR against a true reference rendered straight at the target size):
//
//   1080 footage enlarged 1.1x   bilinear 36.78   Catmull-Rom (old) 39.79   CPU lanczos-3 46.98
//   4K footage shrunk 0.55x      trilinear mips (old) 33.32   plain bilinear 47.31   CPU lanczos-3 58.49
//
// The shrink row is the bigger finding: the trilinear mip chain was WORSE than
// plain bilinear, so a 4K clip came out softer than a 1080 clip.
//
// NOW, same script, same scene, same machine:
//
//   1080 footage enlarged 1.1x   Lanczos-3 enlarge 46.12   (CPU lanczos-3 46.98, 0.9 dB apart)
//   4K footage shrunk 0.55x      Lanczos-3 shrink  52.06   (plain bilinear 47.31, CPU lanczos-3 58.49)
//
// and _verify/quality.mjs at the 1.78x cover (1920x1080 into 1080x1920) against
// its lanczos-3 reference: 18.20 dB before, 31.57 dB now, local contrast kept
// 89.7 % before, 96.9 % now.
//
// WHY THE 4K ROW IS STILL 6.4 DB BEHIND THE CPU REFERENCE, and why that is not
// the filter. Scoring the app against the CPU lanczos-3 output itself (not the
// truth) showed the error sits almost entirely in the first and last ROW of the
// frame (rms 17.9 and 11.2 codes there, 0.3 to 0.5 everywhere else): those two
// rows come out about 10 % darker in encoded value than the picture beside them.
// The old trilinear path does exactly the same (226 against 250 on the same
// pixel), a flat source does not show it, and it does not depend on the crop
// window, so it is a property of how the frame's edge rows are drawn that
// predates this filter and was not chased further here. Scored over rows 1 to
// H-2 only, the same 4K natural row reads 55.28 dB against the CPU's 58.49. Of
// the 3.2 dB left, switching the output dither off and using the exact sRGB
// curve instead of the square root together give 57.47 dB, so the dither and
// the cheap curve account for about 2.2 dB, and 8-bit rounding in the rest.
//
// COST, _verify/resize-cost.mjs, one 1080x2112 frame, best of 15 x 60 renders.
// The laptop GPU drifts between power states (the 1:1 control reads 0.09 to
// 0.16 ms), so read each column against its own control:
//
//                                   before     now (fast state)   now (slow state)
//   4K 2160x3840 shrunk 0.55x       0.27 ms    1.7 to 2.0 ms      3.3 to 3.9 ms
//   1080x1920 enlarged 1.1x         0.45 ms    0.5 ms             0.6 ms
//   1920x1080 cover 1.78x           0.46 ms    0.5 ms             0.6 ms
//   3840x2160 landscape shrunk      0.19 ms    0.8 to 1.0 ms      1.0 to 1.3 ms
//   1:1 control                     0.16 ms    0.09 ms            0.12 ms (the same program as before)
//
// The 4K shrink is the expensive one: about 120 taps a pixel, each taking a
// square root (the square roots are what the shader waits on), in one pass.
// Layers are drawn into the sequence-sized accumulator in the preview as well as
// in the export, and only the final blit scales down to the panel, so the
// numbers above are what the preview pays too, not a fraction of them. A
// Lanczos-2 or 2.5 kernel is much cheaper (1.0 and 1.4 ms) but scored 47.98 and
// 49.73 dB, next to plain bilinear's 47.31, so it was rejected. A two-pass
// separable version through a scratch target would cut it to about 24 taps, but
// only holds for an axis-aligned layer and would need a scratch target inside
// the effect pipeline; it was not built because the one-pass cost is inside the
// 4 ms target on a fast and a slow GPU state. It is the next step if several
// 4K layers ever have to play at once.
//
// BOTH FILTERS RUN ON THE ENCODED PICTURE, NOT ON LIGHT. The sRGB texture
// decodes to linear light on every fetch, and filtering that light was the
// first version here: it scored 41.4 dB (enlarge) and 40.4 dB (shrink) because
// the reference, like every scaler an editor is compared with, filters the
// encoded numbers. Taking the square root of each tap (the cheap stand-in for
// the sRGB curve, 0.3 to 0.4 dB behind the exact curve and about 25 % faster)
// and squaring the result gives 46.2 and 52.1. Compositing, blending and the
// effect stack still work in light exactly as before; only this one fetch
// differs, and the result handed on is linear light again.
//
// ENLARGE is Lanczos-3: a windowed sinc over a 6x6 neighbourhood, texelFetch at
// level 0. Weights are normalised, so a flat area stays flat. A windowed sinc
// rings on a hard edge, and a ring around every caption border would be a new
// defect, so the result is clamped to the range of the four texels plain
// bilinear would have read (the centre 2x2), as the Catmull-Rom was. Measured on
// the natural scene, clamp strength 1.0 (full) 46.16 dB, 0.6 46.23, 0.0 (none)
// 45.82, and on the worst-case pattern 19.75, 19.81, 19.88: the blend is worth
// 0.1 dB either way, so full strength stays, which keeps "no halo by
// construction" true and _verify/magnify-halo.mjs unchanged (its numbers are
// identical to the Catmull-Rom's).
//
// SHRINK is a Lanczos whose support WIDENS by the footprint: a layer drawn at
// 0.55x reads source texels that are 1.82 apart per destination pixel, so the
// kernel is stretched by that much and every source texel inside it contributes,
// which is what removes the aliasing a mip lookup or a 2-tap filter leaves. The
// footprint comes from the screen-space derivative of the texel position, so it
// is right for a rotated layer too (one isotropic number, the larger axis). To
// bound the tap count, the filter reads the mip level that leaves a remaining
// footprint between 1 and 2 texels per pixel, so it never needs more than about
// 12x12 taps whatever the shrink (shrinkPlan() mirrors that arithmetic for the
// tests). Reading the mip level nearest the footprint (a coarser level and fewer
// taps) was tried and lost 11 dB on the 4K row, because the box filter that
// builds the chain is the very softness this replaces, so the level is the one
// that leaves 1 to 2.
//
// Shrink clamps its result to the range of the taps it read, so a hard edge (a
// caption, screen-recording text) cannot ring past what the picture holds.
// Measured against no clamp: natural 4K row 52.06 against 52.12 dB, worst-case
// 4K row 26.78 either way, about 0.15 ms dearer. The 0.06 dB is the price of
// "no halo by construction", as it is for enlarge.
//
// ALPHA. Both filters weight each tap's colour by its alpha and divide by the
// filtered alpha at the end (premultiplied filtering), so a see-through texel,
// whose stored colour is meaningless, cannot bleed a dark fringe into a caption
// or title edge. For an opaque source (alpha 1 everywhere) it is the same
// arithmetic as before. The straight-alpha fetch the old paths did is gone from
// the resize variants only; the linear variant is untouched.
//
// WHY THE SEQUENCE SCALE IS THE RIGHT GATE. Layers draw into FBOs the size of the
// SEQUENCE raster, in preview and export alike; only the last blit scales to the
// panel. So the scale layerFilter() reads is the scale the layer is really drawn
// at, and a small preview panel does not turn an enlarged layer into a minified
// one at this stage (the blit's own downscale is a separate pass).
//
// THE 1.0X CONTROL OF quality.mjs PRINTS FAIL (99.283 % identical, 69.58 dB) AND
// DID BEFORE THIS CHANGE: the same figures came from the tree before the resize
// filters. Its renderer has no 16-bit composite and no export path, so one code
// in a few thousand pixels differs. resize-gates.mjs checks the same thing
// against the pipeline's own 1:1 output: 14864 pixels differ by one code, before
// and after, and the 'linear' program text is byte-identical to the old one.
//
// Taps are texelFetch, not texture(): they have to be the raw texels, not what
// the LINEAR filter or the mip chain would hand back.
//
// Taps are clamped into the layer's own CROP window rather than into the whole
// texture, so a cropped clip cannot pull the pixels the crop removed back in
// along its border. On a mip level above 0 the window shrinks inward to the
// whole texels that lie inside the crop, because a coarser texel that straddles
// the crop edge already averaged in pixels the crop removed.
const LANCZOS_COMMON_GLSL = `
const float OLP_PI = 3.14159265358979;
// Lobes of the windowed sinc. Three is the classic sharp-but-clean choice.
const float OLP_LOBES = 3.0;
// 1 = clamp the result to the local range (no halo at all); 0 = leave the ring.
const float OLP_RING_BLEND = 1.0;

float olpLanczos(float x, float a) {
  x = abs(x);
  if (x >= a) return 0.0;
  if (x < 1e-4) return 1.0;
  float px = OLP_PI * x;
  return a * sin(px) * sin(px / a) / (px * px);
}

// A tap, as ENCODED values. The sRGB texture decodes to light on every fetch;
// the resample runs on the encoded picture instead (a square root as the cheap
// stand-in for the sRGB curve) and olpDecode puts light back. See the note above.
vec4 olpFetch(sampler2D tex, vec2 p, int lvl) {
  vec4 s = texelFetch(tex, ivec2(p), lvl);
  return vec4(sqrt(s.rgb) * s.a, s.a);
}
vec4 olpDecode(vec4 e) {
  float a = clamp(e.a, 0.0, 1.0);
  vec3 c = clamp(e.rgb / max(e.a, 1e-4), 0.0, 1.0);
  return vec4(c * c, a);
}

// The window of texels this layer may read at a given mip level.
void olpWindow(vec4 rect, vec2 size, int lvl, out vec2 lo, out vec2 hi) {
  vec2 outerLo = clamp(floor(rect.xy * size), vec2(0.0), size - 1.0);
  vec2 outerHi = clamp(ceil(rect.zw * size) - 1.0, outerLo, size - 1.0);
  lo = outerLo;
  hi = outerHi;
  if (lvl > 0) {
    vec2 innerLo = clamp(ceil(rect.xy * size), vec2(0.0), size - 1.0);
    vec2 innerHi = clamp(floor(rect.zw * size) - 1.0, vec2(0.0), size - 1.0);
    if (innerHi.x >= innerLo.x) { lo.x = innerLo.x; hi.x = innerHi.x; }
    if (innerHi.y >= innerLo.y) { lo.y = innerLo.y; hi.y = innerHi.y; }
  }
}
`

const ENLARGE_GLSL = `
vec4 olpEnlarge(sampler2D tex, vec2 uv, vec4 rect) {
  vec2 size = vec2(textureSize(tex, 0));
  vec2 lo, hi;
  olpWindow(rect, size, 0, lo, hi);

  // Texel i is centred at i + 0.5, so the sample sits at uv*size - 0.5 in index
  // space. Get this half-pixel wrong and the filter is measuring the mistake.
  vec2 pos = uv * size - 0.5;
  vec2 base = floor(pos);
  vec2 f = pos - base;

  // Taps at offsets -2..3 around base, i.e. distances f+2, f+1, f, f-1, f-2, f-3.
  float wx[6];
  float wy[6];
  float sx = 0.0;
  float sy = 0.0;
  for (int k = 0; k < 6; k++) {
    float d = float(k) - 2.0;
    wx[k] = olpLanczos(f.x - d, OLP_LOBES);
    wy[k] = olpLanczos(f.y - d, OLP_LOBES);
    sx += wx[k];
    sy += wy[k];
  }

  // The bounds start inverted and the four centre taps always replace them,
  // because an 8-bit texture's samples are in [0, 1] by definition.
  vec4 acc = vec4(0.0);
  vec4 lom = vec4(1.0);
  vec4 him = vec4(0.0);
  for (int j = 0; j < 6; j++) {
    vec4 row = vec4(0.0);
    for (int i = 0; i < 6; i++) {
      vec2 p = clamp(base + vec2(float(i) - 2.0, float(j) - 2.0), lo, hi);
      vec4 s = olpFetch(tex, p, 0);
      row += s * wx[i];
      // The centre 2x2 is exactly the footprint plain bilinear reads.
      if (i > 1 && i < 4 && j > 1 && j < 4) {
        lom = min(lom, s);
        him = max(him, s);
      }
    }
    acc += row * wy[j];
  }
  acc /= (sx * sy);
  return olpDecode(mix(acc, clamp(acc, lom, him), OLP_RING_BLEND));
}
`

// Texels of level 0 per destination pixel, from the derivative of the texel
// position. It must be read in uniform control flow, so main() calls it first.
const FOOTPRINT_GLSL = `
float olpFootprint(sampler2D tex, vec2 uv) {
  vec2 p = uv * vec2(textureSize(tex, 0));
  return max(length(dFdx(p)), length(dFdy(p)));
}
`

/** Lobes of the SHRINK kernel. The shader constant is built from this. */
export const SHRINK_LOBES = 3
/** Tap cap per axis of the shrink kernel (the GLSL array size). */
export const SHRINK_MAX_TAPS = 26
/**
 * The widest kernel stretch a level may be left with. Mip levels keep it under
 * 2; it only grows past that on a texture that has no mip chain.
 */
export const SHRINK_MAX_STRETCH = 4

/**
 * What the shrink shader decides for one pixel, as plain arithmetic: the mip
 * level it reads, the kernel stretch left on that level, and the taps per axis.
 * This is a MIRROR of the first lines of olpShrink, kept here so a GPU-free test
 * can pin the formulas; the lobes, tap cap and stretch cap are the very constants
 * the shader text is built from, so those cannot drift.
 *
 * @param foot  texels of level 0 per destination pixel
 * @param top   the highest mip level the texture has (0 when it has no chain)
 */
export function shrinkPlan(foot: number, top: number): { level: number; stretch: number; taps: number } {
  const level = Math.min(Math.max(Math.floor(Math.log2(Math.max(foot, 1))), 0), top)
  const stretch = Math.min(Math.max(foot / 2 ** level, 1), SHRINK_MAX_STRETCH)
  const taps = Math.min(Math.floor(2 * SHRINK_LOBES * stretch) + 1, SHRINK_MAX_TAPS)
  return { level, stretch, taps }
}

const SHRINK_GLSL = `
const float OLP_MAX_STRETCH = ${SHRINK_MAX_STRETCH.toFixed(1)};
const int OLP_MAX_TAPS = ${SHRINK_MAX_TAPS};
const float OLP_SHRINK_LOBES = ${SHRINK_LOBES.toFixed(1)};
const float OLP_SHRINK_RING = 1.0;

vec4 olpShrink(sampler2D tex, vec2 uv, vec4 rect, float foot) {
  vec2 size0 = vec2(textureSize(tex, 0));
  int top = OLP_MIPS == 1 ? int(floor(log2(min(size0.x, size0.y)))) : 0;
  int lvl = clamp(int(floor(log2(max(foot, 1.0)))), 0, top);
  vec2 size = vec2(textureSize(tex, lvl));
  float r = min(max(foot / exp2(float(lvl)), 1.0), OLP_MAX_STRETCH);

  vec2 lo, hi;
  olpWindow(rect, size, lvl, lo, hi);

  vec2 pos = uv * size - 0.5;
  vec2 first = ceil(pos - OLP_SHRINK_LOBES * r);
  int n = min(int(floor(2.0 * OLP_SHRINK_LOBES * r)) + 1, OLP_MAX_TAPS);

  float wx[OLP_MAX_TAPS];
  for (int i = 0; i < OLP_MAX_TAPS; i++) {
    if (i >= n) break;
    wx[i] = olpLanczos((first.x + float(i) - pos.x) / r, OLP_SHRINK_LOBES);
  }

  vec4 acc = vec4(0.0);
  vec4 lom = vec4(1.0);
  vec4 him = vec4(0.0);
  float wsum = 0.0;
  for (int j = 0; j < OLP_MAX_TAPS; j++) {
    if (j >= n) break;
    float dy = first.y + float(j) - pos.y;
    float wyj = olpLanczos(dy / r, OLP_SHRINK_LOBES);
    vec4 row = vec4(0.0);
    float rsum = 0.0;
    for (int i = 0; i < OLP_MAX_TAPS; i++) {
      if (i >= n) break;
      vec2 p = clamp(vec2(first.x + float(i), first.y + float(j)), lo, hi);
      vec4 s = olpFetch(tex, p, lvl);
      lom = min(lom, s);
      him = max(him, s);
      row += s * wx[i];
      rsum += wx[i];
    }
    acc += row * wyj;
    wsum += rsum * wyj;
  }
  acc /= wsum;
  return olpDecode(mix(acc, clamp(acc, lom, him), OLP_SHRINK_RING));
}
`

// Positions arrive already in seq-space px; the vertex shader projects them to
// clip space with origin top-left, y DOWN, matching the 2D-canvas convention.
const LAYER_VS = `#version 300 es
precision highp float;
in vec2 aPos;   // seq-space pixels
in vec2 aUV;
uniform vec2 uFrame; // frame width,height in px
out vec2 vUV;
// The same position in SEQ PX, so the fragment stage can clip to a rectangle
// given in sequence coordinates. gl_FragCoord would be in TARGET px, which is
// the canvas on the preview and the export size in the worker, so a box
// expressed against it would land in a different place on each.
out vec2 vSeqPos;
void main() {
  vec2 clip = vec2(aPos.x / uFrame.x * 2.0 - 1.0, 1.0 - aPos.y / uFrame.y * 2.0);
  gl_Position = vec4(clip, 0.0, 1.0);
  vUV = aUV;
  vSeqPos = aPos;
}`

/** Uniform name for one param of the effect sitting at stack index `i`. */
const uniformName = (i: number, key: string): string => `u_fx${i}_${key}`

/** The GLSL a layer variant carries for its resampler, or nothing for 'linear'. */
function resampleGlsl(filter: LayerFilter, mips: boolean): string {
  if (filter === 'linear') return ''
  const common = `const int OLP_MIPS = ${mips ? 1 : 0};\n${LANCZOS_COMMON_GLSL}`
  return filter === 'enlarge'
    ? `${common}${ENLARGE_GLSL}`
    : `${common}${FOOTPRINT_GLSL}${SHRINK_GLSL}`
}

/** The one source fetch of the layer shader, per filter. */
function sourceFetch(filter: LayerFilter): string {
  if (filter === 'enlarge') return 'olpEnlarge(uTex, vUV, uUVRect)'
  if (filter === 'shrink') return 'olpShrink(uTex, vUV, uUVRect, olpFoot)'
  return 'texture(uTex, vUV)'
}

/**
 * Build the per-layer fragment shader for one POINTWISE effect stack. Each
 * effect's GLSL body is concatenated in stack order inside its own block scope,
 * so two instances of the same effect cannot collide on a local name; their
 * uniforms are indexed, so they cannot collide either.
 *
 * An empty stack yields the identity shader, which is exactly what the old
 * monolithic LAYER_FS computed when every filter sat at 0. Output is
 * PREMULTIPLIED alpha so the alpha-OVER blend (ONE, ONE_MINUS_SRC_ALPHA)
 * composites correctly.
 *
 * `filter` swaps the ONE source fetch for a Lanczos resample (see the block
 * above LANCZOS_COMMON_GLSL) and is compiled as its own variant, so a layer at
 * 1:1 never carries the taps in its program at all, not even behind a branch.
 * `mips` says the source textures have a full mip chain, which the shrink
 * filter reads coarser levels of.
 */
export function buildLayerFs(
  pointwise: readonly ResolvedEffect[],
  withMask: boolean,
  filter: LayerFilter,
  mips: boolean,
): string {
  const decls: string[] = []
  const bodies: string[] = []
  // Global scope functions some bodies call (the looks' shared helpers and their
  // curves). Each distinct text once, in first-use order. A stack with none adds
  // nothing at all, so every existing program's text is exactly what it was.
  const helpers: string[] = []
  pointwise.forEach((fx, i) => {
    const def = getEffect(fx.type)
    if (!def?.glsl) return
    for (const h of def.glslHelpers ?? []) if (!helpers.includes(h)) helpers.push(h)
    for (const param of def.params) decls.push(`uniform float ${uniformName(i, param.key)};`)
    // A LUT effect also reads a colour table: its own 3D sampler (a 1D table is
    // folded into one, effects/lutShader.ts), the table's kind and size, and the
    // input range it maps onto the table. `highp` is spelled out because a
    // sampler's default precision in a fragment shader is lowp.
    if (def.lut) {
      decls.push(
        `uniform highp sampler3D ${uniformName(i, 'lut')};`,
        `uniform vec2 ${uniformName(i, 'lutInfo')};`,
        `uniform vec3 ${uniformName(i, 'lutMin')};`,
        `uniform vec3 ${uniformName(i, 'lutMax')};`,
      )
    }
    bodies.push(`  { // ${def.type}\n${def.glsl((key) => uniformName(i, key))}\n  }`)
  })
  // Shape mask (source-UV space) modulates alpha before the effect chain, so
  // keys/grades see the masked layer. Compiled in only when the layer HAS a
  // mask. Unmasked layers keep the identity shader.
  const maskDecls = withMask
    ? `uniform vec2 uMaskCenter;
uniform vec2 uMaskRadius;
uniform float uMaskFeather;
uniform int uMaskKind;   // 0 = rect, 1 = ellipse
uniform float uMaskInvert;`
    : ''
  const maskBody = withMask
    ? `  { // shape mask
    float mkCov;
    if (uMaskKind == 0) {
      vec2 mkD = abs(vUV - uMaskCenter) - uMaskRadius;
      float mkOut = length(max(mkD, vec2(0.0))) + min(max(mkD.x, mkD.y), 0.0);
      mkCov = 1.0 - smoothstep(0.0, max(uMaskFeather, 1e-4), mkOut);
    } else {
      vec2 mkN = (vUV - uMaskCenter) / max(uMaskRadius, vec2(1e-4));
      float mkF = max(uMaskFeather, 1e-4) / max(min(uMaskRadius.x, uMaskRadius.y), 1e-4);
      mkCov = 1.0 - smoothstep(1.0 - mkF * 0.5, 1.0 + mkF * 0.5, length(mkN));
    }
    a *= mix(mkCov, 1.0 - mkCov, uMaskInvert);
  }`
    : ''
  return `#version 300 es
precision highp float;
in vec2 vUV;
in vec2 vSeqPos;
uniform sampler2D uTex;
uniform float uOpacity;
uniform vec4 uUVRect; // u0,v0,u1,v1 (reject samples outside the crop window)
// x,y,w,h in seq px of the inner content box, or w<=0 for "the whole frame".
// A layer laid out inside a smaller box must not draw outside it: a keyframed
// zoom past 1 would otherwise spill the picture into the bands and the nested
// ratio would look like a bug rather than a frame.
uniform vec4 uContentBox;
uniform vec2 uFrame;  // frame width,height in px (shared with the VS)
uniform float uSeed;  // resolver frame index: animates stochastic effects (grain)
uniform float uDither; // 1 only when this draw writes the frame's final 8-bit target
${maskDecls}
${decls.join('\n')}
${DITHER_GLSL}
${SRGB_GLSL}
${resampleGlsl(filter, mips)}${helpers.length > 0 ? `\n${helpers.join('\n')}` : ''}
out vec4 outColor;
void main() {
${filter === 'shrink' ? '  float olpFoot = olpFootprint(uTex, vUV);\n' : ''}  if (vUV.x < uUVRect.x || vUV.x > uUVRect.z || vUV.y < uUVRect.y || vUV.y > uUVRect.w) {
    outColor = vec4(0.0);
    return;
  }
  // Uniform branch, so it costs nothing on any real GPU when the box is off.
  if (uContentBox.z > 0.0 &&
      (vSeqPos.x < uContentBox.x || vSeqPos.x > uContentBox.x + uContentBox.z ||
       vSeqPos.y < uContentBox.y || vSeqPos.y > uContentBox.y + uContentBox.w)) {
    outColor = vec4(0.0);
    return;
  }
  vec4 src = ${sourceFetch(filter)};
  // The sample is LINEAR light (sRGB texture, decoded and filtered by the
  // GPU). The effect stack was written for encoded values and his saved looks
  // depend on that, so when there IS a stack it runs on the encoded picture
  // and the result is decoded again before it is premultiplied and blended,
  // in light. A layer with no pointwise effect, which is most of them, skips
  // the two conversions: the program is built per stack, so this is decided
  // once at compile time and costs nothing per pixel.
  vec3 c = ${bodies.length > 0 ? 'linearToSrgb(clamp(src.rgb, 0.0, 1.0))' : 'clamp(src.rgb, 0.0, 1.0)'};
  float a = src.a * uOpacity;
${maskBody}
${bodies.join('\n')}
  c = ${bodies.length > 0 ? 'srgbToLinear(clamp(c, 0.0, 1.0))' : 'clamp(c, 0.0, 1.0)'};
  // Premultiply FIRST, then dither: the noise has to sit on the number the
  // framebuffer is about to round, not on the straight colour behind it.
  outColor = vec4(ditherPm(c * a, a, uDither, gl_FragCoord.xy, uSeed), a);
}`
}

// Full-screen pass shared by blur + combine + blit.
// The staging pass (RendererOptions.fastSourceUpload): one triangle over the
// target, reading the RGBA8 texel under each pixel and handing back its LIGHT, so
// the sRGB target encodes it back to the very byte it started as.
//
// ⛔ THE STAGE IS NOT ALWAYS THE TARGET'S SIZE, 2026-10-01. A video with
// non-square pixels (1440x1080 stored, shown 16:9) reports videoWidth 1920, but
// Chrome uploads its frame at the 1440 it was stored at. Reading that texel for
// texel into a 1920 wide target drew the picture unscaled into the left three
// quarters of the monitor and black (or the last clip's columns) in the rest,
// while the export, which never stages, was right. So when the stage is a
// different size from the target it is SAMPLED across the whole target instead,
// which is what the direct upload before the stage always did. A stage of the
// target's own size still takes the texel fetch, so every ordinary frame is the
// same byte as before.
const STAGE_VS = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`

const STAGE_FS = `#version 300 es
precision highp float;
uniform highp sampler2D uStage;
uniform vec2 uDst; // the target's size in pixels
out vec4 outColor;
${SRGB_GLSL}
void main() {
  vec4 t = textureSize(uStage, 0) == ivec2(uDst)
    ? texelFetch(uStage, ivec2(gl_FragCoord.xy), 0)
    : texture(uStage, gl_FragCoord.xy / uDst);
  outColor = vec4(srgbToLinear(t.rgb), t.a);
}`

const FULL_VS = `#version 300 es
precision highp float;
in vec2 aPos; // clip-space [-1,1]
out vec2 vUV;
void main() {
  gl_Position = vec4(aPos, 0.0, 1.0);
  vUV = aPos * 0.5 + 0.5; // 0..1, y up (FBO textures are bottom-row-first here)
}`

// Separable gaussian; uDir is (1/w,0) or (0,1/h). Premultiplied in, premult out.
const BLUR_FS = `#version 300 es
precision highp float;
in vec2 vUV;
uniform sampler2D uTex;
uniform vec2 uDir;    // texel step along the blur axis
uniform float uRadius; // in texels
out vec4 outColor;
void main() {
  float r = max(uRadius, 0.0);
  if (r < 0.5) { outColor = texture(uTex, vUV); return; }
  float sigma = r * 0.5;
  float twoSigma2 = 2.0 * sigma * sigma;
  vec4 sum = texture(uTex, vUV);
  float wsum = 1.0;
  int ir = int(min(r, ${MAX_BLUR_PX}.0));
  for (int i = 1; i <= ${MAX_BLUR_PX}; i++) {
    if (i > ir) break;
    float w = exp(-float(i * i) / twoSigma2);
    sum += texture(uTex, vUV + uDir * float(i)) * w;
    sum += texture(uTex, vUV - uDir * float(i)) * w;
    wsum += 2.0 * w;
  }
  outColor = sum / wsum;
}`

// Blit a premultiplied FBO texture straight through (used to compose onto target).
// uDither is 1 only on the two blits that land on the frame's final target (the
// effected-layer composite and the adjustment accumulator); the scratch bounces
// inside sharpen and glow pass 0 and stay the exact copy they always were.
const BLIT_FS = `#version 300 es
precision highp float;
in vec2 vUV;
uniform sampler2D uTex;
uniform float uSeed;
uniform float uDither;
uniform float uEncode; // 1 on the one blit that lands on the canvas, which is not sRGB
${DITHER_GLSL}
${SRGB_GLSL}
out vec4 outColor;
void main() {
  vec4 c = texture(uTex, vUV);
  if (uEncode > 0.5) c = encodePm(c);
  outColor = vec4(ditherPm(c.rgb, c.a, uDither, gl_FragCoord.xy, uSeed), c.a);
}`

/**
 * The export's dither, in codes: how far from a code a value may sit and still
 * count as ON it (left alone), and the peak of the triangular noise. Exported
 * so the unit test models BLIT_DEEP_FS with the shader's own numbers.
 *
 * A sixteenth of a code, not the 4096th the 8 bit blit uses: an untouched pixel
 * comes back out of a 16 bit buffer as its code plus up to 0.025 of a code
 * (half a 16 bit step, near black, once encoded), still exactly the code once
 * rounded, but a 4096th would call it between codes and noise would flip some
 * of them. A fade or blur lands anywhere between two codes; only the values
 * within a sixteenth of one, already closer than the eye can see, skip.
 *
 * One code of peak, the textbook triangular dither, not the half code the 8 bit
 * blit uses. MEASURED in the real app on his 0.42 fade, flat runs in the sky of
 * the ENCODED file (the app's own x264 call): 177.5 px with the dead dither,
 * 152.3 with half a code, 138.0 with one code, and the file did not grow (6463,
 * 6249, 6394 kbit/s): grain the encoder smooths costs it less than contours it
 * has to draw. Before the encoder the same frames read 143.5, 88.5 and 52.6 px.
 */
export const DEEP_DITHER_ON_CODE = 1 / 16
export const DEEP_DITHER_PEAK_CODES = 1

/**
 * ⛔ THE FINAL BLIT FOR A 16 BIT COMPOSITE: LIGHT TO CODES BY THE GPU'S OWN TABLE.
 *
 * The 8 bit blit encodes with the sRGB formula. That was harmless while the
 * accumulator was 8 bit sRGB, but the GPU does not decode sRGB textures by the
 * formula. MEASURED on his RTX 4060 (D3D11), 2026-10-01: its decode of the 256
 * codes sits up to 0.54% off the formula, which re-encoded is up to 0.43 of a
 * code (0.09 on average), and 138 of the 256 codes land more than a sixteenth
 * of a code from where they started. Every pixel of his footage was decoded by
 * that table on the way in, so the formula cannot tell an untouched pixel from
 * an invented one, and a dither keyed on it sprinkles grain over the whole 1:1
 * picture (13% of all values moved by one, measured).
 *
 * So this blit reads its codes back against the table that made them:
 * uCodeLut holds the 256 codes in an sRGB texture, so sampling it IS the GPU's
 * decode of each code. A value is placed between the two codes whose decoded
 * light brackets it, and its fraction between them is what the dither works
 * on. An untouched pixel lands exactly on its code and comes back bit exact; a
 * fade lands between and is dithered by one code of triangular noise.
 *
 * Used only for the canvas write of a 16 bit composite (uEncode). Every other
 * blit, and the whole 8 bit path, runs the same arithmetic as BLIT_FS.
 */
const BLIT_DEEP_FS = `#version 300 es
precision highp float;
in vec2 vUV;
uniform sampler2D uTex;
uniform highp sampler2D uCodeLut;
uniform float uSeed;
uniform float uDither;
uniform float uEncode;
${DITHER_GLSL}
${SRGB_GLSL}
out vec4 outColor;
float lutLight(float k) {
  return texelFetch(uCodeLut, ivec2(int(clamp(k, 0.0, 255.0)), 0), 0).r;
}
// Where linear light x sits on the GPU's own code scale: code k plus the
// fraction of the way to k + 1. The formula's guess is within half a code, so
// one step either way settles the bracket against the real table.
float codeOf(float x) {
  float k = floor(clamp(linearToSrgb(vec3(x)).r * 255.0, 0.0, 255.0));
  if (k > 0.0 && x < lutLight(k)) k -= 1.0;
  else if (k < 254.0 && x >= lutLight(k + 1.0)) k += 1.0;
  if (k >= 255.0) return 255.0;
  float lo = lutLight(k);
  float hi = lutLight(k + 1.0);
  return k + clamp((x - lo) / max(hi - lo, 1e-9), 0.0, 1.0);
}
void main() {
  vec4 c = texture(uTex, vUV);
  if (uEncode < 0.5) {
    outColor = vec4(ditherPm(c.rgb, c.a, uDither, gl_FragCoord.xy, uSeed), c.a);
    return;
  }
  if (c.a <= 0.0) {
    outColor = vec4(0.0);
    return;
  }
  vec3 lin = clamp(c.rgb / c.a, 0.0, 1.0);
  vec3 code = vec3(codeOf(lin.r), codeOf(lin.g), codeOf(lin.b));
  if (uDither != 0.0) {
    vec2 q = gl_FragCoord.xy + fract(uSeed * 0.0173) * 131.0;
    float r1 = fract(sin(dot(q, vec2(12.9898, 78.233))) * 43758.5453);
    float r2 = fract(sin(dot(q, vec2(63.7264, 10.873))) * 24634.6345);
    vec3 offCode = step(vec3(${DEEP_DITHER_ON_CODE}), abs(code - floor(code + 0.5)));
    code = clamp(code + (r1 - r2) * ${DEEP_DITHER_PEAK_CODES.toFixed(1)} * offCode, 0.0, 255.0);
  }
  // Codes back to the 0..1 the canvas rounds, premultiplied as the 8 bit blit is.
  outColor = vec4(code / 255.0 * c.a, c.a);
}`

// Unsharp mask: centre minus a 4-tap cross average = high-pass, scaled back in.
// Premultiplied in/out; rgb clamped to alpha so the result stays valid premult.
// Camera shutter smear, integrated along the path the picture actually travelled.
// The numbers come from engine/render/motionBlur.ts, never from him.
//
// ⛔ A BOX, NOT A GAUSSIAN, and that is the physics rather than a preference. A
// shutter is open for one interval and every instant inside it contributes equally,
// so the samples are averaged flat. The gaussian in BLUR_FS is right for a lens
// defocus and wrong for a move; using it here would give a soft halo instead of a
// streak.
//
// ⛔ AND IT IS CENTRED ON THE FRAME, f running from -0.5 to +0.5. Integrating only
// forwards drags the picture half a shutter behind where his keyframe says it is,
// which on a fast punch reads as the move lagging his music. Centring keeps the
// apparent position exactly where he put it, which is also what After Effects does
// with its default shutter phase.
//
// Both terms in ONE pass because the shutter opens once: the picture slides and
// grows over the same interval, so undoing both per sample is truer than stacking a
// sideways blur on top of a zoom blur, and it costs one pass instead of three.
const MAX_SMEAR_TAPS = 24
const MOTION_SMEAR_FS = `#version 300 es
precision highp float;
in vec2 vUV;
uniform sampler2D uTex;
uniform vec2 uOffset;  // travel over one shutter, in UV
uniform float uZoom;   // radius growth over one shutter, as a fraction
uniform vec2 uCenter;  // the quad's centre, in UV
uniform int uTaps;
out vec4 outColor;
void main() {
  int taps = uTaps;
  if (taps < 1) { outColor = texture(uTex, vUV); return; }
  vec4 sum = vec4(0.0);
  float wsum = 0.0;
  for (int i = 0; i <= ${MAX_SMEAR_TAPS}; i++) {
    if (i > taps) break;
    float f = float(i) / float(taps) - 0.5;
    vec2 pos = vUV - uOffset * f;
    // Undo the growth about the centre. 1 + zoom*f, so a positive zoom (a punch in)
    // pulls samples back TOWARDS the centre, which is what streaks the edges.
    float g = 1.0 + uZoom * f;
    pos = uCenter + (pos - uCenter) / max(g, 0.0001);
    sum += texture(uTex, pos);
    wsum += 1.0;
  }
  outColor = sum / wsum;
}`

const SHARPEN_FS = `#version 300 es
precision highp float;
in vec2 vUV;
uniform sampler2D uTex;
uniform vec2 uTexel;   // 1/w, 1/h
uniform float uAmount;
uniform float uRadius; // tap offset in texels
out vec4 outColor;
void main() {
  vec4 cC = texture(uTex, vUV);
  vec2 o = uTexel * uRadius;
  vec4 nb = texture(uTex, vUV + vec2(o.x, 0.0)) + texture(uTex, vUV - vec2(o.x, 0.0))
          + texture(uTex, vUV + vec2(0.0, o.y)) + texture(uTex, vUV - vec2(0.0, o.y));
  vec3 hp = cC.rgb - nb.rgb * 0.25;
  outColor = vec4(clamp(cC.rgb + hp * uAmount, vec3(0.0), vec3(cC.a)), cC.a);
}`

// RGB split (a gym filter): red reads from one side of the pixel, blue from the other,
// green stays put. Runs on the layer's premultiplied FBO like sharpen, so the
// channels are clamped to the widest alpha of the three taps and a split edge
// cannot come out brighter than it is opaque.
const RGB_SPLIT_FS = `#version 300 es
precision highp float;
in vec2 vUV;
uniform sampler2D uTex;
uniform vec2 uOffset; // uv offset of the red tap; blue takes the opposite
out vec4 outColor;
void main() {
  vec4 cc = texture(uTex, vUV);
  vec4 rr = texture(uTex, vUV + uOffset);
  vec4 bb = texture(uTex, vUV - uOffset);
  float a = max(cc.a, max(rr.a, bb.a));
  outColor = vec4(min(vec3(rr.r, cc.g, bb.b), vec3(a)), a);
}`

// Cinematic Bars as a layer's LAST pass, for a layer that also has a neighborhood
// effect (see compositeLayer). The bars used to run in the layer shader, ahead of
// every neighborhood pass, so RGB Split fringed their edges red and blue and a blur
// turned them soft grey. The maths is the effect's own (cinematicBarsKeepGlsl), so
// the bars size from the FRAME exactly as the layer shader's do. The output is the
// keep factor, blended onto the layer's premultiplied FBO as dst * keep with alpha
// untouched (blendFuncSeparate ZERO, SRC_COLOR, ZERO, ONE): premultiplied colour
// scaled by a number is still premultiplied, and a bar is black where the layer is.
const CINEMATIC_BARS_FS = `#version 300 es
precision highp float;
in vec2 vUV;
uniform float uSize; // bar height, percent of the frame
uniform vec2 uFrame; // frame width,height in px
out vec4 outColor;
void main() {
  // The layer shader's vSeqPos: seq px, y DOWN (this pass's vUV is y UP).
  vec2 vSeqPos = vec2(vUV.x, 1.0 - vUV.y) * uFrame;
  ${cinematicBarsKeepGlsl('uSize')}
  float cbOut = mix(1.0, cbKeep, step(0.0001, cbBar));
  outColor = vec4(cbOut, cbOut, cbOut, 1.0);
}`

// Dest-sampling blend modes (overlay / soft light): fixed-function blending
// cannot read the destination, so the target is captured to a texture and the
// blend computed in a full-screen pass. Both inputs premultiplied; math runs
// on straight colour (W3C compositing formulas) and re-premultiplies.
const BLENDMODE_FS = `#version 300 es
precision highp float;
in vec2 vUV;
uniform sampler2D uDst;
uniform sampler2D uSrc;
uniform int uMode; // 0 = overlay, 1 = soft light, 2 = inverted backdrop
uniform float uSeed;
uniform float uDither;
${DITHER_GLSL}
${SRGB_GLSL}
out vec4 outColor;
void main() {
  vec4 dst = texture(uDst, vUV);
  vec4 src = texture(uSrc, vUV);
  // Overlay and soft light are defined on ENCODED values (the Photoshop
  // formulas), so both sides are encoded for the formula and the result is
  // decoded again before the premultiplied write, which the sRGB target encodes.
  vec3 d = linearToSrgb(clamp(dst.a > 0.0 ? dst.rgb / dst.a : vec3(0.0), 0.0, 1.0));
  vec3 s = linearToSrgb(clamp(src.a > 0.0 ? src.rgb / src.a : vec3(0.0), 0.0, 1.0));
  vec3 b;
  if (uMode == 0) {
    b = mix(2.0 * d * s, 1.0 - 2.0 * (1.0 - d) * (1.0 - s), step(0.5, d));
  } else if (uMode == 1) {
    vec3 dd = mix(((16.0 * d - 12.0) * d + 4.0) * d, sqrt(d), step(0.25, d));
    b = mix(d - (1.0 - 2.0 * s) * d * (1.0 - d), d + (2.0 * s - 1.0) * (dd - d), step(0.5, s));
  } else {
    // INVERTED BACKDROP. s is deliberately unused: the source is a coverage
    // stencil and the only thing that reaches the frame is 1 - backdrop, carried
    // by the glyph's alpha through the mix below.
    //
    // THE EDGES ARE WHY THIS RUNS HERE AND NOT AS A gl.blendFunc.
    // outRgb = mix(d, b, src.a) interpolates between the backdrop and its OWN
    // inverse and nothing else, so an antialiased glyph pixel at a = 0.5 lands on
    // exactly 0.5 grey over any backdrop and a colour fringe is not
    // representable. A fixed-function ONE_MINUS_DST_COLOR blend reads the
    // source's premultiplied RGB instead of its coverage and fringes on every
    // edge as soon as the fill is not pure white.
    b = vec3(1.0) - d;
  }
  vec3 outRgb = srgbToLinear(clamp(mix(d, b, src.a), 0.0, 1.0));
  float outA = clamp(dst.a + src.a * (1.0 - dst.a), 0.0, 1.0);
  outColor = vec4(ditherPm(outRgb * outA, outA, uDither, gl_FragCoord.xy, uSeed), outA);
}`

// Glow combine: base + bright-passed blurred copy as additive light. The glow's
// luma feeds alpha so bloom escaping the layer's silhouette still composites
// over lower tracks. Premultiplied in/out.
const GLOW_FS = `#version 300 es
precision highp float;
in vec2 vUV;
uniform sampler2D uBase;
uniform sampler2D uBlur;
uniform float uIntensity;
uniform float uThreshold;
out vec4 outColor;
void main() {
  vec4 base = texture(uBase, vUV);
  vec4 blurc = texture(uBlur, vUV);
  vec3 glow = max(blurc.rgb - uThreshold * blurc.a, vec3(0.0)) * uIntensity;
  float glowLuma = dot(glow, vec3(0.2126, 0.7152, 0.0722));
  float a = clamp(base.a + glowLuma, 0.0, 1.0);
  outColor = vec4(min(base.rgb + glow, vec3(a)), a);
}`

// A LOOK'S NEIGHBOUR PASSES (effects/looks.ts). The colour of a look is a
// pointwise body; these three read the pixels around each pixel, so they run over
// the layer's isolated FBO like every neighborhood effect, with the SAME blur the
// Glow uses. Everything here is premultiplied in and out, and the FBOs hold
// LIGHT, so the blur spreads light the way a lens or a film base does.
//
// Bright pass: keep only what is above the threshold (measured on ENCODED luma,
// the scale the look's numbers are written in), as premultiplied light.
const LOOK_BRIGHT_FS = `#version 300 es
precision highp float;
in vec2 vUV;
uniform sampler2D uTex;
uniform float uThreshold;
uniform float uSoftness;
${SRGB_GLSL}
out vec4 outColor;
void main() {
  vec4 s = texture(uTex, vUV);
  vec3 lin = s.a > 0.0 ? clamp(s.rgb / s.a, 0.0, 1.0) : vec3(0.0);
  float l = dot(linearToSrgb(lin), vec3(0.2126, 0.7152, 0.0722));
  float w = smoothstep(uThreshold, uThreshold + max(uSoftness, 0.001), l);
  outColor = s * w;
}`

// Glow combine: the blurred bright part, tinted, SCREENED onto the base in light.
// Screen rather than add, because film and a lens both saturate: a glow over
// something already white leaves it white instead of pushing it past the clip,
// so the red of a halation shows round a light and not on top of it.
const LOOK_GLOW_FS = `#version 300 es
precision highp float;
in vec2 vUV;
uniform sampler2D uBase;
uniform sampler2D uBlur;
uniform vec3 uTint;
uniform float uStrength;
uniform float uLumaTint;
out vec4 outColor;
void main() {
  vec4 base = texture(uBase, vUV);
  vec4 b = texture(uBlur, vUV);
  vec3 src = mix(b.rgb, vec3(dot(b.rgb, vec3(0.2126, 0.7152, 0.0722))), uLumaTint);
  vec3 g = clamp(src * uTint * uStrength, 0.0, 1.0);
  vec3 rgb = base.rgb + g * (vec3(1.0) - base.rgb);
  float a = clamp(max(base.a, max(rgb.r, max(rgb.g, rgb.b))), 0.0, 1.0);
  outColor = vec4(min(rgb, vec3(a)), a);
}`

// Clarity combine: local contrast. The difference between the picture and its
// wide blur is the detail a muscle line is made of; it is added back on LUMA only
// (so edges never fringe in colour), weighted to the middle tones (so black stays
// black and white stays white), and capped (so a hard edge cannot grow a halo).
// Worked in ENCODED values, the scale contrast is judged on.
//
// Then the look's GRAIN, last (uGrain 0 = none). A look with clarity lays its
// grain down here and not in its colour pass, because clarity's detail band holds
// the whole of a grain that size and sharpened it to as much as 1.35 to 1.5x what
// the look asks for (lookMath.ts, grainAfterClarity).
const LOOK_CLARITY_FS = `#version 300 es
precision highp float;
in vec2 vUV;
uniform sampler2D uBase;
uniform sampler2D uBlur;
uniform float uAmount;
uniform float uGrain;
uniform float uGrainSize;
uniform float uSeed;
uniform vec2 uFrame;
${SRGB_GLSL}
${LOOK_COMMON_GLSL}
out vec4 outColor;
void main() {
  vec4 base = texture(uBase, vUV);
  if (base.a <= 0.0) { outColor = base; return; }
  vec4 bl = texture(uBlur, vUV);
  vec3 e = linearToSrgb(clamp(base.rgb / base.a, 0.0, 1.0));
  vec3 eb = linearToSrgb(clamp(bl.a > 0.0 ? bl.rgb / bl.a : vec3(0.0), 0.0, 1.0));
  vec3 w = vec3(0.2126, 0.7152, 0.0722);
  float l = dot(e, w);
  float d = clamp(l - dot(eb, w), -0.12, 0.12);
  vec3 o = clamp(e + vec3(d * uAmount * 4.0 * l * (1.0 - l)), 0.0, 1.0);
  if (uGrain > 0.0) {${CLARITY_GRAIN_GLSL}
  }
  outColor = vec4(srgbToLinear(o) * base.a, base.a);
}`

// Transition combine: both inputs are premultiplied composited layers on black.
export const SPIN = {
  /** Peak rotation of either side, radians. 0.5 (28 degrees) did not register at speed. */
  angleRad: 0.6,
  /** Extra zoom at peak rotation, as a fraction (1.0 = up to 2x). */
  punch: 1.1,
}

/**
 * Zoom needed for a rotated frame to still cover the frame it is drawn into.
 * Rotating a w x h rectangle by `angle` leaves triangular gaps at the corners;
 * the gaps are what "streaking" is (the sampler clamps and smears the edge
 * pixels into them). A spin is only honest if SPIN.punch covers this at the
 * worst moment, which is the midpoint (see the unit test).
 */
export function spinCoverScale(angleRad: number, aspect: number): number {
  const c = Math.abs(Math.cos(angleRad))
  const s = Math.abs(Math.sin(angleRad))
  const w = Math.max(aspect, 1e-4)
  return Math.max((c * w + s) / w, s * w + c)
}

const COMBINE_FS = `#version 300 es
precision highp float;
in vec2 vUV;
uniform sampler2D uFrom;
uniform sampler2D uTo;
uniform float uProgress;
uniform int uKind;   // index into TransitionKind order
uniform float uSoft; // edge softness in UV for wipes
uniform float uSeed; // resolver frame index, animates the glitch slices
uniform float uAspect; // frame w/h, because spin must rotate in ASPECT space or it shears
uniform float uDither; // 1 only when the combine writes the frame's final 8-bit target
${DITHER_GLSL}
out vec4 outColor;

// EVERY BLEND IN HERE RUNS IN LINEAR LIGHT. Both sides are sRGB framebuffers,
// so the sampler hands back light and the target encodes on the write: the
// average of two encoded values is not the average of two lights (black and
// white mixed at 50% in encoded space is 128, a fifth of the light), which is
// why a dissolve used to sag dark through its middle and a fade from black
// fell off a cliff at the end. Black, white and alpha are the same in both
// spaces, so the dips, the flash and every coverage rule are untouched.
vec4 fromAt(vec2 uv) { return texture(uFrom, uv); }
vec4 toAt(vec2 uv) { return texture(uTo, uv); }

// The dip solid is weighted by LOCAL COVERAGE. Both sides are premultiplied and
// transparent wherever their clips do not cover the frame (renderSideToFbo clears
// to transparent so a transition on an upper track lets lower tracks show
// through). An unweighted vec4(col, 1.0) was opaque across the WHOLE frame, so a
// dip on a scaled PIP blacked out the full-frame background under it. A
// full-frame clip has alpha 1 everywhere, so its dip is unchanged.
vec4 dip(vec4 from, vec4 to, float p, vec3 col) {
  vec4 solid = vec4(col, 1.0) * max(from.a, to.a);
  if (p < 0.5) return mix(from, solid, clamp(p * 2.0, 0.0, 1.0));
  return mix(solid, to, clamp((p - 0.5) * 2.0, 0.0, 1.0));
}

/** Premultiplied sample as straight colour. Fully transparent stays black. */
vec3 straight(vec4 s) {
  return s.a > 0.0 ? s.rgb / s.a : vec3(0.0);
}

/**
 * The glitch RGB split: red pulled one way, blue the other, green and alpha
 * from the pixel being drawn. Done in STRAIGHT colour and re-premultiplied by
 * that pixel's own alpha, so the three channels can never carry three different
 * alphas into one premultiplied result.
 */
vec4 splitSample(sampler2D tex, vec2 uv, vec2 split) {
  vec4 mid = texture(tex, uv);
  vec3 c = vec3(
    straight(texture(tex, clamp(uv + split, 0.0, 1.0))).r,
    straight(mid).g,
    straight(texture(tex, clamp(uv - split, 0.0, 1.0))).b
  );
  return vec4(c * mid.a, mid.a);
}

void main() {
  vec4 from = fromAt(vUV);
  vec4 to = toAt(vUV);
  float p = uProgress;
  vec4 col;
  if (uKind == 0) {            // crossDissolve
    col = mix(from, to, p);
  } else if (uKind == 1) {     // dipToBlack
    col = dip(from, to, p, vec3(0.0));
  } else if (uKind == 2) {     // dipToWhite
    col = dip(from, to, p, vec3(1.0));
  } else if (uKind == 3) {     // wipeLeft: edge sweeps from right to left, TO from the left
    float edge = 1.0 - p;
    float m = smoothstep(edge - uSoft, edge + uSoft, 1.0 - vUV.x);
    col = mix(from, to, m);
  } else if (uKind == 4) {     // wipeRight: edge sweeps left to right, TO from the right
    float m = smoothstep(p - uSoft, p + uSoft, vUV.x);
    col = mix(from, to, m);
  } else if (uKind == 5) {     // slideLeft: TO pushes in from the right
    // Eased, not linear: a constant-velocity push starts and stops dead, which
    // is the single thing that makes a move read as machinery instead of craft.
    float lp = smoothstep(0.0, 1.0, p);
    vec2 fromUV = vec2(vUV.x + lp, vUV.y);
    vec2 toUV = vec2(vUV.x - (1.0 - lp), vUV.y);
    vec4 f = (fromUV.x <= 1.0) ? fromAt(fromUV) : vec4(0.0);
    vec4 t = (toUV.x >= 0.0) ? toAt(toUV) : vec4(0.0);
    col = (toUV.x >= 0.0) ? t : f;
  } else if (uKind == 6) {     // slideRight: TO pushes in from the left
    float rp = smoothstep(0.0, 1.0, p);
    vec2 fromUV = vec2(vUV.x - rp, vUV.y);
    vec2 toUV = vec2(vUV.x + (1.0 - rp), vUV.y);
    vec4 f = (fromUV.x >= 0.0) ? fromAt(fromUV) : vec4(0.0);
    vec4 t = (toUV.x <= 1.0) ? toAt(toUV) : vec4(0.0);
    col = (toUV.x <= 1.0) ? t : f;
  } else if (uKind == 7) {     // zoom: FROM punches in while TO settles from a deeper punch
    float zp = smoothstep(0.0, 1.0, p);
    vec2 ctr = vec2(0.5);
    vec2 fromUV = ctr + (vUV - ctr) / (1.0 + 0.6 * zp);
    vec2 toUV = ctr + (vUV - ctr) * (1.0 + 0.4 * (1.0 - zp));
    vec4 f = fromAt(fromUV);
    // TO starts SHRUNK, so early in the transition its sample lands outside the
    // frame all the way round. Falling back to transparent black there mixed a
    // dark ring into all four edges; falling back to FROM means the incoming
    // shot punches in OVER the outgoing one, which is what a cross zoom is. The
    // ring closes on its own: at p=1 toUV == vUV, so nothing is out of range.
    bool tin = toUV.x >= 0.0 && toUV.x <= 1.0 && toUV.y >= 0.0 && toUV.y <= 1.0;
    vec4 t = tin ? toAt(toUV) : f;
    col = mix(f, t, zp);
  } else if (uKind == 8) {     // spin: whip-rotate FROM out while TO rotates in, both punched
    float sp = smoothstep(0.0, 1.0, p);
    vec2 ctr = vec2(0.5);
    // Two constants decide whether this reads as a whip or a wobble, and they
    // are NOT independent: the punch has to cover the rotation or the corners it
    // exposes streak. Both live in SPIN above, where spinCoverScale + its unit
    // test hold them to that relationship.
    float angF = sp * ${SPIN.angleRad.toFixed(4)};
    float angT = (sp - 1.0) * ${SPIN.angleRad.toFixed(4)};
    // Rotate in aspect-corrected space: UV units are anisotropic on non-square
    // frames, so a raw UV rotation is a shear, not a rigid spin.
    float asp = max(uAspect, 1e-4);
    vec2 dF = (vUV - ctr) * vec2(asp, 1.0);
    vec2 rF = vec2(dF.x * cos(angF) - dF.y * sin(angF), dF.x * sin(angF) + dF.y * cos(angF));
    vec2 rT = vec2(dF.x * cos(angT) - dF.y * sin(angT), dF.x * sin(angT) + dF.y * cos(angT));
    vec4 f = fromAt(ctr + (rF / (1.0 + ${SPIN.punch.toFixed(4)} * sp)) * vec2(1.0 / asp, 1.0));
    vec4 t = toAt(ctr + (rT / (1.0 + ${SPIN.punch.toFixed(4)} * (1.0 - sp))) * vec2(1.0 / asp, 1.0));
    col = mix(f, t, sp);
  } else if (uKind == 9) {     // glitch: sliced displacement + RGB split, peaking mid-cut
    float gi = p * (1.0 - p) * 4.0;
    float band = floor(vUV.y * 24.0);
    float rnd = fract(sin(band * 91.17 + uSeed * 13.7) * 43758.5453);
    float rnd2 = fract(sin(band * 41.3 + uSeed * 7.3) * 22578.145);
    float shift = (rnd - 0.5) * 0.2 * gi * step(0.6, rnd2);
    vec2 gUV = vec2(clamp(vUV.x + shift, 0.0, 1.0), vUV.y);
    vec2 split = vec2(0.008 * gi, 0.0);
    // Glitch is the one kind that HARD-SWITCHES sides at the midpoint instead of
    // blending, so on a lone edge (where one side is deliberately empty) that
    // switch used to hand back a transparent frame for half the window. Falling
    // back per pixel keeps the hard cut between two real clips and keeps the
    // picture on screen when there is only one.
    // The RGB split takes each channel from a DIFFERENT pixel, and these
    // textures are PREMULTIPLIED, so a channel carries its own pixel's alpha
    // baked in. Taking r from one pixel and a from another mixed two alphas
    // into one colour: on a masked or faded clip the split fringe went black
    // where the offset pixel was transparent, and could exceed its own alpha
    // where it was not, which is not a valid premultiplied colour at all.
    // Unpremultiply each sample, split in straight colour, then re-premultiply
    // by the alpha of the pixel actually being drawn.
    vec4 gf = splitSample(uFrom, gUV, split);
    vec4 gt = splitSample(uTo, gUV, split);
    if (p < 0.5) {
      col = gf.a > 0.0 ? gf : gt;
    } else {
      col = gt.a > 0.0 ? gt : gf;
    }
  } else if (uKind == 10) {    // lumaWipe: TO reveals through FROM's darks first
    float soft = 0.08;
    float luma = dot(from.rgb, vec3(0.2126, 0.7152, 0.0722));
    float pp = p * (1.0 + 2.0 * soft) - soft;
    float m = smoothstep(luma - soft, luma + soft, pp);
    col = mix(from, to, m);
  } else {                     // whiteFlash: hard white at p=0, ease-out resolve to TO.
    // (1-p)^2 has its steepest decay at p=0 (rate 2) and lands at 0 with zero
    // slope. The flash pops full white then quickly settles into the footage.
    // FROM is deliberately ignored: this is an intro hit, not a blend.
    float a = (1.0 - p) * (1.0 - p);
    // Coverage-weighted for the same reason as dip(): a white flash on a title or
    // PIP must flash THAT clip, not blow the whole frame white.
    col = mix(to, vec4(1.0) * max(from.a, to.a), a);
  }
  // The target is an sRGB framebuffer and encodes the write itself; the dither
  // for a dissolve, a dip and a whiteFlash, the ramps this shader invents,
  // happens once, on the final blit to the canvas.
  outColor = vec4(ditherPm(col.rgb, col.a, uDither, gl_FragCoord.xy, uSeed), col.a);
}`

const KIND_INDEX: Record<TransitionKind, number> = {
  crossDissolve: 0,
  dipToBlack: 1,
  dipToWhite: 2,
  wipeLeft: 3,
  wipeRight: 4,
  slideLeft: 5,
  slideRight: 6,
  zoom: 7,
  spin: 8,
  glitch: 9,
  lumaWipe: 10,
  whiteFlash: 11,
}

// --- GL helpers ------------------------------------------------------------

function compile(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const sh = gl.createShader(type)
  if (!sh) throw new Error('createShader failed')
  gl.shaderSource(sh, src)
  gl.compileShader(sh)
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh)
    gl.deleteShader(sh)
    throw new Error(`shader compile failed: ${log}`)
  }
  return sh
}

function link(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string): WebGLProgram {
  const vs = compile(gl, gl.VERTEX_SHADER, vsSrc)
  const fs = compile(gl, gl.FRAGMENT_SHADER, fsSrc)
  const prog = gl.createProgram()
  if (!prog) throw new Error('createProgram failed')
  gl.attachShader(prog, vs)
  gl.attachShader(prog, fs)
  gl.linkProgram(prog)
  gl.deleteShader(vs)
  gl.deleteShader(fs)
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(prog)
    gl.deleteProgram(prog)
    throw new Error(`program link failed: ${log}`)
  }
  return prog
}

interface Fbo {
  fb: WebGLFramebuffer
  tex: WebGLTexture
}

/** One compiled layer program, specialised to a single pointwise stack shape. */
interface LayerProgram {
  prog: WebGLProgram
  aPos: number
  aUV: number
  uFrame: WebGLUniformLocation | null
  uTex: WebGLUniformLocation | null
  uOpacity: WebGLUniformLocation | null
  uUVRect: WebGLUniformLocation | null
  uContentBox: WebGLUniformLocation | null
  uSeed: WebGLUniformLocation | null
  uDither: WebGLUniformLocation | null
  /** Mask uniforms, present only on the masked variant of a stack program. */
  mask?: {
    center: WebGLUniformLocation | null
    radius: WebGLUniformLocation | null
    feather: WebGLUniformLocation | null
    kind: WebGLUniformLocation | null
    invert: WebGLUniformLocation | null
  }
  /** fx[stackIndex][paramKey] -> location */
  fx: Record<string, WebGLUniformLocation | null>[]
  /** lut[stackIndex]: where a LUT effect's table is read from; null for every other effect. */
  lut: (LutLocs | null)[]
}

/** The uniforms one LUT effect in a stack program reads its table through. */
interface LutLocs {
  tex: WebGLUniformLocation | null
  info: WebGLUniformLocation | null
  min: WebGLUniformLocation | null
  max: WebGLUniformLocation | null
}

/** The first texture unit a LUT table is bound to. Units 0 to 3 stay the picture's and the passes'. */
const LUT_UNIT0 = 4

/** Tables kept on the GPU at once. A table is at most a few MB; a project rarely uses more than a handful. */
const LUT_TEX_CAP = 32

/** A full screen pass program, and where its inputs live. */
interface PassProgram<L> {
  prog: WebGLProgram
  loc: L
}

/** A pass program built the first time something needs it (lazyPass in createRenderer). */
interface LazyPass<L> {
  /** Start compiling it without waiting for the result, the way warm() starts a layer program. */
  start(): void
  /** The program, finished now if it has to be. Null for good once it has failed to build. */
  get(): PassProgram<L> | null
  dispose(): void
}

const isPointwise = (fx: ResolvedEffect): boolean => getEffect(fx.type)?.pass === 'pointwise'
const isNeighborhood = (fx: ResolvedEffect): boolean => getEffect(fx.type)?.pass === 'neighborhood'
const isBars = (fx: ResolvedEffect): boolean => fx.type === 'cinematicBars'

/**
 * The pointwise chain a layer's own shader runs. Cinematic Bars are in it, except
 * on a layer with a neighborhood pass (`hasPost`): there they are drawn as the
 * layer's LAST pass instead (compositeLayer, barsFbo), because every neighborhood
 * pass reads the pixels beside the one it writes and would fringe or soften a bar
 * edge drawn before it. A layer without one, and every layer without bars, gets
 * exactly the chain it always had.
 */
const layerPointwise = (effects: readonly ResolvedEffect[], hasPost: boolean): ResolvedEffect[] =>
  effects.filter((fx) => isPointwise(fx) && !(hasPost && isBars(fx)))

// --- Renderer --------------------------------------------------------------

export interface RendererOptions {
  /**
   * Mipmapped minification for SOURCE textures (video frames, stills, title
   * rasters). Plain LINEAR minification only ever reads FOUR texels, so
   * shrinking a 4K source into a 1080 frame throws away nearly everything in
   * between and what survives aliases: shimmering edges, crawling detail.
   *
   * The preview has always set this, because it samples down 3-6x to the panel.
   * **The EXPORT did not, so the file he actually publishes was the one aliasing
   * while the preview next to it looked clean.** That was the "export softness"
   * he kept reporting. It is now on for HD and above, which also keeps the
   * preview and the export reading the same texels, the governing invariant.
   *
   * Gated on HD by the caller, following the same convention as every other
   * quality behaviour here: the golden export is 640x360, so it stays on the
   * exact legacy LINEAR path and its bytes do not move.
   *
   * WebGL2 supports NPOT mipmaps as long as wrap stays CLAMP_TO_EDGE.
   */
  mipmapSources?: boolean
  /**
   * ⛔ UPLOAD VIDEO FRAMES INTO PLAIN RGBA8, THEN RE-SEAT THEM AS sRGB ON THE GPU.
   *
   * Measured 2026-09-28 on a copy of his biggest project, real GPU: playback
   * drew 15 to 25 frames a second, and the whole cost was Chrome's GPU thread.
   * Switching source uploads off put it at 54; uploading the very same frames
   * into RGBA8 instead of SRGB8_ALPHA8 put it at 54 too. Chrome copies a canvas
   * or a video straight into an RGBA8 texture on the GPU, but an sRGB target
   * falls off that fast path onto a slow conversion, and every video layer paid
   * it on every frame since the linear light change of 2026-09-17.
   *
   * So the frame goes into an RGBA8 staging texture (the fast copy), and one
   * full screen pass decodes it into the sRGB texture, where the hardware
   * encodes it straight back: the SAME bytes, checked for all 256 values of
   * every channel, so everything downstream (mips, filtering, linear light)
   * is untouched.
   *
   * The preview asks for this. The export does not, so its bytes cannot move.
   */
  fastSourceUpload?: boolean
  /**
   * ⛔ COMPOSITE IN 16 BIT, SO THE EXPORT'S DITHER REACHES ITS PIXELS.
   *
   * Every intermediate framebuffer (the frame accumulator, the layer and
   * transition buffers, the blur scratch) becomes RGBA16 normalized, linear
   * light, instead of 8 bit sRGB. It clamps to 0..1 on every write exactly as
   * the 8 bit buffer did, so every blend keeps its meaning (an 'add' still
   * saturates at white); it only stops rounding. A fade or a blur then reaches
   * the final blit as the value it really is, between two codes, and the
   * dither there turns the contour into grain, as it was written to.
   *
   * RGBA16 normalized and not RGBA16F, on purpose: a float buffer does NOT
   * clamp, so an 'add' layer would carry light above white into the next blend
   * and stop matching the preview. EXT_texture_norm16 is on his RTX 4060 in
   * both the page and the export worker (probed 2026-10-01). Where a GPU lacks
   * it, or cannot render to it, this falls back to today's 8 bit buffers,
   * silently and completely.
   *
   * The export asks for this at HD and above. The preview does not: it is drawn
   * every frame he scrubs and was tuned for speed on 2026-09-28, and the golden
   * 640x360 export stays below HD so its bytes do not move.
   */
  highPrecision?: boolean
}

/** EXT_texture_norm16's RGBA16_EXT, the 16 bit normalized RGBA format. */
export const RGBA16_EXT = 0x805b

/**
 * The 16 bit format the intermediate buffers can use, or null for the 8 bit
 * sRGB buffers of before. Null unless high precision was asked for AND the GPU
 * has the extension AND a framebuffer built on it is actually complete; a
 * driver that advertises a format and then refuses to draw into it would
 * otherwise turn every export black.
 */
function highPrecisionFormat(gl: WebGL2RenderingContext, wanted: boolean): number | null {
  if (!wanted || !gl.getExtension('EXT_texture_norm16')) return null
  const tex = gl.createTexture()
  const fb = gl.createFramebuffer()
  let ok = false
  if (tex && fb) {
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.texImage2D(gl.TEXTURE_2D, 0, RGBA16_EXT, 1, 1, 0, gl.RGBA, gl.UNSIGNED_SHORT, null)
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0)
    ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, null)
  gl.bindTexture(gl.TEXTURE_2D, null)
  if (fb) gl.deleteFramebuffer(fb)
  if (tex) gl.deleteTexture(tex)
  return ok ? RGBA16_EXT : null
}

export function createRenderer(gl: WebGL2RenderingContext, options?: RendererOptions): Renderer {
  const mipmapSources = options?.mipmapSources === true
  // See RendererOptions.highPrecision. Decided once, for this context's life.
  const deepFormat = highPrecisionFormat(gl, options?.highPrecision === true)
  // Programs (thrown from here on failure so the caller can fall back).
  const blurProg = link(gl, FULL_VS, BLUR_FS)
  const combineProg = link(gl, FULL_VS, COMBINE_FS)
  // A 16 bit composite gets the blit that encodes by the GPU's own table (see
  // BLIT_DEEP_FS); everything else keeps the blit it always had.
  const blitProg = link(gl, FULL_VS, deepFormat !== null ? BLIT_DEEP_FS : BLIT_FS)
  const sharpenProg = link(gl, FULL_VS, SHARPEN_FS)
  const rgbSplitProg = link(gl, FULL_VS, RGB_SPLIT_FS)
  const smearProg = link(gl, FULL_VS, MOTION_SMEAR_FS)
  const glowProg = link(gl, FULL_VS, GLOW_FS)
  const blendModeProg = link(gl, FULL_VS, BLENDMODE_FS)
  // A look's own passes are NOT linked here: see lazyPass below.

  // One layer program per distinct pointwise stack SHAPE (types + order, not
  // values), compiled on first sight and reused thereafter. A project with no
  // effects compiles exactly one identity program; adding a saturation to one
  // clip compiles a second. Bounded by the number of distinct stacks in use.
  const layerPrograms = new Map<string, LayerProgram>()

  /**
   * ⛔ COMPILED AHEAD, NOT ON FIRST SIGHT, 2026-09-28. Measured on a copy of his
   * biggest project: the first scrub froze for 272 ms, and 245 ms of it was the
   * driver compiling a layer program the moment a clip with a new effect stack
   * first came under the playhead (`getShaderParameter` is where WebGL waits).
   * warm() starts every program the sequence will need and does NOT ask for its
   * status, so the GPU process compiles them in the background (in parallel where
   * KHR_parallel_shader_compile is there) and the first draw finds them done.
   */
  gl.getExtension('KHR_parallel_shader_compile')
  const pendingPrograms = new Map<string, WebGLProgram>()

  function startLink(fsSrc: string, vsSrc: string = LAYER_VS): WebGLProgram | null {
    const vs = gl.createShader(gl.VERTEX_SHADER)
    const fs = gl.createShader(gl.FRAGMENT_SHADER)
    const prog = gl.createProgram()
    if (!vs || !fs || !prog) return null
    gl.shaderSource(vs, vsSrc)
    gl.compileShader(vs)
    gl.shaderSource(fs, fsSrc)
    gl.compileShader(fs)
    gl.attachShader(prog, vs)
    gl.attachShader(prog, fs)
    gl.linkProgram(prog)
    gl.deleteShader(vs)
    gl.deleteShader(fs)
    return prog
  }

  const layerKey = (pointwise: readonly ResolvedEffect[], withMask: boolean, filter: LayerFilter): string =>
    stackSignature(pointwise) + (withMask ? '#mask' : '') + (filter === 'linear' ? '' : `#${filter}`)

  function warm(shapes: readonly LayerShape[]): void {
    for (const shape of shapes) {
      // The program compositeLayer will ask for: bars leave it when a neighborhood
      // effect follows. (A shutter smear is only known at draw time.)
      const hasPost = shape.effects.some(isNeighborhood)
      const pointwise = layerPointwise(shape.effects, hasPost)
      for (const filter of LAYER_FILTERS) {
        const key = layerKey(pointwise, shape.mask, filter)
        if (layerPrograms.has(key) || pendingPrograms.has(key)) continue
        const prog = startLink(buildLayerFs(pointwise, shape.mask, filter, mipmapSources))
        if (prog) pendingPrograms.set(key, prog)
      }
      // A look's passes start here too, but only for a sequence that has a look
      // needing them: a project with no look never compiles one. Asked of each
      // look at its FULL Amount, not at the Amount of the one frame the shape
      // was read at: a look keyframed to fade in after that frame has no passes
      // there, and the first frame that has them would link them mid playback.
      const passes = [
        ...shape.effects,
        ...shape.effects.flatMap((fx) => getEffect(fx.type)?.companions?.({ ...fx.params, amount: 1 }) ?? []),
      ]
      if (passes.some((fx) => fx.type === 'lookGlow')) {
        lookBrightPass.start()
        lookGlowPass.start()
      }
      if (passes.some((fx) => fx.type === 'lookClarity')) lookClarityPass.start()
      if (hasPost && shape.effects.some(isBars)) barsPass.start()
    }
  }

  function getLayerProgram(
    pointwise: readonly ResolvedEffect[],
    withMask: boolean,
    filter: LayerFilter,
  ): LayerProgram {
    // Masked layers compile their own variant of the stack program, because an
    // unmasked identity clip must never pay for mask uniforms it doesn't have.
    // Resized layers do the same with their Lanczos fetch, for the same reason.
    const key = layerKey(pointwise, withMask, filter)
    const hit = layerPrograms.get(key)
    if (hit) return hit
    // A warmed program is used if it linked. A failed one is compiled again the
    // blocking way, which is the path that throws with the driver's log.
    const warmed = pendingPrograms.get(key)
    pendingPrograms.delete(key)
    let prog: WebGLProgram
    if (warmed && gl.getProgramParameter(warmed, gl.LINK_STATUS)) prog = warmed
    else {
      if (warmed) gl.deleteProgram(warmed)
      prog = link(gl, LAYER_VS, buildLayerFs(pointwise, withMask, filter, mipmapSources))
    }
    const entry: LayerProgram = {
      prog,
      aPos: gl.getAttribLocation(prog, 'aPos'),
      aUV: gl.getAttribLocation(prog, 'aUV'),
      uFrame: gl.getUniformLocation(prog, 'uFrame'),
      uTex: gl.getUniformLocation(prog, 'uTex'),
      uOpacity: gl.getUniformLocation(prog, 'uOpacity'),
      uUVRect: gl.getUniformLocation(prog, 'uUVRect'),
      uContentBox: gl.getUniformLocation(prog, 'uContentBox'),
      uSeed: gl.getUniformLocation(prog, 'uSeed'),
      uDither: gl.getUniformLocation(prog, 'uDither'),
      ...(withMask
        ? {
            mask: {
              center: gl.getUniformLocation(prog, 'uMaskCenter'),
              radius: gl.getUniformLocation(prog, 'uMaskRadius'),
              feather: gl.getUniformLocation(prog, 'uMaskFeather'),
              kind: gl.getUniformLocation(prog, 'uMaskKind'),
              invert: gl.getUniformLocation(prog, 'uMaskInvert'),
            },
          }
        : {}),
      fx: pointwise.map((fx, i) => {
        const def = getEffect(fx.type)
        const locs: Record<string, WebGLUniformLocation | null> = {}
        for (const param of def?.params ?? []) locs[param.key] = gl.getUniformLocation(prog, uniformName(i, param.key))
        return locs
      }),
      lut: pointwise.map((fx, i) =>
        getEffect(fx.type)?.lut
          ? {
              tex: gl.getUniformLocation(prog, uniformName(i, 'lut')),
              info: gl.getUniformLocation(prog, uniformName(i, 'lutInfo')),
              min: gl.getUniformLocation(prog, uniformName(i, 'lutMin')),
              max: gl.getUniformLocation(prog, uniformName(i, 'lutMax')),
            }
          : null,
      ),
    }
    layerPrograms.set(key, entry)
    return entry
  }

  // --- LUT tables on the GPU ---
  // One RGB32F 3D texture per table, read with texelFetch and blended in the
  // shader (effects/lutShader.ts), so NEAREST is the right filter and no float
  // filtering extension is needed. Keyed by the table's id, which is a hash of
  // its content, so a hit is always the same numbers. A table the bank does not
  // hold yet (a project still loading) binds the 1x1 dummy and draws as a pass
  // through; it uploads on the first frame the bank has it.
  const lutTextures = new Map<string, WebGLTexture>()
  let lutDummy: WebGLTexture | null = null

  function uploadLut(width: number, height: number, depth: number, data: Float32Array | null): WebGLTexture {
    const t = gl.createTexture()
    if (!t) throw new Error('createTexture failed')
    gl.bindTexture(gl.TEXTURE_3D, t)
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE)
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4)
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGB32F, width, height, depth, 0, gl.RGB, gl.FLOAT, data ?? new Float32Array(width * height * depth * 3))
    return t
  }

  /** The texture a LUT effect reads this draw: its table's, or the dummy when there is none. */
  function lutTextureFor(id: string | undefined, cube: ParsedCube | undefined): WebGLTexture {
    if (id !== undefined && cube) {
      const hit = lutTextures.get(id)
      if (hit) {
        // Most recently used goes last, so the cap drops the one used longest ago.
        lutTextures.delete(id)
        lutTextures.set(id, hit)
        return hit
      }
      const tx = lutTexture(cube)
      const t = uploadLut(tx.width, tx.height, tx.depth, tx.data)
      lutTextures.set(id, t)
      while (lutTextures.size > LUT_TEX_CAP) {
        const oldest = lutTextures.keys().next().value as string
        gl.deleteTexture(lutTextures.get(oldest) ?? null)
        lutTextures.delete(oldest)
      }
      return t
    }
    if (!lutDummy) lutDummy = uploadLut(1, 1, 1, null)
    return lutDummy
  }

  /**
   * Bind a pointwise stack's inputs to the program built for it: every param as
   * its float uniform, and every LUT effect's table on its own texture unit.
   * Locations were resolved against THIS program, so index i lines up with
   * pointwise[i] by construction. Leaves unit 0 active, which the rest of the
   * renderer assumes.
   */
  function bindStackUniforms(lp: LayerProgram, pointwise: readonly ResolvedEffect[]): void {
    let lutUnit = 0
    pointwise.forEach((fx, i) => {
      const locs = lp.fx[i]
      if (locs) {
        for (const key of Object.keys(locs)) {
          const loc = locs[key]
          if (loc) gl.uniform1f(loc, fx.params[key] ?? 0)
        }
      }
      const ll = lp.lut[i]
      if (!ll) return
      const cube = getLut(fx.lut)
      const unit = LUT_UNIT0 + lutUnit++
      gl.activeTexture(gl.TEXTURE0 + unit)
      gl.bindTexture(gl.TEXTURE_3D, lutTextureFor(fx.lut, cube))
      gl.uniform1i(ll.tex, unit)
      const [kind, size] = lutInfo(cube)
      gl.uniform2f(ll.info, kind, size)
      gl.uniform3f(ll.min, cube?.domainMin[0] ?? 0, cube?.domainMin[1] ?? 0, cube?.domainMin[2] ?? 0)
      gl.uniform3f(ll.max, cube?.domainMax[0] ?? 1, cube?.domainMax[1] ?? 1, cube?.domainMax[2] ?? 1)
    })
    if (lutUnit > 0) gl.activeTexture(gl.TEXTURE0)
  }

  const blurLoc = {
    aPos: gl.getAttribLocation(blurProg, 'aPos'),
    uTex: gl.getUniformLocation(blurProg, 'uTex'),
    uDir: gl.getUniformLocation(blurProg, 'uDir'),
    uRadius: gl.getUniformLocation(blurProg, 'uRadius'),
  }
  const combineLoc = {
    aPos: gl.getAttribLocation(combineProg, 'aPos'),
    uFrom: gl.getUniformLocation(combineProg, 'uFrom'),
    uTo: gl.getUniformLocation(combineProg, 'uTo'),
    uProgress: gl.getUniformLocation(combineProg, 'uProgress'),
    uKind: gl.getUniformLocation(combineProg, 'uKind'),
    uSoft: gl.getUniformLocation(combineProg, 'uSoft'),
    uSeed: gl.getUniformLocation(combineProg, 'uSeed'),
    uAspect: gl.getUniformLocation(combineProg, 'uAspect'),
    uDither: gl.getUniformLocation(combineProg, 'uDither'),
  }
  const blitLoc = {
    aPos: gl.getAttribLocation(blitProg, 'aPos'),
    uTex: gl.getUniformLocation(blitProg, 'uTex'),
    uSeed: gl.getUniformLocation(blitProg, 'uSeed'),
    uDither: gl.getUniformLocation(blitProg, 'uDither'),
    uEncode: gl.getUniformLocation(blitProg, 'uEncode'),
    uCodeLut: gl.getUniformLocation(blitProg, 'uCodeLut'),
  }
  // The 256 codes in an sRGB texture, so that sampling texel k IS the GPU's own
  // decode of code k. Only the 16 bit composite's blit reads it.
  const codeLut = deepFormat !== null ? makeCodeLut() : null
  function makeCodeLut(): WebGLTexture {
    const tex = gl.createTexture()
    if (!tex) throw new Error('createTexture failed')
    const codes = new Uint8Array(256 * 4)
    for (let k = 0; k < 256; k++) codes.fill(k, k * 4, k * 4 + 3).fill(255, k * 4 + 3, k * 4 + 4)
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.SRGB8_ALPHA8, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, codes)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    return tex
  }
  const sharpenLoc = {
    aPos: gl.getAttribLocation(sharpenProg, 'aPos'),
    uTex: gl.getUniformLocation(sharpenProg, 'uTex'),
    uTexel: gl.getUniformLocation(sharpenProg, 'uTexel'),
    uAmount: gl.getUniformLocation(sharpenProg, 'uAmount'),
    uRadius: gl.getUniformLocation(sharpenProg, 'uRadius'),
  }
  const rgbSplitLoc = {
    aPos: gl.getAttribLocation(rgbSplitProg, 'aPos'),
    uTex: gl.getUniformLocation(rgbSplitProg, 'uTex'),
    uOffset: gl.getUniformLocation(rgbSplitProg, 'uOffset'),
  }
  const smearLoc = {
    aPos: gl.getAttribLocation(smearProg, 'aPos'),
    uTex: gl.getUniformLocation(smearProg, 'uTex'),
    uOffset: gl.getUniformLocation(smearProg, 'uOffset'),
    uZoom: gl.getUniformLocation(smearProg, 'uZoom'),
    uCenter: gl.getUniformLocation(smearProg, 'uCenter'),
    uTaps: gl.getUniformLocation(smearProg, 'uTaps'),
  }
  const glowLoc = {
    aPos: gl.getAttribLocation(glowProg, 'aPos'),
    uBase: gl.getUniformLocation(glowProg, 'uBase'),
    uBlur: gl.getUniformLocation(glowProg, 'uBlur'),
    uIntensity: gl.getUniformLocation(glowProg, 'uIntensity'),
    uThreshold: gl.getUniformLocation(glowProg, 'uThreshold'),
  }
  /**
   * ⛔ A LOOK'S PASSES ARE BUILT WHEN A LOOK FIRST NEEDS THEM, NEVER AT STARTUP,
   * 2026-10-07. The three of them used to link with the programs above, so every
   * preview and every export paid three blocking links for a project with no look
   * in it, and a driver that refused any one of them made createRenderer throw:
   * no preview and no export at all, for projects that never touch a look. Now
   * warm() starts one as soon as a sequence carries a look that needs it, the
   * first draw that needs it finishes it, and one that fails is said ONCE and its
   * pass is left out. The look still draws its colour; nothing else is touched.
   */
  function lazyPass<L>(
    name: string,
    fsSrc: string,
    locate: (prog: WebGLProgram) => L,
    failed = `the look ${name} pass did not build, so looks draw without it`,
  ): LazyPass<L> {
    let pending: WebGLProgram | null = null
    let built: PassProgram<L> | null | undefined
    return {
      start() {
        if (built === undefined && !pending) pending = startLink(fsSrc, FULL_VS)
      },
      get() {
        if (built !== undefined) return built
        // A context lost but not yet reported fails every build. That is the
        // loss, not this GPU refusing the pass: say nothing and keep nothing.
        // The renderer is dropped and built again once the context is back.
        if (gl.isContextLost()) return null
        const warmed = pending
        pending = null
        try {
          let prog: WebGLProgram
          if (warmed && gl.getProgramParameter(warmed, gl.LINK_STATUS)) prog = warmed
          else {
            // The blocking way, which is the one that throws with the driver's log.
            if (warmed) gl.deleteProgram(warmed)
            prog = link(gl, FULL_VS, fsSrc)
          }
          built = { prog, loc: locate(prog) }
        } catch (err) {
          built = null
          console.warn(`OL Premiere renderer: ${failed}`, err)
        }
        return built
      },
      dispose() {
        if (pending) gl.deleteProgram(pending)
        if (built) gl.deleteProgram(built.prog)
        pending = null
        built = undefined
      },
    }
  }
  const lookBrightPass = lazyPass('bright', LOOK_BRIGHT_FS, (prog) => ({
    aPos: gl.getAttribLocation(prog, 'aPos'),
    uTex: gl.getUniformLocation(prog, 'uTex'),
    uThreshold: gl.getUniformLocation(prog, 'uThreshold'),
    uSoftness: gl.getUniformLocation(prog, 'uSoftness'),
  }))
  const lookGlowPass = lazyPass('glow', LOOK_GLOW_FS, (prog) => ({
    aPos: gl.getAttribLocation(prog, 'aPos'),
    uBase: gl.getUniformLocation(prog, 'uBase'),
    uBlur: gl.getUniformLocation(prog, 'uBlur'),
    uTint: gl.getUniformLocation(prog, 'uTint'),
    uStrength: gl.getUniformLocation(prog, 'uStrength'),
    uLumaTint: gl.getUniformLocation(prog, 'uLumaTint'),
  }))
  const lookClarityPass = lazyPass('clarity', LOOK_CLARITY_FS, (prog) => ({
    aPos: gl.getAttribLocation(prog, 'aPos'),
    uBase: gl.getUniformLocation(prog, 'uBase'),
    uBlur: gl.getUniformLocation(prog, 'uBlur'),
    uAmount: gl.getUniformLocation(prog, 'uAmount'),
    uGrain: gl.getUniformLocation(prog, 'uGrain'),
    uGrainSize: gl.getUniformLocation(prog, 'uGrainSize'),
    uSeed: gl.getUniformLocation(prog, 'uSeed'),
    uFrame: gl.getUniformLocation(prog, 'uFrame'),
  }))
  // Not a look's pass, but built the same lazy way: only a layer with bars AND a
  // neighborhood effect ever draws it, so every other project never links it.
  const barsPass = lazyPass(
    'cinematic bars',
    CINEMATIC_BARS_FS,
    (prog) => ({
      aPos: gl.getAttribLocation(prog, 'aPos'),
      uSize: gl.getUniformLocation(prog, 'uSize'),
      uFrame: gl.getUniformLocation(prog, 'uFrame'),
    }),
    'the Cinematic Bars pass did not build, so bars on a layer with a blur or RGB Split are left out',
  )
  const blendModeLoc = {
    aPos: gl.getAttribLocation(blendModeProg, 'aPos'),
    uDst: gl.getUniformLocation(blendModeProg, 'uDst'),
    uSrc: gl.getUniformLocation(blendModeProg, 'uSrc'),
    uMode: gl.getUniformLocation(blendModeProg, 'uMode'),
    uSeed: gl.getUniformLocation(blendModeProg, 'uSeed'),
    uDither: gl.getUniformLocation(blendModeProg, 'uDither'),
  }

  // Reusable buffers: a per-layer quad (positions+UVs, rewritten each draw) and
  // a static full-screen triangle-pair for the post passes.
  const layerVbo = gl.createBuffer()
  const fullVbo = gl.createBuffer()
  if (!layerVbo || !fullVbo) throw new Error('createBuffer failed')
  gl.bindBuffer(gl.ARRAY_BUFFER, fullVbo)
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW)
  // Allocate the per-layer quad store ONCE (6 verts × 4 floats) and rewrite it
  // each draw with bufferSubData + a reused array, which avoids a per-layer per-frame
  // Float32Array allocation and VBO storage reallocation in the hot draw loop.
  gl.bindBuffer(gl.ARRAY_BUFFER, layerVbo)
  gl.bufferData(gl.ARRAY_BUFFER, 24 * 4, gl.DYNAMIC_DRAW)
  const layerVerts = new Float32Array(24)

  const layerVao = gl.createVertexArray()
  const fullVao = gl.createVertexArray()
  if (!layerVao || !fullVao) throw new Error('createVertexArray failed')

  // `mipmap` may be true ONLY for source textures that get generateMipmap after
  // every upload. A mipmap MIN_FILTER on a texture without a complete mip
  // chain is incomplete and samples opaque black (why destCapTex passes false).
  const setTexParams = (mipmap: boolean): void => {
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mipmap ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  }

  /**
   * A texture for CHANGING sources (video frames): re-uploaded each draw, with
   * texSubImage2D into storage it already has whenever it can.
   *
   * ⛔ ONE SHARED TEXTURE GAVE ITSELF NEW STORAGE TWICE A FRAME (PB-5, 2026-10-08).
   * A frame with two video layers of different upload sizes (a facecam over
   * gameplay, a picture in picture) re-sized it for each layer, mip chain and
   * all, sixty times a second; two different elements at one size (both sides
   * of a dissolve) did the same to the staging texture, since an element may
   * only write in place into what it allocated itself. So each layer playing at
   * once gets a texture of its own (and a staging texture of its own on the
   * preview's road), found again next frame by its source or its size.
   */
  interface LiveTex {
    tex: WebGLTexture
    /** Its storage size, -1 before the first upload. */
    w: number
    h: number
    /** The preview's staging texture for this one (fastSourceUpload), and what it holds. */
    stage: StageSlot
    /**
     * The direct (unstaged) upload's own record, by the same rule as the stage:
     * a video element writes in place only into what it allocated itself.
     */
    direct: StageState
    /**
     * The source it holds within ONE render() call only (cleared at its start:
     * a video's pixels move on between frames). Two layers drawing the same
     * picture in one frame (a clip over its own blurred background) upload it
     * once, not twice with two mip chains (PB-5).
     */
    holds: TexImageSource | null
    /** The source it was last filled from, in any frame. */
    last: TexImageSource | null
    /** The render() it was last used in. */
    usedIn: number
  }
  /** Layers that play at once: two sides of a dissolve, a facecam, a picture in picture. */
  const LIVE_TEX_CAP = 4
  /**
   * ⛔ THE TEXTURES ARE BOUNDED IN BYTES AND FREED WHEN IDLE (sweep review N4).
   * Four live textures of a 4K export, a mip chain each, were about 176 MB where
   * the one shared texture was 44. So a new one is made only while the ones alive
   * together stay under this (two at 4K, all four at 1080p and at the preview's
   * raster); beyond it a layer shares one, which is slower and never wrong. And
   * one no layer has drawn from for this many frames is freed, so the second
   * side of a dissolve does not stay in video memory after the dissolve.
   */
  const LIVE_TEX_BYTES_CAP = 96 * 1024 * 1024
  const LIVE_TEX_IDLE_FRAMES = 120
  const liveTex: LiveTex[] = []
  /** What one live texture of this size holds: its sRGB storage, the mip chain, and its RGBA8 stage on the preview's road. */
  const liveTexBytes = (w: number, h: number): number =>
    w > 0 && h > 0 ? w * h * 4 * (mipmapSources ? 4 / 3 : 1) + (fastUpload ? w * h * 4 : 0) : 0
  /** Counts render() calls, so a texture knows whether this frame has used it. */
  let renderSeq = 0

  // Per-source texture cache for STABLE sources: stills (<img>) and the cached
  // title/caption rasters (OffscreenCanvas). Their pixels never change between
  // frames, so once uploaded they're just re-BOUND, never re-uploaded. This is
  // the big playback win on caption-heavy timelines, where 10+ static title
  // layers were each re-uploading their whole texture every frame. Bounded LRU;
  // GL textures freed on eviction. VideoFrames/ImageBitmaps go to a LiveTex.
  const STABLE_TEX_CAP = 48
  const texCache = new Map<TexImageSource, { tex: WebGLTexture; w: number; h: number }>()

  // The staging path, see RendererOptions.fastSourceUpload.
  const fastUpload = options?.fastSourceUpload === true
  /** An RGBA8 staging texture and what it holds, as far as the CPU can know it. */
  interface StageSlot {
    tex: WebGLTexture | null
    state: StageState
  }
  const makeStageTex = (): WebGLTexture | null => {
    const t = gl.createTexture()
    if (t) {
      gl.bindTexture(gl.TEXTURE_2D, t)
      // LINEAR for the one case that samples (a stage of another size, see
      // STAGE_FS). The texel fetch every ordinary frame takes ignores filtering.
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    }
    return t
  }
  /** The stage the stills and titles go through (each changing source has its own, LiveTex). */
  const stillStage: StageSlot = { tex: fastUpload ? makeStageTex() : null, state: NO_STAGE }
  const stageFb = fastUpload ? gl.createFramebuffer() : null
  const stageProg = fastUpload ? link(gl, STAGE_VS, STAGE_FS) : null
  const stageLoc = stageProg ? gl.getUniformLocation(stageProg, 'uStage') : null
  const stageDstLoc = stageProg ? gl.getUniformLocation(stageProg, 'uDst') : null

  /**
   * Put `source` into the sRGB texture `dst` through an RGBA8 staging texture.
   * `allocate` sizes dst's storage first. Leaves the framebuffer, viewport,
   * program and blend state changed: callers bind their own target AFTER this.
   */
  function uploadThroughStage(
    dst: WebGLTexture,
    source: TexImageSource,
    texW: number,
    texH: number,
    allocate: boolean,
    slot: StageSlot,
  ): void {
    const stageTex = slot.tex
    gl.bindTexture(gl.TEXTURE_2D, stageTex)
    const plan = stageUpload(slot.state, source, texW, texH)
    if (plan.reuse) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, source)
    else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, source)
    slot.state = plan.next
    gl.bindTexture(gl.TEXTURE_2D, dst)
    if (allocate) gl.texImage2D(gl.TEXTURE_2D, 0, gl.SRGB8_ALPHA8, texW, texH, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
    gl.bindFramebuffer(gl.FRAMEBUFFER, stageFb)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, dst, 0)
    gl.viewport(0, 0, texW, texH)
    gl.disable(gl.BLEND)
    gl.useProgram(stageProg)
    gl.bindVertexArray(fullVao)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, stageTex)
    gl.uniform1i(stageLoc, 0)
    gl.uniform2f(stageDstLoc, texW, texH)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
    // Detach, so dst can be sampled and mipmapped without a feedback loop.
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0)
    gl.bindTexture(gl.TEXTURE_2D, dst)
  }

  /** Upload if needed, return the texture to bind. Skips upload for unchanged
   *  stills/titles. `cacheable` MUST be false for video frames: mediabunny decodes
   *  each frame into a FRESH OffscreenCanvas, so type-sniffing can't tell a reused
   *  title raster from a one-shot video frame, so the caller signals it from the layer. */
  function acquireTexture(source: TexImageSource, texW: number, texH: number, cacheable: boolean): WebGLTexture {
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
    if (cacheable) {
      const hit = texCache.get(source)
      if (hit && hit.w === texW && hit.h === texH) {
        texCache.delete(source)
        texCache.set(source, hit) // LRU touch
        return hit.tex
      }
      const tex = hit?.tex ?? gl.createTexture()!
      gl.bindTexture(gl.TEXTURE_2D, tex)
      if (!hit) setTexParams(mipmapSources)
      // An sRGB texture: the GPU decodes on every sample, so the LINEAR filter
      // and the mip chain filter light, not encoded numbers. The Lanczos taps
      // re-encode what they fetch (see the note above LANCZOS_COMMON_GLSL).
      if (fastUpload) uploadThroughStage(tex, source, texW, texH, true, stillStage)
      else gl.texImage2D(gl.TEXTURE_2D, 0, gl.SRGB8_ALPHA8, gl.RGBA, gl.UNSIGNED_BYTE, source)
      // Stable sources upload once, so the mip chain is built once and then
      // only re-bound. Cache hits above never pay for generateMipmap.
      if (mipmapSources) gl.generateMipmap(gl.TEXTURE_2D)
      texCache.delete(source)
      texCache.set(source, { tex, w: texW, h: texH })
      if (texCache.size > STABLE_TEX_CAP) {
        const oldest = texCache.keys().next().value as TexImageSource
        const e = texCache.get(oldest)
        if (e) gl.deleteTexture(e.tex)
        texCache.delete(oldest)
      }
      return tex
    }
    // CHANGING source: its own LiveTex; texSubImage2D avoids reallocating
    // storage when the frame size is unchanged (the common case across a clip).
    const e = liveTexFor(source, texW, texH)
    gl.bindTexture(gl.TEXTURE_2D, e.tex)
    if (source === e.holds && e.w === texW && e.h === texH) return e.tex
    if (fastUpload) {
      const allocate = e.w !== texW || e.h !== texH
      uploadThroughStage(e.tex, source, texW, texH, allocate, e.stage)
    } else {
      const plan = stageUpload(e.direct, source, texW, texH)
      if (plan.reuse) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, source)
      else gl.texImage2D(gl.TEXTURE_2D, 0, gl.SRGB8_ALPHA8, gl.RGBA, gl.UNSIGNED_BYTE, source)
      e.direct = plan.next
    }
    e.w = texW
    e.h = texH
    e.holds = source
    e.last = source
    // Every upload replaces level 0, so the chain must be re-derived each time
    // or the mip MIN_FILTER would sample stale (or missing) levels.
    if (mipmapSources) gl.generateMipmap(gl.TEXTURE_2D)
    return e.tex
  }

  /**
   * The texture a changing source goes into this frame. The one it filled last
   * frame, at this size (an element, or its scratch canvas, writes in place);
   * else one of this size no layer has used yet this frame (a decoded frame is
   * a new canvas every time); else a new one while there is room; else the one
   * used longest ago, given new storage. A layer is drawn before the next one is
   * uploaded, so sharing a texture inside a frame is never wrong, only slower.
   */
  function liveTexFor(source: TexImageSource, w: number, h: number): LiveTex {
    let e =
      liveTex.find((x) => x.last === source && x.w === w && x.h === h) ??
      liveTex.find((x) => x.w === w && x.h === h && x.usedIn !== renderSeq)
    const room =
      liveTex.length === 0 ||
      (liveTex.length < LIVE_TEX_CAP &&
        liveTex.reduce((n, x) => n + liveTexBytes(x.w, x.h), 0) + liveTexBytes(w, h) <= LIVE_TEX_BYTES_CAP)
    if (!e && room) {
      const tex = gl.createTexture()
      if (!tex) throw new Error('createTexture failed')
      gl.bindTexture(gl.TEXTURE_2D, tex)
      setTexParams(mipmapSources)
      e = {
        tex,
        w: -1,
        h: -1,
        stage: { tex: fastUpload ? makeStageTex() : null, state: NO_STAGE },
        direct: NO_STAGE,
        holds: null,
        last: null,
        usedIn: renderSeq,
      }
      liveTex.push(e)
    }
    e ??= liveTex.reduce((a, b) => (b.usedIn < a.usedIn ? b : a))
    e.usedIn = renderSeq
    return e
  }

  /** Free the LiveTex no layer has drawn from for a while. */
  function freeIdleLiveTex(): void {
    for (let i = liveTex.length - 1; i >= 0; i--) {
      const e = liveTex[i]
      if (renderSeq - e.usedIn <= LIVE_TEX_IDLE_FRAMES) continue
      gl.deleteTexture(e.tex)
      if (e.stage.tex) gl.deleteTexture(e.stage.tex)
      liveTex.splice(i, 1)
    }
  }

  /** Delete every LiveTex: the next frame that plays builds what it needs. */
  function dropLiveTex(): void {
    for (const e of liveTex) {
      gl.deleteTexture(e.tex)
      if (e.stage.tex) gl.deleteTexture(e.stage.tex)
    }
    liveTex.length = 0
  }

  // FBO pool, recreated when frame dims change. Sized to seq resolution.
  let fboW = 0
  let fboH = 0
  const pool: Fbo[] = []

  // Output-dither state for the frame currently being drawn, set once at the top
  // of render(). `ditherAmt` is 1 above HD and 0 below it (ditherRaster), and
  // every pass that writes the frame's FINAL target passes it through; passes
  // that write an intermediate FBO pass 0 and stay byte-identical to before.
  let ditherAmt = 0
  let ditherSeed = 0

  // Destination capture for the dest-sampling blend modes (overlay/soft light).
  // Sized to whatever target it last captured (canvas or seq-sized FBO).
  let destCapTex: WebGLTexture | null = null
  let destCapW = -1
  let destCapH = -1
  // Whether destCapTex currently holds the 16 bit format (it follows its target).
  let destCapDeep = false
  let destCapFb: WebGLFramebuffer | null = null

  function captureTarget(targetFb: WebGLFramebuffer | null, w: number, h: number): void {
    if (!destCapTex) {
      destCapTex = gl.createTexture()
      if (!destCapTex) throw new Error('createTexture failed')
      gl.bindTexture(gl.TEXTURE_2D, destCapTex)
      setTexParams(false) // sampled 1:1, never mipmapped (see setTexParams)
    }
    // ⛔ A 16 BIT TARGET CANNOT BE COPIED WITH copyTexImage2D INTO sRGB STORAGE:
    // the copy refuses to change encoding and leaves the capture stale, which
    // would blend overlay and soft light against an old frame. So it is copied
    // into a capture of its OWN format with a framebuffer blit, which is a
    // plain copy between equal formats. Only FBO targets are ever 16 bit.
    if (deepFormat !== null && targetFb !== null) {
      gl.bindTexture(gl.TEXTURE_2D, destCapTex)
      if (w !== destCapW || h !== destCapH || !destCapDeep) {
        gl.texImage2D(gl.TEXTURE_2D, 0, deepFormat, w, h, 0, gl.RGBA, gl.UNSIGNED_SHORT, null)
        destCapW = w
        destCapH = h
        destCapDeep = true
      }
      destCapFb ??= gl.createFramebuffer()
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, destCapFb)
      gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, destCapTex, 0)
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, targetFb)
      gl.blitFramebuffer(0, 0, w, h, 0, 0, w, h, gl.COLOR_BUFFER_BIT, gl.NEAREST)
      gl.bindFramebuffer(gl.FRAMEBUFFER, targetFb)
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, destCapTex)
      return
    }
    if (destCapDeep) {
      // Back to an 8 bit target: force the reallocating copy below.
      destCapW = -1
      destCapDeep = false
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, targetFb)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, destCapTex)
    if (w !== destCapW || h !== destCapH) {
      // The same sRGB storage as the target it copies, so a sample of it is light too.
      gl.copyTexImage2D(gl.TEXTURE_2D, 0, gl.SRGB8_ALPHA8, 0, 0, w, h, 0)
      destCapW = w
      destCapH = h
    } else {
      gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 0, 0, w, h)
    }
  }

  // Fixed-function blend for the modes that don't need to read the destination.
  // All inputs are premultiplied: multiply = dst*(src + 1 - srcA), screen =
  // src + dst*(1 - src), add = src + dst. Each is exact for opaque sources and
  // degrades gracefully with alpha.
  function setBlendForMode(mode: RenderLayer['blendMode']): void {
    if (mode === 'multiply') gl.blendFunc(gl.DST_COLOR, gl.ONE_MINUS_SRC_ALPHA)
    else if (mode === 'screen') gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_COLOR)
    else if (mode === 'add') gl.blendFunc(gl.ONE, gl.ONE)
    else gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
  }

  function makeFbo(w: number, h: number): Fbo {
    const tex = gl.createTexture()
    const fb = gl.createFramebuffer()
    if (!tex || !fb) throw new Error('FBO alloc failed')
    gl.bindTexture(gl.TEXTURE_2D, tex)
    // sRGB storage: blends land in linear light and the bytes stay perceptual.
    // Or, for the export, 16 bit linear light that does not round at all (see
    // RendererOptions.highPrecision). Both clamp to 0..1 on write and both
    // hand back light when sampled, so no shader can tell which it has.
    if (deepFormat !== null) gl.texImage2D(gl.TEXTURE_2D, 0, deepFormat, w, h, 0, gl.RGBA, gl.UNSIGNED_SHORT, null)
    else gl.texImage2D(gl.TEXTURE_2D, 0, gl.SRGB8_ALPHA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0)
    return { fb, tex }
  }

  // Grow the pool to hold at least `n` FBOs at the current dims.
  function ensurePool(w: number, h: number, n: number): void {
    if (w !== fboW || h !== fboH) {
      for (const f of pool) {
        gl.deleteFramebuffer(f.fb)
        gl.deleteTexture(f.tex)
      }
      pool.length = 0
      fboW = w
      fboH = h
    }
    while (pool.length < n) pool.push(makeFbo(w, h))
  }

  function bindFull(loc: number): void {
    gl.bindVertexArray(fullVao)
    gl.bindBuffer(gl.ARRAY_BUFFER, fullVbo)
    gl.enableVertexAttribArray(loc)
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0)
  }

  function clear(r: number, g: number, b: number, a: number): void {
    gl.clearColor(r, g, b, a)
    gl.clear(gl.COLOR_BUFFER_BIT)
  }

  /**
   * The camera shutter smear for this layer, or null when it barely moved.
   *
   * Worked out from where this SAME picture sits one shutter later. `resolve` hands
   * over the second transform and never any pixels, because it is resolution
   * independent on purpose; the quad is what turns a scale, a drift and a crop into
   * a distance a viewer can actually see. → engine/render/motionBlur.ts
   *
   * ⛔ IT IS COMPUTED BEFORE THE DRAW, NOT DURING IT. A smear is a neighborhood pass,
   * so it needs the layer isolated in its own FBO, and that decision is made before
   * anything is drawn. Deriving it inside `drawLayer` would find out too late.
   */
  function layerMotionSmear(
    layer: RenderLayer,
    source: TexImageSource,
    frameW: number,
    frameH: number,
  ): ResolvedEffect | null {
    if (!layer.transformAtShutter) return null
    const texW = sourceW(source)
    const texH = sourceH(source)
    if (texW <= 0 || texH <= 0) return null
    const at = computeQuad({ frameW, frameH, texW, texH, transform: layer.transform }).corners
    const soon = computeQuad({ frameW, frameH, texW, texH, transform: layer.transformAtShutter }).corners
    const smear = deriveMotionBlur(at, soon)
    if (!smear) return null
    const centre = quadCentre(at)
    return {
      type: 'motionSmear',
      params: {
        dxPx: smear.translatePx * Math.cos((smear.angleDeg * Math.PI) / 180),
        dyPx: smear.translatePx * Math.sin((smear.angleDeg * Math.PI) / 180),
        // The growth as a FRACTION of the quad's own radius, which is what the shader
        // divides by. Off the quad rather than the frame, so a 4K sequence and a 1080
        // one smear the same punch by the same amount of PICTURE.
        zoom: smear.radialPx / Math.max(1, quadRadius(at, centre)),
        cx: centre[0] / frameW,
        cy: centre[1] / frameH,
      },
    }
  }

  // Draw one layer (transform + crop + filters, premultiplied) into the CURRENT
  // framebuffer. Alpha-over blend must already be set by the caller.
  /**
   * The texture a layer draws from, uploaded if it needs to be. Called BEFORE the
   * caller binds its target: the staging upload (fastSourceUpload) draws a pass
   * of its own, and a target bound first would be lost under it.
   */
  function layerTexture(layer: RenderLayer, source: TexImageSource): WebGLTexture | null {
    const texW = sourceW(source)
    const texH = sourceH(source)
    if (texW <= 0 || texH <= 0) return null
    // Only genuinely-reused sources are cacheable: a title/caption raster (a
    // stable OffscreenCanvas) or a still <img>. VIDEO frames are a fresh
    // OffscreenCanvas each frame: never cache them, or the LRU floods with
    // one-shot full-res textures (VRAM blowup on 4K export). Signalled from the
    // layer, not the source type (both are OffscreenCanvas).
    const cacheable =
      layer.title !== undefined || (typeof HTMLImageElement !== 'undefined' && source instanceof HTMLImageElement)
    return acquireTexture(source, texW, texH, cacheable)
  }

  function drawLayer(
    layer: RenderLayer,
    source: TexImageSource,
    tex: WebGLTexture,
    frameW: number,
    frameH: number,
    dither: number,
    barsLast = false,
  ): void {
    const texW = sourceW(source)
    const texH = sourceH(source)

    const { corners } = computeQuad({ frameW, frameH, texW, texH, transform: layer.transform })
    const uv = cropUV(layer.transform.cropT, layer.transform.cropR, layer.transform.cropB, layer.transform.cropL)
    // Interleaved pos(x,y) + uv(u,v) for TL,TR,BR then TL,BR,BL (two triangles).
    // A flipped layer swaps which edge of the picture each side reads.
    const [tl, tr, br, bl] = corners
    const { left: uL, right: uR } = edgeU(uv, layer.transform.flipH)
    const v = layerVerts
    v[0] = tl[0]; v[1] = tl[1]; v[2] = uL; v[3] = uv.v0
    v[4] = tr[0]; v[5] = tr[1]; v[6] = uR; v[7] = uv.v0
    v[8] = br[0]; v[9] = br[1]; v[10] = uR; v[11] = uv.v1
    v[12] = tl[0]; v[13] = tl[1]; v[14] = uL; v[15] = uv.v0
    v[16] = br[0]; v[17] = br[1]; v[18] = uR; v[19] = uv.v1
    v[20] = bl[0]; v[21] = bl[1]; v[22] = uL; v[23] = uv.v1

    // `barsLast`: the layer has a neighborhood pass, so its bars are drawn after it.
    const pointwise = layerPointwise(layer.effects, barsLast)
    // Resized layers sample through a Lanczos filter instead of the hardware
    // bilinear / mip lookup. Decided per DRAW from the quad the transform just produced, so a
    // keyframed zoom picks the right filter on every frame it crosses 1:1, and
    // from the SEQUENCE raster (frameW/frameH), never the canvas, so the preview
    // and the export take the same branch on the same clip.
    const filter = layerFilter(quadScale(corners, uv, texW, texH), frameW, frameH)
    const lp = getLayerProgram(pointwise, !!layer.mask, filter)

    gl.useProgram(lp.prog)
    gl.bindVertexArray(layerVao)
    gl.bindBuffer(gl.ARRAY_BUFFER, layerVbo)
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, v)
    gl.enableVertexAttribArray(lp.aPos)
    gl.vertexAttribPointer(lp.aPos, 2, gl.FLOAT, false, 16, 0)
    gl.enableVertexAttribArray(lp.aUV)
    gl.vertexAttribPointer(lp.aUV, 2, gl.FLOAT, false, 16, 8)

    gl.uniform2f(lp.uFrame, frameW, frameH)
    gl.uniform1i(lp.uTex, 0)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.uniform1f(lp.uOpacity, clamp01(layer.opacity))
    gl.uniform4f(lp.uUVRect, uv.u0, uv.v0, uv.u1, uv.v1)
    // ⛔ SET ON EVERY DRAW, NEVER CONDITIONALLY. Uniforms are per-PROGRAM
    // state, so a framed layer that left a box behind would clip the next
    // unframed layer that happens to reuse the same compiled stack program:
    // one clip with an inner ratio would silently crop a different clip that
    // has none. The zero width is what means "the whole frame".
    const cb = layer.transform.frame
    gl.uniform4f(lp.uContentBox, cb?.x ?? 0, cb?.y ?? 0, cb?.w ?? 0, cb?.h ?? 0)
    if (lp.uSeed) gl.uniform1f(lp.uSeed, layer.frameSeed)
    // Set on EVERY draw, never conditionally: uniforms are per-program state, so
    // a final-target draw that left uDither at 1 would dither the next
    // intermediate draw that reuses the same compiled stack program.
    if (lp.uDither) gl.uniform1f(lp.uDither, dither)
    if (layer.mask && lp.mask) {
      const m = layer.mask
      gl.uniform2f(lp.mask.center, m.cx, m.cy)
      gl.uniform2f(lp.mask.radius, Math.max(m.rx, 1e-4), Math.max(m.ry, 1e-4))
      gl.uniform1f(lp.mask.feather, m.feather)
      gl.uniform1i(lp.mask.kind, m.kind === 'ellipse' ? 1 : 0)
      gl.uniform1f(lp.mask.invert, m.invert ? 1 : 0)
    }
    // Bind this draw's effect params (and any LUT tables).
    bindStackUniforms(lp, pointwise)
    gl.drawArrays(gl.TRIANGLES, 0, 6)
  }

  // Separable gaussian on `srcFbo` into a scratch and back; result left in
  // srcFbo. radiusPx is in OUTPUT px (== seq px since FBO is seq-sized). A radius
  // past one pass's reach is drawn as several rounds (blurPlan.ts), so a look's
  // glow keeps its size against the frame at 4K; up to 64 px it is ONE round,
  // exactly as it always was.
  function blurFbo(srcFbo: Fbo, scratch: Fbo, radiusPx: number): void {
    const plan = blurPlan(radiusPx)
    gl.useProgram(blurProg)
    bindFull(blurLoc.aPos)
    gl.uniform1i(blurLoc.uTex, 0)
    gl.activeTexture(gl.TEXTURE0)
    gl.disable(gl.BLEND)

    for (let round = 0; round < plan.passes; round++) {
      // Horizontal: srcFbo -> scratch.
      gl.bindFramebuffer(gl.FRAMEBUFFER, scratch.fb)
      gl.viewport(0, 0, fboW, fboH)
      gl.bindTexture(gl.TEXTURE_2D, srcFbo.tex)
      gl.uniform2f(blurLoc.uDir, 1 / fboW, 0)
      gl.uniform1f(blurLoc.uRadius, plan.radiusPx)
      gl.drawArrays(gl.TRIANGLES, 0, 3)

      // Vertical: scratch -> srcFbo.
      gl.bindFramebuffer(gl.FRAMEBUFFER, srcFbo.fb)
      gl.viewport(0, 0, fboW, fboH)
      gl.bindTexture(gl.TEXTURE_2D, scratch.tex)
      gl.uniform2f(blurLoc.uDir, 0, 1 / fboH)
      gl.uniform1f(blurLoc.uRadius, plan.radiusPx)
      gl.drawArrays(gl.TRIANGLES, 0, 3)
    }
  }

  // Directional smear: the SAME separable-blur program run twice along one
  // axis (half radius each ≈ a triangular kernel), so no new shader and the
  // result lands back in srcFbo exactly like blurFbo.
  function directionalBlurFbo(srcFbo: Fbo, scratch: Fbo, angleRad: number, radiusPx: number): void {
    const r = Math.min(radiusPx, MAX_BLUR_PX)
    gl.useProgram(blurProg)
    bindFull(blurLoc.aPos)
    gl.uniform1i(blurLoc.uTex, 0)
    gl.activeTexture(gl.TEXTURE0)
    const dx = Math.cos(angleRad) / fboW
    const dy = Math.sin(angleRad) / fboH

    gl.bindFramebuffer(gl.FRAMEBUFFER, scratch.fb)
    gl.viewport(0, 0, fboW, fboH)
    gl.disable(gl.BLEND)
    gl.bindTexture(gl.TEXTURE_2D, srcFbo.tex)
    gl.uniform2f(blurLoc.uDir, dx, dy)
    gl.uniform1f(blurLoc.uRadius, r / 2)
    gl.drawArrays(gl.TRIANGLES, 0, 3)

    gl.bindFramebuffer(gl.FRAMEBUFFER, srcFbo.fb)
    gl.viewport(0, 0, fboW, fboH)
    gl.bindTexture(gl.TEXTURE_2D, scratch.tex)
    gl.uniform2f(blurLoc.uDir, dx, dy)
    gl.uniform1f(blurLoc.uRadius, r / 2)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
  }

  // Single-pass unsharp mask into scratch, copied back so the result lands in
  // srcFbo like every neighborhood pass.
  function sharpenFbo(srcFbo: Fbo, scratch: Fbo, amount: number, radiusPx: number): void {
    gl.useProgram(sharpenProg)
    bindFull(sharpenLoc.aPos)
    gl.uniform1i(sharpenLoc.uTex, 0)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindFramebuffer(gl.FRAMEBUFFER, scratch.fb)
    gl.viewport(0, 0, fboW, fboH)
    gl.disable(gl.BLEND)
    gl.bindTexture(gl.TEXTURE_2D, srcFbo.tex)
    gl.uniform2f(sharpenLoc.uTexel, 1 / fboW, 1 / fboH)
    gl.uniform1f(sharpenLoc.uAmount, amount)
    gl.uniform1f(sharpenLoc.uRadius, Math.min(Math.max(radiusPx, 0), 8))
    gl.drawArrays(gl.TRIANGLES, 0, 3)
    gl.bindFramebuffer(gl.FRAMEBUFFER, srcFbo.fb)
    gl.viewport(0, 0, fboW, fboH)
    blitFbo(scratch)
  }

  // RGB split: one pass into scratch, copied back, exactly like sharpen. The offset
  // is in sequence px with y DOWN; the FBO's v runs UP the screen (the layer
  // vertex shader flips y), so the v half of the offset is negated.
  function rgbSplitFbo(srcFbo: Fbo, scratch: Fbo, dxPx: number, dyPx: number): void {
    gl.useProgram(rgbSplitProg)
    bindFull(rgbSplitLoc.aPos)
    gl.uniform1i(rgbSplitLoc.uTex, 0)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindFramebuffer(gl.FRAMEBUFFER, scratch.fb)
    gl.viewport(0, 0, fboW, fboH)
    gl.disable(gl.BLEND)
    gl.bindTexture(gl.TEXTURE_2D, srcFbo.tex)
    gl.uniform2f(rgbSplitLoc.uOffset, dxPx / fboW, -dyPx / fboH)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
    gl.bindFramebuffer(gl.FRAMEBUFFER, srcFbo.fb)
    gl.viewport(0, 0, fboW, fboH)
    blitFbo(scratch)
  }

  /**
   * One pass, one bounce through scratch, exactly like sharpen.
   *
   * Taps scale with how far the picture actually travelled: a two pixel drift needs
   * three samples and a sixty pixel whip needs all of them. Fixing the count high
   * would pay for a whip on every gentle push, and fixing it low bands a fast one
   * into visible steps.
   */
  function motionSmearFbo(
    srcFbo: Fbo,
    scratch: Fbo,
    dxPx: number,
    dyPx: number,
    zoom: number,
    cx: number,
    cy: number,
  ): void {
    const travelPx = Math.max(Math.abs(dxPx), Math.abs(dyPx), Math.abs(zoom) * Math.max(fboW, fboH) * 0.5)
    const taps = Math.max(2, Math.min(MAX_SMEAR_TAPS, Math.ceil(travelPx / 2)))
    gl.useProgram(smearProg)
    bindFull(smearLoc.aPos)
    gl.uniform1i(smearLoc.uTex, 0)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindFramebuffer(gl.FRAMEBUFFER, scratch.fb)
    gl.viewport(0, 0, fboW, fboH)
    gl.disable(gl.BLEND)
    gl.bindTexture(gl.TEXTURE_2D, srcFbo.tex)
    // ⛔ THE Y FLIP LIVES HERE AND NOWHERE ELSE. The params arrive in SEQUENCE pixel
    // space, y DOWN, which is what `computeQuad` and every keyframe speak. FBO
    // textures in this renderer are bottom-row-first, so vUV is y UP (see FULL_VS).
    // Getting this wrong smears a punch up-left instead of up-right, which looks
    // plausible in a still and wrong the moment it plays.
    gl.uniform2f(smearLoc.uOffset, dxPx / fboW, -dyPx / fboH)
    gl.uniform1f(smearLoc.uZoom, zoom)
    gl.uniform2f(smearLoc.uCenter, cx, 1 - cy)
    gl.uniform1i(smearLoc.uTaps, taps)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
    gl.bindFramebuffer(gl.FRAMEBUFFER, srcFbo.fb)
    gl.viewport(0, 0, fboW, fboH)
    blitFbo(scratch)
  }

  // Glow: copy the layer into `extra`, blur it there, then additively combine
  // the bright-passed blur with the original. Needs a third seq-sized FBO.
  function glowFbo(
    srcFbo: Fbo,
    scratch: Fbo,
    extra: Fbo,
    radiusPx: number,
    intensity: number,
    threshold: number,
  ): void {
    gl.activeTexture(gl.TEXTURE0)
    gl.bindFramebuffer(gl.FRAMEBUFFER, extra.fb)
    gl.viewport(0, 0, fboW, fboH)
    gl.disable(gl.BLEND)
    blitFbo(srcFbo)
    blurFbo(extra, scratch, radiusPx)

    gl.useProgram(glowProg)
    bindFull(glowLoc.aPos)
    gl.bindFramebuffer(gl.FRAMEBUFFER, scratch.fb)
    gl.viewport(0, 0, fboW, fboH)
    gl.disable(gl.BLEND)
    gl.uniform1i(glowLoc.uBase, 0)
    gl.uniform1i(glowLoc.uBlur, 1)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, srcFbo.tex)
    gl.activeTexture(gl.TEXTURE1)
    gl.bindTexture(gl.TEXTURE_2D, extra.tex)
    gl.uniform1f(glowLoc.uIntensity, intensity)
    gl.uniform1f(glowLoc.uThreshold, threshold)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindFramebuffer(gl.FRAMEBUFFER, srcFbo.fb)
    gl.viewport(0, 0, fboW, fboH)
    blitFbo(scratch)
  }

  /**
   * A look's halation or bloom: bright pass into `extra`, blur it there, screen it
   * back over the layer through `scratch`. Radius arrives as a fraction of the
   * frame's short side, and blurFbo draws any radius (several rounds past 64 px,
   * blurPlan.ts), so the glow is the same size against the frame at 1080 and at 4K.
   * Preview and export agree, because both blur the same sequence sized FBO.
   */
  function lookGlowFbo(srcFbo: Fbo, scratch: Fbo, p: Record<string, number>): void {
    const bright = lookBrightPass.get()
    const glow = lookGlowPass.get()
    if (!bright || !glow) return
    // Glow's third FBO (see applyNeighborhood), free on the same paths.
    ensurePool(fboW, fboH, 5)
    const extra = pool[4]
    gl.activeTexture(gl.TEXTURE0)
    gl.useProgram(bright.prog)
    bindFull(bright.loc.aPos)
    gl.bindFramebuffer(gl.FRAMEBUFFER, extra.fb)
    gl.viewport(0, 0, fboW, fboH)
    gl.disable(gl.BLEND)
    gl.uniform1i(bright.loc.uTex, 0)
    gl.bindTexture(gl.TEXTURE_2D, srcFbo.tex)
    gl.uniform1f(bright.loc.uThreshold, p.threshold ?? 0.9)
    gl.uniform1f(bright.loc.uSoftness, p.softness ?? 0.1)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
    blurFbo(extra, scratch, (p.radius ?? 0) * Math.min(fboW, fboH))

    gl.useProgram(glow.prog)
    bindFull(glow.loc.aPos)
    gl.bindFramebuffer(gl.FRAMEBUFFER, scratch.fb)
    gl.viewport(0, 0, fboW, fboH)
    gl.disable(gl.BLEND)
    gl.uniform1i(glow.loc.uBase, 0)
    gl.uniform1i(glow.loc.uBlur, 1)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, srcFbo.tex)
    gl.activeTexture(gl.TEXTURE1)
    gl.bindTexture(gl.TEXTURE_2D, extra.tex)
    gl.uniform3f(glow.loc.uTint, p.tintR ?? 1, p.tintG ?? 1, p.tintB ?? 1)
    gl.uniform1f(glow.loc.uStrength, p.strength ?? 0)
    gl.uniform1f(glow.loc.uLumaTint, p.lumaTint ?? 0)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindFramebuffer(gl.FRAMEBUFFER, srcFbo.fb)
    gl.viewport(0, 0, fboW, fboH)
    blitFbo(scratch)
  }

  /**
   * A look's clarity: copy into `extra`, blur it wide, add the detail back through
   * `scratch`, then the look's grain on top (see LOOK_CLARITY_FS). `seed` is the
   * frame the colour pass would have grained with, so the noise is the same.
   */
  function lookClarityFbo(srcFbo: Fbo, scratch: Fbo, p: Record<string, number>, seed: number): void {
    const clarity = lookClarityPass.get()
    if (!clarity) return
    ensurePool(fboW, fboH, 5)
    const extra = pool[4]
    gl.activeTexture(gl.TEXTURE0)
    gl.bindFramebuffer(gl.FRAMEBUFFER, extra.fb)
    gl.viewport(0, 0, fboW, fboH)
    gl.disable(gl.BLEND)
    blitFbo(srcFbo)
    blurFbo(extra, scratch, (p.radius ?? 0.015) * Math.min(fboW, fboH))

    gl.useProgram(clarity.prog)
    bindFull(clarity.loc.aPos)
    gl.bindFramebuffer(gl.FRAMEBUFFER, scratch.fb)
    gl.viewport(0, 0, fboW, fboH)
    gl.disable(gl.BLEND)
    gl.uniform1i(clarity.loc.uBase, 0)
    gl.uniform1i(clarity.loc.uBlur, 1)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, srcFbo.tex)
    gl.activeTexture(gl.TEXTURE1)
    gl.bindTexture(gl.TEXTURE_2D, extra.tex)
    gl.uniform1f(clarity.loc.uAmount, p.amount ?? 0)
    // Set on every draw, never conditionally: uniforms are per program, and a look
    // with no grain after a grained one must not inherit its grain.
    gl.uniform1f(clarity.loc.uGrain, p.grain ?? 0)
    gl.uniform1f(clarity.loc.uGrainSize, p.grainSize ?? 1.6)
    gl.uniform1f(clarity.loc.uSeed, seed)
    gl.uniform2f(clarity.loc.uFrame, fboW, fboH)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindFramebuffer(gl.FRAMEBUFFER, srcFbo.fb)
    gl.viewport(0, 0, fboW, fboH)
    blitFbo(scratch)
  }

  /**
   * Cinematic Bars as the layer's LAST pass: the keep factor multiplied into the
   * layer FBO's premultiplied colour, alpha untouched, in place (no scratch, no
   * copy back). Only this layer's FBO is touched, so no other layer, title or
   * caption is barred. A bar of nothing is not drawn.
   */
  function barsFbo(fbo: Fbo, sizePct: number, frameW: number, frameH: number): void {
    if (sizePct / 100 < 0.0001) return
    const bars = barsPass.get()
    if (!bars) return
    gl.useProgram(bars.prog)
    bindFull(bars.loc.aPos)
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo.fb)
    gl.viewport(0, 0, fboW, fboH)
    gl.enable(gl.BLEND)
    gl.blendFuncSeparate(gl.ZERO, gl.SRC_COLOR, gl.ZERO, gl.ONE)
    gl.uniform1f(bars.loc.uSize, sizePct)
    gl.uniform2f(bars.loc.uFrame, frameW, frameH)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
  }

  /**
   * Run one neighborhood effect over the layer's isolated FBO. Result is left
   * in `fbo`. These run AFTER the pointwise chain (which already premultiplied
   * alpha), in stack order. `seed` is the frame index the layer's pointwise
   * pass bound as uSeed, for a pass that lays down noise of its own.
   */
  function applyNeighborhood(fx: ResolvedEffect, fbo: Fbo, scratch: Fbo, seed: number): void {
    if (fx.type === 'gaussianBlur') {
      const r = fx.params.blur ?? 0
      if (r > 0) blurFbo(fbo, scratch, r)
    } else if (fx.type === 'directionalBlur') {
      const strength = fx.params.strength ?? 0
      if (strength > 0.005) {
        const angle = ((fx.params.angleDeg ?? 0) * Math.PI) / 180
        directionalBlurFbo(fbo, scratch, angle, strength * MAX_BLUR_PX)
      }
    } else if (fx.type === 'motionSmear') {
      const dxPx = fx.params.dxPx ?? 0
      const dyPx = fx.params.dyPx ?? 0
      const zoom = fx.params.zoom ?? 0
      // The floor already ran in deriveMotionBlur; this second one is the guard
      // against a project file that carries a smear of nothing, which would cost a
      // full pass to change no pixels.
      if (Math.abs(dxPx) > 0.5 || Math.abs(dyPx) > 0.5 || Math.abs(zoom) > 0.0005) {
        motionSmearFbo(fbo, scratch, dxPx, dyPx, zoom, fx.params.cx ?? 0.5, fx.params.cy ?? 0.5)
      }
    } else if (fx.type === 'rgbSplit') {
      const amount = fx.params.amount ?? 0
      if (amount > 0.01) {
        const o = rgbSplitOffsets(amount, fx.params.angleDeg ?? 0)
        rgbSplitFbo(fbo, scratch, o.dx, o.dy)
      }
    } else if (fx.type === 'sharpen') {
      const amount = fx.params.amount ?? 0
      if (amount > 0.001) sharpenFbo(fbo, scratch, amount, fx.params.radius ?? 1)
    } else if (fx.type === 'glow') {
      const intensity = fx.params.intensity ?? 0
      if (intensity > 0.001) {
        // Glow holds a blurred copy alongside the original, so it needs a third
        // seq-sized FBO beyond the (fbo, scratch) pair every pass gets. Grown
        // lazily: projects without glow never pay for it. pool[4] is free in
        // both the layer path (uses 2,3) and the transition path (uses 0-3).
        ensurePool(fboW, fboH, 5)
        glowFbo(fbo, scratch, pool[4], fx.params.radius ?? 24, intensity, fx.params.threshold ?? 0.6)
      }
    } else if (fx.type === 'lookGlow') {
      // Same third FBO as Glow, for the same reason, and free on the same paths;
      // grown inside, once the pass is known to have built. The floor is the one
      // lookCompanions holds, so a pass it hands over is a pass that draws.
      if ((fx.params.strength ?? 0) > PASS_FLOOR) lookGlowFbo(fbo, scratch, fx.params)
    } else if (fx.type === 'lookClarity') {
      // It also lays the look's grain down, so it runs for either.
      if ((fx.params.amount ?? 0) > PASS_FLOOR || (fx.params.grain ?? 0) > PASS_FLOOR) {
        lookClarityFbo(fbo, scratch, fx.params, seed)
      }
    }
  }

  // Composite one layer op. When the stack has neighborhood effects (blur), the
  // layer is drawn into its own FBO first so the effect cannot bleed into its
  // siblings, then blitted over the target. Otherwise it draws straight through.
  function compositeLayer(
    layer: RenderLayer,
    source: TexImageSource,
    frameW: number,
    frameH: number,
    targetFb: WebGLFramebuffer | null,
    layerFbo: Fbo,
    scratch: Fbo,
  ): void {
    // His own effects first, then the shutter smear LAST, because a camera blurs the
    // finished picture: a glow or a grain applied after the smear would come out
    // razor sharp on top of a moving frame, which is the giveaway.
    const smear = layerMotionSmear(layer, source, frameW, frameH)
    const post = layer.effects.filter(isNeighborhood)
    if (smear) post.push(smear)
    const mode = layer.blendMode
    // Overlay/soft light must read the destination, so they always take the
    // isolated-FBO path even without neighborhood effects.
    // `invert` joins the dest-sampling modes because it is defined against
    // what is already composited beneath it: the isolated-FBO path is what
    // captures the target so the shader can read it.
    const needsDestSample = mode === 'overlay' || mode === 'softLight' || mode === 'invert'
    // A null target IS the frame he keeps (the canvas, which export reads back).
    // Anything else here is a transition side or the adjustment accumulator, both
    // of which get dithered later by whichever pass writes the canvas.
    const outDither = targetFb === null ? ditherAmt : 0
    const tex = layerTexture(layer, source)
    if (!tex) return
    if (post.length > 0 || needsDestSample) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, layerFbo.fb)
      gl.viewport(0, 0, fboW, fboH)
      gl.disable(gl.BLEND)
      clear(0, 0, 0, 0)
      // Blend within the layer FBO with premultiplied over onto transparent.
      gl.enable(gl.BLEND)
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
      // Bars are the last thing on the layer, after every neighborhood pass and the
      // shutter smear: out of the layer shader here, a pass of their own below.
      drawLayer(layer, source, tex, frameW, frameH, 0, post.length > 0)
      for (const fx of post) applyNeighborhood(fx, layerFbo, scratch, layer.frameSeed)
      if (post.length > 0) {
        for (const fx of layer.effects) if (isBars(fx)) barsFbo(layerFbo, fx.params.size ?? 0, frameW, frameH)
      }
      // The target may be a seq-sized transition FBO (fboW×fboH), NOT the
      // canvas. Sizing the viewport to the canvas would draw into only a
      // sub-rect of that FBO (the transition-preview bug).
      const tw = targetFb ? fboW : gl.canvas.width
      const th = targetFb ? fboH : gl.canvas.height
      if (needsDestSample) {
        // Capture what's on the target, then compute the blend full-screen.
        captureTarget(targetFb, tw, th)
        gl.bindFramebuffer(gl.FRAMEBUFFER, targetFb)
        gl.viewport(0, 0, tw, th)
        gl.disable(gl.BLEND)
        gl.useProgram(blendModeProg)
        bindFull(blendModeLoc.aPos)
        gl.uniform1i(blendModeLoc.uDst, 0)
        gl.uniform1i(blendModeLoc.uSrc, 1)
        gl.activeTexture(gl.TEXTURE0)
        gl.bindTexture(gl.TEXTURE_2D, destCapTex!)
        gl.activeTexture(gl.TEXTURE1)
        gl.bindTexture(gl.TEXTURE_2D, layerFbo.tex)
        // ⛔ THREE-WAY, AND THE TWO-WAY VERSION MISCOMPILES IN SILENCE. Leaving this
        // as `? 0 : 1` renders every inverted title as SOFT LIGHT, in preview and
        // in the export alike, with no type error, no runtime error and nothing in
        // the golden e2e to catch it. Any test for this feature asserts the NUMBER.
        gl.uniform1i(blendModeLoc.uMode, mode === 'overlay' ? 0 : mode === 'softLight' ? 1 : 2)
        if (blendModeLoc.uSeed) gl.uniform1f(blendModeLoc.uSeed, layer.frameSeed)
        if (blendModeLoc.uDither) gl.uniform1f(blendModeLoc.uDither, outDither)
        gl.drawArrays(gl.TRIANGLES, 0, 3)
        gl.activeTexture(gl.TEXTURE0)
      } else {
        gl.bindFramebuffer(gl.FRAMEBUFFER, targetFb)
        gl.viewport(0, 0, tw, th)
        gl.enable(gl.BLEND)
        setBlendForMode(mode)
        blitFbo(layerFbo, outDither)
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
      }
    } else {
      // Fast path: draw straight onto the target. Same viewport note as above.
      gl.bindFramebuffer(gl.FRAMEBUFFER, targetFb)
      gl.viewport(0, 0, targetFb ? fboW : gl.canvas.width, targetFb ? fboH : gl.canvas.height)
      gl.enable(gl.BLEND)
      setBlendForMode(mode)
      drawLayer(layer, source, tex, frameW, frameH, outDither)
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
    }
  }

  // Render a layer, fully composited on opaque black, into `dst` (for transitions).
  function renderSideToFbo(
    layer: RenderLayer,
    source: TexImageSource | null,
    frameW: number,
    frameH: number,
    dst: Fbo,
    layerFbo: Fbo,
    scratch: Fbo,
  ): void {
    gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fb)
    gl.viewport(0, 0, fboW, fboH)
    gl.disable(gl.BLEND)
    // TRANSPARENT base, not opaque black: a transition on an upper track must
    // let LOWER tracks show through wherever its clips don't cover (e.g. a
    // scaled PIP over a full-frame background). Dip solids stay opaque (alpha 1)
    // where they apply, so dips still read; only the uncovered area is see-through.
    clear(0, 0, 0, 0)
    if (!source) return
    // Blend modes composite against the tracks BELOW, but a transition side is
    // isolated on transparent, where multiply/overlay against nothing would black
    // out or vanish the clip mid-transition. Flatten to normal inside sides.
    const flat = layer.blendMode !== 'normal' ? { ...layer, blendMode: 'normal' as const } : layer
    compositeLayer(flat, source, frameW, frameH, dst.fb, layerFbo, scratch)
  }

  /**
   * Copy a premultiplied FBO through. `dither` is 0 for the scratch bounces
   * inside sharpen/glow (those write another intermediate FBO and must stay the
   * exact copy they were) and `ditherAmt` for the two blits that land on the
   * frame's final target.
   */
  function blitFbo(fbo: Fbo, dither = 0, encode = 0): void {
    gl.useProgram(blitProg)
    bindFull(blitLoc.aPos)
    gl.uniform1i(blitLoc.uTex, 0)
    if (blitLoc.uSeed) gl.uniform1f(blitLoc.uSeed, ditherSeed)
    if (blitLoc.uDither) gl.uniform1f(blitLoc.uDither, dither)
    if (blitLoc.uEncode) gl.uniform1f(blitLoc.uEncode, encode)
    if (codeLut) {
      gl.activeTexture(gl.TEXTURE1)
      gl.bindTexture(gl.TEXTURE_2D, codeLut)
      gl.uniform1i(blitLoc.uCodeLut, 1)
    }
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, fbo.tex)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
  }

  function drawTransition(
    op: Extract<RenderOp, { type: 'transition' }>,
    tex: TextureSource,
    frameW: number,
    frameH: number,
    targetFb: WebGLFramebuffer | null,
  ): void {
    // FBOs: 0=from-composited, 1=to-composited, 2=layer scratch, 3=blur scratch.
    // render() already sized the pool for this frame; only the COUNT matters
    // here, so pass the current dims rather than resizing back to the sequence.
    ensurePool(fboW, fboH, 4)
    const fromFbo = pool[0]
    const toFbo = pool[1]
    const layerFbo = pool[2]
    const scratch = pool[3]
    const fromSrc = tex(op.from)
    const toSrc = tex(op.to)
    renderSideToFbo(op.from, fromSrc, frameW, frameH, fromFbo, layerFbo, scratch)
    renderSideToFbo(op.to, toSrc, frameW, frameH, toFbo, layerFbo, scratch)

    // Combine into the target (canvas, or the accumulation FBO when the frame
    // has adjustment layers), OVER whatever lower tracks were already drawn.
    // The combined sides are premultiplied (transparent where neither clip
    // covers), so premultiplied-over compositing lets those lower tracks show.
    gl.bindFramebuffer(gl.FRAMEBUFFER, targetFb)
    gl.viewport(0, 0, targetFb ? fboW : gl.canvas.width, targetFb ? fboH : gl.canvas.height)
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
    gl.useProgram(combineProg)
    bindFull(combineLoc.aPos)
    gl.uniform1i(combineLoc.uFrom, 0)
    gl.uniform1i(combineLoc.uTo, 1)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, fromFbo.tex)
    gl.activeTexture(gl.TEXTURE1)
    gl.bindTexture(gl.TEXTURE_2D, toFbo.tex)
    gl.uniform1f(
      combineLoc.uProgress,
      progressWithSides(op.progress, !!fromSrc, !!toSrc, op.from.clipId !== op.to.clipId),
    )
    gl.uniform1i(combineLoc.uKind, KIND_INDEX[op.kind])
    gl.uniform1f(combineLoc.uSoft, 0.004)
    if (combineLoc.uSeed) gl.uniform1f(combineLoc.uSeed, op.from.frameSeed)
    if (combineLoc.uAspect) gl.uniform1f(combineLoc.uAspect, frameW / Math.max(frameH, 1))
    if (combineLoc.uDither) gl.uniform1f(combineLoc.uDither, targetFb === null ? ditherAmt : 0)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
    gl.activeTexture(gl.TEXTURE0)
  }

  /**
   * Full-frame pass: run a pointwise stack (and optional mask/opacity) over a
   * source FBO into the CURRENT framebuffer via the shared per-layer program,
   * which is the exact GLSL the per-clip path compiles, so adjustment grades are
   * pixel-identical to clip grades. UVs are v-flipped: FBO memory is
   * bottom-row-first while image textures are top-row-first.
   */
  function drawFboThroughStack(
    src: Fbo,
    pointwise: readonly ResolvedEffect[],
    mask: RenderLayer['mask'],
    opacity: number,
    frameSeed: number,
    frameW: number,
    frameH: number,
  ): void {
    // Never resized: this pass reads a seq-sized FBO across a seq-sized quad, so
    // it is 1:1 by construction and stays on the plain LINEAR fetch.
    const lp = getLayerProgram(pointwise, !!mask, 'linear')
    gl.useProgram(lp.prog)
    gl.bindVertexArray(layerVao)
    gl.bindBuffer(gl.ARRAY_BUFFER, layerVbo)
    const v = layerVerts
    v[0] = 0; v[1] = 0; v[2] = 0; v[3] = 1
    v[4] = frameW; v[5] = 0; v[6] = 1; v[7] = 1
    v[8] = frameW; v[9] = frameH; v[10] = 1; v[11] = 0
    v[12] = 0; v[13] = 0; v[14] = 0; v[15] = 1
    v[16] = frameW; v[17] = frameH; v[18] = 1; v[19] = 0
    v[20] = 0; v[21] = frameH; v[22] = 0; v[23] = 1
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, v)
    gl.enableVertexAttribArray(lp.aPos)
    gl.vertexAttribPointer(lp.aPos, 2, gl.FLOAT, false, 16, 0)
    gl.enableVertexAttribArray(lp.aUV)
    gl.vertexAttribPointer(lp.aUV, 2, gl.FLOAT, false, 16, 8)
    gl.uniform2f(lp.uFrame, frameW, frameH)
    gl.uniform1i(lp.uTex, 0)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, src.tex)
    gl.uniform1f(lp.uOpacity, clamp01(opacity))
    gl.uniform4f(lp.uUVRect, 0, 0, 1, 1)
    // An adjustment pass covers the whole frame by definition: it is a grade
    // applied to what is already drawn, not a picture being laid out. Cleared
    // for the same per-program reason as above.
    gl.uniform4f(lp.uContentBox, 0, 0, 0, 0)
    if (lp.uSeed) gl.uniform1f(lp.uSeed, frameSeed)
    // Adjustment passes always write an intermediate FBO (the work buffer, then
    // the accumulator); the accumulator's blit to the canvas is what dithers.
    if (lp.uDither) gl.uniform1f(lp.uDither, 0)
    // Bind the stack's effect params (and any LUT tables).
    bindStackUniforms(lp, pointwise)
    if (mask && lp.mask) {
      // The mask spec is top-down (source space); this pass samples v-flipped.
      gl.uniform2f(lp.mask.center, mask.cx, 1 - mask.cy)
      gl.uniform2f(lp.mask.radius, Math.max(mask.rx, 1e-4), Math.max(mask.ry, 1e-4))
      gl.uniform1f(lp.mask.feather, mask.feather)
      gl.uniform1i(lp.mask.kind, mask.kind === 'ellipse' ? 1 : 0)
      gl.uniform1f(lp.mask.invert, mask.invert ? 1 : 0)
    }
    gl.drawArrays(gl.TRIANGLES, 0, 6)
  }

  /**
   * Apply an adjustment op to the accumulated frame: pointwise chain into a
   * work FBO, neighborhood passes over it, then the processed frame composites
   * OVER the original through mask + opacity: masked-out pixels keep the
   * untouched original, and opacity fades the whole grade.
   */
  function applyAdjustment(
    op: Extract<RenderOp, { type: 'adjustment' }>,
    accum: Fbo,
    work: Fbo,
    scratch: Fbo,
    frameW: number,
    frameH: number,
  ): void {
    const pointwise = op.effects.filter(isPointwise)
    const post = op.effects.filter(isNeighborhood)
    gl.bindFramebuffer(gl.FRAMEBUFFER, work.fb)
    gl.viewport(0, 0, fboW, fboH)
    gl.disable(gl.BLEND)
    drawFboThroughStack(accum, pointwise, undefined, 1, op.frameSeed, frameW, frameH)
    for (const fx of post) applyNeighborhood(fx, work, scratch, op.frameSeed)
    gl.bindFramebuffer(gl.FRAMEBUFFER, accum.fb)
    gl.viewport(0, 0, fboW, fboH)
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
    drawFboThroughStack(work, [], op.mask, op.opacity, op.frameSeed, frameW, frameH)
  }

  function render(frame: RenderFrame, tex: TextureSource): void {
    renderSeq++
    freeIdleLiveTex()
    for (const e of liveTex) e.holds = null
    const frameW = frame.width
    const frameH = frame.height
    // EVERY frame composites into the sRGB accumulator (pool[5]) and is blitted
    // to the canvas at the end. The canvas cannot be sRGB, so a layer blended
    // straight onto it blended in encoded space, which is the fade that fell
    // off a cliff; the straight-to-canvas path is gone. pool[6] is the
    // adjustment work FBO; glow's lazy pool[4] stays free. One extra full frame
    // copy per frame is the whole cost.
    const hasAdjustment = frame.ops.some((op) => op.type === 'adjustment')
    // Output dither for THIS frame, decided from the sequence raster rather than
    // the canvas so preview and export agree even when the preview panel is a
    // third of the size. Sub-HD gets 0, which is the untouched legacy path.
    ditherAmt = ditherRaster(frameW, frameH) ? 1 : 0
    ditherSeed = frameSeedOf(frame.ops)
    ensurePool(frameW, frameH, 7)
    const accum = pool[5]
    const targetFb = accum.fb

    gl.bindFramebuffer(gl.FRAMEBUFFER, targetFb)
    gl.viewport(0, 0, targetFb ? fboW : gl.canvas.width, targetFb ? fboH : gl.canvas.height)
    gl.disable(gl.BLEND)
    clear(0, 0, 0, 1) // opaque black background

    for (const op of frame.ops) {
      if (op.type === 'layer') {
        const source = tex(op.layer)
        if (!source) continue // still decoding. Skip, never throw
        compositeLayer(op.layer, source, frameW, frameH, targetFb, pool[2], pool[3])
      } else if (op.type === 'transition') {
        drawTransition(op, tex, frameW, frameH, targetFb)
      } else if (hasAdjustment) {
        applyAdjustment(op, accum, pool[6], pool[3], frameW, frameH)
      }
    }
    // The one write the canvas rounds: encode from light here, and dither here.
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.viewport(0, 0, gl.canvas.width, gl.canvas.height)
    gl.disable(gl.BLEND)
    blitFbo(accum, ditherAmt, 1)
    gl.bindVertexArray(null)
  }

  function dispose(): void {
    for (const lp of layerPrograms.values()) gl.deleteProgram(lp.prog)
    layerPrograms.clear()
    for (const prog of pendingPrograms.values()) gl.deleteProgram(prog)
    pendingPrograms.clear()
    gl.deleteProgram(blurProg)
    gl.deleteProgram(combineProg)
    gl.deleteProgram(blitProg)
    if (codeLut) gl.deleteTexture(codeLut)
    for (const t of lutTextures.values()) gl.deleteTexture(t)
    lutTextures.clear()
    if (lutDummy) gl.deleteTexture(lutDummy)
    lutDummy = null
    gl.deleteProgram(sharpenProg)
    gl.deleteProgram(rgbSplitProg)
    gl.deleteProgram(glowProg)
    gl.deleteProgram(blendModeProg)
    lookBrightPass.dispose()
    lookGlowPass.dispose()
    lookClarityPass.dispose()
    barsPass.dispose()
    if (destCapTex) gl.deleteTexture(destCapTex)
    destCapTex = null
    if (destCapFb) gl.deleteFramebuffer(destCapFb)
    destCapFb = null
    gl.deleteBuffer(layerVbo)
    gl.deleteBuffer(fullVbo)
    gl.deleteVertexArray(layerVao)
    gl.deleteVertexArray(fullVao)
    dropLiveTex()
    if (stillStage.tex) gl.deleteTexture(stillStage.tex)
    for (const e of texCache.values()) gl.deleteTexture(e.tex)
    texCache.clear()
    for (const f of pool) {
      gl.deleteFramebuffer(f.fb)
      gl.deleteTexture(f.tex)
    }
    pool.length = 0
  }

  function releaseSources(): void {
    for (const e of texCache.values()) gl.deleteTexture(e.tex)
    texCache.clear()
    // A stage remembers the last video element it was filled from; forgetting
    // it only means the next upload allocates instead of writing in place. The
    // video textures go too, and with them the elements they last held.
    stillStage.state = NO_STAGE
    dropLiveTex()
  }

  return { render, warm, releaseSources, dispose }
}

// --- the staging upload's plan ----------------------------------------------

/** What the RGBA8 staging texture holds now, as far as the CPU can know it. */
export interface StageState {
  /** Its size when it came from a source whose size is exact (a canvas, a bitmap, an image); -1 when unknown. */
  w: number
  h: number
  /** The source that last allocated it when that source's upload size is NOT known (a video element), else null. */
  from: TexImageSource | null
  /** The size that source reported when it allocated the stage. */
  fromW: number
  fromH: number
}

export const NO_STAGE: StageState = { w: -1, h: -1, from: null, fromW: -1, fromH: -1 }

/**
 * Write the next source into the stage in place (texSubImage2D, the cheap road)
 * or allocate it afresh from the source (texImage2D)?
 *
 * In place is only safe when the source is EXACTLY the stage's size, because a
 * smaller source only overwrites the top left of a bigger stage. A canvas, a
 * bitmap and an image upload at the size they report. A VIDEO ELEMENT does not
 * always: one with non-square pixels reports its display size (videoWidth 1920)
 * and uploads its stored one (1440). Nothing on the CPU can read the stored
 * size, so a video element reuses the stage only when it is the very element,
 * at the very size, that allocated it; anything else allocates, and the stage
 * shader then knows the stage's true size from the texture itself.
 */
export function stageUpload(
  prev: StageState,
  source: TexImageSource,
  texW: number,
  texH: number,
): { reuse: boolean; next: StageState } {
  const o = source as { videoWidth?: number; displayWidth?: number }
  const sizeUnknown = o.videoWidth !== undefined || o.displayWidth !== undefined
  if (sizeUnknown) {
    const reuse = prev.from === source && prev.fromW === texW && prev.fromH === texH
    return { reuse, next: reuse ? prev : { w: -1, h: -1, from: source, fromW: texW, fromH: texH } }
  }
  const reuse = prev.from === null && prev.w === texW && prev.h === texH
  return { reuse, next: reuse ? prev : { w: texW, h: texH, from: null, fromW: -1, fromH: -1 } }
}

// --- source-size helpers ---------------------------------------------------
// TexImageSource is a union whose members carry size under different props.

function sourceW(s: TexImageSource): number {
  const o = s as { width?: number; videoWidth?: number; naturalWidth?: number; codedWidth?: number }
  return o.videoWidth ?? o.naturalWidth ?? o.codedWidth ?? o.width ?? 0
}

function sourceH(s: TexImageSource): number {
  const o = s as { height?: number; videoHeight?: number; naturalHeight?: number; codedHeight?: number }
  return o.videoHeight ?? o.naturalHeight ?? o.codedHeight ?? o.height ?? 0
}

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v)
