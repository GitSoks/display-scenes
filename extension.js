/* 
extension.js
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

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';
import Cairo from 'gi://cairo';

import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as QuickSettings from 'resource:///org/gnome/shell/ui/quickSettings.js';

import { DisplayConfigSwitcher } from './dbus.js';
import { NameDialog } from './dialog.js';
import { ConfigIndex, updateConfigHash } from './config.js'



const DisplayConfigQuickMenuToggle = GObject.registerClass(
    class DisplayConfigQuickMenuToggle extends QuickSettings.QuickMenuToggle {

        _init(extension) {
            // Set QuickMenu name and icon
            super._init({
                title: 'Displays',
                iconName: 'video-display-symbolic',
                toggleMode: false,
            });

            this.menu.setHeader('video-display-symbolic', 'Display Configuration');

            this._extension = extension;
            this._settings = this._extension.getSettings();
            this._lastConfigIndex = this._settings.get_uint('last-config-index');
            this._lastConfigLoaded = false;
            this._configsChangedHandler = this._settings.connect('changed::configs', () => {
                this._onConfigsChanged();
            });

            this._displayConfigSwitcher = new DisplayConfigSwitcher();
            this._displayConfigSwitcher.connect('state-changed', () => {
                this._updateMenu();
            });
            this._nameDialog = new NameDialog();
            this._dialogHandlerId = null;
            this._configs = [];
            this._currentConfigs = [];

            this.connect('clicked', () => this._onClicked());

            this._onConfigsChanged();



            this._extraChangedHandler = this._settings.connect('changed::configs-extra', () => {
                this._updateKeyBindings();
            });

            this._shortcutHandlers = [];
            for (let i = 0; i < 10; i++) {
                const handler = this._settings.connect(`changed::shortcut-${i}`, () => {
                    this._updateKeyBindings();
                });
                this._shortcutHandlers.push(handler);
            }

            this._updateKeyBindings();
        }

        _updateKeyBindings() {
            Main.wm.removeKeybinding('display-configuration-switcher-shortcut-next');
            Main.wm.removeKeybinding('display-configuration-switcher-shortcut-previous');
            for (let i = 0; i < 10; i++) {
                Main.wm.removeKeybinding(`shortcut-${i}`);
            }

            this._addKeyBinding('display-configuration-switcher-shortcut-next', () => {
                this._cycleConfig(true);
            });
            this._addKeyBinding('display-configuration-switcher-shortcut-previous', () => {
                this._cycleConfig(false);
            });

            for (let i = 0; i < 10; i++) {
                const key = `shortcut-${i}`;
                this._addKeyBinding(key, () => {
                    this._switchToShortcutConfig(key);
                });
            }
        }

        _addKeyBinding(key, handler) {
            Main.wm.addKeybinding(
                key,
                this._settings,
                Meta.KeyBindingFlags.NONE,
                Shell.ActionMode.NORMAL,
                handler
            );
        }

        destroy() {
            this._displayConfigSwitcher.disconnectSignals();
            this._settings.disconnect(this._configsChangedHandler);
            if (this._dialogHandlerId) {
                this._nameDialog.disconnect(this._dialogHandlerId);
            }

            Main.wm.removeKeybinding('display-configuration-switcher-shortcut-next');
            Main.wm.removeKeybinding('display-configuration-switcher-shortcut-previous');
            for (let i = 0; i < 10; i++) {
                Main.wm.removeKeybinding(`shortcut-${i}`);
            }

            if (this._extraChangedHandler) {
                this._settings.disconnect(this._extraChangedHandler);
            }
            if (this._shortcutHandlers) {
                for (const h of this._shortcutHandlers) {
                    this._settings.disconnect(h);
                }
            }

            super.destroy();
        }

        _onConfigsChanged() {
            this._configs = this._settings.get_value('configs').deepUnpack();
            for (let config of this._configs) {
                updateConfigHash(config)
            }

            this._updateMenu();
        }

        _addDummyItem(message) {
            const item = new PopupMenu.PopupMenuItem(message);
            item.label.get_clutter_text().set_line_wrap(true);
            this.menu.addMenuItem(item);
        }

        _updateMenu() {
            this.menu.removeAll();

            this._filterConfigs();
            this._loadDefaultIfNeeded();
            if (!this._addConfigItems()) { return; }

            this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

            this._addModifyItems();
        }

        _filterConfigs() {
            const activeDisplays = this._displayConfigSwitcher.getPhysicalDisplayInfo();

            if (activeDisplays === null) { return; }

            this._currentConfigs = [];
            for (let config of this._configs) {
                const displays = config[ConfigIndex.PHYSICAL_DISPLAYS];
                if (displays.every(display =>
                    activeDisplays.some(activeDisplay =>
                        activeDisplay.id.every((element, index) => element === display[index])
                    ))) {
                    this._currentConfigs.push(config);
                }
            };
        }

        _loadDefaultIfNeeded() {
            if (this._displayConfigSwitcher.hasState() && !this._lastConfigLoaded && this._currentConfigs.length > 0) {
                this._lastConfigLoaded = true;

                let extraConfigs = {};
                try {
                    extraConfigs = JSON.parse(this._settings.get_string('configs-extra') || '{}');
                } catch (e) {
                    extraConfigs = {};
                }

                let bootConfig = null;
                for (const config of this._currentConfigs) {
                    const name = config[ConfigIndex.NAME];
                    if (extraConfigs[name] && extraConfigs[name]['boot-enabled'] === true) {
                        bootConfig = config;
                        break;
                    }
                }

                if (bootConfig !== null) {
                    this._onConfig(bootConfig);
                } else {
                    const lastConfig = this._configs.length > this._lastConfigIndex ? this._configs[this._lastConfigIndex] : null;
                    if (lastConfig !== null && (this._currentConfigs.indexOf(lastConfig) > -1)) {
                        this._onConfig(lastConfig);
                    }
                }
            }
        }

        _addConfigItems() {
            this.subtitle = null;
            this.checked = false;
            this._activeConfig = null;

            if (this._configs.length === 0) {
                this._addDummyItem("No configurations saved for this display setup.");
                return true;
            }

            const currentConfig = this._displayConfigSwitcher.getMonitorsConfig();

            if (currentConfig === null) { return true; }

            let currentConfigFound = false;

            for (let config of this._currentConfigs) {
                const configItem = new PopupMenu.PopupMenuItem(config[ConfigIndex.NAME]);

                configItem.connect('activate', () => {
                    this._onConfig(config);
                });

                const thumbnail = createShellLayoutThumbnail(config);
                configItem.insert_child_at_index(thumbnail, 1);

                if (config[ConfigIndex.HASH] === currentConfig[ConfigIndex.HASH]) {
                    configItem.setOrnament(PopupMenu.Ornament.CHECK);
                    this.subtitle = config[ConfigIndex.NAME];
                    this.checked = true;
                    this._activeConfig = config;
                    this._saveLastConfigIndex(this._configs.indexOf(config));
                    currentConfigFound = true;
                }

                this.menu.addMenuItem(configItem);
            }

            // If no match was found, it could be because of the added color-mode property in GNOME 48
            if (!currentConfigFound) {
                // Remove color-mode property from current config
                for (let logicalMonitor of currentConfig[ConfigIndex.LOGICAL_MONITORS]) {
                    for (let monitor of logicalMonitor[5]) {
                        let monitorProps = monitor[2];
                        if (monitorProps !== undefined) { 
                           delete monitorProps["color-mode"];
                        }    
                    }           
                }
                // Calculate hash again
                updateConfigHash(currentConfig);
                const oldHash = currentConfig[ConfigIndex.HASH];
                
                // See if we find a match now
                for (const [index, config] of this._configs.entries()) {
                    if (config[ConfigIndex.HASH] === oldHash) {
                        // If a match is found, save the new version of the config (with color-mode parameter)
                        const name = this._configs[index][ConfigIndex.NAME];
                        this._configs[index] = this._displayConfigSwitcher.getMonitorsConfig();
                        this._configs[index][ConfigIndex.NAME] = name; // Name gets overwritten to "" so put it back
                        this._saveConfigs(); // TODO maybe fix this recursion (visible when doing upgrade)
                        return false;
                    }
                }
            }
            return true;
        }

        _addModifyItems() {
            const addConfigItem = new PopupMenu.PopupImageMenuItem(_("Add Current Display Config"), 'list-add-symbolic');
            addConfigItem.connect('activate', () => {
                this._onAddConfig();
            });
            this.menu.addMenuItem(addConfigItem);

            const preferencesItem = new PopupMenu.PopupImageMenuItem(_("Modify Configurations"), 'document-edit-symbolic');
            preferencesItem.connect('activate', () => {
                this._extension.openPreferences();
            });
            this.menu.addMenuItem(preferencesItem);
        }

        _saveConfigs() {
            const configsVariant = new GLib.Variant('a(sua(iiduba(ssa{sv}))a{sv}a(ssss))', this._configs);
            this._settings.set_value('configs', configsVariant);
        }

        _saveLastConfigIndex(i) {
            this._settings.set_uint('last-config-index', i);
        }

        _onClicked() {
            this._cycleConfig(true);
        }
        _cycleConfig(forward) {
            const nConfigs = this._currentConfigs.length;
            if (nConfigs === 0) {
                return;
            }

            if (this._activeConfig === null) {
                this._onConfig(this._currentConfigs[0]);
                return;
            }

            const currentIndex = this._currentConfigs.indexOf(this._activeConfig);
            let newIndex;
            
            if (forward) {
                newIndex = currentIndex === (nConfigs - 1) ? 0 : currentIndex + 1;
            } else {
                newIndex = currentIndex === 0 ? nConfigs - 1 : currentIndex - 1;
            }

            this._onConfig(this._currentConfigs[newIndex]);
        }

        async _onConfig(config) {
            console.log(`[DisplaySwitcher] _onConfig called with config name: "${config[ConfigIndex.NAME]}"`);
            try {
                // Trigger the actions immediately so they run in parallel (polling for audio, steam, wol etc.)
                this._triggerConfigActions(config[ConfigIndex.NAME]);

                await this._displayConfigSwitcher.applyMonitorsConfig(config[ConfigIndex.LOGICAL_MONITORS], config[ConfigIndex.PROPERTIES]);
                console.log(`[DisplaySwitcher] applyMonitorsConfig succeeded for: "${config[ConfigIndex.NAME]}"`);
            } catch (e) {
                console.error(`[DisplaySwitcher] Failed to apply layout configuration: ${e}`);
                Main.notify(
                    _('Display Switcher Error'),
                    _(`Failed to apply configuration "${config[ConfigIndex.NAME]}": ${e.message}`)
                );
            }
        }

        _switchToShortcutConfig(keyName) {
            let extraConfigs = {};
            try {
                extraConfigs = JSON.parse(this._settings.get_string('configs-extra') || '{}');
            } catch (e) {
                extraConfigs = {};
            }
            
            let targetConfigName = null;
            for (const [name, extra] of Object.entries(extraConfigs)) {
                if (extra && extra['shortcut-key'] === keyName) {
                    targetConfigName = name;
                    break;
                }
            }
            
            if (!targetConfigName) {
                return;
            }
            
            const config = this._configs.find(c => c[ConfigIndex.NAME] === targetConfigName);
            if (config) {
                this._onConfig(config);
            }
        }

        _triggerConfigActions(configName) {
            console.log(`[DisplaySwitcher] _triggerConfigActions called for: "${configName}"`);
            try {
                let extraConfigs = {};
                try {
                    extraConfigs = JSON.parse(this._settings.get_string('configs-extra') || '{}');
                } catch (e) {
                    extraConfigs = {};
                }
                const extra = extraConfigs[configName];
                if (!extra) {
                    console.log(`[DisplaySwitcher] No extra config found for name: "${configName}"`);
                    return;
                }

                console.log(`[DisplaySwitcher] Extra config found for "${configName}": ${JSON.stringify(extra)}`);

                if (extra['webhook-enabled'] && extra['webhook-url']) {
                    this._sendWebhookAsync(extra['webhook-url'], extra['webhook-method'] || 'GET', extra['webhook-payload'] || '');
                }

                if (extra['wol-enabled'] && extra['wol-mac']) {
                    this._sendWOLPacket(extra['wol-mac']);
                }

                if (extra['steam-mode'] && extra['steam-mode'] !== 'none') {
                    this._manageSteam(extra['steam-mode']);
                }

                if (extra['audio-sink'] || extra['volume-enabled']) {
                    console.log(`[DisplaySwitcher] Audio actions found. Sink: "${extra['audio-sink']}", Vol: ${extra['volume-level']} (enabled: ${extra['volume-enabled']})`);
                    this._applyAudioSettings(
                        extra['audio-sink'] || '',
                        extra['volume-enabled'] || false,
                        extra['volume-level']
                    );
                }
            } catch (e) {
                console.error(`[DisplaySwitcher] Error triggering custom config actions: ${e}`);
            }
        }

        _sendWebhookAsync(url, method, payload) {
            if (!url) return;
            let argv = ['curl', '-s', '-o', '/dev/null'];
            if (method) {
                argv.push('-X', method);
            }
            if (method === 'POST' && payload) {
                argv.push('-d', payload);
            }
            argv.push(url);

            try {
                let proc = new Gio.Subprocess({
                    argv: argv,
                    flags: Gio.SubprocessFlags.NONE,
                });
                proc.init(null);
                proc.wait_async(null, (obj, res) => {
                    try {
                        obj.wait_finish(res);
                    } catch (e) {
                        console.error(`Webhook error: ${e}`);
                    }
                });
            } catch (e) {
                console.error(`Failed to launch curl: ${e}`);
            }
        }

        _sendWOLPacket(macAddress) {
            if (!macAddress) return;
            const pythonCode = `import socket, sys; mac = sys.argv[1].replace(':', '').replace('-', ''); data = b'\\xff' * 6 + bytes.fromhex(mac) * 16; sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1); sock.sendto(data, ('255.255.255.255', 9))`;
            try {
                let proc = new Gio.Subprocess({
                    argv: ['python3', '-c', pythonCode, macAddress],
                    flags: Gio.SubprocessFlags.NONE,
                });
                proc.init(null);
                proc.wait_async(null, (obj, res) => {
                    try {
                        obj.wait_finish(res);
                    } catch (e) {
                        console.error(`WOL subprocess error: ${e}`);
                    }
                });
            } catch (e) {
                console.error(`Failed to send WOL: ${e}`);
            }
        }

        _onAddConfig() {
            this._nameDialog.setMessage(_("Enter a name for the current configuration."));
            this._nameDialog.setName("");
            this._dialogHandlerId = this._nameDialog.connect('closed', () => {
                this._onNameDialogClosed();
            });
            this._nameDialog.open();
        }

        _onNameDialogClosed() {
            if (this._dialogHandlerId) {
                this._nameDialog.disconnect(this._dialogHandlerId);
                this._dialogHandlerId = null;
            }

            if (!this._nameDialog.isValid()) {
                return;
            }

            let currentConfig = this._displayConfigSwitcher.getMonitorsConfig();
            currentConfig[ConfigIndex.NAME] = this._nameDialog.getName()

            this._configs.push(currentConfig);
            this._saveConfigs();
            this._updateMenu();
        }

        _manageSteam(action) {
            let args = null;
            if (GLib.find_program_in_path('steam')) {
                if (action === 'start') {
                    args = ['steam', '-bigpicture'];
                } else if (action === 'stop') {
                    args = ['steam', '-shutdown'];
                }
            } else if (GLib.find_program_in_path('flatpak')) {
                if (action === 'start') {
                    args = ['flatpak', 'run', 'com.valvesoftware.Steam', '-bigpicture'];
                } else if (action === 'stop') {
                    args = ['flatpak', 'kill', 'com.valvesoftware.Steam'];
                }
            }

            if (!args) {
                console.warn('Steam installation not found.');
                return;
            }

            try {
                let proc = new Gio.Subprocess({
                    argv: args,
                    flags: Gio.SubprocessFlags.NONE,
                });
                proc.init(null);
                proc.wait_async(null, (obj, res) => {
                    try {
                        obj.wait_finish(res);
                    } catch (e) {
                        console.error(`Steam action error: ${e}`);
                    }
                });
            } catch (e) {
                console.error(`Failed to launch Steam: ${e}`);
            }
        }

        _applyAudioSettings(sinkName, volumeEnabled, volumeLevel) {
            console.log(`[DisplaySwitcher] _applyAudioSettings called. sink: "${sinkName}", volumeEnabled: ${volumeEnabled}, volumeLevel: ${volumeLevel}`);
            if (!sinkName) {
                if (volumeEnabled && volumeLevel !== undefined) {
                    console.log(`[DisplaySwitcher] No sinkName specified. Applying volume to @DEFAULT_SINK@`);
                    this._setAudioVolume('@DEFAULT_SINK@', volumeLevel);
                }
                return;
            }

            this._applyAudioSettingsWithRetry(sinkName, volumeEnabled, volumeLevel, 0);
        }

        _findBestMatchingSink(targetSink, availableSinks) {
            if (!targetSink) return null;

            // 1. Exact match
            if (availableSinks.includes(targetSink)) {
                return targetSink;
            }

            // 2. Smart HDMI match for PCI audio devices (like Nvidia HDMI)
            // If the target is an HDMI sink, e.g. "alsa_output.pci-0000_01_00.1.hdmi-stereo-extra2"
            // We can match by the PCI address (e.g. "pci-0000_01_00.1") and "hdmi"
            let pciMatch = targetSink.match(/pci-[0-9a-fA-F_.:]+/);
            if (pciMatch && targetSink.includes('hdmi')) {
                let pciAddr = pciMatch[0];
                for (let sink of availableSinks) {
                    if (sink.includes(pciAddr) && sink.includes('hdmi')) {
                        console.log(`[DisplaySwitcher] Smart match found for HDMI sink: "${sink}" (target was "${targetSink}")`);
                        return sink;
                    }
                }
            }

            // 3. Fallback: match by vendor prefix / base name
            let parts = targetSink.split('.');
            if (parts.length > 1) {
                let baseName = parts[0];
                for (let sink of availableSinks) {
                    if (sink.startsWith(baseName)) {
                        console.log(`[DisplaySwitcher] Base name match found: "${sink}" (target was "${targetSink}")`);
                        return sink;
                    }
                }
            }

            return null;
        }

        _applyAudioSettingsWithRetry(sinkName, volumeEnabled, volumeLevel, attempt) {
            console.log(`[DisplaySwitcher] _applyAudioSettingsWithRetry: attempt ${attempt} for target sink: "${sinkName}"`);
            // Maximum 10 attempts (5 seconds)
            if (attempt >= 10) {
                console.warn(`[DisplaySwitcher] Audio sink "${sinkName}" did not become available after 5 seconds.`);
                // Fallback: try switching anyway in case check failed
                this._switchAudioSink(sinkName, volumeEnabled, volumeLevel);
                return;
            }

            try {
                let proc = new Gio.Subprocess({
                    argv: ['pactl', 'list', 'sinks', 'short'],
                    flags: Gio.SubprocessFlags.STDOUT_PIPE,
                });
                proc.init(null);
                proc.communicate_utf8_async(null, null, (obj, res) => {
                    try {
                        let [success, stdout, stderr] = obj.communicate_utf8_finish(res);
                        if (success && stdout) {
                            let availableSinks = [];
                            let lines = stdout.split('\n');
                            for (let line of lines) {
                                line = line.trim();
                                if (!line) continue;
                                let parts = line.split(/\s+/);
                                if (parts.length > 1) {
                                    availableSinks.push(parts[1]);
                                }
                            }

                            let matchedSink = this._findBestMatchingSink(sinkName, availableSinks);

                            if (matchedSink) {
                                console.log(`[DisplaySwitcher] Audio sink match found: "${matchedSink}" (configured: "${sinkName}"). Switching...`);
                                this._switchAudioSink(matchedSink, volumeEnabled, volumeLevel);
                            } else {
                                console.log(`[DisplaySwitcher] Audio sink matching "${sinkName}" is not available yet. Retrying in 500ms...`);
                                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
                                    this._applyAudioSettingsWithRetry(sinkName, volumeEnabled, volumeLevel, attempt + 1);
                                    return GLib.SOURCE_REMOVE;
                                });
                            }
                        } else {
                            console.log(`[DisplaySwitcher] pactl list sinks returned empty or failed. Retrying in 500ms...`);
                            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
                                this._applyAudioSettingsWithRetry(sinkName, volumeEnabled, volumeLevel, attempt + 1);
                                return GLib.SOURCE_REMOVE;
                            });
                        }
                    } catch (e) {
                        console.error(`[DisplaySwitcher] Error finishing list sinks in retry: ${e}`);
                        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
                            this._applyAudioSettingsWithRetry(sinkName, volumeEnabled, volumeLevel, attempt + 1);
                            return GLib.SOURCE_REMOVE;
                        });
                    }
                });
            } catch (e) {
                console.error(`[DisplaySwitcher] Failed to execute pactl list sinks in retry: ${e}`);
                this._switchAudioSink(sinkName, volumeEnabled, volumeLevel);
            }
        }

        _switchAudioSink(sinkName, volumeEnabled, volumeLevel) {
            console.log(`[DisplaySwitcher] _switchAudioSink starting for: "${sinkName}"`);
            try {
                let proc = new Gio.Subprocess({
                    argv: ['pactl', 'set-default-sink', sinkName],
                    flags: Gio.SubprocessFlags.NONE,
                });
                proc.init(null);
                proc.wait_async(null, (obj, res) => {
                    try {
                        obj.wait_finish(res);
                        console.log(`[DisplaySwitcher] pactl set-default-sink completed successfully for: "${sinkName}"`);
                        
                        // Move active playing streams to the new default sink
                        this._moveActiveStreams(sinkName);

                        if (volumeEnabled && volumeLevel !== undefined) {
                            this._setAudioVolume(sinkName, volumeLevel);
                        }
                    } catch (e) {
                        console.error(`[DisplaySwitcher] Failed to set default sink: ${e}`);
                    }
                });
            } catch (e) {
                console.error(`[DisplaySwitcher] Failed to start pactl set-default-sink: ${e}`);
            }
        }

        _moveActiveStreams(sinkName) {
            console.log(`[DisplaySwitcher] _moveActiveStreams starting for: "${sinkName}"`);
            try {
                let proc = new Gio.Subprocess({
                    argv: ['pactl', 'list', 'sink-inputs', 'short'],
                    flags: Gio.SubprocessFlags.STDOUT_PIPE,
                });
                proc.init(null);
                proc.communicate_utf8_async(null, null, (obj, res) => {
                    try {
                        let [success, stdout, stderr] = obj.communicate_utf8_finish(res);
                        if (success && stdout) {
                            let lines = stdout.split('\n');
                            for (let line of lines) {
                                line = line.trim();
                                if (!line) continue;
                                let parts = line.split(/\s+/);
                                if (parts.length > 0) {
                                    let streamId = parts[0];
                                    this._moveStream(streamId, sinkName);
                                }
                            }
                        }
                    } catch (e) {
                        console.error(`[DisplaySwitcher] Failed to list sink-inputs: ${e}`);
                    }
                });
            } catch (e) {
                console.error(`[DisplaySwitcher] Failed to start list sink-inputs: ${e}`);
            }
        }

        _moveStream(streamId, sinkName) {
            console.log(`[DisplaySwitcher] _moveStream moving stream ${streamId} to "${sinkName}"`);
            try {
                let proc = new Gio.Subprocess({
                    argv: ['pactl', 'move-sink-input', streamId, sinkName],
                    flags: Gio.SubprocessFlags.NONE,
                });
                proc.init(null);
                proc.wait_async(null, (obj, res) => {
                    try {
                        obj.wait_finish(res);
                        console.log(`[DisplaySwitcher] Successfully moved stream ${streamId} to "${sinkName}"`);
                    } catch (e) {
                        console.error(`[DisplaySwitcher] Failed to move stream ${streamId} to ${sinkName}: ${e}`);
                    }
                });
            } catch (e) {
                console.error(`[DisplaySwitcher] Failed to start move-sink-input: ${e}`);
            }
        }

        _setAudioVolume(sink, level) {
            try {
                let proc = new Gio.Subprocess({
                    argv: ['pactl', 'set-sink-volume', sink, `${level}%`],
                    flags: Gio.SubprocessFlags.NONE,
                });
                proc.init(null);
                proc.wait_async(null, (obj, res) => {
                    try {
                        obj.wait_finish(res);
                    } catch (e) {
                        console.error(`Failed to set volume: ${e}`);
                    }
                });
            } catch (e) {
                console.error(`Failed to start pactl set-sink-volume: ${e}`);
            }
        }
    });

export default class DisplayConfigSwitcherExtension extends Extension {
    enable() {
        this._indicator = new QuickSettings.SystemIndicator();
        this._indicator.quickSettingsItems.push(new DisplayConfigQuickMenuToggle(this));
        Main.panel.statusArea.quickSettings.addExternalIndicator(this._indicator);
    }

    disable() {
        this._indicator.quickSettingsItems.forEach(item => item.destroy());
        this._indicator.destroy();
        this._indicator = null;
    }
}

function createShellLayoutThumbnail(config) {
    const drawingArea = new St.DrawingArea({
        width: 30,
        height: 18,
        style: 'margin-right: 8px; margin-left: 4px;',
    });

    drawingArea.connect('repaint', (area) => {
        const cr = area.get_context();
        const [width, height] = area.get_surface_size();

        cr.save();
        cr.setOperator(Cairo.Operator.CLEAR);
        cr.paint();
        cr.restore();

        const logicalMonitors = config[ConfigIndex.LOGICAL_MONITORS] || [];
        if (logicalMonitors.length === 0) return;

        const parsed = [];
        for (const lm of logicalMonitors) {
            const x = lm[0];
            const y = lm[1];
            const scale = lm[2] || 1.0;
            const transform = lm[3] || 0;
            const primary = lm[4] || false;
            const monitors = lm[5] || [];
            
            let w = 1920;
            let h = 1080;
            
            if (monitors.length > 0 && monitors[0][1]) {
                const match = monitors[0][1].match(/(\d+)x(\d+)/);
                if (match) {
                    w = parseInt(match[1], 10);
                    h = parseInt(match[2], 10);
                }
            }

            if (transform === 1 || transform === 3) {
                const tmp = w;
                w = h;
                h = tmp;
            }

            parsed.push({
                x,
                y,
                w: Math.max(200, w / scale),
                h: Math.max(200, h / scale),
                primary,
            });
        }

        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;

        for (const p of parsed) {
            if (p.x < minX) minX = p.x;
            if (p.y < minY) minY = p.y;
            if (p.x + p.w > maxX) maxX = p.x + p.w;
            if (p.y + p.h > maxY) maxY = p.y + p.h;
        }

        let totalW = maxX - minX;
        let totalH = maxY - minY;

        if (totalW <= 0) totalW = 1920;
        if (totalH <= 0) totalH = 1080;

        const margin = 1;
        const scaleX = (width - 2 * margin) / totalW;
        const scaleY = (height - 2 * margin) / totalH;
        const scaleFactor = Math.min(scaleX, scaleY);

        const layoutW = totalW * scaleFactor;
        const layoutH = totalH * scaleFactor;
        const offsetX = margin + (width - 2 * margin - layoutW) / 2;
        const offsetY = margin + (height - 2 * margin - layoutH) / 2;

        for (const p of parsed) {
            const rx = offsetX + (p.x - minX) * scaleFactor;
            const ry = offsetY + (p.y - minY) * scaleFactor;
            const rw = p.w * scaleFactor;
            const rh = p.h * scaleFactor;

            cr.newSubPath();
            const radius = 1.0;
            cr.arc(rx + radius, ry + radius, radius, Math.PI, 1.5 * Math.PI);
            cr.arc(rx + rw - radius, ry + radius, radius, 1.5 * Math.PI, 2 * Math.PI);
            cr.arc(rx + rw - radius, ry + rh - radius, radius, 0, 0.5 * Math.PI);
            cr.arc(rx + radius, ry + rh - radius, radius, 0.5 * Math.PI, Math.PI);
            cr.closePath();

            if (p.primary) {
                cr.setSourceRGBA(0.14, 0.45, 0.82, 0.25);
                cr.fillPreserve();
                cr.setSourceRGBA(0.14, 0.45, 0.82, 0.8);
                cr.setLineWidth(1.0);
                cr.stroke();
            } else {
                cr.setSourceRGBA(0.6, 0.6, 0.6, 0.15);
                cr.fillPreserve();
                cr.setSourceRGBA(0.6, 0.6, 0.6, 0.5);
                cr.setLineWidth(0.8);
                cr.stroke();
            }
        }
    });

    return drawingArea;
}
