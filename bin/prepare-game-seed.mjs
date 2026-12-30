// Run locally with the reviewed image cache and the original package.
import assert from 'node:assert/strict'
import { readFile,writeFile } from 'node:fs/promises'
import { gzipSync } from 'node:zlib'
import { join } from 'node:path'
import jpeg from 'jpeg-js'
import { describeArt,describeFrame } from '../src/vision/descriptor.ts'
import { digest,readArchive } from './incremental.ts'
import { fingerprint,receipt,describe } from './integral-rows.mjs'
import { correctionBase } from './game-correction.mjs'

const [archive,cache] = process.argv.slice(2)
const base = await readArchive(archive,correctionBase)
const entries = JSON.parse(await readFile(join(cache,'normal-list.json')))
const rows = []
for (const {gid,normal,ref,url} of entries) {
  const key = gid+':standard'
  const {group} = base.groups.get(key)
  const game = base.printings.get(normal)
  const link = group.links.find(l=>l.printing===normal)
  assert(link && !game.setName.endsWith(' Art Series'))
  assert(base.printings.get(ref).setName.endsWith(' Art Series'))
  const back = link.faceName && (game.printedName||game.name).split(' // ')[1]===link.faceName
  assert.equal(url,back?game.image.replace('/front/','/back/'):game.image)
  const source = digest(url)
  const bytes = await readFile(join(cache,'normal-images',source+'.jpg'))
  const image = jpeg.decode(bytes,{useTArray:true,maxResolutionInMP:3})
  const row = receipt(key,normal,source,digest(bytes),describe(bytes,'standard'))
  rows.push({prior:ref,row,art:Buffer.from(describeArt(image,'standard')).toString('hex'),
    frame:Buffer.from(describeFrame(image)).toString('hex')})
}
assert.equal(rows.length,871)
await writeFile(new URL('./game-correction.gz',import.meta.url),gzipSync(JSON.stringify({fingerprint,rows})))
console.log(rows.length)
