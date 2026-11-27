import esbuild from 'esbuild';
import { builtinModules } from 'node:module';
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const prod = process.argv[2] === 'production';
// Optional: OBSIDIAN_PLUGIN_DIR=/path/to/vault/.obsidian/plugins/tabular-grouping npm run dev
const outDir = process.env.OBSIDIAN_PLUGIN_DIR;

const copyAssets = {
	name: 'copy-assets',
	setup(build) {
		build.onEnd(() => {
			if (!outDir) return;
			mkdirSync(outDir, { recursive: true });
			for (const f of ['main.js', 'manifest.json', 'styles.css']) copyFileSync(f, join(outDir, f));
		});
	},
};

const ctx = await esbuild.context({
	entryPoints: ['src/main.ts'],
	bundle: true,
	external: ['obsidian', 'electron', '@codemirror/*', '@lezer/*', ...builtinModules, ...builtinModules.map((m) => `node:${m}`)],
	format: 'cjs',
	target: 'es2020',
	logLevel: 'info',
	sourcemap: prod ? false : 'inline',
	treeShaking: true,
	outfile: 'main.js',
	plugins: [copyAssets],
});

if (prod) {
	await ctx.rebuild();
	await ctx.dispose();
} else {
	await ctx.watch();
}
