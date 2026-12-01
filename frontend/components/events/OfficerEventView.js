'use client'

import { useEffect, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import CheckInView from '@/components/checkin/CheckInView'
import MemberEventView from '@/components/events/MemberEventView'
import { events as eventsApi } from '@/lib/api'
import { jboardDoor } from '@/lib/roles'
import { useRole } from '@/lib/session'

// /events/view for officer / treasurer / admin: the event's check-in page —
// the same page a lab gets (see CheckInView).
//
// Except for a j-board member signed up for this event — the same rule as a
// lab's (OfficerLabView): they're one of its attendees, so its attendance
// isn't theirs to run (the API refuses them — see requireNotAttendee in
// src/routes/roster.js). They get the member's page instead: their sign-up,
// and their QR at the door.
//
// The exception to the exception is an event with "allow j-board access" on
// (jboardDoor): j-board keep the check-in page,
// bar their own row on it. Their member's page — the event, and paying for it
// — is `&pay=1`, which the "pay" button under their rsvp on /events opens.
export default function OfficerEventView() {
	const params = useSearchParams()
	const id = params.get('id')
	const paying = params.get('pay') === '1'
	const role = useRole()
	// j-board only: whether they get the member's page — null while asking
	const [asMember, setAsMember] = useState(role === 'jboard' ? null : false)

	useEffect(() => {
		if (role !== 'jboard' || !id) return
		let live = true
		eventsApi
			.get(id)
			.then((event) => live && setAsMember(Boolean(event.mine) && (paying || !jboardDoor(role, event))))
			// can't tell: the check-in page, whose own reads say what's wrong
			.catch(() => live && setAsMember(false))
		return () => { live = false }
	}, [role, id, paying])

	if (asMember === null) return null
	return asMember ? <MemberEventView /> : <CheckInView kind="event" id={id} />
}
