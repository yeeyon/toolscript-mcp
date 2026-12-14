// Opt-in host timings only. Do not enable SDK instrumentation or propagate trace context to MCP peers.
import { randomBytes } from 'node:crypto'
import { Agent, request } from 'node:http'

export type Timing =
  | 'toolscript.server.wake'
  | 'toolscript.broker.attach'
  | 'toolscript.call.queue'
  | 'toolscript.tool.call'
type Outcome = 'ok' | 'error' | 'cancelled' | 'input_required'
type Finish = (outcome: Outcome) => void
type Span = {
  name: Timing
  traceId: string
  spanId: string
  kind: 1
  startTimeUnixNano: string
  endTimeUnixNano: string
  attributes: [{ key: 'toolscript.outcome'; value: { stringValue: Outcome } }]
  status: { code: 0 | 1 | 2 }
}

const MAX_PENDING = 128
const BATCH_MS = 50
const TIMEOUT_MS = 1000

/** Only numeric IPv4 loopback with a valid port and the standard OTLP/HTTP traces path. */
export const localTracePort = (endpoint?: string): number | undefined => {
  const port =
    endpoint === undefined ? undefined : /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/v1\/traces$/.exec(endpoint)?.[1]
  return port !== undefined && Number(port) <= 65_535 && endpoint?.endsWith('/v1/traces') ? Number(port) : undefined
}

const exporter = (port: number) => {
  const pending: Span[] = []
  // An explicit agent does not inherit the global agent's environment proxy.
  const agent = new Agent({ keepAlive: false })
  let scheduled = false
  let sending = false

  const schedule = () => {
    if (scheduled || sending || pending.length === 0) return
    scheduled = true
    setTimeout(() => {
      scheduled = false
      sending = true
      const spans = pending.splice(0)
      let deadline: ReturnType<typeof setTimeout> | undefined
      const done = () => {
        clearTimeout(deadline)
        sending = false
        schedule()
      }
      try {
        const body = JSON.stringify({
          resourceSpans: [
            {
              resource: { attributes: [{ key: 'service.name', value: { stringValue: 'toolscript-mcp' } }] },
              scopeSpans: [{ scope: { name: 'toolscript.performance' }, spans }],
            },
          ],
        })
        const req = request(
          {
            hostname: '127.0.0.1',
            port,
            path: '/v1/traces',
            method: 'POST',
            agent,
            headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
          },
          res => {
            // No need to read a collector's response body; never follow redirects or retry this batch.
            res.on('error', () => {})
            res.destroy()
          },
        )
        req.once('error', () => {})
        req.once('close', done)
        req.once('socket', socket => socket.unref())
        deadline = setTimeout(() => req.destroy(), TIMEOUT_MS)
        deadline.unref()
        req.end(body)
      } catch {
        done()
      }
    }, BATCH_MS).unref()
  }

  return (span: Span) => {
    if (pending.length === MAX_PENDING) return
    pending.push(span)
    schedule()
  }
}

const port = localTracePort(process.env.TOOLSCRIPT_OTEL_ENDPOINT)
const submit = port === undefined ? undefined : exporter(port)

export const beginTiming = (name: Timing): Finish | undefined => {
  if (submit === undefined) return undefined
  const started = BigInt(Date.now()) * 1_000_000n
  const ticks = process.hrtime.bigint()
  return outcome => {
    try {
      const ended = started + (process.hrtime.bigint() - ticks)
      submit({
        name,
        traceId: randomBytes(16).toString('hex'),
        spanId: randomBytes(8).toString('hex'),
        kind: 1,
        startTimeUnixNano: String(started),
        endTimeUnixNano: String(ended),
        attributes: [{ key: 'toolscript.outcome', value: { stringValue: outcome } }],
        status: { code: outcome === 'ok' ? 1 : outcome === 'error' ? 2 : 0 },
      })
    } catch {
      // Telemetry never changes the result of a request.
    }
  }
}
