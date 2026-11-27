# SmartPark – Project Guide (for the viva)

## 1. What the project does
A parking lot manager. Staff register a vehicle entering (a slot is allocated and a ticket is issued), and when it leaves the system calculates the fee, records payment and frees the slot. A dashboard shows occupancy and revenue.

## 2. Three layers
| Layer | Files | Job |
|---|---|---|
| Frontend | `public/index.html`, `css/style.css`, `js/app.js` | Shows the 5 screens, sends requests, never touches the database directly |
| Backend | `server.js`, `config.js` | Express API. Validates input, runs SQL in transactions |
| Database | MySQL, `database/schema.sql` | Stores data and enforces the rules |

Flow: browser → `fetch('/api/...')` → Express → SQL on MySQL → JSON back → page redraws.

## 3. The five screens
1. **Dashboard** – totals, occupancy %, revenue today, slot map per floor (click an occupied slot to bill it).
2. **Vehicle Entry** – plate, type, slot (or auto-assign) → ticket.
3. **Exit & Billing** – choose active ticket, payment method (UPI/Card/Cash) → receipt.
4. **Records** – view the 3 tables, search text, filter by status.
5. **DB Schema** – DDL, relationships, sample queries.

## 4. The database (3 tables)
- **rate_card** (PK `vehicle_type`): price per hour.
- **parking_slot** (PK `slot_id`): floor, type, status FREE/OCCUPIED. FK `slot_type` → rate_card.
- **parking_ticket** (PK `ticket_id`): plate, type, slot, entry/exit time, fee, payment method, status ACTIVE/PAID. FKs to parking_slot and rate_card.

Relationships: rate_card 1:N parking_slot, rate_card 1:N parking_ticket, parking_slot 1:N parking_ticket (many tickets over time, one ACTIVE at once).

Integrity rules in MySQL itself:
- **Composite FK** `(slot_id, vehicle_type)` → `parking_slot(slot_id, slot_type)`: a Car cannot hold a Bike slot.
- **UNIQUE on generated columns** `active_plate`, `active_slot`: they equal plate/slot only while status is ACTIVE, otherwise NULL (UNIQUE ignores NULL). So MySQL refuses two active tickets for one vehicle or one slot.
- **CHECK** constraints: positive rate, non-negative fee, exit after entry, and PAID tickets must have exit time + fee + method (ACTIVE must not).
- **Indexes** on slot lookup and ticket plate/status for fast searches.

Viva note: `parking_ticket.vehicle_type` is derivable from the slot's type, so strictly it is redundant. It was kept from the original design; the composite FK guarantees the two never disagree.

## 5. Main workflows (transactions)
**Entry (`POST /api/park`)** – validate plate/type → `BEGIN` → check no ACTIVE ticket for the plate → `SELECT ... FOR UPDATE` a free slot of that type (locks the row) → `UPDATE` slot to OCCUPIED only `WHERE status='FREE'` → `INSERT` ticket → `COMMIT`. Any failure → `ROLLBACK`, so a slot can never be OCCUPIED without a ticket.

**Exit (`POST /api/pay`)** – `BEGIN` → lock the ACTIVE ticket → `UPDATE` with a JOIN to rate_card setting exit time, fee, method, status PAID → `UPDATE` slot to FREE → `COMMIT`.

**Fee formula (unchanged):** `GREATEST(1, CEIL(TIMESTAMPDIFF(MINUTE, entry_time, NOW())/60)) × rate_per_hour` – minimum 1 hour, every started hour is charged.

## 6. Why it is safe
- Every SQL statement uses `?` placeholders (parameterized), so SQL injection is not possible.
- The server re-validates everything (plate pattern, vehicle type, payment method, ids); the browser checks are only for convenience.
- Database password lives in `.env` (not in code, not in Git).
- All text from the database is HTML-escaped before display (prevents XSS); a Content-Security-Policy header blocks inline scripts.
- ACID: transactions give atomicity; row locks + UNIQUE indexes stop double allocation when two people act at the same time.

## 7. Likely viva questions
- *Why a transaction for entry?* Two writes (ticket + slot) must succeed or fail together.
- *How do you stop two cars getting one slot?* Row lock (`FOR UPDATE`), conditional update, and the UNIQUE index on `active_slot`.
- *Why is `fee` stored?* The bill is frozen at payment time even if rates change later.
- *Which normal form?* 3NF apart from the deliberate `vehicle_type` copy explained above.
