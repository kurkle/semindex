import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { OnnxEmbedder, TextSplitter } from '../src/embed.js'
import { isModelCached, modelDir } from '../src/model.js'
import { defaultCacheDir } from '../src/store.js'
import { CASES } from './embed-cases.js'

const cache = defaultCacheDir()
const golden = JSON.parse(readFileSync(new URL('./fixtures/embed-golden.json', import.meta.url), 'utf8')) as Record<
  string,
  { ids: number[][]; vecs: number[][] }
>

/** The golden file was recorded from the code before TextSplitter was extracted. Runs only where the model is cached. */
describe.skipIf(!isModelCached(cache))('TextSplitter and OnnxEmbedder.embedTokens', () => {
  it.each(CASES)('TextSplitter gives the recorded parts: $name', ({ name, text, opts }) => {
    const splitter = TextSplitter.load(modelDir(cache))
    expect(splitter.split([text], opts)[0]).toEqual(golden[name]?.ids)
  })

  it('splits several texts at once, one list of parts per text', () => {
    const splitter = TextSplitter.load(modelDir(cache))
    const [a, b] = [CASES[0], CASES[2]]
    expect(splitter.split([a?.text ?? '', b?.text ?? ''])).toEqual([
      golden[a?.name ?? '']?.ids,
      golden[b?.name ?? '']?.ids,
    ])
  })

  it('embed gives the recorded vectors', async () => {
    const e = await OnnxEmbedder.load(modelDir(cache))
    for (const { name, text, opts } of CASES) {
      const got = await e.embed([text], opts)
      const want = golden[name]?.vecs ?? []
      expect(got[0]?.length, name).toBe(want.length)
      want.forEach((w, i) => {
        w.forEach((x, j) => {
          expect(got[0]?.[i]?.[j] ?? 0, `${name} ${i} ${j}`).toBeCloseTo(x, 5)
        })
      })
    }
  }, 300_000)

  it('embedTokens returns vectors in input order whatever the lengths', async () => {
    const e = await OnnxEmbedder.load(modelDir(cache))
    const splitter = TextSplitter.load(modelDir(cache))
    const texts = CASES.filter((c) => !c.opts.query && c.text).map((c) => c.text)
    const parts = splitter.split(texts).flat()
    const vecs = await e.embedTokens(parts)
    expect(vecs.length).toBe(parts.length)
    const cos = (x: Float32Array, y: Float32Array): number => x.reduce((s, v, i) => s + v * (y[i] ?? 0), 0)
    const reversed = await e.embedTokens([...parts].reverse())
    parts.forEach((_, i) => {
      expect(cos(vecs[i] ?? new Float32Array(), reversed[parts.length - 1 - i] ?? new Float32Array())).toBeGreaterThan(
        0.9999
      )
    })
  }, 300_000)
})
