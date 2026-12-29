// Portable FL Studio installation and User Data locator.
// Override via environment variables FL_ROOT and FL_USER_DATA.
import fs from 'fs';
import os from 'os';
import path from 'path';

function norm(p) {
  return p.replace(/\\/g, '/').replace(/\/+$/, '');
}

const DEFAULT_ROOTS = [
  process.env.FL_ROOT,
  'C:/Program Files/Image-Line/FL Studio 2025',
  'C:/Program Files/Image-Line/FL Studio 2024',
  'C:/Program Files/Image-Line/FL Studio 21',
  'C:/Program Files/Image-Line/FL Studio 20',
  'C:/Program Files/Image-Line/FL Studio',
  'D:/Program Files/Image-Line/FL Studio 2025',
  'D:/Program Files/Image-Line/FL Studio 2024',
].filter(Boolean);

const DEFAULT_USER_DATA = [
  process.env.FL_USER_DATA,
  path.join(os.homedir(), 'Documents', 'Image-Line', 'FL Studio'),
].filter(Boolean);

export function findFlRoot() {
  for (const candidate of DEFAULT_ROOTS) {
    const c = norm(candidate);
    if (fs.existsSync(`${c}/FL64.exe`) && fs.existsSync(`${c}/Data/Templates`)) {
      return c;
    }
  }
  return null;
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
  const root = findFlRoot();
  if (!root) {
    throw new Error(
      'FL Studio installation not found. Set FL_ROOT to your FL Studio directory containing FL64.exe and Data/Templates.',
    );
  }
  return {
    root,
    exe: `${root}/FL64.exe`,
    data: `${root}/Data/`,
    userData: findFlUserData(),
  };
}
