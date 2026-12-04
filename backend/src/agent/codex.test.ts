import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { codexArgs, codexPrompt, codexSandbox, findCodexExecutable, nativeFromNpmShim, mapCodexEvent, newCodexMapState, unwrapShell, type CodexEvent } from './codex.ts'

describe('codexSandbox', () => {
  it('reads only in Ask and Plan, writes the project with Accept edits, adds the network in Auto', () => {
    expect(codexSandbox('default')).toEqual({ sandbox: 'read-only', network: false })
    expect(codexSandbox('plan')).toEqual({ sandbox: 'read-only', network: false })
    expect(codexSandbox('acceptEdits')).toEqual({ sandbox: 'workspace-write', network: false })
    expect(codexSandbox('auto')).toEqual({ sandbox: 'workspace-write', network: true })
  })
})

describe('codexArgs', () => {
  it('builds a first turn without card server', () => {
    expect(codexArgs({ cwd: '/p', mode: 'default' })).toEqual(['exec', '--experimental-json', '--sandbox', 'read-only', '--cd', '/p', '--skip-git-repo-check', '--config', 'approval_policy="never"'])
  })

  it('resumes the thread, attaches images after `resume` and wires the card server', () => {
    const args = codexArgs({ cwd: '/p', mode: 'auto', model: 'gpt-test', resume: 'th-1', imagePaths: ['/tmp/a.png'], cardServerUrl: 'http://127.0.0.1:8000/api/code/mcp' })
    expect(args.slice(args.indexOf('--model'), args.indexOf('--model') + 2)).toEqual(['--model', 'gpt-test'])
    expect(args).toContain('sandbox_workspace_write.network_access=true')
    expect(args).toContain('mcp_servers.promptsys.url="http://127.0.0.1:8000/api/code/mcp"')
    expect(args).toContain('mcp_servers.promptsys.bearer_token_env_var="PROMPTSYS_MCP_TOKEN"')
    expect(args.slice(-4)).toEqual(['resume', 'th-1', '--image', '/tmp/a.png'])
  })
})

describe('codexPrompt', () => {
  it('puts the card instructions only in front of the first prompt', () => {
    expect(codexPrompt('hi', true)).toMatch(/^<promptsys-instructions>[\s\S]*record_card[\s\S]*<\/promptsys-instructions>\n\nhi$/)
    expect(codexPrompt('hi', false)).toBe('hi')
  })
})

describe('unwrapShell', () => {
  it('drops the login shell around a command', () => {
    expect(unwrapShell("/bin/zsh -lc 'npm test'")).toBe('npm test')
    expect(unwrapShell('/bin/bash -lc "ls -la"')).toBe('ls -la')
    expect(unwrapShell('git status')).toBe('git status')
    expect(unwrapShell(`/bin/zsh -lc "python3 - <<'PY'\nopen(\\"a\\")\nPY"`)).toBe(`python3 - <<'PY'\nopen("a")\nPY`)
    expect(unwrapShell(`/bin/zsh -lc 'echo '\\''hi'\\'''`)).toBe(`echo 'hi'`)
  })
})

describe('findCodexExecutable', () => {
  it('prefers PROMPTSYS_CODEX_PATH, then PATH, then the usual folders', () => {
    const exists = (paths: string[]) => (p: string) => paths.includes(p)
    expect(findCodexExecutable({ PROMPTSYS_CODEX_PATH: '/x/codex', PATH: '/bin' }, exists(['/x/codex', '/bin/codex']), '/h')).toBe('/x/codex')
    expect(findCodexExecutable({ PATH: '/bin' }, exists(['/bin/codex']), '/h')).toBe('/bin/codex')
    expect(findCodexExecutable({ PATH: '' }, exists(['/h/.local/bin/codex']), '/h')).toBe('/h/.local/bin/codex')
    expect(findCodexExecutable({}, exists([]), '/h')).toBeUndefined()
  })

  it('on Windows prefers codex.exe and follows an npm codex.cmd to its native binary', () => {
    const exists = (paths: string[]) => (p: string) => paths.includes(p)
    const npm = join('C:', 'Users', 'me', 'AppData', 'Roaming', 'npm')
    const nested = join(npm, 'node_modules', '@openai', 'codex', 'node_modules', '@openai', 'codex-win32-x64', 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe')
    const hoisted = join(npm, 'node_modules', '@openai', 'codex-win32-arm64', 'vendor', 'aarch64-pc-windows-msvc', 'bin', 'codex.exe')
    const shim = join(npm, 'codex.cmd')
    // Found through APPDATA although PATH is empty (an app started from the Start menu).
    expect(findCodexExecutable({ APPDATA: join('C:', 'Users', 'me', 'AppData', 'Roaming') }, exists([shim, nested]), '/h', 'win32', 'x64')).toBe(nested)
    expect(nativeFromNpmShim(shim, exists([hoisted]), 'arm64')).toBe(hoisted)
    // A shim without its binary is skipped; a codex.exe on PATH is taken as it is.
    expect(findCodexExecutable({ Path: `${npm};${join('C:', 'bin')}` }, exists([shim, join('C:', 'bin', 'codex.exe')]), '/h', 'win32', 'x64')).toBe(join('C:', 'bin', 'codex.exe'))
    expect(findCodexExecutable({ Path: npm }, exists([shim]), '/h', 'win32', 'x64')).toBeUndefined()
  })
})

describe('mapCodexEvent', () => {
  const map = (events: CodexEvent[]) => {
    const state = newCodexMapState(1000)
    return events.flatMap((e) => mapCodexEvent(e, state, 4000))
  }

  it('maps a real turn: thread, text, a command and the usage', () => {
    expect(
      map([
        { type: 'thread.started', thread_id: 'th-1' },
        { type: 'turn.started' },
        { type: 'item.completed', item: { id: 'i0', type: 'agent_message', text: 'Running it.' } },
        { type: 'item.started', item: { id: 'i1', type: 'command_execution', command: "/bin/zsh -lc 'echo hi'", aggregated_output: '', exit_code: null, status: 'in_progress' } },
        { type: 'item.completed', item: { id: 'i1', type: 'command_execution', command: "/bin/zsh -lc 'echo hi'", aggregated_output: 'hi\n', exit_code: 0, status: 'completed' } },
        { type: 'item.completed', item: { id: 'i2', type: 'reasoning', text: 'thinking' } },
        { type: 'turn.completed', usage: { input_tokens: 34251, cached_input_tokens: 30976, cache_write_input_tokens: 0, output_tokens: 41, reasoning_output_tokens: 30 } },
      ]),
    ).toEqual([
      { type: 'init', sdkSessionId: 'th-1', slashCommands: [] },
      { type: 'text', text: 'Running it.' },
      { type: 'tool_call', id: 'i1', name: 'Bash', input: { command: 'echo hi' } },
      { type: 'tool_result', id: 'i1', isError: false, summary: 'hi\n' },
      { type: 'usage', input: 3275, output: 41, reasoningOutput: 30, cacheRead: 30976, cacheCreation: 0 },
      { type: 'result', isError: false, durationMs: 3000 },
    ])
  })

  it('emits the call with the result for items that only complete, and marks failures', () => {
    expect(
      map([
        { type: 'item.completed', item: { id: 'f', type: 'file_change', changes: [{ path: '/p/a.ts', kind: 'update' }], status: 'completed' } },
        { type: 'item.completed', item: { id: 'c', type: 'command_execution', command: 'false', aggregated_output: '', exit_code: 1, status: 'failed' } },
        { type: 'item.completed', item: { id: 'm', type: 'mcp_tool_call', server: 'promptsys', tool: 'find_cards', arguments: {}, error: { message: 'boom' }, status: 'failed' } },
        { type: 'item.completed', item: { id: 'e', type: 'error', message: 'note this' } },
      ]),
    ).toEqual([
      { type: 'tool_call', id: 'f', name: 'Edit', input: { file_path: '/p/a.ts', changes: [{ path: '/p/a.ts', kind: 'update' }] } },
      { type: 'tool_result', id: 'f', isError: false, summary: 'update /p/a.ts' },
      { type: 'tool_call', id: 'c', name: 'Bash', input: { command: 'false' } },
      { type: 'tool_result', id: 'c', isError: true, summary: '' },
      { type: 'tool_call', id: 'm', name: 'mcp__promptsys__find_cards', input: {} },
      { type: 'tool_result', id: 'm', isError: true, summary: 'boom' },
      { type: 'notice', text: 'note this', source: 'codex' },
    ])
  })

  it('reports a failed turn as error and result', () => {
    expect(map([{ type: 'turn.failed', error: { message: 'usage limit' } }])).toEqual([
      { type: 'error', message: 'usage limit' },
      { type: 'result', isError: true, durationMs: 3000 },
    ])
  })
})
