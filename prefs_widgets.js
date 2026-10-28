/* 
pref_widgets.js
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
import GObject from 'gi://GObject';
import Gtk from 'gi://Gtk';

export class PrefsWidgets {
    /**
     * Row widget class for displaying and editing configuration in the preferences window
     * 
     * @type {?class}
     */
    static #ConfigRow = null;
    /**
     * Drag widget class to display when dragging a ConfigRow
     * 
     * @type {?class}
     */
    static #ConfigRowDragWidget = null;
    /**
     * Dialog class for modifying a keyboard shortcut
     * 
     * @type {?class}
     */
    static #ShortcutDialog = null;
    /**
     * Row widget class for displaying and modifying keyboard shortcut
     * 
     * @type {?class} 
     */
    static #ShortcutRow = null;

    static initialize() {
        if (this.#ConfigRowDragWidget !== null) return;

        this.#ConfigRowDragWidget = globalThis._DisplayConfigSwitcher_ConfigRowDragWidget || GObject.registerClass({
            GTypeName: 'ConfigRowDragWidget',
            Template: 'resource:///org/gnome/Shell/Extensions/display-configuration-switcher-custom-sokolowski/ui/config_row_drag_widget.ui',
            Children: ['entryRow'],
        }, class ConfigRowDragWidget extends Gtk.ListBox {
            constructor(text, title) {
                super();
                this.entryRow.text = text;
                this.entryRow.title = title;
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
            },
            Template: 'resource:///org/gnome/Shell/Extensions/display-configuration-switcher-custom-sokolowski/ui/config_row.ui',
            Children: ['infoLabel', 'iconsSlot'],
        }, class ConfigRow extends Adw.EntryRow {
            constructor(props) {
                super(props);
                this.show_apply_button = true;
            }

            setupDragAndDrop(list, index) {
                const dropController = new Gtk.DropControllerMotion();
                const dragSource = new Gtk.DragSource({
                    actions: Gdk.DragAction.MOVE,
                });
                this.add_controller(dragSource);
                this.add_controller(dropController);
    
                let dragX;
                let dragY;
    
                dragSource.connect("prepare", (_source, x, y) => {
                    dragX = x;
                    dragY = y;
    
                    const value = new GObject.Value();
                    value.init(GObject.TYPE_INT);
                    value.set_int(index);
    
                    return Gdk.ContentProvider.new_for_value(value);
                });
    
                dragSource.connect("drag-begin", (_source, drag) => {
                    const dragWidget = PrefsWidgets.createConfigRowDragWidget(this.text, this.title);
    
                    dragWidget.set_size_request(this.get_width(), this.get_height());
                    dragWidget.drag_highlight_row(dragWidget.entryRow);
    
                    const icon = Gtk.DragIcon.get_for_drag(drag);
                    icon.child = dragWidget;
    
                    drag.set_hotspot(dragX, dragY);
                });
    
                dropController.connect("enter", () => {
                    list.drag_highlight_row(this);
                });
    
                dropController.connect("leave", () => {
                    list.drag_unhighlight_row();
                });
            }

            _onRemoveButtonClicked() {
                this.emit('remove-clicked');
            }

            _onSettingsButtonClicked() {
                this.emit('settings-clicked');
            }

            _onOverwriteButtonClicked() {
                this.emit('overwrite-clicked');
            }

            _onEditConfigButtonClicked() {
                this.emit('edit-config-clicked');
            }

            _onDuplicateButtonClicked() {
                this.emit('duplicate-clicked');
            }
        });
        globalThis._DisplayConfigSwitcher_ConfigRow = this.#ConfigRow;

        this.#ShortcutDialog = globalThis._DisplayConfigSwitcher_ShortcutDialog || GObject.registerClass({
            GTypeName: 'ShortcutDialog',
            Template: 'resource:///org/gnome/Shell/Extensions/display-configuration-switcher-custom-sokolowski/ui/shortcut_dialog.ui',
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

            #onKeyPressed(eventController, key, _, mod) {
                const mask = Gdk.ModifierType.CONTROL_MASK |
                             Gdk.ModifierType.SHIFT_MASK |
                             Gdk.ModifierType.ALT_MASK |
                             Gdk.ModifierType.SUPER_MASK;
                const cleanMod = mod & mask;

                // Check if key is a modifier key
                const isModKey = [
                    Gdk.KEY_Shift_L, Gdk.KEY_Shift_R,
                    Gdk.KEY_Control_L, Gdk.KEY_Control_R,
                    Gdk.KEY_Alt_L, Gdk.KEY_Alt_R,
                    Gdk.KEY_Meta_L, Gdk.KEY_Meta_R,
                    Gdk.KEY_Super_L, Gdk.KEY_Super_R,
                    Gdk.KEY_Hyper_L, Gdk.KEY_Hyper_R,
                    Gdk.KEY_Caps_Lock, Gdk.KEY_Shift_Lock, Gdk.KEY_Num_Lock, Gdk.KEY_Scroll_Lock
                ].includes(key);

                if (isModKey) {
                    return false;
                }

                // If Return/Enter or Escape are pressed without modifiers, let the dialog handle it.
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
            Template: 'resource:///org/gnome/Shell/Extensions/display-configuration-switcher-custom-sokolowski/ui/shortcut_row.ui',
            Children: ['shortcutLabel', 'clearButton'],
        }, class ShortcutRow extends Adw.ActionRow {

            /**
             * Key for the shortcut setting
             * 
             * @type {string}
             */
            #key = "";
            /**
             * Gio.Settings object associated with the extension
             * 
             * @type {Settings|null}
             */
            #settings = null;
            /**
             * Handler id for response signal of the ShortcutDialog 
             * 
             * @type {Number|null}
             */
            #shortcutDialogResponseHandlerID = null;

            constructor(title, key, settings) {
                super();
                this.title = title;

                this.#key = key;
                this.#settings = settings;

                this.#loadAcceleratorSetting();
            }

            _onEditButtonClicked() {
                // Always create a fresh dialog so the EventControllerKey starts
                // in a clean state and reliably captures key events every time.
                const shortcutDialog = PrefsWidgets.createShortcutDialog();

                shortcutDialog.shortcutLabel.set_accelerator(this.shortcutLabel.accelerator);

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
                if (response === "confirm") {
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
                shortcutDialog.disconnect(this.#shortcutDialogResponseHandlerID);
                this.#shortcutDialogResponseHandlerID = null;
            }
            
            #loadAcceleratorSetting() {
                const accelerator_setting = this.#settings.get_strv(this.#key);
                const accelerator = accelerator_setting.length > 0 ? accelerator_setting[0] : '';
                this.shortcutLabel.accelerator = accelerator;
                if (this.clearButton) {
                    this.clearButton.sensitive = (accelerator !== '');
                }
            }

            #saveAcceleratorSetting() {
                const accelerator = this.shortcutLabel.accelerator;
                this.#settings.set_strv(
                    this.#key,
                    [ accelerator ]
                );
            }
        });
        globalThis._DisplayConfigSwitcher_ShortcutRow = this.#ShortcutRow;
    }

    static clear() {
        // No singleton to clear; dialogs are created fresh each time.
    }

    /**
     * Create and return a new ShortcutDialog instance.
     * A fresh instance is always used so the EventControllerKey reliably
     * captures key events on every open.
     */
    static createShortcutDialog() {
        return new this.#ShortcutDialog();
    }

    static createConfigRow(props) {
        return new this.#ConfigRow(props);
    }

    static createConfigRowDragWidget(text, title) {
        return new this.#ConfigRowDragWidget(text, title);
    }

    static createShortcutRow(title, key, settings) {
        return new this.#ShortcutRow(title, key, settings);
    }
}