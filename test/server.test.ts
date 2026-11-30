import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { call, startServer } from '../src/client.js'
import { serve, socketPath } from '../src/server.js'
import type { Service } from '../src/service.js'
import { tempDir } from './helpers.js'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('socket directory', () => {
  it('puts the socket in the cache dir when SEMINDEX_SOCKET_DIR is unset', () => {
    vi.stubEnv('SEMINDEX_SOCKET_DIR', '')
    const cache = tempDir('semindex-cache-')
    expect(socketPath(cache)).toBe(join(cache, 'serve.sock'))
  })

  it('puts the socket in SEMINDEX_SOCKET_DIR when it is set', () => {
    const sockets = tempDir('semindex-sock-')
    vi.stubEnv('SEMINDEX_SOCKET_DIR', sockets)
    expect(socketPath(tempDir('semindex-cache-'))).toBe(join(sockets, 'serve.sock'))
  })

  it('gives each long socket dir its own socket in the temp dir', () => {
    const cache = tempDir('semindex-cache-')
    const long = (n: string) => join(tmpdir(), n.repeat(120))
    vi.stubEnv('SEMINDEX_SOCKET_DIR', long('a'))
    const a = socketPath(cache)
    vi.stubEnv('SEMINDEX_SOCKET_DIR', long('b'))
    const b = socketPath(cache)
    expect(a.startsWith(tmpdir())).toBe(true)
    expect(b.startsWith(tmpdir())).toBe(true)
    expect(a).not.toBe(b)
  })

  it('serves on a socket in SEMINDEX_SOCKET_DIR, making the dir, and leaves none in the cache dir', async () => {
    const cache = tempDir('semindex-cache-')
    const sockets = join(tempDir('semindex-sock-'), 'pod')
    vi.stubEnv('SEMINDEX_SOCKET_DIR', sockets)
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    const service = { cacheDir: cache, busy: () => false } as unknown as Service
    await serve(service, async () => 'ok', 60_000)
    expect(existsSync(join(sockets, 'serve.sock'))).toBe(true)
    expect(existsSync(join(cache, 'serve.sock'))).toBe(false)
    expect(await call(cache, 'status', {}, () => {}, false)).toBe('ok')
    expect(await call(cache, 'stop', {}, () => {}, false)).toBe('stopping')
    // the server exits shortly after stopping; wait for it while process.exit is still stubbed
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0))
  })

  it('writes serve.log to SEMINDEX_SOCKET_DIR, not the cache dir', async () => {
    const cache = tempDir('semindex-cache-')
    const sockets = join(tempDir('semindex-sock-'), 'pod')
    vi.stubEnv('SEMINDEX_SOCKET_DIR', sockets)
    const cli = join(tempDir('semindex-cli-'), 'cli.mjs')
    writeFileSync(cli, 'console.log("started " + process.env.SEMINDEX_SOCKET_DIR)\n')
    const child = startServer(cache, cli)
    await new Promise((r) => child.once('exit', r))
    expect(readFileSync(join(sockets, 'serve.log'), 'utf8')).toBe(`started ${sockets}\n`)
    expect(existsSync(join(cache, 'serve.log'))).toBe(false)
  })
})
