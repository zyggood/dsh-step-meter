/**
 * Run a script through the Desktop DSH runtime, so ASAR-hosted packages resolve.
 *
 * Usage (from PowerShell):
 *   $env:DSH_NODE_EXECUTABLE   the running Electron executable
 *   node scripts/run-in-dsh.mjs <script.mjs> [args...]
 *
 * The runner re-executes itself under `ELECTRON_RUN_AS_NODE=1` with the
 * Desktop runtime and passes stdin/stdout/stderr straight through.
 */
import { spawn } from 'node:child_process'
import process from 'node:process'

const [target, ...rest] = process.argv.slice(2)
if (target === undefined) {
  console.error('usage: node scripts/run-in-dsh.mjs <script.mjs> [args...]')
  process.exit(2)
}

const child = spawn(process.env.DSH_NODE_EXECUTABLE, [target, ...rest], {
  stdio: 'inherit',
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
})
child.on('exit', (code, signal) => {
  if (signal !== null) process.kill(process.pid, signal)
  else process.exit(code ?? 1)
})
