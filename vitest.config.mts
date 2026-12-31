import { defineConfig } from 'vitest/config';
import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { workerBindings } from './test/support/drive-bindings.ts';
import { workerEntry, workerRuntime } from './test/support/worker-config.ts';

export default defineConfig({
	test: {
		projects: [
			{
				test: {
					name: 'unit',
					include: ['test/unit/**/*.test.ts'],
					setupFiles: ['test/support/setup-unit.ts'],
				},
			},
			{
				plugins: [
					cloudflareTest({
						main: workerEntry,
						miniflare: {
							...workerRuntime,
							bindings: workerBindings,
							outboundService(request) {
								throw new Error(`Blocked outbound network request in worker test: ${request.method} ${request.url}`);
							},
						},
					}),
				],
				test: {
					name: 'worker',
					include: ['test/worker/**/*.test.ts'],
					setupFiles: ['test/support/setup-worker.ts'],
				},
			},
		],
	},
});
