#!/usr/bin/env node
// Hardened FL Studio MCP Server (JSON-RPC 2.0 over stdio, zero external npm dependencies).
// Exposes offline .flp compilation, plugin scanning/cataloging, guarded headless rendering,
// university-grade MIR mastering analysis, A/B diffing, and optional Demucs 6-stem decomposition.

import fs from 'fs';
import path from 'path';
import readline from 'readline';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { buildStudioTemplate } from './lib/template-builder.mjs';
import { scanPluginCatalog, DEFAULT_CATALOG_PATH } from './lib/catalog-plugins.mjs';
import { renderFlp, checkRenderSafety } from './lib/render.mjs';
import { findFlRoot, findFlUserData } from './lib/fl.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CATALOG_PATH = process.env.FL_PLUGIN_CATALOG || DEFAULT_CATALOG_PATH;
const ANALYZE_PY = path.join(__dirname, 'python', 'analyze-audio.py');
const DECOMPOSE_PY = path.join(__dirname, 'python', 'decompose-track.py');
const LABEL_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const GENRES = ['trap', 'rnb', 'pop', 'house', 'streaming'];

function resolvePython() {
  if (process.env.FL_PYTHON_BIN && fs.existsSync(process.env.FL_PYTHON_BIN)) {
    return { bin: process.env.FL_PYTHON_BIN, prefix: [] };
  }
  if (process.platform === 'win32') return { bin: 'py', prefix: ['-3'] };
  return { bin: 'python3', prefix: [] };
}

function loadCatalog() {
  if (!fs.existsSync(CATALOG_PATH)) {
    return scanPluginCatalog({ outPath: CATALOG_PATH });
  }
  return JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8'));
}

function auditSpecLicenses(spec, allowTrial = false) {
  if (allowTrial) return [];
  const cat = loadCatalog();
  const blocked = [];
  const all = [...(cat.generators || []), ...(cat.effects || [])];
  const checkEntry = (entry, where) => {
    if (!entry || !entry.plugin) return;
    const fmt = (entry.format || '').toLowerCase();
    if (fmt === 'fruity') return;
    const hit = all.find(
      (p) => p.name.toLowerCase() === String(entry.plugin).toLowerCase()
        && (!fmt || p.format.toLowerCase() === fmt),
    );
    if (hit && hit.status && !['vst-ready', 'native-ready', 'fruity', 'native'].includes(hit.status)) {
      blocked.push({ where, plugin: entry.plugin, format: hit.format, status: hit.status });
    }
  };
  (spec.channels || []).forEach((c, i) => checkEntry(c, `channel[${i}]`));
  (spec.mixer || []).forEach((m) => (m.fx || []).forEach((f) => checkEntry(f, `insert[${m.insert}].slot[${f.slot}]`)));
  return blocked;
}

function runAnalyze(audioPath, { bpm = 120, genre = 'streaming', outPng = null, outJson = null } = {}) {
  if (!audioPath || !fs.existsSync(audioPath)) {
    throw new Error(`Audio file not found: ${audioPath}`);
  }
  const safeGenre = GENRES.includes(genre) ? genre : 'streaming';
  const safeBpm = Number(bpm);
  if (!Number.isFinite(safeBpm) || safeBpm < 20 || safeBpm > 300) {
    throw new Error(`Invalid BPM: ${bpm}`);
  }
  const base = audioPath.replace(/\.[^.]+$/, '');
  const pngPath = outPng || `${base}-diag.png`;
  const jsonPath = outJson || `${base}-diag.json`;
  const py = resolvePython();
  const r = spawnSync(
    py.bin,
    [...py.prefix, ANALYZE_PY, audioPath, pngPath, '--bpm', String(safeBpm), '--genre', safeGenre, '--json', jsonPath],
    { encoding: 'utf8', windowsHide: true, timeout: 90000 },
  );
  if (r.status !== 0) {
    throw new Error(`analyze-audio.py failed (${r.status}): ${(r.stderr || r.stdout || '').slice(0, 500)}`);
  }
  const metrics = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  return { pngPath, jsonPath, metrics };
}

export const TOOLS = [
  {
    name: 'fl_check_env',
    description: 'Inspect FL Studio installation paths, User Data folder, whether FL64.exe is currently open, and optional busy-guard status.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'fl_scan_plugins',
    description: 'Scan FL Studio installed and factory Plugin Database (.fst files) and refresh plugin-catalog.json.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'fl_catalog_plugins',
    description: 'Query plugin-catalog.json by kind (generator|effect), format (Fruity|VST3|CLAP), status, or name substring.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['generator', 'effect'] },
        format: { type: 'string' },
        status: { type: 'string' },
        query: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 40 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'fl_build_project',
    description: 'Compile a declarative JSON project spec (spec object or specPath) into an audited FL Studio .flp binary with channels, FLEX presets, mixer FX chains, bus routing, and automation clips.',
    inputSchema: {
      type: 'object',
      properties: {
        specPath: { type: 'string', description: 'Path to JSON spec file.' },
        spec: { type: 'object', description: 'Inline JSON spec object (alternative to specPath).' },
        outPath: { type: 'string', description: 'Destination .flp file path.' },
        allowTrial: { type: 'boolean', default: false },
      },
      required: ['outPath'],
      additionalProperties: false,
    },
  },
  {
    name: 'fl_render_wav',
    description: 'Render an .flp project headlessly via FL64.exe /R to WAV or MP3, strictly blocked if FL64.exe is already open.',
    inputSchema: {
      type: 'object',
      properties: {
        flpPath: { type: 'string' },
        outDir: { type: 'string' },
        format: { type: 'string', enum: ['wav', 'mp3'], default: 'wav' },
        limitSec: { type: 'integer', minimum: 15, maximum: 360, default: 120 },
      },
      required: ['flpPath', 'outDir'],
      additionalProperties: false,
    },
  },
  {
    name: 'fl_measure_master',
    description: 'Run MIR mastering analysis (ITU-R BS.1770-4 LUFS, 4x True Peak, Crest, Surrey phase correlation, Georgia Tech LRA, spectral centroid/roll-off, ANSI S3.5 vocal clarity gap, outro decay, and 5-panel diagnostic PNG).',
    inputSchema: {
      type: 'object',
      properties: {
        audioPath: { type: 'string' },
        bpm: { type: 'number', default: 120 },
        genre: { type: 'string', enum: GENRES, default: 'streaming' },
        outPng: { type: 'string' },
        outJson: { type: 'string' },
      },
      required: ['audioPath'],
      additionalProperties: false,
    },
  },
  {
    name: 'fl_ab_diff',
    description: 'Compare two rendered audio masters across LUFS, true peak, crest, stereo width, phase correlation, LRA, vocal clarity gap, and 7-band spectral balance.',
    inputSchema: {
      type: 'object',
      properties: {
        audioA: { type: 'string' },
        audioB: { type: 'string' },
        bpm: { type: 'number', default: 120 },
        genre: { type: 'string', enum: GENRES, default: 'streaming' },
      },
      required: ['audioA', 'audioB'],
      additionalProperties: false,
    },
  },
  {
    name: 'fl_decompose_track',
    description: 'Split a local audio file into 6 stems via Demucs (htdemucs_6s) and extract BPM, key, bass pitch contour, and drum onset blueprint JSON.',
    inputSchema: {
      type: 'object',
      properties: {
        source: { type: 'string', description: 'Local audio file path (WAV/MP3/FLAC).' },
        label: { type: 'string', description: 'Alphanumeric output folder label (letters, digits, _ or -).' },
        outRoot: { type: 'string', description: 'Optional base directory for output stems/blueprint.' },
      },
      required: ['source', 'label'],
      additionalProperties: false,
    },
  },
];

export async function callTool(name, args = {}) {
  if (name === 'fl_check_env') {
    const safety = checkRenderSafety();
    return {
      flRoot: findFlRoot(),
      flUserData: findFlUserData(),
      catalogExists: fs.existsSync(CATALOG_PATH),
      ...safety,
    };
  }
  if (name === 'fl_scan_plugins') {
    const res = scanPluginCatalog({ outPath: CATALOG_PATH });
    return { ok: true, catalogPath: CATALOG_PATH, counts: res.counts };
  }
  if (name === 'fl_catalog_plugins') {
    const cat = loadCatalog();
    let list = [];
    if (!args.kind || args.kind === 'generator') {
      list.push(...(cat.generators || []).map((p) => ({ kind: 'generator', ...p })));
    }
    if (!args.kind || args.kind === 'effect') {
      list.push(...(cat.effects || []).map((p) => ({ kind: 'effect', ...p })));
    }
    if (args.format) {
      const f = String(args.format).toLowerCase();
      list = list.filter((p) => String(p.format || '').toLowerCase() === f);
    }
    if (args.status) {
      const s = String(args.status).toLowerCase();
      list = list.filter((p) => String(p.status || '').toLowerCase() === s);
    }
    if (args.query) {
      const q = String(args.query).toLowerCase();
      list = list.filter((p) => String(p.name || '').toLowerCase().includes(q));
    }
    const limit = Math.max(1, Math.min(200, Number(args.limit) || 40));
    return { totalMatches: list.length, items: list.slice(0, limit) };
  }
  if (name === 'fl_build_project') {
    const spec = args.spec || (args.specPath ? JSON.parse(fs.readFileSync(args.specPath, 'utf8')) : null);
    if (!spec || typeof spec !== 'object') throw new Error('Provide either spec object or specPath');
    const blocked = auditSpecLicenses(spec, Boolean(args.allowTrial));
    if (blocked.length > 0) {
      return { ok: false, error: 'Blocked unlicensed/trial VST plugins (pass allowTrial: true to override)', blocked };
    }
    const built = buildStudioTemplate(spec, { catalogPath: CATALOG_PATH });
    fs.mkdirSync(path.dirname(path.resolve(args.outPath)), { recursive: true });
    fs.writeFileSync(args.outPath, built.buffer);
    const { buffer, ...audit } = built;
    return { ok: true, outPath: args.outPath, bytes: buffer.length, audit };
  }
  if (name === 'fl_render_wav') {
    if (!args.flpPath || !fs.existsSync(args.flpPath)) {
      throw new Error(`FLP file not found: ${args.flpPath}`);
    }
    const stem = path.basename(args.flpPath, '.flp');
    const limitSec = Math.max(15, Math.min(360, Number(args.limitSec) || 120));
    const format = args.format === 'mp3' ? 'mp3' : 'wav';
    const res = await renderFlp({ [stem]: fs.readFileSync(args.flpPath) }, args.outDir, { format, limitSec });
    const outFile = res.files[stem];
    return {
      ok: Boolean(outFile && fs.existsSync(outFile)),
      seconds: res.seconds,
      outFile,
      bytes: outFile && fs.existsSync(outFile) ? fs.statSync(outFile).size : 0,
    };
  }
  if (name === 'fl_measure_master') {
    return runAnalyze(args.audioPath, args);
  }
  if (name === 'fl_ab_diff') {
    const a = runAnalyze(args.audioA, { bpm: args.bpm, genre: args.genre });
    const b = runAnalyze(args.audioB, { bpm: args.bpm, genre: args.genre });
    const ma = a.metrics;
    const mb = b.metrics;
    const bandDelta = {};
    for (const k of Object.keys(ma.bands || {})) {
      bandDelta[k] = Number(((mb.bands[k] ?? 0) - (ma.bands[k] ?? 0)).toFixed(2));
    }
    return {
      audioA: args.audioA,
      audioB: args.audioB,
      delta_B_minus_A: {
        lufs: Number(((mb.lufs ?? 0) - (ma.lufs ?? 0)).toFixed(2)),
        true_peak_dbtp: Number(((mb.true_peak_dbtp ?? 0) - (ma.true_peak_dbtp ?? 0)).toFixed(2)),
        crest_db: Number(((mb.crest_db ?? 0) - (ma.crest_db ?? 0)).toFixed(2)),
        width: Number(((mb.width ?? 0) - (ma.width ?? 0)).toFixed(3)),
        phase_corr: Number(((mb.phase_corr ?? 0) - (ma.phase_corr ?? 0)).toFixed(3)),
        lra_lu: Number(((mb.lra_lu ?? 0) - (ma.lra_lu ?? 0)).toFixed(2)),
        sub_highmid_gap_db: Number(((mb.sub_highmid_gap_db ?? 0) - (ma.sub_highmid_gap_db ?? 0)).toFixed(2)),
        bands: bandDelta,
      },
      metricsA: ma,
      metricsB: mb,
    };
  }
  if (name === 'fl_decompose_track') {
    if (!LABEL_RE.test(String(args.label || ''))) {
      throw new Error('Invalid label: use 1-64 characters matching [a-zA-Z0-9_-]');
    }
    if (!args.source || !fs.existsSync(args.source)) {
      throw new Error(`Local source audio file not found: ${args.source}`);
    }
    const baseOut = args.outRoot ? path.resolve(args.outRoot) : path.join(__dirname, 'decompose');
    const py = resolvePython();
    const proc = spawnSync(
      py.bin,
      [...py.prefix, DECOMPOSE_PY, path.resolve(args.source), args.label, '--out-root', baseOut],
      { encoding: 'utf8', windowsHide: true, timeout: 300000 },
    );
    const bpPath = path.join(baseOut, args.label, `${args.label}-blueprint.json`);
    if (proc.status !== 0 || !fs.existsSync(bpPath)) {
      return {
        ok: false,
        exitCode: proc.status,
        stdout: (proc.stdout || '').slice(-1000),
        stderr: (proc.stderr || '').slice(-1000),
      };
    }
    return { ok: true, blueprintPath: bpPath, blueprint: JSON.parse(fs.readFileSync(bpPath, 'utf8')) };
  }
  throw new Error(`Unknown tool: ${name}`);
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req;
    try {
      req = JSON.parse(trimmed);
    } catch {
      return;
    }
    const { id, method, params } = req;
    if (method === 'notifications/initialized' || id === undefined) return;
    try {
      if (method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: params?.protocolVersion ?? '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'fl-studio-mcp', version: '1.0.0' },
          },
        });
      } else if (method === 'ping') {
        send({ jsonrpc: '2.0', id, result: {} });
      } else if (method === 'tools/list') {
        send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      } else if (method === 'tools/call') {
        const out = await callTool(params?.name, params?.arguments || {});
        send({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] },
        });
      } else {
        send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
      }
    } catch (err) {
      send({
        jsonrpc: '2.0',
        id,
        result: { isError: true, content: [{ type: 'text', text: String(err?.message || err) }] },
      });
    }
  });
}
