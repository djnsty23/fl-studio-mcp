// Guarded headless FL Studio renderer (Windows FL64.exe /R + macOS OsxFL -R).
// Never touches an already-open interactive FL Studio session and serializes renders via a lockfile.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn, execFileSync, spawnSync } from 'child_process';
import { getFlPaths } from './fl.mjs';

const LOCK_PATH = path.join(os.tmpdir(), 'fl-studio-mcp-render.lock');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function isFlRunning() {
  if (process.platform === 'win32') {
    try {
      const out = execFileSync('tasklist', ['/NH', '/FI', 'IMAGENAME eq FL64.exe'], {
        windowsHide: true,
        encoding: 'utf8',
      });
      return /FL64\.exe/i.test(out);
    } catch {
      return false;
    }
  }
  if (process.platform === 'darwin') {
    const r = spawnSync('pgrep', ['-x', 'OsxFL'], { encoding: 'utf8' });
    return r.status === 0;
  }
  return false;
}

export function checkExternalBusyGuard() {
  const script = process.env.FL_PC_FREE_SCRIPT;
  if (!script) return { configured: false, free: true, details: 'No FL_PC_FREE_SCRIPT configured' };
  if (!fs.existsSync(script)) {
    return { configured: true, free: false, details: `FL_PC_FREE_SCRIPT not found: ${script}` };
  }
  const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000,
  });
  const text = (r.stdout || r.stderr || '').trim();
  const free = r.status === 0 && /FREE/i.test(text);
  return { configured: true, free, details: text };
}

export function checkRenderSafety() {
  const flRunning = isFlRunning();
  const busy = checkExternalBusyGuard();
  return {
    flRunning,
    pcFree: busy.free,
    safeToRender: !flRunning && busy.free,
    details: busy.details,
  };
}

async function acquireLock(waitSec = 120) {
  for (let t = 0; ; t += 1) {
    try {
      const pid = parseInt(fs.readFileSync(LOCK_PATH, 'utf8'), 10);
      if (Number.isFinite(pid)) process.kill(pid, 0);
    } catch (e) {
      if (e.code === 'ESRCH' || e.code === 'ENOENT') {
        try { fs.unlinkSync(LOCK_PATH); } catch {}
      }
    }
    try {
      fs.writeFileSync(LOCK_PATH, String(process.pid), { flag: 'wx' });
      return;
    } catch {
      if (t >= waitSec) throw new Error('Another FL Studio render is already running; try again shortly.');
      await sleep(1000);
    }
  }
}

/**
 * Render one or more .flp buffers headlessly via FL64.exe (Windows) or OsxFL (macOS).
 * @param {Record<string, Buffer>} filesMap - Map of basename (no .flp) to .flp Buffer
 * @param {string} outDir - Directory for temp in/ and out/ subdirectories
 * @param {{ format?: 'wav'|'mp3', limitSec?: number }} [opts]
 */
export async function renderFlp(filesMap, outDir, { format = 'wav', limitSec = 120 } = {}) {
  const ext = format === 'mp3' ? 'mp3' : 'wav';
  const safety = checkRenderSafety();
  if (!safety.safeToRender) {
    throw new Error(
      safety.flRunning
        ? 'FL Studio is currently open. Close it before running a headless render.'
        : `Render blocked by FL_PC_FREE_SCRIPT: ${safety.details}`,
    );
  }
  const { root, exe, platform } = getFlPaths();
  await acquireLock();
  try {
    if (isFlRunning()) {
      throw new Error('FL Studio opened while waiting for render lock.');
    }
    const inDir = path.resolve(outDir, 'in');
    const renderOut = path.resolve(outDir, 'out');
    for (const d of [inDir, renderOut]) {
      fs.mkdirSync(d, { recursive: true });
      for (const f of fs.readdirSync(d)) {
        if (/\.(flp|wav|mp3)$/i.test(f)) fs.unlinkSync(path.join(d, f));
      }
    }
    const names = Object.keys(filesMap);
    for (const n of names) {
      fs.writeFileSync(path.join(inDir, `${n}.flp`), filesMap[n]);
    }
    const t0 = Date.now();
    const isMac = platform === 'darwin';
    const proc = isMac
      ? spawn(
          'open',
          ['-W', '-g', '-a', root, '--args', '-R', `-E${ext}`, `-O${renderOut}`, `-F${inDir}`],
          { stdio: 'ignore' },
        )
      : spawn(
          exe,
          ['/R', `/E${ext}`, `/O"${renderOut}"`, `/F"${inDir}"`],
          { windowsHide: true, windowsVerbatimArguments: true, stdio: 'ignore' },
        );
    let ended = null;
    proc.on('exit', (code) => { ended ??= { code }; });
    proc.on('error', (error) => { ended = { error }; });

    const killTree = () => {
      try {
        if (isMac) {
          spawnSync('pkill', ['-9', '-x', 'OsxFL'], { stdio: 'ignore' });
          process.kill(proc.pid, 'SIGKILL');
        } else {
          execFileSync('taskkill', ['/F', '/T', '/PID', String(proc.pid)], { windowsHide: true, stdio: 'ignore' });
        }
      } catch {}
    };

    const deadline = t0 + limitSec * 1000;
    let lastCheck = t0;
    while (!ended && Date.now() < deadline) {
      await sleep(250);
      if (Date.now() - lastCheck > 8000) {
        lastCheck = Date.now();
        const guard = checkExternalBusyGuard();
        if (!guard.free && !ended) {
          killTree();
          throw new Error(`Render stopped early by FL_PC_FREE_SCRIPT: ${guard.details}`);
        }
      }
    }

    if (!ended) {
      killTree();
      throw new Error(`FL Studio did not finish rendering within ${limitSec}s`);
    }
    if (ended.error) throw ended.error;

    const files = {};
    const missing = [];
    for (const n of names) {
      const f = path.join(renderOut, `${n}.${ext}`);
      if (fs.existsSync(f) && fs.statSync(f).size > 1000) {
        files[n] = f.replace(/\\/g, '/');
      } else {
        missing.push(n);
      }
    }
    if (missing.length) {
      throw new Error(`FL Studio produced no output for: ${missing.join(', ')}`);
    }
    return { files, seconds: Number(((Date.now() - t0) / 1000).toFixed(2)) };
  } finally {
    try { fs.unlinkSync(LOCK_PATH); } catch {}
  }
}
