/* Nook Admin — Order Management views (admin-orders.js)
   Registers: orders/all, orders/seller-wise, orders/fulfillment,
   orders/shipping, orders/cancellations, orders/refunds on window.NookAdmin.
   Backend: /api/v1/admin/* (admin-only).
   Order statuses/transitions are the REAL backend rules
   (models/seller.rs allowed_transition):
     placed -> confirmed | shipped | cancelled
     confirmed -> shipped | cancelled
     shipped -> delivered ; delivered -> completed
     completed / cancelled are final.
   Dispute types/statuses are real (migration 003):
     type: return | refund | not_received | damaged
     status: open | waiting_seller | escalated | resolved | closed
   Honesty rules: no courier integration exists — carrier/tracking are
   manually entered fields only, never live scans. No payment gateway —
   a recorded refund does NOT move money and is labelled record-only. */
(function () {
  'use strict';

  var BASE = '/api/v1/admin';
  var PER_PAGE = 20;
  var instanceSeq = 0;

  var ORDER_STATUSES = ['placed', 'confirmed', 'shipped', 'delivered', 'completed', 'cancelled'];
  var ORDER_NEXT = {
    placed: ['confirmed', 'shipped', 'cancelled'],
    confirmed: ['shipped', 'cancelled'],
    shipped: ['delivered'],
    delivered: ['completed'],
    completed: [],
    cancelled: []
  };
  var DISPUTE_STATUSES = ['open', 'waiting_seller', 'escalated', 'resolved', 'closed'];
  var DISPUTE_TYPES = ['return', 'refund', 'not_received', 'damaged'];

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
  function statusLabel(s) {
    var map = {
      placed: ['Placed', 'অর্ডার হয়েছে'], confirmed: ['Confirmed', 'নিশ্চিত'],
      shipped: ['Shipped', 'পাঠানো হয়েছে'], delivered: ['Delivered', 'ডেলিভারি হয়েছে'],
      completed: ['Completed', 'সম্পন্ন'], cancelled: ['Cancelled', 'বাতিল'],
      open: ['Open', 'খোলা'], waiting_seller: ['Waiting for seller', 'সেলারের অপেক্ষায়'],
      escalated: ['Escalated', 'এসকেলেটেড'], resolved: ['Resolved', 'সমাধান হয়েছে'],
      closed: ['Closed', 'বন্ধ'],
      return: ['Return', 'ফেরত'], refund: ['Refund', 'রিফান্ড'],
      not_received: ['Not received', 'পৌঁছায়নি'], damaged: ['Damaged', 'ক্ষতিগ্রস্ত'],
      awaiting_goods: ['Awaiting returned goods', 'ফেরত পণ্যের অপেক্ষায়'],
      replacement_created: ['Replacement created', 'বদলি তৈরি হয়েছে'],
      goods_received: ['Goods received', 'পণ্য পাওয়া গেছে'],
      cod: ['Cash on delivery', 'ক্যাশ অন ডেলিভারি'],
      on_time: ['On time', 'সময়মতো'], at_risk: ['At risk', 'ঝুঁকিতে'],
      breached: ['SLA breached', 'SLA ভঙ্গ'], late: ['Late', 'দেরি'],
      overdue: ['Overdue', 'মেয়াদোত্তীর্ণ'], within_sla: ['Within SLA', 'SLA-এর মধ্যে']
    };
    var m = map[s];
    return m ? L(m[0], m[1]) : String(s || '').replace(/_/g, ' ');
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
  function navigate(route) {
    var a = A();
    if (a.navigate) { a.navigate(route); return; }
    window.location.hash = '#/' + route;
  }
  function maskPhone(phone) {
    if (!phone) return '—';
    var p = String(phone);
    if (p.length <= 7) return p.slice(0, 2) + '***';
    return p.slice(0, 5) + '***' + p.slice(-2);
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
        return '<th scope="col"' + (h.num ? ' class="adm-num"' : '') +
          ' style="text-align:' + (h.num ? 'right' : 'left') + ';white-space:nowrap">' + esc(h.label) + '</th>';
      }).join('') +
      '</tr></thead><tbody>' + rowsHtml + '</tbody></table></div></div>';
  }
  function filterBarHtml(inner) {
    return '<div class="adm-filterbar" style="display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-bottom:14px">' + inner + '</div>';
  }
  function searchInput(placeholder) {
    return '<input type="search" class="adm-input" data-role="q" placeholder="' + esc(placeholder) +
      '" aria-label="' + esc(placeholder) + '" style="flex:1 1 220px;min-width:180px">';
  }
  function statusSelect(statuses, value, allLabel) {
    return '<select class="adm-select" data-role="status" aria-label="' + esc(L('Status', 'অবস্থা')) + '">' +
      '<option value="">' + esc(allLabel || L('All statuses', 'সব অবস্থা')) + '</option>' +
      statuses.map(function (st) {
        return '<option value="' + st + '"' + (st === value ? ' selected' : '') + '>' + esc(statusLabel(st)) + '</option>';
      }).join('') + '</select>';
  }
  function resetBtn() {
    return '<button type="button" class="adm-btn adm-btn-ghost" data-role="reset">' + esc(L('Reset', 'রিসেট')) + '</button>';
  }
  function noteBanner(text, danger) {
    return '<div class="adm-panel" role="note" style="padding:12px 16px;margin-bottom:14px;border-left:3px solid ' +
      (danger ? '#c62828' : '#F45116') + '">' +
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
        ? 'width:min(560px,100vw);height:100%;padding:20px;box-sizing:border-box'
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
    panel.querySelector('[data-role="close"]').focus();
    return {
      body: panel.querySelector('[data-role="body"]'), panel: panel, close: close,
      setTitle: function (t) { panel.querySelector('[data-role="title"]').textContent = t; panel.setAttribute('aria-label', t); }
    };
  }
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
      esc(placeholder || L('Recorded in the order history for audit.', 'অডিটের জন্য অর্ডার হিস্ট্রিতে সংরক্ষিত হবে।')) + '"></textarea>';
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
  function sectionTitle(text) {
    return '<h4 style="margin:20px 0 10px;font-size:15px">' + esc(text) + '</h4>';
  }

  /* ---------- orders ---------- */
  function orderBuyer(o) {
    return pick(o, ['buyer_name', 'user_name', 'customer_name', 'recipient']) ||
      (o.buyer && pick(o.buyer, ['name', 'email'])) || '—';
  }
  function orderStore(o) {
    return pick(o, ['store_name', 'seller_name']) || (o.store && pick(o.store, ['name', 'store_name'])) || '—';
  }
  function orderItemCount(o) {
    var n = pick(o, ['item_count', 'items_count', 'total_items']);
    if (n != null) return n;
    if (Array.isArray(o.items)) {
      return o.items.reduce(function (sum, it) { return sum + Number(it.qty || it.quantity || 1); }, 0);
    }
    return null;
  }
  function orderPayment(o) {
    var method = pick(o, ['payment_method', 'payment']);
    var state = pick(o, ['payment_status', 'payment_state']);
    if (method && state) return statusLabel(method) + ' · ' + statusLabel(state);
    if (method) return statusLabel(method);
    if (state) return statusLabel(state);
    return '—';
  }
  function orderDate(o) { return pick(o, ['placed_at', 'created_at', 'ordered_at']); }
  function orderRow(o, actionsHtml, extraCells) {
    var count = orderItemCount(o);
    return '<tr>' +
      '<td style="white-space:nowrap;font-weight:600">' + esc(pick(o, ['order_number', 'number']) || o.id || '—') + '</td>' +
      '<td>' + esc(orderBuyer(o)) + '</td>' +
      '<td>' + esc(orderStore(o)) + '</td>' +
      '<td class="adm-num" style="text-align:right">' + esc(count != null ? fmtNum(count) : '—') + '</td>' +
      '<td class="adm-num" style="text-align:right;white-space:nowrap">' + esc(fmtTk(pick(o, ['total', 'grand_total']) || 0)) + '</td>' +
      '<td>' + esc(orderPayment(o)) + '</td>' +
      '<td>' + badgeHtml(o.status) +
      (o.sla_status ? '<div style="margin-top:4px">' + badgeHtml(o.sla_status) +
        (o.age_hours != null ? ' <span class="adm-muted" style="font-size:12px">' +
          esc(fmtNum(Math.round(Number(o.age_hours) * 10) / 10)) + ' ' + esc(L('hrs old', 'ঘণ্টা পুরনো')) + '</span>' : '') +
        '</div>' : '') + '</td>' +
      (extraCells || '') +
      '<td style="white-space:nowrap">' + esc(fmtDate(orderDate(o))) + '</td>' +
      '<td><div class="adm-actions" style="display:flex;gap:6px;flex-wrap:wrap">' + actionsHtml + '</div></td></tr>';
  }
  function orderHeaders(extra) {
    var base = [
      { label: L('Order', 'অর্ডার') }, { label: L('Buyer', 'ক্রেতা') }, { label: L('Store', 'স্টোর') },
      { label: L('Items', 'আইটেম'), num: true }, { label: L('Total', 'মোট'), num: true },
      { label: L('Payment', 'পেমেন্ট') }, { label: L('Status', 'অবস্থা') }
    ];
    return base.concat(extra || []).concat([
      { label: L('Date', 'তারিখ') }, { label: L('Actions', 'কাজ') }
    ]);
  }
  function viewBtn(id) {
    return '<button type="button" class="adm-btn adm-btn-ghost" data-action="view" data-id="' + esc(id) + '">' +
      esc(L('View', 'দেখুন')) + '</button>';
  }

  function setOrderStatus(order, nextStatus, reason) {
    if (!reason) return Promise.reject(new Error(L('A reason is required.', 'কারণ দেওয়া আবশ্যক।')));
    return apiCall('/orders/' + encodeURIComponent(order.id) + '/status', {
      method: 'PATCH', body: { status: nextStatus, reason: reason }
    });
  }
  /* Status transition dialog. The backend requires a reason for EVERY
     transition; it is recorded in the order status history. */
  function orderStatusDialog(order, nextStatus, onDone) {
    var isCancel = nextStatus === 'cancelled';
    formModal({
      title: L('Change order status', 'অর্ডারের অবস্থা বদলান'),
      bodyText: (pick(order, ['order_number']) || order.id) + ': ' +
        statusLabel(order.status) + ' → ' + statusLabel(nextStatus) + '. ' +
        (isCancel
          ? L('Cancelling restores stock and refunds spent coins in the backend. This cannot be undone.',
              'বাতিল করলে ব্যাকএন্ডে স্টক ফিরবে ও খরচ করা কয়েন ফেরত যাবে। এটি ফেরানো যাবে না।')
          : L('The buyer and seller will see the new status.', 'ক্রেতা ও সেলার নতুন অবস্থা দেখতে পাবেন।')),
      danger: isCancel,
      confirmLabel: isCancel ? L('Cancel order', 'অর্ডার বাতিল করুন') : L('Mark as', 'হিসেবে চিহ্নিত করুন') + ' ' + statusLabel(nextStatus),
      fieldsHtml: reasonField(true),
      onSubmit: function (root) {
        var reason = readReason(root, true);
        return setOrderStatus(order, nextStatus, reason).then(function () {
          toast(L('Order is now', 'অর্ডার এখন') + ' ' + statusLabel(nextStatus) + '.', 'success');
          if (onDone) onDone();
        });
      }
    });
  }
  function shippingDialog(order, onDone) {
    formModal({
      title: L('Edit shipping details', 'শিপিং তথ্য সম্পাদনা করুন'),
      bodyText: (pick(order, ['order_number']) || order.id) + ' — ' +
        L('Carrier and tracking are typed in manually. Nook has no courier integration, so this does not fetch live tracking.',
          'ক্যারিয়ার ও ট্র্যাকিং হাতে লিখতে হয়। Nook-এর কোনো কুরিয়ার ইন্টিগ্রেশন নেই, তাই লাইভ ট্র্যাকিং আসবে না।'),
      confirmLabel: L('Save shipping', 'শিপিং সংরক্ষণ করুন'),
      fieldsHtml:
        '<label style="display:block;font-size:13px;font-weight:600;margin-bottom:6px">' + esc(L('Carrier', 'ক্যারিয়ার')) + '</label>' +
        '<input type="text" class="adm-input" data-role="carrier" value="' + esc(pick(order, ['carrier']) || '') +
        '" style="width:100%;box-sizing:border-box;margin-bottom:14px" maxlength="80" placeholder="' +
        esc(L('e.g. courier name as given by seller', 'যেমন সেলারের দেওয়া কুরিয়ারের নাম')) + '">' +
        '<label style="display:block;font-size:13px;font-weight:600;margin-bottom:6px">' + esc(L('Tracking number', 'ট্র্যাকিং নম্বর')) + '</label>' +
        '<input type="text" class="adm-input" data-role="tracking" value="' + esc(pick(order, ['tracking_number']) || '') +
        '" style="width:100%;box-sizing:border-box" maxlength="80">',
      onSubmit: function (root) {
        var carrier = root.querySelector('[data-role="carrier"]').value.trim();
        var tracking = root.querySelector('[data-role="tracking"]').value.trim();
        return apiCall('/orders/' + encodeURIComponent(order.id) + '/shipping', {
          method: 'PATCH', body: { carrier: carrier || null, tracking_number: tracking || null }
        }).then(function () {
          toast(L('Shipping details saved.', 'শিপিং তথ্য সংরক্ষিত হয়েছে।'), 'success');
          if (onDone) onDone();
        });
      }
    });
  }

  function openOrderDrawer(id, onChanged) {
    var ov = openOverlay('drawer', L('Order details', 'অর্ডারের বিবরণ'));
    showSkeleton(ov.body);
    function load() {
      apiCall('/orders/' + encodeURIComponent(id)).then(function (res) {
        res = res || {};
        var o = res.order || res;
        var items = res.items || o.items || [];
        var history = res.status_history || o.status_history || res.history || res.order_status_history || o.history || [];
        var dispute = res.dispute || o.dispute || null;
        var buyer = res.buyer || o.buyer || {};
        ov.setTitle(L('Order', 'অর্ডার') + ' ' + (pick(o, ['order_number']) || o.id || ''));
        var html = fieldGrid([
          [L('Status', 'অবস্থা'), o.status, badgeHtml(o.status)],
          [L('Buyer', 'ক্রেতা'), orderBuyer(o), esc(orderBuyer(o))],
          [L('Store', 'স্টোর'), orderStore(o), esc(orderStore(o))],
          [L('Payment', 'পেমেন্ট'), orderPayment(o), esc(orderPayment(o))],
          [L('Placed', 'অর্ডারের সময়'), orderDate(o), esc(fmtDate(orderDate(o)))],
          [L('Ship by', 'পাঠানোর শেষ তারিখ'), pick(o, ['ship_by']), esc(fmtDate(pick(o, ['ship_by'])))],
          [L('SLA', 'SLA'), pick(o, ['sla_status']),
            badgeHtml(o.sla_status) + (o.age_hours != null
              ? ' <span class="adm-muted">' + esc(fmtNum(Math.round(Number(o.age_hours) * 10) / 10)) + ' ' + esc(L('hrs old', 'ঘণ্টা পুরনো')) + '</span>' : '')]
        ]);
        /* Delivery address — phone masked by default. */
        var address = pick(o, ['address']) || pick(buyer, ['address']);
        var city = pick(o, ['city']) || pick(buyer, ['city']);
        var phone = pick(o, ['phone']) || pick(buyer, ['phone']);
        if (address || city || phone) {
          html += sectionTitle(L('Delivery', 'ডেলিভারি')) + fieldGrid([
            [L('Recipient', 'প্রাপক'), pick(o, ['recipient']) || pick(buyer, ['name']),
              esc(pick(o, ['recipient']) || pick(buyer, ['name']) || '')],
            [L('Phone (masked)', 'ফোন (আংশিক লুকানো)'), phone, esc(maskPhone(phone))],
            [L('Address', 'ঠিকানা'), address, esc(address || '')],
            [L('City', 'শহর'), city, esc(city || '')]
          ]);
        }
        if (Array.isArray(items) && items.length) {
          html += sectionTitle(L('Items', 'আইটেম')) +
            '<div class="adm-table-wrap" style="overflow-x:auto"><table class="adm-table" style="width:100%;border-collapse:collapse"><thead><tr>' +
            '<th scope="col" style="text-align:left">' + esc(L('Product', 'পণ্য')) + '</th>' +
            '<th scope="col" class="adm-num" style="text-align:right">' + esc(L('Qty', 'পরিমাণ')) + '</th>' +
            '<th scope="col" class="adm-num" style="text-align:right">' + esc(L('Unit price', 'একক দাম')) + '</th>' +
            '<th scope="col" class="adm-num" style="text-align:right">' + esc(L('Line total', 'লাইন মোট')) + '</th></tr></thead><tbody>' +
            items.map(function (it) {
              var qty = Number(it.qty || it.quantity || 1);
              var unit = Number(pick(it, ['unit_price', 'price']) || 0);
              var line = pick(it, ['line_total', 'total']);
              return '<tr><td>' + esc(pick(it, ['name', 'product_name', 'title']) || '—') +
                (pick(it, ['variant_name']) ? '<div class="adm-muted" style="font-size:12px">' + esc(it.variant_name) + '</div>' : '') + '</td>' +
                '<td class="adm-num" style="text-align:right">' + esc(fmtNum(qty)) + '</td>' +
                '<td class="adm-num" style="text-align:right">' + esc(fmtTk(unit)) + '</td>' +
                '<td class="adm-num" style="text-align:right">' + esc(fmtTk(line != null ? line : unit * qty)) + '</td></tr>';
            }).join('') + '</tbody></table></div>';
        }
        html += sectionTitle(L('Totals', 'মোট হিসাব')) + fieldGrid([
          [L('Subtotal', 'সাবটোটাল'), pick(o, ['subtotal']), esc(fmtTk(pick(o, ['subtotal']) || 0))],
          [L('Discount', 'ছাড়'), pick(o, ['discount_total', 'discount']), esc(fmtTk(pick(o, ['discount_total', 'discount']) || 0))],
          [L('Shipping fee', 'শিপিং ফি'), pick(o, ['shipping_fee']), esc(fmtTk(pick(o, ['shipping_fee']) || 0))],
          [L('Coins used', 'ব্যবহৃত কয়েন'), pick(o, ['coins_used']), esc(fmtNum(pick(o, ['coins_used']) || 0))],
          [L('Refunded (recorded)', 'রিফান্ড (রেকর্ড)'), pick(o, ['refund_total']),
            esc(fmtTk(pick(o, ['refund_total']) || 0))],
          [L('Total', 'সর্বমোট'), pick(o, ['total']), '<strong>' + esc(fmtTk(pick(o, ['total']) || 0)) + '</strong>']
        ]);
        html += sectionTitle(L('Shipping', 'শিপিং')) + fieldGrid([
          [L('Method', 'পদ্ধতি'), pick(o, ['shipping_method']), esc(pick(o, ['shipping_method']) || '')],
          [L('Carrier', 'ক্যারিয়ার'), pick(o, ['carrier']), esc(pick(o, ['carrier']) || L('Not entered', 'দেওয়া হয়নি'))],
          [L('Tracking number', 'ট্র্যাকিং নম্বর'), pick(o, ['tracking_number']),
            esc(pick(o, ['tracking_number']) || L('Not entered', 'দেওয়া হয়নি'))]
        ]) + '<button type="button" class="adm-btn adm-btn-ghost" data-role="edit-shipping">' +
          esc(L('Edit carrier / tracking', 'ক্যারিয়ার / ট্র্যাকিং সম্পাদনা')) + '</button>';
        if (dispute) {
          html += sectionTitle(L('Dispute', 'বিরোধ')) +
            '<p style="margin:0 0 10px">' + badgeHtml(dispute.status) + ' ' +
            esc(statusLabel(dispute.type || '')) +
            (pick(dispute, ['refund_amount']) != null
              ? ' · ' + esc(L('Refund recorded', 'রেকর্ড করা রিফান্ড')) + ': ' + esc(fmtTk(dispute.refund_amount)) : '') + '</p>' +
            (dispute.id ? '<button type="button" class="adm-btn adm-btn-ghost" data-role="open-dispute">' +
              esc(L('Open dispute', 'বিরোধ খুলুন')) + '</button>' : '');
        }
        html += sectionTitle(L('Status history', 'অবস্থার হিস্ট্রি'));
        if (!Array.isArray(history) || !history.length) {
          html += '<p class="adm-muted" style="margin:0">' +
            esc(L('No status history recorded for this order yet.', 'এই অর্ডারের জন্য এখনো কোনো অবস্থার হিস্ট্রি রেকর্ড হয়নি।')) + '</p>';
        } else {
          html += 
            '<ol style="margin:0;padding-left:18px">' + history.map(function (h) {
              return '<li style="margin-bottom:8px">' + badgeHtml(h.status) +
                ' <span class="adm-muted" style="font-size:12px">' + esc(fmtDate(pick(h, ['at', 'created_at']))) + '</span>' +
                (pick(h, ['note', 'reason']) ? '<div class="adm-muted" style="font-size:13px">' + esc(pick(h, ['note', 'reason'])) + '</div>' : '') +
                '</li>';
            }).join('') + '</ol>';
        }
        var nexts = ORDER_NEXT[o.status] || [];
        html += sectionTitle(L('Change status', 'অবস্থা বদলান'));
        if (!nexts.length) {
          html += '<p class="adm-muted" style="margin:0">' +
            esc(L('This order is in a final state; no further transitions are allowed.',
                  'এই অর্ডার চূড়ান্ত অবস্থায় আছে; আর বদলানো যাবে না।')) + '</p>';
        } else {
          html += '<div class="adm-actions" style="display:flex;gap:8px;flex-wrap:wrap">' +
            nexts.map(function (n) {
              return '<button type="button" class="adm-btn ' + (n === 'cancelled' ? 'adm-btn-danger' : 'adm-btn-primary') +
                '" data-role="transition" data-next="' + esc(n) + '">' +
                esc(L('Mark as', 'হিসেবে চিহ্নিত করুন')) + ' ' + esc(statusLabel(n)) + '</button>';
            }).join('') + '</div>';
        }
        ov.body.innerHTML = html;
        var shipBtn = ov.body.querySelector('[data-role="edit-shipping"]');
        if (shipBtn) shipBtn.addEventListener('click', function () {
          shippingDialog(o, function () { load(); if (onChanged) onChanged(); });
        });
        var dispBtn = ov.body.querySelector('[data-role="open-dispute"]');
        if (dispBtn) dispBtn.addEventListener('click', function () {
          openDisputeDrawer(dispute.id, function () { if (onChanged) onChanged(); });
        });
        ov.body.querySelectorAll('[data-role="transition"]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            orderStatusDialog(o, btn.dataset.next, function () { load(); if (onChanged) onChanged(); });
          });
        });
      }).catch(function (err) { showError(ov.body, err, load); });
    }
    load();
  }

  /* ---------- disputes (refunds / returns) ---------- */
  function disputeRow(d, actionsHtml) {
    return '<tr>' +
      '<td style="white-space:nowrap;font-weight:600">' + esc(pick(d, ['order_number']) || pick(d, ['order_id']) || d.id || '—') + '</td>' +
      '<td>' + esc(statusLabel(d.type || '')) + '</td>' +
      '<td>' + esc(pick(d, ['buyer_name', 'user_name']) || (d.buyer && pick(d.buyer, ['name'])) || '—') + '</td>' +
      '<td>' + esc(pick(d, ['store_name']) || (d.store && pick(d.store, ['name'])) || pick(d, ['store_id']) || '—') + '</td>' +
      '<td class="adm-num" style="text-align:right;white-space:nowrap">' +
      esc(pick(d, ['refund_amount']) != null ? fmtTk(d.refund_amount) : '—') + '</td>' +
      '<td>' + badgeHtml(d.status) + '</td>' +
      '<td style="white-space:nowrap">' + esc(fmtDate(pick(d, ['created_at']))) + '</td>' +
      '<td><div class="adm-actions" style="display:flex;gap:6px;flex-wrap:wrap">' + actionsHtml + '</div></td></tr>';
  }
  function disputeHeaders() {
    return [
      { label: L('Order', 'অর্ডার') }, { label: L('Type', 'ধরন') }, { label: L('Buyer', 'ক্রেতা') },
      { label: L('Store', 'স্টোর') }, { label: L('Refund recorded', 'রেকর্ড করা রিফান্ড'), num: true },
      { label: L('Status', 'অবস্থা') }, { label: L('Opened', 'খোলা হয়েছে') }, { label: L('Actions', 'কাজ') }
    ];
  }
  var RECORD_ONLY_TEXT = function () {
    return L('Record-only: Nook has no payment gateway connected. Recording a refund here does not send money back to the buyer — settle it outside the platform and note it here.',
      'শুধু রেকর্ড: Nook-এ কোনো পেমেন্ট গেটওয়ে যুক্ত নেই। এখানে রিফান্ড রেকর্ড করলে ক্রেতার কাছে টাকা ফেরত যাবে না — প্ল্যাটফর্মের বাইরে মিটিয়ে এখানে নোট রাখুন।');
  };
  function openDisputeDrawer(id, onChanged) {
    var ov = openOverlay('drawer', L('Dispute details', 'বিরোধের বিবরণ'));
    showSkeleton(ov.body);
    function load() {
      apiCall('/disputes/' + encodeURIComponent(id)).then(function (res) {
        var d = (res && (res.dispute || res.item)) || res || {};
        var terminal = d.status === 'resolved' || d.status === 'closed';
        var html = noteBanner(RECORD_ONLY_TEXT(), true);
        html += fieldGrid([
          [L('Status', 'অবস্থা'), d.status, badgeHtml(d.status)],
          [L('Type', 'ধরন'), d.type, esc(statusLabel(d.type || ''))],
          [L('Order', 'অর্ডার'), pick(d, ['order_number', 'order_id']), esc(pick(d, ['order_number', 'order_id']) || '')],
          [L('Buyer', 'ক্রেতা'), pick(d, ['buyer_name', 'user_name']), esc(pick(d, ['buyer_name', 'user_name']) || '')],
          [L('Buyer email', 'ক্রেতার ইমেইল'), pick(d, ['buyer_email']), esc(pick(d, ['buyer_email']) || '')],
          [L('Store', 'স্টোর'), pick(d, ['store_name', 'store_id']), esc(pick(d, ['store_name', 'store_id']) || '')],
          [L('Refund recorded', 'রেকর্ড করা রিফান্ড'), pick(d, ['refund_amount']),
            esc(pick(d, ['refund_amount']) != null ? fmtTk(d.refund_amount) : '—')],
          [L('Opened', 'খোলা হয়েছে'), pick(d, ['created_at']), esc(fmtDate(pick(d, ['created_at'])))],
          [L('Return state', 'ফেরতের অবস্থা'), pick(d, ['return_state']),
            pick(d, ['return_state']) ? badgeHtml(d.return_state) +
              (pick(d, ['goods_received_at']) ? ' · ' + esc(fmtDate(d.goods_received_at)) : '') : '—'],
          [L('Replacement order', 'বদলি অর্ডার'), pick(d, ['replacement_order_id']),
            esc(pick(d, ['replacement_order_id']) ? String(d.replacement_order_id).slice(0, 8).toUpperCase() : '—')]
        ]);
        if (pick(d, ['reason'])) html += sectionTitle(L('Buyer reason', 'ক্রেতার কারণ')) +
          '<p class="adm-muted" style="margin:0;white-space:pre-wrap">' + esc(d.reason) + '</p>';
        if (pick(d, ['seller_reply'])) html += sectionTitle(L('Seller reply', 'সেলারের উত্তর')) +
          '<p class="adm-muted" style="margin:0;white-space:pre-wrap">' + esc(d.seller_reply) + '</p>';
        if (pick(d, ['resolution_note', 'resolution'])) html += sectionTitle(L('Resolution', 'সমাধান')) +
          '<p class="adm-muted" style="margin:0;white-space:pre-wrap">' + esc(pick(d, ['resolution_note', 'resolution'])) + '</p>';
        var evidence = Array.isArray(d.evidence_urls) ? d.evidence_urls : [];
        if (evidence.length) {
          html += sectionTitle(L('Evidence', 'প্রমাণ')) + '<ul style="margin:0;padding-left:18px">' +
            evidence.map(function (u, i) {
              var url = typeof u === 'string' ? u : pick(u, ['url', 'path']);
              var safe = url && (/^https?:\/\//i.test(url) || url.charAt(0) === '/');
              return '<li style="margin-bottom:6px">' + (safe
                ? '<a href="' + esc(url) + '" target="_blank" rel="noopener noreferrer">' +
                  esc(L('Evidence', 'প্রমাণ')) + ' ' + esc(fmtNum(i + 1)) + '</a>'
                : esc(url || '—')) + '</li>';
            }).join('') + '</ul>';
        }
        var messages = Array.isArray(d.messages) ? d.messages : [];
        html += sectionTitle(L('Messages', 'বার্তা'));
        html += messages.length
          ? messages.map(function (m) {
              var who = pick(m, ['sender_role', 'author_role', 'sender', 'author', 'sender_name', 'from']) || '—';
              return '<div class="adm-panel" style="padding:12px 14px;margin-bottom:10px">' +
                '<div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap">' +
                '<strong>' + esc(statusLabel(String(who))) + '</strong>' +
                '<span class="adm-muted" style="font-size:12px">' + esc(fmtDate(pick(m, ['created_at', 'at']))) + '</span></div>' +
                '<p class="adm-muted" style="margin:6px 0 0;white-space:pre-wrap">' +
                esc(pick(m, ['body', 'message', 'text']) || '') + '</p></div>';
            }).join('')
          : '<p class="adm-muted" style="margin:0">' + esc(L('No messages on this dispute yet.', 'এই বিরোধে এখনো কোনো বার্তা নেই।')) + '</p>';
        if (!terminal) {
          html += '<label style="display:block;font-size:13px;font-weight:600;margin:14px 0 6px">' +
            esc(L('Admin reply', 'অ্যাডমিন উত্তর')) + '</label>' +
            '<textarea class="adm-input" data-role="admin-reply" rows="3" style="width:100%;box-sizing:border-box" placeholder="' +
            esc(L('Write to the buyer/seller on this dispute…', 'এই বিরোধে ক্রেতা/সেলারকে লিখুন…')) + '"></textarea>' +
            '<div class="adm-actions" style="display:flex;justify-content:flex-end;margin-top:10px">' +
            '<button type="button" class="adm-btn adm-btn-primary" data-role="send-reply">' +
            esc(L('Send reply', 'উত্তর পাঠান')) + '</button></div>';
        }
        var awaitingGoods = d.return_state === 'awaiting_goods' ||
          d.return_state === 'replacement_created';
        if (awaitingGoods) {
          html += sectionTitle(L('Returned goods', 'ফেরত পণ্য')) +
            '<p class="adm-muted" style="margin:0 0 10px">' +
            esc(L('Confirm only when the returned goods are physically back — this restocks them.',
                  'ফেরত পণ্য হাতে পেলেই নিশ্চিত করুন — এতে পণ্য আবার স্টকে উঠবে।')) + '</p>' +
            '<div class="adm-actions" style="display:flex;justify-content:flex-end">' +
            '<button type="button" class="adm-btn adm-btn-primary" data-role="goods-received">' +
            esc(L('Goods received', 'পণ্য পেয়েছি')) + '</button></div>';
        }
        if (terminal) {
          html += '<p class="adm-muted" style="margin:20px 0 0">' +
            esc(L('This dispute is closed/resolved and cannot be changed here.',
                  'এই বিরোধ বন্ধ/সমাধান হয়েছে, এখানে বদলানো যাবে না।')) + '</p>';
        } else {
          var decisions = d.status === 'escalated' ? ['resolved', 'closed']
            : ['resolved', 'escalated', 'closed'];
          html += sectionTitle(L('Resolve dispute', 'বিরোধ সমাধান করুন')) +
            '<label style="display:block;font-size:13px;font-weight:600;margin-bottom:6px">' + esc(L('Decision', 'সিদ্ধান্ত')) + '</label>' +
            '<select class="adm-select" data-role="next-status" style="width:100%;box-sizing:border-box;margin-bottom:14px">' +
            decisions.map(function (v) {
              return '<option value="' + v + '">' + esc(statusLabel(v)) + '</option>';
            }).join('') + '</select>' +
            '<div data-role="refund-wrap"><label style="display:block;font-size:13px;font-weight:600;margin-bottom:6px">' +
            esc(L('Refund amount to record (৳)', 'রেকর্ড করার রিফান্ডের পরিমাণ (৳)')) + '</label>' +
            '<input type="number" min="0" step="1" class="adm-input" data-role="refund-amount" value="' +
            esc(pick(d, ['refund_amount']) != null ? d.refund_amount : '') +
            '" style="width:100%;box-sizing:border-box;margin-bottom:14px"></div>' +
            '<label style="display:block;font-size:13px;font-weight:600;margin-bottom:6px">' +
            esc(L('Resolution note', 'সমাধানের নোট')) + ' *</label>' +
            '<textarea class="adm-input" data-role="resolution-note" rows="3" style="width:100%;box-sizing:border-box" placeholder="' +
            esc(L('What was decided, and how any refund was settled outside the platform.',
                  'কী সিদ্ধান্ত হলো এবং রিফান্ড প্ল্যাটফর্মের বাইরে কীভাবে মেটানো হলো।')) + '"></textarea>' +
            '<div class="adm-actions" style="display:flex;justify-content:flex-end;margin-top:16px">' +
            '<button type="button" class="adm-btn adm-btn-primary" data-role="apply">' +
            esc(L('Save decision', 'সিদ্ধান্ত সংরক্ষণ করুন')) + '</button></div>';
        }
        ov.body.innerHTML = html;
        var replyBtn = ov.body.querySelector('[data-role="send-reply"]');
        if (replyBtn) replyBtn.addEventListener('click', function () {
          var text = ov.body.querySelector('[data-role="admin-reply"]').value.trim();
          if (!text) { toast(L('Write a reply first.', 'আগে উত্তর লিখুন।'), 'error'); return; }
          setPending(replyBtn, true);
          apiCall('/disputes/' + encodeURIComponent(id) + '/messages', {
            method: 'POST', body: { body: text }
          }).then(function () {
            toast(L('Reply sent on this dispute.', 'এই বিরোধে উত্তর পাঠানো হয়েছে।'), 'success');
            load();
            if (onChanged) onChanged();
          }).catch(function (err) { setPending(replyBtn, false); toast(errMsg(err), 'error'); });
        });
        var goodsBtn = ov.body.querySelector('[data-role="goods-received"]');
        if (goodsBtn) goodsBtn.addEventListener('click', function () {
          setPending(goodsBtn, true);
          /* FIX-WAVE-2: seller/admin goods-received endpoint
             (not under /admin). */
          Promise.resolve(A().api('/api/v1/disputes/' + encodeURIComponent(id) + '/goods-received', {
            method: 'POST', body: {}
          })).then(function () {
            toast(L('Goods received — returned units are back in stock.',
                    'পণ্য পাওয়া গেছে — ফেরত ইউনিট আবার স্টকে উঠেছে।'), 'success');
            load();
            if (onChanged) onChanged();
          }).catch(function (err) { setPending(goodsBtn, false); toast(errMsg(err), 'error'); });
        });
        var nextSel = ov.body.querySelector('[data-role="next-status"]');
        var refundWrap = ov.body.querySelector('[data-role="refund-wrap"]');
        if (nextSel && refundWrap) {
          var syncRefund = function () { refundWrap.style.display = nextSel.value === 'resolved' ? '' : 'none'; };
          nextSel.addEventListener('change', syncRefund);
          syncRefund();
        }
        var applyBtn = ov.body.querySelector('[data-role="apply"]');
        if (applyBtn) applyBtn.addEventListener('click', function () {
          var next = ov.body.querySelector('[data-role="next-status"]').value;
          var note = ov.body.querySelector('[data-role="resolution-note"]').value.trim();
          var amountRaw = next === 'resolved'
            ? ov.body.querySelector('[data-role="refund-amount"]').value.trim() : '';
          var amount = amountRaw === '' ? null : Number(amountRaw);
          if (!note) { toast(L('A resolution note is required.', 'সমাধানের নোট আবশ্যক।'), 'error'); return; }
          if (amount != null && (isNaN(amount) || amount < 0)) {
            toast(L('Refund amount must be zero or more.', 'রিফান্ডের পরিমাণ শূন্য বা বেশি হতে হবে।'), 'error'); return;
          }
          confirmDlg({
            title: L('Save this decision?', 'এই সিদ্ধান্ত সংরক্ষণ করবেন?'),
            body: statusLabel(d.status) + ' → ' + statusLabel(next) + '. ' + RECORD_ONLY_TEXT(),
            confirmLabel: L('Save decision', 'সিদ্ধান্ত সংরক্ষণ করুন'),
            danger: next === 'closed'
          }).then(function (ok) {
            if (!ok) return;
            setPending(applyBtn, true);
            apiCall('/disputes/' + encodeURIComponent(id), {
              method: 'PATCH',
              body: { status: next, resolution_note: note, refund_amount: amount }
            }).then(function () {
              toast(L('Dispute decision recorded. No money was moved by Nook.',
                      'বিরোধের সিদ্ধান্ত রেকর্ড হয়েছে। Nook কোনো টাকা পাঠায়নি।'), 'success');
              load();
              if (onChanged) onChanged();
            }).catch(function (err) { setPending(applyBtn, false); toast(errMsg(err), 'error'); });
          });
        });
      }).catch(function (err) { showError(ov.body, err, load); });
    }
    load();
  }

  /* Generic order list used by several views.
     opts: {fixedStatus, statusOptions|null, extraHeaders, rowExtra(o),
            rowActions(o, byId), emptyMsg, initialStoreId, bannerHtml} */
  function orderListView(container, viewKey, title, subtitle, opts) {
    opts = opts || {};
    var s = scaffold(container, viewKey, title, subtitle);
    var state = {
      q: '', status: opts.fixedStatus || opts.initialStatus || '',
      store_id: opts.initialStoreId || '', page: 1
    };
    s.body.innerHTML =
      (opts.bannerHtml || '') +
      filterBarHtml(
        searchInput(L('Search by order number, buyer or store…', 'অর্ডার নম্বর, ক্রেতা বা স্টোর দিয়ে খুঁজুন…')) +
        (opts.statusOptions ? statusSelect(opts.statusOptions, state.status) : '') +
        (state.store_id ? '<span class="adm-chip">' + esc(L('Store', 'স্টোর')) + ': ' + esc(state.store_id) + '</span>' : '') +
        resetBtn()) +
      '<div data-role="list"></div><div data-role="pager"></div>';
    var listEl = s.body.querySelector('[data-role="list"]');
    var pagerEl = s.body.querySelector('[data-role="pager"]');
    var qEl = s.body.querySelector('[data-role="q"]');
    var statusEl = s.body.querySelector('[data-role="status"]');
    var byId = {};
    function load() {
      if (!s.alive()) return;
      showSkeleton(listEl); pagerEl.innerHTML = '';
      apiCall('/orders' + qs({
        q: state.q, status: state.status, store_id: state.store_id,
        page: state.page, per_page: PER_PAGE
      })).then(function (res) {
        if (!s.alive()) return;
        var data = listOf(res, state.page, PER_PAGE);
        byId = {};
        data.items.forEach(function (o) { byId[o.id] = o; });
        if (!data.items.length) {
          showEmpty(listEl, opts.emptyMsg || L('No orders match these filters.', 'এই ফিল্টারে কোনো অর্ডার মিলছে না।'));
          return;
        }
        listEl.innerHTML = tableHtml(orderHeaders(opts.extraHeaders), data.items.map(function (o) {
          var actions = viewBtn(o.id) + (opts.rowActions ? opts.rowActions(o) : '');
          return orderRow(o, actions, opts.rowExtra ? opts.rowExtra(o) : '');
        }).join(''));
        showPager(pagerEl, data.page, data.perPage, data.total, function (pg) { state.page = pg; load(); });
      }).catch(function (err) { if (s.alive()) showError(listEl, err, load); });
    }
    qEl.addEventListener('input', debounce(function () { state.q = qEl.value.trim(); state.page = 1; load(); }, 300));
    if (statusEl) statusEl.addEventListener('change', function () { state.status = statusEl.value; state.page = 1; load(); });
    s.body.querySelector('[data-role="reset"]').addEventListener('click', function () {
      state.q = ''; state.page = 1; state.store_id = '';
      state.status = opts.fixedStatus || '';
      qEl.value = '';
      if (statusEl) statusEl.value = state.status;
      load();
    });
    listEl.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-action]');
      if (!btn) return;
      var o = byId[btn.dataset.id];
      if (!o) return;
      if (btn.dataset.action === 'view') { openOrderDrawer(o.id, load); return; }
      if (opts.onAction) opts.onAction(btn.dataset.action, o, btn, load);
    });
    load();
    return { load: load, state: state };
  }
  function hashParams() {
    var out = {};
    var hash = window.location.hash || '';
    var qi = hash.indexOf('?');
    if (qi === -1) return out;
    hash.slice(qi + 1).split('&').forEach(function (pair) {
      var kv = pair.split('=');
      if (kv[0]) out[decodeURIComponent(kv[0])] = decodeURIComponent(kv[1] || '');
    });
    return out;
  }

  /* orders/all */
  function viewOrdersAll(container, params) {
    params = params || {};
    var hp = hashParams();
    orderListView(container, 'orders/all',
      L('All Orders', 'সব অর্ডার'),
      L('Every marketplace order. Open one to see items, history and valid next steps.',
        'মার্কেটপ্লেসের সব অর্ডার। আইটেম, হিস্ট্রি ও পরের ধাপ দেখতে একটি খুলুন।'),
      {
        statusOptions: ORDER_STATUSES,
        initialStatus: params.status || hp.status || '',
        initialStoreId: params.store_id || hp.store_id || ''
      });
  }

  /* orders/seller-wise */
  function viewSellerWise(container) {
    var s = scaffold(container, 'orders/seller-wise',
      L('Seller-Wise Orders', 'সেলার অনুযায়ী অর্ডার'),
      L('Order volume and gross total per store. Open a store to see its orders.',
        'প্রতি স্টোরের অর্ডার সংখ্যা ও মোট বিক্রি। অর্ডার দেখতে স্টোর খুলুন।'));
    var state = { q: '', page: 1 };
    s.body.innerHTML =
      filterBarHtml(searchInput(L('Search stores…', 'স্টোর খুঁজুন…')) + resetBtn()) +
      '<div data-role="list"></div><div data-role="pager"></div>';
    var listEl = s.body.querySelector('[data-role="list"]');
    var pagerEl = s.body.querySelector('[data-role="pager"]');
    var qEl = s.body.querySelector('[data-role="q"]');
    function load() {
      if (!s.alive()) return;
      showSkeleton(listEl); pagerEl.innerHTML = '';
      apiCall('/orders/seller-summary' + qs({ q: state.q, page: state.page, per_page: PER_PAGE }))
        .then(function (res) {
          if (!s.alive()) return;
          var data = listOf(res, state.page, PER_PAGE);
          if (!data.items.length) {
            showEmpty(listEl, L('No seller order summary yet.', 'এখনো সেলার অর্ডারের সারসংক্ষেপ নেই।'));
            return;
          }
          var pageOrders = 0, pageGross = 0;
          var rows = data.items.map(function (r) {
            var storeId = pick(r, ['store_id', 'id']);
            var name = pick(r, ['store_name', 'name', 'seller_name']) || storeId || '—';
            var orders = pick(r, ['orders', 'order_count', 'orders_count', 'total_orders']);
            var gross = pick(r, ['sales', 'gross_total', 'total_sales', 'revenue', 'total', 'sales_total']);
            var commission = pick(r, ['commission']);
            var cancelled = pick(r, ['cancelled_orders', 'cancelled_count']);
            var late = pick(r, ['late_orders']);
            var cancelRate = pick(r, ['cancel_rate']);
            var last = pick(r, ['last_order_at', 'latest_order_at']);
            if (orders != null) pageOrders += Number(orders) || 0;
            if (gross != null) pageGross += Number(gross) || 0;
            var ratePct = cancelRate == null ? null
              : (Number(cancelRate) <= 1 ? Number(cancelRate) * 100 : Number(cancelRate));
            return '<tr><td style="font-weight:600;min-width:160px">' + esc(name) +
              (r.store_status ? '<div style="margin-top:4px">' + badgeHtml(r.store_status) + '</div>' : '') + '</td>' +
              '<td class="adm-num" style="text-align:right">' + esc(orders != null ? fmtNum(orders) : '—') + '</td>' +
              '<td class="adm-num" style="text-align:right;white-space:nowrap">' + esc(gross != null ? fmtTk(gross) : '—') + '</td>' +
              '<td class="adm-num" style="text-align:right;white-space:nowrap">' + esc(commission != null ? fmtTk(commission) : '—') + '</td>' +
              '<td class="adm-num" style="text-align:right">' + esc(cancelled != null ? fmtNum(cancelled) : '—') + '</td>' +
              '<td class="adm-num" style="text-align:right">' + esc(ratePct != null && isFinite(ratePct) ? (Math.round(ratePct * 10) / 10) + '%' : '—') + '</td>' +
              '<td class="adm-num" style="text-align:right">' + esc(late != null ? fmtNum(late) : '—') + '</td>' +
              '<td style="white-space:nowrap">' + esc(last ? fmtDate(last) : '—') + '</td>' +
              '<td>' + (storeId
                ? '<button type="button" class="adm-btn adm-btn-ghost" data-action="store-orders" data-id="' + esc(storeId) + '">' +
                  esc(L('View orders', 'অর্ডার দেখুন')) + '</button>'
                : '<span class="adm-muted">—</span>') + '</td></tr>';
          }).join('');
          rows += '<tr><td style="font-weight:600">' + esc(L('This page', 'এই পৃষ্ঠা')) + '</td>' +
            '<td class="adm-num" style="text-align:right;font-weight:600">' + esc(fmtNum(pageOrders)) + '</td>' +
            '<td class="adm-num" style="text-align:right;font-weight:600">' + esc(fmtTk(pageGross)) + '</td>' +
            '<td colspan="6"></td></tr>';
          listEl.innerHTML = tableHtml([
            { label: L('Store', 'স্টোর') }, { label: L('Orders', 'অর্ডার'), num: true },
            { label: L('Sales', 'বিক্রি'), num: true },
            { label: L('Commission', 'কমিশন'), num: true },
            { label: L('Cancelled', 'বাতিল'), num: true },
            { label: L('Cancel rate', 'বাতিলের হার'), num: true },
            { label: L('Late orders', 'দেরি অর্ডার'), num: true },
            { label: L('Last order', 'শেষ অর্ডার') }, { label: L('Actions', 'কাজ') }
          ], rows);
          showPager(pagerEl, data.page, data.perPage, data.total, function (pg) { state.page = pg; load(); });
        }).catch(function (err) { if (s.alive()) showError(listEl, err, load); });
    }
    qEl.addEventListener('input', debounce(function () { state.q = qEl.value.trim(); state.page = 1; load(); }, 300));
    s.body.querySelector('[data-role="reset"]').addEventListener('click', function () {
      state = { q: '', page: 1 }; qEl.value = ''; load();
    });
    listEl.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-action="store-orders"]');
      if (btn) navigate('orders/all?store_id=' + encodeURIComponent(btn.dataset.id));
    });
    load();
  }

  /* orders/fulfillment — status queues with real counts + transitions */
  function viewFulfillment(container, params) {
    params = params || {};
    var s = scaffold(container, 'orders/fulfillment',
      L('Order Status & Fulfillment', 'অর্ডারের অবস্থা ও ফুলফিলমেন্ট'),
      L('Work each status queue. Only transitions the backend allows are offered.',
        'প্রতি অবস্থার তালিকা ধরে কাজ করুন। ব্যাকএন্ডে অনুমোদিত পরিবর্তনই দেখানো হয়।'));
    var state = { status: params.status || 'placed', q: '', page: 1 };
    s.body.innerHTML =
      '<div data-role="chips" style="display:flex;flex-wrap:wrap;gap:8px;margin-bottom:14px" role="group" aria-label="' +
      esc(L('Order status queues', 'অর্ডার অবস্থার তালিকা')) + '"></div>' +
      filterBarHtml(searchInput(L('Search this queue…', 'এই তালিকায় খুঁজুন…')) + resetBtn()) +
      '<div data-role="list"></div><div data-role="pager"></div>';
    var chipsEl = s.body.querySelector('[data-role="chips"]');
    var listEl = s.body.querySelector('[data-role="list"]');
    var pagerEl = s.body.querySelector('[data-role="pager"]');
    var qEl = s.body.querySelector('[data-role="q"]');
    var counts = {};
    var byId = {};

    function renderChips() {
      chipsEl.innerHTML = ORDER_STATUSES.map(function (st) {
        var active = st === state.status;
        return '<button type="button" class="adm-chip" data-status="' + st + '" aria-pressed="' + active + '"' +
          ' style="cursor:pointer;padding:8px 14px;border-radius:999px;border:1px solid ' +
          (active ? '#F45116' : '#e7e2de') + ';background:' + (active ? '#FFF1EA' : 'transparent') +
          ';font-weight:' + (active ? '700' : '500') + '">' +
          esc(statusLabel(st)) + (counts[st] != null ? ' · ' + esc(fmtNum(counts[st])) : '') + '</button>';
      }).join('');
    }
    function loadCounts() {
      ORDER_STATUSES.forEach(function (st) {
        apiCall('/orders' + qs({ status: st, page: 1, per_page: 1 })).then(function (res) {
          counts[st] = listOf(res, 1, 1).total;
          if (s.alive()) renderChips();
        }).catch(function () { /* count stays hidden; queue itself still loads */ });
      });
    }
    function load() {
      if (!s.alive()) return;
      renderChips();
      showSkeleton(listEl); pagerEl.innerHTML = '';
      apiCall('/orders' + qs({ q: state.q, status: state.status, page: state.page, per_page: PER_PAGE }))
        .then(function (res) {
          if (!s.alive()) return;
          var data = listOf(res, state.page, PER_PAGE);
          counts[state.status] = data.total;
          renderChips();
          byId = {};
          data.items.forEach(function (o) { byId[o.id] = o; });
          if (!data.items.length) {
            showEmpty(listEl, L('No orders in this queue.', 'এই তালিকায় কোনো অর্ডার নেই।'));
            return;
          }
          listEl.innerHTML = tableHtml(orderHeaders(), data.items.map(function (o) {
            var nexts = ORDER_NEXT[o.status] || [];
            var actions = viewBtn(o.id) + nexts.map(function (n) {
              return '<button type="button" class="adm-btn ' + (n === 'cancelled' ? 'adm-btn-danger' : 'adm-btn-primary') +
                '" data-action="transition" data-id="' + esc(o.id) + '" data-next="' + esc(n) + '">' +
                esc(statusLabel(n)) + '</button>';
            }).join('');
            return orderRow(o, actions);
          }).join(''));
          showPager(pagerEl, data.page, data.perPage, data.total, function (pg) { state.page = pg; load(); loadCounts(); });
        }).catch(function (err) { if (s.alive()) showError(listEl, err, load); });
    }
    chipsEl.addEventListener('click', function (e) {
      var chip = e.target.closest('[data-status]');
      if (!chip) return;
      state.status = chip.dataset.status; state.page = 1; load();
    });
    qEl.addEventListener('input', debounce(function () { state.q = qEl.value.trim(); state.page = 1; load(); }, 300));
    s.body.querySelector('[data-role="reset"]').addEventListener('click', function () {
      state.q = ''; state.page = 1; qEl.value = ''; load();
    });
    listEl.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-action]');
      if (!btn) return;
      var o = byId[btn.dataset.id];
      if (!o) return;
      if (btn.dataset.action === 'view') openOrderDrawer(o.id, function () { load(); loadCounts(); });
      if (btn.dataset.action === 'transition') {
        orderStatusDialog(o, btn.dataset.next, function () { load(); loadCounts(); });
      }
    });
    load();
    loadCounts();
  }

  /* orders/shipping — manually entered carrier/tracking only */
  function viewShipping(container) {
    orderListView(container, 'orders/shipping',
      L('Shipping & Courier Tracking', 'শিপিং ও কুরিয়ার ট্র্যাকিং'),
      L('Shipped orders and the carrier/tracking details entered for them.',
        'পাঠানো অর্ডার এবং সেগুলোর জন্য দেওয়া ক্যারিয়ার/ট্র্যাকিং তথ্য।'),
      {
        statusOptions: ['shipped', 'delivered', 'completed'],
        initialStatus: 'shipped',
        bannerHtml: noteBanner(L('No courier integration: Nook is not connected to any courier API. Carrier and tracking numbers below are typed in by the seller or an admin — there are no live scans or delivery events to show, and an empty field means nobody entered it yet.',
          'কোনো কুরিয়ার ইন্টিগ্রেশন নেই: Nook কোনো কুরিয়ার API-এর সাথে যুক্ত নয়। নিচের ক্যারিয়ার ও ট্র্যাকিং নম্বর সেলার বা অ্যাডমিন হাতে লিখেছেন — লাইভ স্ক্যান বা ডেলিভারি ইভেন্ট দেখানোর নেই, খালি ঘর মানে এখনো কেউ দেয়নি।')),
        extraHeaders: [{ label: L('Carrier', 'ক্যারিয়ার') }, { label: L('Tracking number', 'ট্র্যাকিং নম্বর') }],
        rowExtra: function (o) {
          return '<td>' + esc(pick(o, ['carrier']) || '—') + '</td>' +
            '<td style="white-space:nowrap">' + esc(pick(o, ['tracking_number']) || '—') + '</td>';
        },
        rowActions: function (o) {
          return '<button type="button" class="adm-btn adm-btn-ghost" data-action="edit-shipping" data-id="' + esc(o.id) + '">' +
            esc(L('Edit tracking', 'ট্র্যাকিং সম্পাদনা')) + '</button>';
        },
        onAction: function (action, o, btn, load) {
          if (action === 'edit-shipping') shippingDialog(o, load);
        },
        emptyMsg: L('No orders in this shipping state.', 'এই শিপিং অবস্থায় কোনো অর্ডার নেই।')
      });
  }

  /* orders/cancellations — cancelled orders + return-type disputes.
     The backend distinguishes dispute type "return" (migration 003);
     there is no "cancel" dispute type, so cancellations come from
     order status. Return disputes are filtered client-side because
     the admin disputes endpoint only contracts a status filter. */
  function viewCancellations(container) {
    var s = scaffold(container, 'orders/cancellations',
      L('Cancellation & Returns', 'বাতিল ও ফেরত'),
      L('Cancelled orders, plus buyer return disputes.',
        'বাতিল অর্ডার এবং ক্রেতার ফেরত-সংক্রান্ত বিরোধ।'));
    var state = { q: '', page: 1 };
    s.body.innerHTML =
      noteBanner(L('An order can only be cancelled before it ships (placed/confirmed). After shipping, buyers use a return/refund dispute instead — those are listed below.',
        'অর্ডার পাঠানোর আগেই (placed/confirmed) বাতিল করা যায়। পাঠানোর পর ক্রেতা ফেরত/রিফান্ড বিরোধ করেন — সেগুলো নিচে আছে।')) +
      '<h3 style="margin:0 0 12px;font-size:16px">' + esc(L('Cancelled orders', 'বাতিল অর্ডার')) + '</h3>' +
      filterBarHtml(searchInput(L('Search cancelled orders…', 'বাতিল অর্ডার খুঁজুন…')) + resetBtn()) +
      '<div data-role="list"></div><div data-role="pager"></div>' +
      '<h3 style="margin:26px 0 12px;font-size:16px">' + esc(L('Return disputes', 'ফেরত বিরোধ')) + '</h3>' +
      '<div data-role="returns"></div>';
    var listEl = s.body.querySelector('[data-role="list"]');
    var pagerEl = s.body.querySelector('[data-role="pager"]');
    var returnsEl = s.body.querySelector('[data-role="returns"]');
    var qEl = s.body.querySelector('[data-role="q"]');
    var byId = {};

    function loadOrders() {
      if (!s.alive()) return;
      showSkeleton(listEl); pagerEl.innerHTML = '';
      apiCall('/orders' + qs({ q: state.q, status: 'cancelled', page: state.page, per_page: PER_PAGE }))
        .then(function (res) {
          if (!s.alive()) return;
          var data = listOf(res, state.page, PER_PAGE);
          byId = {};
          data.items.forEach(function (o) { byId[o.id] = o; });
          if (!data.items.length) {
            showEmpty(listEl, L('No cancelled orders.', 'কোনো বাতিল অর্ডার নেই।'));
            return;
          }
          listEl.innerHTML = tableHtml(orderHeaders(), data.items.map(function (o) {
            return orderRow(o, viewBtn(o.id));
          }).join(''));
          showPager(pagerEl, data.page, data.perPage, data.total, function (pg) { state.page = pg; loadOrders(); });
        }).catch(function (err) { if (s.alive()) showError(listEl, err, loadOrders); });
    }
    function loadReturns() {
      if (!s.alive()) return;
      showSkeleton(returnsEl);
      apiCall('/disputes' + qs({ page: 1, per_page: 100 })).then(function (res) {
        if (!s.alive()) return;
        var all = listOf(res, 1, 100).items;
        var typed = all.filter(function (d) { return d.type; });
        var returns = typed.filter(function (d) { return d.type === 'return'; });
        if (!typed.length && all.length) {
          returnsEl.innerHTML = noteBanner(L('The disputes API did not return a dispute type, so return cases cannot be separated here. See Refunds & Disputes for the full list.',
            'বিরোধ API ধরন ফেরত দেয়নি, তাই ফেরত কেস আলাদা করা যাচ্ছে না। পুরো তালিকার জন্য রিফান্ড ও বিরোধ দেখুন।'));
          return;
        }
        if (!returns.length) {
          showEmpty(returnsEl, L('No return disputes.', 'কোনো ফেরত বিরোধ নেই।'));
          return;
        }
        returnsEl.innerHTML = tableHtml(disputeHeaders(), returns.map(function (d) {
          return disputeRow(d,
            '<button type="button" class="adm-btn adm-btn-ghost" data-action="dispute" data-id="' + esc(d.id) + '">' +
            esc(L('Review', 'পর্যালোচনা')) + '</button>');
        }).join(''));
      }).catch(function (err) { if (s.alive()) showError(returnsEl, err, loadReturns); });
    }
    qEl.addEventListener('input', debounce(function () { state.q = qEl.value.trim(); state.page = 1; loadOrders(); }, 300));
    s.body.querySelector('[data-role="reset"]').addEventListener('click', function () {
      state = { q: '', page: 1 }; qEl.value = ''; loadOrders();
    });
    listEl.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-action="view"]');
      if (btn && byId[btn.dataset.id]) openOrderDrawer(btn.dataset.id, loadOrders);
    });
    returnsEl.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-action="dispute"]');
      if (btn) openDisputeDrawer(btn.dataset.id, loadReturns);
    });
    loadOrders();
    loadReturns();
  }

  /* orders/refunds — disputes with record-only refund amounts */
  function viewRefunds(container) {
    var s = scaffold(container, 'orders/refunds',
      L('Refunds & Disputes', 'রিফান্ড ও বিরোধ'),
      L('Buyer disputes and the refund amount recorded for each.',
        'ক্রেতার বিরোধ এবং প্রতিটির জন্য রেকর্ড করা রিফান্ডের পরিমাণ।'));
    var state = { status: '', page: 1 };
    s.body.innerHTML =
      noteBanner(RECORD_ONLY_TEXT(), true) +
      filterBarHtml(statusSelect(DISPUTE_STATUSES, '') + resetBtn()) +
      '<div data-role="list"></div><div data-role="pager"></div>';
    var listEl = s.body.querySelector('[data-role="list"]');
    var pagerEl = s.body.querySelector('[data-role="pager"]');
    var statusEl = s.body.querySelector('[data-role="status"]');
    function load() {
      if (!s.alive()) return;
      showSkeleton(listEl); pagerEl.innerHTML = '';
      apiCall('/disputes' + qs({ status: state.status, page: state.page, per_page: PER_PAGE }))
        .then(function (res) {
          if (!s.alive()) return;
          var data = listOf(res, state.page, PER_PAGE);
          if (!data.items.length) {
            showEmpty(listEl, L('No disputes in this state.', 'এই অবস্থায় কোনো বিরোধ নেই।'));
            return;
          }
          listEl.innerHTML = tableHtml(disputeHeaders(), data.items.map(function (d) {
            var terminal = d.status === 'resolved' || d.status === 'closed';
            return disputeRow(d,
              '<button type="button" class="adm-btn adm-btn-ghost" data-action="dispute" data-id="' + esc(d.id) + '">' +
              esc(terminal ? L('View', 'দেখুন') : L('Resolve', 'সমাধান করুন')) + '</button>');
          }).join(''));
          showPager(pagerEl, data.page, data.perPage, data.total, function (pg) { state.page = pg; load(); });
        }).catch(function (err) { if (s.alive()) showError(listEl, err, load); });
    }
    statusEl.addEventListener('change', function () { state.status = statusEl.value; state.page = 1; load(); });
    s.body.querySelector('[data-role="reset"]').addEventListener('click', function () {
      state = { status: '', page: 1 }; statusEl.value = ''; load();
    });
    listEl.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-action="dispute"]');
      if (btn) openDisputeDrawer(btn.dataset.id, load);
    });
    load();
  }

  /* ---------- registration (wait for shell if script order differs) ---------- */
  function registerAll() {
    var a = A();
    a.register('orders/all', viewOrdersAll);
    a.register('orders/seller-wise', viewSellerWise);
    a.register('orders/fulfillment', viewFulfillment);
    a.register('orders/shipping', viewShipping);
    a.register('orders/cancellations', viewCancellations);
    a.register('orders/refunds', viewRefunds);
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
