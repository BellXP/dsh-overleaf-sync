/**
 * `/overleaf/api/*` routes (docs/m4a-api-contract.md §2).
 *
 * Every handler is the same shape: parse a tiny JSON body, call the service
 * that the tools already use, answer with the envelope. Nothing here holds
 * state between requests — the page re-reads `status` after every action.
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'

import { conflictsDir, expandHome, journalPath, linkPath, stateRoot } from '../core/paths.js'
import { readProjectState } from '../core/stateStore.js'
import { listFilesRecursive, normalizeEol, readTextIfExists, sha256 } from '../core/fsUtil.js'
import { loadIgnoreMatcher } from '../core/ignore.js'
import { localTree, type TreeIo } from '../core/tree.js'
import { countPendingLocalChanges } from './pending.js'
import { describeError } from '../core/errors.js'
import type { Config } from '../config.js'
import type { OverleafSyncService } from '../service.js'
import type { ConflictStrategy } from '../types.js'
import {
  ApiError,
  isCrossSite,
  optionalBoolean,
  optionalNumber,
  optionalString,
  readJson,
  requireString,
  sendFailure,
  sendResult,
} from './envelope.js'
import type { SettingsBridge } from './settingsBridge.js'
import type {
  ConflictEntry,
  HostsView,
  JournalEntryView,
  PathValidation,
  PickDirectoryResult,
  ResolveView,
  StatusSummary,
  WatchView,
} from './types.js'

/** Structural copy of the web server's route record. */
export interface WebRoute {
  kind: 'exact' | 'prefix' | 'regex'
  path: string
  handler: (req: IncomingMessage, res: ServerResponse) => unknown
}

export interface RouteDeps {
  service: OverleafSyncService
  config: Config
  settings: SettingsBridge
  /** Session working directory, for relative paths in `link`. */
  cwd: string
  /**
   * Host-side folder chooser, when the composition has one. Absent on a host
   * without `directoryPicker`; `pick-directory` then answers `unavailable` and
   * the page keeps its manual input.
   */
  pickDirectory?: (probe?: boolean) => Promise<PickDirectoryResult>
}

const PREFIX = '/overleaf/api/'

type Handler = (body: Record<string, unknown>) => Promise<unknown>

/**
 * Build the route table. Each entry gets the same guard (same-origin, JSON
 * body, error envelope) so a new route cannot forget one of them.
 */
export function createOverleafRoutes(deps: RouteDeps): WebRoute[] {
  const routes: Array<[string, Handler]> = [
    ['status', (body) => statusView(deps, body)],
    ['login', (body) => loginView(deps, body)],
    ['logout', () => logoutView(deps)],
    ['projects', (body) => projectsView(deps, body)],
    ['hosts', () => hostsView(deps)],
    ['validate-path', (body) => validatePath(deps, body)],
    ['pick-directory', (body) => pickDirectoryView(deps, body)],
    ['link', (body) => linkView(deps, body)],
    ['pull', (body) => pullView(deps, body)],
    ['push', (body) => pushView(deps, body)],
    ['diff', (body) => diffView(deps, body)],
    ['conflicts', (body) => conflictsView(deps, body)],
    ['resolve', (body) => resolveView(deps, body)],
    ['watch', (body) => watchView(deps, body)],
    ['journal', (body) => journalView(deps, body)],
    ['settings.describe', async () => deps.settings.describeView()],
    ['settings.update', (body) => settingsUpdateView(deps, body)],
  ]

  return routes.map(([name, run]) => ({
    kind: 'exact' as const,
    path: `${PREFIX}${name}`,
    handler: (req: IncomingMessage, res: ServerResponse) => {
      void dispatch(deps, run, req, res)
    },
  }))
}

async function dispatch(
  deps: RouteDeps,
  run: Handler,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  try {
    if (req.method !== 'POST') {
      throw new ApiError('E_VALIDATION', `${req.method ?? 'GET'} is not supported; use POST`, 405)
    }
    if (isCrossSite(req)) {
      throw new ApiError('E_CROSS_SITE', 'cross-site requests are not allowed', 403)
    }
    const body = await readJson(req)
    const value = await run(body)
    sendResult(res, value)
  } catch (err) {
    if (deps.config.debug) {
      // The GUI has no logger of its own; `debug` opts into a stderr line.
      process.stderr.write(`[overleaf-sync] api error: ${describeError(err)}\n`)
    }
    sendFailure(res, err)
  }
}

// --------------------------------------------------------------------- status

async function statusView(deps: RouteDeps, body: Record<string, unknown> = {}): Promise<StatusSummary> {
  const service = deps.service
  const base = await service.status({ cwd: deps.cwd })
  const credential = await service.credential()

  // With several links the client names the project it is showing; without an
  // id only the single linked project (if any) can be "current".
  const current = await currentProject(deps, optionalString(body, 'projectId'))
  const pending: StatusSummary['pending'] = { localChanges: 0, conflicts: 0 }
  if (current !== undefined) {
    const counted = await countLocalChanges(deps, current.localRoot, current.projectId, current.host)
    pending.localChanges = counted.localChanges
    if (counted.error !== undefined) pending.error = counted.error
    pending.conflicts = (await listConflicts(deps, current.projectId, deps.config.defaultStrategy)).length
  }

  const text =
    base.authenticated === false
      ? 'Overleaf 未登录：粘贴浏览器 Cookie 后即可拉取项目'
      : current === undefined
        ? '已登录，尚未绑定项目'
        : `已绑定 ${current.projectName}（${current.files} 个文件${pending.localChanges > 0 ? `，${pending.localChanges} 个本地改动待推送` : ''}${pending.conflicts > 0 ? `，${pending.conflicts} 个冲突待处理` : ''}）`

  const view: StatusSummary = {
    baseUrl: base.baseUrl,
    authenticated: base.authenticated,
    projects: base.projects.map((entry) => ({
      projectId: entry.projectId,
      projectName: entry.projectName,
      localRoot: entry.localRoot,
      ...(entry.host !== undefined ? { host: entry.host } : {}),
      files: entry.files,
      linkedAt: entry.linkedAt,
    })),
    pending,
    text,
  }
  if (credential !== undefined) {
    const credentialView: { hint?: string; savedAt?: string } = {}
    if (credential.userHint !== undefined) credentialView.hint = credential.userHint
    if (credential.savedAt !== undefined) credentialView.savedAt = credential.savedAt
    view.credential = credentialView
  }
  if (current !== undefined) view.current = current
  return view
}

async function currentProject(
  deps: RouteDeps,
  projectId?: string,
): Promise<StatusSummary['current'] | undefined> {
  let link
  try {
    link = await deps.service.readLink(projectId)
  } catch {
    return undefined
  }
  const state = await readProjectState(link.projectId)
  const remoteVersions = state === undefined ? [] : Object.values(state.files).map((file) => file.remoteVersion)
  const current: NonNullable<StatusSummary['current']> = {
    projectId: link.projectId,
    projectName: link.projectName,
    localRoot: link.localRoot,
    ...(link.host !== undefined ? { host: link.host } : {}),
    files: Object.keys(state?.files ?? {}).length,
  }
  if (remoteVersions.length > 0) current.remoteVersion = Math.max(...remoteVersions)
  if (state !== undefined) current.lastPullAt = state.updatedAt
  if (link.git !== undefined && link.git.mode !== 'none') {
    current.git = { root: link.git.root ?? link.localRoot, mode: link.git.mode }
    if (link.git.initialCommit !== undefined) current.git.head = link.git.initialCommit
  }
  return current
}

/**
 * Files whose bytes no longer match the last synced baseline, plus files that
 * disappeared. Best-effort: an unreadable project reports `0` instead of
 * failing the whole status call.
 */
async function readLinkRecord(
  projectId: string,
): Promise<{ exclude: string[]; localRoot: string; host?: string; binary?: 'off' | 'download-only' | 'bidirectional' } | undefined> {
  const text = await readTextIfExists(linkPath(projectId))
  if (text === undefined) return undefined
  try {
    const parsed: unknown = JSON.parse(text)
    if (parsed === null || typeof parsed !== 'object') return undefined
    const record = parsed as Record<string, unknown>
    const localRoot = typeof record.localRoot === 'string' ? record.localRoot : ''
    const host = typeof record.host === 'string' && record.host !== '' ? record.host : undefined
    const exclude = Array.isArray(record.exclude)
      ? record.exclude.filter((item): item is string => typeof item === 'string')
      : []
    const binary =
      record.binary === 'off' || record.binary === 'download-only' || record.binary === 'bidirectional'
        ? record.binary
        : undefined
    if (localRoot === '') return undefined
    return {
      exclude,
      localRoot,
      ...(host !== undefined ? { host } : {}),
      ...(binary !== undefined ? { binary } : {}),
    }
  } catch {
    return undefined
  }
}

interface PendingCount {
  localChanges: number
  /** why the number is missing instead of merely zero */
  error?: string
}

/** The panel re-reads on every state change; a folder on an SSH host is asked at most this often. */
const REMOTE_COUNT_TTL_MS = 3000
const remoteCountMemo = new Map<string, { at: number; value: PendingCount }>()

async function countLocalChanges(
  deps: RouteDeps,
  localRoot: string,
  projectId: string,
  host?: string,
): Promise<PendingCount> {
  if (host === undefined) return countLocalChangesOnce(deps, localRoot, projectId, host)
  const cached = remoteCountMemo.get(projectId)
  if (cached !== undefined && Date.now() - cached.at < REMOTE_COUNT_TTL_MS) return cached.value
  const value = await countLocalChangesOnce(deps, localRoot, projectId, host)
  remoteCountMemo.set(projectId, { at: Date.now(), value })
  return value
}

async function countLocalChangesOnce(
  deps: RouteDeps,
  localRoot: string,
  projectId: string,
  host?: string,
): Promise<PendingCount> {
  const state = await readProjectState(projectId)
  if (state === undefined) return { localChanges: 0 }
  const tree = treeOf(deps, host)
  let ignore: ((relPath: string) => boolean) | undefined
  let includeFiles = false
  try {
    const link = await readLinkRecord(projectId)
    ignore = await loadIgnoreMatcher(localRoot, link?.exclude, tree)
    includeFiles = link?.binary === 'bidirectional'
  } catch {
    ignore = undefined
  }
  try {
    return { localChanges: await countPendingLocalChanges(state, localRoot, ignore, tree, includeFiles) }
  } catch (err) {
    // An unreachable host must not blank the whole panel; say why the number is missing.
    return { localChanges: 0, error: describeError(err) }
  }
}

/** The tree a link's files live in; a service without the method (an older host) means this machine. */
function treeOf(deps: RouteDeps, host?: string): TreeIo {
  const service = deps.service as Partial<OverleafSyncService>
  return typeof service.tree === 'function' ? service.tree({ host }) : localTree
}

// --------------------------------------------------------------- credentials

async function loginView(deps: RouteDeps, body: Record<string, unknown>): Promise<unknown> {
  const cookie = requireString(body, 'cookie')
  const result = await deps.service.login({
    cookie,
    csrfToken: optionalString(body, 'csrfToken'),
    baseUrl: optionalString(body, 'baseUrl') ?? deps.config.baseUrl,
  })
  return { baseUrl: result.baseUrl, hint: result.hint }
}

async function logoutView(deps: RouteDeps): Promise<unknown> {
  const text = await deps.service.logout()
  return { text }
}

// ------------------------------------------------------------------ projects

async function projectsView(deps: RouteDeps, body: Record<string, unknown>): Promise<unknown> {
  // `refresh` is a hint for the UI; the service already joins the live project
  // list on every call, so both values take the same path.
  optionalBoolean(body, 'refresh')
  return deps.service.listProjects({ cwd: deps.cwd })
}

/** SSH hosts a link can point at (dsh-cloud-workspaces); `available: false` when that plugin is absent. */
async function hostsView(deps: RouteDeps): Promise<HostsView> {
  const service = deps.service as Partial<OverleafSyncService>
  if (typeof service.listHosts !== 'function') return { available: false, hosts: [] }
  const hosts = service.listHosts()
  return hosts === undefined ? { available: false, hosts: [] } : { available: true, hosts }
}

async function linkView(deps: RouteDeps, body: Record<string, unknown>): Promise<unknown> {
  const projectId = requireString(body, 'projectId')
  const localRoot = optionalString(body, 'localRoot')
  const host = optionalString(body, 'host')?.trim()
  const force = optionalBoolean(body, 'force') ?? false
  const input: { projectId: string; localRoot?: string; host?: string } = { projectId }
  if (localRoot !== undefined) input.localRoot = localRoot
  if (host !== undefined) input.host = host

  // The "not empty" guard looks at this machine's disk only. A folder on an SSH
  // host has its own guard: a pull never overwrites a file that differs from
  // Overleaf before it was ever compared with it.
  if (localRoot !== undefined && !force && (host === undefined || host === '')) {
    const target = path.resolve(deps.cwd, expandHome(localRoot))
    const nonEmpty = await isNonEmptyDir(target)
    const alreadyOurs = await isLinkedTo(projectId, target)
    if (nonEmpty && !alreadyOurs) {
      throw new ApiError(
        'E_LOCAL_DIR_CONFIRM_REQUIRED',
        `${target} already has files that did not come from this project`,
        400,
        'confirm with the user, then resend `link` with `force: true`',
      )
    }
  }

  return deps.service.link(input, { cwd: deps.cwd })
}

async function isNonEmptyDir(dir: string): Promise<boolean> {
  try {
    const entries = await fs.readdir(dir)
    return entries.some((entry) => !entry.startsWith('.') || entry === '.git')
  } catch {
    return false
  }
}

async function isLinkedTo(projectId: string, dir: string): Promise<boolean> {
  const state = await readProjectState(projectId)
  return state !== undefined && state.localRoot !== '' && path.resolve(state.localRoot) === dir
}

// -------------------------------------------------------------- path checks

/**
 * Open the host's folder chooser and answer with what it returned.
 *
 * The desktop composition mounts `directory-picker-auto`, which resolves to the
 * `native` backend on a loopback Windows host, so this is the ordinary OS
 * "select folder" dialog. A remote/browser-only host resolves to `browse`
 * instead: that backend only serves listing primitives, so the page is told to
 * keep its manual input rather than being shown a broken button.
 */
async function pickDirectoryView(deps: RouteDeps, body: Record<string, unknown>): Promise<PickDirectoryResult> {
  if (deps.pickDirectory === undefined) return { kind: 'unavailable', path: null }
  // `probe` answers the capability without opening anything, so the page can
  // decide whether to offer the button at all before the user clicks it.
  return deps.pickDirectory(body.probe === true)
}

async function validatePath(deps: RouteDeps, body: Record<string, unknown>): Promise<PathValidation> {
  const raw = requireString(body, 'path')
  const projectId = optionalString(body, 'projectId')
  const host = optionalString(body, 'host')?.trim()
  // A folder on an SSH host cannot be seen from here; the service asks the host.
  if (host !== undefined && host !== '') {
    const remote = await deps.service.validateRemotePath(host, raw, projectId)
    return { ok: remote.problems.length === 0, resolved: remote.resolved, problems: remote.problems }
  }
  const resolved = path.resolve(deps.cwd, expandHome(raw))
  const problems: string[] = []

  let real = resolved
  try {
    real = await fs.realpath(resolved)
  } catch {
    // not created yet: validate the closest existing ancestor instead
    const parent = await realpathParent(resolved)
    if (parent === undefined) problems.push('父目录不存在，无法创建')
    else real = path.join(parent, path.basename(resolved))
  }

  try {
    const stat = await fs.stat(real)
    if (!stat.isDirectory()) problems.push('该路径是一个文件，不是目录')
  } catch {
    // missing directory is fine: pull creates it
  }

  if (projectId !== undefined && problems.length === 0) {
    const existing = await readProjectState(projectId)
    if (existing !== undefined && existing.localRoot !== '' && existing.localRoot !== real) {
      problems.push(`该项目已绑定到 ${existing.localRoot}`)
    }
  }

  if (await isInsideStateRoot(real)) problems.push('不能把项目放到插件自己的状态目录里')

  const view: PathValidation = { ok: problems.length === 0, resolved: real, problems }
  return view
}

async function realpathParent(target: string): Promise<string | undefined> {
  let current = path.dirname(target)
  for (;;) {
    try {
      return await fs.realpath(current)
    } catch {
      const next = path.dirname(current)
      if (next === current) return undefined
      current = next
    }
  }
}

async function isInsideStateRoot(target: string): Promise<boolean> {
  try {
    const root = await fs.realpath(stateRoot())
    return target === root || target.startsWith(root + path.sep)
  } catch {
    return false
  }
}

// --------------------------------------------------------------------- sync

async function pullView(deps: RouteDeps, body: Record<string, unknown>): Promise<unknown> {
  const projectId = optionalString(body, 'projectId')
  const force = optionalBoolean(body, 'force') ?? false
  const input: { projectId?: string; force?: boolean } = { force }
  if (projectId !== undefined) input.projectId = projectId
  return deps.service.pull(input, { cwd: deps.cwd })
}

async function pushView(deps: RouteDeps, body: Record<string, unknown>): Promise<unknown> {
  const projectId = optionalString(body, 'projectId')
  const dryRun = optionalBoolean(body, 'dryRun') ?? true
  const confirm = optionalBoolean(body, 'confirm') ?? false
  if (!dryRun && deps.config.confirmRemoteWrite && !confirm) {
    throw new ApiError(
      'E_CONFIRM_REQUIRED',
      'writing to Overleaf needs an explicit confirmation',
      400,
      'resend with `confirm: true` after showing the change list to the user',
    )
  }
  const input: { projectId?: string; dryRun?: boolean } = { dryRun }
  if (projectId !== undefined) input.projectId = projectId
  return deps.service.push(input, { cwd: deps.cwd })
}

async function diffView(deps: RouteDeps, body: Record<string, unknown>): Promise<unknown> {
  const projectId = optionalString(body, 'projectId')
  const relPath = requireString(body, 'path')
  const input: { projectId?: string; path: string } = { path: relPath }
  if (projectId !== undefined) input.projectId = projectId
  return deps.service.diff(input, { cwd: deps.cwd })
}

// ----------------------------------------------------------- conflicts/logs

async function conflictsView(deps: RouteDeps, body: Record<string, unknown>): Promise<ConflictEntry[]> {
  const projectId = optionalString(body, 'projectId')
  let id = projectId
  if (id === undefined) {
    try {
      id = (await deps.service.readLink()).projectId
    } catch {
      return []
    }
  }
  return listConflicts(deps, id, deps.config.defaultStrategy)
}

async function listConflicts(
  deps: RouteDeps,
  projectId: string,
  strategy: ConflictStrategy,
): Promise<ConflictEntry[]> {
  // The source of truth is the artifact directory (`conflicts/<stamp>/…`), which
  // `discoverConflicts` understands; the old directory-name regex guessed paths
  // from stamp folder names and reported files that never existed.
  const summary = await deps.service.conflicts({ projectId })
  return summary.conflicts.map((entry) => ({
    path: entry.path,
    copyPath: entry.copyPath ?? entry.path,
    at: entry.createdAt,
    strategy,
    ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
    ...(entry.kind !== undefined ? { kind: entry.kind } : {}),
  }))
}

async function resolveView(deps: RouteDeps, body: Record<string, unknown>): Promise<ResolveView> {
  const current = await currentProject(deps)
  if (current === undefined) {
    throw new ApiError('E_NOT_LINKED', 'no project is linked yet', 400)
  }
  const path = optionalString(body, 'path')
  const all = optionalBoolean(body, 'all') === true
  if (!path && !all) {
    throw new ApiError('E_VALIDATION', 'pass `path` or `all: true`', 400)
  }
  const rawChoice = optionalString(body, 'choice') ?? 'keep_local'
  const choice =
    rawChoice === 'keep_remote' || rawChoice === 'merge' || rawChoice === 'keep_local'
      ? rawChoice
      : undefined
  if (choice === undefined) {
    throw new ApiError('E_VALIDATION', 'choice must be keep_local, keep_remote or merge', 400)
  }
  const summary = await deps.service.resolve(
    {
      projectId: current.projectId,
      ...(path ? { path } : {}),
      ...(all ? { all } : {}),
      choice,
    },
    { cwd: deps.cwd },
  )
  const view: ResolveView = {
    choice: summary.choice,
    resolved: summary.resolved.map((entry) => ({
      path: entry.path,
      kind: entry.kind,
      remoteVersion: entry.remoteVersion,
      ...(entry.archivedTo !== undefined ? { archivedTo: entry.archivedTo } : {}),
    })),
  }
  return view
}

async function watchView(deps: RouteDeps, body: Record<string, unknown>): Promise<WatchView> {
  const raw = optionalString(body, 'action') ?? 'status'
  if (raw !== 'start' && raw !== 'stop' && raw !== 'status') {
    throw new ApiError('E_VALIDATION', 'action must be start, stop or status', 400)
  }
  const current = await currentProject(deps)
  if (raw !== 'status' && current === undefined) {
    throw new ApiError('E_NOT_LINKED', 'link a project before starting background sync', 400)
  }
  const status = await deps.service.watch(
    {
      action: raw,
      ...(current !== undefined ? { projectId: current.projectId } : {}),
    },
    { cwd: deps.cwd },
  )
  const view: WatchView = {
    running: status.running,
    ...(status.projectId !== undefined ? { projectId: status.projectId } : {}),
    ...(status.projectName !== undefined ? { projectName: status.projectName } : {}),
    ...(status.localRoot !== undefined ? { localRoot: status.localRoot } : {}),
    ...(status.host !== undefined ? { host: status.host } : {}),
    openDocs: status.openDocs,
    ...(status.startedAt !== undefined ? { startedAt: status.startedAt } : {}),
    ...(status.lastEventAt !== undefined ? { lastEventAt: status.lastEventAt } : {}),
    ...(status.lastError !== undefined ? { lastError: status.lastError } : {}),
    events: status.events.slice(-20),
  }
  return view
}

async function journalView(deps: RouteDeps, body: Record<string, unknown>): Promise<JournalEntryView[]> {
  const limit = Math.min(Math.max(optionalNumber(body, 'limit') ?? 50, 1), 500)
  let projectId = optionalString(body, 'projectId')
  if (projectId === undefined) {
    try {
      projectId = (await deps.service.readLink()).projectId
    } catch {
      return []
    }
  }
  let text: string
  try {
    text = await fs.readFile(journalPath(projectId), 'utf8')
  } catch {
    return []
  }
  const lines = text.split('\n').filter((line) => line.trim() !== '')
  const out: JournalEntryView[] = []
  for (const line of lines.slice(-limit)) {
    try {
      const parsed: unknown = JSON.parse(line)
      if (parsed !== null && typeof parsed === 'object') out.push(parsed as JournalEntryView)
    } catch {
      // a torn last line is expected after a crash; skip it
    }
  }
  return out.reverse()
}

// ----------------------------------------------------------------- settings

async function settingsUpdateView(deps: RouteDeps, body: Record<string, unknown>): Promise<unknown> {
  const patch = body.patch
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new ApiError('E_VALIDATION', '`patch` must be an object of `{ "dotted.key": value }`', 400)
  }
  const expectedRevision = optionalNumber(body, 'expectedRevision')
  return deps.settings.updateView(patch as Record<string, unknown>, expectedRevision)
}
