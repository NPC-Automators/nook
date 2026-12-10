/* Nook Admin — Affiliate Management views.
   Registers: affiliate/accounts, affiliate/commission-settings,
   affiliate/tracking, affiliate/commission-approval, affiliate/reports.
   Contract: window.NookAdmin (register/api/esc/L/fmt/badge/toast/
   confirmDialog/pageHeader/emptyState/errorState/skeleton/pagination/
   debounce/navigate). No money moves from these screens: commission
   approval is a record status only until a payout rail exists. */
(function () {
  'use strict';

  function boot(A) {
    var esc = A.esc || function (s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
    var L = A.L || function (en) { return en; };
    var PER_PAGE = 20;

    /* ---------- defensive helpers ---------- */
    function pick(o) {
      if (!o) return undefined;
      for (var i = 1; i < arguments.length; i++) {
        var v = o[arguments[i]];
        if (v !== undefined && v !== null && v !== '') return v;
      }
      return undefined;
    }
    function num0(v) { var n = Number(v); return isFinite(n) ? n : null; }
    function money(v) { var n = num0(v); return n === null ? '—' : (A.fmtTk ? A.fmtTk(n) : '৳' + n.toLocaleString()); }
    function cnt(v) { var n = num0(v); return n === null ? '—' : (A.fmtNum ? A.fmtNum(n) : String(n)); }
    function dt(v) { return v ? (A.fmtDate ? A.fmtDate(v) : String(v)) : '—'; }
    /* Rate may arrive as fraction (0.05) or percent (5). <=1 treated as fraction. */
    function pct(v) {
      var n = num0(v); if (n === null) return '—';
      var p = n <= 1 ? n * 100 : n;
      /* L53 P3-18: BN digits (was raw 5% / 3.16% in BN). */
      return A.fmtPct ? A.fmtPct(Math.round(p * 100) / 100) : (Math.round(p * 100) / 100) + '%';
    }
    function qs(obj) {
      var parts = [];
      Object.keys(obj).forEach(function (k) {
        var v = obj[k];
        if (v !== undefined && v !== null && v !== '') parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(v));
      });
      return parts.length ? '?' + parts.join('&') : '';
    }
    /* Paginated {items,total,page,per_page} or bare array. */
    function list(res) {
      if (Array.isArray(res)) return { items: res, total: res.length, page: 1, perPage: res.length || PER_PAGE };
      res = res || {};
      var items = res.items || res.affiliates || res.data || res.results || [];
      if (!Array.isArray(items) && items && typeof items === 'object') { var ak = Object.keys(items).filter(function (k) { return Array.isArray(items[k]); }); items = ak.length ? items[ak[0]] : []; }
      if (!Array.isArray(items)) items = [];
      return {
        items: items,
        total: num0(pick(res, 'total', 'count')) != null ? num0(pick(res, 'total', 'count')) : items.length,
        page: num0(res.page) || 1,
        perPage: num0(pick(res, 'per_page', 'perPage')) || PER_PAGE
      };
    }
    function errMsg(err) {
      /* L50 P3-17: never verbatim server text (500/EN-in-BN leak). */
      if (A.localizedError) return A.localizedError(err);
      return L('Something went wrong.', 'কিছু একটা ভুল হয়েছে।');
    }
    function isForbidden(err) { return err && (err.status === 403 || err.status === 401); }
    function mount(arg) {
      if (arg && arg.nodeType === 1) return arg;
      if (arg && arg.el && arg.el.nodeType === 1) return arg.el;
      if (arg && arg.container && arg.container.nodeType === 1) return arg.container;
      return document.querySelector('[data-admin-view]') || document.getElementById('adm-content') || document.querySelector('main');
    }
    function setContent(el, node) {
      if (!el) return;
      if (typeof node === 'string') el.innerHTML = node;
      else if (node && node.nodeType === 1) { el.innerHTML = ''; el.appendChild(node); }
    }
    function header(title, subtitle, actionsHtml) {
      if (A.pageHeader) {
        var h = A.pageHeader({ title: title, subtitle: subtitle, actionsHtml: actionsHtml || '' });
        if (typeof h === 'string') return h;
        if (h && h.nodeType === 1) return h.outerHTML;
      }
      return '<div class="adm-page-head"><h1>' + esc(title) + '</h1>' +
        (subtitle ? '<p class="adm-muted">' + esc(subtitle) + '</p>' : '') + (actionsHtml || '') + '</div>';
    }
    function loading(el, headHtml) {
      var sk = '';
      if (A.skeleton) { var s = A.skeleton(); sk = typeof s === 'string' ? s : (s && s.nodeType === 1 ? s.outerHTML : ''); }
      setContent(el, '<div class="adm-page">' + (headHtml || '') + (sk || '<div class="adm-skeleton" aria-busy="true"></div>') + '</div>');
    }
    function errorView(el, headHtml, err, retry) {
      var title = isForbidden(err)
        ? L('You do not have permission to view this.', 'এটি দেখার অনুমতি আপনার নেই।')
        : L('Could not load data.', 'ডেটা লোড করা যায়নি।');
      var body = '';
      if (A.errorState && !isForbidden(err)) {
        var r = A.errorState(err, retry);
        body = typeof r === 'string' ? r : (r && r.nodeType === 1 ? r.outerHTML : '');
      }
      if (!body) {
        body = '<div class="adm-error" role="alert"><p><strong>' + esc(title) + '</strong></p>' +
          '<p class="adm-muted">' + esc(errMsg(err)) + '</p></div>';
      }
      setContent(el, '<div class="adm-page">' + (headHtml || '') + body +
        (isForbidden(err) ? '' : '<div class="adm-actions"><button type="button" class="adm-btn adm-btn-ghost" data-retry>' + esc(L('Retry', 'আবার চেষ্টা করুন')) + '</button></div>') + '</div>');
      var btn = el.querySelector('[data-retry]');
      if (btn && retry) btn.addEventListener('click', retry);
    }
    function emptyHtml(msg) {
      if (A.emptyState) {
        var r = A.emptyState(msg);
        if (typeof r === 'string' && r) return r;
        if (r && r.nodeType === 1) return r.outerHTML;
      }
      return '<div class="adm-empty"><p>' + esc(msg) + '</p></div>';
    }
    function pager(el, page, perPage, total, onPage) {
      var host = el.querySelector('[data-pager]');
      if (!host || !A.pagination || total <= perPage) return;
      var r = A.pagination({ page: page, perPage: perPage, total: total, onPage: onPage });
      if (r && r.nodeType === 1) { host.innerHTML = ''; host.appendChild(r); }
      else if (typeof r === 'string') {
        host.innerHTML = r;
        host.querySelectorAll('[data-page]').forEach(function (b) {
          b.addEventListener('click', function () { onPage(Number(b.getAttribute('data-page'))); });
        });
      }
    }
    function statusLabel(v) { return A.statusLabel ? A.statusLabel(v) : String(v == null ? '' : v).replace(/_/g, ' '); }
    function badge(status) {
      if (!status) return '—';
      if (A.badge) { var b = A.badge(status); if (typeof b === 'string' && b) return b; }
      return '<span class="adm-badge">' + esc(statusLabel(status)) + '</span>';
    }
    function banner(kind, en, bn) {
      return '<div class="adm-banner adm-banner-' + kind + '" role="note">' + esc(L(en, bn)) + '</div>';
    }
    function kpi(label, value, sub) {
      return '<div class="adm-kpi"><div class="adm-muted">' + esc(label) + '</div>' +
        '<div class="adm-kpi-value adm-num">' + esc(value) + '</div>' +
        (sub ? '<div class="adm-muted">' + esc(sub) + '</div>' : '') + '</div>';
    }
    function table(cols, rowsHtml) {
      var th = cols.map(function (c) {
        return '<th' + (c.num ? ' class="adm-num"' : '') + ' scope="col">' + esc(c.label) + '</th>';
      }).join('');
      return '<div class="adm-table-wrap"><table class="adm-table"><thead><tr>' + th +
        '</tr></thead><tbody>' + rowsHtml + '</tbody></table></div>';
    }
    /* Reason + confirm modal (confirmDialog has no input, so reason
       actions use this). Resolves reason string, or null if cancelled. */
    function reasonDialog(opts) {
      return new Promise(function (resolve) {
        var wrap = document.createElement('div');
        wrap.className = 'adm-modal-backdrop';
        wrap.innerHTML =
          '<div class="adm-modal" role="dialog" aria-modal="true" aria-label="' + esc(opts.title) + '">' +
          '<h2>' + esc(opts.title) + '</h2>' +
          (opts.body ? '<p class="adm-muted">' + esc(opts.body) + '</p>' : '') +
          '<label>' + esc(L('Reason', 'কারণ')) + (opts.requireReason ? ' *' : ' (' + esc(L('optional', 'ঐচ্ছিক')) + ')') +
          '<textarea class="adm-input" data-reason rows="3" maxlength="500"></textarea></label>' +
          '<p class="adm-muted" data-reason-err hidden>' + esc(L('A reason is required.', 'কারণ দেওয়া আবশ্যক।')) + '</p>' +
          '<div class="adm-actions">' +
          '<button type="button" class="adm-btn adm-btn-ghost" data-cancel>' + esc(L('Cancel', 'বাতিল')) + '</button>' +
          '<button type="button" class="adm-btn ' + (opts.danger ? 'adm-btn-danger' : 'adm-btn-primary') + '" data-ok>' + esc(opts.confirmLabel || L('Confirm', 'নিশ্চিত করুন')) + '</button>' +
          '</div></div>';
        document.body.appendChild(wrap);
        var ta = wrap.querySelector('[data-reason]');
        var done = function (val) { wrap.remove(); document.removeEventListener('keydown', onKey); resolve(val); };
        var onKey = function (e) { if (e.key === 'Escape') done(null); };
        document.addEventListener('keydown', onKey);
        wrap.querySelector('[data-cancel]').addEventListener('click', function () { done(null); });
        wrap.addEventListener('click', function (e) { if (e.target === wrap) done(null); });
        wrap.querySelector('[data-ok]').addEventListener('click', function () {
          var v = ta.value.trim();
          if (opts.requireReason && !v) { wrap.querySelector('[data-reason-err]').hidden = false; ta.focus(); return; }
          done(v);
        });
        ta.focus();
      });
    }
    /* Mutation guard: pending-disable, success toast only after API,
       error surfaced, then refresh. */
    function mutate(btn, run, successMsg, refresh) {
      if (btn) { if (btn.disabled) return Promise.resolve(); btn.disabled = true; }
      return Promise.resolve().then(run).then(function (res) {
        if (A.toast) A.toast(typeof successMsg === 'function' ? successMsg(res) : successMsg, 'success');
        if (refresh) refresh();
        return res;
      }).catch(function (err) {
        if (A.toast) A.toast(errMsg(err), 'error');
        if (btn) btn.disabled = false;
      });
    }
    function statusOptions(current, values) {
      return '<option value="">' + esc(L('All statuses', 'সব স্ট্যাটাস')) + '</option>' + values.map(function (v) {
        return '<option value="' + esc(v) + '"' + (v === current ? ' selected' : '') + '>' + esc(statusLabel(v)) + '</option>';
      }).join('');
    }
    function csvDownload(filename, rows) {
      var csv = rows.map(function (r) {
        return r.map(function (c) { return '"' + String(c == null ? '' : c).replace(/"/g, '""') + '"'; }).join(',');
      }).join('\n');
      var a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
      a.download = filename;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
    }

    /* ================= affiliate/accounts ================= */
    function viewAccounts(arg) {
      var el = mount(arg); if (!el) return;
      var state = { q: '', status: '', page: 1 };
      var head = header(L('Affiliate Accounts', 'অ্যাফিলিয়েট অ্যাকাউন্ট'),
        L('Approve, suspend and inspect affiliate accounts.', 'অ্যাফিলিয়েট অ্যাকাউন্ট অনুমোদন, স্থগিত ও পর্যালোচনা করুন।'));
      function load() {
        loading(el, head);
        A.api('/api/v1/admin/affiliates' + qs({ q: state.q, status: state.status, page: state.page, per_page: PER_PAGE }))
          .then(function (res) { render(list(res)); })
          .catch(function (err) { errorView(el, head, err, load); });
      }
      function render(data) {
        var rows = data.items.map(function (a) {
          var id = pick(a, 'id', 'affiliate_id');
          var status = String(pick(a, 'status') || '');
          var actions = '<button type="button" class="adm-btn adm-btn-ghost" data-act="view" data-id="' + esc(id) + '">' + esc(L('View', 'দেখুন')) + '</button>';
          if (status === 'pending') actions += '<button type="button" class="adm-btn adm-btn-primary" data-act="approve" data-id="' + esc(id) + '">' + esc(L('Approve', 'অনুমোদন')) + '</button>';
          if (status === 'approved' || status === 'active') actions += '<button type="button" class="adm-btn adm-btn-danger" data-act="suspend" data-id="' + esc(id) + '">' + esc(L('Suspend', 'স্থগিত করুন')) + '</button>';
          if (status === 'suspended' || status === 'rejected') actions += '<button type="button" class="adm-btn adm-btn-primary" data-act="approve" data-id="' + esc(id) + '">' + esc(L('Reactivate', 'পুনরায় চালু')) + '</button>';
          return '<tr><td>' + esc(pick(a, 'name', 'full_name') || '—') + '</td>' +
            '<td>' + esc(pick(a, 'email') || '—') + '</td>' +
            '<td>' + esc(pick(a, 'code', 'affiliate_code', 'referral_code') || '—') + '</td>' +
            '<td>' + badge(status) + '</td>' +
            '<td class="adm-num">' + cnt(pick(a, 'clicks', 'click_count', 'total_clicks')) + '</td>' +
            '<td class="adm-num">' + cnt(pick(a, 'orders', 'order_count', 'conversions', 'total_orders')) + '</td>' +
            '<td class="adm-num">' + money(pick(a, 'commissions', 'commissions_taka', 'total_commission', 'commission_total', 'total_commissions')) + '</td>' +
            '<td>' + dt(pick(a, 'joined_at', 'created_at')) + '</td>' +
            '<td><div class="adm-actions">' + actions + '</div></td></tr>';
        }).join('');
        setContent(el, '<div class="adm-page">' + head +
          '<div class="adm-panel"><div class="adm-filterbar">' +
          '<input class="adm-input" type="search" data-q placeholder="' + esc(L('Search name, email or code', 'নাম, ইমেইল বা কোড খুঁজুন')) + '" value="' + esc(state.q) + '" aria-label="' + esc(L('Search affiliates', 'অ্যাফিলিয়েট খুঁজুন')) + '">' +
          '<select class="adm-select" data-status aria-label="' + esc(L('Status filter', 'স্ট্যাটাস ফিল্টার')) + '">' +
          statusOptions(state.status, ['pending', 'approved', 'active', 'suspended', 'rejected']) + '</select>' +
          '</div>' +
          (data.items.length ? table([
            { label: L('Name', 'নাম') }, { label: L('Email', 'ইমেইল') }, { label: L('Code', 'কোড') },
            { label: L('Status', 'স্ট্যাটাস') }, { label: L('Clicks', 'ক্লিক'), num: true },
            { label: L('Orders', 'অর্ডার'), num: true }, { label: L('Commissions', 'কমিশন'), num: true },
            { label: L('Joined', 'যোগ দিয়েছেন') }, { label: L('Actions', 'অ্যাকশন') }
          ], rows) : emptyHtml(L('No affiliates match.', 'কোনো অ্যাফিলিয়েট মেলেনি।'))) +
          '<div class="adm-pagination" data-pager></div></div></div>');
        pager(el, data.page, data.perPage, data.total, function (p) { state.page = p; load(); });
        var qInput = el.querySelector('[data-q]');
        var onSearch = A.debounce ? A.debounce(function () { state.q = qInput.value.trim(); state.page = 1; load(); }, 350)
          : function () { state.q = qInput.value.trim(); state.page = 1; load(); };
        qInput.addEventListener('input', onSearch);
        el.querySelector('[data-status]').addEventListener('change', function (e) { state.status = e.target.value; state.page = 1; load(); });
        el.querySelectorAll('[data-act]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            var id = btn.getAttribute('data-id');
            if (btn.getAttribute('data-act') === 'view') return openDetail(id);
            var approve = btn.getAttribute('data-act') === 'approve';
            reasonDialog({
              title: approve ? L('Approve affiliate?', 'অ্যাফিলিয়েট অনুমোদন করবেন?') : L('Suspend affiliate?', 'অ্যাফিলিয়েট স্থগিত করবেন?'),
              body: approve ? '' : L('A suspended affiliate cannot earn new commissions until reactivated.', 'পুনরায় চালু না করা পর্যন্ত স্থগিত অ্যাফিলিয়েট নতুন কমিশন পাবেন না।'),
              confirmLabel: approve ? L('Approve', 'অনুমোদন') : L('Suspend', 'স্থগিত করুন'),
              danger: !approve, requireReason: !approve
            }).then(function (reason) {
              if (reason === null) return;
              mutate(btn, function () {
                return A.api('/api/v1/admin/affiliates/' + encodeURIComponent(id), {
                  method: 'PATCH', body: { status: approve ? 'approved' : 'suspended', reason: reason || undefined }
                });
              }, approve ? L('Affiliate approved.', 'অ্যাফিলিয়েট অনুমোদিত হয়েছে।') : L('Affiliate suspended.', 'অ্যাফিলিয়েট স্থগিত হয়েছে।'), load);
            });
          });
        });
      }
      function openDetail(id) {
        var drawer = document.createElement('div');
        drawer.className = 'adm-drawer';
        drawer.setAttribute('role', 'dialog');
        drawer.setAttribute('aria-label', L('Affiliate detail', 'অ্যাফিলিয়েটের বিবরণ'));
        drawer.innerHTML = '<div class="adm-actions"><button type="button" class="adm-btn adm-btn-ghost" data-close>' + esc(L('Close', 'বন্ধ করুন')) + '</button></div><div class="adm-skeleton" aria-busy="true"></div>';
        el.appendChild(drawer);
        var close = function () { drawer.remove(); document.removeEventListener('keydown', onKey); };
        var onKey = function (e) { if (e.key === 'Escape') close(); };
        document.addEventListener('keydown', onKey);
        drawer.querySelector('[data-close]').addEventListener('click', close);
        A.api('/api/v1/admin/affiliates/' + encodeURIComponent(id)).then(function (res) {
          var a = (res && (res.affiliate || res.item)) || res || {};
          var links = pick(res, 'links') || pick(a, 'links') || [];
          var comms = pick(res, 'commissions') || pick(a, 'commissions_summary', 'commission_summary');
          var kv = [
            [L('Name', 'নাম'), pick(a, 'name', 'full_name')],
            [L('Email', 'ইমেইল'), pick(a, 'email')],
            [L('Code', 'কোড'), pick(a, 'code', 'affiliate_code', 'referral_code')],
            [L('Channel', 'চ্যানেল'), pick(a, 'channel')],
            [L('Status', 'স্ট্যাটাস'), pick(a, 'status') ? statusLabel(pick(a, 'status')) : undefined],
            [L('Commission rate', 'কমিশনের হার'), pick(a, 'commission_rate', 'rate') != null ? pct(pick(a, 'commission_rate', 'rate')) : undefined],
            [L('Clicks', 'ক্লিক'), pick(a, 'clicks', 'click_count', 'total_clicks') != null ? cnt(pick(a, 'clicks', 'click_count', 'total_clicks')) : (pick(res, 'clicks') != null ? cnt(pick(res, 'clicks')) : undefined)],
            [L('Orders', 'অর্ডার'), pick(a, 'orders', 'order_count', 'conversions') != null ? cnt(pick(a, 'orders', 'order_count', 'conversions')) : undefined],
            [L('Joined', 'যোগ দিয়েছেন'), pick(a, 'joined_at', 'created_at') ? dt(pick(a, 'joined_at', 'created_at')) : undefined]
          ].filter(function (r) { return r[1] !== undefined && r[1] !== null && r[1] !== ''; });
          var html = '<div class="adm-actions"><button type="button" class="adm-btn adm-btn-ghost" data-close>' + esc(L('Close', 'বন্ধ করুন')) + '</button></div>' +
            '<h2>' + esc(pick(a, 'name', 'full_name') || L('Affiliate', 'অ্যাফিলিয়েট')) + '</h2>' +
            table([{ label: L('Field', 'তথ্য') }, { label: L('Value', 'মান') }],
              kv.map(function (r) { return '<tr><td>' + esc(r[0]) + '</td><td>' + esc(r[1]) + '</td></tr>'; }).join(''));
          if (Array.isArray(links) && links.length) {
            html += '<h3>' + esc(L('Links', 'লিংকসমূহ')) + '</h3>' + table(
              [{ label: L('Product', 'পণ্য') }, { label: L('Clicks', 'ক্লিক'), num: true }, { label: L('Conversions', 'কনভার্সন'), num: true }],
              links.slice(0, 20).map(function (lk) {
                return '<tr><td>' + esc(pick(lk, 'product_name', 'product', 'destination', 'url') || '—') + '</td>' +
                  '<td class="adm-num">' + cnt(pick(lk, 'clicks', 'click_count')) + '</td>' +
                  '<td class="adm-num">' + cnt(pick(lk, 'conversions', 'orders')) + '</td></tr>';
              }).join(''));
          }
          if (comms && typeof comms === 'object' && !Array.isArray(comms)) {
            html += '<h3>' + esc(L('Commissions summary', 'কমিশনের সারসংক্ষেপ')) + '</h3>' + table(
              [{ label: L('Status', 'স্ট্যাটাস') }, { label: L('Amount', 'পরিমাণ'), num: true }],
              Object.keys(comms).map(function (k) {
                return '<tr><td>' + badge(k) + '</td><td class="adm-num">' + money(comms[k]) + '</td></tr>';
              }).join(''));
          } else if (Array.isArray(comms) && comms.length) {
            html += '<h3>' + esc(L('Recent commissions', 'সাম্প্রতিক কমিশন')) + '</h3>' + table(
              [{ label: L('Amount', 'পরিমাণ'), num: true }, { label: L('Status', 'স্ট্যাটাস') }, { label: L('Date', 'তারিখ') }],
              comms.slice(0, 20).map(function (c) {
                return '<tr><td class="adm-num">' + money(pick(c, 'amount', 'commission', 'commission_amount')) + '</td>' +
                  '<td>' + badge(pick(c, 'status')) + '</td><td>' + dt(pick(c, 'created_at')) + '</td></tr>';
              }).join(''));
          }
          drawer.innerHTML = html;
          drawer.querySelector('[data-close]').addEventListener('click', close);
        }).catch(function (err) {
          drawer.innerHTML = '<div class="adm-actions"><button type="button" class="adm-btn adm-btn-ghost" data-close>' + esc(L('Close', 'বন্ধ করুন')) + '</button></div>' +
            '<div class="adm-error" role="alert">' + esc(isForbidden(err) ? L('You do not have permission to view this.', 'এটি দেখার অনুমতি আপনার নেই।') : errMsg(err)) + '</div>';
          drawer.querySelector('[data-close]').addEventListener('click', close);
        });
      }
      load();
    }

    /* ================= affiliate/commission-settings ================= */
    function viewCommissionSettings(arg) {
      var el = mount(arg); if (!el) return;
      var head = header(L('Commission Settings', 'কমিশন সেটিংস'),
        L('Current commission rates as reported by the backend.', 'ব্যাকএন্ড থেকে পাওয়া বর্তমান কমিশনের হার।'));
      function load() {
        loading(el, head);
        Promise.allSettled([
          A.api('/api/v1/admin/settings'),
          A.api('/api/v1/admin/affiliates' + qs({ page: 1, per_page: 100 }))
        ]).then(function (results) {
          var sRes = results[0], aRes = results[1];
          if (sRes.status === 'rejected' && isForbidden(sRes.reason)) return errorView(el, head, sRes.reason, load);
          var settings = sRes.status === 'fulfilled' ? (sRes.value && (sRes.value.settings || sRes.value.item)) || sRes.value || {} : null;
          var rateKeys = settings ? Object.keys(settings).filter(function (k) { return /rate|commission/i.test(k) && num0(settings[k]) !== null; }) : [];
          var html = '<div class="adm-page">' + head;
          if (settings && rateKeys.length) {
            html += '<div class="adm-panel"><h2>' + esc(L('Platform rates (from API)', 'প্ল্যাটফর্মের হার (API থেকে)')) + '</h2>' +
              table([{ label: L('Setting', 'সেটিং') }, { label: L('Rate', 'হার'), num: true }],
                rateKeys.map(function (k) {
                  return '<tr><td>' + esc(k) + '</td><td class="adm-num">' + esc(pct(settings[k])) + '</td></tr>';
                }).join('')) + '</div>';
          } else {
            html += '<div class="adm-panel">' + emptyHtml(settings
              ? L('The settings API returned no commission rate. No rate is assumed here.', 'সেটিংস API কোনো কমিশনের হার দেয়নি। এখানে কোনো হার ধরে নেওয়া হয়নি।')
              : L('Commission settings are not available from the backend yet.', 'ব্যাকএন্ড থেকে এখনো কমিশন সেটিংস পাওয়া যাচ্ছে না।')) + '</div>';
          }
          /* Per-affiliate rates, only if the API actually provides them. */
          if (aRes.status === 'fulfilled') {
            var withRate = list(aRes.value).items.filter(function (a) { return pick(a, 'commission_rate', 'rate') != null; });
            if (withRate.length) {
              html += '<div class="adm-panel"><h2>' + esc(L('Per-affiliate rates', 'অ্যাফিলিয়েটভিত্তিক হার')) + '</h2>' +
                table([{ label: L('Affiliate', 'অ্যাফিলিয়েট') }, { label: L('Code', 'কোড') }, { label: L('Rate', 'হার'), num: true }],
                  withRate.map(function (a) {
                    return '<tr><td>' + esc(pick(a, 'name', 'email') || '—') + '</td><td>' + esc(pick(a, 'code', 'affiliate_code') || '—') + '</td>' +
                      '<td class="adm-num">' + esc(pct(pick(a, 'commission_rate', 'rate'))) + '</td></tr>';
                  }).join('')) + '</div>';
            }
          }
          var editable = settings && (settings.commission_editable === true || settings.editable === true);
          if (!editable) {
            html += '<div class="adm-panel">' + banner('warning',
              'Read-only: no editable commission-settings endpoint exists yet. Changing rates (platform, per-affiliate, or product-wise) needs an owner decision and a backend endpoint with audit logging. No rate has been invented on this screen.',
              'শুধু পড়ার জন্য: কমিশন সেটিংস বদলানোর কোনো এন্ডপয়েন্ট এখনো নেই। হার বদলাতে মালিকের সিদ্ধান্ত ও অডিট লগসহ ব্যাকএন্ড এন্ডপয়েন্ট দরকার। এই স্ক্রিনে কোনো হার বানানো হয়নি।') + '</div>';
          }
          html += '</div>';
          setContent(el, html);
        });
      }
      load();
    }

    /* ================= affiliate/tracking ================= */
    function viewTracking(arg) {
      var el = mount(arg); if (!el) return;
      var state = { q: '', page: 1 };
      var head = header(L('Link & Conversion Tracking', 'লিংক ও কনভার্সন ট্র্যাকিং'),
        L('Affiliate links, clicks and conversions.', 'অ্যাফিলিয়েট লিংক, ক্লিক ও কনভার্সন।'));
      function load() {
        loading(el, head);
        A.api('/api/v1/admin/affiliate-links' + qs({ q: state.q, page: state.page, per_page: PER_PAGE }))
          .then(function (res) { render(res, list(res)); })
          .catch(function (err) { errorView(el, head, err, load); });
      }
      function render(res, data) {
        var rows = data.items.map(function (lk) {
          var clicks = num0(pick(lk, 'clicks', 'click_count'));
          var conv = num0(pick(lk, 'conversions', 'orders', 'conversion_count'));
          var rate = pick(lk, 'conversion_rate') != null ? pct(pick(lk, 'conversion_rate'))
            : (clicks && conv !== null ? (A.fmtPct ? A.fmtPct(Math.round((conv / clicks) * 10000) / 100) : (Math.round((conv / clicks) * 10000) / 100) + '%') : '—');
          var dest = pick(lk, 'destination', 'destination_url', 'url', 'target_url');
          return '<tr><td>' + esc(pick(lk, 'affiliate_name', 'affiliate', 'affiliate_email') || '—') + '</td>' +
            '<td>' + esc(pick(lk, 'product_name', 'product', 'product_title') || '—') + '</td>' +
            '<td title="' + esc(dest || '') + '">' + esc(dest ? String(dest).slice(0, 60) : '—') + '</td>' +
            '<td class="adm-num">' + cnt(clicks) + '</td>' +
            '<td class="adm-num">' + cnt(conv) + '</td>' +
            '<td class="adm-num">' + esc(rate) + '</td>' +
            '<td>' + dt(pick(lk, 'created_at')) + '</td></tr>';
        }).join('');
        var attribution = res && pick(res, 'attribution_model', 'attribution', 'note');
        setContent(el, '<div class="adm-page">' + head +
          '<div class="adm-panel"><div class="adm-filterbar">' +
          '<input class="adm-input" type="search" data-q placeholder="' + esc(L('Search affiliate or product', 'অ্যাফিলিয়েট বা পণ্য খুঁজুন')) + '" value="' + esc(state.q) + '" aria-label="' + esc(L('Search links', 'লিংক খুঁজুন')) + '">' +
          '</div>' +
          (data.items.length ? table([
            { label: L('Affiliate', 'অ্যাফিলিয়েট') }, { label: L('Product', 'পণ্য') },
            { label: L('Destination', 'গন্তব্য') }, { label: L('Clicks', 'ক্লিক'), num: true },
            { label: L('Conversions', 'কনভার্সন'), num: true }, { label: L('Conv. rate', 'কনভার্সন হার'), num: true },
            { label: L('Created', 'তৈরি হয়েছে') }
          ], rows) : emptyHtml(L('No affiliate links found.', 'কোনো অ্যাফিলিয়েট লিংক পাওয়া যায়নি।'))) +
          '<div class="adm-pagination" data-pager></div>' +
          '<p class="adm-muted">' + esc(attribution
            ? L('Attribution model (from API): ', 'অ্যাট্রিবিউশন মডেল (API থেকে): ') + attribution
            : L('The API does not state an attribution model (window, last-click, deduplication) yet — backend/owner to confirm before relying on conversion counts for payouts.',
                'API এখনো অ্যাট্রিবিউশন মডেল (উইন্ডো, লাস্ট-ক্লিক, ডিডুপ্লিকেশন) জানায়নি — পেআউটের জন্য কনভার্সন সংখ্যার উপর নির্ভর করার আগে ব্যাকএন্ড/মালিকের নিশ্চিতকরণ দরকার।')) + '</p>' +
          '</div></div>');
        pager(el, data.page, data.perPage, data.total, function (p) { state.page = p; load(); });
        var qInput = el.querySelector('[data-q]');
        var onSearch = A.debounce ? A.debounce(function () { state.q = qInput.value.trim(); state.page = 1; load(); }, 350)
          : function () { state.q = qInput.value.trim(); state.page = 1; load(); };
        qInput.addEventListener('input', onSearch);
      }
      load();
    }

    /* ================= affiliate/commission-approval ================= */
    function viewCommissionApproval(arg) {
      var el = mount(arg); if (!el) return;
      var state = { status: 'pending', page: 1 };
      var head = header(L('Commission Approval', 'কমিশন অনুমোদন'),
        L('Review affiliate commissions. Approval records a status only — it does not pay anyone.', 'অ্যাফিলিয়েট কমিশন পর্যালোচনা করুন। অনুমোদন শুধু স্ট্যাটাস রেকর্ড করে — কাউকে টাকা দেয় না।'));
      function load() {
        loading(el, head);
        A.api('/api/v1/admin/affiliate-commissions' + qs({ status: state.status, page: state.page, per_page: PER_PAGE }))
          .then(function (res) { render(list(res)); })
          .catch(function (err) { errorView(el, head, err, load); });
      }
      function render(data) {
        var rows = data.items.map(function (c) {
          var id = pick(c, 'id', 'commission_id');
          var status = String(pick(c, 'status') || '');
          var actions = '';
          if (status === 'pending') {
            actions = '<button type="button" class="adm-btn adm-btn-primary" data-act="approved" data-id="' + esc(id) + '">' + esc(L('Approve', 'অনুমোদন')) + '</button>' +
              '<button type="button" class="adm-btn adm-btn-danger" data-act="rejected" data-id="' + esc(id) + '">' + esc(L('Reject', 'প্রত্যাখ্যান')) + '</button>';
          }
          return '<tr><td>' + esc(pick(c, 'affiliate_name', 'affiliate', 'affiliate_email') || '—') + '</td>' +
            '<td>' + esc(pick(c, 'order_id', 'order_ref', 'source', 'product_name') || '—') + '</td>' +
            '<td class="adm-num">' + money(pick(c, 'base_amount', 'order_amount', 'sale_amount', 'base')) + '</td>' +
            '<td class="adm-num">' + esc(pct(pick(c, 'rate', 'commission_rate'))) + '</td>' +
            '<td class="adm-num">' + money(pick(c, 'amount', 'commission', 'commission_amount')) + '</td>' +
            '<td>' + badge(status) + '</td>' +
            '<td>' + dt(pick(c, 'created_at')) + '</td>' +
            '<td><div class="adm-actions">' + actions + '</div></td></tr>';
        }).join('');
        setContent(el, '<div class="adm-page">' + head +
          banner('info', 'No payment rail connected — approving a commission records its status only, no money moves.',
            'কোনো পেমেন্ট রেল সংযুক্ত নেই — কমিশন অনুমোদন শুধু স্ট্যাটাস রেকর্ড করে, কোনো টাকা নড়ে না।') +
          '<div class="adm-panel"><div class="adm-filterbar">' +
          '<select class="adm-select" data-status aria-label="' + esc(L('Status filter', 'স্ট্যাটাস ফিল্টার')) + '">' +
          statusOptions(state.status, ['pending', 'approved', 'rejected', 'paid']) + '</select></div>' +
          (data.items.length ? table([
            { label: L('Affiliate', 'অ্যাফিলিয়েট') }, { label: L('Order / source', 'অর্ডার / উৎস') },
            { label: L('Base amount', 'ভিত্তি পরিমাণ'), num: true }, { label: L('Rate', 'হার'), num: true },
            { label: L('Commission', 'কমিশন'), num: true }, { label: L('Status', 'স্ট্যাটাস') },
            { label: L('Created', 'তৈরি হয়েছে') }, { label: L('Actions', 'অ্যাকশন') }
          ], rows) : emptyHtml(state.status === 'pending'
            ? L('No commissions waiting for approval.', 'অনুমোদনের অপেক্ষায় কোনো কমিশন নেই।')
            : L('No commissions with this status.', 'এই স্ট্যাটাসের কোনো কমিশন নেই।'))) +
          '<div class="adm-pagination" data-pager></div></div></div>');
        pager(el, data.page, data.perPage, data.total, function (p) { state.page = p; load(); });
        el.querySelector('[data-status]').addEventListener('change', function (e) { state.status = e.target.value; state.page = 1; load(); });
        el.querySelectorAll('[data-act]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            var id = btn.getAttribute('data-id');
            var next = btn.getAttribute('data-act');
            var approve = next === 'approved';
            var ask = approve && A.confirmDialog
              ? A.confirmDialog({
                  title: L('Approve this commission?', 'এই কমিশন অনুমোদন করবেন?'),
                  body: L('This records the commission as approved. No money moves until a payout rail exists.', 'এটি কমিশনকে অনুমোদিত হিসেবে রেকর্ড করবে। পেআউট রেল না আসা পর্যন্ত কোনো টাকা নড়বে না।'),
                  confirmLabel: L('Approve', 'অনুমোদন')
                }).then(function (ok) { return ok ? '' : null; })
              : reasonDialog({
                  title: approve ? L('Approve this commission?', 'এই কমিশন অনুমোদন করবেন?') : L('Reject this commission?', 'এই কমিশন প্রত্যাখ্যান করবেন?'),
                  confirmLabel: approve ? L('Approve', 'অনুমোদন') : L('Reject', 'প্রত্যাখ্যান'),
                  danger: !approve, requireReason: !approve
                });
            ask.then(function (reason) {
              if (reason === null) return;
              /* L51 P2-2: do NOT pre-disable btn — mutate() bails on
                 btn.disabled, so the PATCH never fired. mutate disables
                 btn synchronously (double-click guard); the sibling is
                 disabled in the same tick after mutate starts and
                 re-enabled if it fails (success reloads via load). */
              var row = btn.closest('tr');
              var siblings = row ? Array.prototype.slice.call(row.querySelectorAll('button')).filter(function (b) { return b !== btn; }) : [];
              var done = mutate(btn, function () {
                return A.api('/api/v1/admin/affiliate-commissions/' + encodeURIComponent(id), {
                  method: 'PATCH', body: { status: next, reason: reason || undefined }
                });
              }, approve
                ? L('Commission approved — record updated, no money moved.', 'কমিশন অনুমোদিত — রেকর্ড আপডেট হয়েছে, কোনো টাকা নড়েনি।')
                : L('Commission rejected — record updated.', 'কমিশন প্রত্যাখ্যাত — রেকর্ড আপডেট হয়েছে।'), load);
              siblings.forEach(function (b) { b.disabled = true; });
              if (done && done.then) done.then(function () {
                if (row && document.contains(row) && !btn.disabled)
                  siblings.forEach(function (b) { b.disabled = false; });
              });
            });
          });
        });
      }
      load();
    }

    /* ================= affiliate/reports ================= */
    function viewReports(arg) {
      var el = mount(arg); if (!el) return;
      var head = header(L('Affiliate Performance Reports', 'অ্যাফিলিয়েট পারফরম্যান্স রিপোর্ট'),
        L('Aggregates from the affiliate records the API returns.', 'API থেকে পাওয়া অ্যাফিলিয়েট রেকর্ডের সমষ্টি।'));
      function load() {
        loading(el, head);
        A.api('/api/v1/admin/affiliates' + qs({ page: 1, per_page: 100 }))
          .then(function (res) { render(list(res)); })
          .catch(function (err) { errorView(el, head, err, load); });
      }
      function render(data) {
        var clicks = 0, orders = 0, comms = 0, hasClicks = false, hasOrders = false, hasComms = false;
        data.items.forEach(function (a) {
          var c = num0(pick(a, 'clicks', 'click_count', 'total_clicks'));
          var o = num0(pick(a, 'orders', 'order_count', 'conversions', 'total_orders'));
          var m = num0(pick(a, 'commissions', 'total_commission', 'commission_total', 'total_commissions'));
          if (c !== null) { clicks += c; hasClicks = true; }
          if (o !== null) { orders += o; hasOrders = true; }
          if (m !== null) { comms += m; hasComms = true; }
        });
        var sorted = data.items.slice().sort(function (x, y) {
          return (num0(pick(y, 'clicks', 'click_count', 'total_clicks')) || 0) - (num0(pick(x, 'clicks', 'click_count', 'total_clicks')) || 0);
        });
        var sampled = data.total > data.items.length;
        var rows = sorted.map(function (a) {
          var c = num0(pick(a, 'clicks', 'click_count', 'total_clicks'));
          var o = num0(pick(a, 'orders', 'order_count', 'conversions', 'total_orders'));
          return '<tr><td>' + esc(pick(a, 'name', 'email') || '—') + '</td>' +
            '<td>' + esc(pick(a, 'code', 'affiliate_code') || '—') + '</td>' +
            '<td>' + badge(pick(a, 'status')) + '</td>' +
            '<td class="adm-num">' + cnt(c) + '</td>' +
            '<td class="adm-num">' + cnt(o) + '</td>' +
            '<td class="adm-num">' + esc(c && o !== null ? (A.fmtPct ? A.fmtPct(Math.round((o / c) * 10000) / 100) : (Math.round((o / c) * 10000) / 100) + '%') : '—') + '</td>' +
            '<td class="adm-num">' + money(pick(a, 'commissions', 'total_commission', 'commission_total', 'total_commissions')) + '</td></tr>';
        }).join('');
        setContent(el, '<div class="adm-page">' + head +
          '<div class="adm-grid">' +
          kpi(L('Total affiliates', 'মোট অ্যাফিলিয়েট'), cnt(data.total)) +
          kpi(L('Clicks', 'ক্লিক'), hasClicks ? cnt(clicks) : '—', sampled ? L('loaded records only', 'শুধু লোড করা রেকর্ড') : '') +
          kpi(L('Orders', 'অর্ডার'), hasOrders ? cnt(orders) : '—', sampled ? L('loaded records only', 'শুধু লোড করা রেকর্ড') : '') +
          kpi(L('Commissions', 'কমিশন'), hasComms ? money(comms) : '—', sampled ? L('loaded records only', 'শুধু লোড করা রেকর্ড') : '') +
          '</div>' +
          '<div class="adm-panel"><div class="adm-actions">' +
          '<button type="button" class="adm-btn adm-btn-ghost" data-csv>' + esc(L('Export CSV (loaded records only)', 'CSV এক্সপোর্ট (শুধু লোড করা রেকর্ড)')) + '</button></div>' +
          (data.items.length ? table([
            { label: L('Affiliate', 'অ্যাফিলিয়েট') }, { label: L('Code', 'কোড') }, { label: L('Status', 'স্ট্যাটাস') },
            { label: L('Clicks', 'ক্লিক'), num: true }, { label: L('Orders', 'অর্ডার'), num: true },
            { label: L('Conv. rate', 'কনভার্সন হার'), num: true }, { label: L('Commissions', 'কমিশন'), num: true }
          ], rows) : emptyHtml(L('No affiliates yet.', 'এখনো কোনো অ্যাফিলিয়েট নেই।'))) +
          '<p class="adm-muted">' + esc(L('No date filter: the affiliates API does not support date ranges yet, so these totals cover all time for the loaded records.',
            'তারিখ ফিল্টার নেই: অ্যাফিলিয়েট API এখনো তারিখের পরিসর সমর্থন করে না, তাই এই মোট লোড করা রেকর্ডের সব সময়ের।')) + '</p>' +
          '</div></div>');
        var csvBtn = el.querySelector('[data-csv]');
        if (csvBtn) csvBtn.addEventListener('click', function () {
          var out = [['affiliate', 'code', 'status', 'clicks', 'orders', 'commissions']];
          sorted.forEach(function (a) {
            out.push([pick(a, 'name', 'email') || '', pick(a, 'code', 'affiliate_code') || '', pick(a, 'status') || '',
              pick(a, 'clicks', 'click_count', 'total_clicks') || 0,
              pick(a, 'orders', 'order_count', 'conversions', 'total_orders') || 0,
              pick(a, 'commissions', 'total_commission', 'commission_total', 'total_commissions') || 0]);
          });
          csvDownload('affiliate-report-loaded.csv', out);
        });
      }
      load();
    }

    A.register('affiliate/accounts', viewAccounts);
    A.register('affiliate/commission-settings', viewCommissionSettings);
    A.register('affiliate/tracking', viewTracking);
    A.register('affiliate/commission-approval', viewCommissionApproval);
    A.register('affiliate/reports', viewReports);
  }

  if (window.NookAdmin && window.NookAdmin.register) boot(window.NookAdmin);
  else {
    var tries = 0;
    var timer = setInterval(function () {
      if (window.NookAdmin && window.NookAdmin.register) { clearInterval(timer); boot(window.NookAdmin); }
      else if (++tries > 100) clearInterval(timer);
    }, 100);
  }
})();
