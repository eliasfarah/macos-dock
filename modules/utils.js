/* utils.js
 *
 * Small, dependency-free helpers shared across the extension: math,
 * actor geometry and filesystem access. Nothing here touches Clutter
 * animation state directly, so it is safe to use from both the shell
 * process (extension.js) and, where applicable, from the prefs process.
 */

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

export function clamp(value, min, max) {
    return Math.min(Math.max(value, min), max);
}

export function lerp(a, b, t) {
    return a + (b - a) * t;
}

/**
 * Returns the on-screen (stage) geometry of an actor, following any
 * transforms applied by its ancestors (scroll views, dash reveal
 * animations, etc). This is what "where is the icon right now" means.
 */
export function getActorGeometry(actor) {
    const [x, y] = actor.get_transformed_position();
    const [width, height] = actor.get_transformed_size();
    return {
        x, y, width, height,
        centerX: x + width / 2,
        centerY: y + height / 2,
    };
}

export function generateStackId() {
    return `stack-${GLib.uuid_string_random()}`;
}

// Limited views only need ordering information for most files. Asking
// GIO for icons and cached thumbnails can trigger additional I/O per file.
const ORDER_ATTRIBUTES = 'standard::name,standard::display-name,time::modified,time::created';
const ENUMERATE_ATTRIBUTES = [
    ORDER_ATTRIBUTES,
    // Required, not optional: info.get_file_type() reads this attribute
    // and a GFileInfo queried without it fails an internal assertion
    // ("GFileInfo created without standard::type" / "should not be
    // reached") and returns garbage — so `isDirectory` was never actually
    // being answered from real data. Silent until the shell is run with
    // --debug-control, which is how it finally showed up.
    'standard::type',
    'standard::icon',
    'time::modified-usec',
    // Populated only if a thumbnail was already generated and cached
    // (e.g. by Nautilus) under the freedesktop thumbnail spec — cheap
    // to query, no extra dependency, and covers the common case.
    'thumbnail::path',
    'thumbnail::is-valid',
].join(',');

const ENUMERATE_BATCH_SIZE = 50;

// Suffixes browsers and download managers give a file while it is still
// being written. Firefox writes `.part`, Chromium `.crdownload`, Edge
// `.download`, Opera `.opdownload`, aria2 `.aria2`, wget/curl-style
// tooling `.partial`. A file wearing one of these is not a real document
// yet — it must not become the face of the dock's preview pile, and it is
// what tells us a download is in flight (see dockFolderIcon.js).
const PARTIAL_DOWNLOAD_SUFFIXES = [
    '.part', '.crdownload', '.download', '.opdownload', '.partial', '.aria2',
];

export function isPartialDownload(name) {
    const lower = name.toLowerCase();
    return PARTIAL_DOWNLOAD_SUFFIXES.some(suffix => lower.endsWith(suffix));
}

/**
 * Strips the in-progress suffix so a download in flight is listed under
 * the name it will actually have when it lands.
 */
export function finalDownloadName(name) {
    const lower = name.toLowerCase();
    for (const suffix of PARTIAL_DOWNLOAD_SUFFIXES) {
        if (lower.endsWith(suffix))
            return name.slice(0, -suffix.length);
    }
    return name;
}

function entryOrder(info) {
    const name = info.get_display_name();
    const partial = isPartialDownload(name);
    // Seconds, not the GLib.DateTime object: this is only ever compared,
    // and get_attribute_uint64 avoids allocating a DateTime per file on a
    // path that runs for every entry of every folder on every refresh.
    const created = info.get_attribute_uint64('time::created');
    const modified = info.get_attribute_uint64('time::modified');
    return {
        name: partial ? finalDownloadName(name) : name,
        partial,
        time: created || modified || 0,
        modified,
    };
}

function toEntry(child, info, order = entryOrder(info)) {
    return {
        ...order,
        modifiedUsec: info.get_attribute_uint32('time::modified-usec'),
        gicon: info.get_icon(),
        uri: child.get_uri(),
        path: child.get_path(),
        isDirectory: info.get_file_type() === Gio.FileType.DIRECTORY,
        thumbnailPath: info.get_attribute_byte_string('thumbnail::path'),
        thumbnailValid: info.get_attribute_boolean('thumbnail::is-valid'),
    };
}

// Parked rows and preview layers may be reused only while the file still
// looks the same. A thumbnail may become available between two reads.
export function sameEntry(a, b) {
    return a.uri === b.uri && a.name === b.name &&
        a.time === b.time && a.modified === b.modified && a.modifiedUsec === b.modifiedUsec &&
        a.isDirectory === b.isDirectory && a.thumbnailPath === b.thumbnailPath &&
        a.thumbnailValid === b.thumbnailValid &&
        (a.gicon === b.gicon || !!(a.gicon && b.gicon && a.gicon.equal(b.gicon)));
}

/**
 * Newest first, the way a macOS stack sorts by Date Added — so the front
 * of the dock icon's preview pile is always the file that just arrived,
 * and the opened stack lists it first. Name is only the tiebreaker for
 * files sharing a timestamp (a batch copy, or a filesystem with
 * second-granularity times).
 *
 * Downloads still in flight sort *after* everything else regardless of
 * their time: a half-written `.part` is the newest thing in the folder by
 * a wide margin, and letting it take the front of the pile would replace
 * the icon with a generic "unknown file" glyph for the whole download.
 */
function compareEntries(a, b) {
    if (a.partial !== b.partial)
        return a.partial ? 1 : -1;
    if (a.time !== b.time)
        return b.time - a.time;
    return a.name.localeCompare(b.name);
}

export function sortEntries(entries) {
    return entries.sort(compareEntries);
}

// Fetch the expensive attributes only for the selected files. Keep their
// order even if the async replies arrive out of order. A file can vanish
// between enumeration and lookup (e.g. a completed download).
function loadSelected(entries, cancellable, callback) {
    let pending = entries.length;
    const selected = new Array(pending);
    entries.forEach(({ child }, index) => {
        child.query_info_async(ENUMERATE_ATTRIBUTES, Gio.FileQueryInfoFlags.NONE,
            GLib.PRIORITY_DEFAULT, cancellable, (file, result) => {
                try {
                    selected[index] = toEntry(file, file.query_info_finish(result));
                } catch (error) {
                    if (!cancellable?.is_cancelled() && !error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                        logError(error, 'macOS Dock Stack: failed to read item');
                }
                if (--pending === 0 && !cancellable?.is_cancelled())
                    callback(selected.filter(Boolean));
            });
    });
}

/**
 * Return the newest entries and, for the dock preview, all download paths
 * even when they fall outside the limit. Cancellation suppresses delivery.
 */
export function listDirectory(path, callback, { cancellable = null, limit = Infinity, preview = false } = {}) {
    const file = Gio.File.new_for_path(path);
    const partials = new Set();
    const limited = Number.isFinite(limit);
    const entries = [];

    function collect(enumerator, info) {
        const entry = entryOrder(info);
        if (preview && entry.partial) {
            partials.add(enumerator.get_child(info).get_path());
            return;
        }
        if (!limited) {
            entries.push(toEntry(enumerator.get_child(info), info, entry));
            return;
        }

        // At most three pile layers or fifteen fan rows. Insert after
        // ties, just like the full stable sort.
        let index = entries.length;
        while (index > 0 && compareEntries(entry, entries[index - 1]) < 0)
            index--;
        if (index < limit) {
            entry.child = enumerator.get_child(info);
            entries.splice(index, 0, entry);
            if (entries.length > limit)
                entries.pop();
        }
    }

    function readBatch(enumerator) {
        enumerator.next_files_async(ENUMERATE_BATCH_SIZE, GLib.PRIORITY_DEFAULT, cancellable, onBatch);
    }

    function onBatch(enumerator, result) {
        let infos;
        try {
            infos = enumerator.next_files_finish(result);
        } catch (error) {
            if (!cancellable?.is_cancelled())
                logError(error, 'macOS Dock Stack: failed to read directory entries');
            infos = [];
        }

        if (infos.length && !cancellable?.is_cancelled()) {
            for (const info of infos)
                collect(enumerator, info);
            readBatch(enumerator);
            return;
        }

        enumerator.close_async(GLib.PRIORITY_DEFAULT, null, null);
        if (cancellable?.is_cancelled())
            return;
        if (limited && entries.length)
            loadSelected(entries, cancellable, selected => callback(selected, partials));
        else
            callback(sortEntries(entries), partials);
    }

    file.enumerate_children_async(limited ? ORDER_ATTRIBUTES : ENUMERATE_ATTRIBUTES,
        Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, cancellable, (source, result) => {
            let enumerator;
            try {
                enumerator = source.enumerate_children_finish(result);
            } catch (error) {
                if (!cancellable?.is_cancelled()) {
                    logError(error, 'macOS Dock Stack: failed to enumerate directory');
                    callback([], partials);
                }
                return;
            }
            readBatch(enumerator);
        });
}

/**
 * The best available icon for a directory entry: its cached thumbnail when
 * one exists (so photos and screenshots show themselves, the way a macOS
 * stack does), otherwise the generic content-type icon GIO hands back.
 * Shared by the opened stack's items and the dock icon's own preview pile
 * so the two can never disagree about what a file looks like.
 */
export function iconForEntry(entry) {
    if (!entry.isDirectory && entry.thumbnailValid && entry.thumbnailPath) {
        try {
            return new Gio.FileIcon({ file: Gio.File.new_for_path(entry.thumbnailPath) });
        } catch (error) {
            // Fall through to the generic content-type icon below.
        }
    }
    return entry.gicon;
}

export function launchUri(uri) {
    try {
        Gio.AppInfo.launch_default_for_uri(uri, null);
    } catch (error) {
        logError(error, 'macOS Dock Stack: failed to open item');
    }
}

/**
 * Opens `uri` with a specific Shell.App — what dropping a file onto an
 * app's Dock icon does on macOS. Shell.App.launch() takes no file
 * arguments, so this goes through the app's GAppInfo, which does.
 */
export function openWithApp(app, uri) {
    const appInfo = app?.get_app_info?.();
    if (!appInfo) {
        // A window-backed app (one with no .desktop file) has no GAppInfo
        // to launch with — fall back to the system default rather than
        // silently dropping the file on the floor.
        launchUri(uri);
        return;
    }
    try {
        appInfo.launch_uris([uri], null);
    } catch (error) {
        logError(error, 'macOS Dock Stack: failed to open item with app');
    }
}

/**
 * Moves a file to the trash, the way dragging it onto the macOS Dock's
 * Trash does. `trash_async` and not `delete`: this must be reversible, and
 * it must land in the same trash the Trash icon already watches.
 */
export function moveToTrash(uri, callback) {
    const file = Gio.File.new_for_uri(uri);
    file.trash_async(GLib.PRIORITY_DEFAULT, null, (source, result) => {
        try {
            source.trash_finish(result);
            callback?.(true);
        } catch (error) {
            // Most commonly a file on a filesystem with no trash directory
            // (a FAT stick, some network mounts) — GIO reports
            // G_IO_ERROR_NOT_SUPPORTED. Deleting it outright instead would
            // be an unrecoverable surprise, so this just reports failure.
            logError(error, 'macOS Dock Stack: failed to move item to trash');
            callback?.(false);
        }
    });
}
