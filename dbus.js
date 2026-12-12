/*
dbus.js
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

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';

import { ConfigIndex, normalizeVariantProps, updateConfigHash } from './config.js';

Gio._promisify(Gio.DBusProxy, 'new_for_bus');
Gio._promisify(Gio.DBusProxy.prototype, 'call');

export const DisplayConfigSwitcher = GObject.registerClass({
    Signals: {
        'state-changed': {},
    },
}, class DisplayConfigSwitcher extends GObject.Object {
    constructor(constructProperties = {}) {
        const { sync, ...gproperties } = constructProperties;
        super(gproperties);
        this._currentState = null;
        this._proxy = null;
        this._monitorsChangedHandler = null;
        this._cancellable = new Gio.Cancellable();
        this._destroyed = false;
        this._updatingState = false;
        this._pendingStateUpdate = false;

        if (sync) {
            this._initProxySync();
        } else {
            this._initProxy();
        }
    }

    disconnectSignals() {
        this._destroyed = true;
        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }
        if (this._proxy && this._monitorsChangedHandler !== null) {
            this._proxy.disconnect(this._monitorsChangedHandler);
            this._monitorsChangedHandler = null;
        }
        this._proxy = null;
    }

    async _initProxy() {
        try {
            const proxy = await Gio.DBusProxy.new_for_bus(
                Gio.BusType.SESSION,
                Gio.DBusProxyFlags.NONE,
                null,
                'org.gnome.Mutter.DisplayConfig',
                '/org/gnome/Mutter/DisplayConfig',
                'org.gnome.Mutter.DisplayConfig',
                this._cancellable
            );

            if (this._destroyed) return;

            this._proxy = proxy;
            this._monitorsChangedHandler = this._proxy.connect(
                'g-signal::MonitorsChanged',
                () => {
                    this._updateState();
                }
            );

            await this._updateState();
        } catch (e) {
            if (!this._destroyed && !e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                console.error(`[DisplaySwitcher] Failed to initialize DisplayConfig DBus proxy: ${e}`);
            }
        }
    }

    _initProxySync() {
        try {
            this._proxy = Gio.DBusProxy.new_for_bus_sync(
                Gio.BusType.SESSION,
                Gio.DBusProxyFlags.NONE,
                null,
                'org.gnome.Mutter.DisplayConfig',
                '/org/gnome/Mutter/DisplayConfig',
                'org.gnome.Mutter.DisplayConfig',
                null
            );

            this._monitorsChangedHandler = this._proxy.connect(
                'g-signal::MonitorsChanged',
                () => {
                    this._updateState();
                }
            );

            const reply = this._proxy.call_sync(
                'GetCurrentState',
                null,
                Gio.DBusCallFlags.NONE,
                -1,
                null
            );
            this._currentState = reply.recursiveUnpack();
        } catch (e) {
            console.error(`[DisplaySwitcher] Failed to initialize DisplayConfig DBus proxy sync: ${e}`);
        }
    }

    async refreshState() {
        await this._updateState();
    }

    getMonitorsConfig() {
        if (this._currentState === null) return null;

        const config = Array(5).fill(null);
        config[ConfigIndex.PROPERTIES] = {};
        const properties = this._currentState[3] || {};

        if (properties['supports-changing-layout-mode'] === true) {
            const layoutMode = properties['layout-mode'];
            if (layoutMode !== undefined) {
                config[ConfigIndex.PROPERTIES]['layout-mode'] = GLib.Variant.new_uint32(layoutMode);
            }
        }

        config[ConfigIndex.LOGICAL_MONITORS] = this._getUpdatedLogicalMonitors();

        const physicalDisplays = this.getPhysicalDisplayInfo() || [];
        config[ConfigIndex.PHYSICAL_DISPLAYS] = physicalDisplays.map(v => v.id);

        updateConfigHash(config);
        return config;
    }

    async applyMonitorsConfig(logicalMonitors, properties, usePrompt = false) {
        if (this._destroyed) {
            throw new Error('DisplayConfigSwitcher is destroyed');
        }
        if (this._proxy === null) {
            throw new Error('DisplayConfig DBus proxy is not initialized yet');
        }
        if (this._currentState === null) {
            await this._updateState();
        }
        if (this._currentState === null) {
            throw new Error('Unable to read current Mutter display state');
        }

        const safeLogicalMonitors = (logicalMonitors || []).map(lm => [
            lm[0],
            lm[1],
            lm[2],
            lm[3],
            lm[4],
            (lm[5] || []).map(m => [m[0], m[1], normalizeVariantProps(m[2])]),
        ]);

        const safeProperties = normalizeVariantProps(properties);
        const stateProps = this._currentState[3] || {};
        if (stateProps['supports-changing-layout-mode'] !== true) {
            delete safeProperties['layout-mode'];
        }

        const callApply = async () => {
            const parameters = new GLib.Variant('(uua(iiduba(ssa{sv}))a{sv})', [
                this._currentState[0],
                usePrompt ? 2 : 1,
                safeLogicalMonitors,
                safeProperties,
            ]);

            await this._proxy.call(
                'ApplyMonitorsConfig',
                parameters,
                Gio.DBusCallFlags.NONE,
                -1,
                this._cancellable
            );
        };

        try {
            await callApply();
        } catch (err) {
            if (this._destroyed || err.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                throw err;
            }
            // Refresh state in case serial was stale or monitors changed concurrently, then retry once
            console.warn(`[DisplaySwitcher] ApplyMonitorsConfig first attempt failed (${err.message ?? err}), refreshing state and retrying...`);
            await this._updateState();
            if (this._destroyed) throw err;
            await callApply();
        }
    }

    async _updateState() {
        if (this._destroyed || this._proxy === null) return;

        if (this._updatingState) {
            this._pendingStateUpdate = true;
            return;
        }

        this._updatingState = true;
        try {
            do {
                this._pendingStateUpdate = false;
                if (this._destroyed || this._proxy === null) break;

                const reply = await this._proxy.call(
                    'GetCurrentState',
                    null,
                    Gio.DBusCallFlags.NONE,
                    -1,
                    this._cancellable
                );
                if (this._destroyed) break;

                this._currentState = reply.recursiveUnpack();
                this.emit('state-changed');
            } while (this._pendingStateUpdate && !this._destroyed);
        } catch (e) {
            if (!this._destroyed && !e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                console.error(`[DisplaySwitcher] GetCurrentState failed: ${e}`);
            }
        } finally {
            this._updatingState = false;
        }
    }

    hasState() {
        return this._currentState !== null;
    }

    getConnectedConnectors() {
        const set = new Set();
        if (this._currentState === null) return set;
        const monitors = this._currentState[1] || [];
        for (const monitor of monitors) {
            const id = monitor[0];
            if (id && id[0]) {
                set.add(id[0]);
            }
        }
        return set;
    }

    getModesForMonitor(connector) {
        if (this._currentState === null) return [];
        const monitors = this._currentState[1] || [];
        for (const monitor of monitors) {
            const [monitor_id, modes] = monitor;
            if (monitor_id[0] === connector) {
                return modes.map(mode => ({
                    id: mode[0],
                    width: mode[1],
                    height: mode[2],
                    rate: Math.round(mode[3] * 100) / 100,
                    supportedScales: mode[5] || [1.0],
                    isCurrent: !!(mode[6] && mode[6]['is-current']),
                }));
            }
        }
        return [];
    }

    getFriendlyNameForMonitor(connector) {
        if (this._currentState === null) return connector;
        const monitors = this._currentState[1] || [];
        for (const monitor of monitors) {
            const [monitor_id, , props] = monitor;
            if (monitor_id[0] === connector) {
                return props['display-name'] || monitor_id[2] || connector;
            }
        }
        return connector;
    }

    getPhysicalDisplayInfo() {
        if (this._currentState === null) return null;

        const monitors = this._currentState[1] || [];
        const displays = [];

        for (const monitor of monitors) {
            const [id, modes, props] = monitor;
            const display = {
                id,
                props: {},
                mode_id: undefined,
            };

            const enableUnderscanning = props['is-underscanning'];
            if (enableUnderscanning !== undefined) {
                display.props['underscanning'] = GLib.Variant.new_boolean(enableUnderscanning);
            }
            const colorMode = props['color-mode'];
            if (colorMode !== undefined) {
                display.props['color-mode'] = GLib.Variant.new_uint32(colorMode);
            }
            for (const mode of modes) {
                const [mode_id, , , , , , opt_props] = mode;
                if (opt_props['is-current']) {
                    display.mode_id = mode_id;
                    break;
                }
            }

            displays.push(display);
        }
        return displays;
    }

    _getUpdatedLogicalMonitors() {
        if (this._currentState === null) return null;

        const logicalMonitors = this._currentState[2] || [];
        const updatedLogicalMonitors = [];
        const displays = this.getPhysicalDisplayInfo() || [];

        for (const logicalMonitor of logicalMonitors) {
            const [x, y, scale, transform, primary, monitors] = logicalMonitor;
            const updatedLogicalMonitor = [x, y, scale, transform, primary, []];
            for (const id of monitors) {
                for (const disp of displays) {
                    if (id.every((element, index) => element === disp.id[index])) {
                        updatedLogicalMonitor[5].push([disp.id[0], disp.mode_id, disp.props]);
                    }
                }
            }
            updatedLogicalMonitor[5].sort();
            updatedLogicalMonitors.push(updatedLogicalMonitor);
        }
        updatedLogicalMonitors.sort();
        return updatedLogicalMonitors;
    }
});
