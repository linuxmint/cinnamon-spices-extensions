"use strict";
// lifecycle.ts - Small zero-policy cleanup primitives for Cinnamon/GObject
// resources.  They centralize the defensive try/catch needed when native
// actors/signals are already finalized during extension disable or shell
// teardown.  No timers, polling or background work are introduced here.
const Mainloop = imports.mainloop;
var removeSource = function removeSource(id) {
    if (!id)
        return;
    try {
        Mainloop.source_remove(id);
    }
    catch (_error) { }
};
var removeLater = function removeLater(id) {
    if (!id)
        return;
    try {
        imports.gi.Meta.later_remove(id);
    }
    catch (_error) { }
};
var disconnect = function disconnect(emitter, id) {
    if (!emitter || !id)
        return;
    try {
        emitter.disconnect(id);
    }
    catch (_error) { }
};
var destroy = function destroy(target) {
    if (!target || typeof target.destroy !== 'function')
        return;
    try {
        target.destroy();
    }
    catch (_error) { }
};
var removeTransitions = function removeTransitions(actor) {
    if (!actor || typeof actor.remove_all_transitions !== 'function')
        return;
    try {
        actor.remove_all_transitions();
    }
    catch (_error) { }
};
// A dialog can outlive its window. On Wayland it keeps pointing to the closed
// one, and Muffin 6.8 crashes when it answers showing_on_its_workspace() for
// such a dialog: it follows the parents to a surface that is gone. A closed
// window has no compositor actor; it can have a workspace, which Muffin gives
// back to it when the dialog is activated.
var showsOnWorkspace = function showsOnWorkspace(window) {
    for (let parent = window.get_transient_for?.(); parent; parent = parent.get_transient_for())
        if (!parent.get_compositor_private())
            return !window.minimized;
    return window.showing_on_its_workspace();
};
