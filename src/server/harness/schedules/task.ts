import {
	configure,
	type ConversationHandle,
	type ConversationId,
	defineTask,
	type RegistrySnapshot,
	type SubmissionId,
	type Task,
	type Tx,
} from "@earendil-works/pi-durable";
import type { ScheduleRun } from "../../../api/types.js";
import { type Config, parseModelRef } from "../../../config/schema.js";
import { type ScheduleRecord, SchedulesDoc, SessionDoc, SessionsDoc } from "../../../docs.js";
import { ASK_USER } from "../questions/tool.js";
import { fireDecision, graceMs, nextFireAt } from "./cron.js";

/** Runs kept per schedule. */
export const MAX_RUNS = 50;

/** Input of one `tobor.schedule` task. */
export type ScheduleTaskInput = { scheduleId: string; /** Epoch ms the first fire is computed after. */ after: number };

type ScheduleState =
	| { phase: "wait"; after: number }
	| { phase: "create"; fireAt: number }
	| { phase: "submit"; fireAt: number; conversationId: number }
	| { phase: "next"; fireAt: number };

/** What the schedule task reads from the node and reports to it (not durable). */
export type ScheduleTaskDeps = {
	config(): Config;
	/** A run was recorded (fired or skipped). */
	onRun(schedule: Readonly<ScheduleRecord>, run: ScheduleRun): void;
};

/** The `tobor.schedule` task type. */
export type ScheduleTask = Task<ScheduleTaskInput, ScheduleState, null, object>;

/** A plain JSON copy of a doc value or draft (drafts are proxies `structuredClone` rejects). */
export function plain<T>(value: T): T {
	return JSON.parse(JSON.stringify(value)) as T;
}

/** Append `run`, keeping the newest `MAX_RUNS`. */
export function pushRun(runs: ScheduleRun[], run: ScheduleRun): void {
	runs.push(run);
	if (runs.length > MAX_RUNS) runs.splice(0, runs.length - MAX_RUNS);
}

/** Text of a run's first input. */
export function runPrompt(fireAt: number, prompt: string): string {
	return `[scheduled run, fired ${new Date(fireAt).toISOString()}]\n${prompt}`;
}

/** Idempotency key of a run's first submission. */
export function runRequestId(scheduleId: string, fireAt: number): string {
	return `${scheduleId}:${fireAt}`;
}

/** What `createRunConversation` reads: the node's config and tool registry, and the schedule being fired. */
export type RunStart = {
	/** The system conversation holding `tobor.sessions`. */
	systemId: ConversationId;
	config: Config;
	tools: Pick<RegistrySnapshot, "tools">;
	def: Readonly<ScheduleRecord>;
	fireAt: number;
	now: number;
};

/**
 * First half of starting a run, inside the caller's commit: an ownerless, configured conversation plus its session
 * and `kind: "schedule"` index row. Shared by the schedule task and manual runs.
 */
export async function createRunConversation(tx: Tx, start: RunStart): Promise<number> {
	const { systemId, config, tools, def, fireAt, now } = start;
	const record = await tx.createConversation({ ownership: { kind: "ownerless" } });
	const model = parseModelRef(def.model ?? config.defaults.model);
	// Nobody watches a scheduled run: `ask_user` would block it until the approval timeout.
	const unattended = tools.tools().map((t) => t.tool).filter((t) => t.name === ASK_USER);
	await configure(tx, record.id, {
		cwd: def.cwd,
		...(unattended.length ? { modelTools: { remove: unattended } } : {}),
		thinkingLevel: config.defaults.thinking,
		maxTurns: config.defaults.max_turns,
		...(model ? { model } : {}),
	});
	const title = `${def.name} · ${new Date(fireAt).toISOString()}`;
	const session = await tx.doc(SessionDoc, record.id);
	session.title = title;
	session.approval_mode = def.approval_mode ?? "ask";
	session.mode = "solo";
	session.cwd = def.cwd;
	session.createdAt = now;
	(await tx.doc(SessionsDoc, systemId)).sessions[String(record.id)] = {
		id: record.id,
		title,
		cwd: def.cwd,
		kind: "schedule",
		scheduleId: def.id,
		createdAt: now,
		archived: def.archive_runs !== false,
	};
	return record.id;
}

/**
 * Second half, inside the caller's commit: admit the run's first input (idempotent on `runRequestId`) and record the
 * run on `def` (a draft of the stored definition). Shared by the schedule task and manual runs.
 */
export async function admitRun(tx: Tx, handle: ConversationHandle, def: ScheduleRecord, fireAt: number): Promise<ScheduleRun> {
	const submissionId = await handle.admit(tx, {
		type: "input",
		content: runPrompt(fireAt, def.prompt),
		requestId: runRequestId(def.id, fireAt),
	});
	const run: ScheduleRun = { fireAt, conversationId: handle.id, submissionId, status: "running" };
	pushRun(def.runs, run);
	return run;
}

/** Whether the latest run's submission has not settled. */
export async function previousUnsettled(tx: Tx, runs: readonly ScheduleRun[]): Promise<boolean> {
	const last = runs.at(-1);
	if (last?.submissionId === undefined || last.status !== "running") return false;
	const record = await tx.submission(last.submissionId as SubmissionId);
	return record !== undefined && (record.status === "queued" || record.status === "placed");
}

/** `tobor.schedule`: background, system-conversation-owned loop that fires one schedule. */
export function createScheduleTask(deps: ScheduleTaskDeps): ScheduleTask {
	const current = async (tx: Tx, systemId: ConversationId, scheduleId: string, taskId: number) => {
		const def = (await tx.doc(SchedulesDoc, systemId)).schedules[scheduleId];
		return def && def.enabled && def.taskId === taskId ? def : undefined;
	};
	const done = { status: "terminal", outcome: { status: "completed", result: null } } as const;

	return defineTask<ScheduleTaskInput, ScheduleState, null>({
		name: "tobor.schedule",
		version: 1,
		initial: (input) => ({ phase: "wait", after: input.after }),
		phases: {
			async wait(task, runtime, context) {
				const { after } = task.state.checkpoint;
				const doc = await runtime.snapshot(SchedulesDoc, runtime.conversationId, context);
				const def = doc?.schedules[task.input.scheduleId];
				const fireAt = def && def.enabled && def.taskId === runtime.taskId ? nextFireAt(def, after) : undefined;
				if (fireAt === undefined) {
					await runtime.commit(() => done, context);
					return;
				}
				await runtime.sleepUntil(fireAt, { phase: "create", fireAt }, context);
			},
			async create(task, runtime, context) {
				const { fireAt } = task.state.checkpoint;
				const { scheduleId } = task.input;
				let skipped: { def: ScheduleRecord; run: ScheduleRun } | undefined;
				await runtime.commit(async (tx) => {
					const def = await current(tx, runtime.conversationId, scheduleId, runtime.taskId);
					if (!def) return done;
					const now = runtime.now();
					const decision = fireDecision({
						now,
						fireAt,
						graceMs: graceMs(def.misfire_grace),
						previousUnsettled: await previousUnsettled(tx, def.runs),
					});
					if (decision !== "fire") {
						const notice =
							decision === "skipped_misfire"
								? `missed by ${Math.round((now - fireAt) / 60_000)} min (grace ${def.misfire_grace ?? "2h"})`
								: "previous run still running";
						const run: ScheduleRun = { fireAt, status: decision, notice };
						pushRun(def.runs, run);
						skipped = { def: plain(def), run };
						if (def.at !== undefined) return done;
						return { status: "running", checkpoint: { phase: "wait", after: Math.max(now, fireAt) } };
					}
					const conversationId = await createRunConversation(tx, {
						systemId: runtime.conversationId,
						config: deps.config(),
						tools: runtime.registry,
						def,
						fireAt,
						now,
					});
					return { status: "running", checkpoint: { phase: "submit", fireAt, conversationId } };
				}, context);
				if (skipped) deps.onRun(skipped.def, skipped.run);
			},
			async submit(task, runtime, context) {
				const { fireAt, conversationId } = task.state.checkpoint;
				const { scheduleId } = task.input;
				const handle = await runtime.conversation(conversationId as ConversationId, context);
				if (!handle) throw new Error(`schedule run conversation ${conversationId} missing`);
				let fired: { def: ScheduleRecord; run: ScheduleRun } | undefined;
				await runtime.commit(async (tx) => {
					const def = (await tx.doc(SchedulesDoc, runtime.conversationId)).schedules[scheduleId];
					if (!def) return done;
					const run = await admitRun(tx, handle, def, fireAt);
					fired = { def: plain(def), run };
					return { status: "running", checkpoint: { phase: "next", fireAt } };
				}, context);
				if (fired) deps.onRun(fired.def, fired.run);
			},
			async next(task, runtime, context) {
				const { fireAt } = task.state.checkpoint;
				await runtime.commit(async (tx) => {
					const def = await current(tx, runtime.conversationId, task.input.scheduleId, runtime.taskId);
					if (!def || def.at !== undefined) return done;
					return { status: "running", checkpoint: { phase: "wait", after: fireAt } };
				}, context);
			},
		},
		async abort(_task, runtime, context) {
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
		},
	});
}
