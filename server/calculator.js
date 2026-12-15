import { db } from './db.js';

export function getPoliciesMap() {
  const rows = db.prepare('SELECT key, value FROM policies').all();
  const map = {};
  for (const r of rows) {
    map[r.key] = r.value;
  }
  return map;
}

/**
 * Transparent time & pay calculator for both:
 * 1) monthly_agreed: counts full day (1.0), half day (0.5), or 0 based on public thresholds.
 * 2) parttime_hourly: computes net minutes (after break), rounds down to public block (e.g. 15m),
 *    applies shift multiplier, and adds meal allowance if net >= 4 hours.
 */
export function computeAttendanceMetrics({ user, checkInAt, checkOutAt, breakMinutes = 0, multiplier = 1.0 }) {
  const policies = getPoliciesMap();
  const roundingBlock = Math.max(1, Number(policies.rounding_block_minutes || 15));
  const halfDayHours = Number(policies.half_day_threshold_hours || 3.5);
  const fullDayHours = Number(policies.full_day_threshold_hours || 7.0);
  const defaultMeal = Number(policies.meal_allowance_vnd || 25000);

  const startMs = new Date(checkInAt).getTime();
  const endMs = new Date(checkOutAt).getTime();
  const rawMinutes = Math.max(0, Math.round((endMs - startMs) / 60000));
  const netMinutes = Math.max(0, rawMinutes - Number(breakMinutes || 0));
  const netHours = Number((netMinutes / 60).toFixed(2));
  const rawHours = Number((rawMinutes / 60).toFixed(2));

  const mealAllowance = netHours >= 4 ? Number(user.meal_allowance_per_shift ?? defaultMeal) : 0;

  if (user.employment_type === 'monthly_agreed') {
    let dayCredit = 0;
    if (netHours >= fullDayHours) {
      dayCredit = 1.0;
    } else if (netHours >= halfDayHours) {
      dayCredit = 0.5;
    }

    const formula =
      `Tổng ${rawMinutes} phút - nghỉ ${breakMinutes} phút = ${netHours} giờ thực tế. ` +
      (dayCredit === 1.0
        ? `Đạt >= ${fullDayHours}h => Tính 1.0 ngày công thỏa thuận`
        : dayCredit === 0.5
        ? `Đạt >= ${halfDayHours}h và < ${fullDayHours}h => Tính 0.5 ngày công thỏa thuận`
        : `Chưa đạt ngưỡng ${halfDayHours}h => 0.0 ngày công (cần giải trình nếu có lý do)`) +
      (mealAllowance > 0 ? ` + ${mealAllowance.toLocaleString('vi-VN')}đ cơm ca.` : '.');

    return {
      rawMinutes,
      payableMinutes: netMinutes,
      dayCredit,
      estimatedPay: 0,
      mealAllowance,
      breakdown: {
        type: 'monthly_agreed',
        rawHours,
        netHours,
        breakMinutes,
        dayCredit,
        halfDayHours,
        fullDayHours,
        mealAllowance,
        formula,
      },
    };
  }

  // Part-time hourly calculation
  const payableMinutes = Math.floor(netMinutes / roundingBlock) * roundingBlock;
  const payableHours = Number((payableMinutes / 60).toFixed(2));
  const hourlyRate = Number(user.hourly_rate || 0);
  const mult = Number(multiplier || 1.0);
  const estimatedPay = Math.round(payableHours * hourlyRate * mult);

  const formula =
    `Tổng ${rawMinutes} phút - nghỉ ${breakMinutes} phút = ${netMinutes} phút. ` +
    `Làm tròn theo block ${roundingBlock} phút => ${payableMinutes} phút (${payableHours}h) × ` +
    `${hourlyRate.toLocaleString('vi-VN')}đ/h × hệ số ${mult} = ${estimatedPay.toLocaleString('vi-VN')}đ` +
    (mealAllowance > 0 ? ` + ${mealAllowance.toLocaleString('vi-VN')}đ cơm ca.` : '.');

  return {
    rawMinutes,
    payableMinutes,
    dayCredit: 0,
    estimatedPay,
    mealAllowance,
    breakdown: {
      type: 'parttime_hourly',
      rawHours,
      netHours,
      breakMinutes,
      roundingBlock,
      payableMinutes,
      payableHours,
      hourlyRate,
      multiplier: mult,
      estimatedPay,
      mealAllowance,
      formula,
    },
  };
}

export function writeAuditLog({ targetType, targetId, affectedUserId, actor, action, oldValue, newValue, reason }) {
  db.prepare(`
    INSERT INTO audit_logs (target_type, target_id, affected_user_id, actor_id, actor_name, action, old_value, new_value, reason)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    targetType,
    targetId,
    affectedUserId ?? null,
    actor?.id ?? null,
    actor?.full_name || 'Hệ thống',
    action,
    oldValue !== undefined ? JSON.stringify(oldValue) : null,
    newValue !== undefined ? JSON.stringify(newValue) : null,
    reason
  );
}
