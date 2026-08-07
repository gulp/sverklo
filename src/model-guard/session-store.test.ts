import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SessionStore } from './session-store.js'

describe('SessionStore', () => {
  it('appends once and makes replay idempotent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sverklo-session-'))
    try {
      const file = join(dir, 'session.jsonl')
      writeFileSync(file, 'before\n')
      const store = new SessionStore(dir)
      const actual = (await import('node:crypto')).createHash('sha256').update('before\n').digest('hex')
      const change = { relativePath: 'session.jsonl', originalSha256: actual, guestContent: Buffer.from('after\n'), operation: 'append' as const }
      await store.commit('g1', [change])
      await store.commit('g1', [change])
      expect(readFileSync(file, 'utf8')).toBe('before\nafter\n')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('fails closed on concurrent host edits and path escape', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sverklo-session-'))
    try {
      mkdirSync(join(dir, 'nested'))
      const file = join(dir, 'nested', 'session.jsonl')
      writeFileSync(file, 'before')
      const store = new SessionStore(dir)
      const change = { relativePath: 'nested/session.jsonl', originalSha256: 'wrong', guestContent: Buffer.from('guest'), operation: 'replace' as const }
      await expect(store.commit('g1', [change])).rejects.toThrow('SESSION_CONFLICT')
      await expect(store.commit('g2', [{ ...change, relativePath: '../escape' }])).rejects.toThrow('SESSION_INVALID')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects symlinked parent directories before publishing a guest file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sverklo-session-'))
    const outside = mkdtempSync(join(tmpdir(), 'sverklo-session-outside-'))
    try {
      symlinkSync(outside, join(dir, 'linked'))
      const store = new SessionStore(dir)
      await expect(store.commit('g1', [{
        relativePath: 'linked/session.jsonl',
        originalSha256: null,
        guestContent: Buffer.from('guest'),
        operation: 'create',
      }])).rejects.toThrow('symlink parent')
      expect(existsSync(join(outside, 'session.jsonl'))).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  })
})
