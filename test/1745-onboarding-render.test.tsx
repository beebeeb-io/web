import { beforeAll, describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router-dom'
import { OnboardingRenderer } from '../src/components/onboarding/renderer'
import { parseOnboardingDocument } from '../src/lib/onboarding/parse'
import { coreCeremonyPorts, type OnboardingPorts } from '../src/lib/onboarding/ports'
import { fixtureFiles, fixtureJson } from './helpers/onboarding-fixtures'
import { ensureWasm } from '../src/lib/format'

// The rendered trial/allowance sentences carry core's SI sizes; until the
// wasm module is in memory the fallback prints raw bytes. The import starts
// it, but a loaded runner can reach the first assertion first — wait for it.
beforeAll(async () => {
  await ensureWasm()
})

/**
 * Task 1745 — every vendored fixture renders without crashing, and the FIRST
 * screen the planner picks is the one we expect. Server-side render: this repo
 * has no jsdom (see test/1517-trial-cta-decision.test.ts), so effects do not
 * run; that is fine for "does the tree draw" and the screen marker. The
 * interactive paths (ceremony, typing) are covered by the Playwright spec.
 */

const ports: OnboardingPorts = {
  actions: {
    emailStart: async () => {},
    emailVerify: async () => ({ ticket: 't' }),
    registerStart: async () => new Uint8Array(),
    registerFinish: async () => ({ userId: 'u' }),
    verifyEmail: async () => {},
    startTrial: async () => {},
    acceptTerms: async () => {},
    refresh: async () => {},
  },
  ceremony: coreCeremonyPorts,
  fetchBreachBody: async () => null,
  onAccountCreated: async () => {},
}

function html(name: string, initialCompleted?: string[], mutate?: (d: Record<string, any>) => void, withPorts: OnboardingPorts = ports): string {
  const raw = fixtureJson(name)
  mutate?.(raw)
  const r = parseOnboardingDocument(raw)
  if (!r.ok) throw new Error('fixture did not parse')
  return renderToStaticMarkup(
    createElement(MemoryRouter, null, createElement(OnboardingRenderer, { doc: r.doc, ports: withPorts, initialCompleted })),
  )
}

function screenOf(markup: string): string | null {
  const m = markup.match(/data-testid="onboarding-screen" data-screen="([^"]+)"/)
  return m ? m[1] : null
}

/** What the first screen of each fixture must be. */
const EXPECTED: Record<string, string> = {
  'account.active.web.json': 'account:active',
  'account.allowance.desktop.json': 'account:allowance',
  'account.allowance.ios.json': 'account:allowance',
  'account.allowance.web.json': 'account:allowance',
  'account.frozen.desktop.json': 'account:frozen',
  'account.lapsed.ios.json': 'account:lapsed',
  'account.legacy_free.web.json': 'account:legacy_free',
  'account.needs_plan.ios.json': 'step:verify_email',
  'account.needs_plan.ios.storekit.json': 'step:verify_email',
  // Task 1814: the optional `redeem_coupon` step is unknown to this renderer and skipped (rule 4).
  'account.needs_plan.web.coupon.json': 'account:needs_plan', // 1822: a known step without a screen (choose_plan) no longer draws the "Continue on the web" card; the account view carries its "See plans" action
  'account.past_due.web.json': 'account:past_due',
  'account.read_only.web.json': 'account:read_only',
  'account.trial_cancelling.web.json': 'account:trial_cancelling',
  'account.trial_ended.ios.json': 'account:trial_ended',
  'account.trialing.desktop.json': 'account:trialing',
  'account.trialing_no_card.desktop.json': 'account:trialing_no_card',
  'client.update_required.ios.json': 'update_required',
  'forward_compat.unknown_step.ios.json': 'step:enter_email',
  // The server fixtures now allow native signup on iOS and desktop (master-key-naming contract).
  'pre_account.desktop.json': 'step:enter_email',
  'pre_account.ios.json': 'step:enter_email',
  'pre_account.web.json': 'step:enter_email',
}

describe('every fixture renders', () => {
  const files = fixtureFiles()
  test('the expectation table covers exactly the 21 vendored fixtures', () => {
    expect(files.length).toBe(21)
    expect(Object.keys(EXPECTED).sort()).toEqual(files)
  })

  for (const f of files) {
    test(`${f} draws the ${EXPECTED[f]} screen`, () => {
      const markup = html(f)
      expect(markup.length).toBeGreaterThan(200)
      expect(screenOf(markup)).toBe(EXPECTED[f])
    })
  }
})

describe('what the screens say (fixtures B to E, spec 5.4)', () => {
  test('iOS allowance and trial_ended draw no purchase affordance at all (0 links to billing, 0 trial buttons)', () => {
    for (const f of ['account.allowance.ios.json', 'account.trial_ended.ios.json']) {
      const m = html(f)
      expect(m).not.toContain('/billing')
      expect(m).not.toContain('start-trial')
      expect(m).not.toContain('step-start_trial')
      expect(m).not.toContain('step-choose_plan')
    }
  })

  test('a misbehaving document cannot buy its way onto a no-purchase surface: surface none + injected choose_plan/start_trial/offers draw nothing', () => {
    const m = html('account.allowance.ios.json', undefined, (d) => {
      d.steps.push(
        { id: 'choose_plan', status: 'todo', required: false, ui: 'action' },
        { id: 'subscribe', status: 'todo', required: false, ui: 'action' },
        { id: 'billing_profile', status: 'todo', required: false, ui: 'action' },
        { id: 'start_trial', status: 'todo', required: false, ui: 'action', params: { length_days: 14, cap_bytes: 1, no_card: true } },
      )
      d.offers = { trial: { available: true, unavailable_reason: null, length_days: 14, cap_bytes: 10000000000, start_endpoint: '/api/v1/billing/trial/start' } }
      d.purchase.cta_allowed = true // surface is still `none`
    })
    expect(screenOf(m)).toBe('account:allowance')
    for (const marker of ['/billing', '/settings/billing', 'start-trial', 'step-start_trial', 'step-choose_plan', 'step-subscribe', 'step-billing_profile']) {
      expect(m).not.toContain(marker)
    }
  })

  test('web allowance draws the plans link and the trial card (the offer is available)', () => {
    const m = html('account.allowance.web.json')
    expect(m).toContain('data-testid="step-choose_plan"')
    expect(m).toContain('data-testid="step-start_trial"')
    expect(m).toContain('data-testid="start-trial"')
    expect(m).toContain('Start 14-day trial, no card')
  })

  test('trialing_no_card draws the server-supplied over-allowance sentence verbatim and the usage line', () => {
    const m = html('account.trialing_no_card.desktop.json')
    expect(m).toContain('Your trial ends on 18 Oct. Files above 2 GB become read-only')
    expect(m).toContain('data-testid="usage-over-allowance"')
  })

  test('trial_ended draws the server sentence and the plans-managed-on-web note', () => {
    const m = html('account.trial_ended.ios.json')
    expect(m).toContain('Your trial ended. Files above 2 GB are read-only')
    expect(m).toContain('Plans are managed from your account on the web.')
  })

  test('update_required draws a blocking screen with a single action and no form', () => {
    const m = html('client.update_required.ios.json')
    expect(m).toContain('data-testid="update-required-action"')
    expect(m).not.toContain('data-testid="onboarding-email"')
  })

  test('unknown required step: after the first two steps the fallback screen names the step id', () => {
    const m = html('forward_compat.unknown_step.ios.json', ['enter_email', 'verify_email_code'])
    expect(screenOf(m)).toBe('fallback')
    expect(m).toContain('confirm_phone_number')
    expect(m).toContain('href="https://app.beebeeb.io/signup"')
  })

  test('the pre-account first screen carries the server region line, not a hard-coded one', () => {
    expect(html('pre_account.web.json')).toContain('Stored in the EU.')
  })

  test('no emoji anywhere in any fixture screen (brand rule)', () => {
    const emoji = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u
    for (const f of fixtureFiles()) expect(html(f)).not.toMatch(emoji)
  })
})

describe('round 2 (Codex P2 + nits on web#134)', () => {
  test('authenticated update_required keeps Sign out (contract rule 7): present with a signOut port, absent without one', () => {
    const toUpdateRequired = (d: Record<string, any>) => {
      d.client = { ...d.client, status: 'update_required', min_version: '9.9.9' }
    }
    const withSignOut = html('account.active.web.json', undefined, toUpdateRequired, { ...ports, signOut: async () => {} })
    expect(screenOf(withSignOut)).toBe('update_required')
    expect(withSignOut).toContain('data-testid="update-required-sign-out"')
    expect(withSignOut).toContain('data-testid="update-required-action"')
    const without = html('account.active.web.json', undefined, toUpdateRequired)
    expect(screenOf(without)).toBe('update_required')
    expect(without).not.toContain('update-required-sign-out')
  })

  test('a pre-account update_required (no session) offers no Sign out even if a port were passed', () => {
    const pre = html('pre_account.web.json', undefined, (d) => {
      d.client = { ...d.client, status: 'update_required', min_version: '9.9.9' }
    }, { ...ports, signOut: async () => {} })
    expect(screenOf(pre)).toBe('update_required')
    expect(pre).not.toContain('update-required-sign-out')
  })

  test('trialing_no_card no longer contradicts itself: states the trial cap and that the allowance applies after the trial', () => {
    const m = html('account.trialing_no_card.desktop.json')
    expect(m).toContain('The trial allows up to 10 GB. After it ends, the 2 GB allowance applies.')
    expect(m).not.toContain('allowance is exceeded')
  })

  test('capability check marks use the one brand accent: 0 green classes on any account screen', () => {
    for (const f of fixtureFiles().filter((n) => n.startsWith('account.'))) {
      const m = html(f)
      expect(m, f).not.toMatch(/text-green|bg-green/)
    }
    expect(html('account.active.web.json')).toContain('text-amber-deep')
  })
})

describe('task 1822: account-stage accept_terms and steps this build cannot draw', () => {
  const advisoryTerms = (d: Record<string, any>) => {
    d.steps.unshift({ id: 'accept_terms', status: 'todo', required: false, ui: 'action', params: { version: '2026-10-01' } })
  }

  test('an advisory accept_terms is a real Accept card on the account view, not a blocked step', () => {
    const m = html('account.allowance.web.json', undefined, advisoryTerms)
    expect(screenOf(m)).toBe('account:allowance')
    expect(m).toContain('data-testid="step-accept_terms"')
    expect(m).toContain('data-testid="accept-terms-accept"')
    expect(m).toContain('2026-10-01')
    expect(m).toContain('https://beebeeb.io/terms')
    expect(m).not.toContain('Continue on the web')
    expect(m).not.toContain('We cannot do this step here yet')
  })

  test('a REQUIRED blocking accept_terms is drawn as its own step screen with the Accept button', () => {
    const m = html('account.allowance.web.json', undefined, (d) => {
      advisoryTerms(d)
      d.steps[0].required = true
      d.blocking = true
    })
    expect(screenOf(m)).toBe('step:accept_terms')
    expect(m).toContain('data-testid="accept-terms-accept"')
    expect(m).not.toContain('Continue on the web')
  })

  test('an unknown required account step never strands the account: status view + an honest note, never "Continue on the web"', () => {
    const m = html('account.allowance.web.json', undefined, (d) => {
      d.blocking = true
      d.steps.unshift({ id: 'verify_identity', status: 'todo', required: true, ui: 'action' })
    })
    expect(screenOf(m)).toBe('account:allowance')
    expect(m).toContain('data-testid="unsupported-steps-note"')
    expect(m).toContain('verify_identity')
    expect(m).not.toContain('Continue on the web')
    expect(m).not.toContain('We cannot do this step here yet')
  })
})
