import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'node:http'
import { downloadData } from '../lib/data-download.mjs'
import { bisSeries, downloadBis, prepareBis, bisBulkUrl } from '../lib/international-bis.mjs'

const url = 'https://api.worldbank.org/v2/country?format=json&per_page=400'
const quiet = { log() {} }

test('transient failures recover with backoff and preserve JSON and headers', async () => {
  const delays = [], logs = []
  let calls = 0
  const value = await downloadData(url, {
    json: true,
    headers: { 'User-Agent': 'WorldInflationLens/test' },
    log: line => logs.push(line),
    wait: async ms => { delays.push(ms) },
    fetchImpl: async (actualUrl, options) => {
      assert.equal(actualUrl, url)
      assert.equal(options.headers['User-Agent'], 'WorldInflationLens/test')
      if (++calls === 1) throw new DOMException('Timed out', 'TimeoutError')
      if (calls === 2) return new Response('Unavailable', { status: 503 })
      return Response.json([{ pages: 1 }, [{ id: 'USA' }]])
    },
  })
  assert.deepEqual(value, [{ pages: 1 }, [{ id: 'USA' }]])
  assert.deepEqual(delays, [2000, 4000])
  assert.ok(logs.some(line => line.includes('timeout 60000ms')))
  assert.ok(logs.some(line => line.includes('timeout 120000ms')))
  assert.ok(logs.some(line => line.includes('timeout 180000ms')))
  assert.ok(logs.some(line => line.includes(url) && line.includes('TimeoutError')))
})

test('persistent timeout reports URL, attempt count and original cause', async () => {
  const failure = new DOMException('The operation was aborted due to timeout', 'TimeoutError')
  let calls = 0
  await assert.rejects(downloadData(url, {
    ...quiet,
    wait: async () => {},
    fetchImpl: async () => { calls++; throw failure },
  }), error => {
    assert.ok(error.message.includes(url))
    assert.match(error.message, /after 3 attempt\(s\).*TimeoutError/)
    assert.equal(error.cause, failure)
    return true
  })
  assert.equal(calls, 3)
})

test('permanent HTTP errors stop immediately and cancel the body', async () => {
  let cancelled = false
  await assert.rejects(downloadData(url, {
    ...quiet,
    wait: async () => assert.fail('must not retry a 404'),
    fetchImpl: async () => new Response(new ReadableStream({ cancel() { cancelled = true } }), { status: 404 }),
  }), /after 1 attempt\(s\).*HTTP 404/)
  assert.equal(cancelled, true)
})

test('rate limits respect Retry-After', async () => {
  let calls = 0
  const delays = []
  assert.equal(await downloadData(url, {
    ...quiet,
    wait: async ms => { delays.push(ms) },
    fetchImpl: async () => ++calls === 1
      ? new Response('Rate limited', { status: 429, headers: { 'Retry-After': '10' } })
      : new Response('ok'),
  }), 'ok')
  assert.deepEqual(delays, [10000])
})

test('interrupted response bodies retry and preserve valid text', async () => {
  let calls = 0
  assert.equal(await downloadData('https://fred.stlouisfed.org/data/CPIAUCNS', {
    ...quiet,
    wait: async () => {},
    fetchImpl: async () => ++calls === 1
      ? new Response(new ReadableStream({ start(controller) { controller.error(new TypeError('terminated')) } }))
      : new Response('<table>official data</table>'),
  }), '<table>official data</table>')
  assert.equal(calls, 2)
})

test('real stalled response body is aborted by the request deadline', async () => {
  let calls = 0
  const server = createServer((_request, response) => {
    calls++
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.flushHeaders()
    response.write('[{')
    // Deliberately leave the body unfinished until the client aborts.
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    await assert.rejects(downloadData(`http://127.0.0.1:${server.address().port}/stalled`, {
      ...quiet, json: true, timeoutMs: 250, wait: async () => {},
    }), /after 3 attempt\(s\).*(TimeoutError|AbortError)/)
    assert.equal(calls, 3)
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})

test('a slow response succeeds on retry with the longer deadline', async () => {
  let calls = 0
  const server = createServer((_request, response) => {
    calls++
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.flushHeaders()
    if (calls > 1) {
      const timer = setTimeout(() => response.end('{"complete":true}'), 350)
      response.on('close', () => clearTimeout(timer))
    }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const value = await downloadData(`http://127.0.0.1:${server.address().port}/slow`, {
      ...quiet, json: true, timeoutMs: 250, wait: async () => {},
    })
    assert.deepEqual(value, { complete: true })
    assert.equal(calls, 2)
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})

const bisUrl = bisSeries[0].downloadUrl
const csv = body => new Response(body, { headers: { 'Content-Type': 'text/csv; charset=utf-8' } })

test('BIS waits between 503 responses, then returns the exact CSV bytes', async () => {
  const delays = []
  let calls = 0
  const bytes = await downloadBis(bisUrl, {
    ...quiet,
    wait: async ms => { delays.push(ms) },
    fetchImpl: async () => ++calls < 4 ? new Response('Unavailable', { status: 503 }) : csv('FREQ\r\nQ\r\n'),
  })
  assert.ok(Buffer.isBuffer(bytes))
  assert.equal(bytes.toString('utf8'), 'FREQ\r\nQ\r\n')
  assert.deepEqual(delays, [5000, 10000, 20000])
})

test('BIS still fails closed on a lasting outage, a non-CSV page or an oversized file', async () => {
  const attempt = respond => downloadBis(bisUrl, { ...quiet, wait: async () => {}, fetchImpl: async () => respond() })
  await assert.rejects(attempt(() => new Response('Unavailable', { status: 503 })), /after 4 attempt\(s\).*HTTP 503/)
  await assert.rejects(attempt(() => new Response('<html>', { headers: { 'Content-Type': 'text/html' } })), /not CSV/)
  await assert.rejects(attempt(() => csv('x'.repeat(2_000_000))), /unexpected source size/)
})

const fixtures = bisSeries.map(spec => gunzipSync(readFileSync(
  new URL(`../fixtures/international-dollar/${spec.file}.gz`, import.meta.url))).toString())
function archive(mode = '') {
  return execFileSync(process.env.WIL_PYTHON || 'python3', ['-c', `
import csv, gzip, io, sys, zipfile
mode = sys.argv[1]
out = io.StringIO()
writer = csv.writer(out)
for i, path in enumerate(sys.argv[2:]):
    with gzip.open(path, 'rt') as f:
        rows = csv.DictReader(f)
        cols = sorted(rows.fieldnames)
        if i == 0:
            writer.writerow(['STRUCTURE','STRUCTURE_ID','ACTION'] + [c+':Label' for c in cols])
        for row in rows:
            if mode == 'gap' and row['TIME_PERIOD'] == '2001-Q1':
                continue
            fields = [v if not v or c in ('TITLE','TIME_PERIOD','OBS_VALUE','OBS_PRE_BREAK') else v+': Code, label'
                      for c in cols for v in [row[c]]]
            writer.writerow(['dataflow','BIS:WS_GLI(1.0): GLI','I'] + fields)
data = out.getvalue()
if mode == 'structure': data = data.replace('WS_GLI','WS_OTHER')
if mode == 'large': data = 'x'*20000001
with zipfile.ZipFile(sys.stdout.buffer, 'w', zipfile.ZIP_DEFLATED) as z:
    z.writestr('WS_GLI_csv_flat.csv', data)
    if mode == 'extra': z.writestr('unexpected', '')
`, mode, ...bisSeries.map(s => 'scripts/fixtures/international-dollar/' + s.file + '.gz')])
}

const unavailable = () => new Response('', { status: 503 })
function snapshot(api, bulk = () => assert.fail('unexpected bulk request')) {
  return prepareBis({ checkedAt: '2026-12-27T12:00:00Z', downloadOptions: {
    ...quiet, wait: async () => {}, fetchImpl: async url => url === bisBulkUrl ? bulk() :
      api(bisSeries.findIndex(s => s.downloadUrl === url)),
  } })
}

test('BIS switches the entire snapshot after one or three API outages', async () => {
  const primary = await snapshot(i => csv(fixtures[i]))
  const zip = archive()
  for (const count of [1, 3]) {
    let requests = 0
    const result = await snapshot(i => {
      if (i >= count) return csv(fixtures[i].replace(',A,,F', ',E,,F'))
      requests++
      return unavailable()
    }, () => new Response(zip))
    assert.equal(requests, count * 4)
    assert.deepEqual(result.series, primary.series.map(s => ({ ...s, downloadUrl: bisBulkUrl })))
    assert.deepEqual(result.metadata.downloadUrls, [bisBulkUrl])
    assert.equal(result.metadata.sourceUpdatedAt, null)
    for (const s of result.series) assert.equal(result.metadata.rawSha256[s.id], createHash('sha256').update(zip).digest('hex'))
  }
})

test('BIS permanent API errors take precedence over simultaneous outages', async () => {
  for (const [response, pattern] of [
    [new Response('', { status: 404 }), /HTTP 404/],
    [new Response('<html>'), /not CSV/],
    [csv(fixtures[0].replace('Q,USD', 'Q,EUR')), /identity/],
    [csv('unexpected'), /schema/],
  ]) await assert.rejects(snapshot(i => i ? unavailable() : response), pattern)
})

test('BIS rejects a failed or invalid bulk fallback', async () => {
  await assert.rejects(snapshot(unavailable, unavailable), /HTTP 503/)
  await assert.rejects(snapshot(unavailable, () => new Response(Buffer.alloc(2_000_000))), /unexpected source size/)
  await assert.rejects(snapshot(unavailable, () => new Response('corrupt')), /BadZipFile/)
  for (const [mode, pattern] of [['extra', /ZIP members/], ['large', /Oversized/], ['gap', /missing quarter/], ['structure', /STRUCTURE_ID/]]) {
    const bytes = archive(mode)
    await assert.rejects(snapshot(unavailable, () => new Response(bytes)), pattern)
  }
})
