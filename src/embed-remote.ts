import type { Embedder, EmbedOptions, TextSplitter } from './embed.js'
import { MAX_INPUTS } from './embed-server.js'
import { MODEL } from './model.js'

const TIMEOUT_MS = 120_000

/**
 * Embeds through an OpenAI-compatible `POST /v1/embeddings` endpoint (`semindex serve-embeddings`), so this
 * process loads no `model.onnx`. Texts are split and the query prefix added here; the endpoint gets token ids.
 * Every failure throws an error that names the URL; nothing falls back to a local model.
 */
export class RemoteEmbedder implements Embedder {
  readonly dims = MODEL.dims
  private readonly endpoint: string

  constructor(
    private readonly splitter: Pick<TextSplitter, 'split'>,
    private readonly url: string,
    private readonly key?: string
  ) {
    this.endpoint = `${url.replace(/\/+$/, '')}/v1/embeddings`
  }

  async embed(texts: string[], opts: EmbedOptions = {}): Promise<Float32Array[][]> {
    const per = this.splitter.split(texts, opts)
    const ids = per.flat()
    const vecs: Float32Array[] = []
    for (let i = 0; i < ids.length; i += MAX_INPUTS) {
      vecs.push(...(await this.request(ids.slice(i, i + MAX_INPUTS))))
    }
    let next = 0
    return per.map((parts) => vecs.slice(next, (next += parts.length)))
  }

  private fail(what: string): Error {
    return new Error(`embedding endpoint ${this.url}: ${what}`)
  }

  private async request(input: number[][]): Promise<Float32Array[]> {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (this.key) headers.authorization = `Bearer ${this.key}`
    let res: Response
    let text: string
    try {
      res = await fetch(this.endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: MODEL.id, input }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      text = await res.text()
    } catch (e) {
      throw this.fail(e instanceof Error ? e.message : String(e))
    }
    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      if (!res.ok) throw this.fail(`HTTP ${res.status}`)
      throw this.fail('the answer is not valid JSON')
    }
    if (!res.ok) {
      const message = (body as { error?: { message?: unknown } } | null)?.error?.message
      throw this.fail(`HTTP ${res.status}${typeof message === 'string' ? `: ${message}` : ''}`)
    }
    const data = (body as { data?: unknown } | null)?.data
    if (!Array.isArray(data) || data.length !== input.length)
      throw this.fail('the answer holds the wrong number of embeddings')
    return data.map((item: { index?: unknown; embedding?: unknown }, i) => {
      const e = item?.embedding
      const ok =
        item?.index === i &&
        Array.isArray(e) &&
        e.length === this.dims &&
        e.every((x) => typeof x === 'number' && Number.isFinite(x))
      if (!ok) throw this.fail(`embedding ${i} is malformed`)
      return Float32Array.from(e as number[])
    })
  }
}
