import express from 'express'
import jwt from 'jsonwebtoken'
import QRCode from 'qrcode'
import prisma from '../prismaClient.js'
import { readImage } from '../images.js'
import requireRole, { denyRole } from '../middleware/requireRole.js'
import { POINTS, MANUAL_ACTIONS, ONE_TIME_ACTIONS, eventPoints } from '../points.js'
import { fromEmail, takenMessage } from '../accountEmail.js'
import { sendVerificationEmail } from '../verification.js'
import { STAFF, wantsEmail } from '../emailPrefs.js'
import { emailAll, readMessage } from '../emailAll.js'
import { hashPassword, passwordProblem } from '../passwords.js'
import { fullName, log } from '../activity.js'
import { duesStandings, payForVip, schoolYearOf, syncVipRoles } from '../dues.js'
import { clubToday } from '../clubTime.js'
import { lastSend, recordSend } from '../emailSends.js'

const router = express.Router()

const ROLES = ['member', 'vip', 'officer', 'jboard', 'treasurer', 'admin', 'advisor']

// Anyone on staff can only be handled by an admin; officers and treasurers are
// left with plain members. The roster puts this gate on the row's checkbox so
// an untouchable row can't even be picked up — this is the same rule on the
// server, which is the one that actually matters.
//
// It covers creating as well as deleting, and for the same reason: an officer
// who could add an admin could add themselves a second account and log into it.
//
// An account with no member row yet ('user' — signed up, still short of the
// email link or the waiver) is on the same footing as a plain member, and so
// is a VIP (a member who's paid this year's dues).
function canManage(actorRole, targetRole) {
    return actorRole === 'admin' || ['member', 'vip', 'user'].includes(targetRole)
}

// Roster — whitelisted fields only; passwordHash never leaves the server, and
// the email only goes to officers (the /students table lists people by it). The name, the handle and the picture live on the user row, so they
// come through the relation: /students draws every one of them, and so does
// the leaderboard on /account.
router.get('/', async (req, res) => {
    try {
        const staff = STAFF.includes(req.role)
        // the roster and the dues standings at once — neither waits on the other
        const [members, standing] = await Promise.all([prisma.member.findMany({
            select: {
                userId: true,
                role: true,
                points: true,
                dateJoined: true,
                jboardTeams: true,
                awardsClaimed: true,
                user: {
                    select: {
                        username: true,
                        firstName: true,
                        lastName: true,
                        instagram: true,
                        pictureUrl: true,
                        createdAt: true,
                        email: true,
                        emailClub: true
                    }
                }
            },
            orderBy: { dateJoined: 'asc' }
        }),
        // Staff get each address and whether the dashboard's "Email All" may
        // include it (their choice, or their role's default); nobody else
        // sees either. The same goes for where someone stands on this year's
        // dues — /students filters on paid and unpaid (duesStandings in
        // src/dues.js).
        staff ? duesStandings(prisma) : null])
        // a member whose account went between reading the two (deleted
        // while this was being asked) has no user to show — left off rather
        // than failing the whole list
        res.json(members.filter((row) => row.user).map(({ user, ...row }) => {
            const { email, emailClub, ...rest } = user
            return {
                ...row,
                ...(staff ? { dues: standing(row) } : {}),
                user: staff
                    ? { ...rest, email, emailClub: wantsEmail(emailClub, row.role) }
                    : rest
            }
        }))
    } catch (err) {
        console.error(err.message)
        res.sendStatus(500)
    }
})

// Officer+: everyone's handle and name, nothing else — the check-in page's
// "add by username" suggestions, which don't need the whole roster.
router.get('/names', requireRole('officer'), async (req, res) => {
    try {
        const rows = await prisma.member.findMany({
            select: { user: { select: { username: true, firstName: true, lastName: true } } },
            orderBy: { dateJoined: 'asc' }
        })
        res.json(rows.map((row) => row.user))
    } catch (err) {
        console.error(err.message)
        res.sendStatus(500)
    }
})

// Officer+: accounts with no membership yet — signed up, but the email link or
// the waiver is still outstanding (see promoteIfEligible in authRoutes). Kept
// apart from GET / on purpose: that one is the roster check-in reads and the
// leaderboard ranks, and neither should see someone who isn't a member.
//
// Shaped like a GET / row so /students can lay them in the same table: role
// 'user', and no points or join date because there's no member row to hold them.
router.get('/accounts', requireRole('officer'), async (req, res) => {
    try {
        const users = await prisma.user.findMany({
            where: { member: null },
            select: {
                userId: true,
                username: true,
                firstName: true,
                lastName: true,
                instagram: true,
                pictureUrl: true,
                createdAt: true,
                email: true,
                emailVerified: true,
                waiverSigned: true
            },
            orderBy: { createdAt: 'asc' }
        })
        res.json(users.map(({ userId, ...user }) => ({
            userId,
            role: 'user',
            points: null,
            dateJoined: null,
            user
        })))
    } catch (err) {
        console.error(err.message)
        res.sendStatus(500)
    }
})

// "rsvp'd" on /account: signed up and not happened yet — a seat, a place on
// the waitlist, or a spot offered off it. (Once the day passes an rsvp turns
// into attended or absent, so nothing here is in the past.)
const HOLDING = ['rsvped', 'waitlisted', 'offered']

router.get('/me', async (req, res) => {
    try {
        const me = await prisma.member.findUnique({
            where: { userId: req.userId },
            include: {
                user: {
                    select: {
                        username: true,
                        email: true,
                        firstName: true,
                        lastName: true,
                        instagram: true,
                        discord: true,
                        pictureUrl: true,
                        emailVerified: true,
                        waiverSigned: true,
                        createdAt: true
                    }
                }
            }
        })
        if (!me) { return res.status(404).json({ message: 'Member profile not found' }) }

        // The four counts on /account's counter, taken off the junction tables
        // rather than stored — a number kept alongside them is a number that can
        // drift out of step with the rows it claims to count.
        const [pastLabs, rsvpLabs, pastEvents, rsvpEvents] = await Promise.all([
            prisma.memberLab.count({ where: { memberId: req.userId, attendanceStatus: 'attended' } }),
            prisma.memberLab.count({ where: { memberId: req.userId, attendanceStatus: { in: HOLDING } } }),
            prisma.memberEvent.count({ where: { memberId: req.userId, attendanceStatus: 'attended' } }),
            prisma.memberEvent.count({ where: { memberId: req.userId, attendanceStatus: { in: HOLDING } } })
        ])

        res.json({ ...me, stats: { pastLabs, rsvpLabs, pastEvents, rsvpEvents } })
    } catch (err) {
        console.error(err.message)
        res.sendStatus(500)
    }
})

// The officer dashboard's "Email All": a message the server sends to everyone
// who wants club-wide email — members unless they've turned it off, staff only
// if they've turned it on (see emailPrefs.js / emailAll.js).
// when it last went out: { sentAt, sent } or null (src/emailSends.js)
router.get('/email-all/last', requireRole('officer'), async (req, res) => {
    try {
        res.json(await lastSend('email_all'))
    } catch (err) {
        console.error(err.message)
        res.sendStatus(500)
    }
})

router.post('/email-all', requireRole('officer'), async (req, res) => {
    const { subject, message, error } = readMessage(req.body)
    if (error) { return res.status(400).json({ message: error }) }

    try {
        const everyone = await prisma.member.findMany({
            select: { role: true, user: { select: { email: true, emailClub: true } } }
        })
        const recipients = everyone
            .filter((row) => wantsEmail(row.user.emailClub, row.role))
            .map((row) => row.user.email)
        if (recipients.length === 0) {
            return res.status(400).json({ message: 'Nobody wants club-wide emails right now' })
        }
        const sent = await emailAll({
            recipients,
            subject,
            message,
            reason: 'You’re getting this because you’re a member of Elemental Beauty. You can turn these emails off on your account page.',
            // through the club's Gmail when it's set, so a big list doesn't
            // use up Resend's daily allowance (see src/email.js)
            prefer: 'gmail'
        })
        await recordSend({ kind: 'email_all', sent, by: req.userId })
        res.json({ message: `Sent to ${sent} ${sent === 1 ? 'person' : 'people'}`, sent })
    } catch (err) {
        console.error(err.message)
        res.status(502).json({ message: err.message })
    }
})

// QR is generated on the fly, never stored. noTimestamp makes the token a pure
// function of userId + QR_SECRET, so the image is identical every time.
router.get('/me/qr', async (req, res) => {
    try {
        const qrToken = jwt.sign({ id: req.userId }, process.env.QR_SECRET, { noTimestamp: true })
        const png = await QRCode.toBuffer(qrToken)
        res.type('png').send(png)
    } catch (err) {
        console.error(err.message)
        res.sendStatus(500)
    }
})

// The history behind /account's five numbers — each tile opens a popup of
// what it counts:
//
//   labs / events   every sign-up, with its status: the "done" tiles show the
//                   attended ones, the "rsvp'd" tiles the ones still ahead
//   awards          points an officer gave by hand, off the activity log
//   feedback        the point each feedback form sent earned, worked out
//                   from the entries (src/feedback.js) — not the log, which
//                   only has the ones sent since it started noting them
//   earlier         points that neither of those explains — the ones from
//                   before the log was kept (or seeded) — so the breakdown
//                   always adds up to the number on the tile
//
// Attendance points are worked out from what each check-in is worth rather
// than stored per row, the same way the counts are: a check-in undone simply
// drops out.
router.get('/me/history', async (req, res) => {
    try {
        const me = await prisma.member.findUnique({ where: { userId: req.userId }, select: { points: true } })
        if (!me) { return res.status(404).json({ message: 'Member profile not found' }) }

        const [labRows, eventRows, awardRows, labFeedback, eventFeedback] = await Promise.all([
            prisma.memberLab.findMany({
                where: { memberId: req.userId },
                select: {
                    attendanceStatus: true,
                    quizPassed: true,
                    lab: { select: { labId: true, title: true, date: true, startTime: true, endTime: true, location: true } }
                }
            }),
            prisma.memberEvent.findMany({
                where: { memberId: req.userId },
                select: {
                    attendanceStatus: true,
                    event: { select: { eventId: true, title: true, date: true, startTime: true, endTime: true, location: true, type: true } }
                }
            }),
            prisma.activityLog.findMany({
                where: { targetId: req.userId, action: 'points_awarded' },
                orderBy: { createdAt: 'desc' },
                select: { activityId: true, points: true, details: true, createdAt: true, actorName: true }
            }),
            prisma.labFeedback.findMany({
                where: { memberId: req.userId },
                select: { createdAt: true, lab: { select: { labId: true, title: true } } }
            }),
            prisma.eventFeedback.findMany({
                where: { memberId: req.userId },
                select: { createdAt: true, event: { select: { eventId: true, title: true } } }
            })
        ])

        const labs = labRows.map(({ lab, attendanceStatus, quizPassed }) => ({
            ...lab,
            status: attendanceStatus,
            quizPassed,
            points: attendanceStatus === 'attended' ? POINTS.lab : 0
        }))
        const events = eventRows.map(({ event, attendanceStatus }) => ({
            ...event,
            status: attendanceStatus,
            points: attendanceStatus === 'attended' ? eventPoints(event.type) : 0
        }))
        const awards = awardRows.map((row) => ({
            id: row.activityId,
            reason: row.details?.reason ?? null,
            // a one-time award taken back — logged as its own negative line
            undone: row.details?.undone === true,
            points: row.points ?? 0,
            at: row.createdAt,
            by: row.actorName
        }))
        const feedback = [
            ...labFeedback.map((row) => ({ kind: 'lab', id: row.lab.labId, title: row.lab.title, at: row.createdAt, points: POINTS.feedback })),
            ...eventFeedback.map((row) => ({ kind: 'event', id: row.event.eventId, title: row.event.title, at: row.createdAt, points: POINTS.feedback }))
        ]
        // newest first, with anything undated (a draft) at the end
        const byDate = (a, b) => (b.date?.getTime() ?? 0) - (a.date?.getTime() ?? 0)
        labs.sort(byDate)
        events.sort(byDate)

        const explained = [...labs, ...events, ...awards, ...feedback].reduce((sum, row) => sum + row.points, 0)
        res.json({ points: me.points, labs, events, awards, feedback, earlier: me.points - explained })
    } catch (err) {
        console.error(err.message)
        res.sendStatus(500)
    }
})

// Self-edit: destructuring is the whitelist — role and points physically
// can't sneak in because we never read them from the body.
//
// Everything editable on /account is on the user row, and deliberately so: the
// form is offered to somebody with an account and no membership too, so it can't
// depend on a member row existing. The email is what's edited, and the username
// is its first half (see accountEmail.js), so the two always move together; a
// new address has to be verified again.
router.put('/me', async (req, res) => {
    const { firstName, lastName, profilePicture, emailClub } = req.body

    const data = {}
    if (firstName !== undefined) {
        if (!String(firstName).trim()) { return res.status(400).json({ message: 'firstName cannot be empty' }) }
        data.firstName = String(firstName).trim()
    }
    if (lastName !== undefined) {
        if (!String(lastName).trim()) { return res.status(400).json({ message: 'lastName cannot be empty' }) }
        data.lastName = String(lastName).trim()
    }
    if (req.body.email !== undefined) {
        const { email, username, error } = fromEmail(req.body.email)
        if (error) { return res.status(400).json({ message: error }) }
        data.email = email
        data.username = username
    }
    // the socials card's two handles: both optional, so blank clears one
    for (const field of ['instagram', 'discord']) {
        if (req.body[field] !== undefined) {
            data[field] = String(req.body[field] ?? '').trim().slice(0, 60) || null
        }
    }
    // the club-wide email opt-out (see schema.prisma)
    if (emailClub !== undefined) { data.emailClub = emailClub === true }
    // the address /account was handed (GET /api/img/...) is the photo it
    // already has
    if (readImage(profilePicture) !== undefined) { data.profilePicture = profilePicture }

    try {
        const existing = await prisma.user.findUnique({ where: { userId: req.userId } })
        if (!existing) { return res.status(404).json({ message: 'Account not found' }) }
        // a new address is an unproven one, whatever the old one's state was
        if (data.email && data.email !== existing.email) { data.emailVerified = false }

        const me = await prisma.user.update({
            where: { userId: req.userId },
            data,
            select: {
                userId: true,
                username: true,
                email: true,
                firstName: true,
                lastName: true,
                instagram: true,
                discord: true,
                pictureUrl: true,
                emailVerified: true,
                waiverSigned: true,
                emailClub: true,
                createdAt: true
            }
        })
        // a new address gets its own confirmation link (it doesn't undo a
        // membership — that's already been earned)
        if (data.emailVerified === false) {
            await sendVerificationEmail(me).catch((err) =>
                console.error(`Verification email failed: ${err.message}`))
        }
        res.json(me)
    } catch (err) {
        if (err.code === 'P2002') { return res.status(409).json({ message: takenMessage(err, data.username) }) }
        if (err.code === 'P2025') { return res.status(404).json({ message: 'Account not found' }) }
        console.error(err.message)
        res.sendStatus(500)
    }
})

// Admin only: the new semester's points reset, from "reset points" on
// /analytics. Everyone's points go back to what their one-time awards
// (ONE_TIME_ACTIONS: following on instagram, joining the discord) gave them —
// members.awards_claimed is the record of who has which — and everything else
// goes: labs, events, reposts, feedback, VIP and anything set by hand. Someone
// set by hand to less than those awards are worth keeps what they have.
//
// Each member whose points change gets a line in the log (reason
// 'semester_reset', with the before and after), which is what keeps their
// points history adding up. The page asks the admin to type CLEAR first; the
// server asks for it too, so nothing but that popup can set it off.
//
// Admins and no one else. The advisor ranks with admin, so requireRole alone
// would let them by; they're turned away here by name as well as by the
// advisor's read-only rule (src/middleware/advisor.js).
router.post('/points/reset', requireRole('admin'), denyRole('advisor'), async (req, res) => {
    if (req.body?.confirm !== 'CLEAR') {
        return res.status(400).json({ message: 'Type CLEAR to reset everyone’s points' })
    }

    try {
        const reset = await prisma.$transaction(async (tx) => {
            // locked for the length of the reset, so a check-in landing halfway
            // through waits for it rather than being wiped out by it
            const rows = await tx.$queryRaw`
                SELECT m.user_id, m.points, m.awards_claimed, u.first_name, u.last_name, u.username
                FROM members m JOIN users u ON u.user_id = m.user_id
                FOR UPDATE OF m`
            const changes = rows
                .map((row) => {
                    const kept = row.awards_claimed
                        .filter((award) => ONE_TIME_ACTIONS.includes(award))
                        .reduce((sum, award) => sum + POINTS[award], 0)
                    const user = { firstName: row.first_name, lastName: row.last_name, username: row.username }
                    return { userId: row.user_id, name: fullName(user), from: row.points, to: Math.min(kept, row.points) }
                })
                .filter((change) => change.to !== change.from)

            // one write per new total — there are only a few (0, 2, 4)
            const byTotal = new Map()
            for (const change of changes) {
                byTotal.set(change.to, [...(byTotal.get(change.to) ?? []), change.userId])
            }
            for (const [to, userIds] of byTotal) {
                await tx.member.updateMany({ where: { userId: { in: userIds } }, data: { points: to } })
            }

            if (changes.length > 0) {
                const actor = await tx.user.findUnique({
                    where: { userId: req.userId },
                    select: { firstName: true, lastName: true, username: true }
                })
                await tx.activityLog.createMany({
                    data: changes.map((change) => ({
                        actorId: req.userId,
                        actorName: fullName(actor),
                        action: 'points_awarded',
                        targetId: change.userId,
                        targetName: change.name,
                        points: change.to - change.from,
                        details: { reason: 'semester_reset', from: change.from, to: change.to }
                    }))
                })
            }
            return { members: changes.length, points: changes.reduce((sum, change) => sum + change.from - change.to, 0) }
        })
        res.json({
            message: `Reset points for ${reset.members} ${reset.members === 1 ? 'member' : 'members'}`,
            ...reset
        })
    } catch (err) {
        console.error(err.message)
        res.sendStatus(500)
    }
})

// J-board and up: one person as /students' row popup shows them — the five
// numbers on their /account counter, their email, the handles they've given
// (instagram, discord) and their role (a VIP gets the crown). An account with
// no membership yet has no counter to show, so its numbers come back zero.
router.get('/:id/card', requireRole('jboard'), async (req, res) => {
    const userId = parseInt(req.params.id)
    if (isNaN(userId)) { return res.status(400).json({ message: 'Invalid member id' }) }
    try {
        const user = await prisma.user.findUnique({
            where: { userId },
            select: {
                userId: true, username: true, email: true, firstName: true, lastName: true,
                instagram: true, discord: true, pictureUrl: true,
                member: { select: { role: true, points: true } }
            }
        })
        if (!user) { return res.status(404).json({ message: 'Not found' }) }
        const [pastLabs, rsvpLabs, pastEvents, rsvpEvents] = await Promise.all([
            prisma.memberLab.count({ where: { memberId: userId, attendanceStatus: 'attended' } }),
            prisma.memberLab.count({ where: { memberId: userId, attendanceStatus: { in: HOLDING } } }),
            prisma.memberEvent.count({ where: { memberId: userId, attendanceStatus: 'attended' } }),
            prisma.memberEvent.count({ where: { memberId: userId, attendanceStatus: { in: HOLDING } } })
        ])
        // this year's dues paid — a VIP, j-board included (who keep their role)
        const paid = await prisma.duesPayment.findUnique({
            where: { memberId_schoolYear: { memberId: userId, schoolYear: schoolYearOf(clubToday()) } },
            select: { duesId: true }
        })
        const { member, ...rest } = user
        res.json({
            ...rest,
            role: member?.role ?? 'user',
            points: member?.points ?? 0,
            duesPaid: Boolean(paid),
            stats: { pastLabs, rsvpLabs, pastEvents, rsvpEvents }
        })
    } catch (err) {
        console.error(err.message)
        res.sendStatus(500)
    }
})

// Officer+: award points for social-media actions. The action name picks the
// value server-side — clients never send a point amount, so the values in
// points.js are the only amounts that can ever be granted. Attendance points
// are NOT awardable here; they happen automatically at check-in/admission.
// A one-time one (ONE_TIME_ACTIONS) already given is refused with a 409.
// J-board can't touch anyone's points — this, PUT or DELETE below.
router.post('/:id/points', requireRole('officer'), denyRole('jboard'), async (req, res) => {
    const targetId = parseInt(req.params.id)
    if (isNaN(targetId)) { return res.status(400).json({ message: 'Invalid member id' }) }

    const { action } = req.body
    if (!MANUAL_ACTIONS.includes(action)) {
        return res.status(400).json({ message: `action must be one of: ${MANUAL_ACTIONS.join(', ')}` })
    }
    const once = ONE_TIME_ACTIONS.includes(action)

    try {
        // the award and its line in the log land together or not at all —
        // the log is what a member's points history reads it back from
        const updated = await prisma.$transaction(async (tx) => {
            // a one-time award is marked as had in the same write that gives
            // it, and only if it wasn't already — so two clicks at once can't
            // both land
            const given = await tx.member.updateMany({
                where: { userId: targetId, ...(once ? { NOT: { awardsClaimed: { has: action } } } : {}) },
                data: { points: { increment: POINTS[action] }, ...(once ? { awardsClaimed: { push: action } } : {}) }
            })
            if (given.count === 0) {
                const exists = await tx.member.findUnique({ where: { userId: targetId }, select: { userId: true } })
                throw Object.assign(new Error(exists ? 'They’ve already had points for that' : 'Member not found'), { status: exists ? 409 : 404 })
            }
            const member = await tx.member.findUnique({ where: { userId: targetId } })
            await log({
                actorId: req.userId,
                action: 'points_awarded',
                targetId,
                points: POINTS[action],
                details: { reason: action }
            }, tx)
            return member
        })
        res.json({ message: `+${POINTS[action]} points for ${action}`, points: updated.points, awardsClaimed: updated.awardsClaimed })
    } catch (err) {
        if (err.status) { return res.status(err.status).json({ message: err.message }) }
        console.error(err.message)
        res.sendStatus(500)
    }
})

// Officer+ (not j-board): take back a one-time award — the same button on
// /students, clicked again. Their points go down by what it gave (never below
// 0, if they've since been set lower by hand), it's no longer marked as had,
// and the log gets the negative line, which their points history shows.
router.delete('/:id/points/:action', requireRole('officer'), denyRole('jboard'), async (req, res) => {
    const targetId = parseInt(req.params.id)
    if (isNaN(targetId)) { return res.status(400).json({ message: 'Invalid member id' }) }
    const { action } = req.params
    if (!ONE_TIME_ACTIONS.includes(action)) {
        return res.status(400).json({ message: `Only ${ONE_TIME_ACTIONS.join(' and ')} can be taken back` })
    }

    try {
        const updated = await prisma.$transaction(async (tx) => {
            const before = await tx.member.findUnique({ where: { userId: targetId }, select: { points: true, awardsClaimed: true } })
            if (!before) { throw Object.assign(new Error('Member not found'), { status: 404 }) }
            const take = Math.min(POINTS[action], before.points)
            // only while it's still marked as had — two undos at once take it once
            const undone = await tx.member.updateMany({
                where: { userId: targetId, awardsClaimed: { has: action } },
                data: {
                    points: { decrement: take },
                    awardsClaimed: { set: before.awardsClaimed.filter((had) => had !== action) }
                }
            })
            if (undone.count === 0) { throw Object.assign(new Error('They haven’t had points for that'), { status: 409 }) }
            await log({
                actorId: req.userId,
                action: 'points_awarded',
                targetId,
                points: -take,
                details: { reason: action, undone: true }
            }, tx)
            return tx.member.findUnique({ where: { userId: targetId } })
        })
        res.json({ message: `Took back the points for ${action}`, points: updated.points, awardsClaimed: updated.awardsClaimed })
    } catch (err) {
        if (err.status) { return res.status(err.status).json({ message: err.message }) }
        console.error(err.message)
        res.sendStatus(500)
    }
})

// Officer+ (not j-board): set someone's points to a number typed by hand, for
// whatever the three awards above don't cover — or to correct a mistake. It's
// logged as an award of the difference (reason 'manual', with the before and
// after), which is what keeps a member's points history adding up: the
// history reads awards back as the change they made.
router.put('/:id/points', requireRole('officer'), denyRole('jboard'), async (req, res) => {
    const targetId = parseInt(req.params.id)
    if (isNaN(targetId)) { return res.status(400).json({ message: 'Invalid member id' }) }

    const { points } = req.body
    if (!Number.isInteger(points) || points < 0) {
        return res.status(400).json({ message: 'points must be a whole number, 0 or more' })
    }

    try {
        const updated = await prisma.$transaction(async (tx) => {
            const before = await tx.member.findUnique({ where: { userId: targetId }, select: { points: true } })
            if (!before) { return null }
            const member = await tx.member.update({ where: { userId: targetId }, data: { points } })
            // nothing changed, nothing to log
            if (points !== before.points) {
                await log({
                    actorId: req.userId,
                    action: 'points_awarded',
                    targetId,
                    points: points - before.points,
                    details: { reason: 'manual', from: before.points, to: points }
                }, tx)
            }
            return member
        })
        if (!updated) { return res.status(404).json({ message: 'Member not found' }) }
        res.json({ message: `Points set to ${updated.points}`, points: updated.points })
    } catch (err) {
        console.error(err.message)
        res.sendStatus(500)
    }
})

// Admin only: add a student from the roster. This is the one place an account
// is created WITH a membership already on it — signing yourself up gets you an
// account and nothing else, and the waiver is what promotes it. An admin
// adding somebody has already done that vouching in person.
//
// The password is a starter one they change from /account, which is why the
// dialog asks for it in plain sight rather than mailing an invitation.
router.post('/', requireRole('admin'), async (req, res) => {
    const { firstName, lastName, password, role = 'member', instagram } = req.body

    if (!firstName?.trim() || !lastName?.trim() || !req.body.email || !password) {
        return res.status(400).json({ message: 'firstName, lastName, email, and password are required' })
    }
    const weak = passwordProblem(password)
    if (weak) { return res.status(400).json({ message: weak }) }
    if (!ROLES.includes(role)) {
        return res.status(400).json({ message: `role must be one of: ${ROLES.join(', ')}` })
    }
    // the username is the email's first half, same as signing up
    const { email, username: handle, error } = fromEmail(req.body.email)
    if (error) { return res.status(400).json({ message: error }) }

    try {
        const passwordHash = await hashPassword(password)

        // One transaction: an account with no membership behind it would show
        // up as a half-added student that the roster can't see.
        const created = await prisma.$transaction(async (tx) => {
            const user = await tx.user.create({
                data: {
                    username: handle,
                    email,
                    passwordHash,
                    firstName: firstName.trim(),
                    lastName: lastName.trim(),
                    instagram: instagram?.trim() || null,
                    emailVerified: true,     // see the note in authRoutes register
                    waiverSigned: true       // vouched for in person by the officer adding them
                }
            })
            await tx.member.create({
                data: { userId: user.userId, role }
            })
            await log({ actorId: req.userId, action: 'member_added', targetId: user.userId, details: { role } }, tx)
            // added as VIP: their dues are marked paid, as on the role pill
            if (role === 'vip') { await payForVip(tx, { memberId: user.userId, actorId: req.userId }) }
            const member = await tx.member.findUnique({ where: { userId: user.userId } })
            return { user, member }
        })

        res.status(201).json({
            userId: created.user.userId,
            username: created.user.username,
            email: created.user.email,
            firstName: created.user.firstName,
            lastName: created.user.lastName,
            instagram: created.user.instagram,
            pictureUrl: created.user.pictureUrl ?? null,
            role: created.member.role,
            points: created.member.points,
            dateJoined: created.member.dateJoined
        })
    } catch (err) {
        if (err.code === 'P2002') {
            return res.status(409).json({ message: takenMessage(err, handle) })
        }
        if (err.code === 'NO_DUES_AMOUNT') { return res.status(400).json({ message: err.message }) }
        console.error(err.message)
        res.sendStatus(500)
    }
})

// Officer+: remove a student. Deleting the USER is what's wanted, not just the
// membership — the roster's confirmation says their points, lab sign-ups and
// event history go with them, and that's the cascade on `users`. Reimbursement
// rows survive with member_id set to null, so the ledger stays intact.
router.delete('/:id', requireRole('officer'), async (req, res) => {
    const targetId = parseInt(req.params.id)
    if (isNaN(targetId)) { return res.status(400).json({ message: 'Invalid member id' }) }
    if (targetId === req.userId) {
        return res.status(400).json({ message: 'Use DELETE /members/me to delete your own account' })
    }

    try {
        // an account that never became a member has no member row, and is
        // removed the same way — as role 'user', with nothing to its name
        const member = await prisma.member.findUnique({ where: { userId: targetId } })
        const account = member ? null : await prisma.user.findUnique({ where: { userId: targetId }, select: { userId: true } })
        if (!member && !account) { return res.status(404).json({ message: 'Member not found' }) }
        const target = member ?? { role: 'user', points: 0 }
        if (!canManage(req.role, target.role)) {
            return res.status(403).json({ message: `Only an admin can remove ${target.role}s` })
        }

        await prisma.$transaction(async (tx) => {
            // written first, while there's still a name to look up
            await log({
                actorId: req.userId,
                action: 'member_removed',
                targetId,
                details: { role: target.role, points: target.points }
            }, tx)
            await tx.user.delete({ where: { userId: targetId } })
        })
        res.json({ message: 'Student removed' })
    } catch (err) {
        if (err.code === 'P2025') { return res.status(404).json({ message: 'Member not found' }) }
        console.error(err.message)
        res.sendStatus(500)
    }
})

// Admin: set the j-board teams a j-board member is on (the side list by the
// role menu on /students) — { teams: [...] }, the whole list, empty for none.
// Only a j-board member has teams; see jboardTeams in schema.prisma. Stored
// in TEAMS order, whatever order they were picked in.
const TEAMS = ['communication', 'secretary', 'treasury', 'formula', 'social_media']
router.put('/:id/teams', requireRole('admin'), async (req, res) => {
    const targetId = parseInt(req.params.id)
    if (isNaN(targetId)) { return res.status(400).json({ message: 'Invalid member id' }) }
    const picked = req.body?.teams
    if (!Array.isArray(picked) || picked.some((team) => !TEAMS.includes(team))) {
        return res.status(400).json({ message: `teams must be a list drawn from: ${TEAMS.join(', ')}` })
    }
    const teams = TEAMS.filter((team) => picked.includes(team))

    try {
        const before = await prisma.member.findUnique({ where: { userId: targetId }, select: { role: true, jboardTeams: true } })
        if (!before) { return res.status(404).json({ message: 'Member not found' }) }
        if (before.role !== 'jboard') { return res.status(409).json({ message: 'Only j-board members are on a team' }) }
        const updated = await prisma.$transaction(async (tx) => {
            const member = await tx.member.update({ where: { userId: targetId }, data: { jboardTeams: teams } })
            if (before.jboardTeams.join() !== teams.join()) {
                await log({ actorId: req.userId, action: 'team_changed', targetId, details: { from: before.jboardTeams, to: teams } }, tx)
            }
            return member
        })
        res.json(updated)
    } catch (err) {
        console.error(err.message)
        res.sendStatus(500)
    }
})

// VIP is a member who's paid this year's dues, and the dues decide it
// (syncVipRoles in dues.js). So picking it here is the dues card's "mark paid":
// this year's dues go in the ledger and they're VIP (payForVip). Taking it
// away from someone who's paid is refused — the payment would only make them
// VIP again — and points at the dues card's undo, which is where money comes
// back out. Any other change re-syncs too: someone made a member who's already
// paid this year comes out VIP.
router.put('/:id/role', requireRole('admin'), async (req, res) => {
    const targetId = parseInt(req.params.id)
    if (isNaN(targetId)) { return res.status(400).json({ message: 'Invalid member id' }) }

    const { role } = req.body
    if (!ROLES.includes(role)) {
        return res.status(400).json({ message: `role must be one of: ${ROLES.join(', ')}` })
    }
    if (targetId === req.userId) {
        return res.status(400).json({ message: 'You cannot change your own role' })
    }

    // Becoming the advisor opts them out of the club-wide "Email All". Their
    // role leaves them out by default, but a choice they made as a member
    // would otherwise carry over; they can switch it back on from /account.
    const optOut = role === 'advisor' ? { emailClub: false } : {}

    try {
        const updated = await prisma.$transaction(async (tx) => {
            const before = await tx.member.findUnique({ where: { userId: targetId }, select: { role: true } })

            // No member row: an account that signed up and stopped short of the
            // email link or the waiver ('user' on /students). Giving it a role
            // makes it a member there and then — the admin is vouching for them
            // in person, the same footing as adding a student, so both gates
            // are marked passed the way that route marks them.
            if (!before) {
                const user = await tx.user.findUnique({ where: { userId: targetId }, select: { userId: true } })
                if (!user) { throw Object.assign(new Error('Member not found'), { code: 'P2025' }) }
                await tx.user.update({
                    where: { userId: targetId },
                    data: { emailVerified: true, waiverSigned: true, ...optOut }
                })
                await tx.member.create({ data: { userId: targetId, role } })
                await log({ actorId: req.userId, action: 'role_changed', targetId, details: { from: 'user', to: role } }, tx)
                if (role === 'vip') { await payForVip(tx, { memberId: targetId, actorId: req.userId }) }
                await syncVipRoles(tx)
                return tx.member.findUnique({ where: { userId: targetId } })
            }

            if (before.role === 'vip' && role === 'member') {
                const schoolYear = schoolYearOf(clubToday())
                const paid = await tx.duesPayment.findUnique({ where: { memberId_schoolYear: { memberId: targetId, schoolYear } } })
                if (paid) {
                    throw Object.assign(new Error(`They’ve paid their ${schoolYear} dues, so they stay VIP. To make them a member, take the payment back with “undo” on the dues card in analytics`), { code: 'STILL_PAID' })
                }
            }

            const member = await tx.member.update({
                where: { userId: targetId },
                // j-board teams go with leaving j-board
                data: { role, ...(role === 'jboard' ? {} : { jboardTeams: [] }) }
            })
            if (before.role !== role && role === 'advisor') {
                await tx.user.update({ where: { userId: targetId }, data: optOut })
            }
            if (before.role !== role) {
                await log({ actorId: req.userId, action: 'role_changed', targetId, details: { from: before.role, to: role } }, tx)
            }
            if (role === 'vip') { await payForVip(tx, { memberId: targetId, actorId: req.userId }) }
            await syncVipRoles(tx)
            return tx.member.findUnique({ where: { userId: targetId } })
        })
        res.json(updated)
    } catch (err) {
        if (err.code === 'P2025') { return res.status(404).json({ message: 'Member not found' }) }
        if (err.code === 'NO_DUES_AMOUNT') { return res.status(400).json({ message: err.message }) }
        if (err.code === 'STILL_PAID') { return res.status(409).json({ message: err.message }) }
        // two admins promoting the same account at once: the second finds the
        // member row already made
        if (err.code === 'P2002') { return res.status(409).json({ message: 'They were just made a member. Reload to see it' }) }
        console.error(err.message)
        res.sendStatus(500)
    }
})

export default router
