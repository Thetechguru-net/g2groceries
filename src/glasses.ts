// Glasses UI.
//
// Long lists use the text-container technique from g2-long-lists-v1.md rather
// than the 20-item native list container:
//   - a blank full-screen text container captures all gestures,
//   - the visible body is a non-capturing text container showing only the rows
//     that fit, redrawn with textContainerUpgrade on every swipe,
//   - every row is cut to one line by pixel width (pretext),
//   - one update is in flight at a time; only the latest screen is sent.
//
// Gestures
//   Lists screen:  swipe = move, press = open list, double press = exit
//   Items screen:  swipe = move, long press = check / uncheck,
//                  double press = jump to the next category, cycling through
//                  the crossed-off section back to the first category
//   Add item:      push-to-talk: hold = listen, release = add what was said
//                  to the open list; double press = back to the list and sync
//   Menu:          Add item, Sync all, All lists
import {
  CreateStartUpPageContainer, MenuContainerProperty, MenuItemProperty, OsEventTypeList, TextContainerProperty,
  TextContainerUpgrade, type EvenAppBridge, type EvenHubEvent,
} from '@evenrealities/even_hub_sdk'
import { pxTruncate } from '@evenrealities/pretext'
import type { Item, ListData } from './api'
import * as store from './store'
import { state } from './store'
import * as voice from './voice'
import { log } from './log'

const X = 16
const WIDTH = 544            // 576 canvas minus 16 px side margins
const LINE = 27              // body line height in px
const HEADER_H = 32
const BODY_Y = 36
const ROWS = 9               // floor((288 - BODY_Y) / LINE)
const BODY_H = ROWS * LINE
const SEL = '> '             // '> ' and 3 spaces are both 15 px wide
const NOSEL = '   '
const MARK_W = 15

const ID_EVENTS = 99
const ID_HEADER = 1
const ID_BODY = 2

const MENU_SYNC = 1
const MENU_LISTS = 2
const MENU_ADD = 3

type Row =
  | { kind: 'heading'; text: string }
  | { kind: 'item'; id: string; text: string }

// ---------------------------------------------------------------- rows

function itemText(item: Item): string {
  const box = item.crossedOff ? '■ ' : '□ '
  return box + item.value + (item.note ? ` (${item.note})` : '')
}

/** Unchecked items grouped under category headings, then checked items newest first. */
export function buildItemRows(list: ListData): Row[] {
  const catOrder = new Map(list.categories.map((c, i) => [c.id, i]))
  const catName = new Map(list.categories.map((c) => [c.id, c.name]))
  const byName = (a: Item, b: Item) => a.value.localeCompare(b.value, undefined, { sensitivity: 'base' })

  const groups = new Map<string, Item[]>()
  for (const item of list.items) {
    if (item.crossedOff) continue
    const key = item.categoryId && catName.has(item.categoryId) ? item.categoryId : ''
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key)!.push(item)
  }
  const keys = [...groups.keys()].sort((a, b) =>
    (a === '' ? Infinity : catOrder.get(a)!) - (b === '' ? Infinity : catOrder.get(b)!))

  const rows: Row[] = []
  for (const key of keys) {
    rows.push({ kind: 'heading', text: `─ ${key ? catName.get(key) : 'Uncategorized'} ─` })
    for (const item of groups.get(key)!.sort(byName)) rows.push({ kind: 'item', id: item.id, text: itemText(item) })
  }

  // Items crossed off on this device carry a timestamp and come first, newest
  // first; items crossed off elsewhere keep OurGroceries' order after them.
  const serverIndex = new Map(list.items.map((it, i) => [it.id, i]))
  const checked = list.items.filter((i) => i.crossedOff).sort((a, b) =>
    (state.checkedAt[b.id] ?? 0) - (state.checkedAt[a.id] ?? 0)
    || serverIndex.get(a.id)! - serverIndex.get(b.id)!)
  if (checked.length) {
    rows.push({ kind: 'heading', text: `─ Crossed off (${checked.length}) ─` })
    for (const item of checked) rows.push({ kind: 'item', id: item.id, text: itemText(item) })
  }
  return rows
}

function listRows(): Row[] {
  return state.lists.map((l) => ({
    kind: 'item' as const,
    id: l.id,
    text: l.activeCount != null ? `${l.name} (${l.activeCount})` : l.name,
  }))
}

// ---------------------------------------------------------------- view state

let bridge: EvenAppBridge
let rows: Row[] = []
let selected = -1            // index into rows; always an item row, or -1 if none
let offset = 0
let selectedId: string | null = null
let screen: 'signedOut' | 'lists' | 'items' | 'add' = 'signedOut'

/** Add-item screen: what it is doing, what it heard, and what it has added this visit. */
const add = {
  phase: 'ready' as 'listening' | 'recognising' | 'adding' | 'ready',
  heard: '',
  message: '',
  added: [] as string[],
  /** An add request still in flight, so finishing can wait for it before syncing. */
  pending: null as Promise<void> | null,
}

const firstItem = (from: number, dir: 1 | -1): number => {
  for (let i = from; i >= 0 && i < rows.length; i += dir) if (rows[i].kind === 'item') return i
  return -1
}

/** Rebuild rows from state, keeping the selection on the same item if it still exists. */
function rebuildRows(keepIndex = false): void {
  // The add screen has no rows; leave the list's rows and selection for the return.
  if (screen === 'add') return
  const prev = selected
  rows = screen === 'items' && state.list ? buildItemRows(state.list)
    : screen === 'lists' ? listRows()
    : []
  let idx = keepIndex ? -1 : rows.findIndex((r) => r.kind === 'item' && r.id === selectedId)
  if (idx < 0) {
    const start = Math.min(Math.max(prev, 0), rows.length - 1)
    idx = firstItem(start, 1)
    if (idx < 0) idx = firstItem(start, -1)
  }
  select(idx)
}

function select(idx: number): void {
  selected = idx
  const row = rows[idx]
  selectedId = row?.kind === 'item' ? row.id : null
}

function move(delta: 1 | -1): void {
  const next = firstItem(selected + delta, delta)
  if (next >= 0) select(next)
}

// ---------------------------------------------------------------- render

function statusText(): string {
  const n = store.pendingCount()
  const unsynced = n ? `${n} unsynced` : ''
  switch (state.status) {
    case 'syncing': return 'Syncing…'
    case 'offline': return unsynced ? `Offline · ${unsynced}` : 'Offline'
    case 'error': return state.message
    default: return unsynced
  }
}

function renderHeader(): string {
  const title = screen === 'items' ? state.list?.name || 'List'
    : screen === 'add' ? `Add to ${state.list?.name || 'list'}`
    : 'G2Groceries'
  const status = statusText()
  return pxTruncate(status ? `${title}  ·  ${status}` : title, WIDTH)
}

function renderBody(): string {
  if (screen === 'signedOut') return 'Sign in on your phone to\nload your OurGroceries lists.'
  if (screen === 'add') return renderAdd()
  if (!rows.length) {
    if (state.status === 'syncing') return 'Loading…'
    return screen === 'lists' ? 'No lists found.' : 'This list is empty.'
  }

  // Scroll just enough to keep the selection visible; when scrolling up onto
  // the first item of a category, bring its heading into view too.
  if (selected >= 0) {
    if (selected < offset) offset = selected
    if (selected >= offset + ROWS) offset = selected - ROWS + 1
    if (offset === selected && offset > 0 && rows[offset - 1].kind === 'heading') offset--
  }
  offset = Math.max(0, Math.min(offset, rows.length - ROWS))
  if (firstItem(0, 1) === selected) offset = 0

  return rows.slice(offset, offset + ROWS).map((row, i) => {
    if (row.kind === 'heading') return pxTruncate(row.text, WIDTH)
    return (offset + i === selected ? SEL : NOSEL) + pxTruncate(row.text, WIDTH - MARK_W)
  }).join('\n')
}

function renderAdd(): string {
  const lines: string[] = []
  if (add.phase === 'listening') {
    lines.push('Listening… release to add.')
    if (add.heard) lines.push(`"${add.heard}"`)
  } else if (add.phase === 'recognising') {
    lines.push('Recognising…')
    if (add.heard) lines.push(`"${add.heard}"`)
  } else if (add.phase === 'adding') {
    lines.push(`Adding "${add.heard}"…`)
  } else {
    if (add.message) lines.push(add.message, '')
    lines.push('Hold and say an item.', 'Double-tap to finish.')
  }
  if (add.added.length) {
    // The most recent items, one per line, as many as fit below the prompt.
    lines.push('', `Added (${add.added.length}):`)
    const room = Math.max(1, ROWS - lines.length)
    for (const item of add.added.slice(-room)) lines.push(`  ${item}`)
  }
  return lines.map((line) => pxTruncate(line, WIDTH)).join('\n')
}

let busy = false
let dirty = false
let sentHeader = ''
let sentBody = ''

/** Send the current screen; while an update is in flight, keep only the latest. */
async function update(): Promise<void> {
  if (busy) { dirty = true; return }
  busy = true
  try {
    do {
      dirty = false
      const header = renderHeader()
      const body = renderBody()
      if (header !== sentHeader) {
        sentHeader = header
        await bridge.textContainerUpgrade(new TextContainerUpgrade({
          containerID: ID_HEADER, containerName: 'header', content: header,
        })).catch(() => false)
      }
      if (body !== sentBody) {
        sentBody = body
        await bridge.textContainerUpgrade(new TextContainerUpgrade({
          containerID: ID_BODY, containerName: 'body', content: body,
        })).catch(() => false)
      }
    } while (dirty)
  } finally {
    busy = false
  }
}

// ---------------------------------------------------------------- navigation

function show(next: typeof screen): void {
  // Going to and from the add screen keeps the list's selection and scroll.
  const toOrFromAdd = next === 'add' || screen === 'add'
  if (next !== screen && !toOrFromAdd) { selected = -1; selectedId = null; offset = 0 }
  screen = next
  rebuildRows()
  void update()
}

function syncScreenWithState(): void {
  if (!state.creds) return show('signedOut')
  if (screen === 'signedOut') return show(state.list ? 'items' : 'lists')
  if ((screen === 'items' || screen === 'add') && !state.list) {
    voice.cancel()
    return show('lists')
  }
  rebuildRows()
  void update()
}

async function openSelected(): Promise<void> {
  const row = rows[selected]
  if (row?.kind !== 'item') return
  const pending = store.openList(row.id)
  show('items')
  await pending
}

async function backToLists(): Promise<void> {
  voice.cancel()
  const listId = state.list?.id
  if (listId) await store.clearCrossedOff(listId)
  store.closeList()
  show('lists')
  void store.refreshLists()
}

function toggleSelected(): void {
  const row = rows[selected]
  if (row?.kind !== 'item') return
  // The item jumps to the other section; keep the cursor on the same row
  // position so the next item can be checked straight away.
  const keep = selected
  void store.toggleItem(row.id)
  selected = keep
  rebuildRows(true)
  void update()
}

/** Select the first item under the next heading, wrapping to the first heading after the last. */
function jumpToNextSection(): void {
  const next = rows.findIndex((row, i) => i > selected && row.kind === 'heading')
  const heading = next < 0 ? 0 : next
  const index = firstItem(heading, 1)
  if (index < 0) return
  select(index)
  offset = heading // show the section from its heading rather than at the bottom of the screen
  void update()
}

// ---------------------------------------------------------------- add item

/** Open the add screen for the current list; listening waits for a long press. */
function startAdding(): void {
  if (screen !== 'items' || !state.list) return
  add.added = []
  add.heard = ''
  add.message = state.sonioxKey ? '' : 'Add a Soniox API key on your phone first (Voice input).'
  add.phase = 'ready'
  show('add')
}

/** While the press is held, listen; on release, add what was said to the list. */
async function listenForItem(): Promise<void> {
  const list = state.list
  if (screen !== 'add' || !list || add.phase !== 'ready') return
  if (!state.sonioxKey) {
    add.message = 'Add a Soniox API key on your phone first (Voice input).'
    void update()
    return
  }
  add.phase = 'listening'
  add.heard = ''
  add.message = ''
  void update()

  let text = ''
  try {
    text = cleanItem(await voice.listen(state.sonioxKey, {
      onPartial: (heard) => {
        add.heard = heard
        void update()
      },
    }))
  } catch (err) {
    add.phase = 'ready'
    add.message = (err as Error)?.message || 'Voice input failed.'
    void update()
    return
  }
  if (screen !== 'add') return // left while listening

  if (!text) {
    add.phase = 'ready'
    add.message = "Didn't catch that."
    void update()
    return
  }

  add.phase = 'adding'
  add.heard = text
  void update()
  add.pending = store.addItem(list.id, text).then(() => {
    add.added.push(text)
    add.message = `Added "${text}".`
  }, (err) => {
    log.error(`add item failed: ${(err as Error)?.message}`)
    add.message = `Couldn't add "${text}": ${(err as Error)?.message || 'error'}`
  })
  await add.pending
  add.pending = null
  add.phase = 'ready'
  void update()
}

/** The press was released: stop listening and wait for the final text. */
function releaseListening(): void {
  if (add.phase !== 'listening') return
  add.phase = 'recognising'
  voice.release()
  void update()
}

/** "milk." → "Milk": drop the sentence punctuation speech recognition adds. */
function cleanItem(text: string): string {
  const t = text.trim().replace(/[.!?,;:]+$/, '').trim()
  return t ? t[0].toUpperCase() + t.slice(1) : ''
}

/** Leave the add screen and sync the list, once any add still being sent has finished. */
async function finishAdding(): Promise<void> {
  voice.cancel()
  show('items')
  await add.pending
  await store.syncAll()
}

// ---------------------------------------------------------------- events

function eventType(event: EvenHubEvent): number | undefined {
  // Protobuf drops zero values, so a missing eventType means CLICK_EVENT (0).
  if (event.textEvent) return event.textEvent.eventType ?? OsEventTypeList.CLICK_EVENT
  if (event.sysEvent) return event.sysEvent.eventType ?? OsEventTypeList.CLICK_EVENT
  return undefined
}

function onEvent(event: EvenHubEvent): void {
  if (event.audioEvent) {
    voice.handleAudio(event.audioEvent.audioPcm)
    return
  }

  if (event.menuItemClickEvent) {
    const id = event.menuItemClickEvent.itemID
    if (id === MENU_ADD) startAdding()
    else if (id === MENU_SYNC) void store.syncAll()
    else if (id === MENU_LISTS && (screen === 'items' || screen === 'add')) void backToLists()
    return
  }

  if (screen === 'add') {
    const type = eventType(event)
    if (type === OsEventTypeList.LONG_PRESS_EVENT) void listenForItem()
    else if (type === OsEventTypeList.LONG_PRESS_RELEASE_EVENT) releaseListening()
    else if (type === OsEventTypeList.DOUBLE_CLICK_EVENT) void finishAdding()
    else if (type === OsEventTypeList.FOREGROUND_EXIT_EVENT) voice.cancel()
    else if (type === OsEventTypeList.FOREGROUND_ENTER_EVENT) {
      sentHeader = sentBody = ''
      void update()
    }
    return
  }

  const type = eventType(event)
  switch (type) {
    case OsEventTypeList.SCROLL_TOP_EVENT:
    case OsEventTypeList.SCROLL_BOTTOM_EVENT:
      if (screen === 'signedOut') return
      move(type === OsEventTypeList.SCROLL_TOP_EVENT ? -1 : 1)
      void update()
      return

    case OsEventTypeList.CLICK_EVENT:
      if (screen === 'lists') void openSelected()
      return

    case OsEventTypeList.LONG_PRESS_EVENT:
      if (screen === 'items') toggleSelected()
      return

    case OsEventTypeList.DOUBLE_CLICK_EVENT:
      if (screen === 'items') jumpToNextSection()
      else void bridge.shutDownPageContainer(1) // system exit confirmation
      return

    case OsEventTypeList.FOREGROUND_ENTER_EVENT:
      sentHeader = sentBody = '' // the host may have redrawn; resend everything
      void update()
      if (state.creds && store.pendingCount()) void store.flushPending()
      return
  }
}

// ---------------------------------------------------------------- startup

export async function start(b: EvenAppBridge): Promise<void> {
  bridge = b
  voice.useBridge(b)
  screen = state.creds ? 'lists' : 'signedOut'
  rebuildRows()
  sentHeader = renderHeader()
  sentBody = renderBody().slice(0, 900) // 1,000-char limit at page creation

  await bridge.createStartUpPageContainer(new CreateStartUpPageContainer({
    containerTotalNum: 3,
    textObject: [
      // Invisible full-screen layer that receives every gesture. The visible
      // containers must not capture, or the firmware scrolls them itself.
      new TextContainerProperty({
        xPosition: 0, yPosition: 0, width: 576, height: 288, paddingLength: 0, borderWidth: 0,
        containerID: ID_EVENTS, containerName: 'events', isEventCapture: 1, content: ' ',
      }),
      new TextContainerProperty({
        xPosition: X, yPosition: 0, width: WIDTH, height: HEADER_H, paddingLength: 0, borderWidth: 0,
        containerID: ID_HEADER, containerName: 'header', isEventCapture: 0, content: sentHeader,
      }),
      new TextContainerProperty({
        xPosition: X, yPosition: BODY_Y, width: WIDTH, height: BODY_H, paddingLength: 0, borderWidth: 0,
        containerID: ID_BODY, containerName: 'body', isEventCapture: 0, content: sentBody,
      }),
    ],
    menuObject: new MenuContainerProperty({
      menuItems: [
        new MenuItemProperty({ itemID: MENU_ADD, itemName: 'Add item' }),
        new MenuItemProperty({ itemID: MENU_SYNC, itemName: 'Sync all' }),
        new MenuItemProperty({ itemID: MENU_LISTS, itemName: 'All lists' }),
      ],
    }),
  }))

  bridge.onEvenHubEvent(onEvent)
  store.subscribe(syncScreenWithState)
  void update()
}
