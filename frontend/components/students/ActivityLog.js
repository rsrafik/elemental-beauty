'use client'

import { useEffect, useRef, useState } from 'react'
import { Popup, PopupButton } from '@/components/labs/LabViewParts'
import { activity as activityApi } from '@/lib/api'
import { roleLabel } from '@/lib/roles'
import { teamLabel } from '@/lib/calendar'

// /students' "activity": who did what to whom — role changes, points given and
// taken back, check-ins, students added and removed, dues. Newest first, a page
// at a time. Written by the server (src/activity.js); names are as they were
// at the time, so a removed member still reads right.
//
// The search box at the top asks the server (?q=), so it searches the whole
// log, not just the pages loaded: a person, a lab or event's title, "lab" or
// "event" for all of either, or a reason like "instagram repost",
// "instagram follow" or "discord join" (searchWhere in
// src/routes/activityRoutes.js).

const AWARD = {
	instagram_repost: 'an instagram repost',
	instagram_follow: 'following on instagram',
	discord_join: 'joining the discord',
	vip_dues: 'becoming VIP',
}

const money = (amount) => Number(amount).toLocaleString('en-US', { style: 'currency', currency: 'USD' })

// what a payment that was sent back or rejected was for
const paidFor = (d) => d.kind === 'dues'
	? `${d.schoolYear} VIP dues`
	: d.kind === 'goggles' ? `goggle rental for ${d.title}` : `payment for ${d.title}`

// One entry as a sentence. Bold spans are people; everything else is plain.
function sentence(entry) {
	const actor = <b>{entry.actorName}</b>
	const target = <b>{entry.targetName ?? 'someone'}</b>
	const d = entry.details ?? {}
	const pts = entry.points
	switch (entry.action) {
		case 'role_changed':
			return <>{actor} changed {target}&apos;s role from {roleLabel(d.from)} to {roleLabel(d.to)}</>
		case 'team_changed': {
			// lists now; an older entry holds one team or null
			const list = (value) => (Array.isArray(value) ? value : value ? [value] : [])
			const from = list(d.from)
			const to = list(d.to)
			const added = to.filter((team) => !from.includes(team))
			const removed = from.filter((team) => !to.includes(team))
			if (added.length === 1 && removed.length === 0) {
				return <>{actor} put {target} on the j-board {teamLabel(added[0])} team</>
			}
			if (removed.length === 1 && added.length === 0) {
				return <>{actor} took {target} off the j-board {teamLabel(removed[0])} team</>
			}
			return to.length
				? <>{actor} put {target} on the j-board {to.map(teamLabel).join(', ')} teams</>
				: <>{actor} took {target} off every j-board team</>
		}
		case 'points_awarded':
			// a total typed by hand is logged as the difference, with before/after
			if (d.reason === 'semester_reset') {
				return <>{actor} reset {target}&apos;s points for the new semester, {d.from} to {d.to} ({pts})</>
			}
			if (d.reason === 'manual') {
				return <>{actor} set {target}&apos;s points from {d.from} to {d.to} ({pts > 0 ? `+${pts}` : pts})</>
			}
			if (d.undone) {
				return <>{actor} took back {target}&apos;s points for {AWARD[d.reason] ?? d.reason} ({pts})</>
			}
			return <>{actor} gave {target} +{pts} for {AWARD[d.reason] ?? d.reason}</>
		case 'checked_in':
			return <>{actor} {d.by === 'qr' ? 'scanned' : 'checked'} {target} into {d.title} (+{pts})</>
		case 'checkin_undone':
			return <>{actor} undid {target}&apos;s check-in at {d.title} ({pts})</>
		case 'member_added':
			return <>{actor} added {target} as {d.role === 'admin' ? 'an' : 'a'} {roleLabel(d.role)}</>
		case 'member_removed':
			return <>{actor} removed {target} ({roleLabel(d.role)}, {d.points} points)</>
		case 'account_deleted':
			return <>{target} deleted their own account ({d.points} points)</>
		case 'dues_paid':
			return Number(d.amount) > 0
				? <>{actor} marked {target}&apos;s {d.schoolYear} dues paid ({money(d.amount)})</>
				: <>{actor} waived {target}&apos;s {d.schoolYear} dues</>
		case 'dues_cleared':
			return <>{actor} took back {target}&apos;s {d.schoolYear} dues</>
		case 'dues_waived':
			return <>{actor} let {target} into {d.title} without paying {d.schoolYear} dues</>
		case 'fee_paid':
			return <>{actor} took {money(d.amount)} from {target} for {d.title} (non-member price)</>
		case 'door_payment_undone':
			return <>{actor} took back {target}&apos;s {d.was === 'waive' ? 'waived entry' : 'entry payment'} for {d.title}</>
		case 'door_payment_changed':
			return <>{actor} changed how {target} paid for {d.title}{[d.method, d.reference && `#${d.reference}`].filter(Boolean).length ? ` (${[d.method, d.reference && `#${d.reference}`].filter(Boolean).join(', ')})` : ''}</>
		case 'payment_rejected':
			// "reject" (declined) moves them to the waitlist; "send back" doesn't
			if (d.declined) {
				return <>{actor} rejected {target}&apos;s {paidFor(d)}{d.reason ? `: ${d.reason}` : ''}{d.moved ? ' (moved to the waitlist)' : ''}</>
			}
			return <>{actor} sent back {target}&apos;s {paidFor(d)}: {d.reason}</>
		case 'feedback_sent':
			// that they took it, never what they wrote (src/feedback.js)
			return <>{target} took the survey for {d.title} (+{pts})</>
		case 'dues_reset':
			return <>{actor} cleared everyone&apos;s {d.schoolYear} dues ({d.count} {d.count === 1 ? 'payment' : 'payments'})</>
		default:
			return <>{actor}: {entry.action}</>
	}
}

const DOT = {
	role_changed: 'bg-[#6B4FBF]',
	team_changed: 'bg-[#6B4FBF]',
	points_awarded: 'bg-salmon',
	checked_in: 'bg-green',
	checkin_undone: 'bg-black/30',
	member_added: 'bg-blue',
	member_removed: 'bg-red',
	account_deleted: 'bg-red',
	dues_paid: 'bg-yellow',
	dues_cleared: 'bg-black/30',
	dues_waived: 'bg-yellow',
	fee_paid: 'bg-yellow',
	dues_reset: 'bg-black/30',
	door_payment_undone: 'bg-black/30',
	door_payment_changed: 'bg-yellow',
	payment_rejected: 'bg-red',
	feedback_sent: 'bg-salmon-light',
}

function SearchIcon({ className = '' }) {
	return (
		<svg
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="2"
			strokeLinecap="round"
			className={className}
			aria-hidden="true"
		>
			<circle cx="11" cy="11" r="6.5" />
			<path d="M16 16l4.5 4.5" />
		</svg>
	)
}

function when(at) {
	return new Date(at).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).toLowerCase()
}

export default function ActivityLog({ onClose }) {
	const [entries, setEntries] = useState([])
	const [more, setMore] = useState(false)
	const [loading, setLoading] = useState(true)
	const [error, setError] = useState(null)
	const [query, setQuery] = useState('')
	// what the list on screen was searched for — the typed box runs a beat ahead
	const [searched, setSearched] = useState('')
	// each fetch's number, so an answer to an older search can't land over a newer one
	const latest = useRef(0)

	// the first page, again on every search — a beat after typing stops
	useEffect(() => {
		const q = query.trim()
		const ticket = ++latest.current
		const timer = setTimeout(() => {
			setLoading(true)
			setError(null)
			activityApi
				.list({ q })
				.then((page) => {
					if (ticket !== latest.current) return
					setEntries(page.entries)
					setMore(page.more)
					setSearched(q)
				})
				.catch((err) => ticket === latest.current && setError(err.message))
				.finally(() => ticket === latest.current && setLoading(false))
		}, q ? 250 : 0)
		return () => clearTimeout(timer)
	}, [query])

	// unmounting abandons whatever is in flight
	useEffect(() => () => { latest.current += 1 }, [])

	const loadMore = async () => {
		if (loading || entries.length === 0) return
		const ticket = ++latest.current
		setLoading(true)
		try {
			const page = await activityApi.list({ before: entries[entries.length - 1].activityId, q: searched })
			if (ticket !== latest.current) return
			setEntries((previous) => [...previous, ...page.entries])
			setMore(page.more)
		} catch (err) {
			if (ticket === latest.current) setError(err.message)
		} finally {
			if (ticket === latest.current) setLoading(false)
		}
	}

	return (
		<Popup title="activity" onClose={onClose}>
			{(dismiss) => (
				<>
					<p className="
						mt-3
						font-vietnam
						text-sm
						text-black/55
					">
						Who changed what: roles, points, check-ins, and who was added or removed.
					</p>

					<div className="
						mt-4
						flex
						items-center
						gap-2
						border-b
						border-black/25
						pb-1
						transition-colors
						duration-200
						ease-out
						focus-within:border-black
					">
						<SearchIcon className="w-4 h-4 shrink-0 text-black/50" />
						<input
							type="search"
							value={query}
							onChange={(event) => setQuery(event.target.value)}
							placeholder="Search a person, lab, event or reason"
							aria-label="Search activity"
							className="
								w-full
								bg-transparent
								font-vietnam
								text-sm
								text-black
								outline-none
								placeholder:text-black/40
							"
						/>
					</div>

					{error && (
						<p className="
							mt-4
							font-vietnam
							text-sm
							text-salmon-dark
						">
							{error}
						</p>
					)}

					{!loading && !error && entries.length === 0 && (
						<p className="
							mt-4
							font-vietnam
							text-sm
							text-black/45
						">
							{searched
								? <>Nothing matches &ldquo;{searched}&rdquo;.</>
								: 'Nothing yet. It fills in as officers make changes.'}
						</p>
					)}

					<ul className="mt-3">
						{entries.map((entry) => (
							<li
								key={entry.activityId}
								className="
									flex
									gap-3
									py-3
									border-b
									border-black/10
									last:border-b-0
								"
							>
								<span className={`
									mt-1.5
									w-2
									h-2
									shrink-0
									rounded-full
									${DOT[entry.action] ?? 'bg-black/30'}
								`} />
								<div className="min-w-0">
									<p className="
										font-vietnam
										text-sm
										leading-snug
										text-black
										[&_b]:font-semibold
									">
										{sentence(entry)}
									</p>
									<p className="
										mt-0.5
										font-vietnam
										text-[12px]
										text-black/45
									">
										{when(entry.createdAt)}
									</p>
								</div>
							</li>
						))}
					</ul>

					<div className="
						mt-6
						flex
						justify-end
						gap-3
					">
						{more && (
							<PopupButton onClick={loadMore}>{loading ? 'loading…' : 'older'}</PopupButton>
						)}
						<PopupButton onClick={() => dismiss(onClose)}>close</PopupButton>
					</div>
				</>
			)}
		</Popup>
	)
}
