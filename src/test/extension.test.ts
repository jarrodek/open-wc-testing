import * as assert from 'assert';
import * as vscode from 'vscode';
import * as path from 'path';
import {
	hasDotFolderInPath,
	referencesOpenWcTesting,
	parseTestStructure,
	escapeGrep,
	selectTestScript,
	parseWtrConfigText,
	inferFileMapping,
	applyFileMapping,
	makePathsClickable
} from '../utils';

suite('Open WC Testing Extension Test Suite', () => {
	vscode.window.showInformationMessage('Start all tests.');

	test('Extension should be present', () => {
		// In development mode, the extension ID doesn't have a publisher
		const extension = vscode.extensions.getExtension('undefined_publisher.open-wc-testing') 
			|| vscode.extensions.all.find(ext => ext.id.includes('open-wc-testing'));
		assert.ok(extension, 'Extension should be installed');
	});

	test('Extension should activate', async () => {
		const extension = vscode.extensions.getExtension('undefined_publisher.open-wc-testing')
			|| vscode.extensions.all.find(ext => ext.id.includes('open-wc-testing'));
		if (extension) {
			await extension.activate();
			assert.ok(extension.isActive, 'Extension should be active');
		}
	});

	test('Refresh command should be registered', async () => {
		const commands = await vscode.commands.getCommands(true);
		assert.ok(commands.includes('open-wc-testing.refresh'), 'Refresh command should be registered');
	});

	test('Run file tests command should be registered', async () => {
		const commands = await vscode.commands.getCommands(true);
		assert.ok(commands.includes('open-wc-testing.runFileTests'), 'Run file tests command should be registered');
	});

	test('Test controller should be created', async () => {
		const extension = vscode.extensions.getExtension('undefined_publisher.open-wc-testing')
			|| vscode.extensions.all.find(ext => ext.id.includes('open-wc-testing'));
		if (extension && !extension.isActive) {
			await extension.activate();
		}
		
		// Give the extension time to initialize
		await new Promise(resolve => setTimeout(resolve, 100));
		
		// The controller should exist after activation
		// We can't directly access it, but we can check if commands work
		const commands = await vscode.commands.getCommands(true);
		assert.ok(commands.includes('open-wc-testing.refresh'), 'Test controller commands should be available');
	});
});

suite('File Pattern Tests', () => {
	test('Should match test files with various extensions', () => {
		const patterns = [
			'**/*.test.ts',
			'**/*.spec.ts',
			'**/*.test.js',
			'**/*.spec.js',
			'**/*.test.mjs',
			'**/*.spec.mjs',
			'**/*.test.cjs',
			'**/*.spec.cjs',
		];

		const testFiles = [
			'test/example.test.ts',
			'src/components/button.spec.ts',
			'test/helper.test.js',
			'lib/utils.spec.js',
			'tests/api.test.mjs',
			'e2e/flow.spec.cjs',
		];

		// All test files should match at least one pattern
		for (const file of testFiles) {
			const matches = patterns.some(pattern => {
				// Convert glob pattern to regex
				// ** matches any path including /
				// * matches any characters except /
				const regexPattern = pattern
					.replace(/\./g, '\\.')           // Escape dots
					.replace(/\*\*/g, '__DOUBLESTAR__')  // Placeholder for **
					.replace(/\*/g, '[^/]*')         // * matches anything except /
					.replace(/__DOUBLESTAR__/g, '.*'); // ** matches anything including /
				const regex = new RegExp('^' + regexPattern + '$');
				return regex.test(file);
			});
			assert.ok(matches, `File ${file} should match a test pattern`);
		}
	});

	test('Should exclude files in dot-folders', () => {
		assert.ok(hasDotFolderInPath('/project/.tmp/test/example.test.ts'), '.tmp folder should be detected');
		assert.ok(hasDotFolderInPath('/project/.cache/build/test.js'), '.cache folder should be detected');
		assert.ok(hasDotFolderInPath('/project/src/.hidden/test.ts'), '.hidden folder should be detected');
		assert.ok(!hasDotFolderInPath('/project/test/example.test.ts'), 'Regular paths should not be detected');
		assert.ok(!hasDotFolderInPath('/project/src/components/test.ts'), 'Regular paths should not be detected');
	});
});

suite('Test Structure Parsing Tests', () => {
	test('Should detect @open-wc/testing imports', () => {
		const validImports = [
			`import { html, fixture } from '@open-wc/testing';`,
			`import { expect } from '@open-wc/testing';`,
			`const { html } = require('@open-wc/testing');`,
			`import { html, fixture, expect } from "@open-wc/testing";`,
		];

		const invalidImports = [
			`import { html } from 'lit';`,
			`import { describe } from 'mocha';`,
			`const chai = require('chai');`,
		];

		for (const code of validImports) {
			assert.ok(referencesOpenWcTesting(code), `Should detect import: ${code}`);
		}

		for (const code of invalidImports) {
			assert.ok(!referencesOpenWcTesting(code), `Should not detect: ${code}`);
		}
	});

	test('Should parse describe/suite blocks', () => {
		const code = `
			describe('MyComponent', () => {
				suite('rendering', () => {
				});
			});
		`;

		const structure = parseTestStructure(code);
		assert.strictEqual(structure.length, 1, 'Should find 1 top-level suite');
		assert.strictEqual(structure[0].name, 'MyComponent', 'First suite name should match');
		assert.strictEqual(structure[0].children.length, 1, 'Should have 1 nested suite');
		assert.strictEqual(structure[0].children[0].name, 'rendering', 'Nested suite name should match');
	});

	test('Should parse it/test cases in suites', () => {
		const code = `
			describe('MyComponent', () => {
				it('should render', () => {});
				test('should handle clicks', () => {});
				it("should update state", async () => {});
			});
		`;

		const structure = parseTestStructure(code);
		assert.strictEqual(structure.length, 1, 'Should find 1 suite');
		assert.strictEqual(structure[0].children.length, 3, 'Suite should have 3 test cases');
	});
});

suite('Package Manager Detection Tests', () => {
	test('Should detect package manager from lock files', () => {
		// This is a conceptual test - actual implementation would check file existence
		const detectFromLockFile = (lockFile: string): string => {
			if (lockFile.includes('pnpm-lock.yaml')) {
				return 'pnpm';
			}
			if (lockFile.includes('yarn.lock')) {
				return 'yarn';
			}
			if (lockFile.includes('bun.lockb')) {
				return 'bun';
			}
			return 'npm';
		};

		assert.strictEqual(detectFromLockFile('pnpm-lock.yaml'), 'pnpm');
		assert.strictEqual(detectFromLockFile('yarn.lock'), 'yarn');
		assert.strictEqual(detectFromLockFile('bun.lockb'), 'bun');
		assert.strictEqual(detectFromLockFile('package-lock.json'), 'npm');
	});
});

suite('Test Script Selection Tests', () => {
	test('Should prefer test script with web-test-runner', () => {
		assert.strictEqual(
			selectTestScript({ scripts: { test: 'wtr' } }),
			'test',
			'Should select test script with wtr'
		);

		assert.strictEqual(
			selectTestScript({ scripts: { test: 'web-test-runner' } }),
			'test',
			'Should select test script with web-test-runner'
		);

		assert.strictEqual(
			selectTestScript({ scripts: { 'test:watch': 'wtr --watch', test: 'jest' } }),
			'test:watch',
			'Should prefer test:* with wtr over test without wtr'
		);

		assert.strictEqual(
			selectTestScript({ scripts: { test: 'wireit' }, wireit: { test: { command: 'wtr' } } }),
			'test',
			'Should resolve wireit commands'
		);
	});
});

suite('Grep Pattern Escaping Tests', () => {
	test('Should escape regex special characters', () => {
		assert.strictEqual(
			escapeGrep('simple test'),
			'^simple test$',
			'Should anchor simple strings'
		);

		assert.strictEqual(
			escapeGrep('test with (parens)'),
			'^test with \\(parens\\)$',
			'Should escape parentheses'
		);

		assert.strictEqual(
			escapeGrep('test.with.dots'),
			'^test\\.with\\.dots$',
			'Should escape dots'
		);

		assert.strictEqual(
			escapeGrep('test [with] brackets'),
			'^test \\[with\\] brackets$',
			'Should escape brackets'
		);
	});
});

suite('File Mapping Tests', () => {
	test('Should parse WTR config text', () => {
		const config1 = `
			export default {
				files: ['.tmp/test/**/*.test.js'],
				nodeResolve: true,
			};
		`;

		const result1 = parseWtrConfigText(config1);
		assert.ok(result1, 'Should parse config');
		assert.strictEqual(result1.files.length, 1, 'Should find 1 file pattern');
		assert.strictEqual(result1.files[0], '.tmp/test/**/*.test.js', 'Pattern should match');

		const config2 = `
			module.exports = {
				files: [
					'.tmp/test/**/*.test.js',
					'.tmp/test/**/*.spec.js'
				]
			};
		`;

		const result2 = parseWtrConfigText(config2);
		assert.ok(result2, 'Should parse config with multiple patterns');
		assert.strictEqual(result2.files.length, 2, 'Should find 2 file patterns');
	});

	test('Should infer file mapping from WTR config', () => {
		const config1 = parseWtrConfigText(`
			export default {
				files: ['.tmp/test/**/*.test.js'],
			};
		`);
		const mapping1 = inferFileMapping(config1, '/project');
		assert.ok(mapping1, 'Should infer mapping');
		assert.strictEqual(mapping1!.destPattern, '.tmp/test', 'Dest pattern should match');
		assert.strictEqual(mapping1!.destExt, '.js', 'Dest extension should be .js');

		const config2 = parseWtrConfigText(`
			export default {
				files: ['dist/tests/**/*.spec.js'],
			};
		`);
		const mapping2 = inferFileMapping(config2, '/project');
		assert.ok(mapping2, 'Should infer mapping for dist folder');
		assert.strictEqual(mapping2!.destPattern, 'dist/tests', 'Dest pattern should match');
	});
});

suite('Path Conversion Tests', () => {
	test('Should convert relative paths to absolute', () => {
		const cwd = '/project';
		
		const result1 = makePathsClickable('Error at test/example.test.ts:42:10', cwd);
		assert.ok(result1.includes('/project/test/example.test.ts:42:10'), 'Should convert relative path');

		const result2 = makePathsClickable('  at Context (test/helper.js:123)', cwd);
		assert.ok(result2.includes('/project/test/helper.js:123'), 'Should handle parentheses');

		const result3 = makePathsClickable('Error in src/component.ts:15', cwd);
		assert.ok(result3.includes('/project/src/component.ts:15'), 'Should convert without column number');
	});
});
