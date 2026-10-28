/* 
config.js
Copyright (C) 2024 Christophe Van den Abbeele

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

export const ConfigIndex = Object.freeze(
    {
        "NAME": 0,
        "HASH": 1,
        "LOGICAL_MONITORS": 2,
        "PROPERTIES": 3,
        "PHYSICAL_DISPLAYS": 4
    }
)

/**
 * Structurally compare two configs, ignoring dynamic properties like color-mode
 * and ignoring physical displays that are not part of an active logical monitor
 * (e.g. a TV that is powered off and thus absent from the current Mutter state).
 */
export function configsMatch(savedConfig, currentConfig) {
    const lmS = savedConfig[ConfigIndex.LOGICAL_MONITORS] || [];
    const lmC = currentConfig[ConfigIndex.LOGICAL_MONITORS] || [];
    if (lmS.length !== lmC.length) return false;

    // Sort by (x, y) so order differences don't matter
    const sortLM = (lms) => [...lms].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const slmS = sortLM(lmS);
    const slmC = sortLM(lmC);

    for (let i = 0; i < slmS.length; i++) {
        const ls = slmS[i];
        const lc = slmC[i];
        // x, y, transform, primary
        if (ls[0] !== lc[0] || ls[1] !== lc[1] || ls[3] !== lc[3] || ls[4] !== lc[4]) return false;
        // scale (floating point — allow tiny rounding error)
        if (Math.abs(ls[2] - lc[2]) > 0.01) return false;

        // monitors within the logical monitor: compare connector + mode_id only
        const sortM = (ms) => [...ms].sort((a, b) => (a[0] < b[0] ? -1 : 1));
        const ms = sortM(ls[5] || []);
        const mc = sortM(lc[5] || []);
        if (ms.length !== mc.length) return false;
        for (let j = 0; j < ms.length; j++) {
            if (ms[j][0] !== mc[j][0] || ms[j][1] !== mc[j][1]) return false; // connector, mode_id
        }
    }

    // Compare layout-mode global property (unwrap GVariant if needed)
    const unpack = (v) => (v != null && typeof v.unpack === 'function') ? v.unpack() : v;
    const propsS = savedConfig[ConfigIndex.PROPERTIES] || {};
    const propsC = currentConfig[ConfigIndex.PROPERTIES] || {};
    if (unpack(propsS['layout-mode']) !== unpack(propsC['layout-mode'])) return false;

    // Compare active physical display identities only — ignore disconnected/off displays
    const activeConns = new Set(slmS.flatMap(lm => (lm[5] || []).map(m => m[0])));
    const sortPD = (pd) => [...pd]
        .filter(d => activeConns.has(d[0]))
        .sort((a, b) => (a[0] < b[0] ? -1 : 1));
    const pdS = sortPD(savedConfig[ConfigIndex.PHYSICAL_DISPLAYS] || []);
    const pdC = sortPD(currentConfig[ConfigIndex.PHYSICAL_DISPLAYS] || []);
    if (pdS.length !== pdC.length) return false;
    for (let i = 0; i < pdS.length; i++) {
        // connector, vendor, product, serial (indices 0-3)
        for (let j = 0; j < 4; j++) {
            if (pdS[i][j] !== pdC[i][j]) return false;
        }
    }

    return true;
}

export function updateConfigHash(config) {
    // Only include physical displays that are active in the logical monitors.
    // Displays that were connected-but-inactive when the config was saved (e.g. a
    // TV present but not used) are excluded so that later removing them (e.g. TV
    // power-off causing an HDMI hotplug event) does not change the hash.
    const activeConnectors = new Set(
        (config[ConfigIndex.LOGICAL_MONITORS] || [])
            .flatMap(lm => (lm[5] || []).map(m => m[0]))
    );
    const activePhysicalDisplays = (config[ConfigIndex.PHYSICAL_DISPLAYS] || [])
        .filter(d => activeConnectors.has(d[0]));

    const tempVariant = new GLib.Variant('(a(iiduba(ssa{sv}))a{sv}a(ssss))', [
        config[ConfigIndex.LOGICAL_MONITORS],
        config[ConfigIndex.PROPERTIES],
        activePhysicalDisplays,
    ]);
    config[ConfigIndex.HASH] = (new GLib.String(tempVariant.print(false))).hash();
}