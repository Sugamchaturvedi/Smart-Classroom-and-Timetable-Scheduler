const pool = require("../db");
const {
    DEFAULT_WORKING_DAYS,
    isLabSubject,
    isLabRoom,
    normalizeTimeStr,
    extractScheduleConfig,
    validateTimetableBatch
} = require("../utils/timetableValidator");

/**
 * Constraint-Based Zero-Conflict Timetable Generator
 *
 * Pipeline:
 * 1. Load rules, working hours, breaks, holidays, slots, rooms, teachers, availability, and existing timetable.
 * 2. Run Pre-Generation Resource & Feasibility Validation.
 * 3. Solve with MRV (Minimum Remaining Values) + Forward Checking + Bounded Backtracking.
 * 4. Run Post-Generation Hard-Constraint Verification Pass.
 * 5. Atomically persist inside a PostgreSQL transaction if save=true.
 */
async function generateTimetable(req, res) {
    try {
        const {
            academic_year_id,
            class_id,
            section_id,
            requests: customRequests = null,
            room_ids: requestedRoomIds = null,
            days = DEFAULT_WORKING_DAYS,
            holidays = [],
            break_slots: requestedBreakSlots = [],
            working_start = null,
            working_end = null,
            max_periods_per_day = 7,
            replace_existing = false,
            save = false
        } = req.body || {};

        // 1. Resolve academic year
        let resolvedYearId = academic_year_id ? Number(academic_year_id) : null;
        if (!resolvedYearId) {
            const yrRes = await pool.query(`SELECT id FROM academic_years ORDER BY is_current DESC, id ASC LIMIT 1`);
            resolvedYearId = yrRes.rows[0]?.id || 1;
        }

        // 2. Load active rules & institutional configuration
        const rulesRes = await pool.query(
            `SELECT rule_key, name, is_enabled, is_mandatory, config FROM timetable_rules`
        );
        const rulesMap = {};
        rulesRes.rows.forEach(r => { rulesMap[r.rule_key] = r; });

        const isRuleActive = (key) => rulesMap[key] ? Boolean(rulesMap[key].is_enabled) : true;
        const isRuleMandatory = (key) => rulesMap[key] ? Boolean(rulesMap[key].is_mandatory) : true;

        const maxDailyConfig = Number(rulesMap["MAX_DAILY_HOURS"]?.config?.max_hours) || 4;
        const maxWeeklyConfig = Number(rulesMap["MAX_WEEKLY_HOURS"]?.config?.max_hours) || 16;
        const maxConsecutiveConfig = Number(rulesMap["MAX_CONSECUTIVE_PERIODS"]?.config?.max_consecutive) || 2;
        const minBreakSlots = Number(rulesMap["MIN_BREAK_DURATION"]?.config?.min_break_slots) || 1;
        const maxGapAllowed = Number(rulesMap["MINIMIZE_GAPS"]?.config?.max_allowed_gap_slots) || 2;
        const allowDeptFallback = Boolean(rulesMap["SUBJECT_QUALIFICATION"]?.config?.allow_department_fallback);

        const scheduleConfig = extractScheduleConfig(rulesMap, {
            days,
            holidays,
            break_slots: requestedBreakSlots,
            working_start,
            working_end
        });

        // 3. Load slots within institutional working hours & excluding breaks
        const slotsResult = await pool.query(
            `SELECT id, slot_code, start_time, end_time, label
             FROM time_slots
             WHERE is_active = TRUE
             ORDER BY start_time`
        );
        const allSlots = slotsResult.rows;
        const slotIndexMap = new Map();
        allSlots.forEach((s, idx) => {
            slotIndexMap.set(Number(s.id), idx);
            if (s.slot_code) slotIndexMap.set(String(s.slot_code).toLowerCase(), idx);
        });

        const workingSlots = allSlots.filter(s => {
            const sStart = normalizeTimeStr(s.start_time);
            const sEnd = normalizeTimeStr(s.end_time);
            if (scheduleConfig.workingStart && sStart < scheduleConfig.workingStart) return false;
            if (scheduleConfig.workingEnd && sEnd > scheduleConfig.workingEnd) return false;
            if (s.slot_code && scheduleConfig.breakSlotCodes.has(String(s.slot_code).toLowerCase())) return false;
            return true;
        });

        const clampedDailyLimit = Math.max(1, Math.min(workingSlots.length || 1, Number(max_periods_per_day) || 7));
        const activeSlots = workingSlots.slice(0, clampedDailyLimit);
        const activeDays = scheduleConfig.workingDays;

        // 4. Load teachers, preferences, qualifications, rooms, classes, sections, subjects
        const [
            teachersRes,
            prefsRes,
            qualRes,
            roomsRes,
            classesRes,
            subjectsRes,
            tUnavailRes,
            rUnavailRes,
            existingTtRes
        ] = await Promise.all([
            pool.query(`SELECT id, full_name, department_id, is_active FROM teachers WHERE is_active = TRUE`),
            pool.query(`SELECT * FROM teacher_preferences WHERE status = 'Approved'`),
            pool.query(`
                SELECT DISTINCT teacher_id, subject_id FROM (
                    SELECT teacher_id, subject_id FROM teacher_subjects
                    UNION
                    SELECT teacher_id, subject_id FROM class_subjects WHERE teacher_id IS NOT NULL
                ) q
            `),
            pool.query(`SELECT id, room_number, capacity, room_type, is_active FROM rooms WHERE is_active = TRUE ORDER BY capacity ASC, id ASC`),
            pool.query(
                class_id
                    ? `SELECT id, name, student_count, is_active FROM classes WHERE id = $1 AND is_active = TRUE`
                    : `SELECT id, name, student_count, is_active FROM classes WHERE is_active = TRUE ORDER BY id`,
                class_id ? [Number(class_id)] : []
            ),
            pool.query(`SELECT id, code, name, subject_type, department_id, weekly_periods FROM subjects WHERE is_active = TRUE`),
            pool.query(`SELECT teacher_id, day_of_week, time_slot_id FROM teacher_availability WHERE available = FALSE`),
            pool.query(`SELECT room_id, day_of_week, time_slot_id FROM room_availability WHERE available = FALSE`),
            pool.query(
                replace_existing && class_id
                    ? `SELECT teacher_id, room_id, section_id, class_id, subject_id, day_of_week, time_slot_id
                       FROM timetable WHERE status <> 'cancelled' AND class_id <> $1`
                    : `SELECT teacher_id, room_id, section_id, class_id, subject_id, day_of_week, time_slot_id
                       FROM timetable WHERE status <> 'cancelled'`,
                replace_existing && class_id ? [Number(class_id)] : []
            )
        ]);

        const teacherMap = new Map(teachersRes.rows.map(t => [Number(t.id), t]));
        const teacherPrefsMap = new Map(prefsRes.rows.map(p => [Number(p.teacher_id), p]));
        const subjectMap = new Map(subjectsRes.rows.map(s => [Number(s.id), s]));

        const subjectTeachersMap = new Map();
        const qualPairSet = new Set();
        qualRes.rows.forEach(r => {
            const tid = Number(r.teacher_id);
            const sid = Number(r.subject_id);
            qualPairSet.add(`${tid}:${sid}`);
            if (!subjectTeachersMap.has(sid)) subjectTeachersMap.set(sid, []);
            subjectTeachersMap.get(sid).push(tid);
        });

        let candidateRooms = roomsRes.rows;
        if (Array.isArray(requestedRoomIds) && requestedRoomIds.length > 0) {
            const allowedRoomSet = new Set(requestedRoomIds.map(id => Number(id)));
            candidateRooms = candidateRooms.filter(r => allowedRoomSet.has(Number(r.id)));
        }

        const teacherUnavailSet = new Set(tUnavailRes.rows.map(r => `${r.teacher_id}:${r.day_of_week}:${r.time_slot_id}`));
        const roomUnavailSet = new Set(rUnavailRes.rows.map(r => `${r.room_id}:${r.day_of_week}:${r.time_slot_id}`));

        // Seed existing occupied sets
        const occupiedTeacherSlots = new Set();
        const occupiedRoomSlots = new Set();
        const occupiedSectionSlots = new Set();
        const teacherWeeklyLoad = new Map();
        const teacherDaySlots = new Map();
        const roomUsageCount = new Map();
        const sectionSubjectDayCount = new Map();

        existingTtRes.rows.forEach(row => {
            const keySuffix = `${row.day_of_week}:${row.time_slot_id}`;
            if (row.teacher_id) occupiedTeacherSlots.add(`${row.teacher_id}:${keySuffix}`);
            if (row.room_id) {
                occupiedRoomSlots.add(`${row.room_id}:${keySuffix}`);
                roomUsageCount.set(Number(row.room_id), (roomUsageCount.get(Number(row.room_id)) || 0) + 1);
            }
            if (row.section_id) occupiedSectionSlots.add(`${row.section_id}:${keySuffix}`);
            if (row.section_id && row.subject_id) {
                const sdKey = `${row.section_id}:${row.subject_id}:${row.day_of_week}`;
                sectionSubjectDayCount.set(sdKey, (sectionSubjectDayCount.get(sdKey) || 0) + 1);
            }
            if (row.teacher_id) {
                const tid = Number(row.teacher_id);
                teacherWeeklyLoad.set(tid, (teacherWeeklyLoad.get(tid) || 0) + 1);
                const dayKey = `${tid}:${row.day_of_week}`;
                if (!teacherDaySlots.has(dayKey)) teacherDaySlots.set(dayKey, new Set());
                const sIdx = slotIndexMap.get(Number(row.time_slot_id));
                if (sIdx !== undefined) teacherDaySlots.get(dayKey).add(sIdx);
            }
        });

        // =========================================================================
        // STAGE 1: PRE-GENERATION RESOURCE & FEASIBILITY VALIDATION
        // =========================================================================
        const preErrors = [];
        const preSuggestions = new Set();

        if (!activeDays.length) {
            preErrors.push("No active working days available after excluding holidays and non-working days.");
            preSuggestions.add("Configure at least one active working day (Monday–Saturday).");
        }
        if (!activeSlots.length) {
            preErrors.push("No active teaching time slots fall within configured working hours and breaks.");
            preSuggestions.add("Verify active time slots in institutional working hours (08:00–17:00).");
        }
        if (!candidateRooms.length) {
            preErrors.push("No active candidate classrooms were selected or available.");
            preSuggestions.add("Select at least one active classroom before generating.");
        }
        if (!classesRes.rows.length) {
            preErrors.push("Target class was not found or is inactive.");
        }

        // Build target tasks per (class, section)
        const tasks = [];
        const sectionDemandMap = new Map();
        const teacherDemandMap = new Map();

        for (const cls of classesRes.rows) {
            const secQuery = section_id
                ? await pool.query(`SELECT * FROM sections WHERE id = $1 AND class_id = $2 AND is_active = TRUE`, [Number(section_id), cls.id])
                : await pool.query(`SELECT * FROM sections WHERE class_id = $1 AND is_active = TRUE ORDER BY id`, [cls.id]);

            let sectionsToSchedule = secQuery.rows;
            // If custom UI generation targets a class without specifying section_id, schedule primary section if multiple or first
            if (!sectionsToSchedule.length) {
                preErrors.push(`Class "${cls.name}" has no active sections configured.`);
                preSuggestions.add(`Create or activate a section for ${cls.name}.`);
                continue;
            }
            if (Array.isArray(customRequests) && !section_id && sectionsToSchedule.length > 1) {
                sectionsToSchedule = [sectionsToSchedule[0]];
            }

            for (const section of sectionsToSchedule) {
                const sectionStrength = Math.max(Number(section.student_count) || 0, Number(cls.student_count) || 0);
                const maxRoomCap = candidateRooms.reduce((m, r) => Math.max(m, Number(r.capacity) || 0), 0);
                const fittingRooms = candidateRooms.filter(r => Number(r.capacity) >= sectionStrength);

                if (candidateRooms.length > 0 && fittingRooms.length === 0) {
                    preErrors.push(
                        `Timetable generation could not be completed because ${cls.name} (Section ${section.name}) has ${sectionStrength} students, but no available classroom has sufficient capacity (largest selected room capacity: ${maxRoomCap}).`
                    );
                    preSuggestions.add(`Select or add a classroom with capacity >= ${sectionStrength}.`);
                }

                // Resolve subject requests for this section
                let sectionRequests = [];
                if (Array.isArray(customRequests) && customRequests.length > 0) {
                    sectionRequests = customRequests.map(r => ({
                        subject_id: Number(r.subject_id ?? r.subjectId),
                        teacher_id: r.teacher_id || r.teacherId ? Number(r.teacher_id ?? r.teacherId) : null,
                        periods: Math.max(1, Number(r.periods) || 1)
                    }));
                } else {
                    const csRes = await pool.query(
                        `SELECT cs.subject_id, cs.teacher_id, cs.weekly_periods
                         FROM class_subjects cs
                         JOIN subjects s ON s.id = cs.subject_id
                         WHERE cs.class_id = $1 AND s.is_active = TRUE`,
                        [cls.id]
                    );
                    sectionRequests = csRes.rows.map(r => ({
                        subject_id: Number(r.subject_id),
                        teacher_id: r.teacher_id ? Number(r.teacher_id) : null,
                        periods: Math.max(1, Number(r.weekly_periods) || 3)
                    }));
                }

                if (!sectionRequests.length) {
                    preErrors.push(`No subjects are selected or assigned for ${cls.name} (Section ${section.name}).`);
                    preSuggestions.add("Select at least one subject to schedule.");
                    continue;
                }

                const totalSectionPeriods = sectionRequests.reduce((sum, r) => sum + r.periods, 0);
                sectionDemandMap.set(section.id, totalSectionPeriods);

                // Count existing conflict-free slots for this section
                let sectionOpenSlots = 0;
                for (const d of activeDays) {
                    for (const s of activeSlots) {
                        if (!occupiedSectionSlots.has(`${section.id}:${d}:${s.id}`)) {
                            sectionOpenSlots++;
                        }
                    }
                }
                if (totalSectionPeriods > sectionOpenSlots) {
                    preErrors.push(
                        `${cls.name} (Section ${section.name}) requests ${totalSectionPeriods} periods, but only ${sectionOpenSlots} open weekly slot(s) exist within working hours.`
                    );
                    preSuggestions.add(`Reduce requested weekly periods or increase active working days / daily period limit.`);
                }

                for (const reqItem of sectionRequests) {
                    const subj = subjectMap.get(reqItem.subject_id);
                    if (!subj) {
                        preErrors.push(`Subject ID #${reqItem.subject_id} does not exist or is inactive.`);
                        continue;
                    }

                    const labRequired = isLabSubject(subj);
                    const eligibleRooms = fittingRooms.filter(r => !labRequired || isLabRoom(r));

                    if (fittingRooms.length > 0 && labRequired && eligibleRooms.length === 0) {
                        preErrors.push(
                            `Laboratory subject "${subj.name}" (${subj.code}) for ${cls.name} (Section ${section.name}, ${sectionStrength} students) requires a Laboratory / Computer Lab room with capacity >= ${sectionStrength}, but none of the selected rooms meet both lab type and capacity requirements.`
                        );
                        preSuggestions.add(`Select a Laboratory or Computer Lab room with capacity >= ${sectionStrength}.`);
                    }

                    // Resolve & validate candidate teachers
                    let candidateTeachers = [];
                    if (reqItem.teacher_id) {
                        candidateTeachers.push(reqItem.teacher_id);
                    } else {
                        candidateTeachers = (subjectTeachersMap.get(subj.id) || []).slice();
                    }

                    if (!candidateTeachers.length) {
                        preErrors.push(`Subject "${subj.name}" (${subj.code}) has no assigned or qualified teacher.`);
                        preSuggestions.add(`Assign a qualified teacher to "${subj.name}".`);
                        continue;
                    }

                    // Filter and validate teacher existence & qualification
                    const validTeachers = [];
                    for (const tid of candidateTeachers) {
                        const tObj = teacherMap.get(tid);
                        if (!tObj) {
                            preErrors.push(`Assigned teacher #${tid} for "${subj.name}" was not found or is inactive.`);
                            continue;
                        }
                        if (isRuleActive("SUBJECT_QUALIFICATION") && isRuleMandatory("SUBJECT_QUALIFICATION")) {
                            const isQual = qualPairSet.has(`${tid}:${subj.id}`) ||
                                (allowDeptFallback && tObj.department_id && subj.department_id && Number(tObj.department_id) === Number(subj.department_id));
                            if (!isQual) {
                                preErrors.push(
                                    `Teacher "${tObj.full_name}" is not qualified or authorized to teach "${subj.name}" (${subj.code}).`
                                );
                                preSuggestions.add(`Assign a qualified teacher for "${subj.name}" or enable department fallback in Timetable Rules.`);
                                continue;
                            }
                        }
                        validTeachers.push(tid);
                    }

                    if (!validTeachers.length) continue;

                    if (validTeachers.length === 1) {
                        const tid = validTeachers[0];
                        teacherDemandMap.set(tid, (teacherDemandMap.get(tid) || 0) + reqItem.periods);
                    }

                    const groupKey = `${section.id}:${subj.id}:${validTeachers.join(",")}`;
                    for (let p = 0; p < reqItem.periods; p++) {
                        tasks.push({
                            taskIndex: tasks.length,
                            groupKey,
                            periodNumber: p + 1,
                            classObj: cls,
                            sectionObj: section,
                            sectionStrength,
                            subjectObj: subj,
                            isLab: labRequired,
                            candidateTeachers: validTeachers,
                            eligibleRooms
                        });
                    }
                }
            }
        }

        // Pre-check aggregate teacher availability & weekly/daily capacity
        for (const [tid, requestedCount] of teacherDemandMap.entries()) {
            const tObj = teacherMap.get(tid);
            const tName = tObj?.full_name || `Teacher #${tid}`;
            const existingWeekly = teacherWeeklyLoad.get(tid) || 0;

            if (isRuleActive("MAX_WEEKLY_HOURS") && isRuleMandatory("MAX_WEEKLY_HOURS")) {
                if (existingWeekly + requestedCount > maxWeeklyConfig) {
                    preErrors.push(
                        `Teacher "${tName}" needs ${requestedCount} new periods (+ ${existingWeekly} existing = ${existingWeekly + requestedCount}), exceeding the weekly limit of ${maxWeeklyConfig} periods.`
                    );
                    preSuggestions.add(`Distribute subjects across additional qualified teachers or adjust MAX_WEEKLY_HOURS in Timetable Rules.`);
                }
            }

            const pref = teacherPrefsMap.get(tid);
            const effectiveMaxDaily = (pref && pref.max_daily_periods)
                ? Math.min(maxDailyConfig, Number(pref.max_daily_periods))
                : maxDailyConfig;

            if (isRuleActive("MAX_DAILY_HOURS") && isRuleMandatory("MAX_DAILY_HOURS")) {
                let maxPossibleWeeklyFromDaily = 0;
                for (const d of activeDays) {
                    const existingOnDay = (teacherDaySlots.get(`${tid}:${d}`) || new Set()).size;
                    maxPossibleWeeklyFromDaily += Math.max(0, effectiveMaxDaily - existingOnDay);
                }
                if (requestedCount > maxPossibleWeeklyFromDaily) {
                    preErrors.push(
                        `Teacher "${tName}" is requested for ${requestedCount} periods, but daily workload cap (${effectiveMaxDaily}/day) allows at most ${maxPossibleWeeklyFromDaily} more period(s) across ${activeDays.length} working days.`
                    );
                    preSuggestions.add(`Assign another teacher or increase MAX_DAILY_HOURS in Timetable Rules.`);
                }
            }

            // Count free & available slots for teacher
            let openTeacherSlots = 0;
            for (const d of activeDays) {
                for (const s of activeSlots) {
                    const key = `${tid}:${d}:${s.id}`;
                    if (!occupiedTeacherSlots.has(key) && !teacherUnavailSet.has(key)) {
                        openTeacherSlots++;
                    }
                }
            }
            if (openTeacherSlots < requestedCount) {
                preErrors.push(
                    `Teacher "${tName}" only has ${openTeacherSlots} available conflict-free slot(s), but ${requestedCount} period(s) were requested.`
                );
                preSuggestions.add(`Free up slots for ${tName} or assign an alternate teacher.`);
            }
        }

        if (preErrors.length > 0) {
            return res.status(422).json({
                success: false,
                status: "Generation Failed",
                stage: "pre_validation",
                message: preErrors[0],
                reasons: preErrors,
                suggestions: Array.from(preSuggestions),
                statistics: {
                    generated: 0,
                    scheduled: 0,
                    unresolved: tasks.length,
                    saved: 0,
                    teachersAssigned: 0,
                    roomsUtilized: 0,
                    appliedRulesCount: Object.keys(rulesMap).length
                },
                validation: { passed: false, errors: preErrors.map(m => ({ type: "PRE_VALIDATION", message: m })) },
                timetable: [],
                conflicts: preErrors.map(reason => ({ reason }))
            });
        }

        // =========================================================================
        // STAGE 2: CONSTRAINT-BASED BACKTRACKING SOLVER (MRV + FORWARD CHECKING)
        // =========================================================================
        function checkConsecutiveAndBreak(currentIndices, newIdx) {
            const combined = Array.from(new Set([...currentIndices, newIdx])).sort((a, b) => a - b);
            const blocks = [];
            let cur = [combined[0]];
            for (let i = 1; i < combined.length; i++) {
                if (combined[i] === combined[i - 1] + 1) cur.push(combined[i]);
                else { blocks.push(cur); cur = [combined[i]]; }
            }
            blocks.push(cur);

            if (isRuleActive("MAX_CONSECUTIVE_PERIODS") && isRuleMandatory("MAX_CONSECUTIVE_PERIODS")) {
                const maxLen = blocks.reduce((m, b) => Math.max(m, b.length), 0);
                if (maxLen > maxConsecutiveConfig) {
                    return { valid: false, reason: `exceeds max consecutive periods (${maxConsecutiveConfig})` };
                }
            }

            if (isRuleActive("MIN_BREAK_DURATION") && isRuleMandatory("MIN_BREAK_DURATION") && blocks.length > 1) {
                for (let b = 0; b < blocks.length - 1; b++) {
                    if (blocks[b].length >= maxConsecutiveConfig || blocks[b + 1].length >= maxConsecutiveConfig) {
                        const gap = blocks[b + 1][0] - blocks[b][blocks[b].length - 1] - 1;
                        if (gap < minBreakSlots) {
                            return { valid: false, reason: `violates minimum break of ${minBreakSlots} slot(s)` };
                        }
                    }
                }
            }

            return { valid: true };
        }

        const solverFailures = new Set();

        function getValidChoicesForTask(task, minOrderKey = -1) {
            const choices = [];

            // Sort candidate teachers by lowest current weekly load when WORKLOAD_BALANCE active
            const sortedTeachers = task.candidateTeachers.slice();
            if (isRuleActive("WORKLOAD_BALANCE") && sortedTeachers.length > 1) {
                sortedTeachers.sort((a, b) => (teacherWeeklyLoad.get(a) || 0) - (teacherWeeklyLoad.get(b) || 0));
            }

            for (const tid of sortedTeachers) {
                const pref = teacherPrefsMap.get(tid);
                const effectiveMaxDaily = (pref && pref.max_daily_periods)
                    ? Math.min(maxDailyConfig, Number(pref.max_daily_periods))
                    : maxDailyConfig;

                const currentWeekly = teacherWeeklyLoad.get(tid) || 0;
                if (isRuleActive("MAX_WEEKLY_HOURS") && isRuleMandatory("MAX_WEEKLY_HOURS")) {
                    if (currentWeekly + 1 > maxWeeklyConfig) {
                        solverFailures.add(`Weekly hours limit (${maxWeeklyConfig}) reached for teacher ${teacherMap.get(tid)?.full_name || tid}`);
                        continue;
                    }
                }

                for (let dIdx = 0; dIdx < activeDays.length; dIdx++) {
                    const day = activeDays[dIdx];
                    const dayKey = `${tid}:${day}`;
                    const daySlotIndices = teacherDaySlots.get(dayKey) || new Set();

                    if (isRuleActive("MAX_DAILY_HOURS") && isRuleMandatory("MAX_DAILY_HOURS")) {
                        if (daySlotIndices.size + 1 > effectiveMaxDaily) {
                            solverFailures.add(`Daily limit (${effectiveMaxDaily} periods) reached on ${day} for ${teacherMap.get(tid)?.full_name || tid}`);
                            continue;
                        }
                    }

                    for (let sIdxPos = 0; sIdxPos < activeSlots.length; sIdxPos++) {
                        const slot = activeSlots[sIdxPos];
                        const orderKey = dIdx * 100 + sIdxPos;
                        if (orderKey <= minOrderKey) continue; // symmetry breaking for identical period tasks

                        const slotIdx = slotIndexMap.get(Number(slot.id));
                        const slotKeySuffix = `${day}:${slot.id}`;

                        if (occupiedSectionSlots.has(`${task.sectionObj.id}:${slotKeySuffix}`)) continue;
                        if (occupiedTeacherSlots.has(`${tid}:${slotKeySuffix}`)) continue;

                        if (isRuleActive("TEACHER_AVAILABILITY") && isRuleMandatory("TEACHER_AVAILABILITY")) {
                            if (teacherUnavailSet.has(`${tid}:${slotKeySuffix}`)) {
                                solverFailures.add(`Teacher ${teacherMap.get(tid)?.full_name || tid} unavailable on ${day} at ${slot.label}`);
                                continue;
                            }
                        }

                        if (daySlotIndices.size > 0) {
                            const consCheck = checkConsecutiveAndBreak(daySlotIndices, slotIdx);
                            if (!consCheck.valid) {
                                solverFailures.add(`Teacher ${teacherMap.get(tid)?.full_name || tid} ${consCheck.reason} on ${day}`);
                                continue;
                            }
                        }

                        // Find best valid rooms at this (day, slot)
                        const freeRooms = [];
                        for (const room of task.eligibleRooms) {
                            const rKey = `${room.id}:${slotKeySuffix}`;
                            if (occupiedRoomSlots.has(rKey)) continue;
                            if (roomUnavailSet.has(rKey)) continue;
                            freeRooms.push(room);
                        }

                        if (!freeRooms.length) {
                            solverFailures.add(`No vacant suitable ${task.isLab ? "laboratory " : ""}room (cap >= ${task.sectionStrength}) on ${day} at ${slot.label}`);
                            continue;
                        }

                        // Sort rooms: for Theory prefer non-lab rooms so labs remain free; prefer best capacity fit + least used
                        freeRooms.sort((a, b) => {
                            if (!task.isLab) {
                                const aLab = isLabRoom(a) ? 1 : 0;
                                const bLab = isLabRoom(b) ? 1 : 0;
                                if (aLab !== bLab) return aLab - bLab;
                            }
                            const capDiff = (Number(a.capacity) - task.sectionStrength) - (Number(b.capacity) - task.sectionStrength);
                            if (capDiff !== 0) return capDiff;
                            return (roomUsageCount.get(Number(a.id)) || 0) - (roomUsageCount.get(Number(b.id)) || 0);
                        });

                        // Compute soft heuristic score
                        let score = 0;
                        const sdCount = sectionSubjectDayCount.get(`${task.sectionObj.id}:${task.subjectObj.id}:${day}`) || 0;
                        if (sdCount === 0) score += 50; // spread subject across days
                        else score -= sdCount * 25;

                        if (pref && Array.isArray(pref.preferred_days) && pref.preferred_days.includes(day)) score += 20;
                        if (pref && Array.isArray(pref.preferred_slots) && pref.preferred_slots.includes(slot.slot_code)) score += 20;

                        if (daySlotIndices.size > 0) {
                            const curArr = Array.from(daySlotIndices);
                            const minGap = Math.min(...curArr.map(i => Math.abs(i - slotIdx) - 1));
                            if (minGap === 0) score += 12;
                            else if (minGap === 1) score += 6;
                            else if (minGap > maxGapAllowed) score -= 12;
                        }

                        // Keep top room (plus one alternative room if different type/capacity in case downstream needs it)
                        const roomChoices = freeRooms.slice(0, 2);
                        for (const chosenRoom of roomChoices) {
                            choices.push({
                                tid,
                                day,
                                dIdx,
                                slot,
                                slotIdx,
                                orderKey,
                                room: chosenRoom,
                                score: score - (isLabRoom(chosenRoom) && !task.isLab ? 10 : 0)
                            });
                        }
                    }
                }
            }

            choices.sort((a, b) => b.score - a.score);
            return choices;
        }

        // Group tasks to enforce symmetry breaking on identical period requests
        const groupLastOrderKey = new Map(); // groupKey -> array stack of orderKeys
        const assignment = new Array(tasks.length).fill(null);
        const remainingSet = new Set(tasks.map((_, i) => i));

        const startTime = Date.now();
        const TIME_BUDGET_MS = tasks.length <= 45 ? 4500 : 7500;
        const MAX_NODES = 30000;
        let nodesVisited = 0;
        let timedOut = false;

        function applyChoice(task, choice) {
            const slotKeySuffix = `${choice.day}:${choice.slot.id}`;
            occupiedTeacherSlots.add(`${choice.tid}:${slotKeySuffix}`);
            occupiedRoomSlots.add(`${choice.room.id}:${slotKeySuffix}`);
            occupiedSectionSlots.add(`${task.sectionObj.id}:${slotKeySuffix}`);

            teacherWeeklyLoad.set(choice.tid, (teacherWeeklyLoad.get(choice.tid) || 0) + 1);
            const dayKey = `${choice.tid}:${choice.day}`;
            if (!teacherDaySlots.has(dayKey)) teacherDaySlots.set(dayKey, new Set());
            teacherDaySlots.get(dayKey).add(choice.slotIdx);

            roomUsageCount.set(Number(choice.room.id), (roomUsageCount.get(Number(choice.room.id)) || 0) + 1);
            const sdKey = `${task.sectionObj.id}:${task.subjectObj.id}:${choice.day}`;
            sectionSubjectDayCount.set(sdKey, (sectionSubjectDayCount.get(sdKey) || 0) + 1);

            if (!groupLastOrderKey.has(task.groupKey)) groupLastOrderKey.set(task.groupKey, []);
            groupLastOrderKey.get(task.groupKey).push(choice.orderKey);
        }

        function undoChoice(task, choice) {
            const slotKeySuffix = `${choice.day}:${choice.slot.id}`;
            occupiedTeacherSlots.delete(`${choice.tid}:${slotKeySuffix}`);
            occupiedRoomSlots.delete(`${choice.room.id}:${slotKeySuffix}`);
            occupiedSectionSlots.delete(`${task.sectionObj.id}:${slotKeySuffix}`);

            teacherWeeklyLoad.set(choice.tid, Math.max(0, (teacherWeeklyLoad.get(choice.tid) || 1) - 1));
            const dayKey = `${choice.tid}:${choice.day}`;
            teacherDaySlots.get(dayKey)?.delete(choice.slotIdx);

            roomUsageCount.set(Number(choice.room.id), Math.max(0, (roomUsageCount.get(Number(choice.room.id)) || 1) - 1));
            const sdKey = `${task.sectionObj.id}:${task.subjectObj.id}:${choice.day}`;
            sectionSubjectDayCount.set(sdKey, Math.max(0, (sectionSubjectDayCount.get(sdKey) || 1) - 1));

            groupLastOrderKey.get(task.groupKey)?.pop();
        }

        function backtrack() {
            if (remainingSet.size === 0) return true;
            nodesVisited++;
            if (nodesVisited > MAX_NODES || (Date.now() - startTime) > TIME_BUDGET_MS) {
                timedOut = true;
                return false;
            }

            // Dynamic MRV: pick unassigned task with fewest valid choices (forward checking)
            let bestTaskIdx = -1;
            let bestChoices = null;

            // To avoid O(N^2) heavy scans on very large batch runs while keeping MRV exact for class schedules,
            // examine all remaining tasks when <= 100, or sample prioritized tasks if huge.
            for (const idx of remainingSet) {
                const task = tasks[idx];
                const stack = groupLastOrderKey.get(task.groupKey);
                const minOrder = stack && stack.length ? stack[stack.length - 1] : -1;
                const choices = getValidChoicesForTask(task, minOrder);

                if (choices.length === 0) {
                    // Forward-checking failure: this task cannot be placed in current partial assignment -> backtrack!
                    return false;
                }

                // Prefer lab tasks or strictly fewer choices
                if (bestChoices === null ||
                    choices.length < bestChoices.length ||
                    (choices.length === bestChoices.length && task.isLab && !tasks[bestTaskIdx].isLab)) {
                    bestTaskIdx = idx;
                    bestChoices = choices;
                    if (choices.length === 1) break; // Unit propagation shortcut
                }
            }

            if (bestTaskIdx === -1 || !bestChoices || !bestChoices.length) return false;

            const chosenTask = tasks[bestTaskIdx];
            remainingSet.delete(bestTaskIdx);

            // Cap branching per node so search explores deeply without blowing up on symmetric slots
            const maxBranch = Math.min(bestChoices.length, 18);
            for (let c = 0; c < maxBranch; c++) {
                const choice = bestChoices[c];
                applyChoice(chosenTask, choice);
                assignment[bestTaskIdx] = choice;

                if (backtrack()) return true;

                assignment[bestTaskIdx] = null;
                undoChoice(chosenTask, choice);
                if (timedOut) break;
            }

            remainingSet.add(bestTaskIdx);
            return false;
        }

        // Order initial tasks so labs and tightest subjects are encountered first in tie-breaks
        tasks.sort((a, b) => {
            if (a.isLab !== b.isLab) return a.isLab ? -1 : 1;
            if (a.eligibleRooms.length !== b.eligibleRooms.length) return a.eligibleRooms.length - b.eligibleRooms.length;
            return a.taskIndex - b.taskIndex;
        });

        const solved = backtrack();

        if (!solved) {
            const reasons = Array.from(solverFailures).slice(0, 6);
            if (!reasons.length) {
                reasons.push(
                    timedOut
                        ? "No complete conflict-free schedule could be found within the solver time limit under current constraints."
                        : "Constraints are mutually unsatisfiable — no conflict-free assignment exists for all requested periods."
                );
            }
            return res.status(422).json({
                success: false,
                status: "Generation Failed",
                stage: "solver",
                message: reasons[0],
                reasons,
                suggestions: [
                    "Select additional vacant classrooms or larger rooms matching section strength.",
                    "Assign alternate qualified teachers or relax strict daily/consecutive period limits in Timetable Rules.",
                    "Reduce total requested weekly periods or increase available daily time slots."
                ],
                statistics: {
                    generated: 0,
                    scheduled: 0,
                    unresolved: tasks.length,
                    saved: 0,
                    teachersAssigned: 0,
                    roomsUtilized: 0,
                    nodesExplored: nodesVisited,
                    appliedRulesCount: Object.keys(rulesMap).length
                },
                validation: { passed: false, errors: reasons.map(m => ({ type: "SOLVER_UNSATISFIABLE", message: m })) },
                timetable: [],
                conflicts: reasons.map(reason => ({ reason }))
            });
        }

        // Build generated timetable entries
        const generated = tasks.map((task, idx) => {
            const choice = assignment[idx];
            const tObj = teacherMap.get(choice.tid);
            return {
                class_id: task.classObj.id,
                class_name: task.classObj.name,
                section_id: task.sectionObj.id,
                section_name: task.sectionObj.name,
                subject_id: task.subjectObj.id,
                subject_name: task.subjectObj.name,
                subject_code: task.subjectObj.code,
                subject_type: task.subjectObj.subject_type,
                teacher_id: choice.tid,
                teacher_name: tObj?.full_name || "",
                room_id: choice.room.id,
                room_number: choice.room.room_number,
                room_type: choice.room.room_type,
                room_capacity: choice.room.capacity,
                time_slot_id: choice.slot.id,
                slot_code: choice.slot.slot_code,
                slot_label: choice.slot.label,
                start_time: choice.slot.start_time,
                end_time: choice.slot.end_time,
                day_of_week: choice.day
            };
        });

        // =========================================================================
        // STAGE 3: POST-GENERATION VALIDATION PASS
        // =========================================================================
        const validation = await validateTimetableBatch(pool, generated, {
            replaceClassId: replace_existing && class_id ? Number(class_id) : null,
            rulesMap,
            scheduleConfig
        });

        const uniqueTeachers = new Set(generated.map(g => g.teacher_id));
        const uniqueRooms = new Set(generated.map(g => g.room_id));

        if (!validation.passed) {
            return res.status(422).json({
                success: false,
                status: "Validation Failed",
                stage: "post_validation",
                message: validation.errors[0]?.message || "Post-generation validation failed.",
                reasons: validation.errors.map(e => e.message),
                suggestions: ["Adjust resource availability, rooms, or timetable rules and retry."],
                statistics: {
                    generated: 0,
                    scheduled: 0,
                    unresolved: tasks.length,
                    saved: 0,
                    teachersAssigned: uniqueTeachers.size,
                    roomsUtilized: uniqueRooms.size,
                    appliedRulesCount: Object.keys(rulesMap).length
                },
                validation,
                timetable: [],
                conflicts: validation.errors
            });
        }

        // =========================================================================
        // STAGE 4: ATOMIC TRANSACTIONAL SAVE (ONLY WHEN save=true AND VALIDATED)
        // =========================================================================
        let saved = 0;
        let savedRows = [];
        if (save && generated.length > 0) {
            const client = await pool.connect();
            try {
                await client.query("BEGIN");
                await client.query("SELECT pg_advisory_xact_lock(hashtext('timetable_lock'))");

                // Re-validate inside advisory lock to guarantee zero race conditions
                const lockedValidation = await validateTimetableBatch(client, generated, {
                    replaceClassId: replace_existing && class_id ? Number(class_id) : null,
                    rulesMap,
                    scheduleConfig
                });

                if (!lockedValidation.passed) {
                    await client.query("ROLLBACK");
                    return res.status(409).json({
                        success: false,
                        status: "Validation Failed",
                        stage: "locked_validation",
                        message: lockedValidation.errors[0]?.message || "Concurrent modification caused a conflict.",
                        reasons: lockedValidation.errors.map(e => e.message),
                        validation: lockedValidation,
                        timetable: [],
                        conflicts: lockedValidation.errors
                    });
                }

                if (replace_existing && class_id) {
                    await client.query(`DELETE FROM timetable WHERE class_id = $1`, [Number(class_id)]);
                }

                for (const entry of generated) {
                    const insRes = await client.query(
                        `INSERT INTO timetable
                        (
                            academic_year_id,
                            class_id,
                            section_id,
                            subject_id,
                            teacher_id,
                            room_id,
                            time_slot_id,
                            day_of_week,
                            status,
                            entry_type,
                            created_by
                        )
                        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'scheduled','regular',$9)
                        RETURNING *`,
                        [
                            resolvedYearId,
                            entry.class_id,
                            entry.section_id,
                            entry.subject_id,
                            entry.teacher_id,
                            entry.room_id,
                            entry.time_slot_id,
                            entry.day_of_week,
                            req.user?.id || null
                        ]
                    );
                    savedRows.push(insRes.rows[0]);
                    saved++;
                }

                await client.query(
                    `INSERT INTO audit_logs (user_id, action, entity, entity_id, description)
                     VALUES ($1, 'generate', 'Timetable Generator', $2, $3)`,
                    [
                        req.user?.id || null,
                        class_id ? String(class_id) : "batch",
                        `Generated and saved ${saved} conflict-free timetable entries (0 hard conflicts)`
                    ]
                );

                await client.query("COMMIT");
            } catch (err) {
                await client.query("ROLLBACK");
                throw err;
            } finally {
                client.release();
            }
        }

        res.json({
            success: true,
            status: "Successfully Generated",
            message: save
                ? `Zero-conflict timetable generated and saved successfully (${saved} periods scheduled, 0 conflicts).`
                : `Zero-conflict timetable generated and validated (${generated.length} periods scheduled, 0 conflicts).`,
            statistics: {
                generated: generated.length,
                scheduled: generated.length,
                unresolved: 0,
                saved,
                teachersAssigned: uniqueTeachers.size,
                roomsUtilized: uniqueRooms.size,
                nodesExplored: nodesVisited,
                appliedRulesCount: Object.keys(rulesMap).length
            },
            validation: {
                passed: true,
                errors: []
            },
            timetable: generated,
            savedRows,
            conflicts: []
        });
    } catch (error) {
        console.error("Timetable generation error:", error);
        res.status(500).json({
            success: false,
            status: "Generation Failed",
            message: "Timetable generation failed: " + error.message,
            reasons: [error.message],
            error: error.message
        });
    }
}

module.exports = {
    generateTimetable
};
