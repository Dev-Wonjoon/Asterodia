import { translateMessage, translate, useLanguage } from '@renderer/shared/i18n'
import { SettingSection } from '@renderer/shared/components/ui/SettingSection'
import { useEngineSettingsViewModel } from '@renderer/features/settings/useEngineSettingsViewModel'
import { SettingRow } from '@renderer/shared/components/ui/SettingRow'
import { EngineInstallActions, EngineInstallProgress } from './components/EngineInstallProgress'
import { useLeaveGuard } from '@renderer/shared/hooks/useLeaveGuard'
import { Button } from '@renderer/shared/components/ui/Button'

const ENGINE_LABELS: Record<string, string> = {
    'yt-dlp': 'yt-dlp',
    'gallery-dl': 'gallery-dl',
    ffmpeg: 'FFmpeg',
    get ffprobe() { return translate("settings.ffprobeMediaInformationInspection") },
    get imagemagick() { return translate("settings.imagemagickImageInspectionAndPreviews") }
}

export const EngineSettings = (): React.JSX.Element => {
    useLanguage()
    const installer = useEngineSettingsViewModel()
    const { engines, progress, busy, loading, statusError, refreshStatus, updates, checking, updateError } = installer
    useLeaveGuard(false, busy || checking)

    if (loading) {
        return (
            <div className="flex items-center justify-center h-32 text-[var(--text-muted)] text-sm">{translate("settings.checkingEngineStatus")}</div>
        )
    }

    return (
        <SettingSection title={translate("settings.engineManagement")} description={translate("settings.manageExternalToolsUsedForDownloads")}>
            {statusError && <div role="alert" className="px-4 py-3 text-sm text-red-500">{translateMessage(statusError)} <button type="button" onClick={() => void refreshStatus()}>{translate("download.checkAgain")}</button></div>}
            <EngineInstallActions installer={installer} />
            <div className="space-y-2 px-4 py-3">
                <p className="text-xs text-[var(--text-muted)]">{translate('settings.engineUpdates.help')}</p>
                <div className="flex flex-wrap gap-2">
                    <Button size="md" disabled={busy || checking} onClick={() => void installer.checkUpdates()}>{translate(checking ? 'settings.engineUpdates.checking' : 'settings.engineUpdates.check')}</Button>
                    <Button size="md" disabled={busy || checking || !Object.entries(updates).some(([name, update]) => update.available && engines[name]?.installed)} onClick={() => void installer.updateAll()}>{translate('settings.engineUpdates.updateAll')}</Button>
                </div>
                {updateError && <p role="alert" className="text-xs text-red-500">{translateMessage(updateError)}</p>}
            </div>
            {Object.entries(engines).map(([name, status]) => (
                <div key={name}>
                    <SettingRow
                        label={ENGINE_LABELS[name] || name}
                        value={status.installed ? status.version || translate("settings.versionUnavailable") : translate("settings.notInstalled")}
                        status={status.installed ? 'success' : 'error'}
                        action={<div className="flex flex-wrap gap-2">
                            {updates[name]?.available && status.installed && <Button disabled={busy || checking} onClick={() => void installer.update(name)}>{translate('settings.engineUpdates.update')}</Button>}
                            {status.canRollback && <Button disabled={busy || checking} onClick={() => void installer.rollback(name)}>{translate('settings.engineUpdates.rollback')}</Button>}
                        </div>}
                    />
                    {updates[name] && <p role={updates[name].error ? 'alert' : 'status'} className="px-4 pb-2 text-xs text-[var(--text-muted)]">
                        {updates[name].error ? translateMessage(updates[name].error!) : translate(updates[name].available ? 'settings.engineUpdates.latest' : 'settings.engineUpdates.current', { version: updates[name].latestVersion })}
                    </p>}
                    <EngineInstallProgress name={name} progress={progress[name]} />
                </div>
            ))}
        </SettingSection>
    )
}
