/* Nook Affiliate Orders / Analytics / Leaderboard (additive,
   CEO 2026-12-14). Real backend data only; champion bonus is
   not decided yet (Demo) and ranking shows no money promise. */
(function () {
  function table(t, esc, cols, rows) {
    return '<div style="overflow-x:auto"><table class="af-table" style="width:100%;border-collapse:collapse">' +
      '<thead><tr>' + cols.map(function (c) {
        return '<th scope="col" style="text-align:left;padding:8px">' + esc(c) + '</th>';
      }).join('') + '</tr></thead><tbody>' + rows + '</tbody></table></div>';
  }
  function td(v) { return '<td style="padding:8px">' + v + '</td>'; }
  function errBox(ctx, err) {
    return '<p role="alert">' + ctx.esc(ctx.t(
      'This section could not load. Please refresh and try again.',
      'এই অংশটি লোড করা যায়নি। পেজ রিফ্রেশ করে আবার চেষ্টা করুন।')) +
      (err && err.message ? ' (' + ctx.esc(err.message) + ')' : '') + '</p>';
  }

  function renderOrders(container, ctx) {
    var t = ctx.t, esc = ctx.esc;
    container.innerHTML = '<p>' + esc(t('Loading...', 'লোড হচ্ছে...')) + '</p>';
    ctx.api('/api/v1/affiliate/orders').then(function (d) {
      if (!d.enrolled) {
        container.innerHTML = '<p>' + esc(t(
          'Register your interest first. Your referred orders will show here.',
          'আগে আগ্রহ নিবন্ধন করুন। আপনার রেফার করা অর্ডার এখানে দেখা যাবে।')) + '</p>';
        return;
      }
      var rows = (d.orders || []).map(function (o) {
        return '<tr>' + td(esc(o.order_number || '—')) + td(esc(o.order_status || '—')) +
          td(esc(ctx.money(o.order_total_taka))) +
          td(esc(ctx.money(o.commission_taka)) +
            (o.commission_statuses ? '<div>' + esc(o.commission_statuses) + '</div>' : '') +
            (o.bonus_taka ? '<div>+' + esc(ctx.money(o.bonus_taka)) + ' ' +
              esc(t('campaign bonus', 'ক্যাম্পেইন বোনাস')) + '</div>' : '')) +
          td(o.is_self_purchase ? esc(t('Own purchase (allowed)', 'নিজের কেনা (অনুমোদিত)')) : '—') +
          td(esc(String(o.created_at || '').slice(0, 10))) + '</tr>';
      }).join('');
      container.innerHTML = '<section aria-label="' + esc(t('Referred orders', 'রেফার করা অর্ডার')) + '">' +
        '<p>' + esc(t(
          'An order counts here as soon as it is placed through your link. Commission stays pending until delivery and the return period pass, then it becomes approved.',
          'আপনার লিংক দিয়ে অর্ডার দিলেই এখানে count হবে। ডেলিভারি ও ফেরতের সময় পার না হওয়া পর্যন্ত কমিশন pending থাকবে, তারপর approved হবে।')) + '</p>' +
        (rows ? table(t, esc, [t('Order', 'অর্ডার'), t('Status', 'স্ট্যাটাস'),
          t('Order total', 'অর্ডারের মোট'), t('Commission', 'কমিশন'),
          t('Note', 'নোট'), t('Date', 'তারিখ')], rows)
          : '<p>' + esc(t('No referred order yet.', 'এখনো কোনো রেফার করা অর্ডার নেই।')) + '</p>') +
        '</section>';
    }).catch(function (err) { container.innerHTML = errBox(ctx, err); });
  }

  function renderAnalytics(container, ctx) {
    var t = ctx.t, esc = ctx.esc;
    function load(days) {
      container.innerHTML = '<p>' + esc(t('Loading...', 'লোড হচ্ছে...')) + '</p>';
      ctx.api('/api/v1/affiliate/analytics?days=' + days).then(function (d) {
        if (!d.enrolled) {
          container.innerHTML = '<p>' + esc(t('Register your interest first.',
            'আগে আগ্রহ নিবন্ধন করুন।')) + '</p>';
          return;
        }
        var btns = [7, 30, 90].map(function (n) {
          return '<button type="button" class="af-btn" data-days="' + n + '"' +
            (n === d.days ? ' aria-pressed="true"' : '') + '>' + n + ' ' +
            esc(t('days', 'দিন')) + '</button>';
        }).join(' ');
        function list(title, items, fmt) {
          var rows = (items || []).map(fmt).join('');
          return '<h3>' + esc(title) + '</h3>' + (rows
            ? '<ul>' + rows + '</ul>'
            : '<p>' + esc(t('No data yet.', 'এখনো কোনো তথ্য নেই।')) + '</p>');
        }
        container.innerHTML = '<section aria-label="' + esc(t('Analytics', 'অ্যানালিটিক্স')) + '">' +
          '<div>' + btns + '</div>' +
          '<ul>' +
          '<li>' + esc(t('Clicks', 'ক্লিক')) + ': <strong>' + esc(ctx.num(d.clicks)) + '</strong></li>' +
          '<li>' + esc(t('Orders', 'অর্ডার')) + ': <strong>' + esc(ctx.num(d.orders)) + '</strong></li>' +
          '<li>' + esc(t('Conversion rate', 'কনভার্সন রেট')) + ': <strong>' +
            esc(String(d.conversion_rate)) + '%</strong></li>' +
          '<li>' + esc(t('Sales', 'বিক্রি')) + ': <strong>' + esc(ctx.money(d.sales_taka)) + '</strong></li>' +
          '<li>' + esc(t('Earnings', 'আয়')) + ': <strong>' + esc(ctx.money(d.earnings_taka)) + '</strong></li></ul>' +
          list(t('By product', 'পণ্য অনুযায়ী'), d.by_product, function (r) {
            return '<li>' + esc(r.name || '—') + ' — ' + esc(ctx.num(r.orders)) + ' ' +
              esc(t('orders', 'অর্ডার')) + ' · ' + esc(ctx.money(r.commission_taka)) + '</li>';
          }) +
          list(t('By traffic source', 'ট্রাফিকের উৎস অনুযায়ী'), d.by_source, function (r) {
            return '<li>' + esc(r.source || 'direct') + ' — ' + esc(ctx.num(r.clicks)) + ' ' +
              esc(t('clicks', 'ক্লিক')) + '</li>';
          }) +
          list(t('By link', 'লিংক অনুযায়ী'), d.by_link, function (r) {
            var kind = r.product_id ? t('Product', 'পণ্য')
              : r.store_id ? t('Store', 'দোকান')
              : r.category_id ? t('Category', 'ক্যাটাগরি') : t('General', 'সাধারণ');
            return '<li>' + esc(r.code || '—') + ' (' + esc(kind) + ') — ' +
              esc(ctx.num(r.clicks)) + ' ' + esc(t('clicks', 'ক্লিক')) + ' · ' +
              esc(ctx.num(r.orders)) + ' ' + esc(t('orders', 'অর্ডার')) + '</li>';
          }) + '</section>';
        container.querySelectorAll('[data-days]').forEach(function (b) {
          b.addEventListener('click', function () { load(Number(b.getAttribute('data-days'))); });
        });
      }).catch(function (err) { container.innerHTML = errBox(ctx, err); });
    }
    load(30);
  }

  function renderLeaderboard(container, ctx) {
    var t = ctx.t, esc = ctx.esc;
    function load(period) {
      container.innerHTML = '<p>' + esc(t('Loading...', 'লোড হচ্ছে...')) + '</p>';
      ctx.api('/api/v1/affiliate/leaderboard?period=' + period).then(function (d) {
        var btns = [['weekly', t('Weekly', 'সাপ্তাহিক')], ['monthly', t('Monthly', 'মাসিক')],
          ['all', t('All time', 'সব সময়')]].map(function (p) {
          return '<button type="button" class="af-btn" data-period="' + p[0] + '"' +
            (p[0] === d.period ? ' aria-pressed="true"' : '') + '>' + esc(p[1]) + '</button>';
        }).join(' ');
        var rows = (d.leaderboard || []).map(function (r) {
          return '<tr' + (r.is_me ? ' style="font-weight:700"' : '') + '>' +
            td(esc(String(r.rank))) +
            td(esc(r.name || '—') + (r.is_me ? ' (' + esc(t('You', 'আপনি')) + ')' : '')) +
            td(esc(ctx.num(r.clicks))) + td(esc(ctx.num(r.orders))) +
            td(esc(ctx.money(r.sales_taka))) + '</tr>';
        }).join('');
        container.innerHTML = '<section aria-label="' + esc(t('Leaderboard', 'লিডারবোর্ড')) + '">' +
          '<div>' + btns + '</div>' +
          '<p>' + esc(t(d.notice_en, d.notice_bn)) + '</p>' +
          (rows ? table(t, esc, [t('Rank', 'র‍্যাংক'), t('Affiliate', 'অ্যাফিলিয়েট'),
            t('Clicks', 'ক্লিক'), t('Orders', 'অর্ডার'), t('Sales', 'বিক্রি')], rows)
            : '<p>' + esc(t('No ranking yet.', 'এখনো কোনো র‍্যাংকিং নেই।')) + '</p>') +
          '</section>';
        container.querySelectorAll('[data-period]').forEach(function (b) {
          b.addEventListener('click', function () { load(b.getAttribute('data-period')); });
        });
      }).catch(function (err) { container.innerHTML = errBox(ctx, err); });
    }
    load('monthly');
  }

  if (window.NookAffiliate) {
    window.NookAffiliate.registerSection('orders', renderOrders);
    window.NookAffiliate.registerSection('analytics', renderAnalytics);
    window.NookAffiliate.registerSection('leaderboard', renderLeaderboard);
  }
})();
