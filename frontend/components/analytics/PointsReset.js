'use client'

import { useState } from 'react'
import { ConfirmDialog } from '@/components/analytics/parts'
import { members } from '@/lib/api'

// The admin's "reset points", at the top left of /analytics: the start of a
// new semester. Everyone's points go back to zero except what following on
// instagram and joining the discord gave them — the two awards you only get
// once (ONE_TIME_ACTIONS in src/points.js). Reposts go with everything else.
//
// It can't be taken back, so the popup wants CLEAR typed before its button
// works — and the server wants it too (POST /members/points/reset).
export default function PointsReset() {
	const [asking, setAsking] = useState(false)
	const [busy, setBusy] = useState(false)
	const [status, setStatus] = useState(null)

	const reset = async () => {
		setAsking(false)
		setBusy(true)
		setStatus(null)
		try {
			const reply = await members.resetPoints('CLEAR')
			setStatus({
				text: reply.members === 0
					? 'nothing to reset, everyone was already down to their kept points'
					: `reset ${reply.members} ${reply.members === 1 ? 'member' : 'members'}, ${reply.points} ${reply.points === 1 ? 'point' : 'points'} cleared`,
			})
		} catch (err) {
			setStatus({ error: true, text: err.message })
		} finally {
			setBusy(false)
		}
	}

	const item = 'font-vietnam text-sm text-black/70'

	return (
		<div className="
			mr-auto
			flex
			flex-wrap
			items-center
			gap-3
		">
			<button
				type="button"
				onClick={() => { setStatus(null); setAsking(true) }}
				disabled={busy}
				className="
					rounded-full
					border
					border-salmon-dark/50
					bg-white
					px-4
					py-2
					font-vietnam
					font-semibold
					text-sm
					text-salmon-dark
					cursor-pointer
					transition-all
					duration-200
					ease-out
					hover:-translate-y-0.5
					hover:border-salmon-dark
					hover:shadow-lg
					hover:shadow-black/10
					disabled:opacity-40
					disabled:cursor-not-allowed
					disabled:hover:translate-y-0
					disabled:hover:shadow-none
				"
			>
				{busy ? 'resetting…' : 'reset points'}
			</button>
			{status && (
				<span
					role="status"
					className={`
						font-vietnam
						text-xs
						${status.error ? 'text-salmon-dark' : 'text-green-dark'}
					`}
				>
					{status.text}
				</span>
			)}

			{asking && (
				<ConfirmDialog
					title="reset everyone's points?"
					body="For the start of a new semester. Every member's points go back to zero, apart from the ones for following on instagram and joining the discord."
					confirmLabel="reset points"
					typeToConfirm="CLEAR"
					onCancel={() => setAsking(false)}
					onConfirm={reset}
				>
					<div className="
						mt-4
						grid
						gap-3
						sm:grid-cols-2
					">
						<div className="
							rounded-[12px]
							bg-salmon/20
							px-4
							py-3
						">
							<p className="
								font-vietnam
								font-semibold
								text-sm
								text-black
							">
								erased
							</p>
							<ul className="mt-1">
								<li className={item}>labs and events</li>
								<li className={item}>instagram reposts</li>
								<li className={item}>feedback forms</li>
								<li className={item}>becoming VIP</li>
								<li className={item}>points set by hand</li>
							</ul>
						</div>
						<div className="
							rounded-[12px]
							bg-green/25
							px-4
							py-3
						">
							<p className="
								font-vietnam
								font-semibold
								text-sm
								text-black
							">
								kept
							</p>
							<ul className="mt-1">
								<li className={item}>following on instagram (+2)</li>
								<li className={item}>joining the discord (+2)</li>
							</ul>
						</div>
					</div>
					<p className="
						mt-4
						font-vietnam
						text-sm
						font-semibold
						text-salmon-dark
					">
						This can&apos;t be undone.
					</p>
				</ConfirmDialog>
			)}
		</div>
	)
}
