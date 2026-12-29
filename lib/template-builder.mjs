#!/usr/bin/env node
// Programmatic FL Studio 26.2.3 Template & Project Builder (v2).
// Compiles declarative JSON specs into full FL Studio .flp projects with:
//   - Arbitrary Channel Rack generators (.fst, FLEX pack/preset, WAV, or Automation Clip type=5)
//   - Dynamic Mixer Strip expansion (Master 0 + Inserts 1..N + Current utility strip 0xed40, N <= 62)
//   - Arbitrary Mixer FX Slots (Fruity, VST3, CLAP, or factory Plugin Preset .fst)
//     with exact wrapper coordinates (w0=insert, w4=slot, w16 &= ~1 closed window)
//     plus per-slot mute/bypass (225 id=0 w=31) and wet/dry mix (225 id=1 w=31)
//   - Full Mixer Bus Routing Matrix (event 235) and Send/Sidechain Gain (event 225 w=32)
//   - Optional Automation Clips (type=5 channel + event 234 curve + event 227 controller link + event 233 clip)
//   - Round-trip binary audit (zero wrapper collisions, zero unintended open windows, zero route cycles)
//
// Usage: node template-builder.mjs [spec.json] [out.flp]

import fs from 'fs';
import path from 'path';
import { parse, build, num, dat, str, text } from './flp.mjs';
import { getFlPaths } from './fl.mjs';
import { DEFAULT_CATALOG_PATH, scanPluginCatalog } from './catalog-plugins.mjs';

function getDataPaths() {
  const { data } = getFlPaths();
  return {
    DATA: data,
    BASE_TEMPLATE: `${data}Templates/Minimal/Delay and reverb/Delay and reverb.flp`,
    SFX_TEMPLATE: `${data}Templates/Utility/SFX transitions/SFX transitions.flp`,
    PRESET_ROOT: `${data}Patches/Plugin presets/`,
  };
}
const PPQ = 960;
const CLIP_BYTES = 80;
const PATBASE = 20480;
const ROW = { slotEnable: 0, slotMix: 1, db: 192, pan: 193, width: 194, low: 208, mid: 209, high: 210, echo: 17, room: 18 };
const UNITY = 12800;
const MAX_INSERTS = 62; // cd = ((448 + strip) << 6) | slot stays < 0x8000 for strip 0..63
const CURRENT_STRIP_CD = 0xed40; // ((448 + 501) << 6) — FL 24.2.99+ Current/Selected utility strip

const fstCache = new Map();
function readFlp(filePath) {
  if (!fstCache.has(filePath)) fstCache.set(filePath, parse(fs.readFileSync(filePath)));
  return fstCache.get(filePath);
}

let faderPoints = null;
function dbToFader(db) {
  if (db <= -60) return 0;
  if (!faderPoints) {
    const faderPath = new URL('./fader.json', import.meta.url);
    faderPoints = fs.existsSync(faderPath) ? JSON.parse(fs.readFileSync(faderPath, 'utf8')).points : null;
  }
  if (faderPoints) {
    if (db >= faderPoints.at(-1)[0]) return faderPoints.at(-1)[1];
    if (db <= faderPoints[0][0]) return faderPoints[0][1];
    const i = faderPoints.findIndex((p) => p[0] >= db);
    const [a, x] = faderPoints[i - 1], [b, y] = faderPoints[i];
    return Math.round(x + (y - x) * (db - a) / (b - a));
  }
  return Math.round(UNITY * Math.pow(10, db / 20));
}

function loadCatalog(catalogPath = DEFAULT_CATALOG_PATH) {
  if (!fs.existsSync(catalogPath)) {
    return scanPluginCatalog({ outPath: catalogPath });
  }
  return JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
}

function resolvePluginFst(spec, kind, catalog) {
  const { DATA, PRESET_ROOT } = getDataPaths();
  if (spec.preset) {
    const sub = spec.preset.startsWith('Effects/') || spec.preset.startsWith('Generators/')
      ? spec.preset
      : (kind === 'generator' ? 'Generators/' : 'Effects/') + spec.preset;
    const full = path.isAbsolute(spec.preset) ? spec.preset : PRESET_ROOT + sub;
    if (!fs.existsSync(full)) {
      throw new Error(`${kind} preset not found: ${full}`);
    }
    return full;
  }
  if (spec.fst) {
    const full = path.isAbsolute(spec.fst) ? spec.fst : DATA + spec.fst;
    if (!fs.existsSync(full)) throw new Error(`${kind} fst not found: ${full}`);
    return full;
  }
  if (spec.flex) return DATA + 'Patches/Plugin database/Generators/Synth classic/FLEX.fst';
  const list = kind === 'generator' ? catalog.generators : catalog.effects;
  const want = String(spec.plugin || '').toLowerCase();
  const preferredFormat = spec.format ? spec.format.toLowerCase() : null;
  const hit = list.find((p) => p.name.toLowerCase() === want && (!preferredFormat || p.format.toLowerCase() === preferredFormat))
    || list.find((p) => p.name.toLowerCase() === want);
  if (!hit) {
    throw new Error(`${kind} plugin "${spec.plugin}" not found in plugin-catalog.json`);
  }
  return hit.fst;
}

function extractPluginChunk(fstPath, flexSpec = null) {
  const p = readFlp(fstPath);
  const get = (id) => p.ev.find((e) => e.id === id)?.d;
  const nameRaw = get(201);
  const wrap = get(212);
  let state = get(213);
  const displayRaw = get(203);
  if (!nameRaw || !wrap) {
    throw new Error(`invalid .fst (missing 201/212): ${fstPath}`);
  }
  if (flexSpec && state) {
    const [pack, preset] = flexSpec;
    state = Buffer.from(state);
    state.fill(0, 16, 1040);
    state.write(pack, 16, 'latin1');
    state.fill(0, 1041, 2065);
    state.write(preset, 1041, 'latin1');
  }
  return {
    pluginName: text(nameRaw),
    displayName: displayRaw ? text(displayRaw) : path.basename(fstPath, '.fst'),
    wrap,
    state,
  };
}

function patchWrapper(wrapBuf, { insertIdx = null, slotIdx = null, open = false } = {}) {
  const b = Buffer.from(wrapBuf);
  if (insertIdx !== null && b.length >= 4) b.writeInt32LE(insertIdx, 0);
  if (slotIdx !== null && b.length >= 8) b.writeInt32LE(slotIdx, 4);
  if (b.length >= 18) {
    const flags = b.readUInt16LE(16);
    b.writeUInt16LE(open ? (flags | 1) : (flags & ~1), 16);
  }
  return b;
}

function buildChannelEvents(tplEvents, chanIdx, chSpec, catalog) {
  const out = [];
  const isWav = Boolean(chSpec.wav);
  const chunk = isWav ? null : extractPluginChunk(resolvePluginFst(chSpec, 'generator', catalog), chSpec.flex || null);
  for (const e of tplEvents) {
    if (e.id === 64) out.push(num(64, chanIdx));
    else if (e.id === 21) out.push(num(21, isWav ? 0 : 2));
    else if (e.id === 201) out.push(isWav ? e : str(201, chunk.pluginName));
    else if (e.id === 212) {
      const w = isWav ? e.d : chunk.wrap;
      out.push(dat(212, patchWrapper(w, { insertIdx: 0, slotIdx: 0, open: Boolean(chSpec.open) })));
    } else if (e.id === 203) out.push(str(203, chSpec.name));
    else if (e.id === 41) {
      out.push(num(41, isWav ? 0 : 1));
      if (!isWav && chunk.state) out.push(dat(213, chunk.state));
    } else if (e.id === 104) out.push(num(104, chSpec.insert));
    else if (e.id === 219) {
      const d = Buffer.from(e.d);
      d.writeUInt32LE(10000, 4);
      out.push(dat(219, d));
    } else {
      out.push(e);
    }
  }
  if (isWav) {
    const wPath = chSpec.wav.startsWith('Patches/')
      ? ('%FLStudioFactoryData%/Data/' + chSpec.wav).replace(/\//g, '\\')
      : chSpec.wav.replace(/\//g, '\\');
    out.push(str(196, wPath));
  }
  return out;
}

// Automation Clip event 234 format (verified on SFX transitions.flp and Drum & Bass.flp):
//   Header (21 bytes): [u32=1, u32=0, u32=0x400, u32=0x300, u8=0, u32=pointCount]
//   Points (24 bytes each): [f64 deltaBeats, f64 value(0..1), f32 tension(-1..1), u8 mode, u8=0, u8=0, u8=0]
//   Footer (112 bytes): copied verbatim from factory template with unique u32 id at +92
let autoTplCache = null;
function getAutoTemplate() {
  if (autoTplCache) return autoTplCache;
  const { SFX_TEMPLATE } = getDataPaths();
  const p = readFlp(SFX_TEMPLATE);
  const cStart = p.ev.findIndex((e) => e.id === 64 && e.v === 1);
  const cEnd = p.ev.findIndex((e, i) => i > cStart && e.id === 64 && e.v === 2);
  const chEvents = p.ev.slice(cStart, cEnd);
  const e234 = chEvents.find((e) => e.id === 234).d;
  const nPts = e234.readUInt32LE(17);
  const footer = Buffer.from(e234.subarray(21 + nPts * 24));
  autoTplCache = { chEvents, footer };
  return autoTplCache;
}

function buildAuto234(points, uniqueId) {
  const { footer } = getAutoTemplate();
  if (!Array.isArray(points) || points.length < 2) {
    throw new Error('automation clip requires at least 2 points');
  }
  const sorted = [...points].sort((a, b) => a.beat - b.beat);
  const buf = Buffer.alloc(21 + sorted.length * 24 + footer.length);
  buf.writeUInt32LE(1, 0);
  buf.writeUInt32LE(0, 4);
  buf.writeUInt32LE(0x0400, 8);
  buf.writeUInt32LE(0x0300, 12);
  buf[16] = 0;
  buf.writeUInt32LE(sorted.length, 17);
  let prevBeat = 0;
  sorted.forEach((pt, idx) => {
    const o = 21 + idx * 24;
    const delta = Math.max(0, pt.beat - prevBeat);
    prevBeat = pt.beat;
    buf.writeDoubleLE(delta, o);
    buf.writeDoubleLE(Math.max(0, Math.min(1, pt.val)), o + 8);
    buf.writeFloatLE(Math.max(-1, Math.min(1, pt.tension ?? 0)), o + 16);
    // Byte 23 (LE top byte of u32 at +20) holds curve mode: 0=single, 1=double, 2=hold
    const modeByte = pt.mode === 'hold' ? 2 : pt.mode === 'double' ? 1 : 0;
    buf.writeUInt32LE(0, o + 20);
    buf[o + 23] = modeByte;
  });
  const ft = Buffer.from(footer);
  ft.writeUInt32LE(uniqueId >>> 0, 92);
  ft.copy(buf, 21 + sorted.length * 24);
  return buf;
}

function buildAutoChannelEvents(chanIdx, autoSpec, uniqueId) {
  const { chEvents } = getAutoTemplate();
  const out = [];
  for (const e of chEvents) {
    if (e.id === 64) out.push(num(64, chanIdx));
    else if (e.id === 203) out.push(str(203, autoSpec.name || `Auto ${chanIdx}`));
    else if (e.id === 212) out.push(dat(212, patchWrapper(e.d, { insertIdx: 0, slotIdx: 0, open: false })));
    else if (e.id === 234) out.push(dat(234, buildAuto234(autoSpec.points, uniqueId)));
    else out.push(e);
  }
  return out;
}

// Event 227: 20-byte internal controller link (verified on SFX transitions.flp & Drum & Bass.flp)
function buildLink227(sourceChanIdx, linkSpec) {
  const b = Buffer.alloc(20);
  b.writeUInt16LE(0, 0);              // 0 = Automation Clip source
  b.writeUInt16LE(sourceChanIdx, 2);  // automation channel index
  b.writeUInt32LE(0, 4);
  const param = linkSpec.kind === 'channel_vol' ? 0x0000
    : linkSpec.kind === 'channel_pan' ? 0x0001
      : linkSpec.kind === 'channel_pitch' ? 0x0004
        : linkSpec.kind === 'mixer_vol' ? 0x80c0
          : linkSpec.kind === 'mixer_pan' ? 0x80c1
            : linkSpec.kind === 'fx_param' ? (0x8000 | (linkSpec.param & 0x7fff))
              : (linkSpec.rawParam ?? 0);
  const target = linkSpec.kind?.startsWith('channel_')
    ? (linkSpec.channel & 0xffff)
    : linkSpec.kind?.startsWith('mixer_')
      ? (0x7000 | ((linkSpec.insert & 0x3f) << 6))
      : linkSpec.kind === 'fx_param'
        ? (0x7000 | ((linkSpec.insert & 0x3f) << 6) | (linkSpec.slot & 0x0f))
        : (linkSpec.rawTarget ?? 0);
  b.writeUInt16LE(param, 8);
  b.writeUInt16LE(target, 10);
  b.writeUInt32LE(linkSpec.mode ?? 8, 12);
  b.writeInt32LE(linkSpec.formula ?? 469, 16);
  return b;
}

function buildFxSlotEvents(slotSpec, insertIdx, slotIdx, catalog) {
  const fstPath = resolvePluginFst(slotSpec, 'effect', catalog);
  const chunk = extractPluginChunk(fstPath);
  const evs = [
    str(201, chunk.pluginName),
    dat(212, patchWrapper(chunk.wrap, { insertIdx, slotIdx, open: Boolean(slotSpec.open) })),
    num(155, 0),
    num(128, 5656904),
    num(41, 0), // active wrapper flag; slot mute/bypass uses event 225 id=0 w=31
  ];
  if (chunk.state) evs.push(dat(213, chunk.state));
  return evs;
}

function buildNoteBuffer(notes) {
  const b = Buffer.alloc(24 * notes.length);
  const sorted = [...notes].sort((a, c) => a.t - c.t || a.i - c.i || a.k - c.k);
  sorted.forEach((n, j) => {
    const o = j * 24;
    b.writeUInt32LE(Math.round(n.t), o);
    b.writeUInt16LE(n.slide ? 0x4008 : 0x4000, o + 4);
    b.writeUInt16LE(n.i, o + 6);
    b.writeUInt32LE(Math.max(1, Math.round(n.l)), o + 8);
    b.writeUInt16LE(n.k, o + 12);
    b[o + 16] = Math.max(0, Math.min(240, 120 + Math.round((n.cents ?? 0) / 10)));
    b[o + 18] = Math.max(0, Math.min(127, Math.round(64 + (n.pan ?? 0) * 63)));
    b[o + 20] = 0x40;
    b[o + 21] = Math.max(1, Math.min(127, Math.round(n.v ?? 100)));
    b[o + 22] = 0x80;
    b[o + 23] = 0x80;
  });
  return b;
}

function buildClip(pos, item, len, trackIdx, { isAuto = false } = {}) {
  const b = Buffer.alloc(CLIP_BYTES);
  b.writeUInt32LE(Math.round(pos), 0);
  b.writeUInt16LE(PATBASE, 4);
  b.writeUInt16LE(isAuto ? item : (PATBASE + item), 6);
  b.writeUInt32LE(Math.round(len), 8);
  b.writeUInt16LE(499 - trackIdx, 12);
  b[16] = 0x78;
  b.writeUInt16LE(0x40, 18);
  b.writeUInt32LE(0x80806440, 20);
  b.writeInt32LE(isAuto ? -1 : -1, 24);
  b.writeInt32LE(isAuto ? -1 : -1, 28);
  b.writeUInt32LE(5000 + item, 32);
  b.writeDoubleLE(1, 64);
  return b;
}

function buildRouteBytes(targets, maxStripIdx) {
  if (!targets || !targets.length) return Buffer.alloc(0);
  const maxDst = Math.max(...targets);
  const len = Math.max(1, Math.min(maxStripIdx + 1, Math.max(maxDst + 1, 1)));
  const b = Buffer.alloc(len);
  for (const dst of targets) {
    if (dst < 0 || dst > maxStripIdx) {
      throw new Error(`route target ${dst} out of range (0..${maxStripIdx})`);
    }
    b[dst] = 1;
  }
  return b;
}

function make225Row(id, w, cd, v) {
  const r = Buffer.alloc(12);
  r.writeUInt32LE(0, 0);
  r[4] = id;
  r[5] = w;
  r.writeUInt16LE(cd, 6);
  r.writeInt32LE(Math.round(v), 8);
  return r;
}

const DEFAULT_STRIP_PARAMS = [
  [192, 12800], // volume 0 dB
  [193, 0],     // pan center
  [194, 0],     // stereo separation 0
  [208, 0],     // EQ low gain
  [209, 0],     // EQ mid gain
  [210, 0],     // EQ high gain
  [216, 5777],  // EQ low freq
  [217, 33145], // EQ mid freq
  [218, 55825], // EQ high freq
  [224, 17500], // EQ low Q
  [225, 17500], // EQ mid Q
  [226, 17500], // EQ high Q
];

function buildDefault225(insertCount, mixerByInsert, hasCustomRoutes) {
  const rows = [];
  // Master volume header row (observed at row 0 of every factory template)
  rows.push(make225Row(0, 0, 0x4000, 12800));
  const pushStrip = (cdBase, mCfg) => {
    for (let slot = 0; slot < 10; slot++) {
      const fxSpec = mCfg && Array.isArray(mCfg.fx) ? mCfg.fx.find((x) => x.slot === slot) : null;
      const enabled = fxSpec && fxSpec.bypass ? 0 : 1;
      const mix = fxSpec && fxSpec.mix != null ? Math.round(Math.max(0, Math.min(1, fxSpec.mix)) * 12800) : 12800;
      rows.push(make225Row(ROW.slotEnable, 31, cdBase | slot, enabled));
      rows.push(make225Row(ROW.slotMix, 31, cdBase | slot, mix));
    }
    for (const [paramId, defVal] of DEFAULT_STRIP_PARAMS) {
      let val = defVal;
      if (mCfg) {
        if (paramId === ROW.db && mCfg.db != null) val = dbToFader(mCfg.db);
        else if (paramId === ROW.pan && mCfg.pan != null) val = Math.round(Math.max(-1, Math.min(1, mCfg.pan)) * 6400);
        else if (paramId === ROW.width && mCfg.width != null) val = Math.round(Math.max(-1, Math.min(1, mCfg.width)) * -64);
        else if (paramId === ROW.low && mCfg.low != null) val = Math.round(mCfg.low * 100);
        else if (paramId === ROW.mid && mCfg.mid != null) val = Math.round(mCfg.mid * 100);
        else if (paramId === ROW.high && mCfg.high != null) val = Math.round(mCfg.high * 100);
      }
      rows.push(make225Row(paramId, 31, cdBase, val));
    }
  };

  for (let strip = 0; strip <= insertCount; strip++) {
    const mCfg = mixerByInsert.get(strip);
    const cdBase = (448 + strip) << 6;
    pushStrip(cdBase, mCfg);
    if (strip >= 1 && mCfg) {
      if (mCfg.sends && typeof mCfg.sends === 'object') {
        const sendTargets = Object.keys(mCfg.sends).map(Number).sort((a, b) => a - b);
        for (const dst of sendTargets) {
          const raw = mCfg.sends[String(dst)];
          const faderVal = raw === 'sidechain' || raw === 'sc' ? 0 : dbToFader(Number(raw));
          rows.push(make225Row(dst, 32, cdBase, faderVal));
        }
      } else if (!hasCustomRoutes) {
        // Legacy Delay & Reverb template defaults (strips 1..16 send to 17 & 18)
        if (strip <= 16) {
          rows.push(make225Row(ROW.echo, 32, cdBase, mCfg.echo != null ? dbToFader(mCfg.echo) : 0));
          rows.push(make225Row(ROW.room, 32, cdBase, mCfg.room != null ? dbToFader(mCfg.room) : 0));
        }
      }
    } else if (strip >= 1 && strip <= 16 && !hasCustomRoutes) {
      rows.push(make225Row(ROW.echo, 32, cdBase, 0));
      rows.push(make225Row(ROW.room, 32, cdBase, 0));
    }
  }
  // Current/Selected utility strip
  pushStrip(CURRENT_STRIP_CD, null);
  return Buffer.concat(rows);
}

function make236(flags) {
  const b = Buffer.alloc(12);
  b.writeUInt32LE(flags, 4);
  return dat(236, b);
}

function buildEmptyInsertEvents(routeBytes) {
  const evs = [make236(0x4c)];
  for (let s = 0; s < 10; s++) evs.push(num(98, s));
  evs.push(dat(235, routeBytes));
  evs.push(num(165, 3), num(166, 1), num(49, 0), num(154, 0xffffffff), num(147, 0xffffffff), num(42, 0));
  return evs;
}

function detectRouteCycles(mixerByInsert, insertCount) {
  const adj = new Map();
  for (let s = 1; s <= insertCount; s++) {
    const m = mixerByInsert.get(s);
    if (m && Array.isArray(m.routeTo)) adj.set(s, m.routeTo);
  }
  const state = new Map(); // 0=unvisited, 1=visiting, 2=done
  const dfs = (u, stack) => {
    state.set(u, 1);
    for (const v of adj.get(u) || []) {
      if (v === 0) continue;
      if (state.get(v) === 1) {
        throw new Error(`mixer routing cycle detected: ${[...stack, u, v].join(' -> ')}`);
      }
      if (!state.get(v)) dfs(v, [...stack, u]);
    }
    state.set(u, 2);
  };
  for (const s of adj.keys()) {
    if (!state.get(s)) dfs(s, []);
  }
}

function auditBuiltFlp(buf, expectedChannels, insertCount, allowOpen = false) {
  const p = parse(buf);
  if (p.head.channels !== expectedChannels) {
    throw new Error(`round-trip channel mismatch: expected ${expectedChannels}, got ${p.head.channels}`);
  }
  const c1 = p.ev.findIndex((e) => e.id === 99);
  const seenWrap = new Set();
  const openWindows = [];
  let ins = -1;
  let fxCount = 0;
  for (let i = c1; i < p.ev.length; i++) {
    const e = p.ev[i];
    if (e.id === 236) ins++;
    if (e.id === 201 && ins >= 0) {
      const wrap = p.ev[i + 1]?.id === 212 ? p.ev[i + 1].d : null;
      if (!wrap) throw new Error(`missing wrapper (212) after FX plugin on insert ${ins}`);
      const w0 = wrap.readInt32LE(0);
      const w4 = wrap.readInt32LE(4);
      const isOpen = Boolean(wrap.readUInt16LE(16) & 1);
      const key = `${w0}:${w4}`;
      if (seenWrap.has(key)) throw new Error(`duplicate FX wrapper coord (${key}) on insert ${ins}`);
      seenWrap.add(key);
      if (isOpen && !allowOpen) openWindows.push(`I${w0}:S${w4}:${text(e.d)}`);
      fxCount++;
    }
  }
  if (ins !== insertCount + 1) {
    throw new Error(`mixer strip count mismatch: expected ${insertCount + 2} (Master + ${insertCount} + Current), got ${ins + 1}`);
  }
  if (openWindows.length) {
    throw new Error(`unexpected open FX windows: ${openWindows.join(', ')}`);
  }
  return { totalEvents: p.ev.length, fxCount, mixerStrips: ins + 1 };
}

export function buildStudioTemplate(spec, { catalogPath } = {}) {
  const catalog = loadCatalog(catalogPath);
  const { BASE_TEMPLATE } = getDataPaths();
  const base = readFlp(BASE_TEMPLATE);
  const ev = base.ev;
  const c0 = ev.findIndex((e) => e.id === 64);
  const c1 = ev.findIndex((e) => e.id === 99);
  const chanTpl = ev.slice(c0, c1);

  const bpm = spec.bpm || 120;
  const beats = spec.beats || 4;
  const barTicks = PPQ * beats;
  const channels = spec.channels || [];
  const autos = spec.automation || [];
  const totalChannels = channels.length + autos.length;
  const mixerByInsert = new Map();
  let maxNamedInsert = 18;
  for (const m of spec.mixer || []) {
    mixerByInsert.set(m.insert, m);
    if (m.insert > maxNamedInsert) maxNamedInsert = m.insert;
  }
  const insertCount = spec.mixerCount ? Math.max(spec.mixerCount, maxNamedInsert) : maxNamedInsert;
  if (insertCount > MAX_INSERTS) {
    throw new Error(`mixerCount ${insertCount} exceeds safe 0x7000 encoding limit (${MAX_INSERTS})`);
  }
  const hasCustomRoutes = (spec.mixer || []).some((m) => Array.isArray(m.routeTo) || (m.sends && typeof m.sends === 'object'));
  if (hasCustomRoutes) detectRouteCycles(mixerByInsert, insertCount);

  // Build patterns & playlist clips
  const pats = [];
  const clips = [];
  for (const pSpec of spec.patterns || []) {
    const patId = pats.length + 1;
    const notes = (pSpec.notes || []).map((n) => ({
      i: n.channel,
      k: n.key,
      t: Math.round((n.beat || 0) * PPQ),
      l: Math.round((n.len || 1) * PPQ),
      v: n.vel ?? 100,
      pan: n.pan ?? 0,
      cents: n.cents ?? 0,
      slide: Boolean(n.slide),
    }));
    pats.push({ id: patId, name: pSpec.name || `Pattern ${patId}`, notes });
    const startBar = pSpec.bar ?? 0;
    const lenBars = pSpec.bars ?? 4;
    clips.push(buildClip(startBar * barTicks, patId, lenBars * barTicks, pSpec.playlistTrack ?? (patId - 1)));
  }

  // Build automation clips (appended after generator channels)
  const autoEvents = [];
  const linkEvents = [];
  autos.forEach((aSpec, aIdx) => {
    const chIdx = channels.length + aIdx;
    autoEvents.push(...buildAutoChannelEvents(chIdx, aSpec, 30000 + aIdx * 17));
    if (aSpec.link) {
      linkEvents.push(dat(227, buildLink227(chIdx, aSpec.link)));
    }
    const startBar = aSpec.bar ?? 0;
    const lenBars = aSpec.bars ?? 4;
    clips.push(buildClip(startBar * barTicks, chIdx, lenBars * barTicks, aSpec.playlistTrack ?? chIdx, { isAuto: true }));
  });

  const head = ev.slice(0, c0).map((e) => {
    if (e.id === 156) return num(156, Math.round(bpm * 1000));
    if (e.id === 9) return num(9, 1); // song mode
    if (e.id === 194) return str(194, spec.title || 'Antigravity Studio Template');
    return e;
  });

  const patEvents = pats.flatMap((p) => [num(65, p.id), dat(224, buildNoteBuffer(p.notes))]);
  const patNames = pats.flatMap((p) => [num(65, p.id), str(193, p.name)]);
  const chanEvents = channels.flatMap((ch, idx) => buildChannelEvents(chanTpl, idx, ch, catalog));

  // Separate base tail into: pre-mixer (99..before first 236), mixer strips (0..19), post-mixer (after 225)
  const rest = ev.slice(c1);
  const first236 = rest.findIndex((e) => e.id === 236);
  const idx225 = rest.findIndex((e) => e.id === 225);
  const preMixer = [];
  let playlistTrackIdx = -1;
  for (const e of rest.slice(0, first236)) {
    if (e.id === 233) {
      preMixer.push(dat(233, clips.length ? Buffer.concat(clips) : e.d));
    } else if (e.id === 103) {
      preMixer.push(num(103, insertCount + 2)); // total mixer strips: Master + 1..insertCount + Current
    } else if (e.id === 227) {
      // skip base link events if any
    } else {
      preMixer.push(e);
      if (e.id === 238) {
        playlistTrackIdx++;
        const ptName = (spec.playlistTracks && spec.playlistTracks[playlistTrackIdx]) || channels[playlistTrackIdx]?.name;
        if (ptName) preMixer.push(str(239, ptName));
      }
    }
  }
  if (linkEvents.length) preMixer.push(...linkEvents);

  // Build mixer strips cleanly: Master (0) + Inserts (1..insertCount) + Current (insertCount+1)
  const mixerEvents = [];
  const fxLoaded = [];
  const routesApplied = [];

  // Master strip (0): flags 0x0c (active master)
  mixerEvents.push(make236(0x0c));
  const masterCfg = mixerByInsert.get(0);
  for (let slot = 0; slot < 10; slot++) {
    const fxSpec = masterCfg && Array.isArray(masterCfg.fx) ? masterCfg.fx.find((x) => x.slot === slot) : null;
    if (fxSpec) {
      mixerEvents.push(...buildFxSlotEvents(fxSpec, 0, slot, catalog));
      fxLoaded.push({ insert: 0, slot, plugin: fxSpec.plugin || path.basename(fxSpec.preset || fxSpec.fst, '.fst'), bypass: Boolean(fxSpec.bypass) });
    }
    mixerEvents.push(num(98, slot));
  }
  mixerEvents.push(num(165, 3), num(166, 1), num(49, 0), num(154, 0xffffffff), num(147, 0), num(42, 0));

  // Inserts 1..insertCount: flags 0x4c (active insert) or 0x8c (right-docked send)
  for (let strip = 1; strip <= insertCount; strip++) {
    const mCfg = mixerByInsert.get(strip);
    if (mCfg && mCfg.name) mixerEvents.push(str(204, mCfg.name));
    mixerEvents.push(make236(mCfg?.dock === 2 ? 0x8c : 0x4c));
    for (let slot = 0; slot < 10; slot++) {
      const fxSpec = mCfg && Array.isArray(mCfg.fx) ? mCfg.fx.find((x) => x.slot === slot) : null;
      if (fxSpec) {
        mixerEvents.push(...buildFxSlotEvents(fxSpec, strip, slot, catalog));
        fxLoaded.push({ insert: strip, slot, plugin: fxSpec.plugin || path.basename(fxSpec.preset || fxSpec.fst, '.fst'), bypass: Boolean(fxSpec.bypass) });
      }
      mixerEvents.push(num(98, slot));
    }
    let routeTargets;
    if (mCfg && Array.isArray(mCfg.routeTo)) {
      routeTargets = mCfg.routeTo;
    } else if (!hasCustomRoutes) {
      // Legacy Delay and reverb.flp routing
      routeTargets = strip <= 16 ? [0, 17, 18] : [0];
    } else {
      routeTargets = [0];
    }
    if (routeTargets.length) {
      mixerEvents.push(dat(235, buildRouteBytes(routeTargets, insertCount)));
      if (mCfg && (Array.isArray(mCfg.routeTo) || mCfg.sends)) {
        routesApplied.push({ insert: strip, name: mCfg.name || null, routeTo: routeTargets, sends: mCfg.sends || null });
      }
    }
    mixerEvents.push(num(165, 3), num(166, 1), num(49, 0), num(154, 0xffffffff), num(147, 0xffffffff), num(42, mCfg?.dock || 0));
  }

  // Current/Selected utility strip: flags 0x0c
  mixerEvents.push(make236(0x0c));
  for (let slot = 0; slot < 10; slot++) mixerEvents.push(num(98, slot));
  mixerEvents.push(num(165, 3), num(166, 1), num(49, 0), num(154, 0xffffffff), num(147, 0xffffffff));

  // Synthesize event 225 table
  mixerEvents.push(dat(225, buildDefault225(insertCount, mixerByInsert, hasCustomRoutes)));

  // Keep post-225 tail
  const postMixer = rest.slice(idx225 + 1);

  const outBuf = build({
    head: { ...base.head, channels: totalChannels, ppq: PPQ },
    ev: [...head, ...patEvents, ...chanEvents, ...autoEvents, ...patNames, ...preMixer, ...mixerEvents, ...postMixer],
  });

  const audit = auditBuiltFlp(outBuf, totalChannels, insertCount, Boolean(spec.allowOpen));
  return {
    buffer: outBuf,
    channels: channels.length,
    automationClips: autos.length,
    patterns: pats.length,
    mixerInserts: insertCount,
    mixerStrips: audit.mixerStrips,
    fxLoaded,
    routesApplied,
    totalEvents: audit.totalEvents,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/i, '$1'))) {
  const specPath = process.argv[2];
  const outPath = process.argv[3];
  if (!specPath || !outPath) {
    console.error('Usage: node lib/template-builder.mjs <spec.json> <out.flp>');
    process.exit(1);
  }
  const spec = JSON.parse(fs.readFileSync(specPath, 'utf8'));
  const res = buildStudioTemplate(spec);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, res.buffer);
  console.log(JSON.stringify({
    outPath,
    bytes: res.buffer.length,
    channels: res.channels,
    automationClips: res.automationClips,
    patterns: res.patterns,
    mixerInserts: res.mixerInserts,
    mixerStrips: res.mixerStrips,
    fxCount: res.fxLoaded.length,
    routesCount: res.routesApplied.length,
    totalEvents: res.totalEvents,
  }, null, 2));
}
