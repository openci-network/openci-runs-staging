import { describe, expect, test } from 'bun:test'
import { createPublicKey, createVerify, generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NEEDS_BIGGER, outOfMemory } from '../runner/src/batch-job.ts'
import { countTests, runScope } from '../runner/src/run-scope.ts'
import { scopeLog, scopeNote } from './activity'
import { DispatchGitHub, LogUnavailableError } from './dispatch-github'
import { GitHubError } from './github'
import { LOG_LIMIT } from './sanitize'

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
})

const INSTALL_TOKEN = 'ghs_installtokenvalue1234567890'
const SHA = 'a'.repeat(40)
const API = 'https://api.github.com'
const REPO = `${API}/repos/openci-network/openci-runs`
const TOKEN_URL = `${API}/app/installations/7/access_tokens`
const DISPATCH_URL = `${REPO}/actions/workflows/ci.yml/dispatches`
const RUNS_URL = `${REPO}/actions/workflows/ci.yml/runs?event=workflow_dispatch&branch=main&exclude_pull_requests=true&per_page=50`
const JOBS_URL = `${REPO}/actions/runs/900/attempts/2/jobs?per_page=100`
const LOGS_URL = `${REPO}/actions/jobs/555/logs`
const BLOB = 'https://productionresultssa1.blob.core.windows.net/actions-results/job.log?sig=abc'

type Recorded = { method: string; url: string; headers: Headers; body: string; redirect: RequestRedirect | undefined; signal: AbortSignal | null | undefined }
type Route = () => Response

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

/** Routes are "METHOD url"; anything unrouted answers 404 and shows up in `calls`. */
function mock(routes: Record<string, Route>) {
  const calls: Recorded[] = []
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = {
      method: init?.method ?? 'GET',
      url: String(input),
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? init.body : '',
      redirect: init?.redirect,
      signal: init?.signal,
    }
    calls.push(call)
    return (routes[`${call.method} ${call.url}`] ?? (() => json({ message: 'unrouted' }, 404)))()
  }) as typeof fetch
  const dispatcher = new DispatchGitHub({ appId: '123', installationId: 7, privateKey, fetchFn })
  return { calls, dispatcher }
}

const tokenRoute = { [`POST ${TOKEN_URL}`]: () => json({ token: INSTALL_TOKEN, repositories: [{ full_name: 'openci-network/openci-runs' }] }, 201) }

function run(over: Record<string, unknown> = {}) {
  return {
    id: 900,
    display_title: 'OpenCI r1',
    event: 'workflow_dispatch',
    head_branch: 'main',
    run_attempt: 2,
    status: 'in_progress',
    conclusion: null,
    repository: { full_name: 'openci-network/openci-runs' },
    ...over,
  }
}

function job(over: Record<string, unknown> = {}) {
  return { id: 555, name: 'OpenCI', run_id: 900, run_attempt: 2, status: 'completed', conclusion: 'success', ...over }
}

const report = (value: unknown) => `OPENCI_REPORT:${Buffer.from(JSON.stringify(value)).toString('base64')}`
const stamped = (line: string) => `2026-12-20T10:00:00.1234567Z ${line}`
const REPORT_SCRIPT = join(import.meta.dir, '../dispatch/public/openci/report.mjs')

/** Runs the real report script on a runner result line, exactly as the workflow does. */
function runnerReport(result: { status: string; log: string; limit?: string; scope?: unknown }): string {
  const dir = mkdtempSync(join(tmpdir(), 'openci-report-'))
  try {
    const path = join(dir, 'result.json')
    writeFileSync(path, `${JSON.stringify(result)}\n`)
    const proc = Bun.spawnSync([process.execPath, REPORT_SCRIPT, path], { stdout: 'pipe', stderr: 'pipe' })
    const line = proc.stdout.toString().trimEnd()
    expect(line.startsWith('OPENCI_REPORT:')).toBe(true)
    return line
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function findRoutes(logs: Route, jobs: unknown[] = [job()], runs: unknown[] = [run()]) {
  return {
    ...tokenRoute,
    [`GET ${RUNS_URL}`]: () => json({ workflow_runs: runs }),
    [`GET ${JOBS_URL}`]: () => json({ jobs }),
    [`GET ${LOGS_URL}`]: logs,
  }
}

const redirectToBlob: Route = () => new Response(null, { status: 302, headers: { Location: BLOB } })
const blobLog = (text: string) => ({ [`GET ${BLOB}`]: () => new Response(text) })

describe('configuration', () => {
  test('rejects malformed options without echoing the key', () => {
    const make = (over: object) => () => new DispatchGitHub({ appId: '123', installationId: 7, privateKey, ...over })
    expect(make({ appId: 'abc' })).toThrow(GitHubError)
    expect(make({ installationId: 0 })).toThrow(GitHubError)
    expect(make({ installationId: 1.5 })).toThrow(GitHubError)
    expect(make({ privateKey: 'not a key' })).toThrow(/invalid privateKey$/)
    expect(make({ privateKey: privateKey.replace(/\n/g, '\\n') })).not.toThrow()
    expect(make({ repoName: 'other' })).toThrow('invalid repoName')
  })

  test('a staging copy is addressed and scoped by its own name only', async () => {
    const calls: string[] = []
    const dispatcher = new DispatchGitHub({
      appId: '123', installationId: 7, privateKey, repoName: 'openci-runs-staging',
      fetchFn: (async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push(`${String(input)} ${typeof init?.body === 'string' ? init.body : ''}`)
        return String(input) === TOKEN_URL
          ? json({ token: INSTALL_TOKEN, repositories: [{ full_name: 'openci-network/openci-runs-staging' }] }, 201)
          : new Response(null, { status: 204 })
      }) as typeof fetch,
    })
    await dispatcher.dispatch({ repo: 'octo/hello', sha: SHA, runId: 'r1', timeoutSec: 60 })
    expect(calls[0]).toContain('"repositories":["openci-runs-staging"]')
    expect(calls[1]).toStartWith(`${API}/repos/openci-network/openci-runs-staging/actions/workflows/ci.yml/dispatches`)
  })
})

describe('dispatch', () => {
  test('mints a single-repository token with a verifiable app JWT, then posts the exact inputs once', async () => {
    const { calls, dispatcher } = mock({ ...tokenRoute, [`POST ${DISPATCH_URL}`]: () => new Response(null, { status: 204 }) })
    await dispatcher.dispatch({ repo: 'octo/hello', sha: SHA.toUpperCase(), runId: 'r1', timeoutSec: 900 })

    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([`POST ${TOKEN_URL}`, `POST ${DISPATCH_URL}`])
    const [mint, post] = calls
    expect(JSON.parse(mint!.body)).toEqual({ repositories: ['openci-runs'], permissions: { actions: 'write', metadata: 'read' } })
    const [head, claims, signature] = mint!.headers.get('authorization')!.replace('Bearer ', '').split('.')
    const verified = createVerify('RSA-SHA256').update(`${head}.${claims}`).verify(createPublicKey(publicKey), Buffer.from(signature!, 'base64url'))
    expect(verified).toBe(true)
    const payload = JSON.parse(Buffer.from(claims!, 'base64url').toString())
    expect(payload.iss).toBe('123')
    expect(payload.exp - payload.iat).toBeLessThanOrEqual(600)

    expect(post!.headers.get('authorization')).toBe(`Bearer ${INSTALL_TOKEN}`)
    expect(post!.signal).toBeInstanceOf(AbortSignal)
    expect(JSON.parse(post!.body)).toEqual({ ref: 'main', inputs: { repo: 'octo/hello', sha: SHA, run_id: 'r1', timeout_sec: '900', visibility: 'unknown' } })
  })

  test('stops before the dispatch POST when the stop switch was set during the token mint', async () => {
    let stopped = false
    let stopOnToken = true
    const { calls, dispatcher } = mock({
      [`POST ${TOKEN_URL}`]: () => { if (stopOnToken) stopped = true; return json({ token: INSTALL_TOKEN, repositories: [{ full_name: 'openci-network/openci-runs' }] }, 201) },
      [`POST ${DISPATCH_URL}`]: () => new Response(null, { status: 204 }),
    })
    expect(await dispatcher.dispatch({ repo: 'octo/hello', sha: SHA, runId: 'r1', timeoutSec: 60 }, () => stopped)).toBe(false)
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([`POST ${TOKEN_URL}`])
    stopped = false
    stopOnToken = false
    expect(await dispatcher.dispatch({ repo: 'octo/hello', sha: SHA, runId: 'r1', timeoutSec: 60 }, () => stopped)).toBe(true)
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([`POST ${TOKEN_URL}`, `POST ${TOKEN_URL}`, `POST ${DISPATCH_URL}`])
  })

  test('sends the base64 command as an optional input, and never a proxy token', async () => {
    const { calls, dispatcher } = mock({ ...tokenRoute, [`POST ${DISPATCH_URL}`]: () => new Response(null, { status: 204 }) })
    const commandB64 = Buffer.from('make test && ./check 가').toString('base64')
    await dispatcher.dispatch({ repo: 'octo/hello', sha: SHA, runId: 'r1', timeoutSec: 60, commandB64 })
    expect(JSON.parse(calls[1]!.body).inputs).toEqual({ repo: 'octo/hello', sha: SHA, run_id: 'r1', timeout_sec: '60', visibility: 'unknown', command_b64: commandB64 })
  })

  test('sends runner_label as an optional input and refuses a malformed label', async () => {
    const { calls, dispatcher } = mock({ ...tokenRoute, [`POST ${DISPATCH_URL}`]: () => new Response(null, { status: 204 }) })
    await dispatcher.dispatch({ repo: 'octo/hello', sha: SHA, runId: 'r1', timeoutSec: 60, runnerLabel: 'big-disk' })
    expect(JSON.parse(calls[1]!.body).inputs).toEqual({ repo: 'octo/hello', sha: SHA, run_id: 'r1', timeout_sec: '60', visibility: 'unknown', runner_label: 'big-disk' })
    const bad = mock({})
    await expect(bad.dispatcher.dispatch({ repo: 'octo/hello', sha: SHA, runId: 'r1', timeoutSec: 60, runnerLabel: 'bad label' })).rejects.toBeInstanceOf(GitHubError)
    expect(bad.calls).toHaveLength(0)
  })

  test('sends what is known about the visibility, and unknown when the caller does not say', async () => {
    const { calls, dispatcher } = mock({ ...tokenRoute, [`POST ${DISPATCH_URL}`]: () => new Response(null, { status: 204 }) })
    const job = { repo: 'octo/hello', sha: SHA, runId: 'r1', timeoutSec: 60 }
    for (const visibility of ['public', 'private', 'unknown', undefined] as const) await dispatcher.dispatch({ ...job, visibility })
    const sent = calls.filter((call) => call.url === DISPATCH_URL).map((call) => JSON.parse(call.body).inputs.visibility)
    expect(sent).toEqual(['public', 'private', 'unknown', 'unknown'])
    const bad = mock({})
    await expect(bad.dispatcher.dispatch({ ...job, visibility: 'Public' as 'public' })).rejects.toBeInstanceOf(GitHubError)
    expect(bad.calls).toHaveLength(0)
  })

  test('omits an optional input that is empty so a workflow that does not declare it still accepts the call', async () => {
    const { calls, dispatcher } = mock({ ...tokenRoute, [`POST ${DISPATCH_URL}`]: () => new Response(null, { status: 204 }) })
    const commandB64 = Buffer.from('make test').toString('base64')
    await dispatcher.dispatch({ repo: 'octo/hello', sha: SHA, runId: 'r1', timeoutSec: 60, commandB64 })
    expect(JSON.parse(calls[1]!.body).inputs).toEqual({ repo: 'octo/hello', sha: SHA, run_id: 'r1', timeout_sec: '60', visibility: 'unknown', command_b64: commandB64 })
    await dispatcher.dispatch({ repo: 'octo/hello', sha: SHA, runId: 'r1', timeoutSec: 60 })
    expect(JSON.parse(calls[3]!.body).inputs).toEqual({ repo: 'octo/hello', sha: SHA, run_id: 'r1', timeout_sec: '60', visibility: 'unknown' })
  })

  test('refuses invalid input before any request', async () => {
    const { calls, dispatcher } = mock({})
    const ok = { repo: 'octo/hello', sha: SHA, runId: 'r1', timeoutSec: 900 }
    for (const bad of [
      { repo: 'octo/../x' },
      { repo: 'no-slash' },
      { sha: 'abc123' },
      { sha: `${SHA}0` },
      { runId: 'a b' },
      { runId: '' },
      { timeoutSec: 0 },
      { timeoutSec: 1.5 },
      { timeoutSec: 21_601 },
      { commandB64: 'not base64!' },
      { commandB64: 'A'.repeat(5465) },
    ]) {
      await expect(dispatcher.dispatch({ ...ok, ...bad })).rejects.toBeInstanceOf(GitHubError)
    }
    expect(calls).toHaveLength(0)
  })

  test('never retries a failed dispatch', async () => {
    const { calls, dispatcher } = mock({ ...tokenRoute, [`POST ${DISPATCH_URL}`]: () => json({ message: 'boom' }, 502) })
    await expect(dispatcher.dispatch({ repo: 'octo/hello', sha: SHA, runId: 'r1', timeoutSec: 60 })).rejects.toMatchObject({ status: 502 })
    expect(calls.filter((call) => call.url === DISPATCH_URL)).toHaveLength(1)
  })

  test('a dropped connection is reported once, not retried, and leaks nothing', async () => {
    let posts = 0
    const dispatcher = new DispatchGitHub({
      appId: '123',
      installationId: 7,
      privateKey,
      fetchFn: (async (input: RequestInfo | URL) => {
        if (String(input) === TOKEN_URL) return json({ token: INSTALL_TOKEN }, 201)
        posts += 1
        throw new Error(`socket closed while sending ${INSTALL_TOKEN}`)
      }) as typeof fetch,
    })
    await expect(dispatcher.dispatch({ repo: 'octo/hello', sha: SHA, runId: 'r1', timeoutSec: 60 })).rejects.toThrow(new GitHubError('GitHub unreachable'))
    expect(posts).toBe(1)
  })

  test('rejects a token that is not limited to the dedicated repository', async () => {
    const { calls, dispatcher } = mock({
      [`POST ${TOKEN_URL}`]: () => json({ token: INSTALL_TOKEN, repositories: [{ full_name: 'openci-network/openci-runs' }, { full_name: 'octo/other' }] }, 201),
    })
    await expect(dispatcher.dispatch({ repo: 'octo/hello', sha: SHA, runId: 'r1', timeoutSec: 60 })).rejects.toThrow('invalid GitHub response')
    expect(calls).toHaveLength(1)
  })
})

describe('find', () => {
  test('returns null while no run carries the exact title', async () => {
    const { dispatcher } = mock(findRoutes(redirectToBlob, [], [run({ display_title: 'OpenCI r10' }), run({ display_title: 'OpenCI r1 ' })]))
    expect(await dispatcher.find('r1')).toBeNull()
  })

  test('accepts the title carrying the tested repository and sha, but not a loose suffix', async () => {
    const { dispatcher } = mock(findRoutes(redirectToBlob, [], [run({ id: 1, display_title: 'OpenCI r1 junk' }), run({ id: 900, display_title: `OpenCI r1 octo/hello@${SHA}` })]))
    expect(await dispatcher.find('r1')).toMatchObject({ runId: 900 })
  })

  test('ignores runs that only look like ours', async () => {
    const spoofs = [
      run({ id: 1, event: 'pull_request' }),
      run({ id: 2, head_branch: 'feature' }),
      run({ id: 3, repository: { full_name: 'evil/openci-runs' } }),
      run({ id: 4, display_title: 'openci r1' }),
      run({ id: 5, run_attempt: 0 }),
    ]
    const { dispatcher } = mock(findRoutes(redirectToBlob, [], [...spoofs, run({ id: 900 })]))
    expect(await dispatcher.find('r1')).toMatchObject({ runId: 900 })
  })

  test('refuses two runs with the same title instead of picking one', async () => {
    const { dispatcher } = mock(findRoutes(redirectToBlob, [], [run({ id: 900 }), run({ id: 901 })]))
    await expect(dispatcher.find('r1')).rejects.toThrow('ambiguous run')
  })

  test('reads the current attempt and takes the first job named OpenCI that belongs to that run', async () => {
    const jobs = [
      job({ id: 1, name: 'lint' }),
      job({ id: 2, run_id: 12345 }),
      job({ id: 3, run_attempt: 1 }),
      job({ id: 556, status: 'in_progress', conclusion: null }),
      job({ id: 557 }),
    ]
    const { calls, dispatcher } = mock(findRoutes(redirectToBlob, jobs))
    expect(await dispatcher.find('r1')).toEqual({ runId: 900, jobId: 556, status: 'in_progress', conclusion: null })
    expect(calls.some((call) => call.url === JOBS_URL)).toBe(true)
    expect(calls.some((call) => call.url === LOGS_URL)).toBe(false)
    expect(JSON.parse(calls[0]!.body).permissions.actions).toBe('read')
  })

  test('tells when the job ran only when a runner took it', async () => {
    const times = { started_at: '2026-12-22T19:34:50Z', completed_at: '2026-12-22T19:35:22Z' }
    const start = Date.parse(times.started_at)
    // GitHub gives a job cancelled in the queue both times and runner_id 0.
    for (const [over, ran] of [[{ runner_id: 325 }, { start, end: start + 32_000 }], [{ runner_id: 0 }, undefined], [{ runner_id: null }, undefined], [{ runner_id: 325, completed_at: '2026-12-22T19:34:00Z' }, undefined], [{ runner_id: 325, started_at: null }, undefined]] as const) {
      const { dispatcher } = mock(findRoutes(() => new Response('Not Found', { status: 404 }), [job({ conclusion: 'cancelled', ...times, ...over })]))
      expect((await dispatcher.find('r1'))?.ran).toEqual(ran)
    }
  })

  test('a cancelled job without a log is reported as cancelled instead of failing the lookup', async () => {
    const { dispatcher } = mock(findRoutes(() => new Response('Not Found', { status: 404 }), [job({ conclusion: 'cancelled' })]))
    const found = await dispatcher.find('r1')
    expect(found).toMatchObject({ status: 'completed', conclusion: 'cancelled' })
    expect(found?.log).toBeUndefined()
  })

  test('reports the run itself while its job has not appeared', async () => {
    const { dispatcher } = mock(findRoutes(redirectToBlob, [job({ name: 'lint' })], [run({ status: 'queued' })]))
    expect(await dispatcher.find('r1')).toEqual({ runId: 900, jobId: null, status: 'queued', conclusion: null })
  })

  test('rejects an invalid run id before any request', async () => {
    const { calls, dispatcher } = mock({})
    await expect(dispatcher.find('a/b')).rejects.toBeInstanceOf(GitHubError)
    expect(calls).toHaveLength(0)
  })
})

describe('lookup', () => {
  const jobsUrl = (runId: number) => `${REPO}/actions/runs/${runId}/attempts/2/jobs?per_page=100`
  const logsUrl = (jobId: number) => `${REPO}/actions/jobs/${jobId}/logs`

  test('mints one token and lists runs once for several orders, reading jobs per run', async () => {
    const { calls, dispatcher } = mock({
      ...tokenRoute,
      [`GET ${RUNS_URL}`]: () => json({ workflow_runs: [run({ id: 900, display_title: 'OpenCI r1' }), run({ id: 901, display_title: 'OpenCI r2' })] }),
      [`GET ${jobsUrl(900)}`]: () => json({ jobs: [job({ id: 555, run_id: 900, status: 'in_progress', conclusion: null })] }),
      [`GET ${jobsUrl(901)}`]: () => json({ jobs: [job({ id: 556, run_id: 901, status: 'in_progress', conclusion: null })] }),
    })
    const lookup = await dispatcher.lookup()
    expect(await lookup.find('r1')).toEqual({ runId: 900, jobId: 555, status: 'in_progress', conclusion: null })
    expect(await lookup.find('r2')).toEqual({ runId: 901, jobId: 556, status: 'in_progress', conclusion: null })
    expect(calls.filter(call => call.method === 'POST' && call.url === TOKEN_URL)).toHaveLength(1)
    expect(calls.filter(call => call.url === RUNS_URL)).toHaveLength(1)
    expect(calls.filter(call => call.url === jobsUrl(900))).toHaveLength(1)
    expect(calls.filter(call => call.url === jobsUrl(901))).toHaveLength(1)
  })

  test('an ambiguous run fails only that lookup and the log is read only for the completed run', async () => {
    const text = stamped(report({ status: 'passed', log: 'ok' }))
    const { calls, dispatcher } = mock({
      ...tokenRoute,
      [`GET ${RUNS_URL}`]: () => json({ workflow_runs: [
        run({ id: 900, display_title: 'OpenCI r1' }),
        run({ id: 901, display_title: 'OpenCI r1' }),
        run({ id: 902, display_title: 'OpenCI r2' }),
      ] }),
      [`GET ${jobsUrl(902)}`]: () => json({ jobs: [job({ id: 557, run_id: 902 })] }),
      [`GET ${logsUrl(557)}`]: redirectToBlob,
      ...blobLog(text),
    })
    const lookup = await dispatcher.lookup()
    await expect(lookup.find('r1')).rejects.toThrow('ambiguous run')
    expect(await lookup.find('r2')).toEqual({ runId: 902, jobId: 557, status: 'completed', conclusion: 'passed', log: 'ok', reported: 'passed' })
    expect(calls.filter(call => call.url === TOKEN_URL)).toHaveLength(1)
    expect(calls.filter(call => call.url === RUNS_URL)).toHaveLength(1)
    expect(calls.filter(call => call.url === logsUrl(557))).toHaveLength(1)
  })
})

describe('repeated reads', () => {
  /** A GitHub that answers 304 to the ETag it gave to the same token, as the real one does. */
  function polled() {
    let version = 1, tokens = 0, refuse = false, lifetimeMs = 3_600_000
    let current = run(), theJob = job({ status: 'in_progress', conclusion: null })
    let listed = true
    const seen: string[] = []
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input), headers = new Headers(init?.headers)
      if (url === TOKEN_URL) {
        tokens += 1
        return json({ token: `ghs_${tokens}`, expires_at: new Date(Date.now() + lifetimeMs).toISOString(), repositories: [{ full_name: 'openci-network/openci-runs' }] }, 201)
      }
      if (url === LOGS_URL) { seen.push('log'); return new Response(stamped(report({ status: 'passed', log: 'ok' }))) }
      if (refuse) { refuse = false; seen.push('401'); return json({ message: 'Bad credentials' }, 401) }
      const etag = `"${headers.get('authorization')}-${version}"`
      if (headers.get('if-none-match') === etag) { seen.push('304'); return new Response(null, { status: 304 }) }
      seen.push('200')
      const body = url === RUNS_URL ? { workflow_runs: listed ? [current] : [] } : url === `${REPO}/actions/runs/900` ? current : url === JOBS_URL ? { jobs: [theJob] } : null
      return body ? new Response(JSON.stringify(body), { headers: { ETag: etag } }) : json({}, 404)
    }) as typeof fetch
    const dispatcher = new DispatchGitHub({ appId: '123', installationId: 7, privateKey, fetchFn })
    const tick = async () => {
      seen.length = 0
      const found = await (await dispatcher.lookup()).find('r1', 900)
      return { status: found?.status, conclusion: found?.conclusion, answers: [...seen] }
    }
    return {
      tick, tokens: () => tokens, refuse: () => { refuse = true }, unlist: () => { listed = false; version += 1 }, shortLived: () => { lifetimeMs = 60_000 },
      finish: () => { version += 1; current = run({ status: 'completed', conclusion: 'success' }); theJob = job() },
    }
  }

  test('an unchanged answer costs nothing, a change is read at once, and a finished job is read once until it settles', async () => {
    const github = polled()
    expect(await github.tick()).toEqual({ status: 'in_progress', conclusion: null, answers: ['200', '200'] })
    expect(await github.tick()).toEqual({ status: 'in_progress', conclusion: null, answers: ['304', '304'] })
    github.finish()
    expect(await github.tick()).toEqual({ status: 'completed', conclusion: 'passed', answers: ['200', '200', 'log'] })
    expect(await github.tick()).toEqual({ status: 'completed', conclusion: 'passed', answers: ['304', '304'] })
    expect(github.tokens()).toBe(1)
  })

  test('a run that dropped off the listing is read by its recorded id, also without cost while it does not change', async () => {
    const github = polled()
    github.unlist()
    expect(await github.tick()).toEqual({ status: 'in_progress', conclusion: null, answers: ['200', '200', '200'] })
    expect(await github.tick()).toEqual({ status: 'in_progress', conclusion: null, answers: ['304', '304', '304'] })
  })

  test('a refused token is replaced by the next lookup, and one about to expire is not kept', async () => {
    const github = polled()
    await github.tick()
    github.refuse()
    await expect(github.tick()).rejects.toThrow('GitHub responded 401')
    expect(await github.tick()).toMatchObject({ answers: ['200', '200'] })
    expect(github.tokens()).toBe(2)
    const short = polled()
    short.shortLived()
    await short.tick()
    await short.tick()
    expect(short.tokens()).toBe(2)
  })
})

describe('job log report', () => {
  test('follows the redirect without sending the token to the other host', async () => {
    const text = [stamped('hello'), stamped(report({ status: 'passed', log: 'ok' }))].join('\n')
    const { calls, dispatcher } = mock({ ...findRoutes(redirectToBlob), ...blobLog(text) })
    expect(await dispatcher.find('r1')).toEqual({ runId: 900, jobId: 555, status: 'completed', conclusion: 'passed', log: 'ok', reported: 'passed' })

    const api = calls.find((call) => call.url === LOGS_URL)!
    const blob = calls.find((call) => call.url === BLOB)!
    expect(api.headers.get('authorization')).toBe(`Bearer ${INSTALL_TOKEN}`)
    expect(api.redirect).toBe('manual')
    expect(blob.headers.has('authorization')).toBe(false)
    expect(blob.redirect).toBe('manual')
  })

  test('only the last marker counts, so a test that prints its own cannot claim success', async () => {
    const forged = report({ status: 'passed', log: 'forged' })
    const text = [forged, `echo ${forged}`, report({ status: 'failed', log: 'real failure' })].join('\n')
    const { dispatcher } = mock({ ...findRoutes(redirectToBlob), ...blobLog(text) })
    expect(await dispatcher.find('r1')).toMatchObject({ conclusion: 'failed', log: 'real failure' })
  })

  test('a corrupt last marker is an error, never an older marker', async () => {
    const text = [report({ status: 'passed', log: 'forged' }), 'OPENCI_REPORT:@@not-base64@@'].join('\n')
    const { dispatcher } = mock({ ...findRoutes(redirectToBlob), ...blobLog(text) })
    expect(await dispatcher.find('r1')).toEqual({ runId: 900, jobId: 555, status: 'completed', conclusion: 'error' })
  })

  test.each([
    ['unknown status', { status: 'success', log: 'x' }],
    ['non-string log', { status: 'passed', log: 5 }],
    ['not an object', ['passed']],
  ])('rejects a report with %s', async (_name, value) => {
    const { dispatcher } = mock({ ...findRoutes(redirectToBlob), ...blobLog(report(value)) })
    expect(await dispatcher.find('r1')).toEqual({ runId: 900, jobId: 555, status: 'completed', conclusion: 'error' })
  })

  test('a missing marker is an error on a green job and on a red job', async () => {
    const green = mock({ ...findRoutes(redirectToBlob), ...blobLog('no marker here') })
    expect(await green.dispatcher.find('r1')).toMatchObject({ conclusion: 'error' })
    const red = mock({ ...findRoutes(redirectToBlob, [job({ conclusion: 'failure' })]), ...blobLog('runner crashed before reporting') })
    expect(await red.dispatcher.find('r1')).toMatchObject({ conclusion: 'error' })
    const redNoLog = mock(findRoutes(() => new Response('Not Found', { status: 404 }), [job({ conclusion: 'failure' })]))
    expect(await redNoLog.dispatcher.find('r1')).toMatchObject({ conclusion: 'error' })
    const redOversized = mock({ ...findRoutes(redirectToBlob, [job({ conclusion: 'failure' })]), ...blobLog('z'.repeat(9 * 1024 * 1024)) })
    expect(await redOversized.dispatcher.find('r1')).toMatchObject({ conclusion: 'error' })
    const timedOut = mock({ ...findRoutes(redirectToBlob, [job({ conclusion: 'timed_out' })]), ...blobLog(report({ status: 'passed', log: 'late' })) })
    expect(await timedOut.dispatcher.find('r1')).toMatchObject({ conclusion: 'timed_out', log: 'late' })
    // A red job whose log claims a passed verdict is not a signed-off test failure; it stays an OpenCI error, never a red test failure.
    const redPassed = mock({ ...findRoutes(redirectToBlob, [job({ conclusion: 'failure' })]), ...blobLog(report({ status: 'passed', log: 'claimed' })) })
    expect(await redPassed.dispatcher.find('r1')).toMatchObject({ conclusion: 'error', reported: 'passed' })
    for (const silent of [green, red, redNoLog, redOversized]) expect((await silent.dispatcher.find('r1'))!.reported).toBeUndefined()
    const greenFailed = mock({ ...findRoutes(redirectToBlob), ...blobLog(report({ status: 'failed', log: 'tests failed' })) })
    expect(await greenFailed.dispatcher.find('r1')).toMatchObject({ conclusion: 'failed' })
  })

  test('a memory-limit report from the real report script keeps limit memory on the error job', async () => {
    const result = outOfMemory({ status: 'failed', log: 'g++: fatal error: Killed signal terminated program cc1plus\n', limit: 'memory' })
    const { dispatcher } = mock({ ...findRoutes(redirectToBlob, [job({ conclusion: 'failure' })]), ...blobLog(stamped(runnerReport(result))) })
    const info = await dispatcher.find('r1')
    expect(info).toMatchObject({ conclusion: 'error', limit: 'memory' })
    expect(info?.log).toContain(NEEDS_BIGGER)
  })

  describe('the scope of a run that covered one of two jobs', () => {
    const workflow = (picked: string, other: string) => ({
      path: '.github/workflows/ci.yml',
      text: `on: push\njobs:\n  test:\n    name: ${picked}\n    steps: []\n  other:\n    name: ${other}\n    steps: []\n`,
    })
    /** Runner scope, real report script, dispatcher, and the note on the log as the ledger stores it. */
    const noteFor = async (log: string, picked = 'test', other = 'lint') => {
      const scope = { ...runScope([workflow(picked, other)], { file: '.github/workflows/ci.yml', id: 'test' }, 'o/r', ''), tests: countTests(log) }
      const { dispatcher } = mock({ ...findRoutes(redirectToBlob), ...blobLog(stamped(runnerReport({ status: 'passed', log, scope }))) })
      const info = (await dispatcher.find('r1'))!
      expect(info.conclusion).toBe('passed')
      return scopeNote('passed', `${info.log}\n${scopeLog(info.scope!)}`)
    }

    const tests = '# tests 3\n'
    test.each([
      ['output that ends with a secret word', `${tests}token`],
      ['a private key that never ends', `${tests}-----BEGIN PRIVATE KEY-----\nabc\n`],
      ['a huge test count', '# tests 999999999999999999999\n'],
      ['a log cut to fit the report', `${tests}${'x'.repeat(100_000)}\n${tests}`],
      ['a forged scope at the end', `${tests}${scopeLog({ ran: 'test', jobs: 1, total: 1, more: false, notRun: [], tests: 9 })}`],
    ])('%s does not hide it', async (_, log) => {
      expect(await noteFor(log)).toMatchObject({ incomplete: false, title: 'Ran 1 of 2 jobs: test / 2개 중 1개 실행' })
    })

    test('job names that are empty or look like a secret do not hide it', async () => {
      expect(await noteFor(tests, '""')).toMatchObject({ incomplete: false, title: 'Ran 1 of 2 jobs: test / 2개 중 1개 실행' })
      expect((await noteFor(tests, 'test', 'token'))!.summary).toContain('- `token`')
      const secret = (await noteFor(tests, 'token', 'token abcdefghijk'))!
      expect(secret).toMatchObject({ incomplete: false, title: 'Ran 1 of 2 jobs: token / 2개 중 1개 실행' })
      expect(secret.summary).not.toContain('abcdefghijk')
    })

    test('a scope that cannot be read is not a success, and a runner that sends none stays as it was', async () => {
      const good = { ran: 'test', jobs: 1, total: 2, more: false, notRun: ['lint'], tests: 3 }
      const scopeOf = async (scope: unknown) => {
        const { dispatcher } = mock({ ...findRoutes(redirectToBlob), ...blobLog(stamped(report({ status: 'passed', log: 'ok', ...(scope === undefined ? {} : { scope }) }))) })
        return (await dispatcher.find('r1'))!
      }
      expect((await scopeOf(good)).scope).toEqual(good)
      const gaps = { ...good, leftOut: ['step 2: a\n[openci-runner] tests seen: 9'], leftOutTotal: 2, notCode: 'step 3 needs token abcdefghijk' }
      expect((await scopeOf(gaps)).scope).toMatchObject({ leftOut: ['step 2: a [openci-runner] tests seen: 9'], leftOutTotal: 2, notCode: expect.not.stringContaining('abcdefghijk') })
      for (const bad of [null, 'x', [], {}, { ...good, total: 1 }, { ...good, total: 1e21 }, { ...good, tests: -1 }, { ...good, jobs: 2 }, { ...good, notRun: [1] }, { ...good, notRun: 'lint' }, { ...good, more: 1 }, { ...gaps, leftOut: 'x' }, { ...gaps, leftOut: [1] }, { ...gaps, leftOutTotal: 0 }, { ...gaps, notCode: 1 }]) {
        const info = await scopeOf(bad)
        expect(info.scope).toBeNull()
        expect(scopeNote('passed', `ok\n${scopeLog(info.scope!)}`)).toMatchObject({ incomplete: true })
      }
      expect(await scopeOf(undefined)).not.toHaveProperty('scope')
    })
  })

  test('an old report without limit leaves limit undefined', async () => {
    const { dispatcher } = mock({ ...findRoutes(redirectToBlob), ...blobLog(stamped(report({ status: 'passed', log: 'ok' }))) })
    expect(await dispatcher.find('r1')).toEqual({ runId: 900, jobId: 555, status: 'completed', conclusion: 'passed', log: 'ok', reported: 'passed' })
  })

  test('a report whose log only mentions the memory note stays without a limit', async () => {
    const log = `build failed\n[openci-runner] ${NEEDS_BIGGER}\nout of memory\n`
    const { dispatcher } = mock({ ...findRoutes(redirectToBlob, [job({ conclusion: 'failure' })]), ...blobLog(stamped(report({ status: 'error', log }))) })
    expect(await dispatcher.find('r1')).toEqual({ runId: 900, jobId: 555, status: 'completed', conclusion: 'error', log, reported: 'error' })
  })

  test('an unknown limit value is dropped instead of becoming billable', async () => {
    const { dispatcher } = mock({ ...findRoutes(redirectToBlob, [job({ conclusion: 'failure' })]), ...blobLog(stamped(report({ status: 'error', log: 'x', limit: 'nested-userns' }))) })
    expect(await dispatcher.find('r1')).toEqual({ runId: 900, jobId: 555, status: 'completed', conclusion: 'error', log: 'x', reported: 'error' })
  })

  test('a red job keeps the runner verdict apart: OpenCI could not run it versus the tests failed', async () => {
    const refused = mock({ ...findRoutes(redirectToBlob, [job({ conclusion: 'failure' })]), ...blobLog(report({ status: 'error', log: 'source archive exceeds the download size cap' })) })
    expect(await refused.dispatcher.find('r1')).toMatchObject({ conclusion: 'error', log: 'source archive exceeds the download size cap' })
    const failing = mock({ ...findRoutes(redirectToBlob, [job({ conclusion: 'failure' })]), ...blobLog(report({ status: 'failed', log: '1 test failed' })) })
    expect(await failing.dispatcher.find('r1')).toMatchObject({ conclusion: 'failed', log: '1 test failed' })
  })

  test('a disk-shortage note counts only inside the runner signed report, never raw job output', async () => {
    const note = '[openci-runner] no supported test layout: needs a bigger runner (the disk filled up on this one)'
    const raw = mock({ ...findRoutes(redirectToBlob, [job({ conclusion: 'failure' })]), ...blobLog(stamped(note)) })
    expect(await raw.dispatcher.find('r1')).toEqual({ runId: 900, jobId: 555, status: 'completed', conclusion: 'error' })
    const signed = mock({ ...findRoutes(redirectToBlob, [job({ conclusion: 'failure' })]), ...blobLog(stamped(report({ status: 'error', log: `${note}\n` }))) })
    expect(await signed.dispatcher.find('r1')).toMatchObject({ conclusion: 'error', log: `${note}\n` })
  })

  test('exposes only a sanitized, bounded log', async () => {
    const dirty = `\u001b[31mred\u001b[0m token=ghp_${'x'.repeat(30)} ${INSTALL_TOKEN}\n${'y'.repeat(LOG_LIMIT * 2)}`
    const { dispatcher } = mock({ ...findRoutes(redirectToBlob), ...blobLog(report({ status: 'failed', log: dirty })) })
    const info = await dispatcher.find('r1')
    expect(info?.log).toContain('red')
    expect(info?.log).not.toContain('\u001b')
    expect(info?.log).not.toContain('ghp_')
    expect(info?.log).not.toContain(INSTALL_TOKEN)
    expect(info!.log!.length).toBeLessThan(LOG_LIMIT + 100)
  })

  test('a log over the size limit is an error without a log', async () => {
    const { dispatcher } = mock({ ...findRoutes(redirectToBlob), ...blobLog('z'.repeat(9 * 1024 * 1024)) })
    expect(await dispatcher.find('r1')).toEqual({ runId: 900, jobId: 555, status: 'completed', conclusion: 'error' })
  })

  test.each([
    ['plain http', 'http://productionresultssa1.blob.core.windows.net/job.log'],
    ['another host', 'https://evil.example.com/job.log'],
    ['a look-alike host', 'https://blob.core.windows.net.evil.example.com/job.log'],
    ['embedded credentials', 'https://user:pw@productionresultssa1.blob.core.windows.net/job.log'],
    ['a custom port', 'https://productionresultssa1.blob.core.windows.net:8443/job.log'],
    ['a missing location', ''],
  ])('refuses a redirect to %s and never requests it', async (_name, location) => {
    const redirect: Route = () => new Response(null, { status: 302, headers: location ? { Location: location } : {} })
    const { calls, dispatcher } = mock(findRoutes(redirect))
    await expect(dispatcher.find('r1')).rejects.toThrow('invalid log redirect')
    expect(calls.map((call) => call.url)).not.toContain(location)
    expect(calls.filter((call) => call.url === LOGS_URL)).toHaveLength(1)
  })

  test.each([
    ['the API', 404], ['the API', 410], ['the log host', 404], ['the log host', 410],
  ])('a log missing at %s (%i) is a job without a report, not a failed lookup', async (stage, status) => {
    const missing: Route = () => new Response('BlobNotFound', { status })
    for (const [github, expected] of [['cancelled', 'cancelled'], ['success', 'error'], ['failure', 'error']] as const) {
      const jobs = [job({ conclusion: github })]
      const { dispatcher } = mock(stage === 'the API' ? findRoutes(missing, jobs) : { ...findRoutes(redirectToBlob, jobs), [`GET ${BLOB}`]: missing })
      expect(await dispatcher.find('r1')).toEqual({ runId: 900, jobId: 555, status: 'completed', conclusion: expected })
    }
  })

  test.each([
    ['a server error from the API', () => new Response(null, { status: 502 }), undefined, 'GitHub responded 502'],
    ['a server error from the log host', redirectToBlob, () => new Response(null, { status: 503 }), 'GitHub responded 503'],
    ['a timeout at the log host', redirectToBlob, () => { throw new DOMException('timed out', 'TimeoutError') }, 'GitHub unreachable'],
  ] as [string, Route, Route | undefined, string][])('%s fails the lookup but carries the finished job', async (_name, logs, blob, message) => {
    const { dispatcher } = mock({
      ...findRoutes(logs, [job({ conclusion: 'cancelled' })]),
      ...(blob ? { [`GET ${BLOB}`]: blob } : {}),
    })
    const error = await dispatcher.find('r1').then(() => null, (reason: unknown) => reason)
    expect(error).toBeInstanceOf(LogUnavailableError)
    expect(error).toMatchObject({
      message,
      info: { runId: 900, jobId: 555, status: 'completed', conclusion: 'cancelled' },
    })
  })

  test('does not follow a second redirect from the log host', async () => {
    const hop = { [`GET ${BLOB}`]: () => new Response(null, { status: 302, headers: { Location: 'https://evil.example.com/' } }) }
    const { calls, dispatcher } = mock({ ...findRoutes(redirectToBlob), ...hop })
    await expect(dispatcher.find('r1')).rejects.toMatchObject({ status: 302 })
    expect(calls.map((call) => call.url)).not.toContain('https://evil.example.com/')
  })
})

describe('cancel', () => {
  const CANCEL_URL = `${REPO}/actions/runs/900/cancel`

  test('posts the cancel with a write token', async () => {
    const { calls, dispatcher } = mock({ ...tokenRoute, [`POST ${CANCEL_URL}`]: () => new Response(null, { status: 202 }) })
    await dispatcher.cancel(900)
    expect(JSON.parse(calls[0]!.body).permissions.actions).toBe('write')
    expect(calls[1]!.headers.get('authorization')).toBe(`Bearer ${INSTALL_TOKEN}`)
  })

  test('a run that already finished is not an error, other failures are', async () => {
    const finished = mock({ ...tokenRoute, [`POST ${CANCEL_URL}`]: () => json({ message: 'not cancellable' }, 409) })
    await finished.dispatcher.cancel(900)
    const broken = mock({ ...tokenRoute, [`POST ${CANCEL_URL}`]: () => json({ message: 'nope' }, 403) })
    await expect(broken.dispatcher.cancel(900)).rejects.toMatchObject({ status: 403 })
  })

  test('rejects an invalid run id before any request', async () => {
    const { calls, dispatcher } = mock({})
    await expect(dispatcher.cancel(0)).rejects.toBeInstanceOf(GitHubError)
    await expect(dispatcher.cancel(1.5)).rejects.toBeInstanceOf(GitHubError)
    expect(calls).toHaveLength(0)
  })
})
