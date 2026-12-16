// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mountMediaEditor, boundedCrop, keptFrames, FrameRanges, formatEditTime } from '../../internal/webserver/web/editor.js'

const draft = () => ({ id:'a7b4c924-c2eb-4c50-8795-83272a0aad49',fileId:1,title:'합성 영상',options:{requestId:'session',fileId:1,start:0,end:1,fps:10,width:160,kind:'gif'},state:'ready',width:160,height:120,frameCount:10,progress:100,error:'',cancelling:false,createdAt:1 })
let instance: { destroy(): void } | undefined
const ok = (data: unknown) => ({ok:true,data})
const flush = async () => { for(let i=0;i<12;i++)await Promise.resolve() }
function pendingResult<T>() { let resolve!: (value:T)=>void; const promise=new Promise<T>(done=>{resolve=done}); return {promise,resolve}; }
const button = (label: string) => [...document.querySelectorAll('button')].find(el=>el.textContent===label)!
function chooseFormat(value: 'gif' | 'webp' | 'trim') {
    closeExport()
    if (document.querySelector<HTMLElement>('.sbe-format-chooser')!.hidden) button('형식 변경').click()
    button(value === 'webp' ? 'WebP로 만들기' : value === 'trim' ? '동영상 자르기' : 'GIF로 만들기').click()
}
function openExport() {
    if (!document.querySelector<HTMLDialogElement>('.sbe-export-dialog')!.open) button('저장하기').click()
}
function closeExport() {
    const modal = document.querySelector<HTMLDialogElement>('.sbe-export-dialog')
    if (modal?.open) button('편집으로 돌아가기').click()
}
const saveButton = () => document.querySelector<HTMLButtonElement>('.sbe-export-save')!
function saveOutput() { openExport(); saveButton().click() }
function preparePrecisely() {
    button('구간 직접 입력').click()
    if (document.querySelector<HTMLDialogElement>('.sbe-precise-dialog')!.open) { button('선택 구간 전체 사용').click(); button('구간 프레임 불러오기').click() }
}
const context = {clearRect:vi.fn(),drawImage:vi.fn(),beginPath:vi.fn(),rect:vi.fn(),fill:vi.fn(),strokeRect:vi.fn(),fillRect:vi.fn()}
function editorLayoutHarness() {
    const frames = new Map<number, FrameRequestCallback>()
    const observers: { callback: () => void; observe: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }[] = []
    let next = 0
    vi.spyOn(window,'requestAnimationFrame').mockImplementation(callback => { frames.set(++next,callback); return next })
    vi.spyOn(window,'cancelAnimationFrame').mockImplementation(id => { frames.delete(id) })
    vi.stubGlobal('ResizeObserver',class {
        observe = vi.fn()
        disconnect = vi.fn()
        constructor(public callback: () => void) { observers.push(this) }
    })
    return { frames, observers, flush: async () => {
        const pending = [...frames.values()]; frames.clear()
        for (const callback of pending) callback(0)
        await flush()
    } }
}
beforeEach(()=>{
    localStorage.clear()
    vi.spyOn(HTMLCanvasElement.prototype,'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D)
    vi.stubGlobal('Image',class {onload?:()=>void;onerror?:()=>void;_src='';set src(value:string){this._src=value;queueMicrotask(()=>this.onload?.())}get src(){return this._src}})
    vi.stubGlobal('confirm',vi.fn(()=>true))
})
afterEach(()=>{instance?.destroy();instance=undefined;document.body.replaceChildren();vi.useRealTimers();vi.restoreAllMocks();vi.unstubAllGlobals()})
async function setup(session = draft(), file?: unknown, output?: any, extraApi?: any, onEditResult?: (source: unknown) => void) {
    const api = {list:vi.fn(async()=>ok({sessions:[session],jobs:[]})),prepare:vi.fn(),create:vi.fn(async()=>ok({id:'job',state:'completed',progress:100})),cancel:vi.fn(async()=>ok(null)),release:vi.fn(async()=>ok(null)),frameStatus:vi.fn(async()=>ok({offset:0,count:6,state:'ready',times:[0,.03,.14,.21,.46,.55],durations:[.03,.11,.07,.25,.09,.12]}))}
    if (extraApi) Object.assign(api, extraApi)
    if (output) Object.assign(api, { outputOptions: vi.fn(async () => ok(output)) })
    const host=document.createElement('div');document.body.append(host);instance=mountMediaEditor(host,{api,file,chooseOutputDirectory: output ? async () => 'E:/One-off' : undefined,onEditResult});
    if (file) chooseFormat('gif')
    await flush();button('열기').click();
    if (!document.querySelector<HTMLElement>('.sbe-format-chooser')!.hidden) chooseFormat('gif')
    await flush();return api
}

it('opens export settings without submitting and restores the shared player, position, edits, and settings on Escape', async () => {
    const api = await setup(draft(), undefined, { directory: 'D:/Working', albums: [], tags: [], hasNextPage: false, offset: 0 })
    const player = document.querySelector('.sbe-player')!, stage = document.querySelector<HTMLElement>('.sbe-stage')!
    const preview = document.querySelector<HTMLElement>('[aria-label="크롭·삭제 적용 미리보기"]')!
    document.querySelector<HTMLInputElement>('[aria-label="3번 프레임 선택"]')!.click(); button('선택 프레임 삭제').click()
    button('다음 프레임').click(); await flush()
    const position = document.querySelector('.sbe-player .sbe-actions span')!.textContent
    expect(stage.hidden).toBe(false); expect(preview.hidden).toBe(true)
    button('편집 미리보기').click(); await flush()
    expect(stage.hidden).toBe(true); expect(preview.hidden).toBe(false)
    expect(document.querySelector('.sbe-player .sbe-actions span')!.textContent).toBe(position)
    openExport(); await flush()
    const modal = document.querySelector<HTMLDialogElement>('.sbe-export-dialog')!
    expect(modal.open).toBe(true); expect(api.create).not.toHaveBeenCalled()
    expect(modal.querySelector('.sbe-player')).toBe(player)
    expect(document.querySelector('.sbe-main-pane .sbe-quality')).toBeNull()
    expect(modal.querySelector('.sbe-export-options .sbe-quality')).not.toBeNull()
    expect(document.activeElement).toBe(saveButton())
    const tags = modal.querySelector<HTMLInputElement>('[aria-label="결과물 태그 입력"]')!
    tags.value = '유지할 태그'
    key(saveButton(), 'ArrowRight'); key(saveButton(), 'Delete')
    expect(document.querySelector('.sbe-player .sbe-actions span')!.textContent).toBe(position)
    key(saveButton(), 'Escape'); await flush()
    expect(modal.open).toBe(false); expect(document.querySelector('.sb-editor')).not.toBeNull()
    expect(document.querySelector('.sbe-player-home .sbe-player')).toBe(player)
    expect(document.activeElement).toBe(button('저장하기'))
    openExport(); expect(tags.value).toBe('유지할 태그')
    saveButton().click(); await flush()
    expect(api.create).toHaveBeenCalledWith(expect.objectContaining({ deleted: [2], tagNames: ['유지할 태그'] }))
})

it('shows frame durations, applies a shared value, and exports individual overrides in milliseconds', async () => {
    const api = await setup()
    const duration = (frame: number) => document.querySelector<HTMLInputElement>(`[aria-label="${frame}번 프레임 시간 (ms)"]`)!
    expect(duration(1).value).toBe('100')
    const bulk = document.querySelector<HTMLInputElement>('.sbe-bulk-timing input')!
    bulk.value = '200'
    bulk.dispatchEvent(new Event('input', { bubbles: true }))
    button('전체 프레임에 적용').click()
    expect(duration(1).value).toBe('200')
    expect(duration(10).value).toBe('200')
    duration(2).value = '335'
    duration(2).dispatchEvent(new Event('change', { bubbles: true }))
    button('실행 취소').click()
    expect(duration(2).value).toBe('200')
    button('다시 실행').click()
    expect(duration(2).value).toBe('335')
    openExport()
    const modal = document.querySelector<HTMLDialogElement>('.sbe-export-dialog')!
    expect(modal.textContent).toContain('길이 2.14초')
    const format = modal.querySelector<HTMLSelectElement>('.sbe-export-options select')!
    format.value = 'webp'
    format.dispatchEvent(new Event('change', { bubbles: true }))
    expect(modal.textContent).toContain('길이 2.135초')
    closeExport()
    const speed = document.querySelector<HTMLSelectElement>('.sbe-frame-speed select')!
    expect(speed.value).toBe('100')
    speed.value = '50'
    speed.dispatchEvent(new Event('change', { bubbles: true }))
    expect(duration(1).value).toBe('200')
    expect(duration(2).value).toBe('335')
    expect(document.querySelector('.sbe-edit-summary')!.textContent).toContain('길이 4.270초')
    button('실행 취소').click()
    expect(speed.value).toBe('100')
    button('다시 실행').click()
    expect(speed.value).toBe('50')
    openExport()
    expect(modal.textContent).toContain('길이 4.270초')
    saveButton().click(); await flush()
    expect(api.create).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'webp', speedPercent: 50, frameDurationMs: 200, frameDurations: { 1: 335 },
    }))
})

it('shows the different original durations of an animated source', async () => {
    vi.useFakeTimers()
    const session = draft()
    const options = { ...session.options, end: .67, nativeGIF: true }
    await setup({ ...session, frameCount: 6, options })
    const duration = (frame: number) => document.querySelector<HTMLInputElement>(`[aria-label="${frame}번 프레임 시간 (ms)"]`)!
    expect(duration(1).value).toBe('30')
    expect(duration(2).value).toBe('110')
    expect(duration(6).value).toBe('120')
    duration(2).value = '300'
    duration(2).dispatchEvent(new Event('change', { bubbles: true }))
    expect(duration(1).value).toBe('30')
    expect(duration(2).value).toBe('300')
    expect(document.querySelector('.sbe-edit-summary')!.textContent).toContain('길이 0.86초')
    const speed = document.querySelector<HTMLSelectElement>('.sbe-frame-speed select')!
    speed.value = '50'
    speed.dispatchEvent(new Event('change', { bubbles: true }))
    const position = document.querySelector('.sbe-frame-position')!
    button('재생').click()
    await flush()
    const first = position.textContent
    await vi.advanceTimersByTimeAsync(59)
    expect(position.textContent).toBe(first)
    await vi.advanceTimersByTimeAsync(1)
    expect(position.textContent).not.toBe(first)
    expect(position.textContent).toContain('2 / 6')
})

it.each(['gif', 'webp'] as const)('previews and saves %s colors from controls under the frame buttons', async format => {
    const api = await setup()
    const controls = document.querySelector<HTMLElement>('[aria-label="색상 조정"]')!
    const brightness = controls.querySelector<HTMLInputElement>('[aria-label="명도"]')!
    const saturation = controls.querySelector<HTMLInputElement>('[aria-label="채도"]')!
    const contrast = controls.querySelector<HTMLInputElement>('[aria-label="고대비"]')!
    const gamma = controls.querySelector<HTMLInputElement>('[aria-label="중간톤"]')!
    const compare = button('보정 전 보기')
    const canvas = document.querySelector<HTMLCanvasElement>('[aria-label="크롭·삭제 적용 미리보기"]')!
    expect(button('다음 프레임').parentElement?.nextElementSibling).toBe(controls)
    expect(document.querySelector('.sbe-message')?.textContent).toBe('')
    expect(brightness.value).toBe('0')
    expect(saturation.getAttribute('aria-valuetext')).toBe('100%')
    expect([contrast.min, contrast.max, contrast.step, contrast.value]).toEqual(['100', '200', '1', '100'])
    expect([gamma.min, gamma.max, gamma.value]).toEqual(['50', '200', '100'])
    expect(compare.disabled).toBe(true)
    contrast.value = '165'
    contrast.dispatchEvent(new Event('input', { bubbles: true }))
    expect(canvas.hidden).toBe(false)
    expect(canvas.style.filter).toBe('saturate(100%) brightness(100%) contrast(165%)')
    expect(contrast.getAttribute('aria-valuetext')).toBe('165%')
    expect(contrast.nextElementSibling?.textContent).toBe('165%')
    contrast.dispatchEvent(new Event('change', { bubbles: true }))
    brightness.value = '25'; brightness.dispatchEvent(new Event('input', { bubbles: true }))
    expect(canvas.style.filter).toBe('saturate(100%) brightness(125%) contrast(165%)')
    brightness.value = '30'; brightness.dispatchEvent(new Event('input', { bubbles: true }))
    brightness.dispatchEvent(new Event('change', { bubbles: true }))
    button('실행 취소').click()
    expect(brightness.value).toBe('0')
    button('다시 실행').click()
    expect(brightness.getAttribute('aria-valuetext')).toBe('+30')
    saturation.value = '0'; saturation.dispatchEvent(new Event('change', { bubbles: true }))
    expect(canvas.style.filter).toBe('saturate(0%) brightness(130%) contrast(165%)')
    gamma.value = '125'
    gamma.dispatchEvent(new Event('change', { bubbles: true }))
    const color = { brightness: 30, saturation: 0, contrast: 165, gamma: 125 }
    const adjusted = canvas.style.filter
    expect(adjusted).toMatch(/^saturate\(0%\) brightness\(130%\) contrast\(165%\) url\(#sbe-gamma-/)
    const channels = document.querySelector('.sbe-color-filter feComponentTransfer')!.children
    expect([...channels].map(channel => channel.getAttribute('exponent'))).toEqual(['0.8', '0.8', '0.8'])
    expect(JSON.parse(localStorage.getItem('asterodia-edit-v1:' + draft().id)!).color).toEqual(color)
    const position = document.querySelector('.sbe-frame-position')!.textContent
    compare.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 1, isPrimary: true }))
    expect(compare.getAttribute('aria-pressed')).toBe('true')
    expect(canvas.style.filter).toBe('')
    compare.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 1 }))
    expect(canvas.style.filter).toBe(adjusted)
    compare.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }))
    expect(canvas.style.filter).toBe('')
    compare.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true, cancelable: true }))
    expect(canvas.style.filter).toBe(adjusted)
    expect(document.querySelector('.sbe-frame-position')!.textContent).toBe(position)
    expect(JSON.parse(localStorage.getItem('asterodia-edit-v1:' + draft().id)!).color).toEqual(color)
    controls.querySelector('button')!.click()
    expect(canvas.style.filter).toBe('')
    expect(contrast.value).toBe('100')
    expect(gamma.value).toBe('100')
    button('실행 취소').click()
    expect(contrast.value).toBe('165')

    openExport()
    expect(controls.hidden).toBe(true)
    const choice = document.querySelector<HTMLSelectElement>('.sbe-export-options select')!
    choice.value = format; choice.dispatchEvent(new Event('change', { bubbles: true }))
    button('저장 화질 확인 · 최대 2초').click(); await flush()
    saveButton().click(); await flush()
    expect(api.create).toHaveBeenNthCalledWith(1, expect.objectContaining({ kind: format, color, preview: true }))
    expect(api.create).toHaveBeenNthCalledWith(2, expect.objectContaining({ kind: format, color, preview: false }))
})

it('opens color drafts saved before high contrast was added', async () => {
    localStorage.setItem('asterodia-edit-v1:' + draft().id, JSON.stringify({
        crop: { x: 0, y: 0, width: 160, height: 120 }, clipStart: 0, clipEnd: 10, deleted: [],
        color: { brightness: 20, saturation: 75 },
    }))
    await setup()
    const contrast = document.querySelector<HTMLInputElement>('[aria-label="고대비"]')!
    const canvas = document.querySelector<HTMLCanvasElement>('[aria-label="크롭·삭제 적용 미리보기"]')!
    expect(contrast.value).toBe('100')
    expect(document.querySelector<HTMLInputElement>('[aria-label="중간톤"]')!.value).toBe('100')
    expect(document.querySelector<HTMLSelectElement>('.sbe-frame-speed select')!.value).toBe('100')
    expect(canvas.style.filter).toBe('saturate(75%) brightness(120%) contrast(100%)')
})

it('toggles editor playback with Space from the canvas, frame rows, and buttons without repeating', async () => {
    vi.useFakeTimers()
    const api = await setup()
    const stage = document.querySelector<HTMLElement>('.sbe-stage')!
    stage.focus()
    expect(key(stage, ' ', { code: 'Space' }).defaultPrevented).toBe(true)
    await flush()
    expect(button('재생 멈추기')).toBeDefined()
    expect(key(stage, ' ', { code: 'Space', repeat: true }).defaultPrevented).toBe(true)
    expect(button('재생 멈추기')).toBeDefined()
    expect(key(button('원본·크롭 편집'), ' ', { code: 'Space' }).defaultPrevented).toBe(true)
    expect(button('재생')).toBeDefined()
    const row = document.querySelector<HTMLButtonElement>('.sbe-frame button')!
    row.focus()
    expect(key(row, ' ', { code: 'Space' }).defaultPrevented).toBe(true)
    await flush()
    expect(button('재생 멈추기')).toBeDefined()
    key(row, ' ', { code: 'Space' })
    button('편집 미리보기').click()
    const preview = document.querySelector<HTMLElement>('[aria-label="크롭·삭제 적용 미리보기"]')!
    expect(key(preview, ' ', { code: 'Space' }).defaultPrevented).toBe(true)
    await flush()
    expect(button('재생 멈추기')).toBeDefined()
    key(preview, ' ', { code: 'Space' })
    expect(api.create).not.toHaveBeenCalled()
})

it('shows shortcut hints on playback controls and preserves them when playback labels change', async () => {
    vi.useFakeTimers()
    await setup()
    const play = button('재생'), previous = button('이전 프레임'), next = button('다음 프레임')
    expect(play.getAttribute('data-shortcut')).toBe('Space')
    expect(previous.getAttribute('data-shortcut')).toBe('←')
    expect(next.getAttribute('data-shortcut')).toBe('→')
    expect(play.title).toContain('Space')
    key(document.querySelector('.sbe-stage')!, ' ', { code: 'Space' }); await flush()
    expect(play.textContent).toBe('재생 멈추기'); expect(play.getAttribute('data-shortcut')).toBe('Space')
    play.click()
    expect(play.textContent).toBe('재생'); expect(play.getAttribute('data-shortcut')).toBe('Space')
})

it('uses the upper range playhead for frame seeking in editing and export without a lower progress bar', async () => {
    await setup()
    const player = document.querySelector('.sbe-player')!
    const range = player.querySelector('.sbe-trim-range')!
    const marker = range.querySelector<HTMLElement>('.sbe-range-marker')!
    expect(player.firstElementChild).toBe(range)
    expect([...player.querySelectorAll('input[type="range"]')].every(slider => slider.closest('.sbe-color-controls'))).toBe(true)
    key(marker, 'ArrowRight'); await flush()
    expect(document.querySelector('.sbe-player .sbe-actions span')!.textContent).toContain('2 / 10장')
    expect(marker.style.left).toBe('10%')
    openExport(); expect(document.querySelector('.sbe-export-preview .sbe-range-marker')).toBe(marker)
    key(marker, 'End'); await flush()
    expect(document.querySelector('.sbe-player .sbe-actions span')!.textContent).toContain('10 / 10장')
    key(marker, 'Escape'); await flush(); expect(document.querySelector('.sbe-player-home .sbe-range-marker')).toBe(marker)
    expect(marker.getAttribute('aria-valuenow')).toBe('9')
})

it('keeps crop application in the playback row and preserves editing through collapsed options', async () => {
    const api = await setup()
    const controls = document.querySelector('.sbe-player > .sbe-actions')!
    const apply = button('모든 프레임에 크롭 적용')
    const options = document.querySelector<HTMLDetailsElement>('.sbe-edit-tools')!
    const toggle = options.querySelector('summary')!
    expect(controls.lastElementChild).toBe(apply)
    expect(apply.hidden).toBe(false)
    expect(options.parentElement).toBe(controls)
    expect(options.open).toBe(false)
    expect(document.querySelector('.sbe-source-surface > aside')).toBeNull()
    expect(toggle.textContent).toBe('편집 옵션')
    toggle.click(); expect(options.open).toBe(true)
    const width = [...options.querySelectorAll('label')].find(el => el.firstChild?.textContent === '너비')!.querySelector('input')!
    width.value = '80'; width.dispatchEvent(new Event('change'))
    expect(apply.classList.contains('is-pending')).toBe(true)
    key(width, 'Escape')
    expect(options.open).toBe(false); expect(document.activeElement).toBe(toggle)
    toggle.click(); expect(options.open).toBe(true)
    apply.click()
    expect(options.open).toBe(false)
    expect(apply.classList.contains('is-pending')).toBe(false)
    saveOutput(); await flush()
    expect(options.hidden).toBe(true); expect(apply.hidden).toBe(true)
    expect(api.create).toHaveBeenCalledWith(expect.objectContaining({ crop: { x: 0, y: 0, width: 80, height: 120 } }))
})

it('offers crop application beside saving and preserves apply, undo, and redo before export', async () => {
    const api = await setup()
    const width = [...document.querySelectorAll('label')].find(el => el.firstChild?.textContent === '너비')!.querySelector('input')!
    width.value = '80'; width.dispatchEvent(new Event('change'))
    const notice = document.querySelector<HTMLElement>('.sbe-save-crop-notice')!
    expect(notice.hidden).toBe(false); expect(notice.textContent).toContain('크롭 변경 미적용')
    expect(notice.parentElement?.classList.contains('sbe-heading-actions')).toBe(true)
    expect(document.querySelector('.sbe-edit-summary')!.textContent).toContain('160×120px')
    openExport()
    expect(notice.parentElement?.classList.contains('sbe-export-footer')).toBe(true)
    expect(saveButton().disabled).toBe(true)
    expect(saveButton().getAttribute('aria-describedby')).toBe(notice.id)
    expect(document.activeElement).toBe(notice.querySelector('button'))
    saveButton().click(); expect(api.create).not.toHaveBeenCalled()
    notice.querySelector('button')!.click(); await flush()
    expect(notice.hidden).toBe(true); expect(saveButton().disabled).toBe(false)
    expect(document.querySelector('.sbe-edit-summary')!.textContent).toContain('80×120px')
    expect(api.create).not.toHaveBeenCalled()
    closeExport(); button('실행 취소').click()
    expect(notice.hidden).toBe(false)
    button('다시 실행').click(); expect(notice.hidden).toBe(true)
    saveOutput(); await flush()
    expect(api.create).toHaveBeenCalledOnce()
    expect(api.create).toHaveBeenCalledWith(expect.objectContaining({ crop: { x: 0, y: 0, width: 80, height: 120 } }))
})

it('summarizes retained variable-duration frames using timing metadata instead of the nominal FPS', async () => {
    const timing = pendingResult<any>()
    const session = { ...draft(), frameCount: 4, options: { ...draft().options, nativeVideo: true, fps: 1000, start: 5, end: 5.6 } }
    const frameStatus = vi.fn(() => timing.promise)
    const api = await setup(session, undefined, undefined, { frameStatus })
    const summary = document.querySelector('.sbe-edit-summary')!
    expect(summary.textContent).toContain('남긴 프레임 4장 · 길이 확인 중…')
    timing.resolve(ok({ offset: 0, count: 4, state: 'ready', times: [5, 5.04, 5.19, 5.25], durations: [.04, .15, .06, .35] })); await flush()
    expect(summary.textContent).toBe('남긴 프레임 4장 · 길이 0.60초 · 160×120px')
    document.querySelector<HTMLInputElement>('[aria-label="2번 프레임 선택"]')!.click(); button('선택 프레임 삭제').click()
    expect(summary.textContent).toBe('남긴 프레임 3장 · 길이 0.45초 · 160×120px')
    expect(frameStatus).toHaveBeenCalledOnce()
    expect(api.prepare).not.toHaveBeenCalled()
})

it('preserves input, frame checkbox, slider, tab, and shortcut guide controls when Space is pressed in the editor', async () => {
    await setup()
    const click = vi.spyOn(button('재생'), 'click')
    const targets = [
        document.querySelector('.sbe-frame input')!,
        document.querySelector('.sbe-fields input[type="number"]')!,
        document.querySelector('.sbe-player .sbe-range-marker[role="slider"]')!,
        document.querySelector('.sbe-edit-tools summary')!,
        document.querySelector('[role="tab"]')!,
    ]
    for (const target of targets) expect(key(target, ' ', { code: 'Space' }).defaultPrevented).toBe(false)
    const stage = document.querySelector('.sbe-stage')!
    for (const options of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }, { shiftKey: true }, { isComposing: true }, { keyCode: 229 }]) {
        expect(key(stage, ' ', { code: 'Space', ...options }).defaultPrevented).toBe(false)
    }
    button('단축키 안내').click()
    expect(key(shortcutHelp(), ' ', { code: 'Space' }).defaultPrevented).toBe(false)
    expect(click).not.toHaveBeenCalled()
})

it('toggles export playback with Space from the focused save button without exporting or repeating', async () => {
    vi.useFakeTimers()
    const api = await setup()
    openExport()
    const save = saveButton()
    expect(document.activeElement).toBe(save)
    expect(key(save, ' ', { code: 'Space' }).defaultPrevented).toBe(true)
    await flush()
    expect(button('재생 멈추기')).toBeDefined()
    expect(key(save, ' ', { code: 'Space', repeat: true }).defaultPrevented).toBe(true)
    expect(button('재생 멈추기')).toBeDefined()
    expect(key(save, ' ', { code: 'Space' }).defaultPrevented).toBe(true)
    await flush()
    expect(button('재생')).toBeDefined()
    expect(api.create).not.toHaveBeenCalled()
    key(save, 'Escape'); await flush()
    expect(key(document.querySelector('.sbe-stage')!, ' ', { code: 'Space' }).defaultPrevented).toBe(true)
    await flush()
    expect(button('재생 멈추기')).toBeDefined()
})

it('preserves native input and disclosure controls, modifiers, and composition when Space is pressed in export settings', async () => {
    const api = await setup()
    openExport()
    const modal = document.querySelector<HTMLDialogElement>('.sbe-export-dialog')!
    const play = button('재생'), click = vi.spyOn(play, 'click')
    const inputs = [...modal.querySelectorAll('input, select, summary')]
    expect(inputs.length).toBeGreaterThan(0)
    const editable = document.createElement('div'); editable.contentEditable = 'true'; modal.append(editable)
    for (const target of [...inputs, editable]) {
        expect(key(target, ' ', { code: 'Space' }).defaultPrevented).toBe(false)
    }
    for (const options of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }, { shiftKey: true }, { isComposing: true }, { keyCode: 229 }]) {
        expect(key(saveButton(), ' ', { code: 'Space', ...options }).defaultPrevented).toBe(false)
    }
    expect(click).not.toHaveBeenCalled()
    expect(api.create).not.toHaveBeenCalled()
})

it('tracks only the current export from submission through queueing, conversion, verification, publishing, and completion', async () => {
    vi.useFakeTimers()
    const api = await setup(), request = pendingResult<any>()
    const job = { id: 'own-export', sessionId: draft().id, options: { kind: 'gif', sessionId: draft().id }, state: 'pending', progress: 0, createdAt: 1 }
    api.create.mockImplementationOnce(() => request.promise)
    openExport(); const save = saveButton(), progress = document.querySelector<HTMLProgressElement>('.sbe-export-status progress')!
    save.click(); save.click()
    expect(save.disabled).toBe(true); expect(api.create).toHaveBeenCalledOnce()
    expect(save.classList.contains('sbe-primary')).toBe(true)
    expect(save.textContent).toBe('저장 준비 중…'); expect(progress.hasAttribute('value')).toBe(false)
    const unrelated = { ...job, id: 'other-export', sessionId: 'another-session', state: 'running', progress: 95 }
    api.list.mockResolvedValue(ok({ sessions: [draft()], jobs: [job, unrelated] }))
    request.resolve(ok(job)); await flush()
    expect(save.disabled).toBe(true); expect(save.textContent).toBe('저장 대기 중…')
    expect(progress.hasAttribute('value')).toBe(false)
    closeExport(); openExport(); expect(save.disabled).toBe(true)
    for (const [state, value] of [['running', 42], ['verifying', 100], ['publishing', 100]] as const) {
        api.list.mockResolvedValue(ok({ sessions: [draft()], jobs: [{ ...job, state, progress: value }, unrelated] }))
        await vi.advanceTimersByTimeAsync(2000)
        expect(save.disabled).toBe(true); expect(progress.value).toBe(Math.min(99, value))
    }
    api.list.mockResolvedValue(ok({ sessions: [draft()], jobs: [{ ...job, state: 'completed', progress: 100, resultFileId: 17 }, unrelated] }))
    await vi.advanceTimersByTimeAsync(2000)
    expect(save.disabled).toBe(false); expect(progress.value).toBe(100)
    expect(progress.parentElement!.textContent).toContain('저장 완료')
    const result = [...document.querySelectorAll<HTMLButtonElement>('.sbe-export-actions button')].find(el => el.textContent === '결과 보기')!
    expect(result.hidden).toBe(false)
    expect(result.classList.contains('sbe-primary')).toBe(true)
    expect(save.classList.contains('sbe-primary')).toBe(false)
    expect(save.textContent).toBe('다시 저장')
    result.click(); await flush()
    expect(document.querySelector<HTMLDialogElement>('.sbe-export-dialog')!.open).toBe(false)
    expect(document.querySelector('.sbe-result img')?.getAttribute('src')).toBe('/edit-assets/jobs/own-export')
})

it('labels a completed WebP export as Save again and restores the save action while the next export is queued', async () => {
    const api = await setup()
    openExport()
    const format = document.querySelector<HTMLSelectElement>('.sbe-export-options select')!
    format.value = 'webp'; format.dispatchEvent(new Event('change'))
    const completed = { id: 'first-webp', sessionId: draft().id, options: { kind: 'webp' }, state: 'completed', progress: 100, resultFileId: 17, createdAt: 1 }
    api.create.mockResolvedValueOnce(ok(completed))
    api.list.mockResolvedValue(ok({ sessions: [draft()], jobs: [completed] }))
    const save = saveButton()
    expect(save.textContent).toBe('WebP 저장')
    save.click(); await flush()
    const result = [...document.querySelectorAll<HTMLButtonElement>('.sbe-export-actions button')].find(el => el.textContent === '결과 보기')!
    expect(save.textContent).toBe('다시 저장'); expect(save.disabled).toBe(false)
    expect(result.hidden).toBe(false); expect(result.classList.contains('sbe-primary')).toBe(true)
    closeExport(); openExport()
    expect(save.textContent).toBe('다시 저장')
    const next = { ...completed, id: 'next-webp', state: 'pending', progress: 0, resultFileId: undefined, createdAt: 2 }
    api.create.mockResolvedValueOnce(ok(next))
    api.list.mockResolvedValue(ok({ sessions: [draft()], jobs: [completed, next] }))
    save.click(); await flush()
    expect(api.create).toHaveBeenCalledTimes(2)
    expect(save.textContent).toBe('저장 대기 중…'); expect(save.disabled).toBe(true)
    expect(save.classList.contains('sbe-primary')).toBe(true)
    expect(result.hidden).toBe(true); expect(result.classList.contains('sbe-primary')).toBe(false)
})

it.each(['gif', 'webp', 'trim', 'preview'] as const)('offers another edit only for a saved GIF or WebP result (%s)', async kind => {
    const session = draft(), editResult = vi.fn()
    const api = await setup(session, undefined, undefined, undefined, editResult)
    const preview = kind === 'preview'
    const job = { id: 'finished', sessionId: session.id, options: { kind: preview ? 'gif' : kind }, state: 'completed', progress: 100, resultFileId: preview ? null : 17, createdAt: 1, preview }
    api.list.mockResolvedValue(ok({ sessions: [session], jobs: [job] }))
    button('목록 새로고침').click(); await flush()
    button('출력 작업').click(); button('결과 보기').click()
    const edit = button('다시 편집')
    if (kind === 'gif' || kind === 'webp') {
        edit.click()
        expect(editResult).toHaveBeenCalledExactlyOnceWith({ id: 17, kind: 'image', detectedFormat: kind, title: session.title })
        expect(api.prepare).not.toHaveBeenCalled()
    } else {
        expect(edit).toBeUndefined()
    }
})

it('keeps export errors beside the save control and allows retry after request and encoding failures', async () => {
    vi.useFakeTimers()
    const api = await setup()
    api.create.mockRejectedValueOnce(new Error('연결 끊김'))
    saveOutput(); await flush()
    expect(saveButton().disabled).toBe(false)
    expect(document.querySelector('.sbe-export-status')!.textContent).toContain('연결 끊김')
    const job = { id: 'failed-export', sessionId: draft().id, options: { kind: 'gif' }, state: 'running', progress: 30, createdAt: 1 }
    api.create.mockResolvedValueOnce(ok(job)); api.list.mockResolvedValue(ok({ sessions: [draft()], jobs: [job] }))
    saveButton().click(); await flush(); expect(saveButton().disabled).toBe(true)
    api.list.mockResolvedValue(ok({ sessions: [draft()], jobs: [{ ...job, state: 'failed', error: '인코더 오류' }] }))
    await vi.advanceTimersByTimeAsync(2000)
    expect(saveButton().disabled).toBe(false)
    expect(document.querySelector('.sbe-export-status')!.textContent).toContain('인코더 오류')
    expect(document.querySelector<HTMLProgressElement>('.sbe-export-status progress')!.hidden).toBe(true)
})

it('keeps actual encoding previews separate and marks them stale when export settings change', async () => {
    const api = await setup(); openExport()
    const sample = { id: 'quality-preview', sessionId: draft().id, options: { kind: 'gif' }, preview: true, state: 'completed', progress: 100, createdAt: 1 }
    api.create.mockResolvedValueOnce(ok(sample)); api.list.mockResolvedValue(ok({ sessions: [draft()], jobs: [sample] }))
    button('저장 화질 확인 · 최대 2초').click(); await flush()
    const actual = document.querySelector<HTMLElement>('.sbe-sample-result')!, preview = document.querySelector<HTMLElement>('[aria-label="크롭·삭제 적용 미리보기"]')!
    expect(actual.hidden).toBe(false); expect(preview.hidden).toBe(true)
    expect(document.querySelector<HTMLElement>('.sbe-sample-controls .sbe-warning')!.hidden).toBe(true)
    const preset = document.querySelector<HTMLSelectElement>('.sbe-quality select')!
    preset.value = 'max'; preset.dispatchEvent(new Event('change')); await flush()
    expect(document.querySelector<HTMLElement>('.sbe-sample-controls .sbe-warning')!.hidden).toBe(false)
    expect(document.querySelector('.sbe-sample-controls')!.textContent).toContain('이전 설정의 화질 결과')
    button('편집 미리보기').click(); expect(actual.hidden).toBe(true); expect(preview.hidden).toBe(false)
    const format = document.querySelector<HTMLSelectElement>('.sbe-export-options select')!
    format.value = 'webp'; format.dispatchEvent(new Event('change')); saveButton().click(); await flush()
    expect(api.create).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'webp', preview: false }))
})

it('keeps edits and output settings mounted while navigating accessible editor tabs', async () => {
    const api = await setup(draft(), undefined, { directory: 'D:/Working', albums: [{ id: 9, title: '앨범' }], tags: [], hasNextPage: false, offset: 0 })
    const tabs = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
    const panel = document.querySelector<HTMLElement>('[role="tabpanel"]:not([hidden])')!
    const stage = document.querySelector('.sbe-stage')
    const tags = document.querySelector<HTMLInputElement>('[aria-label="결과물 태그 입력"]')!
    const album = document.querySelector<HTMLInputElement>('[data-album-id="9"]')!
    const pane = document.querySelector<HTMLElement>('.sbe-main-pane')!
    expect(tabs.map(tab => tab.textContent)).toEqual(['편집', '편집 초안', '출력 작업'])
    expect(tabs.map(tab => tab.tabIndex)).toEqual([0, -1, -1])
    expect(panel.getAttribute('aria-labelledby')).toBe(tabs[0].id)
    document.querySelector<HTMLInputElement>('[aria-label="3번 프레임 선택"]')!.click(); button('선택 프레임 삭제').click()
    tags.value = '보존할 태그'; album.click(); pane.scrollTop = 400
    tabs[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    expect(document.activeElement).toBe(tabs[1]); expect(panel.hidden).toBe(true)
    expect(document.querySelector<HTMLElement>('.sbe-frame-aside')!.hidden).toBe(true)
    expect(document.querySelector('.sbe-body')!.classList.contains('has-frames')).toBe(false)
    tabs[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }))
    expect(document.activeElement).toBe(tabs[2]); expect(tabs[2].getAttribute('aria-selected')).toBe('true')
    tabs[2].dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }))
    expect(document.activeElement).toBe(tabs[0]); expect(panel.hidden).toBe(false)
    expect(document.querySelector('.sbe-stage')).toBe(stage); expect(tags.isConnected).toBe(true)
    expect(tags.value).toBe('보존할 태그'); expect(album.checked).toBe(true); expect(pane.scrollTop).toBe(400)
    saveOutput(); await flush()
    expect(api.create).toHaveBeenCalledWith(expect.objectContaining({ deleted: [2], tagNames: ['보존할 태그'], albumIds: [9] }))
    expect(tabs[0].getAttribute('aria-selected')).toBe('true')
})

it('disables preview creation from submission through queueing and shows real progress and the result in Edit', async () => {
    vi.useFakeTimers()
    const api = await setup(), request = pendingResult<any>()
    const job = { id: 'sample-job', sessionId: draft().id, options: { kind: 'gif', sessionId: draft().id }, preview: true, state: 'pending', progress: 0, createdAt: 1, error: '' }
    api.create.mockImplementationOnce(() => request.promise)
    const sample = button('저장 화질 확인 · 최대 2초'), progress = document.querySelector<HTMLProgressElement>('.sbe-sample-status progress')!
    expect(progress.parentElement!.hidden).toBe(true)
    sample.click()
    expect(sample.disabled).toBe(true); expect(sample.textContent).toBe('화질 확인 대기 중…')
    expect(progress.hasAttribute('value')).toBe(false)
    sample.click(); expect(api.create).toHaveBeenCalledOnce()
    api.list.mockResolvedValue(ok({ sessions: [draft()], jobs: [job] })); request.resolve(ok(job)); await flush()
    expect(sample.disabled).toBe(true); expect(progress.hasAttribute('value')).toBe(false)
    expect(button('출력 작업 · 진행 1').getAttribute('aria-selected')).toBe('false')
    button('출력 작업 · 진행 1').click(); button('편집').click()
    expect(sample.disabled).toBe(true)
    api.list.mockResolvedValue(ok({ sessions: [draft()], jobs: [{ ...job, state: 'running', progress: 42 }] }))
    await vi.advanceTimersByTimeAsync(2000)
    expect(sample.textContent).toBe('화질 확인 중…'); expect(progress.value).toBe(42)
    expect(progress.parentElement!.textContent).toContain('42%'); expect(sample.disabled).toBe(true)
    api.list.mockResolvedValue(ok({ sessions: [draft()], jobs: [{ ...job, state: 'completed', progress: 100 }] }))
    await vi.advanceTimersByTimeAsync(2000)
    expect(sample.textContent).toBe('저장 화질 다시 확인'); expect(sample.disabled).toBe(false); expect(progress.value).toBe(100)
    const image = document.querySelector<HTMLImageElement>('.sbe-sample-result img')!
    expect(image.getAttribute('src')).toBe('/edit-assets/jobs/sample-job')
    expect(image.closest<HTMLElement>('[role="tabpanel"]')!.hidden).toBe(false)
    expect(button('편집').getAttribute('aria-selected')).toBe('true')
})

it('allows preview retry after request errors and failed or cancelled jobs', async () => {
    vi.useFakeTimers()
    const api = await setup(), sample = button('저장 화질 확인 · 최대 2초')
    api.create.mockRejectedValueOnce(new Error('연결 끊김'))
    sample.click(); await flush()
    expect(sample.disabled).toBe(false); expect(sample.textContent).toBe('저장 화질 확인 재시도')
    expect(document.querySelector('.sbe-sample-status')!.textContent).toContain('연결 끊김')
    const job = { id: 'retry-job', sessionId: draft().id, options: { kind: 'gif', sessionId: draft().id }, preview: true, state: 'pending', progress: 0, error: '', createdAt: 1 }
    api.create.mockResolvedValueOnce(ok(job)); api.list.mockResolvedValue(ok({ sessions: [draft()], jobs: [job] }))
    sample.click(); await flush(); expect(sample.disabled).toBe(true)
    api.list.mockResolvedValue(ok({ sessions: [draft()], jobs: [{ ...job, state: 'failed', error: '인코더 오류' }] }))
    await vi.advanceTimersByTimeAsync(2000)
    expect(sample.disabled).toBe(false); expect(sample.textContent).toBe('저장 화질 확인 재시도')
    expect(document.querySelector('.sbe-sample-status')!.textContent).toContain('인코더 오류')
    expect(document.querySelector<HTMLProgressElement>('.sbe-sample-status progress')!.hidden).toBe(true)
    api.list.mockResolvedValue(ok({ sessions: [draft()], jobs: [{ ...job, state: 'cancelled' }] }))
    await vi.advanceTimersByTimeAsync(2000)
    expect(sample.disabled).toBe(false); expect(sample.textContent).toBe('저장 화질 확인 재시도')
})

it('shows active export counts without moving away from edits and opens drafts in Edit', async () => {
    const api = await setup()
    const job = { id: 'export-job', sessionId: draft().id, options: { kind: 'gif' }, state: 'running', progress: 31, createdAt: 1 }
    api.list.mockResolvedValue(ok({ sessions: [draft()], jobs: [job] }))
    saveOutput(); await flush()
    expect(button('편집').getAttribute('aria-selected')).toBe('true')
    button('출력 작업 · 진행 1').click()
    expect(document.querySelector('[role="tabpanel"]:not([hidden])')!.textContent).toContain('31%')
    button('편집 초안').click(); button('열기').click()
    // Reopening a draft asks for a format, then returns to its mounted editor.
    chooseFormat('webp'); await flush()
    expect(button('편집').getAttribute('aria-selected')).toBe('true')
    expect(saveButton().disabled).toBe(false)
})

it('passes the physical output folder and logical album/tag choices only to final exports', async () => {
    const api = await setup(draft(), undefined, { directory: 'D:/Working', albums: [{ id: 9, title: '결과 앨범' }], tags: [], hasNextPage: false, offset: 0 })
    document.querySelector<HTMLInputElement>('input[data-album-id="9"]')!.click()
    document.querySelector<HTMLInputElement>('[aria-label="결과물 태그 입력"]')!.value = '새 태그'
    saveOutput(); await flush()
    expect(api.create).toHaveBeenLastCalledWith(expect.objectContaining({ outputDirectory: 'D:/Working', albumIds: [9], tagNames: ['새 태그'], preview: false }))
    api.create.mockClear(); button('저장 화질 확인 · 최대 2초').click(); await flush()
    expect(api.create).toHaveBeenLastCalledWith(expect.objectContaining({ preview: true }))
    expect(api.create.mock.calls[0][0]).not.toHaveProperty('outputDirectory')
    expect(api.create.mock.calls[0][0]).not.toHaveProperty('albumIds')
    expect(api.create.mock.calls[0][0]).not.toHaveProperty('tagNames')
})

it('shows an overview for a 1000-frame video without preparing all precise frames',async()=>{
    const first=pendingResult<any>(),last=pendingResult<any>()
    const api={list:vi.fn(async()=>ok({sessions:[],jobs:[]})),prepare:vi.fn(),frames:vi.fn(),
        overview:vi.fn(({index}:any)=>index===0?first.promise:last.promise)}
    const host=document.createElement('div');document.body.append(host)
    instance=mountMediaEditor(host,{api,file:{id:1,title:'1000 프레임',kind:'video',duration:40,src:'/video'}})
    await flush()
    expect(document.querySelectorAll('.sbe-overview-frame')).toHaveLength(12)
    expect(document.querySelector('.sbe-overview')?.hasAttribute('hidden')).toBe(false)
    expect(api.overview).toHaveBeenCalledExactlyOnceWith({fileId:1,index:0})
    expect(api.prepare).not.toHaveBeenCalled();expect(api.frames).not.toHaveBeenCalled()
    first.resolve(ok({index:0,count:12,time:0,duration:40,frameCount:1000,image:'data:image/jpeg;base64,/9j/'}));await flush()
    expect(document.querySelector<HTMLImageElement>('.sbe-overview-frame img')!.hidden).toBe(false)
    expect(document.querySelectorAll('.sbe-overview-frame img:not([hidden])')).toHaveLength(1)
    expect(api.overview).toHaveBeenLastCalledWith({fileId:1,index:11})
    expect(api.prepare).not.toHaveBeenCalled()
    instance.destroy();instance=undefined
    last.resolve(ok({index:11,count:12,time:36.67,duration:40,frameCount:1000,image:'data:image/jpeg;base64,/9j/'}));await flush()
    expect(api.overview).toHaveBeenCalledTimes(2)
})

it('selects a small overview interval and prepares only that interval on demand',async()=>{
    let prepared:any=null
    const remaining=pendingResult<any>()
    const api={list:vi.fn(async()=>ok({sessions:prepared?[prepared]:[],jobs:[]})),
        overview:vi.fn(async({index}:any)=>index===0?ok({index,count:12,time:0,duration:1200,frameCount:36000,image:'data:image/jpeg;base64,/9j/'}):remaining.promise),
        prepare:vi.fn(async(req:any)=>{prepared={...draft(),options:{...req,quickVideo:false},frameCount:1000};return ok(prepared)})}
    const host=document.createElement('div');document.body.append(host)
    instance=mountMediaEditor(host,{api,file:{id:1,title:'긴 영상',kind:'video',duration:1200,src:'/video'}})
    const source=document.querySelector<HTMLVideoElement>('.sbe-source')!
    Object.defineProperties(source,{duration:{value:1200},videoWidth:{value:160},videoHeight:{value:120}})
    source.dispatchEvent(new Event('loadedmetadata'));await flush()
    document.querySelectorAll<HTMLButtonElement>('.sbe-overview-frame')[6].click();await flush()
    expect(source.currentTime).toBe(600)
    expect(api.prepare).not.toHaveBeenCalled()
    button('선택한 구간 편집').click();await flush()
    const request=api.prepare.mock.calls[0][0]
    expect(request).toMatchObject({fileId:1,start:600,fullSource:false,originalFrames:true})
    expect(request.end-request.start).toBeCloseTo(1000/30,2)
    expect(document.querySelector<HTMLElement>('.sbe-overview')!.hidden).toBe(true)
    expect(document.querySelector<HTMLElement>('.sbe-frames')!.hidden).toBe(false)
    remaining.resolve(ok({index:11,count:12,time:1100,duration:1200,frameCount:36000,image:'data:image/jpeg;base64,/9j/'}));await flush()
    expect(api.overview).toHaveBeenCalledTimes(2)
})
it('shows only current CPU and RAM meters in the footer and keeps unavailable readings distinct from zero',async()=>{
    vi.useFakeTimers()
    const reading={cpuKnown:true,cpuPercent:23.5,memoryKnown:true,availableRam:10.81*1024**3,totalRam:31.10*1024**3,estimateKnown:true,lowRam:106*1024**2,highRam:286*1024**2,basis:'sampled',diskKnown:true,diskAvailable:133.31*1024**3,diskEstimateKnown:true,diskEstimate:26*1024**2,note:'미리보기 실측을 반영했습니다.',pressure:false,live:{known:false}}
    const resources=vi.fn(async()=>ok(reading))
    await setup(draft(),undefined,undefined,{resources})
    await vi.advanceTimersByTimeAsync(450);await flush()
    openExport()
    const box=document.querySelector<HTMLElement>('.sbe-resource-strip')!
    const cpu=box.querySelector<HTMLMeterElement>('[aria-label="CPU 사용률"]')!,ram=box.querySelector<HTMLMeterElement>('[aria-label="RAM 사용률"]')!
    expect(box.parentElement?.classList.contains('sbe-export-footer')).toBe(true)
    expect(box.nextElementSibling?.classList.contains('sbe-export-actions')).toBe(true)
    expect(document.querySelector('.sbe-export-options .sbe-resource-strip')).toBeNull()
    expect(box.querySelectorAll('meter')).toHaveLength(2)
    expect(cpu.value).toBeCloseTo(.235);expect(box.querySelector('.sbe-resource-cpu')?.textContent).toContain('23.5%')
    expect(ram.value).toBeCloseTo((31.10-10.81)/31.10)
    expect(box.querySelector('.sbe-resource-memory')?.textContent).toContain('20.29 GiB / 31.10 GiB')
    expect(box.textContent).not.toMatch(/처리 PC 자원|저장 공간|추정|실측/)
    expect(box.querySelector('h3,summary,.sbe-resource-live')).toBeNull()
    resources.mockResolvedValue(ok({...reading,cpuKnown:false,cpuPercent:0,memoryKnown:false,availableRam:0,totalRam:0}))
    await vi.advanceTimersByTimeAsync(2100);await flush()
    expect(box.querySelectorAll('.sbe-resource-meter.is-unknown')).toHaveLength(2)
    expect(cpu.hidden).toBe(true);expect(ram.hidden).toBe(true)
    expect(cpu.hasAttribute('value')).toBe(false)
    expect(box.textContent).not.toMatch(/0 B|0\.0%/)
    expect(box.textContent).toContain('확인 불가')
})
it('distinguishes idle CPU from unavailable readings and recovers resource meters without blocking save',async()=>{
    vi.useFakeTimers()
    const reading={cpuKnown:true,cpuPercent:0,memoryKnown:true,availableRam:100*1024**2,totalRam:8*1024**3,estimateKnown:true,lowRam:106*1024**2,highRam:286*1024**2,basis:'calculated',diskKnown:true,diskAvailable:20*1024**3,diskEstimateKnown:false,pressure:true,live:{known:true,currentBytes:48*1024**2,observedPeakBytes:64*1024**2}}
    const resources=vi.fn(async()=>ok(reading))
    await setup(draft(),undefined,undefined,{resources})
    await vi.advanceTimersByTimeAsync(450);await flush()
    const box=document.querySelector<HTMLElement>('.sbe-resource-strip')!
    const cpu=box.querySelector<HTMLMeterElement>('[aria-label="CPU 사용률"]')!,ram=box.querySelector<HTMLMeterElement>('[aria-label="RAM 사용률"]')!
    expect(cpu.hidden).toBe(false);expect(cpu.value).toBe(0)
    expect(box.querySelector('.sbe-resource-cpu')?.textContent).toContain('0.0%')
    expect(ram.value).toBeGreaterThan(ram.high)
    expect(box.querySelector('.sbe-resource-warning,.sbe-resource-live')).toBeNull()
    resources.mockRejectedValueOnce(new Error('offline'))
    await vi.advanceTimersByTimeAsync(2100);await flush()
    expect(box.querySelectorAll('.is-unknown')).toHaveLength(2)
    resources.mockResolvedValue(ok({...reading,cpuPercent:100,availableRam:reading.totalRam}))
    await vi.advanceTimersByTimeAsync(2100);await flush()
    expect(box.querySelector('[aria-label="CPU 사용률"]')).toBe(cpu)
    expect(cpu.hidden).toBe(false);expect(cpu.value).toBe(1)
    expect(ram.hidden).toBe(false);expect(ram.value).toBe(0)
    expect(box.querySelector('.sbe-resource-memory')?.textContent).toContain('0 B / 8.00 GiB')
    expect(saveButton().disabled).toBe(false)
})
it('keeps immutable output-frame IDs and bounds arbitrary crop coordinates',()=>{
    expect(keptFrames(6,[1,3])).toEqual([0,2,4,5])
    expect(boundedCrop({x:100,y:-5,width:80,height:999},160,120)).toEqual({x:80,y:0,width:80,height:120})
})
it('shows automatic retention for both drafts and jobs and still allows manual deletion',async()=>{
    const api=await setup()
    button('편집 초안').click()
    const count=document.querySelector<HTMLElement>('[aria-label="편집 초안 보관 개수"]')!
    const jobs=document.querySelector<HTMLElement>('[aria-label="작업 내역 보관 개수"]')!
    const panel=count.closest('[role="tabpanel"]')!
    const hint=[...panel.querySelectorAll<HTMLElement>('p')].find(el=>el.textContent?.startsWith('편집 초안과 작업 내역은 각각'))!
    expect(count.textContent).toBe('편집 초안 1개 · 최근 20개 자동 보관')
    expect(jobs.textContent).toBe('작업 내역 0개 · 최근 20개 자동 보관')
    expect(hint.hidden).toBe(false)
    const sessions=Array.from({length:20},(_,n)=>({...draft(),id:`draft-${n}`}))
    api.list.mockResolvedValue(ok({sessions,jobs:[]}))
    button('목록 새로고침').click();await flush()
    expect(count.textContent).toBe('편집 초안 20개 · 최근 20개 자동 보관')
    expect(hint.textContent).toContain('오래된 항목부터 자동 정리');expect(hint.textContent).toContain('원본 영상과 저장된 결과는 유지됩니다.')
    expect(api.release).not.toHaveBeenCalled()
    expect(panel.querySelectorAll('.sbe-record')).toHaveLength(20)
    api.list.mockResolvedValue(ok({sessions:sessions.slice(1),jobs:[]}))
    button('편집 초안 삭제').click();await flush()
    expect(api.release).toHaveBeenCalledExactlyOnceWith({id:'draft-0'})
    expect(count.textContent).toBe('편집 초안 19개 · 최근 20개 자동 보관');expect(hint.hidden).toBe(false)
})
it('clears an automatically removed draft and its saved editing state and disables retry without a ready draft',async()=>{
    const api=await setup()
    const key='asterodia-edit-v1:'+draft().id
    localStorage.setItem(key,'{}')
    localStorage.setItem('other-setting','keep')
    api.list.mockResolvedValue(ok({sessions:[],jobs:[{id:'old-job',sessionId:draft().id,state:'failed',options:{kind:'gif',sessionId:draft().id},error:'failed',progress:0}]}))
    button('목록 새로고침').click();await flush()
    expect(localStorage.getItem(key)).toBeNull()
    expect(localStorage.getItem('other-setting')).toBe('keep')
    expect(document.body.textContent).toContain('오래된 편집 초안이 정리되었습니다.')
    expect(saveButton().disabled).toBe(true)
    expect(button('같은 설정으로 다시 실행').disabled).toBe(true)
    expect(api.release).not.toHaveBeenCalled()
})
it('formats editing times as hours, minutes, seconds, and hundredths without wrapping at a day',()=>{
    for(const [seconds,text] of [[0,'00:00:00.00'],[134.37,'00:02:14.37'],[217,'00:03:37.00'],[59.999,'00:01:00.00'],[3599.999,'01:00:00.00'],[90061.25,'25:01:01.25']] as const)
        expect(formatEditTime(seconds)).toBe(text)
})
it('shows the original video immediately and prepares only a selected interval for precise editing',async()=>{
    const session={...draft(),state:'pending',frameCount:0,options:{...draft().options,fullSource:true,nativeVideo:true,start:0,end:0,fps:1000}}
    const api={list:vi.fn(async()=>ok({sessions:[],jobs:[]})),prepare:vi.fn(async()=>ok(session))}
    const host=document.createElement('div');document.body.append(host)
    instance=mountMediaEditor(host,{api,file:{id:1,title:'긴 영상',duration:120,kind:'video',src:'/media?path=video.mp4'}});chooseFormat('gif');await flush()
    const video=document.querySelector<HTMLVideoElement>('.sbe-source')!
    expect(video.hidden).toBe(false);expect(video.controls).toBe(true)
    expect(document.querySelector<HTMLElement>('.sbe-source-surface')!.hidden).toBe(false)
    const start=[...document.querySelectorAll('label')].find(el=>el.firstChild?.textContent==='시작 시간(초)')!
    expect(start.hidden).toBe(true)
    expect(api.prepare).not.toHaveBeenCalled()
    preparePrecisely();await flush()
    expect(api.prepare).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({fileId:1,originalFrames:true,fullSource:false,start:0,end:120,kind:'gif'}))
    expect(video.hidden).toBe(false)
    expect(document.body.textContent).toContain('선택 구간')
})
it('gives a source-selection instruction when the editor is opened without a file',async()=>{
    const host=document.createElement('div');document.body.append(host)
    instance=mountMediaEditor(host,{api:{list:async()=>ok({sessions:[],jobs:[]})}});await flush()
    const placeholder=document.querySelector<HTMLElement>('.sbe-crop-placeholder')!
    expect(placeholder.hidden).toBe(false)
    expect(placeholder.textContent).toContain('영상 또는 GIF·WebP 파일의 ⋯ 메뉴')
    expect(document.querySelector<HTMLElement>('.sbe-source-surface')!.hidden).toBe(false)
})
it('does not show a different original video when a historical session is preparing',async()=>{
    await setup({...draft(),fileId:2,state:'preparing'},{id:1,kind:'video',src:'/media?path=video.mp4'})
    expect(document.querySelector<HTMLVideoElement>('video')!.hidden).toBe(true)
    expect(document.querySelector<HTMLElement>('.sbe-crop-placeholder')!.hidden).toBe(false)
})
it('uses original video timestamps for frame seeking and saving a kept range',async()=>{
    const session={...draft(),options:{...draft().options,fullSource:true,nativeVideo:true,fps:1000,end:.67},frameCount:6}
    const api=await setup(session,{id:1,kind:'video',src:'/media?path=video.mp4'})
    button('다음 프레임').click();await flush()
    expect(document.querySelector<HTMLVideoElement>('video')!.currentTime).toBe(.03)
    const range=document.querySelector<HTMLElement>('[aria-label="남길 구간"]')!
    expect(range).not.toBeNull()
    saveOutput();await flush()
    expect(api.create).toHaveBeenCalledWith(expect.objectContaining({rangeStart:0,rangeEnd:6}))
})
it('sends the selected frame deletions and crop, with undo and redo',async()=>{
    const api=await setup()
    const width=[...document.querySelectorAll('label')].find(el=>el.firstChild?.textContent==='너비')!.querySelector('input')!
    width.value='77';width.dispatchEvent(new Event('change'))
    for(const n of [2,5])document.querySelector<HTMLInputElement>(`input[aria-label="${n}번 프레임 선택"]`)!.click()
    button('선택 프레임 삭제').click();expect(document.body.textContent).toContain('남긴 프레임 8장')
    button('실행 취소').click();expect(document.body.textContent).toContain('남긴 프레임 10장')
    button('다시 실행').click();expect(document.body.textContent).toContain('남긴 프레임 8장')
    button('모든 프레임에 크롭 적용').click();saveOutput();await flush()
    expect(api.create).toHaveBeenCalledOnce();expect(api.create.mock.calls[0][0]).toMatchObject({crop:{x:0,y:0,width:77,height:120},deleted:[1,4]})
})
it('preserves a frame and refuses deleting the entire animation',async()=>{
    await setup()
    const to=[...document.querySelectorAll('label')].find(el=>el.firstChild?.textContent==='선택 끝 번호')!.querySelector('input')!
    to.value='10';button('범위 선택').click();button('선택 프레임 삭제').click()
    expect(document.body.textContent).toContain('최소 한 프레임은 남겨야 합니다.')
    expect(document.body.textContent).toContain('남긴 프레임 10장')
})

it('opens a session at the top crop surface and moves focus away from the history button without scrolling',async()=>{
    const reveal=vi.spyOn(HTMLElement.prototype,'scrollIntoView').mockImplementation(()=>{
        document.querySelector<HTMLElement>('.sbe-main-pane')!.scrollTop=600
    })
    await setup()
    const pane=document.querySelector<HTMLElement>('.sbe-main-pane')!,stage=document.querySelector<HTMLElement>('.sbe-stage')!
    expect(pane.scrollTop).toBe(0);expect(document.activeElement).toBe(stage)
    const focus=vi.spyOn(stage,'focus')
    pane.scrollTop=700
    button('열기').focus();button('열기').click();await flush()
    expect(pane.scrollTop).toBe(0)
    expect(focus).toHaveBeenCalledWith({preventScroll:true})
    expect(document.activeElement).toBe(stage)
    expect(document.querySelector('.sbe-frame.is-current')?.getAttribute('data-frame')).toBe('0')
    expect(reveal).not.toHaveBeenCalled()
})

it('keeps the reading position when a session finishes preparing or its status refreshes',async()=>{
    vi.useFakeTimers()
    const pending={...draft(),state:'preparing'},api=await setup(pending)
    const pane=document.querySelector<HTMLElement>('.sbe-main-pane')!
    pane.scrollTop=320
    api.list.mockResolvedValue(ok({sessions:[{...pending,state:'ready'}],jobs:[]}))
    await vi.advanceTimersByTimeAsync(2100);await flush()
    expect(pane.scrollTop).toBe(320)
    pane.scrollTop=480
    await vi.advanceTimersByTimeAsync(2100);await flush()
    expect(pane.scrollTop).toBe(480)
    button('열기').click();await flush()
    expect(pane.scrollTop).toBe(0)
    expect(document.activeElement).toBe(document.querySelector('.sbe-stage'))
})

it('fits previews to a resized workspace without refetching frames or rebuilding the frame list',async()=>{
    const layout=editorLayoutHarness()
    const requests=vi.spyOn(Image.prototype,'src','set')
    await setup({...draft(),width:1600,height:1200}); await flush(); await flush()
    const stage=document.querySelector<HTMLCanvasElement>('.sbe-stage')!
    const preview=document.querySelector<HTMLCanvasElement>('[aria-label="크롭·삭제 적용 미리보기"]')!
    const body=document.querySelector<HTMLElement>('.sbe-body')!
    const firstFrame=document.querySelector('.sbe-frame')
    let width=1000,height=800
    vi.spyOn(stage.parentElement!,'clientWidth','get').mockImplementation(()=>width)
    vi.spyOn(preview.parentElement!,'clientWidth','get').mockImplementation(()=>width)
    vi.spyOn(body,'clientHeight','get').mockImplementation(()=>height)
    const fetched=requests.mock.calls.length
    for(let i=0;i<4;i++)window.dispatchEvent(new Event('resize'))
    layout.observers[0].callback()
    expect(layout.frames.size).toBe(1)
    await layout.flush()
    expect(parseFloat(stage.style.width)).toBe(640)
    expect(parseFloat(stage.style.height)).toBe(480)
    expect(preview.width).toBe(640);expect(preview.height).toBe(480)
    width=2200;height=1200
    window.dispatchEvent(new Event('resize'));await layout.flush()
    expect(parseFloat(stage.style.width)).toBe(960)
    expect(parseFloat(preview.style.height)).toBe(720)
    expect(preview.width).toBe(960)
    width=300;height=400
    layout.observers[0].callback();await layout.flush()
    expect(parseFloat(stage.style.width)).toBe(300)
    expect(parseFloat(stage.style.height)).toBe(225)
    expect(preview.width).toBe(300);expect(preview.height).toBe(225)
    expect(requests).toHaveBeenCalledTimes(fetched)
    expect(document.querySelector('.sbe-frame')).toBe(firstFrame)
    expect(layout.observers[0].observe.mock.calls.map(call=>call[0])).toEqual([body,document.querySelector('.sbe-main-pane'),document.querySelector('.sbe-frames'),document.querySelector('.sbe-content'),stage.parentElement])
})

it('fills the remaining editor height for portrait media while reserving playback and summary space',async()=>{
    const layout=editorLayoutHarness()
    await setup({...draft(),width:2160,height:3840})
    const pane=document.querySelector<HTMLElement>('.sbe-main-pane')!,content=document.querySelector<HTMLElement>('.sbe-content')!
    const home=document.querySelector<HTMLElement>('.sbe-player-home')!,viewport=document.querySelector<HTMLElement>('.sbe-player-viewport')!
    const stage=document.querySelector<HTMLCanvasElement>('.sbe-stage')!
    let paneHeight=600,below=90
    const height=()=>parseFloat(home.style.getPropertyValue('--sbe-player-height'))||440
    vi.spyOn(pane,'clientHeight','get').mockImplementation(()=>paneHeight)
    vi.spyOn(pane,'getBoundingClientRect').mockReturnValue({top:180} as DOMRect)
    vi.spyOn(viewport,'getBoundingClientRect').mockImplementation(()=>({top:360-pane.scrollTop,bottom:360-pane.scrollTop+height(),width:1000} as DOMRect))
    vi.spyOn(content,'getBoundingClientRect').mockImplementation(()=>({height:height()+below+180,bottom:360-pane.scrollTop+height()+below} as DOMRect))
    vi.spyOn(viewport,'clientHeight','get').mockImplementation(height)
    vi.spyOn(viewport,'clientWidth','get').mockReturnValue(1000)
    window.dispatchEvent(new Event('resize'));await layout.flush()
    expect(height()).toBe(330)
    expect(parseFloat(stage.style.height)).toBe(330)
    expect(parseFloat(stage.style.width)).toBeCloseTo(330*9/16)
    paneHeight=1240
    window.dispatchEvent(new Event('resize'));await layout.flush()
    expect(height()).toBe(970)
    expect(parseFloat(stage.style.height)).toBe(970)
    expect(parseFloat(stage.style.width)).toBeCloseTo(970*9/16)
    pane.scrollTop=80
    layout.observers[0].callback();await layout.flush()
    expect(height()).toBe(970)
    below+=60
    document.querySelector('.sbe-frame-range-details')!.dispatchEvent(new Event('toggle'))
    await layout.flush()
    expect(height()).toBe(910)
    paneHeight=400
    window.dispatchEvent(new Event('resize'));await layout.flush()
    expect(height()).toBe(70)
})

it('preserves crop drafts, deletions, selected frames, focus and scrolling across window changes',async()=>{
    const layout=editorLayoutHarness(),api=await setup()
    const width=[...document.querySelectorAll('label')].find(el=>el.firstChild?.textContent==='너비')!.querySelector('input')!
    width.value='120';width.dispatchEvent(new Event('change'));button('모든 프레임에 크롭 적용').click()
    document.querySelector<HTMLInputElement>('[aria-label="3번 프레임 선택"]')!.click();button('선택 프레임 삭제').click()
    document.querySelector<HTMLInputElement>('[aria-label="4번 프레임 선택"]')!.click();await flush()
    const pane=document.querySelector<HTMLElement>('.sbe-main-pane')!,nav=document.querySelector<HTMLElement>('.sbe-frames')!
    pane.scrollTop=250;nav.scrollTop=44
    width.focus();width.value='119'
    window.dispatchEvent(new Event('resize'));await layout.flush()
    expect(width.value).toBe('119');expect(document.activeElement).toBe(width)
    expect(pane.scrollTop).toBe(250);expect(nav.scrollTop).toBe(44)
    expect(document.querySelector<HTMLInputElement>('[aria-label="4번 프레임 선택"]')!.checked).toBe(true)
    expect(document.body.textContent).toContain('남긴 프레임 9장')
    expect(document.body.textContent).toContain('4 / 10장')
    expect(api.list).toHaveBeenCalledOnce()
    saveOutput();await flush()
    expect(api.create.mock.calls[0][0]).toMatchObject({crop:{x:0,y:0,width:120,height:120},deleted:[2]})
})

it('disconnects resize observation and cancels a pending layout when the editor closes',async()=>{
    const layout=editorLayoutHarness(),removed=vi.spyOn(window,'removeEventListener')
    await setup()
    window.dispatchEvent(new Event('resize'))
    const stale=[...layout.frames.values()][0]
    const draws=context.drawImage.mock.calls.length
    instance!.destroy()
    expect(layout.frames.size).toBe(0)
    expect(layout.observers[0].disconnect).toHaveBeenCalledOnce()
    expect(removed).toHaveBeenCalledWith('resize',expect.any(Function))
    stale(0);layout.observers[0].callback();window.dispatchEvent(new Event('resize'));await layout.flush()
    expect(context.drawImage).toHaveBeenCalledTimes(draws)
    expect(document.querySelector('.sb-editor')).toBeNull()
})

it('resizes through the window listener when ResizeObserver is unavailable',async()=>{
    const layout=editorLayoutHarness()
    vi.stubGlobal('ResizeObserver',undefined)
    await setup()
    const stage=document.querySelector<HTMLCanvasElement>('.sbe-stage')!
    vi.spyOn(stage.parentElement!,'clientWidth','get').mockReturnValue(240)
    window.dispatchEvent(new Event('resize'));await layout.flush()
    expect(stage.style.width).toBe('240px');expect(stage.style.height).toBe('180px')
    expect(layout.observers).toHaveLength(0)
})
it('virtualizes numbered frames without thumbnails and keeps the current list during polling',async()=>{
    vi.useFakeTimers();const session=draft();session.frameCount=900
    const api=await setup(session)
    expect(document.querySelectorAll('.sbe-frame')).toHaveLength(96)
    expect(document.querySelector('.sbe-frame img')).toBeNull();const first=document.querySelector('.sbe-frame button')
    await vi.advanceTimersByTimeAsync(2100);await flush()
    expect(api.list).toHaveBeenCalledTimes(2);expect(document.querySelector('.sbe-frame button')).toBe(first)
    button('다음 96장').click();expect(document.querySelector('input[aria-label="97번 프레임 선택"]')).not.toBeNull()
    expect(document.querySelectorAll('.sbe-frame')).toHaveLength(96)
})
it('uses the same request ID after an uncertain network result',async()=>{
    const api=await setup();api.create.mockRejectedValueOnce(new Error('연결 끊김'))
    button('모든 프레임에 크롭 적용').click();saveOutput();await flush();button('모든 프레임에 크롭 적용').click();saveOutput();await flush()
    expect(api.create).toHaveBeenCalledTimes(2);expect(api.create.mock.calls[0][0].requestId).toBe(api.create.mock.calls[1][0].requestId)
})
it('restores a local crop and deletion draft when reopening a session',async()=>{
    await setup();document.querySelector<HTMLInputElement>('input[aria-label="3번 프레임 선택"]')!.click();button('선택 프레임 삭제').click()
    instance!.destroy();document.body.replaceChildren();await setup()
    expect(document.body.textContent).toContain('남긴 프레임 9장')
})
it('does not overwrite a focused crop field when job status refreshes',async()=>{
    vi.useFakeTimers();const api=await setup()
    const width=[...document.querySelectorAll('label')].find(el=>el.firstChild?.textContent==='너비')!.querySelector('input')!
    width.focus();width.value='123';width.dispatchEvent(new Event('input'))
    await vi.advanceTimersByTimeAsync(2100);await flush();expect(width.value).toBe('123')
    width.dispatchEvent(new Event('change'));button('모든 프레임에 크롭 적용').click();saveOutput();await flush()
    expect(api.create.mock.calls[0][0].crop.width).toBe(123)
})
it('draws a fresh crop inside the full image using mouse or touch pointer events',async()=>{
    const api=await setup();const canvas=document.querySelector<HTMLCanvasElement>('.sbe-stage')!
    button('새 영역 그리기').click()
    vi.spyOn(canvas,'getBoundingClientRect').mockReturnValue({x:0,y:0,top:0,left:0,bottom:240,right:320,width:320,height:240,toJSON:()=>({})})
    canvas.setPointerCapture=vi.fn()
    canvas.dispatchEvent(new PointerEvent('pointerdown',{pointerId:1,button:0,clientX:40,clientY:40,pointerType:'touch'}))
    canvas.dispatchEvent(new PointerEvent('pointermove',{pointerId:1,clientX:200,clientY:160,pointerType:'touch'}))
    canvas.dispatchEvent(new PointerEvent('pointerup',{pointerId:1,clientX:200,clientY:160,pointerType:'touch'}))
    button('모든 프레임에 크롭 적용').click();saveOutput();await flush()
    expect(api.create.mock.calls[0][0].crop).toEqual({x:20,y:20,width:80,height:60})
})

function cropStage() {
    const canvas=document.querySelector<HTMLCanvasElement>('.sbe-stage')!
    vi.spyOn(canvas,'getBoundingClientRect').mockReturnValue({x:0,y:0,top:0,left:0,bottom:240,right:320,width:320,height:240,toJSON:()=>({})})
    canvas.setPointerCapture=vi.fn()
    return canvas
}
function dragCrop(canvas: HTMLCanvasElement, from: [number,number], to: [number,number], pointerType='mouse') {
    canvas.dispatchEvent(new PointerEvent('pointerdown',{pointerId:1,button:0,clientX:from[0],clientY:from[1],pointerType}))
    canvas.dispatchEvent(new PointerEvent('pointermove',{pointerId:1,clientX:to[0],clientY:to[1],pointerType}))
    canvas.dispatchEvent(new PointerEvent('pointerup',{pointerId:1,clientX:to[0],clientY:to[1],pointerType}))
}
it('shows a 4x crop magnifier only during a left-button crop interaction and hides it immediately on release',async()=>{
    const requests=vi.spyOn(Image.prototype,'src','set')
    await setup(); await flush(); await flush(); const canvas=cropStage(),magnifier=document.querySelector<HTMLElement>('.sbe-magnifier')!
    const fetched=requests.mock.calls.length
    expect(magnifier.hidden).toBe(true);expect(magnifier.getAttribute('aria-hidden')).toBe('true')
    canvas.dispatchEvent(new PointerEvent('pointermove',{pointerId:1,clientX:320,clientY:120,pointerType:'mouse'}))
    expect(magnifier.hidden).toBe(true)
    canvas.dispatchEvent(new PointerEvent('pointerdown',{pointerId:1,button:2,clientX:320,clientY:120,pointerType:'mouse'}))
    expect(magnifier.hidden).toBe(true);expect(canvas.setPointerCapture).not.toHaveBeenCalled()
    canvas.dispatchEvent(new PointerEvent('pointerdown',{pointerId:1,button:0,buttons:1,clientX:320,clientY:120,pointerType:'mouse'}))
    expect(magnifier.hidden).toBe(false)
    const sample=context.drawImage.mock.lastCall!
    expect((sample[7] / sample[3]) / (320 / 160)).toBeCloseTo(4)
    canvas.dispatchEvent(new PointerEvent('pointermove',{pointerId:1,buttons:1,clientX:280,clientY:120,pointerType:'mouse'}))
    canvas.dispatchEvent(new PointerEvent('pointerup',{pointerId:2,clientX:280,clientY:120,pointerType:'mouse'}))
    expect(magnifier.hidden).toBe(false)
    canvas.dispatchEvent(new PointerEvent('pointerup',{pointerId:1,clientX:280,clientY:120,pointerType:'mouse'}))
    expect(magnifier.hidden).toBe(true)
    await flush();expect(magnifier.hidden).toBe(true)
    expect(requests).toHaveBeenCalledTimes(fetched)
})

it.each(['draw','move','corner'])('magnifies %s operations and preserves their crop result',async(mode)=>{
    const api=await setup(),canvas=cropStage(),magnifier=document.querySelector<HTMLElement>('.sbe-magnifier')!
    let start=[80,60],end=[240,180],expected={x:40,y:30,width:80,height:60}
    if(mode==='draw')button('새 영역 그리기').click()
    if(mode==='move'){
        for(const [label,value] of [['너비','80'],['높이','60'],['왼쪽','20'],['위쪽','15']]){
            const input=[...document.querySelectorAll('label')].find(el=>el.firstChild?.textContent===label)!.querySelector('input')!
            input.value=value;input.dispatchEvent(new Event('change'))
        }
        start=[120,90];end=[160,110];expected={x:40,y:25,width:80,height:60}
    }
    if(mode==='corner'){start=[320,240];end=[280,200];expected={x:0,y:0,width:140,height:100}}
    await flush()
    canvas.dispatchEvent(new PointerEvent('pointerdown',{pointerId:1,button:0,buttons:1,clientX:start[0],clientY:start[1],pointerType:'mouse'}))
    canvas.dispatchEvent(new PointerEvent('pointermove',{pointerId:1,buttons:1,clientX:end[0],clientY:end[1],pointerType:'mouse'}))
    expect(magnifier.hidden).toBe(false)
    canvas.dispatchEvent(new PointerEvent('pointerup',{pointerId:1,clientX:end[0],clientY:end[1],pointerType:'mouse'}))
    expect(magnifier.hidden).toBe(true)
    button('모든 프레임에 크롭 적용').click();saveOutput();await flush()
    expect(api.create.mock.calls[0][0].crop).toEqual(expected)
})

it.each(['pointercancel','lostpointercapture','blur'])('hides the magnifier and restores the crop on %s',async(type)=>{
    await setup();const canvas=cropStage(),magnifier=document.querySelector<HTMLElement>('.sbe-magnifier')!
    canvas.dispatchEvent(new PointerEvent('pointerdown',{pointerId:1,button:0,buttons:1,clientX:320,clientY:120,pointerType:'mouse'}))
    canvas.dispatchEvent(new PointerEvent('pointermove',{pointerId:1,buttons:1,clientX:280,clientY:120,pointerType:'mouse'}))
    expect(magnifier.hidden).toBe(false)
    if(type==='blur')window.dispatchEvent(new Event('blur'))
    else canvas.dispatchEvent(new PointerEvent(type,{pointerId:1}))
    expect(magnifier.hidden).toBe(true)
    const width=[...document.querySelectorAll('label')].find(el=>el.firstChild?.textContent==='너비')!.querySelector('input')!
    expect(width.value).toBe('160');expect(button('실행 취소').disabled).toBe(true)
    await flush();expect(magnifier.hidden).toBe(true)
})

it('removes an active magnifier and its window listener when closing the editor',async()=>{
    const removed=vi.spyOn(window,'removeEventListener')
    await setup();const canvas=cropStage(),magnifier=document.querySelector<HTMLElement>('.sbe-magnifier')!
    canvas.dispatchEvent(new PointerEvent('pointerdown',{pointerId:1,button:0,buttons:1,clientX:320,clientY:120,pointerType:'mouse'}))
    expect(magnifier.hidden).toBe(false)
    instance!.destroy();window.dispatchEvent(new Event('blur'));await flush()
    expect(document.querySelector('.sbe-magnifier')).toBeNull()
    expect(removed).toHaveBeenCalledWith('blur',expect.any(Function))
})
it.each([
    {corner:'top-left',from:[0,0],to:[40,30],crop:{x:20,y:15,width:140,height:105},pointer:'mouse'},
    {corner:'top-right',from:[320,0],to:[280,30],crop:{x:0,y:15,width:140,height:105},pointer:'touch'},
    {corner:'bottom-left',from:[0,240],to:[40,210],crop:{x:20,y:0,width:140,height:105},pointer:'mouse'},
    {corner:'bottom-right',from:[320,240],to:[280,210],crop:{x:0,y:0,width:140,height:105},pointer:'touch'},
])('resizes the existing $corner corner while keeping its opposite corner fixed',async({from,to,crop,pointer})=>{
    const api=await setup(),canvas=cropStage()
    expect(button('영역 이동·크기 조절').getAttribute('aria-pressed')).toBe('true')
    dragCrop(canvas,from as [number,number],to as [number,number],pointer)
    button('모든 프레임에 크롭 적용').click();saveOutput();await flush()
    expect(api.create.mock.calls[0][0].crop).toEqual(crop)
})
it('prioritizes existing corners even in draw mode and preserves the pointer grab offset',async()=>{
    const api=await setup(),canvas=cropStage()
    button('새 영역 그리기').click()
    dragCrop(canvas,[312,232],[292,212],'touch')
    expect(button('영역 이동·크기 조절').getAttribute('aria-pressed')).toBe('true')
    button('실행 취소').click()
    const width=[...document.querySelectorAll('label')].find(el=>el.firstChild?.textContent==='너비')!.querySelector('input')!
    expect(width.value).toBe('160')
    button('다시 실행').click();expect(width.value).toBe('150')
    button('모든 프레임에 크롭 적용').click();saveOutput();await flush()
    expect(api.create.mock.calls[0][0].crop).toEqual({x:0,y:0,width:150,height:110})
})
it.each([
    {edge:'left',from:[0,120],to:[40,150],crop:{x:20,y:0,width:140,height:120},pointer:'mouse'},
    {edge:'right',from:[320,120],to:[280,90],crop:{x:0,y:0,width:140,height:120},pointer:'touch'},
    {edge:'top',from:[160,0],to:[200,30],crop:{x:0,y:15,width:160,height:105},pointer:'mouse'},
    {edge:'bottom',from:[160,240],to:[130,210],crop:{x:0,y:0,width:160,height:105},pointer:'touch'},
])('resizes only the grabbed $edge edge even when the pointer also moves along that edge',async({from,to,crop,pointer})=>{
    const api=await setup(),canvas=cropStage()
    dragCrop(canvas,from as [number,number],to as [number,number],pointer)
    button('모든 프레임에 크롭 적용').click();saveOutput();await flush()
    expect(api.create.mock.calls[0][0].crop).toEqual(crop)
})
it('keeps edge resizing in draw mode, preserves its grab offset and supports undo and redo',async()=>{
    const api=await setup(),canvas=cropStage()
    button('새 영역 그리기').click()
    dragCrop(canvas,[312,120],[292,160],'touch')
    const width=[...document.querySelectorAll('label')].find(el=>el.firstChild?.textContent==='너비')!.querySelector('input')!
    button('실행 취소').click();expect(width.value).toBe('160')
    button('다시 실행').click();expect(width.value).toBe('150')
    button('모든 프레임에 크롭 적용').click();saveOutput();await flush()
    expect(api.create.mock.calls[0][0].crop).toEqual({x:0,y:0,width:150,height:120})
})
it('shows edge and corner resize cursors and restores the rectangle after a cancelled edge drag',async()=>{
    await setup();const canvas=cropStage()
    for(const [x,y,cursor] of [[320,120,'ew-resize'],[160,0,'ns-resize'],[0,0,'nwse-resize'],[320,0,'nesw-resize'],[160,120,'move']] as const) {
        canvas.dispatchEvent(new PointerEvent('pointermove',{pointerId:1,clientX:x,clientY:y,pointerType:'mouse'}))
        expect(canvas.style.cursor).toBe(cursor)
    }
    canvas.dispatchEvent(new PointerEvent('pointerdown',{pointerId:1,button:0,clientX:320,clientY:120}))
    canvas.dispatchEvent(new PointerEvent('pointermove',{pointerId:1,clientX:280,clientY:120}))
    const width=[...document.querySelectorAll('label')].find(el=>el.firstChild?.textContent==='너비')!.querySelector('input')!
    expect(width.value).toBe('140')
    canvas.dispatchEvent(new PointerEvent('pointercancel',{pointerId:1}))
    expect(width.value).toBe('160');expect(button('실행 취소').disabled).toBe(true)
})
it('moves an existing crop without redrawing and ignores outside drags in adjust mode',async()=>{
    const api=await setup(),canvas=cropStage()
    for(const [label,value] of [['너비','80'],['높이','60'],['왼쪽','20'],['위쪽','15']]) {
        const input=[...document.querySelectorAll('label')].find(el=>el.firstChild?.textContent===label)!.querySelector('input')!
        input.value=value;input.dispatchEvent(new Event('change'))
    }
    dragCrop(canvas,[280,200],[260,180])
    expect(canvas.setPointerCapture).not.toHaveBeenCalled()
    dragCrop(canvas,[120,90],[160,110])
    button('실행 취소').click()
    const left=[...document.querySelectorAll('label')].find(el=>el.firstChild?.textContent==='왼쪽')!.querySelector('input')!
    expect(left.value).toBe('20')
    button('다시 실행').click();expect(left.value).toBe('40')
    button('모든 프레임에 크롭 적용').click();saveOutput();await flush()
    expect(api.create.mock.calls[0][0].crop).toEqual({x:40,y:25,width:80,height:60})
})
it('releases the save control after a missing response and keeps the request ID for retry',async()=>{
    vi.useFakeTimers();const api=await setup();api.create.mockImplementationOnce(()=>new Promise(()=>{}))
    button('모든 프레임에 크롭 적용').click();saveOutput();await flush();expect(saveButton().disabled).toBe(true)
    await vi.advanceTimersByTimeAsync(15001);await flush()
    expect(saveButton().disabled).toBe(false);expect(document.body.textContent).toContain('요청 응답을 받지 못했습니다.')
    button('모든 프레임에 크롭 적용').click();saveOutput();await flush()
    expect(api.create.mock.calls[0][0].requestId).toBe(api.create.mock.calls[1][0].requestId)
})

it('represents long deletions as ranges and jumps across them',()=>{
    const deleted=new FrameRanges([{first:1,last:999999999}]);deleted.addRange(1000000001,1000000002)
    expect(deleted.length).toBe(1000000001);expect(deleted.ranges).toHaveLength(2)
    expect(deleted.next(10,1000000004)).toBe(1000000000)
    deleted.delete(500000000);expect(deleted.ranges).toHaveLength(3)
    expect(deleted.next(20,1000000004)).toBe(500000000)
})

it('switches format and quality without changing the crop or frame deletion',async()=>{
    const api=await setup();document.querySelector<HTMLInputElement>('input[aria-label="3번 프레임 선택"]')!.click();button('선택 프레임 삭제').click()
    const selects=[...document.querySelectorAll('select')]
    chooseFormat('webp')
    const preset=selects.find(el=>el.querySelector('option[value="custom"]'))!
    preset.value='custom';preset.dispatchEvent(new Event('change'))
    const quality=[...document.querySelectorAll('label')].find(el=>el.firstChild?.textContent==='화질(1–100)')!.querySelector('input')!
    quality.value='91';quality.dispatchEvent(new Event('change'))
    const compression=[...document.querySelectorAll('label')].find(el=>el.firstChild?.textContent==='WebP 압축 방식')!.querySelector('select')!
    compression.value='lossless';compression.dispatchEvent(new Event('change'))
    button('저장 화질 확인 · 최대 2초').click();await flush()
    expect(api.create.mock.calls[0][0]).toMatchObject({kind:'webp',deleted:[2],crop:{width:160,height:120},preview:true,quality:{preset:'custom',quality:91,lossless:true}})
    expect(document.body.textContent).toContain('남긴 프레임 9장')
})

it('sends maximum quality for both save and preview, preserving edits and separate format preferences',async()=>{
    const api=await setup()
    const labelled = (label: string) => [...document.querySelectorAll('label')].find(el=>el.firstChild?.textContent===label)!
    const preset=labelled('화질 프리셋').querySelector('select')!
    const quality=labelled('화질(1–100)').querySelector('input')!
    expect(labelled('압축률').querySelector('select')).not.toBeNull()
    expect(document.body.textContent).not.toContain('압축 노력')
    expect(preset.querySelector('option[value="max"]')!.textContent).toBe('최대 화질')
    expect(preset.value).toBe('balanced')
    document.querySelector<HTMLInputElement>('input[aria-label="3번 프레임 선택"]')!.click();button('선택 프레임 삭제').click()
    preset.value='max';preset.dispatchEvent(new Event('change'))
    expect(quality.value).toBe('100');expect(quality.disabled).toBe(true)
    saveOutput();await flush()
    expect(api.create.mock.calls[0][0]).toMatchObject({kind:'gif',deleted:[2],crop:{width:160,height:120},quality:{preset:'max',quality:100,effort:'normal',lossless:false}})
    chooseFormat('webp')
    expect(preset.value).toBe('balanced')
    preset.value='max';preset.dispatchEvent(new Event('change'))
    button('저장 화질 확인 · 최대 2초').click();await flush()
    expect(api.create.mock.calls[1][0]).toMatchObject({kind:'webp',preview:true,deleted:[2],quality:{preset:'max',quality:100,lossless:false}})
    expect(JSON.parse(localStorage.getItem('asterodia-quality:webp')!)).toMatchObject({preset:'max',quality:100})
    chooseFormat('gif')
    expect(preset.value).toBe('max');expect(quality.value).toBe('100')
    instance!.destroy();document.body.replaceChildren();await setup()
    expect(labelled('화질 프리셋').querySelector('select')!.value).toBe('max')
    expect(labelled('화질(1–100)').querySelector('input')!.value).toBe('100')
})

it('keeps algorithm controls in collapsed advanced settings and remembers GIF dithering independently of quality',async()=>{
    const api=await setup()
    const labelled=(label:string)=>[...document.querySelectorAll('label')].find(el=>el.firstChild?.textContent===label)!
    const advanced=document.querySelector<HTMLDetailsElement>('.sbe-quality-advanced')!
    expect(advanced.open).toBe(false);expect(advanced.querySelector('summary')!.textContent).toBe('고급 설정')
    const dither=labelled('GIF 디더링').querySelector('select')!
    expect(dither.closest('details')).toBe(advanced);expect(dither.value).toBe('auto');expect(dither.disabled).toBe(false)
    expect(labelled('화질(1–100)').hidden).toBe(true)
    advanced.open=true;dither.value='floyd_steinberg';dither.dispatchEvent(new Event('change'))
    const preset=labelled('화질 프리셋').querySelector('select')!;preset.value='max';preset.dispatchEvent(new Event('change'))
    expect(dither.value).toBe('floyd_steinberg');expect(dither.disabled).toBe(false)
    button('저장 화질 확인 · 최대 2초').click();await flush();saveOutput();await flush()
    expect(api.create).toHaveBeenCalledTimes(2)
    for(const [request] of api.create.mock.calls)expect(request.quality).toMatchObject({preset:'max',quality:100,dither:'floyd_steinberg'})
    instance!.destroy();document.body.replaceChildren();await setup()
    expect(labelled('GIF 디더링').querySelector('select')!.value).toBe('floyd_steinberg')
    expect(document.querySelector<HTMLDetailsElement>('.sbe-quality-advanced')!.open).toBe(false)
})

it('shows simple WebP compression outside advanced settings and preserves lossless against optimization presets',async()=>{
    const api=await setup()
    const labelled=(label:string)=>[...document.querySelectorAll('label')].find(el=>el.firstChild?.textContent===label)!
    const change=(select:HTMLSelectElement,value:string)=>{select.value=value;select.dispatchEvent(new Event('change'))}
    chooseFormat('webp')
    const advanced=document.querySelector<HTMLDetailsElement>('.sbe-quality-advanced')!
    const compression=labelled('WebP 압축 방식').querySelector('select')!,optimization=labelled('WebP 최적화 유형').querySelector('select')!
    expect(compression.closest('details')).toBeNull();expect(optimization.closest('details')).toBe(advanced)
    expect(advanced.open).toBe(false);expect(labelled('GIF 디더링').hidden).toBe(true)
    advanced.open=true;change(optimization,'text')
    button('저장 화질 확인 · 최대 2초').click();await flush()
    expect(api.create.mock.calls[0][0].quality).toMatchObject({lossless:false,webpPreset:'text'})
    expect(labelled('압축률').querySelector('select')!.disabled).toBe(true)
    change(compression,'lossless')
    expect(optimization.disabled).toBe(true);expect(optimization.value).toBe('text')
    saveOutput();await flush()
    expect(api.create.mock.calls[1][0].quality).toMatchObject({lossless:true})
    expect(api.create.mock.calls[1][0].quality.webpPreset).toBeUndefined()
    chooseFormat('gif');expect(labelled('WebP 압축 방식').hidden).toBe(true)
    expect(labelled('GIF 디더링').querySelector('select')!.value).toBe('auto')
    chooseFormat('webp');expect(compression.value).toBe('lossless');expect(optimization.value).toBe('text')
    change(compression,'lossy');expect(optimization.disabled).toBe(false)
    saveOutput();await flush()
    expect(api.create.mock.calls[2][0].quality).toMatchObject({lossless:false,webpPreset:'text'})
})

it('migrates saved lossless preferences and ignores unknown saved algorithms',async()=>{
    localStorage.setItem('asterodia-quality:webp',JSON.stringify({preset:'custom',quality:91,effort:'precise',lossless:true,webpPreset:'not-supported'}))
    localStorage.setItem('asterodia-quality:gif',JSON.stringify({preset:'balanced',dither:'not-supported'}))
    await setup()
    const labelled=(label:string)=>[...document.querySelectorAll('label')].find(el=>el.firstChild?.textContent===label)!
    expect(labelled('GIF 디더링').querySelector('select')!.value).toBe('auto')
    chooseFormat('webp')
    expect(labelled('WebP 압축 방식').querySelector('select')!.value).toBe('lossless')
    expect(labelled('WebP 최적화 유형').querySelector('select')!.value).toBe('none')
})

it('seeks the source and main preview when a numbered frame is clicked',async()=>{
    await setup(draft(),{id:1,title:'합성 영상',duration:1,src:'about:blank'})
    document.querySelector<HTMLButtonElement>('button[aria-label="6번 프레임 보기"]')!.click();await flush()
    expect(document.querySelector('video')!.currentTime).toBe(.5)
    expect(document.body.textContent).toContain('6 / 10장 · 00:00:00.50')
    expect(document.querySelector('button[aria-label="6번 프레임 보기"]')!.getAttribute('aria-current')).toBe('true')
    expect(document.querySelector('.sbe-frames img')).toBeNull()
})

it('keeps the selected interval when seeking outside it and sends its frame boundaries',async()=>{
    const api=await setup()
    const start=document.querySelector<HTMLButtonElement>('button[aria-label="남길 구간 시작 손잡이"]')!
    const end=document.querySelector<HTMLButtonElement>('button[aria-label="남길 구간 종료 손잡이"]')!
    start.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}))
    end.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowLeft',bubbles:true}))
    button('이전 96장').click()
    document.querySelector<HTMLButtonElement>('button[aria-label="1번 프레임 보기"]')!.click()
    saveOutput();await flush()
    expect(api.create.mock.calls[0][0]).toMatchObject({rangeStart:1,rangeEnd:9})
    expect(document.body.textContent).toContain('남긴 프레임 8장')
})

it('applies a crop to every frame explicitly and blocks saving a pending crop',async()=>{
    const api=await setup()
    const width=[...document.querySelectorAll('label')].find(el=>el.firstChild?.textContent==='너비')!.querySelector('input')!
    width.value='120';width.dispatchEvent(new Event('change'))
    saveOutput();await flush();expect(api.create).not.toHaveBeenCalled()
    button('모든 프레임에 크롭 적용').click()
    document.querySelector<HTMLButtonElement>('button[aria-label="8번 프레임 보기"]')!.click()
    saveOutput();await flush()
    expect(api.create.mock.calls[0][0].crop).toMatchObject({width:120,height:120})
})

it.each(['nativeGIF','nativeWebP'])('uses original animation timestamps instead of a resampled FPS timeline (%s)',async(native)=>{
    const session={...draft(),options:{...draft().options,[native]:true,fps:native==='nativeWebP'?1000:100,end:.67},frameCount:6}
    await setup(session)
    document.querySelector<HTMLButtonElement>('button[aria-label="3번 프레임 보기"]')!.click();await flush()
    expect(document.body.textContent).toContain('3 / 6장 · 00:00:00.14')
})

it('keeps a huge frame list bounded and reaches its last frame by scrolling',async()=>{
    vi.useFakeTimers();const session={...draft(),frameCount:100000000};await setup(session)
    const pane=document.querySelector<HTMLElement>('.sbe-main-pane')!;pane.scrollTop=600
    const nav=document.querySelector<HTMLElement>('.sbe-frames')!;nav.scrollTop=8000000-320;nav.dispatchEvent(new Event('scroll'))
    await vi.advanceTimersByTimeAsync(25);await flush()
    expect(document.querySelectorAll('.sbe-frame').length).toBeLessThanOrEqual(96)
    expect(document.querySelector('button[aria-label="100000000번 프레임 보기"]')).not.toBeNull()
    expect(pane.scrollTop).toBe(600)
})

it.each([true,false])('edits crops in the top surface with or without the original file available (%s)',async(withFile)=>{
    const api=await setup(draft(),withFile?{id:1,title:'합성 영상',duration:1,src:'about:blank'}:undefined)
    const surface=document.querySelector<HTMLElement>('.sbe-source-surface')!
    const crop=document.querySelector<HTMLElement>('[aria-label="크롭 편집"]')!
    expect(surface.hidden).toBe(false);expect(crop.hidden).toBe(false)
    expect(surface.contains(document.querySelector('.sbe-stage'))).toBe(true)
    expect(document.querySelector('.sbe-workspace .sbe-stage')).toBeNull()
    expect(document.querySelector<HTMLElement>('.sbe-crop-placeholder')!.hidden).toBe(true)
    expect(document.querySelector<HTMLElement>('.sbe-source-actions')!.hidden).toBe(true)
    if(withFile)expect(document.querySelector<HTMLVideoElement>('.sbe-source')!.hidden).toBe(true)
    const aside=document.querySelector<HTMLElement>('.sbe-frame-aside')!,body=document.querySelector('.sbe-body')!
    expect(aside.hidden).toBe(false);expect(body.firstElementChild).toBe(aside)
    const width=[...document.querySelectorAll('label')].find(el=>el.firstChild?.textContent==='너비')!.querySelector('input')!
    width.value='120';width.dispatchEvent(new Event('change'))
    chooseFormat('webp')
    expect(crop.hidden).toBe(false)
    button('모든 프레임에 크롭 적용').click();saveOutput();await flush()
    expect(api.create.mock.calls[0][0]).toMatchObject({kind:'webp',crop:{width:120,height:120}})
})
it('preserves the original video while frames are preparing and in the trimming workspace',async()=>{
    const file={id:1,title:'합성 영상',duration:1,src:'about:blank'}
    await setup({...draft(),state:'preparing'},file)
    expect(document.querySelector<HTMLElement>('.sbe-crop-placeholder')!.hidden).toBe(true)
    expect(document.querySelector<HTMLElement>('.sbe-source')!.hidden).toBe(false)
    expect(document.querySelector<HTMLElement>('.sbe-frame-aside')!.hidden).toBe(false)
    expect(document.querySelector<HTMLElement>('.sbe-frame-preparation')!.hidden).toBe(false)
    expect(document.querySelector<HTMLElement>('.sbe-frames')!.hidden).toBe(true)
    instance!.destroy();document.body.replaceChildren()
    await setup({...draft(),options:{...draft().options,kind:'trim'}},file)
    expect(document.querySelector<HTMLElement>('.sbe-source')!.hidden).toBe(false)
    expect(document.querySelector<HTMLElement>('[aria-label="크롭 편집"]')!.hidden).toBe(true)
    expect(document.querySelector<HTMLElement>('.sbe-crop-placeholder')!.hidden).toBe(true)
    expect(document.querySelector<HTMLElement>('.sbe-frame-aside')!.hidden).toBe(true)
    expect(document.querySelector<HTMLElement>('.sbe-source-actions')!.hidden).toBe(false)
    expect(document.querySelector('.sbe-body')!.classList.contains('has-frames')).toBe(false)
})

async function setupQuickVideo(format: 'gif' | 'webp' | 'trim' = 'gif') {
    const ready={...draft(),frameCount:0,options:{...draft().options,quickVideo:true,fullSource:true,fps:1000,end:120}}
    let prepared=false
    const api={list:vi.fn(async()=>ok({sessions:prepared?[ready]:[],jobs:[]})),prepare:vi.fn(async()=>{prepared=true;return ok(ready)}),create:vi.fn(async()=>ok({id:'quick-job',state:'completed',progress:100})),frames:vi.fn(),frameStatus:vi.fn(),selection:vi.fn()}
    const host=document.createElement('div');document.body.append(host)
    instance=mountMediaEditor(host,{api,file:{id:1,title:'긴 원본',kind:'video',duration:120,src:'/video.mp4'}})
    if (format !== 'gif') chooseFormat(format)
    const video=document.querySelector<HTMLVideoElement>('.sbe-source')!
    Object.defineProperties(video,{duration:{value:120},videoWidth:{value:160},videoHeight:{value:120},readyState:{value:2}})
    video.dispatchEvent(new Event('loadedmetadata'));await flush()
    return {api,video}
}
it.each(['gif', 'trim'] as const)('synchronizes the %s video playhead with playback and seeking without changing the selected range', async format => {
    const { api, video } = await setupQuickVideo(format)
    const marker = document.querySelector<HTMLElement>('.sbe-player .sbe-range-marker')!
    video.currentTime = 30; video.dispatchEvent(new Event('timeupdate'))
    expect(marker.style.left).toBe('25%'); expect(marker.getAttribute('aria-valuenow')).toBe('30000')
    key(marker, 'ArrowRight'); expect(video.currentTime).toBeCloseTo(30.001, 3)
    video.currentTime = 60; video.dispatchEvent(new Event('seeked'))
    expect(marker.style.left).toBe('50%')
    openExport(); expect(marker.style.left).toBe('50%')
    key(marker, 'End'); expect(video.currentTime).toBeCloseTo(119.999, 3)
    saveButton().click(); await flush()
    expect(api.create).toHaveBeenLastCalledWith(expect.objectContaining({ trimStart: 0, trimEnd: 120 }))
})
it('starts a video interval edit without preparing, indexing, or requesting thumbnails',async()=>{
    const {api,video}=await setupQuickVideo()
    expect(saveButton().disabled).toBe(false)
    expect(document.querySelector<HTMLElement>('[aria-label="남길 구간"]')!.hidden).toBe(false)
    expect(document.querySelector<HTMLElement>('.sbe-frame-aside')!.hidden).toBe(true)
    const handle=document.querySelector<HTMLElement>('[aria-label="남길 구간 시작 손잡이"]')!
    handle.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}));await flush()
    expect(video.currentTime).toBe(.001)
    expect(api.prepare).not.toHaveBeenCalled();expect(api.frames).not.toHaveBeenCalled();expect(api.frameStatus).not.toHaveBeenCalled()
    saveOutput();await flush()
    expect(api.prepare).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({quickVideo:true,fullSource:true}))
    expect(api.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({sessionId:readySessionID(),kind:'gif',trimStart:.001,trimEnd:120,rangeStart:0,rangeEnd:0,deleted:[]}))
    expect(api.selection).not.toHaveBeenCalled()
})
it('retains quick-video color for WebP and omits it when saving a video trim', async () => {
    const {api} = await setupQuickVideo('webp')
    const controls = document.querySelector<HTMLElement>('.sbe-color-controls')!
    const saturation = controls.querySelector<HTMLInputElement>('[aria-label="채도"]')!
    saturation.value = '150'; saturation.dispatchEvent(new Event('change', { bubbles: true }))
    saveOutput(); await flush()
    expect(api.create).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'webp', color: { brightness: 0, saturation: 150, contrast: 100, gamma: 100 } }))
    chooseFormat('trim')
    expect(controls.hidden).toBe(true)
    saveOutput(); await flush()
    expect(api.create.mock.lastCall?.[0]).toMatchObject({ kind: 'trim' })
    expect(api.create.mock.lastCall?.[0]).not.toHaveProperty('color')
})
function readySessionID(){return draft().id}

async function setupPagedEditor(legacy = false) {
    const size = legacy ? 48 : 96, ready = new Set([0])
    const session = { ...draft(), frameCount: 384, renderVersion: 2, options: { ...draft().options, end: 38.4, ...(legacy ? {} : { framePageSize: 96 }) } }
    const page = (offset: number) => ({ offset, count: size, state: ready.has(offset) ? 'ready' : 'missing' })
    const frames = vi.fn(async ({ offset }: any) => { ready.add(offset); return ok(page(offset)) })
    const frameStatus = vi.fn(async ({ offset }: any) => ok(page(offset)))
    const api = await setup(session, undefined, undefined, { frames, frameStatus })
    await flush(); await flush(); await flush()
    return { api, frames, frameStatus, ready, page }
}

it('starts the next 96-frame page at the halfway point and reuses cached readiness and decoded upcoming images', async () => {
    const images = vi.spyOn(Image.prototype, 'src', 'set')
    const { frames, frameStatus } = await setupPagedEditor()
    expect(frames).not.toHaveBeenCalled()
    expect(frameStatus.mock.calls.filter(([request]) => request.offset === 0)).toHaveLength(1)
    expect(images.mock.calls.filter(([src]) => src.endsWith('/1'))).toHaveLength(1)
    button('다음 프레임').click(); await flush(); await flush()
    expect(images.mock.calls.filter(([src]) => src.endsWith('/1'))).toHaveLength(1)
    document.querySelector<HTMLButtonElement>('[aria-label="48번 프레임 보기"]')!.click(); await flush(); await flush()
    expect(frames).not.toHaveBeenCalled()
    document.querySelector<HTMLButtonElement>('[aria-label="49번 프레임 보기"]')!.click(); await flush(); await flush()
    expect(frames).toHaveBeenCalledExactlyOnceWith({ id: draft().id, offset: 96, prefetch: true })
    document.querySelector<HTMLButtonElement>('[aria-label="49번 프레임 보기"]')!.click(); await flush(); await flush()
    expect(frames).toHaveBeenCalledOnce()
})

it('keeps the playing frame visible without rebuilding the list on every frame', async () => {
    vi.useFakeTimers()
    await setupPagedEditor()
    const grid = document.querySelector<HTMLElement>('.sbe-frames')!, first = grid.querySelector('.sbe-frame')
    button('재생').click(); await vi.advanceTimersByTimeAsync(1050); await flush()
    expect(grid.scrollTop).toBeGreaterThan(0)
    expect(grid.querySelector('.sbe-frame')).toBe(first)
    const current = Number(grid.querySelector('.sbe-frame.is-current')!.getAttribute('data-frame'))
    expect(current).toBeGreaterThanOrEqual(8)
    expect(current * 44 + 44).toBeLessThanOrEqual(grid.scrollTop + 320)
})

it('skips deleted pages when preparing ahead and stops at the retained interval end', async () => {
    const { frames } = await setupPagedEditor()
    const field = (label: string) => [...document.querySelectorAll('label')].find(el => el.firstChild?.textContent === label)!.querySelector('input')!
    field('선택 시작 번호').value = '97'; field('선택 끝 번호').value = '192'
    button('범위 선택').click(); button('선택 프레임 삭제').click()
    document.querySelector<HTMLButtonElement>('[aria-label="49번 프레임 보기"]')!.click(); await flush(); await flush()
    expect(frames).toHaveBeenCalledExactlyOnceWith({ id: draft().id, offset: 192, prefetch: true })
    frames.mockClear()
    button('다음 96장').click(); button('다음 96장').click(); button('다음 96장').click()
    document.querySelector<HTMLButtonElement>('[aria-label="337번 프레임 보기"]')!.click(); await flush(); await flush()
    expect(frames.mock.calls.every(([request]) => request.offset < 384)).toBe(true)
    expect(frames.mock.calls.some(([request]) => request.prefetch)).toBe(false)
})

it('abandons an old prefetch window after seeking and reads legacy 48-frame pages for the new position', async () => {
    const { frames, page } = await setupPagedEditor(true), old = pendingResult<any>()
    frames.mockImplementation(async ({ offset }: any) => offset === 96 ? old.promise : ok({ ...page(offset), state: 'ready' }))
    document.querySelector<HTMLButtonElement>('[aria-label="49번 프레임 보기"]')!.click(); await flush(); await flush()
    expect(frames).toHaveBeenCalledWith({ id: draft().id, offset: 96, prefetch: true })
    button('다음 96장').click(); button('다음 96장').click()
    document.querySelector<HTMLButtonElement>('[aria-label="249번 프레임 보기"]')!.click(); await flush(); await flush()
    old.resolve(ok({ ...page(96), state: 'ready' })); await flush(); await flush()
    expect(frames).toHaveBeenCalledWith({ id: draft().id, offset: 240 })
    expect(frames.mock.calls.some(([request]) => request.offset === 144)).toBe(false)
    expect(document.querySelector('.sbe-player .sbe-actions span')!.textContent).toContain('249 / 384장')
    expect(document.querySelector('.sbe-message')!.getAttribute('role')).toBe('status')
})

it('promotes a pending prefetch to a foreground request when seeking into that page', async () => {
    vi.useFakeTimers()
    const { frames, frameStatus, ready, page } = await setupPagedEditor()
    let submitted = false
    frames.mockImplementation(async ({ offset, prefetch }: any) => {
        if (offset === 96) submitted = true
        if (!prefetch) ready.add(offset)
        return ok({ ...page(offset), state: ready.has(offset) ? 'ready' : 'pending' })
    })
    frameStatus.mockImplementation(async ({ offset }: any) => ok({ ...page(offset), state: offset === 96 && !ready.has(offset) ? submitted ? 'pending' : 'missing' : page(offset).state }))
    document.querySelector<HTMLButtonElement>('[aria-label="49번 프레임 보기"]')!.click(); await flush(); await flush()
    expect(frames).toHaveBeenCalledWith({ id: draft().id, offset: 96, prefetch: true })
    button('다음 96장').click()
    document.querySelector<HTMLButtonElement>('[aria-label="97번 프레임 보기"]')!.click(); await flush(); await flush()
    expect(frames).toHaveBeenCalledWith({ id: draft().id, offset: 96 })
    await vi.advanceTimersByTimeAsync(650); await flush()
    expect(document.querySelector('.sbe-player .sbe-actions span')!.textContent).toContain('97 / 384장')
    expect(document.querySelector('.sbe-message')!.getAttribute('role')).toBe('status')
})

it.each([
    { kind: 'video', format: 'mp4', duration: 19, badge: 'GIF' },
    { kind: 'video', format: 'mp4', duration: 30, badge: 'GIF' },
    { kind: 'image', format: 'gif', duration: 60, badge: 'GIF' },
    { kind: 'image', format: 'webp', duration: 60, badge: 'WebP' },
])('enters frame editing and automatically prepares the whole $format source', async ({ kind, format, duration, badge }) => {
    const firstList = pendingResult<any>(), response = pendingResult<any>()
    const ready = draft()
    const api = { list: vi.fn(async () => ok({ sessions: [ready], jobs: [] })).mockImplementationOnce(() => firstList.promise), overview: vi.fn(), prepare: vi.fn(() => response.promise) }
    const host = document.createElement('div'); document.body.append(host)
    instance = mountMediaEditor(host, { api, file: { id: 1, title: '선택한 파일', kind, detectedFormat: format, duration, src: `/source.${format}` } })
    expect(document.querySelector<HTMLElement>('.sbe-body')!.hidden).toBe(false)
    expect(document.querySelector<HTMLElement>('.sbe-format-chooser')!.hidden).toBe(true)
    expect(document.querySelector('.sbe-format-badge')?.textContent).toBe(badge)
    expect(document.querySelector<HTMLElement>('.sbe-frame-preparation')!.hidden).toBe(false)
    expect(api.prepare).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ fileId: 1, fullSource: true, start: 0, end: 0 }))
    expect(api.overview).not.toHaveBeenCalled()
    response.resolve(ok(ready)); await flush()
    firstList.resolve(ok({ sessions: [], jobs: [] })); await flush()
    expect(document.querySelector<HTMLElement>('.sbe-frames')!.hidden).toBe(false)
    expect(button('저장하기').disabled).toBe(false)
    openExport()
    expect(document.querySelector<HTMLSelectElement>('.sbe-export-options select')!.value).toBe(badge.toLowerCase())
})

it('waits for an unknown video duration before automatically loading a short video once', async () => {
    const response = pendingResult<any>()
    const ready = draft()
    const api = { list: vi.fn(async () => ok({ sessions: [ready], jobs: [] })), prepare: vi.fn(() => response.promise) }
    const host = document.createElement('div'); document.body.append(host)
    instance = mountMediaEditor(host, { api, file: { id: 1, title: '길이를 알 수 없는 영상', kind: 'video', src: '/source.mp4' } })
    const video = document.querySelector<HTMLVideoElement>('.sbe-source')!
    expect(api.prepare).not.toHaveBeenCalled()
    Object.defineProperties(video, { duration: { value: 6 }, videoWidth: { value: 160 }, videoHeight: { value: 120 } })
    video.dispatchEvent(new Event('loadedmetadata'))
    video.dispatchEvent(new Event('loadedmetadata'))
    expect(api.prepare).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ fullSource: true, start: 0, end: 0 }))
    response.resolve(ok(ready)); await flush()
    expect(document.querySelector<HTMLElement>('.sbe-frames')!.hidden).toBe(false)
})

it('can trim the original after automatic frame preparation and return to the frame draft', async () => {
    const ready = draft()
    const api = { list: vi.fn(async () => ok({ sessions: [ready], jobs: [] })), prepare: vi.fn(async () => ok(ready)) }
    const host = document.createElement('div'); document.body.append(host)
    instance = mountMediaEditor(host, { api, file: { id: 1, title: '짧은 영상', kind: 'video', duration: 1, src: '/source.mp4' } })
    await flush()
    document.querySelector<HTMLInputElement>('[aria-label="3번 프레임 선택"]')!.click()
    button('선택 프레임 삭제').click()
    chooseFormat('trim')
    expect(document.querySelector<HTMLElement>('.sbe-source')!.hidden).toBe(false)
    expect(document.querySelector<HTMLElement>('.sbe-frames')!.hidden).toBe(true)
    expect(button('저장하기').disabled).toBe(false)
    chooseFormat('webp')
    expect(document.querySelector<HTMLElement>('.sbe-frames')!.hidden).toBe(false)
    expect(document.body.textContent).toContain('남긴 프레임 9장')
    expect(api.prepare).toHaveBeenCalledOnce()
})

it.each(['webp', 'trim'] as const)('keeps the initial %s choice through metadata and server preparation', async format => {
    const { api } = await setupQuickVideo(format)
    expect(document.querySelector('.sbe-format-badge')?.textContent).toBe(format === 'webp' ? 'WebP' : '동영상 자르기')
    saveOutput(); await flush()
    expect(api.create).toHaveBeenLastCalledWith(expect.objectContaining({ kind: format }))
})

it('chooses a format after opening a saved draft and can cancel a format change without losing edits', async () => {
    const api = await setup()
    const checkbox = document.querySelector<HTMLInputElement>('input[aria-label="3번 프레임 선택"]')!
    checkbox.click(); button('선택 프레임 삭제').click()
    button('형식 변경').click()
    expect(document.querySelector<HTMLElement>('.sbe-format-chooser')!.hidden).toBe(false)
    expect(document.querySelector<HTMLElement>('.sbe-body')!.hidden).toBe(true)
    const chooser = document.querySelector<HTMLElement>('.sbe-format-chooser')!
    chooser.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    expect(chooser.hidden).toBe(true); expect(document.body.textContent).toContain('남긴 프레임 9장')
    chooseFormat('webp'); saveOutput(); await flush()
    expect(api.create).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'webp', deleted: [2] }))
})
it('switches quick editing between WebP and video trimming with no frame setup',async()=>{
    const {api}=await setupQuickVideo()
    chooseFormat('webp')
    saveOutput();await flush()
    expect(api.create.mock.calls[0][0]).toMatchObject({kind:'webp',trimStart:0,trimEnd:120})
    chooseFormat('trim')
    saveOutput();await flush()
    expect(api.create.mock.calls[1][0]).toMatchObject({kind:'trim',trimStart:0,trimEnd:120})
    expect(api.prepare).toHaveBeenCalledOnce();expect(api.frames).not.toHaveBeenCalled()
})
it('loads only the selected interval directly from the long-video editor',async()=>{
    const {api,video}=await setupQuickVideo()
    video.currentTime=15;button('현재 위치를 시작으로').click()
    video.currentTime=18;button('현재 위치를 종료로').click()
    button('선택한 구간 편집').click();await flush()
    expect(document.querySelector<HTMLDialogElement>('.sbe-precise-dialog')!.open).toBe(false)
    expect(api.prepare).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({originalFrames:true,fullSource:false,start:15,end:18,kind:'gif'}))
})

it('requires an explicit precise interval and suggests ten seconds near the playhead for a long video', async () => {
    const { api, video } = await setupQuickVideo()
    video.currentTime = 45
    button('구간 직접 입력').click()
    const modal = document.querySelector<HTMLDialogElement>('.sbe-precise-dialog')!, inputs = modal.querySelectorAll<HTMLInputElement>('input')
    expect(modal.open).toBe(true); expect(api.prepare).not.toHaveBeenCalled()
    expect([...inputs].map(input => input.value)).toEqual(['45', '55'])
    inputs[1].value = '44'; button('구간 프레임 불러오기').click()
    expect(modal.open).toBe(true); expect(api.prepare).not.toHaveBeenCalled()
    expect(modal.querySelector<HTMLElement>('[role="alert"]')!.hidden).toBe(false)
    inputs[1].value = '50'; button('구간 프레임 불러오기').click(); await flush()
    expect(api.prepare).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ originalFrames: true, fullSource: false, start: 45, end: 50 }))
    expect(modal.open).toBe(false)
})

it('preserves a short selected interval, allows the whole interval explicitly, and cancels without preparing', async () => {
    const { api, video } = await setupQuickVideo()
    video.currentTime = 118; button('구간 직접 입력').click()
    const modal = document.querySelector<HTMLDialogElement>('.sbe-precise-dialog')!, inputs = modal.querySelectorAll<HTMLInputElement>('input')
    expect([...inputs].map(input => input.value)).toEqual(['110', '120'])
    button('선택 구간 전체 사용').click(); expect([...inputs].map(input => input.value)).toEqual(['0', '120'])
    key(inputs[0], 'Escape'); await flush()
    expect(modal.open).toBe(false); expect(api.prepare).not.toHaveBeenCalled()
    video.currentTime = 15; button('현재 위치를 시작으로').click(); video.currentTime = 18; button('현재 위치를 종료로').click()
    button('구간 직접 입력').click()
    expect([...inputs].map(input => input.value)).toEqual(['15', '18'])
    button('구간 프레임 불러오기').click(); await flush()
    expect(api.prepare).toHaveBeenCalledWith(expect.objectContaining({ start: 15, end: 18 }))
})

it('shows the frame sidebar immediately and replaces preparation progress with editable frames when precise video preparation completes', async () => {
    vi.useFakeTimers()
    const { api, video } = await setupQuickVideo(), response = pendingResult<any>()
    const pending = { ...draft(), id: 'precise-session', state: 'pending', frameCount: 0, progress: 0, options: { ...draft().options, originalFrames: true, start: 15, end: 18 } }
    api.prepare.mockImplementationOnce(() => response.promise)
    api.list.mockResolvedValue(ok({ sessions: [pending], jobs: [] }))
    video.currentTime = 15; button('현재 위치를 시작으로').click()
    video.currentTime = 18; button('현재 위치를 종료로').click()
    preparePrecisely()
    const sidebar = document.querySelector<HTMLElement>('.sbe-frame-aside')!, grid = document.querySelector<HTMLElement>('.sbe-frames')!
    const status = sidebar.querySelector<HTMLElement>('.sbe-frame-preparation')!, progress = status.querySelector('progress')!
    expect(sidebar.hidden).toBe(false); expect(status.hidden).toBe(false); expect(grid.hidden).toBe(true)
    expect(status.textContent).toContain('프레임 준비 중'); expect(progress.hasAttribute('value')).toBe(false)
    response.resolve(ok(pending)); await flush()
    expect(video.hidden).toBe(false); expect(sidebar.hidden).toBe(false)
    api.list.mockResolvedValue(ok({ sessions: [{ ...pending, state: 'preparing', progress: 35 }], jobs: [] }))
    await vi.advanceTimersByTimeAsync(2000)
    expect(progress.value).toBe(35); expect(grid.hidden).toBe(true)
    api.list.mockResolvedValue(ok({ sessions: [{ ...pending, state: 'ready', frameCount: 30, progress: 100 }], jobs: [] }))
    await vi.advanceTimersByTimeAsync(2000)
    expect(sidebar.hidden).toBe(false); expect(status.hidden).toBe(true); expect(grid.hidden).toBe(false)
    expect(button('편집 구간 변경')).toBeDefined(); expect(button('프레임 정밀 편집')).toBeUndefined()
    expect(video.hidden).toBe(true); expect(grid.querySelectorAll('.sbe-frame').length).toBeGreaterThan(0)
    grid.querySelectorAll<HTMLInputElement>('input')[2].click(); button('선택 프레임 삭제').click()
    expect(document.body.textContent).toContain('남긴 프레임 29장')
    button('편집 구간 변경').click()
    expect(document.querySelector<HTMLDialogElement>('.sbe-precise-dialog')!.open).toBe(true)
    expect(api.prepare).toHaveBeenCalledOnce()
})

it('keeps a precise preparation response when polling replaces the same selected session object', async () => {
    vi.useFakeTimers()
    const quick = { ...draft(), frameCount: 0, options: { ...draft().options, quickVideo: true, fullSource: true, end: 120, fps: 1000 } }
    const api = await setup(quick, { id: 1, title: '긴 영상', kind: 'video', duration: 120, src: '/video.mp4' })
    const response = pendingResult<any>(), pending = { ...draft(), id: 'new-precise-session', state: 'pending', frameCount: 0 }
    api.prepare.mockImplementationOnce(() => response.promise)
    api.list.mockImplementation(async () => ok({ sessions: [{ ...quick, options: { ...quick.options } }], jobs: [] }))
    preparePrecisely(); await flush()
    await vi.advanceTimersByTimeAsync(2100)
    api.list.mockResolvedValue(ok({ sessions: [pending], jobs: [] })); response.resolve(ok(pending)); await flush()
    expect(document.querySelector<HTMLElement>('.sbe-frame-aside')!.hidden).toBe(false)
    expect(document.querySelector<HTMLElement>('.sbe-frame-preparation')!.hidden).toBe(false)
    api.list.mockResolvedValue(ok({ sessions: [{ ...pending, state: 'ready', frameCount: 10 }], jobs: [] }))
    await vi.advanceTimersByTimeAsync(2000)
    expect(document.querySelector<HTMLElement>('.sbe-frames')!.hidden).toBe(false)
    expect(document.querySelectorAll('.sbe-frame')).toHaveLength(10)
})

it('keeps a precise preparation failure visible in the frame sidebar', async () => {
    const { api } = await setupQuickVideo()
    api.prepare.mockRejectedValueOnce(new Error('프레임 준비 실패'))
    preparePrecisely(); await flush()
    expect(document.querySelector<HTMLElement>('.sbe-frame-aside')!.hidden).toBe(false)
    expect(document.querySelector('.sbe-frame-preparation')!.textContent).toContain('프레임 준비 실패')
    expect(document.querySelector<HTMLProgressElement>('.sbe-frame-preparation progress')!.hidden).toBe(true)
    expect(button('구간 직접 입력').disabled).toBe(false)
})
it('uses the decoded original video for quick cropping without requesting frame pages',async()=>{
    const {api}=await setupQuickVideo()
    button('원본·크롭 편집').click();await flush()
    expect(document.querySelector<HTMLElement>('[aria-label="크롭 편집"]')!.hidden).toBe(false)
    const width=[...document.querySelectorAll('label')].find(el=>el.firstChild?.textContent==='너비')!.querySelector('input')!
    width.value='80';width.dispatchEvent(new Event('change'))
    button('크롭 적용').click();saveOutput();await flush()
    expect(api.create.mock.calls[0][0]).toMatchObject({crop:{width:80,height:120}})
    expect(api.frames).not.toHaveBeenCalled();expect(api.frameStatus).not.toHaveBeenCalled()
})

it('plays the cropped original video with Space in editing and export settings without frame preparation or pauses from status polling', async () => {
    vi.useFakeTimers()
    const { api, video } = await setupQuickVideo()
    button('원본·크롭 편집').click(); await flush()
    let paused = true
    vi.spyOn(video, 'paused', 'get').mockImplementation(() => paused)
    const pause = vi.spyOn(video, 'pause').mockImplementation(() => { paused = true; video.dispatchEvent(new Event('pause')) })
    const play = vi.spyOn(video, 'play').mockImplementation(async () => { paused = false; video.dispatchEvent(new Event('play')) })
    const stage = document.querySelector('.sbe-stage')!
    expect(key(stage, ' ', { code: 'Space' }).defaultPrevented).toBe(true); await flush()
    expect(paused).toBe(false)
    key(stage, ' ', { code: 'Space' }); expect(paused).toBe(true)
    openExport(); expect(key(saveButton(), ' ', { code: 'Space' }).defaultPrevented).toBe(true); await flush()
    const pausedBefore = pause.mock.calls.length
    expect(play).toHaveBeenCalledTimes(2)
    expect(video.hidden).toBe(true)
    expect(document.querySelector<HTMLElement>('[aria-label="크롭·삭제 적용 미리보기"]')!.hidden).toBe(false)
    await vi.advanceTimersByTimeAsync(2100)
    expect(pause).toHaveBeenCalledTimes(pausedBefore)
    expect(context.drawImage.mock.calls.some(call => call[0] === video)).toBe(true)
    expect(api.prepare).not.toHaveBeenCalled(); expect(api.frames).not.toHaveBeenCalled()
    expect(key(saveButton(), ' ', { code: 'Space' }).defaultPrevented).toBe(true); expect(paused).toBe(true)
})

it('keeps an in-flight request stable while the next crop is edited',async()=>{
    const api=await setup();let release!:()=>void
    ;(api as any).selection=vi.fn(()=>new Promise(resolve=>{release=()=>resolve(ok('selection'))}))
    saveOutput();await flush()
    const width=[...document.querySelectorAll('label')].find(el=>el.firstChild?.textContent==='너비')!.querySelector('input')!
    width.value='100';width.dispatchEvent(new Event('change'));button('모든 프레임에 크롭 적용').click()
    release();await flush()
    expect(api.create).toHaveBeenCalledOnce();expect(api.create.mock.calls[0][0].crop.width).toBe(160)
    expect(document.body.textContent).toContain('100×120px 적용됨')
})

const shortcutHelp = () => document.querySelector<HTMLElement>('[aria-label="편집 단축키 안내"]')!
const shortcutGroup = (name: string) => [...shortcutHelp().querySelectorAll<HTMLElement>('.sbe-shortcut-group')].find(group=>group.querySelector('h4')!.textContent===name)!
function key(target: Element, value: string, options: KeyboardEventInit = {}) {
    const event = new KeyboardEvent('keydown',{key:value,bubbles:true,cancelable:true,...options})
    target.dispatchEvent(event)
    return event
}

it('sets range boundaries with I and O and opens export settings with Ctrl+Enter', async () => {
    const api = await setup()
    const stage = document.querySelector<HTMLElement>('.sbe-stage')!
    stage.focus()
    key(stage, 'ArrowRight'); key(stage, 'ArrowRight'); key(stage, 'i')
    key(stage, 'ArrowRight'); key(stage, 'ArrowRight'); key(stage, 'o')
    key(stage, 'Enter', { ctrlKey: true }); await flush()
    expect(api.create).not.toHaveBeenCalled()
    expect(document.querySelector<HTMLDialogElement>('.sbe-export-dialog')!.open).toBe(true)
    saveButton().click(); await flush()
    expect(api.create).toHaveBeenCalledWith(expect.objectContaining({ rangeStart: 2, rangeEnd: 5 }))
})
it('opens an accessible shortcut guide and closes it without closing the editor or losing scroll position',async()=>{
    await setup()
    const toggle=button('단축키 안내'), help=shortcutHelp(), dialog=document.querySelector<HTMLElement>('.sb-editor')!, pane=document.querySelector<HTMLElement>('.sbe-main-pane')!
    expect(help.hidden).toBe(true);expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(toggle.getAttribute('aria-controls')).toBe(help.id)
    expect(toggle.querySelector('svg')!.getAttribute('aria-hidden')).toBe('true')
    pane.scrollTop=320;toggle.click()
    expect(help.hidden).toBe(false);expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(document.activeElement).toBe(help);expect(pane.scrollTop).toBe(0)
    expect(shortcutGroup('프레임 편집').hidden).toBe(false)
    expect(help.textContent).toContain('Ctrl+Z / ⌘+Z');expect(help.textContent).toContain('Shift+클릭')
    expect(help.textContent).toContain('Space')
    expect(help.textContent).not.toMatch(/Ctrl\+\+|시작점 지정|종료점 지정/)
    expect(key(help,'Escape').defaultPrevented).toBe(true)
    expect(help.hidden).toBe(true);expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(toggle);expect(pane.scrollTop).toBe(320)
    expect(document.querySelector('.sb-editor')).toBe(dialog)
    toggle.click();button('단축키 안내 닫기').click()
    expect(help.hidden).toBe(true);expect(document.activeElement).toBe(toggle)
    expect(key(toggle,'Escape').defaultPrevented).toBe(false)
})
it('shows only applicable shortcuts before preparation and in video trim mode',async()=>{
    const pending={...draft(),state:'preparing'}
    await setup(pending)
    button('단축키 안내').click()
    expect(shortcutGroup('프레임 편집').hidden).toBe(true)
    expect(shortcutGroup('구간 손잡이').hidden).toBe(true)
    expect(shortcutGroup('공통').hidden).toBe(false)
    expect(shortcutHelp().textContent).toContain('준비가 끝나면')
    instance!.destroy();document.body.replaceChildren()
    const trim={...draft(),options:{...draft().options,kind:'trim'}}
    await setup(trim,{id:1,title:'합성 영상',duration:1,src:'about:blank'})
    button('단축키 안내').click()
    expect(shortcutGroup('프레임 편집').hidden).toBe(true)
    expect(shortcutGroup('구간 손잡이').hidden).toBe(false)
    expect(shortcutHelp().textContent).toContain('동영상 자르기에서는')
    const handle=document.querySelector<HTMLButtonElement>('[aria-label="남길 구간 시작 손잡이"]')!
    expect(handle.title).toContain('Home / End')
    expect(handle.getAttribute('aria-keyshortcuts')).toContain('ArrowRight')
    const previous=Number(handle.getAttribute('aria-valuenow'))
    handle.focus();expect(key(handle,'ArrowRight').defaultPrevented).toBe(true)
    expect(Number(handle.getAttribute('aria-valuenow'))).toBe(previous+1)
})
it('documents existing controls and keeps undo and redo working outside the guide and input fields',async()=>{
    await setup()
    expect(button('이전 프레임').title).toContain('←')
    expect(button('다음 프레임').getAttribute('aria-keyshortcuts')).toBe('ArrowRight')
    expect(button('선택 프레임 삭제').title).toContain('Delete')
    expect(button('실행 취소').title).toContain('Ctrl+Z')
    expect(button('다시 실행').getAttribute('aria-keyshortcuts')).toContain('Control+Shift+z')
    const checkbox=document.querySelector<HTMLInputElement>('input[aria-label="3번 프레임 선택"]')!
    expect(checkbox.title).toContain('Shift+클릭')
    checkbox.click();button('선택 프레임 삭제').click()
    expect(document.body.textContent).toContain('남긴 프레임 9장')
    button('단축키 안내').click()
    key(shortcutHelp(),'z',{ctrlKey:true});key(shortcutHelp(),'Delete')
    expect(document.body.textContent).toContain('남긴 프레임 9장')
    key(shortcutHelp(),'Escape')
    const input=document.querySelector<HTMLInputElement>('.sbe-fields input[type="number"]')!
    input.focus();expect(key(input,'z',{ctrlKey:true}).defaultPrevented).toBe(false)
    expect(document.body.textContent).toContain('남긴 프레임 9장')
    const stage=document.querySelector<HTMLElement>('.sbe-stage')!
    stage.focus();expect(key(stage,'z',{ctrlKey:true}).defaultPrevented).toBe(true)
    expect(document.body.textContent).toContain('남긴 프레임 10장')
    key(stage,'Z',{ctrlKey:true,shiftKey:true})
    expect(document.body.textContent).toContain('남긴 프레임 9장')
    key(stage,'z',{metaKey:true})
    expect(document.body.textContent).toContain('남긴 프레임 10장')
})


const selectedFrameNumbers = () => [...document.querySelectorAll<HTMLInputElement>('.sbe-frame input:checked')].map(input => Number(input.closest<HTMLElement>('.sbe-frame')!.dataset.frame) + 1)
function clickFrame(number: number, modifiers: MouseEventInit = {}) {
 const row = document.querySelector<HTMLButtonElement>(`button[aria-label="${number}번 프레임 보기"]`)!
 row.dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true,detail:1,...modifiers}))
}
function framePointer(type: string, target: EventTarget, y: number, options: PointerEventInit = {}) {
 target.dispatchEvent(new PointerEvent(type,{bubbles:true,cancelable:true,pointerId:1,pointerType:'mouse',button:0,clientX:30,clientY:y,...options}))
}
function frameGeometry() {
 const grid=document.querySelector<HTMLElement>('.sbe-frames')!
 vi.spyOn(grid,'getBoundingClientRect').mockReturnValue(new DOMRect(0,100,180,176))
 Object.defineProperties(grid,{clientHeight:{value:176,configurable:true},scrollHeight:{value:440,configurable:true}})
 return grid
}
it('selects frames from row clicks with Ctrl toggles and stable Shift ranges',async()=>{
 await setup(); clickFrame(2); clickFrame(5,{ctrlKey:true});expect(selectedFrameNumbers()).toEqual([2,5])
 clickFrame(8,{shiftKey:true});expect(selectedFrameNumbers()).toEqual([5,6,7,8])
 clickFrame(6,{shiftKey:true});expect(selectedFrameNumbers()).toEqual([5,6])
 clickFrame(3,{shiftKey:true,ctrlKey:true});expect(selectedFrameNumbers()).toEqual([2,3,4,5])
 clickFrame(3,{ctrlKey:true});expect(selectedFrameNumbers()).toEqual([2,4,5])
 expect(document.querySelector('.sbe-frame-selection')?.textContent).toContain('3개 선택')
})
it('deletes selected frames from a focused checkbox and supports keyboard undo and redo',async()=>{
 const api=await setup(),checkbox=document.querySelector<HTMLInputElement>('[aria-label="3번 프레임 선택"]')!
 checkbox.click();checkbox.focus();expect(key(checkbox,'Delete').defaultPrevented).toBe(true)
 expect(document.body.textContent).toContain('남긴 프레임 9장')
 const grid=document.querySelector<HTMLElement>('.sbe-frames')!;expect(document.activeElement).toBe(grid)
 key(grid,'z',{ctrlKey:true});expect(document.body.textContent).toContain('남긴 프레임 10장')
 key(grid,'Z',{ctrlKey:true,shiftKey:true});expect(document.body.textContent).toContain('남긴 프레임 9장')
 const input=document.querySelector<HTMLInputElement>('.sbe-fields input[type="number"]')!;input.focus();expect(key(input,'Delete').defaultPrevented).toBe(false)
 saveOutput();await flush();expect(api.create.mock.calls[0][0]).toMatchObject({deleted:[2]})
})
it('selects a dragged frame range and adds ranges with Ctrl without letting the release click change it',async()=>{
 editorLayoutHarness();await setup();const grid=frameGeometry()
 const row=document.querySelector('[data-frame="1"] button')!
 framePointer('pointerdown',row,166);framePointer('pointermove',window,298);framePointer('pointerup',window,298)
 expect(selectedFrameNumbers()).toEqual([2,3,4,5])
 clickFrame(2);expect(selectedFrameNumbers()).toEqual([2,3,4,5])
 await new Promise(resolve=>setTimeout(resolve,0));clickFrame(9)
 framePointer('pointerdown',row,166,{ctrlKey:true});framePointer('pointermove',window,210);framePointer('pointerup',window,210)
 expect(selectedFrameNumbers()).toEqual([2,3,9]);expect(grid.scrollTop).toBe(0)
})
it('cancels frame dragging with Escape and restores the previous selection',async()=>{
 editorLayoutHarness();await setup();frameGeometry();clickFrame(9)
 const row=document.querySelector('[data-frame="1"] button')!
 framePointer('pointerdown',row,166);framePointer('pointermove',window,254)
 expect(selectedFrameNumbers()).toEqual([2,3,4])
 expect(key(document.querySelector('.sbe-frames')!,'Escape').defaultPrevented).toBe(true)
 expect(selectedFrameNumbers()).toEqual([9])
 framePointer('pointerup',window,254);expect(selectedFrameNumbers()).toEqual([9])
})
it('auto-scrolls a dragged frame range and keeps virtual rows bounded',async()=>{
 const layout=editorLayoutHarness();await setup({...draft(),frameCount:1000});const grid=frameGeometry()
 Object.defineProperty(grid,'scrollHeight',{value:44000,configurable:true})
 const row=document.querySelector('[data-frame="1"] button')!
 framePointer('pointerdown',row,166);framePointer('pointermove',window,273)
 await layout.flush();expect(grid.scrollTop).toBeGreaterThan(0)
 expect(grid.querySelectorAll('.sbe-frame').length).toBeLessThanOrEqual(96)
 framePointer('pointerup',window,273)
})
it('skips deleted frames in new ranges and preserves at least one retained frame',async()=>{
 await setup();document.querySelector<HTMLInputElement>('[aria-label="3번 프레임 선택"]')!.click();button('선택 프레임 삭제').click()
 clickFrame(2);clickFrame(5,{shiftKey:true});expect(selectedFrameNumbers()).toEqual([2,4,5])
 clickFrame(1);clickFrame(10,{shiftKey:true});key(document.querySelector('.sbe-frames')!,'Delete')
 expect(document.body.textContent).toContain('최소 한 프레임은 남겨야 합니다.')
 expect(document.body.textContent).toContain('남긴 프레임 9장')
})
