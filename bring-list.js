/* bring-list.js: the shared "what people are bringing" list.
 * No dependencies, no build step. Docs: BRING-LIST.md
 *
 *   <div id="bring"></div>
 *   <script src="bring-list.js"></script>
 *   <script>BringList.mount(document.getElementById('bring'));</script>
 *
 * Renders unstyled, semantic HTML. Class names (all stable):
 *
 *   .bring                      the container you pass in (also gets data-bring-state =
 *                               "loading" | "ready" | "offline", and .is-loading / .is-offline)
 *   ul.bring-rows               the list
 *   li.bring-row                one row; data-id. State classes: .is-needed (no name yet),
 *                               .is-pending (being saved), .is-editing, .is-removed (undo strip)
 *     span.bring-item           what is being brought
 *     span.bring-name           who brings it; with .bring-name--needed it shows "still needed"
 *     span.bring-actions        wraps the row's buttons
 *       button.bring-edit       (also .bring-edit--claim on "still needed" rows)
 *       button.bring-delete
 *     form.bring-edit-form      replaces the spans while editing
 *       label.bring-field.bring-field--item  > span.bring-label + input.bring-input.bring-input--item
 *       label.bring-field.bring-field--name  > span.bring-label + input.bring-input.bring-input--name
 *       button.bring-save, button.bring-cancel, button.bring-remove (same as the row's delete)
 *     span.bring-removed-note + button.bring-undo   (inside li.is-removed)
 *   p.bring-empty               shown when the list is empty
 *   p.bring-offline             "can't reach the list right now" (hidden attribute when fine)
 *   p.bring-error               short error after a failed save (role=alert, hidden when none)
 *   form.bring-add              the add form: same label/input classes as the edit form,
 *     button.bring-add-button
 *   p.bring-announce            screen-reader-only live region (visually hidden inline)
 *
 * Things are hidden with the `hidden` attribute, so don't set `display` on
 * .bring-empty / .bring-offline / .bring-error without also handling [hidden].
 */
(function (root) {
  'use strict';

  // Every visible string lives here. Override any of them with
  // BringList.mount(el, { strings: { add: 'put it on the list' } }).
  var STRINGS = {
    listLabel: 'what people are bringing',
    empty: 'nothing on the list yet',
    needed: 'still needed',
    itemLabel: 'what are you bringing?',
    itemPlaceholder: 'what are you bringing?',
    nameLabel: 'your name',
    namePlaceholder: 'your name',
    add: 'add',
    edit: 'edit',
    claim: "i'll bring it",
    remove: 'remove',
    save: 'save',
    cancel: 'cancel',
    undo: 'undo',
    removed: 'removed {item}',
    editItemLabel: 'what',
    editNameLabel: 'who',
    editAria: 'edit {item}',
    claimAria: "i'll bring {item}",
    removeAria: 'remove {item}',
    offline: "can't reach the list right now",
    errorGeneric: "that didn't save. try again?",
    errorEmpty: "say what you're bringing first",
    errorFull: 'the list is full!',
    errorRate: 'slow down a little, then try again in a minute',
    errorGone: 'someone just removed that one',
    announceAdded: 'added {item}',
    announceSaved: 'saved {item}',
    announceRestored: 'put {item} back',
    announceUpdated: 'the list was updated'
  };

  var LIMITS = { item: 80, name: 40 };

  function fill(template, item) {
    return String(template).replace('{item}', function () { return item; });
  }

  function mount(container, options) {
    if (!container) throw new Error('BringList.mount needs a container element');
    options = options || {};
    var S = {};
    var k;
    for (k in STRINGS) S[k] = STRINGS[k];
    for (k in options.strings || {}) S[k] = options.strings[k];
    var endpoint = options.endpoint || '/api/bring';
    var pollMs = options.pollMs || 15000;
    var undoMs = options.undoMs || 6000;
    var idleMs = options.idleMs || 10 * 60 * 1000; // stop polling after this long without any interaction
    var timeoutMs = options.timeoutMs || 8000;
    var doc = container.ownerDocument;
    var win = doc.defaultView;
    var cacheKey = 'bring-list:' + endpoint;

    // ---- state
    var entries = []; // { id, item, name, mode: 'view' | 'edit' | 'removed', pending }
    var lis = new Map(); // id -> <li>
    var lastV = -1; // newest list version seen from the server
    var latest = null; // newest rows from the server, not yet shown (waiting for writes to settle)
    var pending = 0; // writes in flight
    var needRefresh = false;
    var loaded = false;
    var offline = false;
    var fetching = false;
    var destroyed = false;
    var inView = true;
    var lastFetch = 0;
    var lastActive = Date.now();
    var pollTimer = null;
    var errorTimer = null;
    var tmpCount = 0;

    // ---- skeleton
    function el(tag, className, text) {
      var node = doc.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
    }
    function gap() { return doc.createTextNode(' '); } // keeps things readable before any CSS is added
    function field(kind, labelText, placeholder, value) {
      var label = el('label', 'bring-field bring-field--' + kind);
      label.appendChild(el('span', 'bring-label', labelText));
      label.appendChild(gap());
      var input = el('input', 'bring-input bring-input--' + kind);
      input.type = 'text';
      input.name = 'bring-' + kind;
      input.maxLength = LIMITS[kind];
      input.autocomplete = 'off';
      input.setAttribute('autocapitalize', 'off');
      input.setAttribute('enterkeyhint', 'done');
      if (placeholder) input.placeholder = placeholder;
      if (value) input.value = value;
      label.appendChild(input);
      return { label: label, input: input };
    }

    var ul = el('ul', 'bring-rows');
    ul.setAttribute('aria-label', S.listLabel);
    var emptyNote = el('p', 'bring-empty', S.empty);
    emptyNote.hidden = true;
    var offlineNote = el('p', 'bring-offline', S.offline);
    offlineNote.setAttribute('role', 'status');
    offlineNote.hidden = true;
    var errorNote = el('p', 'bring-error');
    errorNote.setAttribute('role', 'alert');
    errorNote.hidden = true;
    var addForm = el('form', 'bring-add');
    addForm.noValidate = true;
    var addItem = field('item', S.itemLabel, S.itemPlaceholder);
    var addName = field('name', S.nameLabel, S.namePlaceholder);
    var addButton = el('button', 'bring-add-button', S.add);
    addButton.type = 'submit';
    [addItem.label, gap(), addName.label, gap(), addButton].forEach(function (n) { addForm.appendChild(n); });
    var announcer = el('p', 'bring-announce');
    announcer.setAttribute('aria-live', 'polite');
    announcer.style.cssText = 'position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);clip-path:inset(50%);white-space:nowrap;border:0';
    var nodes = [ul, emptyNote, offlineNote, errorNote, addForm, announcer];
    container.classList.add('bring');
    nodes.forEach(function (n) { container.appendChild(n); });

    // ---- small helpers
    function announce(text) { announcer.textContent = ''; announcer.textContent = text; }
    function showError(text) {
      errorNote.textContent = text;
      errorNote.hidden = false;
      clearTimeout(errorTimer);
      errorTimer = setTimeout(clearError, 6000);
    }
    function clearError() { clearTimeout(errorTimer); errorNote.textContent = ''; errorNote.hidden = true; }
    function errorFor(res) {
      var code = res.data && res.data.code;
      if (code === 'full') return S.errorFull;
      if (code === 'rate') return S.errorRate;
      if (code === 'gone') return S.errorGone;
      return S.errorGeneric;
    }
    function clean(value) { return String(value).replace(/\s+/g, ' ').trim(); }
    function indexOfId(list, id) {
      for (var i = 0; i < list.length; i++) if (list[i].id === id) return i;
      return -1;
    }
    function setState() {
      var state = offline ? 'offline' : loaded ? 'ready' : 'loading';
      container.setAttribute('data-bring-state', state);
      container.classList.toggle('is-offline', offline);
      container.classList.toggle('is-loading', state === 'loading');
      offlineNote.hidden = !offline;
    }
    function setOffline(value) {
      if (offline === value) return;
      offline = value;
      render();
    }
    function saveCache(rows) {
      try { win.localStorage.setItem(cacheKey, JSON.stringify(rows)); } catch (e) { /* private mode etc. */ }
    }
    function loadCache() {
      try {
        var rows = JSON.parse(win.localStorage.getItem(cacheKey));
        if (!Array.isArray(rows)) return null;
        return rows.filter(function (r) { return r && typeof r.id === 'string' && typeof r.item === 'string'; });
      } catch (e) { return null; }
    }

    // ---- talking to the server (never throws)
    function request(method, body) {
      var controller = typeof AbortController === 'function' ? new AbortController() : null;
      var timer = setTimeout(function () { if (controller) controller.abort(); }, timeoutMs);
      var init = { method: method, cache: 'no-store', credentials: 'same-origin', headers: {} };
      if (controller) init.signal = controller.signal;
      if (body) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
      return win.fetch(endpoint, init).then(function (res) {
        return res.json().then(function (data) {
          var good = data && typeof data === 'object';
          return { ok: res.ok && good && Array.isArray(data.rows), status: res.status, data: good ? data : null, down: !good || res.status >= 500 };
        });
      }).catch(function () {
        return { ok: false, status: 0, data: null, down: true };
      }).then(function (out) { clearTimeout(timer); return out; });
    }

    // Take a fresh list from the server. Older answers that arrive late are ignored.
    function onServer(data, fromPoll) {
      if (!data || !Array.isArray(data.rows) || typeof data.v !== 'number') return;
      if (data.v < lastV) return;
      lastV = data.v;
      latest = { rows: data.rows, fromPoll: !!fromPoll };
      if (pending === 0) applyLatest();
    }

    function applyLatest() {
      var fresh = latest;
      latest = null;
      var before = JSON.stringify(entries.filter(function (e) { return e.mode !== 'removed'; }).map(function (e) { return [e.id, e.item, e.name]; }));
      var next = fresh.rows.map(function (r) {
        var old = entries[indexOfId(entries, r.id)];
        return { id: r.id, item: r.item, name: r.name || '', mode: old && old.mode === 'edit' ? 'edit' : 'view', pending: false };
      });
      // keep "removed, undo?" strips where they were
      entries.forEach(function (e, i) {
        if (e.mode !== 'removed') return;
        var at = i === 0 ? 0 : indexOfId(next, entries[i - 1].id) + 1;
        if (i > 0 && at === 0) at = Math.min(i, next.length);
        next.splice(at, 0, e);
      });
      var lostEdit = entries.some(function (e) { return e.mode === 'edit' && indexOfId(next, e.id) < 0; });
      entries = next;
      loaded = true;
      saveCache(fresh.rows);
      render();
      if (lostEdit) showError(S.errorGone);
      var after = JSON.stringify(entries.filter(function (e) { return e.mode !== 'removed'; }).map(function (e) { return [e.id, e.item, e.name]; }));
      if (fresh.fromPoll && before !== after && lastFetch) announce(S.announceUpdated);
    }

    // One write. `rollback` undoes the optimistic change if the server says no.
    function write(method, body, done, rollback) {
      pending++;
      clearError();
      request(method, body).then(function (res) {
        if (destroyed) return;
        pending--;
        var fine = res.ok || (method === 'DELETE' && res.status === 404);
        if (fine) {
          if (done) done(res.data);
        } else {
          rollback(res);
          if (res.down) { offline = true; } else { showError(errorFor(res)); }
          needRefresh = true;
        }
        if (res.data && Array.isArray(res.data.rows)) { if (offline && !res.down) offline = false; onServer(res.data); }
        if (pending === 0) {
          if (latest) applyLatest(); else render();
          if (needRefresh) { needRefresh = false; if (!offline) refresh(); }
        }
        schedule();
      });
    }

    // ---- rendering (keyed; rows being edited are never rebuilt)
    function render() {
      setState();
      var seen = {};
      entries.forEach(function (entry, i) {
        var li = lis.get(entry.id);
        if (!li) { li = el('li', 'bring-row'); lis.set(entry.id, li); }
        seen[entry.id] = true;
        paint(li, entry);
        if (ul.children[i] !== li) ul.insertBefore(li, ul.children[i] || null);
      });
      lis.forEach(function (li, id) {
        if (!seen[id]) { if (li.parentNode) li.parentNode.removeChild(li); lis.delete(id); }
      });
      var visible = entries.some(function (e) { return e.mode !== 'removed'; });
      emptyNote.hidden = visible || !loaded || entries.length > 0;
      addButton.disabled = offline;
    }

    function paint(li, entry) {
      var needed = !entry.name;
      li.setAttribute('data-id', entry.id);
      li.classList.toggle('is-needed', needed && entry.mode !== 'removed');
      li.classList.toggle('is-pending', !!entry.pending);
      li.classList.toggle('is-editing', entry.mode === 'edit');
      li.classList.toggle('is-removed', entry.mode === 'removed');

      if (li._mode !== entry.mode) {
        while (li.firstChild) li.removeChild(li.firstChild);
        li._mode = entry.mode;
        li._parts = entry.mode === 'edit' ? buildEdit(li, entry) : entry.mode === 'removed' ? buildRemoved(li, entry) : buildView(li, entry);
      }
      var p = li._parts;
      if (entry.mode === 'view') {
        p.item.textContent = entry.item;
        p.name.textContent = needed ? S.needed : entry.name;
        p.name.classList.toggle('bring-name--needed', needed);
        p.edit.textContent = needed ? S.claim : S.edit;
        p.edit.classList.toggle('bring-edit--claim', needed);
        p.edit.setAttribute('aria-label', fill(needed ? S.claimAria : S.editAria, entry.item));
        p.del.setAttribute('aria-label', fill(S.removeAria, entry.item));
        [p.edit, p.del].forEach(function (b) {
          b.disabled = offline;
          if (entry.pending) b.setAttribute('aria-disabled', 'true'); else b.removeAttribute('aria-disabled');
        });
      } else if (entry.mode === 'edit') {
        p.save.disabled = offline; // inputs stay usable so nothing typed is lost
        p.remove.disabled = offline;
      } else {
        p.undo.disabled = offline;
      }
    }

    function buildView(li, entry) {
      var item = el('span', 'bring-item');
      var name = el('span', 'bring-name');
      var actions = el('span', 'bring-actions');
      var edit = el('button', 'bring-edit');
      edit.type = 'button';
      var del = el('button', 'bring-delete', S.remove);
      del.type = 'button';
      edit.addEventListener('click', function () { var e = current(li); if (e && !e.pending) startEdit(e); });
      del.addEventListener('click', function () { var e = current(li); if (e && !e.pending) removeRow(e); });
      [edit, gap(), del].forEach(function (n) { actions.appendChild(n); });
      [item, gap(), name, gap(), actions].forEach(function (n) { li.appendChild(n); });
      return { item: item, name: name, edit: edit, del: del };
    }

    function buildEdit(li, entry) {
      var form = el('form', 'bring-edit-form');
      form.noValidate = true;
      var item = field('item', S.editItemLabel, S.itemPlaceholder, entry.item);
      var name = field('name', S.editNameLabel, S.namePlaceholder, entry.name);
      var actions = el('span', 'bring-actions');
      var save = el('button', 'bring-save', S.save);
      save.type = 'submit';
      var cancel = el('button', 'bring-cancel', S.cancel);
      cancel.type = 'button';
      var remove = el('button', 'bring-remove', S.remove);
      remove.type = 'button';
      remove.setAttribute('aria-label', fill(S.removeAria, entry.item));
      remove.addEventListener('click', function () { var e = current(li); if (e && !e.pending) removeRow(e); });
      [save, gap(), cancel, gap(), remove].forEach(function (n) { actions.appendChild(n); });
      [item.label, gap(), name.label, gap(), actions].forEach(function (n) { form.appendChild(n); });
      li.appendChild(form);
      var start = { item: entry.item, name: entry.name };
      form.addEventListener('submit', function (ev) {
        ev.preventDefault();
        var e = current(li);
        if (e) saveEdit(e, start, item.input, name.input);
      });
      cancel.addEventListener('click', function () { var e = current(li); if (e) stopEdit(e); });
      form.addEventListener('keydown', function (ev) {
        if (ev.key === 'Escape' || ev.key === 'Esc') {
          ev.preventDefault();
          ev.stopPropagation();
          var e = current(li);
          if (e) stopEdit(e);
        }
      });
      return { itemInput: item.input, nameInput: name.input, save: save, remove: remove };
    }

    function buildRemoved(li, entry) {
      var note = el('span', 'bring-removed-note', fill(S.removed, entry.row.item));
      var undo = el('button', 'bring-undo', S.undo);
      undo.type = 'button';
      undo.addEventListener('click', function () { undoRemove(entry); });
      [note, gap(), undo].forEach(function (n) { li.appendChild(n); });
      return { undo: undo };
    }

    function current(li) { return entries[indexOfId(entries, li.getAttribute('data-id'))]; }
    function focusRow(id, which) {
      var li = lis.get(id);
      var target = li && li._parts && li._parts[which];
      if (target && target.focus) target.focus();
      return !!target;
    }

    // ---- actions
    function startEdit(entry) {
      if (offline) return;
      entry.mode = 'edit';
      render();
      var li = lis.get(entry.id);
      var input = entry.name ? li._parts.itemInput : li._parts.nameInput; // "still needed": go straight to the name
      input.focus();
      if (input.select) input.select();
    }

    function stopEdit(entry) {
      entry.mode = 'view';
      render();
      focusRow(entry.id, 'edit');
    }

    function saveEdit(entry, start, itemInput, nameInput) {
      if (offline) return;
      var item = clean(itemInput.value);
      var name = clean(nameInput.value);
      if (!item) { showError(S.errorEmpty); itemInput.focus(); return; }
      // only send what this person changed, so someone else's edit to the other field survives
      var body = { id: entry.id };
      if (item !== start.item) body.item = item;
      if (name !== start.name) body.name = name;
      if (!('item' in body) && !('name' in body)) { stopEdit(entry); return; }
      var previous = { item: entry.item, name: entry.name };
      if ('item' in body) entry.item = item;
      if ('name' in body) entry.name = name;
      stopEdit(entry);
      write('PATCH', body, function () { announce(fill(S.announceSaved, item)); }, function () {
        var e = entries[indexOfId(entries, entry.id)];
        if (e) { e.item = previous.item; e.name = previous.name; }
      });
    }

    function addRow(item, name, position, onDone, onFail) {
      var entry = { id: 'tmp:' + (++tmpCount), item: item, name: name, mode: 'view', pending: true };
      var body = { item: item, name: name };
      if (typeof position === 'number') {
        // position counts real rows only, so skip over any "removed" strips
        var at = 0, real = 0;
        while (at < entries.length && real < position) { if (entries[at].mode !== 'removed') real++; at++; }
        entries.splice(at, 0, entry);
        body.position = position;
      } else {
        entries.push(entry);
      }
      render();
      write('POST', body, function (data) {
        // swap the temporary id for the real one, keeping the same <li> (and focus)
        var li = lis.get(entry.id);
        if (data && typeof data.id === 'string' && li) {
          lis.delete(entry.id);
          entry.id = data.id;
          lis.set(entry.id, li);
          li.setAttribute('data-id', entry.id);
        }
        entry.pending = false;
        if (onDone) onDone();
      }, function (res) {
        var i = entries.indexOf(entry);
        if (i >= 0) entries.splice(i, 1);
        if (onFail) onFail(res);
      });
      return entry;
    }

    addForm.addEventListener('submit', function (ev) {
      ev.preventDefault();
      if (offline) return;
      var item = clean(addItem.input.value);
      var name = clean(addName.input.value);
      if (!item) { showError(S.errorEmpty); addItem.input.focus(); return; }
      addItem.input.value = '';
      addName.input.value = '';
      addItem.input.focus();
      addRow(item, name, null, function () { announce(fill(S.announceAdded, item)); }, function () {
        // give the text back unless they've already started typing something else
        if (!addItem.input.value && !addName.input.value) { addItem.input.value = item; addName.input.value = name; }
      });
    });

    function removeRow(entry) {
      if (offline) return;
      var index = entries.indexOf(entry);
      var tomb = { id: 'removed:' + entry.id, mode: 'removed', row: { id: entry.id, item: entry.item, name: entry.name }, timer: null };
      entries.splice(index, 1, tomb);
      render();
      focusRow(tomb.id, 'undo');
      announce(fill(S.removed, entry.item));
      tomb.timer = setTimeout(function () { dropTomb(tomb, true); }, undoMs);
      write('DELETE', { id: entry.id }, null, function () {
        // put the row back
        clearTimeout(tomb.timer);
        var i = entries.indexOf(tomb);
        var back = { id: tomb.row.id, item: tomb.row.item, name: tomb.row.name, mode: 'view', pending: false };
        if (i >= 0) entries.splice(i, 1, back); else entries.push(back);
      });
    }

    function dropTomb(tomb, moveFocus) {
      clearTimeout(tomb.timer);
      var i = entries.indexOf(tomb);
      if (i < 0) return;
      var li = lis.get(tomb.id);
      var hadFocus = li && li.contains(doc.activeElement);
      entries.splice(i, 1);
      render();
      if (moveFocus && hadFocus) {
        var next = entries[i] || entries[i - 1];
        if (!(next && next.mode === 'view' && focusRow(next.id, 'edit'))) addItem.input.focus();
      }
    }

    function undoRemove(tomb) {
      if (offline) return;
      var i = entries.indexOf(tomb);
      if (i < 0) return;
      var position = entries.slice(0, i).filter(function (e) { return e.mode !== 'removed'; }).length;
      dropTomb(tomb, false);
      var entry = addRow(tomb.row.item, tomb.row.name, position, function () {
        announce(fill(S.announceRestored, tomb.row.item));
      });
      focusRow(entry.id, 'edit');
    }

    // ---- refreshing
    function visible() { return doc.visibilityState !== 'hidden' && inView; }
    function shouldPoll() {
      return !destroyed && visible() && pending === 0 && (offline || Date.now() - lastActive < idleMs);
    }
    function schedule() {
      clearTimeout(pollTimer);
      if (destroyed) return;
      pollTimer = setTimeout(function () { if (shouldPoll()) refresh(); else schedule(); }, offline ? Math.min(5000, pollMs) : pollMs);
    }
    function refresh() {
      if (destroyed || fetching) return Promise.resolve();
      fetching = true;
      return request('GET').then(function (res) {
        fetching = false;
        if (destroyed) return;
        if (res.ok) {
          offline = false;
          loaded = true;
          onServer(res.data, true);
          render();
        } else if (pending === 0) {
          loaded = loaded || entries.length > 0;
          setOffline(true);
        }
        lastFetch = Date.now();
        schedule();
      });
    }
    function nudge() {
      lastActive = Date.now();
      if (shouldPoll() && !fetching && Date.now() - lastFetch >= pollMs) refresh();
    }

    var events = ['pointerdown', 'keydown', 'touchstart', 'scroll'];
    events.forEach(function (name) { doc.addEventListener(name, nudge, { passive: true, capture: true }); });
    doc.addEventListener('visibilitychange', nudge);
    win.addEventListener('online', nudge);
    win.addEventListener('pageshow', nudge);
    var observer = null;
    if (typeof win.IntersectionObserver === 'function') {
      observer = new win.IntersectionObserver(function (list) {
        inView = list[list.length - 1].isIntersecting;
        if (inView) nudge();
      }, { rootMargin: '200px' });
      observer.observe(container);
    }

    // ---- go: show the last list this browser saw, then ask the server
    var cached = loadCache();
    if (cached && cached.length) {
      entries = cached.map(function (r) { return { id: r.id, item: r.item, name: r.name || '', mode: 'view', pending: false }; });
    }
    render();
    refresh();

    return {
      refresh: refresh,
      destroy: function () {
        destroyed = true;
        clearTimeout(pollTimer);
        clearTimeout(errorTimer);
        entries.forEach(function (e) { if (e.timer) clearTimeout(e.timer); });
        events.forEach(function (name) { doc.removeEventListener(name, nudge, { capture: true }); });
        doc.removeEventListener('visibilitychange', nudge);
        win.removeEventListener('online', nudge);
        win.removeEventListener('pageshow', nudge);
        if (observer) observer.disconnect();
        nodes.forEach(function (n) { if (n.parentNode) n.parentNode.removeChild(n); });
        container.classList.remove('bring', 'is-offline', 'is-loading');
        container.removeAttribute('data-bring-state');
      }
    };
  }

  root.BringList = { mount: mount, strings: STRINGS };
})(typeof window !== 'undefined' ? window : this);
