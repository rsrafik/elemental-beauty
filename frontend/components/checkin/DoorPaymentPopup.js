'use client'

import { useState } from 'react'
import { Popup } from '@/components/labs/LabViewParts'
import { Choice, Dropdown, FIELD, OPTIONAL, money } from '@/components/checkin/DuesPopup'

// The grey $ on a check-in row, clicked: how someone's entry to this one was
// settled — paid (how much, the platform and the transaction id, where anyone
// said) or waived — and, for the treasurer or an admin, changing it.
//
//   paid dues    the year's dues instead: the entry's income row comes out
//                and the dues go in, and they're a VIP
//   paid entry   on a waived one, takes the non-member price as income; on a
//                paid one, saves the platform and transaction id as typed
//   waive        on a paid one, takes the entry's income back out
//   take it back unpaid again (the page's own "take it back?" asks first)
//
// They stay admitted whichever way it goes, and nobody's emailed — that's
// only for taking it back. See change-dues in src/routes/roster.js.
//
//   row        the roster row: name, doorPayment ('fee' | 'waive'), doorPaid
//              ({ amount, method, reference, sentIn } on a paid one)
//   owed       { schoolYear, amount, price } — what each answer comes to;
//              null for someone who can only look (onChoose missing too)
//   methods    the accepted payments' names, for "payment platform"
//   onChoose   (dues, { method, reference }) -> resolves once it's saved;
//              throws if the server refused
//   onUndo     opens the page's "take it back?"
//   onClose    once the popup has gone, whichever way

export default function DoorPaymentPopup({ row, owed = null, methods = [], onChoose, onUndo, onClose }) {
	const paid = row.doorPayment === 'fee'
	const was = row.doorPaid ?? {}
	const [busy, setBusy] = useState(null)
	const [error, setError] = useState(null)
	const [method, setMethod] = useState(was.method ?? '')
	const [reference, setReference] = useState(was.reference ?? '')
	const name = [row.firstName, row.lastName].filter(Boolean).join(' ') || `@${row.username}`
	const canChange = Boolean(onChoose && owed)
	// a platform the list no longer has (one taken off since) still shows
	const platforms = [...new Set([...methods, 'Cash', ...(was.method ? [was.method] : [])])]

	const choose = async (choice, dismiss) => {
		if (busy) return
		setBusy(choice)
		setError(null)
		try {
			await onChoose(choice, choice === 'waive' ? {} : { method: method || undefined, reference: reference.trim() || undefined })
			dismiss(onClose)
		} catch (err) {
			setError(err.message)
			setBusy(null)
		}
	}

	const line = 'font-vietnam text-sm text-black/60 mt-3'
	// "by Venmo, #4F2K9" — whichever of the two anyone said
	const how = [was.method && `by ${was.method}`, was.reference && `#${was.reference}`].filter(Boolean).join(', ')
	// the money buttons, and whether this one's changing to them or saving
	const sameFee = paid && canChange && owed.price > 0
	const offersMoney = canChange && (owed.amount > 0 || owed.price > 0)

	return (
		<Popup title={paid ? 'entry paid' : 'entry waived'} onClose={onClose}>
			{(dismiss) => (
				<>
					<p className={line}>
						<span className="font-semibold text-black">{name}</span>{' '}
						{paid
							? <>
								<span className="font-semibold text-green-dark">
									paid {was.amount != null ? money(was.amount) : 'the entry'}
								</span>
								{' '}for this one{how ? <> {how}</> : ''}
								{was.sentIn ? ', sent in from its page and approved' : ''}.
								{!how && <> Nobody noted how they paid.</>}
							</>
							: <>
								<span className="font-semibold text-[#8A7500]">was let in without paying</span> for this one.
							</>}
					</p>
					{canChange
						? <p className={line}>
							Change it below and the income in analytics follows
							{paid ? ' (waiving takes the entry back out)' : ' (paid entry puts it in)'}. They stay admitted either way.
						</p>
						: <p className={line}>Only the treasurer or an admin can change it.</p>}

					{error && (
						<p
							role="status"
							className="
								mt-3
								font-vietnam
								font-semibold
								text-sm
								text-salmon-dark
							"
						>
							{error}
						</p>
					)}

					{/* how it was paid: what's on record now, to correct or fill in */}
					{offersMoney && (
						<div className="
							mt-6
							grid
							grid-cols-2
							gap-3
						">
							<label className="min-w-0">
								<span className={OPTIONAL}>payment platform</span>
								<Dropdown
									value={method}
									onChange={(event) => setMethod(event.target.value)}
									aria-label="How they paid"
								>
									<option value="">not noted</option>
									{platforms.map((title) => (
										<option key={title} value={title}>{title}</option>
									))}
								</Dropdown>
							</label>
							<label className="min-w-0">
								<span className={OPTIONAL}>transaction id</span>
								<input
									type="text"
									value={reference}
									onChange={(event) => setReference(event.target.value)}
									maxLength={80}
									placeholder="not noted"
									aria-label="Transaction id"
									className={FIELD}
								/>
							</label>
						</div>
					)}

					{offersMoney && (
						<div className="
							mt-3
							flex
							gap-3
						">
							{owed.amount > 0 && (
								<Choice tone="paid" disabled={!!busy} onClick={() => choose('paid', dismiss)}>
									{busy === 'paid' ? 'saving…' : `paid dues · ${money(owed.amount)}`}
								</Choice>
							)}
							{owed.price > 0 && (
								<Choice tone="fee" disabled={!!busy} onClick={() => choose('fee', dismiss)}>
									{busy === 'fee' ? 'saving…' : sameFee ? 'save changes' : `paid entry · ${money(owed.price)}`}
								</Choice>
							)}
						</div>
					)}
					<div className={`
						${offersMoney ? 'mt-3' : 'mt-8'}
						flex
						gap-3
					`}>
						{canChange && paid && (
							<Choice tone="waive" disabled={!!busy} onClick={() => choose('waive', dismiss)}>
								{busy === 'waive' ? 'waiving…' : 'waive instead'}
							</Choice>
						)}
						<Choice tone="wait" disabled={!!busy} onClick={() => dismiss(onClose)}>
							{canChange ? 'cancel' : 'close'}
						</Choice>
					</div>
					{onUndo && (
						<button
							type="button"
							disabled={!!busy}
							onClick={() => dismiss(() => {
								onClose()
								onUndo()
							})}
							className="
								mt-4
								block
								mx-auto
								font-vietnam
								text-[13px]
								text-salmon-dark
								underline
								underline-offset-2
								cursor-pointer
								hover:text-black
								disabled:opacity-50
							"
						>
							take it back: mark them unpaid
						</button>
					)}
				</>
			)}
		</Popup>
	)
}
