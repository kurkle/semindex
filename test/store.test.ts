import { describe, expect, it } from 'vitest'
import type { Extracted } from '../src/extract/index.js'
import { decodeVectors, encodeVectors, Store } from '../src/store.js'
import { tempDir } from './helpers.js'

describe('vector files', () => {
  it('round-trip parts per chunk through float16', () => {
    const a = Float32Array.from({ length: 8 }, (_, i) => i / 10)
    const b = Float32Array.from({ length: 8 }, (_, i) => -i / 7)
    const decoded = decodeVectors(encodeVectors([[a], [], [b, a]]), 8)
    expect(decoded.map((p) => p.length)).toEqual([1, 0, 2])
    decoded[2]?.[0]?.forEach((x, i) => {
      expect(x).toBeCloseTo(b[i] ?? 0, 3)
    })
  })
})

describe('Store.vectorsByHash', () => {
  const chunk = (name: string, textHash: string) => ({ name, textHash })
  const vec = (x: number) => [Float32Array.from({ length: 4 }, () => x)]
  const extracted = (...chunks: { name: string; textHash: string }[]) => ({ chunks }) as unknown as Extracted

  it('finds vectors by chunk text hash across blobs, and only for its own model', () => {
    const dir = tempDir('semindex-cache-')
    const store = new Store(dir, 'm1')
    store.writeChunks('aa11', 'ts', extracted(chunk('a', 'ha'), chunk('b', 'hb')))
    store.writeVectors('aa11', 'ts', [vec(1), []])
    store.writeChunks('bb22', 'ts', extracted(chunk('c', 'hc')))
    store.writeVectors('bb22', 'ts', [vec(2)])
    const other = new Store(dir, 'm2')
    other.writeChunks('cc33', 'ts', extracted(chunk('d', 'hd')))
    other.writeVectors('cc33', 'ts', [vec(3)])

    const found = store.vectorsByHash(new Set(['ha', 'hb', 'hc', 'hd', 'nope']), 4)
    expect([...found.keys()].sort()).toEqual(['ha', 'hc'])
    expect(found.get('hc')?.[0]?.[0]).toBeCloseTo(2, 2)
  })
})
