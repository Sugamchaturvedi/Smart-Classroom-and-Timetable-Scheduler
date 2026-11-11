-- ==============================================================================
-- SMART CLASSROOM & TIMETABLE SCHEDULER
-- SUPABASE SECURITY ADVISOR REMEDIATION & ROW LEVEL SECURITY (RLS) POLICIES
-- ==============================================================================
-- This migration addresses all 27 Supabase Security Advisor "RLS Disabled in Public"
-- errors by enabling Row Level Security across all 27 public tables and applying
-- granular, role-based access control policies conforming to the Principle of
-- Least Privilege and Supabase Postgres Best Practices.
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- STEP 1: REVOKE OVERLY BROAD PUBLIC PRIVILEGES (Principle of Least Privilege)
-- ------------------------------------------------------------------------------
-- Revoke default wide-open permissions granted to anon and authenticated roles.
-- The trusted Node.js/Express backend connects directly as 'postgres' (BYPASSRLS).
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon, authenticated;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon, authenticated;
REVOKE ALL ON ALL ROUTINES IN SCHEMA public FROM anon, authenticated;

-- Grant minimal SELECT permissions on academic public catalog tables
GRANT SELECT ON public.programs TO anon, authenticated;
GRANT SELECT ON public.departments TO anon, authenticated;
GRANT SELECT ON public.academic_years TO anon, authenticated;
GRANT SELECT ON public.semesters TO anon, authenticated;
GRANT SELECT ON public.classes TO anon, authenticated;
GRANT SELECT ON public.sections TO anon, authenticated;
GRANT SELECT ON public.subjects TO anon, authenticated;
GRANT SELECT ON public.class_subjects TO anon, authenticated;
GRANT SELECT ON public.teacher_subjects TO anon, authenticated;
GRANT SELECT ON public.buildings TO anon, authenticated;
GRANT SELECT ON public.rooms TO anon, authenticated;
GRANT SELECT ON public.time_slots TO anon, authenticated;
GRANT SELECT ON public.room_availability TO anon, authenticated;
GRANT SELECT ON public.teacher_availability TO anon, authenticated;
GRANT SELECT ON public.teachers TO anon, authenticated;
GRANT SELECT ON public.timetable TO anon, authenticated;
GRANT SELECT ON public.announcements TO anon, authenticated;
GRANT SELECT ON public.study_plans TO anon, authenticated;
GRANT SELECT ON public.timetable_rules TO authenticated;
GRANT SELECT, UPDATE ON public.notifications TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.timetable_change_requests TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.teacher_preferences TO authenticated;

-- ------------------------------------------------------------------------------
-- STEP 2: ENABLE ROW LEVEL SECURITY ON ALL 27 PUBLIC TABLES
-- ------------------------------------------------------------------------------
ALTER TABLE public.academic_years ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.announcements ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.buildings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.class_subjects ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.classes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.departments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.programs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.room_availability ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rooms ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.semesters ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.students ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.study_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.subjects ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.substitute_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.teacher_absences ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.teacher_availability ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.teacher_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.teacher_subjects ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.teachers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.time_slots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.timetable ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.timetable_change_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.timetable_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;

-- ------------------------------------------------------------------------------
-- STEP 3: CREATE INDEXES FOR OPTIMAL RLS POLICY EVALUATION
-- ------------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_students_email ON public.students(LOWER(email));
CREATE INDEX IF NOT EXISTS idx_teacher_absences_teacher_id ON public.teacher_absences(teacher_id);
CREATE INDEX IF NOT EXISTS idx_substitute_assignments_sub_teacher ON public.substitute_assignments(substitute_teacher_id);

-- ------------------------------------------------------------------------------
-- STEP 4: CLEAN UP ANY OLD POLICIES TO PREVENT DUPLICATES
-- ------------------------------------------------------------------------------
DO $$
DECLARE
    pol RECORD;
BEGIN
    FOR pol IN 
        SELECT schemaname, tablename, policyname 
        FROM pg_policies 
        WHERE schemaname = 'public'
    LOOP
        EXECUTE format('DROP POLICY IF EXISTS %I ON %I.%I', pol.policyname, pol.schemaname, pol.tablename);
    END LOOP;
END $$;

-- ------------------------------------------------------------------------------
-- STEP 5: DEFINE RLS POLICIES FOR EACH TABLE CATEGORY
-- ------------------------------------------------------------------------------

-- ==============================================================================
-- CATEGORY 1: IDENTITY, SECURITY & AUDITING (users, audit_logs, notifications)
-- ==============================================================================

-- 1. users Table:
-- Highly sensitive. No anonymous access. Users can read their own profile; Admins can manage all.
CREATE POLICY users_select_own ON public.users
    FOR SELECT TO authenticated
    USING (
        id = (NULLIF((SELECT current_setting('request.jwt.claim.sub', true)), ''))::int 
        OR LOWER(email) = LOWER((SELECT current_setting('request.jwt.claim.email', true)))
        OR (SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN'
    );

CREATE POLICY users_admin_modify ON public.users
    FOR ALL TO authenticated
    USING ((SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN')
    WITH CHECK ((SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN');

-- 2. audit_logs Table:
-- Sensitive audit trails. No anonymous or standard user access. Admins can view and insert.
CREATE POLICY audit_logs_admin_select ON public.audit_logs
    FOR SELECT TO authenticated
    USING ((SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN');

CREATE POLICY audit_logs_admin_insert ON public.audit_logs
    FOR INSERT TO authenticated
    WITH CHECK ((SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN');

-- 3. notifications Table:
-- Private user inbox. Users access only their own notifications.
CREATE POLICY notifications_user_select ON public.notifications
    FOR SELECT TO authenticated
    USING (
        user_id = (NULLIF((SELECT current_setting('request.jwt.claim.sub', true)), ''))::int
        OR (SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN'
    );

CREATE POLICY notifications_user_update ON public.notifications
    FOR UPDATE TO authenticated
    USING (user_id = (NULLIF((SELECT current_setting('request.jwt.claim.sub', true)), ''))::int)
    WITH CHECK (user_id = (NULLIF((SELECT current_setting('request.jwt.claim.sub', true)), ''))::int);

CREATE POLICY notifications_admin_manage ON public.notifications
    FOR ALL TO authenticated
    USING ((SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN')
    WITH CHECK ((SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN');

-- ==============================================================================
-- CATEGORY 2: FACULTY & STUDENT PERSONAL RECORDS
-- ==============================================================================

-- 4. teachers Table:
-- Public catalog lookup for active teachers; teachers can edit own profile; admin manages all.
CREATE POLICY teachers_public_select ON public.teachers
    FOR SELECT TO anon, authenticated
    USING (is_active = true OR (SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN');

CREATE POLICY teachers_update_own ON public.teachers
    FOR UPDATE TO authenticated
    USING (
        user_id = (NULLIF((SELECT current_setting('request.jwt.claim.sub', true)), ''))::int
        OR (SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN'
    )
    WITH CHECK (
        user_id = (NULLIF((SELECT current_setting('request.jwt.claim.sub', true)), ''))::int
        OR (SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN'
    );

CREATE POLICY teachers_admin_manage ON public.teachers
    FOR ALL TO authenticated
    USING ((SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN')
    WITH CHECK ((SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN');

-- 5. students Table:
-- Private student profiles. No anonymous access. Students view own record; admin manages all.
CREATE POLICY students_select_own ON public.students
    FOR SELECT TO authenticated
    USING (
        LOWER(email) = LOWER((SELECT current_setting('request.jwt.claim.email', true)))
        OR (SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN'
    );

CREATE POLICY students_admin_manage ON public.students
    FOR ALL TO authenticated
    USING ((SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN')
    WITH CHECK ((SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN');

-- 6. teacher_absences Table:
-- Teachers view own leave/absence records; admins manage all.
CREATE POLICY teacher_absences_select_own ON public.teacher_absences
    FOR SELECT TO authenticated
    USING (
        teacher_id IN (
            SELECT id FROM public.teachers 
            WHERE user_id = (NULLIF((SELECT current_setting('request.jwt.claim.sub', true)), ''))::int
        )
        OR (SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN'
    );

CREATE POLICY teacher_absences_admin_manage ON public.teacher_absences
    FOR ALL TO authenticated
    USING ((SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN')
    WITH CHECK ((SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN');

-- 7. substitute_assignments Table:
-- Assigned substitute or absent teacher can view; admin manages.
CREATE POLICY substitute_assignments_select ON public.substitute_assignments
    FOR SELECT TO authenticated
    USING (
        substitute_teacher_id IN (
            SELECT id FROM public.teachers 
            WHERE user_id = (NULLIF((SELECT current_setting('request.jwt.claim.sub', true)), ''))::int
        )
        OR (SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN'
    );

CREATE POLICY substitute_assignments_admin_manage ON public.substitute_assignments
    FOR ALL TO authenticated
    USING ((SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN')
    WITH CHECK ((SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN');

-- 8. teacher_preferences Table:
-- Faculty member views and updates own preferences; admin reviews.
CREATE POLICY teacher_preferences_own_manage ON public.teacher_preferences
    FOR ALL TO authenticated
    USING (
        teacher_id IN (
            SELECT id FROM public.teachers 
            WHERE user_id = (NULLIF((SELECT current_setting('request.jwt.claim.sub', true)), ''))::int
        )
        OR (SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN'
    )
    WITH CHECK (
        teacher_id IN (
            SELECT id FROM public.teachers 
            WHERE user_id = (NULLIF((SELECT current_setting('request.jwt.claim.sub', true)), ''))::int
        )
        OR (SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN'
    );

-- 9. teacher_availability Table:
-- Publicly readable for scheduling algorithms; teacher edits own; admin manages all.
CREATE POLICY teacher_availability_select ON public.teacher_availability
    FOR SELECT TO anon, authenticated
    USING (true);

CREATE POLICY teacher_availability_manage ON public.teacher_availability
    FOR ALL TO authenticated
    USING (
        teacher_id IN (
            SELECT id FROM public.teachers 
            WHERE user_id = (NULLIF((SELECT current_setting('request.jwt.claim.sub', true)), ''))::int
        )
        OR (SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN'
    )
    WITH CHECK (
        teacher_id IN (
            SELECT id FROM public.teachers 
            WHERE user_id = (NULLIF((SELECT current_setting('request.jwt.claim.sub', true)), ''))::int
        )
        OR (SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN'
    );

-- 10. timetable_change_requests Table:
-- Teachers view and create own requests; admin reviews and resolves.
CREATE POLICY timetable_change_requests_select ON public.timetable_change_requests
    FOR SELECT TO authenticated
    USING (
        teacher_id IN (
            SELECT id FROM public.teachers 
            WHERE user_id = (NULLIF((SELECT current_setting('request.jwt.claim.sub', true)), ''))::int
        )
        OR (SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN'
    );

CREATE POLICY timetable_change_requests_insert ON public.timetable_change_requests
    FOR INSERT TO authenticated
    WITH CHECK (
        teacher_id IN (
            SELECT id FROM public.teachers 
            WHERE user_id = (NULLIF((SELECT current_setting('request.jwt.claim.sub', true)), ''))::int
        )
        OR (SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN'
    );

CREATE POLICY timetable_change_requests_admin_manage ON public.timetable_change_requests
    FOR ALL TO authenticated
    USING ((SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN')
    WITH CHECK ((SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN');

-- ==============================================================================
-- CATEGORY 3: SCHEDULING & CURRICULUM RULES (timetable, rules, study_plans)
-- ==============================================================================

-- 11. timetable Table:
-- Academic timetable is public for viewing; Admin manages all; Teacher can edit makeup classes.
CREATE POLICY timetable_select_public ON public.timetable
    FOR SELECT TO anon, authenticated
    USING (true);

CREATE POLICY timetable_admin_manage ON public.timetable
    FOR ALL TO authenticated
    USING (
        (SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN'
        OR (
            teacher_id IN (
                SELECT id FROM public.teachers 
                WHERE user_id = (NULLIF((SELECT current_setting('request.jwt.claim.sub', true)), ''))::int
            )
            AND entry_type = 'makeup'
        )
    )
    WITH CHECK (
        (SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN'
        OR (
            teacher_id IN (
                SELECT id FROM public.teachers 
                WHERE user_id = (NULLIF((SELECT current_setting('request.jwt.claim.sub', true)), ''))::int
            )
            AND entry_type = 'makeup'
        )
    );

-- 12. timetable_rules Table:
-- Rules viewable by authenticated users; strictly modifiable by admin.
CREATE POLICY timetable_rules_select ON public.timetable_rules
    FOR SELECT TO authenticated
    USING (true);

CREATE POLICY timetable_rules_admin_manage ON public.timetable_rules
    FOR ALL TO authenticated
    USING ((SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN')
    WITH CHECK ((SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN');

-- 13. study_plans Table:
-- Publicly readable active course plans; teacher of the subject or admin can modify syllabus.
CREATE POLICY study_plans_select ON public.study_plans
    FOR SELECT TO anon, authenticated
    USING (status = 'Active' OR (SELECT current_setting('request.jwt.claim.role', true)) IN ('ADMIN', 'TEACHER'));

CREATE POLICY study_plans_manage ON public.study_plans
    FOR ALL TO authenticated
    USING (
        teacher_id IN (
            SELECT id FROM public.teachers 
            WHERE user_id = (NULLIF((SELECT current_setting('request.jwt.claim.sub', true)), ''))::int
        )
        OR (SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN'
    )
    WITH CHECK (
        teacher_id IN (
            SELECT id FROM public.teachers 
            WHERE user_id = (NULLIF((SELECT current_setting('request.jwt.claim.sub', true)), ''))::int
        )
        OR (SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN'
    );

-- ==============================================================================
-- CATEGORY 4: ACADEMIC CATALOG & MASTER INFRASTRUCTURE
-- (programs, departments, academic_years, semesters, classes, sections, subjects,
--  teacher_subjects, class_subjects, buildings, rooms, time_slots, room_availability, announcements)
-- ==============================================================================

-- 14. programs
CREATE POLICY programs_select ON public.programs FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY programs_admin ON public.programs FOR ALL TO authenticated USING ((SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN') WITH CHECK ((SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN');

-- 15. departments
CREATE POLICY departments_select ON public.departments FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY departments_admin ON public.departments FOR ALL TO authenticated USING ((SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN') WITH CHECK ((SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN');

-- 16. academic_years
CREATE POLICY academic_years_select ON public.academic_years FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY academic_years_admin ON public.academic_years FOR ALL TO authenticated USING ((SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN') WITH CHECK ((SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN');

-- 17. semesters
CREATE POLICY semesters_select ON public.semesters FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY semesters_admin ON public.semesters FOR ALL TO authenticated USING ((SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN') WITH CHECK ((SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN');

-- 18. classes
CREATE POLICY classes_select ON public.classes FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY classes_admin ON public.classes FOR ALL TO authenticated USING ((SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN') WITH CHECK ((SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN');

-- 19. sections
CREATE POLICY sections_select ON public.sections FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY sections_admin ON public.sections FOR ALL TO authenticated USING ((SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN') WITH CHECK ((SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN');

-- 20. subjects
CREATE POLICY subjects_select ON public.subjects FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY subjects_admin ON public.subjects FOR ALL TO authenticated USING ((SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN') WITH CHECK ((SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN');

-- 21. teacher_subjects
CREATE POLICY teacher_subjects_select ON public.teacher_subjects FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY teacher_subjects_admin ON public.teacher_subjects FOR ALL TO authenticated USING ((SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN') WITH CHECK ((SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN');

-- 22. class_subjects
CREATE POLICY class_subjects_select ON public.class_subjects FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY class_subjects_admin ON public.class_subjects FOR ALL TO authenticated USING ((SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN') WITH CHECK ((SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN');

-- 23. buildings
CREATE POLICY buildings_select ON public.buildings FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY buildings_admin ON public.buildings FOR ALL TO authenticated USING ((SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN') WITH CHECK ((SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN');

-- 24. rooms
CREATE POLICY rooms_select ON public.rooms FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY rooms_admin ON public.rooms FOR ALL TO authenticated USING ((SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN') WITH CHECK ((SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN');

-- 25. time_slots
CREATE POLICY time_slots_select ON public.time_slots FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY time_slots_admin ON public.time_slots FOR ALL TO authenticated USING ((SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN') WITH CHECK ((SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN');

-- 26. room_availability
CREATE POLICY room_availability_select ON public.room_availability FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY room_availability_admin ON public.room_availability FOR ALL TO authenticated USING ((SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN') WITH CHECK ((SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN');

-- 27. announcements
CREATE POLICY announcements_select ON public.announcements FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY announcements_admin ON public.announcements FOR ALL TO authenticated USING ((SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN') WITH CHECK ((SELECT current_setting('request.jwt.claim.role', true)) = 'ADMIN');

COMMIT;
