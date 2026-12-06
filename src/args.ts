import { resolve } from 'node:path'

// Paths go to the server as absolute ones: the server resolves against its own working directory,
// which is wherever the first client started it, often another worktree of the same repo.

/** The directories a command names, or the current one, as absolute paths. */
export function absoluteDirs(args: string[], cwd = process.cwd()): string[] {
  return (args.length ? args : ['.']).map((d) => resolve(cwd, d))
}

/** `<file>[:line]` with the file as an absolute path. */
export function parseFileSpec(spec: string, cwd = process.cwd()): { file: string; line?: number } {
  const m = /^(.*?)(?::(\d+))?$/.exec(spec)
  const file = resolve(cwd, m?.[1] ?? spec)
  return m?.[2] ? { file, line: Number(m[2]) } : { file }
}

/** A TCP port from a command-line string: decimal digits only, 0 to 65535 (`Number('')` would be 0). */
export function parsePort(text: string): number {
  const port = /^\d+$/.test(text) ? Number(text) : NaN
  if (!(port <= 65535)) throw new Error('--port must be an integer from 0 to 65535')
  return port
}

/** A listening address from a command-line string; an empty one is refused, not taken as "all interfaces". */
export function parseHost(text: string): string {
  if (text.trim() === '') throw new Error('--host needs an address')
  return text
}

/** The options of `serve-embeddings`: port 8089 and host 127.0.0.1 unless given, the key from SEMINDEX_EMBED_KEY. */
export function embedServerOptions(
  values: { port?: string; host?: string },
  env: NodeJS.ProcessEnv
): { port: number; host: string; key?: string } {
  return {
    port: values.port === undefined ? 8089 : parsePort(values.port),
    host: values.host === undefined ? '127.0.0.1' : parseHost(values.host),
    key: env.SEMINDEX_EMBED_KEY || undefined,
  }
}
