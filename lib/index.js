// dsh-rw-media — host half.
//
// Why this plugin exists: the right-column explorer opens a file through the
// `sidebarRightTabs` registry, and dsh-remote claims every
// `dsh-resource://file/session/**` address for its text editor, which answers a
// binary file with "请用「下载」查看". A video therefore cannot be watched in
// place. This plugin claims the media extensions with a LONGER pattern (the
// registry ranks by matched-pattern length first), and serves the bytes itself
// over HTTP Range so <video> can seek without downloading the whole file.
//
// The bytes come from the same remote host dsh-remote is bound to. The mirror
// directory is the durable record of that binding: `.dsh-remote-meta.json`
// inside it names host/port/username/remotePath — exactly what dsh-remote's
// own lib/binding.js reads host-side. Credentials come from the machine
// registry, keyed by the alias the mirror recorded.

import { createRequire } from 'node:module'
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { homedir } from 'node:os'

export const name = 'rw-media'

/** URL prefix this plugin owns. Deliberately outside /dsh-remote/ and /sidebar/. */
const ROUTE = '/rw-media'

/** Read size per SFTP request: large enough to keep the pipe full, small enough to abort fast. */
const CHUNK_BYTES = 1024 * 1024

/** An idle pooled SSH connection is closed after this long. */
const POOL_IDLE_MS = 60_000

function dshHome() {
  return process.env.DSH_HOME || path.join(homedir(), '.dsh')
}

function mirrorsRoot() {
  return path.join(dshHome(), 'remote-workspaces')
}

/**
 * Resolve `ssh2` out of the profile's node_modules.
 *
 * This plugin is not installed under the profile (it lives in its own
 * directory), so a bare `import 'ssh2'` would not resolve. The profile already
 * depends on it transitively through dsh-remote, and reusing that copy keeps one
 * SSH implementation in the process.
 */
let ssh2Module
function loadSsh2() {
  if (ssh2Module) return ssh2Module
  const home = dshHome()
  const roots = []
  if (process.env.DSH_PROFILE) roots.push(path.join(home, 'profiles', process.env.DSH_PROFILE, 'package.json'))
  roots.push(path.join(home, 'profiles', 'desktop', 'package.json'))
  for (const root of roots) {
    if (!existsSync(root)) continue
    try {
      ssh2Module = createRequire(root)('ssh2')
      return ssh2Module
    } catch { /* try the next profile root */ }
  }
  ssh2Module = createRequire(import.meta.url)('ssh2')
  return ssh2Module
}

/** Separator-insensitive, case-folded containment check for a Windows or POSIX path. */
function isUnder(child, parent) {
  const norm = (value) => String(value).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  const c = norm(child)
  const p = norm(parent)
  return c === p || c.startsWith(p + '/')
}

/**
 * The mirror directory a request names, proven to be one of ours.
 *
 * A caller-supplied directory is only accepted when it really is a mirror under
 * `$DSH_HOME/remote-workspaces` AND carries a readable meta file. Without both
 * checks this route would be an arbitrary-file reader for any local process.
 */
function resolveMirrorDir(requested) {
  if (!requested) return null
  let real
  try {
    real = realpathSync(String(requested))
  } catch {
    return null
  }
  if (!isUnder(real, mirrorsRoot())) return null
  const metaPath = path.join(real, '.dsh-remote-meta.json')
  let meta
  try {
    meta = JSON.parse(readFileSync(metaPath, 'utf8'))
  } catch {
    return null
  }
  if (!meta || !meta.host) return null
  return { dir: real, meta }
}

/**
 * The mirror whose recorded remote root contains `localPath`.
 *
 * Scanned rather than assumed because a session's cwd is a SUBDIRECTORY of the
 * mirror whenever the workspace was opened below its root, and only the mirror
 * itself carries the meta file.
 */
function mirrorContaining(localPath) {
  if (!localPath) return null
  let real
  try {
    real = realpathSync(String(localPath))
  } catch {
    return null
  }
  const root = mirrorsRoot()
  let best = null
  let hostDirs
  try {
    hostDirs = readdirSync(root)
  } catch {
    return null
  }
  for (const hostDir of hostDirs) {
    const hostPath = path.join(root, hostDir)
    if (!statSync(hostPath, { throwIfNoEntry: false })?.isDirectory?.()) continue
    let entries
    try {
      entries = readdirSync(hostPath)
    } catch {
      continue
    }
    for (const entry of entries) {
      const dir = path.join(hostPath, entry)
      if (!existsSync(path.join(dir, '.dsh-remote-meta.json'))) continue
      const found = resolveMirrorDir(dir)
      if (!found) continue
      if (!isUnder(real, found.dir)) continue
      if (!best || found.dir.length > best.dir.length) best = found
    }
  }
  return best
}

/** The machine registry record that owns a mirror's origin. */
function machineFor(meta) {
  const file = path.join(mirrorsRoot(), 'machines.json')
  let registry
  try {
    registry = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    registry = null
  }
  // The registry file carries { currentId, list }; older builds used
  // { machines }. Accept both so a format change cannot silently drop the
  // credentials and leave the route unable to authenticate.
  const list = Array.isArray(registry?.list)
    ? registry.list
    : Array.isArray(registry?.machines)
      ? registry.machines
      : []
  const alias = String(meta.alias || '')
  const byAlias = alias
    ? list.find((m) => m && (m.alias === alias || m.host === alias || m.name === alias))
    : undefined
  const byHost = list.find((m) => m && String(m.host) === String(meta.host) && Number(m.port || 22) === Number(meta.port || 22))
  const record = byAlias || byHost || {}
  return {
    host: String(meta.host),
    port: Number(meta.port) || 22,
    username: String(meta.username || record.username || ''),
    privateKeyPath: record.privateKeyPath || record.key || '',
    passphrase: record.passphrase || '',
    password: record.password || '',
    useAgent: record.useAgent !== false,
  }
}

// ── Connection pool ───────────────────────────────────────────────────────────
// A seek issues several Range requests; a fresh TCP+SSH handshake per request
// would put ~450ms in front of every one of them. One connection per host,
// reused while it is idle for less than POOL_IDLE_MS.
const pools = new Map()

function poolKey(machine) {
  return `${machine.host}:${machine.port}:${machine.username}`
}

async function openConnection(machine) {
  const { Client } = loadSsh2()
  const client = new Client()
  const options = {
    host: machine.host,
    port: machine.port,
    username: machine.username,
    readyTimeout: 20_000,
    keepaliveInterval: 15_000,
  }
  if (machine.privateKeyPath && existsSync(machine.privateKeyPath)) {
    options.privateKey = readFileSync(machine.privateKeyPath)
    if (machine.passphrase) options.passphrase = machine.passphrase
  } else if (machine.password) {
    options.password = machine.password
  } else if (machine.useAgent && process.env.SSH_AUTH_SOCK) {
    options.agent = process.env.SSH_AUTH_SOCK
  }
  const sftp = await new Promise((resolve, reject) => {
    const fail = (error) => { try { client.end() } catch { /* already gone */ } reject(error) }
    client.once('error', fail)
    client.once('ready', () => {
      client.sftp((error, channel) => {
        if (error) return fail(error)
        client.removeListener('error', fail)
        resolve(channel)
      })
    })
    client.connect(options)
  })
  return { client, sftp, lastUsed: Date.now() }
}

async function connectionFor(machine) {
  const key = poolKey(machine)
  const cached = pools.get(key)
  if (cached) {
    cached.lastUsed = Date.now()
    return cached
  }
  const entry = await openConnection(machine)
  entry.client.once('close', () => { if (pools.get(key) === entry) pools.delete(key) })
  entry.client.once('error', () => { if (pools.get(key) === entry) pools.delete(key) })
  pools.set(key, entry)
  return entry
}

/** Close connections nobody has touched for POOL_IDLE_MS. */
function sweepPools() {
  const now = Date.now()
  for (const [key, entry] of pools) {
    if (now - entry.lastUsed < POOL_IDLE_MS) continue
    pools.delete(key)
    try { entry.client.end() } catch { /* already gone */ }
  }
}

// ── Path mapping ──────────────────────────────────────────────────────────────

/** The absolute REMOTE path for a session-relative or already-absolute path. */
function remotePathFor(meta, requested) {
  const raw = String(requested || '').replace(/\\/g, '/')
  const root = String(meta.remotePath || '').replace(/[\\/]+$/, '')
  const remoteIsWin = /^[A-Za-z]:/.test(root) || (root.includes('\\') && !root.includes('/'))
  const sep = remoteIsWin ? '\\' : '/'
  const toRemote = (value) => value.replace(/[\\/]+/g, sep)
  if (!raw) return root || sep
  // A path that is already absolute on the remote means exactly what it says.
  if (/^[A-Za-z]:/.test(raw) || raw.startsWith('/')) return toRemote(raw)
  if (!root) return toRemote(raw)
  return toRemote(`${root}/${raw}`)
}

/**
 * Map the path carried by a `dsh-resource://file/session/<id>/<path>` address to
 * an absolute remote path.
 *
 * The address may carry the path in three shapes, and all three must land on the
 * same file: relative to the workspace root, absolute on the remote, or absolute
 * on THIS machine but inside the mirror (that is what a path-completion inserts).
 * The third one is stripped back to the mirror-relative form, otherwise the
 * mirror prefix would be glued onto the remote root and name nothing.
 */
function remotePathForAddress(meta, mirrorDir, addressPath) {
  const raw = String(addressPath || '').replace(/\\/g, '/')
  const mirror = String(mirrorDir || '').replace(/\\/g, '/').replace(/\/+$/, '')
  if (mirror && raw.toLowerCase().startsWith(mirror.toLowerCase() + '/')) {
    return remotePathFor(meta, raw.slice(mirror.length + 1))
  }
  return remotePathFor(meta, raw)
}

// ── HTTP plumbing ─────────────────────────────────────────────────────────────

/** Reject a browser-shaped request that is not same-origin ours (DNS-rebinding / cross-site). */
function rejectForeignRequest(req, res) {
  const headers = req.headers || {}
  const header = (key) => {
    const value = headers[key]
    return typeof value === 'string' ? value : Array.isArray(value) ? value[0] : undefined
  }
  if (header('sec-fetch-site') === 'cross-site') return refuse(res)
  const host = header('host')
  const origin = header('origin')
  if (origin !== undefined && host !== undefined) {
    try {
      if (new URL(origin).host !== host) return refuse(res)
    } catch {
      return refuse(res)
    }
  }
  if (host !== undefined) {
    const hostname = host.replace(/:\d+$/, '').toLowerCase()
    const loopback = hostname === 'localhost' || hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(hostname)
    if (!loopback) return refuse(res)
  }
  return false
}

function refuse(res) {
  res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
  res.end('forbidden')
  return true
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(text)
}

const MIME = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
  '.ogv': 'video/ogg', '.ogg': 'audio/ogg', '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
  '.m4a': 'audio/mp4', '.flac': 'audio/flac', '.aac': 'audio/aac', '.opus': 'audio/opus',
}

function contentTypeFor(file) {
  return MIME[path.extname(file).toLowerCase()] || 'application/octet-stream'
}

/**
 * Parse a single-range `Range: bytes=…` header against the file size.
 * Multi-range is deliberately unsupported: browsers ask for one range at a time
 * on <video>, and a multipart/byteranges answer buys nothing here.
 */
function parseRange(header, size) {
  if (!header) return null
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim())
  if (!match) return { invalid: true }
  const hasStart = match[1] !== ''
  const hasEnd = match[2] !== ''
  if (!hasStart && !hasEnd) return { invalid: true }
  let start
  let end
  if (!hasStart) {
    const suffix = Number(match[2])
    if (!Number.isFinite(suffix) || suffix <= 0) return { invalid: true }
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number(match[1])
    end = hasEnd ? Number(match[2]) : size - 1
  }
  if (!Number.isFinite(start) || !Number.isFinite(end)) return { invalid: true }
  if (end >= size) end = size - 1
  if (start > end || start >= size) return { invalid: true }
  return { start, end }
}

export function apply(ctx) {
  const logger = ctx.logger || console
  const sessionsOf = () => {
    try { return ctx.get('sessions') } catch { return undefined }
  }

  /** The session's cwd from the sessions service, else from its log header. */
  const sessionCwd = (sessionId) => {
    if (!sessionId) return ''
    try {
      const session = sessionsOf()?.get?.(sessionId)
      const cwd = session?.header?.cwd
      if (cwd) return String(cwd)
    } catch { /* service unavailable */ }
    // Fallback: the session log's own header, the same record dsh-remote reads.
    const root = path.join(dshHome(), 'sessions')
    try {
      for (const project of readdirSync(root)) {
        const dir = path.join(root, project, sessionId)
        if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory?.()) continue
        for (const entry of readdirSync(dir)) {
          if (!/\.jsonl?$/.test(entry)) continue
          const text = readFileSync(path.join(dir, entry), 'utf8')
          const first = text.split('\n', 1)[0]
          const parsed = JSON.parse(first)
          const cwd = parsed?.cwd || parsed?.header?.cwd
          if (cwd) return String(cwd)
        }
      }
    } catch { /* no session log */ }
    return ''
  }

  const handler = async (req, res) => {
    if (rejectForeignRequest(req, res)) return
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET, HEAD' })
      res.end()
      return
    }

    let url
    try {
      url = new URL(req.url || '/', 'http://localhost')
    } catch {
      sendJson(res, 400, { ok: false, error: 'bad request url' })
      return
    }
    const requested = url.searchParams.get('path') || ''
    if (!requested) {
      sendJson(res, 400, { ok: false, error: 'path is required' })
      return
    }

    const sessionId = url.searchParams.get('sessionId') || ''
    let mirror = null
    let remotePath = ''
    if (sessionId) {
      const cwd = sessionCwd(sessionId)
      if (!cwd) {
        sendJson(res, 403, { ok: false, error: 'session workspace is unavailable; refusing to guess a host' })
        return
      }
      mirror = mirrorContaining(cwd)
      if (!mirror) {
        sendJson(res, 403, { ok: false, error: 'session workspace is not a bound remote mirror' })
        return
      }
      remotePath = remotePathForAddress(mirror.meta, mirror.dir, requested)
    } else {
      mirror = resolveMirrorDir(url.searchParams.get('mirror'))
      if (!mirror) {
        sendJson(res, 400, { ok: false, error: 'mirror is not a bound remote workspace' })
        return
      }
      remotePath = remotePathFor(mirror.meta, requested)
    }

    const machine = machineFor(mirror.meta)

    let entry
    try {
      entry = await connectionFor(machine)
    } catch (error) {
      sendJson(res, 502, { ok: false, error: `ssh connect failed: ${String((error && error.message) || error)}` })
      return
    }

    let stat
    try {
      stat = await new Promise((resolve, reject) => {
        entry.sftp.stat(remotePath, (error, attrs) => (error ? reject(error) : resolve(attrs)))
      })
    } catch (error) {
      sendJson(res, 404, { ok: false, error: `cannot stat remote file: ${String((error && error.message) || error)}` })
      return
    }
    if (typeof stat.isDirectory === 'function' && stat.isDirectory()) {
      sendJson(res, 400, { ok: false, error: 'path is a directory' })
      return
    }

    const size = Number(stat.size) || 0
    const range = parseRange(req.headers.range, size)
    const headers = {
      'content-type': contentTypeFor(remotePath),
      'accept-ranges': 'bytes',
      'cache-control': 'no-cache',
      // A changed file must not be served from a stale cache, and the tag lets
      // the browser send If-Range so a seek cannot mix two file versions.
      etag: `"${size.toString(16)}-${Number(stat.mtime || 0).toString(16)}"`,
    }

    if (range && range.invalid) {
      res.writeHead(416, { ...headers, 'content-range': `bytes */${size}`, 'content-length': '0' })
      res.end()
      return
    }

    const start = range ? range.start : 0
    const end = range ? range.end : Math.max(0, size - 1)
    const length = size === 0 ? 0 : end - start + 1
    res.writeHead(range ? 206 : 200, {
      ...headers,
      'content-length': String(length),
      ...(range ? { 'content-range': `bytes ${start}-${end}/${size}` } : {}),
    })

    if (req.method === 'HEAD' || size === 0 || length === 0) {
      res.end()
      return
    }

    // Stream from SFTP in bounded chunks: one handle per chunk, so a client that
    // seeks away never leaves a whole-file read in flight.
    let offset = start
    let aborted = false
    const onClose = () => { aborted = true }
    res.once('close', onClose)
    try {
      while (offset <= end && !aborted) {
        const want = Math.min(CHUNK_BYTES, end - offset + 1)
        const buffer = await new Promise((resolve, reject) => {
          entry.sftp.open(remotePath, 'r', (openError, handle) => {
            if (openError) return reject(openError)
            const target = Buffer.alloc(want)
            entry.sftp.read(handle, target, 0, want, offset, (readError, bytesRead, data) => {
              entry.sftp.close(handle, () => {})
              if (readError) return reject(readError)
              resolve(Buffer.isBuffer(data) ? data.subarray(0, bytesRead) : target.subarray(0, bytesRead))
            })
          })
        })
        if (!buffer || buffer.length === 0) break
        offset += buffer.length
        if (!res.write(buffer) && !aborted) {
          await new Promise((resolve) => {
            const wake = () => { res.off('drain', wake); res.off('close', wake); resolve() }
            res.once('drain', wake)
            res.once('close', wake)
          })
        }
      }
    } catch (error) {
      if (!aborted) {
        logger.warn?.(`[rw-media] stream failed: ${String((error && error.message) || error)}`)
        try { res.destroy() } catch { /* already gone */ }
        return
      }
    } finally {
      res.off('close', onClose)
    }
    if (!aborted) res.end()
  }

  ctx.inject(['webServer'], (inner) => {
    const webServer = inner.get('webServer')
    inner.effect(
      () => webServer.register({ kind: 'prefix', path: ROUTE, handler }),
      'rw-media.route',
    )
    logger.info?.(`[rw-media] streaming route mounted at ${ROUTE}`)
  })

  ctx.effect(() => {
    const timer = setInterval(sweepPools, POOL_IDLE_MS)
    if (typeof timer.unref === 'function') timer.unref()
    return () => {
      clearInterval(timer)
      for (const [, entry] of pools) {
        try { entry.client.end() } catch { /* already gone */ }
      }
      pools.clear()
    }
  }, 'rw-media.pool-sweep')
}
