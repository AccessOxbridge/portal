import { randomInt } from 'node:crypto'
import { NextResponse } from 'next/server'
import { createAdminClient } from '@/utils/supabase/admin'
import { verifyServiceToken } from '@/lib/service-auth'

/**
 * POST /api/service/students
 *
 * Creates a student account for the CRM when a family's first payment clears
 * (the CRM's lead-to-payment funnel). The CRM then sends the "place confirmed"
 * email carrying this login. Decided by Raj on 11 and 13 November 2026: the
 * CRM may create the student's account, with 0 hours.
 *
 * Deliberately narrow:
 *   - it only ever CREATES a student. It never reads, changes, resets or
 *     deletes an existing account: an email that already has an account is
 *     answered `created: false` with no password, and nothing else happens;
 *   - hours are always 0 (staff add hours in the portal as they do today);
 *   - the temporary password is generated here, returned once in the
 *     response, and never logged. The student is asked to change it on first
 *     login (the email says so);
 *   - it sends no email of its own: the CRM's "place confirmed" email is the
 *     welcome, so the family does not get two;
 *   - if a parent account with `parentEmail` exists, it is linked to the new
 *     student, as an admin would on the Parents page.
 *
 * Request:  { name: string, email: string, parentEmail?: string | null, totalHours: 0 }
 * Response: 201 { created: true,  temporaryPassword, loginUrl, studentId, parentLinked }
 *           200 { created: false, temporaryPassword: null, loginUrl }   (already had an account)
 *
 * Auth: Authorization: Bearer <PORTAL_SERVICE_TOKEN> (lib/service-auth.ts).
 */

export const dynamic = 'force-dynamic'
export const revalidate = 0

const STUDENT_ROLE = 'student' as const
const PARENT_ROLE = 'parent' as const
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const APP_URL = (process.env.NEXT_PUBLIC_APP_URL || 'https://app.accessoxbridge.io').replace(/\/$/, '')
const LOGIN_URL = `${APP_URL}/login`

const NO_STORE = { 'cache-control': 'no-store' }

function reply(body: Record<string, unknown>, status: number) {
    return NextResponse.json(body, { status, headers: NO_STORE })
}

/**
 * A 16-character password that meets the portal's own rule (createStudentAccount:
 * 12+ characters, an upper-case letter, a lower-case letter and a number, no
 * spaces). Look-alike characters are left out: it is read off an email.
 */
export function temporaryPassword(): string {
    const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ'
    const lower = 'abcdefghijkmnpqrstuvwxyz'
    const digits = '23456789'
    const all = upper + lower + digits
    const pick = (set: string) => set[randomInt(set.length)]
    const chars = [pick(upper), pick(lower), pick(digits)]
    while (chars.length < 16) chars.push(pick(all))
    for (let i = chars.length - 1; i > 0; i--) {
        const j = randomInt(i + 1)
        ;[chars[i], chars[j]] = [chars[j], chars[i]]
    }
    return chars.join('')
}

export async function POST(req: Request) {
    const auth = verifyServiceToken(req)
    if (!auth.ok) return reply({ error: auth.error }, auth.status)

    let body: Record<string, unknown>
    try {
        body = (await req.json()) as Record<string, unknown>
    } catch {
        return reply({ error: 'invalid JSON' }, 400)
    }

    const name = typeof body.name === 'string' ? body.name.trim() : ''
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : ''
    const parentEmail =
        typeof body.parentEmail === 'string' && EMAIL_RE.test(body.parentEmail.trim())
            ? body.parentEmail.trim().toLowerCase()
            : null

    if (name.length < 2 || name.length > 100) return reply({ error: 'name must be 2 to 100 characters' }, 400)
    if (!EMAIL_RE.test(email)) return reply({ error: 'a valid email is required' }, 400)
    if (body.totalHours !== 0) return reply({ error: 'totalHours must be 0' }, 400)

    const admin = createAdminClient()
    const password = temporaryPassword()

    const { data: created, error: createError } = await admin.auth.admin.createUser({
        email,
        password,
        email_confirm: true,
        user_metadata: { full_name: name },
        app_metadata: { role: STUDENT_ROLE },
    })

    if (createError || !created.user) {
        const message = (createError?.message || '').toLowerCase()
        if (message.includes('already') || message.includes('registered') || message.includes('exists')) {
            // Theirs already: leave it exactly as it is.
            return reply({ created: false, temporaryPassword: null, loginUrl: LOGIN_URL }, 200)
        }
        console.error('service/students: createUser failed:', createError?.message)
        return reply({ error: 'could not create the account' }, 500)
    }

    const studentId = created.user.id

    // The sign-up trigger makes the profile; confirm it is a student before handing out a login.
    const loadProfile = async () => admin.from('profiles').select('id, role').eq('id', studentId).single()
    let { data: profile } = await loadProfile()
    if (!profile) {
        await new Promise((resolve) => setTimeout(resolve, 400))
        ;({ data: profile } = await loadProfile())
    }
    if (!profile || profile.role !== STUDENT_ROLE) {
        console.error('service/students: refused, profile role was not student', { studentId, role: profile?.role ?? null })
        await admin.auth.admin.deleteUser(studentId)
        return reply({ error: 'could not create the account' }, 500)
    }

    let parentLinked = false
    if (parentEmail && parentEmail !== email) {
        const { data: parent } = await admin
            .from('profiles')
            .select('id, role')
            .eq('email', parentEmail)
            .eq('role', PARENT_ROLE)
            .maybeSingle()
        if (parent?.id) {
            const { error: linkError } = await admin
                .from('parent_student_links')
                .insert({ parent_id: parent.id, student_id: studentId, created_by: null })
            if (linkError) {
                // Not fatal: the student can log in; staff can link them on the Parents page.
                console.error('service/students: parent link failed:', linkError.code, linkError.message)
            } else {
                parentLinked = true
            }
        }
    }

    console.info('service/students: created', { studentId, parentLinked })
    return reply({ created: true, temporaryPassword: password, loginUrl: LOGIN_URL, studentId, parentLinked }, 201)
}
