let sqlite3;
try {
    sqlite3 = require('sqlite3').verbose();
} catch (e) {
    console.log('[DB] sqlite3 module not found or failed to load. This is fine if using Postgres.');
}
const { Pool } = require('pg');
const path = require('path');
const fs = require('fs');
const { AsyncLocalStorage } = require('async_hooks');

const asyncLocalStorage = new AsyncLocalStorage();

// ---- Manual .env loader (no dotenv package required) ----
// Reads KEY=VALUE pairs from .env in the project root and injects them
// into process.env only if not already set (so Render/Heroku env vars win).
try {
    const envPath = path.join(__dirname, '..', '.env');
    if (fs.existsSync(envPath)) {
        const lines = fs.readFileSync(envPath, 'utf8').split('\n');
        for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('#')) continue;
            const eqIdx = trimmed.indexOf('=');
            if (eqIdx === -1) continue;
            const key = trimmed.slice(0, eqIdx).trim();
            const val = trimmed.slice(eqIdx + 1).trim().replace(/^[\'"](.*)[\'"]$/, '$1');
            if (key && !(key in process.env)) {
                process.env[key] = val;
            }
        }
        console.log('[DB] Loaded .env file.');
    }
} catch (e) {
    console.log('[DB] Could not load .env file:', e.message);
}

// Load Config
let config = { dbType: 'sqlite' };
try {
    const baseDir = process.pkg ? process.cwd() : path.join(__dirname, '..');
    const configData = fs.readFileSync(path.join(baseDir, 'config/config.json'));
    config = JSON.parse(configData);
} catch (e) { 
    console.log('Config file not found or invalid, checking environment variables...');
}

// ---- Environment Variable Overrides (Neon / Render / Docker) ----
// DATABASE_URL takes top priority (Neon standard connection string)
if (process.env.DATABASE_URL) {
    config.dbType = 'postgres';
    config.postgres = { connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } };
    console.log('[DB] Using DATABASE_URL (Neon/Render Postgres mode).');
} else if (process.env.DB_TYPE) {
    config.dbType = process.env.DB_TYPE;
    if (config.dbType === 'postgres') {
        config.postgres = config.postgres || {};
        config.postgres.host = process.env.PGHOST || config.postgres.host;
        config.postgres.user = process.env.PGUSER || config.postgres.user;
        config.postgres.password = process.env.PGPASSWORD || config.postgres.password;
        config.postgres.database = process.env.PGDATABASE || config.postgres.database;
        config.postgres.port = process.env.PGPORT || config.postgres.port;
        // Default to SSL true for cloud (Neon/Render) unless explicitly disabled in config.json
        if (config.postgres.ssl !== false) {
            config.postgres.ssl = { rejectUnauthorized: false };
        }
    }
}

let db;
const CURRENT_VERSION = 218;

if (config.dbType === 'postgres') {
    const poolConfig = { ...config.postgres, max: 100, idleTimeoutMillis: 30000 };
    if (poolConfig.ssl !== false) {
        poolConfig.ssl = { rejectUnauthorized: false };
    }
    const pool = new Pool(poolConfig);
    
    async function execInSchema(schema, sql, params) {
        const safeSchema = /^[A-Za-z0-9_]+$/.test(schema) ? schema : 'public';
        const client = await pool.connect();
        try {
            await client.query(`BEGIN; SET LOCAL search_path TO "${safeSchema}", public;`);
            const res = await client.query(sql, params);
            await client.query('COMMIT');
            return res;
        } catch (err) {
            try { await client.query('ROLLBACK'); } catch (e) {}
            throw err;
        } finally {
            client.release();
        }
    }

    // Compatibility Wrapper for Postgres to mimic sqlite3 API
    db = {
        pool: pool,
        run: function(sql, params, callback) {
            if (typeof params === 'function') { callback = params; params = []; }
            const pgSql = translateSql(sql);
            const schema = asyncLocalStorage.getStore() || 'public';

            execInSchema(schema, pgSql, params)
                .then(res => {
                    const ctx = {
                        lastID: res.rows.length > 0 ? res.rows[0].id : null,
                        changes: res.rowCount
                    };
                    if (callback) asyncLocalStorage.run(schema, () => callback.call(ctx, null));
                })
                .catch(err => {
                    if (callback) asyncLocalStorage.run(schema, () => callback(err));
                });
        },
        get: function(sql, params, callback) {
            if (typeof params === 'function') { callback = params; params = []; }
            const schema = asyncLocalStorage.getStore() || 'public';

            execInSchema(schema, translateSql(sql), params)
                .then(res => {
                    if (callback) asyncLocalStorage.run(schema, () => callback(null, res.rows[0]));
                })
                .catch(err => {
                    if (callback) asyncLocalStorage.run(schema, () => callback(err));
                });
        },
        all: function(sql, params, callback) {
            if (typeof params === 'function') { callback = params; params = []; }
            const schema = asyncLocalStorage.getStore() || 'public';

            execInSchema(schema, translateSql(sql), params)
                .then(res => {
                    if (callback) asyncLocalStorage.run(schema, () => callback(null, res.rows));
                })
                .catch(err => {
                    if (callback) asyncLocalStorage.run(schema, () => callback(err));
                });
        },
        serialize: function(fn) { fn(); }, // Postgres is pool-based, serialize is dummy
        prepare: function(sql) {
            // Basic mimic for mt.run
            return {
                run: (params) => {
                    const schema = asyncLocalStorage.getStore() || 'public';
                    return execInSchema(schema, translateSql(sql), params);
                },
                finalize: () => {}
            };
        }
    };
    
    // Add create schema helper
    db.createCompanySchema = async function(prefix) {
        if (!prefix || !/^[A-Za-z0-9]+$/.test(prefix)) throw new Error('Invalid prefix format');
        const schemaName = 't_' + prefix.toLowerCase();
        
        const client = await pool.connect();
        try {
            await client.query(`CREATE SCHEMA IF NOT EXISTS "${schemaName}"`);
            // Run initialization in this new schema and WAIT for all tables to be created
            await new Promise((resolve, reject) => {
                asyncLocalStorage.run(schemaName, () => {
                    const p = initDb();
                    if (p && typeof p.then === 'function') {
                        p.then(resolve).catch(reject);
                    } else {
                        setTimeout(resolve, 1500); // fallback
                    }
                });
            });
        } finally {
            client.release();
        }
        return schemaName;
    };
    const _pgHost = (() => {
        try { return new URL(config.postgres?.connectionString).hostname; }
        catch(e) { return config.postgres?.host || process.env.PGHOST || 'neon'; }
    })();
    console.log('[DB] Using PostgreSQL database at', _pgHost);
    // Initialise tables on startup (function is hoisted, db is already assigned)
    setImmediate(() => initDb());
} else {
    // Guard: if sqlite3 failed to load (e.g. native compile error on Linux/Railway),
    // throw a clear error instead of crashing with a confusing TypeError.
    if (!sqlite3) {
        console.error('[DB] FATAL: sqlite3 native module is not available and no DATABASE_URL is set.');
        console.error('[DB] If you are deploying to a cloud host (Railway, Render, etc.), please set the DATABASE_URL environment variable to a PostgreSQL connection string (e.g. from Neon.tech).');
        process.exit(1);
    }
    const baseDir = process.pkg ? process.cwd() : path.join(__dirname, '..');
    const dataDir = path.join(baseDir, 'data');
    if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

    // ===== PER-COMPANY SQLite DATABASE FACTORY =====
    // Each company prefix gets its own isolated .db file.
    // e.g. prefix 'JOM' -> data/jomish_jom.db
    //      prefix 'public' -> data/jomish.db (legacy / default)
    const sqliteDbCache = new Map(); // prefix -> sqlite3.Database

    function openSqliteDb(prefix) {
        const safePrefix = (prefix || 'public').toLowerCase().replace(/[^a-z0-9]/g, '');
        if (sqliteDbCache.has(safePrefix)) return sqliteDbCache.get(safePrefix);

        // Use legacy filename for 'public' so existing data is not lost
        const dbFileName = (safePrefix === 'public')
            ? (config.sqlite?.dbName || 'jomish.db')
            : `jomish_${safePrefix}.db`;
        const dbPath = path.join(dataDir, dbFileName);

        // Bulletproof restore: apply staged restore file if present
        const restorePath = dbPath + '.restore';
        if (fs.existsSync(restorePath)) {
            try {
                console.log(`[STARTUP] Applying database restore for '${safePrefix}'...`);
                fs.copyFileSync(restorePath, dbPath);
                if (fs.existsSync(dbPath + '-wal')) fs.unlinkSync(dbPath + '-wal');
                if (fs.existsSync(dbPath + '-shm')) fs.unlinkSync(dbPath + '-shm');
                fs.unlinkSync(restorePath);
                console.log(`[STARTUP] Restore for '${safePrefix}' successful.`);
            } catch (e) {
                console.error(`[STARTUP] Failed to apply restore for '${safePrefix}':`, e.message);
            }
        }

        const sqliteInstance = new sqlite3.Database(dbPath, (err) => {
            if (err) { console.error(`FATAL: Could not open SQLite db for '${safePrefix}':`, err.message); process.exit(1); }
            console.log(`[DB] Opened SQLite database for '${safePrefix}' at ${dbPath}`);
        });

        // Performance & reliability PRAGMAs
        sqliteInstance.serialize(() => {
            sqliteInstance.run('PRAGMA journal_mode = WAL');
            sqliteInstance.run('PRAGMA busy_timeout = 15000');
            sqliteInstance.run('PRAGMA synchronous = NORMAL');
            sqliteInstance.run('PRAGMA cache_size = -32000');
            sqliteInstance.run('PRAGMA foreign_keys = ON');
            sqliteInstance.run('PRAGMA wal_autocheckpoint = 500');
            sqliteInstance.run('PRAGMA temp_store = MEMORY');
            sqliteInstance.run('PRAGMA mmap_size = 268435456');
            sqliteInstance.run('PRAGMA wal_checkpoint(TRUNCATE)', (err) => {
                if (!err) console.log(`[DB] WAL checkpoint complete for '${safePrefix}'.`);
            });
        });

        // Periodic WAL checkpoint
        setInterval(() => { sqliteInstance.run('PRAGMA wal_checkpoint(PASSIVE)'); }, 5 * 60 * 1000);

        sqliteInstance.dbPath = dbPath;
        sqliteDbCache.set(safePrefix, sqliteInstance);
        
        // Initialize/update schema for this database
        setImmediate(() => {
            asyncLocalStorage.run(safePrefix, () => initDb());
        });
        
        return sqliteInstance;
    }

    // Open the public/default db immediately so initDb() runs at startup
    openSqliteDb('public');

    // ===== PROXY: routes all db calls to the correct per-prefix SQLite =====
    // The active prefix comes from asyncLocalStorage (set by the middleware in server.js)
    db = new Proxy({}, {
        get(_, method) {
            if (method === 'asyncLocalStorage') return asyncLocalStorage;
            if (method === 'dbPath') {
                const prefix = asyncLocalStorage.getStore() || 'public';
                return openSqliteDb(prefix).dbPath;
            }
            if (method === '_sqliteDbCache') return sqliteDbCache;
            if (method === '_openSqliteDb') return openSqliteDb;
            if (method === 'createCompanySchema') {
                // Return the SQLite company provisioner function
                return async function(prefix) {
                    if (!prefix || !/^[A-Za-z0-9]+$/.test(prefix)) throw new Error('Invalid prefix format');
                    const safePrefix = prefix.toLowerCase();
                    const schemaName = 't_' + safePrefix;

                    // Open (or create) the company .db file â€” this registers it in sqliteDbCache
                    openSqliteDb(schemaName);

                    // Run initDb() and checkMigrations() within the context of the new company db
                    await new Promise((resolve, reject) => {
                        asyncLocalStorage.run(schemaName, () => {
                            try {
                                initDb();
                                // Give SQLite a moment to finish the serialize queue before resolving
                                setTimeout(resolve, 800);
                            } catch (e) {
                                reject(e);
                            }
                        });
                    });

                    console.log('[DB] SQLite schema provisioned for company prefix ' + prefix + ' -> data/jomish_t' + safePrefix + '.db');
                    return schemaName;
                };
            }
            return (...args) => {
                const prefix = asyncLocalStorage.getStore() || 'public';
                const activeDb = openSqliteDb(prefix);
                if (typeof activeDb[method] !== 'function') return undefined;
                
                const wrappedArgs = args.map(arg => {
                    if (typeof arg === 'function') {
                        return function(...cbArgs) {
                            return asyncLocalStorage.run(prefix, () => arg.apply(this, cbArgs));
                        };
                    }
                    return arg;
                });

                return activeDb[method](...wrappedArgs);
            };
        }
    });

    console.log(`[DB] SQLite multi-tenant mode active. Databases in: ${dataDir}/`);
}

// Convert '?' to '$1, $2' for Postgres
function translateSql(sql) {
    if (config.dbType !== 'postgres') return sql;
    let index = 1;
    let newSql = sql.replace(/\?/g, () => `$${index++}`);
    
    // Convert SQLite datetime functions to PostgreSQL equivalents
    // datetime('now') -> NOW()
    newSql = newSql.replace(/datetime\('now'\)/gi, 'NOW()');
    // datetime('now', '-N seconds/minutes/hours/days') -> NOW() - INTERVAL 'N seconds'
    newSql = newSql.replace(/datetime\('now',\s*'(-?\d+)\s+(\w+)'\)/gi, (_, n, unit) => `NOW() - INTERVAL '${Math.abs(parseInt(n))} ${unit}'`);
    // strftime('%Y-%m', col) -> TO_CHAR(col, 'YYYY-MM')
    newSql = newSql.replace(/strftime\('%Y-%m',\s*([^)]+)\)/gi, "TO_CHAR($1, 'YYYY-MM')");
    // strftime('%Y-%m-%d', col) -> TO_CHAR(col, 'YYYY-MM-DD')
    newSql = newSql.replace(/strftime\('%Y-%m-%d',\s*([^)]+)\)/gi, "TO_CHAR($1, 'YYYY-MM-DD')");
    // date('now') -> CURRENT_DATE
    newSql = newSql.replace(/date\('now'\)/gi, 'CURRENT_DATE');
    
    // Only append RETURNING id for tables that actually have a SERIAL id column
    // Tables WITHOUT id: roles_config, devices, app_settings, system_info
    const noIdTables = ['roles_config', 'devices', 'app_settings', 'system_info', 'onboarding_tokens'];
    const isInsert = newSql.trim().toUpperCase().startsWith('INSERT');
    const hasReturning = newSql.toUpperCase().includes('RETURNING');
    const targetsNoIdTable = noIdTables.some(t => newSql.toLowerCase().includes(t));
    
    if (isInsert && !hasReturning && !targetsNoIdTable) {
        newSql += ' RETURNING id';
    }
    return newSql;
}

// Unified Table Initialization
const schema = [
    `CREATE TABLE IF NOT EXISTS system_info (key TEXT PRIMARY KEY, value TEXT)`,
    `CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        first_name TEXT, last_name TEXT, email TEXT UNIQUE, phone TEXT, password TEXT,
        role TEXT, department TEXT, qr_hash TEXT,
        is_active INTEGER DEFAULT 1, user_code TEXT, username TEXT UNIQUE,
        photo_base64 TEXT, profile_color TEXT DEFAULT '#4F46E5',
        session_token TEXT, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        levels_in_charge TEXT,
        is_head_of_security INTEGER DEFAULT 0,
        photo_url TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS students (
        id SERIAL PRIMARY KEY,
        first_name TEXT, last_name TEXT, email TEXT UNIQUE, phone TEXT,
        grade TEXT, class_id INTEGER, gender TEXT, admission_number TEXT,
        student_id TEXT UNIQUE, lin TEXT, password_hash TEXT, qr_hash TEXT, barcode TEXT, fingerprint_id TEXT,
        uniform_expected REAL DEFAULT 0,
        photo_base64 TEXT, photo_url TEXT, parent_name TEXT, parent_phone TEXT, parent_email TEXT,
        status TEXT DEFAULT 'PENDING',  -- 'PENDING', 'ACTIVE', 'GRADUATED'
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS applications (
        id SERIAL PRIMARY KEY,
        student_id INTEGER,
        application_date TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        status TEXT DEFAULT 'PENDING', -- 'PENDING', 'APPROVED', 'REJECTED'
        reviewed_by INTEGER,
        fee_paid INTEGER DEFAULT 0
    )`,
    `CREATE TABLE IF NOT EXISTS fees (
        id SERIAL PRIMARY KEY,
        student_id INTEGER,
        amount REAL,
        fee_type TEXT,
        status TEXT DEFAULT 'UNPAID', -- 'UNPAID', 'PAID'
        paid_at TIMESTAMP,
        recorded_by INTEGER,
        term TEXT,
        year TEXT,
        source TEXT,
        reference_code TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS term_fees (
        id SERIAL PRIMARY KEY,
        term TEXT,
        year TEXT,
        amount REAL,
        uniform_amount REAL DEFAULT 0,
        UNIQUE(term, year)
    )`,
    `CREATE TABLE IF NOT EXISTS attendance_logs (
        id SERIAL PRIMARY KEY, 
        user_type TEXT, -- 'STUDENT' or 'STAFF'
        user_id INTEGER, 
        scan_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP, 
        scan_type TEXT, -- 'IN', 'OUT'
        status TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS roles_config (
        role_name TEXT PRIMARY KEY, 
        can_see_admin INTEGER DEFAULT 0,
        can_see_headteacher INTEGER DEFAULT 0,
        can_see_teacher INTEGER DEFAULT 0,
        can_see_accounts INTEGER DEFAULT 0,
        can_see_dos INTEGER DEFAULT 0
    )`,
    `CREATE TABLE IF NOT EXISTS devices (
        device_id TEXT PRIMARY KEY, device_name TEXT, device_type TEXT,
        ip_address TEXT, last_seen TIMESTAMP DEFAULT CURRENT_TIMESTAMP, status TEXT DEFAULT 'ONLINE',
        company_schema TEXT DEFAULT 'public'
    )`,
    `CREATE TABLE IF NOT EXISTS app_settings (setting_key TEXT PRIMARY KEY, setting_value TEXT)`,
    `CREATE TABLE IF NOT EXISTS companies (
        id SERIAL PRIMARY KEY, prefix TEXT UNIQUE, name TEXT,
        status TEXT DEFAULT 'ACTIVE', created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS onboarding_tokens (
        token TEXT PRIMARY KEY, company_prefix TEXT, company_name TEXT,
        business_email TEXT, expires_at TIMESTAMP, used INTEGER DEFAULT 0,
        levels_in_charge TEXT,
        is_head_of_security INTEGER DEFAULT 0,
        photo_url TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS subjects (
        id SERIAL PRIMARY KEY, name TEXT, code TEXT, level TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS marks (
        id SERIAL PRIMARY KEY, student_id INTEGER, subject_id INTEGER, teacher_id INTEGER,
        term TEXT, year TEXT, score REAL, grade TEXT, exam_photo_base64 TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS student_notes (
        id SERIAL PRIMARY KEY, student_id INTEGER, teacher_id INTEGER,
        note_text TEXT, status TEXT DEFAULT 'UNREAD',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS reports (
        id SERIAL PRIMARY KEY, student_id INTEGER, term TEXT, year TEXT,
        total_score REAL, average_score REAL, position INTEGER,
        pdf_path TEXT, signed_by_dos INTEGER DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS classes (
        id SERIAL PRIMARY KEY, name TEXT UNIQUE, grade_level TEXT, level_category TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS teacher_assignments (
        id SERIAL PRIMARY KEY, teacher_id INTEGER, class_id INTEGER, subject_id INTEGER,
        UNIQUE(teacher_id, class_id, subject_id)
    )`,
    `CREATE TABLE IF NOT EXISTS class_attendance (
        id SERIAL PRIMARY KEY, student_id INTEGER, class_id INTEGER, subject_id INTEGER,
        teacher_id INTEGER, date TEXT, status TEXT,
        UNIQUE(student_id, class_id, subject_id, date)
    )`,
    `CREATE TABLE IF NOT EXISTS school_events (
        id SERIAL PRIMARY KEY,
        title TEXT,
        event_date TEXT,
        event_type TEXT,
        description TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS passkey_credentials (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        cred_id TEXT NOT NULL UNIQUE,
        cred_json TEXT NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS school_timetable (
        id SERIAL PRIMARY KEY,
        teacher_id INTEGER,
        class_id INTEGER,
        subject_id INTEGER,
        day_of_week TEXT,
        start_minutes INTEGER,
        end_minutes INTEGER,
        room TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS student_gate_attendance (
        id SERIAL PRIMARY KEY,
        student_id INTEGER,
        class_id INTEGER,
        scan_date TEXT,
        scan_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        scan_type TEXT,
        scan_method TEXT,
        scanner_id TEXT,
        status TEXT DEFAULT 'PRESENT'
    )`,
    `CREATE TABLE IF NOT EXISTS parent_otps (
        id SERIAL PRIMARY KEY,
        phone TEXT,
        otp_code TEXT,
        expires_at TEXT,
        verified INTEGER DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS visitor_cards (
        id SERIAL PRIMARY KEY,
        card_code TEXT UNIQUE,
        barcode TEXT UNIQUE,
        visitor_name TEXT,
        visitor_phone TEXT,
        parent_phone TEXT,
        student_id INTEGER,
        purpose TEXT,
        valid_date TEXT,
        status TEXT DEFAULT 'ACTIVE',
        checked_in_at TIMESTAMP,
        checked_out_at TIMESTAMP,
        scanned_by_security INTEGER,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS security_scan_logs (
        id SERIAL PRIMARY KEY,
        barcode TEXT,
        entity_type TEXT,
        entity_id INTEGER,
        entity_name TEXT,
        action TEXT,
        reason TEXT,
        photo_verified INTEGER DEFAULT 1,
        security_user_id INTEGER,
        scanned_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS school_notices (
        id SERIAL PRIMARY KEY,
        title TEXT,
        body TEXT,
        target_role TEXT DEFAULT 'ALL',
        created_by TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS library_resources (
        id SERIAL PRIMARY KEY,
        title TEXT NOT NULL,
        category TEXT NOT NULL,
        subject TEXT,
        class_name TEXT DEFAULT 'ALL',
        level_category TEXT DEFAULT 'ALL',
        description TEXT,
        file_name TEXT,
        file_mime TEXT,
        file_data TEXT,
        external_url TEXT,
        uploaded_by TEXT,
        downloads INTEGER DEFAULT 0,
        share_code TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS lesson_notes (
        id SERIAL PRIMARY KEY,
        class_id INTEGER,
        subject_id INTEGER,
        teacher_id INTEGER,
        title TEXT NOT NULL,
        content TEXT,
        attachment_name TEXT,
        attachment_mime TEXT,
        attachment_data TEXT,
        external_url TEXT,
        share_code TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS school_posters (
        id SERIAL PRIMARY KEY,
        title TEXT NOT NULL,
        subtitle TEXT,
        image_url TEXT,
        image_data TEXT,
        target_url TEXT,
        is_active INTEGER DEFAULT 1,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS school_trips (
        id SERIAL PRIMARY KEY,
        title TEXT NOT NULL,
        destination TEXT,
        term TEXT DEFAULT 'Term 1',
        year TEXT DEFAULT '2026',
        trip_date TEXT,
        fee_amount REAL DEFAULT 0,
        class_id INTEGER,
        class_name TEXT DEFAULT 'ALL',
        notes TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS sms_logs (
        id SERIAL PRIMARY KEY,
        recipient_phone TEXT,
        message TEXT,
        category TEXT DEFAULT 'GENERAL',
        provider TEXT,
        status TEXT,
        provider_response TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS parent_accounts (
        id SERIAL PRIMARY KEY,
        email TEXT,
        phone TEXT,
        password_hash TEXT,
        parent_name TEXT,
        bot_chat_id TEXT,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS password_reset_tokens (
        id SERIAL PRIMARY KEY,
        account_type TEXT,
        email TEXT,
        phone TEXT,
        lin TEXT,
        token TEXT UNIQUE,
        code TEXT,
        delivery_channel TEXT DEFAULT 'EMAIL',
        expires_at TEXT,
        used INTEGER DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS bot_logs (
        id SERIAL PRIMARY KEY,
        recipient TEXT,
        channel TEXT DEFAULT 'bot-console',
        category TEXT DEFAULT 'OTP',
        code TEXT,
        message TEXT,
        provider TEXT,
        status TEXT,
        provider_response TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS class_subjects (
        id SERIAL PRIMARY KEY,
        class_id INTEGER NOT NULL,
        subject_id INTEGER NOT NULL,
        is_core INTEGER DEFAULT 0,
        UNIQUE(class_id, subject_id)
    )`,
    `CREATE TABLE IF NOT EXISTS student_subjects (
        id SERIAL PRIMARY KEY,
        student_id INTEGER NOT NULL,
        class_id INTEGER,
        subject_id INTEGER NOT NULL,
        is_core INTEGER DEFAULT 0,
        UNIQUE(student_id, subject_id)
    )`,
    `CREATE TABLE IF NOT EXISTS school_tests (
        id SERIAL PRIMARY KEY,
        title TEXT NOT NULL,
        subject TEXT,
        class_id INTEGER,
        class_name TEXT DEFAULT 'ALL',
        category TEXT DEFAULT 'TEST',
        instructions TEXT,
        questions_json TEXT,
        file_name TEXT,
        file_mime TEXT,
        file_data TEXT,
        external_url TEXT,
        due_date TEXT,
        duration_minutes INTEGER DEFAULT 45,
        created_by TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS test_submissions (
        id SERIAL PRIMARY KEY,
        test_id INTEGER NOT NULL,
        student_id INTEGER NOT NULL,
        answers_json TEXT,
        score REAL,
        max_score REAL,
        status TEXT DEFAULT 'SUBMITTED',
        teacher_feedback TEXT,
        submitted_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS media_assets (
        id SERIAL PRIMARY KEY,
        asset_key TEXT UNIQUE NOT NULL,
        folder TEXT DEFAULT 'general',
        file_name TEXT,
        mime_type TEXT,
        size_bytes INTEGER DEFAULT 0,
        data_base64 TEXT,
        storage_provider TEXT DEFAULT 'system-db',
        external_url TEXT,
        uploaded_by TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`
];

function initDb() {
    const currentSchema = (typeof asyncLocalStorage !== 'undefined' ? asyncLocalStorage.getStore() : null) || 'public';
    
    if (config.dbType === 'postgres') {
        // Return a Promise that resolves when ALL tables are created
        return new Promise((resolve) => {
            let i = 0;
            function nextTable() {
                if (i >= schema.length) {
                    checkMigrations();
                    resolve();
                    return;
                }
                db.run(schema[i++], [], (err) => {
                    if (err) console.error(`[DB Init Error]`, err.message);
                    nextTable();
                });
            }
            nextTable();
        });
    } else {
        db.serialize(() => {
            schema.forEach(sql => {
                let execSql = sql;
                execSql = execSql.replace(/SERIAL PRIMARY KEY/g, 'INTEGER PRIMARY KEY AUTOINCREMENT');
                execSql = execSql.replace(/TIMESTAMP/g, 'DATETIME');
                db.run(execSql);
            });
            checkMigrations();
        });
        return Promise.resolve();
    }
}

function checkMigrations() {
    db.get(`SELECT value FROM system_info WHERE key = 'version'`, (err, row) => {
        const v = row ? parseInt(row.value) : 0;
        if (v < CURRENT_VERSION) {
            console.log(`Migrating database from ${v} to ${CURRENT_VERSION}...`);
            runMigrations(v);
        }
    });
}

function runMigrations(fromVersion) {
    if (fromVersion < 201) {
        const seedRoles = [
            ['Admin', 1, 1, 1, 1, 1],
            ['Headteacher', 0, 1, 1, 0, 1],
            ['Teacher', 0, 0, 1, 0, 1],
            ['Accounts', 0, 0, 0, 1, 0],
            ['DOS', 0, 0, 1, 0, 1]
        ];
        db.run('ALTER TABLE roles_config ADD COLUMN can_see_admin INTEGER DEFAULT 0', [], () => {
            db.run('ALTER TABLE roles_config ADD COLUMN can_see_headteacher INTEGER DEFAULT 0', [], () => {
                db.run('ALTER TABLE roles_config ADD COLUMN can_see_teacher INTEGER DEFAULT 0', [], () => {
                    db.run('ALTER TABLE roles_config ADD COLUMN can_see_accounts INTEGER DEFAULT 0', [], () => {
                        db.run('ALTER TABLE roles_config ADD COLUMN can_see_dos INTEGER DEFAULT 0', [], () => {
                            seedRoles.forEach(r => db.run('INSERT INTO roles_config (role_name, can_see_admin, can_see_headteacher, can_see_teacher, can_see_accounts, can_see_dos) VALUES (?,?,?,?,?,?) ON CONFLICT(role_name) DO UPDATE SET can_see_dos = excluded.can_see_dos, can_see_admin = excluded.can_see_admin, can_see_headteacher = excluded.can_see_headteacher, can_see_teacher = excluded.can_see_teacher, can_see_accounts = excluded.can_see_accounts', r));
                        });
                    });
                });
            });
        });
        db.run('ALTER TABLE marks ADD COLUMN exam_photo_base64 TEXT', [], () => {}); // Safe addition
        db.run('ALTER TABLE fees ADD COLUMN term TEXT', [], () => {});
        db.run('ALTER TABLE fees ADD COLUMN year TEXT', [], () => {});
        db.run('ALTER TABLE fees ADD COLUMN source TEXT', [], () => {});
        db.run('INSERT INTO system_info (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', ["version", "201"]);
    }
    if (fromVersion < 202) {
        db.run('ALTER TABLE users ADD COLUMN levels_in_charge TEXT', [], () => {});
        db.run('ALTER TABLE onboarding_tokens ADD COLUMN levels_in_charge TEXT', [], () => {});
        db.run('ALTER TABLE classes ADD COLUMN level_category TEXT', [], () => {});
        db.run('INSERT INTO system_info (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', ["version", "202"]);
    }
    if (fromVersion < 207) {
        db.run('ALTER TABLE subjects ADD COLUMN level TEXT', [], () => {});
        db.run('ALTER TABLE subjects ADD COLUMN class_id INTEGER', [], () => {});
        db.run('INSERT INTO system_info (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', ["version", "207"]);
    }
    if (fromVersion < 208) {
        // Drop old unique constraints on name/code (Postgres syntax)
        // and replace with a composite unique on (name, level) so the same subject can be in multiple levels
        db.run('ALTER TABLE subjects DROP CONSTRAINT IF EXISTS subjects_name_key', [], () => {});
        db.run('ALTER TABLE subjects DROP CONSTRAINT IF EXISTS subjects_code_key', [], () => {});
        db.run('CREATE UNIQUE INDEX IF NOT EXISTS subjects_name_level_uidx ON subjects (name, level)', [], () => {});
        db.run('INSERT INTO system_info (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', ["version", "208"]);
    }
    if (fromVersion < 210) {
        db.run('ALTER TABLE students ADD COLUMN class_id INTEGER', [], () => {});
        db.run('ALTER TABLE students ADD COLUMN gender TEXT', [], () => {});
        db.run('ALTER TABLE students ADD COLUMN admission_number TEXT', [], () => {});
        db.run('ALTER TABLE students ADD COLUMN fingerprint_id TEXT', [], () => {});
        db.run('ALTER TABLE students ADD COLUMN uniform_expected REAL DEFAULT 0', [], () => {});
        db.run('ALTER TABLE term_fees ADD COLUMN uniform_amount REAL DEFAULT 0', [], () => {});
        db.run('ALTER TABLE fees ADD COLUMN reference_code TEXT', [], () => {});
        db.run('ALTER TABLE marks ADD COLUMN class_id INTEGER', [], () => {});
        db.run('INSERT INTO system_info (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', ["version", "210"]);
    }
    if (fromVersion < 211) {
        db.run('INSERT INTO system_info (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', ["version", "211"]);
    }
    if (fromVersion < 212) {
        db.run('ALTER TABLE library_resources ADD COLUMN share_code TEXT', [], () => {});
        const lnSql = config.dbType === 'postgres'
            ? `CREATE TABLE IF NOT EXISTS lesson_notes (id SERIAL PRIMARY KEY, class_id INTEGER, subject_id INTEGER, teacher_id INTEGER, title TEXT NOT NULL, content TEXT, attachment_name TEXT, attachment_mime TEXT, attachment_data TEXT, external_url TEXT, share_code TEXT, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`
            : `CREATE TABLE IF NOT EXISTS lesson_notes (id INTEGER PRIMARY KEY AUTOINCREMENT, class_id INTEGER, subject_id INTEGER, teacher_id INTEGER, title TEXT NOT NULL, content TEXT, attachment_name TEXT, attachment_mime TEXT, attachment_data TEXT, external_url TEXT, share_code TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)`;
        db.run(lnSql, [], () => {});
        db.run('INSERT INTO system_info (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', ["version", "212"]);
    }
    if (fromVersion < 213) {
        db.run('ALTER TABLE users ADD COLUMN is_head_of_security INTEGER DEFAULT 0', [], () => {});
        db.run('ALTER TABLE users ADD COLUMN photo_url TEXT', [], () => {});
        db.run('ALTER TABLE students ADD COLUMN photo_url TEXT', [], () => {});
        const isPg = config.dbType === 'postgres';
        const pkCol = isPg ? 'SERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
        const tsCol = isPg ? 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP' : 'DATETIME DEFAULT CURRENT_TIMESTAMP';
        db.run(`CREATE TABLE IF NOT EXISTS school_posters (id ${pkCol}, title TEXT NOT NULL, subtitle TEXT, image_url TEXT, image_data TEXT, target_url TEXT, is_active INTEGER DEFAULT 1, created_at ${tsCol})`, [], () => {});
        db.run(`CREATE TABLE IF NOT EXISTS school_trips (id ${pkCol}, title TEXT NOT NULL, destination TEXT, term TEXT DEFAULT 'Term 1', year TEXT DEFAULT '2026', trip_date TEXT, fee_amount REAL DEFAULT 0, class_id INTEGER, class_name TEXT DEFAULT 'ALL', notes TEXT, created_at ${tsCol})`, [], () => {});
        db.run('ALTER TABLE passkey_credentials ADD COLUMN user_role TEXT', [], () => {});
        db.run('ALTER TABLE passkey_credentials ADD COLUMN user_phone TEXT', [], () => {});
        db.run('INSERT INTO system_info (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', ["version", "213"]);
    }
    if (fromVersion < 214) {
        const isPg = config.dbType === 'postgres';
        const pkCol = isPg ? 'SERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
        const tsCol = isPg ? 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP' : 'DATETIME DEFAULT CURRENT_TIMESTAMP';
        db.run(`CREATE TABLE IF NOT EXISTS sms_logs (id ${pkCol}, recipient_phone TEXT, message TEXT, category TEXT DEFAULT 'GENERAL', provider TEXT, status TEXT, provider_response TEXT, created_at ${tsCol})`, [], () => {});
        db.run(`CREATE TABLE IF NOT EXISTS parent_accounts (id ${pkCol}, phone TEXT UNIQUE NOT NULL, password_hash TEXT, parent_name TEXT, updated_at ${tsCol})`, [], () => {});
        db.run('INSERT INTO system_info (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', ["version", "214"]);
    }
    if (fromVersion < 215) {
        const isPg = config.dbType === 'postgres';
        const pkCol = isPg ? 'SERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
        const tsCol = isPg ? 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP' : 'DATETIME DEFAULT CURRENT_TIMESTAMP';
        db.run('ALTER TABLE students ADD COLUMN lin TEXT', [], () => {});
        db.run('ALTER TABLE students ADD COLUMN password_hash TEXT', [], () => {});
        db.run('ALTER TABLE students ADD COLUMN parent_email TEXT', [], () => {});
        db.run('ALTER TABLE parent_accounts ADD COLUMN email TEXT', [], () => {});
        if (isPg) {
            db.run('ALTER TABLE parent_accounts ALTER COLUMN phone DROP NOT NULL', [], () => {});
        }
        db.run(`CREATE TABLE IF NOT EXISTS password_reset_tokens (id ${pkCol}, account_type TEXT, email TEXT, lin TEXT, token TEXT UNIQUE, code TEXT, expires_at TEXT, used INTEGER DEFAULT 0, created_at ${tsCol})`, [], () => {});
        db.run(`CREATE TABLE IF NOT EXISTS school_tests (id ${pkCol}, title TEXT NOT NULL, subject TEXT, class_id INTEGER, class_name TEXT DEFAULT 'ALL', category TEXT DEFAULT 'TEST', instructions TEXT, questions_json TEXT, file_name TEXT, file_mime TEXT, file_data TEXT, external_url TEXT, due_date TEXT, duration_minutes INTEGER DEFAULT 45, created_by TEXT, created_at ${tsCol})`, [], () => {});
        db.run(`CREATE TABLE IF NOT EXISTS test_submissions (id ${pkCol}, test_id INTEGER NOT NULL, student_id INTEGER NOT NULL, answers_json TEXT, score REAL, max_score REAL, status TEXT DEFAULT 'SUBMITTED', teacher_feedback TEXT, submitted_at ${tsCol})`, [], () => {});
        db.run('INSERT INTO system_info (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', ["version", "215"]);
    }
    if (fromVersion < 216) {
        const isPg = config.dbType === 'postgres';
        const pkCol = isPg ? 'SERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
        const tsCol = isPg ? 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP' : 'DATETIME DEFAULT CURRENT_TIMESTAMP';
        db.run(`CREATE TABLE IF NOT EXISTS media_assets (id ${pkCol}, asset_key TEXT UNIQUE NOT NULL, folder TEXT DEFAULT 'general', file_name TEXT, mime_type TEXT, size_bytes INTEGER DEFAULT 0, data_base64 TEXT, storage_provider TEXT DEFAULT 'system-db', external_url TEXT, uploaded_by TEXT, created_at ${tsCol})`, [], () => {});
        db.run('INSERT INTO system_info (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', ["version", "216"]);
    }
    if (fromVersion < 217) {
        const isPg = config.dbType === 'postgres';
        const pkCol = isPg ? 'SERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
        const tsCol = isPg ? 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP' : 'DATETIME DEFAULT CURRENT_TIMESTAMP';
        db.run('ALTER TABLE users ADD COLUMN bot_chat_id TEXT', [], () => {});
        db.run('ALTER TABLE students ADD COLUMN parent_bot_chat_id TEXT', [], () => {});
        db.run('ALTER TABLE parent_accounts ADD COLUMN bot_chat_id TEXT', [], () => {});
        db.run('ALTER TABLE password_reset_tokens ADD COLUMN phone TEXT', [], () => {});
        db.run('ALTER TABLE password_reset_tokens ADD COLUMN delivery_channel TEXT DEFAULT \'EMAIL\'', [], () => {});
        db.run(`CREATE TABLE IF NOT EXISTS bot_logs (id ${pkCol}, recipient TEXT, channel TEXT DEFAULT 'bot-console', category TEXT DEFAULT 'OTP', code TEXT, message TEXT, provider TEXT, status TEXT, provider_response TEXT, created_at ${tsCol})`, [], () => {});
        db.run('INSERT INTO system_info (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', ["version", "217"]);
    }
    if (fromVersion < 218) {
        const isPg = config.dbType === 'postgres';
        const pkCol = isPg ? 'SERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
        db.run('ALTER TABLE subjects ADD COLUMN is_core INTEGER DEFAULT 0', [], () => {});
        db.run(`CREATE TABLE IF NOT EXISTS class_subjects (id ${pkCol}, class_id INTEGER NOT NULL, subject_id INTEGER NOT NULL, is_core INTEGER DEFAULT 0, UNIQUE(class_id, subject_id))`, [], () => {});
        db.run(`CREATE TABLE IF NOT EXISTS student_subjects (id ${pkCol}, student_id INTEGER NOT NULL, class_id INTEGER, subject_id INTEGER NOT NULL, is_core INTEGER DEFAULT 0, UNIQUE(student_id, subject_id))`, [], () => {});
        db.run('INSERT INTO system_info (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', ["version", "218"]);
    }
}

module.exports = db;
module.exports.asyncLocalStorage = asyncLocalStorage;


