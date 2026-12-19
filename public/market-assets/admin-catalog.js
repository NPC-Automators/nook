/* Nook Admin — Product Management views (admin-catalog.js)
   Registers: products/all, products/moderation, products/categories,
   products/brands, products/reports on window.NookAdmin.
   Backend: /api/v1/admin/* (admin-only). Product statuses are the real
   backend states only: "active" | "draft" (products.status, migration 004).
   IPR statuses are the real states from slice_b4.rs:
   received | under_review | action_taken | rejected | closed.
   No fake data: every list/detail comes from the API; loading, empty,
   error+retry and 403 states are rendered explicitly. */
(function () {
  'use strict';

  var BASE = '/api/v1/admin';
  var PER_PAGE = 20;
  var instanceSeq = 0;

  /* ---------- contract helpers (with safe fallbacks) ---------- */
  function A() { return window.NookAdmin || {}; }
  function esc(s) {
    var a = A();
    if (a.esc) return a.esc(s == null ? '' : String(s));
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function L(en, bn) { var a = A(); return a.L ? a.L(en, bn) : en; }
  function fmtTk(n) {
    var a = A();
    if (a.fmtTk) return a.fmtTk(n);
    return '৳' + Number(n || 0).toLocaleString('en-IN');
  }
  function fmtNum(n) {
    var a = A();
    if (a.fmtNum) return a.fmtNum(n);
    return Number(n || 0).toLocaleString('en-IN');
  }
  function fmtDate(s) {
    var a = A();
    if (!s) return '—';
    if (a.fmtDate) return a.fmtDate(s);
    // Backend timestamps are UTC ("YYYY-MM-DD HH:MM:SS"); without
    // the Z the browser would parse them as local time (+6h off).
    var raw = String(s);
    var d = new Date(raw.replace(' ', 'T') + (/Z$|[+-]\d{2}:?\d{2}$/.test(raw) ? '' : 'Z'));
    return isNaN(d) ? String(s) : d.toLocaleDateString();
  }
  function badgeHtml(status) {
    if (!status) return '<span class="adm-muted">—</span>';
    var a = A();
    if (a.badge) {
      var r = a.badge(status);
      if (typeof r === 'string' && r) return r;
      if (r && r.nodeType === 1) return r.outerHTML;
    }
    return '<span class="adm-badge">' + esc(statusLabel(status)) + '</span>';
  }
  function statusLabel(s) {
    var map = {
      active: ['Active', 'সক্রিয়'], draft: ['Draft', 'ড্রাফট'],
      pending_review: ['Pending review', 'পর্যালোচনার অপেক্ষায়'],
      received: ['Received', 'গৃহীত'], under_review: ['Under review', 'পর্যালোচনাধীন'],
      action_taken: ['Action taken', 'ব্যবস্থা নেওয়া হয়েছে'],
      rejected: ['Rejected', 'প্রত্যাখ্যাত'], closed: ['Closed', 'বন্ধ']
    };
    var m = map[s];
    return m ? L(m[0], m[1]) : String(s).replace(/_/g, ' ');
  }
  function toast(msg, type) { var a = A(); if (a.toast) a.toast(msg, type || 'success'); }
  function errMsg(err) {
    if (!err) return L('Something went wrong.', 'কিছু একটা ভুল হয়েছে।');
    return err.message || err.error || String(err);
  }
  function isForbidden(err) { return err && (err.status === 403 || err.statusCode === 403); }
  function debounce(fn, ms) {
    var a = A();
    if (a.debounce) return a.debounce(fn, ms);
    var t; return function () { var args = arguments, self = this; clearTimeout(t); t = setTimeout(function () { fn.apply(self, args); }, ms); };
  }
  function confirmDlg(opts) {
    var a = A();
    if (a.confirmDialog) return Promise.resolve(a.confirmDialog(opts));
    return Promise.resolve(window.confirm(opts.title + (opts.body ? '\n\n' + opts.body : '')));
  }

  /* ---------- API ---------- */
  function qs(params) {
    var parts = [];
    Object.keys(params).forEach(function (k) {
      var v = params[k];
      if (v !== '' && v != null) parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(v));
    });
    return parts.length ? '?' + parts.join('&') : '';
  }
  function unwrap(res) {
    if (res && typeof res === 'object' && !Array.isArray(res) && 'data' in res &&
        !('items' in res) && res.data != null) return res.data;
    return res;
  }
  function apiCall(path, opts) {
    return Promise.resolve(A().api(BASE + path, opts || {})).then(unwrap);
  }
  /* Normalise paginated {items,total,page,per_page} or a bare array. */
  function listOf(res, page, perPage) {
    res = unwrap(res);
    if (Array.isArray(res)) return { items: res, total: res.length, page: page || 1, perPage: perPage || PER_PAGE };
    res = res || {};
    var items = res.items || res.results || res.rows || (Array.isArray(res.data) ? res.data : []);
    return {
      items: items,
      total: (res.total != null ? res.total : (res.count != null ? res.count : items.length)),
      page: res.page || page || 1,
      perPage: res.per_page || res.perPage || perPage || PER_PAGE
    };
  }
  function pick(obj, keys) {
    if (!obj) return null;
    for (var i = 0; i < keys.length; i++) {
      if (obj[keys[i]] != null && obj[keys[i]] !== '') return obj[keys[i]];
    }
    return null;
  }

  /* ---------- shared rendering ---------- */
  function mount(el, result, fallbackHtml) {
    el.innerHTML = '';
    if (typeof result === 'string' && result) { el.innerHTML = result; return; }
    if (result && result.nodeType === 1) { el.appendChild(result); return; }
    el.innerHTML = fallbackHtml || '';
  }
  function scaffold(container, viewKey, title, subtitle, actionsHtml) {
    var key = viewKey + ':' + (++instanceSeq);
    container.dataset.admView = key;
    container.innerHTML = '<div class="adm-page"></div>';
    var page = container.firstChild;
    var head = document.createElement('div');
    var a = A();
    var rendered = a.pageHeader ? a.pageHeader({ title: title, subtitle: subtitle, actionsHtml: actionsHtml || '' }) : null;
    mount(head, rendered,
      '<div style="display:flex;flex-wrap:wrap;gap:12px;align-items:flex-start;justify-content:space-between;margin-bottom:16px">' +
      '<div><h2 style="margin:0;font-size:22px">' + esc(title) + '</h2>' +
      (subtitle ? '<p class="adm-muted" style="margin:4px 0 0">' + esc(subtitle) + '</p>' : '') + '</div>' +
      (actionsHtml ? '<div class="adm-actions">' + actionsHtml + '</div>' : '') + '</div>');
    page.appendChild(head);
    var body = document.createElement('div');
    page.appendChild(body);
    return {
      page: page, head: head, body: body,
      alive: function () { return container.dataset.admView === key; } /* shell mounts container after render fn runs; isConnected is false at load() time */
    };
  }
  function showSkeleton(el) {
    var a = A();
    mount(el, a.skeleton ? a.skeleton() : null,
      '<div class="adm-skeleton" aria-busy="true" style="padding:24px">' + esc(L('Loading…', 'লোড হচ্ছে…')) + '</div>');
  }
  function showEmpty(el, msg) {
    var a = A();
    mount(el, a.emptyState ? a.emptyState(msg) : null,
      '<div class="adm-empty" style="padding:32px;text-align:center"><p class="adm-muted" style="margin:0">' + esc(msg) + '</p></div>');
  }
  function showError(el, err, retryFn) {
    if (isForbidden(err)) {
      el.innerHTML = '<div class="adm-panel adm-error" role="alert" style="padding:32px;text-align:center">' +
        '<p style="margin:0 0 6px;font-weight:600">' + esc(L('Permission denied', 'অনুমতি নেই')) + '</p>' +
        '<p class="adm-muted" style="margin:0">' +
        esc(L('Your account does not have admin access to this section.', 'এই অংশে আপনার অ্যাকাউন্টের অ্যাডমিন অ্যাক্সেস নেই।')) +
        (errMsg(err) ? ' (' + esc(errMsg(err)) + ')' : '') + '</p></div>';
      return;
    }
    var a = A();
    mount(el, a.errorState ? a.errorState(err, retryFn) : null,
      '<div class="adm-panel adm-error" role="alert" style="padding:32px;text-align:center">' +
      '<p style="margin:0 0 6px;font-weight:600">' + esc(L('Could not load data', 'ডেটা লোড করা যায়নি')) + '</p>' +
      '<p class="adm-muted" style="margin:0 0 14px">' + esc(errMsg(err)) + '</p>' +
      '<button type="button" class="adm-btn adm-btn-ghost" data-role="retry">' + esc(L('Retry', 'আবার চেষ্টা করুন')) + '</button></div>');
    var btn = el.querySelector('[data-role="retry"]');
    if (btn && retryFn) btn.addEventListener('click', retryFn);
  }
  function showPager(el, page, perPage, total, onPage) {
    el.innerHTML = '';
    if (!total || total <= perPage) return;
    var a = A();
    var rendered = a.pagination ? a.pagination({ page: page, perPage: perPage, total: total, onPage: onPage }) : null;
    if (rendered) { mount(el, rendered, ''); return; }
    var pages = Math.ceil(total / perPage);
    el.innerHTML = '<div class="adm-pagination" style="display:flex;gap:8px;align-items:center;justify-content:flex-end;padding:12px 0">' +
      '<button type="button" class="adm-btn adm-btn-ghost" data-pg="prev"' + (page <= 1 ? ' disabled' : '') + '>' + esc(L('Previous', 'আগের')) + '</button>' +
      '<span class="adm-muted">' + esc(L('Page', 'পৃষ্ঠা')) + ' ' + fmtNum(page) + ' / ' + fmtNum(pages) + ' · ' + fmtNum(total) + '</span>' +
      '<button type="button" class="adm-btn adm-btn-ghost" data-pg="next"' + (page >= pages ? ' disabled' : '') + '>' + esc(L('Next', 'পরের')) + '</button></div>';
    el.querySelector('[data-pg="prev"]').addEventListener('click', function () { onPage(page - 1); });
    el.querySelector('[data-pg="next"]').addEventListener('click', function () { onPage(page + 1); });
  }
  function tableHtml(headers, rowsHtml) {
    return '<div class="adm-panel"><div class="adm-table-wrap" style="overflow-x:auto">' +
      '<table class="adm-table" style="width:100%;border-collapse:collapse"><thead><tr>' +
      headers.map(function (h) {
        return '<th scope="col"' + (h.num ? ' class="adm-num" style="text-align:right"' : '') +
          ' style="text-align:' + (h.num ? 'right' : 'left') + ';white-space:nowrap">' + esc(h.label) + '</th>';
      }).join('') +
      '</tr></thead><tbody>' + rowsHtml + '</tbody></table></div></div>';
  }
  function filterBarHtml(inner) {
    return '<div class="adm-filterbar" style="display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-bottom:14px">' + inner + '</div>';
  }
  function searchInput(placeholder, value) {
    return '<input type="search" class="adm-input" data-role="q" value="' + esc(value || '') +
      '" placeholder="' + esc(placeholder) + '" aria-label="' + esc(placeholder) + '" style="flex:1 1 220px;min-width:180px">';
  }
  function resetBtn() {
    return '<button type="button" class="adm-btn adm-btn-ghost" data-role="reset">' + esc(L('Reset', 'রিসেট')) + '</button>';
  }
  function noteBanner(text) {
    return '<div class="adm-panel" role="note" style="padding:12px 16px;margin-bottom:14px;border-left:3px solid #F45116">' +
      '<p class="adm-muted" style="margin:0;font-size:13px">' + esc(text) + '</p></div>';
  }
  function setPending(btn, pending) {
    if (!btn) return;
    if (pending) {
      btn.disabled = true;
      if (!btn.dataset.orig) btn.dataset.orig = btn.textContent;
      btn.textContent = L('Working…', 'কাজ চলছে…');
    } else if (btn.isConnected) {
      btn.disabled = false;
      if (btn.dataset.orig) btn.textContent = btn.dataset.orig;
    }
  }

  /* ---------- drawer / modal ---------- */
  function closeOverlays() {
    document.querySelectorAll('[data-adm-overlay]').forEach(function (n) { n.remove(); });
  }
  function openOverlay(kind, title) {
    closeOverlays();
    var backdrop = document.createElement('div');
    backdrop.setAttribute('data-adm-overlay', kind);
    backdrop.style.cssText = 'position:fixed;inset:0;background:rgba(20,16,14,.48);z-index:1000;display:flex;' +
      (kind === 'drawer' ? 'justify-content:flex-end' : 'align-items:center;justify-content:center;padding:16px');
    var panel = document.createElement('div');
    panel.className = kind === 'drawer' ? 'adm-drawer' : 'adm-modal';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    panel.setAttribute('aria-label', title);
    panel.style.cssText = 'background:var(--adm-surface,#fff);color:var(--adm-text,#1c1917);overflow-y:auto;' +
      (kind === 'drawer'
        ? 'width:min(540px,100vw);height:100%;padding:20px;box-sizing:border-box'
        : 'width:min(480px,100%);max-height:90vh;padding:20px;box-sizing:border-box;border-radius:12px');
    panel.innerHTML =
      '<div style="display:flex;align-items:flex-start;justify-content:space-between;gap:12px;margin-bottom:14px">' +
      '<h3 style="margin:0;font-size:17px" data-role="title">' + esc(title) + '</h3>' +
      '<button type="button" class="adm-btn adm-btn-ghost" data-role="close" aria-label="' + esc(L('Close', 'বন্ধ করুন')) + '">×</button></div>' +
      '<div data-role="body"></div>';
    backdrop.appendChild(panel);
    document.body.appendChild(backdrop);
    var closed = false;
    function close() {
      if (closed) return; closed = true;
      document.removeEventListener('keydown', onKey);
      backdrop.remove();
    }
    function onKey(e) { if (e.key === 'Escape') close(); }
    document.addEventListener('keydown', onKey);
    backdrop.addEventListener('mousedown', function (e) { if (e.target === backdrop) close(); });
    panel.querySelector('[data-role="close"]').addEventListener('click', close);
    var closeBtn = panel.querySelector('[data-role="close"]');
    if (closeBtn) closeBtn.focus();
    return {
      body: panel.querySelector('[data-role="body"]'),
      panel: panel,
      close: close,
      setTitle: function (t) { panel.querySelector('[data-role="title"]').textContent = t; panel.setAttribute('aria-label', t); }
    };
  }
  /* Form modal: stays open while onSubmit runs; closes only after it
     resolves. Throw {validation:msg} for inline errors; API errors are
     toasted with the server message and the modal stays open. */
  function formModal(opts) {
    var ov = openOverlay('modal', opts.title);
    ov.body.innerHTML =
      (opts.bodyText ? '<p class="adm-muted" style="margin:0 0 14px">' + esc(opts.bodyText) + '</p>' : '') +
      '<div data-role="fields">' + (opts.fieldsHtml || '') + '</div>' +
      '<p data-role="form-error" role="alert" style="display:none;color:#c62828;margin:10px 0 0;font-size:13px"></p>' +
      '<div class="adm-actions" style="display:flex;gap:10px;justify-content:flex-end;margin-top:18px">' +
      '<button type="button" class="adm-btn adm-btn-ghost" data-role="cancel">' + esc(L('Cancel', 'বাতিল')) + '</button>' +
      '<button type="button" class="adm-btn ' + (opts.danger ? 'adm-btn-danger' : 'adm-btn-primary') + '" data-role="submit">' +
      esc(opts.confirmLabel || L('Save', 'সংরক্ষণ করুন')) + '</button></div>';
    var submitBtn = ov.body.querySelector('[data-role="submit"]');
    var cancelBtn = ov.body.querySelector('[data-role="cancel"]');
    var errEl = ov.body.querySelector('[data-role="form-error"]');
    cancelBtn.addEventListener('click', ov.close);
    submitBtn.addEventListener('click', function () {
      errEl.style.display = 'none';
      setPending(submitBtn, true); cancelBtn.disabled = true;
      Promise.resolve()
        .then(function () { return opts.onSubmit(ov.body); })
        .then(function () { ov.close(); })
        .catch(function (err) {
          setPending(submitBtn, false); cancelBtn.disabled = false;
          if (err && err.validation) { errEl.textContent = err.validation; errEl.style.display = 'block'; }
          else toast(errMsg(err), 'error');
        });
    });
    var first = ov.body.querySelector('input,textarea,select');
    if (first) first.focus();
    return ov;
  }
  function reasonField(required, placeholder) {
    return '<label style="display:block;font-size:13px;font-weight:600;margin-bottom:6px">' +
      esc(L('Reason', 'কারণ')) + (required ? ' *' : ' (' + esc(L('optional', 'ঐচ্ছিক')) + ')') + '</label>' +
      '<textarea class="adm-input" data-role="reason" rows="3" style="width:100%;box-sizing:border-box" placeholder="' +
      esc(placeholder || L('Recorded with this action for audit.', 'অডিটের জন্য এই কাজের সাথে সংরক্ষিত হবে।')) + '"></textarea>';
  }
  function readReason(root, required) {
    var el = root.querySelector('[data-role="reason"]');
    var v = el ? el.value.trim() : '';
    if (required && !v) throw { validation: L('A reason is required.', 'কারণ দেওয়া আবশ্যক।') };
    return v;
  }
  function fieldGrid(pairs) {
    return '<dl style="display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px 18px;margin:0 0 16px">' +
      pairs.filter(function (p) { return p[1] != null && p[1] !== ''; }).map(function (p) {
        return '<div><dt class="adm-muted" style="font-size:12px;margin-bottom:2px">' + esc(p[0]) + '</dt>' +
          '<dd style="margin:0;font-size:14px;word-break:break-word">' + p[2] + '</dd></div>';
      }).join('') + '</dl>';
  }
  function extraFields(obj, knownKeys) {
    if (!obj) return '';
    var pairs = [];
    Object.keys(obj).forEach(function (k) {
      if (knownKeys.indexOf(k) !== -1) return;
      var v = obj[k];
      if (v == null || typeof v === 'object') return;
      pairs.push([k.replace(/_/g, ' '), v, esc(v)]);
    });
    return pairs.length ? fieldGrid(pairs) : '';
  }

  /* ---------- products ---------- */
  function productImage(p) {
    var img = pick(p, ['image_path', 'image_url', 'image', 'thumbnail', 'thumb']);
    if (!img && Array.isArray(p.images) && p.images.length) {
      var first = p.images[0];
      img = typeof first === 'string' ? first : pick(first, ['url', 'path', 'image_path']);
    }
    return img;
  }
  function productStore(p) {
    return pick(p, ['store_name', 'seller_name']) || (p.store && pick(p.store, ['name', 'store_name'])) || '—';
  }
  function productCategory(p) {
    var c = pick(p, ['category_name', 'category']);
    if (c && typeof c === 'object') c = pick(c, ['name']);
    var sub = pick(p, ['sub', 'subcategory', 'subcategory_name']);
    return (c || '—') + (sub ? ' / ' + sub : '');
  }
  function thumbHtml(p, size) {
    var img = productImage(p);
    var s = size || 40;
    if (!img) return '<span class="adm-muted" style="display:inline-block;width:' + s + 'px;height:' + s + 'px;line-height:' + s + 'px;text-align:center;border:1px solid #e7e2de;border-radius:8px" aria-hidden="true">—</span>';
    return '<img src="' + esc(img) + '" alt="" loading="lazy" style="width:' + s + 'px;height:' + s + 'px;object-fit:cover;border-radius:8px;display:block">';
  }
  function productRow(p, actionsHtml) {
    return '<tr>' +
      '<td>' + thumbHtml(p) + '</td>' +
      '<td style="min-width:180px"><div style="font-weight:600">' + esc(pick(p, ['name', 'title']) || '—') + '</div>' +
      (pick(p, ['sku']) ? '<div class="adm-muted" style="font-size:12px">' + esc(L('SKU', 'SKU')) + ': ' + esc(p.sku) + '</div>' : '') + '</td>' +
      '<td>' + esc(productStore(p)) + '</td>' +
      '<td>' + esc(productCategory(p)) + '</td>' +
      '<td class="adm-num" style="text-align:right;white-space:nowrap">' + esc(fmtTk(pick(p, ['price']) || 0)) + '</td>' +
      '<td class="adm-num" style="text-align:right">' + esc(fmtNum(pick(p, ['stock', 'inventory']) || 0)) + '</td>' +
      '<td>' + badgeHtml(p.status) +
      ((p.reject_reason || p.moderation_reason) ? '<div class="adm-muted" style="font-size:12px;max-width:220px">' +
        esc(L('Reason:', 'কারণ:')) + ' ' + esc(p.reject_reason || p.moderation_reason) + '</div>' : '') + '</td>' +
      '<td style="white-space:nowrap">' + esc(fmtDate(pick(p, ['created_at', 'created']))) + '</td>' +
      '<td><div class="adm-actions" style="display:flex;gap:6px;flex-wrap:wrap">' + actionsHtml + '</div></td></tr>';
  }
  var PRODUCT_HEADERS = function () {
    return [
      { label: L('Image', 'ছবি') }, { label: L('Product', 'পণ্য') }, { label: L('Store', 'স্টোর') },
      { label: L('Category', 'ক্যাটাগরি') }, { label: L('Price', 'দাম'), num: true },
      { label: L('Stock', 'স্টক'), num: true }, { label: L('Status', 'অবস্থা') },
      { label: L('Created', 'তৈরি') }, { label: L('Actions', 'কাজ') }
    ];
  };

  function setProductStatus(product, nextStatus, reason) {
    if (!reason) return Promise.reject(new Error(L('A reason is required.', 'কারণ দেওয়া আবশ্যক।')));
    return apiCall('/products/' + encodeURIComponent(product.id) + '/status', {
      method: 'PATCH', body: { status: nextStatus, reason: reason }
    });
  }
  /* Status change: the backend requires a reason for EVERY transition,
     including approve (draft->active) and reject (draft->draft, which
     records the rejection decision and keeps the listing unpublished). */
  function productStatusDialog(product, nextStatus, onDone, mode) {
    var toDraft = nextStatus === 'draft';
    var isReject = mode === 'reject';
    var isApprove = mode === 'approve';
    formModal({
      title: isReject ? L('Reject — keep in draft', 'প্রত্যাখ্যান — ড্রাফটে রাখুন')
        : isApprove ? L('Approve and publish', 'অনুমোদন করে প্রকাশ করুন')
        : toDraft ? L('Move product to draft', 'পণ্য ড্রাফটে নিন') : L('Publish product', 'পণ্য প্রকাশ করুন'),
      bodyText: (pick(product, ['name', 'title']) || '') + ' — ' + (isReject
        ? L('The listing stays unpublished (draft). Your reason is recorded as the moderation decision.',
            'লিস্টিং অপ্রকাশিত (ড্রাফট) থাকবে। আপনার কারণ মডারেশন সিদ্ধান্ত হিসেবে রেকর্ড হবে।')
        : toDraft
        ? L('The listing will no longer be visible on the storefront.', 'লিস্টিংটি স্টোরফ্রন্টে আর দেখা যাবে না।')
        : L('The listing will become visible on the storefront immediately.', 'লিস্টিংটি সঙ্গে সঙ্গে স্টোরফ্রন্টে দেখা যাবে।')),
      danger: toDraft,
      confirmLabel: isReject ? L('Reject (keep draft)', 'প্রত্যাখ্যান (ড্রাফটে রাখুন)')
        : isApprove ? L('Approve', 'অনুমোদন করুন')
        : toDraft ? L('Move to draft', 'ড্রাফটে নিন') : L('Publish', 'প্রকাশ করুন'),
      fieldsHtml: reasonField(true, isReject
        ? L('Why is this not ready to publish?', 'কেন এটি প্রকাশের জন্য প্রস্তুত নয়?')
        : L('Recorded with this moderation decision.', 'এই মডারেশন সিদ্ধান্তের সাথে রেকর্ড হবে।')),
      onSubmit: function (root) {
        var reason = readReason(root, true);
        return setProductStatus(product, nextStatus, reason).then(function () {
          toast(isReject ? L('Rejected — kept in draft. Reason recorded.', 'প্রত্যাখ্যাত — ড্রাফটে রাখা হয়েছে। কারণ রেকর্ড হয়েছে।')
            : isApprove ? L('Product approved and published.', 'পণ্য অনুমোদিত ও প্রকাশিত হয়েছে।')
            : toDraft ? L('Product moved to draft.', 'পণ্য ড্রাফটে নেওয়া হয়েছে।')
            : L('Product published.', 'পণ্য প্রকাশিত হয়েছে।'), 'success');
          if (onDone) onDone();
        });
      }
    });
  }

  function openProductDrawer(id, onChanged) {
    var ov = openOverlay('drawer', L('Product details', 'পণ্যের বিবরণ'));
    showSkeleton(ov.body);
    function load() {
      apiCall('/products/' + encodeURIComponent(id)).then(function (res) {
        var p = (res && (res.product || res.item)) || res || {};
        var variants = (res && res.variants) || p.variants || [];
        ov.setTitle(pick(p, ['name', 'title']) || L('Product details', 'পণ্যের বিবরণ'));
        var img = productImage(p);
        var html = '';
        if (img) html += '<img src="' + esc(img) + '" alt="" style="width:100%;max-height:260px;object-fit:cover;border-radius:10px;margin-bottom:16px">';
        html += fieldGrid([
          [L('Status', 'অবস্থা'), p.status, badgeHtml(p.status)],
          [L('Store', 'স্টোর'), productStore(p), esc(productStore(p))],
          [L('Category', 'ক্যাটাগরি'), productCategory(p), esc(productCategory(p))],
          [L('Brand', 'ব্র্যান্ড'), pick(p, ['brand', 'brand_name']), esc(pick(p, ['brand', 'brand_name']) || '')],
          [L('SKU', 'SKU'), pick(p, ['sku']), esc(pick(p, ['sku']) || '')],
          [L('Price', 'দাম'), pick(p, ['price']), esc(fmtTk(pick(p, ['price']) || 0))],
          [L('Original price', 'আসল দাম'), pick(p, ['original', 'original_price']), esc(fmtTk(pick(p, ['original', 'original_price']) || 0))],
          [L('Stock', 'স্টক'), pick(p, ['stock']), esc(fmtNum(pick(p, ['stock']) || 0))],
          [L('Sold', 'বিক্রি'), pick(p, ['sold', 'sold_count']), esc(fmtNum(pick(p, ['sold', 'sold_count']) || 0))],
          [L('Rating', 'রেটিং'), pick(p, ['rating']), esc(pick(p, ['rating']) != null ? String(p.rating) : '')],
          [L('Created', 'তৈরি'), pick(p, ['created_at']), esc(fmtDate(pick(p, ['created_at'])))],
          [L('Updated', 'হালনাগাদ'), pick(p, ['updated_at']), esc(fmtDate(pick(p, ['updated_at'])))],
          [L('Moderation reason', 'মডারেশনের কারণ'), pick(p, ['moderation_reason']), esc(pick(p, ['moderation_reason']) || '')],
          [L('Moderated at', 'মডারেশন হয়েছে'), pick(p, ['moderated_at']), esc(fmtDate(pick(p, ['moderated_at'])))]
        ]);
        var desc = pick(p, ['description', 'details']);
        if (desc) html += '<h4 style="margin:0 0 6px">' + esc(L('Description', 'বর্ণনা')) + '</h4>' +
          '<p class="adm-muted" style="margin:0 0 16px;white-space:pre-wrap">' + esc(desc) + '</p>';
        if (Array.isArray(variants) && variants.length) {
          html += '<h4 style="margin:0 0 8px">' + esc(L('Variants', 'ভ্যারিয়েন্ট')) + ' (' + fmtNum(variants.length) + ')</h4>' +
            '<div class="adm-table-wrap" style="overflow-x:auto;margin-bottom:16px"><table class="adm-table" style="width:100%;border-collapse:collapse"><thead><tr>' +
            '<th scope="col" style="text-align:left">' + esc(L('Variant', 'ভ্যারিয়েন্ট')) + '</th>' +
            '<th scope="col" style="text-align:left">' + esc(L('SKU', 'SKU')) + '</th>' +
            '<th scope="col" class="adm-num" style="text-align:right">' + esc(L('Price', 'দাম')) + '</th>' +
            '<th scope="col" class="adm-num" style="text-align:right">' + esc(L('Stock', 'স্টক')) + '</th></tr></thead><tbody>' +
            variants.map(function (v) {
              return '<tr><td>' + esc(pick(v, ['name', 'variant_name', 'title']) || '—') + '</td>' +
                '<td>' + esc(pick(v, ['sku']) || '—') + '</td>' +
                '<td class="adm-num" style="text-align:right">' + esc(fmtTk(pick(v, ['price']) || 0)) + '</td>' +
                '<td class="adm-num" style="text-align:right">' + esc(fmtNum(pick(v, ['stock']) || 0)) + '</td></tr>';
            }).join('') + '</tbody></table></div>';
        }
        html += extraFields(p, ['id', 'name', 'title', 'status', 'store_name', 'seller_name', 'store', 'category',
          'category_name', 'sub', 'subcategory', 'brand', 'brand_name', 'sku', 'price', 'original', 'original_price',
          'stock', 'sold', 'sold_count', 'rating', 'created_at', 'updated_at', 'description', 'details',
          'image_path', 'image_url', 'image', 'images', 'variants', 'store_id', 'moderation_reason', 'moderated_at']);
        var next = p.status === 'active' ? 'draft' : 'active';
        html += '<div class="adm-actions" style="display:flex;gap:10px;flex-wrap:wrap;border-top:1px solid #eee5e0;padding-top:16px">' +
          '<button type="button" class="adm-btn ' + (next === 'draft' ? 'adm-btn-danger' : 'adm-btn-primary') + '" data-role="toggle-status">' +
          esc(next === 'draft' ? L('Move to draft', 'ড্রাফটে নিন') : L('Publish product', 'পণ্য প্রকাশ করুন')) + '</button></div>';
        ov.body.innerHTML = html;
        ov.body.querySelector('[data-role="toggle-status"]').addEventListener('click', function () {
          productStatusDialog(p, next, function () { load(); if (onChanged) onChanged(); });
        });
      }).catch(function (err) { showError(ov.body, err, load); });
    }
    load();
  }

  /* products/all */
  function viewProductsAll(container, params) {
    params = params || {};
    var s = scaffold(container, 'products/all',
      L('All Products', 'সব পণ্য'),
      L('Every seller listing on Nook. Draft listings are not visible on the storefront.',
        'Nook-এর সব সেলার লিস্টিং। ড্রাফট লিস্টিং স্টোরফ্রন্টে দেখা যায় না।'));
    var state = { q: '', status: params.status || '', category: params.category || '', store_id: params.store_id || '', page: 1 };
    s.body.innerHTML =
      filterBarHtml(
        searchInput(L('Search by product name or SKU…', 'পণ্যের নাম বা SKU দিয়ে খুঁজুন…'), '') +
        '<select class="adm-select" data-role="status" aria-label="' + esc(L('Status', 'অবস্থা')) + '">' +
        '<option value="">' + esc(L('All statuses', 'সব অবস্থা')) + '</option>' +
        '<option value="active">' + esc(statusLabel('active')) + '</option>' +
        '<option value="draft">' + esc(statusLabel('draft')) + '</option></select>' +
        '<select class="adm-select" data-role="category" aria-label="' + esc(L('Category', 'ক্যাটাগরি')) + '">' +
        '<option value="">' + esc(L('All categories', 'সব ক্যাটাগরি')) + '</option></select>' +
        (state.store_id ? '<span class="adm-chip">' + esc(L('Store', 'স্টোর')) + ': ' + esc(state.store_id) + '</span>' : '') +
        resetBtn()) +
      '<div data-role="list"></div><div data-role="pager"></div>';
    var listEl = s.body.querySelector('[data-role="list"]');
    var pagerEl = s.body.querySelector('[data-role="pager"]');
    var qEl = s.body.querySelector('[data-role="q"]');
    var statusEl = s.body.querySelector('[data-role="status"]');
    var catEl = s.body.querySelector('[data-role="category"]');
    statusEl.value = state.status;

    /* Category filter options (best effort; list still works without). */
    apiCall('/categories' + qs({ page: 1, per_page: 200 })).then(function (res) {
      if (!s.alive()) return;
      listOf(res, 1, 200).items.forEach(function (c) {
        var name = pick(c, ['name', 'title']);
        if (!name) return;
        var opt = document.createElement('option');
        opt.value = name; opt.textContent = name;
        catEl.appendChild(opt);
      });
      if (state.category) catEl.value = state.category;
    }).catch(function () { /* filter stays "all categories" */ });

    function load() {
      if (!s.alive()) return;
      showSkeleton(listEl); pagerEl.innerHTML = '';
      apiCall('/products' + qs({
        q: state.q, status: state.status, category: state.category,
        store_id: state.store_id, page: state.page, per_page: PER_PAGE
      })).then(function (res) {
        if (!s.alive()) return;
        var data = listOf(res, state.page, PER_PAGE);
        if (!data.items.length) {
          showEmpty(listEl, L('No products match these filters.', 'এই ফিল্টারে কোনো পণ্য মিলছে না।'));
          return;
        }
        listEl.innerHTML = tableHtml(PRODUCT_HEADERS(), data.items.map(function (p) {
          return productRow(p,
            '<button type="button" class="adm-btn adm-btn-ghost" data-action="view" data-id="' + esc(p.id) + '">' +
            esc(L('View', 'দেখুন')) + '</button>');
        }).join(''));
        showPager(pagerEl, data.page, data.perPage, data.total, function (pg) { state.page = pg; load(); });
      }).catch(function (err) { if (s.alive()) showError(listEl, err, load); });
    }
    qEl.addEventListener('input', debounce(function () { state.q = qEl.value.trim(); state.page = 1; load(); }, 300));
    statusEl.addEventListener('change', function () { state.status = statusEl.value; state.page = 1; load(); });
    catEl.addEventListener('change', function () { state.category = catEl.value; state.page = 1; load(); });
    s.body.querySelector('[data-role="reset"]').addEventListener('click', function () {
      state = { q: '', status: '', category: '', store_id: '', page: 1 };
      qEl.value = ''; statusEl.value = ''; catEl.value = '';
      load();
    });
    listEl.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-action="view"]');
      if (btn) openProductDrawer(btn.dataset.id, load);
    });
    load();
  }

  /* products/moderation — QC queue (2026-12-20).
     Pending review is its own server state now: approve/reject go to
     POST /admin/products/{id}/approve|reject (reject carries the
     seller-visible reason). The draft queue stays as a second tab for
     listings sellers unpublished themselves. */
  function qcDecision(product, decision, onDone) {
    var isReject = decision === 'reject';
    formModal({
      title: isReject ? L('Reject listing', 'লিস্টিং প্রত্যাখ্যান করুন') : L('Approve listing', 'লিস্টিং অনুমোদন করুন'),
      bodyText: (pick(product, ['name', 'title']) || '') + ' — ' + (isReject
        ? L('The seller sees your reason and can fix the listing and resubmit it.', 'বিক্রেতা আপনার কারণ দেখতে পাবেন এবং লিস্টিং ঠিক করে আবার জমা দিতে পারবেন।')
        : L('The listing goes live on the storefront.', 'লিস্টিংটি স্টোরফ্রন্টে লাইভ হবে।')),
      danger: isReject,
      confirmLabel: isReject ? L('Reject', 'প্রত্যাখ্যান') : L('Approve', 'অনুমোদন'),
      fieldsHtml: reasonField(isReject, isReject
        ? L('Why is this listing rejected? The seller sees this.', 'কেন এই লিস্টিং প্রত্যাখ্যাত? বিক্রেতা এটি দেখতে পাবেন।')
        : L('Optional note recorded with the decision.', 'সিদ্ধান্তের সাথে সংরক্ষিত ঐচ্ছিক নোট।')),
      onSubmit: function (root) {
        var reason = readReason(root, isReject);
        var body = isReject ? { reason: reason, reject_reason: reason } : (reason ? { reason: reason } : {});
        return apiCall('/products/' + encodeURIComponent(product.id) + '/' + decision, { method: 'POST', body: body })
          .catch(function (err) {
            if (err && err.status === 404)
              return setProductStatus(product, isReject ? 'draft' : 'active', reason || 'QC decision');
            throw err;
          })
          .then(function () {
            toast(isReject ? L('Listing rejected — reason sent to the seller.', 'লিস্টিং প্রত্যাখ্যাত — কারণ বিক্রেতাকে পাঠানো হয়েছে।')
              : L('Listing approved and live.', 'লিস্টিং অনুমোদিত ও লাইভ হয়েছে।'), 'success');
            if (onDone) onDone();
          });
      }
    });
  }
  function viewModeration(container) {
    var s = scaffold(container, 'products/moderation',
      L('Product Approval & Moderation (QC)', 'পণ্য অনুমোদন ও মডারেশন (QC)'),
      L('Listings waiting for quality review, plus the draft queue.', 'মান যাচাইয়ের অপেক্ষায় থাকা লিস্টিং এবং ড্রাফট তালিকা।'));
    var state = { q: '', page: 1, tab: 'pending_review' };
    s.body.innerHTML =
      '<div class="adm-actions" style="display:flex;gap:8px;margin-bottom:14px" role="tablist">' +
      '<button type="button" class="adm-btn adm-btn-primary" data-tab="pending_review">' + esc(L('Pending review (QC)', 'পর্যালোচনার অপেক্ষায় (QC)')) + '</button>' +
      '<button type="button" class="adm-btn adm-btn-ghost" data-tab="draft">' + esc(L('Drafts', 'ড্রাফট')) + '</button></div>' +
      filterBarHtml(searchInput(L('Search products…', 'পণ্য খুঁজুন…'), '') + resetBtn()) +
      '<div data-role="list"></div><div data-role="pager"></div>';
    var listEl = s.body.querySelector('[data-role="list"]');
    var pagerEl = s.body.querySelector('[data-role="pager"]');
    var qEl = s.body.querySelector('[data-role="q"]');
    var byId = {};
    function load() {
      if (!s.alive()) return;
      showSkeleton(listEl); pagerEl.innerHTML = '';
      apiCall('/products' + qs({ q: state.q, status: state.tab, page: state.page, per_page: PER_PAGE }))
        .then(function (res) {
          if (!s.alive()) return;
          var data = listOf(res, state.page, PER_PAGE);
          byId = {};
          data.items.forEach(function (p) { byId[p.id] = p; });
          if (!data.items.length) {
            showEmpty(listEl, state.tab === 'pending_review'
              ? L('No listings waiting for review. The QC queue is clear.', 'পর্যালোচনার অপেক্ষায় কোনো লিস্টিং নেই। QC তালিকা খালি।')
              : L('No draft products waiting. The queue is clear.', 'কোনো ড্রাফট পণ্য অপেক্ষায় নেই। তালিকা খালি।'));
            return;
          }
          listEl.innerHTML = tableHtml(PRODUCT_HEADERS(), data.items.map(function (p) {
            var actions = '<button type="button" class="adm-btn adm-btn-ghost" data-action="view" data-id="' + esc(p.id) + '">' + esc(L('View', 'দেখুন')) + '</button>';
            if (state.tab === 'pending_review') {
              actions += '<button type="button" class="adm-btn adm-btn-primary" data-action="qc-approve" data-id="' + esc(p.id) + '">' + esc(L('Approve', 'অনুমোদন')) + '</button>' +
                '<button type="button" class="adm-btn adm-btn-danger" data-action="qc-reject" data-id="' + esc(p.id) + '">' + esc(L('Reject', 'প্রত্যাখ্যান')) + '</button>';
            } else {
              actions += '<button type="button" class="adm-btn adm-btn-primary" data-action="approve" data-id="' + esc(p.id) + '">' + esc(L('Approve', 'অনুমোদন')) + '</button>' +
                '<button type="button" class="adm-btn adm-btn-danger" data-action="keep" data-id="' + esc(p.id) + '">' + esc(L('Reject (keep draft)', 'প্রত্যাখ্যান (ড্রাফটে রাখুন)')) + '</button>';
            }
            return productRow(p, actions);
          }).join(''));
          showPager(pagerEl, data.page, data.perPage, data.total, function (pg) { state.page = pg; load(); });
        }).catch(function (err) { if (s.alive()) showError(listEl, err, load); });
    }
    s.body.querySelectorAll('[data-tab]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.tab = btn.dataset.tab; state.page = 1;
        s.body.querySelectorAll('[data-tab]').forEach(function (b) {
          b.className = 'adm-btn ' + (b === btn ? 'adm-btn-primary' : 'adm-btn-ghost');
        });
        load();
      });
    });
    qEl.addEventListener('input', debounce(function () { state.q = qEl.value.trim(); state.page = 1; load(); }, 300));
    s.body.querySelector('[data-role="reset"]').addEventListener('click', function () {
      state.q = ''; state.page = 1; qEl.value = ''; load();
    });
    listEl.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-action]');
      if (!btn) return;
      var p = byId[btn.dataset.id];
      if (!p) return;
      if (btn.dataset.action === 'view') { openProductDrawer(p.id, load); return; }
      if (btn.dataset.action === 'qc-approve') { qcDecision(p, 'approve', load); return; }
      if (btn.dataset.action === 'qc-reject') { qcDecision(p, 'reject', load); return; }
      if (btn.dataset.action === 'approve') { productStatusDialog(p, 'active', load, 'approve'); return; }
      if (btn.dataset.action === 'keep') productStatusDialog(p, 'draft', load, 'reject');
    });
    load();
  }

  /* ---------- categories ---------- */
  function categoryTreeOrder(items) {
    var byId = {}, roots = [], ordered = [];
    items.forEach(function (c) { byId[c.id] = c; c._children = []; });
    items.forEach(function (c) {
      var pid = pick(c, ['parent_id', 'parentId']);
      if (pid && byId[pid] && pid !== c.id) byId[pid]._children.push(c);
      else roots.push(c);
    });
    (function walk(nodes, depth) {
      nodes.forEach(function (c) {
        ordered.push({ cat: c, depth: depth });
        walk(c._children || [], depth + 1);
      });
    })(roots, 0);
    return ordered;
  }
  function viewCategories(container) {
    var s = scaffold(container, 'products/categories',
      L('Categories & Subcategories', 'ক্যাটাগরি ও সাবক্যাটাগরি'),
      L('Marketplace category tree. A category in use cannot be deleted.',
        'মার্কেটপ্লেস ক্যাটাগরি ট্রি। ব্যবহৃত ক্যাটাগরি মুছে ফেলা যাবে না।'),
      '<button type="button" class="adm-btn adm-btn-primary" data-role="add">' + esc(L('Add category', 'ক্যাটাগরি যোগ করুন')) + '</button>');
    var state = { q: '', page: 1 };
    var perPage = 50;
    s.body.innerHTML =
      filterBarHtml(searchInput(L('Search categories…', 'ক্যাটাগরি খুঁজুন…'), '') + resetBtn()) +
      '<div data-role="list"></div><div data-role="pager"></div>';
    var listEl = s.body.querySelector('[data-role="list"]');
    var pagerEl = s.body.querySelector('[data-role="pager"]');
    var qEl = s.body.querySelector('[data-role="q"]');
    var byId = {};

    function parentOptions(selectedId, excludeId) {
      return apiCall('/categories' + qs({ page: 1, per_page: 200 })).then(function (res) {
        var items = listOf(res, 1, 200).items;
        var html = '<option value="">' + esc(L('No parent (top level)', 'প্যারেন্ট নেই (শীর্ষ স্তর)')) + '</option>';
        categoryTreeOrder(items).forEach(function (row) {
          if (excludeId && String(row.cat.id) === String(excludeId)) return;
          html += '<option value="' + esc(row.cat.id) + '"' +
            (selectedId && String(row.cat.id) === String(selectedId) ? ' selected' : '') + '>' +
            esc(new Array(row.depth + 1).join('— ') + (pick(row.cat, ['name', 'title']) || row.cat.id)) + '</option>';
        });
        return html;
      });
    }
    function categoryForm(title, cat) {
      var isEdit = !!cat;
      var ov = formModal({
        title: title,
        confirmLabel: isEdit ? L('Save name', 'নাম সংরক্ষণ করুন') : L('Add category', 'ক্যাটাগরি যোগ করুন'),
        fieldsHtml:
          '<label style="display:block;font-size:13px;font-weight:600;margin-bottom:6px">' + esc(L('Name', 'নাম')) + ' *</label>' +
          '<input type="text" class="adm-input" data-role="name" value="' + esc(isEdit ? (pick(cat, ['name', 'title']) || '') : '') +
          '" style="width:100%;box-sizing:border-box;margin-bottom:14px" maxlength="120">' +
          (isEdit ? '' :
            '<label style="display:block;font-size:13px;font-weight:600;margin-bottom:6px">' + esc(L('Parent category', 'প্যারেন্ট ক্যাটাগরি')) + '</label>' +
            '<select class="adm-select" data-role="parent" style="width:100%;box-sizing:border-box"><option value="">' +
            esc(L('Loading…', 'লোড হচ্ছে…')) + '</option></select>'),
        onSubmit: function (root) {
          var name = root.querySelector('[data-role="name"]').value.trim();
          if (!name) throw { validation: L('Category name is required.', 'ক্যাটাগরির নাম আবশ্যক।') };
          var req = isEdit
            ? apiCall('/categories/' + encodeURIComponent(cat.id), { method: 'PATCH', body: { name: name } })
            : apiCall('/categories', {
                method: 'POST',
                body: { name: name, parent_id: root.querySelector('[data-role="parent"]').value || null }
              });
          return req.then(function () {
            toast(isEdit ? L('Category renamed.', 'ক্যাটাগরির নাম বদলানো হয়েছে।')
                         : L('Category added.', 'ক্যাটাগরি যোগ হয়েছে।'), 'success');
            load();
          });
        }
      });
      if (!isEdit) {
        parentOptions(null, null).then(function (html) {
          var sel = ov.body.querySelector('[data-role="parent"]');
          if (sel) sel.innerHTML = html;
        }).catch(function (err) { toast(errMsg(err), 'error'); });
      }
    }
    function load() {
      if (!s.alive()) return;
      showSkeleton(listEl); pagerEl.innerHTML = '';
      apiCall('/categories' + qs({ q: state.q, page: state.page, per_page: perPage }))
        .then(function (res) {
          if (!s.alive()) return;
          var data = listOf(res, state.page, perPage);
          byId = {};
          data.items.forEach(function (c) { byId[c.id] = c; });
          if (!data.items.length) {
            showEmpty(listEl, state.q
              ? L('No categories match this search.', 'এই খোঁজে কোনো ক্যাটাগরি মিলছে না।')
              : L('No categories yet. Add the first one.', 'এখনো কোনো ক্যাটাগরি নেই। প্রথমটি যোগ করুন।'));
            return;
          }
          var nameOf = function (id) {
            var c = byId[id];
            return c ? (pick(c, ['name', 'title']) || id) : (id || '—');
          };
          var rows = categoryTreeOrder(data.items).map(function (row) {
            var c = row.cat;
            var pid = pick(c, ['parent_id', 'parentId']);
            return '<tr>' +
              '<td style="min-width:200px"><span style="display:inline-block;width:' + (row.depth * 22) + 'px"></span>' +
              (row.depth ? '<span class="adm-muted" aria-hidden="true">↳ </span>' : '') +
              '<span style="font-weight:' + (row.depth ? '400' : '600') + '">' + esc(pick(c, ['name', 'title']) || '—') + '</span></td>' +
              '<td>' + esc(pid ? nameOf(pid) : L('Top level', 'শীর্ষ স্তর')) + '</td>' +
              '<td class="adm-num" style="text-align:right">' + esc(fmtNum(pick(c, ['product_count', 'products_count', 'count']) || 0)) + '</td>' +
              '<td class="adm-num" style="text-align:right">' + esc(fmtNum(pick(c, ['child_count', 'children_count']) != null
                ? pick(c, ['child_count', 'children_count']) : (c._children ? c._children.length : 0))) + '</td>' +
              '<td><div class="adm-actions" style="display:flex;gap:6px;flex-wrap:wrap">' +
              '<button type="button" class="adm-btn adm-btn-ghost" data-action="rename" data-id="' + esc(c.id) + '">' + esc(L('Rename', 'নাম বদলান')) + '</button>' +
              '<button type="button" class="adm-btn adm-btn-danger" data-action="delete" data-id="' + esc(c.id) + '">' + esc(L('Delete', 'মুছুন')) + '</button>' +
              '</div></td></tr>';
          }).join('');
          listEl.innerHTML = tableHtml([
            { label: L('Category', 'ক্যাটাগরি') }, { label: L('Parent', 'প্যারেন্ট') },
            { label: L('Products', 'পণ্য'), num: true }, { label: L('Subcategories', 'সাবক্যাটাগরি'), num: true },
            { label: L('Actions', 'কাজ') }
          ], rows);
          showPager(pagerEl, data.page, data.perPage, data.total, function (pg) { state.page = pg; load(); });
        }).catch(function (err) { if (s.alive()) showError(listEl, err, load); });
    }
    qEl.addEventListener('input', debounce(function () { state.q = qEl.value.trim(); state.page = 1; load(); }, 300));
    s.body.querySelector('[data-role="reset"]').addEventListener('click', function () {
      state = { q: '', page: 1 }; qEl.value = ''; load();
    });
    var addBtn = s.head.querySelector('[data-role="add"]');
    if (!addBtn) { /* shell header dropped actionsHtml — keep the action reachable */
      var wrap = document.createElement('div');
      wrap.className = 'adm-actions';
      wrap.style.cssText = 'display:flex;justify-content:flex-end;margin-bottom:14px';
      wrap.innerHTML = '<button type="button" class="adm-btn adm-btn-primary" data-role="add">' +
        esc(L('Add category', 'ক্যাটাগরি যোগ করুন')) + '</button>';
      s.body.insertBefore(wrap, s.body.firstChild);
      addBtn = wrap.querySelector('[data-role="add"]');
    }
    addBtn.addEventListener('click', function () { categoryForm(L('Add category', 'ক্যাটাগরি যোগ করুন'), null); });
    listEl.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-action]');
      if (!btn) return;
      var c = byId[btn.dataset.id];
      if (!c) return;
      if (btn.dataset.action === 'rename') { categoryForm(L('Rename category', 'ক্যাটাগরির নাম বদলান'), c); return; }
      if (btn.dataset.action === 'delete') {
        var inUse = Number(pick(c, ['product_count', 'products_count', 'count']) || 0);
        confirmDlg({
          title: L('Delete category?', 'ক্যাটাগরি মুছে ফেলবেন?'),
          body: (pick(c, ['name', 'title']) || '') + '. ' + (inUse > 0
            ? L('It currently has ' + fmtNum(inUse) + ' product(s); the server will refuse deletion while it is in use.',
                'এতে এখন ' + fmtNum(inUse) + 'টি পণ্য আছে; ব্যবহৃত থাকলে সার্ভার মুছতে দেবে না।')
            : L('This cannot be undone.', 'এটি ফেরানো যাবে না।')),
          confirmLabel: L('Delete', 'মুছুন'), danger: true
        }).then(function (ok) {
          if (!ok) return;
          setPending(btn, true);
          apiCall('/categories/' + encodeURIComponent(c.id), { method: 'DELETE' })
            .then(function () { toast(L('Category deleted.', 'ক্যাটাগরি মুছে ফেলা হয়েছে।'), 'success'); load(); })
            .catch(function (err) {
              setPending(btn, false);
              /* 409 = still in use; surface the server message verbatim. */
              toast(err && err.status === 409
                ? L('Cannot delete: ', 'মোছা যাচ্ছে না: ') + errMsg(err)
                : errMsg(err), 'error');
            });
        });
      }
    });
    load();
  }

  /* ---------- brands & attributes ---------- */
  function viewBrands(container) {
    var s = scaffold(container, 'products/brands',
      L('Brands & Product Attributes', 'ব্র্যান্ড ও পণ্যের অ্যাট্রিবিউট'),
      L('Brands used by listings, and the attribute keys/values in use.',
        'লিস্টিংয়ে ব্যবহৃত ব্র্যান্ড এবং ব্যবহৃত অ্যাট্রিবিউট কী/মান।'));
    var state = { q: '', page: 1, attrPage: 1 };
    var byName = {};
    s.body.innerHTML =
      '<h3 style="margin:0 0 12px;font-size:16px">' + esc(L('Brands', 'ব্র্যান্ড')) + '</h3>' +
      filterBarHtml(searchInput(L('Search brands…', 'ব্র্যান্ড খুঁজুন…'), '') + resetBtn() +
        '<button type="button" class="adm-btn adm-btn-primary" data-role="add-brand">' +
        esc(L('Add brand', 'ব্র্যান্ড যোগ করুন')) + '</button>') +
      '<div data-role="brands"></div><div data-role="pager"></div>' +
      '<h3 style="margin:26px 0 12px;font-size:16px">' + esc(L('Category attributes (builder)', 'ক্যাটাগরি অ্যাট্রিবিউট (বিল্ডার)')) + '</h3>' +
      '<p class="adm-muted" style="margin:0 0 12px;font-size:13px">' + esc(L('Attributes defined here appear in the seller product form for that category; filterable ones become catalogue filters.', 'এখানে নির্ধারিত অ্যাট্রিবিউট ওই ক্যাটাগরির বিক্রেতা পণ্য ফর্মে দেখা যাবে; ফিল্টারযোগ্যগুলো ক্যাটালগ ফিল্টার হবে।')) + '</p>' +
      filterBarHtml('<select class="adm-select" data-role="attr-category" aria-label="' + esc(L('Category', 'ক্যাটাগরি')) + '"><option value="">' + esc(L('All categories', 'সব ক্যাটাগরি')) + '</option></select>' +
        '<button type="button" class="adm-btn adm-btn-primary" data-role="add-attr">' + esc(L('Add attribute', 'অ্যাট্রিবিউট যোগ করুন')) + '</button>') +
      '<div data-role="attrs"></div><div data-role="attr-pager"></div>';
    var brandsEl = s.body.querySelector('[data-role="brands"]');
    var pagerEl = s.body.querySelector('[data-role="pager"]');
    var attrsEl = s.body.querySelector('[data-role="attrs"]');
    var attrPagerEl = s.body.querySelector('[data-role="attr-pager"]');
    var qEl = s.body.querySelector('[data-role="q"]');

    function loadBrands() {
      if (!s.alive()) return;
      showSkeleton(brandsEl); pagerEl.innerHTML = '';
      apiCall('/brands' + qs({ q: state.q, page: state.page, per_page: PER_PAGE }))
        .then(function (res) {
          if (!s.alive()) return;
          var data = listOf(res, state.page, PER_PAGE);
          byName = {};
          data.items.forEach(function (b) {
            var n = typeof b === 'string' ? b : pick(b, ['name', 'brand', 'title']);
            if (n) byName[n] = b;
          });
          if (!data.items.length) {
            showEmpty(brandsEl, L('No brands found.', 'কোনো ব্র্যান্ড পাওয়া যায়নি।'));
            return;
          }
          brandsEl.innerHTML = tableHtml([
            { label: L('Brand', 'ব্র্যান্ড') }, { label: L('Products', 'পণ্য'), num: true },
            { label: L('Active products', 'সক্রিয় পণ্য'), num: true },
            { label: L('Stores', 'স্টোর'), num: true }, { label: L('Status', 'অবস্থা') },
            { label: L('Actions', 'কাজ') }
          ], data.items.map(function (b) {
            var name = typeof b === 'string' ? b : (pick(b, ['name', 'brand', 'title']) || '—');
            var count = typeof b === 'string' ? null : pick(b, ['product_count', 'products_count', 'count', 'usage_count']);
            var activeCount = typeof b === 'string' ? null : pick(b, ['active_count']);
            var stores = typeof b === 'string' ? null : pick(b, ['store_count', 'stores_count']);
            var registered = typeof b === 'string' ? null : b.registered;
            var statusHtml = registered === true
              ? badgeHtml(Number(activeCount) > 0 ? 'active' : 'registered')
              : (Number(count) > 0
                  ? '<span class="adm-badge">' + esc(L('In use (unregistered)', 'ব্যবহৃত (নিবন্ধিত নয়)')) + '</span>'
                  : '<span class="adm-muted">—</span>');
            if (registered === true && !(Number(activeCount) > 0)) {
              statusHtml = '<span class="adm-badge">' + esc(L('Registered', 'নিবন্ধিত')) + '</span>';
            }
            return '<tr><td style="font-weight:600">' + esc(name) + '</td>' +
              '<td class="adm-num" style="text-align:right">' + esc(count != null ? fmtNum(count) : '—') + '</td>' +
              '<td class="adm-num" style="text-align:right">' + esc(activeCount != null ? fmtNum(activeCount) : '—') + '</td>' +
              '<td class="adm-num" style="text-align:right">' + esc(stores != null ? fmtNum(stores) : '—') + '</td>' +
              '<td>' + statusHtml + '</td>' +
              '<td><div class="adm-actions" style="display:flex;gap:6px;flex-wrap:wrap">' +
              '<button type="button" class="adm-btn adm-btn-ghost" data-brand-action="rename" data-name="' + esc(name) + '">' + esc(L('Rename', 'নাম বদলান')) + '</button>' +
              '<button type="button" class="adm-btn adm-btn-danger" data-brand-action="delete" data-name="' + esc(name) + '">' + esc(L('Delete', 'মুছুন')) + '</button>' +
              '</div></td></tr>';
          }).join(''));
          showPager(pagerEl, data.page, data.perPage, data.total, function (pg) { state.page = pg; loadBrands(); });
        }).catch(function (err) { if (s.alive()) showError(brandsEl, err, loadBrands); });
    }
    var attrById = {};
    var attrCategories = [];
    function loadAttrCategories() {
      return apiCall('/categories' + qs({ page: 1, per_page: 200 })).then(function (res) {
        attrCategories = listOf(res, 1, 200).items;
        var sel = s.body.querySelector('[data-role="attr-category"]');
        if (sel) {
          var keep = sel.value;
          sel.innerHTML = '<option value="">' + esc(L('All categories', 'সব ক্যাটাগরি')) + '</option>' +
            attrCategories.map(function (c) {
              return '<option value="' + esc(c.id) + '">' + esc(pick(c, ['name', 'title']) || c.id) + '</option>';
            }).join('');
          sel.value = keep;
        }
      }).catch(function () { /* filter stays "all categories" */ });
    }
    function categoryNameOf(id) {
      var c = attrCategories.find(function (x) { return String(x.id) === String(id); });
      return c ? (pick(c, ['name', 'title']) || id) : (id || '—');
    }
    function loadAttrs() {
      if (!s.alive()) return;
      showSkeleton(attrsEl); attrPagerEl.innerHTML = '';
      var catSel = s.body.querySelector('[data-role="attr-category"]');
      var category = catSel ? catSel.value : '';
      apiCall('/category-attributes' + qs({ category: category, category_id: category, page: state.attrPage, per_page: 100 }))
        .then(function (res) {
          if (!s.alive()) return;
          var attrData = listOf(res, state.attrPage, 100);
          var items = attrData.items;
          attrById = {};
          items.forEach(function (a) { attrById[a.id] = a; });
          if (!items.length) {
            showEmpty(attrsEl, L('No category attributes defined yet. Add the first one — sellers will see it in the product form for that category.',
              'এখনো কোনো ক্যাটাগরি অ্যাট্রিবিউট নির্ধারণ করা হয়নি। প্রথমটি যোগ করুন — বিক্রেতারা ওই ক্যাটাগরির পণ্য ফর্মে এটি দেখবেন।'));
            return;
          }
          attrsEl.innerHTML = tableHtml([
            { label: L('Attribute', 'অ্যাট্রিবিউট') }, { label: L('Category', 'ক্যাটাগরি') },
            { label: L('Type', 'ধরন') }, { label: L('Required', 'আবশ্যক') },
            { label: L('Filterable', 'ফিল্টারযোগ্য') }, { label: L('Options', 'অপশন') },
            { label: L('Actions', 'কাজ') }
          ], items.map(function (a) {
            var options = Array.isArray(a.options) ? a.options : [];
            var chips = options.map(function (o) {
              var label = typeof o === 'string' ? o : (o.value_en || o.value || '');
              return '<span class="adm-chip" style="display:inline-block;margin:0 6px 6px 0">' + esc(label) + '</span>';
            }).join('');
            return '<tr><td style="font-weight:600">' + esc(a.label_en || a.code || '—') +
              (a.label_bn ? '<div class="adm-muted" style="font-size:12px">' + esc(a.label_bn) + '</div>' : '') +
              '<div class="adm-muted" style="font-size:12px">' + esc(a.code || '') + (a.unit ? ' · ' + esc(a.unit) : '') + '</div></td>' +
              '<td>' + esc(categoryNameOf(a.category_id || a.category)) + '</td>' +
              '<td>' + esc(a.input_type || a.type || 'text') + '</td>' +
              '<td>' + (a.required ? badgeHtml('active') : '<span class="adm-muted">—</span>') + '</td>' +
              '<td>' + (a.filterable ? badgeHtml('active') : '<span class="adm-muted">—</span>') + '</td>' +
              '<td>' + (chips || '<span class="adm-muted">—</span>') + '</td>' +
              '<td><div class="adm-actions" style="display:flex;gap:6px;flex-wrap:wrap">' +
              '<button type="button" class="adm-btn adm-btn-ghost" data-attr-action="edit" data-id="' + esc(a.id) + '">' + esc(L('Edit', 'সম্পাদনা')) + '</button>' +
              '<button type="button" class="adm-btn adm-btn-danger" data-attr-action="delete" data-id="' + esc(a.id) + '">' + esc(L('Delete', 'মুছুন')) + '</button>' +
              '</div></td></tr>';
          }).join(''));
          showPager(attrPagerEl, attrData.page, 100, attrData.total, function (pg) { state.attrPage = pg; loadAttrs(); });
        }).catch(function (err) { if (s.alive()) showError(attrsEl, err, loadAttrs); });
    }
    function attrForm(attr) {
      var isEdit = !!attr;
      var optionsText = (attr && Array.isArray(attr.options) ? attr.options : []).map(function (o) {
        if (typeof o === 'string') return o;
        return (o.value_en || o.value || '') + (o.value_bn && o.value_bn !== o.value_en ? ' | ' + o.value_bn : '');
      }).join('\n');
      var field = function (label, inner) {
        return '<label style="display:block;font-size:13px;font-weight:600;margin:12px 0 6px">' + esc(label) + '</label>' + inner;
      };
      var input = function (role, value, extra) {
        return '<input type="text" class="adm-input" data-role="' + role + '" value="' + esc(value || '') +
          '" style="width:100%;box-sizing:border-box" ' + (extra || '') + '>';
      };
      formModal({
        title: isEdit ? L('Edit attribute', 'অ্যাট্রিবিউট সম্পাদনা করুন') : L('Add attribute', 'অ্যাট্রিবিউট যোগ করুন'),
        confirmLabel: isEdit ? L('Save attribute', 'অ্যাট্রিবিউট সংরক্ষণ করুন') : L('Add attribute', 'অ্যাট্রিবিউট যোগ করুন'),
        fieldsHtml:
          field(L('Category', 'ক্যাটাগরি') + ' *',
            '<select class="adm-select" data-role="attr-cat" style="width:100%;box-sizing:border-box">' +
            '<option value="">' + esc(L('Choose a category', 'একটি ক্যাটাগরি বেছে নিন')) + '</option>' +
            attrCategories.map(function (c) {
              return '<option value="' + esc(c.id) + '"' +
                (attr && String(attr.category_id || attr.category) === String(c.id) ? ' selected' : '') + '>' +
                esc(pick(c, ['name', 'title']) || c.id) + '</option>';
            }).join('') + '</select>') +
          field(L('Code (used in filters, e.g. fabric)', 'কোড (ফিল্টারে ব্যবহৃত, যেমন fabric)') + ' *',
            input('attr-code', attr && attr.code, 'maxlength="60" placeholder="fabric"')) +
          field(L('Label (English)', 'লেবেল (ইংরেজি)') + ' *', input('attr-label-en', attr && attr.label_en, 'maxlength="120"')) +
          field(L('Label (Bangla)', 'লেবেল (বাংলা)'), input('attr-label-bn', attr && attr.label_bn, 'maxlength="120"')) +
          field(L('Input type', 'ইনপুটের ধরন'),
            '<select class="adm-select" data-role="attr-type" style="width:100%;box-sizing:border-box">' +
            ['select', 'multiselect', 'text', 'number', 'boolean'].map(function (tp) {
              return '<option value="' + tp + '"' + (attr && (attr.input_type || attr.type) === tp ? ' selected' : '') + '>' + tp + '</option>';
            }).join('') + '</select>') +
          field(L('Unit (optional, e.g. cm, kg)', 'একক (ঐচ্ছিক, যেমন cm, kg)'), input('attr-unit', attr && attr.unit, 'maxlength="20"')) +
          field(L('Options — one per line, "English | Bangla"', 'অপশন — প্রতি লাইনে একটি, "English | বাংলা"'),
            '<textarea class="adm-input" data-role="attr-options" rows="5" style="width:100%;box-sizing:border-box" placeholder="Cotton | সুতি\nPolyester | পলিয়েস্টার">' + esc(optionsText) + '</textarea>') +
          '<label style="display:flex;gap:8px;align-items:center;margin-top:14px;font-size:13px;font-weight:600">' +
          '<input type="checkbox" data-role="attr-required"' + (attr && attr.required ? ' checked' : '') + '> ' +
          esc(L('Required in the seller form', 'বিক্রেতা ফর্মে আবশ্যক')) + '</label>' +
          '<label style="display:flex;gap:8px;align-items:center;margin-top:10px;font-size:13px;font-weight:600">' +
          '<input type="checkbox" data-role="attr-filterable"' + (attr && attr.filterable ? ' checked' : '') + '> ' +
          esc(L('Filterable in the catalogue', 'ক্যাটালগে ফিল্টারযোগ্য')) + '</label>',
        onSubmit: function (root) {
          var val = function (role) { return root.querySelector('[data-role="' + role + '"]').value.trim(); };
          var categoryId = val('attr-cat');
          var code = val('attr-code').toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
          var labelEn = val('attr-label-en');
          if (!categoryId) throw { validation: L('Choose a category.', 'একটি ক্যাটাগরি বেছে নিন।') };
          if (!code) throw { validation: L('An attribute code is required.', 'অ্যাট্রিবিউট কোড আবশ্যক।') };
          if (!labelEn) throw { validation: L('An English label is required.', 'ইংরেজি লেবেল আবশ্যক।') };
          var inputType = val('attr-type');
          var options = val('attr-options').split(/\r?\n/).map(function (line) {
            var parts = line.split('|').map(function (x) { return x.trim(); });
            return parts[0] ? { value_en: parts[0], value_bn: parts[1] || parts[0] } : null;
          }).filter(Boolean);
          if ((inputType === 'select' || inputType === 'multiselect') && !options.length)
            throw { validation: L('Select attributes need at least one option.', 'সিলেক্ট অ্যাট্রিবিউটে কমপক্ষে একটি অপশন লাগবে।') };
          var body = {
            category_id: categoryId, code: code,
            label_en: labelEn, label_bn: val('attr-label-bn') || labelEn,
            input_type: inputType, unit: val('attr-unit') || null,
            required: root.querySelector('[data-role="attr-required"]').checked,
            filterable: root.querySelector('[data-role="attr-filterable"]').checked,
            options: options
          };
          var req = isEdit
            ? apiCall('/category-attributes/' + encodeURIComponent(attr.id), { method: 'PUT', body: body })
            : apiCall('/category-attributes', { method: 'POST', body: body });
          return req.then(function () {
            toast(isEdit ? L('Attribute saved.', 'অ্যাট্রিবিউট সংরক্ষিত হয়েছে।') : L('Attribute added.', 'অ্যাট্রিবিউট যোগ হয়েছে।'), 'success');
            loadAttrs();
          });
        }
      });
    }
    s.body.querySelector('[data-role="add-attr"]').addEventListener('click', function () { attrForm(null); });
    s.body.querySelector('[data-role="attr-category"]').addEventListener('change', function () {
      state.attrPage = 1; loadAttrs();
    });
    attrsEl.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-attr-action]');
      if (!btn) return;
      var attr = attrById[btn.dataset.id];
      if (!attr) return;
      if (btn.dataset.attrAction === 'edit') { attrForm(attr); return; }
      confirmDlg({
        title: L('Delete attribute?', 'অ্যাট্রিবিউট মুছে ফেলবেন?'),
        body: (attr.label_en || attr.code || '') + '. ' + L('Sellers will no longer see it in the product form. This cannot be undone.',
          'বিক্রেতারা পণ্য ফর্মে এটি আর দেখবেন না। এটি ফেরানো যাবে না।'),
        confirmLabel: L('Delete', 'মুছুন'), danger: true
      }).then(function (ok) {
        if (!ok) return;
        setPending(btn, true);
        apiCall('/category-attributes/' + encodeURIComponent(attr.id), { method: 'DELETE' })
          .then(function () { toast(L('Attribute deleted.', 'অ্যাট্রিবিউট মুছে ফেলা হয়েছে।'), 'success'); loadAttrs(); })
          .catch(function (err) { setPending(btn, false); toast(errMsg(err), 'error'); });
      });
    });
    qEl.addEventListener('input', debounce(function () { state.q = qEl.value.trim(); state.page = 1; loadBrands(); }, 300));
    s.body.querySelector('[data-role="reset"]').addEventListener('click', function () {
      state.q = ''; state.page = 1; qEl.value = ''; loadBrands();
    });
    function brandForm(title, oldName) {
      formModal({
        title: title,
        confirmLabel: oldName ? L('Rename brand', 'ব্র্যান্ডের নাম বদলান') : L('Add brand', 'ব্র্যান্ড যোগ করুন'),
        fieldsHtml:
          '<label style="display:block;font-size:13px;font-weight:600;margin-bottom:6px">' + esc(L('Brand name', 'ব্র্যান্ডের নাম')) + ' *</label>' +
          '<input type="text" class="adm-input" data-role="brand-name" value="' + esc(oldName || '') +
          '" style="width:100%;box-sizing:border-box" maxlength="120">',
        onSubmit: function (root) {
          var name = root.querySelector('[data-role="brand-name"]').value.trim();
          if (!name) throw { validation: L('Brand name is required.', 'ব্র্যান্ডের নাম আবশ্যক।') };
          var req = oldName
            ? apiCall('/brands/rename', { method: 'POST', body: { old_name: oldName, new_name: name } })
            : apiCall('/brands', { method: 'POST', body: { name: name } });
          return req.then(function () {
            toast(oldName ? L('Brand renamed.', 'ব্র্যান্ডের নাম বদলানো হয়েছে।')
                          : L('Brand added.', 'ব্র্যান্ড যোগ হয়েছে।'), 'success');
            loadBrands();
          });
        }
      });
    }
    s.body.querySelector('[data-role="add-brand"]').addEventListener('click', function () {
      brandForm(L('Add brand', 'ব্র্যান্ড যোগ করুন'), null);
    });
    brandsEl.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-brand-action]');
      if (!btn) return;
      var name = btn.dataset.name;
      if (btn.dataset.brandAction === 'rename') { brandForm(L('Rename brand', 'ব্র্যান্ডের নাম বদলান'), name); return; }
      var b = byName[name] || {};
      var count = Number(pick(b, ['product_count', 'count']) || 0);
      confirmDlg({
        title: L('Delete brand?', 'ব্র্যান্ড মুছে ফেলবেন?'),
        body: name + '. ' + (count > 0
          ? L('It is used by ' + fmtNum(count) + ' product(s); the server may refuse deletion while it is in use.',
              'এটি ' + fmtNum(count) + 'টি পণ্যে ব্যবহৃত; ব্যবহৃত থাকলে সার্ভার মুছতে অস্বীকার করতে পারে।')
          : L('This cannot be undone.', 'এটি ফেরানো যাবে না।')),
        confirmLabel: L('Delete', 'মুছুন'), danger: true
      }).then(function (ok) {
        if (!ok) return;
        setPending(btn, true);
        apiCall('/brands' + qs({ name: name }), { method: 'DELETE' })
          .then(function () { toast(L('Brand deleted.', 'ব্র্যান্ড মুছে ফেলা হয়েছে।'), 'success'); loadBrands(); })
          .catch(function (err) { setPending(btn, false); toast(errMsg(err), 'error'); });
      });
    });
    loadBrands();
    void loadAttrCategories().then(loadAttrs);
  }

  /* ---------- IPR reports ---------- */
  var IPR_STATUSES = ['received', 'under_review', 'action_taken', 'rejected', 'closed'];
  var IPR_NEXT = {
    received: ['under_review', 'rejected', 'closed'],
    under_review: ['action_taken', 'rejected', 'closed']
  };
  function openReportDrawer(report, onChanged) {
    var id = pick(report, ['id', 'ref', 'reference']);
    var ov = openOverlay('drawer', L('IPR report', 'IPR রিপোর্ট') + (report.ref ? ' ' + report.ref : ''));
    function render(r) {
      var status = r.status || 'received';
      var nexts = IPR_NEXT[status] || [];
      var html = fieldGrid([
        [L('Reference', 'রেফারেন্স'), pick(r, ['ref', 'reference', 'id']), esc(pick(r, ['ref', 'reference', 'id']) || '')],
        [L('Status', 'অবস্থা'), status, badgeHtml(status)],
        [L('Product', 'পণ্য'), pick(r, ['product_name', 'product_title', 'product_id']),
          esc(pick(r, ['product_name', 'product_title', 'product_id']) || '')],
        [L('Store', 'স্টোর'), pick(r, ['store_name', 'store_id']), esc(pick(r, ['store_name', 'store_id']) || '')],
        [L('Reporter', 'রিপোর্টকারী'), pick(r, ['reporter_name', 'reporter_email', 'reporter']),
          esc(pick(r, ['reporter_name', 'reporter_email', 'reporter']) || '')],
        [L('Type', 'ধরন'), pick(r, ['type', 'report_type', 'category']), esc(pick(r, ['type', 'report_type', 'category']) || '')],
        [L('Filed', 'দাখিল'), pick(r, ['created_at']), esc(fmtDate(pick(r, ['created_at'])))]
      ]);
      var detail = pick(r, ['details', 'description', 'reason', 'message', 'claim']);
      if (detail) html += '<h4 style="margin:0 0 6px">' + esc(L('Claim details', 'দাবির বিবরণ')) + '</h4>' +
        '<p class="adm-muted" style="margin:0 0 16px;white-space:pre-wrap">' + esc(detail) + '</p>';
      var link = pick(r, ['evidence_url', 'url', 'link']);
      if (link) html += '<p style="margin:0 0 16px"><a href="' + esc(link) + '" target="_blank" rel="noopener noreferrer">' +
        esc(L('Evidence link', 'প্রমাণের লিংক')) + '</a></p>';
      html += extraFields(r, ['id', 'ref', 'reference', 'status', 'product_name', 'product_title', 'product_id',
        'store_name', 'store_id', 'reporter_name', 'reporter_email', 'reporter', 'type', 'report_type',
        'category', 'created_at', 'details', 'description', 'reason', 'message', 'claim', 'evidence_url', 'url', 'link']);
      if (!nexts.length) {
        html += noteBanner(L('This report is in a final state and cannot be changed.', 'এই রিপোর্ট চূড়ান্ত অবস্থায় আছে, বদলানো যাবে না।'));
      } else {
        html += '<div style="border-top:1px solid #eee5e0;padding-top:16px">' +
          '<label style="display:block;font-size:13px;font-weight:600;margin-bottom:6px">' + esc(L('Decision', 'সিদ্ধান্ত')) + '</label>' +
          '<select class="adm-select" data-role="next-status" style="width:100%;box-sizing:border-box;margin-bottom:14px">' +
          nexts.map(function (n) { return '<option value="' + esc(n) + '">' + esc(statusLabel(n)) + '</option>'; }).join('') +
          '</select>' + reasonField(true, L('Why this decision? Recorded for audit.', 'কেন এই সিদ্ধান্ত? অডিটের জন্য সংরক্ষিত হবে।')) +
          '<div class="adm-actions" style="display:flex;justify-content:flex-end;margin-top:16px">' +
          '<button type="button" class="adm-btn adm-btn-primary" data-role="apply">' + esc(L('Apply decision', 'সিদ্ধান্ত প্রয়োগ করুন')) + '</button></div></div>';
      }
      ov.body.innerHTML = html;
      var applyBtn = ov.body.querySelector('[data-role="apply"]');
      if (applyBtn) applyBtn.addEventListener('click', function () {
        var next = ov.body.querySelector('[data-role="next-status"]').value;
        var reasonEl = ov.body.querySelector('[data-role="reason"]');
        var reason = reasonEl.value.trim();
        if (!reason) { toast(L('A reason is required.', 'কারণ দেওয়া আবশ্যক।'), 'error'); reasonEl.focus(); return; }
        confirmDlg({
          title: L('Apply this decision?', 'এই সিদ্ধান্ত প্রয়োগ করবেন?'),
          body: statusLabel(status) + ' → ' + statusLabel(next) + '. ' +
            (IPR_NEXT[next] ? '' : L('This is a final state.', 'এটি চূড়ান্ত অবস্থা।')),
          confirmLabel: L('Apply', 'প্রয়োগ করুন'),
          danger: next === 'action_taken' || next === 'rejected'
        }).then(function (ok) {
          if (!ok) return;
          setPending(applyBtn, true);
          apiCall('/ipr-reports/' + encodeURIComponent(id), {
            method: 'PATCH', body: { status: next, reason: reason }
          }).then(function () {
            toast(L('Report updated.', 'রিপোর্ট হালনাগাদ হয়েছে।'), 'success');
            r.status = next;
            render(r);
            if (onChanged) onChanged();
          }).catch(function (err) { setPending(applyBtn, false); toast(errMsg(err), 'error'); });
        });
      });
    }
    render(report);
  }
  function viewReports(container) {
    var s = scaffold(container, 'products/reports',
      L('Product Reports & Complaints', 'পণ্যের রিপোর্ট ও অভিযোগ'),
      L('Intellectual-property (IPR) reports filed against listings.',
        'লিস্টিংয়ের বিরুদ্ধে দাখিল করা মেধাস্বত্ব (IPR) রিপোর্ট।'));
    var state = { status: '', page: 1 };
    s.body.innerHTML =
      filterBarHtml(
        '<select class="adm-select" data-role="status" aria-label="' + esc(L('Status', 'অবস্থা')) + '">' +
        '<option value="">' + esc(L('All statuses', 'সব অবস্থা')) + '</option>' +
        IPR_STATUSES.map(function (st) { return '<option value="' + st + '">' + esc(statusLabel(st)) + '</option>'; }).join('') +
        '</select>' + resetBtn()) +
      '<div data-role="list"></div><div data-role="pager"></div>';
    var listEl = s.body.querySelector('[data-role="list"]');
    var pagerEl = s.body.querySelector('[data-role="pager"]');
    var statusEl = s.body.querySelector('[data-role="status"]');
    var byId = {};
    function load() {
      if (!s.alive()) return;
      showSkeleton(listEl); pagerEl.innerHTML = '';
      apiCall('/ipr-reports' + qs({ status: state.status, page: state.page, per_page: PER_PAGE }))
        .then(function (res) {
          if (!s.alive()) return;
          var data = listOf(res, state.page, PER_PAGE);
          byId = {};
          data.items.forEach(function (r) { byId[pick(r, ['id', 'ref', 'reference'])] = r; });
          if (!data.items.length) {
            showEmpty(listEl, L('No IPR reports in this state.', 'এই অবস্থায় কোনো IPR রিপোর্ট নেই।'));
            return;
          }
          listEl.innerHTML = tableHtml([
            { label: L('Reference', 'রেফারেন্স') }, { label: L('Product', 'পণ্য') },
            { label: L('Reporter', 'রিপোর্টকারী') }, { label: L('Type', 'ধরন') },
            { label: L('Status', 'অবস্থা') }, { label: L('Filed', 'দাখিল') }, { label: L('Actions', 'কাজ') }
          ], data.items.map(function (r) {
            var id = pick(r, ['id', 'ref', 'reference']);
            return '<tr><td style="white-space:nowrap;font-weight:600">' + esc(pick(r, ['ref', 'reference', 'id']) || '—') + '</td>' +
              '<td style="min-width:160px">' + esc(pick(r, ['product_name', 'product_title', 'product_id']) || '—') + '</td>' +
              '<td>' + esc(pick(r, ['reporter_name', 'reporter_email', 'reporter']) || '—') + '</td>' +
              '<td>' + esc(pick(r, ['type', 'report_type', 'category']) || '—') + '</td>' +
              '<td>' + badgeHtml(r.status) + '</td>' +
              '<td style="white-space:nowrap">' + esc(fmtDate(pick(r, ['created_at']))) + '</td>' +
              '<td><button type="button" class="adm-btn adm-btn-ghost" data-action="view" data-id="' + esc(id) + '">' +
              esc(L('Review', 'পর্যালোচনা')) + '</button></td></tr>';
          }).join(''));
          showPager(pagerEl, data.page, data.perPage, data.total, function (pg) { state.page = pg; load(); });
        }).catch(function (err) { if (s.alive()) showError(listEl, err, load); });
    }
    statusEl.addEventListener('change', function () { state.status = statusEl.value; state.page = 1; load(); });
    s.body.querySelector('[data-role="reset"]').addEventListener('click', function () {
      state = { status: '', page: 1 }; statusEl.value = ''; load();
    });
    listEl.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-action="view"]');
      if (btn && byId[btn.dataset.id]) openReportDrawer(byId[btn.dataset.id], load);
    });
    load();
  }

  /* ---------- registration (wait for shell if script order differs) ---------- */
  function registerAll() {
    var a = A();
    a.register('products/all', viewProductsAll);
    a.register('products/moderation', viewModeration);
    a.register('products/categories', viewCategories);
    a.register('products/brands', viewBrands);
    a.register('products/attributes', viewBrands);
    a.register('products/qc', viewModeration);
    a.register('products/reports', viewReports);
  }
  if (window.NookAdmin && window.NookAdmin.register) registerAll();
  else {
    var tries = 0;
    var timer = setInterval(function () {
      if (window.NookAdmin && window.NookAdmin.register) { clearInterval(timer); registerAll(); }
      else if (++tries > 100) clearInterval(timer);
    }, 50);
  }
})();
