import { Dialog } from '@primer/react'
import type { PlanUsage, PlanWindow } from '../../api/types.ts'
import { useSessionUsage } from './hooks.ts'
import { totalTokens } from './model.ts'
import styles from './code.module.css'

function WindowDetails({ window }: { window?: PlanWindow }) {
  if (!window) return <>Unavailable</>
  return <>{Math.round(window.utilization)}% used{window.resetsAt && <> · Resets <time dateTime={window.resetsAt}>{new Date(window.resetsAt).toLocaleString()}</time></>}</>
}

function SessionDetails({ id }: { id: number }) {
  const { data, isError } = useSessionUsage(id)
  if (!data) return <p>{isError ? 'Session usage could not be loaded.' : 'Loading session usage…'}</p>
  const { tokens, context } = data
  return (
    <>
      <h3>Session usage · {data.title}</h3>
      <dl className={styles.usageDetails}>
        <dt>Total tokens</dt><dd>{totalTokens(tokens).toLocaleString()}</dd>
        <dt>Input tokens</dt><dd>{tokens.input.toLocaleString()}</dd>
        <dt>Cache read / write</dt><dd>{tokens.cacheRead.toLocaleString()} / {tokens.cacheCreation.toLocaleString()}</dd>
        <dt>Output tokens</dt><dd>{tokens.output.toLocaleString()}</dd>
        {tokens.reasoningOutput != null && <><dt>Reasoning output</dt><dd>{tokens.reasoningOutput.toLocaleString()}</dd></>}
        <dt>Context window</dt><dd>{context ? `${context.totalTokens.toLocaleString()} / ${context.maxTokens.toLocaleString()} (${Math.round(context.percentage)}%)` : 'Unavailable'}</dd>
      </dl>
    </>
  )
}

export function CodexUsageDialog({ plan, sessionId, onClose }: { plan?: PlanUsage | null; sessionId?: number; onClose: () => void }) {
  const credits = plan?.credits
  return (
    <Dialog title="Codex usage" width="small" onClose={onClose}>
      <dl className={styles.usageDetails}>
        <dt>Plan</dt><dd>{plan?.subscriptionType ?? 'Unavailable'}</dd>
        <dt>5-hour window</dt><dd><WindowDetails window={plan?.fiveHour} /></dd>
        <dt>7-day window</dt><dd><WindowDetails window={plan?.sevenDay} /></dd>
        {credits && <><dt>Credits</dt><dd>{credits.unlimited ? 'Unlimited' : credits.hasCredits ? 'Available' : 'None'}</dd>
          {credits.balance != null && <><dt>Credit balance</dt><dd>{credits.balance}</dd></>}</>}
        {plan && <><dt>Updated</dt><dd>{new Date(plan.observedAt).toLocaleString()}</dd></>}
      </dl>
      {sessionId != null && <SessionDetails id={sessionId} />}
    </Dialog>
  )
}
