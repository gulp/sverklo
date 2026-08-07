import { createHash } from 'node:crypto'
import { copyFile, mkdir, readdir, readFile, rm, lstat } from 'node:fs/promises'
import { isAbsolute, resolve, sep } from 'node:path'

export interface WorkspacePolicyOptions {
  sourceRoot: string
  exportRoot: string
  protectedPaths?: readonly string[]
  maxFiles?: number
  maxBytes?: number
}

export interface WorkspaceEntry {
  path: string
  bytes: number
  sha256: string
}

export interface WorkspaceExport {
  root: string
  entries: WorkspaceEntry[]
  totalBytes: number
}

const DEFAULT_PROTECTED = ['.beads', '.git', '.mcp.json', '.env', '.env.local', 'CLAUDE.md.bak']

/** Builds a bounded, protected-path-free guest workspace staging tree. */
export class WorkspacePolicy {
  private readonly options: Required<Omit<WorkspacePolicyOptions, 'protectedPaths'>> & { protectedPaths: readonly string[] }

  constructor (options: WorkspacePolicyOptions) {
    const sourceRoot = resolve(options.sourceRoot)
    const exportRoot = resolve(options.exportRoot)
    if (!isAbsolute(options.sourceRoot) || !isAbsolute(options.exportRoot)) throw new RangeError('WORKSPACE_INVALID: roots must be absolute')
    if (exportRoot === sourceRoot || exportRoot.startsWith(`${sourceRoot}${sep}`)) throw new RangeError('WORKSPACE_INVALID: export root must be outside source root')
    const protectedPaths = options.protectedPaths ?? DEFAULT_PROTECTED
    if (protectedPaths.some(path => path.length === 0 || isAbsolute(path) || path.startsWith('../') || path.includes(`..${sep}`))) {
      throw new RangeError('WORKSPACE_INVALID: protected paths must be relative')
    }
    this.options = {
      sourceRoot,
      exportRoot,
      protectedPaths,
      maxFiles: options.maxFiles ?? 10_000,
      maxBytes: options.maxBytes ?? 256 * 1024 * 1024,
    }
    if (!Number.isInteger(this.options.maxFiles) || this.options.maxFiles < 1 ||
        !Number.isInteger(this.options.maxBytes) || this.options.maxBytes < 1) throw new RangeError('WORKSPACE_INVALID: limits must be positive integers')
  }

  async createExport (): Promise<WorkspaceExport> {
    await rm(this.options.exportRoot, { recursive: true, force: true })
    await mkdir(this.options.exportRoot, { recursive: true })
    const entries: WorkspaceEntry[] = []
    const totals = { bytes: 0 }
    await this.copyDirectory('', entries, totals)
    return { root: this.options.exportRoot, entries, totalBytes: totals.bytes }
  }

  async cleanup (): Promise<void> {
    await rm(this.options.exportRoot, { recursive: true, force: true })
  }

  private async copyDirectory (relativeDirectory: string, entries: WorkspaceEntry[], totals: { bytes: number }): Promise<void> {
    const sourceDirectory = resolve(this.options.sourceRoot, relativeDirectory)
    const outputDirectory = resolve(this.options.exportRoot, relativeDirectory)
    await mkdir(outputDirectory, { recursive: true })
    for (const item of await readdir(sourceDirectory, { withFileTypes: true })) {
      const relativePath = relativeDirectory === '' ? item.name : `${relativeDirectory}/${item.name}`
      if (this.isProtected(relativePath)) continue
      const sourcePath = resolve(this.options.sourceRoot, relativePath)
      const outputPath = resolve(this.options.exportRoot, relativePath)
      if (item.isDirectory()) {
        await this.copyDirectory(relativePath, entries, totals)
        continue
      }
      if (!item.isFile()) throw new Error(`WORKSPACE_UNSUPPORTED: ${relativePath} is not a regular file`)
      const sourceStat = await lstat(sourcePath)
      const bytes = sourceStat.size
      if (entries.length >= this.options.maxFiles || entries.length + 1 > this.options.maxFiles) throw new Error('WORKSPACE_QUOTA: file count limit exceeded')
      if (totals.bytes + bytes > this.options.maxBytes) throw new Error('WORKSPACE_QUOTA: byte limit exceeded')
      await mkdir(resolve(outputPath, '..'), { recursive: true })
      await copyFile(sourcePath, outputPath)
      const hash = createHash('sha256').update(await readFile(sourcePath)).digest('hex')
      entries.push({ path: relativePath, bytes, sha256: hash })
      totals.bytes += bytes
    }
  }

  private isProtected (path: string): boolean {
    return this.options.protectedPaths.some(protectedPath => path === protectedPath || path.startsWith(`${protectedPath}/`))
  }
}
