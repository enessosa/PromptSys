import type { ChangeEvent } from 'react'
import type { EffortLevel, GitInfo, ModelOption, PermissionMode } from '../../api/types.ts'
import { chooseModel, CONTEXT_SEGMENTS, contextBar, EFFORT_LABEL, effortsFor, folderName, formatTokens, MODE_HINT, MODE_LABEL, modelChoices, PERMISSION_MODES, type ModelChoice, type SessionState } from './model.ts'
import styles from './code.module.css'

type Props = {
  projectPath: string
  state: SessionState
  git: GitInfo | undefined
  /** The models the user's Claude Code offers. */
  models: ModelOption[]
  onMode: (mode: PermissionMode) => void
  /** Model and effort for the next turns. */
  onChoice: (choice: ModelChoice) => void
  /** While the agent works the line shows how to interrupt it. */
  busy?: boolean
}

/**
 * Like Claude Code's status line: model, folder, git branch, context usage, then model, effort and permission mode
 * (changeable). Plan limits are account-wide and shown in the session list.
 */
export function StatusLine({ projectPath, state, git, models, onMode, onChoice, busy = false }: Props) {
  const mode = state.permissionMode
  const context = state.context
  const tk = state.tokens
  const tokensTotal = tk.input + tk.output + tk.cacheRead + tk.cacheCreation
  return (
    <div className={styles.statusLine} role="group" aria-label="Session status">
      {state.model && <span title="Model">{state.model}</span>}
      <span className={styles.pathText} title={projectPath}>{folderName(projectPath)}</span>
      {git?.isGitRepo && git.branch && (
        <span title={git.dirty ? 'Uncommitted changes' : 'Clean'}>
          {git.branch}
          {git.dirty ? '*' : ''}
        </span>
      )}
      {context ? <ContextItem context={context} /> : <span title="Context window usage appears after the first turn">Context –</span>}
      {tokensTotal > 0 && (
        <span title={`In ${tk.input.toLocaleString()} · Out ${tk.output.toLocaleString()} · Cache read ${tk.cacheRead.toLocaleString()} · Cache write ${tk.cacheCreation.toLocaleString()}`}>Tokens {formatTokens(tokensTotal)}</span>
      )}
      <span className={styles.spacer} />
      {busy && <span className={styles.escHint}>Esc to interrupt</span>}
      <ModelSelects models={models} choice={state.choice} running={state.model} onChoice={onChoice} />
      <label className={styles.modeSelect} data-active={mode !== 'default' || undefined} title={`${MODE_HINT[mode]} (Shift+Tab cycles)`}>
        <span className={styles.srOnly}>Permission mode</span>
        <select aria-label="Permission mode" value={mode} onChange={(e: ChangeEvent<HTMLSelectElement>) => onMode(e.target.value as PermissionMode)}>
          {PERMISSION_MODES.map((m) => (
            <option key={m} value={m}>
              {MODE_LABEL[m]}
            </option>
          ))}
        </select>
      </label>
    </div>
  )
}

function ModelSelects({ models, choice, running, onChoice }: { models: ModelOption[]; choice: ModelChoice; running: string | null; onChoice: (choice: ModelChoice) => void }) {
  const options = modelChoices(models, choice.model)
  const efforts = effortsFor(options, choice.model)
  const chosen = options.find((m) => m.value === choice.model)
  const modelTitle = [chosen?.description || (chosen ? '' : "Claude Code's default model"), running ? `Last turn: ${running}` : '', 'Applies from the next message']
    .filter(Boolean)
    .join(' · ')
  return (
    <>
      <label className={styles.modeSelect} data-active={choice.model !== null || undefined} title={modelTitle}>
        <span className={styles.srOnly}>Model</span>
        <select aria-label="Model" value={choice.model ?? ''} onChange={(e: ChangeEvent<HTMLSelectElement>) => onChoice(chooseModel(options, choice, e.target.value || null))}>
          <option value="">Default model</option>
          {options.map((m) => (
            <option key={m.value} value={m.value}>
              {m.displayName}
            </option>
          ))}
        </select>
      </label>
      {efforts.length > 0 && (
        <label className={styles.modeSelect} data-active={choice.effort !== null || undefined} title="How much Claude thinks before it answers · Applies from the next message">
          <span className={styles.srOnly}>Effort</span>
          <select
            aria-label="Effort"
            value={choice.effort ?? ''}
            onChange={(e: ChangeEvent<HTMLSelectElement>) => onChoice({ ...choice, effort: (e.target.value || null) as EffortLevel | null })}
          >
            <option value="">Default effort</option>
            {efforts.map((level) => (
              <option key={level} value={level}>
                {EFFORT_LABEL[level]}
              </option>
            ))}
          </select>
        </label>
      )}
    </>
  )
}

function ContextItem({ context }: { context: NonNullable<SessionState['context']> }) {
  const { filled, level } = contextBar(context.percentage)
  return (
    <span title={`${context.totalTokens.toLocaleString()} of ${context.maxTokens.toLocaleString()} tokens`}>
      Context
      <span className={styles.ctxBar} data-level={level} data-testid="context-bar" aria-hidden="true">
        {Array.from({ length: CONTEXT_SEGMENTS }, (_, i) => (
          <i key={i} data-on={i < filled || undefined} />
        ))}
      </span>
      {Math.round(context.percentage)}%
    </span>
  )
}

