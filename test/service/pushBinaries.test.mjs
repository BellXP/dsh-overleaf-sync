/**
 * Binary push (`binary: 'bidirectional'`): local figures that differ from
 * Overleaf are uploaded through the editor's upload route; new ones land in
 * the folder their path names; a figure that also moved on Overleaf is a
 * conflict, never overwritten. Real filesystem and state store; the socket
 * and the REST client are fake.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-ols-binpush-home-'))
process.env.USERPROFILE = home
process.env.HOME = home

const { OverleafSyncService } = await import('../../lib/service.js')
const { resolveConfig } = await import('../../lib/config.js')
const { saveCredential } = await import('../../lib/transport/credentials.js')
const { conflictsDir, linkPath, statePath } = await import('../../lib/core/paths.js')

const BASE_URL = 'https://www.overleaf.com/'
const A0 = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x01])
const A1 = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x02])
const A2 = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x03])
const B0 = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x10])
const N0 = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x20])
const MAIN = 'main\n'

const SNAPSHOT = {
  id: 'p1',
  name: 'Figures',
  rootFolderId: 'root-folder',
  folders: [{ id: 'f-figures', name: 'figures', parentFolderId: null }],
  docs: [{ id: 'd1', name: 'main.tex', parentFolderId: null }],
  files: [
    { id: 'file-a', name: 'fig_a.png', parentFolderId: 'f-figures' },
    { id: 'file-b', name: 'fig_b.png', parentFolderId: 'f-figures' },
  ],
}

function fakeWorld() {
  const remote = { 'file-a': A0, 'file-b': B0 }
  const uploads = []
  const transport = {
    async joinProject() {
      return structuredClone(SNAPSHOT)
    },
    async joinDoc(docId) {
      return { docId, version: 1, text: MAIN }
    },
    async leaveDoc() {},
    async applyOtUpdate() {
      throw new Error('documents are unchanged in this scenario')
    },
    onRemoteUpdate() {
      return () => {}
    },
    onConnectionState() {
      return () => {}
    },
    async close() {},
  }
  const http = {
    async downloadFile(_projectId, fileId) {
      const bytes = remote[fileId]
      if (bytes === undefined) throw new Error('no such file')
      return bytes
    },
    async uploadFile(_projectId, folderId, name, bytes) {
      const id = `file-${uploads.length + 1}-up`
      uploads.push({ folderId, name, bytes: Uint8Array.from(bytes), id })
      return id
    },
  }
  return { remote, uploads, transport, http }
}

async function setup(t, binary) {
  const localRoot = path.join(home, 'Overleaf', 'Figures', binary)
  await saveCredential({ baseUrl: BASE_URL, cookie: 'overleaf_session2=s', csrfToken: 'c', userHint: 't' })
  const link = {
    schemaVersion: 1,
    projectId: 'p1',
    projectName: 'Figures',
    localRoot,
    include: [],
    exclude: [],
    strategy: 'auto',
    autoPush: true,
    throttleMs: 400,
    binary,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
  await fs.mkdir(path.dirname(linkPath('p1')), { recursive: true })
  await fs.writeFile(linkPath('p1'), JSON.stringify(link, null, 2))
  const world = fakeWorld()
  const config = resolveConfig({ localRootPattern: path.join(home, 'Overleaf', '{project}'), git: { autoInit: false } })
  const service = new OverleafSyncService(config, {
    createTransport: async () => world.transport,
    createHttp: async () => world.http,
  })
  t.after(async () => {
    await fs.rm(localRoot, { recursive: true, force: true }).catch(() => {})
    await fs.rm(conflictsDir('p1'), { recursive: true, force: true }).catch(() => {})
    await fs.rm(statePath('p1'), { force: true }).catch(() => {})
  })
  return { service, world, localRoot }
}

const ctx = () => ({ cwd: home, sessionId: 'test-session' })

/** Pull, then replace fig_a and add fig_new locally. */
async function pullThenEdit(service, localRoot) {
  await service.pull({ projectId: 'p1' }, ctx())
  assert.deepEqual([...(await fs.readFile(path.join(localRoot, 'figures', 'fig_a.png')))], [...A0])
  await fs.writeFile(path.join(localRoot, 'figures', 'fig_a.png'), A1)
  await fs.writeFile(path.join(localRoot, 'figures', 'fig_new.png'), N0)
}

test('bidirectional: a replaced figure and a new one are uploaded into their folder; unchanged ones are not', async (t) => {
  const { service, world, localRoot } = await setup(t, 'bidirectional')
  await pullThenEdit(service, localRoot)

  const dry = await service.push({ projectId: 'p1', dryRun: true }, ctx())
  assert.deepEqual(dry.pushed, ['figures/fig_a.png', 'figures/fig_new.png'])
  assert.equal(world.uploads.length, 0, 'a dry run uploads nothing')

  const summary = await service.push({ projectId: 'p1' }, ctx())
  assert.deepEqual(summary.pushed, ['figures/fig_a.png', 'figures/fig_new.png'])
  assert.deepEqual(summary.unchanged, ['main.tex', 'figures/fig_b.png'])
  assert.deepEqual(summary.conflicts, [])
  assert.deepEqual(
    world.uploads.map((u) => [u.folderId, u.name, [...u.bytes]]),
    [
      ['f-figures', 'fig_a.png', [...A1]],
      ['f-figures', 'fig_new.png', [...N0]],
    ],
  )

  // The baseline now holds the uploaded bytes: nothing is pending afterwards.
  const again = await service.push({ projectId: 'p1' }, ctx())
  assert.deepEqual(again.pushed, [])
  assert.deepEqual(again.unchanged.sort(), ['figures/fig_a.png', 'figures/fig_b.png', 'figures/fig_new.png', 'main.tex'])
  assert.equal(world.uploads.length, 2)
})

test('bidirectional: a figure that also changed on Overleaf is a conflict, not an upload', async (t) => {
  const { service, world, localRoot } = await setup(t, 'bidirectional')
  await pullThenEdit(service, localRoot)
  world.remote['file-a'] = A2 // someone replaced the figure on Overleaf meanwhile

  const summary = await service.push({ projectId: 'p1' }, ctx())
  assert.deepEqual(summary.conflicts, ['figures/fig_a.png'])
  assert.deepEqual(summary.pushed, ['figures/fig_new.png'])
  assert.deepEqual(world.uploads.map((u) => u.name), ['fig_new.png'])
  const copies = (await fs.readdir(path.join(localRoot, 'figures'))).filter((name) => /^fig_a\.remote-.+\.png$/.test(name))
  assert.equal(copies.length, 1, 'the Overleaf copy lands next to the local figure')
  assert.deepEqual([...(await fs.readFile(path.join(localRoot, 'figures', copies[0])))], [...A2])
  assert.deepEqual([...(await fs.readFile(path.join(localRoot, 'figures', 'fig_a.png')))], [...A1], 'the local figure is kept')
})

test('download-only: figures are never uploaded, even when they differ', async (t) => {
  const { service, world, localRoot } = await setup(t, 'download-only')
  await pullThenEdit(service, localRoot)
  const summary = await service.push({ projectId: 'p1' }, ctx())
  assert.deepEqual(summary.pushed, [])
  assert.equal(world.uploads.length, 0)
})
