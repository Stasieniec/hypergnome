/**
 * Tiling manager — orchestrates per-workspace per-monitor BSP trees.
 *
 * Connects to all relevant GNOME Shell signals (window lifecycle, workspace
 * changes, monitor changes), manages the collection of trees, and exposes
 * action methods called by keybindings.
 */

import GLib from 'gi://GLib';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Tree, NodeType, SplitDirection} from './tree.js';
import {computeLayout, computeNodeRect, findNeighborInDirection} from './layout.js';
import * as MasterLayout from './masterLayout.js';
import {moveWindowToMonitor, focusOnAdjacentMonitor} from '../util/monitorUtils.js';
import {shouldTile} from '../util/windowFilters.js';
import {unmaximizeWindow, isMaximized, isConstrained, isResizeGrab} from '../util/compat.js';
import {SignalManager} from '../util/signalManager.js';
import {animateWindow, snapWindow} from '../util/animator.js';
import {blockWindowSignals, isWindowBlocked, clearWindowBlock} from '../util/windowBlock.js';

const DEBOUNCE_MS = 200;

export class TilingManager {
    /**
     * @param {Gio.Settings} settings
     */
    constructor(settings) {
        this._settings = settings;
        this._trees = new Map();             // Meta.Workspace -> Map(monIndex -> Tree)
        this._floatingWindows = new Set();   // Manually floated windows
        this._signals = new SignalManager(); // Global signal connections
        this._windowSignals = new Map();     // Meta.Window -> SignalManager
        this._pendingWindows = new Map();    // Meta.Window -> {actorSignalId, idleSourceId, actor}
        this._debounceSourceId = null;
        this._pendingRelayouts = new Set();  // "wsIndex:monIndex" or "active"
        this._deferredLayoutSources = new Set(); // Idle source IDs for deferred layout
        this._movingWindow = null;          // Guard for cross-monitor moves
        this._grabActive = false;           // True while the user drags/resizes
        this._inLayout = false;             // Recursion guard for _applyLayout
                                            // (PaperWM #73 pattern — never call
                                            // move_resize_frame() synchronously
                                            // from a Mutter signal callback)
        this._enabled = false;
    }

    // =========================================================================
    // Lifecycle
    // =========================================================================

    enable() {
        this._enabled = true;
        const display = global.display;
        const wsManager = global.workspace_manager;

        // Window creation
        this._signals.connect(display, 'window-created',
            (_d, win) => this._onWindowCreated(win));

        // Grab operations (user drag/resize)
        this._signals.connect(display, 'grab-op-begin',
            (_d, win, op) => this._onGrabBegin(win, op));
        this._signals.connect(display, 'grab-op-end',
            (_d, win, op) => this._onGrabEnd(win, op));

        // Workspace changes
        this._signals.connect(wsManager, 'active-workspace-changed',
            () => this._onWorkspaceChanged());
        // Dynamic workspaces: drop the trees of a removed workspace.
        this._signals.connect(wsManager, 'workspace-removed',
            () => this._onWorkspaceRemoved());

        // Monitor changes (Main.layoutManager is the stable way across GNOME 46-49)
        this._signals.connect(Main.layoutManager, 'monitors-changed',
            () => this._onMonitorsChanged());

        // Window entered a different monitor (user drag or programmatic move)
        this._signals.connect(display, 'window-entered-monitor',
            (_d, monIndex, win) => this._onWindowEnteredMonitor(win, monIndex));

        // Work area changes (e.g. panel resize)
        this._signals.connect(display, 'workareas-changed',
            () => this._queueRelayout());

        // Focus changes — safety net for windows that ended up constrained
        // (maximized / half-tiled) without firing a signal we caught, e.g.
        // Chromium-based browsers that re-maximize themselves inside our
        // 300ms block window.  When the user clicks back on such a window,
        // we re-tile it.
        this._signals.connect(display, 'notify::focus-window',
            () => this._onFocusWindowChanged());

        // Settings changes that affect layout
        this._signals.connect(this._settings, 'changed::inner-gap',
            () => this._queueRelayout());
        this._signals.connect(this._settings, 'changed::outer-gap',
            () => this._queueRelayout());
        this._signals.connect(this._settings, 'changed::tiling-enabled',
            () => this._onTilingEnabledChanged());
        this._signals.connect(this._settings, 'changed::float-list',
            () => this._onFloatListChanged());
        this._signals.connect(this._settings, 'changed::layout-mode',
            () => this._onLayoutModeChanged());
        this._signals.connect(this._settings, 'changed::master-orientation',
            () => this._onLayoutModeChanged());
        this._signals.connect(this._settings, 'changed::master-factor',
            () => this._onMasterFactorChanged());

        // Tile existing windows across all workspaces.
        if (this._settings.get_boolean('tiling-enabled')) {
            this._tileExistingWindows();

            // Re-scan once shortly after enable.  At cold shell startup the
            // window list can still be incomplete when enable() runs (windows
            // mid-map), which would otherwise leave them orphaned until they
            // are re-created.  The scan is idempotent, so on the reload/toggle
            // path (windows already present) this is a harmless no-op.
            // Tracked in _deferredLayoutSources so disable() removes it.
            const retryId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1000, () => {
                this._deferredLayoutSources.delete(retryId);
                try {
                    if (this._isTilingActive())
                        this._tileExistingWindows();
                } catch (e) {
                    logError(e, 'HyperGnome: deferred startup re-scan');
                }
                return GLib.SOURCE_REMOVE;
            });
            this._deferredLayoutSources.add(retryId);
        }
    }

    disable() {
        this._enabled = false;

        // Remove debounce timer
        if (this._debounceSourceId !== null) {
            GLib.source_remove(this._debounceSourceId);
            this._debounceSourceId = null;
        }
        this._pendingRelayouts.clear();

        // Remove deferred layout sources
        for (const sourceId of this._deferredLayoutSources)
            GLib.source_remove(sourceId);
        this._deferredLayoutSources.clear();

        // Clean up pending window operations
        for (const [_win, pending] of this._pendingWindows) {
            if (pending.actorSignalId !== null) {
                try { pending.actor.disconnect(pending.actorSignalId); } catch (_e) {}
            }
            if (pending.idleSourceId !== null)
                GLib.source_remove(pending.idleSourceId);
        }
        this._pendingWindows.clear();

        // Disconnect per-window signals
        for (const [_win, mgr] of this._windowSignals)
            mgr.destroy();
        this._windowSignals.clear();

        // Disconnect global signals
        this._signals.destroy();

        // Clean up tiledRect from all managed windows, then destroy trees
        for (const tree of this._allTrees()) {
            for (const win of tree.getWindows()) {
                delete win._hypergnomeTiledRect;
                delete win._hypergnomePreTileRect;
                clearWindowBlock(win);
            }
            tree.destroy();
        }
        this._trees.clear();

        // Clear remaining state
        this._floatingWindows.clear();
        this._movingWindow = null;
        this._grabActive = false;
        this._settings = null;
    }

    // =========================================================================
    // Public action methods (called by keybindings)
    // =========================================================================

    /**
     * Move focus to the nearest window in a direction.
     * @param {string} direction - 'left'|'right'|'up'|'down'
     */
    focusDirection(direction) {
        if (!this._isTilingActive())
            return;

        const focused = global.display.get_focus_window();
        if (!focused)
            return;

        const tree = this._findTreeContaining(focused);
        if (!tree)
            return;

        const rects = this._computeLayoutForWindow(focused);
        if (!rects)
            return;

        const neighbor = findNeighborInDirection(rects, focused, direction);
        if (neighbor) {
            neighbor.activate(global.get_current_time());
        } else {
            // No neighbor in same tree — try focusing on adjacent monitor
            focusOnAdjacentMonitor(focused, direction, this._monitorCtx());
        }
    }

    /**
     * Swap the focused window with its neighbor in a direction.
     * @param {string} direction - 'left'|'right'|'up'|'down'
     */
    moveDirection(direction) {
        if (!this._isTilingActive())
            return;

        const focused = global.display.get_focus_window();
        if (!focused)
            return;

        const tree = this._findTreeContaining(focused);
        if (!tree)
            return;

        const rects = this._computeLayoutForWindow(focused);
        if (!rects)
            return;

        const neighbor = findNeighborInDirection(rects, focused, direction);
        if (neighbor) {
            // Swap within same tree
            tree.swap(focused, neighbor);
            const ws = focused.get_workspace();
            if (ws)
                this._applyLayout(ws.index(), focused.get_monitor());
        } else {
            // No neighbor in tree — try moving to the adjacent monitor
            moveWindowToMonitor(focused, direction, this._monitorCtx());
        }
    }

    /**
     * Toggle the focused window between tiled and floating.
     */
    toggleFloat() {
        const focused = global.display.get_focus_window();
        if (!focused)
            return;

        if (this._floatingWindows.has(focused)) {
            this._floatingWindows.delete(focused);
            delete focused._hypergnomePreTileRect;
            if (this._isTilingActive())
                this._insertWindow(focused);
        } else {
            const tree = this._findTreeContaining(focused);
            if (tree) {
                this._treeRemove(tree, focused);
                delete focused._hypergnomeTiledRect;
                this._floatingWindows.add(focused);
                this._queueRelayout();

                // Restore pre-tile geometry so the window returns to its
                // original size (important for PiP and other small windows)
                const preRect = focused._hypergnomePreTileRect;
                if (preRect) {
                    try {
                        blockWindowSignals(focused);
                        focused.move_resize_frame(
                            false, preRect.x, preRect.y,
                            preRect.width, preRect.height);
                    } catch (_e) {}
                }

                // Raise above tiled windows so the floated window doesn't
                // get covered by remaining windows expanding to fill the gap
                try { focused.raise(); } catch (_e) {}
            } else {
                // Not in any tree — just mark as floating
                this._floatingWindows.add(focused);
            }
        }
    }

    /**
     * Close the focused window.
     */
    closeWindow() {
        const focused = global.display.get_focus_window();
        if (focused)
            focused.delete(global.get_current_time());
    }

    /**
     * Toggle the split direction of the focused window's parent fork.
     */
    toggleSplit() {
        if (!this._isTilingActive())
            return;

        // In master mode, Super+P cycles orientation instead.
        if (this._isMasterMode()) {
            this.cycleOrientation();
            return;
        }

        const focused = global.display.get_focus_window();
        if (!focused)
            return;

        const tree = this._findTreeContaining(focused);
        if (!tree)
            return;

        const leaf = tree.findLeaf(focused);
        if (!leaf || !leaf.parent)
            return;

        const fork = leaf.parent;
        fork.splitDirection = fork.splitDirection === SplitDirection.HORIZONTAL
            ? SplitDirection.VERTICAL
            : SplitDirection.HORIZONTAL;

        // Apply immediately for instant visual feedback (don't debounce)
        const ws = focused.get_workspace();
        if (ws)
            this._applyLayout(ws.index(), focused.get_monitor());
    }

    /**
     * Reset all split ratios on the active workspace to 0.5.
     * In master mode, resets stack ratios to even sizing and restores
     * the master/stack boundary to the current master-factor (not 0.5).
     */
    equalize() {
        if (!this._isTilingActive())
            return;

        const wsIndex = global.workspace_manager.get_active_workspace_index();
        const nMonitors = global.display.get_n_monitors();

        if (this._isMasterMode()) {
            const orientation = this._settings.get_string('master-orientation');
            const mfact = this._settings.get_double('master-factor');
            const masterIsChildA = orientation === 'left' || orientation === 'top';
            const newRatio = masterIsChildA ? mfact : 1 - mfact;

            for (let i = 0; i < nMonitors; i++) {
                const tree = this._getTree(wsIndex, i);
                if (tree.root && tree.root.type === 'fork')
                    tree.root.splitRatio = newRatio;
                MasterLayout.rebalanceStack(tree, orientation);
                this._applyLayout(wsIndex, i);
            }
            return;
        }

        for (let i = 0; i < nMonitors; i++) {
            const tree = this._getTree(wsIndex, i);
            this._resetRatios(tree.root);
            this._applyLayout(wsIndex, i);
        }
    }

    /**
     * Swap the focused window with the master window (master mode only).
     */
    swapWithMaster() {
        if (!this._isTilingActive())
            return;
        if (!this._isMasterMode())
            return;
        const focused = global.display.get_focus_window();
        if (!focused)
            return;
        const tree = this._findTreeContaining(focused);
        if (!tree)
            return;
        try {
            MasterLayout.swapWithMaster(
                tree, focused,
                this._settings.get_string('master-orientation'));
        } catch (e) {
            logError(e, 'HyperGnome: swapWithMaster');
            this._queueRelayout();
            return;
        }
        const ws = focused.get_workspace();
        if (ws)
            this._applyLayout(ws.index(), focused.get_monitor());
    }

    /**
     * Focus the master window (master mode only).
     */
    focusMaster() {
        if (!this._isTilingActive())
            return;
        if (!this._isMasterMode())
            return;
        const focused = global.display.get_focus_window();
        const tree = focused
            ? this._findTreeContaining(focused)
            : this._activeMonitorTree();
        if (!tree)
            return;
        const master = MasterLayout.getMaster(
            tree, this._settings.get_string('master-orientation'));
        if (master)
            master.activate(global.get_current_time());
    }

    /**
     * Cycle the master orientation: left → right → top → bottom → left.
     * Updates the GSettings key, which fires the change handler that
     * rebuilds all trees.
     */
    cycleOrientation() {
        if (!this._isMasterMode())
            return;
        const current = this._settings.get_string('master-orientation');
        this._settings.set_string('master-orientation',
            MasterLayout.nextOrientation(current));
    }

    /**
     * Resize the focused window in a direction by adjusting the
     * nearest compatible ancestor fork's splitRatio.
     * @param {string} direction - 'left'|'right'|'up'|'down'
     */
    resizeDirection(direction) {
        if (!this._isTilingActive())
            return;

        const focused = global.display.get_focus_window();
        if (!focused)
            return;

        const tree = this._findTreeContaining(focused);
        if (!tree)
            return;

        const result = tree.findResizableFork(focused, direction);
        if (!result)
            return;

        const step = this._settings.get_double('resize-step');
        const {fork, delta} = result;

        fork.splitRatio = Math.min(0.9, Math.max(0.1, fork.splitRatio + delta * step));

        const ws = focused.get_workspace();
        if (ws)
            this._applyLayout(ws.index(), focused.get_monitor());
    }

    /**
     * Move the focused window to the workspace at the given 0-based index.
     * Handles tree removal from source, insertion into destination, workspace
     * change, and activation of the target. Mirrors moveWindowToMonitor for
     * cross-workspace moves.
     *
     * @param {number} index - 0-based target workspace
     * @param {boolean} dynamic - whether dynamic-workspaces is enabled
     */
    moveActiveToWorkspace(index, dynamic) {
        if (!this._isTilingActive())
            return;
        if (index < 0)
            return;

        const focused = global.display.get_focus_window();
        if (!focused)
            return;

        const wsManager = global.workspace_manager;
        const sourceWs = focused.get_workspace();
        if (!sourceWs)
            return;
        const sourceWsIndex = sourceWs.index();
        if (sourceWsIndex === index)
            return;

        const monIndex = focused.get_monitor();
        const n = wsManager.get_n_workspaces();
        const time = global.get_current_time();

        // Ensure target workspace exists (dynamic mode auto-extends).
        if (index >= n) {
            if (!dynamic)
                return;
            let current = n;
            while (current <= index) {
                wsManager.append_new_workspace(false, time);
                current += 1;
            }
        }

        // Remove from source tree (layout-aware).
        this._removeFromAllTrees(focused);
        delete focused._hypergnomeTiledRect;
        delete focused._hypergnomePreTileRect;

        // Insert into destination tree if the window should still be tiled.
        if (!this._floatingWindows.has(focused)) {
            const floatList = this._settings.get_strv('float-list');
            if (shouldTile(focused, floatList)) {
                const targetWs = wsManager.get_workspace_by_index(index);
                if (targetWs) {
                    const destTree = this._getTree(index, monIndex);
                    const workArea = targetWs.get_work_area_for_monitor(monIndex);
                    const defaultRatio = this._settings.get_double('split-ratio');

                    let nodeRect = workArea;
                    const lastLeaf = destTree.findLastLeaf();
                    if (lastLeaf)
                        nodeRect = computeNodeRect(lastLeaf, workArea);

                    this._treeInsert(destTree, focused, null, defaultRatio, nodeRect);
                }
            }
        }

        // Move the window (guarded so _onWindowWorkspaceChanged doesn't redo
        // the tree work — mirrors moveWindowToMonitor's setMovingWindow).
        this._movingWindow = focused;
        focused.change_workspace_by_index(index, false);
        this._movingWindow = null;

        // Activate the target workspace.
        const targetWs = wsManager.get_workspace_by_index(index);
        if (targetWs)
            targetWs.activate(time);

        // Re-layout both workspaces.
        this._applyLayout(sourceWsIndex, monIndex);
        this._applyLayout(index, monIndex);
    }

    /**
     * Move the focused window to the previous or next workspace and follow.
     * Clamps at workspace boundaries (no wrap, no append). For dynamic-mode
     * creation behaviour use moveActiveToWorkspace instead.
     *
     * @param {number} direction - +1 (next) or -1 (prev)
     */
    moveActiveAndCycle(direction) {
        if (!this._isTilingActive())
            return;
        const wsManager = global.workspace_manager;
        const current = wsManager.get_active_workspace_index();
        const target = current + direction;
        if (target < 0)
            return;
        if (target >= wsManager.get_n_workspaces())
            return;
        // Cycle never creates workspaces, so pass dynamic=false.
        this.moveActiveToWorkspace(target, false);
    }

    // =========================================================================
    // Signal handlers
    // =========================================================================

    _onWindowCreated(metaWindow) {
        if (!this._isTilingActive())
            return;

        const floatList = this._settings.get_strv('float-list');
        if (!shouldTile(metaWindow, floatList))
            return;

        // Wait for first frame before moving (Wayland requirement)
        const actor = metaWindow.get_compositor_private();
        if (!actor)
            return;

        const actorSignalId = actor.connect('first-frame', () => {
            // Disconnect the first-frame signal immediately
            const pending = this._pendingWindows.get(metaWindow);
            if (pending)
                pending.actorSignalId = null;

            try { actor.disconnect(actorSignalId); } catch (_e) {}

            const idleSourceId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                this._pendingWindows.delete(metaWindow);
                try {
                    this._insertWindow(metaWindow);
                } catch (e) {
                    logError(e, 'HyperGnome: error inserting window');
                }
                return GLib.SOURCE_REMOVE;
            });

            if (this._pendingWindows.has(metaWindow))
                this._pendingWindows.get(metaWindow).idleSourceId = idleSourceId;
        });

        this._pendingWindows.set(metaWindow, {actorSignalId, idleSourceId: null, actor});
    }

    _onGrabBegin(_metaWindow, _grabOp) {
        this._grabActive = true;
    }

    _onGrabEnd(metaWindow, grabOp) {
        this._grabActive = false;

        if (!metaWindow)
            return;
        if (this._floatingWindows.has(metaWindow))
            return;

        const tree = this._findTreeContaining(metaWindow);
        if (!tree)
            return;

        if (isResizeGrab(grabOp)) {
            // Mouse resize: compute new splitRatio from post-drag geometry
            try {
                this._handleResizeGrab(metaWindow, tree);
            } catch (e) {
                logError(e, 'HyperGnome: resize grab');
                this._queueRelayout();
            }
        } else {
            // Move grab: snap back to tiled position
            this._queueRelayout();
        }
    }

    _onWorkspaceChanged() {
        if (!this._isTilingActive())
            return;

        // Adopt any not-yet-tracked windows on the now-active workspace
        // (windows that existed before tiling was enabled, or that weren't
        // enumerable when the initial scan ran) and lay it out.  This makes
        // adoption self-healing: a window orphaned at startup gets tiled the
        // moment its workspace becomes active.  _tileWorkspaceWindows is
        // idempotent and applies the layout per monitor, so it subsumes the
        // previous _relayoutActiveWorkspace() call.
        const wsManager = global.workspace_manager;
        const wsIndex = wsManager.get_active_workspace_index();
        const ws = wsManager.get_active_workspace();
        if (ws)
            this._tileWorkspaceWindows(wsIndex, ws);

        // No per-window slide-in: GNOME's WorkspaceAnimation already
        // handles the visual workspace transition.  Adding our own
        // vertical translate-and-fade on top creates a one-frame blank
        // between the cloned workspaces disappearing and the slide-in
        // becoming visible, which the user perceives as a flicker.
    }

    _onWindowEnteredMonitor(metaWindow, monIndex) {
        // Ignore during our own cross-monitor moves
        if (this._movingWindow === metaWindow)
            return;
        if (!this._isTilingActive())
            return;
        if (this._floatingWindows.has(metaWindow))
            return;

        const floatList = this._settings.get_strv('float-list');
        if (!shouldTile(metaWindow, floatList))
            return;

        // Check if the window is in a tree for a DIFFERENT monitor
        const entry = this._findTreeEntry(metaWindow);
        if (!entry || entry.monIndex === monIndex)
            return;

        // Window moved monitors — remove from old tree, insert into new
        const oldMon = entry.monIndex;
        this._removeFromAllTrees(metaWindow);
        const ws = metaWindow.get_workspace();
        if (!ws || !this._isValidMonitor(monIndex))
            return;

        const wsIndex = ws.index();
        const newTree = this._getTree(wsIndex, monIndex);
        const workArea = ws.get_work_area_for_monitor(monIndex);
        const defaultRatio = this._settings.get_double('split-ratio');
        let nodeRect = workArea;
        const lastLeaf = newTree.findLastLeaf();
        if (lastLeaf)
            nodeRect = computeNodeRect(lastLeaf, workArea);
        this._treeInsert(newTree, metaWindow, null, defaultRatio, nodeRect);
        this._applyLayout(wsIndex, oldMon);
        this._applyLayout(wsIndex, monIndex);
    }

    /**
     * A workspace was removed (dynamic workspaces collapse empty ones, which
     * renumbers every workspace after it).  Trees are keyed by the
     * Meta.Workspace object, so the survivors need no re-keying — only the
     * trees of workspaces that no longer exist are dropped.
     */
    _onWorkspaceRemoved() {
        const wsManager = global.workspace_manager;
        const live = new Set();
        const n = wsManager.get_n_workspaces();
        for (let i = 0; i < n; i++)
            live.add(wsManager.get_workspace_by_index(i));

        for (const [ws, byMon] of this._trees) {
            if (live.has(ws))
                continue;
            for (const tree of byMon.values())
                tree.destroy();
            this._trees.delete(ws);
        }

        if (this._isTilingActive())
            this._queueRelayout();
    }

    _onMonitorsChanged() {
        // Destroy all trees and re-tile from scratch
        for (const tree of this._allTrees())
            tree.destroy();
        this._trees.clear();

        if (this._isTilingActive())
            this._tileExistingWindows();
    }

    _onTilingEnabledChanged() {
        const enabled = this._settings.get_boolean('tiling-enabled');
        if (!enabled) {
            // Clean up tiledRect from all managed windows
            for (const tree of this._allTrees()) {
                for (const win of tree.getWindows()) {
                    delete win._hypergnomeTiledRect;
                    delete win._hypergnomePreTileRect;
                    clearWindowBlock(win);
                }
            }
            // Disconnect per-window signals, destroy trees
            for (const [win, _sigs] of this._windowSignals)
                this._disconnectWindowSignals(win);
            for (const tree of this._allTrees())
                tree.destroy();
            this._trees.clear();
            this._floatingWindows.clear();
        } else {
            this._tileExistingWindows();
        }
    }

    _onFloatListChanged() {
        const floatList = this._settings.get_strv('float-list');

        for (const tree of this._allTrees()) {
            const windows = tree.getWindows();
            for (const win of windows) {
                if (!shouldTile(win, floatList)) {
                    this._treeRemove(tree, win);
                    delete win._hypergnomeTiledRect;
                    delete win._hypergnomePreTileRect;
                    clearWindowBlock(win);
                    this._disconnectWindowSignals(win);
                }
            }
        }
        this._queueRelayout();
    }

    /**
     * Layout mode or master orientation changed → destroy all trees and
     * re-tile the active workspace. Non-active workspaces re-tile lazily
     * on the next switch (matches the _onMonitorsChanged behavior).
     */
    _onLayoutModeChanged() {
        if (!this._enabled)
            return;

        // Clean up window markers and disconnect signals before destroying trees
        for (const tree of this._allTrees()) {
            for (const win of tree.getWindows()) {
                delete win._hypergnomeTiledRect;
                delete win._hypergnomePreTileRect;
                clearWindowBlock(win);
            }
        }
        for (const [win, _sigs] of this._windowSignals)
            this._disconnectWindowSignals(win);
        for (const tree of this._allTrees())
            tree.destroy();
        this._trees.clear();

        if (this._isTilingActive())
            this._tileExistingWindows();
    }

    /**
     * Master area ratio slider changed → update the root fork ratio of
     * every live tree in master mode and queue a relayout.
     */
    _onMasterFactorChanged() {
        if (!this._isMasterMode())
            return;
        const mfact = this._settings.get_double('master-factor');
        const orientation = this._settings.get_string('master-orientation');
        const masterIsChildA = orientation === 'left' || orientation === 'top';
        const newRatio = masterIsChildA ? mfact : 1 - mfact;

        for (const tree of this._allTrees()) {
            if (tree.root && tree.root.type === 'fork')
                tree.root.splitRatio = newRatio;
        }
        this._queueRelayout();
    }

    // -- Per-window signal handlers --

    _onWindowUnmanaging(metaWindow) {
        this._disconnectWindowSignals(metaWindow);
        this._cleanupPending(metaWindow);
        this._floatingWindows.delete(metaWindow);
        delete metaWindow._hypergnomeTiledRect;
        delete metaWindow._hypergnomePreTileRect;
        clearWindowBlock(metaWindow);

        if (this._removeFromAllTrees(metaWindow) && this._isTilingActive())
            this._queueRelayout();
    }

    _onWindowWorkspaceChanged(metaWindow) {
        // Ignore during cross-monitor moves (we handle tree ops ourselves)
        if (this._movingWindow === metaWindow)
            return;

        // Remove from whichever tree currently contains it
        if (this._removeFromAllTrees(metaWindow))
            delete metaWindow._hypergnomeTiledRect;

        // Insert into new tree
        if (!this._isTilingActive())
            return;
        if (this._floatingWindows.has(metaWindow))
            return;

        const floatList = this._settings.get_strv('float-list');
        if (!shouldTile(metaWindow, floatList))
            return;

        const ws = metaWindow.get_workspace();
        if (!ws)
            return;

        const wsIndex = ws.index();
        const monIndex = metaWindow.get_monitor();
        if (!this._isValidMonitor(monIndex))
            return;
        const tree = this._getTree(wsIndex, monIndex);
        const workArea = ws.get_work_area_for_monitor(monIndex);
        const defaultRatio = this._settings.get_double('split-ratio');

        // Compute nodeRect from the last leaf for proper dwindle direction
        let nodeRect = workArea;
        const lastLeaf = tree.findLastLeaf();
        if (lastLeaf)
            nodeRect = computeNodeRect(lastLeaf, workArea);

        this._treeInsert(tree, metaWindow, null, defaultRatio, nodeRect);

        // Lay out the destination explicitly: the plain 'active' relayout
        // only covers it when the user follows the window there.
        this._queueRelayout({wsIndex, monIndex});
        this._queueRelayout();
    }

    _onWindowMinimizedChanged(metaWindow) {
        if (metaWindow.minimized) {
            const tree = this._findTreeContaining(metaWindow);
            if (tree) {
                this._treeRemove(tree, metaWindow);
                delete metaWindow._hypergnomeTiledRect;
                this._queueRelayout();
            }
        } else {
            // Restored from minimize — re-insert
            if (this._isTilingActive())
                this._insertWindow(metaWindow);
        }
    }

    /**
     * External size or position change on a tiled window.
     *
     * Chromium-based browsers (Chrome, Vivaldi, Zen) re-broadcast their
     * preferred frame size when their Wayland surface is remapped during
     * a workspace switch — without this handler the window drifts out of
     * its tile and only snaps back the next time the user visits its
     * workspace (#6).
     *
     * Re-entrancy defence:
     *   1. block flag — animateWindow / snapWindow / unmaximizeWindow
     *      tag the window for ~150ms before issuing their move, so the
     *      resulting echo is ignored.
     *   2. user grab — never relayout while the user is dragging or
     *      resizing the window with the mouse.
     *   3. 200ms debounce inside _queueRelayout — even if a fight-back
     *      slips through, _applyLayout's no-op guard (oldRect == target)
     *      terminates the loop on the second pass.
     */
    _onWindowGeometryChanged(metaWindow) {
        if (isWindowBlocked(metaWindow))
            return;
        if (!this._isTilingActive())
            return;
        if (this._floatingWindows.has(metaWindow))
            return;
        if (!this._findTreeContaining(metaWindow))
            return;
        if (metaWindow.minimized || metaWindow.is_fullscreen())
            return;

        // Skip while the user is drag-moving / resizing the window —
        // _onGrabEnd will queue the relayout once the grab ends.
        if (this._grabActive)
            return;

        const ws = metaWindow.get_workspace();
        if (!ws)
            return;

        this._queueRelayout({
            wsIndex: ws.index(),
            monIndex: metaWindow.get_monitor(),
        });
    }

    /**
     * Per-window notify::maximized-{horizontally,vertically} handler.
     *
     * Fires when an app self-maximizes (titlebar drag-to-top, double-click,
     * Super+Up, or internal app action — common with Chromium/Vivaldi).
     * Without this listener the window would sit maximized over its tile
     * until something else triggered a relayout.
     *
     * Re-entrancy defence is shared with _onWindowGeometryChanged: bail on
     * the block flag (set around our own unmaximize), route through the
     * 200ms leading-edge debounce, and skip when not currently constrained
     * (the un-maximize half of the toggle is already covered by
     * size-changed -> _onWindowGeometryChanged).
     */
    _onWindowMaximizedChanged(metaWindow) {
        if (isWindowBlocked(metaWindow))
            return;
        if (!this._isTilingActive())
            return;
        if (this._floatingWindows.has(metaWindow))
            return;
        if (!this._findTreeContaining(metaWindow))
            return;
        if (!isConstrained(metaWindow))
            return;
        if (metaWindow.minimized || metaWindow.is_fullscreen())
            return;

        const ws = metaWindow.get_workspace();
        if (!ws)
            return;

        this._queueRelayout({
            wsIndex: ws.index(),
            monIndex: metaWindow.get_monitor(),
        });
    }

    /**
     * Display notify::focus-window handler — safety net for any tiled
     * window that ended up constrained without us catching the signal
     * (e.g. Chromium re-maximize firing inside our 300ms block window).
     * Clicking back on the window re-tiles it.
     *
     * Cheap by design: only queues a relayout when the focused window is
     * (a) tracked in some tree and (b) currently constrained.  Otherwise
     * focus changes are a no-op.
     */
    _onFocusWindowChanged() {
        if (!this._isTilingActive())
            return;

        const focused = global.display.get_focus_window();
        if (!focused)
            return;
        if (this._floatingWindows.has(focused))
            return;
        if (!this._findTreeContaining(focused))
            return;
        if (focused.minimized || focused.is_fullscreen())
            return;
        if (!isConstrained(focused))
            return;

        const ws = focused.get_workspace();
        if (!ws)
            return;

        this._queueRelayout({
            wsIndex: ws.index(),
            monIndex: focused.get_monitor(),
        });
    }

    _onWindowFullscreenChanged(metaWindow) {
        // Keep the window in the tree across fullscreen transitions so its
        // tree position (and the surrounding layout) is preserved exactly.
        // _applyLayout already skips fullscreen windows, so other tiles stay
        // put while fullscreen is active.  On exit we queue a relayout to
        // snap the (now non-fullscreen) window back to its tiled rect.
        //
        // This fixes "fullscreening a YouTube video and exiting breaks
        // tiling": previously we removed and re-inserted the window, which
        // shuffled the tree topology and dropped the window at the default
        // insertion point on exit (#5).
        //
        // We use _queueRelayout (debounced 200ms) instead of _applyLayout
        // so we don't call move_resize_frame() while Mutter is still
        // processing the fullscreen state transition (PaperWM #73).
        if (!this._isTilingActive())
            return;
        if (!this._findTreeContaining(metaWindow))
            return;
        if (metaWindow.is_fullscreen())
            return;  // Entering fullscreen — nothing to do, it covers everything.
        this._queueRelayout();
    }

    // =========================================================================
    // Core tiling logic
    // =========================================================================

    /**
     * Insert a window into its workspace/monitor tree.
     * @param {Meta.Window} metaWindow
     */
    _insertWindow(metaWindow) {
        if (!this._enabled)
            return;

        const floatList = this._settings.get_strv('float-list');
        if (!shouldTile(metaWindow, floatList))
            return;
        if (this._floatingWindows.has(metaWindow))
            return;

        const ws = metaWindow.get_workspace();
        if (!ws)
            return;

        const wsIndex = ws.index();
        const monIndex = metaWindow.get_monitor();
        if (!this._isValidMonitor(monIndex))
            return;
        const tree = this._getTree(wsIndex, monIndex);

        if (tree.contains(metaWindow))
            return;

        // Save pre-tile geometry so toggleFloat can restore it later.
        // Only save on first tile — not when re-inserting from minimize/fullscreen.
        if (!metaWindow._hypergnomePreTileRect) {
            try {
                const frameRect = metaWindow.get_frame_rect();
                metaWindow._hypergnomePreTileRect = {
                    x: frameRect.x, y: frameRect.y,
                    width: frameRect.width, height: frameRect.height,
                };
            } catch (_e) {}
        }

        // Unmaximize if maximized — we manage tiling
        if (isMaximized(metaWindow)) {
            blockWindowSignals(metaWindow);
            unmaximizeWindow(metaWindow);
        }

        const workArea = ws.get_work_area_for_monitor(monIndex);
        const defaultRatio = this._settings.get_double('split-ratio');

        // Find the split target: focused window if it's in THIS tree, else null
        // (tree.insert falls back to the last leaf when target is null)
        const focusedWindow = global.display.get_focus_window();
        const splitTarget = (focusedWindow && tree.contains(focusedWindow))
            ? focusedWindow : null;

        // Compute the rect of the target leaf for aspect ratio split direction
        let nodeRect = workArea;
        const targetLeaf = splitTarget
            ? tree.findLeaf(splitTarget)
            : tree.findLastLeaf();
        if (targetLeaf)
            nodeRect = computeNodeRect(targetLeaf, workArea);

        this._treeInsert(tree, metaWindow, splitTarget, defaultRatio, nodeRect);
        this._connectWindowSignals(metaWindow);
        this._applyLayout(wsIndex, monIndex);
    }

    /**
     * Apply computed layout to all windows in a workspace/monitor tree.
     * @param {number} wsIndex
     * @param {number} monIndex
     */
    _applyLayout(wsIndex, monIndex) {
        // Recursion guard.  unmaximizeWindow() below synchronously fires
        // notify::maximized-* on the window — if any code path connects
        // that signal back to _applyLayout (or a relayout), we'd recurse
        // until the stack blows.  Apps that fight the compositor (Vivaldi
        // / Chromium re-maximize themselves) make this acutely dangerous.
        // PaperWM uses the same pattern (#73).
        if (this._inLayout)
            return;
        if (!this._isValidMonitor(monIndex))
            return;

        const tree = this._getTree(wsIndex, monIndex);
        this._pruneDeadWindows(tree);
        if (tree.isEmpty())
            return;

        const ws = global.workspace_manager.get_workspace_by_index(wsIndex);
        if (!ws)
            return;

        // Skip the clone-based animation when the workspace isn't visible:
        // animateWindow parents a Clutter.Clone into global.window_group, and
        // for a non-active workspace's windows that clone would briefly draw
        // on top of whatever the user is currently looking at.  A direct snap
        // is invisible to the user (their workspace is unchanged) and avoids
        // the visual glitch.
        const activeWsIndex =
            global.workspace_manager.get_active_workspace_index();
        const animate = wsIndex === activeWsIndex;

        this._inLayout = true;
        try {
            const workArea = ws.get_work_area_for_monitor(monIndex);
            const innerGap = this._settings.get_int('inner-gap');
            const outerGap = this._settings.get_int('outer-gap');
            const rects = computeLayout(tree.root, workArea, innerGap, outerGap);

            for (const [metaWindow, rect] of rects) {
                try {
                    if (metaWindow.minimized || metaWindow.is_fullscreen())
                        continue;

                    // Guard against zero/negative dimensions from gap math
                    const targetRect = {
                        x: Math.round(rect.x),
                        y: Math.round(rect.y),
                        width: Math.max(1, Math.round(rect.width)),
                        height: Math.max(1, Math.round(rect.height)),
                    };

                    // Clear any maximize/tile constraint (full, half, or quarter).
                    // GNOME's native tiling sets constraint flags that prevent
                    // move_resize_frame from working correctly.
                    if (isConstrained(metaWindow)) {
                        blockWindowSignals(metaWindow);
                        unmaximizeWindow(metaWindow);
                    }

                    // Store intended rect on the window. Apps with size
                    // constraints (e.g. terminals with character-grid
                    // increments) may not achieve the exact target size.
                    // We use the intended rect for all layout calculations
                    // so that constraint-induced gaps don't cascade.
                    metaWindow._hypergnomeTiledRect = targetRect;

                    if (animate) {
                        // animateWindow captures old rect, calls move_resize_frame,
                        // then animates the actor from old to new position.
                        animateWindow(metaWindow, targetRect,
                            this._settings.get_int('animation-duration'));
                    } else {
                        snapWindow(metaWindow, targetRect);
                    }
                } catch (_e) {
                    // Window may have been destroyed between layout calc and apply
                }
            }
        } finally {
            this._inLayout = false;
        }

        // Always schedule a deferred correction pass. This catches:
        // 1. Windows whose move_resize_frame was overridden by concurrent unmaximize
        // 2. Windows that didn't achieve target size due to size hint constraints
        //    (e.g. terminals snapping to character grid)
        // 3. Race conditions with window actor readiness
        this._scheduleDeferredLayout(wsIndex, monIndex);
    }

    /**
     * Schedule a one-shot deferred layout pass to catch windows whose
     * move_resize_frame was overridden by a concurrent unmaximize.
     */
    _scheduleDeferredLayout(wsIndex, monIndex) {
        const sourceId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._deferredLayoutSources.delete(sourceId);
            try {
                if (!this._enabled)
                    return GLib.SOURCE_REMOVE;

                if (!this._isValidMonitor(monIndex))
                    return GLib.SOURCE_REMOVE;

                const tree = this._getTree(wsIndex, monIndex);
                this._pruneDeadWindows(tree);
                if (tree.isEmpty())
                    return GLib.SOURCE_REMOVE;

                const ws = global.workspace_manager.get_workspace_by_index(wsIndex);
                if (!ws)
                    return GLib.SOURCE_REMOVE;

                const workArea = ws.get_work_area_for_monitor(monIndex);
                const innerGap = this._settings.get_int('inner-gap');
                const outerGap = this._settings.get_int('outer-gap');
                const rects = computeLayout(tree.root, workArea, innerGap, outerGap);

                for (const [metaWindow, rect] of rects) {
                    try {
                        if (metaWindow.minimized || metaWindow.is_fullscreen())
                            continue;
                        const targetRect = {
                            x: Math.round(rect.x),
                            y: Math.round(rect.y),
                            width: Math.max(1, Math.round(rect.width)),
                            height: Math.max(1, Math.round(rect.height)),
                        };
                        metaWindow._hypergnomeTiledRect = targetRect;
                        snapWindow(metaWindow, targetRect);
                    } catch (_e) {}
                }
            } catch (e) {
                logError(e, 'HyperGnome: deferred layout');
            }
            return GLib.SOURCE_REMOVE;
        });
        this._deferredLayoutSources.add(sourceId);
    }

    /**
     * After a mouse resize grab, compute new splitRatio from the
     * window's post-drag geometry and update the tree.
     *
     * Compares post-drag frame rect to the expected tiled rect to
     * determine which edges moved, then walks up the tree to find
     * the fork that controls each moved edge.
     */
    _handleResizeGrab(metaWindow, tree) {
        const leaf = tree.findLeaf(metaWindow);
        if (!leaf || !leaf.parent)
            return;

        const ws = metaWindow.get_workspace();
        if (!ws)
            return;

        const monIndex = metaWindow.get_monitor();
        const wsIndex = ws.index();
        const workArea = ws.get_work_area_for_monitor(monIndex);
        const innerGap = this._settings.get_int('inner-gap');
        const outerGap = this._settings.get_int('outer-gap');

        // Use the stored intended rect if available (more accurate for
        // constraint-warped windows), otherwise fall back to computation.
        const expectedRect = metaWindow._hypergnomeTiledRect
            ?? computeLayout(tree.root, workArea, innerGap, outerGap).get(metaWindow);
        if (!expectedRect)
            return;

        const newFrame = metaWindow.get_frame_rect();
        const THRESHOLD = 5;

        // Determine which edges moved significantly
        const dLeft   = newFrame.x - expectedRect.x;
        const dRight  = (newFrame.x + newFrame.width) - (expectedRect.x + expectedRect.width);
        const dTop    = newFrame.y - expectedRect.y;
        const dBottom = (newFrame.y + newFrame.height) - (expectedRect.y + expectedRect.height);

        let changed = false;

        // Horizontal edge change: find the nearest HORIZONTAL fork
        if (Math.abs(dLeft) > THRESHOLD || Math.abs(dRight) > THRESHOLD) {
            // Pick the edge that moved more
            const useLeft = Math.abs(dLeft) > Math.abs(dRight);
            this._applyEdgeResize(leaf, SplitDirection.HORIZONTAL, useLeft, workArea, innerGap);
            changed = true;
        }

        // Vertical edge change: find the nearest VERTICAL fork
        if (Math.abs(dTop) > THRESHOLD || Math.abs(dBottom) > THRESHOLD) {
            const useTop = Math.abs(dTop) > Math.abs(dBottom);
            this._applyEdgeResize(leaf, SplitDirection.VERTICAL, useTop, workArea, innerGap);
            changed = true;
        }

        if (changed)
            this._applyLayout(wsIndex, monIndex);
        else
            this._queueRelayout(); // No significant change — snap back
    }

    /**
     * Walk up from a leaf to find the fork controlling a specific edge,
     * then compute the new splitRatio from the post-drag window geometry.
     *
     * @param {import('./tree.js').Node} leaf
     * @param {string} splitDir - SplitDirection to match
     * @param {boolean} isStartEdge - true for left/top edge, false for right/bottom
     * @param {{x, y, width, height}} workArea
     * @param {number} innerGap
     */
    _applyEdgeResize(leaf, splitDir, isStartEdge, workArea, innerGap) {
        const halfGap = Math.round(innerGap / 2);
        const metaWindow = leaf.window;
        const newFrame = metaWindow.get_frame_rect();

        // Walk up to find the nearest fork with the matching split direction
        // where the moved edge corresponds to the boundary between childA and childB
        let current = leaf;
        while (current.parent !== null) {
            const fork = current.parent;
            const isChildA = fork.childA === current;

            if (fork.splitDirection === splitDir) {
                // The split boundary is the right/bottom edge of childA
                // (equivalently, the left/top edge of childB).
                // - If window is in childA and right/bottom edge moved → this fork
                // - If window is in childB and left/top edge moved → this fork
                if ((isChildA && !isStartEdge) || (!isChildA && isStartEdge)) {
                    const forkRect = computeNodeRect(fork, workArea);

                    let newRatio;
                    if (splitDir === SplitDirection.HORIZONTAL) {
                        if (isChildA) {
                            const splitX = newFrame.x + newFrame.width + halfGap;
                            newRatio = (splitX - forkRect.x) / forkRect.width;
                        } else {
                            const splitX = newFrame.x - halfGap;
                            newRatio = (splitX - forkRect.x) / forkRect.width;
                        }
                    } else {
                        if (isChildA) {
                            const splitY = newFrame.y + newFrame.height + halfGap;
                            newRatio = (splitY - forkRect.y) / forkRect.height;
                        } else {
                            const splitY = newFrame.y - halfGap;
                            newRatio = (splitY - forkRect.y) / forkRect.height;
                        }
                    }

                    fork.splitRatio = Math.min(0.9, Math.max(0.1, newRatio));
                    return;
                }
            }

            current = fork;
        }
    }

    /**
     * Tile all existing windows across EVERY workspace.
     *
     * Adoption of already-open windows happens only through this scan: the
     * window-created path (_onWindowCreated) cannot catch windows that
     * existed before its handler was connected, because they already fired
     * window-created / first-frame.  Scanning every workspace — not just the
     * active one — fixes windows parked on other workspaces being orphaned
     * until re-created.
     *
     * Idempotent: windows already in a tree, floating, or failing shouldTile
     * are skipped, so it is safe to call repeatedly (enable, monitor / layout
     * / float-list change, deferred startup retry).
     */
    _tileExistingWindows() {
        const wsManager = global.workspace_manager;
        const nWs = wsManager.get_n_workspaces();
        for (let wsIndex = 0; wsIndex < nWs; wsIndex++) {
            const ws = wsManager.get_workspace_by_index(wsIndex);
            if (ws)
                this._tileWorkspaceWindows(wsIndex, ws);
        }
    }

    /**
     * Adopt every untracked tileable window on one workspace into its
     * per-monitor tree, then lay the workspace out.
     *
     * When there is nothing new to adopt this collapses to a plain
     * relayout, so it is cheap and side-effect-free to call on every
     * workspace switch (the `tileable.length > 0` guard prevents a master-
     * mode shape rebuild from discarding the user's ratios).
     *
     * @param {number} wsIndex
     * @param {Meta.Workspace} ws
     */
    _tileWorkspaceWindows(wsIndex, ws) {
        const nMonitors = global.display.get_n_monitors();
        const floatList = this._settings.get_strv('float-list');

        for (let monIndex = 0; monIndex < nMonitors; monIndex++) {
            const windows = ws.list_windows().filter(w =>
                w.get_monitor() === monIndex && shouldTile(w, floatList)
            );

            const sorted = global.display.sort_windows_by_stacking(windows);
            const workArea = ws.get_work_area_for_monitor(monIndex);
            const tree = this._getTree(wsIndex, monIndex);

            const tileable = sorted.filter(w =>
                !this._floatingWindows.has(w) && !tree.contains(w));

            // Only mutate the tree when there is something new to adopt.
            // A bare relayout (e.g. on workspace switch with no new windows)
            // must NOT rebuild the master shape or it would reset ratios.
            if (tileable.length > 0) {
                if (this._isMasterMode()) {
                    // Master mode: unmaximize all, build canonical shape from
                    // (already-tracked + newly-tileable) windows in stacking order.
                    for (const metaWindow of tileable) {
                        if (isMaximized(metaWindow)) {
                            blockWindowSignals(metaWindow);
                            unmaximizeWindow(metaWindow);
                        }
                    }
                    // Use master order (not tree.getWindows() Map-insertion
                    // order) so an earlier swapWithMaster isn't silently
                    // reverted when we rebuild to adopt the new window.
                    const orientation =
                        this._settings.get_string('master-orientation');
                    const existing =
                        MasterLayout.getWindowsInOrder(tree, orientation);
                    const allOrdered = [...existing, ...tileable];
                    MasterLayout.rebuildShape(
                        tree, allOrdered, orientation,
                        this._settings.get_double('master-factor'));
                    for (const metaWindow of tileable)
                        this._connectWindowSignals(metaWindow);
                } else {
                    // Dwindle mode: per-window insertion with the previous
                    // leaf's node rect for proper split direction.
                    const defaultRatio = this._settings.get_double('split-ratio');
                    let lastInserted = null;
                    for (const metaWindow of tileable) {
                        if (isMaximized(metaWindow)) {
                            blockWindowSignals(metaWindow);
                            unmaximizeWindow(metaWindow);
                        }
                        let nodeRect = workArea;
                        if (lastInserted && tree.contains(lastInserted)) {
                            const targetLeaf = tree.findLeaf(lastInserted);
                            if (targetLeaf)
                                nodeRect = computeNodeRect(targetLeaf, workArea);
                        } else {
                            // First new window adopted into an already-
                            // populated tree: split the current last leaf so
                            // it dwindles off the existing layout instead of
                            // picking a split direction from the full work area.
                            const lastLeaf = tree.findLastLeaf();
                            if (lastLeaf)
                                nodeRect = computeNodeRect(lastLeaf, workArea);
                        }
                        tree.insert(metaWindow, lastInserted, defaultRatio, nodeRect);
                        this._connectWindowSignals(metaWindow);
                        lastInserted = metaWindow;
                    }
                }
            }

            this._applyLayout(wsIndex, monIndex);
        }
    }

    // =========================================================================
    // Debounce
    // =========================================================================

    /**
     * Queue a debounced relayout.
     *
     * Without arguments, the active workspace's monitors are relayouted
     * (legacy behaviour). With `{wsIndex, monIndex}`, that specific tree
     * is relayouted — used by the per-window geometry-changed handler so
     * that a window drifting on a non-active workspace can be snapped
     * back without waiting for the user to switch back.
     *
     * Leading-edge debounce: the timer fires DEBOUNCE_MS after the *first*
     * pending call.  This is deliberate — a Chromium browser that
     * re-broadcasts its preferred frame size every few ms must not be
     * able to starve the relayout by continually pushing the deadline
     * back.  Targets queued during the wait coalesce into the same
     * firing via a Set.
     *
     * @param {{wsIndex: number, monIndex: number}} [target]
     */
    _queueRelayout(target) {
        if (target)
            this._pendingRelayouts.add(`${target.wsIndex}:${target.monIndex}`);
        else
            this._pendingRelayouts.add('active');

        if (this._debounceSourceId !== null)
            return;

        this._debounceSourceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, DEBOUNCE_MS, () => {
            this._debounceSourceId = null;

            // disable() may have run while the timer was queued — bail
            // before touching this._settings (which is now null).
            if (!this._enabled) {
                this._pendingRelayouts.clear();
                return GLib.SOURCE_REMOVE;
            }

            const targets = new Set(this._pendingRelayouts);
            this._pendingRelayouts.clear();
            try {
                const activeWsIndex =
                    global.workspace_manager.get_active_workspace_index();
                const activeQueued = targets.has('active');
                if (activeQueued)
                    this._relayoutActiveWorkspace();
                for (const key of targets) {
                    if (key === 'active')
                        continue;
                    const [ws, mon] = key.split(':').map(Number);
                    // Skip targets already covered by _relayoutActiveWorkspace
                    // (avoids a duplicate _applyLayout + extra deferred snap).
                    if (activeQueued && ws === activeWsIndex)
                        continue;
                    this._applyLayout(ws, mon);
                }
            } catch (e) {
                logError(e, 'HyperGnome: error during relayout');
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _relayoutActiveWorkspace() {
        const wsIndex = global.workspace_manager.get_active_workspace_index();
        const nMonitors = global.display.get_n_monitors();
        for (let i = 0; i < nMonitors; i++)
            this._applyLayout(wsIndex, i);
    }

    // =========================================================================
    // Helpers
    // =========================================================================

    _isTilingActive() {
        return this._enabled && this._settings &&
               this._settings.get_boolean('tiling-enabled');
    }

    /**
     * @returns {boolean} true if the active layout mode is master/stack
     */
    _isMasterMode() {
        return this._settings &&
               this._settings.get_string('layout-mode') === 'master';
    }

    /**
     * Return the tree for the focused monitor on the active workspace,
     * or null. Used by focusMaster when no window has focus.
     */
    _activeMonitorTree() {
        const ws = global.workspace_manager.get_active_workspace();
        const monIndex = global.display.get_current_monitor();
        return this._trees.get(ws)?.get(monIndex) ?? null;
    }

    /**
     * Layout-aware insert. Dispatches to master or dwindle.
     * @param {Tree} tree
     * @param {Meta.Window} metaWindow
     * @param {Meta.Window|null} splitTarget  (dwindle only)
     * @param {number} defaultRatio           (dwindle only)
     * @param {object} nodeRect               (dwindle only)
     */
    _treeInsert(tree, metaWindow, splitTarget, defaultRatio, nodeRect) {
        if (this._isMasterMode()) {
            MasterLayout.insertMaster(
                tree, metaWindow,
                this._settings.get_string('master-orientation'),
                this._settings.get_double('master-factor'));
        } else {
            tree.insert(metaWindow, splitTarget, defaultRatio, nodeRect);
        }
    }

    /**
     * Layout-aware remove.
     * @param {Tree} tree
     * @param {Meta.Window} metaWindow
     */
    _treeRemove(tree, metaWindow) {
        if (this._isMasterMode()) {
            MasterLayout.removeMaster(
                tree, metaWindow,
                this._settings.get_string('master-orientation'));
        } else {
            tree.remove(metaWindow);
        }
    }

    /**
     * Build context object for cross-monitor utility functions.
     * @returns {object}
     */
    _monitorCtx() {
        return {
            findTreeContaining: (w) => this._findTreeContaining(w),
            getTree: (ws, mon) => this._getTree(ws, mon),
            applyLayout: (ws, mon) => this._applyLayout(ws, mon),
            setMovingWindow: (w) => { this._movingWindow = w; },
            settings: this._settings,
            treeInsert: (tree, w, splitTarget, ratio, rect) =>
                this._treeInsert(tree, w, splitTarget, ratio, rect),
            treeRemove: (tree, w) => this._treeRemove(tree, w),
        };
    }

    /**
     * Get or create tree for a workspace+monitor pair.
     *
     * Trees are stored per Meta.Workspace *object*, not per index: with
     * dynamic workspaces GNOME removes empty workspaces and renumbers the
     * rest, so an index-keyed tree silently ends up describing a different
     * workspace.  The index is only resolved here, at call time.
     *
     * @param {number} wsIndex
     * @param {number} monIndex
     * @returns {Tree}
     */
    _getTree(wsIndex, monIndex) {
        const ws = global.workspace_manager.get_workspace_by_index(wsIndex);
        if (!ws)
            return new Tree();  // stale index — detached, never stored

        let byMon = this._trees.get(ws);
        if (!byMon) {
            byMon = new Map();
            this._trees.set(ws, byMon);
        }
        let tree = byMon.get(monIndex);
        if (!tree) {
            tree = new Tree();
            byMon.set(monIndex, tree);
        }
        return tree;
    }

    /**
     * @returns {Tree[]} every live tree
     */
    _allTrees() {
        const trees = [];
        for (const byMon of this._trees.values())
            trees.push(...byMon.values());
        return trees;
    }

    /**
     * Find the tree containing a window, with its workspace and monitor.
     * @param {Meta.Window} metaWindow
     * @returns {{ws: Meta.Workspace, monIndex: number, tree: Tree}|null}
     */
    _findTreeEntry(metaWindow) {
        for (const [ws, byMon] of this._trees) {
            for (const [monIndex, tree] of byMon) {
                if (tree.contains(metaWindow))
                    return {ws, monIndex, tree};
            }
        }
        return null;
    }

    /**
     * Find which tree contains a given window.
     * @param {Meta.Window} metaWindow
     * @returns {Tree|null}
     */
    _findTreeContaining(metaWindow) {
        return this._findTreeEntry(metaWindow)?.tree ?? null;
    }

    /**
     * Remove a window from every tree that holds it.
     * @param {Meta.Window} metaWindow
     * @returns {boolean} true if it was in at least one tree
     */
    _removeFromAllTrees(metaWindow) {
        let removed = false;
        for (const tree of this._allTrees()) {
            if (tree.contains(metaWindow)) {
                this._treeRemove(tree, metaWindow);
                removed = true;
            }
        }
        return removed;
    }

    /**
     * Drop windows that Mutter has already unmanaged.  Calling
     * move_resize_frame() on one segfaults gnome-shell on Wayland (the
     * window's surface is gone), so this runs before every layout pass.
     * @param {Tree} tree
     */
    _pruneDeadWindows(tree) {
        for (const win of tree.getWindows()) {
            if (win.get_compositor_private())
                continue;
            this._treeRemove(tree, win);
            this._disconnectWindowSignals(win);
            this._floatingWindows.delete(win);
        }
    }

    /**
     * @param {number} monIndex
     * @returns {boolean} whether monIndex names a currently connected monitor
     */
    _isValidMonitor(monIndex) {
        return monIndex >= 0 && monIndex < global.display.get_n_monitors();
    }

    /**
     * Compute layout rects for the tree containing a given window.
     * @param {Meta.Window} metaWindow
     * @returns {Map|null}
     */
    _computeLayoutForWindow(metaWindow) {
        const tree = this._findTreeContaining(metaWindow);
        if (!tree)
            return null;

        const ws = metaWindow.get_workspace();
        if (!ws)
            return null;

        const monIndex = metaWindow.get_monitor();
        const workArea = ws.get_work_area_for_monitor(monIndex);
        const innerGap = this._settings.get_int('inner-gap');
        const outerGap = this._settings.get_int('outer-gap');

        return computeLayout(tree.root, workArea, innerGap, outerGap);
    }

    /**
     * Reset all split ratios in a subtree to 0.5.
     * @param {import('./tree.js').Node} node
     */
    _resetRatios(node) {
        if (!node || node.type !== NodeType.FORK)
            return;
        node.splitRatio = 0.5;
        this._resetRatios(node.childA);
        this._resetRatios(node.childB);
    }

    // =========================================================================
    // Per-window signal management
    // =========================================================================

    _connectWindowSignals(metaWindow) {
        // Don't double-connect
        if (this._windowSignals.has(metaWindow))
            return;

        const mgr = new SignalManager();
        const wrap = (label, fn) => () => {
            try { fn(); }
            catch (e) { logError(e, `HyperGnome: ${label}`); }
        };

        mgr.connect(metaWindow, 'unmanaging',
            wrap('unmanaging', () => this._onWindowUnmanaging(metaWindow)));
        mgr.connect(metaWindow, 'workspace-changed',
            wrap('workspace-changed', () => this._onWindowWorkspaceChanged(metaWindow)));
        mgr.connect(metaWindow, 'notify::minimized',
            wrap('minimized', () => this._onWindowMinimizedChanged(metaWindow)));
        mgr.connect(metaWindow, 'notify::fullscreen',
            wrap('fullscreen', () => this._onWindowFullscreenChanged(metaWindow)));

        // size-changed / position-changed catch external geometry drift —
        // typically Chromium-based browsers (Chrome, Vivaldi, Zen) that
        // re-broadcast their preferred frame size when their surface gets
        // remapped during a workspace switch (#6).  The handler debounces
        // through _queueRelayout (200ms) and skips its own echo via the
        // per-window block flag set inside animateWindow / snapWindow /
        // unmaximizeWindow callsites.
        mgr.connect(metaWindow, 'size-changed',
            wrap('size-changed', () => this._onWindowGeometryChanged(metaWindow)));
        mgr.connect(metaWindow, 'position-changed',
            wrap('position-changed', () => this._onWindowGeometryChanged(metaWindow)));

        // notify::maximized-* catches self-maximize from apps that don't
        // route through user-driven move/resize (titlebar double-click,
        // Super+Up, drag-to-top, or internal browser actions — Vivaldi /
        // Chromium are the common offenders).  Re-entrancy with our own
        // unmaximize() is prevented by:
        //   1. _inLayout recursion guard inside _applyLayout
        //   2. blockWindowSignals() (300ms) set immediately before our
        //      unmaximize call — the handler bails via isWindowBlocked
        //   3. The handler routes through _queueRelayout (200ms leading-
        //      edge debounce), NEVER calls _applyLayout synchronously.
        // This is the PaperWM #73 / Pop Shell Tags.Blocked pattern.
        mgr.connect(metaWindow, 'notify::maximized-horizontally',
            wrap('maximized-h', () => this._onWindowMaximizedChanged(metaWindow)));
        mgr.connect(metaWindow, 'notify::maximized-vertically',
            wrap('maximized-v', () => this._onWindowMaximizedChanged(metaWindow)));

        this._windowSignals.set(metaWindow, mgr);
    }

    _disconnectWindowSignals(metaWindow) {
        const mgr = this._windowSignals.get(metaWindow);
        if (!mgr)
            return;
        mgr.destroy();
        this._windowSignals.delete(metaWindow);
    }

    _cleanupPending(metaWindow) {
        const pending = this._pendingWindows.get(metaWindow);
        if (!pending)
            return;
        if (pending.actorSignalId !== null) {
            try { pending.actor.disconnect(pending.actorSignalId); } catch (_e) {}
        }
        if (pending.idleSourceId !== null)
            GLib.source_remove(pending.idleSourceId);
        this._pendingWindows.delete(metaWindow);
    }

}
