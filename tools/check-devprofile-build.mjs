import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const execute = promisify(execFile)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const moduleName = 'github.com/Dev-Wonjoon/Asterodia/internal/devprofile'

for (const tags of ['', 'production', 'production,devprofiling']) {
    const { stdout } = await execute('go', ['list', '-deps', ...(tags ? ['-tags', tags] : []), '.'], { cwd: root, maxBuffer: 8 * 1024 * 1024, windowsHide: true })
    if (stdout.split(/\r?\n/).includes(moduleName)) throw Error(`Profiling module leaked into ${tags || 'normal dev'} dependencies`)
    console.log(`Excluded: ${tags || 'normal dev'}`)
}
const { stdout } = await execute('go', ['list', '-deps', '-tags', 'devprofiling', '.'], { cwd: root, maxBuffer: 8 * 1024 * 1024, windowsHide: true })
if (!stdout.split(/\r?\n/).includes(moduleName)) throw Error('The opt-in devprofiling build does not include the module')
console.log('Included only in the opt-in devprofiling build.')
