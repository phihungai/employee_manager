import express from 'express';
import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { db, hashPin, initSchema, seedIfEmpty } from './db.js';
import { computeAttendanceMetrics, getPoliciesMap, writeAuditLog } from './calculator.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;
const AUTH_SECRET = process.env.AUTH_SECRET || 'canteen-hospital-transparent-secret-2026';
const QR_SECRET = process.env.QR_SECRET || 'canteen-qr-dynamic-secret-2026';

initSchema();
seedIfEmpty();

const app = express();
app.use(express.json({ limit: '5mb' }));

// ---------- Auth Helpers ----------
function signToken(payload) {
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', AUTH_SECRET).update(data).digest('base64url');
  return `${data}.${sig}`;
}

function verifyToken(token) {
  if (!token || !token.includes('.')) return null;
  const [data, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', AUTH_SECRET).update(data).digest('base64url');
  if (sig !== expected) return null;
  try {
    return JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

function sanitizeUser(u) {
  if (!u) return null;
  const { pin_hash, ...rest } = u;
  return {
    ...rest,
    agreed_weekdays: (() => {
      try {
        return JSON.parse(u.agreed_weekdays || '[]');
      } catch {
        return [];
      }
    })(),
  };
}

function requireAuth(req, res, next) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  const decoded = verifyToken(token);
  if (!decoded) {
    return res.status(401).json({ error: 'Vui lòng đăng nhập lại.' });
  }
  const user = db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(decoded.userId);
  if (!user) {
    return res.status(401).json({ error: 'Tài khoản không tồn tại hoặc đã khóa.' });
  }
  req.user = sanitizeUser(user);
  next();
}

function requireManager(req, res, next) {
  if (req.user.role !== 'manager') {
    return res.status(403).json({ error: 'Chỉ quản lý căn tin mới có quyền thực hiện thao tác này.' });
  }
  next();
}

// ---------- Dynamic QR Helpers ----------
function getQrWindowSeconds() {
  const policies = getPoliciesMap();
  return Math.max(10, Number(policies.qr_refresh_seconds || 20));
}

function makeQrToken(tick) {
  const payload = `CANTEEN-QR:${tick}`;
  const sig = crypto.createHmac('sha256', QR_SECRET).update(payload).digest('hex').slice(0, 16);
  return `${tick}.${sig}`;
}

function validateQrToken(qrToken) {
  if (!qrToken || typeof qrToken !== 'string' || !qrToken.includes('.')) return false;
  const [tickStr, sig] = qrToken.split('.');
  const tick = Number(tickStr);
  if (!Number.isFinite(tick)) return false;
  const windowSec = getQrWindowSeconds();
  const currentTick = Math.floor(Date.now() / 1000 / windowSec);
  // Allow current tick and 1 previous tick for network/camera boundary tolerance
  if (tick !== currentTick && tick !== currentTick - 1) return false;
  const expected = makeQrToken(tick).split('.')[1];
  return sig === expected;
}

// ---------- Date & Shift Helpers ----------
function localDateStr(date = new Date()) {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function findMatchingShift(userId, workDate) {
  return db
    .prepare(
      `SELECT * FROM shifts WHERE user_id = ? AND shift_date = ? AND status IN ('scheduled', 'completed') ORDER BY start_time ASC LIMIT 1`
    )
    .get(userId, workDate);
}

function performPunch({ user, method, photo = null }) {
  const now = new Date();
  const nowIso = now.toISOString();
  const today = localDateStr(now);

  // Check if user currently has an active 'working' session
  const openAtt = db
    .prepare(`SELECT * FROM attendance_records WHERE user_id = ? AND status = 'working' ORDER BY id DESC LIMIT 1`)
    .get(user.id);

  if (!openAtt) {
    // CHECK-IN
    const shift = findMatchingShift(user.id, today);
    const breakMinutes = shift ? Number(shift.break_minutes || 0) : user.employment_type === 'monthly_agreed' ? 30 : 0;
    const multiplier = shift ? Number(shift.multiplier || 1.0) : 1.0;

    const info = db
      .prepare(
        `INSERT INTO attendance_records (
          user_id, work_date, shift_id, check_in_at, check_in_method, check_in_photo,
          break_minutes, multiplier, calculation_breakdown, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'working')`
      )
      .run(
        user.id,
        today,
        shift ? shift.id : null,
        nowIso,
        method,
        photo,
        breakMinutes,
        multiplier,
        JSON.stringify({
          note: shift
            ? `Đã vào ca: ${shift.title} (${shift.start_time} - ${shift.end_time}, hệ số ${multiplier}x)`
            : 'Đã ghi nhận giờ vào ca (ca linh hoạt)',
        })
      );

    const record = db.prepare('SELECT * FROM attendance_records WHERE id = ?').get(info.lastInsertRowid);
    writeAuditLog({
      targetType: 'attendance',
      targetId: record.id,
      affectedUserId: user.id,
      actor: user,
      action: 'Chấm công vào ca (Check-in)',
      oldValue: null,
      newValue: { check_in_at: nowIso, method, shift: shift?.title || null },
      reason: method === 'qr_dynamic' ? 'Quét mã QR động tại quầy căn tin' : 'Chấm công Kiosk PIN + ảnh tại quầy',
    });

    return { action: 'check_in', record };
  } else {
    // CHECK-OUT
    const metrics = computeAttendanceMetrics({
      user,
      checkInAt: openAtt.check_in_at,
      checkOutAt: nowIso,
      breakMinutes: openAtt.break_minutes,
      multiplier: openAtt.multiplier,
    });

    db.prepare(
      `UPDATE attendance_records
       SET check_out_at = ?, check_out_method = ?, check_out_photo = ?,
           raw_minutes = ?, payable_minutes = ?, day_credit = ?, estimated_pay = ?,
           meal_allowance = ?, calculation_breakdown = ?, status = 'completed', updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`
    ).run(
      nowIso,
      method,
      photo,
      metrics.rawMinutes,
      metrics.payableMinutes,
      metrics.dayCredit,
      metrics.estimatedPay,
      metrics.mealAllowance,
      JSON.stringify(metrics.breakdown),
      openAtt.id
    );

    if (openAtt.shift_id) {
      db.prepare(`UPDATE shifts SET status = 'completed' WHERE id = ?`).run(openAtt.shift_id);
    }

    const updated = db.prepare('SELECT * FROM attendance_records WHERE id = ?').get(openAtt.id);
    writeAuditLog({
      targetType: 'attendance',
      targetId: updated.id,
      affectedUserId: user.id,
      actor: user,
      action: 'Chấm công ra ca (Check-out)',
      oldValue: { status: 'working' },
      newValue: {
        check_out_at: nowIso,
        method,
        payable_minutes: metrics.payableMinutes,
        day_credit: metrics.dayCredit,
        estimated_pay: metrics.estimatedPay,
      },
      reason: method === 'qr_dynamic' ? 'Quét mã QR động lúc tan ca' : 'Chấm công Kiosk PIN + ảnh lúc tan ca',
    });

    return { action: 'check_out', record: updated };
  }
}

// ---------- Routes: Health & Demo Accounts ----------
app.get('/api/health', (req, res) => {
  res.json({ ok: true, time: new Date().toISOString() });
});

app.get('/api/demo-accounts', (req, res) => {
  const users = db
    .prepare(
      `SELECT id, code, full_name, role, employment_type, position, hourly_rate, monthly_salary, agreed_days_per_month
       FROM users WHERE active = 1 ORDER BY role ASC, id ASC`
    )
    .all();
  const hints = {
    QL01: '9999',
    NV01: '1111',
    NV02: '2222',
    NV03: '3333',
    PT01: '4444',
    PT02: '5555',
    PT03: '6666',
  };
  res.json(users.map((u) => ({ ...u, demo_pin: hints[u.code] || '1234' })));
});

// ---------- Routes: Auth ----------
app.post('/api/auth/login', (req, res) => {
  const { code, pin } = req.body || {};
  if (!code || !pin) {
    return res.status(400).json({ error: 'Vui lòng nhập mã nhân viên và mã PIN.' });
  }
  const user = db
    .prepare('SELECT * FROM users WHERE UPPER(code) = UPPER(?) AND active = 1')
    .get(String(code).trim());
  if (!user || user.pin_hash !== hashPin(String(pin).trim())) {
    return res.status(401).json({ error: 'Mã nhân viên hoặc mã PIN không đúng.' });
  }
  const token = signToken({ userId: user.id, role: user.role });
  res.json({ token, user: sanitizeUser(user) });
});

app.get('/api/auth/me', requireAuth, (req, res) => {
  res.json({ user: req.user });
});

// ---------- Routes: Kiosk (Counter Screen: Dynamic QR + PIN Selfie) ----------
app.get('/api/kiosk/qr', async (req, res) => {
  const windowSec = getQrWindowSeconds();
  const nowSec = Math.floor(Date.now() / 1000);
  const currentTick = Math.floor(nowSec / windowSec);
  const expiresInSeconds = windowSec - (nowSec % windowSec);
  const qrToken = makeQrToken(currentTick);

  try {
    const qrDataUrl = await QRCode.toDataURL(qrToken, {
      width: 280,
      margin: 2,
      color: { dark: '#0f172a', light: '#ffffff' },
    });
    res.json({
      qrToken,
      qrDataUrl,
      expiresInSeconds,
      validSeconds: windowSec,
      serverTime: new Date().toISOString(),
    });
  } catch (err) {
    res.status(500).json({ error: 'Không thể tạo mã QR.' });
  }
});

app.get('/api/kiosk/state', (req, res) => {
  const staff = db
    .prepare(
      `SELECT id, code, full_name, role, employment_type, position
       FROM users WHERE active = 1 ORDER BY employment_type ASC, full_name ASC`
    )
    .all();

  const working = db
    .prepare(
      `SELECT a.id, a.user_id, a.check_in_at, a.check_in_method, a.check_in_photo, a.multiplier,
              u.code, u.full_name, u.position, u.employment_type
       FROM attendance_records a
       JOIN users u ON u.id = a.user_id
       WHERE a.status = 'working'
       ORDER BY a.check_in_at DESC`
    )
    .all();

  res.json({ staff, working, serverTime: new Date().toISOString() });
});

app.post('/api/kiosk/punch', (req, res) => {
  const { userId, code, pin, photo } = req.body || {};
  if ((!userId && !code) || !pin) {
    return res.status(400).json({ error: 'Vui lòng chọn nhân viên và nhập mã PIN.' });
  }

  const user = userId
    ? db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(Number(userId))
    : db.prepare('SELECT * FROM users WHERE UPPER(code) = UPPER(?) AND active = 1').get(String(code).trim());

  if (!user || user.pin_hash !== hashPin(String(pin).trim())) {
    return res.status(401).json({ error: 'Mã PIN không chính xác.' });
  }

  const result = performPunch({ user, method: 'kiosk_pin', photo: photo || null });
  res.json({
    action: result.action,
    user: sanitizeUser(user),
    record: {
      ...result.record,
      calculation_breakdown: JSON.parse(result.record.calculation_breakdown || '{}'),
    },
  });
});

// ---------- Routes: Staff Mobile QR Punch ----------
app.post('/api/attendance/qr-punch', requireAuth, (req, res) => {
  const { qrToken } = req.body || {};
  if (!validateQrToken(qrToken)) {
    return res.status(400).json({
      error: 'Mã QR đã hết hạn hoặc không hợp lệ. Vui lòng quét mã QR mới nhất trên màn hình quầy căn tin.',
    });
  }
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  const result = performPunch({ user, method: 'qr_dynamic' });
  res.json({
    action: result.action,
    record: {
      ...result.record,
      calculation_breakdown: JSON.parse(result.record.calculation_breakdown || '{}'),
    },
  });
});

// ---------- Routes: Attendance & Transparent Editing ----------
app.get('/api/attendance', requireAuth, (req, res) => {
  const { month, userId, date } = req.query;
  const conditions = [];
  const params = [];

  if (req.user.role !== 'manager') {
    conditions.push('a.user_id = ?');
    params.push(req.user.id);
  } else if (userId) {
    conditions.push('a.user_id = ?');
    params.push(Number(userId));
  }

  if (month) {
    conditions.push("strftime('%Y-%m', a.work_date) = ?");
    params.push(month);
  }
  if (date) {
    conditions.push('a.work_date = ?');
    params.push(date);
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const rows = db
    .prepare(
      `SELECT a.*, u.code, u.full_name, u.position, u.employment_type, u.hourly_rate, u.monthly_salary, u.agreed_days_per_month
       FROM attendance_records a
       JOIN users u ON u.id = a.user_id
       ${where}
       ORDER BY a.work_date DESC, a.check_in_at DESC`
    )
    .all(...params);

  const formatted = rows.map((r) => ({
    ...r,
    calculation_breakdown: (() => {
      try {
        return JSON.parse(r.calculation_breakdown || '{}');
      } catch {
        return {};
      }
    })(),
  }));

  res.json(formatted);
});

app.patch('/api/attendance/:id', requireAuth, requireManager, (req, res) => {
  const id = Number(req.params.id);
  const { check_in_at, check_out_at, break_minutes, multiplier, reason } = req.body || {};

  if (!reason || !String(reason).trim()) {
    return res.status(400).json({ error: 'Để đảm bảo minh bạch, quản lý bắt buộc phải nhập lý do khi chỉnh sửa công.' });
  }

  const existing = db.prepare('SELECT * FROM attendance_records WHERE id = ?').get(id);
  if (!existing) {
    return res.status(404).json({ error: 'Không tìm thấy bản ghi chấm công.' });
  }
  const targetUser = db.prepare('SELECT * FROM users WHERE id = ?').get(existing.user_id);

  const newIn = check_in_at || existing.check_in_at;
  const newOut = check_out_at !== undefined ? check_out_at : existing.check_out_at;
  const newBreak = break_minutes !== undefined ? Number(break_minutes) : existing.break_minutes;
  const newMult = multiplier !== undefined ? Number(multiplier) : existing.multiplier;

  if (newOut) {
    const metrics = computeAttendanceMetrics({
      user: targetUser,
      checkInAt: newIn,
      checkOutAt: newOut,
      breakMinutes: newBreak,
      multiplier: newMult,
    });

    db.prepare(
      `UPDATE attendance_records
       SET check_in_at = ?, check_out_at = ?, check_out_method = COALESCE(check_out_method, 'manual_correction'),
           break_minutes = ?, multiplier = ?, raw_minutes = ?, payable_minutes = ?,
           day_credit = ?, estimated_pay = ?, meal_allowance = ?, calculation_breakdown = ?,
           status = 'completed', updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`
    ).run(
      newIn,
      newOut,
      newBreak,
      newMult,
      metrics.rawMinutes,
      metrics.payableMinutes,
      metrics.dayCredit,
      metrics.estimatedPay,
      metrics.mealAllowance,
      JSON.stringify(metrics.breakdown),
      id
    );
  } else {
    db.prepare(
      `UPDATE attendance_records
       SET check_in_at = ?, break_minutes = ?, multiplier = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`
    ).run(newIn, newBreak, newMult, id);
  }

  const updated = db.prepare('SELECT * FROM attendance_records WHERE id = ?').get(id);
  writeAuditLog({
    targetType: 'attendance',
    targetId: id,
    affectedUserId: existing.user_id,
    actor: req.user,
    action: 'Quản lý chỉnh sửa giờ công',
    oldValue: {
      check_in_at: existing.check_in_at,
      check_out_at: existing.check_out_at,
      break_minutes: existing.break_minutes,
      multiplier: existing.multiplier,
      day_credit: existing.day_credit,
      estimated_pay: existing.estimated_pay,
    },
    newValue: {
      check_in_at: updated.check_in_at,
      check_out_at: updated.check_out_at,
      break_minutes: updated.break_minutes,
      multiplier: updated.multiplier,
      day_credit: updated.day_credit,
      estimated_pay: updated.estimated_pay,
    },
    reason: String(reason).trim(),
  });

  res.json({
    ...updated,
    calculation_breakdown: JSON.parse(updated.calculation_breakdown || '{}'),
  });
});

// ---------- Routes: Shifts, Open Shifts & Swaps ----------
app.get('/api/shift-templates', requireAuth, (req, res) => {
  res.json(db.prepare('SELECT * FROM shift_templates ORDER BY start_time ASC').all());
});

app.get('/api/shifts', requireAuth, (req, res) => {
  const { from, to } = req.query;
  const conditions = [];
  const params = [];
  if (from) {
    conditions.push('s.shift_date >= ?');
    params.push(from);
  }
  if (to) {
    conditions.push('s.shift_date <= ?');
    params.push(to);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const rows = db
    .prepare(
      `SELECT s.*, u.code as user_code, u.full_name as user_name, u.employment_type, u.position,
              t.color as template_color
       FROM shifts s
       LEFT JOIN users u ON u.id = s.user_id
       LEFT JOIN shift_templates t ON t.id = s.template_id
       ${where}
       ORDER BY s.shift_date ASC, s.start_time ASC`
    )
    .all(...params);
  res.json(rows);
});

app.post('/api/shifts', requireAuth, requireManager, (req, res) => {
  const { shift_date, template_id, user_id, title, start_time, end_time, break_minutes, multiplier, notes } =
    req.body || {};
  if (!shift_date || !title || !start_time || !end_time) {
    return res.status(400).json({ error: 'Vui lòng nhập đầy đủ ngày và khung giờ ca làm.' });
  }
  const status = user_id ? 'scheduled' : 'open';
  const info = db
    .prepare(
      `INSERT INTO shifts (shift_date, template_id, user_id, title, start_time, end_time, break_minutes, multiplier, status, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      shift_date,
      template_id || null,
      user_id ? Number(user_id) : null,
      title,
      start_time,
      end_time,
      Number(break_minutes || 0),
      Number(multiplier || 1.0),
      status,
      notes || ''
    );

  const created = db.prepare('SELECT * FROM shifts WHERE id = ?').get(info.lastInsertRowid);
  writeAuditLog({
    targetType: 'shift',
    targetId: created.id,
    affectedUserId: created.user_id,
    actor: req.user,
    action: created.user_id ? 'Phân ca làm việc' : 'Đăng ca trống cần gấp (Open Shift)',
    oldValue: null,
    newValue: { shift_date, title, start_time, end_time, user_id: created.user_id },
    reason: notes || 'Sắp xếp lịch phục vụ căn tin',
  });

  res.status(201).json(created);
});

app.post('/api/shifts/:id/claim', requireAuth, (req, res) => {
  const id = Number(req.params.id);
  const shift = db.prepare('SELECT * FROM shifts WHERE id = ?').get(id);
  if (!shift) return res.status(404).json({ error: 'Không tìm thấy ca làm.' });
  if (shift.status !== 'open' || shift.user_id) {
    return res.status(400).json({ error: 'Ca này đã có người nhận rồi.' });
  }

  db.prepare(`UPDATE shifts SET user_id = ?, status = 'scheduled' WHERE id = ?`).run(req.user.id, id);
  writeAuditLog({
    targetType: 'shift',
    targetId: id,
    affectedUserId: req.user.id,
    actor: req.user,
    action: 'Nhận ca trống (Open Shift)',
    oldValue: { status: 'open', user_id: null },
    newValue: { status: 'scheduled', user_id: req.user.id },
    reason: `${req.user.full_name} chủ động đăng ký nhận ca cần gấp`,
  });

  res.json(db.prepare('SELECT * FROM shifts WHERE id = ?').get(id));
});

// Shift Swaps
app.get('/api/swaps', requireAuth, (req, res) => {
  const rows = db
    .prepare(
      `SELECT sw.*, s.shift_date, s.title as shift_title, s.start_time, s.end_time,
              uf.full_name as from_name, uf.code as from_code,
              ut.full_name as to_name, ut.code as to_code,
              ur.full_name as reviewer_name
       FROM shift_swaps sw
       JOIN shifts s ON s.id = sw.shift_id
       JOIN users uf ON uf.id = sw.from_user_id
       LEFT JOIN users ut ON ut.id = sw.to_user_id
       LEFT JOIN users ur ON ur.id = sw.reviewed_by
       ORDER BY sw.created_at DESC`
    )
    .all();
  res.json(rows);
});

app.post('/api/swaps', requireAuth, (req, res) => {
  const { shift_id, to_user_id, reason } = req.body || {};
  if (!shift_id || !reason) {
    return res.status(400).json({ error: 'Vui lòng chọn ca muốn đổi và nhập lý do.' });
  }
  const shift = db.prepare('SELECT * FROM shifts WHERE id = ?').get(Number(shift_id));
  if (!shift || shift.user_id !== req.user.id) {
    return res.status(400).json({ error: 'Bạn chỉ có thể nhường/đổi ca đang được phân cho mình.' });
  }
  const info = db
    .prepare(
      `INSERT INTO shift_swaps (shift_id, from_user_id, to_user_id, reason, status)
       VALUES (?, ?, ?, ?, 'pending_peer')`
    )
    .run(shift.id, req.user.id, to_user_id ? Number(to_user_id) : null, String(reason).trim());

  writeAuditLog({
    targetType: 'shift_swap',
    targetId: info.lastInsertRowid,
    affectedUserId: req.user.id,
    actor: req.user,
    action: 'Tạo yêu cầu nhường / đổi ca',
    oldValue: { shift_id: shift.id, user_id: req.user.id },
    newValue: { to_user_id: to_user_id ? Number(to_user_id) : 'Bất kỳ ai rảnh' },
    reason: String(reason).trim(),
  });

  res.status(201).json(db.prepare('SELECT * FROM shift_swaps WHERE id = ?').get(info.lastInsertRowid));
});

app.post('/api/swaps/:id/peer-accept', requireAuth, (req, res) => {
  const id = Number(req.params.id);
  const sw = db.prepare('SELECT * FROM shift_swaps WHERE id = ?').get(id);
  if (!sw) return res.status(404).json({ error: 'Không tìm thấy yêu cầu đổi ca.' });
  if (sw.status !== 'pending_peer') {
    return res.status(400).json({ error: 'Yêu cầu này không ở trạng thái chờ người nhận.' });
  }
  if (sw.from_user_id === req.user.id) {
    return res.status(400).json({ error: 'Không thể tự nhận ca của chính mình.' });
  }
  if (sw.to_user_id && sw.to_user_id !== req.user.id) {
    return res.status(403).json({ error: 'Yêu cầu đổi ca này được chỉ định cho nhân viên khác.' });
  }

  db.prepare(
    `UPDATE shift_swaps SET to_user_id = ?, status = 'pending_manager', peer_accepted_at = CURRENT_TIMESTAMP WHERE id = ?`
  ).run(req.user.id, id);

  writeAuditLog({
    targetType: 'shift_swap',
    targetId: id,
    affectedUserId: sw.from_user_id,
    actor: req.user,
    action: 'Đồng nghiệp xác nhận nhận ca thay',
    oldValue: { status: 'pending_peer' },
    newValue: { status: 'pending_manager', to_user_id: req.user.id },
    reason: `${req.user.full_name} đồng ý nhận ca thay, chờ quản lý duyệt`,
  });

  res.json(db.prepare('SELECT * FROM shift_swaps WHERE id = ?').get(id));
});

app.post('/api/swaps/:id/review', requireAuth, requireManager, (req, res) => {
  const id = Number(req.params.id);
  const { decision, review_note } = req.body || {};
  const sw = db.prepare('SELECT * FROM shift_swaps WHERE id = ?').get(id);
  if (!sw) return res.status(404).json({ error: 'Không tìm thấy yêu cầu đổi ca.' });
  if (!['approved', 'rejected'].includes(decision)) {
    return res.status(400).json({ error: 'Quyết định không hợp lệ.' });
  }
  if (decision === 'rejected' && (!review_note || !String(review_note).trim())) {
    return res.status(400).json({ error: 'Khi từ chối, bắt buộc phải ghi lý do để nhân viên biết.' });
  }
  if (decision === 'approved' && !sw.to_user_id) {
    return res.status(400).json({ error: 'Chưa có nhân viên nhận ca thay.' });
  }

  db.prepare(
    `UPDATE shift_swaps SET status = ?, reviewed_by = ?, review_note = ?, reviewed_at = CURRENT_TIMESTAMP WHERE id = ?`
  ).run(decision, req.user.id, review_note || '', id);

  if (decision === 'approved') {
    db.prepare(`UPDATE shifts SET user_id = ? WHERE id = ?`).run(sw.to_user_id, sw.shift_id);
  }

  writeAuditLog({
    targetType: 'shift_swap',
    targetId: id,
    affectedUserId: sw.from_user_id,
    actor: req.user,
    action: decision === 'approved' ? 'Duyệt đổi ca & chuyển công' : 'Từ chối đổi ca',
    oldValue: { shift_user_id: sw.from_user_id, status: sw.status },
    newValue: {
      shift_user_id: decision === 'approved' ? sw.to_user_id : sw.from_user_id,
      status: decision,
    },
    reason: review_note || (decision === 'approved' ? 'Quản lý duyệt chuyển ca chính thức' : ''),
  });

  res.json(db.prepare('SELECT * FROM shift_swaps WHERE id = ?').get(id));
});

// ---------- Routes: Self-Service Correction Requests ----------
app.get('/api/corrections', requireAuth, (req, res) => {
  const where = req.user.role === 'manager' ? '' : 'WHERE c.user_id = ?';
  const params = req.user.role === 'manager' ? [] : [req.user.id];
  const rows = db
    .prepare(
      `SELECT c.*, u.code, u.full_name, u.employment_type, u.position,
              ur.full_name as reviewer_name
       FROM correction_requests c
       JOIN users u ON u.id = c.user_id
       LEFT JOIN users ur ON ur.id = c.reviewed_by
       ${where}
       ORDER BY c.created_at DESC`
    )
    .all(...params);
  res.json(rows);
});

app.post('/api/corrections', requireAuth, (req, res) => {
  const { attendance_id, work_date, request_type, requested_check_in, requested_check_out, reason, evidence_note } =
    req.body || {};
  if (!work_date || !request_type || !reason) {
    return res.status(400).json({ error: 'Vui lòng điền ngày công, loại yêu cầu và lý do giải trình.' });
  }
  const info = db
    .prepare(
      `INSERT INTO correction_requests (
        user_id, attendance_id, work_date, request_type, requested_check_in, requested_check_out, reason, evidence_note
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      req.user.id,
      attendance_id ? Number(attendance_id) : null,
      work_date,
      request_type,
      requested_check_in || null,
      requested_check_out || null,
      String(reason).trim(),
      evidence_note || ''
    );

  writeAuditLog({
    targetType: 'correction',
    targetId: info.lastInsertRowid,
    affectedUserId: req.user.id,
    actor: req.user,
    action: 'Gửi đơn giải trình / bổ sung công',
    oldValue: null,
    newValue: { work_date, request_type, requested_check_in, requested_check_out },
    reason: String(reason).trim(),
  });

  res.status(201).json(db.prepare('SELECT * FROM correction_requests WHERE id = ?').get(info.lastInsertRowid));
});

app.post('/api/corrections/:id/review', requireAuth, requireManager, (req, res) => {
  const id = Number(req.params.id);
  const { decision, review_note } = req.body || {};
  const corr = db.prepare('SELECT * FROM correction_requests WHERE id = ?').get(id);
  if (!corr) return res.status(404).json({ error: 'Không tìm thấy đơn giải trình.' });
  if (corr.status !== 'pending') return res.status(400).json({ error: 'Đơn này đã được xử lý rồi.' });
  if (!['approved', 'rejected'].includes(decision)) return res.status(400).json({ error: 'Quyết định không hợp lệ.' });
  if (decision === 'rejected' && (!review_note || !String(review_note).trim())) {
    return res.status(400).json({ error: 'Bắt buộc phải nhập lý do khi từ chối đơn giải trình.' });
  }

  db.prepare(
    `UPDATE correction_requests SET status = ?, reviewed_by = ?, review_note = ?, reviewed_at = CURRENT_TIMESTAMP WHERE id = ?`
  ).run(decision, req.user.id, review_note || '', id);

  if (decision === 'approved') {
    const targetUser = db.prepare('SELECT * FROM users WHERE id = ?').get(corr.user_id);

    if (corr.request_type === 'leave_agreed_day') {
      // Paid/approved leave day credit for monthly agreed staff if no record exists
      const info = db
        .prepare(
          `INSERT INTO attendance_records (
            user_id, work_date, check_in_at, check_out_at, check_in_method, check_out_method,
            break_minutes, multiplier, raw_minutes, payable_minutes, day_credit, estimated_pay,
            meal_allowance, calculation_breakdown, status
          ) VALUES (?, ?, ?, ?, 'manual_correction', 'manual_correction', 0, 1.0, 480, 480, 1.0, 0, 0, ?, 'completed')`
        )
        .run(
          targetUser.id,
          corr.work_date,
          `${corr.work_date}T08:00:00`,
          `${corr.work_date}T16:00:00`,
          JSON.stringify({
            type: 'monthly_agreed',
            formula: `Nghỉ phép / đổi ngày được duyệt (${corr.reason}) => Ghi nhận 1.0 ngày công thỏa thuận`,
          })
        );
      writeAuditLog({
        targetType: 'attendance',
        targetId: info.lastInsertRowid,
        affectedUserId: targetUser.id,
        actor: req.user,
        action: 'Duyệt đơn nghỉ / bù ngày thỏa thuận',
        oldValue: null,
        newValue: { work_date: corr.work_date, day_credit: 1.0 },
        reason: review_note || corr.reason,
      });
    } else if (corr.requested_check_in && corr.requested_check_out) {
      const shift = findMatchingShift(targetUser.id, corr.work_date);
      const breakMins = shift ? Number(shift.break_minutes || 0) : targetUser.employment_type === 'monthly_agreed' ? 30 : 0;
      const mult = shift ? Number(shift.multiplier || 1.0) : 1.0;

      const metrics = computeAttendanceMetrics({
        user: targetUser,
        checkInAt: corr.requested_check_in,
        checkOutAt: corr.requested_check_out,
        breakMinutes: breakMins,
        multiplier: mult,
      });

      if (corr.attendance_id) {
        db.prepare(
          `UPDATE attendance_records
           SET check_in_at = ?, check_out_at = ?, check_out_method = 'manual_correction',
               raw_minutes = ?, payable_minutes = ?, day_credit = ?, estimated_pay = ?,
               meal_allowance = ?, calculation_breakdown = ?, status = 'completed', updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`
        ).run(
          corr.requested_check_in,
          corr.requested_check_out,
          metrics.rawMinutes,
          metrics.payableMinutes,
          metrics.dayCredit,
          metrics.estimatedPay,
          metrics.mealAllowance,
          JSON.stringify(metrics.breakdown),
          corr.attendance_id
        );
      } else {
        db.prepare(
          `INSERT INTO attendance_records (
            user_id, work_date, shift_id, check_in_at, check_out_at, check_in_method, check_out_method,
            break_minutes, multiplier, raw_minutes, payable_minutes, day_credit, estimated_pay,
            meal_allowance, calculation_breakdown, status
          ) VALUES (?, ?, ?, ?, ?, 'manual_correction', 'manual_correction', ?, ?, ?, ?, ?, ?, ?, ?, 'completed')`
        ).run(
          targetUser.id,
          corr.work_date,
          shift ? shift.id : null,
          corr.requested_check_in,
          corr.requested_check_out,
          breakMins,
          mult,
          metrics.rawMinutes,
          metrics.payableMinutes,
          metrics.dayCredit,
          metrics.estimatedPay,
          metrics.mealAllowance,
          JSON.stringify(metrics.breakdown)
        );
      }
    }
  }

  writeAuditLog({
    targetType: 'correction',
    targetId: id,
    affectedUserId: corr.user_id,
    actor: req.user,
    action: decision === 'approved' ? 'Duyệt đơn giải trình công' : 'Từ chối đơn giải trình công',
    oldValue: { status: 'pending' },
    newValue: { status: decision },
    reason: review_note || (decision === 'approved' ? 'Đã xác nhận thông tin thực tế và cập nhật bảng công' : ''),
  });

  res.json(db.prepare('SELECT * FROM correction_requests WHERE id = ?').get(id));
});

// ---------- Routes: Payroll Summary, Two-Way Sign-off & CSV Export ----------
function buildMonthlySummary(month) {
  const users = db.prepare('SELECT * FROM users WHERE active = 1 ORDER BY employment_type ASC, id ASC').all();
  const summaries = users.map((u) => {
    const records = db
      .prepare(
        `SELECT * FROM attendance_records
         WHERE user_id = ? AND strftime('%Y-%m', work_date) = ? AND status = 'completed'`
      )
      .all(u.id, month);

    const totalMinutes = records.reduce((s, r) => s + Number(r.payable_minutes || 0), 0);
    const totalHours = Number((totalMinutes / 60).toFixed(2));
    const totalDayCredit = records.reduce((s, r) => s + Number(r.day_credit || 0), 0);
    const totalHourlyPay = records.reduce((s, r) => s + Number(r.estimated_pay || 0), 0);
    const totalMealAllowance = records.reduce((s, r) => s + Number(r.meal_allowance || 0), 0);

    let totalPay = 0;
    let formulaSummary = '';
    if (u.employment_type === 'monthly_agreed') {
      const agreedDays = Number(u.agreed_days_per_month || 26);
      const proratedSalary = agreedDays > 0 ? Math.round((u.monthly_salary / agreedDays) * totalDayCredit) : 0;
      totalPay = proratedSalary + totalMealAllowance;
      formulaSummary = `(${u.monthly_salary.toLocaleString('vi-VN')}đ / ${agreedDays} ngày thỏa thuận) × ${totalDayCredit} ngày = ${proratedSalary.toLocaleString('vi-VN')}đ + ${totalMealAllowance.toLocaleString('vi-VN')}đ cơm ca`;
    } else {
      totalPay = totalHourlyPay + totalMealAllowance;
      formulaSummary = `${totalHours}h tính công (gồm hệ số ca) = ${totalHourlyPay.toLocaleString('vi-VN')}đ + ${totalMealAllowance.toLocaleString('vi-VN')}đ cơm ca`;
    }

    const signoff = db
      .prepare(`SELECT * FROM timesheet_signoffs WHERE user_id = ? AND period_key = ? AND period_type = 'monthly'`)
      .get(u.id, month);

    return {
      user: sanitizeUser(u),
      month,
      shifts_completed: records.length,
      total_hours: totalHours,
      total_day_credit: totalDayCredit,
      total_hourly_pay: totalHourlyPay,
      total_meal_allowance: totalMealAllowance,
      total_pay: totalPay,
      formula_summary: formulaSummary,
      signoff: signoff || {
        user_id: u.id,
        period_key: month,
        period_type: 'monthly',
        employee_status: 'pending',
        employee_note: '',
        manager_locked: 0,
      },
    };
  });

  return summaries;
}

app.get('/api/payroll/summary', requireAuth, (req, res) => {
  const month = req.query.month || localDateStr().slice(0, 7);
  const all = buildMonthlySummary(month);
  if (req.user.role !== 'manager') {
    return res.json(all.filter((s) => s.user.id === req.user.id));
  }
  res.json(all);
});

app.post('/api/signoffs/employee', requireAuth, (req, res) => {
  const { month, status, note } = req.body || {};
  const periodKey = month || localDateStr().slice(0, 7);
  if (!['confirmed', 'disputed'].includes(status)) {
    return res.status(400).json({ error: 'Trạng thái xác nhận không hợp lệ.' });
  }
  if (status === 'disputed' && (!note || !String(note).trim())) {
    return res.status(400).json({ error: 'Vui lòng ghi rõ nội dung cần khiếu nại / đối soát lại.' });
  }

  const mine = buildMonthlySummary(periodKey).find((s) => s.user.id === req.user.id);
  const existing = db
    .prepare(`SELECT * FROM timesheet_signoffs WHERE user_id = ? AND period_key = ? AND period_type = 'monthly'`)
    .get(req.user.id, periodKey);

  if (existing && existing.manager_locked) {
    return res.status(400).json({ error: 'Kỳ công này đã được quản lý khóa sổ chốt lương.' });
  }

  db.prepare(
    `INSERT INTO timesheet_signoffs (user_id, period_key, period_type, total_days, total_hours, total_pay, employee_status, employee_note, employee_signed_at)
     VALUES (?, ?, 'monthly', ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT(user_id, period_key, period_type) DO UPDATE SET
       total_days = excluded.total_days,
       total_hours = excluded.total_hours,
       total_pay = excluded.total_pay,
       employee_status = excluded.employee_status,
       employee_note = excluded.employee_note,
       employee_signed_at = CURRENT_TIMESTAMP`
  ).run(
    req.user.id,
    periodKey,
    mine?.total_day_credit || 0,
    mine?.total_hours || 0,
    mine?.total_pay || 0,
    status,
    note || ''
  );

  writeAuditLog({
    targetType: 'signoff',
    targetId: req.user.id,
    affectedUserId: req.user.id,
    actor: req.user,
    action: status === 'confirmed' ? `Xác nhận đúng bảng công tháng ${periodKey}` : `Báo sai sót bảng công tháng ${periodKey}`,
    oldValue: existing ? { employee_status: existing.employee_status } : null,
    newValue: { employee_status: status, note: note || '' },
    reason: note || 'Nhân viên xác nhận đối chiếu bảng công minh bạch',
  });

  res.json({ ok: true });
});

app.post('/api/signoffs/lock', requireAuth, requireManager, (req, res) => {
  const { userId, month, locked } = req.body || {};
  const periodKey = month || localDateStr().slice(0, 7);
  const summary = buildMonthlySummary(periodKey).find((s) => s.user.id === Number(userId));
  if (!summary) return res.status(404).json({ error: 'Không tìm thấy nhân viên.' });

  db.prepare(
    `INSERT INTO timesheet_signoffs (user_id, period_key, period_type, total_days, total_hours, total_pay, manager_locked, manager_locked_at, manager_id)
     VALUES (?, ?, 'monthly', ?, ?, ?, ?, CURRENT_TIMESTAMP, ?)
     ON CONFLICT(user_id, period_key, period_type) DO UPDATE SET
       total_days = excluded.total_days,
       total_hours = excluded.total_hours,
       total_pay = excluded.total_pay,
       manager_locked = excluded.manager_locked,
       manager_locked_at = CURRENT_TIMESTAMP,
       manager_id = excluded.manager_id`
  ).run(
    Number(userId),
    periodKey,
    summary.total_day_credit,
    summary.total_hours,
    summary.total_pay,
    locked ? 1 : 0,
    req.user.id
  );

  writeAuditLog({
    targetType: 'signoff',
    targetId: Number(userId),
    affectedUserId: Number(userId),
    actor: req.user,
    action: locked ? `Khóa chốt công tháng ${periodKey}` : `Mở khóa bảng công tháng ${periodKey}`,
    oldValue: null,
    newValue: { locked: Boolean(locked), total_pay: summary.total_pay },
    reason: locked ? 'Chốt sổ chuyển thanh toán lương căn tin' : 'Mở khóa để điều chỉnh bổ sung',
  });

  res.json({ ok: true });
});

app.get('/api/payroll/export', requireAuth, requireManager, (req, res) => {
  const month = req.query.month || localDateStr().slice(0, 7);
  const rows = buildMonthlySummary(month);
  const header = [
    'Ma NV',
    'Ho ten',
    'Chuc vu',
    'Hinh thuc',
    'So ca',
    'Ngay cong thoa thuan',
    'Tong gio tinh cong',
    'Phu cap com ca (VND)',
    'Tong tam tinh (VND)',
    'Xac nhan NV',
    'Cong thuc minh bach',
  ];
  const escapeCsv = (val) => `"${String(val ?? '').replace(/"/g, '""')}"`;
  const lines = [
    header.map(escapeCsv).join(','),
    ...rows.map((r) =>
      [
        r.user.code,
        r.user.full_name,
        r.user.position,
        r.user.employment_type === 'monthly_agreed' ? 'Luong thang (ngay thoa thuan)' : 'Part-time (theo gio)',
        r.shifts_completed,
        r.user.employment_type === 'monthly_agreed' ? `${r.total_day_credit}/${r.user.agreed_days_per_month}` : '-',
        r.total_hours,
        r.total_meal_allowance,
        r.total_pay,
        r.signoff?.employee_status || 'pending',
        r.formula_summary,
      ]
        .map(escapeCsv)
        .join(',')
    ),
  ];

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="bang-cong-cantin-${month}.csv"`);
  res.send('\uFEFF' + lines.join('\r\n'));
});

// ---------- Routes: Policies & Audit Logs ----------
app.get('/api/policies', requireAuth, (req, res) => {
  res.json(db.prepare('SELECT * FROM policies ORDER BY key ASC').all());
});

app.put('/api/policies/:key', requireAuth, requireManager, (req, res) => {
  const { key } = req.params;
  const { value, reason } = req.body || {};
  if (value === undefined || !reason || !String(reason).trim()) {
    return res.status(400).json({ error: 'Vui lòng nhập giá trị mới và lý do thay đổi quy tắc.' });
  }
  const existing = db.prepare('SELECT * FROM policies WHERE key = ?').get(key);
  if (!existing) return res.status(404).json({ error: 'Không tìm thấy quy tắc.' });

  db.prepare('UPDATE policies SET value = ?, updated_at = CURRENT_TIMESTAMP WHERE key = ?').run(String(value), key);
  writeAuditLog({
    targetType: 'policy',
    targetId: 0,
    affectedUserId: null,
    actor: req.user,
    action: `Cập nhật quy tắc: ${existing.label}`,
    oldValue: { value: existing.value },
    newValue: { value: String(value) },
    reason: String(reason).trim(),
  });

  res.json(db.prepare('SELECT * FROM policies WHERE key = ?').get(key));
});

app.get('/api/audit-logs', requireAuth, (req, res) => {
  const where =
    req.user.role === 'manager'
      ? ''
      : 'WHERE l.affected_user_id = ? OR l.affected_user_id IS NULL';
  const params = req.user.role === 'manager' ? [] : [req.user.id];

  const rows = db
    .prepare(
      `SELECT l.*, u.full_name as affected_user_name, u.code as affected_user_code
       FROM audit_logs l
       LEFT JOIN users u ON u.id = l.affected_user_id
       ${where}
       ORDER BY l.id DESC LIMIT 120`
    )
    .all(...params);

  res.json(
    rows.map((r) => ({
      ...r,
      old_value: r.old_value ? JSON.parse(r.old_value) : null,
      new_value: r.new_value ? JSON.parse(r.new_value) : null,
    }))
  );
});

// ---------- Routes: Users Management ----------
app.get('/api/users', requireAuth, (req, res) => {
  const rows = db.prepare('SELECT * FROM users WHERE active = 1 ORDER BY role ASC, id ASC').all();
  res.json(rows.map(sanitizeUser));
});

app.post('/api/users', requireAuth, requireManager, (req, res) => {
  const {
    code,
    full_name,
    role = 'staff',
    employment_type,
    position,
    pin = '1234',
    monthly_salary = 0,
    agreed_days_per_month = 26,
    hourly_rate = 0,
    meal_allowance_per_shift = 25000,
  } = req.body || {};

  if (!code || !full_name || !employment_type || !position) {
    return res.status(400).json({ error: 'Vui lòng điền đủ Mã NV, Họ tên, Chức vụ và Hình thức lương.' });
  }

  try {
    const info = db
      .prepare(
        `INSERT INTO users (code, full_name, role, employment_type, position, pin_hash, monthly_salary, agreed_days_per_month, hourly_rate, meal_allowance_per_shift)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        String(code).trim().toUpperCase(),
        String(full_name).trim(),
        role,
        employment_type,
        String(position).trim(),
        hashPin(String(pin).trim()),
        Number(monthly_salary || 0),
        Number(agreed_days_per_month || 26),
        Number(hourly_rate || 0),
        Number(meal_allowance_per_shift || 25000)
      );

    const created = db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);
    writeAuditLog({
      targetType: 'user',
      targetId: created.id,
      affectedUserId: created.id,
      actor: req.user,
      action: 'Thêm nhân viên mới',
      oldValue: null,
      newValue: { code: created.code, full_name: created.full_name, employment_type },
      reason: 'Tuyển dụng / bổ sung nhân sự căn tin',
    });

    res.status(201).json(sanitizeUser(created));
  } catch (err) {
    res.status(400).json({ error: 'Mã nhân viên đã tồn tại hoặc dữ liệu không hợp lệ.' });
  }
});

// ---------- Serve Frontend Build ----------
const distDir = path.join(__dirname, '..', 'dist');
if (fs.existsSync(distDir)) {
  app.use(express.static(distDir));
  app.get('/{*splat}', (req, res) => {
    res.sendFile(path.join(distDir, 'index.html'));
  });
}

app.listen(PORT, () => {
  console.log(`Canteen Timekeeping Server running at http://localhost:${PORT}`);
});
