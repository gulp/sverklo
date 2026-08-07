import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { WorkspacePolicy } from './workspace-policy.js'

describe('WorkspacePolicy', () => {
  it('exports regular files while excluding protected paths', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sverklo-workspace-'))
    const output = await mkdtemp(join(tmpdir(), 'sverklo-export-'))
    try {
      await mkdir(join(root, '.beads'), { recursive: true })
      await mkdir(join(root, 'src'), { recursive: true })
      await writeFile(join(root, '.beads', 'beads.db'), 'secret')
      await writeFile(join(root, '.env'), 'TOKEN=secret')
      await writeFile(join(root, 'src', 'main.ts'), 'export const answer = 42\n')
      const result = await new WorkspacePolicy({ sourceRoot: root, exportRoot: join(output, 'run') }).createExport()
      expect(result.entries.map(entry => entry.path)).toEqual(['src/main.ts'])
      expect(await readFile(join(result.root, 'src', 'main.ts'), 'utf8')).toContain('answer')
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(output, { recursive: true, force: true })
    }
  })

  it('fails closed for symlinks and enforces byte limits', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sverklo-workspace-'))
    const output = await mkdtemp(join(tmpdir(), 'sverklo-export-'))
    try {
      await writeFile(join(root, 'large.txt'), '123456')
      await symlink(join(root, 'large.txt'), join(root, 'link.txt'))
      await expect(new WorkspacePolicy({ sourceRoot: root, exportRoot: join(output, 'run'), maxBytes: 100 }).createExport()).rejects.toThrow('WORKSPACE_UNSUPPORTED')
      await rm(join(root, 'link.txt'))
      await expect(new WorkspacePolicy({ sourceRoot: root, exportRoot: join(output, 'run'), maxBytes: 3 }).createExport()).rejects.toThrow('WORKSPACE_QUOTA')
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(output, { recursive: true, force: true })
    }
  })

  it('rejects an export nested inside the source tree', () => {
    expect(() => new WorkspacePolicy({ sourceRoot: '/repo', exportRoot: '/repo/.staging' })).toThrow('WORKSPACE_INVALID')
  })
})
