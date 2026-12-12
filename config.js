/*
config.js
Copyright (C) 2024 Christophe Van den Abbeele
Copyright (C) 2025-2026 GitSoks (Display Scenes modifications)

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU General Public License for more details.

You should have received a copy of the GNU General Public License
along with this program.  If not, see <http://www.gnu.org/licenses/>.
*/

import GLib from 'gi://GLib';

export const ConfigIndex = Object.freeze({
    NAME: 0,
    HASH: 1,
    LOGICAL_MONITORS: 2,
    PROPERTIES: 3,
    PHYSICAL_DISPLAYS: 4,
});

function unpackVariant(v) {
    if (v != null && typeof v.unpack === 'function') {
        return v.unpack();
    }
    return v;
}

function compareStrings(a, b) {
    if (a < b) return -1;
    if (a > b) return 1;
    return 0;
}

/**
 * Structurally compare two configs, ignoring dynamic properties like color-mode
 * and ignoring physical displays that are not part of an active logical monitor
 * (e.g. a TV that is powered off and thus absent from the current Mutter state).
 */
export function configsMatch(savedConfig, currentConfig) {
    if (!savedConfig || !currentConfig) return false;

    const lmS = savedConfig[ConfigIndex.LOGICAL_MONITORS] || [];
    const lmC = currentConfig[ConfigIndex.LOGICAL_MONITORS] || [];
    if (lmS.length !== lmC.length) return false;

    const sortLM = (lms) => [...lms].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const slmS = sortLM(lmS);
    const slmC = sortLM(lmC);

    for (let i = 0; i < slmS.length; i++) {
        const ls = slmS[i];
        const lc = slmC[i];
        // x, y, transform, primary
        if (ls[0] !== lc[0] || ls[1] !== lc[1] || ls[3] !== lc[3] || ls[4] !== lc[4]) {
            return false;
        }
        // scale (floating point — allow tiny rounding error)
        if (Math.abs(ls[2] - lc[2]) > 0.01) return false;

        // monitors within the logical monitor: compare connector + mode_id only
        const sortM = (ms) => [...ms].sort((a, b) => compareStrings(a[0], b[0]));
        const ms = sortM(ls[5] || []);
        const mc = sortM(lc[5] || []);
        if (ms.length !== mc.length) return false;
        for (let j = 0; j < ms.length; j++) {
            if (ms[j][0] !== mc[j][0] || ms[j][1] !== mc[j][1]) {
                return false;
            }
        }
    }

    // Compare layout-mode global property (unwrap GVariant if needed)
    const propsS = savedConfig[ConfigIndex.PROPERTIES] || {};
    const propsC = currentConfig[ConfigIndex.PROPERTIES] || {};
    const layoutS = unpackVariant(propsS['layout-mode']) ?? null;
    const layoutC = unpackVariant(propsC['layout-mode']) ?? null;
    if (layoutS !== layoutC) return false;

    // Compare active physical display identities only — ignore disconnected/off displays
    const activeConns = new Set(slmS.flatMap(lm => (lm[5] || []).map(m => m[0])));
    const sortPD = (pd) => [...pd]
        .filter(d => activeConns.has(d[0]))
        .sort((a, b) => compareStrings(a[0], b[0]));
    const pdS = sortPD(savedConfig[ConfigIndex.PHYSICAL_DISPLAYS] || []);
    const pdC = sortPD(currentConfig[ConfigIndex.PHYSICAL_DISPLAYS] || []);
    if (pdS.length !== pdC.length) return false;
    for (let i = 0; i < pdS.length; i++) {
        for (let j = 0; j < 4; j++) {
            if (pdS[i][j] !== pdC[i][j]) return false;
        }
    }

    return true;
}

/**
 * Normalize a{sv} dictionaries so all values are GLib.Variant instances.
 */
export function normalizeVariantProps(props) {
    const out = {};
    if (!props || typeof props !== 'object') return out;
    for (const [k, v] of Object.entries(props)) {
        if (v instanceof GLib.Variant) {
            out[k] = v;
        } else if (k === 'underscanning') {
            out[k] = GLib.Variant.new_boolean(!!v);
        } else if (k === 'layout-mode' || k === 'color-mode') {
            out[k] = GLib.Variant.new_uint32(Number(v) || 0);
        } else if (typeof v === 'boolean') {
            out[k] = GLib.Variant.new_boolean(v);
        } else if (typeof v === 'number') {
            out[k] = Number.isInteger(v) ? GLib.Variant.new_int32(v) : GLib.Variant.new_double(v);
        } else if (typeof v === 'string') {
            out[k] = GLib.Variant.new_string(v);
        }
    }
    return out;
}

export function updateConfigHash(config) {
    const activeConnectors = new Set(
        (config[ConfigIndex.LOGICAL_MONITORS] || [])
            .flatMap(lm => (lm[5] || []).map(m => m[0]))
    );
    const activePhysicalDisplays = (config[ConfigIndex.PHYSICAL_DISPLAYS] || [])
        .filter(d => activeConnectors.has(d[0]));

    const normalizedLMs = (config[ConfigIndex.LOGICAL_MONITORS] || []).map(lm => [
        lm[0],
        lm[1],
        lm[2],
        lm[3],
        lm[4],
        (lm[5] || []).map(m => [m[0], m[1], normalizeVariantProps(m[2])]),
    ]);

    const tempVariant = new GLib.Variant('(a(iiduba(ssa{sv}))a{sv}a(ssss))', [
        normalizedLMs,
        normalizeVariantProps(config[ConfigIndex.PROPERTIES]),
        activePhysicalDisplays,
    ]);
    config[ConfigIndex.HASH] = (new GLib.String(tempVariant.print(false))).hash();
}

/**
 * Return the list of active connectors required by a saved config.
 */
export function getActiveConnectors(config) {
    if (!config) return [];
    const lms = config[ConfigIndex.LOGICAL_MONITORS] || [];
    const conns = [];
    for (const lm of lms) {
        for (const m of (lm[5] || [])) {
            if (m[0] && !conns.includes(m[0])) {
                conns.push(m[0]);
            }
        }
    }
    return conns;
}

/**
 * Check if all active monitors in `config` are currently connected in Mutter.
 */
export function getMissingConnectors(config, connectedConnectorsSet) {
    if (!connectedConnectorsSet) return [];
    return getActiveConnectors(config).filter(c => !connectedConnectorsSet.has(c));
}

/**
 * Build a concise, human-readable summary of a display configuration.
 * Example: "DP-2 3840×2160@120Hz (125%) · DP-4 2560×1440@60Hz"
 */
export function getConfigSummary(config, compact = false) {
    if (!config) return '';
    const lms = config[ConfigIndex.LOGICAL_MONITORS] || [];
    if (lms.length === 0) return 'No active displays';

    // Sort primary monitor first, then left-to-right
    const sortedLMs = [...lms].sort((a, b) => {
        if (a[4] !== b[4]) return a[4] ? -1 : 1;
        return a[0] - b[0] || a[1] - b[1];
    });

    const parts = [];
    for (const lm of sortedLMs) {
        const scale = lm[2] || 1.0;
        const monitors = lm[5] || [];
        for (const m of monitors) {
            const connector = m[0] || '?';
            const modeId = m[1] || '';
            const props = m[2] || {};
            const match = modeId.match(/^(\d+)x(\d+)@([\d.]+)/);

            let modeLabel = modeId;
            if (match) {
                const w = parseInt(match[1], 10);
                const h = parseInt(match[2], 10);
                const hz = Math.round(parseFloat(match[3]));
                if (compact) {
                    modeLabel = `${w}×${h}@${hz}`;
                } else {
                    modeLabel = `${w}×${h}@${hz}Hz`;
                }
            }

            const extras = [];
            if (!compact && Math.abs(scale - 1.0) > 0.01) {
                extras.push(`${Math.round(scale * 100)}%`);
            }
            const colorMode = unpackVariant(props['color-mode']);
            if (colorMode === 2) {
                extras.push('HDR');
            }

            let entry = `${connector} ${modeLabel}`;
            if (extras.length > 0) {
                entry += ` (${extras.join(', ')})`;
            }
            parts.push(entry);
        }
    }

    return parts.join(' · ');
}

/**
 * Parse configs-extra JSON safely.
 */
export function parseExtraConfigs(settings) {
    try {
        const raw = settings.get_string('configs-extra') || '{}';
        const parsed = JSON.parse(raw);
        return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
    } catch (_) {
        return {};
    }
}

/**
 * Clean up orphaned configs-extra entries that don't match any existing config,
 * freeing any shortcut slots they held.
 */
export function pruneOrphanedExtraConfigs(settings, configs) {
    const validNames = new Set((configs || []).map(c => c[ConfigIndex.NAME]));
    const extraConfigs = parseExtraConfigs(settings);
    let changed = false;

    for (const name of Object.keys(extraConfigs)) {
        if (!validNames.has(name)) {
            const slot = extraConfigs[name]?.['shortcut-slot'];
            if (Number.isInteger(slot) && slot >= 0 && slot < 10) {
                settings.set_strv(`shortcut-${slot}`, []);
            }
            delete extraConfigs[name];
            changed = true;
        }
    }

    if (changed) {
        settings.set_string('configs-extra', JSON.stringify(extraConfigs));
    }
    return extraConfigs;
}
