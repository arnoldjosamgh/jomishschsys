/**
 * provision_school_a.js
 * Idempotently creates School A (prefix: SCHA, schema: t_scha) with:
 * - School identity, education levels, classes & subjects
 * - Staff accounts: Admin (SCHA00001), DOS (SCHA002), Teacher (SCHA003),
 *   Teacher + Head of Security (SCHA004), Finance (SCHA005), Security (SCHA006), Tech (SCHAtech)
 * - Term fees structure, sample students, parent login account, and teacher timetable slots.
 */
const bcrypt = require("bcryptjs");
const db = require("./backend/database");
const { seedDefaultClassesAndSubjects } = require("./backend/seed_school");

function runAsync(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function (err) {
      if (err) return reject(err);
      resolve(this);
    });
  });
}

function getAsync(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => {
      if (err) return reject(err);
      resolve(row || null);
    });
  });
}

async function upsertUser({ username, first_name, last_name, email, phone, role, passwordHash, is_head_of_security = 0, department = "School A" }) {
  const existing = await getAsync("SELECT id FROM users WHERE username = ?", [username]);
  if (existing) {
    await runAsync(
      `UPDATE users SET first_name=?, last_name=?, email=?, phone=?, role=?, password=?, is_head_of_security=?, is_active=1 WHERE id=?`,
      [first_name, last_name, email, phone, role, passwordHash, is_head_of_security, existing.id]
    );
    return existing.id;
  }
  await runAsync(
    `INSERT INTO users (first_name, last_name, email, phone, password, role, department, username, user_code, is_head_of_security, is_active)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
    [first_name, last_name, email, phone, passwordHash, role, department, username, username, is_head_of_security]
  );
  const created = await getAsync("SELECT id FROM users WHERE username = ?", [username]);
  return created ? created.id : null;
}

async function main() {
  const prefix = "SCHA";
  const schoolName = "School A";
  const schemaName = "t_" + prefix.toLowerCase();

  // Wait for Postgres connection ready
  await new Promise(r => setTimeout(r, 1500));

  console.log("[PROVISION] Creating schema t_scha...");
  await db.createCompanySchema(prefix);

  // Register in public.companies
  await new Promise((resolve, reject) => {
    db.asyncLocalStorage.run("public", async () => {
      try {
        await runAsync(
          `CREATE TABLE IF NOT EXISTS companies (
            id SERIAL PRIMARY KEY,
            prefix TEXT UNIQUE,
            name TEXT,
            status TEXT DEFAULT 'ACTIVE',
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
          )`
        );
        await runAsync(
          `INSERT INTO companies (prefix, name, status) VALUES (?, ?, 'ACTIVE')
           ON CONFLICT(prefix) DO UPDATE SET name = excluded.name, status = 'ACTIVE'`,
          [prefix, schoolName]
        );
        resolve();
      } catch (e) {
        reject(e);
      }
    });
  });

  // Seed default classes & subjects
  await seedDefaultClassesAndSubjects(db, db.asyncLocalStorage, schemaName, true);
  await new Promise(r => setTimeout(r, 1200));

  const passAdmin = await bcrypt.hash("Admin", 10);
  const passDos = await bcrypt.hash("Dos@2026", 10);
  const passTeacher = await bcrypt.hash("Teacher@2026", 10);
  const passFinance = await bcrypt.hash("Finance@2026", 10);
  const passSecurity = await bcrypt.hash("Security@2026", 10);
  const passTech = await bcrypt.hash("SchoolA@2026", 10);
  const passParent = await bcrypt.hash("Parent@2026", 10);

  await new Promise((resolve, reject) => {
    db.asyncLocalStorage.run(schemaName, async () => {
      try {
        // Ensure latest columns exist even if background migrations just started
        await runAsync(`ALTER TABLE users ADD COLUMN IF NOT EXISTS is_head_of_security INTEGER DEFAULT 0`);
        await runAsync(`ALTER TABLE users ADD COLUMN IF NOT EXISTS photo_url TEXT`);
        await runAsync(`ALTER TABLE students ADD COLUMN IF NOT EXISTS photo_url TEXT`);
        await runAsync(`ALTER TABLE students ADD COLUMN IF NOT EXISTS lin TEXT`);
        await runAsync(`ALTER TABLE students ADD COLUMN IF NOT EXISTS password_hash TEXT`);
        await runAsync(`ALTER TABLE students ADD COLUMN IF NOT EXISTS parent_email TEXT`);
        await runAsync(`ALTER TABLE parent_accounts ADD COLUMN IF NOT EXISTS email TEXT`);
        try { await runAsync(`ALTER TABLE parent_accounts ALTER COLUMN phone DROP NOT NULL`); } catch (e) {}

        const passStudent = await bcrypt.hash("Student@2026", 10);

        // Configure School A Identity & Levels
        await runAsync(
          `INSERT INTO app_settings (setting_key, setting_value) VALUES ('school_name', ?)
           ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value`,
          [schoolName]
        );
        await runAsync(
          `INSERT INTO app_settings (setting_key, setting_value) VALUES ('school_levels', ?)
           ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value`,
          [JSON.stringify(["Primary", "Secondary O-Level", "Secondary A-Level"])]
        );

        // Staff accounts
        await upsertUser({ username: "SCHA00001", first_name: "School A", last_name: "Admin", email: "admin@schoola.edu", phone: "0770000001", role: "Admin", passwordHash: passAdmin });
        await upsertUser({ username: "SCHA002", first_name: "David", last_name: "Okello", email: "dos@schoola.edu", phone: "0770000002", role: "DOS", passwordHash: passDos });
        const teacher1Id = await upsertUser({ username: "SCHA003", first_name: "Sarah", last_name: "Namukasa", email: "teacher@schoola.edu", phone: "0770000003", role: "Teacher", passwordHash: passTeacher });
        const teacher2Id = await upsertUser({ username: "SCHA004", first_name: "Peter", last_name: "Ssemogerere", email: "security.teacher@schoola.edu", phone: "0770000004", role: "Teacher", is_head_of_security: 1, passwordHash: passTeacher });
        await upsertUser({ username: "SCHA005", first_name: "Grace", last_name: "Nabirye", email: "finance@schoola.edu", phone: "0770000005", role: "Finance", passwordHash: passFinance });
        await upsertUser({ username: "SCHA006", first_name: "John", last_name: "Mugisha", email: "gate@schoola.edu", phone: "0770000006", role: "Security", is_head_of_security: 1, passwordHash: passSecurity });
        await upsertUser({ username: "SCHAtech", first_name: "School A", last_name: "Tech", email: "tech@schoola.edu", phone: "0770000007", role: "System Technician", passwordHash: passTech });

        // Term Fees Structure
        await runAsync(
          `INSERT INTO term_fees (term, year, amount, uniform_amount)
           VALUES ('Term 1', '2026', 650000, 80000)
           ON CONFLICT (term, year) DO UPDATE SET amount = 650000, uniform_amount = 80000`
        );

        // Ensure classes & subjects exist synchronously before assigning timetable
        await runAsync(`INSERT INTO classes (name, grade_level, level_category) VALUES ('S1 (O-Level)', 'S1 (O-Level)', 'Secondary O-Level') ON CONFLICT (name) DO NOTHING`);
        await runAsync(`INSERT INTO classes (name, grade_level, level_category) VALUES ('S2 (O-Level)', 'S2 (O-Level)', 'Secondary O-Level') ON CONFLICT (name) DO NOTHING`);
        await runAsync(`INSERT INTO subjects (name, code) VALUES ('Mathematics', 'MATHEM') ON CONFLICT DO NOTHING`);
        await runAsync(`INSERT INTO subjects (name, code) VALUES ('Physics', 'PHYSIC') ON CONFLICT DO NOTHING`);

        const s1 = await getAsync("SELECT id, name FROM classes WHERE name LIKE 'S1%' LIMIT 1");
        const s2 = await getAsync("SELECT id, name FROM classes WHERE name LIKE 'S2%' LIMIT 1");
        const math = await getAsync("SELECT id, name FROM subjects WHERE name = 'Mathematics' LIMIT 1");
        const phys = await getAsync("SELECT id, name FROM subjects WHERE name = 'Physics' LIMIT 1");

        if (teacher1Id && s1 && math) {
          await runAsync("DELETE FROM teacher_assignments WHERE teacher_id = ? AND class_id = ? AND subject_id = ?", [teacher1Id, s1.id, math.id]);
          await runAsync("INSERT INTO teacher_assignments (teacher_id, class_id, subject_id) VALUES (?, ?, ?)", [teacher1Id, s1.id, math.id]);
          await runAsync("DELETE FROM school_timetable WHERE teacher_id = ? AND class_id = ?", [teacher1Id, s1.id]);
          await runAsync(
            `INSERT INTO school_timetable (teacher_id, class_id, subject_id, day_of_week, start_minutes, end_minutes, room)
             VALUES (?, ?, ?, 'SAT', 480, 560, 'Room A1'), (?, ?, ?, 'MON', 480, 560, 'Room A1')`,
            [teacher1Id, s1.id, math.id, teacher1Id, s1.id, math.id]
          );
        }
        if (teacher2Id && s2 && phys) {
          await runAsync("DELETE FROM teacher_assignments WHERE teacher_id = ? AND class_id = ? AND subject_id = ?", [teacher2Id, s2.id, phys.id]);
          await runAsync("INSERT INTO teacher_assignments (teacher_id, class_id, subject_id) VALUES (?, ?, ?)", [teacher2Id, s2.id, phys.id]);
        }

        // Sample Students with LIN + Passwords + Parent Email (parent@schoola.edu)
        if (s1) {
          const st1 = await getAsync("SELECT id FROM students WHERE student_id = 'SCHA-001'");
          if (!st1) {
            await runAsync(
              `INSERT INTO students (first_name, last_name, grade, class_id, gender, student_id, lin, password_hash, barcode, fingerprint_id, parent_name, parent_email, parent_phone, uniform_expected, status)
               VALUES ('Emmanuel', 'Kato', ?, ?, 'M', 'SCHA-001', 'LIN-SCHA-001', ?, 'BC-SCHA-001', 'FP-SCHA-001', 'Mary Kato', 'parent@schoola.edu', '0770112233', 80000, 'ACTIVE')`,
              [s1.name, s1.id, passStudent]
            );
          } else {
            await runAsync(
              `UPDATE students SET lin = COALESCE(lin, 'LIN-SCHA-001'), password_hash = COALESCE(password_hash, ?), parent_email = COALESCE(parent_email, 'parent@schoola.edu') WHERE id = ?`,
              [passStudent, st1.id]
            );
          }
        }
        if (s2) {
          const st2 = await getAsync("SELECT id FROM students WHERE student_id = 'SCHA-002'");
          if (!st2) {
            await runAsync(
              `INSERT INTO students (first_name, last_name, grade, class_id, gender, student_id, lin, password_hash, barcode, fingerprint_id, parent_name, parent_email, parent_phone, uniform_expected, status)
               VALUES ('Grace', 'Namono', ?, ?, 'F', 'SCHA-002', 'LIN-SCHA-002', ?, 'BC-SCHA-002', 'FP-SCHA-002', 'Mary Kato', 'parent@schoola.edu', '0770112233', 80000, 'ACTIVE')`,
              [s2.name, s2.id, passStudent]
            );
          } else {
            await runAsync(
              `UPDATE students SET lin = COALESCE(lin, 'LIN-SCHA-002'), password_hash = COALESCE(password_hash, ?), parent_email = COALESCE(parent_email, 'parent@schoola.edu') WHERE id = ?`,
              [passStudent, st2.id]
            );
          }
        }

        // Parent Portal Email + Password Account (parent@schoola.edu / Parent@2026)
        await runAsync(`DELETE FROM parent_accounts WHERE phone IN ('0770112233', '770112233') OR LOWER(email) = 'parent@schoola.edu'`);
        await runAsync(
          `INSERT INTO parent_accounts (email, phone, password_hash, parent_name) VALUES ('parent@schoola.edu', '770112233', ?, 'Mary Kato')`,
          [passParent]
        );

        // Welcome Login Notice for School A
        const noticeCount = await getAsync("SELECT COUNT(*) as c FROM school_notices");
        if (!noticeCount || Number(noticeCount.c) === 0) {
          await runAsync(
            `INSERT INTO school_notices (title, body, target_role, created_by)
             VALUES ('Welcome to School A', 'School A portal is live with DOS, Finance, Teacher, Security & Parent access.', 'ALL', 'System Tech')`
          );
        }

        resolve();
      } catch (e) {
        reject(e);
      }
    });
  });

  console.log("[PROVISION] School A (SCHA) ready!");
  process.exit(0);
}

main().catch((e) => {
  console.error("[PROVISION ERROR]", e);
  process.exit(1);
});
