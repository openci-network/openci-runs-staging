import { createHash, createHmac, createPrivateKey, createSign, timingSafeEqual, type KeyObject } from 'node:crypto'
import type { PullRequestSnapshot } from './types'

import type { Account, NameListener, Repository, ResolvedRef } from './types'

export type { Repository }

type Config = {
  appId: string
  clientId: string
  clientSecret: string
  privateKey: string
  slug: string
  origin: string
  webhookSecret: string
}

type Stage = 'queued' | 'in_progress' | 'success' | 'failure' | 'cancelled' | 'neutral'
type CheckNote = { title: string; summary: string }

// GitHub 는 요약이 65,535 를 넘으면 체크를 받지 않는다. 글자가 아니라 바이트로 센다(한글은 한 글자가 3바이트).
const MAX_SUMMARY_BYTES = 60_000
const MAX_SUMMARY_LINES = 200

/** The summary within GitHub's limit. A line that does not fit goes as a whole: a cut one could lose the backtick that keeps a name from being a link. */
function fitSummary(summary: string): string {
  let bytes = 0
  const lines = summary.split('\n')
  const kept = lines.slice(0, MAX_SUMMARY_LINES).filter((line) => {
    const size = Buffer.byteLength(line) + 1
    if (bytes + size > MAX_SUMMARY_BYTES) return false
    bytes += size
    return true
  })
  return kept.length === lines.length ? summary : `${kept.join('\n')}\n\n…`
}

type Call = { method?: string; auth?: string; body?: unknown; accept?: string }

/** The check was sent, but another open check of the run is left; only that is to be tried again. */
export class DuplicateCheckLeft extends Error {
  constructor(readonly checkId: number, cause: unknown) {
    super(`duplicate check not closed: ${cause instanceof Error ? cause.message : String(cause)}`)
    this.name = 'DuplicateCheckLeft'
  }
}

/** Carries only the HTTP status and a suspended flag; never a response body, header or token. */
export class GitHubError extends Error {
  readonly status: number | undefined
  /** GitHub answered 403 because the installation is suspended (a permanent state, not a rate limit). */
  readonly suspended: boolean
  constructor(message: string, status?: number, suspended = false) {
    super(message)
    this.name = 'GitHubError'
    this.status = status
    this.suspended = suspended
  }
}

/** The installation no longer covers the repository (HTTP 404/422), or the repository is no longer public. */
export class RepoUnavailableError extends GitHubError {
  constructor(message: string, status?: number) {
    super(message, status)
    this.name = 'RepoUnavailableError'
  }
}

/** The commits lookup answered 422 (no commit for the ref) or 409 (empty repository): the ref cannot be resolved, not an outage. */
export class RefNotFoundError extends GitHubError {
  constructor(message: string, status?: number) {
    super(message, status)
    this.name = 'RefNotFoundError'
  }
}

const GONE_STATUSES = new Set([404, 422])
const API = 'https://api.github.com'
const WEB = 'https://github.com'
const TIMEOUT_MS = 10_000
/** After this long in one check(), no further duplicate is closed: with the last request it must end well within CHECK_LEASE_MS. */
const CLEANUP_MS = 60_000
const PAGE_SIZE = 100
const CHECK_NAME = 'OpenCI'
/** GitHub keeps at most 1000 check runs of one name on a commit. */
const CHECK_PAGES = 10
const VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/
const SHA = /^[0-9a-f]{40}$/i
const FULL_NAME = /^[A-Za-z0-9-]+\/(?!\.{1,2}$)[A-Za-z0-9._-]+$/
const RUN_ID = /^[A-Za-z0-9][\w.-]{0,127}$/
const RUNNER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const UNSAFE_REF = /[\x00-\x20\x7f~^:?*[\\]/

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const isId = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0
const isText = (value: unknown): value is string => typeof value === 'string' && value.length > 0

function required(name: string, value: unknown): string {
  if (!isText(value)) throw new GitHubError(`${name} is required`)
  return value
}

function assertRepository(repo: Repository): void {
  if (!isId(repo?.id) || !isId(repo.installationId) || !FULL_NAME.test(String(repo.fullName))) {
    throw new GitHubError('invalid repository')
  }
}

/** Git ref -> URL path. Rejects anything that could leave the commits endpoint or is not a valid ref. */
function refPath(ref: string): string {
  if (!isText(ref) || ref.length > 255 || UNSAFE_REF.test(ref) || ref.includes('..') || ref.includes('@{')) {
    throw new GitHubError('invalid ref')
  }
  const segments = ref.split('/')
  if (segments.some((segment) => segment === '' || segment === '.' || segment.endsWith('.lock'))) {
    throw new GitHubError('invalid ref')
  }
  return segments.map(encodeURIComponent).join('/')
}

export function isValidRef(ref: string): boolean {
  try {
    refPath(ref)
    return true
  } catch {
    return false
  }
}

export class GitHub {
  readonly #appId: number
  readonly #clientId: string
  readonly #clientSecret: string
  readonly #slug: string
  readonly #origin: string
  readonly #http: AppTransport

  readonly #clock: () => number

  constructor(config: Config, request: typeof fetch = fetch, clock: () => number = () => performance.now()) {
    this.#clock = clock
    if (!/^\d+$/.test(String(config.appId))) throw new GitHubError('invalid appId')
    if (!/^[A-Za-z0-9-]+$/.test(String(config.slug))) throw new GitHubError('invalid slug')
    this.#appId = Number(config.appId)
    this.#clientId = required('clientId', config.clientId)
    this.#clientSecret = required('clientSecret', config.clientSecret)
    this.#slug = config.slug
    this.#origin = parseOrigin(config.origin)
    this.#http = new AppTransport(this.#clientId, config.privateKey, config.webhookSecret, request)
  }

  hearNames(listener: NameListener): void {
    this.#http.heard = listener
  }

  installUrl(state: string): string {
    const url = new URL(`${WEB}/apps/${this.#slug}/installations/new`)
    url.searchParams.set('state', required('state', state))
    return url.toString()
  }

  authorizeUrl(state: string, verifier: string): string {
    if (!VERIFIER.test(String(verifier))) throw new GitHubError('invalid PKCE verifier')
    const url = new URL(`${WEB}/login/oauth/authorize`)
    url.searchParams.set('client_id', this.#clientId)
    url.searchParams.set('redirect_uri', `${this.#origin}/auth/callback`)
    url.searchParams.set('state', required('state', state))
    url.searchParams.set('code_challenge', createHash('sha256').update(verifier).digest('base64url'))
    url.searchParams.set('code_challenge_method', 'S256')
    return url.toString()
  }

  /** `discard` gets the token of a login that fails after GitHub granted it: only the caller knows whether another session uses that token. */
  async login(code: string, verifier: string, discard: (token: string) => Promise<void>): Promise<{ email: string; token: string; githubId: number }> {
    required('code', code)
    if (!VERIFIER.test(String(verifier))) throw new GitHubError('invalid PKCE verifier')
    // GitHub reports a rejected code with HTTP 200 and an "error" field.
    const granted = await this.#http.json(`${WEB}/login/oauth/access_token`, {
      method: 'POST',
      accept: 'application/json',
      body: {
        client_id: this.#clientId,
        client_secret: this.#clientSecret,
        code,
        redirect_uri: `${this.#origin}/auth/callback`,
        code_verifier: verifier,
      },
    })
    if (!isObject(granted) || !isText(granted.access_token) || String(granted.token_type).toLowerCase() !== 'bearer') {
      throw new GitHubError('login rejected')
    }
    const token = granted.access_token
    try {
      const emails = await this.#http.json(`${API}/user/emails?per_page=${PAGE_SIZE}`, { auth: `Bearer ${token}` })
      const primary = Array.isArray(emails)
        ? emails.find((entry) => isObject(entry) && entry.primary === true && entry.verified === true && isText(entry.email) && entry.email.includes('@'))
        : undefined
      if (!primary) throw new GitHubError('no verified primary email')
      // The account id links this user to the organizations whose OpenCI Runners installation they made.
      const profile = await this.#http.json(`${API}/user`, { auth: `Bearer ${token}` })
      if (!isObject(profile) || !isId(profile.id)) throw new GitHubError('invalid GitHub response')
      return { email: primary.email, token, githubId: profile.id }
    } catch (error) {
      await discard(token)
      throw error
    }
  }

  async revoke(token: string): Promise<void> {
    const basic = Buffer.from(`${this.#clientId}:${this.#clientSecret}`).toString('base64')
    await this.#http.fetch(
      `${API}/applications/${encodeURIComponent(this.#clientId)}/token`,
      { method: 'DELETE', auth: `Basic ${basic}`, body: { access_token: required('token', token) } },
      204,
    )
  }

  /** GitHub accounts this app is installed on, each with the public repositories on which the user is admin. */
  async accounts(token: string): Promise<Account[]> {
    const accounts: Account[] = []
    for (const { installation, repositories } of await this.#installed(token)) {
      const account = installation.account
      if (!isObject(account) || !isText(account.login)) throw new GitHubError('invalid GitHub response')
      accounts.push({
        login: account.login,
        org: account.type === 'Organization',
        installationId: installation.id,
        suspended: isSuspended(installation),
        repositories,
      })
    }
    return accounts
  }

  /** Public repositories of this app's active installations on which the user is admin. */
  async repositories(token: string): Promise<Repository[]> {
    const found = new Map<number, Repository>()
    for (const { repositories } of await this.#installed(token)) for (const repo of repositories) found.set(repo.id, repo)
    return [...found.values()]
  }

  /** Installations: one page; repositories: every page, until GitHub returns a short one. A suspended installation lists none. */
  async #installed(token: string): Promise<{ installation: Record<string, unknown> & { id: number }; repositories: Repository[] }[]> {
    const auth = `Bearer ${required('token', token)}`
    const installed = await this.#http.json(`${API}/user/installations?per_page=${PAGE_SIZE}`, { auth })
    if (!isObject(installed) || !Array.isArray(installed.installations)) throw new GitHubError('invalid GitHub response')

    const found = []
    for (const installation of installed.installations) {
      if (!isObject(installation) || !isId(installation.id)) continue
      if (installation.app_id !== undefined && installation.app_id !== this.#appId) continue
      const repositories = new Map<number, Repository>()
      for (let page = 1; !isSuspended(installation); page += 1) {
        const query = page === 1 ? `per_page=${PAGE_SIZE}` : `per_page=${PAGE_SIZE}&page=${page}`
        const listing = await this.#http.json(`${API}/user/installations/${installation.id}/repositories?${query}`, { auth })
        if (!isObject(listing) || !Array.isArray(listing.repositories)) throw new GitHubError('invalid GitHub response')
        for (const item of listing.repositories) {
          const repo = adminPublicRepository(item, installation.id)
          if (repo) repositories.set(repo.id, repo)
        }
        if (listing.repositories.length < PAGE_SIZE) break
      }
      found.push({ installation: { ...installation, id: installation.id }, repositories: [...repositories.values()] })
    }
    return found
  }

  async resolve(repo: Repository, ref: string): Promise<ResolvedRef> {
    const path = refPath(ref)
    const access = await this.#access(repo, { contents: 'read' })
    let res: Response
    try {
      res = await this.#http.fetch(
        `${API}/repos/${access.fullName}/commits/${path}`,
        { auth: `Bearer ${access.token}`, accept: 'application/vnd.github.sha' },
        200,
      )
    } catch (error) {
      // GitHub answers 422 ("No commit found for SHA: <ref>") for a ref it cannot find and 409 ("Git Repository is empty.") for an empty repository.
      if (error instanceof GitHubError && (error.status === 422 || error.status === 409)) {
        throw new RefNotFoundError(error.message, error.status)
      }
      throw error
    }
    const sha = (await res.text().catch(() => '')).trim().toLowerCase()
    if (!SHA.test(sha) || (SHA.test(ref) && sha !== ref.toLowerCase())) throw new GitHubError('invalid GitHub response')
    return { sha, fullName: access.fullName }
  }

  async currentName(repo: Repository): Promise<{ fullName: string }> {
    const { fullName } = await this.#access(repo, { contents: 'read' })
    return { fullName }
  }

  async pullRequest(repo: Repository, pr: number): Promise<PullRequestSnapshot> {
    if (!isId(pr)) throw new GitHubError('invalid pull request')
    const access = await this.#access(repo, { pull_requests: 'read' })
    const result = await this.#http.unlessGone(
      this.#http.json(`${API}/repos/${access.fullName}/pulls/${pr}`, { auth: `Bearer ${access.token}` }),
    )
    if (
      !isObject(result) ||
      !isObject(result.head) ||
      !isText(result.head.sha) ||
      !SHA.test(result.head.sha) ||
      (result.state !== 'open' && result.state !== 'closed')
    ) {
      throw new GitHubError('invalid GitHub response')
    }
    const updatedAt = isText(result.updated_at) ? Date.parse(result.updated_at) : NaN
    return { state: result.state, headSha: result.head.sha.toLowerCase(), ...(Number.isNaN(updatedAt) ? {} : { updatedAt }) }
  }

  verifyWebhook(raw: string, signature: string): boolean {
    return this.#http.verifyWebhook(raw, signature)
  }

  /**
   * Creates or updates the check run of one run and returns its id. A create first looks for the check an earlier attempt left
   * behind: a server that died, or a create whose answer was lost. A result also closes every other open check of the run, so
   * a duplicate from a server without this rule does not stay pending on the pull request. If only that fails, it throws
   * DuplicateCheckLeft; the retry passes `sent` and closes what is still open without sending the result again.
   */
  async check(repo: Repository, sha: string, runId: string, stage: Stage, checkId?: number, note?: CheckNote, sent = false): Promise<number> {
    if (!SHA.test(String(sha))) throw new GitHubError('invalid sha')
    if (!RUN_ID.test(String(runId))) throw new GitHubError('invalid run id')
    if (checkId !== undefined && !isId(checkId)) throw new GitHubError('invalid check id')
    const running = stage === 'queued' || stage === 'in_progress'
    if (!running && !['success', 'failure', 'cancelled', 'neutral'].includes(stage)) throw new GitHubError('invalid stage')

    const begun = this.#clock()
    const access = await this.#access(repo, { checks: 'write' })
    const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
    const body = {
      details_url: `${this.#origin}/app/runs/${runId}`,
      external_id: runId,
      ...(running ? { status: stage } : { status: 'completed', conclusion: stage, completed_at: now }),
      ...(stage === 'in_progress' ? { started_at: now } : {}),
      ...(note ? { output: { title: note.title, summary: fitSummary(note.summary) } } : {}),
    }
    const url = `${API}/repos/${access.fullName}/check-runs`
    const auth = `Bearer ${access.token}`
    const send = async (id?: number): Promise<number> => {
      const result =
        id === undefined
          ? await this.#http.json(url, { method: 'POST', auth, body: { name: CHECK_NAME, head_sha: sha.toLowerCase(), ...body } }, 201)
          : await this.#http.json(`${url}/${id}`, { method: 'PATCH', auth, body }, 200)
      if (!isObject(result) || !isId(result.id)) throw new GitHubError('invalid GitHub response')
      return result.id
    }
    const known = checkId === undefined ? await this.#checksOf(access.fullName, auth, sha, runId) : []
    const closing = sent && !running && checkId !== undefined
    const id = closing ? checkId : await send(checkId ?? known[0]?.id)
    if (running) return id
    let left: unknown
    const keep = (error: unknown) => { left ??= error }
    const all = checkId === undefined ? known : await this.#checksOf(access.fullName, auth, sha, runId).catch((error) => { keep(error); return [] })
    // One that GitHub refuses must not keep the others open, but many that time out must not outlive the caller's lease.
    for (const [index, other] of all.filter((check) => check.open && (closing || check.id !== id)).entries()) {
      if (index > 0 && this.#clock() - begun >= CLEANUP_MS) {
        keep(new GitHubError('no time left to close the other checks'))
        break
      }
      await send(other.id).catch(keep)
    }
    if (left !== undefined) throw new DuplicateCheckLeft(id, left)
    return id
  }

  /** This app's check runs for one run of OpenCI. */
  async #checksOf(fullName: string, auth: string, sha: string, runId: string): Promise<{ id: number; open: boolean }[]> {
    const found: { id: number; open: boolean }[] = []
    for (let page = 1; page <= CHECK_PAGES; page++) {
      const query = `check_name=${CHECK_NAME}&app_id=${this.#appId}&filter=all&per_page=${PAGE_SIZE}&page=${page}`
      const list = await this.#http.json(`${API}/repos/${fullName}/commits/${sha.toLowerCase()}/check-runs?${query}`, { auth })
      if (!isObject(list) || !Array.isArray(list.check_runs)) throw new GitHubError('invalid GitHub response')
      for (const item of list.check_runs) {
        if (!isObject(item) || !isId(item.id) || item.external_id !== runId) continue
        if (isObject(item.app) && item.app.id === this.#appId) found.push({ id: item.id, open: item.status !== 'completed' })
      }
      if (list.check_runs.length < PAGE_SIZE) break
    }
    return found
  }

  /** Installation token limited to this one repository; see AppTransport.access. */
  #access(repo: Repository, permissions: Permissions): Promise<{ token: string; fullName: string }> {
    assertRepository(repo)
    return this.#http.access(repo.installationId, repo.id, permissions)
  }
}

type Permissions = Record<string, 'read' | 'write'>

/** JWT-signed app calls, installation tokens and webhook signatures, shared by the OpenCI app and the OpenCI Runners app. */
class AppTransport {
  readonly #iss: string
  readonly #key: KeyObject
  readonly #webhookSecret: string
  readonly #request: (input: string, init: RequestInit) => Promise<Response>
  /** Called with the id and name of every repository in any JSON response, before the caller sees the response. */
  heard: NameListener = () => {}

  constructor(iss: string, privateKey: unknown, webhookSecret: unknown, request: typeof fetch) {
    this.#iss = iss
    this.#webhookSecret = required('webhookSecret', webhookSecret)
    try {
      // Env files commonly store the PEM with literal "\n" sequences.
      this.#key = createPrivateKey(required('privateKey', privateKey).replace(/\\n/g, '\n'))
    } catch {
      throw new GitHubError('invalid privateKey')
    }
    this.#request = (input, init) => request(input, init)
  }

  verifyWebhook(raw: string, signature: string): boolean {
    const match = /^sha256=([0-9a-f]{64})$/i.exec(String(signature))
    if (!match || typeof raw !== 'string') return false
    const expected = createHmac('sha256', this.#webhookSecret).update(raw).digest()
    return timingSafeEqual(expected, Buffer.from(match[1]!, 'hex'))
  }

  /** A short-lived installation token, optionally limited to one repository. It is never cached and no public method returns it. */
  async token(installationId: number, permissions: Permissions, repositoryId?: number): Promise<string> {
    const created = await this.unlessGone(
      this.json(
        `${API}/app/installations/${installationId}/access_tokens`,
        { method: 'POST', auth: `Bearer ${this.#jwt()}`, body: { ...(repositoryId === undefined ? {} : { repository_ids: [repositoryId] }), permissions } },
        201,
      ),
    )
    if (!isObject(created) || !isText(created.token)) throw new GitHubError('invalid GitHub response')
    return created.token
  }

  /**
   * Mints a token limited to one repository, which also proves the installation is active and still covers it,
   * then re-checks that the repository is public.
   */
  async access(installationId: number, repositoryId: number, permissions: Permissions): Promise<{ token: string; fullName: string }> {
    const token = await this.token(installationId, permissions, repositoryId)
    const live = await this.unlessGone(this.json(`${API}/repositories/${repositoryId}`, { auth: `Bearer ${token}` }))
    if (!isObject(live) || live.id !== repositoryId || !isText(live.full_name) || !FULL_NAME.test(live.full_name)) {
      throw new GitHubError('invalid GitHub response')
    }
    if (live.private !== false) throw new RepoUnavailableError('repository is not public')
    // The live name, looked up by id: a stale name could redirect (and downgrade a POST) or hit a different repository.
    return { token, fullName: live.full_name }
  }

  async unlessGone<T>(work: Promise<T>): Promise<T> {
    try {
      return await work
    } catch (error) {
      if (error instanceof GitHubError && error.status !== undefined && (GONE_STATUSES.has(error.status) || error.suspended)) {
        throw new RepoUnavailableError(error.message, error.status)
      }
      throw error
    }
  }

  #jwt(): string {
    const now = Math.floor(Date.now() / 1000)
    const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
    // iat is backdated 60s for clock drift; exp stays well inside GitHub's 10 minute maximum.
    const unsigned = `${part({ alg: 'RS256', typ: 'JWT' })}.${part({ iat: now - 60, exp: now + 540, iss: this.#iss })}`
    return `${unsigned}.${createSign('RSA-SHA256').update(unsigned).sign(this.#key).toString('base64url')}`
  }

  async fetch(url: string, call: Call, expected: number): Promise<Response> {
    const headers: Record<string, string> = {
      Accept: call.accept ?? 'application/vnd.github+json',
      'User-Agent': CHECK_NAME,
      'X-GitHub-Api-Version': '2022-11-28',
    }
    if (call.auth) headers.Authorization = call.auth
    if (call.body !== undefined) headers['Content-Type'] = 'application/json'
    let res: Response
    try {
      res = await this.#request(url, {
        method: call.method ?? 'GET',
        headers,
        body: call.body === undefined ? undefined : JSON.stringify(call.body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
    } catch {
      throw new GitHubError('GitHub unreachable')
    }
    if (res.status !== expected) {
      // A suspended installation answers 403 forever; a rate limit also uses 403, so read only enough of the body to tell them apart.
      let suspended = false
      if (res.status === 403) suspended = /installation (?:has been|is) suspended/i.test(await res.text().catch(() => ''))
      else void res.body?.cancel().catch(() => undefined)
      throw new GitHubError(`GitHub responded ${res.status}`, res.status, suspended)
    }
    return res
  }

  async json(url: string, call: Call, expected = 200): Promise<unknown> {
    const res = await this.fetch(url, call, expected)
    try {
      return JSON.parse(await res.text(), (_key, value: unknown) => {
        if (isObject(value) && isId(value.id) && isText(value.full_name)) this.heard(value.id, value.full_name)
        return value
      })
    } catch {
      throw new GitHubError('invalid GitHub response')
    }
  }
}

/** A repository whose job gets a runner: the Runners app installation on its organization, the repository and its current name. */
export type RunnerTarget = { installationId: number; repoId: number; fullName: string }

type RunnersConfig = { appId: string; privateKey: string; webhookSecret: string; slug: string }

/** The runner group OpenCI keeps in each organization: selected repositories only, public ones allowed. */
export const RUNNER_GROUP = 'OpenCI'

/**
 * The separate, optional "OpenCI Runners" app. It is organization-only: Self-hosted runners (write) on the
 * organization, Actions (read) and Metadata (read) on repositories, and no repository Administration.
 */
export class RunnersApp {
  readonly #slug: string
  readonly #http: AppTransport
  /** Runner group id per organization, found or created once. */
  readonly #groups = new Map<string, number>()
  /** Group creation in flight per organization, shared by concurrent calls that listed before it existed. */
  readonly #creatingGroups = new Map<string, Promise<number>>()

  constructor(config: RunnersConfig, request: typeof fetch = fetch) {
    if (!/^\d+$/.test(String(config.appId))) throw new GitHubError('invalid appId')
    if (!/^[A-Za-z0-9-]+$/.test(String(config.slug))) throw new GitHubError('invalid slug')
    this.#slug = config.slug
    this.#http = new AppTransport(config.appId, config.privateKey, config.webhookSecret, request)
  }

  hearNames(listener: NameListener): void {
    this.#http.heard = listener
  }

  installUrl(): string {
    return `${WEB}/apps/${this.#slug}/installations/new`
  }

  verifyWebhook(raw: string, signature: string): boolean {
    return this.#http.verifyWebhook(raw, signature)
  }

  /** One Actions job as GitHub sees it; null when GitHub no longer has it. Also proves the repository is still public. */
  async job(target: RunnerTarget, jobId: number): Promise<{ status: string; conclusion: string | null; runnerName?: string | null; runnerId?: number | null } | null> {
    if (!isId(jobId)) throw new GitHubError('invalid job id')
    assertTarget(target)
    const access = await this.#http.access(target.installationId, target.repoId, { actions: 'read' })
    let job: unknown
    try {
      job = await this.#http.json(`${API}/repos/${access.fullName}/actions/jobs/${jobId}`, { auth: `Bearer ${access.token}` })
    } catch (error) {
      if (error instanceof GitHubError && error.status === 404) return null
      throw error
    }
    if (!isObject(job) || !isText(job.status)) throw new GitHubError('invalid GitHub response')
    const out: { status: string; conclusion: string | null; runnerName?: string | null; runnerId?: number | null } = {
      status: job.status, conclusion: isText(job.conclusion) ? job.conclusion : null };
    if (isText(job.runner_name)) out.runnerName = job.runner_name;
    if (isId(job.runner_id)) out.runnerId = job.runner_id;
    return out
  }

  /**
   * A one-time runner for exactly one job, registered in the organization's OpenCI runner group, which only the
   * repositories OpenCI served can use. The encoded configuration goes only to the caller: it is never logged,
   * cached or put in an error message.
   */
  async jitConfig(target: RunnerTarget, name: string, label: string): Promise<{ runnerId: number; encoded: string }> {
    if (!RUNNER_NAME.test(String(name)) || !RUNNER_NAME.test(String(label))) throw new GitHubError('invalid runner name')
    const org = organization(target)
    const token = await this.#http.token(target.installationId, ORG_RUNNERS)
    const auth = `Bearer ${token}`
    let groupId = await this.#http.unlessGone(this.#group(org, auth))
    try {
      await this.#http.fetch(`${API}/orgs/${org}/actions/runner-groups/${groupId}/repositories/${target.repoId}`, { method: 'PUT', auth }, 204)
    } catch (error) {
      if (!(error instanceof GitHubError && error.status === 404)) throw error
      // The group was deleted in the organization settings: forget it and make it again once.
      if (this.#groups.get(org) === groupId) this.#groups.delete(org)
      groupId = await this.#http.unlessGone(this.#group(org, auth))
      // A second 404 here means the organization or the repository is gone, not the group: stop retrying.
      await this.#http.unlessGone(
        this.#http.fetch(`${API}/orgs/${org}/actions/runner-groups/${groupId}/repositories/${target.repoId}`, { method: 'PUT', auth }, 204),
      )
    }
    const made = await this.#http.unlessGone(
      this.#http.json(
        `${API}/orgs/${org}/actions/runners/generate-jitconfig`,
        { method: 'POST', auth, body: { name, runner_group_id: groupId, labels: [label], work_folder: '_work' } },
        201,
      ),
    )
    if (!isObject(made) || !isObject(made.runner) || !isId(made.runner.id) || !isText(made.encoded_jit_config)) {
      throw new GitHubError('invalid GitHub response')
    }
    return { runnerId: made.runner.id, encoded: made.encoded_jit_config }
  }

  /** The organization's OpenCI group id, created when missing; concurrent calls for one organization share one creation. */
  async #group(org: string, auth: string): Promise<number> {
    const known = this.#groups.get(org)
    if (known !== undefined) return known
    const list = await this.#http.json(`${API}/orgs/${org}/actions/runner-groups?per_page=100`, { auth })
    const groups = isObject(list) && Array.isArray(list.runner_groups) ? list.runner_groups : []
    const found = groups.find((group): group is Record<string, unknown> => isObject(group) && group.name === RUNNER_GROUP)
    if (found) {
      if (!isId(found.id)) throw new GitHubError('invalid GitHub response')
      const id = found.id
      if (found.allows_public_repositories !== true || found.visibility !== 'selected') {
        await this.#http.fetch(`${API}/orgs/${org}/actions/runner-groups/${id}`, { method: 'PATCH', auth, body: { name: RUNNER_GROUP, visibility: 'selected', allows_public_repositories: true } }, 200)
      }
      this.#groups.set(org, id)
      return id
    }
    // Another call may have created the group while this one listed.
    const created = this.#groups.get(org)
    if (created !== undefined) return created
    let creating = this.#creatingGroups.get(org)
    if (!creating) {
      creating = this.#createGroup(org, auth)
      this.#creatingGroups.set(org, creating)
      const settled = creating
      const done = () => {
        if (this.#creatingGroups.get(org) === settled) this.#creatingGroups.delete(org)
      }
      void creating.then(done, done)
    }
    return creating
  }

  /** Creates the organization's OpenCI group once and remembers its id for later calls. */
  async #createGroup(org: string, auth: string): Promise<number> {
    const made = await this.#http.json(
      `${API}/orgs/${org}/actions/runner-groups`,
      { method: 'POST', auth, body: { name: RUNNER_GROUP, visibility: 'selected', allows_public_repositories: true } },
      201,
    )
    if (!isObject(made) || !isId(made.id)) throw new GitHubError('invalid GitHub response')
    this.#groups.set(org, made.id)
    return made.id
  }

  /** Removes a runner that never took its job. Already gone (404) counts as removed. */
  async deleteRunner(target: RunnerTarget, runnerId: number): Promise<void> {
    if (!isId(runnerId)) throw new GitHubError('invalid runner id')
    const org = organization(target)
    const token = await this.#http.token(target.installationId, ORG_RUNNERS)
    try {
      await this.#http.fetch(`${API}/orgs/${org}/actions/runners/${runnerId}`, { method: 'DELETE', auth: `Bearer ${token}` }, 204)
    } catch (error) {
      if (!(error instanceof GitHubError && error.status === 404)) throw error
    }
  }
}

const ORG_RUNNERS: Permissions = { organization_self_hosted_runners: 'write' }

function assertTarget(target: RunnerTarget): void {
  if (!isId(target?.installationId) || !isId(target.repoId) || !FULL_NAME.test(String(target.fullName))) throw new GitHubError('invalid repository')
}

function organization(target: RunnerTarget): string {
  assertTarget(target)
  return target.fullName.split('/')[0]!
}

function parseOrigin(origin: string): string {
  let url: URL
  try {
    url = new URL(origin)
  } catch {
    throw new GitHubError('invalid origin')
  }
  if (!/^https?:$/.test(url.protocol) || url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
    throw new GitHubError('invalid origin')
  }
  return url.origin
}

function adminPublicRepository(item: unknown, installationId: number): Repository | undefined {
  if (!isObject(item) || !isId(item.id) || !isText(item.full_name) || !FULL_NAME.test(item.full_name) || !isText(item.default_branch)) return undefined
  if (item.private !== false || !isObject(item.permissions) || item.permissions.admin !== true) return undefined
  const pushedAt = isText(item.pushed_at) ? Date.parse(item.pushed_at) : NaN
  return {
    id: item.id,
    fullName: item.full_name,
    installationId,
    defaultBranch: item.default_branch,
    ...(Number.isNaN(pushedAt) ? {} : { pushedAt }),
  }
}

function isSuspended(installation: Record<string, unknown>): boolean {
  return installation.suspended_at !== null && installation.suspended_at !== undefined
}
