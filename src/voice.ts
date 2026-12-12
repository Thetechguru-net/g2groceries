// Voice capture for adding items: push-to-talk over Soniox real-time
// speech-to-text.
//
// listen() opens the glasses microphone and streams it to Soniox; release()
// closes the microphone and tells Soniox the audio has ended. Soniox then
// finalizes everything said and sends a "finished" message, and listen()
// resolves with that text: one item per hold. The microphone and the
// WebSocket are both closed after every item, so nothing is captured between
// holds.
import { AudioInputSource, type EvenAppBridge } from '@evenrealities/even_hub_sdk'
import { log } from './log'

const SONIOX_URL = 'wss://stt-rt.soniox.com/transcribe-websocket'
const MODEL = 'stt-rt-v6'
/** Stop listening on its own if the press is held this long. */
const MAX_HOLD_MS = 30_000
/** After release, wait this long for Soniox's final text before using what we have. */
const FINISH_TIMEOUT_MS = 8_000

export interface ListenCallbacks {
  /** Text heard so far, finalized plus provisional; for live feedback. */
  onPartial(text: string): void
}

let bridge: EvenAppBridge | null = null
let active: Session | null = null

export function useBridge(b: EvenAppBridge): void {
  bridge = b
}

/** Feed glasses-microphone PCM (16 kHz s16le mono) to the active session. */
export function handleAudio(pcm: Uint8Array | number[] | string): void {
  active?.send(toBytes(pcm))
}

export const isListening = () => active !== null

/** The press was released: stop the microphone and let the pending listen() resolve with what was said. */
export function release(): void {
  active?.release()
}

/** Stop listening without a result; the pending listen() resolves to ''. */
export function cancel(): void {
  active?.finish('')
}

/**
 * Listen until release() and resolve with what was said ('' if nothing was
 * heard or it was cancelled). Rejects on a Soniox or microphone error.
 */
export function listen(apiKey: string, callbacks: ListenCallbacks): Promise<string> {
  if (!bridge) return Promise.reject(new Error('Glasses not connected'))
  active?.finish('')
  const session = new Session(bridge, apiKey, callbacks)
  active = session
  return session.result.finally(() => {
    if (active === session) active = null
  })
}

class Session {
  readonly result: Promise<string>
  private resolve!: (text: string) => void
  private reject!: (err: Error) => void
  private ws: WebSocket
  private queued: Uint8Array[] = []
  private finalText = ''
  private provisional = ''
  private released = false
  private done = false
  private timer: ReturnType<typeof setTimeout>

  constructor(private bridge: EvenAppBridge, apiKey: string, private callbacks: ListenCallbacks) {
    this.result = new Promise((resolve, reject) => { this.resolve = resolve; this.reject = reject })
    this.timer = setTimeout(() => {
      log.info('voice: held too long; stopping')
      this.release()
    }, MAX_HOLD_MS)

    // Browsers can't set an Authorization header on a WebSocket; Soniox
    // accepts the key as the second entry of the protocols list instead.
    this.ws = new WebSocket(SONIOX_URL, ['soniox-api-key', apiKey])
    this.ws.binaryType = 'arraybuffer'
    this.ws.onopen = () => this.onOpen()
    this.ws.onmessage = (e) => this.onMessage(e.data)
    this.ws.onerror = () => this.fail(new Error('Could not reach Soniox'))
    this.ws.onclose = (e) => {
      if (this.done) return
      // After release the server may close once it has sent everything; use what arrived.
      if (this.released) this.finish(this.finalText + this.provisional)
      else this.fail(new Error(`Soniox closed the connection (${e.code}${e.reason ? `: ${e.reason}` : ''})`))
    }

    log.info('voice: listening')
    // Start the microphone straight away and queue audio until the socket opens,
    // so the first word isn't lost while connecting.
    void bridge.audioControl(true, AudioInputSource.Glasses).then((ok) => {
      if (!ok) this.fail(new Error('Could not start the glasses microphone'))
    }, (err) => this.fail(err instanceof Error ? err : new Error(String(err))))
  }

  send(bytes: Uint8Array): void {
    if (this.done || this.released || !bytes.length) return
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(bytes)
    else this.queued.push(bytes)
  }

  release(): void {
    if (this.done || this.released) return
    this.released = true
    log.info('voice: released')
    void this.bridge.audioControl(false).catch(() => false)
    // An empty text frame tells Soniox the audio has ended. If the socket is
    // still connecting, onOpen sends it after the queued audio.
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send('')
    clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      log.warn('voice: no final result from Soniox; using what was heard')
      this.finish(this.finalText + this.provisional)
    }, FINISH_TIMEOUT_MS)
  }

  private onOpen(): void {
    // No endpoint detection: the item ends when the press is released, so a
    // pause mid-item doesn't cut it short.
    this.ws.send(JSON.stringify({
      model: MODEL,
      audio_format: 'pcm_s16le',
      sample_rate: 16000,
      num_channels: 1,
      language_hints: ['en'],
    }))
    for (const bytes of this.queued) this.ws.send(bytes)
    this.queued = []
    if (this.released) this.ws.send('')
  }

  private onMessage(data: unknown): void {
    if (typeof data !== 'string') return
    let msg: {
      tokens?: { text: string; is_final: boolean }[]
      finished?: boolean
      error_code?: number
      error_type?: string
      error_message?: string
    }
    try {
      msg = JSON.parse(data)
    } catch {
      return
    }
    if (msg.error_code || msg.error_message) {
      log.error(`voice: Soniox ${msg.error_code ?? ''} ${msg.error_type ?? ''}: ${msg.error_message ?? ''}`)
      this.fail(new Error(msg.error_code === 401 ? 'Soniox rejected the API key' : msg.error_message || 'Soniox error'))
      return
    }
    // Each response repeats the provisional (non-final) tail in full.
    this.provisional = ''
    for (const token of msg.tokens ?? []) {
      if (token.text.startsWith('<')) continue // control tokens such as <fin>
      if (token.is_final) this.finalText += token.text
      else this.provisional += token.text
    }
    if (msg.finished) {
      this.finish(this.finalText)
      return
    }
    this.callbacks.onPartial((this.finalText + this.provisional).trim())
  }

  private fail(err: Error): void {
    if (this.done) return
    log.error(`voice: ${err.message}`)
    this.stop()
    this.reject(err)
  }

  finish(text: string): void {
    if (this.done) return
    this.stop()
    log.info(`voice: heard "${text.trim()}"`)
    this.resolve(text.trim())
  }

  private stop(): void {
    this.done = true
    clearTimeout(this.timer)
    if (!this.released) void this.bridge.audioControl(false).catch(() => false)
    try {
      this.ws.close()
    } catch {
      // already closed
    }
  }
}

/** The host may deliver PCM as bytes, a number array, or base64 text. */
function toBytes(pcm: Uint8Array | number[] | string): Uint8Array {
  if (pcm instanceof Uint8Array) return pcm
  if (Array.isArray(pcm)) return Uint8Array.from(pcm)
  const bin = atob(pcm)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}
