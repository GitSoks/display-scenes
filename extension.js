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

import Clutter from 'gi://Clutter';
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
import { ConfigIndex, configsMatch, updateConfigHash } from './config.js'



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
            this._configs = [];
            this._currentConfigs = [];
            this._lastConnectedPhysicalDisplaysStr = '';
            this._configsChangedHandler = this._settings.connect('changed::configs', () => {
                this._onConfigsChanged();
            });

            this._displayConfigSwitcher = new DisplayConfigSwitcher();
            this._displayConfigSwitcher.connect('state-changed', () => {
                this._updateMenu();
            });
            this._nameDialog = new NameDialog();
            this._dialogHandlerId = null;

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

            // Also watch the standalone Steam Big Picture shortcut
            const steamShortcutHandler = this._settings.connect(
                'changed::display-configuration-switcher-shortcut-steam-bigpicture',
                () => this._updateKeyBindings()
            );
            this._shortcutHandlers.push(steamShortcutHandler);

            this._updateKeyBindings();
        }

        _updateKeyBindings() {
            Main.wm.removeKeybinding('display-configuration-switcher-shortcut-next');
            Main.wm.removeKeybinding('display-configuration-switcher-shortcut-previous');
            Main.wm.removeKeybinding('display-configuration-switcher-shortcut-steam-bigpicture');
            for (let i = 0; i < 10; i++) {
                Main.wm.removeKeybinding(`shortcut-${i}`);
            }

            this._addKeyBinding('display-configuration-switcher-shortcut-next', () => {
                this._cycleConfig(true);
            });
            this._addKeyBinding('display-configuration-switcher-shortcut-previous', () => {
                this._cycleConfig(false);
            });
            this._addKeyBinding('display-configuration-switcher-shortcut-steam-bigpicture', () => {
                console.log('[DisplaySwitcher] Steam Big Picture standalone shortcut triggered.');
                this._manageSteam('start');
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
            Main.wm.removeKeybinding('display-configuration-switcher-shortcut-steam-bigpicture');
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

            const activeDisplays = this._displayConfigSwitcher.getPhysicalDisplayInfo();
            if (activeDisplays) {
                const currentConnectedStr = activeDisplays.map(d => d.id[0]).sort().join(',');
                if (this._lastConnectedPhysicalDisplaysStr !== '' && this._lastConnectedPhysicalDisplaysStr !== currentConnectedStr) {
                    // Hotplug event detected
                    this._lastConnectedPhysicalDisplaysStr = currentConnectedStr;

                    if (this._settings.get_boolean('auto-apply-hotplug') && this._displayConfigSwitcher.hasState()) {
                        const currentLayoutConfig = this._displayConfigSwitcher.getMonitorsConfig();
                        if (currentLayoutConfig) {
                            // Find the best matching saved config for this layout
                            const matchingConfig = this._configs.find(c => configsMatch(c, currentLayoutConfig));
                            if (matchingConfig) {
                                console.log(`[DisplaySwitcher] Hotplug detected. Auto-applying matching config: "${matchingConfig[ConfigIndex.NAME]}"`);
                                // Call _onConfig to ensure all extension side-effects (WoL, Audio, Steam) run
                                this._onConfig(matchingConfig, true);
                            }
                        }
                    }
                } else {
                    this._lastConnectedPhysicalDisplaysStr = currentConnectedStr;
                }
            }

            this._filterConfigs();
            this._loadDefaultIfNeeded();
            if (!this._addConfigItems()) { return; }

            this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

            this._addModifyItems();
        }

        _filterConfigs() {
            // We previously filtered configs based on active displays, but this caused
            // issues when displays (like a TV) are turned off and Mutter stops reporting them,
            // making it impossible to select their config (e.g., to trigger WoL or audio switches).
            // Now, we simply make all saved configurations available.
            this._currentConfigs = Array.from(this._configs);
        }

        _loadDefaultIfNeeded() {
            if (this._displayConfigSwitcher.hasState() && !this._lastConfigLoaded && this._currentConfigs.length > 0) {
                this._lastConfigLoaded = true;

                const bootOnStartup = this._settings.get_boolean('boot-on-startup');
                if (!bootOnStartup) return;

                const bootConfigName = this._settings.get_string('boot-startup-config-name');
                let bootConfig = null;

                if (bootConfigName) {
                    bootConfig = this._currentConfigs.find(c => c[ConfigIndex.NAME] === bootConfigName) ?? null;
                }

                if (bootConfig !== null) {
                    this._onConfig(bootConfig, true);
                } else {
                    // "Last Used" selected or named config not found among current displays
                    const lastConfig = this._configs.length > this._lastConfigIndex ? this._configs[this._lastConfigIndex] : null;
                    if (lastConfig !== null && (this._currentConfigs.indexOf(lastConfig) > -1)) {
                        this._onConfig(lastConfig, true);
                    }
                }
            }
        }

        _addConfigItems() {
            this.subtitle = null;
            this.checked = false;
            this._activeConfig = null;

            if (this._configs.length === 0) {
                this._addDummyItem("No configurations saved.");
                return true;
            }

            const currentConfig = this._displayConfigSwitcher.getMonitorsConfig();

            if (currentConfig === null) { return true; }

            let currentConfigFound = false;

            // Load extra config settings once for feature indicator icons
            let extraConfigs = {};
            try {
                extraConfigs = JSON.parse(this._settings.get_string('configs-extra') || '{}');
            } catch (_) {}

            for (let config of this._currentConfigs) {
                const configItem = new PopupMenu.PopupMenuItem(config[ConfigIndex.NAME]);

                configItem.connect('activate', () => {
                    this._onConfig(config);
                });

                // Determine active state early so we can style the thumbnail group
                const isActive = currentConfig !== null &&
                    configsMatch(config, currentConfig);

                // --- Feature indicator icons ---
                const extra = extraConfigs[config[ConfigIndex.NAME]] || {};
                const featureIcons = [];
                // Steam — icon varies by mode
                const _steamMode = extra['steam-mode'];
                if (_steamMode && _steamMode !== 'none') {
                    if (_steamMode === 'start')
                        featureIcons.push({ name: 'input-gaming-symbolic', tooltip: 'Steam: Start Big Picture' });
                    else if (_steamMode === 'exit-bigpicture')
                        featureIcons.push({ name: 'go-home-symbolic', tooltip: 'Steam: Exit Big Picture' });
                    else if (_steamMode === 'stop')
                        featureIcons.push({ name: 'media-playback-stop-symbolic', tooltip: 'Steam: Shutdown' });
                }
                // Audio sink switch
                if (extra['audio-sink'])
                    featureIcons.push({ name: 'audio-card-symbolic', tooltip: 'Switches audio output' });
                if (extra['wol-enabled'] && extra['wol-mac'])
                    featureIcons.push({ name: 'network-wired-symbolic', tooltip: 'Wake-on-LAN' });
                if (extra['webhook-enabled'] && extra['webhook-url'])
                    featureIcons.push({ name: 'network-transmit-symbolic', tooltip: 'Webhook' });

                // Thumbnail always far-left; icons always immediately to its right.
                // Active profile: accent border + subtle blue fill instead of a checkmark.
                const thumbnailGroup = new St.BoxLayout({
                    style: isActive
                        ? 'spacing: 5px; margin-right: 6px; ' +
                          'border: 1px solid rgba(53,132,228,0.75); ' +
                          'border-radius: 4px; ' +
                          'padding: 2px 3px; ' +
                          'background-color: rgba(53,132,228,0.13);'
                        : 'spacing: 5px; margin-right: 6px;',
                    y_align: Clutter.ActorAlign.CENTER,
                });
                thumbnailGroup.add_child(createShellLayoutThumbnail(config, isActive));

                if (featureIcons.length > 0) {
                    // Compact size when 3+ icons to avoid overflowing the row
                    const _iconSize = featureIcons.length >= 3 ? 11 : 14;
                    const _spacing = featureIcons.length >= 3 ? 3 : 4;
                    const iconsBox = new St.BoxLayout({ style: `spacing: ${_spacing}px;` });
                    // ~63% opacity — visible but unobtrusive
                    iconsBox.set_opacity(160);
                    for (const { name } of featureIcons) {
                        iconsBox.add_child(new St.Icon({
                            icon_name: name,
                            icon_size: _iconSize,
                        }));
                    }
                    thumbnailGroup.add_child(iconsBox);
                }

                configItem.insert_child_at_index(thumbnailGroup, 1);

                if (isActive) {
                    // Bold label — no checkmark ornament; the glowing thumbnail is the indicator
                    configItem.label.style = 'font-weight: bold;';
                    this.subtitle = config[ConfigIndex.NAME];
                    this.checked = true;
                    this._activeConfig = config;
                    this._saveLastConfigIndex(this._configs.indexOf(config));
                    currentConfigFound = true;
                }

                this.menu.addMenuItem(configItem);
            }

            // No fallback needed: configsMatch() already ignores color-mode and inactive displays.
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

        async _onConfig(config, isAutoApply = false) {
            const configName = config[ConfigIndex.NAME];
            console.log(`[DisplaySwitcher] _onConfig called with config name: "${configName}", isAutoApply: ${isAutoApply}`);

            const triggerActions = !isAutoApply || this._settings.get_boolean('auto-apply-triggers-actions');

            if (triggerActions) {
                // Early actions (WoL, webhook) — before display switch, don't depend on display state.
                this._triggerConfigActionsEarly(configName);
            }

            // Apply the display layout. We intentionally catch errors here and
            // continue — if the display is already in the correct state the call
            // may throw or be a no-op, but we still want Steam / audio to fire.
            try {
                await this._displayConfigSwitcher.applyMonitorsConfig(
                    config[ConfigIndex.LOGICAL_MONITORS],
                    config[ConfigIndex.PROPERTIES]
                );
                console.log(`[DisplaySwitcher] applyMonitorsConfig succeeded for: "${configName}"`);
            } catch (e) {
                console.warn(`[DisplaySwitcher] applyMonitorsConfig failed for "${configName}": ${e.message ?? e}. Continuing with late actions anyway.`);
            }

            if (triggerActions) {
                // Late actions (Steam, audio) — always run after the display switch
                // attempt, even if it failed (display may already be in target state).
                this._triggerConfigActionsLate(configName);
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

        /**
         * Trigger actions that should run immediately (before the display switch):
         * WoL and webhook. These don't depend on display/audio state.
         */
        _triggerConfigActionsEarly(configName) {
            console.log(`[DisplaySwitcher] _triggerConfigActionsEarly called for: "${configName}"`);
            try {
                let extraConfigs = {};
                try {
                    extraConfigs = JSON.parse(this._settings.get_string('configs-extra') || '{}');
                } catch (e) {
                    extraConfigs = {};
                }
                const extra = extraConfigs[configName];
                if (!extra) return;

                if (extra['webhook-enabled'] && extra['webhook-url']) {
                    this._sendWebhookAsync(extra['webhook-url'], extra['webhook-method'] || 'GET', extra['webhook-payload'] || '');
                }
                if (extra['wol-enabled'] && extra['wol-mac']) {
                    this._sendWOLPacket(extra['wol-mac']);
                }
            } catch (e) {
                console.error(`[DisplaySwitcher] Error in _triggerConfigActionsEarly: ${e}`);
            }
        }

        /**
         * Trigger actions that run AFTER the display switch completes:
         * audio sink switching and Steam.
         *
         * HDMI audio sinks take time to appear in PulseAudio after the display
         * changes. We detect this case and add an extra initial delay before
         * starting the retry loop.
         */
        _triggerConfigActionsLate(configName) {
            console.log(`[DisplaySwitcher] _triggerConfigActionsLate called for: "${configName}"`);
            try {
                let extraConfigs = {};
                try {
                    extraConfigs = JSON.parse(this._settings.get_string('configs-extra') || '{}');
                } catch (e) {
                    extraConfigs = {};
                }
                const extra = extraConfigs[configName];
                if (!extra) return;

                console.log(`[DisplaySwitcher] Late actions for "${configName}": ${JSON.stringify(extra)}`);

                if (extra['steam-mode'] && extra['steam-mode'] !== 'none') {
                    this._manageSteam(extra['steam-mode']);
                }

                if (extra['audio-sink'] || extra['volume-enabled']) {
                    const sinkName = extra['audio-sink'] || '';
                    const volumeEnabled = extra['volume-enabled'] || false;
                    const volumeLevel = extra['volume-level'];
                    console.log(`[DisplaySwitcher] Audio actions found. Sink: "${sinkName}", Vol: ${volumeLevel} (enabled: ${volumeEnabled})`);

                    // For HDMI sinks the device won't be in PulseAudio yet right
                    // after the display switch. NVIDIA HDMI audio can take 5-10s
                    // to appear — use a 4s initial delay before starting the
                    // retry loop so we don't waste early attempts.
                    const isHdmiSink = sinkName.toLowerCase().includes('hdmi');
                    const initialDelay = isHdmiSink ? 4000 : 0;

                    if (initialDelay > 0) {
                        console.log(`[DisplaySwitcher] HDMI sink detected — waiting ${initialDelay}ms before starting audio retry loop.`);
                        GLib.timeout_add(GLib.PRIORITY_DEFAULT, initialDelay, () => {
                            this._applyAudioSettings(sinkName, volumeEnabled, volumeLevel);
                            return GLib.SOURCE_REMOVE;
                        });
                    } else {
                        this._applyAudioSettings(sinkName, volumeEnabled, volumeLevel);
                    }
                }
            } catch (e) {
                console.error(`[DisplaySwitcher] Error in _triggerConfigActionsLate: ${e}`);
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
            console.log(`[DisplaySwitcher] _manageSteam called with action: "${action}"`);

            if (action === 'start') {
                // Use the steam:// URI via xdg-open — this works whether Steam is
                // already running or not, and reliably brings up Big Picture Mode.
                // xdg-open will launch Steam with Big Picture if it isn't running,
                // or switch it to Big Picture if it is already open.
                this._runCommand(['xdg-open', 'steam://open/bigpicture'], 'Open Big Picture via URI');

            } else if (action === 'exit-bigpicture') {
                // Steam has no URI to exit Big Picture mode — steam://open/main only
                // navigates within Big Picture, it doesn't leave it. The reliable
                // approach is to close the Big Picture window (Steam stays in the
                // system tray), then immediately signal it to reopen in desktop mode.
                const exitScript =
                    'if command -v wmctrl >/dev/null 2>&1; then ' +
                        'wmctrl -c "Steam"; ' +
                    'elif command -v xdotool >/dev/null 2>&1; then ' +
                        'xdotool search --classname steam windowclose; ' +
                    'else ' +
                        'xdg-open steam://open/main; ' +
                    'fi; ' +
                    'sleep 0.4 && xdg-open steam://open/games';
                this._runCommand(['bash', '-c', exitScript], 'Exit Big Picture Mode');

            } else if (action === 'stop') {
                // Fully shut down Steam.
                // Try native binary first, then flatpak.
                if (GLib.find_program_in_path('steam')) {
                    this._runCommand(['steam', '-shutdown'], 'Steam shutdown (native)');
                } else if (GLib.find_program_in_path('flatpak')) {
                    this._runCommand(['flatpak', 'kill', 'com.valvesoftware.Steam'], 'Steam shutdown (flatpak)');
                } else {
                    console.warn('[DisplaySwitcher] Steam installation not found for shutdown.');
                }
            }
        }

        /**
         * Run a subprocess and log its outcome. Fire-and-forget.
         */
        _runCommand(argv, label) {
            console.log(`[DisplaySwitcher] Running command (${label}): ${argv.join(' ')}`);
            try {
                let proc = new Gio.Subprocess({
                    argv: argv,
                    flags: Gio.SubprocessFlags.NONE,
                });
                proc.init(null);
                proc.wait_async(null, (obj, res) => {
                    try {
                        obj.wait_finish(res);
                        console.log(`[DisplaySwitcher] Command finished OK: ${label}`);
                    } catch (e) {
                        console.error(`[DisplaySwitcher] Command error (${label}): ${e}`);
                    }
                });
            } catch (e) {
                console.error(`[DisplaySwitcher] Failed to start command (${label}): ${e}`);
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
            // Maximum 24 attempts at 750ms each = up to 18 seconds of polling.
            // NVIDIA HDMI audio can be slow to enumerate after a cold display switch.
            if (attempt >= 24) {
                console.warn(`[DisplaySwitcher] Audio sink "${sinkName}" did not become available after 18 seconds. Forcing switch.`);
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
                                console.log(`[DisplaySwitcher] Audio sink matching "${sinkName}" is not available yet (attempt ${attempt}). Retrying in 750ms...`);
                                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 750, () => {
                                    this._applyAudioSettingsWithRetry(sinkName, volumeEnabled, volumeLevel, attempt + 1);
                                    return GLib.SOURCE_REMOVE;
                                });
                            }
                        } else {
                            console.log(`[DisplaySwitcher] pactl list sinks returned empty or failed. Retrying in 750ms...`);
                            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 750, () => {
                                this._applyAudioSettingsWithRetry(sinkName, volumeEnabled, volumeLevel, attempt + 1);
                                return GLib.SOURCE_REMOVE;
                            });
                        }
                    } catch (e) {
                        console.error(`[DisplaySwitcher] Error finishing list sinks in retry: ${e}`);
                        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 750, () => {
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
                        console.log(`[DisplaySwitcher] pactl set-default-sink completed for: "${sinkName}"`);

                        // Move active playing streams to the new default sink
                        this._moveActiveStreams(sinkName);

                        if (volumeEnabled && volumeLevel !== undefined) {
                            this._setAudioVolume(sinkName, volumeLevel);
                        }

                        // PipeWire sometimes re-enumerates the HDMI device and resets
                        // the default sink back to the previous one after it finishes
                        // initialising. Run two verification passes:
                        //   Pass 1: 1.5s after set  — catches quick resets
                        //   Pass 2: 4s after set    — catches slow PipeWire finalisations
                        const isHdmi = sinkName.toLowerCase().includes('hdmi');
                        const verify1Delay = isHdmi ? 1500 : 800;
                        const verify2Delay = isHdmi ? 4000 : 2000;
                        GLib.timeout_add(GLib.PRIORITY_DEFAULT, verify1Delay, () => {
                            this._verifyAndReapplyDefaultSink(sinkName, volumeEnabled, volumeLevel);
                            return GLib.SOURCE_REMOVE;
                        });
                        GLib.timeout_add(GLib.PRIORITY_DEFAULT, verify2Delay, () => {
                            this._verifyAndReapplyDefaultSink(sinkName, volumeEnabled, volumeLevel);
                            return GLib.SOURCE_REMOVE;
                        });
                    } catch (e) {
                        console.error(`[DisplaySwitcher] Failed to set default sink: ${e}`);
                    }
                });
            } catch (e) {
                console.error(`[DisplaySwitcher] Failed to start pactl set-default-sink: ${e}`);
            }
        }

        /**
         * Check whether the current PulseAudio default sink matches `expectedSink`.
         * If PipeWire has reset it (common during HDMI device enumeration), re-apply
         * the desired sink and move streams again.
         */
        _verifyAndReapplyDefaultSink(expectedSink, volumeEnabled, volumeLevel) {
            console.log(`[DisplaySwitcher] _verifyAndReapplyDefaultSink: verifying default is "${expectedSink}"`);
            try {
                let proc = new Gio.Subprocess({
                    argv: ['pactl', 'get-default-sink'],
                    flags: Gio.SubprocessFlags.STDOUT_PIPE,
                });
                proc.init(null);
                proc.communicate_utf8_async(null, null, (obj, res) => {
                    try {
                        let [success, stdout] = obj.communicate_utf8_finish(res);
                        if (success && stdout) {
                            const currentDefault = stdout.trim();
                            // Accept if the current default matches or contains the expected
                            // sink name (handles cases where the exact name differed slightly).
                            const matches = currentDefault === expectedSink ||
                                            currentDefault.includes(expectedSink) ||
                                            expectedSink.includes(currentDefault);
                            if (!matches) {
                                console.warn(`[DisplaySwitcher] Default sink was reset to "${currentDefault}" (expected "${expectedSink}") — re-applying.`);
                                // Re-apply sink
                                this._runPactl(['pactl', 'set-default-sink', expectedSink], () => {
                                    this._moveActiveStreams(expectedSink);
                                    if (volumeEnabled && volumeLevel !== undefined) {
                                        this._setAudioVolume(expectedSink, volumeLevel);
                                    }
                                });
                            } else {
                                console.log(`[DisplaySwitcher] Default sink is correct: "${currentDefault}".`);
                                // Ensure streams are on the right sink even if default was correct
                                this._moveActiveStreams(expectedSink);
                            }
                        }
                    } catch (e) {
                        console.error(`[DisplaySwitcher] Error in _verifyAndReapplyDefaultSink: ${e}`);
                    }
                });
            } catch (e) {
                console.error(`[DisplaySwitcher] Failed to start pactl get-default-sink: ${e}`);
            }
        }

        /**
         * Run a pactl command and call `onDone` when it completes successfully.
         */
        _runPactl(argv, onDone) {
            try {
                let proc = new Gio.Subprocess({
                    argv: argv,
                    flags: Gio.SubprocessFlags.NONE,
                });
                proc.init(null);
                proc.wait_async(null, (obj, res) => {
                    try {
                        obj.wait_finish(res);
                        if (onDone) onDone();
                    } catch (e) {
                        console.error(`[DisplaySwitcher] pactl command failed (${argv.join(' ')}): ${e}`);
                    }
                });
            } catch (e) {
                console.error(`[DisplaySwitcher] Failed to start pactl command: ${e}`);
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

function createShellLayoutThumbnail(config, isActive = false) {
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
                if (isActive) {
                    cr.setSourceRGBA(0.21, 0.52, 0.89, 0.45);
                    cr.fillPreserve();
                    cr.setSourceRGBA(0.21, 0.52, 0.89, 1.0);
                    cr.setLineWidth(1.5);
                } else {
                    cr.setSourceRGBA(0.14, 0.45, 0.82, 0.25);
                    cr.fillPreserve();
                    cr.setSourceRGBA(0.14, 0.45, 0.82, 0.8);
                    cr.setLineWidth(1.0);
                }
                cr.stroke();
            } else {
                if (isActive) {
                    cr.setSourceRGBA(0.34, 0.63, 0.95, 0.2);
                    cr.fillPreserve();
                    cr.setSourceRGBA(0.34, 0.63, 0.95, 0.8);
                    cr.setLineWidth(1.0);
                } else {
                    cr.setSourceRGBA(0.6, 0.6, 0.6, 0.15);
                    cr.fillPreserve();
                    cr.setSourceRGBA(0.6, 0.6, 0.6, 0.5);
                    cr.setLineWidth(0.8);
                }
                cr.stroke();
            }
        }
    });

    return drawingArea;
}
