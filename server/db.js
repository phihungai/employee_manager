import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.join(__dirname, '..', 'data');
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

const dbPath = path.join(dataDir, 'canteen.db');
export const db = new DatabaseSync(dbPath);

db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

export function hashPin(pin) {
  return crypto.createHash('sha256').update(`canteen-salt:${pin}`).digest('hex');
}

export function initSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT UNIQUE NOT NULL,
      full_name TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('manager', 'staff')),
      employment_type TEXT NOT NULL CHECK(employment_type IN ('monthly_agreed', 'parttime_hourly')),
      position TEXT NOT NULL,
      pin_hash TEXT NOT NULL,
      monthly_salary INTEGER DEFAULT 0,
      agreed_days_per_month INTEGER DEFAULT 26,
      agreed_weekdays TEXT DEFAULT '[1,2,3,4,5,6]',
      hourly_rate INTEGER DEFAULT 0,
      meal_allowance_per_shift INTEGER DEFAULT 25000,
      active INTEGER DEFAULT 1,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS policies (
      key TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      value TEXT NOT NULL,
      description TEXT NOT NULL,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS shift_templates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      start_time TEXT NOT NULL,
      end_time TEXT NOT NULL,
      break_minutes INTEGER DEFAULT 0,
      multiplier REAL DEFAULT 1.0,
      color TEXT DEFAULT '#0f766e'
    );

    CREATE TABLE IF NOT EXISTS shifts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      shift_date TEXT NOT NULL,
      template_id INTEGER REFERENCES shift_templates(id),
      user_id INTEGER REFERENCES users(id),
      title TEXT NOT NULL,
      start_time TEXT NOT NULL,
      end_time TEXT NOT NULL,
      break_minutes INTEGER DEFAULT 0,
      multiplier REAL DEFAULT 1.0,
      status TEXT NOT NULL DEFAULT 'scheduled' CHECK(status IN ('scheduled', 'open', 'completed', 'cancelled')),
      notes TEXT DEFAULT '',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS attendance_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id),
      work_date TEXT NOT NULL,
      shift_id INTEGER REFERENCES shifts(id),
      check_in_at TEXT NOT NULL,
      check_out_at TEXT,
      check_in_method TEXT NOT NULL,
      check_out_method TEXT,
      check_in_photo TEXT,
      check_out_photo TEXT,
      break_minutes INTEGER DEFAULT 0,
      multiplier REAL DEFAULT 1.0,
      raw_minutes INTEGER DEFAULT 0,
      payable_minutes INTEGER DEFAULT 0,
      day_credit REAL DEFAULT 0,
      estimated_pay INTEGER DEFAULT 0,
      meal_allowance INTEGER DEFAULT 0,
      calculation_breakdown TEXT DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'working' CHECK(status IN ('working', 'completed', 'needs_review')),
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS correction_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id),
      attendance_id INTEGER REFERENCES attendance_records(id),
      work_date TEXT NOT NULL,
      request_type TEXT NOT NULL CHECK(request_type IN ('forgot_checkin', 'forgot_checkout', 'time_dispute', 'leave_agreed_day')),
      requested_check_in TEXT,
      requested_check_out TEXT,
      reason TEXT NOT NULL,
      evidence_note TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'approved', 'rejected')),
      reviewed_by INTEGER REFERENCES users(id),
      review_note TEXT DEFAULT '',
      reviewed_at TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS shift_swaps (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      shift_id INTEGER NOT NULL REFERENCES shifts(id),
      from_user_id INTEGER NOT NULL REFERENCES users(id),
      to_user_id INTEGER REFERENCES users(id),
      reason TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending_peer' CHECK(status IN ('pending_peer', 'pending_manager', 'approved', 'rejected')),
      peer_accepted_at TEXT,
      reviewed_by INTEGER REFERENCES users(id),
      review_note TEXT DEFAULT '',
      reviewed_at TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS timesheet_signoffs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id),
      period_key TEXT NOT NULL,
      period_type TEXT NOT NULL CHECK(period_type IN ('monthly', 'weekly')),
      total_days REAL DEFAULT 0,
      total_hours REAL DEFAULT 0,
      total_pay INTEGER DEFAULT 0,
      employee_status TEXT NOT NULL DEFAULT 'pending' CHECK(employee_status IN ('pending', 'confirmed', 'disputed')),
      employee_note TEXT DEFAULT '',
      employee_signed_at TEXT,
      manager_locked INTEGER DEFAULT 0,
      manager_locked_at TEXT,
      manager_id INTEGER REFERENCES users(id),
      UNIQUE(user_id, period_key, period_type)
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      target_type TEXT NOT NULL,
      target_id INTEGER NOT NULL,
      affected_user_id INTEGER REFERENCES users(id),
      actor_id INTEGER REFERENCES users(id),
      actor_name TEXT NOT NULL,
      action TEXT NOT NULL,
      old_value TEXT,
      new_value TEXT,
      reason TEXT NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
  `);
}

function formatDate(d) {
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function addDays(base, offset) {
  const d = new Date(base);
  d.setDate(d.getDate() + offset);
  return d;
}

export function seedIfEmpty() {
  const userCount = db.prepare('SELECT COUNT(*) as cnt FROM users').get().cnt;
  if (userCount > 0) return;

  // 1. Policies (Công khai minh bạch)
  const insertPolicy = db.prepare(
    'INSERT INTO policies (key, label, value, description) VALUES (?, ?, ?, ?)'
  );
  const policies = [
    ['grace_period_minutes', 'Ân hạn đi trễ (phút)', '5', 'Cho phép trễ tối đa 5 phút đầu ca không bị trừ công/giờ.'],
    ['rounding_block_minutes', 'Làm tròn giờ Part-time (phút)', '15', 'Tính giờ thực tế theo từng block 15 phút (làm tròn xuống phần lẻ nhỏ hơn 15 phút để minh bạch, hoặc tính chính xác).'],
    ['half_day_threshold_hours', 'Ngưỡng nửa ngày công (giờ)', '3.5', 'Nhân viên lương tháng làm từ 3.5h đến dưới 7h được tính 0.5 ngày công.'],
    ['full_day_threshold_hours', 'Ngưỡng đủ 1 ngày công (giờ)', '7.0', 'Nhân viên lương tháng làm từ 7.0h trở lên (đã trừ nghỉ) được tính 1.0 ngày công thỏa thuận.'],
    ['qr_refresh_seconds', 'Chu kỳ đổi mã QR tại quầy (giây)', '20', 'Mã QR tại màn hình quầy thu ngân tự động đổi mới mỗi 20 giây để chống chấm công hộ.'],
    ['early_shift_multiplier', 'Hệ số ca sáng sớm (trước 06:00)', '1.2', 'Phụ cấp hệ số 1.2x cho các ca phục vụ bệnh nhân sáng sớm từ 05:30.'],
    ['meal_allowance_vnd', 'Phụ cấp cơm ca (VNĐ/ca)', '25000', 'Mỗi ca làm việc từ 4 tiếng trở lên được hỗ trợ 25.000đ tiền cơm ca hoặc suất ăn tại căn tin.'],
  ];
  for (const p of policies) insertPolicy.run(...p);

  // 2. Users (Quản lý + Lương tháng theo ngày thỏa thuận + Part-time theo giờ)
  const insertUser = db.prepare(`
    INSERT INTO users (code, full_name, role, employment_type, position, pin_hash, monthly_salary, agreed_days_per_month, agreed_weekdays, hourly_rate, meal_allowance_per_shift)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const users = [
    ['QL01', 'Nguyễn Minh Tâm', 'manager', 'monthly_agreed', 'Quản lý Căn tin', hashPin('9999'), 14000000, 26, '[1,2,3,4,5,6]', 0, 25000],
    ['NV01', 'Cô Trần Thị Hoa', 'staff', 'monthly_agreed', 'Bếp trưởng (Lương tháng)', hashPin('1111'), 11500000, 26, '[1,2,3,4,5,6]', 0, 25000],
    ['NV02', 'Anh Lê Văn Hùng', 'staff', 'monthly_agreed', 'Phụ bếp chính (Lương tháng)', hashPin('2222'), 8500000, 26, '[1,2,3,4,5,6]', 0, 25000],
    ['NV03', 'Chị Phạm Ngọc Lan', 'staff', 'monthly_agreed', 'Thu ngân ca ngày (Lương tháng)', hashPin('3333'), 8000000, 24, '[1,2,3,4,5]', 0, 25000],
    ['PT01', 'Trần Bảo An', 'staff', 'parttime_hourly', 'Phục vụ quầy (Part-time)', hashPin('4444'), 0, 0, '[]', 28000, 25000],
    ['PT02', 'Lý Thu Thảo', 'staff', 'parttime_hourly', 'Thu ngân tối (Part-time)', hashPin('5555'), 0, 0, '[]', 30000, 25000],
    ['PT03', 'Võ Hoàng Nam', 'staff', 'parttime_hourly', 'Rửa chén & Dọn bàn (Part-time)', hashPin('6666'), 0, 0, '[]', 26000, 25000],
  ];
  for (const u of users) insertUser.run(...u);

  // 3. Shift Templates
  const insertTpl = db.prepare(`
    INSERT INTO shift_templates (name, start_time, end_time, break_minutes, multiplier, color)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  insertTpl.run('Ca Sáng Sớm (Bệnh nhân & Bác sĩ)', '05:30', '11:30', 0, 1.2, '#0d9488');
  insertTpl.run('Ca Hành Chính Bếp (Lương tháng)', '06:00', '14:30', 30, 1.0, '#2563eb');
  insertTpl.run('Ca Trưa Cao Điểm (Part-time)', '10:30', '14:30', 0, 1.0, '#d97706');
  insertTpl.run('Ca Chiều - Tối', '14:00', '21:00', 30, 1.0, '#7c3aed');

  const today = new Date();
  const todayStr = formatDate(today);
  const yesterdayStr = formatDate(addDays(today, -1));
  const twoDaysAgoStr = formatDate(addDays(today, -2));
  const threeDaysAgoStr = formatDate(addDays(today, -3));
  const tomorrowStr = formatDate(addDays(today, 1));

  // 4. Shifts (Today, Tomorrow, and past days + Open shift)
  const insertShift = db.prepare(`
    INSERT INTO shifts (shift_date, template_id, user_id, title, start_time, end_time, break_minutes, multiplier, status, notes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  // Past & Today assigned shifts
  insertShift.run(twoDaysAgoStr, 2, 2, 'Ca Hành Chính Bếp', '06:00', '14:30', 30, 1.0, 'completed', 'Ngày thỏa thuận');
  insertShift.run(yesterdayStr, 2, 2, 'Ca Hành Chính Bếp', '06:00', '14:30', 30, 1.0, 'completed', 'Ngày thỏa thuận');
  insertShift.run(yesterdayStr, 3, 5, 'Ca Trưa Cao Điểm', '10:30', '14:30', 0, 1.0, 'completed', 'Quầy cơm bệnh nhân');
  insertShift.run(yesterdayStr, 4, 6, 'Ca Chiều - Tối', '14:00', '21:00', 30, 1.0, 'completed', 'Quầy thu ngân tối');

  // Today's shifts
  insertShift.run(todayStr, 2, 2, 'Ca Hành Chính Bếp', '06:00', '14:30', 30, 1.0, 'scheduled', 'Nấu ăn sáng & trưa');
  insertShift.run(todayStr, 2, 3, 'Ca Hành Chính Bếp', '06:00', '14:30', 30, 1.0, 'scheduled', 'Sơ chế thực phẩm');
  insertShift.run(todayStr, 1, 5, 'Ca Sáng Sớm', '05:30', '11:30', 0, 1.2, 'scheduled', 'Phục vụ cháo & phở sáng');
  insertShift.run(todayStr, 4, 6, 'Ca Chiều - Tối', '14:00', '21:00', 30, 1.0, 'scheduled', 'Thu ngân chiều tối');
  insertShift.run(todayStr, 3, null, 'Ca Trưa Cao Điểm (Cần gấp)', '10:30', '14:30', 0, 1.0, 'open', 'Cần thêm 1 part-time phát khay cơm trưa');

  // Tomorrow's shifts
  insertShift.run(tomorrowStr, 2, 2, 'Ca Hành Chính Bếp', '06:00', '14:30', 30, 1.0, 'scheduled', '');
  insertShift.run(tomorrowStr, 1, 5, 'Ca Sáng Sớm', '05:30', '11:30', 0, 1.2, 'scheduled', '');
  insertShift.run(tomorrowStr, 4, 6, 'Ca Chiều - Tối', '14:00', '21:00', 30, 1.0, 'scheduled', '');
  insertShift.run(tomorrowStr, 3, null, 'Ca Trưa Cao Điểm (Ca trống)', '10:30', '14:30', 0, 1.0, 'open', 'Bệnh viện có lịch khám đông ngày mai');

  // 5. Attendance Records (Completed past days + Active working today)
  const insertAtt = db.prepare(`
    INSERT INTO attendance_records (
      user_id, work_date, shift_id, check_in_at, check_out_at, check_in_method, check_out_method,
      break_minutes, multiplier, raw_minutes, payable_minutes, day_credit, estimated_pay, meal_allowance,
      calculation_breakdown, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const mkIso = (dateStr, hm) => `${dateStr}T${hm}:00`;

  // NV01 (Cô Hoa - Lương tháng) 3 days ago, 2 days ago, yesterday
  insertAtt.run(
    2, threeDaysAgoStr, null, mkIso(threeDaysAgoStr, '05:58'), mkIso(threeDaysAgoStr, '14:32'),
    'kiosk_pin', 'kiosk_pin', 30, 1.0, 514, 480, 1.0, 0, 25000,
    JSON.stringify({
      type: 'monthly_agreed',
      formula: 'Làm thực tế 8.07h (>= ngưỡng 7.0h) => Đủ 1.0 ngày công thỏa thuận + 25.000đ cơm ca',
      rawHours: 8.57,
      netHours: 8.07,
    }),
    'completed'
  );
  insertAtt.run(
    2, twoDaysAgoStr, 1, mkIso(twoDaysAgoStr, '06:02'), mkIso(twoDaysAgoStr, '14:30'),
    'kiosk_pin', 'kiosk_pin', 30, 1.0, 508, 465, 1.0, 0, 25000,
    JSON.stringify({
      type: 'monthly_agreed',
      formula: 'Vào 06:02 (trong ân hạn 5 phút), tổng trừ nghỉ 7.97h (>= 7.0h) => Đủ 1.0 ngày công + 25.000đ cơm ca',
      rawHours: 8.47,
      netHours: 7.97,
    }),
    'completed'
  );
  insertAtt.run(
    2, yesterdayStr, 2, mkIso(yesterdayStr, '06:00'), mkIso(yesterdayStr, '14:35'),
    'kiosk_pin', 'kiosk_pin', 30, 1.0, 515, 480, 1.0, 0, 25000,
    JSON.stringify({
      type: 'monthly_agreed',
      formula: 'Tổng trừ nghỉ 8.08h (>= 7.0h) => Đủ 1.0 ngày công + 25.000đ cơm ca',
      rawHours: 8.58,
      netHours: 8.08,
    }),
    'completed'
  );

  // NV02 (Anh Hùng - Lương tháng) yesterday
  insertAtt.run(
    3, yesterdayStr, null, mkIso(yesterdayStr, '06:05'), mkIso(yesterdayStr, '14:30'),
    'qr_dynamic', 'qr_dynamic', 30, 1.0, 505, 465, 1.0, 0, 25000,
    JSON.stringify({
      type: 'monthly_agreed',
      formula: 'Tổng trừ nghỉ 7.92h (>= 7.0h) => Đủ 1.0 ngày công + 25.000đ cơm ca',
      rawHours: 8.42,
      netHours: 7.92,
    }),
    'completed'
  );

  // PT01 (Bảo An - Part-time 28.000đ/h)
  insertAtt.run(
    5, twoDaysAgoStr, null, mkIso(twoDaysAgoStr, '05:30'), mkIso(twoDaysAgoStr, '11:32'),
    'qr_dynamic', 'qr_dynamic', 0, 1.2, 362, 360, 0, 201600, 25000,
    JSON.stringify({
      type: 'parttime_hourly',
      formula: '360 phút (6.00h) × 28.000đ × hệ số ca sáng 1.2 = 201.600đ + 25.000đ cơm ca',
      hourlyRate: 28000,
      multiplier: 1.2,
      payableHours: 6.0,
    }),
    'completed'
  );
  insertAtt.run(
    5, yesterdayStr, 3, mkIso(yesterdayStr, '10:30'), mkIso(yesterdayStr, '14:45'),
    'qr_dynamic', 'qr_dynamic', 0, 1.0, 255, 255, 0, 119000, 25000,
    JSON.stringify({
      type: 'parttime_hourly',
      formula: '255 phút (4.25h) × 28.000đ × hệ số 1.0 = 119.000đ + 25.000đ cơm ca',
      hourlyRate: 28000,
      multiplier: 1.0,
      payableHours: 4.25,
    }),
    'completed'
  );

  // PT02 (Thu Thảo - Part-time 30.000đ/h) yesterday
  insertAtt.run(
    6, yesterdayStr, 4, mkIso(yesterdayStr, '14:00'), mkIso(yesterdayStr, '21:00'),
    'qr_dynamic', 'manual_correction', 30, 1.0, 420, 390, 0, 195000, 25000,
    JSON.stringify({
      type: 'parttime_hourly',
      formula: '390 phút (6.50h sau trừ 30p nghỉ) × 30.000đ × hệ số 1.0 = 195.000đ + 25.000đ cơm ca',
      hourlyRate: 30000,
      multiplier: 1.0,
      payableHours: 6.5,
    }),
    'completed'
  );

  // Active check-ins today so user sees live working board immediately
  insertAtt.run(
    2, todayStr, 5, mkIso(todayStr, '05:59'), null,
    'kiosk_pin', null, 30, 1.0, 0, 0, 0, 0, 0,
    JSON.stringify({ note: 'Đang trong ca làm việc' }),
    'working'
  );
  insertAtt.run(
    5, todayStr, 7, mkIso(todayStr, '05:31'), null,
    'qr_dynamic', null, 0, 1.2, 0, 0, 0, 0, 0,
    JSON.stringify({ note: 'Đang trong ca sáng sớm (hệ số 1.2x)' }),
    'working'
  );

  // 6. Correction Request sample
  db.prepare(`
    INSERT INTO correction_requests (user_id, attendance_id, work_date, request_type, requested_check_in, requested_check_out, reason, evidence_note, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    7, null, yesterdayStr, 'forgot_checkin',
    mkIso(yesterdayStr, '17:00'), mkIso(yesterdayStr, '21:30'),
    'Tay đang ướt rửa chén ca tối nên quên quét mã lúc vào ca',
    'Cô Hoa bếp trưởng xác nhận có mặt từ 17h00',
    'pending'
  );

  // 7. Shift Swap sample
  db.prepare(`
    INSERT INTO shift_swaps (shift_id, from_user_id, to_user_id, reason, status, peer_accepted_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    11, 5, 7,
    'Sáng mai có lịch thi ở trường đại học, nhờ Nam trực thay ca sáng sớm',
    'pending_manager',
    new Date().toISOString()
  );

  // 8. Audit Logs (Transparent history)
  const insertLog = db.prepare(`
    INSERT INTO audit_logs (target_type, target_id, affected_user_id, actor_id, actor_name, action, old_value, new_value, reason)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  insertLog.run(
    'attendance', 7, 6, 1, 'Nguyễn Minh Tâm',
    'Chỉnh sửa giờ Check-out',
    JSON.stringify({ check_out_at: null }),
    JSON.stringify({ check_out_at: mkIso(yesterdayStr, '21:00') }),
    'Nhân viên Thu Thảo báo quên quét QR lúc đóng quầy tối, đã đối chiếu camera quầy thu ngân'
  );
  insertLog.run(
    'shift_swap', 1, 5, 5, 'Trần Bảo An',
    'Gửi yêu cầu nhường ca',
    JSON.stringify({ assigned_to: 'Trần Bảo An' }),
    JSON.stringify({ requested_to: 'Võ Hoàng Nam' }),
    'Có lịch thi ở trường, Nam đã đồng ý nhận thay và chờ quản lý duyệt'
  );
}
