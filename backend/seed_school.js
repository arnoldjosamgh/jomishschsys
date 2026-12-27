/**
 * seed_school.js
 * Ensures the school tenant schema exists and is migrated on every startup.
 * SCHOOL_PREFIX env var controls the tenant prefix (default: TSCH).
 */
const bcrypt = require("bcryptjs");

async function seedSchoolTenant(db, asyncLocalStorage) {
    const isPostgres = !!db.createCompanySchema;
    const prefix = (process.env.SCHOOL_PREFIX || "TSCH").toUpperCase();
    const schemaName = isPostgres ? "t_" + prefix.toLowerCase() : "public";

    console.log(`[SEED] Checking school tenant "${prefix}" (schema: ${schemaName})...`);

    if (isPostgres) {
        try {
            await db.createCompanySchema(prefix);
            console.log(`[SEED] Schema "${schemaName}" ready.`);
        } catch (err) {
            if (!err.message || !err.message.includes("already exists")) {
                console.error("[SEED] Error creating school schema:", err.message);
            }
        }
    }

    await new Promise((resolve) => {
        const run = () => {
            db.get(
                "SELECT id FROM users WHERE username = ?",
                [prefix + "00001"],
                async (err, row) => {
                    if (row) {
                        console.log("[SEED] School admin already exists. Running migrations...");
                        return runSchemaMigrations(db, asyncLocalStorage, schemaName, isPostgres, resolve);
                    }
                    try {
                        const hash = await bcrypt.hash("Admin", 10);
                        const username = prefix + "00001";
                        db.run(
                            "INSERT INTO users (first_name, last_name, email, password, role, username, is_active) VALUES (?, ?, ?, ?, ?, ?, 1)",
                            ["School", "Admin", "admin@school.com", hash, "Admin", username],
                            function(err2) {
                                if (err2) console.error("[SEED] Admin seed error:", err2.message);
                                else console.log(`[SEED] Admin created: ${username} / Admin`);
                                runSchemaMigrations(db, asyncLocalStorage, schemaName, isPostgres, resolve);
                            }
                        );
                    } catch (e) {
                        console.error("[SEED] bcrypt error:", e.message);
                        resolve();
                    }
                }
            );
        };
        if (isPostgres) asyncLocalStorage.run(schemaName, run);
        else run();
    });

    console.log(`[SEED] School tenant "${prefix}" done.`);
}

async function seedDefaultClassesAndSubjects(db, asyncLocalStorage, schemaName, isPostgres) {
    const doSeed = () => {
        const defaultClasses = [
            { name: 'Nursery Baby Class', level_category: 'Nursery' },
            { name: 'Nursery Middle', level_category: 'Nursery' },
            { name: 'Nursery Top', level_category: 'Nursery' },
            { name: 'P1', level_category: 'Primary' }, { name: 'P2', level_category: 'Primary' },
            { name: 'P3', level_category: 'Primary' }, { name: 'P4', level_category: 'Primary' },
            { name: 'P5', level_category: 'Primary' }, { name: 'P6', level_category: 'Primary' },
            { name: 'P7', level_category: 'Primary' },
            { name: 'S1 (O-Level)', level_category: 'Secondary O-Level' },
            { name: 'S2 (O-Level)', level_category: 'Secondary O-Level' },
            { name: 'S3 (O-Level)', level_category: 'Secondary O-Level' },
            { name: 'S4 (O-Level)', level_category: 'Secondary O-Level' },
            { name: 'S5 (A-Level)', level_category: 'Secondary A-Level' },
            { name: 'S6 (A-Level)', level_category: 'Secondary A-Level' },
            { name: 'University Year 1', level_category: 'University' },
        ];
        const defaultSubjects = [
            'Mathematics', 'English Language', 'Science', 'Social Studies',
            'Religious Education', 'Physical Education', 'Art', 'Music',
            'History', 'Geography', 'Biology', 'Chemistry', 'Physics',
            'Computer Science', 'Agriculture', 'Commerce', 'Luganda',
        ];
        defaultClasses.forEach(c => {
            db.run(
                `INSERT INTO classes (name, grade_level, level_category) VALUES (?, ?, ?) ON CONFLICT (name) DO NOTHING`,
                [c.name, c.name, c.level_category], () => {}
            );
        });
        defaultSubjects.forEach(name => {
            const code = name.toUpperCase().replace(/\s+/g, '').substring(0, 6);
            db.run(
                `INSERT INTO subjects (name, code) VALUES (?, ?) ON CONFLICT (name) DO NOTHING`,
                [name, code], () => {}
            );
        });
        console.log('[SEED] Default classes and subjects seeded.');
    };
    if (isPostgres) asyncLocalStorage.run(schemaName, doSeed);
    else doSeed();
}


function runSchemaMigrations(db, asyncLocalStorage, schemaName, isPostgres, resolve) {
    const doIt = () => {
        db.get("SELECT value FROM system_info WHERE key = 'version'", (err, row) => {
            const v = row ? parseInt(row.value) : 0;
            console.log(`[SEED] Schema "${schemaName}" at migration v${v}`);
            const tasks = [];

            if (v < 201) {
                ["can_see_admin","can_see_headteacher","can_see_teacher","can_see_accounts","can_see_dos"].forEach(col => {
                    tasks.push(cb => db.run(`ALTER TABLE roles_config ADD COLUMN IF NOT EXISTS ${col} INTEGER DEFAULT 0`, [], () => cb(null)));
                });
                ["term","year","source"].forEach(col => {
                    tasks.push(cb => db.run(`ALTER TABLE fees ADD COLUMN IF NOT EXISTS ${col} TEXT`, [], () => cb(null)));
                });
                tasks.push(cb => db.run(`ALTER TABLE marks ADD COLUMN IF NOT EXISTS exam_photo_base64 TEXT`, [], () => cb(null)));
                tasks.push(cb => db.run("INSERT INTO system_info (key,value) VALUES ('version','201') ON CONFLICT (key) DO UPDATE SET value='201'", [], () => cb(null)));
            }

            if (v < 202) {
                tasks.push(cb => db.run("ALTER TABLE users ADD COLUMN IF NOT EXISTS levels_in_charge TEXT", [], () => cb(null)));
                tasks.push(cb => db.run("ALTER TABLE onboarding_tokens ADD COLUMN IF NOT EXISTS levels_in_charge TEXT", [], () => cb(null)));
                tasks.push(cb => db.run("ALTER TABLE classes ADD COLUMN IF NOT EXISTS level_category TEXT", [], () => cb(null)));
                tasks.push(cb => db.run("INSERT INTO system_info (key,value) VALUES ('version','202') ON CONFLICT (key) DO UPDATE SET value='202'", [], () => cb(null)));
            }

            if (v < 203) {
                tasks.push(cb => db.run("ALTER TABLE students ADD COLUMN IF NOT EXISTS class_id INTEGER", [], () => cb(null)));
                tasks.push(cb => db.run("ALTER TABLE students ADD COLUMN IF NOT EXISTS admission_number TEXT", [], () => cb(null)));
                tasks.push(cb => db.run("ALTER TABLE students ADD COLUMN IF NOT EXISTS date_of_admission DATE DEFAULT CURRENT_DATE", [], () => cb(null)));
                tasks.push(cb => db.run("ALTER TABLE students ADD COLUMN IF NOT EXISTS gender TEXT", [], () => cb(null)));
                tasks.push(cb => db.run("ALTER TABLE marks ADD COLUMN IF NOT EXISTS class_id INTEGER", [], () => cb(null)));
                tasks.push(cb => db.run("INSERT INTO system_info (key,value) VALUES ('version','203') ON CONFLICT (key) DO UPDATE SET value='203'", [], () => cb(null)));
            }

            if (v < 205) {
                tasks.push(cb => db.run("ALTER TABLE subjects ADD COLUMN IF NOT EXISTS level TEXT DEFAULT 'General'", [], (err) => {
                    if (err) console.error("[SEED ERROR] v205 subjects level:", err.message);
                    cb(null);
                }));
                tasks.push(cb => db.run("INSERT INTO system_info (key,value) VALUES ('version','205') ON CONFLICT (key) DO UPDATE SET value='205'", [], () => cb(null)));
            }

            if (v < 206) {
                tasks.push(cb => db.run(
                    `CREATE TABLE IF NOT EXISTS passkey_credentials (id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL, cred_id TEXT NOT NULL UNIQUE, cred_json TEXT NOT NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`,
                    [], (err) => {
                        if (err) console.error("[SEED ERROR] v206 passkey_credentials:", err.message);
                        cb(null);
                    }
                ));
                tasks.push(cb => db.run("INSERT INTO system_info (key,value) VALUES ('version','206') ON CONFLICT (key) DO UPDATE SET value='206'", [], () => cb(null)));
            }

            if (v < 210) {
                const cols = [
                    "ALTER TABLE students ADD COLUMN IF NOT EXISTS fingerprint_id TEXT",
                    "ALTER TABLE students ADD COLUMN IF NOT EXISTS uniform_expected REAL DEFAULT 0",
                    "ALTER TABLE term_fees ADD COLUMN IF NOT EXISTS uniform_amount REAL DEFAULT 0",
                    "ALTER TABLE fees ADD COLUMN IF NOT EXISTS reference_code TEXT"
                ];
                cols.forEach(sql => tasks.push(cb => db.run(sql, [], () => cb(null))));

                const newTables = [
                    `CREATE TABLE IF NOT EXISTS school_timetable (id SERIAL PRIMARY KEY, teacher_id INTEGER, class_id INTEGER, subject_id INTEGER, day_of_week TEXT, start_minutes INTEGER, end_minutes INTEGER, room TEXT, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`,
                    `CREATE TABLE IF NOT EXISTS student_gate_attendance (id SERIAL PRIMARY KEY, student_id INTEGER, class_id INTEGER, scan_date TEXT, scan_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP, scan_type TEXT, scan_method TEXT, scanner_id TEXT, status TEXT DEFAULT 'PRESENT')`,
                    `CREATE TABLE IF NOT EXISTS parent_otps (id SERIAL PRIMARY KEY, phone TEXT, otp_code TEXT, expires_at TEXT, verified INTEGER DEFAULT 0, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`,
                    `CREATE TABLE IF NOT EXISTS visitor_cards (id SERIAL PRIMARY KEY, card_code TEXT UNIQUE, barcode TEXT UNIQUE, visitor_name TEXT, visitor_phone TEXT, parent_phone TEXT, student_id INTEGER, purpose TEXT, valid_date TEXT, status TEXT DEFAULT 'ACTIVE', checked_in_at TIMESTAMP, checked_out_at TIMESTAMP, scanned_by_security INTEGER, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`,
                    `CREATE TABLE IF NOT EXISTS security_scan_logs (id SERIAL PRIMARY KEY, barcode TEXT, entity_type TEXT, entity_id INTEGER, entity_name TEXT, action TEXT, reason TEXT, photo_verified INTEGER DEFAULT 1, security_user_id INTEGER, scanned_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`,
                    `CREATE TABLE IF NOT EXISTS school_notices (id SERIAL PRIMARY KEY, title TEXT, body TEXT, target_role TEXT DEFAULT 'ALL', created_by TEXT, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`
                ];
                newTables.forEach(sql => {
                    const execSql = isPostgres ? sql : sql.replace(/SERIAL PRIMARY KEY/g, 'INTEGER PRIMARY KEY AUTOINCREMENT').replace(/TIMESTAMP/g, 'DATETIME');
                    tasks.push(cb => db.run(execSql, [], () => cb(null)));
                });

                tasks.push(cb => db.run("INSERT INTO system_info (key,value) VALUES ('version','210') ON CONFLICT (key) DO UPDATE SET value='210'", [], () => cb(null)));
            }

            if (v < 211) {
                const libSql = `CREATE TABLE IF NOT EXISTS library_resources (id SERIAL PRIMARY KEY, title TEXT NOT NULL, category TEXT NOT NULL, subject TEXT, class_name TEXT DEFAULT 'ALL', level_category TEXT DEFAULT 'ALL', description TEXT, file_name TEXT, file_mime TEXT, file_data TEXT, external_url TEXT, uploaded_by TEXT, downloads INTEGER DEFAULT 0, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`;
                const execLib = isPostgres ? libSql : libSql.replace(/SERIAL PRIMARY KEY/g, 'INTEGER PRIMARY KEY AUTOINCREMENT').replace(/TIMESTAMP/g, 'DATETIME');
                tasks.push(cb => db.run(execLib, [], () => cb(null)));
                tasks.push(cb => db.run("INSERT INTO system_info (key,value) VALUES ('version','211') ON CONFLICT (key) DO UPDATE SET value='211'", [], () => cb(null)));
            }

            if (v < 215) {
                const pkCol = isPostgres ? 'SERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
                const tsCol = isPostgres ? 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP' : 'DATETIME DEFAULT CURRENT_TIMESTAMP';
                [
                    "ALTER TABLE students ADD COLUMN IF NOT EXISTS lin TEXT",
                    "ALTER TABLE students ADD COLUMN IF NOT EXISTS password_hash TEXT",
                    "ALTER TABLE students ADD COLUMN IF NOT EXISTS parent_email TEXT",
                    "ALTER TABLE parent_accounts ADD COLUMN IF NOT EXISTS email TEXT"
                ].forEach(sql => tasks.push(cb => db.run(sql, [], () => cb(null))));
                if (isPostgres) {
                    tasks.push(cb => db.run("ALTER TABLE parent_accounts ALTER COLUMN phone DROP NOT NULL", [], () => cb(null)));
                }
                [
                    `CREATE TABLE IF NOT EXISTS password_reset_tokens (id ${pkCol}, account_type TEXT, email TEXT, lin TEXT, token TEXT UNIQUE, code TEXT, expires_at TEXT, used INTEGER DEFAULT 0, created_at ${tsCol})`,
                    `CREATE TABLE IF NOT EXISTS school_tests (id ${pkCol}, title TEXT NOT NULL, subject TEXT, class_id INTEGER, class_name TEXT DEFAULT 'ALL', category TEXT DEFAULT 'TEST', instructions TEXT, questions_json TEXT, file_name TEXT, file_mime TEXT, file_data TEXT, external_url TEXT, due_date TEXT, duration_minutes INTEGER DEFAULT 45, created_by TEXT, created_at ${tsCol})`,
                    `CREATE TABLE IF NOT EXISTS test_submissions (id ${pkCol}, test_id INTEGER NOT NULL, student_id INTEGER NOT NULL, answers_json TEXT, score REAL, max_score REAL, status TEXT DEFAULT 'SUBMITTED', teacher_feedback TEXT, submitted_at ${tsCol})`
                ].forEach(sql => tasks.push(cb => db.run(sql, [], () => cb(null))));
                tasks.push(cb => db.run("INSERT INTO system_info (key,value) VALUES ('version','215') ON CONFLICT (key) DO UPDATE SET value='215'", [], () => cb(null)));
            }

            if (v < 216) {
                const pkCol = isPostgres ? 'SERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
                const tsCol = isPostgres ? 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP' : 'DATETIME DEFAULT CURRENT_TIMESTAMP';
                tasks.push(cb => db.run(
                    `CREATE TABLE IF NOT EXISTS media_assets (id ${pkCol}, asset_key TEXT UNIQUE NOT NULL, folder TEXT DEFAULT 'general', file_name TEXT, mime_type TEXT, size_bytes INTEGER DEFAULT 0, data_base64 TEXT, storage_provider TEXT DEFAULT 'system-db', external_url TEXT, uploaded_by TEXT, created_at ${tsCol})`,
                    [],
                    () => cb(null)
                ));
                tasks.push(cb => db.run("INSERT INTO system_info (key,value) VALUES ('version','216') ON CONFLICT (key) DO UPDATE SET value='216'", [], () => cb(null)));
            }

            if (v < 217) {
                const pkCol = isPostgres ? 'SERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
                const tsCol = isPostgres ? 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP' : 'DATETIME DEFAULT CURRENT_TIMESTAMP';
                [
                    "ALTER TABLE users ADD COLUMN IF NOT EXISTS bot_chat_id TEXT",
                    "ALTER TABLE students ADD COLUMN IF NOT EXISTS parent_bot_chat_id TEXT",
                    "ALTER TABLE parent_accounts ADD COLUMN IF NOT EXISTS bot_chat_id TEXT",
                    "ALTER TABLE password_reset_tokens ADD COLUMN IF NOT EXISTS phone TEXT",
                    "ALTER TABLE password_reset_tokens ADD COLUMN IF NOT EXISTS delivery_channel TEXT DEFAULT 'EMAIL'"
                ].forEach(sql => tasks.push(cb => db.run(sql, [], () => cb(null))));
                tasks.push(cb => db.run(
                    `CREATE TABLE IF NOT EXISTS bot_logs (id ${pkCol}, recipient TEXT, channel TEXT DEFAULT 'bot-console', category TEXT DEFAULT 'OTP', code TEXT, message TEXT, provider TEXT, status TEXT, provider_response TEXT, created_at ${tsCol})`,
                    [],
                    () => cb(null)
                ));
                tasks.push(cb => db.run("INSERT INTO system_info (key,value) VALUES ('version','217') ON CONFLICT (key) DO UPDATE SET value='217'", [], () => cb(null)));
            }

            if (v < 218) {
                const pkCol = isPostgres ? 'SERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
                [
                    "ALTER TABLE subjects ADD COLUMN IF NOT EXISTS is_core INTEGER DEFAULT 0",
                    `CREATE TABLE IF NOT EXISTS class_subjects (id ${pkCol}, class_id INTEGER NOT NULL, subject_id INTEGER NOT NULL, is_core INTEGER DEFAULT 0, UNIQUE(class_id, subject_id))`,
                    `CREATE TABLE IF NOT EXISTS student_subjects (id ${pkCol}, student_id INTEGER NOT NULL, class_id INTEGER, subject_id INTEGER NOT NULL, is_core INTEGER DEFAULT 0, UNIQUE(student_id, subject_id))`
                ].forEach(sql => tasks.push(cb => db.run(sql, [], () => cb(null))));
                tasks.push(cb => db.run("INSERT INTO system_info (key,value) VALUES ('version','218') ON CONFLICT (key) DO UPDATE SET value='218'", [], () => cb(null)));
            }

            if (tasks.length === 0) {
                console.log(`[SEED] "${schemaName}" is fully migrated.`);
                return resolve();
            }

            let i = 0;
            function next() { if (i >= tasks.length) { console.log("[SEED] Migrations done."); return resolve(); } tasks[i++](next); }
            next();
        });
    };
    if (isPostgres) asyncLocalStorage.run(schemaName, doIt);
    else doIt();
}

module.exports = { seedSchoolTenant, seedDefaultClassesAndSubjects };

