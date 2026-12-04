import type { Provider } from '../../api/types.ts'
import { useAgentModels } from './hooks.ts'
import styles from './code.module.css'

type Props = { provider: Provider; value: string | null; onChange: (model: string | null) => void; disabled?: boolean }

export function ModelSelect({ provider, value, onChange, disabled }: Props) {
  const models = useAgentModels(provider).data ?? []
  // Claude's default alias and the empty selection both mean to follow the agent's default.
  const options = models.filter((m) => m.id && !(provider === 'claude' && m.id === 'default'))
  return (
    <select aria-label="Model" className={styles.modelSelect} title="Model for the next turn" disabled={disabled}
      value={value ?? ''} onChange={(e) => onChange(e.target.value || null)}>
      <option value="">Default</option>
      {value && !options.some((m) => m.id === value) && <option value={value} disabled>{value}</option>}
      {options.map((m) => <option key={m.id} value={m.id} title={m.description}>{m.label}</option>)}
    </select>
  )
}
