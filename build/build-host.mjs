/**
 * 把 host/index.ts 打成 lib/host.js：供 profile 安装副本在纯 Node（无 tsx）下加载。
 *
 * 与 build-client.mjs 一样用 esbuild CLI + 继承 stdio，避开沙箱里的管道子进程限制。
 * 所有裸包 import（@deepseek-ai/*、node 内建）都保持 external，运行时由 DSH 的
 * profile 解析器路由到 installation 的同一份实例。
 */
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))

const result = spawnSync(process.execPath, [
  createRequire(import.meta.url).resolve('esbuild/bin/esbuild'),
  join(root, 'host', 'index.ts'),
  '--bundle',
  '--format=esm',
  '--platform=node',
  '--target=node24',
  '--packages=external',
  `--outfile=${join(root, 'lib', 'host.js')}`,
], { stdio: 'inherit' })

if (result.error !== undefined) throw result.error
process.exitCode = result.status ?? 1
