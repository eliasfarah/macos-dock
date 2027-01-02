/* prefs.js
 *
 * Preferences UI (Adwaita / GTK4, runs in a separate process from the
 * shell). General and dock settings bind directly to GSettings. The
 * Stacks page manages folders in the dock.
 */

import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import { ExtensionPreferences, gettext as _ } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import { StackSettings } from './modules/settings.js';
import { generateStackId } from './modules/utils.js';

const DIRECTION_VALUES = ['auto', 'up', 'down'];
const MODE_VALUES = ['grid', 'fan', 'stack'];
const MINIMIZE_EFFECT_VALUES = ['genie', 'default'];
const APPEARANCE_VALUES = ['system', 'light', 'dark'];

function appearanceLabels() {
    return [_('Follow system'), _('Light'), _('Dark')];
}

function minimizeEffectLabels() {
    return [_('Genie (macOS style)'), _('GNOME Shell default')];
}

// gettext can only be called once the extension is actually running (it
// resolves the caller against the loaded-extensions registry), so these
// labels must be built lazily inside a method, not at module-evaluation time.
function directionLabels() {
    return [_('Automatic'), _('Upward'), _('Downward')];
}

function modeLabels() {
    // "List", not "Stack": this mode draws macOS' List view — one compact
    // row per file — and the old label described the cascading-tiles look
    // that was replaced.
    return [_('Grid'), _('Fan'), _('List')];
}

export default class MacosDockStackPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const gsettings = this.getSettings();
        const settings = new StackSettings(gsettings);

        this._pendingRenames = new Map();
        window.connect('close-request', () => {
            this._flushRenames(settings);
            return false;
        });
        window.set_default_size(640, 720);
        window.add(this._buildGeneralPage(gsettings));
        window.add(this._buildDockPage(gsettings));
        window.add(this._buildStacksPage(window, settings));
    }

    // -- dock page ---------------------------------------------------

    _buildDockPage(gsettings) {
        const page = new Adw.PreferencesPage({
            title: _('Dock'),
            icon_name: 'view-app-grid-symbolic',
        });

        const appearanceGroup = new Adw.PreferencesGroup({ title: _('Appearance') });
        page.add(appearanceGroup);
        appearanceGroup.add(this._comboRow(gsettings, 'appearance', APPEARANCE_VALUES, appearanceLabels(), {
            title: _('Color scheme'),
        }));

        const layoutGroup = new Adw.PreferencesGroup({ title: _('Layout') });
        page.add(layoutGroup);
        layoutGroup.add(this._spinRow(gsettings, 'dock-icon-size', {
            title: _('Icon size'),
            subtitle: _('Maximum size, in pixels: the dock shrinks icons on its own if they don\'t fit the screen'),
            lower: 36, upper: 96, step: 2, digits: 0,
        }));
        layoutGroup.add(this._spinRow(gsettings, 'dock-edge-margin', {
            title: _('Screen edge margin'),
            subtitle: _('Distance between the dock and the bottom edge of the monitor'),
            lower: 0, upper: 40, step: 1, digits: 0,
        }));
        layoutGroup.add(this._spinRow(gsettings, 'dock-window-gap', {
            title: _('Gap between the dock and windows'),
            subtitle: _('Space reserved above the dock: pushes maximized windows up without moving the dock'),
            lower: 0, upper: 40, step: 1, digits: 0,
        }));
        layoutGroup.add(this._spinRow(gsettings, 'dock-recent-apps', {
            title: _('Recent apps'),
            subtitle: _('Open apps count toward the limit and always stay visible. Set to 0 to hide closed apps.'),
            lower: 0, upper: 6, step: 1, digits: 0,
        }));
        layoutGroup.add(this._switchRow(gsettings, 'dock-autohide', {
            title: _('Auto-hide'),
            subtitle: _('The dock reserves no screen space and reveals itself when the cursor nears the edge'),
        }));

        // Skip new keys if the local schema has yet to be recompiled.
        let activityGroup = null;
        for (const [key, title, subtitle] of [
            ['dock-show-badges', _('Show badges'), _('Display counts reported by supported apps')],
            ['dock-show-indicators', _('Show a dot below open apps')],
            ['dock-animate-launch', _('Animate icons when opening apps')],
        ]) {
            if (!gsettings.settings_schema.has_key(key))
                continue;
            if (!activityGroup) {
                activityGroup = new Adw.PreferencesGroup({ title: _('App icons') });
                page.add(activityGroup);
            }
            activityGroup.add(this._switchRow(gsettings, key, { title, subtitle }));
        }

        const magnifyGroup = new Adw.PreferencesGroup({ title: _('Magnification') });
        page.add(magnifyGroup);
        magnifyGroup.add(this._switchRow(gsettings, 'dock-magnification-enabled', {
            title: _('Enlarge icons on hover'),
        }));
        magnifyGroup.add(this._spinRow(gsettings, 'dock-magnification-amount', {
            title: _('Intensity'),
            subtitle: _('Maximum scale factor applied to the icon nearest the cursor'),
            lower: 1.0, upper: 2.5, step: 0.1, digits: 1,
        }));
        magnifyGroup.add(this._spinRow(gsettings, 'dock-magnification-range', {
            title: _('Range'),
            subtitle: _('Radius, in pixels, of the cursor\'s influence over neighboring icons'),
            lower: 40, upper: 400, step: 10, digits: 0,
        }));

        const minimizeGroup = new Adw.PreferencesGroup({ title: _('Minimize') });
        page.add(minimizeGroup);
        minimizeGroup.add(this._comboRow(gsettings, 'dock-minimize-effect', MINIMIZE_EFFECT_VALUES, minimizeEffectLabels(), {
            title: _('Window minimize effect'),
        }));

        return page;
    }

    // -- general page --------------------------------------------------

    _buildGeneralPage(gsettings) {
        const page = new Adw.PreferencesPage({
            title: _('General'),
            icon_name: 'preferences-system-symbolic',
        });

        const animationGroup = new Adw.PreferencesGroup({ title: _('Animation') });
        page.add(animationGroup);
        animationGroup.add(this._spinRow(gsettings, 'animation-speed', {
            title: _('Animation speed'),
            subtitle: _('Multiplier applied to the spring animation'),
            lower: 0.5, upper: 2.5, step: 0.1, digits: 1,
        }));
        animationGroup.add(this._switchRow(gsettings, 'overshoot-enabled', {
            title: _('Spring overshoot'),
            subtitle: _('Slightly overshoots the final value before settling (~3%), like on macOS'),
        }));
        animationGroup.add(this._spinRow(gsettings, 'stagger-delay', {
            title: _('Delay between items'),
            subtitle: _('Milliseconds between each item starting to reveal'),
            lower: 10, upper: 60, step: 1, digits: 0,
        }));

        const appearanceGroup = new Adw.PreferencesGroup({ title: _('Appearance') });
        page.add(appearanceGroup);
        appearanceGroup.add(this._spinRow(gsettings, 'blur-intensity', {
            title: _('Blur intensity'), lower: 0, upper: 100, step: 5, digits: 0,
        }));
        appearanceGroup.add(this._spinRow(gsettings, 'panel-opacity', {
            title: _('Panel opacity'), lower: 20, upper: 100, step: 5, digits: 0,
        }));
        appearanceGroup.add(this._switchRow(gsettings, 'shadow-enabled', {
            title: _('Shadow'), subtitle: _('Shows a dynamic shadow under the panel'),
        }));
        appearanceGroup.add(this._spinRow(gsettings, 'panel-size', {
            title: _('Panel size'), lower: 240, upper: 960, step: 20, digits: 0,
        }));

        const layoutGroup = new Adw.PreferencesGroup({ title: _('Layout') });
        page.add(layoutGroup);
        layoutGroup.add(this._comboRow(gsettings, 'display-mode', MODE_VALUES, modeLabels(), {
            title: _('Display mode'),
        }));
        layoutGroup.add(this._spinRow(gsettings, 'grid-columns', {
            title: _('Grid columns'), lower: 2, upper: 8, step: 1, digits: 0,
        }));
        layoutGroup.add(this._comboRow(gsettings, 'open-direction', DIRECTION_VALUES, directionLabels(), {
            title: _('Opening direction'),
        }));

        return page;
    }

    _spinRow(gsettings, key, { title, subtitle, lower, upper, step, digits }) {
        const adjustment = new Gtk.Adjustment({
            lower, upper,
            step_increment: step,
            page_increment: step * 5,
            value: gsettings.get_value(key).unpack(),
        });
        const row = new Adw.SpinRow({ title, subtitle: subtitle ?? null, adjustment, digits });
        gsettings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
        return row;
    }

    _switchRow(gsettings, key, { title, subtitle }) {
        const row = new Adw.SwitchRow({ title, subtitle: subtitle ?? null });
        gsettings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
        return row;
    }

    _comboRow(gsettings, key, values, labels, { title }) {
        const row = new Adw.ComboRow({
            title,
            model: Gtk.StringList.new(labels),
        });
        row.selected = Math.max(0, values.indexOf(gsettings.get_string(key)));
        row.connect('notify::selected', () => {
            gsettings.set_string(key, values[row.selected]);
        });
        gsettings.connect(`changed::${key}`, () => {
            const index = values.indexOf(gsettings.get_string(key));
            if (index >= 0 && index !== row.selected)
                row.selected = index;
        });
        return row;
    }

    // -- stacks page -----------------------------------------------------

    _buildStacksPage(window, settings) {
        const page = new Adw.PreferencesPage({
            title: _('Stacks'),
            icon_name: 'folder-symbolic',
        });

        const group = new Adw.PreferencesGroup({
            title: _('Configured folders'),
            description: _('Each folder below appears as a dock icon; clicking it expands the stack from the icon itself.'),
        });
        page.add(group);

        const addButton = new Gtk.Button({
            icon_name: 'list-add-symbolic',
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
            tooltip_text: _('Add folder'),
        });
        group.set_header_suffix(addButton);

        // Every mutation below (add, remove, rename) already refreshes
        // the list itself right after writing to GSettings. There's
        // deliberately no separate `settings.connectChanged` listener
        // here: the rename EntryRow's own 'changed' handler writes on
        // every keystroke, and a reactive rebuild on that write would
        // destroy the row being typed into — yanking focus out from
        // under the user after each character.
        const refresh = () => this._refreshStacksList(group, settings);
        addButton.connect('clicked', () => this._pickFolder(window, settings, refresh));

        refresh();
        return page;
    }

    _flushRenames(settings) {
        // A list refresh replaces every row. Commit pending edits before
        // reading the stack list again, even inside the debounce window.
        for (const [id, edit] of this._pendingRenames) {
            GLib.Source.remove(edit.timeout);
            settings.updateStack(id, { name: edit.name });
        }
        this._pendingRenames.clear();
    }

    _refreshStacksList(group, settings) {
        this._flushRenames(settings);
        for (const row of [...(this._stackRows ?? [])])
            group.remove(row);
        this._stackRows = [];

        const stacks = settings.getStacks();
        if (stacks.length === 0) {
            const empty = new Adw.ActionRow({
                title: _('No stacks configured'),
                subtitle: _('Use the “+” button above to add a folder'),
            });
            group.add(empty);
            this._stackRows.push(empty);
            return;
        }

        for (const stack of stacks) {
            const row = new Adw.EntryRow({ title: _('Name'), text: stack.name });
            row.add_suffix(this._removeButton(settings, stack.id, group));

            row.connect('changed', () => {
                const pending = this._pendingRenames.get(stack.id);
                if (pending)
                    GLib.Source.remove(pending.timeout);
                const name = row.text;
                const timeout = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, () => {
                    this._pendingRenames.delete(stack.id);
                    settings.updateStack(stack.id, { name });
                    return GLib.SOURCE_REMOVE;
                });
                this._pendingRenames.set(stack.id, { name, timeout });
            });

            const path = new Adw.ActionRow({ subtitle: GLib.markup_escape_text(stack.path, -1), selectable: false });
            path.add_css_class('dim-label');

            group.add(row);
            group.add(path);
            this._stackRows.push(row, path);
        }
    }

    _removeButton(settings, id, group) {
        const button = new Gtk.Button({
            icon_name: 'user-trash-symbolic',
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
            tooltip_text: _('Remove'),
        });
        button.connect('clicked', () => {
            settings.removeStack(id);
            this._refreshStacksList(group, settings);
        });
        return button;
    }

    _pickFolder(window, settings, onDone) {
        const dialog = new Gtk.FileDialog({ title: _('Select folder for the stack') });
        dialog.select_folder(window, null, (_dlg, result) => {
            try {
                const file = dialog.select_folder_finish(result);
                if (!file)
                    return;
                const path = file.get_path();
                if (!path)
                    return; // GIO enumeration requires a local filesystem path
                if (settings.getStacks().some(s => s.path === path))
                    return; // already configured — avoid a duplicate dock icon
                settings.addStack({
                    id: generateStackId(),
                    name: file.get_basename(),
                    path,
                    icon: null,
                });
                onDone();
            } catch (error) {
                if (!error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED) &&
                    !error.matches?.(Gtk.DialogError, Gtk.DialogError.DISMISSED))
                    console.error('macos-dock-stack: failed to add folder', error);
            }
        });
    }
}
