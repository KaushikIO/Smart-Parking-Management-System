-- =====================================================================
-- SmartPark database (MySQL 8.0.16 or newer - CHECK constraints are enforced)
--
-- Fresh install:   mysql -u root -p < database/schema.sql
--
-- This script is NON-DESTRUCTIVE: it uses CREATE ... IF NOT EXISTS and
-- INSERT IGNORE, so running it again never drops tables or deletes rows.
-- If you already have a smartpark database from the old version, read the
-- "UPGRADE AN EXISTING DATABASE" section at the bottom (run it by hand).
-- =====================================================================

CREATE DATABASE IF NOT EXISTS smartpark;
USE smartpark;

-- ---------------------------------------------------------------------
-- 1. rate_card : price per hour for each vehicle type
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS rate_card (
  vehicle_type  ENUM('Bike','Car','EV') NOT NULL,
  rate_per_hour DECIMAL(6,2) NOT NULL,
  PRIMARY KEY (vehicle_type),
  CONSTRAINT chk_rate_positive CHECK (rate_per_hour > 0)
);

-- ---------------------------------------------------------------------
-- 2. parking_slot : the 24 physical slots
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS parking_slot (
  slot_id   VARCHAR(8) NOT NULL,
  floor_no  INT NOT NULL,
  slot_type ENUM('Bike','Car','EV') NOT NULL,
  status    ENUM('FREE','OCCUPIED') NOT NULL DEFAULT 'FREE',
  PRIMARY KEY (slot_id),
  -- lets parking_ticket prove that a ticket's vehicle type matches its slot type
  UNIQUE KEY uq_slot_id_type (slot_id, slot_type),
  KEY idx_slot_lookup (slot_type, status),
  CONSTRAINT fk_slot_rate FOREIGN KEY (slot_type) REFERENCES rate_card (vehicle_type),
  CONSTRAINT chk_floor_positive CHECK (floor_no >= 1)
);

-- ---------------------------------------------------------------------
-- 3. parking_ticket : one row per parking session
--
-- active_plate / active_slot are generated columns that hold the plate or
-- slot ONLY while the ticket is ACTIVE (otherwise NULL). A UNIQUE index on
-- them means MySQL itself refuses a second ACTIVE ticket for the same
-- vehicle or the same slot (UNIQUE ignores NULLs), even if two requests
-- arrive at the same instant.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS parking_ticket (
  ticket_id    INT AUTO_INCREMENT,
  plate_no     VARCHAR(13) NOT NULL,
  vehicle_type ENUM('Bike','Car','EV') NOT NULL,
  slot_id      VARCHAR(8) NOT NULL,
  entry_time   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  exit_time    DATETIME NULL,
  fee          DECIMAL(8,2) NULL,
  pay_method   ENUM('UPI','Card','Cash') NULL,
  status       ENUM('ACTIVE','PAID') NOT NULL DEFAULT 'ACTIVE',
  active_plate VARCHAR(13) GENERATED ALWAYS AS (IF(status = 'ACTIVE', plate_no, NULL)) STORED,
  active_slot  VARCHAR(8)  GENERATED ALWAYS AS (IF(status = 'ACTIVE', slot_id,  NULL)) STORED,
  PRIMARY KEY (ticket_id),
  UNIQUE KEY uq_one_active_per_plate (active_plate),
  UNIQUE KEY uq_one_active_per_slot  (active_slot),
  KEY idx_ticket_plate  (plate_no),
  KEY idx_ticket_status (status, entry_time),
  KEY idx_ticket_slot   (slot_id),
  CONSTRAINT fk_ticket_slot_type FOREIGN KEY (slot_id, vehicle_type) REFERENCES parking_slot (slot_id, slot_type),
  CONSTRAINT fk_ticket_rate      FOREIGN KEY (vehicle_type) REFERENCES rate_card (vehicle_type),
  CONSTRAINT chk_plate_format    CHECK (plate_no REGEXP '^[A-Z0-9-]{4,12}$'),
  CONSTRAINT chk_fee_not_negative CHECK (fee IS NULL OR fee >= 0),
  CONSTRAINT chk_exit_after_entry CHECK (exit_time IS NULL OR exit_time >= entry_time),
  CONSTRAINT chk_ticket_state CHECK (
       (status = 'ACTIVE' AND exit_time IS NULL     AND fee IS NULL     AND pay_method IS NULL)
    OR (status = 'PAID'   AND exit_time IS NOT NULL AND fee IS NOT NULL AND pay_method IS NOT NULL)
  )
) AUTO_INCREMENT = 1001;

-- ---------------------------------------------------------------------
-- Reference data (safe to re-run: existing rows are left untouched)
-- ---------------------------------------------------------------------
INSERT IGNORE INTO rate_card (vehicle_type, rate_per_hour) VALUES
  ('Bike', 10), ('Car', 30), ('EV', 40);

INSERT IGNORE INTO parking_slot (slot_id, floor_no, slot_type) VALUES
  ('F1-01',1,'Bike'),('F1-02',1,'Bike'),('F1-03',1,'Bike'),('F1-04',1,'Bike'),
  ('F1-05',1,'Bike'),('F1-06',1,'Bike'),('F1-07',1,'Bike'),('F1-08',1,'Bike'),
  ('F2-01',2,'Car'),('F2-02',2,'Car'),('F2-03',2,'Car'),('F2-04',2,'Car'),
  ('F2-05',2,'Car'),('F2-06',2,'Car'),('F2-07',2,'Car'),('F2-08',2,'Car'),
  ('F3-01',3,'Car'),('F3-02',3,'Car'),('F3-03',3,'Car'),('F3-04',3,'Car'),
  ('F3-05',3,'Car'),('F3-06',3,'EV'),('F3-07',3,'EV'),('F3-08',3,'EV');


-- =====================================================================
-- SAMPLE QUERIES FOR THE REPORT / VIVA (commented out - copy and run)
-- =====================================================================
-- Free slots per floor
-- SELECT floor_no, COUNT(*) AS free_slots FROM parking_slot WHERE status = 'FREE' GROUP BY floor_no;
--
-- Revenue by vehicle type
-- SELECT vehicle_type, SUM(fee) AS revenue FROM parking_ticket WHERE status = 'PAID' GROUP BY vehicle_type;
--
-- Vehicles parked over 3 hours
-- SELECT plate_no, slot_id FROM parking_ticket
--  WHERE status = 'ACTIVE' AND TIMESTAMPDIFF(HOUR, entry_time, NOW()) > 3;
--
-- Most used slots
-- SELECT slot_id, COUNT(*) AS uses FROM parking_ticket GROUP BY slot_id ORDER BY uses DESC LIMIT 5;
--
-- Active tickets with current bill (JOIN)
-- SELECT t.ticket_id, t.plate_no, t.slot_id,
--        GREATEST(1, CEIL(TIMESTAMPDIFF(MINUTE, t.entry_time, NOW()) / 60)) * r.rate_per_hour AS bill_now
--   FROM parking_ticket t JOIN rate_card r ON r.vehicle_type = t.vehicle_type
--  WHERE t.status = 'ACTIVE';


-- =====================================================================
-- UPGRADE AN EXISTING DATABASE  (OLD smartpark tables WITHOUT the new
-- constraints).  Nothing below runs automatically - it is all commented.
--
--  1. Take a backup first:  mysqldump -u root -p smartpark > smartpark_backup.sql
--  2. Run the statements below one by one (or copy the block into MySQL
--     Workbench). They only ADD columns, indexes and constraints; no
--     row is deleted or changed. If a statement fails, your existing data
--     breaks that rule (for example two ACTIVE tickets for one plate) -
--     fix the data, then run the statement again.
--  3. Skip any statement that says the index / constraint already exists.
-- =====================================================================
-- ALTER TABLE parking_slot
--   ADD UNIQUE KEY uq_slot_id_type (slot_id, slot_type),
--   ADD KEY idx_slot_lookup (slot_type, status),
--   ADD CONSTRAINT chk_floor_positive CHECK (floor_no >= 1);
--
-- ALTER TABLE rate_card
--   ADD CONSTRAINT chk_rate_positive CHECK (rate_per_hour > 0);
--
-- ALTER TABLE parking_ticket
--   ADD COLUMN active_plate VARCHAR(13) GENERATED ALWAYS AS (IF(status = 'ACTIVE', plate_no, NULL)) STORED,
--   ADD COLUMN active_slot  VARCHAR(8)  GENERATED ALWAYS AS (IF(status = 'ACTIVE', slot_id,  NULL)) STORED,
--   ADD UNIQUE KEY uq_one_active_per_plate (active_plate),
--   ADD UNIQUE KEY uq_one_active_per_slot  (active_slot),
--   ADD KEY idx_ticket_plate  (plate_no),
--   ADD KEY idx_ticket_status (status, entry_time);
--
-- ALTER TABLE parking_ticket
--   ADD CONSTRAINT fk_ticket_slot_type FOREIGN KEY (slot_id, vehicle_type) REFERENCES parking_slot (slot_id, slot_type),
--   ADD CONSTRAINT chk_plate_format     CHECK (plate_no REGEXP '^[A-Z0-9-]{4,12}$'),
--   ADD CONSTRAINT chk_fee_not_negative CHECK (fee IS NULL OR fee >= 0),
--   ADD CONSTRAINT chk_exit_after_entry CHECK (exit_time IS NULL OR exit_time >= entry_time),
--   ADD CONSTRAINT chk_ticket_state CHECK (
--        (status = 'ACTIVE' AND exit_time IS NULL     AND fee IS NULL     AND pay_method IS NULL)
--     OR (status = 'PAID'   AND exit_time IS NOT NULL AND fee IS NOT NULL AND pay_method IS NOT NULL));
