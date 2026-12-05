(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (d) => d ? new Date(d.replace(' ', 'T') + 'Z').toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '—';

  async function api(url, opts = {}) {
    const r = await fetch(url, { headers: { 'Content-Type': 'application/json' }, ...opts });
    if (r.status === 401) { location.href = '/login'; throw new Error('Logged out'); }
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || 'Request failed');
    return data;
  }

  let users = [], meId = null;
  api('/api/me').then(({ user }) => { meId = user.id; $('meName').textContent = user.full_name; render(); });
  $('logout').onclick = async () => { await fetch('/api/logout', { method: 'POST' }); location.href = '/'; };
  $('burger').onclick = () => $('side').classList.toggle('open');

  // ---- views ----
  document.querySelectorAll('.menu-item[data-view]').forEach(btn => btn.addEventListener('click', () => {
    document.querySelectorAll('.menu-item[data-view]').forEach(b => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.view').forEach(v => v.classList.toggle('active', v.id === btn.dataset.view));
    $('side').classList.remove('open');
    if (btn.dataset.view === 'camsView') loadCams();
  }));

  // ---- camera database ----
  const num = (v) => Number(v || 0).toLocaleString();
  async function loadCams() {
    const st = await api('/api/admin/cameras/status');
    $('c-total').textContent = num(st.total);
    for (const k of ['flock', 'genlogs', 'other']) $('c-' + k).textContent = num(st.kinds[k]);
    $('c-regions').textContent = `${st.regionsOk}/${st.regionsTotal}`;
    $('c-hours').textContent = st.syncHours;
    $('c-state').innerHTML = !st.enabled ? 'Automatic sync is off (SYNC_ENABLED=false)'
      : st.running ? `<span class="spin"></span>Syncing ${esc(st.current || '')}…`
      : st.ready ? '✅ Map is using our database' : '⏳ Database is still loading; map uses live OpenStreetMap';
    const ff = st.findingflock || {};
    $('ff-state').innerHTML = !ff.enabled ? 'Disabled (FINDINGFLOCK_ENABLED=false)'
      : ff.running ? '<span class="spin"></span>Downloading and importing…'
      : (ff.lastOk ? `✅ ${num(ff.count)} cameras · imported ${fmt(ff.lastOk.replace('T', ' ').replace(/\.\d+Z$/, ''))}` : 'Not imported yet')
        + (ff.info ? ` · ${ff.info.mb} MB, zoom ${ff.info.maxZoom}, ${num(ff.info.tiles)} tiles` : '')
        + (ff.info && ff.info.props && ff.info.props.length ? `<br><span style="font-size:12px">Fields: ${esc(ff.info.props.join(', '))}</span>` : '')
        + (ff.error ? `<br><span style="color:#fca5a5">Last error: ${esc(ff.error)}</span>` : '');
    $('ffImport').disabled = !!ff.running;
    $('syncDue').disabled = $('syncAll').disabled = st.running;
    $('syncStop').style.display = st.running ? '' : 'none';
    $('regionRows').innerHTML = st.regions.map(r => `<tr>
      <td><b>${esc(r.region.replace('US-', ''))}</b></td>
      <td><span class="pill ${r.status === 'ok' ? 'active' : r.status === 'error' ? 'blocked' : 'user'}">${esc(r.status)}</span></td>
      <td>${num(r.count)}</td><td>${fmt(r.last_ok_at && r.last_ok_at.replace('T', ' ').replace(/\.\d+Z$/, ''))}</td>
      <td>${fmt(r.last_try_at && r.last_try_at.replace('T', ' ').replace(/\.\d+Z$/, ''))}</td>
      <td class="muted" style="white-space:normal;max-width:420px;font-size:12px">${esc(r.error || '')}</td></tr>`).join('');
    clearTimeout(camTimer);
    if ((st.running || (st.findingflock && st.findingflock.running)) && $('camsView').classList.contains('active')) camTimer = setTimeout(() => loadCams().catch(() => {}), 5000);
  }
  let camTimer = null;
  async function startSync(force) {
    if (force && !confirm('Re-download cameras for every state? This takes 10–30 minutes.')) return;
    await api('/api/admin/cameras/sync', { method: 'POST', body: JSON.stringify({ force }) });
    setTimeout(() => loadCams().catch(() => {}), 800);
  }
  $('syncDue').onclick = () => startSync(false).catch(e => alert(e.message));
  $('ffImport').onclick = () => api('/api/admin/cameras/import-ff', { method: 'POST' }).then(() => setTimeout(() => loadCams().catch(() => {}), 800)).catch(e => alert(e.message));
  $('syncAll').onclick = () => startSync(true).catch(e => alert(e.message));
  $('syncStop').onclick = () => api('/api/admin/cameras/stop', { method: 'POST' }).then(() => setTimeout(loadCams, 800)).catch(e => alert(e.message));

  async function load() {
    const [stats, list] = await Promise.all([api('/api/admin/stats'), api('/api/admin/users')]);
    for (const k of ['total', 'today', 'week', 'online', 'blocked']) $('s-' + k).textContent = Number(stats[k] || 0).toLocaleString();
    users = list.users;
    render();
  }

  function render() {
    const f = $('filter').value.trim().toLowerCase();
    const st = $('statusFilter').value;
    const rows = users.filter(u => (!st || u.status === st) &&
      (!f || [u.full_name, u.company, u.email, u.usdot, u.phone].join(' ').toLowerCase().includes(f)));
    if (!rows.length) { $('rows').innerHTML = '<tr><td colspan="13" class="empty">No users found</td></tr>'; return; }
    $('rows').innerHTML = rows.map(u => {
      const self = u.id === meId;
      const actions = self ? '<span class="muted">you</span>' : `
        <button class="btn ghost sm" data-act="${u.status === 'active' ? 'block' : 'unblock'}" data-id="${u.id}">${u.status === 'active' ? 'Block' : 'Unblock'}</button>
        <button class="btn ghost sm" data-act="${u.role === 'admin' ? 'demote' : 'promote'}" data-id="${u.id}">${u.role === 'admin' ? 'Make user' : 'Make admin'}</button>
        <button class="btn danger sm" data-act="delete" data-id="${u.id}">Delete</button>`;
      return `<tr>
        <td class="muted">${u.id}</td><td><b>${esc(u.full_name)}</b></td><td>${esc(u.company || '—')}</td>
        <td>${u.usdot ? `<a href="https://safer.fmcsa.dot.gov/query.asp?searchtype=ANY&query_type=queryCarrierSnapshot&query_param=USDOT&query_string=${encodeURIComponent(u.usdot)}" target="_blank" rel="noopener">${esc(u.usdot)}</a>` : '—'}</td>
        <td>${esc(u.fleet_size || '—')}</td>
        <td><a href="mailto:${esc(u.email)}">${esc(u.email)}</a></td><td>${esc(u.phone || '—')}</td>
        <td><span class="pill ${u.role}">${u.role}</span></td><td><span class="pill ${u.status}">${u.status}</span></td>
        <td>${fmt(u.created_at)}</td><td>${fmt(u.last_login_at)}</td><td>${u.login_count}</td>
        <td style="display:flex;gap:6px">${actions}</td></tr>`;
    }).join('');
  }

  $('rows').addEventListener('click', async (e) => {
    const b = e.target.closest('button[data-act]');
    if (!b) return;
    const id = b.dataset.id, act = b.dataset.act;
    const u = users.find(x => String(x.id) === id);
    try {
      if (act === 'delete') {
        if (!confirm(`Delete ${u.full_name} (${u.email})? This cannot be undone.`)) return;
        await api('/api/admin/users/' + id, { method: 'DELETE' });
      } else {
        const body = act === 'block' ? { status: 'blocked' } : act === 'unblock' ? { status: 'active' }
                   : act === 'promote' ? { role: 'admin' } : { role: 'user' };
        if (act === 'promote' && !confirm(`Give ${u.full_name} full admin access?`)) return;
        await api('/api/admin/users/' + id, { method: 'PATCH', body: JSON.stringify(body) });
      }
      await load();
    } catch (err) { alert(err.message); }
  });

  $('filter').addEventListener('input', render);
  $('statusFilter').addEventListener('change', render);
  $('refresh').onclick = load;
  load().catch(err => { $('rows').innerHTML = `<tr><td colspan="13" class="empty">${esc(err.message)}</td></tr>`; });
  setInterval(() => load().catch(() => {}), 60000);
})();
