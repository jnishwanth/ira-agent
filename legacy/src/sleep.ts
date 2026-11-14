import { spawn, type ChildProcess } from 'node:child_process';

export class SleepManager {
  private caffeinateProcess: ChildProcess | null = null;

  start(preventSleep = true): boolean {
    if (!preventSleep) {
      return false;
    }

    if (process.platform !== 'darwin') {
      return false;
    }

    if (this.caffeinateProcess && !this.caffeinateProcess.killed) {
      return true;
    }

    try {
      this.caffeinateProcess = spawn('/usr/bin/caffeinate', ['-i', '-s', '-w', String(process.pid)], {
        stdio: 'ignore',
        detached: true,
      });

      this.caffeinateProcess.unref();
      return true;
    } catch {
      this.caffeinateProcess = null;
      return false;
    }
  }

  stop(): void {
    if (this.caffeinateProcess && !this.caffeinateProcess.killed) {
      try {
        this.caffeinateProcess.kill('SIGTERM');
      } catch {
        // Process might have already exited
      }
      this.caffeinateProcess = null;
    }
  }

  isActive(): boolean {
    return this.caffeinateProcess !== null && !this.caffeinateProcess.killed;
  }
}

export const sleepManager = new SleepManager();

export function startSleepLock(preventSleep = true): () => void {
  sleepManager.start(preventSleep);
  return () => {
    sleepManager.stop();
  };
}
