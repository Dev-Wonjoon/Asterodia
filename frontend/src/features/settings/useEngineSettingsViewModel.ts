import { translate } from '@renderer/shared/i18n'
import { useState, useEffect, useCallback, useRef } from 'react'
import type { EngineInstallProgress, EngineStatus, EngineUpdateStatus } from '@contracts/types'
import { getApi } from '@renderer/shared/api'
import { useToast } from '@renderer/shared/hooks/useToast'
import { mergeInstallProgress, type EngineInstallBatch } from './engineInstall'

export function useEngineSettingsViewModel() {
    const [engines, setEngines] = useState<Record<string, EngineStatus>>({})
    const [progress, setProgress] = useState<Record<string, EngineInstallProgress>>({})
    const [installing, setInstalling] = useState<string | null>(null)
    const [busy, setBusy] = useState(false)
    const [loading, setLoading] = useState(true)
    const [statusError, setStatusError] = useState<string | null>(null)
    const [batch, setBatch] = useState<EngineInstallBatch | null>(null)
    const [updates, setUpdates] = useState<Record<string, EngineUpdateStatus>>({})
    const [checking, setChecking] = useState(false)
    const [updateError, setUpdateError] = useState<string | null>(null)
    const [operation, setOperation] = useState<'install' | 'update' | 'rollback'>('install')
    const mounted = useRef(false)
    const locked = useRef(false)
    const active = useRef<{ engine: string; id: string } | null>(null)
    const statusRevision = useRef(0)
    const { showToast } = useToast()

    const refreshStatus = useCallback(async () => {
        const revision = ++statusRevision.current
        try {
            const status = await getApi().getEngineStatus()
            if (!Object.keys(status).length) throw new Error('Empty engine status')
            if (mounted.current && revision === statusRevision.current) { setEngines(status); setStatusError(null) }
        } catch {
            if (mounted.current && revision === statusRevision.current) setStatusError(translate("settings.couldNotCheckEngineStatusPleaseCheckAgain"))
        } finally {
            if (mounted.current && revision === statusRevision.current) setLoading(false)
        }
    }, [])

    useEffect(() => {
        mounted.current = true
        const unsubscribe = getApi().onEngineInstallProgress(event => {
            const request = active.current
            if (!request || event.installId !== request.id || event.engine !== request.engine) return
            setProgress(previous => ({ ...previous, [event.engine]: mergeInstallProgress(previous[event.engine], event) }))
        })
        void refreshStatus()
        return () => { mounted.current = false; statusRevision.current++; unsubscribe() }
    }, [refreshStatus])

    const checkUpdates = useCallback(async () => {
        if (!mounted.current || locked.current) return
        locked.current = true; setChecking(true); setUpdateError(null)
        try {
            const result = await getApi().checkEngineUpdates()
            if (mounted.current) setUpdates(result)
        } catch (error) {
            if (mounted.current) { setUpdates({}); setUpdateError(error instanceof Error ? error.message : translate('settings.engineUpdates.checkFailed')) }
        } finally {
            locked.current = false
            if (mounted.current) setChecking(false)
        }
    }, [])

    const installMany = useCallback(async (names: string[], mode: 'install' | 'update' | 'rollback' = 'install') => {
        if (!mounted.current || locked.current || names.length === 0) return
        locked.current = true; setBusy(true); setOperation(mode)
        const queue = [...new Set(names)]
        setBatch({ names: queue, processed: 0, succeeded: 0, failed: [] })
        setProgress(previous => Object.fromEntries(Object.entries(previous).filter(([name]) => !queue.includes(name))))
        try {
            for (const engine of queue) {
                if (!mounted.current) break
                const id = crypto.randomUUID()
                const initial: EngineInstallProgress = { installId: id, engine, phase: 'preparing', downloaded: 0, total: null }
                active.current = { engine, id }
                setInstalling(engine)
                setProgress(previous => ({ ...previous, [engine]: initial }))
                try {
                    const api = getApi()
                    const perform = mode === 'update' ? api.updateEngine : mode === 'rollback' ? api.rollbackEngine : api.installEngine
                    if (!await perform(engine, id)) throw new Error(translate("settings.pleaseTryAgain"))
                    if (!mounted.current) break
                    setProgress(previous => ({ ...previous, [engine]: { ...previous[engine], phase: 'completed', error: undefined } }))
                    setBatch(previous => previous && { ...previous, processed: previous.processed + 1, succeeded: previous.succeeded + 1 })
                    await refreshStatus()
                    if (!mounted.current) break
                    if (mode === 'update') setUpdates(previous => previous[engine] ? { ...previous, [engine]: { ...previous[engine], available: false } } : previous)
                    if (mode === 'rollback') setUpdates(previous => Object.fromEntries(Object.entries(previous).filter(([name]) => name !== engine)))
                } catch (error) {
                    if (!mounted.current) break
                    const message = translate(mode === 'install' ? "settings.couldNotInstall" : 'settings.engineUpdates.operationFailed', { engine: engine, reason: error instanceof Error ? error.message : translate("settings.couldNotProcessTheRequest") })
                    setProgress(previous => ({ ...previous, [engine]: { ...previous[engine], phase: 'failed', error: message } }))
                    setBatch(previous => previous && { ...previous, processed: previous.processed + 1, failed: [...previous.failed, engine] })
                    showToast(message, 'error')
                } finally { active.current = null }
            }
        } finally {
            locked.current = false
            if (mounted.current) { setInstalling(null); setBusy(false) }
        }
    }, [refreshStatus, showToast])

    const missing = Object.entries(engines).filter(([, status]) => !status.installed).map(([name]) => name)
    return {
        engines, progress, installing, busy, loading, statusError, refreshStatus, batch,
        updates, checking, updateError, operation, checkUpdates,
        update: (name: string) => installMany([name], 'update'),
        updateAll: () => installMany(Object.entries(updates).filter(([name, status]) => status.available && engines[name]?.installed).map(([name]) => name), 'update'),
        rollback: (name: string) => installMany([name], 'rollback'),
        allInstalled: !loading && statusError === null && Object.keys(engines).length > 0 && missing.length === 0,
        install: (name: string) => installMany([name]),
        installAll: () => installMany(missing),
        retryFailed: () => installMany(batch?.failed ?? [], operation),
    }
}
