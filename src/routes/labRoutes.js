import express from 'express'
import jwt from 'jsonwebtoken'
import prisma from '../prismaClient.js'
import { Prisma } from '../generated/prisma/client.ts'
import requireRole from '../middleware/requireRole.js'
import { POINTS } from '../points.js'
import { mountRoster, refuseSelf, requireNotAttendee } from './roster.js'
import { mountFeedback } from '../feedback.js'
import { OFFER_HOURS, acceptOffer, confirmSpot, expireOffers, lockParent, offerNext, startsAt } from '../offers.js'
import { PARENT_SELECT, dueBackOnError, dueDateBack, dueOverrideError, payable, paymentDueAt, readDueOverride, readNoDue, resweep } from '../payable.js'
import { enforcePaymentRules, owingLate } from '../payments.js'
import { log } from '../activity.js'
import { readImage } from '../images.js'
import { memo, SHARED_MS } from '../memo.js'
import { seatCounts, standings } from '../seats.js'
import { readEndTime } from '../clubTime.js'
import { walkInRoom, waitlistWalkIn, walkInWaitlisted } from '../walkIns.js'
import { DUES_ANSWERS, duesAnswerProblem, duesLookup, doorOwed, duesUnpaid, readPaidBy, readPrice, settleDues } from '../dues.js'

const router = express.Router()
// the advisor is in both lists below so they see what staff see — drafts,
// every lab unlocked; the changes these lists allow are refused to them
// before any route runs (src/middleware/advisor.js)
const RANK_OFFICER = ['officer', 'jboard', 'treasurer', 'admin', 'advisor']

// Who may write a lab — its details, lesson, quiz and publishing: officers,
// the treasurer and admins, always; j-board only on a lab one of those has
// switched `jboardCanEdit` on for (the "allow j-board to edit" switch in the
// lab's dots menu). Adding a lab, deleting one and flipping that switch stay
// with officers and up. Everyone else in j-board runs a lab's door like any
// officer and signs up for it like a member. Mirrors canEditLab in
// frontend/lib/roles.js.
const LAB_STAFF = ['officer', 'treasurer', 'admin', 'advisor']

async function mayEditLab(req, labId) {
    if (LAB_STAFF.includes(req.role)) { return true }
    if (req.role !== 'jboard' || isNaN(labId)) { return false }
    const lab = await prisma.lab.findUnique({ where: { labId }, select: { jboardCanEdit: true } })
    return lab?.jboardCanEdit === true
}

// the lab's id is in `param` ('id' or 'labId')
function requireLabEditor(param) {
    return async (req, res, next) => {
        try {
            if (await mayEditLab(req, parseInt(req.params[param]))) { return next() }
            res.status(403).json({ message: 'J-board can only edit a lab e-board has opened to them' })
        } catch (err) {
            next(err)
        }
    }
}

// adding, deleting, and the switch itself
function requireLabStaff(req, res, next) {
    if (LAB_STAFF.includes(req.role)) { return next() }
    res.status(403).json({ message: 'Only e-board, the treasurer and admins can do that' })
}

// Preview fields — what a member sees BEFORE passing the quiz
const PREVIEW_SELECT = {
    labId: true, title: true, date: true, startTime: true, endTime: true, location: true, checkinOpen: true,
    // the cover's address, not the cover (GET /api/img/lab/...)
    description: true, imageUrl: true, capacity: true, published: true,
    // whether it's taking sign-ups — the card and page leave the rsvp
    // button off when it isn't
    acceptingRsvps: true,
    // what someone unpaid is charged at the door — read into `dues` below
    nonmemberPrice: true,
    // and when it's due, if set by hand — read into `paymentDueAt` — or
    // that it isn't due by any day ("no due date")
    paymentDueOverride: true, noPaymentDue: true
}

// ?fields=summary — what the calendars and dashboards place a lab with: its
// day, time, place and seats, no description or cover
const SUMMARY_SELECT = {
    labId: true, title: true, date: true, startTime: true, endTime: true, location: true, checkinOpen: true,
    capacity: true, published: true, acceptingRsvps: true, nonmemberPrice: true, paymentDueOverride: true, noPaymentDue: true
}

// 'HH:MM' — what <input type="time"> hands back, same rule as events.
const TIME = /^([01][0-9]|2[0-3]):[0-5][0-9]$/

// The quiz as a member sees it: questions and options in a stable order, and
// never isCorrect — the answer key stays server-side.
const QUIZ_SELECT = {
    orderBy: { questionId: 'asc' },
    select: {
        questionId: true,
        question: true,
        options: {
            orderBy: { optionId: 'asc' },
            select: { optionId: true, answerText: true }
        }
    }
}

// ---- member-visible reads ----

// Seats spoken for. A waitlisted row is NOT one of them — that's the whole
// point of the waitlist — so the count is what fills the cap and nothing else.
// An open waitlist offer holds a seat too (see src/offers.js).
const TAKEN = { attendanceStatus: { in: ['rsvped', 'attended', 'offered'] } }

// Who's queued for a seat once the cap's reached. Not seats, so not in TAKEN —
// but the cards show them on top of the seats ('25/20': 20 seats gone, 5
// waiting), so the lists count them too.
const WAITING = { attendanceStatus: 'waitlisted' }

// Who counts as signed up for the prelab: a spot that's theirs, or held for
// them. Not the waitlist.
const HOLDS_SPOT = ['rsvped', 'attended', 'offered']

// List labs. Always preview fields — full content is unlocked per-lab.
// ?when=upcoming|past derived against today at query time, never stored.
//
// Every row carries the things the cards can't work out for themselves: how
// many seats are gone, how many are waiting behind them, and where the person
// asking stands on it. All come off the junction table — the seats and their
// own row in the same query, the waitlist in one grouped count — rather than
// as a request per card.
router.get('/', async (req, res) => {
    const { when } = req.query
    const summary = req.query.fields === 'summary'

    const where = {}
    if (when === 'upcoming') { where.date = { gte: new Date() } }
    if (when === 'past') { where.date = { lt: new Date() } }

    try {
        // a lab that's only ever been saved as a draft doesn't exist for
        // anyone who can't edit it: j-board sees one only once it's been
        // opened to them, members never
        const staff = LAB_STAFF.includes(req.role)
        if (req.role === 'jboard') { where.OR = [{ published: true }, { jboardCanEdit: true }] }
        else if (!staff) { where.published = true }
        const officer = RANK_OFFICER.includes(req.role)
        // The rows are the same for everyone of a kind (staff, j-board,
        // members), and so are the seat counts — both are kept (src/memo.js,
        // src/seats.js) until a lab or a sign-up is written, so a page load
        // reads only this person's own rows. ?when= moves with the clock, so
        // it's asked fresh.
        const kind = staff ? 'staff' : req.role === 'jboard' ? 'jboard' : 'member'
        const keep = (name, read) => when ? read() : memo(`labs:rows:${name}:${kind}:${officer}:${summary}`, SHARED_MS, read)
        const [owe, labs, seats, mine, drafted] = await Promise.all([
            duesLookup(prisma, req.userId),
            keep('list', () => prisma.lab.findMany({
                where,
                select: {
                    ...(summary ? SUMMARY_SELECT : PREVIEW_SELECT),
                    ...(officer ? { jboardCanEdit: true } : {})
                },
                orderBy: { date: when === 'past' ? 'desc' : 'asc' }
            })),
            seatCounts('lab'),
            standings('lab', req.userId, ['attendanceStatus', 'quizPassed']),
            // which have unpublished edits parked — asked as a filter, so
            // the drafts themselves (a whole lab's text each) stay put. A
            // cleared one is Prisma.DbNull (a plain null stores JSON's null,
            // which still counts); AnyNull also catches ones cleared that way
            // before
            officer
                ? keep('drafted', () => prisma.lab.findMany({ where: { ...where, NOT: { draft: { equals: Prisma.AnyNull } } }, select: { labId: true } }))
                : []
        ])
        const parked = new Set(drafted.map((lab) => lab.labId))

        res.json(labs.map((lab) => ({
            ...lab,
            // officers: whether there are unpublished edits waiting on it
            // (j-board only hears about it on a lab they can edit)
            hasDraft: parked.has(lab.labId) && (staff || lab.jboardCanEdit === true),
            // the true total, this person included — the card doesn't have to
            // add itself back in
            taken: seats(lab.labId).taken,
            // on the waitlist behind those seats
            waitlistCount: seats(lab.labId).waiting,
            // null when they have nothing to do with it
            mine: mine.get(lab.labId)?.attendanceStatus ?? null,
            quizPassed: mine.get(lab.labId)?.quizPassed ?? null,
            // unpaid dues: { schoolYear, amount, price } — the card shows the
            // price, the page warns about it (see src/dues.js)
            dues: owe(lab.date?.toISOString().slice(0, 10), lab.nonmemberPrice)
        })))
    } catch (err) {
        console.error(err.message)
        res.sendStatus(500)
    }
})

// Full content only for officers+ or members who passed this lab's quiz (100%).
//
// Every answer also says where the person asking stands on the lab, which is
// what the member view switches on: `mine` (their attendance status, or null),
// `quizPassed`, `taken` seats, and — while they're waitlisted — how many places
// from the front of the queue they are (1 = next in line for a seat).
//
// Checked in but not passed yet is the one in-between case: the content is
// still locked, but the quiz questions come along so there's something to take.
router.get('/:id', async (req, res) => {
    const labId = parseInt(req.params.id)
    if (isNaN(labId)) { return res.status(400).json({ message: 'Invalid lab id' }) }

    try {
        const officer = RANK_OFFICER.includes(req.role)
        // everything that doesn't depend on their row, alongside it
        const [link, seats, owe] = await Promise.all([
            prisma.memberLab.findUnique({
                where: { memberId_labId: { memberId: req.userId, labId } }
            }),
            seatCounts('lab'),
            duesLookup(prisma, req.userId)
        ])
        const { taken, waiting: waitlistCount } = seats(labId)
        const unlocked = officer || link?.quizPassed === true
        const quizOpen = !unlocked && link?.attendanceStatus === 'attended'

        // The lab itself — its text, lessons and quiz — is the same for every
        // member who's reached the same point, and this page asks again every
        // few seconds while check-in is open. So a member's copy is kept
        // (src/memo.js) until the lab, a lesson or the quiz is written. An
        // officer's carries the parked edits and is always read fresh.
        const lab = officer
            ? await prisma.lab.findUnique({
                where: { labId },
                include: { lessons: true, quizQuestions: QUIZ_SELECT },
                // an officer's editor loads the parked edits too
                omit: { draft: false }
            })
            : unlocked
                ? await memo(`lab:${labId}:full`, SHARED_MS, () => prisma.lab.findUnique({
                    where: { labId },
                    include: { lessons: true, quizQuestions: QUIZ_SELECT }
                }))
                : await memo(`lab:${labId}:preview:${quizOpen}`, SHARED_MS, () => prisma.lab.findUnique({
                    where: { labId },
                    select: { ...PREVIEW_SELECT, prelabPdfName: true, ...(quizOpen ? { quizQuestions: QUIZ_SELECT } : {}) }
                }))
        if (!lab || (!lab.published && !officer)) { return res.status(404).json({ message: 'Lab not found' }) }
        const prelab = { prelabPdfName: lab.prelabPdfName }

        // everyone who joined the queue before this person, plus them
        let waitlistPosition = null
        if (link?.attendanceStatus === 'waitlisted') {
            const ahead = await prisma.memberLab.count({
                where: {
                    labId,
                    attendanceStatus: 'waitlisted',
                    waitlistedAt: { lt: link.waitlistedAt }
                }
            })
            waitlistPosition = ahead + 1
        }

        // what paying would do for them, holding a spot or an offer of one
        const standing = ['rsvped', 'offered'].includes(link?.attendanceStatus)
            ? await payable(prisma, req.userId, 'lab', labId, lab)
            : null

        // the file itself is its own request (GET /:id/lesson) — this only says
        // whether there is one
        // the drafts are the officers' business — a member who passed gets the
        // full row but not what's still being worked on
        const { lessonPdfName, prelabPdfName, draft, quizDraft, ...rest } = lab
        res.json({
            unlocked,
            ...rest,
            ...(officer ? { draft: draft ?? null } : {}),
            // the officer editor names the file it already has
            ...(officer ? { lessonPdfName } : {}),
            hasLesson: Boolean(lessonPdfName),
            taken,
            waitlistCount,
            mine: link?.attendanceStatus ?? null,
            quizPassed: link?.quizPassed ?? null,
            // asked to confirm their spot (the check-in page's "confirmation")
            // and hasn't yet — the lab's page offers the button
            confirmPending: link?.attendanceStatus === 'rsvped' && Boolean(link.confirmSentAt) && !link.confirmedAt,
            confirmBy: link?.confirmBy ?? null,
            waitlistPosition,
            // nothing owed once their entry for this one is settled (paid or
            // waived — doorPayment)
            dues: link?.doorPayment ? null : owe(lab.date?.toISOString().slice(0, 10), lab.nonmemberPrice),
            // when payment's due (a week before, 11:59 PM)
            paymentDueAt: paymentDueAt(lab),
            // for someone holding a spot or an offer of one, and owing for it:
            // paying is how they confirm or accept it (src/offers.js) — { sent:
            // they have, dueAt: when it's due (the week before, or their
            // confirmation deadline if that's sooner), dueBy: which, fixBy:
            // the new due date once one's sent back } — else null
            pay: standing?.owes
                ? { sent: standing.sent, dueAt: standing.dueAt, dueBy: standing.dueBy, fixBy: standing.fixBy }
                : null,
            // when an offer they've had emailed lapses, if it can
            offerBy: link?.attendanceStatus === 'offered' && link.offerSentAt
                ? new Date(link.offerSentAt.getTime() + OFFER_HOURS * 3_600_000)
                : null,
            // the prelab the confirmation email attaches, for anyone holding
            // a spot — so it's never only in an inbox (GET /:id/prelab)
            prelabPdfName: officer || HOLDS_SPOT.includes(link?.attendanceStatus)
                ? prelab?.prelabPdfName ?? null
                : null
        })
    } catch (err) {
        console.error(err.message)
        res.sendStatus(500)
    }
})

// The lesson PDF, for the same people who can see the rest of the full lab:
// officers, and members who've passed its quiz. Sent inline so a browser that
// opens the URL directly shows it rather than downloading it.
router.get('/:id/lesson', async (req, res) => {
    const labId = parseInt(req.params.id)
    if (isNaN(labId)) { return res.status(400).json({ message: 'Invalid lab id' }) }

    try {
        if (!RANK_OFFICER.includes(req.role)) {
            const link = await prisma.memberLab.findUnique({
                where: { memberId_labId: { memberId: req.userId, labId } }
            })
            if (link?.quizPassed !== true) {
                return res.status(403).json({ message: 'Pass the lab quiz to open its lesson' })
            }
        }

        const lab = await prisma.lab.findUnique({
            where: { labId },
            select: { lessonPdf: true, lessonPdfName: true }
        })
        if (!lab?.lessonPdf) { return res.status(404).json({ message: 'This lab has no lesson yet' }) }

        res.set({
            'Content-Type': 'application/pdf',
            'Content-Length': lab.lessonPdf.length,
            // the plain name for old clients, the RFC 5987 one for anything
            // with spaces or accents in it
            'Content-Disposition': `inline; filename="lesson.pdf"; filename*=UTF-8''${encodeURIComponent(lab.lessonPdfName)}`,
            'Cache-Control': 'private, no-store'
        })
        res.end(Buffer.from(lab.lessonPdf))
    } catch (err) {
        console.error(err.message)
        res.sendStatus(500)
    }
})

// ---- officer+ content management ----

// Upload (or replace) a lab's lesson. The body is the PDF itself, sent as
// application/pdf, with the original file name in X-Filename — no multipart
// parsing to pull in for one file. Capped well above any lesson handout.
const LESSON_LIMIT = '25mb'

router.put('/:id/lesson', requireRole('officer'), requireLabEditor('id'), express.raw({ type: 'application/pdf', limit: LESSON_LIMIT }), async (req, res) => {
    const labId = parseInt(req.params.id)
    if (isNaN(labId)) { return res.status(400).json({ message: 'Invalid lab id' }) }

    const bytes = req.body
    // every PDF starts with this signature; anything else isn't one, whatever
    // its Content-Type says
    if (!Buffer.isBuffer(bytes) || bytes.subarray(0, 5).toString('latin1') !== '%PDF-') {
        return res.status(400).json({ message: 'Send the lesson as a PDF (Content-Type: application/pdf)' })
    }
    // URL-encoded by the client, since a header can't carry accents as-is
    let name = 'lesson.pdf'
    try { name = decodeURIComponent(req.get('X-Filename') || name) } catch {}
    name = name.slice(0, 200)

    try {
        await prisma.lab.update({
            where: { labId },
            data: { lessonPdf: bytes, lessonPdfName: name },
            select: { labId: true }
        })
        res.json({ message: 'Lesson uploaded', lessonPdfName: name, size: bytes.length })
    } catch (err) {
        if (err.code === 'P2025') { return res.status(404).json({ message: 'Lab not found' }) }
        console.error(err.message)
        res.sendStatus(500)
    }
})

router.delete('/:id/lesson', requireRole('officer'), requireLabEditor('id'), async (req, res) => {
    const labId = parseInt(req.params.id)
    if (isNaN(labId)) { return res.status(400).json({ message: 'Invalid lab id' }) }

    try {
        await prisma.lab.update({
            where: { labId },
            data: { lessonPdf: null, lessonPdfName: null },
            select: { labId: true }
        })
        res.json({ message: 'Lesson removed' })
    } catch (err) {
        if (err.code === 'P2025') { return res.status(404).json({ message: 'Lab not found' }) }
        console.error(err.message)
        res.sendStatus(500)
    }
})

// The fields the edit page sends, checked and turned into a Prisma `data`
// object. Only what the body actually carries is touched, so a partial save
// leaves the rest alone. Returns { data } or { error }.
const TEXT_FIELDS = ['title', 'location', 'description', 'image', 'ingredients', 'equipment', 'safetyNote', 'instructions']

function labData(body) {
    const data = {}
    for (const field of TEXT_FIELDS) {
        // the cover: the address the editor was handed (GET /api/img/...)
        // means it's unchanged, and stays out of the save
        const value = field === 'image' ? readImage(body[field]) : body[field]
        if (value !== undefined) { data[field] = value === '' && field !== 'title' ? null : value }
    }
    if (body.startTime !== undefined) {
        if (body.startTime && !TIME.test(body.startTime)) { return { error: 'startTime must be HH:MM' } }
        data.startTime = body.startTime || null
    }
    // checked against the start when the body carries one (the edit page
    // always sends both); a start cleared takes the end with it
    if (body.endTime !== undefined) {
        const { endTime, error } = readEndTime(body.endTime, body.startTime === undefined ? undefined : body.startTime || null)
        if (error) { return { error } }
        data.endTime = endTime
    } else if (body.startTime !== undefined && !body.startTime) {
        data.endTime = null
    }
    // null clears it, which only a draft can get away with
    if (body.date !== undefined) {
        if (body.date === null || body.date === '') {
            data.date = null
        } else {
            const labDate = new Date(body.date)
            if (isNaN(labDate.getTime())) { return { error: 'date must be a valid date (YYYY-MM-DD)' } }
            data.date = labDate
        }
    }
    // null (or left blank) = unlimited seats
    if (body.capacity !== undefined) {
        if (body.capacity !== null && (!Number.isInteger(body.capacity) || body.capacity < 1)) {
            return { error: 'capacity must be a positive integer, or null for unlimited' }
        }
        data.capacity = body.capacity
    }
    // what someone who hasn't paid dues is charged at the door (blank = 0)
    const { price, error: priceError } = readPrice(body.nonmemberPrice)
    if (priceError) { return { error: priceError } }
    if (price !== undefined) { data.nonmemberPrice = price }
    // when payment's due, set by hand (blank = the usual week before)
    const { due, error: dueError } = readDueOverride(body.paymentDueOverride)
    if (dueError) { return { error: dueError } }
    if (due !== undefined) { data.paymentDueOverride = due }
    // "no due date" (the check-in page's payments popup)
    const { noDue, error: noDueError } = readNoDue(body.noPaymentDue)
    if (noDueError) { return { error: noDueError } }
    if (noDue !== undefined) { data.noPaymentDue = noDue }
    return { data }
}

// Body: the lab's fields, plus `published` — false is "save draft", which
// keeps it off the members' pages until it's published. A draft only needs a
// title; a published lab needs its date too.
// The prelab handout — uploaded on the check-in page, attached to the
// confirmation emails (src/offers.js). Same shape as the lesson: the PDF as the
// request body, its name in X-Filename. Officers can read it back to check it,
// and anyone holding a spot can read it off the lab's page — the email isn't
// the only copy.
router.get('/:id/prelab', async (req, res) => {
    const labId = parseInt(req.params.id)
    if (isNaN(labId)) { return res.status(400).json({ message: 'Invalid lab id' }) }
    try {
        if (!RANK_OFFICER.includes(req.role)) {
            const link = await prisma.memberLab.findUnique({
                where: { memberId_labId: { memberId: req.userId, labId } },
                select: { attendanceStatus: true }
            })
            if (!HOLDS_SPOT.includes(link?.attendanceStatus)) {
                return res.status(403).json({ message: 'The prelab is for people signed up to this lab' })
            }
        }
        const lab = await prisma.lab.findUnique({ where: { labId }, select: { prelabPdf: true, prelabPdfName: true } })
        if (!lab?.prelabPdf) { return res.status(404).json({ message: 'This lab has no prelab yet' }) }
        res.set({
            'Content-Type': 'application/pdf',
            'Content-Length': lab.prelabPdf.length,
            'Content-Disposition': `inline; filename="prelab.pdf"; filename*=UTF-8''${encodeURIComponent(lab.prelabPdfName)}`,
            'Cache-Control': 'private, no-store'
        })
        res.end(Buffer.from(lab.prelabPdf))
    } catch (err) {
        console.error(err.message)
        res.sendStatus(500)
    }
})

router.put('/:id/prelab', requireRole('officer'), requireNotAttendee(), express.raw({ type: 'application/pdf', limit: LESSON_LIMIT }), async (req, res) => {
    const labId = parseInt(req.params.id)
    if (isNaN(labId)) { return res.status(400).json({ message: 'Invalid lab id' }) }
    const bytes = req.body
    if (!Buffer.isBuffer(bytes) || bytes.subarray(0, 5).toString('latin1') !== '%PDF-') {
        return res.status(400).json({ message: 'Send the prelab as a PDF (Content-Type: application/pdf)' })
    }
    let name = 'prelab.pdf'
    try { name = decodeURIComponent(req.get('X-Filename') || name) } catch {}
    name = name.slice(0, 200)
    try {
        await prisma.lab.update({ where: { labId }, data: { prelabPdf: bytes, prelabPdfName: name }, select: { labId: true } })
        res.json({ message: 'Prelab uploaded', prelabPdfName: name, size: bytes.length })
    } catch (err) {
        if (err.code === 'P2025') { return res.status(404).json({ message: 'Lab not found' }) }
        console.error(err.message)
        res.sendStatus(500)
    }
})

router.delete('/:id/prelab', requireRole('officer'), requireNotAttendee(), async (req, res) => {
    const labId = parseInt(req.params.id)
    if (isNaN(labId)) { return res.status(400).json({ message: 'Invalid lab id' }) }
    try {
        await prisma.lab.update({ where: { labId }, data: { prelabPdf: null, prelabPdfName: null }, select: { labId: true } })
        res.json({ message: 'Prelab removed' })
    } catch (err) {
        if (err.code === 'P2025') { return res.status(404).json({ message: 'Lab not found' }) }
        console.error(err.message)
        res.sendStatus(500)
    }
})

// A member confirming their spot from the lab's page rather than the email.
router.post('/:labId/confirm', async (req, res) => {
    const labId = parseInt(req.params.labId)
    if (isNaN(labId)) { return res.status(400).json({ message: 'Invalid lab id' }) }
    try {
        const result = await confirmSpot('lab', labId, req.userId)
        if (result.status === 'gone') { return res.status(404).json({ message: 'You have no spot to confirm' }) }
        if (result.status === 'pay_first') {
            return res.status(409).json({ code: 'PAY_FIRST', message: 'Your spot can only be confirmed once you pay. Send your payment on this page', ...result })
        }
        if (result.status === 'held') {
            return res.status(409).json({ code: 'PAYMENT_PENDING', message: 'Your payment’s being checked. Your spot is confirmed once it’s approved', ...result })
        }
        res.json({ message: result.status === 'already' ? 'You’re already confirmed' : 'Spot confirmed', ...result })
    } catch (err) {
        console.error(err.message)
        res.sendStatus(500)
    }
})

// The lab's "accepting rsvps" switch, from its dots menu: { open }. Off stops
// new sign-ups only (see POST /:labId/rsvp). Officers, the treasurer, admins.
router.put('/:id/rsvps', requireRole('officer'), requireLabStaff, async (req, res) => {
    const labId = parseInt(req.params.id)
    if (isNaN(labId)) { return res.status(400).json({ message: 'Invalid lab id' }) }
    if (typeof req.body?.open !== 'boolean') { return res.status(400).json({ message: 'open must be true or false' }) }
    try {
        const lab = await prisma.lab.update({ where: { labId }, data: { acceptingRsvps: req.body.open }, select: { labId: true, acceptingRsvps: true } })
        res.json(lab)
    } catch (err) {
        if (err.code === 'P2025') { return res.status(404).json({ message: 'Lab not found' }) }
        console.error(err.message)
        res.sendStatus(500)
    }
})

// The lab's "allow j-board to edit" switch, from its dots menu: { allowed }.
// Officers, the treasurer and admins only.
router.put('/:id/jboard-access', requireRole('officer'), requireLabStaff, async (req, res) => {
    const labId = parseInt(req.params.id)
    if (isNaN(labId)) { return res.status(400).json({ message: 'Invalid lab id' }) }
    if (typeof req.body?.allowed !== 'boolean') { return res.status(400).json({ message: 'allowed must be true or false' }) }
    try {
        const lab = await prisma.lab.update({ where: { labId }, data: { jboardCanEdit: req.body.allowed }, select: { labId: true, jboardCanEdit: true } })
        res.json(lab)
    } catch (err) {
        if (err.code === 'P2025') { return res.status(404).json({ message: 'Lab not found' }) }
        console.error(err.message)
        res.sendStatus(500)
    }
})

router.post('/', requireRole('officer'), requireLabStaff, async (req, res) => {
    const publishing = req.body.published !== false
    if (!req.body.title) {
        return res.status(400).json({ message: 'title is required' })
    }
    const { data, error } = labData(req.body)
    if (error) { return res.status(400).json({ message: error }) }
    if (publishing && !data.date) {
        return res.status(400).json({ message: 'a published lab needs a date' })
    }
    const badDue = dueOverrideError(data)
    if (badDue) { return res.status(400).json({ message: badDue }) }

    try {
        const lab = await prisma.lab.create({
            data: { ...data, published: req.body.published !== false }
        })
        res.status(201).json(lab)
    } catch (err) {
        console.error(err.message)
        res.sendStatus(500)
    }
})

// Partial update. How a save lands depends on the lab:
//
//   published: true    the fields go onto the lab, it goes (or stays) live,
//                      and any waiting draft is cleared — it's been published
//   published: false   on a lab members can't see yet, the same but it stays
//                      hidden. On a live lab it can't be the row itself —
//                      people are signed up to what it says — so the fields
//                      are parked in `draft` and the live lab is untouched.
//   discardDraft       throws the parked edits away
//   neither            a plain edit, as before
router.put('/:id', requireRole('officer'), requireLabEditor('id'), async (req, res) => {
    const labId = parseInt(req.params.id)
    if (isNaN(labId)) { return res.status(400).json({ message: 'Invalid lab id' }) }

    const { data, error } = labData(req.body)
    if (error) { return res.status(400).json({ message: error }) }
    if (data.title !== undefined && !String(data.title).trim()) {
        return res.status(400).json({ message: 'title cannot be empty' })
    }

    try {
        const current = await prisma.lab.findUnique({
            where: { labId },
            select: { published: true, date: true, startTime: true, paymentDueOverride: true, noPaymentDue: true }
        })
        if (!current) { return res.status(404).json({ message: 'Lab not found' }) }

        // whatever a lab ends up live with has to have a date on it
        const liveAfter = req.body.published === true || (current.published && req.body.published !== false && req.body.discardDraft !== true)
        const dateAfter = data.date !== undefined ? data.date : current.date
        if (liveAfter && !dateAfter) {
            return res.status(400).json({ message: 'a published lab needs a date' })
        }

        let update = data
        if (req.body.discardDraft === true) {
            update = { draft: Prisma.DbNull }
        } else if (req.body.published === true) {
            update = { ...data, published: true, draft: Prisma.DbNull }
        } else if (req.body.published === false) {
            update = current.published
                // stored as the body was sent, so the editor can load it back
                ? { draft: Object.fromEntries(
                    [...TEXT_FIELDS, 'startTime', 'endTime', 'date', 'capacity', 'nonmemberPrice', 'paymentDueOverride']
                        // an untouched cover isn't parked: it's the live
                        // one already, and a second copy of it would ride
                        // along with every read of the draft
                        .filter((field) => (field === 'image' ? readImage(req.body.image) : req.body[field]) !== undefined)
                        .map((field) => [field, req.body[field]])
                ) }
                : { ...data, published: false }
        }

        // the live lab moved to another day or time: the day-before reminder
        // is owed again (edits parked in a draft don't count until published)
        if ('date' in update || 'startTime' in update) { update.reminderSentAt = null }
        // its due date against the day and start it'll have; moved, the sweep
        // that enforces it is owed again if it's still to come
        // ("no due date" turned back off goes back to one that has to still
        // be ahead, and starts what was left from before over — dueDateBack)
        const dueBack = current.noPaymentDue && update.noPaymentDue === false
        if ('date' in update || 'startTime' in update || 'paymentDueOverride' in update || 'noPaymentDue' in update) {
            const after = { ...current, ...update }
            const badDue = dueOverrideError(after, current.paymentDueOverride) ?? (dueBack ? dueBackOnError(after) : null)
            if (badDue) { return res.status(400).json({ message: badDue }) }
            Object.assign(update, resweep(after))
        }

        // the editor keeps what's parked (`draft`) from the reply
        const lab = await prisma.lab.update({ where: { labId }, data: update, omit: { draft: false } })
        if (dueBack) { await dueDateBack(prisma, 'lab', labId) }
        res.json(lab)
    } catch (err) {
        if (err.code === 'P2025') { return res.status(404).json({ message: 'Lab not found' }) }
        console.error(err.message)
        res.sendStatus(500)
    }
})

router.delete('/:id', requireRole('officer'), requireLabStaff, async (req, res) => {
    const labId = parseInt(req.params.id)
    if (isNaN(labId)) { return res.status(400).json({ message: 'Invalid lab id' }) }

    try {
        // cascades to lessons, quiz questions/options, member_lab
        await prisma.lab.delete({ where: { labId } })
        res.json({ message: 'Lab deleted' })
    } catch (err) {
        if (err.code === 'P2025') { return res.status(404).json({ message: 'Lab not found' }) }
        console.error(err.message)
        res.sendStatus(500)
    }
})

router.post('/:labId/lessons', requireRole('officer'), requireLabEditor('labId'), async (req, res) => {
    const labId = parseInt(req.params.labId)
    if (isNaN(labId)) { return res.status(400).json({ message: 'Invalid lab id' }) }

    const { title, explanation } = req.body
    if (!title) { return res.status(400).json({ message: 'title is required' }) }

    try {
        const lesson = await prisma.labLesson.create({
            data: { labId, title, explanation }
        })
        res.status(201).json(lesson)
    } catch (err) {
        if (err.code === 'P2003') { return res.status(404).json({ message: 'Lab not found' }) }
        console.error(err.message)
        res.sendStatus(500)
    }
})

// Create a quiz question WITH its options in one transaction — the deferred
// DB trigger checks "at least one correct option" at COMMIT, so these inserts
// must land together or not at all.
router.post('/:labId/quiz', requireRole('officer'), requireLabEditor('labId'), async (req, res) => {
    const labId = parseInt(req.params.labId)
    if (isNaN(labId)) { return res.status(400).json({ message: 'Invalid lab id' }) }

    const { question, options } = req.body   // options: [{ answerText, isCorrect }, ...]
    if (!question || !Array.isArray(options) || options.length === 0) {
        return res.status(400).json({ message: 'question and a non-empty options array are required' })
    }
    if (options.some(o => !o.answerText)) {
        return res.status(400).json({ message: 'every option needs an answerText' })
    }
    if (!options.some(o => o.isCorrect === true)) {
        return res.status(400).json({ message: 'at least one option must be marked correct' })
    }

    try {
        const created = await prisma.$transaction(async (tx) => {
            const q = await tx.labQuizQuestion.create({
                data: { labId, question }
            })
            await tx.quizAnswerOption.createMany({
                data: options.map(o => ({
                    questionId: q.questionId,
                    answerText: o.answerText,
                    isCorrect: o.isCorrect === true
                }))
            })
            return q
        })
        res.status(201).json(created)
    } catch (err) {
        if (err.code === 'P2003') { return res.status(404).json({ message: 'Lab not found' }) }
        console.error(err.message)
        res.sendStatus(500)
    }
})

// The quiz editor's view of the quiz: every question with its answer key,
// plus the unpublished draft if there is one (which is what the editor opens
// on, since it's the newer of the two).
router.get('/:labId/quiz/edit', requireRole('officer'), requireLabEditor('labId'), async (req, res) => {
    const labId = parseInt(req.params.labId)
    if (isNaN(labId)) { return res.status(400).json({ message: 'Invalid lab id' }) }

    try {
        const lab = await prisma.lab.findUnique({
            where: { labId },
            select: {
                labId: true,
                title: true,
                quizDraft: true,
                quizQuestions: {
                    orderBy: { questionId: 'asc' },
                    select: {
                        question: true,
                        options: {
                            orderBy: { optionId: 'asc' },
                            select: { answerText: true, isCorrect: true }
                        }
                    }
                }
            }
        })
        if (!lab) { return res.status(404).json({ message: 'Lab not found' }) }
        res.json({
            labId: lab.labId,
            title: lab.title,
            questions: lab.quizQuestions,
            draft: lab.quizDraft
        })
    } catch (err) {
        console.error(err.message)
        res.sendStatus(500)
    }
})

// Save the whole quiz at once. Body: { questions: [{ question, options:
// [{ answerText, isCorrect }] }], publish }.
//
// A draft is kept as it was typed — half-written questions and all — and
// members never see it. Publishing swaps it in for the live questions, so it
// has to be a quiz someone can take: every question worded, at least two
// answers, and exactly one of them right (members pick one answer each, and
// grading wants the picks to match the key exactly).
router.put('/:labId/quiz', requireRole('officer'), requireLabEditor('labId'), async (req, res) => {
    const labId = parseInt(req.params.labId)
    if (isNaN(labId)) { return res.status(400).json({ message: 'Invalid lab id' }) }

    const { questions, publish } = req.body
    if (!Array.isArray(questions)) {
        return res.status(400).json({ message: 'questions must be an array' })
    }
    const clean = questions.map((q) => ({
        question: String(q?.question ?? '').trim(),
        options: (Array.isArray(q?.options) ? q.options : []).map((o) => ({
            answerText: String(o?.answerText ?? '').trim(),
            isCorrect: o?.isCorrect === true
        }))
    }))

    try {
        const lab = await prisma.lab.findUnique({ where: { labId }, select: { labId: true } })
        if (!lab) { return res.status(404).json({ message: 'Lab not found' }) }

        if (publish !== true) {
            await prisma.lab.update({ where: { labId }, data: { quizDraft: clean }, select: { labId: true } })
            return res.json({ message: 'Draft saved' })
        }

        // blank answer boxes are just unused slots
        const live = clean.map((q) => ({ ...q, options: q.options.filter((o) => o.answerText) }))
        for (const [i, q] of live.entries()) {
            const n = i + 1
            if (!q.question) { return res.status(400).json({ message: `Question ${n} needs wording` }) }
            if (q.options.length < 2) { return res.status(400).json({ message: `Question ${n} needs at least two answers` }) }
            if (q.options.filter((o) => o.isCorrect).length !== 1) {
                return res.status(400).json({ message: `Question ${n} needs exactly one correct answer ticked` })
            }
        }

        await prisma.$transaction(async (tx) => {
            // options cascade with their question
            await tx.labQuizQuestion.deleteMany({ where: { labId } })
            for (const q of live) {
                const created = await tx.labQuizQuestion.create({ data: { labId, question: q.question } })
                await tx.quizAnswerOption.createMany({
                    data: q.options.map((o) => ({ questionId: created.questionId, ...o }))
                })
            }
            await tx.lab.update({ where: { labId }, data: { quizDraft: Prisma.DbNull }, select: { labId: true } })
        })
        res.json({ message: 'Quiz published', count: live.length })
    } catch (err) {
        console.error(err.message)
        res.sendStatus(500)
    }
})

// Discard: throw away the quiz's unpublished draft.
router.delete('/:labId/quiz/draft', requireRole('officer'), requireLabEditor('labId'), async (req, res) => {
    const labId = parseInt(req.params.labId)
    if (isNaN(labId)) { return res.status(400).json({ message: 'Invalid lab id' }) }
    try {
        await prisma.lab.update({ where: { labId }, data: { quizDraft: Prisma.DbNull }, select: { labId: true } })
        res.json({ message: 'Draft discarded' })
    } catch (err) {
        if (err.code === 'P2025') { return res.status(404).json({ message: 'Lab not found' }) }
        console.error(err.message)
        res.sendStatus(500)
    }
})

// The check-in page's roster and its by-hand buttons (see roster.js).
mountRoster(router, {
    kindName: 'lab',
    parentName: 'lab',
    linkName: 'memberLab',
    key: 'labId',
    compound: 'memberId_labId',
    points: () => POINTS.lab,
    label: 'Lab'
})

// The feedback form, and the check-in page's list of what came in (see
// src/feedback.js).
mountFeedback(router, 'lab')

// ---- member actions ----

// RSVP is capped at the lab's capacity. When full, the member goes on the
// ONLINE waitlist (same waitlisted status the door uses) and is auto-promoted
// to rsvped if a seat opens (see DELETE /rsvp below).
router.post('/:labId/rsvp', async (req, res) => {
    const labId = parseInt(req.params.labId)
    if (isNaN(labId)) { return res.status(400).json({ message: 'Invalid lab id' }) }

    try {
        const lab = await prisma.lab.findUnique({ where: { labId }, select: PARENT_SELECT.lab })
        if (!lab || !lab.published) { return res.status(404).json({ message: 'Lab not found' }) }

        const existing = await prisma.memberLab.findUnique({
            where: { memberId_labId: { memberId: req.userId, labId } }
        })
        // once it's begun, sign-ups are the door's business (the QR scan and
        // the check-in page) — but an offer in hand can still be taken
        const start = startsAt(lab)
        if (start && start.getTime() <= Date.now() && existing?.attendanceStatus !== 'offered') {
            return res.status(409).json({ message: 'This lab has already started' })
        }
        // not taking sign-ups: nobody new gets on — though anyone already on
        // it is answered below as usual, and an offer can still be taken
        if (!lab.acceptingRsvps && !existing) {
            return res.status(409).json({ message: 'This lab isn’t taking sign-ups right now' })
        }
        if (existing) {
            // pressing the button while holding an offer accepts it
            if (existing.attendanceStatus === 'offered') {
                const accepted = await acceptOffer('lab', labId, req.userId)
                // someone who owes sends their payment in first (src/offers.js)
                if (accepted.status === 'pay_first') {
                    return res.status(409).json({ code: 'PAY_FIRST', message: 'Your spot can only be accepted once you pay. Send your payment on this page' })
                }
                return res.status(201).json({ code: 'ACCEPTED', message: 'Spot accepted. You\'re signed up' })
            }
            if (existing.attendanceStatus === 'waitlisted') {
                return res.status(202).json({ code: 'ALREADY_WAITLISTED', message: 'You are already on the waitlist' })
            }
            return res.json({ code: 'ALREADY_RSVPED', message: 'You are already RSVP\'d', rsvp: existing })
        }

        // count + create under the lab's row lock, so two simultaneous RSVPs
        // queue up instead of both grabbing the last seat (see lockParent —
        // a transaction alone doesn't do it at Postgres's default isolation)
        const result = await prisma.$transaction(async (tx) => {
            await lockParent(tx, 'lab', labId)
            const seatsTaken = await tx.memberLab.count({
                where: { labId, ...TAKEN }
            })

            // no capacity = unlimited seats
            if (lab.capacity == null || seatsTaken < lab.capacity) {
                const rsvp = await tx.memberLab.create({
                    data: { memberId: req.userId, labId }   // status defaults to 'rsvped'
                })
                return { code: 'RSVPED', rsvp }
            }

            const rsvp = await tx.memberLab.create({
                data: {
                    memberId: req.userId,
                    labId,
                    attendanceStatus: 'waitlisted',
                    waitlistedAt: new Date()
                }
            })
            return { code: 'WAITLISTED', rsvp }
        })

        if (result.code === 'WAITLISTED') {
            // someone waiting is what makes missed confirmation and payment
            // deadlines count — see waitingFor in src/offers.js
            // this one's, not everything's (the hourly run has the rest)
            expireOffers({ only: ['lab', labId] }).catch((err) => console.error(`Offer sweep failed: ${err.message}`))
            enforcePaymentRules(new Date(), { only: ['lab', labId] }).catch((err) => console.error(`Payment sweep failed: ${err.message}`))
            return res.status(202).json({
                code: 'WAITLISTED',
                message: 'Lab is full. You are on the waitlist and will be offered a spot if one opens',
                rsvp: result.rsvp
            })
        }
        // signed up after its payment due date: 48 hours to pay, and the
        // first reminder now (src/payments.js)
        owingLate('lab', labId, req.userId).catch((err) => console.error(`Late payment clock failed: ${err.message}`))
        res.status(201).json({ code: 'RSVPED', message: 'RSVP confirmed', rsvp: result.rsvp })
    } catch (err) {
        if (err.code === 'P2003') { return res.status(404).json({ message: 'Lab not found' }) }
        // the same button pressed twice at once: the second insert loses
        if (err.code === 'P2002') { return res.json({ code: 'ALREADY_RSVPED', message: 'You are already RSVP\'d' }) }
        console.error(err.message)
        res.sendStatus(500)
    }
})

// Un-RSVP (or turn down an offer). A paid entry isn't refunded — the club
// buys the materials ahead — and the page says so before they go. If a held seat opens, the oldest
// waitlisted member is offered it in the same transaction — see src/offers.js.
router.delete('/:labId/rsvp', async (req, res) => {
    const labId = parseInt(req.params.labId)
    if (isNaN(labId)) { return res.status(400).json({ message: 'Invalid lab id' }) }

    try {
        const existing = await prisma.memberLab.findUnique({
            where: { memberId_labId: { memberId: req.userId, labId } }
        })
        if (!existing) { return res.status(404).json({ message: 'You have no RSVP for this lab' }) }
        if (existing.attendanceStatus === 'attended') {
            return res.status(409).json({ message: 'You are already checked in and cannot un-RSVP' })
        }
        const promoted = await prisma.$transaction(async (tx) => {
            await lockParent(tx, 'lab', labId)
            await tx.memberLab.delete({
                where: { memberId_labId: { memberId: req.userId, labId } }
            })

            // leaving the waitlist frees no seat — only a held one (a
            // confirmed RSVP or an open offer) does, and it's offered to the
            // front of the waitlist, who has to accept it (src/offers.js)
            if (existing.attendanceStatus !== 'rsvped' && existing.attendanceStatus !== 'offered') { return null }
            return offerNext(tx, 'lab', labId)
        })

        res.json({
            message: 'RSVP cancelled',
            offeredTo: promoted
        })
    } catch (err) {
        console.error(err.message)
        res.sendStatus(500)
    }
})

// Officer scans a member's QR. RSVP'd → checked in. Not signed up at all (a
// walk-in) → checked in only while check-in is open, a seat's free and nobody's
// on the waitlist; otherwise to the back of the waitlist (src/walkIns.js).
// Waitlisted members are moved up from the check-in page's waitlist column
// (roster.js 'admit'), not by re-scanning.
//
// Dues: someone who hasn't paid for the lab's school year isn't checked in —
// the reply is DUES_UNPAID and the page asks the officer what to do. Their
// answer comes back as a second scan with `dues` set, 'paid', 'fee' or 'waive'
// (see src/dues.js); "wait" never reaches the server, so they stay not
// checked in.
//
// Body: { qrToken, dues? }
router.post('/:labId/checkin', requireRole('officer'), requireNotAttendee('labId'), async (req, res) => {
    const labId = parseInt(req.params.labId)
    if (isNaN(labId)) { return res.status(400).json({ message: 'Invalid lab id' }) }

    const { qrToken, dues } = req.body
    if (!qrToken) { return res.status(400).json({ message: 'qrToken is required' }) }
    if (dues !== undefined && !DUES_ANSWERS.includes(dues)) {
        return res.status(400).json({ message: `dues must be one of: ${DUES_ANSWERS.join(', ')}` })
    }

    let decoded
    try {
        decoded = jwt.verify(qrToken, process.env.QR_SECRET)   // NOT JWT_SECRET
    } catch {
        return res.status(400).json({ message: 'Invalid QR code' })
    }
    // j-board scanning their own code (see refuseSelf)
    if (refuseSelf(req, res, decoded.id)) { return }

    try {
        const lab = await prisma.lab.findUnique({ where: { labId }, select: PARENT_SELECT.lab })
        if (!lab) { return res.status(404).json({ message: 'Lab not found' }) }
        const existing = await prisma.memberLab.findUnique({
            where: { memberId_labId: { memberId: decoded.id, labId } }
        })

        // walk-in with no row: the back of the waitlist unless there's room
        // for them ahead of it (and asked about dues first if there is)
        if (!existing && !(await walkInRoom(prisma, 'lab', labId, lab))) {
            const waitlisted = await prisma.$transaction(async (tx) => {
                await lockParent(tx, 'lab', labId)
                return waitlistWalkIn(tx, 'lab', labId, decoded.id)
            })
            return walkInWaitlisted(res, lab, waitlisted)
        }

        if (existing?.attendanceStatus === 'attended') {
            return res.json({ code: 'ALREADY_CHECKED_IN', message: 'Already checked in' })
        }
        if (existing?.attendanceStatus === 'waitlisted') {
            return res.status(202).json({ code: 'ALREADY_WAITLISTED', message: 'Still on the waitlist' })
        }

        // owes dues for the lab's year (today's, for one with no date)?
        const owed = await doorOwed(prisma, existing ?? { memberId: decoded.id }, lab.date?.toISOString().slice(0, 10), lab.nonmemberPrice)
        if (owed && !dues) { return duesUnpaid(res, decoded.id, owed) }
        const problem = owed && duesAnswerProblem(owed, dues)
        if (problem) { return res.status(400).json({ message: problem }) }

        // rsvped (or a walk-in let in) → attended; lab points awarded
        // atomically with the transition (only this transition earns —
        // rescans hit the guards above)
        const attendance = await prisma.$transaction(async (tx) => {
            if (!existing) {
                // the room's looked at again under the lock: the last seat may
                // have gone (or someone joined the waitlist) since
                await lockParent(tx, 'lab', labId)
                if (!(await walkInRoom(tx, 'lab', labId, lab))) {
                    return { waitlisted: await waitlistWalkIn(tx, 'lab', labId, decoded.id) }
                }
            }
            const door = owed
                ? await settleDues(tx, { owed, dues, memberId: decoded.id, actorId: req.userId, item: { kind: 'lab', id: labId, title: lab.title }, paidBy: readPaidBy(req.body) })
                : null
            const row = existing
                ? await tx.memberLab.update({
                    where: { memberId_labId: { memberId: decoded.id, labId } },
                    data: { attendanceStatus: 'attended', offerSentAt: null, ...(door ?? {}) }
                })
                : await tx.memberLab.create({
                    data: { memberId: decoded.id, labId, attendanceStatus: 'attended', ...(door ?? {}) }
                })
            await tx.member.update({
                where: { userId: decoded.id },
                data: { points: { increment: POINTS.lab } }
            })
            await log({
                actorId: req.userId, action: 'checked_in', targetId: decoded.id, points: POINTS.lab,
                details: { kind: 'lab', id: labId, title: lab.title, by: 'qr', ...(existing ? {} : { walkIn: true }) }
            }, tx)
            return { row }
        })
        if (attendance.waitlisted) { return walkInWaitlisted(res, lab, attendance.waitlisted) }
        res.json({ code: 'CHECKED_IN', message: `Checked in (+${POINTS.lab} points)`, attendance: attendance.row, walkIn: !existing })
    } catch (err) {
        if (err.code === 'P2003') { return res.status(404).json({ message: 'Lab or member not found' }) }
        // the treasurer marked them paid while the popup was up — scan again
        if (err.code === 'P2002') { return res.status(409).json({ message: 'Their dues were just marked paid. Scan them again' }) }
        console.error(err.message)
        res.sendStatus(500)
    }
})

// Grade the quiz. Passing requires 100% — every question's submitted option
// set must exactly equal its correct set. Requires having attended the lab.
//
// The reply carries the score and the ids of the questions that were wrong,
// because a retake only puts those back in front of the member. It still never
// says which option would have been right.
router.post('/:labId/quiz/submit', async (req, res) => {
    const labId = parseInt(req.params.labId)
    if (isNaN(labId)) { return res.status(400).json({ message: 'Invalid lab id' }) }

    const { answers } = req.body   // { [questionId]: [optionId, ...] }
    if (!answers || typeof answers !== 'object') {
        return res.status(400).json({ message: 'answers object is required' })
    }

    try {
        const link = await prisma.memberLab.findUnique({
            where: { memberId_labId: { memberId: req.userId, labId } }
        })
        if (!link || link.attendanceStatus !== 'attended') {
            return res.status(403).json({ message: 'You must attend the lab before taking its quiz' })
        }
        if (link.quizPassed === true) {
            return res.json({ passed: true, message: 'Already passed' })   // passing is sticky
        }

        const questions = await prisma.labQuizQuestion.findMany({
            where: { labId },
            include: { options: true }
        })
        if (questions.length === 0) {
            return res.status(400).json({ message: 'This lab has no quiz yet' })
        }

        const wrong = questions.filter(q => {
            const correct = q.options.filter(o => o.isCorrect).map(o => o.optionId).sort((a, b) => a - b)
            const given = [...(answers[q.questionId] ?? [])].map(Number).sort((a, b) => a - b)
            return !(correct.length === given.length && correct.every((id, i) => id === given[i]))
        }).map(q => q.questionId)
        const passed = wrong.length === 0

        await prisma.memberLab.update({
            where: { memberId_labId: { memberId: req.userId, labId } },
            data: { quizPassed: passed }
        })

        res.json({ passed, correct: questions.length - wrong.length, total: questions.length, wrong })
    } catch (err) {
        console.error(err.message)
        res.sendStatus(500)
    }
})

export default router
