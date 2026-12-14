/* Nook Admin — Financial Management views.
   Registers: finance/payments, finance/seller-settlements,
   finance/affiliate-payouts, finance/withdrawals, finance/refunds,
   finance/revenue, finance/transactions.
   HONESTY RULE: Nook has no payment gateway, ledger or settlement rail.
   Every status change here is a record only — no money moves. Gross
   sales (GMV) is never labelled platform revenue; commission revenue is
   shown separately with the rate from the API. Payout destinations are
   rendered exactly as the API returns them, never reconstructed.
   Affiliate/seller payout destinations come from admin-only
   endpoints (full account, needed to pay manually). */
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
    /* Rates are PERCENT values from the API (5 = 5%) — never rescale. */
    function pct(v) {
      var n = num0(v); if (n === null) return '—';
      return (Math.round(n * 100) / 100) + '%';
    }
    function qs(obj) {
      var parts = [];
      Object.keys(obj).forEach(function (k) {
        var v = obj[k];
        if (v !== undefined && v !== null && v !== '') parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(v));
      });
      return parts.length ? '?' + parts.join('&') : '';
    }
    function list(res) {
      if (Array.isArray(res)) return { items: res, total: res.length, page: 1, perPage: res.length || PER_PAGE };
      res = res || {};
      var items = res.items || res.withdrawals || res.ledger || res.data || res.results || [];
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
      setContent(el, '<div class="adm-page">' + (headHtml || '') + railBanner() + (sk || '<div class="adm-skeleton" aria-busy="true"></div>') + '</div>');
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
      setContent(el, '<div class="adm-page">' + (headHtml || '') + railBanner() + body +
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
    /* Required on every finance view. */
    function railBanner() {
      return '<div class="adm-banner adm-banner-warning" role="note">' +
        esc(L('No payment rail connected — status changes are records only, no money moves.',
              'কোনো পেমেন্ট রেল সংযুক্ত নেই — স্ট্যাটাস পরিবর্তন শুধু রেকর্ড, কোনো টাকা নড়ে না।')) + '</div>';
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
    /* Amount + note dialog for recording a settlement in the payout
       ledger. Resolves {amount, note} or null. Record-only. */
    function amountNoteDialog(opts) {
      return new Promise(function (resolve) {
        var wrap = document.createElement('div');
        wrap.className = 'adm-modal-backdrop';
        wrap.innerHTML =
          '<div class="adm-modal" role="dialog" aria-modal="true" aria-label="' + esc(opts.title) + '">' +
          '<h2>' + esc(opts.title) + '</h2>' +
          (opts.body ? '<p class="adm-muted">' + esc(opts.body) + '</p>' : '') +
          '<label>' + esc(L('Amount (৳)', 'পরিমাণ (৳)')) + ' *' +
          '<input class="adm-input" type="number" min="0" step="1" data-amount value="' + esc(opts.amount == null ? '' : opts.amount) + '"></label>' +
          '<label>' + esc(L('Note', 'নোট')) + ' *' +
          '<textarea class="adm-input" data-note rows="3" maxlength="500" placeholder="' +
          esc(L('How was this settled outside Nook? (e.g. bank transfer reference)', 'Nook-এর বাইরে কীভাবে মেটানো হলো? (যেমন ব্যাংক ট্রান্সফার রেফারেন্স)')) + '"></textarea></label>' +
          '<p class="adm-muted" data-err hidden>' + esc(L('A positive amount and a note are required.', 'ধনাত্মক পরিমাণ ও নোট আবশ্যক।')) + '</p>' +
          '<div class="adm-actions">' +
          '<button type="button" class="adm-btn adm-btn-ghost" data-cancel>' + esc(L('Cancel', 'বাতিল')) + '</button>' +
          '<button type="button" class="adm-btn adm-btn-primary" data-ok>' + esc(opts.confirmLabel || L('Record', 'রেকর্ড করুন')) + '</button>' +
          '</div></div>';
        document.body.appendChild(wrap);
        var done = function (val) { wrap.remove(); document.removeEventListener('keydown', onKey); resolve(val); };
        var onKey = function (e) { if (e.key === 'Escape') done(null); };
        document.addEventListener('keydown', onKey);
        wrap.querySelector('[data-cancel]').addEventListener('click', function () { done(null); });
        wrap.addEventListener('click', function (e) { if (e.target === wrap) done(null); });
        wrap.querySelector('[data-ok]').addEventListener('click', function () {
          var amount = Number(wrap.querySelector('[data-amount]').value);
          var note = wrap.querySelector('[data-note]').value.trim();
          if (!isFinite(amount) || amount <= 0 || !note) { wrap.querySelector('[data-err]').hidden = false; return; }
          done({ amount: amount, note: note });
        });
        wrap.querySelector('[data-amount]').focus();
      });
    }
    function daysSelect(days) {
      return '<select class="adm-select" data-days aria-label="' + esc(L('Period', 'সময়কাল')) + '">' +
        [7, 30, 90, 365].map(function (d) {
          return '<option value="' + d + '"' + (d === days ? ' selected' : '') + '>' +
            esc(L('Last ' + d + ' days', 'শেষ ' + d + ' দিন')) + '</option>';
        }).join('') + '</select>';
    }
    function summary(days) {
      return A.api('/api/v1/admin/finance/summary' + qs({ days: days })).then(function (res) {
        return (res && (res.summary || res.item)) || res || {};
      });
    }
    function byMethodTable(rows) {
      if (!Array.isArray(rows) || !rows.length) return emptyHtml(L('No payment-method breakdown returned by the API.', 'API কোনো পেমেন্ট-পদ্ধতির বিবরণ দেয়নি।'));
      var totalAmt = rows.reduce(function (s, r) { return s + (num0(pick(r, 'amount', 'gross', 'total', 'gross_sales')) || 0); }, 0);
      return table([
        { label: L('Payment method (order label)', 'পেমেন্ট পদ্ধতি (অর্ডারের লেবেল)') },
        { label: L('Orders', 'অর্ডার'), num: true },
        { label: L('Gross amount', 'মোট পরিমাণ'), num: true },
        { label: L('Share', 'অংশ'), num: true }
      ], rows.map(function (r) {
        var amt = num0(pick(r, 'amount', 'gross', 'total', 'gross_sales'));
        return '<tr><td>' + esc(pick(r, 'method', 'payment_method', 'name') || '—') + '</td>' +
          '<td class="adm-num">' + cnt(pick(r, 'orders', 'count', 'order_count')) + '</td>' +
          '<td class="adm-num">' + money(amt) + '</td>' +
          '<td class="adm-num">' + esc(amt !== null && totalAmt ? (Math.round((amt / totalAmt) * 1000) / 10) + '%' : '—') + '</td></tr>';
      }).join(''));
    }
    function navBtn(route, label) {
      return '<button type="button" class="adm-btn adm-btn-ghost" data-nav="' + esc(route) + '">' + esc(label) + '</button>';
    }
    function wireNav(el) {
      el.querySelectorAll('[data-nav]').forEach(function (b) {
        b.addEventListener('click', function () { if (A.navigate) A.navigate(b.getAttribute('data-nav')); });
      });
    }

    /* ================= finance/payments ================= */
    function viewPayments(arg) {
      var el = mount(arg); if (!el) return;
      var state = { days: 30 };
      var head = header(L('Payment Management', 'পেমেন্ট ব্যবস্থাপনা'),
        L('Orders grouped by their payment-method label. There is no gateway behind these labels.', 'পেমেন্ট-পদ্ধতির লেবেল অনুযায়ী অর্ডার। এই লেবেলগুলোর পেছনে কোনো গেটওয়ে নেই।'));
      function load() {
        loading(el, head);
        summary(state.days).then(function (s) {
          setContent(el, '<div class="adm-page">' + head + railBanner() +
            '<div class="adm-panel"><div class="adm-filterbar">' + daysSelect(state.days) + '</div>' +
            byMethodTable(s.by_payment_method) +
            '<p class="adm-muted">' + esc(L('Derived from orders: payment_method is a label recorded on the order (e.g. cash on delivery). No gateway captured, settled or confirmed any of these amounts.',
              'অর্ডার থেকে নেওয়া: payment_method অর্ডারে লেখা একটি লেবেল (যেমন ক্যাশ অন ডেলিভারি)। কোনো গেটওয়ে এই টাকা গ্রহণ, নিষ্পত্তি বা নিশ্চিত করেনি।')) + '</p>' +
            (s.note ? '<p class="adm-muted">' + esc(s.note) + '</p>' : '') +
            '<div class="adm-actions">' + navBtn('finance/transactions', L('View transaction history', 'লেনদেনের ইতিহাস দেখুন')) + '</div>' +
            '</div></div>');
          el.querySelector('[data-days]').addEventListener('change', function (e) { state.days = Number(e.target.value); load(); });
          wireNav(el);
        }).catch(function (err) { errorView(el, head, err, load); });
      }
      load();
    }

    /* ================= finance/seller-settlements ================= */
    function viewSellerSettlements(arg) {
      var el = mount(arg); if (!el) return;
      var state = { page: 1 };
      var head = header(L('Seller Commission & Settlements', 'বিক্রেতা কমিশন ও নিষ্পত্তি'),
        L('Per-store sales, commission and settlement records.', 'দোকানভিত্তিক বিক্রয়, কমিশন ও নিষ্পত্তির রেকর্ড।'));
      function load() {
        loading(el, head);
        Promise.allSettled([
          A.api('/api/v1/admin/finance/seller-settlements' + qs({ page: state.page, per_page: PER_PAGE })),
          A.api('/api/v1/admin/finance/payout-ledger' + qs({ page: 1, per_page: 50 }))
        ]).then(function (results) {
          if (results[0].status === 'rejected') return errorView(el, head, results[0].reason, load);
          var ledger = results[1].status === 'fulfilled' ? list(results[1].value) : null;
          render(list(results[0].value), ledger);
        });
      }
      function render(data, ledger) {
        var rows = data.items.map(function (r, i) {
          var payable = num0(pick(r, 'available', 'payable'));
          return '<tr><td>' + esc(pick(r, 'store_name', 'store', 'seller_name', 'seller') || '—') + '</td>' +
            '<td class="adm-num">' + money(pick(r, 'gross', 'gross_sales', 'sales', 'eligible_sales')) + '</td>' +
            '<td class="adm-num">' + money(pick(r, 'commission', 'commission_amount')) +
              (pick(r, 'commission_rate', 'rate') != null ? ' <span class="adm-muted">(' + esc(pct(pick(r, 'commission_rate', 'rate'))) + ')</span>' : '') + '</td>' +
            '<td class="adm-num">' + money(pick(r, 'net', 'net_amount', 'settlement_amount')) + '</td>' +
            '<td class="adm-num">' + money(pick(r, 'ledger_paid', 'withdrawn', 'withdrawn_amount', 'paid_out')) + '</td>' +
            '<td class="adm-num">' + money(payable != null ? payable : pick(r, 'pending', 'pending_amount', 'balance')) + '</td>' +
            '<td>' + badge(pick(r, 'status')) + '</td>' +
            '<td><div class="adm-actions">' + (payable != null && payable > 0
              ? '<button type="button" class="adm-btn adm-btn-primary" data-settle="' + i + '">' +
                esc(L('Mark settled (record only)', 'নিষ্পত্তি চিহ্নিত করুন (শুধু রেকর্ড)')) + '</button>'
              : '') + '</div></td></tr>';
        }).join('');
        var ledgerHtml;
        if (!ledger) {
          ledgerHtml = emptyHtml(L('The payout ledger is not available from the API yet.', 'API থেকে এখনো পেআউট লেজার পাওয়া যাচ্ছে না।'));
        } else if (!ledger.items.length) {
          ledgerHtml = emptyHtml(L('No settlements recorded in the payout ledger yet.', 'পেআউট লেজারে এখনো কোনো নিষ্পত্তি রেকর্ড হয়নি।'));
        } else {
          ledgerHtml = table([
            { label: L('Date', 'তারিখ') }, { label: L('Store', 'দোকান') },
            { label: L('Amount', 'পরিমাণ'), num: true }, { label: L('Note', 'নোট') },
            { label: L('Recorded by', 'রেকর্ড করেছেন') }
          ], ledger.items.map(function (e) {
            return '<tr><td>' + dt(pick(e, 'created_at', 'at')) + '</td>' +
              '<td>' + esc(pick(e, 'store_name', 'store_id') || '—') + '</td>' +
              '<td class="adm-num">' + money(pick(e, 'amount')) + '</td>' +
              '<td>' + esc(pick(e, 'note') || '—') + '</td>' +
              '<td>' + esc(pick(e, 'actor_email', 'created_by', 'actor') || '—') + '</td></tr>';
          }).join(''));
        }
        setContent(el, '<div class="adm-page">' + head + railBanner() +
          '<div class="adm-panel">' +
          (data.items.length ? table([
            { label: L('Store', 'দোকান') }, { label: L('Gross sales', 'মোট বিক্রয়'), num: true },
            { label: L('Commission', 'কমিশন'), num: true }, { label: L('Net', 'নিট'), num: true },
            { label: L('Ledger paid (recorded)', 'লেজারে পরিশোধিত (রেকর্ড)'), num: true },
            { label: L('Payable', 'প্রদেয়'), num: true }, { label: L('Status', 'স্ট্যাটাস') },
            { label: L('Actions', 'অ্যাকশন') }
          ], rows) : emptyHtml(L('No seller settlement records yet.', 'এখনো বিক্রেতা নিষ্পত্তির রেকর্ড নেই।'))) +
          '<div class="adm-pagination" data-pager></div>' +
          '<p class="adm-muted">' + esc(L('Formula: net = gross sales − commission; payable = net − withdrawn − ledger paid; available also subtracts pending withdrawals, and settlement recording is capped at available. "Mark settled" only records the settlement in the payout ledger (money_moved: false) — pay the seller outside Nook first, then record it here with the reference as the note.',
            'সূত্র: নিট = মোট বিক্রয় − কমিশন; প্রদেয় = নিট − লেজারে পরিশোধিত। "নিষ্পত্তি চিহ্নিত করুন" শুধু পেআউট লেজারে নিষ্পত্তি রেকর্ড করে (money_moved: false) — আগে Nook-এর বাইরে বিক্রেতাকে পরিশোধ করুন, তারপর রেফারেন্স নোট হিসেবে এখানে রেকর্ড করুন।')) + '</p>' +
          '</div>' +
          '<div class="adm-panel"><h2>' + esc(L('Payout ledger (record only)', 'পেআউট লেজার (শুধু রেকর্ড)')) + '</h2>' +
          ledgerHtml + '</div></div>');
        pager(el, data.page, data.perPage, data.total, function (p) { state.page = p; load(); });
        el.querySelectorAll('[data-settle]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            var r = data.items[Number(btn.getAttribute('data-settle'))];
            var storeId = pick(r, 'store_id', 'id');
            var payable = num0(pick(r, 'available', 'payable'));
            amountNoteDialog({
              title: L('Record settlement — ', 'নিষ্পত্তি রেকর্ড করুন — ') + (pick(r, 'store_name', 'store') || ''),
              body: L('Record only: this writes a payout-ledger entry. No money is sent by Nook — settle outside the platform first.',
                'শুধু রেকর্ড: এটি পেআউট লেজারে একটি এন্ট্রি লিখবে। Nook কোনো টাকা পাঠায় না — আগে প্ল্যাটফর্মের বাইরে মেটান।'),
              amount: payable,
              confirmLabel: L('Record settlement', 'নিষ্পত্তি রেকর্ড করুন')
            }).then(function (v) {
              if (!v) return;
              mutate(btn, function () {
                return A.api('/api/v1/admin/finance/payout-ledger', {
                  method: 'POST', body: { store_id: storeId, amount: v.amount, note: v.note }
                });
              }, function (res) {
                return res && res.money_moved === true
                  ? L('Settlement recorded.', 'নিষ্পত্তি রেকর্ড হয়েছে।')
                  : L('Settlement recorded in the ledger — no money moved by Nook.', 'লেজারে নিষ্পত্তি রেকর্ড হয়েছে — Nook কোনো টাকা পাঠায়নি।');
              }, load);
            });
          });
        });
      }
      load();
    }

    /* ================= finance/affiliate-payouts ================= */
    function viewAffiliatePayouts(arg) {
      var el = mount(arg); if (!el) return;
      var head = header(L('Affiliate Commission & Payouts', 'অ্যাফিলিয়েট কমিশন ও পেআউট'),
        L('Commission totals by status and affiliate withdrawal records.', 'স্ট্যাটাস অনুযায়ী কমিশনের মোট ও অ্যাফিলিয়েট উত্তোলনের রেকর্ড।'));
      function load() {
        loading(el, head);
        var statuses = ['pending', 'approved', 'rejected']; // backend enum; 'paid' -> 400
        Promise.allSettled(statuses.map(function (st) {
          return A.api('/api/v1/admin/affiliate-commissions' + qs({ status: st, page: 1, per_page: 100 }));
        }).concat([A.api('/api/v1/admin/affiliate-withdrawals' + qs({ page: 1, per_page: 100 }))]))
          .then(function (results) {
            var firstErr = results.filter(function (r) { return r.status === 'rejected'; })[0];
            if (results.every(function (r) { return r.status === 'rejected'; }) && firstErr) {
              return errorView(el, head, firstErr.reason, load);
            }
            var cards = statuses.map(function (st, i) {
              var r = results[i];
              if (r.status !== 'fulfilled') return kpi(L('Commission: ', 'কমিশন: ') + st, '—', L('not available', 'পাওয়া যাচ্ছে না'));
              var d = list(r.value);
              var sum = d.items.reduce(function (s, c) { return s + (num0(pick(c, 'amount_taka', 'amount', 'commission', 'commission_amount')) || 0); }, 0);
              var sub = cnt(d.total) + ' ' + L('records', 'রেকর্ড') + (d.total > d.items.length ? ' · ' + L('amount from loaded records only', 'পরিমাণ শুধু লোড করা রেকর্ড থেকে') : '');
              return kpi(L('Commission: ', 'কমিশন: ') + st, money(sum), sub);
            }).join('');
            var wRes = results[results.length - 1];
            var wHtml;
            if (wRes.status !== 'fulfilled') {
              wHtml = emptyHtml(L('Withdrawal records are not available from the API yet.', 'API থেকে এখনো উত্তোলনের রেকর্ড পাওয়া যাচ্ছে না।'));
            } else {
              var aff = list(wRes.value).items;
              if (!aff.length) {
                wHtml = emptyHtml(L('No affiliate withdrawal records.', 'কোনো অ্যাফিলিয়েট উত্তোলনের রেকর্ড নেই।'));
              } else {
                wHtml = table([
                  { label: L('Affiliate', 'অ্যাফিলিয়েট') }, { label: L('Amount', 'পরিমাণ'), num: true },
                  { label: L('Method', 'পদ্ধতি') }, { label: L('Payout destination (admin only)', 'পেআউট গন্তব্য (শুধু অ্যাডমিন)') },
                  { label: L('Status', 'স্ট্যাটাস') }, { label: L('Requested', 'অনুরোধের তারিখ') },
                  { label: L('Actions', 'অ্যাকশন') }
                ], aff.map(function (w) {
                  var wid = pick(w, 'id', 'withdrawal_id');
                  var wstatus = String(pick(w, 'status') || '');
                  var dest = pick(w, 'destination_full') ||
                    (w.payout_destination && w.payout_destination.account
                      ? ((w.payout_destination.kind || '') + ' ' + w.payout_destination.account).trim()
                      : null) ||
                    pick(w, 'destination_masked', 'masked_destination', 'destination');
                  var actions = '';
                  if (wstatus === 'pending') {
                    actions = '<button type="button" class="adm-btn adm-btn-primary" data-aff-act="approved" data-id="' + esc(wid) + '">' + esc(L('Approve', 'অনুমোদন')) + '</button>' +
                      '<button type="button" class="adm-btn adm-btn-ghost" data-aff-act="paid" data-id="' + esc(wid) + '">' + esc(L('Mark paid (record)', 'পরিশোধিত চিহ্নিত করুন (রেকর্ড)')) + '</button>' +
                      '<button type="button" class="adm-btn adm-btn-danger" data-aff-act="rejected" data-id="' + esc(wid) + '">' + esc(L('Reject', 'প্রত্যাখ্যান')) + '</button>';
                  } else if (wstatus === 'approved') {
                    actions = '<button type="button" class="adm-btn adm-btn-primary" data-aff-act="paid" data-id="' + esc(wid) + '">' + esc(L('Mark paid (record)', 'পরিশোধিত চিহ্নিত করুন (রেকর্ড)')) + '</button>' +
                      '<button type="button" class="adm-btn adm-btn-danger" data-aff-act="rejected" data-id="' + esc(wid) + '">' + esc(L('Reject', 'প্রত্যাখ্যান')) + '</button>';
                  }
                  return '<tr><td>' + esc(pick(w, 'affiliate_name', 'name', 'email') || '—') + '</td>' +
                    '<td class="adm-num">' + money(pick(w, 'amount_taka', 'amount')) + '</td>' +
                    '<td>' + esc(pick(w, 'method_label', 'method', 'payout_method') || '—') + '</td>' +
                    '<td>' + esc(dest || '—') + '</td>' +
                    '<td>' + badge(wstatus) + '</td>' +
                    '<td>' + dt(pick(w, 'created_at', 'requested_at')) + '</td>' +
                    '<td><div class="adm-actions">' + actions + '</div></td></tr>';
                }).join(''));
              }
            }
            setContent(el, '<div class="adm-page">' + head + railBanner() +
              '<div class="adm-grid">' + cards + '</div>' +
              '<div class="adm-panel"><h2>' + esc(L('Affiliate withdrawals', 'অ্যাফিলিয়েট উত্তোলন')) + '</h2>' + wHtml +
              '<div class="adm-actions">' + navBtn('finance/withdrawals', L('Open withdrawal queue', 'উত্তোলনের সারি খুলুন')) +
              navBtn('affiliate/commission-approval', L('Commission approval', 'কমিশন অনুমোদন')) + '</div>' +
              '<p class="adm-muted">' + esc(L('Commission approval and payout are separate records. Neither moves money until a payout rail is connected.',
                'কমিশন অনুমোদন ও পেআউট আলাদা রেকর্ড। পেআউট রেল সংযুক্ত না হওয়া পর্যন্ত কোনোটিই টাকা নাড়ায় না।')) + '</p>' +
              '</div></div>');
            wireNav(el);
            el.querySelectorAll('[data-aff-act]').forEach(function (btn) {
              btn.addEventListener('click', function () {
                var id = btn.getAttribute('data-id');
                var next = btn.getAttribute('data-aff-act');
                var labels = {
                  approved: L('Approve affiliate withdrawal?', 'অ্যাফিলিয়েট উত্তোলন অনুমোদন করবেন?'),
                  paid: L('Mark affiliate withdrawal paid (record only)?', 'অ্যাফিলিয়েট উত্তোলন পরিশোধিত চিহ্নিত করবেন (শুধু রেকর্ড)?'),
                  rejected: L('Reject affiliate withdrawal?', 'অ্যাফিলিয়েট উত্তোলন প্রত্যাখ্যান করবেন?')
                };
                reasonDialog({
                  title: labels[next] || labels.approved,
                  body: L('Pay the affiliate outside Nook to the destination shown, then record it here. The server re-checks balance, KYC and destination before approving or marking paid — a cancelled/refunded commission cannot be paid.',
                    'দেখানো গন্তব্যে Nook-এর বাইরে অ্যাফিলিয়েটকে পরিশোধ করুন, তারপর এখানে রেকর্ড করুন। অনুমোদন বা পরিশোধিত চিহ্নিত করার আগে সার্ভার ব্যালান্স, KYC ও গন্তব্য আবার যাচাই করে — বাতিল/রিফান্ড হওয়া কমিশন পরিশোধ করা যায় না।'),
                  confirmLabel: next === 'rejected' ? L('Reject', 'প্রত্যাখ্যান') : L('Confirm', 'নিশ্চিত করুন'),
                  danger: next === 'rejected', requireReason: next === 'rejected'
                }).then(function (reason) {
                  if (reason === null) return;
                  var row = btn.closest('tr');
                  if (row) row.querySelectorAll('button').forEach(function (b) { b.disabled = true; });
                  mutate(btn, function () {
                    return A.api('/api/v1/admin/affiliate-withdrawals/' + encodeURIComponent(id), {
                      method: 'PATCH', body: { status: next, reason: reason || undefined }
                    });
                  }, L('Withdrawal record updated — no money moved by Nook.', 'উত্তোলনের রেকর্ড আপডেট হয়েছে — Nook কোনো টাকা পাঠায়নি।'), load);
                });
              });
            });
          });
      }
      load();
    }

    /* ================= finance/withdrawals ================= */
    function viewWithdrawals(arg) {
      var el = mount(arg); if (!el) return;
      var state = { status: 'pending', page: 1 };
      var head = header(L('Withdrawal Requests', 'উত্তোলনের অনুরোধ'),
        L('Review withdrawal records. Approving or processing updates the record only.', 'উত্তোলনের রেকর্ড পর্যালোচনা করুন। অনুমোদন বা প্রসেস শুধু রেকর্ড আপডেট করে।'));
      function load() {
        loading(el, head);
        A.api('/api/v1/admin/withdrawals' + qs({ status: state.status, page: state.page, per_page: PER_PAGE }))
          .then(function (res) { render(list(res)); })
          .catch(function (err) { errorView(el, head, err, load); });
      }
      function render(data) {
        var rows = data.items.map(function (w) {
          var id = pick(w, 'id', 'withdrawal_id');
          var status = String(pick(w, 'status') || '');
          var actions = '';
          if (status === 'pending') {
            // Real seller_withdrawals statuses: pending|completed|failed|cancelled
            actions = '<button type="button" class="adm-btn adm-btn-primary" data-act="completed" data-id="' + esc(id) + '">' + esc(L('Mark completed (record)', 'সম্পন্ন চিহ্নিত করুন (রেকর্ড)')) + '</button>' +
              '<button type="button" class="adm-btn adm-btn-ghost" data-act="failed" data-id="' + esc(id) + '">' + esc(L('Mark failed', 'ব্যর্থ চিহ্নিত করুন')) + '</button>' +
              '<button type="button" class="adm-btn adm-btn-danger" data-act="cancelled" data-id="' + esc(id) + '">' + esc(L('Cancel request', 'অনুরোধ বাতিল')) + '</button>';
          }
          var party = pick(w, 'store_name', 'party_name', 'name', 'requester_name', 'email') || '—';
          var partyType = pick(w, 'party_type', 'type', 'requester_type');
          return '<tr><td>' + esc(pick(w, 'reference') || (id != null ? '#' + id : '—')) + '</td>' +
            '<td>' + esc(party) + (partyType ? ' <span class="adm-muted">(' + esc(partyType) + ')</span>' : '') + '</td>' +
            '<td class="adm-num">' + money(pick(w, 'amount', 'amount_taka')) + '</td>' +
            '<td>' + esc(pick(w, 'method', 'payout_method') || '—') + '</td>' +
            '<td>' + esc(pick(w, 'payout_account', 'payout_account_masked', 'destination_masked', 'masked_destination', 'destination') || '—') + '</td>' +
            '<td>' + badge(status) + '</td>' +
            '<td>' + dt(pick(w, 'created_at', 'requested_at')) + '</td>' +
            '<td><div class="adm-actions">' + actions + '</div></td></tr>';
        }).join('');
        setContent(el, '<div class="adm-page">' + head + railBanner() +
          '<div class="adm-panel"><div class="adm-filterbar">' +
          '<select class="adm-select" data-status aria-label="' + esc(L('Status filter', 'স্ট্যাটাস ফিল্টার')) + '">' +
          statusOptions(state.status, ['pending', 'completed', 'failed', 'cancelled']) + '</select></div>' +
          (data.items.length ? table([
            { label: L('Reference', 'রেফারেন্স') }, { label: L('Store / requester', 'দোকান / আবেদনকারী') },
            { label: L('Amount', 'পরিমাণ'), num: true }, { label: L('Method', 'পদ্ধতি') },
            { label: L('Payout destination (admin only)', 'পেআউট গন্তব্য (শুধু অ্যাডমিন)') }, { label: L('Status', 'স্ট্যাটাস') },
            { label: L('Requested', 'অনুরোধের তারিখ') }, { label: L('Actions', 'অ্যাকশন') }
          ], rows) : emptyHtml(state.status === 'pending'
            ? L('No withdrawal requests waiting.', 'অপেক্ষমাণ কোনো উত্তোলনের অনুরোধ নেই।')
            : L('No withdrawal requests with this status.', 'এই স্ট্যাটাসের কোনো উত্তোলনের অনুরোধ নেই।'))) +
          '<div class="adm-pagination" data-pager></div></div></div>');
        pager(el, data.page, data.perPage, data.total, function (p) { state.page = p; load(); });
        el.querySelector('[data-status]').addEventListener('change', function (e) { state.status = e.target.value; state.page = 1; load(); });
        el.querySelectorAll('[data-act]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            var id = btn.getAttribute('data-id');
            var next = btn.getAttribute('data-act');
            var labels = {
              completed: L('Mark withdrawal record completed?', 'উত্তোলনের রেকর্ড সম্পন্ন চিহ্নিত করবেন?'),
              failed: L('Mark withdrawal as failed?', 'উত্তোলন ব্যর্থ চিহ্নিত করবেন?'),
              cancelled: L('Cancel withdrawal request?', 'উত্তোলনের অনুরোধ বাতিল করবেন?')
            };
            reasonDialog({
              title: labels[next] || labels.completed,
              body: L('No payment rail is connected. This updates the record status only — no money will be sent.',
                      'কোনো পেমেন্ট রেল সংযুক্ত নেই। এটি শুধু রেকর্ডের স্ট্যাটাস আপডেট করবে — কোনো টাকা পাঠানো হবে না।'),
              confirmLabel: next === 'cancelled' ? L('Cancel request', 'অনুরোধ বাতিল') : L('Confirm', 'নিশ্চিত করুন'),
              danger: next === 'cancelled', requireReason: true
            }).then(function (reason) {
              if (reason === null) return;
              var row = btn.closest('tr');
              if (row) row.querySelectorAll('button').forEach(function (b) { b.disabled = true; });
              mutate(btn, function () {
                return A.api('/api/v1/admin/withdrawals/' + encodeURIComponent(id), {
                  method: 'PATCH', body: { status: next, reason: reason || undefined }
                });
              }, function (res) {
                var moved = res && (res.money_moved === true || (res.item && res.item.money_moved === true));
                return moved
                  ? L('Record updated.', 'রেকর্ড আপডেট হয়েছে।')
                  : L('Record updated — no money moved.', 'রেকর্ড আপডেট হয়েছে — কোনো টাকা নড়েনি।');
              }, load);
            });
          });
        });
      }
      load();
    }

    /* ================= finance/refunds ================= */
    function viewRefunds(arg) {
      var el = mount(arg); if (!el) return;
      var head = header(L('Refund Transactions', 'রিফান্ড লেনদেন'),
        L('Refund records. No gateway executes refunds from here.', 'রিফান্ডের রেকর্ড। এখান থেকে কোনো গেটওয়ে রিফান্ড কার্যকর করে না।'));
      function load() {
        loading(el, head);
        Promise.allSettled([
          A.api('/api/v1/admin/finance/transactions' + qs({ page: 1, per_page: 100 })),
          summary(30)
        ]).then(function (results) {
          var tRes = results[0], sRes = results[1];
          if (tRes.status === 'rejected' && sRes.status === 'rejected') {
            return errorView(el, head, tRes.reason, load);
          }
          var refunds = [];
          if (tRes.status === 'fulfilled') {
            refunds = list(tRes.value).items.filter(function (t) {
              var tag = String(pick(t, 'source', 'type', 'kind') || '').toLowerCase();
              return tag.indexOf('refund') !== -1;
            });
          }
          var html = '<div class="adm-page">' + head + railBanner();
          if (sRes.status === 'fulfilled') {
            html += '<div class="adm-grid">' +
              kpi(L('Refunds (last 30 days, from summary)', 'রিফান্ড (শেষ ৩০ দিন, সারসংক্ষেপ থেকে)'), money(pick(sRes.value, 'refunds', 'refunds_total'))) +
              '</div>';
          }
          html += '<div class="adm-panel"><h2>' + esc(L('Refund records', 'রিফান্ডের রেকর্ড')) + '</h2>';
          if (refunds.length) {
            html += table([
              { label: L('Date', 'তারিখ') }, { label: L('Order', 'অর্ডার') },
              { label: L('Party', 'পক্ষ') }, { label: L('Amount', 'পরিমাণ'), num: true },
              { label: L('Status', 'স্ট্যাটাস') }
            ], refunds.map(function (t) {
              return '<tr><td>' + dt(pick(t, 'at', 'created_at', 'date')) + '</td>' +
                '<td>' + esc(pick(t, 'reference', 'order_id', 'order_ref', 'id') || '—') + '</td>' +
                '<td>' + esc(pick(t, 'party', 'party_name', 'name') || '—') + '</td>' +
                '<td class="adm-num">' + money(pick(t, 'amount')) + '</td>' +
                '<td>' + badge(pick(t, 'status')) + '</td></tr>';
            }).join(''));
          } else {
            html += emptyHtml(L('No refund records in the transaction history the API returned. Refund cases themselves live under Orders → Refunds & Disputes.',
              'API থেকে পাওয়া লেনদেনের ইতিহাসে কোনো রিফান্ড রেকর্ড নেই। রিফান্ডের কেসগুলো অর্ডার → রিফান্ড ও বিরোধ অংশে আছে।'));
          }
          html += '<p class="adm-muted">' + esc(L('Record-only: a refund status here does not mean a gateway returned money to the buyer. Cash-on-delivery refunds, if any, happen outside this system until a payment rail exists.',
            'শুধু রেকর্ড: এখানকার রিফান্ড স্ট্যাটাস মানে এই নয় যে গেটওয়ে ক্রেতাকে টাকা ফেরত দিয়েছে। ক্যাশ অন ডেলিভারির রিফান্ড থাকলে তা পেমেন্ট রেল না আসা পর্যন্ত এই সিস্টেমের বাইরে হয়।')) + '</p>' +
            '<div class="adm-actions">' + navBtn('orders/refunds', L('Open Orders → Refunds & Disputes', 'অর্ডার → রিফান্ড ও বিরোধ খুলুন')) + '</div>' +
            '</div></div>';
          setContent(el, html);
          wireNav(el);
        });
      }
      load();
    }

    /* ================= finance/revenue ================= */
    function viewRevenue(arg) {
      var el = mount(arg); if (!el) return;
      var state = { days: 30 };
      var head = header(L('Platform Revenue', 'প্ল্যাটফর্মের আয়'),
        L('Gross sales are not platform revenue. Commission revenue is shown separately.', 'মোট বিক্রয় প্ল্যাটফর্মের আয় নয়। কমিশন আয় আলাদাভাবে দেখানো হয়েছে।'));
      function load() {
        loading(el, head);
        summary(state.days).then(function (s) {
          var rate = pick(s, 'commission_rate', 'rate');
          setContent(el, '<div class="adm-page">' + head + railBanner() +
            '<div class="adm-panel"><div class="adm-filterbar">' + daysSelect(state.days) + '</div></div>' +
            '<div class="adm-grid">' +
            kpi(L('Gross sales (GMV)', 'মোট বিক্রয় (GMV)'), money(pick(s, 'gross_sales', 'gross', 'gmv')),
              L('Seller sales volume — not Nook revenue', 'বিক্রেতাদের বিক্রির পরিমাণ — Nook-এর আয় নয়')) +
            kpi(L('Commission revenue', 'কমিশন আয়'), money(pick(s, 'commission_revenue', 'commission', 'platform_revenue')),
              rate != null ? L('Rate from API: ', 'API থেকে হার: ') + pct(rate) : L('Rate not returned by API', 'API হার দেয়নি')) +
            kpi(L('Refunds', 'রিফান্ড'), money(pick(s, 'refunds', 'refunds_total')),
              L('Recorded refund amount', 'রেকর্ড করা রিফান্ডের পরিমাণ')) +
            kpi(L('Withdrawals pending', 'অপেক্ষমাণ উত্তোলন'), money(pick(s, 'withdrawals_pending', 'pending_withdrawals')),
              L('Recorded requests awaiting review', 'পর্যালোচনার অপেক্ষায় রেকর্ড করা অনুরোধ')) +
            '</div>' +
            '<div class="adm-panel"><h2>' + esc(L('By payment method', 'পেমেন্ট পদ্ধতি অনুযায়ী')) + '</h2>' +
            byMethodTable(s.by_payment_method) +
            '<p class="adm-muted">' + esc(L('Formula: platform revenue = commission revenue (commission rate × eligible sales base, as calculated by the API). Gross sales, refunds and withdrawals are separate figures and are never added into revenue here.',
              'সূত্র: প্ল্যাটফর্মের আয় = কমিশন আয় (কমিশনের হার × যোগ্য বিক্রয়ভিত্তি, API যেভাবে হিসাব করে)। মোট বিক্রয়, রিফান্ড ও উত্তোলন আলাদা সংখ্যা এবং এখানে আয়ের সঙ্গে যোগ করা হয় না।')) + '</p>' +
            (s.note ? '<p class="adm-muted">' + esc(s.note) + '</p>' : '') +
            '</div></div>');
          el.querySelector('[data-days]').addEventListener('change', function (e) { state.days = Number(e.target.value); load(); });
        }).catch(function (err) { errorView(el, head, err, load); });
      }
      load();
    }

    /* ================= finance/transactions ================= */
    function viewTransactions(arg) {
      var el = mount(arg); if (!el) return;
      var state = { page: 1, source: '' };
      var head = header(L('Transaction History', 'লেনদেনের ইতিহাস'),
        L('Unified, source-labelled financial records.', 'উৎস-চিহ্নিত একীভূত আর্থিক রেকর্ড।'));
      function load() {
        loading(el, head);
        A.api('/api/v1/admin/finance/transactions' + qs({ page: state.page, per_page: PER_PAGE }))
          .then(function (res) { render(list(res)); })
          .catch(function (err) { errorView(el, head, err, load); });
      }
      function render(data) {
        var sources = [];
        data.items.forEach(function (t) {
          var s = pick(t, 'source', 'type', 'kind');
          if (s && sources.indexOf(String(s)) === -1) sources.push(String(s));
        });
        var shown = state.source
          ? data.items.filter(function (t) { return String(pick(t, 'source', 'type', 'kind') || '') === state.source; })
          : data.items;
        var rows = shown.map(function (t) {
          return '<tr><td>' + dt(pick(t, 'at', 'created_at', 'date')) + '</td>' +
            '<td>' + badge(pick(t, 'source', 'type', 'kind')) + '</td>' +
            '<td>' + esc(pick(t, 'reference', 'ref', 'id') || '—') + '</td>' +
            '<td>' + esc(pick(t, 'party', 'party_name', 'name', 'store_name', 'affiliate_name') || '—') + '</td>' +
            '<td class="adm-num">' + money(pick(t, 'amount')) + '</td>' +
            '<td>' + badge(pick(t, 'status')) + '</td></tr>';
        }).join('');
        setContent(el, '<div class="adm-page">' + head + railBanner() +
          '<div class="adm-panel"><div class="adm-filterbar">' +
          '<select class="adm-select" data-source aria-label="' + esc(L('Source filter (loaded page only)', 'উৎস ফিল্টার (শুধু লোড করা পৃষ্ঠা)')) + '">' +
          '<option value="">' + esc(L('All sources (loaded page)', 'সব উৎস (লোড করা পৃষ্ঠা)')) + '</option>' +
          sources.map(function (s) {
            return '<option value="' + esc(s) + '"' + (s === state.source ? ' selected' : '') + '>' + esc(s) + '</option>';
          }).join('') + '</select>' +
          '<button type="button" class="adm-btn adm-btn-ghost" data-csv>' +
          esc(L('Export CSV (loaded page only)', 'CSV এক্সপোর্ট (শুধু লোড করা পৃষ্ঠা)')) + '</button></div>' +
          (shown.length ? table([
            { label: L('Date', 'তারিখ') }, { label: L('Source', 'উৎস') }, { label: L('Reference', 'রেফারেন্স') },
            { label: L('Party', 'পক্ষ') }, { label: L('Amount', 'পরিমাণ'), num: true }, { label: L('Status', 'স্ট্যাটাস') }
          ], rows) : emptyHtml(L('No transactions on this page.', 'এই পৃষ্ঠায় কোনো লেনদেন নেই।'))) +
          '<div class="adm-pagination" data-pager></div>' +
          '<p class="adm-muted">' + esc(L('The source filter applies to the loaded page only — the transactions API does not accept a source parameter yet. These are records from orders, commissions and withdrawals; no gateway or ledger confirms them.',
            'উৎস ফিল্টার শুধু লোড করা পৃষ্ঠায় কাজ করে — লেনদেন API এখনো উৎস প্যারামিটার নেয় না। এগুলো অর্ডার, কমিশন ও উত্তোলনের রেকর্ড; কোনো গেটওয়ে বা লেজার এগুলো নিশ্চিত করে না।')) + '</p>' +
          '</div></div>');
        pager(el, data.page, data.perPage, data.total, function (p) { state.page = p; state.source = ''; load(); });
        el.querySelector('[data-source]').addEventListener('change', function (e) { state.source = e.target.value; render(data); });
        var csvBtn = el.querySelector('[data-csv]');
        if (csvBtn) csvBtn.addEventListener('click', function () {
          var out = [['date', 'source', 'reference', 'party', 'amount', 'status']];
          shown.forEach(function (t) {
            out.push([pick(t, 'at', 'created_at') || '', pick(t, 'source', 'type', 'kind') || '',
              pick(t, 'reference', 'id') || '', pick(t, 'party', 'party_name') || '',
              pick(t, 'amount') || 0, pick(t, 'status') || '']);
          });
          csvDownload('financial-history-loaded-page.csv', out);
        });
      }
      load();
    }

    A.register('finance/payments', viewPayments);
    A.register('finance/seller-settlements', viewSellerSettlements);
    A.register('finance/affiliate-payouts', viewAffiliatePayouts);
    A.register('finance/withdrawals', viewWithdrawals);
    A.register('finance/refunds', viewRefunds);
    A.register('finance/revenue', viewRevenue);
    A.register('finance/transactions', viewTransactions);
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
