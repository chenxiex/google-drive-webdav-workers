import { reset } from 'cloudflare:test';
import { afterEach } from 'vitest';
import { resetTestState } from './reset';

afterEach(async () => {
	try {
		// Let workerd drop instances and storage together while the fetch mocks are still installed.
		await reset();
	} finally {
		resetTestState();
	}
});
