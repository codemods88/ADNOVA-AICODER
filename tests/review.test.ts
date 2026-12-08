import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ReviewError, RunReviews } from '../server/src/review'

let root = ''
let reviews: RunReviews

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'adnova-review-'))
  reviews = new RunReviews(join(root, 'reviews'))
})

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

function numbered(count: number): string {
  return `${Array.from({ length: count }, (_, index) => `line ${index + 1}`).join('\n')}\n`
}

async function project(name: string, content = numbered(30)): Promise<string> {
  const dir = join(root, name)
  await mkdir(join(dir, 'src'), { recursive: true })
  await writeFile(join(dir, 'src/app.ts'), content)
  return dir
}

describe('run change review', () => {
  test('reports added, modified and deleted files from the checkpoint', async () => {
    const dir = await project('one')
    await writeFile(join(dir, 'old.txt'), 'remove me\n')
    expect(await reviews.checkpoint('run_one', dir)).toBe(true)

    const before = await readFile(join(dir, 'src/app.ts'), 'utf8')
    await writeFile(
      join(dir, 'src/app.ts'),
      before.replace('line 2\n', 'line 2 changed\n').replace('line 28\n', 'line 28 changed\n'),
    )
    await writeFile(join(dir, 'new.txt'), 'brand new\n')
    await unlink(join(dir, 'old.txt'))

    const review = await reviews.diff('run_one', dir)
    expect(review.available).toBe(true)
    const byPath = new Map(review.files.map((file) => [file.path, file]))
    expect(byPath.get('src/app.ts')?.status).toBe('modified')
    expect(byPath.get('src/app.ts')?.hunks[0]?.lines.some((line) => line.includes('line 2 changed'))).toBe(true)
    expect(byPath.get('new.txt')?.status).toBe('added')
    expect(byPath.get('new.txt')?.hunks).toHaveLength(1)
    expect(byPath.get('old.txt')?.status).toBe('deleted')
    expect(byPath.get('src/app.ts')?.hash).toMatch(/^[a-f0-9]{16}$/)
  })

  test('keeps accepted hunks and reverts rejected ones', async () => {
    const dir = await project('two')
    const before = await readFile(join(dir, 'src/app.ts'), 'utf8')
    await writeFile(join(dir, 'old.txt'), 'remove me\n')
    await reviews.checkpoint('run_two', dir)

    await writeFile(
      join(dir, 'src/app.ts'),
      before.replace('line 2\n', 'line 2 changed\n').replace('line 28\n', 'line 28 changed\n'),
    )
    await writeFile(join(dir, 'new.txt'), 'brand new\n')
    await unlink(join(dir, 'old.txt'))

    const review = await reviews.diff('run_two', dir)
    const byPath = new Map(review.files.map((file) => [file.path, file]))
    const app = byPath.get('src/app.ts')!
    const multiHunk = app.hunks.length > 1

    const result = await reviews.apply('run_two', dir, [
      { path: 'src/app.ts', hash: app.hash, accepted: [0] },
      { path: 'new.txt', hash: byPath.get('new.txt')!.hash, accepted: [] },
      { path: 'old.txt', hash: byPath.get('old.txt')!.hash, accepted: [] },
    ])

    expect(result.remaining).toBe(0)
    const text = await readFile(join(dir, 'src/app.ts'), 'utf8')
    expect(text).toContain('line 2 changed')
    if (multiHunk) {
      // The second, separate change was rejected and restored from before the run.
      expect(text).toContain('line 28\n')
      expect(result.reverted).toBeGreaterThan(0)
    }
    // A rejected added file is removed again, and a rejected deletion is restored.
    expect(await Bun.file(join(dir, 'new.txt')).exists()).toBe(false)
    expect(await readFile(join(dir, 'old.txt'), 'utf8')).toBe('remove me\n')
    const afterReview = await reviews.diff('run_two', dir)
    expect(afterReview.available).toBe(true)
    expect(afterReview.files.map((file) => file.path)).toEqual(multiHunk ? ['src/app.ts'] : [])
  })

  test('restores the workspace to the checkpoint taken before the run', async () => {
    const dir = await project('five')
    const original = await readFile(join(dir, 'src/app.ts'), 'utf8')
    await writeFile(join(dir, 'old.txt'), 'keep me\n')
    await reviews.checkpoint('run_five', dir)

    await writeFile(join(dir, 'src/app.ts'), original.replace('line 4\n', 'line 4 edited\n'))
    await writeFile(join(dir, 'added.txt'), 'new file\n')
    await unlink(join(dir, 'old.txt'))

    const result = await reviews.restore('run_five', dir)
    expect(result.restored).toBe(2)
    expect(result.removed).toBe(1)
    expect(await readFile(join(dir, 'src/app.ts'), 'utf8')).toBe(original)
    expect(await readFile(join(dir, 'old.txt'), 'utf8')).toBe('keep me\n')
    expect(await Bun.file(join(dir, 'added.txt')).exists()).toBe(false)

    // Restoring twice is a no-op, and the checkpoint stays for later reviews.
    expect(await reviews.restore('run_five', dir)).toEqual({ restored: 0, removed: 0 })
    expect((await reviews.diff('run_five', dir)).files).toEqual([])
    await expect(reviews.restore('run_missing', dir)).rejects.toBeInstanceOf(ReviewError)
  })

  test('refuses a review when a file changed after it was generated', async () => {
    const dir = await project('three')
    await reviews.checkpoint('run_three', dir)
    await writeFile(join(dir, 'src/app.ts'), numbered(30).replace('line 3', 'line 3 edited'))
    const review = await reviews.diff('run_three', dir)
    const file = review.files[0]!

    await writeFile(join(dir, 'src/app.ts'), 'rewritten by someone else\n')
    await expect(
      reviews.apply('run_three', dir, [{ path: file.path, hash: file.hash, accepted: [0] }]),
    ).rejects.toBeInstanceOf(ReviewError)
  })

  test('ignores paths outside the file set and reports runs without a checkpoint', async () => {
    const dir = await project('four')
    await reviews.checkpoint('run_four', dir)
    await writeFile(join(dir, 'src/app.ts'), numbered(30).replace('line 5', 'line 5 edited'))
    const review = await reviews.diff('run_four', dir)
    const result = await reviews.apply('run_four', dir, [
      { path: '../escape.txt', hash: 'anything', accepted: [0] },
      { path: review.files[0]!.path, hash: review.files[0]!.hash, accepted: [0] },
    ])
    expect(result.files).toEqual(['src/app.ts'])
    expect(await Bun.file(join(root, 'escape.txt')).exists()).toBe(false)

    const missing = await reviews.diff('run_missing', dir)
    expect(missing.available).toBe(false)
    expect(missing.reason).toContain('No review')
  })
})
