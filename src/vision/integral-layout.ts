// Approved 3B descriptor generation, kept with the offline builder.
import { artRegions } from './descriptor.ts'
import type { Pixels, Region } from './descriptor.ts'
import type { View } from '../catalog/types.ts'

const regionCount=5
export const hashStride=10
const side = 24
const frequencies = 8
const cos = Array.from({length:8},(_,u)=>Float64Array.from({length:side},(_,x)=>
  Math.cos(Math.PI*(x+.5)*u/side)*(u===0?Math.SQRT1_2:1)))
const normal: Region[] = [[.12,.16,.76,.37],[.52,.14,.40,.67],[.10,.08,.80,.78],[.13,.52,.74,.37],[.10,.18,.42,.66]]
const locations = [[0,0],[-.045,0],[.045,0],[0,-.045],[0,.045]]

function hashRegions(view: View): readonly Region[] {
  if (view==='standard') return normal
  const [x,y,w,h]=artRegions[view]
  return [[x,y,w,h],[x+w*.29,y,w*.69,h],[x,y,w,Math.min(.91-y,h*1.42)],
    [x+w*.04,y+h*.32,w*.92,h*.65],[x,y,w*.68,h]]
}

function describe(image: Pixels, region: Region, moveX: number, moveY: number) {
  const {width,height,data}=image
  const [left,top,w,h]=region
  const values=new Float64Array(side*side)
  let bright=0
  for(let y=0,k=0;y<side;y++) for(let x=0;x<side;x++,k++){
    let total=0
    for(const dy of [.27,.73]) for(const dx of [.27,.73]){
      const sx=Math.min(width-1,Math.max(0,Math.floor((left+moveX+w*(x+dx)/side)*width)))
      const sy=Math.min(height-1,Math.max(0,Math.floor((top+moveY+h*(y+dy)/side)*height)))
      const i=(sx+sy*width)*4
      const r=data[i],g=data[i+1],b=data[i+2]
      if(Math.min(r,g,b)>=230 && Math.max(r,g,b)-Math.min(r,g,b)<20) bright++
      total+=r*.299+g*.587+b*.114
    }
    values[k]=total*.25
  }
  const rows=new Float64Array(side*frequencies)
  for(let y=0;y<side;y++) for(let u=0;u<frequencies;u++){
    const basis=cos[u]
    let v=0
    for(let x=0;x<side;x++) v+=values[y*side+x]*basis[x]
    rows[y*frequencies+u]=v
  }
  const dct=new Float64Array(64)
  for(let y=0;y<frequencies;y++) for(let u=0;u<frequencies;u++){
    const basis=cos[y]
    let v=0
    for(let x=0;x<side;x++) v+=rows[x*frequencies+u]*basis[x]
    dct[y*frequencies+u]=v
  }
  const median=dct.slice(1).sort()[31]
  let low=0, high=0
  for(let i=1;i<32;i++) if(dct[i]>median) low|=1<<i
  for(let i=32;i<64;i++) if(dct[i]>median) high|=1<<(i-32)
  return {low,high,quality:Math.max(.22,1-bright/(side*side*4)*1.75)}
}

export function makeHashes(image: Pixels,view: View,variant=0){
  const bits=new Uint32Array(hashStride), quality=new Float32Array(regionCount)
  const [x,y]=locations[variant]
  for(const [i,r] of hashRegions(view).entries()){
    const row=describe(image,r,x,y)
    bits[i*2]=row.low
    bits[i*2+1]=row.high
    quality[i]=row.quality
  }
  return {bits,quality}
}

