module.exports = function(app, db, io, asyncLocalStorage, authenticateToken, JWT_SECRET) {
    const jwt = require("jsonwebtoken");
    const bcrypt = require("bcryptjs");
    const crypto = require("crypto");
    const { uploadMedia, deleteLocalCache, deleteRemoteMedia, resolveS3RuntimeConfig, testS3Connection } = require("./s3_storage.js");
    const { sendBotMessage, resolveBotConfig, testBotConnection, fetchTelegramBotUpdates } = require("./bot_service.js");
    const { connectWhatsAppNumber, getWhatsAppStatus, disconnectWhatsAppBot, normalizeWhatsAppDigits } = require("./whatsapp_bot.js");
    const { sendPasswordResetEmail } = require("./resend_service.js");
    const onlineTunnel = require("./online_tunnel.js");

    function resolveTenantPrefix(req) {
        return String(
            req.tenantPrefix ||
            (req.user && req.user.prefix) ||
            req.headers["x-company-prefix"] ||
            (req.query && req.query.tenant) ||
            process.env.SCHOOL_PREFIX ||
            "TSCH"
        ).replace(/[^a-zA-Z0-9_]/g, "").toUpperCase();
    }

    async function persistDataUrlToStorage({ dataUrl, folder, fileName, mimeType, req }) {
        if (!dataUrl || !String(dataUrl).startsWith("data:")) return null;
        const s3Cfg = await new Promise(resolve => getS3Config(resolve));
        const tenant = resolveTenantPrefix(req);
        return uploadMedia({
            dataUrl,
            folder: folder || "general",
            fileName: fileName || "asset.bin",
            mimeType,
            s3Config: s3Cfg,
            tenantPrefix: tenant,
            db,
            uploadedBy: (req.user && (req.user.name || req.user.role)) || "Staff"
        });
    }

    function getResendConfig(cb) {
        getAppSetting("resend_config", (raw) => {
            let parsed = {};
            try { if (raw) parsed = JSON.parse(raw); } catch (e) {}
            cb(parsed);
        });
    }

    function getBotConfig(cb) {
        getAppSetting("bot_config", (raw) => {
            let parsed = {};
            try { if (raw) parsed = JSON.parse(raw); } catch (e) {}
            cb(parsed);
        });
    }

    function dispatchSchoolBot({ tenantPrefix = "", recipient, chatId = "", code = "", message, category = "OTP", recipientName = "", schoolName = "" }) {
        const store = (typeof asyncLocalStorage !== "undefined" ? asyncLocalStorage.getStore() : "") || "";
        const resolvedTenant = String(tenantPrefix || (store && store !== "public" ? store.replace(/^t_/i, "") : "") || process.env.SCHOOL_PREFIX || "SCHA").toUpperCase();
        return new Promise((resolve) => {
            getBotConfig((cfg) => {
                sendBotMessage({ db, asyncLocalStorage, tenantPrefix: resolvedTenant, recipient, chatId, code, message, category, recipientName, schoolName, cfg }).then(resolve);
            });
        });
    }

    function buildPublicBase(req) {
        return onlineTunnel.resolvePublicOrigin(req);
    }

    // Auth middleware wrapper (uses server's authenticateToken)
    const auth = (req, res, next) => {
        if (!authenticateToken) return res.status(500).json({ error: "Auth not configured" });
        authenticateToken(req, res, next);
    };

    const isTechRole = (user) => user && ["Tech", "System Technician"].includes(user.role);
    const hasSecurityAccess = (user) => user && (
        ["Security", "DOS", "Admin", "Headteacher", "Tech", "System Technician", "CEO"].includes(user.role) ||
        user.is_head_of_security === 1 ||
        (user.permissions && user.permissions.can_see_security === 1)
    );

    function getAppSetting(key, cb) {
        db.get(`SELECT setting_value FROM app_settings WHERE setting_key = ?`, [key], (err, row) => {
            cb(row ? row.setting_value : null);
        });
    }

    function getS3Config(cb) {
        getAppSetting("s3_config", (raw) => {
            let parsed = {};
            try { if (raw) parsed = JSON.parse(raw); } catch (e) {}
            cb(parsed);
        });
    }

    function normalizePhoneDigits(phone) {
        if (!phone) return "";
        const digits = String(phone).replace(/\D/g, "");
        return digits.length > 9 ? digits.slice(-9) : digits;
    }

    function todayISO() {
        return new Date().toISOString().split("T")[0];
    }

    const dbNowExpr = db.createCompanySchema ? "LOCALTIMESTAMP" : "CURRENT_TIMESTAMP";

    function parseMinutes(hhmm) {
        if (!hhmm || typeof hhmm !== "string") return 0;
        const parts = hhmm.split(":");
        return (parseInt(parts[0], 10) || 0) * 60 + (parseInt(parts[1], 10) || 0);
    }

    function formatMinutes(mins) {
        const h = Math.floor((mins || 0) / 60);
        const m = (mins || 0) % 60;
        return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
    }

    const EDUCATION_LEVELS_MAP = {
        "Nursery": ["Nursery Baby Class", "Nursery Middle", "Nursery Top"],
        "Primary": ["P1", "P2", "P3", "P4", "P5", "P6", "P7"],
        "Secondary O-Level": ["S1 (O-Level)", "S2 (O-Level)", "S3 (O-Level)", "S4 (O-Level)"],
        "Secondary A-Level": ["S5 (A-Level)", "S6 (A-Level)"],
        "University": ["University Year 1", "University Year 2", "University Year 3", "University Year 4"]
    };

    function parseLevelsSetting(raw) {
        if (!raw) return [];
        try {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) return parsed.filter(Boolean);
        } catch (e) {}
        return String(raw).split(",").map(s => s.trim()).filter(Boolean);
    }

    function getActiveSchoolLevels(cb) {
        db.get(`SELECT setting_value FROM app_settings WHERE setting_key = 'school_levels'`, [], (err, row) => {
            if (err || !row || !row.setting_value) return cb([]);
            cb(parseLevelsSetting(row.setting_value));
        });
    }

    function filterClassesByLevels(classes, levels) {
        if (!levels || levels.length === 0) return classes || [];
        const allowedSet = new Set(levels.map(l => l.toLowerCase()));
        return (classes || []).filter(c => {
            const cat = (c.level_category || "").toLowerCase();
            if (cat && allowedSet.has(cat)) return true;
            // Fallback match by class name prefix if level_category wasn't populated
            for (const lv of levels) {
                const names = EDUCATION_LEVELS_MAP[lv] || [];
                if (names.some(n => n.toLowerCase() === (c.name || "").toLowerCase())) return true;
            }
            return false;
        });
    }

    // =====================================================
    // STUDENTS (CRUD + Exact Class Matching)
    // =====================================================

    app.post("/api/school/students/apply", (req, res) => {
        const { first_name, last_name, email, phone, grade, parent_name, parent_phone, gender } = req.body;
        const query = `INSERT INTO students (first_name, last_name, email, phone, grade, gender, parent_name, parent_phone, status) VALUES (?,?,?,?,?,?,?,?,'PENDING')`;
        db.run(query, [first_name, last_name, email, phone, grade, gender || 'M', parent_name, parent_phone], function(err) {
            if (err) return res.status(500).json({ error: err.message });
            const student_id = this.lastID;
            db.run(`INSERT INTO applications (student_id) VALUES (?)`, [student_id], function(err2) {
                if (err2) return res.status(500).json({ error: err2.message });
                res.json({ success: true, message: "Application submitted successfully", student_id });
            });
        });
    });

    app.get("/api/school/applications", (req, res) => {
        db.all(`SELECT a.id as app_id, a.application_date, a.status, a.fee_paid, s.* FROM applications a JOIN students s ON a.student_id = s.id ORDER BY a.application_date DESC`, [], (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json(rows || []);
        });
    });

    app.post("/api/school/applications/approve", (req, res) => {
        const { app_id, fee_amount, recorded_by } = req.body;
        db.get(`SELECT student_id FROM applications WHERE id = ?`, [app_id], (err, row) => {
            if (err || !row) return res.status(500).json({ error: err ? err.message : "Not found" });
            db.serialize(() => {
                db.run(`UPDATE applications SET status = 'APPROVED', fee_paid = 1 WHERE id = ?`, [app_id]);
                db.run(`UPDATE students SET status = 'ACTIVE' WHERE id = ?`, [row.student_id]);
                db.run(`INSERT INTO fees (student_id, amount, fee_type, status, paid_at, recorded_by) VALUES (?, ?, 'REGISTRATION', 'PAID', CURRENT_TIMESTAMP, ?)`, [row.student_id, fee_amount || 0, recorded_by || 0], (err2) => {
                    if (err2) return res.status(500).json({ error: err2.message });
                    res.json({ success: true });
                });
            });
        });
    });

    app.get("/api/school/students", (req, res) => {
        const { class_id, grade, status, school } = req.query;
        let sql = `SELECT s.*, c.name as class_name FROM students s LEFT JOIN classes c ON s.class_id = c.id WHERE 1=1`;
        const params = [];
        if (status) { sql += ` AND s.status = ?`; params.push(status); }
        if (class_id) {
            sql += ` AND (s.class_id = ? OR LOWER(s.grade) = (SELECT LOWER(name) FROM classes WHERE id = ?))`;
            params.push(class_id, class_id);
        } else if (grade) {
            sql += ` AND (LOWER(s.grade) = LOWER(?) OR LOWER(c.name) = LOWER(?))`;
            params.push(grade, grade);
        }
        sql += ` ORDER BY s.last_name, s.first_name`;

        let userEmail = (req.user && req.user.email) ? String(req.user.email).toLowerCase() : "";
        if (!userEmail && req.headers.authorization && req.headers.authorization.startsWith("Bearer ")) {
            try {
                const decoded = jwt.verify(req.headers.authorization.slice(7), JWT_SECRET);
                if (decoded && decoded.email) userEmail = String(decoded.email).toLowerCase();
            } catch (e) {}
        }
        const schoolCode = String(school || "").trim().toUpperCase();

        db.all(sql, params, (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            const allRows = rows || [];
            if (!userEmail && !schoolCode) return res.json(allRows);
            getJsonSetting("school_portals_registry", [], (portals) => {
                const list = Array.isArray(portals) ? portals : [];
                const matchedPortal = list.find(p =>
                    (schoolCode && String(p.code || "").toUpperCase() === schoolCode) ||
                    (userEmail && String(p.dos_email || "").toLowerCase() === userEmail)
                );
                if (!matchedPortal) return res.json(allRows);
                const allowedIds = new Set((Array.isArray(matchedPortal.students) ? matchedPortal.students : []).map(s => Number(s && s.id !== undefined ? s.id : s)));
                res.json(allRows.filter(r => allowedIds.has(Number(r.id))));
            });
        });
    });

    app.put("/api/school/students/:id", auth, (req, res) => {
        const { first_name, last_name, grade, class_id, gender, parent_name, parent_phone, parent_email, phone, email, lin, portal_password, password, barcode, fingerprint_id, uniform_expected, status, photo_url } = req.body;
        db.get(`SELECT * FROM students WHERE id = ?`, [req.params.id], async (err, existing) => {
            if (err) return res.status(500).json({ error: err.message });
            if (!existing) return res.status(404).json({ error: "Student not found" });

            const nextFirst = first_name !== undefined ? first_name : existing.first_name;
            const nextLast = last_name !== undefined ? last_name : existing.last_name;
            const nextGrade = grade !== undefined ? grade : existing.grade;
            const nextClassId = class_id !== undefined ? class_id : existing.class_id;
            const nextGender = gender !== undefined ? gender : existing.gender;
            const nextParentName = parent_name !== undefined ? parent_name : existing.parent_name;
            const nextParentPhone = parent_phone !== undefined ? parent_phone : existing.parent_phone;
            const nextParentEmail = parent_email !== undefined ? parent_email : (existing.parent_email || null);
            const nextPhone = phone !== undefined ? phone : existing.phone;
            const nextEmail = email !== undefined ? email : existing.email;
            const nextLin = lin !== undefined && String(lin).trim() ? String(lin).trim() : (existing.lin || existing.student_id);
            const nextPassRaw = String(portal_password || password || "").trim();
            const nextPassHash = nextPassRaw ? await bcrypt.hash(nextPassRaw, 10) : (existing.password_hash || null);
            const nextBarcode = barcode !== undefined ? barcode : existing.barcode;
            const nextFp = fingerprint_id !== undefined ? fingerprint_id : existing.fingerprint_id;
            const nextUniformExp = uniform_expected !== undefined ? parseFloat(uniform_expected) || 0 : (existing.uniform_expected || 0);
            const nextStatus = status !== undefined ? status : existing.status;
            let nextPhotoUrl = photo_url !== undefined ? photo_url : (existing.photo_url || null);
            if (nextPhotoUrl && String(nextPhotoUrl).startsWith("data:")) {
                try {
                    const stored = await persistDataUrlToStorage({
                        dataUrl: nextPhotoUrl,
                        folder: "passports",
                        fileName: `${nextFirst}_${nextLast}_passport.png`,
                        req
                    });
                    if (stored && stored.url) nextPhotoUrl = stored.url;
                } catch (e) {}
            }

            db.run(
                `UPDATE students SET first_name=?, last_name=?, grade=?, class_id=?, gender=?, parent_name=?, parent_phone=?, parent_email=?, phone=?, email=?, lin=?, password_hash=?, barcode=?, fingerprint_id=?, uniform_expected=?, status=?, photo_url=? WHERE id=?`,
                [nextFirst, nextLast, nextGrade, nextClassId, nextGender, nextParentName, nextParentPhone, nextParentEmail, nextPhone, nextEmail, nextLin, nextPassHash, nextBarcode, nextFp, nextUniformExp, nextStatus, nextPhotoUrl, req.params.id],
                function(err2) {
                    if (err2) return res.status(500).json({ error: err2.message });
                    res.json({ success: true });
                }
            );
        });
    });

    app.delete("/api/school/students/:id", auth, (req, res) => {
        const allowed = ["Admin", "DOS", "Finance", "Accounts", "Bursar", "Headteacher", "HR", "CEO", "System Technician", "Tech"];
        if (!allowed.includes(req.user.role)) return res.status(403).json({ error: "Forbidden" });
        const sid = req.params.id;
        db.serialize(() => {
            db.run(`DELETE FROM fees WHERE student_id = ?`, [sid], () => {});
            db.run(`DELETE FROM marks WHERE student_id = ?`, [sid], () => {});
            db.run(`DELETE FROM class_attendance WHERE student_id = ?`, [sid], () => {});
            db.run(`DELETE FROM student_gate_attendance WHERE student_id = ?`, [sid], () => {});
            db.run(`DELETE FROM applications WHERE student_id = ?`, [sid], () => {});
            db.run(`DELETE FROM visitor_cards WHERE student_id = ?`, [sid], () => {});
            db.run(`DELETE FROM students WHERE id = ?`, [sid], function(err) {
                if (err) return res.status(500).json({ error: err.message });
                res.json({ success: true });
            });
        });
    });

    // =====================================================
    // SCHOOL GATE ATTENDANCE (FINGERPRINT / QR + CLASS GRAPH)
    // =====================================================

    app.post("/api/school/attendance/clock", (req, res) => {
        const { barcode, type, scan_method } = req.body;
        db.get(`SELECT id, class_id, first_name, last_name FROM students WHERE barcode = ? OR student_id = ? OR qr_hash = ? OR fingerprint_id = ?`, [barcode, barcode, barcode, barcode], (err, row) => {
            if (err) return res.status(500).json({ error: err.message });
            if (!row) return res.status(404).json({ error: "Student not found" });
            const method = scan_method || "QR";
            const scanType = type || "IN";
            const dateStr = todayISO();
            db.run(`INSERT INTO attendance_logs (user_type, user_id, scan_type, status) VALUES ('STUDENT', ?, ?, 'PRESENT')`, [row.id, scanType], () => {});
            db.run(`INSERT INTO student_gate_attendance (student_id, class_id, scan_date, scan_type, scan_method, status) VALUES (?, ?, ?, ?, ?, 'PRESENT')`, [row.id, row.class_id || null, dateStr, scanType, method], function(err2) {
                if (err2) return res.status(500).json({ error: err2.message });
                if (io) io.emit("db_updated", { module: "gate_attendance" });
                res.json({ success: true, message: `${row.first_name} ${row.last_name} clocked ${scanType} via ${method}` });
            });
        });
    });

    app.post("/api/school/attendance/scan", auth, (req, res) => {
        const { identifier, scan_method, scan_type, scanner_id } = req.body;
        if (!identifier) return res.status(400).json({ error: "Scan identifier (QR code, Fingerprint ID, or Student ID) is required" });
        const raw = String(identifier).trim();
        const method = ["QR", "FINGERPRINT", "BARCODE"].includes(String(scan_method || "").toUpperCase())
            ? String(scan_method).toUpperCase()
            : "QR";

        db.get(
            `SELECT s.*, c.name as class_name, c.id as resolved_class_id
             FROM students s
             LEFT JOIN classes c ON (s.class_id = c.id OR LOWER(s.grade) = LOWER(c.name))
             WHERE s.student_id = ? OR s.barcode = ? OR s.qr_hash = ? OR s.fingerprint_id = ? OR CAST(s.id AS TEXT) = ?`,
            [raw, raw, raw, raw, raw],
            (err, student) => {
                if (err) return res.status(500).json({ error: err.message });
                if (!student) return res.status(404).json({ error: `No student matched "${raw}"` });

                const dateStr = todayISO();
                const classId = student.class_id || student.resolved_class_id || null;

                // Check latest scan today for anti-duplicate cooldown & auto IN/OUT toggle
                db.get(
                    `SELECT *, ${dbNowExpr} as db_now FROM student_gate_attendance WHERE student_id = ? AND scan_date = ? ORDER BY id DESC LIMIT 1`,
                    [student.id, dateStr],
                    (err2, lastScan) => {
                        if (err2) return res.status(500).json({ error: err2.message });
                        if (lastScan && lastScan.scan_time && lastScan.db_now) {
                            const diffSec = (new Date(lastScan.db_now).getTime() - new Date(lastScan.scan_time).getTime()) / 1000;
                            if (!isNaN(diffSec) && diffSec >= 0 && diffSec < 120 && (!scan_type || scan_type === lastScan.scan_type)) {
                                return res.status(409).json({
                                    error: `Duplicate scan blocked: ${student.first_name} ${student.last_name} already scanned ${lastScan.scan_type} moments ago.`,
                                    student
                                });
                            }
                        }

                        const nextType = scan_type && ["IN", "OUT"].includes(scan_type.toUpperCase())
                            ? scan_type.toUpperCase()
                            : (lastScan && lastScan.scan_type === "IN" ? "OUT" : "IN");

                        db.run(
                            `INSERT INTO student_gate_attendance (student_id, class_id, scan_date, scan_type, scan_method, scanner_id, status)
                             VALUES (?, ?, ?, ?, ?, ?, 'PRESENT')`,
                            [student.id, classId, dateStr, nextType, method, scanner_id || req.user.name || "Gate Scanner"],
                            function(err3) {
                                if (err3) return res.status(500).json({ error: err3.message });
                                db.run(`INSERT INTO attendance_logs (user_type, user_id, scan_type, status) VALUES ('STUDENT', ?, ?, 'PRESENT')`, [student.id, nextType], () => {});
                                if (io) io.emit("db_updated", { module: "gate_attendance" });
                                res.json({
                                    success: true,
                                    scan_id: this.lastID,
                                    scan_type: nextType,
                                    scan_method: method,
                                    student: {
                                        id: student.id,
                                        student_id: student.student_id,
                                        name: `${student.first_name} ${student.last_name}`,
                                        class_name: student.class_name || student.grade || "Unassigned",
                                        fingerprint_id: student.fingerprint_id,
                                        qr_hash: student.qr_hash
                                    },
                                    message: `${student.first_name} ${student.last_name} (${student.class_name || student.grade || ""}) clocked ${nextType} via ${method}`
                                });
                            }
                        );
                    }
                );
            }
        );
    });

    // Graph comparing school attendance across classes (respects onboarded school levels)
    app.get("/api/school/attendance/class-comparison", auth, (req, res) => {
        const dateStr = req.query.date || todayISO();
        getActiveSchoolLevels((activeLevels) => {
            db.all(`SELECT id, name, grade_level, level_category FROM classes ORDER BY level_category, name`, [], (err, rawClasses) => {
                if (err) return res.status(500).json({ error: err.message });
                const classes = filterClassesByLevels(rawClasses, activeLevels);
                db.all(`SELECT id, class_id, grade, status FROM students WHERE status != 'REJECTED'`, [], (err2, students) => {
                    if (err2) return res.status(500).json({ error: err2.message });
                    db.all(`SELECT student_id, class_id, scan_type, scan_method FROM student_gate_attendance WHERE scan_date = ?`, [dateStr], (err3, scans) => {
                        if (err3) return res.status(500).json({ error: err3.message });

                        const comparison = (classes || []).map(c => {
                            const classStudents = (students || []).filter(s =>
                                s.class_id === c.id || (s.grade && s.grade.toLowerCase() === c.name.toLowerCase())
                            );
                            const studentIds = new Set(classStudents.map(s => s.id));
                            const classScans = (scans || []).filter(sc => sc.class_id === c.id || studentIds.has(sc.student_id));
                            const presentIds = new Set(classScans.filter(sc => sc.scan_type === "IN").map(sc => sc.student_id));
                            const qrCount = classScans.filter(sc => sc.scan_method === "QR").length;
                            const fpCount = classScans.filter(sc => sc.scan_method === "FINGERPRINT").length;
                            const barcodeCount = classScans.filter(sc => sc.scan_method === "BARCODE").length;
                            const total = classStudents.length;
                            const present = presentIds.size;
                            const pct = total > 0 ? Math.round((present / total) * 100) : 0;

                            return {
                                class_id: c.id,
                                class_name: c.name,
                                level_category: c.level_category,
                                total_students: total,
                                present_count: present,
                                absent_count: Math.max(0, total - present),
                                attendance_pct: pct,
                                qr_scans: qrCount,
                                fingerprint_scans: fpCount,
                                barcode_scans: barcodeCount
                            };
                        });

                        res.json({ date: dateStr, classes: comparison, active_levels: activeLevels });
                    });
                });
            });
        });
    });

    app.get("/api/school/attendance/recent-scans", auth, (req, res) => {
        const dateStr = req.query.date || todayISO();
        db.all(
            `SELECT g.*, s.first_name, s.last_name, s.student_id as student_code, s.grade, c.name as class_name
             FROM student_gate_attendance g
             LEFT JOIN students s ON g.student_id = s.id
             LEFT JOIN classes c ON g.class_id = c.id
             WHERE g.scan_date = ?
             ORDER BY g.id DESC LIMIT 40`,
            [dateStr],
            (err, rows) => {
                if (err) return res.status(500).json({ error: err.message });
                res.json(rows || []);
            }
        );
    });

    // =====================================================
    // ONBOARDED EDUCATION LEVELS & CLASSES
    // =====================================================

    app.get("/api/school/levels", (req, res) => {
        getActiveSchoolLevels((levels) => {
            res.json({
                all_levels: Object.keys(EDUCATION_LEVELS_MAP),
                levels_map: EDUCATION_LEVELS_MAP,
                active_levels: levels
            });
        });
    });

    async function syncEducationLevelClasses(validLevels) {
        await new Promise((resolve, reject) => {
            db.run(
                `INSERT INTO app_settings (setting_key, setting_value) VALUES ('school_levels', ?)
                 ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value`,
                [JSON.stringify(validLevels)],
                (err) => err ? reject(err) : resolve()
            );
        });
        // Remove leftover classes from unselected education levels (e.g. hide S1-S4 for Primary-only schools)
        if (validLevels.length > 0) {
            const placeholders = validLevels.map(() => "?").join(",");
            await new Promise(resolve => {
                db.run(
                    `DELETE FROM classes WHERE level_category IS NOT NULL AND level_category NOT IN (${placeholders})`,
                    validLevels,
                    () => resolve()
                );
            });
        }
        for (const lv of validLevels) {
            const classNames = EDUCATION_LEVELS_MAP[lv] || [];
            for (const cName of classNames) {
                await new Promise(resolve => {
                    db.run(
                        `INSERT INTO classes (name, grade_level, level_category) VALUES (?, ?, ?)
                         ON CONFLICT (name) DO UPDATE SET level_category = excluded.level_category`,
                        [cName, cName, lv],
                        () => resolve()
                    );
                });
            }
        }
    }

    function getSchoolProfile(cb) {
        db.all(
            `SELECT setting_key, setting_value FROM app_settings WHERE setting_key IN ('school_name', 'school_badge', 'school_levels')`,
            [],
            (err, rows) => {
                const map = {};
                (rows || []).forEach(r => { map[r.setting_key] = r.setting_value; });
                const active_levels = parseLevelsSetting(map.school_levels);
                cb({
                    school_name: map.school_name || "School OS",
                    school_badge: map.school_badge || "",
                    active_levels
                });
            }
        );
    }

    app.get("/api/school/profile", (req, res) => {
        // Optional auth header inspection so DOS/users of a specific portal get their own school branding
        let userEmail = (req.user && req.user.email) ? String(req.user.email).toLowerCase() : "";
        if (!userEmail && req.headers.authorization && req.headers.authorization.startsWith("Bearer ")) {
            try {
                const decoded = jwt.verify(req.headers.authorization.slice(7), JWT_SECRET);
                if (decoded && decoded.email) userEmail = String(decoded.email).toLowerCase();
            } catch (e) {}
        }
        const schoolCode = String(req.query.school || "").trim().toUpperCase();

        getSchoolProfile((profile) => {
            getJsonSetting("school_portals_registry", [], (portals) => {
                const list = Array.isArray(portals) ? portals : [];
                const matchedPortal = list.find(p =>
                    (schoolCode && String(p.code || "").toUpperCase() === schoolCode) ||
                    (userEmail && String(p.dos_email || "").toLowerCase() === userEmail)
                );
                const resolvedProfile = matchedPortal
                    ? {
                        school_name: matchedPortal.school_name || profile.school_name,
                        school_badge: matchedPortal.school_badge || profile.school_badge || "",
                        active_levels: (Array.isArray(matchedPortal.levels) && matchedPortal.levels.length > 0)
                            ? matchedPortal.levels
                            : profile.active_levels,
                        portal_code: matchedPortal.code
                    }
                    : profile;

                getS3Config((s3Cfg) => {
                    db.all(`SELECT id, title, subtitle, image_url, image_data, target_url FROM school_posters WHERE COALESCE(is_active, 1) = 1 ORDER BY id DESC LIMIT 12`, [], (errP, posters) => {
                        res.json({
                            ...resolvedProfile,
                            posters: posters || [],
                            s3_configured: Boolean((s3Cfg.bucket || process.env.AWS_S3_BUCKET) && (s3Cfg.access_key || process.env.AWS_ACCESS_KEY_ID)),
                            all_levels: Object.keys(EDUCATION_LEVELS_MAP),
                            levels_map: EDUCATION_LEVELS_MAP,
                            tenant_prefix: (matchedPortal && matchedPortal.code) || req.tenantPrefix || (req.user && req.user.prefix) || req.query.tenant || process.env.SCHOOL_PREFIX || "TSCH"
                        });
                    });
                });
            });
        });
    });

    // School Onboarding Profile — STRICTLY visible/editable by Tech only
    app.post("/api/school/profile", auth, async (req, res) => {
        if (!isTechRole(req.user)) {
            return res.status(403).json({ error: "Access denied: School Onboarding is restricted to System Tech only." });
        }

        const { school_name, school_badge, levels } = req.body;
        try {
            if (school_name !== undefined) {
                await new Promise((resolve, reject) => {
                    db.run(
                        `INSERT INTO app_settings (setting_key, setting_value) VALUES ('school_name', ?)
                         ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value`,
                        [String(school_name).trim() || "School OS"],
                        (err) => err ? reject(err) : resolve()
                    );
                });
            }
            if (school_badge !== undefined) {
                let badgeValue = String(school_badge || "");
                if (badgeValue.startsWith("data:")) {
                    try {
                        const stored = await persistDataUrlToStorage({
                            dataUrl: badgeValue,
                            folder: "badges",
                            fileName: "school_badge.png",
                            req
                        });
                        if (stored && stored.url) badgeValue = stored.url;
                    } catch (e) {}
                }
                await new Promise((resolve, reject) => {
                    db.run(
                        `INSERT INTO app_settings (setting_key, setting_value) VALUES ('school_badge', ?)
                         ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value`,
                        [badgeValue],
                        (err) => err ? reject(err) : resolve()
                    );
                });
            }
            if (levels !== undefined) {
                const rawLevels = Array.isArray(levels) ? levels : parseLevelsSetting(levels);
                const validLevels = rawLevels.filter(lv => Object.prototype.hasOwnProperty.call(EDUCATION_LEVELS_MAP, lv));
                await syncEducationLevelClasses(validLevels);
            }
            getSchoolProfile((profile) => res.json({ success: true, ...profile }));
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Tech-only Cloudflare R2 / Amazon S3 Storage Configuration
    app.get("/api/school/s3-config", auth, (req, res) => {
        if (!isTechRole(req.user)) return res.status(403).json({ error: "Only Tech can view storage configuration." });
        getS3Config((cfg) => {
            const eff = resolveS3RuntimeConfig(cfg);
            res.json({
                account_id: cfg.account_id || eff.accountId || "",
                bucket: cfg.bucket || eff.bucket || "",
                region: cfg.region || eff.region || (eff.isR2 ? "auto" : "us-east-1"),
                access_key: cfg.access_key || eff.accessKey || "",
                secret_key_set: Boolean(cfg.secret_key || process.env.R2_SECRET_ACCESS_KEY || process.env.AWS_SECRET_ACCESS_KEY),
                endpoint: cfg.endpoint || eff.customEndpoint || "",
                public_url: cfg.public_url || eff.publicBase || "",
                active_provider: eff.configured ? eff.provider : "system-db",
                is_r2: eff.isR2
            });
        });
    });

    app.post("/api/school/s3-config", auth, (req, res) => {
        if (!isTechRole(req.user)) return res.status(403).json({ error: "Only Tech can update Cloudflare R2 / S3 storage settings." });
        const { account_id, bucket, region, access_key, secret_key, endpoint, public_url } = req.body;
        getS3Config((prev) => {
            const cleanAccount = String(account_id || "").trim();
            let cleanEndpoint = String(endpoint || "").trim();
            if (!cleanEndpoint && cleanAccount) {
                cleanEndpoint = `https://${cleanAccount}.r2.cloudflarestorage.com`;
            }
            const isR2 = Boolean(cleanAccount || cleanEndpoint.includes("r2.cloudflarestorage.com"));
            const cleanBucket = String(bucket || "").trim();
            const cleanAccess = String(access_key || "").trim();
            const nextCfg = {
                account_id: cleanAccount,
                bucket: cleanBucket,
                region: String(region || (isR2 ? "auto" : "us-east-1")).trim(),
                access_key: cleanAccess,
                secret_key: req.body.clear
                    ? ""
                    : ((secret_key && String(secret_key).trim())
                        ? String(secret_key).trim()
                        : ((cleanBucket || cleanAccess) ? (prev.secret_key || "") : "")),
                endpoint: cleanEndpoint,
                public_url: String(public_url || "").trim()
            };
            db.run(
                `INSERT INTO app_settings (setting_key, setting_value) VALUES ('s3_config', ?)
                 ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value`,
                [JSON.stringify(nextCfg)],
                (err) => {
                    if (err) return res.status(500).json({ error: err.message });
                    const eff = resolveS3RuntimeConfig(nextCfg);
                    res.json({ success: true, s3_configured: eff.configured, provider: eff.configured ? eff.provider : "system-db" });
                }
            );
        });
    });

    app.post("/api/school/s3-test", auth, async (req, res) => {
        if (!isTechRole(req.user)) return res.status(403).json({ error: "Only Tech can test storage connection." });
        getS3Config(async (prev) => {
            try {
                const candidate = {
                    account_id: req.body.account_id !== undefined ? req.body.account_id : prev.account_id,
                    bucket: req.body.bucket !== undefined ? req.body.bucket : prev.bucket,
                    region: req.body.region !== undefined ? req.body.region : prev.region,
                    access_key: req.body.access_key !== undefined ? req.body.access_key : prev.access_key,
                    secret_key: (req.body.secret_key && String(req.body.secret_key).trim()) ? req.body.secret_key : prev.secret_key,
                    endpoint: req.body.endpoint !== undefined ? req.body.endpoint : prev.endpoint,
                    public_url: req.body.public_url !== undefined ? req.body.public_url : prev.public_url
                };
                const result = await testS3Connection({ s3Config: candidate });
                if (!result.ok) return res.status(400).json(result);
                res.json(result);
            } catch (err) {
                res.status(400).json({ ok: false, error: err.message });
            }
        });
    });

    // Unified System Storage + Optional Amazon S3 Media Upload (Ebooks, Passport Photos, Badges, Banner Posters)
    app.post("/api/school/media/upload", auth, async (req, res) => {
        const { data_url, folder, file_name, mime_type } = req.body;
        if (!data_url) return res.status(400).json({ error: "No file data provided." });
        try {
            const s3Cfg = await new Promise(resolve => getS3Config(resolve));
            const out = await uploadMedia({
                dataUrl: data_url,
                folder: folder || "general",
                fileName: file_name || "upload.bin",
                mimeType: mime_type,
                s3Config: s3Cfg,
                tenantPrefix: resolveTenantPrefix(req),
                db,
                uploadedBy: req.user.name || req.user.role || "Staff"
            });
            res.json({ success: true, ...out });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.get("/api/school/storage/files", auth, (req, res) => {
        const folder = (req.query.folder || "").trim();
        let sql = `SELECT id, asset_key, folder, file_name, mime_type, size_bytes, storage_provider, external_url, uploaded_by, created_at FROM media_assets`;
        const params = [];
        if (folder && folder !== "ALL") {
            sql += ` WHERE folder = ?`;
            params.push(folder);
        }
        sql += ` ORDER BY id DESC LIMIT 120`;
        db.all(sql, params, (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            const list = (rows || []).map(r => ({
                ...r,
                url: (r.external_url && (r.external_url.startsWith("http://") || r.external_url.startsWith("https://") || r.external_url.startsWith("/")))
                    ? r.external_url
                    : `/api/media/${encodeURIComponent(resolveTenantPrefix(req))}/${encodeURIComponent(r.asset_key)}`
            }));
            const totalBytes = list.reduce((sum, r) => sum + Number(r.size_bytes || 0), 0);
            const byFolder = {};
            list.forEach(r => {
                const k = r.folder || "general";
                if (!byFolder[k]) byFolder[k] = { count: 0, bytes: 0 };
                byFolder[k].count += 1;
                byFolder[k].bytes += Number(r.size_bytes || 0);
            });
            res.json({ files: list, total_files: list.length, total_bytes: totalBytes, by_folder: byFolder });
        });
    });

    app.delete("/api/school/storage/files/:id", auth, (req, res) => {
        const allowed = ["Tech", "System Technician", "DOS", "Admin", "Headteacher", "CEO"];
        if (!allowed.includes(req.user.role)) return res.status(403).json({ error: "Forbidden" });
        db.get(`SELECT asset_key, external_url, storage_provider FROM media_assets WHERE id = ?`, [req.params.id], (e, row) => {
            if (row && row.asset_key) {
                deleteLocalCache(resolveTenantPrefix(req), row.asset_key);
                if (row.storage_provider && !["system-db", "local-storage"].includes(row.storage_provider)) {
                    getS3Config((s3Cfg) => {
                        deleteRemoteMedia({
                            s3Config: s3Cfg,
                            assetKey: row.asset_key,
                            externalUrl: row.external_url,
                            storageProvider: row.storage_provider
                        });
                    });
                }
            }
            db.run(`DELETE FROM media_assets WHERE id = ?`, [req.params.id], function(err) {
                if (err) return res.status(500).json({ error: err.message });
                res.json({ success: true });
            });
        });
    });

    // School Banner Posters
    app.get("/api/school/posters", (req, res) => {
        db.all(`SELECT * FROM school_posters WHERE COALESCE(is_active, 1) = 1 ORDER BY id DESC LIMIT 15`, [], (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json(rows || []);
        });
    });

    app.post("/api/school/posters", auth, async (req, res) => {
        const allowed = ["Tech", "System Technician", "DOS", "Admin", "Headteacher", "CEO"];
        if (!allowed.includes(req.user.role)) return res.status(403).json({ error: "Forbidden" });
        const { title, subtitle, image_data, image_url, target_url } = req.body;
        if (!title) return res.status(400).json({ error: "Poster title is required." });
        let storedUrl = image_url || "";
        if (!storedUrl && image_data) {
            try {
                const up = await persistDataUrlToStorage({
                    dataUrl: image_data,
                    folder: "posters",
                    fileName: `${title}.png`,
                    req
                });
                if (up && up.url) storedUrl = up.url;
            } catch (e) {}
        }
        db.run(
            `INSERT INTO school_posters (title, subtitle, image_url, image_data, target_url, is_active) VALUES (?, ?, ?, ?, ?, 1)`,
            [title.trim(), subtitle || "", storedUrl || null, storedUrl ? null : (image_data || null), target_url || ""],
            function(err) {
                if (err) return res.status(500).json({ error: err.message });
                res.json({ success: true, id: this.lastID, image_url: storedUrl });
            }
        );
    });

    app.delete("/api/school/posters/:id", auth, (req, res) => {
        const allowed = ["Tech", "System Technician", "DOS", "Admin", "Headteacher", "CEO"];
        if (!allowed.includes(req.user.role)) return res.status(403).json({ error: "Forbidden" });
        db.run(`DELETE FROM school_posters WHERE id = ?`, [req.params.id], function(err) {
            if (err) return res.status(500).json({ error: err.message });
            res.json({ success: true });
        });
    });

    app.post("/api/school/levels", auth, async (req, res) => {
        const allowed = ["DOS", "Admin", "Headteacher", "CEO", "System Technician", "Tech"];
        if (!allowed.includes(req.user.role)) return res.status(403).json({ error: "Forbidden" });

        const rawLevels = Array.isArray(req.body.levels) ? req.body.levels : parseLevelsSetting(req.body.levels);
        const validLevels = rawLevels.filter(lv => Object.prototype.hasOwnProperty.call(EDUCATION_LEVELS_MAP, lv));
        try {
            await syncEducationLevelClasses(validLevels);
            res.json({ success: true, active_levels: validLevels });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.get("/api/school/classes", (req, res) => {
        getActiveSchoolLevels((activeLevels) => {
            db.all(`SELECT * FROM classes ORDER BY grade_level, name`, [], (err, rows) => {
                if (err) return res.status(500).json({ error: err.message });
                res.json(filterClassesByLevels(rows || [], activeLevels));
            });
        });
    });

    app.post("/api/school/classes", (req, res) => {
        const { name, grade_level, level_category } = req.body;
        if (!name) return res.status(400).json({ error: "Class name required" });
        db.run(`INSERT INTO classes (name, grade_level, level_category) VALUES (?, ?, ?)`, [name, grade_level || name, level_category || name], function(err) {
            if (err) return res.status(500).json({ error: err.message });
            res.json({ success: true, class_id: this.lastID });
        });
    });

    app.delete("/api/school/classes/:id", (req, res) => {
        db.run(`DELETE FROM classes WHERE id = ?`, [req.params.id], function(err) {
            if (err) return res.status(500).json({ error: err.message });
            res.json({ success: true });
        });
    });

    app.get("/api/school/subjects", (req, res) => {
        const { level, class_id } = req.query;
        let sql = `SELECT * FROM subjects WHERE 1=1`;
        const params = [];
        if (level) { sql += ` AND level = ?`; params.push(level); }
        if (class_id) { sql += ` AND class_id = ?`; params.push(class_id); }
        sql += ` ORDER BY name`;
        db.all(sql, params, (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json(rows || []);
        });
    });

    app.get("/api/school/subjects/by-level", (req, res) => {
        db.all(
            `SELECT level, COUNT(*) as count FROM subjects WHERE level IS NOT NULL GROUP BY level ORDER BY level`,
            [],
            (err, rows) => {
                if (err) return res.status(500).json({ error: err.message });
                res.json(rows || []);
            }
        );
    });

    app.post("/api/school/subjects", async (req, res) => {
        const { name, code, level, levels } = req.body;
        if (!name) return res.status(400).json({ error: "Subject name is required" });
        const subjectCode = code || name.substring(0, 5).toUpperCase().replace(/\s/g, "");
        const targetLevels = levels && Array.isArray(levels) && levels.length > 0 ? levels : [level || "General"];
        const errors = [];
        const inserted = [];
        for (const lv of targetLevels) {
            await new Promise(resolve => {
                db.run(
                    `INSERT INTO subjects (name, code, level) VALUES (?, ?, ?)`,
                    [name, subjectCode, lv],
                    function(err) {
                        if (err) {
                            if (!(err.code === "23505" || (err.message && err.message.includes("unique")))) {
                                errors.push(`${lv}: ${err.message}`);
                            }
                        } else {
                            inserted.push({ id: this.lastID, level: lv });
                        }
                        resolve();
                    }
                );
            });
        }
        if (inserted.length === 0 && errors.length > 0) return res.status(400).json({ error: errors.join("; ") });
        res.json({ success: true, inserted, errors });
    });

    app.delete("/api/school/subjects/:id", (req, res) => {
        db.run(`DELETE FROM subjects WHERE id = ?`, [req.params.id], function(err) {
            if (err) return res.status(500).json({ error: err.message });
            if (this.changes === 0) return res.status(404).json({ error: "Subject not found" });
            res.json({ success: true });
        });
    });

    // =====================================================
    // FULL CURRICULUM SUBJECTS, CLASS SUBJECTS & STUDENT SUBJECTS (MAX 10 / 8 CORE AT O-LEVEL)
    // =====================================================
    const FULL_CURRICULUM_SUBJECTS = [
        // Nursery
        { name: "Reading & Literacy", code: "LIT", level: "Nursery", is_core: 1 },
        { name: "Numeracy", code: "NUM", level: "Nursery", is_core: 1 },
        { name: "Health & Hygiene", code: "HLTH", level: "Nursery", is_core: 1 },
        { name: "Creative Arts & Play", code: "CAP", level: "Nursery", is_core: 0 },
        { name: "Music & Rhymes", code: "MURH", level: "Nursery", is_core: 0 },
        // Primary
        { name: "Mathematics", code: "MATH", level: "Primary", is_core: 1 },
        { name: "English Language", code: "ENG", level: "Primary", is_core: 1 },
        { name: "Integrated Science", code: "SCI", level: "Primary", is_core: 1 },
        { name: "Social Studies", code: "SST", level: "Primary", is_core: 1 },
        { name: "Christian Religious Education (CRE)", code: "CRE", level: "Primary", is_core: 0 },
        { name: "Islamic Religious Education (IRE)", code: "IRE", level: "Primary", is_core: 0 },
        { name: "Luganda", code: "LUG", level: "Primary", is_core: 0 },
        { name: "Physical Education", code: "PE", level: "Primary", is_core: 0 },
        { name: "Art & Crafts", code: "ART", level: "Primary", is_core: 0 },
        { name: "Music, Dance & Drama", code: "MDD", level: "Primary", is_core: 0 },
        // Secondary O-Level (8 Core Compulsory + Electives, Max 10 per student)
        { name: "Mathematics", code: "MATH", level: "Secondary O-Level", is_core: 1 },
        { name: "English Language", code: "ENG", level: "Secondary O-Level", is_core: 1 },
        { name: "Biology", code: "BIO", level: "Secondary O-Level", is_core: 1 },
        { name: "Chemistry", code: "CHEM", level: "Secondary O-Level", is_core: 1 },
        { name: "Physics", code: "PHY", level: "Secondary O-Level", is_core: 1 },
        { name: "Geography", code: "GEO", level: "Secondary O-Level", is_core: 1 },
        { name: "History & Political Education", code: "HIST", level: "Secondary O-Level", is_core: 1 },
        { name: "Entrepreneurship", code: "ENT", level: "Secondary O-Level", is_core: 1 },
        { name: "Christian Religious Education (CRE)", code: "CRE", level: "Secondary O-Level", is_core: 0 },
        { name: "Islamic Religious Education (IRE)", code: "IRE", level: "Secondary O-Level", is_core: 0 },
        { name: "Agriculture", code: "AGRI", level: "Secondary O-Level", is_core: 0 },
        { name: "Information & Comm. Technology (ICT)", code: "ICT", level: "Secondary O-Level", is_core: 0 },
        { name: "Luganda", code: "LUG", level: "Secondary O-Level", is_core: 0 },
        { name: "Kiswahili", code: "KISW", level: "Secondary O-Level", is_core: 0 },
        { name: "French", code: "FREN", level: "Secondary O-Level", is_core: 0 },
        { name: "Literature in English", code: "LITR", level: "Secondary O-Level", is_core: 0 },
        { name: "Fine Art & Design", code: "ARTD", level: "Secondary O-Level", is_core: 0 },
        { name: "Commerce", code: "COMM", level: "Secondary O-Level", is_core: 0 },
        { name: "Physical Education", code: "PE", level: "Secondary O-Level", is_core: 0 },
        { name: "Nutrition & Food Technology", code: "NFT", level: "Secondary O-Level", is_core: 0 },
        { name: "Music", code: "MUS", level: "Secondary O-Level", is_core: 0 },
        // Secondary A-Level
        { name: "General Paper", code: "GP", level: "Secondary A-Level", is_core: 1 },
        { name: "Subsidiary Mathematics", code: "SUBM", level: "Secondary A-Level", is_core: 0 },
        { name: "Subsidiary ICT", code: "SUBI", level: "Secondary A-Level", is_core: 0 },
        { name: "Pure Mathematics", code: "PMAT", level: "Secondary A-Level", is_core: 0 },
        { name: "Physics", code: "PHY", level: "Secondary A-Level", is_core: 0 },
        { name: "Chemistry", code: "CHEM", level: "Secondary A-Level", is_core: 0 },
        { name: "Biology", code: "BIO", level: "Secondary A-Level", is_core: 0 },
        { name: "Economics", code: "ECON", level: "Secondary A-Level", is_core: 0 },
        { name: "History", code: "HIST", level: "Secondary A-Level", is_core: 0 },
        { name: "Geography", code: "GEO", level: "Secondary A-Level", is_core: 0 },
        { name: "Divinity (CRE)", code: "CRE", level: "Secondary A-Level", is_core: 0 },
        { name: "Islamic Religious Education (IRE)", code: "IRE", level: "Secondary A-Level", is_core: 0 },
        { name: "Entrepreneurship", code: "ENT", level: "Secondary A-Level", is_core: 0 },
        { name: "Literature in English", code: "LITR", level: "Secondary A-Level", is_core: 0 },
        { name: "Art & Design", code: "ARTD", level: "Secondary A-Level", is_core: 0 },
        { name: "Agriculture", code: "AGRI", level: "Secondary A-Level", is_core: 0 },
        // University
        { name: "Communication Skills", code: "COMS", level: "University", is_core: 1 },
        { name: "Research Methods", code: "RESM", level: "University", is_core: 1 },
        { name: "Computer Applications", code: "COMP", level: "University", is_core: 1 },
        { name: "Ethics & Integrity", code: "ETHC", level: "University", is_core: 0 },
        { name: "Business Management", code: "BMGT", level: "University", is_core: 0 },
        { name: "Software Engineering", code: "SWEG", level: "University", is_core: 0 }
    ];

    app.post("/api/school/subjects/seed-curriculum", auth, async (req, res) => {
        const allowed = ["DOS", "Admin", "Headteacher", "CEO", "System Technician", "Tech"];
        if (!allowed.includes(req.user.role)) return res.status(403).json({ error: "Only DOS or Admin can seed curriculum subjects." });

        let added = 0;
        for (const item of FULL_CURRICULUM_SUBJECTS) {
            await new Promise(resolve => {
                db.get(
                    `SELECT id FROM subjects WHERE LOWER(name) = LOWER(?) AND (LOWER(COALESCE(level,'')) = LOWER(?) OR level IS NULL) LIMIT 1`,
                    [item.name, item.level],
                    (err, row) => {
                        if (row) {
                            db.run(`UPDATE subjects SET level = ?, code = COALESCE(code, ?), is_core = ? WHERE id = ?`, [item.level, item.code, item.is_core, row.id], () => resolve());
                        } else {
                            db.run(
                                `INSERT INTO subjects (name, code, level, is_core) VALUES (?, ?, ?, ?)`,
                                [item.name, item.code, item.level, item.is_core],
                                function(e2) {
                                    if (!e2) added++;
                                    resolve();
                                }
                            );
                        }
                    }
                );
            });
        }
        res.json({ success: true, total_curriculum: FULL_CURRICULUM_SUBJECTS.length, added });
    });

    app.get("/api/school/class-subjects", auth, (req, res) => {
        const { class_id } = req.query;
        if (!class_id) return res.status(400).json({ error: "class_id required" });
        db.all(
            `SELECT cs.id, cs.class_id, cs.subject_id, cs.is_core, s.name, s.code, s.level
             FROM class_subjects cs
             JOIN subjects s ON cs.subject_id = s.id
             WHERE cs.class_id = ?
             ORDER BY cs.is_core DESC, s.name`,
            [class_id],
            (err, rows) => {
                if (err) return res.status(500).json({ error: err.message });
                res.json(rows || []);
            }
        );
    });

    app.post("/api/school/class-subjects", auth, async (req, res) => {
        const allowed = ["DOS", "Admin", "Headteacher", "CEO", "System Technician", "Tech"];
        if (!allowed.includes(req.user.role)) return res.status(403).json({ error: "Only DOS or Admin can configure class subjects." });
        const { class_id, subjects } = req.body; // subjects: [{ subject_id, is_core }]
        if (!class_id || !Array.isArray(subjects)) {
            return res.status(400).json({ error: "class_id and subjects array required." });
        }

        await new Promise(resolve => db.run(`DELETE FROM class_subjects WHERE class_id = ?`, [class_id], () => resolve()));
        let saved = 0;
        for (const s of subjects) {
            const sid = Number(s.subject_id || s);
            const isCore = s.is_core ? 1 : 0;
            if (!sid) continue;
            await new Promise(resolve => {
                db.run(
                    `INSERT INTO class_subjects (class_id, subject_id, is_core) VALUES (?, ?, ?)`,
                    [class_id, sid, isCore],
                    (e) => { if (!e) saved++; resolve(); }
                );
            });
        }
        res.json({ success: true, class_id: Number(class_id), saved });
    });

    app.get("/api/school/student-subjects", auth, (req, res) => {
        const { student_id } = req.query;
        if (!student_id) return res.status(400).json({ error: "student_id required" });
        db.all(
            `SELECT ss.id, ss.student_id, ss.class_id, ss.subject_id, ss.is_core, s.name, s.code, s.level
             FROM student_subjects ss
             JOIN subjects s ON ss.subject_id = s.id
             WHERE ss.student_id = ?
             ORDER BY ss.is_core DESC, s.name`,
            [student_id],
            (err, rows) => {
                if (err) return res.status(500).json({ error: err.message });
                res.json(rows || []);
            }
        );
    });

    app.post("/api/school/student-subjects", auth, async (req, res) => {
        const allowed = ["DOS", "Admin", "Headteacher", "CEO", "System Technician", "Tech"];
        if (!allowed.includes(req.user.role)) return res.status(403).json({ error: "Only DOS or Admin can assign student subjects." });
        const { student_id, class_id, subject_ids, max_subjects = 10 } = req.body;
        if (!student_id || !Array.isArray(subject_ids)) {
            return res.status(400).json({ error: "student_id and subject_ids array required." });
        }
        const uniqueIds = Array.from(new Set(subject_ids.map(Number).filter(Boolean)));
        const limit = Number(max_subjects) > 0 ? Number(max_subjects) : 10;
        if (uniqueIds.length > limit) {
            return res.status(400).json({ error: `A student can take at most ${limit} subjects (you selected ${uniqueIds.length}).` });
        }

        const coreRows = class_id
            ? await new Promise(resolve => db.all(`SELECT subject_id FROM class_subjects WHERE class_id = ? AND is_core = 1`, [class_id], (e, r) => resolve(r || [])))
            : [];
        const coreSet = new Set(coreRows.map(r => Number(r.subject_id)));

        await new Promise(resolve => db.run(`DELETE FROM student_subjects WHERE student_id = ?`, [student_id], () => resolve()));
        let saved = 0;
        for (const sid of uniqueIds) {
            await new Promise(resolve => {
                db.run(
                    `INSERT INTO student_subjects (student_id, class_id, subject_id, is_core) VALUES (?, ?, ?, ?)`,
                    [student_id, class_id || null, sid, coreSet.has(sid) ? 1 : 0],
                    (e) => { if (!e) saved++; resolve(); }
                );
            });
        }
        res.json({ success: true, student_id: Number(student_id), saved, max_subjects: limit });
    });

    // =====================================================
    // TEACHER ASSIGNMENTS & TIMETABLE (Teacher sees ONLY their timetable)
    // =====================================================

    app.get("/api/school/teacher-assignments", (req, res) => {
        const { teacher_id } = req.query;
        let sql = `SELECT ta.id, ta.teacher_id, ta.class_id, ta.subject_id,
                   c.name as class_name, c.grade_level, s.name as subject_name,
                   u.first_name as teacher_first, u.last_name as teacher_last
                   FROM teacher_assignments ta
                   LEFT JOIN classes c ON ta.class_id = c.id
                   LEFT JOIN subjects s ON ta.subject_id = s.id
                   LEFT JOIN users u ON ta.teacher_id = u.id
                   WHERE 1=1`;
        const params = [];
        if (teacher_id) { sql += ` AND ta.teacher_id = ?`; params.push(teacher_id); }
        sql += ` ORDER BY c.grade_level, c.name, s.name`;
        db.all(sql, params, (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json(rows || []);
        });
    });

    app.post("/api/school/teacher-assignments", (req, res) => {
        const { teacher_id, class_id, subject_id } = req.body;
        db.run(
            `INSERT INTO teacher_assignments (teacher_id, class_id, subject_id) VALUES (?,?,?) ON CONFLICT(teacher_id, class_id, subject_id) DO NOTHING`,
            [teacher_id, class_id, subject_id],
            function(err) {
                if (err) return res.status(500).json({ error: err.message });
                res.json({ success: true, assignment_id: this.lastID });
            }
        );
    });

    app.delete("/api/school/teacher-assignments/:id", (req, res) => {
        db.run(`DELETE FROM teacher_assignments WHERE id = ?`, [req.params.id], function(err) {
            if (err) return res.status(500).json({ error: err.message });
            res.json({ success: true });
        });
    });

    // Timetable: Teachers ONLY see their own slots; DOS/Admin see all
    app.get("/api/school/timetable", auth, (req, res) => {
        const isTeacher = req.user.role === "Teacher";
        const filterTeacherId = isTeacher ? req.user.id : req.query.teacher_id;
        const filterClassId = req.query.class_id;

        let sql = `
            SELECT tt.*,
                   c.name as class_name,
                   s.name as subject_name,
                   u.first_name as teacher_first, u.last_name as teacher_last
            FROM school_timetable tt
            LEFT JOIN classes c ON tt.class_id = c.id
            LEFT JOIN subjects s ON tt.subject_id = s.id
            LEFT JOIN users u ON tt.teacher_id = u.id
            WHERE 1=1
        `;
        const params = [];
        if (filterTeacherId) {
            sql += ` AND tt.teacher_id = ?`;
            params.push(filterTeacherId);
        }
        if (filterClassId) {
            sql += ` AND tt.class_id = ?`;
            params.push(filterClassId);
        }
        sql += ` ORDER BY CASE tt.day_of_week WHEN 'MON' THEN 1 WHEN 'TUE' THEN 2 WHEN 'WED' THEN 3 WHEN 'THU' THEN 4 WHEN 'FRI' THEN 5 WHEN 'SAT' THEN 6 ELSE 7 END, tt.start_minutes ASC`;

        db.all(sql, params, (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            const formatted = (rows || []).map(r => ({
                ...r,
                start_time: formatMinutes(r.start_minutes),
                end_time: formatMinutes(r.end_minutes)
            }));
            res.json(formatted);
        });
    });

    app.post("/api/school/timetable", auth, (req, res) => {
        const allowed = ["DOS", "Admin", "Headteacher", "CEO", "System Technician", "Tech"];
        if (!allowed.includes(req.user.role)) return res.status(403).json({ error: "Only DOS or Admin can manage timetable slots" });

        const { teacher_id, class_id, subject_id, day_of_week, start_time, end_time, start_minutes, end_minutes, room } = req.body;
        if (!teacher_id || !class_id || !subject_id || !day_of_week) {
            return res.status(400).json({ error: "Teacher, class, subject, and day are required" });
        }
        const startMins = start_minutes !== undefined ? parseInt(start_minutes, 10) : parseMinutes(start_time || "08:00");
        const endMins = end_minutes !== undefined ? parseInt(end_minutes, 10) : parseMinutes(end_time || "09:00");

        db.run(
            `INSERT INTO school_timetable (teacher_id, class_id, subject_id, day_of_week, start_minutes, end_minutes, room) VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [teacher_id, class_id, subject_id, String(day_of_week).toUpperCase(), startMins, endMins, room || "Main Block"],
            function(err) {
                if (err) return res.status(500).json({ error: err.message });
                // Ensure teacher_assignments also links this teacher to class+subject so roll call/marks work seamlessly
                db.run(
                    `INSERT INTO teacher_assignments (teacher_id, class_id, subject_id) VALUES (?, ?, ?) ON CONFLICT(teacher_id, class_id, subject_id) DO NOTHING`,
                    [teacher_id, class_id, subject_id],
                    () => {}
                );
                res.json({ success: true, id: this.lastID });
            }
        );
    });

    app.delete("/api/school/timetable/:id", auth, (req, res) => {
        const allowed = ["DOS", "Admin", "Headteacher", "CEO", "System Technician", "Tech"];
        if (!allowed.includes(req.user.role)) return res.status(403).json({ error: "Forbidden" });
        db.run(`DELETE FROM school_timetable WHERE id = ?`, [req.params.id], function(err) {
            if (err) return res.status(500).json({ error: err.message });
            res.json({ success: true });
        });
    });

    // Teacher Roll Call: ONLY students enrolled in that exact class
    app.get("/api/school/teacher/class-students", auth, (req, res) => {
        const { class_id, subject_id } = req.query;
        if (!class_id) return res.status(400).json({ error: "class_id required" });

        const fetchExactClassStudents = () => {
            db.get(`SELECT id, name FROM classes WHERE id = ?`, [class_id], (err, cls) => {
                if (err || !cls) return res.status(404).json({ error: "Class not found" });
                db.all(
                    `SELECT id, student_id, first_name, last_name, gender, grade, class_id, barcode, status
                     FROM students
                     WHERE status != 'REJECTED' AND (class_id = ? OR LOWER(grade) = LOWER(?))
                     ORDER BY last_name, first_name`,
                    [cls.id, cls.name],
                    (err2, students) => {
                        if (err2) return res.status(500).json({ error: err2.message });
                        const allSt = students || [];
                        if (!subject_id) {
                            return res.json({ class: cls, students: allSt });
                        }
                        const stIds = allSt.map(s => s.id);
                        if (stIds.length === 0) return res.json({ class: cls, students: [] });
                        db.all(
                            `SELECT student_id, subject_id FROM student_subjects WHERE student_id IN (${stIds.map(() => '?').join(',')})`,
                            stIds,
                            (err3, enrollRows) => {
                                if (err3 || !enrollRows || enrollRows.length === 0) {
                                    return res.json({ class: cls, students: allSt, filtered_by_subject: false });
                                }
                                const enrolledIds = new Set(enrollRows.map(r => Number(r.student_id)));
                                const takingThis = new Set(enrollRows.filter(r => Number(r.subject_id) === Number(subject_id)).map(r => Number(r.student_id)));
                                // Students who have customized subject lists only appear if they take this subject; students with no list yet appear by default
                                const filtered = allSt.filter(s => !enrolledIds.has(Number(s.id)) || takingThis.has(Number(s.id)));
                                res.json({ class: cls, students: filtered, filtered_by_subject: true });
                            }
                        );
                    }
                );
            });
        };

        if (req.user.role === "Teacher") {
            // Verify teacher actually takes this class
            db.get(
                `SELECT 1 as ok FROM teacher_assignments WHERE teacher_id = ? AND class_id = ?
                 UNION
                 SELECT 1 as ok FROM school_timetable WHERE teacher_id = ? AND class_id = ?
                 LIMIT 1`,
                [req.user.id, class_id, req.user.id, class_id],
                (err, allowedRow) => {
                    if (err) return res.status(500).json({ error: err.message });
                    if (!allowedRow) return res.status(403).json({ error: "Access denied: You are not assigned to this class." });
                    fetchExactClassStudents();
                }
            );
        } else {
            fetchExactClassStudents();
        }
    });

    app.get("/api/school/timetable/current-slot", (req, res) => {
        const { teacher_id } = req.query;
        if (!teacher_id) return res.status(400).json({ error: "teacher_id required" });
        const days = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];
        const now = new Date();
        const dayName = days[now.getDay()];
        const nowMinutes = now.getHours() * 60 + now.getMinutes();
        db.all(`
            SELECT sta.*, c.name as class_name, s.name as subject_name, c.id as class_id, s.id as subject_id
            FROM school_timetable sta
            LEFT JOIN classes c ON sta.class_id = c.id
            LEFT JOIN subjects s ON sta.subject_id = s.id
            WHERE sta.teacher_id = ? AND sta.day_of_week = ?
        `, [teacher_id, dayName], (err, rows) => {
            if (err) return res.json({ slot: null, message: "No school timetable configured yet." });
            const active = (rows || []).find(r => nowMinutes >= r.start_minutes && nowMinutes < r.end_minutes);
            res.json({ slot: active || null });
        });
    });

    app.get("/api/school/teacher/schedule", auth, (req, res) => {
        const isTeacher = req.user.role === "Teacher";
        const filterTeacherId = isTeacher ? req.user.id : (req.query.teacher_id || req.user.id);
        db.all(`
            SELECT tt.*, c.name as class_name, s.name as subject_name
            FROM school_timetable tt
            LEFT JOIN classes c ON tt.class_id = c.id
            LEFT JOIN subjects s ON tt.subject_id = s.id
            WHERE tt.teacher_id = ?
            ORDER BY CASE tt.day_of_week WHEN 'MON' THEN 1 WHEN 'TUE' THEN 2 WHEN 'WED' THEN 3 WHEN 'THU' THEN 4 WHEN 'FRI' THEN 5 WHEN 'SAT' THEN 6 ELSE 7 END, tt.start_minutes ASC
        `, [filterTeacherId], (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            const dayIdxMap = { SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6 };
            const now = new Date();
            const nowDayIdx = now.getDay();
            const nowMins = now.getHours() * 60 + now.getMinutes();
            const formatted = (rows || []).map(r => ({
                ...r,
                start_time: formatMinutes(r.start_minutes),
                end_time: formatMinutes(r.end_minutes)
            }));

            let current_slot = null;
            let next_slot = null;
            let minDelta = Infinity;

            formatted.forEach(s => {
                const sDayIdx = dayIdxMap[(s.day_of_week || "").toUpperCase()];
                if (sDayIdx === undefined) return;
                if (sDayIdx === nowDayIdx && nowMins >= s.start_minutes && nowMins < s.end_minutes) {
                    current_slot = s;
                    return;
                }
                let dayDiff = (sDayIdx - nowDayIdx + 7) % 7;
                if (dayDiff === 0 && s.start_minutes <= nowMins) dayDiff = 7;
                const totalDelta = dayDiff * 1440 + (s.start_minutes - nowMins);
                if (totalDelta > 0 && totalDelta < minDelta) {
                    minDelta = totalDelta;
                    const hrs = Math.floor(totalDelta / 60);
                    const mins = totalDelta % 60;
                    const label = dayDiff === 0
                        ? (hrs > 0 ? `Today in ${hrs}h ${mins}m` : `In ${mins} min${mins === 1 ? "" : "s"}`)
                        : (dayDiff === 1 ? `Tomorrow at ${s.start_time}` : `${s.day_of_week} at ${s.start_time}`);
                    next_slot = { ...s, starts_in_label: label };
                }
            });

            res.json({
                slots: formatted,
                current_slot,
                next_slot,
                now_day: Object.keys(dayIdxMap).find(k => dayIdxMap[k] === nowDayIdx) || "MON"
            });
        });
    });

    // =====================================================
    // ACTIVE TERM & CLASS ATTENDANCE (ROLL CALL)
    // =====================================================

    app.get("/api/school/active-term", (req, res) => {
        db.get(
            `SELECT term, year FROM term_fees ORDER BY year DESC, CASE term WHEN 'Term 3' THEN 3 WHEN 'Term 2' THEN 2 WHEN 'Term 1' THEN 1 ELSE 0 END DESC LIMIT 1`,
            [],
            (err, row) => {
                if (err || !row) {
                    return res.json({ term: "Term 1", year: new Date().getFullYear().toString() });
                }
                res.json({ term: row.term, year: row.year.toString() });
            }
        );
    });

    app.post("/api/school/class-attendance", (req, res) => {
        const { class_id, subject_id, teacher_id, date, attendance } = req.body;
        if (!class_id || !subject_id || !teacher_id || !attendance) {
            return res.status(400).json({ error: "Missing required fields" });
        }
        const today = date || todayISO();
        if (attendance.length === 0) return res.json({ success: true, inserted: 0 });
        let completed = 0, errors = 0;
        attendance.forEach(a => {
            db.run(
                `INSERT INTO class_attendance (student_id, class_id, subject_id, teacher_id, date, status)
                 VALUES (?,?,?,?,?,?)
                 ON CONFLICT(student_id, class_id, subject_id, date) DO UPDATE SET status = excluded.status, teacher_id = excluded.teacher_id`,
                [a.student_id, class_id, subject_id, teacher_id, today, a.status],
                function(err) {
                    if (err) errors++;
                    completed++;
                    if (completed === attendance.length) {
                        if (io) io.emit("db_updated", { module: "class_attendance" });
                        res.json({ success: true, inserted: completed - errors, errors });
                    }
                }
            );
        });
    });

    app.get("/api/school/class-attendance/missing", (req, res) => {
        const date = req.query.date || todayISO();
        db.all(`
            SELECT ca.date, ca.status,
                   s.first_name, s.last_name, s.id as student_id, s.student_id as student_code,
                   c.name as class_name, sub.name as subject_name
            FROM class_attendance ca
            LEFT JOIN students s ON ca.student_id = s.id
            LEFT JOIN classes c ON ca.class_id = c.id
            LEFT JOIN subjects sub ON ca.subject_id = sub.id
            WHERE ca.date = ? AND ca.status = 'ABSENT'
            ORDER BY c.name, sub.name, s.last_name
        `, [date], (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json(rows || []);
        });
    });

    // =====================================================
    // MARKS, NOTES, REPORTS & DOS OVERSIGHT
    // =====================================================

    function getMarksDeadline(cb) {
        getAppSetting("marks_deadline", (raw) => {
            cb(raw ? String(raw).trim() : "");
        });
    }

    function isDeadlinePassed(deadlineStr) {
        if (!deadlineStr) return false;
        const d = new Date(deadlineStr);
        if (isNaN(d.getTime())) return false;
        return Date.now() > d.getTime();
    }

    app.get("/api/school/marks-deadline", (req, res) => {
        getMarksDeadline((deadline) => {
            res.json({ deadline: deadline || "", locked: isDeadlinePassed(deadline) });
        });
    });

    app.post("/api/school/marks-deadline", auth, (req, res) => {
        const allowed = ["DOS", "Admin", "Headteacher", "CEO", "System Technician", "Tech"];
        if (!allowed.includes(req.user.role)) {
            return res.status(403).json({ error: "Only DOS or School Admin can set the marks submission deadline." });
        }
        const raw = req.body && req.body.deadline !== undefined ? String(req.body.deadline).trim() : "";
        db.run(
            `INSERT INTO app_settings (setting_key, setting_value) VALUES ('marks_deadline', ?)
             ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value`,
            [raw],
            (err) => {
                if (err) return res.status(500).json({ error: err.message });
                res.json({ success: true, deadline: raw, locked: isDeadlinePassed(raw) });
            }
        );
    });

    app.post("/api/school/marks", auth, (req, res) => {
        const { student_id, subject_id, class_id, teacher_id, term, year, score, grade, exam_photo_base64 } = req.body;
        if (!student_id || !subject_id || !term || !year || score === undefined)
            return res.status(400).json({ error: "Missing required fields: student_id, subject_id, term, year, score" });

        const canOverrideDeadline = ["DOS", "Admin", "Headteacher", "CEO", "System Technician", "Tech"].includes(req.user.role);
        getMarksDeadline((deadline) => {
            if (!canOverrideDeadline && isDeadlinePassed(deadline)) {
                return res.status(403).json({
                    error: `Submission deadline passed (${deadline}). Teachers can no longer submit or edit marks — only DOS can edit after the deadline.`,
                    locked: true,
                    deadline
                });
            }

            let finalGrade = grade;
            if (!finalGrade && score !== undefined) {
                const s = parseFloat(score);
                if (s >= 90) finalGrade = "A";
                else if (s >= 80) finalGrade = "B";
                else if (s >= 70) finalGrade = "C";
                else if (s >= 60) finalGrade = "D";
                else if (s >= 50) finalGrade = "E";
                else finalGrade = "F";
            }

            db.run(
                `INSERT INTO marks (student_id, subject_id, class_id, teacher_id, term, year, score, grade, exam_photo_base64) VALUES (?,?,?,?,?,?,?,?,?)`,
                [student_id, subject_id, class_id || null, teacher_id || req.user.id || null, term, year, score, finalGrade, exam_photo_base64 || null],
                function(err) {
                    if (err) return res.status(500).json({ error: err.message });
                    res.json({ success: true, mark_id: this.lastID, grade: finalGrade });
                }
            );
        });
    });

    app.get("/api/school/marks", (req, res) => {
        const { student_id, term, year, class_id } = req.query;
        let query = `SELECT m.*, s.name as subject_name, st.first_name, st.last_name, st.student_id as student_code, st.grade as student_grade
                     FROM marks m
                     LEFT JOIN subjects s ON m.subject_id = s.id
                     LEFT JOIN students st ON m.student_id = st.id
                     WHERE 1=1`;
        let params = [];
        if (student_id) { query += ` AND m.student_id = ?`; params.push(student_id); }
        if (term) { query += ` AND m.term = ?`; params.push(term); }
        if (year) { query += ` AND m.year = ?`; params.push(year); }
        if (class_id) { query += ` AND (m.class_id = ? OR st.class_id = ?)`; params.push(class_id, class_id); }
        query += ` ORDER BY m.created_at DESC`;
        db.all(query, params, (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json(rows || []);
        });
    });

    app.post("/api/school/notes", (req, res) => {
        const { student_id, teacher_id, note_text } = req.body;
        db.run(`INSERT INTO student_notes (student_id, teacher_id, note_text) VALUES (?,?,?)`, [student_id, teacher_id, note_text], function(err) {
            if (err) return res.status(500).json({ error: err.message });
            const noteId = this.lastID;
            if (io) io.emit("dos_notification", { type: "new_note", student_id, note_id: noteId });

            // Push teacher note notification to parent via Bot automatically
            db.get(`SELECT first_name, last_name, parent_phone, parent_bot_chat_id FROM students WHERE id = ?`, [student_id], async (e2, st) => {
                let botResult = null;
                if (st && (st.parent_phone || st.parent_bot_chat_id)) {
                    const msg = `School Note (${st.first_name} ${st.last_name}): ${note_text} | Portal: ${buildPublicBase(req)}/login.html`;
                    botResult = await dispatchSchoolBot({
                        recipient: st.parent_phone || st.parent_bot_chat_id,
                        chatId: st.parent_bot_chat_id || "",
                        message: msg,
                        category: "TEACHER_NOTE"
                    });
                }
                res.json({ success: true, note_id: noteId, bot_sent: Boolean(botResult && botResult.ok) });
            });
        });
    });

    app.get("/api/school/notes", (req, res) => {
        db.all(`SELECT n.*, s.first_name, s.last_name, u.first_name as teacher_first, u.last_name as teacher_last
                FROM student_notes n
                LEFT JOIN students s ON n.student_id = s.id
                LEFT JOIN users u ON n.teacher_id = u.id
                ORDER BY n.created_at DESC`, [], (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json(rows || []);
        });
    });

    function computeReportGrade(score) {
        if (score === null || score === undefined || isNaN(Number(score))) return "-";
        const n = Number(score);
        if (n >= 80) return "D1";
        if (n >= 75) return "D2";
        if (n >= 70) return "C3";
        if (n >= 65) return "C4";
        if (n >= 60) return "C5";
        if (n >= 50) return "C6";
        if (n >= 45) return "P7";
        if (n >= 35) return "P8";
        return "F9";
    }

    function autoSubjectRemark(score) {
        if (score === null || score === undefined || isNaN(Number(score))) return "Pending submission";
        const n = Number(score);
        if (n >= 80) return "Excellent performance, keep it up.";
        if (n >= 70) return "Very good work.";
        if (n >= 60) return "Good effort, aim higher.";
        if (n >= 50) return "Fair, more revision needed.";
        if (n >= 35) return "Below average, needs support.";
        return "Weak, urgent improvement needed.";
    }

    function buildStudentReportCardPayload(studentId, term, year, cb) {
        getSchoolProfile((school) => {
            db.get(
                `SELECT s.*, c.name as class_name FROM students s LEFT JOIN classes c ON s.class_id = c.id WHERE s.id = ?`,
                [studentId],
                (err, st) => {
                    if (err || !st) return cb({ error: "Student not found", status: 404 });

                    db.all(
                        `SELECT ss.subject_id, ss.is_core, sub.name, sub.code
                         FROM student_subjects ss JOIN subjects sub ON ss.subject_id = sub.id
                         WHERE ss.student_id = ?`,
                        [studentId],
                        (e1, stuSubRows) => {
                            db.all(
                                `SELECT cs.subject_id, cs.is_core, sub.name, sub.code
                                 FROM class_subjects cs JOIN subjects sub ON cs.subject_id = sub.id
                                 WHERE cs.class_id = ?`,
                                [st.class_id || 0],
                                (e2, clsSubRows) => {
                                    db.all(
                                        `SELECT m.*, sub.name as subject_name, sub.code as subject_code
                                         FROM marks m LEFT JOIN subjects sub ON m.subject_id = sub.id
                                         WHERE m.student_id = ? AND m.term = ? AND m.year = ?`,
                                        [studentId, term, year],
                                        (e3, markRows) => {
                                            db.all(
                                                `SELECT ta.subject_id, u.id as teacher_id, u.first_name, u.last_name
                                                 FROM teacher_assignments ta JOIN users u ON ta.teacher_id = u.id
                                                 WHERE ta.class_id = ?`,
                                                [st.class_id || 0],
                                                (e4, taRows) => {
                                                    db.all(
                                                        `SELECT n.*, u.first_name, u.last_name
                                                         FROM student_notes n LEFT JOIN users u ON n.teacher_id = u.id
                                                         WHERE n.student_id = ? ORDER BY n.created_at DESC`,
                                                        [studentId],
                                                        (e5, noteRows) => {
                                                            db.get(
                                                                `SELECT * FROM reports WHERE student_id = ? AND term = ? AND year = ? ORDER BY id DESC LIMIT 1`,
                                                                [studentId, term, year],
                                                                (e6, repRow) => {
                                                                    const subjectMap = new Map();
                                                                    const baseList = (stuSubRows && stuSubRows.length > 0) ? stuSubRows : (clsSubRows || []);
                                                                    baseList.forEach(s => {
                                                                        subjectMap.set(Number(s.subject_id), {
                                                                            subject_id: Number(s.subject_id),
                                                                            subject_name: s.name,
                                                                            code: s.code || "",
                                                                            is_core: Number(s.is_core) === 1,
                                                                            max_score: null
                                                                        });
                                                                    });
                                                                    (markRows || []).forEach(m => {
                                                                        const sid = Number(m.subject_id);
                                                                        if (!subjectMap.has(sid)) {
                                                                            subjectMap.set(sid, {
                                                                                subject_id: sid,
                                                                                subject_name: m.subject_name || `Subject #${sid}`,
                                                                                code: m.subject_code || "",
                                                                                is_core: false,
                                                                                max_score: null
                                                                            });
                                                                        }
                                                                        const entry = subjectMap.get(sid);
                                                                        const sc = parseFloat(m.score);
                                                                        if (!isNaN(sc) && (entry.max_score === null || sc > entry.max_score)) {
                                                                            entry.max_score = sc;
                                                                        }
                                                                    });

                                                                    const teacherBySub = new Map();
                                                                    (taRows || []).forEach(t => {
                                                                        teacherBySub.set(Number(t.subject_id), {
                                                                            teacher_id: Number(t.teacher_id),
                                                                            name: `${t.first_name || ""} ${t.last_name || ""}`.trim() || "Subject Teacher"
                                                                        });
                                                                    });

                                                                    const noteByTeacher = new Map();
                                                                    (noteRows || []).forEach(n => {
                                                                        const tid = Number(n.teacher_id || 0);
                                                                        if (tid && !noteByTeacher.has(tid) && n.note_text) {
                                                                            noteByTeacher.set(tid, String(n.note_text));
                                                                        }
                                                                    });

                                                                    const subjects = Array.from(subjectMap.values()).map(s => {
                                                                        const tInfo = teacherBySub.get(s.subject_id);
                                                                        const tComment = (tInfo && noteByTeacher.get(tInfo.teacher_id)) || autoSubjectRemark(s.max_score);
                                                                        return {
                                                                            subject_id: s.subject_id,
                                                                            subject_name: s.subject_name,
                                                                            code: s.code,
                                                                            is_core: s.is_core,
                                                                            score: s.max_score,
                                                                            grade: computeReportGrade(s.max_score),
                                                                            teacher_name: tInfo ? tInfo.name : "-",
                                                                            teacher_comment: tComment
                                                                        };
                                                                    }).sort((a, b) => (b.is_core ? 1 : 0) - (a.is_core ? 1 : 0) || a.subject_name.localeCompare(b.subject_name));

                                                                    const submitted = subjects.filter(s => s.score !== null && !isNaN(s.score));
                                                                    const totalScore = submitted.reduce((sum, s) => sum + Number(s.score || 0), 0);
                                                                    const avgScore = submitted.length > 0 ? Math.round((totalScore / submitted.length) * 10) / 10 : 0;

                                                                    const defaultHm = avgScore >= 75
                                                                        ? "Commendable academic performance. Keep striving for excellence."
                                                                        : (avgScore >= 50
                                                                            ? "Promising performance. More focus and revision will yield even better results."
                                                                            : "Needs closer supervision and extra academic support next term.");
                                                                    const latestNote = (noteRows && noteRows[0] && noteRows[0].note_text) ? String(noteRows[0].note_text) : "";

                                                                    cb({
                                                                        school,
                                                                        student: {
                                                                            id: st.id,
                                                                            student_id: st.student_id || "",
                                                                            lin: st.lin || st.student_id || "",
                                                                            full_name: `${st.first_name || ""} ${st.last_name || ""}`.trim(),
                                                                            gender: st.gender || "-",
                                                                            grade: st.grade || st.class_name || "-",
                                                                            class_name: st.class_name || st.grade || "-",
                                                                            photo_url: st.photo_url || st.photo_base64 || ""
                                                                        },
                                                                        term,
                                                                        year,
                                                                        position: repRow ? repRow.position : null,
                                                                        total_score: Math.round(totalScore * 10) / 10,
                                                                        average_score: avgScore,
                                                                        subjects_count: subjects.length,
                                                                        submitted_count: submitted.length,
                                                                        subjects,
                                                                        class_teacher_comment: latestNote || autoSubjectRemark(avgScore),
                                                                        hm_comment: defaultHm
                                                                    });
                                                                }
                                                            );
                                                        }
                                                    );
                                                }
                                            );
                                        }
                                    );
                                }
                            );
                        }
                    );
                }
            );
        });
    }

    app.get("/api/school/reports/card", auth, (req, res) => {
        const studentId = Number(req.query.student_id || 0);
        const term = String(req.query.term || "Term 1");
        const year = String(req.query.year || new Date().getFullYear());
        if (!studentId) return res.status(400).json({ error: "student_id required" });
        buildStudentReportCardPayload(studentId, term, year, (out) => {
            if (out.error) return res.status(out.status || 404).json({ error: out.error });
            res.json(out);
        });
    });

    app.get("/api/school/public/report-card", (req, res) => {
        const studentId = Number(req.query.student_id || 0);
        const term = String(req.query.term || "Term 1");
        const year = String(req.query.year || new Date().getFullYear());
        if (!studentId) return res.status(400).json({ error: "student_id required" });
        buildStudentReportCardPayload(studentId, term, year, (out) => {
            if (out.error) return res.status(out.status || 404).json({ error: out.error });
            res.json(out);
        });
    });

    app.post("/api/school/reports/generate", (req, res) => {
        const { term, year } = req.body;
        db.all(
            `SELECT student_id, subject_id, MAX(score) as max_score
             FROM marks WHERE term = ? AND year = ?
             GROUP BY student_id, subject_id`,
            [term, year],
            (err, markRows) => {
                if (err) return res.status(500).json({ error: err.message });
                const byStudent = new Map();
                (markRows || []).forEach(r => {
                    const sid = Number(r.student_id);
                    if (!byStudent.has(sid)) byStudent.set(sid, []);
                    byStudent.get(sid).push(Number(r.max_score || 0));
                });
                const ranked = Array.from(byStudent.entries()).map(([student_id, scores]) => {
                    const total_score = scores.reduce((a, b) => a + b, 0);
                    const average_score = scores.length > 0 ? total_score / scores.length : 0;
                    return { student_id, total_score, average_score };
                }).sort((a, b) => b.average_score - a.average_score || b.total_score - a.total_score);

                db.serialize(() => {
                    db.run(`DELETE FROM reports WHERE term = ? AND year = ?`, [term, year]);
                    ranked.forEach((r, idx) => {
                        db.run(
                            `INSERT INTO reports (student_id, term, year, total_score, average_score, position) VALUES (?,?,?,?,?,?)`,
                            [r.student_id, term, year, r.total_score, r.average_score, idx + 1]
                        );
                    });
                    res.json({ success: true, message: `Generated reports for ${ranked.length} students using max submitted marks per subject.` });
                });
            }
        );
    });

    app.get("/api/school/reports", (req, res) => {
        const { term, year } = req.query;
        db.all(`SELECT r.*, s.first_name, s.last_name, s.student_id as student_code, s.grade
                FROM reports r
                LEFT JOIN students s ON r.student_id = s.id
                WHERE r.term = ? AND r.year = ?
                ORDER BY r.position ASC`, [term, year], (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json(rows || []);
        });
    });

    app.post("/api/school/reports/sign", (req, res) => {
        const { report_id, dos_id } = req.body;
        db.run(`UPDATE reports SET signed_by_dos = ? WHERE id = ?`, [dos_id || 1, report_id], function(err) {
            if (err) return res.status(500).json({ error: err.message });
            res.json({ success: true });
        });
    });

    // DOS Global Oversight Dashboard Summary
    app.get("/api/school/dos/overview", auth, (req, res) => {
        const dateStr = todayISO();
        db.all(`SELECT id, status FROM students WHERE status != 'REJECTED'`, [], (e1, students) => {
            db.all(`SELECT id, role FROM users WHERE is_active = 1`, [], (e2, users) => {
                db.all(`SELECT DISTINCT student_id FROM student_gate_attendance WHERE scan_date = ? AND scan_type = 'IN'`, [dateStr], (e3, presentToday) => {
                    db.all(`SELECT amount, fee_type FROM fees WHERE status = 'PAID'`, [], (e4, fees) => {
                        db.all(`SELECT score, class_id FROM marks`, [], (e5, marks) => {
                            db.all(`SELECT id FROM security_scan_logs WHERE action = 'DENIED_BUDDY_PUNCH'`, [], (e6, blockedLogs) => {
                                const totalStudents = (students || []).length;
                                const totalTeachers = (users || []).filter(u => u.role === "Teacher").length;
                                const presentCount = (presentToday || []).length;
                                const totalRevenue = (fees || []).reduce((acc, f) => acc + (parseFloat(f.amount) || 0), 0);
                                const avgScore = (marks || []).length > 0
                                    ? Math.round(((marks || []).reduce((acc, m) => acc + (parseFloat(m.score) || 0), 0) / marks.length) * 10) / 10
                                    : 0;
                                res.json({
                                    total_students: totalStudents,
                                    total_teachers: totalTeachers,
                                    present_today: presentCount,
                                    attendance_rate: totalStudents > 0 ? Math.round((presentCount / totalStudents) * 100) : 0,
                                    total_fees_collected: totalRevenue,
                                    average_performance: avgScore,
                                    blocked_buddy_punches: (blockedLogs || []).length
                                });
                            });
                        });
                    });
                });
            });
        });
    });

    // =====================================================
    // FINANCE ENGINE (Full Database, Queries, Uniform, <50%, Report, SchoolPay API)
    // =====================================================

    app.post("/api/school/term-fees", (req, res) => {
        const { term, year, amount, uniform_amount } = req.body;
        if (!term || !year) return res.status(400).json({ error: "Term and year required" });
        db.run(
            `INSERT INTO term_fees (term, year, amount, uniform_amount) VALUES (?, ?, ?, ?)
             ON CONFLICT(term, year) DO UPDATE SET amount = excluded.amount, uniform_amount = excluded.uniform_amount`,
            [term, year, parseFloat(amount) || 0, parseFloat(uniform_amount) || 0],
            function(err) {
                if (err) return res.status(500).json({ error: err.message });
                res.json({ success: true });
            }
        );
    });

    app.get("/api/school/term-fees", (req, res) => {
        const { term, year } = req.query;
        db.get(`SELECT amount, uniform_amount FROM term_fees WHERE term = ? AND year = ?`, [term || "Term 1", year || new Date().getFullYear().toString()], (err, row) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json({ amount: row ? row.amount : 0, uniform_amount: row ? (row.uniform_amount || 0) : 0 });
        });
    });

    // Full Students + Payments Database & Smart Queries
    app.get("/api/school/finance/students-ledger", auth, (req, res) => {
        const term = req.query.term || "Term 1";
        const year = req.query.year || new Date().getFullYear().toString();
        const search = (req.query.search || "").trim().toLowerCase();
        const queryType = req.query.query_type || "all";
        const classId = req.query.class_id || "";

        db.get(`SELECT amount, uniform_amount FROM term_fees WHERE term = ? AND year = ?`, [term, year], (err, tf) => {
            if (err) return res.status(500).json({ error: err.message });
            const expectedTuition = tf ? (parseFloat(tf.amount) || 0) : 500000;
            const defaultUniformExp = tf ? (parseFloat(tf.uniform_amount) || 0) : 80000;

            db.all(
                `SELECT s.*, c.name as class_name
                 FROM students s
                 LEFT JOIN classes c ON (s.class_id = c.id OR LOWER(s.grade) = LOWER(c.name))
                 WHERE s.status != 'REJECTED'
                 ORDER BY s.last_name, s.first_name`,
                [],
                (err2, students) => {
                    if (err2) return res.status(500).json({ error: err2.message });
                    db.all(`SELECT * FROM fees WHERE status = 'PAID' ORDER BY paid_at DESC, id DESC`, [], (err3, allFees) => {
                        if (err3) return res.status(500).json({ error: err3.message });

                        const ledger = (students || []).map(st => {
                            const studentFees = (allFees || []).filter(f => f.student_id === st.id);
                            const termFees = studentFees.filter(f => (!f.term || f.term === term) && (!f.year || String(f.year) === String(year)));

                            const uniformPaid = studentFees
                                .filter(f => (f.fee_type || "").toLowerCase().includes("uniform"))
                                .reduce((sum, f) => sum + (parseFloat(f.amount) || 0), 0);

                            const tuitionPaid = termFees
                                .filter(f => !(f.fee_type || "").toLowerCase().includes("uniform"))
                                .reduce((sum, f) => sum + (parseFloat(f.amount) || 0), 0);

                            const uniformExpected = (parseFloat(st.uniform_expected) || 0) > 0 ? parseFloat(st.uniform_expected) : defaultUniformExp;
                            const totalPaid = tuitionPaid + uniformPaid;
                            const totalExpected = expectedTuition + uniformExpected;
                            const tuitionPct = expectedTuition > 0 ? Math.round((tuitionPaid / expectedTuition) * 1000) / 10 : (tuitionPaid > 0 ? 100 : 0);
                            const overallPct = totalExpected > 0 ? Math.round((totalPaid / totalExpected) * 1000) / 10 : 0;

                            let uniformStatus = "UNPAID";
                            if (uniformPaid > 0 && (uniformExpected === 0 || uniformPaid >= uniformExpected)) uniformStatus = "PAID";
                            else if (uniformPaid > 0) uniformStatus = "PARTIAL";

                            return {
                                id: st.id,
                                student_id: st.student_id,
                                first_name: st.first_name,
                                last_name: st.last_name,
                                full_name: `${st.first_name || ""} ${st.last_name || ""}`.trim(),
                                gender: st.gender || "-",
                                class_id: st.class_id,
                                class_name: st.class_name || st.grade || "-",
                                parent_name: st.parent_name || "-",
                                parent_phone: st.parent_phone || "-",
                                barcode: st.barcode || "",
                                tuition_expected: expectedTuition,
                                tuition_paid: tuitionPaid,
                                uniform_expected: uniformExpected,
                                uniform_paid: uniformPaid,
                                uniform_status: uniformStatus,
                                total_expected: totalExpected,
                                total_paid: totalPaid,
                                balance: Math.max(0, totalExpected - totalPaid),
                                percentage: tuitionPct,
                                overall_percentage: overallPct,
                                payment_count: studentFees.length,
                                payments: studentFees
                            };
                        });

                        let filtered = ledger;
                        if (classId) {
                            filtered = filtered.filter(s => String(s.class_id) === String(classId) || s.class_name.toLowerCase() === String(classId).toLowerCase());
                        }
                        if (search) {
                            filtered = filtered.filter(s =>
                                s.full_name.toLowerCase().includes(search) ||
                                (s.student_id || "").toLowerCase().includes(search) ||
                                (s.parent_phone || "").toLowerCase().includes(search) ||
                                (s.barcode || "").toLowerCase().includes(search)
                            );
                        }

                        if (queryType === "no_uniform") filtered = filtered.filter(s => s.uniform_paid <= 0);
                        else if (queryType === "under_50") filtered = filtered.filter(s => s.percentage < 50);
                        else if (queryType === "unpaid") filtered = filtered.filter(s => s.total_paid <= 0);
                        else if (queryType === "partial") filtered = filtered.filter(s => s.percentage > 0 && s.percentage < 100);
                        else if (queryType === "paid_full") filtered = filtered.filter(s => s.percentage >= 100);

                        const summary = {
                            total_students: ledger.length,
                            filtered_count: filtered.length,
                            total_collected: ledger.reduce((a, b) => a + b.total_paid, 0),
                            total_expected: ledger.reduce((a, b) => a + b.total_expected, 0),
                            total_balance: ledger.reduce((a, b) => a + b.balance, 0),
                            no_uniform_count: ledger.filter(s => s.uniform_paid <= 0).length,
                            under_50_count: ledger.filter(s => s.percentage < 50).length,
                            paid_full_count: ledger.filter(s => s.percentage >= 100).length
                        };

                        res.json({ term, year, expected_tuition: expectedTuition, expected_uniform: defaultUniformExp, summary, students: filtered });
                    });
                }
            );
        });
    });

    // All payments transaction list
    app.get("/api/school/finance/all-payments", auth, (req, res) => {
        const search = (req.query.search || "").trim().toLowerCase();
        const feeType = (req.query.fee_type || "").trim().toLowerCase();
        const source = (req.query.source || "").trim().toLowerCase();

        db.all(
            `SELECT f.*, s.first_name, s.last_name, s.student_id as student_number, s.grade, c.name as class_name
             FROM fees f
             LEFT JOIN students s ON f.student_id = s.id
             LEFT JOIN classes c ON s.class_id = c.id
             ORDER BY f.paid_at DESC, f.id DESC`,
            [],
            (err, rows) => {
                if (err) return res.status(500).json({ error: err.message });
                let list = rows || [];
                if (search) {
                    list = list.filter(r =>
                        `${r.first_name || ""} ${r.last_name || ""}`.toLowerCase().includes(search) ||
                        (r.student_number || "").toLowerCase().includes(search) ||
                        (r.reference_code || "").toLowerCase().includes(search)
                    );
                }
                if (feeType) list = list.filter(r => (r.fee_type || "").toLowerCase() === feeType);
                if (source) list = list.filter(r => (r.source || "").toLowerCase() === source);
                res.json(list);
            }
        );
    });

    // Individual student payment report by name OR student number
    app.get("/api/school/finance/student-report", auth, (req, res) => {
        const q = (req.query.q || "").trim();
        const term = req.query.term || "Term 1";
        const year = req.query.year || new Date().getFullYear().toString();
        if (!q) return res.status(400).json({ error: "Enter student name or student number" });

        const likeQ = `%${q.toLowerCase()}%`;
        db.get(`SELECT amount, uniform_amount FROM term_fees WHERE term = ? AND year = ?`, [term, year], (err, tf) => {
            const expectedTuition = tf ? (parseFloat(tf.amount) || 0) : 500000;
            const defaultUniformExp = tf ? (parseFloat(tf.uniform_amount) || 0) : 80000;

            db.all(
                `SELECT s.*, c.name as class_name
                 FROM students s
                 LEFT JOIN classes c ON s.class_id = c.id
                 WHERE LOWER(s.student_id) LIKE ?
                    OR LOWER(COALESCE(s.barcode, '')) LIKE ?
                    OR LOWER(COALESCE(s.first_name, '') || ' ' || COALESCE(s.last_name, '')) LIKE ?
                 LIMIT 10`,
                [likeQ, likeQ, likeQ],
                (err2, students) => {
                    if (err2) return res.status(500).json({ error: err2.message });
                    if (!students || students.length === 0) return res.status(404).json({ error: `No student found matching "${q}"` });

                    const student = students[0];
                    db.all(`SELECT * FROM fees WHERE student_id = ? ORDER BY paid_at DESC, id DESC`, [student.id], (err3, payments) => {
                        if (err3) return res.status(500).json({ error: err3.message });
                        const paidRows = (payments || []).filter(p => p.status === "PAID");
                        const uniformPaid = paidRows.filter(p => (p.fee_type || "").toLowerCase().includes("uniform")).reduce((a, b) => a + (parseFloat(b.amount) || 0), 0);
                        const tuitionPaid = paidRows.filter(p => !(p.fee_type || "").toLowerCase().includes("uniform")).reduce((a, b) => a + (parseFloat(b.amount) || 0), 0);
                        const uniformExpected = (parseFloat(student.uniform_expected) || 0) > 0 ? parseFloat(student.uniform_expected) : defaultUniformExp;
                        const totalExpected = expectedTuition + uniformExpected;
                        const totalPaid = tuitionPaid + uniformPaid;

                        res.json({
                            student: { ...student, class_name: student.class_name || student.grade || "-" },
                            matches: students.map(m => ({ id: m.id, student_id: m.student_id, name: `${m.first_name} ${m.last_name}`, grade: m.grade })),
                            term,
                            year,
                            tuition_expected: expectedTuition,
                            tuition_paid: tuitionPaid,
                            uniform_expected: uniformExpected,
                            uniform_paid: uniformPaid,
                            total_expected: totalExpected,
                            total_paid: totalPaid,
                            balance: Math.max(0, totalExpected - totalPaid),
                            percentage: expectedTuition > 0 ? Math.round((tuitionPaid / expectedTuition) * 1000) / 10 : 0,
                            payments: payments || []
                        });
                    });
                }
            );
        });
    });

    // Record manual/direct payment (Tuition, Uniform, Registration, Boarding, etc.)
    app.post("/api/school/finance/payments", auth, (req, res) => {
        const { student_id, amount, fee_type, term, year, source, reference_code } = req.body;
        if (!student_id || !amount) return res.status(400).json({ error: "student_id and amount are required" });

        db.get(`SELECT id, student_id, first_name, last_name FROM students WHERE id = ? OR student_id = ?`, [isNaN(student_id) ? -1 : student_id, String(student_id)], (err, st) => {
            if (err) return res.status(500).json({ error: err.message });
            if (!st) return res.status(404).json({ error: "Student not found" });

            const ref = reference_code || `PAY-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`;
            db.run(
                `INSERT INTO fees (student_id, amount, fee_type, status, paid_at, recorded_by, term, year, source, reference_code)
                 VALUES (?, ?, ?, 'PAID', CURRENT_TIMESTAMP, ?, ?, ?, ?, ?)`,
                [st.id, parseFloat(amount), fee_type || "Tuition", req.user.id || 0, term || "Term 1", year || new Date().getFullYear().toString(), source || "Manual", ref],
                function(err2) {
                    if (err2) return res.status(500).json({ error: err2.message });
                    if (io) io.emit("db_updated", { module: "finance" });
                    res.json({ success: true, id: this.lastID, reference_code: ref, student_name: `${st.first_name} ${st.last_name}` });
                }
            );
        });
    });

    // SchoolPay Integration Configuration
    app.get("/api/school/finance/schoolpay-config", auth, (req, res) => {
        getAppSetting("schoolpay_config", (raw) => {
            let cfg = {};
            try { if (raw) cfg = JSON.parse(raw); } catch (e) {}
            res.json({
                school_code: cfg.school_code || "",
                api_url: cfg.api_url || "",
                api_key_set: Boolean(cfg.api_key),
                webhook_secret: cfg.webhook_secret || "",
                last_sync_at: cfg.last_sync_at || null
            });
        });
    });

    app.post("/api/school/finance/schoolpay-config", auth, (req, res) => {
        const allowed = ["Finance", "Accounts", "Bursar", "DOS", "Admin", "Headteacher", "CEO", "Tech", "System Technician"];
        if (!allowed.includes(req.user.role)) return res.status(403).json({ error: "Forbidden" });
        getAppSetting("schoolpay_config", (raw) => {
            let prev = {};
            try { if (raw) prev = JSON.parse(raw); } catch (e) {}
            const nextCfg = {
                school_code: (req.body.school_code ?? prev.school_code ?? "").trim(),
                api_url: (req.body.api_url ?? prev.api_url ?? "").trim(),
                api_key: (req.body.api_key && req.body.api_key.trim()) ? req.body.api_key.trim() : (prev.api_key || ""),
                webhook_secret: (req.body.webhook_secret ?? prev.webhook_secret ?? "").trim(),
                last_sync_at: prev.last_sync_at || null
            };
            db.run(
                `INSERT INTO app_settings (setting_key, setting_value) VALUES ('schoolpay_config', ?)
                 ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value`,
                [JSON.stringify(nextCfg)],
                (err) => {
                    if (err) return res.status(500).json({ error: err.message });
                    res.json({ success: true });
                }
            );
        });
    });

    // SchoolPay Webhook Receiver (automatic real-time fee posting from SchoolPay)
    app.post("/api/school/finance/schoolpay-webhook", async (req, res) => {
        const cfgRaw = await new Promise(resolve => getAppSetting("schoolpay_config", resolve));
        let cfg = {};
        try { if (cfgRaw) cfg = JSON.parse(cfgRaw); } catch (e) {}
        if (cfg.webhook_secret) {
            const incomingSecret = req.headers["x-schoolpay-secret"] || req.body.secret || "";
            if (incomingSecret !== cfg.webhook_secret) {
                return res.status(401).json({ error: "Invalid SchoolPay webhook secret" });
            }
        }
        const stCode = String(req.body.studentPaymentCode || req.body.student_id || req.body.reg_no || "").trim();
        const amt = parseFloat(req.body.amount || req.body.amountPaid || 0);
        const refCode = req.body.schoolpayReceiptNumber || req.body.reference_code || req.body.receiptNumber || `SPW-${Date.now()}`;
        if (!stCode || amt <= 0) return res.status(400).json({ error: "Invalid SchoolPay payload" });

        const st = await new Promise(r => db.get(`SELECT id FROM students WHERE student_id = ? OR CAST(id AS TEXT) = ?`, [stCode, stCode], (e, row) => r(row)));
        if (!st) return res.status(404).json({ error: `Student ${stCode} not found` });

        const dup = await new Promise(r => db.get(`SELECT id FROM fees WHERE reference_code = ?`, [refCode], (e, row) => r(row)));
        if (dup) return res.json({ success: true, duplicate: true, message: "Already posted" });

        db.run(
            `INSERT INTO fees (student_id, amount, fee_type, status, paid_at, recorded_by, term, year, source, reference_code)
             VALUES (?, ?, ?, 'PAID', ?, 0, ?, ?, 'SchoolPay Webhook', ?)`,
            [st.id, amt, req.body.fee_type || "Tuition", req.body.paymentDateAndTime || new Date().toISOString(), req.body.term || "Term 1", req.body.year || new Date().getFullYear().toString(), refCode],
            function(err) {
                if (err) return res.status(500).json({ error: err.message });
                if (io) io.emit("db_updated", { module: "finance" });
                res.json({ success: true, fee_id: this.lastID, reference_code: refCode });
            }
        );
    });

    // SchoolPay API Sync / Update (uses saved credentials automatically when omitted)
    app.post("/api/school/finance/schoolpay-sync", auth, async (req, res) => {
        const savedRaw = await new Promise(resolve => getAppSetting("schoolpay_config", resolve));
        let savedCfg = {};
        try { if (savedRaw) savedCfg = JSON.parse(savedRaw); } catch (e) {}

        const mode = req.body.mode || "api";
        const api_url = req.body.api_url || savedCfg.api_url;
        const school_code = req.body.school_code || savedCfg.school_code;
        const api_key = req.body.api_key || savedCfg.api_key;
        const { payments, term, year } = req.body;
        const targetTerm = term || "Term 1";
        const targetYear = year || new Date().getFullYear().toString();

        let incomingPayments = Array.isArray(payments) ? payments : [];

        // Live external SchoolPay API endpoint mode
        if (mode === "api" && api_url) {
            try {
                const response = await fetch(api_url, {
                    method: "GET",
                    headers: {
                        "Accept": "application/json",
                        ...(api_key ? { "Authorization": `Bearer ${api_key}`, "X-API-Key": api_key } : {}),
                        ...(school_code ? { "X-School-Code": school_code } : {})
                    }
                });
                if (!response.ok) {
                    return res.status(502).json({ error: `SchoolPay API returned HTTP ${response.status}` });
                }
                const payload = await response.json();
                incomingPayments = Array.isArray(payload) ? payload : (payload.transactions || payload.payments || payload.data || []);
            } catch (err) {
                return res.status(502).json({ error: `Failed to reach SchoolPay API: ${err.message}` });
            }
        }

        // Simulated SchoolPay API sync for testing when no external endpoint is available
        if (mode === "simulate_sync") {
            const activeStudents = await new Promise(resolve =>
                db.all(`SELECT id, student_id, first_name, last_name FROM students WHERE status != 'REJECTED' LIMIT 5`, [], (e, r) => resolve(r || []))
            );
            incomingPayments = activeStudents.map((st, idx) => ({
                student_id: st.student_id,
                amount: idx % 2 === 0 ? 250000 : 80000,
                fee_type: idx % 2 === 0 ? "Tuition" : "Uniform",
                reference_code: `SP-${todayISO().replace(/-/g, "")}-${st.id}-${idx + 1}`,
                date: new Date().toISOString()
            }));
        }

        if (incomingPayments.length === 0) {
            return res.json({ success: true, inserted: 0, skipped_duplicates: 0, unmatched: 0, message: "No new transactions found in SchoolPay feed." });
        }

        let inserted = 0, skipped_duplicates = 0, unmatched = 0;

        for (const p of incomingPayments) {
            const stCode = String(p.student_id || p.studentNumber || p.reg_no || "").trim();
            const amt = parseFloat(p.amount || p.amountPaid || 0);
            const feeType = p.fee_type || p.feeType || "Tuition";
            const refCode = p.reference_code || p.receiptNumber || p.transactionId || `SP-${stCode}-${amt}-${p.date || todayISO()}`;

            if (!stCode || amt <= 0) { unmatched++; continue; }

            const student = await new Promise(resolve =>
                db.get(`SELECT id FROM students WHERE student_id = ? OR CAST(id AS TEXT) = ?`, [stCode, stCode], (e, r) => resolve(r))
            );
            if (!student) { unmatched++; continue; }

            const existingRef = await new Promise(resolve =>
                db.get(`SELECT id FROM fees WHERE reference_code = ?`, [refCode], (e, r) => resolve(r))
            );
            if (existingRef) { skipped_duplicates++; continue; }

            await new Promise(resolve =>
                db.run(
                    `INSERT INTO fees (student_id, amount, fee_type, status, paid_at, recorded_by, term, year, source, reference_code)
                     VALUES (?, ?, ?, 'PAID', ?, ?, ?, ?, 'SchoolPay API', ?)`,
                    [student.id, amt, feeType, p.date || new Date().toISOString(), req.user.id || 0, targetTerm, targetYear, refCode],
                    err2 => { if (!err2) inserted++; resolve(); }
                )
            );
        }

        if (io) io.emit("db_updated", { module: "finance" });
        res.json({
            success: true,
            inserted,
            skipped_duplicates,
            unmatched,
            message: `SchoolPay Sync Complete: ${inserted} new payments posted, ${skipped_duplicates} duplicates skipped, ${unmatched} unmatched.`
        });
    });

    app.post("/api/school/payments/bulk-import", (req, res) => {
        const { payments, term, year, recorded_by } = req.body;
        if (!payments || !Array.isArray(payments)) return res.status(400).json({ error: "Invalid payments data" });
        if (payments.length === 0) return res.json({ success: true, inserted: 0 });
        let insertedCount = 0, processedCount = 0;
        const checkDone = () => { processedCount++; if (processedCount === payments.length) res.json({ success: true, inserted: insertedCount }); };
        payments.forEach(p => {
            db.get(`SELECT id FROM students WHERE student_id = ? OR CAST(id AS TEXT) = ?`, [String(p.student_id), String(p.student_id)], (err, student) => {
                if (student) {
                    db.run(
                        `INSERT INTO fees (student_id, amount, fee_type, status, paid_at, recorded_by, term, year, source, reference_code)
                         VALUES (?, ?, ?, 'PAID', ?, ?, ?, ?, 'SchoolPay', ?)`,
                        [student.id, p.amount, p.fee_type || "Tuition", p.date || new Date().toISOString(), recorded_by || 0, term || "Term 1", year || new Date().getFullYear().toString(), p.reference_code || `BULK-${Date.now()}-${Math.random()}`],
                        (err2) => { if (!err2) insertedCount++; checkDone(); }
                    );
                } else { checkDone(); }
            });
        });
    });

    app.get("/api/school/payments/reports", (req, res) => {
        const { term, year, filter } = req.query;
        db.get(`SELECT amount FROM term_fees WHERE term = ? AND year = ?`, [term || "Term 1", year || new Date().getFullYear().toString()], (err, tf) => {
            if (err) return res.status(500).json({ error: err.message });
            const expectedAmount = tf ? tf.amount : 0;
            db.all(`SELECT s.id, s.first_name, s.last_name, s.student_id, COALESCE(SUM(f.amount), 0) as total_paid FROM students s LEFT JOIN fees f ON s.id = f.student_id AND f.term = ? AND f.year = ? AND f.status = 'PAID' GROUP BY s.id`, [term || "Term 1", year || new Date().getFullYear().toString()], (err2, students) => {
                if (err2) return res.status(500).json({ error: err2.message });
                const report = (students || []).map(s => {
                    const pct = expectedAmount > 0 ? (s.total_paid / expectedAmount) * 100 : 0;
                    return { ...s, expected: expectedAmount, balance: expectedAmount - s.total_paid, percentage: pct };
                });
                let filtered = report;
                if (filter === "100") filtered = report.filter(s => s.percentage >= 100);
                else if (filter === "50") filtered = report.filter(s => s.percentage < 50);
                else if (filter === "unpaid") filtered = report.filter(s => s.percentage === 0);
                res.json(filtered);
            });
        });
    });

    // =====================================================
    // PARENT PORTAL: NUMBER + PASSWORD | NUMBER + BOT OTP | EMAIL + PASSWORD
    // =====================================================
    function handleParentEmailOrPhoneLogin(req, res) {
        const emailRaw = String((req.body && req.body.email) || "").trim().toLowerCase();
        const phoneInput = String((req.body && req.body.phone) || "").trim();
        const identifierRaw = String((req.body && req.body.identifier) || "").trim();
        const password = String((req.body && req.body.password) || "");

        const effectiveEmail = emailRaw || (identifierRaw.includes("@") ? identifierRaw.toLowerCase() : "");
        const effectivePhoneRaw = phoneInput || (!identifierRaw.includes("@") ? identifierRaw : "");
        const normPhone = normalizePhoneDigits(effectivePhoneRaw);

        if (!password || (!effectiveEmail && !normPhone)) {
            return res.status(400).json({ error: "Parent phone number (or email) and password are required." });
        }

        const query = effectiveEmail
            ? `SELECT * FROM parent_accounts WHERE LOWER(email) = LOWER(?) LIMIT 1`
            : `SELECT * FROM parent_accounts WHERE phone = ? LIMIT 1`;
        const param = effectiveEmail || normPhone;

        db.get(query, [param], async (err, acc) => {
            if (err) return res.status(500).json({ error: err.message });
            if (!acc || !acc.password_hash) {
                return res.status(401).json({ error: "Parent password not set yet. Sign in with Phone Number + Bot OTP, or use Password Reset." });
            }
            const ok = await bcrypt.compare(password, acc.password_hash);
            if (!ok) return res.status(401).json({ error: "Incorrect phone number/email or password." });

            const effEmail = (acc.email || effectiveEmail || "").toLowerCase();
            const effPhone = acc.phone || normPhone || "";

            db.all(`SELECT id, first_name, last_name, parent_name, parent_phone, parent_email, student_id, lin, grade FROM students WHERE status != 'REJECTED'`, [], (err2, rows) => {
                if (err2) return res.status(500).json({ error: err2.message });
                const children = (rows || []).filter(r =>
                    (effEmail && r.parent_email && r.parent_email.toLowerCase() === effEmail) ||
                    (effPhone && normalizePhoneDigits(r.parent_phone) === effPhone)
                );
                if (children.length === 0) return res.status(404).json({ error: "No linked students found for this parent account." });

                const parentName = children[0].parent_name || acc.parent_name || "Parent / Guardian";
                const prefix = (req.tenantPrefix && req.tenantPrefix !== "public")
                    ? req.tenantPrefix.toLowerCase()
                    : (db.createCompanySchema ? (process.env.SCHOOL_PREFIX || "TSCH").toLowerCase() : "public");
                const permissions = { can_see_parent: 1 };
                const token = jwt.sign(
                    {
                        id: children[0].id,
                        role: "Parent",
                        name: parentName,
                        email: effEmail,
                        phone: effPhone,
                        student_ids: children.map(c => c.id),
                        permissions,
                        prefix
                    },
                    JWT_SECRET,
                    { expiresIn: "8h" }
                );
                res.json({ success: true, token, role: "Parent", name: parentName, email: effEmail, phone: effPhone, children, prefix, permissions });
            });
        });
    }

    app.post("/api/parent/login-email", handleParentEmailOrPhoneLogin);
    app.post("/api/parent/login-password", handleParentEmailOrPhoneLogin);

    app.post("/api/parent/request-otp", (req, res) => {
        const phoneRaw = String((req.body && req.body.phone) || "").trim();
        const normPhone = normalizePhoneDigits(phoneRaw);
        if (!normPhone) return res.status(400).json({ error: "Enter a valid registered Parent phone number." });

        db.all(`SELECT id, first_name, last_name, parent_name, parent_phone, parent_email, parent_bot_chat_id FROM students WHERE status != 'REJECTED'`, [], (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            const matched = (rows || []).filter(r => normalizePhoneDigits(r.parent_phone) === normPhone);
            if (matched.length === 0) {
                return res.status(404).json({ error: "Phone number not linked to any enrolled student in this school." });
            }

            const code = String(Math.floor(100000 + Math.random() * 900000));
            const token = crypto.randomBytes(16).toString("hex");
            const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
            const parentName = matched[0].parent_name || "Parent / Guardian";
            const parentEmail = matched[0].parent_email || "";

            db.get(`SELECT bot_chat_id FROM parent_accounts WHERE phone = ? LIMIT 1`, [normPhone], (ePa, pa) => {
                const knownChatId = (pa && pa.bot_chat_id) || matched[0].parent_bot_chat_id || "";
                db.run(
                    `INSERT INTO password_reset_tokens (account_type, email, phone, token, code, delivery_channel, expires_at, used)
                     VALUES ('PARENT_OTP', ?, ?, ?, ?, 'BOT', ?, 0)`,
                    [parentEmail || null, normPhone, token, code, expiresAt],
                    function(eIns) {
                        if (eIns) return res.status(500).json({ error: eIns.message });
                        getSchoolProfile((school) => {
                            const sName = school.school_name || "School OS";
                            const msg = `${sName} Parent Login OTP: ${code}\nParent: ${parentName} (${phoneRaw})\nValid for 10 minutes.`;
                            dispatchSchoolBot({
                                recipient: phoneRaw,
                                chatId: knownChatId,
                                code,
                                message: msg,
                                category: "PARENT_LOGIN_OTP",
                                recipientName: parentName,
                                schoolName: sName
                            }).then((botRes) => {
                                res.json({
                                    success: true,
                                    phone: normPhone,
                                    parent_name: parentName,
                                    provider: botRes.provider,
                                    status: botRes.status,
                                    bot_connect_url: botRes.connectUrl || "",
                                    message: botRes.deliveredLive
                                        ? `6-digit OTP sent via ${botRes.provider} Bot for ${phoneRaw}.`
                                        : `Bot OTP generated for ${phoneRaw} (check School Bot Log or link Telegram bot).`,
                                    ...(botRes.deliveredLive ? {} : { dev_otp: code })
                                });
                            });
                        });
                    }
                );
            });
        });
    });

    app.post("/api/parent/verify-otp", (req, res) => {
        const phoneRaw = String((req.body && req.body.phone) || "").trim();
        const otp = String((req.body && req.body.otp) || "").trim();
        const normPhone = normalizePhoneDigits(phoneRaw);
        if (!normPhone || !otp) return res.status(400).json({ error: "Parent phone number and 6-digit Bot OTP are required." });

        db.get(
            `SELECT * FROM password_reset_tokens
             WHERE account_type = 'PARENT_OTP' AND phone = ? AND code = ? AND used = 0
             ORDER BY id DESC LIMIT 1`,
            [normPhone, otp],
            (err, row) => {
                if (err) return res.status(500).json({ error: err.message });
                if (!row) return res.status(401).json({ error: "Invalid Bot OTP code." });
                if (new Date(row.expires_at) < new Date()) return res.status(401).json({ error: "Bot OTP expired. Request a new code." });

                db.run(`UPDATE password_reset_tokens SET used = 1 WHERE id = ?`, [row.id], () => {});

                db.all(`SELECT id, first_name, last_name, parent_name, parent_phone, parent_email, student_id, lin, grade FROM students WHERE status != 'REJECTED'`, [], (err2, rows) => {
                    if (err2) return res.status(500).json({ error: err2.message });
                    const children = (rows || []).filter(r => normalizePhoneDigits(r.parent_phone) === normPhone);
                    if (children.length === 0) return res.status(404).json({ error: "No linked students found for this phone number." });

                    const parentName = children[0].parent_name || "Parent / Guardian";
                    const effEmail = (children[0].parent_email || row.email || "").toLowerCase();

                    // Ensure parent_accounts record exists cleanly for future logins
                    db.get(`SELECT id FROM parent_accounts WHERE phone = ? LIMIT 1`, [normPhone], (eP, pa) => {
                        if (!pa) {
                            db.run(`INSERT INTO parent_accounts (email, phone, parent_name) VALUES (?, ?, ?)`, [effEmail || null, normPhone, parentName], () => {});
                        }
                    });

                    const prefix = (req.tenantPrefix && req.tenantPrefix !== "public")
                        ? req.tenantPrefix.toLowerCase()
                        : (db.createCompanySchema ? (process.env.SCHOOL_PREFIX || "TSCH").toLowerCase() : "public");
                    const permissions = { can_see_parent: 1 };
                    const token = jwt.sign(
                        {
                            id: children[0].id,
                            role: "Parent",
                            name: parentName,
                            email: effEmail,
                            phone: normPhone,
                            student_ids: children.map(c => c.id),
                            permissions,
                            prefix
                        },
                        JWT_SECRET,
                        { expiresIn: "8h" }
                    );
                    res.json({ success: true, token, role: "Parent", name: parentName, email: effEmail, phone: normPhone, children, prefix, permissions });
                });
            }
        );
    });

    app.get("/api/parent/dashboard", auth, (req, res) => {
        const normPhone = req.user.phone || normalizePhoneDigits(req.query.phone || "");
        const parentEmail = String(req.user.email || req.query.email || "").trim().toLowerCase();
        const maxKids = 20;
        getSchoolProfile((school) => {
            db.all(
                `SELECT s.*, c.name as class_name FROM students s LEFT JOIN classes c ON s.class_id = c.id WHERE s.status != 'REJECTED' ORDER BY s.first_name, s.last_name`,
                [],
                (err, students) => {
                    if (err) return res.status(500).json({ error: err.message });
                    const matched = req.user.role === "Parent"
                        ? (students || []).filter(s =>
                            (parentEmail && s.parent_email && s.parent_email.toLowerCase() === parentEmail) ||
                            (normPhone && normalizePhoneDigits(s.parent_phone) === normPhone)
                        )
                        : (students || []);
                    const children = matched.slice(0, maxKids);
                    const childIds = children.map(c => c.id);

                    db.get(`SELECT * FROM term_fees ORDER BY year DESC, id DESC LIMIT 1`, [], (eTf, termFeeRow) => {
                        const baseTuition = parseFloat(termFeeRow?.amount || 0);
                        const defaultUniform = parseFloat(termFeeRow?.uniform_amount || 0);
                        const activeTermName = termFeeRow?.term || "Term 1";
                        const activeYearStr = termFeeRow?.year || new Date().getFullYear().toString();

                        db.all(`SELECT * FROM school_trips ORDER BY trip_date ASC, id DESC`, [], (eTr, tripRows) => {
                            db.all(`SELECT * FROM fees WHERE status = 'PAID' ORDER BY paid_at DESC`, [], (e2, fees) => {
                                db.all(`SELECT m.*, sub.name as subject_name FROM marks m LEFT JOIN subjects sub ON m.subject_id = sub.id ORDER BY m.created_at DESC`, [], (e3, marks) => {
                                    db.all(`SELECT * FROM student_gate_attendance ORDER BY id DESC`, [], (e4, gateLogs) => {
                                        db.all(
                                            `SELECT v.*, s.first_name as student_first, s.last_name as student_last, s.grade as student_grade, s.student_id as student_code
                                             FROM visitor_cards v
                                             LEFT JOIN students s ON v.student_id = s.id
                                             ORDER BY v.id DESC`,
                                            [],
                                            (e5, allCards) => {
                                                const cards = (allCards || []).filter(v =>
                                                    (normPhone && normalizePhoneDigits(v.parent_phone) === normPhone) ||
                                                    childIds.includes(v.student_id)
                                                ).map(v => ({
                                                    ...v,
                                                    student_name: `${v.student_first || ""} ${v.student_last || ""}`.trim() || "Student"
                                                }));

                                                db.all(
                                                    `SELECT ca.*, sub.name as subject_name, c.name as class_name,
                                                            u.first_name as teacher_first, u.last_name as teacher_last
                                                     FROM class_attendance ca
                                                     LEFT JOIN subjects sub ON ca.subject_id = sub.id
                                                     LEFT JOIN classes c ON ca.class_id = c.id
                                                     LEFT JOIN users u ON ca.teacher_id = u.id
                                                     ORDER BY ca.date DESC, ca.id DESC`,
                                                    [],
                                                    (e6, classAttRows) => {
                                                        db.all(
                                                            `SELECT n.*, u.first_name as teacher_first, u.last_name as teacher_last
                                                             FROM student_notes n
                                                             LEFT JOIN users u ON n.teacher_id = u.id
                                                             ORDER BY n.created_at DESC, n.id DESC`,
                                                            [],
                                                            (e7, noteRows) => {
                                                                const enrichedChildren = children.map(c => {
                                                                    const cFees = (fees || []).filter(f => f.student_id === c.id);
                                                                    const cMarks = (marks || []).filter(m => m.student_id === c.id);
                                                                    const cGateAtt = (gateLogs || []).filter(g => g.student_id === c.id);
                                                                    const cClassName = c.class_name || c.grade || "-";
                                                                    const cTrips = (tripRows || []).filter(t =>
                                                                        !t.class_id ||
                                                                        t.class_id === c.class_id ||
                                                                        (t.class_name || "ALL").toUpperCase() === "ALL" ||
                                                                        (t.class_name || "").toLowerCase() === cClassName.toLowerCase()
                                                                    );
                                                                    const tripsTotal = cTrips.reduce((sum, t) => sum + (parseFloat(t.fee_amount) || 0), 0);
                                                                    const uniformExp = parseFloat(c.uniform_expected) || defaultUniform;
                                                                    const totalExpected = baseTuition + uniformExp + tripsTotal;
                                                                    const totalPaid = cFees.reduce((a, b) => a + (parseFloat(b.amount) || 0), 0);
                                                                    const balanceDue = Math.max(0, totalExpected - totalPaid);
                                                                    const paidPct = totalExpected > 0 ? Math.min(100, Math.round((totalPaid / totalExpected) * 100)) : 100;

                                                                    const cClassAtt = (classAttRows || []).filter(a => a.student_id === c.id).map(a => ({
                                                                        ...a,
                                                                        teacher_name: `${a.teacher_first || ""} ${a.teacher_last || ""}`.trim() || "Teacher"
                                                                    }));
                                                                    const cNotes = (noteRows || []).filter(n => n.student_id === c.id).map(n => ({
                                                                        ...n,
                                                                        teacher_name: `${n.teacher_first || ""} ${n.teacher_last || ""}`.trim() || "Class Teacher"
                                                                    }));

                                                                    const presentCnt = cClassAtt.filter(a => a.status === "PRESENT").length;
                                                                    const absentCnt = cClassAtt.filter(a => a.status === "ABSENT").length;
                                                                    const lateCnt = cClassAtt.filter(a => a.status === "LATE").length;
                                                                    const totalAtt = cClassAtt.length;
                                                                    const attRate = totalAtt > 0 ? Math.round(((presentCnt + lateCnt) / totalAtt) * 100) : 0;

                                                                    const { password_hash: _omitPwd, ...safeChild } = c;
                                                                    return {
                                                                        ...safeChild,
                                                                        class_name: cClassName,
                                                                        total_paid: totalPaid,
                                                                        fees_summary: {
                                                                            term: activeTermName,
                                                                            year: activeYearStr,
                                                                            tuition_expected: baseTuition,
                                                                            uniform_expected: uniformExp,
                                                                            trips_expected: tripsTotal,
                                                                            total_expected: totalExpected,
                                                                            total_paid: totalPaid,
                                                                            balance_due: balanceDue,
                                                                            paid_pct: paidPct
                                                                        },
                                                                        trips: cTrips,
                                                                        payments: cFees,
                                                                        marks: cMarks.slice(0, 15),
                                                                        recent_attendance: cGateAtt.slice(0, 10),
                                                                        class_attendance: cClassAtt.slice(0, 25),
                                                                        class_attendance_summary: {
                                                                            total: totalAtt,
                                                                            present: presentCnt,
                                                                            absent: absentCnt,
                                                                            late: lateCnt,
                                                                            rate_pct: attRate
                                                                        },
                                                                        teacher_comments: cNotes.slice(0, 20)
                                                                    };
                                                                });

                                                                res.json({
                                                                    school,
                                                                    parent_name: req.user.name,
                                                                    phone: normPhone,
                                                                    max_children_supported: maxKids,
                                                                    children_count: enrichedChildren.length,
                                                                    children: enrichedChildren,
                                                                    visitor_cards: cards
                                                                });
                                                            }
                                                        );
                                                    }
                                                );
                                            }
                                        );
                                    });
                                });
                            });
                        });
                    });
                }
            );
        });
    });

    // Head of Security / Teacher-Security issues Official Visitation Card for a Student (Parent downloads it with student name)
    app.post("/api/security/visitor-cards/issue", auth, (req, res) => {
        if (!hasSecurityAccess(req.user)) {
            return res.status(403).json({ error: "Only Head of Security, Security, or DOS can issue official visitation cards." });
        }
        const { student_id, visitor_name, visitor_phone, purpose, valid_date } = req.body;
        if (!student_id || !visitor_name) {
            return res.status(400).json({ error: "Student and visitor full name are required." });
        }
        db.get(`SELECT id, first_name, last_name, grade, parent_name, parent_phone FROM students WHERE id = ?`, [student_id], (err, st) => {
            if (err || !st) return res.status(404).json({ error: "Student not found." });
            const dateStr = (valid_date || todayISO()).trim();
            const rand4 = Math.floor(1000 + Math.random() * 9000);
            const cardCode = `VIS-${dateStr.replace(/-/g, "")}-${rand4}`;
            const barcode = `VIS${dateStr.replace(/-/g, "").slice(2)}${rand4}`;
            const normParentPhone = normalizePhoneDigits(st.parent_phone || "") || normalizePhoneDigits(visitor_phone || "") || "000000000";

            db.run(
                `INSERT INTO visitor_cards (card_code, barcode, visitor_name, visitor_phone, parent_phone, student_id, purpose, valid_date, status, scanned_by_security)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?)`,
                [cardCode, barcode, visitor_name.trim(), visitor_phone || normParentPhone, normParentPhone, st.id, purpose || `Visitation Card (Issued by ${req.user.name || req.user.role})`, dateStr, req.user.id || 0],
                async function(err2) {
                    if (err2) return res.status(500).json({ error: err2.message });
                    if (io) io.emit("db_updated", { module: "visitor_cards" });
                    const tenant = req.tenantPrefix || process.env.SCHOOL_PREFIX || "TSCH";
                    const shareUrl = `${buildPublicBase(req)}/share.html?card=${encodeURIComponent(barcode)}&tenant=${encodeURIComponent(tenant)}`;
                    const target = visitor_phone || st.parent_phone || "";
                    if (target) {
                        const msg = `Visitation Card for ${st.first_name} ${st.last_name} (${dateStr}). Visitor: ${visitor_name.trim()}. Barcode: ${barcode}. Download link: ${shareUrl}`;
                        await dispatchSchoolBot({ recipient: target, message: msg, category: "VISITOR_CARD" });
                    }
                    res.json({
                        success: true,
                        share_url: shareUrl,
                        card: {
                            id: this.lastID,
                            card_code: cardCode,
                            barcode,
                            share_url: shareUrl,
                            visitor_name: visitor_name.trim(),
                            visitor_phone: visitor_phone || normParentPhone,
                            parent_phone: normParentPhone,
                            student_id: st.id,
                            student_name: `${st.first_name} ${st.last_name}`,
                            student_grade: st.grade || "",
                            purpose: purpose || `Visitation Card (Issued by ${req.user.name || req.user.role})`,
                            valid_date: dateStr,
                            status: "ACTIVE"
                        }
                    });
                }
            );
        });
    });

    // Public Phone Reader Endpoint for Shared Visitation Card Link
    app.get("/api/school/public/visitor-card/:code", (req, res) => {
        const code = String(req.params.code || "").trim();
        getSchoolProfile((school) => {
            db.get(
                `SELECT v.*, s.first_name as student_first, s.last_name as student_last, s.grade as student_grade, s.student_id as student_code
                 FROM visitor_cards v
                 LEFT JOIN students s ON v.student_id = s.id
                 WHERE v.barcode = ? OR v.card_code = ? OR CAST(v.id AS TEXT) = ?`,
                [code, code, code],
                (err, row) => {
                    if (err) return res.status(500).json({ error: err.message });
                    if (!row) return res.status(404).json({ error: "Visitation card not found." });
                    res.json({
                        school,
                        card: {
                            ...row,
                            student_name: `${row.student_first || ""} ${row.student_last || ""}`.trim() || "Student"
                        }
                    });
                }
            );
        });
    });

    // Send or Resend any Visitation Card Link via SMS
    app.post("/api/security/visitor-cards/:id/send-sms", auth, (req, res) => {
        const toPhone = req.body && req.body.phone;
        db.get(
            `SELECT v.*, s.first_name as student_first, s.last_name as student_last
             FROM visitor_cards v LEFT JOIN students s ON v.student_id = s.id WHERE v.id = ?`,
            [req.params.id],
            async (err, v) => {
                if (err || !v) return res.status(404).json({ error: "Visitor card not found" });
                const target = toPhone || v.visitor_phone || v.parent_phone;
                const tenant = req.tenantPrefix || (req.user && req.user.prefix) || process.env.SCHOOL_PREFIX || "TSCH";
                const shareUrl = `${buildPublicBase(req)}/share.html?card=${encodeURIComponent(v.barcode)}&tenant=${encodeURIComponent(tenant)}`;
                const stName = `${v.student_first || ""} ${v.student_last || ""}`.trim() || "Student";
                const msg = `Visitation Card (${stName}, ${v.valid_date}): Visitor ${v.visitor_name}. Barcode: ${v.barcode}. Open & download: ${shareUrl}`;
                const botResult = await dispatchSchoolBot({ recipient: target, message: msg, category: "VISITOR_CARD" });
                res.json({ success: true, share_url: shareUrl, bot: botResult });
            }
        );
    });

    // School WhatsApp Number Direct Bot Pairing (Baileys Multi-Device — no Meta API or fees)
    app.get("/api/school/whatsapp-bot/status", auth, (req, res) => {
        if (!isTechRole(req.user) && !["DOS", "Admin", "Headteacher", "CEO"].includes(req.user.role)) {
            return res.status(403).json({ error: "Forbidden" });
        }
        const tenant = resolveTenantPrefix(req);
        getBotConfig((cfg) => {
            const st = getWhatsAppStatus(tenant);
            res.json({
                ...st,
                saved_number: cfg.school_whatsapp_number || st.phone_number || ""
            });
        });
    });

    app.post("/api/school/whatsapp-bot/connect", auth, async (req, res) => {
        if (!isTechRole(req.user) && !["DOS", "Admin", "Headteacher", "CEO"].includes(req.user.role)) {
            return res.status(403).json({ error: "Only Tech or School Admin can connect the School WhatsApp Number." });
        }
        const tenant = resolveTenantPrefix(req);
        const rawPhone = String((req.body && (req.body.phone_number || req.body.school_whatsapp_number)) || "").trim();
        const resetSession = Boolean(req.body && req.body.reset_session);
        const normDigits = normalizeWhatsAppDigits(rawPhone);
        if (!normDigits || normDigits.length < 9) {
            return res.status(400).json({ error: "Enter a valid School WhatsApp Number (e.g. 256770123456 or 0770123456)." });
        }

        // Persist number & set whatsapp_web as active bot provider automatically
        await new Promise((resolve) => {
            getBotConfig((prev) => {
                const nextCfg = {
                    ...prev,
                    provider: "whatsapp_web",
                    school_whatsapp_number: normDigits
                };
                db.run(
                    `INSERT INTO app_settings (setting_key, setting_value) VALUES ('bot_config', ?)
                     ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value`,
                    [JSON.stringify(nextCfg)],
                    () => resolve()
                );
            });
        });

        const result = await connectWhatsAppNumber({
            tenantPrefix: tenant,
            phoneNumber: normDigits,
            db,
            asyncLocalStorage,
            resetSession
        });
        if (!result.ok && result.status === "ERROR") {
            return res.status(500).json(result);
        }
        res.json(result);
    });

    app.post("/api/school/whatsapp-bot/disconnect", auth, async (req, res) => {
        if (!isTechRole(req.user) && !["DOS", "Admin", "Headteacher", "CEO"].includes(req.user.role)) {
            return res.status(403).json({ error: "Forbidden" });
        }
        const tenant = resolveTenantPrefix(req);
        const out = await disconnectWhatsAppBot({ tenantPrefix: tenant, db, asyncLocalStorage });
        res.json(out);
    });

    // School OTP & Notification Bot Configuration & Delivery Logs (Replaces carrier SMS verification)
    app.get("/api/school/bot-config", auth, (req, res) => {
        if (!isTechRole(req.user) && !["DOS", "Admin", "Headteacher", "CEO"].includes(req.user.role)) {
            return res.status(403).json({ error: "Forbidden" });
        }
        const tenant = resolveTenantPrefix(req);
        getBotConfig((cfg) => {
            const eff = resolveBotConfig(cfg, tenant);
            const wa = getWhatsAppStatus(tenant);
            res.json({
                provider: eff.provider,
                configured: eff.configured,
                school_whatsapp_number: eff.schoolWaNumber || cfg.school_whatsapp_number || "",
                wa_connected: Boolean(wa.connected),
                wa_status: wa.status,
                wa_pairing_code: wa.pairing_code || "",
                wa_qr: wa.qr || "",
                bot_username: eff.botUsername || "",
                default_chat_id: eff.defaultChatId || "",
                webhook_url: eff.webhookUrl || "",
                phone_number_id: eff.phoneNumberId || "",
                connect_url: eff.connectUrl || "",
                bot_token_set: Boolean(eff.botToken)
            });
        });
    });

    app.post("/api/school/bot-config", auth, (req, res) => {
        if (!isTechRole(req.user) && !["DOS", "Admin", "Headteacher", "CEO"].includes(req.user.role)) {
            return res.status(403).json({ error: "Forbidden" });
        }
        const tenant = resolveTenantPrefix(req);
        getBotConfig((prev) => {
            const clearAll = Boolean(req.body.clear);
            const schoolWa = req.body.school_whatsapp_number !== undefined
                ? normalizeWhatsAppDigits(req.body.school_whatsapp_number)
                : (prev.school_whatsapp_number || "");
            const nextCfg = clearAll
                ? { provider: "console", school_whatsapp_number: "", bot_username: "", default_chat_id: "", webhook_url: "", phone_number_id: "", bot_token: "" }
                : {
                    provider: String(req.body.provider || prev.provider || "auto").trim().toLowerCase(),
                    school_whatsapp_number: schoolWa,
                    bot_username: String(req.body.bot_username ?? prev.bot_username ?? "").replace(/^@/, "").trim(),
                    default_chat_id: String(req.body.default_chat_id ?? prev.default_chat_id ?? "").trim(),
                    webhook_url: String(req.body.webhook_url ?? prev.webhook_url ?? "").trim(),
                    phone_number_id: String(req.body.phone_number_id ?? prev.phone_number_id ?? "").trim(),
                    bot_token: (req.body.bot_token && String(req.body.bot_token).trim()) ? String(req.body.bot_token).trim() : (prev.bot_token || "")
                };
            db.run(
                `INSERT INTO app_settings (setting_key, setting_value) VALUES ('bot_config', ?)
                 ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value`,
                [JSON.stringify(nextCfg)],
                (err) => {
                    if (err) return res.status(500).json({ error: err.message });
                    const eff = resolveBotConfig(nextCfg, tenant);
                    res.json({ success: true, provider: eff.provider, configured: eff.configured, connect_url: eff.connectUrl });
                }
            );
        });
    });

    app.post("/api/school/bot-test", auth, (req, res) => {
        if (!isTechRole(req.user) && !["DOS", "Admin", "Headteacher", "CEO"].includes(req.user.role)) {
            return res.status(403).json({ error: "Forbidden" });
        }
        const tenant = resolveTenantPrefix(req);
        getBotConfig(async (prev) => {
            try {
                const candidate = {
                    provider: req.body.provider || prev.provider,
                    school_whatsapp_number: req.body.school_whatsapp_number !== undefined ? req.body.school_whatsapp_number : prev.school_whatsapp_number,
                    bot_username: req.body.bot_username !== undefined ? req.body.bot_username : prev.bot_username,
                    default_chat_id: req.body.default_chat_id !== undefined ? req.body.default_chat_id : prev.default_chat_id,
                    webhook_url: req.body.webhook_url !== undefined ? req.body.webhook_url : prev.webhook_url,
                    phone_number_id: req.body.phone_number_id !== undefined ? req.body.phone_number_id : prev.phone_number_id,
                    bot_token: (req.body.bot_token && String(req.body.bot_token).trim()) ? req.body.bot_token : prev.bot_token
                };
                const result = await testBotConnection({ cfg: candidate, testChatId: req.body.test_chat_id || "", tenantPrefix: tenant });
                if (!result.ok) return res.status(400).json(result);
                res.json(result);
            } catch (err) {
                res.status(400).json({ ok: false, error: err.message });
            }
        });
    });

    async function linkTelegramChatIdentifier(identifierRaw, chatId) {
        const clean = String(identifierRaw || "").trim();
        const chatStr = String(chatId || "").trim();
        if (!clean || !chatStr) return 0;
        let linked = 0;
        if (clean.includes("@")) {
            await new Promise((r) => db.run(`UPDATE users SET bot_chat_id = ? WHERE LOWER(email) = LOWER(?)`, [chatStr, clean], function() { linked += this.changes || 0; r(); }));
            await new Promise((r) => db.run(`UPDATE parent_accounts SET bot_chat_id = ? WHERE LOWER(email) = LOWER(?)`, [chatStr, clean], function() { linked += this.changes || 0; r(); }));
            await new Promise((r) => db.run(`UPDATE students SET parent_bot_chat_id = ? WHERE LOWER(parent_email) = LOWER(?)`, [chatStr, clean], function() { linked += this.changes || 0; r(); }));
        } else {
            const normPhone = normalizePhoneDigits(clean);
            if (normPhone) {
                await new Promise((r) => db.run(`UPDATE parent_accounts SET bot_chat_id = ? WHERE phone = ?`, [chatStr, normPhone], function() { linked += this.changes || 0; r(); }));
                await new Promise((r) => db.all(`SELECT id, parent_phone FROM students WHERE parent_phone IS NOT NULL`, [], async (e, rows) => {
                    for (const s of (rows || [])) {
                        if (normalizePhoneDigits(s.parent_phone) === normPhone) {
                            await new Promise((r2) => db.run(`UPDATE students SET parent_bot_chat_id = ? WHERE id = ?`, [chatStr, s.id], () => { linked += 1; r2(); }));
                        }
                    }
                    r();
                }));
            }
            await new Promise((r) => db.run(`UPDATE users SET bot_chat_id = ? WHERE LOWER(username) = LOWER(?)`, [chatStr, clean], function() { linked += this.changes || 0; r(); }));
        }
        return linked;
    }

    app.post("/api/bot/telegram/poll", auth, (req, res) => {
        if (!isTechRole(req.user) && !["DOS", "Admin", "Headteacher", "CEO"].includes(req.user.role)) {
            return res.status(403).json({ error: "Forbidden" });
        }
        getBotConfig(async (cfg) => {
            const eff = resolveBotConfig(cfg);
            if (!eff.botToken) return res.status(400).json({ error: "Configure your Telegram Bot Token first." });
            try {
                const updates = await fetchTelegramBotUpdates(eff.botToken);
                let bound = 0;
                for (const u of updates) {
                    const msg = u.message || u.edited_message;
                    if (!msg || !msg.text || !msg.chat) continue;
                    const text = msg.text.trim();
                    const chatId = String(msg.chat.id);
                    const startMatch = text.match(/^\/start\s+(.+)$/i);
                    const arg = startMatch ? startMatch[1].trim() : text;
                    if (arg && (arg.includes("@") || /\d{7,}/.test(arg))) {
                        bound += await linkTelegramChatIdentifier(arg, chatId);
                    }
                }
                res.json({ success: true, updates_checked: updates.length, contacts_linked: bound });
            } catch (err) {
                res.status(500).json({ error: err.message });
            }
        });
    });

    app.post("/api/bot/telegram/webhook", async (req, res) => {
        try {
            const msg = req.body && (req.body.message || req.body.edited_message);
            if (msg && msg.text && msg.chat) {
                const text = String(msg.text).trim();
                const chatId = String(msg.chat.id);
                const startMatch = text.match(/^\/start\s+(.+)$/i);
                const arg = startMatch ? startMatch[1].trim() : text;
                if (arg && (arg.includes("@") || /\d{7,}/.test(arg))) {
                    const count = await linkTelegramChatIdentifier(arg, chatId);
                    getBotConfig((cfg) => {
                        sendBotMessage({
                            db,
                            recipient: arg,
                            chatId,
                            message: count > 0
                                ? `Linked your Telegram to ${arg}. You will now receive School OTP codes here.`
                                : `Chat ID ${chatId} noted, but ${arg} was not matched in school records yet.`,
                            category: "BOT_LINK",
                            cfg
                        });
                    });
                }
            }
        } catch (e) {}
        res.json({ ok: true });
    });

    app.post("/api/school/bot/send", auth, async (req, res) => {
        const { to, message, category, chat_id } = req.body;
        if (!to || !message) return res.status(400).json({ error: "Recipient and message required." });
        const result = await dispatchSchoolBot({ recipient: to, chatId: chat_id || "", message, category: category || "SHARE_LINK" });
        res.json({ success: result.ok, ...result });
    });

    app.get("/api/school/bot/logs", auth, (req, res) => {
        db.all(`SELECT * FROM bot_logs ORDER BY id DESC LIMIT 60`, [], (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json(rows || []);
        });
    });

    // Term Trips & Parent Excursion Schedule
    app.get("/api/school/trips", (req, res) => {
        db.all(`SELECT * FROM school_trips ORDER BY trip_date ASC, id DESC`, [], (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json(rows || []);
        });
    });

    app.post("/api/school/trips", auth, (req, res) => {
        const allowed = ["DOS", "Admin", "Headteacher", "CEO", "Teacher", "Finance", "Accounts", "Tech", "System Technician"];
        if (!allowed.includes(req.user.role)) return res.status(403).json({ error: "Forbidden" });
        const { title, destination, term, year, trip_date, fee_amount, class_id, class_name, notes } = req.body;
        if (!title) return res.status(400).json({ error: "Trip title is required." });
        db.run(
            `INSERT INTO school_trips (title, destination, term, year, trip_date, fee_amount, class_id, class_name, notes)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [title.trim(), destination || "", term || "Term 1", year || new Date().getFullYear().toString(), trip_date || todayISO(), parseFloat(fee_amount) || 0, class_id || null, class_name || "ALL", notes || ""],
            function(err) {
                if (err) return res.status(500).json({ error: err.message });
                res.json({ success: true, id: this.lastID });
            }
        );
    });

    app.delete("/api/school/trips/:id", auth, (req, res) => {
        db.run(`DELETE FROM school_trips WHERE id = ?`, [req.params.id], function(err) {
            if (err) return res.status(500).json({ error: err.message });
            res.json({ success: true });
        });
    });

    // Generate a Visitor Card (Authenticated Parent, No OTP Required)
    app.post("/api/parent/visitor-cards", auth, (req, res) => {
        const { student_id, visitor_name, visitor_phone, purpose, valid_date } = req.body;
        const parentPhone = req.user.phone || normalizePhoneDigits(req.body.parent_phone) || "";
        const parentEmail = String(req.user.email || "").trim().toLowerCase();

        if (!student_id || !visitor_name) {
            return res.status(400).json({ error: "Student and visitor full name are required." });
        }

        db.get(`SELECT id, first_name, last_name, parent_phone, parent_email FROM students WHERE id = ?`, [student_id], (err2, st) => {
            if (err2 || !st) return res.status(404).json({ error: "Student not found." });
            const ownsByEmail = parentEmail && st.parent_email && st.parent_email.toLowerCase() === parentEmail;
            const ownsByPhone = parentPhone && normalizePhoneDigits(st.parent_phone) === parentPhone;
            if (req.user.role === "Parent" && !ownsByEmail && !ownsByPhone) {
                return res.status(403).json({ error: "You can only generate visitor cards for your own child." });
            }

            const dateStr = (valid_date || todayISO()).trim();
            const rand4 = Math.floor(1000 + Math.random() * 9000);
            const cardCode = `VIS-${dateStr.replace(/-/g, "")}-${rand4}`;
            const barcode = `VIS${dateStr.replace(/-/g, "").slice(2)}${rand4}`;
            const effParentPhone = parentPhone || normalizePhoneDigits(st.parent_phone || "") || "000000000";

            db.run(
                `INSERT INTO visitor_cards (card_code, barcode, visitor_name, visitor_phone, parent_phone, student_id, purpose, valid_date, status)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE')`,
                [cardCode, barcode, visitor_name.trim(), visitor_phone || effParentPhone, effParentPhone, st.id, purpose || "Parent / Guardian Visit", dateStr],
                function(err3) {
                    if (err3) return res.status(500).json({ error: err3.message });
                    if (io) io.emit("db_updated", { module: "visitor_cards" });
                    res.json({
                        success: true,
                        card: {
                            id: this.lastID,
                            card_code: cardCode,
                            barcode,
                            visitor_name: visitor_name.trim(),
                            visitor_phone: visitor_phone || effParentPhone,
                            parent_phone: effParentPhone,
                            student_id: st.id,
                            student_name: `${st.first_name} ${st.last_name}`,
                            purpose: purpose || "Parent / Guardian Visit",
                            valid_date: dateStr,
                            status: "ACTIVE"
                        }
                    });
                }
            );
        });
    });

    // =====================================================
    // SECURITY GATE: BARCODE SCANNING & ANTI-BUDDY-PUNCHING
    // =====================================================

    app.post("/api/security/scan-barcode", auth, (req, res) => {
        const { barcode, gate_action } = req.body;
        if (!barcode) return res.status(400).json({ error: "Barcode is required." });
        const code = String(barcode).trim();
        const requestedAction = (gate_action || "AUTO").toUpperCase();
        const today = todayISO();

        const logSecurityEvent = (entityType, entityId, entityName, action, reason, cb) => {
            db.run(
                `INSERT INTO security_scan_logs (barcode, entity_type, entity_id, entity_name, action, reason, photo_verified, security_user_id)
                 VALUES (?, ?, ?, ?, ?, ?, 1, ?)`,
                [code, entityType, entityId || null, entityName || "Unknown", action, reason || "", req.user.id || 0],
                () => {
                    if (io) io.emit("db_updated", { module: "security_logs" });
                    if (cb) cb();
                }
            );
        };

        // 1. Check Visitor Cards first
        db.get(
            `SELECT v.*, ${dbNowExpr} as db_now, s.first_name as student_first, s.last_name as student_last, s.grade as student_grade
             FROM visitor_cards v
             LEFT JOIN students s ON v.student_id = s.id
             WHERE v.barcode = ? OR v.card_code = ?`,
            [code, code],
            (err, vCard) => {
                if (err) return res.status(500).json({ error: err.message });
                if (vCard) {
                    if (vCard.status === "REVOKED") {
                        return logSecurityEvent("VISITOR", vCard.id, vCard.visitor_name, "DENIED_REVOKED", "Visitor card was revoked.", () => {
                            res.status(403).json({ blocked: true, alert_type: "REVOKED", error: "ACCESS DENIED: This visitor card has been REVOKED." });
                        });
                    }
                    if (vCard.valid_date && vCard.valid_date !== today) {
                        return logSecurityEvent("VISITOR", vCard.id, vCard.visitor_name, "DENIED_EXPIRED", `Valid date ${vCard.valid_date} != today ${today}`, () => {
                            res.status(403).json({ blocked: true, alert_type: "EXPIRED", error: `ACCESS DENIED: Visitor card is only valid for ${vCard.valid_date}, not today (${today}).` });
                        });
                    }
                    if (vCard.status === "CHECKED_OUT") {
                        return logSecurityEvent("VISITOR", vCard.id, vCard.visitor_name, "DENIED_BUDDY_PUNCH", "Visitor card already checked OUT — pass-back attempt blocked.", () => {
                            res.status(403).json({
                                blocked: true,
                                alert_type: "BUDDY_PUNCH",
                                error: `ANTI-BUDDY-PUNCH BLOCKED: Visitor card ${vCard.card_code} was already used and checked OUT! A new visitor pass is required.`
                            });
                        });
                    }
                    if (vCard.status === "CHECKED_IN") {
                        // Cooldown check (< 2 mins since check-in -> buddy punch pass-back)
                        const checkedInMs = vCard.checked_in_at ? new Date(vCard.checked_in_at).getTime() : 0;
                        const nowMs = vCard.db_now ? new Date(vCard.db_now).getTime() : Date.now();
                        const elapsedSec = (nowMs - checkedInMs) / 1000;
                        if (requestedAction === "IN" || (requestedAction === "AUTO" && !isNaN(elapsedSec) && elapsedSec >= 0 && elapsedSec < 120)) {
                            return logSecurityEvent("VISITOR", vCard.id, vCard.visitor_name, "DENIED_BUDDY_PUNCH", "Card already CHECKED_IN inside gate — pass-back attempt blocked.", () => {
                                res.status(403).json({
                                    blocked: true,
                                    alert_type: "BUDDY_PUNCH",
                                    error: `ANTI-BUDDY-PUNCH BLOCKED: ${vCard.visitor_name} is ALREADY inside campus! Card cannot be handed back through the gate.`
                                });
                            });
                        }
                        // Check OUT
                        db.run(`UPDATE visitor_cards SET status = 'CHECKED_OUT', checked_out_at = CURRENT_TIMESTAMP, scanned_by_security = ? WHERE id = ?`, [req.user.id || 0, vCard.id], () => {
                            logSecurityEvent("VISITOR", vCard.id, vCard.visitor_name, "OUT", "Visitor checked OUT", () => {
                                res.json({
                                    success: true,
                                    action: "OUT",
                                    entity_type: "VISITOR",
                                    entity_name: vCard.visitor_name,
                                    details: `Visiting ${vCard.student_first} ${vCard.student_last} (${vCard.student_grade || ""}) — Purpose: ${vCard.purpose}`,
                                    parent_phone: vCard.parent_phone,
                                    message: `Visitor Checked OUT: ${vCard.visitor_name}`
                                });
                            });
                        });
                        return;
                    }

                    // Status is ACTIVE -> Check IN
                    db.run(`UPDATE visitor_cards SET status = 'CHECKED_IN', checked_in_at = CURRENT_TIMESTAMP, scanned_by_security = ? WHERE id = ?`, [req.user.id || 0, vCard.id], () => {
                        logSecurityEvent("VISITOR", vCard.id, vCard.visitor_name, "IN", "Verified visitor checked IN", () => {
                            res.json({
                                success: true,
                                action: "IN",
                                entity_type: "VISITOR",
                                entity_name: vCard.visitor_name,
                                details: `Authorized for ${vCard.student_first} ${vCard.student_last} (${vCard.student_grade || ""}) | Parent Phone: ${vCard.parent_phone} | Purpose: ${vCard.purpose}`,
                                card_code: vCard.card_code,
                                message: `VERIFIED VISITOR IN: ${vCard.visitor_name}`
                            });
                        });
                    });
                    return;
                }

                // 2. Check Student Barcode / Student ID
                db.get(
                    `SELECT s.*, c.name as class_name FROM students s LEFT JOIN classes c ON s.class_id = c.id WHERE s.barcode = ? OR s.student_id = ?`,
                    [code, code],
                    (err2, student) => {
                        if (err2) return res.status(500).json({ error: err2.message });
                        if (student) {
                            const fullName = `${student.first_name} ${student.last_name}`;
                            db.get(
                                `SELECT *, ${dbNowExpr} as db_now FROM security_scan_logs WHERE entity_type = 'STUDENT' AND entity_id = ? AND action IN ('IN', 'OUT') ORDER BY id DESC LIMIT 1`,
                                [student.id],
                                (err3, lastLog) => {
                                    const lastIsToday = lastLog && lastLog.scanned_at && lastLog.db_now &&
                                        new Date(lastLog.scanned_at).toISOString().slice(0, 10) === new Date(lastLog.db_now).toISOString().slice(0, 10);
                                    const nowMs = lastLog && lastLog.db_now ? new Date(lastLog.db_now).getTime() : Date.now();
                                    const elapsedSec = lastLog && lastLog.scanned_at ? (nowMs - new Date(lastLog.scanned_at).getTime()) / 1000 : 99999;

                                    if (lastIsToday && !isNaN(elapsedSec) && elapsedSec >= 0 && elapsedSec < 180) {
                                        return logSecurityEvent("STUDENT", student.id, fullName, "DENIED_BUDDY_PUNCH", `Cooldown lock (${Math.round(elapsedSec)}s) — pass-back attempt blocked`, () => {
                                            res.status(403).json({
                                                blocked: true,
                                                alert_type: "BUDDY_PUNCH",
                                                entity_name: fullName,
                                                error: `ANTI-BUDDY-PUNCH BLOCKED: ${fullName} (${student.student_id}) was already scanned ${lastLog.action} ${Math.round(elapsedSec)}s ago! Badge pass-back denied.`
                                            });
                                        });
                                    }

                                    if (lastIsToday && lastLog.action === "IN" && requestedAction === "IN") {
                                        return logSecurityEvent("STUDENT", student.id, fullName, "DENIED_BUDDY_PUNCH", "Student already checked IN — duplicate IN blocked", () => {
                                            res.status(403).json({
                                                blocked: true,
                                                alert_type: "BUDDY_PUNCH",
                                                entity_name: fullName,
                                                error: `ANTI-BUDDY-PUNCH BLOCKED: ${fullName} is ALREADY checked IN! Confirm identity before checking out.`
                                            });
                                        });
                                    }

                                    const nextAction = ["IN", "OUT"].includes(requestedAction)
                                        ? requestedAction
                                        : (lastIsToday && lastLog.action === "IN" ? "OUT" : "IN");

                                    db.run(
                                        `INSERT INTO student_gate_attendance (student_id, class_id, scan_date, scan_type, scan_method, scanner_id, status) VALUES (?, ?, ?, ?, 'BARCODE', 'Security Gate', 'PRESENT')`,
                                        [student.id, student.class_id || null, today, nextAction],
                                        () => {}
                                    );
                                    logSecurityEvent("STUDENT", student.id, fullName, nextAction, `Student verified at gate (${student.class_name || student.grade || ""})`, () => {
                                        res.json({
                                            success: true,
                                            action: nextAction,
                                            entity_type: "STUDENT",
                                            entity_name: fullName,
                                            details: `Student ID: ${student.student_id} | Class: ${student.class_name || student.grade || "-"} | Parent: ${student.parent_name || "-"} (${student.parent_phone || "-"})`,
                                            photo_base64: student.photo_base64 || null,
                                            message: `Student Verified ${nextAction}: ${fullName}`
                                        });
                                    });
                                }
                            );
                            return;
                        }

                        // 3. Check Staff / Teacher Barcode (username or user_code)
                        db.get(
                            `SELECT id, first_name, last_name, role, username, user_code, photo_base64 FROM users WHERE username = ? OR user_code = ?`,
                            [code, code],
                            (err3, staff) => {
                                if (err3) return res.status(500).json({ error: err3.message });
                                if (!staff) {
                                    return logSecurityEvent("UNKNOWN", null, code, "DENIED_UNKNOWN", "Unrecognized barcode at security gate", () => {
                                        res.status(404).json({ blocked: true, alert_type: "UNKNOWN", error: `UNRECOGNIZED BARCODE: "${code}" does not match any Student, Staff, or Visitor Card.` });
                                    });
                                }

                                const staffName = `${staff.first_name} ${staff.last_name}`;
                                db.get(
                                    `SELECT *, ${dbNowExpr} as db_now FROM security_scan_logs WHERE entity_type = 'STAFF' AND entity_id = ? AND action IN ('IN', 'OUT') ORDER BY id DESC LIMIT 1`,
                                    [staff.id],
                                    (err4, lastLog) => {
                                        const lastIsToday = lastLog && lastLog.scanned_at && lastLog.db_now &&
                                            new Date(lastLog.scanned_at).toISOString().slice(0, 10) === new Date(lastLog.db_now).toISOString().slice(0, 10);
                                        const nowMs = lastLog && lastLog.db_now ? new Date(lastLog.db_now).getTime() : Date.now();
                                        const elapsedSec = lastLog && lastLog.scanned_at ? (nowMs - new Date(lastLog.scanned_at).getTime()) / 1000 : 99999;

                                        if (lastIsToday && !isNaN(elapsedSec) && elapsedSec >= 0 && elapsedSec < 180) {
                                            return logSecurityEvent("STAFF", staff.id, staffName, "DENIED_BUDDY_PUNCH", "Staff badge cooldown lock — buddy punching blocked", () => {
                                                res.status(403).json({
                                                    blocked: true,
                                                    alert_type: "BUDDY_PUNCH",
                                                    entity_name: staffName,
                                                    error: `ANTI-BUDDY-PUNCH BLOCKED: Staff badge ${staff.username} was scanned ${Math.round(elapsedSec)}s ago!`
                                                });
                                            });
                                        }

                                        const nextAction = ["IN", "OUT"].includes(requestedAction)
                                            ? requestedAction
                                            : (lastIsToday && lastLog.action === "IN" ? "OUT" : "IN");

                                        logSecurityEvent("STAFF", staff.id, staffName, nextAction, `${staff.role} gate scan`, () => {
                                            res.json({
                                                success: true,
                                                action: nextAction,
                                                entity_type: "STAFF",
                                                entity_name: staffName,
                                                details: `Role: ${staff.role} | Code: ${staff.username}`,
                                                photo_base64: staff.photo_base64 || null,
                                                message: `Staff Verified ${nextAction}: ${staffName} (${staff.role})`
                                            });
                                        });
                                    }
                                );
                            }
                        );
                    }
                );
            }
        );
    });

    app.get("/api/security/logs", auth, (req, res) => {
        db.all(`SELECT * FROM security_scan_logs ORDER BY id DESC LIMIT 60`, [], (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json(rows || []);
        });
    });

    app.get("/api/security/visitors", auth, (req, res) => {
        db.all(
            `SELECT v.*, s.first_name as student_first, s.last_name as student_last, s.grade as student_grade
             FROM visitor_cards v
             LEFT JOIN students s ON v.student_id = s.id
             ORDER BY v.id DESC LIMIT 50`,
            [],
            (err, rows) => {
                if (err) return res.status(500).json({ error: err.message });
                res.json(rows || []);
            }
        );
    });

    // =====================================================
    // NOTICES (NEWS & REMINDERS) & CALENDAR EVENTS
    // =====================================================

    app.get("/api/school/notices", (req, res) => {
        db.all(`SELECT * FROM school_notices ORDER BY id DESC LIMIT 30`, [], (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json(rows || []);
        });
    });

    app.post("/api/school/notices", auth, (req, res) => {
        const { title, body, target_role } = req.body;
        if (!title || !body) return res.status(400).json({ error: "Title and message required" });
        db.run(
            `INSERT INTO school_notices (title, body, target_role, created_by) VALUES (?, ?, ?, ?)`,
            [title, body, target_role || "ALL", req.user.name || req.user.role],
            function(err) {
                if (err) return res.status(500).json({ error: err.message });
                res.json({ success: true, id: this.lastID });
            }
        );
    });

    app.delete("/api/school/notices/:id", auth, (req, res) => {
        db.run(`DELETE FROM school_notices WHERE id = ?`, [req.params.id], function(err) {
            if (err) return res.status(500).json({ error: err.message });
            res.json({ success: true });
        });
    });

    app.get("/api/school/events", (req, res) => {
        db.all(`SELECT * FROM school_events ORDER BY event_date ASC`, [], (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json(rows || []);
        });
    });

    app.post("/api/school/events", (req, res) => {
        const { title, event_date, event_type, description } = req.body;
        db.run(
            `INSERT INTO school_events (title, event_date, event_type, description) VALUES (?, ?, ?, ?)`,
            [title, event_date, event_type, description],
            function(err) {
                if (err) return res.status(500).json({ error: err.message });
                res.json({ success: true, id: this.lastID });
            }
        );
    });

    app.delete("/api/school/events/:id", (req, res) => {
        db.run(`DELETE FROM school_events WHERE id = ?`, [req.params.id], function(err) {
            if (err) return res.status(500).json({ error: err.message });
            res.json({ success: true });
        });
    });

    app.get("/api/school/users", (req, res) => {
        db.all(
            `SELECT id, first_name, last_name, email, phone, role, username, is_active, COALESCE(is_head_of_security, 0) as is_head_of_security, photo_url FROM users ORDER BY id`,
            [],
            (err, rows) => {
                if (err) return res.status(500).json({ error: err.message });
                res.json(rows || []);
            }
        );
    });

    // =====================================================
    // LIBRARY (EBOOKS, PAST PAPERS, HOLIDAY WORK FOR ALL STUDENTS)
    // =====================================================

    app.get("/api/school/library", (req, res) => {
        const { category, class_name, search } = req.query;
        getActiveSchoolLevels((activeLevels) => {
            db.all(
                `SELECT id, title, category, subject, class_name, level_category, description,
                        file_name, file_mime, external_url, uploaded_by, downloads, share_code, created_at,
                        (CASE WHEN (file_data IS NOT NULL AND file_data != '') OR (external_url IS NOT NULL AND external_url != '') THEN 1 ELSE 0 END) as has_file
                 FROM library_resources
                 ORDER BY id DESC`,
                [],
                (err, rows) => {
                    if (err) return res.status(500).json({ error: err.message });
                    let list = rows || [];
                    if (activeLevels.length > 0) {
                        const lvSet = new Set(activeLevels.map(l => l.toLowerCase()));
                        list = list.filter(r => !r.level_category || r.level_category === "ALL" || lvSet.has(r.level_category.toLowerCase()));
                    }
                    if (category && category !== "ALL") {
                        list = list.filter(r => (r.category || "").toUpperCase() === category.toUpperCase());
                    }
                    if (class_name && class_name !== "ALL") {
                        list = list.filter(r => !r.class_name || r.class_name === "ALL" || r.class_name.toLowerCase() === class_name.toLowerCase());
                    }
                    if (search) {
                        const q = search.toLowerCase();
                        list = list.filter(r =>
                            (r.title || "").toLowerCase().includes(q) ||
                            (r.subject || "").toLowerCase().includes(q) ||
                            (r.description || "").toLowerCase().includes(q) ||
                            (r.class_name || "").toLowerCase().includes(q)
                        );
                    }
                    res.json(list);
                }
            );
        });
    });

    app.post("/api/school/library", auth, async (req, res) => {
        const allowed = ["DOS", "Admin", "Teacher", "Headteacher", "CEO", "System Technician", "Tech"];
        if (!allowed.includes(req.user.role)) return res.status(403).json({ error: "Only DOS, Admin, or Teachers can upload library resources." });

        const { title, category, subject, class_name, level_category, description, file_name, file_mime, file_data, external_url } = req.body;
        if (!title || !category) return res.status(400).json({ error: "Title and category are required." });
        const cat = String(category).toUpperCase();
        if (!["EBOOK", "PAST_PAPER", "HOLIDAY_WORK", "TEXTBOOK", "NOTES"].includes(cat)) {
            return res.status(400).json({ error: "Category must be EBOOK, PAST_PAPER, HOLIDAY_WORK, TEXTBOOK, or NOTES." });
        }
        const shareCode = "BK" + Date.now().toString(36).toUpperCase() + Math.random().toString(36).slice(2, 5).toUpperCase();

        let storedExternalUrl = external_url || null;
        let storedFileData = file_data || null;
        if (file_data && !storedExternalUrl) {
            try {
                const uploaded = await persistDataUrlToStorage({
                    dataUrl: file_data,
                    folder: "ebooks",
                    fileName: file_name || `${title}.pdf`,
                    mimeType: file_mime,
                    req
                });
                if (uploaded && uploaded.url) {
                    storedExternalUrl = uploaded.url;
                    storedFileData = null;
                }
            } catch (e) {}
        }

        db.run(
            `INSERT INTO library_resources (title, category, subject, class_name, level_category, description, file_name, file_mime, file_data, external_url, uploaded_by, share_code)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                title.trim(),
                cat,
                subject || "General",
                class_name || "ALL",
                level_category || "ALL",
                description || "",
                file_name || null,
                file_mime || null,
                storedFileData,
                storedExternalUrl,
                req.user.name || req.user.role,
                shareCode
            ],
            function(err) {
                if (err) return res.status(500).json({ error: err.message });
                res.json({ success: true, id: this.lastID, share_code: shareCode, file_url: storedExternalUrl });
            }
        );
    });

    app.get("/api/school/library/:id/download", (req, res) => {
        db.get(`SELECT * FROM library_resources WHERE id = ?`, [req.params.id], (err, row) => {
            if (err) return res.status(500).json({ error: err.message });
            if (!row) return res.status(404).json({ error: "Resource not found." });
            db.run(`UPDATE library_resources SET downloads = COALESCE(downloads, 0) + 1 WHERE id = ?`, [row.id], () => {});
            res.json(row);
        });
    });

    app.get("/api/school/public/book/:id", (req, res) => {
        getSchoolProfile((school) => {
            db.get(`SELECT * FROM library_resources WHERE id = ?`, [req.params.id], (err, row) => {
                if (err) return res.status(500).json({ error: err.message });
                if (!row) return res.status(404).json({ error: "Book or resource not found." });
                db.run(`UPDATE library_resources SET downloads = COALESCE(downloads, 0) + 1 WHERE id = ?`, [row.id], () => {});
                res.json({ school, book: row });
            });
        });
    });

    app.delete("/api/school/library/:id", auth, (req, res) => {
        const allowed = ["DOS", "Admin", "Teacher", "Headteacher", "CEO", "System Technician", "Tech"];
        if (!allowed.includes(req.user.role)) return res.status(403).json({ error: "Forbidden" });
        db.run(`DELETE FROM library_resources WHERE id = ?`, [req.params.id], function(err) {
            if (err) return res.status(500).json({ error: err.message });
            res.json({ success: true });
        });
    });

    // =====================================================
    // TEACHER LESSON NOTES & PHONE SHARE ACCESS
    // =====================================================

    app.get("/api/school/lesson-notes", auth, (req, res) => {
        const { class_id, subject_id } = req.query;
        let sql = `
            SELECT ln.*, c.name as class_name, s.name as subject_name, u.first_name as teacher_first, u.last_name as teacher_last
            FROM lesson_notes ln
            LEFT JOIN classes c ON ln.class_id = c.id
            LEFT JOIN subjects s ON ln.subject_id = s.id
            LEFT JOIN users u ON ln.teacher_id = u.id
            WHERE 1=1
        `;
        const params = [];
        if (class_id) { sql += ` AND ln.class_id = ?`; params.push(class_id); }
        if (subject_id) { sql += ` AND ln.subject_id = ?`; params.push(subject_id); }
        sql += ` ORDER BY ln.id DESC LIMIT 60`;
        db.all(sql, params, (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json(rows || []);
        });
    });

    app.post("/api/school/lesson-notes", auth, async (req, res) => {
        const allowed = ["DOS", "Admin", "Teacher", "Headteacher", "CEO", "System Technician", "Tech"];
        if (!allowed.includes(req.user.role)) return res.status(403).json({ error: "Forbidden" });
        const { class_id, subject_id, title, content, attachment_name, attachment_mime, attachment_data, external_url, notify_parents } = req.body;
        if (!title) return res.status(400).json({ error: "Lesson note title required" });
        const shareCode = "NT" + Date.now().toString(36).toUpperCase();

        let nextExternalUrl = external_url || null;
        let nextAttachmentData = attachment_data || null;
        if (attachment_data && !nextExternalUrl) {
            try {
                const stored = await persistDataUrlToStorage({
                    dataUrl: attachment_data,
                    folder: "notes",
                    fileName: attachment_name || `${title}.pdf`,
                    mimeType: attachment_mime,
                    req
                });
                if (stored && stored.url) {
                    nextExternalUrl = stored.url;
                    nextAttachmentData = null;
                }
            } catch (e) {}
        }

        db.run(
            `INSERT INTO lesson_notes (class_id, subject_id, teacher_id, title, content, attachment_name, attachment_mime, attachment_data, external_url, share_code)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [class_id || null, subject_id || null, req.user.id || null, title.trim(), content || "", attachment_name || null, attachment_mime || null, nextAttachmentData, nextExternalUrl, shareCode],
            async function(err) {
                if (err) return res.status(500).json({ error: err.message });
                const noteId = this.lastID;
                const tenant = req.tenantPrefix || (req.user && req.user.prefix) || process.env.SCHOOL_PREFIX || "TSCH";
                const shareUrl = `${buildPublicBase(req)}/share.html?note_id=${noteId}&tenant=${encodeURIComponent(tenant)}`;

                if (notify_parents && class_id) {
                    db.all(`SELECT DISTINCT parent_phone, parent_bot_chat_id, first_name FROM students WHERE status != 'REJECTED' AND class_id = ? AND (parent_phone IS NOT NULL OR parent_bot_chat_id IS NOT NULL) LIMIT 30`, [class_id], async (e2, parents) => {
                        if (Array.isArray(parents)) {
                            for (const p of parents) {
                                const rec = p.parent_phone || p.parent_bot_chat_id || "";
                                if (rec) {
                                    await dispatchSchoolBot({ recipient: rec, chatId: p.parent_bot_chat_id || "", message: `Class Notes Shared (${title.trim()}): Open on phone: ${shareUrl}`, category: "LESSON_NOTE" });
                                }
                            }
                        }
                    });
                }
                res.json({ success: true, id: noteId, share_code: shareCode, share_url: shareUrl });
            }
        );
    });

    app.delete("/api/school/lesson-notes/:id", auth, (req, res) => {
        const allowed = ["DOS", "Admin", "Teacher", "Headteacher", "CEO", "System Technician", "Tech"];
        if (!allowed.includes(req.user.role)) return res.status(403).json({ error: "Forbidden" });
        db.run(`DELETE FROM lesson_notes WHERE id = ?`, [req.params.id], function(err) {
            if (err) return res.status(500).json({ error: err.message });
            res.json({ success: true });
        });
    });

    app.get("/api/school/public/notes", (req, res) => {
        const { class_id, note_id } = req.query;
        getSchoolProfile((school) => {
            let nSql = `
                SELECT ln.*, c.name as class_name, s.name as subject_name, u.first_name as teacher_first, u.last_name as teacher_last
                FROM lesson_notes ln
                LEFT JOIN classes c ON ln.class_id = c.id
                LEFT JOIN subjects s ON ln.subject_id = s.id
                LEFT JOIN users u ON ln.teacher_id = u.id
                WHERE 1=1
            `;
            const params = [];
            if (note_id) { nSql += ` AND ln.id = ?`; params.push(note_id); }
            else if (class_id) { nSql += ` AND ln.class_id = ?`; params.push(class_id); }
            nSql += ` ORDER BY ln.id DESC LIMIT 40`;

            db.all(nSql, params, (err, notes) => {
                if (err) return res.status(500).json({ error: err.message });
                db.get(`SELECT name FROM classes WHERE id = ?`, [class_id || 0], (e2, clsRow) => {
                    const clsName = clsRow ? clsRow.name : null;
                    db.all(
                        `SELECT id, title, category, subject, class_name, description, file_name, external_url, uploaded_by, downloads
                         FROM library_resources
                         ${clsName ? `WHERE class_name = 'ALL' OR LOWER(class_name) = LOWER(?)` : ``}
                         ORDER BY id DESC LIMIT 30`,
                        clsName ? [clsName] : [],
                        (e3, books) => {
                            res.json({ school, class_name: clsName, notes: notes || [], books: books || [] });
                        }
                    );
                });
            });
        });
    });

    // =====================================================
    // RESEND EMAIL CONFIGURATION & PASSWORD RESET (NO OTP LOGIN)
    // =====================================================
    app.get("/api/school/resend-config", auth, (req, res) => {
        if (!isTechRole(req.user) && !["DOS", "Admin", "Headteacher", "CEO"].includes(req.user.role)) {
            return res.status(403).json({ error: "Forbidden" });
        }
        getResendConfig((cfg) => {
            res.json({
                from_email: cfg.from_email || "",
                from_name: cfg.from_name || "",
                api_key_set: Boolean(cfg.api_key || process.env.RESEND_API_KEY)
            });
        });
    });

    app.post("/api/school/resend-config", auth, (req, res) => {
        if (!isTechRole(req.user) && !["DOS", "Admin", "Headteacher", "CEO"].includes(req.user.role)) {
            return res.status(403).json({ error: "Forbidden" });
        }
        getResendConfig((prev) => {
            const nextCfg = {
                from_email: (req.body.from_email ?? prev.from_email ?? "onboarding@resend.dev").trim(),
                from_name: (req.body.from_name ?? prev.from_name ?? "School Management System").trim(),
                api_key: (req.body.api_key && req.body.api_key.trim()) ? req.body.api_key.trim() : (prev.api_key || "")
            };
            db.run(
                `INSERT INTO app_settings (setting_key, setting_value) VALUES ('resend_config', ?)
                 ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value`,
                [JSON.stringify(nextCfg)],
                (err) => {
                    if (err) return res.status(500).json({ error: err.message });
                    res.json({ success: true, from_email: nextCfg.from_email, api_key_set: Boolean(nextCfg.api_key || process.env.RESEND_API_KEY) });
                }
            );
        });
    });

    app.post("/api/auth/forgot-password", async (req, res) => {
        const emailRaw = String((req.body && req.body.email) || "").trim().toLowerCase();
        const phoneRaw = String((req.body && req.body.phone) || "").trim();
        const linRaw = String((req.body && req.body.lin) || "").trim();
        const reqType = String((req.body && req.body.account_type) || "AUTO").toUpperCase();
        const delivery = String((req.body && req.body.delivery) || "EMAIL").toUpperCase() === "BOT" ? "BOT" : "EMAIL";
        const lookupVal = emailRaw || phoneRaw || linRaw;

        if (!lookupVal) {
            return res.status(400).json({ error: "Enter your Email, Phone Number, Username, or Student LIN." });
        }

        const normPhone = normalizePhoneDigits(phoneRaw || (!lookupVal.includes("@") ? lookupVal : ""));

        const findTarget = () => new Promise((resolve) => {
            if (reqType === "STUDENT" || linRaw) {
                const sql = linRaw || !lookupVal.includes("@")
                    ? `SELECT id, first_name, last_name, email, phone, parent_email, parent_phone, parent_bot_chat_id, lin, student_id FROM students WHERE UPPER(lin) = UPPER(?) OR UPPER(student_id) = UPPER(?) LIMIT 1`
                    : `SELECT id, first_name, last_name, email, phone, parent_email, parent_phone, parent_bot_chat_id, lin, student_id FROM students WHERE LOWER(email) = LOWER(?) LIMIT 1`;
                return db.get(sql, linRaw || !lookupVal.includes("@") ? [linRaw || lookupVal, linRaw || lookupVal] : [emailRaw], (e, st) => {
                    if (st) return resolve({
                        account_type: "STUDENT",
                        email: (st.email || st.parent_email || "").toLowerCase(),
                        phone: normalizePhoneDigits(st.parent_phone || st.phone || ""),
                        chatId: st.parent_bot_chat_id || "",
                        lin: st.lin || st.student_id,
                        name: `${st.first_name} ${st.last_name}`
                    });
                    resolve(null);
                });
            }
            if (reqType === "PARENT") {
                const checkParentStudents = () => {
                    db.all(`SELECT parent_name, parent_email, parent_phone, parent_bot_chat_id FROM students WHERE status != 'REJECTED'`, [], (e2, rows) => {
                        const hit = (rows || []).find(r =>
                            (emailRaw && r.parent_email && r.parent_email.toLowerCase() === emailRaw) ||
                            (normPhone && normalizePhoneDigits(r.parent_phone) === normPhone)
                        );
                        if (hit) {
                            return resolve({
                                account_type: "PARENT",
                                email: (hit.parent_email || emailRaw || "").toLowerCase(),
                                phone: normalizePhoneDigits(hit.parent_phone || "") || normPhone,
                                chatId: hit.parent_bot_chat_id || "",
                                lin: null,
                                name: hit.parent_name || "Parent / Guardian"
                            });
                        }
                        resolve(null);
                    });
                };
                if (emailRaw) {
                    return db.get(`SELECT * FROM parent_accounts WHERE LOWER(email) = LOWER(?) LIMIT 1`, [emailRaw], (e, pa) => {
                        if (pa) return resolve({ account_type: "PARENT", email: (pa.email || emailRaw).toLowerCase(), phone: pa.phone || normPhone, chatId: pa.bot_chat_id || "", lin: null, name: pa.parent_name || "Parent / Guardian" });
                        checkParentStudents();
                    });
                }
                if (normPhone) {
                    return db.get(`SELECT * FROM parent_accounts WHERE phone = ? LIMIT 1`, [normPhone], (e, pa) => {
                        if (pa) return resolve({ account_type: "PARENT", email: (pa.email || "").toLowerCase(), phone: pa.phone || normPhone, chatId: pa.bot_chat_id || "", lin: null, name: pa.parent_name || "Parent / Guardian" });
                        checkParentStudents();
                    });
                }
                return resolve(null);
            }
            // STAFF or AUTO (check users by email/username/phone, then parents, then students)
            db.get(`SELECT id, first_name, last_name, email, phone, bot_chat_id FROM users WHERE LOWER(email) = LOWER(?) OR LOWER(username) = LOWER(?) LIMIT 1`, [lookupVal, lookupVal], (e, u) => {
                if (u) return resolve({ account_type: "STAFF", email: (u.email || "").toLowerCase(), phone: normalizePhoneDigits(u.phone || ""), chatId: u.bot_chat_id || "", lin: null, name: `${u.first_name} ${u.last_name}` });
                db.all(`SELECT id, first_name, last_name, email, phone, bot_chat_id FROM users WHERE phone IS NOT NULL`, [], (eU2, uRows) => {
                    const uPhoneHit = normPhone ? (uRows || []).find(r => normalizePhoneDigits(r.phone) === normPhone) : null;
                    if (uPhoneHit) return resolve({ account_type: "STAFF", email: (uPhoneHit.email || "").toLowerCase(), phone: normPhone, chatId: uPhoneHit.bot_chat_id || "", lin: null, name: `${uPhoneHit.first_name} ${uPhoneHit.last_name}` });
                    db.get(`SELECT * FROM parent_accounts WHERE LOWER(email) = LOWER(?) OR phone = ? LIMIT 1`, [emailRaw || "__none__", normPhone || "__none__"], (e2, pa) => {
                        if (pa) return resolve({ account_type: "PARENT", email: (pa.email || emailRaw).toLowerCase(), phone: pa.phone || normPhone, chatId: pa.bot_chat_id || "", lin: null, name: pa.parent_name || "Parent / Guardian" });
                        db.all(`SELECT first_name, last_name, email, parent_name, parent_email, parent_phone, parent_bot_chat_id, lin, student_id FROM students WHERE status != 'REJECTED'`, [], (e3, sRows) => {
                            const pHit = (sRows || []).find(r => (emailRaw && r.parent_email?.toLowerCase() === emailRaw) || (normPhone && normalizePhoneDigits(r.parent_phone) === normPhone));
                            if (pHit) return resolve({ account_type: "PARENT", email: (pHit.parent_email || emailRaw).toLowerCase(), phone: normalizePhoneDigits(pHit.parent_phone) || normPhone, chatId: pHit.parent_bot_chat_id || "", lin: null, name: pHit.parent_name || "Parent / Guardian" });
                            const sHit = (sRows || []).find(r => (r.lin && r.lin.toUpperCase() === lookupVal.toUpperCase()) || (r.student_id && r.student_id.toUpperCase() === lookupVal.toUpperCase()) || (emailRaw && r.email?.toLowerCase() === emailRaw));
                            if (sHit) return resolve({ account_type: "STUDENT", email: (sHit.email || sHit.parent_email || "").toLowerCase(), phone: normalizePhoneDigits(sHit.parent_phone || ""), chatId: sHit.parent_bot_chat_id || "", lin: sHit.lin || sHit.student_id, name: `${sHit.first_name} ${sHit.last_name}` });
                            resolve(null);
                        });
                    });
                });
            });
        });

        const target = await findTarget();
        if (!target) {
            return res.status(404).json({ error: "No matching Staff, Parent, or Student account found in this school." });
        }

        const token = crypto.randomBytes(24).toString("hex");
        const code = String(Math.floor(100000 + Math.random() * 900000));
        const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
        const tenant = req.tenantPrefix || process.env.SCHOOL_PREFIX || "SCHA";
        const resetLink = `${buildPublicBase(req)}/login.html?reset_token=${token}&tenant=${encodeURIComponent(tenant)}`;

        if (delivery === "EMAIL" && (!target.email || !target.email.includes("@"))) {
            return res.status(400).json({ error: "No email address saved on this account. Switch Reset Delivery to 'OTP Bot' or ask School Admin to change your password." });
        }

        db.run(
            `INSERT INTO password_reset_tokens (account_type, email, phone, lin, token, code, delivery_channel, expires_at, used) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
            [target.account_type, target.email || null, target.phone || null, target.lin || null, token, code, delivery, expiresAt],
            function(err) {
                if (err) return res.status(500).json({ error: err.message });
                getSchoolProfile(async (school) => {
                    const sName = school.school_name || "School Management System";
                    if (delivery === "BOT") {
                        const recipientLabel = target.phone || target.email || target.lin || target.name;
                        const msg = `${sName} Password Reset OTP: ${code}\nAccount: ${target.name} (${recipientLabel})\nExpires in 30 mins.`;
                        const botRes = await dispatchSchoolBot({
                            recipient: recipientLabel,
                            chatId: target.chatId || "",
                            code,
                            message: msg,
                            category: "PASSWORD_RESET_OTP",
                            recipientName: target.name,
                            schoolName: sName
                        });
                        if (!botRes.ok) {
                            return res.status(502).json({ error: `OTP Bot delivery failed: ${botRes.error || botRes.status}` });
                        }
                        return res.json({
                            success: true,
                            delivery: "BOT",
                            account_type: target.account_type,
                            email: target.email || "",
                            phone: target.phone || "",
                            lin: target.lin || "",
                            provider: botRes.provider,
                            status: botRes.status,
                            bot_connect_url: botRes.connectUrl || "",
                            message: botRes.deliveredLive
                                ? `Reset OTP sent via ${botRes.provider} Bot for ${recipientLabel}.`
                                : `Bot Reset OTP generated (${botRes.status}) — view in School Bot Log or connect Telegram Bot.`,
                            ...(botRes.deliveredLive ? {} : { dev_code: code })
                        });
                    }

                    getResendConfig(async (resendCfg) => {
                        const mail = await sendPasswordResetEmail({
                            to: target.email,
                            recipientName: target.name,
                            schoolName: sName,
                            resetLink,
                            resetCode: code,
                            cfg: resendCfg
                        });
                        if (!mail.ok) {
                            return res.status(502).json({ error: `Resend email failed: ${mail.error || mail.status}. You can switch to 'OTP Bot' instead.` });
                        }
                        res.json({
                            success: true,
                            delivery: "EMAIL",
                            account_type: target.account_type,
                            email: target.email,
                            phone: target.phone || "",
                            provider: mail.provider,
                            status: mail.status,
                            message: mail.configured
                                ? `Reset email sent via Resend to ${target.email}.`
                                : `Resend reset code ready for ${target.email}.`,
                            ...(mail.configured ? {} : { dev_code: code, dev_reset_url: resetLink })
                        });
                    });
                });
            }
        );
    });

    app.post("/api/auth/reset-password", async (req, res) => {
        const { token, code, email, phone, lin, new_password } = req.body;
        if (!new_password || String(new_password).length < 4) {
            return res.status(400).json({ error: "New password must be at least 4 characters." });
        }
        const identEmail = String(email || "").trim();
        const identPhone = normalizePhoneDigits(phone || (!identEmail.includes("@") ? identEmail : ""));
        const identLin = String(lin || (!identEmail.includes("@") ? identEmail : "")).trim();

        if (!token && (!code || (!identEmail && !identPhone && !identLin))) {
            return res.status(400).json({ error: "Provide reset link token OR your Email/Phone/LIN + 6-digit code." });
        }

        const sql = token
            ? `SELECT * FROM password_reset_tokens WHERE token = ? AND used = 0 ORDER BY id DESC LIMIT 1`
            : `SELECT * FROM password_reset_tokens
               WHERE code = ? AND used = 0
                 AND (LOWER(COALESCE(email,'')) = LOWER(?) OR COALESCE(phone,'') = ? OR UPPER(COALESCE(lin,'')) = UPPER(?))
               ORDER BY id DESC LIMIT 1`;
        const params = token ? [String(token).trim()] : [String(code).trim(), identEmail || "__none__", identPhone || "__none__", identLin || "__none__"];

        db.get(sql, params, async (err, row) => {
            if (err) return res.status(500).json({ error: err.message });
            if (!row) return res.status(401).json({ error: "Invalid or already used password reset code/token." });
            if (new Date(row.expires_at) < new Date()) return res.status(401).json({ error: "Reset code/token expired. Request a new one." });

            const hash = await bcrypt.hash(String(new_password), 10);
            db.run(`UPDATE password_reset_tokens SET used = 1 WHERE id = ?`, [row.id], () => {});

            if (row.account_type === "STUDENT") {
                db.run(
                    `UPDATE students SET password_hash = ? WHERE UPPER(lin) = UPPER(?) OR LOWER(email) = LOWER(?)`,
                    [hash, row.lin || "", row.email || ""],
                    (e2) => {
                        if (e2) return res.status(500).json({ error: e2.message });
                        res.json({ success: true, account_type: "STUDENT", message: "Student password updated! Sign in with your LIN & new password." });
                    }
                );
            } else if (row.account_type === "PARENT") {
                const lookupWhere = row.email ? `LOWER(email) = LOWER(?)` : `phone = ?`;
                const lookupVal = row.email || row.phone;
                db.get(`SELECT id FROM parent_accounts WHERE ${lookupWhere} LIMIT 1`, [lookupVal], (eChk, pa) => {
                    if (pa) {
                        db.run(`UPDATE parent_accounts SET password_hash = ?, email = COALESCE(email, ?), phone = COALESCE(phone, ?), updated_at = ${dbNowExpr} WHERE id = ?`, [hash, row.email || null, row.phone || null, pa.id], (e2) => {
                            if (e2) return res.status(500).json({ error: e2.message });
                            res.json({ success: true, account_type: "PARENT", message: "Parent password updated! Sign in with your Number or Email & new password." });
                        });
                    } else {
                        db.run(`INSERT INTO parent_accounts (email, phone, password_hash, parent_name, updated_at) VALUES (?, ?, ?, 'Parent', ${dbNowExpr})`, [row.email ? row.email.toLowerCase() : null, row.phone || null, hash], (e2) => {
                            if (e2) return res.status(500).json({ error: e2.message });
                            res.json({ success: true, account_type: "PARENT", message: "Parent password saved! Sign in with your Number or Email & password." });
                        });
                    }
                });
            } else {
                const staffWhere = row.email ? `LOWER(email) = LOWER(?)` : `phone LIKE ?`;
                const staffParam = row.email ? row.email : `%${row.phone}`;
                db.run(`UPDATE users SET password = ? WHERE ${staffWhere}`, [hash, staffParam], (e2) => {
                    if (e2) return res.status(500).json({ error: e2.message });
                    res.json({ success: true, account_type: "STAFF", message: "Staff password updated! Sign in with your Email & new password." });
                });
            }
        });
    });

    // =====================================================
    // SCHOOL ADMIN DIRECT PASSWORD CHANGE (NO OLD PASSWORD NEEDED)
    // =====================================================
    app.post("/api/school/admin/change-password", auth, async (req, res) => {
        const allowed = ["Admin", "Headteacher", "DOS", "System Technician", "Tech", "CEO"];
        if (!allowed.includes(req.user.role)) {
            return res.status(403).json({ error: "Only School Admin, DOS, Headteacher, or System Tech can change passwords directly." });
        }
        const { target_type, target_id, email, new_password } = req.body;
        if (!new_password || String(new_password).length < 4) {
            return res.status(400).json({ error: "New password must be at least 4 characters." });
        }
        const hash = await bcrypt.hash(String(new_password), 10);
        const kind = String(target_type || "user").toLowerCase();

        if (kind === "student") {
            const stuIdentifier = String(req.body.lin || req.body.student_id || email || "").trim();
            if (!target_id && !stuIdentifier) return res.status(400).json({ error: "Student target_id or LIN required." });
            const sql = target_id
                ? `UPDATE students SET password_hash = ? WHERE id = ?`
                : `UPDATE students SET password_hash = ? WHERE LOWER(lin) = LOWER(?) OR LOWER(student_id) = LOWER(?)`;
            const params = target_id ? [hash, target_id] : [hash, stuIdentifier, stuIdentifier];
            return db.run(sql, params, function(err) {
                if (err) return res.status(500).json({ error: err.message });
                if (this.changes === 0) return res.status(404).json({ error: "Student not found." });
                res.json({ success: true, message: "Student LIN portal password updated directly by Admin." });
            });
        }

        if (kind === "parent") {
            const pEmail = String(email || "").trim().toLowerCase();
            if (!pEmail && !target_id) return res.status(400).json({ error: "Parent email (or student id) required." });
            const applyParent = (resolvedEmail, resolvedPhone, resolvedName) => {
                if (!resolvedEmail && !resolvedPhone) return res.status(400).json({ error: "Parent email is required to update parent login." });
                const whereSql = resolvedEmail ? `LOWER(email) = LOWER(?)` : `phone = ?`;
                const whereParam = resolvedEmail || resolvedPhone;
                db.get(`SELECT id FROM parent_accounts WHERE ${whereSql} LIMIT 1`, [whereParam], (eChk, pa) => {
                    if (pa) {
                        db.run(
                            `UPDATE parent_accounts SET password_hash = ?, email = COALESCE(email, ?), phone = COALESCE(phone, ?), updated_at = ${dbNowExpr} WHERE id = ?`,
                            [hash, resolvedEmail || null, resolvedPhone || null, pa.id],
                            (e2) => {
                                if (e2) return res.status(500).json({ error: e2.message });
                                res.json({ success: true, message: `Parent password updated directly for ${resolvedEmail || resolvedPhone}.` });
                            }
                        );
                    } else {
                        db.run(
                            `INSERT INTO parent_accounts (email, phone, password_hash, parent_name, updated_at) VALUES (?, ?, ?, ?, ${dbNowExpr})`,
                            [resolvedEmail || null, resolvedPhone || null, hash, resolvedName || "Parent / Guardian"],
                            (e2) => {
                                if (e2) return res.status(500).json({ error: e2.message });
                                res.json({ success: true, message: `Parent account password set directly for ${resolvedEmail || resolvedPhone}.` });
                            }
                        );
                    }
                });
            };
            if (target_id) {
                return db.get(`SELECT parent_name, parent_phone, parent_email FROM students WHERE id = ?`, [target_id], (eSt, st) => {
                    if (!st) return applyParent(pEmail, "", "Parent / Guardian");
                    applyParent(pEmail || (st.parent_email || "").toLowerCase(), normalizePhoneDigits(st.parent_phone || ""), st.parent_name);
                });
            }
            return applyParent(pEmail, "", "Parent / Guardian");
        }

        // Default: Staff / Teacher / DOS / Finance / Security user in `users`
        if (!target_id && !email) return res.status(400).json({ error: "User target_id or email required." });
        const sql = target_id
            ? `UPDATE users SET password = ? WHERE id = ?`
            : `UPDATE users SET password = ? WHERE LOWER(email) = LOWER(?) OR LOWER(username) = LOWER(?)`;
        const params = target_id ? [hash, target_id] : [hash, String(email).trim(), String(email).trim()];
        db.run(sql, params, function(err) {
            if (err) return res.status(500).json({ error: err.message });
            if (this.changes === 0) return res.status(404).json({ error: "Staff user not found." });
            res.json({ success: true, message: "Staff password changed directly by School Admin." });
        });
    });

    // =====================================================
    // STUDENT PORTAL (LIN + PASSWORD -> LIBRARY, TESTS & HOLIDAY WORK)
    // =====================================================
    app.post("/api/student/login", (req, res) => {
        const linRaw = String((req.body && (req.body.lin || req.body.student_id)) || "").trim();
        const password = String((req.body && req.body.password) || "");
        if (!linRaw || !password) {
            return res.status(400).json({ error: "Learner Identification Number (LIN) and password are required." });
        }

        db.get(
            `SELECT s.*, c.name as class_name FROM students s LEFT JOIN classes c ON s.class_id = c.id
             WHERE UPPER(COALESCE(s.lin, '')) = UPPER(?) OR UPPER(s.student_id) = UPPER(?) LIMIT 1`,
            [linRaw, linRaw],
            async (err, st) => {
                if (err) return res.status(500).json({ error: err.message });
                if (!st) return res.status(401).json({ error: "Student LIN not found in this school." });
                if (st.status === "REJECTED") return res.status(403).json({ error: "Student account is inactive." });
                if (!st.password_hash) {
                    return res.status(401).json({ error: "Student password not set yet. Ask School Admin to set your LIN password or use Reset via Resend." });
                }
                const ok = await bcrypt.compare(password, st.password_hash);
                if (!ok) return res.status(401).json({ error: "Incorrect LIN or password." });

                const prefix = (req.tenantPrefix && req.tenantPrefix !== "public")
                    ? req.tenantPrefix.toLowerCase()
                    : (db.createCompanySchema ? (process.env.SCHOOL_PREFIX || "TSCH").toLowerCase() : "public");
                const fullName = `${st.first_name} ${st.last_name}`.trim();
                const className = st.class_name || st.grade || "";
                const effLin = st.lin || st.student_id;
                const permissions = { can_see_student: 1, can_see_library: 1 };
                const token = jwt.sign(
                    {
                        id: st.id,
                        role: "Student",
                        name: fullName,
                        lin: effLin,
                        student_id: st.student_id,
                        email: st.email || st.parent_email || "",
                        class_id: st.class_id || null,
                        class_name: className,
                        permissions,
                        prefix
                    },
                    JWT_SECRET,
                    { expiresIn: "8h" }
                );
                res.json({
                    success: true,
                    token,
                    role: "Student",
                    name: fullName,
                    lin: effLin,
                    student_id: st.student_id,
                    email: st.email || st.parent_email || "",
                    class_id: st.class_id || null,
                    class_name: className,
                    user_id: st.id,
                    permissions,
                    prefix
                });
            }
        );
    });

    app.get("/api/school/tests", auth, (req, res) => {
        const { class_name, category } = req.query;
        db.all(`SELECT * FROM school_tests ORDER BY id DESC LIMIT 100`, [], (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            let list = rows || [];
            if (category && category !== "ALL") {
                list = list.filter(t => (t.category || "").toUpperCase() === category.toUpperCase());
            }
            if (class_name && class_name !== "ALL") {
                list = list.filter(t => !t.class_name || t.class_name === "ALL" || t.class_name.toLowerCase() === class_name.toLowerCase());
            }
            res.json(list);
        });
    });

    app.post("/api/school/tests", auth, async (req, res) => {
        const allowed = ["DOS", "Admin", "Teacher", "Headteacher", "CEO", "System Technician", "Tech"];
        if (!allowed.includes(req.user.role)) return res.status(403).json({ error: "Forbidden" });
        const { title, subject, class_id, class_name, category, instructions, questions, file_name, file_mime, file_data, external_url, due_date, duration_minutes } = req.body;
        if (!title) return res.status(400).json({ error: "Test / Holiday Work title is required." });

        let resolvedClassName = class_name || "ALL";
        if (class_id && !class_name) {
            const cls = await new Promise(resolve => db.get(`SELECT name FROM classes WHERE id = ?`, [class_id], (e, r) => resolve(r)));
            if (cls && cls.name) resolvedClassName = cls.name;
        }
        const questionsJson = Array.isArray(questions) ? JSON.stringify(questions) : (typeof questions === "string" ? questions : "[]");

        let nextTestUrl = external_url || null;
        let nextTestData = file_data || null;
        if (file_data && !nextTestUrl) {
            try {
                const stored = await persistDataUrlToStorage({
                    dataUrl: file_data,
                    folder: "tests",
                    fileName: file_name || `${title}.pdf`,
                    mimeType: file_mime,
                    req
                });
                if (stored && stored.url) {
                    nextTestUrl = stored.url;
                    nextTestData = null;
                }
            } catch (e) {}
        }

        db.run(
            `INSERT INTO school_tests (title, subject, class_id, class_name, category, instructions, questions_json, file_name, file_mime, file_data, external_url, due_date, duration_minutes, created_by)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                title.trim(),
                subject || "General",
                class_id || null,
                resolvedClassName,
                String(category || "TEST").toUpperCase(),
                instructions || "",
                questionsJson,
                file_name || null,
                file_mime || null,
                nextTestData,
                nextTestUrl,
                due_date || null,
                parseInt(duration_minutes, 10) || 45,
                req.user.name || req.user.role
            ],
            function(err) {
                if (err) return res.status(500).json({ error: err.message });
                res.json({ success: true, id: this.lastID });
            }
        );
    });

    app.delete("/api/school/tests/:id", auth, (req, res) => {
        const allowed = ["DOS", "Admin", "Teacher", "Headteacher", "CEO", "System Technician", "Tech"];
        if (!allowed.includes(req.user.role)) return res.status(403).json({ error: "Forbidden" });
        db.run(`DELETE FROM school_tests WHERE id = ?`, [req.params.id], function(err) {
            if (err) return res.status(500).json({ error: err.message });
            res.json({ success: true });
        });
    });

    app.get("/api/student/dashboard", auth, (req, res) => {
        const targetId = req.user.role === "Student" ? req.user.id : (req.query.student_id || 0);
        getSchoolProfile((school) => {
            db.get(`SELECT s.*, c.name as class_name FROM students s LEFT JOIN classes c ON s.class_id = c.id WHERE s.id = ?`, [targetId], (err, st) => {
                if (err || !st) return res.status(404).json({ error: "Student profile not found." });
                const className = st.class_name || st.grade || "ALL";

                db.all(
                    `SELECT id, title, category, subject, class_name, description, file_name, file_mime, external_url, uploaded_by, downloads, created_at,
                            (CASE WHEN (file_data IS NOT NULL AND file_data != '') OR (external_url IS NOT NULL AND external_url != '') THEN 1 ELSE 0 END) as has_file
                     FROM library_resources ORDER BY id DESC LIMIT 100`,
                    [],
                    (e1, libRows) => {
                        const library = (libRows || []).filter(r => !r.class_name || r.class_name === "ALL" || r.class_name.toLowerCase() === className.toLowerCase());
                        db.all(`SELECT * FROM school_tests ORDER BY id DESC LIMIT 100`, [], (e2, testRows) => {
                            const tests = (testRows || []).filter(t => !t.class_name || t.class_name === "ALL" || t.class_name.toLowerCase() === className.toLowerCase());
                            db.all(`SELECT * FROM test_submissions WHERE student_id = ? ORDER BY submitted_at DESC`, [st.id], (e3, subs) => {
                                db.all(`SELECT ln.*, sub.name as subject_name, u.first_name as teacher_first, u.last_name as teacher_last FROM lesson_notes ln LEFT JOIN subjects sub ON ln.subject_id = sub.id LEFT JOIN users u ON ln.teacher_id = u.id WHERE ln.class_id = ? OR ln.class_id IS NULL ORDER BY ln.id DESC LIMIT 40`, [st.class_id || 0], (e4, notes) => {
                                    db.all(`SELECT m.*, sub.name as subject_name FROM marks m LEFT JOIN subjects sub ON m.subject_id = sub.id WHERE m.student_id = ? ORDER BY m.created_at DESC LIMIT 30`, [st.id], (e5, marks) => {
                                        db.all(`SELECT ca.*, sub.name as subject_name FROM class_attendance ca LEFT JOIN subjects sub ON ca.subject_id = sub.id WHERE ca.student_id = ? ORDER BY ca.date DESC LIMIT 25`, [st.id], (e6, att) => {
                                            const { password_hash: _omitStPwd, ...safeStudent } = st;
                                            res.json({
                                                school,
                                                student: { ...safeStudent, class_name: className, lin: st.lin || st.student_id },
                                                library,
                                                tests,
                                                submissions: subs || [],
                                                notes: notes || [],
                                                marks: marks || [],
                                                attendance: att || []
                                            });
                                        });
                                    });
                                });
                            });
                        });
                    }
                );
            });
        });
    });

    app.post("/api/student/tests/:id/submit", auth, (req, res) => {
        const testId = req.params.id;
        const studentId = req.user.role === "Student" ? req.user.id : req.body.student_id;
        if (!studentId) return res.status(400).json({ error: "Student identity required." });
        const { answers, written_response } = req.body;

        db.get(`SELECT * FROM school_tests WHERE id = ?`, [testId], (err, test) => {
            if (err || !test) return res.status(404).json({ error: "Test / Assignment not found." });
            let questions = [];
            try { questions = JSON.parse(test.questions_json || "[]"); } catch (e) {}

            let score = null;
            let maxScore = null;
            if (Array.isArray(questions) && questions.length > 0 && Array.isArray(answers)) {
                maxScore = questions.length;
                score = 0;
                questions.forEach((q, idx) => {
                    if (q.correct_index !== undefined && String(answers[idx]) === String(q.correct_index)) {
                        score += 1;
                    }
                });
            }

            const payload = JSON.stringify({ answers: answers || [], written_response: written_response || "" });
            db.run(
                `INSERT INTO test_submissions (test_id, student_id, answers_json, score, max_score, status) VALUES (?, ?, ?, ?, ?, 'SUBMITTED')`,
                [testId, studentId, payload, score, maxScore],
                function(err2) {
                    if (err2) return res.status(500).json({ error: err2.message });
                    res.json({ success: true, id: this.lastID, score, max_score: maxScore, status: "SUBMITTED" });
                }
            );
        });
    });

    // =========================================================================
    // MULTI-SCHOOL PORTALS, DEFAULT PIN (000000) & STUDENT LOGIN RECEIPTS
    // =========================================================================
    const DEFAULT_PIN = "000000";
    const isDosOrAdminRole = (user) => user && ["DOS", "Admin", "Headteacher", "CEO", "Tech", "System Technician"].includes(user.role);

    function getJsonSetting(key, fallback, cb) {
        getAppSetting(key, (raw) => {
            if (!raw) return cb(fallback);
            try { cb(JSON.parse(raw)); } catch (e) { cb(fallback); }
        });
    }

    function setJsonSetting(key, value) {
        return new Promise((resolve, reject) => {
            db.run(
                `INSERT INTO app_settings (setting_key, setting_value) VALUES (?, ?)
                 ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value`,
                [key, JSON.stringify(value)],
                (err) => err ? reject(err) : resolve()
            );
        });
    }

    function setMustChangePin(identifier, flag) {
        return new Promise((resolve) => {
            const key = String(identifier || "").trim().toLowerCase();
            if (!key) return resolve();
            getJsonSetting("must_change_pin_registry", {}, async (reg) => {
                const next = reg && typeof reg === "object" ? { ...reg } : {};
                if (flag) next[key] = true;
                else delete next[key];
                try { await setJsonSetting("must_change_pin_registry", next); } catch (e) {}
                resolve();
            });
        });
    }

    // =========================================================================
    // ACADEMIC CALENDAR (EXAMS, MARKING, NO-LESSONS) & RESULTS SUBMISSION MODE
    // =========================================================================
    app.get("/api/school/calendar", auth, (req, res) => {
        getJsonSetting("school_academic_calendar", null, (cal) => {
            const c = cal || {};
            const today = new Date().toISOString().slice(0, 10);
            const inExams = Boolean(c.exam_start && c.exam_end && today >= c.exam_start && today <= c.exam_end);
            const inMarking = Boolean(c.marking_start && c.marking_end && today >= c.marking_start && today <= c.marking_end);
            const deadlinePassed = Boolean(c.results_deadline && new Date() > new Date(c.results_deadline));
            const resultsOpen = Boolean(c.results_open !== false) && !deadlinePassed;
            res.json({
                calendar: c,
                today,
                is_exam_period: inExams,
                is_marking_period: inMarking,
                no_lessons_today: inExams || inMarking,
                results_open: resultsOpen,
                results_mode: c.results_mode || "END_OF_TERM",
                deadline_passed: deadlinePassed
            });
        });
    });

    app.post("/api/school/calendar", auth, async (req, res) => {
        if (!isDosOrAdminRole(req.user)) {
            return res.status(403).json({ error: "Only DOS / Admin can update the academic calendar and results window." });
        }
        const results_mode = ["BEGINNING", "MIDTERM", "END_OF_TERM"].includes(String(req.body.results_mode || "").toUpperCase())
            ? String(req.body.results_mode).toUpperCase()
            : "END_OF_TERM";
        const cal = {
            exam_start: String(req.body.exam_start || "").trim(),
            exam_end: String(req.body.exam_end || "").trim(),
            marking_start: String(req.body.marking_start || "").trim(),
            marking_end: String(req.body.marking_end || "").trim(),
            results_open: req.body.results_open !== undefined ? Boolean(req.body.results_open) : true,
            results_deadline: String(req.body.results_deadline || "").trim(),
            results_mode,
            updated_by: req.user.name || req.user.email || req.user.role,
            updated_at: new Date().toISOString()
        };
        try {
            await setJsonSetting("school_academic_calendar", cal);
            res.json({ success: true, calendar: cal, message: "Academic calendar & results submission window saved." });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // =========================================================================
    // EXAM PERIOD WINDOW & TIMETABLE SLOT START-TIME VALIDATION (±20 MIN RULE)
    // =========================================================================
    app.get("/api/school/exam-window", auth, (req, res) => {
        getJsonSetting("exam_period_window", null, (win) => {
            const today = new Date().toISOString().slice(0, 10);
            const active = Boolean(win && win.start_date && win.end_date && today >= win.start_date && today <= win.end_date);
            res.json({ window: win || null, is_exam_period: active, today });
        });
    });

    app.post("/api/school/exam-window", auth, async (req, res) => {
        if (!isDosOrAdminRole(req.user)) {
            return res.status(403).json({ error: "Only DOS / Admin can set the exam period window." });
        }
        const start_date = String(req.body.start_date || "").trim();
        const end_date = String(req.body.end_date || "").trim();
        const label = String(req.body.label || "End-of-Term Examinations").trim();
        if (!start_date || !end_date) {
            return res.status(400).json({ error: "start_date and end_date are required." });
        }
        const win = { start_date, end_date, label, updated_by: req.user.name || req.user.email || req.user.role, updated_at: new Date().toISOString() };
        try {
            await setJsonSetting("exam_period_window", win);
            res.json({ success: true, window: win, message: "Exam period saved. Classes during this window will not be marked as skipped." });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Check if a teacher can start a timetable slot right now (20 min before start up to 20 min after end)
    app.post("/api/school/timetable/can-start", auth, (req, res) => {
        const slotType = String(req.body.slot_type || "CLASS").toUpperCase();
        if (slotType === "BREAK" || slotType === "LUNCH") {
            return res.json({ allowed: false, reason: `This slot is ${slotType}, not a teaching class.` });
        }
        const startTime = String(req.body.start_time || "").trim();
        const endTime = String(req.body.end_time || "").trim();
        if (!startTime || !endTime) {
            return res.json({ allowed: true, reason: "No time bounds set for this slot." });
        }
        const now = new Date();
        const nowMins = now.getHours() * 60 + now.getMinutes();
        const startMins = parseMinutes(startTime);
        const endMins = parseMinutes(endTime);
        const earliest = startMins - 20;
        const latest = endMins + 20;

        if (nowMins < earliest) {
            return res.json({
                allowed: false,
                status: "TOO_EARLY",
                reason: `Too early to start. You can start this class 20 minutes before ${startTime}.`
            });
        }
        if (nowMins > latest) {
            return res.json({
                allowed: false,
                status: "ENDED",
                reason: `This class ended at ${endTime}. Starting is blocked more than 20 minutes after it ends.`
            });
        }
        return res.json({
            allowed: true,
            status: nowMins <= endMins ? "ACTIVE" : "GRACE_AFTER_END",
            reason: "Class start allowed."
        });
    });

    // DOS deletes a teacher/staff login from System Teachers & Staff
    app.delete("/api/school/teachers/:id", auth, (req, res) => {
        if (!isDosOrAdminRole(req.user)) {
            return res.status(403).json({ error: "Only DOS / Admin can delete teacher accounts." });
        }
        const id = Number(req.params.id);
        if (!id) return res.status(400).json({ error: "Valid teacher ID required." });
        db.run(`DELETE FROM users WHERE id = ? AND LOWER(role) NOT IN ('tech', 'system technician')`, [id], function(err) {
            if (err) return res.status(500).json({ error: err.message });
            if (this.changes === 0) return res.status(404).json({ error: "Teacher account not found or protected." });
            res.json({ success: true, deleted_id: id, message: "Teacher login deleted." });
        });
    });

    // Get the subjects taught by a specific teacher (for filtering Assign Teacher Timetable Slot)
    app.get("/api/school/teachers/:id/subjects", auth, (req, res) => {
        const teacherId = String(req.params.id);
        getJsonSetting("teacher_subjects_registry", {}, (reg) => {
            const subjects = (reg && Array.isArray(reg[teacherId])) ? reg[teacherId] : [];
            res.json({ teacher_id: Number(teacherId), subjects });
        });
    });

    // Save up to 5 subjects a teacher teaches + optional HOD appointment for one of them
    app.post("/api/school/teachers/:id/subjects", auth, (req, res) => {
        if (!isDosOrAdminRole(req.user)) {
            return res.status(403).json({ error: "Only DOS / Admin can assign teacher subjects." });
        }
        const teacherId = Number(req.params.id);
        const rawSubjects = Array.isArray(req.body.subjects) ? req.body.subjects : String(req.body.subjects || "").split(",");
        const subjects = rawSubjects.map(s => String(s || "").trim()).filter(Boolean).slice(0, 5);
        const makeHod = Boolean(req.body.is_hod);
        const hodSubject = String(req.body.hod_subject || subjects[0] || "").trim();
        const teacherName = String(req.body.teacher_name || `Teacher #${teacherId}`).trim();

        getJsonSetting("teacher_subjects_registry", {}, async (reg) => {
            const next = reg && typeof reg === "object" ? { ...reg } : {};
            next[String(teacherId)] = subjects;
            try {
                await setJsonSetting("teacher_subjects_registry", next);
                if (makeHod && hodSubject) {
                    const existingHods = await new Promise(r => getJsonSetting("subject_hod_appointments", [], r));
                    const filtered = (Array.isArray(existingHods) ? existingHods : [])
                        .filter(h => String(h.subject_name || "").toLowerCase() !== hodSubject.toLowerCase());
                    filtered.push({
                        id: Date.now(),
                        teacher_id: teacherId,
                        teacher_name: teacherName,
                        subject_name: hodSubject,
                        appointed_by: req.user.name || req.user.email || req.user.role,
                        appointed_at: new Date().toISOString()
                    });
                    await setJsonSetting("subject_hod_appointments", filtered);
                }
                res.json({ success: true, teacher_id: teacherId, subjects, is_hod: makeHod, hod_subject: makeHod ? hodSubject : null });
            } catch (err) {
                res.status(500).json({ error: err.message });
            }
        });
    });

    // =========================================================================
    // HEAD OF DEPARTMENT (HOD) & 3-STAGE RESULTS APPROVAL (TEACHER -> HOD -> DOS)
    // =========================================================================
    app.get("/api/school/hod/list", auth, (req, res) => {
        getJsonSetting("subject_hod_appointments", [], (list) => {
            res.json({ hods: Array.isArray(list) ? list : [] });
        });
    });

    app.post("/api/school/hod/appoint", auth, (req, res) => {
        if (!isDosOrAdminRole(req.user)) {
            return res.status(403).json({ error: "Only DOS / Admin can appoint a Head of Department." });
        }
        const teacher_id = Number(req.body.teacher_id || 0);
        const teacher_name = String(req.body.teacher_name || "").trim();
        const subject_name = String(req.body.subject_name || "").trim();
        if (!teacher_id || !subject_name) {
            return res.status(400).json({ error: "teacher_id and subject_name are required." });
        }
        getJsonSetting("subject_hod_appointments", [], async (existing) => {
            const list = (Array.isArray(existing) ? existing : [])
                .filter(h => String(h.subject_name || "").toLowerCase() !== subject_name.toLowerCase());
            const entry = {
                id: Date.now(),
                teacher_id,
                teacher_name: teacher_name || `Teacher #${teacher_id}`,
                subject_name,
                appointed_by: req.user.name || req.user.email || req.user.role,
                appointed_at: new Date().toISOString()
            };
            list.push(entry);
            try {
                await setJsonSetting("subject_hod_appointments", list);
                res.json({ success: true, hod: entry, message: `${entry.teacher_name} appointed as HOD for ${subject_name}.` });
            } catch (err) {
                res.status(500).json({ error: err.message });
            }
        });
    });

    // Teacher submits results for the exact class & subject they teach (status: PENDING_HOD)
    app.post("/api/school/results/submit", auth, (req, res) => {
        const student_id = Number(req.body.student_id || 0);
        const student_name = String(req.body.student_name || "").trim();
        const class_name = String(req.body.class_name || "").trim();
        const subject_name = String(req.body.subject_name || "").trim();
        const score = Number(req.body.score);
        const term = String(req.body.term || "Term 1").trim();
        const year = String(req.body.year || new Date().getFullYear()).trim();
        const comment = String(req.body.comment || "").trim();
        if (!student_id || !class_name || !subject_name || Number.isNaN(score)) {
            return res.status(400).json({ error: "student_id, class_name, subject_name, and numeric score are required." });
        }
        getJsonSetting("results_approval_queue", [], async (queue) => {
            const list = Array.isArray(queue) ? queue : [];
            const item = {
                id: Date.now(),
                student_id,
                student_name,
                class_name,
                subject_name,
                score,
                term,
                year,
                comment,
                teacher_id: req.user.id,
                teacher_name: req.user.name || req.user.email || "Teacher",
                status: "PENDING_HOD",
                hod_note: "",
                dos_note: "",
                submitted_at: new Date().toISOString()
            };
            list.unshift(item);
            try {
                await setJsonSetting("results_approval_queue", list.slice(0, 2000));
                res.json({ success: true, item, message: "Result submitted to Head of Department for review." });
            } catch (err) {
                res.status(500).json({ error: err.message });
            }
        });
    });

    // HOD views overview (teachers & resources + pending results) for their appointed subject
    app.get("/api/school/hod/overview", auth, (req, res) => {
        const subjectFilter = String(req.query.subject_name || "").trim().toLowerCase();
        getJsonSetting("subject_hod_appointments", [], (hods) => {
            const myHod = (Array.isArray(hods) ? hods : []).filter(h =>
                Number(h.teacher_id) === Number(req.user.id) || isDosOrAdminRole(req.user)
            );
            const activeSubjects = subjectFilter
                ? [subjectFilter]
                : myHod.map(h => String(h.subject_name || "").toLowerCase());

            getJsonSetting("results_approval_queue", [], (queue) => {
                const results = (Array.isArray(queue) ? queue : []).filter(r =>
                    !activeSubjects.length || activeSubjects.includes(String(r.subject_name || "").toLowerCase())
                );
                db.all(`SELECT id, TRIM(COALESCE(first_name,'') || ' ' || COALESCE(last_name,'')) AS name, email, role FROM users WHERE LOWER(role) = 'teacher' ORDER BY first_name ASC`, [], (e1, teachers) => {
                    db.all(`SELECT id, title, subject, class_name, category FROM library_resources ORDER BY id DESC LIMIT 100`, [], (e2, resources) => {
                        const filteredResources = (e2 ? [] : (resources || [])).filter(resItem =>
                            !activeSubjects.length || activeSubjects.includes(String(resItem.subject || "").toLowerCase())
                        );
                        res.json({
                            appointed_subjects: activeSubjects,
                            teachers: e1 ? [] : (teachers || []),
                            resources: filteredResources,
                            results
                        });
                    });
                });
            });
        });
    });

    // HOD reviews submitted result (APPROVE -> PENDING_DOS, RETURN -> RETURNED)
    app.post("/api/school/hod/results/:id/review", auth, (req, res) => {
        const id = Number(req.params.id);
        const action = String(req.body.action || "APPROVE").toUpperCase();
        const hod_note = String(req.body.note || "").trim();
        getJsonSetting("results_approval_queue", [], async (queue) => {
            const list = Array.isArray(queue) ? queue : [];
            const idx = list.findIndex(r => Number(r.id) === id);
            if (idx === -1) return res.status(404).json({ error: "Result submission not found." });
            list[idx].status = action === "RETURN" ? "RETURNED" : "PENDING_DOS";
            list[idx].hod_note = hod_note;
            list[idx].hod_reviewed_by = req.user.name || req.user.email || "HOD";
            list[idx].hod_reviewed_at = new Date().toISOString();
            try {
                await setJsonSetting("results_approval_queue", list);
                res.json({ success: true, item: list[idx] });
            } catch (err) {
                res.status(500).json({ error: err.message });
            }
        });
    });

    // DOS final approval of HOD-reviewed results
    app.post("/api/school/dos/results/:id/approve", auth, (req, res) => {
        if (!isDosOrAdminRole(req.user)) {
            return res.status(403).json({ error: "Only DOS / Admin can give final result approval." });
        }
        const id = Number(req.params.id);
        const dos_note = String(req.body.note || "").trim();
        getJsonSetting("results_approval_queue", [], async (queue) => {
            const list = Array.isArray(queue) ? queue : [];
            const idx = list.findIndex(r => Number(r.id) === id);
            if (idx === -1) return res.status(404).json({ error: "Result submission not found." });
            list[idx].status = "APPROVED";
            list[idx].dos_note = dos_note;
            list[idx].dos_approved_by = req.user.name || req.user.email || "DOS";
            list[idx].dos_approved_at = new Date().toISOString();
            try {
                await setJsonSetting("results_approval_queue", list);
                res.json({ success: true, item: list[idx] });
            } catch (err) {
                res.status(500).json({ error: err.message });
            }
        });
    });

    // Public list of available (non-paused) school portals for the Login Screen selector
    app.get("/api/school/public/portals", (req, res) => {
        const readPortals = (cb) => getJsonSetting("school_portals_registry", [], (p) => cb(Array.isArray(p) ? p : []));
        readPortals((primaryList) => {
            const fallbackSchema = process.env.SCHOOL_PREFIX ? "t_" + process.env.SCHOOL_PREFIX.toLowerCase() : "t_scha";
            const runFallback = (done) => {
                if (typeof asyncLocalStorage !== "undefined" && asyncLocalStorage.run) {
                    return asyncLocalStorage.run(fallbackSchema, () => readPortals(done));
                }
                return done([]);
            };
            runFallback((fbList) => {
                const seen = new Set();
                const merged = [];
                [...primaryList, ...fbList].forEach(p => {
                    const code = String((p && p.code) || "").trim().toUpperCase();
                    if (!code || p.paused || seen.has(code)) return;
                    seen.add(code);
                    merged.push({
                        code,
                        school_name: p.school_name || code,
                        school_badge: p.school_badge || "",
                        levels: p.levels || []
                    });
                });
                res.json({ portals: merged });
            });
        });
    });

    // List all school portals (Tech Support & Admin) — tenant-isolated counts per school
    app.get("/api/school/portals", auth, (req, res) => {
        if (!isDosOrAdminRole(req.user)) {
            return res.status(403).json({ error: "Access denied: Admin / Tech Support only." });
        }
        getJsonSetting("school_portals_registry", [], (portals) => {
            const list = Array.isArray(portals) ? portals : [];
            const enriched = list.map(p => ({
                ...p,
                counts: {
                    dos: p.dos_email ? 1 : 0,
                    teachers: Array.isArray(p.teachers) ? p.teachers.length : 0,
                    parents: Array.isArray(p.parents) ? p.parents.length : 0,
                    students: Array.isArray(p.students) ? p.students.length : 0
                }
            }));
            res.json({ portals: enriched, total_schools: enriched.length });
        });
    });

    // Create a new school portal WITHOUT changing global system branding
    app.post("/api/school/portals", auth, async (req, res) => {
        if (!isTechRole(req.user)) {
            return res.status(403).json({ error: "Access denied: Only Tech Support can create school portals." });
        }
        const schoolName = String(req.body.school_name || "").trim();
        const dosEmail = String(req.body.dos_email || "").trim().toLowerCase();
        const dosName = String(req.body.dos_name || "").trim() || `${schoolName} DOS`;
        const levels = Array.isArray(req.body.levels)
            ? req.body.levels.filter(lv => Object.prototype.hasOwnProperty.call(EDUCATION_LEVELS_MAP, lv))
            : [];
        if (!schoolName) return res.status(400).json({ error: "School name is required." });
        if (!dosEmail || !dosEmail.includes("@")) return res.status(400).json({ error: "A valid DOS email is required." });

        try {
            let badgeValue = String(req.body.school_badge || "");
            if (badgeValue.startsWith("data:")) {
                try {
                    const stored = await persistDataUrlToStorage({
                        dataUrl: badgeValue,
                        folder: "badges",
                        fileName: `portal_${Date.now()}.png`,
                        req
                    });
                    if (stored && stored.url) badgeValue = stored.url;
                } catch (e) {}
            }

            const code = (String(req.body.school_code || "").trim() || schoolName.replace(/[^a-zA-Z0-9]/g, "").slice(0, 6) + Math.floor(100 + Math.random() * 899)).toUpperCase();
            const defaultHash = await bcrypt.hash(DEFAULT_PIN, 10);

            // Create or update the DOS account immediately with default PIN 000000
            const existingUser = await new Promise((resolve) => {
                db.get(`SELECT id FROM users WHERE LOWER(email) = LOWER(?) LIMIT 1`, [dosEmail], (err, row) => resolve(row || null));
            });
            const nameParts = dosName.split(/\s+/);
            const dosFirstName = nameParts[0] || dosName;
            const dosLastName = nameParts.slice(1).join(" ") || "DOS";
            let dosUserId = null;
            if (existingUser) {
                dosUserId = existingUser.id;
                await new Promise((resolve, reject) => {
                    db.run(
                        `UPDATE users SET first_name = ?, last_name = ?, role = 'DOS', password = ? WHERE id = ?`,
                        [dosFirstName, dosLastName, defaultHash, dosUserId],
                        (err) => err ? reject(err) : resolve()
                    );
                });
            } else {
                // Resync Postgres serial sequence in case seeded rows caused users_pkey drift
                await new Promise((resolve) => {
                    db.run(
                        `SELECT setval(pg_get_serial_sequence('users', 'id'), COALESCE((SELECT MAX(id) FROM users), 1))`,
                        [],
                        () => resolve()
                    );
                });
                dosUserId = await new Promise((resolve, reject) => {
                    db.run(
                        `INSERT INTO users (first_name, last_name, username, email, password, role, is_active) VALUES (?, ?, ?, ?, ?, 'DOS', 1)`,
                        [dosFirstName, dosLastName, dosEmail, dosEmail, defaultHash],
                        function(err) { err ? reject(err) : resolve(this.lastID); }
                    );
                });
            }

            await setMustChangePin(dosEmail, true);

            if (levels.length > 0) {
                try { await syncEducationLevelClasses(levels); } catch (e) {}
            }

            const portal = {
                id: Date.now(),
                code,
                school_name: schoolName,
                school_badge: badgeValue,
                levels,
                dos_user_id: dosUserId,
                dos_name: dosName,
                dos_email: dosEmail,
                portal_url: `/login.html?school=${encodeURIComponent(code)}`,
                created_at: new Date().toISOString()
            };

            const existingPortals = await new Promise((resolve) => getJsonSetting("school_portals_registry", [], resolve));
            const list = Array.isArray(existingPortals) ? existingPortals : [];
            list.unshift(portal);
            await setJsonSetting("school_portals_registry", list);

            res.json({
                success: true,
                portal,
                dos_account: {
                    id: dosUserId,
                    name: dosName,
                    email: dosEmail,
                    role: "DOS",
                    default_pin: DEFAULT_PIN,
                    must_change_pin: true
                },
                message: `School portal created for ${schoolName}. Global system branding was left unchanged.`
            });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // View all accounts for a clicked school portal — tenant-isolated (1 DOS, 0 teachers on fresh school)
    app.get("/api/school/portals/:code/accounts", auth, (req, res) => {
        if (!isDosOrAdminRole(req.user)) {
            return res.status(403).json({ error: "Access denied: Admin / Tech Support only." });
        }
        const code = String(req.params.code || "").trim().toUpperCase();
        getJsonSetting("school_portals_registry", [], (portals) => {
            const list = Array.isArray(portals) ? portals : [];
            const portal = list.find(p => String(p.code || "").toUpperCase() === code);
            if (!portal) return res.status(404).json({ error: "School portal not found." });
            const dos = portal.dos_email
                ? [{ id: portal.dos_user_id || 0, name: portal.dos_name || `${portal.school_name} DOS`, email: portal.dos_email, role: "DOS" }]
                : [];
            res.json({
                portal,
                dos,
                teachers: Array.isArray(portal.teachers) ? portal.teachers : [],
                parents: Array.isArray(portal.parents) ? portal.parents : [],
                students: Array.isArray(portal.students) ? portal.students : []
            });
        });
    });

    // Pause / Resume access for a school portal (Admin / Tech)
    app.post("/api/school/portals/:code/toggle-pause", auth, (req, res) => {
        if (!isDosOrAdminRole(req.user)) {
            return res.status(403).json({ error: "Access denied: Admin / Tech Support only." });
        }
        const code = String(req.params.code || "").trim().toUpperCase();
        getJsonSetting("school_portals_registry", [], async (portals) => {
            const list = Array.isArray(portals) ? portals : [];
            const idx = list.findIndex(p => String(p.code || "").toUpperCase() === code);
            if (idx === -1) return res.status(404).json({ error: "School portal not found." });
            list[idx].paused = !Boolean(list[idx].paused);
            list[idx].status = list[idx].paused ? "PAUSED" : "ACTIVE";
            try {
                await setJsonSetting("school_portals_registry", list);
                res.json({ success: true, portal: list[idx], message: `School ${list[idx].school_name} is now ${list[idx].status}.` });
            } catch (err) {
                res.status(500).json({ error: err.message });
            }
        });
    });

    // Delete a school portal (Admin / Tech) and clean up its DOS user login
    app.delete("/api/school/portals/:code", auth, (req, res) => {
        if (!isDosOrAdminRole(req.user)) {
            return res.status(403).json({ error: "Access denied: Admin / Tech Support only." });
        }
        const code = String(req.params.code || "").trim().toUpperCase();
        getJsonSetting("school_portals_registry", [], async (portals) => {
            const list = Array.isArray(portals) ? portals : [];
            const target = list.find(p => String(p.code || "").toUpperCase() === code);
            if (!target) return res.status(404).json({ error: "School portal not found." });
            const next = list.filter(p => String(p.code || "").toUpperCase() !== code);
            try {
                await setJsonSetting("school_portals_registry", next);
                if (target.dos_email) {
                    await new Promise((r) => db.run(
                        `DELETE FROM users WHERE LOWER(email) = LOWER(?) AND LOWER(role) = 'dos'`,
                        [target.dos_email],
                        () => r()
                    ));
                }
                // Cascade-delete any students and teachers explicitly registered to this portal
                if (Array.isArray(target.students) && target.students.length > 0) {
                    for (const s of target.students) {
                        if (s && s.id) {
                            await new Promise((r) => db.run(`DELETE FROM students WHERE id = ?`, [s.id], () => r()));
                        }
                    }
                }
                if (Array.isArray(target.teachers) && target.teachers.length > 0) {
                    for (const t of target.teachers) {
                        if (t && t.id) {
                            await new Promise((r) => db.run(`DELETE FROM users WHERE id = ? AND LOWER(role) = 'teacher'`, [t.id], () => r()));
                        }
                    }
                }
                res.json({ success: true, deleted_code: code, message: `School portal ${code}, its DOS login, and associated records deleted.` });
            } catch (err) {
                res.status(500).json({ error: err.message });
            }
        });
    });

    // DOS / Tech resets a Teacher, Parent, Student, or Staff account back to default PIN 000000
    app.post("/api/school/users/reset-pin", auth, async (req, res) => {
        if (!isDosOrAdminRole(req.user)) {
            return res.status(403).json({ error: "Only DOS, Admin, or Tech Support can reset account PINs." });
        }
        const accountType = String(req.body.account_type || "STAFF").trim().toUpperCase();
        const targetId = req.body.id;
        const identifier = String(req.body.identifier || req.body.email || req.body.phone || req.body.lin || "").trim();
        if (!targetId && !identifier) {
            return res.status(400).json({ error: "Provide account ID or email/phone/LIN to reset." });
        }
        try {
            const defaultHash = await bcrypt.hash(DEFAULT_PIN, 10);
            if (accountType === "PARENT") {
                const where = targetId ? `id = ?` : `(LOWER(COALESCE(email,'')) = LOWER(?) OR phone = ?)`;
                const params = targetId ? [targetId] : [identifier, normalizePhoneDigits(identifier) || identifier];
                db.get(`SELECT id, email, phone, parent_name FROM parent_accounts WHERE ${where} LIMIT 1`, params, (err, row) => {
                    if (err || !row) return res.status(404).json({ error: "Parent account not found." });
                    db.run(`UPDATE parent_accounts SET password_hash = ? WHERE id = ?`, [defaultHash, row.id], async (e2) => {
                        if (e2) return res.status(500).json({ error: e2.message });
                        if (row.email) await setMustChangePin(row.email, true);
                        if (row.phone) await setMustChangePin(row.phone, true);
                        res.json({ success: true, account_type: "PARENT", default_pin: DEFAULT_PIN, message: `Parent account (${row.parent_name || row.phone || row.email}) reset to ${DEFAULT_PIN}. They will be prompted to set a new PIN on next login.` });
                    });
                });
            } else if (accountType === "STUDENT") {
                const where = targetId ? `id = ?` : `(UPPER(COALESCE(lin,'')) = UPPER(?) OR UPPER(COALESCE(student_number,'')) = UPPER(?))`;
                const params = targetId ? [targetId] : [identifier, identifier];
                db.get(`SELECT id, first_name, last_name, lin, student_number FROM students WHERE ${where} LIMIT 1`, params, (err, row) => {
                    if (err || !row) return res.status(404).json({ error: "Student account not found." });
                    db.run(`UPDATE students SET password_hash = ? WHERE id = ?`, [defaultHash, row.id], async (e2) => {
                        if (e2) return res.status(500).json({ error: e2.message });
                        if (row.lin) await setMustChangePin(row.lin, true);
                        if (row.student_number) await setMustChangePin(row.student_number, true);
                        res.json({ success: true, account_type: "STUDENT", default_pin: DEFAULT_PIN, message: `Student account (${row.first_name} ${row.last_name}) reset to ${DEFAULT_PIN}.` });
                    });
                });
            } else {
                const where = targetId ? `id = ?` : `LOWER(email) = LOWER(?)`;
                const params = targetId ? [targetId] : [identifier];
                db.get(`SELECT id, TRIM(COALESCE(first_name,'') || ' ' || COALESCE(last_name,'')) AS name, email, role FROM users WHERE ${where} LIMIT 1`, params, (err, row) => {
                    if (err || !row) return res.status(404).json({ error: "Staff / Teacher account not found." });
                    db.run(`UPDATE users SET password = ? WHERE id = ?`, [defaultHash, row.id], async (e2) => {
                        if (e2) return res.status(500).json({ error: e2.message });
                        if (row.email) await setMustChangePin(row.email, true);
                        res.json({ success: true, account_type: row.role, default_pin: DEFAULT_PIN, message: `${row.role} account (${row.name || row.email}) reset to ${DEFAULT_PIN}. They will be prompted to set a new PIN on next login.` });
                    });
                });
            }
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Check if logged-in user must change default PIN 000000
    app.get("/api/auth/pin-status", auth, (req, res) => {
        const candidates = [
            req.user && req.user.email,
            req.user && req.user.phone,
            req.user && req.user.lin,
            req.user && req.user.student_number
        ].filter(Boolean).map(v => String(v).trim().toLowerCase());
        getJsonSetting("must_change_pin_registry", {}, (reg) => {
            const mustChange = candidates.some(c => reg && reg[c] === true);
            res.json({ must_change_pin: mustChange });
        });
    });

    // Change default PIN 000000 to a new PIN/password
    app.post("/api/auth/change-default-pin", auth, async (req, res) => {
        const newPin = String(req.body.new_pin || req.body.new_password || "").trim();
        if (newPin.length < 4) return res.status(400).json({ error: "New PIN/password must be at least 4 characters." });
        if (newPin === DEFAULT_PIN) return res.status(400).json({ error: "Please choose a different PIN than 000000." });

        try {
            const hash = await bcrypt.hash(newPin, 10);
            const role = String((req.user && req.user.role) || "").toLowerCase();
            if (role === "parent") {
                await new Promise((resolve, reject) => db.run(`UPDATE parent_accounts SET password_hash = ? WHERE id = ?`, [hash, req.user.id], (e) => e ? reject(e) : resolve()));
            } else if (role === "student") {
                await new Promise((resolve, reject) => db.run(`UPDATE students SET password_hash = ? WHERE id = ?`, [hash, req.user.id], (e) => e ? reject(e) : resolve()));
            } else {
                await new Promise((resolve, reject) => db.run(`UPDATE users SET password = ? WHERE id = ?`, [hash, req.user.id], (e) => e ? reject(e) : resolve()));
            }
            if (req.user.email) await setMustChangePin(req.user.email, false);
            if (req.user.phone) await setMustChangePin(req.user.phone, false);
            if (req.user.lin) await setMustChangePin(req.user.lin, false);
            if (req.user.student_number) await setMustChangePin(req.user.student_number, false);
            res.json({ success: true, message: "Your PIN/password has been updated successfully." });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Generate End-of-Term Student Login Receipt for Holiday Work & Past Papers (DOS / Admin / Tech)
    app.get("/api/school/students/:id/login-receipt", auth, (req, res) => {
        if (!isDosOrAdminRole(req.user)) {
            return res.status(403).json({ error: "Only DOS, Admin, or Tech Support can generate student login receipts." });
        }
        const studentId = req.params.id;
        const term = String(req.query.term || "End of Term");
        const year = String(req.query.year || new Date().getFullYear());
        db.get(
            `SELECT id, first_name, last_name, student_number, lin, class_name, parent_name, parent_phone FROM students WHERE id = ? LIMIT 1`,
            [studentId],
            (err, student) => {
                if (err || !student) return res.status(404).json({ error: "Student not found." });
                getSchoolProfile((profile) => {
                    const origin = buildPublicBase(req) || "";
                    const loginUrl = `${origin}/login.html`;
                    res.json({
                        receipt_no: `EOT-${year}-${student.id}-${Math.floor(100 + Math.random() * 899)}`,
                        issued_at: new Date().toISOString(),
                        term,
                        year,
                        school_name: (profile && profile.school_name) || "School OS",
                        school_badge: (profile && profile.school_badge) || "",
                        student: {
                            id: student.id,
                            name: `${student.first_name || ""} ${student.last_name || ""}`.trim(),
                            student_number: student.student_number || "",
                            lin: student.lin || student.student_number || "",
                            class_name: student.class_name || "",
                            parent_name: student.parent_name || "",
                            parent_phone: student.parent_phone || ""
                        },
                        login_url: loginUrl,
                        portal_access: "Holiday Work & Past Papers Library",
                        default_pin: DEFAULT_PIN,
                        instructions: "Sign in on the Student Portal using your LIN (or Student Number) and PIN. If this is your first login or your PIN was reset, enter 000000 and set your new PIN."
                    });
                });
            }
        );
    });

    // Auto-generate End-of-Term Student Login Receipts / Gatepasses for ALL students with 100% fees paid
    app.get("/api/school/students/login-receipts/auto-100", auth, (req, res) => {
        const allowed = ["Finance", "Bursar", "DOS", "Admin", "Headteacher", "CEO", "Tech", "System Technician"];
        if (!allowed.includes(req.user.role)) {
            return res.status(403).json({ error: "Access denied: Accounts / Admin only." });
        }
        const term = String(req.query.term || "Term 1");
        const year = String(req.query.year || new Date().getFullYear());
        db.all(
            `SELECT s.id, s.first_name, s.last_name, s.student_number, s.lin, s.class_name,
                    COALESCE(s.fees_expected, 0) AS fees_expected,
                    COALESCE((SELECT SUM(p.amount) FROM fee_payments p WHERE p.student_id = s.id AND p.term = ? AND p.year = ?), 0) AS fees_paid
             FROM students s
             ORDER BY s.class_name ASC, s.first_name ASC`,
            [term, year],
            (err, rows) => {
                if (err) return res.status(500).json({ error: err.message });
                const paid100 = (rows || []).filter(r => {
                    const exp = Number(r.fees_expected) || 0;
                    const paid = Number(r.fees_paid) || 0;
                    return exp > 0 && paid >= exp;
                });
                getSchoolProfile((profile) => {
                    const origin = buildPublicBase(req) || "";
                    const receipts = paid100.map(s => ({
                        receipt_no: `GP-${year}-${s.id}-${Math.floor(100 + Math.random() * 899)}`,
                        issued_at: new Date().toISOString(),
                        term,
                        year,
                        gatepass_status: "CLEARED (100% FEES PAID)",
                        school_name: (profile && profile.school_name) || "School OS",
                        school_badge: (profile && profile.school_badge) || "",
                        student: {
                            id: s.id,
                            name: `${s.first_name || ""} ${s.last_name || ""}`.trim(),
                            student_number: s.student_number || "",
                            lin: s.lin || s.student_number || "",
                            class_name: s.class_name || ""
                        },
                        login_url: `${origin}/login.html`,
                        default_pin: DEFAULT_PIN,
                        portal_access: "Holiday Work & Past Papers Library"
                    }));
                    res.json({ term, year, count: receipts.length, receipts });
                });
            }
        );
    });

    // Accounts writes a clearance note to Admins for students with < 100% fees paid (End-of-Term Gatepass)
    app.post("/api/school/students/:id/gatepass-note", auth, async (req, res) => {
        const allowed = ["Finance", "Bursar", "DOS", "Admin", "Headteacher", "CEO", "Tech", "System Technician"];
        if (!allowed.includes(req.user.role)) {
            return res.status(403).json({ error: "Access denied: Accounts / Admin only." });
        }
        const studentId = req.params.id;
        const note = String(req.body.note || "").trim();
        const term = String(req.body.term || "Term 1");
        const year = String(req.body.year || new Date().getFullYear());
        if (!note) return res.status(400).json({ error: "Please write a clearance note to Admins for this student." });

        db.get(`SELECT id, first_name, last_name, student_number, lin, class_name FROM students WHERE id = ? LIMIT 1`, [studentId], (err, student) => {
            if (err || !student) return res.status(404).json({ error: "Student not found." });
            getJsonSetting("eot_gatepass_notes", [], async (existing) => {
                const list = Array.isArray(existing) ? existing : [];
                const record = {
                    id: Date.now(),
                    student_id: student.id,
                    student_name: `${student.first_name || ""} ${student.last_name || ""}`.trim(),
                    class_name: student.class_name || "",
                    lin: student.lin || student.student_number || "",
                    term,
                    year,
                    note,
                    status: "PENDING_ADMIN_NOTE",
                    submitted_by: req.user.name || req.user.email || req.user.role,
                    created_at: new Date().toISOString()
                };
                list.unshift(record);
                try {
                    await setJsonSetting("eot_gatepass_notes", list);
                    res.json({ success: true, record, message: "Clearance note sent to Admins. Gatepass / receipt can now be issued with this note." });
                } catch (e2) {
                    res.status(500).json({ error: e2.message });
                }
            });
        });
    });

    app.get("/api/school/students/gatepass-notes", auth, (req, res) => {
        getJsonSetting("eot_gatepass_notes", [], (notes) => {
            res.json({ notes: Array.isArray(notes) ? notes : [] });
        });
    });

    // QR Code scan endpoint: logs student sign-out time and notifies parent via WhatsApp Bot
    app.get("/api/school/gatepass/scan", (req, res) => {
        const studentId = req.query.student_id;
        const receiptNo = String(req.query.receipt || "GP").trim();
        const term = String(req.query.term || "End of Term").trim();
        if (!studentId) return res.status(400).send("<h2>Invalid Gatepass QR: missing student_id</h2>");

        db.get(
            `SELECT id, first_name, last_name, student_number, lin, class_name, parent_name, parent_phone FROM students WHERE id = ? LIMIT 1`,
            [studentId],
            (err, student) => {
                if (err || !student) return res.status(404).send("<h2>Student not found for this Gatepass QR.</h2>");
                const signOutIso = new Date().toISOString();
                const signOutDisplay = new Date().toLocaleString("en-UG", { timeZone: "Africa/Kampala", hour12: true });
                const fullName = `${student.first_name || ""} ${student.last_name || ""}`.trim();
                const parentPhone = student.parent_phone || "";
                const message = `End-of-Term Gatepass Notice: ${fullName} (${student.class_name || "Class"}) signed out at ${signOutDisplay}. Receipt/Gatepass: ${receiptNo} (${term}).`;

                getSchoolProfile(async (profile) => {
                    const schoolName = (profile && profile.school_name) || "School OS";
                    let notifyStatus = "No parent phone number on file.";
                    if (parentPhone) {
                        try {
                            await dispatchSchoolBot({
                                tenantPrefix: resolveTenantPrefix(req),
                                recipient: parentPhone,
                                message,
                                category: "GATEPASS_SIGNOUT",
                                recipientName: student.parent_name || "Parent",
                                schoolName
                            });
                            notifyStatus = `Notification sent to parent (${parentPhone}).`;
                        } catch (e) {
                            notifyStatus = `Sign-out logged. Parent notification queued (${parentPhone}).`;
                        }
                    }

                    // Persist sign-out log
                    getJsonSetting("eot_gatepass_signouts", [], async (logs) => {
                        const list = Array.isArray(logs) ? logs : [];
                        list.unshift({
                            student_id: student.id,
                            student_name: fullName,
                            class_name: student.class_name || "",
                            receipt_no: receiptNo,
                            term,
                            signed_out_at: signOutIso,
                            parent_phone: parentPhone
                        });
                        try { await setJsonSetting("eot_gatepass_signouts", list.slice(0, 500)); } catch (e) {}
                    });

                    res.setHeader("Content-Type", "text/html; charset=utf-8");
                    res.send(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
                        <title>Gatepass Sign-Out Confirmed</title>
                        <style>body{font-family:Arial,sans-serif;background:#f8fafc;padding:24px;color:#0f172a;}
                        .card{max-width:420px;margin:20px auto;background:#fff;border-radius:16px;padding:24px;box-shadow:0 10px 25px rgba(0,0,0,0.08);text-align:center;}
                        .ok{display:inline-block;background:#10b981;color:#fff;padding:6px 14px;border-radius:999px;font-weight:bold;font-size:12px;margin-bottom:12px;}
                        .row{display:flex;justify-content:space-between;border-bottom:1px solid #e2e8f0;padding:8px 0;font-size:14px;}
                        </style></head><body><div class="card">
                        <div class="ok">SIGNED OUT</div>
                        <h2 style="margin:6px 0;">${fullName}</h2>
                        <div style="font-size:12px;color:#64748b;margin-bottom:14px;">${schoolName} · ${receiptNo}</div>
                        <div class="row"><span>Class</span><strong>${student.class_name || "-"}</strong></div>
                        <div class="row"><span>Sign-Out Time</span><strong>${signOutDisplay}</strong></div>
                        <div class="row"><span>Term</span><strong>${term}</strong></div>
                        <p style="font-size:13px;color:#059669;margin-top:16px;font-weight:bold;">${notifyStatus}</p>
                        </div></body></html>`);
                });
            }
        );
    });

    // Reset global system branding back to default School OS
    app.post("/api/school/reset-branding", auth, async (req, res) => {
        if (!isTechRole(req.user)) {
            return res.status(403).json({ error: "Access denied: Tech Support only." });
        }
        try {
            await new Promise((resolve, reject) => db.run(
                `INSERT INTO app_settings (setting_key, setting_value) VALUES ('school_name', 'School OS')
                 ON CONFLICT(setting_key) DO UPDATE SET setting_value = 'School OS'`,
                [], (err) => err ? reject(err) : resolve()
            ));
            await new Promise((resolve, reject) => db.run(
                `INSERT INTO app_settings (setting_key, setting_value) VALUES ('school_badge', '')
                 ON CONFLICT(setting_key) DO UPDATE SET setting_value = ''`,
                [], (err) => err ? reject(err) : resolve()
            ));
            res.json({ success: true, school_name: "School OS", school_badge: "", message: "Global system branding reset to default School OS." });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Finance Treasury: Cash, Bank, and Expenses dashboard
    app.get("/api/school/finance/treasury", auth, (req, res) => {
        if (!["Finance", "Bursar", "DOS", "Admin", "Headteacher", "CEO", "Tech", "System Technician"].includes(req.user.role)) {
            return res.status(403).json({ error: "Access denied: Finance / Admin only." });
        }
        getJsonSetting("school_finance_treasury", [], (entries) => {
            const list = Array.isArray(entries) ? entries : [];
            let cash = 0, bank = 0, expenses = 0;
            list.forEach(e => {
                const amt = Number(e.amount) || 0;
                const t = String(e.type || "").toUpperCase();
                if (t === "CASH") cash += amt;
                else if (t === "BANK") bank += amt;
                else if (t === "EXPENSE") expenses += amt;
            });
            res.json({
                entries: list,
                summary: {
                    total_cash: cash,
                    total_bank: bank,
                    total_expenses: expenses,
                    net_available: (cash + bank) - expenses
                }
            });
        });
    });

    app.post("/api/school/finance/treasury", auth, async (req, res) => {
        if (!["Finance", "Bursar", "DOS", "Admin", "Headteacher", "CEO", "Tech", "System Technician"].includes(req.user.role)) {
            return res.status(403).json({ error: "Access denied: Finance / Admin only." });
        }
        const type = String(req.body.type || "").toUpperCase();
        const amount = Number(req.body.amount || 0);
        const description = String(req.body.description || "").trim();
        const account_name = String(req.body.account_name || (type === "BANK" ? "Main Bank Account" : "School Cash Box")).trim();
        if (!["CASH", "BANK", "EXPENSE"].includes(type)) return res.status(400).json({ error: "Type must be CASH, BANK, or EXPENSE." });
        if (!amount || amount <= 0) return res.status(400).json({ error: "Enter a valid positive amount." });

        const entry = {
            id: Date.now(),
            type,
            amount,
            description: description || `${type} entry`,
            account_name,
            recorded_by: req.user.name || req.user.email || req.user.role,
            created_at: new Date().toISOString()
        };
        getJsonSetting("school_finance_treasury", [], async (entries) => {
            const list = Array.isArray(entries) ? entries : [];
            list.unshift(entry);
            try {
                await setJsonSetting("school_finance_treasury", list);
                res.json({ success: true, entry });
            } catch (err) {
                res.status(500).json({ error: err.message });
            }
        });
    });
};
