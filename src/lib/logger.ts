/**
 * Structured JSON-lines logger. Every line is one JSON object:
 *   {"ts":"...","level":"info","event":"pet.run.start","msg":"...", ...fields}
 * Secret-looking fields and values are redacted before printing.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export interface LogFields {
  [key: string]: unknown
}

const SECRET_KEY = /(private|secret|token|password|passphrase|mnemonic|api[_-]?key|authorization)/i
const HEX_PRIVATE_KEY = /0x[0-9a-fA-F]{64}/g
const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 }

function minLevel(): LogLevel {
  const raw = (process.env.LOG_LEVEL || 'info').toLowerCase()
  return raw === 'debug' || raw === 'warn' || raw === 'error' ? raw : 'info'
}

/**
 * Redact 32-byte hex that is labelled as a key/secret. Tx hashes are also
 * 32 bytes, so unlabelled hex is left alone; keys are never logged by design.
 */
export function redactString(value: string): string {
  return value.replace(HEX_PRIVATE_KEY, (m, offset: number, str: string) => {
    const before = str.slice(Math.max(0, offset - 32), offset).toLowerCase()
    return /(private|secret|key)/.test(before) ? '0x[redacted]' : m
  })
}

export function redactFields(fields: LogFields | undefined): LogFields {
  const out: LogFields = {}
  if (!fields) return out
  for (const [k, v] of Object.entries(fields)) {
    if (SECRET_KEY.test(k)) {
      out[k] = '[redacted]'
    } else if (typeof v === 'string') {
      out[k] = redactString(v)
    } else if (v instanceof Error) {
      out[k] = redactString(v.message)
    } else if (typeof v === 'bigint') {
      out[k] = v.toString()
    } else {
      out[k] = v
    }
  }
  return out
}

export type LogSink = (line: string, level: LogLevel) => void

const defaultSink: LogSink = (line, level) => {
  if (level === 'error' || level === 'warn') process.stderr.write(line + '\n')
  else process.stdout.write(line + '\n')
}

let sink: LogSink = defaultSink

/** Test hook: capture log lines. Pass null to restore stdout/stderr. */
export function setLogSink(next: LogSink | null): void {
  sink = next ?? defaultSink
}

export function log(level: LogLevel, event: string, msg: string, fields?: LogFields): void {
  if (LEVEL_ORDER[level] < LEVEL_ORDER[minLevel()]) return
  const entry = {
    ts: new Date().toISOString(),
    level,
    event,
    msg: redactString(msg),
    ...redactFields(fields),
  }
  let line: string
  try {
    line = JSON.stringify(entry)
  } catch {
    line = JSON.stringify({ ts: entry.ts, level, event, msg: entry.msg })
  }
  sink(line, level)
}

export const logger = {
  debug: (event: string, msg: string, fields?: LogFields) => log('debug', event, msg, fields),
  info: (event: string, msg: string, fields?: LogFields) => log('info', event, msg, fields),
  warn: (event: string, msg: string, fields?: LogFields) => log('warn', event, msg, fields),
  error: (event: string, msg: string, fields?: LogFields) => log('error', event, msg, fields),
}
