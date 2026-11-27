// SmartPark frontend (plain JavaScript, no framework).
//
// How it works:
//   * The server owns all data. Every screen is drawn from one "state" object
//     (slots, tickets, rates) that is loaded from GET /api/state.
//   * Buttons call the API (park / pay / reset), then reload the state and redraw.
//   * Anything that comes from the database is escaped before it goes into HTML.
(() => {
  'use strict';

  // ------------------------------------------------------------------
  // Constants and state
  // ------------------------------------------------------------------
  const ICON = { Bike: '🏍️', Car: '🚗', EV: '⚡' };
  const TABS = ['dash', 'entry', 'exit', 'rec', 'sch'];
  const STATUS_VALUES = { slots: ['FREE', 'OCCUPIED'], tickets: ['ACTIVE', 'PAID'], rates: [] };
  const PLATE_PATTERN = /^[A-Z0-9-]{4,12}$/;
  const REFRESH_MS = 30000;

  const state = { slots: [], tickets: [], rates: [], clockOffset: 0 };
  let currentTab = 'dash';
  let selectedTicket = '';   // ticket shown on the Exit & Billing screen
  let lastReceipt = null;    // receipt of the payment just made
  let loaded = false;        // true once the first state load worked
  let busy = false;          // true while a park / pay request is running

  // ------------------------------------------------------------------
  // Small helpers
  // ------------------------------------------------------------------
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

  const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = value => String(value).replace(/[&<>"']/g, ch => ESCAPES[ch]);

  const inr = amount => '₹' + Number(amount).toLocaleString('en-IN');
  const fmtDate = ms => new Date(ms).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' });
  const fmtDuration = ms => {
    const minutes = Math.max(0, Math.floor(ms / 60000));
    return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  };

  // "Now" according to the server's clock, so billing previews match the database.
  const now = () => Date.now() + state.clockOffset;

  const activeTickets = () => state.tickets.filter(t => t.status === 'ACTIVE');
  const rateFor = type => {
    const rate = state.rates.find(r => r.vehicle_type === type);
    return rate ? Number(rate.rate_per_hour) : 0;
  };

  // Same rule as the database: max(1, ceil(whole minutes / 60)) x rate per hour.
  function billFor(ticket, atMs = now()) {
    const minutes = Math.max(0, Math.floor((atMs - ticket.entry_time) / 60000));
    const hours = Math.max(1, Math.ceil(minutes / 60));
    const rate = rateFor(ticket.vehicle_type);
    return { hours, rate, amount: hours * rate };
  }

  function normalizePlate(text) {
    return String(text).toUpperCase().replace(/\s+/g, '');
  }

  function toast(message, isError = false) {
    const el = $('#toast');
    el.textContent = message;
    el.className = 'show' + (isError ? ' bad' : '');
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => { el.className = ''; }, isError ? 4000 : 2600);
  }

  // ------------------------------------------------------------------
  // API
  // ------------------------------------------------------------------
  // Returns the JSON reply, or null after showing an error toast.
  async function api(path, body, { quiet = false } = {}) {
    try {
      const response = await fetch('/api/' + path, body ? {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      } : undefined);
      let data = null;
      try { data = await response.json(); } catch (_) { /* reply was not JSON */ }
      if (!response.ok) throw new Error((data && data.error) || `Server error (${response.status})`);
      return data;
    } catch (err) {
      if (!quiet) toast(err instanceof TypeError ? 'Cannot reach the server' : err.message, true);
      return null;
    }
  }

  async function loadState(quiet = false) {
    const data = await api('state', null, { quiet });
    if (!data) return false;
    state.slots = data.slots;
    state.tickets = data.tickets;
    state.rates = data.rates;
    if (data.server_time) state.clockOffset = data.server_time - Date.now();
    loaded = true;
    return true;
  }

  // ------------------------------------------------------------------
  // Dashboard
  // ------------------------------------------------------------------
  function slotTile(slot, ticket) {
    const icon = `<span class="ico" aria-hidden="true">${ICON[slot.slot_type] || ''}</span>`;
    if (!ticket) {
      return `<div class="slot f" title="${esc(slot.slot_id)} is free">${icon}
        <span class="id">${esc(slot.slot_id)}</span><span class="sub">Free</span>
        <span class="sub">${esc(slot.slot_type)}</span></div>`;
    }
    const label = `Bill ${ticket.plate_no} in slot ${slot.slot_id}`;
    return `<button type="button" class="slot o" data-ticket="${esc(ticket.ticket_id)}"
        title="${esc(label)}" aria-label="${esc(label)}">${icon}
        <span class="id">${esc(slot.slot_id)}</span><span class="sub">${esc(ticket.plate_no)}</span>
        <span class="sub">${fmtDuration(now() - ticket.entry_time)}</span></button>`;
  }

  function renderDashboard() {
    const slots = state.slots;
    const occupied = slots.filter(s => s.status === 'OCCUPIED').length;
    const percent = slots.length ? Math.round(occupied / slots.length * 100) : 0;

    const today = new Date(now()).toDateString();
    const paidToday = state.tickets.filter(t =>
      t.status === 'PAID' && t.exit_time && new Date(t.exit_time).toDateString() === today);
    const revenue = paidToday.reduce((sum, t) => sum + Number(t.fee), 0);

    const bySlot = new Map(activeTickets().map(t => [t.slot_id, t]));
    const floors = [...new Set(slots.map(s => s.floor_no))].sort((a, b) => a - b);

    const floorHtml = floors.map(floor => {
      const floorSlots = slots.filter(s => s.floor_no === floor);
      const used = floorSlots.filter(s => s.status === 'OCCUPIED').length;
      const width = Math.round(used / floorSlots.length * 100);
      return `<div class="floor-head"><h3>Floor ${floor}</h3><span>${used}/${floorSlots.length} occupied</span></div>
        <div class="bar"><div data-width="${width}"></div></div>
        <div class="grid">${floorSlots.map(s => slotTile(s, bySlot.get(s.slot_id))).join('')}</div>`;
    }).join('');

    const recent = state.tickets.slice(-6).reverse().map(t => `<tr>
        <td>${esc(t.ticket_id)}</td><td>${esc(t.plate_no)}</td><td>${esc(t.slot_id)}</td>
        <td>${fmtDate(t.entry_time)}</td>
        <td><span class="tag ${t.status === 'ACTIVE' ? 'a' : ''}">${esc(t.status)}</span></td></tr>`).join('');

    $('#dash').innerHTML = `
      <div class="stats">
        <div class="card stat"><span>Total slots</span><b>${slots.length}</b><small>${floors.length} floors</small></div>
        <div class="card stat occ"><span>Occupied</span><b>${occupied}</b><small>${percent}% occupancy</small></div>
        <div class="card stat avail"><span>Available</span><b>${slots.length - occupied}</b><small>ready for entry</small></div>
        <div class="card stat"><span>Revenue today</span><b>${inr(revenue)}</b><small>${paidToday.length} paid ticket(s)</small></div>
      </div>
      <div class="card">
        <div class="card-head">
          <h2>Live slot map</h2>
          <div class="legend"><span class="f"><i></i>Free</span><span class="o"><i></i>Occupied (click to bill)</span></div>
        </div>
        ${floorHtml}
      </div>
      <div class="card">
        <h2>Recent activity</h2>
        <div class="tw"><table>
          <thead><tr><th>Ticket</th><th>Vehicle</th><th>Slot</th><th>Entry</th><th>Status</th></tr></thead>
          <tbody>${recent || '<tr><td colspan="5" class="muted">No tickets yet.</td></tr>'}</tbody>
        </table></div>
      </div>`;

    // widths are set from script (not inline style) so the strict CSP stays valid
    $$('#dash .bar > div').forEach(bar => { bar.style.width = bar.dataset.width + '%'; });
  }

  // ------------------------------------------------------------------
  // Vehicle entry
  // ------------------------------------------------------------------
  function renderEntry() {
    const type = $('#vtype').value;
    const select = $('#vslot');
    const keep = select.value;
    const free = state.slots.filter(s => s.slot_type === type && s.status === 'FREE');

    select.innerHTML = '<option value="">Auto-assign nearest free slot</option>' +
      free.map(s => `<option value="${esc(s.slot_id)}">${esc(s.slot_id)} (floor ${s.floor_no})</option>`).join('');
    select.value = free.some(s => s.slot_id === keep) ? keep : '';

    $('#rateHint').textContent = `${inr(rateFor(type))}/hour, minimum 1 hour`;
    const slotHint = $('#slotHint');
    slotHint.textContent = free.length ? `${free.length} free ${type} slot(s)` : `No free ${type} slot right now`;
    slotHint.classList.toggle('warn', !free.length);
  }

  function setPlateError(message) {
    $('#plateError').textContent = message;
    $('#plate').classList.toggle('invalid', Boolean(message));
  }

  async function submitEntry(event) {
    event.preventDefault();
    if (busy) return;

    const plate = normalizePlate($('#plate').value);
    if (!PLATE_PATTERN.test(plate)) {
      setPlateError('Enter 4-12 letters, digits or hyphens, e.g. DL01AB1234');
      $('#plate').focus();
      return;
    }
    setPlateError('');

    const button = $('#goPark');
    busy = true;
    button.disabled = true;
    const label = button.textContent;
    button.textContent = 'Issuing ticket…';

    const ticket = await api('park', { plate, type: $('#vtype').value, slot_id: $('#vslot').value });

    busy = false;
    button.disabled = false;
    button.textContent = label;
    await loadState(); // refresh even after an error: the slot may have been taken meanwhile
    renderEntry();
    if (!ticket) return;

    const slot = state.slots.find(s => s.slot_id === ticket.slot_id);
    $('#ticketOut').innerHTML = `<div class="rc done">
      <div class="rc-title"><span>Ticket ${esc(ticket.ticket_id)}</span><span class="tag a">ACTIVE</span></div>
      <div class="line"><span>Vehicle</span><b>${esc(ticket.plate_no)} (${esc(ticket.vehicle_type)})</b></div>
      <div class="line"><span>Slot</span><b>${esc(ticket.slot_id)}${slot ? ` · floor ${slot.floor_no}` : ''}</b></div>
      <div class="line"><span>Entry</span><b>${fmtDate(ticket.entry_time)}</b></div>
      <div class="line"><span>Rate</span><b>${inr(rateFor(ticket.vehicle_type))}/hour, minimum 1 hour</b></div></div>`;
    $('#plate').value = '';
    $('#plate').focus();
    toast('Ticket issued · slot ' + ticket.slot_id);
  }

  // ------------------------------------------------------------------
  // Exit & billing
  // ------------------------------------------------------------------
  function renderExit() {
    const active = activeTickets();
    const select = $('#tsel');
    if (!active.some(t => t.ticket_id === selectedTicket)) selectedTicket = active.length ? active[0].ticket_id : '';

    select.disabled = !active.length;
    select.innerHTML = active.length
      ? active.map(t => `<option value="${esc(t.ticket_id)}">${esc(t.ticket_id)} · ${esc(t.plate_no)} · ${esc(t.slot_id)}</option>`).join('')
      : '<option value="">No active tickets</option>';
    select.value = selectedTicket;

    renderBill();
    renderReceipt();
  }

  function renderBill() {
    const ticket = activeTickets().find(t => t.ticket_id === selectedTicket);
    if (!ticket) {
      $('#billBox').innerHTML = '<p class="muted">No vehicles are currently parked.</p>';
      return;
    }
    const bill = billFor(ticket);
    $('#billBox').innerHTML = `
      <div class="bill"><span>Vehicle</span><b>${esc(ticket.plate_no)} (${esc(ticket.vehicle_type)})</b></div>
      <div class="bill"><span>Slot</span><b>${esc(ticket.slot_id)}</b></div>
      <div class="bill"><span>Entered</span><b>${fmtDate(ticket.entry_time)}</b></div>
      <div class="bill"><span>Duration</span><b>${fmtDuration(now() - ticket.entry_time)}</b></div>
      <div class="bill"><span>Billed hours × rate</span><b>${bill.hours} × ${inr(bill.rate)}</b></div>
      <div class="bill t"><span>Amount due</span><span>${inr(bill.amount)}</span></div>
      <p class="note">The final amount is calculated by the database at the moment of payment.</p>
      <p class="actions"><button type="button" class="btn p" data-action="pay">Collect payment &amp; release slot</button></p>`;
  }

  function renderReceipt() {
    const box = $('#receipt');
    if (!lastReceipt) { box.innerHTML = ''; return; }
    const r = lastReceipt;
    const rate = rateFor(r.vehicle_type);
    const billed = rate ? `${Math.round(r.fee / rate)} h × ${inr(rate)}` : '–';
    box.innerHTML = `<div class="rc done">
      <div class="rc-title"><span>Receipt ${esc(r.ticket_id)}</span><span class="tag">PAID</span></div>
      <div class="line"><span>Vehicle</span><b>${esc(r.plate_no)} (${esc(r.vehicle_type)})</b></div>
      <div class="line"><span>Slot released</span><b>${esc(r.slot_id)}</b></div>
      <div class="line"><span>In / Out</span><b>${fmtDate(r.entry_time)} → ${fmtDate(r.exit_time)}</b></div>
      <div class="line"><span>Parked for</span><b>${fmtDuration(r.exit_time - r.entry_time)}</b></div>
      <div class="line"><span>Billed</span><b>${billed}</b></div>
      <div class="line"><span>Paid via ${esc(r.pay_method)}</span><b>${inr(r.fee)}</b></div></div>`;
  }

  async function payTicket(button) {
    const ticket = activeTickets().find(t => t.ticket_id === selectedTicket);
    if (!ticket || busy) return;

    busy = true;
    button.disabled = true;
    button.textContent = 'Processing…';
    const paid = await api('pay', { ticket_id: ticket.ticket_id, method: $('#pay').value });
    busy = false;

    if (paid) {
      lastReceipt = paid;
      toast('Payment received · slot ' + paid.slot_id + ' is free');
    }
    await loadState(); // refresh even after an error (e.g. ticket already paid elsewhere)
    renderExit();
  }

  // ------------------------------------------------------------------
  // Records (search + status filter)
  // ------------------------------------------------------------------
  function syncStatusFilter() {
    const table = $('#tbl').value;
    const select = $('#statusFilter');
    const values = STATUS_VALUES[table];
    const keep = select.value;
    select.innerHTML = '<option value="">All</option>' + values.map(v => `<option>${v}</option>`).join('');
    select.value = values.includes(keep) ? keep : '';
    select.closest('.field').hidden = !values.length;
  }

  function renderRecords() {
    const table = $('#tbl').value;
    const query = $('#q').value.trim().toLowerCase();
    const status = $('#statusFilter').value;
    const all = state[table];

    // show times the way people read them; keep NULL visible as in the database
    const shown = all.map(row => {
      const copy = { ...row };
      if (table === 'tickets') {
        copy.entry_time = fmtDate(copy.entry_time);
        copy.exit_time = copy.exit_time ? fmtDate(copy.exit_time) : null;
      }
      return copy;
    });

    const rows = shown.filter(row =>
      (!status || row.status === status) &&
      (!query || Object.values(row).map(v => (v === null ? 'NULL' : v)).join(' ').toLowerCase().includes(query)));

    if (!rows.length) {
      $('#tbox').innerHTML = '<p class="empty">No matching rows.</p>';
      return;
    }

    const columns = Object.keys(rows[0]);
    const cell = (column, value) => {
      if (value === null) return '<td class="null">NULL</td>';
      if (column === 'status') {
        const hot = value === 'ACTIVE' || value === 'OCCUPIED';
        return `<td><span class="tag ${hot ? 'a' : ''}">${esc(value)}</span></td>`;
      }
      return `<td${typeof value === 'number' ? ' class="num"' : ''}>${esc(value)}</td>`;
    };
    $('#tbox').innerHTML = `<table>
      <thead><tr>${columns.map(c => `<th>${esc(c)}</th>`).join('')}</tr></thead>
      <tbody>${rows.map(r => `<tr>${columns.map(c => cell(c, r[c])).join('')}</tr>`).join('')}</tbody></table>
      <p class="table-note">${rows.length} of ${all.length} row(s)</p>`;
  }

  async function resetDatabase() {
    if (!confirm('Delete ALL tickets and restore the demo records? This cannot be undone.')) return;
    const result = await api('reset', { confirm: true });
    if (!result) return;
    selectedTicket = '';
    lastReceipt = null;
    await loadState();
    renderCurrent();
    toast('Database reset to demo data');
  }

  // ------------------------------------------------------------------
  // Navigation
  // ------------------------------------------------------------------
  function renderCurrent() {
    if (currentTab === 'dash') renderDashboard();
    else if (currentTab === 'entry') renderEntry();
    else if (currentTab === 'exit') renderExit();
    else if (currentTab === 'rec') { syncStatusFilter(); renderRecords(); }
  }

  function showTab(name) {
    currentTab = TABS.includes(name) ? name : 'dash';
    TABS.forEach(id => { $('#' + id).hidden = id !== currentTab; });
    $$('.main-nav button').forEach(button => {
      const on = button.dataset.tab === currentTab;
      button.classList.toggle('on', on);
      if (on) button.setAttribute('aria-current', 'page'); else button.removeAttribute('aria-current');
    });
    if (currentTab !== 'exit') lastReceipt = null;
    renderCurrent();
  }

  const tabFromHash = () => location.hash.replace('#', '');

  async function goTo(name) {
    await loadState();
    if (location.hash !== '#' + name) history.pushState(null, '', '#' + name);
    showTab(name);
  }

  function showOfflineMessage() {
    showTab('dash'); // draws the empty dashboard first; the message below replaces it
    $('#dash').innerHTML = `<div class="card"><h2>Cannot reach the server</h2>
      <p>Start the backend with <b>npm start</b> and open <b>http://localhost:3000</b> in your browser.</p>
      <p class="muted">If it is already running, check the terminal for a MySQL error.</p>
      <p class="actions"><button type="button" class="btn p" data-action="reload">Try again</button></p></div>`;
  }

  // ------------------------------------------------------------------
  // Event wiring
  // ------------------------------------------------------------------
  function bindEvents() {
    $$('.main-nav button').forEach(button => button.addEventListener('click', () => goTo(button.dataset.tab)));

    const onHashChange = async () => { await loadState(); showTab(tabFromHash()); };
    window.addEventListener('hashchange', onHashChange);
    window.addEventListener('popstate', onHashChange);

    // click an occupied slot on the map -> open it on Exit & Billing
    $('#dash').addEventListener('click', event => {
      const slot = event.target.closest('[data-ticket]');
      if (slot) { selectedTicket = slot.dataset.ticket; goTo('exit'); }
      if (event.target.closest('[data-action="reload"]')) location.reload();
    });

    $('#entryForm').addEventListener('submit', submitEntry);
    $('#vtype').addEventListener('change', renderEntry);
    $('#plate').addEventListener('input', () => setPlateError(''));

    $('#tsel').addEventListener('change', event => {
      selectedTicket = event.target.value;
      lastReceipt = null;
      renderExit();
    });
    $('#billBox').addEventListener('click', event => {
      const button = event.target.closest('[data-action="pay"]');
      if (button) payTicket(button);
    });

    $('#tbl').addEventListener('change', () => { syncStatusFilter(); renderRecords(); });
    $('#statusFilter').addEventListener('change', renderRecords);
    $('#q').addEventListener('input', renderRecords);
    $('#reset').addEventListener('click', resetDatabase);
  }

  // Keep times, bills and the slot map fresh while the page stays open.
  function startAutoRefresh() {
    setInterval(async () => {
      if (document.hidden || busy || !loaded) return;
      const before = activeTickets().map(t => t.ticket_id).join();
      if (!await loadState(true)) return;
      if (currentTab === 'exit' && before === activeTickets().map(t => t.ticket_id).join()) renderBill();
      else if (currentTab !== 'entry') renderCurrent();
    }, REFRESH_MS);
  }

  async function init() {
    bindEvents();
    if (await loadState()) showTab(tabFromHash());
    else showOfflineMessage();
    startAutoRefresh();
  }

  init();
})();
