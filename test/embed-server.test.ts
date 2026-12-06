import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  authorized,
  endpointUrl,
  isLoopback,
  keylessWarning,
  MAX_INPUTS,
  parseRequest,
  serveEmbeddings,
  type TokenEmbedder,
} from '../src/embed-server.js'
import { isModelCached, MODEL } from '../src/model.js'
import { defaultCacheDir } from '../src/store.js'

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
    await start(new Fake())
    const { port } = (server as Server).address() as AddressInfo
    expect((await fetch(`http://127.0.0.1:${port}/other`, { method: 'POST', body: '{}' })).status).toBe(404)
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

describe('serveEmbeddings on another host', () => {
  it('listens on 0.0.0.0, answers on 127.0.0.1 and warns once without a key', async () => {
    const logged: string[] = []
    server = await serveEmbeddings(new Fake(), { port: 0, host: '0.0.0.0' }, (m) => logged.push(m))
    const { address, port } = server.address() as AddressInfo
    expect(address).toBe('0.0.0.0')
    const res = await fetch(`http://127.0.0.1:${port}/v1/embeddings`, {
      method: 'POST',
      body: JSON.stringify(req([[1]])),
    })
    expect(res.status).toBe(200)
    expect(logged).toEqual([keylessWarning('0.0.0.0', undefined)])
  })

  it('still refuses a request without the token with 401, and warns nothing', async () => {
    const logged: string[] = []
    server = await serveEmbeddings(new Fake(), { port: 0, host: '0.0.0.0', key: 'secret' }, (m) => logged.push(m))
    const { port } = server.address() as AddressInfo
    const res = await fetch(`http://127.0.0.1:${port}/v1/embeddings`, {
      method: 'POST',
      body: JSON.stringify(req([[1]])),
    })
    expect(res.status).toBe(401)
    expect(logged).toEqual([])
  })

  it('warns nothing on loopback without a key', async () => {
    const logged: string[] = []
    server = await serveEmbeddings(new Fake(), { port: 0 }, (m) => logged.push(m))
    expect(logged).toEqual([])
  })

  it.each([
    ['127.0.0.1', true],
    ['127.1.2.3', true],
    ['::1', true],
    ['localhost', true],
    ['0.0.0.0', false],
    ['::', false],
    ['10.0.0.5', false],
    ['127.0.0.1.example', false],
  ])('isLoopback(%j) is %s', (host, want) => {
    expect(isLoopback(host)).toBe(want)
  })

  it.each([
    ['0.0.0.0', undefined, true],
    ['::', undefined, true],
    ['0.0.0.0', 'k', false],
    ['127.0.0.1', undefined, false],
  ])('keylessWarning(%j, %j) warns: %s', (host, key, want) => {
    const w = keylessWarning(host, key)
    expect(w !== undefined).toBe(want)
    if (w) expect(w).toContain(host)
    if (w) expect(w).toContain('SEMINDEX_EMBED_KEY')
  })

  it.each([
    [{ address: '127.0.0.1', family: 'IPv4', port: 8089 }, 'http://127.0.0.1:8089/v1/embeddings'],
    [{ address: '::', family: 'IPv6', port: 1 }, 'http://[::]:1/v1/embeddings'],
    [{ address: '::1', family: 'IPv6', port: 8089 }, 'http://[::1]:8089/v1/embeddings'],
  ])('endpointUrl(%j) is %s', (a, want) => {
    expect(endpointUrl(a)).toBe(want)
    expect(new URL(want).port).toBe(String(a.port))
  })
})

/** The command must stay alive after it starts listening: main() ends without exit() for it. Needs the model. */
describe.skipIf(!isModelCached(defaultCacheDir()))('semindex serve-embeddings', () => {
  it.each([
    [[], 'http://127.0.0.1:'],
    [['--host', '0.0.0.0'], 'http://0.0.0.0:'],
  ])(
    'keeps listening after startup with %j, and logs the URL it listens on',
    async (hostArgs, prefix) => {
      const out = mkdtempSync(join(process.cwd(), 'node_modules', '.embed-server-'))
      execFileSync('npx', ['tsc', '-p', 'tsconfig.build.json', '--outDir', out], { stdio: 'ignore' })
      const child = spawn('node', [join(out, 'cli.js'), 'serve-embeddings', '--port', '0', ...hostArgs], {
        stdio: ['ignore', 'ignore', 'pipe'],
      })
      try {
        const url = await new Promise<string>((resolve, reject) => {
          let log = ''
          child.stderr.on('data', (d) => {
            log += String(d)
            const m = /serving embeddings on (http:\S+)/.exec(log)
            if (m?.[1]) resolve(m[1])
          })
          child.once('exit', () => reject(new Error(`exited early: ${log}`)))
        })
        await new Promise((r) => setTimeout(r, 1000))
        expect(child.exitCode).toBeNull()
        expect(url.startsWith(prefix)).toBe(true)
        const local = url.replace('0.0.0.0', '127.0.0.1')
        const res = await fetch(local, { method: 'POST', body: JSON.stringify({ model: MODEL.id, input: [[1, 2]] }) })
        expect(res.status).toBe(200)
      } finally {
        child.kill()
        rmSync(out, { recursive: true, force: true })
      }
    },
    120_000
  )
})
