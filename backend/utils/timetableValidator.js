/**
 * Shared Hard-Constraint & Scheduling Validation Helpers
 * Used by both the Automatic Timetable Scheduler (pre/post validation)
 * and the Bulk/Manual Timetable Controllers.
 */

const DEFAULT_WORKING_DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const DEFAULT_WORKING_START = "08:00:00";
const DEFAULT_WORKING_END = "17:00:00";

function isLabSubject(subject) {
    if (!subject) return false;
    const type = String(subject.subject_type || subject.type || "").toLowerCase();
    const name = String(subject.name || subject.subject_name || "").toLowerCase();
    const code = String(subject.code || subject.subject_code || "").toLowerCase();
    return type.includes("lab") || /\blab\b/.test(name) || /\blab\b/.test(code);
}

function isLabRoom(room) {
    if (!room) return false;
    const type = String(room.room_type || room.type || "").toLowerCase();
    const num = String(room.room_number || room.number || "").toLowerCase();
    return type.includes("lab") || /\blab\b/.test(num);
}

function normalizeTimeStr(t) {
    if (!t) return null;
    const s = String(t).trim();
    if (/^\d{2}:\d{2}$/.test(s)) return `${s}:00`;
    if (/^\d{1}:\d{2}$/.test(s)) return `0${s}:00`;
    return s;
}

/**
 * Load institutional scheduling configuration from timetable_rules + overrides
 */
function extractScheduleConfig(rulesMap = {}, overrides = {}) {
    const workingHoursRule = rulesMap["WORKING_HOURS"]?.is_enabled ? (rulesMap["WORKING_HOURS"].config || {}) : {};
    const breaksRule = rulesMap["BREAK_SLOTS"]?.is_enabled ? (rulesMap["BREAK_SLOTS"].config || {}) : {};
    const holidaysRule = rulesMap["HOLIDAYS"]?.is_enabled ? (rulesMap["HOLIDAYS"].config || {}) : {};

    const workingStart = normalizeTimeStr(overrides.working_start || workingHoursRule.start_time || DEFAULT_WORKING_START);
    const workingEnd = normalizeTimeStr(overrides.working_end || workingHoursRule.end_time || DEFAULT_WORKING_END);

    const rawDays = Array.isArray(overrides.days) && overrides.days.length
        ? overrides.days
        : (Array.isArray(workingHoursRule.working_days) && workingHoursRule.working_days.length
            ? workingHoursRule.working_days
            : DEFAULT_WORKING_DAYS);

    const holidaySet = new Set(
        [
            ...(Array.isArray(holidaysRule.days) ? holidaysRule.days : []),
            ...(Array.isArray(holidaysRule.non_working_days) ? holidaysRule.non_working_days : []),
            ...(Array.isArray(overrides.holidays) ? overrides.holidays : []),
            "Sunday"
        ].map(d => String(d).trim())
    );

    const workingDays = rawDays.filter(d => DEFAULT_WORKING_DAYS.includes(d) && !holidaySet.has(d));

    const breakSlotCodes = new Set(
        [
            ...(Array.isArray(breaksRule.slot_codes) ? breaksRule.slot_codes : []),
            ...(Array.isArray(overrides.break_slots) ? overrides.break_slots : [])
        ].map(s => String(s).trim().toLowerCase())
    );

    return {
        workingStart,
        workingEnd,
        workingDays,
        holidaySet,
        breakSlotCodes
    };
}

/**
 * Full Post-Generation / Batch Validation Pass across candidate entries + remaining DB entries.
 * Verifies every hard constraint with zero tolerance for violations.
 */
async function validateTimetableBatch(db, candidateEntries, options = {}) {
    const {
        replaceClassId = null,
        rulesMap: providedRulesMap = null,
        scheduleConfig: providedConfig = null
    } = options;

    const errors = [];

    if (!Array.isArray(candidateEntries) || candidateEntries.length === 0) {
        errors.push({ type: "EMPTY_SCHEDULE", message: "No timetable entries to validate." });
        return { passed: false, errors };
    }

    // 1. Load rules if not provided
    let rulesMap = providedRulesMap;
    if (!rulesMap) {
        rulesMap = {};
        try {
            const rulesRes = await db.query(`SELECT rule_key, is_enabled, is_mandatory, config FROM timetable_rules`);
            rulesRes.rows.forEach(r => { rulesMap[r.rule_key] = r; });
        } catch (_) {}
    }

    const isRuleActive = (key) => rulesMap[key] ? Boolean(rulesMap[key].is_enabled) : true;
    const isRuleMandatory = (key) => rulesMap[key] ? Boolean(rulesMap[key].is_mandatory) : true;
    const config = providedConfig || extractScheduleConfig(rulesMap, options);

    // 2. Load master metadata needed for validation (sequentially so single PoolClient never queues concurrent queries)
    const slotsRes = await db.query(`SELECT id, slot_code, start_time, end_time, label, is_active FROM time_slots ORDER BY start_time`);
    const roomsRes = await db.query(`SELECT id, room_number, capacity, room_type, is_active FROM rooms`);
    const sectionsRes = await db.query(`SELECT id, class_id, name, student_count, is_active FROM sections`);
    const classesRes = await db.query(`SELECT id, name, student_count, is_active FROM classes`);
    const subjectsRes = await db.query(`SELECT id, code, name, subject_type, department_id FROM subjects`);
    const teachersRes = await db.query(`SELECT id, full_name, department_id, is_active FROM teachers`);
    const existingRes = await db.query(
        replaceClassId
            ? `SELECT id, class_id, section_id, subject_id, teacher_id, room_id, time_slot_id, day_of_week, timetable_date
               FROM timetable WHERE status <> 'cancelled' AND class_id <> $1`
            : `SELECT id, class_id, section_id, subject_id, teacher_id, room_id, time_slot_id, day_of_week, timetable_date
               FROM timetable WHERE status <> 'cancelled'`,
        replaceClassId ? [Number(replaceClassId)] : []
    );
    const tUnavailRes = await db.query(`SELECT teacher_id, day_of_week, time_slot_id FROM teacher_availability WHERE available = FALSE`);
    const rUnavailRes = await db.query(`SELECT room_id, day_of_week, time_slot_id FROM room_availability WHERE available = FALSE`);
    const qualRes = await db.query(`
        SELECT DISTINCT teacher_id, subject_id FROM (
            SELECT teacher_id, subject_id FROM teacher_subjects
            UNION
            SELECT teacher_id, subject_id FROM class_subjects WHERE teacher_id IS NOT NULL
        ) q
    `);

    const slotById = new Map();
    const slotByCode = new Map();
    const slotOrderIndex = new Map();
    slotsRes.rows.forEach((s, idx) => {
        slotById.set(Number(s.id), s);
        if (s.slot_code) slotByCode.set(String(s.slot_code).toLowerCase(), s);
        if (s.is_active) slotOrderIndex.set(Number(s.id), idx);
    });

    const roomMap = new Map(roomsRes.rows.map(r => [Number(r.id), r]));
    const sectionMap = new Map(sectionsRes.rows.map(s => [Number(s.id), s]));
    const classMap = new Map(classesRes.rows.map(c => [Number(c.id), c]));
    const subjectMap = new Map(subjectsRes.rows.map(s => [Number(s.id), s]));
    const teacherMap = new Map(teachersRes.rows.map(t => [Number(t.id), t]));
    const tUnavailSet = new Set(tUnavailRes.rows.map(r => `${r.teacher_id}:${r.day_of_week}:${r.time_slot_id}`));
    const rUnavailSet = new Set(rUnavailRes.rows.map(r => `${r.room_id}:${r.day_of_week}:${r.time_slot_id}`));

    const qualSet = new Set(qualRes.rows.map(r => `${r.teacher_id}:${r.subject_id}`));
    const allowDeptFallback = Boolean(rulesMap["SUBJECT_QUALIFICATION"]?.config?.allow_department_fallback);

    // 3. Seed clash & workload trackers from remaining DB entries
    const teacherSlotOwner = new Map();
    const roomSlotOwner = new Map();
    const sectionSlotOwner = new Map();
    const exactDuplicateKeys = new Set();
    const teacherWeeklyCount = new Map();
    const teacherDaySlotIndices = new Map();

    for (const row of existingRes.rows) {
        const keySuffix = `${row.day_of_week}:${row.time_slot_id}`;
        teacherSlotOwner.set(`${row.teacher_id}:${keySuffix}`, `existing entry #${row.id}`);
        roomSlotOwner.set(`${row.room_id}:${keySuffix}`, `existing entry #${row.id}`);
        sectionSlotOwner.set(`${row.section_id}:${keySuffix}`, `existing entry #${row.id}`);
        exactDuplicateKeys.add(`${row.class_id}:${row.section_id}:${row.subject_id}:${row.teacher_id}:${row.room_id}:${row.time_slot_id}:${row.day_of_week}`);

        teacherWeeklyCount.set(Number(row.teacher_id), (teacherWeeklyCount.get(Number(row.teacher_id)) || 0) + 1);
        const dayKey = `${row.teacher_id}:${row.day_of_week}`;
        if (!teacherDaySlotIndices.has(dayKey)) teacherDaySlotIndices.set(dayKey, new Set());
        const sIdx = slotOrderIndex.get(Number(row.time_slot_id));
        if (sIdx !== undefined) teacherDaySlotIndices.get(dayKey).add(sIdx);
    }

    // 4. Validate every candidate entry
    for (let i = 0; i < candidateEntries.length; i++) {
        const e = candidateEntries[i];
        const classId = Number(e.class_id ?? e.classId);
        const sectionId = Number(e.section_id ?? e.sectionId);
        const subjectId = Number(e.subject_id ?? e.subjectId);
        const teacherId = Number(e.teacher_id ?? e.teacherId);
        const roomId = Number(e.room_id ?? e.roomId);
        const day = String(e.day_of_week ?? e.day ?? "").trim();
        const rawSlot = e.time_slot_id ?? e.slotId ?? e.slot_code;
        const slot = slotById.get(Number(rawSlot)) || slotByCode.get(String(rawSlot || "").trim().toLowerCase());

        const cls = classMap.get(classId);
        const sec = sectionMap.get(sectionId);
        const subj = subjectMap.get(subjectId);
        const teacher = teacherMap.get(teacherId);
        const room = roomMap.get(roomId);

        const label = `Entry #${i + 1} (${subj?.code || subjectId} on ${day} ${slot?.label || rawSlot})`;

        if (!cls || !sec || Number(sec.class_id) !== classId) {
            errors.push({ type: "INVALID_CLASS_SECTION", message: `${label}: Invalid class (#${classId}) or section (#${sectionId}).` });
            continue;
        }
        if (!subj) {
            errors.push({ type: "INVALID_SUBJECT", message: `${label}: Subject #${subjectId} not found.` });
            continue;
        }
        if (!teacher || teacher.is_active === false) {
            errors.push({ type: "INVALID_TEACHER", message: `${label}: Teacher #${teacherId} not found or inactive.` });
            continue;
        }
        if (!room || room.is_active === false) {
            errors.push({ type: "INVALID_ROOM", message: `${label}: Room #${roomId} not found or inactive.` });
            continue;
        }
        if (!slot || !slot.is_active) {
            errors.push({ type: "INVALID_SLOT", message: `${label}: Time slot is invalid or inactive.` });
            continue;
        }

        // Working days / holidays
        if (config.holidaySet.has(day) || !config.workingDays.includes(day)) {
            errors.push({ type: "NON_WORKING_DAY", message: `${label}: ${day} is a configured non-working day or holiday.` });
        }

        // Working hours
        const sStart = normalizeTimeStr(slot.start_time);
        const sEnd = normalizeTimeStr(slot.end_time);
        if ((config.workingStart && sStart < config.workingStart) || (config.workingEnd && sEnd > config.workingEnd)) {
            errors.push({ type: "OUTSIDE_WORKING_HOURS", message: `${label}: Slot ${slot.label} is outside institutional working hours (${config.workingStart.slice(0, 5)}–${config.workingEnd.slice(0, 5)}).` });
        }

        // Break slots
        if (slot.slot_code && config.breakSlotCodes.has(String(slot.slot_code).toLowerCase())) {
            errors.push({ type: "BREAK_SLOT", message: `${label}: Slot ${slot.label} is a scheduled institutional break.` });
        }

        // Room capacity
        const requiredStrength = Math.max(Number(sec.student_count) || 0, Number(cls.student_count) || 0);
        if (requiredStrength > 0 && Number(room.capacity) < requiredStrength) {
            errors.push({
                type: "ROOM_CAPACITY",
                message: `${label}: Room capacity insufficient — Section ${sec.name} has ${requiredStrength} students, but ${room.room_number} has capacity ${room.capacity}.`
            });
        }

        // Lab requirement
        if (isLabSubject(subj) && !isLabRoom(room)) {
            errors.push({
                type: "LAB_ROOM_REQUIRED",
                message: `${label}: Laboratory subject "${subj.name}" requires a Laboratory/Computer Lab room, but "${room.room_number}" is ${room.room_type}.`
            });
        }

        // Teacher availability
        if (tUnavailSet.has(`${teacherId}:${day}:${slot.id}`)) {
            errors.push({
                type: "TEACHER_UNAVAILABLE",
                message: `${label}: Teacher ${teacher.full_name} is marked unavailable on ${day} at ${slot.label}.`
            });
        }

        // Room availability
        if (rUnavailSet.has(`${roomId}:${day}:${slot.id}`)) {
            errors.push({
                type: "ROOM_UNAVAILABLE",
                message: `${label}: Room ${room.room_number} is marked unavailable on ${day} at ${slot.label}.`
            });
        }

        // Subject eligibility (when SUBJECT_QUALIFICATION is active & mandatory)
        if (isRuleActive("SUBJECT_QUALIFICATION") && isRuleMandatory("SUBJECT_QUALIFICATION")) {
            const qualified = qualSet.has(`${teacherId}:${subjectId}`) ||
                (allowDeptFallback && teacher.department_id && subj.department_id && Number(teacher.department_id) === Number(subj.department_id));
            if (!qualified) {
                errors.push({
                    type: "SUBJECT_NOT_QUALIFIED",
                    message: `${label}: Teacher ${teacher.full_name} is not qualified/authorized for subject "${subj.name}".`
                });
            }
        }

        // Duplicate entry check
        const dupKey = `${classId}:${sectionId}:${subjectId}:${teacherId}:${roomId}:${slot.id}:${day}`;
        if (exactDuplicateKeys.has(dupKey)) {
            errors.push({
                type: "DUPLICATE_ENTRY",
                message: `${label}: Duplicate timetable entry detected.`
            });
        }
        exactDuplicateKeys.add(dupKey);

        // Teacher overlap
        const keySuffix = `${day}:${slot.id}`;
        const tKey = `${teacherId}:${keySuffix}`;
        if (teacherSlotOwner.has(tKey)) {
            errors.push({
                type: "TEACHER_CONFLICT",
                message: `${label}: Teacher ${teacher.full_name} overlaps with ${teacherSlotOwner.get(tKey)}.`
            });
        } else {
            teacherSlotOwner.set(tKey, `${cls.name} (${sec.name}) ${subj.code}`);
        }

        // Room overlap
        const rKey = `${roomId}:${keySuffix}`;
        if (roomSlotOwner.has(rKey)) {
            errors.push({
                type: "ROOM_CONFLICT",
                message: `${label}: Room ${room.room_number} overlaps with ${roomSlotOwner.get(rKey)}.`
            });
        } else {
            roomSlotOwner.set(rKey, `${cls.name} (${sec.name}) ${subj.code}`);
        }

        // Section / Class overlap
        const sKey = `${sectionId}:${keySuffix}`;
        if (sectionSlotOwner.has(sKey)) {
            errors.push({
                type: "SECTION_CONFLICT",
                message: `${label}: Section ${cls.name} (${sec.name}) overlaps with ${sectionSlotOwner.get(sKey)}.`
            });
        } else {
            sectionSlotOwner.set(sKey, `${subj.code} in ${room.room_number}`);
        }

        // Workload tracking
        const newWeekly = (teacherWeeklyCount.get(teacherId) || 0) + 1;
        teacherWeeklyCount.set(teacherId, newWeekly);
        const dayKey = `${teacherId}:${day}`;
        if (!teacherDaySlotIndices.has(dayKey)) teacherDaySlotIndices.set(dayKey, new Set());
        const sIdx = slotOrderIndex.get(Number(slot.id));
        if (sIdx !== undefined) teacherDaySlotIndices.get(dayKey).add(sIdx);
    }

    // 5. Check mandatory teacher workload / consecutive / break rules across updated totals
    const maxDailyConfig = Number(rulesMap["MAX_DAILY_HOURS"]?.config?.max_hours) || 4;
    const maxWeeklyConfig = Number(rulesMap["MAX_WEEKLY_HOURS"]?.config?.max_hours) || 16;
    const maxConsecutiveConfig = Number(rulesMap["MAX_CONSECUTIVE_PERIODS"]?.config?.max_consecutive) || 2;
    const minBreakSlots = Number(rulesMap["MIN_BREAK_DURATION"]?.config?.min_break_slots) || 1;

    const affectedTeachers = new Set(candidateEntries.map(e => Number(e.teacher_id ?? e.teacherId)).filter(Boolean));
    for (const tid of affectedTeachers) {
        const tName = teacherMap.get(tid)?.full_name || `Teacher #${tid}`;
        if (isRuleActive("MAX_WEEKLY_HOURS") && isRuleMandatory("MAX_WEEKLY_HOURS")) {
            const wCount = teacherWeeklyCount.get(tid) || 0;
            if (wCount > maxWeeklyConfig) {
                errors.push({
                    type: "WEEKLY_HOURS_EXCEEDED",
                    message: `Teacher ${tName} exceeds maximum weekly teaching hours (${wCount}/${maxWeeklyConfig}).`
                });
            }
        }

        for (const day of config.workingDays) {
            const daySet = teacherDaySlotIndices.get(`${tid}:${day}`);
            if (!daySet || daySet.size === 0) continue;

            if (isRuleActive("MAX_DAILY_HOURS") && isRuleMandatory("MAX_DAILY_HOURS") && daySet.size > maxDailyConfig) {
                errors.push({
                    type: "DAILY_HOURS_EXCEEDED",
                    message: `Teacher ${tName} exceeds maximum daily teaching hours on ${day} (${daySet.size}/${maxDailyConfig}).`
                });
            }

            const sorted = Array.from(daySet).sort((a, b) => a - b);
            const blocks = [];
            let cur = [sorted[0]];
            for (let i = 1; i < sorted.length; i++) {
                if (sorted[i] === sorted[i - 1] + 1) cur.push(sorted[i]);
                else { blocks.push(cur); cur = [sorted[i]]; }
            }
            blocks.push(cur);

            if (isRuleActive("MAX_CONSECUTIVE_PERIODS") && isRuleMandatory("MAX_CONSECUTIVE_PERIODS")) {
                const maxLen = blocks.reduce((m, b) => Math.max(m, b.length), 0);
                if (maxLen > maxConsecutiveConfig) {
                    errors.push({
                        type: "CONSECUTIVE_LIMIT_EXCEEDED",
                        message: `Teacher ${tName} exceeds max consecutive periods on ${day} (${maxLen}/${maxConsecutiveConfig}).`
                    });
                }
            }

            if (isRuleActive("MIN_BREAK_DURATION") && isRuleMandatory("MIN_BREAK_DURATION") && blocks.length > 1) {
                for (let b = 0; b < blocks.length - 1; b++) {
                    if (blocks[b].length >= maxConsecutiveConfig || blocks[b + 1].length >= maxConsecutiveConfig) {
                        const gap = blocks[b + 1][0] - blocks[b][blocks[b].length - 1] - 1;
                        if (gap < minBreakSlots) {
                            errors.push({
                                type: "BREAK_VIOLATION",
                                message: `Teacher ${tName} violates required ${minBreakSlots}-slot break between consecutive lecture blocks on ${day}.`
                            });
                            break;
                        }
                    }
                }
            }
        }
    }

    return {
        passed: errors.length === 0,
        errors
    };
}

module.exports = {
    DEFAULT_WORKING_DAYS,
    DEFAULT_WORKING_START,
    DEFAULT_WORKING_END,
    isLabSubject,
    isLabRoom,
    normalizeTimeStr,
    extractScheduleConfig,
    validateTimetableBatch
};
