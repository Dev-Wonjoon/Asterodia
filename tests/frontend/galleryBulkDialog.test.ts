// @vitest-environment happy-dom
import { act, createElement as h } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { GalleryBulkDialog } from '@renderer/features/gallery/GalleryBulkDialog'
import { cleanupReact, clickButton, mount } from './reactHarness'
afterEach(cleanupReact)
it('traps keyboard focus, restores the background and deduplicates entered tags',async()=>{
    const background=document.createElement('div');background.id='root';document.body.append(background)
    const apply=vi.fn(),close=vi.fn(), stop=await mount(h(GalleryBulkDialog,{count:2,remove:false,onApply:apply,onClose:close}))
    expect(background.inert).toBe(true)
    const input=document.querySelector('textarea')!, cancel=[...document.querySelectorAll('button')].find(item=>item.textContent==='취소')!
    expect(document.activeElement).toBe(input)
    await act(async()=>input.dispatchEvent(new KeyboardEvent('keydown',{key:'Tab',shiftKey:true,bubbles:true,cancelable:true})))
    expect(document.activeElement).toBe(cancel)
    await act(async()=>cancel.dispatchEvent(new KeyboardEvent('keydown',{key:'Tab',bubbles:true,cancelable:true})))
    expect(document.activeElement).toBe(input)
    await act(async()=>{Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(input,'a, a\n b');input.dispatchEvent(new Event('input',{bubbles:true}))})
    await clickButton('적용');expect(apply).toHaveBeenCalledWith(['a','b'])
    await act(async()=>document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})));expect(close).toHaveBeenCalledOnce()
    await stop();expect(background.inert).toBe(false);background.remove()
})

it.each([false, true])('applies entered tags with Ctrl+Enter just like the button (remove=%s)', async remove => {
    const apply = vi.fn()
    await mount(h(GalleryBulkDialog, { count: 2, remove, onApply: apply, onClose: vi.fn() }))
    const input = document.querySelector('textarea')!
    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, '여행, 여행\n 풍경')
        input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const enter = new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true })
    await act(async () => input.dispatchEvent(enter))
    expect(enter.defaultPrevented).toBe(true)
    expect(apply).toHaveBeenCalledExactlyOnceWith(['여행', '풍경'])
    await clickButton('적용')
    expect(apply.mock.calls).toEqual([[['여행', '풍경']], [['여행', '풍경']]])
})

it('keeps Enter for newlines and does not submit empty input, IME composition or repeated keys', async () => {
    const apply = vi.fn()
    await mount(h(GalleryBulkDialog, { count: 1, remove: false, onApply: apply, onClose: vi.fn() }))
    const input = document.querySelector('textarea')!
    await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true })))
    expect(apply).not.toHaveBeenCalled()
    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, '여행')
        input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const newline = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    await act(async () => {
        input.dispatchEvent(newline)
        for (const options of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }]) {
            input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true, ...options }))
        }
    })
    expect(newline.defaultPrevented).toBe(false)
    expect(apply).not.toHaveBeenCalled()
})
