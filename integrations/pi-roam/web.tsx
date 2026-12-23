import { defineFacet, PI_WORKSPACE, sessionOf, Translations, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { CodingApp } from "@earendil-works/pi-roam/v1/coding";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	AppsIcon,
	appView,
	type Held,
	homePath,
	useAction,
	useHeld,
	useLinks,
	useMe,
	useRolePlaces,
	useWorkspace,
} from "@earendil-works/pi-roam/v1/web";
import { type HomeTileProps, homePart } from "@earendil-works/pi-roam/v1/web/home";
import { firstOffered, useSessionModels } from "@earendil-works/pi-roam/v1/web/providers";
import { useNearestDefaults } from "@earendil-works/pi-roam/v1/web/sessions";
import { Composer, type ComposerHandle } from "@earendil-works/pi-roam/v1/web/transcript";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import s from "./board.module.css";
import { App, Queue, type Task } from "./contract.ts";
import { messages } from "./messages.ts";
import { dibsPlugin } from "./plugin.ts";
import { brief, checkBrief } from "./tasks.ts";
export default defineFacet((_host, self) => {
	appView(self, { id: App, title: messages.message("app"), icon: AppsIcon, component: Board });
	homePart(self, { slot: "tile", part: dibsPlugin.id("tile"), component: Tile });
	self.contribute(Translations, messages.translations);
});
function Tile({ onTile }: HomeTileProps) {
	const me = useMe();
	const owner = me?.kind === "person" && me.owner;
	useLayoutEffect(() => {
		onTile(
			owner
				? {
						title: "Dibs",
						path: homePath([], App),
						glyph: {
							columns: 5,
							cells: [
								[0, 2, "blue"],
								[1, 3, "blue"],
								[2, 4, "cyan"],
								[3, 3, "cyan"],
								[4, 2, "cyan"],
							],
						},
					}
				: null,
		);
	}, [owner, onTile]);
	return null;
}
const makesSession = { makes: SessionWorkspace } as const;
function Launch({ id, place }: { id: string; place: WorkspaceId }) {
	const links = useLinks();
	const places = useRolePlaces(place, makesSession);
	const [where, choose] = useState(place);
	const target = useWorkspace(where, empty);
	const offered = useSessionModels(where, "new");
	const defaults = useNearestDefaults(where);
	const model =
		defaults.kind === "ready" && offered.kind === "ready"
			? (defaults.defaults?.model ?? firstOffered(offered.rows))
			: null;
	const [draft] = useState(() => `dibs/${id}/${crypto.randomUUID()}`);
	const filled = useRef(false);
	const attach = useCallback(
		(handle: ComposerHandle | null) => {
			if (handle && !filled.current) {
				filled.current = true;
				handle.fill(brief(id));
			}
		},
		[id],
	);
	const busy = useRef(false);
	return (
		<>
			<label>
				Project{" "}
				<select className={s.pill} value={where} onChange={(e) => choose(e.target.value as WorkspaceId)}>
					<option value={place}>Global</option>
					{places.kind === "ready" &&
						places.rows
							.filter((p) => p.workspace !== place)
							.map((p) => (
								<option key={p.workspace} value={p.workspace}>
									{p.name}
								</option>
							))}
				</select>
			</label>
			<p>Task attached · {id}. Add your message below. Sending starts a private session, not a claim.</p>
			<Composer
				ref={attach}
				draft={draft}
				where={{ workspace: where }}
				slots={[]}
				send={async (parts, _how, ctx, over) => {
					checkBrief(parts, id);
					const make = target.kind === "ready" ? target.held.can.make : undefined;
					if (!make || !over || !model)
						throw Error("Project or model unavailable. Check your selection and retry.");
					if (busy.current) throw Error("Already starting this session.");
					busy.current = true;
					try {
						const { workspace } = await make.makeWorkspace(
							{ kind: SessionWorkspace.name, name: `Dibs · ${id}`, input: { shared: false, model } },
							ctx,
						);
						over(sessionOf(workspace));
						links.open({ kind: "workspace", workspace }, { kind: "app", app: CodingApp });
					} finally {
						busy.current = false;
					}
				}}
			/>
		</>
	);
}
const empty = [] as const;
function Board() {
	const queue = useHeld(Queue, {}, empty);
	const root = useWorkspace(PI_WORKSPACE, ["info"] as const);
	if (queue.kind === "loading" || root.kind === "loading") return <p>Connecting…</p>;
	if (queue.kind !== "ready" || root.kind !== "ready")
		return <p>{queue.kind === "failed" ? queue.error : "Dibs requires Pi owner access."}</p>;
	return <Tasks held={queue.held} place={root.held.data.info.workspace} />;
}
function Tasks({ held, place }: { held: Held<typeof Queue, typeof empty>; place: WorkspaceId }) {
	const action = useAction(held.plain);
	const [tasks, set] = useState<readonly Task[]>([]);
	const [q, search] = useState("");
	const [filter, pick] = useState("all");
	const [selected, select] = useState<Task>();
	const [count, more] = useState(40);
	const first = useRef(false);
	const refresh = useCallback(() => {
		void action.run(async (ctx) => {
			const rows = await held.plain.list({}, ctx);
			set(rows);
			select((old) => rows.find((t) => t.id === old?.id));
		});
	}, [action.run, held.plain]);
	useEffect(() => {
		if (!first.current) {
			first.current = true;
			refresh();
		}
	}, [refresh]);
	const visible = tasks.filter(
		(t) =>
			(filter === "all" || filter === t.status) &&
			`${t.id} ${t.title} ${t.assignee}`.toLowerCase().includes(q.trim().toLowerCase()),
	);
	if (selected)
		return (
			<div className={s.page}>
				<section className={s.wrap}>
					<button type="button" className={s.pill} onClick={() => select(undefined)}>
						← Queue
					</button>
					<p className={s.meta}>
						{selected.id} · P{selected.priority} · {selected.status} {selected.assignee}
					</p>
					<h2>{selected.title}</h2>
					<p className={s.details}>{selected.description}</p>
					<h3>Start Roam session</h3>
					<Launch key={selected.id} id={selected.id} place={place} />
				</section>
			</div>
		);
	return (
		<div className={s.page}>
			<section className={s.wrap}>
				<header className={s.line}>
					<h1>Dibs</h1>
					<button type="button" className={s.pill} disabled={action.pending} onClick={refresh}>
						{action.pending ? "Loading…" : "Refresh"}
					</button>
				</header>
				{action.error && <p role="alert">{action.error}</p>}
				<input
					className={s.search}
					type="search"
					placeholder="Search by task, ID or assignee"
					value={q}
					onChange={(e) => search(e.target.value)}
				/>
				<div className={s.tabs}>
					{["all", ...new Set(tasks.map((t) => t.status))].map((k) => (
						<button type="button" key={k} className={k === filter ? s.primary : s.pill} onClick={() => pick(k)}>
							{k.replaceAll("_", " ")} ·{" "}
							{k === "all" ? tasks.length : tasks.filter((t) => t.status === k).length}
						</button>
					))}
				</div>
				{visible.slice(0, count).map((t) => (
					<button
						type="button"
						key={t.id}
						className={s.row}
						onClick={() => select(t)}
						onContextMenu={(e) => {
							e.preventDefault();
							select(t);
						}}
					>
						<span className={s.meta}>
							P{t.priority} · {t.id} · {t.status.replaceAll("_", " ")} {t.assignee}
						</span>
						<strong>{t.title}</strong>
						<span className={s.link}>Start Roam session →</span>
					</button>
				))}
				{!visible.length && !action.pending && !action.error && <p>No matching tasks.</p>}
				{visible.length > count && (
					<button type="button" className={s.pill} onClick={() => more(count + 40)}>
						Show more · {visible.length - count} remaining
					</button>
				)}
			</section>
		</div>
	);
}
