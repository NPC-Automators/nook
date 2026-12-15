/* Nook Admin — Affiliate Management views.
   Registers: affiliate/accounts, affiliate/commission-settings,
   affiliate/tracking, affiliate/commission-approval, affiliate/reports,
   affiliate/kyc-review (additive, CEO 2026-12-12).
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
    /* Rates are PERCENT values from the API (rate_percent / commission_rate:
       5 means 5%, 0.5 means 0.5%) — never rescale them. */
    function pct(v) {
      var n = num0(v); if (n === null) return '—';
      return (Math.round(n * 100) / 100) + '%';
    }
    /* Conversion rate may arrive as a fraction (0.05) or percent (5). */
    function pctFraction(v) {
      var n = num0(v); if (n === null) return '—';
      var p = n <= 1 ? n * 100 : n;
      return (Math.round(p * 100) / 100) + '%';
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
      if (!err) return L('Something went wrong.', 'কিছু একটা ভুল হয়েছে।');
      return err.message || err.error || String(err);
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
    function badge(status) {
      if (!status) return '—';
      if (A.badge) { var b = A.badge(status); if (typeof b === 'string' && b) return b; }
      return '<span class="adm-badge">' + esc(status) + '</span>';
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
        return '<option value="' + esc(v) + '"' + (v === current ? ' selected' : '') + '>' + esc(v) + '</option>';
      }).join('');
    }
    function csvDownload(filename, rows) {
      var csv = rows.map(function (r) {
        return r.map(function (c) {
          var v = String(c == null ? '' : c);
          // Formula-injection guard: a cell starting with = + - @
          // (or tab/CR, optionally after spaces) is text, not a
          // spreadsheet formula, when the export is opened.
          if (/^\s*[=+\-@\t\r]/.test(v)) v = "'" + v;
          return '"' + v.replace(/"/g, '""') + '"';
        }).join(',');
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
      var state = { q: '', status: '', page: 1, selected: {} };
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
          if (status === 'approved') actions += '<button type="button" class="adm-btn adm-btn-danger" data-act="suspend" data-id="' + esc(id) + '">' + esc(L('Suspend', 'স্থগিত করুন')) + '</button>';
          if (status === 'suspended' || status === 'rejected') actions += '<button type="button" class="adm-btn adm-btn-primary" data-act="approve" data-id="' + esc(id) + '">' + esc(L('Reactivate', 'পুনরায় চালু')) + '</button>';
          var check = status === 'pending'
            ? '<input type="checkbox" data-bulk="' + esc(id) + '"' +
              (state.selected[id] ? ' checked' : '') +
              ' aria-label="' + esc(L('Select for bulk approve', 'একসাথে অনুমোদনের জন্য বাছুন')) + '">'
            : '';
          return '<tr><td>' + check + '</td><td>' + esc(pick(a, 'name', 'full_name') || '—') + '</td>' +
            '<td>' + esc(pick(a, 'email') || '—') + '</td>' +
            '<td>' + esc(pick(a, 'code', 'affiliate_code', 'referral_code') || '—') + '</td>' +
            '<td>' + badge(status) + '</td>' +
            '<td class="adm-num">' + cnt(pick(a, 'clicks', 'click_count', 'total_clicks')) + '</td>' +
            '<td class="adm-num">' + cnt(pick(a, 'orders', 'order_count', 'conversions', 'total_orders')) + '</td>' +
            '<td class="adm-num">' + money(pick(a, 'commissions_taka', 'commissions', 'total_commission', 'commission_total', 'total_commissions')) + '</td>' +
            '<td>' + dt(pick(a, 'joined_at', 'created_at')) + '</td>' +
            '<td><div class="adm-actions">' + actions + '</div></td></tr>';
        }).join('');
        setContent(el, '<div class="adm-page">' + head +
          '<div class="adm-panel"><div class="adm-filterbar">' +
          '<input class="adm-input" type="search" data-q placeholder="' + esc(L('Search name, email or code', 'নাম, ইমেইল বা কোড খুঁজুন')) + '" value="' + esc(state.q) + '" aria-label="' + esc(L('Search affiliates', 'অ্যাফিলিয়েট খুঁজুন')) + '">' +
          '<select class="adm-select" data-status aria-label="' + esc(L('Status filter', 'স্ট্যাটাস ফিল্টার')) + '">' +
          statusOptions(state.status, ['pending', 'approved', 'rejected', 'suspended']) + '</select>' +
          '<button type="button" class="adm-btn adm-btn-primary" data-bulk-approve>' +
          esc(L('Approve selected', 'বাছাই করা অনুমোদন করুন')) +
          ' (<span data-bulk-count>' + Object.keys(state.selected).length + '</span>)</button>' +
          '</div>' +
          (data.items.length ? table([
            { label: '' }, { label: L('Name', 'নাম') }, { label: L('Email', 'ইমেইল') }, { label: L('Code', 'কোড') },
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
        el.querySelectorAll('[data-bulk]').forEach(function (box) {
          box.addEventListener('change', function () {
            if (box.checked) state.selected[box.getAttribute('data-bulk')] = true;
            else delete state.selected[box.getAttribute('data-bulk')];
            var c = el.querySelector('[data-bulk-count]');
            if (c) c.textContent = Object.keys(state.selected).length;
          });
        });
        var bulkBtn = el.querySelector('[data-bulk-approve]');
        if (bulkBtn) bulkBtn.addEventListener('click', function () {
          var ids = Object.keys(state.selected);
          if (!ids.length) {
            if (A.toast) A.toast(L('Select at least one pending affiliate first.', 'আগে অন্তত একজন অপেক্ষমাণ অ্যাফিলিয়েট বাছুন।'), 'error');
            return;
          }
          var ask = A.confirmDialog ? A.confirmDialog({
            title: L('Approve ' + ids.length + ' affiliate(s)?', ids.length + ' জন অ্যাফিলিয়েট অনুমোদন করবেন?'),
            body: L('Only pending accounts are approved. KYC is still required before earning or withdrawal.',
              'শুধু অপেক্ষমাণ অ্যাকাউন্ট অনুমোদিত হবে। আয় বা উত্তোলনের আগে KYC তখনো লাগবে।'),
            confirmLabel: L('Approve selected', 'বাছাই করা অনুমোদন করুন')
          }) : Promise.resolve(true);
          ask.then(function (ok) {
            if (!ok) return;
            mutate(bulkBtn, function () {
              return A.api('/api/v1/admin/affiliates/bulk-approve', { method: 'POST', body: { ids: ids } });
            }, function (res) {
              var n = res && res.approved_count != null ? res.approved_count : ids.length;
              return L(n + ' affiliate(s) approved.', n + ' জন অ্যাফিলিয়েট অনুমোদিত হয়েছে।');
            }, function () { state.selected = {}; load(); });
          });
        });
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
            [L('Status', 'স্ট্যাটাস'), pick(a, 'status')],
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
                return '<tr><td class="adm-num">' + money(pick(c, 'amount_taka', 'amount', 'commission', 'commission_amount')) + '</td>' +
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

    /* ================= affiliate/commission-settings =================
       Editable: affiliate settings (attribution/cookie/return window),
       commission rules CRUD, and per-affiliate commission_rate (percent).
       Rates apply to new commission calculations; existing records are
       not rewritten from here. */
    function viewCommissionSettings(arg) {
      var el = mount(arg); if (!el) return;
      var head = header(L('Commission Settings', 'কমিশন সেটিংস'),
        L('Attribution settings, commission rules and per-affiliate rates. Changes apply to new commission calculations.',
          'অ্যাট্রিবিউশন সেটিংস, কমিশন নিয়ম ও অ্যাফিলিয়েটভিত্তিক হার। পরিবর্তন নতুন কমিশন হিসেবে প্রযোজ্য হবে।'));
      var editingRuleId = null;
      var editingRule = null;
      function field(label, inner) {
        return '<label style="display:grid;gap:6px;font-size:13px;font-weight:600">' + esc(label) + inner + '</label>';
      }
      function numInput(name, value, step) {
        return '<input class="adm-input" type="number" min="0" step="' + (step || '1') + '" data-f="' + name +
          '" value="' + esc(value == null ? '' : value) + '">';
      }
      function load() {
        loading(el, head);
        Promise.allSettled([
          A.api('/api/v1/admin/affiliate-settings'),
          A.api('/api/v1/admin/affiliate-commission-rules'),
          A.api('/api/v1/admin/affiliates' + qs({ page: 1, per_page: 100 }))
        ]).then(function (results) {
          var sRes = results[0], rRes = results[1], aRes = results[2];
          if (sRes.status === 'rejected' && isForbidden(sRes.reason)) return errorView(el, head, sRes.reason, load);
          var settings = sRes.status === 'fulfilled'
            ? ((sRes.value && (sRes.value.settings || sRes.value.item)) || sRes.value || {}) : null;
          var rules = [];
          if (rRes.status === 'fulfilled') {
            var rv = rRes.value || {};
            rules = Array.isArray(rv) ? rv : (rv.rules || rv.items || []);
          }
          var affiliates = aRes.status === 'fulfilled' ? list(aRes.value) : null;
          var html = '<div class="adm-page">' + head +
            banner('info',
              'Rates are percent values (5 = 5%). Saving here changes how NEW commissions are calculated; it does not rewrite commissions already recorded, and no money moves.',
              'হার শতাংশে (৫ = ৫%)। এখানে সংরক্ষণ করলে নতুন কমিশনের হিসাব বদলাবে; আগের রেকর্ড করা কমিশন বদলাবে না, এবং কোনো টাকা নড়বে না।');
          /* --- affiliate settings form --- */
          html += '<div class="adm-panel"><h2>' + esc(L('Attribution & windows', 'অ্যাট্রিবিউশন ও সময়সীমা')) + '</h2>';
          if (settings) {
            html += '<div class="adm-form-grid" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:14px">' +
              field(L('Attribution window (days)', 'অ্যাট্রিবিউশন উইন্ডো (দিন)'), numInput('attribution_window_days', settings.attribution_window_days)) +
              field(L('Attribution model', 'অ্যাট্রিবিউশন মডেল'),
                '<input class="adm-input" type="text" data-f="attribution_model" value="' + esc(settings.attribution_model || '') +
                '" placeholder="last_click">') +
              field(L('Cookie days', 'কুকি দিন'), numInput('cookie_days', settings.cookie_days)) +
              field(L('Return period (days)', 'ফেরতের সময়সীমা (দিন)'), numInput('return_period_days', settings.return_period_days)) +
              '</div><div class="adm-actions" style="margin-top:14px">' +
              '<button type="button" class="adm-btn adm-btn-primary" data-save-settings>' +
              esc(L('Save settings', 'সেটিংস সংরক্ষণ করুন')) + '</button></div>';
          } else {
            html += emptyHtml(L('Affiliate settings are not available from the backend yet.', 'ব্যাকএন্ড থেকে এখনো অ্যাফিলিয়েট সেটিংস পাওয়া যাচ্ছে না।'));
          }
          html += '</div>';
          /* --- commission rules --- */
          html += '<div class="adm-panel"><h2>' + esc(L('Commission rules', 'কমিশন নিয়ম')) + '</h2>';
          if (rRes.status !== 'fulfilled') {
            html += emptyHtml(L('Commission rules are not available from the backend yet.', 'ব্যাকএন্ড থেকে এখনো কমিশন নিয়ম পাওয়া যাচ্ছে না।'));
          } else {
            html += (rules.length ? table([
              { label: L('Scope', 'স্কোপ') }, { label: L('Scope ID', 'স্কোপ আইডি') },
              { label: L('Rate', 'হার'), num: true }, { label: L('Status', 'স্ট্যাটাস') },
              { label: L('Actions', 'অ্যাকশন') }
            ], rules.map(function (r) {
              return '<tr><td>' + esc(r.scope || '—') + '</td><td>' + esc(r.scope_id || '—') + '</td>' +
                '<td class="adm-num">' + esc(pct(r.rate_percent)) + '</td>' +
                '<td>' + badge(r.status) + '</td>' +
                '<td><div class="adm-actions">' +
                '<button type="button" class="adm-btn adm-btn-ghost" data-rule-edit="' + esc(r.id) + '">' + esc(L('Edit', 'সম্পাদনা')) + '</button>' +
                '<button type="button" class="adm-btn adm-btn-danger" data-rule-delete="' + esc(r.id) + '">' + esc(L('Delete', 'মুছুন')) + '</button>' +
                '</div></td></tr>';
            }).join('')) : emptyHtml(L('No commission rules yet. Add the first one below.', 'এখনো কোনো কমিশন নিয়ম নেই। নিচে প্রথমটি যোগ করুন।')));
            html += '<h3 style="margin:18px 0 10px">' + esc(editingRuleId
              ? L('Edit rule', 'নিয়ম সম্পাদনা') : L('Add rule', 'নিয়ম যোগ করুন')) + '</h3>' +
              '<div class="adm-form-grid" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:14px">' +
              field(L('Scope', 'স্কোপ'), '<input class="adm-input" type="text" data-r="scope" placeholder="global / category / seller / product" value="' + esc(editingRule ? editingRule.scope || '' : '') + '">') +
              field(L('Scope ID (if any)', 'স্কোপ আইডি (থাকলে)'), '<input class="adm-input" type="text" data-r="scope_id" value="' + esc(editingRule ? editingRule.scope_id || '' : '') + '">') +
              field(L('Rate %', 'হার %'), '<input class="adm-input" type="number" min="0" max="100" step="0.01" data-r="rate_percent" value="' + esc(editingRule && editingRule.rate_percent != null ? editingRule.rate_percent : '') + '">') +
              field(L('Status', 'স্ট্যাটাস'), '<input class="adm-input" type="text" data-r="status" value="' + esc(editingRule ? editingRule.status || 'active' : 'active') + '">') +
              '</div><div class="adm-actions" style="margin-top:14px">' +
              '<button type="button" class="adm-btn adm-btn-primary" data-rule-save>' +
              esc(editingRuleId ? L('Save rule', 'নিয়ম সংরক্ষণ করুন') : L('Add rule', 'নিয়ম যোগ করুন')) + '</button>' +
              (editingRuleId ? '<button type="button" class="adm-btn adm-btn-ghost" data-rule-cancel>' +
                esc(L('Cancel edit', 'সম্পাদনা বাতিল')) + '</button>' : '') + '</div>';
          }
          html += '</div>';
          /* --- per-affiliate rate --- */
          html += '<div class="adm-panel"><h2>' + esc(L('Per-affiliate rates', 'অ্যাফিলিয়েটভিত্তিক হার')) + '</h2>';
          if (!affiliates || !affiliates.items.length) {
            html += emptyHtml(L('No affiliates to set rates for yet.', 'হার ঠিক করার মতো এখনো কোনো অ্যাফিলিয়েট নেই।'));
          } else {
            html += table([
              { label: L('Affiliate', 'অ্যাফিলিয়েট') }, { label: L('Code', 'কোড') },
              { label: L('Status', 'স্ট্যাটাস') }, { label: L('Current rate', 'বর্তমান হার'), num: true },
              { label: L('New rate % (0–100)', 'নতুন হার % (০–১০০)') }, { label: L('Actions', 'অ্যাকশন') }
            ], affiliates.items.map(function (a) {
              var id = pick(a, 'id', 'affiliate_id');
              return '<tr><td>' + esc(pick(a, 'name', 'email') || '—') + '</td>' +
                '<td>' + esc(pick(a, 'code', 'affiliate_code') || '—') + '</td>' +
                '<td>' + badge(pick(a, 'status')) + '</td>' +
                '<td class="adm-num">' + esc(pct(pick(a, 'commission_rate'))) + '</td>' +
                '<td><input class="adm-input" type="number" min="0" max="100" step="0.01" data-rate-for="' + esc(id) +
                '" value="' + esc(pick(a, 'commission_rate') == null ? '' : pick(a, 'commission_rate')) +
                '" aria-label="' + esc(L('New rate percent', 'নতুন হারের শতাংশ')) + '" style="max-width:130px"></td>' +
                '<td><button type="button" class="adm-btn adm-btn-primary" data-rate-save="' + esc(id) + '">' +
                esc(L('Save rate', 'হার সংরক্ষণ করুন')) + '</button></td></tr>';
            }).join(''));
            if (affiliates.total > affiliates.items.length) {
              html += '<p class="adm-muted">' + esc(L('Showing the first ' + affiliates.items.length + ' of ' + affiliates.total + ' affiliates.',
                affiliates.total + ' জন অ্যাফিলিয়েটের মধ্যে প্রথম ' + affiliates.items.length + ' জন দেখানো হচ্ছে।')) + '</p>';
            }
          }
          html += '</div></div>';
          setContent(el, html);
          wire(settings, rules);
        });
      }
      function wire(settings, rules) {
        var saveBtn = el.querySelector('[data-save-settings]');
        if (saveBtn) saveBtn.addEventListener('click', function () {
          var body = {};
          ['attribution_window_days', 'cookie_days', 'return_period_days'].forEach(function (k) {
            var v = el.querySelector('[data-f="' + k + '"]').value.trim();
            if (v !== '') body[k] = Number(v);
          });
          var model = el.querySelector('[data-f="attribution_model"]').value.trim();
          if (model) body.attribution_model = model;
          var bad = Object.keys(body).some(function (k) { return typeof body[k] === 'number' && (!isFinite(body[k]) || body[k] < 0); });
          if (bad || !Object.keys(body).length) {
            if (A.toast) A.toast(L('Enter valid non-negative values first.', 'আগে বৈধ অঋণাত্মক মান দিন।'), 'error');
            return;
          }
          var ask = A.confirmDialog ? A.confirmDialog({
            title: L('Save affiliate settings?', 'অ্যাফিলিয়েট সেটিংস সংরক্ষণ করবেন?'),
            body: L('New commissions will be calculated with these settings. Existing records do not change.',
              'নতুন কমিশন এই সেটিংস দিয়ে হিসাব হবে। আগের রেকর্ড বদলাবে না।'),
            confirmLabel: L('Save settings', 'সেটিংস সংরক্ষণ করুন')
          }) : Promise.resolve(true);
          ask.then(function (ok) {
            if (!ok) return;
            mutate(saveBtn, function () {
              return A.api('/api/v1/admin/affiliate-settings', { method: 'PUT', body: body });
            }, L('Affiliate settings saved.', 'অ্যাফিলিয়েট সেটিংস সংরক্ষিত হয়েছে।'), load);
          });
        });
        var ruleSave = el.querySelector('[data-rule-save]');
        if (ruleSave) ruleSave.addEventListener('click', function () {
          var scope = el.querySelector('[data-r="scope"]').value.trim();
          var scopeId = el.querySelector('[data-r="scope_id"]').value.trim();
          var rateRaw = el.querySelector('[data-r="rate_percent"]').value.trim();
          var rate = rateRaw === '' ? NaN : Number(rateRaw);
          var status = el.querySelector('[data-r="status"]').value.trim() || 'active';
          if (!scope || !isFinite(rate) || rate < 0 || rate > 100) {
            if (A.toast) A.toast(L('Scope and a rate between 0 and 100 are required.', 'স্কোপ ও ০ থেকে ১০০-এর মধ্যে হার আবশ্যক।'), 'error');
            return;
          }
          var body = { scope: scope, scope_id: scopeId || null, rate_percent: rate, status: status };
          mutate(ruleSave, function () {
            return editingRuleId
              ? A.api('/api/v1/admin/affiliate-commission-rules/' + encodeURIComponent(editingRuleId), { method: 'PUT', body: body })
              : A.api('/api/v1/admin/affiliate-commission-rules', { method: 'POST', body: body });
          }, editingRuleId ? L('Rule saved.', 'নিয়ম সংরক্ষিত হয়েছে।') : L('Rule added.', 'নিয়ম যোগ হয়েছে।'),
          function () { editingRuleId = null; editingRule = null; load(); });
        });
        var ruleCancel = el.querySelector('[data-rule-cancel]');
        if (ruleCancel) ruleCancel.addEventListener('click', function () { editingRuleId = null; editingRule = null; load(); });
        el.querySelectorAll('[data-rule-edit]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            var rule = rules.filter(function (r) { return String(r.id) === btn.getAttribute('data-rule-edit'); })[0];
            if (!rule) return;
            editingRuleId = rule.id;
            editingRule = rule;
            load();
          });
        });
        el.querySelectorAll('[data-rule-delete]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            var id = btn.getAttribute('data-rule-delete');
            var ask = A.confirmDialog ? A.confirmDialog({
              title: L('Delete this commission rule?', 'এই কমিশন নিয়ম মুছে ফেলবেন?'),
              body: L('New commissions will no longer use this rule. Existing records do not change.',
                'নতুন কমিশনে এই নিয়ম আর ব্যবহার হবে না। আগের রেকর্ড বদলাবে না।'),
              confirmLabel: L('Delete', 'মুছুন'), danger: true
            }) : Promise.resolve(true);
            ask.then(function (ok) {
              if (!ok) return;
              mutate(btn, function () {
                return A.api('/api/v1/admin/affiliate-commission-rules/' + encodeURIComponent(id), { method: 'DELETE' });
              }, L('Rule deleted.', 'নিয়ম মুছে ফেলা হয়েছে।'), load);
            });
          });
        });
        el.querySelectorAll('[data-rate-save]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            var id = btn.getAttribute('data-rate-save');
            var input = el.querySelector('[data-rate-for="' + id + '"]');
            var rate = Number(input && input.value);
            if (!input || input.value.trim() === '' || !isFinite(rate) || rate < 0 || rate > 100) {
              if (A.toast) A.toast(L('Enter a rate between 0 and 100.', '০ থেকে ১০০-এর মধ্যে হার দিন।'), 'error');
              return;
            }
            mutate(btn, function () {
              return A.api('/api/v1/admin/affiliates/' + encodeURIComponent(id), {
                method: 'PATCH', body: { commission_rate: rate }
              });
            }, L('Affiliate rate saved — applies to new commissions.', 'অ্যাফিলিয়েটের হার সংরক্ষিত — নতুন কমিশনে প্রযোজ্য।'), load);
          });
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
          var rate = pick(lk, 'conversion_rate') != null ? pctFraction(pick(lk, 'conversion_rate'))
            : (clicks && conv !== null ? (Math.round((conv / clicks) * 10000) / 100) + '%' : '—');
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
          return '<tr><td>' + esc(pick(c, 'affiliate_name', 'affiliate', 'affiliate_email') || '—') +
            (c.is_self_purchase
              ? ' <span class="adm-badge" title="' + esc(L('Bought through own link. Allowed; shown for reporting only.', 'নিজের লিংকে কেনা। অনুমোদিত; শুধু রিপোর্টের জন্য দেখানো।')) + '">' +
                esc(L('Self-purchase', 'নিজের কেনা')) + '</span>'
              : '') + '</td>' +
            '<td>' + esc(pick(c, 'order_id', 'order_ref', 'source', 'product_name') || '—') + '</td>' +
            '<td class="adm-num">' + money(pick(c, 'amount_taka', 'amount', 'commission', 'commission_amount')) + '</td>' +
            '<td>' + badge(status) + '</td>' +
            '<td>' + dt(pick(c, 'created_at')) + '</td>' +
            '<td><div class="adm-actions">' + actions + '</div></td></tr>';
        }).join('');
        setContent(el, '<div class="adm-page">' + head +
          banner('info', 'No payment rail connected — approving a commission records its status only, no money moves.',
            'কোনো পেমেন্ট রেল সংযুক্ত নেই — কমিশন অনুমোদন শুধু স্ট্যাটাস রেকর্ড করে, কোনো টাকা নড়ে না।') +
          '<div class="adm-panel"><div class="adm-filterbar">' +
          '<select class="adm-select" data-status aria-label="' + esc(L('Status filter', 'স্ট্যাটাস ফিল্টার')) + '">' +
          statusOptions(state.status, ['pending', 'approved', 'rejected']) + '</select></div>' +
          (data.items.length ? table([
            { label: L('Affiliate', 'অ্যাফিলিয়েট') }, { label: L('Order / source', 'অর্ডার / উৎস') },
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
            var ask = A.confirmDialog
              ? A.confirmDialog({
                  title: approve ? L('Approve this commission?', 'এই কমিশন অনুমোদন করবেন?') : L('Reject this commission?', 'এই কমিশন প্রত্যাখ্যান করবেন?'),
                  body: approve
                    ? L('This records the commission as approved. No money moves until a payout rail exists.', 'এটি কমিশনকে অনুমোদিত হিসেবে রেকর্ড করবে। পেআউট রেল না আসা পর্যন্ত কোনো টাকা নড়বে না।')
                    : L('This records the commission as rejected. No money moves.', 'এটি কমিশনকে প্রত্যাখ্যাত হিসেবে রেকর্ড করবে। কোনো টাকা নড়বে না।'),
                  confirmLabel: approve ? L('Approve', 'অনুমোদন') : L('Reject', 'প্রত্যাখ্যান'),
                  danger: !approve
                }).then(function (ok) { return ok ? '' : null; })
              : Promise.resolve('');
            ask.then(function (reason) {
              if (reason === null) return;
              /* Duplicate-action guard: disable both buttons in the row. */
              var row = btn.closest('tr');
              if (row) row.querySelectorAll('button').forEach(function (b) { b.disabled = true; });
              mutate(btn, function () {
                return A.api('/api/v1/admin/affiliate-commissions/' + encodeURIComponent(id) + '/' + (approve ? 'approve' : 'reject'), {
                  method: 'POST'
                });
              }, approve
                ? L('Commission approved — record updated, no money moved.', 'কমিশন অনুমোদিত — রেকর্ড আপডেট হয়েছে, কোনো টাকা নড়েনি।')
                : L('Commission rejected — record updated.', 'কমিশন প্রত্যাখ্যাত — রেকর্ড আপডেট হয়েছে।'), load);
            });
          });
        });
      }
      load();
    }


    /* ================= affiliate/kyc-review (additive) ================= */
    function viewKycReview(arg) {
      var el = mount(arg); if (!el) return;
      var state = { status: 'pending' };
      var head = header(L('Affiliate KYC Review', 'অ্যাফিলিয়েট KYC রিভিউ'),
        L('Review identity details affiliates submitted for payout. NID and account numbers stay masked here.',
          'পেআউটের জন্য অ্যাফিলিয়েটদের জমা দেওয়া পরিচয় তথ্য রিভিউ করুন। NID ও অ্যাকাউন্ট নম্বর এখানে গোপন (masked) থাকে।'));
      function load() {
        loading(el, head);
        A.api('/api/v1/admin/affiliate-kyc')
          .then(function (res) { render(list(res).items); })
          .catch(function (err) { errorView(el, head, err, load); });
      }
      function render(items) {
        var shown = items.filter(function (k) { return !state.status || String(k.status || '') === state.status; });
        var rows = shown.map(function (k) {
          var id = pick(k, 'affiliate_id', 'id');
          var status = String(pick(k, 'status') || '');
          var actions = status === 'pending'
            ? '<button type="button" class="adm-btn adm-btn-primary" data-kyc-act="approved" data-id="' + esc(id) + '">' + esc(L('Approve', 'অনুমোদন')) + '</button>' +
              '<button type="button" class="adm-btn adm-btn-danger" data-kyc-act="rejected" data-id="' + esc(id) + '">' + esc(L('Reject', 'প্রত্যাখ্যান')) + '</button>'
            : '';
          return '<tr><td>' + esc(pick(k, 'full_name') || '—') + '<div class="adm-muted">' + esc(pick(k, 'phone') || '') + '</div></td>' +
            '<td>' + esc(pick(k, 'nid_masked') || '—') + '</td>' +
            '<td>' + esc(pick(k, 'payment_kind') || '—') + '<div class="adm-muted">' + esc(pick(k, 'payment_account_masked') || '') + '</div></td>' +
            '<td>' + badge(status) + (pick(k, 'review_note') ? '<div class="adm-muted">' + esc(pick(k, 'review_note')) + '</div>' : '') + '</td>' +
            '<td>' + dt(pick(k, 'submitted_at')) + '</td>' +
            '<td><div class="adm-actions">' + actions + '</div></td></tr>';
        }).join('');
        setContent(el, '<div class="adm-page">' + head +
          banner('info', 'Approving KYC only marks identity as reviewed. It does not send any payment.',
            'KYC অনুমোদন শুধু পরিচয় যাচাই হয়েছে বলে চিহ্নিত করে। কোনো টাকা পাঠানো হয় না।') +
          '<div class="adm-panel"><div class="adm-filterbar">' +
          '<select class="adm-select" data-kyc-status aria-label="' + esc(L('Status filter', 'স্ট্যাটাস ফিল্টার')) + '">' +
          statusOptions(state.status, ['pending', 'approved', 'rejected']) + '</select></div>' +
          (shown.length ? table([
            { label: L('Affiliate', 'অ্যাফিলিয়েট') }, { label: L('NID (masked)', 'NID (গোপন)') },
            { label: L('Payout account (masked)', 'পেআউট অ্যাকাউন্ট (গোপন)') },
            { label: L('Status', 'স্ট্যাটাস') }, { label: L('Submitted', 'জমা হয়েছে') },
            { label: L('Actions', 'অ্যাকশন') }
          ], rows) : emptyHtml(state.status === 'pending'
            ? L('No KYC waiting for review. New submissions will appear here.', 'রিভিউয়ের অপেক্ষায় কোনো KYC নেই। নতুন জমা এখানে আসবে।')
            : L('No KYC with this status.', 'এই স্ট্যাটাসের কোনো KYC নেই।'))) +
          '</div></div>');
        el.querySelector('[data-kyc-status]').addEventListener('change', function (e) { state.status = e.target.value; render(items); });
        el.querySelectorAll('[data-kyc-act]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            var id = btn.getAttribute('data-id');
            var next = btn.getAttribute('data-kyc-act');
            var approve = next === 'approved';
            var ask = reasonDialog({
              title: approve ? L('Approve this KYC?', 'এই KYC অনুমোদন করবেন?') : L('Reject this KYC?', 'এই KYC প্রত্যাখ্যান করবেন?'),
              body: approve
                ? L('Optional note for the affiliate.', 'অ্যাফিলিয়েটের জন্য ঐচ্ছিক নোট।')
                : L('A note is required so the affiliate knows what to fix.', 'অ্যাফিলিয়েট যাতে বুঝতে পারে কি ঠিক করতে হবে, নোট দেওয়া বাধ্যতামূলক।'),
              confirmLabel: approve ? L('Approve', 'অনুমোদন') : L('Reject', 'প্রত্যাখ্যান'),
              danger: !approve, requireReason: !approve
            });
            ask.then(function (note) {
              if (note === null) return;
              var row = btn.closest('tr');
              if (row) row.querySelectorAll('button').forEach(function (b) { b.disabled = true; });
              mutate(btn, function () {
                return A.api('/api/v1/admin/affiliate-kyc/' + encodeURIComponent(id), {
                  method: 'PATCH', body: { status: next, review_note: note || undefined }
                });
              }, approve ? L('KYC approved.', 'KYC অনুমোদিত হয়েছে।') : L('KYC rejected with note.', 'নোটসহ KYC প্রত্যাখ্যাত হয়েছে।'), load);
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
      var range = { preset: 'all', from: '', to: '' };
      function isoDaysAgo(n) {
        var d = new Date(); d.setDate(d.getDate() - n);
        return d.toISOString().slice(0, 10);
      }
      function applyPreset(p) {
        range.preset = p;
        if (p === 'today') { range.from = isoDaysAgo(0); range.to = isoDaysAgo(0); }
        else if (p === 'week') { range.from = isoDaysAgo(6); range.to = isoDaysAgo(0); }
        else if (p === 'month') { range.from = isoDaysAgo(29); range.to = isoDaysAgo(0); }
        else { range.from = ''; range.to = ''; }
      }
      function load() {
        loading(el, head);
        A.api('/api/v1/admin/affiliates' + qs({ page: 1, per_page: 100, from: range.from, to: range.to }))
          .then(function (res) { render(list(res)); })
          .catch(function (err) { errorView(el, head, err, load); });
      }
      function render(data) {
        var clicks = 0, orders = 0, comms = 0, hasClicks = false, hasOrders = false, hasComms = false;
        data.items.forEach(function (a) {
          var c = num0(pick(a, 'clicks', 'click_count', 'total_clicks'));
          var o = num0(pick(a, 'orders', 'order_count', 'conversions', 'total_orders'));
          var m = num0(pick(a, 'commissions_taka', 'commissions', 'total_commission', 'commission_total', 'total_commissions'));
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
            '<td class="adm-num">' + esc(c && o !== null ? (Math.round((o / c) * 10000) / 100) + '%' : '—') + '</td>' +
            '<td class="adm-num">' + money(pick(a, 'commissions_taka', 'commissions', 'total_commission', 'commission_total', 'total_commissions')) + '</td></tr>';
        }).join('');
        setContent(el, '<div class="adm-page">' + head +
          '<div class="adm-grid">' +
          kpi(L('Total affiliates', 'মোট অ্যাফিলিয়েট'), cnt(data.total)) +
          kpi(L('Clicks', 'ক্লিক'), hasClicks ? cnt(clicks) : '—', sampled ? L('loaded records only', 'শুধু লোড করা রেকর্ড') : '') +
          kpi(L('Orders', 'অর্ডার'), hasOrders ? cnt(orders) : '—', sampled ? L('loaded records only', 'শুধু লোড করা রেকর্ড') : '') +
          kpi(L('Commissions', 'কমিশন'), hasComms ? money(comms) : '—', sampled ? L('loaded records only', 'শুধু লোড করা রেকর্ড') : '') +
          '</div>' +
          '<div class="adm-panel"><div class="adm-filterbar">' +
          '<select class="adm-select" data-range aria-label="' + esc(L('Date range', 'তারিখের পরিসর')) + '">' +
          [['all', L('All time', 'সব সময়')], ['today', L('Today', 'আজ')],
           ['week', L('Last 7 days', 'গত ৭ দিন')], ['month', L('Last 30 days', 'গত ৩০ দিন')],
           ['custom', L('Custom dates', 'নিজের তারিখ')]].map(function (o) {
            return '<option value="' + o[0] + '"' + (range.preset === o[0] ? ' selected' : '') + '>' + esc(o[1]) + '</option>';
          }).join('') + '</select>' +
          '<input class="adm-input" type="date" data-from value="' + esc(range.from) + '" aria-label="' + esc(L('From date', 'শুরুর তারিখ')) + '">' +
          '<input class="adm-input" type="date" data-to value="' + esc(range.to) + '" aria-label="' + esc(L('To date', 'শেষের তারিখ')) + '">' +
          '<button type="button" class="adm-btn adm-btn-primary" data-apply-range>' + esc(L('Apply', 'প্রয়োগ করুন')) + '</button>' +
          '</div><div class="adm-actions">' +
          '<button type="button" class="adm-btn adm-btn-ghost" data-csv>' + esc(L('Export CSV (loaded records only)', 'CSV এক্সপোর্ট (শুধু লোড করা রেকর্ড)')) + '</button></div>' +
          (data.items.length ? table([
            { label: L('Affiliate', 'অ্যাফিলিয়েট') }, { label: L('Code', 'কোড') }, { label: L('Status', 'স্ট্যাটাস') },
            { label: L('Clicks', 'ক্লিক'), num: true }, { label: L('Orders', 'অর্ডার'), num: true },
            { label: L('Conv. rate', 'কনভার্সন হার'), num: true }, { label: L('Commissions', 'কমিশন'), num: true }
          ], rows) : emptyHtml(L('No affiliates yet.', 'এখনো কোনো অ্যাফিলিয়েট নেই।'))) +
          '<p class="adm-muted">' + esc(range.from || range.to
            ? L('Clicks, orders and commissions counted from ' + (range.from || '…') + ' to ' + (range.to || '…') + ' for the loaded records.',
                'লোড করা রেকর্ডের ক্লিক, অর্ডার ও কমিশন ' + (range.from || '…') + ' থেকে ' + (range.to || '…') + ' পর্যন্ত হিসাব করা।')
            : L('All-time totals for the loaded records. Pick a date range above to narrow them.',
                'লোড করা রেকর্ডের সব সময়ের মোট। উপরে তারিখের পরিসর বাছলে হিসাব ছোট হবে।')) + '</p>' +
          '</div></div>');
        var rangeSel = el.querySelector('[data-range]');
        if (rangeSel) rangeSel.addEventListener('change', function () {
          if (rangeSel.value !== 'custom') { applyPreset(rangeSel.value); load(); }
          else range.preset = 'custom';
        });
        var applyBtn = el.querySelector('[data-apply-range]');
        if (applyBtn) applyBtn.addEventListener('click', function () {
          range.preset = 'custom';
          range.from = el.querySelector('[data-from]').value;
          range.to = el.querySelector('[data-to]').value;
          load();
        });
        var csvBtn = el.querySelector('[data-csv]');
        if (csvBtn) csvBtn.addEventListener('click', function () {
          var out = [['affiliate', 'code', 'status', 'clicks', 'orders', 'commissions']];
          sorted.forEach(function (a) {
            out.push([pick(a, 'name', 'email') || '', pick(a, 'code', 'affiliate_code') || '', pick(a, 'status') || '',
              pick(a, 'clicks', 'click_count', 'total_clicks') || 0,
              pick(a, 'orders', 'order_count', 'conversions', 'total_orders') || 0,
              pick(a, 'commissions_taka', 'commissions', 'total_commission', 'commission_total', 'total_commissions') || 0]);
          });
          csvDownload('affiliate-report-loaded.csv', out);
        });
      }
      load();
    }


    /* ================= affiliate/ranking (CEO 2026-12-13) =================
       Rank by sales amount with clicks, orders, earnings and
       conversion per affiliate. Display only: champion bonus is
       not decided and nothing is paid from this screen. */
    function viewRanking(arg) {
      var el = mount(arg); if (!el) return;
      var head = header(L('Affiliate Ranking & Report', 'অ্যাফিলিয়েট র‍্যাংক ও রিপোর্ট'),
        L('Ranked by sales amount. Who sold how much, with clicks, orders and earnings.',
          'বিক্রির পরিমাণ অনুযায়ী সাজানো। কে কত বিক্রি করেছে, ক্লিক, অর্ডার ও আয়সহ।'));
      function load() {
        loading(el, head);
        A.api('/api/v1/admin/affiliate-ranking')
          .then(render)
          .catch(function (err) { errorView(el, head, err, load); });
      }
      function render(res) {
        var items = (res && res.items) || [];
        var totals = (res && res.totals) || {};
        var rows = items.map(function (a) {
          return '<tr><td class="adm-num">' + esc(a.rank) + '</td>' +
            '<td>' + esc(a.name || a.email || '—') +
            '<div class="adm-muted">' + esc(a.code || '') + '</div></td>' +
            '<td>' + badge(a.status) + '</td>' +
            '<td class="adm-num">' + cnt(a.clicks) + '</td>' +
            '<td class="adm-num">' + cnt(a.orders) + '</td>' +
            '<td class="adm-num">' + esc((a.conversion_percent || 0) + '%') + '</td>' +
            '<td class="adm-num">' + money(a.sales_taka) + '</td>' +
            '<td class="adm-num">' + money(a.earnings_taka) + '</td></tr>';
        }).join('');
        setContent(el, '<div class="adm-page">' + head +
          banner('info',
            'Ranking is display only. Champion bonus is not decided yet and nothing is paid from this screen.',
            'র‍্যাংক শুধু দেখানোর জন্য। চ্যাম্পিয়ন বোনাস এখনো ঠিক হয়নি, এই স্ক্রিন থেকে কোনো টাকা দেওয়া হয় না।') +
          '<div class="adm-grid">' +
          kpi(L('Total affiliates', 'মোট অ্যাফিলিয়েট'), cnt(totals.affiliates)) +
          kpi(L('Clicks', 'ক্লিক'), cnt(totals.clicks)) +
          kpi(L('Orders', 'অর্ডার'), cnt(totals.orders)) +
          kpi(L('Sales', 'বিক্রি'), money(totals.sales_taka)) +
          kpi(L('Earnings', 'আয়'), money(totals.earnings_taka)) +
          '</div>' +
          '<div class="adm-panel"><div class="adm-actions">' +
          '<button type="button" class="adm-btn adm-btn-ghost" data-csv>' +
          esc(L('Export CSV', 'CSV এক্সপোর্ট')) + '</button></div>' +
          (items.length ? table([
            { label: L('Rank', 'র‍্যাংক'), num: true },
            { label: L('Affiliate', 'অ্যাফিলিয়েট') },
            { label: L('Status', 'স্ট্যাটাস') },
            { label: L('Clicks', 'ক্লিক'), num: true },
            { label: L('Orders', 'অর্ডার'), num: true },
            { label: L('Conv. rate', 'কনভার্সন হার'), num: true },
            { label: L('Sales', 'বিক্রি'), num: true },
            { label: L('Earnings', 'আয়'), num: true }
          ], rows) : emptyHtml(L('No affiliates yet.', 'এখনো কোনো অ্যাফিলিয়েট নেই।'))) +
          '</div></div>');
        var csvBtn = el.querySelector('[data-csv]');
        if (csvBtn) csvBtn.addEventListener('click', function () {
          var out = [['rank', 'affiliate', 'email', 'code', 'status', 'clicks', 'orders', 'conversion_percent', 'sales_taka', 'earnings_taka']];
          items.forEach(function (a) {
            out.push([a.rank, a.name || '', a.email || '', a.code || '', a.status || '',
              a.clicks || 0, a.orders || 0, a.conversion_percent || 0,
              a.sales_taka || 0, a.earnings_taka || 0]);
          });
          csvDownload('affiliate-ranking-report.csv', out);
        });
      }
      load();
    }

    /* ================= affiliate/demo-connections (CEO 2026-12-13) =================
       Decision items stay demo; external company connections are
       demo options only. Nothing is connected, no fake success,
       secret keys are never entered here. */
    function viewDemoConnections(arg) {
      var el = mount(arg); if (!el) return;
      var head = header(L('Affiliate Demo Settings & Connections', 'অ্যাফিলিয়েট ডেমো সেটিংস ও সংযোগ'),
        L('Demo values and demo connection options. Add real decisions and company keys later to go live.',
          'ডেমো মান ও ডেমো সংযোগের অপশন। পরে আসল সিদ্ধান্ত ও কোম্পানির key যোগ করলে চালু হবে।'));
      function load() {
        loading(el, head);
        Promise.all([
          A.api('/api/v1/admin/affiliate-settings'),
          A.api('/api/v1/admin/affiliate-demo-connections')
        ]).then(function (r) { render(r[0] || {}, r[1] || {}); })
          .catch(function (err) { errorView(el, head, err, load); });
      }
      function render(settings, conn) {
        var items = conn.items || [];
        var cards = items.map(function (c) {
          var key = esc(c.provider_key);
          return '<div class="adm-panel" data-conn="' + key + '"><div class="adm-panel-body">' +
            '<h3>' + esc(L(c.display_name_en, c.display_name_bn)) + '</h3>' +
            '<p>' + badge(L('Demo - not connected', 'ডেমো - সংযুক্ত নয়')) + '</p>' +
            '<label>' + esc(L('Merchant / account ID (demo)', 'মার্চেন্ট / অ্যাকাউন্ট ID (ডেমো)')) +
            '<input class="adm-input" data-field="merchant_id" value="' + esc(c.merchant_id || '') + '"></label>' +
            '<label>' + esc(L('Sender ID (demo, SMS)', 'সেন্ডার ID (ডেমো, SMS)')) +
            '<input class="adm-input" data-field="sender_id" value="' + esc(c.sender_id || '') + '"></label>' +
            '<label>' + esc(L('Note', 'নোট')) +
            '<input class="adm-input" data-field="note" value="' + esc(c.note || '') + '"></label>' +
            '<p class="adm-muted">' + esc(L(
              'Do not paste secret API keys here. Real keys are added later through a secure process.',
              'এখানে গোপন API key বসাবেন না। আসল key পরে নিরাপদ প্রক্রিয়ায় যোগ করা হবে।')) + '</p>' +
            '<div class="adm-actions"><button type="button" class="adm-btn adm-btn-primary" data-save-conn="' + key + '">' +
            esc(L('Save demo config', 'ডেমো তথ্য সংরক্ষণ')) + '</button></div></div></div>';
        }).join('');
        setContent(el, '<div class="adm-page">' + head +
          banner('info',
            'Demo only. Commission, minimum withdrawal and payout method are not decided yet. Nothing here connects a company or moves money.',
            'শুধু ডেমো। কমিশন, সর্বনিম্ন উত্তোলন ও পেআউটের মাধ্যম এখনো ঠিক হয়নি। এখান থেকে কোনো কোম্পানি সংযুক্ত হয় না, টাকাও যায় না।') +
          '<div class="adm-panel"><div class="adm-panel-body"><h3>' +
          esc(L('Demo decision settings', 'ডেমো সিদ্ধান্তের সেটিংস')) + '</h3>' +
          '<label>' + esc(L('Demo minimum withdrawal (taka)', 'ডেমো সর্বনিম্ন উত্তোলন (টাকা)')) +
          '<input class="adm-input" type="number" min="1" data-demo-min value="' +
          esc(settings.demo_min_withdrawal_taka != null ? settings.demo_min_withdrawal_taka : 500) + '"></label>' +
          '<label>' + esc(L('Demo payout method', 'ডেমো পেআউটের মাধ্যম')) +
          '<select class="adm-input" data-demo-method>' +
          ['bkash', 'nagad', 'bank'].map(function (m) {
            return '<option value="' + m + '"' +
              (settings.demo_payout_method === m ? ' selected' : '') + '>' +
              esc(m === 'bank' ? L('Bank transfer (Demo)', 'ব্যাংক ট্রান্সফার (ডেমো)')
                : m + ' (Demo)') + '</option>';
          }).join('') + '</select></label>' +
          '<p class="adm-muted">' + esc(L(
            'Real minimum withdrawal: ' + (settings.min_withdrawal_taka != null
              ? settings.min_withdrawal_taka + ' taka' : 'not decided yet') + '.',
            'আসল সর্বনিম্ন উত্তোলন: ' + (settings.min_withdrawal_taka != null
              ? settings.min_withdrawal_taka + ' টাকা' : 'এখনো ঠিক হয়নি') + '।')) + '</p>' +
          '<div class="adm-actions"><button type="button" class="adm-btn adm-btn-primary" data-save-demo>' +
          esc(L('Save demo settings', 'ডেমো সেটিংস সংরক্ষণ')) + '</button></div></div></div>' +
          cards + '</div>');
        var saveDemo = el.querySelector('[data-save-demo]');
        if (saveDemo) saveDemo.addEventListener('click', function () {
          var minRaw = el.querySelector('[data-demo-min]').value.trim();
          var min = minRaw === '' ? NaN : Number(minRaw);
          if (!isFinite(min) || min < 0) { if (A.toast) A.toast(L('Demo minimum must be 0 or more.', 'ডেমো সর্বনিম্ন ০ বা বেশি হতে হবে।'), 'error'); return; }
          var method = el.querySelector('[data-demo-method]').value;
          mutate(saveDemo, function () {
            return A.api('/api/v1/admin/affiliate-settings', {
              method: 'PUT',
              body: { demo_min_withdrawal_taka: min, demo_payout_method: method }
            });
          }, L('Demo settings saved. Real decisions are still pending.',
                'ডেমো সেটিংস সংরক্ষিত। আসল সিদ্ধান্ত এখনো বাকি।'), load);
        });
        el.querySelectorAll('[data-save-conn]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            var provider = btn.getAttribute('data-save-conn');
            var panel = el.querySelector('[data-conn="' + provider + '"]');
            var body = {};
            panel.querySelectorAll('[data-field]').forEach(function (input) {
              body[input.getAttribute('data-field')] = input.value.trim();
            });
            mutate(btn, function () {
              return A.api('/api/v1/admin/affiliate-demo-connections/' +
                encodeURIComponent(provider), { method: 'PUT', body: body });
            }, L('Demo config saved. Nothing is connected yet.',
                 'ডেমো তথ্য সংরক্ষিত। এখনো কিছুই সংযুক্ত নয়।'), load);
          });
        });
      }
      load();
    }


    /* ================= affiliate/withdrawals (CEO 2026-12-14) =================
       Queue of withdrawal requests. Approving records a status;
       'paid' records a manual payout done outside the system.
       No payout rail is connected, so no money moves from here. */
    function viewWithdrawals(arg) {
      var el = mount(arg); if (!el) return;
      var state = { status: 'pending' };
      var head = header(L('Affiliate Withdrawal Queue', 'অ্যাফিলিয়েট উত্তোলনের তালিকা'),
        L('Withdrawal requests from affiliates, in one place.',
          'অ্যাফিলিয়েটদের উত্তোলনের অনুরোধ এক জায়গায়।'));
      function load() {
        loading(el, head);
        A.api('/api/v1/admin/affiliate-withdrawals')
          .then(function (res) { render((res && (res.withdrawals || res.items)) || []); })
          .catch(function (err) { errorView(el, head, err, load); });
      }
      function render(items) {
        var shown = items.filter(function (w) { return !state.status || String(w.status || '') === state.status; });
        var rows = shown.map(function (w) {
          var status = String(w.status || '');
          var actions = '';
          if (status === 'pending') {
            actions = '<button type="button" class="adm-btn adm-btn-primary" data-w-act="approved" data-id="' + esc(w.id) + '">' + esc(L('Approve', 'অনুমোদন')) + '</button>' +
              '<button type="button" class="adm-btn adm-btn-danger" data-w-act="rejected" data-id="' + esc(w.id) + '">' + esc(L('Reject', 'প্রত্যাখ্যান')) + '</button>';
          }
          if (status === 'pending' || status === 'approved') {
            actions += '<button type="button" class="adm-btn adm-btn-ghost" data-w-act="paid" data-id="' + esc(w.id) + '">' + esc(L('Mark paid (manual)', 'পরিশোধিত চিহ্নিত করুন (ম্যানুয়াল)')) + '</button>';
          }
          return '<tr><td>' + esc(w.affiliate_name || '—') + '</td>' +
            '<td class="adm-num">' + money(w.amount_taka) + '</td>' +
            '<td>' + esc(w.destination_masked || w.method_label || '—') + '</td>' +
            '<td>' + badge(status) + '</td>' +
            '<td>' + dt(w.created_at) + '</td>' +
            '<td>' + dt(w.processed_at) + '</td>' +
            '<td><div class="adm-actions">' + actions + '</div></td></tr>';
        }).join('');
        setContent(el, '<div class="adm-page">' + head +
          banner('info',
            'No payout rail connected. Approve records a status; mark paid only after paying manually outside the system.',
            'কোনো পেআউট রেল সংযুক্ত নেই। অনুমোদন শুধু স্ট্যাটাস রেকর্ড করে; সিস্টেমের বাইরে ম্যানুয়ালি টাকা দেওয়ার পরই পরিশোধিত চিহ্নিত করুন।') +
          '<div class="adm-panel"><div class="adm-filterbar">' +
          '<select class="adm-select" data-w-status aria-label="' + esc(L('Status filter', 'স্ট্যাটাস ফিল্টার')) + '">' +
          statusOptions(state.status, ['pending', 'approved', 'paid', 'rejected']) + '</select></div>' +
          (shown.length ? table([
            { label: L('Affiliate', 'অ্যাফিলিয়েট') }, { label: L('Amount', 'পরিমাণ'), num: true },
            { label: L('Destination (masked)', 'গন্তব্য (গোপন)') }, { label: L('Status', 'স্ট্যাটাস') },
            { label: L('Requested', 'অনুরোধ হয়েছে') }, { label: L('Processed', 'প্রক্রিয়া হয়েছে') },
            { label: L('Actions', 'অ্যাকশন') }
          ], rows) : emptyHtml(state.status === 'pending'
            ? L('No withdrawal requests waiting.', 'অপেক্ষমাণ কোনো উত্তোলনের অনুরোধ নেই।')
            : L('No withdrawals with this status.', 'এই স্ট্যাটাসের কোনো উত্তোলন নেই।'))) +
          '</div></div>');
        el.querySelector('[data-w-status]').addEventListener('change', function (e) { state.status = e.target.value; render(items); });
        el.querySelectorAll('[data-w-act]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            var next = btn.getAttribute('data-w-act');
            var ask = A.confirmDialog ? A.confirmDialog({
              title: L('Set withdrawal to ' + next + '?', 'উত্তোলন ' + next + ' করবেন?'),
              body: next === 'paid'
                ? L('Only mark paid after the money was sent manually outside the system. Approved commissions are allocated to this payout.',
                    'সিস্টেমের বাইরে ম্যানুয়ালি টাকা পাঠানোর পরই পরিশোধিত চিহ্নিত করুন। অনুমোদিত কমিশন এই পেআউটে বরাদ্দ হবে।')
                : L('This records a status only. No money moves.', 'এটি শুধু স্ট্যাটাস রেকর্ড করে। কোনো টাকা নড়ে না।'),
              confirmLabel: L('Confirm', 'নিশ্চিত করুন'), danger: next === 'rejected'
            }) : Promise.resolve(true);
            ask.then(function (ok) {
              if (!ok) return;
              var row = btn.closest('tr');
              if (row) row.querySelectorAll('button').forEach(function (b) { b.disabled = true; });
              mutate(btn, function () {
                return A.api('/api/v1/admin/affiliate-withdrawals/' + encodeURIComponent(btn.getAttribute('data-id')), {
                  method: 'PATCH', body: { status: next }
                });
              }, L('Withdrawal updated.', 'উত্তোলন আপডেট হয়েছে।'), load);
            });
          });
        });
      }
      load();
    }

    /* ================= affiliate/campaigns (CEO 2026-12-14) =================
       Bonus campaigns. Bonus percent stays unset (Demo) until the
       CEO/Mahin decide a real value; nothing is paid from here. */
    function viewCampaigns(arg) {
      var el = mount(arg); if (!el) return;
      var head = header(L('Affiliate Campaigns', 'অ্যাফিলিয়েট ক্যাম্পেইন'),
        L('Bonus campaigns for affiliates. Bonus is not decided yet unless a value is set.',
          'অ্যাফিলিয়েটদের জন্য বোনাস ক্যাম্পেইন। মান বসানো না থাকলে বোনাস এখনো ঠিক হয়নি।'));
      function load() {
        loading(el, head);
        A.api('/api/v1/admin/affiliate-campaigns')
          .then(function (res) { render((res && (res.campaigns || res.items)) || []); })
          .catch(function (err) { errorView(el, head, err, load); });
      }
      function render(items) {
        var rows = items.map(function (c) {
          var next = c.status === 'active' ? 'ended' : 'active';
          return '<tr><td>' + esc(c.name || '—') +
            (c.description ? '<div class="adm-muted">' + esc(c.description) + '</div>' : '') + '</td>' +
            '<td class="adm-num">' + (c.bonus_percent != null ? esc(pct(c.bonus_percent))
              : esc(L('Not decided (Demo)', 'ঠিক হয়নি (ডেমো)'))) + '</td>' +
            '<td>' + badge(c.status) + '</td>' +
            '<td>' + dt(c.starts_at) + '</td><td>' + dt(c.ends_at) + '</td>' +
            '<td><div class="adm-actions">' +
            '<button type="button" class="adm-btn adm-btn-ghost" data-c-status="' + next + '" data-id="' + esc(c.id) + '">' +
            esc(next === 'active' ? L('Activate', 'চালু করুন') : L('End', 'শেষ করুন')) + '</button>' +
            '</div></td></tr>';
        }).join('');
        setContent(el, '<div class="adm-page">' + head +
          banner('info',
            'Campaign bonus is a decision item. Leave bonus empty (Demo) until a real value is decided; no money moves from this screen.',
            'ক্যাম্পেইন বোনাস সিদ্ধান্তের বিষয়। আসল মান ঠিক না হওয়া পর্যন্ত বোনাস খালি (ডেমো) রাখুন; এই স্ক্রিন থেকে কোনো টাকা যায় না।') +
          '<div class="adm-panel">' +
          (items.length ? table([
            { label: L('Campaign', 'ক্যাম্পেইন') }, { label: L('Bonus', 'বোনাস'), num: true },
            { label: L('Status', 'স্ট্যাটাস') }, { label: L('Starts', 'শুরু') },
            { label: L('Ends', 'শেষ') }, { label: L('Actions', 'অ্যাকশন') }
          ], rows) : emptyHtml(L('No campaigns yet. Create the first one below.', 'এখনো কোনো ক্যাম্পেইন নেই। নিচে প্রথমটি তৈরি করুন।'))) +
          '<h3 style="margin:18px 0 10px">' + esc(L('Create campaign', 'ক্যাম্পেইন তৈরি করুন')) + '</h3>' +
          '<div class="adm-form-grid" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:14px">' +
          '<label>' + esc(L('Name', 'নাম')) + ' *<input class="adm-input" data-c="name"></label>' +
          '<label>' + esc(L('Description', 'বিবরণ')) + '<input class="adm-input" data-c="description"></label>' +
          '<label>' + esc(L('Bonus % (empty = Demo)', 'বোনাস % (খালি = ডেমো)')) +
          '<input class="adm-input" type="number" min="0" max="100" step="0.01" data-c="bonus_percent"></label>' +
          '<label>' + esc(L('Starts', 'শুরু')) + '<input class="adm-input" type="date" data-c="starts_at"></label>' +
          '<label>' + esc(L('Ends', 'শেষ')) + '<input class="adm-input" type="date" data-c="ends_at"></label>' +
          '<label>' + esc(L('Status', 'স্ট্যাটাস')) + '<select class="adm-select" data-c="status">' +
          '<option value="draft">draft</option><option value="active">active</option></select></label>' +
          '</div><div class="adm-actions" style="margin-top:14px">' +
          '<button type="button" class="adm-btn adm-btn-primary" data-c-create>' +
          esc(L('Create campaign', 'ক্যাম্পেইন তৈরি করুন')) + '</button></div>' +
          '</div></div>');
        el.querySelectorAll('[data-c-status]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            mutate(btn, function () {
              return A.api('/api/v1/admin/affiliate-campaigns/' + encodeURIComponent(btn.getAttribute('data-id')), {
                method: 'PATCH', body: { status: btn.getAttribute('data-c-status') }
              });
            }, L('Campaign updated.', 'ক্যাম্পেইন আপডেট হয়েছে।'), load);
          });
        });
        var createBtn = el.querySelector('[data-c-create]');
        createBtn.addEventListener('click', function () {
          var get = function (k) { return el.querySelector('[data-c="' + k + '"]').value.trim(); };
          if (!get('name')) {
            if (A.toast) A.toast(L('Campaign name is required.', 'ক্যাম্পেইনের নাম আবশ্যক।'), 'error');
            return;
          }
          var bonusRaw = get('bonus_percent');
          var body = {
            name: get('name'), description: get('description'),
            bonus_percent: bonusRaw === '' ? null : Number(bonusRaw),
            starts_at: get('starts_at') || null, ends_at: get('ends_at') || null,
            status: get('status')
          };
          if (body.bonus_percent !== null && (!isFinite(body.bonus_percent) || body.bonus_percent < 0 || body.bonus_percent > 100)) {
            if (A.toast) A.toast(L('Bonus must be between 0 and 100, or empty.', 'বোনাস ০ থেকে ১০০-এর মধ্যে হতে হবে, অথবা খালি।'), 'error');
            return;
          }
          mutate(createBtn, function () {
            return A.api('/api/v1/admin/affiliate-campaigns', { method: 'POST', body: body });
          }, L('Campaign created.', 'ক্যাম্পেইন তৈরি হয়েছে।'), load);
        });
      }
      load();
    }

    /* ================= affiliate/audit-log (CEO 2026-12-14) =================
       Who approved/rejected/changed what, newest first. Read only. */
    function viewAuditLog(arg) {
      var el = mount(arg); if (!el) return;
      var state = { q: '' };
      var head = header(L('Affiliate Audit Log', 'অ্যাফিলিয়েট অডিট লগ'),
        L('Who did what in Affiliate Management, newest first.',
          'অ্যাফিলিয়েট ব্যবস্থাপনায় কে কি করেছে, নতুন থেকে পুরনো।'));
      function load() {
        loading(el, head);
        A.api('/api/v1/admin/affiliate-audit-logs')
          .then(function (res) { render((res && (res.audit_logs || res.items)) || []); })
          .catch(function (err) { errorView(el, head, err, load); });
      }
      function render(items) {
        var q = state.q.toLowerCase();
        var shown = items.filter(function (r) {
          if (!q) return true;
          return [r.action, r.entity, r.entity_id, r.affiliate_id, r.actor_user_id, r.detail]
            .some(function (v) { return v && String(v).toLowerCase().indexOf(q) !== -1; });
        });
        var rows = shown.slice(0, 200).map(function (r) {
          return '<tr><td>' + dt(r.created_at) + '</td>' +
            '<td>' + esc(r.action || '—') + '</td>' +
            '<td>' + esc(r.entity || '—') +
            (r.entity_id ? '<div class="adm-muted">' + esc(r.entity_id) + '</div>' : '') + '</td>' +
            '<td>' + esc(r.affiliate_id || '—') + '</td>' +
            '<td>' + esc(r.actor_user_id || '—') + '</td>' +
            '<td>' + esc(r.detail ? String(r.detail).slice(0, 120) : '—') + '</td></tr>';
        }).join('');
        setContent(el, '<div class="adm-page">' + head +
          '<div class="adm-panel"><div class="adm-filterbar">' +
          '<input class="adm-input" type="search" data-q placeholder="' +
          esc(L('Search action, entity or ID', 'অ্যাকশন, এনটিটি বা ID খুঁজুন')) +
          '" value="' + esc(state.q) + '" aria-label="' + esc(L('Search audit log', 'অডিট লগ খুঁজুন')) + '">' +
          '</div>' +
          (shown.length ? table([
            { label: L('When', 'কখন') }, { label: L('Action', 'অ্যাকশন') },
            { label: L('Entity', 'এনটিটি') }, { label: L('Affiliate ID', 'অ্যাফিলিয়েট ID') },
            { label: L('Actor ID', 'কর্তার ID') }, { label: L('Detail', 'বিবরণ') }
          ], rows) : emptyHtml(L('No audit entries match.', 'কোনো অডিট এন্ট্রি মেলেনি।'))) +
          (shown.length > 200 ? '<p class="adm-muted">' +
            esc(L('Showing newest 200 of ' + shown.length + '.', shown.length + 'টির মধ্যে নতুন ২০০টি দেখানো হচ্ছে।')) + '</p>' : '') +
          '</div></div>');
        var qInput = el.querySelector('[data-q]');
        var onSearch = A.debounce ? A.debounce(function () { state.q = qInput.value.trim(); render(items); }, 300)
          : function () { state.q = qInput.value.trim(); render(items); };
        qInput.addEventListener('input', onSearch);
      }
      load();
    }

    /* ===== affiliate/overview, wallets, fraud (CEO 2026-12-14) ===== */
    function viewOverview(arg) {
      var el = mount(arg); if (!el) return;
      var head = header(L('Affiliate Overview', 'অ্যাফিলিয়েট ওভারভিউ'),
        L('Whole affiliate programme at a glance, from real records.',
          'আসল রেকর্ড থেকে পুরো অ্যাফিলিয়েট প্রোগ্রামের এক নজর।'));
      function load() {
        loading(el, head);
        A.api('/api/v1/admin/affiliate-overview')
          .then(function (d) { render(d || {}); })
          .catch(function (err) { errorView(el, head, err, load); });
      }
      function render(d) {
        var bs = d.by_status || {};
        var cards = [
          [L('Total affiliates', 'মোট অ্যাফিলিয়েট'), cnt(d.total_affiliates)],
          [L('Approved', 'অনুমোদিত'), cnt(bs.approved || 0)],
          [L('Pending', 'অপেক্ষমাণ'), cnt(bs.pending || 0)],
          [L('Suspended', 'স্থগিত'), cnt(bs.suspended || 0)],
          [L('KYC pending', 'KYC অপেক্ষমাণ'), cnt(d.kyc_pending)],
          [L('New (7 days)', 'নতুন (৭ দিন)'), cnt(d.new_last_7_days)],
          [L('Clicks', 'ক্লিক'), cnt(d.total_clicks)],
          [L('Orders', 'অর্ডার'), cnt(d.total_orders)],
          [L('Conversion %', 'কনভার্সন %'), esc(pct(d.conversion_rate))],
          [L('Sales', 'বিক্রি'), money(d.total_sales_taka)],
          [L('Pending commission', 'অপেক্ষমাণ কমিশন'), money(d.pending_commission_taka)],
          [L('Approved commission', 'অনুমোদিত কমিশন'), money(d.approved_commission_taka)],
          [L('Paid commission', 'পরিশোধিত কমিশন'), money(d.paid_commission_taka)],
          [L('Campaign bonus', 'ক্যাম্পেইন বোনাস'), money(d.campaign_bonus_paid_taka)],
          [L('Pending withdrawals', 'অপেক্ষমাণ উত্তোলন'), cnt(d.pending_withdrawals) + ' · ' + money(d.pending_withdrawal_taka)],
          [L('Active campaigns', 'সক্রিয় ক্যাম্পেইন'), cnt(d.active_campaigns)]
        ].map(function (c) { return kpi(c[0], c[1]); }).join('');
        var rows = (d.recent_registrations || []).map(function (r) {
          return '<tr><td>' + esc(r.name || '—') + '<div class="adm-muted">' + esc(r.email || '') + '</div></td>' +
            '<td>' + esc(r.code || '—') + '</td><td>' + badge(r.status) + '</td><td>' + dt(r.created_at) + '</td></tr>';
        }).join('');
        setContent(el, '<div class="adm-page">' + head +
          '<div class="adm-kpi-grid" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px">' + cards + '</div>' +
          '<div class="adm-panel"><h2>' + esc(L('Recent registrations', 'সাম্প্রতিক নিবন্ধন')) + '</h2>' +
          (rows ? table([{ label: L('Name', 'নাম') }, { label: L('Code', 'কোড') },
            { label: L('Status', 'স্ট্যাটাস') }, { label: L('Joined', 'যোগ দিয়েছেন') }], rows)
            : emptyHtml(L('No affiliates yet.', 'এখনো কোনো অ্যাফিলিয়েট নেই।'))) +
          '</div></div>');
      }
      load();
    }

    function viewWallets(arg) {
      var el = mount(arg); if (!el) return;
      var head = header(L('Affiliate Wallets', 'অ্যাফিলিয়েট ওয়ালেট'),
        L('Pending, approved, paid and available balance per affiliate.',
          'প্রতি অ্যাফিলিয়েটের অপেক্ষমাণ, অনুমোদিত, পরিশোধিত ও উত্তোলনযোগ্য ব্যালেন্স।'));
      function load() {
        loading(el, head);
        A.api('/api/v1/admin/affiliate-wallets')
          .then(function (d) { render(d || {}); })
          .catch(function (err) { errorView(el, head, err, load); });
      }
      function render(d) {
        var rows = (d.wallets || []).map(function (w) {
          return '<tr><td>' + esc(w.name || '—') + '<div class="adm-muted">' + esc(w.email || '') + '</div></td>' +
            '<td>' + badge(w.status) + '</td>' +
            '<td class="adm-num">' + money(w.pending_taka) + '</td>' +
            '<td class="adm-num">' + money(w.approved_taka) + '</td>' +
            '<td class="adm-num">' + money(w.paid_taka) + '</td>' +
            '<td class="adm-num">' + money(w.withdrawn_taka) + '</td>' +
            '<td class="adm-num"><strong>' + money(w.available_taka) + '</strong></td></tr>';
        }).join('');
        setContent(el, '<div class="adm-page">' + head +
          banner('info', d.notice_en || '', d.notice_bn || '') +
          '<div class="adm-panel">' +
          (rows ? table([{ label: L('Affiliate', 'অ্যাফিলিয়েট') }, { label: L('Status', 'স্ট্যাটাস') },
            { label: L('Pending', 'অপেক্ষমাণ'), num: true }, { label: L('Approved', 'অনুমোদিত'), num: true },
            { label: L('Paid', 'পরিশোধিত'), num: true }, { label: L('Withdrawn', 'উত্তোলন'), num: true },
            { label: L('Available', 'উত্তোলনযোগ্য'), num: true }], rows)
            : emptyHtml(L('No wallets yet.', 'এখনো কোনো ওয়ালেট নেই।'))) +
          '</div></div>');
      }
      load();
    }

    function viewFraudSignals(arg) {
      var el = mount(arg); if (!el) return;
      var head = header(L('Affiliate Fraud Signals', 'অ্যাফিলিয়েট ঝুঁকির সংকেত'),
        L('Duplicate identity, bot clicks and unusual conversion. Signals only, no automatic penalty.',
          'একই পরিচয়, bot ক্লিক ও অস্বাভাবিক কনভার্সন। শুধু সংকেত, নিজে নিজে শাস্তি নয়।'));
      function load() {
        loading(el, head);
        A.api('/api/v1/admin/affiliate-fraud-signals')
          .then(function (d) { render(d || {}); })
          .catch(function (err) { errorView(el, head, err, load); });
      }
      function render(d) {
        var rows = (d.signals || []).map(function (s) {
          var detail = s.kind === 'duplicate_identity'
            ? L('Same phone ', 'একই ফোন ') + cnt(s.same_phone) + ' · ' +
              L('Same NID ', 'একই NID ') + cnt(s.same_nid) + ' · ' +
              L('Same payout ', 'একই পেআউট ') + cnt(s.same_payout) +
              (s.nid_masked ? ' · NID ' + esc(s.nid_masked) : '')
            : L('Clicks ', 'ক্লিক ') + cnt(s.clicks) + ' · ' + L('Orders ', 'অর্ডার ') + cnt(s.orders) +
              ' · ' + esc(pct(s.conversion_rate)) + ' · Bot ' + cnt(s.bot_clicks) +
              ' · ' + L('Self-purchase (allowed) ', 'নিজের কেনা (অনুমোদিত) ') + cnt(s.self_purchases);
          return '<tr><td>' + esc(s.kind || '—') + '</td>' +
            '<td>' + esc(s.name || '—') + '<div class="adm-muted">' + esc(s.email || '') + '</div></td>' +
            '<td>' + detail + '</td></tr>';
        }).join('');
        setContent(el, '<div class="adm-page">' + head +
          banner('info', d.notice_en || '', d.notice_bn || '') +
          '<div class="adm-panel">' +
          (rows ? table([{ label: L('Signal', 'সংকেত') }, { label: L('Affiliate', 'অ্যাফিলিয়েট') },
            { label: L('Detail', 'বিবরণ') }], rows)
            : emptyHtml(L('No fraud signals right now.', 'এখন কোনো ঝুঁকির সংকেত নেই।'))) +
          '</div></div>');
      }
      load();
    }


    function viewSupportTickets(arg) {
      var el = mount(arg); if (!el) return;
      var head = header(L('Affiliate Support Tickets', 'অ্যাফিলিয়েট সাপোর্ট টিকেট'),
        L('Affiliate questions with reply thread. Reply here, affiliate sees it in dashboard.',
          'অ্যাফিলিয়েটের প্রশ্ন ও reply। এখানে reply দিলে dashboard-এ দেখবে।'));
      function load() {
        loading(el, head);
        Promise.all([
          A.api('/api/v1/admin/affiliate-support-tickets'),
          A.api('/api/v1/admin/affiliate-fraud-alerts').catch(function () { return { alerts: [] }; })
        ]).then(function (res) { render(res[0] || {}, res[1] || {}); })
          .catch(function (err) { errorView(el, head, err, load); });
      }
      function render(d, alerts) {
        var alertHtml = (alerts.alerts || []).map(function (a) {
          return banner('error', 'Fraud alert: ' + (a.name || '') + ' — ' + (a.message || ''),
            'ঝুঁকির সতর্কতা: ' + (a.name || '') + ' — ' + (a.message || ''));
        }).join('');
        var rows = (d.tickets || []).map(function (t) {
          var msgs = (t.messages || []).map(function (m) {
            return '<div><b>' + esc(m.sender === 'admin' ? 'Support' : 'Affiliate') +
              ':</b> ' + esc(m.body) + '</div>';
          }).join('');
          return '<div class="adm-panel" style="margin-bottom:12px"><b>' + esc(t.subject) +
            '</b> (' + esc(t.status) + ')' + msgs +
            '<form class="adm-ticket-reply" data-id="' + esc(t.id) + '">' +
            '<input name="body" required placeholder="Reply"> ' +
            '<button type="submit">Reply</button></form></div>';
        }).join('');
        setContent(el, '<div class="adm-page">' + head + alertHtml +
          (rows || emptyHtml(L('No support tickets yet.', 'এখনো কোনো টিকেট নেই।'))) + '</div>');
        el.querySelectorAll('.adm-ticket-reply').forEach(function (f) {
          f.addEventListener('submit', function (e) {
            e.preventDefault();
            A.api('/api/v1/admin/affiliate-support-tickets/' + f.dataset.id + '/reply',
              { method: 'POST', body: { body: f.body.value } }).then(load);
          });
        });
      }
      load();
    }

    A.register('affiliate/overview', viewOverview);
    A.register('affiliate/accounts', viewAccounts);
    A.register('affiliate/commission-settings', viewCommissionSettings);
    A.register('affiliate/tracking', viewTracking);
    A.register('affiliate/commission-approval', viewCommissionApproval);
    A.register('affiliate/reports', viewReports);
    A.register('affiliate/kyc-review', viewKycReview);
    A.register('affiliate/ranking', viewRanking);
    A.register('affiliate/withdrawals', viewWithdrawals);
    A.register('affiliate/campaigns', viewCampaigns);
    A.register('affiliate/audit-log', viewAuditLog);
    A.register('affiliate/wallets', viewWallets);
    A.register('affiliate/fraud-signals', viewFraudSignals);
    A.register('affiliate/support-tickets', viewSupportTickets);
    A.register('affiliate/demo-connections', viewDemoConnections);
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
