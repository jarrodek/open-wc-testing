import * as path from 'node:path';

/**
 * Check if a file path contains any folder that starts with a dot
 */
export function hasDotFolderInPath(fsPath: string): boolean {
	const parts = path
		.normalize(fsPath)
		.split(path.sep)
		.slice(0, -1); // exclude the filename
	return parts.some((seg) => seg.startsWith('.') && seg.length > 1);
}

/**
 * Check if source code references @open-wc/testing
 */
export function referencesOpenWcTesting(text: string): boolean {
	return /from\s+['"]@open-wc\/testing['"]|require\(['"]@open-wc\/testing['"]\)/.test(text);
}

/**
 * Parse test structure (describe/suite/it/test) from source code
 */
export type Suite = { name: string; start: number; children: Array<Suite | Case> };
export type Case = { name: string; start: number; isCase: true };

export function parseTestStructure(text: string): Suite[] {
	// Very lightweight, regex-based parse for describe/suite/it/test
	const suiteRe = /(describe|suite)\s*\(\s*([`'"])(.+?)\2\s*,/g;
	const caseRe = /(it|test)\s*\(\s*([`'"])(.+?)\2\s*,/g;
	type Node = Suite | Case;
	const root: Suite = { name: '<root>', start: 0, children: [] };

	const events: { type: 'suite' | 'case'; name: string; start: number; idx: number }[] = [];
	let m: RegExpExecArray | null;
	while ((m = suiteRe.exec(text))) {
		events.push({ type: 'suite', name: m[3], start: m.index, idx: m.index });
	}
	while ((m = caseRe.exec(text))) {
		events.push({ type: 'case', name: m[3], start: m.index, idx: m.index });
	}
	events.sort((a, b) => a.idx - b.idx);

	// Naive stack-based grouping: a case belongs to the most recent suite seen before it
	const stack: Suite[] = [root];
	for (const ev of events) {
		if (ev.type === 'suite') {
			const node: Suite = { name: ev.name, start: ev.start, children: [] };
			stack[stack.length - 1].children.push(node);
			stack.push(node);
		} else {
			const node: Case = { name: ev.name, start: ev.start, isCase: true };
			stack[stack.length - 1].children.push(node);
		}
	}
	return root.children as Suite[];
}

export function isCase(node: Suite | Case): node is Case {
	return (node as Case).isCase === true;
}

/**
 * Escape a test name for use in grep patterns
 */
export function escapeGrep(str: string): string {
	// Escape regex special chars because grep in wtr uses regex
	// WTR/Mocha uses the full test name hierarchy joined with spaces
	const escaped = str.replace(/[.*+?^${}()|\[\]\\]/g, '\\$&');
	// Anchor the pattern to match the exact test name
	return `^${escaped}$`;
}

/**
 * Select the appropriate test script from package.json
 */
export function selectTestScript(pkg: any | undefined): string | undefined {
	const scripts: Record<string, string> = pkg?.scripts ?? {};
	
	// Helper to resolve the actual command, following task runners like wireit, nx, turbo
	const resolveCommand = (scriptName: string): string => {
		const scriptContent = scripts[scriptName];
		if (!scriptContent) {
			return '';
		}
		
		// Check if script uses wireit
		if (scriptContent.trim() === 'wireit' && pkg.wireit?.[scriptName]?.command) {
			return pkg.wireit[scriptName].command;
		}
		
		// Check if script uses nx
		if (scriptContent.trim() === 'nx' || /^nx\s/.test(scriptContent)) {
			return scriptContent;
		}
		
		// Check if script uses turbo
		if (scriptContent.trim() === 'turbo' || /^turbo\s/.test(scriptContent)) {
			return scriptContent;
		}
		
		return scriptContent;
	};
	
	// Prefer plain 'test' script first if it uses web-test-runner
	if (scripts.test) {
		const testCommand = resolveCommand('test');
		if (/web-test-runner|wtr/.test(testCommand)) {
			return 'test';
		}
	}
	
	// Look for other test:* scripts invoking web-test-runner
	const candidates = Object.keys(scripts).filter(k => /^test:.+/.test(k));
	for (const candidate of candidates) {
		const command = resolveCommand(candidate);
		if (/web-test-runner|wtr/.test(command)) {
			return candidate;
		}
	}
	
	// Fallback to plain test even if it doesn't explicitly mention wtr
	if (scripts.test) {
		return 'test';
	}
	
	return undefined;
}

/**
 * Parse WTR config text to extract file patterns
 */
export function parseWtrConfigText(content: string): any {
	// Look for files: [...] pattern
	const filesMatch = content.match(/files\s*:\s*\[([\s\S]*?)\]/);
	if (!filesMatch) {
		return null;
	}

	const filesArrayContent = filesMatch[1];
	// Extract string literals (single or double quoted)
	const patterns: string[] = [];
	const stringMatches = filesArrayContent.matchAll(/['"]([^'"]+)['"]/g);
	for (const match of stringMatches) {
		patterns.push(match[1]);
	}

	return { files: patterns };
}

export interface FileMapping {
	srcPattern: string;  // e.g., 'test' or 'src/test'
	destPattern: string; // e.g., '.tmp/test'
	srcExt: string;      // e.g., '.ts'
	destExt: string;     // e.g., '.js'
}

/**
 * Infer the file mapping from WTR config patterns
 */
export function inferFileMapping(wtrConfig: any, rootPath: string): FileMapping | null {
	if (!wtrConfig?.files || wtrConfig.files.length === 0) {
		return null;
	}

	// Take the first pattern as the primary one
	// e.g., '.tmp/test/**/*.test.js'
	const pattern = wtrConfig.files[0];
	
	// Extract the base directory and extension
	// Pattern like: .tmp/test/**/*.test.js
	const match = pattern.match(/^([^*]+)\/\*\*\/\*(\.\w+)(\.\w+)$/);
	if (!match) {
		return null;
	}

	const destBase = match[1]; // '.tmp/test'
	const nameExt = match[2];  // '.test' or '.spec'
	const destExt = match[3];  // '.js'

	// Infer source pattern - commonly 'test' or 'src/test'
	// This is a heuristic: if dest is .tmp/test, src is likely test or src/test
	let srcBase = 'test';
	if (destBase.includes('/test')) {
		const parts = destBase.split('/');
		const testIndex = parts.indexOf('test');
		if (testIndex > 0) {
			// If it's something like '.tmp/test', assume source is just 'test'
			srcBase = 'test';
		}
	}

	return {
		srcPattern: srcBase,
		destPattern: destBase,
		srcExt: '.ts', // Assume TypeScript source
		destExt: destExt,
	};
}

/**
 * Apply the file mapping to transform a source path to compiled path
 */
export function applyFileMapping(srcFile: string, mapping: FileMapping, rootPath: string): string | null {
	const relativePath = path.relative(rootPath, srcFile);
	
	// Check if the source file matches the expected pattern
	// e.g., test/foo/bar.test.ts should map to .tmp/test/foo/bar.test.js
	if (!relativePath.startsWith(mapping.srcPattern)) {
		return null;
	}

	// Replace the source base with dest base
	const withoutSrcBase = relativePath.slice(mapping.srcPattern.length);
	const destPath = mapping.destPattern + withoutSrcBase;

	// Replace the extension
	const destWithExt = destPath.replace(new RegExp(mapping.srcExt.replace('.', '\\.') + '$'), mapping.destExt);

	return path.join(rootPath, destWithExt);
}

/**
 * Converts relative file paths in error messages to absolute paths with proper formatting
 * so VS Code can create clickable links
 */
export function makePathsClickable(line: string, cwd: string): string {
	// Pattern to match file paths with line numbers: path/to/file.ts:line:column or path/to/file.ts:line
	// Matches both with and without parentheses
	const filePathPattern = /(\()?([a-zA-Z0-9_\-./]+\.(ts|js|mjs|cjs)):(\d+)(?::(\d+))?(\))?/g;
	
	return line.replace(filePathPattern, (match, openParen, filePath, ext, lineNum, colNum, closeParen) => {
		// Convert to absolute path
		const absolutePath = path.isAbsolute(filePath) ? filePath : path.join(cwd, filePath);
		const location = colNum ? `${absolutePath}:${lineNum}:${colNum}` : `${absolutePath}:${lineNum}`;
		
		// Preserve parentheses if they were there
		return (openParen || '') + location + (closeParen || '');
	});
}
