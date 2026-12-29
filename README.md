# fl-studio-mcp

Programmatic **FL Studio Model Context Protocol (MCP) server** with zero external Node.js dependencies. Compile full FL Studio `.flp` projects (Channel Rack generators, FLEX packs, VST3/CLAP FX chains, mixer bus routing, sidechains, and automation clips), render headlessly with safety guards, run objective MIR mastering diagnostics, and bridge live FL Studio control over MIDI SysEx.

## Features

- **Zero-dependency Node.js MCP Server (`server.mjs`)**: Standard JSON-RPC 2.0 over stdio compatible with Claude Code, Antigravity, Cursor, and any MCP client.
- **Declarative `.flp` Binary Compiler (`lib/template-builder.mjs`)**:
  - Arbitrary Channel Rack generators (Fruity native, FLEX pack/preset injection, VST3/CLAP, Audio Clips, Automation Clips)
  - Mixer FX slots with exact `event 212` wrapper slot-coordinate patching and `id=98` slot-before-terminator ordering
  - Full Mixer Bus Routing Matrix (`event 235`) and per-route send/sidechain gain (`event 225 w=32`, `0` = sidechain-only)
  - Fractional BPM (`event 156 = Math.round(bpm * 1000)`) for exact zero-stretch stem lock
  - Automation Clips (`type=5`, `event 234` curves, `event 227` internal controller links, `event 233` playlist clips)
  - Automatic round-trip binary audit on every build (catches wrapper collisions, unintended open windows, and bus routing cycles)
- **Guarded Headless Renderer (`lib/render.mjs`)**:
  - Invokes `FL64.exe /R` with a temp lockfile so concurrent renders never collide
  - Refuses to start if interactive `FL64.exe` is already open
  - Optional external busy guard via `FL_PC_FREE_SCRIPT`
- **MIR Mastering Quality Gate (`python/analyze-audio.py`)**:
  - ITU-R BS.1770-4 Integrated LUFS, 4x oversampled True Peak (`dBTP`), Crest Factor, Sub-120 Hz Side Energy, Surrey Stereo Phase Correlation (`phase_corr`), Georgia Tech Loudness Range (`lra_lu`), Spectral Centroid/Roll-off, ANSI S3.5 Vocal Clarity Tilt (`sub_highmid_gap_db`), Natural Outro Decay (`outro_tail_db`), genre targets (`trap`, `rnb`, `pop`, `house`, `streaming`), and a 5-panel visual PNG diagnostic dashboard.
- **Live MIDI Controller Script Bridge (`bridge/device_FLStudioMCPBridge.py`)**: Optional FL Studio Hardware script for real-time JSON-over-SysEx state and parameter control.

## MCP Tools Exposed (8)

| Tool | Purpose |
| :--- | :--- |
| `fl_check_env` | Detects FL Studio install, User Data folder, open `FL64.exe`, and render safety |
| `fl_scan_plugins` | Scans FL Studio's installed + factory `.fst` Plugin Database into `plugin-catalog.json` |
| `fl_catalog_plugins` | Searches cataloged generators and effects by kind, format, status, or name |
| `fl_build_project` | Compiles a JSON spec into an audited `.flp` project with unlicensed VST blocking |
| `fl_render_wav` | Renders an `.flp` headlessly via `FL64.exe /R` to WAV or MP3 |
| `fl_measure_master` | Runs MIR mastering analysis and writes JSON metrics + 5-panel diagnostic PNG |
| `fl_ab_diff` | Computes numeric A/B mastering deltas between two audio renders |
| `fl_decompose_track` | Splits a local track into 6 Demucs stems + extracts BPM, key, bass, and drum blueprint |

## Requirements

- **Node.js 20+** (zero npm packages required for MCP server and `.flp` compiler)
- **FL Studio 24 / 25 / 26** on Windows (set `FL_ROOT` if installed outside standard `Program Files/Image-Line/...`)
- **Python 3.10+** (optional, for `fl_measure_master`, `fl_ab_diff`, and `fl_decompose_track`):
  ```bash
  pip install -r requirements.txt
  ```

## Quick Start

1. Clone the repository:
   ```bash
   git clone https://github.com/djnsty23/fl-studio-mcp.git
   cd fl-studio-mcp
   ```
2. Scan your local FL Studio plugin database:
   ```bash
   npm run scan
   ```
3. Run the automated verification test suite:
   ```bash
   npm test
   ```
4. Register in your MCP client config (`mcp_config.json`, `.mcp.json`, or Claude Desktop config):
   ```json
   {
     "mcpServers": {
       "fl-studio": {
         "command": "node",
         "args": ["/absolute/path/to/fl-studio-mcp/server.mjs"],
         "env": {
           "FL_ROOT": "C:/Program Files/Image-Line/FL Studio 2025"
         }
       }
     }
   }
   ```

## Environment Variables

| Variable | Description |
| :--- | :--- |
| `FL_ROOT` | Path to FL Studio directory containing `FL64.exe` and `Data/Templates` |
| `FL_USER_DATA` | Path to FL Studio User Data directory containing `Presets/Plugin database` |
| `FL_PLUGIN_CATALOG` | Custom path for `plugin-catalog.json` |
| `FL_PYTHON_BIN` | Custom Python interpreter path (e.g., CUDA venv for Demucs) |
| `FL_PC_FREE_SCRIPT` | Optional PowerShell busy-check script that outputs `FREE` when rendering is safe |

## License

MIT License — see [LICENSE](LICENSE).
