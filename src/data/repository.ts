/**
 * 仓储抽象：本地基线用 localStorage；Tauri 侧换成 SQLite 时只需实现同一接口。
 * PRD 第 10 章的 9 张表在此以聚合形式持久化，字段保持同构。
 *
 * 迁移纪律（P0-4）：
 *  - 读到旧版本快照必须**迁移**，不能整份丢弃——旧实现 `version !== 1` 直接 return null，
 *    下一次 schema 升级会把用户全部客户 / 任务 / 模板 / 设置静默清空。
 *  - 读到**更新版本**的快照一律拒绝读取且拒绝写入：当前构建不理解新字段，覆盖等于毁数据。
 *  - 配额超限的降级落盘必须让调用方知道证据链被裁剪，不能静默。
 */
import type { Company, DevTask, Outreach, Settings } from '@/types'
import type { EmailTemplate } from '@/domain/email-template'
import type { FollowUpSequence } from '@/domain/follow-up'

/** 当前落盘 schema 版本。新增字段时升这里，并在 MIGRATIONS 里补一步。 */
export const SCHEMA_VERSION = 1

export interface PersistedState {
  version: number
  companies: Company[]
  tasks: DevTask[]
  outreach: Outreach[]
  settings: Settings
  /**
   * F11 模板库。可选：v1 早期快照没有这个字段，读出来是 undefined，
   * 由 demo-bootstrap 用内置模板兜底——不升 version，否则老用户数据会被整份丢弃。
   */
  templates?: EmailTemplate[]
  /**
   * F11 多步序列。同样可选、不升 version：老快照没有这个字段，
   * 由 demo-bootstrap 用内置序列兜底。
   */
  sequences?: FollowUpSequence[]
  /** CRM 视图选择（表格 / 看板）。可选：老快照没有这个字段，由 demo-bootstrap 兜底为 table */
  crmView?: 'table' | 'board'
}

export type LoadIssueKind = 'corrupt' | 'newer-version' | 'no-migration-path' | 'unreadable'

export interface LoadIssue {
  kind: LoadIssueKind
  note: string
  fromVersion?: number
}

export type MigrateResult =
  | { ok: true; state: PersistedState; migratedFrom: number | null }
  | { ok: false; issue: LoadIssue }

export type SaveResult =
  | { ok: true; truncated: false }
  | { ok: true; truncated: true; dropped: string[] }
  | { ok: false; reason: 'unavailable' | 'quota' | 'newer-version' }

export interface Repository {
  load(): PersistedState | null
  save(state: PersistedState): SaveResult
  clear(): void
  /** 最近一次 load 的失败原因；成功或本地无数据时为 null。用于把「静默丢弃」变成可见提示 */
  lastLoadIssue(): LoadIssue | null
}

/**
 * 逐版本迁移表：MIGRATIONS[v] 把 v 版快照升到 v+1。
 * 目前只有 v1，表为空；以后加 v2 时写成 `MIGRATIONS[1] = (s) => ({ ...s, newField: [] })`，
 * 并把 SCHEMA_VERSION 改成 2——旧的 v1 快照会自动走这一步，不再被丢弃。
 */
const MIGRATIONS: Record<number, (state: PersistedState) => PersistedState> = {}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/** 校验并迁移一份原始快照。纯函数，便于单测直接喂坏数据。 */
export function migrate(raw: unknown): MigrateResult {
  if (!isObject(raw)) {
    return { ok: false, issue: { kind: 'corrupt', note: '快照不是对象' } }
  }
  const version = Number(raw.version)
  if (!Number.isInteger(version) || version < 1) {
    return { ok: false, issue: { kind: 'corrupt', note: `版本号非法：${String(raw.version)}` } }
  }
  if (version > SCHEMA_VERSION) {
    return {
      ok: false,
      issue: {
        kind: 'newer-version',
        note: `快照版本 v${version} 高于当前构建 v${SCHEMA_VERSION}`,
        fromVersion: version,
      },
    }
  }
  if (!Array.isArray(raw.companies)) {
    return { ok: false, issue: { kind: 'corrupt', note: '缺少 companies 数组' } }
  }

  let state = raw as unknown as PersistedState
  for (let v = version; v < SCHEMA_VERSION; v += 1) {
    const step = MIGRATIONS[v]
    if (!step) {
      return {
        ok: false,
        issue: { kind: 'no-migration-path', note: `缺少 v${v} → v${v + 1} 的迁移步骤`, fromVersion: version },
      }
    }
    state = step(state)
  }
  return {
    ok: true,
    state: { ...state, version: SCHEMA_VERSION },
    migratedFrom: version < SCHEMA_VERSION ? version : null,
  }
}

const KEY = 'leadpilot.state.v1'

/** 配额降级时被牺牲的字段：只影响证据原文与模型判断，客户与跟进记录保持完整 */
const TRUNCATABLE_FIELDS = ['sourceTexts', 'evidences', 'judgement'] as const

function trimForQuota(state: PersistedState): PersistedState {
  return {
    ...state,
    companies: state.companies.map((c) => ({
      ...c, features: { ...c.features, sourceTexts: [], evidences: {} }, judgement: null,
    })),
  }
}

let loadIssue: LoadIssue | null = null

export const localRepository: Repository = {
  load() {
    loadIssue = null
    if (typeof localStorage === 'undefined') return null

    let raw: string | null = null
    try {
      raw = localStorage.getItem(KEY)
    } catch {
      loadIssue = { kind: 'unreadable', note: '浏览器禁止读取本地存储' }
      return null
    }
    if (!raw) return null

    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      loadIssue = { kind: 'corrupt', note: '快照不是合法 JSON' }
      return null
    }

    const result = migrate(parsed)
    if (!result.ok) {
      loadIssue = result.issue
      return null
    }
    return result.state
  },

  save(state) {
    if (typeof localStorage === 'undefined') return { ok: false, reason: 'unavailable' }
    // 当前构建读不懂更新的快照时绝不覆盖：一旦写入，用户在新版本里的数据就永久丢了
    if (loadIssue?.kind === 'newer-version') return { ok: false, reason: 'newer-version' }

    try {
      localStorage.setItem(KEY, JSON.stringify(state))
      return { ok: true, truncated: false }
    } catch {
      // 配额超限：降级为只保存用户操作产生的数据，不阻塞交互，但必须如实上报裁剪
      try {
        localStorage.setItem(KEY, JSON.stringify(trimForQuota(state)))
        return { ok: true, truncated: true, dropped: [...TRUNCATABLE_FIELDS] }
      } catch {
        return { ok: false, reason: 'quota' }
      }
    }
  },

  clear() {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(KEY)
    loadIssue = null
  },

  lastLoadIssue() {
    return loadIssue
  },
}
