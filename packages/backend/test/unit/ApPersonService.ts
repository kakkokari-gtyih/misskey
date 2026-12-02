/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { setImmediate } from 'node:timers/promises';
import { describe, expect, test, vi } from 'vitest';
import { ApPersonService } from '@/core/activitypub/models/ApPersonService.js';

const actorUri = 'https://remote.example/users/alice';

function createService(options: {
	orderedItems: string[];
	resolve: (id: string) => Promise<{ id: string; type: string }>;
	resolveNote: (item: { id: string }) => Promise<{ id: string } | null>;
}) {
	const resolver = {
		resolve: vi.fn(options.resolve),
		resolveCollection: vi.fn().mockResolvedValue({ type: 'OrderedCollection', orderedItems: options.orderedItems }),
	};
	const resolveNote = vi.fn(options.resolveNote);
	const transaction = vi.fn();
	const insert = vi.fn();
	const error = vi.fn();
	const service: ApPersonService = Object.assign(Object.create(ApPersonService.prototype), {
		usersRepository: { findOneByOrFail: vi.fn().mockResolvedValue({ id: 'alice', uri: actorUri, featured: actorUri + '/featured' }) },
		userEntityService: { isRemoteUser: () => true },
		apResolverService: { createResolver: () => resolver },
		logger: { info: vi.fn(), error },
		idService: { gen: (timestamp: number) => timestamp.toString() },
		apNoteService: { resolveNote },
		db: {
			transaction: async (run: (manager: object) => Promise<void>) => {
				transaction();
				await run({ delete: vi.fn(), insert });
			},
		},
	});

	return { service, resolver, resolveNote, transaction, insert, error };
}

describe('ApPersonService.updateFeatured', () => {
	test('resolves featured notes one at a time and stops after five valid notes in source order', async () => {
		const orderedItems = ['one', 'bad-object', 'not-note', 'bad-note', 'empty', 'two', 'three', 'four', 'five', 'extra'];
		const firstItem = Promise.withResolvers<{ id: string; type: string }>();
		const { service, resolver, resolveNote, insert, error } = createService({
			orderedItems,
			resolve: async (id) => {
				if (id === 'one') return firstItem.promise;
				if (id === 'bad-object') throw new Error('object unavailable');
				return { id, type: id === 'not-note' ? 'Article' : 'Note' };
			},
			resolveNote: async ({ id }) => {
				if (id === 'bad-note') throw new Error('note unavailable');
				return id === 'empty' ? null : { id };
			},
		});

		const updating = service.updateFeatured('alice');
		await setImmediate();
		expect(resolver.resolve.mock.calls).toEqual([['one']]);
		firstItem.resolve({ id: 'one', type: 'Note' });
		await updating;

		expect(resolver.resolve.mock.calls.flat()).toEqual(orderedItems.slice(0, -1));
		expect(resolveNote.mock.calls.map(([item]) => item.id)).toEqual(['one', 'bad-note', 'empty', 'two', 'three', 'four', 'five']);
		expect(insert.mock.calls.map(([, pin]) => pin.noteId)).toEqual(['one', 'two', 'three', 'four', 'five']);
		expect(error.mock.calls).toEqual([[new Error('object unavailable')], [new Error('note unavailable')]]);
	});

	test('tries at most 20 items', async () => {
		const orderedItems = Array.from({ length: 30 }, (_, i) => `item-${i}`);
		const { service, resolver, insert } = createService({
			orderedItems,
			resolve: async (id) => ({ id, type: 'Article' }),
			resolveNote: async ({ id }) => ({ id }),
		});

		await service.updateFeatured('alice');

		expect(resolver.resolve.mock.calls.flat()).toEqual(orderedItems.slice(0, 20));
		expect(insert).not.toHaveBeenCalled();
	});

	test('keeps the existing pins when no item could be resolved', async () => {
		const { service, transaction } = createService({
			orderedItems: ['one', 'two'],
			resolve: async () => {
				throw new Error('remote unavailable');
			},
			resolveNote: async ({ id }) => ({ id }),
		});

		await service.updateFeatured('alice');

		expect(transaction).not.toHaveBeenCalled();
	});

	test('clears the pins when the collection has no notes', async () => {
		const { service, transaction, insert } = createService({
			orderedItems: [],
			resolve: async (id) => ({ id, type: 'Note' }),
			resolveNote: async ({ id }) => ({ id }),
		});

		await service.updateFeatured('alice');

		expect(transaction).toHaveBeenCalledOnce();
		expect(insert).not.toHaveBeenCalled();
	});
});
