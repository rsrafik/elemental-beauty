// Members paying on their own — the ways to pay, a payment sent in from a
// lab's page, the treasurer approving or sending it back, and taking an
// approval back (the check-in page's grey $, the dues card's undo) — against
// a real Postgres. Same rules as money.test.js: the database's name has to
// contain "test", and every row made here is removed at the end.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'

process.env.GMAIL_USER = ''
process.env.GMAIL_APP_PASSWORD = ''
process.env.RESEND_API_KEY = ''
process.env.JWT_SECRET ||= 'test-jwt-secret'
process.env.QR_SECRET ||= 'test-qr-secret'

const url = process.env.DATABASE_URL ?? ''
const skip = !/test/i.test(url.split('/').pop() ?? '')
    ? 'DATABASE_URL must point at a database with "test" in its name'
    : false

// labs dated into a school year nothing else uses, so its dues are this
// file's to set
const DAY = '2033-02-10'
const YEAR = '2032–33'
const QR = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

let prisma, routes
const tag = `p${Date.now().toString(36)}`
const made = { users: [], labs: [], events: [], methods: [] }

before(async () => {
    if (skip) { return }
    prisma = (await import('../src/prismaClient.js')).default
    routes = {
        payments: (await import('../src/routes/paymentRoutes.js')).default,
        methods: (await import('../src/routes/paymentMethodRoutes.js')).default,
        labs: (await import('../src/routes/labRoutes.js')).default,
        events: (await import('../src/routes/eventRoutes.js')).default,
        dues: (await import('../src/routes/duesRoutes.js')).default,
        members: (await import('../src/routes/memberRoutes.js')).default,
        reimbursements: (await import('../src/routes/reimbursementRoutes.js')).default,
        img: (await import('../src/routes/imageRoutes.js')).default
    }
    await prisma.yearTarget.upsert({
        where: { schoolYear: YEAR },
        update: { duesAmount: 25 },
        create: { schoolYear: YEAR, incomeGoal: 0, expenseBudget: 0, duesAmount: 25 }
    })
})

after(async () => {
    if (skip) { return }
    const users = { in: made.users }
    await prisma.memberPayment.deleteMany({ where: { memberId: users } })
    await prisma.transaction.deleteMany({ where: { reimbursement: { memberId: users } } })
    await prisma.reimbursement.deleteMany({ where: { memberId: users } })
    await prisma.duesPayment.deleteMany({ where: { memberId: users } })
    await prisma.transaction.deleteMany({ where: { source: { contains: tag } } })
    await prisma.activityLog.deleteMany({ where: { OR: [{ targetId: users }, { actorId: users }] } })
    await prisma.lab.deleteMany({ where: { labId: { in: made.labs } } })
    await prisma.event.deleteMany({ where: { eventId: { in: made.events } } })
    await prisma.paymentMethod.deleteMany({ where: { methodId: { in: made.methods } } })
    await prisma.user.deleteMany({ where: { userId: users } })
    await prisma.yearTarget.deleteMany({ where: { schoolYear: YEAR } })
    await prisma.$disconnect()
})

let counter = 0
// a j-board member's teams, for the stand-in auth middleware in as()
const teamsOf = new Map()
async function person(role, jboardTeams = []) {
    const n = counter++
    const user = await prisma.user.create({
        data: {
            username: `${tag}_${n}`,
            email: `${tag}_${n}@example.com`,
            passwordHash: 'x',
            firstName: tag,
            lastName: `P${n}`,
            emailVerified: true,
            waiverSigned: true,
            member: { create: { role, jboardTeams } }
        }
    })
    made.users.push(user.userId)
    teamsOf.set(user.userId, jboardTeams)
    return user.userId
}

async function lab(signedUp = [], date = DAY) {
    const row = await prisma.lab.create({ data: { title: `${tag} lab ${made.labs.length}`, date: new Date(date), nonmemberPrice: 20 } })
    made.labs.push(row.labId)
    for (const memberId of signedUp) {
        await prisma.memberLab.create({ data: { memberId, labId: row.labId } })
    }
    return row.labId
}

// every seat taken, and `waiting` in line for one
async function fill(labId, waiting) {
    const capacity = await prisma.memberLab.count({ where: { labId, attendanceStatus: { in: ['rsvped', 'offered', 'attended'] } } })
    await prisma.lab.update({ where: { labId }, data: { capacity } })
    await prisma.memberLab.create({ data: { memberId: waiting, labId, attendanceStatus: 'waitlisted', waitlistedAt: new Date() } })
}

// the real routes, behind a stand-in for the auth middleware
async function as(userId, role, mount, run) {
    const app = express()
    app.use(express.json({ limit: '15mb' }))
    app.use((req, res, next) => { req.userId = userId; req.role = role; req.jboardTeams = teamsOf.get(userId) ?? []; next() })
    app.use('/', routes[mount])
    const server = app.listen(0)
    try {
        return await run(`http://localhost:${server.address().port}`)
    } finally {
        server.close()
    }
}

const send = (url, method, body) => fetch(url, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
})
const json = async (url) => (await fetch(url)).json()

async function aMethod() {
    const treasurer = await person('treasurer')
    return as(treasurer, 'treasurer', 'methods', async (base) => {
        const method = await (await send(base, 'POST', { title: `${tag} Venmo`, image: QR, description: '@club' })).json()
        made.methods.push(method.methodId)
        return method
    })
}

test('only the treasurer or an admin keeps the ways to pay; everyone reads them', { skip }, async () => {
    const officer = await person('officer')
    const member = await person('member')
    const treasury = await person('jboard')
    await as(officer, 'officer', 'methods', async (base) => {
        assert.equal((await send(base, 'POST', { title: 'Venmo' })).status, 403)
    })
    await as(treasury, 'jboard', 'methods', async (base) => {
        assert.equal((await send(base, 'POST', { title: 'Venmo' })).status, 403)
    })
    const admin = await person('admin')
    await as(admin, 'admin', 'methods', async (base) => {
        assert.equal((await send(base, 'POST', {})).status, 400)
        assert.equal((await send(base, 'POST', { title: 'x', image: 'not a picture' })).status, 400)
    })
    const method = await aMethod()
    assert.equal(method.description, '@club')
    await as(member, 'member', 'methods', async (base) => {
        assert.ok((await json(base)).some((row) => row.methodId === method.methodId))
    })
})

test('a lab fee sent in, approved, then taken back from the grey $', { skip }, async () => {
    const method = await aMethod()
    const treasurer = await person('treasurer')
    const officer = await person('officer')
    const member = await person('member')
    const labId = await lab([member])

    // what they can pay for: the fee, or the year's dues
    let payment
    await as(member, 'member', 'payments', async (base) => {
        const options = await json(`${base}/options?labId=${labId}`)
        assert.deepEqual(options.choices.map((choice) => [choice.kind, choice.amount]), [['fee', 20], ['dues', 25]])
        assert.equal(options.schoolYear, YEAR)

        assert.equal((await send(base, 'POST', { kind: 'fee', labId, methodId: method.methodId })).status, 400)
        assert.equal((await send(base, 'POST', { kind: 'fee', labId, reference: 'X1' })).status, 400)
        const sent = await send(base, 'POST', { kind: 'fee', labId, methodId: method.methodId, reference: '#X1', screenshot: QR })
        assert.equal(sent.status, 201)
        payment = await sent.json()
        assert.equal(payment.status, 'pending')
        assert.equal(payment.reference, 'X1')
        assert.equal(payment.amount, 20)
        // one waiting at a time
        assert.equal((await send(base, 'POST', { kind: 'fee', labId, methodId: method.methodId, reference: 'X2' })).status, 409)
    })

    // the roster says it's waiting
    await as(officer, 'officer', 'labs', async (base) => {
        const row = (await json(`${base}/${labId}/roster`)).find((entry) => entry.memberId === member)
        assert.equal(row.paymentPending, true)
        assert.equal(row.owesDues, true)
    })

    // a member can't approve it; officers and up can
    await as(member, 'member', 'payments', async (base) => {
        assert.equal((await send(`${base}/${payment.paymentId}/approve`, 'POST')).status, 403)
    })
    await as(treasurer, 'treasurer', 'payments', async (base) => {
        const listed = await json(`${base}?labId=${labId}&status=pending`)
        assert.deepEqual(listed.map((row) => row.paymentId), [payment.paymentId])
        assert.equal((await send(`${base}/${payment.paymentId}/approve`, 'POST')).status, 200)
        assert.equal((await send(`${base}/${payment.paymentId}/approve`, 'POST')).status, 409)
    })

    const link = await prisma.memberLab.findUnique({ where: { memberId_labId: { memberId: member, labId } } })
    assert.equal(link.doorPayment, 'fee')
    const income = await prisma.transaction.findUnique({ where: { transactionId: link.doorTransactionId } })
    assert.equal(income.category, 'fees')
    assert.equal(Number(income.amount), 20)
    assert.equal(income.source, `${tag} P${counter - 1} — ${tag} lab ${made.labs.length - 1} — #X1 — ${tag} Venmo`)

    await as(officer, 'officer', 'labs', async (base) => {
        const row = (await json(`${base}/${labId}/roster`)).find((entry) => entry.memberId === member)
        assert.equal(row.doorPayment, 'fee')
        assert.equal(row.owesDues, false)
        // only the treasurer or an admin takes it back
        assert.equal((await send(`${base}/${labId}/roster`, 'POST', { action: 'undo-dues', memberId: member })).status, 403)
    })
    await as(treasurer, 'treasurer', 'labs', async (base) => {
        assert.equal((await send(`${base}/${labId}/roster`, 'POST', { action: 'undo-dues', memberId: member })).status, 200)
        const row = (await json(`${base}/${labId}/roster`)).find((entry) => entry.memberId === member)
        assert.equal(row.doorPayment, null)
        assert.equal(row.owesDues, true)
    })
    assert.equal(await prisma.transaction.count({ where: { transactionId: income.transactionId } }), 0)
    assert.equal((await prisma.memberPayment.findUnique({ where: { paymentId: payment.paymentId } })).status, 'reversed')

    // and they can send another
    await as(member, 'member', 'payments', async (base) => {
        assert.equal((await send(base, 'POST', { kind: 'fee', labId, methodId: method.methodId, reference: 'X3' })).status, 201)
    })
})

test('a manual $ takes the platform and transaction id into the ledger', { skip }, async () => {
    const officer = await person('officer')
    const member = await person('member')
    const labId = await lab([member])
    await as(officer, 'officer', 'labs', async (base) => {
        const done = await send(`${base}/${labId}/roster`, 'POST', { action: 'dues', memberId: member, dues: 'fee', method: 'Zelle', reference: 'Z9' })
        assert.equal(done.status, 200)
    })
    const link = await prisma.memberLab.findUnique({ where: { memberId_labId: { memberId: member, labId } } })
    const income = await prisma.transaction.findUnique({ where: { transactionId: link.doorTransactionId } })
    assert.match(income.source, /— #Z9 — Zelle$/)
})

test('VIP dues sent in make them VIP; the dues card’s undo puts it back to pending', { skip }, async () => {
    const method = await aMethod()
    const treasurer = await person('treasurer')
    const member = await person('member')
    const labId = await lab([member])

    let payment
    await as(member, 'member', 'payments', async (base) => {
        payment = await (await send(base, 'POST', { kind: 'dues', labId, methodId: method.methodId, reference: 'D1' })).json()
        assert.equal(payment.amount, 25)
    })

    // the dues card's "pending" filter has it
    await as(treasurer, 'treasurer', 'dues', async (base) => {
        const sheet = await json(`${base}?schoolYear=${encodeURIComponent(YEAR)}`)
        assert.equal(sheet.members.find((row) => row.userId === member).pending.paymentId, payment.paymentId)
    })

    await as(treasurer, 'treasurer', 'payments', async (base) => {
        assert.equal((await send(`${base}/${payment.paymentId}/approve`, 'POST')).status, 200)
    })
    // the year's dues, and the lab's fee with them, are settled
    const duesRow = await prisma.duesPayment.findUnique({ where: { memberId_schoolYear: { memberId: member, schoolYear: YEAR } } })
    assert.ok(duesRow)
    await as(member, 'member', 'payments', async (base) => {
        const options = await json(`${base}/options?labId=${labId}`)
        assert.equal(options.duesPaid, true)
        assert.deepEqual(options.choices, [])
        assert.equal(options.payments[0].status, 'approved')
    })

    await as(treasurer, 'treasurer', 'dues', async (base) => {
        assert.equal((await send(`${base}/${duesRow.duesId}`, 'DELETE')).status, 200)
    })
    assert.equal((await prisma.memberPayment.findUnique({ where: { paymentId: payment.paymentId } })).status, 'pending')
    assert.equal(await prisma.duesPayment.count({ where: { memberId: member, schoolYear: YEAR } }), 0)
})

test('sent back with a reason, then sent again — the spot held for 48 hours', { skip }, async () => {
    const method = await aMethod()
    const treasurer = await person('treasurer')
    const member = await person('member')
    const labId = await lab([member])
    let payment
    await as(member, 'member', 'payments', async (base) => {
        payment = await (await send(base, 'POST', { kind: 'fee', labId, methodId: method.methodId, reference: 'R1' })).json()
    })
    await as(treasurer, 'treasurer', 'payments', async (base) => {
        assert.equal((await send(`${base}/${payment.paymentId}/send-back`, 'POST', {})).status, 400)
        const rejected = await (await send(`${base}/${payment.paymentId}/send-back`, 'POST', { reason: 'No Venmo payment with that id' })).json()
        assert.equal(rejected.status, 'rejected')
    })
    await as(member, 'member', 'payments', async (base) => {
        const options = await json(`${base}/options?labId=${labId}`)
        assert.equal(options.payments[0].rejectionReason, 'No Venmo payment with that id')
        assert.equal((await send(base, 'POST', { kind: 'fee', labId, methodId: method.methodId, reference: 'R2' })).status, 201)
    })
})

test('"email unpaid" reminds only who owes and hasn’t sent anything in', { skip }, async () => {
    const method = await aMethod()
    const officer = await person('officer')
    const owes = await person('member')
    const sent = await person('member')
    const staff = await person('officer')
    const labId = await lab([owes, sent, staff])
    await as(sent, 'member', 'payments', async (base) => {
        await send(base, 'POST', { kind: 'fee', labId, methodId: method.methodId, reference: 'E1' })
    })
    await as(officer, 'officer', 'labs', async (base) => {
        const reply = await (await send(`${base}/${labId}/remind-unpaid`, 'POST')).json()
        assert.equal(reply.sent, 1)
    })
})

test('a pending payment can be fixed by whoever sent it, until it’s looked at', { skip }, async () => {
    const method = await aMethod()
    const treasurer = await person('treasurer')
    const member = await person('member')
    const other = await person('member')
    const labId = await lab([member])
    let payment
    await as(member, 'member', 'payments', async (base) => {
        payment = await (await send(base, 'POST', { kind: 'fee', labId, methodId: method.methodId, reference: 'TYPO', screenshot: QR })).json()
        // the transaction id fixed, and it was the dues after all — the screenshot stays
        const fixed = await send(`${base}/${payment.paymentId}`, 'PUT', { kind: 'dues', methodId: method.methodId, reference: 'RIGHT' })
        assert.equal(fixed.status, 200)
        const body = await fixed.json()
        assert.equal(body.reference, 'RIGHT')
        assert.equal(body.kind, 'dues')
        assert.equal(body.amount, 25)
        // its address, not the picture — and handing the address back keeps it
        assert.match(body.screenshotUrl, new RegExp(`^/api/img/payment/${payment.paymentId}/[0-9a-f]{12}$`))
        assert.equal('screenshot' in body, false)
        const again = await (await send(`${base}/${payment.paymentId}`, 'PUT', { kind: 'dues', methodId: method.methodId, reference: 'RIGHT', screenshot: body.screenshotUrl })).json()
        assert.equal(again.screenshotUrl, body.screenshotUrl)
        assert.equal((await prisma.memberPayment.findUnique({ where: { paymentId: payment.paymentId }, select: { screenshot: true } })).screenshot, QR)
        assert.equal((await send(`${base}/${payment.paymentId}`, 'PUT', { kind: 'dues', methodId: method.methodId, reference: 'R', screenshot: null })).status, 200)
        const cleared = await prisma.memberPayment.findUnique({ where: { paymentId: payment.paymentId }, select: { screenshot: true, screenshotKey: true } })
        assert.equal(cleared.screenshot, null)
        assert.equal(cleared.screenshotKey, null)
    })
    // not someone else's
    await as(other, 'member', 'payments', async (base) => {
        assert.equal((await send(`${base}/${payment.paymentId}`, 'PUT', { kind: 'dues', methodId: method.methodId, reference: 'X' })).status, 404)
    })
    // and not once it's been looked at
    await as(treasurer, 'treasurer', 'payments', async (base) => {
        await send(`${base}/${payment.paymentId}/send-back`, 'POST', { reason: 'no' })
    })
    await as(member, 'member', 'payments', async (base) => {
        assert.equal((await send(`${base}/${payment.paymentId}`, 'PUT', { kind: 'dues', methodId: method.methodId, reference: 'X' })).status, 409)
    })
})

test('a way to pay can be edited — a QR code left out stays', { skip }, async () => {
    const method = await aMethod()
    const treasurer = await person('treasurer')
    const officer = await person('officer')
    await as(officer, 'officer', 'methods', async (base) => {
        assert.equal((await send(`${base}/${method.methodId}`, 'PUT', { title: 'x' })).status, 403)
    })
    await as(treasurer, 'treasurer', 'methods', async (base) => {
        const edited = await (await send(`${base}/${method.methodId}`, 'PUT', { title: `${tag} Venmo 2`, description: '@new' })).json()
        assert.equal(edited.title, `${tag} Venmo 2`)
        assert.equal(edited.description, '@new')
        // the QR stays — sent as its address, never the picture itself
        assert.equal(edited.imageUrl, method.imageUrl)
        assert.match(edited.imageUrl, /^\/api\/img\/method\/\d+\/[0-9a-f]{12}$/)
        assert.equal('image' in edited, false)
        const kept = await (await send(`${base}/${method.methodId}`, 'PUT', { title: `${tag} Venmo 2`, image: edited.imageUrl })).json()
        assert.equal(kept.imageUrl, method.imageUrl)
        const cleared = await (await send(`${base}/${method.methodId}`, 'PUT', { title: `${tag} Venmo 2`, image: null })).json()
        assert.equal(cleared.imageUrl, null)
    })
})

test('a picture is served on its own: cached for good when it is shared, never when it is someone’s paperwork', { skip }, async () => {
    const method = await aMethod()
    const member = await person('member')
    const other = await person('member')
    const officer = await person('officer')
    const labId = await lab([member])
    const bytes = Buffer.from(QR.split(',')[1], 'base64')
    let payment
    await as(member, 'member', 'payments', async (base) => {
        payment = await (await send(base, 'POST', { kind: 'fee', labId, methodId: method.methodId, reference: 'IMG', screenshot: QR })).json()
    })
    const path = (address) => address.replace(/^\/api\/img/, '')
    await as(member, 'member', 'img', async (base) => {
        // the QR code: anyone signed in, kept a year
        const qr = await fetch(`${base}${path(method.imageUrl)}`)
        assert.equal(qr.status, 200)
        assert.equal(qr.headers.get('content-type'), 'image/png')
        assert.match(qr.headers.get('cache-control'), /immutable/)
        assert.deepEqual(Buffer.from(await qr.arrayBuffer()), bytes)
        // their own screenshot, never kept
        const shot = await fetch(`${base}${path(payment.screenshotUrl)}`)
        assert.equal(shot.status, 200)
        assert.match(shot.headers.get('cache-control'), /no-store/)
        // a stale fingerprint is nothing
        assert.equal((await fetch(`${base}${path(method.imageUrl).replace(/[0-9a-f]{12}$/, '000000000000')}`)).status, 404)
    })
    // someone else's screenshot isn't theirs to see; the door's it is
    await as(other, 'member', 'img', async (base) => {
        assert.equal((await fetch(`${base}${path(payment.screenshotUrl)}`)).status, 404)
    })
    await as(officer, 'officer', 'img', async (base) => {
        assert.equal((await fetch(`${base}${path(payment.screenshotUrl)}`)).status, 200)
    })
    // sent again from the old one, the address stands for its picture
    await as(member, 'member', 'payments', async (base) => {
        await prisma.memberPayment.update({ where: { paymentId: payment.paymentId }, data: { status: 'rejected', reviewedAt: new Date() } })
        const resent = await (await send(base, 'POST', { kind: 'fee', labId, methodId: method.methodId, reference: 'IMG2', screenshot: payment.screenshotUrl })).json()
        const row = await prisma.memberPayment.findUnique({ where: { paymentId: resent.paymentId }, select: { screenshot: true } })
        assert.equal(row.screenshot, QR)
    })
    // and a list of labs carries the cover's address, never the cover
    await prisma.lab.update({ where: { labId }, data: { image: QR, published: true } })
    await as(member, 'member', 'labs', async (base) => {
        const rows = await json(base)
        const mine = rows.find((row) => row.labId === labId)
        assert.match(mine.imageUrl, new RegExp(`^/api/img/lab/${labId}/[0-9a-f]{12}$`))
        assert.equal('image' in mine, false)
        const summary = (await json(`${base}?fields=summary`)).find((row) => row.labId === labId)
        assert.equal('description' in summary, false)
        assert.equal('imageUrl' in summary, false)
    })
})

test('leaving after paying just leaves: nothing is refunded', { skip }, async () => {
    const method = await aMethod()
    const officer = await person('officer')
    const member = await person('member')
    const labId = await lab([member])
    let sent
    await as(member, 'member', 'payments', async (base) => {
        sent = await (await send(base, 'POST', { kind: 'fee', labId, methodId: method.methodId, reference: 'L1' })).json()
    })
    await as(officer, 'officer', 'payments', async (base) => {
        await send(`${base}/${sent.paymentId}/approve`, 'POST')
    })
    await as(member, 'member', 'labs', async (base) => {
        assert.equal((await send(`${base}/${labId}/rsvp`, 'DELETE')).status, 200)
    })
    const payment = await prisma.memberPayment.findUnique({ where: { paymentId: sent.paymentId } })
    assert.equal(payment.status, 'approved')
    assert.equal(await prisma.transaction.count({ where: { transactionId: payment.transactionId } }), 1)
})

test('"reject" moves them to the waitlist; "send back" holds the spot for 48 hours, then so does the waitlist needing it', { skip }, async () => {
    const method = await aMethod()
    const officer = await person('officer')
    const rejected = await person('member')
    const sentBack = await person('member')
    const labId = await lab([rejected, sentBack])
    const pay = async (who, ref) => {
        let payment
        await as(who, 'member', 'payments', async (base) => {
            payment = await (await send(base, 'POST', { kind: 'fee', labId, methodId: method.methodId, reference: ref })).json()
        })
        return payment
    }
    const status = async (memberId) => (await prisma.memberLab.findUnique({ where: { memberId_labId: { memberId, labId } } })).attendanceStatus
    const one = await pay(rejected, 'J1')
    const two = await pay(sentBack, 'J2')

    await as(officer, 'officer', 'payments', async (base) => {
        const reply = await (await send(`${base}/${one.paymentId}/reject`, 'POST', { reason: 'Not ours' })).json()
        assert.equal(reply.status, 'declined')
        assert.equal(await status(rejected), 'waitlisted')

        await send(`${base}/${two.paymentId}/send-back`, 'POST', { reason: 'Wrong id' })
        assert.equal(await status(sentBack), 'rsvped')
    })
    // the page has the new due date: 48 hours from being sent back
    await as(sentBack, 'member', 'labs', async (base) => {
        const { pay } = await json(`${base}/${labId}`)
        assert.equal(pay.sent, false)
        const reviewed = (await prisma.memberPayment.findUnique({ where: { paymentId: two.paymentId } })).reviewedAt
        assert.equal(new Date(pay.fixBy).getTime(), reviewed.getTime() + 48 * 3_600_000)
    })

    const { enforcePaymentRules } = await import('../src/payments.js')
    // inside the 48 hours: still theirs
    await enforcePaymentRules(new Date(Date.now() + 47 * 3_600_000))
    assert.equal(await status(sentBack), 'rsvped')
    // past it, unfixed, with room: still theirs, and it can still be fixed
    await enforcePaymentRules(new Date(Date.now() + 49 * 3_600_000))
    assert.equal(await status(sentBack), 'rsvped')
    assert.equal((await prisma.memberPayment.findUnique({ where: { paymentId: two.paymentId } })).status, 'rejected')
    // full, with someone waiting: moved, and the payment declined
    await fill(labId, await person('member'))
    await enforcePaymentRules(new Date(Date.now() + 49 * 3_600_000))
    assert.equal(await status(sentBack), 'waitlisted')
    assert.equal((await prisma.memberPayment.findUnique({ where: { paymentId: two.paymentId } })).status, 'declined')
})

test('"no due date": rejecting or sending back leaves the spot alone, and nobody owing is moved', { skip }, async () => {
    const method = await aMethod()
    const officer = await person('officer')
    const rejected = await person('member')
    const sentBack = await person('member')
    const unpaid = await person('member')
    const labId = await lab([rejected, sentBack, unpaid])
    await as(officer, 'officer', 'labs', async (base) => {
        assert.equal((await send(`${base}/${labId}`, 'PUT', { noPaymentDue: 'yes' })).status, 400)
        const saved = await (await send(`${base}/${labId}`, 'PUT', { noPaymentDue: true })).json()
        assert.equal(saved.noPaymentDue, true)
    })
    const pay = async (who, ref) => {
        let payment
        await as(who, 'member', 'payments', async (base) => {
            payment = await (await send(base, 'POST', { kind: 'fee', labId, methodId: method.methodId, reference: ref })).json()
        })
        return payment
    }
    const status = async (memberId) => (await prisma.memberLab.findUnique({ where: { memberId_labId: { memberId, labId } } })).attendanceStatus
    const one = await pay(rejected, 'N1')
    const two = await pay(sentBack, 'N2')

    await as(officer, 'officer', 'payments', async (base) => {
        const reply = await (await send(`${base}/${one.paymentId}/reject`, 'POST', { reason: 'Not ours' })).json()
        assert.equal(reply.status, 'declined')
        assert.equal(reply.noDue, true)
        assert.equal(await status(rejected), 'rsvped')
        await send(`${base}/${two.paymentId}/send-back`, 'POST', { reason: 'Wrong id' })
        assert.equal(await status(sentBack), 'rsvped')
    })
    // no due date on the page, and no 48 hours on the one sent back
    await as(sentBack, 'member', 'labs', async (base) => {
        const page = await json(`${base}/${labId}`)
        assert.equal(page.paymentDueAt, null)
        assert.equal(page.pay.dueAt, null)
        assert.equal(page.pay.fixBy, null)
    })

    // full, someone waiting, long past the 48 hours and the usual due date:
    // nobody's moved
    await fill(labId, await person('member'))
    const { enforcePaymentRules } = await import('../src/payments.js')
    const later = new Date(new Date(DAY).getTime() - 3_600_000)
    assert.equal(await enforcePaymentRules(later, { only: ['lab', labId] }), 0)
    for (const who of [rejected, sentBack, unpaid]) assert.equal(await status(who), 'rsvped')
    assert.equal((await prisma.memberPayment.findUnique({ where: { paymentId: two.paymentId } })).status, 'rejected')

    // back on: the one sent back gets its 48 hours from now
    const before = Date.now()
    await as(officer, 'officer', 'labs', async (base) => {
        const saved = await (await send(`${base}/${labId}`, 'PUT', { noPaymentDue: false })).json()
        assert.equal(saved.noPaymentDue, false)
    })
    const reviewed = (await prisma.memberPayment.findUnique({ where: { paymentId: two.paymentId } })).reviewedAt
    assert.ok(reviewed.getTime() >= before)
})

test('"no due date" can only go back off to a due date that’s still ahead', { skip }, async () => {
    const officer = await person('officer')
    // three days out: the week before has passed
    const soon = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10)
    const labId = await lab([], soon)
    await prisma.lab.update({ where: { labId }, data: { noPaymentDue: true } })
    await as(officer, 'officer', 'labs', async (base) => {
        const refused = await send(`${base}/${labId}`, 'PUT', { noPaymentDue: false })
        assert.equal(refused.status, 400)
        assert.match((await refused.json()).message, /already passed/)
        const due = new Date(Date.now() + 86_400_000).toISOString()
        const saved = await (await send(`${base}/${labId}`, 'PUT', { noPaymentDue: false, paymentDueOverride: due })).json()
        assert.equal(saved.noPaymentDue, false)
        assert.equal(saved.paymentDueOverride, due)
    })
})

test('past the due date, a full lab with someone waiting moves whoever owes and sent nothing; a payment waiting keeps the spot', { skip }, async () => {
    const method = await aMethod()
    const officer = await person('officer')
    const unpaid = await person('member')
    const waiting = await person('member')
    const atDoor = await person('member')
    const date = '2034-03-10'
    const labId = await lab([unpaid, waiting, atDoor], date)
    await fill(labId, await person('member'))
    await as(waiting, 'member', 'payments', async (base) => {
        await send(base, 'POST', { kind: 'fee', labId, methodId: method.methodId, reference: 'W1' })
    })
    await as(officer, 'officer', 'labs', async (base) => {
        await send(`${base}/${labId}/roster`, 'POST', { action: 'dues', memberId: atDoor, dues: 'fee' })
    })
    const { enforcePaymentRules } = await import('../src/payments.js')
    const { paymentDueAt } = await import('../src/payable.js')
    const due = paymentDueAt({ date: new Date(date) })
    const status = async (memberId) => (await prisma.memberLab.findUnique({ where: { memberId_labId: { memberId, labId } } })).attendanceStatus

    await enforcePaymentRules(new Date(due.getTime() - 60_000))
    assert.equal(await status(unpaid), 'rsvped')
    await enforcePaymentRules(new Date(due.getTime() + 60_000))
    assert.equal(await status(unpaid), 'waitlisted')
    assert.equal(await status(waiting), 'rsvped')
    assert.equal(await status(atDoor), 'rsvped')
    assert.ok((await prisma.lab.findUnique({ where: { labId } })).paymentsDueSweptAt)
})

test('overdue, they keep their spot until the seats fill up and someone’s waiting', { skip }, async () => {
    const { enforcePaymentRules } = await import('../src/payments.js')
    const { paymentDueAt } = await import('../src/payable.js')
    const date = '2034-04-10'
    const overdue = await person('member')
    const labId = await lab([overdue], date)
    const row = async (memberId) => prisma.memberLab.findUnique({ where: { memberId_labId: { memberId, labId } } })
    const after = new Date(paymentDueAt({ date: new Date(date) }).getTime() + 60_000)

    // no limit: nothing moves them, even with someone on the waitlist
    await prisma.memberLab.create({ data: { memberId: await person('member'), labId, attendanceStatus: 'waitlisted', waitlistedAt: new Date() } })
    await enforcePaymentRules(after)
    let link = await row(overdue)
    assert.equal(link.attendanceStatus, 'rsvped')
    // and they're overdue, not owing late: no 48 hours of their own
    assert.equal(link.payBy, null)
    assert.ok(link.paymentMissedAt)
    await enforcePaymentRules(new Date(after.getTime() + 3_600_000))
    assert.equal((await row(overdue)).payBy, null)

    // a limit with room: still theirs
    await prisma.memberLab.deleteMany({ where: { labId, attendanceStatus: 'waitlisted' } })
    await prisma.lab.update({ where: { labId }, data: { capacity: 2 } })
    await enforcePaymentRules(after)
    assert.equal((await row(overdue)).attendanceStatus, 'rsvped')

    // full, but nobody waiting: still theirs
    const late = await person('member')
    await prisma.memberLab.create({ data: { memberId: late, labId } })
    await prisma.lab.update({ where: { labId }, data: { capacity: 2 } })
    await prisma.memberLab.update({ where: { memberId_labId: { memberId: late, labId } }, data: { doorPayment: 'waive' } })
    await enforcePaymentRules(after)
    assert.equal((await row(overdue)).attendanceStatus, 'rsvped')

    // someone's on the waitlist: the spot goes to them
    const waiter = await person('member')
    await prisma.memberLab.create({ data: { memberId: waiter, labId, attendanceStatus: 'waitlisted', waitlistedAt: new Date() } })
    await enforcePaymentRules(after)
    assert.equal((await row(overdue)).attendanceStatus, 'waitlisted')
    assert.equal((await row(waiter)).attendanceStatus, 'offered')
    assert.ok((await row(overdue)).paymentMissedAt)
})

test('joining the waitlist of a full lab takes the spot of someone overdue, without waiting for the hourly sweep', { skip }, async () => {
    const overdue = await person('member')
    const waiter = await person('member')
    // three days off: its due date (a week before) has passed
    const soon = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10)
    const labId = await lab([overdue], soon)
    await prisma.lab.update({ where: { labId }, data: { capacity: 1 } })
    const status = async (memberId) => (await prisma.memberLab.findUnique({ where: { memberId_labId: { memberId, labId } } })).attendanceStatus

    await as(waiter, 'member', 'labs', async (base) => {
        assert.equal((await send(`${base}/${labId}/rsvp`, 'POST')).status, 202)
    })
    // (the sweep runs after the reply, so give it a moment)
    for (let i = 0; i < 40 && await status(overdue) === 'rsvped'; i++) {
        await new Promise((resolve) => setTimeout(resolve, 50))
    }
    assert.equal(await status(overdue), 'waitlisted')
    assert.equal(await status(waiter), 'offered')
})

test('only as many overdue as the waitlist needs are moved, and they don’t count as waiting', { skip }, async () => {
    const { enforcePaymentRules } = await import('../src/payments.js')
    const { paymentDueAt } = await import('../src/payable.js')
    const date = '2034-05-10'
    const one = await person('member')
    const two = await person('member')
    const three = await person('member')
    const labId = await lab([one, two, three], date)
    const waiter = await person('member')
    await fill(labId, waiter)
    const after = new Date(paymentDueAt({ date: new Date(date) }).getTime() + 60_000)
    const statuses = async () => (await prisma.memberLab.findMany({ where: { labId, memberId: { in: [one, two, three] } } }))
        .map((row) => row.attendanceStatus).sort()

    await enforcePaymentRules(after)
    assert.deepEqual(await statuses(), ['rsvped', 'rsvped', 'waitlisted'])
    assert.equal((await prisma.memberLab.findUnique({ where: { memberId_labId: { memberId: waiter, labId } } })).attendanceStatus, 'offered')
    // the one moved isn't waiting for the others' spots, so they stay
    await enforcePaymentRules(new Date(after.getTime() + 3_600_000))
    assert.deepEqual(await statuses(), ['rsvped', 'rsvped', 'waitlisted'])
})

test('an overdue spot goes the same way on a members-only event', { skip }, async () => {
    const { enforcePaymentRules } = await import('../src/payments.js')
    const { paymentDueAt } = await import('../src/payable.js')
    const date = '2034-06-10'
    const overdue = await person('member')
    const row = await prisma.event.create({
        data: { title: `${tag} event ${made.events.length}`, type: 'social', track: 'members', date: new Date(date), startTime: '18:00', nonmemberPrice: 5, capacity: 1 }
    })
    made.events.push(row.eventId)
    const eventId = row.eventId
    await prisma.memberEvent.create({ data: { memberId: overdue, eventId } })
    const status = async (memberId) => (await prisma.memberEvent.findUnique({ where: { memberId_eventId: { memberId, eventId } } })).attendanceStatus
    const after = new Date(paymentDueAt(row).getTime() + 60_000)

    await enforcePaymentRules(after)
    assert.equal(await status(overdue), 'rsvped')
    const waiter = await person('member')
    await prisma.memberEvent.create({ data: { memberId: waiter, eventId, attendanceStatus: 'waitlisted', waitlistedAt: new Date() } })
    await enforcePaymentRules(after)
    assert.equal(await status(overdue), 'waitlisted')
    assert.equal(await status(waiter), 'offered')
})

test('paying confirms the spot; there’s no confirming without it, and it says so once done', { skip }, async () => {
    const method = await aMethod()
    const officer = await person('officer')
    const member = await person('member')
    const labId = await lab([member])
    await as(member, 'member', 'labs', async (base) => {
        const lab = await json(`${base}/${labId}`)
        assert.equal(lab.pay.sent, false)
        assert.equal(lab.pay.dueBy, 'week')
        assert.ok(lab.paymentDueAt)
        const refused = await send(`${base}/${labId}/confirm`, 'POST')
        assert.equal(refused.status, 409)
        assert.equal((await refused.json()).code, 'PAY_FIRST')
    })
    let sent
    await as(member, 'member', 'payments', async (base) => {
        sent = await (await send(base, 'POST', { kind: 'fee', labId, methodId: method.methodId, reference: 'C1' })).json()
    })
    // sent, not yet approved: held, but only the approval confirms it
    await as(member, 'member', 'labs', async (base) => {
        assert.equal((await json(`${base}/${labId}`)).pay.sent, true)
        const held = await send(`${base}/${labId}/confirm`, 'POST')
        assert.equal(held.status, 409)
        assert.equal((await held.json()).code, 'PAYMENT_PENDING')
    })
    assert.equal((await prisma.memberLab.findUnique({ where: { memberId_labId: { memberId: member, labId } } })).confirmedAt, null)
    await as(officer, 'officer', 'payments', async (base) => {
        await send(`${base}/${sent.paymentId}/approve`, 'POST')
    })
    const link = await prisma.memberLab.findUnique({ where: { memberId_labId: { memberId: member, labId } } })
    assert.ok(link.confirmedAt)
    await as(member, 'member', 'labs', async (base) => {
        const again = await (await send(`${base}/${labId}/confirm`, 'POST')).json()
        assert.equal(again.status, 'already')
        assert.equal(again.message, 'You’re already confirmed')
    })
})

test('a payment is due the day a week before, at 11:59 PM on the club’s clock', { skip: false }, async () => {
    const { paymentDue, paymentDueAt } = await import('../src/payable.js')
    // a Friday lab (October 30, 2026) is due the Friday before, 23:59 EDT
    assert.equal(paymentDueAt({ date: new Date('2026-10-30') }).toISOString(), '2026-10-24T03:59:00.000Z')
    assert.equal(paymentDueAt({ date: null }), null)
    // a confirmation deadline sooner than that is the due date instead; a
    // later one isn't
    const row = { date: new Date('2026-10-30') }
    assert.deepEqual(paymentDue(row, { confirmBy: new Date('2026-10-20T21:00:00Z') }), { at: new Date('2026-10-20T21:00:00Z'), by: 'confirm' })
    assert.equal(paymentDue(row, { confirmBy: new Date('2026-10-27T21:00:00Z') }).by, 'week')
    // owing late, their own 48 hours win
    assert.equal(paymentDue(row, { payBy: new Date('2026-10-28T12:00:00Z') }).by, 'late')
})

test('a due date set by hand takes the week before’s place', { skip: false }, async () => {
    const { paymentDue, dueWhen, dueOverrideError } = await import('../src/payable.js')
    const set = new Date('2026-10-27T21:00:00Z')
    const row = { date: new Date('2026-10-30'), startTime: '17:00', paymentDueOverride: set }
    assert.deepEqual(paymentDue(row), { at: set, by: 'set' })
    assert.match(dueWhen(row), /^by Tuesday, October 27 at 5:00 PM$/)
    // a sooner confirmation deadline still wins; a later one doesn't
    assert.equal(paymentDue(row, { confirmBy: new Date('2026-10-26T21:00:00Z') }).by, 'confirm')
    assert.equal(paymentDue(row, { confirmBy: new Date('2026-10-28T21:00:00Z') }).by, 'set')
    // it has to come before it starts (5:00 PM EDT is 21:00Z)
    const now = new Date('2026-10-01T00:00:00Z')
    assert.equal(dueOverrideError(row, undefined, now), null)
    assert.match(dueOverrideError({ ...row, paymentDueOverride: new Date('2026-10-30T21:00:00Z') }, undefined, now), /before it starts/)
    // and one being changed can't already have passed; one left as it was can
    assert.match(dueOverrideError(row, undefined, new Date('2026-10-28T00:00:00Z')), /already passed/)
    assert.equal(dueOverrideError(row, set, new Date('2026-10-28T00:00:00Z')), null)
})

test('an officer sets a lab’s due date; members see it and the sweep keeps to it', { skip }, async () => {
    const officer = await person('officer')
    const member = await person('member')
    const labId = await lab([member])
    const due = '2033-02-05T22:00:00.000Z'
    await as(officer, 'officer', 'labs', async (base) => {
        // after it starts, or already passed: refused
        assert.equal((await send(`${base}/${labId}`, 'PUT', { paymentDueOverride: '2033-02-10T12:00:00.000Z' })).status, 400)
        assert.equal((await send(`${base}/${labId}`, 'PUT', { paymentDueOverride: '2020-01-01T00:00:00.000Z' })).status, 400)
        assert.equal((await send(`${base}/${labId}`, 'PUT', { paymentDueOverride: 'soon' })).status, 400)
        const saved = await (await send(`${base}/${labId}`, 'PUT', { paymentDueOverride: due })).json()
        assert.equal(saved.paymentDueOverride, due)
    })
    await as(member, 'member', 'labs', async (base) => {
        const seen = await json(`${base}/${labId}`)
        assert.equal(seen.paymentDueAt, due)
        assert.equal(seen.pay.dueAt, due)
        assert.equal(seen.pay.dueBy, 'set')
    })

    const { enforcePaymentRules } = await import('../src/payments.js')
    const status = async () => (await prisma.memberLab.findUnique({ where: { memberId_labId: { memberId: member, labId } } })).attendanceStatus
    await fill(labId, await person('member'))
    // the usual week before (Feb 3) passes and nothing happens; the date set does
    await enforcePaymentRules(new Date('2033-02-04T12:00:00Z'))
    assert.equal(await status(), 'rsvped')
    await enforcePaymentRules(new Date(new Date(due).getTime() + 60_000))
    assert.equal(await status(), 'waitlisted')
    assert.ok((await prisma.lab.findUnique({ where: { labId } })).paymentsDueSweptAt)

    // moved to one still to come, it's enforced again; blank goes back to
    // the week before
    await as(officer, 'officer', 'labs', async (base) => {
        await send(`${base}/${labId}`, 'PUT', { paymentDueOverride: '2033-02-08T22:00:00.000Z' })
        assert.equal((await prisma.lab.findUnique({ where: { labId } })).paymentsDueSweptAt, null)
        assert.equal((await (await send(`${base}/${labId}`, 'PUT', { paymentDueOverride: '' })).json()).paymentDueOverride, null)
    })
})

test('a members-only event takes a due date of its own; anything else drops it', { skip }, async () => {
    const officer = await person('officer')
    const due = '2033-02-06T22:00:00.000Z'
    await as(officer, 'officer', 'events', async (base) => {
        const body = { title: `${tag} due event`, type: 'social', track: 'members', date: DAY, startTime: '18:00', nonmemberPrice: 5 }
        assert.equal((await send(base, 'POST', { ...body, paymentDueOverride: '2033-02-11T00:00:00.000Z' })).status, 400)
        const created = await (await send(base, 'POST', { ...body, paymentDueOverride: due })).json()
        made.events.push(created.eventId)
        assert.equal(created.paymentDueOverride, due)
        assert.equal((await json(`${base}/${created.eventId}`)).paymentDueAt, due)
        // moved earlier than its due date: refused
        assert.equal((await send(`${base}/${created.eventId}`, 'PUT', { date: '2033-02-06', startTime: '09:00' })).status, 400)
        // open to all: nobody pays, so no due date
        const open = await (await send(`${base}/${created.eventId}`, 'PUT', { track: 'open' })).json()
        assert.equal(open.paymentDueOverride, null)
    })
})

test('signing up after the due date gives 48 hours to pay, with a reminder a day', { skip }, async () => {
    const member = await person('member')
    // three days off: its due date (a week before) has passed
    const soon = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10)
    const labId = await lab([], soon)
    await as(member, 'member', 'labs', async (base) => {
        assert.equal((await send(`${base}/${labId}/rsvp`, 'POST')).status, 201)
    })
    const where = { memberId_labId: { memberId: member, labId } }
    // the clock starts as they sign up (after the reply, so give it a moment)
    let link
    for (let i = 0; i < 20 && !link?.payBy; i++) {
        await new Promise((resolve) => setTimeout(resolve, 50))
        link = await prisma.memberLab.findUnique({ where })
    }
    assert.ok(link.payBy)
    assert.ok(Math.abs(link.payBy.getTime() - (Date.now() + 48 * 3_600_000)) < 60_000)
    await as(member, 'member', 'labs', async (base) => {
        assert.equal((await json(`${base}/${labId}`)).pay.dueBy, 'late')
    })

    const { enforcePaymentRules } = await import('../src/payments.js')
    // the week-before sweep leaves them be, and a day on they're reminded
    await enforcePaymentRules(new Date(Date.now() + 25 * 3_600_000))
    link = await prisma.memberLab.findUnique({ where })
    assert.equal(link.attendanceStatus, 'rsvped')
    assert.ok(link.payRemindedAt.getTime() > Date.now() + 24 * 3_600_000)
    // past the 48 hours with nothing sent, with room: theirs still
    await enforcePaymentRules(new Date(Date.now() + 49 * 3_600_000))
    assert.equal((await prisma.memberLab.findUnique({ where })).attendanceStatus, 'rsvped')
    // full, with someone waiting: moved
    await fill(labId, await person('member'))
    await enforcePaymentRules(new Date(Date.now() + 49 * 3_600_000))
    link = await prisma.memberLab.findUnique({ where })
    assert.equal(link.attendanceStatus, 'waitlisted')
    assert.equal(link.payBy, null)
})

test('someone offered a spot who owes is reminded a day after the offer', { skip }, async () => {
    const member = await person('member')
    const labId = await lab([member])
    const where = { memberId_labId: { memberId: member, labId } }
    await prisma.memberLab.update({ where, data: { attendanceStatus: 'offered', offerSentAt: new Date(Date.now() - 25 * 3_600_000) } })
    const { enforcePaymentRules } = await import('../src/payments.js')
    await enforcePaymentRules()
    const reminded = (await prisma.memberLab.findUnique({ where })).payRemindedAt
    assert.ok(reminded)
    // not again the same day
    await enforcePaymentRules(new Date(Date.now() + 3_600_000))
    assert.equal((await prisma.memberLab.findUnique({ where })).payRemindedAt.getTime(), reminded.getTime())
})

test('/vip’s dues are due by the soonest thing they’re signed up for and owe', { skip }, async () => {
    const member = await person('member')
    const first = await lab([member], '2033-02-10')
    const second = await lab([member], '2033-03-01')
    const nextDue = async () => as(member, 'member', 'payments', async (base) => (await json(`${base}/options`)).nextDue)

    const due = await nextDue()
    assert.equal(due.id, first)
    assert.equal(due.by, 'week')
    // the calendar has both, soonest first, with what each would take
    const deadlines = await as(member, 'member', 'payments', async (base) => json(`${base}/deadlines`))
    assert.deepEqual(deadlines.map((d) => [d.id, d.amount]), [[first, 20], [second, 20]])
    // moved off the first, it's the second's
    await prisma.memberLab.update({ where: { memberId_labId: { memberId: member, labId: first } }, data: { attendanceStatus: 'waitlisted' } })
    assert.equal((await nextDue()).id, second)
    // nothing signed up for: no due date at all
    await prisma.memberLab.update({ where: { memberId_labId: { memberId: member, labId: second } }, data: { attendanceStatus: 'waitlisted' } })
    assert.equal(await nextDue(), null)
})

test('an offer is accepted by paying for it, and confirmed once that’s approved', { skip }, async () => {
    const method = await aMethod()
    const officer = await person('officer')
    const member = await person('member')
    const labId = await lab([member])
    const where = { memberId_labId: { memberId: member, labId } }
    await prisma.memberLab.update({ where, data: { attendanceStatus: 'offered', offerSentAt: new Date() } })

    await as(member, 'member', 'labs', async (base) => {
        const lab = await json(`${base}/${labId}`)
        assert.equal(lab.pay.sent, false)
        assert.ok(lab.offerBy)
        // no accepting with a button while it's owed
        const refused = await send(`${base}/${labId}/rsvp`, 'POST')
        assert.equal((await refused.json()).code, 'PAY_FIRST')
    })
    assert.equal((await prisma.memberLab.findUnique({ where })).attendanceStatus, 'offered')

    let sent
    await as(member, 'member', 'payments', async (base) => {
        sent = await (await send(base, 'POST', { kind: 'fee', labId, methodId: method.methodId, reference: 'O1' })).json()
    })
    assert.equal(sent.accepted, true)
    let link = await prisma.memberLab.findUnique({ where })
    assert.equal(link.attendanceStatus, 'rsvped')
    assert.equal(link.confirmedAt, null)

    await as(officer, 'officer', 'payments', async (base) => {
        await send(`${base}/${sent.paymentId}/approve`, 'POST')
    })
    link = await prisma.memberLab.findUnique({ where })
    assert.ok(link.confirmedAt)
})

test('a confirmation deadline sooner than the week before is the payment due date', { skip }, async () => {
    const method = await aMethod()
    const unpaid = await person('member')
    const paying = await person('member')
    const labId = await lab([unpaid, paying])
    await fill(labId, await person('member'))
    // asked to confirm a month ahead of the lab — well before the week-before
    const confirmBy = new Date(new Date(DAY).getTime() - 30 * 86_400_000)
    await prisma.memberLab.updateMany({ where: { labId, attendanceStatus: 'rsvped' }, data: { confirmSentAt: new Date(), confirmBy } })

    await as(unpaid, 'member', 'labs', async (base) => {
        const lab = await json(`${base}/${labId}`)
        assert.equal(lab.pay.dueBy, 'confirm')
        assert.equal(new Date(lab.pay.dueAt).getTime(), confirmBy.getTime())
    })
    await as(paying, 'member', 'payments', async (base) => {
        await send(base, 'POST', { kind: 'fee', labId, methodId: method.methodId, reference: 'D1' })
    })

    const { enforcePaymentRules } = await import('../src/payments.js')
    const status = async (memberId) => (await prisma.memberLab.findUnique({ where: { memberId_labId: { memberId, labId } } })).attendanceStatus
    await enforcePaymentRules(new Date(confirmBy.getTime() - 60_000))
    assert.equal(await status(unpaid), 'rsvped')
    await enforcePaymentRules(new Date(confirmBy.getTime() + 60_000))
    assert.equal(await status(unpaid), 'waitlisted')
    // sending the payment met the deadline
    assert.equal(await status(paying), 'rsvped')
    // and the week-before sweep is still to come
    assert.equal((await prisma.lab.findUnique({ where: { labId } })).paymentsDueSweptAt, null)
})

test('payment history lists what they paid, however it was paid', { skip }, async () => {
    const method = await aMethod()
    const officer = await person('officer')
    const member = await person('member')
    const other = await person('member')
    const paidOnline = await lab([member])
    const paidAtDoor = await lab([member])
    const waitingOn = await lab([member])

    await as(member, 'member', 'payments', async (base) => {
        const sent = await (await send(base, 'POST', { kind: 'fee', labId: paidOnline, methodId: method.methodId, reference: 'H1' })).json()
        await as(officer, 'officer', 'payments', async (staff) => {
            await send(`${staff}/${sent.paymentId}/approve`, 'POST')
        })
        await send(base, 'POST', { kind: 'fee', labId: waitingOn, methodId: method.methodId, reference: 'H2' })
    })
    await as(officer, 'officer', 'labs', async (base) => {
        await send(`${base}/${paidAtDoor}/roster`, 'POST', { action: 'dues', memberId: member, dues: 'fee' })
    })

    await as(member, 'member', 'payments', async (base) => {
        const history = await json(`${base}/history`)
        assert.equal(history.length, 3)
        // the one still waiting first, with no approval date
        assert.equal(history[0].status, 'pending')
        assert.equal(history[0].approvedOn, null)
        assert.equal(history[0].reference, 'H2')
        const online = history.find((row) => row.reference === 'H1')
        assert.equal(online.status, 'paid')
        assert.equal(online.amount, 20)
        assert.equal(online.method, `${tag} Venmo`)
        assert.match(online.approvedOn, /^\d{4}-\d{2}-\d{2}$/)
        // taken at the door: no transaction id to show
        const door = history.find((row) => row.status === 'paid' && row.reference === null)
        assert.equal(door.kind, 'fee')
    })
    // and only theirs
    await as(other, 'member', 'payments', async (base) => {
        assert.deepEqual(await json(`${base}/history`), [])
    })
})

test('socials are optional on /account, and j-board and up see them on a profile card', { skip }, async () => {
    const member = await person('member')
    const officer = await person('officer')
    const jboard = await person('jboard')
    await as(member, 'member', 'members', async (base) => {
        const saved = await (await send(`${base}/me`, 'PUT', { instagram: '  @isabelmakes ', discord: 'isabel.h' })).json()
        assert.equal(saved.instagram, '@isabelmakes')
        assert.equal(saved.discord, 'isabel.h')
        // blank clears one
        const cleared = await (await send(`${base}/me`, 'PUT', { instagram: '', discord: 'isabel.h' })).json()
        assert.equal(cleared.instagram, null)
    })
    await as(officer, 'officer', 'members', async (base) => {
        assert.equal((await send(`${base}/${member}/card`)).status, 403)
    })
    await as(jboard, 'jboard', 'members', async (base) => {
        const card = await json(`${base}/${member}/card`)
        assert.equal(card.discord, 'isabel.h')
        assert.equal(card.instagram, null)
        assert.equal(card.role, 'member')
        assert.match(card.email, /@example\.com$/)
        assert.deepEqual(Object.keys(card.stats).sort(), ['pastEvents', 'pastLabs', 'rsvpEvents', 'rsvpLabs'])
        assert.equal((await send(`${base}/999999999/card`)).status, 404)
    })
})

test('undo takes a receipt back one step — paid to approved, approved to pending', { skip }, async () => {
    const officer = await person('officer')
    const treasurer = await person('treasurer')
    let request
    await as(officer, 'officer', 'reimbursements', async (base) => {
        request = await (await send(base, 'POST', { title: `${tag} jars`, amountRequested: 12, category: 'lab', payoutMethod: 'cash' })).json()
    })
    await as(treasurer, 'treasurer', 'reimbursements', async (base) => {
        const move = (status) => send(`${base}/${request.reimbursementId}/status`, 'PUT', { status })
        const undo = () => send(`${base}/${request.reimbursementId}/undo`, 'PUT')
        // nothing to undo yet
        assert.equal((await undo()).status, 409)
        assert.equal((await move('approved')).status, 200)
        assert.equal((await move('reimbursed')).status, 200)
        assert.equal(await prisma.transaction.count({ where: { reimbursementId: request.reimbursementId } }), 1)

        const back = await (await undo()).json()
        assert.equal(back.status, 'approved')
        assert.equal(await prisma.transaction.count({ where: { reimbursementId: request.reimbursementId } }), 0)

        assert.equal((await (await undo()).json()).status, 'pending')
        assert.equal((await undo()).status, 409)
    })
})

test('goggles: the treasurer sets the price, anyone signed up rents a pair by the day before, and it’s its own income', { skip }, async () => {
    const method = await aMethod()
    const treasurer = await person('treasurer')
    const officer = await person('officer')
    const member = await person('member')
    const vip = await person('vip')
    const before = (await prisma.clubSettings.findUnique({ where: { settingId: 1 } }))?.goggleRentalPrice ?? 0
    try {
        await as(officer, 'officer', 'methods', async (base) => {
            assert.equal((await send(`${base}/goggles`, 'PUT', { price: 5 })).status, 403)
        })
        await as(treasurer, 'treasurer', 'methods', async (base) => {
            assert.equal((await (await send(`${base}/goggles`, 'PUT', { price: 5 })).json()).price, 5)
        })
        // VIPs rent them too: it's apart from paying to come
        await prisma.duesPayment.create({ data: { memberId: vip, schoolYear: YEAR, amount: 25 } })
        const labId = await lab([member, vip])
        // and a lab starting inside the day: rentals closed
        const soon = await lab([member], new Date(Date.now() + 12 * 3_600_000).toISOString().slice(0, 10))

        let rental
        await as(vip, 'member', 'payments', async (base) => {
            const options = await json(`${base}/options?labId=${labId}`)
            assert.equal(options.goggles.price, 5)
            assert.equal(options.goggles.open, true)
            assert.equal(options.duesPaid, true)
            rental = await (await send(base, 'POST', { kind: 'goggles', labId, methodId: method.methodId, reference: 'G1' })).json()
            assert.equal(rental.kind, 'goggles')
            assert.equal(rental.amount, 5)
            // one waiting at a time
            assert.equal((await send(base, 'POST', { kind: 'goggles', labId, methodId: method.methodId, reference: 'G2' })).status, 409)
        })
        await as(member, 'member', 'payments', async (base) => {
            const closed = await send(base, 'POST', { kind: 'goggles', labId: soon, methodId: method.methodId, reference: 'G3' })
            assert.equal(closed.status, 409)
            // the calendar has the rental's deadline, the day before
            const deadlines = await json(`${base}/deadlines`)
            const goggles = deadlines.find((d) => d.by === 'goggles' && d.id === labId)
            assert.ok(goggles)
            assert.equal(goggles.amount, 5)
        })

        // approved: filed under goggle rental; their spot's untouched
        await as(officer, 'officer', 'payments', async (base) => {
            assert.equal((await send(`${base}/${rental.paymentId}/approve`, 'POST')).status, 200)
        })
        const approved = await prisma.memberPayment.findUnique({ where: { paymentId: rental.paymentId }, include: { transaction: true } })
        assert.equal(approved.transaction.category, 'goggle_rental')
        assert.equal(Number(approved.transaction.amount), 5)

        // rejected: only the rental is turned down — nobody moves
        let second
        await as(member, 'member', 'payments', async (base) => {
            second = await (await send(base, 'POST', { kind: 'goggles', labId, methodId: method.methodId, reference: 'G4' })).json()
        })
        await as(officer, 'officer', 'payments', async (base) => {
            const reply = await (await send(`${base}/${second.paymentId}/reject`, 'POST', {})).json()
            assert.equal(reply.status, 'declined')
        })
        const link = await prisma.memberLab.findUnique({ where: { memberId_labId: { memberId: member, labId } } })
        assert.equal(link.attendanceStatus, 'rsvped')
    } finally {
        await prisma.clubSettings.update({ where: { settingId: 1 }, data: { goggleRentalPrice: before } })
    }
})

test('a j-board member who’s paid this year’s dues wears the crown on their card', { skip }, async () => {
    const viewer = await person('jboard')
    const paid = await person('jboard')
    const { schoolYearOf } = await import('../src/dues.js')
    const { clubToday } = await import('../src/clubTime.js')
    await as(viewer, 'jboard', 'members', async (base) => {
        assert.equal((await json(`${base}/${paid}/card`)).duesPaid, false)
        await prisma.duesPayment.create({ data: { memberId: paid, schoolYear: schoolYearOf(clubToday()), amount: 25 } })
        const card = await json(`${base}/${paid}/card`)
        assert.equal(card.duesPaid, true)
        assert.equal(card.role, 'jboard')
    })
})

test('taking back a waived entry doesn’t email them; taking back a paid one does', { skip }, async () => {
    const treasurer = await person('treasurer')
    const waived = await person('member')
    const paid = await person('member')
    const labId = await lab([waived, paid])
    // the emails print to the console with no mail service; catch who they're to
    const to = []
    const print = console.log
    console.log = (...args) => {
        const line = args.join(' ')
        const match = /To: (\S+) .*Subject: (.*)/.exec(line)
        if (match) { to.push(match) } else { print(...args) }
    }
    try {
        await as(treasurer, 'treasurer', 'labs', async (base) => {
            await send(`${base}/${labId}/roster`, 'POST', { action: 'dues', memberId: waived, dues: 'waive' })
            await send(`${base}/${labId}/roster`, 'POST', { action: 'dues', memberId: paid, dues: 'fee' })
            assert.equal((await send(`${base}/${labId}/roster`, 'POST', { action: 'undo-dues', memberId: waived })).status, 200)
            assert.equal((await send(`${base}/${labId}/roster`, 'POST', { action: 'undo-dues', memberId: paid })).status, 200)
        })
        // the paid one's email goes out after the reply
        await new Promise((resolve) => setTimeout(resolve, 300))
        const emailOf = async (userId) => (await prisma.user.findUnique({ where: { userId } })).email
        const waivedEmail = await emailOf(waived)
        const paidEmail = await emailOf(paid)
        assert.equal(to.filter(([, address]) => address === waivedEmail).length, 0)
        assert.ok(to.some(([, address, subject]) => address === paidEmail && subject.startsWith('Please disregard')))
        const link = await prisma.memberLab.findUnique({ where: { memberId_labId: { memberId: waived, labId } } })
        assert.equal(link.doorPayment, null)
    } finally {
        console.log = print
    }
})

test('a check-in page’s version moves when its roster or payments change, and only then', { skip }, async () => {
    // a lab's own part of its version — the part before it moves for every
    // page at once (a write that could be anyone's: other tests make those)
    const { versionOf: whole } = await import('../src/changes.js')
    const versionOf = (kindName, id) => whole(kindName, id).split('.').pop()
    const member = await person('member')
    const labId = await lab()
    const otherLab = await lab()
    const before = versionOf('lab', labId)
    const untouched = versionOf('lab', otherLab)
    await prisma.memberLab.create({ data: { memberId: member, labId } })
    assert.notEqual(versionOf('lab', labId), before)
    // someone else's lab didn't move
    assert.equal(versionOf('lab', otherLab), untouched)
    const after = versionOf('lab', labId)
    await prisma.memberLab.update({ where: { memberId_labId: { memberId: member, labId } }, data: { attendanceStatus: 'attended' } })
    assert.notEqual(versionOf('lab', labId), after)
})

test('"allow j-board access": any j-board member runs the door of an event they’re signed up for, but never on themselves', { skip }, async () => {
    const jwt = (await import('jsonwebtoken')).default
    const method = await aMethod()
    const officer = await person('officer')
    const comms = await person('jboard', ['communication'])
    const formula = await person('jboard', ['formula'])
    const member = await person('member')
    const row = await prisma.event.create({
        data: { title: `${tag} event ${made.events.length}`, type: 'social', track: 'members', date: new Date(DAY), startTime: '18:00', nonmemberPrice: 5 }
    })
    made.events.push(row.eventId)
    const eventId = row.eventId
    for (const memberId of [comms, formula, member]) {
        await prisma.memberEvent.create({ data: { memberId, eventId } })
    }
    const roster = (who, role) => as(who, role, 'events', async (base) => (await fetch(`${base}/${eventId}/roster`)).status)

    // off: signed up means it isn't theirs to run, whatever their team
    assert.equal(await roster(comms, 'jboard'), 403)

    // only officers and up flip it — not j-board
    await as(comms, 'jboard', 'events', async (base) => {
        assert.equal((await send(`${base}/${eventId}/jboard-access`, 'PUT', { allowed: true })).status, 403)
    })
    await as(officer, 'officer', 'events', async (base) => {
        assert.equal((await send(`${base}/${eventId}/jboard-access`, 'PUT', { allowed: 'yes' })).status, 400)
        assert.equal((await send(`${base}/${eventId}/jboard-access`, 'PUT', { allowed: true })).status, 200)
    })

    // on: every j-board member's, whatever their team — not a member's
    assert.equal(await roster(comms, 'jboard'), 200)
    assert.equal(await roster(formula, 'jboard'), 200)
    assert.equal(await roster(member, 'member'), 403)
    await as(formula, 'jboard', 'events', async (base) => {
        assert.equal((await send(`${base}/${eventId}/roster`, 'POST', { action: 'checkin', memberId: formula, dues: 'waive' })).status, 403)
    })

    await as(comms, 'jboard', 'events', async (base) => {
        // someone else: the door asks after their dues, as it would anyone's
        const other = await send(`${base}/${eventId}/roster`, 'POST', { action: 'checkin', memberId: member })
        assert.equal(other.status, 202)
        assert.equal((await other.json()).code, 'DUES_UNPAID')
        // themselves: not by the tick, their own $, the list, or their own QR
        for (const body of [
            { action: 'checkin', memberId: comms, dues: 'waive' },
            { action: 'dues', memberId: comms, dues: 'paid' },
            { action: 'remove', memberId: comms }
        ]) {
            assert.equal((await send(`${base}/${eventId}/roster`, 'POST', body)).status, 403, body.action)
        }
        const qrToken = jwt.sign({ id: comms }, process.env.QR_SECRET)
        assert.equal((await send(`${base}/${eventId}/checkin`, 'POST', { qrToken, dues: 'waive' })).status, 403)
        // the list says they still owe — what puts "pay" under their rsvp
        const listed = (await json(base)).find((event) => event.eventId === eventId)
        assert.equal(listed.jboardAccess, true)
        assert.equal(listed.dues.price, 5)
    })
    assert.equal((await prisma.memberEvent.findUnique({ where: { memberId_eventId: { memberId: comms, eventId } } })).attendanceStatus, 'rsvped')

    // their payment for it is someone else's to look at
    let payment
    await as(comms, 'jboard', 'payments', async (base) => {
        payment = await (await send(base, 'POST', { kind: 'fee', eventId, methodId: method.methodId, reference: '#C1', screenshot: QR })).json()
        assert.equal((await send(`${base}/${payment.paymentId}/approve`, 'POST')).status, 403)
        assert.equal((await send(`${base}/${payment.paymentId}/send-back`, 'POST', { reason: 'x' })).status, 403)
        assert.equal((await send(`${base}/${payment.paymentId}/reject`, 'POST')).status, 403)
    })
    assert.equal((await prisma.memberPayment.findUnique({ where: { paymentId: payment.paymentId } })).status, 'pending')
    await as(officer, 'officer', 'payments', async (base) => {
        assert.equal((await send(`${base}/${payment.paymentId}/approve`, 'POST')).status, 200)
    })

    // paid for: nothing owed on the list any more, so no "pay"
    await as(comms, 'jboard', 'events', async (base) => {
        assert.equal((await json(base)).find((event) => event.eventId === eventId).dues, null)
    })

    // off again: back to the member's page
    await as(officer, 'officer', 'events', async (base) => {
        assert.equal((await send(`${base}/${eventId}/jboard-access`, 'PUT', { allowed: false })).status, 200)
    })
    assert.equal(await roster(comms, 'jboard'), 403)
    assert.equal(await roster(formula, 'jboard'), 403)
})
