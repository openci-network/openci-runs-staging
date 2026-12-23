import { beforeEach, describe, expect, test } from 'bun:test'
import { createHmac, createPublicKey, createVerify, generateKeyPairSync } from 'node:crypto'
import { GitHub, GitHubError, RefNotFoundError, RepoUnavailableError, RunnersApp, type Repository, type RunnerTarget } from './github'

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
})

const config = {
  appId: '123',
  clientId: 'Iv1.client',
  clientSecret: 'client-secret-value',
  privateKey,
  slug: 'openci',
  origin: 'https://ci.example.com',
  webhookSecret: 'hook-secret-value',
}

const USER_TOKEN = 'ghu_usertoken'
const INSTALL_TOKEN = 'ghs_installtoken'
const SHA = 'a'.repeat(40)
const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'
const repo: Repository = { id: 42, fullName: 'octo/hello', installationId: 7, defaultBranch: 'main' }

type Recorded = { method: string; url: string; headers: Headers; body: string }

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

/** Routes are "METHOD url"; anything unrouted answers 404 and shows up in `calls`. */
function mockGitHub(routes: Record<string, () => Response>) {
  const calls: Recorded[] = []
  const request = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = {
      method: init?.method ?? 'GET',
      url: String(input),
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? init.body : '',
    }
    calls.push(call)
    return (routes[`${call.method} ${call.url}`] ?? (() => json({ message: 'unrouted' }, 404)))()
  }) as typeof fetch
  return { calls, github: new GitHub(config, request) }
}

const tokenRoute = { 'POST https://api.github.com/app/installations/7/access_tokens': () => json({ token: INSTALL_TOKEN }, 201) }
const publicRepo = { 'GET https://api.github.com/repositories/42': () => json({ id: 42, full_name: 'octo/hello', private: false }) }

function userRepo(over: Record<string, unknown> = {}) {
  return { id: 42, full_name: 'octo/hello', private: false, default_branch: 'main', permissions: { admin: true, push: true, pull: true }, ...over }
}

describe('configuration', () => {
  test('rejects malformed config before any request', () => {
    expect(() => new GitHub({ ...config, origin: 'https://ci.example.com/app' })).toThrow(GitHubError)
    expect(() => new GitHub({ ...config, origin: 'ftp://ci.example.com' })).toThrow(GitHubError)
    expect(() => new GitHub({ ...config, slug: '../evil' })).toThrow(GitHubError)
    expect(() => new GitHub({ ...config, appId: 'abc' })).toThrow(GitHubError)
    expect(() => new GitHub({ ...config, webhookSecret: '' })).toThrow(GitHubError)
    const error = (() => {
      try {
        new GitHub({ ...config, privateKey: 'not a key' })
      } catch (caught) {
        return caught as Error
      }
    })()
    expect(error).toBeInstanceOf(GitHubError)
    expect(error?.message).not.toContain('not a key')
  })

  test('accepts a PEM whose newlines were escaped by an env file', () => {
    expect(() => new GitHub({ ...config, privateKey: privateKey.replace(/\n/g, '\\n') })).not.toThrow()
  })
})

describe('urls', () => {
  const { github } = mockGitHub({})

  test('authorizeUrl uses PKCE S256 and the callback route', () => {
    const url = new URL(github.authorizeUrl('state-1', VERIFIER))
    expect(url.origin + url.pathname).toBe('https://github.com/login/oauth/authorize')
    expect(url.searchParams.get('client_id')).toBe(config.clientId)
    expect(url.searchParams.get('redirect_uri')).toBe('https://ci.example.com/auth/callback')
    expect(url.searchParams.get('state')).toBe('state-1')
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    // RFC 7636 appendix B test vector.
    expect(url.searchParams.get('code_challenge')).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM')
    expect(url.toString()).not.toContain(VERIFIER)
    expect(url.toString()).not.toContain(config.clientSecret)
  })

  test('authorizeUrl refuses weak verifiers and empty state', () => {
    expect(() => github.authorizeUrl('s', 'short')).toThrow(GitHubError)
    expect(() => github.authorizeUrl('s', `${VERIFIER}!`)).toThrow(GitHubError)
    expect(() => github.authorizeUrl('', VERIFIER)).toThrow(GitHubError)
  })

  test('installUrl points at the app installation page with an encoded state', () => {
    expect(github.installUrl('a b&c')).toBe('https://github.com/apps/openci/installations/new?state=a+b%26c')
  })
})

describe('login and revoke', () => {
  const exchange = 'POST https://github.com/login/oauth/access_token'
  const emails = 'GET https://api.github.com/user/emails?per_page=100'
  const profile = 'GET https://api.github.com/user'
  const revoke = 'DELETE https://api.github.com/applications/Iv1.client/token'
  let discarded: string[] = []
  const discard = async (token: string) => { discarded.push(token) }
  beforeEach(() => { discarded = [] })

  test('returns the verified primary email, the account id and the user token', async () => {
    const { github, calls } = mockGitHub({
      [exchange]: () => json({ access_token: USER_TOKEN, token_type: 'bearer' }),
      [emails]: () =>
        json([
          { email: 'other@example.com', primary: false, verified: true },
          { email: 'unverified@example.com', primary: true, verified: false },
          { email: 'me@example.com', primary: true, verified: true },
        ]),
      [profile]: () => json({ id: 4242, login: 'me' }),
    })
    expect(await github.login('code-1', VERIFIER, discard)).toEqual({ email: 'me@example.com', token: USER_TOKEN, githubId: 4242 })
    expect(JSON.parse(calls[0]!.body)).toEqual({
      client_id: config.clientId,
      client_secret: config.clientSecret,
      code: 'code-1',
      redirect_uri: 'https://ci.example.com/auth/callback',
      code_verifier: VERIFIER,
    })
    expect(calls[1]!.headers.get('authorization')).toBe(`Bearer ${USER_TOKEN}`)
    expect(calls[2]!.headers.get('authorization')).toBe(`Bearer ${USER_TOKEN}`)
    expect(calls).toHaveLength(3)
  })

  test('an account without a usable id hands the fresh token back and denies login', async () => {
    const { github, calls } = mockGitHub({
      [exchange]: () => json({ access_token: USER_TOKEN, token_type: 'bearer' }),
      [emails]: () => json([{ email: 'me@example.com', primary: true, verified: true }]),
      [profile]: () => json({ id: 'nope' }),
    })
    await expect(github.login('code-1', VERIFIER, discard)).rejects.toBeInstanceOf(GitHubError)
    expect(discarded).toEqual([USER_TOKEN])
    expect(calls.map((call) => call.method)).not.toContain('DELETE')
  })

  test('a rejected code (HTTP 200 with error) is denied without calling the user API', async () => {
    const { github, calls } = mockGitHub({ [exchange]: () => json({ error: 'bad_verification_code' }) })
    await expect(github.login('bad', VERIFIER, discard)).rejects.toBeInstanceOf(GitHubError)
    expect(calls).toHaveLength(1)
  })

  test('no verified primary email hands the fresh token back and denies login', async () => {
    const { github, calls } = mockGitHub({
      [exchange]: () => json({ access_token: USER_TOKEN, token_type: 'bearer' }),
      [emails]: () => json([{ email: 'me@example.com', primary: true, verified: false }]),
    })
    await expect(github.login('code-1', VERIFIER, discard)).rejects.toThrow('no verified primary email')
    expect(discarded).toEqual([USER_TOKEN])
    expect(calls.map((call) => call.method)).not.toContain('DELETE')
  })

  test.each([
    ['error status', () => json({ message: 'denied' }, 403)],
    ['non-array body', () => json({ email: 'me@example.com' })],
    ['invalid json', () => new Response('<html>', { status: 200 })],
  ])('bad emails response (%s) denies login and never leaks the token', async (_name, bad) => {
    const { github } = mockGitHub({
      [exchange]: () => json({ access_token: USER_TOKEN, token_type: 'bearer' }),
      [emails]: bad,
    })
    const error = await github.login('code-1', VERIFIER, discard).catch((caught: Error) => caught)
    expect(error).toBeInstanceOf(GitHubError)
    expect((error as Error).message).not.toContain(USER_TOKEN)
    expect((error as Error).message).not.toContain(config.clientSecret)
  })

  test('revoke deletes exactly one token with basic app credentials', async () => {
    const { github, calls } = mockGitHub({ [revoke]: () => new Response(null, { status: 204 }) })
    await github.revoke(USER_TOKEN)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.headers.get('authorization')).toBe(`Basic ${Buffer.from(`${config.clientId}:${config.clientSecret}`).toString('base64')}`)
    expect(JSON.parse(calls[0]!.body)).toEqual({ access_token: USER_TOKEN })
  })

  test('revoke surfaces failures with status only', async () => {
    const { github } = mockGitHub({ [revoke]: () => json({ message: 'secret detail' }, 422) })
    const error = await github.revoke(USER_TOKEN).catch((caught: GitHubError) => caught)
    expect(error).toBeInstanceOf(GitHubError)
    expect((error as GitHubError).status).toBe(422)
    expect((error as GitHubError).message).not.toContain('secret detail')
    expect((error as GitHubError).message).not.toContain(USER_TOKEN)
  })

  test('network failure is reported generically', async () => {
    const github = new GitHub(config, (async () => {
      throw new Error(`connect failed with ${USER_TOKEN}`)
    }) as unknown as typeof fetch)
    const error = await github.revoke(USER_TOKEN).catch((caught: Error) => caught)
    expect(error).toBeInstanceOf(GitHubError)
    expect((error as Error).message).not.toContain(USER_TOKEN)
  })
})

describe('repositories', () => {
  const installations = 'GET https://api.github.com/user/installations?per_page=100'
  const listing = (id: number) => `GET https://api.github.com/user/installations/${id}/repositories?per_page=100`

  test('keeps only public admin repositories of active installations', async () => {
    const { github, calls } = mockGitHub({
      [installations]: () =>
        json({
          installations: [
            { id: 7, app_id: 123, suspended_at: null },
            { id: 8, app_id: 123, suspended_at: '2026-01-01T00:00:00Z' },
            { id: 9, app_id: 999, suspended_at: null },
            { id: 10, app_id: 123 },
          ],
        }),
      [listing(7)]: () =>
        json({
          repositories: [
            userRepo(),
            userRepo({ id: 43, full_name: 'octo/private', private: true }),
            userRepo({ id: 44, full_name: 'octo/readonly', permissions: { admin: false, push: true, pull: true } }),
            userRepo({ id: 45, full_name: 'octo/nopermissions', permissions: undefined }),
            userRepo({ id: 46, full_name: '../escape' }),
            userRepo({ id: 47, full_name: 'octo/nobranch', default_branch: undefined }),
            'junk',
          ],
        }),
      [listing(10)]: () => json({ repositories: [userRepo(), userRepo({ id: 50, full_name: 'octo/two', default_branch: 'trunk' })] }),
    })
    expect(await github.repositories(USER_TOKEN)).toEqual([
      { id: 42, fullName: 'octo/hello', installationId: 10, defaultBranch: 'main' },
      { id: 50, fullName: 'octo/two', installationId: 10, defaultBranch: 'trunk' },
    ])
    expect(calls.map((call) => call.url)).toEqual([
      'https://api.github.com/user/installations?per_page=100',
      'https://api.github.com/user/installations/7/repositories?per_page=100',
      'https://api.github.com/user/installations/10/repositories?per_page=100',
    ])
    expect(calls.every((call) => call.headers.get('authorization') === `Bearer ${USER_TOKEN}`)).toBe(true)
  })

  test.each([
    ['unauthorized', () => json({ message: 'Bad credentials' }, 401)],
    ['wrong shape', () => json({ installations: 'nope' })],
  ])('denies on %s installation response', async (_name, bad) => {
    const { github } = mockGitHub({ [installations]: bad })
    await expect(github.repositories(USER_TOKEN)).rejects.toBeInstanceOf(GitHubError)
  })

  test('accounts lists each installation with its repositories, last push and suspension', async () => {
    const { github } = mockGitHub({
      [installations]: () =>
        json({
          installations: [
            { id: 7, app_id: 123, suspended_at: null, account: { login: 'octo', type: 'Organization' } },
            { id: 8, app_id: 123, suspended_at: '2026-01-01T00:00:00Z', account: { login: 'someone', type: 'User' } },
          ],
        }),
      [listing(7)]: () => json({ repositories: [userRepo({ pushed_at: '2026-12-20T00:00:00Z' })] }),
    })
    expect(await github.accounts(USER_TOKEN)).toEqual([
      {
        login: 'octo', org: true, installationId: 7, suspended: false,
        repositories: [{ id: 42, fullName: 'octo/hello', installationId: 7, defaultBranch: 'main', pushedAt: Date.UTC(2026, 11, 20) }],
      },
      { login: 'someone', org: false, installationId: 8, suspended: true, repositories: [] },
    ])
  })

  test('accounts lists a repository returned on two pages once', async () => {
    const first = Array.from({ length: 100 }, (_, i) => userRepo({ id: 1000 + i, full_name: `octo/r${1000 + i}` }))
    const second = [userRepo({ id: 1000, full_name: 'octo/r1000' }), userRepo({ id: 2000, full_name: 'octo/r2000' })]
    const { github } = mockGitHub({
      [installations]: () => json({ installations: [{ id: 7, app_id: 123, suspended_at: null, account: { login: 'octo', type: 'Organization' } }] }),
      [listing(7)]: () => json({ repositories: first }),
      [`${listing(7)}&page=2`]: () => json({ repositories: second }),
    })
    const accounts = await github.accounts(USER_TOKEN)
    expect(accounts[0]!.repositories.map((repo) => repo.id)).toEqual([...first.map((repo) => repo.id), 2000])
  })

  test('reads every page of an installation with many repositories (All repositories)', async () => {
    const many = (start: number, n: number) => Array.from({ length: n }, (_, i) => userRepo({ id: start + i, full_name: `octo/r${start + i}` }))
    const { github, calls } = mockGitHub({
      [installations]: () => json({ installations: [{ id: 7, app_id: 123, suspended_at: null }] }),
      [listing(7)]: () => json({ repositories: many(1000, 100) }),
      ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`${listing(7)}&page=${i + 2}`, () => json({ repositories: many((i + 2) * 1000, 100) })])),
      [`${listing(7)}&page=12`]: () => json({ repositories: many(12000, 30) }),
    })
    const repos = await github.repositories(USER_TOKEN)
    expect(repos).toHaveLength(1130)
    expect(repos.some((r) => r.fullName === 'octo/r12029')).toBe(true)
    expect(calls).toHaveLength(13)
  })

  test('fails instead of returning a partial list when an installation listing breaks', async () => {
    const { github } = mockGitHub({
      [installations]: () => json({ installations: [{ id: 7, app_id: 123, suspended_at: null }] }),
      [listing(7)]: () => json({ repositories: {} }),
    })
    await expect(github.repositories(USER_TOKEN)).rejects.toBeInstanceOf(GitHubError)
  })
})

describe('resolve', () => {
  const commit = (ref: string) => `GET https://api.github.com/repos/octo/hello/commits/${ref}`

  test('re-checks installation and visibility, then returns the exact sha', async () => {
    const { github, calls } = mockGitHub({
      ...tokenRoute,
      ...publicRepo,
      [commit('feature/x%23y')]: () => new Response(`${SHA}\n`, { status: 200 }),
    })
    expect((await github.resolve(repo, 'feature/x#y')).sha).toBe(SHA)

    const [mint, visibility, lookup] = calls
    expect(JSON.parse(mint!.body)).toEqual({ repository_ids: [42], permissions: { contents: 'read' } })
    expect(visibility!.headers.get('authorization')).toBe(`Bearer ${INSTALL_TOKEN}`)
    expect(lookup!.headers.get('accept')).toBe('application/vnd.github.sha')
    expect(lookup!.headers.get('authorization')).toBe(`Bearer ${INSTALL_TOKEN}`)
  })

  test('the app JWT is RS256, short lived and signed by the configured key', async () => {
    const { github, calls } = mockGitHub({ ...tokenRoute, ...publicRepo, [commit('main')]: () => new Response(SHA) })
    await github.resolve(repo, 'main')
    const jwt = calls[0]!.headers.get('authorization')!.replace('Bearer ', '')
    const [header, payload, signature] = jwt.split('.') as [string, string, string]
    expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toEqual({ alg: 'RS256', typ: 'JWT' })
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString())
    expect(claims.iss).toBe(config.clientId)
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(600)
    const valid = createVerify('RSA-SHA256').update(`${header}.${payload}`).verify(createPublicKey(privateKey), Buffer.from(signature, 'base64url'))
    expect(valid).toBe(true)
  })

  test('a repository that turned private is denied before any commit lookup', async () => {
    const { github, calls } = mockGitHub({
      ...tokenRoute,
      'GET https://api.github.com/repositories/42': () => json({ id: 42, full_name: 'octo/hello', private: true }),
      [commit('main')]: () => new Response(SHA),
    })
    await expect(github.resolve(repo, 'main')).rejects.toThrow('repository is not public')
    expect(calls.some((call) => call.url.includes('/commits/'))).toBe(false)
  })

  test.each([404, 403, 422])('an installation that no longer covers the repo (HTTP %d) is denied', async (status) => {
    const { github, calls } = mockGitHub({ 'POST https://api.github.com/app/installations/7/access_tokens': () => json({ message: 'x' }, status) })
    const error = await github.resolve(repo, 'main').catch((caught: GitHubError) => caught)
    expect((error as GitHubError).status).toBe(status)
    expect(calls).toHaveLength(1)
  })

  test('a 422 from the installation token stays a RepoUnavailableError, not a missing ref', async () => {
    const { github } = mockGitHub({ 'POST https://api.github.com/app/installations/7/access_tokens': () => json({ message: 'x' }, 422) })
    await expect(github.resolve(repo, 'main')).rejects.toBeInstanceOf(RepoUnavailableError)
  })

  test.each([
    [422, 'No commit found for SHA: main'],
    [409, 'Git Repository is empty.'],
  ])('a ref GitHub cannot resolve (HTTP %d) is a RefNotFoundError', async (status, message) => {
    const { github } = mockGitHub({ ...tokenRoute, ...publicRepo, [commit('main')]: () => json({ message }, status) })
    const error = await github.resolve(repo, 'main').catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(RefNotFoundError)
    expect((error as GitHubError).status).toBe(status)
  })

  test.each([401, 403, 429, 500, 502])('other commit lookup failures (HTTP %d) stay plain GitHubErrors', async (status) => {
    const { github } = mockGitHub({ ...tokenRoute, ...publicRepo, [commit('main')]: () => json({ message: 'x' }, status) })
    const error = await github.resolve(repo, 'main').catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(GitHubError)
    expect(error).not.toBeInstanceOf(RefNotFoundError)
    expect(error).not.toBeInstanceOf(RepoUnavailableError)
    expect((error as GitHubError).status).toBe(status)
  })

  test('a different repository behind the id is denied', async () => {
    const { github } = mockGitHub({
      ...tokenRoute,
      'GET https://api.github.com/repositories/42': () => json({ id: 99, full_name: 'octo/hello', private: false }),
    })
    await expect(github.resolve(repo, 'main')).rejects.toBeInstanceOf(GitHubError)
  })

  test('a renamed repository is addressed by its live name', async () => {
    const { github, calls } = mockGitHub({
      ...tokenRoute,
      'GET https://api.github.com/repositories/42': () => json({ id: 42, full_name: 'octo/renamed', private: false }),
      'GET https://api.github.com/repos/octo/renamed/commits/main': () => new Response(SHA),
    })
    const resolved = await github.resolve(repo, 'main')
    expect(resolved.sha).toBe(SHA)
    expect(resolved.fullName).toBe('octo/renamed')
    expect(calls.at(-1)!.url).toBe('https://api.github.com/repos/octo/renamed/commits/main')
  })

  test.each(['', '../../user', 'a/../b', 'a//b', '/a', 'a/', 'a b', 'a\\b', 'a?b', 'x~1', 'x^', 'x:y', 'a@{1}', 'x.lock', 'a\nb', 'x'.repeat(256)])(
    'rejects unsafe ref %#',
    async (ref) => {
      const { github, calls } = mockGitHub({})
      await expect(github.resolve(repo, ref)).rejects.toBeInstanceOf(GitHubError)
      expect(calls).toHaveLength(0)
    },
  )

  test.each([
    ['empty body', ''],
    ['html', '<html>rate limited</html>'],
    ['short sha', 'abc123'],
  ])('rejects a non-sha response (%s)', async (_name, body) => {
    const { github } = mockGitHub({ ...tokenRoute, ...publicRepo, [commit('main')]: () => new Response(body) })
    await expect(github.resolve(repo, 'main')).rejects.toBeInstanceOf(GitHubError)
  })

  test('a full sha ref must resolve to itself', async () => {
    const other = 'b'.repeat(40)
    const { github } = mockGitHub({ ...tokenRoute, ...publicRepo, [commit(SHA)]: () => new Response(other) })
    await expect(github.resolve(repo, SHA)).rejects.toBeInstanceOf(GitHubError)
  })

  test('refuses malformed repository records', async () => {
    const { github, calls } = mockGitHub({})
    await expect(github.resolve({ ...repo, fullName: 'octo/..' }, 'main')).rejects.toBeInstanceOf(GitHubError)
    await expect(github.resolve({ ...repo, installationId: 0 }, 'main')).rejects.toBeInstanceOf(GitHubError)
    expect(calls).toHaveLength(0)
  })
})

describe('pullRequest', () => {
  const pull = (pr: number) => `GET https://api.github.com/repos/octo/hello/pulls/${pr}`

  test('reads the current PR state and head with pull_requests read permission', async () => {
    const { github, calls } = mockGitHub({
      ...tokenRoute,
      ...publicRepo,
      [pull(7)]: () => json({ state: 'open', head: { sha: SHA.toUpperCase() } }),
    })
    expect(await github.pullRequest(repo, 7)).toEqual({ state: 'open', headSha: SHA })
    const [mint, visibility, lookup] = calls
    expect(JSON.parse(mint!.body)).toEqual({ repository_ids: [42], permissions: { pull_requests: 'read' } })
    expect(visibility!.url).toBe('https://api.github.com/repositories/42')
    expect(lookup!.url).toBe('https://api.github.com/repos/octo/hello/pulls/7')
    expect(lookup!.headers.get('authorization')).toBe(`Bearer ${INSTALL_TOKEN}`)
    expect(calls).toHaveLength(3)
  })

  test('reports a closed pull request as closed', async () => {
    const { github } = mockGitHub({
      ...tokenRoute,
      ...publicRepo,
      [pull(7)]: () => json({ state: 'closed', head: { sha: SHA } }),
    })
    expect(await github.pullRequest(repo, 7)).toEqual({ state: 'closed', headSha: SHA })
  })

  test.each([
    ['missing head', { state: 'open' }],
    ['non-object head', { state: 'open', head: 'nope' }],
    ['missing sha', { state: 'open', head: {} }],
    ['short sha', { state: 'open', head: { sha: 'abc123' } }],
    ['non-string sha', { state: 'open', head: { sha: 123 } }],
    ['missing state', { head: { sha: SHA } }],
    ['unknown state', { state: 'merged', head: { sha: SHA } }],
  ])('rejects a malformed pull response (%s)', async (_name, body) => {
    const { github } = mockGitHub({ ...tokenRoute, ...publicRepo, [pull(7)]: () => json(body) })
    const error = await github.pullRequest(repo, 7).catch((caught: Error) => caught)
    expect(error).toBeInstanceOf(GitHubError)
    expect((error as Error).message).toBe('invalid GitHub response')
  })

  test('a missing pull request becomes a repository-unavailable error', async () => {
    const { github } = mockGitHub({
      ...tokenRoute,
      ...publicRepo,
      [pull(7)]: () => json({ message: 'Not Found' }, 404),
    })
    await expect(github.pullRequest(repo, 7)).rejects.toBeInstanceOf(RepoUnavailableError)
  })

  test('validates the pull request number before any request', async () => {
    const { github, calls } = mockGitHub({})
    await expect(github.pullRequest(repo, 0)).rejects.toThrow('invalid pull request')
    await expect(github.pullRequest(repo, 1.5)).rejects.toBeInstanceOf(GitHubError)
    expect(calls).toHaveLength(0)
  })
})

describe('verifyWebhook', () => {
  const { github } = mockGitHub({})
  const raw = '{"action":"opened"}'
  const sign = (body: string, secret = config.webhookSecret) => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`

  test('accepts a valid signature', () => {
    expect(github.verifyWebhook(raw, sign(raw))).toBe(true)
    expect(github.verifyWebhook(raw, sign(raw).toUpperCase().replace('SHA256', 'sha256'))).toBe(true)
  })

  test.each([
    ['tampered body', () => github.verifyWebhook(`${raw} `, sign(raw))],
    ['wrong secret', () => github.verifyWebhook(raw, sign(raw, 'other'))],
    ['missing prefix', () => github.verifyWebhook(raw, sign(raw).slice(7))],
    ['sha1 scheme', () => github.verifyWebhook(raw, sign(raw).replace('sha256', 'sha1'))],
    ['truncated', () => github.verifyWebhook(raw, sign(raw).slice(0, -2))],
    ['non-hex', () => github.verifyWebhook(raw, `sha256=${'z'.repeat(64)}`)],
    ['empty', () => github.verifyWebhook(raw, '')],
    ['undefined header', () => github.verifyWebhook(raw, undefined as unknown as string)],
  ])('rejects %s', (_name, verify) => {
    expect(verify()).toBe(false)
  })
})

describe('check', () => {
  const create = 'POST https://api.github.com/repos/octo/hello/check-runs'
  const update = 'PATCH https://api.github.com/repos/octo/hello/check-runs/555'
  const none = { [`GET https://api.github.com/repos/octo/hello/commits/${SHA}/check-runs?check_name=OpenCI&app_id=123&filter=all&per_page=100&page=1`]: () => json({ total_count: 0, check_runs: [] }) }

  test('creates a queued check linking to the run page', async () => {
    const { github, calls } = mockGitHub({ ...tokenRoute, ...publicRepo, ...none, [create]: () => json({ id: 555 }, 201) })
    expect(await github.check(repo, SHA.toUpperCase(), 'run_1', 'queued')).toBe(555)
    expect(JSON.parse(calls[0]!.body)).toEqual({ repository_ids: [42], permissions: { checks: 'write' } })
    const posted = calls.at(-1)!
    expect(posted.headers.get('authorization')).toBe(`Bearer ${INSTALL_TOKEN}`)
    expect(JSON.parse(posted.body)).toEqual({
      name: 'OpenCI',
      head_sha: SHA,
      details_url: 'https://ci.example.com/app/runs/run_1',
      external_id: 'run_1',
      status: 'queued',
    })
  })

  test('updates an existing check to a conclusion', async () => {
    const { github, calls } = mockGitHub({ ...tokenRoute, ...publicRepo, ...none, [update]: () => json({ id: 555 }) })
    expect(await github.check(repo, SHA, 'run_1', 'failure', 555)).toBe(555)
    const patched = JSON.parse(calls.find((call) => call.method === 'PATCH')!.body)
    expect(patched).toMatchObject({ status: 'completed', conclusion: 'failure', details_url: 'https://ci.example.com/app/runs/run_1' })
    expect(patched.completed_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/)
    expect(patched).not.toHaveProperty('head_sha')
  })

  test.each(['success', 'failure', 'cancelled', 'neutral'] as const)('%s maps to a completed conclusion', async (stage) => {
    const { github, calls } = mockGitHub({ ...tokenRoute, ...publicRepo, ...none, [create]: () => json({ id: 1 }, 201) })
    await github.check(repo, SHA, 'r', stage)
    expect(JSON.parse(calls.at(-1)!.body)).toMatchObject({ status: 'completed', conclusion: stage })
  })

  test.each([
    ['one long line', `first\n${'한'.repeat(30_000)}\nlast`, 'first\nlast\n\n…'],
    ['many lines', `${'- `한`\n'.repeat(5_000)}`, `${'- `한`\n'.repeat(200)}\n…`],
    ['a summary that fits', `${'한'.repeat(19_000)}\nlast`, `${'한'.repeat(19_000)}\nlast`],
  ])('keeps the summary under the limit of GitHub in bytes: %s', async (_name, summary, sent) => {
    const { github, calls } = mockGitHub({ ...tokenRoute, ...publicRepo, ...none, [create]: () => json({ id: 1 }, 201) })
    await github.check(repo, SHA, 'r', 'neutral', undefined, { title: 't', summary })
    expect(JSON.parse(calls.at(-1)!.body).output).toEqual({ title: 't', summary: sent })
    expect(Buffer.byteLength(sent)).toBeLessThan(65_535)
  })

  test('in_progress records a start time', async () => {
    const { github, calls } = mockGitHub({ ...tokenRoute, ...publicRepo, ...none, [create]: () => json({ id: 1 }, 201) })
    await github.check(repo, SHA, 'r', 'in_progress')
    const posted = JSON.parse(calls.at(-1)!.body)
    expect(posted.status).toBe('in_progress')
    expect(posted.started_at).toBeString()
    expect(posted).not.toHaveProperty('conclusion')
  })

  test('denied when the repository is no longer public or installed', async () => {
    const privateRepo = mockGitHub({
      ...tokenRoute,
      'GET https://api.github.com/repositories/42': () => json({ id: 42, full_name: 'octo/hello', private: true }),
      [create]: () => json({ id: 1 }, 201),
    })
    await expect(privateRepo.github.check(repo, SHA, 'r', 'queued')).rejects.toBeInstanceOf(GitHubError)
    expect(privateRepo.calls.some((call) => call.url.endsWith('/check-runs'))).toBe(false)

    const removed = mockGitHub({ 'POST https://api.github.com/app/installations/7/access_tokens': () => json({}, 404) })
    await expect(removed.github.check(repo, SHA, 'r', 'queued')).rejects.toBeInstanceOf(GitHubError)
  })

  test.each([
    ['bad sha', () => ['xyz', 'r', 'queued'] as const],
    ['path run id', () => [SHA, '../x', 'queued'] as const],
    ['empty run id', () => [SHA, '', 'queued'] as const],
    ['unknown stage', () => [SHA, 'r', 'completed'] as const],
  ])('validates input (%s) before any request', async (_name, args) => {
    const { github, calls } = mockGitHub({})
    const [sha, runId, stage] = args()
    await expect(github.check(repo, sha, runId, stage as 'queued')).rejects.toBeInstanceOf(GitHubError)
    await expect(github.check(repo, SHA, 'r', 'queued', 0)).rejects.toBeInstanceOf(GitHubError)
    expect(calls).toHaveLength(0)
  })

  test('rejects a response without a check id', async () => {
    const { github } = mockGitHub({ ...tokenRoute, ...publicRepo, ...none, [create]: () => json({ id: 'abc' }, 201) })
    await expect(github.check(repo, SHA, 'r', 'queued')).rejects.toBeInstanceOf(GitHubError)
  })

  test('github errors never include tokens or response bodies', async () => {
    const { github } = mockGitHub({ ...tokenRoute, ...publicRepo, ...none, [create]: () => json({ message: `leaked ${INSTALL_TOKEN}` }, 500) })
    const error = await github.check(repo, SHA, 'r', 'queued').catch((caught: Error) => caught)
    expect((error as GitHubError).status).toBe(500)
    expect((error as Error).message).not.toContain(INSTALL_TOKEN)
    expect(JSON.stringify(github)).not.toContain(config.clientSecret)
  })

  test('a running state is always sent, also when the caller says it was sent before', async () => {
    const { github, calls } = mockGitHub({ ...tokenRoute, ...publicRepo, ...none, [update]: () => json({ id: 555 }) })
    await github.check(repo, SHA, 'r', 'in_progress', 555, undefined, true)
    expect(calls.filter((call) => call.method === 'PATCH')).toHaveLength(1)
  })
})

describe('OpenCI Runners app', () => {
  const runners = { appId: '555', privateKey, webhookSecret: 'runners-hook-secret', slug: 'openci-runners' }
  const target: RunnerTarget = { installationId: 9, repoId: 42, fullName: 'octo/hello' }
  const tokens = 'POST https://api.github.com/app/installations/9/access_tokens'
  const live = { 'GET https://api.github.com/repositories/42': () => json({ id: 42, full_name: 'octo/hello', private: false }) }
  const jobUrl = 'GET https://api.github.com/repos/octo/hello/actions/jobs/900'
  const jit = 'POST https://api.github.com/orgs/octo/actions/runners/generate-jitconfig'
  const runner = 'DELETE https://api.github.com/orgs/octo/actions/runners/31'
  const SECRET_CONFIG = 'SECRET-ENCODED-JIT-CONFIG'
  const groups = 'GET https://api.github.com/orgs/octo/actions/runner-groups?per_page=100'
  const member = (id: number) => `PUT https://api.github.com/orgs/octo/actions/runner-groups/${id}/repositories/42`
  const ready = {
    [groups]: () => json({ runner_groups: [{ id: 1, name: 'Default' }, { id: 7, name: 'OpenCI', visibility: 'selected', allows_public_repositories: true }] }),
    [member(7)]: () => new Response(null, { status: 204 }),
  }

  function mockRunners(routes: Record<string, () => Response | Promise<Response>>) {
    const calls: Recorded[] = []
    const request = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const call = { method: init?.method ?? 'GET', url: String(input), headers: new Headers(init?.headers), body: typeof init?.body === 'string' ? init.body : '' }
      calls.push(call)
      return (routes[`${call.method} ${call.url}`] ?? (() => json({ message: 'unrouted' }, 404)))()
    }) as typeof fetch
    return { calls, app: new RunnersApp(runners, request) }
  }
  const mint = { [tokens]: () => json({ token: INSTALL_TOKEN }, 201) }

  test('rejects malformed config before any request', () => {
    expect(() => new RunnersApp({ ...runners, appId: 'abc' })).toThrow(GitHubError)
    expect(() => new RunnersApp({ ...runners, slug: '../evil' })).toThrow(GitHubError)
    expect(() => new RunnersApp({ ...runners, webhookSecret: '' })).toThrow(GitHubError)
    expect(() => new RunnersApp({ ...runners, privateKey: 'not a key' })).toThrow(GitHubError)
  })

  test('the install link has no state and signatures are checked with its own secret only', () => {
    const { app } = mockRunners({})
    expect(app.installUrl()).toBe('https://github.com/apps/openci-runners/installations/new')
    const raw = '{"action":"queued"}'
    const sign = (secret: string) => `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`
    expect(app.verifyWebhook(raw, sign('runners-hook-secret'))).toBe(true)
    expect(app.verifyWebhook(raw, sign(config.webhookSecret))).toBe(false)
    expect(new GitHub(config).verifyWebhook(raw, sign('runners-hook-secret'))).toBe(false)
  })

  test('signs its app token with the numeric app id', async () => {
    const { app, calls } = mockRunners({ ...mint, ...live, [jobUrl]: () => json({ id: 900, status: 'queued', conclusion: null }) })
    await app.job(target, 900)
    const jwt = calls[0]!.headers.get('authorization')!.slice('Bearer '.length)
    expect(JSON.parse(Buffer.from(jwt.split('.')[1]!, 'base64url').toString()).iss).toBe('555')
  })

  test('reads one job with the Actions read permission on that repository only', async () => {
    const { app, calls } = mockRunners({ ...mint, ...live, [jobUrl]: () => json({ id: 900, status: 'completed', conclusion: 'success' }) })
    expect(await app.job(target, 900)).toEqual({ status: 'completed', conclusion: 'success' })
    expect(JSON.parse(calls[0]!.body)).toEqual({ repository_ids: [42], permissions: { actions: 'read' } })
  })

  test('a job GitHub no longer has is null and a queued job has no conclusion', async () => {
    expect(await mockRunners({ ...mint, ...live }).app.job(target, 900)).toBeNull()
    const queued = mockRunners({ ...mint, ...live, [jobUrl]: () => json({ id: 900, status: 'queued', conclusion: null }) })
    expect(await queued.app.job(target, 900)).toEqual({ status: 'queued', conclusion: null })
    const running = mockRunners({ ...mint, ...live, [jobUrl]: () => json({ id: 900, status: 'in_progress', conclusion: null, runner_name: 'openci-abc', runner_id: 31 }) })
    expect(await running.app.job(target, 900)).toEqual({ status: 'in_progress', conclusion: null, runnerName: 'openci-abc', runnerId: 31 })
  })

  test('a private repository never gets past the job check', async () => {
    const { app } = mockRunners({ ...mint, 'GET https://api.github.com/repositories/42': () => json({ id: 42, full_name: 'octo/hello', private: true }) })
    await expect(app.job(target, 900)).rejects.toBeInstanceOf(RepoUnavailableError)
  })

  test('mints a one-time runner through the organization endpoint with only the organization runners permission', async () => {
    const { app, calls } = mockRunners({
      ...mint,
      ...ready,
      [jit]: () => json({ runner: { id: 31, name: 'openci-abcd1234' }, encoded_jit_config: SECRET_CONFIG }, 201),
    })
    expect(await app.jitConfig(target, 'openci-abcd1234', 'openci-2vcpu')).toEqual({ runnerId: 31, encoded: SECRET_CONFIG })
    expect(JSON.parse(calls[0]!.body)).toEqual({ permissions: { organization_self_hosted_runners: 'write' } })
    expect(calls.map((call) => `${call.method} ${call.url}`).slice(1)).toEqual([groups, member(7), jit])
    expect(calls[3]!.headers.get('authorization')).toBe(`Bearer ${INSTALL_TOKEN}`)
    expect(JSON.parse(calls[3]!.body)).toEqual({ name: 'openci-abcd1234', runner_group_id: 7, labels: ['openci-2vcpu'], work_folder: '_work' })
    expect(JSON.stringify(calls.map((call) => call.url))).not.toContain('administration')
    expect(calls.some((call) => call.url.includes('/repos/'))).toBe(false)
  })

  test('an organization without the OpenCI group gets one limited to selected repositories, found once and reused', async () => {
    const { app, calls } = mockRunners({
      ...mint,
      [groups]: () => json({ runner_groups: [{ id: 1, name: 'Default' }] }),
      'POST https://api.github.com/orgs/octo/actions/runner-groups': () => json({ id: 12, name: 'OpenCI' }, 201),
      [member(12)]: () => new Response(null, { status: 204 }),
      [jit]: () => json({ runner: { id: 31 }, encoded_jit_config: SECRET_CONFIG }, 201),
    })
    await app.jitConfig(target, 'openci-abcd1234', 'openci-2vcpu')
    await app.jitConfig(target, 'openci-abcd1235', 'openci-2vcpu')
    const create = calls.find((call) => call.method === 'POST' && call.url.endsWith('/runner-groups'))!
    expect(JSON.parse(create.body)).toEqual({ name: 'OpenCI', visibility: 'selected', allows_public_repositories: true })
    expect(calls.filter((call) => call.url.includes('runner-groups?')).length).toBe(1)
    expect(calls.filter((call) => call.url.endsWith('/generate-jitconfig')).map((call) => JSON.parse(call.body).runner_group_id)).toEqual([12, 12])
  })

  test('concurrent jitConfig calls share one runner group creation', async () => {
    let listCalls = 0
    let releaseList!: () => void
    const listGate = new Promise<void>((resolve) => { releaseList = resolve })
    let creates = 0
    const { app, calls } = mockRunners({
      ...mint,
      [groups]: async () => {
        listCalls++
        if (listCalls === 1) setTimeout(releaseList, 0)
        await listGate
        return json({ runner_groups: [] })
      },
      'POST https://api.github.com/orgs/octo/actions/runner-groups': () => {
        creates++
        return json({ id: 12, name: 'OpenCI' }, 201)
      },
      [member(12)]: () => new Response(null, { status: 204 }),
      [jit]: () => json({ runner: { id: 31 }, encoded_jit_config: SECRET_CONFIG }, 201),
    })
    await Promise.all([
      app.jitConfig(target, 'openci-abcd1234', 'openci-2vcpu'),
      app.jitConfig(target, 'openci-abcd1235', 'openci-2vcpu'),
    ])
    expect(creates).toBe(1)
    expect(calls.filter((call) => call.url.endsWith('/generate-jitconfig')).map((call) => JSON.parse(call.body).runner_group_id)).toEqual([12, 12])
  })

  test('a failed group creation is not kept and the next call tries again', async () => {
    let creates = 0
    const { app } = mockRunners({
      ...mint,
      [groups]: () => json({ runner_groups: [] }),
      'POST https://api.github.com/orgs/octo/actions/runner-groups': () => {
        creates++
        return creates === 1 ? json({ message: 'boom' }, 500) : json({ id: 12 }, 201)
      },
      [member(12)]: () => new Response(null, { status: 204 }),
      [jit]: () => json({ runner: { id: 31 }, encoded_jit_config: SECRET_CONFIG }, 201),
    })
    await expect(app.jitConfig(target, 'openci-abcd1234', 'openci-2vcpu')).rejects.toBeInstanceOf(GitHubError)
    await app.jitConfig(target, 'openci-abcd1235', 'openci-2vcpu')
    expect(creates).toBe(2)
  })

  test('concurrent jitConfig calls share one group recreation after the cached group is deleted', async () => {
    let deleted = false
    let recoveryLists = 0
    let releaseList!: () => void
    const listGate = new Promise<void>((resolve) => { releaseList = resolve })
    let creates = 0
    const { app, calls } = mockRunners({
      ...mint,
      [groups]: async () => {
        if (!deleted) return json({ runner_groups: [{ id: 7, name: 'OpenCI', visibility: 'selected', allows_public_repositories: true }] })
        recoveryLists++
        if (recoveryLists === 1) setTimeout(releaseList, 0)
        await listGate
        return json({ runner_groups: [] })
      },
      [member(7)]: () => (deleted ? json({ message: 'Not Found' }, 404) : new Response(null, { status: 204 })),
      'POST https://api.github.com/orgs/octo/actions/runner-groups': () => {
        creates++
        return json({ id: 13 }, 201)
      },
      [member(13)]: () => new Response(null, { status: 204 }),
      [jit]: () => json({ runner: { id: 31 }, encoded_jit_config: SECRET_CONFIG }, 201),
    })
    await app.jitConfig(target, 'openci-seed', 'openci-2vcpu')
    deleted = true
    await Promise.all([
      app.jitConfig(target, 'openci-abcd1234', 'openci-2vcpu'),
      app.jitConfig(target, 'openci-abcd1235', 'openci-2vcpu'),
    ])
    await app.jitConfig(target, 'openci-abcd1236', 'openci-2vcpu')
    expect(creates).toBe(1)
    expect(calls.filter((call) => call.url.endsWith('/generate-jitconfig')).map((call) => JSON.parse(call.body).runner_group_id)).toEqual([7, 13, 13, 13])
  })

  test('an existing OpenCI group open to all repositories is narrowed, and a deleted group is made again', async () => {
    let gone = true
    const { app, calls } = mockRunners({
      ...mint,
      [groups]: () => json({ runner_groups: gone ? [{ id: 7, name: 'OpenCI', visibility: 'all', allows_public_repositories: false }] : [] }),
      'PATCH https://api.github.com/orgs/octo/actions/runner-groups/7': () => json({ id: 7 }),
      [member(7)]: () => { gone = false; return json({ message: 'Not Found' }, 404) },
      'POST https://api.github.com/orgs/octo/actions/runner-groups': () => json({ id: 13 }, 201),
      [member(13)]: () => new Response(null, { status: 204 }),
      [jit]: () => json({ runner: { id: 31 }, encoded_jit_config: SECRET_CONFIG }, 201),
    })
    await app.jitConfig(target, 'openci-abcd1234', 'openci-2vcpu')
    const patch = calls.find((call) => call.method === 'PATCH')!
    expect(JSON.parse(patch.body)).toEqual({ name: 'OpenCI', visibility: 'selected', allows_public_repositories: true })
    expect(JSON.parse(calls.at(-1)!.body).runner_group_id).toBe(13)
  })

  test('errors never repeat the configuration and unsafe names never reach GitHub', async () => {
    const failing = mockRunners({ ...mint, ...ready, [jit]: () => json({ message: SECRET_CONFIG }, 409) })
    const error = (await failing.app.jitConfig(target, 'openci-abcd1234', 'openci-2vcpu').catch((caught: Error) => caught)) as GitHubError
    expect(error).toBeInstanceOf(GitHubError)
    expect(error.status).toBe(409)
    expect(error.message).not.toContain(SECRET_CONFIG)
    const bad = mockRunners({})
    await expect(bad.app.jitConfig(target, '../x', 'openci-2vcpu')).rejects.toBeInstanceOf(GitHubError)
    await expect(bad.app.jitConfig(target, 'openci-abcd1234', 'a b')).rejects.toBeInstanceOf(GitHubError)
    await expect(bad.app.jitConfig({ ...target, fullName: 'octo/../x' }, 'openci-abcd1234', 'openci-2vcpu')).rejects.toBeInstanceOf(GitHubError)
    expect(bad.calls).toHaveLength(0)
  })

  test('an organization or installation GitHub no longer knows ends as an access problem, not a retry', async () => {
    const noInstall = mockRunners({})
    await expect(noInstall.app.jitConfig(target, 'openci-abcd1234', 'openci-2vcpu')).rejects.toBeInstanceOf(RepoUnavailableError)
    const noOrg = mockRunners({ ...mint, [groups]: () => json({ message: 'Not Found' }, 404) })
    await expect(noOrg.app.jitConfig(target, 'openci-abcd1234', 'openci-2vcpu')).rejects.toBeInstanceOf(RepoUnavailableError)
    const noRunners = mockRunners({ ...mint, ...ready, [jit]: () => json({ message: 'Not Found' }, 404) })
    await expect(noRunners.app.jitConfig(target, 'openci-abcd1234', 'openci-2vcpu')).rejects.toBeInstanceOf(RepoUnavailableError)
  })

  test('a recreated group whose retry PUT still answers 404 ends as an access problem, not a retry', async () => {
    const recreated = (retry: () => Response) => {
      let lists = 0
      return mockRunners({
        ...mint,
        [groups]: () => json({ runner_groups: ++lists === 1 ? [{ id: 7, name: 'OpenCI', visibility: 'selected', allows_public_repositories: true }] : [] }),
        [member(7)]: () => json({ message: 'Not Found' }, 404),
        'POST https://api.github.com/orgs/octo/actions/runner-groups': () => json({ id: 13 }, 201),
        [member(13)]: retry,
        [jit]: () => json({ runner: { id: 31 }, encoded_jit_config: SECRET_CONFIG }, 201),
      })
    }
    const gone = recreated(() => json({ message: 'Not Found' }, 404))
    await expect(gone.app.jitConfig(target, 'openci-abcd1234', 'openci-2vcpu')).rejects.toBeInstanceOf(RepoUnavailableError)
    expect(gone.calls.filter((call) => call.method === 'PUT').map((call) => call.url.split('/runner-groups/')[1])).toEqual(['7/repositories/42', '13/repositories/42'])
    expect(gone.calls.some((call) => call.url.endsWith('/generate-jitconfig'))).toBe(false)
    // A transient failure on the retry is still a retryable GitHubError.
    const broken = recreated(() => json({ message: 'boom' }, 500))
    const error = await broken.app.jitConfig(target, 'openci-abcd1234', 'openci-2vcpu').catch((caught: Error) => caught)
    expect(error).toBeInstanceOf(GitHubError)
    expect(error).not.toBeInstanceOf(RepoUnavailableError)
  })

  test('deleting a runner that is already gone succeeds', async () => {
    await mockRunners({ ...mint }).app.deleteRunner(target, 31)
    const removed = mockRunners({ ...mint, [runner]: () => new Response(null, { status: 204 }) })
    await removed.app.deleteRunner(target, 31)
    expect(removed.calls.at(-1)!.method).toBe('DELETE')
    expect(JSON.parse(removed.calls[0]!.body)).toEqual({ permissions: { organization_self_hosted_runners: 'write' } })
    const broken = mockRunners({ ...mint, [runner]: () => json({}, 500) })
    await expect(broken.app.deleteRunner(target, 31)).rejects.toBeInstanceOf(GitHubError)
  })

  test('a suspended installation is a permanent access problem, while a rate-limited 403 is retried', async () => {
    const suspended = mockRunners({ [tokens]: () => json({ message: 'This installation has been suspended' }, 403) })
    await expect(suspended.app.job(target, 900)).rejects.toBeInstanceOf(RepoUnavailableError)

    const limited = mockRunners({ [tokens]: () => json({ message: 'You have exceeded a secondary rate limit.' }, 403) })
    const error = (await limited.app.job(target, 900).catch((caught: Error) => caught)) as GitHubError
    expect(error).toBeInstanceOf(GitHubError)
    expect(error).not.toBeInstanceOf(RepoUnavailableError)
    expect(error.status).toBe(403)
  })
})
