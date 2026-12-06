import { describe, expect, it } from 'vitest'
import { absoluteDirs, embedServerOptions, parseFileSpec, parseHost, parsePort } from '../src/args.js'

describe('absoluteDirs', () => {
  it('resolves relative directories against the caller, not the server', () => {
    expect(absoluteDirs(['.', '../other'], '/repo/wt')).toEqual(['/repo/wt', '/repo/other'])
  })

  it('defaults to the current directory', () => {
    expect(absoluteDirs([], '/repo/wt')).toEqual(['/repo/wt'])
  })
})

describe('parseFileSpec', () => {
  it('resolves a relative file against the caller', () => {
    expect(parseFileSpec('src/a.ts', '/repo/wt')).toEqual({ file: '/repo/wt/src/a.ts' })
  })

  it('keeps the line', () => {
    expect(parseFileSpec('src/a.ts:12', '/repo/wt')).toEqual({ file: '/repo/wt/src/a.ts', line: 12 })
  })

  it('leaves an absolute file as it is', () => {
    expect(parseFileSpec('/x/b.ts', '/repo/wt')).toEqual({ file: '/x/b.ts' })
  })
})

describe('parsePort', () => {
  it('accepts decimal ports from 0 to 65535', () => {
    expect(parsePort('0')).toBe(0)
    expect(parsePort('8089')).toBe(8089)
    expect(parsePort('65535')).toBe(65535)
  })

  it.each(['', ' ', '-1', '1.5', '1e3', '0x10', 'abc', '65536', ' 80'])('refuses %j', (text) => {
    expect(() => parsePort(text)).toThrow('--port must be an integer from 0 to 65535')
  })
})

describe('parseHost', () => {
  it.each(['0.0.0.0', '127.0.0.1', '::'])('accepts %j as it is', (text) => {
    expect(parseHost(text)).toBe(text)
  })

  it.each(['', ' '])('refuses %j', (text) => {
    expect(() => parseHost(text)).toThrow('--host needs an address')
  })
})

describe('embedServerOptions', () => {
  it('defaults to port 8089 on 127.0.0.1 with no key', () => {
    expect(embedServerOptions({}, {})).toEqual({ port: 8089, host: '127.0.0.1', key: undefined })
    expect(embedServerOptions({}, { SEMINDEX_EMBED_KEY: '' })).toEqual({
      port: 8089,
      host: '127.0.0.1',
      key: undefined,
    })
  })

  it('takes --port, --host and SEMINDEX_EMBED_KEY', () => {
    expect(embedServerOptions({ port: '0', host: '0.0.0.0' }, { SEMINDEX_EMBED_KEY: 'k' })).toEqual({
      port: 0,
      host: '0.0.0.0',
      key: 'k',
    })
  })

  it('refuses an empty --host', () => {
    expect(() => embedServerOptions({ host: '' }, {})).toThrow('--host needs an address')
  })
})
