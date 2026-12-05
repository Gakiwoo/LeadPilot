/**
 * P3-6 · 节流持久化
 *
 * 采集运行期每 ~420ms 就有一次状态变更，纯 debounce 在「变更间隔 < 400ms」时会被无限重置，
 * 永远不落盘（饿死）。所以这里是 debounce + 最长等待：最多推迟 SAVE_MAX_WAIT_MS 必须真写一次。
 *
 * 从 useAppStore.ts 搬出，逻辑与阈值一字未改；只把「订阅哪个 store」改成参数注入，
 * 避免 persistence ↔ useAppStore 互相 import。
 */
import type { StoreApi } from 'zustand'
import { localRepository, SCHEMA_VERSION, type SaveResult } from '@/data/repository'
import type { AppState } from './types'

const SAVE_DEBOUNCE_MS = 400
const SAVE_MAX_WAIT_MS = 1500

let saveTimer: ReturnType<typeof setTimeout> | null = null
let pendingState: AppState | null = null
let lastFlushAt = 0
let reportIssue: ((message: string, tone: 'warn' | 'error') => void) | null = null
let lastReported: string | null = null

/**
 * P0-4：落盘失败与「配额裁剪」都不能静默。
 * 旧实现 try/catch 吞掉一切，用户永远不知道证据链已经被丢了。
 */
function reportSaveResult(result: SaveResult): void {
  let message: string | null = null
  let tone: 'warn' | 'error' = 'warn'
  if (!result.ok) {
    tone = 'error'
    message = result.reason === 'newer-version'
      ? '本地数据来自更新版本的 LeadPilot：为避免覆盖，本次修改不会写入本地，请升级后再打开。'
      : '本地数据写入失败（浏览器存储不可用或已满）：本次修改只存在于当前页面，关闭后会丢失。'
  } else if (result.truncated) {
    message = '本地存储接近上限：已按降级策略丢弃证据原文与模型判断，客户与跟进记录保持完整。'
  }
  if (message === lastReported) return
  lastReported = message
  if (message && reportIssue) reportIssue(message, tone)
}

export function flushSave(): void {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null }
  const state = pendingState
  pendingState = null
  if (!state) return
  lastFlushAt = Date.now()
  try {
    reportSaveResult(localRepository.save({
      version: SCHEMA_VERSION,
      companies: state.companies,
      tasks: state.tasks,
      outreach: state.outreach,
      settings: state.settings,
      templates: state.templates,
      sequences: state.sequences,
      crmView: state.crmView,
    }))
  } catch {
    // 序列化等意外异常：不打断交互，但必须让用户知道这次没存上
    reportSaveResult({ ok: false, reason: 'quota' })
  }
}

export function bindPersistence(store: StoreApi<AppState>): void {
  // 用 store 的 toast 通道上报，避免另造一套提示 UI；同一条消息只提示一次
  reportIssue = (message, tone) => store.getState().showToast(message, tone)

  store.subscribe((state) => {
    pendingState = state
    if (Date.now() - lastFlushAt >= SAVE_MAX_WAIT_MS) { flushSave(); return }
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = setTimeout(flushSave, SAVE_DEBOUNCE_MS)
  })

  // 关页/切后台时补一次落盘，避免最后一个 debounce 窗口内的改动丢失
  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', flushSave)
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flushSave()
    })
  }
}
