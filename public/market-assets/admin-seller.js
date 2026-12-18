/* Nook Admin — Seller Management group (CEO 2026-12-14).
   Registers seller/overview, seller/accounts (with profile tabs),
   seller/health, seller/ranking, seller/commission-settings,
   seller/withdrawals. Additive: the older users/sellers summary and
   finance pages stay. No money moves from these screens; withdrawal
   status changes are records only until a payout rail exists. */
(function () {
  'use strict';
  function boot(A) {
    var esc = A.esc, L = A.L;
    function num(v) { var n = Number(v); return isFinite(n) ? n : null; }
    function money(v) { var n = num(v); return n === null ? '—' : A.fmtTk(n); }
    function cnt(v) { var n = num(v); return n === null ? '—' : A.fmtNum(n); }
    function dt(v) { return v ? A.fmtDate(v) : '—'; }
    function pct(v) { var n = num(v); return n === null ? '—' : (Math.round(n * 10) / 10) + '%'; }
    function badge(v) { return A.badge ? A.badge(v || '—') : esc(v || '—'); }
    function qs(o) {
      var p = [];
      Object.keys(o).forEach(function (k) {
        if (o[k] !== undefined && o[k] !== null && o[k] !== '')
          p.push(encodeURIComponent(k) + '=' + encodeURIComponent(o[k]));
      });
      return p.length ? '?' + p.join('&') : '';
    }
    function itemsOf(res) {
      if (Array.isArray(res)) return { items: res, total: res.length };
      res = res || {};
      return { items: res.items || res.data || [], total: num(res.total) || (res.items || []).length };
    }
    function head(title, sub) { return A.pageHeader({ title: title, subtitle: sub }); }
    function loading(el, h) { el.innerHTML = '<div class="adm-page">' + h + A.skeleton() + '</div>'; }
    function fail(el, h, err, retry) {
      el.innerHTML = '<div class="adm-page">' + h + A.errorState(err, retry) + '</div>';
    }
    function table(cols, rows) {
      return '<div class="adm-table-wrap"><table class="adm-table"><thead><tr>' +
        cols.map(function (c) { return '<th' + (c.num ? ' class="adm-num"' : '') + '>' + esc(c.label) + '</th>'; }).join('') +
        '</tr></thead><tbody>' + rows + '</tbody></table></div>';
    }
    function csv(name, rows) {
      var out = rows.map(function (r) {
        return r.map(function (v) {
          var s = String(v == null ? '' : v);
          // Formula-injection guard (same as admin-affiliate/finance):
          // a cell starting with = + - @ (or tab/CR, optionally after
          // spaces) is text, not a spreadsheet formula, when opened.
          if (/^\s*[=+\-@\t\r]/.test(s)) s = "'" + s;
          return '"' + s.replace(/"/g, '""') + '"';
        }).join(',');
      }).join('\n');
      var a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([out], { type: 'text/csv' }));
      a.download = name; a.click(); URL.revokeObjectURL(a.href);
    }
    function pager(el, page, total, go) {
      var wrap = el.querySelector('[data-pager]');
      if (wrap && A.pagination) wrap.innerHTML = A.pagination({ page: page, perPage: 20, total: total, onPage: go });
    }
    function kpi(label, value) {
      return '<div class="adm-kpi"><div class="adm-kpi-label">' + esc(label) +
        '</div><div class="adm-kpi-value">' + esc(value) + '</div></div>';
    }

    /* ---------- seller/overview ---------- */
    function viewOverview(el) {
      var h = head(L('Seller Overview', 'বিক্রেতা সারসংক্ষেপ'),
        L('All sellers at a glance: counts, revenue, pending payouts, top and at-risk sellers.',
          'সব বিক্রেতা এক নজরে: সংখ্যা, বিক্রি, অপেক্ষমাণ পেআউট, সেরা ও ঝুঁকিতে থাকা বিক্রেতা।'));
      function load() {
        loading(el, h);
        A.api('/api/v1/admin/seller-overview').then(function (d) {
          d = d || {};
          var top = (d.top_sellers || []).map(function (s) {
            return '<tr><td>' + esc(s.name) + '</td><td class="adm-num">' + cnt(s.orders) +
              '</td><td class="adm-num">' + money(s.sales) + '</td><td>' + esc(s.tier || '—') + '</td></tr>';
          }).join('');
          var risk = (d.at_risk_sellers || []).map(function (s) {
            return '<tr><td>' + esc(s.name) + '</td><td>' + badge(s.status) + '</td><td>' +
              badge(s.kyc_status || 'none') + '</td><td class="adm-num">' + pct(s.cancel_rate_percent) +
              '</td><td>' + esc((s.reasons || []).join(', ')) + '</td></tr>';
          }).join('');
          el.innerHTML = '<div class="adm-page">' + h +
            '<div class="adm-kpi-row">' +
            kpi(L('Total sellers', 'মোট বিক্রেতা'), cnt(d.total_sellers)) +
            kpi(L('Active', 'সক্রিয়'), cnt(d.active_sellers)) +
            kpi(L('Pending', 'অপেক্ষমাণ'), cnt(d.pending_sellers)) +
            kpi(L('Suspended', 'স্থগিত'), cnt(d.suspended_sellers)) +
            kpi(L('Verified (KYC)', 'যাচাইকৃত (KYC)'), cnt(d.verified_sellers)) +
            kpi(L('KYC pending', 'KYC অপেক্ষমাণ'), cnt(d.kyc_pending)) +
            kpi(L('New (30 days)', 'নতুন (৩০ দিন)'), cnt(d.new_sellers_30d)) +
            kpi(L('Total orders', 'মোট অর্ডার'), cnt(d.total_orders)) +
            kpi(L('Total revenue', 'মোট বিক্রি'), money(d.total_revenue)) +
            kpi(L('Pending payouts', 'অপেক্ষমাণ পেআউট'),
              cnt(d.pending_payout_count) + ' · ' + money(d.pending_payout_amount)) +
            '</div>' +
            '<div class="adm-grid-2" style="align-items:start">' +
            '<section class="adm-panel"><div class="adm-panel-head"><h3 class="adm-panel-title">' +
            esc(L('Top sellers', 'সেরা বিক্রেতা')) + '</h3></div><div class="adm-panel-body">' +
            (top ? table([{ label: L('Store', 'স্টোর') }, { label: L('Orders', 'অর্ডার'), num: 1 },
              { label: L('Sales', 'বিক্রি'), num: 1 }, { label: 'Tier' }], top)
              : A.emptyState(L('No sellers yet.', 'এখনো কোনো বিক্রেতা নেই।'))) +
            '</div></section>' +
            '<section class="adm-panel"><div class="adm-panel-head"><h3 class="adm-panel-title">' +
            esc(L('At-risk sellers', 'ঝুঁকিতে থাকা বিক্রেতা')) + '</h3></div><div class="adm-panel-body">' +
            (risk ? table([{ label: L('Store', 'স্টোর') }, { label: L('Status', 'অবস্থা') },
              { label: 'KYC' }, { label: L('Cancel rate', 'বাতিলের হার'), num: 1 },
              { label: L('Reason', 'কারণ') }], risk)
              : A.emptyState(L('No at-risk sellers.', 'ঝুঁকিতে থাকা বিক্রেতা নেই।'))) +
            '</div></section></div></div>';
        }).catch(function (e) { fail(el, h, e, load); });
      }
      load();
    }

    /* ---------- seller/accounts + profile tabs ---------- */
    function profileTabs(el, store) {
      var body = A.openDrawer(store.name || L('Seller', 'বিক্রেতা'), A.skeleton());
      A.api('/api/v1/admin/stores/' + encodeURIComponent(store.id) + '/profile')
        .then(function (d) {
          var s = d.store || store;
          var tabs = [
            ['overview', L('Overview', 'সারসংক্ষেপ')],
            ['kyc', 'KYC'], ['products', L('Products', 'পণ্য')],
            ['orders', L('Orders', 'অর্ডার')],
            ['withdrawals', L('Payouts', 'পেআউট')],
            ['reviews', L('Reviews', 'রিভিউ')],
            ['disputes', L('Disputes', 'বিরোধ')],
            ['activity', L('Activity', 'কার্যকলাপ')]
          ];
          function kv(pairs) {
            return '<div class="adm-kv">' + pairs.filter(function (p) { return p[1] !== undefined && p[1] !== null && p[1] !== ''; })
              .map(function (p) { return '<div><span>' + esc(p[0]) + '</span><b>' + p[1] + '</b></div>'; }).join('') + '</div>';
          }
          function list(rows, cols) {
            if (!rows || !rows.length) return A.emptyState(L('Nothing here yet.', 'এখানে এখনো কিছু নেই।'));
            return table(cols.map(function (c) { return { label: c[1], num: c[2] }; }),
              rows.map(function (r) {
                return '<tr>' + cols.map(function (c) {
                  var v = r[c[0]];
                  if (c[3] === 'money') v = money(v);
                  else if (c[3] === 'date') v = dt(v);
                  else if (c[3] === 'badge') return '<td>' + badge(v) + '</td>';
                  return '<td' + (c[2] ? ' class="adm-num"' : '') + '>' + esc(v == null ? '—' : v) + '</td>';
                }).join('') + '</tr>';
              }).join(''));
          }
          var panes = {
            overview: kv([
              [L('Store', 'স্টোর'), esc(s.name || '—')],
              [L('Owner', 'মালিক'), esc(s.owner_name || '—')],
              [L('Owner email', 'মালিকের ইমেইল'), esc(s.owner_email || '—')],
              [L('Phone', 'ফোন'), esc(s.phone || '—')],
              [L('Status', 'অবস্থা'), badge(s.status)],
              ['Tier', esc(s.tier || '—')],
              [L('Rating', 'রেটিং'), s.rating != null ? esc(s.rating) : undefined],
              [L('Products', 'পণ্য'), cnt(s.product_count)],
              [L('Orders', 'অর্ডার'), cnt(s.order_count)],
              [L('Total sales', 'মোট বিক্রি'), money(s.sales)],
              [L('Commission', 'কমিশন'), money(s.commission) +
                (s.commission_rate_percent != null ? ' (' + pct(s.commission_rate_percent) + ')' : '')],
              [L('Payout', 'পেআউট'), esc([s.payout_method, s.payout_account_masked].filter(Boolean).join(' ') || '—')],
              [L('Joined', 'যোগ দিয়েছেন'), dt(s.created_at)]
            ]),
            kyc: kv([
              [L('KYC status', 'KYC অবস্থা'), badge((d.kyc || {}).status || 'none')],
              [L('Submitted', 'জমা হয়েছে'), dt((d.kyc || {}).submitted_at)],
              [L('Reviewed', 'রিভিউ হয়েছে'), dt((d.kyc || {}).reviewed_at)],
              [L('Rejection reason', 'প্রত্যাখ্যানের কারণ'), esc((d.kyc || {}).rejection_reason || '') || undefined]
            ]) + '<p style="margin-top:10px"><a class="adm-btn adm-btn-secondary adm-btn-sm" href="#/users/kyc">' +
              esc(L('Review KYC', 'KYC রিভিউ')) + '</a></p>',
            products: list(d.products, [['name', L('Product', 'পণ্য')], ['category', L('Category', 'ক্যাটাগরি')],
              ['price', L('Price', 'দাম'), 1, 'money'], ['stock', L('Stock', 'স্টক'), 1],
              ['status', L('Status', 'অবস্থা'), 0, 'badge']]),
            orders: list(d.orders, [['order_number', L('Order', 'অর্ডার')],
              ['status', L('Status', 'অবস্থা'), 0, 'badge'], ['total', L('Total', 'মোট'), 1, 'money'],
              ['placed_at', L('Date', 'তারিখ'), 0, 'date']]),
            withdrawals: list(d.withdrawals, [['amount', L('Amount', 'পরিমাণ'), 1, 'money'],
              ['method', L('Method', 'মাধ্যম')], ['status', L('Status', 'অবস্থা'), 0, 'badge'],
              ['created_at', L('Date', 'তারিখ'), 0, 'date']]),
            reviews: list(d.reviews, [['product_name', L('Product', 'পণ্য')],
              ['rating', L('Rating', 'রেটিং'), 1], ['body', L('Review', 'রিভিউ')],
              ['created_at', L('Date', 'তারিখ'), 0, 'date']]),
            disputes: list(d.disputes, [['type', L('Type', 'ধরন')],
              ['status', L('Status', 'অবস্থা'), 0, 'badge'], ['reason', L('Reason', 'কারণ')],
              ['created_at', L('Date', 'তারিখ'), 0, 'date']]),
            activity: list(d.activity, [['action', L('Action', 'কাজ')],
              ['reason', L('Reason', 'কারণ')], ['created_at', L('Date', 'তারিখ'), 0, 'date']])
          };
          body.innerHTML =
            '<div class="adm-actions-row" role="group">' + tabs.map(function (t, i) {
              return '<button type="button" class="adm-btn adm-btn-sm ' +
                (i === 0 ? 'adm-btn-primary' : 'adm-btn-secondary') +
                '" aria-pressed="' + (i === 0) + '" data-tab="' + t[0] + '">' + esc(t[1]) + '</button>';
            }).join('') + '</div><div data-pane style="margin-top:14px">' + panes.overview + '</div>';
          body.querySelectorAll('[data-tab]').forEach(function (btn) {
            btn.addEventListener('click', function () {
              body.querySelectorAll('[data-tab]').forEach(function (b) {
                b.className = 'adm-btn adm-btn-sm adm-btn-secondary';
                b.setAttribute('aria-pressed', 'false');
              });
              btn.setAttribute('aria-pressed', 'true');
              btn.className = 'adm-btn adm-btn-sm adm-btn-primary';
              body.querySelector('[data-pane]').innerHTML = panes[btn.getAttribute('data-tab')];
            });
          });
        })
        .catch(function (e) { body.innerHTML = A.errorState(e); });
    }

    function viewAccounts(el) {
      var h = head(L('Seller Accounts', 'বিক্রেতা অ্যাকাউন্ট'),
        L('Search by store, owner, email or phone. Select sellers for a bulk warning, or open one for full profile tabs.',
          'স্টোর, মালিক, ইমেইল বা ফোন দিয়ে খুঁজুন। একসাথে সতর্কবার্তার জন্য বাছুন, অথবা পূর্ণ প্রোফাইলের জন্য একজনকে খুলুন।'));
      var state = { q: '', status: '', kyc: '', tier: '', page: 1, items: [], total: 0 };
      function load() {
        loading(el, h);
        A.api('/api/v1/admin/stores' + qs({ q: state.q, status: state.status, kyc: state.kyc,
          tier: state.tier, page: state.page, per_page: 20 }))
          .then(function (res) {
            var d = itemsOf(res); state.items = d.items; state.total = d.total; render();
          }).catch(function (e) { fail(el, h, e, load); });
      }
      function options(cur, vals) {
        return '<option value="">' + esc(L('All', 'সব')) + '</option>' + vals.map(function (v) {
          return '<option value="' + v + '"' + (cur === v ? ' selected' : '') + '>' + esc(v) + '</option>';
        }).join('');
      }
      function render() {
        var rows = state.items.map(function (s, i) {
          return '<tr><td><input type="checkbox" data-pick="' + esc(s.id) + '" aria-label="' +
            esc(L('Select seller', 'বিক্রেতা বাছুন')) + '"></td>' +
            '<td><button type="button" class="adm-btn adm-btn-ghost adm-btn-sm" data-open="' + i + '">' +
            esc(s.name || '—') + '</button><div class="adm-muted">' + esc(s.slug || '') + '</div></td>' +
            '<td>' + esc(s.owner_name || '—') + '<div class="adm-muted">' + esc(s.owner_email || '') + '</div></td>' +
            '<td class="adm-num">' + (s.rating != null ? esc(s.rating) : '—') + '</td>' +
            '<td class="adm-num">' + money(s.sales) + '</td>' +
            '<td>' + esc(s.tier || '—') + '</td>' +
            '<td class="adm-num">' + cnt(s.product_count) + '</td>' +
            '<td class="adm-num">' + cnt(s.order_count) + '</td>' +
            '<td>' + badge(s.kyc_status || 'none') + '</td>' +
            '<td>' + badge(s.status) + '</td><td>' + dt(s.created_at) + '</td></tr>';
        }).join('');
        el.innerHTML = '<div class="adm-page">' + h + '<div class="adm-panel">' +
          '<div class="adm-filterbar">' +
          '<input class="adm-input" type="search" data-q value="' + esc(state.q) + '" placeholder="' +
          esc(L('Store, owner, email or phone…', 'স্টোর, মালিক, ইমেইল বা ফোন…')) + '">' +
          '<select class="adm-select" data-status>' + options(state.status, ['active', 'pending', 'suspended']) + '</select>' +
          '<select class="adm-select" data-kyc>' + options(state.kyc, ['pending', 'under_review', 'approved', 'rejected', 'none']) + '</select>' +
          '<input class="adm-input" data-tier value="' + esc(state.tier) + '" placeholder="Tier" style="max-width:110px">' +
          '<button type="button" class="adm-btn adm-btn-secondary" data-csv>' + esc(L('Export CSV', 'CSV রপ্তানি')) + '</button>' +
          '<button type="button" class="adm-btn adm-btn-primary" data-bulk>' + esc(L('Bulk warning', 'একসাথে সতর্কবার্তা')) + '</button>' +
          '</div>' +
          (rows ? table([{ label: '' }, { label: L('Store', 'স্টোর') }, { label: L('Owner', 'মালিক') },
            { label: L('Rating', 'রেটিং'), num: 1 }, { label: L('Sales', 'বিক্রি'), num: 1 },
            { label: 'Tier' }, { label: L('Products', 'পণ্য'), num: 1 },
            { label: L('Orders', 'অর্ডার'), num: 1 }, { label: 'KYC' },
            { label: L('Status', 'অবস্থা') }, { label: L('Joined', 'যোগ দিয়েছেন') }], rows)
            : A.emptyState(L('No sellers match these filters.', 'এই ফিল্টারে কোনো বিক্রেতা মেলেনি।'))) +
          '<div data-pager></div></div></div>';
        pager(el, state.page, state.total, function (p) { state.page = p; load(); });
        var q = el.querySelector('[data-q]');
        q.addEventListener('input', A.debounce(function () {
          state.q = q.value.trim(); state.page = 1; load();
        }, 350));
        el.querySelector('[data-status]').addEventListener('change', function (e) {
          state.status = e.target.value; state.page = 1; load();
        });
        el.querySelector('[data-kyc]').addEventListener('change', function (e) {
          state.kyc = e.target.value; state.page = 1; load();
        });
        var tier = el.querySelector('[data-tier]');
        tier.addEventListener('change', function () {
          state.tier = tier.value.trim(); state.page = 1; load();
        });
        el.querySelectorAll('[data-open]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            profileTabs(el, state.items[Number(btn.getAttribute('data-open'))]);
          });
        });
        el.querySelector('[data-csv]').addEventListener('click', function () {
          csv('seller-accounts.csv', [['store', 'owner', 'email', 'rating', 'sales', 'tier',
            'products', 'orders', 'kyc', 'status', 'joined']].concat(state.items.map(function (s) {
            return [s.name, s.owner_name, s.owner_email, s.rating, s.sales, s.tier,
              s.product_count, s.order_count, s.kyc_status, s.status, s.created_at];
          })));
        });
        el.querySelector('[data-bulk]').addEventListener('click', function () {
          var ids = Array.prototype.map.call(
            el.querySelectorAll('[data-pick]:checked'),
            function (c) { return c.getAttribute('data-pick'); });
          if (!ids.length) { A.toast(L('Select at least one seller.', 'অন্তত একজন বিক্রেতা বাছুন।'), 'error'); return; }
          var reason = window.prompt(L('Warning reason (recorded for each seller):',
            'সতর্কবার্তার কারণ (প্রতিটি বিক্রেতার জন্য রেকর্ড হবে):'));
          if (!reason || !reason.trim()) return;
          A.confirmDialog({ title: L('Warn ' + ids.length + ' seller(s)?',
              ids.length + ' জন বিক্রেতাকে সতর্ক করবেন?'), body: reason,
            confirmLabel: L('Send warning', 'সতর্কবার্তা পাঠান') }).then(function (ok) {
            if (!ok) return;
            A.api('/api/v1/admin/stores/bulk-warning',
              { method: 'POST', body: { ids: ids, reason: reason.trim() } })
              .then(function (d) {
                A.toast(L('Warning recorded for ' + (d.warned_count || ids.length) + ' seller(s).',
                  (d.warned_count || ids.length) + ' জন বিক্রেতার জন্য সতর্কবার্তা রেকর্ড হয়েছে।'), 'success');
                load();
              }).catch(function (e) { A.toast(e.message || String(e), 'error'); });
          });
        });
      }
      load();
    }

    /* ---------- seller/health + seller/ranking ---------- */
    function statsView(kind) {
      return function (el) {
        var ranking = kind === 'ranking';
        var h = head(ranking ? L('Seller Ranking & Report', 'বিক্রেতা র‍্যাংক ও রিপোর্ট')
                             : L('Seller Account Health', 'বিক্রেতা অ্যাকাউন্টের অবস্থা'),
          ranking ? L('Sellers ranked by sales in the chosen period. Export the report as CSV.',
                      'বাছাই করা সময়ের বিক্রি অনুযায়ী বিক্রেতাদের র‍্যাংক। CSV হিসাবে রিপোর্ট নিন।')
                  : L('Cancellation, late shipping, returns, disputes and rating per seller.',
                      'প্রতি বিক্রেতার বাতিল, দেরিতে পাঠানো, ফেরত, বিরোধ ও রেটিং।'));
        var state = { q: '', from: '', to: '', page: 1, items: [], total: 0 };
        function load() {
          loading(el, h);
          A.api('/api/v1/admin/seller-' + kind + qs({ q: state.q, from: state.from,
            to: state.to, page: state.page, per_page: 20 }))
            .then(function (res) {
              var d = itemsOf(res); state.items = d.items; state.total = d.total; render();
            }).catch(function (e) { fail(el, h, e, load); });
        }
        function render() {
          var rows = state.items.map(function (s) {
            return '<tr>' + (ranking ? '<td class="adm-num">' + cnt(s.rank) + '</td>' : '') +
              '<td>' + esc(s.name) + '<div class="adm-muted">' + esc(s.owner_email || '') + '</div></td>' +
              '<td>' + badge(s.health) + '</td>' +
              '<td class="adm-num">' + cnt(s.orders) + '</td>' +
              '<td class="adm-num">' + money(s.sales) + '</td>' +
              '<td class="adm-num">' + money(s.commission) + '</td>' +
              '<td class="adm-num">' + pct(s.cancel_rate_percent) + '</td>' +
              '<td class="adm-num">' + pct(s.late_ship_rate_percent) + '</td>' +
              '<td class="adm-num">' + pct(s.return_rate_percent) + '</td>' +
              '<td class="adm-num">' + pct(s.dispute_rate_percent) + '</td>' +
              '<td class="adm-num">' + cnt(s.cod_failed) + '</td>' +
              '<td class="adm-num">' + (s.rating != null ? esc(Math.round(s.rating * 10) / 10) : '—') + '</td></tr>';
          }).join('');
          var cols = (ranking ? [{ label: L('Rank', 'র‍্যাংক'), num: 1 }] : []).concat([
            { label: L('Store', 'স্টোর') }, { label: L('Health', 'অবস্থা') },
            { label: L('Orders', 'অর্ডার'), num: 1 }, { label: L('Sales', 'বিক্রি'), num: 1 },
            { label: L('Commission', 'কমিশন'), num: 1 },
            { label: L('Cancel %', 'বাতিল %'), num: 1 },
            { label: L('Late ship %', 'দেরিতে পাঠানো %'), num: 1 },
            { label: L('Return %', 'ফেরত %'), num: 1 },
            { label: L('Dispute %', 'বিরোধ %'), num: 1 },
            { label: L('COD failed', 'COD ব্যর্থ'), num: 1 },
            { label: L('Rating', 'রেটিং'), num: 1 }]);
          el.innerHTML = '<div class="adm-page">' + h + '<div class="adm-panel">' +
            '<div class="adm-filterbar">' +
            '<input class="adm-input" type="search" data-q value="' + esc(state.q) + '" placeholder="' +
            esc(L('Search store or owner…', 'স্টোর বা মালিক খুঁজুন…')) + '">' +
            '<label>' + esc(L('From', 'থেকে')) + ' <input class="adm-input" type="date" data-from value="' + esc(state.from) + '"></label>' +
            '<label>' + esc(L('To', 'পর্যন্ত')) + ' <input class="adm-input" type="date" data-to value="' + esc(state.to) + '"></label>' +
            '<button type="button" class="adm-btn adm-btn-secondary" data-csv>' + esc(L('Export CSV', 'CSV রপ্তানি')) + '</button>' +
            '</div>' +
            (rows ? table(cols, rows)
              : A.emptyState(L('No sellers in this period.', 'এই সময়ে কোনো বিক্রেতা নেই।'))) +
            '<div data-pager></div></div></div>';
          pager(el, state.page, state.total, function (p) { state.page = p; load(); });
          var q = el.querySelector('[data-q]');
          q.addEventListener('input', A.debounce(function () {
            state.q = q.value.trim(); state.page = 1; load();
          }, 350));
          el.querySelector('[data-from]').addEventListener('change', function (e) {
            state.from = e.target.value; state.page = 1; load();
          });
          el.querySelector('[data-to]').addEventListener('change', function (e) {
            state.to = e.target.value; state.page = 1; load();
          });
          el.querySelector('[data-csv]').addEventListener('click', function () {
            csv('seller-' + kind + '.csv', [['rank', 'store', 'health', 'orders', 'sales',
              'commission', 'cancel_percent', 'late_ship_percent', 'return_percent',
              'dispute_percent', 'cod_failed', 'rating']].concat(state.items.map(function (s) {
              return [s.rank, s.name, s.health, s.orders, s.sales, s.commission,
                s.cancel_rate_percent, s.late_ship_rate_percent, s.return_rate_percent,
                s.dispute_rate_percent, s.cod_failed, s.rating];
            })));
          });
        }
        load();
      };
    }

    /* ---------- seller/commission-settings ---------- */
    function viewCommission(el) {
      var h = head(L('Seller Commission Settings', 'বিক্রেতা কমিশন সেটিংস'),
        L('Global rate plus per-seller and per-category overrides. Precedence: seller rule, then category rule, then global.',
          'সবার জন্য হার, তার উপর নির্দিষ্ট বিক্রেতা ও ক্যাটাগরির আলাদা হার। ক্রম: বিক্রেতার নিয়ম, তারপর ক্যাটাগরির নিয়ম, তারপর সবার হার।'));
      var state = { global: null, rules: [], stores: [] };
      function load() {
        loading(el, h);
        Promise.all([
          A.api('/api/v1/admin/seller-commission-rules'),
          A.api('/api/v1/admin/stores?page=1&per_page=100')
        ]).then(function (r) {
          state.global = r[0].global_rate_percent;
          state.rules = r[0].items || [];
          state.stores = itemsOf(r[1]).items;
          render();
        }).catch(function (e) { fail(el, h, e, load); });
      }
      function render() {
        var rows = state.rules.map(function (r) {
          return '<tr><td>' + badge(r.scope) + '</td><td>' + esc(r.scope_label || r.scope_id) +
            '<div class="adm-muted">' + esc(r.scope_id) + '</div></td>' +
            '<td class="adm-num">' + pct(r.rate_percent) + '</td>' +
            '<td>' + badge(r.status) + '</td><td>' + esc(r.note || '—') + '</td>' +
            '<td><div class="adm-actions">' +
            '<button type="button" class="adm-btn adm-btn-ghost adm-btn-sm" data-edit="' + esc(r.id) + '">' +
            esc(L('Edit', 'বদলান')) + '</button>' +
            '<button type="button" class="adm-btn adm-btn-danger adm-btn-sm" data-del="' + esc(r.id) + '">' +
            esc(L('Delete', 'মুছুন')) + '</button></div></td></tr>';
        }).join('');
        el.innerHTML = '<div class="adm-page">' + h +
          '<div class="adm-panel"><h3 class="adm-panel-title">' +
          esc(L('Global commission rate', 'সবার জন্য কমিশন হার')) + '</h3>' +
          '<div class="adm-filterbar"><label>' + esc(L('Rate %', 'হার %')) +
          ' <input class="adm-input" type="number" min="0" max="50" step="0.01" data-global value="' +
          esc(state.global == null ? '' : state.global) + '"></label>' +
          '<button type="button" class="adm-btn adm-btn-primary" data-save-global>' +
          esc(L('Save global rate', 'সবার হার সংরক্ষণ')) + '</button></div>' +
          '<p class="adm-muted">' + esc(L(
            'Changing the global rate affects derived commission figures for sellers without an override.',
            'সবার হার বদলালে আলাদা নিয়ম না থাকা বিক্রেতাদের কমিশন হিসাব বদলাবে।')) + '</p></div>' +
          '<div class="adm-panel" style="margin-top:16px"><h3 class="adm-panel-title">' +
          esc(L('Seller / category rules', 'বিক্রেতা / ক্যাটাগরির নিয়ম')) + '</h3>' +
          (rows ? table([{ label: L('Scope', 'পরিসর') }, { label: L('Seller / category', 'বিক্রেতা / ক্যাটাগরি') },
            { label: L('Rate', 'হার'), num: 1 }, { label: L('Status', 'অবস্থা') },
            { label: L('Note', 'নোট') }, { label: L('Actions', 'কাজ') }], rows)
            : A.emptyState(L('No override rules yet. The global rate applies to everyone.',
                'এখনো আলাদা নিয়ম নেই। সবার হারই সবার জন্য চলছে।'))) +
          '<h3 style="margin:18px 0 10px" data-form-title>' + esc(L('Add rule', 'নিয়ম যোগ করুন')) + '</h3>' +
          '<div class="adm-form-grid" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:14px">' +
          '<label>' + esc(L('Scope', 'পরিসর')) + '<select class="adm-select" data-f="scope">' +
          '<option value="seller">' + esc(L('Seller', 'বিক্রেতা')) + '</option>' +
          '<option value="category">' + esc(L('Category', 'ক্যাটাগরি')) + '</option></select></label>' +
          '<label data-store-wrap>' + esc(L('Seller', 'বিক্রেতা')) + '<select class="adm-select" data-f="store">' +
          state.stores.map(function (s) {
            return '<option value="' + esc(s.id) + '">' + esc(s.name) + '</option>';
          }).join('') + '</select></label>' +
          '<label data-cat-wrap hidden>' + esc(L('Category id', 'ক্যাটাগরি আইডি')) +
          '<input class="adm-input" data-f="category" placeholder="e.g. tech"></label>' +
          '<label>' + esc(L('Rate %', 'হার %')) +
          '<input class="adm-input" type="number" min="0" max="50" step="0.01" data-f="rate"></label>' +
          '<label>' + esc(L('Status', 'অবস্থা')) + '<select class="adm-select" data-f="status">' +
          '<option value="active">active</option><option value="inactive">inactive</option></select></label>' +
          '<label>' + esc(L('Note', 'নোট')) + '<input class="adm-input" data-f="note"></label>' +
          '</div><div class="adm-actions-row" style="margin-top:14px">' +
          '<button type="button" class="adm-btn adm-btn-primary" data-save-rule>' +
          esc(L('Save rule', 'নিয়ম সংরক্ষণ')) + '</button></div></div></div>';
        var editing = null;
        var scopeSel = el.querySelector('[data-f="scope"]');
        function syncScope() {
          var seller = scopeSel.value === 'seller';
          el.querySelector('[data-store-wrap]').hidden = !seller;
          el.querySelector('[data-cat-wrap]').hidden = seller;
        }
        scopeSel.addEventListener('change', syncScope); syncScope();
        el.querySelector('[data-save-global]').addEventListener('click', function () {
          var v = Number(el.querySelector('[data-global]').value);
          if (!isFinite(v) || v < 0 || v > 50) {
            A.toast(L('Rate must be between 0 and 50%.', 'হার ০ থেকে ৫০%-এর মধ্যে হতে হবে।'), 'error'); return;
          }
          A.api('/api/v1/admin/settings', { method: 'PUT',
            body: { seller_commission_percent: v, reason: 'seller commission settings' } })
            .then(function () { A.toast(L('Global rate saved.', 'সবার হার সংরক্ষণ হয়েছে।'), 'success'); load(); })
            .catch(function (e) { A.toast(e.message || String(e), 'error'); });
        });
        el.querySelectorAll('[data-edit]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            var r = state.rules.filter(function (x) { return x.id === btn.getAttribute('data-edit'); })[0];
            if (!r) return;
            editing = r.id;
            el.querySelector('[data-form-title]').textContent = L('Edit rule', 'নিয়ম বদলান');
            scopeSel.value = r.scope; syncScope();
            if (r.scope === 'seller') el.querySelector('[data-f="store"]').value = r.scope_id;
            else el.querySelector('[data-f="category"]').value = r.scope_id;
            el.querySelector('[data-f="rate"]').value = r.rate_percent;
            el.querySelector('[data-f="status"]').value = r.status;
            el.querySelector('[data-f="note"]').value = r.note || '';
          });
        });
        el.querySelectorAll('[data-del]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            A.confirmDialog({ title: L('Delete this commission rule?', 'এই কমিশন নিয়ম মুছবেন?'),
              body: L('The seller/category falls back to the next rate.', 'বিক্রেতা/ক্যাটাগরি পরের হারে ফিরে যাবে।'),
              confirmLabel: L('Delete', 'মুছুন'), danger: true }).then(function (ok) {
              if (!ok) return;
              A.api('/api/v1/admin/seller-commission-rules/' +
                encodeURIComponent(btn.getAttribute('data-del')), { method: 'DELETE' })
                .then(function () { A.toast(L('Rule deleted.', 'নিয়ম মোছা হয়েছে।'), 'success'); load(); })
                .catch(function (e) { A.toast(e.message || String(e), 'error'); });
            });
          });
        });
        el.querySelector('[data-save-rule]').addEventListener('click', function () {
          var scope = scopeSel.value;
          var scopeId = scope === 'seller'
            ? el.querySelector('[data-f="store"]').value
            : el.querySelector('[data-f="category"]').value.trim();
          var rate = Number(el.querySelector('[data-f="rate"]').value);
          if (!scopeId) { A.toast(L('Choose a seller or category.', 'বিক্রেতা বা ক্যাটাগরি বাছুন।'), 'error'); return; }
          if (!isFinite(rate) || rate < 0 || rate > 50) {
            A.toast(L('Rate must be between 0 and 50%.', 'হার ০ থেকে ৫০%-এর মধ্যে হতে হবে।'), 'error'); return;
          }
          var body = { scope: scope, scope_id: scopeId, rate_percent: rate,
            status: el.querySelector('[data-f="status"]').value,
            note: el.querySelector('[data-f="note"]').value.trim() || null };
          var req = editing
            ? A.api('/api/v1/admin/seller-commission-rules/' + encodeURIComponent(editing),
                { method: 'PUT', body: body })
            : A.api('/api/v1/admin/seller-commission-rules', { method: 'POST', body: body });
          req.then(function () { A.toast(L('Rule saved.', 'নিয়ম সংরক্ষণ হয়েছে।'), 'success'); load(); })
            .catch(function (e) { A.toast(e.message || String(e), 'error'); });
        });
      }
      load();
    }

    /* ---------- seller/withdrawals (same records as finance) ---------- */
    function viewWithdrawals(el) {
      var h = head(L('Seller Withdrawal Queue', 'বিক্রেতা উত্তোলনের তালিকা'),
        L('Seller payout requests in one place. Status changes are records only; no money moves until a payout rail is connected.',
          'বিক্রেতাদের পেআউট অনুরোধ এক জায়গায়। অবস্থা বদল শুধু রেকর্ড; পেআউট রেল সংযুক্ত না হওয়া পর্যন্ত টাকা নড়ে না।'));
      var state = { status: 'pending', page: 1, items: [], total: 0 };
      function load() {
        loading(el, h);
        A.api('/api/v1/admin/withdrawals' + qs({ status: state.status,
          page: state.page, per_page: 20 }))
          .then(function (res) {
            var d = itemsOf(res); state.items = d.items; state.total = d.total; render();
          }).catch(function (e) { fail(el, h, e, load); });
      }
      function render() {
        var rows = state.items.map(function (w) {
          var acts = '';
          if (w.status === 'pending') {
            acts = '<button type="button" class="adm-btn adm-btn-primary adm-btn-sm" data-w="completed" data-id="' +
              esc(w.id) + '">' + esc(L('Mark completed (manual)', 'সম্পন্ন চিহ্নিত করুন (ম্যানুয়াল)')) + '</button>' +
              '<button type="button" class="adm-btn adm-btn-danger adm-btn-sm" data-w="failed" data-id="' +
              esc(w.id) + '">' + esc(L('Mark failed', 'ব্যর্থ চিহ্নিত করুন')) + '</button>' +
              '<button type="button" class="adm-btn adm-btn-secondary adm-btn-sm" data-w="cancelled" data-id="' +
              esc(w.id) + '">' + esc(L('Cancel', 'বাতিল')) + '</button>';
          }
          return '<tr><td>' + esc(w.store_name || w.store_id || '—') + '</td>' +
            '<td class="adm-num">' + money(w.amount) + '</td>' +
            '<td>' + esc(w.method || '—') + '<div class="adm-muted">' +
            esc(w.payout_account_masked || '') + '</div></td>' +
            '<td>' + badge(w.status) + '</td><td>' + dt(w.created_at) + '</td>' +
            '<td><div class="adm-actions">' + acts + '</div></td></tr>';
        }).join('');
        el.innerHTML = '<div class="adm-page">' + h + '<div class="adm-panel">' +
          '<div class="adm-filterbar"><select class="adm-select" data-status>' +
          ['pending', 'completed', 'failed', 'cancelled'].map(function (v) {
            return '<option value="' + v + '"' + (state.status === v ? ' selected' : '') + '>' + v + '</option>';
          }).join('') + '</select></div>' +
          (rows ? table([{ label: L('Store', 'স্টোর') }, { label: L('Amount', 'পরিমাণ'), num: 1 },
            { label: L('Method', 'মাধ্যম') }, { label: L('Status', 'অবস্থা') },
            { label: L('Requested', 'অনুরোধ হয়েছে') }, { label: L('Actions', 'কাজ') }], rows)
            : A.emptyState(L('No withdrawals with this status.', 'এই অবস্থায় কোনো উত্তোলন নেই।'))) +
          '<div data-pager></div></div></div>';
        pager(el, state.page, state.total, function (p) { state.page = p; load(); });
        el.querySelector('[data-status]').addEventListener('change', function (e) {
          state.status = e.target.value; state.page = 1; load();
        });
        el.querySelectorAll('[data-w]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            var next = btn.getAttribute('data-w');
            A.confirmDialog({ title: L('Set withdrawal to ' + next + '?',
                'উত্তোলন ' + next + ' করবেন?'),
              body: next === 'completed'
                ? L('Only mark completed after paying manually outside the system.',
                    'সিস্টেমের বাইরে ম্যানুয়ালি টাকা দেওয়ার পরই সম্পন্ন চিহ্নিত করুন।')
                : L('This records a status only. No money moves.',
                    'এটি শুধু অবস্থা রেকর্ড করে। কোনো টাকা নড়ে না।'),
              confirmLabel: L('Confirm', 'নিশ্চিত করুন'), danger: next !== 'completed' })
              .then(function (ok) {
                if (!ok) return;
                A.api('/api/v1/admin/withdrawals/' + encodeURIComponent(btn.getAttribute('data-id')),
                  { method: 'PATCH', body: { status: next } })
                  .then(function () { A.toast(L('Withdrawal updated.', 'উত্তোলন আপডেট হয়েছে।'), 'success'); load(); })
                  .catch(function (e) { A.toast(e.message || String(e), 'error'); });
              });
          });
        });
      }
      load();
    }

    A.register('seller/overview', viewOverview);
    A.register('seller/accounts', viewAccounts);
    A.register('seller/health', statsView('health'));
    A.register('seller/ranking', statsView('ranking'));
    A.register('seller/commission-settings', viewCommission);
    A.register('seller/withdrawals', viewWithdrawals);
  }
  if (window.NookAdmin) boot(window.NookAdmin);
  else document.addEventListener('DOMContentLoaded', function () {
    if (window.NookAdmin) boot(window.NookAdmin);
  });
})();
