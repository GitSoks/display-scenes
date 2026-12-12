/*
prefs_widgets.js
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
import GObject from 'gi://GObject';
import Gtk from 'gi://Gtk';

const RESOURCE_BASE = 'resource:///org/gnome/Shell/Extensions/display-scenes/ui';

export class PrefsWidgets {
    static #ConfigRow = null;
    static #ConfigRowDragWidget = null;
    static #ShortcutDialog = null;
    static #ShortcutRow = null;

    static initialize() {
        if (this.#ConfigRowDragWidget !== null) return;

        this.#ConfigRowDragWidget = globalThis._DisplayConfigSwitcher_ConfigRowDragWidget || GObject.registerClass({
            GTypeName: 'ConfigRowDragWidget',
            Template: `${RESOURCE_BASE}/config_row_drag_widget.ui`,
            Children: ['actionRow'],
        }, class ConfigRowDragWidget extends Gtk.ListBox {
            constructor(title, subtitle) {
                super();
                this.actionRow.title = title || '';
                this.actionRow.subtitle = subtitle || '';
            }
        });
        globalThis._DisplayConfigSwitcher_ConfigRowDragWidget = this.#ConfigRowDragWidget;

        this.#ConfigRow = globalThis._DisplayConfigSwitcher_ConfigRow || GObject.registerClass({
            GTypeName: 'ConfigRow',
            Signals: {
                'remove-clicked': {},
                'settings-clicked': {},
                'overwrite-clicked': {},
                'edit-config-clicked': {},
                'duplicate-clicked': {},
                'rename-clicked': {},
                'move-up-clicked': {},
                'move-down-clicked': {},
                'details-clicked': {},
            },
            Template: `${RESOURCE_BASE}/config_row.ui`,
            Children: [
                'thumbSlot',
                'titleLabel',
                'subtitleLabel',
                'statusSlot',
                'metaBox',
                'shortcutSlot',
                'iconsSlot',
                'morePopover',
                'moveUpButton',
                'moveDownButton',
            ],
        }, class ConfigRow extends Adw.PreferencesRow {
            constructor(props = {}) {
                super(props);
            }

            setProfileInfo(name, summary) {
                this.titleLabel.label = name || '';
                this.subtitleLabel.label = summary || '';
                this.subtitleLabel.visible = !!summary;
            }

            setupDragAndDrop(list, index, totalCount) {
                if (this.moveUpButton) {
                    this.moveUpButton.sensitive = index > 0;
                }
                if (this.moveDownButton) {
                    this.moveDownButton.sensitive = index < (totalCount - 1);
                }

                const dropController = new Gtk.DropControllerMotion();
                const dragSource = new Gtk.DragSource({
                    actions: Gdk.DragAction.MOVE,
                });
                this.add_controller(dragSource);
                this.add_controller(dropController);

                let dragX = 0;
                let dragY = 0;

                dragSource.connect('prepare', (_source, x, y) => {
                    dragX = x;
                    dragY = y;

                    const value = new GObject.Value();
                    value.init(GObject.TYPE_INT);
                    value.set_int(index);

                    return Gdk.ContentProvider.new_for_value(value);
                });

                dragSource.connect('drag-begin', (_source, drag) => {
                    const dragWidget = PrefsWidgets.createConfigRowDragWidget(
                        this.titleLabel.label,
                        this.subtitleLabel.label
                    );
                    dragWidget.set_size_request(this.get_width(), this.get_height());
                    dragWidget.drag_highlight_row(dragWidget.actionRow);

                    const icon = Gtk.DragIcon.get_for_drag(drag);
                    icon.child = dragWidget;
                    drag.set_hotspot(dragX, dragY);
                });

                dropController.connect('enter', () => {
                    list.drag_highlight_row(this);
                });

                dropController.connect('leave', () => {
                    list.drag_unhighlight_row();
                });
            }

            _popdownMenu() {
                if (this.morePopover) {
                    this.morePopover.popdown();
                }
            }

            _onRenameButtonClicked() {
                this._popdownMenu();
                this.emit('rename-clicked');
            }

            _onRemoveButtonClicked() {
                this._popdownMenu();
                this.emit('remove-clicked');
            }

            _onSettingsButtonClicked() {
                this.emit('settings-clicked');
            }

            _onOverwriteButtonClicked() {
                this._popdownMenu();
                this.emit('overwrite-clicked');
            }

            _onEditConfigButtonClicked() {
                this.emit('edit-config-clicked');
            }

            _onDuplicateButtonClicked() {
                this._popdownMenu();
                this.emit('duplicate-clicked');
            }

            _onMoveUpButtonClicked() {
                this._popdownMenu();
                this.emit('move-up-clicked');
            }

            _onMoveDownButtonClicked() {
                this._popdownMenu();
                this.emit('move-down-clicked');
            }

            _onDetailsButtonClicked() {
                this._popdownMenu();
                this.emit('details-clicked');
            }
        });
        globalThis._DisplayConfigSwitcher_ConfigRow = this.#ConfigRow;

        this.#ShortcutDialog = globalThis._DisplayConfigSwitcher_ShortcutDialog || GObject.registerClass({
            GTypeName: 'ShortcutDialog',
            Template: `${RESOURCE_BASE}/shortcut_dialog.ui`,
            Children: ['shortcutLabel'],
        }, class ShortcutDialog extends Adw.AlertDialog {
            constructor() {
                super();
                this.#setupEventController();
            }

            #setupEventController() {
                const eventController = new Gtk.EventControllerKey();
                eventController.set_propagation_phase(Gtk.PropagationPhase.CAPTURE);
                eventController.connect('key-pressed', this.#onKeyPressed.bind(this));
                this.add_controller(eventController);
            }

            #onKeyPressed(_eventController, key, _, mod) {
                const mask = Gdk.ModifierType.CONTROL_MASK |
                             Gdk.ModifierType.SHIFT_MASK |
                             Gdk.ModifierType.ALT_MASK |
                             Gdk.ModifierType.SUPER_MASK;
                const cleanMod = mod & mask;

                const isModKey = [
                    Gdk.KEY_Shift_L, Gdk.KEY_Shift_R,
                    Gdk.KEY_Control_L, Gdk.KEY_Control_R,
                    Gdk.KEY_Alt_L, Gdk.KEY_Alt_R,
                    Gdk.KEY_Meta_L, Gdk.KEY_Meta_R,
                    Gdk.KEY_Super_L, Gdk.KEY_Super_R,
                    Gdk.KEY_Hyper_L, Gdk.KEY_Hyper_R,
                    Gdk.KEY_Caps_Lock, Gdk.KEY_Shift_Lock, Gdk.KEY_Num_Lock, Gdk.KEY_Scroll_Lock,
                ].includes(key);

                if (isModKey) return false;

                if ((key === Gdk.KEY_Return || key === Gdk.KEY_KP_Enter || key === Gdk.KEY_Escape) && cleanMod === 0) {
                    return false;
                }

                if (!Gtk.accelerator_valid(key, cleanMod)) {
                    return false;
                }

                const accelerator = Gtk.accelerator_name(key, cleanMod);
                this.shortcutLabel.set_accelerator(accelerator);
                return true;
            }
        });
        globalThis._DisplayConfigSwitcher_ShortcutDialog = this.#ShortcutDialog;

        this.#ShortcutRow = globalThis._DisplayConfigSwitcher_ShortcutRow || GObject.registerClass({
            GTypeName: 'ShortcutRow',
            Signals: {
                'edit-clicked': {},
            },
            Template: `${RESOURCE_BASE}/shortcut_row.ui`,
            Children: ['shortcutLabel', 'clearButton'],
        }, class ShortcutRow extends Adw.ActionRow {
            #key = '';
            #settings = null;
            #shortcutDialogResponseHandlerID = null;
            #changedHandlerID = null;

            constructor(title, key, settings) {
                super();
                this.title = title;
                this.#key = key;
                this.#settings = settings;

                this.#loadAcceleratorSetting();
                this.#changedHandlerID = this.#settings.connect(`changed::${this.#key}`, () => {
                    this.#loadAcceleratorSetting();
                });

                this.connect('destroy', () => {
                    if (this.#settings && this.#changedHandlerID) {
                        this.#settings.disconnect(this.#changedHandlerID);
                        this.#changedHandlerID = null;
                    }
                });
            }

            _onEditButtonClicked() {
                const shortcutDialog = PrefsWidgets.createShortcutDialog();
                shortcutDialog.shortcutLabel.set_accelerator(this.shortcutLabel.accelerator || '');

                this.#shortcutDialogResponseHandlerID = shortcutDialog.connect(
                    'response',
                    this.#onShortcutDialogResponse.bind(this, shortcutDialog)
                );
                shortcutDialog.present(this);
            }

            _onClearButtonClicked() {
                this.shortcutLabel.accelerator = '';
                this.#saveAcceleratorSetting();
                if (this.clearButton) {
                    this.clearButton.sensitive = false;
                }
            }

            #onShortcutDialogResponse(shortcutDialog, _, response) {
                if (response === 'confirm') {
                    const originalAccelerator = this.shortcutLabel.accelerator;
                    const newAccelerator = shortcutDialog.shortcutLabel.get_accelerator();
                    if (newAccelerator !== originalAccelerator) {
                        this.shortcutLabel.accelerator = newAccelerator;
                        this.#saveAcceleratorSetting();
                        if (this.clearButton) {
                            this.clearButton.sensitive = (newAccelerator !== '');
                        }
                    }
                }
                if (this.#shortcutDialogResponseHandlerID) {
                    shortcutDialog.disconnect(this.#shortcutDialogResponseHandlerID);
                    this.#shortcutDialogResponseHandlerID = null;
                }
            }

            #loadAcceleratorSetting() {
                const acceleratorSetting = this.#settings.get_strv(this.#key);
                const accelerator = (acceleratorSetting.length > 0 && acceleratorSetting[0]) ? acceleratorSetting[0] : '';
                this.shortcutLabel.accelerator = accelerator;
                if (this.clearButton) {
                    this.clearButton.sensitive = (accelerator !== '');
                }
            }

            #saveAcceleratorSetting() {
                const accelerator = this.shortcutLabel.accelerator;
                this.#settings.set_strv(
                    this.#key,
                    accelerator ? [accelerator] : []
                );
            }
        });
        globalThis._DisplayConfigSwitcher_ShortcutRow = this.#ShortcutRow;
    }

    static clear() {
        // No singleton to clear; dialogs are created fresh each time.
    }

    static createShortcutDialog() {
        return new this.#ShortcutDialog();
    }

    static createConfigRow(props) {
        return new this.#ConfigRow(props);
    }

    static createConfigRowDragWidget(title, subtitle) {
        return new this.#ConfigRowDragWidget(title, subtitle);
    }

    static createShortcutRow(title, key, settings) {
        return new this.#ShortcutRow(title, key, settings);
    }
}
