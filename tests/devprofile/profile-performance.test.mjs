import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, stat, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { repository, parseOptions, parseActivePort, connectCDP, createSession, discoverSession, collectTrace, summarizeTrace, runCapture } from '../../tools/profile-performance.mjs'

const base = path.join(repository, '.test-data', 'devprofile-tests')
await mkdir(base, { recursive: true })
const workspace = () => mkdtemp(path.join(base, 'workspace-'))

test('accepts bounded capture options and rejects remote endpoint and invalid inputs', async () => {
    assert.deepEqual(parseOptions([]), { seconds: 20, delay: 3, port: 9245 })
    assert.deepEqual(parseOptions(['--seconds','10','--delay','0','--port','9450']), { seconds: 10, delay: 0, port: 9450 })
    assert.deepEqual(parseOptions([], { ASTERODIA_PROFILE_SECONDS: '15', ASTERODIA_PROFILE_DELAY: '1', ASTERODIA_PROFILE_PORT: '9451' }), { seconds: 15, delay: 1, port: 9451 })
    assert.throws(() => parseOptions([], { ASTERODIA_PROFILE_SECONDS: '20;unexpected-command' }))
    for (const args of [['--seconds','0'], ['--seconds','301'], ['--delay','61'], ['--port','80'], ['--port','65536'], ['--host','example.com'], ['--seconds','NaN']]) assert.throws(() => parseOptions(args))
    assert.equal(parseActivePort('12345\n/devtools/browser/local-id\n'), 'ws://127.0.0.1:12345/devtools/browser/local-id')
    for (const data of ['0\n/devtools/browser/test', '65536\n/devtools/browser/test', '12345\nws://example.com', '12345\n/devtools/browser/../../target']) assert.throws(() => parseActivePort(data))
    await assert.rejects(connectCDP('ws://example.com:9222/devtools/browser/test'))
    await assert.rejects(connectCDP('ws://127.0.0.1:9222/arbitrary'))
})

test('creates an isolated launcher request and only discovers its matching local session', async () => {
    const root = await workspace(), session = await createSession(root)
    assert.ok(path.relative(root, session.directory).startsWith(path.join('.test-data', 'performance', 'capture-')))
    const request = JSON.parse(await readFile(path.join(session.directory, 'request.json'), 'utf8'))
    assert.equal(request.sessionId, session.sessionId)
    const profile = path.join(session.directory, 'webview'); await mkdir(profile)
    const manifest = { protocol: 'asterodia-devprofile-v1', sessionId: 'wrong-session', pid: 123, userDataPath: profile }
    await writeFile(path.join(session.directory, 'session.json'), JSON.stringify(manifest))
    await assert.rejects(discoverSession(session, { timeout: 100 }), /identity/)
    manifest.sessionId = session.sessionId
    await writeFile(path.join(session.directory, 'session.json'), JSON.stringify(manifest))
    await mkdir(path.join(profile, 'EBWebView'))
    await writeFile(path.join(profile, 'EBWebView', 'DevToolsActivePort'), '12345\n/devtools/browser/local-id')
    const result = await discoverSession(session, { timeout: 100 })
    assert.equal(result.endpoint, 'ws://127.0.0.1:12345/devtools/browser/local-id')
    const controller = new AbortController(); controller.abort(Error('cancelled'))
    await assert.rejects(discoverSession({ directory: root, sessionId: 'none' }, { timeout: 100, signal: controller.signal }), /cancelled/)
})

test('refuses an output directory redirected outside the workspace', async t => {
    const root = await workspace(), outside = await workspace()
    try { await symlink(outside, path.join(root, '.test-data'), process.platform === 'win32' ? 'junction' : 'dir') }
    catch (error) { if (error.code === 'EPERM') return t.skip('Symlinks are unavailable'); throw error }
    await assert.rejects(createSession(root), /redirects outside/)
})

test('summarizes merged renderer timings without double counting nested work and attributes CPU samples', () => {
    const e = (name, ts, dur, tid = 2) => ({ name, ts, dur, pid: 1, tid, ph: 'X' })
    const summary = summarizeTrace({ traceEvents: [
        { ph: 'M', name: 'thread_name', pid: 1, tid: 2, args: { name: 'CrRendererMain' } },
        e('RunTask', 100, 80000), e('FunctionCall', 200, 10000), e('RunMicrotasks', 1000, 3000), e('Layout', 20000, 5000), e('Paint', 26000, 3000), e('FunctionCall', 0, 1000000, 3),
        { name: 'ProfileChunk', pid: 1, tid: 2, id: 'profile', args: { data: { cpuProfile: { samples: [7,7,8] }, timeDeltas: [1000,2000,1000] } } },
        { name: 'ProfileChunk', pid: 1, tid: 2, id: 'profile', args: { data: { cpuProfile: { nodes: [ { id: 7, callFrame: { functionName: 'drawFrame', url: 'http://wails.localhost/editor.js', lineNumber: 9 } }, { id: 8, callFrame: { functionName: 'decode', lineNumber: 2 } } ] } } } },
    ] })
    assert.equal(summary.mainThreadBusyMs, 80)
    assert.equal(summary.javascriptMs, 10)
    assert.equal(summary.styleAndLayoutMs, 5)
    assert.equal(summary.paintMs, 3)
    assert.equal(summary.longTaskCount, 1)
    assert.equal(summary.sampledFunctions[0].name, 'drawFrame')
    assert.equal(summary.sampledFunctions[0].sampledSelfMs, 3)
    assert.equal(summary.sampledFunctions[0].samples, 2)
    assert.equal(summary.sampledFunctions[0].line, 10)
})

test('exports a stream as a loadable trace and saves a summary, including data loss warnings', async () => {
    const root = await workspace(), calls = [], raw = JSON.stringify({ traceEvents: [{ name: '프레임' }] })
    let chunkNumber = 0
    const chunks = [raw.slice(0, 10), raw.slice(10)]
    const client = {
        event: async () => ({ stream: 'trace', dataLossOccurred: true }),
        async command(method, params) { calls.push({ method, params }); return method === 'IO.read' ? { data: Buffer.from(chunks[chunkNumber++]).toString('base64'), base64Encoded: true, eof: chunkNumber === chunks.length } : {} },
    }
    const result = await collectTrace(client, root, { seconds: 0 })
    assert.deepEqual(JSON.parse(await readFile(result.trace, 'utf8')), { traceEvents: [{ name: '프레임' }] })
    assert.equal(result.data.capture.dataLossOccurred, true)
    assert.ok(result.data.notes.some(value => value.includes('incomplete')))
    assert.deepEqual(calls.map(value => value.method), ['Tracing.start','Tracing.end','IO.read','IO.read','IO.close'])
    assert.equal(result.data.capture.bytes, Buffer.byteLength(raw))
    assert.equal(calls[0].params.transferMode, 'ReturnAsStream')
    assert.ok((await stat(result.summary)).size > 0)
})

test('closes the browser stream and removes an incomplete artifact when trace download fails', async () => {
    const root = await workspace(), calls = []
    const client = {
        event: async () => ({ stream: 'trace' }),
        async command(method) { calls.push(method); if (method === 'IO.read') throw Error('stream failed'); return {} },
    }
    await assert.rejects(collectTrace(client, root, { seconds: 0 }), /stream failed/)
    await assert.rejects(stat(path.join(root, 'performance.trace.json.partial')), { code: 'ENOENT' })
    assert.equal(calls.at(-1), 'IO.close')
})

test('does not start an aborted session and handles a launcher that exits before browser discovery', async () => {
    const controller = new AbortController(); controller.abort(Error('cancelled'))
    await assert.rejects(runCapture({ signal: controller.signal, launcher: { command: process.execPath, args: [] }, log() {} }), /cancelled/)
    await assert.rejects(runCapture({ root: await workspace(), launcher: { command: process.execPath, args: ['-e', 'process.exit(2)'] }, log() {} }), /app exited/)
})
