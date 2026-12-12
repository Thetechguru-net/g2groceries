// Voice capture for adding items: streams the glasses microphone to Soniox
// real-time speech-to-text and reports one utterance at a time.
//
// One listen() call = one utterance. Soniox's endpoint detection marks the end
// of speech with a final "<end>" token; the finalized text before it is the
// item. The microphone and the WebSocket are both closed after every
// utterance, so nothing is captured between items.
import { AudioInputSource, type EvenAppBridge } from '@evenrealities/even_hub_sdk'
import { log } from './log'

const SONIOX_URL = 'wss://stt-rt.soniox.com/transcribe-websocket'
const MODEL = 'stt-rt-v6'
/** Give up if nothing usable was heard in this long. */
const LISTEN_TIMEOUT_MS = 15_000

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

/** Stop listening without a result; the pending listen() resolves to ''. */
export function cancel(): void {
  active?.finish('')
}

/**
 * Listen for one utterance and resolve with its text ('' if nothing was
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
  private done = false
  private timer: ReturnType<typeof setTimeout>

  constructor(private bridge: EvenAppBridge, apiKey: string, private callbacks: ListenCallbacks) {
    this.result = new Promise((resolve, reject) => { this.resolve = resolve; this.reject = reject })
    this.timer = setTimeout(() => {
      log.info('voice: no speech before timeout')
      this.finish('')
    }, LISTEN_TIMEOUT_MS)

    // Browsers can't set an Authorization header on a WebSocket; Soniox
    // accepts the key as the second entry of the protocols list instead.
    this.ws = new WebSocket(SONIOX_URL, ['soniox-api-key', apiKey])
    this.ws.binaryType = 'arraybuffer'
    this.ws.onopen = () => this.onOpen()
    this.ws.onmessage = (e) => this.onMessage(e.data)
    this.ws.onerror = () => this.fail(new Error('Could not reach Soniox'))
    this.ws.onclose = (e) => {
      if (!this.done) this.fail(new Error(`Soniox closed the connection (${e.code}${e.reason ? `: ${e.reason}` : ''})`))
    }

    log.info('voice: listening')
    // Start the microphone straight away and queue audio until the socket opens,
    // so the first word isn't lost while connecting.
    void bridge.audioControl(true, AudioInputSource.Glasses).then((ok) => {
      if (!ok) this.fail(new Error('Could not start the glasses microphone'))
    }, (err) => this.fail(err instanceof Error ? err : new Error(String(err))))
  }

  send(bytes: Uint8Array): void {
    if (this.done || !bytes.length) return
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(bytes)
    else this.queued.push(bytes)
  }

  private onOpen(): void {
    this.ws.send(JSON.stringify({
      model: MODEL,
      audio_format: 'pcm_s16le',
      sample_rate: 16000,
      num_channels: 1,
      language_hints: ['en'],
      enable_endpoint_detection: true,
      max_endpoint_delay_ms: 1000,
    }))
    for (const bytes of this.queued) this.ws.send(bytes)
    this.queued = []
  }

  private onMessage(data: unknown): void {
    if (typeof data !== 'string') return
    let msg: {
      tokens?: { text: string; is_final: boolean }[]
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
    let provisional = ''
    for (const token of msg.tokens ?? []) {
      if (token.text === '<end>') {
        this.finish(this.finalText)
        return
      }
      if (token.is_final) this.finalText += token.text
      else provisional += token.text
    }
    this.callbacks.onPartial((this.finalText + provisional).trim())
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
    void this.bridge.audioControl(false).catch(() => false)
    try {
      // An empty text frame tells Soniox the audio has ended.
      if (this.ws.readyState === WebSocket.OPEN) this.ws.send('')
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
