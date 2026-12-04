import { useRef, useState } from 'react'
import { CardTree } from '../features/cards/CardTree.tsx'
import { ConversationList } from '../features/chat/ConversationList.tsx'
import { PlanUsageLine } from '../features/code/PlanUsageLine.tsx'
import { SessionList } from '../features/code/SessionList.tsx'
import styles from './Shell.module.css'

const key = (part: string) => `promptsys.sidebar.${part}`
function read(part: string) {
  try { return localStorage.getItem(key(part)) } catch { return null }
}
function remember(part: string, value: string) {
  try { localStorage.setItem(key(part), value) } catch { /* The layout still works in memory. */ }
}

const minPercent = 20
const maxPercent = 80
const clamp = (percent: number) => Math.max(minPercent, Math.min(maxPercent, Math.round(percent)))

export function SidebarSections({ agent }: { agent: boolean }) {
  const [sessionsClosed, setSessionsClosed] = useState(() => read('sessionsClosed') === 'true')
  const [cardsClosed, setCardsClosed] = useState(() => read('cardsClosed') === 'true')
  const [percent, setPercent] = useState(() => {
    const saved = Number(read('sessionsHeight'))
    return saved >= minPercent && saved <= maxPercent ? saved : 45
  })
  const sections = useRef<HTMLDivElement>(null)
  const toggleSessions = () => {
    setSessionsClosed(!sessionsClosed)
    remember('sessionsClosed', String(!sessionsClosed))
  }
  const toggleCards = () => {
    setCardsClosed(!cardsClosed)
    remember('cardsClosed', String(!cardsClosed))
  }
  const cardTree = <CardTree collapsed={cardsClosed} onToggle={toggleCards} />
  if (!agent) return <>{cardTree}<ConversationList /></>

  const split = !sessionsClosed && !cardsClosed
  const tracks = split ? `minmax(0, ${percent}fr) 6px minmax(0, ${100 - percent}fr)`
    : `${sessionsClosed ? 'auto' : '1fr'} 1px ${cardsClosed ? 'auto' : '1fr'}`
  return (
    <>
      <div className={styles.sections} ref={sections} style={{ gridTemplateRows: tracks }}>
        <SessionList collapsed={sessionsClosed} onToggle={toggleSessions} />
        {split ? (
          <div className={styles.sectionDivider} role="separator" aria-label="Sessions and cards"
            aria-orientation="horizontal" aria-valuenow={percent} aria-valuemin={minPercent} aria-valuemax={maxPercent}
            tabIndex={0} onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
            onPointerMove={(e) => {
              if (!e.currentTarget.hasPointerCapture(e.pointerId)) return
              const bounds = sections.current?.getBoundingClientRect()
              if (bounds?.height) setPercent(clamp(100 * (e.clientY - bounds.top) / bounds.height))
            }}
            onPointerUp={() => remember('sessionsHeight', String(percent))}
            onKeyDown={(e) => {
              const next = { ArrowUp: percent - 5, ArrowDown: percent + 5, Home: minPercent, End: maxPercent }[e.key]
              if (next === undefined) return
              e.preventDefault()
              setPercent(clamp(next))
              remember('sessionsHeight', String(clamp(next)))
            }} />
        ) : <div className={styles.sectionRule} />}
        {cardTree}
      </div>
      <PlanUsageLine />
    </>
  )
}
