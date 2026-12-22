import assert from 'node:assert/strict'
import { test } from 'node:test'
import { connectionEnvironment, redact, selectTools, versionMajor } from './export-postgresql.mjs'

test('selects matching pg_dump version and refuses older clients', () => {
  const tools = [15, 16, 18].map(major => ({ major }))
  assert.equal(selectTools(tools, 16).major, 16)
  assert.equal(selectTools(tools, 17).major, 18)
  assert.equal(selectTools(tools, 19), undefined)
  assert.equal(versionMajor('pg_dump (PostgreSQL) 16.16'), 16)
})

test('prevents inherited PostgreSQL settings redirecting the export', () => {
  const env = connectionEnvironment({ CNIPA_PG_HOST: 'localhost', CNIPA_PG_DB: 'patent_etl', CNIPA_PG_USER: 'postgres', CNIPA_PG_PASSWORD: 'sample' }, { PATH: 'tools', PGHOST: 'other', PGSERVICE: 'wrong', PGSSLMODE: 'disable' })
  assert.equal(env.PGHOST, 'localhost')
  assert.equal(env.PGDATABASE, 'patent_etl')
  assert.equal(env.PGSERVICE, undefined)
  assert.equal(env.PGSSLMODE, undefined)
  assert.equal(env.PATH, 'tools')
})

test('DATABASE_URL has precedence and credentials stay out of arguments', () => {
  const url = 'postgresql://user:sample%40secret@localhost:5433/patent_etl?sslmode=require'
  const env = connectionEnvironment({ DATABASE_URL: url, CNIPA_PG_HOST: 'wrong' }, { PGHOST: 'wrong' })
  assert.equal(env.PGDATABASE, url)
  assert.equal(env.PGHOST, undefined)
  const message = redact(`${url} sample@secret`, { DATABASE_URL: url })
  assert.ok(!message.includes('sample'))
  assert.ok(!message.includes('postgresql://'))
})

test('rejects incomplete split database configuration', () => {
  assert.throws(() => connectionEnvironment({ CNIPA_PG_HOST: 'localhost' }), /缺少数据库配置/)
})
