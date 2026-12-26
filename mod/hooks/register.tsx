// Folds Live Markdown activity into one status line above the prompt.
//
// The editor reaches this session as inbox messages from another session
// that start "[Live Markdown at localhost:<port>]", followed by notices, one
// per line, each "<summary>. Details: `<cli> event <id>`" (server/inbox.ts,
// server/events.ts). The desktop app draws such a message as a card no hook
// can redraw, so the mod takes exactly those messages at session.receive and
// submits the same text as its own prompt, whose row it can redraw. Should
// that submission be refused or fail, the original message goes on as it
// came.
//
// A run is a stretch of turns those relayed prompts started with no typed
// prompt between them. Their rows, Claude's replies in those turns and the
// tool calls that only work on the notices' docs (the editor CLI, and Read,
// Edit or Write on a doc a notice named) draw nothing; any other tool call
// stays in view. The row above the prompt shows the run's counts. A ⌘⇧O
// turn keeps its answer, which belongs in chat, and so does any reply that
// asks the user something. /live-markdown-details, or the button on the
// status row, shows everything again, and hides it again.
//
// Only the drawing changes: what the model reads is the notice as the editor
// wrote it, framed as from this plugin.
//
// Separately, it refuses Edit and Write on a doc the user has put Claude in
// review or comment mode on, and says what to do instead. The mode is in the
// doc's companion file (shared/companion.ts), so this needs no editor running.

import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, StateDollar } from 'claude-code'

import type { Counts, EditorTurn, Run, Runs } from '../types'

// Exactly the header server/inbox.ts puts first: anything else is left alone.
const HEADER = /^\[Live Markdown at localhost:(\d+)\][ \n]/
const NOTICE = /^(.+)\. Details: `([^`\n]*) event ([\w-]+)`$/
// The editor's CLI as its notices name it: bun and an absolute path to
// cli.ts, with EDITOR_PORT=<port> before it on any port but 3070.
const CLI = /^(?:EDITOR_PORT=(\d+) )?bun (\/\S*\/cli\.ts)$/
const SUBCOMMAND = /^(event|show|comments|context|status|done|reply|resolve|comment|mode|proposals|propose|fix|approve|reject|withdraw)\b/
const ME = 'live-markdown-status'

const ZERO: Counts = {
  comments: 0,
  replies: 0,
  commentEdits: 0,
  thumbs: 0,
  userEdits: 0,
  asks: 0,
  lost: 0,
  claudeEdits: 0,
  claudeReplies: 0,
  claudeDone: 0,
  claudeResolved: 0,
  claudeThreads: 0,
  proposed: 0,
  rejected: 0,
  modes: 0,
  claudeProposed: 0,
  claudeApproved: 0,
  claudeRejected: 0,
}

const runs = atom(
  { plugin: 'live-markdown-status', key: 'runs' } as const,
  { list: [], current: null } as Runs,
  { shape: 'runs-3' },
)
const turn = atom({ plugin: 'live-markdown-status', key: 'turn' } as const, null as EditorTurn)
// Rows to draw as nothing: tool_use_ids, message uuids and text keys. One
// list, not a family per row: a family's members did not outlive the rows'
// drawings in the desktop app.
const hidden = atom({ plugin: 'live-markdown-status', key: 'hidden' } as const, [] as string[], {
  shape: 'hidden-1',
})
const MAX_HIDDEN = 3000
// Whether the user asked to see what the mod folds away: /live-markdown-details
// or the button on the status row. Kept for the session; a resumed session
// starts with nothing hidden, as the hidden list is not kept with it.
const reveal = atom({ plugin: 'live-markdown-status', key: 'reveal' } as const, false)
const COMMAND = 'live-markdown-details'

type Notice = { kind: keyof Counts; file: string; id: string; cli: string }

/**
 * Whether a path names a file plainly: no empty part (past a leading /), no
 * part that is a hidden folder or file (.ssh, .claude, ..) or starts with -.
 */
function isPlain(path: string): boolean {
  return !path.split('/').some((part, i) => (part === '' && i > 0) || part.startsWith('.') || part.startsWith('-'))
}

const KINDS: [RegExp, keyof Counts][] = [
  [/^New comment on (.+?) \(/, 'comments'],
  [/^New reply on (.+?) \(/, 'replies'],
  [/^Edited comment on (.+?) \(/, 'commentEdits'],
  [/^Thumbs-up from the user on your message in (.+?) \(/, 'thumbs'],
  [/^The user edited (.+?) directly/, 'userEdits'],
  [/^The user asked how (.+?) is looking overall/, 'asks'],
  [/^Part of an edit to (.+?) was lost/, 'lost'],
  [/^The user proposed (?:a change|\d+ changes) to (.+?): /, 'proposed'],
  [/^The user rejected your proposal on (.+?) \(/, 'rejected'],
  [/^The user set your mode on (.+?) to (?:edit|review|comment)$/, 'modes'],
]

/**
 * The notices in an editor message, or none when the text is not one: it
 * must start with the editor's header, and every line after it must be a
 * notice of a known kind whose Details name the editor's CLI on the
 * header's port.
 */
export function parseNotices(text: string): Notice[] {
  const port = HEADER.exec(text)?.[1]
  if (!port) return []
  const lines = text
    .replace(HEADER, '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
  const notices: Notice[] = []
  for (const l of lines) {
    const m = NOTICE.exec(l)
    if (!m) return []
    const [, summary, cli, id] = m
    const known = KINDS.map(([re, kind]) => ({ kind, m: re.exec(summary!) })).find((k) => k.m)
    const c = CLI.exec(cli!)
    // The CLI may live under a hidden folder (an editor run from a
    // .claude/worktrees checkout), but no part of its path climbs or is a flag.
    const isCli = !!c && !c[2]!.split('/').some((part) => part === '..' || part.startsWith('-'))
    if (!known || !isCli || (c![1] ?? '3070') !== port) return []
    notices.push({ kind: known.kind, file: known.m![1]!, id: id!, cli: cli! })
  }
  return notices
}

/** What a run knows of its docs: their names, the CLI, and pinned paths. */
export type Docs = { files: string[]; clis?: string[]; paths?: Record<string, string> }

/**
 * The run's doc a path is, if any. The editor names a doc by its path in its
 * repo ("docs/plan.md", "other-repo/notes.md"), "~/..." or an absolute
 * path, so a name can match more than one file: the first file Claude reads
 * or edits under a name is pinned to it, and only that file counts after.
 * Only a plain Markdown path counts, never one under a hidden folder.
 */
export function docOf(path: string, docs: Docs): string | null {
  if (!path.startsWith('/') || !path.endsWith('.md') || !isPlain(path)) return null
  for (const f of docs.files) {
    if (!f.endsWith('.md') || !isPlain(f)) continue
    const pinned = docs.paths?.[f]
    const tail = f.startsWith('~/') ? f.slice(1) : `/${f}`
    if (pinned ? path === pinned : f.startsWith('/') ? path === f : path.endsWith(tail)) return f
  }
  return null
}

/**
 * Whether a tool call only works on the run's docs, so it may fold away:
 * the editor's CLI exactly as the notices named it, or Read or Edit of a
 * doc. A Write, which can make a file anew, always stays in view.
 */
export function isDocWork(tool: string, input: { command?: unknown; file_path?: unknown }, docs: Docs): boolean {
  if (tool === 'Bash') {
    const command = String(input.command ?? '')
    // Nothing that runs or writes anything else: no expansion or substitution,
    // redirection or background job. A reply quoting such a character stays
    // in view.
    if (/[`<>$]|(^|[^&])&([^&]|$)/.test(command)) return false
    // Proposing a copy's text reads another file, so that stays in view too.
    if (/\s--from\b/.test(command)) return false
    // Each command of it runs the editor's CLI, and nothing else.
    const parts = command
      .split(/&&|\|\||[;|\n]/)
      .map((p) => p.trim())
      .filter(Boolean)
    const clis = docs.clis ?? []
    return (
      parts.length > 0 &&
      parts.every((p) => clis.some((cli) => p.startsWith(`${cli} `) && SUBCOMMAND.test(p.slice(cli.length + 1))))
    )
  }
  if (tool === 'Read' || tool === 'Edit') return docOf(String(input.file_path ?? ''), docs) !== null
  return false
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
    c.commentEdits && plural(c.commentEdits, 'edited comment'),
    c.thumbs && `${c.thumbs} 👍`,
    c.userEdits && plural(c.userEdits, 'edit by you', 'edits by you'),
    c.asks && plural(c.asks, 'overall read'),
    c.lost && plural(c.lost, 'lost edit'),
    c.proposed && plural(c.proposed, 'batch of changes to review', 'batches of changes to review'),
    c.rejected && plural(c.rejected, 'rejected proposal'),
    c.modes && 'new mode',
  ].filter(Boolean)
  const claude = [
    c.claudeEdits && plural(c.claudeEdits, 'edit'),
    c.claudeReplies && plural(c.claudeReplies, 'reply', 'replies'),
    c.claudeThreads && plural(c.claudeThreads, 'new thread'),
    c.claudeDone && `${c.claudeDone} ✓`,
    c.claudeResolved && `${c.claudeResolved} resolved`,
    c.claudeProposed && `${c.claudeProposed} proposed`,
    c.claudeApproved && `${c.claudeApproved} approved`,
    c.claudeRejected && `${c.claudeRejected} rejected`,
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

function bump(run: Run, add: Partial<Counts>, files: string[] = [], clis: string[] = []): Run {
  const counts = { ...run.counts }
  for (const k of Object.keys(add) as (keyof Counts)[]) counts[k] += add[k] ?? 0
  return {
    ...run,
    counts,
    files: [...new Set([...run.files, ...files])],
    clis: [...new Set([...(run.clis ?? []), ...clis])],
  }
}

// Notices already counted, so a notice seen twice counts once. Lost on a
// reload, which only risks a recount.
const counted = new Set<string>()
// Relayed texts whose turn has not started yet: only such a turn is an
// editor turn, never one whose typed prompt merely looks like a notice.
const relayed: string[] = []
// Texts being relayed now and how their submission went, so a relay hook
// that fails late lets the original through only if the submission did not
// go out.
const relaying = new Map<string, 'under way' | 'sent' | 'refused' | 'failed'>()
// Whether a main-loop turn is running, so a relayed notice joins it, as the
// inbox would have delivered it, instead of waiting for it to end.
let isBusy = false

async function record($: StateDollar, notices: Notice[]): Promise<void> {
  const fresh = notices.filter((n) => !counted.has(n.id))
  if (!fresh.length) return
  for (const n of fresh) counted.add(n.id)
  const add: Partial<Counts> = {}
  for (const n of fresh) add[n.kind] = (add[n.kind] ?? 0) + 1
  const files = fresh.map((n) => n.file)
  const clis = fresh.map((n) => n.cli)
  const ids = fresh.map((n) => n.id)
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
      const next = bump(cur, add, files, clis)
      return { list: list.map((x) => (x.id === next.id ? next : x)), current: next.id }
    }
  )
}

async function pin($: StateDollar, runId: string, file: string, path: string): Promise<void> {
  await update($, runs, (r) => ({
    ...r,
    list: r.list.map((x) => (x.id === runId ? { ...x, paths: { ...x.paths, [file]: path } } : x)),
  }))
}

async function hide($: StateDollar, ids: string[]): Promise<void> {
  if (!ids.length) return
  await update($, hidden, (list) => [...list.filter((x) => !ids.includes(x)), ...ids].slice(-MAX_HIDDEN))
}

async function unhide($: StateDollar, ids: string[]): Promise<void> {
  const list = await read($, hidden)
  if (ids.some((id) => list.includes(id))) await update($, hidden, (l) => l.filter((x) => !ids.includes(x)))
}

const CLAUDE_DID = {
  reply: 'claudeReplies',
  done: 'claudeDone',
  resolve: 'claudeResolved',
  comment: 'claudeThreads',
  propose: 'claudeProposed',
  fix: 'claudeEdits',
  approve: 'claudeApproved',
  reject: 'claudeRejected',
} as const

/** Claude's mode in a companion file's text: its log has one event a line. */
export function claudeMode(companion: string): string {
  let last = { at: '', mode: 'edit' }
  for (const m of companion.matchAll(/^\{"id":"modes",.*\}(?=,?\r?$)/gm)) {
    try {
      const e = JSON.parse(m[0]) as { ts?: string; upd?: string; claude?: string }
      const at = e.upd ?? e.ts ?? ''
      // A git merge can leave both sides' lines: the later one counts.
      if (at >= last.at) last = { at, mode: e.claude ?? 'edit' }
    } catch {
      // A damaged line says nothing.
    }
  }
  return last.mode
}

const CHUNK = 4 * 1024 * 1024

/** Why Claude may not change this file directly, or null when it may. */
async function refusal($: EngineInterface, path: string): Promise<string | null> {
  if (!/\.(md|markdown)$/i.test(path)) return null
  const file = `${path.replace(/\.md$/i, '')}.history.html`
  const size = (await $.fs.stat(file)).size
  let text = ''
  for (let offset = 0; offset < size; offset += CHUNK) text += await $.fs.read(file, { offset, length: CHUNK })
  const mode = claudeMode(text)
  if (mode !== 'review' && mode !== 'comment') return null
  const cli = (await read($, runs)).list.flatMap((r) => r.clis ?? []).pop()
  const cmd = (name: string, args: string) =>
    cli ? `\`${cli} ${name} ${args}\`` : `\`${name} ${args}\` of the Live Markdown CLI (see the editor-watch skill)`
  const why = `The user has you in ${mode} mode on ${path} in Live Markdown, so its text isn't yours to change directly. Don't change it through the shell either.`
  return mode === 'comment'
    ? `${why} Say what you'd change in a thread: ${cmd('comment', `${path} "<passage>" "<message>"`)}.`
    : `${why} Propose the change instead, and it goes in once the user approves: ${cmd('propose', `${path} "<old markdown>" "<new markdown>"`)}. A typo or other small fix that doesn't change the meaning can go in with the \`fix\` command.`
}

async function countClaude($: StateDollar, add: Partial<Counts>, files: string[] = []): Promise<void> {
  await update(
    $,
    runs,
    (r) => ({ ...r, list: r.list.map((x) => (x.id === r.current ? bump(x, add, files) : x)) })
  )
}

export const register: Register = (on) => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: COMMAND,
      description: 'Show, or fold away again, the Live Markdown activity the status line stands for',
    })
    return next(e)
  })

  on('command.run', { command: COMMAND }, async ($) => {
    const shown = await update($, reveal, (v) => !v)
    return { text: shown ? 'Showing Live Markdown activity in full.' : 'Folding Live Markdown activity into the status line.' }
  })

  // Take each editor message before it becomes a card, and submit it as the
  // mod's own prompt (framed as from this plugin, never as the user's words).
  on('session.receive', async ($, e, next) => {
    if (e.agentId || e.origin.kind !== 'peer') return next(e)
    const notices = parseNotices(e.text)
    if (!notices.length) return next(e)
    const joins = isBusy
    if (!joins) relayed.push(e.text)
    relaying.set(e.text, 'under way')
    const sent = $.prompt.submit(joins ? { text: e.text, wait: false } : { text: e.text }).then(
      (r) => (r.drop === undefined ? 'sent' : 'refused') as 'sent' | 'refused',
      () => 'failed' as const,
    )
    let isTaken = false
    void sent.then((how) => {
      if (relaying.has(e.text)) relaying.set(e.text, how)
      // Refused after the mod had already taken it: the notice is lost, so
      // say so, and the comment is still in the editor to ask about.
      if (isTaken && how !== 'sent') {
        void $.ui.toast('Live Markdown: a notice could not be relayed. Ask Claude to check for comments.')
      }
    })
    // It resolves as the turn starts or the prompt enters a running turn,
    // which can take until that turn ends: past a moment, it is under way.
    const outcome = await Promise.race([sent, $.clock.sleep(1500).then(() => 'under way')])
    relaying.delete(e.text)
    if (outcome === 'refused' || outcome === 'failed') {
      const i = relayed.indexOf(e.text)
      if (i >= 0) relayed.splice(i, 1)
      return next(e)
    }
    isTaken = true
    await record($, notices)
    return { consumed: 'relayed as a live-markdown-status prompt' }
  }).catch(($, e, next) => {
    const how = relaying.get(e.text)
    relaying.delete(e.text)
    return how === 'under way' || how === 'sent' ? { consumed: 'relayed as a live-markdown-status prompt' } : next(e)
  })

  // Something else arriving in a running editor turn (the user typing, say)
  // ends the hiding for the rest of it, and the run.
  on('prompt.submit', async ($, e, next) => {
    const origin = e.origin as { kind: string; name?: string } | undefined
    if (e.turnId && !(origin?.kind === 'plugin' && origin.name === ME) && (await read($, turn))) {
      await update($, turn, () => null)
      await update($, runs, (r) => ({ ...r, current: null }))
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  on('turn.start', async ($, e, next) => {
    if (e.agentId) return next(e)
    isBusy = true
    const i = relayed.findIndex((t) => t.trim() === e.text.trim() || e.text.includes(t.trim()))
    if (i >= 0) {
      const [text] = relayed.splice(i, 1)
      const overall = parseNotices(text!).every((n) => n.kind === 'asks')
      await update($, turn, () => ({ id: e.turnId, overall }))
    } else {
      await update($, turn, () => null)
      // A typed prompt ends the run; a bare continuation does not.
      if (e.text) await update($, runs, (r) => ({ ...r, current: null }))
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId) return next(e)
    isBusy = false
    await update($, turn, () => null)
    return next(e)
  })

  // Ahead of the counting below, so a refused edit isn't counted. Subagents too.
  // With no companion file to read, there's no mode to keep to.
  on('tool.call', { tool: 'Edit' }, async ($, e, next) => {
    const deny = await refusal($, e.file_path).catch(() => null)
    return deny ? { deny } : next(e)
  }).catch(($, e, next) => next(e))
  on('tool.call', { tool: 'Write' }, async ($, e, next) => {
    const deny = await refusal($, e.file_path).catch(() => null)
    return deny ? { deny } : next(e)
  }).catch(($, e, next) => next(e))

  on('tool.call', async ($, e, next) => {
    if (e.agentId) return next(e)
    const t = await read($, turn)
    const r = await read($, runs)
    const run = r.list.find((x) => x.id === r.current)
    if (t && run && isDocWork(e.tool, e as { command?: unknown; file_path?: unknown }, run)) {
      await hide($, [e.tool_use_id])
      const path = e.tool === 'Read' || e.tool === 'Edit' ? e.file_path : ''
      const f = path ? docOf(path, run) : null
      if (f && !run.paths?.[f]) await pin($, run.id, f, path)
    }
    // Count Claude's work whenever a run is under way, also when a notice
    // came in during a turn the user started; only hiding is per turn.
    if (t || run) {
      if (e.tool === 'Edit' || e.tool === 'Write') {
        if (run && docOf(e.file_path, run)) await countClaude($, { claudeEdits: 1 })
      } else if (e.tool === 'Bash') {
        const add: Partial<Counts> = {}
        for (const m of e.command.matchAll(/cli\.ts\s+(reply|done|resolve|comment|propose|fix|approve|reject)\b/g)) {
          const k = CLAUDE_DID[m[1] as keyof typeof CLAUDE_DID]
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
    if (m.type === 'assistant') {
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

  // A relayed notice's row draws nothing: the row above the prompt carries
  // the run. Only this mod's own prompts, never a typed or another's.
  on('ui.render', { component: 'UserMessage' }, async ($, e, next) => {
    if (await read($, reveal)) return next(e)
    const origin = e.props.origin as { kind: string; name?: string }
    if (!(origin.kind === 'plugin' && origin.name === ME) || !parseNotices(e.props.text).length) return next(e)
    const { Box } = $.ui.resolve(e)
    return <Box />
  })

  // The status row above the prompt: the run under way, until the user types.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const r = await read($, runs)
    const run = r.list.find((x) => x.id === r.current)
    if (!run) return next(e)
    const t = await read($, turn)
    const shown = await read($, reveal)
    const { Box, Button, Text } = $.ui.resolve(e)
    return (
      <Box>
        <Text dimColor>{line(run, t !== null)} </Text>
        <Button
          key="details"
          label={shown ? 'Fold away' : 'Show details'}
          onPress={() => update($, reveal, (v) => !v)}
        />
      </Box>
    )
  })

  on('ui.render', { component: 'AssistantMessage' }, async ($, e, next) => {
    // A question is for the user to answer in chat: never fold it away.
    if (asksUser(e.props.text) || (await read($, reveal))) return next(e)
    const list = await read($, hidden)
    const isHidden = list.includes(e.requestId) || list.includes(textKey(e.props.text))
    if (!isHidden) return next(e)
    const { Box } = $.ui.resolve(e)
    return <Box />
  })

  on('ui.render', { component: 'ToolUse' }, async ($, e, next) => {
    if (await read($, reveal)) return next(e)
    const isHidden = (await read($, hidden)).includes(e.props.tool_use_id)
    if (!isHidden) return next(e)
    const { Box } = $.ui.resolve(e)
    return <Box />
  })

  on('ui.render', { component: 'ToolResult' }, async ($, e, next) => {
    if (await read($, reveal)) return next(e)
    if (!(await read($, hidden)).includes(e.props.tool_use_id)) return next(e)
    const { Box } = $.ui.resolve(e)
    return <Box />
  })

  on('ui.render', { component: 'ToolGroup' }, async ($, e, next) => {
    if (await read($, reveal)) return next(e)
    const ids = e.props.calls.map((c) => c.tool_use_id)
    if (!ids.length || ids.some((id) => !id)) return next(e)
    const list = await read($, hidden)
    if (!ids.every((id) => list.includes(id!))) return next(e)
    const { Box } = $.ui.resolve(e)
    return <Box />
  })
}
