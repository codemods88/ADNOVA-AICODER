import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ScreenshotStore } from '../server/src/screenshots'

let dir = ''
let store: ScreenshotStore

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'adnova-shots-'))
  store = new ScreenshotStore(join(dir, 'screenshots'))
})

afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('preview screenshot store', () => {
  test('saves, lists newest first and reads a project’s own captures', async () => {
    expect(await store.list('prj_alpha')).toEqual([])
    expect(await store.latest('prj_alpha')).toBeNull()

    const first = await store.save('prj_alpha', new Uint8Array([1, 2, 3]))
    await Bun.sleep(5)
    const second = await store.save('prj_alpha', new Uint8Array([4, 5, 6, 7]))

    expect(first.name).toMatch(/^preview-.+\.png$/)
    expect(first.bytes).toBe(3)
    expect(second.bytes).toBe(4)

    const list = await store.list('prj_alpha')
    expect(list.map((shot) => shot.name)).toEqual([second.name, first.name])
    expect((await store.latest('prj_alpha'))?.name).toBe(second.name)

    const bytes = await store.read('prj_alpha', second.name)
    expect(bytes && [...bytes]).toEqual([4, 5, 6, 7])
  })

  test('never reads outside the project folder or non-PNG names', async () => {
    await writeFile(join(dir, 'screenshots', 'prj_alpha', 'notes.txt'), 'not an image')
    const list = await store.list('prj_alpha')
    expect(list.some((shot) => shot.name === 'notes.txt')).toBe(false)

    expect(await store.read('prj_alpha', 'notes.txt')).toBeNull()
    expect(await store.read('prj_alpha', '../secret.png')).toBeNull()
    expect(await store.read('prj_alpha', 'nested/preview.png')).toBeNull()
    expect(await store.read('prj_alpha', 'missing.png')).toBeNull()
    // Another project cannot read this project's capture.
    expect(await store.read('prj_beta', list[0]!.name)).toBeNull()
    expect(await store.list('prj_beta')).toEqual([])
  })
})
