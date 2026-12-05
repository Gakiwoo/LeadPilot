/**
 * 构建期注入的全局常量（见 vite.config.ts 的 define）。
 *
 * 只暴露版本号这类无害信息；API Key、路径等一律不进前端。
 */
declare const __APP_VERSION__: string

/**
 * 是否加载演示数据。构建期常量（见 config/vite.config.ts）：
 * 生产构建恒为 false，Rollup 会把 `DEMO_ENABLED ? buildDemoCompanies(...) : []` 的死分支整块删掉，
 * 演示种子数据因此不进入生产包——这是「演示数据不得冒充真实数据」的构建层保证，
 * 而不是只靠运行时判断。
 */
declare const __DEMO_ENABLED__: boolean
