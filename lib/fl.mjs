// Portable FL Studio installation and User Data locator (Windows + macOS).
// Override via environment variables FL_ROOT and FL_USER_DATA.
import fs from 'fs';
import os from 'os';
import path from 'path';

function norm(p) {
  return p.replace(/\\/g, '/').replace(/\/+$/, '');
}

const WINDOWS_ROOTS = [
  process.env.FL_ROOT,
  'C:/Program Files/Image-Line/FL Studio 2026',
  'C:/Program Files/Image-Line/FL Studio 2025',
  'C:/Program Files/Image-Line/FL Studio 2024',
  'C:/Program Files/Image-Line/FL Studio 21',
  'C:/Program Files/Image-Line/FL Studio 20',
  'C:/Program Files/Image-Line/FL Studio',
  'D:/Program Files/Image-Line/FL Studio 2026',
  'D:/Program Files/Image-Line/FL Studio 2025',
  'D:/Program Files/Image-Line/FL Studio 2024',
  'F:/FL Studio',
].filter(Boolean);

const MACOS_ROOTS = [
  process.env.FL_ROOT,
  '/Applications/FL Studio 2026.app',
  '/Applications/FL Studio 2025.app',
  '/Applications/FL Studio 2024.app',
  '/Applications/FL Studio 21.app',
  '/Applications/FL Studio 20.app',
  '/Applications/FL Studio.app',
].filter(Boolean);

const DEFAULT_USER_DATA = [
  process.env.FL_USER_DATA,
  path.join(os.homedir(), 'Documents', 'Image-Line', 'FL Studio'),
].filter(Boolean);

function inspectCandidate(candidate) {
  const c = norm(candidate);
  // Windows install layout: <root>/FL64.exe + <root>/Data/Templates
  if (fs.existsSync(`${c}/FL64.exe`) && fs.existsSync(`${c}/Data/Templates`)) {
    return {
      platform: 'win32',
      root: c,
      exe: `${c}/FL64.exe`,
      data: `${c}/Data/`,
    };
  }
  // macOS .app bundle layout: <app>/Contents/MacOS/OsxFL + <app>/Contents/Resources/FL/Data/Templates
  if (
    fs.existsSync(`${c}/Contents/MacOS/OsxFL`) &&
    fs.existsSync(`${c}/Contents/Resources/FL/Data/Templates`)
  ) {
    return {
      platform: 'darwin',
      root: c,
      exe: `${c}/Contents/MacOS/OsxFL`,
      data: `${c}/Contents/Resources/FL/Data/`,
    };
  }
  return null;
}

export function findFlInstall() {
  const candidates = process.platform === 'darwin' ? MACOS_ROOTS : WINDOWS_ROOTS;
  for (const candidate of candidates) {
    const found = inspectCandidate(candidate);
    if (found) return found;
  }
  return null;
}

export function findFlRoot() {
  return findFlInstall()?.root ?? null;
}

export function findFlUserData() {
  for (const candidate of DEFAULT_USER_DATA) {
    const c = norm(candidate);
    if (fs.existsSync(`${c}/Presets/Plugin database`)) {
      return c;
    }
  }
  return null;
}

export function getFlPaths() {
  const found = findFlInstall();
  if (!found) {
    throw new Error(
      process.platform === 'darwin'
        ? 'FL Studio installation not found. Set FL_ROOT to your FL Studio .app bundle containing Contents/MacOS/OsxFL.'
        : 'FL Studio installation not found. Set FL_ROOT to your FL Studio directory containing FL64.exe and Data/Templates.',
    );
  }
  return {
    root: found.root,
    exe: found.exe,
    data: found.data,
    platform: found.platform,
    userData: findFlUserData(),
  };
}
