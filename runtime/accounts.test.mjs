import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { accountEnv, accountKey, accountsOf, addAccount, loginCommand, readAccounts, removeAccount } from './accounts.mjs'
import { discover } from './discovery.mjs'

const temp = async t => {
  const dir = await mkdtemp(join(tmpdir(), 'orchestra-accounts-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('adding an account keeps the rest of the configuration and makes a private folder', async t => {
  const file = join(await temp(t), 'config.json')
  await writeFile(file, JSON.stringify({ version: 1, profile: { name: 'personal' } }))
  const added = await addAccount(file, 'codex', 'work', 'Plus')
  assert.equal((await stat(added.home)).mode & 0o777, 0o700)
  assert.equal(added.login, `CODEX_HOME='${added.home}' codex login`)
  const config = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(config.profile.name, 'personal')
  assert.deepEqual(accountsOf(config, 'codex').map(row => row.name), ['default', 'work'])
  await assert.rejects(addAccount(file, 'codex', 'Work'), /already used/)
  await removeAccount(file, 'codex', 'work')
  assert.deepEqual(accountsOf(JSON.parse(await readFile(file, 'utf8')), 'codex'), [{ name: 'default' }])
  assert.ok((await stat(added.home)).isDirectory(), 'the sign-in folder is never deleted')
})

test('a broken configuration is never overwritten', async t => {
  const file = join(await temp(t), 'config.json')
  await writeFile(file, '{ broken')
  await assert.rejects(addAccount(file, 'codex', 'work'))
  assert.equal(await readFile(file, 'utf8'), '{ broken')
})

test('names, folders and providers are checked', () => {
  for (const accounts of [{ codex: [{ name: '../x', home: '/a' }] }, { codex: [{ name: 'default', home: '/a' }] },
    { codex: [{ name: 'a', home: 'relative' }] }, { opencode: [{ name: 'a', home: '/a' }] }, { codex: {} }]) {
    assert.throws(() => readAccounts(accounts))
  }
  const config = { accounts: readAccounts({ claude: [{ name: 'two', home: "/a b/it's" }] }) }
  assert.equal(accountEnv(config, 'claude', 'two', { A: '1' }).CLAUDE_CONFIG_DIR, "/a b/it's")
  assert.deepEqual(accountEnv(config, 'claude', 'default', { A: '1' }), { A: '1' })
  assert.throws(() => accountEnv(config, 'claude', 'three'), /Available: default, two/)
  assert.equal(loginCommand(config, 'claude', 'two'), "CLAUDE_CONFIG_DIR='/a b/it'\\''s' claude auth login")
  assert.equal(accountKey('codex'), 'codex')
  assert.equal(accountKey('codex', 'work'), 'codex@work')
})

test('each account is discovered with its own sign-in', async t => {
  const dir = await temp(t)
  const cli = join(dir, 'claude')
  await writeFile(cli, '#!/bin/sh\n[ "$CLAUDE_CONFIG_DIR" = /out ] && echo \'{"loggedIn":false}\' || echo \'{"loggedIn":true}\'\n')
  await chmod(cli, 0o755)
  const path = process.env.PATH
  process.env.PATH = dir // Only the fake CLI is found, none of this machine's.
  t.after(() => { process.env.PATH = path })
  const rows = await discover({ executables: { claude: cli }, accounts: readAccounts({ claude: [{ name: 'in', home: '/in', plan: 'Max' }, { name: 'out', home: '/out' }] }) }, dir)
  assert.deepEqual(rows.filter(row => row.id === 'claude').map(row => [row.key, row.account, row.plan, row.models.length > 0]),
    [['claude', 'default', undefined, true], ['claude@in', 'in', 'Max', true], ['claude@out', 'out', undefined, false]])
})

test('accounts added at the same time are all kept', async t => {
  const file = join(await temp(t), 'config.json')
  await Promise.all(['a', 'b', 'c', 'd'].map(name => addAccount(file, 'codex', name)))
  assert.deepEqual(accountsOf(JSON.parse(await readFile(file, 'utf8')), 'codex').map(row => row.name).sort(), ['a', 'b', 'c', 'd', 'default'])
})
