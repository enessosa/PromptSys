import { useEffect, useMemo, useState } from 'react'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api, ApiError } from '../../api/client.ts'
import { eventJson, subscribeSse } from '../../api/sse.ts'
import type { AgentModel, AppMode, CodeSession, SessionUsage, PlanUsage, CodeSessionDetail, CodeStatus, GitInfo, PermissionMode, Provider, SessionCard, SessionChanges } from '../../api/types.ts'
import { keys } from '../cards/hooks.ts'
import { useSaveSettings, useSettings } from '../settings/hooks.ts'
import { applyEvent, emptyState, fromRecord, replay, type ApprovalReply, type CodeEvent, type PastedImage, type SessionState } from './model.ts'

export const codeKeys = {
  usage: (id: number) => ['code', 'session', id, 'usage'] as const,
  status: ['code', 'status'] as const,
  sessions: ['code', 'sessions'] as const,
  session: (id: number) => ['code', 'session', id] as const,
  cards: (id: number) => ['code', 'session', id, 'cards'] as const,
  git: (id: number) => ['code', 'session', id, 'git'] as const,
  changes: (id: number) => ['code', 'session', id, 'changes'] as const,
  planUsage: ['code', 'plan-usage'] as const,
}

/** Current mode (`api` until the settings are loaded) and whether the API-call features are locked. */
export function useMode(): { mode: AppMode; claudeCode: boolean } {
  const mode = useSettings().data?.mode ?? 'api'
  return { mode, claudeCode: mode === 'claude_code' }
}

export function useSetMode() {
  const save = useSaveSettings()
  const qc = useQueryClient()
  return {
    ...save,
    setMode: (mode: AppMode) =>
      save.mutate({ mode }, { onSuccess: () => void qc.invalidateQueries({ queryKey: ['code'] }) }),
  }
}

export function useCodeStatus(enabled = true) {
  return useQuery({
    queryKey: codeKeys.status,
    queryFn: ({ signal }) => api<CodeStatus>('/api/code/status', { signal }),
    enabled,
    staleTime: 30_000,
  })
}

/** Plan limits (5-hour / 7-day) of the account: one value for all sessions, refreshed when any session reports new numbers. */
export function usePlanUsage(provider: Provider = 'claude', enabled = true) {
  return useQuery({
    queryKey: [...codeKeys.planUsage, provider],
    queryFn: ({ signal }) => api<PlanUsage | null>(provider === 'claude' ? '/api/code/plan-usage' : `/api/code/plan-usage/${provider}`, { signal }),
    enabled,
    retry: false,
  })
}

export function useCodeSessions(enabled = true) {
  return useQuery({
    queryKey: codeKeys.sessions,
    queryFn: ({ signal }) => api<CodeSession[]>('/api/code/sessions', { signal }),
    enabled,
    retry: false,
  })
}

export function useAgentModels(provider: Provider) {
  return useQuery({
    queryKey: ['code', 'models', provider],
    queryFn: ({ signal }) => api<AgentModel[]>(`/api/code/models/${provider}`, { signal }),
    staleTime: 60_000,
  })
}

export function useSessionUsage(id: number) {
  return useQuery({
    queryKey: codeKeys.usage(id),
    queryFn: ({ signal }) => api<SessionUsage>(`/api/code/sessions/${id}/usage`, { signal }),
  })
}

export function useSetSessionModel(id: number) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (model: string | null) => api<CodeSession>(`/api/code/sessions/${id}`, { method: 'PATCH', body: { model } }),
    onSuccess: ({ id: sessionId, model }) => {
      qc.setQueryData<CodeSessionDetail>(codeKeys.session(sessionId), (detail) => detail && { ...detail, session: { ...detail.session, model } })
      void qc.invalidateQueries({ queryKey: codeKeys.sessions })
    },
  })
}

export function useCreateSession() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: { projectPath: string; title?: string; provider?: Provider; model?: string | null }) => api<CodeSession>('/api/code/sessions', { method: 'POST', body: input }),
    onSuccess: () => qc.invalidateQueries({ queryKey: codeKeys.sessions }),
  })
}

export function useRenameSession() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ id, title }: { id: number; title: string }) => api<CodeSession>(`/api/code/sessions/${id}`, { method: 'PATCH', body: { title } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: codeKeys.sessions }),
  })
}

/** Clears the chat of a session (new conversation, same title, folder and mode). */
export function useResetSession() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id: number) => api<CodeSession>(`/api/code/sessions/${id}/reset`, { method: 'POST' }),
    onSuccess: (_s, id) =>
      Promise.all([
        qc.invalidateQueries({ queryKey: codeKeys.sessions }),
        qc.invalidateQueries({ queryKey: codeKeys.session(id) }),
        qc.invalidateQueries({ queryKey: codeKeys.cards(id) }),
      ]),
  })
}

export function useDeleteSession() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id: number) => api(`/api/code/sessions/${id}`, { method: 'DELETE' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: codeKeys.sessions }),
  })
}

/** Sends a message; while a turn runs the backend queues it (`queued: true`). */
export function useSendMessage(sessionId: number) {
  return useMutation({
    mutationFn: (message: string | { text: string; images: PastedImage[] }) =>
      api<{ accepted: boolean; queued: boolean }>(`/api/code/sessions/${sessionId}/messages`, {
        method: 'POST',
        body: typeof message === 'string' || message.images.length === 0 ? { text: typeof message === 'string' ? message : message.text } : message,
      }),
  })
}

export function useRemoveQueued(sessionId: number) {
  return useMutation({ mutationFn: (queueId: string) => api(`/api/code/sessions/${sessionId}/queue/${queueId}`, { method: 'DELETE' }) })
}

export function useResolveApproval(sessionId: number) {
  return useMutation({
    mutationFn: ({ approvalId, ...reply }: ApprovalReply & { approvalId: string }) =>
      api(`/api/code/sessions/${sessionId}/approvals/${approvalId}`, { method: 'POST', body: reply }),
  })
}

export function useSetPermissionMode(sessionId: number) {
  return useMutation({
    mutationFn: (permissionMode: PermissionMode) => api<CodeSession>(`/api/code/sessions/${sessionId}`, { method: 'PATCH', body: { permissionMode } }),
  })
}

/** Branch and dirty flag of the project; reloaded after every finished turn (`turns`). */
export function useGitInfo(sessionId: number, turns: number) {
  return useQuery({
    queryKey: [...codeKeys.git(sessionId), turns],
    queryFn: ({ signal }) => api<GitInfo>(`/api/code/sessions/${sessionId}/git`, { signal }),
    retry: false,
    placeholderData: keepPreviousData,
  })
}

/** Uncommitted changes of the project; only loaded while the panel is open, and again after every finished turn. */
export function useChanges(sessionId: number, turns: number, enabled: boolean) {
  return useQuery({
    queryKey: [...codeKeys.changes(sessionId), turns],
    queryFn: ({ signal }) => api<SessionChanges>(`/api/code/sessions/${sessionId}/changes`, { signal }),
    enabled,
    retry: false,
    placeholderData: keepPreviousData,
  })
}

export function useStopSession(sessionId: number) {
  return useMutation({ mutationFn: () => api(`/api/code/sessions/${sessionId}/stop`, { method: 'POST' }) })
}

export function useSessionCards(sessionId: number) {
  return useQuery({
    queryKey: codeKeys.cards(sessionId),
    queryFn: ({ signal }) => api<SessionCard[]>(`/api/code/sessions/${sessionId}/cards`, { signal }),
    retry: false,
  })
}

export function useReviewCard(sessionId: number) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ id, ...patch }: { id: number; reviewStatus?: 'confirmed' | 'rejected'; title?: string; body?: string }) =>
      api(`/api/code/cards/${id}`, { method: 'PATCH', body: patch }),
    onSuccess: () =>
      Promise.all([
        qc.invalidateQueries({ queryKey: codeKeys.cards(sessionId) }),
        qc.invalidateQueries({ queryKey: keys.cards }),
        qc.invalidateQueries({ queryKey: keys.graph }),
      ]),
  })
}

const RECONNECT_MS = 2000

/**
 * Loads the session history, then follows the live stream. Both feed the same reducer, which
 * ignores events with a `seq` it has already seen, so the overlap and reconnects are harmless.
 */
export function useCodeSession(sessionId: number) {
  const qc = useQueryClient()
  const detail = useQuery({
    queryKey: codeKeys.session(sessionId),
    queryFn: ({ signal }) => api<CodeSessionDetail>(`/api/code/sessions/${sessionId}`, { signal }),
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
  })
  const data = detail.data
  // History as a state; live events continue from it (the first one takes it over).
  const events = data?.events
  const commands = data?.slashCommands
  const status = data?.session.status
  const permissionMode = data?.session.permissionMode
  const seed = useMemo(() => events ? replay(events.map(fromRecord), emptyState(status, commands, permissionMode)) : emptyState(), [events, status, commands, permissionMode])
  // Live state belongs to one loaded history: the view is reused when the user switches sessions, and after a reset the
  // history starts again at seq 1. A state left over from another session or from before the reset must not show here.
  const [live, setLiveFor] = useState<{ seed: SessionState; state: SessionState } | null>(null)
  const current = live?.seed === seed ? live.state : null
  const state = current ?? seed
  const setLive = (update: (s: SessionState | null) => SessionState) =>
    setLiveFor((prev) => ({ seed, state: update(prev?.seed === seed ? prev.state : null) }))

  useEffect(() => {
    if (!events) return
    const ctl = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const run = async () => {
      try {
        for await (const ev of subscribeSse(`/api/code/sessions/${sessionId}/stream`, { signal: ctl.signal })) {
          const payload = eventJson<Record<string, unknown>>(ev)
          const event = { ...payload, type: ev.event, seq: Number(payload.seq) } as CodeEvent
          setLiveFor((prev) => ({ seed, state: applyEvent(prev?.seed === seed ? prev.state : seed, event) }))
          if (ev.event === 'status' || ev.event === 'result') void qc.invalidateQueries({ queryKey: codeKeys.sessions })
          if (ev.event === 'usage' || ev.event === 'context') void qc.invalidateQueries({ queryKey: codeKeys.usage(sessionId) })
          if (ev.event === 'plan_usage') void qc.invalidateQueries({ queryKey: codeKeys.planUsage })
          if (ev.event === 'card') {
            void qc.invalidateQueries({ queryKey: codeKeys.cards(sessionId) })
            void qc.invalidateQueries({ queryKey: keys.cards })
            void qc.invalidateQueries({ queryKey: keys.graph })
          }
        }
      } catch (cause) {
        if (ctl.signal.aborted || (cause instanceof ApiError && cause.status >= 400 && cause.status < 500)) return
      }
      if (!ctl.signal.aborted) timer = setTimeout(() => void run(), RECONNECT_MS)
    }
    void run()
    return () => {
      ctl.abort()
      clearTimeout(timer)
    }
  }, [events, seed, sessionId, qc])

  /** Shows a mode change at once; the `mode` event from the stream confirms it (and updates other tabs). */
  const setMode = (permissionMode: PermissionMode) => setLive((s) => ({ ...(s ?? seed), permissionMode }))

  return { detail, state, setMode }
}

export const imageUrl = (sessionId: number, imageId: number) => `/api/code/sessions/${sessionId}/images/${imageId}`

