import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { OnnxEmbedder, TextSplitter } from '../src/embed.js'
import { RemoteEmbedder } from '../src/embed-remote.js'
import { serveEmbeddings } from '../src/embed-server.js'
import { readEvents } from '../src/events.js'
import { isModelCached, MODEL, modelDir } from '../src/model.js'
import { defaultCacheDir } from '../src/store.js'
import { makeRepo, tempDir, writeFiles } from './helpers.js'

const cache = defaultCacheDir()
const cached = isModelCached(cache)

const cos = (a: Float32Array, b: Float32Array): number => a.reduce((s, x, i) => s + x * (b[i] ?? 0), 0)

function listen(handler: Parameters<typeof createServer>[1]): Promise<{ server: Server; url: string }> {
  const server = createServer(handler)
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` })
    )
  )
}

/** A splitter that needs no tokenizer: every text is one part of two ids. */
const stub = { split: (texts: string[]) => texts.map(() => [[1, 2]]) }

async function deadUrl(): Promise<string> {
  const { server, url } = await listen(() => {})
  await new Promise((r) => server.close(r))
  return url
}

describe('RemoteEmbedder without a model', () => {
  it('rejects with an error naming the URL when the port is closed', async () => {
    const url = await deadUrl()
    await expect(new RemoteEmbedder(stub, url).embed(['x'])).rejects.toThrow(`embedding endpoint ${url}`)
  })

  it('names the URL and the 400 message when the endpoint refuses the model', async () => {
    // Same body shape as serveEmbeddings' answer for a wrong model (pinned against the real server below).
    const { server, url } = await listen((_req, res) => {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: `model must be ${MODEL.id}` } }))
    })
    try {
      await expect(new RemoteEmbedder(stub, url).embed(['x'])).rejects.toThrow(
        `embedding endpoint ${url}: HTTP 400: model must be ${MODEL.id}`
      )
    } finally {
      server.close()
    }
  })

  it.each([
    ['an empty object', '{}'],
    ['text that is not JSON', 'oops'],
    ['an embedding of the wrong size', JSON.stringify({ data: [{ index: 0, embedding: [1, 2] }] })],
    ['an index out of order', JSON.stringify({ data: [{ index: 3, embedding: new Array(768).fill(0) }] })],
  ])('names the URL for %s with status 200', async (_name, body) => {
    const { server, url } = await listen((_req, res) => res.end(body))
    try {
      await expect(new RemoteEmbedder(stub, url).embed(['x'])).rejects.toThrow(`embedding endpoint ${url}`)
    } finally {
      server.close()
    }
  })

  it('sends the model id, the token ids and the bearer key, and regroups the vectors per text', async () => {
    let seen: { auth?: string; body?: { model: string; input: number[][] } } = {}
    const { server, url } = await listen((req, res) => {
      let text = ''
      req.on('data', (c) => {
        text += c
      })
      req.on('end', () => {
        const body = JSON.parse(text)
        seen = { auth: req.headers.authorization, body }
        const data = body.input.map((_: unknown, index: number) => ({ index, embedding: new Array(768).fill(index) }))
        res.end(JSON.stringify({ data }))
      })
    })
    try {
      const split = { split: () => [[[1], [2]], [[3]]] }
      const out = await new RemoteEmbedder(split, `${url}/`, 'k').embed(['a', 'b'])
      expect(seen.auth).toBe('Bearer k')
      expect(seen.body).toEqual({ model: MODEL.id, input: [[1], [2], [3]] })
      expect(out.map((parts) => parts.map((v) => v[0]))).toEqual([[0, 1], [2]])
    } finally {
      server.close()
    }
  })

  it('sends at most 256 inputs per request', async () => {
    const sizes: number[] = []
    const { server, url } = await listen((req, res) => {
      let text = ''
      req.on('data', (c) => {
        text += c
      })
      req.on('end', () => {
        const input: number[][] = JSON.parse(text).input
        sizes.push(input.length)
        res.end(JSON.stringify({ data: input.map((_, index) => ({ index, embedding: new Array(768).fill(0) })) }))
      })
    })
    try {
      const out = await new RemoteEmbedder(stub, url).embed(new Array(300).fill('x'))
      expect(out).toHaveLength(300)
      expect(sizes).toEqual([256, 44])
    } finally {
      server.close()
    }
  })
})

describe('RemoteEmbedder against the real endpoint with a fake model', () => {
  let server: Server
  let url: string
  const fake = {
    dims: MODEL.dims,
    embed: async () => [],
    embedTokens: async (parts: number[][]) => parts.map(() => new Float32Array(MODEL.dims)),
  }

  beforeAll(async () => {
    server = await serveEmbeddings(fake, { port: 0, key: 'secret' }, () => {})
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  afterAll(() => server?.close())

  it('reports a missing key as a 401 naming the URL', async () => {
    await expect(new RemoteEmbedder(stub, url).embed(['x'])).rejects.toThrow(`embedding endpoint ${url}: HTTP 401`)
  })

  it('gets the 400 the stub above copies for another model name', async () => {
    const res = await fetch(`${url}/v1/embeddings`, {
      method: 'POST',
      headers: { authorization: 'Bearer secret' },
      body: JSON.stringify({ model: 'other', input: [[1]] }),
    })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: { message: `model must be ${MODEL.id}` } })
  })

  it('embeds token ids with the right key', async () => {
    const out = await new RemoteEmbedder(stub, url, 'secret').embed(['x'])
    expect(out).toHaveLength(1)
    expect(out[0]?.[0]).toHaveLength(MODEL.dims)
  })
})

describe.skipIf(!cached)('RemoteEmbedder against serveEmbeddings', () => {
  let onnx: OnnxEmbedder
  let server: Server
  let url: string
  const long = Array.from({ length: 400 }, (_, i) => `const value${i} = compute(${i})`).join('\n')
  const splitter = () => TextSplitter.load(modelDir(cache))

  beforeAll(async () => {
    onnx = await OnnxEmbedder.load(modelDir(cache))
    server = await serveEmbeddings(onnx, { port: 0, key: 'secret' }, () => {})
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  }, 120_000)
  afterAll(() => server?.close())

  it.each([
    ['texts', ['function sum(a, b) { return a + b }', 'async function sendMail(to) { await ses.send(to) }'], {}],
    ['a long text', [long], {}],
    ['a query', ['add two numbers'], { query: true }],
  ])(
    'gives the vectors of the local model for %s',
    async (_name, texts, opts) => {
      const remote = await new RemoteEmbedder(splitter(), url, 'secret').embed(texts, opts)
      const local = await onnx.embed(texts, opts)
      expect(remote.map((p) => p.length)).toEqual(local.map((p) => p.length))
      for (const [i, parts] of local.entries())
        for (const [j, v] of parts.entries()) expect(cos(remote[i]?.[j] as Float32Array, v)).toBeGreaterThan(0.9999)
      if (texts[0] === long) expect(local[0]?.length).toBeGreaterThan(1)
    },
    120_000
  )
})

/**
 * The built CLI with the endpoint down: a command fails and says which URL, the hook stays silent and logs it.
 * Uses a tiny tokenizer fixture, so it needs neither the model nor a download.
 */
describe('semindex with SEMINDEX_EMBED_URL unreachable', () => {
  let out: string
  let env: NodeJS.ProcessEnv
  let repo: string
  let url: string
  const cacheDir = tempDir('semindex-remote-cache-')

  beforeAll(async () => {
    out = mkdtempSync(join(process.cwd(), 'node_modules', '.embed-remote-'))
    execFileSync('npx', ['tsc', '-p', 'tsconfig.build.json', '--outDir', out], { stdio: 'ignore' })
    url = await deadUrl()
    env = {
      ...process.env,
      SEMINDEX_MODEL_DIR: join(process.cwd(), 'test', 'fixtures', 'tokenizer'),
      SEMINDEX_EMBED_URL: url,
      SEMINDEX_CACHE: cacheDir,
    }
    repo = makeRepo({ 'src/a.ts': 'export function a(x: number) { return x + 1 }\n' })
    writeFiles(repo, {
      'src/b.ts': 'export function sumAll(xs: number[]) { let t = 0; for (const x of xs) t += x; return t }\n',
    })
  }, 120_000)
  afterAll(() => rmSync(out, { recursive: true, force: true }))

  const cli = (args: string[], input = '') =>
    spawnSync('node', [join(out, 'cli.js'), ...args, '--local', '--cache', cacheDir], { env, input, encoding: 'utf8' })

  it('makes a command exit non-zero and name the URL', () => {
    const r = cli(['index', repo])
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain(url)
  }, 120_000)

  it('sends SEMINDEX_EMBED_KEY as a bearer token', async () => {
    const seen: (string | undefined)[] = []
    const { server, url: live } = await listen((req, res) => {
      seen.push(req.headers.authorization)
      res.writeHead(500)
      res.end('{}')
    })
    try {
      const run = await promisify(execFile)(
        'node',
        [join(out, 'cli.js'), 'index', repo, '--local', '--cache', cacheDir],
        {
          env: { ...env, SEMINDEX_EMBED_URL: live, SEMINDEX_EMBED_KEY: 'k' },
        }
      ).then(
        () => 0,
        (e: { code?: number }) => e.code ?? 1
      )
      expect(run).not.toBe(0)
      expect(seen).toContain('Bearer k')
    } finally {
      server.close()
    }
  }, 120_000)

  it('keeps the hook silent, exits 0 and logs the failure', () => {
    expect(cli(['register', repo]).status).toBe(0)
    const input = JSON.stringify({
      hook_event_name: 'PostToolUse',
      tool_name: 'Write',
      tool_input: { file_path: join(repo, 'src/b.ts') },
      cwd: repo,
    })
    const r = cli(['hook'], input)
    expect(r.status).toBe(0)
    expect(r.stdout).toBe('')
    const events = readEvents(cacheDir)
    expect(events.at(-1)?.outcome).toBe('error')
    expect(events.at(-1)?.message).toContain(url)
  }, 120_000)

  // Checked before the model loads, so these need neither the model nor a download.
  it.each([
    [['--host', ''], '--host needs an address'],
    [['--host'], "Option '--host <value>' argument missing"],
  ])(
    'makes serve-embeddings %j exit non-zero and name the option',
    (hostArgs, message) => {
      const r = spawnSync('node', [join(out, 'cli.js'), 'serve-embeddings', '--port', '0', ...hostArgs], {
        env,
        encoding: 'utf8',
      })
      expect(r.status).not.toBe(0)
      expect(r.stderr).toContain(message)
      expect(r.stderr).not.toContain('Unknown option')
    },
    120_000
  )
})
