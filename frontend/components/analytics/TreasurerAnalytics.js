'use client'

import { useEffect, useState } from 'react'
import DashboardShell from '@/components/dashboards/DashboardShell'
import DuesCard from '@/components/analytics/DuesCard'
import CategoriesCard from '@/components/analytics/CategoriesCard'
import AcceptedPaymentsCard from '@/components/analytics/AcceptedPaymentsCard'
import PointsReset from '@/components/analytics/PointsReset'
import { ReceiptDialog as SubmitReceiptDialog, ReceiptsCard } from '@/components/analytics/OfficerAnalytics'
import { useCurrentUser, useJboardTeams, useRole } from '@/lib/session'
import { canChange, onTreasuryTeam } from '@/lib/roles'
import { useDismiss } from '@/lib/dismiss'
import {
	Card,
	CardNote,
	CardTitle,
	CategoryTag,
	BalanceCard,
	CheckIcon,
	CloseIcon,
	ColumnFilter,
	ConfirmDialog,
	Dialog,
	DialogActions,
	FIELD,
	GrantAmount,
	GrantTracker,
	Label,
	MonthStats,
	PageControls,
	PencilIcon,
	PlusIcon,
	ReceiptIcon,
	Select,
	SortHeader,
	StatusPill,
	SummaryCard,
	TrashIcon,
} from '@/components/analytics/parts'
import { finances as financesApi, yearTargets } from '@/lib/api'
import {
	ALL_YEARS,
	EXPENSE_CATEGORIES,
	GRANT_STATUSES,
	INCOME_CATEGORIES,
	REQUEST_STATUSES,
	categoryColor,
	categoryLabel,
	balanceSeries,
	forYear,
	hasHistoryBefore,
	openingBalance,
	previousYear,
	grantValue,
	grantYear,
	grantsInYear,
	inYear,
	money,
	monthStats,
	nextId,
	payoutText,
	prettyDate,
	schoolYear,
	statusLabel,
	sum,
	toExpenses,
	toGrants,
	toIncome,
	toRequests,
	toTargets,
	today,
	total,
	totalsByCategory,
	useFinanceCategories,
	yearFrom,
	yearLabel,
	yearsIn,
	yearEnd,
	yearStart,
} from '@/lib/finances'
import StoredImage from '@/components/StoredImage'
import { DateField } from '@/components/labs/DateTimeField'

// /analytics for the treasurer: the same books the officers read, plus every
// control for keeping them. Officers who aren't treasurer get OfficerAnalytics,
// which is this page with the pencils taken off.
//
// What only lives here:
//
//   the ledgers — income, expenses and grants, each row addable, editable and
//     deletable from the one card at the bottom. Every figure on the page is a
//     sum over these, so correcting a row moves the balance line, both
//     summaries and the three cards at the top with it.
//   the targets — the income goal and the spending budget, edited in place on
//     the summary cards they're measured against.
//   the queue — every officer's compensation requests, not just their own.
//     The treasurer (or admin) hands in their own receipts here too, on the
//     same card and form the officers' page has, and they land in this queue.
//     Approving says the club owes it; reimbursing says it's been paid, and
//     writes the expense row that says where the money went.
//   accepted payments — how members pay before they come: the platforms and
//     QR codes on a lab's or event's page and /vip (AcceptedPaymentsCard).
//   dues — who's paid for the year, marked here (DuesCard), and the VIP dues
//     members have sent in waiting under its "pending" filter; paying writes an
//     income row under 'dues'. (The non-member price for a lab or
//     members-only event isn't — each one sets its own, in its form.)
//   the years — the picker's last entry adds one, and a year with nothing in
//     it can be taken back off (YearsDialog).
//   export — the year's ledger as a CSV, from the button by the year picker.
//   the categories — what income and spending are filed under, added and
//     removed on the card at the bottom (CategoriesCard), bar the ones the app
//     files money under itself.
//
// J-board's treasury team gets this page too, to read: the grants (tracker and
// tab) and the income filed under 'sponsors' are theirs to add, edit and
// delete, and nothing else is — no expenses, targets, years, queue, dues or
// receipts of their own (onTreasuryTeam in lib/roles).
//
// Everything follows the year picker — the summaries, the balance line, the
// grant tracker and all three tabs of the books — and its "all years" shows
// the club's whole history. The dues card is the one thing that needs a
// single year, so "all years" leaves it off.
//
// The seeds are placeholders until this is talking to the API. Nothing here
// posts anywhere yet — it all lives in this page's state.

// ---- ledger ----------------------------------------------------------------

// One config per tab: the table's columns, what each one sorts on, what the
// funnel filters by, and what the add button says. Keeping the three shapes
// side by side is what stops the income table and the expense table drifting
// apart for no reason.
//
// `sortValue` is what a column compares on rather than what it draws — the
// category column shows a coloured dot and sorts on the name behind it, and
// the date column shows 'Jul 8, 2026' and sorts on '2026-07-08', which orders
// as plain text.
const categoryOptions = (categories) =>
	categories.map((category) => ({
		value: category.key,
		label: category.label,
		node: <CategoryTag category={category.label} color={category.color} />,
	}))

const LEDGERS = {
	income: {
		label: 'income',
		add: 'record income',
		noun: 'entry',
		empty: 'nothing banked this year',
		defaultSort: { key: 'date', dir: 'desc' },
		filter: {
			column: 'category',
			label: 'category',
			// a getter, so it's the categories as they are now — the
			// treasurer adds and removes them (CategoriesCard)
			get options() { return categoryOptions(INCOME_CATEGORIES) },
		},
		columns: [
			{
				key: 'date',
				label: 'date',
				nowrap: true,
				sortValue: (row) => row.date,
				cell: (row) => prettyDate(row.date),
				tone: 'muted',
			},
			{
				key: 'source',
				label: 'source',
				sortValue: (row) => row.source.toLowerCase(),
				cell: (row) => (
					<>
						{row.source}
						{/* an awarded grant's row is the grant itself — its pencil
						    opens the grant, and it changes from there */}
						{row.grantId && (
							<span className="
								block
								font-vietnam
								text-xs
								text-black/40
							">
								from the grant tracker
							</span>
						)}
					</>
				),
				tone: 'strong',
			},
			{
				key: 'category',
				label: 'category',
				sortValue: (row) => categoryLabel(row.category),
				cell: (row) => (
					<CategoryTag
						category={categoryLabel(row.category)}
						color={categoryColor(row.category)}
					/>
				),
			},
			{
				key: 'amount',
				label: 'amount',
				align: 'right',
				nowrap: true,
				sortValue: (row) => row.amount,
				cell: (row) => money(row.amount),
				tone: 'strong',
			},
		],
	},

	expenses: {
		label: 'expenses',
		add: 'record expense',
		noun: 'entry',
		empty: 'nothing spent this year',
		defaultSort: { key: 'date', dir: 'desc' },
		filter: {
			column: 'category',
			label: 'category',
			get options() { return categoryOptions(EXPENSE_CATEGORIES) },
		},
		columns: [
			{
				key: 'date',
				label: 'date',
				nowrap: true,
				sortValue: (row) => row.date,
				cell: (row) => prettyDate(row.date),
				tone: 'muted',
			},
			{
				key: 'title',
				label: 'what for',
				sortValue: (row) => row.title.toLowerCase(),
				cell: (row) => (
					<>
						{row.title}
						{/* a row that came from settling a receipt says so, because
						    deleting it is really unpicking someone's reimbursement */}
						{row.requestId && (
							<span className="
								block
								font-vietnam
								text-xs
								text-black/40
							">
								reimbursed to {row.who} · #{row.requestId}
							</span>
						)}
					</>
				),
				tone: 'strong',
			},
			{
				key: 'category',
				label: 'category',
				sortValue: (row) => categoryLabel(row.category),
				cell: (row) => (
					<CategoryTag
						category={categoryLabel(row.category)}
						color={categoryColor(row.category)}
					/>
				),
			},
			{
				key: 'amount',
				label: 'amount',
				align: 'right',
				nowrap: true,
				sortValue: (row) => row.amount,
				cell: (row) => money(row.amount),
				tone: 'strong',
			},
		],
	},

	grants: {
		label: 'grants',
		add: 'add grant',
		noun: 'application',
		empty: 'no applications yet',
		defaultSort: { key: 'due', dir: 'desc' },
		filter: {
			column: 'status',
			label: 'status',
			options: GRANT_STATUSES.map((status) => ({
				value: status,
				label: statusLabel(status),
				node: <StatusPill status={status} />,
			})),
		},
		columns: [
			{
				key: 'name',
				label: 'grant',
				sortValue: (row) => row.name.toLowerCase(),
				cell: (row) => row.name,
				tone: 'strong',
			},
			{
				key: 'org',
				label: 'from',
				sortValue: (row) => row.org.toLowerCase(),
				cell: (row) => row.org,
				tone: 'muted',
			},
			{
				key: 'due',
				label: 'deadline',
				nowrap: true,
				sortValue: (row) => row.due,
				cell: (row) => prettyDate(row.due),
				tone: 'muted',
			},
			{
				key: 'status',
				label: 'status',
				// by how far along it is, not alphabetically — 'awarded' above
				// 'drafting' says nothing anyone means by sorting on status
				sortValue: (row) => GRANT_STATUSES.indexOf(row.status),
				cell: (row) => <StatusPill status={row.status} />,
			},
			{
				key: 'amount',
				label: 'amount',
				align: 'right',
				nowrap: true,
				// the tracker's figure: what was granted, once it's awarded
				// a draft with no figure yet sorts as the smallest
				sortValue: (row) => (row.status === 'awarded' ? grantValue(row) : row.amount ?? -1),
				cell: (row) => <GrantAmount grant={row} />,
				tone: 'strong',
			},
		],
	},
}

function RowButton({ label, onClick, tone = 'plain', children }) {
	return (
		<button
			type="button"
			onClick={onClick}
			aria-label={label}
			title={label}
			className={`
				w-8
				h-8
				shrink-0
				inline-flex
				items-center
				justify-center
				rounded-full
				cursor-pointer
				transition-all
				duration-150
				ease-out
				hover:-translate-y-0.5
				hover:shadow-md
				hover:shadow-black/20
				active:translate-y-0
				active:shadow-none
				${tone === 'danger'
					? 'bg-salmon-lightest text-salmon-dark hover:bg-red hover:text-white'
					: 'bg-cream text-black/60 hover:text-black'}
			`}
		>
			{children}
		</button>
	)
}

// The books, as three tabs of the same table. Every row carries its own pencil
// and bin, because the whole point of this card is that the treasurer can put a
// number right without asking anyone.
//
// Sorting and filtering work the way they do on the roster — click a column to
// sort by it, click again to flip it, and the funnel narrows the table to the
// categories (or statuses) that are ticked. Both are view state and both belong
// to the tab that's open, so switching tabs starts them over.
//
// Started over in place, deliberately: this card stays mounted across a tab
// change. Remounting it — a `key={tab}` on the page — would reset the same two
// pieces of state, but it also hands the card the page's entrance animation
// again, so picking a tab makes the whole card drop out and rise back in as if
// the route had just opened. Swapping the table under a card that's already
// there is what the click actually is.
// `editable` says which rows get the pencil and bin — every one, unless it's
// the treasury team looking (see the page).
function LedgerCard({ tab, onTab, rows, year, onAdd, onEdit, onDelete, editable = () => true }) {
	const ledger = LEDGERS[tab]
	const [sort, setSort] = useState(ledger.defaultSort)
	const [picked, setPicked] = useState([])

	// Which tab the state above belongs to. Set during the render that notices
	// the tab has moved, which is React's own way of resetting state on a prop
	// change without a remount: it re-runs this render with the new values
	// before anything reaches the screen, so nothing draws the old sort against
	// the new table.
	const [sorted, setSorted] = useState(tab)
	if (sorted !== tab) {
		setSorted(tab)
		setSort(ledger.defaultSort)
		setPicked([])
	}

	// A second click on the sorted column flips it; a first click on any other
	// starts that one ascending.
	const sortBy = (key) =>
		setSort((previous) =>
			previous.key === key
				? { key, dir: previous.dir === 'asc' ? 'desc' : 'asc' }
				: { key, dir: 'asc' }
		)

	const column = ledger.columns.find((entry) => entry.key === sort.key) ?? ledger.columns[0]

	// Ties break on id so two rows with the same date (or the same amount) hold
	// a stable order instead of shuffling between renders.
	const visible = rows
		.filter((row) => picked.length === 0 || picked.includes(row[ledger.filter.column]))
		.slice()
		.sort((a, b) => {
			const left = column.sortValue(a)
			const right = column.sortValue(b)
			const order = typeof left === 'number'
				? left - right
				: String(left).localeCompare(String(right))
			return (sort.dir === 'asc' ? order : -order) || a.id - b.id
		})

	// The note counts what's on screen rather than what's on file, so a funnel
	// with something ticked reads as an answer: four lab entries, this much.
	const note = tab === 'grants'
		? `${visible.length} applications · ${money(sum(visible.filter((row) => row.status === 'awarded').map(grantValue)))} awarded of ${money(sum(visible.map((row) => row.amount ?? 0)), false)} applied for`
		: `${visible.length} entries · ${money(total(visible))} in ${yearLabel(year)}`

	return (
		<Card>
			<div className="
				flex
				flex-wrap
				items-center
				justify-between
				gap-4
			">
				<div>
					<CardTitle>the books</CardTitle>
					<CardNote>{note}</CardNote>
				</div>

				<div className="
					flex
					flex-wrap
					items-center
					gap-3
				">
					<div className="
						flex
						flex-wrap
						gap-2
					">
						{Object.entries(LEDGERS).map(([key, config]) => (
							<button
								key={key}
								type="button"
								onClick={() => onTab(key)}
								className={`
									rounded-full
									border
									px-4
									py-1.5
									font-vietnam
									text-sm
									cursor-pointer
									transition-all
									duration-200
									ease-out
									hover:-translate-y-0.5
									active:translate-y-0
									${key === tab
										? 'border-black bg-black text-cream'
										: 'border-black/25 bg-white text-black/70 hover:border-black/60'}
								`}
							>
								{config.label}
							</button>
						))}
					</div>

					<ColumnFilter
						label={ledger.filter.label}
						options={ledger.filter.options}
						picked={picked}
						onChange={setPicked}
					/>

					{onAdd && <button
						type="button"
						onClick={onAdd}
						className="
							group
							flex
							items-center
							gap-1.5
							rounded-[10px]
							bg-salmon
							pl-3
							pr-5
							h-10
							font-vietnam
							font-semibold
							text-sm
							text-white
							cursor-pointer
							transition-all
							duration-200
							ease-out
							hover:-translate-y-0.5
							hover:shadow-lg
							hover:shadow-black/20
							active:translate-y-0
							active:shadow-none
						"
					>
						<PlusIcon className="
							w-4
							h-4
							transition-transform
							duration-200
							ease-out
							group-hover:rotate-90
						" />
						{ledger.add}
					</button>}
				</div>
			</div>

			<div className="
				mt-5
				max-h-[460px]
				overflow-auto
			">
				<table className="
					w-full
					min-w-[720px]
					border-collapse
				">
					<thead className="
						sticky
						top-0
						bg-white
					">
						<tr className="border-b border-black/10">
							{ledger.columns.map((heading) => (
								<SortHeader
									key={heading.key}
									label={heading.label}
									column={heading.key}
									sort={sort}
									onSort={sortBy}
									align={heading.align}
								/>
							))}
							<th scope="col" className="w-24 px-2 py-3">
								<span className="sr-only">actions</span>
							</th>
						</tr>
					</thead>

					<tbody>
						{visible.map((row) => (
							<tr
								key={row.id}
								className="
									group
									border-b
									border-black/[0.07]
									last:border-b-0
									transition-colors
									duration-150
									ease-out
									hover:bg-cream
								"
							>
								{ledger.columns.map((column) => (
									<td
										key={column.key}
										className={`
											px-2
											py-3
											font-vietnam
											text-sm
											${column.align === 'right' ? 'text-right' : 'text-left'}
											${column.nowrap ? 'whitespace-nowrap' : ''}
											${column.tone === 'strong' ? 'font-semibold text-black' : ''}
											${column.tone === 'muted' ? 'text-black/70' : ''}
											${column.tone ? '' : 'text-black'}
											${column.align === 'right' ? 'tabular-nums' : ''}
										`}
									>
										{column.cell(row)}
									</td>
								))}

								<td className="px-2 py-3">
									<div className="
										flex
										items-center
										justify-end
										gap-2
									">
										{onEdit && editable(row) && (
											<RowButton label={row.grantId ? 'Edit the grant' : 'Edit'} onClick={() => onEdit(row)}>
												<PencilIcon className="w-4 h-4" />
											</RowButton>
										)}
										{/* a grant's row goes when the grant is un-awarded or
										    deleted, from the tracker — not from here */}
										{onDelete && !row.grantId && editable(row) && (
											<RowButton label="Delete" tone="danger" onClick={() => onDelete(row)}>
												<TrashIcon className="w-4 h-4" />
											</RowButton>
										)}
									</div>
								</td>
							</tr>
						))}

						{visible.length === 0 && (
							<tr>
								<td
									colSpan={ledger.columns.length + 1}
									className="
										px-4
										py-12
										text-center
										font-vietnam
										text-sm
										text-black/45
									"
								>
									{picked.length > 0
										? `nothing filed under that ${ledger.filter.label}`
										: ledger.empty}
								</td>
							</tr>
						)}
					</tbody>
				</table>
			</div>
		</Card>
	)
}

// ---- ledger dialogs --------------------------------------------------------

// Income and expenses are the same four fields under different names, so
// they're the same form. `entry` null means adding; anything else is the row
// being corrected, and the form opens on what it currently says. `only` narrows
// the categories offered — the treasury team's copy is sponsors alone.
function EntryDialog({ kind, entry, only, onClose, onSave }) {
	const { closing, dismiss } = useDismiss()
	const close = () => dismiss(onClose)

	const income = kind === 'income'
	const categories = only ?? (income ? INCOME_CATEGORIES : EXPENSE_CATEGORIES)
	const field = income ? 'source' : 'title'

	const [form, setForm] = useState({
		date: entry?.date ?? today(),
		description: entry?.[field] ?? '',
		category: entry?.category ?? categories[0].key,
		amount: entry ? String(entry.amount) : '',
	})

	const set = (key) => (event) =>
		setForm((previous) => ({ ...previous, [key]: event.target.value }))

	const amount = Number(form.amount)
	const ready =
		form.description.trim() !== '' &&
		form.date !== '' &&
		form.amount !== '' &&
		Number.isFinite(amount) &&
		amount > 0

	const submit = (event) => {
		event.preventDefault()
		if (!ready) return
		dismiss(() =>
			onSave({
				date: form.date,
				[field]: form.description.trim(),
				category: form.category,
				amount,
			})
		)
	}

	return (
		<Dialog
			title={entry
				? `edit ${income ? 'income' : 'expense'}`
				: `record ${income ? 'income' : 'expense'}`}
			note={income
				? 'Goes straight into the income summary and the balance line.'
				: 'Goes straight into the expense summary and the balance line.'}
			onClose={close}
			onSubmit={submit}
			closing={closing}
		>
			<div className="
				mt-6
				flex
				flex-col
				gap-4
			">
				<label className="block">
					<Label>{income ? 'source' : 'what for'}</Label>
					<input
						type="text"
						value={form.description}
						onChange={set('description')}
						placeholder={income ? 'Fall dues, first wave' : 'Bath bomb lab supplies'}
						className={FIELD}
					/>
				</label>

				<div className="
					grid
					grid-cols-1
					sm:grid-cols-2
					gap-4
				">
					<label className="block">
						<Label>category</Label>
						<select
							value={form.category}
							onChange={set('category')}
							className={`${FIELD} cursor-pointer`}
						>
							{categories.map((category) => (
								<option key={category.key} value={category.key}>
									{category.label}
								</option>
							))}
						</select>
					</label>

					<label className="block">
						<Label>date</Label>
						<DateField
							roomy
							value={form.date}
							onChange={(date) => setForm((previous) => ({ ...previous, date }))}
							className={FIELD}
						/>
					</label>
				</div>

				<label className="block">
					<Label>amount</Label>
					<div className="relative">
						<span className="
							pointer-events-none
							absolute
							left-4
							top-1/2
							-translate-y-1/2
							font-vietnam
							text-sm
							text-black/45
						">
							$
						</span>
						<input
							type="number"
							min="0"
							step="0.01"
							value={form.amount}
							onChange={set('amount')}
							placeholder="0.00"
							className={`${FIELD} pl-8 tabular-nums`}
						/>
					</div>
				</label>
			</div>

			<DialogActions
				onCancel={close}
				submitLabel={entry ? 'save changes' : 'record it'}
				ready={ready}
			/>
		</Dialog>
	)
}

// A grant is tracked from before it's sent, so `amount` is what was asked for
// and the status is what says whether the club ever saw it. Only 'awarded' ones
// count toward money in hand — and the deposit itself is a separate income row,
// because the cheque and the decision don't arrive on the same day.
function GrantDialog({ grant, onClose, onSave }) {
	const { closing, dismiss } = useDismiss()
	const close = () => dismiss(onClose)

	const [form, setForm] = useState({
		name: grant?.name ?? '',
		org: grant?.org ?? '',
		amount: grant?.amount != null ? String(grant.amount) : '',
		awarded: grant?.awarded != null ? String(grant.awarded) : '',
		status: grant?.status ?? GRANT_STATUSES[0],
		due: grant?.due ?? today(),
	})

	const set = (key) => (event) =>
		setForm((previous) => ({ ...previous, [key]: event.target.value }))

	// what was asked for — a draft can leave it blank until it's known (it's
	// on the tracker for its deadline); anything past drafting has to say
	const isDraft = form.status === 'drafting'
	const amount = form.amount === '' ? null : Number(form.amount)
	const amountOk = amount === null ? isDraft : Number.isFinite(amount) && amount > 0
	// what was actually granted — only asked for once it's awarded, and
	// optional even then (blank = the amount asked for, until it's known)
	const isAwarded = form.status === 'awarded'
	const awarded = form.awarded === '' ? null : Number(form.awarded)
	const awardedOk = !isAwarded || awarded === null || (Number.isFinite(awarded) && awarded > 0)
	const ready =
		form.name.trim() !== '' &&
		form.org.trim() !== '' &&
		form.due !== '' &&
		amountOk &&
		awardedOk

	const submit = (event) => {
		event.preventDefault()
		if (!ready) return
		dismiss(() =>
			onSave({
				name: form.name.trim(),
				org: form.org.trim(),
				amount,
				awarded: isAwarded ? awarded : null,
				status: form.status,
				due: form.due,
			})
		)
	}

	return (
		<Dialog
			title={grant ? 'edit grant' : 'add a grant'}
			note="Marking it awarded puts it in income by itself, for the amount granted."
			onClose={close}
			onSubmit={submit}
			closing={closing}
		>
			<div className="
				mt-6
				flex
				flex-col
				gap-4
			">
				<label className="block">
					<Label>grant</Label>
					<input
						type="text"
						value={form.name}
						onChange={set('name')}
						placeholder="STEM Outreach Mini-Grant"
						className={FIELD}
					/>
				</label>

				<label className="block">
					<Label>from</Label>
					<input
						type="text"
						value={form.org}
						onChange={set('org')}
						placeholder="College of Sciences"
						className={FIELD}
					/>
				</label>

				<div className="
					grid
					grid-cols-1
					sm:grid-cols-2
					gap-4
				">
					<label className="block">
						<Label>status</Label>
						<select
							value={form.status}
							onChange={set('status')}
							className={`${FIELD} cursor-pointer`}
						>
							{GRANT_STATUSES.map((status) => (
								<option key={status} value={status}>
									{statusLabel(status)}
								</option>
							))}
						</select>
					</label>

					<label className="block">
						<Label>deadline</Label>
						<DateField
							roomy
							value={form.due}
							onChange={(due) => setForm((previous) => ({ ...previous, due }))}
							className={FIELD}
						/>
					</label>
				</div>

				<label className="block">
					<Label>amount asked for</Label>
					<div className="relative">
						<span className="
							pointer-events-none
							absolute
							left-4
							top-1/2
							-translate-y-1/2
							font-vietnam
							text-sm
							text-black/45
						">
							$
						</span>
						<input
							type="number"
							min="0"
							step="50"
							value={form.amount}
							onChange={set('amount')}
							placeholder={isDraft ? 'not sure yet' : '0.00'}
							className={`${FIELD} pl-8 tabular-nums`}
						/>
					</div>
				</label>

				{isAwarded && (
					<label className="block">
						<Label>amount granted</Label>
						<div className="relative">
							<span className="
								pointer-events-none
								absolute
								left-4
								top-1/2
								-translate-y-1/2
								font-vietnam
								text-sm
								text-black/45
							">
								$
							</span>
							<input
								type="number"
								min="0"
								step="50"
								value={form.awarded}
								onChange={set('awarded')}
								placeholder={form.amount || '0.00'}
								className={`${FIELD} pl-8 tabular-nums`}
							/>
						</div>
					</label>
				)}
			</div>

			<DialogActions
				onCancel={close}
				submitLabel={grant ? 'save changes' : 'add grant'}
				ready={ready}
			/>
		</Dialog>
	)
}

// ---- the queue -------------------------------------------------------------

// The receipt itself, opened off any row in the queue: the photo that was handed
// in, what it was bought for, and where the request has got to. Read only —
// approving, denying and reimbursing stay on the row, and this is what someone
// reads before pressing one of them.
//
// Every request opens, photo or not. Nothing attached is itself something the
// treasurer needs to know — it's grounds for sending one back — so the dialog
// says so in place of the image rather than refusing to open. Its own component
// rather than inline in the page so it can hold the closing state its exit
// animation needs.
function ReceiptDialog({ request, onClose }) {
	const { closing, dismiss } = useDismiss()

	return (
		<Dialog
			title={request.what}
			note={`${request.who} · ${prettyDate(request.date)} · ${money(request.amount)}`}
			onClose={() => dismiss(onClose)}
			closing={closing}
			width="max-w-[520px]"
		>
			{request.image
				? <StoredImage
					src={request.image.preview}
					alt={`Receipt for ${request.what}`}
					className="
						mt-6
						w-full
						rounded-[12px]
					"
				/>
				: <div className="
					mt-6
					flex
					flex-col
					items-center
					justify-center
					gap-3
					rounded-[12px]
					border
					border-dashed
					border-black/25
					bg-white
					py-12
				">
					<ReceiptIcon className="w-8 h-8 text-black/25" />
					<p className="
						font-vietnam
						text-sm
						text-black/45
					">
						no photo attached
					</p>
				</div>}

			<div className="
				mt-6
				flex
				flex-col
				gap-5
			">
				<div className="
					flex
					flex-wrap
					items-start
					justify-between
					gap-4
				">
					<div>
						<Label>category</Label>
						<CategoryTag
							category={categoryLabel(request.category)}
							color={categoryColor(request.category)}
						/>
					</div>
					<div>
						<Label>status</Label>
						<StatusPill status={request.status} />
					</div>
				</div>

				{request.payoutMethod && (
					<div>
						<Label>pay them back by</Label>
						<p className="
							font-vietnam
							font-semibold
							text-sm
							text-black
							select-all
						">
							{payoutText(request)}
						</p>
					</div>
				)}

				<div>
					<Label>what it was for</Label>
					<p className="
						font-vietnam
						text-sm
						text-black/75
					">
						{request.reason || 'nothing written'}
					</p>
				</div>

				{/* the objection, when there is one, and the one before it on a
				    request that's already been round once */}
				{request.denialReason && (
					<div className="
						rounded-[12px]
						bg-salmon-lightest
						px-5
						py-4
					">
						<p className="
							font-vietnam
							text-[11px]
							uppercase
							tracking-[0.12em]
							text-salmon-dark
						">
							why you sent it back
						</p>
						<p className="
							mt-1.5
							font-vietnam
							text-sm
							text-black/75
						">
							{request.denialReason}
						</p>
					</div>
				)}

				{request.previousDenial && (
					<div className="
						rounded-[12px]
						bg-yellow-light
						px-5
						py-4
					">
						<p className="
							font-vietnam
							text-[11px]
							uppercase
							tracking-[0.12em]
							text-yellow-dark
						">
							sent back once before
						</p>
						<p className="
							mt-1.5
							font-vietnam
							text-sm
							text-black/75
						">
							{request.previousDenial}
						</p>
					</div>
				)}
			</div>
		</Dialog>
	)
}

// Turning someone down costs them their own money, so it can't be done with one
// click and no explanation: the reason is required, it's what the officer sees
// on their own page, and it's what they'd have to answer when they send it back.
function DenyDialog({ request, onClose, onSave }) {
	const { closing, dismiss } = useDismiss()
	const close = () => dismiss(onClose)

	const [reason, setReason] = useState('')
	const ready = reason.trim() !== ''

	const submit = (event) => {
		event.preventDefault()
		if (!ready) return
		dismiss(() => onSave(reason.trim()))
	}

	return (
		<Dialog
			title="deny this request?"
			note={`${request.who} · ${request.what} · ${money(request.amount)}`}
			onClose={close}
			onSubmit={submit}
			closing={closing}
			width="max-w-[520px]"
		>
			<div className="mt-6">
				<label className="block">
					<Label>why</Label>
					<textarea
						value={reason}
						onChange={(event) => setReason(event.target.value)}
						rows={4}
						autoFocus
						placeholder="What's wrong with it, and what would make it right."
						className={`${FIELD} resize-none`}
					/>
				</label>

				<p className="
					mt-3
					font-vietnam
					text-sm
					text-black/50
				">
					They see this on their own analytics page, and can fix what you&apos;ve
					asked about and send it back to you.
				</p>
			</div>

			<DialogActions
				onCancel={close}
				submitLabel="deny it"
				ready={ready}
				tint="bg-red"
			/>
		</Dialog>
	)
}

// a curl back on itself — the queue's "undo"
function UndoIcon({ className = '' }) {
	return (
		<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
			<path d="M9 14L4 9l5-5" />
			<path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />
		</svg>
	)
}

function QueueAction({ label, tint, onClick, children }) {
	return (
		<button
			type="button"
			onClick={onClick}
			className={`
				inline-flex
				items-center
				gap-1
				rounded-full
				pl-2
				pr-3
				py-1.5
				font-vietnam
				font-semibold
				text-[11px]
				whitespace-nowrap
				cursor-pointer
				transition-all
				duration-200
				ease-out
				hover:-translate-y-0.5
				hover:shadow-lg
				hover:shadow-black/20
				active:translate-y-0
				active:shadow-none
				${tint}
			`}
		>
			{children}
			{label}
		</button>
	)
}

// Every officer's receipts, and the two decisions that move one along:
// approving says the club agrees it owes the money, reimbursing says it's been
// handed back — and that second one is what writes the expense row. `onUndo`
// takes the last one back a step (reimbursed to approved, approved to
// pending), and emails the officer when a payout's taken back.
function RequestQueue({ requests, filter, onFilter, onApprove, onDeny, onReimburse, onUndo, onView }) {
	const rows = filter === 'all'
		? requests
		: requests.filter((request) => request.status === filter)

	const waiting = requests.filter((request) => request.status === 'pending')
	const owed = sum(
		requests
			.filter((request) => request.status === 'pending' || request.status === 'approved')
			.map((request) => request.amount)
	)

	return (
		<Card>
			<div className="
				flex
				flex-wrap
				items-center
				justify-between
				gap-4
			">
				<div>
					<CardTitle>compensation requests</CardTitle>
					<CardNote>
						{waiting.length} waiting on you · {money(owed)} to settle
					</CardNote>
				</div>

				<div className="
					flex
					flex-wrap
					gap-2
				">
					{['all', ...REQUEST_STATUSES].map((status) => (
						<button
							key={status}
							type="button"
							onClick={() => onFilter(status)}
							className={`
								rounded-full
								border
								px-4
								py-1.5
								font-vietnam
								text-sm
								cursor-pointer
								transition-all
								duration-200
								ease-out
								hover:-translate-y-0.5
								active:translate-y-0
								${status === filter
									? 'border-black bg-black text-cream'
									: 'border-black/25 bg-white text-black/70 hover:border-black/60'}
							`}
						>
							{status}
						</button>
					))}
				</div>
			</div>

			<div className="
				mt-5
				overflow-x-auto
			">
				{/* fixed columns: what someone bought can be a sentence long, and left
				    to size itself it pushes the buttons off the end of the card. The
				    widths are what let the request cell truncate instead. Every column
				    but the request is sized to what it holds, so any room the card
				    gains goes to the titles */}
				<table className="
					w-full
					min-w-[760px]
					table-fixed
					border-collapse
				">
					<colgroup>
						<col />
						<col className="w-[110px]" />
						<col className="w-[110px]" />
						<col className="w-[88px]" />
						<col className="w-[86px]" />
						<col className="w-[170px]" />
					</colgroup>
					<thead>
						<tr className="border-b border-black/10">
							{['request', 'officer', 'date', 'amount', 'status', ''].map((heading, index) => (
								<th
									key={heading || 'actions'}
									scope="col"
									className={`
										px-2
										py-3
										font-vietnam
										font-bold
										text-[12px]
										uppercase
										tracking-[0.08em]
										text-black
										whitespace-nowrap
										${index === 3 ? 'text-right' : 'text-left'}
									`}
								>
									{heading}
								</th>
							))}
						</tr>
					</thead>

					<tbody>
						{rows.map((request) => (
							<tr
								key={request.id}
								className="
									border-b
									border-black/[0.07]
									last:border-b-0
									transition-colors
									duration-150
									ease-out
									hover:bg-cream
								"
							>
								<td className="px-2 py-3">
									<div className="
										flex
										items-center
										gap-3
									">
										{/* the photo is the evidence, and it opens the receipt.
										    So does a row with nothing attached: that the photo is
										    missing is itself worth being able to look at */}
										<button
											type="button"
											onClick={() => onView(request)}
											aria-label="View receipt"
											title="View receipt"
											className="
												w-10
												h-10
												shrink-0
												flex
												items-center
												justify-center
												overflow-hidden
												rounded-[8px]
												bg-cream
												cursor-pointer
												transition-transform
												duration-200
												ease-out
												hover:-translate-y-0.5
											"
										>
											{request.image
												? <StoredImage
													src={request.image.preview}
													alt=""
													className="
														w-full
														h-full
														object-cover
													"
												/>
												: <ReceiptIcon className="w-5 h-5 text-black/30" />}
										</button>

										<div className="
											min-w-0
											flex-1
										">
											{/* only the title gives way when the column is
											    narrow — the number and the "resent" tag stay
											    whole after it, rather than being cut off with it */}
											<div className="
												flex
												items-center
												gap-2
												min-w-0
											">
												<p className="
													min-w-0
													font-vietnam
													font-semibold
													text-sm
													text-black
													truncate
												">
													{request.what}
												</p>
												<span className="
													shrink-0
													font-vietnam
													text-xs
													text-black/35
													tabular-nums
												">
													#{request.id}
												</span>
												{/* one that's been round once already, so the same
												    objection doesn't get raised twice */}
												{request.previousDenial && (
													<span
														title={`previously denied: ${request.previousDenial}`}
														className="
															shrink-0
															rounded-full
															bg-yellow-light
															px-2
															py-0.5
															font-vietnam
															font-semibold
															text-[10px]
															uppercase
															tracking-[0.08em]
															text-yellow-dark
														"
													>
														resent
													</span>
												)}
											</div>

											{/* once it's been turned down, the reason is the thing
											    worth reading on the row */}
											<p
												title={request.denialReason ?? request.reason}
												className={`
													font-vietnam
													text-xs
													truncate
													${request.denialReason ? 'text-salmon-dark' : 'text-black/45'}
												`}
											>
												{request.denialReason
													? `denied · ${request.denialReason}`
													: `${categoryLabel(request.category)}${request.reason ? ` · ${request.reason}` : ''}`}
											</p>
										</div>
									</div>
								</td>

								{/* who, and where their money goes back to */}
								<td className="
									px-2
									py-3
									font-vietnam
									text-sm
									text-black/70
								">
									<p className="truncate">{request.who}</p>
									{request.payoutMethod && (
										<p
											title={payoutText(request)}
											className="
												truncate
												text-xs
												text-black/45
											"
										>
											{payoutText(request)}
										</p>
									)}
								</td>

								<td className="
									px-2
									py-3
									font-vietnam
									text-sm
									text-black/70
									whitespace-nowrap
								">
									{prettyDate(request.date)}
								</td>

								<td className="
									px-2
									py-3
									font-vietnam
									font-semibold
									text-sm
									text-black
									tabular-nums
									text-right
									whitespace-nowrap
								">
									{money(request.amount)}
								</td>

								<td className="px-2 py-3">
									<StatusPill status={request.status} bare />
								</td>

								{/* what's offered follows the status, so nothing here can be
								    clicked into a state it shouldn't reach. Nothing for
								    reading it: the thumbnail at the head of the row is
								    already the way into the receipt */}
								<td className="px-2 py-3">
									<div className="
										flex
										items-center
										justify-end
										gap-1.5
									">
										{onApprove && request.status === 'pending' && (
											<>
												<QueueAction
													label="approve"
													tint="bg-blue-light text-blue-med"
													onClick={() => onApprove(request)}
												>
													<CheckIcon className="w-3 h-3" />
												</QueueAction>
												<QueueAction
													label="deny"
													tint="bg-salmon-lightest text-salmon-dark"
													onClick={() => onDeny(request)}
												>
													<CloseIcon className="w-3 h-3" />
												</QueueAction>
											</>
										)}

										{/* one step on at a time: once it's approved, denying it
										    means undoing the approval first */}
										{onReimburse && request.status === 'approved' && (
											<QueueAction
												label="reimburse"
												tint="bg-green text-green-dark"
												onClick={() => onReimburse(request)}
											>
												<CheckIcon className="w-3 h-3" />
											</QueueAction>
										)}

										{/* plain text, not a pill — it's the quiet way back */}
										{onUndo && (request.status === 'approved' || request.status === 'reimbursed') && (
											<button
												type="button"
												onClick={() => onUndo(request)}
												className="
													inline-flex
													items-center
													gap-0.5
													px-1
													font-vietnam
													text-[11px]
													text-black/45
													whitespace-nowrap
													cursor-pointer
													transition-colors
													duration-150
													ease-out
													hover:text-black
													hover:underline
												"
											>
												<UndoIcon className="w-3 h-3" />
												undo
											</button>
										)}

										{(request.status === 'denied' || (request.status === 'reimbursed' && !onUndo)) && (
											<span className="
												font-vietnam
												text-xs
												text-black/35
												whitespace-nowrap
											">
												settled
											</span>
										)}
									</div>
								</td>
							</tr>
						))}

						{rows.length === 0 && (
							<tr>
								<td
									colSpan={6}
									className="
										px-4
										py-12
										text-center
										font-vietnam
										text-sm
										text-black/45
									"
								>
									no {filter} requests
								</td>
							</tr>
						)}
					</tbody>
				</table>
			</div>
		</Card>
	)
}

// ---- years -----------------------------------------------------------------

// What the year picker's last entry opens: add a school year before anything
// has been filed in it (it's where its dues and targets get set), or take one
// off that was added by mistake. Only a year with nothing in its ledger can
// go, and never the one we're in — a year with rows in it comes back on its
// own anyway, since the picker reads its years off the ledger too.
function YearsDialog({ years, current, contentsOf, onAdd, onRemove, onClose }) {
	const { closing, dismiss } = useDismiss()
	const close = () => dismiss(onClose)

	// the start of the year after the newest one there is
	const [start, setStart] = useState(() => String(Number(years[0].slice(0, 4)) + 1))
	const entry = /^\d{4}$/.test(start) ? yearFrom(start) : null
	const ready = entry !== null && !years.includes(entry)

	const submit = (event) => {
		event.preventDefault()
		if (!ready) return
		onAdd(entry)
		setStart(String(Number(start) + 1))
	}

	return (
		<Dialog
			title="school years"
			note="Add a year to set its dues and targets before any money lands in it."
			onClose={close}
			onSubmit={submit}
			closing={closing}
			width="max-w-[440px]"
		>
			<div className="
				mt-6
				flex
				items-end
				gap-3
			">
				<label className="
					block
					flex-1
				">
					<Label>starts in</Label>
					<input
						type="number"
						min="2000"
						max="2099"
						step="1"
						value={start}
						onChange={(event) => setStart(event.target.value)}
						aria-label="The year it starts in (August)"
						className={`${FIELD} tabular-nums`}
					/>
				</label>
				<button
					type="submit"
					disabled={!ready}
					className={`
						shrink-0
						h-[42px]
						rounded-full
						px-5
						font-vietnam
						font-semibold
						text-sm
						transition-all
						duration-200
						ease-out
						${ready
							? 'bg-salmon text-white cursor-pointer hover:-translate-y-0.5 hover:shadow-lg hover:shadow-black/20'
							: 'bg-black/10 text-black/40 cursor-not-allowed'}
					`}
				>
					{entry ? `add ${entry}` : 'add'}
				</button>
			</div>

			<ul className="
				mt-6
				divide-y
				divide-black/10
			">
				{years.map((year) => (
					<li
						key={year}
						className="
							flex
							items-center
							justify-between
							gap-3
							py-2.5
						"
					>
						<span className="
							shrink-0
							whitespace-nowrap
							font-vietnam
							font-semibold
							text-sm
							text-black
							tabular-nums
						">
							{year}
							{year === current && (
								<span className="
									ml-2
									font-normal
									text-xs
									text-black/45
								">
									this year
								</span>
							)}
						</span>
						{contentsOf(year).length === 0 ? (
							<RowButton label={`Remove ${year}`} tone="danger" onClick={() => onRemove(year)}>
								<TrashIcon className="w-4 h-4" />
							</RowButton>
						) : (
							// what's in it — the reason there's no bin
							<span className="
								min-w-0
								font-vietnam
								text-xs
								text-black/35
								text-right
							">
								{year === current ? '' : contentsOf(year).join(' · ')}
							</span>
						)}
					</li>
				))}
			</ul>
		</Dialog>
	)
}

// ---- page ------------------------------------------------------------------

// all the treasury team can file income under
const sponsors = () => INCOME_CATEGORIES.filter((category) => category.key === 'sponsors')

export default function TreasurerAnalytics() {
	// The advisor gets this page — every ledger, the whole queue, dues — with
	// every control for keeping the books taken off: no adding, editing,
	// deleting, settling, targets or years (canChange). The CSV still exports.
	//
	// J-board's treasury team gets the same read-only page, except that the
	// grants and the sponsorship income are theirs to keep (`treasury`).
	const role = useRole()
	const treasury = onTreasuryTeam(role, useJboardTeams())
	const changes = canChange(role) && !treasury
	const keepsGrants = changes || treasury
	const [income, setIncome] = useState([])
	const [expenses, setExpenses] = useState([])
	const [grants, setGrants] = useState([])
	const [requests, setRequests] = useState([])
	// the donuts' slices and the forms' lists, as the server has them
	const { categories, reload: reloadCategories } = useFinanceCategories()

	const [goals, setGoals] = useState({})
	const [budgets, setBudgets] = useState({})
	// the years the treasurer has added — see yearsIn
	const [addedYears, setAddedYears] = useState([])
	// what the server found in each of those years (see toTargets)
	const [yearContents, setYearContents] = useState({})
	const [editingYears, setEditingYears] = useState(false)

	// null until the books have loaded and can say which year to open on.
	const [year, setYear] = useState(null)

	const [tab, setTab] = useState('income')
	// the ledger rows that get a pencil and bin: all of them for the
	// treasurer; for the treasury team, the grants and the sponsorships (an
	// awarded grant's income row edits as its grant)
	const editable = (row) =>
		changes || (treasury && (tab === 'grants' || (tab === 'income' && (row.grantId || row.category === 'sponsors'))))
	// null = closed. Otherwise the kind being worked on and the row it's opened
	// against — `row` null means adding a new one.
	const [editing, setEditing] = useState(null)
	const [deleting, setDeleting] = useState(null)
	// the request being turned down, held while its reason is written
	const [denying, setDenying] = useState(null)
	const [queueFilter, setQueueFilter] = useState('all')
	// the request being read rather than acted on
	const [viewing, setViewing] = useState(null)
	// their own receipt form: null = closed, { request } = new (null) or one
	// being sent back; and one of their own being taken back
	const [composing, setComposing] = useState(null)
	const [revoking, setRevoking] = useState(null)
	const currentUser = useCurrentUser()
	const [error, setError] = useState(null)
	const [exporting, setExporting] = useState(false)
	// bumped when something outside the dues card changes a payment (deleting
	// its ledger row), which remounts the card so it re-reads
	const [duesVersion, setDuesVersion] = useState(0)

	// Every figure on this page is a sum over these four lists, so a write that
	// could move more than one of them reloads the lot rather than trying to
	// patch each shape by hand. Settling a receipt is exactly that case: it
	// changes the queue AND writes a ledger row, by trigger, inside Postgres.
	const load = () =>
		Promise.all([
			financesApi.transactions(),
			financesApi.grants(),
			financesApi.allRequests(),
			yearTargets.list(),
		]).then(([transactions, grantRows, requestRows, targets]) => {
			const ledgerIn = toIncome(transactions)
			const ledgerOut = toExpenses(transactions)
			setIncome(ledgerIn)
			setExpenses(ledgerOut)
			setGrants(toGrants(grantRows))
			setRequests(toRequests(requestRows))

			const { goals, budgets, contents, years } = toTargets(targets)
			setGoals(goals)
			setBudgets(budgets)
			setAddedYears(years)
			setYearContents(contents)
		})

	useEffect(() => {
		load().catch((err) => setError(err.message))
	}, [])

	// opens on the year we're in; the picker has the rest
	// every year with something in it — a grant due or awarded in one brings
	// it along like a ledger row does
	const years = yearsIn([...income, ...expenses], [...addedYears, ...grants.map(grantYear)])
	const shownYear = year ?? schoolYear(today())
	const allYears = shownYear === ALL_YEARS

	// A year can come off the picker only when there's nothing in it at all,
	// and never the one we're in. What's in it is the server's answer (it
	// knows about dues and receipts too, and refuses the delete itself); the
	// ledger and grants on screen are checked as well, in case one has been
	// added since that answer came back. [] = empty.
	const current = schoolYear(today())
	const contentsOf = (entry) => {
		if (yearContents[entry]?.length) return yearContents[entry]
		const reasons = []
		if (entry === current) reasons.push('it’s this year')
		const entries = [...income, ...expenses].filter((row) => schoolYear(row.date) === entry).length
		if (entries) reasons.push(`${entries} ledger ${entries === 1 ? 'entry' : 'entries'}`)
		const inYearGrants = grantsInYear(grants, entry).length
		if (inYearGrants) reasons.push(`${inYearGrants} ${inYearGrants === 1 ? 'grant' : 'grants'}`)
		// a year that's only in the picker because of what's filed in it has
		// no targets row to delete
		if (!reasons.length && !addedYears.includes(entry)) reasons.push('nothing to remove')
		return reasons
	}

	// Adding a year is giving it a targets row (zeros until they're set on
	// the summary cards); taking one off is deleting that row.
	const addYear = async (entry) => {
		setError(null)
		try {
			await yearTargets.set(entry, { incomeGoal: 0 })
			await load()
			setYear(entry)
		} catch (err) {
			setError(err.message)
		}
	}

	const removeYear = async (entry) => {
		setError(null)
		try {
			await yearTargets.remove(entry)
			await load()
			if (shownYear === entry) setYear(current)
		} catch (err) {
			setError(err.message)
		}
	}

	// how many ledger rows and receipts are filed under a category — any at all
	// and it can't come off (CategoriesCard)
	const filedUnder = (key) =>
		[...income, ...expenses, ...requests].filter((entry) => entry.category === key).length

	const yearIncome = inYear(income, shownYear)
	const yearExpenses = inYear(expenses, shownYear)
	// an awarded grant by the year its income landed in, the rest by the year
	// they're due — so the tracker's awarded total is the summary's grants
	const yearGrants = grantsInYear(grants, shownYear)
	const stats = monthStats(income, expenses)

	const rows = tab === 'grants'
		? yearGrants
		: tab === 'income' ? yearIncome : yearExpenses

	// One dialog serves three tables, so this is where the form's fields become
	// whichever body that endpoint wants.
	const save = async (values) => {
		const { kind, row } = editing
		setEditing(null)
		setError(null)

		try {
			if (kind === 'grants') {
				const body = {
					name: values.name,
					org: values.org,
					amountRequested: values.amount,
					amountAwarded: values.awarded,
					status: values.status,
					deadline: values.due,
				}
				const saved = row
					? await financesApi.updateGrant(row.id, body)
					: await financesApi.createGrant(body)
				const [mapped] = toGrants([saved])
				setGrants((previous) =>
					row
						? previous.map((entry) => (entry.id === row.id ? mapped : entry))
						: [...previous, mapped]
				)
				// awarding one (or un-awarding it) writes or takes back its
				// income row inside Postgres, so the ledger is re-read
				await load()
				return
			}

			// income and expenses are the same table under two names — the form
			// calls the description `source` on one and `title` on the other
			const type = kind === 'income' ? 'income' : 'expense'
			const body = {
				type,
				source: values.source ?? values.title,
				amount: values.amount,
				category: values.category,
				date: values.date,
			}
			const saved = row
				? await financesApi.updateTransaction(row.id, body)
				: await financesApi.createTransaction(body)

			const map = type === 'income' ? toIncome : toExpenses
			const [mapped] = map([saved])
			const setList = type === 'income' ? setIncome : setExpenses
			setList((previous) =>
				row
					? previous.map((entry) => (entry.id === row.id ? mapped : entry))
					: [...previous, mapped]
			)

			// a row dated outside the year on screen would save and then vanish,
			// so the page follows it to the year it landed in
			if (values.date && !allYears && schoolYear(values.date) !== shownYear) {
				setYear(schoolYear(values.date))
			}
		} catch (err) {
			setError(err.message)
		}
	}

	const remove = async () => {
		const { kind, row } = deleting
		setDeleting(null)
		setError(null)

		try {
			if (kind === 'grants') {
				await financesApi.removeGrant(row.id)
				setGrants((previous) => previous.filter((entry) => entry.id !== row.id))
				return
			}
			await financesApi.removeTransaction(row.id)
			const setList = kind === 'income' ? setIncome : setExpenses
			setList((previous) => previous.filter((entry) => entry.id !== row.id))
			// a paid receipt's row takes its request back to 'approved', and a
			// dues row un-pays that member — both on the server — so the queue
			// and the dues card have to be re-read to show it
			await load()
			setDuesVersion((n) => n + 1)
		} catch (err) {
			setError(err.message)
		}
	}

	const setStatus = async (request, status, reason) => {
		setError(null)
		try {
			await financesApi.setRequestStatus(request.id, status, reason)
			// Reimbursing writes a ledger row inside Postgres — the app has no
			// code that does it — so the expense list has to be re-read rather
			// than guessed at. The other two only move the request itself, but
			// reloading all four keeps one path instead of three.
			await load()
		} catch (err) {
			setError(err.message)
		}
	}

	// The income goal and the spending budget, edited in place on the summary
	// cards. Sent one at a time on purpose — PUT /year-targets takes a partial,
	// so setting the goal can't blank the budget.
	//
	// Applied to the card first: the number is typed into the card itself, and
	// snapping back to the old one while a round trip finishes reads as the
	// edit having been rejected.
	const setTarget = async (field, amount) => {
		const setLocal = field === 'incomeGoal' ? setGoals : setBudgets
		const before = (field === 'incomeGoal' ? goals : budgets)[shownYear]

		setLocal((previous) => ({ ...previous, [shownYear]: amount }))
		setError(null)
		try {
			await yearTargets.set(shownYear, { [field]: amount })
		} catch (err) {
			setLocal((previous) => ({ ...previous, [shownYear]: before }))
			setError(err.message)
		}
	}

	// Approving clears any earlier objection off the row — it's been answered,
	// and leaving it there would keep flagging a settled argument. The API does
	// that clearing; this only asks for the move.
	const approve = (request) => setStatus(request, 'approved')

	const deny = (reason) => {
		const target = denying
		setDenying(null)
		setStatus(target, 'denied', reason)
	}

	// Paying someone back is the moment the money actually leaves, and it's what
	// writes the expense row — dated the day of the purchase rather than today,
	// so the spending lands in the month the club incurred it.
	const reimburse = (request) => setStatus(request, 'reimbursed')

	// a receipt being taken back a step, while it's asked about
	const [undoingRequest, setUndoingRequest] = useState(null)
	const undoRequest = async () => {
		const target = undoingRequest
		setUndoingRequest(null)
		setError(null)
		try {
			await financesApi.undoRequest(target.id)
			// a payout taken back takes its expense row with it
			await load()
		} catch (err) {
			setError(err.message)
		}
	}

	const queue = [...requests].sort((a, b) => b.date.localeCompare(a.date))
	// their own, not paid out yet — what the receipts card shows
	const mineOpen = queue.filter((request) => request.memberId === currentUser.id && request.status !== 'reimbursed')

	// Their own receipt: a POST, or a PUT sending a denied one back — the same
	// bodies the officers' page sends. The queue is re-read after, since the
	// new request is in it.
	const sendReceipt = async (values) => {
		const revising = composing.request
		const body = {
			title: values.what,
			explanation: values.reason,
			category: values.category,
			date: values.date,
			amountRequested: values.amount,
			receipt: values.image?.preview ?? null,
			payoutMethod: values.payoutMethod,
			payoutHandle: values.payoutHandle,
		}
		setComposing(null)
		setError(null)
		try {
			if (revising) await financesApi.reviseRequest(revising.id, body)
			else await financesApi.submitRequest(body)
			await load()
		} catch (err) {
			setError(err.message)
		}
	}

	const revokeReceipt = async () => {
		const target = revoking
		setRevoking(null)
		setError(null)
		try {
			await financesApi.revokeRequest(target.id)
			await load()
		} catch (err) {
			setError(err.message)
		}
	}

	// the year on screen, August to July, as a spreadsheet
	const exportLedger = async () => {
		if (!shownYear) return
		setExporting(true)
		setError(null)
		try {
			await financesApi.exportLedger(allYears ? {} : { from: yearStart(shownYear), to: yearEnd(shownYear) })
		} catch (err) {
			setError(err.message)
		} finally {
			setExporting(false)
		}
	}

	return (
		// The scrolling column is pushed out to the window's top, bottom and right
		// edge — the negative margins cancel the shell's own p-8 on those three
		// sides — and the space is put back as padding *inside* it. Same result on
		// screen, except the scrollbar now runs the full height of the window at
		// the very edge of it rather than floating in a frame of cream.
		//
		// pr-11 is that 32px plus the 12px the cards were already inset by: the
		// column scrolls, which makes it a clipping box, and with nothing between
		// a card and its edge the shadow gets sliced off down the sides. py-8
		// leaves the same air over the first card and under the last one.
		<DashboardShell className="
			lg:-mt-8
			lg:-mb-8
			lg:-mr-8
			py-2
			lg:py-8
			pr-3
			lg:pr-11
			pl-3
		">
			{/* the cards are a level in from the shell, so the stagger is repeated
			    here — otherwise the whole page would arrive as one block */}
			<div className="
				page-stagger
				flex
				flex-col
				gap-6
			">
				<PageControls>
					{/* the admin's, for a new semester — on the left, apart from the books' own controls */}
					{role === 'admin' && <PointsReset />}
					<button
						type="button"
						onClick={exportLedger}
						disabled={!shownYear || exporting}
						title={shownYear ? `Download the ${yearLabel(shownYear)} ledger as a CSV` : undefined}
						className="
							rounded-full
							border
							border-black/25
							bg-white
							px-4
							py-2
							font-vietnam
							font-semibold
							text-sm
							text-black
							cursor-pointer
							transition-all
							duration-200
							ease-out
							hover:-translate-y-0.5
							hover:border-black
							hover:shadow-lg
							hover:shadow-black/10
							disabled:opacity-40
							disabled:cursor-not-allowed
							disabled:hover:translate-y-0
							disabled:hover:shadow-none
						"
					>
						{exporting ? 'exporting…' : 'export csv'}
					</button>
					<Select
						value={shownYear}
						onChange={setYear}
						options={[...years, ALL_YEARS]}
						labelFor={yearLabel}
						label="School year"
						extraLabel="+ add or remove years…"
						onExtra={changes ? () => setEditingYears(true) : undefined}
					/>
					{error && (
						<span className="
							font-vietnam
							text-xs
							text-salmon-dark
						">
							{error}
						</span>
					)}
				</PageControls>

				<MonthStats stats={stats} />

				{/* the balance line takes two thirds, the grant tracker the rest —
				    and here every grant row opens for editing */}
				<div className="
					grid
					grid-cols-1
					gap-6
					lg:grid-cols-3
				">
					<BalanceCard
						series={balanceSeries(income, expenses, shownYear, years)}
						year={shownYear}
						note={allYears
							? 'what was in the account at the close of each school year'
							: 'what was in the account at the close of each month'}
						opening={allYears ? null : {
							amount: openingBalance(income, expenses, shownYear),
							from: hasHistoryBefore(income, expenses, shownYear) ? previousYear(shownYear) : null,
						}}
					/>

					<GrantTracker
						grants={yearGrants}
						onEdit={keepsGrants ? (grant) => setEditing({ kind: 'grants', row: grant }) : undefined}
						onAdd={keepsGrants ? () => setEditing({ kind: 'grants', row: null }) : undefined}
					/>
				</div>

				{/* the two summaries, with their targets editable in place */}
				<div className="
					grid
					grid-cols-1
					gap-6
					xl:grid-cols-2
				">
					<SummaryCard
						title="income summary"
						categories={INCOME_CATEGORIES}
						totals={totalsByCategory(yearIncome, INCOME_CATEGORIES)}
						total={total(yearIncome)}
						goal={forYear(goals, shownYear)}
						goalNote="income goal"
						onGoal={allYears || !changes ? undefined : (amount) => setTarget('incomeGoal', amount)}
						tint="bg-green"
						year={shownYear}
					/>

					<SummaryCard
						title="expense summary"
						categories={EXPENSE_CATEGORIES}
						totals={totalsByCategory(yearExpenses, EXPENSE_CATEGORIES)}
						total={total(yearExpenses)}
						goal={forYear(budgets, shownYear)}
						goalNote="budget spent"
						onGoal={allYears || !changes ? undefined : (amount) => setTarget('expenseBudget', amount)}
						tint="bg-orange"
						year={shownYear}
					/>
				</div>

				{/* not keyed on the tab: the card resets its own sort and funnel when
				    the tab moves (see LedgerCard), and remounting it here would replay
				    the page's entrance every time a tab is clicked */}
				<LedgerCard
					tab={tab}
					onTab={setTab}
					rows={rows}
					year={shownYear}
					onAdd={changes || (treasury && tab !== 'expenses') ? () => setEditing({ kind: tab, row: null }) : undefined}
					onEdit={keepsGrants ? (row) => {
						// a grant's income row is edited as the grant it is
						const grant = row.grantId && grants.find((entry) => entry.id === row.grantId)
						setEditing(grant ? { kind: 'grants', row: grant } : { kind: tab, row })
					} : undefined}
					onDelete={keepsGrants ? (row) => setDeleting({ kind: tab, row }) : undefined}
					editable={editable}
				/>

				{/* their own receipts beside everyone's on a wide screen. The
				    queue takes the larger share, so its titles aren't cut short */}
				<div className={`
					grid
					grid-cols-1
					gap-6
					${changes ? '2xl:grid-cols-[minmax(0,2fr)_minmax(0,5fr)]' : ''}
				`}>
					{/* the advisor has no receipts of their own to hand in, and
					    reads the queue without settling any of it */}
					{changes && (
						<ReceiptsCard
							receipts={mineOpen}
							onSubmit={() => setComposing({ request: null })}
							onRevise={(request) => setComposing({ request })}
							onRevoke={setRevoking}
						/>
					)}

					<div className="min-w-0">
						<RequestQueue
							requests={queue}
							filter={queueFilter}
							onFilter={setQueueFilter}
							onApprove={changes ? approve : undefined}
							onDeny={changes ? setDenying : undefined}
							onReimburse={changes ? reimburse : undefined}
							onUndo={changes ? setUndoingRequest : undefined}
							onView={setViewing}
						/>
					</div>
				</div>

				{shownYear && !allYears && (
					<DuesCard
						key={`${shownYear}-${duesVersion}`}
						year={shownYear}
						onChange={() => load().catch((err) => setError(err.message))}
						readOnly={!changes}
					/>
				)}

				{changes && <AcceptedPaymentsCard />}

				{changes && (
					<CategoriesCard
						categories={categories}
						filedUnder={filedUnder}
						onChange={reloadCategories}
					/>
				)}
			</div>

			{editing && editing.kind === 'grants' && (
				<GrantDialog
					grant={editing.row}
					onClose={() => setEditing(null)}
					onSave={save}
				/>
			)}

			{editing && editing.kind !== 'grants' && (
				<EntryDialog
					kind={editing.kind}
					entry={editing.row}
					only={treasury ? sponsors() : undefined}
					onClose={() => setEditing(null)}
					onSave={save}
				/>
			)}

			{denying && (
				<DenyDialog
					request={denying}
					onClose={() => setDenying(null)}
					onSave={deny}
				/>
			)}

			{deleting && (
				<ConfirmDialog
					title={`delete this ${LEDGERS[deleting.kind].noun}?`}
					body={
						deleting.row.requestId
							? `${deleting.row.title} (${money(deleting.row.amount)}). This row is ${deleting.row.who}'s reimbursement. Deleting it takes the payout off the books and moves their request back to approved, so it can be paid again.`
							: `${deleting.row.source ?? deleting.row.title ?? deleting.row.name} (${money(deleting.row.amount)}). Every total on this page is a sum over these rows, so they all move. This can't be undone.`
					}
					confirmLabel="delete it"
					onCancel={() => setDeleting(null)}
					onConfirm={remove}
				/>
			)}

			{undoingRequest && (
				<ConfirmDialog
					title={undoingRequest.status === 'reimbursed' ? 'undo this payout?' : 'undo this approval?'}
					body={undoingRequest.status === 'reimbursed'
						? `${undoingRequest.what} (${money(undoingRequest.amount)}) goes back to approved: its expense row comes out of the books, and it can be paid again. ${undoingRequest.who || 'The officer'} is emailed that it's back to approved.`
						: `${undoingRequest.what} (${money(undoingRequest.amount)}) goes back to pending, to be approved or denied again.`}
					confirmLabel={undoingRequest.status === 'reimbursed' ? 'move it back to approved' : 'move it back to pending'}
					onCancel={() => setUndoingRequest(null)}
					onConfirm={undoRequest}
				/>
			)}

			{viewing && (
				<ReceiptDialog
					request={viewing}
					onClose={() => setViewing(null)}
				/>
			)}

			{composing && (
				<SubmitReceiptDialog
					request={composing.request}
					onClose={() => setComposing(null)}
					onSave={sendReceipt}
				/>
			)}

			{revoking && (
				<ConfirmDialog
					title="revoke this receipt?"
					body={`${revoking.what} (${money(revoking.amount)}). It leaves the queue and comes off the books' history. If you want it back you'd have to file it again.`}
					confirmLabel="revoke it"
					onCancel={() => setRevoking(null)}
					onConfirm={revokeReceipt}
				/>
			)}

			{editingYears && (
				<YearsDialog
					years={years}
					current={current}
					contentsOf={contentsOf}
					onAdd={addYear}
					onRemove={removeYear}
					onClose={() => setEditingYears(false)}
				/>
			)}
		</DashboardShell>
	)
}
