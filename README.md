# SmartPark – Smart Parking Management System (DBMS Project)

Full-stack project: **HTML/CSS/JS frontend + Node.js/Express backend + MySQL 8 database**.

24 slots over 3 floors (F1: 8 Bike, F2: 8 Car, F3: 5 Car + 3 EV). Rates: Bike ₹10, Car ₹30, EV ₹40 per hour.

## Structure
```
SmartPark/
├── public/
│   ├── index.html        page structure (5 screens)
│   ├── css/style.css     styles (light + dark theme, responsive)
│   ├── js/app.js         frontend logic (vanilla JavaScript)
│   └── assets/           favicon / logo
├── database/schema.sql   tables, keys, constraints, slot data, sample queries
├── server.js             backend REST API (Express + mysql2)
├── config.js             reads settings from .env
├── .env.example          template for your settings (.env itself is NOT uploaded to Git)
├── package.json
├── README.md
└── PROJECT_GUIDE.md      plain-language explanation for the viva
```

## Setup (one time, Windows)
1. Install **Node.js LTS** (nodejs.org) and **MySQL 8.0.16 or newer** (MySQL Installer; MariaDB / old XAMPP are not supported).
2. Create the database. In Command Prompt, inside this folder:
   ```
   mysql -u root -p < database\schema.sql
   ```
   (In PowerShell use: `Get-Content database\schema.sql | mysql -u root -p`.)
   Or open `database/schema.sql` in MySQL Workbench and run it.
3. Create your settings file: copy `.env.example` to `.env` and put your MySQL password in `DB_PASSWORD`.
4. Install packages:
   ```
   npm install
   ```

## Run
```
npm start
```
Open **http://localhost:3000**. (Do not open index.html directly.)
On first start with an empty database the server adds four demo vehicles; **Reset database to demo data** on the Records page restores them (it asks for confirmation and deletes all tickets).

## Already have the old database?
`schema.sql` never drops anything, so running it is safe, but it will not change tables that already exist. The app still works with the old tables. To add the new integrity rules (unique active ticket per vehicle/slot, CHECK constraints, indexes), back up first (`mysqldump -u root -p smartpark > backup.sql`) and run the commented **UPGRADE** block at the bottom of `schema.sql` by hand.

## REST API
| Method | URL | What it does (SQL) |
|---|---|---|
| GET  | /api/state | SELECT slots, tickets, rates (one consistent snapshot) |
| POST | /api/park  | transaction: check duplicate, lock + claim a free slot, INSERT ticket |
| POST | /api/pay   | transaction: UPDATE ticket (fee via JOIN rate_card) + UPDATE slot to FREE |
| POST | /api/reset | transaction: DELETE tickets, reseed demo data. Body must be `{"confirm": true}` |

Fee = max(1, ceil(minutes / 60)) × rate_per_hour. Errors come back as `{ "error": "message" }` with 400 (bad input), 404, 409 (conflict, e.g. duplicate vehicle) or 5xx.

## Troubleshooting
- Start-up prints the likely cause: wrong password in `.env`, MySQL not running, or `schema.sql` not run.
- `ER_NOT_SUPPORTED_AUTH_MODE` on MySQL 8: run `ALTER USER 'root'@'localhost' IDENTIFIED WITH mysql_native_password BY 'your_password';`
- Port busy: set `PORT=4000` in `.env`.
- Never commit `.env`; `.gitignore` already excludes it and `node_modules`.
