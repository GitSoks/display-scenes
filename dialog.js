/*
dialog.js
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
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';

export const NameDialog = GObject.registerClass(
class NameDialog extends ModalDialog.ModalDialog {
    _init(params = {}) {
        params.destroyOnClose = false;
        super._init(params);

        this._valid = false;
        this._validator = null;

        this._initContent();
        this._initButtons();

        this.connect('opened', () => {
            this._errorLabel.visible = false;
            this._entry.grab_key_focus();
            this._entry.clutter_text.set_selection(0, -1);
        });
    }

    _initContent() {
        const boxLayout = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'dcs-dialog-content',
        });

        this._heading = new St.Label({
            text: 'Save Display Configuration',
            style_class: 'dcs-dialog-heading',
        });

        this._message = new St.Label({
            style_class: 'dcs-dialog-subtitle',
        });
        this._message.clutter_text.set_line_wrap(true);

        this._entry = new St.Entry({
            hint_text: 'Scene name (e.g., Desk, TV Gaming)',
            can_focus: true,
            style_class: 'dcs-dialog-entry',
        });
        this._entry.clutter_text.connect('activate', () => {
            this._tryConfirm();
        });
        this._entry.clutter_text.connect('text-changed', () => {
            if (this._errorLabel.visible) {
                this._errorLabel.visible = false;
            }
        });

        this._errorLabel = new St.Label({
            style_class: 'dcs-dialog-error',
            visible: false,
        });
        this._errorLabel.clutter_text.set_line_wrap(true);

        boxLayout.add_child(this._heading);
        boxLayout.add_child(this._message);
        boxLayout.add_child(this._entry);
        boxLayout.add_child(this._errorLabel);

        this.contentLayout.add_child(boxLayout);
    }

    _initButtons() {
        this.setButtons([
            {
                label: 'Cancel',
                action: () => {
                    this._valid = false;
                    this.close();
                },
                key: Clutter.KEY_Escape,
            },
            {
                label: 'Save',
                default: true,
                action: () => {
                    this._tryConfirm();
                },
            },
        ]);
    }

    _tryConfirm() {
        const text = this._entry.get_text().trim();
        if (!text) {
            this._showError('Please enter a scene name.');
            return;
        }
        if (this._validator) {
            const err = this._validator(text);
            if (err) {
                this._showError(err);
                return;
            }
        }
        this._valid = true;
        this.close();
    }

    _showError(msg) {
        this._errorLabel.set({
            text: msg,
            visible: true,
        });
        this._entry.grab_key_focus();
    }

    setHeading(heading) {
        this._heading.set_text(heading);
    }

    setMessage(message) {
        this._message.set({
            text: message,
            visible: !!message,
        });
    }

    setValidator(fn) {
        this._validator = fn;
    }

    getName() {
        return this._entry.get_text().trim();
    }

    setName(name) {
        this._valid = false;
        this._errorLabel.visible = false;
        this._entry.set_text(name || '');
    }

    isValid() {
        return this._valid;
    }
});
