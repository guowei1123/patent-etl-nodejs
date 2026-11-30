import { access } from 'node:fs/promises'
import path from 'node:path'
import { spawn, execFile } from 'node:child_process'
function execute(
  command: string,
  args: string[],
  options: { windowsHide: boolean; timeout: number },
) {
  return new Promise<{ stdout: string }>((resolve, reject) => {
    execFile(command, args, options, (error, stdout) => {
      if (error) reject(error)
      else resolve({ stdout })
    })
  })
}

// Compatibility for workers launched before cooperative cancellation was added.
// Validate the exact executable command and job UUID before stopping its tree.
export async function stopLegacyWorker(id: string, pid: number) {
  if (process.platform !== 'win32')
    throw new Error('该旧版任务需要在启动它的服务器上停止')
  if (!Number.isSafeInteger(pid) || pid <= 0 || !/^[a-f0-9-]{36}$/.test(id))
    throw new Error('任务进程信息无效，请刷新页面')
  const { stdout } = await execute(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new(); Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}' | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress`,
    ],
    { windowsHide: true, timeout: 10000 },
  )
  if (!stdout.trim()) return
  const target = JSON.parse(stdout)
  const command = String(target.CommandLine || '')
    .replaceAll('\\', '/')
    .toLowerCase()
  const worker = path
    .resolve('features/historical-import/worker.ts')
    .replaceAll('\\', '/')
    .toLowerCase()
  if (
    target.ProcessId !== pid ||
    !command.includes(worker) ||
    !command.split(/\s+/).some((arg) => arg.replaceAll('"', '') === id)
  )
    throw new Error('任务进程身份已变化，未停止其他进程，请刷新页面')
  await execute('taskkill', ['/PID', String(pid), '/T', '/F'], {
    windowsHide: true,
    timeout: 15000,
  })
}

export class JobCancelledError extends Error {
  constructor() {
    super('任务已取消，已入库数据保留。')
  }
}

export async function cancellationRequested(directory: string) {
  try {
    await access(path.join(directory, 'cancel.json'))
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

export async function checkCancellation(directory: string) {
  if (await cancellationRequested(directory)) throw new JobCancelledError()
}

// Only stop the preparation child owned by this worker, never a stored main PID.
export function stopPreparation(child: ReturnType<typeof spawn>) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32') {
    const stop = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    })
    stop.on('error', () => child.kill())
  } else child.kill('SIGTERM')
}
