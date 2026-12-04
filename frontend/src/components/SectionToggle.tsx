import { ChevronDownIcon, ChevronRightIcon } from '@primer/octicons-react'
import styles from '../features/cards/cards.module.css'

export type SectionProps = { collapsed?: boolean; onToggle?: () => void }

export function SectionToggle({ label, collapsed, onToggle }: SectionProps & { label: string }) {
  if (!onToggle) return <span>{label}</span>
  const Chevron = collapsed ? ChevronRightIcon : ChevronDownIcon
  return (
    <button type="button" className={styles.sectionToggle} aria-expanded={!collapsed}
      aria-label={`${collapsed ? 'Expand' : 'Collapse'} ${label.toLowerCase()}`} onClick={onToggle}>
      <Chevron size={12} />{label}
    </button>
  )
}
