import { fireEvent, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { mockFetch, renderWithProviders, sampleCards } from '../test/utils.tsx'
import { SidebarSections } from './SidebarSections.tsx'

afterEach(() => vi.unstubAllGlobals())

it('restores the split and both collapsed sections, keeping limits accessible', async () => {
  mockFetch({
    'GET /api/cards': { body: sampleCards },
    'GET /api/code/sessions': { body: [{ id: 1, title: 'First session', status: 'idle' }] },
    'GET /api/code/plan-usage/codex': { body: { subscriptionType: 'plus', observedAt: '2026-11-30T12:00:00Z' } },
  })
  const user = userEvent.setup()
  const view = renderWithProviders(<SidebarSections agent />)
  const divider = screen.getByRole('separator', { name: 'Sessions and cards' })
  divider.focus()
  await user.keyboard('{ArrowDown}')
  const height = divider.getAttribute('aria-valuenow')
  expect(height).toBe('50')
  await user.click(screen.getByRole('button', { name: 'Collapse sessions' }))
  expect(screen.queryByRole('button', { name: /First session/ })).toBeNull()
  expect(within(screen.getByRole('tree')).getByText('Gamma')).toBeVisible()
  await user.click(screen.getByRole('button', { name: 'Collapse cards' }))
  expect(screen.queryByRole('tree')).toBeNull()
  expect(screen.getByRole('button', { name: 'Codex limits' })).toBeVisible()
  view.unmount()
  renderWithProviders(<SidebarSections agent />)
  await user.click(screen.getByRole('button', { name: 'Expand cards' }))
  await user.click(screen.getByRole('button', { name: 'Expand sessions' }))
  expect(screen.getByRole('separator')).toHaveAttribute('aria-valuenow', height)
  expect(await within(screen.getByRole('region', { name: 'Sessions' })).findByText('First session')).toBeVisible()
})

it('drags the divider within its bounds and saves the height on release', () => {
  mockFetch({})
  renderWithProviders(<SidebarSections agent />)
  const divider = screen.getByRole('separator', { name: 'Sessions and cards' })
  const bounds = DOMRect.fromRect({ y: 50, height: 500 })
  vi.spyOn(divider.parentElement!, 'getBoundingClientRect').mockReturnValue(bounds)
  // jsdom has no layout or native pointer capture.
  divider.setPointerCapture = vi.fn()
  divider.hasPointerCapture = () => true
  fireEvent.pointerDown(divider, { pointerId: 1 })
  expect(divider.setPointerCapture).toHaveBeenCalledWith(1)
  fireEvent.pointerMove(divider, { pointerId: 1, clientY: 400 })
  expect(divider).toHaveAttribute('aria-valuenow', '70')
  fireEvent.pointerMove(divider, { pointerId: 1, clientY: 800 })
  expect(divider).toHaveAttribute('aria-valuenow', '80')
  fireEvent.pointerUp(divider, { pointerId: 1 })
  expect(localStorage.getItem('promptsys.sidebar.sessionsHeight')).toBe('80')
})
