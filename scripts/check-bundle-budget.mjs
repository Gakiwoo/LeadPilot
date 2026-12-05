#!/usr/bin/env node
/**
 * P0-5 · 生产包预算与「演示数据不进包」校验。
 *
 * 为什么单独一个脚本而不是塞进 gate：gate 的纪律是不启动服务、不构建，读 dist/ 会让
 * `npm run gate` 在没有构建产物时误红或静默跳过。这个检查的正确位置是 build 之后。
 *
 * 断言三件事：
 *  1. 全部 JS 的 gzip 总量 ≤ 预算（体积失控要有人报警）；
 *  2. 主 chunk 原始体积 ≤ 预算；
 *  3. 生产包里搜不到演示种子文案——`__DEMO_ENABLED__` 的 DCE 若失效，这里立刻红。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'

const DIST_ASSETS = join('dist', 'assets')
/** 预算按当前产物留出余量；调高预算必须有理由，不能为了让 CI 变绿就改数字 */
const BUDGET = { totalGzipKib: 150, mainRawKib: 420 }

/**
 * 这些字符串只应出现在演示数据/演示任务里，一旦进入产物就说明演示种子被打进了生产包。
 * 注意：src/services/task-runner.ts 的「演示模式…未发起真实采集」是本地运行器的日志，
 * 属于独立模块，生产构建保留它不算泄漏（它只在用户显式跑本地演示任务时才可能打印）。
 */
const FORBIDDEN_IN_PROD = [
  '五金/管件/液压接头',
  'Hydraulic hose fittings / tube assemblies',
  '液压接头 · 德国+荷兰 · 进口商 · L2',
]

const results = []
const check = (name, ok, detail = '') => results.push({ name, ok, detail })

if (!existsSync(DIST_ASSETS)) {
  console.error('[check:bundle] 找不到 dist/assets，请先运行 npm run build')
  process.exit(1)
}

const files = readdirSync(DIST_ASSETS).filter((f) => f.endsWith('.js') || f.endsWith('.css'))
check('产物存在', files.length > 0, `${files.length} 个文件`)

let totalGzip = 0
let mainRaw = 0
let mainName = ''
for (const f of files) {
  const buf = readFileSync(join(DIST_ASSETS, f))
  totalGzip += gzipSync(buf).length
  if (f.endsWith('.js') && buf.length > mainRaw) { mainRaw = buf.length; mainName = f }
}

const gzipKb = totalGzip / 1024
check(`JS+CSS gzip 总量 ≤ ${BUDGET.totalGzipKib} KiB`, gzipKb <= BUDGET.totalGzipKib, `${gzipKb.toFixed(1)} KiB`)
check(`主 chunk ≤ ${BUDGET.mainRawKib} KiB`, mainRaw / 1024 <= BUDGET.mainRawKib, `${mainName} ${(mainRaw / 1024).toFixed(1)} KiB`)

for (const marker of FORBIDDEN_IN_PROD) {
  const hit = files.find((f) => readFileSync(join(DIST_ASSETS, f), 'utf8').includes(marker))
  check(`生产包不含演示文案「${marker.slice(0, 16)}…」`, !hit, hit ? `命中于 ${hit}` : '未命中')
}

let failed = 0
for (const r of results) {
  if (r.ok) console.log(`PASS  ${r.name}${r.detail ? `  (${r.detail})` : ''}`)
  else { failed += 1; console.error(`FAIL  ${r.name}${r.detail ? `  (${r.detail})` : ''}`) }
}
console.log(`\n${results.length - failed}/${results.length} bundle checks passed`)
process.exit(failed === 0 ? 0 : 1)
