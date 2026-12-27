// Approved 3B descriptor generation, kept with the offline builder.
import { artRegions } from './descriptor.ts'
import type { Pixels, Region } from './descriptor.ts'
import type { View } from '../catalog/types.ts'

const cellSide = 6
const cellCount = cellSide * cellSide
export const regionCount = 5
export const featureBytes = regionCount * (cellCount + 3)
const viewsWithFaces = new Set(['left', 'right', 'upper', 'lower'])
const layouts: Region[] = [
  [.10,.14,.80,.43],      // horizontal art
  [.52,.13,.40,.63],      // right-hand art
  [.09,.09,.82,.80],      // complementary whole card
  [.10,.17,.42,.64],      // left-hand or second panel detail
  [.12,.53,.76,.37],      // lower panel
]
const clip = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v))

function regionsFor(view: View): readonly Region[] {
  if (!viewsWithFaces.has(view)) return layouts
  const r = artRegions[view] ?? artRegions.standard
  const [x,y,w,h] = r
  return [r, [x+w*.35,y,w*.64,h], [x,y,w,Math.min(.94-y,h*1.53)],
    [x,y,w*.65,h], [x,y+h*.25,w,h*.73]]
}

function describeRegion(image: Pixels, region: Region, output: Uint8Array, offset: number) {
  const { width, height, data } = image
  const [x0, y0, w, h] = region
  const raw = new Float32Array(cellCount)
  const visible = new Uint8Array(cellCount)
  let usable = 0, sum = 0, squares = 0, rg = 0, bg = 0, bright = 0
  let k = 0
  for (let y = 0; y < cellSide; y++) for (let x = 0; x < cellSide; x++, k++) {
    let lum = 0, n = 0, red = 0, blue = 0, white = 0
    for (const dy of [.17,.5,.83]) for (const dx of [.17,.5,.83]) {
      const ix = Math.min(width-1, Math.floor((x0 + w * (x+dx) / cellSide) * width))
      const iy = Math.min(height-1, Math.floor((y0 + h * (y+dy) / cellSide) * height))
      const i = (ix+iy*width)*4
      const r = data[i], g = data[i+1], b = data[i+2]
      const max = Math.max(r,g,b), min = Math.min(r,g,b)
      if (min >= 226 && max-min < 23) { white++; continue }
      lum += .299*r+.587*g+.114*b
      red += r-g
      blue += b-g
      n++
    }
    bright += white
    if (n < 5) continue
    const mean = lum/n
    raw[k] = mean
    visible[k] = 1
    sum += mean
    squares += mean*mean
    rg += red/n
    bg += blue/n
    usable++
  }
  const mean = sum/Math.max(1,usable)
  const contrast = Math.max(14, Math.sqrt(Math.max(0,squares/Math.max(1,usable)-mean*mean)))
  for (let i=0; i<cellCount; i++) output[offset+i] = visible[i] ? clip(Math.round(128+38*(raw[i]-mean)/contrast),1,255) : 0
  const q = 1-bright/(cellCount*9)
  output[offset+cellCount] = clip(Math.round((rg/Math.max(1,usable))+128),0,255)
  output[offset+cellCount+1] = clip(Math.round((bg/Math.max(1,usable))+128),0,255)
  output[offset+cellCount+2] = Math.round(255*q)
}

export function describeRegions(image: Pixels, view: View) {
  const values = new Uint8Array(featureBytes)
  const regions = regionsFor(view)
  for (let i=0; i<regions.length; i++) describeRegion(image, regions[i], values, i*(cellCount+3))
  return values
}

