import { useEffect, useState } from 'react'
import { ChevronRightIcon } from '@primer/octicons-react'
import type { PlanUsage, PlanWindow } from '../../api/types.ts'
import { CodexUsageDialog } from './CodexUsageDialog.tsx'
import { selectActiveTab, useWorkspace } from '../../state/workspace.ts'
import { useCodeSessions, usePlanUsage } from './hooks.ts'
import { resetIn } from './model.ts'
import styles from './code.module.css'

const pct = (w: PlanWindow) => `${Math.round(w.utilization)}%`
const row = (label: string, w?: PlanWindow) => (w ? `${label}: ${pct(w)} used${w.resetsAt ? `, resets ${new Date(w.resetsAt).toLocaleString()}` : ''}` : null)

function title(plan: PlanUsage): string {
  return [plan.subscriptionType ? `Plan: ${plan.subscriptionType}` : null, row('5-hour window', plan.fiveHour), row('7-day window', plan.sevenDay), `As of ${new Date(plan.observedAt).toLocaleString()} (updated after each turn)`]
    .filter(Boolean)
    .join('\n')
}

/** The current time, updated every 30 seconds (for the countdowns). */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(timer)
  }, [])
  return now
}

/** One window as its own line: label, a small bar, the percentage and the time until it resets. */
function Window({ label, w, now }: { label: string; w: PlanWindow; now: number }) {
  const left = resetIn(w.resetsAt, now)
  const used = Math.max(0, Math.min(100, w.utilization))
  return (
    <span className={styles.planRow}>
      <span className={styles.planLabel}>{label}</span>
      <span className={styles.planBar} aria-hidden="true">
        <i style={{ width: `${used}%` }} data-level={used >= 85 ? 'high' : used >= 60 ? 'warn' : 'ok'} />
      </span>
      <span className={styles.planPct}>{pct(w)}</span>
      {left && <span className={styles.planReset} title="Time until this window resets">{left === 'now' ? 'reset' : `↻ ${left}`}</span>}
    </span>
  )
}

const shown = (plan: PlanUsage | null | undefined): plan is PlanUsage => Boolean(plan && (plan.fiveHour || plan.sevenDay))

function Limits({ plan, heading, testId, now, onOpen }: { plan?: PlanUsage | null; heading: string; testId: string; now: number; onOpen?: () => void }) {
  const Tag = onOpen ? 'button' : 'div'
  return (
    <Tag onClick={onOpen} aria-label={onOpen ? heading : undefined} aria-haspopup={onOpen ? 'dialog' : undefined} className={styles.planUsage} data-testid={testId} title={plan ? title(plan) : undefined}>
      <span className={styles.planTitle}>{heading}{onOpen && <ChevronRightIcon size={12} />}</span>
      {plan?.fiveHour && <Window label="5h" w={plan.fiveHour} now={now} />}
      {plan?.sevenDay && <Window label="7d" w={plan.sevenDay} now={now} />}
    </Tag>
  )
}

/**
 * Account-wide plan limits, once for all sessions (they would contradict each other per session), one block per agent.
 * An open Codex session can show its token counts even when the account has no limit report.
 */
export function PlanUsageLine() {
  const tab = useWorkspace(selectActiveTab)
  const sessions = useCodeSessions().data
  const activeCodexId = tab?.type === 'code' ? sessions?.find((s) => s.id === tab.refId && s.provider === 'codex')?.id : undefined
  const [open, setOpen] = useState(false)
  const claude = usePlanUsage('claude').data
  const { data: codex, refetch } = usePlanUsage('codex')
  const now = useNow()
  const showCodex = Boolean(codex || activeCodexId)
  const both = shown(claude) && showCodex
  return (
    <>
      {shown(claude) && <Limits plan={claude} heading={both ? 'Claude limits' : 'Plan limits'} testId="plan-usage" now={now} />}
      {showCodex && <Limits plan={codex} heading="Codex limits" testId="plan-usage-codex" now={now} onOpen={() => { setOpen(true); void refetch() }} />}
      {showCodex && open && <CodexUsageDialog plan={codex} sessionId={activeCodexId ?? codex?.sessionId} onClose={() => setOpen(false)} />}
    </>
  )
}
