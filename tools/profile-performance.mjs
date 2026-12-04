// Windows-only, opt-in WebView2 Performance capture. No browser packages required.
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rename, stat, unlink, writeFile, open } from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'

export const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const protocol = 'asterodia-devprofile-v1'
const maxTraceBytes = 128 * 1024 * 1024

export function parseOptions(args, env = {}) {
    const value = { seconds: 20, delay: 3, port: 9245 }
    args = ['--seconds', env.ASTERODIA_PROFILE_SECONDS ?? '20', '--delay', env.ASTERODIA_PROFILE_DELAY ?? '3', '--port', env.ASTERODIA_PROFILE_PORT ?? '9245', ...args]
    for (let n = 0; n < args.length; n++) {
        if (args[n] === '--help') return { help: true }
        const key = { '--seconds': 'seconds', '--delay': 'delay', '--port': 'port' }[args[n]]
        if (!key || !/^\d+$/.test(args[n + 1] || '')) throw Error('Use --seconds <1..300>, --delay <0..60>, --port <1024..65535>')
        value[key] = Number(args[++n])
    }
    if (value.seconds < 1 || value.seconds > 300 || value.delay > 60 || value.port < 1024 || value.port > 65535) throw Error('Capture duration, delay, or Vite port is out of range')
    return value
}

function inside(parent, child) {
    const relative = path.relative(parent, child)
    return relative !== '' && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)
}

export async function createSession(root) {
    root = await realpath(root)
    const output = path.join(root, '.test-data', 'performance')
    let existing = output
    while (true) {
        try { await stat(existing); break } catch (error) { if (error.code !== 'ENOENT') throw error; existing = path.dirname(existing) }
    }
    const resolved = await realpath(existing)
    if (resolved !== root && !inside(root, resolved)) throw Error('Profiling output redirects outside the workspace')
    await mkdir(output, { recursive: true })
    if (!inside(root, await realpath(output))) throw Error('Profiling output redirects outside the workspace')
    const directory = await mkdtemp(path.join(output, 'capture-'))
    const sessionId = randomUUID()
    await writeFile(path.join(directory, 'request.json'), JSON.stringify({ protocol, sessionId }), { flag: 'wx', mode: 0o600 })
    return { directory, sessionId }
}

const pause = (ms, signal) => new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const done = () => { signal?.removeEventListener('abort', aborted); resolve() }
    const timer = setTimeout(done, ms)
    function aborted() { clearTimeout(timer); signal.removeEventListener('abort', aborted); reject(signal.reason) }
    signal?.addEventListener('abort', aborted, { once: true })
})

export function parseActivePort(value) {
    const [port, endpoint] = value.trim().split(/\r?\n/)
    if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535 || !/^\/devtools\/browser\/[a-zA-Z0-9-]+$/.test(endpoint || '')) throw Error('Invalid local DevTools endpoint')
    return `ws://127.0.0.1:${Number(port)}${endpoint}`
}

async function readSmall(file) {
    if ((await stat(file)).size > 16384) throw Error('Invalid profiling discovery file size')
    return readFile(file, 'utf8')
}

export async function discoverSession(session, { timeout = 180000, signal, exited = () => false } = {}) {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
        if (exited()) throw Error('The profiling app exited before its browser was ready')
        try {
            const manifest = JSON.parse(await readSmall(path.join(session.directory, 'session.json')))
            const expected = path.join(session.directory, 'webview')
            if (manifest.protocol !== protocol || manifest.sessionId !== session.sessionId || !Number.isSafeInteger(manifest.pid) || manifest.pid < 1 || path.resolve(manifest.userDataPath || '') !== expected) throw Error('Unexpected profiling session identity')
            if (await realpath(expected) !== expected) throw Error('Profiling browser data redirects outside the session')
            for (const suffix of ['DevToolsActivePort', 'EBWebView/DevToolsActivePort']) {
                try {
                    const file = path.join(expected, suffix)
                    if (!inside(expected, await realpath(file))) throw Error('DevTools discovery redirects outside the browser profile')
                    return { manifest, endpoint: parseActivePort(await readSmall(file)) }
                } catch (error) { if (error.code !== 'ENOENT') throw error }
            }
        } catch (error) { if (error.code !== 'ENOENT') throw error }
        await pause(100, signal)
    }
    throw Error('Timed out waiting for the devprofiling app. Close another running app if it holds the library lock.')
}

export async function connectCDP(endpoint) {
    const parsed = new URL(endpoint)
    if (parsed.protocol !== 'ws:' || parsed.hostname !== '127.0.0.1' || !/^\/devtools\/browser\/[a-zA-Z0-9-]+$/.test(parsed.pathname)) throw Error('Only the isolated local browser endpoint is supported')
    const socket = new WebSocket(endpoint)
    await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { socket.close(); reject(Error('DevTools connection timed out')) }, 10000)
        socket.addEventListener('open', () => { clearTimeout(timer); resolve() }, { once: true })
        socket.addEventListener('error', () => { clearTimeout(timer); reject(Error('Cannot connect to the profiling browser')) }, { once: true })
    })
    let serial = 0
    const pending = new Map(), listeners = new Map()
    socket.addEventListener('message', event => {
        const message = JSON.parse(event.data)
        if (message.id) {
            const request = pending.get(message.id)
            if (!request) return
            pending.delete(message.id); clearTimeout(request.timer)
            if (message.error) request.reject(Error(`${request.method}: ${message.error.message}`))
            else request.resolve(message.result)
        } else {
            for (const listener of listeners.get(message.method) || []) listener(message.params)
        }
    })
    socket.addEventListener('close', () => {
        for (const request of pending.values()) { clearTimeout(request.timer); request.reject(Error('Profiling browser disconnected')) }
        pending.clear()
    })
    return {
        command(method, params = {}) {
            return new Promise((resolve, reject) => {
                const id = ++serial
                if (socket.readyState !== WebSocket.OPEN) return reject(Error('Profiling browser is not connected'))
                const timer = setTimeout(() => { pending.delete(id); reject(Error(`${method} timed out`)) }, 15000)
                pending.set(id, { method, timer, resolve, reject }); socket.send(JSON.stringify({ id, method, params }))
            })
        },
        event(method, timeout = 15000) {
            return new Promise((resolve, reject) => {
                const set = listeners.get(method) || new Set(); listeners.set(method, set)
                const receive = params => { clearTimeout(timer); set.delete(receive); resolve(params) }
                const timer = setTimeout(() => { set.delete(receive); reject(Error(`${method} timed out`)) }, timeout)
                set.add(receive)
            })
        },
        close() { socket.close() },
    }
}

function localPage(target) {
    if (target.type !== 'page') return false
    try {
        const url = new URL(target.url)
        return ['http:', 'https:', 'wails:'].includes(url.protocol) && ['localhost', '127.0.0.1', 'wails.localhost'].includes(url.hostname)
    } catch { return false }
}

async function findPage(client, signal) {
    for (let n = 0; n < 100; n++) {
        const { targetInfos } = await client.command('Target.getTargets')
        const targets = targetInfos.filter(localPage)
        if (targets.length === 1) return targets[0]
        if (targets.length > 1) throw Error('Multiple app pages found; close extra windows before profiling')
        await pause(100, signal)
    }
    throw Error('No local app page found in the isolated profiling browser')
}

function mergedDuration(spans) {
    let total = 0
    for (const group of spans.values()) {
        group.sort((a, b) => a[0] - b[0])
        let start = 0, end = 0
        for (const [a, b] of group) {
            if (a > end) { total += end - start; start = a; end = b }
            else end = Math.max(end, b)
        }
        total += end - start
    }
    return Math.round(total / 1000 * 100) / 100
}

export function summarizeTrace(trace, capture = {}) {
    const events = trace.traceEvents || []
    const threads = new Set(events.filter(e => e.ph === 'M' && e.name === 'thread_name' && e.args?.name === 'CrRendererMain').map(e => `${e.pid}:${e.tid}`))
    const groups = { mainThreadBusyMs: new Map(), javascriptMs: new Map(), styleAndLayoutMs: new Map(), paintMs: new Map() }
    const jsNames = new Set(['FunctionCall', 'EvaluateScript', 'RunMicrotasks', 'EventDispatch', 'V8.Execute'])
    const layoutNames = new Set(['Layout', 'UpdateLayoutTree', 'RecalculateStyles'])
    const paintNames = new Set(['Paint', 'PrePaint', 'CompositeLayers'])
    const tasks = [], profiles = new Map()
    for (const e of events) {
        const key = `${e.pid}:${e.tid}`
        if (threads.has(key) && e.ph === 'X' && e.dur > 0 && Number.isFinite(e.ts)) {
            const task = e.name === 'RunTask' || e.name === 'ThreadControllerImpl::RunTask'
            const bucket = task ? 'mainThreadBusyMs' : jsNames.has(e.name) ? 'javascriptMs' : layoutNames.has(e.name) ? 'styleAndLayoutMs' : paintNames.has(e.name) ? 'paintMs' : null
            if (bucket) { const spans = groups[bucket].get(key) || []; spans.push([e.ts, e.ts + e.dur]); groups[bucket].set(key, spans) }
            if (task && e.dur >= 50000) tasks.push({ durationMs: Math.round(e.dur / 10) / 100, pid: e.pid, tid: e.tid })
        }
        if (e.name === 'ProfileChunk' && e.args?.data?.cpuProfile) {
            const id = `${key}:${e.id ?? e.id2?.local ?? e.id2?.global ?? ''}`
            const profile = profiles.get(id) || { nodes: new Map(), chunks: [] }; profiles.set(id, profile)
            for (const node of e.args.data.cpuProfile.nodes || []) profile.nodes.set(node.id, node.callFrame)
            profile.chunks.push(e.args.data)
        }
    }
    const functions = new Map()
    for (const { nodes, chunks } of profiles.values()) for (const chunk of chunks) {
        for (const [n, sample] of (chunk.cpuProfile.samples || []).entries()) {
            const frame = nodes.get(sample)
            if (!frame || frame.functionName === '(idle)' || frame.functionName === '(program)') continue
            const name = frame.functionName || '(anonymous)', url = frame.url || '', line = (frame.lineNumber ?? -1) + 1
            const key = JSON.stringify([name, url, line]), value = functions.get(key) || { name, url, line, samples: 0, sampledSelfMs: 0 }
            value.samples++
            const delta = chunk.timeDeltas?.[n]
            if (Number.isFinite(delta) && delta > 0) value.sampledSelfMs += delta / 1000
            functions.set(key, value)
        }
    }
    const totals = Object.fromEntries(Object.entries(groups).map(([key, value]) => [key, mergedDuration(value)]))
    return { capture, eventCount: events.length, rendererMainThreads: threads.size, ...totals,
        longTaskCount: tasks.length, longestTasks: tasks.sort((a, b) => b.durationMs - a.durationMs).slice(0, 10),
        sampledFunctions: [...functions.values()].sort((a, b) => b.sampledSelfMs - a.sampledSelfMs || b.samples - a.samples).slice(0, 15).map(value => ({ ...value, sampledSelfMs: Math.round(value.sampledSelfMs * 100) / 100 })),
        notes: ['Times are merged within each category and renderer thread; categories overlap and must not be added together.', 'CPU samples describe JavaScript in the browser, not Go or FFmpeg internals.'],
    }
}

export async function collectTrace(client, directory, { seconds, signal, metadata = {} }) {
    await client.command('Tracing.start', {
        transferMode: 'ReturnAsStream', streamFormat: 'json',
        traceConfig: { recordMode: 'recordUntilFull', enableSampling: true, traceBufferSizeInKb: 65536,
            includedCategories: ['devtools.timeline', 'v8', 'blink.user_timing', 'loading', 'disabled-by-default-devtools.timeline', 'disabled-by-default-devtools.timeline.frame', 'disabled-by-default-devtools.timeline.stack', 'disabled-by-default-v8.cpu_profiler'] },
    })
    const started = Date.now()
    let interrupted = false, complete, recordedMs
    try { await pause(seconds * 1000, signal) }
    catch (error) { if (!signal?.aborted) throw error; interrupted = true }
    finally {
        recordedMs = Date.now() - started
        const completed = client.event('Tracing.tracingComplete')
        ;[, complete] = await Promise.all([client.command('Tracing.end'), completed])
    }
    if (!complete.stream) throw Error('Browser did not return a trace stream')
    const temporary = path.join(directory, 'performance.trace.json.partial'), destination = path.join(directory, 'performance.trace.json')
    const file = await open(temporary, 'wx', 0o600)
    let bytes = 0, success = false
    try {
        while (true) {
            const chunk = await client.command('IO.read', { handle: complete.stream, size: 1024 * 1024 })
            const data = Buffer.from(chunk.data, chunk.base64Encoded ? 'base64' : 'utf8')
            bytes += data.length
            if (bytes > maxTraceBytes) throw Error('Trace exceeded the 128 MiB capture limit')
            await file.writeFile(data)
            if (chunk.eof) break
        }
        success = true
    } finally {
        await file.close()
        await client.command('IO.close', { handle: complete.stream }).catch(() => {})
        if (!success) await unlink(temporary).catch(() => {})
    }
    await rename(temporary, destination)
    const trace = JSON.parse(await readFile(destination, 'utf8'))
    const summary = summarizeTrace(trace, { ...metadata, requestedSeconds: seconds, recordedMs, interrupted, dataLossOccurred: Boolean(complete.dataLossOccurred), bytes })
    if (complete.dataLossOccurred) summary.notes.push('The browser reported lost trace data; this recording is incomplete.')
    await writeFile(path.join(directory, 'summary.json'), JSON.stringify(summary, null, 2), { flag: 'wx', mode: 0o600 })
    return { trace: destination, summary: path.join(directory, 'summary.json'), data: summary }
}

export async function stopOwnedProcess(child) {
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return
    if (process.platform === 'win32') {
        // Only the process tree launched by this capture command is terminated.
        const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
        await new Promise((resolve, reject) => { killer.once('error', reject); killer.once('exit', code => code === 0 || child.exitCode !== null ? resolve() : reject(Error('Could not close the profiling process tree'))) })
    } else {
        try { process.kill(-child.pid, 'SIGTERM') } catch (error) { if (error.code !== 'ESRCH') throw error }
    }
}

function launch(command, args, options) {
    const child = spawn(command, args, { windowsHide: true, detached: process.platform !== 'win32', stdio: 'inherit', ...options })
    child.launchError = null
    child.once('error', error => { child.launchError = error })
    return child
}

async function buildProfile(root, directory, signal) {
    if (signal?.aborted) throw signal.reason
    const executable = path.join(directory, 'Asterodia.exe')
    const child = launch('go', ['build', '-buildvcs=false', '-tags', 'devprofiling', '-o', executable, '.'], { cwd: root })
    const stopped = () => { void stopOwnedProcess(child).catch(() => {}) }
    signal?.addEventListener('abort', stopped, { once: true })
    try {
        const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve) })
        if (signal?.aborted) throw signal.reason
        if (code !== 0) throw Error('The devprofiling build failed')
        return executable
    } finally { signal?.removeEventListener('abort', stopped) }
}

export async function runCapture({ root = repository, seconds = 20, delay = 3, port = 9245, signal, launcher, log = console.log }) {
    if (process.platform !== 'win32' && !launcher) throw Error('This capture command currently supports Windows WebView2')
    if (signal?.aborted) throw signal.reason
    const session = await createSession(root)
    log(`Performance session: ${session.directory}`)
    let child, frontend, ended = false, client, executable
    try {
        if (!launcher) {
            log('Building the opt-in devprofiling app...')
            executable = await buildProfile(root, session.directory, signal)
            if (signal?.aborted) throw signal.reason
            frontend = launch(process.execPath, [path.join(root, 'frontend/node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', String(port), '--strictPort'], { cwd: path.join(root, 'frontend') })
        }
        const command = launcher || { command: executable, args: [] }
        // windowsHide also hides the GUI's first ShowWindow call on Windows.
        child = launch(command.command, command.args, { windowsHide: false, cwd: root, env: { ...process.env, ASTERODIA_PROFILE_SESSION: session.directory, ...(!launcher ? { FRONTEND_DEVSERVER_URL: `http://127.0.0.1:${port}`, ASTERODIA_DATA_DIR: process.env.ASTERODIA_DATA_DIR || path.join(root, 'dist') } : {}) } })
        child.once('error', () => { ended = true })
        child.once('exit', () => { ended = true })
        const discovery = await discoverSession(session, { signal, exited: () => ended })
        if (child.launchError) throw child.launchError
        if (frontend?.launchError || frontend && frontend.exitCode !== null) throw Error('The profiling frontend could not start. Choose an unused --port.')
        client = await connectCDP(discovery.endpoint)
        const target = await findPage(client, signal)
        await pause(delay * 1000, signal)
        log(`Recording for ${seconds}s. Reproduce the slow interaction now.`)
        const browser = await client.command('Browser.getVersion')
        const result = await collectTrace(client, session.directory, { seconds, signal, metadata: { targetURL: target.url, browser: browser.product } })
        log(`Trace: ${result.trace}\nSummary: ${result.summary}`)
        return { ...result, session, endpoint: discovery.endpoint }
    } finally {
        client?.close()
        const cleanup = await Promise.allSettled([stopOwnedProcess(child), stopOwnedProcess(frontend)])
        const errors = cleanup.filter(result => result.status === 'rejected').map(result => result.reason)
        if (errors.length) throw new AggregateError(errors, 'Could not close all profiling processes')
    }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        const options = parseOptions(process.argv.slice(2), process.env)
        if (options.help) console.log('Usage: wails3 task dev:profile [SECONDS=20] [DELAY=3]\nOr: node tools/profile-performance.mjs --seconds 20 --delay 3 --port 9245\nRequires the normal dev setup (Go, frontend dependencies, generated bindings and frontend/dist).\nBuilds a separate Windows devprofiling app, records a trace and summary, then closes its process tree.\nUses ASTERODIA_DATA_DIR, or the normal dist/ development library. Close the other app first if it holds the library lock.\nRaw traces and the isolated browser profile remain local under .test-data/performance/. No recording is enabled in normal dev or production builds.')
        else {
            const controller = new AbortController()
            const stop = () => controller.abort(Error('Capture interrupted'))
            process.once('SIGINT', stop); process.once('SIGTERM', stop)
            try { await runCapture({ ...options, signal: controller.signal }) }
            finally { process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop) }
        }
    } catch (error) { console.error(error.message); process.exitCode = 1 }
}
