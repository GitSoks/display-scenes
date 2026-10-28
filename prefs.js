/* 
prefs.js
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

import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio'
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gtk from 'gi://Gtk';
import Cairo from 'gi://cairo';

import { ExtensionPreferences, gettext as _ } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import { PrefsWidgets } from './prefs_widgets.js';
import { DisplayConfigSwitcher } from './dbus.js';
import { configsMatch, updateConfigHash } from './config.js';

const NAME_INDEX = 0;
const HASH_INDEX = 1;
const LOGICAL_MONITORS_INDEX = 2;
const PROPERTIES_INDEX = 3;
const PHYSICAL_DISPLAYS_INDEX = 4;

export default class DisplayConfigSwitcherPreferences extends ExtensionPreferences
{
    /**
     * Gtk.Builder object associated with the extension
     * 
     * @type {?Gtk.Builder}
     */
    #builder = null;
    
    /**
     * List of saved display configurations
     *
     * @type {Array}
     */
    #configs = [];

    /**
     * Gio.Resource object associated with the extension
     * 
     * @type {?Gio.Resource}
     */
    #resource = null;

    /**
     * Root widget of the preferences window
     *
     * @type {?Gtk.Root}
     */ 
    #root = null;

    /**
     * Gio.Settings object associated with the extension
     *
     * @type {?Settings}
     */
    #settings = null;

    /**
     * DisplayConfigSwitcher instance to query current system config
     *
     * @type {?DisplayConfigSwitcher}
     */
    #displayConfigSwitcher = null;

    fillPreferencesWindow(window) {
        this.#settings = this.getSettings();
        this.#root = window.get_root();

        // Load and register gresources
        this.#resource = Gio.Resource.load(`${this.path}/resources.gresource`);
        Gio.resources_register(this.#resource);

        // Initialize preferences widgets now that gresource is loaded
        PrefsWidgets.initialize();

        // Load builder instance
        this.#builder = new Gtk.Builder();
        this.#builder.add_from_resource(
            `/org/gnome/Shell/Extensions/display-configuration-switcher-custom-sokolowski/ui/preferences_pages.ui`
        );

        this.#displayConfigSwitcher = new DisplayConfigSwitcher({ sync: true });
        
        // Add the Config Page
        const configPage = this.#builder.get_object('configPage');
        window.add(configPage);

        // Add the Startup Page
        const startupPage = this.#builder.get_object('startupPage');
        window.add(startupPage);
        this.#buildStartupPage();

        // Add the Shortcut Page
        const shortcutPage = this.#builder.get_object('shortcutPage');
        window.add(shortcutPage);

        // Create the Shortcut Page
        const shortcutListBox = this.#builder.get_object('shortcutListBox');
        const shortcutRowNext = PrefsWidgets.createShortcutRow(
            _('Switch to next available display configuration'),
            'display-configuration-switcher-shortcut-next', 
            this.getSettings()
        );
        shortcutListBox.append(shortcutRowNext);
        const shortcutRowPrevious = PrefsWidgets.createShortcutRow(
            _('Switch to previous available display configuration'),
            'display-configuration-switcher-shortcut-previous',
            this.getSettings()
        )
        shortcutListBox.append(shortcutRowPrevious);
        const shortcutRowSteamBigPicture = PrefsWidgets.createShortcutRow(
            _('Open Steam Big Picture Mode'),
            'display-configuration-switcher-shortcut-steam-bigpicture',
            this.getSettings()
        );
        shortcutListBox.append(shortcutRowSteamBigPicture);

        // Drag and Drop: Drop Handling
        const dropTarget = Gtk.DropTarget.new(GObject.TYPE_INT, Gdk.DragAction.MOVE);
        const configListBox =  this.#builder.get_object('configListbox');
        configListBox.add_controller(dropTarget);

        dropTarget.connect("drop", (_drop, value, _x, y) => {
            const targetRow = configListBox.get_row_at_y(y);
            if (!targetRow || value > this.#configs.length - 1) {
                return false;
            }
            const targetIndex = targetRow.get_index();
            const sourceIndex = value;

            const sourceConfig = this.#configs.splice(sourceIndex, 1)[0];

            this.#configs.splice(targetIndex, 0, sourceConfig);

            this.#saveConfigs();

            return true;
        })

        // Connect handler for changed configs
        this.#settings.connect('changed::configs', () => {
            this.#onConfigsChanged();
            this.#updateConfigShortcuts();
        });

        this.#settings.connect('changed::configs-extra', () => {
            this.#updateConfigGroup();   // refresh feature indicator icons
            this.#updateConfigShortcuts();
        });

        // Call handler for initial fill of config list
        this.#onConfigsChanged();
        this.#updateConfigShortcuts();

        const addCurrentConfigBtn = this.#builder.get_object('addCurrentConfigBtn');
        if (addCurrentConfigBtn) {
            addCurrentConfigBtn.connect('clicked', () => {
                this.#onAddCurrentConfig();
            });
            addCurrentConfigBtn.sensitive = this.#displayConfigSwitcher && this.#displayConfigSwitcher.hasState();
        }
        if (this.#displayConfigSwitcher) {
            this.#displayConfigSwitcher.connect('state-changed', () => {
                if (addCurrentConfigBtn) {
                    addCurrentConfigBtn.sensitive = this.#displayConfigSwitcher.hasState();
                }
                if (this.#settings && this.#builder) {
                    this.#updateConfigGroup();
                }
            });
        }

        // Handle the close-request signal to drop all references
        window.connect('close-request', () => {
            this.#builder = null;
            this.#configs = null;
            this.#resource = null;
            this.#root = null;
            this.#settings = null;
            this._bootConfigRow = null;
            if (this.#displayConfigSwitcher) {
                this.#displayConfigSwitcher.disconnectSignals();
                this.#displayConfigSwitcher = null;
            }

            PrefsWidgets.clear();
        });
    }

    #onConfigsChanged() {
        this.#configs = this.#settings.get_value('configs').deepUnpack();

        this.#updateConfigGroup();
        this.#refreshStartupConfigRow();
    }

    #buildStartupPage() {
        const startupListBox = this.#builder.get_object('startupListBox');

        const bootEnabledRow = new Adw.SwitchRow({
            title: _('Apply Configuration on Startup'),
            subtitle: _('Automatically apply a display configuration when GNOME Shell starts.'),
        });
        startupListBox.append(bootEnabledRow);

        this.#settings.bind('boot-on-startup', bootEnabledRow, 'active', Gio.SettingsBindFlags.DEFAULT);

        const autoApplyHotplugRow = new Adw.SwitchRow({
            title: _('Auto-apply on monitor connection/disconnection'),
            subtitle: _('Automatically apply the last matching configuration when displays change.'),
        });
        startupListBox.append(autoApplyHotplugRow);
        this.#settings.bind('auto-apply-hotplug', autoApplyHotplugRow, 'active', Gio.SettingsBindFlags.DEFAULT);

        const autoApplyTriggersActionsRow = new Adw.SwitchRow({
            title: _('Trigger actions on auto-apply'),
            subtitle: _('When automatically applying a profile on boot or monitor change, also run its actions (WoL, Webhooks, Steam, Audio).'),
        });
        startupListBox.append(autoApplyTriggersActionsRow);
        this.#settings.bind('auto-apply-triggers-actions', autoApplyTriggersActionsRow, 'active', Gio.SettingsBindFlags.DEFAULT);

        const bootConfigRow = new Adw.ComboRow({
            title: _('Configuration'),
        });
        startupListBox.append(bootConfigRow);

        bootEnabledRow.bind_property('active', bootConfigRow, 'sensitive', GObject.BindingFlags.SYNC_CREATE);

        // Store row reference for refreshes triggered by config changes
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
                // Offset by 1 for "Last Used" at index 0; ignore the optional "(missing)" entry
                const configIdx = sel - 1;
                if (configIdx < allConfigs.length) {
                    this.#settings.set_string('boot-startup-config-name', allConfigs[configIdx][NAME_INDEX]);
                }
            }
        });

        this.#settings.connect('changed::boot-startup-config-name', () => {
            this.#refreshStartupConfigRow();
        });

        // Add GDM configuration instructions
        const gdmGroup = new Adw.PreferencesGroup({
            title: _('Login Screen (GDM) Default'),
            description: _('Set the current configuration as the default before you log in. Apply your desired configuration from the quick settings menu first, then click "Set to Current Configuration".'),
        });
        const page = this.#builder.get_object('startupPage');
        page.add(gdmGroup);

        const gdmStatusRow = new Adw.ActionRow({
            title: _('Status'),
            subtitle: _('Checking...'),
        });
        gdmGroup.add(gdmStatusRow);

        const updateGdmStatus = () => {
            const file = Gio.File.new_for_path('/var/lib/gdm/.config/monitors.xml');
            if (file.query_exists(null)) {
                gdmStatusRow.subtitle = _('Custom configuration is set');
            } else {
                gdmStatusRow.subtitle = _('Using GNOME default');
            }
        };
        updateGdmStatus();

        const setGdmButton = new Gtk.Button({
            label: _('Set to Current Configuration'),
            margin_top: 12,
            css_classes: ['suggested-action'],
        });
        setGdmButton.connect('clicked', () => {
            const cmd = ['pkexec', 'sh', '-c', 'cp ~/.config/monitors.xml /var/lib/gdm/.config/monitors.xml && chown gdm:gdm /var/lib/gdm/.config/monitors.xml'];
            try {
                const proc = Gio.Subprocess.new(cmd, Gio.SubprocessFlags.NONE);
                proc.wait_check_async(null, (obj, res) => {
                    try {
                        if (obj.wait_check_finish(res)) {
                            updateGdmStatus();
                        }
                    } catch (e) {
                        console.warn(`[DisplaySwitcher] Failed to set GDM config: ${e}`);
                    }
                });
            } catch (e) {
                console.warn(`[DisplaySwitcher] Failed to launch pkexec: ${e}`);
            }
        });
        gdmGroup.add(setGdmButton);

        const resetGdmButton = new Gtk.Button({
            label: _('Reset to GNOME Default'),
            margin_top: 6,
            css_classes: ['destructive-action'],
        });
        resetGdmButton.connect('clicked', () => {
            const cmd = ['pkexec', 'sh', '-c', 'rm -f /var/lib/gdm/.config/monitors.xml'];
            try {
                const proc = Gio.Subprocess.new(cmd, Gio.SubprocessFlags.NONE);
                proc.wait_check_async(null, (obj, res) => {
                    try {
                        if (obj.wait_check_finish(res)) {
                            updateGdmStatus();
                        }
                    } catch (e) {
                        console.warn(`[DisplaySwitcher] Failed to reset GDM config: ${e}`);
                    }
                });
            } catch (e) {
                console.warn(`[DisplaySwitcher] Failed to launch pkexec: ${e}`);
            }
        });
        gdmGroup.add(resetGdmButton);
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
            const name = allConfigs[i][NAME_INDEX];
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
            ? _('Previously selected configuration no longer exists.')
            : '';

        this._updatingBootConfigRow = false;
    }

    #onAddCurrentConfig() {
        if (!this.#displayConfigSwitcher || !this.#displayConfigSwitcher.hasState()) {
            return;
        }

        const entry = new Gtk.Entry({
            placeholder_text: _('Configuration Name'),
            activates_default: true,
        });

        const dialog = new Adw.AlertDialog({
            heading: _('Add Current Display Config'),
            body: _('Enter a name for the current configuration.'),
            extra_child: entry,
        });
        dialog.add_response('cancel', _('Cancel'));
        dialog.add_response('save', _('Save'));
        dialog.set_response_appearance('save', Adw.ResponseAppearance.SUGGESTED);
        dialog.set_default_response('save');
        dialog.set_close_response('cancel');

        dialog.connect('response', (_, response) => {
            if (response === 'save') {
                const name = entry.text.trim();
                if (name) {
                    const currentConfig = this.#displayConfigSwitcher.getMonitorsConfig();
                    if (currentConfig !== null) {
                        currentConfig[NAME_INDEX] = name;
                        this.#configs.push(currentConfig);
                        this.#saveConfigs();
                        this.#onConfigsChanged();
                    }
                }
            }
        });
        dialog.present(this.#root);
    }

    #saveConfigs() {
        const configsVariant = new GLib.Variant('a(sua(iiduba(ssa{sv}))a{sv}a(ssss))', this.#configs);
        this.#settings.set_value('configs', configsVariant);
    }

    #prettyPrintConfig(config) {
        const hash = config[HASH_INDEX];
        const logicalMonitors = config[LOGICAL_MONITORS_INDEX];
        const properties = config[PROPERTIES_INDEX];
        const physicalDisplays = config[PHYSICAL_DISPLAYS_INDEX];
        let res = '';

        res += 'Logical monitors:\n';
        for (const [index, logicalMonitor] of logicalMonitors.entries()) {
            res +=
                `${index + 1})\t(x, y) = (${logicalMonitor[0]}, ${logicalMonitor[1]})\n` +
                `\tscale = ${logicalMonitor[2]}\n` +
                `\ttransform = ${logicalMonitor[3]}\n` +
                `\tprimary = ${logicalMonitor[4]}\n` +
                `\tmonitors:\n`;
            for (const [index, monitor] of logicalMonitor[5].entries()) {
                res +=
                    `\t${index + 1})\t- connector = ${monitor[0]}\n` +
                    `\t\t- monitor mode ID = ${monitor[1]}\n`;
                const underscanning = monitor[2]['underscanning'];
                if (underscanning !== undefined) {
                    res += `\t\t- underscanning = ${underscanning.get_boolean()}\n`;
                }
            }
        }

        res += 'Properties:\n';
        const layoutMode = properties['layout-mode'];
        if (layoutMode !== undefined) {
            res += `\tlayout-mode = ${layoutMode.get_uint32()}\n`;
        }

        res += 'Physical displays:\n';
        for (const [index, display] of physicalDisplays.entries()) {
            res +=
                `${index + 1})\t- connector = ${display[0]}\n` +
                `\t- vendor = ${display[1]}\n` +
                `\t- product = ${display[2]}\n` +
                `\t- serial = ${display[3]}\n`
        }

        res += `Config hash: ${hash}`;

        return res;
    }

    #updateConfigGroup() {
        const configListBox =  this.#builder.get_object('configListbox');
        for (let row; (row = configListBox.get_last_child()) !== null; ) {
            configListBox.remove(row);
        }

        // Load extra config settings once for feature indicator icons
        let extraConfigs = {};
        try {
            extraConfigs = JSON.parse(this.#settings.get_string('configs-extra') || '{}');
        } catch (_) {}

        // Determine the currently active display configuration for the active indicator
        const currentConfig = (this.#displayConfigSwitcher && this.#displayConfigSwitcher.hasState())
            ? this.#displayConfigSwitcher.getMonitorsConfig()
            : null;

        for (const [index, config] of this.#configs.entries()) {
            const row = PrefsWidgets.createConfigRow({});

            row.text = config[NAME_INDEX];
            row.title = this.#printPhysicalDisplays(config);
            row.tooltip_text = row.title;
            row.infoLabel.label = this.#prettyPrintConfig(config);

            row.connect('apply', () => { this.#onEditApply(index); });
            row.connect('remove-clicked', () => { this.#onRemoveClicked(index); });
            row.connect('settings-clicked', () => { this.#onSettingsClicked(index); });
            row.connect('overwrite-clicked', () => { this.#onOverwriteClicked(index); });
            row.connect('edit-config-clicked', () => { this.#onEditConfigClicked(index); });
            row.connect('duplicate-clicked', () => { this.#onDuplicateClicked(index); });

            const thumbnail = createLayoutThumbnail(config);
            row.add_prefix(thumbnail);

            // --- Right-side indicators: active checkmark + feature icons ---
            // Both are placed into the iconsSlot GtkBox which is the first
            // <child type="suffix"> in the template, so it sits to the LEFT of
            // the action buttons and to the RIGHT of the title/entry text.

            const extra = extraConfigs[config[NAME_INDEX]] || {};

            // Currently active configuration checkmark
            if (currentConfig !== null && configsMatch(config, currentConfig)) {
                row.iconsSlot.append(new Gtk.Image({
                    icon_name: 'emblem-ok-symbolic',
                    pixel_size: 16,
                    valign: Gtk.Align.CENTER,
                    tooltip_text: _('Currently active configuration'),
                    css_classes: ['accent'],
                }));
            }

            // Feature indicator icons
            const featureDefs = [];
            const _steamMode = extra['steam-mode'];
            if (_steamMode && _steamMode !== 'none') {
                if (_steamMode === 'start')
                    featureDefs.push({ icon: 'input-gaming-symbolic', tip: _('Steam: Start Big Picture Mode') });
                else if (_steamMode === 'exit-bigpicture')
                    featureDefs.push({ icon: 'go-home-symbolic', tip: _('Steam: Exit Big Picture Mode') });
                else if (_steamMode === 'stop')
                    featureDefs.push({ icon: 'media-playback-stop-symbolic', tip: _('Steam: Shutdown') });
            }
            if (extra['audio-sink'])
                featureDefs.push({ icon: 'audio-card-symbolic', tip: _('Switches audio output') });
            if (extra['wol-enabled'] && extra['wol-mac'])
                featureDefs.push({ icon: 'network-wired-symbolic', tip: _('Wake-on-LAN enabled') });
            if (extra['webhook-enabled'] && extra['webhook-url'])
                featureDefs.push({ icon: 'network-transmit-symbolic', tip: _('Webhook enabled') });

            if (featureDefs.length > 0) {
                const _pixelSize = featureDefs.length >= 3 ? 14 : 16;
                const _spacing  = featureDefs.length >= 3 ? 3 : 5;
                const featureBox = new Gtk.Box({
                    orientation: Gtk.Orientation.HORIZONTAL,
                    spacing: _spacing,
                    valign: Gtk.Align.CENTER,
                    css_classes: ['dim-label'],
                });
                for (const { icon, tip } of featureDefs) {
                    featureBox.append(new Gtk.Image({
                        icon_name: icon,
                        pixel_size: _pixelSize,
                        tooltip_text: tip,
                        valign: Gtk.Align.CENTER,
                    }));
                }
                row.iconsSlot.append(featureBox);
            }

            row.setupDragAndDrop(configListBox, index);

            configListBox.append(row);
        }
    }

    #printPhysicalDisplays(config) {
        const physicalDisplays = config[PHYSICAL_DISPLAYS_INDEX];
        let res = [];

        for (const display of physicalDisplays) {
            res.push(`${display[2]} (${display[0]})`);
        }
        return _('Displays: ') + res.join(', ');
    }

    #onEditApply(index) {
        const configListBox =  this.#builder.get_object('configListbox');
        const oldName = this.#configs[index][NAME_INDEX];
        const newName = configListBox.get_row_at_index(index).get_text();
        this.#configs[index][NAME_INDEX] = newName;
        this.#saveConfigs();

        if (oldName && newName && this.#settings.get_string('boot-startup-config-name') === oldName) {
            this.#settings.set_string('boot-startup-config-name', newName);
        }
    }

    #onRemoveClicked(index) {
        const config = this.#configs[index];
        const configName = config[NAME_INDEX];

        const confirmDlg = new Adw.AlertDialog({
            heading: _('Delete Configuration'),
            body: _(`Are you sure you want to delete the configuration "${configName}"? This action cannot be undone.`),
        });
        confirmDlg.add_response('cancel', _('Cancel'));
        confirmDlg.add_response('delete', _('Delete'));
        confirmDlg.set_response_appearance('delete', Adw.ResponseAppearance.DESTRUCTIVE);

        confirmDlg.connect('response', (_, response) => {
            if (response === 'delete') {
                let extraConfigs = {};
                try {
                    extraConfigs = JSON.parse(this.#settings.get_string('configs-extra') || '{}');
                } catch (e) {}
                if (extraConfigs[configName]) {
                    delete extraConfigs[configName];
                    this.#settings.set_string('configs-extra', JSON.stringify(extraConfigs));
                }

                if (this.#settings.get_string('boot-startup-config-name') === configName) {
                    this.#settings.set_string('boot-startup-config-name', '');
                }

                this.#configs.splice(index, 1);
                this.#saveConfigs();
                this.#onConfigsChanged();
            }
        });
        confirmDlg.present(this.#root);
    }

    #onDuplicateClicked(index) {
        const config = this.#configs[index];
        const oldName = config[NAME_INDEX];
        let newName = oldName + ' (Copy)';
        
        let counter = 1;
        while (this.#configs.some(c => c[NAME_INDEX] === newName)) {
            newName = `${oldName} (Copy ${counter})`;
            counter++;
        }

        const name = newName;
        const hash = config[HASH_INDEX];
        const logicalMonitors = config[LOGICAL_MONITORS_INDEX].map(lm => {
            const monitors = lm[5].map(m => {
                const mProps = {};
                for (const [k, v] of Object.entries(m[2])) {
                    mProps[k] = v;
                }
                return [m[0], m[1], mProps];
            });
            return [lm[0], lm[1], lm[2], lm[3], lm[4], monitors];
        });

        const properties = {};
        for (const [k, v] of Object.entries(config[PROPERTIES_INDEX])) {
            properties[k] = v;
        }

        const physicalDisplays = config[PHYSICAL_DISPLAYS_INDEX].map(pd => {
            return [...pd];
        });

        const duplicatedConfig = [name, hash, logicalMonitors, properties, physicalDisplays];

        let extraConfigs = {};
        try {
            extraConfigs = JSON.parse(this.#settings.get_string('configs-extra') || '{}');
        } catch (e) {}

        if (extraConfigs[oldName]) {
            extraConfigs[newName] = JSON.parse(JSON.stringify(extraConfigs[oldName]));
            if (extraConfigs[newName].shortcut) {
                delete extraConfigs[newName].shortcut;
            }
            this.#settings.set_string('configs-extra', JSON.stringify(extraConfigs));
        }

        this.#configs.splice(index + 1, 0, duplicatedConfig);
        this.#saveConfigs();
        this.#onConfigsChanged();
    }

    #onSettingsClicked(index) {
        const config = this.#configs[index];
        const configName = config[NAME_INDEX];
        
        let extraConfigs = {};
        try {
            extraConfigs = JSON.parse(this.#settings.get_string('configs-extra') || '{}');
        } catch (e) {
            extraConfigs = {};
        }
        let extra = extraConfigs[configName] || {};
        
        const dialog = new Adw.Window({
            title: _(`Settings: ${configName}`),
            modal: true,
            transient_for: this.#root,
            default_width: 500,
            default_height: 500,
        });

        const mainBox = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
        });
        dialog.set_content(mainBox);

        const headerBar = new Adw.HeaderBar();
        mainBox.append(headerBar);

        const page = new Adw.PreferencesPage();
        const scrolled = new Gtk.ScrolledWindow({
            vexpand: true,
            hexpand: true,
        });
        scrolled.set_child(page);
        mainBox.append(scrolled);

        // --- Webhooks Group ---
        const webhookGroup = new Adw.PreferencesGroup({
            title: _('Webhooks'),
            description: _('Trigger an HTTP request when this configuration is activated.'),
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
        webhookGroup.add(webhookUrlRow);

        const methodRow = new Adw.ComboRow({
            title: _('HTTP Method'),
            model: Gtk.StringList.new([ 'GET', 'POST' ]),
            selected: (extra['webhook-method'] === 'POST') ? 1 : 0,
        });
        webhookGroup.add(methodRow);

        const webhookPayloadRow = new Adw.EntryRow({
            title: _('POST Payload'),
            text: extra['webhook-payload'] || '',
        });
        webhookGroup.add(webhookPayloadRow);

        webhookEnableRow.bind_property('active', webhookUrlRow, 'sensitive', GObject.BindingFlags.SYNC_CREATE);
        webhookEnableRow.bind_property('active', methodRow, 'sensitive', GObject.BindingFlags.SYNC_CREATE);
        webhookEnableRow.bind_property('active', webhookPayloadRow, 'sensitive', GObject.BindingFlags.SYNC_CREATE);

        methodRow.connect('notify::selected', () => {
            const isPost = methodRow.selected === 1;
            webhookPayloadRow.visible = isPost;
        });
        webhookPayloadRow.visible = methodRow.selected === 1;

        // --- Wake on LAN Group ---
        const wolGroup = new Adw.PreferencesGroup({
            title: _('Wake on LAN'),
            description: _('Send a Wake on LAN magic packet when this configuration is activated.'),
        });
        page.add(wolGroup);

        const wolEnableRow = new Adw.SwitchRow({
            title: _('Enable Wake on LAN'),
            active: extra['wol-enabled'] || false,
        });
        wolGroup.add(wolEnableRow);

        const wolMacRow = new Adw.EntryRow({
            title: _('Target MAC Address'),
            text: extra['wol-mac'] || '',
        });
        wolGroup.add(wolMacRow);

        wolEnableRow.bind_property('active', wolMacRow, 'sensitive', GObject.BindingFlags.SYNC_CREATE);

        // --- Steam Group ---
        const steamGroup = new Adw.PreferencesGroup({
            title: _('Steam Big Picture'),
            description: _('Manage Steam Big Picture Mode when this configuration is activated.'),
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
        if (steamMode === 'start') {
            steamModeRow.selected = 1;
        } else if (steamMode === 'exit-bigpicture') {
            steamModeRow.selected = 2;
        } else if (steamMode === 'stop') {
            steamModeRow.selected = 3;
        }
        steamGroup.add(steamModeRow);

        // --- Audio Settings Group ---
        const audioGroup = new Adw.PreferencesGroup({
            title: _('Audio Settings'),
            description: _('Automatically switch audio output device and set volume level.'),
        });
        page.add(audioGroup);

        const audioSinkRow = new Adw.ComboRow({
            title: _('Output Device'),
            model: Gtk.StringList.new([_('Don\'t change audio output')]),
            selected: 0,
        });
        audioGroup.add(audioSinkRow);

        const volumeEnableRow = new Adw.SwitchRow({
            title: _('Set Volume Level'),
            active: extra['volume-enabled'] || false,
        });
        audioGroup.add(volumeEnableRow);

        const volumeRow = new Adw.ActionRow({
            title: _('Volume Level'),
        });
        const volumeScale = Gtk.Scale.new_with_range(Gtk.Orientation.HORIZONTAL, 0, 100, 1);
        volumeScale.set_draw_value(true);
        volumeScale.set_value(extra['volume-level'] !== undefined ? extra['volume-level'] : 50);
        volumeScale.hexpand = true;
        volumeScale.width_request = 350;
        volumeRow.add_suffix(volumeScale);
        audioGroup.add(volumeRow);

        volumeEnableRow.bind_property('active', volumeRow, 'sensitive', GObject.BindingFlags.SYNC_CREATE);

        // Fetch sinks and populate the ComboRow
        let sinkList = [];
        getAudioSinksAsync((sinks) => {
            sinkList = sinks;
            const items = [_('Don\'t change audio output')];
            let selectedIdx = 0;
            
            sinks.forEach((sink, idx) => {
                items.push(sink.description || sink.name);
                if (extra['audio-sink'] === sink.name) {
                    selectedIdx = idx + 1;
                }
            });

            audioSinkRow.model = Gtk.StringList.new(items);
            audioSinkRow.selected = selectedIdx;
        });

        const saveButton = new Gtk.Button({
            label: _('Save'),
            valign: Gtk.Align.CENTER,
        });
        saveButton.get_style_context().add_class('suggested-action');
        headerBar.pack_end(saveButton);

        saveButton.connect('clicked', () => {
            let selectedSinkName = '';
            if (audioSinkRow.selected > 0 && sinkList[audioSinkRow.selected - 1]) {
                selectedSinkName = sinkList[audioSinkRow.selected - 1].name;
            }

            let finalSteamMode = 'none';
            if (steamModeRow.selected === 1) {
                finalSteamMode = 'start';
            } else if (steamModeRow.selected === 2) {
                finalSteamMode = 'exit-bigpicture';
            } else if (steamModeRow.selected === 3) {
                finalSteamMode = 'stop';
            }

            // Re-read configs-extra FRESH from GSettings at save time.
            // The dialog-open-time snapshot (extraConfigs) may be stale —
            // e.g. the Shortcuts tab may have assigned/cleared a shortcut-slot
            // for this config since the dialog was opened. We merge the current
            // dialog values on top of the freshest saved data so nothing is lost.
            let currentExtraConfigs = {};
            try {
                currentExtraConfigs = JSON.parse(this.#settings.get_string('configs-extra') || '{}');
            } catch (_) {}

            // Preserve any fields that were set by other code paths (e.g. shortcut-slot)
            const existingEntry = currentExtraConfigs[configName] || {};

            currentExtraConfigs[configName] = {
                ...existingEntry,
                'webhook-enabled': webhookEnableRow.active,
                'webhook-url': webhookUrlRow.text,
                'webhook-method': methodRow.selected === 1 ? 'POST' : 'GET',
                'webhook-payload': webhookPayloadRow.text,
                'wol-enabled': wolEnableRow.active,
                'wol-mac': wolMacRow.text,
                'steam-mode': finalSteamMode,
                'audio-sink': selectedSinkName,
                'volume-enabled': volumeEnableRow.active,
                'volume-level': Math.round(volumeScale.get_value()),
            };

            this.#settings.set_string('configs-extra', JSON.stringify(currentExtraConfigs));

            dialog.close();
        });

        dialog.present();
    }

    #onOverwriteClicked(index) {
        if (!this.#displayConfigSwitcher || !this.#displayConfigSwitcher.hasState()) {
            return;
        }
        const currentConfig = this.#displayConfigSwitcher.getMonitorsConfig();
        if (currentConfig === null) {
            return;
        }

        const originalName = this.#configs[index][NAME_INDEX];

        const confirmDialog = new Adw.AlertDialog({
            heading: _('Overwrite Configuration'),
            body: _(`Are you sure you want to overwrite "${originalName}" with the currently active display layout?`),
        });
        confirmDialog.add_response('cancel', _('Cancel'));
        confirmDialog.add_response('confirm', _('Overwrite'));
        confirmDialog.set_response_appearance('confirm', Adw.ResponseAppearance.DESTRUCTIVE);

        confirmDialog.connect('response', (_, response) => {
            if (response === 'confirm') {
                currentConfig[NAME_INDEX] = originalName;
                this.#configs[index] = currentConfig;
                
                this.#saveConfigs();
                this.#onConfigsChanged();
            }
        });
        confirmDialog.present(this.#root);
    }

    #onEditConfigClicked(index) {
        const config = this.#configs[index];
        const configName = config[NAME_INDEX];
        
        let jsonFriendly = configToJSONFriendly(config);
        let jsonStr = JSON.stringify(jsonFriendly, null, 2);
        
        const dialog = new Adw.Window({
            title: _(`Edit Configuration: ${configName}`),
            modal: true,
            transient_for: this.#root,
            default_width: 650,
            default_height: 550,
        });

        const mainBox = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
        });
        dialog.set_content(mainBox);

        const headerBar = new Adw.HeaderBar();
        mainBox.append(headerBar);

        // Create the ViewStack and ViewSwitcher
        const viewStack = new Adw.ViewStack();
        const viewSwitcher = new Adw.ViewSwitcher({
            stack: viewStack,
            policy: Adw.ViewSwitcherPolicy.WIDE,
        });
        headerBar.set_title_widget(viewSwitcher);

        // GUI Editor Page (Scrolled)
        const guiScroll = new Gtk.ScrolledWindow({
            vexpand: true,
            hexpand: true,
        });
        
        let { guiBox, nameRow, monitorRows } = buildGUI(config, this.#displayConfigSwitcher);
        guiScroll.set_child(guiBox);

        // JSON Editor Page (Scrolled)
        const jsonScroll = new Gtk.ScrolledWindow({
            vexpand: true,
            hexpand: true,
        });
        
        const textView = new Gtk.TextView({
            monospace: true,
            left_margin: 8,
            right_margin: 8,
            top_margin: 8,
            bottom_margin: 8,
        });
        textView.get_buffer().set_text(jsonStr, -1);
        jsonScroll.set_child(textView);

        // Add to stack
        viewStack.add_titled_with_icon(
            guiScroll,
            'gui',
            _('Form'),
            'document-properties-symbolic'
        );
        viewStack.add_titled_with_icon(
            jsonScroll,
            'json',
            _('JSON'),
            'text-x-generic-symbolic'
        );

        mainBox.append(viewStack);

        const compileGUIConfig = () => {
            const name = nameRow.text.trim();
            if (!name) {
                throw new Error(_("Configuration name cannot be empty."));
            }

            const activeMonitors = [];
            let primaryCount = 0;

            for (const mInfo of monitorRows) {
                if (!mInfo.enableRow.active) {
                    continue;
                }

                const x = parseInt(mInfo.xRow.text, 10);
                const y = parseInt(mInfo.yRow.text, 10);
                if (isNaN(x) || isNaN(y)) {
                    throw new Error(_(`Coordinates for monitor ${mInfo.connector} must be valid integers.`));
                }

                const scale = mInfo.getSelectedScale();
                if (isNaN(scale) || scale <= 0) {
                    throw new Error(_(`Scale for monitor ${mInfo.connector} must be a valid positive number.`));
                }

                const transform = mInfo.rotationRow.selected;
                const primary = mInfo.primaryRow.active;
                if (primary) {
                    primaryCount++;
                }

                const modeId = mInfo.getSelectedModeId();
                if (!modeId) {
                    throw new Error(_(`Resolution/Mode ID for monitor ${mInfo.connector} cannot be empty.`));
                }

                // Compile properties for this monitor
                const props = {};
                for (const [k, v] of Object.entries(mInfo.originalProps)) {
                    props[k] = v;
                }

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
                throw new Error(_("You must enable at least one display configuration."));
            }

            if (primaryCount === 0) {
                throw new Error(_("You must select exactly one primary display."));
            }
            if (primaryCount > 1) {
                throw new Error(_("Only one display can be set as primary."));
            }

            // Group activeMonitors by (x, y) coordinates to form logicalMonitors
            const coordGroups = new Map();
            for (const am of activeMonitors) {
                const key = `${am.x},${am.y}`;
                if (!coordGroups.has(key)) {
                    coordGroups.set(key, []);
                }
                coordGroups.get(key).push(am);
            }

            const updatedLogicalMonitors = [];
            for (const [key, amList] of coordGroups.entries()) {
                const first = amList[0];
                const x = first.x;
                const y = first.y;
                const scale = first.scale;
                const transform = first.transform;
                const primary = amList.some(am => am.primary);

                const monitors = amList.map(am => [am.connector, am.modeId, am.props]);

                updatedLogicalMonitors.push([
                    x,
                    y,
                    scale,
                    transform,
                    primary,
                    monitors
                ]);
            }

            const properties = config[PROPERTIES_INDEX];
            const physicalDisplays = config[PHYSICAL_DISPLAYS_INDEX];
            const hash = config[HASH_INDEX];

            return [name, hash, updatedLogicalMonitors, properties, physicalDisplays];
        };

        const compileJSONConfig = () => {
            const buffer = textView.get_buffer();
            const startIter = buffer.get_start_iter();
            const endIter = buffer.get_end_iter();
            const text = buffer.get_text(startIter, endIter, true);
            
            const parsed = JSON.parse(text);
            if (!Array.isArray(parsed) || parsed.length !== 5) {
                throw new Error(_("Configuration must be a JSON array of length 5: [name, hash, logicalMonitors, properties, physicalDisplays]"));
            }
            
            return configFromJSONFriendly(parsed);
        };

        // Tab sync logic on visible-child-name changes
        viewStack.connect('notify::visible-child-name', () => {
            const activeChild = viewStack.visible_child_name;
            if (activeChild === 'json') {
                try {
                    const currentConfig = compileGUIConfig();
                    const friendly = configToJSONFriendly(currentConfig);
                    textView.get_buffer().set_text(JSON.stringify(friendly, null, 2), -1);
                } catch (e) {
                    const errorDialog = new Adw.AlertDialog({
                        heading: _('Validation Error'),
                        body: e.message || String(e),
                    });
                    errorDialog.add_response('ok', _('OK'));
                    errorDialog.present(dialog);
                    
                    GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                        viewStack.visible_child_name = 'gui';
                        return GLib.SOURCE_REMOVE;
                    });
                }
            } else if (activeChild === 'gui') {
                try {
                    const newConfig = compileJSONConfig();
                    const rebuilt = buildGUI(newConfig, this.#displayConfigSwitcher);
                    guiScroll.set_child(rebuilt.guiBox);
                    nameRow = rebuilt.nameRow;
                    monitorRows = rebuilt.monitorRows;
                } catch (e) {
                    const errorDialog = new Adw.AlertDialog({
                        heading: _('Invalid JSON / Configuration'),
                        body: e.message || String(e),
                    });
                    errorDialog.add_response('ok', _('OK'));
                    errorDialog.present(dialog);
                    
                    GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                        viewStack.visible_child_name = 'json';
                        return GLib.SOURCE_REMOVE;
                    });
                }
            }
        });

        const saveButton = new Gtk.Button({
            label: _('Save'),
            valign: Gtk.Align.CENTER,
        });
        saveButton.get_style_context().add_class('suggested-action');
        headerBar.pack_end(saveButton);

        saveButton.connect('clicked', () => {
            let finalConfig = null;
            try {
                if (viewStack.visible_child_name === 'gui') {
                    finalConfig = compileGUIConfig();
                } else {
                    finalConfig = compileJSONConfig();
                }
            } catch (e) {
                const errorDialog = new Adw.AlertDialog({
                    heading: _('Validation Error'),
                    body: e.message || String(e),
                });
                errorDialog.add_response('ok', _('OK'));
                errorDialog.present(dialog);
                return;
            }

            // Show confirmation dialog before saving
            const confirmDlg = new Adw.AlertDialog({
                heading: _('Save Changes'),
                body: _(`Are you sure you want to save modifications to configuration "${configName}"?`),
            });
            confirmDlg.add_response('cancel', _('Cancel'));
            confirmDlg.add_response('save', _('Save'));
            confirmDlg.set_response_appearance('save', Adw.ResponseAppearance.SUGGESTED);

            confirmDlg.connect('response', (_, response) => {
                if (response === 'save') {
                    updateConfigHash(finalConfig);
                    this.#configs[index] = finalConfig;
                    this.#saveConfigs();
                    this.#onConfigsChanged();
                    dialog.close();
                }
            });
            confirmDlg.present(dialog);
        });

        dialog.present();
    }

    #updateConfigShortcuts() {
        const listBox = this.#builder.get_object('configShortcutListBox');
        const group = this.#builder.get_object('configShortcutGroup');
        
        for (let row; (row = listBox.get_last_child()) !== null; ) {
            listBox.remove(row);
        }

        let extraConfigs = {};
        try {
            extraConfigs = JSON.parse(this.#settings.get_string('configs-extra') || '{}');
        } catch (e) {
            extraConfigs = {};
        }

        if (this.#configs.length === 0) {
            group.visible = false;
            return;
        }
        group.visible = true;

        for (const [index, config] of this.#configs.entries()) {
            const configName = config[NAME_INDEX];
            
            const row = new Adw.ActionRow({
                title: _(`Switch to "${configName}"`),
            });

            const shortcutLabel = new Gtk.ShortcutLabel({
                valign: Gtk.Align.CENTER,
            });
            row.add_suffix(shortcutLabel);

            const editShortcutBtn = new Gtk.Button({
                icon_name: 'document-edit-symbolic',
                valign: Gtk.Align.CENTER,
                tooltip_text: _('Record Shortcut'),
            });
            row.add_suffix(editShortcutBtn);

            const clearShortcutBtn = new Gtk.Button({
                icon_name: 'edit-clear-symbolic',
                valign: Gtk.Align.CENTER,
                tooltip_text: _('Disable Shortcut'),
            });
            row.add_suffix(clearShortcutBtn);

            let extra = extraConfigs[configName] || {};
            let slot = (extra['shortcut-slot'] !== undefined) ? extra['shortcut-slot'] : -1;

            const updateShortcutDisplay = () => {
                if (slot >= 0 && slot < 10) {
                    const accel = this.#settings.get_strv(`shortcut-${slot}`);
                    shortcutLabel.accelerator = (accel.length > 0) ? accel[0] : '';
                    clearShortcutBtn.sensitive = (accel.length > 0 && accel[0] !== '');
                } else {
                    shortcutLabel.accelerator = '';
                    clearShortcutBtn.sensitive = false;
                }
            };
            updateShortcutDisplay();

            editShortcutBtn.connect('clicked', () => {
                // Always create a fresh dialog so the EventControllerKey starts
                // in a clean state and reliably captures key events every time.
                const shortcutDialog = PrefsWidgets.createShortcutDialog();
                shortcutDialog.shortcutLabel.set_accelerator(shortcutLabel.accelerator);

                const handlerId = shortcutDialog.connect('response', (_, response) => {
                    if (response === 'confirm') {
                        const newAccel = shortcutDialog.shortcutLabel.get_accelerator();
                        if (newAccel) {
                            if (slot === -1) {
                                const usedSlots = new Set();
                                for (const [name, ex] of Object.entries(extraConfigs)) {
                                    if (ex && ex['shortcut-slot'] !== undefined && ex['shortcut-slot'] !== -1) {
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
                                    body: _('You can assign a maximum of 10 individual shortcuts. Please clear another shortcut first.'),
                                });
                                errDlg.add_response('ok', _('OK'));
                                errDlg.present(this.#root);
                                shortcutDialog.disconnect(handlerId);
                                return;
                            }

                            this.#settings.set_strv(`shortcut-${slot}`, [ newAccel ]);
                            
                            for (let i = 0; i < 10; i++) {
                                if (i !== slot) {
                                    const acc = this.#settings.get_strv(`shortcut-${i}`);
                                    if (acc.length > 0 && acc[0] === newAccel) {
                                        this.#settings.set_strv(`shortcut-${i}`, []);
                                    }
                                }
                            }

                            extraConfigs[configName] = {
                                ...extraConfigs[configName],
                                'shortcut-slot': slot,
                                'shortcut-key': `shortcut-${slot}`,
                            };
                            this.#settings.set_string('configs-extra', JSON.stringify(extraConfigs));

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
                    
                    if (extraConfigs[configName]) {
                        extraConfigs[configName]['shortcut-slot'] = -1;
                        extraConfigs[configName]['shortcut-key'] = '';
                        this.#settings.set_string('configs-extra', JSON.stringify(extraConfigs));
                    }
                    
                    slot = -1;
                    updateShortcutDisplay();
                }
            });

            listBox.append(row);
        }
    }
}

function packProperties(props) {
    const packed = {};
    if (!props) return packed;
    for (const [k, v] of Object.entries(props)) {
        if (k === 'underscanning') {
            packed[k] = GLib.Variant.new_boolean(!!v);
        } else if (k === 'layout-mode' || k === 'color-mode') {
            packed[k] = GLib.Variant.new_uint32(v);
        } else {
            if (typeof v === 'boolean') {
                packed[k] = GLib.Variant.new_boolean(v);
            } else if (typeof v === 'number') {
                packed[k] = Number.isInteger(v) ? GLib.Variant.new_int32(v) : GLib.Variant.new_double(v);
            } else if (typeof v === 'string') {
                packed[k] = GLib.Variant.new_string(v);
            } else {
                packed[k] = v;
            }
        }
    }
    return packed;
}

function configToJSONFriendly(config) {
    const name = config[NAME_INDEX];
    const hash = config[HASH_INDEX];
    
    const logicalMonitors = config[LOGICAL_MONITORS_INDEX].map(lm => {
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
    if (config[PROPERTIES_INDEX]) {
        for (const [k, v] of Object.entries(config[PROPERTIES_INDEX])) {
            properties[k] = (v instanceof GLib.Variant) ? v.unpack() : v;
        }
    }
    
    const physicalDisplays = config[PHYSICAL_DISPLAYS_INDEX];
    
    return [name, hash, logicalMonitors, properties, physicalDisplays];
}

function configFromJSONFriendly(jsonObj) {
    const name = jsonObj[0];
    const hash = jsonObj[1];
    
    const logicalMonitors = jsonObj[2].map(lm => {
        const monitors = lm[5].map(m => {
            const props = packProperties(m[2]);
            return [m[0], m[1], props];
        });
        return [lm[0], lm[1], lm[2], lm[3], lm[4], monitors];
    });
    
    const properties = packProperties(jsonObj[3]);
    const physicalDisplays = jsonObj[4];
    
    return [name, hash, logicalMonitors, properties, physicalDisplays];
}

function buildGUI(config, displayConfigSwitcher) {
    const guiBox = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 12,
        margin_start: 16,
        margin_end: 16,
        margin_top: 16,
        margin_bottom: 16,
    });

    const generalGroup = new Adw.PreferencesGroup({
        title: _('General Settings'),
    });
    guiBox.append(generalGroup);

    const nameRow = new Adw.EntryRow({
        title: _('Configuration Name'),
        text: config[NAME_INDEX],
    });
    generalGroup.add(nameRow);

    const logicalMonitors = config[LOGICAL_MONITORS_INDEX] || [];
    const physicalDisplays = config[PHYSICAL_DISPLAYS_INDEX] || [];
    const monitorRows = [];

    for (const dispId of physicalDisplays) {
        const connector = dispId[0];
        const friendlyName = getFriendlyNameForMonitor(displayConfigSwitcher, connector);

        let enabledLM = null;
        let monitorInLM = null;
        for (const lm of logicalMonitors) {
            const monitors = lm[5];
            for (const m of monitors) {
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
            title: _(`Monitor: ${friendlyName}`),
            description: _(`Connector: ${connector}`),
        });
        guiBox.append(lmGroup);

        const enableRow = new Adw.SwitchRow({
            title: _('Enabled'),
            active: isEnabled,
        });
        lmGroup.add(enableRow);

        const subBox = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 0,
        });
        lmGroup.add(subBox);

        const primaryRow = new Adw.SwitchRow({
            title: _('Is Primary Display'),
            active: enabledLM ? enabledLM[4] : false,
        });
        subBox.append(primaryRow);

        const modes = getModesForMonitor(displayConfigSwitcher, connector);
        let getSelectedModeId = null;
        const currentModeId = monitorInLM ? monitorInLM[1] : '';
        let modeCombo = null;

        if (modes.length > 0) {
            const modeStrings = [];
            let selectedIdx = 0;
            modes.forEach((mode, idx) => {
                modeStrings.push(`${mode.width}x${mode.height} @ ${mode.rate}Hz`);
                if (mode.id === currentModeId) {
                    selectedIdx = idx;
                }
            });

            modeCombo = new Adw.ComboRow({
                title: _('Resolution & Refresh Rate'),
                model: Gtk.StringList.new(modeStrings),
                selected: selectedIdx,
            });
            subBox.append(modeCombo);
            getSelectedModeId = () => {
                const sel = modeCombo.selected;
                return (sel >= 0 && sel < modes.length) ? modes[sel].id : currentModeId;
            };
        } else {
            const modeEntry = new Adw.EntryRow({
                title: _('Resolution & Refresh Rate (Raw Mode ID)'),
                text: currentModeId || '1920x1080@60',
            });
            subBox.append(modeEntry);
            getSelectedModeId = () => modeEntry.text.trim();
        }

        const xRow = new Adw.EntryRow({
            title: _('X Coordinate'),
            text: enabledLM ? String(enabledLM[0]) : '0',
        });
        subBox.append(xRow);

        const yRow = new Adw.EntryRow({
            title: _('Y Coordinate'),
            text: enabledLM ? String(enabledLM[1]) : '0',
        });
        subBox.append(yRow);

        let scaleRow;
        let getSelectedScale;

        if (modes.length > 0) {
            scaleRow = new Adw.ComboRow({
                title: _('Scale'),
            });
            
            const updateScalesForMode = (modeIdx) => {
                if (modeIdx < 0 || modeIdx >= modes.length) return;
                const mode = modes[modeIdx];
                const supported = mode.supportedScales || [1.0];
                
                const strings = supported.map(s => `${Math.round(s * 100)}%`);
                scaleRow.model = Gtk.StringList.new(strings);
                
                const currentScaleVal = enabledLM ? enabledLM[2] : 1.0;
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
            };

            modeCombo.connect('notify::selected', () => {
                updateScalesForMode(modeCombo.selected);
            });

            updateScalesForMode(modeCombo.selected);

            getSelectedScale = () => {
                const modeIdx = modeCombo.selected;
                if (modeIdx >= 0 && modeIdx < modes.length) {
                    const mode = modes[modeIdx];
                    const scaleIdx = scaleRow.selected;
                    if (scaleIdx >= 0 && scaleIdx < mode.supportedScales.length) {
                        return mode.supportedScales[scaleIdx];
                    }
                }
                return enabledLM ? enabledLM[2] : 1.0;
            };
        } else {
            scaleRow = new Adw.EntryRow({
                title: _('Scale'),
                text: enabledLM ? String(enabledLM[2]) : '1',
            });
            getSelectedScale = () => {
                const val = parseFloat(scaleRow.text);
                return isNaN(val) ? 1.0 : val;
            };
        }
        subBox.append(scaleRow);

        const rotationModel = Gtk.StringList.new([
            _('Normal (0°)'),
            _('90° Clockwise'),
            _('180° Upside Down'),
            _('270° Counter-Clockwise')
        ]);
        const rotationRow = new Adw.ComboRow({
            title: _('Rotation'),
            model: rotationModel,
            selected: (enabledLM && enabledLM[3] <= 3) ? enabledLM[3] : 0,
        });
        subBox.append(rotationRow);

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
            title: _('Color Mode (HDR)'),
            model: Gtk.StringList.new([
                _('Default'),
                _('Native (Wide Gamut SDR)'),
                _('HDR (PQ/BT2100)')
            ]),
            selected: (colorModeVal >= 0 && colorModeVal <= 2) ? colorModeVal : 0,
        });
        subBox.append(colorModeCombo);

        const underscanningRow = new Adw.SwitchRow({
            title: _('Underscanning'),
            active: underscanningVal,
        });
        subBox.append(underscanningRow);

        enableRow.bind_property('active', subBox, 'sensitive', GObject.BindingFlags.SYNC_CREATE);

        monitorRows.push({
            connector,
            dispId,
            enableRow,
            primaryRow,
            getSelectedModeId,
            xRow,
            yRow,
            getSelectedScale,
            rotationRow,
            colorModeCombo,
            underscanningRow,
            originalProps,
        });
    }

    return { guiBox, nameRow, monitorRows };
}

function getModesForMonitor(displayConfigSwitcher, connector) {
    if (!displayConfigSwitcher || !displayConfigSwitcher._currentState) {
        return [];
    }
    const monitors = displayConfigSwitcher._currentState[1] || [];
    for (const monitor of monitors) {
        const [monitor_id, modes] = monitor;
        if (monitor_id[0] === connector) {
            return modes.map(mode => {
                return {
                    id: mode[0],
                    width: mode[1],
                    height: mode[2],
                    rate: Math.round(mode[3] * 100) / 100,
                    supportedScales: mode[5] || [1.0]
                };
            });
        }
    }
    return [];
}

function getFriendlyNameForMonitor(displayConfigSwitcher, connector) {
    if (!displayConfigSwitcher || !displayConfigSwitcher._currentState) {
        return connector;
    }
    const monitors = displayConfigSwitcher._currentState[1] || [];
    for (const monitor of monitors) {
        const [monitor_id, , props] = monitor;
        if (monitor_id[0] === connector) {
            return props['display-name'] || monitor_id[2] || connector;
        }
    }
    return connector;
}

function getAudioSinksAsync(callback) {
    try {
        let proc = new Gio.Subprocess({
            argv: ['pactl', '--format=json', 'list', 'sinks'],
            flags: Gio.SubprocessFlags.STDOUT_PIPE,
        });
        proc.init(null);
        proc.communicate_utf8_async(null, null, (obj, res) => {
            try {
                let [success, stdout, stderr] = obj.communicate_utf8_finish(res);
                if (success && stdout) {
                    let sinks = JSON.parse(stdout);
                    callback(sinks);
                } else {
                    callback([]);
                }
            } catch (e) {
                console.error(`Failed to list sinks: ${e}`);
                callback([]);
            }
        });
    } catch (e) {
        console.error(`Failed to start pactl: ${e}`);
        callback([]);
    }
}

function createLayoutThumbnail(config) {
    const drawingArea = new Gtk.DrawingArea({
        width_request: 40,
        height_request: 26,
        valign: Gtk.Align.CENTER,
        margin_end: 12,
    });

    drawingArea.set_draw_func((area, cr, width, height) => {
        cr.save();
        cr.setOperator(Cairo.Operator.CLEAR);
        cr.paint();
        cr.restore();

        const logicalMonitors = config[LOGICAL_MONITORS_INDEX] || [];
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

        const margin = 2;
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
                cr.setLineWidth(1.2);
                cr.stroke();
            } else {
                cr.setSourceRGBA(0.5, 0.5, 0.5, 0.15);
                cr.fillPreserve();
                cr.setSourceRGBA(0.5, 0.5, 0.5, 0.5);
                cr.setLineWidth(1.0);
                cr.stroke();
            }
        }
    });

    return drawingArea;
}
