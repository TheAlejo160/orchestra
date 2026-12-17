/**
 * One-shot commands the Claude Code mod runs to share claims, notes and the board with the other hosts:
 * `bridge.mjs <command>`, JSON on stdin, JSON on stdout. The mod has no file locks of its own.
 */
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { text } from 'node:stream/consumers'
import { promisify } from 'node:util'
import { accountEnv, accountKey, accountsOf, DEFAULT_ACCOUNT, readAccounts } from './accounts.mjs'
import { alive, checkClaim, claimSingle, listClaims, oneLine, releaseRun, runId, workspace, writeBoard } from './workspace.mjs'

/** The nearest ancestor that is not a shell: Claude Code, when it did not say its own pid. */
async function hostPid() {
  let pid = process.ppid
  while (pid > 1) {
    const { stdout } = await promisify(execFile)('ps', ['-o', 'ppid=,comm=', '-p', String(pid)])
    const [, parent, command] = /^\s*(\d+)\s+(.*)$/.exec(stdout.trim()) ?? []
    if (!/^-?(sh|bash|zsh|dash|env)$/.test(basename(command ?? ''))) return pid
    pid = Number(parent)
  }
  throw new Error('No long-lived process to hold the claims')
}

// "codex-1" exists in every session, and a claim with an equal id counts as the same owner.
const prefixOf = pid => `claude-${pid}-`
const ownerId = (pid, id) => prefixOf(pid) + String(id).replace(/[^\w-]/g, '_')

/** What other processes hold, with paths under the folder as the mod spells it. */
const foreignClaims = async (ws, { cwd, pid }) => (await listClaims(ws))
  .filter(claim => claim.pid !== pid)
  .map(claim => ({ path: join(cwd, claim.file), label: oneLine(claim.label ?? claim.id, 60) }))

/** Takes the files for an agent, or returns who holds one of them. A path outside the folder is left unclaimed. */
async function claim(ws, { files, id, label, pid, running = [] }) {
  const me = ownerId(pid, id)
  const live = new Set(running.map(other => ownerId(pid, other)))
  const hadClaims = (await listClaims(ws)).some(owner => owner.id === me)
  for (const file of files) {
    let owner
    for (let attempt = 0; attempt < 2; attempt++) {
      if (await claimSingle(ws, file, me, { pid, label })) { owner = undefined; break }
      owner = await checkClaim(ws, file, me)
      // An agent of this session that ended without its release.
      if (owner?.id.startsWith(prefixOf(pid)) && !live.has(owner.id)) await releaseRun(ws, owner.id)
    }
    if (!owner) continue
    if (!hadClaims) await releaseRun(ws, me)
    return { conflict: { path: file, label: oneLine(owner.label ?? owner.id, 60) } }
  }
  return {}
}

async function release(ws, { id, pid }) {
  const owners = id !== undefined ? [ownerId(pid, id)]
    : new Set((await listClaims(ws)).map(owner => owner.id).filter(owner => owner.startsWith(prefixOf(pid))))
  for (const owner of owners) await releaseRun(ws, owner)
  await writeBoard(ws)
  return {}
}

async function note(ws, { from, to, text, relayed, pid }) {
  const id = runId()
  const at = Date.now()
  await ws.save('notes', id, { from: oneLine(from, 60), to: oneLine(to ?? 'team', 60), text: String(text).slice(0, 600), at, ...(relayed ? { relayed: true } : {}), host: 'claude', pid })
  await writeBoard(ws)
  return { id, at }
}

async function sync(ws, input) {
  const { pid, snapshot, groups = {}, since = 0 } = input
  // Heals a release that did not reach the disk.
  const finished = new Set(snapshot.agents.filter(agent => !agent.isRunning).map(agent => ownerId(pid, agent.id)))
  for (const id of new Set((await listClaims(ws)).map(owner => owner.id).filter(id => finished.has(id)))) await releaseRun(ws, id)
  // The folder only: the panel shows this session's limits under the account that uses it.
  await ws.updateMeta('snapshot', null, () => ({ ...snapshot, updatedAt: Date.now(), pid, home: process.env.CLAUDE_CONFIG_DIR || undefined }))
  await ws.updateMeta('groups', {}, known => Object.entries(groups).every(([name, goal]) => known[name] === goal) ? undefined : { ...known, ...groups })
  await writeBoard(ws)
  const notes = (await ws.notesSince(since)).filter(row => row.pid !== pid)
  return {
    claims: await foreignClaims(ws, input),
    notes: notes.map(row => ({ id: row.id, from: oneLine(row.from, 60), to: oneLine(row.to, 60), text: String(row.text ?? '').slice(0, 600), at: row.at, ...(row.relayed ? { relayed: true } : {}) })),
  }
}

/** Per provider with accounts: the one that applies (named for this task, else active in the project) and the other names. */
async function accounts(ws, { accounts: named = {} }) {
  const file = process.env.ORCHESTRA_CONFIG ?? join(homedir(), '.config', 'orchestra', 'config.json')
  const raw = await readFile(file, 'utf8').catch(error => { if (error.code === 'ENOENT') return '{}'; throw error })
  const config = { accounts: readAccounts(JSON.parse(raw).accounts) }
  const active = (await ws.readMeta('settings', {})).accounts ?? {}
  const rows = {}
  for (const provider of new Set([config.accounts, active, named].flatMap(Object.keys))) {
    try {
      const account = named[provider] ?? active[provider] ?? DEFAULT_ACCOUNT
      const env = accountEnv(config, provider, account, {})
      rows[provider] = { account, key: accountKey(provider, account), env, others: accountsOf(config, provider).map(row => row.name).filter(name => name !== account) }
    } catch (error) { rows[provider] = { error: error.message } }
  }
  return { accounts: rows }
}

const commands = {
  claim: { run: claim, creates: () => true },
  note: { run: note, creates: () => true },
  sync: { run: sync, creates: input => input.create === true },
  release: { run: release },
  claims: { run: async (ws, input) => ({ claims: await foreignClaims(ws, input) }) },
  // A broken configuration is the person's to fix, so its message goes back instead of a failure.
  accounts: { run: (ws, input) => accounts(ws, input).catch(error => ({ error: error.message })), needsFolder: false },
}

async function main() {
  const command = Object.hasOwn(commands, process.argv[2] ?? '') ? commands[process.argv[2]] : undefined
  if (!command) throw new Error(`Commands: ${Object.keys(commands).join(', ')}`)
  const input = JSON.parse(await text(process.stdin))
  input.pid ??= await hostPid()
  if (!alive(input.pid)) throw new Error('The claims need a live process')
  const create = command.creates?.(input) ?? false
  // A project nobody shares yet stays without the folder.
  if (!create && command.needsFolder !== false && !existsSync(join(input.cwd, '.orchestra'))) return { claims: [], notes: [] }
  return command.run(await workspace(input.cwd, create), input)
}

try { console.log(JSON.stringify(await main())) }
catch (error) { console.error(error.message); process.exitCode = 1 }
