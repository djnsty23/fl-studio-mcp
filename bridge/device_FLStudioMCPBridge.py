# name=FLStudioMCPBridge
# url=https://github.com/djnsty23/fl-studio-mcp
# supportedDevices=FL_MCP_IN
#
# Live FL Studio MIDI Controller Bridge (JSON-over-SysEx RPC).
# Install into: <FL User Data>/FL Studio/Settings/Hardware/FLStudioMCPBridge/device_FLStudioMCPBridge.py
# Protocol:
#   Request  SysEx: F0 7D 41 47 <7-bit ASCII UTF-8 JSON payload> F7
#   Response SysEx: F0 7D 41 47 <7-bit ASCII UTF-8 JSON payload> F7 (chunked if > 1024 bytes)

import json
import device
import transport
import mixer
import channels
import patterns
import plugins
import arrangement
import general
import ui

SYSEX_HEADER = bytes([0xF0, 0x7D, 0x41, 0x47])  # Non-commercial manufacturer 0x7D + "AG"
MAX_CHUNK = 900


def _send_json(obj):
    raw = json.dumps(obj, separators=(',', ':'), ensure_ascii=True).encode('ascii')
    if len(raw) <= MAX_CHUNK:
        device.midiOutSysex(SYSEX_HEADER + raw + b'\xF7')
        return
    # Multi-part envelope for large param lists
    parts = [raw[i:i + MAX_CHUNK] for i in range(0, len(raw), MAX_CHUNK)]
    rid = obj.get('id')
    for idx, chunk in enumerate(parts):
        env = json.dumps({
            'id': rid,
            'part': idx + 1,
            'total': len(parts),
            'chunk': chunk.decode('ascii'),
        }, separators=(',', ':'), ensure_ascii=True).encode('ascii')
        device.midiOutSysex(SYSEX_HEADER + env + b'\xF7')


def _handle_command(cmd):
    op = cmd.get('op', '')
    args = cmd.get('args', {}) or {}

    if op == 'ping':
        return {
            'ok': True,
            'version': ui.getVersion(),
            'api': general.getVersion(),
            'title': ui.getProgTitle(),
        }

    if op == 'state':
        ch_count = channels.channelCount()
        ch_list = []
        for i in range(ch_count):
            ch_list.append({
                'index': i,
                'name': channels.getChannelName(i),
                'targetTrack': channels.getTargetFxTrack(i),
                'volume': round(channels.getChannelVolume(i), 4),
                'pan': round(channels.getChannelPan(i), 4),
                'muted': bool(channels.isChannelMuted(i)),
                'solo': bool(channels.isChannelSolo(i)),
            })
        active_mixer = []
        for t in range(min(32, mixer.trackCount())):
            name = mixer.getTrackName(t)
            slots = []
            for s in range(10):
                if plugins.isValid(t, s):
                    slots.append({'slot': s, 'name': plugins.getPluginName(t, s)})
            if t == 0 or slots or (name and not name.startswith('Insert ')):
                active_mixer.append({
                    'track': t,
                    'name': name,
                    'volume': round(mixer.getTrackVolume(t), 4),
                    'pan': round(mixer.getTrackPan(t), 4),
                    'muted': bool(mixer.isTrackMuted(t)),
                    'solo': bool(mixer.isTrackSolo(t)),
                    'fx': slots,
                })
        return {
            'ok': True,
            'playing': bool(transport.isPlaying()),
            'recording': bool(transport.isRecording()),
            'bpm': round(mixer.getCurrentTempo(1), 3),
            'pattern': patterns.patternNumber(),
            'channels': ch_list,
            'mixer': active_mixer,
        }

    if op == 'transport':
        action = args.get('action')
        if action == 'play':
            if not transport.isPlaying():
                transport.start()
        elif action == 'stop':
            transport.stop()
        elif action == 'record':
            transport.record()
        elif action == 'song_pos':
            transport.setSongPos(float(args.get('pos', 0.0)))
        return {'ok': True, 'playing': bool(transport.isPlaying())}

    if op == 'mixer.set':
        t = int(args['track'])
        if 'volume' in args:
            mixer.setTrackVolume(t, float(args['volume']))
        if 'pan' in args:
            mixer.setTrackPan(t, float(args['pan']))
        if 'mute' in args:
            if bool(mixer.isTrackMuted(t)) != bool(args['mute']):
                mixer.muteTrack(t)
        if 'solo' in args:
            if bool(mixer.isTrackSolo(t)) != bool(args['solo']):
                mixer.soloTrack(t)
        if 'name' in args:
            mixer.setTrackName(t, str(args['name']))
        if 'routeTo' in args:
            mixer.setRouteTo(t, int(args['routeTo']), 1 if args.get('routeEnabled', True) else 0)
        return {'ok': True, 'track': t, 'volume': round(mixer.getTrackVolume(t), 4), 'pan': round(mixer.getTrackPan(t), 4)}

    if op == 'mixer.peaks':
        t = int(args.get('track', 0))
        return {
            'ok': True,
            'track': t,
            'peakL': round(mixer.getTrackPeaks(t, 0), 4),
            'peakR': round(mixer.getTrackPeaks(t, 1), 4),
        }

    if op == 'channel.set':
        i = int(args['index'])
        if 'volume' in args:
            channels.setChannelVolume(i, float(args['volume']))
        if 'pan' in args:
            channels.setChannelPan(i, float(args['pan']))
        if 'pitch' in args:
            channels.setChannelPitch(i, float(args['pitch']))
        if 'name' in args:
            channels.setChannelName(i, str(args['name']))
        if 'targetTrack' in args:
            channels.setTargetFxTrack(i, int(args['targetTrack']))
        if 'gridBits' in args:
            for step, val in args['gridBits'].items():
                channels.setGridBit(i, int(step), 1 if val else 0)
        return {'ok': True, 'index': i, 'name': channels.getChannelName(i)}

    if op == 'plugin.params':
        idx = int(args['index'])
        slot = int(args.get('slot', -1))
        if not plugins.isValid(idx, slot):
            return {'ok': False, 'error': 'invalid plugin index/slot'}
        cnt = plugins.getParamCount(idx, slot)
        offset = int(args.get('offset', 0))
        limit = int(args.get('limit', 40))
        out = []
        for p in range(offset, min(cnt, offset + limit)):
            nm = plugins.getParamName(p, idx, slot)
            if nm:
                out.append({
                    'p': p,
                    'name': nm,
                    'val': round(plugins.getParamValue(p, idx, slot), 4),
                    'str': plugins.getParamValueString(p, idx, slot),
                })
        return {'ok': True, 'plugin': plugins.getPluginName(idx, slot), 'totalParams': cnt, 'params': out}

    if op == 'plugin.set_param':
        idx = int(args['index'])
        slot = int(args.get('slot', -1))
        p = int(args['param'])
        val = max(0.0, min(1.0, float(args['value'])))
        plugins.setParamValue(val, p, idx, slot)
        return {
            'ok': True,
            'plugin': plugins.getPluginName(idx, slot),
            'param': p,
            'name': plugins.getParamName(p, idx, slot),
            'val': round(plugins.getParamValue(p, idx, slot), 4),
            'str': plugins.getParamValueString(p, idx, slot),
        }

    if op == 'plugin.preset':
        idx = int(args['index'])
        slot = int(args.get('slot', -1))
        direction = args.get('dir', 'next')
        if direction == 'prev':
            plugins.prevPreset(idx, slot)
        else:
            plugins.nextPreset(idx, slot)
        return {'ok': True, 'plugin': plugins.getPluginName(idx, slot)}

    if op == 'undo':
        general.undo()
        return {'ok': True}

    return {'ok': False, 'error': 'unknown op: ' + str(op)}


def OnInit():
    print('AntigravityBridge initialized (FL Studio live control ready)')


def OnSysEx(event):
    data = bytes(event.sysex)
    if not data.startswith(SYSEX_HEADER) or not data.endswith(b'\xF7'):
        return
    event.handled = True
    payload = data[len(SYSEX_HEADER):-1].decode('ascii', errors='replace')
    rid = None
    try:
        cmd = json.loads(payload)
        rid = cmd.get('id')
        res = _handle_command(cmd)
        res['id'] = rid
    except Exception as exc:
        res = {'id': rid, 'ok': False, 'error': str(exc)}
    _send_json(res)
