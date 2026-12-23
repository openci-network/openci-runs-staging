import { createPrivateKey, createSign, type KeyObject } from 'node:crypto'
import { GitHubError } from './github'
import type { RunScope } from './activity'
import { sanitizeLog } from './sanitize'

export interface DispatchInfo {
  runId: number
  jobId: number | null
  status: string
  conclusion: string | null
  log?: string
  /** The verdict of the runner's own report; absent without a readable one. A red job can end as an error although its report says passed. */
  reported?: 'passed' | 'failed' | 'error'
  limit?: 'memory'
  /** When GitHub says the finished job ran on a runner, in epoch ms; absent when it does not say or no runner took the job. */
  ran?: { start: number; end: number }
  /** What the run covered; null when the runner sent it but it cannot be read, absent when the runner sent none. */
  scope?: RunScope | null
}

/** Shared read snapshot: one workflow-run listing, queried per run for jobs and log. */
export type DispatchLookup = {
  find(runId: string, ghRun?: number): Promise<DispatchInfo | null>
}

/** The job finished but its log could not be read. `info` is the job as it stands without a log, for a caller that stops retrying. */
export class LogUnavailableError extends GitHubError {
  constructor(cause: GitHubError, readonly info: DispatchInfo) {
    super(cause.message, cause.status)
    this.name = 'LogUnavailableError'
  }
}

type Report = { status: 'passed' | 'failed' | 'error'; log: string; limit?: 'memory'; scope?: unknown }
type Run = { id: number; attempt: number; status: string; conclusion: string | null }
type Job = { id: number; status: string; conclusion: string | null; ran?: { start: number; end: number } }
type Call = { method?: string; auth?: string; etag?: string; body?: unknown; accept?: string; timeoutMs?: number }

const API = 'https://api.github.com'
const OWNER = 'openci-network'
const WORKFLOW = 'ci.yml'
const REF = 'main'
const JOB_NAME = 'OpenCI'
const REPORT_PREFIX = 'OPENCI_REPORT:'
const TIMEOUT_MS = 10_000
const LOG_TIMEOUT_MS = 30_000
const RECENT_RUNS = 50
// GitHub's installation tokens last an hour; a kept one is replaced this long before it expires.
const TOKEN_MARGIN_MS = 300_000
const MAX_TIMEOUT_SEC = 21_600
const MAX_LOG_BYTES = 8 * 1024 * 1024
const MAX_REPORT_BYTES = 512 * 1024
const MAX_SCOPE_JOBS = 50
const MAX_SCOPE_NAME = 200
const REDIRECTS = new Set([301, 302, 303, 307, 308])
// GitHub or its log storage has no log for this job: never written, or expired.
const NO_LOG = new Set([404, 410])
// Where GitHub serves job logs from. Anything else is refused, so a hostile Location header cannot make us fetch it.
const LOG_HOSTS = ['githubusercontent.com', 'blob.core.windows.net']
const SHA = /^[0-9a-f]{40}$/i
const FULL_NAME = /^[A-Za-z0-9-]+\/(?!\.{1,2}$)[A-Za-z0-9._-]+$/
const RUN_ID = /^[A-Za-z0-9][\w.-]{0,127}$/
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/
// 4096-byte command as base64; workflow_dispatch inputs stay far below GitHub's payload limit.
const MAX_COMMAND_B64 = 5464
// A single workflow job (file, job id, matrix and event) as base64; bounded so a hostile matrix cannot grow the dispatch body.
export const MAX_JOB_B64 = 32_768
const RUNNER_LABEL = /^[a-z0-9-]{0,63}$/
/** What is known about a job right before it is sent. Only `public` lets a runner move the job's files from memory to a disk (#536). */
export const VISIBILITIES = ['public', 'private', 'unknown'] as const
export type Visibility = (typeof VISIBILITIES)[number]
// The title suffix fishbowl reads: `owner/name@sha` of the tested public repository.
const TARGET = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+@[0-9a-f]{40}$/
// Job logs prefix every line with a timestamp; the marker must otherwise start the line, so echoed commands never match.
const MARKER = /^(?:\d{4}-\d\d-\d\dT[\d:.]+Z )?OPENCI_REPORT:(\S+)\s*$/

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const isId = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0
const isText = (value: unknown): value is string => typeof value === 'string' && value.length > 0
const conclusionOf = (value: unknown): string | null | undefined => (value === null || isText(value) ? value : undefined)

/**
 * Starts and observes OpenCI runs in one dedicated `openci-network/openci-runs*` repository (staging uses its own copy).
 * Every write mints its own installation token limited to that repository. Reads share one read-only token, kept in memory until
 * shortly before it expires, and repeat a request with the ETag of its last answer: GitHub does not count an unchanged answer (304)
 * against the hourly limit, but an ETag holds only for the token it was given to. Tokens are never returned or logged.
 * The workflow sets `run-name: OpenCI <run_id> <repo>@<sha>`, which is how a run is found.
 */
export class DispatchGitHub {
  readonly #appId: string
  readonly #installationId: number
  readonly #key: KeyObject
  readonly #request: (input: string, init: RequestInit) => Promise<Response>
  readonly #name: string
  readonly #repo: string
  #reader: { token: string; until: number } | undefined
  /** Last answers by URL, for the reader token. `used`: read since the last lookup() began. */
  readonly #seen = new Map<string, { etag: string; body: unknown; used: boolean }>()
  readonly #reports = new Map<number, { report: Report; used: boolean }>()

  constructor(options: { appId: string; installationId: number; privateKey: string; repoName?: string; fetchFn?: typeof fetch }) {
    const name = options.repoName ?? 'openci-runs'
    if (!/^openci-runs(?:-[a-z0-9]+)?$/.test(name)) throw new GitHubError('invalid repoName')
    this.#name = name
    this.#repo = `${OWNER}/${name}`
    if (!/^\d+$/.test(String(options.appId))) throw new GitHubError('invalid appId')
    if (!isId(options.installationId)) throw new GitHubError('invalid installationId')
    this.#appId = options.appId
    this.#installationId = options.installationId
    try {
      // Env files commonly store the PEM with literal "\n" sequences.
      this.#key = createPrivateKey(String(options.privateKey).replace(/\\n/g, '\n'))
    } catch {
      throw new GitHubError('invalid privateKey')
    }
    const request = options.fetchFn ?? fetch
    this.#request = (input, init) => request(input, init)
  }

  /**
   * One POST, never retried: a transport failure may still have started the run, so the caller must `find` before dispatching again.
   * Returns false when `shouldStop()` is true after the token mint resolved, before any POST was sent; the caller may then release
   * the reservation. The callback covers the operator stop switch and the run no longer being queued. Returns true after the POST was accepted.
   * A failed or lost POST throws and keeps the reservation for sync().
   */
  async dispatch(input: { repo: string; sha: string; runId: string; timeoutSec: number; commandB64?: string; jobB64?: string; runnerLabel?: string; visibility?: Visibility }, shouldStop?: () => boolean): Promise<boolean> {
    if (!FULL_NAME.test(String(input.repo))) throw new GitHubError('invalid repo')
    if (!SHA.test(String(input.sha))) throw new GitHubError('invalid sha')
    if (!RUN_ID.test(String(input.runId))) throw new GitHubError('invalid run id')
    if (!Number.isInteger(input.timeoutSec) || input.timeoutSec < 1 || input.timeoutSec > MAX_TIMEOUT_SEC) throw new GitHubError('invalid timeout')

    const commandB64 = input.commandB64 ?? ''
    if (commandB64 !== '' && (commandB64.length > MAX_COMMAND_B64 || !BASE64.test(commandB64))) throw new GitHubError('invalid command')
    const jobB64 = input.jobB64 ?? ''
    if (jobB64 !== '' && (jobB64.length > MAX_JOB_B64 || !BASE64.test(jobB64))) throw new GitHubError('invalid job')
    if (jobB64 !== '' && commandB64 !== '') throw new GitHubError('invalid job')
    const runnerLabel = input.runnerLabel ?? ''
    if (!RUNNER_LABEL.test(runnerLabel)) throw new GitHubError('invalid runner label')
    const visibility = input.visibility ?? 'unknown'
    if (!VISIBILITIES.includes(visibility)) throw new GitHubError('invalid visibility')

    const token = await this.#token('write')
    // The operator stop switch or the run's queued state may change while the token mint is in flight; re-check before the paid POST.
    if (shouldStop?.()) return false
    const inputs: Record<string, string> = {
      repo: input.repo,
      sha: input.sha.toLowerCase(),
      run_id: input.runId,
      timeout_sec: String(input.timeoutSec),
      // Always sent, so the runner can tell "not checked" from an older server. The published workflow must declare it, or GitHub answers 422.
      visibility,
    }
    // The other optional inputs are omitted when empty: GitHub rejects an input the published workflow does not declare with 422.
    if (commandB64 !== '') inputs.command_b64 = commandB64
    if (jobB64 !== '') inputs.job_b64 = jobB64
    if (runnerLabel !== '') inputs.runner_label = runnerLabel
    const res = await this.#fetch(
      `${API}/repos/${this.#repo}/actions/workflows/${WORKFLOW}/dispatches`,
      { method: 'POST', auth: `Bearer ${token}`, body: { ref: REF, inputs } },
      [204],
    )
    void res.body?.cancel().catch(() => undefined)
    return true
  }

  /**
   * One workflow-run listing shared by every order read in a tick.
   * Each `find(runId)` reads only that run's jobs and, once completed, its log.
   */
  async lookup(): Promise<DispatchLookup> {
    const token = await this.#readToken()
    // What the tick before this one did not read belongs to an order that is over.
    forgetUnused(this.#seen)
    forgetUnused(this.#reports)
    const query = `event=workflow_dispatch&branch=${REF}&exclude_pull_requests=true&per_page=${RECENT_RUNS}`
    const listing = await this.#read(token, `${API}/repos/${this.#repo}/actions/workflows/${WORKFLOW}/runs?${query}`)
    return { find: (runId, ghRun) => this.#find(runId, token, listing, ghRun) }
  }

  /** One-shot lookup of a single run. */
  async find(runId: string): Promise<DispatchInfo | null> {
    if (!RUN_ID.test(String(runId))) throw new GitHubError('invalid run id')
    return (await this.lookup()).find(runId)
  }

  /**
   * The run whose title is exactly `OpenCI <runId>`, or null while it is not listed yet. Only workflow_dispatch runs of
   * ci.yml on main in the dedicated repository count; two matches are refused as ambiguous, never guessed.
   */
  async #find(runId: string, token: string, listing: unknown, ghRun?: number): Promise<DispatchInfo | null> {
    if (!RUN_ID.test(String(runId))) throw new GitHubError('invalid run id')
    let run = pickRun(this.#repo, listing, runId)
    // A recorded run can drop off the newest-50 listing while still running: read it by its recorded id.
    if (!run && ghRun !== undefined) {
      if (!isId(ghRun)) return null
      let body: unknown
      try {
        body = await this.#read(token, `${API}/repos/${this.#repo}/actions/runs/${ghRun}`)
      } catch (error) {
        if (error instanceof GitHubError && error.status === 404) return null
        throw error
      }
      if (!isObject(body)) throw new GitHubError('invalid GitHub response')
      run = pickRun(this.#repo, { workflow_runs: [body] }, runId)
      if (!run || run.id !== ghRun) return null
    }
    if (!run) return null

    const jobs = await this.#read(token, `${API}/repos/${this.#repo}/actions/runs/${run.id}/attempts/${run.attempt}/jobs?per_page=100`)
    const job = pickJob(jobs, run)
    if (!job) return { runId: run.id, jobId: null, status: run.status, conclusion: run.conclusion }

    const info: DispatchInfo = { runId: run.id, jobId: job.id, status: job.status, conclusion: job.conclusion }
    if (job.status !== 'completed') return info
    if (job.ran) info.ran = job.ran

    let report: Report | undefined
    let unreadable: GitHubError | undefined
    try {
      report = await this.#report(token, job.id)
    } catch (error) {
      if (!(error instanceof GitHubError)) throw error
      unreadable = error
    }
    if (report) {
      info.log = sanitizeLog(report.log, [token])
      info.reported = report.status
    }
    if (report?.limit) info.limit = report.limit
    if (report?.scope !== undefined) info.scope = parseScope(report.scope, token)
    // A green job only proves the runner finished; what the tests did is what its report says.
    if (job.conclusion === 'success') info.conclusion = report?.status ?? 'error'
    // A red job is a test failure only when the runner signed off a failed report; with no marker (crash before reporting,
    // unreadable or oversized log) or anything other than a failed verdict, GitHub's red job is an OpenCI error, not the user's test.
    else if (job.conclusion === 'failure') info.conclusion = report?.status === 'failed' ? 'failed' : 'error'
    if (unreadable) throw new LogUnavailableError(unreadable, info)
    return info
  }

  async cancel(runId: number): Promise<void> {
    if (!isId(runId)) throw new GitHubError('invalid run id')
    const token = await this.#token('write')
    const res = await this.#fetch(`${API}/repos/${this.#repo}/actions/runs/${runId}/cancel`, { method: 'POST', auth: `Bearer ${token}` }, [202, 409])
    void res.body?.cancel().catch(() => undefined)
  }

  async #readToken(): Promise<string> {
    if (!this.#reader || Date.now() >= this.#reader.until) {
      this.#seen.clear()
      this.#reader = undefined
      this.#reader = await this.#mint('read')
    }
    return this.#reader.token
  }

  /** JSON of a GET that is repeated every tick. A refused token is dropped, so the next lookup asks for a new one. */
  async #read(token: string, url: string): Promise<unknown> {
    const last = this.#seen.get(url)
    let res: Response
    try {
      res = await this.#fetch(url, { auth: `Bearer ${token}`, etag: last?.etag }, last ? [200, 304] : [200])
    } catch (error) {
      if (error instanceof GitHubError && error.status === 401 && this.#reader?.token === token) this.#reader = undefined
      throw error
    }
    if (last && res.status === 304) {
      last.used = true
      return last.body
    }
    const body = await parsed(res)
    const etag = res.headers.get('etag')
    if (etag) this.#seen.set(url, { etag, body, used: true })
    else this.#seen.delete(url)
    return body
  }

  async #token(actions: 'write'): Promise<string> {
    return (await this.#mint(actions)).token
  }

  /** Installation token for the dedicated repository only, which also proves the installation is active. */
  async #mint(actions: 'read' | 'write'): Promise<{ token: string; until: number }> {
    const created = await this.#json(
      `${API}/app/installations/${this.#installationId}/access_tokens`,
      {
        method: 'POST',
        auth: `Bearer ${this.#jwt()}`,
        body: { repositories: [this.#name], permissions: { actions, metadata: 'read' } },
      },
      201,
    )
    if (!isObject(created) || !isText(created.token)) throw new GitHubError('invalid GitHub response')
    const covered = created.repositories
    if (Array.isArray(covered) && !covered.every((item) => isObject(item) && item.full_name === this.#repo)) {
      throw new GitHubError('invalid GitHub response')
    }
    // Without a readable expiry the token serves one lookup.
    const expires = Date.parse(String(created.expires_at))
    return { token: created.token, until: Number.isNaN(expires) ? 0 : expires - TOKEN_MARGIN_MS }
  }

  /**
   * The runner's last OPENCI_REPORT line. The tests run before that line is written, so anything they print
   * themselves comes earlier; only the last marker counts and an unreadable one is not replaced by an older one.
   */
  async #report(token: string, jobId: number): Promise<Report | undefined> {
    // A finished job's report does not change, and it is asked for every tick until the order settles.
    const known = this.#reports.get(jobId)
    if (known) {
      known.used = true
      return known.report
    }
    const text = await this.#logs(token, jobId)
    if (text === undefined) return undefined
    let encoded: string | undefined
    for (const line of text.split('\n')) {
      if (line.length > MAX_REPORT_BYTES * 2) continue
      const found = MARKER.exec(line)
      if (found) encoded = found[1]
    }
    const report = encoded === undefined ? undefined : parseReport(encoded)
    if (report) this.#reports.set(jobId, { report, used: true })
    return report
  }

  /** Job log text, or undefined when GitHub or its log storage has none (404, 410) or it exceeds the size limit. The token goes to api.github.com only, never along the redirect. */
  async #logs(token: string, jobId: number): Promise<string | undefined> {
    let res = await this.#fetch(
      `${API}/repos/${this.#repo}/actions/jobs/${jobId}/logs`,
      { auth: `Bearer ${token}`, timeoutMs: LOG_TIMEOUT_MS },
      [200, ...NO_LOG, ...REDIRECTS],
      'manual',
    )
    if (REDIRECTS.has(res.status)) {
      const target = logLocation(res.headers.get('location'))
      void res.body?.cancel().catch(() => undefined)
      res = await this.#fetch(target, { timeoutMs: LOG_TIMEOUT_MS, accept: '*/*' }, [200, ...NO_LOG], 'manual')
    }
    // A job cancelled before it wrote anything has no log; that is "no report", not a failed lookup that would hold the order.
    if (NO_LOG.has(res.status)) {
      void res.body?.cancel().catch(() => undefined)
      return undefined
    }
    return readText(res, MAX_LOG_BYTES)
  }

  #jwt(): string {
    const now = Math.floor(Date.now() / 1000)
    const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
    // iat is backdated 60s for clock drift; exp stays well inside GitHub's 10 minute maximum.
    const unsigned = `${part({ alg: 'RS256', typ: 'JWT' })}.${part({ iat: now - 60, exp: now + 540, iss: this.#appId })}`
    return `${unsigned}.${createSign('RSA-SHA256').update(unsigned).sign(this.#key).toString('base64url')}`
  }

  async #fetch(url: string, call: Call, expected: readonly number[], redirect: RequestRedirect = 'error'): Promise<Response> {
    const headers: Record<string, string> = {
      Accept: call.accept ?? 'application/vnd.github+json',
      'User-Agent': JOB_NAME,
      'X-GitHub-Api-Version': '2022-11-28',
    }
    if (call.auth) headers.Authorization = call.auth
    if (call.etag) headers['If-None-Match'] = call.etag
    if (call.body !== undefined) headers['Content-Type'] = 'application/json'
    let res: Response
    try {
      res = await this.#request(url, {
        method: call.method ?? 'GET',
        headers,
        body: call.body === undefined ? undefined : JSON.stringify(call.body),
        redirect,
        signal: AbortSignal.timeout(call.timeoutMs ?? TIMEOUT_MS),
      })
    } catch {
      throw new GitHubError('GitHub unreachable')
    }
    if (!expected.includes(res.status)) {
      void res.body?.cancel().catch(() => undefined)
      throw new GitHubError(`GitHub responded ${res.status}`, res.status)
    }
    return res
  }

  async #json(url: string, call: Call, expected = 200): Promise<unknown> {
    return parsed(await this.#fetch(url, call, [expected]))
  }
}

function forgetUnused<K>(kept: Map<K, { used: boolean }>): void {
  for (const [key, entry] of kept) {
    if (entry.used) entry.used = false
    else kept.delete(key)
  }
}

async function parsed(res: Response): Promise<unknown> {
  try {
    return await res.json()
  } catch {
    throw new GitHubError('invalid GitHub response')
  }
}

function pickRun(repo: string, listing: unknown, runId: string): Run | undefined {
  if (!isObject(listing) || !Array.isArray(listing.workflow_runs)) throw new GitHubError('invalid GitHub response')
  const title = `OpenCI ${runId}`
  const isOurs = (value: unknown) =>
    value === title || (typeof value === 'string' && value.startsWith(`${title} `) && TARGET.test(value.slice(title.length + 1)))
  const matches: Run[] = []
  for (const item of listing.workflow_runs) {
    if (!isObject(item) || !isOurs(item.display_title) || item.event !== 'workflow_dispatch' || item.head_branch !== REF) continue
    if (!isObject(item.repository) || item.repository.full_name !== repo) continue
    const conclusion = conclusionOf(item.conclusion)
    if (!isId(item.id) || !isId(item.run_attempt) || !isText(item.status) || conclusion === undefined) continue
    matches.push({ id: item.id, attempt: item.run_attempt, status: item.status, conclusion })
  }
  if (matches.length > 1) throw new GitHubError('ambiguous run')
  return matches[0]
}

function pickJob(listing: unknown, run: Run): Job | undefined {
  if (!isObject(listing) || !Array.isArray(listing.jobs)) throw new GitHubError('invalid GitHub response')
  for (const item of listing.jobs) {
    if (!isObject(item) || item.name !== JOB_NAME || item.run_id !== run.id) continue
    if (item.run_attempt !== undefined && item.run_attempt !== run.attempt) continue
    const conclusion = conclusionOf(item.conclusion)
    if (!isId(item.id) || !isText(item.status) || conclusion === undefined) continue
    const start = Date.parse(String(item.started_at)), end = Date.parse(String(item.completed_at))
    return { id: item.id, status: item.status, conclusion, ...(isId(item.runner_id) && end >= start ? { ran: { start, end } } : {}) }
  }
  return undefined
}

function parseReport(encoded: string): Report | undefined {
  if (encoded.length > MAX_REPORT_BYTES || !BASE64.test(encoded)) return undefined
  let value: unknown
  try {
    value = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'))
  } catch {
    return undefined
  }
  if (!isObject(value) || typeof value.log !== 'string') return undefined
  const status = value.status
  if (status !== 'passed' && status !== 'failed' && status !== 'error') return undefined
  return {
    status,
    log: value.log,
    ...(value.limit === 'memory' ? { limit: 'memory' as const } : {}),
    ...(value.scope !== undefined ? { scope: value.scope } : {}),
  }
}

/** What the run covered, or null when the runner sent something else: then nobody may take the run for a full pass. */
function parseScope(value: unknown, token: string): RunScope | null {
  const count = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0
  if (!isObject(value) || typeof value.ran !== 'string' || typeof value.more !== 'boolean') return null
  const { jobs, total, tests, notRun, more } = value
  if (!count(jobs) || jobs > 1 || !count(total) || !count(tests) || !Array.isArray(notRun) || notRun.length > MAX_SCOPE_JOBS) return null
  if (!notRun.every((name): name is string => typeof name === 'string') || total < jobs + notRun.length) return null
  // One line each and redacted by itself, so a name cannot take the line after it along.
  const clean = (name: string) => sanitizeLog(name.slice(0, MAX_SCOPE_NAME), [token]).replace(/\s+/g, ' ').trim() || '?'
  // An older runner sends nothing about left-out steps.
  const { leftOut = [], leftOutTotal = 0, notCode = null } = value
  if (!Array.isArray(leftOut) || leftOut.length > MAX_SCOPE_JOBS || !leftOut.every((step): step is string => typeof step === 'string')) return null
  if (!count(leftOutTotal) || leftOutTotal < leftOut.length || (notCode !== null && typeof notCode !== 'string')) return null
  const jobKey = typeof value.jobKey === 'string' && /^[0-9a-f]{64}$/.test(value.jobKey) ? value.jobKey : undefined
  return { ran: clean(value.ran), jobs, total, more, notRun: notRun.map(clean), tests, ...(value.leftOut === undefined ? {} : { leftOut: leftOut.map(clean), leftOutTotal, notCode: notCode === null ? null : clean(notCode) }), ...(jobKey ? { jobKey } : {}) }
}

/** The redirect target: https on a GitHub log host, no credentials, no custom port. */
function logLocation(location: string | null): string {
  let url: URL
  try {
    url = new URL(String(location))
  } catch {
    throw new GitHubError('invalid log redirect')
  }
  const trusted = LOG_HOSTS.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`))
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !trusted) throw new GitHubError('invalid log redirect')
  return url.toString()
}

async function readText(res: Response, limit: number): Promise<string | undefined> {
  const reader = res.body?.getReader()
  if (!reader) return ''
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > limit) {
        await reader.cancel().catch(() => undefined)
        return undefined
      }
      chunks.push(value)
    }
  } catch {
    throw new GitHubError('GitHub unreachable')
  }
  return Buffer.concat(chunks).toString('utf8')
}
