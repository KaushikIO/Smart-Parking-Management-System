// SmartPark backend: Express REST API on top of MySQL.
//
//   GET  /api/state  -> slots, tickets, rates (everything the UI needs)
//   POST /api/park   -> vehicle entry   (transaction: INSERT ticket + UPDATE slot)
//   POST /api/pay    -> exit & payment  (transaction: UPDATE ticket + UPDATE slot)
//   POST /api/reset  -> restore demo data
const path = require('path');
const express = require('express');
const mysql = require('mysql2/promise');
const config = require('./config');

const VEHICLE_TYPES = ['Bike', 'Car', 'EV'];
const PAY_METHODS = ['UPI', 'Card', 'Cash'];
const PLATE_PATTERN = /^[A-Z0-9-]{4,12}$/;
const SLOT_PATTERN = /^F\d-\d{2}$/;
const TICKET_PATTERN = /^T?(\d{1,10})$/;

// ---------------------------------------------------------------------
// Database connection pool (one pool shared by every request)
// ---------------------------------------------------------------------
const pool = mysql.createPool({
  ...config.db,
  decimalNumbers: true,       // DECIMAL columns arrive as numbers, not strings
  waitForConnections: true,
  connectionLimit: 10,
  enableKeepAlive: true,
});

// ---------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------
const httpError = (status, message) => Object.assign(new Error(message), { status });

// Run fn(connection) inside a transaction. Commits on success, rolls back on
// any error, always returns the connection to the pool. A deadlock (two
// requests locking rows in opposite order) is retried once.
async function withTransaction(fn) {
  for (let attempt = 1; ; attempt++) {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const result = await fn(conn);
      await conn.commit();
      return result;
    } catch (err) {
      await conn.rollback().catch(() => {});
      if (err.code === 'ER_LOCK_DEADLOCK' && attempt < 2) continue;
      throw err;
    } finally {
      conn.release();
    }
  }
}

// Ticket rows shaped for the frontend: id shown as "T1001", times as epoch ms.
const TICKET_SELECT = `
  SELECT CONCAT('T', ticket_id) AS ticket_id, plate_no, vehicle_type, slot_id,
         UNIX_TIMESTAMP(entry_time) * 1000 AS entry_time,
         UNIX_TIMESTAMP(exit_time)  * 1000 AS exit_time,
         fee, pay_method, status
    FROM parking_ticket`;

async function fetchTicket(db, id) {
  const [rows] = await db.query(`${TICKET_SELECT} WHERE ticket_id = ?`, [id]);
  return rows[0];
}

// Wrap an async route so any thrown error reaches the error middleware.
const route = fn => (req, res, next) => fn(req, res).catch(next);

// ---------------------------------------------------------------------
// Input validation (never trust the browser)
// ---------------------------------------------------------------------
function readParkInput(body) {
  const plate = String(body.plate ?? '').toUpperCase().replace(/\s+/g, '');
  if (!PLATE_PATTERN.test(plate)) {
    throw httpError(400, 'Enter a valid registration number (4-12 letters, digits or hyphens)');
  }
  const type = body.type;
  if (!VEHICLE_TYPES.includes(type)) throw httpError(400, 'Invalid vehicle type');

  const slotId = body.slot_id ? String(body.slot_id).trim().toUpperCase() : null;
  if (slotId !== null && !SLOT_PATTERN.test(slotId)) throw httpError(400, 'Invalid slot id');

  return { plate, type, slotId };
}

function readPayInput(body) {
  const match = TICKET_PATTERN.exec(String(body.ticket_id ?? '').trim().toUpperCase());
  if (!match) throw httpError(400, 'Invalid ticket id');
  if (!PAY_METHODS.includes(body.method)) throw httpError(400, 'Invalid payment method');
  return { ticketId: Number(match[1]), method: body.method };
}

// ---------------------------------------------------------------------
// Express app
// ---------------------------------------------------------------------
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '10kb' }));

app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy':
      "default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
  });
  if (req.path.startsWith('/api/')) res.set('Cache-Control', 'no-store');
  next();
});

app.use(express.static(path.join(__dirname, 'public')));

// READ: full state. One transaction = one consistent snapshot of all tables.
app.get('/api/state', route(async (req, res) => {
  const state = await withTransaction(async conn => {
    const [slots] = await conn.query(
      'SELECT slot_id, floor_no, slot_type, status FROM parking_slot ORDER BY slot_id');
    const [tickets] = await conn.query(`${TICKET_SELECT} ORDER BY ticket_id`);
    const [rates] = await conn.query('SELECT vehicle_type, rate_per_hour FROM rate_card ORDER BY vehicle_type');
    const [[clock]] = await conn.query('SELECT UNIX_TIMESTAMP() * 1000 AS now_ms');
    return { slots, tickets, rates, server_time: Number(clock.now_ms) };
  });
  res.json(state);
}));

// CREATE: vehicle entry.
// Rules: one ACTIVE ticket per vehicle, one vehicle per slot, slot type must
// match the vehicle type. The transaction locks the chosen slot row, and the
// UNIQUE indexes on the ticket table are a second safety net in MySQL itself.
app.post('/api/park', route(async (req, res) => {
  const { plate, type, slotId } = readParkInput(req.body || {});

  const ticketId = await withTransaction(async conn => {
    const [dup] = await conn.query(
      "SELECT ticket_id FROM parking_ticket WHERE plate_no = ? AND status = 'ACTIVE' FOR UPDATE", [plate]);
    if (dup.length) throw httpError(409, 'This vehicle already has an active ticket');

    const wanted = slotId ? ' AND slot_id = ?' : '';
    const [free] = await conn.query(
      `SELECT slot_id FROM parking_slot
        WHERE status = 'FREE' AND slot_type = ?${wanted}
        ORDER BY slot_id LIMIT 1 FOR UPDATE`,
      slotId ? [type, slotId] : [type]);
    if (!free.length) {
      throw httpError(409, slotId
        ? `Slot ${slotId} is not free or is not a ${type} slot`
        : `No free ${type} slot available`);
    }

    // Claim the slot only if it is still FREE (guards against double allocation).
    const [claim] = await conn.query(
      "UPDATE parking_slot SET status = 'OCCUPIED' WHERE slot_id = ? AND status = 'FREE'", [free[0].slot_id]);
    if (claim.affectedRows !== 1) throw httpError(409, 'That slot was just taken. Please try again.');

    const [ins] = await conn.query(
      'INSERT INTO parking_ticket (plate_no, vehicle_type, slot_id) VALUES (?, ?, ?)',
      [plate, type, free[0].slot_id]);
    return ins.insertId;
  });

  res.status(201).json(await fetchTicket(pool, ticketId));
}));

// UPDATE: exit + payment. The fee is computed in SQL (JOIN on rate_card):
//   fee = max(1, ceil(minutes parked / 60)) x rate_per_hour
app.post('/api/pay', route(async (req, res) => {
  const { ticketId, method } = readPayInput(req.body || {});

  await withTransaction(async conn => {
    const [active] = await conn.query(
      "SELECT slot_id FROM parking_ticket WHERE ticket_id = ? AND status = 'ACTIVE' FOR UPDATE", [ticketId]);
    if (!active.length) throw httpError(404, 'Ticket not found or already paid');

    const [paid] = await conn.query(
      `UPDATE parking_ticket t
         JOIN rate_card r ON r.vehicle_type = t.vehicle_type
          SET t.exit_time  = NOW(),
              t.fee        = GREATEST(1, CEIL(TIMESTAMPDIFF(MINUTE, t.entry_time, NOW()) / 60)) * r.rate_per_hour,
              t.pay_method = ?,
              t.status     = 'PAID'
        WHERE t.ticket_id = ? AND t.status = 'ACTIVE'`, [method, ticketId]);
    if (paid.affectedRows !== 1) throw httpError(409, 'Ticket was already paid');

    await conn.query("UPDATE parking_slot SET status = 'FREE' WHERE slot_id = ?", [active[0].slot_id]);
  });

  res.json(await fetchTicket(pool, ticketId));
}));

// RESET: restore the demo data. DESTRUCTIVE (deletes every ticket), so the
// request must explicitly say { "confirm": true }; the UI asks the user first.
const DEMO_TICKETS = [
  // id,  plate,        type,   slot,    minutes parked, still parked?
  [1001, 'DL01AB1234', 'Car',  'F2-01', 130, true],
  [1002, 'DL08CX9087', 'Bike', 'F1-02', 45,  true],
  [1003, 'UP16EV5521', 'EV',   'F3-06', 200, true],
  [1004, 'HR26DK4410', 'Car',  'F2-02', 300, false], // already paid: left 120 min ago, billed 3 h
];

async function seedDemo() {
  await withTransaction(async conn => {
    await conn.query('DELETE FROM parking_ticket');
    await conn.query("UPDATE parking_slot SET status = 'FREE'");
    for (const [id, plate, type, slot, minutes, stillParked] of DEMO_TICKETS) {
      if (stillParked) {
        await conn.query(
          `INSERT INTO parking_ticket (ticket_id, plate_no, vehicle_type, slot_id, entry_time)
           VALUES (?, ?, ?, ?, NOW() - INTERVAL ? MINUTE)`, [id, plate, type, slot, minutes]);
        await conn.query("UPDATE parking_slot SET status = 'OCCUPIED' WHERE slot_id = ?", [slot]);
      } else {
        await conn.query(
          `INSERT INTO parking_ticket
             (ticket_id, plate_no, vehicle_type, slot_id, entry_time, exit_time, fee, pay_method, status)
           SELECT ?, ?, ?, ?, NOW() - INTERVAL ? MINUTE, NOW() - INTERVAL 120 MINUTE,
                  3 * rate_per_hour, 'UPI', 'PAID'
             FROM rate_card WHERE vehicle_type = ?`, [id, plate, type, slot, minutes, type]);
      }
    }
  });
  // DDL cannot be part of a transaction, so the counter is set afterwards.
  await pool.query('ALTER TABLE parking_ticket AUTO_INCREMENT = 1005');
}

app.post('/api/reset', route(async (req, res) => {
  if (!req.body || req.body.confirm !== true) {
    throw httpError(400, 'Reset needs { "confirm": true } because it deletes all tickets');
  }
  await seedDemo();
  res.json({ ok: true });
}));

// ---------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------
app.use('/api', (req, res) => res.status(404).json({ error: 'Unknown API endpoint' }));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Request body is not valid JSON' });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Request body too large' });
  if (err.status && err.status < 500) return res.status(err.status).json({ error: err.message });

  // MySQL safety nets that fired because of a race the checks above could not see
  if (err.code === 'ER_DUP_ENTRY') {
    const msg = String(err.sqlMessage || '');
    if (msg.includes('uq_one_active_per_plate')) return res.status(409).json({ error: 'This vehicle already has an active ticket' });
    if (msg.includes('uq_one_active_per_slot')) return res.status(409).json({ error: 'That slot was just taken. Please try again.' });
    return res.status(409).json({ error: 'Duplicate record' });
  }
  if (err.code === 'ER_LOCK_DEADLOCK' || err.code === 'ER_LOCK_WAIT_TIMEOUT') {
    return res.status(503).json({ error: 'The system is busy. Please try again.' });
  }

  console.error(err);
  if (['ECONNREFUSED', 'PROTOCOL_CONNECTION_LOST', 'ETIMEDOUT'].includes(err.code)) {
    return res.status(503).json({ error: 'Database is not reachable' });
  }
  res.status(500).json({ error: 'Something went wrong on the server' });
});

// ---------------------------------------------------------------------
// Start-up
// ---------------------------------------------------------------------
async function start() {
  try {
    await pool.query('SELECT 1');
    const [[{ n }]] = await pool.query('SELECT COUNT(*) AS n FROM parking_ticket');
    if (!n) await seedDemo(); // brand-new database: add the demo vehicles once
  } catch (err) {
    const hint = {
      ER_ACCESS_DENIED_ERROR: 'Wrong DB_USER / DB_PASSWORD in .env',
      ER_BAD_DB_ERROR: 'Database does not exist - run database/schema.sql first',
      ER_NO_SUCH_TABLE: 'Tables are missing - run database/schema.sql first',
      ECONNREFUSED: 'MySQL is not running or DB_HOST / DB_PORT is wrong',
    }[err.code] || 'Check your .env settings and that database/schema.sql has been run';
    console.error(`Cannot use MySQL: ${hint}\n(${err.code || 'error'}: ${err.message})`);
    process.exit(1);
  }

  const server = app.listen(config.port, () => {
    console.log(`SmartPark running at http://localhost:${config.port}`);
  });
  server.on('error', err => {
    console.error(err.code === 'EADDRINUSE'
      ? `Port ${config.port} is already in use. Set another PORT in .env`
      : err.message);
    process.exit(1);
  });

  const shutdown = () => server.close(() => pool.end().finally(() => process.exit(0)));
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (require.main === module) start();

module.exports = { app, pool };
