import express from 'express'
import jwt from 'jsonwebtoken'
import prisma from '../prismaClient.js'
import { Prisma } from '../generated/prisma/client.ts'
import { draftImagePath, imageFrom, readImage } from '../images.js'
import { memo, SHARED_MS } from '../memo.js'
import { seatCounts, standings } from '../seats.js'
import requireRole, { denyRole } from '../middleware/requireRole.js'
import { onTreasuryTeam } from '../middleware/treasury.js'
import { eventPoints } from '../points.js'
import { mountRoster, refuseSelf, requireNotAttendee } from './roster.js'
import { mountFeedback } from '../feedback.js'
import { OFFER_HOURS, acceptOffer, confirmSpot, expireOffers, lockParent, offerNext, startsAt } from '../offers.js'
import { PARENT_SELECT, dueBackOnError, dueDateBack, dueOverrideError, payable, paymentDueAt, readDueOverride, readNoDue, resweep } from '../payable.js'
import { enforcePaymentRules, owingLate } from '../payments.js'
import { log } from '../activity.js'
import { readEndTime } from '../clubTime.js'
import { walkInRoom, waitlistWalkIn, walkInWaitlisted } from '../walkIns.js'
import { DUES_ANSWERS, asksDues, duesAnswerProblem, duesLookup, doorOwed, duesUnpaid, readPaidBy, readPrice, settleDues } from '../dues.js'

const router = express.Router()

const EVENT_TYPES = ['official', 'social']
export const EVENT_TRACKS = ['members', 'officers', 'open', 'online', 'board', 'jboard']

// The j-board team a j-board event is for — what the form asks in place of a
// seat cap there. Only a j-board event has one. '' or null = the whole of
// j-board.
//
// The board's tracks take no sign-ups, so none of them has a seat cap:
// j-board asks for a team instead, officers and EB board for nothing. The
// routes below hold both rules. Mirrors capacityField in
// frontend/lib/calendar.js.
const UNCAPPED_TRACKS = ['officers', 'board', 'jboard']
const EVENT_TEAMS = ['communication', 'secretary', 'treasury', 'formula', 'social_media']
function readTeam(value) {
    if (value === undefined) { return {} }
    if (value === null || value === '') { return { team: null } }
    if (!EVENT_TEAMS.includes(value)) { return { error: `team must be one of: ${EVENT_TEAMS.join(', ')}` } }
    return { team: value }
}

// Tracks a role never sees: to them these events don't exist. A member sees
// none of the board's — 'board' ("EB board") is everyone from officer up,
// 'officers' is the officers', 'jboard' is j-board's. J-board doesn't see the
// officers'; officers, treasurer and admin see everything. Mirrored for the
// pages in frontend/lib/roles.js (hiddenTracks).
const HIDDEN_TRACKS = {
    member: ['officers', 'board', 'jboard'],
    // a member who's paid — sees exactly what a member sees
    vip: ['officers', 'board', 'jboard'],
    // the faculty advisor reads everything else, but the calendar only as a
    // member has it — not the e-board's, EB board's or j-board's own
    advisor: ['officers', 'board', 'jboard'],
    jboard: ['officers'],
}
export const hiddenTracks = (role) => HIDDEN_TRACKS[role] ?? []

// Inside j-board, each member sees the j-board events of every team they're
// on and the ones for all of j-board, never another team's — so the teams'
// calendars stay apart. One with no team yet sees only the all-of-j-board
// ones. Officers, treasurer and admin see every team's. `viewer` is
// { role, teams } (viewerOf); a j-board member's teams are on their member row.
async function viewerOf(req) {
    if (req.role !== 'jboard') { return { role: req.role, teams: [] } }
    // authMiddleware read them with the role, so there's nothing to ask
    if (Array.isArray(req.jboardTeams)) { return { role: req.role, teams: req.jboardTeams } }
    const member = await prisma.member.findUnique({ where: { userId: req.userId }, select: { jboardTeams: true } })
    return { role: req.role, teams: member?.jboardTeams ?? [] }
}
const otherTeam = (event, viewer) =>
    viewer.role === 'jboard' && event.track === 'jboard' && event.team != null && !viewer.teams.includes(event.team)
const hiddenFrom = (event, viewer) => hiddenTracks(viewer.role).includes(event.track) || otherTeam(event, viewer)

// The same rule as a query, for the list.
export function visibleWhere(viewer) {
    const where = []
    if (hiddenTracks(viewer.role).length) { where.push({ track: { notIn: hiddenTracks(viewer.role) } }) }
    if (viewer.role === 'jboard') {
        where.push({ OR: [{ track: { not: 'jboard' } }, { team: null }, ...(viewer.teams.length ? [{ team: { in: viewer.teams } }] : [])] })
    }
    return where
}

// A j-board event an officer, treasurer or admin added is theirs to change:
// j-board can open it and read it, not edit or delete it. `creatorRole` is the
// creator's role now, so one added by someone since made j-board unlocks.
const LOCKING_ROLES = ['officer', 'treasurer', 'admin']
const lockedFor = (event, role, creatorRole) =>
    role === 'jboard' && event.track === 'jboard' && LOCKING_ROLES.includes(creatorRole)

// Who added it, as the list and the event's page return it: the name for the
// details popup, and the role that decides `canEdit`.
const CREATOR = { select: { firstName: true, lastName: true, username: true, member: { select: { role: true } } } }

// The two extras every event reply carries about its creator: their name, and
// whether the person asking may edit it. The nested row itself is dropped.
// The advisor isn't in it: they can't edit anything, so `canEdit` is false for
// them and the pages open the read-only details instead of the editor.
const RANK_OFFICER = ['officer', 'jboard', 'treasurer', 'admin']
function withCreator({ createdBy, ...event }, role) {
    const name = createdBy ? `${createdBy.firstName} ${createdBy.lastName}`.trim() || createdBy.username : null
    return {
        ...event,
        creatorName: name,
        canEdit: RANK_OFFICER.includes(role) && !lockedFor(event, role, createdBy?.member?.role)
    }
}

// Who sees an event saved as a draft and never published: whoever can add
// events, and the advisor, who reads everything staff do. To everyone else
// it doesn't exist (`published: true` on every read of theirs).
const DRAFT_READERS = ['officer', 'jboard', 'treasurer', 'admin', 'advisor']
export const seesDrafts = (role) => DRAFT_READERS.includes(role)

// The fields "save draft" parks on a live event, as the body sent them — the
// editor loads them straight back over the event.
const DRAFT_FIELDS = [
    'title', 'description', 'date', 'startTime', 'endTime', 'location', 'track', 'categoryId',
    'capacity', 'team', 'hideFromEvents', 'links', 'meetingUrl', 'nonmemberPrice', 'image'
]

// The 403 PUT and DELETE give j-board on a locked event (see lockedFor).
async function refuseLocked(eventId, viewer, res) {
    const event = await prisma.event.findUnique({ where: { eventId }, select: { track: true, team: true, createdBy: CREATOR } })
    if (!event || hiddenFrom(event, viewer)) {
        res.status(404).json({ message: 'Event not found' })
        return true
    }
    if (lockedFor(event, viewer.role, event.createdBy?.member?.role)) {
        res.status(403).json({ message: 'Only whoever added this event can change it' })
        return true
    }
    return false
}

// 'HH:MM' — what <input type="time"> hands back, and what the calendar prints.
const TIME = /^([01][0-9]|2[0-3]):[0-5][0-9]$/

// One web address as typed: an http(s) one, with https:// put on the front of
// one typed without a scheme ('zoom.us/j/…'). Returns { url } or { error }.
function readUrl(typed) {
    let url = typed
    if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) { url = `https://${url}` }
    let parsed
    try { parsed = new URL(url) } catch { return { error: `${url} isn't a web address` } }
    if (!['http:', 'https:'].includes(parsed.protocol)) { return { error: 'links must be http or https addresses' } }
    return { url: parsed.href }
}

// The tracks whose events can be held at a link: online ones, and the
// meetings — officers, EB board, j-board. Mirrors hasMeetingLink in
// frontend/lib/calendar.js.
export const MEETING_TRACKS = ['online', 'officers', 'board', 'jboard']

// An event's meeting link (meetingUrl): undefined when not sent, null
// for none (blank clears it), otherwise the address. Returns { meetingUrl }
// or { error }.
function readMeetingUrl(value) {
    if (value === undefined) { return { meetingUrl: undefined } }
    const typed = String(value ?? '').trim()
    if (!typed) { return { meetingUrl: null } }
    const { url, error } = readUrl(typed)
    return error ? { error: `meeting link: ${error}` } : { meetingUrl: url }
}

// The links an event's page lists under its photo: [{ title, url }], each an
// http(s) address (readUrl). A link with no title shows its address instead;
// a row with no address at all is dropped, so an empty box left on the form
// doesn't save. Returns { links } (null for none) or { error }.
const MAX_LINKS = 20
function readLinks(value) {
    if (value === null) { return { links: null } }
    if (!Array.isArray(value)) { return { error: 'links must be a list of { title, url }' } }
    const links = []
    for (const entry of value) {
        const title = String(entry?.title ?? '').trim().slice(0, 100)
        const typed = String(entry?.url ?? '').trim()
        if (!typed) { continue }
        const { url, error } = readUrl(typed)
        if (error) { return { error } }
        links.push({ title, url })
    }
    if (links.length > MAX_LINKS) { return { error: `at most ${MAX_LINKS} links` } }
    return { links: links.length ? links : null }
}

// What someone who hasn't paid dues is charged for it: the event's own
// non-member price, on a members-only one (`owe` is from duesLookup). Null
// when they owe nothing, or it's open to all.
const duesFor = (event, owe) => asksDues('event', event) ? owe(event.date.toISOString().slice(0, 10), event.nonmemberPrice) : null

// Seats spoken for. A waitlisted row is NOT one of them — that's the whole
// point of the waitlist — so the count is what fills the cap and nothing else.
// An open waitlist offer holds a seat too (see src/offers.js).
export const TAKEN = { attendanceStatus: { in: ['rsvped', 'attended', 'offered'] } }

// Who's queued behind those seats — shown on top of them on the cards ('25/20'),
// as on a lab's (labRoutes.js).
export const WAITING = { attendanceStatus: 'waitlisted' }

// ---- member-visible reads ----

// ?when=upcoming|past and ?type=official|social both optional, combinable.
//
// Officers-only events never reach a plain member. The member calendar filters
// them out on its own too, but that's the view side of the rule — this is the
// one that matters, because a page can't hide what it was never sent.
router.get('/', async (req, res) => {
    const { when, type } = req.query

    const where = {}
    if (when === 'upcoming') { where.date = { gte: new Date() } }
    if (when === 'past') { where.date = { lt: new Date() } }
    if (type !== undefined) {
        if (!EVENT_TYPES.includes(type)) {
            return res.status(400).json({ message: 'type must be official or social' })
        }
        where.type = type
    }

    try {
        const [viewer, owe] = await Promise.all([viewerOf(req), duesLookup(prisma, req.userId)])
        where.AND = visibleWhere(viewer)
        // a draft never published is only there for whoever can edit it
        const drafts = seesDrafts(req.role)
        if (!drafts) { where.published = true }
        // The rows are the same for everyone who sees the same tracks, and so
        // are the seat counts — both are kept (src/memo.js, src/seats.js)
        // until an event or a sign-up is written, so a page load reads only
        // this person's own rows. ?when= moves with the clock, so it's asked
        // fresh.
        const shape = JSON.stringify([type ?? null, viewer.role, viewer.teams, drafts])
        const keep = (name, read) => when ? read() : memo(`events:rows:${name}:${shape}`, SHARED_MS, read)
        const [events, seats, mine, previews] = await Promise.all([keep('list', () => prisma.event.findMany({
            where,
            include: {
                category: { select: { name: true } },
                createdBy: CREATOR
            },
            orderBy: [{ date: when === 'past' ? 'desc' : 'asc' }, { startTime: 'asc' }]
        })),
        seatCounts('event'),
        standings('event', req.userId, ['attendanceStatus', 'doorPayment']),
        // What staff's cards show for one with edits parked: the draft — its
        // fields as saved, less the picture, which is a data URL and goes as
        // an address like every other (draftImagePath). Its fingerprint is
        // worked out in the database (the same left(md5(x), 12) as imageKey)
        // so the picture itself never leaves it here. A draft with no `image`
        // didn't touch the picture; one with `image` null cleared it.
        //
        // Which have one is asked as a filter first, so the drafts of the
        // rest stay put. A cleared draft is a database NULL (Prisma.DbNull —
        // a plain null in `data` stores JSON's null instead, which still
        // counts as a value), and AnyNull matches either.
        drafts
            ? keep('drafts', async () => {
                const drafted = await prisma.event.findMany({ where: { ...where, NOT: { draft: { equals: Prisma.AnyNull } } }, select: { eventId: true } })
                if (!drafted.length) { return [] }
                return prisma.$queryRaw`
                    SELECT event_id AS "eventId",
                           draft - 'image' AS fields,
                           draft ? 'image' AS "touchesImage",
                           left(md5(draft->>'image'), 12) AS "imageKey"
                    FROM events WHERE event_id = ANY(${drafted.map((event) => event.eventId)}::int[])`
            })
            : []
        ])
        const parked = new Set(previews.map((preview) => preview.eventId))
        const draftCards = new Map(previews.map(({ eventId, fields, touchesImage, imageKey }) => [eventId, {
            fields,
            imageUrl: touchesImage ? draftImagePath(eventId, imageKey) : undefined
        }]))

        // Same extras the lab list carries: how many seats are gone, how many
        // are waiting behind them, and where the person asking stands on it.
        res.json(events.map((event) => ({
            ...withCreator(event, req.role),
            // staff: whether a live one has edits saved as a draft waiting,
            // and what they'd make the card (see draftCards above)
            hasDraft: parked.has(event.eventId),
            ...(draftCards.has(event.eventId) ? { draftCard: {
                ...draftCards.get(event.eventId).fields,
                imageUrl: draftCards.get(event.eventId).imageUrl === undefined
                    ? event.imageUrl
                    : draftCards.get(event.eventId).imageUrl
            } } : {}),
            taken: seats(event.eventId).taken,
            waitlistCount: seats(event.eventId).waiting,
            mine: mine.get(event.eventId)?.attendanceStatus ?? null,
            // unpaid dues: { schoolYear, amount, price } — the card shows the
            // price, the page warns about it (see src/dues.js). Nothing owed
            // once their entry for this one is settled, as on its page.
            dues: mine.get(event.eventId)?.doorPayment ? null : duesFor(event, owe)
        })))
    } catch (err) {
        console.error(err.message)
        res.sendStatus(500)
    }
})

router.get('/:id', async (req, res) => {
    const eventId = parseInt(req.params.id)
    if (isNaN(eventId)) { return res.status(400).json({ message: 'Invalid event id' }) }

    try {
        // A member's page asks again every minute while it's open; the row
        // is the same for all of them, so it's kept (src/memo.js) until an
        // event is written. Staff's carries the parked edits, read fresh.
        const readEvent = (extra = {}) => prisma.event.findUnique({
            where: { eventId },
            include: { category: { select: { name: true } }, createdBy: CREATOR },
            ...extra
        })
        const [event, viewer] = await Promise.all([
            seesDrafts(req.role)
                // the editor loads the parked edits too
                ? readEvent({ omit: { draft: false } })
                : memo(`events:rows:one:${eventId}`, SHARED_MS, readEvent),
            viewerOf(req)
        ])
        // a draft never published doesn't exist for a member
        if (!event || (!event.published && !seesDrafts(req.role))) { return res.status(404).json({ message: 'Event not found' }) }
        // a board-only event doesn't exist as far as a member is concerned —
        // 404, not 403, so the reply doesn't confirm there's something there
        if (hiddenFrom(event, viewer)) {
            return res.status(404).json({ message: 'Event not found' })
        }

        // Where the person asking stands on it — what /events/view switches
        // on, the same extras a lab's page gets: their status, seats gone,
        // whether they've been asked to confirm, and their place in the queue.
        const [link, seats, owe] = await Promise.all([
            prisma.memberEvent.findUnique({ where: { memberId_eventId: { memberId: req.userId, eventId } } }),
            // kept until a sign-up is written (src/seats.js)
            seatCounts('event'),
            duesLookup(prisma, req.userId)
        ])
        const { taken, waiting: waitlistCount } = seats(eventId)
        let waitlistPosition = null
        if (link?.attendanceStatus === 'waitlisted') {
            const ahead = await prisma.memberEvent.count({
                where: { eventId, attendanceStatus: 'waitlisted', waitlistedAt: { lt: link.waitlistedAt } }
            })
            waitlistPosition = ahead + 1
        }
        // what paying would do for them, holding a spot or an offer of one
        const standing = ['rsvped', 'offered'].includes(link?.attendanceStatus)
            ? await payable(prisma, req.userId, 'event', eventId, event)
            : null

        res.json({
            ...withCreator(event, req.role),
            taken,
            waitlistCount,
            mine: link?.attendanceStatus ?? null,
            confirmPending: link?.attendanceStatus === 'rsvped' && Boolean(link.confirmSentAt) && !link.confirmedAt,
            confirmBy: link?.confirmBy ?? null,
            confirmedAt: link?.confirmedAt ?? null,
            waitlistPosition,
            // nothing owed once their entry for this one is settled
            dues: link?.doorPayment ? null : duesFor(event, owe),
            // when payment's due, and whether their confirm / accept waits on
            // one (as a lab's — see labRoutes.js)
            paymentDueAt: paymentDueAt(event),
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
            // true once it's begun — the page stops offering the rsvp button
            started: startsAt(event).getTime() <= Date.now()
        })
    } catch (err) {
        console.error(err.message)
        res.sendStatus(500)
    }
})

// ---- officer+ event management ----

router.post('/', requireRole('officer'), async (req, res) => {
    // j-board's treasury team keeps the books, not the calendar (treasury.js)
    if (onTreasuryTeam(req)) {
        return res.status(403).json({ message: 'J-board\u2019s treasury team can\u2019t add events' })
    }
    const { title, type, track, categoryId, description, date, startTime, location, image, capacity, hideFromEvents } = req.body
    const { links, error: linksError } = readLinks(req.body.links ?? null)
    if (linksError) { return res.status(400).json({ message: linksError }) }
    const { team, error: teamError } = readTeam(req.body.team)
    if (teamError) { return res.status(400).json({ message: teamError }) }
    const { meetingUrl, error: meetingError } = readMeetingUrl(req.body.meetingUrl)
    if (meetingError) { return res.status(400).json({ message: meetingError }) }
    const { price, error: priceError } = readPrice(req.body.nonmemberPrice)
    if (priceError) { return res.status(400).json({ message: priceError }) }
    const { due, error: dueError } = readDueOverride(req.body.paymentDueOverride)
    if (dueError) { return res.status(400).json({ message: dueError }) }
    const forJboard = track === 'jboard'
    const viewer = await viewerOf(req)
    // j-board files for their own team or all of j-board — another team's
    // would vanish off their calendar the moment it saved
    if (forJboard && otherTeam({ track, team: team ?? null }, viewer)) {
        return res.status(403).json({ message: 'You can only add j-board events for your own team' })
    }
    const uncapped = UNCAPPED_TRACKS.includes(track)
    // `published: false` is "save draft": kept off members' pages until it's
    // published (PUT). A draft still needs its date — every event has one.
    if (req.body.published !== undefined && typeof req.body.published !== 'boolean') {
        return res.status(400).json({ message: 'published must be true or false' })
    }

    if (!title || !date) {
        return res.status(400).json({ message: 'title and date are required' })
    }
    if (!EVENT_TYPES.includes(type)) {
        return res.status(400).json({ message: 'type must be official or social' })
    }
    if (track !== undefined && !EVENT_TRACKS.includes(track)) {
        return res.status(400).json({ message: `track must be one of: ${EVENT_TRACKS.join(', ')}` })
    }
    if (hideFromEvents !== undefined && typeof hideFromEvents !== 'boolean') {
        return res.status(400).json({ message: 'hideFromEvents must be true or false' })
    }
    // an officer can't file something j-board-only, nor j-board something
    // officers-only — it'd vanish off their own calendar the moment it saved
    if (hiddenTracks(req.role).includes(track)) {
        return res.status(403).json({ message: 'You can\'t add an event to that track' })
    }
    const eventDate = new Date(date)
    if (isNaN(eventDate.getTime())) {
        return res.status(400).json({ message: 'date must be a valid date (YYYY-MM-DD)' })
    }
    if (startTime !== undefined && startTime !== null && startTime !== '' && !TIME.test(startTime)) {
        return res.status(400).json({ message: 'startTime must be HH:MM' })
    }
    const { endTime, error: endError } = readEndTime(req.body.endTime ?? null, startTime || null)
    if (endError) { return res.status(400).json({ message: endError }) }
    // a due date of its own only where anyone pays — a members-only one, as
    // the price
    const paymentDueOverride = (track ?? 'members') === 'members' ? due ?? null : null
    const badDue = dueOverrideError({ date: eventDate, startTime: startTime || null, paymentDueOverride })
    if (badDue) { return res.status(400).json({ message: badDue }) }
    if (capacity !== undefined && capacity !== null && (!Number.isInteger(capacity) || capacity < 1)) {
        return res.status(400).json({ message: 'capacity must be a positive integer (or omitted for unlimited)' })
    }

    try {
        const event = await prisma.event.create({
            data: {
                title,
                type,
                track,
                categoryId: categoryId ?? null,
                description,
                date: eventDate,
                startTime: startTime || null,
                endTime,
                location: location?.trim() || null,
                // a copied event hands back the address of the cover it came
                // with (GET /api/img/...): the same picture, copied over
                image: (await imageFrom(prisma, image, { kinds: ['event', 'lab'] })) ?? null,
                // the board's tracks have no seat cap; j-board has a team
                capacity: uncapped ? null : capacity,
                team: forJboard ? team ?? null : null,
                // a meeting link only where one's asked for (MEETING_TRACKS)
                meetingUrl: MEETING_TRACKS.includes(track) ? meetingUrl ?? null : null,
                // only a members-only event charges anyone at the door
                // (asksDues) — the column's default 'members' counts too
                nonmemberPrice: (track ?? 'members') === 'members' ? price ?? 0 : 0,
                paymentDueOverride,
                hideFromEvents: hideFromEvents ?? false,
                links,
                published: req.body.published !== false,
                createdById: req.userId
            },
            include: { createdBy: CREATOR }
        })
        res.status(201).json({ ...withCreator(event, req.role), hasDraft: false })
    } catch (err) {
        // categoryId naming a tag that isn't on the calendar's legend
        if (err.code === 'P2003') { return res.status(400).json({ message: 'Unknown categoryId' }) }
        console.error(err.message)
        res.sendStatus(500)
    }
})

// Partial update. How a save lands depends on the event, as a lab's does:
//
//   published: true    the fields go onto the event, it goes (or stays) live,
//                      and any waiting draft is cleared — it's been published
//   published: false   on one members can't see yet, the same but it stays
//                      hidden. On a live one it can't be the row itself —
//                      people are signed up to what it says — so the fields
//                      are parked in `draft` and the live event is untouched.
//   discardDraft       throws the parked edits away
//   neither            a plain edit, as before
router.put('/:id', requireRole('officer'), async (req, res) => {
    const eventId = parseInt(req.params.id)
    if (isNaN(eventId)) { return res.status(400).json({ message: 'Invalid event id' }) }
    if (req.body.published !== undefined && typeof req.body.published !== 'boolean') {
        return res.status(400).json({ message: 'published must be true or false' })
    }

    // partial update: only touch fields the client actually sent
    const data = {}
    if (req.body.title !== undefined) { data.title = req.body.title }
    if (req.body.description !== undefined) { data.description = req.body.description }
    // the address the edit form was handed means the picture's untouched
    if (readImage(req.body.image) !== undefined) { data.image = req.body.image }
    if (req.body.location !== undefined) { data.location = req.body.location?.trim() || null }
    if (req.body.type !== undefined) {
        if (!EVENT_TYPES.includes(req.body.type)) {
            return res.status(400).json({ message: 'type must be official or social' })
        }
        data.type = req.body.type
    }
    if (req.body.track !== undefined) {
        if (!EVENT_TRACKS.includes(req.body.track)) {
            return res.status(400).json({ message: `track must be one of: ${EVENT_TRACKS.join(', ')}` })
        }
        if (hiddenTracks(req.role).includes(req.body.track)) {
            return res.status(403).json({ message: 'You can\'t move an event to that track' })
        }
        data.track = req.body.track
    }
    if (req.body.categoryId !== undefined) { data.categoryId = req.body.categoryId }
    if (req.body.hideFromEvents !== undefined) {
        if (typeof req.body.hideFromEvents !== 'boolean') {
            return res.status(400).json({ message: 'hideFromEvents must be true or false' })
        }
        data.hideFromEvents = req.body.hideFromEvents
    }
    if (req.body.links !== undefined) {
        const { links, error } = readLinks(req.body.links)
        if (error) { return res.status(400).json({ message: error }) }
        data.links = links
    }
    const teamRead = readTeam(req.body.team)
    if (teamRead.error) { return res.status(400).json({ message: teamRead.error }) }
    if (teamRead.team !== undefined) { data.team = teamRead.team }
    const meetingRead = readMeetingUrl(req.body.meetingUrl)
    if (meetingRead.error) { return res.status(400).json({ message: meetingRead.error }) }
    if (meetingRead.meetingUrl !== undefined) { data.meetingUrl = meetingRead.meetingUrl }
    const priceRead = readPrice(req.body.nonmemberPrice)
    if (priceRead.error) { return res.status(400).json({ message: priceRead.error }) }
    if (priceRead.price !== undefined) { data.nonmemberPrice = priceRead.price }
    const dueRead = readDueOverride(req.body.paymentDueOverride)
    if (dueRead.error) { return res.status(400).json({ message: dueRead.error }) }
    if (dueRead.due !== undefined) { data.paymentDueOverride = dueRead.due }
    // "no due date" (the check-in page's payments popup)
    const noDueRead = readNoDue(req.body.noPaymentDue)
    if (noDueRead.error) { return res.status(400).json({ message: noDueRead.error }) }
    if (noDueRead.noDue !== undefined) { data.noPaymentDue = noDueRead.noDue }
    if (req.body.startTime !== undefined) {
        if (req.body.startTime && !TIME.test(req.body.startTime)) {
            return res.status(400).json({ message: 'startTime must be HH:MM' })
        }
        data.startTime = req.body.startTime || null
    }
    if (req.body.date !== undefined) {
        const eventDate = new Date(req.body.date)
        if (isNaN(eventDate.getTime())) {
            return res.status(400).json({ message: 'date must be a valid date (YYYY-MM-DD)' })
        }
        data.date = eventDate
    }
    if (req.body.capacity !== undefined) {
        if (req.body.capacity !== null && (!Number.isInteger(req.body.capacity) || req.body.capacity < 1)) {
            return res.status(400).json({ message: 'capacity must be a positive integer or null' })
        }
        data.capacity = req.body.capacity
    }

    // moved to another day or time: the day-before reminder is owed again
    if (data.date !== undefined || data.startTime !== undefined) { data.reminderSentAt = null }
    if (req.body.endTime !== undefined && req.body.endTime !== null && req.body.endTime !== '' && !TIME.test(req.body.endTime)) {
        return res.status(400).json({ message: 'endTime must be HH:MM' })
    }

    try {
        // one on a track this role can't see doesn't exist for them — the
        // same 404 GET /:id gives, so editing by id can't get round it — and
        // one locked to its creator (lockedFor) is refused
        const viewer = await viewerOf(req)
        if (await refuseLocked(eventId, viewer, res)) { return }
        // a team only on a j-board event, a seat cap only off one, a meeting
        // link only on a MEETING_TRACKS one — whichever track it ends up on after
        // this edit
        const existing = await prisma.event.findUnique({
            where: { eventId },
            select: { track: true, team: true, date: true, startTime: true, endTime: true, paymentDueOverride: true, noPaymentDue: true, published: true }
        })
        if (req.body.discardDraft === true) {
            const event = await prisma.event.update({ where: { eventId }, data: { draft: Prisma.DbNull }, include: { createdBy: CREATOR } })
            return res.json({ ...withCreator(event, req.role), hasDraft: false })
        }
        const track = data.track ?? existing.track
        if (UNCAPPED_TRACKS.includes(track)) { data.capacity = null }
        if (track !== 'jboard') { data.team = null }
        if (!MEETING_TRACKS.includes(track)) { data.meetingUrl = null }
        // and a non-member price, and a due date to pay it by, only on a
        // members-only one
        if (track !== 'members') {
            data.nonmemberPrice = 0
            data.paymentDueOverride = null
        }
        // the end time against the start it'll have after this edit: one
        // sent is checked; one left alone goes if the start went, or moved
        // past it
        const startAfter = data.startTime !== undefined ? data.startTime : existing.startTime
        if (req.body.endTime !== undefined) {
            const { endTime, error } = readEndTime(req.body.endTime, startAfter)
            if (error) { return res.status(400).json({ message: error }) }
            data.endTime = endTime
        } else if (existing.endTime && (!startAfter || existing.endTime <= startAfter)) {
            data.endTime = null
        }
        if (otherTeam({ track, team: data.team !== undefined ? data.team : existing.team }, viewer)) {
            return res.status(403).json({ message: 'You can only move j-board events to your own team' })
        }
        // the due date against the day and start it'll have; moved, the sweep
        // that enforces it is owed again if it's still to come
        // ("no due date" turned back off goes back to one that has to still
        // be ahead, and starts what was left from before over — dueDateBack)
        const dueBack = existing.noPaymentDue && data.noPaymentDue === false
        if (data.paymentDueOverride !== undefined || data.date !== undefined || data.startTime !== undefined || data.noPaymentDue !== undefined) {
            const after = { ...existing, ...data }
            const badDue = dueOverrideError(after, existing.paymentDueOverride) ?? (dueBack ? dueBackOnError(after) : null)
            if (badDue) { return res.status(400).json({ message: badDue }) }
            Object.assign(data, resweep(after))
        }
        // Everything's been checked against what it'd become either way, so
        // a draft parked here is one that would publish cleanly.
        let update = data
        if (req.body.published === true) {
            update = { ...data, published: true, draft: Prisma.DbNull }
        } else if (req.body.published === false) {
            update = existing.published
                // stored as the body was sent, so the editor can load it
                // back; an untouched picture isn't parked — it's the live
                // one already
                ? { draft: Object.fromEntries(
                    DRAFT_FIELDS
                        .filter((field) => (field === 'image' ? readImage(req.body.image) : req.body[field]) !== undefined)
                        .map((field) => [field, req.body[field]])
                ) }
                : { ...data, published: false }
        }
        const event = await prisma.event.update({ where: { eventId }, data: update, include: { createdBy: CREATOR }, omit: { draft: false } })
        if (dueBack && update.noPaymentDue === false) { await dueDateBack(prisma, 'event', eventId) }
        const { draft, ...rest } = event
        res.json({ ...withCreator(rest, req.role), draft: draft ?? null, hasDraft: draft != null })
    } catch (err) {
        if (err.code === 'P2025') { return res.status(404).json({ message: 'Event not found' }) }
        if (err.code === 'P2003') { return res.status(400).json({ message: 'Unknown categoryId' }) }
        console.error(err.message)
        res.sendStatus(500)
    }
})

// The event's "allow j-board access" switch, from its dots menu on /events:
// { allowed }. Officers, the treasurer and admins only — not j-board, whose
// access it is (see jboardDoor in roster.js).
router.put('/:id/jboard-access', requireRole('officer'), denyRole('jboard'), async (req, res) => {
    const eventId = parseInt(req.params.id)
    if (isNaN(eventId)) { return res.status(400).json({ message: 'Invalid event id' }) }
    if (typeof req.body?.allowed !== 'boolean') { return res.status(400).json({ message: 'allowed must be true or false' }) }
    try {
        const event = await prisma.event.update({ where: { eventId }, data: { jboardAccess: req.body.allowed }, select: { eventId: true, jboardAccess: true } })
        res.json(event)
    } catch (err) {
        if (err.code === 'P2025') { return res.status(404).json({ message: 'Event not found' }) }
        console.error(err.message)
        res.sendStatus(500)
    }
})

router.delete('/:id', requireRole('officer'), async (req, res) => {
    const eventId = parseInt(req.params.id)
    if (isNaN(eventId)) { return res.status(400).json({ message: 'Invalid event id' }) }

    try {
        if (await refuseLocked(eventId, await viewerOf(req), res)) { return }
        // cascades to member_event rows per the schema
        await prisma.event.delete({ where: { eventId } })
        res.json({ message: 'Event deleted' })
    } catch (err) {
        if (err.code === 'P2025') { return res.status(404).json({ message: 'Event not found' }) }
        console.error(err.message)
        res.sendStatus(500)
    }
})

// The check-in page's roster and its by-hand buttons (see roster.js).
mountRoster(router, {
    kindName: 'event',
    parentName: 'event',
    linkName: 'memberEvent',
    key: 'eventId',
    compound: 'memberId_eventId',
    points: (event) => eventPoints(event.type),
    label: 'Event'
})

// The feedback form, and the check-in page's list of what came in (see
// src/feedback.js).
mountFeedback(router, 'event')

// ---- member actions ----

// RSVP. Capped events (capacity set) behave exactly like labs: when full,
// the member joins the online waitlist and is auto-promoted if a seat opens.
// Uncapped events (capacity null) always RSVP directly.
router.post('/:eventId/rsvp', async (req, res) => {
    const eventId = parseInt(req.params.eventId)
    if (isNaN(eventId)) { return res.status(400).json({ message: 'Invalid event id' }) }

    try {
        const event = await prisma.event.findUnique({ where: { eventId }, select: PARENT_SELECT.event })
        // a board-only event doesn't exist for a member — the same 404
        // GET /:id gives, so signing up by id can't get round it
        // nor does one never published, for anyone signing up
        if (!event || !event.published || hiddenFrom(event, await viewerOf(req))) {
            return res.status(404).json({ message: 'Event not found' })
        }

        const existing = await prisma.memberEvent.findUnique({
            where: { memberId_eventId: { memberId: req.userId, eventId } }
        })
        // once it's begun, sign-ups are the door's business (the QR scan and
        // the check-in page) — but an offer in hand can still be taken
        if (startsAt(event).getTime() <= Date.now() && existing?.attendanceStatus !== 'offered') {
            return res.status(409).json({ message: 'This event has already started' })
        }
        if (existing) {
            // pressing the button while holding an offer accepts it
            if (existing.attendanceStatus === 'offered') {
                const accepted = await acceptOffer('event', eventId, req.userId)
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

        // under the event's row lock, so two sign-ups for the last seat queue
        // up rather than both counting it free (see lockParent)
        const result = await prisma.$transaction(async (tx) => {
            await lockParent(tx, 'event', eventId)
            if (event.capacity !== null) {
                const seatsTaken = await tx.memberEvent.count({
                    where: { eventId, ...TAKEN }
                })
                if (seatsTaken >= event.capacity) {
                    const rsvp = await tx.memberEvent.create({
                        data: {
                            memberId: req.userId,
                            eventId,
                            attendanceStatus: 'waitlisted',
                            waitlistedAt: new Date()
                        }
                    })
                    return { code: 'WAITLISTED', rsvp }
                }
            }
            const rsvp = await tx.memberEvent.create({
                data: { memberId: req.userId, eventId }   // status defaults to 'rsvped'
            })
            return { code: 'RSVPED', rsvp }
        })

        if (result.code === 'WAITLISTED') {
            // someone waiting is what makes missed confirmation and payment
            // deadlines count — see waitingFor in src/offers.js
            // this one's, not everything's (the hourly run has the rest)
            expireOffers({ only: ['event', eventId] }).catch((err) => console.error(`Offer sweep failed: ${err.message}`))
            enforcePaymentRules(new Date(), { only: ['event', eventId] }).catch((err) => console.error(`Payment sweep failed: ${err.message}`))
            return res.status(202).json({
                code: 'WAITLISTED',
                message: 'Event is full. You are on the waitlist and will be offered a spot if one opens',
                rsvp: result.rsvp
            })
        }
        // signed up after its payment due date: 48 hours to pay, and the
        // first reminder now (src/payments.js)
        owingLate('event', eventId, req.userId).catch((err) => console.error(`Late payment clock failed: ${err.message}`))
        res.status(201).json({ code: 'RSVPED', message: 'RSVP confirmed', rsvp: result.rsvp })
    } catch (err) {
        // the same button pressed twice at once: the second insert loses
        if (err.code === 'P2002') { return res.json({ code: 'ALREADY_RSVPED', message: 'You are already RSVP\'d' }) }
        console.error(err.message)
        res.sendStatus(500)
    }
})

// A member confirming their spot from the event's page rather than the email
// (the check-in page's "confirmation" — src/offers.js).
router.post('/:eventId/confirm', async (req, res) => {
    const eventId = parseInt(req.params.eventId)
    if (isNaN(eventId)) { return res.status(400).json({ message: 'Invalid event id' }) }
    try {
        const result = await confirmSpot('event', eventId, req.userId)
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

// Un-RSVP (or turn down an offer). A paid entry isn't refunded — the club
// buys the materials ahead — and the page says so before they go. If a held seat frees up, the oldest
// waitlisted member is offered it in the same transaction — see src/offers.js.
router.delete('/:eventId/rsvp', async (req, res) => {
    const eventId = parseInt(req.params.eventId)
    if (isNaN(eventId)) { return res.status(400).json({ message: 'Invalid event id' }) }

    try {
        const existing = await prisma.memberEvent.findUnique({
            where: { memberId_eventId: { memberId: req.userId, eventId } }
        })
        if (!existing) { return res.status(404).json({ message: 'You have no RSVP for this event' }) }
        if (existing.attendanceStatus === 'attended') {
            return res.status(409).json({ message: 'You are already checked in and cannot un-RSVP' })
        }
        const promoted = await prisma.$transaction(async (tx) => {
            await lockParent(tx, 'event', eventId)
            await tx.memberEvent.delete({
                where: { memberId_eventId: { memberId: req.userId, eventId } }
            })

            // leaving the waitlist frees no seat — only a held one (a
            // confirmed RSVP or an open offer) does, and it's offered to the
            // front of the waitlist, who has to accept it (src/offers.js)
            if (existing.attendanceStatus !== 'rsvped' && existing.attendanceStatus !== 'offered') { return null }
            return offerNext(tx, 'event', eventId)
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

// Officer scans a member's QR. RSVP'd → checked in (+points: official 5,
// social 3, awarded exactly once at the transition to attended). Not signed
// up at all (a walk-in) → checked in only while check-in is open, a seat's
// free and nobody's on the waitlist; otherwise to the back of the waitlist
// (src/walkIns.js).
//
// A members-only event asks after dues the way a lab does: someone unpaid
// comes back DUES_UNPAID, and the officer's answer is the same scan with
// `dues` set (see src/dues.js). Body: { qrToken, dues? }
router.post('/:eventId/checkin', requireRole('officer'), requireNotAttendee('eventId', 'event'), async (req, res) => {
    const eventId = parseInt(req.params.eventId)
    if (isNaN(eventId)) { return res.status(400).json({ message: 'Invalid event id' }) }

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
        const event = await prisma.event.findUnique({ where: { eventId }, select: PARENT_SELECT.event })
        // nobody's coming to a draft yet
        if (!event || !event.published) { return res.status(404).json({ message: 'Event not found' }) }

        const existing = await prisma.memberEvent.findUnique({
            where: { memberId_eventId: { memberId: decoded.id, eventId } }
        })

        // walk-in with no row: the back of the waitlist (no points —
        // waitlisting never earns) unless there's room for them ahead of it
        if (!existing && !(await walkInRoom(prisma, 'event', eventId, event))) {
            const waitlisted = await prisma.$transaction(async (tx) => {
                await lockParent(tx, 'event', eventId)
                return waitlistWalkIn(tx, 'event', eventId, decoded.id)
            })
            return walkInWaitlisted(res, event, waitlisted)
        }

        if (existing?.attendanceStatus === 'attended') {
            return res.json({ code: 'ALREADY_CHECKED_IN', message: 'Already checked in' })
        }
        if (existing?.attendanceStatus === 'waitlisted') {
            return res.status(202).json({ code: 'ALREADY_WAITLISTED', message: 'Still on the waitlist' })
        }

        const owed = asksDues('event', event)
            ? await doorOwed(prisma, existing ?? { memberId: decoded.id }, event.date.toISOString().slice(0, 10), event.nonmemberPrice)
            : null
        if (owed && !dues) { return duesUnpaid(res, decoded.id, owed) }
        const problem = owed && duesAnswerProblem(owed, dues)
        if (problem) { return res.status(400).json({ message: problem }) }

        // rsvped (or a walk-in let in) → attended, points awarded atomically
        // with the transition
        const attendance = await prisma.$transaction(async (tx) => {
            if (!existing) {
                // the room's looked at again under the lock: the last seat may
                // have gone (or someone joined the waitlist) since
                await lockParent(tx, 'event', eventId)
                if (!(await walkInRoom(tx, 'event', eventId, event))) {
                    return { waitlisted: await waitlistWalkIn(tx, 'event', eventId, decoded.id) }
                }
            }
            const door = owed
                ? await settleDues(tx, { owed, dues, memberId: decoded.id, actorId: req.userId, item: { kind: 'event', id: eventId, title: event.title }, paidBy: readPaidBy(req.body) })
                : null
            const row = existing
                ? await tx.memberEvent.update({
                    where: { memberId_eventId: { memberId: decoded.id, eventId } },
                    data: { attendanceStatus: 'attended', offerSentAt: null, ...(door ?? {}) }
                })
                : await tx.memberEvent.create({
                    data: { memberId: decoded.id, eventId, attendanceStatus: 'attended', ...(door ?? {}) }
                })
            await tx.member.update({
                where: { userId: decoded.id },
                data: { points: { increment: eventPoints(event.type) } }
            })
            await log({
                actorId: req.userId, action: 'checked_in', targetId: decoded.id, points: eventPoints(event.type),
                details: { kind: 'event', id: eventId, title: event.title, by: 'qr', ...(existing ? {} : { walkIn: true }) }
            }, tx)
            return { row }
        })
        if (attendance.waitlisted) { return walkInWaitlisted(res, event, attendance.waitlisted) }
        res.json({ code: 'CHECKED_IN', message: `Checked in (+${eventPoints(event.type)} points)`, attendance: attendance.row, walkIn: !existing })
    } catch (err) {
        if (err.code === 'P2003') { return res.status(404).json({ message: 'Event or member not found' }) }
        // the treasurer marked them paid while the popup was up — scan again
        if (err.code === 'P2002') { return res.status(409).json({ message: 'Their dues were just marked paid. Scan them again' }) }
        console.error(err.message)
        res.sendStatus(500)
    }
})

export default router
