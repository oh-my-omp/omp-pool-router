import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import {
	type CommonVerifyContext,
	defineUiE2eSuite,
	type TernMatchedElement,
	type TernScreen,
	type TernTreeNode,
	type TuiScreen,
	type TuiTextMatch,
	tuiStyleKey,
	tuiStylesDiffer,
	type UiE2eFixtureContext,
	type UiE2eFixtureRun,
	type UiE2eRequest,
	type UiE2eTurn,
} from "../omomp-shared/ui-e2e.ts";

const STATUS = { kind: "status", file: "index.ts", name: "omp-pool-router" } as const;
const COMMAND = { kind: "command", file: "index.ts", name: "pool-router" } as const;

const VIRTUAL = "e2epool";
const SOURCE = "e2esource";
const HIGH_MODEL = "pool-alpha";
const LOW_MODEL = "pool-beta";
const POOL_MODEL = `${VIRTUAL}/high`;
const POOL_API_KEY = "ui-e2e-pool-key";
const PROBE_TIMEOUT_MS = 20_000;
const SCENARIO_TIMEOUT_MS = 120_000;

const ROUTED_PROMPT = "Summarize the release checklist";
const ROUTED_REPLY = "Checklist summarized by the pool.";
const ROUTED_STATUS = `${POOL_MODEL} -> ${HIGH_MODEL}`;
const CANDIDATES: readonly string[] = [HIGH_MODEL, LOW_MODEL];

const COMPOSER_FACT = '[data-role="omp.composer.fact"]';
const NOTIFY_TEXT = ".sf-row.al-start > .sf-text";
const NOTIFY_ICON = ".sf-row.al-start > .sf-icon";
const LIVE_WAIT_MS = 15_000;

const INFO_USAGE = "Usage: /pool-router [status|probe|blacklist";
const BAN_USAGE = "Usage: /pool-router ban <provider> <modelId>";
const UNBAN_USAGE = "Usage: /pool-router unban <provider> <modelId>";
const BANNED = `${VIRTUAL}/${LOW_MODEL}`;

function candidateModel(id: string) {
	return {
		id,
		name: id,
		reasoning: false,
		input: ["text"],
		contextWindow: 200_000,
		maxTokens: 8_192,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		compat: { supportsDeveloperRole: false, supportsReasoningEffort: false, thinkingFormat: "openai" },
	};
}

function poolModelsYaml(baseUrl: string): string {
	const scripted = {
		baseUrl,
		api: "openai-completions",
		auth: "none",
		authHeader: false,
		models: [candidateModel("main")],
	};
	const source = {
		baseUrl,
		api: "openai-completions",
		apiKey: POOL_API_KEY,
		models: [candidateModel(HIGH_MODEL), candidateModel(LOW_MODEL)],
		poolRouter: {
			provider: VIRTUAL,
			pools: {
				high: { id: "high", include: [HIGH_MODEL], defaultEffort: "high" },
				low: { id: "low", include: [LOW_MODEL], defaultEffort: "low" },
			},
			probe: { timeoutMs: PROBE_TIMEOUT_MS },
		},
	};
	return `${JSON.stringify({ providers: { scripted, [SOURCE]: source } }, null, 2)}\n`;
}

async function poolFixture(context: UiE2eFixtureContext): Promise<UiE2eFixtureRun> {
	const modelsPath = path.join(context.agentDir, "models.yml");
	await writeFile(modelsPath, poolModelsYaml(context.providerBaseUrl));
	return { env: { OMP_POOL_ROUTER_MODELS_PATH: modelsPath } };
}

function poolTurn(request: UiE2eRequest): UiE2eTurn {
	if (request.toolNames.includes("ping")) return { calls: [{ name: "ping", arguments: {} }] };
	return { text: ROUTED_REPLY };
}

function isProbe(request: UiE2eRequest): boolean {
	return request.toolNames.length === 1 && request.toolNames[0] === "ping";
}

function lastUserText(request: UiE2eRequest): string {
	for (const message of request.messages.toReversed()) {
		if (typeof message !== "object" || message === null || !("role" in message) || message.role !== "user") continue;
		const content = "content" in message ? message.content : undefined;
		if (typeof content === "string") return content;
		if (!Array.isArray(content)) return "";
		return content
			.map((part: unknown) =>
				typeof part === "object" && part !== null && "text" in part && typeof part.text === "string" ? part.text : "",
			)
			.join("");
	}
	return "";
}

function assertPoolTraffic(context: CommonVerifyContext, routedTurns: number, probesPerCandidate: number): void {
	const stray = context.requests.filter((request) => !CANDIDATES.includes(request.model));
	assert.deepEqual(
		stray.map((request) => request.model),
		[],
		`requests reached a model outside the pool candidates ${JSON.stringify(CANDIDATES)}`,
	);
	const routed = context.requests.filter((request) => !isProbe(request));
	assert.equal(routed.length, routedTurns, `routed chat requests: ${JSON.stringify(routed.map((request) => request.model))}`);
	for (const request of routed) {
		assert.equal(request.model, HIGH_MODEL, "the routed turn must target the high pool's candidate");
		assert.ok(
			lastUserText(request).endsWith(ROUTED_PROMPT),
			`the routed turn must carry the user's prompt: ${JSON.stringify(lastUserText(request))}`,
		);
	}
	for (const candidate of CANDIDATES) {
		const probes = context.requests.filter((request) => isProbe(request) && request.model === candidate);
		assert.ok(
			probes.length >= probesPerCandidate,
			`${candidate} was probed ${probes.length} times, expected at least ${probesPerCandidate}`,
		);
	}
}

function first(screen: TuiScreen, text: string): TuiTextMatch {
	const match = screen.findText(text)[0];
	assert.ok(match, `${JSON.stringify(text)} is not on the TUI screen\n${screen.dumpAnnotated()}`);
	return match;
}

function only(screen: TuiScreen, text: string): TuiTextMatch {
	const matches = screen.findText(text);
	assert.equal(matches.length, 1, `${JSON.stringify(text)} appears ${matches.length} times on the TUI screen\n${screen.dumpAnnotated()}`);
	return matches[0]!;
}

function after(screen: TuiScreen, text: string, row: number): TuiTextMatch {
	const match = screen.findText(text).find((candidate) => candidate.row > row);
	assert.ok(match, `${JSON.stringify(text)} is not below row ${row}\n${screen.dumpAnnotated()}`);
	return match;
}

function assertStyledApart(screen: TuiScreen, left: TuiTextMatch, right: TuiTextMatch, what: string): void {
	assert.ok(
		tuiStylesDiffer(left.dominantStyle, right.dominantStyle),
		`${what}: ${tuiStyleKey(left.dominantStyle)} on both sides\n${screen.dumpAnnotated()}`,
	);
}

function assertStyledAlike(screen: TuiScreen, left: TuiTextMatch, right: TuiTextMatch, what: string): void {
	assert.equal(tuiStyleKey(left.dominantStyle), tuiStyleKey(right.dominantStyle), `${what}\n${screen.dumpAnnotated()}`);
}

function assertBlankBelow(screen: TuiScreen, row: number): void {
	for (let index = row + 1; index < screen.rows; index++) {
		assert.equal((screen.rowAt(index)?.text ?? "").trim(), "", `row ${index} below the status is not blank\n${screen.dumpAnnotated()}`);
	}
}

function assertNoControlLeak(screen: TuiScreen): void {
	assert.deepEqual(screen.hasControlLeak(), [], `control characters leaked onto the screen\n${screen.dumpAnnotated()}`);
}

function assertStatusBlock(screen: TuiScreen, header: TuiTextMatch): void {
	const provider = after(screen, `[${VIRTUAL}] (${SOURCE}, ready) discovered=2`, header.row);
	const highPool = after(screen, `pool ${POOL_MODEL} (`, header.row);
	const highCandidate = after(screen, `#1 ${HIGH_MODEL} [openai-completions]`, header.row);
	const lowPool = after(screen, `pool ${VIRTUAL}/low (`, header.row);
	const lowCandidate = after(screen, `#1 ${LOW_MODEL} [openai-completions]`, header.row);
	assert.deepEqual(
		[provider.row, highPool.row, highCandidate.row, lowPool.row, lowCandidate.row],
		[header.row + 2, header.row + 3, header.row + 4, header.row + 5, header.row + 6],
		`the status lines are not stacked in order under the header\n${screen.dumpAnnotated()}`,
	);
	assert.equal(provider.indent, header.indent, "the provider line must align with the header");
	assert.equal(highPool.indent, header.indent + 2, "pool lines must nest two columns under the provider");
	assert.equal(lowPool.indent, highPool.indent, "pool lines must share one indent");
	assert.equal(highCandidate.indent, highPool.indent + 2, "candidate lines must nest two columns under their pool");
	assert.equal(lowCandidate.indent, highCandidate.indent, "candidate lines must share one indent");
	assert.match(highCandidate.lineText, /probe=ok:\d+ms/, `${HIGH_MODEL} probe is not ok`);
	assert.match(lowCandidate.lineText, /probe=ok:\d+ms/, `${LOW_MODEL} probe is not ok`);
	for (const line of [provider, highPool, highCandidate, lowPool, lowCandidate]) {
		assertStyledAlike(screen, header, line, "status lines of one info notification must share a style");
	}
}

function isShown(match: TernMatchedElement | undefined): match is TernMatchedElement {
	return match?.computed.visible === true && match.tree.rect[2] > 0 && match.tree.rect[3] > 0;
}

async function waitFor<T>(what: string, read: () => Promise<T | undefined>): Promise<T> {
	const deadline = Date.now() + LIVE_WAIT_MS;
	for (;;) {
		const value = await read();
		if (value !== undefined) return value;
		assert.ok(Date.now() < deadline, `${what} did not appear within ${LIVE_WAIT_MS}ms in Tern`);
		await Bun.sleep(150);
	}
}

async function shown(screen: TernScreen, selector: string, needle: string): Promise<TernMatchedElement> {
	return waitFor(`a visible ${selector} holding ${JSON.stringify(needle)}`, async () => {
		const match = await screen.findByText(selector, needle);
		return isShown(match) ? match : undefined;
	});
}

async function single<T>(what: string, read: () => Promise<readonly T[]>): Promise<T> {
	const found = await read();
	assert.equal(found.length, 1, `${what}: ${found.length} elements`);
	return found[0]!;
}

async function composerFact(screen: TernScreen, expected: string): Promise<TernTreeNode> {
	return waitFor(`the composer fact ${JSON.stringify(expected)}`, async () => {
		const facts = (await screen.tree(COMPOSER_FACT)).filter((fact) => fact.rect[2] > 0 && fact.rect[3] > 0);
		return facts.length === 1 && facts[0]!.text.trim() === expected ? facts[0] : undefined;
	});
}

async function assertComposerStatus(screen: TernScreen, expected: string): Promise<TernMatchedElement> {
	const fact = await composerFact(screen, expected);
	const label = await shown(screen, `${COMPOSER_FACT} .sf-seg-t`, expected);
	const dock = await single("the composer dock", () => screen.tree(".sf-dock"));
	const editor = await single("the composer editor", () => screen.dump(".sf-editor"));
	const place = await single("the working-directory chip", () => screen.dump(".sf-place"));
	const [fx, fy, fw, fh] = fact.rect;
	assert.ok(
		fy >= editor.rect[1] + editor.rect[3],
		`the status sits at y=${fy}, not below the composer editor ending at ${editor.rect[1] + editor.rect[3]}`,
	);
	assert.ok(
		fx >= place.rect[0] + place.rect[2] - 1,
		`the status at x=${fx} overlaps the directory chip ending at ${place.rect[0] + place.rect[2]}`,
	);
	assert.ok(fy < place.rect[1] + place.rect[3] && fy + fh > place.rect[1], "the status is not on the directory chip's toolbar row");
	assert.ok(
		fy >= dock.rect[1] && fy + fh <= dock.rect[1] + dock.rect[3] && fx + fw <= dock.rect[0] + dock.rect[2],
		"the status leaves the composer dock",
	);
	assert.notEqual(label.computed.color, editor.color, `the status is painted like the composer input (${editor.color})`);
	return label;
}

type NotifyBlock = {
	readonly rect: TernTreeNode["rect"];
	readonly text: string;
	readonly color: string;
	readonly iconColor: string;
};

function near(left: TernTreeNode["rect"], right: TernTreeNode["rect"]): boolean {
	return left.every((value, index) => Math.abs(value - right[index]!) < 1);
}

function sameRects(left: readonly TernTreeNode[], right: readonly TernTreeNode[]): boolean {
	return left.length === right.length && left.every((node, index) => near(node.rect, right[index]!.rect));
}

async function notifyBlocks(screen: TernScreen, needles: readonly string[]): Promise<readonly NotifyBlock[]> {
	return waitFor(`notifications ${JSON.stringify(needles)} to settle`, async () => {
		const select = (nodes: readonly TernTreeNode[]) =>
			nodes.filter((node) => node.rect[2] > 0 && node.rect[3] > 0 && needles.some((needle) => node.text.includes(needle)));
		const before = select(await screen.tree(NOTIFY_TEXT));
		const texts = await screen.dump(NOTIFY_TEXT);
		const icons = await screen.dump(NOTIFY_ICON);
		const after = select(await screen.tree(NOTIFY_TEXT));
		if (before.length !== needles.length || !sameRects(before, after)) return undefined;
		if (!before.every((node, index) => node.text.includes(needles[index]!))) return undefined;
		const blocks: NotifyBlock[] = [];
		for (const node of before) {
			const text = texts.find((candidate) => candidate.visible && near(candidate.rect, node.rect));
			const icon = icons.find(
				(candidate) => candidate.visible && Math.abs(candidate.rect[1] - node.rect[1]) < 6 && candidate.rect[0] < node.rect[0],
			);
			if (text === undefined || icon === undefined) return undefined;
			blocks.push({ rect: node.rect, text: node.text, color: text.color, iconColor: icon.color });
		}
		return blocks;
	});
}

function assertStacked(blocks: readonly NotifyBlock[], what: string): void {
	for (let index = 1; index < blocks.length; index++) {
		const previous = blocks[index - 1]!;
		const current = blocks[index]!;
		assert.ok(
			current.rect[1] >= previous.rect[1] + previous.rect[3],
			`${what}: block ${index} overlaps or precedes block ${index - 1}: ${JSON.stringify(blocks.map((block) => [block.rect, block.text.slice(0, 40)]))}`,
		);
		assert.equal(
			Math.round(current.rect[0]),
			Math.round(previous.rect[0]),
			`${what}: block ${index} is not left-aligned with block ${index - 1}`,
		);
	}
}

function assertInOrder(text: string, parts: readonly string[], what: string): void {
	let from = 0;
	for (const part of parts) {
		const at = text.indexOf(part, from);
		assert.ok(at >= 0, `${what}: ${JSON.stringify(part)} is missing or out of order in ${JSON.stringify(text)}`);
		from = at + part.length;
	}
}

export default defineUiE2eSuite({
	scenarios: [
		{
			id: "status-pre-route-tui",
			covers: [STATUS],
			backends: ["tui"],
			model: POOL_MODEL,
			timeoutMs: SCENARIO_TIMEOUT_MS,
			fixture: poolFixture,
			provider: { kind: "dynamic", reply: poolTurn },
			steps: [
				{ kind: "expect-text", text: POOL_MODEL },
				{ kind: "wait", ms: 1500 },
			],
			activationMarkers: [POOL_MODEL],
			assertCommon: (context) => assertPoolTraffic(context, 0, 0),
			assertTui({ screen }) {
				const status = only(screen, POOL_MODEL);
				assert.equal(
					status.lineText.trim(),
					POOL_MODEL,
					`the pre-route status carries more than the placeholder\n${screen.dumpAnnotated()}`,
				);
				assert.equal(screen.findText(ROUTED_STATUS).length, 0, "the pool already routed before any prompt");
				const bar = first(screen, `${VIRTUAL} (high)`);
				const hint = first(screen, "to change thinking effort");
				const corner = first(screen, "╰─");
				assert.ok(
					bar.row < hint.row && hint.row < status.row,
					`the status must sit below the status bar and the composer hint\n${screen.dumpAnnotated()}`,
				);
				assert.equal(status.indent, corner.indent, "the status must start at the footer's left edge");
				assertBlankBelow(screen, status.row);
				assertStyledApart(screen, status, hint, "the status and the composer hint");
				assert.equal(tuiStyleKey(status.dominantStyle), "fg=default bg=default", "the status must render in the default foreground");
				assertNoControlLeak(screen);
			},
		},
		{
			id: "status-pre-route-tern",
			covers: [STATUS],
			backends: ["tern"],
			model: POOL_MODEL,
			timeoutMs: SCENARIO_TIMEOUT_MS,
			fixture: poolFixture,
			provider: { kind: "dynamic", reply: poolTurn },
			steps: [
				{ kind: "type", text: "/pool-router blacklist" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: "blacklist is empty" },
				{ kind: "wait", ms: 1500 },
			],
			activationMarkers: ["blacklist is empty"],
			assertCommon: (context) => assertPoolTraffic(context, 0, 0),
			async assertTern({ screen }) {
				await assertComposerStatus(screen, POOL_MODEL);
				assert.equal((await screen.tree(COMPOSER_FACT)).length, 1, "exactly one composer fact must show the status");
				assert.equal(await screen.findByText(COMPOSER_FACT, ROUTED_STATUS), undefined, "the pool already routed before any prompt");
			},
		},
		{
			id: "status-routed-tui",
			covers: [STATUS],
			backends: ["tui"],
			model: POOL_MODEL,
			timeoutMs: SCENARIO_TIMEOUT_MS,
			fixture: poolFixture,
			provider: { kind: "dynamic", reply: poolTurn },
			steps: [
				{ kind: "expect-text", text: POOL_MODEL },
				{ kind: "type", text: ROUTED_PROMPT },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: ROUTED_REPLY },
				{ kind: "expect-text", text: ROUTED_STATUS },
			],
			activationMarkers: [ROUTED_REPLY, ROUTED_STATUS],
			assertCommon: (context) => assertPoolTraffic(context, 1, 1),
			assertTui({ screen }) {
				const status = only(screen, ROUTED_STATUS);
				assert.equal(status.lineText.trim(), ROUTED_STATUS);
				assert.equal(screen.findText(POOL_MODEL).length, 1, `the pre-route status outlived the routed turn\n${screen.dumpAnnotated()}`);
				const prompt = first(screen, ROUTED_PROMPT);
				const reply = first(screen, ROUTED_REPLY);
				const bar = first(screen, `${VIRTUAL} (high)`);
				assert.ok(
					prompt.row < reply.row && reply.row < bar.row && bar.row < status.row,
					`transcript, status bar and status are out of order\n${screen.dumpAnnotated()}`,
				);
				assert.ok(status.col < reply.col, "the status must sit left of the transcript margin, in the footer");
				assertBlankBelow(screen, status.row);
				assertStyledApart(screen, status, prompt, "the status and the user prompt");
				assertStyledApart(screen, status, first(screen, "tok this turn"), "the status and the turn statistics");
				assert.equal(tuiStyleKey(status.dominantStyle), "fg=default bg=default", "the routed status must render in the default foreground");
				assertNoControlLeak(screen);
			},
		},
		{
			id: "status-routed-tern",
			covers: [STATUS],
			backends: ["tern"],
			model: POOL_MODEL,
			timeoutMs: SCENARIO_TIMEOUT_MS,
			fixture: poolFixture,
			provider: { kind: "dynamic", reply: poolTurn },
			steps: [
				{ kind: "wait", ms: 1500 },
				{ kind: "type", text: ROUTED_PROMPT },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: ROUTED_REPLY },
			],
			activationMarkers: [ROUTED_REPLY],
			assertCommon: (context) => assertPoolTraffic(context, 1, 1),
			async assertTern({ screen }) {
				const label = await assertComposerStatus(screen, ROUTED_STATUS);
				assert.equal((await screen.tree(COMPOSER_FACT)).length, 1, "the pre-route fact must be replaced, not joined");
				const reply = await shown(screen, "p", ROUTED_REPLY);
				const dock = await single("the composer dock", () => screen.tree(".sf-dock"));
				assert.ok(reply.tree.rect[1] + reply.tree.rect[3] <= dock.rect[1], "the reply must sit in the transcript above the composer dock");
				assert.notEqual(label.computed.color, reply.computed.color, `the status and the reply share ${reply.computed.color}`);
			},
		},
		{
			id: "command-status-probe",
			covers: [COMMAND],
			timeoutMs: SCENARIO_TIMEOUT_MS,
			fixture: poolFixture,
			provider: { kind: "dynamic", reply: poolTurn },
			steps: [
				{ kind: "wait", ms: 2500 },
				{ kind: "type", text: "/pool-router status" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: "omp-pool-router status" },
				{ kind: "expect-text", text: `#1 ${HIGH_MODEL} [openai-completions] score=manual effort=high probe=ok:` },
				{ kind: "expect-text", text: `#1 ${LOW_MODEL} [openai-completions] score=manual effort=low probe=ok:` },
				{ kind: "type", text: "/pool-router probe" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: "probing all pool models..." },
				{ kind: "wait", ms: 3000 },
			],
			activationMarkers: ["omp-pool-router status", "probing all pool models..."],
			assertCommon: (context) => assertPoolTraffic(context, 0, 2),
			assertTui({ screen }) {
				const headers = screen.findText("omp-pool-router status");
				assert.equal(headers.length, 2, `expected the status block before and after the probe\n${screen.dumpAnnotated()}`);
				const probing = first(screen, "probing all pool models...");
				assert.ok(
					headers[0]!.row < probing.row && probing.row < headers[1]!.row,
					"the probe notice must sit between the two status blocks",
				);
				assert.equal(probing.indent, headers[0]!.indent, "the probe notice must align with the status header");
				for (const header of headers) assertStatusBlock(screen, header);
				assertStyledAlike(screen, headers[0]!, probing, "the probe notice and the status header are both info notifications");
				assertNoControlLeak(screen);
			},
			async assertTern({ screen }) {
				const [first, probing, second] = await notifyBlocks(screen, [
					"omp-pool-router status",
					"probing all pool models...",
					"omp-pool-router status",
				]);
				assertStacked([first!, probing!, second!], "status, probe notice, status");
				const lineHeight = probing!.rect[3];
				for (const block of [first!, second!]) {
					assert.equal(
						block.rect[3],
						lineHeight * 7,
						`a status block must stack header, blank line, provider and two pool/candidate pairs (height ${block.rect[3]}, line ${lineHeight})`,
					);
					assertInOrder(
						block.text,
						[
							"omp-pool-router status",
							`[${VIRTUAL}] (${SOURCE}, ready) discovered=2`,
							`pool ${POOL_MODEL} (`,
							`#1 ${HIGH_MODEL} [openai-comp`,
						],
						"status block",
					);
				}
				assert.equal(
					new Set([first!.color, second!.color, probing!.color]).size,
					1,
					`info notifications differ in color: ${JSON.stringify([first!.color, probing!.color, second!.color])}`,
				);
			},
		},
		{
			id: "command-ban-unban",
			covers: [COMMAND],
			timeoutMs: SCENARIO_TIMEOUT_MS,
			fixture: poolFixture,
			provider: { kind: "dynamic", reply: poolTurn },
			steps: [
				{ kind: "type", text: "/pool-router blacklist" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: "blacklist is empty" },
				{ kind: "type", text: `/pool-router ban ${VIRTUAL} ${LOW_MODEL}` },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: `Blacklisted ${BANNED}` },
				{ kind: "type", text: "/pool-router blacklist" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: "omp-pool-router global blacklist" },
				{ kind: "type", text: `/pool-router unban ${BANNED}` },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: `Unbanned ${BANNED}` },
				{ kind: "type", text: "/pool-router blacklist" },
				{ kind: "key", combo: "Enter" },
				{ kind: "wait", ms: 1500 },
			],
			activationMarkers: ["blacklist is empty", `Blacklisted ${BANNED}`, `Unbanned ${BANNED}`],
			assertCommon: (context) => assertPoolTraffic(context, 0, 0),
			assertTui({ screen }) {
				const empties = screen.findText("blacklist is empty");
				assert.equal(empties.length, 2, `the blacklist must be empty before the ban and again after the unban\n${screen.dumpAnnotated()}`);
				const banned = first(screen, `Blacklisted ${BANNED}`);
				const header = first(screen, "omp-pool-router global blacklist");
				const entry = first(screen, `${BANNED} strikes=1 cooldown=permanent reason=manual command`);
				const unbanned = first(screen, `Unbanned ${BANNED}`);
				const rows = [empties[0]!.row, banned.row, header.row, entry.row, unbanned.row, empties[1]!.row];
				assert.deepEqual(
					rows,
					rows.toSorted((a, b) => a - b),
					`the replies are out of order\n${screen.dumpAnnotated()}`,
				);
				assert.equal(new Set(rows).size, rows.length, "two replies share a row");
				assert.equal(entry.row, header.row + 1, "the blacklist entry must sit directly under its header");
				assert.equal(entry.indent, header.indent + 2, "the blacklist entry must nest two columns under its header");
				for (const line of [empties[0]!, banned, entry, unbanned, empties[1]!]) {
					assertStyledAlike(screen, header, line, "every reply here is an info notification and must share its style");
				}
				assertNoControlLeak(screen);
			},
			async assertTern({ screen }) {
				const blocks = await notifyBlocks(screen, [
					"blacklist is empty",
					`Blacklisted ${BANNED}`,
					"omp-pool-router global blacklist",
					`Unbanned ${BANNED}`,
					"blacklist is empty",
				]);
				const [, banned, list] = blocks as [NotifyBlock, NotifyBlock, NotifyBlock, NotifyBlock, NotifyBlock];
				assertStacked(blocks, "blacklist replies");
				assertInOrder(
					list.text,
					["omp-pool-router global blacklist", `${BANNED} strikes=1 cooldown=permanent reason=manual command`],
					"blacklist block",
				);
				assert.equal(list.rect[3], banned.rect[3] * 2, "the blacklist block must stack its header and its one entry on two lines");
				assert.equal(
					new Set(blocks.map((block) => block.color)).size,
					1,
					`info notifications differ in color: ${JSON.stringify(blocks.map((block) => block.color))}`,
				);
				assert.equal(
					new Set(blocks.map((block) => block.iconColor)).size,
					1,
					`info notification icons differ in color: ${JSON.stringify(blocks.map((block) => block.iconColor))}`,
				);
			},
		},
		{
			id: "command-usage-warning",
			covers: [COMMAND],
			timeoutMs: SCENARIO_TIMEOUT_MS,
			fixture: poolFixture,
			provider: { kind: "dynamic", reply: poolTurn },
			steps: [
				{ kind: "type", text: "/pool-router bogus" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: INFO_USAGE },
				{ kind: "type", text: "/pool-router ban" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: BAN_USAGE },
				{ kind: "type", text: "/pool-router unban" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: UNBAN_USAGE },
				{ kind: "wait", ms: 1000 },
			],
			activationMarkers: [INFO_USAGE, BAN_USAGE, UNBAN_USAGE],
			assertCommon: (context) => assertPoolTraffic(context, 0, 0),
			assertTui({ screen }) {
				const info = first(screen, INFO_USAGE);
				const ban = first(screen, BAN_USAGE);
				const unban = first(screen, UNBAN_USAGE);
				assert.deepEqual(
					[info.row + 2, ban.row + 2],
					[ban.row, unban.row],
					`the three replies are not stacked in order\n${screen.dumpAnnotated()}`,
				);
				assert.ok(!(screen.rowAt(info.row)?.text ?? "").includes("Warning:"), "a plain usage hint must not be labelled as a warning");
				for (const warning of [ban, unban]) {
					assert.match(
						screen.rowAt(warning.row)?.text ?? "",
						/^\s*Warning: Usage:/,
						`a malformed command must raise a warning\n${screen.dumpAnnotated()}`,
					);
					assertStyledApart(screen, info, warning, "the info usage hint and a warning");
				}
				assertStyledAlike(screen, ban, unban, "both warnings must share one style");
				assertNoControlLeak(screen);
			},
			async assertTern({ screen }) {
				const blocks = await notifyBlocks(screen, [INFO_USAGE, BAN_USAGE, UNBAN_USAGE]);
				const [info, ban, unban] = blocks as [NotifyBlock, NotifyBlock, NotifyBlock];
				assertStacked(blocks, "usage replies");
				assert.notEqual(ban.color, info.color, `a warning and an info notification share the text color ${info.color}`);
				assert.notEqual(ban.iconColor, info.iconColor, `a warning and an info notification share the icon color ${info.iconColor}`);
				assert.equal(unban.color, ban.color, "both warnings must share one text color");
				assert.equal(unban.iconColor, ban.iconColor, "both warnings must share one icon color");
			},
		},
	],
});
