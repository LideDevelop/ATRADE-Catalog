import assert from 'node:assert/strict'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { gunzipSync, gzipSync } from 'node:zlib'
import { join } from 'node:path'
import { digest, readIndex, writeIndex } from './incremental.ts'
import { resourceFile, validateManifest } from '../src/catalog/types.ts'
import { readPackage } from '../src/catalog/publication.ts'
import { ART_BYTES } from '../src/vision/descriptor.ts'

// One-time migration. Never replay it against a later Scryfall snapshot.
export const correctionBase = '4f073922af75459a391441aad034437b5fbcad7745057a28fd711ca49b0d1c56'

export async function prepareGameCards(base, candidate, cache, coverage) {
  const { integralReceiptName, fingerprint } = await import('./integral-rows.mjs')
  const archive = await readFile(base.file)
  assert.equal(digest(archive),correctionBase)
  const { manifest, offsets } = await readPackage(new Blob([archive]))
  const { references, provisionalUrls } = await readIndex(base.indexFile,manifest.version)
  const seed = JSON.parse(gunzipSync(await readFile(new URL('./game-correction.gz',import.meta.url))))
  assert.equal(seed.fingerprint,fingerprint)
  const pending = new Map(seed.rows.map(item => [item.row.key,item]))
  assert.equal(pending.size,871)
  const receipts = join(cache,'row-receipts')
  await mkdir(receipts,{recursive:true})
  await mkdir(candidate,{recursive:true})
  const resources = []
  let updates = []
  for (const part of manifest.resources) {
    const start = offsets.get(part.sha256)
    let data = archive.subarray(start,start+part.bytes)
    assert.equal(digest(data),part.sha256)
    if (part.kind === 'groups') {
      assert.equal(updates.length,0)
      const groups = JSON.parse(gunzipSync(data))
      for (const [i,group] of groups.entries()) {
        const key = group.id+':'+group.view
        const entry = pending.get(key)
        if (!entry) continue
        const { row, prior, frame, art } = entry
        assert.equal(references[key][0],prior)
        assert(!provisionalUrls.includes(row.source))
        const link = group.links.find(l=>l.printing===row.printing)
        assert(link && /^[a-f0-9]{48}$/.test(frame))
        for (const member of group.links) delete member.frame
        link.frame = frame
        references[key] = [row.printing,row.source]
        const descriptor = Buffer.from(art,'hex')
        assert.equal(descriptor.length,ART_BYTES)
        updates.push([i,descriptor])
        await writeFile(join(receipts,integralReceiptName(key,row.printing,row.source)),JSON.stringify(row))
        pending.delete(key)
      }
      if (updates.length) data = gzipSync(JSON.stringify(groups))
    } else if (part.kind === 'visual') {
      data = Buffer.from(data)
      for (const [i,descriptor] of updates) data.set(descriptor,i*ART_BYTES)
      updates = []
    }
    const resource = {...part,bytes:data.length,sha256:digest(data)}
    resources.push(resource)
    await writeFile(join(candidate,resourceFile(resource)),data)
  }
  assert.equal(pending.size+updates.length,0)
  const version = 'full-'+digest(JSON.stringify(resources)).slice(0,16)
  const result = validateManifest({...manifest,version,resources})
  await writeIndex(join(candidate,'references.json.gz'),version,references,provisionalUrls)
  for (const [name,value] of Object.entries({
    manifest:result, result:{changed:true}, 'reference-transitions':[], 'coverage-carry':JSON.parse(await readFile(coverage))
  })) await writeFile(join(candidate,name+'.json'),JSON.stringify(value))
  return result
}
