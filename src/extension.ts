// The module 'vscode' contains the VS Code extensibility API
// Import the module and reference it with the alias vscode in your code below
import * as vscode from 'vscode';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import { ChildProcess, spawn } from 'node:child_process';
import {
	hasDotFolderInPath,
	referencesOpenWcTesting,
	parseTestStructure,
	isCase,
	escapeGrep,
	selectTestScript,
	parseWtrConfigText,
	inferFileMapping,
	applyFileMapping,
	makePathsClickable,
	type Suite,
	type Case,
	type FileMapping
} from './utils';

type TestKind = 'file' | 'suite' | 'test';

interface TestData {
	kind: TestKind;
	file: vscode.Uri;
	/** For suite/test, the mocha-like full name path */
	fullName?: string[];
}

const controllerId = 'open-wc-testing';
const controllerLabel = 'Open WC Testing';

let controller: vscode.TestController | undefined;

// Simple cache to avoid re-parsing files too often
const parsedFiles = new Map<string, number>(); // filePath -> mtimeMs

/** Utilities to get and set our data on a test item */
function getData(item: vscode.TestItem): TestData | undefined {
	return (item as unknown as { data?: TestData }).data;
}
function setData(item: vscode.TestItem, data: TestData) {
	(item as unknown as { data?: TestData }).data = data;
}

// This method is called when your extension is activated
// Your extension is activated the very first time the command is executed
export function activate(context: vscode.ExtensionContext) {
	// Setup test controller
	controller = vscode.tests.createTestController(controllerId, controllerLabel);
	context.subscriptions.push(controller);

		controller.resolveHandler = async (item) => {
			if (!controller) {
				return;
			}
			if (item) {
			await discoverInFile(item);
		} else {
			await discoverAll(controller);
		}
	};

	controller.createRunProfile(
		'Run Tests',
		vscode.TestRunProfileKind.Run,
		(request, token) => runHandler(request, token),
		true
	);

	// Command to force refresh
		const refresh = vscode.commands.registerCommand('open-wc-testing.refresh', async () => {
			if (!controller) {
				return;
			}
			controller.items.forEach((item) => controller!.items.delete(item.id));
			await discoverAll(controller);
		});
	context.subscriptions.push(refresh);

	// Command to run all tests in a file
	const runFileTests = vscode.commands.registerCommand('open-wc-testing.runFileTests', async (uri: vscode.Uri) => {
		if (!controller) {
			return;
		}
		
		// First, reveal the Testing view
		await vscode.commands.executeCommand('workbench.view.testing.focus');
		
		const fileItem = controller.items.get(uri.toString());
		if (fileItem) {
			// Reveal the test item in the Test Explorer
			controller.items.get(fileItem.id);
			
			const request = new vscode.TestRunRequest([fileItem]);
			const tokenSource = new vscode.CancellationTokenSource();
			await runHandler(request, tokenSource.token);
		}
	});
	context.subscriptions.push(runFileTests);

	// Register CodeLens provider
	const codeLensProvider = new TestFileCodeLensProvider();
	context.subscriptions.push(
		vscode.languages.registerCodeLensProvider(
			[
				{ pattern: '**/*.test.ts' },
				{ pattern: '**/*.spec.ts' },
				{ pattern: '**/*.test.js' },
				{ pattern: '**/*.spec.js' },
				{ pattern: '**/*.test.mjs' },
				{ pattern: '**/*.spec.mjs' },
				{ pattern: '**/*.test.cjs' },
				{ pattern: '**/*.spec.cjs' },
			],
			codeLensProvider
		)
	);

	// Discovery happens lazily via resolveHandler
	// No need to eagerly discover on activation
}

// This method is called when your extension is deactivated
export function deactivate() {}

// ============ Discovery ============

async function findCandidateTestFiles(): Promise<vscode.Uri[]> {
	const includeGlobs = [
		'**/*.test.ts',
		'**/*.spec.ts',
		'**/*.test.js',
		'**/*.spec.js',
		'**/*.test.mjs',
		'**/*.spec.mjs',
		'**/*.test.cjs',
		'**/*.spec.cjs',
	];
	const exclude = '**/node_modules/**';
	const results: vscode.Uri[] = [];
	for (const glob of includeGlobs) {
		const uris = await vscode.workspace.findFiles(glob, exclude);
		results.push(...uris);
	}
		// filter out files that are inside any dot-folder (e.g., .cache/.tmp)
		const filtered = results.filter((uri) => !hasDotFolderInPath(uri.fsPath));
	// De-duplicate by fsPath
	const byPath = new Map<string, vscode.Uri>();
		for (const uri of filtered) {
		byPath.set(uri.fsPath, uri);
	}
	return [...byPath.values()];
}

async function discoverAll(ctrl: vscode.TestController) {
	const candidates = await findCandidateTestFiles();
	for (const uri of candidates) {
		await addOrUpdateFileItem(ctrl, uri);
	}
}

async function addOrUpdateFileItem(ctrl: vscode.TestController, uri: vscode.Uri) {
	const id = uri.toString();
	let fileItem = ctrl.items.get(id);
	if (!fileItem) {
		fileItem = ctrl.createTestItem(id, path.basename(uri.fsPath), uri);
		setData(fileItem, { kind: 'file', file: uri });
		ctrl.items.add(fileItem);
	}
	// Only parse when needed; children created on resolve
	fileItem.canResolveChildren = true;
}

async function discoverInFile(fileItem: vscode.TestItem) {
	const data = getData(fileItem);
	if (!data || data.kind !== 'file' || !fileItem.uri) {
		return;
	}

	try {
		const stat = await fs.stat(fileItem.uri.fsPath);
		const lastParsed = parsedFiles.get(fileItem.uri.fsPath) ?? 0;
		if (stat.mtimeMs <= lastParsed && fileItem.children.size > 0) {
			return;
		}

		fileItem.children.replace([]);
		const doc = await vscode.workspace.openTextDocument(fileItem.uri);
		const text = doc.getText();

		if (!referencesOpenWcTesting(text)) {
			// If it doesn't import @open-wc/testing, leave as empty to exclude
			return;
		}

		const structure = parseTestStructure(text);
		buildItemsFromStructure(fileItem, structure, doc);
		parsedFiles.set(fileItem.uri.fsPath, stat.mtimeMs);
	} catch (e) {
		console.error('Failed to parse test file', fileItem.uri?.fsPath, e);
	}
}

function buildItemsFromStructure(parent: vscode.TestItem, suites: Array<Suite | Case>, doc: vscode.TextDocument, prefix: string[] = []) {
	for (const s of suites) {
		if (isCase(s)) {
			const c = s;
			const range = positionToRange(doc, c.start);
			const id = `${parent.id}::${[...prefix, c.name].join(' > ')}`;
			const item = controller!.createTestItem(id, c.name, parent.uri);
			item.range = range;
			setData(item, { kind: 'test', file: parent.uri!, fullName: [...prefix, c.name] });
			parent.children.add(item);
		} else {
			const suite = s as Suite;
			const range = positionToRange(doc, suite.start);
			const id = `${parent.id}::${[...prefix, suite.name].join(' > ')}`;
			const item = controller!.createTestItem(id, suite.name, parent.uri);
			item.range = range;
			setData(item, { kind: 'suite', file: parent.uri!, fullName: [...prefix, suite.name] });
			parent.children.add(item);
			buildItemsFromStructure(item, suite.children, doc, [...prefix, suite.name]);
		}
	}
}

function positionToRange(doc: vscode.TextDocument, offset: number): vscode.Range | undefined {
	const text = doc.getText();
	if (offset < 0 || offset > text.length) {
		return undefined;
	}
	const pre = text.slice(0, offset);
	const line = (pre.match(/\n/g) || []).length;
	const lastNl = pre.lastIndexOf('\n');
	const char = lastNl === -1 ? pre.length : pre.length - lastNl - 1;
	const pos = new vscode.Position(line, char);
	return new vscode.Range(pos, pos);
}

// ============ Run ============

async function runHandler(request: vscode.TestRunRequest, token: vscode.CancellationToken) {
	if (!controller) {
		return;
	}
	const run = controller.createTestRun(request);
	try {
		const toRun = collectTests(request);

		// Group by workspace folder for proper cwd and package manager detection
		const byFolder = new Map<string, { folder: vscode.WorkspaceFolder; files: Set<string>; tests: { item: vscode.TestItem; grep?: string }[] }>();
		for (const entry of toRun) {
			const wf = vscode.workspace.getWorkspaceFolder(entry.item.uri!);
			if (!wf) {
				continue;
			}
			const key = wf.uri.toString();
			if (!byFolder.has(key)) {
				byFolder.set(key, { folder: wf, files: new Set(), tests: [] });
			}
			const bucket = byFolder.get(key)!;
			bucket.files.add(entry.item.uri!.fsPath);
			bucket.tests.push(entry);
		}

		for (const [, bucket] of byFolder) {
			// Run per file when specific tests selected, otherwise run all
			const files = [...bucket.files];
			if (files.length === 0) {
				continue;
			}

			// Build step if needed
			await maybeBuild(bucket.folder, run, token);
			if (token.isCancellationRequested) {
				break;
			}

			// If running entire file(s) without specific test selection, run in one go
			const hasSpecific = bucket.tests.some(t => getData(t.item)?.kind !== 'file');
			if (!hasSpecific) {
				// Mark enqueued
				for (const f of files) {
					const item = findItemByFsPath(f);
					if (item) {
						run.enqueued(item);
					}
				}
				const ok = await runCommandForFolder(bucket.folder, files, undefined, run, token);
				for (const f of files) {
					const item = findItemByFsPath(f);
					if (!item) {
						continue;
					}
					if (ok) {
						run.passed(item);
					} else {
						run.failed(item, new vscode.TestMessage('Tests failed'));
					}
				}
			} else {
				// Run per file with grep for names
				const byFile = new Map<string, string[]>();
				for (const t of bucket.tests) {
					const d = getData(t.item);
					if (!d) {
						continue;
					}
					const file = d.file.fsPath;
					const name = d.fullName?.join(' ') ?? '';
					if (!byFile.has(file)) {
						byFile.set(file, []);
					}
					if (d.kind !== 'file') {
						byFile.get(file)!.push(name);
					}
				}
				for (const [file, names] of byFile) {
					const target = findItemByFsPath(file);
					if (target) {
						run.enqueued(target);
					}
					const grep = names.length > 0 ? names.map(escapeGrep).join('|') : undefined;
					if (grep) {
						run.appendOutput(`Filtering tests with pattern: ${grep}\r\n`);
					}
					const ok = await runCommandForFolder(bucket.folder, [file], grep, run, token);
					if (target) {
						if (ok) {
							run.passed(target);
						} else {
							run.failed(target, new vscode.TestMessage('Tests failed'));
						}
					}
				}
			}
		}
	} catch (err) {
		console.error(err);
	} finally {
		run.end();
	}
}

function collectTests(request: vscode.TestRunRequest): { item: vscode.TestItem }[] {
	const tests: { item: vscode.TestItem }[] = [];
	if (request.include?.length) {
		request.include.forEach(item => tests.push({ item }));
	} else {
		controller!.items.forEach(item => tests.push({ item }));
	}
	return tests;
}

function findItemByFsPath(fsPath: string): vscode.TestItem | undefined {
	const uriStr = vscode.Uri.file(fsPath).toString();
	return controller!.items.get(uriStr);
}

async function maybeBuild(folder: vscode.WorkspaceFolder, run: vscode.TestRun, token: vscode.CancellationToken) {
	try {
		const pkg = await readPackageJson(folder.uri);
		const hasBuild = !!pkg?.scripts?.build;
		const hasTsconfig = await exists(path.join(folder.uri.fsPath, 'tsconfig.json'));
		if (hasBuild || hasTsconfig) {
			run.appendOutput(`Building project in ${folder.name}\r\n`);
			await runPackageScript(folder, pkg, 'build', run, token);
		}
	} catch (e) {
		// Non-fatal
		run.appendOutput(`Build step skipped: ${String(e)}\r\n`);
	}
}

async function runCommandForFolder(
	folder: vscode.WorkspaceFolder,
	files: string[],
	grep: string | undefined,
	run: vscode.TestRun,
	token: vscode.CancellationToken
): Promise<boolean> {
	const pkg = await readPackageJson(folder.uri);
	const testScript = selectTestScript(pkg);
	if (!testScript) {
		run.appendOutput(`No suitable test script found in ${folder.name}. Expected a script using web-test-runner.\r\n`);
		return false;
	}

	const pm = await detectPackageManager(folder.uri);
	const args: string[] = [];
	if (pm === 'npm') {
		args.push('run', testScript);
	} else if (pm === 'yarn') {
		args.push(testScript);
	} else if (pm === 'pnpm') {
		args.push('run', testScript);
	} else if (pm === 'bun') {
		args.push('run', testScript);
	}

	// Pass-through args to wtr
	const passArgs: string[] = [];
	
	// Disable dynamic progress bar rendering
	passArgs.push('--static-logging');
	
	if (files.length > 0) {
		// Try to map source files to their compiled locations
		const mappedFiles = await mapTestFilesToCompiledLocations(folder, files);
		if (mappedFiles.length > 0) {
			// wtr accepts file globs or list via --files
			passArgs.push('--files', mappedFiles.map((f: string) => path.relative(folder.uri.fsPath, f)).join(','));
		} else {
			// Fallback: if we can't map, just pass the source files (works with esbuild)
			passArgs.push('--files', files.map((f: string) => path.relative(folder.uri.fsPath, f)).join(','));
		}
	}
	if (grep) {
		passArgs.push('--grep', grep);
	}

	const ok = await spawnWithOutput(pm, args, passArgs, folder.uri.fsPath, run, token);
	return ok;
}

async function spawnWithOutput(
	command: string,
	args: string[],
	passArgs: string[],
	cwd: string,
	run: vscode.TestRun,
	token: vscode.CancellationToken
): Promise<boolean> {
	return new Promise<boolean>((resolve) => {
		const finalArgs = [...args];
		// Insert the "--" separator when needed for script args
			if (passArgs.length) {
				finalArgs.push('--', ...passArgs);
			}
		run.appendOutput(`Running: ${command} ${finalArgs.join(' ')}\r\n`);
		let proc: ChildProcess | undefined;
		try {
			proc = spawn(command, finalArgs, { cwd, shell: process.platform === 'win32' });
		} catch (e) {
			run.appendOutput(`Failed to start: ${String(e)}\r\n`);
			resolve(false);
			return;
		}
		token.onCancellationRequested(() => {
			if (proc && !proc.killed) {
				proc.kill();
			}
		});
		
		// Buffer to accumulate output
		let outputBuffer = '';
		
		const processOutput = (data: Buffer | string) => {
			const text = String(data);
			outputBuffer += text;
			
			// Process whenever we have newlines
			const lines = outputBuffer.split('\n');
			// Keep the last incomplete line in the buffer
			outputBuffer = lines.pop() || '';
			
			for (const line of lines) {
				// Carriage returns (\r) are used for progress updates that overwrite previous output
				// Split by \r and only keep the last segment (the final state)
				const segments = line.split('\r');
				const finalSegment = segments[segments.length - 1];
				if (finalSegment) {
					// Convert relative file paths to absolute paths for clickable links
					const processed = makePathsClickable(finalSegment, cwd);
					run.appendOutput(processed + '\r\n');
				}
			}
		};
		
		proc.stdout?.on('data', processOutput);
		proc.stderr?.on('data', processOutput);
		
		proc.on('close', (code) => {
			// Flush any remaining buffered content
			if (outputBuffer.trim()) {
				const segments = outputBuffer.split('\r');
				const finalSegment = segments[segments.length - 1];
				const trimmed = finalSegment.trim();
				if (trimmed) {
					run.appendOutput(trimmed + '\r\n');
				}
			}
			resolve(code === 0);
		});
		proc.on('error', () => resolve(false));
	});
}

async function readPackageJson(root: vscode.Uri): Promise<any | undefined> {
	try {
		const buf = await fs.readFile(path.join(root.fsPath, 'package.json'), 'utf8');
		return JSON.parse(buf);
	} catch {
		return undefined;
	}
}

async function detectPackageManager(root: vscode.Uri): Promise<'npm' | 'yarn' | 'pnpm' | 'bun'> {
	if (await exists(path.join(root.fsPath, 'pnpm-lock.yaml'))) {
		return 'pnpm';
	}
	if (await exists(path.join(root.fsPath, 'yarn.lock'))) {
		return 'yarn';
	}
	if (await exists(path.join(root.fsPath, 'bun.lockb'))) {
		return 'bun';
	}
	return 'npm';
}

async function runPackageScript(
	folder: vscode.WorkspaceFolder,
	pkg: any | undefined,
	script: string,
	run: vscode.TestRun,
	token: vscode.CancellationToken
) {
	if (!pkg?.scripts?.[script]) {
		return;
	}
	const pm = await detectPackageManager(folder.uri);
	const args = pm === 'yarn' ? [script] : ['run', script];
	await spawnWithOutput(pm, args, [], folder.uri.fsPath, run, token);
}

async function exists(p: string): Promise<boolean> {
	try {
		await fs.access(p);
		return true;
	} catch {
		return false;
	}
}

/**
 * Maps source test files to their compiled locations by reading WTR config.
 * Returns the mapped paths, or empty array if mapping cannot be determined.
 */
async function mapTestFilesToCompiledLocations(
	folder: vscode.WorkspaceFolder,
	sourceFiles: string[]
): Promise<string[]> {
	try {
		const wtrConfig = await readWtrConfig(folder.uri);
		if (!wtrConfig) {
			return [];
		}

		// Extract the mapping pattern from config.files
		// e.g., if config has files: ['.tmp/test/**/*.test.js']
		// and source is 'test/foo.test.ts', we map to '.tmp/test/foo.test.js'
		const mapping = inferFileMapping(wtrConfig, folder.uri.fsPath);
		if (!mapping) {
			return [];
		}

		const mapped: string[] = [];
		for (const srcFile of sourceFiles) {
			const mappedFile = applyFileMapping(srcFile, mapping, folder.uri.fsPath);
			if (mappedFile && await exists(mappedFile)) {
				mapped.push(mappedFile);
			}
		}

		return mapped;
	} catch (e) {
		console.error('Failed to map test files:', e);
		return [];
	}
}

/**
 * Read and parse the WTR config file
 */
async function readWtrConfig(root: vscode.Uri): Promise<any> {
	const configNames = [
		'web-test-runner.config.mjs',
		'web-test-runner.config.js',
		'web-test-runner.config.cjs',
		'wtr.config.mjs',
		'wtr.config.js',
		'wtr.config.cjs',
	];

	for (const name of configNames) {
		const configPath = path.join(root.fsPath, name);
		if (await exists(configPath)) {
			try {
				// We can't safely eval/import the config in the extension context,
				// so we'll parse it as text to extract the files pattern
				const content = await fs.readFile(configPath, 'utf8');
				return parseWtrConfigText(content);
			} catch (e) {
				console.error(`Failed to read WTR config ${name}:`, e);
			}
		}
	}

	return null;
}

// ============ CodeLens Provider ============

class TestFileCodeLensProvider implements vscode.CodeLensProvider {
	async provideCodeLenses(document: vscode.TextDocument): Promise<vscode.CodeLens[]> {
		const text = document.getText();
		
		// Only show CodeLens if the file imports @open-wc/testing
		if (!referencesOpenWcTesting(text)) {
			return [];
		}

		// Only show if file is in a dot-folder
		if (hasDotFolderInPath(document.uri.fsPath)) {
			return [];
		}

		// Create a CodeLens at the top of the file
		const range = new vscode.Range(0, 0, 0, 0);
		const codeLens = new vscode.CodeLens(range, {
			title: '▶ Run all tests in this file',
			command: 'open-wc-testing.runFileTests',
			arguments: [document.uri],
		});

		return [codeLens];
	}
}
