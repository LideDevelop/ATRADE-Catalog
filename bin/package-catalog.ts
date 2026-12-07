import { createHash } from 'node:crypto'
import { copyFile, mkdir, open, readFile, rename, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { PACK_MAGIC, resourceFile, validateManifest } from '../src/catalog/types.ts'

const [directory = '.cache/catalog-sample', ...args] = process.argv.slice(2)
const stageFlag = args.indexOf('--stage')
const mode = args.includes('--dry-run') ? 'dry-run' : stageFlag >= 0 ? 'stage' : 'package'
const input = resolve(directory)
const raw = await readFile(join(input, 'manifest.json'))
const manifest = validateManifest(JSON.parse(raw.toString('utf8')))
const outFlag = args.indexOf('--out')
const stage = mode === 'stage' ? resolve(args[stageFlag + 1]) : undefined
const out = resolve(outFlag >= 0 ? args[outFlag + 1] : join(stage ?? input, manifest.version + '.atrade'))
if (stage === input) throw new Error('Use uma pasta de preparação diferente da pasta de origem.')
if (stage && manifest.coverage === 'full') {
  const report = JSON.parse(await readFile(join(input, 'coverage.json'), 'utf8')) as {
    version?: string; printings?: number; indexed?: number; groupsWithReferenceNotIndexed?: number
  }
  if (report.version !== manifest.version || report.printings !== manifest.counts.printings ||
    report.indexed !== manifest.counts.indexed || report.groupsWithReferenceNotIndexed !== 0) {
    throw new Error('A cobertura visual está incompleta. O pacote permanece no diretório de geração.')
  }
}
if (stage) await mkdir(stage, { recursive: true })
const header = Buffer.alloc(12)
header.write(PACK_MAGIC)
header.writeUInt32LE(raw.length, 8)
const archiveHash = createHash('sha256').update(header).update(raw)
const file = mode !== 'dry-run' ? await open(out + '.part', 'w') : undefined
try {
  await file?.writeFile(header)
  await file?.writeFile(raw)
  for (const resource of manifest.resources) {
    const name = resourceFile(resource)
    const data = await readFile(join(input, name))
    if (data.length !== resource.bytes || createHash('sha256').update(data).digest('hex') !== resource.sha256) {
      throw new Error('Falha de integridade: ' + name)
    }
    await file?.writeFile(data)
    archiveHash.update(data)
    if (stage) {
      await writeFile(join(stage, name + '.part'), data)
      await rename(join(stage, name + '.part'), join(stage, name))
    }
    if (mode === 'dry-run') console.log('Recurso estático: ' + name + ' (' + data.length + ' bytes)')
  }
} finally {
  await file?.close()
}
const sha256 = archiveHash.digest('hex')
if (file) {
  await rename(out + '.part', out)
  await writeFile(out + '.sha256.part', sha256 + '  ' + manifest.version + '.atrade\n')
  await rename(out + '.sha256.part', out + '.sha256')
  console.log(out)
}
if (stage) {
  for (const name of ['catalog.csv', 'coverage.json']) {
    const copied = await copyFile(join(input, name), join(stage, name + '.part')).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false
      throw error
    })
    if (copied) await rename(join(stage, name + '.part'), join(stage, name))
  }
  await writeFile(join(stage, 'manifest.json.part'), raw)
  await rename(join(stage, 'manifest.json.part'), join(stage, 'manifest.json'))
  console.log('Diretório estático preparado: ' + stage)
} else if (!file) {
  console.log('Último arquivo em publicação futura: manifest.json (' + raw.length + ' bytes).')
}
const total = 12 + raw.length + manifest.resources.reduce((n, r) => n + r.bytes, 0)
console.log(JSON.stringify({ mode, total, sha256, trafficBytes: [100, 500, 1000].map(users => ({ users, bytes: total * users })) }))
