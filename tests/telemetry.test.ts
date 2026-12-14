import assert from 'node:assert/strict'
import { test } from 'node:test'
import { localTracePort } from '../src/host/telemetry.ts'

test('telemetry accepts only the opted-in numeric loopback OTLP HTTP endpoint', () => {
  assert.equal(localTracePort('http://127.0.0.1:4318/v1/traces'), 4318)
  assert.equal(localTracePort('http://127.0.0.1:65535/v1/traces'), 65535)
  for (const endpoint of [
    undefined,
    '',
    'http://127.0.0.1:0/v1/traces',
    'http://127.0.0.1:65536/v1/traces',
    'http://127.0.0.1:4318/v1/traces\n',
    'http://127.0.0.1:4318/v1/traces?key=example',
    'http://127.0.0.1:4318/v1/traces/other',
    'http://127.0.0.1:4318@collector.example/v1/traces',
    'https://127.0.0.1:4318/v1/traces',
    'http://localhost:4318/v1/traces',
    'http://collector.example:4318/v1/traces',
    'http://[::1]:4318/v1/traces',
  ])
    assert.equal(localTracePort(endpoint), undefined)
})
