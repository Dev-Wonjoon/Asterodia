import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { execFile } from 'node:child_process'
import { repository, runCapture } from '../../tools/profile-performance.mjs'

let executablePromise
function fixtureExecutable() {
    if (!executablePromise) executablePromise = (async () => {
        const directory = path.join(repository, '.test-data', 'devprofile-fixture')
        await mkdir(directory, { recursive: true })
        const executable = path.join(directory, 'fixture.exe')
        await promisify(execFile)('go', ['build', '-tags', 'devprofiling', '-o', executable, './tests/devprofile/fixture'], { cwd: repository, windowsHide: true })
        return executable
    })()
    return executablePromise
}

async function assertEndpointClosed(endpoint) {
    const port = new URL(endpoint).port
    let closed = false
    for (let n = 0; n < 20 && !closed; n++) {
        try { await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(200) }) }
        catch { closed = true }
        if (!closed) await new Promise(resolve => setTimeout(resolve, 100))
    }
    assert.ok(closed, 'the owned debugging endpoint remained open after capture')
}

async function assertWindowWasVisible(result) {
    const marker = path.join(result.session.directory, 'window-visible.json')
    const state = await readFile(marker, 'utf8').then(JSON.parse).catch(error => {
        assert.fail(`The profiling app never displayed its native window: ${error.message}`)
    })
    assert.equal(state.visible, true)
    const manifest = JSON.parse(await readFile(path.join(result.session.directory, 'session.json'), 'utf8'))
    assert.equal(state.pid, manifest.pid)
}

const options = { skip: process.env.ASTERODIA_PROFILE_INTEGRATION !== '1' || process.platform !== 'win32', timeout: 180000 }
test('shows the actual WebView2 app, records it, and closes its debugging endpoint', options, async () => {
    const executable = await fixtureExecutable()
    const result = await runCapture({ seconds: 2, delay: 1, launcher: { command: executable, args: [] } })
    const trace = JSON.parse(await readFile(result.trace, 'utf8'))
    assert.ok(trace.traceEvents.length > 10)
    assert.ok(result.data.rendererMainThreads >= 1)
    assert.ok(result.data.longTaskCount >= 1)
    await assertEndpointClosed(result.endpoint)
    await assertWindowWasVisible(result)
})

test('stops an interrupted recording, saves its partial-duration trace, and closes the debugging endpoint', options, async () => {
    const executable = await fixtureExecutable(), controller = new AbortController()
    let timer
    try {
        const result = await runCapture({ seconds: 20, delay: 0, signal: controller.signal, launcher: { command: executable, args: [] }, log(message) {
            if (message.startsWith('Recording')) timer = setTimeout(() => controller.abort(Error('test interruption')), 300)
        } })
        assert.equal(result.data.capture.interrupted, true)
        assert.ok(result.data.capture.recordedMs < 20000)
        assert.ok(Array.isArray(JSON.parse(await readFile(result.trace, 'utf8')).traceEvents))
        await assertEndpointClosed(result.endpoint)
        await assertWindowWasVisible(result)
    } finally { clearTimeout(timer) }
})
