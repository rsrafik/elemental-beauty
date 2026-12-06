// Everything the pages know about talking to the backend.
//
// One origin, always: in dev, next.config.mjs rewrites /api/* to the Express
// server on 5003; in production the static export is served by that same
// server. So every call here is same-origin and there's no base URL to
// configure and no CORS to arrange.
//
// The token is a JWT the API hands back at login. It lives in localStorage
// rather than a cookie because the frontend is a static export — there's no
// server render that could read a cookie before the page paints, so the page
// would have to ask the client for the token anyway.

import { forgetStoredImages } from './images'

const TOKEN_KEY = 'eb.token'

// localStorage throws in a few real situations (a private window with site
// data blocked, an iframe with third-party storage off), and it doesn't exist
// at all while the export is being prerendered at build time. Neither is worth
// crashing a page over — a missing token just means nobody is logged in.
export function getToken() {
	try {
		return window.localStorage.getItem(TOKEN_KEY)
	} catch {
		return null
	}
}

export function setToken(token) {
	try {
		if (token) window.localStorage.setItem(TOKEN_KEY, token)
		else window.localStorage.removeItem(TOKEN_KEY)
	} catch {
		// nothing to do — the session lasts as long as the tab instead
	}
	// signed out: the pictures kept for them go too (lib/images.js)
	if (!token) forgetStoredImages()
}

// What a failed call throws. `status` is what callers switch on: 401 means the
// token is no good and the session should end, 409 means the thing they asked
// for conflicts with something that's already there, and everything else is
// worth showing the message for.
export class ApiError extends Error {
	constructor(status, message, body) {
		super(message)
		this.name = 'ApiError'
		this.status = status
		this.body = body
	}
}

// The one place a request is made. Returns the parsed body, throws ApiError on
// anything that isn't 2xx.
//
// A 401 clears the stored token on its way out: whatever the call was, the
// answer is that this token is finished, and leaving it in storage means every
// subsequent page load starts by failing the same way.
export async function api(path, { method = 'GET', body, auth = true } = {}) {
	const headers = {}
	if (body !== undefined) headers['Content-Type'] = 'application/json'

	if (auth) {
		const token = getToken()
		if (token) headers['Authorization'] = `Bearer ${token}`
	}

	let response
	try {
		response = await fetch(`/api${path}`, {
			method,
			headers,
			...(body !== undefined ? { body: JSON.stringify(body) } : {}),
		})
	} catch {
		// the fetch itself never landed — the server is down, or the browser is
		// offline. Not a status code, so it needs its own shape.
		throw new ApiError(0, 'Could not reach the server. Is it running?')
	}

	// 204 and friends have nothing to parse, and an error page from a proxy
	// won't be JSON either — so parsing is best-effort and never the thing that
	// decides whether the call worked.
	let payload = null
	const text = await response.text()
	if (text) {
		try {
			payload = JSON.parse(text)
		} catch {
			payload = { message: text }
		}
	}

	if (!response.ok) {
		if (response.status === 401) setToken(null)
		throw new ApiError(
			response.status,
			payload?.message || `Request failed (${response.status})`,
			payload
		)
	}

	return withPictures(payload)
}

// Pictures come from the API as addresses (`imageUrl`, `pictureUrl`, …,
// each GET /api/img/...), not the base64 they used to be — the lists stay
// small and a browser that's seen a picture keeps it (lib/images.js). Each
// address is also put under the name the pages have always read it by
// (`image`, `profilePicture`, `screenshot`, `receipt`), so a page shows it
// with <StoredImage src={lab.image}> and a form that sends it back unchanged
// tells the server the picture's untouched.
const PICTURE_NAMES = [
	['imageUrl', 'image'],
	['pictureUrl', 'profilePicture'],
	['screenshotUrl', 'screenshot'],
	['receiptUrl', 'receipt'],
]

function withPictures(value) {
	if (Array.isArray(value)) {
		for (const item of value) withPictures(item)
	} else if (value && typeof value === 'object') {
		for (const [from, to] of PICTURE_NAMES) {
			if (from in value && !(to in value)) value[to] = value[from]
		}
		for (const key in value) {
			if (value[key] && typeof value[key] === 'object') withPictures(value[key])
		}
	}
	return value
}

// A file the API hands back (a CSV export), saved through the browser. It can't
// be a plain link: the endpoint wants the Authorization header like everything
// else, and <a href> can't send one. So it's fetched as a blob and handed to a
// throwaway link with `download` on it; the name comes from the server's
// Content-Disposition when it sends one.
export async function download(path, fallbackName = 'download') {
	let response
	try {
		response = await fetch(`/api${path}`, { headers: { Authorization: `Bearer ${getToken()}` } })
	} catch {
		throw new ApiError(0, 'Could not reach the server. Is it running?')
	}
	if (!response.ok) {
		let message = `Download failed (${response.status})`
		try { message = (await response.json()).message || message } catch {}
		if (response.status === 401) setToken(null)
		throw new ApiError(response.status, message)
	}
	const disposition = response.headers.get('Content-Disposition') ?? ''
	const name = /filename="([^"]+)"/.exec(disposition)?.[1] ?? fallbackName
	const url = URL.createObjectURL(await response.blob())
	const link = document.createElement('a')
	link.href = url
	link.download = name
	document.body.appendChild(link)
	link.click()
	link.remove()
	setTimeout(() => URL.revokeObjectURL(url), 1000)
}

// ---- the calls the pages actually make -------------------------------------
//
// Grouped by the page that uses them rather than by HTTP verb, so a page can
// import one object and see everything it's allowed to do.

export const auth = {
	// `auth: false` on both: there's no token yet, and sending a stale one from
	// a previous session would only get it cleared by a 401 on the way past.
	login: (username, password) =>
		api('/auth/login', { method: 'POST', body: { username, password }, auth: false }),

	// Signing up gets an account and nothing else — role 'user', no membership.
	// The instagram and discord handles are the optional fields on the form.
	// There's no username to send: the server takes it from the email, before the @.
	register: ({ firstName, lastName, email, password, instagram, discord }) =>
		api('/auth/register', {
			method: 'POST',
			body: { firstName, lastName, email, password, instagram, discord },
			auth: false,
		}),

	me: () => api('/auth/me'),

	// The two gates between an account and a membership: the emailed link,
	// and the waiver, signed with the name typed under it. Whichever lands
	// second makes them a member (the reply says `promoted`).
	signWaiver: ({ firstName, lastName }) =>
		api('/auth/waiver', { method: 'POST', body: { firstName, lastName } }),
	// No login needed — the token from the link is the proof.
	verifyEmail: (verificationToken) =>
		api('/auth/verify-email', { method: 'POST', body: { verificationToken }, auth: false }),
	resendVerification: () => api('/auth/resend-verification', { method: 'POST' }),

	forgotPassword: (email) =>
		api('/auth/forgot-password', { method: 'POST', body: { email }, auth: false }),

	// /account's "delete my account" — asks for the password again
	deleteAccount: (password) => api('/auth/me', { method: 'DELETE', body: { password } }),
}

export const members = {
	list: () => api('/members'),
	// officer+: just everyone's handle and name — the check-in page's
	// "add by username" suggestions
	names: () => api('/members/names'),
	// officer+: signed up, not a member yet (role 'user')
	accounts: () => api('/members/accounts'),
	me: () => api('/members/me'),
	// j-board and up: one person as /students' row popup shows them
	card: (id) => api(`/members/${id}/card`),
	// the dashboard's "Email All" — sent by the server to everyone who wants
	// club-wide email; the reply is { sent }
	emailAll: (message) => api('/members/email-all', { method: 'POST', body: message }),
	// when it last went out: { sentAt, sent } or null
	emailAllLast: () => api('/members/email-all/last'),
	update: (fields) => api('/members/me', { method: 'PUT', body: fields }),
	add: (student) => api('/members', { method: 'POST', body: student }),
	remove: (id) => api(`/members/${id}`, { method: 'DELETE' }),
	setRole: (id, role) => api(`/members/${id}/role`, { method: 'PUT', body: { role } }),
	// a j-board member's team ('formula'), or null to take them off one
	setTeams: (id, teams) => api(`/members/${id}/teams`, { method: 'PUT', body: { teams } }),
	// action: instagram_repost | instagram_follow | discord_join — the server
	// decides what each is worth (src/points.js)
	awardPoints: (id, action) => api(`/members/${id}/points`, { method: 'POST', body: { action } }),
	// takes back a one-time award (an instagram follow, joining the discord)
	undoPoints: (id, action) => api(`/members/${id}/points/${action}`, { method: 'DELETE' }),
	// a total typed by hand, logged as the difference it makes
	setPoints: (id, points) => api(`/members/${id}/points`, { method: 'PUT', body: { points } }),
	// admin, /analytics' "reset points": everyone back to just their instagram
	// follow and discord join points. `confirm` must be 'CLEAR'
	resetPoints: (confirm) => api('/members/points/reset', { method: 'POST', body: { confirm } }),
	// what's behind /account's five numbers: { points, labs, events, awards, earlier }
	history: () => api('/members/me/history'),
}

// The staff activity log (/students' "activity"): { entries, more }.
// `before` is the last id you have, for the next page; `q` searches it (people,
// titles, reasons, "lab" / "event" — see searchWhere in src/routes/activityRoutes.js).
export const activity = {
	list: ({ before, targetId, q, limit = 50 } = {}) => {
		const query = new URLSearchParams({ limit: String(limit) })
		if (before) query.set('before', String(before))
		if (targetId) query.set('targetId', String(targetId))
		if (q) query.set('q', q)
		return api(`/activity?${query}`)
	},
}

export const announcements = {
	list: (limit) => api(`/announcements${limit ? `?limit=${limit}` : ''}`),
	post: (body) => api('/announcements', { method: 'POST', body: { body } }),
	remove: (id) => api(`/announcements/${id}`, { method: 'DELETE' }),
}

export const eventCategories = {
	list: () => api('/event-categories'),
	add: (name) => api('/event-categories', { method: 'POST', body: { name } }),
	remove: (id) => api(`/event-categories/${id}`, { method: 'DELETE' }),
}

export const yearTargets = {
	list: () => api('/year-targets'),
	// One half can be sent on its own — editing the income goal must not blank
	// the budget, which is why this takes a partial rather than both figures.
	set: (schoolYear, fields) =>
		api(`/year-targets/${encodeURIComponent(schoolYear)}`, { method: 'PUT', body: fields }),
	// takes a year off the picker (its ledger rows, if any, are untouched)
	remove: (schoolYear) =>
		api(`/year-targets/${encodeURIComponent(schoolYear)}`, { method: 'DELETE' }),
}

export const events = {
	list: (query = '') => api(`/events${query}`),
	create: (event) => api('/events', { method: 'POST', body: event }),
	update: (id, event) => api(`/events/${id}`, { method: 'PUT', body: event }),
	remove: (id) => api(`/events/${id}`, { method: 'DELETE' }),
	// Officers, the treasurer and admins: its "allow j-board access" switch
	setJboardAccess: (id, allowed) => api(`/events/${id}/jboard-access`, { method: 'PUT', body: { allowed } }),
	rsvp: (id) => api(`/events/${id}/rsvp`, { method: 'POST' }),
	unrsvp: (id) => api(`/events/${id}/rsvp`, { method: 'DELETE' }),
	get: (id) => api(`/events/${id}`),

	// Officers, on the check-in page — see src/routes/roster.js.
	roster: (id) => api(`/events/${id}/roster`),
	// { v } — changes whenever the roster or its payments do; answered without
	// the database, so the page can ask it every few seconds
	rosterVersion: (id) => api(`/events/${id}/roster/version`),
	// action: checkin | uncheck | admit | offer | remove (with memberId) or add (with username)
	rosterAction: (id, body) => api(`/events/${id}/roster`, { method: 'POST', body }),
	// `dues` answers a DUES_UNPAID reply on a members-only event, as a lab's does
	// `paidBy` is the dues popup's optional { method, reference }
	checkin: (id, qrToken, dues, paidBy = {}) => api(`/events/${id}/checkin`, { method: 'POST', body: { qrToken, dues, ...paidBy } }),
	// the check-in page's "email all": { subject, message } to everyone signed up
	emailAll: (id, message) => api(`/events/${id}/email-all`, { method: 'POST', body: message }),
	// the check-in page's "email unpaid": everyone with a green $ reminded to pay
	// `custom`: the officer's own { subject, message }, or undefined for the usual
	remindUnpaid: (id, custom) => api(`/events/${id}/remind-unpaid`, { method: 'POST', body: custom ?? {} }),
	// that reminder's usual { subject, message }, for its popup to open with
	unpaidDraft: (id) => api(`/events/${id}/remind-unpaid/draft`),
	// the check-in page's "confirmation": everyone signed up who hasn't
	// confirmed is emailed a link to, by `deadline` (an ISO time)
	confirmAll: (id, deadline, custom) => api(`/events/${id}/confirm-all`, { method: 'POST', body: { deadline, ...custom } }),
	// the confirmation's usual { subject, message }, for its popup to open with
	confirmDraft: (id) => api(`/events/${id}/confirm-all/draft`),
	// when the page's three emails last went out: { email_all, unpaid_reminder,
	// confirmation }, each { sentAt, deadline, sent } or null
	lastSent: (id) => api(`/events/${id}/last-sent`),
	// the check-in page's "start check-in": QR codes before the start time
	setCheckinOpen: (id, open) => api(`/events/${id}/checkin-open`, { method: 'PUT', body: { open } }),
	// a member confirming their own spot from the event's page
	confirm: (id) => api(`/events/${id}/confirm`, { method: 'POST' }),
	// the check-in page's attendance spreadsheet
	exportAttendance: (id) => download(`/events/${id}/attendance`, 'attendance.csv'),
}

// "Subscribe" on /calendar — the feed someone adds to Google Calendar. One
// address per person that never changes; `save` changes what's on it, and
// `stop` empties it. See src/routes/calendarRoutes.js.
//   { subscribed, tracks, available, lost, url, webcalUrl, googleUrl, reachable }
export const calendar = {
	subscription: () => api('/calendar/subscription'),
	save: (tracks) => api('/calendar/subscription', { method: 'PUT', body: { tracks } }),
	stop: () => api('/calendar/subscription', { method: 'DELETE' }),
}

// A waitlist offer's "Accept my spot" link (the /offer page) — no login, the
// token from the email is the proof.
export const offers = {
	accept: (token) => api('/offers/accept', { method: 'POST', body: { token }, auth: false }),
}

// A PDF as the whole request body, its name URL-encoded in a header — the
// lesson and prelab uploads. Fetched by hand because the body isn't JSON.
async function uploadPdf(url, file) {
	const response = await fetch(url, {
		method: 'PUT',
		headers: {
			Authorization: `Bearer ${getToken()}`,
			'Content-Type': 'application/pdf',
			'X-Filename': encodeURIComponent(file.name),
		},
		body: file,
	})
	const payload = await response.json().catch(() => null)
	if (!response.ok) {
		throw new ApiError(response.status, payload?.message || `Upload failed (${response.status})`, payload)
	}
	return payload
}

export const labs = {
	// `summary`: just what a calendar or dashboard places a lab with — no
	// description or cover
	list: ({ summary = false } = {}) => api(`/labs${summary ? '?fields=summary' : ''}`),
	get: (id) => api(`/labs/${id}`),
	create: (lab) => api('/labs', { method: 'POST', body: lab }),
	update: (id, lab) => api(`/labs/${id}`, { method: 'PUT', body: lab }),
	remove: (id) => api(`/labs/${id}`, { method: 'DELETE' }),
	rsvp: (id) => api(`/labs/${id}/rsvp`, { method: 'POST' }),
	unrsvp: (id) => api(`/labs/${id}/rsvp`, { method: 'DELETE' }),
	// answers: { [questionId]: [optionId, ...] } — every question, every time;
	// the reply is { passed, correct, total, wrong: [questionId, ...] }
	submitQuiz: (id, answers) =>
		api(`/labs/${id}/quiz/submit`, { method: 'POST', body: { answers } }),

	// The lesson PDF as raw bytes, for the viewer. Fetched by hand rather than
	// through api() because the body is a file, not JSON.
	lesson: async (id) => {
		const response = await fetch(`/api/labs/${id}/lesson`, {
			headers: { Authorization: `Bearer ${getToken()}` },
		})
		if (!response.ok) {
			let message = `Could not load the lesson (${response.status})`
			try { message = (await response.json()).message || message } catch {}
			throw new ApiError(response.status, message)
		}
		return new Uint8Array(await response.arrayBuffer())
	},

	// Officers: the PDF goes up as the request body, its name in a header.
	uploadLesson: (id, file) => uploadPdf(`/api/labs/${id}/lesson`, file),
	removeLesson: (id) => api(`/labs/${id}/lesson`, { method: 'DELETE' }),

	// Officers, on the check-in page — see src/routes/roster.js.
	roster: (id) => api(`/labs/${id}/roster`),
	rosterVersion: (id) => api(`/labs/${id}/roster/version`),
	// action: checkin | uncheck | admit | offer | remove (with memberId) or add (with username)
	rosterAction: (id, body) => api(`/labs/${id}/roster`, { method: 'POST', body }),
	// `dues` answers a DUES_UNPAID reply: 'paid' (dues taken at the door),
	// 'fee' (the non-member price, for this one) or 'waive'
	// `paidBy` is the dues popup's optional { method, reference }
	checkin: (id, qrToken, dues, paidBy = {}) => api(`/labs/${id}/checkin`, { method: 'POST', body: { qrToken, dues, ...paidBy } }),
	// the check-in page's "email all": { subject, message } to everyone signed up
	emailAll: (id, message) => api(`/labs/${id}/email-all`, { method: 'POST', body: message }),
	// the check-in page's "email unpaid": everyone with a green $ reminded to pay
	// `custom`: the officer's own { subject, message }, or undefined for the usual
	remindUnpaid: (id, custom) => api(`/labs/${id}/remind-unpaid`, { method: 'POST', body: custom ?? {} }),
	// that reminder's usual { subject, message }, for its popup to open with
	unpaidDraft: (id) => api(`/labs/${id}/remind-unpaid/draft`),
	// the check-in page's "start check-in": QR codes before the start time
	setCheckinOpen: (id, open) => api(`/labs/${id}/checkin-open`, { method: 'PUT', body: { open } }),
	// the check-in page's "confirmation": everyone signed up who hasn't
	// confirmed is emailed a link to, by `deadline` (an ISO time), with the
	// prelab attached (src/offers.js)
	confirmAll: (id, deadline, custom) => api(`/labs/${id}/confirm-all`, { method: 'POST', body: { deadline, ...custom } }),
	// the confirmation's usual { subject, message }, for its popup to open with
	confirmDraft: (id) => api(`/labs/${id}/confirm-all/draft`),
	// when the page's three emails last went out, as an event's
	lastSent: (id) => api(`/labs/${id}/last-sent`),
	// a member confirming their own spot from the lab's page
	confirm: (id) => api(`/labs/${id}/confirm`, { method: 'POST' }),
	// the check-in page's attendance spreadsheet
	exportAttendance: (id) => download(`/labs/${id}/attendance`, 'attendance.csv'),

	// Officers, the treasurer, admin: the lab's "allow j-board to edit" switch
	setJboardAccess: (id, allowed) => api(`/labs/${id}/jboard-access`, { method: 'PUT', body: { allowed } }),
	// ...and its "accepting rsvps" switch: off stops new sign-ups only
	setAcceptingRsvps: (id, open) => api(`/labs/${id}/rsvps`, { method: 'PUT', body: { open } }),

	// Officers: the prelab handout, same shape as the lesson below. Anyone
	// holding a spot can open it too (prelabUrl).
	uploadPrelab: (id, file) => uploadPdf(`/api/labs/${id}/prelab`, file),
	removePrelab: (id) => api(`/labs/${id}/prelab`, { method: 'DELETE' }),
	// the file itself, for "view" — a blob URL the caller revokes
	prelabUrl: async (id) => {
		const response = await fetch(`/api/labs/${id}/prelab`, {
			headers: { Authorization: `Bearer ${getToken()}` },
		})
		if (!response.ok) throw new ApiError(response.status, `Could not open the prelab (${response.status})`)
		return URL.createObjectURL(await response.blob())
	},

	// Officers, on the quiz editor. The read carries the answer key and any
	// unpublished draft; the save is the whole quiz, as a draft or published.
	quizForEdit: (id) => api(`/labs/${id}/quiz/edit`),
	saveQuiz: (id, questions, publish) =>
		api(`/labs/${id}/quiz`, { method: 'PUT', body: { questions, publish } }),
	discardQuizDraft: (id) => api(`/labs/${id}/quiz/draft`, { method: 'DELETE' }),
}

export const finances = {
	transactions: () => api('/transactions'),
	createTransaction: (row) => api('/transactions', { method: 'POST', body: row }),
	updateTransaction: (id, row) => api(`/transactions/${id}`, { method: 'PUT', body: row }),
	removeTransaction: (id) => api(`/transactions/${id}`, { method: 'DELETE' }),
	// the ledger as a spreadsheet; `from` / `to` are 'YYYY-MM-DD', both optional
	exportLedger: ({ from, to } = {}) => {
		const query = new URLSearchParams()
		if (from) query.set('from', from)
		if (to) query.set('to', to)
		return download(`/transactions/export${query.size ? `?${query}` : ''}`, 'ledger.csv')
	},

	grants: () => api('/grants'),
	createGrant: (grant) => api('/grants', { method: 'POST', body: grant }),
	updateGrant: (id, grant) => api(`/grants/${id}`, { method: 'PUT', body: grant }),
	removeGrant: (id) => api(`/grants/${id}`, { method: 'DELETE' }),

	myRequests: () => api('/reimbursements/mine'),
	allRequests: () => api('/reimbursements'),
	submitRequest: (request) => api('/reimbursements', { method: 'POST', body: request }),
	reviseRequest: (id, request) => api(`/reimbursements/${id}`, { method: 'PUT', body: request }),
	revokeRequest: (id) => api(`/reimbursements/${id}`, { method: 'DELETE' }),
	// the treasurer's "undo": reimbursed back to approved (the payout's expense
	// row comes out; the officer is emailed), approved back to pending
	undoRequest: (id) => api(`/reimbursements/${id}/undo`, { method: 'PUT' }),
	setRequestStatus: (id, status, denialExplanation) =>
		api(`/reimbursements/${id}/status`, {
			method: 'PUT',
			body: { status, denialExplanation },
		}),
}

// What money is filed under — the donuts' slices and the receipt form's list.
// Every officer reads it; the treasurer and admin add and remove them. `key`
// is what a ledger row stores; the four the app files money under itself come
// back with `locked` set to why (src/financeCategories.js).
export const financeCategories = {
	list: () => api('/finance-categories'),
	// { label, type: 'income' | 'expense', color: '#RRGGBB' }
	add: (category) => api('/finance-categories', { method: 'POST', body: category }),
	remove: (key) => api(`/finance-categories/${encodeURIComponent(key)}`, { method: 'DELETE' }),
}

// The ways to pay the club — /analytics' "accepted payments" card. Every member
// reads them; the treasurer and admin add and remove them.
export const paymentMethods = {
	list: () => api('/payment-methods'),
	// { title, image?: data URL, description? }
	add: (method) => api('/payment-methods', { method: 'POST', body: method }),
	// the same fields; an `image` left out stays as it is, null takes it off
	update: (id, method) => api(`/payment-methods/${id}`, { method: 'PUT', body: method }),
	remove: (id) => api(`/payment-methods/${id}`, { method: 'DELETE' }),
	// what renting goggles for a lab costs: { price } (0 = not offered)
	goggles: () => api('/payment-methods/goggles'),
	setGoggles: (price) => api('/payment-methods/goggles', { method: 'PUT', body: { price } }),
}

// Payments members make on their own and send in for review — see
// src/routes/paymentRoutes.js. `place` is { labId } or { eventId }, or {} for
// /vip's dues.
export const payments = {
	// { item, schoolYear, duesPaid, door, holds, choices, methods, payments }
	options: (place = {}) => api(`/payments/options?${new URLSearchParams(place)}`),
	// { kind: 'dues' | 'fee', labId? | eventId?, methodId, reference, screenshot? }
	send: (payment) => api('/payments', { method: 'POST', body: payment }),
	// their own, while it's pending: the same fields (a screenshot left out stays)
	edit: (id, payment) => api(`/payments/${id}`, { method: 'PUT', body: payment }),
	// the treasurer's and admin's: filters are labId, eventId, kind, status, schoolYear
	list: (filters = {}) => api(`/payments?${new URLSearchParams(filters)}`),
	approve: (id) => api(`/payments/${id}/approve`, { method: 'POST' }),
	// everything they've paid — the account page's payment history
	history: () => api('/payments/history'),
	// their unpaid due dates, for the calendar
	deadlines: () => api('/payments/deadlines'),
	// "send back": they fix it and send it again (within 48 hours, for a lab
	// or event); "reject": not accepted, and they're moved to its waitlist
	sendBack: (id, reason) => api(`/payments/${id}/send-back`, { method: 'POST', body: { reason } }),
	reject: (id, reason) => api(`/payments/${id}/reject`, { method: 'POST', body: { reason } }),
}

// Dues, for the treasurer — one payment per member per school year. Marking
// someone paid writes an income row under 'dues' (src/routes/duesRoutes.js).
export const dues = {
	// { schoolYear, duesAmount, members: [{ userId, firstName, lastName, username, role, payment }] }
	list: (schoolYear) => api(`/dues?schoolYear=${encodeURIComponent(schoolYear)}`),
	// amount 0 = waived
	pay: ({ memberId, schoolYear, amount, paidOn }) =>
		api('/dues', { method: 'POST', body: { memberId, schoolYear, amount, paidOn } }),
	remove: (duesId) => api(`/dues/${duesId}`, { method: 'DELETE' }),
	// the card's "clear": everyone reads as unpaid for the year again; the
	// money they paid stays in the ledger
	clear: (schoolYear) => api(`/dues?schoolYear=${encodeURIComponent(schoolYear)}`, { method: 'DELETE' }),
}

// The public landing page's people, album and sponsor pills — see
// src/routes/landingRoutes.js. Anyone reads `page()`; the rest is the admin's,
// on /landing-editor. A picture (`image`) left as the address it came with
// stays as it is; null takes it off.
export const landing = {
	// { people, album, sponsors } — what /landing shows, signed in or not
	page: () => api('/landing', { auth: false }),
	// the same, for the editor: every pill on the page, with its sponsor's status
	admin: () => api('/landing/admin'),
	// { title, name?, description?, image? }
	addPerson: (person) => api('/landing/people', { method: 'POST', body: person }),
	updatePerson: (id, person) => api(`/landing/people/${id}`, { method: 'PUT', body: person }),
	removePerson: (id) => api(`/landing/people/${id}`, { method: 'DELETE' }),
	// every person's id, first to last
	orderPeople: (ids) => api('/landing/people/order', { method: 'PUT', body: { ids } }),
	// { title, image, date?: 'YYYY-MM-DD', description? }
	addCard: (card) => api('/landing/album', { method: 'POST', body: card }),
	updateCard: (id, card) => api(`/landing/album/${id}`, { method: 'PUT', body: card }),
	removeCard: (id) => api(`/landing/album/${id}`, { method: 'DELETE' }),
	// every card's id, front of the deck to back
	orderCards: (ids) => api('/landing/album/order', { method: 'PUT', body: { ids } }),
	// { title?, image?, website? } — a title or a picture
	addPill: (pill) => api('/landing/sponsors', { method: 'POST', body: pill }),
	updatePill: (id, pill) => api(`/landing/sponsors/${id}`, { method: 'PUT', body: pill }),
	removePill: (id) => api(`/landing/sponsors/${id}`, { method: 'DELETE' }),
	// every pill's id, first to last
	orderPills: (ids) => api('/landing/sponsors/order', { method: 'PUT', body: { ids } }),
	// sponsors not on the page yet, from any section of the sponsors page
	connectable: () => api('/landing/sponsors/connectable'),
	connect: (id) => api(`/landing/sponsors/${id}/connect`, { method: 'POST' }),
}

// The sponsors page (/sponsors) and the landing page's "sponsor a batch" form —
// see src/routes/sponsorRoutes.js. Anyone sends `request()`; the rest is an
// admin's. A sponsor's request is { companyName, contactName?, contactInfo?,
// offers: ['products' | 'money' | 'other'], offerOther?, details? }.
export const sponsors = {
	// the form, signed in or not: everything but `details` is needed
	request: (sponsor) => api('/sponsors/request', { method: 'POST', body: sponsor, auth: false }),
	// every sponsor, newest first, with where its pill stands (onLanding, shown)
	list: () => api('/sponsors'),
	// added by hand: only the company is needed; `status` defaults to pending
	add: (sponsor) => api('/sponsors', { method: 'POST', body: sponsor }),
	update: (id, sponsor) => api(`/sponsors/${id}`, { method: 'PUT', body: sponsor }),
	move: (id, status) => api(`/sponsors/${id}/status`, { method: 'PUT', body: { status } }),
	remove: (id) => api(`/sponsors/${id}`, { method: 'DELETE' }),
}

// The feedback form after a lab or event (src/feedback.js). `kind` is 'lab'
// or 'event'.
const feedbackBase = (kind, id) => `/${kind === 'lab' ? 'labs' : 'events'}/${id}`
export const feedback = {
	// the member's own: { eligible, open, entry: { body, name } | null, points }
	mine: (kind, id) => api(`${feedbackBase(kind, id)}/feedback/mine`),
	// sends or edits theirs: { entry, awarded } — awarded is 0 on an edit
	send: (kind, id, entry) => api(`${feedbackBase(kind, id)}/feedback/mine`, { method: 'PUT', body: entry }),
	// what the site should ask about when it's opened: [{ kind, id, title, date }]
	pending: () => api('/feedback/pending'),
	// the "would you like to give feedback?" popup was shown for this one
	asked: (kind, id) => api(`${feedbackBase(kind, id)}/feedback/asked`, { method: 'POST' }),
	// Officers, on the check-in page: { released, open, endsAt, entries: [{ body, name }] }
	list: (kind, id) => api(`${feedbackBase(kind, id)}/feedback`),
	// the check-in page's "release feedback form"
	release: (kind, id, released) => api(`${feedbackBase(kind, id)}/feedback-release`, { method: 'PUT', body: { released } }),
}
