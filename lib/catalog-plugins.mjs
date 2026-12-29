#!/usr/bin/env node
// Scans FL Studio's installed and factory Plugin Database (.fst files) into plugin-catalog.json.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { parse, text } from './flp.mjs';
import { getFlPaths } from './fl.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_CATALOG_PATH = path.resolve(__dirname, '..', 'plugin-catalog.json');

function walkFst(dir, list = []) {
  if (!dir || !fs.existsSync(dir)) return list;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFst(full, list);
    else if (ent.isFile() && ent.name.toLowerCase().endsWith('.fst')) list.push(full);
  }
  return list;
}

function loadLicenseOverrides(overridePath) {
  if (!overridePath || !fs.existsSync(overridePath)) {
    return { unlocked: new Set(), needsLicense: new Set() };
  }
  const raw = JSON.parse(fs.readFileSync(overridePath, 'utf8'));
  return {
    unlocked: new Set((raw.unlocked || []).map((s) => s.toLowerCase())),
    needsLicense: new Set((raw.needsLicense || []).map((s) => s.toLowerCase())),
  };
}

export function scanPluginCatalog({ outPath = DEFAULT_CATALOG_PATH, licenseConfigPath = null } = {}) {
  const { data, userData } = getFlPaths();
  const installedRoot = userData ? `${userData}/Presets/Plugin database/Installed` : null;
  const factoryRoot = `${data}Patches/Plugin database`;
  const overrides = loadLicenseOverrides(
    licenseConfigPath || path.resolve(__dirname, '..', 'plugin-licenses.json'),
  );

  const inspectInstalled = (filePath, kind) => {
    const rel = path.relative(path.join(installedRoot, kind), filePath).replace(/\\/g, '/');
    const format = rel.split('/')[0];
    if (format === 'New') return null;
    const name = path.basename(filePath, '.fst');
    try {
      const parsed = parse(fs.readFileSync(filePath));
      const ev201 = parsed.ev.find((e) => e.id === 201);
      const ev203 = parsed.ev.find((e) => e.id === 203);
      const ev212 = parsed.ev.find((e) => e.id === 212);
      const ev213 = parsed.ev.find((e) => e.id === 213);
      const lower = name.toLowerCase();
      const status = format === 'Fruity'
        ? 'native-ready'
        : overrides.unlocked.has(lower)
          ? 'vst-ready'
          : overrides.needsLicense.has(lower)
            ? 'needs-license'
            : 'untested-or-trial';
      return {
        name,
        displayName: ev203 ? text(ev203.d) : name,
        kind: kind.toLowerCase(),
        format,
        pluginName: ev201 ? text(ev201.d) : '',
        hasWrap: Boolean(ev212),
        stateBytes: ev213 ? ev213.d.length : 0,
        status,
        fst: filePath.replace(/\\/g, '/'),
      };
    } catch (err) {
      return {
        name,
        kind: kind.toLowerCase(),
        format,
        status: 'parse-error',
        error: err.message,
        fst: filePath.replace(/\\/g, '/'),
      };
    }
  };

  const collectKind = (kind) => {
    const byKey = new Map();
    if (installedRoot) {
      for (const f of walkFst(path.join(installedRoot, kind))) {
        const item = inspectInstalled(f, kind);
        if (!item) continue;
        byKey.set(`${item.format.toLowerCase()}::${item.name.toLowerCase()}`, item);
      }
    }
    for (const f of walkFst(path.join(factoryRoot, kind))) {
      const name = path.basename(f, '.fst');
      const rel = path.relative(path.join(factoryRoot, kind), f).replace(/\\/g, '/');
      const category = rel.split('/')[0];
      try {
        const parsed = parse(fs.readFileSync(f));
        const ev201 = parsed.ev.find((e) => e.id === 201);
        const ev203 = parsed.ev.find((e) => e.id === 203);
        const ev212 = parsed.ev.find((e) => e.id === 212);
        const ev213 = parsed.ev.find((e) => e.id === 213);
        const stateBytes = ev213 ? ev213.d.length : 0;
        const key = `fruity::${name.toLowerCase()}`;
        const existing = byKey.get(key);
        if (!existing || stateBytes > (existing.stateBytes || 0)) {
          byKey.set(key, {
            name,
            displayName: ev203 ? text(ev203.d) : name,
            kind: kind.toLowerCase(),
            format: 'Fruity',
            category,
            pluginName: ev201 ? text(ev201.d) : name,
            hasWrap: Boolean(ev212),
            stateBytes,
            status: 'native-ready',
            fst: f.replace(/\\/g, '/'),
          });
        }
      } catch {
        // skip non-standard presets
      }
    }
    return [...byKey.values()].sort(
      (a, b) => a.format.localeCompare(b.format) || a.name.localeCompare(b.name),
    );
  };

  const generators = collectKind('Generators');
  const effects = collectKind('Effects');
  const summary = {
    scannedAt: new Date().toISOString(),
    installedRoot,
    factoryRoot,
    counts: {
      generatorsTotal: generators.length,
      effectsTotal: effects.length,
      nativeGenerators: generators.filter((x) => x.status === 'native-ready').length,
      nativeEffects: effects.filter((x) => x.status === 'native-ready').length,
      vstReady: [...generators, ...effects].filter((x) => x.status === 'vst-ready').length,
      needsLicense: [...generators, ...effects].filter((x) => x.status === 'needs-license').length,
      parseErrors: [...generators, ...effects].filter((x) => x.status === 'parse-error').length,
    },
    generators,
    effects,
  };

  if (outPath) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(summary, null, 2) + '\n', 'utf8');
  }
  return summary;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const res = scanPluginCatalog();
  console.log(JSON.stringify(res.counts, null, 2));
}
