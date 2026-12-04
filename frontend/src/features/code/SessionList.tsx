import { useState } from 'react'
import { IconButton } from '@primer/react'
import { PencilIcon, PlusIcon, SyncIcon, TrashIcon } from '@primer/octicons-react'
import type { CodeSession } from '../../api/types.ts'
import { ConfirmDialog } from '../../components/ConfirmDialog.tsx'
import { PromptDialog } from '../../components/PromptDialog.tsx'
import { makeTab, selectActiveTab, useWorkspace } from '../../state/workspace.ts'
import cards from '../cards/cards.module.css'
import chat from '../chat/chat.module.css'
import { useCodeSessions, useCodeStatus, useDeleteSession, useRenameSession, useResetSession } from './hooks.ts'
import { NewSessionDialog } from './NewSessionDialog.tsx'
import { SectionToggle, type SectionProps } from '../../components/SectionToggle.tsx'
import { STATUS_LABEL } from './model.ts'
import styles from './code.module.css'

/** Sidebar section of the Agent mode. */
export function SessionList({ collapsed, onToggle }: SectionProps) {
  const { data, isError, error } = useCodeSessions()
  const list = data ?? []
  const status = useCodeStatus()
  const openTab = useWorkspace((s) => s.openTab)
  const closeTab = useWorkspace((s) => s.closeTab)
  const activeId = useWorkspace((s) => selectActiveTab(s)?.id)
  const rename = useRenameSession()
  const remove = useDeleteSession()
  const reset = useResetSession()
  const [resetting, setResetting] = useState<CodeSession | null>(null)
  const [creating, setCreating] = useState(false)
  const [renaming, setRenaming] = useState<CodeSession | null>(null)
  const [deleting, setDeleting] = useState<CodeSession | null>(null)

  return (
    <section aria-label="Sessions" className={styles.sessionsSection}>
      <header className={cards.sectionHeader}>
        <SectionToggle label="Sessions" collapsed={collapsed} onToggle={onToggle} />
        <IconButton icon={PlusIcon} size="small" variant="invisible" aria-label="New session" onClick={() => setCreating(true)} />
      </header>
      <div className={styles.sessionRows} hidden={collapsed}>
        {status.data && !status.data.available && (
          <p className={cards.muted} role="alert">No coding agent is available: {status.data.reason ?? 'unknown reason'}</p>
        )}
        {isError && <p className={cards.muted}>{error.message}</p>}
        {!isError && list.length === 0 && <p className={cards.muted}>No sessions yet.</p>}
        {list.map((s) => {
          const tab = makeTab('code', s.id)
          return (
            <div
              key={s.id}
              className={chat.convRow}
              style={{ paddingLeft: 12 }}
              data-active={activeId === tab.id || undefined}
              role="button"
              tabIndex={0}
              title={s.projectPath}
              onClick={() => openTab(tab)}
              onKeyDown={(e) => e.key === 'Enter' && openTab(tab)}
            >
              <span className={styles.dot} data-status={s.status} role="img" aria-label={STATUS_LABEL[s.status]} />
              <span className={chat.convTitle}>{s.title}</span>
              {s.provider === 'codex' && <span className={styles.providerBadge} title="Runs on Codex">Codex</span>}
              <span className={chat.convTools}>
                <IconButton icon={PencilIcon} size="small" variant="invisible" aria-label={`Rename ${s.title}`} onClick={(e) => { e.stopPropagation(); setRenaming(s) }} />
                <IconButton icon={SyncIcon} size="small" variant="invisible" aria-label={`Clear chat of ${s.title}`} onClick={(e) => { e.stopPropagation(); setResetting(s) }} />
                <IconButton icon={TrashIcon} size="small" variant="invisible" aria-label={`Delete ${s.title}`} onClick={(e) => { e.stopPropagation(); setDeleting(s) }} />
              </span>
            </div>
          )
        })}
      </div>
      {creating && <NewSessionDialog onClose={() => setCreating(false)} onCreated={(s) => openTab(makeTab('code', s.id))} />}
      {renaming && <PromptDialog title="Rename session" label="Title" initialValue={renaming.title} onClose={() => setRenaming(null)} onSubmit={(title) => rename.mutate({ id: renaming.id, title })} />}
      {resetting && (
        <ConfirmDialog
          title="Clear chat?"
          confirmLabel="Clear chat"
          danger
          onClose={() => setResetting(null)}
          onConfirm={() => reset.mutate(resetting.id, { onSuccess: () => openTab(makeTab('code', resetting.id)) })}
        >
          The history of “{resetting.title}” is deleted and the agent starts a new conversation in the same folder; a running turn is stopped. Title, folder, permission mode and cards stay.
        </ConfirmDialog>
      )}
      {deleting && (
        <ConfirmDialog
          title="Delete session?"
          confirmLabel="Delete"
          danger
          onClose={() => setDeleting(null)}
          onConfirm={() => remove.mutate(deleting.id, { onSuccess: () => closeTab(makeTab('code', deleting.id).id) })}
        >
          “{deleting.title}” and its history will be deleted; a running turn is stopped. Cards it recorded stay.
        </ConfirmDialog>
      )}
    </section>
  )
}
