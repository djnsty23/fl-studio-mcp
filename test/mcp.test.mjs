import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { parse, build, num, str, text } from '../lib/flp.mjs';
import { TOOLS, callTool } from '../server.mjs';
import { findFlRoot } from '../lib/fl.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

test('flp.mjs binary round-trip preserves header and events', () => {
  const sample = {
    head: { format: 0, channels: 1, ppq: 960 },
    ev: [
      str(199, '26.2.3'),
      num(156, 122500),
      num(64, 0),
      str(203, 'Test Channel'),
    ],
  };
  const buf = build(sample);
  const parsed = parse(buf);
  assert.equal(parsed.head.ppq, 960);
  assert.equal(parsed.ev.length, 4);
  assert.equal(parsed.ev.find((e) => e.id === 156).v, 122500);
  assert.equal(text(parsed.ev.find((e) => e.id === 203).d), 'Test Channel');
});

test('MCP stdio server responds cleanly to initialize and tools/list', () => {
  const payload = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }),
  ].join('\n') + '\n';

  const r = spawnSync(process.execPath, [path.join(REPO_ROOT, 'server.mjs')], {
    input: payload,
    encoding: 'utf8',
    timeout: 10000,
    windowsHide: true,
  });
  assert.equal(r.status, 0, r.stderr);
  const msgs = r.stdout.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(msgs.length, 3);
  assert.equal(msgs[0].result.serverInfo.name, 'fl-studio-mcp');
  assert.equal(msgs[1].result.tools.length, TOOLS.length);
  assert.deepEqual(msgs[2].result, {});
});

test('fl_decompose_track rejects path traversal labels', async () => {
  await assert.rejects(
    () => callTool('fl_decompose_track', { source: 'dummy.wav', label: '../escape' }),
    /Invalid label/,
  );
  await assert.rejects(
    () => callTool('fl_decompose_track', { source: 'dummy.wav', label: 'a/b' }),
    /Invalid label/,
  );
});

test('fl_check_env returns structured environment status', async () => {
  const env = await callTool('fl_check_env');
  assert.equal(typeof env.flRunning, 'boolean');
  assert.equal(typeof env.safeToRender, 'boolean');
  assert.equal(typeof env.catalogExists, 'boolean');
});

test('fl_build_project compiles examples/studio-template.json when FL Studio is installed', async (t) => {
  if (!findFlRoot()) {
    t.skip('FL Studio not installed on this host');
    return;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fl-mcp-test-'));
  const outFlp = path.join(tmpDir, 'starter.flp');
  try {
    const res = await callTool('fl_build_project', {
      specPath: path.join(REPO_ROOT, 'examples', 'studio-template.json'),
      outPath: outFlp,
    });
    assert.equal(res.ok, true);
    assert.ok(res.bytes > 10000);
    assert.equal(res.audit.channels, 3);
    assert.ok(res.audit.fxLoaded.length >= 6);
    assert.ok(fs.existsSync(outFlp));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('fl_measure_master analyzes a synthetic stereo WAV end-to-end', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fl-mcp-mir-'));
  const wavPath = path.join(tmpDir, 'test-master.wav');
  const pngPath = path.join(tmpDir, 'test-master.png');
  const jsonPath = path.join(tmpDir, 'test-master.json');
  try {
    // Write a clean 3-second 16-bit stereo PCM WAV with gentle decay in last second
    const sr = 44100;
    const n = sr * 3;
    const dataBytes = n * 2 * 2;
    const buf = Buffer.alloc(44 + dataBytes);
    buf.write('RIFF', 0, 'latin1');
    buf.writeUInt32LE(36 + dataBytes, 4);
    buf.write('WAVEfmt ', 8, 'latin1');
    buf.writeUInt32LE(16, 16);
    buf.writeUInt16LE(1, 20);
    buf.writeUInt16LE(2, 22);
    buf.writeUInt32LE(sr, 24);
    buf.writeUInt32LE(sr * 4, 28);
    buf.writeUInt16LE(4, 32);
    buf.writeUInt16LE(16, 34);
    buf.write('data', 36, 'latin1');
    buf.writeUInt32LE(dataBytes, 40);
    for (let i = 0; i < n; i += 1) {
      const t = i / sr;
      const env = t < 2.0 ? 0.35 : 0.35 * Math.exp(-(t - 2.0) * 8);
      const s = env * (0.6 * Math.sin(2 * Math.PI * 110 * t) + 0.4 * Math.sin(2 * Math.PI * 2200 * t));
      const iv = Math.max(-32767, Math.min(32767, Math.round(s * 32767)));
      buf.writeInt16LE(iv, 44 + i * 4);
      buf.writeInt16LE(iv, 44 + i * 4 + 2);
    }
    fs.writeFileSync(wavPath, buf);

    const res = await callTool('fl_measure_master', {
      audioPath: wavPath,
      bpm: 120,
      genre: 'streaming',
      outPng: pngPath,
      outJson: jsonPath,
    });
    assert.ok(fs.existsSync(pngPath));
    assert.ok(fs.existsSync(jsonPath));
    assert.equal(typeof res.metrics.lufs, 'number');
    assert.equal(typeof res.metrics.true_peak_dbtp, 'number');
    assert.equal(typeof res.metrics.phase_corr, 'number');
    assert.equal(typeof res.metrics.lra_lu, 'number');
    assert.equal(typeof res.metrics.sub_highmid_gap_db, 'number');
    assert.equal(typeof res.metrics.outro_tail_db, 'number');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
