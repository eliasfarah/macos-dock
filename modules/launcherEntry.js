/* launcherEntry.js
 *
 * Real 0-100 progress on dock icons, published by the applications
 * themselves over `com.canonical.Unity.LauncherEntry`.
 *
 * -- why this and not the disk -----------------------------------------
 *
 * The folder-stack bar in dockFolderIcon.js infers a download's progress
 * from the partial file on disk, and it can only show a true fraction when
 * the downloader preallocates the final size (aria2, `curl -C`, torrent
 * clients, GNOME Files' own copy). For Chrome it cannot, and that was
 * measured rather than assumed — twice. A 60,000,000-byte download served
 * with an explicit Content-Length was sampled every two seconds through a
 * full transfer:
 *
 *     size= 5800000  alloc= 5804032
 *     size= 9800000  alloc= 9801728
 *     ...
 *     size=49800000  alloc=49803264
 *
 * `size` and `alloc` track each other exactly all the way up: nothing is
 * preallocated, so the file never reveals how big it will end up. The
 * `.crdownload` also carries no extended attributes at all (`getfattr -d`
 * returns nothing during the transfer), so the origin URL isn't there to
 * ask the server about either. The number simply is not on disk.
 *
 * This is the channel that does carry it. It is the standard way an app
 * tells a dock about its own progress on this desktop — the direct
 * analogue of what Safari does for the macOS Dock — and it is what Unity's
 * launcher, Plank, Dash to Dock and the KDE task manager all consume.
 * Files, Transmission, qBittorrent, Steam and several others publish it.
 * Chrome and Chromium publish neither this nor a usable on-disk total,
 * which is a limitation of those browsers, not something a dock can work
 * around without reading the user's browsing history.
 *
 * -- the protocol -------------------------------------------------------
 *
 * An application broadcasts a signal:
 *
 *     com.canonical.Unity.LauncherEntry.Update(
 *         's'  application://<desktop-file-id>,
 *         'a{sv}'  { progress: d, progress-visible: b, count: x,
 *                    count-visible: b, urgent: b })
 *
 * Most implementations only start emitting once *something* on the bus
 * owns the well-known name `com.canonical.Unity`, which is how they detect
 * that a launcher is listening — so owning that name is part of
 * implementing the consumer side, not an optional extra.
 */

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const UNITY_BUS_NAME = 'com.canonical.Unity';
const LAUNCHER_INTERFACE = 'com.canonical.Unity.LauncherEntry';
const APPLICATION_URI_PREFIX = 'application://';
const EMPTY_ENTRY = { progress: -1, count: -1, urgent: false };
const PROPERTY_TYPES = Object.entries({
    'progress': 'd',
    'progress-visible': 'b',
    'count': 'xiut',
    'count-visible': 'b',
    'urgent': 'b',
});

export class LauncherEntryWatcher {
    /**
     * @param {function(string, object, boolean)} onUpdate - called with the app's
     *   desktop-file id (e.g. "org.gnome.Nautilus.desktop") and
     *   `{ progress, count, urgent }`, where `progress` is 0..1 or -1 when
     *   the app is not reporting any, and `count` is -1 likewise.
     *   The third argument marks a new request for attention.
     */
    constructor(onUpdate) {
        this._onUpdate = onUpdate;
        this._entries = new Map(); // desktop id -> { progress, count, urgent }
        this._properties = new Map(); // desktop id -> sender -> last patch state
        this._watches = new Map(); // unique bus name -> watch id
        this._signalId = 0;
        this._nameOwnerId = 0;
        this._connection = null;
    }

    enable() {
        try {
            this._connection = Gio.DBus.session;
        } catch (error) {
            // No session bus (this can happen in a bare headless test
            // harness). Nothing to watch; the dock simply shows no
            // app-published progress.
            return;
        }

        this._signalId = this._connection.signal_subscribe(
            null, // any sender: this is a broadcast, not a call
            LAUNCHER_INTERFACE,
            'Update',
            null, // any object path — publishers pick their own
            null,
            Gio.DBusSignalFlags.NONE,
            (conn, sender, path, iface, signal, params) => this._onSignal(sender, params));

        // Owning the name is what makes most publishers start emitting.
        // NONE (not REPLACE): if something else on this session already
        // provides a launcher — Dash to Dock, a KDE panel — it keeps the
        // name and we simply listen, since the signal is a broadcast every
        // subscriber receives regardless of who owns the name.
        this._nameOwnerId = Gio.bus_own_name(
            Gio.BusType.SESSION, UNITY_BUS_NAME, Gio.BusNameOwnerFlags.NONE,
            null, null, null);
    }

    disable() {
        if (this._signalId && this._connection) {
            this._connection.signal_unsubscribe(this._signalId);
            this._signalId = 0;
        }
        if (this._nameOwnerId) {
            Gio.bus_unown_name(this._nameOwnerId);
            this._nameOwnerId = 0;
        }
        for (const watch of this._watches.values())
            Gio.bus_unwatch_name(watch);
        this._watches.clear();
        this._connection = null;
        this._entries.clear();
        this._properties.clear();
    }

    /** Everything currently being reported, for a dock rebuild. */
    get entries() {
        return this._entries;
    }

    _onSignal(sender, params) {
        if (!this._connection || params.get_type_string() !== '(sa{sv})')
            return;
        const [appUri, properties] = params.deep_unpack();
        if (!appUri.startsWith(APPLICATION_URI_PREFIX))
            return;
        const desktopId = appUri.slice(APPLICATION_URI_PREFIX.length);
        if (!desktopId)
            return;

        // Publishers send patches, sometimes even separating a value and
        // its visibility switch. Never merge patches from different processes.
        const publishers = this._properties.get(desktopId) ?? new Map();
        const values = publishers.get(sender) ?? {};
        const wasUrgent = values.urgent;
        let changed = false;
        for (const [key, types] of PROPERTY_TYPES) {
            const value = properties[key];
            if (!value || !types.includes(value.get_type_string()))
                continue;
            const raw = value.unpack();
            if (typeof raw === 'number' && !Number.isFinite(raw))
                continue;
            if (values[key] !== raw) {
                values[key] = raw;
                changed = true;
            }
        }
        if (!changed)
            return;

        // Keep the most recent publisher last so an older, still running
        // instance can resume reporting when its replacement exits.
        publishers.delete(sender);
        publishers.set(sender, values);
        this._properties.set(desktopId, publishers);
        if (!this._watches.has(sender)) {
            const watch = Gio.bus_watch_name_on_connection(this._connection, sender,
                Gio.BusNameWatcherFlags.NONE, null, () => this._forgetPublisher(sender));
            this._watches.set(sender, watch);
        }
        this._publish(desktopId, values, values.urgent && !wasUrgent);
    }

    _forgetPublisher(sender) {
        const watch = this._watches.get(sender);
        if (!watch)
            return;
        Gio.bus_unwatch_name(watch);
        this._watches.delete(sender);
        for (const [id, publishers] of this._properties) {
            if (!publishers.delete(sender))
                continue;
            if (!publishers.size)
                this._properties.delete(id);
            this._publish(id, [...publishers.values()].at(-1) ?? {});
        }
    }

    _publish(desktopId, values, attention = false) {
        const previous = this._entries.get(desktopId) ?? EMPTY_ENTRY;
        const entry = {
            progress: values['progress-visible']
                ? Math.min(1, Math.max(0, values.progress ?? 0)) : -1,
            count: values['count-visible'] && values.count > 0 ? values.count : -1,
            urgent: values.urgent ?? false,
        };
        if (entry.progress === previous.progress && entry.count === previous.count &&
            entry.urgent === previous.urgent)
            return;

        if (entry.progress < 0 && entry.count < 0 && !entry.urgent)
            this._entries.delete(desktopId);
        else
            this._entries.set(desktopId, entry);

        this._onUpdate?.(desktopId, entry, attention && !previous.urgent);
    }
}
