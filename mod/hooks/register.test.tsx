import { expect, test } from 'claude-code/testing'

import { asksUser, line, parseNotices } from './register'

const CLI = 'bun ~/Dev/live-markdown/cli.ts'
const COMMENT = `[Live Markdown at localhost:3070] New comment on docs/plan.md (t_1): "tighten this". Details: \`${CLI} event ev_a1\``
const TWO = [
  '[Live Markdown at localhost:3070]',
  `New reply on docs/plan.md (t_1): "thanks". Details: \`${CLI} event ev_b2\``,
  `The user edited docs/plan.md directly (+2 -1 lines). Details: \`${CLI} event ev_c3\``,
].join('\n')

test('notices are read one per line, with kind, file and event id', () => {
  expect(parseNotices(COMMENT)).toEqual([{ kind: 'comments', file: 'docs/plan.md', id: 'ev_a1' }])
  expect(parseNotices(TWO).map((n) => n.kind)).toEqual(['replies', 'userEdits'])
  expect(parseNotices('please tighten this')).toEqual([])
})

test('a reply that asks the user something is told apart from one that does not', () => {
  expect(asksUser('Should I update the tests as well?')).toBe(true)
  expect(asksUser("Want me to apply this to the other docs too? Let me know.")).toBe(true)
  expect(asksUser('Done (see **why?**).')).toBe(true)
  expect(asksUser('Done.')).toBe(false)
  expect(asksUser('Linked https://example.com/a?b=1 in the doc.')).toBe(false)
})

test('a run line counts both sides', () => {
  const run = {
    id: 'ev_a1',
    lead: ['ev_a1'],
    files: ['docs/plan.md'],
    counts: {
      comments: 2, replies: 1, thumbs: 0, userEdits: 1, asks: 0, lost: 0,
      claudeEdits: 3, claudeReplies: 1, claudeDone: 2, claudeResolved: 0, claudeThreads: 0,
    },
  }
  expect(line(run, false)).toBe(
    'Live Markdown · plan.md · 2 comments, 1 reply, 1 edit by you · Claude: 3 edits, 1 reply, 2 ✓',
  )
})

test('an editor turn folds into its notice row; a typed turn stays', async ($, on) => {
  on('tool.call', () => ({ result: {} }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))

  // An editor turn: the notice, an Edit, a done, a short reply.
  await $.prompt.submit({ text: COMMENT, origin: { kind: 'peer' }, wait: true })
  await $.turn.start({ text: COMMENT, turnId: 'turn-1' })
  await $.tool.call({ tool: 'Edit', file_path: '/x/docs/plan.md', old_string: 'a', new_string: 'b' })
  await $.tool.call({ tool: 'Bash', command: `${CLI} done t_1` })
  await $.session.append({
    message: { type: 'assistant', role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
    door: 'response',
    origin: { kind: 'model', model: 'm' },
    uuid: 'msg-ack',
  } as never)
  await $.turn.complete({ turnId: 'turn-1', answer: 'Done.', durationMs: 1, isAborted: false, reason: 'answer' })

  for (const surface of ['terminal', 'desktop'] as const) {
    const lead = await $.ui.mount({
      plugin: 'live-markdown-status',
      surface,
      component: 'UserMessage',
      requestId: 'msg-notice',
      props: { text: COMMENT, origin: { kind: 'peer' }, isExpanded: false },
    } as never)
    expect(await lead.keepsBeneath()).toBe(false)
    expect(await lead.find({ type: 'Text' })).toBeUndefined()
    await lead.unmount()

    const ack = await $.ui.mount({
      plugin: 'live-markdown-status',
      surface,
      component: 'AssistantMessage',
      requestId: 'msg-ack',
      props: { text: 'Done.', isFirstOfReply: true },
    } as never)
    expect(await ack.keepsBeneath()).toBe(false)
    await ack.unmount()
  }

  // A typed turn: its rows stay, and the next notice opens a new run.
  await $.prompt.submit({ text: 'what changed?', origin: { kind: 'composer' }, wait: true })
  await $.turn.start({ text: 'what changed?', turnId: 'turn-2' })
  await $.session.append({
    message: { type: 'assistant', role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
    door: 'response',
    origin: { kind: 'model', model: 'm' },
    uuid: 'msg-answer',
  } as never)
  await $.turn.complete({ turnId: 'turn-2', answer: 'Done.', durationMs: 1, isAborted: false, reason: 'answer' })

  const answer = await $.ui.mount({
    plugin: 'live-markdown-status',
    surface: 'desktop',
    component: 'AssistantMessage',
    requestId: 'msg-answer',
    props: { text: 'Done.', isFirstOfReply: true },
  } as never)
  expect(await answer.keepsBeneath()).toBe(true)
  await answer.unmount()

  await $.prompt.submit({ text: TWO, origin: { kind: 'peer' }, wait: true })
  const second = await $.ui.mount({
    plugin: 'live-markdown-status',
    surface: 'desktop',
    component: 'UserMessage',
    requestId: 'msg-two',
    props: { text: TWO, origin: { kind: 'peer' }, isExpanded: false },
  } as never)
  expect(await second.keepsBeneath()).toBe(false)
  await second.unmount()
})

test('the row above the prompt shows the run under way, until the user types', async ($, on) => {
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))

  const BAND = {
    plugin: 'live-markdown-status',
    surface: 'desktop',
    component: 'AbovePrompt',
    props: { hasSurvey: false, bodyColumns: 80 },
  } as never

  await $.prompt.submit({ text: COMMENT, origin: { kind: 'peer' }, wait: true })
  await $.turn.start({ text: COMMENT, turnId: 'turn-1' })
  const band = await $.ui.mount(BAND)
  expect((await band.find({ type: 'Text' }))?.text).toBe('Live Markdown · plan.md · 1 comment · working…')
  await band.unmount()

  await $.prompt.submit({ text: 'thanks', origin: { kind: 'composer' }, wait: true })
  await $.turn.start({ text: 'thanks', turnId: 'turn-2' })
  const after = await $.ui.mount(BAND)
  expect(await after.keepsBeneath()).toBe(true)
  await after.unmount()
})

test('an editor notice is taken before it is queued and submitted as the mod\'s prompt', async ($, on) => {
  const submitted: string[] = []
  on('prompt.submit', (_, e) => (submitted.push(e.text), { text: e.text }))
  on('session.receive', (_, e) => ({ text: e.text }))

  const taken = await $.session.receive({ origin: { kind: 'peer' }, text: COMMENT })
  expect(taken).toEqual({ consumed: 'relayed as a live-markdown-status prompt' })
  for (let i = 0; i < 50 && !submitted.length; i++) await Promise.resolve()
  expect(submitted).toEqual([COMMENT])

  const other = await $.session.receive({ origin: { kind: 'peer' }, text: 'hello from another session' })
  expect(other).toEqual({ text: 'hello from another session' })
})
