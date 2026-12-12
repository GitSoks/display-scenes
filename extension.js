/*
extension.js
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

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';
import Cairo from 'gi://cairo';

import { Extension, gettext as _ } from 'resource:///org/gnome/shell/extensions/extension.js';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as QuickSettings from 'resource:///org/gnome/shell/ui/quickSettings.js';

import { DisplayConfigSwitcher } from './dbus.js';
import { NameDialog } from './dialog.js';
import {
    ConfigIndex,
    configsMatch,
    getConfigSummary,
    getMissingConnectors,
    parseExtraConfigs,
    updateConfigHash,
} from './config.js';

/** Webhook URLs often carry secrets (tokens, webhook ids): log only scheme and host. */
function redactUrl(url) {
    const m = /^(https?:\/\/[^/?#]+)/i.exec(url);
    return m ? `${m[1]}/…` : '<url>';
}

Gio._promisify(Gio.Subprocess.prototype, 'wait_check_async');
Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async');

const DisplayConfigQuickMenuToggle = GObject.registerClass(
class DisplayConfigQuickMenuToggle extends QuickSettings.QuickMenuToggle {
    _init(extension) {
        super._init({
            title: _('Displays'),
            iconName: 'video-display-symbolic',
            toggleMode: false,
        });

        this.menu.setHeader('video-display-symbolic', _('Display Scenes'));

        this._extension = extension;
        this._settings = this._extension.getSettings();
        this._destroyed = false;
        this._cancellable = new Gio.Cancellable();

        this._lastConfigIndex = this._settings.get_uint('last-config-index');
        this._lastConfigLoaded = false;
        this._configs = [];
        this._currentConfigs = [];
        this._lastConnectedPhysicalDisplaysStr = '';

        this._switchGeneration = 0;
        this._isApplyingConfig = false;
        this._hotplugSuppressUntil = 0;
        this._lastAppliedConfigName = null;
        this._switchingConfigName = null;
        this._switchingStatus = null;

        this._switchTimers = new Set();
        this._audioTimers = new Set();
        this._registeredKeybindings = new Set();
        this._waitForDisplayResolve = null;

        this._configsChangedHandler = this._settings.connect('changed::configs', () => {
            this._onConfigsChanged();
        });

        this._displayConfigSwitcher = new DisplayConfigSwitcher();
        this._stateChangedHandler = this._displayConfigSwitcher.connect('state-changed', () => {
            this._onDisplayStateChanged();
        });

        this._nameDialog = new NameDialog();
        this._dialogHandlerId = null;

        this.connect('clicked', () => this._onClicked());

        this._onConfigsChanged();

        this._extraChangedHandler = this._settings.connect('changed::configs-extra', () => {
            this._updateKeyBindings();
            this._updateMenu();
        });

        this._shortcutsEnabledHandler = this._settings.connect(
            'changed::display-configuration-switcher-shortcuts-enabled',
            () => this._updateKeyBindings()
        );

        this._shortcutHandlers = [];
        const shortcutKeys = [
            'display-configuration-switcher-shortcut-next',
            'display-configuration-switcher-shortcut-previous',
            'display-configuration-switcher-shortcut-steam-bigpicture',
        ];
        for (let i = 0; i < 10; i++) {
            shortcutKeys.push(`shortcut-${i}`);
        }
        for (const key of shortcutKeys) {
            const handler = this._settings.connect(`changed::${key}`, () => {
                this._updateKeyBindings();
            });
            this._shortcutHandlers.push(handler);
        }

        this._updateKeyBindings();
    }

    _addTimer(set, delayMs, callback) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
            set.delete(id);
            if (this._destroyed) return GLib.SOURCE_REMOVE;
            return callback();
        });
        set.add(id);
        return id;
    }

    _clearTimerSet(set) {
        for (const id of set) {
            GLib.source_remove(id);
        }
        set.clear();
    }

    _removeAllKeybindings() {
        for (const key of this._registeredKeybindings) {
            Main.wm.removeKeybinding(key);
        }
        this._registeredKeybindings.clear();
    }

    _updateKeyBindings() {
        if (this._destroyed) return;

        this._removeAllKeybindings();

        if (!this._settings.get_boolean('display-configuration-switcher-shortcuts-enabled')) {
            return;
        }

        this._addKeyBinding('display-configuration-switcher-shortcut-next', () => {
            this._cycleConfig(true);
        });
        this._addKeyBinding('display-configuration-switcher-shortcut-previous', () => {
            this._cycleConfig(false);
        });
        this._addKeyBinding('display-configuration-switcher-shortcut-steam-bigpicture', () => {
            console.log('[DisplayScenes] Steam Big Picture standalone shortcut triggered.');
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
        const accel = this._settings.get_strv(key);
        if (!accel || !accel.some(a => a && a.trim() !== '')) {
            return;
        }
        try {
            const action = Main.wm.addKeybinding(
                key,
                this._settings,
                Meta.KeyBindingFlags.NONE,
                Shell.ActionMode.NORMAL,
                handler
            );
            if (action !== Meta.KeyBindingAction.NONE) {
                this._registeredKeybindings.add(key);
            }
        } catch (e) {
            console.warn(`[DisplayScenes] Failed to register keybinding "${key}": ${e}`);
        }
    }

    destroy() {
        this._destroyed = true;

        if (this._waitForDisplayResolve) {
            this._waitForDisplayResolve(false);
            this._waitForDisplayResolve = null;
        }

        this._clearTimerSet(this._switchTimers);
        this._clearTimerSet(this._audioTimers);

        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }

        if (this._displayConfigSwitcher) {
            if (this._stateChangedHandler) {
                this._displayConfigSwitcher.disconnect(this._stateChangedHandler);
                this._stateChangedHandler = null;
            }
            this._displayConfigSwitcher.disconnectSignals();
        }

        if (this._settings) {
            if (this._configsChangedHandler) {
                this._settings.disconnect(this._configsChangedHandler);
                this._configsChangedHandler = null;
            }
            if (this._extraChangedHandler) {
                this._settings.disconnect(this._extraChangedHandler);
                this._extraChangedHandler = null;
            }
            if (this._shortcutsEnabledHandler) {
                this._settings.disconnect(this._shortcutsEnabledHandler);
                this._shortcutsEnabledHandler = null;
            }
            if (this._shortcutHandlers) {
                for (const h of this._shortcutHandlers) {
                    this._settings.disconnect(h);
                }
                this._shortcutHandlers = [];
            }
        }

        if (this._nameDialog) {
            if (this._dialogHandlerId) {
                this._nameDialog.disconnect(this._dialogHandlerId);
                this._dialogHandlerId = null;
            }
            this._nameDialog.destroy();
            this._nameDialog = null;
        }

        this._removeAllKeybindings();
        this._settings = null;

        super.destroy();
    }

    _onConfigsChanged() {
        if (this._destroyed) return;
        this._configs = this._settings.get_value('configs').deepUnpack();
        for (const config of this._configs) {
            updateConfigHash(config);
        }
        this._filterConfigs();
        this._updateMenu();
    }

    _onDisplayStateChanged() {
        if (this._destroyed) return;

        // If a switch is waiting for a display to come online, notify the waiter
        if (this._waitForDisplayResolve) {
            this._waitForDisplayResolve(true);
        }

        const activeDisplays = this._displayConfigSwitcher.getPhysicalDisplayInfo();
        if (activeDisplays) {
            const currentConnectedStr = activeDisplays
                .map(d => d.id.join(':'))
                .sort()
                .join('|');

            const isHotplug =
                this._lastConnectedPhysicalDisplaysStr !== '' &&
                this._lastConnectedPhysicalDisplaysStr !== currentConnectedStr;

            this._lastConnectedPhysicalDisplaysStr = currentConnectedStr;

            const now = GLib.get_monotonic_time();
            const suppressed = this._isApplyingConfig || now < this._hotplugSuppressUntil;

            if (isHotplug && !suppressed && this._settings.get_boolean('auto-apply-hotplug')) {
                const currentLayoutConfig = this._displayConfigSwitcher.getMonitorsConfig();
                if (currentLayoutConfig) {
                    const matchingConfig = this._findBestMatchingConfig(currentLayoutConfig);
                    if (matchingConfig && matchingConfig[ConfigIndex.NAME] !== this._lastAppliedConfigName) {
                        console.log(`[DisplayScenes] Hotplug detected. Auto-applying matching config: "${matchingConfig[ConfigIndex.NAME]}"`);
                        this._onConfig(matchingConfig, true);
                    }
                }
            }
        }

        this._loadDefaultIfNeeded();
        this._updateMenu();
    }

    _findBestMatchingConfig(currentLayoutConfig) {
        const matches = this._configs.filter(c => configsMatch(c, currentLayoutConfig));
        if (matches.length === 0) return null;
        if (matches.length === 1) return matches[0];

        // Prefer the most recently used config if multiple share the same display layout
        const lastConfig = this._configs[this._lastConfigIndex];
        if (lastConfig && matches.includes(lastConfig)) {
            return lastConfig;
        }
        return matches[0];
    }

    _addDummyItem(message) {
        const item = new PopupMenu.PopupMenuItem(message, { reactive: false, can_focus: false });
        item.label.get_clutter_text().set_line_wrap(true);
        this.menu.addMenuItem(item);
    }

    _updateMenu() {
        if (this._destroyed) return;
        this.menu.removeAll();

        this._filterConfigs();
        this._addConfigItems();
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._addModifyItems();
    }

    _filterConfigs() {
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
            if (bootConfig === null) {
                const lastConfig = this._configs.length > this._lastConfigIndex ? this._configs[this._lastConfigIndex] : null;
                if (lastConfig !== null && this._currentConfigs.includes(lastConfig)) {
                    bootConfig = lastConfig;
                }
            }

            if (bootConfig !== null) {
                const currentConfig = this._displayConfigSwitcher.getMonitorsConfig();
                if (currentConfig && configsMatch(bootConfig, currentConfig)) {
                    // Already in the desired startup layout — avoid unnecessary flicker
                    this._lastAppliedConfigName = bootConfig[ConfigIndex.NAME];
                    return;
                }
                this._onConfig(bootConfig, true);
            }
        }
    }

    _addConfigItems() {
        this.subtitle = this._switchingStatus || null;
        this.checked = false;
        this._activeConfig = null;

        const currentConfig = this._displayConfigSwitcher.getMonitorsConfig();
        const connectedConnectors = this._displayConfigSwitcher.getConnectedConnectors();
        const currentSummary = currentConfig ? getConfigSummary(currentConfig, true) : '';

        this.menu.setHeader(
            'video-display-symbolic',
            _('Display Scenes'),
            this._switchingStatus || currentSummary || null
        );

        if (this._configs.length === 0) {
            this._addDummyItem(_('No saved scenes yet. Click "Save Current Layout" below to add one.'));
            return;
        }

        const extraConfigs = parseExtraConfigs(this._settings);

        for (const config of this._currentConfigs) {
            const configName = config[ConfigIndex.NAME];
            const isActive = currentConfig !== null && configsMatch(config, currentConfig);
            const missingConnectors = this._displayConfigSwitcher.hasState()
                ? getMissingConnectors(config, connectedConnectors)
                : [];
            const isOffline = !isActive && missingConnectors.length > 0;
            const isSwitchingThis = this._switchingConfigName === configName;

            const item = new PopupMenu.PopupBaseMenuItem({
                style_class: 'dcs-menu-row',
            });
            item.connect('activate', () => {
                this._onConfig(config);
            });

            // 1. Left: Layout thumbnail in clean frame
            const frameClass = isActive
                ? 'dcs-thumb-frame-active'
                : (isOffline ? 'dcs-thumb-frame-offline' : 'dcs-thumb-frame');
            const thumbFrame = new St.BoxLayout({
                style_class: frameClass,
                y_align: Clutter.ActorAlign.CENTER,
            });
            thumbFrame.add_child(createShellLayoutThumbnail(config, isActive, isOffline));
            item.add_child(thumbFrame);

            // 2. Center: Title + Badges + Compact Mode Summary
            const textBox = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                style_class: 'dcs-text-box',
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            });

            const titleRow = new St.BoxLayout({
                style_class: 'dcs-title-row',
                y_align: Clutter.ActorAlign.CENTER,
            });
            titleRow.add_child(new St.Label({
                text: configName,
                style_class: isActive ? 'dcs-profile-title-active' : 'dcs-profile-title',
                y_align: Clutter.ActorAlign.CENTER,
            }));

            if (isSwitchingThis) {
                titleRow.add_child(new St.Label({
                    text: _('Switching…'),
                    style_class: 'dcs-badge dcs-badge-busy',
                    y_align: Clutter.ActorAlign.CENTER,
                }));
            } else if (isOffline) {
                titleRow.add_child(new St.Label({
                    text: _('Offline'),
                    style_class: 'dcs-badge dcs-badge-offline',
                    y_align: Clutter.ActorAlign.CENTER,
                }));
            }

            textBox.add_child(titleRow);

            const summary = getConfigSummary(config, true);
            if (summary) {
                textBox.add_child(new St.Label({
                    text: summary,
                    style_class: 'dcs-profile-subtitle',
                }));
            }

            item.add_child(textBox);

            // 3. Right: Feature icons + Active checkmark (aligned across rows)
            const suffixBox = new St.BoxLayout({
                style_class: 'dcs-suffix-box',
                y_align: Clutter.ActorAlign.CENTER,
            });

            const extra = extraConfigs[configName] || {};
            const featureIconNames = [];
            const steamMode = extra['steam-mode'];
            if (steamMode === 'start') {
                featureIconNames.push('input-gaming-symbolic');
            } else if (steamMode === 'exit-bigpicture') {
                featureIconNames.push('go-home-symbolic');
            } else if (steamMode === 'stop') {
                featureIconNames.push('media-playback-stop-symbolic');
            }
            if (extra['audio-sink']) {
                featureIconNames.push('audio-card-symbolic');
            }
            if (extra['wol-enabled'] && extra['wol-mac']) {
                featureIconNames.push('network-wired-symbolic');
            }
            if (extra['webhook-enabled'] && extra['webhook-url']) {
                featureIconNames.push('network-transmit-symbolic');
            }

            if (featureIconNames.length > 0) {
                const iconsBox = new St.BoxLayout({
                    style_class: isActive ? 'dcs-feature-icons-active' : 'dcs-feature-icons',
                    y_align: Clutter.ActorAlign.CENTER,
                });
                for (const iconName of featureIconNames) {
                    iconsBox.add_child(new St.Icon({
                        icon_name: iconName,
                        icon_size: 13,
                    }));
                }
                suffixBox.add_child(iconsBox);
            }

            if (isActive) {
                suffixBox.add_child(new St.Icon({
                    icon_name: 'object-select-symbolic',
                    icon_size: 15,
                    style_class: 'dcs-active-check',
                }));
                if (!this._switchingStatus) {
                    this.subtitle = configName;
                }
                this.checked = true;
                this._activeConfig = config;
                const idx = this._configs.indexOf(config);
                if (idx >= 0) {
                    this._saveLastConfigIndex(idx);
                }
            } else {
                suffixBox.add_child(new St.Widget({ width: 15, height: 15 }));
            }

            item.add_child(suffixBox);
            this.menu.addMenuItem(item);
        }

        if (!this.checked && !this._switchingStatus && currentConfig !== null) {
            this.subtitle = _('Custom');
        }
    }

    _addModifyItems() {
        const addConfigItem = new PopupMenu.PopupImageMenuItem(_('Save Current Layout…'), 'list-add-symbolic');
        addConfigItem.connect('activate', () => {
            this._onAddConfig();
        });
        this.menu.addMenuItem(addConfigItem);

        const preferencesItem = new PopupMenu.PopupImageMenuItem(_('Preferences'), 'preferences-system-symbolic');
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
        if (this._lastConfigIndex !== i) {
            this._lastConfigIndex = i;
            this._settings.set_uint('last-config-index', i);
        }
    }

    _onClicked() {
        this._cycleConfig(true);
    }

    _cycleConfig(forward) {
        const nConfigs = this._currentConfigs.length;
        if (nConfigs === 0) return;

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

    _waitForMissingConnectors(config, timeoutMs, gen) {
        return new Promise((resolve) => {
            if (this._destroyed || gen !== this._switchGeneration) {
                resolve(false);
                return;
            }

            const connected = this._displayConfigSwitcher.getConnectedConnectors();
            if (getMissingConnectors(config, connected).length === 0) {
                resolve(true);
                return;
            }

            let finished = false;
            const finish = (ok) => {
                if (finished) return;
                finished = true;
                this._waitForDisplayResolve = null;
                resolve(ok);
            };

            this._waitForDisplayResolve = () => {
                if (this._destroyed || gen !== this._switchGeneration) {
                    finish(false);
                    return;
                }
                const nowConnected = this._displayConfigSwitcher.getConnectedConnectors();
                if (getMissingConnectors(config, nowConnected).length === 0) {
                    finish(true);
                }
            };

            this._addTimer(this._switchTimers, timeoutMs, () => {
                finish(false);
                return GLib.SOURCE_REMOVE;
            });
        });
    }

    async _onConfig(config, isAutoApply = false) {
        if (this._destroyed || !config) return;

        const gen = ++this._switchGeneration;
        this._clearTimerSet(this._switchTimers);
        this._clearTimerSet(this._audioTimers);
        if (this._waitForDisplayResolve) {
            this._waitForDisplayResolve(false);
            this._waitForDisplayResolve = null;
        }

        const configName = config[ConfigIndex.NAME];
        console.log(`[DisplayScenes] _onConfig called: "${configName}" (isAutoApply=${isAutoApply}, gen=${gen})`);

        const triggerActions = !isAutoApply || this._settings.get_boolean('auto-apply-triggers-actions');
        const extraConfigs = parseExtraConfigs(this._settings);
        const extra = extraConfigs[configName] || {};
        const hasWakeAction = triggerActions && (
            (extra['wol-enabled'] && extra['wol-mac']) ||
            (extra['webhook-enabled'] && extra['webhook-url'])
        );

        this._isApplyingConfig = true;
        this._switchingConfigName = configName;
        this._switchingStatus = _('Applying…');
        this._updateMenu();

        try {
            if (triggerActions) {
                this._triggerConfigActionsEarly(configName, extra);
            }

            // If target displays are currently offline and we just sent a Wake-on-LAN / Webhook,
            // wait briefly for Mutter to detect the display powering on.
            if (this._displayConfigSwitcher.hasState()) {
                const missing = getMissingConnectors(config, this._displayConfigSwitcher.getConnectedConnectors());
                if (missing.length > 0 && hasWakeAction) {
                    console.log(`[DisplayScenes] Waiting up to 10s for offline display(s): ${missing.join(', ')}`);
                    this._switchingStatus = _('Waiting for display…');
                    this._updateMenu();
                    await this._waitForMissingConnectors(config, 10000, gen);
                    if (this._destroyed || gen !== this._switchGeneration) return;
                }
            }

            let applyError = null;
            try {
                await this._displayConfigSwitcher.applyMonitorsConfig(
                    config[ConfigIndex.LOGICAL_MONITORS],
                    config[ConfigIndex.PROPERTIES]
                );
                console.log(`[DisplayScenes] applyMonitorsConfig succeeded for: "${configName}"`);
            } catch (e) {
                applyError = e;
                console.warn(`[DisplayScenes] applyMonitorsConfig failed for "${configName}": ${e.message ?? e}`);
            }

            if (this._destroyed || gen !== this._switchGeneration) return;

            if (applyError) {
                await this._displayConfigSwitcher.refreshState();
                if (this._destroyed || gen !== this._switchGeneration) return;

                const currentNow = this._displayConfigSwitcher.getMonitorsConfig();
                if (!currentNow || !configsMatch(config, currentNow)) {
                    const missingAfter = getMissingConnectors(config, this._displayConfigSwitcher.getConnectedConnectors());
                    if (!isAutoApply) {
                        if (missingAfter.length > 0) {
                            Main.notifyError(
                                _('Display Scenes'),
                                _(`Could not apply "${configName}": display ${missingAfter.join(', ')} is not connected.`)
                            );
                        } else {
                            Main.notifyError(
                                _('Display Scenes'),
                                _(`Failed to apply "${configName}": ${applyError.message ?? applyError}`)
                            );
                        }
                    }
                }
            } else {
                await this._displayConfigSwitcher.refreshState();
                if (this._destroyed || gen !== this._switchGeneration) return;
            }

            this._lastAppliedConfigName = configName;
            this._hotplugSuppressUntil = GLib.get_monotonic_time() + 2_500_000;

            if (triggerActions) {
                this._triggerConfigActionsLate(configName, extra, gen);
            }
        } finally {
            if (!this._destroyed && gen === this._switchGeneration) {
                this._isApplyingConfig = false;
                this._switchingConfigName = null;
                this._switchingStatus = null;
                this._updateMenu();
            }
        }
    }

    _switchToShortcutConfig(keyName) {
        const extraConfigs = parseExtraConfigs(this._settings);

        let targetConfigName = null;
        for (const [name, extra] of Object.entries(extraConfigs)) {
            if (extra && extra['shortcut-key'] === keyName) {
                targetConfigName = name;
                break;
            }
        }

        if (!targetConfigName) return;

        const config = this._configs.find(c => c[ConfigIndex.NAME] === targetConfigName);
        if (config) {
            this._onConfig(config);
        }
    }

    _triggerConfigActionsEarly(configName, extra) {
        console.log(`[DisplayScenes] _triggerConfigActionsEarly called for: "${configName}"`);
        try {
            if (!extra) return;

            if (extra['webhook-enabled'] && extra['webhook-url']) {
                this._sendWebhookAsync(
                    extra['webhook-url'],
                    extra['webhook-method'] || 'GET',
                    extra['webhook-payload'] || ''
                );
            }
            if (extra['wol-enabled'] && extra['wol-mac']) {
                this._sendWOLPacket(extra['wol-mac']);
            }
        } catch (e) {
            console.error(`[DisplayScenes] Error in _triggerConfigActionsEarly: ${e}`);
        }
    }

    _triggerConfigActionsLate(configName, extra, gen) {
        console.log(`[DisplayScenes] _triggerConfigActionsLate called for: "${configName}"`);
        try {
            if (!extra) return;

            if (extra['steam-mode'] && extra['steam-mode'] !== 'none') {
                this._manageSteam(extra['steam-mode']);
            }

            if (extra['audio-sink'] || extra['volume-enabled']) {
                const sinkName = extra['audio-sink'] || '';
                const sinkDesc = extra['audio-sink-desc'] || '';
                const volumeEnabled = extra['volume-enabled'] || false;
                const volumeLevel = extra['volume-level'];

                console.log(`[DisplayScenes] Audio actions: sink="${sinkName}" (${sinkDesc}), vol=${volumeLevel} (enabled=${volumeEnabled})`);
                this._applyAudioSettings(sinkName, sinkDesc, volumeEnabled, volumeLevel, gen);
            }
        } catch (e) {
            console.error(`[DisplayScenes] Error in _triggerConfigActionsLate: ${e}`);
        }
    }

    _sendWebhookAsync(url, method, payload) {
        const trimmedUrl = (url || '').trim();
        if (!trimmedUrl || (!trimmedUrl.startsWith('http://') && !trimmedUrl.startsWith('https://'))) {
            console.warn('[DisplayScenes] Ignoring invalid webhook URL (must start with http:// or https://)');
            return;
        }

        const argv = [
            'curl',
            '-sS',
            '--fail-with-body',
            '--connect-timeout', '5',
            '--max-time', '10',
            '-o', '/dev/null',
        ];
        if (method) {
            argv.push('-X', method);
        }
        if ((method === 'POST' || method === 'PUT') && payload) {
            const trimmedPayload = payload.trim();
            if (trimmedPayload.startsWith('{') || trimmedPayload.startsWith('[')) {
                argv.push('-H', 'Content-Type: application/json');
            }
            argv.push('--data-raw', payload);  // not -d: a leading '@' would make curl read a local file
        }
        argv.push(trimmedUrl);

        try {
            const proc = new Gio.Subprocess({
                argv,
                flags: Gio.SubprocessFlags.STDERR_PIPE,
            });
            proc.init(this._cancellable);
            proc.communicate_utf8_async(null, this._cancellable, (obj, res) => {
                try {
                    const [, , stderr] = obj.communicate_utf8_finish(res);
                    if (!obj.get_successful()) {
                        console.warn(`[DisplayScenes] Webhook (${method} ${redactUrl(trimmedUrl)}) exited with status ${obj.get_exit_status()}: ${stderr?.trim() || 'no details'}`);
                    } else {
                        console.log(`[DisplayScenes] Webhook succeeded: ${method} ${redactUrl(trimmedUrl)}`);
                    }
                } catch (e) {
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                        console.error(`[DisplayScenes] Webhook error: ${e}`);
                    }
                }
            });
        } catch (e) {
            console.error(`[DisplayScenes] Failed to launch curl: ${e}`);
        }
    }

    _sendWOLPacket(macAddress) {
        if (!macAddress) return;
        const cleanMac = macAddress.trim().replace(/[:-]/g, '');
        if (!/^[0-9a-fA-F]{12}$/.test(cleanMac)) {
            console.warn(`[DisplayScenes] Invalid Wake-on-LAN MAC address: "${macAddress}"`);
            return;
        }

        try {
            const macBytes = new Uint8Array(6);
            for (let i = 0; i < 6; i++) {
                macBytes[i] = parseInt(cleanMac.slice(i * 2, i * 2 + 2), 16);
            }

            const packet = new Uint8Array(102);
            packet.fill(0xff, 0, 6);
            for (let i = 0; i < 16; i++) {
                packet.set(macBytes, 6 + i * 6);
            }

            const socket = new Gio.Socket({
                family: Gio.SocketFamily.IPV4,
                type: Gio.SocketType.DATAGRAM,
                protocol: Gio.SocketProtocol.UDP,
            });
            socket.init(null);
            socket.set_broadcast(true);

            const addr = Gio.InetSocketAddress.new_from_string('255.255.255.255', 9);
            socket.send_to(addr, packet, null);
            socket.close();
            console.log(`[DisplayScenes] Sent Wake-on-LAN magic packet`);
        } catch (e) {
            console.error(`[DisplayScenes] Failed to send WOL packet: ${e}`);
        }
    }

    _onAddConfig() {
        const currentConfig = this._displayConfigSwitcher.getMonitorsConfig();
        const summary = currentConfig ? getConfigSummary(currentConfig, false) : '';

        this._nameDialog.setHeading(_('Save Display Configuration'));
        this._nameDialog.setMessage(summary ? `${_('Current layout:')} ${summary}` : _('Enter a name for the current configuration.'));
        this._nameDialog.setName('');
        this._nameDialog.setValidator((name) => {
            if (this._configs.some(c => c[ConfigIndex.NAME] === name)) {
                return _('A configuration with this name already exists.');
            }
            return null;
        });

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

        if (!this._nameDialog.isValid()) return;

        const name = this._nameDialog.getName();
        if (!name) return;

        const currentConfig = this._displayConfigSwitcher.getMonitorsConfig();
        if (!currentConfig) return;

        currentConfig[ConfigIndex.NAME] = name;
        this._configs.push(currentConfig);
        this._saveConfigs();
        this._updateMenu();
    }

    _manageSteam(action) {
        console.log(`[DisplayScenes] _manageSteam action: "${action}"`);

        if (action === 'start') {
            this._runCommand(['xdg-open', 'steam://open/bigpicture'], 'Open Big Picture via URI');
        } else if (action === 'exit-bigpicture') {
            const exitScript =
                'if command -v wmctrl >/dev/null 2>&1; then ' +
                    'wmctrl -c "Steam" 2>/dev/null || true; ' +
                'elif command -v xdotool >/dev/null 2>&1; then ' +
                    'xdotool search --classname steam windowclose 2>/dev/null || true; ' +
                'fi; ' +
                'sleep 0.4 && xdg-open steam://open/games';
            this._runCommand(['bash', '-c', exitScript], 'Exit Big Picture Mode');
        } else if (action === 'stop') {
            if (GLib.find_program_in_path('steam')) {
                this._runCommand(['steam', '-shutdown'], 'Steam shutdown (native)');
            } else if (GLib.find_program_in_path('flatpak')) {
                this._runCommand(['flatpak', 'kill', 'com.valvesoftware.Steam'], 'Steam shutdown (flatpak)');
            } else {
                console.warn('[DisplayScenes] Steam installation not found for shutdown.');
            }
        }
    }

    _runCommand(argv, label) {
        console.log(`[DisplayScenes] Running command (${label}): ${argv.join(' ')}`);
        try {
            const proc = new Gio.Subprocess({
                argv,
                flags: Gio.SubprocessFlags.NONE,
            });
            proc.init(this._cancellable);
            proc.wait_check_async(this._cancellable, (obj, res) => {
                try {
                    obj.wait_check_finish(res);
                    console.log(`[DisplayScenes] Command finished OK: ${label}`);
                } catch (e) {
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                        console.error(`[DisplayScenes] Command error (${label}): ${e}`);
                    }
                }
            });
        } catch (e) {
            console.error(`[DisplayScenes] Failed to start command (${label}): ${e}`);
        }
    }

    _applyAudioSettings(sinkName, sinkDesc, volumeEnabled, volumeLevel, gen) {
        if (this._destroyed || gen !== this._switchGeneration) return;

        if (!sinkName) {
            if (volumeEnabled && volumeLevel !== undefined) {
                this._setAudioVolume('@DEFAULT_SINK@', volumeLevel);
            }
            return;
        }

        // Brief 250ms settle so PipeWire/Mutter finish starting HDMI enumeration,
        // then check immediately and retry every 600ms if not enumerated yet.
        this._addTimer(this._audioTimers, 250, () => {
            if (gen === this._switchGeneration) {
                this._applyAudioSettingsWithRetry(sinkName, sinkDesc, volumeEnabled, volumeLevel, 0, gen);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _isSinkAvailable(sinkObj) {
        if (!sinkObj.ports || sinkObj.ports.length === 0) return true;
        return sinkObj.ports.some(p => p.availability !== 'not available');
    }

    _extractMonitorTag(str) {
        if (!str) return null;
        const m = str.match(/\[([^\]]+)\]\s*$/);
        return m ? m[1].trim().toLowerCase() : null;
    }

    _findBestMatchingSink(targetSink, targetDesc, availableSinks, allowMismatchedTagFallback = false) {
        if (!targetSink || !availableSinks || availableSinks.length === 0) return null;

        const targetMonitorTag = this._extractMonitorTag(targetDesc);
        const tagMatchesTarget = (sink) => {
            if (!targetMonitorTag) return true;
            const tag = this._extractMonitorTag(sink.description);
            return !tag || tag === targetMonitorTag;
        };

        // 1. Exact sink name match (prefer available port & matching monitor tag)
        const exactMatches = availableSinks.filter(s => s.name === targetSink);
        if (exactMatches.length > 0) {
            const availExact = exactMatches.find(s => this._isSinkAvailable(s));
            if (availExact) {
                if (tagMatchesTarget(availExact)) {
                    return availExact;
                }
                const tagMatch = availableSinks.find(s =>
                    this._isSinkAvailable(s) &&
                    this._extractMonitorTag(s.description) === targetMonitorTag
                );
                if (tagMatch) return tagMatch;
                if (!allowMismatchedTagFallback) return null;
                return availExact;
            }
            if (!targetSink.includes('hdmi')) {
                return exactMatches[0];
            }
        }

        // 2. Match by monitor tag / description
        const pciMatch = targetSink.match(/pci-[0-9a-fA-F_.:]+/);
        if (targetMonitorTag) {
            const tagMatches = availableSinks.filter(s =>
                this._isSinkAvailable(s) &&
                this._extractMonitorTag(s.description) === targetMonitorTag
            );
            if (tagMatches.length > 0) {
                return tagMatches[0];
            }
        }

        // 3. Smart HDMI match for PCI audio devices (e.g. Nvidia HDMI suffix fluctuations)
        if (pciMatch && targetSink.includes('hdmi')) {
            const pciAddr = pciMatch[0];
            const hdmiMatches = availableSinks.filter(s =>
                s.name.includes(pciAddr) &&
                s.name.includes('hdmi') &&
                this._isSinkAvailable(s) &&
                (allowMismatchedTagFallback || tagMatchesTarget(s))
            );
            if (hdmiMatches.length > 0) {
                return hdmiMatches[0];
            }
        }

        // 4. Fallback: match by base prefix (non-HDMI devices like USB headsets)
        if (!targetSink.includes('hdmi')) {
            const parts = targetSink.split('.');
            if (parts.length > 1) {
                const baseName = parts[0];
                const prefixMatch = availableSinks.find(s => s.name.startsWith(baseName));
                if (prefixMatch) return prefixMatch;
            }
        }

        return null;
    }

    _listSinksJsonAsync(callback) {
        try {
            const proc = new Gio.Subprocess({
                argv: ['pactl', '--format=json', 'list', 'sinks'],
                flags: Gio.SubprocessFlags.STDOUT_PIPE,
            });
            proc.init(this._cancellable);
            proc.communicate_utf8_async(null, this._cancellable, (obj, res) => {
                try {
                    const [success, stdout] = obj.communicate_utf8_finish(res);
                    if (success && stdout) {
                        const parsed = JSON.parse(stdout);
                        if (Array.isArray(parsed)) {
                            callback(parsed.map(s => ({
                                index: s.index,
                                name: s.name,
                                description: s.description || s.properties?.['node.description'] || s.name,
                                state: s.state,
                                ports: s.ports || [],
                            })));
                            return;
                        }
                    }
                } catch (e) {
                    if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) return;
                    console.warn(`[DisplayScenes] JSON pactl list sinks failed, falling back: ${e}`);
                }
                this._listSinksShortAsync(callback);
            });
        } catch (e) {
            this._listSinksShortAsync(callback);
        }
    }

    _listSinksShortAsync(callback) {
        try {
            const proc = new Gio.Subprocess({
                argv: ['pactl', 'list', 'sinks', 'short'],
                flags: Gio.SubprocessFlags.STDOUT_PIPE,
            });
            proc.init(this._cancellable);
            proc.communicate_utf8_async(null, this._cancellable, (obj, res) => {
                try {
                    const [success, stdout] = obj.communicate_utf8_finish(res);
                    if (success && stdout) {
                        const sinks = [];
                        for (const rawLine of stdout.split('\n')) {
                            const line = rawLine.trim();
                            if (!line) continue;
                            const parts = line.split(/\s+/);
                            if (parts.length > 1) {
                                sinks.push({
                                    index: parseInt(parts[0], 10),
                                    name: parts[1],
                                    description: parts[1],
                                    state: parts[4] || '',
                                    ports: [],
                                });
                            }
                        }
                        callback(sinks);
                        return;
                    }
                } catch (e) {
                    if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) return;
                }
                callback([]);
            });
        } catch (e) {
            callback([]);
        }
    }

    _applyAudioSettingsWithRetry(sinkName, sinkDesc, volumeEnabled, volumeLevel, attempt, gen) {
        if (this._destroyed || gen !== this._switchGeneration) return;

        // Up to 30 attempts * 600ms = ~18s for slow NVIDIA HDMI audio enumeration
        if (attempt >= 30) {
            console.warn(`[DisplayScenes] Audio sink "${sinkName}" did not become available after 18s.`);
            return;
        }

        this._listSinksJsonAsync((availableSinks) => {
            if (this._destroyed || gen !== this._switchGeneration) return;

            const matched = this._findBestMatchingSink(sinkName, sinkDesc, availableSinks, attempt >= 20);
            if (matched) {
                console.log(`[DisplayScenes] Audio sink match found: "${matched.name}" (idx=${matched.index}, target="${sinkName}")`);
                this._switchAudioSink(matched.name, matched.index, volumeEnabled, volumeLevel, gen);
            } else {
                if (attempt % 5 === 0) {
                    console.log(`[DisplayScenes] Waiting for audio sink "${sinkName}" (attempt ${attempt}/30)...`);
                }
                this._addTimer(this._audioTimers, 600, () => {
                    if (gen === this._switchGeneration) {
                        this._applyAudioSettingsWithRetry(sinkName, sinkDesc, volumeEnabled, volumeLevel, attempt + 1, gen);
                    }
                    return GLib.SOURCE_REMOVE;
                });
            }
        });
    }

    _switchAudioSink(sinkName, sinkIndex, volumeEnabled, volumeLevel, gen) {
        if (this._destroyed || gen !== this._switchGeneration) return;

        this._runPactl(['pactl', 'set-default-sink', sinkName], () => {
            if (this._destroyed || gen !== this._switchGeneration) return;

            this._moveActiveStreams(sinkName, sinkIndex);
            if (volumeEnabled && volumeLevel !== undefined) {
                this._setAudioVolume(sinkName, volumeLevel);
            }

            // PipeWire/WirePlumber sometimes resets default sink right after HDMI sink initialization
            const isHdmi = sinkName.toLowerCase().includes('hdmi');
            const verify1Delay = isHdmi ? 1200 : 700;
            const verify2Delay = isHdmi ? 3500 : 1800;

            this._addTimer(this._audioTimers, verify1Delay, () => {
                if (gen === this._switchGeneration) {
                    this._verifyAndReapplyDefaultSink(sinkName, sinkIndex, volumeEnabled, volumeLevel, gen);
                }
                return GLib.SOURCE_REMOVE;
            });
            this._addTimer(this._audioTimers, verify2Delay, () => {
                if (gen === this._switchGeneration) {
                    this._verifyAndReapplyDefaultSink(sinkName, sinkIndex, volumeEnabled, volumeLevel, gen);
                }
                return GLib.SOURCE_REMOVE;
            });
        });
    }

    _verifyAndReapplyDefaultSink(expectedSink, expectedIndex, volumeEnabled, volumeLevel, gen) {
        if (this._destroyed || gen !== this._switchGeneration) return;

        try {
            const proc = new Gio.Subprocess({
                argv: ['pactl', 'get-default-sink'],
                flags: Gio.SubprocessFlags.STDOUT_PIPE,
            });
            proc.init(this._cancellable);
            proc.communicate_utf8_async(null, this._cancellable, (obj, res) => {
                try {
                    const [success, stdout] = obj.communicate_utf8_finish(res);
                    if (this._destroyed || gen !== this._switchGeneration) return;

                    if (success && stdout) {
                        const currentDefault = stdout.trim();
                        if (currentDefault !== expectedSink) {
                            console.warn(`[DisplayScenes] Default sink reset to "${currentDefault}" (expected "${expectedSink}") — re-applying.`);
                            this._runPactl(['pactl', 'set-default-sink', expectedSink], () => {
                                if (this._destroyed || gen !== this._switchGeneration) return;
                                this._moveActiveStreams(expectedSink, expectedIndex);
                                if (volumeEnabled && volumeLevel !== undefined) {
                                    this._setAudioVolume(expectedSink, volumeLevel);
                                }
                            });
                        } else {
                            this._moveActiveStreams(expectedSink, expectedIndex);
                        }
                    }
                } catch (e) {
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                        console.error(`[DisplayScenes] Error in _verifyAndReapplyDefaultSink: ${e}`);
                    }
                }
            });
        } catch (e) {
            console.error(`[DisplayScenes] Failed to start pactl get-default-sink: ${e}`);
        }
    }

    _runPactl(argv, onDone) {
        try {
            const proc = new Gio.Subprocess({
                argv,
                flags: Gio.SubprocessFlags.NONE,
            });
            proc.init(this._cancellable);
            proc.wait_check_async(this._cancellable, (obj, res) => {
                try {
                    obj.wait_check_finish(res);
                    if (onDone) onDone();
                } catch (e) {
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                        console.error(`[DisplayScenes] pactl command failed (${argv.join(' ')}): ${e}`);
                    }
                }
            });
        } catch (e) {
            console.error(`[DisplayScenes] Failed to start pactl command: ${e}`);
        }
    }

    _moveActiveStreams(sinkName, targetSinkIndex) {
        try {
            const proc = new Gio.Subprocess({
                argv: ['pactl', '--format=json', 'list', 'sink-inputs'],
                flags: Gio.SubprocessFlags.STDOUT_PIPE,
            });
            proc.init(this._cancellable);
            proc.communicate_utf8_async(null, this._cancellable, (obj, res) => {
                try {
                    const [success, stdout] = obj.communicate_utf8_finish(res);
                    if (this._destroyed || !success || !stdout) return;

                    const inputs = JSON.parse(stdout);
                    if (!Array.isArray(inputs)) return;

                    for (const input of inputs) {
                        if (input.index === undefined) continue;
                        if (targetSinkIndex !== undefined && !Number.isNaN(targetSinkIndex) && input.sink === targetSinkIndex) {
                            continue;
                        }
                        this._moveStream(String(input.index), sinkName);
                    }
                } catch (e) {
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                        console.error(`[DisplayScenes] Failed to list sink-inputs: ${e}`);
                    }
                }
            });
        } catch (e) {
            console.error(`[DisplayScenes] Failed to start list sink-inputs: ${e}`);
        }
    }

    _moveStream(streamId, sinkName) {
        this._runPactl(['pactl', 'move-sink-input', streamId, sinkName]);
    }

    _setAudioVolume(sink, level) {
        this._runPactl(['pactl', 'set-sink-volume', sink, `${level}%`]);
    }
});

export default class DisplayConfigSwitcherExtension extends Extension {
    enable() {
        this._indicator = new QuickSettings.SystemIndicator();
        this._indicator.quickSettingsItems.push(new DisplayConfigQuickMenuToggle(this));
        Main.panel.statusArea.quickSettings.addExternalIndicator(this._indicator);
    }

    disable() {
        if (this._indicator) {
            this._indicator.quickSettingsItems.forEach(item => item.destroy());
            this._indicator.destroy();
            this._indicator = null;
        }
    }
}

function createShellLayoutThumbnail(config, isActive = false, isOffline = false) {
    const drawingArea = new St.DrawingArea({
        width: 38,
        height: 22,
    });

    const drawThumbnail = (area, cr) => {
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

        const margin = 1.5;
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
            const rw = Math.max(3, p.w * scaleFactor);
            const rh = Math.max(3, p.h * scaleFactor);

            cr.newSubPath();
            const radius = Math.min(1.5, rw / 4, rh / 4);
            cr.arc(rx + radius, ry + radius, radius, Math.PI, 1.5 * Math.PI);
            cr.arc(rx + rw - radius, ry + radius, radius, 1.5 * Math.PI, 2 * Math.PI);
            cr.arc(rx + rw - radius, ry + rh - radius, radius, 0, 0.5 * Math.PI);
            cr.arc(rx + radius, ry + rh - radius, radius, 0.5 * Math.PI, Math.PI);
            cr.closePath();

            if (p.primary) {
                if (isActive) {
                    cr.setSourceRGBA(0.38, 0.63, 0.92, 0.50);
                    cr.fillPreserve();
                    cr.setSourceRGBA(0.47, 0.70, 0.96, 1.0);
                    cr.setLineWidth(1.4);
                } else if (isOffline) {
                    cr.setSourceRGBA(0.96, 0.76, 0.07, 0.22);
                    cr.fillPreserve();
                    cr.setSourceRGBA(0.96, 0.76, 0.07, 0.75);
                    cr.setLineWidth(1.0);
                } else {
                    cr.setSourceRGBA(0.21, 0.52, 0.89, 0.30);
                    cr.fillPreserve();
                    cr.setSourceRGBA(0.38, 0.63, 0.92, 0.85);
                    cr.setLineWidth(1.0);
                }
                cr.stroke();
            } else {
                if (isActive) {
                    cr.setSourceRGBA(0.60, 0.76, 0.95, 0.25);
                    cr.fillPreserve();
                    cr.setSourceRGBA(0.60, 0.76, 0.95, 0.80);
                    cr.setLineWidth(1.0);
                } else {
                    cr.setSourceRGBA(0.75, 0.75, 0.75, 0.16);
                    cr.fillPreserve();
                    cr.setSourceRGBA(0.75, 0.75, 0.75, 0.55);
                    cr.setLineWidth(0.9);
                }
                cr.stroke();
            }
        }
    };

    drawingArea.connect('repaint', (area) => {
        const cr = area.get_context();
        try {
            drawThumbnail(area, cr);
        } finally {
            cr.$dispose();  // free the Cairo context now, not at some later GC
        }
    });

    return drawingArea;
}
