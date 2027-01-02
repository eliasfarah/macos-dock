/* dockAppIcon.js
 *
 * One dock icon backed by a real Shell.App (pinned or running). Extends
 * GNOME Shell's own AppIcon rather than building an icon actor from
 * scratch, mirroring the native Dash's own DashIcon: reuse activate(),
 * popupMenu(), the running-state dot and click handling for free, only
 * override the handful of methods that assume an Overview/app-grid
 * context we don't have on a persistent dock.
 */

import GObject from 'gi://GObject';
import Clutter from 'gi://Clutter';
import St from 'gi://St';
import Shell from 'gi://Shell';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as AppDisplay from 'resource:///org/gnome/shell/ui/appDisplay.js';
import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import { gettext as _ } from 'resource:///org/gnome/shell/extensions/extension.js';

import { animateSpring, cancelSpring, SPRING } from './animations.js';
import { openWithApp } from './utils.js';

// macOS' launch bounce lifts the icon by roughly a third of its own
// height, so the gesture reads the same whether the Dock is set small or
// large. A flat 14px looked like a twitch at 96px icons and like a leap at
// 32px ones.
const BOUNCE_RATIO = 0.3;
const ATTENTION_BOUNCE_COUNT = 3;
// macOS bounces a launching app a few times and then stops, even if the
// app is still starting. Looping for as long as the app stays in
// Shell.AppState.STARTING would mean a slow starter like Chrome (which
// sits in STARTING for many seconds) keeps hopping long after it stops
// being informative; fast apps leave STARTING quickly enough that it
// wouldn't show either way.
const LAUNCH_BOUNCE_COUNT = 3;

export const DockAppIcon = GObject.registerClass(
class DockAppIcon extends AppDisplay.AppIcon {
    _init(app, settings) {
        super._init(app, {
            setSizeManually: true,
            showLabel: false,
            popupMenuSide: St.Side.TOP,
        });

        // AppIcon's base 'overview-tile' style class carries a 12px
        // padding on every side (meant for the app-grid, which also
        // reserves space for a label under the icon). DockFolderIcon and
        // DockTrashIcon carry no such padding, so at the same icon-size
        // setting a running app's actual button was 24px taller/wider
        // than every other dock icon — enough to visibly throw off
        // vertical centering next to them. This adds a second, more
        // specific class purely to zero that padding back out for dock
        // use (see stylesheet.css), without touching the shared
        // 'overview-tile' rule other GNOME UI still relies on.
        this.add_style_class_name('macos-dock-app-icon');

        this._settings = settings;
        this._badge = null;
        this._badgeCount = -1;
        this._launchBouncing = false;
        // Filled in by DockManager. `removeAction` is what backs the
        // "Remove from Dock" item on icons that are only present because the
        // app was used recently; `progress` is the Unity LauncherEntry
        // progress bar (see setProgress).
        this.removeAction = null;
        this._removeItem = null;
        this._progressTrack = null;
        this._progressFill = null;
        this._progress = -1;

        // AppIcon's own base class already listens for 'notify::state' to
        // show/hide the running dot — this is an additional, independent
        // listener for the same signal, just for the launch bounce.
        this.app.connectObject('notify::state', () => this._onStateChanged(), this);
    }

    activate(...args) {
        // Apps without a desktop file are represented by a temporary,
        // window-backed Shell.App. Its launch action has nothing to launch;
        // bring its existing window forward instead. Keep the normal Shell
        // path for installed apps, including their launch behavior.
        if (this.app.is_window_backed()) {
            const windows = this.app.get_windows();
            if (windows.length > 0) {
                const mostRecent = windows.reduce((latest, window) =>
                    window.get_user_time() > latest.get_user_time() ? window : latest);
                Main.activateWindow(mostRecent);
                return;
            }
        }

        super.activate(...args);
    }

    /**
     * macOS lets you take any Dock icon off the Dock, including one that is
     * only there because you happened to launch the app — the recents
     * section is not a read-only shelf. Ours had no way to do that at all:
     * the app was not pinned, so "Unpin" (GNOME's own item) was hidden, and
     * nothing else removed it from our recents queue.
     *
     * AppMenu builds itself once and is then reused, so the item is added
     * on the menu's first construction and its visibility re-evaluated on
     * every popup — `removeAction` is null for pinned and running apps,
     * which is exactly when the item should not be offered.
     */
    popupMenu() {
        const result = super.popupMenu();
        if (this._menu && !this._removeItem) {
            this._removeItem = this._menu.addAction(_('Remove from Dock'), () => {
                this.removeAction?.();
            });
        }
        if (this._removeItem)
            this._removeItem.visible = !!this.removeAction;
        return result;
    }

    setIconSize(size) {
        this.icon.setIconSize(size);
        if (this._badge)
            this._sizeBadge(size);
        if (this._progressTrack)
            this._sizeProgress(size);
    }

    // Use AppIcon's layered container, just like the running dot. Adding a
    // second child directly to the button bypasses its single-child layout.
    setCount(count = -1) {
        if (this._badgeCount === count)
            return;
        this._badgeCount = count;
        if (count <= 0) {
            this._badge?.hide();
            return;
        }
        if (!this._badge) {
            this._badge = new St.Label({
                style_class: 'macos-dock-count',
                x_expand: true, y_expand: true,
                x_align: Clutter.ActorAlign.END,
                y_align: Clutter.ActorAlign.START,
            });
            this._iconContainer.add_child(this._badge);
            this._sizeBadge(this.icon.iconSize);
        }
        const text = count > 99 ? '99+' : String(count);
        if (this._badge.text !== text)
            this._badge.text = text;
        this._badge.show();
    }

    _sizeBadge(size) {
        const font = Math.max(7, Math.round(size * 0.24));
        const diameter = Math.round(font * 1.55);
        const pad = Math.round(font * 0.2);
        this._badge.set_style(`font-size: ${font}px; min-width: ${diameter - 2 * pad}px;` +
            ` padding: 0 ${pad}px; border-radius: ${diameter}px;`);
        this._badge.translation_y = -pad;
        this._badge.translation_x = pad;
    }

    setProgress(fraction) {
        if (fraction === this._progress)
            return;
        this._progress = fraction;
        if (fraction < 0) {
            this._progressTrack?.hide();
            return;
        }

        if (!this._progressTrack) {
            this._progressTrack = new St.Widget({
                style_class: 'macos-dock-progress-track',
                layout_manager: new Clutter.BinLayout(),
                x_expand: true, y_expand: true,
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.END,
            });
            this._progressFill = new St.Widget({
                style_class: 'macos-dock-progress-fill',
                x_expand: true, y_expand: true,
                x_align: Clutter.ActorAlign.START,
                y_align: Clutter.ActorAlign.FILL,
            });
            this._progressTrack.add_child(this._progressFill);
            this._iconContainer.add_child(this._progressTrack);
            this._sizeProgress(this.icon.iconSize);
        } else {
            this._updateFill();
        }
        this._progressTrack.show();
    }

    _sizeProgress(size) {
        const width = Math.round(size * 0.86);
        const height = Math.max(4, Math.round(size * 0.13));
        this._progressTrack.set_size(width, height);
        this._progressWidth = width - 2;
        this._updateFill();
    }

    _updateFill() {
        const width = Math.round(this._progressWidth * this._progress);
        this._progressFill.visible = width > 0;
        if (width > 0)
            this._progressFill.set_width(width);
    }

    /**
     * Dropping a file on an app icon opens it with that app, which is what
     * the macOS Dock does. Returning MOVE_DROP/COPY_DROP here is also what
     * makes ui/dnd.js draw the drop feedback while the pointer is over us.
     */
    handleDragOver(source) {
        // CONTINUE for anything that isn't a file from an open stack, so
        // ui/dnd.js keeps walking up to _appsBox — which is what implements
        // drag-to-reorder. Returning anything else here would swallow the
        // reorder drag at the first icon it passed over.
        if (!source?.stackEntryUri)
            return DND.DragMotionResult.CONTINUE;
        this.add_style_class_name('macos-dock-drop-target');
        return DND.DragMotionResult.COPY_DROP;
    }

    acceptDrop(source) {
        this.clearDropFeedback();
        if (!source?.stackEntryUri)
            return false;
        openWithApp(this.app, source.stackEntryUri);
        return true;
    }

    clearDropFeedback() {
        this.remove_style_class_name('macos-dock-drop-target');
    }

    animateLaunch() {
        if (this._settings.dockAnimateLaunch)
            super.animateLaunch();
    }

    stopLaunchBounce() {
        if (!this._launchBouncing)
            return;
        this._launchBouncing = false;
        cancelSpring(this, 'bounce');
        this.translation_y = 0;
    }

    _onStateChanged() {
        this.syncRunningIndicator();
        if (this.app.state === Shell.AppState.STARTING)
            this._startLaunchBounce();
    }

    _startLaunchBounce() {
        if (this._launchBouncing || !this._settings.dockAnimateLaunch)
            return;
        this._launchBouncing = true;

        // Bounded by a bounce count as well as by the app's state, so a
        // long-starting app stops hopping on its own.
        let remaining = LAUNCH_BOUNCE_COUNT;
        this._bounceCycle(() => {
            remaining -= 1;
            this._launchBouncing = remaining > 0 && this.app.state === Shell.AppState.STARTING;
            return this._launchBouncing;
        });
    }

    // A handful of bounces, then stop — mirrors macOS's bounded
    // attention bounce rather than looping indefinitely until the user
    // notices, which would be more annoying than helpful.
    attentionBounce() {
        this._launchBouncing = false;
        let remaining = ATTENTION_BOUNCE_COUNT;
        this._bounceCycle(() => {
            remaining -= 1;
            return remaining > 0;
        });
    }

    // id: 'bounce' keeps this on its own animation slot. Hover
    // magnification drives scale_x/scale_y/translation_x on this same
    // actor, and with a single slot per actor the two silently killed
    // each other — pointing at a launching app froze its bounce dead,
    // and the bounce wiped out the magnification. Disjoint properties,
    // so they compose correctly once they stop sharing a slot.
    _bounceCycle(shouldContinue) {
        if (!this.get_stage())
            return;
        // Read per cycle rather than cached: the icon-size preference can
        // change between one bounce and the next.
        const height = Math.round((this.icon?.iconSize ?? 48) * BOUNCE_RATIO);
        animateSpring(this, { translation_y: 0 }, { translation_y: -height }, {
            duration: 160, preset: SPRING.ITEM, id: 'bounce',
            onComplete: () => {
                animateSpring(this, { translation_y: -height }, { translation_y: 0 }, {
                    duration: 160, preset: SPRING.ITEM, id: 'bounce',
                    onComplete: () => {
                        if (shouldContinue())
                            this._bounceCycle(shouldContinue);
                    },
                });
            },
        });
    }

    /**
     * Sizes and positions the running indicator. GNOME's own
     * `.app-grid-running-dot` is a fixed 5px pure-white dot offset 6px,
     * calibrated for the app grid; macOS scales its dot with the icon and
     * puts it further down, clear of the icon's foot. Those are per-icon-
     * size numbers, which St's CSS cannot express, so DockManager pushes
     * them in as an inline style — the colour stays in the stylesheet
     * because that one flips with the light/dark scheme.
     *
     * Setting the style is what makes this work at all: `offset-y` is a
     * custom St property AppIcon reads back off the dot's theme node from
     * a 'style-changed' handler (_updateDotStyle in GNOME's appDisplay.js)
     * and applies as a translation, and set_style() is what emits that.
     */
    setDotStyle(style) {
        this._dot?.set_style(style);
    }

    /**
     * Keep the indicator in sync with Shell.App's state and its windows.
     * Window-backed apps have no desktop entry, so GNOME creates them as a
     * temporary Shell.App for the open window. Their state can be STOPPED
     * when the window is not considered an "interesting" app window, even
     * though the dock is showing that still-open window. Such an icon only
     * exists while its window exists, so it is always a running icon here.
     * The manager calls this on every redisplay, while the state listener
     * below keeps normal app transitions immediate.
     */
    syncRunningIndicator() {
        const running = this.app.is_window_backed() ||
            this.app.state !== Shell.AppState.STOPPED ||
            this.app.get_windows().length > 0;
        if (running && this._settings.dockShowIndicators)
            this._dot?.show();
        else
            this._dot?.hide();
    }

    // Overview-entry visual effects used during app-grid DND — meaningless
    // on a persistent dock, disabled exactly like the native DashIcon does.
    scaleAndFade() {
    }

    undoScaleAndFade() {
    }
});
