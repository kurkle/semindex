import { timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { MAX_TOKENS } from './constants.js'
import type { Embedder } from './embed.js'
import { MODEL } from './model.js'

/** An embedder that also embeds token ids given by the caller (`OnnxEmbedder` does). */
export interface TokenEmbedder extends Embedder {
  embedTokens(parts: number[][]): Promise<Float32Array[]>
}

export const MAX_INPUTS = 256
const MAX_BODY_BYTES = 4 * 1024 * 1024
const MAX_ID = 2 ** 31 - 1

/** A request the server refuses, with the HTTP status that tells the caller why. */
class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message)
  }
}

type Input = string | number[]

/** Checks a request body and returns its inputs; throws a 400 `HttpError` for anything malformed. */
export function parseRequest(text: string): Input[] {
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    throw new HttpError(400, 'the body is not valid JSON')
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body))
    throw new HttpError(400, 'the body must be an object')
  const { model, input } = body as { model?: unknown; input?: unknown }
  if (model !== MODEL.id) throw new HttpError(400, `model must be ${MODEL.id}`)
  if (!Array.isArray(input) || input.length === 0) throw new HttpError(400, 'input must be a non-empty array')
  if (input.length > MAX_INPUTS) throw new HttpError(400, `input holds at most ${MAX_INPUTS} items`)
  for (const item of input) {
    if (typeof item === 'string') continue
    const ok =
      Array.isArray(item) &&
      item.length >= 1 &&
      item.length <= MAX_TOKENS - 2 &&
      item.every((id) => Number.isInteger(id) && id >= 0 && id <= MAX_ID)
    if (!ok) {
      throw new HttpError(
        400,
        `each input is a string or an array of 1 to ${MAX_TOKENS - 2} token ids (integers from 0 to ${MAX_ID})`
      )
    }
  }
  return input as Input[]
}

/** True when the Authorization header carries the key as a bearer token (or no key is required). */
export function authorized(header: string | undefined, key: string | undefined): boolean {
  if (!key) return true
  const want = Buffer.from(`Bearer ${key}`)
  const got = Buffer.from(header ?? '')
  return got.length === want.length && timingSafeEqual(got, want)
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'the body is too large')
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

/** Embeds the inputs in order: strings as one part (`firstPart`), id arrays as given. */
async function embedInputs(embedder: TokenEmbedder, inputs: Input[]): Promise<Float32Array[]> {
  const strings = inputs.filter((i): i is string => typeof i === 'string')
  const ids = inputs.filter((i): i is number[] => typeof i !== 'string')
  const fromStrings = strings.length > 0 ? (await embedder.embed(strings, { firstPart: true })).map((p) => p[0]) : []
  const fromIds = ids.length > 0 ? await embedder.embedTokens(ids) : []
  let s = 0
  let t = 0
  return inputs.map((i) => (typeof i === 'string' ? fromStrings[s++] : fromIds[t++]) as Float32Array)
}

/** True for an address only this machine can reach: 127.0.0.0/8, ::1 or `localhost`. */
export function isLoopback(host: string): boolean {
  return host === 'localhost' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host)
}

/** The endpoint URL of a listening server; an IPv6 address goes in brackets, as a URL needs. */
export function endpointUrl(a: AddressInfo): string {
  const host = a.family === 'IPv6' ? `[${a.address}]` : a.address
  return `http://${host}:${a.port}/v1/embeddings`
}

/** The warning for a port open beyond this machine with no key, or undefined when there is none to give. */
export function keylessWarning(host: string, key: string | undefined): string | undefined {
  if (key || isLoopback(host)) return undefined
  return `semindex: warning: listening on ${host} without SEMINDEX_EMBED_KEY, so anyone who can reach the port can use it`
}

/**
 * Serves `POST /v1/embeddings` (OpenAI-compatible) on `host`, 127.0.0.1 unless another is given. With a `key`,
 * requests need it as a bearer token; on a host other than loopback without one, it logs a warning once.
 * Resolves once the server is listening; port 0 picks a free port.
 */
export function serveEmbeddings(
  embedder: TokenEmbedder,
  opts: { port: number; host?: string; key?: string },
  log: (msg: string) => void = (m) => console.error(m)
): Promise<Server> {
  // The model runs one request at a time; a failed job must not stop the ones queued behind it.
  let chain: Promise<unknown> = Promise.resolve()
  const serial = <T>(job: () => Promise<T>): Promise<T> => {
    const next = chain.then(job, job)
    chain = next
    return next
  }
  const server = createServer(async (req, res) => {
    try {
      if (!authorized(req.headers.authorization, opts.key)) throw new HttpError(401, 'missing or wrong bearer token')
      if (req.method !== 'POST' || req.url !== '/v1/embeddings') throw new HttpError(404, 'not found')
      const inputs = parseRequest(await readBody(req))
      const vecs = await serial(() => embedInputs(embedder, inputs))
      send(res, 200, {
        object: 'list',
        model: MODEL.id,
        data: vecs.map((v, index) => ({ object: 'embedding', index, embedding: Array.from(v) })),
      })
    } catch (e) {
      if (e instanceof HttpError) return send(res, e.status, { error: { message: e.message } })
      log(`embeddings request failed: ${e instanceof Error ? e.message : String(e)}`)
      send(res, 500, { error: { message: 'embedding failed' } })
    }
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    const host = opts.host ?? '127.0.0.1'
    server.listen(opts.port, host, () => {
      const warning = keylessWarning(host, opts.key)
      if (warning) log(warning)
      resolve(server)
    })
  })
}
