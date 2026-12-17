import { mkdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { atomicWrite, withLock } from './workspace.mjs'

/**
 * An account is a separate home folder of one CLI, where the person signs in with that CLI.
 * Orchestra only points the CLI at the folder: it never reads, copies or prints what is inside.
 * Only CLIs seen starting signed out, or without their settings, in an empty folder are listed.
 */
const HOMES = {
  codex: { env: 'CODEX_HOME', login: 'codex login' },
  claude: { env: 'CLAUDE_CONFIG_DIR', login: 'claude auth login' },
  copilot: { env: 'COPILOT_HOME', login: 'copilot login' },
  kimi: { env: 'KIMI_CODE_HOME', login: 'kimi login' },
  // agy has no variable of its own, so its whole HOME moves.
  agy: { env: 'HOME', login: 'agy login' },
}
export const ACCOUNT_PROVIDERS = Object.keys(HOMES)
export const DEFAULT_ACCOUNT = 'default'
const NAME = /^[a-z\d][a-z\d_-]{0,31}$/i

/** Checks the `accounts` part of the configuration and returns it with absolute folders. */
export function readAccounts(accounts = {}) {
  if (!accounts || typeof accounts !== 'object' || Array.isArray(accounts)) throw new Error('accounts must list accounts by provider')
  return Object.fromEntries(Object.entries(accounts).map(([provider, rows]) => {
    if (!Object.hasOwn(HOMES, provider)) throw new Error(`${provider} does not support several accounts. Supported: ${ACCOUNT_PROVIDERS.join(', ')}`)
    if (!Array.isArray(rows)) throw new Error(`accounts.${provider} must be a list`)
    const seen = new Set([DEFAULT_ACCOUNT])
    return [provider, rows.map(row => {
      const name = row?.name
      if (typeof name !== 'string' || !NAME.test(name)) throw new Error('An account name has 1 to 32 letters, digits, "-" or "_"')
      if (seen.has(name.toLowerCase())) throw new Error(`The account name ${name} is already used for ${provider}`)
      seen.add(name.toLowerCase())
      const home = typeof row.home === 'string' ? row.home.replace(/^~(?=\/)/, homedir()) : ''
      if (!isAbsolute(home)) throw new Error(`The account ${name} needs an absolute home folder`)
      return { name, home, ...(typeof row.plan === 'string' && row.plan ? { plan: row.plan.slice(0, 40) } : {}) }
    })]
  }))
}

/** The CLI's own sign-in first, then the added ones. */
export const accountsOf = (config, provider) => [{ name: DEFAULT_ACCOUNT }, ...(config?.accounts?.[provider] ?? [])]

/** `codex` for the default account, `codex@work` for another: the key of its quota, blocks and concurrency. */
export const accountKey = (provider, account = DEFAULT_ACCOUNT) => account === DEFAULT_ACCOUNT ? provider : `${provider}@${account}`

export function accountOf(config, provider, name = DEFAULT_ACCOUNT) {
  const account = accountsOf(config, provider).find(row => row.name === name)
  if (!account) throw new Error(`No ${provider} account named ${name}. Available: ${accountsOf(config, provider).map(row => row.name).join(', ')}`)
  return account
}

/** The environment that makes the CLI use that account. */
export function accountEnv(config, provider, name, base = process.env) {
  const { home } = accountOf(config, provider, name)
  return home ? { ...base, [HOMES[provider].env]: home } : base
}

/** The command the person runs once to sign in to that account. */
export function loginCommand(config, provider, name) {
  const { home } = accountOf(config, provider, name)
  const login = HOMES[provider]?.login
  return login && home ? `${HOMES[provider].env}='${home.replaceAll("'", "'\\''")}' ${login}` : login
}

async function changeAccounts(file, change, prepare) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  return withLock(file, () => rewriteAccounts(file, change, prepare))
}

async function rewriteAccounts(file, change, prepare) {
  let config = { version: 1 }
  try { config = JSON.parse(await readFile(file, 'utf8')) } catch (error) { if (error.code !== 'ENOENT') throw error }
  const accounts = readAccounts(change(readAccounts(config.accounts)))
  await prepare?.()
  await atomicWrite(file, JSON.stringify({ ...config, accounts }, null, 2) + '\n')
  return accounts
}

/** Creates the account's empty private folder and registers it. Signing in is the person's step. */
export async function addAccount(file, provider, name, plan) {
  const home = join(dirname(file), 'accounts', String(provider), String(name))
  const accounts = await changeAccounts(file, all => ({ ...all, [provider]: [...(all[provider] ?? []), { name, home, plan }] }),
    () => mkdir(home, { recursive: true, mode: 0o700 }))
  return { ...accountOf({ accounts }, provider, name), login: loginCommand({ accounts }, provider, name) }
}

/** Forgets the account; its folder, with the CLI's sign-in, stays where it is. */
export async function removeAccount(file, provider, name) {
  let removed
  await changeAccounts(file, all => {
    removed = accountOf({ accounts: all }, provider, name)
    if (!removed.home) throw new Error('The default account is the CLI\'s own sign-in and cannot be removed')
    return { ...all, [provider]: all[provider].filter(row => row !== removed) }
  })
  return removed
}
