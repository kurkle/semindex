import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { authorized, MAX_INPUTS, parseRequest, serveEmbeddings, type TokenEmbedder } from '../src/embed-server.js'
import { MODEL } from '../src/model.js'

/** Vectors that say where they came from: [1, length of the text] for strings, [2, first id] for id arrays. */
class Fake implements TokenEmbedder {
  readonly dims = 2
  failNext = false
  embedCalls: { texts: string[]; firstPart?: boolean }[] = []
  tokenCalls: number[][][] = []
  async embed(texts: string[], opts?: { firstPart?: boolean }): Promise<Float32Array[][]> {
    this.embedCalls.push({ texts, firstPart: opts?.firstPart })
    if (this.failNext) {
      this.failNext = false
      throw new Error('boom')
    }
    return texts.map((t) => [new Float32Array([1, t.length]), new Float32Array([9, 9])])
  }
  async embedTokens(parts: number[][]): Promise<Float32Array[]> {
    this.tokenCalls.push(parts)
    return parts.map((p) => new Float32Array([2, p[0] ?? 0]))
  }
}

let server: Server | null = null
afterEach(async () => {
  await new Promise((r) => (server ? server.close(r) : r(null)))
  server = null
})

async function start(fake: Fake, key?: string): Promise<(body: unknown, token?: string) => Promise<Response>> {
  server = await serveEmbeddings(fake, { port: 0, key }, () => {})
  const { address, port } = server.address() as AddressInfo
  expect(address).toBe('127.0.0.1')
  return (body, token) =>
    fetch(`http://127.0.0.1:${port}/v1/embeddings`, {
      method: 'POST',
      headers: token ? { authorization: `Bearer ${token}` } : {},
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })
}

const req = (input: unknown) => ({ model: MODEL.id, input })

describe('serveEmbeddings', () => {
  it('answers the fake vectors in input order, ids never re-tokenized, strings as the first part', async () => {
    const fake = new Fake()
    const post = await start(fake)
    const res = await post(req(['abc', [7, 8], 'z']))
    expect(res.status).toBe(200)
    const body = (await res.json()) as { data: { index: number; embedding: number[] }[] }
    expect(body.data.map((d) => d.index)).toEqual([0, 1, 2])
    expect(body.data.map((d) => d.embedding)).toEqual([
      [1, 3],
      [2, 7],
      [1, 1],
    ])
    expect(fake.embedCalls).toEqual([{ texts: ['abc', 'z'], firstPart: true }])
    expect(fake.tokenCalls).toEqual([[[7, 8]]])
  })

  it('refuses another model with 400 and an error body', async () => {
    const post = await start(new Fake())
    const res = await post({ model: 'other', input: ['a'] })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: { message: string } }).error.message).toContain(MODEL.id)
  })

  it('refuses a missing or wrong token with 401 and accepts the right one', async () => {
    const post = await start(new Fake(), 'secret')
    expect((await post(req(['a']))).status).toBe(401)
    expect((await post(req(['a']), 'wrong')).status).toBe(401)
    expect((await post(req(['a']), 'secret')).status).toBe(200)
  })

  it('answers 500 for a failing embedder and serves the next request', async () => {
    const fake = new Fake()
    const post = await start(fake)
    fake.failNext = true
    const bad = await post(req(['a']))
    expect(bad.status).toBe(500)
    expect(((await bad.json()) as { error: { message: string } }).error.message).toBeTruthy()
    expect((await post(req(['a']))).status).toBe(200)
  })

  it('answers 404 for another path', async () => {
    const post = await start(new Fake())
    const { port } = (server as Server).address() as AddressInfo
    expect((await fetch(`http://127.0.0.1:${port}/other`, { method: 'POST', body: '{}' })).status).toBe(404)
    expect(post).toBeTruthy()
  })

  it('answers 400 for malformed JSON', async () => {
    const post = await start(new Fake())
    expect((await post('{nope')).status).toBe(400)
  })
})

describe('parseRequest', () => {
  const bad: [string, unknown][] = [
    ['no input', { model: MODEL.id }],
    ['empty input', req([])],
    ['input not an array', req('a')],
    ['257 inputs', req(new Array(MAX_INPUTS + 1).fill('a'))],
    ['511 ids', req([new Array(511).fill(1)])],
    ['no ids', req([[]])],
    ['negative id', req([[-1]])],
    ['fractional id', req([[1.5]])],
    ['id past 2^31-1', req([[2 ** 31]])],
    ['a number element', req([5])],
    ['an array of arrays', req([[[1]]])],
    ['a null body', null],
  ]
  it.each(bad)('refuses %s with 400', (_, body) => {
    expect(() => parseRequest(JSON.stringify(body))).toThrow(expect.objectContaining({ status: 400 }))
  })

  it('accepts 510 ids and 256 inputs', () => {
    expect(parseRequest(JSON.stringify(req([new Array(510).fill(0)])))).toHaveLength(1)
    expect(parseRequest(JSON.stringify(req(new Array(MAX_INPUTS).fill('a'))))).toHaveLength(MAX_INPUTS)
  })
})

describe('authorized', () => {
  it.each([
    [undefined, undefined, true],
    [undefined, 'k', false],
    ['Bearer k', 'k', true],
    ['Bearer x', 'k', false],
    ['Bearer kk', 'k', false],
    ['k', 'k', false],
  ])('header %s with key %s is %s', (header, key, want) => {
    expect(authorized(header, key)).toBe(want)
  })
})
