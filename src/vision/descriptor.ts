import type { View } from '../catalog/types'

export interface Pixels { data: Uint8Array | Uint8ClampedArray; width: number; height: number }
export type Region = readonly [x: number, y: number, width: number, height: number]

export const artRegions: Record<View, Region> = {
  standard: [.12, .16, .76, .37],
  upper: [.12, .07, .76, .36],
  lower: [.12, .55, .76, .33],
  left: [.08, .15, .36, .42],
  right: [.55, .15, .36, .42],
}
const frameRegions: Region[] = [[.72, .54, .20, .12], [.07, .86, .86, .09], [.07, .05, .86, .08]]
export const ART_BYTES = 64
export const FRAME_BYTES = 24
const popcount = Uint8Array.from({ length: 256 }, (_, n) => n.toString(2).replaceAll('0', '').length)

function sample(p: Pixels, region: Region, size: number) {
  const [left, top, width, height] = region
  const out = new Float32Array(size * size * 3)
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const start = (y * size + x) * 3
      for (const dy of [.24, .5, .76]) {
        for (const dx of [.24, .5, .76]) {
          const sx = Math.min(p.width - 1, Math.floor((left + width * (x + dx) / size) * p.width))
          const sy = Math.min(p.height - 1, Math.floor((top + height * (y + dy) / size) * p.height))
          const pixel = (sy * p.width + sx) * 4
          for (let c = 0; c < 3; c++) out[start + c] += p.data[pixel + c] / 9
        }
      }
    }
  }
  return out
}

function gray(rgb: Float32Array, at: number) {
  return rgb[at] * .299 + rgb[at + 1] * .587 + rgb[at + 2] * .114
}

function gradients(rgb: Float32Array, output: Uint8Array, offset: number, vertical: boolean) {
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      const i = (y * 9 + x) * 3
      if (gray(rgb, i) > gray(rgb, i + (vertical ? 27 : 3))) output[offset + y] |= 1 << x
    }
  }
}

function artDescriptor(rgb: Float32Array, color: Float32Array) {
  const descriptor = new Uint8Array(ART_BYTES)
  gradients(rgb, descriptor, 0, false)
  gradients(rgb, descriptor, 8, true)
  const average = color.reduce((sum, value) => sum + value, 0) / color.length
  for (let i = 0; i < color.length; i++) {
    descriptor[16 + i] = Math.max(0, Math.min(255, Math.round(color[i] - average + 128)))
  }
  return descriptor
}

export function describeArt(pixels: Pixels, view: View) {
  const region = artRegions[view]
  return artDescriptor(sample(pixels, region, 9), sample(pixels, region, 4))
}

export function describeArtIgnoringGlare(pixels: Pixels) {
  const region = artRegions.standard
  const rgb = sample(pixels, region, 9)
  const highlight = Uint8Array.from({ length: 81 }, (_, i) => {
    const at = i * 3
    const low = Math.min(rgb[at], rgb[at + 1], rgb[at + 2])
    const high = Math.max(rgb[at], rgb[at + 1], rgb[at + 2])
    return Number(low >= 193 && high - low <= 28)
  })
  if (highlight.reduce((sum, value) => sum + value, 0) < 2) return
  const mask = new Uint8Array(16)
  let valid = 0
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
    const at = y * 9 + x
    if (highlight[at]) continue
    if (!highlight[at + 1]) { mask[y] |= 1 << x; valid++ }
    if (!highlight[at + 9]) { mask[8 + y] |= 1 << x; valid++ }
  }
  if (valid < 77) return
  const color = sample(pixels, region, 4)
  const usableColor: number[] = []
  for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) {
    const at = (y * 2 + 1) * 9 + x * 2 + 1
    if (highlight[at] || highlight[at + 1] || highlight[at + 9] || highlight[at + 10]) continue
    usableColor.push(16 + (y * 4 + x) * 3, 17 + (y * 4 + x) * 3, 18 + (y * 4 + x) * 3)
  }
  return { descriptor: artDescriptor(rgb, color), mask, valid, usableColor }
}

type GlareSample = NonNullable<ReturnType<typeof describeArtIgnoringGlare>>

export function unreflectedGradientDistance(query: GlareSample, reference: Uint8Array, offset: number) {
  let bits = 0
  for (let i = 0; i < 16; i++) bits += popcount[(query.descriptor[i] ^ reference[offset + i]) & query.mask[i]]
  return bits / query.valid
}

export function unreflectedColorDistance(query: GlareSample, reference: Uint8Array, offset: number) {
  const { descriptor, usableColor } = query
  if (usableColor.length < 18) return .5
  let offsetSum = 0
  for (const i of usableColor) offsetSum += descriptor[i] - reference[offset + i]
  const mean = offsetSum / usableColor.length
  let color = 0
  for (const i of usableColor) color += Math.abs(descriptor[i] - reference[offset + i] - mean)
  return Math.min(1, color / (usableColor.length * 92))
}

export function describeFrame(pixels: Pixels) {
  const output = new Uint8Array(FRAME_BYTES)
  frameRegions.forEach((region, i) => gradients(sample(pixels, region, 9), output, i * 8, false))
  return output
}

export function artDistance(query: Uint8Array, reference: Uint8Array, offset = 0, useColor = true, limit = Infinity) {
  let bits = 0
  for (let i = 0; i < 16; i++) bits += popcount[query[i] ^ reference[offset + i]]
  if (!useColor) return bits / 128
  const gradient = .74 * bits / 128
  if (gradient >= limit) return Infinity
  let color = 0
  for (let i = 16; i < ART_BYTES; i++) color += Math.abs(query[i] - reference[offset + i])
  return gradient + .26 * Math.min(1, color / (48 * 92))
}

export function frameDistance(query: Uint8Array, hex?: string) {
  if (!hex || hex.length !== FRAME_BYTES * 2) return 1
  let bits = 0
  for (let i = 0; i < FRAME_BYTES; i++) bits += popcount[query[i] ^ Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)]
  return bits / (FRAME_BYTES * 8)
}
