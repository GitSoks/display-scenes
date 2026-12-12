/*
prefs.js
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

import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gtk from 'gi://Gtk';
import Cairo from 'gi://cairo';

import { ExtensionPreferences, gettext as _ } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import { PrefsWidgets } from './prefs_widgets.js';
import { DisplayConfigSwitcher } from './dbus.js';
import {
    ConfigIndex,
    configsMatch,
    getConfigSummary,
    getMissingConnectors,
    normalizeVariantProps,
    parseExtraConfigs,
    pruneOrphanedExtraConfigs,
    updateConfigHash,
} from './config.js';

Gio._promisify(Gio.Subprocess.prototype, 'wait_check_async');
Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async');

const PREFS_CSS = `
.dcs-pill {
    font-size: 0.78em;
    font-weight: 700;
    padding: 2px 8px;
    border-radius: 999px;
}
.dcs-pill-active {
    background-color: alpha(@accent_color, 0.16);
    color: @accent_color;
    border: 1px solid alpha(@accent_color, 0.35);
}
.dcs-pill-offline {
    background-color: alpha(@warning_color, 0.16);
    color: @warning_color;
    border: 1px solid alpha(@warning_color, 0.35);
}
.dcs-thumb-box {
    padding: 3px 4px;
    border-radius: 6px;
    border: 1px solid alpha(currentColor, 0.14);
    background-color: alpha(currentColor, 0.03);
}
.dcs-thumb-box-active {
    padding: 3px 4px;
    border-radius: 6px;
    border: 1.5px solid alpha(@accent_color, 0.75);
    background-color: alpha(@accent_color, 0.10);
}
.dcs-preview-card {
    padding: 12px;
    border-radius: 12px;
}
.dcs-mono-view {
    font-family: monospace;
    font-size: 0.92em;
}
`;

export default class DisplayConfigSwitcherPreferences extends ExtensionPreferences {
    #builder = null;
    #configs = [];
    #resource = null;
    #root = null;
    #window = null;
    #settings = null;
    #displayConfigSwitcher = null;
    #cssProvider = null;
    #settingsHandlers = [];
    #stateChangedHandler = null;
    _bootConfigRow = null;
    _updatingBootConfigRow = false;

    fillPreferencesWindow(window) {
        this.#window = window;
        this.#settings = this.getSettings();
        this.#root = window.get_root();
        window.set_default_size(820, 720);

        this.#cssProvider = new Gtk.CssProvider();
        this.#cssProvider.load_from_string(PREFS_CSS);
        const display = Gdk.Display.get_default();
        if (display) {
            Gtk.StyleContext.add_provider_for_display(
                display,
                this.#cssProvider,
                Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION
            );
        }

        this.#resource = Gio.Resource.load(`${this.path}/resources.gresource`);
        Gio.resources_register(this.#resource);

        PrefsWidgets.initialize();

        this.#builder = new Gtk.Builder();
        this.#builder.add_from_resource(
            '/org/gnome/Shell/Extensions/display-scenes/ui/preferences_pages.ui'
        );

        this.#displayConfigSwitcher = new DisplayConfigSwitcher({ sync: true });

        const configPage = this.#builder.get_object('configPage');
        window.add(configPage);

        const startupPage = this.#builder.get_object('startupPage');
        window.add(startupPage);
        this.#buildStartupPage();

        const shortcutPage = this.#builder.get_object('shortcutPage');
        window.add(shortcutPage);
        this.#buildShortcutPage();

        // Drag and Drop on configListbox
        const dropTarget = Gtk.DropTarget.new(GObject.TYPE_INT, Gdk.DragAction.MOVE);
        const configListBox = this.#builder.get_object('configListbox');
        configListBox.add_controller(dropTarget);

        dropTarget.connect('drop', (_drop, value, _x, y) => {
            const targetRow = configListBox.get_row_at_y(y);
            if (!targetRow || value < 0 || value >= this.#configs.length) {
                return false;
            }
            const targetIndex = targetRow.get_index();
            const sourceIndex = value;
            if (sourceIndex === targetIndex || targetIndex < 0 || targetIndex >= this.#configs.length) {
                return false;
            }

            const [sourceConfig] = this.#configs.splice(sourceIndex, 1);
            this.#configs.splice(targetIndex, 0, sourceConfig);
            this.#saveConfigs();
            return true;
        });

        this.#settingsHandlers.push(
            this.#settings.connect('changed::configs', () => {
                this.#onConfigsChanged();
                this.#updateConfigShortcuts();
            }),
            this.#settings.connect('changed::configs-extra', () => {
                this.#updateConfigGroup();
                this.#updateConfigShortcuts();
            })
        );

        // Initial load & prune any orphaned extra config entries
        this.#configs = this.#settings.get_value('configs').deepUnpack();
        pruneOrphanedExtraConfigs(this.#settings, this.#configs);

        this.#onConfigsChanged();
        this.#updateConfigShortcuts();

        const addCurrentConfigBtn = this.#builder.get_object('addCurrentConfigBtn');
        if (addCurrentConfigBtn) {
            addCurrentConfigBtn.connect('clicked', () => {
                this.#onAddCurrentConfig();
            });
            addCurrentConfigBtn.sensitive = this.#displayConfigSwitcher?.hasState() ?? false;
        }

        if (this.#displayConfigSwitcher) {
            this.#stateChangedHandler = this.#displayConfigSwitcher.connect('state-changed', () => {
                if (addCurrentConfigBtn) {
                    addCurrentConfigBtn.sensitive = this.#displayConfigSwitcher.hasState();
                }
                if (this.#settings && this.#builder) {
                    this.#updateCurrentStateCard();
                    this.#updateConfigGroup();
                }
            });
        }

        window.connect('close-request', () => {
            if (this.#cssProvider && display) {
                Gtk.StyleContext.remove_provider_for_display(display, this.#cssProvider);
                this.#cssProvider = null;
            }
            if (this.#settings) {
                for (const id of this.#settingsHandlers) {
                    this.#settings.disconnect(id);
                }
                this.#settingsHandlers = [];
            }
            if (this.#displayConfigSwitcher) {
                if (this.#stateChangedHandler) {
                    this.#displayConfigSwitcher.disconnect(this.#stateChangedHandler);
                    this.#stateChangedHandler = null;
                }
                this.#displayConfigSwitcher.disconnectSignals();
                this.#displayConfigSwitcher = null;
            }
            if (this.#resource) {
                Gio.resources_unregister(this.#resource);
                this.#resource = null;
            }

            this.#builder = null;
            this.#configs = null;
            this.#root = null;
            this.#window = null;
            this.#settings = null;
            this._bootConfigRow = null;

            PrefsWidgets.clear();
        });
    }

    #showToast(title) {
        if (this.#window) {
            this.#window.add_toast(new Adw.Toast({ title, timeout: 3 }));
        }
    }

    #onConfigsChanged() {
        this.#configs = this.#settings.get_value('configs').deepUnpack();
        this.#updateCurrentStateCard();
        this.#updateConfigGroup();
        this.#refreshStartupConfigRow();
    }

    #updateCurrentStateCard() {
        const listBox = this.#builder?.get_object('currentStateListBox');
        if (!listBox) return;

        for (let row; (row = listBox.get_last_child()) !== null;) {
            listBox.remove(row);
        }

        const currentConfig = (this.#displayConfigSwitcher && this.#displayConfigSwitcher.hasState())
            ? this.#displayConfigSwitcher.getMonitorsConfig()
            : null;

        if (!currentConfig) {
            listBox.append(new Adw.ActionRow({
                title: _('Display state unavailable'),
                subtitle: _('Could not query org.gnome.Mutter.DisplayConfig.'),
            }));
            return;
        }

        const matchingConfig = this.#configs.find(c => configsMatch(c, currentConfig));
        const row = new Adw.ActionRow({
            title: matchingConfig
                ? `${_('Active Scene:')} ${matchingConfig[ConfigIndex.NAME]}`
                : _('Custom Unsaved Layout'),
            subtitle: getConfigSummary(currentConfig, false),
        });

        const thumbFrame = new Gtk.Box({
            valign: Gtk.Align.CENTER,
            css_classes: [matchingConfig ? 'dcs-thumb-box-active' : 'dcs-thumb-box'],
        });
        thumbFrame.append(createLayoutThumbnail(currentConfig, !!matchingConfig, false, 54, 34));
        row.add_prefix(thumbFrame);

        if (matchingConfig) {
            row.add_suffix(new Gtk.Label({
                label: _('Matched'),
                valign: Gtk.Align.CENTER,
                css_classes: ['dcs-pill', 'dcs-pill-active'],
            }));
        }

        listBox.append(row);
    }

    #buildStartupPage() {
        const startupListBox = this.#builder.get_object('startupListBox');

        const bootEnabledRow = new Adw.SwitchRow({
            title: _('Apply Scene on Startup'),
            subtitle: _('Automatically apply a display scene when GNOME Shell starts.'),
        });
        startupListBox.append(bootEnabledRow);
        this.#settings.bind('boot-on-startup', bootEnabledRow, 'active', Gio.SettingsBindFlags.DEFAULT);

        const bootConfigRow = new Adw.ComboRow({
            title: _('Startup Scene'),
        });
        startupListBox.append(bootConfigRow);
        bootEnabledRow.bind_property('active', bootConfigRow, 'sensitive', GObject.BindingFlags.SYNC_CREATE);

        this._bootConfigRow = bootConfigRow;
        this._updatingBootConfigRow = false;
        this.#refreshStartupConfigRow();

        bootConfigRow.connect('notify::selected', () => {
            if (this._updatingBootConfigRow) return;
            const sel = bootConfigRow.selected;
            const allConfigs = this.#configs || [];
            if (sel === 0) {
                this.#settings.set_string('boot-startup-config-name', '');
            } else {
                const configIdx = sel - 1;
                if (configIdx < allConfigs.length) {
                    this.#settings.set_string('boot-startup-config-name', allConfigs[configIdx][ConfigIndex.NAME]);
                }
            }
        });

        this.#settingsHandlers.push(
            this.#settings.connect('changed::boot-startup-config-name', () => {
                this.#refreshStartupConfigRow();
            })
        );

        // Hotplug group
        const page = this.#builder.get_object('startupPage');
        const hotplugGroup = new Adw.PreferencesGroup({
            title: _('Hotplug and Automation'),
            description: _('Behavior when displays are plugged in, unplugged, or powered on.'),
        });
        page.add(hotplugGroup);

        const autoApplyHotplugRow = new Adw.SwitchRow({
            title: _('Auto-apply on monitor change'),
            subtitle: _('Automatically apply a matching saved scene when connected displays change.'),
        });
        hotplugGroup.add(autoApplyHotplugRow);
        this.#settings.bind('auto-apply-hotplug', autoApplyHotplugRow, 'active', Gio.SettingsBindFlags.DEFAULT);

        const autoApplyTriggersActionsRow = new Adw.SwitchRow({
            title: _('Run scene actions on auto-apply'),
            subtitle: _('Also run audio, Steam, Wake-on-LAN, and webhook actions during startup or hotplug auto-apply.'),
        });
        hotplugGroup.add(autoApplyTriggersActionsRow);
        this.#settings.bind('auto-apply-triggers-actions', autoApplyTriggersActionsRow, 'active', Gio.SettingsBindFlags.DEFAULT);

        // GDM group
        const gdmGroup = new Adw.PreferencesGroup({
            title: _('Login Screen (GDM)'),
            description: _('Copy your current display layout to the GNOME login screen so it matches before you log in.'),
        });
        page.add(gdmGroup);

        const gdmStatusRow = new Adw.ActionRow({
            title: _('Login Screen Configuration'),
            subtitle: _('Checking…'),
        });
        gdmGroup.add(gdmStatusRow);

        const gdmActionBox = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 8,
            valign: Gtk.Align.CENTER,
        });

        const setGdmBtn = new Gtk.Button({
            label: _('Set to Current'),
            css_classes: ['suggested-action'],
        });
        const resetGdmBtn = new Gtk.Button({
            label: _('Reset'),
            css_classes: ['destructive-action'],
        });
        gdmActionBox.append(setGdmBtn);
        gdmActionBox.append(resetGdmBtn);
        gdmStatusRow.add_suffix(gdmActionBox);

        // GNOME 47+ runs the greeter with its config in seat0/config; older releases and some
        // distributions use ~gdm/.config (gdm3 on Debian/Ubuntu).
        const gdmConfigDir = [
            '/var/lib/gdm/seat0/config', '/var/lib/gdm3/seat0/config',
            '/var/lib/gdm3/.config', '/var/lib/gdm/.config',
        ].find(d => GLib.file_test(d, GLib.FileTest.IS_DIR)) ?? '/var/lib/gdm/seat0/config';
        const gdmMonitors = `${gdmConfigDir}/monitors.xml`;

        const updateGdmStatus = () => {
            const file = Gio.File.new_for_path(gdmMonitors);
            try {
                file.query_info('standard::name', Gio.FileQueryInfoFlags.NONE, null);
                gdmStatusRow.subtitle = _('Custom monitors.xml is active for GDM');
                resetGdmBtn.sensitive = true;
            } catch (e) {
                if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.PERMISSION_DENIED)) {
                    // The GDM config directory is root-only: the state cannot be read.
                    gdmStatusRow.subtitle = _('Status unknown (the GDM directory is not readable)');
                    resetGdmBtn.sensitive = true;
                } else {
                    gdmStatusRow.subtitle = _('Using GNOME default login layout');
                    resetGdmBtn.sensitive = false;
                }
            }
        };
        updateGdmStatus();

        setGdmBtn.connect('clicked', () => {
            const srcPath = GLib.build_filenamev([GLib.get_user_config_dir(), 'monitors.xml']);
            const srcFile = Gio.File.new_for_path(srcPath);
            if (!srcFile.query_exists(null)) {
                this.#showToast(_('No ~/.config/monitors.xml found. Apply a layout first.'));
                return;
            }

            const cmd = [
                'pkexec',
                'sh',
                '-c',
                'mkdir -p "$2" && cp "$1" "$2/monitors.xml" && chown gdm:gdm "$2/monitors.xml"',
                '_',
                srcPath,
                gdmConfigDir,
            ];
            try {
                const proc = Gio.Subprocess.new(cmd, Gio.SubprocessFlags.NONE);
                proc.wait_check_async(null, (obj, res) => {
                    try {
                        obj.wait_check_finish(res);
                        updateGdmStatus();
                        this.#showToast(_('Login screen (GDM) layout updated.'));
                    } catch (e) {
                        console.warn(`[DisplayScenes] Failed to set GDM config: ${e}`);
                        this.#showToast(_('Could not update GDM layout.'));
                    }
                });
            } catch (e) {
                console.warn(`[DisplayScenes] Failed to launch pkexec: ${e}`);
            }
        });

        resetGdmBtn.connect('clicked', () => {
            const cmd = ['pkexec', 'rm', '-f', gdmMonitors];
            try {
                const proc = Gio.Subprocess.new(cmd, Gio.SubprocessFlags.NONE);
                proc.wait_check_async(null, (obj, res) => {
                    try {
                        obj.wait_check_finish(res);
                        updateGdmStatus();
                        this.#showToast(_('Login screen (GDM) reset to default.'));
                    } catch (e) {
                        console.warn(`[DisplayScenes] Failed to reset GDM config: ${e}`);
                        this.#showToast(_('Could not reset GDM layout.'));
                    }
                });
            } catch (e) {
                console.warn(`[DisplayScenes] Failed to launch pkexec: ${e}`);
            }
        });
    }

    #buildShortcutPage() {
        const masterListBox = this.#builder.get_object('shortcutMasterListBox');
        const generalGroup = this.#builder.get_object('generalShortcutGroup');
        const configGroup = this.#builder.get_object('configShortcutGroup');

        const masterSwitch = new Adw.SwitchRow({
            title: _('Enable Keyboard Shortcuts'),
            subtitle: _('Allow global hotkeys to switch display scenes and launch Steam Big Picture.'),
        });
        masterListBox.append(masterSwitch);
        this.#settings.bind(
            'display-configuration-switcher-shortcuts-enabled',
            masterSwitch,
            'active',
            Gio.SettingsBindFlags.DEFAULT
        );
        masterSwitch.bind_property('active', generalGroup, 'sensitive', GObject.BindingFlags.SYNC_CREATE);
        masterSwitch.bind_property('active', configGroup, 'sensitive', GObject.BindingFlags.SYNC_CREATE);

        const shortcutListBox = this.#builder.get_object('shortcutListBox');
        shortcutListBox.append(PrefsWidgets.createShortcutRow(
            _('Next Display Scene'),
            'display-configuration-switcher-shortcut-next',
            this.#settings
        ));
        shortcutListBox.append(PrefsWidgets.createShortcutRow(
            _('Previous Display Scene'),
            'display-configuration-switcher-shortcut-previous',
            this.#settings
        ));
        shortcutListBox.append(PrefsWidgets.createShortcutRow(
            _('Open Steam Big Picture Mode'),
            'display-configuration-switcher-shortcut-steam-bigpicture',
            this.#settings
        ));
    }

    #refreshStartupConfigRow() {
        const bootConfigRow = this._bootConfigRow;
        if (!bootConfigRow || !this.#settings) return;

        this._updatingBootConfigRow = true;

        const allConfigs = this.#configs || [];
        const savedName = this.#settings.get_string('boot-startup-config-name');

        const items = [_('Last Used')];
        let selectedIdx = 0;
        let isMissing = false;

        for (let i = 0; i < allConfigs.length; i++) {
            const name = allConfigs[i][ConfigIndex.NAME];
            items.push(name);
            if (name === savedName) {
                selectedIdx = i + 1;
            }
        }

        if (savedName && selectedIdx === 0) {
            isMissing = true;
            items.push(_(`[missing] ${savedName}`));
            selectedIdx = items.length - 1;
        }

        bootConfigRow.model = Gtk.StringList.new(items);
        bootConfigRow.selected = selectedIdx;
        bootConfigRow.subtitle = isMissing
            ? _('Previously selected scene no longer exists.')
            : '';

        this._updatingBootConfigRow = false;
    }

    #onAddCurrentConfig() {
        if (!this.#displayConfigSwitcher || !this.#displayConfigSwitcher.hasState()) return;

        const currentConfig = this.#displayConfigSwitcher.getMonitorsConfig();
        const summary = currentConfig ? getConfigSummary(currentConfig, false) : '';

        const contentBox = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 8,
        });
        const entry = new Gtk.Entry({
            placeholder_text: _('e.g., Desk, TV Gaming'),
            activates_default: true,
        });
        const errorLabel = new Gtk.Label({
            xalign: 0,
            css_classes: ['error'],
            visible: false,
        });
        contentBox.append(entry);
        contentBox.append(errorLabel);

        const dialog = new Adw.AlertDialog({
            heading: _('Save Current Display Layout'),
            body: summary || _('Enter a name for this scene.'),
            extra_child: contentBox,
        });
        dialog.add_response('cancel', _('Cancel'));
        dialog.add_response('save', _('Save'));
        dialog.set_response_appearance('save', Adw.ResponseAppearance.SUGGESTED);
        dialog.set_default_response('save');
        dialog.set_close_response('cancel');

        const validate = () => {
            const name = entry.text.trim();
            if (!name) {
                errorLabel.label = _('Scene name cannot be empty.');
                errorLabel.visible = true;
                return null;
            }
            if (this.#configs.some(c => c[ConfigIndex.NAME] === name)) {
                errorLabel.label = _('A scene with this name already exists.');
                errorLabel.visible = true;
                return null;
            }
            errorLabel.visible = false;
            return name;
        };

        entry.connect('changed', () => {
            if (errorLabel.visible) errorLabel.visible = false;
        });

        dialog.connect('response', (_, response) => {
            if (response === 'save') {
                const name = validate();
                if (!name) {
                    // Re-present if invalid? Easier: disable save when invalid!
                    return;
                }
                const freshConfig = this.#displayConfigSwitcher.getMonitorsConfig();
                if (freshConfig !== null) {
                    freshConfig[ConfigIndex.NAME] = name;
                    this.#configs.push(freshConfig);
                    this.#saveConfigs();
                    this.#showToast(_(`Saved scene "${name}"`));
                }
            }
        });

        const updateSaveSensitivity = () => {
            const name = entry.text.trim();
            const duplicate = this.#configs.some(c => c[ConfigIndex.NAME] === name);
            dialog.set_response_enabled('save', name.length > 0 && !duplicate);
            if (duplicate) {
                errorLabel.label = _('A scene with this name already exists.');
                errorLabel.visible = true;
            } else {
                errorLabel.visible = false;
            }
        };
        entry.connect('changed', updateSaveSensitivity);
        updateSaveSensitivity();

        dialog.present(this.#root);
    }

    #saveConfigs() {
        const configsVariant = new GLib.Variant('a(sua(iiduba(ssa{sv}))a{sv}a(ssss))', this.#configs);
        this.#settings.set_value('configs', configsVariant);
    }

    #migrateExtraConfigName(oldName, newName) {
        if (!oldName || !newName || oldName === newName) return;

        const extraConfigs = parseExtraConfigs(this.#settings);
        if (extraConfigs[oldName]) {
            extraConfigs[newName] = extraConfigs[oldName];
            delete extraConfigs[oldName];
            this.#settings.set_string('configs-extra', JSON.stringify(extraConfigs));
        }

        if (this.#settings.get_string('boot-startup-config-name') === oldName) {
            this.#settings.set_string('boot-startup-config-name', newName);
        }
    }

    #prettyPrintConfig(config) {
        const hash = config[ConfigIndex.HASH];
        const logicalMonitors = config[ConfigIndex.LOGICAL_MONITORS];
        const properties = config[ConfigIndex.PROPERTIES];
        const physicalDisplays = config[ConfigIndex.PHYSICAL_DISPLAYS];
        let res = '';

        res += 'Logical monitors:\n';
        for (const [index, lm] of logicalMonitors.entries()) {
            res +=
                `${index + 1})  (x, y) = (${lm[0]}, ${lm[1]})\n` +
                `    scale = ${lm[2]}\n` +
                `    transform = ${lm[3]}\n` +
                `    primary = ${lm[4]}\n` +
                `    monitors:\n`;
            for (const [mIdx, monitor] of lm[5].entries()) {
                res +=
                    `    ${mIdx + 1}) - connector = ${monitor[0]}\n` +
                    `       - mode ID = ${monitor[1]}\n`;
                const us = monitor[2]?.['underscanning'];
                if (us !== undefined) {
                    res += `       - underscanning = ${typeof us.get_boolean === 'function' ? us.get_boolean() : us}\n`;
                }
                const cm = monitor[2]?.['color-mode'];
                if (cm !== undefined) {
                    res += `       - color-mode = ${typeof cm.get_uint32 === 'function' ? cm.get_uint32() : cm}\n`;
                }
            }
        }

        res += '\nProperties:\n';
        const layoutMode = properties?.['layout-mode'];
        if (layoutMode !== undefined) {
            res += `    layout-mode = ${typeof layoutMode.get_uint32 === 'function' ? layoutMode.get_uint32() : layoutMode}\n`;
        }

        res += '\nPhysical displays:\n';
        for (const [index, display] of physicalDisplays.entries()) {
            res +=
                `${index + 1})  connector = ${display[0]}, vendor = ${display[1]}, product = ${display[2]}, serial = ${display[3]}\n`;
        }

        res += `\nConfig hash: ${hash}`;
        return res;
    }

    #updateConfigGroup() {
        const configListBox = this.#builder?.get_object('configListbox');
        if (!configListBox) return;

        for (let row; (row = configListBox.get_last_child()) !== null;) {
            configListBox.remove(row);
        }

        if (this.#configs.length === 0) {
            configListBox.append(new Adw.ActionRow({
                title: _('No saved scenes yet'),
                subtitle: _('Click "Save Current…" above to capture your current display arrangement.'),
            }));
            return;
        }

        const extraConfigs = parseExtraConfigs(this.#settings);
        const currentConfig = (this.#displayConfigSwitcher && this.#displayConfigSwitcher.hasState())
            ? this.#displayConfigSwitcher.getMonitorsConfig()
            : null;
        const connectedConnectors = (this.#displayConfigSwitcher && this.#displayConfigSwitcher.hasState())
            ? this.#displayConfigSwitcher.getConnectedConnectors()
            : null;

        const total = this.#configs.length;
        for (const [index, config] of this.#configs.entries()) {
            const configName = config[ConfigIndex.NAME];
            const isActive = currentConfig !== null && configsMatch(config, currentConfig);
            const missingConnectors = connectedConnectors ? getMissingConnectors(config, connectedConnectors) : [];
            const isOffline = !isActive && missingConnectors.length > 0;

            const row = PrefsWidgets.createConfigRow({});
            row.setProfileInfo(configName, getConfigSummary(config, false));

            const thumbFrame = new Gtk.Box({
                valign: Gtk.Align.CENTER,
                css_classes: [isActive ? 'dcs-thumb-box-active' : 'dcs-thumb-box'],
            });
            thumbFrame.append(createLayoutThumbnail(config, isActive, isOffline, 54, 34));
            row.thumbSlot.append(thumbFrame);

            const extra = extraConfigs[configName] || {};

            // Status pill right next to the title
            if (isActive) {
                row.statusSlot.append(new Gtk.Label({
                    label: _('Active'),
                    valign: Gtk.Align.CENTER,
                    css_classes: ['dcs-pill', 'dcs-pill-active'],
                }));
            } else if (isOffline) {
                row.statusSlot.append(new Gtk.Label({
                    label: _('Offline'),
                    valign: Gtk.Align.CENTER,
                    tooltip_text: _(`Disconnected: ${missingConnectors.join(', ')}`),
                    css_classes: ['dcs-pill', 'dcs-pill-offline'],
                }));
            }

            // Bottom metadata row: shortcut + feature indicators
            let hasMeta = false;
            const slot = extra['shortcut-slot'];
            if (Number.isInteger(slot) && slot >= 0 && slot < 10) {
                const accel = this.#settings.get_strv(`shortcut-${slot}`);
                if (accel.length > 0 && accel[0]) {
                    row.shortcutSlot.append(new Gtk.ShortcutLabel({
                        accelerator: accel[0],
                        valign: Gtk.Align.CENTER,
                    }));
                    row.shortcutSlot.visible = true;
                    hasMeta = true;
                }
            }

            const featureDefs = [];
            const steamMode = extra['steam-mode'];
            if (steamMode === 'start') {
                featureDefs.push({ icon: 'input-gaming-symbolic', tip: _('Steam: Start Big Picture Mode') });
            } else if (steamMode === 'exit-bigpicture') {
                featureDefs.push({ icon: 'go-home-symbolic', tip: _('Steam: Exit Big Picture Mode') });
            } else if (steamMode === 'stop') {
                featureDefs.push({ icon: 'media-playback-stop-symbolic', tip: _('Steam: Exit Steam') });
            }
            if (extra['audio-sink']) {
                const sinkTip = extra['audio-sink-desc'] || extra['audio-sink'];
                featureDefs.push({ icon: 'audio-card-symbolic', tip: `${_('Audio:')} ${sinkTip}` });
            }
            if (extra['wol-enabled'] && extra['wol-mac']) {
                featureDefs.push({ icon: 'network-wired-symbolic', tip: `${_('Wake-on-LAN:')} ${extra['wol-mac']}` });
            }
            if (extra['webhook-enabled'] && extra['webhook-url']) {
                featureDefs.push({ icon: 'network-transmit-symbolic', tip: `${_('Webhook:')} ${extra['webhook-method'] || 'GET'} ${extra['webhook-url']}` });
            }

            if (featureDefs.length > 0) {
                const featureBox = new Gtk.Box({
                    orientation: Gtk.Orientation.HORIZONTAL,
                    spacing: 6,
                    valign: Gtk.Align.CENTER,
                    css_classes: ['dim-label'],
                });
                for (const { icon, tip } of featureDefs) {
                    featureBox.append(new Gtk.Image({
                        icon_name: icon,
                        pixel_size: 14,
                        tooltip_text: tip,
                        valign: Gtk.Align.CENTER,
                    }));
                }
                row.iconsSlot.append(featureBox);
                row.iconsSlot.visible = true;
                hasMeta = true;
            }

            row.metaBox.visible = hasMeta;

            row.connect('rename-clicked', () => this.#onRenameClicked(index));
            row.connect('edit-config-clicked', () => this.#onEditConfigClicked(index));
            row.connect('settings-clicked', () => this.#onSettingsClicked(index));
            row.connect('overwrite-clicked', () => this.#onOverwriteClicked(index));
            row.connect('move-up-clicked', () => this.#onMoveClicked(index, -1));
            row.connect('move-down-clicked', () => this.#onMoveClicked(index, 1));
            row.connect('duplicate-clicked', () => this.#onDuplicateClicked(index));
            row.connect('details-clicked', () => this.#onDetailsClicked(index));
            row.connect('remove-clicked', () => this.#onRemoveClicked(index));

            row.setupDragAndDrop(configListBox, index, total);
            configListBox.append(row);
        }
    }

    #onMoveClicked(index, delta) {
        const targetIndex = index + delta;
        if (targetIndex < 0 || targetIndex >= this.#configs.length) return;
        const [item] = this.#configs.splice(index, 1);
        this.#configs.splice(targetIndex, 0, item);
        this.#saveConfigs();
    }

    #onRenameClicked(index) {
        const oldName = this.#configs[index][ConfigIndex.NAME];
        const contentBox = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 8,
        });
        const entry = new Gtk.Entry({
            text: oldName,
            activates_default: true,
        });
        const errorLabel = new Gtk.Label({
            xalign: 0,
            css_classes: ['error'],
            visible: false,
        });
        contentBox.append(entry);
        contentBox.append(errorLabel);

        const dialog = new Adw.AlertDialog({
            heading: _('Rename Scene'),
            body: _(`Enter a new name for "${oldName}".`),
            extra_child: contentBox,
        });
        dialog.add_response('cancel', _('Cancel'));
        dialog.add_response('rename', _('Rename'));
        dialog.set_response_appearance('rename', Adw.ResponseAppearance.SUGGESTED);
        dialog.set_default_response('rename');
        dialog.set_close_response('cancel');

        const validate = () => {
            const newName = entry.text.trim();
            const isDup = newName !== oldName && this.#configs.some(c => c[ConfigIndex.NAME] === newName);
            dialog.set_response_enabled('rename', newName.length > 0 && newName !== oldName && !isDup);
            if (isDup) {
                errorLabel.label = _('A scene with this name already exists.');
                errorLabel.visible = true;
            } else {
                errorLabel.visible = false;
            }
        };
        entry.connect('changed', validate);
        validate();

        dialog.connect('response', (_, response) => {
            if (response === 'rename') {
                const newName = entry.text.trim();
                if (!newName || newName === oldName) return;
                this.#configs[index][ConfigIndex.NAME] = newName;
                this.#migrateExtraConfigName(oldName, newName);
                this.#saveConfigs();
                this.#showToast(_(`Renamed scene to "${newName}"`));
            }
        });
        dialog.present(this.#root);
    }

    #onDetailsClicked(index) {
        const config = this.#configs[index];
        const configName = config[ConfigIndex.NAME];
        const detailsText = this.#prettyPrintConfig(config);

        const dialog = new Adw.Dialog({
            title: _(`Details: ${configName}`),
            content_width: 560,
            content_height: 480,
        });

        const toolbarView = new Adw.ToolbarView();
        const headerBar = new Adw.HeaderBar();
        const copyBtn = new Gtk.Button({
            icon_name: 'edit-copy-symbolic',
            tooltip_text: _('Copy to Clipboard'),
        });
        copyBtn.connect('clicked', () => {
            const clipboard = Gdk.Display.get_default()?.get_clipboard();
            if (clipboard) {
                clipboard.set(detailsText);
                this.#showToast(_('Technical details copied to clipboard.'));
            }
        });
        headerBar.pack_start(copyBtn);
        toolbarView.add_top_bar(headerBar);

        const scroll = new Gtk.ScrolledWindow({
            vexpand: true,
            hexpand: true,
        });
        const label = new Gtk.Label({
            label: detailsText,
            selectable: true,
            xalign: 0,
            yalign: 0,
            wrap: true,
            margin_start: 16,
            margin_end: 16,
            margin_top: 12,
            margin_bottom: 16,
            css_classes: ['dcs-mono-view'],
        });
        scroll.set_child(label);
        toolbarView.set_content(scroll);
        dialog.set_child(toolbarView);
        dialog.present(this.#root);
    }

    #onRemoveClicked(index) {
        const config = this.#configs[index];
        const configName = config[ConfigIndex.NAME];

        const confirmDlg = new Adw.AlertDialog({
            heading: _('Delete Scene'),
            body: _(`Are you sure you want to delete "${configName}"? This action cannot be undone.`),
        });
        confirmDlg.add_response('cancel', _('Cancel'));
        confirmDlg.add_response('delete', _('Delete'));
        confirmDlg.set_response_appearance('delete', Adw.ResponseAppearance.DESTRUCTIVE);
        confirmDlg.set_close_response('cancel');

        confirmDlg.connect('response', (_, response) => {
            if (response === 'delete') {
                const extraConfigs = parseExtraConfigs(this.#settings);
                if (extraConfigs[configName]) {
                    const slot = extraConfigs[configName]['shortcut-slot'];
                    if (Number.isInteger(slot) && slot >= 0 && slot < 10) {
                        this.#settings.set_strv(`shortcut-${slot}`, []);
                    }
                    delete extraConfigs[configName];
                    this.#settings.set_string('configs-extra', JSON.stringify(extraConfigs));
                }

                if (this.#settings.get_string('boot-startup-config-name') === configName) {
                    this.#settings.set_string('boot-startup-config-name', '');
                }

                this.#configs.splice(index, 1);
                this.#saveConfigs();
                this.#showToast(_(`Deleted "${configName}"`));
            }
        });
        confirmDlg.present(this.#root);
    }

    #onDuplicateClicked(index) {
        const config = this.#configs[index];
        const oldName = config[ConfigIndex.NAME];
        let newName = `${oldName} (Copy)`;

        let counter = 2;
        while (this.#configs.some(c => c[ConfigIndex.NAME] === newName)) {
            newName = `${oldName} (Copy ${counter})`;
            counter++;
        }

        const hash = config[ConfigIndex.HASH];
        const logicalMonitors = config[ConfigIndex.LOGICAL_MONITORS].map(lm => {
            const monitors = lm[5].map(m => [m[0], m[1], { ...m[2] }]);
            return [lm[0], lm[1], lm[2], lm[3], lm[4], monitors];
        });
        const properties = { ...config[ConfigIndex.PROPERTIES] };
        const physicalDisplays = config[ConfigIndex.PHYSICAL_DISPLAYS].map(pd => [...pd]);

        const duplicatedConfig = [newName, hash, logicalMonitors, properties, physicalDisplays];

        const extraConfigs = parseExtraConfigs(this.#settings);
        if (extraConfigs[oldName]) {
            const copiedExtra = JSON.parse(JSON.stringify(extraConfigs[oldName]));
            delete copiedExtra['shortcut-slot'];
            delete copiedExtra['shortcut-key'];
            extraConfigs[newName] = copiedExtra;
            this.#settings.set_string('configs-extra', JSON.stringify(extraConfigs));
        }

        this.#configs.splice(index + 1, 0, duplicatedConfig);
        this.#saveConfigs();
        this.#showToast(_(`Duplicated as "${newName}"`));
    }

    #onSettingsClicked(index) {
        const config = this.#configs[index];
        const configName = config[ConfigIndex.NAME];

        const extraConfigs = parseExtraConfigs(this.#settings);
        const extra = extraConfigs[configName] || {};

        const dialog = new Adw.Dialog({
            title: _(`Actions: ${configName}`),
            content_width: 540,
            content_height: 620,
        });

        const toolbarView = new Adw.ToolbarView();
        const headerBar = new Adw.HeaderBar({
            show_start_title_buttons: false,
            show_end_title_buttons: false,
        });

        const cancelBtn = new Gtk.Button({ label: _('Cancel') });
        cancelBtn.connect('clicked', () => dialog.close());
        headerBar.pack_start(cancelBtn);

        const saveButton = new Gtk.Button({
            label: _('Save'),
            css_classes: ['suggested-action'],
        });
        headerBar.pack_end(saveButton);
        toolbarView.add_top_bar(headerBar);

        const page = new Adw.PreferencesPage();
        toolbarView.set_content(page);
        dialog.set_child(toolbarView);

        // --- Audio Settings Group ---
        const audioGroup = new Adw.PreferencesGroup({
            title: _('Audio Output'),
            description: _('Automatically switch the default PipeWire/PulseAudio sink and set volume when activating this scene.'),
        });
        page.add(audioGroup);

        const savedSink = extra['audio-sink'] || '';
        const savedSinkDesc = extra['audio-sink-desc'] || '';

        const audioSinkRow = new Adw.ComboRow({
            title: _('Output Device'),
            model: Gtk.StringList.new([_("Don't change audio output")]),
            selected: 0,
        });
        audioGroup.add(audioSinkRow);

        const volumeEnableRow = new Adw.SwitchRow({
            title: _('Set Volume Level'),
            active: extra['volume-enabled'] || false,
        });
        audioGroup.add(volumeEnableRow);

        const initialVol = extra['volume-level'] !== undefined ? extra['volume-level'] : 50;
        const volumeRow = new Adw.ActionRow({
            title: _('Volume'),
        });
        const volumeValueLabel = new Gtk.Label({
            label: `${initialVol}%`,
            width_chars: 5,
            xalign: 1,
            valign: Gtk.Align.CENTER,
            css_classes: ['dim-label', 'numeric'],
        });
        const volumeScale = Gtk.Scale.new_with_range(Gtk.Orientation.HORIZONTAL, 0, 100, 1);
        volumeScale.set_draw_value(false);
        volumeScale.set_value(initialVol);
        volumeScale.hexpand = true;
        volumeScale.valign = Gtk.Align.CENTER;
        volumeScale.connect('value-changed', () => {
            volumeValueLabel.label = `${Math.round(volumeScale.get_value())}%`;
        });
        const volBox = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 8,
            hexpand: true,
        });
        volBox.append(volumeScale);
        volBox.append(volumeValueLabel);
        volumeRow.add_suffix(volBox);
        audioGroup.add(volumeRow);
        volumeEnableRow.bind_property('active', volumeRow, 'sensitive', GObject.BindingFlags.SYNC_CREATE);

        // Populate audio sinks — preserve saved sink even if currently disconnected!
        let sinkEntries = []; // [{ name, desc }]
        getAudioSinksAsync((sinks) => {
            sinkEntries = [];
            const items = [_("Don't change audio output")];
            let selectedIdx = 0;

            sinks.forEach((sink, idx) => {
                const desc = sink.description || sink.name;
                sinkEntries.push({ name: sink.name, desc });
                items.push(desc);
                if (savedSink && savedSink === sink.name) {
                    selectedIdx = idx + 1;
                }
            });

            if (savedSink && selectedIdx === 0) {
                const offlineLabel = savedSinkDesc
                    ? `${savedSinkDesc} (${_('disconnected')})`
                    : `${savedSink} (${_('disconnected')})`;
                sinkEntries.push({ name: savedSink, desc: savedSinkDesc || savedSink });
                items.push(offlineLabel);
                selectedIdx = items.length - 1;
            }

            audioSinkRow.model = Gtk.StringList.new(items);
            audioSinkRow.selected = selectedIdx;
        });

        // --- Steam Group ---
        const steamGroup = new Adw.PreferencesGroup({
            title: _('Steam Big Picture'),
            description: _('Manage Steam Big Picture Mode when this scene is activated.'),
        });
        page.add(steamGroup);

        const steamModeRow = new Adw.ComboRow({
            title: _('Steam Action'),
            model: Gtk.StringList.new([
                _('No action'),
                _('Start Big Picture Mode'),
                _('Exit Big Picture Mode'),
                _('Exit Steam'),
            ]),
            selected: 0,
        });
        const steamMode = extra['steam-mode'] || 'none';
        if (steamMode === 'start') steamModeRow.selected = 1;
        else if (steamMode === 'exit-bigpicture') steamModeRow.selected = 2;
        else if (steamMode === 'stop') steamModeRow.selected = 3;
        steamGroup.add(steamModeRow);

        // --- Wake on LAN Group ---
        const wolGroup = new Adw.PreferencesGroup({
            title: _('Wake-on-LAN'),
            description: _('Broadcast a magic packet to wake a network-connected display or device.'),
        });
        page.add(wolGroup);

        const wolEnableRow = new Adw.SwitchRow({
            title: _('Enable Wake-on-LAN'),
            active: extra['wol-enabled'] || false,
        });
        wolGroup.add(wolEnableRow);

        const wolMacRow = new Adw.EntryRow({
            title: _('Target MAC Address (e.g., AA:BB:CC:DD:EE:FF)'),
            text: extra['wol-mac'] || '',
        });
        const testWolBtn = new Gtk.Button({
            label: _('Test'),
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
        });
        testWolBtn.connect('clicked', () => {
            const mac = wolMacRow.text.trim();
            if (!isValidMac(mac)) {
                this.#showToast(_('Invalid MAC address format.'));
                return;
            }
            if (sendWolTestPacket(mac)) {
                this.#showToast(_(`Sent Wake-on-LAN test packet to ${mac}`));
            } else {
                this.#showToast(_('Failed to send Wake-on-LAN packet.'));
            }
        });
        wolMacRow.add_suffix(testWolBtn);
        wolGroup.add(wolMacRow);

        wolEnableRow.bind_property('active', wolMacRow, 'sensitive', GObject.BindingFlags.SYNC_CREATE);

        // --- Webhook Group ---
        const webhookGroup = new Adw.PreferencesGroup({
            title: _('Webhook'),
            description: _('Trigger an HTTP request (e.g., Home Assistant) before switching displays.'),
        });
        page.add(webhookGroup);

        const webhookEnableRow = new Adw.SwitchRow({
            title: _('Enable Webhook'),
            active: extra['webhook-enabled'] || false,
        });
        webhookGroup.add(webhookEnableRow);

        const webhookUrlRow = new Adw.EntryRow({
            title: _('Webhook URL'),
            text: extra['webhook-url'] || '',
        });
        const testWebhookBtn = new Gtk.Button({
            label: _('Test'),
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
        });
        webhookUrlRow.add_suffix(testWebhookBtn);
        webhookGroup.add(webhookUrlRow);

        const methods = ['GET', 'POST', 'PUT'];
        const savedMethod = extra['webhook-method'] || 'GET';
        const methodIdx = Math.max(0, methods.indexOf(savedMethod));
        const methodRow = new Adw.ComboRow({
            title: _('HTTP Method'),
            model: Gtk.StringList.new(methods),
            selected: methodIdx,
        });
        webhookGroup.add(methodRow);

        const webhookPayloadRow = new Adw.EntryRow({
            title: _('Request Body / Payload'),
            text: extra['webhook-payload'] || '',
            visible: methodIdx > 0,
        });
        webhookGroup.add(webhookPayloadRow);

        webhookEnableRow.bind_property('active', webhookUrlRow, 'sensitive', GObject.BindingFlags.SYNC_CREATE);
        webhookEnableRow.bind_property('active', methodRow, 'sensitive', GObject.BindingFlags.SYNC_CREATE);
        webhookEnableRow.bind_property('active', webhookPayloadRow, 'sensitive', GObject.BindingFlags.SYNC_CREATE);

        methodRow.connect('notify::selected', () => {
            webhookPayloadRow.visible = methodRow.selected > 0;
        });

        testWebhookBtn.connect('clicked', () => {
            const url = webhookUrlRow.text.trim();
            const method = methods[methodRow.selected] || 'GET';
            const payload = webhookPayloadRow.text;
            if (!url.startsWith('http://') && !url.startsWith('https://')) {
                this.#showToast(_('Webhook URL must start with http:// or https://'));
                return;
            }
            testWebhookAsync(url, method, payload, (ok, msg) => {
                this.#showToast(ok ? _('Webhook test succeeded.') : `${_('Webhook test failed:')} ${msg}`);
            });
        });

        saveButton.connect('clicked', () => {
            if (wolEnableRow.active && wolMacRow.text.trim() && !isValidMac(wolMacRow.text.trim())) {
                this.#showToast(_('Please enter a valid MAC address (e.g., AA:BB:CC:DD:EE:FF).'));
                return;
            }
            if (webhookEnableRow.active && webhookUrlRow.text.trim() &&
                !webhookUrlRow.text.trim().startsWith('http://') &&
                !webhookUrlRow.text.trim().startsWith('https://')) {
                this.#showToast(_('Webhook URL must start with http:// or https://'));
                return;
            }

            let selectedSinkName = '';
            let selectedSinkDesc = '';
            if (audioSinkRow.selected > 0 && sinkEntries[audioSinkRow.selected - 1]) {
                selectedSinkName = sinkEntries[audioSinkRow.selected - 1].name;
                selectedSinkDesc = sinkEntries[audioSinkRow.selected - 1].desc;
            }

            const steamModes = ['none', 'start', 'exit-bigpicture', 'stop'];
            const finalSteamMode = steamModes[steamModeRow.selected] || 'none';

            const currentExtraConfigs = parseExtraConfigs(this.#settings);
            const existingEntry = currentExtraConfigs[configName] || {};

            currentExtraConfigs[configName] = {
                ...existingEntry,
                'webhook-enabled': webhookEnableRow.active,
                'webhook-url': webhookUrlRow.text.trim(),
                'webhook-method': methods[methodRow.selected] || 'GET',
                'webhook-payload': webhookPayloadRow.text,
                'wol-enabled': wolEnableRow.active,
                'wol-mac': wolMacRow.text.trim(),
                'steam-mode': finalSteamMode,
                'audio-sink': selectedSinkName,
                'audio-sink-desc': selectedSinkDesc,
                'volume-enabled': volumeEnableRow.active,
                'volume-level': Math.round(volumeScale.get_value()),
            };

            this.#settings.set_string('configs-extra', JSON.stringify(currentExtraConfigs));
            this.#showToast(_(`Saved actions for "${configName}"`));
            dialog.close();
        });

        dialog.present(this.#root);
    }

    #onOverwriteClicked(index) {
        if (!this.#displayConfigSwitcher || !this.#displayConfigSwitcher.hasState()) return;
        const currentConfig = this.#displayConfigSwitcher.getMonitorsConfig();
        if (currentConfig === null) return;

        const originalName = this.#configs[index][ConfigIndex.NAME];

        const confirmDialog = new Adw.AlertDialog({
            heading: _('Update Scene Layout'),
            body: _(`Overwrite "${originalName}" with your currently active display arrangement?`),
        });
        confirmDialog.add_response('cancel', _('Cancel'));
        confirmDialog.add_response('confirm', _('Update'));
        confirmDialog.set_response_appearance('confirm', Adw.ResponseAppearance.DESTRUCTIVE);
        confirmDialog.set_close_response('cancel');

        confirmDialog.connect('response', (_, response) => {
            if (response === 'confirm') {
                currentConfig[ConfigIndex.NAME] = originalName;
                this.#configs[index] = currentConfig;
                this.#saveConfigs();
                this.#showToast(_(`Updated "${originalName}" with current layout`));
            }
        });
        confirmDialog.present(this.#root);
    }

    #onEditConfigClicked(index) {
        const config = this.#configs[index];
        const originalName = config[ConfigIndex.NAME];

        const dialog = new Adw.Dialog({
            title: _(`Layout: ${originalName}`),
            content_width: 680,
            content_height: 680,
        });

        const toolbarView = new Adw.ToolbarView();
        const headerBar = new Adw.HeaderBar({
            show_start_title_buttons: false,
            show_end_title_buttons: false,
        });

        const cancelBtn = new Gtk.Button({ label: _('Cancel') });
        cancelBtn.connect('clicked', () => dialog.close());
        headerBar.pack_start(cancelBtn);

        const viewStack = new Adw.ViewStack();
        const viewSwitcher = new Adw.ViewSwitcher({
            stack: viewStack,
            policy: Adw.ViewSwitcherPolicy.WIDE,
        });
        headerBar.set_title_widget(viewSwitcher);

        const saveButton = new Gtk.Button({
            label: _('Save'),
            css_classes: ['suggested-action'],
        });
        headerBar.pack_end(saveButton);
        toolbarView.add_top_bar(headerBar);

        // GUI Form Page
        const guiScroll = new Gtk.ScrolledWindow({
            vexpand: true,
            hexpand: true,
        });

        let editorState = buildLayoutEditorGUI(config, this.#displayConfigSwitcher);
        guiScroll.set_child(editorState.guiBox);

        // JSON Editor Page
        const jsonScroll = new Gtk.ScrolledWindow({
            vexpand: true,
            hexpand: true,
        });
        const textView = new Gtk.TextView({
            monospace: true,
            left_margin: 12,
            right_margin: 12,
            top_margin: 12,
            bottom_margin: 12,
        });
        const jsonFriendly = configToJSONFriendly(config);
        textView.get_buffer().set_text(JSON.stringify(jsonFriendly, null, 2), -1);
        jsonScroll.set_child(textView);

        viewStack.add_titled_with_icon(guiScroll, 'gui', _('Visual Form'), 'view-grid-symbolic');
        viewStack.add_titled_with_icon(jsonScroll, 'json', _('JSON'), 'accessories-text-editor-symbolic');

        toolbarView.set_content(viewStack);
        dialog.set_child(toolbarView);

        const compileJSONConfig = () => {
            const buffer = textView.get_buffer();
            const text = buffer.get_text(buffer.get_start_iter(), buffer.get_end_iter(), true);
            const parsed = JSON.parse(text);
            if (!Array.isArray(parsed) || parsed.length !== 5) {
                throw new Error(_('Configuration must be a JSON array of length 5: [name, hash, logicalMonitors, properties, physicalDisplays].'));
            }
            return configFromJSONFriendly(parsed);
        };

        let suppressSync = false;
        viewStack.connect('notify::visible-child-name', () => {
            if (suppressSync) return;
            const activeChild = viewStack.visible_child_name;
            if (activeChild === 'json') {
                try {
                    const currentConfig = editorState.compileConfig();
                    const friendly = configToJSONFriendly(currentConfig);
                    textView.get_buffer().set_text(JSON.stringify(friendly, null, 2), -1);
                } catch (e) {
                    const errDlg = new Adw.AlertDialog({
                        heading: _('Validation Error'),
                        body: e.message || String(e),
                    });
                    errDlg.add_response('ok', _('OK'));
                    errDlg.present(dialog);
                    GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                        suppressSync = true;
                        viewStack.visible_child_name = 'gui';
                        suppressSync = false;
                        return GLib.SOURCE_REMOVE;
                    });
                }
            } else if (activeChild === 'gui') {
                try {
                    const newConfig = compileJSONConfig();
                    editorState = buildLayoutEditorGUI(newConfig, this.#displayConfigSwitcher);
                    guiScroll.set_child(editorState.guiBox);
                } catch (e) {
                    const errDlg = new Adw.AlertDialog({
                        heading: _('Invalid JSON'),
                        body: e.message || String(e),
                    });
                    errDlg.add_response('ok', _('OK'));
                    errDlg.present(dialog);
                    GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                        suppressSync = true;
                        viewStack.visible_child_name = 'json';
                        suppressSync = false;
                        return GLib.SOURCE_REMOVE;
                    });
                }
            }
        });

        saveButton.connect('clicked', () => {
            let finalConfig;
            try {
                finalConfig = (viewStack.visible_child_name === 'gui')
                    ? editorState.compileConfig()
                    : compileJSONConfig();

                const newName = finalConfig[ConfigIndex.NAME].trim();
                if (!newName) {
                    throw new Error(_('Scene name cannot be empty.'));
                }
                if (newName !== originalName && this.#configs.some(c => c[ConfigIndex.NAME] === newName)) {
                    throw new Error(_(`A scene named "${newName}" already exists.`));
                }
                finalConfig[ConfigIndex.NAME] = newName;
            } catch (e) {
                const errDlg = new Adw.AlertDialog({
                    heading: _('Validation Error'),
                    body: e.message || String(e),
                });
                errDlg.add_response('ok', _('OK'));
                errDlg.present(dialog);
                return;
            }

            updateConfigHash(finalConfig);
            const newName = finalConfig[ConfigIndex.NAME];
            if (newName !== originalName) {
                this.#migrateExtraConfigName(originalName, newName);
            }
            this.#configs[index] = finalConfig;
            this.#saveConfigs();
            this.#showToast(_(`Saved layout for "${newName}"`));
            dialog.close();
        });

        dialog.present(this.#root);
    }

    #updateConfigShortcuts() {
        const listBox = this.#builder?.get_object('configShortcutListBox');
        const group = this.#builder?.get_object('configShortcutGroup');
        if (!listBox || !group) return;

        for (let row; (row = listBox.get_last_child()) !== null;) {
            listBox.remove(row);
        }

        const extraConfigs = parseExtraConfigs(this.#settings);

        if (this.#configs.length === 0) {
            group.visible = false;
            return;
        }
        group.visible = true;

        const updateSlotCountDesc = () => {
            let used = 0;
            for (let i = 0; i < 10; i++) {
                const acc = this.#settings.get_strv(`shortcut-${i}`);
                if (acc.length > 0 && acc[0]) used++;
            }
            group.description = _(`Assign direct hotkeys to specific scenes (${used} of 10 slots used).`);
        };
        updateSlotCountDesc();

        for (const config of this.#configs) {
            const configName = config[ConfigIndex.NAME];

            const row = new Adw.ActionRow({
                title: GLib.markup_escape_text(configName, -1),
                subtitle: GLib.markup_escape_text(getConfigSummary(config, true), -1),
            });

            const shortcutLabel = new Gtk.ShortcutLabel({
                valign: Gtk.Align.CENTER,
                disabled_text: _('Disabled'),
            });
            row.add_suffix(shortcutLabel);

            const editShortcutBtn = new Gtk.Button({
                icon_name: 'document-edit-symbolic',
                valign: Gtk.Align.CENTER,
                tooltip_text: _('Set Shortcut'),
                css_classes: ['flat'],
            });
            row.add_suffix(editShortcutBtn);

            const clearShortcutBtn = new Gtk.Button({
                icon_name: 'edit-clear-symbolic',
                valign: Gtk.Align.CENTER,
                tooltip_text: _('Disable Shortcut'),
                css_classes: ['flat'],
            });
            row.add_suffix(clearShortcutBtn);

            const extra = extraConfigs[configName] || {};
            let slot = Number.isInteger(extra['shortcut-slot']) ? extra['shortcut-slot'] : -1;

            const updateShortcutDisplay = () => {
                if (slot >= 0 && slot < 10) {
                    const accel = this.#settings.get_strv(`shortcut-${slot}`);
                    const val = (accel.length > 0 && accel[0]) ? accel[0] : '';
                    shortcutLabel.accelerator = val;
                    clearShortcutBtn.sensitive = (val !== '');
                } else {
                    shortcutLabel.accelerator = '';
                    clearShortcutBtn.sensitive = false;
                }
                updateSlotCountDesc();
            };
            updateShortcutDisplay();

            editShortcutBtn.connect('clicked', () => {
                const shortcutDialog = PrefsWidgets.createShortcutDialog();
                shortcutDialog.shortcutLabel.set_accelerator(shortcutLabel.accelerator || '');

                const handlerId = shortcutDialog.connect('response', (_, response) => {
                    if (response === 'confirm') {
                        const newAccel = shortcutDialog.shortcutLabel.get_accelerator();
                        if (newAccel) {
                            const latestExtras = parseExtraConfigs(this.#settings);
                            if (slot === -1) {
                                const usedSlots = new Set();
                                for (const ex of Object.values(latestExtras)) {
                                    if (ex && Number.isInteger(ex['shortcut-slot']) && ex['shortcut-slot'] >= 0) {
                                        usedSlots.add(ex['shortcut-slot']);
                                    }
                                }
                                for (let i = 0; i < 10; i++) {
                                    if (!usedSlots.has(i)) {
                                        slot = i;
                                        break;
                                    }
                                }
                            }

                            if (slot === -1) {
                                const errDlg = new Adw.AlertDialog({
                                    heading: _('Shortcut Limit Reached'),
                                    body: _('All 10 scene shortcut slots are in use. Clear another shortcut first.'),
                                });
                                errDlg.add_response('ok', _('OK'));
                                errDlg.present(this.#root);
                                shortcutDialog.disconnect(handlerId);
                                return;
                            }

                            // Deduplicate conflicting accelerators across slots
                            for (let i = 0; i < 10; i++) {
                                if (i !== slot) {
                                    const acc = this.#settings.get_strv(`shortcut-${i}`);
                                    if (acc.length > 0 && acc[0] === newAccel) {
                                        this.#settings.set_strv(`shortcut-${i}`, []);
                                    }
                                }
                            }

                            this.#settings.set_strv(`shortcut-${slot}`, [newAccel]);

                            latestExtras[configName] = {
                                ...latestExtras[configName],
                                'shortcut-slot': slot,
                                'shortcut-key': `shortcut-${slot}`,
                            };
                            this.#settings.set_string('configs-extra', JSON.stringify(latestExtras));
                            updateShortcutDisplay();
                        }
                    }
                    shortcutDialog.disconnect(handlerId);
                });
                shortcutDialog.present(row);
            });

            clearShortcutBtn.connect('clicked', () => {
                if (slot >= 0 && slot < 10) {
                    this.#settings.set_strv(`shortcut-${slot}`, []);
                    const latestExtras = parseExtraConfigs(this.#settings);
                    if (latestExtras[configName]) {
                        latestExtras[configName]['shortcut-slot'] = -1;
                        latestExtras[configName]['shortcut-key'] = '';
                        this.#settings.set_string('configs-extra', JSON.stringify(latestExtras));
                    }
                    slot = -1;
                    updateShortcutDisplay();
                }
            });

            listBox.append(row);
        }
    }
}

function isValidMac(mac) {
    return /^([0-9A-Fa-f]{2}[:-]?){5}[0-9A-Fa-f]{2}$/.test(mac.trim());
}

function sendWolTestPacket(macAddress) {
    try {
        const cleanMac = macAddress.trim().replace(/[:-]/g, '');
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
        return true;
    } catch (e) {
        console.warn(`[DisplayScenes] Test WOL failed: ${e}`);
        return false;
    }
}

function testWebhookAsync(url, method, payload, callback) {
    const argv = ['curl', '-sS', '--fail-with-body', '--connect-timeout', '5', '--max-time', '10', '-o', '/dev/null'];
    if (method) argv.push('-X', method);
    if ((method === 'POST' || method === 'PUT') && payload) {
        const trimmed = payload.trim();
        if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
            argv.push('-H', 'Content-Type: application/json');
        }
        argv.push('-d', payload);
    }
    argv.push(url);

    try {
        const proc = new Gio.Subprocess({
            argv,
            flags: Gio.SubprocessFlags.STDERR_PIPE,
        });
        proc.init(null);
        proc.communicate_utf8_async(null, null, (obj, res) => {
            try {
                const [, , stderr] = obj.communicate_utf8_finish(res);
                if (obj.get_successful()) {
                    callback(true, '');
                } else {
                    callback(false, stderr?.trim() || `Exit ${obj.get_exit_status()}`);
                }
            } catch (e) {
                callback(false, e.message || String(e));
            }
        });
    } catch (e) {
        callback(false, e.message || String(e));
    }
}

function configToJSONFriendly(config) {
    const name = config[ConfigIndex.NAME];
    const hash = config[ConfigIndex.HASH];

    const logicalMonitors = config[ConfigIndex.LOGICAL_MONITORS].map(lm => {
        const monitors = lm[5].map(m => {
            const props = {};
            if (m[2]) {
                for (const [k, v] of Object.entries(m[2])) {
                    props[k] = (v instanceof GLib.Variant) ? v.unpack() : v;
                }
            }
            return [m[0], m[1], props];
        });
        return [lm[0], lm[1], lm[2], lm[3], lm[4], monitors];
    });

    const properties = {};
    if (config[ConfigIndex.PROPERTIES]) {
        for (const [k, v] of Object.entries(config[ConfigIndex.PROPERTIES])) {
            properties[k] = (v instanceof GLib.Variant) ? v.unpack() : v;
        }
    }

    return [name, hash, logicalMonitors, properties, config[ConfigIndex.PHYSICAL_DISPLAYS]];
}

function configFromJSONFriendly(jsonObj) {
    const name = jsonObj[0];
    const hash = jsonObj[1];

    const logicalMonitors = jsonObj[2].map(lm => {
        const monitors = lm[5].map(m => [m[0], m[1], normalizeVariantProps(m[2])]);
        return [lm[0], lm[1], lm[2], lm[3], lm[4], monitors];
    });

    const properties = normalizeVariantProps(jsonObj[3]);
    return [name, hash, logicalMonitors, properties, jsonObj[4]];
}

function buildLayoutEditorGUI(config, displayConfigSwitcher) {
    const guiBox = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 16,
        margin_start: 18,
        margin_end: 18,
        margin_top: 16,
        margin_bottom: 18,
    });

    // Live Proportional Preview Card
    const previewCard = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        css_classes: ['card', 'dcs-preview-card'],
    });
    const previewArea = new Gtk.DrawingArea({
        height_request: 150,
        hexpand: true,
    });
    previewCard.append(previewArea);
    guiBox.append(previewCard);

    const generalGroup = new Adw.PreferencesGroup({
        title: _('Scene'),
    });
    guiBox.append(generalGroup);

    const nameRow = new Adw.EntryRow({
        title: _('Scene Name'),
        text: config[ConfigIndex.NAME],
    });
    generalGroup.add(nameRow);

    const autoAlignBtn = new Gtk.Button({
        label: _('Auto-Align Side-by-Side'),
        valign: Gtk.Align.CENTER,
        css_classes: ['flat'],
    });
    const alignRow = new Adw.ActionRow({
        title: _('Arrange Enabled Displays'),
        subtitle: _('Snap active monitors horizontally from (0, 0) without overlaps.'),
    });
    alignRow.add_suffix(autoAlignBtn);
    generalGroup.add(alignRow);

    const logicalMonitors = config[ConfigIndex.LOGICAL_MONITORS] || [];
    const physicalDisplays = config[ConfigIndex.PHYSICAL_DISPLAYS] || [];
    const monitorRows = [];
    let updatingPrimary = false;

    const requestPreviewRedraw = () => {
        previewArea.queue_draw();
    };

    for (const dispId of physicalDisplays) {
        const connector = dispId[0];
        const friendlyName = displayConfigSwitcher?.getFriendlyNameForMonitor(connector) || dispId[2] || connector;

        let enabledLM = null;
        let monitorInLM = null;
        for (const lm of logicalMonitors) {
            for (const m of (lm[5] || [])) {
                if (m[0] === connector) {
                    enabledLM = lm;
                    monitorInLM = m;
                    break;
                }
            }
            if (enabledLM) break;
        }

        const isEnabled = enabledLM !== null;

        const lmGroup = new Adw.PreferencesGroup({
            title: GLib.markup_escape_text(friendlyName, -1),
            description: `${_('Connector:')} ${connector}`,
        });
        guiBox.append(lmGroup);

        const enableRow = new Adw.SwitchRow({
            title: _('Enabled'),
            active: isEnabled,
        });
        lmGroup.add(enableRow);

        const primaryRow = new Adw.SwitchRow({
            title: _('Primary Display'),
            active: enabledLM ? !!enabledLM[4] : false,
        });
        lmGroup.add(primaryRow);

        const modes = displayConfigSwitcher?.getModesForMonitor(connector) || [];
        const currentModeId = monitorInLM ? monitorInLM[1] : '';
        let getSelectedModeId;
        let getModeDimensions;
        let modeCombo = null;
        let scaleRow;
        let getSelectedScale;

        if (modes.length > 0) {
            const modeStrings = [];
            let selectedIdx = 0;
            modes.forEach((mode, idx) => {
                modeStrings.push(`${mode.width}×${mode.height} @ ${mode.rate} Hz`);
                if (mode.id === currentModeId) {
                    selectedIdx = idx;
                }
            });

            modeCombo = new Adw.ComboRow({
                title: _('Resolution & Refresh Rate'),
                model: Gtk.StringList.new(modeStrings),
                selected: selectedIdx,
            });
            lmGroup.add(modeCombo);

            getSelectedModeId = () => {
                const sel = modeCombo.selected;
                return (sel >= 0 && sel < modes.length) ? modes[sel].id : currentModeId;
            };
            getModeDimensions = () => {
                const sel = modeCombo.selected;
                if (sel >= 0 && sel < modes.length) {
                    return { w: modes[sel].width, h: modes[sel].height };
                }
                return parseModeDimensions(currentModeId);
            };

            scaleRow = new Adw.ComboRow({
                title: _('Scale'),
            });

            let currentScaleVal = enabledLM ? enabledLM[2] : 1.0;
            let updatingScales = false;

            getSelectedScale = () => {
                const modeIdx = modeCombo.selected;
                if (modeIdx >= 0 && modeIdx < modes.length) {
                    const supported = modes[modeIdx].supportedScales || [1.0];
                    const scaleIdx = scaleRow.selected;
                    if (scaleIdx >= 0 && scaleIdx < supported.length) {
                        return supported[scaleIdx];
                    }
                }
                return enabledLM ? enabledLM[2] : 1.0;
            };

            const updateScalesForMode = (modeIdx) => {
                if (modeIdx < 0 || modeIdx >= modes.length) return;
                updatingScales = true;
                const supported = modes[modeIdx].supportedScales || [1.0];
                const strings = supported.map(s => `${Math.round(s * 100)}%`);
                scaleRow.model = Gtk.StringList.new(strings);

                let closestIdx = 0;
                let minDiff = Infinity;
                supported.forEach((s, idx) => {
                    const diff = Math.abs(s - currentScaleVal);
                    if (diff < minDiff) {
                        minDiff = diff;
                        closestIdx = idx;
                    }
                });
                scaleRow.selected = closestIdx;
                updatingScales = false;
            };

            modeCombo.connect('notify::selected', () => {
                updateScalesForMode(modeCombo.selected);
                requestPreviewRedraw();
            });
            scaleRow.connect('notify::selected', () => {
                if (!updatingScales) {
                    currentScaleVal = getSelectedScale();
                    requestPreviewRedraw();
                }
            });
            updateScalesForMode(modeCombo.selected);
        } else {
            const modeEntry = new Adw.EntryRow({
                title: _('Mode ID (e.g., 3840x2160@120.000)'),
                text: currentModeId || '1920x1080@60',
            });
            modeEntry.connect('changed', requestPreviewRedraw);
            lmGroup.add(modeEntry);
            getSelectedModeId = () => modeEntry.text.trim();
            getModeDimensions = () => parseModeDimensions(modeEntry.text.trim());

            scaleRow = new Adw.EntryRow({
                title: _('Scale'),
                text: enabledLM ? String(enabledLM[2]) : '1',
            });
            scaleRow.connect('changed', requestPreviewRedraw);
            getSelectedScale = () => {
                const val = parseFloat(scaleRow.text);
                return Number.isNaN(val) ? 1.0 : val;
            };
        }

        const xRow = new Adw.SpinRow({
            title: _('X Position'),
            adjustment: new Gtk.Adjustment({
                value: enabledLM ? enabledLM[0] : 0,
                lower: -16384,
                upper: 16384,
                step_increment: 1,
                page_increment: 100,
            }),
        });
        xRow.connect('notify::value', requestPreviewRedraw);
        lmGroup.add(xRow);

        const yRow = new Adw.SpinRow({
            title: _('Y Position'),
            adjustment: new Gtk.Adjustment({
                value: enabledLM ? enabledLM[1] : 0,
                lower: -16384,
                upper: 16384,
                step_increment: 1,
                page_increment: 100,
            }),
        });
        yRow.connect('notify::value', requestPreviewRedraw);
        lmGroup.add(yRow);

        lmGroup.add(scaleRow);

        const rotationRow = new Adw.ComboRow({
            title: _('Orientation'),
            model: Gtk.StringList.new([
                _('Landscape (0°)'),
                _('Portrait Right (90°)'),
                _('Landscape Flipped (180°)'),
                _('Portrait Left (270°)'),
            ]),
            selected: (enabledLM && enabledLM[3] <= 3) ? enabledLM[3] : 0,
        });
        rotationRow.connect('notify::selected', requestPreviewRedraw);
        lmGroup.add(rotationRow);

        let colorModeVal = 0;
        let underscanningVal = false;
        let originalProps = {};

        if (monitorInLM && monitorInLM[2]) {
            originalProps = monitorInLM[2];
            const cm = originalProps['color-mode'];
            if (cm !== undefined) {
                colorModeVal = (cm instanceof GLib.Variant) ? cm.unpack() : cm;
            }
            const us = originalProps['underscanning'];
            if (us !== undefined) {
                underscanningVal = (us instanceof GLib.Variant) ? us.unpack() : us;
            }
        }

        const colorModeCombo = new Adw.ComboRow({
            title: _('Color Mode'),
            model: Gtk.StringList.new([
                _('Default'),
                _('Native (Wide Gamut SDR)'),
                _('HDR (PQ / BT.2100)'),
            ]),
            selected: (colorModeVal >= 0 && colorModeVal <= 2) ? colorModeVal : 0,
        });
        lmGroup.add(colorModeCombo);

        const underscanningRow = new Adw.SwitchRow({
            title: _('Underscanning'),
            active: underscanningVal,
        });
        lmGroup.add(underscanningRow);

        const dependentRows = [primaryRow, modeCombo, scaleRow, xRow, yRow, rotationRow, colorModeCombo, underscanningRow].filter(Boolean);
        for (const r of dependentRows) {
            enableRow.bind_property('active', r, 'sensitive', GObject.BindingFlags.SYNC_CREATE);
        }

        enableRow.connect('notify::active', requestPreviewRedraw);

        const infoObj = {
            connector,
            dispId,
            enableRow,
            primaryRow,
            getSelectedModeId,
            getModeDimensions,
            xRow,
            yRow,
            getSelectedScale,
            rotationRow,
            colorModeCombo,
            underscanningRow,
            originalProps,
        };

        // Mutually exclusive Primary Display switches
        primaryRow.connect('notify::active', () => {
            if (updatingPrimary) return;
            if (primaryRow.active) {
                updatingPrimary = true;
                for (const other of monitorRows) {
                    if (other !== infoObj && other.primaryRow.active) {
                        other.primaryRow.active = false;
                    }
                }
                updatingPrimary = false;
            }
            requestPreviewRedraw();
        });

        monitorRows.push(infoObj);
    }

    autoAlignBtn.connect('clicked', () => {
        let cursorX = 0;
        for (const mInfo of monitorRows) {
            if (!mInfo.enableRow.active) continue;
            mInfo.xRow.value = cursorX;
            mInfo.yRow.value = 0;
            const dims = mInfo.getModeDimensions();
            const rot = mInfo.rotationRow.selected;
            const scale = mInfo.getSelectedScale() || 1.0;
            const logicalW = Math.round(((rot === 1 || rot === 3) ? dims.h : dims.w) / scale);
            cursorX += logicalW;
        }
        requestPreviewRedraw();
    });

    previewArea.set_draw_func((_area, cr, width, height) => {
        cr.save();
        cr.setOperator(Cairo.Operator.CLEAR);
        cr.paint();
        cr.restore();

        const active = [];
        for (const mInfo of monitorRows) {
            if (!mInfo.enableRow.active) continue;
            const dims = mInfo.getModeDimensions();
            const rot = mInfo.rotationRow.selected;
            const scale = mInfo.getSelectedScale() || 1.0;
            let w = (rot === 1 || rot === 3) ? dims.h : dims.w;
            let h = (rot === 1 || rot === 3) ? dims.w : dims.h;
            w = Math.max(200, w / scale);
            h = Math.max(200, h / scale);
            active.push({
                connector: mInfo.connector,
                resLabel: `${dims.w}×${dims.h}`,
                x: Math.round(mInfo.xRow.value),
                y: Math.round(mInfo.yRow.value),
                w,
                h,
                primary: mInfo.primaryRow.active,
            });
        }

        if (active.length === 0) return;

        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const p of active) {
            minX = Math.min(minX, p.x);
            minY = Math.min(minY, p.y);
            maxX = Math.max(maxX, p.x + p.w);
            maxY = Math.max(maxY, p.y + p.h);
        }

        const totalW = Math.max(1, maxX - minX);
        const totalH = Math.max(1, maxY - minY);
        const margin = 10;
        const scaleFactor = Math.min((width - 2 * margin) / totalW, (height - 2 * margin) / totalH);
        const offsetX = margin + (width - 2 * margin - totalW * scaleFactor) / 2;
        const offsetY = margin + (height - 2 * margin - totalH * scaleFactor) / 2;

        for (const p of active) {
            const rx = offsetX + (p.x - minX) * scaleFactor;
            const ry = offsetY + (p.y - minY) * scaleFactor;
            const rw = Math.max(24, p.w * scaleFactor);
            const rh = Math.max(18, p.h * scaleFactor);

            const radius = 6;
            cr.newSubPath();
            cr.arc(rx + radius, ry + radius, radius, Math.PI, 1.5 * Math.PI);
            cr.arc(rx + rw - radius, ry + radius, radius, 1.5 * Math.PI, 2 * Math.PI);
            cr.arc(rx + rw - radius, ry + rh - radius, radius, 0, 0.5 * Math.PI);
            cr.arc(rx + radius, ry + rh - radius, radius, 0.5 * Math.PI, Math.PI);
            cr.closePath();

            if (p.primary) {
                cr.setSourceRGBA(0.21, 0.52, 0.89, 0.28);
                cr.fillPreserve();
                cr.setSourceRGBA(0.21, 0.52, 0.89, 0.95);
                cr.setLineWidth(2.0);
            } else {
                cr.setSourceRGBA(0.55, 0.55, 0.55, 0.16);
                cr.fillPreserve();
                cr.setSourceRGBA(0.60, 0.60, 0.60, 0.65);
                cr.setLineWidth(1.4);
            }
            cr.stroke();

            // Connector & resolution label centered in monitor rectangle
            cr.selectFontFace('Sans', Cairo.FontSlant.NORMAL, Cairo.FontWeight.BOLD);
            cr.setFontSize(Math.min(12, Math.max(9, rh * 0.20)));
            const title = p.primary ? `★ ${p.connector}` : p.connector;
            const ext = cr.textExtents(title);
            if (rw > ext.width + 8 && rh > 24) {
                cr.setSourceRGBA(1, 1, 1, 0.92);
                cr.moveTo(rx + (rw - ext.width) / 2, ry + rh / 2 - 2);
                cr.showText(title);

                cr.selectFontFace('Sans', Cairo.FontSlant.NORMAL, Cairo.FontWeight.NORMAL);
                cr.setFontSize(Math.min(10, Math.max(8, rh * 0.15)));
                const subExt = cr.textExtents(p.resLabel);
                if (rw > subExt.width + 8 && rh > 38) {
                    cr.setSourceRGBA(1, 1, 1, 0.65);
                    cr.moveTo(rx + (rw - subExt.width) / 2, ry + rh / 2 + 12);
                    cr.showText(p.resLabel);
                }
            }
        }
    });

    const compileConfig = () => {
        const name = nameRow.text.trim();
        if (!name) {
            throw new Error(_('Scene name cannot be empty.'));
        }

        const activeMonitors = [];
        let primaryCount = 0;

        for (const mInfo of monitorRows) {
            if (!mInfo.enableRow.active) continue;

            if (typeof mInfo.xRow.update === 'function') mInfo.xRow.update();
            if (typeof mInfo.yRow.update === 'function') mInfo.yRow.update();

            const x = Math.round(mInfo.xRow.value);
            const y = Math.round(mInfo.yRow.value);
            const scale = mInfo.getSelectedScale();
            if (Number.isNaN(scale) || scale <= 0) {
                throw new Error(_(`Scale for monitor ${mInfo.connector} must be a positive number.`));
            }

            const transform = mInfo.rotationRow.selected;
            const primary = mInfo.primaryRow.active;
            if (primary) primaryCount++;

            const modeId = mInfo.getSelectedModeId();
            if (!modeId) {
                throw new Error(_(`Resolution/Mode ID for monitor ${mInfo.connector} cannot be empty.`));
            }

            const props = { ...mInfo.originalProps };
            const colorModeVal = mInfo.colorModeCombo.selected;
            if (colorModeVal > 0) {
                props['color-mode'] = GLib.Variant.new_uint32(colorModeVal);
            } else {
                delete props['color-mode'];
            }

            if (mInfo.underscanningRow.active) {
                props['underscanning'] = GLib.Variant.new_boolean(true);
            } else {
                delete props['underscanning'];
            }

            activeMonitors.push({
                connector: mInfo.connector,
                x,
                y,
                scale,
                transform,
                primary,
                modeId,
                props,
            });
        }

        if (activeMonitors.length === 0) {
            throw new Error(_('At least one display must be enabled.'));
        }
        if (primaryCount === 0) {
            throw new Error(_('Exactly one enabled display must be marked as primary.'));
        }
        if (primaryCount > 1) {
            throw new Error(_('Only one display can be set as primary.'));
        }

        const coordGroups = new Map();
        for (const am of activeMonitors) {
            const key = `${am.x},${am.y}`;
            if (!coordGroups.has(key)) coordGroups.set(key, []);
            coordGroups.get(key).push(am);
        }

        const updatedLogicalMonitors = [];
        for (const amList of coordGroups.values()) {
            const first = amList[0];
            updatedLogicalMonitors.push([
                first.x,
                first.y,
                first.scale,
                first.transform,
                amList.some(am => am.primary),
                amList.map(am => [am.connector, am.modeId, am.props]),
            ]);
        }

        return [
            name,
            config[ConfigIndex.HASH],
            updatedLogicalMonitors,
            config[ConfigIndex.PROPERTIES],
            config[ConfigIndex.PHYSICAL_DISPLAYS],
        ];
    };

    return { guiBox, compileConfig };
}

function parseModeDimensions(modeId) {
    const match = (modeId || '').match(/(\d+)x(\d+)/);
    if (match) {
        return { w: parseInt(match[1], 10), h: parseInt(match[2], 10) };
    }
    return { w: 1920, h: 1080 };
}

function getAudioSinksAsync(callback) {
    try {
        const proc = new Gio.Subprocess({
            argv: ['pactl', '--format=json', 'list', 'sinks'],
            flags: Gio.SubprocessFlags.STDOUT_PIPE,
        });
        proc.init(null);
        proc.communicate_utf8_async(null, null, (obj, res) => {
            try {
                const [success, stdout] = obj.communicate_utf8_finish(res);
                if (success && stdout) {
                    callback(JSON.parse(stdout));
                    return;
                }
            } catch (e) {
                console.error(`[DisplayScenes] Failed to list sinks: ${e}`);
            }
            callback([]);
        });
    } catch (e) {
        console.error(`[DisplayScenes] Failed to start pactl: ${e}`);
        callback([]);
    }
}

function createLayoutThumbnail(config, isActive = false, isOffline = false, wReq = 50, hReq = 32) {
    const drawingArea = new Gtk.DrawingArea({
        width_request: wReq,
        height_request: hReq,
        valign: Gtk.Align.CENTER,
    });

    drawingArea.set_draw_func((_area, cr, width, height) => {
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
                const dims = parseModeDimensions(monitors[0][1]);
                w = dims.w;
                h = dims.h;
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

        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const p of parsed) {
            minX = Math.min(minX, p.x);
            minY = Math.min(minY, p.y);
            maxX = Math.max(maxX, p.x + p.w);
            maxY = Math.max(maxY, p.y + p.h);
        }

        const totalW = Math.max(1, maxX - minX);
        const totalH = Math.max(1, maxY - minY);
        const margin = 2;
        const scaleFactor = Math.min((width - 2 * margin) / totalW, (height - 2 * margin) / totalH);
        const offsetX = margin + (width - 2 * margin - totalW * scaleFactor) / 2;
        const offsetY = margin + (height - 2 * margin - totalH * scaleFactor) / 2;

        for (const p of parsed) {
            const rx = offsetX + (p.x - minX) * scaleFactor;
            const ry = offsetY + (p.y - minY) * scaleFactor;
            const rw = Math.max(4, p.w * scaleFactor);
            const rh = Math.max(4, p.h * scaleFactor);

            const radius = Math.min(2.0, rw / 4, rh / 4);
            cr.newSubPath();
            cr.arc(rx + radius, ry + radius, radius, Math.PI, 1.5 * Math.PI);
            cr.arc(rx + rw - radius, ry + radius, radius, 1.5 * Math.PI, 2 * Math.PI);
            cr.arc(rx + rw - radius, ry + rh - radius, radius, 0, 0.5 * Math.PI);
            cr.arc(rx + radius, ry + rh - radius, radius, 0.5 * Math.PI, Math.PI);
            cr.closePath();

            if (p.primary) {
                if (isActive) {
                    cr.setSourceRGBA(0.21, 0.52, 0.89, 0.45);
                    cr.fillPreserve();
                    cr.setSourceRGBA(0.38, 0.63, 0.92, 1.0);
                    cr.setLineWidth(1.5);
                } else if (isOffline) {
                    cr.setSourceRGBA(0.90, 0.65, 0.04, 0.25);
                    cr.fillPreserve();
                    cr.setSourceRGBA(0.90, 0.65, 0.04, 0.85);
                    cr.setLineWidth(1.2);
                } else {
                    cr.setSourceRGBA(0.14, 0.45, 0.82, 0.28);
                    cr.fillPreserve();
                    cr.setSourceRGBA(0.21, 0.52, 0.89, 0.85);
                    cr.setLineWidth(1.2);
                }
                cr.stroke();
            } else {
                cr.setSourceRGBA(0.5, 0.5, 0.5, 0.16);
                cr.fillPreserve();
                cr.setSourceRGBA(0.55, 0.55, 0.55, 0.55);
                cr.setLineWidth(1.0);
                cr.stroke();
            }
        }
    });

    return drawingArea;
}
