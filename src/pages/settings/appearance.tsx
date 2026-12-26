// The settings appearance page.
import { type ReactNode, useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { SettingsShell, SettingsHeader, SettingsRow } from '../../components/settings-shell'
import { Icon } from '@beebeeb/shared'
import { BBChip } from '@beebeeb/shared'
import { BBButton } from '@beebeeb/shared'
import { useTheme } from '../../lib/theme-context'
import { useDisplay } from '../../lib/display-context'
import { getPreference, setPreference } from '../../lib/api'
import { known, knownEpoch, readKnown, remember, sameAccount, useKnown } from '../../lib/account-known'
import { useToast } from '../../components/toast'
import type { ThemeMode } from '../../lib/theme-context'
import type { FontSize, SidebarDensity } from '../../lib/display-context'
import { getTimezoneGroups } from '../../lib/timezones'

// ─── Theme preview cards ────────────────────────────

interface ThemeCardProps {
  id: ThemeMode
  label: string
  isActive: boolean
  onClick: () => void
}

/** Mini preview of the app chrome in the given theme. */
function ThemeCard({ id, label, isActive, onClick }: ThemeCardProps) {
  // Preview palette — hardcoded to show contrast between modes
  const palette = id === 'dark' || (id === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches)
    ? { bg: '#1e1e1e', sidebar: '#282828', card: '#333', text: '#d4d4d4', textMuted: '#888', line: '#444', amber: 'oklch(0.82 0.17 84)' }
    : { bg: '#faf9f7', sidebar: '#f3f1ed', card: '#fff', text: '#2a2520', textMuted: '#8a857d', line: '#e5e1da', amber: 'oklch(0.82 0.17 84)' }

  // System card shows a split preview
  const isSystem = id === 'system'
  const lightPalette = { bg: '#faf9f7', sidebar: '#f3f1ed', card: '#fff', text: '#2a2520', textMuted: '#8a857d', line: '#e5e1da', amber: 'oklch(0.82 0.17 84)' }
  const darkPalette = { bg: '#1e1e1e', sidebar: '#282828', card: '#333', text: '#d4d4d4', textMuted: '#888', line: '#444', amber: 'oklch(0.82 0.17 84)' }

  return (
    <button
      type="button"
      onClick={onClick}
      className={`group flex flex-col items-center gap-2.5 cursor-pointer transition-all ${
        isActive ? '' : 'opacity-80 hover:opacity-100'
      }`}
    >
      {/* Preview box */}
      <div
        className={`w-[156px] h-[100px] rounded-lg border-2 overflow-hidden transition-colors ${
          isActive
            ? 'border-amber-deep shadow-2'
            : 'border-line group-hover:border-line-2'
        }`}
      >
        {isSystem ? (
          /* Split light/dark preview */
          <div className="flex h-full">
            <div className="flex-1 flex" style={{ background: lightPalette.bg }}>
              {/* Light half sidebar */}
              <div className="w-[28px] shrink-0 flex flex-col gap-[3px] p-[5px] border-r" style={{ background: lightPalette.sidebar, borderColor: lightPalette.line }}>
                <div className="h-[4px] w-full rounded-sm" style={{ background: lightPalette.amber }} />
                <div className="h-[3px] w-full rounded-sm" style={{ background: lightPalette.line }} />
                <div className="h-[3px] w-full rounded-sm" style={{ background: lightPalette.line }} />
              </div>
              {/* Light half content */}
              <div className="flex-1 p-[6px] flex flex-col gap-[4px]">
                <div className="h-[3px] w-[70%] rounded-sm" style={{ background: lightPalette.text }} />
                <div className="flex-1 rounded" style={{ background: lightPalette.card, border: `1px solid ${lightPalette.line}` }} />
              </div>
            </div>
            <div className="flex-1 flex" style={{ background: darkPalette.bg }}>
              {/* Dark half sidebar */}
              <div className="w-[28px] shrink-0 flex flex-col gap-[3px] p-[5px] border-r" style={{ background: darkPalette.sidebar, borderColor: darkPalette.line }}>
                <div className="h-[4px] w-full rounded-sm" style={{ background: darkPalette.amber }} />
                <div className="h-[3px] w-full rounded-sm" style={{ background: darkPalette.line }} />
                <div className="h-[3px] w-full rounded-sm" style={{ background: darkPalette.line }} />
              </div>
              {/* Dark half content */}
              <div className="flex-1 p-[6px] flex flex-col gap-[4px]">
                <div className="h-[3px] w-[70%] rounded-sm" style={{ background: darkPalette.text }} />
                <div className="flex-1 rounded" style={{ background: darkPalette.card, border: `1px solid ${darkPalette.line}` }} />
              </div>
            </div>
          </div>
        ) : (
          /* Single-mode preview */
          <div className="flex h-full" style={{ background: palette.bg }}>
            {/* Sidebar preview */}
            <div className="w-[36px] shrink-0 flex flex-col gap-[3px] p-[6px] border-r" style={{ background: palette.sidebar, borderColor: palette.line }}>
              <div className="h-[4px] w-full rounded-sm" style={{ background: palette.amber }} />
              <div className="h-[3px] w-full rounded-sm" style={{ background: palette.line }} />
              <div className="h-[3px] w-full rounded-sm" style={{ background: palette.line }} />
              <div className="h-[3px] w-full rounded-sm" style={{ background: palette.line }} />
            </div>
            {/* Content preview */}
            <div className="flex-1 p-[8px] flex flex-col gap-[5px]">
              <div className="h-[4px] w-[60%] rounded-sm" style={{ background: palette.text }} />
              <div className="h-[3px] w-[40%] rounded-sm" style={{ background: palette.textMuted }} />
              <div className="flex-1 rounded" style={{ background: palette.card, border: `1px solid ${palette.line}` }}>
                <div className="p-[6px] flex flex-col gap-[3px]">
                  <div className="h-[3px] w-[80%] rounded-sm" style={{ background: palette.line }} />
                  <div className="h-[3px] w-[50%] rounded-sm" style={{ background: palette.line }} />
                </div>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Label + check */}
      <div className="flex items-center gap-1.5">
        {isActive && (
          <Icon name="check" size={11} className="text-amber-deep" />
        )}
        <span className={`text-[13px] ${isActive ? 'font-semibold text-ink' : 'text-ink-2'}`}>
          {label}
        </span>
      </div>
    </button>
  )
}

// ─── Option group component ─────────────────────────

interface OptionCardProps {
  label: string
  description: string
  isActive: boolean
  onClick: () => void
  preview?: ReactNode
}

function OptionCard({ label, description, isActive, onClick, preview }: OptionCardProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex items-center gap-3 px-3.5 py-3 rounded-md border text-left transition-colors cursor-pointer ${
        isActive
          ? 'border-amber-deep bg-amber-bg'
          : 'border-line bg-paper hover:bg-paper-2'
      }`}
    >
      {preview && <div className="shrink-0">{preview}</div>}
      <div className="flex-1 min-w-0">
        <div className={`text-[13px] ${isActive ? 'font-semibold text-ink' : 'text-ink-2'}`}>
          {label}
        </div>
        <div className="text-[11px] text-ink-3 mt-0.5">{description}</div>
      </div>
      {isActive && (
        <Icon name="check" size={12} className="text-amber-deep shrink-0" />
      )}
    </button>
  )
}

// ─── Font size preview ──────────────────────────────

function FontSizePreview({ size }: { size: FontSize }) {
  const textSizes: Record<FontSize, { main: string; sub: string }> = {
    compact: { main: '11px', sub: '9px' },
    default: { main: '12px', sub: '10px' },
    comfortable: { main: '13px', sub: '11px' },
  }
  const s = textSizes[size]
  return (
    <div className="w-[32px] h-[32px] rounded bg-paper-2 border border-line flex flex-col items-start justify-center px-1.5 gap-0.5">
      <div className="rounded-sm bg-ink-3" style={{ height: s.main, width: '100%' }} />
      <div className="rounded-sm bg-ink-4" style={{ height: s.sub, width: '70%' }} />
    </div>
  )
}

// ─── Sidebar density preview ────────────────────────

function DensityPreview({ density }: { density: SidebarDensity }) {
  const gaps: Record<SidebarDensity, string> = {
    compact: '2px',
    default: '4px',
    spacious: '6px',
  }
  return (
    <div className="w-[32px] h-[32px] rounded bg-paper-2 border border-line flex flex-col items-stretch justify-center px-1.5" style={{ gap: gaps[density] }}>
      <div className="h-[3px] rounded-sm bg-ink-3" />
      <div className="h-[3px] rounded-sm bg-ink-4" />
      <div className="h-[3px] rounded-sm bg-ink-4" />
    </div>
  )
}

// ─── Main page ──────────────────────────────────────

// ─── Locale data ────────────────────────────────────

interface Language {
  name: string
  code: string
  available: boolean
}

const languages: Language[] = [
  { name: 'English', code: 'en', available: true },
  { name: 'Nederlands', code: 'nl', available: false },
  { name: 'Deutsch', code: 'de', available: false },
  { name: 'Français', code: 'fr', available: false },
  { name: 'Italiano', code: 'it', available: false },
  { name: 'Español', code: 'es', available: false },
]

// ─── Main page ──────────────────────────────────────

const themeOptions: { id: ThemeMode; label: string }[] = [
  { id: 'light', label: 'Light' },
  { id: 'dark', label: 'Dark' },
  { id: 'system', label: 'System' },
]

const fontSizeOptions: { id: FontSize; label: string; description: string }[] = [
  { id: 'compact', label: 'Compact', description: 'Smaller text, fits more on screen' },
  { id: 'default', label: 'Default', description: 'Balanced for everyday use' },
  { id: 'comfortable', label: 'Comfortable', description: 'Larger text, easier to read' },
]

const densityOptions: { id: SidebarDensity; label: string; description: string }[] = [
  { id: 'compact', label: 'Compact', description: 'Tighter spacing, more items visible' },
  { id: 'default', label: 'Default', description: 'Standard spacing' },
  { id: 'spacious', label: 'Spacious', description: 'More breathing room between items' },
]

interface LocalePreference {
  language?: string
  region?: string
  timezone?: string
  firstDay?: 'Sun' | 'Mon'
}

const LOCALE_KEY = 'locale'
const readLocale = () => getPreference<LocalePreference>('locale')

/** Made once per page load: every zone takes a date formatter of its own, and there are hundreds. */
let zoneGroups: ReturnType<typeof getTimezoneGroups> | null = null

/** One zone in the form of the list. */
function zoneLabel(tz: string): string {
  let offset = ''
  try {
    offset = new Intl.DateTimeFormat('en-GB', { timeZone: tz, timeZoneName: 'shortOffset' })
      .formatToParts(new Date())
      .find((p) => p.type === 'timeZoneName')?.value ?? ''
  } catch { /* a name this browser does not know */ }
  return `${offset} — ${tz.split('/').pop()!.replace(/_/g, ' ')}`
}

/** The zones to choose from; null until the page stands and the browser has a quiet moment. */
function useZoneGroups() {
  const [groups, setGroups] = useState(zoneGroups)
  const fill = useCallback(() => setGroups((zoneGroups ??= getTimezoneGroups())), [])
  useEffect(() => {
    if (zoneGroups) return
    if (typeof requestIdleCallback === 'function') {
      const id = requestIdleCallback(fill, { timeout: 2_000 })
      return () => cancelIdleCallback(id)
    }
    const id = setTimeout(fill, 300)
    return () => clearTimeout(id)
  }, [fill])
  return { groups, fill }
}

export function SettingsAppearance() {
  const { mode, setMode, resolved } = useTheme()
  const { fontSize, sidebarDensity, setFontSize, setSidebarDensity } = useDisplay()
  const { i18n } = useTranslation()
  const navigate = useNavigate()
  const { showToast } = useToast()

  const { value: stored } = useKnown(LOCALE_KEY, readLocale)
  /** Choices made here whose answer is still on its way. */
  const [chosen, setChosen] = useState<LocalePreference>({})
  const region = chosen.region ?? stored?.region ?? 'Europe · 24h · metric · EUR'
  const timezone = chosen.timezone ?? stored?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone
  const firstDay = chosen.firstDay ?? stored?.firstDay ?? 'Mon'
  const [reopeningTour, setReopeningTour] = useState(false)

  const { groups, fill } = useZoneGroups()
  const zoneOptions = useMemo(
    () =>
      groups?.map((group) => (
        <optgroup key={group.region} label={group.region}>
          {group.zones.map((tz) => (
            <option key={tz.value} value={tz.value}>{tz.label}</option>
          ))}
        </optgroup>
      )),
    [groups],
  )
  // A zone outside the list (Europe/Ljubljana) is shown as itself, never as the first of the list.
  const ownZone = useMemo(
    () => (groups?.some((g) => g.zones.some((z) => z.value === timezone)) ? null : zoneLabel(timezone)),
    [groups, timezone],
  )

  // One save at a time: the preference is stored as a whole, so each save starts from the one before.
  const queue = useRef<Promise<void>>(Promise.resolve())
  function saveLocale(patch: LocalePreference) {
    setChosen((c) => ({ ...c, ...patch }))
    const shown = { region, timezone, firstDay }
    const mine = sameAccount()
    queue.current = queue.current.then(async () => {
      if (!mine()) return
      const epoch = knownEpoch()
      try {
        const before = known<LocalePreference | null>(LOCALE_KEY)
        const next = { ...shown, ...(before === undefined ? await readKnown(LOCALE_KEY, readLocale) : before), ...patch }
        if (!mine()) return
        await setPreference('locale', next)
        remember(epoch, LOCALE_KEY, next)
      } catch {
        showToast({ icon: 'x', title: 'Failed to save preferences', description: 'Check your connection and try again.', danger: true })
      }
      // From here on the stored choice shows: what was not saved does not stay on screen as if it was.
      setChosen((c) => {
        const rest: LocalePreference = { ...c }
        for (const key of Object.keys(patch) as (keyof LocalePreference)[]) {
          if (rest[key] === patch[key]) delete rest[key]
        }
        return rest
      })
    })
  }

  // Task 1527 — the welcome checklist's footer says "Find this in Settings
  // anytime" but nothing reopened it. Re-fetch the existing progress first
  // so reopening doesn't wipe out steps the user already completed; only
  // `seen` flips back to false.
  const handleShowWelcomeChecklist = useCallback(async () => {
    setReopeningTour(true)
    const mine = sameAccount()
    try {
      // Do NOT swallow a failed read into `null` here (Codex review, PR
      // #74) — that made a transient GET failure look like "no preference
      // exists yet" and the write below then overwrote real completed
      // progress with []. Letting it throw aborts the write entirely.
      const existing = await getPreference<{ seen?: boolean; completed?: string[] }>('welcome_tour')
      if (!mine()) return
      await setPreference('welcome_tour', {
        seen: false,
        completed: existing?.completed ?? [],
      })
    } catch {
      // Best-effort — the drive's own mount effect re-reads this
      // preference, so a failure here just means it stays at whatever it
      // already was; navigating there is still useful. Surface it so the
      // user isn't left wondering why the board didn't reopen.
      showToast({
        icon: 'x',
        title: 'Could not reopen the checklist',
        description: 'Check your connection and try again.',
        danger: true,
      })
    } finally {
      setReopeningTour(false)
      if (mine()) navigate('/')
    }
  }, [navigate, showToast])

  return (
    <SettingsShell activeSection="appearance">
      <SettingsHeader
        title="Appearance"
        subtitle="Choose the theme, text size and language for this app."
      />

      {/* ─ Theme ─────────────────────────────────── */}
      <SettingsRow label="Theme" hint="Controls light and dark mode across the entire app">
        <div className="flex gap-5 max-w-[520px]">
          {themeOptions.map((option) => (
            <ThemeCard
              key={option.id}
              id={option.id}
              label={option.label}
              isActive={option.id === mode}
              onClick={() => setMode(option.id)}
            />
          ))}
        </div>
        {mode === 'system' && (
          <div className="mt-3 text-[11.5px] text-ink-3">
            Currently using {resolved === 'dark' ? 'dark' : 'light'} mode from your operating system
          </div>
        )}
      </SettingsRow>

      {/* ─ Font size ─────────────────────────────── */}
      <SettingsRow label="Text size" hint="Adjust text size in the main content area">
        <div className="flex flex-col gap-1.5 max-w-[520px]">
          {fontSizeOptions.map((option) => (
            <OptionCard
              key={option.id}
              label={option.label}
              description={option.description}
              isActive={option.id === fontSize}
              onClick={() => setFontSize(option.id)}
              preview={<FontSizePreview size={option.id} />}
            />
          ))}
        </div>
      </SettingsRow>

      {/* ─ Sidebar density ───────────────────────── */}
      <SettingsRow label="Sidebar spacing" hint="How much vertical space between navigation items">
        <div className="flex flex-col gap-1.5 max-w-[520px]">
          {densityOptions.map((option) => (
            <OptionCard
              key={option.id}
              label={option.label}
              description={option.description}
              isActive={option.id === sidebarDensity}
              onClick={() => setSidebarDensity(option.id)}
              preview={<DensityPreview density={option.id} />}
            />
          ))}
        </div>
      </SettingsRow>

      {/* ─ Language ──────────────────────────────── */}
      <SettingsRow label="Language" hint="More languages are on the way. Want to help translate? Get in touch.">
        <div className="grid grid-cols-2 gap-1.5 max-w-[520px]">
          {languages.map((lang) => {
            const isActive = lang.code === i18n.language
            return (
              <button
                key={lang.code}
                type="button"
                disabled={!lang.available}
                onClick={() => {
                  if (!lang.available) return
                  void i18n.changeLanguage(lang.code)
                  saveLocale({ language: lang.code })
                }}
                className={`group/lang flex items-center gap-2.5 px-3 py-2.5 rounded-md border text-left transition-all duration-200 ${
                  isActive
                    ? 'border-amber-deep bg-amber-bg cursor-default'
                    : lang.available
                      ? 'border-line bg-paper hover:bg-paper-2 cursor-pointer'
                      : 'border-line bg-paper-2 opacity-60 hover:opacity-100 hover:border-amber/40 hover:shadow-[0_0_20px_oklch(0.82_0.17_84_/_0.15)] cursor-default'
                }`}
              >
                <span className="font-mono text-[10px] text-ink-3 w-5">{lang.code}</span>
                <span className={`text-[13px] flex-1 ${isActive ? 'font-semibold' : ''}`}>{lang.name}</span>
                {isActive && (
                  <Icon name="check" size={12} className="text-amber-deep" />
                )}
                {!lang.available && (
                  <BBChip className="transition-colors duration-200 group-hover/lang:border-amber/40 group-hover/lang:text-amber-deep">Coming soon</BBChip>
                )}
              </button>
            )
          })}
        </div>
      </SettingsRow>

      {/* ─ Region format ─────────────────────────── */}
      <SettingsRow label="Region format" hint="Affects dates, numbers, currency displays">
        <select
          aria-label="Region format"
          value={region}
          onChange={(e) => saveLocale({ region: e.target.value })}
          className="border rounded-md bg-paper px-3 py-2 border-line max-w-[280px] text-sm text-ink appearance-none bg-[url('data:image/svg+xml;charset=utf-8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%2212%22%20height%3D%2212%22%20viewBox%3D%220%200%2024%2024%22%20fill%3D%22none%22%20stroke%3D%22%237d7770%22%20stroke-width%3D%222.5%22%3E%3Cpath%20d%3D%22M6%209l6%206%206-6%22%2F%3E%3C%2Fsvg%3E')] bg-no-repeat bg-[right_10px_center] pr-8 cursor-pointer"
        >
          <option value="Europe · 24h · metric · EUR">Europe · 24h · metric · EUR</option>
          <option value="Europe · 24h · metric · £">Europe · 24h · metric · GBP</option>
          <option value="Europe · 24h · metric · CHF">Europe · 24h · metric · CHF</option>
        </select>
      </SettingsRow>

      {/* ─ Timezone ──────────────────────────────── */}
      <SettingsRow label="Timezone" hint="Used for activity log and shared link expiry">
        <select
          aria-label="Timezone"
          value={timezone}
          onPointerDown={fill}
          onFocus={fill}
          onChange={(e) => saveLocale({ timezone: e.target.value })}
          className="border rounded-md bg-paper px-3 py-2 border-line max-w-[280px] text-sm text-ink appearance-none bg-[url('data:image/svg+xml;charset=utf-8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%2212%22%20height%3D%2212%22%20viewBox%3D%220%200%2024%2024%22%20fill%3D%22none%22%20stroke%3D%22%237d7770%22%20stroke-width%3D%222.5%22%3E%3Cpath%20d%3D%22M6%209l6%206%206-6%22%2F%3E%3C%2Fsvg%3E')] bg-no-repeat bg-[right_10px_center] pr-8 cursor-pointer"
        >
          {ownZone && <option value={timezone}>{ownZone}</option>}
          {zoneOptions}
        </select>
      </SettingsRow>

      {/* ─ First day of week ─────────────────────── */}
      <SettingsRow label="First day of week">
        <div className="flex gap-1.5">
          {(['Sun', 'Mon'] as const).map((day) => (
            <button
              key={day}
              type="button"
              onClick={() => saveLocale({ firstDay: day })}
              className={`px-3.5 py-1.5 text-[12.5px] rounded-sm border cursor-pointer transition-colors ${
                firstDay === day
                  ? 'bg-ink text-paper border-ink'
                  : 'bg-paper text-ink-2 border-line-2 hover:bg-paper-2'
              }`}
            >
              {day}
            </button>
          ))}
        </div>
      </SettingsRow>

      {/* ─ Welcome checklist ─────────────────────── */}
      <SettingsRow
        label="Welcome checklist"
        hint="Reopen the getting-started steps — upload, two-factor authentication, sharing, and devices."
      >
        <BBButton
          size="sm"
          onClick={handleShowWelcomeChecklist}
          disabled={reopeningTour}
        >
          {reopeningTour ? 'Opening…' : 'Show welcome checklist'}
        </BBButton>
      </SettingsRow>

      {/* ─ About ─────────────────────────────────── */}
      <SettingsRow label="About" hint="App version and operator">
        <div className="space-y-2 text-[13px] text-ink-2">
          <div className="flex items-center gap-2">
            <span className="text-ink-3">Beebeeb for web</span>
            <span className="font-mono text-[12px] text-ink-3 bg-paper-2 border border-line rounded px-1.5 py-px">
              v{__APP_VERSION__}
            </span>
          </div>
          <p className="text-[12.5px] text-ink-3 leading-relaxed">
            Operated by Initlabs B.V. (KvK 95157565), Wijchen, Netherlands.
            Made in Europe.
          </p>
        </div>
      </SettingsRow>
    </SettingsShell>
  )
}
