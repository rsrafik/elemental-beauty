// How the roles rank, and the two questions the pages ask about them.
//
// This used to also hold a hardcoded `currentRole` / `currentUser` — the preview
// switch every page built itself against. Those are gone: who is looking now
// comes from the session (lib/session.js), which reads it off GET /api/auth/me.
// What's left here is the ranking itself, which is a fact about the roles rather
// than about whoever happens to be signed in.
//
// Ranks mirror src/middleware/requireRole.js on the backend, plus 'user' for
// someone who has an account but no member row yet.

// j-board sits just above officer: everything an officer has, not the
// treasurer's books. A VIP is a member who's paid this year's dues — the same
// rank as a member, so the same pages (syncVipRoles in src/dues.js). The advisor ranks with admin, so every page an admin can
// open is open to them — but they can't change anything there (canChange),
// and analytics and the board's calendar tracks stay closed to them
// (canSeeAnalytics, hiddenTracks).
export const RANK = {
	user: 0,
	member: 1,
	vip: 1,
	officer: 2,
	jboard: 3,
	treasurer: 4,
	admin: 5,
	advisor: 5,
}

// hasRole('officer', role) -> true for officer, j-board, treasurer, admin, advisor.
export function hasRole(min, role) {
	return (RANK[role] ?? -1) >= (RANK[min] ?? Infinity)
}

// Whether `role` may change anything at all. Everyone but the advisor — the
// club's faculty advisor, who sees everything an admin does and changes
// nothing but "Email All". Pages use it to leave out or grey the controls an
// advisor can't use; the API refuses those changes regardless
// (src/middleware/advisor.js).
export function canChange(role) {
	return role !== 'advisor'
}

// Who the leaderboard ranks. Officers, treasurers, admins and the advisor run
// the board rather than compete on it, so their points never put them on it —
// the dashboard's podium and the rail on /account both leave them off.
const OFF_THE_BOARD = ['officer', 'treasurer', 'admin', 'advisor']
export function onLeaderboard(role) {
	return !OFF_THE_BOARD.includes(role)
}

// J-board's treasury team: a j-board member with 'treasury' among their teams
// (`teams` is the session's jboardTeams). They get the treasurer's analytics
// with only the grants and the sponsorship income editable — the rest of it is
// theirs to read. Mirrors src/middleware/treasury.js, which is the one that
// counts.
export function onTreasuryTeam(role, teams) {
	return role === 'jboard' && (teams ?? []).includes('treasury')
}

// The treasurer and admin keep the books: they approve the payments members
// send in, take back an entry paid at the door (the check-in page's grey $)
// and keep the accepted payments. Mirrors keepsBooks in src/payments.js.
export function keepsBooks(role) {
	return role === 'treasurer' || role === 'admin'
}

// Adding events: officers and up, bar the advisor (who changes nothing) and
// j-board's treasury team (who keep the books, not the calendar). Mirrors the
// check on POST /events in src/routes/eventRoutes.js.
export function canAddEvents(role, teams) {
	return canChange(role) && !onTreasuryTeam(role, teams)
}

// /analytics — the club's books — is every officer's, j-board included (they
// get the officer's page: the overview and their own receipts; the treasury
// team gets the treasurer's, see onTreasuryTeam). The advisor outranks an
// officer everywhere else, but the money isn't theirs to see. The server
// refuses them the same data (booksAccess in src/middleware/requireRole.js).
export function canSeeAnalytics(role) {
	return hasRole('officer', role) && role !== 'advisor'
}

// Event tracks a role never sees — the page side of the rule the API enforces
// (HIDDEN_TRACKS in src/routes/eventRoutes.js). J-board doesn't see the
// officers' track; the advisor sees only what a member does; officers,
// treasurer and admin see all of them.
const HIDDEN_TRACKS = {
	user: ['officers', 'board', 'jboard'],
	member: ['officers', 'board', 'jboard'],
	vip: ['officers', 'board', 'jboard'],
	advisor: ['officers', 'board', 'jboard'],
	jboard: ['officers'],
}
export function hiddenTracks(role) {
	return HIDDEN_TRACKS[role] ?? []
}

// Tracks a role can see but starts with switched off in the calendar's key:
// officers and the treasurer see j-board's days only once they click its pill.
const DEFAULT_OFF_TRACKS = {
	officer: ['jboard'],
	treasurer: ['jboard'],
}
export function defaultOffTracks(role) {
	return DEFAULT_OFF_TRACKS[role] ?? []
}

// Whether the key's switched-off tracks differ from where `role` started —
// what puts "clear filter" under it.
export function tracksChangedFrom(role, offTracks) {
	const start = defaultOffTracks(role)
	return start.length !== offTracks.length || start.some((track) => !offTracks.includes(track))
}

// How a role is written on the page — its name, except j-board, which the
// database has to spell without the hyphen.
// What a role is called on the page. 'officer' is the e-board — the stored
// name stays 'officer' (the database, the API and the code all use it).
const ROLE_LABELS = { officer: 'e-board', jboard: 'j-board', vip: 'VIP' }
export function roleLabel(role) {
	return ROLE_LABELS[role] ?? role
}

// Labs. Officers, the treasurer and admin run them outright: add them, edit
// them, delete them, and switch j-board's access on each ("allow j-board to
// edit" in its dots menu). J-board edits a lab — details, lesson, quiz — only
// once that's on for it, and never adds, deletes or flips the switch.
// Otherwise j-board opens a lab's check-in page and signs up like a member.
// Mirrors mayEditLab in src/routes/labRoutes.js, which is the one that counts.
export function canManageLabs(user) {
	return hasRole('officer', user?.role) && user.role !== 'jboard' && canChange(user.role)
}

// `lab` is a row off the API (it carries jboardCanEdit for staff)
export function canEditLab(user, lab) {
	if (canManageLabs(user)) return true
	return user?.role === 'jboard' && lab?.jboardCanEdit === true
}

// Events. J-board signed up for an event gets the member's page for it, not
// its check-in — except on an event with "allow j-board access" on (in its
// dots menu on /events, officers and up but not j-board). Then any j-board
// member keeps its check-in page, and pays for it (unless they're a VIP) from
// the "pay" button under their rsvp. Even then they don't check themselves in
// or touch their own payment. Mirrors jboardDoor in src/routes/roster.js,
// which is the one that counts. `event` is a row off the API (it carries
// jboardAccess).
export function jboardDoor(role, event) {
	return role === 'jboard' && event?.jboardAccess === true
}

// Who flips that switch: officers, the treasurer and admins.
export function grantsJboardAccess(role) {
	return hasRole('officer', role) && role !== 'jboard' && canChange(role)
}

// The one case that isn't a rank check: the treasurer's own version of
// analytics. Admin gets it too since admin outranks treasurer — swap to
// `role === 'treasurer'` if it should be treasurer and nobody else.
export function isTreasurer(role) {
	return hasRole('treasurer', role)
}
