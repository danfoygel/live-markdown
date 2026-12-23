// Folds Live Markdown activity into one status line above the prompt.
//
// The editor reaches this session as inbox messages whose first line starts
// "[Live Markdown at localhost:<port>]", one notice per line, each ending in
// "Details: `<cli> event <id>`" (server/inbox.ts, server/events.ts). The
// desktop app draws such a message as a card no hook can redraw, so the mod
// takes it at session.receive and submits the same text as its own prompt,
// whose row it can redraw.
//
// A run is a stretch of turns those notices started with no typed prompt
// between them. The notice rows, and the tool calls and replies of those
// turns, draw nothing; the row above the prompt shows the run's counts. A ⌘⇧O
// turn keeps its answer, which belongs in chat, and so does any reply that
// ends in a question (a go-ahead the user must give in chat).
//
// Only the drawing changes: what the model reads is the notice as the editor
// wrote it, framed as from this plugin.

import { atom, read, update } from 'claude-code'
import type { Register, StateDollar } from 'claude-code'

import type { Counts, EditorTurn, Run, Runs } from '../types'

// The header names the editor: "Live Markdown" now, "Kairos editor" from a
// server started before the rename. Any name is taken.
const HEADER = /\[[^\]\n]* at localhost:\d+\]\s*/

const ZERO: Counts = {
  comments: 0,
  replies: 0,
  thumbs: 0,
  userEdits: 0,
  asks: 0,
  lost: 0,
  claudeEdits: 0,
  claudeReplies: 0,
  claudeDone: 0,
  claudeResolved: 0,
  claudeThreads: 0,
}

const runs = atom(
  { plugin: 'live-markdown-status', key: 'runs' } as const,
  { list: [], current: null } as Runs,
  { shape: 'runs-1' },
)
const turn = atom({ plugin: 'live-markdown-status', key: 'turn' } as const, null as EditorTurn)
// Rows to draw as nothing: tool_use_ids, message uuids and text keys. One
// list, not a family per row: a family's members did not outlive the rows'
// drawings in the desktop app.
const hidden = atom({ plugin: 'live-markdown-status', key: 'hidden' } as const, [] as string[], {
  shape: 'hidden-1',
})
const MAX_HIDDEN = 3000

type Notice = { kind: keyof Counts | null; file: string | null; id: string | null }

const KINDS: [RegExp, keyof Counts][] = [
  [/^New comment on (.+?) \(/, 'comments'],
  [/^New reply on (.+?) \(/, 'replies'],
  [/^Thumbs-up from the user on your message in (.+?) \(/, 'thumbs'],
  [/^The user edited (.+?) directly/, 'userEdits'],
  [/^The user asked how (.+?) is looking overall/, 'asks'],
  [/^Part of an edit to (.+?) was lost/, 'lost'],
]

const NOTICE_TAIL = /Details: `[^`]*\bevent ([\w-]+)`/

export function isEditorText(text: string): boolean {
  return HEADER.test(text) || NOTICE_TAIL.test(text)
}

export function parseNotices(text: string): Notice[] {
  if (!isEditorText(text)) return []
  return text
    .split('\n')
    .map((l) => l.trim().replace(HEADER, ''))
    .filter((l) => NOTICE_TAIL.test(l))
    .map((l) => {
      const id = NOTICE_TAIL.exec(l)?.[1] ?? null
      for (const [re, kind] of KINDS) {
        const m = re.exec(l)
        if (m) return { kind, file: m[1] ?? null, id }
      }
      return { kind: null, file: null, id }
    })
}

export function eventIds(text: string): string[] {
  return [...text.matchAll(/\bevent ([\w-]+)`/g)].map((m) => m[1]!)
}

// The desktop app draws an assistant block under its API message id and
// block index (\"msg_...-t0\"), which session.append never sees, so a block's
// fate is also kept under a hash of its text.
export function textKey(text: string): string {
  let h = 5381
  const t = text.trim()
  for (let i = 0; i < t.length; i++) h = ((h << 5) + h + t.charCodeAt(i)) | 0
  return `text:${t.length}:${h >>> 0}`
}

// Whether a reply asks the user something: a question mark that ends a
// sentence anywhere in it, also with a sentence after it ("Want me to update
// the tests too? Let me know."). A URL's "?query" is not one.
export function asksUser(text: string): boolean {
  return /\?["'’”)\]*_`.,;:!]*(\s|$)/.test(text)
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

export function line(run: Run, isActive: boolean): string {
  const c = run.counts
  const you = [
    c.comments && plural(c.comments, 'comment'),
    c.replies && plural(c.replies, 'reply', 'replies'),
    c.thumbs && `${c.thumbs} 👍`,
    c.userEdits && plural(c.userEdits, 'edit by you', 'edits by you'),
    c.asks && plural(c.asks, 'overall read'),
    c.lost && plural(c.lost, 'lost edit'),
  ].filter(Boolean)
  const claude = [
    c.claudeEdits && plural(c.claudeEdits, 'edit'),
    c.claudeReplies && plural(c.claudeReplies, 'reply', 'replies'),
    c.claudeThreads && plural(c.claudeThreads, 'new thread'),
    c.claudeDone && `${c.claudeDone} ✓`,
    c.claudeResolved && `${c.claudeResolved} resolved`,
  ].filter(Boolean)
  const names = run.files.map((f) => f.split('/').pop() ?? f)
  const files = names.length > 2 ? `${names.slice(0, 2).join(', ')} +${names.length - 2}` : names.join(', ')
  return [
    'Live Markdown',
    files,
    you.join(', '),
    claude.length ? `Claude: ${claude.join(', ')}` : '',
    isActive ? 'working…' : '',
  ]
    .filter(Boolean)
    .join(' · ')
}

function bump(run: Run, add: Partial<Counts>, files: string[] = []): Run {
  const counts = { ...run.counts }
  for (const k of Object.keys(add) as (keyof Counts)[]) counts[k] += add[k] ?? 0
  return { ...run, counts, files: [...new Set([...run.files, ...files])] }
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((b: { type?: string; text?: string }) => (b?.type === 'text' ? (b.text ?? '') : ''))
    .join('\n')
}

// Notices already counted, so a notice seen at both prompt.submit and
// session.append counts once. Lost on a reload, which only risks a recount.
const counted = new Set<string>()
// What prompt.submit learned about the turn it is about to start.
let pending: { editor: boolean; overall: boolean } | null = null
// Whether a main-loop turn is running, so a relayed notice joins it, as the
// inbox would have delivered it, instead of waiting for it to end.
let isBusy = false
async function record($: StateDollar, notices: Notice[]): Promise<void> {
  const fresh = notices.filter((n) => !n.id || !counted.has(n.id))
  if (!fresh.length) return
  for (const n of fresh) if (n.id) counted.add(n.id)
  const add: Partial<Counts> = {}
  for (const n of fresh) if (n.kind) add[n.kind] = (add[n.kind] ?? 0) + 1
  const files = fresh.map((n) => n.file).filter((f): f is string => !!f)
  const ids = fresh.map((n) => n.id).filter((i): i is string => !!i)
  await update(
    $,
    runs,
    (r) => {
      let cur = r.list.find((x) => x.id === r.current)
      let list = r.list
      if (!cur) {
        cur = { id: ids[0] ?? `run-${list.length}`, lead: ids, files: [], counts: { ...ZERO } }
        list = [...list, cur].slice(-200)
      }
      const next = bump(cur, add, files)
      return { list: list.map((x) => (x.id === next.id ? next : x)), current: next.id }
    }
  )
}

async function hide($: StateDollar, ids: string[]): Promise<void> {
  if (!ids.length) return
  await update($, hidden, (list) => [...list.filter((x) => !ids.includes(x)), ...ids].slice(-MAX_HIDDEN))
}

async function unhide($: StateDollar, ids: string[]): Promise<void> {
  const list = await read($, hidden)
  if (ids.some((id) => list.includes(id))) await update($, hidden, (l) => l.filter((x) => !ids.includes(x)))
}

async function countClaude($: StateDollar, add: Partial<Counts>, files: string[] = []): Promise<void> {
  await update(
    $,
    runs,
    (r) => ({ ...r, list: r.list.map((x) => (x.id === r.current ? bump(x, add, files) : x)) })
  )
}

export const register: Register = (on) => {
  // Take each editor notice before it becomes a card, and submit it as the
  // mod's own prompt (framed as from this plugin, never as the user's words).
  on('session.receive', async ($, e, next) => {
    if (e.agentId) return next(e)
    const notices = parseNotices(e.text)
    if (!notices.length) return next(e)
    await record($, notices)
    // Taken before it is resubmitted: a resubmission that fails loses the
    // notice, so say so, and the user can ask Claude to check for comments.
    void $.prompt.submit(isBusy ? { text: e.text, wait: false } : { text: e.text }).catch(() =>
      $.ui.toast('Live Markdown: a notice could not be relayed. Ask Claude to check for comments.'),
    )
    return { consumed: 'relayed as a live-markdown-status prompt' }
  }).catch(($, e, next) => next(e))

  on('prompt.submit', async ($, e, next) => {
    const notices = parseNotices(e.text)
    if (notices.length) {
      await record($, notices)
      if (!e.turnId) pending = { editor: true, overall: notices.every((n) => n.kind === 'asks') }
    } else if (!e.turnId) {
      pending = { editor: false, overall: false }
    } else {
      // The user typed into a running editor turn: what follows answers them,
      // so it stays visible, and the run ends.
      await update($, turn, () => null)
      await update($, runs, (r) => ({ ...r, current: null }))
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  on('turn.start', async ($, e, next) => {
    if (e.agentId) return next(e)
    const notices = parseNotices(e.text)
    const p = pending
    pending = null
    const isEditor = notices.length > 0 || p?.editor === true
    const overall = notices.length ? notices.every((n) => n.kind === 'asks') : p?.overall === true
    isBusy = true
    if (isEditor) {
      await update($, turn, () => ({ id: e.turnId, overall }))
    } else {
      await update($, turn, () => null)
      // A typed prompt ends the run; a bare continuation does not.
      if (e.text || p) await update($, runs, (r) => ({ ...r, current: null }))
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId) return next(e)
    isBusy = false
    await update($, turn, () => null)
    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    if (e.agentId) return next(e)
    const t = await read($, turn)
    if (t) await hide($, [e.tool_use_id])
    // Count Claude's work whenever a run is under way, also when a notice
    // came in during a turn the user started; only hiding is per turn.
    if (t || (await read($, runs)).current) {
      if (e.tool === 'Edit' || e.tool === 'Write') {
        if (e.file_path.endsWith('.md')) await countClaude($, { claudeEdits: 1 })
      } else if (e.tool === 'Bash') {
        const add: Partial<Counts> = {}
        for (const m of e.command.matchAll(/cli\.ts\s+(reply|done|resolve|comment)\b/g)) {
          const k = ({ reply: 'claudeReplies', done: 'claudeDone', resolve: 'claudeResolved', comment: 'claudeThreads' } as const)[
            m[1] as 'reply' | 'done' | 'resolve' | 'comment'
          ]
          add[k] = (add[k] ?? 0) + 1
        }
        if (/cli\.ts\s+reply\b[^\n]*--resolve/.test(e.command)) add.claudeResolved = (add.claudeResolved ?? 0) + 1
        if (Object.keys(add).length) await countClaude($, add)
      }
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  on('session.append', async ($, e, next) => {
    if (e.agentId) return next(e)
    const m = e.message
    if (m.type === 'user') {
      const notices = parseNotices(textOf(m.content))
      if (notices.length) await record($, notices)
    } else if (m.type === 'assistant') {
      const t = await read($, turn)
      const isHidden = !!t && !t.overall
      const keys = [e.uuid]
      for (const b of Array.isArray(m.content) ? m.content : []) {
        const x = b as { type?: string; text?: string }
        if (x.type === 'text' && x.text?.trim()) keys.push(textKey(x.text))
      }
      // A visible reply with the same text as a hidden one shows them both.
      await (isHidden ? hide($, keys) : unhide($, keys))
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  // A notice row draws nothing: the row above the prompt carries the run.
  on('ui.render', { component: 'UserMessage' }, ($, e, next) => {
    if (!isEditorText(e.props.text)) return next(e)
    const { Box } = $.ui.resolve(e)
    return <Box />
  })

  // The status row above the prompt: the run under way, until the user types.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const r = await read($, runs)
    const run = r.list.find((x) => x.id === r.current)
    if (!run) return next(e)
    const t = await read($, turn)
    const { Box, Text } = $.ui.resolve(e)
    return (
      <Box>
        <Text dimColor>{line(run, t !== null)}</Text>
      </Box>
    )
  })

  on('ui.render', { component: 'AssistantMessage' }, async ($, e, next) => {
    // A question is for the user to answer in chat: never fold it away.
    if (asksUser(e.props.text)) return next(e)
    const list = await read($, hidden)
    const isHidden = list.includes(e.requestId) || list.includes(textKey(e.props.text))
    if (!isHidden) return next(e)
    const { Box } = $.ui.resolve(e)
    return <Box />
  })

  on('ui.render', { component: 'ToolUse' }, async ($, e, next) => {
    const isHidden = (await read($, hidden)).includes(e.props.tool_use_id)
    if (!isHidden) return next(e)
    const { Box } = $.ui.resolve(e)
    return <Box />
  })

  on('ui.render', { component: 'ToolResult' }, async ($, e, next) => {
    if (!(await read($, hidden)).includes(e.props.tool_use_id)) return next(e)
    const { Box } = $.ui.resolve(e)
    return <Box />
  })

  on('ui.render', { component: 'ToolGroup' }, async ($, e, next) => {
    const ids = e.props.calls.map((c) => c.tool_use_id)
    if (!ids.length || ids.some((id) => !id)) return next(e)
    const list = await read($, hidden)
    if (!ids.every((id) => list.includes(id!))) return next(e)
    const { Box } = $.ui.resolve(e)
    return <Box />
  })
}
