import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export interface SeatbeltConfig {
  runDir: string;
  scratchDir?: string;
  customProfilePath?: string;
}

export function generateSeatbeltProfile(runDir: string): string {
  // Ensure scratch directory exists BEFORE resolving real paths to prevent ENOENT
  const scratchDir = path.join(runDir, '.state', 'scratch');
  fs.mkdirSync(scratchDir, { recursive: true });

  const realRunDir = fs.realpathSync(runDir);
  const realScratchDir = fs.realpathSync(scratchDir);
  const homeDir = os.homedir();
  const realHomeDir = fs.existsSync(homeDir) ? fs.realpathSync(homeDir) : homeDir;

  return `(version 1)
(allow default)

;; Block reading sensitive credential directories
(deny file-read*
  (subpath "${realHomeDir}/.ssh")
  (subpath "${realHomeDir}/.aws")
  (subpath "${realHomeDir}/.gnupg")
  (subpath "${realHomeDir}/.kube"))

;; Block writing to the user's home directory by default
(deny file-write*
  (subpath "${realHomeDir}"))

;; Allow writing to scratch workspace, pi runtime state (if needed), and system temp dirs
(allow file-write*
  (subpath "${realScratchDir}")
  (subpath "${realHomeDir}/.pi")
  (subpath "/tmp")
  (subpath "/private/tmp")
  (subpath "/private/var/folders")
  (literal "/dev/null")
  (literal "/dev/zero")
  (literal "/dev/tty"))
`;
}

export function writeSeatbeltProfile(runDir: string, targetPath?: string): string {
  const profilePath = targetPath ?? path.join(runDir, '.state', 'seatbelt.sb');
  const profileDir = path.dirname(profilePath);
  fs.mkdirSync(profileDir, { recursive: true });

  const profileContent = generateSeatbeltProfile(runDir);
  fs.writeFileSync(profilePath, profileContent, 'utf-8');
  return profilePath;
}

export interface SpawnCommand {
  command: string;
  args: string[];
}

export function buildPiCommand(args: string[], seatbeltPath?: string, useSandbox = true): SpawnCommand {
  if (process.platform === 'darwin' && useSandbox && seatbeltPath && fs.existsSync(seatbeltPath)) {
    return {
      command: '/usr/bin/sandbox-exec',
      args: ['-f', seatbeltPath, 'pi', ...args],
    };
  }

  return {
    command: 'pi',
    args,
  };
}
